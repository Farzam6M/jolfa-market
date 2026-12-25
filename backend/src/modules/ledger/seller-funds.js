const { Prisma } = require('@prisma/client');
const { LEDGER_CURRENCY } = require('./ledger.constants');

/**
 * Whether a refund of these settlements is PROVABLY not part of the opening
 * balance of `accountId`. Call only when the account has an opening balance.
 *
 * The opening-balance script skips an account that already has Ledger activity,
 * so a SETTLEMENT credit on an opened account was committed after the balances
 * were captured, and a refund of that settlement is later still. Timestamps
 * cannot show this near the cutover, so they are not used. Without such a
 * settlement the order of the two events is unknown: false.
 */
async function isRefundAfterOpening(tx, accountId, settlementIds) {
  if (!settlementIds.length) return false;
  const settled = await tx.ledgerEntry.findFirst({
    where: { accountId, direction: 'CREDIT', journal: { eventType: 'SETTLEMENT', eventId: { in: settlementIds } } },
  });
  return !!settled;
}

/**
 * Seller-owned funds according to the SELLER_WALLET Ledger account. Read-only.
 *
 * Wallet.balance is shared by the customer and seller side of a user, so it
 * cannot prove that money is seller money. Payouts and refund clawbacks are
 * capped by this figure as well. No SELLER_WALLET account means 0.
 *
 * A REQUESTED gateway refund of delivered items has already taken the clawback
 * from Wallet.balance but posts its Journal only on confirmation, so that
 * amount is subtracted here.
 *
 * With an opening balance, a pending refund may or may not be reflected in it
 * already (see isRefundAfterOpening). An unprovable one is resolved against the
 * caller: by default it is subtracted (less may be taken as seller money); with
 * `forCustomerSpend` it is not (more stays protected from customer orders).
 *
 * Call inside the transaction that acts on the result, at Serializable
 * isolation when it authorizes a debit.
 */
async function getSellerAvailableFunds(tx, sellerId, { forCustomerSpend = false } = {}) {
  const account = await tx.account.findUnique({
    where: { ownerType_ownerId_currency: { ownerType: 'SELLER_WALLET', ownerId: sellerId, currency: LEDGER_CURRENCY } },
  });
  if (!account) return new Prisma.Decimal(0);

  const opening = await tx.journal.findUnique({
    where: { eventType_eventId: { eventType: 'OPENING_BALANCE', eventId: `OPENING_BALANCE:${account.id}` } },
  });
  const refunds = await tx.paymentRefund.findMany({
    where: {
      status: 'REQUESTED',
      origin: 'POST_DELIVERY_REFUND',
      reversals: { some: { settlement: { store: { sellerId } } } },
    },
    select: {
      reversals: {
        where: { settlement: { store: { sellerId } } },
        select: { settlementId: true, refundedSellerEarning: true },
      },
      liabilities: { where: { sellerId }, select: { originalAmount: true, amount: true } },
    },
  });

  let available = new Prisma.Decimal(account.balance);
  // eslint-disable-next-line no-restricted-syntax
  for (const refund of refunds) {
    if (opening && forCustomerSpend) {
      const ids = refund.reversals.map((r) => r.settlementId);
      // eslint-disable-next-line no-await-in-loop, no-continue
      if (!(await isRefundAfterOpening(tx, account.id, ids))) continue;
    }
    const requested = refund.reversals.reduce((sum, r) => sum.plus(r.refundedSellerEarning), new Prisma.Decimal(0));
    // The uncollected part never left the wallet.
    const uncollected = refund.liabilities.reduce((sum, l) => sum.plus(l.originalAmount ?? l.amount), new Prisma.Decimal(0));
    available = available.minus(requested.minus(uncollected));
  }
  return available;
}

module.exports = { getSellerAvailableFunds, isRefundAfterOpening };
