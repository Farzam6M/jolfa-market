const { Prisma } = require('@prisma/client');
const ApiError = require('../../utils/ApiError');

function sameAttempt(row, paymentId, amount, origin) {
  if (row.paymentId !== paymentId || !row.amount.eq(amount) || row.origin !== origin) {
    throw ApiError.conflict('Refund replay mismatch');
  }
  return row;
}

// Call with the payment locked. Preserve the debt across rejected attempts.
async function openObligation(tx, payment, amount, sourceKey, actor, origin, options = {}) {
  const { retryOf, reviewRequired = false, evidence } = options;
  const open = await tx.refundObligation.findMany({ where: { paymentId: payment.id, completedAt: null } });
  if (retryOf) {
    const source = await tx.paymentRefund.findUnique({ where: { id: retryOf } });
    const debt = open.find((o) => o.id === source?.obligationId);
    if (!debt || debt.reviewRequired || source.status !== 'FAILED') throw ApiError.conflict('Refund requires review');
    return sameAttempt(debt, payment.id, amount, origin);
  }
  if (open.length) throw ApiError.conflict('Resolve the existing refund obligation first');
  const prior = await tx.paymentRefund.aggregate({
    where: { paymentId: payment.id, status: 'PROCESSED' }, _sum: { amount: true },
  });
  const value = new Prisma.Decimal(amount);
  if (!value.isInteger() || value.lte(0) || value.plus(prior._sum.amount || 0).gt(payment.amount)) {
    throw ApiError.conflict('Invalid cumulative refund');
  }
  return tx.refundObligation.create({
    data: { paymentId: payment.id, amount, sourceKey, origin, requestedById: actor.id, reviewRequired, evidence },
  });
}

async function completeObligation(tx, id, paymentId, amount) {
  if (!id) throw ApiError.conflict('Missing refund obligation');
  const claimed = await tx.refundObligation.updateMany({
    where: { id, paymentId, amount, completedAt: null, reviewRequired: false },
    data: { completedAt: new Date() },
  });
  if (claimed.count !== 1) throw ApiError.conflict('Refund requires reconciliation');
}

module.exports = { sameAttempt, openObligation, completeObligation };
