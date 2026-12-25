const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const { prisma } = require('../../config/database');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { pushNotification } = require('../notifications/notifications.service');
const { logAdminActivity } = require('../admin/admin.service');
const gatewayProvider = require('./gateway.provider');
const { getSellerAvailableFunds, isRefundAfterOpening } = require('../ledger/seller-funds');
const { LEDGER_CURRENCY } = require('../ledger/ledger.constants');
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
  // Serializable: the seller-funds read and the wallet debit must see one state.
  return runSerializable(async (tx) => {
    // Everything the payment depends on is re-read inside each attempt.
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw ApiError.notFound('سفارش یافت نشد');
    if (order.userId !== userId) throw ApiError.forbidden('این سفارش متعلق به شما نیست');

    // Atomic claim: order flips PENDING -> CONFIRMED only if it's still
    // PENDING. A concurrent duplicate request for the same order (double
    // form submit, retried click) loses this race instead of both debiting
    // the wallet and creating two SUCCESS payments for one order.
    const claimed = await tx.order.updateMany({
      where: { id: order.id, userId, status: 'PENDING' }, data: { status: 'CONFIRMED' },
    });
    if (claimed.count === 0) throw ApiError.conflict('این سفارش قبلاً پرداخت شده یا در وضعیت دیگری است');

    // Atomic debit: the previous implementation did findUnique (read balance)
    // then a separate update({decrement}) (write) — a read-check-write that
    // is not atomic under Postgres's default Read Committed isolation. Two
    // concurrent payWithWallet calls for two different orders could both
    // read the same starting balance, both see it as "enough", and both
    // proceed to decrement, driving balance negative. This single
    // conditional updateMany (balance: {gte: amount}) makes "is there enough
    // balance" and "debit it" one atomic database operation — the same
    // compare-and-swap pattern already used for stock (checkout, see
    // orders.service.js) and for the order/payment status claims above and
    // in confirmGateway(). Wallet.userId is @unique, so this always targets
    // at most one row.
    //
    // Not-found and insufficient-balance are intentionally not
    // distinguished here (same as before): whether the wallet is missing or
    // its balance is too low, count will be 0 and the same message is
    // thrown, preserving the exact error behavior of the prior
    // implementation.
    // Funds recorded in this user's SELLER_WALLET Ledger account are not
    // spendable as customer money. Seller money that was never journalled there
    // is NOT protected: it cannot be told apart in the shared wallet (F4, open).
    const sellerFunds = Prisma.Decimal.max(0, await getSellerAvailableFunds(tx, userId, { forCustomerSpend: true }));
    const debited = await tx.wallet.updateMany({
      where: { userId, balance: { gte: sellerFunds.plus(order.total) } },
      data: { balance: { decrement: order.total } },
    });
    if (debited.count !== 1) {
      throw ApiError.badRequest('موجودی کیف پول کافی نیست');
    }
    const wallet = await tx.wallet.findUnique({ where: { userId } });
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id, type: 'DEBIT', amount: order.total, reason: `پرداخت سفارش ${order.orderNumber}`, refId: order.id,
      },
    });
    const payment = await tx.payment.create({
      data: {
        orderId: order.id, method: 'WALLET', amount: order.total, status: 'SUCCESS', paidAt: new Date(),
      },
    });

    // Ledger — PAYMENT_CONFIRMED (WALLET variant): posted in the SAME
    // transaction as the wallet debit and Payment.create above, mirroring
    // confirmGateway's own GATEWAY-only postPaymentConfirmed call. eventId
    // = the WALLET Payment.id just created — never collides with a GATEWAY
    // Payment.id (see ledger.constants.js's EVENT_ACCOUNT_MAP comment).
    await postWalletPaymentConfirmed(tx, {
      eventId: payment.id,
      actorId: null,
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
  if (order.status !== 'PENDING') throw ApiError.conflict('این سفارش قبلاً پرداخت شده یا در وضعیت دیگری است');

  const payment = method === 'WALLET' ? await payWithWallet(order.id, userId) : await initGatewayPayment(order);

  if (payment.status === 'SUCCESS') {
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

async function getWallet(userId) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId },
    include: { transactions: { orderBy: { createdAt: 'desc' }, take: 50 } },
  });
  if (!wallet) throw ApiError.notFound('کیف پول یافت نشد');
  return wallet;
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
async function listRefunds({ status = 'REQUESTED', page = 1, pageSize = 20 } = {}) {
  const where = { status };
  const [items, total] = await Promise.all([
    prisma.paymentRefund.findMany({
      where,
      include: {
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
async function refundWallet(paymentId, amount, idempotencyKey, actor, origin, tx = prisma, fullRefundableAmount = null) {
  if (origin !== 'PRE_DELIVERY_CANCELLATION' && origin !== 'POST_DELIVERY_REFUND') {
    throw ApiError.internal('refundWallet requires an explicit origin (PRE_DELIVERY_CANCELLATION or POST_DELIVERY_REFUND)');
  }

  // The lock below only holds inside a transaction, so open one if needed.
  if (tx === prisma) {
    return prisma.$transaction((t) => refundWallet(paymentId, amount, idempotencyKey, actor, origin, t, fullRefundableAmount));
  }
  await lockPayment(tx, paymentId);

  const existing = await tx.paymentRefund.findUnique({ where: { idempotencyKey } });
  if (existing) return existing; // Idempotent replay — no second credit, no duplicate row.

  const payment = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw ApiError.notFound('پرداخت یافت نشد');
  if (payment.status !== 'SUCCESS') throw ApiError.conflict('فقط پرداخت موفق قابل استرداد است');
  await assertNoPendingRefund(tx, payment.id);

  const order = await tx.order.findUnique({ where: { id: payment.orderId } });

  // Atomic credit — same conditional-updateMany pattern as every other
  // wallet mutation in this codebase (payWithWallet's debit,
  // orders.service.js#settleDeliveredOrder's seller credit). A missing
  // wallet (should be impossible) surfaces as count !== 1 and throws,
  // rolling back the whole refund rather than silently losing the credit.
  const credited = await tx.wallet.updateMany({
    where: { userId: order.userId },
    data: { balance: { increment: amount } },
  });
  if (credited.count !== 1) throw ApiError.internal('کیف پول مشتری برای استرداد یافت نشد');

  const wallet = await tx.wallet.findUnique({ where: { userId: order.userId } });
  await tx.walletTransaction.create({
    data: {
      walletId: wallet.id, type: 'CREDIT', amount, reason: `استرداد سفارش ${order.orderNumber}`, refId: payment.id,
    },
  });

  const refund = await tx.paymentRefund.create({
    data: {
      paymentId: payment.id,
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
async function refundGateway(paymentId, amount, idempotencyKey, actor, origin, tx = prisma) {
  if (origin !== 'PRE_DELIVERY_CANCELLATION' && origin !== 'POST_DELIVERY_REFUND') {
    throw ApiError.internal('refundGateway requires an explicit origin (PRE_DELIVERY_CANCELLATION or POST_DELIVERY_REFUND)');
  }

  // The lock below only holds inside a transaction, so open one if needed.
  if (tx === prisma) {
    return prisma.$transaction((t) => refundGateway(paymentId, amount, idempotencyKey, actor, origin, t));
  }
  await lockPayment(tx, paymentId);

  const existing = await tx.paymentRefund.findUnique({ where: { idempotencyKey } });
  if (existing) return existing;

  const payment = await tx.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw ApiError.notFound('پرداخت یافت نشد');
  if (payment.status !== 'SUCCESS') throw ApiError.conflict('فقط پرداخت موفق قابل استرداد است');
  await assertNoPendingRefund(tx, payment.id);

  return tx.paymentRefund.create({
    data: {
      paymentId: payment.id,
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

/**
 * Guard for confirming (`posting`) or rejecting a delivered-item GATEWAY refund.
 * Confirming debits the seller's Ledger account and rejecting credits the
 * seller's wallet, both for what was collected when the refund was requested.
 * Refuses, for manual review, unless the records show that:
 *   - that wallet debit exists;
 *   - it is not already part of the account's opening balance;
 *   - (confirming) the account holds enough, so it was funded in the Ledger.
 * A store that collected nothing (full shortfall) needs no proof.
 */
async function assertSellerEffectsProvable(tx, refund, { posting }) {
  const reversals = await tx.orderItemSettlementReversal.findMany({
    where: { refundId: refund.id },
    include: { settlement: { include: { store: { select: { sellerId: true } } } } },
  });
  const liabilities = await tx.sellerPayoutLiability.findMany({ where: { refundId: refund.id } });

  const stores = new Map(); // storeId -> { sellerId, collected, settlementIds }
  reversals.forEach((reversal) => {
    const { storeId } = reversal.settlement;
    const store = stores.get(storeId)
      || { sellerId: reversal.settlement.store.sellerId, collected: new Prisma.Decimal(0), settlementIds: [] };
    store.collected = store.collected.plus(reversal.refundedSellerEarning);
    store.settlementIds.push(reversal.settlementId);
    stores.set(storeId, store);
  });
  liabilities.forEach((liability) => {
    const store = stores.get(liability.storeId);
    if (store) store.collected = store.collected.minus(liability.originalAmount ?? liability.amount);
  });

  const refuse = (why) => {
    logger.warn(`PaymentRefund ${refund.id}: seller effects cannot be established (${why}); left REQUESTED for manual review`);
    throw ApiError.conflict('سوابق مالی فروشنده برای این استرداد قطعی نیست؛ نیاز به بررسی دستی دارد');
  };

  const sellers = new Map(); // sellerId -> { collected, settlementIds }
  // eslint-disable-next-line no-restricted-syntax
  for (const [storeId, { sellerId, collected, settlementIds }] of stores) {
    if (!collected.greaterThan(0)) continue; // eslint-disable-line no-continue
    // eslint-disable-next-line no-await-in-loop
    const debit = await tx.walletTransaction.findFirst({
      where: {
        wallet: { userId: sellerId }, type: 'DEBIT', refId: storeId, amount: collected,
      },
    });
    if (!debit) refuse('NO_MATCHING_WALLET_DEBIT');
    const seller = sellers.get(sellerId) || { collected: new Prisma.Decimal(0), settlementIds: [] };
    seller.collected = seller.collected.plus(collected);
    seller.settlementIds.push(...settlementIds);
    sellers.set(sellerId, seller);
  }

  // eslint-disable-next-line no-restricted-syntax
  for (const [sellerId, { collected, settlementIds }] of sellers) {
    // eslint-disable-next-line no-await-in-loop
    const account = await tx.account.findUnique({
      where: { ownerType_ownerId_currency: { ownerType: 'SELLER_WALLET', ownerId: sellerId, currency: LEDGER_CURRENCY } },
    });
    if (account) {
      // eslint-disable-next-line no-await-in-loop
      const opening = await tx.journal.findUnique({
        where: { eventType_eventId: { eventType: 'OPENING_BALANCE', eventId: `OPENING_BALANCE:${account.id}` } },
      });
      // eslint-disable-next-line no-await-in-loop
      if (opening && !(await isRefundAfterOpening(tx, account.id, settlementIds))) refuse('MAY_BE_IN_OPENING_BALANCE');
    }
    if (posting && (!account || new Prisma.Decimal(account.balance).lessThan(collected))) refuse('SELLER_ACCOUNT_NOT_FUNDED');
  }
}

/**
 * Admin-only manual confirmation that a GATEWAY refund actually happened
 * on the gateway's side (no gateway webhook exists for this — see
 * refundGateway's comment). Atomic claim (updateMany REQUESTED ->
 * PROCESSED) so two concurrent "mark processed" calls for the same refund
 * can only succeed once; the loser gets back the already-processed row as
 * a graceful no-op instead of double-counting toward the payment total.
 *
 * P2.4 — this is also the ONLY place a GATEWAY refund's Ledger event is
 * posted (never at refund-request time in refundWallet/refundGateway — see
 * their own doc comments): only the caller that actually wins the
 * REQUESTED -> PROCESSED claim above may post, and it branches strictly on
 * the PERSISTED refund.origin / refund.ledgerStatus — never inferred from
 * current OrderItemSettlement/Wallet.balance state (see
 * payments.service.js#refundWallet's `origin`/`ledgerStatus` doc comment
 * and PaymentRefundOrigin/PaymentRefundLedgerStatus's own schema.prisma
 * comments):
 *
 *   - origin === 'PRE_DELIVERY_CANCELLATION': no settlement to reverse —
 *     posts PAYMENT_REVERSED (GATEWAY leg), eventId = Payment.id, then
 *     flips ledgerStatus -> 'POSTED'.
 *   - origin === 'POST_DELIVERY_REFUND' && (ledgerStatus === 'POSTABLE' ||
 *     ledgerStatus === 'SHORTFALL_HELD'):
 *     [P2.9 — Model C, P2.8 Finding A] Cases A and B are now ONE branch —
 *     previously POSTABLE posted a clean REFUND and SHORTFALL_HELD posted
 *     nothing at all (P2.8 Finding A: the entire journal, including the
 *     clean legs, was lost). Reconstructs each STORE's requested clawback
 *     (summed from the OrderItemSettlementReversal rows THIS refund
 *     created, grouped by settlement.storeId — never recomputed from
 *     current wallet state), looks up that exact (refund.id, storeId)'s
 *     SellerPayoutLiability row if one exists, and uses its IMMUTABLE
 *     `originalAmount` (never the mutable, possibly-already-partially-
 *     recovered `amount`) to split requestedAmount into
 *     collectedAmount/shortfallAmount per store — see F2/originalAmount's
 *     own doc comments for why store-scoping (not seller-scoping) and
 *     originalAmount (not amount) are both required for this to be
 *     correct after arbitrary delay and arbitrary intervening partial
 *     recovery. Posts REFUND with the resulting per-store legs (a store
 *     with no liability row simply has shortfallAmount = 0, reproducing
 *     the old Case A shape exactly; the credit goes to
 *     PAYMENT_GATEWAY_CLEARING, not CUSTOMER_WALLET), links every liability created by
 *     this refund to its own PLATFORM_RECEIVABLE LedgerEntry, then flips
 *     ledgerStatus -> 'POSTED' either way.
 *   - origin/ledgerStatus NULL (legacy row, created before P2.4): money
 *     movement above is NOT blocked by this — only the automated Ledger
 *     posting is skipped, logged for manual reconciliation rather than
 *     guessed.
 */
async function markGatewayRefundProcessed(refundId, actor) {
  return runSerializable(async (tx) => {
    const claimed = await tx.paymentRefund.updateMany({
      where: { id: refundId, status: 'REQUESTED' },
      data: { status: 'PROCESSED', processedAt: new Date() },
    });

    let refund = await tx.paymentRefund.findUnique({ where: { id: refundId } });
    if (!refund) throw ApiError.notFound('درخواست استرداد یافت نشد');
    if (refund.status === 'FAILED') throw ApiError.conflict('این درخواست استرداد قبلاً رد شده است');
    if (claimed.count === 0) return refund; // Already PROCESSED — no-op, no second Ledger posting.

    const payment = await tx.payment.findUnique({ where: { id: refund.paymentId } });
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
      await assertSellerEffectsProvable(tx, refund, { posting: true });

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

      const { receivableEntryByStoreId } = await postRefund(tx, {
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
      // Case D — legacy row: origin and/or ledgerStatus is NULL, meaning
      // this PaymentRefund predates the P2.4 columns. Do NOT infer origin
      // from settlement existence, and do NOT infer shortfall from current
      // Wallet.balance — both are exactly the guesses this design forbids.
      // The money-movement transition above still applies unmodified;
      // only the automated Ledger posting is skipped here, flagged for
      // manual reconciliation via the existing logging convention.
      logger.warn(`markGatewayRefundProcessed: PaymentRefund ${refund.id} has no origin/ledgerStatus (pre-P2.4 legacy row) — REQUESTED->PROCESSED transition applied normally, but no Ledger journal was posted; needs manual reconciliation`);
    }

    return refund;
  }).then(async (refund) => {
    await logAdminActivity(actor.id, `تأیید دستی استرداد درگاه پرداخت ${refund.id}`);
    return refund;
  });
}

/**
 * Admin-only: the gateway DEFINITIVELY did not perform this refund. A pending or
 * unknown provider outcome must stay REQUESTED. In one transaction:
 * REQUESTED -> FAILED, seller clawbacks are credited back and the refund's
 * liabilities are closed. No Journal is posted, because a GATEWAY
 * refund posts nothing before confirmation. Its reversal rows are kept for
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
      data: { status: 'FAILED', reason: reason || 'استرداد درگاه پرداخت رد شد' },
    });

    const refund = await tx.paymentRefund.findUnique({ where: { id: refundId } });
    if (!refund) throw ApiError.notFound('درخواست استرداد یافت نشد');
    if (claimed.count === 0) {
      if (refund.status === 'FAILED') return { refund, rejected: false };
      if (refund.status === 'PROCESSED') throw ApiError.conflict('استرداد تأییدشده قابل رد کردن نیست');
      // Legacy row with no origin: its side effects are unknown.
      throw ApiError.conflict('این استرداد قدیمی است و نیاز به تطبیق دستی دارد');
    }

    if (refund.origin === 'POST_DELIVERY_REFUND') await assertSellerEffectsProvable(tx, refund, { posting: false });

    const order = await tx.order.findUnique({ where: { id: refund.orderId } });
    const reversals = await tx.orderItemSettlementReversal.findMany({
      where: { refundId: refund.id },
      include: { settlement: { include: { store: { select: { sellerId: true } } } } },
    });
    const storeTotals = new Map(); // storeId -> { sellerId, amount }
    reversals.forEach((reversal) => {
      const { storeId } = reversal.settlement;
      const total = storeTotals.get(storeId)
        || { sellerId: reversal.settlement.store.sellerId, amount: new Prisma.Decimal(0) };
      total.amount = total.amount.plus(reversal.refundedSellerEarning);
      storeTotals.set(storeId, total);
    });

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
      const total = storeTotals.get(liability.storeId);
      total.amount = total.amount.minus(liability.originalAmount);
    }

    // What remains per store is exactly what was taken from the wallet.
    // eslint-disable-next-line no-restricted-syntax
    for (const [storeId, { sellerId, amount }] of storeTotals) {
      if (!amount.greaterThan(0)) continue; // eslint-disable-line no-continue
      // eslint-disable-next-line no-await-in-loop
      const credited = await tx.wallet.updateMany({ where: { userId: sellerId }, data: { balance: { increment: amount } } });
      if (credited.count !== 1) throw ApiError.internal('کیف پول فروشنده برای بازگشت وجه یافت نشد');
      // eslint-disable-next-line no-await-in-loop
      const wallet = await tx.wallet.findUnique({ where: { userId: sellerId } });
      // eslint-disable-next-line no-await-in-loop
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id, type: 'CREDIT', amount, reason: `بازگشت وجه به‌دلیل رد استرداد سفارش ${order.orderNumber}`, refId: storeId,
        },
      });
    }

    return { refund, rejected: true };
  });

  if (result.rejected) await logAdminActivity(actor.id, `رد استرداد درگاه پرداخت ${result.refund.id}`);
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

    const refund = await refundGateway(payment.id, source.amount, storedKey, actor, 'PRE_DELIVERY_CANCELLATION', tx);
    return { refund, replayed: false };
  });

  if (!result.replayed) await logAdminActivity(actor.id, `درخواست مجدد استرداد ${refundId}`);
  return result.refund;
}

module.exports = {
  pay, confirmGateway, getWallet, listAll, refundWallet, refundGateway, markGatewayRefundProcessed, rejectGatewayRefund, retryCancellationRefund, listRefunds,
};
