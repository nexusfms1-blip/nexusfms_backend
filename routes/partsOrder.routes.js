const express = require('express');
const router = express.Router();
const { authenticateToken, authorizeRoles } = require('../middleware/auth.middleware');
const {
  getPartsOrders,
  createPartsOrder,
  updatePartsOrderStatus,
} = require('../controllers/partsOrder.controller');

router.use(authenticateToken);
router.use(authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM'));

router.get('/', getPartsOrders);
router.post('/', createPartsOrder);
router.put('/:id/status', updatePartsOrderStatus);

module.exports = router;
