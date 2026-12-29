const { Prisma } = require('@prisma/client');
const D = (value) => new Prisma.Decimal(value);

// POSTED refunds alone reverse revenue. Compare individual legs rather than
// signed nets, which can hide duplicate debits or an offsetting credit.
function inspectCommissionRefunds({ refunds, settlements, items, accountById, journal, report, findings, manualReview }) {
  const allocations = new Map();
  for (const r of refunds.values()) {
    const details = { refundId: r.id };
    const j = journal('REFUND', r.id);
    const revenue = (j?.entries || []).filter((e) => accountById.get(e.accountId)?.ownerType === 'PLATFORM_REVENUE');
    if (!r.origin) {
      if (j || r.reversals.length) report(manualReview, 'UNKNOWN_COMMISSION_REFUND_ORIGIN', details);
      continue;
    }
    if (r.origin !== 'POST_DELIVERY_REFUND') {
      const cancellation = journal('PAYMENT_REVERSED', r.paymentId);
      if (r.reversals.length || revenue.length || cancellation?.entries.some((e) =>
        accountById.get(e.accountId)?.ownerType === 'PLATFORM_REVENUE')) {
        report(findings, 'UNEXPECTED_CANCELLATION_COMMISSION', details);
      }
      continue;
    }

    const posted = r.status === 'PROCESSED' && r.ledgerStatus === 'POSTED';
    if (!posted && revenue.length) report(findings, 'UNPOSTED_REFUND_REVENUE_MOVEMENT', details);
    if (r.status === 'FAILED') continue;
    let commission = D(0);
    let gross = D(0);
    const seen = new Set();
    for (const line of r.reversals) {
      const s = settlements.get(line.settlementId);
      const item = items.get(s?.orderItemId);
      const context = { ...details, settlementId: line.settlementId, reversalId: line.id };
      if (seen.has(line.settlementId)) report(findings, 'DUPLICATE_COMMISSION_REVERSAL', context);
      seen.add(line.settlementId);
      commission = commission.plus(line.refundedCommissionAmount);
      gross = gross.plus(line.refundedGrossAmount);
      if (!item || s.orderId !== r.orderId || item.orderId !== r.orderId || item.qty <= 0
        || line.refundedQty <= 0 || !item.priceSnapshot.times(line.refundedQty).eq(line.refundedGrossAmount)
        || line.refundedCommissionAmount.lt(0) || line.refundedSellerEarning.lt(0)
        || !line.refundedCommissionAmount.plus(line.refundedSellerEarning).eq(line.refundedGrossAmount)) {
        report(findings, 'INVALID_COMMISSION_REVERSAL', context);
        continue;
      }
      // The order service counts all non-failed claims in cumulative rounding.
      if (!allocations.has(s.id)) allocations.set(s.id, []);
      allocations.get(s.id).push(line);
    }
    if (!r.reversals.length || !gross.eq(r.amount)) report(findings, 'INCOMPLETE_REFUND_REVERSALS', details);
    if (!posted) continue;
    if (!j) report(findings, 'MISSING_COMMISSION_REFUND_JOURNAL', details);
    if (revenue.length > 1) report(findings, 'MULTIPLE_REFUND_REVENUE_LEGS', details);
    if (commission.gt(0) && !revenue.length) report(findings, 'MISSING_COMMISSION_DEBIT', details);
    for (const e of revenue) {
      const a = accountById.get(e.accountId);
      if (a.ownerId !== 'PLATFORM' || a.currency !== 'TMN' || e.currency !== 'TMN' || j.currency !== 'TMN'
        || e.direction !== 'DEBIT' || !commission.gt(0) || !e.amount.eq(commission)) {
        report(findings, 'COMMISSION_DEBIT_MISMATCH', { ...details, entryId: e.id, expected: commission, actual: e.amount });
      }
    }
  }

  // Check allocation independently even when the journal repeats a bad
  // reversal. Equal timestamps cannot establish the order of partial returns.
  for (const [settlementId, rows] of allocations) {
    const s = settlements.get(settlementId);
    const item = items.get(s.orderItemId);
    rows.sort((a, b) => a.createdAt - b.createdAt);
    let qty = D(0);
    let reversed = D(0);
    for (let i = 0; i < rows.length; i += 1) {
      const line = rows[i];
      qty = qty.plus(line.refundedQty);
      reversed = reversed.plus(line.refundedCommissionAmount);
      if (rows[i + 1]?.createdAt.getTime() === line.createdAt.getTime()) {
        report(manualReview, 'AMBIGUOUS_COMMISSION_SEQUENCE', { settlementId, reversalId: line.id });
        continue;
      }
      const expected = s.commissionAmount.times(qty).dividedBy(item.qty).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
      if (qty.gt(item.qty) || reversed.gt(s.commissionAmount) || !reversed.eq(expected)) {
        report(findings, 'CUMULATIVE_COMMISSION_MISMATCH', {
          settlementId, refundId: line.refundId, expected, actual: reversed,
        });
      }
    }
  }
}

module.exports = { inspectCommissionRefunds };
