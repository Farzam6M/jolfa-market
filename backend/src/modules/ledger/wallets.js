const { Prisma } = require('@prisma/client');
const ApiError = require('../../utils/ApiError');
const { LEDGER_CURRENCY: currency } = require('./ledger.constants');

async function provision(tx, userId, side) {
  const { getOrCreateAccount } = require('./ledger.service');
  const account = await getOrCreateAccount(tx, `${side}_WALLET`, userId, currency);
  await tx.accountWallet.createMany({
    data: [{ userId, side, currency, accountId: account.id }], skipDuplicates: true,
  });
  return readWallet(tx, userId, side);
}

async function readWallet(tx, userId, side) {
  const binding = await tx.accountWallet.findUnique({
    where: { userId_side_currency: { userId, side, currency } }, include: { account: true },
  });
  const a = binding?.account;
  if (!a || a.ownerId !== userId || a.ownerType !== `${side}_WALLET` || a.currency !== currency) {
    throw ApiError.conflict('حساب مالی نیاز به تطبیق دارد');
  }
  const review = await tx.legacyWalletReview.findUnique({ where: { userId } });
  const underReview = Boolean(review && !review.releasedAt);
  const locked = underReview ? binding.cutoverBalance : new Prisma.Decimal(0);
  // A negative position cannot safely be netted against future credits.
  const frozen = a.status !== 'ACTIVE' || locked.lt(0) || a.balance.lt(locked);
  return {
    account: a, frozen, underReview, locked,
    available: frozen || underReview ? new Prisma.Decimal(0) : a.balance.minus(locked),
  };
}

async function eligibleSeller(tx, sellerId) {
  const store = await tx.store.findUnique({
    where: { sellerId }, select: { status: true, seller: { select: { status: true, deletedAt: true } } },
  });
  return store?.status === 'APPROVED' && store.seller.status === 'ACTIVE' && !store.seller.deletedAt;
}

async function requireEligibleSeller(tx, sellerId) {
  const { frozen, underReview } = await readWallet(tx, sellerId, 'SELLER');
  if (frozen || underReview || !(await eligibleSeller(tx, sellerId))) throw ApiError.conflict('برداشت برای این فروشگاه فعال نیست');
}

function checkBuyer(userId, store) {
  if (!store?.sellerId || store.sellerId === userId) throw ApiError.badRequest('خرید از فروشگاه خودتان مجاز نیست');
}

async function checkOrderBuyer(tx, order) {
  const items = await tx.orderItem.findMany({
    where: { orderId: order.id }, select: { store: { select: { sellerId: true } } },
  });
  if (!items.length) throw ApiError.conflict('سفارش بدون کالا');
  items.forEach(({ store }) => checkBuyer(order.userId, store));
}

module.exports = { provision, readWallet, eligibleSeller, requireEligibleSeller, checkBuyer, checkOrderBuyer };
