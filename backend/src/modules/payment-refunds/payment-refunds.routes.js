const router = require('express').Router();
const controller = require('./payment-refunds.controller');
const validate = require('../../middlewares/validate.middleware');
const { authenticate } = require('../../middlewares/auth.middleware');
const { requirePermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../roles/permissions.constants');
const {
  idParamSchema, rejectBodySchema, retryBodySchema, listQuerySchema,
} = require('./payment-refunds.validation');

// Admin-only surface — mirrors commission-rules.routes.js's pattern of
// gating the whole router on one permission up front.
router.use(authenticate, requirePermission(PERMISSIONS.ORDERS_REFUND));

router.get('/obligations', validate({ query: listQuerySchema }), controller.obligations);
router.get('/', validate({ query: listQuerySchema }), controller.list);
router.patch('/:id/mark-processed', validate({ params: idParamSchema }), controller.markProcessed);
router.patch('/:id/reject', validate({ params: idParamSchema, body: rejectBodySchema }), controller.reject);
router.post('/:id/retry', validate({ params: idParamSchema, body: retryBodySchema }), controller.retry);

module.exports = router;
