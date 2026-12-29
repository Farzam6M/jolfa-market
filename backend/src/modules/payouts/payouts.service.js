const { readFinalEvidence } = require('./bank-evidence');
const wallets = require('../ledger/wallets');
const { Prisma } = require('@prisma/client');
const { prisma } = require('../../config/database');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { notifyFinancialResult: pushNotification } = require('../notifications/notifications.service');
const { logAdminActivity } = require('../admin/admin.service');
const { getOutstandingLiabilityTotal } = require('../payout-liabilities/payout-liabilities.service');
const { postPayoutReserve, postPayoutRelease, postPayoutProcessed } = require('../ledger/ledger.service');
const { getSellerAvailableFunds, sellerFunds } = require('../ledger/seller-funds');
const { findReservationProblem } = require('../ledger/payout-reservation');
const { LEDGER_CURRENCY, PLATFORM_LEDGER_OWNER_ID } = require('../ledger/ledger.constants');
const { runSerializable } = require('../../utils/serializable');

// Persian labels for PayoutStatus, mirroring orders.service.js's
// STATUS_LABELS convention — used only to render the invalid-transition
// error message below.
const PAYOUT_STATUS_LABELS = {
  REQUESTED: 'در انتظار بررسی',
  APPROVED: 'تأیید شده',
  PROCESSED: 'واریز شده',
  REJECTED: 'رد شده',
  FAILED: 'ناموفق',
};

/**
 * Called after an atomic `updateMany(where: {id, status: fromState})` claim
 * misses (claimed.count === 0), i.e. the payout was NOT in `fromState` at
 * claim time. Distinguishes the two reasons that can happen, per Phase 5
 * Fix #3:
 *
 *  - `payoutRequest.status === toState` already: this is a duplicate/
 *    retried call for a transition that already succeeded (possibly by a
 *    concurrent caller that won the race). Safe, idempotent no-op — return
 *    normally, no error, no second side effect.
 *  - any other status: caller is asking for a transition the state machine
 *    does not allow from where the payout actually is. Must NOT be a
 *    silent 200 no-op (that was the Fix #3 bug) — raise an explicit error,
 *    same convention as orders.service.js#updateStatus's
 *    ORDER_TRANSITIONS check (ApiError.conflict / 409, `«from» -> «to»`
 *    message shape).
 */
function assertIdempotentOrThrowInvalidTransition(payoutRequest, toState) {
  if (payoutRequest.status === toState) return; // idempotent replay — caller proceeds, no side effects.
  throw ApiError.conflict(
    `تغییر وضعیت از «${PAYOUT_STATUS_LABELS[payoutRequest.status]}» به «${PAYOUT_STATUS_LABELS[toState]}» مجاز نیست`,
  );
}

/**
 * Creates a PayoutRequest and, in the SAME transaction, atomically reserves
 * (debits) `amount` out of the seller's wallet — this is the "REQUESTED"
 * step of the Phase 5 state machine (see schema.prisma's PayoutStatus doc).
 *
 * Idempotency: `idempotencyKey` is DB-@unique on PayoutRequest (same
 * pattern as PaymentRefund.idempotencyKey — see
 * payments.service.js#refundWallet). A second call with the same key is a
 * pure no-op: it returns the existing row without reserving the amount
 * again or inserting a duplicate. The same key with a different seller,
 * amount or bank destination is a 409 (see replayOrConflict). This is what stops a retried/
 * double-submitted withdrawal request from double-reserving a seller's
 * balance. Clients must supply a stable UUID per withdrawal intent.
 *
 * Concurrency: the upfront `findUnique` above is only a fast-path check —
 * it does NOT close the race window. Two requests sharing the same
 * idempotencyKey can both observe "not found" and both enter the
 * transaction below; the DB-level `@unique` on idempotencyKey is the real
 * guard (same "findFirst-then-create, unique constraint is the real
 * guard" pattern as products.service.js#findOrCreateProduct /
 * #upsertStoreOffer). The loser's `payoutRequest.create` throws P2002
 * BEFORE the wallet debit runs, so its transaction rolls back with no
 * reservation ever taken — it is then caught below and turned into a
 * graceful idempotent-replay return of the winner's row, exactly like a
 * sequential retry, instead of surfacing the raw duplicate-key error.
 *
 * Wallet debit uses the same atomic conditional updateMany
 * (balance: {gte: amount}) compare-and-swap pattern as every other
 * wallet-affecting flow in this codebase (payments.service.js#payWithWallet,
 * orders.service.js#settleDeliveredOrder / #refundDeliveredOrder) rather
 * than a read-then-write, so it can never race with any other operation on
 * the same wallet into a negative balance. A missing wallet (should be
 * impossible — every user gets one at registration/store-creation, see
 * auth.service.js / users.service.js / stores.service.js) surfaces exactly
 * like "insufficient balance" does: count !== 1, same error message,
 * matching payWithWallet's own documented convention of not distinguishing
 * the two cases.
 *
 * Phase 6 — liability-aware cap: withdrawableAmount = max(0, balance -
 * outstandingLiabilityTotal), so a payout can never reserve money still
 * needed to cover an OUTSTANDING SellerPayoutLiability (see
 * payout-liabilities.service.js#getOutstandingLiabilityTotal). This is
 * folded into the SAME gte check as the reservation itself
 * (`balance >= amount + outstandingLiabilityTotal`, algebraically
 * identical to `balance - outstandingLiabilityTotal >= amount`), so the
 * liability check and the reservation are one atomic condition — never a
 * separate "SELECT liability; SELECT wallet; THEN create payout" that
 * could race. getOutstandingLiabilityTotal itself is a plain SUM
 * aggregate rather than a single-row compare-and-swap, so — exactly like
 * orders.service.js#refundDeliveredOrder's identical "aggregate read,
 * then act on it" shape — this whole transaction runs at Serializable
 * isolation: a concurrent write that would change the aggregate (a new
 * liability created by a refund, a liability partially recovered by a
 * concurrent settlement, or another concurrent payout against the same
 * wallet) aborts this transaction with Postgres's serialization-failure
 * detection (Prisma P2034) instead of silently reserving against a stale
 * liability total. Caught below and turned into the same 409 convention
 * refundDeliveredOrder already uses for this exact class of race.
 */
// RC-B: max attempts for the WHOLE createPayout transaction when it aborts
// with a Serializable conflict (Prisma P2034). Only P2034 triggers a
// retry — validation errors, insufficient balance, and idempotency-key
// duplicates are never retried (see the catch block below).
const P2034_MAX_ATTEMPTS = 3;

/**
 * The stored payout for this idempotency key, only if this is the same request:
 * same seller, amount and bank destination. Anything else is a 409.
 */
function replayOrConflict(existing, sellerId, payload) {
  const sameRequest = existing.sellerId === sellerId
    && new Prisma.Decimal(existing.amount).equals(payload.amount)
    && existing.bankAccountHolder === payload.bankAccountHolder
    && existing.bankIban === payload.bankIban
    && (existing.bankCardNumber || null) === (payload.bankCardNumber || null)
    && (existing.bankName || null) === (payload.bankName || null);
  if (!sameRequest) throw ApiError.conflict('کلید idempotency قبلاً برای درخواست دیگری استفاده شده است');
  return existing;
}

async function createPayout(sellerId, payload, actor) {
  if (!actor?.id || actor.id !== sellerId) throw ApiError.forbidden();
  const { idempotencyKey } = payload;
  if (!idempotencyKey) throw ApiError.badRequest('Missing payout intent');

  const existing = await prisma.payoutRequest.findUnique({ where: { idempotencyKey } });
  // Idempotent replay — no second reservation, no duplicate row.
  if (existing) return publicRow(replayOrConflict(existing, sellerId, payload));

  // RC-B: the entire transaction is retried from scratch on P2034 — never
  // just a part of it. Each attempt is a brand-new prisma.$transaction
  // call, so a prior aborted attempt (which Postgres/Prisma guarantees
  // rolled back everything: the payoutRequest row, the wallet debit, the
  // ledger posting, the walletTransaction row) leaves nothing behind for
  // the next attempt to collide with or duplicate. The idempotencyKey is
  // reused across attempts, so if an earlier attempt's create() somehow
  // did commit before the abort (it can't — abort rolls back the whole
  // tx) there would be a P2002, which is handled the same way it already
  // is below regardless of which attempt raised it.
  for (let attempt = 1; attempt <= P2034_MAX_ATTEMPTS; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await prisma.$transaction(async (tx) => {
        await wallets.requireEligibleSeller(tx, sellerId);
        const { account } = await wallets.readWallet(tx, sellerId, 'SELLER');
        await checkCache(tx, account);
        const payoutRequest = await tx.payoutRequest.create({
          data: {
            sellerId,
            amount: payload.amount,
            idempotencyKey,
            bankAccountHolder: payload.bankAccountHolder,
            bankIban: payload.bankIban,
            bankCardNumber: payload.bankCardNumber || null,
            bankName: payload.bankName || null,
            requestedById: actor.id,
          },
        });

        // Phase 6: read INSIDE this Serializable transaction — see
        // function-level comment above for why this can't be a plain
        // pre-transaction read.
        const outstandingLiabilityTotal = await getOutstandingLiabilityTotal(tx, sellerId);

        // Atomic reserve: debit only succeeds if the wallet exists AND has
        // enough balance to cover both this withdrawal AND every
        // outstanding liability (balance >= amount + outstandingLiabilityTotal
        // <=> withdrawableAmount = balance - outstandingLiabilityTotal >=
        // amount) — see function-level comment above. When
        // outstandingLiabilityTotal is 0 this is exactly the pre-Phase-6
        // check, unchanged.
        const required = new Prisma.Decimal(payload.amount).plus(outstandingLiabilityTotal);

        if ((await getSellerAvailableFunds(tx, sellerId)).lessThan(required)) {
          throw ApiError.badRequest('موجودی کیف پول برای برداشت کافی نیست');
        }

        const reserve = await postPayoutReserve(tx, {
          eventId: payoutRequest.id,
          actorId: actor.id,
          sellerId,
          amount: payload.amount,
        });

        if (reserve.idempotentReplay) throw ApiError.conflict('Unexpected prior reservation');
        await assertValidReservation(tx, payoutRequest);
        return payoutRequest;
      }, { isolationLevel: 'Serializable' });
    } catch (err) {
      // Lost the create race to a concurrent request with the SAME
      // idempotencyKey (see function-level comment). This transaction never
      // reached the wallet debit, so nothing was reserved on this side —
      // just hand back the winner's row as an idempotent replay. Never
      // retried — a duplicate key isn't a transient conflict.
      if (err.code === 'P2002' && err.meta?.target?.includes('idempotencyKey')) {
        // eslint-disable-next-line no-await-in-loop
        const winner = await prisma.payoutRequest.findUnique({ where: { idempotencyKey } });
        if (winner) return publicRow(replayOrConflict(winner, sellerId, payload));
      }
      // Serializable conflict (Prisma P2034) — this request lost a race with
      // another concurrent operation touching the same seller's wallet
      // and/or liabilities (another payout, a refund creating a new
      // liability, a settlement recovering one). RC-B: retry the WHOLE
      // transaction (next loop iteration, fresh state) up to
      // P2034_MAX_ATTEMPTS times before giving up. Any other error
      // (validation, insufficient balance, business-level) is thrown
      // immediately without retrying.
      if (err.code === 'P2034') {
        if (attempt < P2034_MAX_ATTEMPTS) continue; // eslint-disable-line no-continue
        // Final attempt still conflicted — same 409 convention as
        // refundDeliveredOrder's identical P2034 handling; safe to retry
        // at the HTTP level too.
        throw ApiError.conflict('درخواست دیگری هم‌زمان روی کیف پول یا بدهی این فروشنده در حال انجام است؛ لطفاً دوباره تلاش کنید');
      }
      throw err;
    }
  }
  // Unreachable: the loop above always either returns or throws.
  throw ApiError.conflict('درخواست دیگری هم‌زمان روی کیف پول یا بدهی این فروشنده در حال انجام است؛ لطفاً دوباره تلاش کنید');
}

/** Seller's own payout requests (WALLET_WITHDRAW_SELF, ownership enforced by scoping to sellerId). */
async function listMine(sellerId, { status, page = 1, pageSize = 20 } = {}) {
  const where = { sellerId, ...(status ? { status } : {}) };
  const [items, total] = await Promise.all([
    prisma.payoutRequest.findMany({
      where, skip: (page - 1) * pageSize, take: pageSize, orderBy: { createdAt: 'desc' },
    }),
    prisma.payoutRequest.count({ where }),
  ]);
  return {
    items: items.map(publicRow), total, page, pageSize,
  };
}

/** Admin-only: lists payout requests across all sellers (gated by PAYOUTS_MANAGE at the route layer). */
async function listAll({
  status, sellerId, bankReference, investigation, page = 1, pageSize = 20,
} = {}) {
  const where = {
    ...(status ? { status } : {}),
    ...(sellerId ? { sellerId } : {}),
    ...(bankReference ? { OR: [
      { bankReference }, { resolution: { bankReference } }, { bankProof: { bankReference } }, { nonPayment: { bankReference } },
    ] } : {}),
    ...(investigation === 'open' ? {
      status: 'APPROVED', dispatchReady: false,
    } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.payoutRequest.findMany({
      where,
      include: {
        resolution: true,
        bankProof: { select: { id: true, outcome: true, source: true, verifiedAt: true, bankReference: true,
          evidence: true, amount: true, currency: true, bankIban: true, artifactDigest: true } },
        historicalReview: { select: { reason: true } },
        nonPayment: { select: { verifiedAt: true } },
        seller: { select: { id: true, name: true, mobile: true } },
      },
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.payoutRequest.count({ where }),
  ]);
  return {
    items, total, page, pageSize,
  };
}

function publicRow(row) {
  const { bankEvidence, dispatchById, investigationReason, investigationById, ...visible } = row;
  return visible;
}

async function checkCache(tx, account) {
  const groups = await tx.ledgerEntry.groupBy({
    by: ['direction', 'currency'], where: { accountId: account.id }, _sum: { amount: true },
  });
  let net = new Prisma.Decimal(0);
  for (const g of groups) {
    if (g.currency !== LEDGER_CURRENCY) throw ApiError.conflict('Ledger currency mismatch');
    net = g.direction === 'CREDIT' ? net.plus(g._sum.amount) : net.minus(g._sum.amount);
  }
  if (account.status !== 'ACTIVE' || !net.eq(account.balance)) throw ApiError.conflict('Ledger review required');
}

async function assertValidReservation(tx, payoutRequest) {
  let problem = await findReservationProblem(tx, payoutRequest);
  if (!problem) {
    const clearing = await tx.account.findUnique({
      where: {
        ownerType_ownerId_currency: { ownerType: 'PAYOUT_CLEARING', ownerId: PLATFORM_LEDGER_OWNER_ID, currency: LEDGER_CURRENCY },
      },
    });
    if (!clearing || clearing.balance.lt(payoutRequest.amount)) problem = 'CLEARING_BALANCE_TOO_LOW';
    else {
      await checkCache(tx, clearing);
      // The current payout may already have been conditionally closed by
      // this transaction. Include it once until its closing legs are posted.
      const open = await tx.payoutRequest.aggregate({
        where: { OR: [{ status: { in: ['REQUESTED', 'APPROVED'] } }, { id: payoutRequest.id }] },
        _sum: { amount: true },
      });
      if (!clearing.balance.eq(open._sum.amount || 0)) throw ApiError.conflict('Payout clearing requires reconciliation');
      const { account } = await wallets.readWallet(tx, payoutRequest.sellerId, 'SELLER');
      await checkCache(tx, account);
    }
  }
  if (problem) {
    logger.warn(`Payout ${payoutRequest.id}: reservation not usable (${problem}); left ${payoutRequest.status} for manual review`);
    throw ApiError.conflict('رزرو دفتر کل این درخواست برداشت معتبر نیست؛ نیاز به بررسی دستی دارد');
  }
}

async function releaseReservation(tx, payoutRequest, actorId) {
  await assertValidReservation(tx, payoutRequest);
  const post = await postPayoutRelease(tx, {
    eventId: payoutRequest.id, actorId, sellerId: payoutRequest.sellerId, amount: payoutRequest.amount,
  });
  if (post.idempotentReplay) throw ApiError.conflict('Reservation already released');
}

async function approvePayout(id, actor) {
  const claimed = await runSerializable(async (tx) => {
    // Approval allows one later dispatch claim: the reservation must be valid, and
    // the seller's Ledger funds left after it must still cover every
    // OUTSTANDING liability (createPayout's cap, re-checked because a refund may
    // have added one since). Wallet.balance is not proof. Otherwise the payout
    // stays REQUESTED.
    const pending = await tx.payoutRequest.findUnique({ where: { id } });
    if (pending?.status === 'REQUESTED') {
      await wallets.requireEligibleSeller(tx, pending.sellerId);
      if (pending.investigationAt || pending.bankReference || pending.dispatchAt
        || await tx.payoutNonPayment.findUnique({ where: { payoutId: id } })) throw ApiError.conflict('Bank review required');
      await assertValidReservation(tx, pending);
      const { available: remaining, blocked } = await sellerFunds(tx, pending.sellerId);
      if (blocked || remaining.lessThan(0)) {
        throw ApiError.conflict('منشأ وجه این درخواست برداشت قابل تأیید نیست؛ نیاز به بررسی دستی دارد');
      }
      if (remaining.lessThan(await getOutstandingLiabilityTotal(tx, pending.sellerId))) {
        throw ApiError.conflict('موجودی فروشنده بدهی‌های معوق او را پوشش نمی‌دهد؛ این درخواست برداشت قابل تأیید نیست');
      }
    }
    const change = await tx.payoutRequest.updateMany({
      where: { id, status: 'REQUESTED' },
      data: { status: 'APPROVED', dispatchReady: true, approvedById: actor.id, approvedAt: new Date() },
    });
    if (change.count) await logAdminActivity(actor.id, `تأیید درخواست برداشت ${id}`, { id }, tx);
    return change;
  });

  const payoutRequest = await prisma.payoutRequest.findUnique({ where: { id } });
  if (!payoutRequest) throw ApiError.notFound('درخواست برداشت یافت نشد');
  if (claimed.count === 0) {
    assertIdempotentOrThrowInvalidTransition(payoutRequest, 'APPROVED');
    return payoutRequest; // Idempotent replay — already APPROVED, no second side effect.
  }

  await pushNotification({
    icon: 'i-wallet', text: 'درخواست برداشت وجه شما تأیید شد و در انتظار واریز است', scope: 'USER', targetUserId: payoutRequest.sellerId,
  });
  return payoutRequest;
}

/**
 * REQUESTED -> REJECTED. Returns the reserved amount to the seller's
 * wallet in the SAME transaction as the status claim, so a crash between
 * the two is impossible (either both happen or neither does).
 *
 * Same atomic-claim convention as approvePayout — see there. Phase 5
 * Fix #3: a claim miss is resolved via
 * assertIdempotentOrThrowInvalidTransition, so the credit-back only ever
 * runs on the call that actually wins the REQUESTED -> REJECTED claim
 * (retried/duplicate reject on an already-REJECTED row is an idempotent
 * no-op, never a second credit) and any other current status (APPROVED/
 * PROCESSED/FAILED) raises an explicit invalid-transition error instead of
 * a silent 200.
 */
async function rejectPayout(id, reason, actor) {
  const result = await runSerializable(async (tx) => {
    if (await tx.historicalPayoutReview.findUnique({ where: { payoutId: id } })) {
      throw ApiError.conflict('Historical payout requires separate review');
    }
    const claimed = await tx.payoutRequest.updateMany({
      where: { id, status: 'REQUESTED', investigationAt: null, bankReference: null, dispatchAt: null, approvedAt: null },
      data: {
        status: 'REJECTED', failureReason: reason || null,
      },
    });

    const payoutRequest = await tx.payoutRequest.findUnique({ where: { id } });
    if (!payoutRequest) throw ApiError.notFound('درخواست برداشت یافت نشد');
    if (claimed.count === 0) {
      assertIdempotentOrThrowInvalidTransition(payoutRequest, 'REJECTED');
      if (payoutRequest.failureReason !== (reason || null)) throw ApiError.conflict('Rejection mismatch');
      return { row: payoutRequest, replay: true };
    }

    await logAdminActivity(actor.id, `رد درخواست برداشت ${id}`, { id }, tx);
    await releaseReservation(tx, payoutRequest, actor.id);
    return { row: payoutRequest };
  });
  if (result.replay) return result.row;
  await pushNotification({
    icon: 'i-wallet', text: 'درخواست برداشت وجه شما رد شد و مبلغ به کیف پول شما بازگشت', scope: 'USER', targetUserId: result.row.sellerId,
  });
  return result.row;
}

// A claim is single-use, even if the response is lost. No bank call occurs
// here or inside any serializable retry. Older approvals are never armed.
async function claimDispatch(id, actor) {
  return runSerializable(async (tx) => {
    const row = await tx.payoutRequest.findUnique({ where: { id } });
    if (!row) throw ApiError.notFound();
    if (row.sellerId === actor.id) throw ApiError.forbidden();
    if (row.status !== 'APPROVED' || !row.dispatchReady || row.investigationAt || row.dispatchAt
      || row.bankReference || await tx.payoutNonPayment.findUnique({ where: { payoutId: id } })) {
      throw ApiError.conflict('Do not send again. Check bank records.');
    }
    await wallets.requireEligibleSeller(tx, row.sellerId);
    await assertValidReservation(tx, row);
    const prior = await tx.payoutRequest.findFirst({
      where: { sellerId: row.sellerId, status: 'APPROVED', dispatchReady: false }, select: { id: true },
    });
    if (prior) throw ApiError.conflict('Resolve the earlier bank outcome first');
    const funds = await sellerFunds(tx, row.sellerId);
    if (funds.blocked || funds.available.lt(await getOutstandingLiabilityTotal(tx, row.sellerId))) {
      throw ApiError.conflict('Seller funds restricted');
    }
    const change = await tx.payoutRequest.updateMany({
      where: { id, status: 'APPROVED', dispatchReady: true, dispatchAt: null, investigationAt: null },
      data: { dispatchReady: false, dispatchById: actor.id, dispatchAt: new Date() },
    });
    if (change.count !== 1) throw ApiError.conflict('Check bank records before taking further action');
    await logAdminActivity(actor.id, 'ثبت مسئول واریز بانکی', { id }, tx);
    return tx.payoutRequest.findUnique({ where: { id } });
  });
}

// A failure report is uncertainty, never authority to release clearing.
async function markFailed(id, failureReason, actor) {
  return runSerializable(async (tx) => {
    const row = await tx.payoutRequest.findUnique({ where: { id } });
    if (!row) throw ApiError.notFound();
    if (row.status !== 'APPROVED') {
      assertIdempotentOrThrowInvalidTransition(row, 'FAILED');
      if (row.failureReason !== failureReason) throw ApiError.conflict('Failure reason mismatch');
      return row;
    }
    if (row.investigationAt) {
      if (row.investigationReason !== failureReason) throw ApiError.conflict('Investigation already open');
      return row;
    }
    const marked = await tx.payoutRequest.updateMany({
      where: { id, status: 'APPROVED', investigationAt: null },
      data: { dispatchReady: false, investigationReason: failureReason, investigationAt: new Date(), investigationById: actor.id },
    });
    if (marked.count !== 1) throw ApiError.conflict();
    await logAdminActivity(actor.id, 'بررسی واریز بانکی بدون آزادسازی وجه', { id }, tx);
    return tx.payoutRequest.findUnique({ where: { id } });
  });
}

// Proposals are immutable reports. Neither endpoint can post or release money.
async function propose(id, actor, manual) {
  const outcome = manual ? 'PROCESSED' : 'FAILED';
  try {
    return await runSerializable(async (tx) => {
      const row = await tx.payoutRequest.findUnique({
        where: { id }, include: { resolution: true, historicalReview: true, nonPayment: true, bankProof: true },
      });
      if (!row) throw ApiError.notFound();
      if (row.sellerId === actor.id) throw ApiError.forbidden();
      const report = manual || row.nonPayment;
      if (!report || report.currency !== LEDGER_CURRENCY || !row.amount.eq(report.amount)
        || report.bankIban !== row.bankIban) throw ApiError.conflict('Missing or inconsistent payout report');
      const { bankReference, evidence } = report;
      if (row.resolution) {
        const prior = row.resolution;
        if (prior.proposedById !== actor.id || prior.outcome !== outcome
          || prior.bankReference !== bankReference || prior.evidence !== evidence) {
          throw ApiError.conflict('Conflicting resolution proposal');
        }
        return prior;
      }
      if (row.status !== 'APPROVED' || row.dispatchReady || row.bankReference || row.historicalReview
        || !row.approvedAt || (manual && row.nonPayment) || (!manual && !row.investigationAt)
        || (row.bankProof && (row.bankProof.outcome !== outcome || row.bankProof.bankReference !== bankReference
          || row.bankProof.evidence !== evidence))) throw ApiError.conflict('Bank investigation required');
      await assertValidReservation(tx, row);
      const refs = { OR: [{ bankReference }, { evidence }] };
      if (await tx.payoutRequest.findFirst({ where: { OR: [{ bankReference }, { bankEvidence: evidence }] } })
        || await tx.payoutBankEvidence.findFirst({ where: { payoutId: { not: id }, ...refs } })
        || await tx.payoutNonPayment.findFirst({ where: { payoutId: { not: id }, ...refs } })) {
        throw ApiError.conflict('Bank reference or evidence already used');
      }
      const proposal = await tx.payoutResolution.create({
        data: { payoutId: id, outcome, bankReference, evidence, proposedById: actor.id },
      });
      await logAdminActivity(actor.id, 'ثبت پیشنهاد بررسی واریز', { id, proposalId: proposal.id, outcome }, tx);
      return proposal;
    });
  } catch (err) {
    if (err.code === 'P2002') throw ApiError.conflict('Resolution or reference already recorded');
    throw err;
  }
}

async function approveResolution(id, actor, { proposalId, evidenceId, outcome }) {
  const paid = outcome === 'PROCESSED';
  let result;
  try {
    result = await runSerializable(async (tx) => {
      const row = await tx.payoutRequest.findUnique({ where: { id }, include: { resolution: true } });
      if (!row) throw ApiError.notFound();
      const proposal = row.resolution;
      if (!proposal || proposal.id !== proposalId || proposal.outcome !== outcome) {
        throw ApiError.conflict('Resolution changed or missing');
      }
      if ([proposal.proposedById, row.sellerId, row.dispatchById, row.investigationById].includes(actor.id)) {
        throw ApiError.forbidden('Independent reviewer required');
      }
      const proof = await readFinalEvidence(tx, row, proposal, evidenceId);
      if (row.status !== 'APPROVED') {
        assertIdempotentOrThrowInvalidTransition(row, outcome);
        if (row.processedById !== actor.id || row.bankReference !== proof.bankReference
          || row.bankEvidence !== proof.evidence) throw ApiError.conflict('Resolution replay mismatch');
        return { row, replay: true };
      }
      if (row.dispatchReady || row.bankReference || !row.approvedAt
        || await tx.historicalPayoutReview.findUnique({ where: { payoutId: id } })) {
        throw ApiError.conflict('Separate bank review required');
      }
      if (paid) await assertValidReservation(tx, row);
      const change = await tx.payoutRequest.updateMany({
        where: { id, status: 'APPROVED', dispatchReady: false, bankReference: null },
        data: { status: outcome, bankReference: proof.bankReference, bankEvidence: proof.evidence,
          processedById: actor.id, processedAt: new Date(),
          ...(!paid ? { failureReason: row.investigationReason } : {}) },
      });
      if (change.count !== 1) throw ApiError.conflict('Bank outcome changed');
      if (paid) {
        const post = await postPayoutProcessed(tx, { eventId: id, actorId: actor.id, sellerId: row.sellerId, amount: row.amount });
        if (post.idempotentReplay) throw ApiError.conflict('Unexpected prior settlement');
      } else {
        await releaseReservation(tx, row, actor.id);
      }
      await logAdminActivity(actor.id, 'ثبت نتیجه قطعی واریز بانکی', { id, outcome, proposalId, evidenceId }, tx);
      return { row: await tx.payoutRequest.findUnique({ where: { id } }) };
    });
  } catch (err) {
    if (err.code === 'P2002') throw ApiError.conflict('Bank reference or evidence already used');
    throw err;
  }
  if (!result.replay) await pushNotification({
    icon: 'i-wallet', scope: 'USER', targetUserId: result.row.sellerId,
    text: paid ? 'مبلغ درخواست برداشت شما با موفقیت واریز شد' : 'عدم پرداخت تأیید شد و وجه رزرو شده به کیف پول فروشنده بازگشت',
  });
  return result.row;
}

module.exports = {
  createPayout, listMine, listAll, approvePayout, rejectPayout, claimDispatch, markFailed, approveResolution,
  proposePaid: (id, actor, report) => propose(id, actor, report),
  proposeUnpaid: (id, actor) => propose(id, actor, null),
};
