const { pool } = require('../config/db');
const NotificationService = require('../services/notification.service');
const { dispatchN8NWebhook } = require('../services/webhook.service');

const MAX_INVOICE_REMINDERS = 2;
const INVOICE_REMINDER_INTERVAL_HOURS = parseInt(process.env.INVOICE_REMINDER_INTERVAL_HOURS || '24', 10);
const DEFAULT_GOOGLE_REVIEW_LINK = 'https://share.google/Lc4k7bsomXdNuh0Z5';

const getInvoiceSettings = async () => {
  try {
    const [rows] = await pool.query('SELECT settings_json FROM system_settings ORDER BY id DESC LIMIT 1');
    if (rows.length > 0 && rows[0].settings_json) {
      const parsed = typeof rows[0].settings_json === 'string'
        ? JSON.parse(rows[0].settings_json)
        : rows[0].settings_json;
      return {
        enabled: parsed.invoiceRemindersEnabled !== false,
        googleReviewLink: (parsed.googleReviewLink || process.env.GOOGLE_REVIEW_LINK || DEFAULT_GOOGLE_REVIEW_LINK).trim(),
        companyName: parsed.companyName || 'Nexus FMS',
      };
    }
  } catch (err) {
    console.warn('[InvoiceReminderJob] Could not read system_settings:', err.message);
  }
  return {
    enabled: true,
    googleReviewLink: (process.env.GOOGLE_REVIEW_LINK || DEFAULT_GOOGLE_REVIEW_LINK).trim(),
    companyName: 'Nexus FMS',
  };
};

const runInvoiceReminderJob = async () => {
  console.log('[InvoiceReminderJob] Checking invoiced work orders for automated messages (max 2)...');
  try {
    const cfg = await getInvoiceSettings();
    if (!cfg.enabled) {
      console.log('[InvoiceReminderJob] Automated invoice messages are disabled in settings.');
      return;
    }

    const [invoicedJobs] = await pool.query(
      `SELECT w.id, w.job_number, w.title, w.property_address, w.quote_amount,
              w.invoice_reminder_count, w.last_invoice_reminder_at,
              w.resident_name AS fallback_resident_name, w.contact_phone AS fallback_resident_phone,
              w.contact_email AS fallback_resident_email,
              w.manager_name, w.manager_email, w.original_sender_email,
              r.id AS resident_id, r.full_name AS resident_name, r.phone AS resident_phone, r.email AS resident_email
       FROM work_orders w
       LEFT JOIN residents r ON w.resident_id = r.id
       WHERE w.pipeline_stage IN ('Invoiced', 'Invoice')
         AND COALESCE(w.invoice_reminder_count, 0) < ?`,
      [MAX_INVOICE_REMINDERS]
    );

    let sentCount = 0;
    const now = new Date();

    for (const job of invoicedJobs) {
      const lastSent = job.last_invoice_reminder_at ? new Date(job.last_invoice_reminder_at) : null;
      const hoursSinceLast = lastSent ? (now - lastSent) / (1000 * 60 * 60) : null;

      // Send 1st message immediately when invoiced; send 2nd message after >= INVOICE_REMINDER_INTERVAL_HOURS
      if (lastSent && hoursSinceLast < INVOICE_REMINDER_INTERVAL_HOURS) {
        continue;
      }

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();

        const [lockedRows] = await connection.query(
          `SELECT id, invoice_reminder_count, last_invoice_reminder_at FROM work_orders WHERE id = ? FOR UPDATE`,
          [job.id]
        );
        if (lockedRows.length === 0) {
          await connection.rollback();
          continue;
        }

        const locked = lockedRows[0];
        const lockedCount = Number(locked.invoice_reminder_count || 0);
        const lockedLast = locked.last_invoice_reminder_at ? new Date(locked.last_invoice_reminder_at) : null;
        const lockedHours = lockedLast ? (now - lockedLast) / (1000 * 60 * 60) : null;

        if (lockedCount >= MAX_INVOICE_REMINDERS || (lockedLast && lockedHours < INVOICE_REMINDER_INTERVAL_HOURS)) {
          await connection.rollback();
          continue;
        }

        const nextCount = lockedCount + 1;
        await connection.query(
          `UPDATE work_orders
           SET invoice_reminder_count = ?,
               last_invoice_reminder_at = NOW()
           WHERE id = ?`,
          [nextCount, job.id]
        );
        await connection.commit();

        const recipientName = job.resident_name || job.fallback_resident_name || 'Customer';
        const recipientPhone = job.resident_phone || job.fallback_resident_phone || null;
        const recipientEmail = job.resident_email || job.fallback_resident_email || null;
        const managerEmail = job.manager_email || job.original_sender_email || null;
        const jobRef = job.job_number || `JOB-${job.id}`;

        const reviewSuffix = cfg.googleReviewLink
          ? ` If you have a moment, we would really appreciate your Google review here: ${cfg.googleReviewLink}`
          : '';
        const messageBody = `Hi ${recipientName}, we hope you are completely satisfied with the maintenance work completed for ${jobRef} (${job.title || 'Maintenance'}) by ${cfg.companyName}. Please let us know if you need any further assistance.${reviewSuffix}`;

        if (recipientPhone) {
          await NotificationService.dispatch({
            recipientUserId: null,
            recipientRole: 'TENANT',
            type: 'INVOICE_REMINDER',
            title: `Invoice Follow-up #${nextCount}: ${jobRef}`,
            messageTemplate: messageBody,
            structuredData: {
              jobNumber: jobRef,
              reminderNumber: nextCount,
              maxReminders: MAX_INVOICE_REMINDERS,
              googleReviewLink: cfg.googleReviewLink || null,
            },
            relatedEntityType: 'work_orders',
            relatedEntityId: job.id,
            channels: ['SMS'],
            contactPhone: recipientPhone,
            contactEmail: null,
            skipWebhook: true,
          });
        }

        await dispatchN8NWebhook('INVOICE_REMINDER', {
          workOrderId: job.id,
          jobNumber: jobRef,
          title: job.title,
          propertyAddress: job.property_address,
          quoteAmount: job.quote_amount,
          residentName: recipientName,
          residentPhone,
          residentEmail,
          managerName: job.manager_name,
          managerEmail,
          reminderNumber: nextCount,
          maxReminders: MAX_INVOICE_REMINDERS,
          googleReviewLink: cfg.googleReviewLink || null,
          message: messageBody,
          // Prevent duplicate SMS via N8N when direct Twilio SMS was already dispatched above
          skipSms: Boolean(recipientPhone),
          sendSms: !recipientPhone,
        });

        sentCount++;
        console.log(`[InvoiceReminderJob] Sent invoice message #${nextCount}/${MAX_INVOICE_REMINDERS} for ${jobRef}`);
      } catch (innerErr) {
        try { await connection.rollback(); } catch {}
        console.error(`[InvoiceReminderJob] Error processing job #${job.id}:`, innerErr.message);
      } finally {
        connection.release();
      }
    }

    console.log(`[InvoiceReminderJob] Completed check. Sent ${sentCount} automated invoice message(s).`);
  } catch (err) {
    console.error('[InvoiceReminderJob] Error during execution:', err.message);
  }
};

const initInvoiceReminderScheduler = () => {
  setTimeout(() => {
    runInvoiceReminderJob();
  }, 15000);
  const intervalMs = 60 * 60 * 1000; // Every 1 hour
  setInterval(runInvoiceReminderJob, intervalMs);
  console.log(`[InvoiceReminderJob] Scheduler initialized. Checking every 1 hour (max ${MAX_INVOICE_REMINDERS} messages).`);
};

module.exports = {
  runInvoiceReminderJob,
  initInvoiceReminderScheduler,
};
