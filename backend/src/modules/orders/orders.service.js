const { Prisma } = require('@prisma/client');
const { prisma } = require('../../config/database');
const ApiError = require('../../utils/ApiError');
const { generateOrderNumber } = require('../../utils/orderNumber');
const { computeEffectivePrice } = require('../../utils/pricing');
const { getOrCreateCart, SHIPPING_FEE } = require('../cart/cart.service');
const { logAdminActivity } = require('../admin/admin.service');
const { pushNotification } = require('../notifications/notifications.service');
const { PERMISSIONS } = require('../roles/permissions.constants');
const { resolveCommissionRate, loadActiveCommissionRules } = require('../commission-rules/commission-rules.service');
const { refundWallet, refundGateway, retryCancellationRefund } = require('../payments/payments.service');
const { recoverSellerLiabilities } = require('../payout-liabilities/payout-liabilities.service');
const {
  postSettlement, postRefund, postPaymentReversed,
} = require('../ledger/ledger.service');
const { getSellerAvailableFunds } = require('../ledger/seller-funds');

const STATUS_LABELS = {
  PENDING: 'در انتظار', CONFIRMED: 'تایید شده', PREPARING: 'در حال آماده‌سازی', SENT: 'ارسال شده', DELIVERED: 'تحویل داده شده', CANCELLED: 'لغو شده',
};

// Explicit state machine: only these transitions are allowed. Prevents an
// admin (or a buggy client) from moving an order backward or skipping steps
// (e.g. PENDING -> DELIVERED, or reviving a CANCELLED/DELIVERED order),
// which would otherwise corrupt order history and stock accounting.
const ORDER_TRANSITIONS = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['SENT', 'CANCELLED'],
  SENT: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

// A seller may only ever move a fulfilment order forward one step at a
// time (Confirmed -> Preparing -> Sent). PENDING (needs admin confirmation
// first), DELIVERED, and CANCELLED are never reachable by a seller — even
// if the request otherwise looks well-formed — because those carry
// payment/refund/customer-facing consequences reserved for admin.
const SELLER_ALLOWED_STATUS_TARGETS = ['PREPARING', 'SENT'];

/** Statuses an order may only enter once it has actually been paid for. */
const FULFILMENT_STATUSES = ['CONFIRMED', 'PREPARING', 'SENT', 'DELIVERED'];

/**
 * The payment that funds this order: SUCCESS, covering the full total, and not
 * a surplus capture already earmarked for reversal (see
 * payments.service.js#confirmGateway).
 */
function findFundingPayment(tx, order) {
  return tx.payment.findFirst({
    where: {
      orderId: order.id,
      status: 'SUCCESS',
      amount: { gte: order.total },
      refunds: { none: { origin: 'PRE_DELIVERY_CANCELLATION' } },
    },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * Returns the stored result of an earlier delivered-order refund made with the
 * same key, or null. Reusing a key for different items is rejected.
 */
async function findRefundReplay(client, storedKey, requestedQty) {
  const existing = await client.paymentRefund.findUnique({
    where: { idempotencyKey: storedKey },
    include: { reversals: { include: { settlement: { select: { orderItemId: true } } } } },
  });
  if (!existing) return null;

  const { reversals, ...refund } = existing;
  const recordedQty = new Map();
  reversals.forEach((r) => {
    const id = r.settlement.orderItemId;
    recordedQty.set(id, (recordedQty.get(id) || 0) + r.refundedQty);
  });
  const sameRequest = recordedQty.size === requestedQty.size
    && [...requestedQty].every(([id, qty]) => recordedQty.get(id) === qty);
  if (!sameRequest) {
    throw ApiError.conflict('این کلید idempotency قبلاً برای استرداد دیگری استفاده شده است');
  }

  return {
    refund, totalCustomerRefund: Number(refund.amount), itemsRefunded: reversals.length, replayed: true,
  };
}

/**
 * Order-safe identity view of the StoreProduct behind an OrderItem.
 *
 * Deliberately excludes price, compareAtPrice, stock, discount, warranty,
 * shippingTime, status, and isActive — those live on the *mutable*
 * StoreProduct and can be edited by the seller at any time after the sale.
 * The only purchase-time facts an order is allowed to show are the ones
 * frozen at checkout (OrderItem.nameSnapshot/priceSnapshot/qty); this view
 * exists only to show stable catalog identity (what item this was), never
 * today's commercial terms. (Reusing products.service.js's flattenStoreProduct
 * here — as a prior version of this function did — would leak exactly that
 * live data into order history, which is the bug this function fixes.)
 */
function orderItemProductIdentity(storeProduct) {
  if (!storeProduct) return storeProduct;
  const { product } = storeProduct;
  return {
    id: storeProduct.id,
    productId: storeProduct.productId,
    name: product?.name,
    brand: product?.brand,
    model: product?.model,
    capacity: product?.capacity,
    color: product?.color,
    slug: product?.slug,
  };
}

/** Flattens an OrderItem's nested storeProduct back to the pre-split productId/product shape, using the order-safe identity view above (never live pricing/inventory). */
function flattenOrderItem(it) {
  const { storeProduct, ...rest } = it;
  return {
    ...rest,
    productId: it.storeProductId,
    ...(storeProduct ? { product: orderItemProductIdentity(storeProduct) } : {}),
  };
}

/**
 * Turns the user's current cart into an Order (+ OrderItems, snapshotting
 * name/price so later product edits never change historical orders),
 * decrements stock, and empties the cart — all inside one transaction so
 * a failure midway never leaves stock or the cart in a half-updated state.
 *
 * A cart/order line item is a specific STORE's offer (StoreProduct) — price
 * and stock are per-store, not on the shared global Product (see
 * products.service.js for the Product/StoreProduct split).
 *
 * Every amount here (subtotal/shippingFee/total, and each item's
 * priceSnapshot) is derived from the product's CURRENT price (and its
 * WholesaleTier, if any, for the ordered qty) read fresh inside the
 * transaction — never from the request body, and never from the cart's own
 * (possibly stale) priceSnapshot — so a client can't pass a discounted total
 * or a forged item price, and a price change after the item was added to
 * the cart is still reflected correctly at checkout.
 */
async function checkout(userId, { addressId }) {
  const cart = await getOrCreateCart(userId);
  if (!cart.items.length) throw ApiError.badRequest('سبد خرید خالی است');

  // IDOR guard: addressId comes straight from the client, so it must be
  // verified to belong to this user before it's ever attached to an order —
  // otherwise a customer could pass another user's address UUID and both
  // ship to it and later read it back (full name/phone/address) via their
  // own order's GET /orders/:id.
  if (addressId) {
    const address = await prisma.address.findUnique({ where: { id: addressId } });
    if (!address || address.userId !== userId) throw ApiError.notFound('آدرس یافت نشد');
  }

  return prisma.$transaction(async (tx) => {
    // Cart-level checkout claim (F1): `Cart.userId` is unique, so this user
    // has exactly one cart row — it already IS the stable identity a
    // checkout operation is "for". Locking that single row here (a real
    // Postgres row lock, not an in-process mutex) means a second checkout
    // request for the SAME cart — whether truly concurrent or a client
    // retry that overlaps a still-in-flight first request — blocks on this
    // statement until the first request's transaction commits or rolls
    // back, instead of racing it past the checks below. Because the lock is
    // scoped to this one cart row, two different users (different cart
    // rows) are never serialized against each other by this, even if they
    // happen to be buying the same product.
    await tx.$queryRaw`SELECT id FROM "carts" WHERE id = ${cart.id} FOR UPDATE`;

    // Re-check under the lock whether this cart still has items to check
    // out. If it doesn't — even though it did in the guard above, moments
    // ago — a concurrent checkout for this exact cart just finished (and
    // emptied it) while we were waiting for the lock: that's the duplicate
    // checkout attempt this claim exists to stop, so surface it as a clean
    // conflict rather than silently creating a second Order.
    const stillPending = await tx.cartItem.count({ where: { cartId: cart.id } });
    if (stillPending === 0) {
      throw ApiError.conflict('این سبد خرید توسط یک درخواست هم‌زمان دیگر هم‌اکنون تسویه شد');
    }

    const pricedItems = [];
    for (const item of cart.items) {
      const storeProduct = await tx.storeProduct.findUnique({
        where: { id: item.storeProductId },
        include: { wholesaleTiers: true, product: true, store: { select: { status: true, seller: { select: { deletedAt: true } } } } },
      });
      if (!storeProduct || storeProduct.status !== 'APPROVED' || !storeProduct.isActive) {
        throw ApiError.badRequest(`محصول «${item.storeProduct.product.name}» دیگر در دسترس نیست`);
      }
      // Re-checked fresh from the DB at the moment of checkout — never trusted
      // from the cart's own (possibly stale) product snapshot — for the same
      // reason prices are recomputed below: a store suspended, or a seller
      // soft-deleted (removeSeller()), after the item was added to the cart
      // must still block the order from being created.
      if (!storeProduct.store || storeProduct.store.status === 'SUSPENDED' || !storeProduct.store.seller || storeProduct.store.seller.deletedAt) {
        throw ApiError.badRequest(`محصول «${item.storeProduct.product.name}» دیگر در دسترس نیست`);
      }
      if (storeProduct.stock < item.qty) throw ApiError.badRequest(`موجودی «${storeProduct.product.name}» کافی نیست`);
      pricedItems.push({
        storeProductId: item.storeProductId,
        storeId: item.storeProduct.storeId,
        nameSnapshot: item.storeProduct.product.name,
        qty: item.qty,
        priceSnapshot: computeEffectivePrice(storeProduct, item.qty),
      });
    }

    const subtotal = pricedItems.reduce((s, it) => s + Number(it.priceSnapshot) * it.qty, 0);
    const shippingFee = SHIPPING_FEE;

    const order = await tx.order.create({
      data: {
        orderNumber: generateOrderNumber(),
        userId,
        addressId,
        subtotal,
        shippingFee,
        total: subtotal + shippingFee,
        items: {
          create: pricedItems.map((it) => ({
            storeProductId: it.storeProductId,
            storeId: it.storeId,
            nameSnapshot: it.nameSnapshot,
            priceSnapshot: it.priceSnapshot,
            qty: it.qty,
          })),
        },
      },
      include: { items: true },
    });

    for (const item of cart.items) {
      // Conditional update (stock only decremented if still sufficient) instead of a
      // plain decrement — closes a race window where two concurrent checkouts could
      // both pass the earlier stock check and oversell the same product.
      const { count } = await tx.storeProduct.updateMany({
        where: { id: item.storeProductId, stock: { gte: item.qty } },
        data: { stock: { decrement: item.qty } },
      });
      if (count === 0) throw ApiError.badRequest(`موجودی «${item.storeProduct.product.name}» کافی نیست`);
    }
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });

    return order;
  }).then(async (order) => {
    await pushNotification({ icon: 'i-cart', text: `سفارش جدید ${order.orderNumber} ثبت شد`, scope: 'ROLE', targetRole: 'ADMIN' });
    return order;
  });
}

/**
 * Fetches a single order for whoever's asking, scoped by who they are.
 * - Owning customer / admin+ (orders:read:any): full order, unchanged.
 * - Seller whose store has at least one item in this order: allowed
 *   through, but the response is rebuilt from scratch containing ONLY
 *   that seller's own items — never another store's items, never
 *   payment records, never the customer's address. This is what stops a
 *   multi-seller order from leaking one seller's fulfilment details (or
 *   the customer's payment/address info) to another seller who merely
 *   happens to share the same order id.
 * - Everyone else: 403, whether or not the order id exists (an order id
 *   guessed off another store's confirmation email should reveal nothing).
 */
async function getById(orderId, requester) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { storeProduct: { include: { product: true } }, store: true } }, payments: true, address: true },
  });
  if (!order) throw ApiError.notFound('سفارش یافت نشد');

  const isOwner = order.userId === requester.id;
  const isStaff = requester.permissions.includes('*') || requester.permissions.includes(PERMISSIONS.ORDERS_READ_ANY);
  const ownStoreItems = requester.roleKey === 'SELLER'
    ? order.items.filter((it) => it.store.sellerId === requester.id)
    : [];
  const isStoreOwner = ownStoreItems.length > 0;

  if (!isOwner && !isStoreOwner && !isStaff) throw ApiError.forbidden('دسترسی به این سفارش مجاز نیست');

  if (isStoreOwner && !isOwner && !isStaff) {
    // Seller-safe projection — no payments, no address, no other store's items.
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      createdAt: order.createdAt,
      items: ownStoreItems.map((it) => ({
        id: it.id, productId: it.storeProductId, nameSnapshot: it.nameSnapshot, priceSnapshot: it.priceSnapshot, qty: it.qty,
      })),
    };
  }

  // Refund history — owner/staff only (never sent through the seller-safe
  // projection above), same as payments/address. A cancellation refund or a
  // delivered-order refund both produce PaymentRefund rows here.
  const refunds = await prisma.paymentRefund.findMany({
    where: { orderId },
    include: { reversals: true },
    orderBy: { createdAt: 'desc' },
  });

  return {
    ...order, items: order.items.map(flattenOrderItem), refunds,
  };
}

/** Full order history for the logged-in customer. */
async function listMine(userId, { page = 1, pageSize = 20 } = {}) {
  const where = { userId };
  const [rawItems, total] = await Promise.all([
    prisma.order.findMany({
      where, include: { items: true }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize,
    }),
    prisma.order.count({ where }),
  ]);
  // items here carry only the point-in-time snapshot (nameSnapshot/priceSnapshot),
  // no live product join — just alias storeProductId -> productId for API compatibility.
  const items = rawItems.map((order) => ({
    ...order,
    items: order.items.map((it) => ({ ...it, productId: it.storeProductId })),
  }));
  return {
    items, total, page, pageSize,
  };
}

/** Orders containing at least one item from the seller's own store. Status changes go through updateStatus (which re-checks ownership independently), not this listing. */
async function listForStore(userId, { page = 1, pageSize = 20 } = {}) {
  const store = await prisma.store.findUnique({ where: { sellerId: userId } });
  if (!store) throw ApiError.notFound('فروشگاهی برای این کاربر یافت نشد');

  const where = { items: { some: { storeId: store.id } } };
  const [rawItems, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: { items: { where: { storeId: store.id }, include: { storeProduct: { include: { product: true } } } } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.order.count({ where }),
  ]);
  const items = rawItems.map((order) => ({ ...order, items: order.items.map(flattenOrderItem) }));
  return {
    items, total, page, pageSize,
  };
}

/**
 * Settlement history for the logged-in seller's own store — Phase 3 (Seller
 * Settlement Visibility). Reuses the same store-ownership lookup as
 * listForStore, then reads OrderItemSettlement directly (rather than
 * deriving it from OrderItem/CommissionRule) since settlement rows are
 * already the point-in-time snapshot of what was actually paid out — see
 * settleDeliveredOrder below and the "Historical snapshot" note there.
 * Scoped to `storeId: store.id` at the query level, so a seller can never
 * see another store's settlements no matter what query params are sent.
 */
async function listSettlementsForStore(userId, { page = 1, pageSize = 20 } = {}) {
  const store = await prisma.store.findUnique({ where: { sellerId: userId } });
  if (!store) throw ApiError.notFound('فروشگاهی برای این کاربر یافت نشد');

  const where = { storeId: store.id };
  const [items, total] = await Promise.all([
    prisma.orderItemSettlement.findMany({
      where,
      include: {
        order: { select: { id: true, orderNumber: true } },
        orderItem: { select: { id: true, nameSnapshot: true, priceSnapshot: true, qty: true } },
        commissionRule: { select: { id: true, scope: true } },
      },
      orderBy: { settledAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.orderItemSettlement.count({ where }),
  ]);
  return {
    items, total, page, pageSize,
  };
}

/**
 * Settles seller earnings for a DELIVERED order: creates exactly one
 * OrderItemSettlement row per OrderItem (a commission snapshot + the
 * seller's net earning) and credits each seller's wallet with that
 * earning. Called by updateStatus INSIDE the same `tx` that performs the
 * SENT -> DELIVERED claim, so a failure anywhere in here rolls back the
 * status change too — the order is left on SENT, safely retryable, and no
 * wallet is left half-credited.
 *
 * Per item:
 *   gross          = priceSnapshot * qty
 *   commissionRate = resolveCommissionRate(item.storeId, product.categoryId) from
 *                    one rule snapshot taken at settlement time (CAMPAIGN > SELLER > CATEGORY > GLOBAL,
 *                    see commission-rules.service.js)
 *   commission     = round(gross * commissionRate / 100)
 *   sellerEarning  = gross - commission
 *
 * commissionRate/gross/commission/sellerEarning are written as a point-in-time
 * SNAPSHOT on OrderItemSettlement — a CommissionRule edited or deactivated
 * afterwards can never change a past settlement's numbers.
 *
 * Idempotency: OrderItemSettlement.orderItemId is DB-@unique, so even if
 * this were ever invoked twice for the same item (it shouldn't be — the
 * caller's atomic SENT->DELIVERED claim already prevents that), the second
 * tx.orderItemSettlement.create() would violate the unique constraint and
 * throw, rolling back the whole transaction rather than double-crediting a
 * seller's wallet. The wallet credit itself also uses an atomic
 * conditional updateMany (mirrors the debit pattern in
 * payments.service.js#payWithWallet) rather than a read-then-write, so it
 * can't race with any other balance-mutating operation on the same wallet.
 *
 * Phase 6 — liability recovery: BEFORE the wallet credit, `sellerEarning`
 * is run through payout-liabilities.service.js#recoverSellerLiabilities
 * (in this same `tx`), which FIFO-recovers as much as possible against
 * the seller's OUTSTANDING SellerPayoutLiability rows and returns
 * whatever remains. Only that remainder is added to Wallet.balance — the
 * gross `sellerEarning` itself, and everything computed from it
 * (OrderItemSettlement's snapshot, commission), is completely unchanged;
 * only how much of it reaches the wallet differs. For a seller with no
 * outstanding liability this is a no-op (remainder === sellerEarning),
 * so this function's behavior for such sellers is unchanged from before
 * Phase 6.
 */
async function settleDeliveredOrder(tx, order) {
  // One rule snapshot and one instant for every item of this order.
  const commissionRules = await loadActiveCommissionRules(tx);
  const resolvedAt = new Date();
  // eslint-disable-next-line no-restricted-syntax
  for (const item of order.items) {
    // eslint-disable-next-line no-await-in-loop
    const storeProduct = await tx.storeProduct.findUnique({
      where: { id: item.storeProductId },
      select: { product: { select: { categoryId: true } } },
    });
    const categoryId = storeProduct?.product?.categoryId || null;

    // eslint-disable-next-line no-await-in-loop
    const { rule, rate } = await resolveCommissionRate(item.storeId, categoryId, resolvedAt, commissionRules);

    // Decimal, not float: 3000 at 1.15% is exactly 34.5 and must round to 35.
    const gross = new Prisma.Decimal(item.priceSnapshot).times(item.qty);
    const commission = gross.times(rate).dividedBy(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
    const sellerEarning = gross.minus(commission);

    // eslint-disable-next-line no-await-in-loop
    const settlement = await tx.orderItemSettlement.create({
      data: {
        orderItemId: item.id,
        orderId: order.id,
        storeId: item.storeId,
        commissionRate: rate,
        grossAmount: gross,
        commissionAmount: commission,
        sellerEarning,
        commissionRuleId: rule.id,
      },
    });

    // eslint-disable-next-line no-await-in-loop
    const store = await tx.store.findUnique({ where: { id: item.storeId }, select: { sellerId: true } });

    // Ledger — SETTLEMENT: posted with the FULL, original sellerEarning
    // (never remainingSellerEarning) — liability recovery below is an
    // independent Ledger event with its own Journal, not folded into this
    // one. eventId = OrderItemSettlement.id, same transaction.
    // eslint-disable-next-line no-await-in-loop
    await postSettlement(tx, {
      eventId: settlement.id,
      actorId: null,
      sellerId: store.sellerId,
      grossAmount: gross,
      commissionAmount: commission,
      sellerEarning,
    });

    // History shows the gross earning as a CREDIT and each liability recovery
    // below as its own DEBIT, so CREDIT - DEBIT equals the balance movement.
    if (sellerEarning.greaterThan(0)) {
      // eslint-disable-next-line no-await-in-loop
      const wallet = await tx.wallet.findUnique({ where: { userId: store.sellerId } });
      if (!wallet) throw ApiError.internal('کیف پول فروشنده برای تسویه یافت نشد');
      // eslint-disable-next-line no-await-in-loop
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: 'CREDIT',
          amount: sellerEarning,
          reason: `تسویه سفارش ${order.orderNumber}`,
          refId: item.id,
        },
      });
    }

    // Phase 6: recover as much of this earning as possible against the
    // seller's OUTSTANDING liabilities (FIFO) BEFORE crediting anything —
    // see recoverSellerLiabilities' own comment for why this happens
    // first rather than crediting the gross amount and debiting after
    // (avoids a temporary wallet inflation that was never really
    // available to the seller). No-op (remainingSellerEarning ===
    // sellerEarning) when the seller has no outstanding liability.
    // eslint-disable-next-line no-await-in-loop
    const { remainingSellerEarning } = await recoverSellerLiabilities(tx, store.sellerId, sellerEarning, settlement.id);

    // Atomic credit — same compare-and-swap-free-but-conditional pattern as
    // the debit in payments.service.js#payWithWallet, just in the other
    // direction. A missing wallet (should be impossible — every user gets
    // one at registration, see auth.service.js/users.service.js/
    // stores.service.js) surfaces as count !== 1 and throws, rolling back
    // this whole settlement rather than silently dropping the seller's
    // earning. Still run even when remainingSellerEarning is 0 (increment
    // by 0) so the "wallet exists" invariant check below stays identical
    // to pre-Phase-6 behavior for every seller, liability or not.
    // eslint-disable-next-line no-await-in-loop
    const credited = await tx.wallet.updateMany({
      where: { userId: store.sellerId },
      data: { balance: { increment: remainingSellerEarning } },
    });
    if (credited.count !== 1) {
      throw ApiError.internal('کیف پول فروشنده برای تسویه یافت نشد');
    }
  }
}

/**
 * Order-status transition. Reachable by two different actors, gated in this
 * service layer (not just the route) so neither path can be bypassed:
 *
 *  - Admin / super_admin (orders:update:status): any order, any legal
 *    transition per ORDER_TRANSITIONS — unchanged from before.
 *  - Seller (orders:update:status:store): only an order containing at
 *    least one of THEIR OWN store's items, only CONFIRMED->PREPARING or
 *    PREPARING->SENT, and only when every item in the order belongs to
 *    their store. The current schema models order status as one value for
 *    the whole order (no per-item/per-store status), so a seller cannot be
 *    allowed to drive a *shared* multi-seller order forward — doing so
 *    would silently mark another store's items "Preparing/Sent" too. Until
 *    that's modeled at the schema level, a multi-seller order's status
 *    stays admin-only; this is the minimal safe behavior rather than a
 *    guess. Everything else (guessing another seller's order id, trying to
 *    reach PENDING/DELIVERED/CANCELLED, changing amounts or payment) is
 *    rejected here regardless of what the route already let through.
 *
 * Cancelling restocks every item inside the same transaction that flips the
 * status, so a cancelled order can never leave stock permanently short.
 */
async function updateStatus(orderId, status, actor) {
  // Read outside the transaction for authorization and transition checks
  // only. The status seen here is re-asserted atomically inside it, and
  // payments are always read fresh inside the transaction.
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
  if (!order) throw ApiError.notFound('سفارش یافت نشد');

  const isAdmin = actor.permissions.includes('*') || actor.permissions.includes(PERMISSIONS.ORDERS_UPDATE_STATUS);

  if (!isAdmin) {
    if (actor.roleKey !== 'SELLER' || !actor.permissions.includes(PERMISSIONS.ORDERS_UPDATE_STATUS_STORE)) {
      throw ApiError.forbidden('نقش شما به این عملیات دسترسی ندارد');
    }

    const store = await prisma.store.findUnique({ where: { sellerId: actor.id } });
    const ownsAnItem = !!store && order.items.some((it) => it.storeId === store.id);
    // Same 403 whether the order doesn't exist for this seller at all or
    // exists but belongs to someone else — never lets a guessed order id
    // be confirmed by comparing error responses.
    if (!ownsAnItem) throw ApiError.forbidden('دسترسی به این سفارش مجاز نیست');

    const isSingleSellerOrder = order.items.every((it) => it.storeId === store.id);
    if (!isSingleSellerOrder) {
      throw ApiError.forbidden('این سفارش شامل محصولات چند فروشگاه است؛ تغییر وضعیت آن فقط توسط ادمین انجام می‌شود');
    }

    if (!SELLER_ALLOWED_STATUS_TARGETS.includes(status)) {
      throw ApiError.forbidden('فروشنده اجازه تغییر وضعیت به این حالت را ندارد');
    }
  }

  const allowed = ORDER_TRANSITIONS[order.status] || [];
  if (!allowed.includes(status)) {
    throw ApiError.conflict(`تغییر وضعیت از «${STATUS_LABELS[order.status]}» به «${STATUS_LABELS[status]}» مجاز نیست`);
  }

  let settled = true; // stays true (=> run the side-effects below) for every non-DELIVERED transition, exactly as before.

  const updated = await prisma.$transaction(async (tx) => {
    // Atomic compare-and-swap for EVERY transition: the order moves only if
    // it is still in the status that was validated above. A concurrent
    // request that changed it first wins, so a CANCELLED order can never be
    // overwritten and side effects (restock, refund, settlement) run once.
    const claimed = await tx.order.updateMany({ where: { id: orderId, status: order.status }, data: { status } });
    if (claimed.count === 0) {
      if (status === 'DELIVERED') {
        // Duplicate delivery request: graceful no-op, no second settlement.
        settled = false;
        return tx.order.findUnique({ where: { id: orderId } });
      }
      throw ApiError.conflict('وضعیت سفارش هم‌زمان توسط درخواست دیگری تغییر کرد؛ لطفاً دوباره بررسی کنید');
    }

    // No fulfilment (and therefore no settlement) without a successful
    // payment. Throwing here rolls the status claim back.
    if (FULFILMENT_STATUSES.includes(status) && !(await findFundingPayment(tx, order))) {
      throw ApiError.conflict('برای این سفارش پرداخت موفقی ثبت نشده است');
    }

    if (status === 'DELIVERED') {
      // Same transaction as the claim: a settlement failure leaves the
      // order on SENT so the request can be retried.
      await settleDeliveredOrder(tx, { ...order, status });
    }

    if (status === 'CANCELLED') {
      for (const item of order.items) {
        // eslint-disable-next-line no-await-in-loop
        await tx.storeProduct.update({ where: { id: item.storeProductId }, data: { stock: { increment: item.qty } } });
      }

      // Pre-delivery cancellation refund (Phase 4). Only a payment that
      // actually SUCCEEDED needs reversing:
      //   - COD is never SUCCESS at this point in the flow — no code path
      //     in this codebase ever marks a COD payment SUCCESS before
      //     delivery, and new COD payments can no longer be created at all
      //     (see payments.service.js#pay) — so any (historical) COD
      //     payment naturally falls through with no refund, matching the
      //     "COD was never charged" rule.
      //   - WALLET is refunded immediately (money lives entirely in this
      //     app).
      //   - GATEWAY only gets a REQUESTED PaymentRefund — no gateway API
      //     is ever called; an admin confirms the real reversal later via
      //     PATCH /admin/payment-refunds/:id/mark-processed.
      // idempotencyKey is deterministic per-payment, shared with
      // payments.service.js#confirmGateway's surplus-capture refund, so one
      // payment can never get two cancellation refunds.
      //
      // Every SUCCESS payment is refunded, not only the first one.
      const succeededPayments = await tx.payment.findMany({
        where: { orderId, status: 'SUCCESS' }, orderBy: { createdAt: 'asc' },
      });
      // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
      for (const succeededPayment of succeededPayments) {
        const idempotencyKey = `cancel-refund:${succeededPayment.id}`;
        if (succeededPayment.method === 'WALLET') {
          const refund = await refundWallet(succeededPayment.id, succeededPayment.amount, idempotencyKey, actor, 'PRE_DELIVERY_CANCELLATION', tx);
          // Ledger — PAYMENT_REVERSED (WALLET): posted immediately, in the
          // SAME transaction as refundWallet's own wallet credit above —
          // unlike a GATEWAY reversal, a WALLET refund's money movement is
          // real and immediate, so there is nothing to defer to (mirrors
          // payWithWallet's own immediate PAYMENT_CONFIRMED posting).
          // postJournal's own (eventType, eventId) idempotency makes this
          // safe to call again on an idempotent-replay retry of this same
          // transition; the ledgerStatus update below is likewise a no-op
          // once already 'POSTED'.
          await postPaymentReversed(tx, {
            eventId: succeededPayment.id,
            actorId: null,
            method: 'WALLET',
            customerId: order.userId,
            amount: succeededPayment.amount,
          });
          await tx.paymentRefund.update({ where: { id: refund.id }, data: { ledgerStatus: 'POSTED' } });
        } else if (succeededPayment.method === 'GATEWAY') {
          // GATEWAY reversal is deliberately NOT posted here — no real
          // gateway reversal has happened yet (refundGateway only records a
          // REQUESTED PaymentRefund). The Ledger PAYMENT_REVERSED journal is
          // posted only once an admin actually confirms it via
          // markGatewayRefundProcessed's Case C.
          await refundGateway(succeededPayment.id, succeededPayment.amount, idempotencyKey, actor, 'PRE_DELIVERY_CANCELLATION', tx);
        }
      }
    }
    return tx.order.findUnique({ where: { id: orderId } });
  });

  if (settled) {
    await logAdminActivity(actor.id, `تغییر وضعیت سفارش ${order.orderNumber} به ${STATUS_LABELS[status]}`);
    await pushNotification({
      icon: 'i-truck', text: `وضعیت سفارش ${order.orderNumber} به «${STATUS_LABELS[status]}» تغییر کرد`, scope: 'USER', targetUserId: order.userId,
    });
  }
  return updated;
}

/**
 * Refunds part or all of a DELIVERED order's items (Phase 4). Admin-only
 * (ORDERS_REFUND, enforced at the route). Does NOT touch OrderStatus — a
 * refunded order stays DELIVERED forever; the refund lives entirely in
 * PaymentRefund + OrderItemSettlementReversal rows layered on top.
 *
 * `items` is [{ orderItemId, qty }, ...] — full or partial per item, and
 * this function may be called multiple times for the same order (multiple
 * partial refunds) as long as the cumulative refunded qty per item never
 * exceeds that item's original OrderItem.qty.
 *
 * Per requested item, using the ORIGINAL settlement's snapshot (never the
 * live CommissionRule):
 *   refundedGrossAmount      = OrderItem.priceSnapshot * qty
 *   refundedCommissionAmount = round(settlement.commissionAmount * cumulativeQty / OrderItem.qty)
 *                              - commission already reversed
 *   refundedSellerEarning    = refundedGrossAmount - refundedCommissionAmount
 * The cumulative allocation keeps the total reversed commission within what
 * settlement actually charged. The OrderItemSettlement row itself is only
 * ever read here, never written.
 *
 * Wallet clawback is all-or-nothing only in the sense that this whole
 * $transaction is. Each store's clawback is capped by both the wallet balance
 * and the seller's own Ledger funds (see ledger/seller-funds.js).
 * Unlike a plain money mutation though, the CUSTOMER refund is not allowed
 * to fail just because a seller's wallet can no longer cover the full
 * clawback (e.g. the seller already withdrew it via a PayoutRequest) — see
 * SellerPayoutLiability's model comment. So this collects what it can (down
 * to, but never below, zero) and records the uncollected remainder as an additive
 * SellerPayoutLiability row instead of throwing. Any OTHER kind of failure
 * (bad line, over-refund, a genuine concurrent-modification race caught by
 * Serializable) still throws and rolls back the whole transaction — no
 * partial refund is ever left behind for those cases.
 *
 * Runs at Serializable isolation specifically so that two concurrent
 * refund requests against the SAME item (which each read
 * "already-refunded qty so far" via a plain aggregate, not a single-row
 * compare-and-swap) can never both pass the over-refund check and jointly
 * refund more than the item's original qty — Postgres aborts the loser
 * with a serialization failure instead, which surfaces here as a 409.
 */
async function refundDeliveredOrder(orderId, items, reason, actor, idempotencyKey, { retryOf } = {}) {
  if (!items || !items.length) throw ApiError.badRequest('حداقل یک قلم برای استرداد لازم است');
  if (!idempotencyKey) throw ApiError.badRequest('کلید idempotency برای استرداد الزامی است');

  // Lines naming the same item are summed first, so the remaining-quantity
  // check below always sees the cumulative quantity of this request.
  const requestedQty = new Map();
  items.forEach(({ orderItemId, qty }) => {
    if (!Number.isInteger(qty) || qty <= 0) throw ApiError.badRequest('تعداد استرداد باید بزرگ‌تر از صفر باشد');
    requestedQty.set(orderItemId, (requestedQty.get(orderItemId) || 0) + qty);
  });
  const storedKey = `delivered-refund:${orderId}:${idempotencyKey.toLowerCase()}`;

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      // Checked before any state validation: a retry of a refund that fully
      // refunded the payment must still return its original result.
      const replay = await findRefundReplay(tx, storedKey, requestedQty);
      if (replay) return replay;

      // Retry of a rejected attempt: it must be definitively FAILED, and no
      // later live refund may cover any of the same items. Checked inside this
      // Serializable transaction so two retries cannot both pass.
      if (retryOf) {
        const source = await tx.paymentRefund.findUnique({ where: { id: retryOf } });
        if (!source || source.status !== 'FAILED') throw ApiError.conflict('فقط استرداد ردشده قابل درخواست مجدد است');
        const later = await tx.paymentRefund.findFirst({
          where: {
            id: { not: source.id },
            orderId,
            status: { not: 'FAILED' },
            createdAt: { gte: source.createdAt },
            reversals: { some: { settlement: { orderItemId: { in: [...requestedQty.keys()] } } } },
          },
        });
        if (later) throw ApiError.conflict('برای این اقلام درخواست استرداد جدیدتری ثبت شده است');
      }

      const order = await tx.order.findUnique({ where: { id: orderId } });
      if (!order) throw ApiError.notFound('سفارش یافت نشد');
      if (order.status !== 'DELIVERED') throw ApiError.conflict('فقط سفارش تحویل‌داده‌شده قابل استرداد است');

      const payment = await findFundingPayment(tx, order);
      if (!payment) throw ApiError.conflict('پرداخت موفقی برای این سفارش یافت نشد یا قبلاً به‌طور کامل استرداد شده است');

      // Pass 1 — validate every requested line and compute its refund
      // amounts WITHOUT mutating anything yet, so a bad line (unknown
      // item, over-refund, ...) anywhere in the batch fails before any
      // wallet is touched.
      const refundLines = [];
      const storeDebits = new Map(); // storeId -> { sellerId, amount }
      let totalCustomerRefund = new Prisma.Decimal(0);
      let totalCommission = new Prisma.Decimal(0); // Ledger REFUND's PLATFORM_REVENUE debit.

      // eslint-disable-next-line no-restricted-syntax
      for (const [orderItemId, qty] of requestedQty) {
        const line = { orderItemId, qty };

        // eslint-disable-next-line no-await-in-loop
        const orderItem = await tx.orderItem.findUnique({
          where: { id: line.orderItemId },
          include: {
            // Reversals of a rejected (FAILED) refund never took effect.
            settlement: { include: { reversals: { where: { refund: { status: { not: 'FAILED' } } } } } },
            store: { select: { sellerId: true } },
          },
        });
        if (!orderItem || orderItem.orderId !== orderId) throw ApiError.notFound('قلم سفارش یافت نشد');
        if (!orderItem.settlement) throw ApiError.conflict('این قلم سفارش هنوز تسویه نشده است');

        const alreadyRefundedQty = orderItem.settlement.reversals.reduce((s, r) => s + r.refundedQty, 0);
        const availableQty = orderItem.qty - alreadyRefundedQty;
        if (line.qty > availableQty) {
          throw ApiError.conflict(`تعداد درخواستی برای استرداد «${orderItem.nameSnapshot}» بیشتر از تعداد قابل استرداد باقی‌مانده است`);
        }

        const refundedGrossAmount = new Prisma.Decimal(orderItem.priceSnapshot).times(line.qty);
        // Commission is allocated cumulatively from the ORIGINAL charged
        // amount, so rounding can never add up to more than was charged and
        // the last unit returns exactly the remainder.
        const chargedCommission = new Prisma.Decimal(orderItem.settlement.commissionAmount);
        const reversedCommission = orderItem.settlement.reversals.reduce(
          (s, r) => s.plus(r.refundedCommissionAmount), new Prisma.Decimal(0),
        );
        const commissionDue = chargedCommission.times(alreadyRefundedQty + line.qty)
          .dividedBy(orderItem.qty)
          .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
        const refundedCommissionAmount = Prisma.Decimal.max(0, Prisma.Decimal.min(
          commissionDue.minus(reversedCommission),
          chargedCommission.minus(reversedCommission),
          refundedGrossAmount,
        ));
        const refundedSellerEarning = refundedGrossAmount.minus(refundedCommissionAmount);

        totalCustomerRefund = totalCustomerRefund.plus(refundedGrossAmount);
        totalCommission = totalCommission.plus(refundedCommissionAmount);

        const { storeId } = orderItem;
        const existingDebit = storeDebits.get(storeId) || { sellerId: orderItem.store.sellerId, amount: new Prisma.Decimal(0) };
        existingDebit.amount = existingDebit.amount.plus(refundedSellerEarning);
        storeDebits.set(storeId, existingDebit);

        refundLines.push({
          settlementId: orderItem.settlement.id,
          refundedQty: line.qty,
          refundedGrossAmount,
          refundedCommissionAmount,
          refundedSellerEarning,
        });
      }

      // Pass 1.5 — create the customer-side PaymentRefund NOW, before Pass 2,
      // so its id exists for SellerPayoutLiability.refundId below (P2.4:
      // SellerPayoutLiability now links back to the exact refund whose
      // clawback produced it — see that column's schema.prisma doc comment
      // — so the refund row must exist before any liability row does).
      // WALLET credits the customer immediately here, same as before this
      // reordering; GATEWAY only records a REQUESTED row, same as before —
      // reordering this earlier changes nothing about either function's own
      // behavior, only when refund.id becomes available to this function.
      // A delivered order's item refunds never include shipping (it's
      // non-refundable post-delivery — see this function's docstring), so
      // "fully refunded" for THIS payment means every item's gross amount
      // has been returned, i.e. order.subtotal — not order.total/payment.amount,
      // which also bakes in the non-refundable shipping fee. Passing this
      // override lets refundWallet flip Payment -> REFUNDED once all items
      // are refunded, without ever refunding shipping itself.
      // Cumulative amount guard, independent of the per-item quantity checks:
      // all refunds on this payment can never exceed the order's item total.
      const prior = await tx.paymentRefund.aggregate({
        where: { paymentId: payment.id, status: { not: 'FAILED' } },
        _sum: { amount: true },
      });
      if (totalCustomerRefund.plus(prior._sum.amount || 0).greaterThan(order.subtotal)) {
        throw ApiError.conflict('مجموع مبلغ استرداد از مبلغ اقلام سفارش بیشتر می‌شود');
      }

      const refund = payment.method === 'WALLET'
        ? await refundWallet(payment.id, totalCustomerRefund, storedKey, actor, 'POST_DELIVERY_REFUND', tx, order.subtotal)
        : await refundGateway(payment.id, totalCustomerRefund, storedKey, actor, 'POST_DELIVERY_REFUND', tx);

      // Pass 2 — the money movement. The customer refund must be able to
      // complete even if a seller's wallet can no longer fully cover their
      // clawback (e.g. they already withdrew it via a PayoutRequest — see
      // SellerPayoutLiability's model comment). So this collects as much
      // as the wallet currently holds (fast-path: the full amount, exactly
      // as before) and tracks any uncollected remainder as an additive
      // liability rather than throwing and rolling back the whole refund.
      //
      // [P2.9 — Model C, P2.8 Finding A] `anyShortfall` no longer gates
      // Ledger posting for WALLET refunds — it is kept purely as an
      // informational flag (used below only to choose GATEWAY's
      // POSTABLE/SHORTFALL_HELD ledgerStatus, whose posting genuinely
      // stays deferred to markGatewayRefundProcessed either way). For
      // WALLET, the REFUND Journal is now posted unconditionally after
      // this loop, representing whatever was actually collected per store
      // plus whatever wasn't (as a DEBIT PLATFORM_RECEIVABLE leg) — see
      // the postRefund call below. `storeResults` additionally records,
      // per store, the collected/shortfall split (and the liability row's
      // id, if one was created) so that call can build its
      // `sellerRefunds` array and link each liability to its own
      // PLATFORM_RECEIVABLE LedgerEntry afterward.
      let anyShortfall = false;
      const storeResults = new Map(); // storeId -> { sellerId, collectedAmount, shortfallAmount, liabilityId }

      // Seller funds still unclaimed by this call. Tracked per seller because
      // one seller may own several stores and a WALLET refund posts its Journal
      // only after the loop.
      const sellerFundsLeft = new Map();

      // eslint-disable-next-line no-restricted-syntax
      for (const [storeId, { sellerId, amount }] of storeDebits) {
        if (!sellerFundsLeft.has(sellerId)) {
          // eslint-disable-next-line no-await-in-loop
          sellerFundsLeft.set(sellerId, await getSellerAvailableFunds(tx, sellerId));
        }
        // eslint-disable-next-line no-await-in-loop
        const wallet = await tx.wallet.findUnique({ where: { userId: sellerId } });
        if (!wallet) throw ApiError.internal('کیف پول فروشنده برای استرداد یافت نشد');

        // Never more than the seller's own Ledger funds: the rest of the shared
        // wallet may be this user's customer money.
        const collected = Prisma.Decimal.max(0, Prisma.Decimal.min(amount, sellerFundsLeft.get(sellerId), wallet.balance));
        const shortfall = amount.minus(collected);
        sellerFundsLeft.set(sellerId, sellerFundsLeft.get(sellerId).minus(collected));

        if (collected.greaterThan(0)) {
          // eslint-disable-next-line no-await-in-loop
          const debited = await tx.wallet.updateMany({
            where: { userId: sellerId, balance: { gte: collected } },
            data: { balance: { decrement: collected } },
          });
          if (debited.count !== 1) {
            throw ApiError.conflict('استرداد دیگری هم‌زمان روی کیف پول این فروشنده در حال انجام است؛ لطفاً دوباره تلاش کنید');
          }
        }

        if (collected.greaterThan(0)) {
          // eslint-disable-next-line no-await-in-loop
          const sellerWallet = await tx.wallet.findUnique({ where: { userId: sellerId } });
          // eslint-disable-next-line no-await-in-loop
          await tx.walletTransaction.create({
            data: {
              walletId: sellerWallet.id,
              type: 'DEBIT',
              amount: collected,
              reason: shortfall.greaterThan(0)
                ? `استرداد جزئی سفارش ${order.orderNumber} (مابقی به‌عنوان بدهی فروشنده ثبت شد)`
                : `استرداد سفارش ${order.orderNumber}`,
              refId: storeId,
            },
          });
        }

        if (shortfall.greaterThan(0)) {
          anyShortfall = true;
          // eslint-disable-next-line no-await-in-loop
          const liability = await tx.sellerPayoutLiability.create({
            data: {
              sellerId,
              orderId: order.id,
              storeId,
              // P2.4 — links this liability back to the exact refund whose
              // clawback attempt produced it (refund.id now exists — see
              // Pass 1.5 above — never associated later by orderId alone,
              // which would be ambiguous across multiple refunds/stores).
              refundId: refund.id,
              amount: shortfall,
              // P2.9 — the shortfall amount AT CREATION TIME, immutable
              // thereafter (unlike `amount` above, which recoverSellerLiabilities'
              // FIFO recovery decrements in place) — see this column's own
              // schema.prisma doc comment for why this is required (GATEWAY
              // refunds reconstruct the shortfall from this, not from
              // possibly-already-recovered `amount`, at confirmation time).
              originalAmount: shortfall,
              reason: `کسری کیف پول هنگام استرداد سفارش ${order.orderNumber} — قابل واریز مجدد از تسویه‌ها/برداشت‌های بعدی`,
            },
          });
          storeResults.set(storeId, {
            sellerId, collectedAmount: collected, shortfallAmount: shortfall, liabilityId: liability.id,
          });
        } else {
          storeResults.set(storeId, {
            sellerId, collectedAmount: collected, shortfallAmount: 0, liabilityId: null,
          });
        }
      }

      // P2.4/P2.9 — persist the real ledgerStatus outcome of THIS call now
      // that Pass 2's seller-wallet clawback has actually run (never
      // computed later, never inferred from current Wallet.balance — see
      // PaymentRefundLedgerStatus's schema.prisma doc comment).
      //
      // WALLET: money movement is immediate, so the Ledger REFUND event is
      // still posted immediately too — [P2.9 — Model C, P2.8 Finding A]
      // UNCONDITIONALLY now, including on a shortfall (previously: "only
      // when there was no shortfall... on a shortfall, no REFUND is
      // posted... the gap is left for manual reconciliation" — that gap is
      // exactly P2.8 Finding A, and Model C's DEBIT PLATFORM_RECEIVABLE leg
      // is what closes it). `sellerRefunds` is built from `storeResults`
      // (the same per-store collected/shortfall split Pass 2 already
      // computed), not from `storeDebits` directly, since postRefund now
      // needs both numbers, not just the originally requested `amount`.
      //
      // GATEWAY: postRefund is still NEVER called here, regardless of
      // anyShortfall — deferred until markGatewayRefundProcessed's own
      // claim succeeds (Case A posts the no-shortfall shape, Case B now
      // also posts the shortfall-aware shape — see that function's doc
      // comment). This timing is unchanged by P2.9.
      let finalRefund;
      if (payment.method === 'WALLET') {
        const { receivableEntryByStoreId } = await postRefund(tx, {
          eventId: refund.id,
          actorId: null,
          customerId: order.userId,
          customerAmount: totalCustomerRefund,
          sellerRefunds: Array.from(storeResults.entries()).map(([storeId, r]) => ({
            storeId,
            sellerId: r.sellerId,
            collectedAmount: r.collectedAmount,
            shortfallAmount: r.shortfallAmount,
          })),
          commissionAmount: totalCommission,
        });

        // P2.9 — link each just-created liability to the exact
        // LedgerEntry representing its own PLATFORM_RECEIVABLE DEBIT leg,
        // in the SAME transaction as the liability's own creation and the
        // Journal itself (all atomic together for WALLET — see this
        // function's own transactionality contract; GATEWAY necessarily
        // links in a later, separate transaction — see
        // markGatewayRefundProcessed).
        // eslint-disable-next-line no-restricted-syntax
        for (const [storeId, r] of storeResults) {
          if (r.liabilityId) {
            const entry = receivableEntryByStoreId.get(storeId);
            if (!entry) {
              // Unreachable under correct construction (every liability
              // created above has shortfallAmount > 0, which always
              // produces a receivable leg in postRefund) — fail loudly
              // rather than silently leave a liability unlinked.
              throw ApiError.internal(`Missing PLATFORM_RECEIVABLE LedgerEntry for store ${storeId}`);
            }
            // eslint-disable-next-line no-await-in-loop
            await tx.sellerPayoutLiability.update({
              where: { id: r.liabilityId },
              data: { ledgerReceivableEntryId: entry.id },
            });
          }
        }

        finalRefund = await tx.paymentRefund.update({ where: { id: refund.id }, data: { ledgerStatus: 'POSTED' } });
      } else {
        finalRefund = await tx.paymentRefund.update({
          where: { id: refund.id },
          data: { ledgerStatus: anyShortfall ? 'SHORTFALL_HELD' : 'POSTABLE' },
        });
      }

      // eslint-disable-next-line no-restricted-syntax
      for (const line of refundLines) {
        // eslint-disable-next-line no-await-in-loop
        await tx.orderItemSettlementReversal.create({
          data: {
            settlementId: line.settlementId,
            refundId: refund.id,
            refundedQty: line.refundedQty,
            refundedGrossAmount: line.refundedGrossAmount,
            refundedCommissionAmount: line.refundedCommissionAmount,
            refundedSellerEarning: line.refundedSellerEarning,
            reason: reason || null,
          },
        });
      }

      // Number only here: it is the API response field.
      return { refund: finalRefund, totalCustomerRefund: totalCustomerRefund.toNumber(), itemsRefunded: refundLines.length };
    }, { isolationLevel: 'Serializable' });
  } catch (err) {
    // A concurrent request with the SAME key may have committed first:
    // return its result instead of an error.
    const duplicateKey = err.code === 'P2002' && err.meta?.target?.includes('idempotencyKey');
    if (err.code === 'P2034' || duplicateKey) {
      const replay = await findRefundReplay(prisma, storedKey, requestedQty);
      if (replay) return replay;
    }
    // A Serializable transaction conflict (Prisma P2034) means this refund
    // lost a race with another concurrent refund touching the same
    // item(s) — surfaces as a clean 409 rather than a raw Prisma error, so
    // the loser can be safely retried by the caller once the other
    // request's result is visible.
    if (err.code === 'P2034') throw ApiError.conflict('استرداد دیگری هم‌زمان روی این سفارش در حال انجام است؛ لطفاً دوباره تلاش کنید');
    throw err;
  }

  if (!result.replayed) await logAdminActivity(actor.id, `استرداد سفارش ${orderId} (${result.itemsRefunded} قلم)`);
  return result;
}

/**
 * Admin-only: a new attempt for a rejected GATEWAY refund of any origin, under
 * a new client idempotency key. The rejected attempt is never modified.
 */
async function retryRejectedRefund(refundId, idempotencyKey, actor) {
  const source = await prisma.paymentRefund.findUnique({
    where: { id: refundId },
    include: { reversals: { include: { settlement: { select: { orderItemId: true } } } } },
  });
  if (!source) throw ApiError.notFound('درخواست استرداد یافت نشد');
  if (source.origin === 'PRE_DELIVERY_CANCELLATION') return retryCancellationRefund(source.id, idempotencyKey, actor);
  if (source.origin !== 'POST_DELIVERY_REFUND') throw ApiError.conflict('این استرداد قدیمی است و نیاز به تطبیق دستی دارد');

  const items = source.reversals.map((r) => ({ orderItemId: r.settlement.orderItemId, qty: r.refundedQty }));
  const result = await refundDeliveredOrder(
    source.orderId, items, source.reversals[0]?.reason, actor,
    `retry:${source.id}:${idempotencyKey}`, { retryOf: source.id },
  );
  return result.refund;
}

module.exports = {
  retryRejectedRefund,
  checkout,
  getById,
  listMine,
  listForStore,
  listSettlementsForStore,
  updateStatus,
  refundDeliveredOrder,
  ORDER_TRANSITIONS,
  SELLER_ALLOWED_STATUS_TARGETS,
  STATUS_LABELS,
};
