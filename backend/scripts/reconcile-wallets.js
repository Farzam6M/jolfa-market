/**
 * Wallet / Ledger reconciliation — READ-ONLY. Reports, never repairs.
 *
 * Run from backend/:  node scripts/reconcile-wallets.js
 * Prints JSON. Exit code: 0 clean, 1 findings or
 * manual review items, 2 the check itself failed.
 *
 * S2 checks account bindings and the signed ledger independently.
 * Frozen history is evidence only and cannot explain post-cutover entries.
 *
 * `findings` need action. `manualReview` needs a person to establish what
 * happened. `info` is context: records older than the first live Journal, legacy
 * refunds without an origin, and gateway payments recorded without provider
 * verification.
 *
 * Loads whole tables into memory: meant for the current data volume.
 */

const { inspectCommissionRefunds } = require('./lib/commission-refunds');
const { inspectSettlements, inspectOutcomes } = require('./lib/payout-audit');
const { Prisma } = require('@prisma/client');
const { prisma } = require('../src/config/database');

const CUSTOMER = 'CUSTOMER_WALLET';
const SELLER = 'SELLER_WALLET';

const D = (value) => new Prisma.Decimal(value || 0);
const byId = (rows) => new Map(rows.map((row) => [row.id, row]));
const signed = (direction, amount) => (direction === 'CREDIT' ? D(amount) : D(amount).negated());

function addTo(map, key, amount) {
  map.set(key, (map.get(key) || D(0)).plus(amount));
}

async function reconcile(tx) {
  const wallets = await tx.wallet.findMany({ select: { id: true, userId: true, balance: true } });
  const history = await tx.walletTransaction.findMany();
  const accounts = await tx.account.findMany();
  const journals = await tx.journal.findMany({ include: { entries: true } });
  const orders = byId(await tx.order.findMany({ select: { id: true, userId: true, total: true, subtotal: true, shippingFee: true } }));
  const items = byId(await tx.orderItem.findMany({ select: {
    id: true, orderId: true, storeId: true, priceSnapshot: true, qty: true,
  } }));
  const payments = byId(await tx.payment.findMany());
  const refunds = byId(await tx.paymentRefund.findMany({ include: { reversals: true, liabilities: true } }));
  const settlements = byId(await tx.orderItemSettlement.findMany());
  const stores = byId(await tx.store.findMany({ select: { id: true, sellerId: true } }));
  const liabilities = byId(await tx.sellerPayoutLiability.findMany());
  const topUps = byId(await tx.walletTopUp.findMany());
  const payouts = byId(await tx.payoutRequest.findMany({ include: { nonPayment: true, resolution: true, bankProof: true } }));

  const historicalPayouts = await tx.historicalPayoutReview.findMany();
  const findings = [];
  const info = [];
  const manualReview = historicalPayouts.map((p) => ({ type: 'HISTORICAL_PAYOUT', ...p }));
  const report = (list, type, details) => list.push({ type, ...details });

  const accountById = byId(accounts);
  const journalByKey = new Map(journals.map((j) => [`${j.eventType}:${j.eventId}`, j]));
  const journal = (eventType, eventId) => journalByKey.get(`${eventType}:${eventId}`);
  const liveTimes = journals.filter((j) => j.eventType !== 'OPENING_BALANCE').map((j) => j.createdAt);
  const ledgerStart = liveTimes.reduce((min, t) => (!min || t < min ? t : min), null);

  /** Missing records older than the first live Journal are historical. */
  const missing = (createdAt, type, details) => {
    report(ledgerStart && createdAt < ledgerStart ? info : findings, type, details);
  };

  /** Net CREDIT - DEBIT of a Journal's legs on one account type (and owner). */
  const legs = (j, ownerType, ownerId) => j.entries.reduce((sum, e) => {
    const account = accountById.get(e.accountId);
    if (account.ownerType !== ownerType || (ownerId && account.ownerId !== ownerId)) return sum;
    return sum.plus(signed(e.direction, e.amount));
  }, D(0));

  /** Checks that one expected movement exists, on the right account, for the right amount. */
  const expectLeg = (createdAt, eventType, eventId, ownerType, ownerId, expected) => {
    const j = journal(eventType, eventId);
    if (!j) {
      missing(createdAt, 'MISSING_JOURNAL', { eventType, eventId });
      return;
    }
    const actual = legs(j, ownerType, ownerId);
    if (!actual.equals(expected)) {
      report(findings, 'JOURNAL_MISMATCH', {
        eventType, eventId, ownerType, ownerId, expected: D(expected).toString(), actual: actual.toString(),
      });
    }
  };

  // ── Journals: balance, completeness and source record ──────────────────
  const entryNet = new Map(); // accountId -> CREDIT - DEBIT
  journals.forEach((j) => {
    const net = j.entries.reduce((sum, e) => sum.plus(signed(e.direction, e.amount)), D(0));
    j.entries.forEach((e) => addTo(entryNet, e.accountId, signed(e.direction, e.amount)));
    if (j.entries.length < 2 || !net.isZero() || j.entries.some((e) => e.currency !== j.currency || accountById.get(e.accountId)?.currency !== e.currency || e.currency !== 'TMN')) {
      report(findings, 'UNBALANCED_OR_INCOMPLETE_JOURNAL', { journalId: j.id, eventType: j.eventType });
    }

    const id = j.eventId;
    let hasSource = false;
    switch (j.eventType) {
      case 'WALLET_TOP_UP':
        // No provider is authorized in S4, even if a row claims success.
        hasSource = topUps.has(id);
        report(findings, 'UNAUTHORIZED_TOP_UP_JOURNAL', { journalId: j.id, topUpId: id });
        break;
      case 'PAYMENT_CONFIRMED': hasSource = ['SUCCESS', 'REFUNDED'].includes(payments.get(id)?.status); break;
      case 'PAYMENT_REVERSED': hasSource = [...refunds.values()].some((r) => r.paymentId === id && r.status === 'PROCESSED' && r.origin !== 'POST_DELIVERY_REFUND'); break;
      case 'BALANCE_CORRECTION':
        hasSource = settlements.has(id) && !journal('SETTLEMENT', id);
        break;
      case 'SETTLEMENT': hasSource = settlements.has(id); break;
      case 'REFUND_HOLD': hasSource = refunds.get(id)?.ledgerHold; break;
      case 'REFUND_RELEASE': hasSource = refunds.get(id)?.ledgerHold && refunds.get(id).status === 'FAILED'; break;
      case 'REFUND': hasSource = refunds.get(id)?.status === 'PROCESSED'; break;
      case 'PAYOUT_RESERVE': hasSource = payouts.has(id); break;
      case 'PAYOUT_RELEASE': hasSource = ['REJECTED', 'FAILED'].includes(payouts.get(id)?.status); break;
      case 'PAYOUT_PROCESSED': hasSource = payouts.get(id)?.status === 'PROCESSED'; break;
      case 'LIABILITY_RECOVERY': {
        const [settlementId, liabilityId] = id.split(':');
        hasSource = settlements.has(settlementId) && liabilities.has(liabilityId);
        break;
      }
      case 'OPENING_BALANCE': hasSource = accountById.has(id.replace('OPENING_BALANCE:', '')); break;
      default: hasSource = false;
    }
    if (!hasSource) report(findings, 'ORPHANED_JOURNAL', { journalId: j.id, eventType: j.eventType, eventId: id });
  });

  // ── Source records: the Journal each one requires ──────────────────────
  payments.forEach((p) => {
    if (!['SUCCESS', 'REFUNDED'].includes(p.status) || !['WALLET', 'GATEWAY'].includes(p.method)) return;
    if (p.method === 'WALLET') {
      expectLeg(p.createdAt, 'PAYMENT_CONFIRMED', p.id, CUSTOMER, orders.get(p.orderId)?.userId, D(p.amount).negated());
    } else {
      expectLeg(p.createdAt, 'PAYMENT_CONFIRMED', p.id, 'PAYMENT_GATEWAY_CLEARING', null, D(p.amount).negated());
      report(info, 'GATEWAY_CAPTURE_NOT_PROVIDER_VERIFIED', { paymentId: p.id });
    }
  });

  inspectCommissionRefunds({ refunds, settlements, items, accountById, journal, report, findings, manualReview });
  inspectSettlements({ settlements, payments, orders, items, stores, accountById, journal, report, findings, manualReview });
  inspectOutcomes({ payouts, report, findings, manualReview });
  settlements.forEach((s) => {
    const sellerId = stores.get(s.storeId)?.sellerId;
    if (!sellerId) {
      report(findings, 'INCOMPLETE_RELATION', { settlementId: s.id });
      return;
    }
    const correction = journal('BALANCE_CORRECTION', s.id);
    const event = correction ? 'BALANCE_CORRECTION' : 'SETTLEMENT';
    expectLeg(s.settledAt, event, s.id, SELLER, sellerId, D(s.sellerEarning));
    if (!D(s.grossAmount).eq(D(s.commissionAmount).plus(s.sellerEarning))) {
      report(findings, 'SETTLEMENT_SPLIT_MISMATCH', { settlementId: s.id });
    }
    if (journal(event, s.id)) {
      expectLeg(s.settledAt, event, s.id, 'PLATFORM_CASH', 'PLATFORM', D(s.grossAmount).negated());
      expectLeg(s.settledAt, event, s.id, 'PLATFORM_REVENUE', 'PLATFORM', D(s.commissionAmount));
    }
  });

  refunds.forEach((r) => {
    if (r.ledgerHold) {
      const bySeller = new Map();
      for (const rev of r.reversals) {
        const seller = stores.get(settlements.get(rev.settlementId)?.storeId)?.sellerId;
        if (!seller) report(findings, 'UNKNOWN_HOLD_OWNER', { refundId: r.id });
        else addTo(bySeller, seller, rev.refundedSellerEarning);
      }
      r.liabilities.forEach((l) => addTo(bySeller, l.sellerId, D(l.originalAmount ?? l.amount).negated()));
      let held = D(0);
      bySeller.forEach((value, seller) => {
        held = held.plus(value);
        expectLeg(r.createdAt, 'REFUND_HOLD', r.id, SELLER, seller, value.negated());
        if (r.status === 'FAILED') expectLeg(r.createdAt, 'REFUND_RELEASE', r.id, SELLER, seller, value);
      });
      expectLeg(r.createdAt, 'REFUND_HOLD', r.id, 'REFUND_CLEARING', r.id, held);
      if (r.status !== 'REQUESTED') {
        expectLeg(r.createdAt, r.status === 'FAILED' ? 'REFUND_RELEASE' : 'REFUND', r.id, 'REFUND_CLEARING', r.id, held.negated());
      }
    }
    if (r.status !== 'PROCESSED') return;
    const payment = payments.get(r.paymentId);
    const userId = orders.get(r.orderId)?.userId;
    if (!payment || !userId) {
      report(findings, 'INCOMPLETE_RELATION', { refundId: r.id });
      return;
    }
    const toWallet = payment.method === 'WALLET';
    const ownerType = toWallet ? CUSTOMER : 'PAYMENT_GATEWAY_CLEARING';
    const ownerId = toWallet ? userId : null;
    const at = r.processedAt || r.createdAt;

    if (!r.origin) {
      const posted = journal('REFUND', r.id) || journal('PAYMENT_REVERSED', r.paymentId);
      if (!posted) report(info, 'LEGACY_REFUND_UNVERIFIABLE', { refundId: r.id });
      return;
    }
    if (r.ledgerStatus !== 'POSTED') report(findings, 'PROCESSED_REFUND_NOT_MARKED_POSTED', { refundId: r.id });
    if (r.origin === 'PRE_DELIVERY_CANCELLATION') {
      expectLeg(at, 'PAYMENT_REVERSED', r.paymentId, ownerType, ownerId, D(r.amount));
      return;
    }
    expectLeg(at, 'REFUND', r.id, ownerType, ownerId, D(r.amount));

    // Seller side: what was actually taken from each seller.
    const collected = new Map();
    r.reversals.forEach((reversal) => {
      const storeId = settlements.get(reversal.settlementId)?.storeId;
      const sellerId = stores.get(storeId)?.sellerId;
      if (!sellerId) report(findings, 'INCOMPLETE_RELATION', { reversalId: reversal.id });
      else addTo(collected, sellerId, reversal.refundedSellerEarning);
    });
    r.liabilities.forEach((l) => addTo(collected, l.sellerId, D(l.originalAmount ?? l.amount).negated()));
    if (!r.ledgerHold && journal('REFUND', r.id)) {
      collected.forEach((amount, sellerId) => expectLeg(at, 'REFUND', r.id, SELLER, sellerId, amount.negated()));
    }
  });

  const payoutSummary = {};
  const references = new Set();
  payouts.forEach((p) => {
    const details = { payoutId: p.id };
    const amount = D(p.amount);
    const group = p.status === 'APPROVED' && !p.dispatchReady ? 'AWAITING_BANK_OUTCOME' : p.status;
    if (!payoutSummary[group]) payoutSummary[group] = { count: 0, amountTMN: D(0) };
    payoutSummary[group].count += 1;
    payoutSummary[group].amountTMN = payoutSummary[group].amountTMN.plus(amount);
    if (group === 'AWAITING_BANK_OUTCOME') {
      report(manualReview, 'UNKNOWN_BANK_OUTCOME', { ...details, since: p.investigationAt || p.dispatchAt || p.approvedAt });
    }
    if (p.bankReference) {
      const ref = p.bankReference.trim();
      if (!ref || references.has(ref)) report(findings, 'INVALID_OR_DUPLICATE_BANK_REFERENCE', details);
      references.add(ref);
    }
    if (p.status === 'PROCESSED' && (!p.bankReference || !p.bankEvidence || !p.processedAt || !p.processedById)) {
      report(manualReview, 'INCOMPLETE_BANK_EVIDENCE', details);
    }
    if (p.status === 'FAILED' && !p.nonPayment) report(manualReview, 'UNVERIFIED_PAYOUT_FAILURE', details);
    if (p.nonPayment && (p.status === 'PROCESSED' || !p.nonPayment.amount.eq(amount)
      || p.nonPayment.bankIban !== p.bankIban || p.nonPayment.currency !== 'TMN'
      || (p.status === 'FAILED' && (p.bankReference !== p.nonPayment.bankReference || p.bankEvidence !== p.nonPayment.evidence)))) {
      report(findings, 'PAYOUT_EVIDENCE_CONFLICT', details);
    }
    const reserve = journal('PAYOUT_RESERVE', p.id);
    if (['REQUESTED', 'APPROVED'].includes(p.status) && !reserve?.postingTransaction) {
      report(manualReview, 'LEGACY_RESERVATION', details);
    }
    function pair(type, debit, debitId, credit, creditId) {
      const entry = journal(type, p.id);
      if (!entry) {
        report(reserve?.postingTransaction ? findings : manualReview, 'MISSING_PAYOUT_JOURNAL', { ...details, eventType: type });
        return;
      }
      if (entry.currency !== 'TMN' || entry.entries.length !== 2
        || !legs(entry, debit, debitId).eq(amount.negated()) || !legs(entry, credit, creditId).eq(amount)) {
        report(findings, 'PAYOUT_LEG_MISMATCH', { ...details, eventType: type });
      }
    }
    pair('PAYOUT_RESERVE', SELLER, p.sellerId, 'PAYOUT_CLEARING', 'PLATFORM');
    if (['REJECTED', 'FAILED'].includes(p.status)) pair('PAYOUT_RELEASE', 'PAYOUT_CLEARING', 'PLATFORM', SELLER, p.sellerId);
    if (p.status === 'PROCESSED') pair('PAYOUT_PROCESSED', 'PAYOUT_CLEARING', 'PLATFORM', 'PLATFORM_CASH', 'PLATFORM');
    if (journal('PAYOUT_RELEASE', p.id) && journal('PAYOUT_PROCESSED', p.id)) {
      report(findings, 'MULTIPLE_PAYOUT_CLOSURES', details);
    }
  });
  report(info, 'PAYOUT_TOTALS', { groups: payoutSummary });

  // Compare all recoveries with original principal less current debt.
  const recoveredLedger = new Map();
  journals.filter((j) => j.eventType === 'LIABILITY_RECOVERY').forEach((j) => {
    const [settlementId, liabilityId] = j.eventId.split(':');
    const liability = liabilities.get(liabilityId);
    if (liability && stores.get(settlements.get(settlementId)?.storeId)?.sellerId !== liability.sellerId) {
      report(findings, 'RECOVERY_SELLER_MISMATCH', { journalId: j.id });
    }
    if (liability) addTo(recoveredLedger, liability.id, legs(j, SELLER, liability.sellerId).negated());
  });
  liabilities.forEach((l) => {
    if (l.originalAmount == null) {
      report(manualReview, 'LEGACY_LIABILITY', { liabilityId: l.id });
      return;
    }
    const moved = D(l.originalAmount).minus(l.amount);
    if (!moved.equals(recoveredLedger.get(l.id) || 0)) report(findings, 'LIABILITY_RECOVERY_MISMATCH', { liabilityId: l.id });
  });

  // ── Wallet history, attributed to one side ─────────────────────────────
  /** { side, userId } for a history row, or null if it cannot be proven. */
  const attribute = (row) => {
    const ref = row.refId;
    const credit = row.type === 'CREDIT';
    if (orders.has(ref) && !credit) return { side: CUSTOMER, userId: orders.get(ref).userId };
    if (payments.has(ref) && credit) return { side: CUSTOMER, userId: orders.get(payments.get(ref).orderId)?.userId };
    const settled = settlementByItem.get(ref);
    if (settled && credit) return { side: SELLER, userId: stores.get(settled.storeId)?.sellerId };
    if (stores.has(ref)) return { side: SELLER, userId: stores.get(ref).sellerId };
    if (payouts.has(ref)) return { side: SELLER, userId: payouts.get(ref).sellerId };
    if (liabilities.has(ref) && !credit) return { side: SELLER, userId: liabilities.get(ref).sellerId };
    return null;
  };

  const walletById = byId(wallets);
  const settlementByItem = new Map([...settlements.values()].map((s) => [s.orderItemId, s]));
  const walletNet = new Map(); // walletId -> all history
  const sideRows = new Map(); // `${side}:${userId}` -> rows
  const seen = new Map(); // one-off movements, to catch duplicates
  history.forEach((row) => {
    const amount = signed(row.type, row.amount);
    addTo(walletNet, row.walletId, amount);
    const owner = attribute(row);
    if (!owner || owner.userId !== walletById.get(row.walletId)?.userId) {
      report(findings, 'UNATTRIBUTABLE_WALLET_TRANSACTION', { walletTransactionId: row.id, refId: row.refId });
      return;
    }
    const key = `${owner.side}:${owner.userId}`;
    if (!sideRows.has(key)) sideRows.set(key, []);
    sideRows.get(key).push(row);

    // Order debits, settlement credits and payout reserve/release happen once.
    const once = orders.has(row.refId) || payouts.has(row.refId)
      || (owner.side === SELLER && row.type === 'CREDIT' && !stores.has(row.refId));
    if (once) {
      const id = `${row.walletId}:${row.type}:${row.refId}`;
      if (seen.has(id)) report(findings, 'DUPLICATE_WALLET_TRANSACTION', { walletTransactionIds: [seen.get(id), row.id] });
      else seen.set(id, row.id);
    }
  });

  // With an opening balance, a mismatch may be a gap the opening covered or a
  // new unexplained movement: not decidable here.
  wallets.forEach((w) => {
    const openings = accounts.filter((a) => a.ownerId === w.userId
      && (a.ownerType === CUSTOMER || a.ownerType === SELLER)
      && journal('OPENING_BALANCE', `OPENING_BALANCE:${a.id}`));
    if (openings.length > 1) report(findings, 'MULTIPLE_OPENING_BALANCES', { userId: w.userId });
    const total = walletNet.get(w.id) || D(0);
    if (D(w.balance).equals(total)) return;
    const details = { userId: w.userId, balance: D(w.balance).toString(), history: total.toString() };
    if (openings.length) report(manualReview, 'OPENED_WALLET_HISTORY_MISMATCH', details);
    else report(findings, 'WALLET_BALANCE_NOT_EXPLAINED_BY_HISTORY', details);
  });

  const bindings = await tx.accountWallet.findMany();
  const bound = new Map(bindings.map((w) => [w.accountId, w]));
  const reviews = await tx.legacyWalletReview.findMany();
  const restricted = new Set(reviews.filter((r) => !r.releasedAt).map((r) => r.userId));
  const evidence = new Set();
  const orderReferences = new Set([...payments.values()].map((p) => p.transactionRef).filter(Boolean));
  for (const t of topUps.values()) {
    const details = { topUpId: t.id };
    const w = bound.get(t.walletAccountId);
    const a = accountById.get(t.walletAccountId);
    const j = journal('WALLET_TOP_UP', t.id);
    if (!w || w.side !== 'CUSTOMER' || w.userId !== t.userId || w.currency !== t.currency
      || a?.ownerType !== CUSTOMER || a.ownerId !== t.userId || a.currency !== 'TMN'
      || t.currency !== 'TMN' || !t.amount.isInteger() || !t.amount.gt(0)) {
      report(findings, 'INVALID_TOP_UP_BINDING_OR_AMOUNT', details);
    }
    if (t.status === 'PENDING' || t.status === 'REQUIRES_REVIEW' || t.status === 'VERIFIED') {
      report(manualReview, 'UNRESOLVED_TOP_UP', { ...details, status: t.status });
    }
    if (t.verifiedAt || t.verificationReference || t.creditedAt || ['VERIFIED', 'CREDITED'].includes(t.status)) {
      report(findings, 'TOP_UP_WITHOUT_AUTHORIZED_PROVIDER', details);
    }
    if (t.status === 'CREDITED' && !j) report(findings, 'MISSING_TOP_UP_JOURNAL', details);
    if (j && (t.status !== 'CREDITED' || j.currency !== t.currency || j.entries.length !== 2
      || !j.entries.some((e) => e.accountId === t.walletAccountId && e.direction === 'CREDIT' && e.amount.eq(t.amount))
      || !j.entries.some((e) => e.direction === 'DEBIT' && e.amount.eq(t.amount)
        && accountById.get(e.accountId)?.ownerType === 'PAYMENT_GATEWAY_CLEARING'
        && accountById.get(e.accountId)?.ownerId === 'PLATFORM'))) {
      report(findings, 'TOP_UP_JOURNAL_MISMATCH', details);
    }
    if ((j || t.status === 'CREDITED') && (restricted.has(t.userId) || a?.status !== 'ACTIVE')) {
      report(manualReview, 'RESTRICTED_TOP_UP_ACCOUNT', details);
    }
    for (const ref of new Set([t.providerReference, t.verificationReference].filter(Boolean))) {
      const key = JSON.stringify([t.provider, ref]);
      if (evidence.has(key)) report(findings, 'DUPLICATE_TOP_UP_REFERENCE', details);
      if (orderReferences.has(ref)) report(manualReview, 'ORDER_TOP_UP_REFERENCE_OVERLAP', details);
      evidence.add(key);
    }
  }
  for (const review of reviews) {
    if (!review.releasedAt) report(manualReview, 'QUARANTINED_POSITION', { userId: review.userId });
    if (!review.releasedAt) {
      for (const w of bindings.filter((row) => row.userId === review.userId)) {
        const a = accountById.get(w.accountId);
        if (!a || a.balance.lt(w.cutoverBalance)) report(findings, 'QUARANTINE_DRIFT', { walletId: w.id });
      }
    }
    const old = walletById.get(review.walletId);
    if (review.walletId && (!old || old.userId !== review.userId || !D(old.balance).eq(review.snapshot)
        || BigInt(history.filter((t) => t.walletId === old.id).length) !== review.historyCount)) {
      report(findings, 'LEGACY_SNAPSHOT_DRIFT', { userId: review.userId });
    }
  }
  for (const debt of await tx.refundObligation.findMany({ include: { attempts: true } })) {
    const paid = debt.attempts.filter((a) => a.status === 'PROCESSED');
    if (debt.reviewRequired) report(manualReview, 'REFUND_REVIEW', { obligationId: debt.id });
    else if (paid.length !== Number(Boolean(debt.completedAt))
      || debt.attempts.some((a) => a.paymentId !== debt.paymentId || !a.amount.eq(debt.amount))) {
      report(findings, 'REFUND_OBLIGATION_MISMATCH', { obligationId: debt.id });
    } else if (!debt.completedAt) report(info, 'OUTSTANDING_REFUND', { obligationId: debt.id });
  }
  for (const w of bindings) {
    const a = accountById.get(w.accountId);
    if (!a || a.currency !== w.currency || a.ownerId !== w.userId || a.ownerType !== `${w.side}_WALLET`) {
      report(findings, 'WALLET_BINDING_MISMATCH', { walletId: w.id });
    }
  }
  accounts.forEach((a) => {
    const fromEntries = entryNet.get(a.id) || D(0);
    if (!D(a.balance).equals(fromEntries)) {
      report(findings, 'ACCOUNT_CACHE_DRIFT', { accountId: a.id, cached: D(a.balance).toString(), fromEntries: fromEntries.toString() });
    }
    if (a.ownerType === CUSTOMER || a.ownerType === SELLER) {
      if (!bound.has(a.id)) report(findings, 'UNBOUND_ACCOUNT', { accountId: a.id });
      if (D(a.balance).lessThan(0)) {
        report(findings, 'NEGATIVE_WALLET_ACCOUNT', { ownerType: a.ownerType, userId: a.ownerId, balance: D(a.balance).toString() });
      }
    }
  });

  const reserved = [...payouts.values()].filter((p) => ['REQUESTED', 'APPROVED'].includes(p.status))
    .reduce((sum, p) => sum.plus(p.amount), D(0));
  const clearing = accounts.filter((a) => a.ownerType === 'PAYOUT_CLEARING' && a.ownerId === 'PLATFORM' && a.currency === 'TMN')
    .reduce((sum, a) => sum.plus(a.balance), D(0));
  if (!reserved.eq(clearing)) report(findings, 'PAYOUT_CLEARING_DRIFT', { reserved, clearing });

  return { findings, manualReview, info };
}

async function main() {
  const { findings, manualReview, info } = await prisma.$transaction(async (tx) => {
    // The database itself rejects any write from here on.
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return reconcile(tx);
    // One snapshot for every query, so money moving meanwhile is not drift.
  }, { isolationLevel: 'RepeatableRead', timeout: 120000 });

  const clean = findings.length === 0 && manualReview.length === 0;
  process.stdout.write(`${JSON.stringify({ generatedAt: new Date().toISOString(), clean, findings, manualReview, info }, null, 2)}\n`);
  process.exitCode = clean ? 0 : 1;
}

if (require.main === module) {
  main()
    .catch((err) => {
      process.stderr.write(`Reconciliation failed: ${err.message}\n`);
      process.exitCode = 2;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = { reconcile };
