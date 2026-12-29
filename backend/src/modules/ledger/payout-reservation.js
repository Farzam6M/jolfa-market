const { Prisma } = require('@prisma/client');
const { LEDGER_CURRENCY, PLATFORM_LEDGER_OWNER_ID, EVENT_ACCOUNT_MAP } = require('./ledger.constants');

/**
 * Why `payout` has no usable Ledger reservation, or null if it has one.
 * Read-only. Valid means: a PAYOUT_RESERVE Journal for this payout id, with
 * exactly the two expected legs (seller account, clearing account, payout
 * amount, Ledger currency), neither released nor processed yet.
 */
async function findReservationProblem(db, payout) {
  if (await db.historicalPayoutReview.findUnique({ where: { payoutId: payout.id } })) {
    return 'HISTORICAL_PAYOUT_REQUIRES_EVIDENCE';
  }
  const reserve = await db.journal.findUnique({
    where: { eventType_eventId: { eventType: 'PAYOUT_RESERVE', eventId: payout.id } },
    include: { entries: { include: { account: true } } },
  });
  if (!reserve) return 'NO_RESERVE_JOURNAL';
  // Returning a historical reserve must not turn it into new, spendable earnings.
  if (!reserve.postingTransaction) {
    const review = await db.legacyWalletReview.findUnique({ where: { userId: payout.sellerId } });
    if (!review?.releasedAt) return 'LEGACY_RESERVATION_REQUIRES_REVIEW';
  }
  if (reserve.currency !== LEDGER_CURRENCY || reserve.entries.length !== 2) return 'RESERVE_JOURNAL_MISMATCH';

  const amount = new Prisma.Decimal(payout.amount);
  const mapping = EVENT_ACCOUNT_MAP.PAYOUT_RESERVE;
  const hasLeg = (direction, ownerType, ownerId) => reserve.entries.some((e) => (
    e.direction === direction
    && e.currency === LEDGER_CURRENCY
    && new Prisma.Decimal(e.amount).equals(amount)
    && e.account.ownerType === ownerType
    && e.account.ownerId === ownerId
    && e.account.currency === LEDGER_CURRENCY
  ));
  if (!hasLeg('DEBIT', mapping.debitOwnerType, payout.sellerId)
    || !hasLeg('CREDIT', mapping.creditOwnerType, PLATFORM_LEDGER_OWNER_ID)) return 'RESERVE_JOURNAL_MISMATCH';

  const closed = await db.journal.findFirst({
    where: { eventId: payout.id, eventType: { in: ['PAYOUT_RELEASE', 'PAYOUT_PROCESSED'] } },
  });
  return closed ? 'RESERVATION_ALREADY_CLOSED' : null;
}

module.exports = { findReservationProblem };
