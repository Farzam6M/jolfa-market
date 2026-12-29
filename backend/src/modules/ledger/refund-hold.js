const ApiError = require('../../utils/ApiError');
const { getOrCreateAccount, postJournal } = require('./ledger.service');
const { readWallet } = require('./wallets');

// Each hold has its own clearing account. Validate the original journal
// against the persisted reversal split before consuming or releasing it.
async function refundHold(tx, eventId, actorId, rows, action) {
  const legs = [];
  for (const { sellerId, collectedAmount } of rows) {
    if (collectedAmount.lt(0)) throw ApiError.conflict('Negative refund allocation');
    if (collectedAmount.isZero()) continue;
    const { account } = await readWallet(tx, sellerId, 'SELLER');
    legs.push({ accountId: account.id, direction: 'DEBIT', amount: collectedAmount });
  }
  if (!legs.length) return false;
  const clearing = await getOrCreateAccount(tx, 'REFUND_CLEARING', eventId);
  const total = legs.map((l) => l.amount).reduce((a, b) => a.plus(b));
  legs.push({ accountId: clearing.id, direction: 'CREDIT', amount: total });
  const result = await postJournal(tx, { eventType: 'REFUND_HOLD', eventId, actorId, legs });
  if (action === 'reserve') {
    if (result.idempotentReplay) throw ApiError.conflict('Unexpected prior hold');
    return true;
  }
  if (!result.idempotentReplay || !clearing.balance.eq(total)) throw ApiError.conflict('Refund hold mismatch');
  if (action === 'release') {
    await postJournal(tx, {
      eventType: 'REFUND_RELEASE', eventId, actorId,
      legs: legs.map((leg) => ({ ...leg, direction: leg.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT' })),
    });
  }
  return true;
}

module.exports = { refundHold };
