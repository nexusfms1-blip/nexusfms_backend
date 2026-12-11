const express = require('express');
const router = express.Router();
const { authenticateToken, authorizeRoles } = require('../middleware/auth.middleware');
const {
  getMyLeaveSummary,
  createLeaveRequest,
  cancelMyLeaveRequest,
  getAllLeaveRequests,
  updateStaffLeaveAllowance,
  reviewLeaveRequest,
} = require('../controllers/leave.controller');

// All annual leave endpoints require authentication
router.use(authenticateToken);

// Staff & Office Team self-service endpoints
router.get('/my-summary', authorizeRoles('MAINTENANCE_STAFF', 'OFFICE_TEAM', 'OFFICE_ADMIN', 'SUPER_ADMIN'), getMyLeaveSummary);
router.post('/requests', authorizeRoles('MAINTENANCE_STAFF', 'OFFICE_TEAM', 'OFFICE_ADMIN', 'SUPER_ADMIN'), createLeaveRequest);
router.delete('/requests/:id', authorizeRoles('MAINTENANCE_STAFF', 'OFFICE_TEAM', 'OFFICE_ADMIN', 'SUPER_ADMIN'), cancelMyLeaveRequest);

// Admin-only management & approval endpoints
router.get('/requests', authorizeRoles('OFFICE_ADMIN', 'SUPER_ADMIN'), getAllLeaveRequests);
router.put('/allowance/:staffId', authorizeRoles('OFFICE_ADMIN', 'SUPER_ADMIN'), updateStaffLeaveAllowance);
router.put('/requests/:id/review', authorizeRoles('OFFICE_ADMIN', 'SUPER_ADMIN'), reviewLeaveRequest);

module.exports = router;
