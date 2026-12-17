const express = require('express');
const router = express.Router();
const {
  getJobs,
  getJobById,
  createJob,
  moveJobStage,
  updateJobStatus,
  deleteJob,
  cancelJob,
  getAssignmentHistory,
  resendQuoteRequest,
  sendQuoteToManager,
  remindContractorPhotosReport,
  updateJobTasks,
  resendBookingRequest,
  bulkSendReminders,
  getJobReviewTracking,
  updateJobReviewStatus,
} = require('../controllers/job.controller');
const { authenticateToken, authorizeRoles } = require('../middleware/auth.middleware');

// All work order routes require JWT authentication
router.use(authenticateToken);

const { getJobCompletionEvidence, completeJobAtomic } = require('../controllers/staffCompletion.controller');
const upload = require('../middleware/upload.middleware');

// Read Endpoints (Office Admin, Office Team & Maintenance Staff)
router.get('/', getJobs);
router.get('/:id', getJobById);
router.get('/:id/assignment-history', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'MAINTENANCE_STAFF'), getAssignmentHistory);
router.get('/:id/completion-evidence', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'MAINTENANCE_STAFF'), getJobCompletionEvidence);
router.get('/:id/review-tracking', authorizeRoles('OFFICE_ADMIN', 'SUPER_ADMIN'), getJobReviewTracking);

// Bulk Reminder to Tenants in Section (Office Admin & Office Team)
router.post('/bulk-reminder', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'SUPER_ADMIN'), bulkSendReminders);

// Create Endpoint (Office Admin & Office Team)
router.post('/', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM'), createJob);

// Resend Tenant Booking Request (Office Admin & Office Team)
router.post('/:id/resend-booking-request', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'SUPER_ADMIN'), resendBookingRequest);

// Resend Quote Photo Request (Office Admin & Office Team)
router.post('/:id/resend-quote-request', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM'), resendQuoteRequest);

// Send Quote to Property Manager (Office Admin & Office Team)
router.post('/:id/send-quote-to-manager', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM'), sendQuoteToManager);

// Remind Contractor for Photos & Report (Office Admin & Office Team)
router.post('/:id/remind-contractor', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'SUPER_ADMIN'), remindContractorPhotosReport);

// Move Stage (Office Admin, Office Team & Maintenance Staff)
router.put('/:id/stage', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'MAINTENANCE_STAFF'), moveJobStage);

// Update Status/Schedule (Office Admin, Office Team & Maintenance Staff)
router.put('/:id/status', updateJobStatus);

// Tick / Update Job Description Checklist Boxes (Office Admin, Office Team & Maintenance Staff)
router.put('/:id/tasks', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'MAINTENANCE_STAFF'), updateJobTasks);

// Google Review SMS Status Control (Office Admin Only — stops/marks REVIEW_SUBMITTED or STOP_REMINDERS)
router.put('/:id/review-status', authorizeRoles('OFFICE_ADMIN', 'SUPER_ADMIN'), updateJobReviewStatus);

// Cancel/Reschedule Endpoint (Office Admin & Office Team Only — Technicians cannot cancel/reschedule)
router.post('/:id/cancel', authorizeRoles('OFFICE_ADMIN', 'OFFICE_TEAM', 'SUPER_ADMIN'), upload.single('proof'), cancelJob);

// Atomic Completion Endpoint (Maintenance Staff Only)
router.post(
  '/:id/complete',
  authorizeRoles('MAINTENANCE_STAFF', 'OFFICE_ADMIN', 'OFFICE_TEAM', 'SUPER_ADMIN'),
  upload.fields([{ name: 'beforePhotos' }, { name: 'afterPhotos' }, { name: 'receipts' }]),
  completeJobAtomic
);

// Delete Endpoint (Office Admin Only)
router.delete('/:id', authorizeRoles('OFFICE_ADMIN'), deleteJob);

module.exports = router;

