const { pool } = require('../config/db');
const crypto = require('crypto');
const NotificationService = require('./notification.service');
const { isUKMobile, isUKLandline, canReceiveSMS } = require('../utils/phoneNormalizer');
const { collectSmsRecipients } = require('../utils/workOrderExtras');

const triggerAutoBookingRequest = async (workOrderId, force = false) => {
  try {
    // 1. Fetch Work Order and resident info
    const [jobRows] = await pool.query(
      `SELECT 
        w.id, w.job_number, w.title, w.resident_name, w.contact_phone, w.contact_phones, w.contact_email, w.property_address,
        w.manager_email, w.manager_name, w.tenant_contacted_at,
        r.full_name as live_resident_name, r.email as live_resident_email, r.phone as live_resident_phone,
        r.phone as live_contact_phone, r.additional_phones as live_additional_phones 
       FROM work_orders w
       LEFT JOIN residents r ON w.resident_id = r.id
       WHERE w.id = ?`,
      [workOrderId]
    );

    if (jobRows.length === 0) return;
    const job = jobRows[0];

    const residentName = job.live_resident_name || job.resident_name || 'Resident';
    const residentPhone = job.contact_phone || job.live_resident_phone || null;
    
    // FIX: Only use the true resident email, never the fallback contact_email which might be the manager
    const residentEmail = job.live_resident_email || null;
    const managerEmail = job.manager_email || job.contact_email || null;

    const propertyAddress = job.property_address || '';

    // 2. Resolve secure token (preserve existing token so previous links sent to the tenant remain functional)
    const [existingBooking] = await pool.query(
      'SELECT secure_token FROM booking_requests WHERE work_order_id = ?',
      [workOrderId]
    );
    const token = existingBooking.length > 0 && existingBooking[0].secure_token
      ? existingBooking[0].secure_token
      : crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000); // 14 days expiry

    // 3. Create or reset booking request with secure token & clear booked date/slot
    await pool.query(
      `INSERT INTO booking_requests (work_order_id, secure_token, status, expires_at, booked_date, booked_time_slot, booked_at)
       VALUES (?, ?, 'WAITING_FOR_BOOKING', ?, NULL, NULL, NULL)
       ON DUPLICATE KEY UPDATE 
         secure_token = COALESCE(secure_token, VALUES(secure_token)),
         status = 'WAITING_FOR_BOOKING',
         expires_at = VALUES(expires_at),
         booked_date = NULL,
         booked_time_slot = NULL,
         booked_at = NULL,
         reminder_count = 0,
         last_reminder_at = NULL`,
      [workOrderId, token, expiresAt]
    );

    // 4. Send Notification
    const frontendBase = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://nexus-fms.netlify.app').replace(/\/$/, '');
    const bookingLink = `${frontendBase}/public/book-appointment/${token}`;

    // SPAM PREVENTION GUARD:
    // If tenant was already contacted within the last 4 hours (e.g. admin moving calendar slots or editing details),
    // do NOT fire duplicate SMS messages unless force is explicitly requested (e.g. manual 'Resend SMS' button).
    if (job.tenant_contacted_at && !force) {
      const hoursSinceContact = (Date.now() - new Date(job.tenant_contacted_at).getTime()) / (1000 * 60 * 60);
      if (hoursSinceContact < 4) {
        console.log(`[BookingRequestService] 🛑 Anti-Spam: Suppressed duplicate booking SMS for Job #${workOrderId} (contacted ${hoursSinceContact.toFixed(1)}h ago).`);
        return {
          success: true,
          token,
          bookingLink,
          residentPhone,
          residentEmail,
          suppressedDuplicate: true
        };
      }
    }

    // GUARD: Never send booking SMS if:
    // 1. residentPhone is a UK landline (e.g. 01902... or 0121...)
    // 2. residentPhone cannot receive SMS
    // 3. residentName is equal to the manager's name (e.g. Danielle Wheeler)
    const isLandline = isUKLandline(residentPhone);
    const recipientPhones = collectSmsRecipients(job);
    const isManager = residentName && job.manager_name && residentName.toLowerCase().trim() === job.manager_name.toLowerCase().trim();

    if (recipientPhones.length === 0 || isManager) {
      console.warn(`[BookingRequestService] ⚠️ SMS booking request suppressed for Job #${workOrderId}: residentPhone='${residentPhone}' (landline=${isLandline}), residentName='${residentName}' (isManager=${isManager}). Waiting for tenant mobile.`);
      return {
        success: true,
        token,
        bookingLink,
        residentPhone,
        recipientPhones: [],
        residentEmail,
        smsSkipped: true,
        reason: isLandline ? 'Landline detected' : isManager ? 'Matches manager' : 'Cannot receive SMS'
      };
    }

    const dispatcher = require('./notification.service');
    for (const targetPhone of recipientPhones) {
      await dispatcher.dispatch({
        recipientUserId: null,
        recipientRole: 'TENANT',
        type: 'BOOKING_REQUEST',
        title: 'Please Book Your Maintenance Appointment',
        messageTemplate: `Hi {{resident_name}},\n\nPlease book an appointment for your maintenance job using the secure link below:\n{{bookingLink}}\n\nOur team will review your selected appointment.`,
        structuredData: {
          resident_name: residentName,
          residentName,
          title: job.title,
          jobNumber: job.job_number,
          propertyAddress,
          bookingLink,
          actionUrl: bookingLink,
          secure_token: token,
          secureToken: token
        },
        actionUrl: bookingLink,
        relatedEntityType: 'work_orders',
        relatedEntityId: workOrderId,
        channels: ['SMS'],
        contactEmail: null,
        contactPhone: targetPhone,
        propertyAddress
      });
    }

    console.log(`[BookingRequestService] Auto booking request generated for Job #${workOrderId} to ${recipientPhones.join(', ')}`);

        // Set tenant_contacted_at if not already recorded
    await pool.query(
      'UPDATE work_orders SET tenant_contacted_at = COALESCE(tenant_contacted_at, NOW()) WHERE id = ?',
      [workOrderId]
    ).catch(e => console.warn('[BookingRequestService] Could not update tenant_contacted_at:', e.message));

    return {
      success: true,
      token,
      bookingLink,
      residentPhone: recipientPhones[0] || residentPhone,
      recipientPhones,
      residentEmail
    };

  } catch (err) {
    console.error(`[BookingRequestService] Error triggering auto booking request for Job #${workOrderId}:`, err);
    throw err;
  }
};

module.exports = {
  triggerAutoBookingRequest
};

