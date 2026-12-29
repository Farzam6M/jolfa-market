const { Prisma } = require('@prisma/client');
const { PLATFORM_LEDGER_OWNER_ID, LEDGER_CURRENCY } = require('../../src/modules/ledger/ledger.constants');

const money = (x) => new Prisma.Decimal(x);
const signed = (direction, amount) => direction === 'CREDIT' ? money(amount) : money(amount).neg();
const leg = (accountId, direction, amount) => ({ accountId, direction, amount: money(amount).toFixed() });
const index = (rows) => new Map(rows.map((r) => [r.id, r]));
const key = (type, id) => type + ':' + id;
const ordered = { orderBy: { id: 'asc' } };

// Read only. No classification by user role, store membership, order ownership
// alone, free-text reason, relative timestamps or remaining wallet balance.
async function inventory(tx) {
  const cases = await tx.legacyWalletReview.findMany({ where: { releasedAt: null }, orderBy: { userId: 'asc' } });
  const wallets = index(await tx.wallet.findMany({ ...ordered, include: { transactions: ordered } }));
  const references = new Map();
  for (const w of wallets.values()) {
    for (const t of w.transactions) {
      const id = key(t.type, t.refId);
      references.set(id, (references.get(id) || 0) + 1);
    }
  }
  const bindings = await tx.accountWallet.findMany(ordered);
  const accounts = index(await tx.account.findMany(ordered));
  const journals = await tx.journal.findMany({ ...ordered, include: { entries: ordered } });
  const events = new Map(journals.map((j) => [key(j.eventType, j.eventId), j]));
  const orders = index(await tx.order.findMany(ordered));
  const payments = await tx.payment.findMany(ordered);
  const settlements = await tx.orderItemSettlement.findMany({
    ...ordered, include: { orderItem: true, store: { select: { sellerId: true } }, reversals: ordered },
  });
  const refunds = await tx.paymentRefund.findMany(ordered);
  const debts = await tx.refundObligation.findMany({
    where: { OR: [{ completedAt: null }, { reviewRequired: true }] }, ...ordered,
    select: { id: true, paymentId: true, reviewRequired: true, amount: true, origin: true },
  });
  const payouts = await tx.historicalPayoutReview.findMany({ orderBy: { payoutId: 'asc' } });
  const investigations = await tx.payoutRequest.findMany({
    where: { status: 'APPROVED', investigationAt: { not: null } }, ...ordered,
    select: { id: true, sellerId: true },
  });
  const liabilities = await tx.sellerPayoutLiability.findMany({ where: { status: 'OUTSTANDING' }, ...ordered });
  const byItem = new Map(settlements.map((s) => [s.orderItemId, s]));
  const platform = (type) => [...accounts.values()].find((a) => a.ownerType === type
    && a.ownerId === PLATFORM_LEDGER_OWNER_ID && a.currency === LEDGER_CURRENCY && a.status === 'ACTIVE');
  const cash = platform('PLATFORM_CASH');
  const revenue = platform('PLATFORM_REVENUE');
  const histories = new Map();
  const invalid = new Set();
  for (const j of journals) {
    let net = money(0);
    for (const e of j.entries) {
      if (!histories.has(e.accountId)) histories.set(e.accountId, []);
      histories.get(e.accountId).push({ j, e });
      net = net.plus(signed(e.direction, e.amount));
    }
    if (!net.isZero() || j.entries.length < 2 || j.currency !== LEDGER_CURRENCY
      || j.entries.some((e) => e.currency !== j.currency || accounts.get(e.accountId)?.currency !== j.currency
        || !e.amount.isInteger() || !e.amount.gt(0))) invalid.add(j.id);
  }
  function cacheOk(id) {
    const rows = histories.get(id) || [];
    return rows.every(({ j }) => !invalid.has(j.id))
      && rows.reduce((v, { e }) => v.plus(signed(e.direction, e.amount)), money(0)).eq(accounts.get(id).balance);
  }
  function exact(j, expected) {
    return j && !j.postingTransaction && !invalid.has(j.id) && j.entries.length === expected.length
      && expected.every((l) => j.entries.filter((e) => e.accountId === l.accountId
        && e.direction === l.direction && e.amount.eq(l.amount)).length === 1);
  }
  function captured(p, order) {
    const j = events.get(key('PAYMENT_CONFIRMED', p.id));
    if (!cash || !j || !order || !p.amount.eq(order.total) || !['SUCCESS', 'REFUNDED'].includes(p.status)) return false;
    const source = p.method === 'WALLET'
      ? bindings.find((b) => b.userId === order.userId && b.side === 'CUSTOMER' && b.currency === LEDGER_CURRENCY)
      : null;
    // A gateway status alone cannot prove external settlement.
    const account = accounts.get(source?.accountId);
    return account?.ownerType === 'CUSTOMER_WALLET' && account.ownerId === order.userId && cacheOk(account.id) && exact(j, [leg(source.accountId, 'DEBIT', p.amount), leg(cash.id, 'CREDIT', p.amount)]);
  }

  const paymentById = index(payments);
  const unresolvedOrders = new Set(debts.map((d) => paymentById.get(d.paymentId)?.orderId));
  const items = await tx.orderItem.findMany({ include: { store: { select: { sellerId: true } } } });
  const unresolvedUsers = new Set();
  for (const item of items) {
    if (unresolvedOrders.has(item.orderId)) {
      unresolvedUsers.add(item.store.sellerId);
      unresolvedUsers.add(orders.get(item.orderId)?.userId);
    }
  }
  const positions = cases.map((review) => {
    const { userId } = review;
    const wallet = wallets.get(review.walletId);
    const rows = wallet?.transactions || [];
    const reasons = new Set();
    const holds = [];
    const corrections = [];
    const owned = bindings.filter((b) => b.userId === userId);
    const accountFor = (side) => owned.find((b) => b.side === side && b.currency === LEDGER_CURRENCY)?.accountId;
    const historical = new Set();
    const positionsBySide = owned.map((b) => {
      const a = accounts.get(b.accountId);
      if (!a || a.ownerId !== userId || a.ownerType !== b.side + '_WALLET' || a.status !== 'ACTIVE'
        || a.currency !== LEDGER_CURRENCY || b.currency !== a.currency || !cacheOk(a.id)
        || b.cutoverBalance.lt(0) || a.balance.lt(b.cutoverBalance)) reasons.add('INVALID_BINDING_OR_BALANCE');
      const old = (histories.get(b.accountId) || []).filter(({ j }) => !j.postingTransaction);
      old.forEach(({ e }) => historical.add(e.id));
      const net = old.reduce((v, { e }) => v.plus(signed(e.direction, e.amount)), money(0));
      if (!net.eq(b.cutoverBalance)) reasons.add('CUTOVER_DRIFT');
      return { side: b.side, accountId: b.accountId, cutover: b.cutoverBalance, current: a?.balance,
        historicalEntries: old.map(({ j, e }) => ({ id: e.id, journalId: j.id, type: j.eventType, source: j.eventId,
          amount: e.amount, direction: e.direction })) };
    });
    if (!accountFor('CUSTOMER') || [...accounts.values()].some((a) => a.ownerId === userId
      && ['CUSTOMER_WALLET', 'SELLER_WALLET'].includes(a.ownerType) && !owned.some((b) => b.accountId === a.id))) {
      reasons.add('MISSING_BINDING');
    }
    if (!wallet || wallet.userId !== userId || review.snapshot == null || !wallet.balance.eq(review.snapshot)
      || BigInt(rows.length) !== review.historyCount || !rows.length || wallet.balance.lt(0)
      || !rows.reduce((v, t) => v.plus(signed(t.type, t.amount)), money(0)).eq(wallet.balance)) {
      reasons.add('UNPROVEN_SNAPSHOT');
    }
    if (unresolvedUsers.has(userId)) reasons.add('REFUND_REVIEW');
    for (const p of payouts.filter((r) => r.sellerId === userId)) holds.push(p.payoutId);
    for (const p of investigations.filter((r) => r.sellerId === userId)) holds.push(p.id);
    if (holds.length) reasons.add('PAYOUT_REVIEW');
    if (liabilities.some((l) => l.sellerId === userId)) reasons.add('OUTSTANDING_LIABILITY');

    const transactions = rows.map((t) => {
      const row = { id: t.id, refId: t.refId, direction: t.type, amount: t.amount, classification: 'UNCLASSIFIED' };
      if (!t.refId || !t.amount.gt(0) || !t.amount.isInteger()) return row;
      const s = byItem.get(t.refId);
      const order = orders.get(t.refId);
      const payment = paymentById.get(t.refId);
      if ([s, order, payment].filter(Boolean).length !== 1) return row;
      const source = key(t.type, t.refId);
      if (references.get(source) !== 1) return row;
      function link(j, side) {
        const matches = j?.entries.filter((e) => e.accountId === accountFor(side)
          && e.direction === t.type && e.amount.eq(t.amount));
        if (!j || invalid.has(j.id) || matches.length !== 1 || !historical.delete(matches[0].id)) return row;
        return { ...row, classification: 'MATCHED', side, journalId: j.id, entryId: matches[0].id };
      }
      if (order && t.type === 'DEBIT' && order.userId === userId && order.total.eq(t.amount)) {
        const paid = payments.filter((p) => p.orderId === order.id && captured(p, order));
        if (paid.length === 1) return link(events.get(key('PAYMENT_CONFIRMED', paid[0].id)), 'CUSTOMER');
      }
      if (payment && t.type === 'CREDIT' && orders.get(payment.orderId)?.userId === userId
          && captured(payment, orders.get(payment.orderId))) {
        const matches = refunds.filter((r) => r.paymentId === payment.id && r.orderId === payment.orderId
          && r.status === 'PROCESSED' && r.ledgerStatus === 'POSTED' && r.amount.eq(t.amount) && r.origin);
        if (matches.length === 1) {
          const r = matches[0];
          return link(events.get(r.origin === 'POST_DELIVERY_REFUND' ? key('REFUND', r.id)
            : key('PAYMENT_REVERSED', payment.id)), 'CUSTOMER');
        }
      }
      if (!s || t.type !== 'CREDIT' || !accountFor('SELLER') || s.store.sellerId !== userId
        || s.orderItem.storeId !== s.storeId || s.orderItem.orderId !== s.orderId || !s.sellerEarning.eq(t.amount)
        || !s.grossAmount.eq(s.orderItem.priceSnapshot.times(s.orderItem.qty))
        || !s.grossAmount.eq(s.commissionAmount.plus(t.amount)) || s.commissionAmount.lt(0)
        || !cash || (s.commissionAmount.gt(0) && !revenue)) return row;
      const legs = [leg(cash.id, 'DEBIT', s.grossAmount), leg(accountFor('SELLER'), 'CREDIT', t.amount)];
      if (s.commissionAmount.gt(0)) legs.push(leg(revenue.id, 'CREDIT', s.commissionAmount));
      const j = events.get(key('SETTLEMENT', s.id));
      if (j) return exact(j, legs) ? link(j, 'SELLER') : row;
      const sale = orders.get(s.orderId);
      const saleItems = items.filter((i) => i.orderId === s.orderId);
      const subtotal = saleItems.reduce((sum, i) => sum.plus(i.priceSnapshot.times(i.qty)), money(0));
      if (!sale || !subtotal.eq(sale.subtotal) || !subtotal.plus(sale.shippingFee).eq(sale.total)
        || saleItems.some((i) => i.store.sellerId === sale.userId)) return row;
      const paid = payments.filter((p) => p.orderId === s.orderId && ['SUCCESS', 'REFUNDED'].includes(p.status));
      if (sale.status !== 'DELIVERED' || sale.userId === userId || paid.length !== 1
        || paid[0].status !== 'SUCCESS' || !captured(paid[0], sale) || s.reversals.length
        || refunds.some((r) => r.orderId === sale.id) || events.has(key('BALANCE_CORRECTION', s.id))
        || legs.some((l) => !cacheOk(l.accountId))) return row;
      corrections.push({ eventId: s.id, transactionId: t.id, paymentId: paid[0].id,
        reason: 'MISSING_SETTLEMENT_JOURNAL', legs });
      return { ...row, classification: 'CORRECTION_CANDIDATE', side: 'SELLER', settlementId: s.id };
    });
    if (historical.size) reasons.add('UNMATCHED_LEDGER_ENTRIES');
    if (transactions.some((t) => t.classification === 'UNCLASSIFIED')) reasons.add('UNCLASSIFIED_TRANSACTION');
    const proposed = corrections.reduce((v, c) => v.plus(c.legs.find((l) => l.accountId === accountFor('SELLER')).amount), money(0));
    if (!owned.reduce((v, b) => v.plus(b.cutoverBalance), proposed).eq(review.snapshot ?? -1)) reasons.add('ALLOCATION_MISMATCH');
    return { userId, walletId: review.walletId, snapshot: review.snapshot, currency: LEDGER_CURRENCY,
      positionsBySide, transactions, corrections, holds: [...new Set(holds)], reasons: [...reasons],
      action: reasons.size ? 'QUARANTINE' : 'ELIGIBLE_FOR_REVIEW' };
  });
  return { positions, refundReviews: debts, payoutReviews: payouts, investigations };
}

module.exports = { inventory };
