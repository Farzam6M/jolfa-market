const router = require('express').Router();
const validate = require('../../middlewares/validate.middleware');
const { requireRole, requirePermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../roles/permissions.constants');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const schema = require('./wallet-topups.validation');
const service = require('./wallet-topups.service');

// Mounted after payments authentication. A wildcard role cannot fund an account.
router.use(requireRole('CUSTOMER'), requirePermission(PERMISSIONS.WALLET_TOPUP_SELF, PERMISSIONS.WALLET_READ_SELF));
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.post('/', validate({ body: schema.request }), asyncHandler(async (req, res) => {
  res.json(new ApiResponse(await service.initiate(req.user, req.body)));
}));
router.get('/', validate({ query: schema.history }), asyncHandler(async (req, res) => {
  res.json(new ApiResponse(await service.list(req.user, req.query.cursor)));
}));
router.get('/:id', validate({ params: schema.detail }), asyncHandler(async (req, res) => {
  res.json(new ApiResponse(await service.get(req.user, req.params.id)));
}));

module.exports = router;
