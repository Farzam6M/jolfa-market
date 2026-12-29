const { Prisma } = require('@prisma/client');
const { readWallet } = require('./wallets');

// An attempt can fail while its obligation remains open. Review cases may
// have no attempt, origin or reversal. Use the order to restrict availability
// when attribution is uncertain, never to assign money to a seller.
async function sellerFunds(tx, sellerId, fundingObligationId) {
  const { available, frozen } = await readWallet(tx, sellerId, 'SELLER');
  const blocked = { blocked: true, available: new Prisma.Decimal(0) };
  if (frozen) return blocked;
  // An uncertain payout is a restriction, never another monetary debit.
  const historical = await tx.historicalPayoutReview.findFirst({ where: { sellerId }, select: { payoutId: true } });
  if (historical) return blocked;
  const uncertain = await tx.payoutRequest.findFirst({
    where: { sellerId, status: 'APPROVED', investigationAt: { not: null } }, select: { id: true },
  });
  if (uncertain) return blocked;

  const sellerOrder = {
    OR: [
      { items: { some: { store: { sellerId } } } },
      { settlements: { some: { store: { sellerId } } } },
      { payoutLiabilities: { some: { sellerId } } },
    ],
  };
  const sellerAttempt = {
    OR: [
      { reversals: { some: { settlement: { store: { sellerId } } } } },
      { liabilities: { some: { sellerId } } },
    ],
  };
  const obligation = await tx.refundObligation.findFirst({
    where: {
      AND: [
        { OR: [{ completedAt: null }, { reviewRequired: true }] },
        // Only the refund being funded may consume its own reserved capacity.
        // Never exempt a review case, even during a retry.
        ...(fundingObligationId ? [{ OR: [
          { id: { not: fundingObligationId } }, { reviewRequired: true },
        ] }] : []),
        { OR: [
          { attempts: { some: sellerAttempt } },
          {
            payment: { order: sellerOrder },
            OR: [
              { reviewRequired: true }, { origin: null },
              { attempts: { none: { reversals: { some: {} } } } },
              { attempts: { some: { origin: null } } },
            ],
          },
        ] },
      ],
    },
    select: { id: true },
  });
  if (obligation) return blocked;

  // Also cover historical attempts without a linked obligation.
  const unlinked = await tx.paymentRefund.findFirst({
    where: {
      obligationId: null,
      AND: [
        { OR: [{ origin: null }, { status: { not: 'PROCESSED' } }, { ledgerStatus: null }, { ledgerStatus: { not: 'POSTED' } }] },
        { OR: [sellerAttempt, { order: sellerOrder }] },
      ],
    },
    select: { id: true },
  });
  return unlinked ? blocked : { blocked: false, available };
}

async function getSellerAvailableFunds(tx, sellerId, fundingObligationId) {
  return (await sellerFunds(tx, sellerId, fundingObligationId)).available;
}

module.exports = { getSellerAvailableFunds, sellerFunds };
