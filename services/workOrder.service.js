const crypto = require('crypto');
const { pool } = require('../config/db');
const notificationService = require('./notification.service');
const QuoteRequestService = require('./quoteRequest.service');
const BookingRequestService = require('./bookingRequest.service');
const { isUKMobile, isUKLandline, canReceiveSMS } = require('../utils/phoneNormalizer');
const { normalizeStaffId } = require('../utils/staffId');
const {
  normalizeJobTasks,
  tasksToDescription,
  normalizeContactPhones,
  parseJsonArray,
} = require('../utils/workOrderExtras');

const MANAGER_AGENCY_DOMAINS = [
  'jlgroup.uk',
  'martinco.com',
  'sequencehome.co.uk',
  'robertaston.com',
  'burchelledwards.co.uk',
  'apmaintenance.uk',
  'nexusfms.com',
  'allpurposegroup.co.uk',
  'haart.co.uk',
  'truemanestates.co.uk',
  'ngservices.co.uk',
  'propertygroup.com',
  'sterlingfms.com'
];

const isManagerEmail = (candidateEmail, senderEmail = null, mgrEmail = null) => {
  if (!candidateEmail || typeof candidateEmail !== 'string') return false;
  const lower = candidateEmail.toLowerCase().trim();
  if (senderEmail && lower === senderEmail.toLowerCase().trim()) return true;
  if (mgrEmail && lower === mgrEmail.toLowerCase().trim()) return true;
  return MANAGER_AGENCY_DOMAINS.some(d => lower.endsWith('@' + d) || lower.includes('@' + d));
};

const isManagerName = (candidateName, mgrName, mgrEmail) => {
  if (!candidateName || typeof candidateName !== 'string') return false;
  const cleanName = candidateName.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
  if (!cleanName || cleanName === 'resident' || cleanName === 'tenant') return false;

  if (mgrName && typeof mgrName === 'string') {
    const cleanMgr = mgrName.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
    if (cleanName === cleanMgr) return true;
    const mgrWords = cleanMgr.split(/\s+/).filter(w => w.length > 2);
    const nameWords = cleanName.split(/\s+/).filter(w => w.length > 2);
    if (mgrWords.length > 0 && nameWords.length > 0) {
      if (mgrWords.every(w => cleanName.includes(w)) || nameWords.every(w => cleanMgr.includes(w))) {
        return true;
      }
    }
  }

  if (mgrEmail && typeof mgrEmail === 'string') {
    const emailPrefix = mgrEmail.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, ' ');
    const nameWords = cleanName.split(/\s+/).filter(w => w.length > 2);
    if (nameWords.length >= 2 && nameWords.every(w => emailPrefix.includes(w))) {
      return true;
    }
  }

  return false;
};

/**
 * Shared service to create a Work Order / Quote entity.
 * Used by both manual admin API (job.controller.js) and inbound email webhook (webhook.controller.js)
 * to ensure 100% consistent business logic, token generation, resident resolution, and notifications.
 */
const createWorkOrderEntity = async (data, user = null, dbConnection = null) => {
  const db = dbConnection || pool;

  const {
    title,
    resident_id, tenantId,
    resident_name, tenantName,
    contact_phone, phone, contactPhone,
    contact_email, email, contactEmail,
    property_address, address,
    description,
    job_tasks, jobTasks,
    contact_phones, contactPhones,
    duration_hours, durationHours,
    assigned_staff_id, assignedStaffId,
    manager_name, managerName,
    quote_amount, quoteAmount,
    section, pipeline_stage,
    scheduled_date, scheduledDate,
    scheduled_time_slot, scheduledTimeSlot,
    priority,
    assigned_staff_ids, assignedStaffIds,
    external_reference_id, reference_id,
    work_order_reference, workOrderReference, reference,
    original_sender_email,
    actual_manager_email, manager_email,
  } = data;

  let resId = resident_id || tenantId || null;
  let resName = (resident_name || tenantName || '').trim();
  let resPhone = (contact_phone || phone || contactPhone || '').trim();

  // Auto-detect inverted resident_name and contact_phone
  if (/^(\+?\d[\d\s-]{7,15})$/.test(resName) && /[a-zA-Z]{3,}/.test(resPhone) && !/\d{5,}/.test(resPhone)) {
    const temp = resName;
    resName = resPhone;
    resPhone = temp;
  }
  let resAddress = (property_address || address || '').trim();
  let resEmail = (contact_email || email || contactEmail || '').trim() || null;

  const normalizedTasks = normalizeJobTasks(job_tasks !== undefined ? job_tasks : jobTasks);
  const derivedDesc = tasksToDescription(normalizedTasks);
  const jobDesc = (description || '').trim() || derivedDesc || null;
  const jobTasksJson = normalizedTasks.length > 0 ? JSON.stringify(normalizedTasks) : null;

  let normalizedPhones = normalizeContactPhones(
    contact_phones !== undefined ? contact_phones : contactPhones,
    resPhone
  );
  if (normalizedPhones.primaryPhone) {
    resPhone = normalizedPhones.primaryPhone;
  }
  const origSenderEmail = (original_sender_email || '').trim() || null;
  const initialMgrEmail = (actual_manager_email || manager_email || '').trim() || null;

  // Check if description body contains an email matching the sender email or agency manager domain
  let extractedBodyManagerEmail = null;
  if (jobDesc) {
    const emailMatches = jobDesc.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    for (const em of emailMatches) {
      if (isManagerEmail(em, origSenderEmail, initialMgrEmail)) {
        extractedBodyManagerEmail = em.trim();
        break;
      }
    }
  }

  const actualMgrEmail = initialMgrEmail || extractedBodyManagerEmail || origSenderEmail || (user ? user.email : null) || null;

  // Guard: If resEmail belongs to a manager/sender/agency, it MUST NEVER be set as the tenant's email!
  if (resEmail && isManagerEmail(resEmail, origSenderEmail, actualMgrEmail)) {
    resEmail = null;
  }

  // Validation
  const jobTitle = (title || '').trim();
  if (!jobTitle) {
    const err = new Error('Validation Error: Work order title is required.');
    err.status = 400;
    throw err;
  }
  if (!resName) {
    const err = new Error('Validation Error: Resident Name is required.');
    err.status = 400;
    throw err;
  }
  if (!resPhone) {
    const err = new Error('Validation Error: Contact Phone Number is required.');
    err.status = 400;
    throw err;
  }
  if (!resAddress) {
    const err = new Error('Validation Error: Property Address is required.');
    err.status = 400;
    throw err;
  }

  const hours = parseFloat(duration_hours || durationHours || 1.5);
  const stage = pipeline_stage || section || 'Quotes';
  const mgrName = (manager_name || managerName || (user ? user.full_name : null) || 'Office Admin').trim();

  // Guard: Check if extracted resName is actually the Property Manager or Sender
  const isResNameManager = isManagerName(resName, mgrName, actualMgrEmail);
  const isResPhoneLandline = isUKLandline(resPhone);

  if (isResNameManager) {
    console.warn(`[workOrderService] ⚠️ Guard: resident_name '${resName}' matches manager/sender '${mgrName || actualMgrEmail}'. Relabeling to 'Resident (Awaiting Details)' to avoid treating manager as tenant.`);
    resName = 'Resident (Awaiting Details)';
  }

  // 1. If resident_id is passed, fetch real resident details from residents table
  if (resId && !isResNameManager) {
    const cleanResId = String(resId).replace(/^(ten-|res-)/, '');
    const [resRows] = await db.query('SELECT * FROM residents WHERE id = ?', [cleanResId]);
    if (resRows.length > 0) {
      const resObj = resRows[0];
      resId = resObj.id;
      if (!resName || resName === 'Resident (Awaiting Details)') resName = resObj.full_name;
      if (!resPhone) resPhone = resObj.phone;
      const mergedFromResident = [
        ...normalizedPhones.contactPhones,
        ...(resObj.phone ? [{ name: resObj.full_name || '', phone: resObj.phone }] : []),
        ...parseJsonArray(resObj.additional_phones),
      ];
      normalizedPhones = normalizeContactPhones(mergedFromResident, resPhone);
      if (normalizedPhones.primaryPhone) resPhone = normalizedPhones.primaryPhone;
      resAddress = resObj.address;
      if (resObj.email && !isManagerEmail(resObj.email, origSenderEmail, actualMgrEmail)) {
        resEmail = resObj.email;
      }
    }
  }

  // 2. If resident_id is NOT passed, auto-link or create resident record in residents table
  // DO NOT create resident record if resident name matches manager or if phone is a corporate landline
  if (!resId && resName && resPhone && resAddress && !isResNameManager && !isResPhoneLandline) {
    const safeResEmail = isManagerEmail(resEmail, origSenderEmail, actualMgrEmail) ? null : resEmail;
    const [existingRes] = await db.query('SELECT id FROM residents WHERE phone = ? AND full_name = ?', [resPhone, resName]);
    if (existingRes.length > 0) {
      resId = existingRes[0].id;
    } else {
      const [newResResult] = await db.query(
        'INSERT INTO residents (full_name, phone, email, address) VALUES (?, ?, ?, ?)',
        [resName, resPhone, safeResEmail, resAddress]
      );
      resId = newResResult.insertId;
    }
  }

  const quoteVal = quote_amount || quoteAmount ? parseFloat(quote_amount || quoteAmount) : null;
  const schedDate = scheduled_date || scheduledDate || null;
  const schedSlot = scheduled_time_slot || scheduledTimeSlot || null;
  const jobPriority = priority || 'NORMAL';
  const rawStaffIdsArr = assigned_staff_ids || assignedStaffIds || [];
  const staffIdsArr = (Array.isArray(rawStaffIdsArr) ? rawStaffIdsArr : [rawStaffIdsArr])
    .map(normalizeStaffId)
    .filter(v => v !== null);
  const staffIdsJson = staffIdsArr.length > 0 ? JSON.stringify(staffIdsArr) : null;
  const extRefId = (external_reference_id || reference_id || '').trim() || null;
  const creatorUserId = user ? user.id : null;

  // Coordinates near London for default mapping
  const mockLat = 51.5074 + (Math.random() - 0.5) * 0.1;
  const mockLng = -0.1278 + (Math.random() - 0.5) * 0.1;

  // Clean & resolve Staff Profile ID (supports profile_id or user_id)
  let rawStaffId = assigned_staff_id || assignedStaffId || (staffIdsArr.length > 0 ? staffIdsArr[0] : null);
  if (rawStaffId) {
    const cleanId = String(rawStaffId).replace(/^(stf-|usr-)/, '');
    const [spRows] = await db.query(
      'SELECT id FROM staff_profiles WHERE id = ? OR user_id = ?',
      [cleanId, cleanId]
    );
    if (spRows.length > 0) {
      rawStaffId = spRows[0].id;
    } else {
      const [uRows] = await db.query('SELECT id FROM users WHERE id = ? AND role = "MAINTENANCE_STAFF"', [cleanId]);
      if (uRows.length > 0) {
        const [insRes] = await db.query(
          'INSERT INTO staff_profiles (user_id, staff_code, role_title, color_hex) VALUES (?, ?, ?, ?)',
          [uRows[0].id, `STF-${100 + Number(uRows[0].id)}`, 'Maintenance Specialist', '#009bf2']
        );
        rawStaffId = insRes.insertId;
      } else {
        rawStaffId = null;
      }
    }
  }

  // Generate unique job number & cryptographically strong 32-byte secure token
  const randomNumber = Math.floor(1000 + Math.random() * 9000);
  const jobNumber = data.job_number || data.jobNumber || `JOB-2026-${randomNumber}`;
  const secureToken = `tok_${crypto.randomBytes(32).toString('hex')}`;
  const woRef = (work_order_reference || workOrderReference || reference || '').trim() || null;

  const contactPhonesJson = normalizedPhones.contactPhones.length > 0
    ? JSON.stringify(normalizedPhones.contactPhones)
    : null;

  const [result] = await db.query(
    `INSERT INTO work_orders (
      job_number, title, resident_id, resident_name, contact_phone, contact_phones, contact_email,
      property_address, description, job_tasks, duration_hours, pipeline_stage,
      assigned_staff_id, assigned_staff_ids, priority, latitude, longitude,
      manager_name, quote_amount, scheduled_date,
      scheduled_time_slot, secure_token, created_by, manager_email,
      external_reference_id, original_sender_email, work_order_reference
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      jobNumber, jobTitle, resId, resName, resPhone, contactPhonesJson, resEmail,
      resAddress, jobDesc, jobTasksJson, hours, stage,
      rawStaffId, staffIdsJson, jobPriority, mockLat, mockLng,
      mgrName, quoteVal, schedDate,
      schedSlot, secureToken, creatorUserId, actualMgrEmail,
      extRefId, origSenderEmail, woRef
    ]
  );

  const workOrderId = result.insertId;

  // Record initial assignment and/or initial schedule in audit tables (non-blocking)
  if (rawStaffId) {
    await db.query(
      `INSERT INTO job_assignment_logs
        (work_order_id, staff_id, assigned_by, assignment_type, trade_category, match_score, selection_reason)
       VALUES (?, ?, ?, 'MANUAL_ADMIN', NULL, 0, ?)`,
      [
        workOrderId,
        rawStaffId,
        user?.full_name || (extRefId || origSenderEmail ? 'Inbound Email / Webhook' : 'Office Admin'),
        `Initial technician assignment at work order creation`,
      ]
    ).catch(() => {});
  }
  if (schedDate) {
    await db.query(
      `INSERT INTO appointment_history (
        work_order_id, action_type, new_date, new_time, performed_by, performed_by_role, reason, notes
      ) VALUES (?, 'DISPATCH', ?, ?, ?, ?, 'Initial Schedule Set at Creation', ?)`,
      [
        workOrderId,
        schedDate,
        schedSlot || null,
        creatorUserId || null,
        user?.role || (extRefId || origSenderEmail ? 'EXTERNAL' : 'OFFICE_ADMIN'),
        `Initial appointment scheduled by ${user?.full_name || (extRefId || origSenderEmail ? 'Inbound Email / Webhook' : 'Office Admin')}.`,
      ]
    ).catch(() => {});
  }

  // Retrieve new job row
  const [newJobRows] = await db.query(
    `SELECT 
      w.*,
      (SELECT SUM(total_cost) FROM job_material_costs jmc WHERE jmc.work_order_id = w.id) AS total_material_cost,
      r.full_name as live_resident_name,
      r.phone as live_contact_phone,
      r.additional_phones as live_additional_phones,
      r.email as live_contact_email,
      r.address as live_property_address,
      u.full_name as staff_name,
      sp.color_hex as staff_color
     FROM work_orders w
     LEFT JOIN residents r ON w.resident_id = r.id
     LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id
     LEFT JOIN users u ON sp.user_id = u.id
     WHERE w.id = ?`,
    [workOrderId]
  );

  // Notification Triggers
  // NOTE (P0-1): triggerAutoPhotoRequest is intentionally NOT called here.
  // When called from webhook.controller.js (inbound email path), a DB transaction
  // is still open at this point. Triggering the photo-request SMS before conn.commit()
  // would send an external notification for a work order that may later be rolled back.
  // Instead, createWorkOrderEntity returns shouldTriggerPhotoRequest: true and the
  // caller is responsible for calling QuoteRequestService.triggerAutoPhotoRequest()
  // ONLY after a successful conn.commit().
  //
  // When called from job.controller.js (manual admin path), no transaction wrapper
  // is used — pool auto-commits each statement — so the caller must also trigger
  // photo request after the service returns (already handled by createJob delegation).
  // Only auto-trigger photo request SMS if:
  // 1. Stage is 'Quotes'
  // 2. Resident is NOT the property manager
  // 3. Resident phone can receive SMS and is NOT a corporate landline (e.g. 01902... or 0121...)
  const anyMobileCanSMS = normalizedPhones.contactPhones.some(
    (entry) => !isUKLandline(entry.phone) && canReceiveSMS(entry.phone)
  );
  const canSendTenantSMS = !isResNameManager && (anyMobileCanSMS || (!isResPhoneLandline && canReceiveSMS(resPhone)));
  const shouldTriggerPhotoRequest = (stage === 'Quotes') && canSendTenantSMS;
  if (stage === 'Quotes' && !canSendTenantSMS) {
    console.warn(`[workOrderService] ⚠️ Auto photo request SMS suppressed for Job #${jobNumber}: resName='${resName}', resPhone='${resPhone}' (isManager=${isResNameManager}, isLandline=${isResPhoneLandline}). Waiting for admin to add tenant mobile.`);
  }

  if (stage === 'Quotes') {
    const [admins] = await db.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
    for (const admin of admins) {
      await notificationService.createNotification({
        recipientUserId: admin.id,
        type: 'NEW_QUOTE_REQUEST',
        title: 'New repair request received',
        message: `${jobTitle} for ${resName} at ${resAddress}`,
        relatedEntityType: 'work_orders',
        relatedEntityId: workOrderId,
        actionUrl: `/admin/pipeline?stage=Quotes`
      });
    }
  }

  if (stage === 'Jobs Waiting Booking' || stage === 'Jobs') {
    BookingRequestService.triggerAutoBookingRequest(workOrderId);
  }

  if (rawStaffId) {
    const [spUser] = await db.query(
      'SELECT sp.id, sp.user_id, u.full_name, u.phone as staff_phone, u.phone as user_phone, u.email FROM staff_profiles sp JOIN users u ON sp.user_id = u.id WHERE sp.id = ?',
      [rawStaffId]
    );
    if (spUser.length > 0) {
      const staff = spUser[0];
      const frontendBase = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://nexus-fms.netlify.app').replace(/\/$/, '');
      const directJobActionUrl = `${frontendBase}/maintenance/my-tasks?jobId=${workOrderId}`;
      const newAssignMsg = `You have been assigned to Job #${jobNumber}: ${jobTitle} at ${resAddress}. Open task portal: ${directJobActionUrl}`;

      await notificationService.createNotification({
        recipientUserId: staff.user_id,
        recipientRole: 'MAINTENANCE_STAFF',
        type: 'TASK_ASSIGNED',
        title: 'New Task Assigned',
        message: newAssignMsg,
        relatedEntityType: 'work_orders',
        relatedEntityId: workOrderId,
        actionUrl: directJobActionUrl,
        technicianName: staff.full_name,
        technicianPhone: staff.staff_phone || staff.user_phone,
        contactPhone: staff.staff_phone || staff.user_phone,
        contactEmail: staff.email,
        propertyAddress: resAddress,
      }).catch(err => console.error('[workOrderService] Error notifying assigned staff:', err.message));

      // Audit log for manual assignment upon creation
      await db.query(
        `INSERT INTO job_assignment_logs 
          (work_order_id, staff_id, assigned_by, assignment_type, trade_category, match_score, selection_reason)
         VALUES (?, ?, ?, 'MANUAL_ADMIN', NULL, 0, ?)`,
        [
          workOrderId,
          rawStaffId,
          user?.full_name || 'Office Admin',
          `Manually assigned by ${user?.full_name || 'Office Admin'} upon creation`,
        ]
      ).catch((logErr) => console.warn('[workOrderService] Failed to log assignment:', logErr.message));
    }
  }

  // Create Notification for new job to all admins
  try {
    const [adminRows] = await db.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
    for (const admin of adminRows) {
      await notificationService.createNotification({
        recipientUserId: admin.id,
        type: 'NEW_JOB',
        title: 'New Maintenance Job Created',
        message: `Job #${jobNumber} (${jobTitle}) has been created in ${stage}.`,
        relatedEntityType: 'work_orders',
        relatedEntityId: workOrderId,
        actionUrl: '/admin/pipeline'
      }).catch(() => {});
    }
  } catch (notifErr) {
    console.warn('[workOrderService] Failed to notify on job creation:', notifErr.message);
  }

  return {
    workOrderId,
    jobNumber,
    secureToken,
    residentId: resId,
    jobRow: newJobRows[0] || null,
    // P0-1: Caller MUST check this flag and trigger photo request AFTER a successful DB commit.
    // Never trigger inside an open transaction.
    shouldTriggerPhotoRequest,
  };
};

module.exports = {
  createWorkOrderEntity,
};
