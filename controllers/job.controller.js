const crypto = require('crypto');
const { pool } = require('../config/db');
const notificationService = require('../services/notification.service');
const QuoteRequestService = require('../services/quoteRequest.service');
const BookingRequestService = require('../services/bookingRequest.service');
const GoogleReviewTrackingService = require('../services/googleReviewTracking.service');
const { uploadMediaFile } = require('../services/cloudinary.service');
const { dispatchN8NWebhook, getAdminAndOfficeRecipientEmail } = require('../services/webhook.service');
const { createWorkOrderEntity } = require('../services/workOrder.service');
const { buildWorkReference, extractReferenceFromText } = require('../utils/workReference');
const { syncWorkOrderToAsana, deleteAsanaTask } = require('../services/asana.service');
const { isUKLandline, isUKMobile, canReceiveSMS } = require('../utils/phoneNormalizer');
const { normalizeStaffId, isStaffAssignedToJob } = require('../utils/staffId');
const { findStaffOverlappingJobs, parseSlotRange, timeToMinutes } = require('../services/availability.service');
const {
  normalizeJobTasks,
  tasksToDescription,
  normalizeContactPhones,
  parseJsonArray,
  parseStaffNotesHistory,
  appendStaffNoteEntry,
  staffNotesHistoryToPlainText,
} = require('../utils/workOrderExtras');


// Helper to format any date input to strict YYYY-MM-DD
const formatDateToISO = (d) => {
  if (!d) return null;
  if (typeof d === 'string') {
    const match = d.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
  }
  const dateObj = new Date(d);
  if (isNaN(dateObj.getTime())) {
    const match = String(d).match(/(\d{4})-(\d{2})-(\d{2})/);
    return match ? match[0] : null;
  }
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

// Helper to format job title matching client specifications:
// JOB REFERENCE/DOMAIN OF WHO SENT IT-FIRST HALF OF POSTCODE - MAX 4 WORDS OF WHAT JOB ENTITLES
const formatJobTitle = (rawTitle, jobNumber, managerName, address, description, senderEmail, workOrderReference) => {
  if (!rawTitle) rawTitle = '';
  let str = String(rawTitle).trim();

  // Try to find the external reference number (e.g. from DB work_order_reference, or description/title)
  let extRef = (workOrderReference || '').toString().trim();
  if (/^(no|num|number|null|undefined|none)$/i.test(extRef)) {
    extRef = '';
  }

  if (!extRef && description) {
    extRef = extractReferenceFromText(description);
  }
  if (!extRef && str) {
    extRef = extractReferenceFromText(str);
  }

  // If already in client format: REF/domain-POSTCODE - Words
  const clientFormatMatch = str.match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+-[A-Za-z0-9]+)\s*-\s*(.+)$/i);
  if (clientFormatMatch) {
    const existingRef = clientFormatMatch[1];
    const existingMiddle = clientFormatMatch[2];
    const existingWords = clientFormatMatch[3];

    // If existing ref is not an internal auto-number (JOB-2026-...), keep it!
    if (!existingRef.startsWith('JOB-2026-') && !existingRef.startsWith('WO-') && existingRef !== 'WO') {
      return str;
    }
    // If it was an internal auto-number, but we now found a real external reference, upgrade it!
    if (extRef) {
      return `${extRef}/${existingMiddle} - ${existingWords}`;
    }
    return str;
  }

  // If old format [Ref] / [Agent] - [Issue], extract only the issue part
  let issueStr = str;
  if (issueStr.includes(' / ') && issueStr.includes(' - ')) {
    issueStr = issueStr.split(' - ').slice(1).join(' - ').trim();
  }

  // If an external reference exists, format as client reference: REF/domain-POSTCODE - Words
  if (extRef && !extRef.startsWith('JOB-2026-')) {
    return buildWorkReference({
      reference: extRef,
      senderEmail: senderEmail,
      address: address,
      issue: issueStr || description,
      managerName: managerName,
      defaultJobNumber: jobNumber || 'WO',
      description: description,
    });
  }

  // Otherwise, keep the original clean title (e.g. 'Air Conditioning Service')
  return str || description || jobNumber || 'Work Order';
};

// Helper to format raw database row to Frontend job object
const formatJobRow = (r, role) => {
  const assignedStaffIds = r.assigned_staff_ids
    ? (typeof r.assigned_staff_ids === 'string' ? JSON.parse(r.assigned_staff_ids) : r.assigned_staff_ids)
    : (r.assigned_staff_id ? [r.assigned_staff_id] : []);

  // Sanitize resident/tenant vs manager:
  let rawResidentName = (r.live_resident_name || r.resident_name || '').trim();
  const rawManagerName = (r.manager_name || '').trim();
  const rawManagerEmail = (r.manager_email || r.original_sender_email || '').trim();

  // If resident_name matches manager_name or is a known agency/manager name, protect tenant identity
  const isManagerPattern = /(haart|danielle|wheeler|zack|abbas|martin\s*&\s*co|trueman|sterling)/i;
  const isManagerResident = (
    (rawManagerName && rawResidentName.toLowerCase() === rawManagerName.toLowerCase()) ||
    (rawManagerEmail && rawResidentName && isManagerPattern.test(rawResidentName) && isManagerPattern.test(rawManagerEmail))
  );

  let finalResidentName = isManagerResident ? 'Resident (Awaiting Details)' : rawResidentName;
  if (!finalResidentName) {
    finalResidentName = 'Resident (Awaiting Details)';
  }

  // Address reconstruction if only town (e.g., "Oldbury" when title has "28 Yew Croft")
  let rawAddress = (r.live_property_address || r.property_address || '').trim();
  if (rawAddress && !/\d+/.test(rawAddress) && r.title && /\d+\s+[A-Za-z]+/.test(r.title)) {
    const streetMatch = r.title.match(/\d+[\s\w]+?(?=\s*-\s*|\s*\/|\s*,|$)/);
    if (streetMatch && !rawAddress.toLowerCase().includes(streetMatch[0].toLowerCase())) {
      rawAddress = `${streetMatch[0].trim()}, ${rawAddress}`;
    }
  }

  const rawPhone = (r.live_contact_phone || r.contact_phone || '').trim();
  const mergedPhones = normalizeContactPhones(
    [
      ...parseJsonArray(r.contact_phones),
      ...(r.contact_phone ? [r.contact_phone] : []),
      ...parseJsonArray(r.live_additional_phones),
    ],
    rawPhone
  );
  const contactPhonesList = mergedPhones.contactPhones;
  const anyPhoneCanSMS = contactPhonesList.some((p) => !isUKLandline(p.phone) && canReceiveSMS(p.phone));
  const phoneIsLandline = contactPhonesList.length > 0 ? !anyPhoneCanSMS && isUKLandline(rawPhone) : isUKLandline(rawPhone);
  const phoneCanSMS = anyPhoneCanSMS || canReceiveSMS(rawPhone);
  const jobTasksList = normalizeJobTasks(r.job_tasks);

  const maskedStage =
    role === 'MAINTENANCE_STAFF' && ['Invoiced', 'Invoice'].includes(r.pipeline_stage)
      ? 'Completed Jobs'
      : r.pipeline_stage;

  const job = {
    id: r.id,
    jobNumber: r.job_number,
    workOrderReference: r.work_order_reference || null,
    section: maskedStage, // Maps to 5 Kanban stages (Invoiced masked to Completed Jobs for Technicians)
    title: r.title || r.job_number || 'Work Order',
    tenantId: r.resident_id || null,
    tenantName: finalResidentName,
    contactPhone: mergedPhones.primaryPhone || rawPhone,
    contactPhones: contactPhonesList,
    isLandline: phoneIsLandline,
    canReceiveSMS: phoneCanSMS,
    contactEmail: r.live_contact_email || r.contact_email || '',
    address: rawAddress,
    description: r.description || tasksToDescription(jobTasksList) || '',
    jobTasks: jobTasksList,
    durationHours: parseFloat(r.duration_hours || 1.5),
    assignedStaffId: r.assigned_staff_id || null,
    assignedStaffIds: assignedStaffIds,
    assignedStaffNames: r.assigned_staff_names ? (typeof r.assigned_staff_names === 'string' ? JSON.parse(r.assigned_staff_names) : r.assigned_staff_names) : (r.staff_name ? [r.staff_name] : []),
    priority: r.priority || 'NORMAL',
    latitude: r.latitude || null,
    longitude: r.longitude || null,
    assignedStaffCode: r.staff_code || (r.assigned_staff_id ? `STF-${100 + r.assigned_staff_id}` : null),
    assignedStaffName: r.staff_name || null,
    assignedStaffColor: r.staff_color || '#009bf2',
    managerName: r.manager_name || null,
    managerEmail: r.manager_email || r.original_sender_email || null,
    managerApprovalStatus: r.manager_approval_status || 'PENDING',
    managerApprovalNotes: r.manager_approval_notes || null,
    quoteAmount: r.quote_amount ? parseFloat(r.quote_amount) : null,
    scheduledDate: formatDateToISO(r.scheduled_date || r.booked_date || r.appointment_date),
    scheduledTimeSlot: r.scheduled_time_slot || r.booked_time_slot || r.time_slot || null,
    bookedDate: formatDateToISO(r.booked_date),
    bookedTimeSlot: r.booked_time_slot || null,
    bookedAt: r.booked_at || null,
    secureToken: r.secure_token,
    createdAt: formatDateToISO(r.created_at),
    createdAtRaw: r.created_at || null,
    updatedAt: formatDateToISO(r.updated_at),
    updatedAtRaw: r.updated_at || null,
    bookingStatus: r.booking_status || null,

    // Cancellation Properties
    cancellationType: r.cancellation_type || null,
    cancellationReason: r.cancellation_reason || null,
    cancelledBy: r.cancelled_by || null,
    cancellerName: r.canceller_name || null,
    cancelledAt: r.cancelled_at || null,
    previousAppointmentDate: formatDateToISO(r.previous_appointment_date),
    previousAppointmentTime: r.previous_appointment_time || null,
    tenantContactedAt: r.tenant_contacted_at || null,
    pmNoReplyEscalatedAt: r.pm_no_reply_escalated_at || null,
    managerAckEmailSentAt: r.manager_ack_email_sent_at || null,
    staffNotesHistory: parseStaffNotesHistory(r.staff_notes),
    staffNotes: staffNotesHistoryToPlainText(parseStaffNotesHistory(r.staff_notes)),
    partOrderStatus: r.part_order_status || null,
    partOrderItem: r.part_order_item || '',
  };

  // Financials
  const quoteAmount = r.quote_amount ? parseFloat(r.quote_amount) : 0;
  const totalMaterialCost = r.total_material_cost ? parseFloat(r.total_material_cost) : 0;

  job.quoteAmount = quoteAmount;
  job.totalMaterialCost = totalMaterialCost;
  job.revenue = quoteAmount;
  job.totalJobCost = totalMaterialCost;
  job.profit = job.revenue - job.totalJobCost;
  job.profitMargin = job.revenue > 0 ? ((job.profit / job.revenue) * 100).toFixed(2) + '%' : '0%';

  if (role === 'OFFICE_TEAM') {
    delete job.quoteAmount;
    delete job.totalMaterialCost;
    delete job.revenue;
    delete job.totalJobCost;
    delete job.profit;
    delete job.profitMargin;
  }

  if (role === 'MAINTENANCE_STAFF') {
    delete job.quoteAmount;
    // They CAN see totalMaterialCost (as they entered it), but not revenue/profit
    delete job.revenue;
    delete job.totalJobCost;
    delete job.profit;
    delete job.profitMargin;
  }

  return job;
};

// @desc    Get all work orders / jobs (supports section, search, and staff filters)
// @route   GET /api/v1/jobs
// @access  Private (JWT Required)
const getJobs = async (req, res, next) => {
  try {
    const { section, search, staffId, sortBy, sortOrder, includeMedia } = req.query;
    const shouldIncludeFullMedia = String(includeMedia || '').toLowerCase() === 'true';

    let sql = `
      SELECT 
        w.*,
        COALESCE(w.scheduled_date, b.booked_date) as scheduled_date,
        COALESCE(w.scheduled_time_slot, b.booked_time_slot) as scheduled_time_slot,
        b.booked_date,
        b.booked_time_slot,
        b.booked_at,
        COALESCE(jmc.total_material_cost, 0) AS total_material_cost,
        ${shouldIncludeFullMedia ? '' : `
        COALESCE(scm_agg.cnt, 0) AS agg_completion_photos_count,
        COALESCE(cmu_agg.cnt, 0) AS agg_customer_photos_count,
        sjc_agg.latest_completed_at AS agg_latest_completed_at,
        `}
        r.full_name as live_resident_name,
        r.phone as live_contact_phone,
        r.additional_phones as live_additional_phones,
        r.email as live_contact_email,
        r.address as live_property_address,
        u.full_name as staff_name,
        sp.color_hex as staff_color,
        b.status as booking_status,
        u_cancel.full_name as canceller_name
      FROM work_orders w
      LEFT JOIN (
        SELECT work_order_id, SUM(total_cost) AS total_material_cost
        FROM job_material_costs
        GROUP BY work_order_id
      ) jmc ON jmc.work_order_id = w.id
      ${shouldIncludeFullMedia ? '' : `
      LEFT JOIN (
        SELECT work_order_id, COUNT(*) AS cnt
        FROM staff_completion_media
        GROUP BY work_order_id
      ) scm_agg ON scm_agg.work_order_id = w.id
      LEFT JOIN (
        SELECT work_order_id, COUNT(*) AS cnt
        FROM customer_media_uploads
        GROUP BY work_order_id
      ) cmu_agg ON cmu_agg.work_order_id = w.id
      LEFT JOIN (
        SELECT work_order_id, MAX(COALESCE(completed_at, created_at)) AS latest_completed_at
        FROM staff_job_completions
        GROUP BY work_order_id
      ) sjc_agg ON sjc_agg.work_order_id = w.id
      `}
      LEFT JOIN residents r ON w.resident_id = r.id
      LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id
      LEFT JOIN users u ON sp.user_id = u.id
      LEFT JOIN booking_requests b ON w.id = b.work_order_id
      LEFT JOIN users u_cancel ON w.cancelled_by = u_cancel.id
      WHERE 1=1
    `;

    const queryParams = [];

    if (section && section.trim() !== '') {
      const trimmedSection = section.trim();
      if (trimmedSection === 'Invoiced' || trimmedSection === 'Invoice') {
        sql += " AND w.pipeline_stage IN ('Invoiced', 'Invoice')";
      } else {
        sql += ' AND w.pipeline_stage = ?';
        queryParams.push(trimmedSection);
      }
    }

    // Role-based data isolation
    if (req.user && req.user.role === 'MAINTENANCE_STAFF') {
      if (req.user.staffProfileId) {
        sql += ' AND (w.assigned_staff_id = ? OR (w.assigned_staff_ids IS NOT NULL AND JSON_CONTAINS(w.assigned_staff_ids, CAST(? AS CHAR), "$")))';
        queryParams.push(req.user.staffProfileId, req.user.staffProfileId);
      } else {
        // If they have no profile yet, they shouldn't see any jobs
        sql += ' AND w.assigned_staff_id = -1';
      }
    } else if (req.user && req.user.role === 'OFFICE_TEAM') {
      // Office Team does not have Invoice visibility
      sql += " AND (w.pipeline_stage IS NULL OR w.pipeline_stage NOT IN ('Invoiced', 'Invoice'))";
    }
    if (req.user && req.user.role !== 'MAINTENANCE_STAFF' && staffId && staffId.trim() !== '' && staffId !== 'ALL') {
      const cleanStaffId = parseInt(staffId.replace(/^(stf-|usr-)/, ''), 10);
      sql += ' AND (w.assigned_staff_id = ? OR (w.assigned_staff_ids IS NOT NULL AND JSON_CONTAINS(w.assigned_staff_ids, CAST(? AS CHAR), "$")))';
      queryParams.push(cleanStaffId, cleanStaffId);
    }

    if (search && search.trim() !== '') {
      const term = `%${search.trim()}%`;
      sql += ' AND (w.title LIKE ? OR w.resident_name LIKE ? OR r.full_name LIKE ? OR w.contact_phone LIKE ? OR w.contact_phones LIKE ? OR w.property_address LIKE ? OR w.job_number LIKE ?)';
      queryParams.push(term, term, term, term, term, term, term);
    }

    // Validated server-side sorting (whitelisted fields only; NULLs always last; deterministic ID tie-breaker)
    const cleanSortBy = String(sortBy || '').trim().toLowerCase();
    const cleanDir = String(sortOrder || '').trim().toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    if (cleanSortBy === 'booking_date') {
      sql += ` ORDER BY (b.booked_date IS NULL) ASC, b.booked_date ${cleanDir}, (b.booked_time_slot IS NULL) ASC, b.booked_time_slot ${cleanDir}, w.id ${cleanDir}`;
    } else if (cleanSortBy === 'created_at') {
      sql += ` ORDER BY (w.created_at IS NULL) ASC, w.created_at ${cleanDir}, w.id ${cleanDir}`;
    } else {
      sql += ' ORDER BY w.created_at DESC, w.id DESC';
    }

    const [rows] = await pool.query(sql, queryParams);

    const jobIds = rows.map(r => r.id);
    let mediaByJob = {};
    let reportsByJob = {};
    let customerMediaByJob = {};

    if (shouldIncludeFullMedia && jobIds.length > 0) {
      try {
        const [[mediaRows], [reportRows], [customerMediaRows]] = await Promise.all([
          pool.query(
            `SELECT m.id, m.completion_id, m.work_order_id, m.file_name, m.file_path, m.file_size_bytes, m.mime_type, m.media_type, m.created_at,
                    c.staff_id, u.full_name as staff_name
             FROM staff_completion_media m
             LEFT JOIN staff_job_completions c ON m.completion_id = c.id
             LEFT JOIN staff_profiles sp ON c.staff_id = sp.id
             LEFT JOIN users u ON sp.user_id = u.id
             WHERE m.work_order_id IN (?)
             ORDER BY m.created_at DESC, m.id DESC`,
            [jobIds]
          ),
          pool.query(
            `SELECT c.id, c.work_order_id, c.staff_id, c.work_report_summary, c.materials_used, c.completion_status, c.completed_at, c.created_at,
                    u.full_name as staff_name, sp.staff_code
             FROM staff_job_completions c
             LEFT JOIN staff_profiles sp ON c.staff_id = sp.id
             LEFT JOIN users u ON sp.user_id = u.id
             WHERE c.work_order_id IN (?)
             ORDER BY c.completed_at DESC, c.id DESC`,
            [jobIds]
          ),
          pool.query(
            'SELECT id, work_order_id, quote_request_id, file_name, file_path, file_size_bytes, media_type, created_at FROM customer_media_uploads WHERE work_order_id IN (?)',
            [jobIds]
          ).catch(err => {
            console.warn('[job.controller] Error fetching customer media:', err.message);
            return [[]];
          })
        ]);
        mediaRows.forEach(m => {
          if (!mediaByJob[m.work_order_id]) mediaByJob[m.work_order_id] = [];
          mediaByJob[m.work_order_id].push({
            id: m.id,
            completionId: m.completion_id || null,
            staffId: m.staff_id || null,
            staffName: m.staff_name || null,
            fileName: m.file_name,
            filePath: m.file_path,
            fileSize: m.file_size_bytes,
            mimeType: m.mime_type,
            mediaType: m.media_type,
            uploadedAt: m.created_at,
          });
        });

        reportRows.forEach(r => {
          if (!reportsByJob[r.work_order_id]) reportsByJob[r.work_order_id] = [];
          const jobMedia = mediaByJob[r.work_order_id] || [];
          reportsByJob[r.work_order_id].push({
            id: r.id,
            completionId: r.id,
            staffId: r.staff_id || null,
            staffName: r.staff_name || 'Technician',
            staffCode: r.staff_code || null,
            workReportSummary: r.work_report_summary,
            materialsUsed: r.materials_used,
            completionStatus: r.completion_status,
            completedAt: r.completed_at || r.created_at,
            photos: jobMedia.filter(p => Number(p.completionId) === Number(r.id)),
          });
        });

        customerMediaRows.forEach(cm => {
          if (!customerMediaByJob[cm.work_order_id]) customerMediaByJob[cm.work_order_id] = [];
          customerMediaByJob[cm.work_order_id].push({
            id: cm.id,
            quoteRequestId: cm.quote_request_id,
            fileName: cm.file_name,
            filePath: cm.file_path,
            fileSize: cm.file_size_bytes,
            mediaType: cm.media_type,
            uploadedAt: cm.created_at,
          });
        });
      } catch (err) {
        console.warn('[job.controller] Error fetching media/reports:', err.message);
      }
    }

    const jobs = rows.map(r => {
      const formatted = formatJobRow(r, req.user ? req.user.role : null);
      if (shouldIncludeFullMedia) {
        const jobReports = reportsByJob[r.id] || [];
        formatted.completionPhotos = mediaByJob[r.id] || [];
        formatted.completionPhotosCount = (mediaByJob[r.id] || []).length;
        formatted.completionReport = jobReports[0] || null;
        formatted.completionReports = jobReports;
        formatted.customerPhotos = customerMediaByJob[r.id] || [];
        formatted.customerPhotosCount = (customerMediaByJob[r.id] || []).length;
      } else {
        formatted.completionPhotos = [];
        formatted.completionPhotosCount = Number(r.agg_completion_photos_count || 0);
        formatted.completionReport = r.agg_latest_completed_at
          ? { completedAt: r.agg_latest_completed_at, completionStatus: 'COMPLETED' }
          : null;
        formatted.completionReports = [];
        formatted.customerPhotos = [];
        formatted.customerPhotosCount = Number(r.agg_customer_photos_count || 0);
      }
      return formatted;
    });

    res.status(200).json({
      success: true,
      count: jobs.length,
      data: jobs,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Get single work order by ID
// @route   GET /api/v1/jobs/:id
// @access  Private (JWT Required)
const getJobById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const [rows] = await pool.query(
      `SELECT 
        w.*,
        COALESCE(w.scheduled_date, b.booked_date) as scheduled_date,
        COALESCE(w.scheduled_time_slot, b.booked_time_slot) as scheduled_time_slot,
        b.booked_date,
        b.booked_time_slot,
        (SELECT SUM(total_cost) FROM job_material_costs jmc WHERE jmc.work_order_id = w.id) AS total_material_cost,
        r.full_name as live_resident_name,
        r.phone as live_contact_phone,
        r.additional_phones as live_additional_phones,
        r.email as live_contact_email,
        r.address as live_property_address,
        u.full_name as staff_name,
        sp.color_hex as staff_color,
        b.status as booking_status,
        u_cancel.full_name as canceller_name
      FROM work_orders w
      LEFT JOIN residents r ON w.resident_id = r.id
      LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id
      LEFT JOIN users u ON sp.user_id = u.id
      LEFT JOIN booking_requests b ON w.id = b.work_order_id
      LEFT JOIN users u_cancel ON w.cancelled_by = u_cancel.id
      WHERE w.id = ? OR w.job_number = ? OR w.secure_token = ?`,
      [id, id, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Work order not found with identifier '${id}'`,
      });
    }

    if (req.user && req.user.role === 'OFFICE_TEAM' && ['Invoiced', 'Invoice'].includes(rows[0].pipeline_stage)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden. Office Team does not have permission to view invoiced work orders.',
      });
    }

    let completionPhotos = [];
    let completionReport = null;
    let completionReports = [];
    let customerPhotos = [];
    let cancellationPhotos = [];
    try {
      const [[mediaRows], [reportRows], [customerMediaRows], [cancelMediaRows]] = await Promise.all([
        pool.query(
          `SELECT m.id, m.completion_id, m.work_order_id, m.file_name, m.file_path, m.file_size_bytes, m.mime_type, m.media_type, m.created_at,
                  c.staff_id, u.full_name as staff_name
           FROM staff_completion_media m
           LEFT JOIN staff_job_completions c ON m.completion_id = c.id
           LEFT JOIN staff_profiles sp ON c.staff_id = sp.id
           LEFT JOIN users u ON sp.user_id = u.id
           WHERE m.work_order_id = ?
           ORDER BY m.created_at DESC, m.id DESC`,
          [rows[0].id]
        ),
        pool.query(
          `SELECT c.id, c.work_order_id, c.staff_id, c.work_report_summary, c.materials_used, c.completion_status, c.completed_at, c.created_at,
                  u.full_name as staff_name, sp.staff_code
           FROM staff_job_completions c
           LEFT JOIN staff_profiles sp ON c.staff_id = sp.id
           LEFT JOIN users u ON sp.user_id = u.id
           WHERE c.work_order_id = ?
           ORDER BY c.completed_at DESC, c.id DESC`,
          [rows[0].id]
        ),
        pool.query(
          'SELECT id, work_order_id, quote_request_id, file_name, file_path, file_size_bytes, media_type, created_at FROM customer_media_uploads WHERE work_order_id = ?',
          [rows[0].id]
        ).catch(err => {
          console.warn('[job.controller] Error fetching customer media for single job:', err.message);
          return [[]];
        }),
        pool.query(
          `SELECT cm.id, cm.appointment_history_id, cm.file_name, cm.file_path, cm.mime_type, cm.created_at,
                  u.full_name as uploaded_by_name
           FROM cancellation_media_uploads cm
           LEFT JOIN users u ON cm.uploaded_by = u.id
           WHERE cm.work_order_id = ?
           ORDER BY cm.created_at DESC, cm.id DESC`,
          [rows[0].id]
        ).catch(() => [[]])
      ]);

      completionPhotos = mediaRows.map(m => ({
        id: m.id,
        completionId: m.completion_id || null,
        staffId: m.staff_id || null,
        staffName: m.staff_name || null,
        fileName: m.file_name,
        filePath: m.file_path,
        fileSize: m.file_size_bytes,
        mimeType: m.mime_type,
        mediaType: m.media_type,
        uploadedAt: m.created_at,
      }));

      customerPhotos = customerMediaRows.map(cm => ({
        id: cm.id,
        quoteRequestId: cm.quote_request_id,
        fileName: cm.file_name,
        filePath: cm.file_path,
        fileSize: cm.file_size_bytes,
        mediaType: cm.media_type,
        uploadedAt: cm.created_at,
      }));

      cancellationPhotos = cancelMediaRows.map(cm => ({
        id: cm.id,
        appointmentHistoryId: cm.appointment_history_id,
        fileName: cm.file_name,
        filePath: cm.file_path,
        mimeType: cm.mime_type,
        uploadedByName: cm.uploaded_by_name || null,
        uploadedAt: cm.created_at,
      }));

      completionReports = reportRows.map(rep => ({
        id: rep.id,
        completionId: rep.id,
        staffId: rep.staff_id || null,
        staffName: rep.staff_name || 'Technician',
        staffCode: rep.staff_code || null,
        workReportSummary: rep.work_report_summary,
        materialsUsed: rep.materials_used,
        completionStatus: rep.completion_status,
        completedAt: rep.completed_at || rep.created_at,
        photos: completionPhotos.filter(p => Number(p.completionId) === Number(rep.id)),
      }));
      completionReport = completionReports[0] || null;
    } catch (e) {
      console.warn('[job.controller] Error fetching completion media for single job:', e.message);
    }

    // Proof of Every Message / Audit Trail (Nov 05 Client Specification):
    // Queries all SMS and Email messages dispatched for this work order to prove tenant contact to agencies.
    // Uses LEFT JOIN + OR condition to capture both:
    //   (a) records linked via notifications table (IN_APP + SMS/Email combo)
    //   (b) records linked directly via work_order_id (SMS-only actions like booking requests)
    let communicationLogs = [];
    try {
      const [commRows] = await pool.query(
        `SELECT 
          nd.id,
          nd.channel,
          nd.recipient,
          nd.status,
          nd.sent_at,
          nd.created_at,
          nd.error_message,
          nd.provider,
          nd.provider_message_id,
          COALESCE(n.title, nd.channel) AS title,
          COALESCE(n.message, '') AS message,
          COALESCE(n.notification_type, 'SMS_DISPATCH') AS notification_type
         FROM notification_delivery nd
         LEFT JOIN notifications n ON nd.notification_id = n.id
         WHERE 
           (n.related_entity_type = 'work_orders' AND n.related_entity_id = ?)
           OR (nd.work_order_id = ? AND nd.notification_id IS NULL)
         ORDER BY nd.created_at DESC`,
        [rows[0].id, rows[0].id]
      );
      communicationLogs = commRows.map(c => ({
        id: c.id,
        channel: c.channel,
        recipient: c.recipient,
        status: c.status,
        sentAt: c.sent_at || c.created_at,
        title: c.title,
        message: c.message,
        type: c.notification_type,
        provider: c.provider || null,
        provider_message_id: c.provider_message_id || null,
        error: c.error_message || null,
      }));
    } catch (cErr) {
      console.warn('[job.controller] Error fetching communication logs:', cErr.message);
    }

    const formatted = formatJobRow(rows[0], req.user ? req.user.role : null);
    formatted.completionPhotos = completionPhotos;
    formatted.completionPhotosCount = completionPhotos.length;
    formatted.completionReport = completionReport;
    formatted.completionReports = completionReports;
    formatted.customerPhotos = customerPhotos;
    formatted.customerPhotosCount = customerPhotos.length;
    formatted.cancellationPhotos = cancellationPhotos;
    formatted.communicationLogs = communicationLogs;
    formatted.communicationLogsCount = communicationLogs.length;

    if (req.user && ['OFFICE_ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      const reviewInfo = await GoogleReviewTrackingService.getWorkOrderReviewTracking(rows[0].id).catch(() => null);
      if (reviewInfo && reviewInfo.available) {
        formatted.reviewTracking = reviewInfo.tracking;
      }
    }

    res.status(200).json({
      success: true,
      data: formatted,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Create new work order (Contact Search / Auto-fill or Manual Resident Entry)
// @route   POST /api/v1/jobs
// @access  Private (Office Admin & Staff)
const createJob = async (req, res, next) => {
  try {
    const creationResult = await createWorkOrderEntity(req.body, req.user);

    // P0-1: Photo request triggered AFTER the service returns.
    // createWorkOrderEntity uses pool (auto-commit per statement), so the work order
    // is already persisted at this point — safe to send the SMS/email now.
    if (creationResult.shouldTriggerPhotoRequest) {
      QuoteRequestService.triggerAutoPhotoRequest(creationResult.workOrderId).catch(err => {
        console.error('[createJob] Error triggering auto photo request:', err.message);
      });
    }

    if (['Invoiced', 'Invoice'].includes(creationResult.jobRow?.pipeline_stage)) {
      await GoogleReviewTrackingService.handleWorkOrderInvoiced(creationResult.workOrderId, {
        actorUserId: req.user?.id || null,
        actorRole: req.user?.role || 'OFFICE_ADMIN',
        triggerSource: 'JOB_CREATED_INVOICED',
      }).catch((err) => {
        console.error('[createJob] Error triggering Google Review SMS:', err.message);
      });
    }

    // Real-Time Asana Sync: Mirror new work order in Asana Quotes column
    syncWorkOrderToAsana(creationResult.workOrderId).catch(err => {
      console.warn('[createJob] Asana sync error:', err.message);
    });

    res.status(201).json({
      success: true,
      message: 'Work order created successfully.',
      data: formatJobRow(creationResult.jobRow, req.user ? req.user.role : null),
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Update work order pipeline stage (Drag & Drop Kanban movement)
// @route   PUT /api/v1/jobs/:id/stage
// @access  Private (Office Admin & Staff)
const moveJobStage = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { section, pipeline_stage } = req.body;
    const newStage = pipeline_stage || section;

    const allowedStages = [
      'Quotes',
      'Ready to Quote',
      'READY_TO_QUOTE',
      'Completed Quotes',
      'Jobs',
      'Completed Jobs',
      'Jobs Waiting Booking',
      'Jobs Awaiting Booking',
      'Waiting Job Booking',
      'Invoiced',
      'Invoice'
    ];
    if (!newStage || !allowedStages.includes(newStage)) {
      return res.status(400).json({
        success: false,
        message: `Invalid stage. Must be one of: ${allowedStages.join(', ')}`,
      });
    }

    let normalizedStage = newStage === 'Invoice' ? 'Invoiced' : newStage;
    if (normalizedStage === 'Ready to Quote') {
      normalizedStage = 'READY_TO_QUOTE';
    }
    if (normalizedStage === 'Jobs Awaiting Booking' || normalizedStage === 'Waiting Job Booking') {
      normalizedStage = 'Jobs Waiting Booking';
    }

    if (req.user && req.user.role === 'OFFICE_TEAM' && normalizedStage === 'Invoiced') {
      return res.status(403).json({
        success: false,
        message: 'Forbidden. Office Team is not permitted to move work orders to Invoiced.',
      });
    }

    const [existing] = await pool.query('SELECT id, assigned_staff_id, assigned_staff_ids, pipeline_stage FROM work_orders WHERE id = ?', [id]);
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Work order not found with ID ${id}`,
      });
    }

    // Maintenance Staff Ownership Check: Staff can ONLY move jobs assigned to them
    if (req.user.role === 'MAINTENANCE_STAFF') {
      const [userStaffProfile] = await pool.query('SELECT id FROM staff_profiles WHERE user_id = ?', [req.user.id]);
      const currentStaffProfileId = userStaffProfile.length > 0 ? userStaffProfile[0].id : null;

      if (!currentStaffProfileId || !isStaffAssignedToJob(currentStaffProfileId, existing[0].assigned_staff_id, existing[0].assigned_staff_ids)) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden. Maintenance Staff can only move work orders assigned to them.',
        });
      }
    }



    try {
      await pool.query('UPDATE work_orders SET pipeline_stage = ? WHERE id = ?', [normalizedStage, id]);
    } catch (dbErr) {
      if (dbErr.message && (dbErr.message.includes('Data truncated') || dbErr.code === 'WARN_DATA_TRUNCATED' || dbErr.errno === 1265)) {
        console.warn('[moveJobStage] Data truncation on pipeline_stage. Altering column to VARCHAR(100)...');
        await pool.query("ALTER TABLE work_orders MODIFY COLUMN pipeline_stage VARCHAR(100) NOT NULL DEFAULT 'Quotes'");
        await pool.query('UPDATE work_orders SET pipeline_stage = ? WHERE id = ?', [normalizedStage, id]);
      } else {
        throw dbErr;
      }
    }

    if (normalizedStage !== existing[0].pipeline_stage) {
      await pool.query(
        `INSERT INTO appointment_history (
          work_order_id, action_type, reason, performed_by, performed_by_role, notes
        ) VALUES (?, 'STAGE_CHANGE', ?, ?, ?, ?)`,
        [
          id,
          `Stage moved: ${existing[0].pipeline_stage} -> ${normalizedStage}`,
          req.user?.id || null,
          req.user?.role || 'OFFICE_ADMIN',
          JSON.stringify({
            fromStage: existing[0].pipeline_stage,
            toStage: normalizedStage,
            actorName: req.user?.full_name || 'Admin',
          }),
        ]
      ).catch((err) => console.warn('[moveJobStage] appointment_history log skipped:', err.message));
    }

    if (normalizedStage === 'Quotes' && existing[0].pipeline_stage !== 'Quotes') {
      await QuoteRequestService.triggerAutoPhotoRequest(id).catch(err => {
        console.error('[moveJobStage] Error triggering auto photo request:', err.message);
      });
    }

    // Completed Quotes: Quote prepared & sent to Property Manager. Waiting for manager approval.
    // NOTE: Resident does NOT receive a booking link here!
    if (normalizedStage === 'Completed Quotes' && existing[0].pipeline_stage !== 'Completed Quotes') {
      console.log(`[moveJobStage] Work order #${id} moved to Completed Quotes. Waiting for manager approval (no booking link sent).`);
    }

    // Jobs Waiting Booking: Clear scheduled date & slot from calendar, cancel old active booking request, and trigger fresh SMS rebook link to tenant!
    if (normalizedStage === 'Jobs Waiting Booking' || normalizedStage === 'Jobs Awaiting Booking' || normalizedStage === 'Waiting Job Booking') {
      // 1. Clear appointment date and time from calendar
      await pool.query(
        `UPDATE work_orders SET 
          previous_appointment_date = IFNULL(scheduled_date, previous_appointment_date),
          previous_appointment_time = IFNULL(scheduled_time_slot, previous_appointment_time),
          scheduled_date = NULL,
          scheduled_time_slot = NULL
         WHERE id = ?`,
        [id]
      );

      // 2. Cancel old active booking requests so a fresh one is always created
      await pool.query(
        `UPDATE booking_requests SET 
          status = 'WAITING_FOR_BOOKING',
          booked_date = NULL,
          booked_time_slot = NULL,
          booked_at = NULL,
          reminder_count = 0,
          last_reminder_at = NULL
         WHERE work_order_id = ?`,
        [id]
      );

      // 3. Trigger fresh booking request SMS to tenant
      await BookingRequestService.triggerAutoBookingRequest(id).catch(err => {
        console.error('[moveJobStage] Error triggering auto booking request on Jobs Waiting Booking:', err.message);
      });

      // Notify Property Manager that quote was approved and booking link sent to tenant
      try {
        const [woFull] = await pool.query(
          `SELECT w.id, w.job_number, w.title, w.property_address, w.resident_name, w.manager_name, w.manager_email, w.original_sender_email, w.assigned_staff_id,
                  u.full_name as staff_name
           FROM work_orders w
           LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id
           LEFT JOIN users u ON sp.user_id = u.id
           WHERE w.id = ?`,
          [id]
        );
        if (woFull.length > 0) {
          const wo = woFull[0];
          const targetMgrEmail = wo.manager_email || wo.original_sender_email;
          const assignedTech = wo.staff_name || 'Allocated Technician';
          if (targetMgrEmail) {
            const approvalMsg = `Dear ${wo.manager_name || 'Property Manager'},\n\nThank you for approving the quotation for work order #${wo.job_number || id} (${wo.title}) at ${wo.property_address}.\n\nTechnician: ${assignedTech}\nThe resident (${wo.resident_name || 'Tenant'}) has been sent the calendar booking link via SMS. We will notify you once the appointment time slot is confirmed.\n\nBest regards,\nNexus FMS Team`;
            dispatchN8NWebhook('ADMIN_OFFICE_ALERT', {
              alertType: 'QUOTE_APPROVED_CONFIRMATION',
              recipientEmail: targetMgrEmail,
              to: targetMgrEmail,
              email: targetMgrEmail,
              workOrderId: id,
              jobNumber: wo.job_number,
              jobTitle: wo.title,
              propertyAddress: wo.property_address,
              residentName: wo.resident_name,
              managerName: wo.manager_name,
              managerEmail: targetMgrEmail,
              technicianName: assignedTech,
              subject: `[Nexus FMS] Quote Approved & Booking Link Sent - Job #${wo.job_number || id}`,
              headline: 'Quote Approved - Booking Link Sent to Tenant',
              message: approvalMsg,
            }).catch(e => console.warn('[moveJobStage] Manager approval confirmation email error:', e.message));
          }
        }
      } catch (emErr) {
        console.warn('[moveJobStage] Error sending manager approval confirmation email:', emErr.message);
      }
    }

    if (normalizedStage === 'Jobs' && existing[0].pipeline_stage !== 'Jobs') {
      const [existingBooking] = await pool.query(
        'SELECT id, status FROM booking_requests WHERE work_order_id = ?',
        [id]
      );
      if (existingBooking.length === 0) {
        await BookingRequestService.triggerAutoBookingRequest(id).catch(err => {
          console.error('[moveJobStage] Error triggering auto booking request:', err.message);
        });
      }
    }

    const [updatedRows] = await pool.query(
      `SELECT 
        w.*,
        (SELECT SUM(total_cost) FROM job_material_costs jmc WHERE jmc.work_order_id = w.id) AS total_material_cost,
        r.full_name as live_resident_name,
        r.phone as live_contact_phone,
        r.additional_phones as live_additional_phones,
        r.email as live_contact_email,
        r.address as live_property_address,
        u.full_name as staff_name,
        sp.color_hex as staff_color,
        sp.staff_code
       FROM work_orders w
       LEFT JOIN residents r ON w.resident_id = r.id
       LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id
       LEFT JOIN users u ON sp.user_id = u.id
       WHERE w.id = ?`,
      [id]
    );

    // Create Notification for Pipeline Update (Internal in-app notification only; never send external SMS/Email to tenant)
    try {
      const [adminRows] = await pool.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
      for (const admin of adminRows) {
        await notificationService.createNotification({
          recipientUserId: admin.id,
          recipientRole: 'OFFICE_ADMIN',
          type: 'PIPELINE_UPDATE',
          title: 'Pipeline Stage Updated',
          message: `Work Order #${id} moved to "${newStage}".`,
          relatedEntityType: 'work_orders',
          relatedEntityId: parseInt(id, 10),
          actionUrl: '/admin/pipeline',
          channels: ['IN_APP'],
          skipWebhook: true
        });
      }
    } catch (notifErr) {
      console.error('[Notification] Failed to notify on pipeline update:', notifErr);
    }

    // If stage moved to Completed Jobs, notify Tenant and Staff as well as N8N
    if (normalizedStage === 'Completed Jobs' && existing[0].pipeline_stage !== 'Completed Jobs') {
      try {
        const row = updatedRows[0];
        const tName = row?.live_resident_name || row?.resident_name || 'Resident';
        const tPhone = row?.live_contact_phone || row?.contact_phone || null;
        const tEmail = row?.live_contact_email || row?.contact_email || null;
        const pAddress = row?.live_property_address || row?.property_address || '';
        const jNum = row?.job_number || id;
        const techStaffName = row?.staff_name || 'Technician';
        const frontendBase = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://nexus-fms.netlify.app').replace(/\/$/, '');
        const completionReportUrl = `${frontendBase}/jobs/${id}/report`;

        // Per client requirement: "when jobs have been moved to completed, do not send the tenant a message. tenants should only see when jobs are booked in, nothing else."
        // Tenant completion notification and webhook dispatch are disabled.

        // Asynchronously dispatch ADMIN_OFFICE_ALERT to n8n for Admin and Office Team email notifications
        getAdminAndOfficeRecipientEmail(pool)
          .then((recipientEmail) => {
            return dispatchN8NWebhook('ADMIN_OFFICE_ALERT', {
              alertType: 'JOB_COMPLETED',
              recipientEmail,
              workOrderId: parseInt(id, 10),
              jobNumber: jNum,
              jobTitle: row?.title,
              propertyAddress: pAddress,
              technicianName: techStaffName,
              residentName: tName,
              residentPhone: tPhone,
              actionUrl: completionReportUrl,
              subject: `[Nexus FMS] Job Completed: #${jNum || id} by ${techStaffName}`,
              headline: 'Work Order Completed by Technician',
              message: `Technician ${techStaffName} has completed work order #${jNum || id} ("${row?.title}") at ${pAddress}.`,
            });
          })
          .catch((err) => {
            console.warn('[N8N_WEBHOOK] Failed to dispatch JOB_COMPLETED admin alert:', err.message);
          });
      } catch (e) {
        console.warn('[moveJobStage] Error dispatching completed job events:', e.message);
      }
    }

    if (normalizedStage === 'Invoiced' && !['Invoiced', 'Invoice'].includes(existing[0].pipeline_stage)) {
      await GoogleReviewTrackingService.handleWorkOrderInvoiced(parseInt(id, 10), {
        actorUserId: req.user?.id || null,
        actorRole: req.user?.role || 'OFFICE_ADMIN',
        triggerSource: 'STAGE_MOVE',
      }).catch((err) => {
        console.error('[moveJobStage] Error triggering Google Review SMS:', err.message);
      });
    }

    // Real-Time Asana Sync: Mirror stage movement in Asana
    syncWorkOrderToAsana(id).catch(err => {
      console.warn('[moveJobStage] Asana sync error:', err.message);
    });

    res.status(200).json({
      success: true,
      message: `Work order moved to stage '${newStage}'.`,
      data: formatJobRow(updatedRows[0], req.user ? req.user.role : null),
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Update work order status, quote amount, or assigned staff
// @route   PUT /api/v1/jobs/:id/status
// @access  Private (Office Admin & Staff)
const updateJobStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      pipeline_stage, section,
      assigned_staff_id, assignedStaffId,
      assigned_staff_ids, assignedStaffIds,
      quote_amount, quoteAmount,
      scheduled_date, scheduledDate,
      scheduled_time_slot, scheduledTimeSlot,
      title, description, duration_hours, durationHours,
      property_address, address, priority,
      resident_id, residentId, resident_name, tenantName,
      contact_phone, contactPhone, contact_email, contactEmail,
      manager_approval_status, managerApprovalStatus,
      manager_approval_notes, managerApprovalNotes,
      staff_notes, staffNotes,
      append_staff_note, appendStaffNote,
      part_order_status, partOrderStatus,
      part_order_item, partOrderItem,
    } = req.body;

    const [existing] = await pool.query(
      'SELECT id, job_number, title, description, property_address, pipeline_stage, assigned_staff_id, assigned_staff_ids, scheduled_date, scheduled_time_slot, resident_name, contact_phone, contact_email, priority, staff_notes FROM work_orders WHERE id = ?',
      [id]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Work order not found with ID ${id}`,
      });
    }

    // Helper to strictly clean staff IDs from 'stf-95' or 'usr-95' into pure integer 95
    const cleanStaffIdInt = (val) => {
      if (val === null || val === undefined) return null;
      if (typeof val === 'number') return isNaN(val) ? null : Math.floor(val);
      const str = String(val).replace(/^(stf-|usr-)/i, '').trim();
      const parsed = parseInt(str, 10);
      return isNaN(parsed) ? null : parsed;
    };

    let staffIdsArr = assigned_staff_ids !== undefined ? assigned_staff_ids : assignedStaffIds;
    let cleanStaffIdsArr = undefined;
    let staffIdsJson = undefined;

    if (staffIdsArr !== undefined) {
      if (Array.isArray(staffIdsArr)) {
        cleanStaffIdsArr = staffIdsArr.map(cleanStaffIdInt).filter(v => v !== null);
      } else if (typeof staffIdsArr === 'string') {
        try {
          const parsed = JSON.parse(staffIdsArr);
          if (Array.isArray(parsed)) {
            cleanStaffIdsArr = parsed.map(cleanStaffIdInt).filter(v => v !== null);
          }
        } catch (e) {
          const single = cleanStaffIdInt(staffIdsArr);
          if (single !== null) cleanStaffIdsArr = [single];
        }
      }
      if (cleanStaffIdsArr !== undefined) {
        staffIdsJson = cleanStaffIdsArr.length > 0 ? JSON.stringify(cleanStaffIdsArr) : null;
      }
    }

    let rawStaffId = assigned_staff_id !== undefined ? assigned_staff_id : assignedStaffId;
    if (rawStaffId !== undefined) {
      rawStaffId = cleanStaffIdInt(rawStaffId);
    }

    // Sync rawStaffId with first element in cleanStaffIdsArr if rawStaffId is not passed
    if (rawStaffId === undefined && cleanStaffIdsArr !== undefined) {
      rawStaffId = cleanStaffIdsArr.length > 0 ? cleanStaffIdsArr[0] : null;
    }

    // Also sync assigned_staff_ids when caller updates single assigned_staff_id without passing assigned_staff_ids
    if (rawStaffId !== undefined && cleanStaffIdsArr === undefined && !req.body.requires_multiple_contractors && !req.body.requiresMultipleContractors) {
      staffIdsJson = rawStaffId ? JSON.stringify([rawStaffId]) : null;
    }

    // Strict Role-Based Field Filtering
    // Only OFFICE_ADMIN can update quote amount
    let quoteVal = quote_amount || quoteAmount;
    if (req.user && req.user.role === 'MAINTENANCE_STAFF') {
      quoteVal = undefined; // Strip it out for OFFICE_TEAM and MAINTENANCE_STAFF
    }

    // Maintenance Staff Ownership Check: Staff can ONLY update jobs assigned to them
    if (req.user.role === 'MAINTENANCE_STAFF') {
      const [userStaffProfile] = await pool.query('SELECT id FROM staff_profiles WHERE user_id = ?', [req.user.id]);
      const currentStaffProfileId = userStaffProfile.length > 0 ? userStaffProfile[0].id : null;

      // Check both primary assigned_staff_id and the multi-select assigned_staff_ids JSON array
      const isOwner = isStaffAssignedToJob(currentStaffProfileId, existing[0].assigned_staff_id, existing[0].assigned_staff_ids);

      if (!currentStaffProfileId || !isOwner) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden. Maintenance Staff can only update work orders assigned to them.',
        });
      }

      // Staff cannot reassign jobs to another technician
      if (rawStaffId && rawStaffId != currentStaffProfileId) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden. Maintenance Staff cannot reassign work orders to another technician.',
        });
      }
    }

    const rawNewStage = pipeline_stage || section;
    let newStage = rawNewStage;
    if (rawNewStage === 'Ready to Quote') newStage = 'READY_TO_QUOTE';
    if (rawNewStage === 'Invoice') newStage = 'Invoiced';
    const schedDate = scheduled_date !== undefined ? scheduled_date : scheduledDate;
    const schedSlot = scheduled_time_slot !== undefined ? scheduled_time_slot : scheduledTimeSlot;

    // Role Guard: Maintenance Staff cannot reschedule work orders (only Admin & Office Team can reschedule)
    if (req.user && req.user.role === 'MAINTENANCE_STAFF' && (schedDate !== undefined || schedSlot !== undefined)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden. Maintenance Staff cannot reschedule work orders.',
      });
    }

    // Role Guard: Office Team cannot move work orders to Invoiced (matches moveJobStage)
    if (req.user && req.user.role === 'OFFICE_TEAM' && newStage === 'Invoiced') {
      return res.status(403).json({
        success: false,
        message: 'Forbidden. Office Team is not permitted to move work orders to Invoiced.',
      });
    }

    const updates = [];
    const values = [];

    if (newStage !== undefined) {
      updates.push('pipeline_stage = ?');
      values.push(newStage);
    }
    if (rawStaffId !== undefined) {
      updates.push('assigned_staff_id = ?');
      values.push(rawStaffId);
    }
    if (staffIdsJson !== undefined) {
      updates.push('assigned_staff_ids = ?');
      values.push(staffIdsJson);
    }
    const reqMultipleVal = req.body.requires_multiple_contractors !== undefined ? req.body.requires_multiple_contractors : req.body.requiresMultipleContractors;
    if (reqMultipleVal !== undefined) {
      updates.push('requires_multiple_contractors = ?');
      values.push(reqMultipleVal ? 1 : 0);
    }
    if (quoteVal !== undefined) {
      updates.push('quote_amount = ?');
      values.push(quoteVal);
    }
    if (schedDate !== undefined) {
      updates.push('scheduled_date = ?');
      values.push(schedDate);
    }
    if (schedSlot !== undefined) {
      updates.push('scheduled_time_slot = ?');
      values.push(schedSlot);
    }
    if (title !== undefined) {
      updates.push('title = ?');
      values.push(title);
    }
    if (description !== undefined) {
      updates.push('description = ?');
      values.push(description);
    }
    const durVal = duration_hours !== undefined ? duration_hours : durationHours;
    if (durVal !== undefined) {
      updates.push('duration_hours = ?');
      values.push(parseFloat(durVal) || 1.5);
    }
    const addrVal = property_address !== undefined ? property_address : address;
    if (addrVal !== undefined) {
      updates.push('property_address = ?');
      values.push(addrVal);
    }
    if (priority !== undefined) {
      updates.push('priority = ?');
      values.push(priority);
    }
    const appendNoteRaw = append_staff_note !== undefined ? append_staff_note : appendStaffNote;
    const appendNoteText = typeof appendNoteRaw === 'string' ? appendNoteRaw.trim() : '';
    const staffNotesVal = staff_notes !== undefined ? staff_notes : staffNotes;

    if (appendNoteText) {
      let authorName = req.user?.full_name || req.user?.name || '';
      if (!authorName && req.user?.id) {
        const [uRows] = await pool.query('SELECT full_name, email FROM users WHERE id = ? LIMIT 1', [req.user.id]).catch(() => [[]]);
        authorName = uRows[0]?.full_name || uRows[0]?.email || 'Staff';
      }
      const { serialized } = appendStaffNoteEntry(existing[0].staff_notes, appendNoteText, {
        id: req.user?.id || null,
        full_name: authorName || 'Staff',
        role: req.user?.role || null,
      });
      updates.push('staff_notes = ?');
      values.push(serialized);
    } else if (staffNotesVal !== undefined) {
      // Backward-compatible non-destructive guard: never overwrite existing append-only history
      const cleanIncoming = typeof staffNotesVal === 'string' ? staffNotesVal.trim() : '';
      const existingHistory = parseStaffNotesHistory(existing[0].staff_notes);
      const existingPlain = staffNotesHistoryToPlainText(existingHistory);
      if (cleanIncoming && cleanIncoming !== existingPlain) {
        let authorName = req.user?.full_name || req.user?.name || '';
        if (!authorName && req.user?.id) {
          const [uRows] = await pool.query('SELECT full_name, email FROM users WHERE id = ? LIMIT 1', [req.user.id]).catch(() => [[]]);
          authorName = uRows[0]?.full_name || uRows[0]?.email || 'Staff';
        }
        const { serialized } = appendStaffNoteEntry(existing[0].staff_notes, cleanIncoming, {
          id: req.user?.id || null,
          full_name: authorName || 'Staff',
          role: req.user?.role || null,
        });
        updates.push('staff_notes = ?');
        values.push(serialized);
      }
    }
    const partStatusVal = part_order_status !== undefined ? part_order_status : partOrderStatus;
    if (partStatusVal !== undefined) {
      updates.push('part_order_status = ?');
      values.push(partStatusVal || null);
    }
    const partItemVal = part_order_item !== undefined ? part_order_item : partOrderItem;
    if (partItemVal !== undefined) {
      updates.push('part_order_item = ?');
      values.push(partItemVal || null);
    }
    const resIdVal = resident_id !== undefined ? resident_id : residentId;
    if (resIdVal !== undefined) {
      updates.push('resident_id = ?');
      values.push(resIdVal);
    }
    const resNameVal = resident_name !== undefined ? resident_name : tenantName;
    if (resNameVal !== undefined) {
      updates.push('resident_name = ?');
      values.push(resNameVal);
    }
    const phoneVal = contact_phone !== undefined ? contact_phone : contactPhone;
    const rawContactPhones = req.body.contact_phones !== undefined ? req.body.contact_phones : req.body.contactPhones;
    if (rawContactPhones !== undefined) {
      const normalizedPhones = normalizeContactPhones(rawContactPhones, phoneVal || '');
      updates.push('contact_phones = ?');
      values.push(normalizedPhones.contactPhones.length > 0 ? JSON.stringify(normalizedPhones.contactPhones) : null);
      if (normalizedPhones.primaryPhone || phoneVal !== undefined) {
        updates.push('contact_phone = ?');
        values.push(normalizedPhones.primaryPhone || phoneVal || '');
      }
    } else if (phoneVal !== undefined) {
      updates.push('contact_phone = ?');
      values.push(phoneVal);
    }

    const rawJobTasks = req.body.job_tasks !== undefined ? req.body.job_tasks : req.body.jobTasks;
    if (rawJobTasks !== undefined) {
      const normalizedTasks = normalizeJobTasks(rawJobTasks);
      updates.push('job_tasks = ?');
      values.push(normalizedTasks.length > 0 ? JSON.stringify(normalizedTasks) : null);
      if (description === undefined) {
        const derivedDesc = tasksToDescription(normalizedTasks);
        if (derivedDesc) {
          updates.push('description = ?');
          values.push(derivedDesc);
        }
      }
    }
    const emailVal = contact_email !== undefined ? contact_email : contactEmail;
    if (emailVal !== undefined) {
      updates.push('contact_email = ?');
      values.push(emailVal);
    }
    const approvalStatusVal = manager_approval_status !== undefined ? manager_approval_status : managerApprovalStatus;
    if (approvalStatusVal !== undefined) {
      updates.push('manager_approval_status = ?');
      values.push(approvalStatusVal);
    }
    const approvalNotesVal = manager_approval_notes !== undefined ? manager_approval_notes : managerApprovalNotes;
    if (approvalNotesVal !== undefined) {
      updates.push('manager_approval_notes = ?');
      values.push(approvalNotesVal);
    }

    // Admin/Office Calendar Overlap Warning: when a drag-drop (or manual edit) sets BOTH a
    // date and a time slot for a technician, warn before silently double-booking them. The
    // frontend shows a confirm popup and resends the same request with force_override:true
    // to proceed anyway — so this never blocks a deliberate overlap, only an accidental one.
    const forceOverride = req.body.force_override === true || req.body.forceOverride === true;
    if (schedDate !== undefined && schedSlot !== undefined && schedDate && schedSlot && !forceOverride) {
      const staffIdsForCheck = [...new Set([
        ...(rawStaffId !== undefined ? [rawStaffId] : (existing[0].assigned_staff_id ? [existing[0].assigned_staff_id] : [])),
        ...(cleanStaffIdsArr !== undefined ? cleanStaffIdsArr : []),
      ])].filter(v => v !== null && v !== undefined).sort((a, b) => a - b);

      if (staffIdsForCheck.length > 0) {
        const slotRange = parseSlotRange(schedSlot) || (() => {
          const startMin = timeToMinutes(schedSlot);
          const durMins = Math.round((parseFloat(durVal || existing[0].duration_hours || 1.5)) * 60);
          return { start: startMin, end: startMin + durMins };
        })();

        const lockConn = await pool.getConnection();
        const acquiredLocks = [];
        try {
          for (const sId of staffIdsForCheck) {
            const key = `booking_${sId}_${schedDate}`.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 64);
            const [[lockRow]] = await lockConn.query('SELECT GET_LOCK(?, 10) as acquired', [key]);
            if (lockRow?.acquired !== 1) {
              return res.status(409).json({
                success: false,
                message: 'Technician schedule is currently being updated. Please retry in a moment.',
              });
            }
            acquiredLocks.push(key);
          }

          await lockConn.beginTransaction();
          const conflictRows = await findStaffOverlappingJobs(
            staffIdsForCheck,
            schedDate,
            slotRange.start,
            slotRange.end,
            { excludeJobId: id, connection: lockConn, forUpdate: true, includeStaffName: true }
          );

          if (conflictRows.length > 0) {
            await lockConn.rollback();
            return res.status(409).json({
              success: false,
              overlapWarning: true,
              message: `Technician already booked at this time (Job #${conflictRows[0].job_number || conflictRows[0].id}: "${conflictRows[0].title}"). Do you still want to overlap?`,
              conflictingJobs: conflictRows.map(r => ({ id: r.id, jobNumber: r.job_number, title: r.title, staffName: r.staff_name })),
            });
          }

          if (updates.length > 0) {
            const updateSql = `UPDATE work_orders SET ${updates.join(', ')} WHERE id = ?`;
            const updateValues = [...values, id];
            try {
              await lockConn.query(updateSql, updateValues);
            } catch (dbErr) {
              if (dbErr.message && (dbErr.message.includes('Data truncated') || dbErr.code === 'WARN_DATA_TRUNCATED' || dbErr.errno === 1265)) {
                await lockConn.query("ALTER TABLE work_orders MODIFY COLUMN pipeline_stage VARCHAR(100) NOT NULL DEFAULT 'Quotes'");
                await lockConn.query(updateSql, updateValues);
              } else {
                throw dbErr;
              }
            }
          }
          await lockConn.commit();
        } catch (lockErr) {
          await lockConn.rollback().catch(() => { });
          throw lockErr;
        } finally {
          for (const key of acquiredLocks) {
            await lockConn.query('SELECT RELEASE_LOCK(?)', [key]).catch(() => { });
          }
          lockConn.release();
        }
      } else if (updates.length > 0) {
        const updateSql = `UPDATE work_orders SET ${updates.join(', ')} WHERE id = ?`;
        await pool.query(updateSql, [...values, id]);
      }
    } else if (updates.length > 0) {
      let updateSql = `UPDATE work_orders SET ${updates.join(', ')} WHERE id = ?`;
      values.push(id);
      try {
        await pool.query(updateSql, values);
      } catch (dbErr) {
        if (dbErr.message && (dbErr.message.includes('Data truncated') || dbErr.code === 'WARN_DATA_TRUNCATED' || dbErr.errno === 1265)) {
          console.warn('[updateJobStatus] Data truncation on pipeline_stage. Altering column to VARCHAR(100)...');
          await pool.query("ALTER TABLE work_orders MODIFY COLUMN pipeline_stage VARCHAR(100) NOT NULL DEFAULT 'Quotes'");
          await pool.query(updateSql, values);
        } else {
          throw dbErr;
        }
      }
    }

    // Notification Triggers
    const existingJob = existing[0];
    const prevStaffId = existingJob.assigned_staff_id;
    const prevSchedDate = existingJob.scheduled_date ? String(existingJob.scheduled_date).substring(0, 10) : null;
    const prevSchedSlot = existingJob.scheduled_time_slot;

    let targetStaffId = rawStaffId !== undefined ? (rawStaffId === null ? null : parseInt(rawStaffId, 10)) : prevStaffId;

    const frontendBase = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://nexus-fms.netlify.app').replace(/\/$/, '');
    const jobNum = existingJob.job_number || `JOB-${id}`;
    const directJobActionUrl = `${frontendBase}/maintenance/my-tasks?jobId=${id}`;
    const targetSchedDate = schedDate !== undefined ? (schedDate === null ? null : String(schedDate).substring(0, 10)) : prevSchedDate;
    const targetSchedSlot = schedSlot !== undefined ? (schedSlot === null ? null : schedSlot) : prevSchedSlot;

    if (rawStaffId !== undefined && targetStaffId !== prevStaffId) {
      // 0. Notify Property Manager that a technician has been assigned (non-blocking)
      if (targetStaffId !== null && targetStaffId !== undefined) {
        (async () => {
          try {
            const [mgrRows] = await pool.query(
              `SELECT w.job_number, w.title, w.property_address, w.resident_name, w.manager_name, w.manager_email, w.original_sender_email,
                      u.full_name AS tech_name
               FROM work_orders w
               LEFT JOIN staff_profiles sp ON sp.id = ?
               LEFT JOIN users u ON sp.user_id = u.id
               WHERE w.id = ?`,
              [targetStaffId, id]
            );
            const m = mgrRows[0];
            const mgrEmail = m && (m.manager_email || m.original_sender_email);
            if (!mgrEmail) return;
            const techName = m.tech_name || 'our technician';
            const techMsg = `Dear ${m.manager_name || 'Property Manager'},\n\nA technician has been assigned to work order #${m.job_number || id} (${m.title}).\n\nProperty: ${m.property_address || '-'}\nTenant: ${m.resident_name || '-'}\nAssigned Technician: ${techName}\n\nThe tenant will book an appointment slot with this technician. We will confirm the date and time once booked.\n\nBest regards,\nNexus FMS Team`;
            await dispatchN8NWebhook('ADMIN_OFFICE_ALERT', {
              alertType: 'TECHNICIAN_ASSIGNED_MANAGER',
              recipientEmail: mgrEmail,
              to: mgrEmail,
              email: mgrEmail,
              workOrderId: id,
              jobNumber: m.job_number,
              jobTitle: m.title,
              propertyAddress: m.property_address,
              residentName: m.resident_name,
              managerName: m.manager_name,
              managerEmail: mgrEmail,
              technicianName: techName,
              subject: `[Nexus FMS] Technician Assigned - Job #${m.job_number || id}`,
              headline: `Technician Assigned: ${techName}`,
              message: techMsg,
            });
            console.log(`[updateJobStatus] Technician-assigned email sent to manager ${mgrEmail}`);
          } catch (e) {
            console.warn('[updateJobStatus] Manager technician-assigned email error:', e.message);
          }
        })();
      }
      // 1. Notify previous technician that job was reassigned away from them
      if (prevStaffId !== null && prevStaffId !== undefined) {
        const [spUser] = await pool.query(
          'SELECT sp.id, sp.user_id, u.full_name, u.phone, u.email FROM staff_profiles sp JOIN users u ON sp.user_id = u.id WHERE sp.id = ?',
          [prevStaffId]
        );
        if (spUser.length > 0) {
          const prevStaff = spUser[0];
          const reassignedMsg = `Work order #${jobNum} (${existingJob.title}) at ${existingJob.property_address || 'Property'} has been reassigned to another technician. You are relieved from this task.`;

          await notificationService.createNotification({
            recipientUserId: prevStaff.user_id,
            recipientRole: 'MAINTENANCE_STAFF',
            type: 'TASK_REASSIGNED',
            title: 'Task Reassigned to Another Staff',
            message: reassignedMsg,
            relatedEntityType: 'work_orders',
            relatedEntityId: id,
            actionUrl: `${frontendBase}/maintenance/my-tasks`,
            contactPhone: prevStaff.phone,
            contactEmail: prevStaff.email,
            technicianName: prevStaff.full_name,
            technicianPhone: prevStaff.phone,
            propertyAddress: existingJob.property_address,
            channels: ['IN_APP', 'EMAIL'],
          });

          const reassignedPayload = {
            event: 'TASK_REASSIGNED',
            type: 'TASK_REASSIGNED',
            entityId: id,
            workOrderId: id,
            jobNumber: jobNum,
            title: existingJob.title,
            propertyAddress: existingJob.property_address,
            scheduledDate: targetSchedDate || existingJob.scheduled_date,
            scheduledTimeSlot: targetSchedSlot || existingJob.scheduled_time_slot,
            previousTechnician: {
              id: prevStaff.id,
              name: prevStaff.full_name,
              phone: prevStaff.phone,
              email: prevStaff.email,
            },
            technicianName: prevStaff.full_name,
            technicianPhone: prevStaff.phone,
            technicianEmail: prevStaff.email,
            contactPhone: prevStaff.phone,
            contactEmail: prevStaff.email,
            message: reassignedMsg,
            reassignedBy: req.user?.full_name || 'Office Admin',
            skipSms: true,
            sendSms: false,
            actionUrl: `${frontendBase}/maintenance/my-tasks`,
          };

          dispatchN8NWebhook('TASK_REASSIGNED', reassignedPayload).catch(err => {
            console.warn('[N8N_DISPATCH_WARN] Failed to dispatch TASK_REASSIGNED webhook:', err.message);
          });
        }
      }

      // 2. Notify newly assigned technician with direct job link
      if (targetStaffId !== null && targetStaffId !== undefined) {
        const [spUser] = await pool.query(
          'SELECT sp.id, sp.user_id, u.full_name, u.phone as staff_phone, u.phone as user_phone, u.email FROM staff_profiles sp JOIN users u ON sp.user_id = u.id WHERE sp.id = ?',
          [targetStaffId]
        );
        if (spUser.length > 0) {
          const staff = spUser[0];
          const effectiveDate = targetSchedDate || existingJob.scheduled_date;
          const effectiveSlot = targetSchedSlot || existingJob.scheduled_time_slot;
          const newAssignMsg = `You have been assigned to Job #${jobNum}: ${existingJob.title} at ${existingJob.property_address || ''} scheduled for ${effectiveDate || 'TBD'} (${effectiveSlot || 'TBD'}). View task: ${directJobActionUrl}`;

          await notificationService.createNotification({
            recipientUserId: staff.user_id,
            recipientRole: 'MAINTENANCE_STAFF',
            type: 'TASK_ASSIGNED',
            title: 'New Task Assigned',
            message: newAssignMsg,
            relatedEntityType: 'work_orders',
            relatedEntityId: id,
            actionUrl: directJobActionUrl,
            contactPhone: staff.staff_phone || staff.user_phone,
            contactEmail: staff.email,
            technicianName: staff.full_name,
            technicianPhone: staff.staff_phone || staff.user_phone,
            propertyAddress: existingJob.property_address,
            channels: ['IN_APP', 'EMAIL'],
            skipWebhook: true,
          });

          const assignedPayload = {
            event: 'TASK_ASSIGNED',
            type: 'TASK_ASSIGNED',
            entityId: id,
            workOrderId: id,
            jobNumber: jobNum,
            title: existingJob.title,
            message: newAssignMsg,
            scheduledDate: effectiveDate,
            scheduled_date: effectiveDate,
            date: effectiveDate,
            scheduledTime: effectiveSlot,
            scheduled_time: effectiveSlot,
            scheduledTimeSlot: effectiveSlot,
            scheduled_time_slot: effectiveSlot,
            time: effectiveSlot,
            timeSlot: effectiveSlot,
            priority: existingJob.priority || 'NORMAL',
            propertyAddress: existingJob.property_address,
            residentName: existingJob.resident_name || resNameVal || 'Resident',
            residentPhone: existingJob.contact_phone || phoneVal,
            residentEmail: existingJob.contact_email || emailVal,
            residentNotes: existingJob.description || '',
            technicianName: staff.full_name,
            technicianEmail: staff.email,
            technicianPhone: staff.staff_phone || staff.user_phone,
            technician: {
              id: staff.id,
              name: staff.full_name,
              email: staff.email,
              phone: staff.staff_phone || staff.user_phone,
            },
            contactPhone: staff.staff_phone || staff.user_phone,
            contactEmail: staff.email,
            assignmentType: (prevStaffId !== null && prevStaffId !== undefined) ? 'REASSIGNMENT' : 'MANUAL_ADMIN',
            skipSms: true,
            sendSms: false,
            actionUrl: directJobActionUrl,
          };

          dispatchN8NWebhook('TASK_ASSIGNED', assignedPayload).catch(err => {
            console.warn('[N8N_DISPATCH_WARN] Failed to dispatch TASK_ASSIGNED webhook:', err.message);
          });
        }

        // Audit log for manual assignment / reassignment (with resolved technician names)
        const assignType = (prevStaffId !== null && prevStaffId !== undefined) ? 'REASSIGNMENT' : 'MANUAL_ADMIN';
        let prevTechName = prevStaffId ? `Staff #${prevStaffId}` : null;
        let nextTechName = targetStaffId ? `Staff #${targetStaffId}` : null;
        try {
          const lookupIds = [prevStaffId, targetStaffId].filter(v => v !== null && v !== undefined);
          if (lookupIds.length > 0) {
            const [sNameRows] = await pool.query(
              `SELECT sp.id, u.full_name FROM staff_profiles sp JOIN users u ON sp.user_id = u.id WHERE sp.id IN (?)`,
              [lookupIds]
            );
            const sNameMap = Object.fromEntries(sNameRows.map(r => [Number(r.id), r.full_name]));
            if (prevStaffId && sNameMap[Number(prevStaffId)]) prevTechName = sNameMap[Number(prevStaffId)];
            if (targetStaffId && sNameMap[Number(targetStaffId)]) nextTechName = sNameMap[Number(targetStaffId)];
          }
        } catch (nameErr) { }

        const reasonText = (prevStaffId !== null && prevStaffId !== undefined)
          ? `Reassigned from ${prevTechName} to ${nextTechName} by ${req.user?.full_name || 'Office Admin'}`
          : `Assigned to ${nextTechName} by ${req.user?.full_name || 'Office Admin'}`;

        await pool.query(
          `INSERT INTO job_assignment_logs 
            (work_order_id, staff_id, assigned_by, assignment_type, trade_category, match_score, selection_reason)
           VALUES (?, ?, ?, ?, ?, 0, ?)`,
          [
            id,
            targetStaffId,
            req.user?.full_name || 'Office Admin',
            assignType,
            existingJob.detected_category || null,
            reasonText,
          ]
        ).catch((logErr) => console.warn('[AuditLog] Failed to log manual assignment:', logErr.message));
      }
    }

    if (targetStaffId && (targetSchedDate !== prevSchedDate || targetSchedSlot !== prevSchedSlot)) {
      const [spUser] = await pool.query(
        'SELECT sp.id, sp.user_id, u.full_name, u.phone, u.email FROM staff_profiles sp JOIN users u ON sp.user_id = u.id WHERE sp.id = ?',
        [targetStaffId]
      );
      if (spUser.length > 0) {
        const staff = spUser[0];
        const scheduleChangedMsg = `Job #${jobNum} (${existingJob.title}) schedule updated to ${targetSchedDate || 'TBD'} (${targetSchedSlot || 'TBD'}). View task: ${directJobActionUrl}`;
        await notificationService.createNotification({
          recipientUserId: staff.user_id,
          recipientRole: 'MAINTENANCE_STAFF',
          type: 'TASK_SCHEDULE_CHANGED',
          title: 'Job Schedule Updated',
          message: scheduleChangedMsg,
          relatedEntityType: 'work_orders',
          relatedEntityId: id,
          actionUrl: directJobActionUrl,
          contactPhone: staff.phone,
          contactEmail: staff.email,
          technicianName: staff.full_name,
          technicianPhone: staff.phone,
          propertyAddress: existingJob.property_address,
          channels: ['IN_APP', 'EMAIL'],
          skipWebhook: true,
        });

        dispatchN8NWebhook('TASK_SCHEDULE_CHANGED', {
          skipSms: true,
          sendSms: false,
          event: 'TASK_SCHEDULE_CHANGED',
          type: 'TASK_SCHEDULE_CHANGED',
          entityId: id,
          workOrderId: id,
          jobNumber: jobNum,
          title: existingJob.title,
          scheduledDate: targetSchedDate,
          scheduled_date: targetSchedDate,
          date: targetSchedDate,
          scheduledTime: targetSchedSlot,
          scheduled_time: targetSchedSlot,
          scheduledTimeSlot: targetSchedSlot,
          scheduled_time_slot: targetSchedSlot,
          time: targetSchedSlot,
          timeSlot: targetSchedSlot,
          propertyAddress: existingJob.property_address,
          technicianName: staff.full_name,
          technicianPhone: staff.phone,
          technicianEmail: staff.email,
          contactPhone: staff.phone,
          contactEmail: staff.email,
          to: staff.phone,
          phone: staff.phone,
          email: staff.email,
          actionUrl: directJobActionUrl,
          data: {
            date: targetSchedDate,
            scheduledDate: targetSchedDate,
            scheduled_date: targetSchedDate,
            time: targetSchedSlot,
            timeSlot: targetSchedSlot,
            scheduledTime: targetSchedSlot,
            scheduledTimeSlot: targetSchedSlot,
            scheduled_time: targetSchedSlot,
            scheduled_time_slot: targetSchedSlot,
            propertyAddress: existingJob.property_address,
            technicianName: staff.full_name,
            technicianPhone: staff.phone,
            actionUrl: directJobActionUrl,
          },
        }).catch(err => console.warn('[N8N_DISPATCH_WARN] Failed to dispatch schedule changed webhook:', err.message));
      }
    }

    if (newStage !== undefined && newStage !== existingJob.pipeline_stage) {
      await pool.query(
        `INSERT INTO appointment_history (
          work_order_id, action_type, reason, performed_by, performed_by_role, notes
        ) VALUES (?, 'STAGE_CHANGE', ?, ?, ?, ?)`,
        [
          id,
          `Stage moved: ${existingJob.pipeline_stage} -> ${newStage}`,
          req.user?.id || null,
          req.user?.role || 'OFFICE_ADMIN',
          JSON.stringify({ fromStage: existingJob.pipeline_stage, toStage: newStage }),
        ]
      ).catch(() => { });
    }

    if (
      (schedDate !== undefined && targetSchedDate !== prevSchedDate) ||
      (schedSlot !== undefined && targetSchedSlot !== prevSchedSlot) ||
      (rawStaffId !== undefined && Number(targetStaffId) !== Number(prevStaffId))
    ) {
      const schedChanged = (schedDate !== undefined && targetSchedDate !== prevSchedDate) || (schedSlot !== undefined && targetSchedSlot !== prevSchedSlot);
      const staffChanged = rawStaffId !== undefined && Number(targetStaffId) !== Number(prevStaffId);
      const actType = schedChanged ? 'RESCHEDULE' : 'REASSIGNMENT';
      const reasonTxt = schedChanged && staffChanged
        ? 'Appointment Rescheduled & Technician Reassigned'
        : schedChanged
          ? 'Appointment Schedule Updated'
          : 'Technician Reassigned';

      let detailNote = `Updated by ${req.user?.full_name || 'Admin'} via job details.`;
      if (staffChanged) {
        try {
          const idsToResolve = [prevStaffId, targetStaffId].filter(v => v !== null && v !== undefined);
          const [staffRowsResolved] = idsToResolve.length > 0
            ? await pool.query(
              `SELECT sp.id, u.full_name FROM staff_profiles sp JOIN users u ON sp.user_id = u.id WHERE sp.id IN (?)`,
              [idsToResolve]
            )
            : [[]];
          const nm = Object.fromEntries(staffRowsResolved.map(r => [Number(r.id), r.full_name]));
          const fromLabel = prevStaffId ? (nm[Number(prevStaffId)] || `Staff #${prevStaffId}`) : 'Unassigned';
          const toLabel = targetStaffId ? (nm[Number(targetStaffId)] || `Staff #${targetStaffId}`) : 'Unassigned';
          detailNote = `Reassigned from ${fromLabel} to ${toLabel}${schedChanged ? ' (with schedule update)' : ''} by ${req.user?.full_name || 'Admin'}.`;
        } catch (resolveErr) { }
      }

      await pool.query(
        `INSERT INTO appointment_history (
          work_order_id, action_type, previous_date, previous_time, new_date, new_time,
          performed_by, performed_by_role, reason, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          actType,
          prevSchedDate,
          prevSchedSlot || null,
          targetSchedDate,
          targetSchedSlot || null,
          req.user?.id || null,
          req.user?.role || 'OFFICE_ADMIN',
          reasonTxt,
          detailNote,
        ]
      ).catch(() => { });
    }

    if (newStage === 'Quotes' && existingJob.pipeline_stage !== 'Quotes') {
      await QuoteRequestService.triggerAutoPhotoRequest(id).catch(err => {
        console.error('[updateJob] Error triggering auto photo request:', err.message);
      });
    }

    if (newStage === 'Jobs' && existingJob.pipeline_stage !== 'Jobs') {
      const [existingBooking] = await pool.query(
        'SELECT id, status FROM booking_requests WHERE work_order_id = ?',
        [id]
      );
      if (existingBooking.length === 0) {
        await BookingRequestService.triggerAutoBookingRequest(id).catch(err => {
          console.error('[updateJob] Error triggering auto booking request:', err.message);
        });
      }
    }

    // Completed Quotes: Quote prepared & sent to manager. Waiting for manager approval.
    if (newStage === 'Completed Quotes' && existingJob.pipeline_stage !== 'Completed Quotes') {
      console.log(`[updateJob] Work order #${id} set to Completed Quotes. Waiting for manager approval (no booking link sent).`);
      const [admins] = await pool.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
      for (const admin of admins) {
        await notificationService.createNotification({
          recipientUserId: admin.id,
          type: 'QUOTE_SENT',
          title: 'Quote prepared & sent to manager',
          message: `Quote for ${existingJob.title} is in Completed Quotes, awaiting manager approval.`,
          relatedEntityType: 'work_orders',
          relatedEntityId: id,
          actionUrl: `/admin/pipeline?stage=Completed Quotes`
        });
      }
    }

    // Jobs Waiting Booking: Manager has approved quote! Trigger booking request SMS to resident.
    if ((newStage === 'Jobs Waiting Booking' || newStage === 'Jobs Awaiting Booking' || newStage === 'Waiting Job Booking') && existingJob.pipeline_stage !== newStage) {
      // 1. Clear appointment date and time from calendar
      await pool.query(
        `UPDATE work_orders SET 
          previous_appointment_date = IFNULL(scheduled_date, previous_appointment_date),
          previous_appointment_time = IFNULL(scheduled_time_slot, previous_appointment_time),
          scheduled_date = NULL,
          scheduled_time_slot = NULL
         WHERE id = ?`,
        [id]
      );

      // 2. Clear & reset booking request so old booking date is removed and tenant can rebook fresh
      await pool.query(
        `UPDATE booking_requests SET 
          status = 'WAITING_FOR_BOOKING',
          booked_date = NULL,
          booked_time_slot = NULL,
          booked_at = NULL,
          reminder_count = 0,
          last_reminder_at = NULL
         WHERE work_order_id = ?`,
        [id]
      );

      // 3. Trigger fresh booking request SMS to tenant
      await BookingRequestService.triggerAutoBookingRequest(id).catch(err => {
        console.error('[updateJob] Error triggering auto booking request on Jobs Waiting Booking:', err.message);
      });

      const [admins] = await pool.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
      for (const admin of admins) {
        await notificationService.createNotification({
          recipientUserId: admin.id,
          type: 'QUOTE_APPROVED',
          title: 'Quote approved by manager - booking link sent',
          message: `Job #${existingJob.job_number || id} is approved. Booking link sent to tenant.`,
          relatedEntityType: 'work_orders',
          relatedEntityId: id,
          actionUrl: `/admin/pipeline?stage=Jobs Waiting Booking`
        });
      }
    }

    if (newStage === 'Invoiced' && !['Invoiced', 'Invoice'].includes(existingJob.pipeline_stage)) {
      await GoogleReviewTrackingService.handleWorkOrderInvoiced(parseInt(id, 10), {
        actorUserId: req.user?.id || null,
        actorRole: req.user?.role || 'OFFICE_ADMIN',
        triggerSource: 'STATUS_UPDATE',
      }).catch((err) => {
        console.error('[updateJobStatus] Error triggering Google Review SMS:', err.message);
      });
    }

    const [updatedRows] = await pool.query(
      `SELECT 
        w.*,
        (SELECT SUM(total_cost) FROM job_material_costs jmc WHERE jmc.work_order_id = w.id) AS total_material_cost,
        r.full_name as live_resident_name,
        r.phone as live_contact_phone,
        r.additional_phones as live_additional_phones,
        r.email as live_contact_email,
        r.address as live_property_address,
        u.full_name as staff_name,
        sp.color_hex as staff_color,
        sp.staff_code
       FROM work_orders w
       LEFT JOIN residents r ON w.resident_id = r.id
       LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id
       LEFT JOIN users u ON sp.user_id = u.id
       WHERE w.id = ?`,
      [id]
    );

    // Real-Time Asana Sync: Update details / stage / technician in Asana
    syncWorkOrderToAsana(id).catch(err => {
      console.warn('[updateJobStatus] Asana sync error:', err.message);
    });

    res.status(200).json({
      success: true,
      message: 'Work order updated successfully.',
      data: formatJobRow(updatedRows[0], req.user ? req.user.role : null),
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Delete work order
// @route   DELETE /api/v1/jobs/:id
// @access  Private (Office Admin Only)
const deleteJob = async (req, res, next) => {
  try {
    const { id } = req.params;

    const [existing] = await pool.query('SELECT id, asana_task_id FROM work_orders WHERE id = ?', [id]);
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Work order not found with ID ${id}`,
      });
    }

    if (existing[0].asana_task_id) {
      deleteAsanaTask(existing[0].asana_task_id).catch(err => {
        console.warn('[deleteJob] Asana task delete error:', err.message);
      });
    }

    await pool.query('DELETE FROM work_orders WHERE id = ?', [id]);

    res.status(200).json({
      success: true,
      message: `Work order ID ${id} deleted successfully.`,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Cancel or reschedule a job by technician
// @route   POST /api/v1/jobs/:id/cancel
// @access  Private (Maintenance Staff Only)
const cancelJob = async (req, res, next) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const { cancellationType, reason, notes } = req.body;
    const hasProof = !!req.file;
    const hasReason = !!(reason && reason.trim());

    // Type-specific validation — do NOT use a generic proof-replaces-reason rule
    if (cancellationType === 'TENANT_CANCELLED') {
      // Tenant: proof OR reason required
      if (!hasProof && !hasReason) {
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'Tenant cancellation requires either a proof screenshot or a written reason.',
        });
      }
    } else if (cancellationType === 'TECHNICIAN_CANCELLED') {
      // Technician: reason is ALWAYS mandatory regardless of proof
      if (!hasReason) {
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'Technician cancellation requires a written reason. Proof alone is not sufficient.',
        });
      }
    } else {
      // Unsupported cancellation type
      connection.release();
      return res.status(400).json({
        success: false,
        message: `Unsupported cancellation type: '${cancellationType}'. Use TENANT_CANCELLED or TECHNICIAN_CANCELLED.`,
      });
    }

    // 1. Validate Job & Staff Ownership
    const [existing] = await connection.query(
      'SELECT id, assigned_staff_id, assigned_staff_ids, scheduled_date, scheduled_time_slot, pipeline_stage, title, resident_name FROM work_orders WHERE id = ?',
      [id]
    );

    if (existing.length === 0) {
      connection.release();
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const job = existing[0];

    if (job.pipeline_stage === 'Completed Jobs') {
      connection.release();
      return res.status(400).json({ success: false, message: 'Cannot cancel an already completed job.' });
    }

    if (req.user.role === 'MAINTENANCE_STAFF') {
      const [userStaffProfile] = await connection.query('SELECT id FROM staff_profiles WHERE user_id = ?', [req.user.id]);
      const currentStaffProfileId = userStaffProfile.length > 0 ? userStaffProfile[0].id : null;

      const isAssigned = isStaffAssignedToJob(currentStaffProfileId, job.assigned_staff_id, job.assigned_staff_ids);

      if (!currentStaffProfileId || !isAssigned) {
        connection.release();
        return res.status(403).json({
          success: false,
          message: 'Forbidden. Maintenance Staff can only cancel work orders assigned to them.',
        });
      }
    }

    // 2. Validate 48-Hour Rule
    const { validateCancellationWindow } = require('../services/cancellation.service');
    let schedDate = null;
    if (job.scheduled_date) {
      if (job.scheduled_date instanceof Date) {
        const y = job.scheduled_date.getFullYear();
        const m = String(job.scheduled_date.getMonth() + 1).padStart(2, '0');
        const d = String(job.scheduled_date.getDate()).padStart(2, '0');
        schedDate = `${y}-${m}-${d}`;
      } else {
        schedDate = String(job.scheduled_date).substring(0, 10);
      }
    }

    if (schedDate && job.scheduled_time_slot) {
      try {
        validateCancellationWindow(schedDate, job.scheduled_time_slot);
      } catch (err) {
        connection.release();
        return res.status(err.status || 403).json({
          success: false,
          message: err.message,
          code: err.code
        });
      }
    }

    await connection.beginTransaction();

    // 3. Update Work Order
    const newStage = 'Jobs Waiting Booking'; // Put back in booking queue
    const priority = cancellationType === 'TECHNICIAN_CANCELLED' ? 'URGENT' : 'NORMAL';

    await connection.query(
      `UPDATE work_orders SET 
        cancellation_type = ?, 
        cancellation_reason = ?, 
        cancelled_by = ?, 
        cancelled_at = NOW(),
        previous_appointment_date = scheduled_date,
        previous_appointment_time = scheduled_time_slot,
        scheduled_date = NULL,
        scheduled_time_slot = NULL,
        pipeline_stage = ?,
        priority = IF(? = 'URGENT', 'URGENT', priority)
       WHERE id = ?`,
      [cancellationType, reason, req.user.id, newStage, priority, id]
    );

    // 4. Create Appointment & Cancellation History Records
    const [historyResult] = await connection.query(
      `INSERT INTO appointment_history (
        work_order_id, action_type, previous_date, previous_time,
        cancellation_type, reason, performed_by, performed_by_role, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, 'CANCELLATION', schedDate, job.scheduled_time_slot,
        cancellationType, reason, req.user.id, req.user.role, notes || null
      ]
    );

    let proofPath = null;
    if (req.file) {
      const uploadRes = await uploadMediaFile(req.file, 'cancellations');
      proofPath = uploadRes?.url || `/uploads/${req.file.filename}`;
    }

    await connection.query(
      `INSERT INTO cancellation_history (
        work_order_id, cancelled_by_user_id, cancellation_type, reason, notes, proof_url
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, req.user.id, cancellationType, reason || 'No reason specified', notes || null, proofPath]
    );

    // 5. Handle File Upload if Tenant Cancelled
    if (req.file) {
      await connection.query(
        `INSERT INTO cancellation_media_uploads (
          work_order_id, appointment_history_id, file_name, file_path, mime_type, file_size_bytes, uploaded_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, historyResult.insertId, req.file.originalname, proofPath, req.file.mimetype, req.file.size, req.user.id]
      );
    }

    // 6. Stop old booking reminder workflow
    await connection.query(
      `UPDATE booking_requests SET 
          status = 'WAITING_FOR_BOOKING',
          booked_date = NULL,
          booked_time_slot = NULL,
          booked_at = NULL,
          reminder_count = 0,
          last_reminder_at = NULL
         WHERE work_order_id = ?`,
      [id]
    );

    // 7. Notify Office Team and Admin using the central dispatcher
    const [officeUsers] = await connection.query("SELECT id, role FROM users WHERE role IN ('OFFICE_ADMIN', 'OFFICE_TEAM')");
    const dispatcher = require('../services/notification.service');

    const notificationType = cancellationType === 'TECHNICIAN_CANCELLED' ? 'TECHNICIAN_CANCELLED' : 'TENANT_CANCELLED';
    const notificationTitle = cancellationType === 'TECHNICIAN_CANCELLED' ? 'Urgent: Tech Cancelled Job' : 'Job Cancelled by Tenant';
    const messageTemplate = `Job #{{id}} ({{title}}) cancelled. Reason: {{reason}}. Rebooking required.`;

    for (const u of officeUsers) {
      await dispatcher.dispatch({
        recipientUserId: u.id,
        recipientRole: u.role,
        type: notificationType,
        title: notificationTitle,
        messageTemplate,
        structuredData: {
          id,
          title: job.title,
          reason
        },
        relatedEntityType: 'work_orders',
        relatedEntityId: id,
        actionUrl: `/admin/pipeline`,
        channels: ['IN_APP'], // Internal operational notification
        connection
      });
    }

    // Optionally notify Tenant (via central dispatcher)
    if (cancellationType === 'TECHNICIAN_CANCELLED' && job.resident_name) {
      const [residentRows] = await connection.query('SELECT email, phone FROM residents WHERE full_name = ? LIMIT 1', [job.resident_name]);
      const residentEmail = residentRows.length > 0 ? residentRows[0].email : null;
      const residentPhone = residentRows.length > 0 ? residentRows[0].phone : null;

      await dispatcher.dispatch({
        recipientUserId: null,
        recipientRole: 'TENANT',
        type: 'TECHNICIAN_CANCELLED',
        title: 'Appointment Update — New Appointment Required',
        messageTemplate: `Hi {{resident_name}},\n\nWe sincerely apologize, but your upcoming maintenance appointment has been cancelled. Please select a new appointment time using the booking link we will send you shortly.`,
        structuredData: { resident_name: job.resident_name },
        channels: ['SMS'],
        contactEmail: null,
        contactPhone: residentPhone,
        connection
      });
    }

    // Additive notification to original work-order sender — DEFERRED until after commit (P0-3).
    // senderData is read inside the open transaction (dirty-read within same session is intentional
    // and correct for InnoDB), but the actual dispatch occurs after connection.commit() below.
    let deferredSenderDispatch = null;
    try {
      const [senderRows] = await connection.query(
        'SELECT original_sender_email, manager_email, job_number, title, property_address, resident_name FROM work_orders WHERE id = ?',
        [id]
      );
      const origSenderEmail = senderRows[0]?.original_sender_email || senderRows[0]?.manager_email;
      if (origSenderEmail) {
        const jNum = senderRows[0]?.job_number || id;
        const jTitle = senderRows[0]?.title || 'Maintenance';
        const pAddr = senderRows[0]?.property_address || '';
        const rName = senderRows[0]?.resident_name || 'Resident';
        // Capture payload; dispatch happens only after successful commit (P0-3).
        deferredSenderDispatch = {
          recipientUserId: null,
          recipientRole: 'OFFICE_ADMIN',
          type: 'SENDER_APPOINTMENT_CANCELLED',
          title: `Appointment Cancelled: Job #${jNum} - ${jTitle}`,
          messageTemplate: `Dear Requester,\n\nPlease be advised that the maintenance appointment for "${jTitle}" at ${pAddr} (Resident: ${rName}) has been cancelled.\nReason: ${reason || 'Operational update'}.\n\nA new booking request has been sent to the resident to reschedule.\n\nThank you,\nNexus FMS Team`,
          structuredData: {
            job_number: jNum,
            title: jTitle,
            property_address: pAddr,
            resident_name: rName,
            reason: reason || 'Operational update'
          },
          channels: ['EMAIL'],
          contactEmail: origSenderEmail,
        };
      }
    } catch (senderErr) {
      console.warn('[cancelJob] Failed to query original sender for cancellation notice:', senderErr.message);
    }

    await connection.commit();
    connection.release();

    // P0-3: Dispatch sender cancellation email ONLY after commit succeeds.
    // If commit had failed and rolled back, this code would never be reached.
    if (deferredSenderDispatch) {
      dispatcher.dispatch(deferredSenderDispatch)
        .catch(err => console.warn('[cancelJob] Error notifying original sender:', err.message));
    }

    // 8. Generate a new booking/rebooking request
    const { triggerAutoBookingRequest } = require('../services/bookingRequest.service');
    await triggerAutoBookingRequest(id);

    // Real-Time Asana Sync: Move to Jobs Waiting Booking & clear due date
    syncWorkOrderToAsana(id).catch(err => {
      console.warn('[cancelJob] Asana sync error:', err.message);
    });

    res.status(200).json({
      success: true,
      message: 'Job cancelled successfully.',
    });
  } catch (err) {
    if (connection) {
      await connection.rollback();
      connection.release();
    }
    next(err);
  }
};

// @desc    Get job assignment audit history
// @route   GET /api/v1/jobs/:id/assignment-history
// @access  Private (Office Admin, Office Team, Maintenance Staff)
const getAssignmentHistory = async (req, res, next) => {
  try {
    const { id } = req.params;

    const [woRows] = await pool.query('SELECT id, job_number, title FROM work_orders WHERE id = ?', [id]);
    if (woRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Job #${id} not found.`,
      });
    }

    const [logs] = await pool.query(
      `SELECT 
        jal.id,
        jal.work_order_id,
        jal.staff_id,
        jal.assigned_by,
        jal.assignment_type,
        jal.trade_category,
        jal.match_score,
        jal.selection_reason,
        jal.assigned_at,
        u.full_name as staff_name,
        u.email as staff_email,
        u.phone as staff_phone,
        sp.role_title
       FROM job_assignment_logs jal
       LEFT JOIN staff_profiles sp ON jal.staff_id = sp.id
       LEFT JOIN users u ON sp.user_id = u.id
       WHERE jal.work_order_id = ?
       ORDER BY jal.assigned_at DESC, jal.id DESC`,
      [id]
    );

    const history = logs.map((log) => ({
      id: log.id,
      workOrderId: log.work_order_id,
      technician: log.staff_id ? {
        staffId: log.staff_id,
        name: log.staff_name || 'Technician',
        email: log.staff_email || null,
        phone: log.staff_phone || null,
        roleTitle: log.role_title || 'Technician',
      } : null,
      assignmentType: log.assignment_type,
      assignedBy: log.assigned_by,
      timestamp: log.assigned_at,
      trade: log.trade_category,
      score: log.match_score,
      reason: log.selection_reason,
    }));

    let appLogs = [];
    try {
      const [appRows] = await pool.query(
        `SELECT 
          ah.*,
          u.full_name as performed_by_name,
          u.email as performed_by_email
         FROM appointment_history ah
         LEFT JOIN users u ON ah.performed_by = u.id
         WHERE ah.work_order_id = ?
         ORDER BY ah.created_at DESC, ah.id DESC`,
        [id]
      );
      appLogs = appRows.map(r => ({
        id: r.id,
        workOrderId: r.work_order_id,
        actionType: r.action_type,
        previousDate: r.previous_date ? String(r.previous_date).substring(0, 10) : null,
        previousTime: r.previous_time || null,
        newDate: r.new_date ? String(r.new_date).substring(0, 10) : null,
        newTime: r.new_time || null,
        cancellationType: r.cancellation_type || null,
        reason: r.reason || null,
        notes: r.notes || null,
        performedByName: r.performed_by_name || 'Office Admin',
        performedByRole: r.performed_by_role || 'ADMIN',
        timestamp: r.created_at
      }));
    } catch (ahErr) {
      console.warn('[Job History] Could not query appointment_history:', ahErr.message);
    }

    // Build unified chronological/newest-first Work Order Timeline (stages, reschedules, assignments, bookings, visits, reports & photos)
    let timeline = [];
    try {
      const [[woMetaRows], [completionRows], [staffMediaRows], [custMediaRows], [cancelMediaRows], [bookingRows]] = await Promise.all([
        pool.query(
          `SELECT w.id, w.job_number, w.title, w.pipeline_stage, w.created_at, w.created_by,
                  w.external_reference_id, w.original_sender_email,
                  u_cr.full_name as creator_name, u_cr.role as creator_role
           FROM work_orders w
           LEFT JOIN users u_cr ON w.created_by = u_cr.id
           WHERE w.id = ? LIMIT 1`,
          [id]
        ),
        pool.query(
          `SELECT c.id, c.work_order_id, c.staff_id, c.work_report_summary, c.materials_used, c.completion_status, c.completed_at, c.created_at,
                  u.full_name as staff_name, sp.staff_code
           FROM staff_job_completions c
           LEFT JOIN staff_profiles sp ON c.staff_id = sp.id
           LEFT JOIN users u ON sp.user_id = u.id
           WHERE c.work_order_id = ?
           ORDER BY c.completed_at DESC, c.id DESC`,
          [id]
        ).catch(() => [[]]),
        pool.query(
          `SELECT id, completion_id, file_name, file_path, media_type, created_at
           FROM staff_completion_media
           WHERE work_order_id = ?
           ORDER BY created_at DESC, id DESC`,
          [id]
        ).catch(() => [[]]),
        pool.query(
          `SELECT id, file_name, file_path, media_type, created_at
           FROM customer_media_uploads
           WHERE work_order_id = ?
           ORDER BY created_at DESC, id DESC`,
          [id]
        ).catch(() => [[]]),
        pool.query(
          `SELECT cm.id, cm.appointment_history_id, cm.file_name, cm.file_path, cm.mime_type, cm.created_at,
                  u.full_name as uploaded_by_name
           FROM cancellation_media_uploads cm
           LEFT JOIN users u ON cm.uploaded_by = u.id
           WHERE cm.work_order_id = ?
           ORDER BY cm.created_at DESC, cm.id DESC`,
          [id]
        ).catch(() => [[]]),
        pool.query(
          `SELECT id, status, booked_date, booked_time_slot, booked_at, booked_by_phone
           FROM booking_requests
           WHERE work_order_id = ? AND booked_at IS NOT NULL
           ORDER BY booked_at DESC`,
          [id]
        ).catch(() => [[]]),
      ]);

      const formatMediaItem = (m, kind) => ({
        id: m.id,
        fileName: m.file_name,
        filePath: m.file_path,
        mediaType: m.media_type || (kind === 'CANCELLATION' ? 'PROOF' : 'PHOTO'),
        uploadedAt: m.created_at,
      });

      const cancelMediaByHistoryId = {};
      for (const cm of cancelMediaRows) {
        const key = cm.appointment_history_id || 'unlinked';
        if (!cancelMediaByHistoryId[key]) cancelMediaByHistoryId[key] = [];
        cancelMediaByHistoryId[key].push(formatMediaItem(cm, 'CANCELLATION'));
      }

      // 1. Appointment / Reschedule / Stage changes (skip raw COMPLETION dupes since completionRows gives full photos + report)
      for (const ah of appLogs) {
        if (ah.actionType === 'COMPLETION') continue;
        let parsedNotes = null;
        if (ah.notes && typeof ah.notes === 'string' && ah.notes.startsWith('{')) {
          try { parsedNotes = JSON.parse(ah.notes); } catch { }
        }
        timeline.push({
          id: `ah-${ah.id}`,
          eventType: ah.actionType,
          stage: parsedNotes?.toStage || (ah.actionType === 'CANCELLATION' ? 'Jobs Waiting Booking' : null),
          title:
            ah.actionType === 'STAGE_CHANGE'
              ? (ah.reason || 'Pipeline Stage Updated')
              : ah.actionType === 'CANCELLATION'
                ? `Rescheduled / Cancelled (${ah.cancellationType === 'TENANT_CANCELLED' ? 'Tenant' : 'Office/Staff'})`
                : ah.actionType === 'RESCHEDULE'
                  ? (ah.reason || 'Appointment Rescheduled')
                  : ah.actionType === 'REASSIGNMENT'
                    ? (ah.reason || 'Technician Reassigned')
                    : ah.actionType === 'BOOKING'
                      ? (ah.reason || 'Appointment Booked by Resident')
                      : ah.actionType === 'COMPLETION_EDIT'
                        ? 'Completion Report Updated'
                        : (ah.reason || 'Calendar Dispatch'),
          actorName: ah.performedByName || (ah.performedByRole === 'TENANT' ? 'Resident' : 'Admin'),
          actorRole: ah.performedByRole || 'ADMIN',
          reason: ah.actionType === 'STAGE_CHANGE' ? null : ah.reason,
          notes: parsedNotes ? (parsedNotes.previousSummary ? `Previous report archived before edit.` : null) : ah.notes,
          previousDate: ah.previousDate,
          previousTime: ah.previousTime,
          newDate: ah.newDate,
          newTime: ah.newTime,
          timestamp: ah.timestamp,
          photos: cancelMediaByHistoryId[ah.id] || [],
        });
      }

      // 1b. Merge job_assignment_logs into timeline (deduped against appointment_history within ±15s)
      // Surfaces initial technician assignments and historical Oct–Nov reassignments without duplicate cards.
      const ahAssignTimestamps = appLogs
        .filter(a => ['REASSIGNMENT', 'RESCHEDULE', 'DISPATCH'].includes(a.actionType))
        .map(a => new Date(a.timestamp || 0).getTime())
        .filter(t => !isNaN(t) && t > 0);

      for (const log of history) {
        const logTs = new Date(log.timestamp || 0).getTime();
        const isDuplicateOfAh = ahAssignTimestamps.some(ahTs => Math.abs(ahTs - logTs) <= 15000);
        if (isDuplicateOfAh) continue;

        const isReassign = log.assignmentType === 'REASSIGNMENT';
        const techName = log.technician?.name || (log.technician?.staffId ? `Staff #${log.technician.staffId}` : 'Technician');
        timeline.push({
          id: `jal-${log.id}`,
          eventType: isReassign ? 'REASSIGNMENT' : 'DISPATCH',
          stage: null,
          title: isReassign ? `Technician Reassigned → ${techName}` : `Technician Assigned: ${techName}`,
          actorName: log.assignedBy || 'Office Admin',
          actorRole: 'OFFICE_ADMIN',
          reason: null,
          notes: log.reason || null,
          timestamp: log.timestamp,
          photos: [],
        });
      }

      // 1c. Surface initial Resident Booking from booking_requests (deduped against appointment_history BOOKING/DISPATCH within ±15s)
      const ahBookingTimestamps = appLogs
        .filter(a => ['BOOKING', 'DISPATCH'].includes(a.actionType))
        .map(a => new Date(a.timestamp || 0).getTime())
        .filter(t => !isNaN(t) && t > 0);

      for (const br of bookingRows) {
        const bTs = new Date(br.booked_at || 0).getTime();
        if (!bTs || isNaN(bTs)) continue;
        if (ahBookingTimestamps.some(ahTs => Math.abs(ahTs - bTs) <= 15000)) continue;
        timeline.push({
          id: `br-${br.id}`,
          eventType: 'BOOKING',
          stage: 'Jobs',
          title: 'Appointment Booked by Resident',
          actorName: 'Resident (Public Link)',
          actorRole: 'TENANT',
          newDate: br.booked_date ? String(br.booked_date).substring(0, 10) : null,
          newTime: br.booked_time_slot || null,
          notes: br.booked_by_phone ? `Confirmed via phone ${br.booked_by_phone}` : 'Confirmed via public booking link',
          timestamp: br.booked_at,
          photos: [],
        });
      }

      // 2. Technician Completion / Visit Reports + their Before/After/Receipt Photos
      const linkedCompletionIds = new Set();
      for (const rep of completionRows) {
        linkedCompletionIds.add(Number(rep.id));
        const visitPhotos = staffMediaRows
          .filter(m => Number(m.completion_id) === Number(rep.id))
          .map(m => formatMediaItem(m, 'STAFF'));
        timeline.push({
          id: `comp-${rep.id}`,
          eventType: 'COMPLETION_VISIT',
          stage: rep.completion_status === 'COMPLETED' ? 'Completed Jobs' : 'In Progress / Visit',
          title: `Technician Visit & Report (${rep.completion_status || 'COMPLETED'})`,
          actorName: rep.staff_name || 'Technician',
          actorRole: 'MAINTENANCE_STAFF',
          reportSummary: rep.work_report_summary || '',
          materialsUsed: rep.materials_used || null,
          completionStatus: rep.completion_status || 'COMPLETED',
          timestamp: rep.completed_at || rep.created_at,
          photos: visitPhotos,
        });
      }

      // Attach any unlinked staff completion media
      const orphanStaffMedia = staffMediaRows.filter(m => !linkedCompletionIds.has(Number(m.completion_id)));
      if (orphanStaffMedia.length > 0) {
        timeline.push({
          id: 'orphan-staff-media',
          eventType: 'PHOTO_UPLOAD',
          stage: 'Jobs',
          title: 'Technician Uploaded Photos',
          actorName: 'Technician',
          actorRole: 'MAINTENANCE_STAFF',
          timestamp: orphanStaffMedia[0].created_at,
          photos: orphanStaffMedia.map(m => formatMediaItem(m, 'STAFF')),
        });
      }

      // 3. Customer / Inbound Email Evidence Photos
      if (custMediaRows.length > 0) {
        timeline.push({
          id: 'customer-evidence',
          eventType: 'CUSTOMER_EVIDENCE',
          stage: 'Quotes / Intake',
          title: `Customer / Email Evidence Photos (${custMediaRows.length})`,
          actorName: 'Resident / Email Intake',
          actorRole: 'TENANT',
          timestamp: custMediaRows[0].created_at,
          photos: custMediaRows.map(m => formatMediaItem(m, 'CUSTOMER')),
        });
      }

      // 4. Work Order Created (use real creator when available; distinguish webhook/external jobs cleanly)
      if (woMetaRows.length > 0) {
        const meta = woMetaRows[0];
        const isWebhookCreated = Boolean(meta.external_reference_id || meta.original_sender_email);
        const creatorDisplayName = meta.creator_name
          ? meta.creator_name
          : isWebhookCreated
            ? 'Inbound Email / Webhook'
            : 'System';
        const creatorDisplayRole = meta.creator_role
          ? meta.creator_role
          : isWebhookCreated
            ? 'EXTERNAL'
            : 'SYSTEM';

        timeline.push({
          id: `created-${meta.id}`,
          eventType: 'CREATED',
          stage: 'Created',
          title: `Work Order #${meta.job_number || meta.id} Created`,
          actorName: creatorDisplayName,
          actorRole: creatorDisplayRole,
          notes: isWebhookCreated && meta.original_sender_email ? `Source: Inbound Email` : null,
          timestamp: meta.created_at,
          photos: [],
        });
      }

      timeline.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
    } catch (tlErr) {
      console.warn('[Job History] Could not build unified timeline:', tlErr.message);
    }

    res.status(200).json({
      success: true,
      data: history,
      appointmentHistory: appLogs,
      timeline,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Resend Quote Photo Request (SMS & Email) to Tenant
// @route   POST /api/v1/jobs/:id/resend-quote-request
// @access  Private (Admin & Office Team)
const resendQuoteRequest = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await QuoteRequestService.triggerAutoPhotoRequest(id);
    return res.status(200).json({
      success: true,
      message: 'Quote photo request notification and SMS sent successfully.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Resend Tenant Booking Request (SMS & Email) with calendar slot link
// @route   POST /api/v1/jobs/:id/resend-booking-request
// @access  Private (Admin & Office Team)
const resendBookingRequest = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await BookingRequestService.triggerAutoBookingRequest(id);
    return res.status(200).json({
      success: true,
      message: 'Booking request SMS and notification sent to tenant successfully.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Bulk Send Reminders to all tenants in a given pipeline section (e.g., 'Jobs Waiting Booking' or 'Quotes')
// @route   POST /api/v1/jobs/bulk-reminder
// @access  Private (Admin & Office Team)
const bulkSendReminders = async (req, res, next) => {
  try {
    const { section } = req.body;
    if (!section || (section !== 'Jobs Waiting Booking' && section !== 'Quotes')) {
      return res.status(400).json({
        success: false,
        message: "Invalid section. Must be 'Jobs Waiting Booking' or 'Quotes'."
      });
    }

    let query = '';
    if (section === 'Jobs Waiting Booking') {
      query = `SELECT id, job_number, resident_name, contact_phone 
               FROM work_orders 
               WHERE pipeline_stage IN ('Jobs Waiting Booking', 'Jobs Awaiting Booking', 'Waiting Job Booking')
               ORDER BY id DESC`;
    } else {
      query = `SELECT id, job_number, resident_name, contact_phone 
               FROM work_orders 
               WHERE pipeline_stage = 'Quotes'
               ORDER BY id DESC`;
    }

    const [orders] = await pool.query(query);
    if (orders.length === 0) {
      return res.status(200).json({
        success: true,
        message: `No work orders currently in ${section} to remind.`,
        sentCount: 0
      });
    }

    const totalToRemind = orders.length;
    (async () => {
      let sent = 0;
      for (const order of orders) {
        try {
          if (section === 'Jobs Waiting Booking') {
            await BookingRequestService.triggerAutoBookingRequest(order.id);
          } else {
            await QuoteRequestService.triggerAutoPhotoRequest(order.id);
          }
          sent++;
          await new Promise(r => setTimeout(r, 250));
        } catch (err) {
          console.warn(`[bulkSendReminders] Error reminding WO #${order.id}:`, err.message);
        }
      }
      console.log(`[bulkSendReminders] Successfully processed ${sent}/${totalToRemind} reminders for ${section}`);
    })();

    return res.status(200).json({
      success: true,
      message: `Reminders are being dispatched to all ${totalToRemind} tenants in "${section}" via SMS and notification.`,
      targetCount: totalToRemind
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Send Formal Quote Email to Property Manager & Move to Completed Quotes
// @route   POST /api/v1/jobs/:id/send-quote-to-manager
// @access  Private (Admin & Office Team)
const sendQuoteToManager = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { quote_amount, quoteAmount, manager_email, managerEmail, notes } = req.body;

    const [woRows] = await pool.query(
      `SELECT id, job_number, title, property_address, resident_name, contact_phone, contact_email,
              manager_name, manager_email, original_sender_email, quote_amount, description, pipeline_stage
       FROM work_orders WHERE id = ?`,
      [id]
    );

    if (woRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Work order not found with ID ${id}`,
      });
    }

    const wo = woRows[0];
    const targetQuoteAmount = (quote_amount !== undefined && quote_amount !== null)
      ? parseFloat(quote_amount)
      : ((quoteAmount !== undefined && quoteAmount !== null) ? parseFloat(quoteAmount) : (wo.quote_amount !== null ? parseFloat(wo.quote_amount) : 0));

    const targetManagerEmail = (manager_email || managerEmail || wo.manager_email || wo.original_sender_email || '').trim();

    if (!targetManagerEmail) {
      return res.status(400).json({
        success: false,
        message: 'Property Manager email is required to send quote. Please provide manager email.',
      });
    }

    // Update quote_amount, manager_email and pipeline_stage to 'Completed Quotes'
    await pool.query(
      `UPDATE work_orders SET 
        quote_amount = ?, 
        manager_email = COALESCE(?, manager_email),
        pipeline_stage = 'Completed Quotes'
       WHERE id = ?`,
      [targetQuoteAmount, targetManagerEmail, id]
    );

    // Fetch tenant uploaded photos to include in email
    const [mediaRows] = await pool.query(
      'SELECT file_path, file_name, media_type FROM customer_media_uploads WHERE work_order_id = ?',
      [id]
    );
    const photoUrls = mediaRows.map(m => m.file_path).filter(Boolean);

    const frontendBaseUrl = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://www.nexusfms.com').replace(/\/$/, '');
    const jobNumberStr = wo.job_number || `WO-${id}`;
    const formattedAmount = targetQuoteAmount > 0 ? `£${targetQuoteAmount.toFixed(2)}` : 'Quote under review';
    const mgrName = wo.manager_name || 'Property Manager';

    // Dispatch quote email notification to Property Manager via n8n & notification service
    const quoteEmailSubject = `[Nexus FMS] Formal Quotation: #${jobNumberStr} - ${wo.title}`;
    const quoteEmailHeadline = `Quotation for ${wo.title}`;
    const quoteEmailMessage = `Dear ${mgrName},\n\nPlease find our formal quotation for the maintenance work order at ${wo.property_address}.\n\nWork Order: #${jobNumberStr}\nProperty: ${wo.property_address}\nTenant: ${wo.resident_name || 'Resident'}\nTotal Estimated Charge: ${formattedAmount}\n\n${notes ? `Notes: ${notes}\n\n` : ''}Photos and documentation have been attached. Please reply directly to this email to approve the quotation so we can schedule the technician appointment.\n\nBest regards,\nNexus FMS Team`;

    // 1. Dispatch ADMIN_OFFICE_ALERT with alertType: 'QUOTE_SENT_TO_MANAGER' and direct recipientEmail
    await dispatchN8NWebhook('ADMIN_OFFICE_ALERT', {
      alertType: 'QUOTE_SENT_TO_MANAGER',
      recipientEmail: targetManagerEmail,
      to: targetManagerEmail,
      email: targetManagerEmail,
      workOrderId: id,
      jobNumber: jobNumberStr,
      jobTitle: wo.title,
      propertyAddress: wo.property_address,
      residentName: wo.resident_name,
      managerName: mgrName,
      managerEmail: targetManagerEmail,
      quoteAmount: targetQuoteAmount,
      formattedAmount,
      photoUrls,
      subject: quoteEmailSubject,
      headline: quoteEmailHeadline,
      message: quoteEmailMessage,
      actionUrl: `${frontendBaseUrl}/admin/pipeline?stage=Completed Quotes`,
    }).catch(err => console.warn('[sendQuoteToManager] n8n alert error:', err.message));

    // 2. Dispatch dedicated notification event
    notificationService.dispatch({
      recipientUserId: null,
      recipientRole: 'PROPERTY_MANAGER',
      type: 'QUOTE_SENT_TO_MANAGER',
      title: quoteEmailHeadline,
      messageTemplate: quoteEmailMessage,
      structuredData: {
        jobNumber: jobNumberStr,
        title: wo.title,
        propertyAddress: wo.property_address,
        quoteAmount: targetQuoteAmount,
        formattedAmount,
        managerEmail: targetManagerEmail,
        photoUrls,
      },
      actionUrl: `${frontendBaseUrl}/admin/pipeline?stage=Completed Quotes`,
      relatedEntityType: 'work_orders',
      relatedEntityId: id,
      channels: ['EMAIL'],
      contactEmail: targetManagerEmail,
      contactPhone: null,
    }).catch(err => console.warn('[sendQuoteToManager] notification dispatch error:', err.message));

    // 3. Notify Office Admins that quote was dispatched to manager
    const [admins] = await pool.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
    for (const admin of admins) {
      await notificationService.createNotification({
        recipientUserId: admin.id,
        type: 'QUOTE_SENT',
        title: 'Quote sent to Property Manager',
        message: `Quote (${formattedAmount}) for #${jobNumberStr} sent to ${targetManagerEmail}. Work order moved to Completed Quotes.`,
        relatedEntityType: 'work_orders',
        relatedEntityId: id,
        actionUrl: `/admin/pipeline?stage=Completed Quotes`,
      }).catch(e => console.warn('[sendQuoteToManager] admin notif error:', e.message));
    }

    return res.status(200).json({
      success: true,
      message: `Quote successfully sent to ${targetManagerEmail}. Work order moved to Completed Quotes.`,
      data: {
        workOrderId: id,
        jobNumber: jobNumberStr,
        managerEmail: targetManagerEmail,
        quoteAmount: targetQuoteAmount,
        pipelineStage: 'Completed Quotes',
      },
    });
  } catch (err) {
    next(err);
  }
};


// @desc    Send automated reminder to assigned contractor for missing photos / completion report
// @route   POST /api/v1/jobs/:id/remind-contractor
// @access  Private (Office Admin & Office Team)
const remindContractorPhotosReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [woRows] = await pool.query(
      `SELECT w.id, w.job_number, w.title, w.property_address, w.resident_name, w.assigned_staff_id, 
              w.assigned_staff_ids, w.pipeline_stage, w.contractor_reminder_count, w.last_contractor_reminder_at
       FROM work_orders w
       WHERE w.id = ?`,
      [id]
    );

    if (woRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Work order not found.' });
    }

    const wo = woRows[0];

    // Prevent accidental rapid multi-click duplicate SMS reminders (5-minute cooldown)
    if (wo.last_contractor_reminder_at && !req.body?.force) {
      const elapsedMs = Date.now() - new Date(wo.last_contractor_reminder_at).getTime();
      if (elapsedMs >= 0 && elapsedMs < 5 * 60 * 1000) {
        const minsLeft = Math.max(1, Math.ceil((5 * 60 * 1000 - elapsedMs) / 60000));
        return res.status(429).json({
          success: false,
          message: `A contractor reminder was already sent just now. Please wait ~${minsLeft} minute(s) before sending another reminder.`,
        });
      }
    }

    // Collect all assigned contractor staff profile IDs
    const staffProfileIds = new Set();
    if (wo.assigned_staff_id) staffProfileIds.add(Number(wo.assigned_staff_id));
    if (wo.assigned_staff_ids) {
      const parsed = typeof wo.assigned_staff_ids === 'string' ? JSON.parse(wo.assigned_staff_ids) : wo.assigned_staff_ids;
      if (Array.isArray(parsed)) parsed.forEach(sid => staffProfileIds.add(Number(sid)));
    }

    if (staffProfileIds.size === 0) {
      return res.status(400).json({ success: false, message: 'No contractor is assigned to this job.' });
    }

    // Check if after-photos already exist
    const [mediaRows] = await pool.query(
      `SELECT COUNT(*) as count FROM staff_completion_media WHERE work_order_id = ?`,
      [id]
    );
    const hasMedia = mediaRows[0]?.count > 0;

    // Check if completion report exists
    const [compRows] = await pool.query(
      `SELECT work_report_summary FROM staff_job_completions WHERE work_order_id = ?`,
      [id]
    );
    const hasReport = compRows[0]?.work_report_summary && compRows[0].work_report_summary.trim().length > 0;

    if (hasMedia && hasReport) {
      await pool.query('UPDATE work_orders SET contractor_reminder_active = 0 WHERE id = ?', [id]);
      return res.status(400).json({ success: false, message: 'Contractor has already uploaded photos and submitted the report for this job. No reminder needed.' });
    }

    // Fetch contractor contact details from users & staff_profiles
    const staffArr = Array.from(staffProfileIds);
    const [contractors] = await pool.query(
      `SELECT sp.id as profile_id, u.id as user_id, u.full_name, u.email, u.phone, u.role
       FROM staff_profiles sp
       JOIN users u ON sp.user_id = u.id
       WHERE sp.id IN (?)`,
      [staffArr]
    );

    if (contractors.length === 0) {
      return res.status(400).json({ success: false, message: 'Assigned contractor profile details not found.' });
    }

    const dispatcher = require('../services/notification.service');
    let sentCount = 0;

    const jNum = wo.job_number || `#${id}`;
    const pAddr = wo.property_address || '';
    const missingDesc = !hasMedia && !hasReport ? 'proof photos & work completion report' : !hasMedia ? 'completion proof photos' : 'work completion report';

    for (const c of contractors) {
      const msg = `Nexus FMS Reminder: Hi ${c.full_name}, please upload your ${missingDesc} for Job ${jNum} (${pAddr}). Please update via your My Work Orders portal as soon as possible.`;
      const actionUrl = `/maintenance/my-tasks?jobId=${id}`;

      if (c.phone) {
        await dispatcher.dispatch({
          recipientUserId: c.user_id,
          recipientRole: 'MAINTENANCE_STAFF',
          type: 'CONTRACTOR_PHOTO_REMINDER',
          title: `Reminder: Upload Photos/Report for Job ${jNum}`,
          messageTemplate: msg,
          structuredData: { job_number: jNum, address: pAddr },
          channels: ['SMS', 'IN_APP'],
          contactPhone: c.phone,
          actionUrl,
        }).catch(e => console.warn(`[remindContractor] Failed to notify ${c.full_name}:`, e.message));
        sentCount++;
      } else {
        await dispatcher.dispatch({
          recipientUserId: c.user_id,
          recipientRole: 'MAINTENANCE_STAFF',
          type: 'CONTRACTOR_PHOTO_REMINDER',
          title: `Reminder: Upload Photos/Report for Job ${jNum}`,
          messageTemplate: msg,
          structuredData: { job_number: jNum, address: pAddr },
          channels: ['IN_APP'],
          actionUrl,
        }).catch(e => console.warn(`[remindContractor] In-app notification error:`, e.message));
        sentCount++;
      }
    }

    // Update work_orders reminder tracking
    await pool.query(
      `UPDATE work_orders SET 
        contractor_reminder_active = 1,
        last_contractor_reminder_at = NOW(),
        contractor_reminder_count = IFNULL(contractor_reminder_count, 0) + 1
       WHERE id = ?`,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: `Reminder sent to ${contractors.map(c => c.full_name).join(', ')} via SMS and daily reminder active.`,
      data: {
        remindedContractors: contractors.map(c => ({ name: c.full_name, phone: c.phone })),
        reminderCount: (wo.contractor_reminder_count || 0) + 1,
      }
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Tick/untick or update job checklist tasks (Admin, Office Team & Assigned Technicians)
// @route   PUT /api/v1/jobs/:id/tasks
// @access  Private (Office Admin, Office Team & Maintenance Staff)
const updateJobTasks = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query(
      'SELECT id, assigned_staff_id, assigned_staff_ids, job_tasks, description FROM work_orders WHERE id = ?',
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: `Work order not found with ID ${id}` });
    }

    const wo = rows[0];
    if (req.user && req.user.role === 'MAINTENANCE_STAFF') {
      const [userStaffProfile] = await pool.query('SELECT id FROM staff_profiles WHERE user_id = ?', [req.user.id]);
      const currentStaffProfileId = userStaffProfile.length > 0 ? userStaffProfile[0].id : null;
      if (!currentStaffProfileId || !isStaffAssignedToJob(currentStaffProfileId, wo.assigned_staff_id, wo.assigned_staff_ids)) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden. You can only update checklist tasks for work orders assigned to you.',
        });
      }
    }

    const rawTasks = req.body.job_tasks !== undefined ? req.body.job_tasks : req.body.jobTasks;
    const normalized = normalizeJobTasks(rawTasks);
    const actorName = req.user?.full_name || req.user?.email || 'Technician';
    const nowIso = new Date().toISOString();
    const stamped = normalized.map((t) => ({
      ...t,
      completedAt: t.completed ? (t.completedAt || nowIso) : null,
      completedBy: t.completed ? (t.completedBy || actorName) : null,
    }));

    const tasksJson = stamped.length > 0 ? JSON.stringify(stamped) : null;
    await pool.query('UPDATE work_orders SET job_tasks = ? WHERE id = ?', [tasksJson, id]);

    return res.status(200).json({
      success: true,
      message: 'Job tasks updated successfully.',
      data: { id: Number(id), jobTasks: stamped },
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Get Google Review SMS tracking & audit history for a work order
// @route   GET /api/v1/jobs/:id/review-tracking
// @access  Private (Office Admin Only)
const getJobReviewTracking = async (req, res, next) => {
  try {
    if (!req.user || !['OFFICE_ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden. Only Office Admin can view Google Review tracking status.',
      });
    }

    const workOrderId = parseInt(req.params.id, 10);
    if (!workOrderId || Number.isNaN(workOrderId)) {
      return res.status(400).json({ success: false, message: 'Invalid work order ID.' });
    }

    const data = await GoogleReviewTrackingService.getWorkOrderReviewTracking(workOrderId);
    return res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Admin sets Google Review status (REVIEW_SUBMITTED, STOP_REMINDERS, PENDING)
// @route   PUT /api/v1/jobs/:id/review-status
// @access  Private (Office Admin Only)
const updateJobReviewStatus = async (req, res, next) => {
  try {
    if (!req.user || !['OFFICE_ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden. Only Office Admin can update Google Review tracking status.',
      });
    }

    const workOrderId = parseInt(req.params.id, 10);
    if (!workOrderId || Number.isNaN(workOrderId)) {
      return res.status(400).json({ success: false, message: 'Invalid work order ID.' });
    }

    const reviewStatus = req.body.review_status !== undefined ? req.body.review_status : req.body.reviewStatus;
    const notes = req.body.notes !== undefined
      ? req.body.notes
      : (req.body.admin_notes !== undefined ? req.body.admin_notes : req.body.adminNotes);

    if (!reviewStatus || typeof reviewStatus !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'review_status is required (REVIEW_SUBMITTED, STOP_REMINDERS, or PENDING).',
      });
    }

    const updated = await GoogleReviewTrackingService.updateAdminReviewStatus(workOrderId, {
      reviewStatus: reviewStatus.trim(),
      actorUserId: req.user?.id || null,
      actorRole: req.user?.role || 'OFFICE_ADMIN',
      notes: typeof notes === 'string' ? notes.trim() : null,
    });

    return res.status(200).json({
      success: true,
      message: `Google Review tracking status updated to '${updated.review_status}'.`,
      data: updated,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, message: err.message });
    }
    next(err);
  }
};

module.exports = {
  remindContractorPhotosReport,
  updateJobTasks,
  getJobReviewTracking,
  updateJobReviewStatus,
  getJobs,
  getJobById,
  createJob,
  moveJobStage,
  updateJobStatus,
  deleteJob,
  cancelJob,
  getAssignmentHistory,
  resendQuoteRequest,
  resendBookingRequest,
  bulkSendReminders,
  sendQuoteToManager,
  formatJobTitle,
};

