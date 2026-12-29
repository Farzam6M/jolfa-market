// Snapshot-only classification. No external calls, writes or automatic attribution.
function inspectSettlements({ settlements, payments, orders, items, stores, accountById, journal, report, findings, manualReview }) {
  const captures = new Map();
  for (const p of payments.values()) {
    if (!['SUCCESS', 'REFUNDED'].includes(p.status)) continue;
    if (!captures.has(p.orderId)) captures.set(p.orderId, []);
    captures.get(p.orderId).push(p);
  }
  for (const s of settlements.values()) {
    const details = { settlementId: s.id, orderId: s.orderId };
    const order = orders.get(s.orderId);
    const item = items.get(s.orderItemId);
    if (!order || !item || item.orderId !== s.orderId || item.storeId !== s.storeId
      || !item.priceSnapshot.times(item.qty).eq(s.grossAmount) || stores.get(s.storeId)?.sellerId === order.userId) {
      report(findings, 'SETTLEMENT_SOURCE_MISMATCH', details);
      continue;
    }
    const candidates = captures.get(s.orderId) || [];
    if (candidates.length !== 1) {
      report(manualReview, candidates.length ? 'AMBIGUOUS_SETTLEMENT_FUNDING' : 'MISSING_SETTLEMENT_FUNDING', details);
      continue;
    }
    const [p] = candidates;
    if (p.method !== 'WALLET' || !p.walletAccountId) {
      report(manualReview, 'UNSUPPORTED_SETTLEMENT_FUNDING', { ...details, method: p.method });
      continue;
    }
    const j = journal('PAYMENT_CONFIRMED', p.id);
    const source = accountById.get(p.walletAccountId);
    if (!p.amount.eq(order.total) || !order.subtotal.plus(order.shippingFee).eq(order.total)
      || source?.ownerType !== 'CUSTOMER_WALLET' || source.ownerId !== order.userId
      || j?.currency !== 'TMN' || j.entries.length !== 2
      || j.entries.some((e) => !e.amount.eq(p.amount) || e.currency !== 'TMN' || accountById.get(e.accountId)?.currency !== 'TMN')
      || !j.entries.some((e) => e.accountId === p.walletAccountId && e.direction === 'DEBIT')
      || !j.entries.some((e) => e.direction === 'CREDIT' && accountById.get(e.accountId)?.ownerType === 'PLATFORM_CASH'
        && accountById.get(e.accountId)?.ownerId === 'PLATFORM')
      || journal('PAYMENT_REVERSED', p.id)) {
      report(findings, 'SETTLEMENT_CAPTURE_MISMATCH', details);
    }
  }
}

function inspectOutcomes({ payouts, report, findings, manualReview }) {
  const references = new Map();
  for (const p of payouts.values()) {
    const details = { payoutId: p.id };
    const { resolution: r, bankProof: b, nonPayment: n } = p;
    // Never print account details, evidence locators or raw references.
    for (const record of [{ bankReference: p.bankReference, evidence: p.bankEvidence }, r, b, n]) {
      if (!record) continue;
      for (const field of ['bankReference', 'evidence']) {
        const value = record[field]?.trim();
        if (!value) continue;
        const key = field + ':' + value;
        if (!references.has(key)) references.set(key, new Set());
        references.get(key).add(p.id);
      }
    }
    const final = ['PROCESSED', 'FAILED'].includes(p.status);
    if (final && (!b || !r)) report(manualReview, 'HISTORICAL_OUTCOME_WITHOUT_INDEPENDENT_REVIEW', details);
    if (!final && (r || b || n)) {
      report(manualReview, !b ? 'AWAITING_INDEPENDENT_EVIDENCE' : !r ? 'AWAITING_PROPOSAL' : 'AWAITING_REVIEW', details);
    }
    if (r && b && (r.outcome !== b.outcome || r.bankReference !== b.bankReference || r.evidence !== b.evidence)) {
      report(findings, 'PROPOSAL_BANK_CONFLICT', details);
    }
    if (b && (b.currency !== 'TMN' || !b.amount.eq(p.amount) || b.bankIban !== p.bankIban
      || !p.approvedAt || b.verifiedAt < (p.dispatchAt || p.approvedAt) || b.verifiedAt > b.importedAt
      || (b.outcome === 'FAILED' && (!n || n.bankReference !== b.bankReference || n.evidence !== b.evidence))
      || (b.outcome === 'PROCESSED' && n)
      || (final && (b.outcome !== p.status || b.bankReference !== p.bankReference || b.evidence !== p.bankEvidence)))) {
      report(findings, 'BANK_FINALITY_MISMATCH', details);
    }
    if (r && final && (!p.processedById || [r.proposedById, p.sellerId, p.dispatchById, p.investigationById].includes(p.processedById))) {
      report(findings, 'PAYOUT_REVIEWER_CONFLICT', details);
    }
    if (p.dispatchReady && (p.status !== 'APPROVED' || p.dispatchAt || p.investigationAt || r || b || n)) {
      report(findings, 'UNSAFE_DISPATCH_STATE', details);
    }
  }
  for (const [key, ids] of references) {
    if (ids.size > 1) report(findings, 'CROSS_PAYOUT_REFERENCE_CONFLICT', {
      field: key.startsWith('evidence:') ? 'evidence' : 'bankReference', payoutIds: [...ids],
    });
  }
}

module.exports = { inspectSettlements, inspectOutcomes };
