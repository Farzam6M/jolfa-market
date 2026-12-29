const { Prisma } = require('@prisma/client');
const ApiError = require('../../utils/ApiError');
const { runSerializable } = require('../../utils/serializable');
const { readWallet } = require('../ledger/wallets');
const { PERMISSIONS } = require('../roles/permissions.constants');

// Never expose provider evidence or idempotency keys in statements.
const select = {
  id: true, amount: true, currency: true, status: true, createdAt: true, creditedAt: true,
};

function withCustomer(actor, work) {
  if (!actor?.id || actor.roleKey !== 'CUSTOMER'
    || !actor.permissions?.includes(PERMISSIONS.WALLET_TOPUP_SELF)) throw ApiError.forbidden();
  const userId = actor.id;
  return runSerializable(async (tx) => {
    const wallet = await readWallet(tx, userId, 'CUSTOMER');
    const scope = { userId, walletAccountId: wallet.account.id, currency: wallet.account.currency };
    return work(tx, scope, wallet);
  });
}

function initiate(actor, input) {
  return withCustomer(actor, async (tx, scope, wallet) => {
    const prior = await tx.walletTopUp.findUnique({
      where: { userId_idempotencyKey: { userId: scope.userId, idempotencyKey: input.idempotencyKey } },
      select: { ...select, walletAccountId: true },
    });
    if (prior) {
      const { walletAccountId, ...receipt } = prior;
      if (walletAccountId !== scope.walletAccountId || prior.currency !== input.currency
        || !prior.amount.eq(new Prisma.Decimal(input.amount))) throw ApiError.conflict('Top-up request mismatch');
      return receipt;
    }
    if (wallet.frozen || wallet.underReview) throw ApiError.conflict('حساب مالی نیاز به بررسی دارد');
    // No provider can currently attest funding. Do not reserve a key, create
    // a pending charge, call the order gateway or post any journal.
    throw new ApiError(503, 'شارژ آنلاین کیف پول در حال حاضر در دسترس نیست');
  });
}

function get(actor, id) {
  return withCustomer(actor, async (tx, scope) => {
    const row = await tx.walletTopUp.findFirst({ where: { ...scope, id }, select });
    if (!row) throw ApiError.notFound();
    return row;
  });
}

function list(actor, cursor) {
  return withCustomer(actor, async (tx, scope) => {
    if (cursor && !await tx.walletTopUp.findFirst({
      where: { ...scope, id: cursor }, select: { id: true },
    })) throw ApiError.badRequest('Invalid top-up cursor');
    const rows = await tx.walletTopUp.findMany({
      where: scope, select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 51, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    return { topUps: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49].id : null };
  });
}

module.exports = { initiate, get, list };
