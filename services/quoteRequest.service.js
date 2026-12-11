const { pool } = require('../config/db');
const crypto = require('crypto');
const NotificationService = require('./notification.service');
const { isUKMobile, isUKLandline, canReceiveSMS } = require('../utils/phoneNormalizer');
const { collectSmsRecipients } = require('../utils/workOrderExtras');

const triggerAutoPhotoRequest = async (workOrderId) => {
  try {
    // 1. Fetch Work Order and resident info (fallback to work_orders columns if residents table has null or unlinked)
    const [jobRows] = await pool.query(
      `SELECT 
        w.id, w.job_number, w.title, w.resident_name, w.contact_phone, w.contact_phones, w.contact_email, w.property_address,
        w.manager_email, w.manager_name,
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

    // FIX: Sirf residents table ka email use karo (live_resident_email).
    // work_orders.contact_email mein Property Manager ka email bhi ho sakta hai.
    // Photo request KABHI BHI Property Manager ko nahi jaani chahiye - sirf Tenant ko.
    const residentEmail = job.live_resident_email || null;

    // Property Manager ka email alag rakho - future reference ke liye
    const managerEmail = job.manager_email || job.contact_email || null;

    const propertyAddress = job.property_address || '';

    // 2. Generate secure token or fetch existing token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    let finalToken = token;
    const [existingQr] = await pool.query(
      'SELECT secure_token FROM quote_requests WHERE work_order_id = ? ORDER BY id DESC LIMIT 1',
      [workOrderId]
    );

    if (existingQr.length > 0 && existingQr[0].secure_token) {
      finalToken = existingQr[0].secure_token;
    } else {
      try {
        await pool.query(
          `INSERT INTO quote_requests (work_order_id, secure_token, status, expires_at)
           VALUES (?, ?, 'PENDING', ?)
           ON DUPLICATE KEY UPDATE secure_token = secure_token`,
          [workOrderId, token, expiresAt]
        );
      } catch (dbErr) {
        if (dbErr.code !== 'ER_DUP_ENTRY') throw dbErr;
      }
    }

    // 3. Prepare upload link
    const frontendBase = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://nexus-fms.netlify.app').replace(/\/$/, '');
    const uploadLink = `${frontendBase}/quote-request/${finalToken}`;

    // GUARD: Never send photo request SMS if:
    // 1. residentPhone is a UK landline (e.g. 01902... or 0121...)
    // 2. residentPhone cannot receive SMS
    // 3. residentName is equal to the manager's name (e.g. Danielle Wheeler)
    const isLandline = isUKLandline(residentPhone);
    const recipientPhones = collectSmsRecipients(job);
    const isManager = residentName && job.manager_name && residentName.toLowerCase().trim() === job.manager_name.toLowerCase().trim();

    if (recipientPhones.length === 0 || isManager) {
      const skipReason = isLandline
        ? 'UK landline detected (SMS requires mobile number)'
        : isManager
          ? 'Resident matches Property Manager'
          : 'No valid mobile phone number available for SMS';
      console.warn(`[triggerAutoPhotoRequest] ⚠️ SMS photo request suppressed for Work Order #${workOrderId}: residentPhone='${residentPhone}' (${skipReason}).`);
      return {
        success: true,
        token: finalToken,
        uploadLink,
        residentPhone,
        recipientPhones: [],
        residentEmail,
        smsSkipped: true,
        reason: skipReason,
        warning: `Photo upload link generated, but SMS was NOT sent: ${skipReason}.`
      };
    }

    const dispatcher = require('./notification.service');
    
    const messageTemplate = `Hi {{resident_name}},\n\nWe require photos/details to prepare the quote for your maintenance request "${job.title || 'Maintenance Work'}".\n\nPlease use the link below to upload photos:\n{{uploadLink}}\n\nThank you,\nNexus Maintenance Team`;

    for (const targetPhone of recipientPhones) {
      await dispatcher.dispatch({
        recipientUserId: null,
        recipientRole: 'TENANT',
        type: 'QUOTE_PHOTO_REQUEST',
        title: 'Photos Required for Your Maintenance Quote',
        messageTemplate,
        name: residentName,
        residentName: residentName,
        recipientName: residentName,
        structuredData: {
          name: residentName,
          resident_name: residentName,
          residentName: residentName,
          recipientName: residentName,
          title: job.title,
          jobNumber: job.job_number,
          propertyAddress,
          uploadLink,
          actionUrl: uploadLink,
          secure_token: finalToken,
          secureToken: finalToken
        },
        actionUrl: uploadLink,
        relatedEntityType: 'work_orders',
        relatedEntityId: workOrderId,
        // FIX (BUG #1): Pehle channels: ['EMAIL', 'SMS'] tha jo galat tha.
        // Photo request SIRF Tenant ke PHONE NUMBER par SMS ke zariye jaani chahiye.
        // Email channel isliye HATA diya - kyunki contact_email mein Property Manager
        // ka email bhi ho sakta hai, aur unhe 'Photos Required' message NAHI jaana chahiye.
        channels: ['SMS'],
        contactEmail: null,       // Email bilkul nahi bhejna - intentional
        contactPhone: targetPhone,
        propertyAddress
      });
    }

    // CLIENT REQUIREMENT (Oct 27 Update):
    // "When quotes are sent, we need to send a reply to the manager saying:
    //  Thank you for your email, this work order has been acknowledge. We will get a quote sent over as soon as possible. If you have any questions please let me know, Thank you"
    if (managerEmail && typeof managerEmail === 'string' && managerEmail.includes('@')) {
      const notificationService = require('./notification.service');
      const ackMessage = 'Thank you for your email, this work order has been acknowledge. We will get a quote sent over as soon as possible. If you have any questions please let me know, Thank you';
      notificationService.dispatch({
        recipientRole: 'PROPERTY_MANAGER',
        type: 'WORK_ORDER_ACKNOWLEDGED_MANAGER',
        title: `Work Order Acknowledged - #${job.job_number || workOrderId}`,
        messageTemplate: ackMessage,
        contactEmail: managerEmail,
        relatedEntityType: 'work_orders',
        relatedEntityId: workOrderId,
        channels: ['EMAIL'],
        structuredData: {
          jobNumber: job.job_number,
          workOrderId,
          propertyAddress,
          managerEmail,
          message: ackMessage,
        }
      }).catch(err => console.warn('[QuoteRequestService] Failed to dispatch manager ack email:', err.message));
    }

    // Agar manager ko koi notification deni ho toh alag se aur alag event se bhejna
    // jaise 'ADMIN_OFFICE_ALERT' - yahan nahi.
    console.log(`[QuoteRequestService] Photo request SMS dispatched to Tenant phone: ${residentPhone || 'N/A'} (Manager email NOT notified: ${managerEmail || 'N/A'})`,);
    
    console.log(`[QuoteRequestService] Auto photo request generated and dispatched for Job #${workOrderId} to ${residentPhone || 'N/A'}`);

        // Set tenant_contacted_at if not already recorded
    await pool.query(
      'UPDATE work_orders SET tenant_contacted_at = COALESCE(tenant_contacted_at, NOW()) WHERE id = ?',
      [workOrderId]
    ).catch(e => console.warn('[QuoteRequestService] Could not update tenant_contacted_at:', e.message));

    return {
      success: true,
      token: finalToken,
      uploadLink,
      residentPhone,
      residentEmail
    };

  } catch (err) {
    console.error(`[QuoteRequestService] Error triggering auto photo request for Job #${workOrderId}:`, err);
    throw err;
  }
};

module.exports = {
  triggerAutoPhotoRequest
};

