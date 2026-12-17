const GoogleReviewTrackingService = require('../services/googleReviewTracking.service');

const MAX_INVOICE_REMINDERS = GoogleReviewTrackingService.MAX_GOOGLE_REVIEW_SMS;
const REVIEW_REMINDER_INTERVAL_HOURS = GoogleReviewTrackingService.REVIEW_REMINDER_INTERVAL_HOURS;
const DEFAULT_GOOGLE_REVIEW_LINK = GoogleReviewTrackingService.DEFAULT_GOOGLE_REVIEW_LINK;

let isSchedulerPassRunning = false;

const getInvoiceSettings = async () => {
  return GoogleReviewTrackingService.getGoogleReviewConfig();
};

const runInvoiceReminderJob = async (options = {}) => {
  if (isSchedulerPassRunning) {
    console.log('[InvoiceReminderJob] Concurrent pass already running in this process; skipping overlapping tick.');
    return { skippedConcurrent: true, sent: 0, checked: 0, skipped: 0, failed: 0 };
  }

  isSchedulerPassRunning = true;
  console.log(
    `[InvoiceReminderJob] Checking invoiced work orders for Google Review SMS (max ${MAX_INVOICE_REMINDERS}, interval ${REVIEW_REMINDER_INTERVAL_HOURS}h)...`
  );
  try {
    const cfg = await getInvoiceSettings();
    if (!cfg.enabled) {
      console.log('[InvoiceReminderJob] Automated Google Review / invoice follow-up messages are disabled in settings.');
      return { enabled: false, checked: 0, sent: 0, skipped: 0, failed: 0 };
    }

    const summary = await GoogleReviewTrackingService.runDueReviewAutomations({
      now: options.now || new Date(),
      retryDelayMs: options.retryDelayMs !== undefined ? options.retryDelayMs : 1000,
    });

    console.log(
      `[InvoiceReminderJob] Completed check (${summary.checked} candidate(s)): sent=${summary.sent}, skipped=${summary.skipped}, failed=${summary.failed}.`
    );
    return summary;
  } catch (err) {
    console.error('[InvoiceReminderJob] Error during execution:', err.message);
    return { error: err.message, checked: 0, sent: 0, skipped: 0, failed: 0 };
  } finally {
    isSchedulerPassRunning = false;
  }
};

const initInvoiceReminderScheduler = () => {
  setTimeout(() => {
    runInvoiceReminderJob();
  }, 15000);
  const intervalMs = 60 * 60 * 1000; // Every 1 hour
  setInterval(runInvoiceReminderJob, intervalMs);
  console.log(
    `[InvoiceReminderJob] Scheduler initialized. Checking every 1 hour (max ${MAX_INVOICE_REMINDERS} Google Review SMS, ${REVIEW_REMINDER_INTERVAL_HOURS}h reminder interval).`
  );
};

module.exports = {
  runInvoiceReminderJob,
  initInvoiceReminderScheduler,
  getInvoiceSettings,
  MAX_INVOICE_REMINDERS,
  REVIEW_REMINDER_INTERVAL_HOURS,
  DEFAULT_GOOGLE_REVIEW_LINK,
};
