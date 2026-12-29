const router = require('express').Router();
const controller = require('./payouts.controller');
const validate = require('../../middlewares/validate.middleware');
const { authenticate } = require('../../middlewares/auth.middleware');
const { requirePermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../roles/permissions.constants');
const {
  idParamSchema, adminListQuerySchema, rejectPayoutSchema, markFailedPayoutSchema, paidReportSchema, reviewSchema,
} = require('./payouts.validation');

// Admin-only surface end-to-end — mirrors commission-rules.routes.js's
// pattern of gating the whole router on one permission up front.
router.use(authenticate, requirePermission(PERMISSIONS.PAYOUTS_MANAGE));

router.get('/', validate({ query: adminListQuerySchema }), controller.listAll);
router.patch('/:id/approve', validate({ params: idParamSchema }), controller.approve);
router.patch('/:id/reject', validate({ params: idParamSchema, body: rejectPayoutSchema }), controller.reject);
router.patch('/:id/claim-dispatch', validate({ params: idParamSchema }), controller.claimDispatch);
router.patch('/:id/propose-unpaid', validate({ params: idParamSchema }), controller.proposeUnpaid);
router.patch('/:id/propose-paid', validate({ params: idParamSchema, body: paidReportSchema }), controller.proposePaid);
router.patch('/:id/approve-resolution', validate({ params: idParamSchema, body: reviewSchema }), controller.approveResolution);
// A reported failure opens an investigation and retains the reserve.
router.patch('/:id/mark-failed', validate({ params: idParamSchema, body: markFailedPayoutSchema }), controller.markFailed);

module.exports = router;
