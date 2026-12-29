const wallets = require('../ledger/wallets');
const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const { prisma } = require('../../config/database');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { pushNotification } = require('../notifications/notifications.service');
const { logAdminActivity } = require('../admin/admin.service');
const gatewayProvider = require('./gateway.provider');
const { getSellerAvailableFunds } = require('../ledger/seller-funds');
const { refundHold } = require('../ledger/refund-hold');
const { getOutstandingLiabilityTotal } = require('../payout-liabilities/payout-liabilities.service');
const { openObligation, completeObligation, sameAttempt } = require('./obligations');
const { runSerializable } = require('../../utils/serializable');
const {
  postPaymentConfirmed, postWalletPaymentConfirmed, postRefund, postPaymentReversed,
} = require('../ledger/ledger.service');

/**
 * Runs after the financial transaction has committed. A failure here must not
 * be reported as a failed payment: the money has already moved, and a retry is
 * treated as a duplicate, so the notification would not be sent anyway.
 */
async function notifyAfterCommit(paymentId, notification) {
  try {
    await pushNotification(notification);
  } catch (err) {
    logger.error(`Payment ${paymentId}: notification failed after commit: ${err.message}`);
  }
}

async function payWithWallet(orderId, userId) {
  // The order ID is the stable wallet payment intent.
  return runSerializable(async (tx) => {
    // Everything the payment depends on is re-read inside each attempt.
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw ApiError.notFound('سفارش یافت نشد');
    if (order.userId !== userId) throw ApiError.forbidden('این سفارش متعلق به شما نیست');

    if (order.status !== 'PENDING') {
      const prior = await tx.payment.findFirst({
        where: { orderId, method: 'WALLET', status: 'SUCCESS', amount: order.total, walletAccountId: { not: null } },
      });
      if (prior) return { ...prior, replayed: true };
    }
    // Atomic claim: order flips PENDING -> CONFIRMED only if it's still
    // PENDING. A concurrent duplicate request for the same order (double
    // form submit, retried click) loses this race instead of both debiting
    // the wallet and creating two SUCCESS payments for one order.
    const claimed = await tx.order.updateMany({
      where: { id: order.id, userId, status: 'PENDING' }, data: { status: 'CONFIRMED' },
    });
    if (claimed.count === 0) throw ApiError.conflict('این سفارش قبلاً پرداخت شده یا در وضعیت دیگری است');

    await wallets.checkOrderBuyer(tx, order);
    const { account, frozen, available } = await wallets.readWallet(tx, userId, 'CUSTOMER');
    if (frozen || available.lt(order.total)) throw ApiError.badRequest('موجودی قابل استفاده کافی نیست');
    const payment = await tx.payment.create({
      data: {
        orderId: order.id, walletAccountId: account.id, method: 'WALLET', amount: order.total, status: 'SUCCESS', paidAt: new Date(),
      },
    });

    // Ledger — PAYMENT_CONFIRMED (WALLET variant): posted in the SAME
    // transaction as the wallet debit and Payment.create above, mirroring
    // confirmGateway's own GATEWAY-only postPaymentConfirmed call. eventId
    // = the WALLET Payment.id just created — never collides with a GATEWAY
    // Payment.id (see ledger.constants.js's EVENT_ACCOUNT_MAP comment).
    await postWalletPaymentConfirmed(tx, {
      eventId: payment.id,
      actorId: userId,
      customerId: userId,
      amount: order.total,
    });

    return payment;
  });
}

/**
 * GATEWAY payments are created PENDING and settled by `confirmGateway`
 * (the real payment-gateway callback) — never marked SUCCESS synchronously,
 * since the actual charge happens on the gateway's side.
 *
 * The placeholder ref is randomized per attempt (not just derived from
 * orderNumber) so that retrying a failed/abandoned gateway session for the
 * same order can never produce two PENDING payments with the *same* ref —
 * that collision previously meant confirmGateway's lookup-by-transactionRef
 * could settle the wrong attempt, silently losing a real successful charge.
 * Swap this for whatever ref the actual gateway's session-creation call
 * returns once a provider is wired in; the uniqueness requirement stays.
 */
async function initGatewayPayment(order) {
  if (!gatewayProvider.isGatewayAvailable()) throw new ApiError(503, 'پرداخت درگاه در حال حاضر در دسترس نیست');

  return prisma.$transaction(async (tx) => {
    // Lock the order row and re-check PENDING, so no new attempt can be
    // opened for an order that was just paid or cancelled.
    await wallets.checkOrderBuyer(tx, order);
    const stillPending = await tx.order.updateMany({ where: { id: order.id, status: 'PENDING' }, data: { status: 'PENDING' } });
    if (stillPending.count === 0) throw ApiError.conflict('این سفارش قبلاً پرداخت شده یا در وضعیت دیگری است');

    return tx.payment.create({
      data: {
        orderId: order.id, method: 'GATEWAY', amount: order.total, status: 'PENDING', transactionRef: `PENDING-${order.orderNumber}-${crypto.randomBytes(8).toString('hex')}`,
      },
    });
  });
}

// CASH_ON_DELIVERY is out of scope (P2.7 — COD scope closure): no code path
// in this codebase ever creates a COD Payment, transitions one to SUCCESS,
// collects COD cash, or posts a COD Ledger event. paySchema (see
// payments.validation.js) already rejects 'CASH_ON_DELIVERY' at the HTTP
// boundary before this function is ever reached, but `method` is re-checked
// explicitly here too — an internal/authoritative guard rather than a
// silent fallback, so this service can never be made to create an
// unsupported-method Payment even if called some other way in the future.
// Historical rows with method = CASH_ON_DELIVERY may still exist from
// before this closure (see this repo's PaymentMethod enum, which is left
// unchanged for that reason) — they are read-only history now, never a
// path new payments can take.
async function pay(userId, { orderId, method }) {
  if (method !== 'WALLET' && method !== 'GATEWAY') {
    throw ApiError.badRequest('روش پرداخت پشتیبانی نمی‌شود');
  }

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw ApiError.notFound('سفارش یافت نشد');
  if (order.userId !== userId) throw ApiError.forbidden('این سفارش متعلق به شما نیست');
  if (method !== 'WALLET' && order.status !== 'PENDING') throw ApiError.conflict('این سفارش قبلاً پرداخت شده یا در وضعیت دیگری است');

  const payment = method === 'WALLET' ? await payWithWallet(order.id, userId) : await initGatewayPayment(order);

  if (payment.status === 'SUCCESS' && !payment.replayed) {
    await notifyAfterCommit(payment.id, { icon: 'i-wallet', text: `پرداخت سفارش ${order.orderNumber} با موفقیت انجام شد`, scope: 'USER', targetUserId: userId });
  }
  return payment;
}

/**
 * Log line for a verified callback that changed nothing. Never logs the
 * transactionRef, signature or body.
 */
function logIgnoredCallback(payment, success) {
  const reported = success ? 'success' : 'failure';
  // REFUNDED implies an earlier success.
  const contradicts = payment.status === 'FAILED' ? success : !success;
  logger[contradicts ? 'warn' : 'info'](
    `Gateway callback ignored: payment=${payment.id} status=${payment.status} reported=${reported}${contradicts ? ' (contradicts recorded status)' : ''}`,
  );
}

/**
 * Called by the callback route. The caller must already have authenticated the
 * sender; the outcome itself is proven by gateway.provider.js.
 *
 * Allowed transitions: PENDING -> SUCCESS, PENDING -> FAILED and
 * FAILED -> SUCCESS. The last one exists because a proven success means money
 * may have been captured, which must never be dropped. SUCCESS and REFUNDED
 * are never changed here.
 */
async function confirmGateway(transactionRef, success) {
  const payment = await prisma.payment.findFirst({ where: { transactionRef, method: 'GATEWAY' } });
  if (!payment) throw ApiError.notFound('پرداخت یافت نشد');

  const claimableFrom = success ? ['PENDING', 'FAILED'] : ['PENDING'];

  // Idempotency guard: a duplicate or replayed callback is a no-op.
  if (!claimableFrom.includes(payment.status)) {
    logIgnoredCallback(payment, success);
    return payment;
  }

  // Throws while no provider is integrated: nothing below runs, so no status,
  // order or Ledger change can come from an unverified callback.
  await gatewayProvider.verifyCallbackOutcome(payment, success);

  const status = success ? 'SUCCESS' : 'FAILED';

  // DB success path wrapped in a transaction so the status claim, the
  // conditional order-confirm, and the Ledger PAYMENT_CONFIRMED journal
  // (GATEWAY-only, only on a real SUCCESS claim) all commit or roll back
  // together. Notifications stay outside.
  const txResult = await prisma.$transaction(async (tx) => {
    // Atomic claim: only the first callback for this outcome can move the
    // payment. Payment gateways commonly retry/duplicate webhook delivery —
    // without this, two concurrent callbacks could both pass the check above
    // and both run the order-confirm + notification side effects.
    const claim = await tx.payment.updateMany({
      where: { id: payment.id, status: { in: claimableFrom } },
      data: { status, paidAt: success ? new Date() : null },
    });
    if (claim.count === 0) return { claimed: false };

    const order = await tx.order.findUnique({ where: { id: payment.orderId } });
    let orderClaimCount = null;
    let surplusRefund = null;

    if (success) {
      await wallets.checkOrderBuyer(tx, order);
      // Conditional, not unconditional: the order may already have been
      // cancelled, or paid by another attempt. The charge is still recorded
      // as SUCCESS (money was captured), but the order is never revived —
      // the surplus capture is queued for reversal below.
      const orderClaim = await tx.order.updateMany({ where: { id: payment.orderId, status: 'PENDING' }, data: { status: 'CONFIRMED' } });
      orderClaimCount = orderClaim.count;

      // Ledger — PAYMENT_CONFIRMED: GATEWAY-only (never WALLET/COD — those
      // never go through this function), and only when this call actually
      // won the SUCCESS claim above. Same transaction.
      await postPaymentConfirmed(tx, {
        eventId: payment.id,
        actorId: null,
        amount: payment.amount,
      });

      // Surplus capture: record a REQUESTED refund in the same transaction.
      // An admin confirms the real reversal via mark-processed, which posts
      // PAYMENT_REVERSED. The key matches the cancellation path's, so a later
      // cancellation cannot refund this payment a second time.
      if (orderClaimCount === 0) {
        surplusRefund = await refundGateway(
          payment.id, payment.amount, `cancel-refund:${payment.id}`,
          { id: order.userId }, 'PRE_DELIVERY_CANCELLATION', tx,
        );
      }
    }

    return {
      claimed: true, order, orderClaimCount, surplusRefund,
    };
  });

  if (!txResult.claimed) {
    const current = await prisma.payment.findUnique({ where: { id: payment.id } });
    logIgnoredCallback(current, success);
    return current;
  }

  const {
    order, orderClaimCount, surplusRefund,
  } = txResult;
  let outcome = 'marked_failed';
  if (success) outcome = orderClaimCount === 0 ? `surplus_refund_requested refund=${surplusRefund.id}` : 'order_confirmed';
  logger.info(`Gateway callback applied: payment=${payment.id} order=${order.id} outcome=${outcome}`);
  // Read before the claim, so a FAILED written by a concurrent callback in
  // between is not reported here; that callback logs its own line.
  if (success && payment.status === 'FAILED') {
    logger.warn(`Gateway payment ${payment.id} succeeded after it had been recorded as FAILED`);
  }

  if (success) {
    if (orderClaimCount === 0) {
      logger.error(`Gateway payment ${payment.id} succeeded for order ${order.orderNumber} which was no longer PENDING — order left as-is, refund ${surplusRefund.id} awaits manual confirmation`);
      await notifyAfterCommit(payment.id, { icon: 'i-wallet', text: `پرداخت اضافی سفارش ${order.orderNumber} نیاز به استرداد دارد (شناسه استرداد ${surplusRefund.id})`, scope: 'ROLE', targetRole: 'ADMIN' });
      await notifyAfterCommit(payment.id, { icon: 'i-wallet', text: `پرداخت سفارش ${order.orderNumber} دریافت شد اما سفارش دیگر قابل پرداخت نبود؛ مبلغ برای استرداد ثبت شد`, scope: 'USER', targetUserId: order.userId });
    } else {
      await notifyAfterCommit(payment.id, { icon: 'i-wallet', text: `پرداخت سفارش ${order.orderNumber} با موفقیت انجام شد`, scope: 'USER', targetUserId: order.userId });
    }
  } else {
    await notifyAfterCommit(payment.id, { icon: 'i-wallet', text: `پرداخت سفارش ${order.orderNumber} ناموفق بود`, scope: 'USER', targetUserId: order.userId });
  }
  return prisma.payment.findUnique({ where: { id: payment.id } });
}

async function getWallet(userId, side = 'CUSTOMER', cursor) {
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f0-9-]{36}$/i.test(cursor))) {
    throw ApiError.badRequest('Invalid statement cursor');
  }
  return runSerializable(async (tx) => {
    const wallet = await wallets.readWallet(tx, userId, side);
    const { account, frozen, underReview, locked } = wallet;
    if (cursor && !await tx.ledgerEntry.findFirst({ where: { id: cursor, accountId: account.id } })) {
      throw ApiError.badRequest('Unknown statement cursor');
    }
    const rows = await tx.ledgerEntry.findMany({
      where: { accountId: account.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 51, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: { journal: { select: { eventType: true, eventId: true } } },
    });
    let available = wallet.available;
    let debt = new Prisma.Decimal(0);
    if (side === 'SELLER') {
      debt = await getOutstandingLiabilityTotal(tx, userId);
      available = await wallets.eligibleSeller(tx, userId)
        ? Prisma.Decimal.max(0, (await getSellerAvailableFunds(tx, userId)).minus(debt)) : new Prisma.Decimal(0);
    }
    return {
      side, currency: account.currency, frozen, underReview, locked, balance: available, ledgerBalance: account.balance, debt,
      nextCursor: rows.length > 50 ? rows[49].id : null,
      transactions: rows.slice(0, 50).map(({ id, amount, direction, createdAt, journal }) => ({
        id, amount, type: direction, createdAt, reason: journal.eventType, refId: journal.eventId,
      })),
    };
  });
}

/** Admin-only: lists payments across all users/orders (gated by PAYMENTS_READ_ANY at the route layer). */
async function listAll({ status, method, page = 1, pageSize = 20 } = {}) {
  const where = {
    ...(status ? { status } : {}),
    ...(method ? { method } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      include: { order: { select: { orderNumber: true, userId: true } } },
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.payment.count({ where }),
  ]);
  return { items, total, page, pageSize };
}

/**
 * Admin-only: refunds by status. REQUESTED (the default) is the queue of money
 * still owed back through the gateway, oldest first.
 */
async function listOpenObligations({ page, pageSize }) {
  const where = { completedAt: null };
  const [items, total] = await prisma.$transaction([
    prisma.refundObligation.findMany({
      where, skip: (page - 1) * pageSize, take: pageSize,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        payment: { select: { method: true, order: { select: { orderNumber: true } } } },
        attempts: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
      },
    }),
    prisma.refundObligation.count({ where }),
  ], { isolationLevel: 'RepeatableRead' });
  return { items, total, page, pageSize };
}

async function listRefunds({ status = 'REQUESTED', page = 1, pageSize = 20 } = {}) {
  const where = { status };
  const [items, total] = await Promise.all([
    prisma.paymentRefund.findMany({
      where,
      include: {
        obligation: true,
        payment: { select: { method: true, status: true, transactionRef: true } },
        order: { select: { orderNumber: true, userId: true, status: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.paymentRefund.count({ where }),
  ]);
  return {
    items, total, page, pageSize,
  };
}

/**
 * Sum of a payment's PROCESSED refunds only — REQUESTED (still-pending
 * gateway) refunds never count toward "has this payment been fully paid
 * back yet", since no money has actually moved for them.
 */
async function sumProcessedRefunds(tx, paymentId) {
  const agg = await tx.paymentRefund.aggregate({
    where: { paymentId, status: 'PROCESSED' },
    _sum: { amount: true },
  });
  return new Prisma.Decimal(agg._sum.amount || 0);
}

/**
 * Row-locks a SUCCESS payment until `tx` ends (a no-op UPDATE). Everything
 * that decides about a payment's refunds takes this lock first: a second
 * transaction waits (and under Serializable then aborts with P2034), so it can
 * never act on a view that misses the first one's refund.
 */
function lockPayment(tx, paymentId) {
  return tx.payment.updateMany({ where: { id: paymentId, status: 'SUCCESS' }, data: { status: 'SUCCESS' } });
}

/** One unresolved refund per payment: while it is REQUESTED, no new one. */
async function assertNoPendingRefund(tx, paymentId) {
  const pending = await tx.paymentRefund.findFirst({ where: { paymentId, status: 'REQUESTED' } });
  if (pending) throw ApiError.conflict('یک درخواست استرداد برای این پرداخت هنوز در انتظار نتیجه است');
}

/**
 * Refunds a WALLET payment: credits the customer's wallet immediately
 * (money for a WALLET payment lives entirely inside this app, so there is
 * nothing to wait on) and records the refund as PROCESSED right away.
 *
 * Idempotent via `idempotencyKey` (DB-@unique on PaymentRefund): a second
 * call with the same key is a pure no-op — it returns the existing
 * PaymentRefund row without crediting the wallet again or inserting a
 * duplicate row. This is what stops a retried cancellation/refund request
 * (double click, retried job, concurrent request) from double-crediting a
 * customer.
 *
 * Accepts an optional `tx` (Prisma transaction client) so a caller — e.g.
 * orders.service.js#refundDeliveredOrder, which must debit seller wallets
 * and record settlement reversals in the SAME all-or-nothing transaction —
 * can run this as part of a larger atomic operation. Defaults to `prisma`
 * for standalone use (e.g. the pre-delivery cancellation path).
 *
 * `fullRefundableAmount` overrides what "fully refunded" means for the
 * REFUNDED-flip check below. Defaults to the Payment's own `amount` (used
 * by pre-delivery cancellation, which always refunds the whole payment
 * including shipping — nothing has shipped yet). A delivered order's item
 * refund, by contrast, only ever refunds item lines (shipping already
 * happened and is non-refundable — see refundDeliveredOrder's docstring),
 * so its caller passes the order's item subtotal here instead of the full
 * payment amount; otherwise a full item refund could never reach
 * payment.amount (which includes the non-refundable shipping fee) and the
 * Payment would incorrectly stay SUCCESS forever.
 *
 * `origin` (P2.4) — a PaymentRefundOrigin value, REQUIRED with no default so
 * every call site must say explicitly which kind of refund this is rather
 * than letting it be silently guessed later: 'PRE_DELIVERY_CANCELLATION'
 * (orders.service.js#updateStatus's CANCELLED branch) or
 * 'POST_DELIVERY_REFUND' (orders.service.js#refundDeliveredOrder). Persisted
 * on the new PaymentRefund row and read back by
 * orders.service.js#markGatewayRefundProcessed to decide which Ledger event
 * (if any) to post — see that function's own doc comment. `ledgerStatus` is
 * likewise always set explicitly (never left to a DB default) to the
 * placeholder 'POSTABLE': for a PRE_DELIVERY_CANCELLATION refund the caller
 * immediately posts postPaymentReversed and flips it to 'POSTED' in the same
 * transaction; for a POST_DELIVERY_REFUND, refundDeliveredOrder overwrites it
 * with the real POSTABLE/SHORTFALL_HELD outcome once its seller-wallet
 * clawback (Pass 2) actually completes — never computed here, since this
 * function has no visibility into that clawback.
 */
async function refundWallet(paymentId, amount, idempotencyKey, actor, origin, tx = prisma, fullRefundableAmount = null, evidence) {
  if (origin !== 'PRE_DELIVERY_CANCELLATION' && origin !== 'POST_DELIVERY_REFUND') {
    throw ApiError.internal('refundWallet requires an explicit origin (PRE_DELIVERY_CANCELLATION or POST_DELIVERY_REFUND)');
  }

  // The lock below only holds inside a transaction, so open one if needed.
  if (tx === prisma) {
    throw ApiError.internal('Wallet refund must include its journal in the order transaction');
  }
  await lockPayment(tx, paymentId);

  const existing = await tx.paymentRefund.findUnique({ where: { idempotencyKey } });
  if (existing) return sameAttempt(existing, paymentId, amount, origin); // Idempotent replay — no second credit, no duplicate row.

  const payment = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw ApiError.notFound('پرداخت یافت نشد');
  if (payment.status !== 'SUCCESS') throw ApiError.conflict('فقط پرداخت موفق قابل استرداد است');
  await assertNoPendingRefund(tx, payment.id);

  const order = await tx.order.findUnique({ where: { id: payment.orderId } });

  if (payment.method !== 'WALLET') throw ApiError.conflict('Refund method mismatch');
  const { account } = await wallets.readWallet(tx, order.userId, 'CUSTOMER');
  const proven = payment.walletAccountId === account.id && await tx.ledgerEntry.findFirst({
    where: { accountId: account.id, direction: 'DEBIT', amount: payment.amount, currency: account.currency,
      journal: { eventId: payment.id, eventType: 'PAYMENT_CONFIRMED' } },
  });
  const obligation = await openObligation(tx, payment, amount, idempotencyKey, actor, origin, {
    reviewRequired: !proven, evidence,
  });
  if (!proven) return obligation;
  await completeObligation(tx, obligation.id, payment.id, amount);

  const refund = await tx.paymentRefund.create({
    data: {
      obligationId: obligation.id, paymentId: payment.id,
      orderId: payment.orderId,
      amount,
      status: 'PROCESSED',
      reason: 'استرداد کیف پول',
      idempotencyKey,
      requestedById: actor.id,
      processedAt: new Date(),
      origin,
      ledgerStatus: 'POSTABLE',
    },
  });

  // Only flip the Payment itself to REFUNDED once its PROCESSED refunds
  // add up to the full refundable amount — a partial refund (delivered-order
  // partial item refund) must leave the payment SUCCESS so it can still be
  // read as "there is a successful payment behind this order". Defaults to
  // payment.amount (pre-delivery cancellation refunds the whole thing,
  // shipping included); see fullRefundableAmount's doc above.
  const totalProcessed = await sumProcessedRefunds(tx, payment.id);
  const refundThreshold = fullRefundableAmount ?? payment.amount;
  if (totalProcessed.greaterThanOrEqualTo(refundThreshold)) {
    await tx.payment.updateMany({ where: { id: payment.id, status: { not: 'REFUNDED' } }, data: { status: 'REFUNDED' } });
  }

  return refund;
}

/**
 * Refunds a GATEWAY payment. NEVER calls any gateway API (none is wired in
 * — see initGatewayPayment's comment) and NEVER moves money itself: it only
 * records a REQUESTED PaymentRefund so an admin can later confirm the real
 * off-platform reversal via `markGatewayRefundProcessed`. Payment.status is
 * deliberately left untouched here (still SUCCESS) — it only becomes
 * REFUNDED once the corresponding refund(s) are actually confirmed
 * PROCESSED.
 *
 * Same idempotency contract and `tx` parameter as refundWallet — see there.
 * Refused while another refund of this payment is REQUESTED.
 *
 * `origin` (P2.4) — same required, no-default PaymentRefundOrigin contract
 * as refundWallet's — see that function's doc comment. Persisted here too;
 * this is exactly what lets markGatewayRefundProcessed later decide, once
 * the real off-platform reversal is confirmed, which Ledger event (if any)
 * to post — without ever having to guess from current settlement state.
 * `ledgerStatus` starts at the same 'POSTABLE' placeholder as refundWallet's
 * — for PRE_DELIVERY_CANCELLATION it stays POSTABLE until
 * markGatewayRefundProcessed's Case C posts PAYMENT_REVERSED and flips it to
 * POSTED; for POST_DELIVERY_REFUND, refundDeliveredOrder immediately
 * overwrites it with the real POSTABLE/SHORTFALL_HELD outcome once Pass 2's
 * seller-wallet clawback completes (this function has no visibility into
 * that clawback, same reasoning as refundWallet).
 */
async function refundGateway(paymentId, amount, idempotencyKey, actor, origin, tx = prisma, retryOf) {
  if (origin !== 'PRE_DELIVERY_CANCELLATION' && origin !== 'POST_DELIVERY_REFUND') {
    throw ApiError.internal('refundGateway requires an explicit origin (PRE_DELIVERY_CANCELLATION or POST_DELIVERY_REFUND)');
  }

  // The lock below only holds inside a transaction, so open one if needed.
  if (tx === prisma) {
    if (origin === 'POST_DELIVERY_REFUND') throw ApiError.internal('Refund requires order transaction');
    return prisma.$transaction((t) => refundGateway(paymentId, amount, idempotencyKey, actor, origin, t, retryOf));
  }
  await lockPayment(tx, paymentId);

  const existing = await tx.paymentRefund.findUnique({ where: { idempotencyKey } });
  if (existing) return sameAttempt(existing, paymentId, amount, origin);

  const payment = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw ApiError.notFound('پرداخت یافت نشد');
  if (payment.status !== 'SUCCESS') throw ApiError.conflict('فقط پرداخت موفق قابل استرداد است');
  await assertNoPendingRefund(tx, payment.id);

  if (payment.method !== 'GATEWAY') throw ApiError.conflict('Refund method mismatch');
  const obligation = await openObligation(tx, payment, amount, idempotencyKey, actor, origin, { retryOf });
  return tx.paymentRefund.create({
    data: {
      obligationId: obligation.id, paymentId: payment.id,
      orderId: payment.orderId,
      amount,
      status: 'REQUESTED',
      reason: 'در انتظار تأیید استرداد درگاه پرداخت',
      idempotencyKey,
      requestedById: actor.id,
      origin,
      ledgerStatus: 'POSTABLE',
    },
  });
}

// Confirm external execution and consume this refund’s exact hold.
async function markGatewayRefundProcessed(refundId, actor, reference) {
  const externalReference = typeof reference === 'string' && reference.trim();
  if (!externalReference || externalReference.length > 200) throw ApiError.badRequest('شناسه استرداد الزامی است');
  return runSerializable(async (tx) => {
    const claimed = await tx.paymentRefund.updateMany({
      where: { id: refundId, status: 'REQUESTED' },
      data: { status: 'PROCESSED', processedAt: new Date(), externalReference, decidedAt: new Date(), decidedById: actor.id },
    });

    let refund = await tx.paymentRefund.findUnique({ where: { id: refundId } });
    if (!refund) throw ApiError.notFound('درخواست استرداد یافت نشد');
    if (refund.status === 'FAILED') throw ApiError.conflict('این درخواست استرداد قبلاً رد شده است');
    if (refund.externalReference !== externalReference) throw ApiError.conflict('Refund reference mismatch');
    if (claimed.count === 0) return refund; // Already PROCESSED — no-op, no second Ledger posting.

    const payment = await tx.payment.findUnique({ where: { id: refund.paymentId } });
    if (payment.method !== 'GATEWAY' || !refund.ledgerStatus) throw ApiError.conflict('Refund requires review');
    await completeObligation(tx, refund.obligationId, payment.id, refund.amount);
    const order = await tx.order.findUnique({ where: { id: refund.orderId } });
    // Lock the payment row so that concurrent confirmations of two partial
    // refunds cannot both miss each other in the sum below.
    await lockPayment(tx, payment.id);
    // Payment -> REFUNDED once PROCESSED refunds cover everything refundable:
    // the item subtotal after delivery (shipping is not refundable), else the
    // full amount. Mirrors refundWallet's rule.
    const refundThreshold = refund.origin === 'POST_DELIVERY_REFUND' ? order.subtotal : payment.amount;
    const totalProcessed = await sumProcessedRefunds(tx, payment.id);
    if (totalProcessed.greaterThanOrEqualTo(refundThreshold)) {
      await tx.payment.updateMany({ where: { id: payment.id, status: { not: 'REFUNDED' } }, data: { status: 'REFUNDED' } });
    }

    if (refund.origin === 'PRE_DELIVERY_CANCELLATION') {
      // Case C — GATEWAY pre-delivery cancellation reversal, deferred from
      // updateStatus's CANCELLED branch (see that function's own comment)
      // until this real REQUESTED -> PROCESSED confirmation. No seller
      // wallet / platform revenue legs — nothing was ever settled.
      await postPaymentReversed(tx, {
        eventId: payment.id,
        actorId: null,
        method: 'GATEWAY',
        amount: refund.amount,
      });
      refund = await tx.paymentRefund.update({ where: { id: refund.id }, data: { ledgerStatus: 'POSTED' } });
    } else if (refund.origin === 'POST_DELIVERY_REFUND' && (refund.ledgerStatus === 'POSTABLE' || refund.ledgerStatus === 'SHORTFALL_HELD')) {


      // Case A — [P2.9 — Model C, P2.8 Finding A] reconstruct seller/
      // commission reversal amounts from the OrderItemSettlementReversal
      // rows THIS refund created (persisted historical data — safe to
      // use; never recomputed from current Wallet.balance or re-derived
      // from settlement state), STORE-scoped (not seller-scoped — see F2:
      // a single seller can own multiple stores refunded in this same
      // call, and SellerPayoutLiability is keyed per store, so grouping
      // by sellerId alone would conflate two stores' independent
      // collected/shortfall splits). storeId -> sellerId is resolved via
      // OrderItemSettlement.store, matching schema.prisma's actual
      // relation names.
      const reversals = await tx.orderItemSettlementReversal.findMany({
        where: { refundId: refund.id },
        include: { settlement: { include: { store: { select: { sellerId: true } } } } },
      });

      // storeId -> { sellerId, requestedAmount: Prisma.Decimal }
      const storeTotals = new Map();
      let commissionTotal = new Prisma.Decimal(0);
      // eslint-disable-next-line no-restricted-syntax
      for (const reversal of reversals) {
        const { storeId } = reversal.settlement;
        const { sellerId } = reversal.settlement.store;
        const existing = storeTotals.get(storeId) || { sellerId, requestedAmount: new Prisma.Decimal(0) };
        existing.requestedAmount = existing.requestedAmount.plus(new Prisma.Decimal(reversal.refundedSellerEarning));
        storeTotals.set(storeId, existing);
        commissionTotal = commissionTotal.plus(new Prisma.Decimal(reversal.refundedCommissionAmount));
      }

      // P2.9 — this refund's own shortfall liabilities, keyed by storeId
      // (at most one per store per refund — @@unique([refundId, storeId])
      // enforces this at the DB level). `originalAmount` — NEVER the
      // mutable `amount` — is the shortfall AS IT WAS when Pass 2 first
      // attempted this store's clawback, regardless of how much
      // recoverSellerLiabilities may have already recovered against this
      // exact row by the time this confirmation runs (arbitrarily later,
      // possibly after several intervening settlements).
      const liabilities = await tx.sellerPayoutLiability.findMany({ where: { refundId: refund.id } });
      const liabilityByStoreId = new Map(liabilities.map((l) => [l.storeId, l]));

      // Recoveries made before this confirmation had no receivable to clear and
      // credited PLATFORM_CASH. Read those exact entries; if they do not match
      // the liability's own movement, post nothing and leave it REQUESTED.
      const cashByStoreId = new Map();
      // eslint-disable-next-line no-restricted-syntax
      for (const liability of liabilities) {
        // eslint-disable-next-line no-await-in-loop
        const credits = await tx.ledgerEntry.findMany({
          where: {
            direction: 'CREDIT',
            account: { ownerType: 'PLATFORM_CASH' },
            journal: { eventType: 'LIABILITY_RECOVERY', eventId: { endsWith: `:${liability.id}` } },
          },
        });
        const creditedToCash = credits.reduce((sum, e) => sum.plus(e.amount), new Prisma.Decimal(0));
        const moved = new Prisma.Decimal(liability.originalAmount ?? liability.amount).minus(liability.amount);
        if (!creditedToCash.equals(moved)) {
          throw ApiError.conflict('سوابق بازیابی بدهی با دفتر کل همخوانی ندارد؛ نیاز به تطبیق دستی دارد');
        }
        cashByStoreId.set(liability.storeId, creditedToCash);
      }

      const sellerRefunds = Array.from(storeTotals.entries()).map(([storeId, { sellerId, requestedAmount }]) => {
        const liability = liabilityByStoreId.get(storeId);
        const shortfallAmount = liability ? new Prisma.Decimal(liability.originalAmount ?? liability.amount) : new Prisma.Decimal(0);
        const collectedAmount = requestedAmount.minus(shortfallAmount);
        // Carry only what is still owed as a receivable; offset the rest
        // against the cash credits verified above.
        const outstanding = liability ? new Prisma.Decimal(liability.amount) : new Prisma.Decimal(0);
        return {
          storeId,
          sellerId,
          collectedAmount,
          shortfallAmount: outstanding,
          recoveredToCashAmount: cashByStoreId.get(storeId) || new Prisma.Decimal(0),
        };
      });

      const held = await refundHold(tx, refund.id, actor.id, sellerRefunds, 'consume');
      if (held !== refund.ledgerHold) throw ApiError.conflict('Refund hold mismatch');
      const { receivableEntryByStoreId } = await postRefund(tx, {
        held,
        eventId: refund.id,
        actorId: null,
        viaGateway: true,
        customerAmount: refund.amount,
        sellerRefunds,
        commissionAmount: commissionTotal,
      });

      // P2.9 — link each liability this refund created to the exact
      // LedgerEntry representing its own PLATFORM_RECEIVABLE DEBIT leg.
      // Necessarily a SEPARATE transaction from the liability's own
      // creation (refundDeliveredOrder's own $transaction, which ran
      // earlier and already committed) — GATEWAY refunds intentionally
      // defer all Ledger posting to this later confirmation, so the
      // liability-creation and liability-linking steps can never be made
      // atomic with each other for GATEWAY, only within each of their own
      // transactions individually (see refundDeliveredOrder's own
      // transactionality comment).
      // eslint-disable-next-line no-restricted-syntax
      for (const [storeId, liability] of liabilityByStoreId) {
        const entry = receivableEntryByStoreId.get(storeId);
        if (entry) {
          // eslint-disable-next-line no-await-in-loop
          await tx.sellerPayoutLiability.update({
            where: { id: liability.id },
            data: { ledgerReceivableEntryId: entry.id },
          });
        }
      }

      refund = await tx.paymentRefund.update({ where: { id: refund.id }, data: { ledgerStatus: 'POSTED' } });
    } else {
      throw ApiError.conflict('Refund accounting requires review');
    }

    await logAdminActivity(actor.id, `تأیید دستی استرداد درگاه پرداخت ${refund.id}`, { refundId }, tx);
    return refund;
  });
}

/**
 * Admin-only: the gateway DEFINITIVELY did not perform this refund. A pending or
 * unknown provider outcome must stay REQUESTED. In one transaction:
 * REQUESTED -> FAILED, seller clawbacks are credited back and the refund's
 * liabilities are closed. REFUND_RELEASE reverses any S2 hold. The
 * customer obligation remains open. Its reversal rows are kept for
 * audit and ignored by refundDeliveredOrder, so the items are refundable again.
 *
 * Cancellation and surplus-capture refunds have no seller effects.
 *
 * The schema has no VOIDED status, so a closed liability is RECOVERED (the only
 * terminal one) with `amount` unchanged and recoveredAt NULL. It is identified
 * as voided by its refund being FAILED; nothing was recovered.
 */
async function rejectGatewayRefund(refundId, reason, actor) {
  const result = await runSerializable(async (tx) => {
    const claimed = await tx.paymentRefund.updateMany({
      where: { id: refundId, status: 'REQUESTED', origin: { in: ['PRE_DELIVERY_CANCELLATION', 'POST_DELIVERY_REFUND'] } },
      data: { status: 'FAILED', decidedAt: new Date(), decidedById: actor.id, reason: reason || 'استرداد درگاه پرداخت رد شد' },
    });

    const refund = await tx.paymentRefund.findUnique({ where: { id: refundId } });
    if (!refund) throw ApiError.notFound('درخواست استرداد یافت نشد');
    if (claimed.count === 0) {
      if (refund.status === 'FAILED') return { refund, rejected: false };
      if (refund.status === 'PROCESSED') throw ApiError.conflict('استرداد تأییدشده قابل رد کردن نیست');
      // Legacy row with no origin: its side effects are unknown.
      throw ApiError.conflict('این استرداد قدیمی است و نیاز به تطبیق دستی دارد');
    }

    const obligation = refund.obligationId && await tx.refundObligation.findUnique({ where: { id: refund.obligationId } });
    if (!obligation || obligation.reviewRequired || obligation.completedAt) throw ApiError.conflict('Refund requires review');
    const liabilities = await tx.sellerPayoutLiability.findMany({ where: { refundId: refund.id } });
    // eslint-disable-next-line no-restricted-syntax
    for (const liability of liabilities) {
      // Partly recovered (possible only for rows recovered before this rule
      // existed) cannot be undone automatically: roll everything back.
      const untouched = liability.status === 'OUTSTANDING' && liability.originalAmount != null
        && new Prisma.Decimal(liability.amount).equals(liability.originalAmount);
      const closed = untouched ? await tx.sellerPayoutLiability.updateMany({ // eslint-disable-line no-await-in-loop
        where: { id: liability.id, status: 'OUTSTANDING', amount: liability.amount },
        data: { status: 'RECOVERED', reason: `لغو بدهی به‌دلیل رد استرداد ${refund.id}` },
      }) : { count: 0 };
      if (closed.count !== 1) {
        throw ApiError.conflict('بدهی این استرداد قبلاً تغییر کرده است؛ نیاز به تطبیق دستی دارد');
      }
    }
    if (refund.ledgerHold) {
      const entries = await tx.ledgerEntry.findMany({
        where: { journal: { eventType: 'REFUND_HOLD', eventId: refund.id }, direction: 'DEBIT' },
        include: { account: true },
      });
      const held = await refundHold(tx, refund.id, actor.id, entries.map((e) => ({
        sellerId: e.account.ownerId, collectedAmount: e.amount,
      })), 'release');
      if (!held) throw ApiError.conflict('Missing refund hold');
    }
    await logAdminActivity(actor.id, `رد استرداد درگاه پرداخت ${refund.id}`, { refundId }, tx);
    return { refund, rejected: true };
  });

  return result.refund;
}

/**
 * New attempt for a rejected cancellation or surplus-capture refund. The
 * rejected row is kept. Called through orders.service.js#retryRejectedRefund.
 */
async function retryCancellationRefund(refundId, idempotencyKey, actor) {
  const storedKey = `refund-retry:${refundId}:${idempotencyKey.toLowerCase()}`;
  const result = await prisma.$transaction(async (tx) => {
    const source = await tx.paymentRefund.findUnique({ where: { id: refundId } });
    // Lock the payment first, so concurrent retries run one after the other.
    const locked = await lockPayment(tx, source.paymentId);
    const replay = await tx.paymentRefund.findUnique({ where: { idempotencyKey: storedKey } });
    if (replay) return { refund: replay, replayed: true };

    if (source.status !== 'FAILED') throw ApiError.conflict('فقط استرداد ردشده قابل درخواست مجدد است');
    if (locked.count !== 1) throw ApiError.conflict('فقط پرداخت موفق قابل استرداد است');
    const payment = await tx.payment.findUnique({ where: { id: source.paymentId } });
    const outstanding = new Prisma.Decimal(payment.amount).minus(await sumProcessedRefunds(tx, payment.id));
    if (new Prisma.Decimal(source.amount).greaterThan(outstanding)) {
      throw ApiError.conflict('مبلغ استرداد از مبلغ باقیمانده بیشتر است');
    }

    const refund = await refundGateway(payment.id, source.amount, storedKey, actor, 'PRE_DELIVERY_CANCELLATION', tx, source.id);
    await logAdminActivity(actor.id, `درخواست مجدد استرداد ${refundId}`, { refundId }, tx);
    return { refund, replayed: false };
  });

  return result.refund;
}

module.exports = {
  listOpenObligations, pay, confirmGateway, getWallet, listAll, refundWallet, refundGateway, markGatewayRefundProcessed, rejectGatewayRefund, retryCancellationRefund, listRefunds,
};
