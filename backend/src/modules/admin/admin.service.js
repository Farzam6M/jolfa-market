const { prisma } = require('../../config/database');

/** Append-only audit trail — mirrors the frontend's jm_admin_activity_log, used by the admin overview "آخرین فعالیت‌ها" feed. */
async function logAdminActivity(actorId, action, meta = null, db = prisma) {
  return db.adminActivityLog.create({ data: { actorId, action, meta } });
}

async function getActivityLog({ take = 50 } = {}) {
  return prisma.adminActivityLog.findMany({
    orderBy: { createdAt: 'desc' },
    take,
    include: { actor: { select: { id: true, name: true } } },
  });
}

// Two completed Saturday-Friday weeks, using the same UTC days as reports.
// Count registrations across all statuses, independently of later payment or cancellation.
async function weeklyOrderGrowth(now) {
  const day = 86400000;
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const end = midnight - ((now.getUTCDay() + 1) % 7) * day;
  const start = end - 7 * day;
  const count = (from, to) => prisma.order.count({
    where: { createdAt: { gte: new Date(from), lt: new Date(to) } },
  });
  const [previous, ...daily] = await prisma.$transaction([
    count(start - 7 * day, start),
    ...Array.from({ length: 7 }, (_, i) => count(start + i * day, start + (i + 1) * day)),
  ], { isolationLevel: 'RepeatableRead' });
  const total = daily.reduce((sum, n) => sum + n, 0);
  const peak = Math.max(...daily);
  const date = time => new Date(time).toISOString().slice(0, 10);
  return {
    from: date(start), to: date(end - day), previous, total,
    changePercent: previous ? Number(((total - previous) * 100 / previous).toFixed(1)) : null,
    days: daily.map(value => ({ value, height: peak ? value * 100 / peak : 0 })),
  };
}

/** Real-time dashboard stats computed straight from the DB (not hardcoded), mirroring renderAdminOverviewStats() in the frontend. */
async function getOverviewStats() {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  // Same "seller not soft-deleted" condition stores.service.js::list() applies
  // to its APPROVED branch — kept identical here so activeStores can never
  // disagree with what GET /stores?status=APPROVED (the "مدیریت فروشندگان"
  // table's APPROVED rows) actually returns.
  const activeStoreWhere = { status: 'APPROVED', seller: { deletedAt: null } };
  // Same conditions products.service.js::list() applies to its public/
  // non-own branch (isActive + store not SUSPENDED + seller not soft-deleted)
  // — kept identical here so activeProducts can never disagree with what the
  // public/customer product catalogue actually shows.
  const activeProductWhere = {
    status: 'APPROVED',
    isActive: true,
    store: { status: { not: 'SUSPENDED' }, seller: { deletedAt: null } },
  };

  const [storeCount, userCount, newUsersWeek, productCount, approvedThisWeek, pendingProducts, pendingStores, pendingSellerApps, weeklyOrders] = await Promise.all([
    prisma.store.count({ where: activeStoreWhere }),
    prisma.user.count(),
    prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.storeProduct.count({ where: activeProductWhere }),
    prisma.storeProduct.count({ where: { ...activeProductWhere, updatedAt: { gte: weekAgo } } }),
    prisma.storeProduct.count({ where: { status: 'PENDING' } }),
    prisma.store.count({ where: { status: 'PENDING' } }),
    prisma.sellerApplication.count({ where: { status: 'PENDING' } }),
    weeklyOrderGrowth(now).catch(error => {
      console.error('Weekly order counts unavailable', error.code);
      return null;
    }),
  ]);

  return {
    weeklyOrders,
    activeStores: storeCount,
    registeredUsers: userCount,
    newUsersThisWeek: newUsersWeek,
    activeProducts: productCount,
    newProductsThisWeek: approvedThisWeek,
    pendingApproval: pendingProducts + pendingStores + pendingSellerApps,
    pendingProducts,
    pendingStores,
    pendingSellerApplications: pendingSellerApps,
  };
}

module.exports = { logAdminActivity, getActivityLog, getOverviewStats };
