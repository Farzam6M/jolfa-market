const { prisma } = require('../../config/database');
const {
  LEDGER_CURRENCY: currency, EVENT_ACCOUNT_MAP: legs, PLATFORM_LEDGER_OWNER_ID,
} = require('../ledger/ledger.constants');

const platform = ownerType => ({ ownerType, ownerId: PLATFORM_LEDGER_OWNER_ID });

// Inclusive UTC days. Financial series use posting time, independently of
// the settlement-cohort filtering in the detailed commission report.
async function summary({ from, to }) {
  const range = { gte: new Date(from), lt: new Date(Date.parse(to) + 86400000) };
  return prisma.$transaction(async tx => {
    async function posted(eventType, direction, account, createdAt = range) {
      const result = await tx.ledgerEntry.aggregate({
        where: {
          currency, direction, account: { ...account, currency },
          journal: { eventType, currency, createdAt },
        },
        _sum: { amount: true }, _count: true,
      });
      return { amount: BigInt(result._sum.amount?.toFixed(0) ?? '0'), count: result._count };
    }

    const months = [];
    let gross = 0n;
    let peak = 0n;
    let postings = 0;
    for (let start = range.gte; start < range.lt;) {
      const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
      const end = next < range.lt ? next : range.lt;
      // One platform cash debit per settled item (snapshot price × quantity, excluding shipping).
      const sale = await posted('SETTLEMENT', 'DEBIT', platform(legs.SETTLEMENT.debitOwnerType),
        { gte: start, lt: end });
      postings += sale.count;
      gross += sale.amount;
      if (sale.amount > peak) peak = sale.amount;
      months.push({ month: start.toISOString().slice(0, 7), amount: String(sale.amount) });
      start = end;
    }
    const commission = await posted('SETTLEMENT', 'CREDIT', platform(legs.SETTLEMENT.creditRevenueOwnerType));
    const seller = await posted('SETTLEMENT', 'CREDIT', { ownerType: legs.SETTLEMENT.creditSellerOwnerType });
    const reversed = await posted('REFUND', 'DEBIT', platform(legs.REFUND.debitRevenueOwnerType));
    // Cancellations post PAYMENT_REVERSED. REFUND credits exactly one destination.
    const refunds = await posted('REFUND', 'CREDIT', {
      OR: [
        { ownerType: legs.REFUND.creditCustomerOwnerType },
        platform(legs.REFUND.creditGatewayOwnerType),
      ],
    });
    const payouts = await posted('PAYOUT_PROCESSED', 'DEBIT', platform(legs.PAYOUT_PROCESSED.debitOwnerType));
    const orders = await tx.order.groupBy({
      by: ['status'], where: { createdAt: range }, _count: true,
    });
    const messages = { messages: { some: { createdAt: range } } };
    const chats = await tx.supportConversation.count({ where: messages })
      + await tx.storeConversation.count({ where: messages });
    const reviews = await tx.review.aggregate({
      where: { createdAt: range, status: 'APPROVED' }, _avg: { rating: true }, _count: true,
    });
    const rates = await tx.orderItemSettlement.groupBy({
      by: ['commissionRate'], where: { settledAt: range }, _count: true,
      orderBy: { commissionRate: 'asc' },
    });
    return {
      currency, chats, reviewCount: reviews._count, rating: reviews._avg.rating?.toFixed(2) ?? null,
      orderCount: orders.reduce((sum, row) => sum + row._count, 0),
      statuses: Object.fromEntries(orders.map(row => [row.status, row._count])),
      delivered: orders.find(row => row.status === 'DELIVERED')?._count ?? 0,
      rates: rates.map(row => ({ rate: row.commissionRate.toFixed(2), items: row._count })),
      empty: !(postings || orders.length || chats || reviews._count || rates.length
        || commission.count || seller.count || reversed.count || refunds.count || payouts.count),
      months: months.map(row => ({
        ...row, height: peak ? Number(BigInt(row.amount) * 10000n / peak) / 100 : 0,
      })),
      gross: String(gross), seller: String(seller.amount), refunds: String(refunds.amount),
      commission: String(commission.amount), reversed: String(reversed.amount),
      netCommission: String(commission.amount - reversed.amount), payouts: String(payouts.amount),
    };
  }, { isolationLevel: 'RepeatableRead', timeout: 15000 });
}

module.exports = { summary };
