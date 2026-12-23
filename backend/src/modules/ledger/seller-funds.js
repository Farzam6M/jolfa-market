const { Prisma } = require('@prisma/client');
const { LEDGER_CURRENCY } = require('./ledger.constants');

/**
 * Seller-owned funds according to the SELLER_WALLET Ledger account. Read-only.
 *
 * Wallet.balance is shared by the customer and seller side of a user, so it
 * cannot prove that money is seller money. Payouts and refund clawbacks are
 * capped by this figure as well. No SELLER_WALLET account means 0.
 *
 * A REQUESTED gateway refund of delivered items has already taken the clawback
 * from Wallet.balance but posts its Journal only on confirmation, so that
 * amount is subtracted here. Refunds older than the account's opening balance
 * are already reflected in it.
 *
 * Call inside the transaction that acts on the result, at Serializable
 * isolation when it authorizes a debit.
 */
async function getSellerAvailableFunds(tx, sellerId) {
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
      ...(opening ? { createdAt: { gt: opening.createdAt } } : {}),
      reversals: { some: { settlement: { store: { sellerId } } } },
    },
    select: {
      reversals: {
        where: { settlement: { store: { sellerId } } },
        select: { refundedSellerEarning: true },
      },
      liabilities: { where: { sellerId }, select: { originalAmount: true, amount: true } },
    },
  });

  return refunds.reduce((available, refund) => {
    const requested = refund.reversals.reduce((sum, r) => sum.plus(r.refundedSellerEarning), new Prisma.Decimal(0));
    // The uncollected part never left the wallet.
    const uncollected = refund.liabilities.reduce((sum, l) => sum.plus(l.originalAmount ?? l.amount), new Prisma.Decimal(0));
    return available.minus(requested.minus(uncollected));
  }, new Prisma.Decimal(account.balance));
}

module.exports = { getSellerAvailableFunds };
