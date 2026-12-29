const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const paymentsService = require('../payments/payments.service');
const ordersService = require('../orders/orders.service');

// Business logic lives in payments.service.js (it's fundamentally a
// Payment/PaymentRefund operation) — this module is just the admin-facing
// route surface for it, same rationale as commission-rules/
// commission-report living outside admin.routes.js (see routes/index.js).
const markProcessed = asyncHandler(async (req, res) => res.json(
  new ApiResponse(await paymentsService.markGatewayRefundProcessed(req.params.id, req.user, req.body?.externalReference), 'استرداد درگاه پرداخت تأیید شد'),
));

const reject = asyncHandler(async (req, res) => res.json(
  new ApiResponse(await paymentsService.rejectGatewayRefund(req.params.id, req.body.reason, req.user), 'استرداد درگاه پرداخت رد شد'),
));

const retry = asyncHandler(async (req, res) => res.json(
  new ApiResponse(await ordersService.retryRejectedRefund(req.params.id, req.body.idempotencyKey, req.user), 'درخواست مجدد استرداد ثبت شد'),
));

const list = asyncHandler(async (req, res) => res.json(new ApiResponse(await paymentsService.listRefunds(req.query))));

const obligations = asyncHandler(async (req, res) => res.json(
  new ApiResponse(await paymentsService.listOpenObligations(req.query)),
));

module.exports = {
  obligations,
  markProcessed, reject, retry, list,
};
