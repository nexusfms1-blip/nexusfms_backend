const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const notificationService = require('../services/notification.service');
const { uploadMediaFile } = require('../services/cloudinary.service');
const { sendSms } = require('../services/notification/providers/sms.provider');
const { sendEmail } = require('../services/notification/providers/email.provider');
const { dispatchN8NWebhook } = require('../services/webhook.service');
const { normalizePhoneNumber } = require('../utils/phoneNormalizer');
const { normalizeStaffId } = require('../utils/staffId');

function generateDateRange(startStr, endStr) {
  if (!startStr || !endStr) return [];
  const dates = [];
  const curr = new Date(startStr);
  const end = new Date(endStr);
  if (isNaN(curr.getTime()) || isNaN(end.getTime())) return [];
  while (curr <= end) {
    dates.push(curr.toISOString().split('T')[0]);
    curr.setDate(curr.getDate() + 1);
  }
  return dates;
}

// @desc    Get all staff members / technicians
// @route   GET /api/v1/staff
// @access  Private (JWT Required)
const getStaff = async (req, res, next) => {
  try {
    const { search } = req.query;

    let sql = `
      SELECT 
        u.id as user_id,
        u.email,
        u.avatar_url,
        u.full_name as name,
        u.phone,
        u.role,
        u.is_active,
        sp.id as profile_id,
        sp.staff_code,
        sp.role_title,
        sp.color_hex,
        sp.working_days_json,
        sp.work_start_time,
        sp.work_end_time,
        sp.break_start_time,
        sp.break_end_time,
        sp.unavailable_dates_json,
        sp.kpi_score,
        sp.jobs_completed,
        sp.revisits,
        sp.home_address,
        sp.home_postcode,
        sp.duty_status,
        sp.created_at,
        sp.updated_at,
        COUNT(DISTINCT CASE WHEN w.pipeline_stage = 'Completed Jobs' THEN w.id END) as live_completed_jobs
      FROM users u
      LEFT JOIN staff_profiles sp ON u.id = sp.user_id
      LEFT JOIN work_orders w ON (w.assigned_staff_id = sp.id OR (w.assigned_staff_ids IS NOT NULL AND JSON_CONTAINS(w.assigned_staff_ids, CAST(sp.id AS CHAR), '$')))
      WHERE u.role = 'MAINTENANCE_STAFF'
        AND (u.is_active = 1 OR u.is_active IS NULL)
    `;

    const queryParams = [];

    if (search && search.trim() !== '') {
      const term = `%${search.trim()}%`;
      sql += ' AND (u.full_name LIKE ? OR u.email LIKE ? OR sp.staff_code LIKE ? OR sp.role_title LIKE ?)';
      queryParams.push(term, term, term, term);
    }

    sql += ' GROUP BY u.id, sp.id ORDER BY live_completed_jobs DESC, sp.kpi_score DESC, u.created_at DESC';

    const [rows] = await pool.query(sql, queryParams);

    const formattedStaff = rows.map(r => {
      const actualCompleted = Math.max(r.live_completed_jobs || 0, r.jobs_completed || 0);
      const computedKpi = r.kpi_score > 0 ? r.kpi_score : (actualCompleted * 100);
      const computedRating = actualCompleted > 0 ? 4.9 : 0.0;
      const computedRevisitRate = actualCompleted > 0 ? Math.round(((r.revisits || 0) / actualCompleted) * 100) : 0;

      return {
        id: r.profile_id ? `stf-${r.profile_id}` : `usr-${r.user_id}`,
        profileId: r.profile_id,
        userId: r.user_id,
        staffCode: r.staff_code || `STF-${100 + r.user_id}`,
        name: r.name,
        email: r.email,
        avatarUrl: r.avatar_url || '',
        phone: r.phone || '',
        role: r.role_title || 'Maintenance Specialist',
        color: r.color_hex || '#009bf2',
        workingDays: r.working_days_json || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        workingHours: {
          start: r.work_start_time ? String(r.work_start_time).substring(0, 5) : '08:00',
          end: r.work_end_time ? String(r.work_end_time).substring(0, 5) : '17:00',
        },
        breakTime: {
          start: r.break_start_time ? String(r.break_start_time).substring(0, 5) : '12:00',
          end: r.break_end_time ? String(r.break_end_time).substring(0, 5) : '13:00',
        },
        unavailable: r.unavailable_dates_json || [],
        kpiScore: computedKpi,
        jobsCompleted: actualCompleted,
        rating: computedRating,
        revisits: r.revisits || 0,
        revisitRate: computedRevisitRate,
        homeAddress: r.home_address || '',
        home_address: r.home_address || '',
        homePostcode: r.home_postcode || '',
        home_postcode: r.home_postcode || '',
        dutyStatus: r.duty_status || 'AVAILABLE',
      };
    });

    res.status(200).json({
      success: true,
      count: formattedStaff.length,
      data: formattedStaff,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Get single staff member by ID
// @route   GET /api/v1/staff/:id
// @access  Private (JWT Required)
const getStaffById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const strId = String(id);

    let rows;
    if (strId.startsWith('stf-')) {
      const cleanId = strId.replace('stf-', '');
      [rows] = await pool.query(
        `SELECT 
          u.id as user_id, u.email, u.avatar_url, u.full_name as name, u.phone, u.role, u.is_active,
          sp.id as profile_id, sp.staff_code, sp.role_title, sp.color_hex,
          sp.working_days_json, sp.work_start_time, sp.work_end_time,
          sp.break_start_time, sp.break_end_time, sp.unavailable_dates_json,
          sp.kpi_score, sp.jobs_completed, sp.revisits,
          sp.home_address, sp.home_postcode, sp.duty_status
        FROM staff_profiles sp
        JOIN users u ON u.id = sp.user_id
        WHERE sp.id = ?`,
        [cleanId]
      );
    } else if (strId.startsWith('usr-')) {
      const cleanId = strId.replace('usr-', '');
      [rows] = await pool.query(
        `SELECT 
          u.id as user_id, u.email, u.avatar_url, u.full_name as name, u.phone, u.role, u.is_active,
          sp.id as profile_id, sp.staff_code, sp.role_title, sp.color_hex,
          sp.working_days_json, sp.work_start_time, sp.work_end_time,
          sp.break_start_time, sp.break_end_time, sp.unavailable_dates_json,
          sp.kpi_score, sp.jobs_completed, sp.revisits,
          sp.home_address, sp.home_postcode, sp.duty_status
        FROM users u
        LEFT JOIN staff_profiles sp ON u.id = sp.user_id
        WHERE u.id = ?`,
        [cleanId]
      );
    } else {
      [rows] = await pool.query(
        `SELECT 
          u.id as user_id, u.email, u.avatar_url, u.full_name as name, u.phone, u.role, u.is_active,
          sp.id as profile_id, sp.staff_code, sp.role_title, sp.color_hex,
          sp.working_days_json, sp.work_start_time, sp.work_end_time,
          sp.break_start_time, sp.break_end_time, sp.unavailable_dates_json,
          sp.kpi_score, sp.jobs_completed, sp.revisits,
          sp.home_address, sp.home_postcode, sp.duty_status
        FROM staff_profiles sp
        JOIN users u ON u.id = sp.user_id
        WHERE sp.id = ?`,
        [id]
      );
      if (rows.length === 0) {
        [rows] = await pool.query(
          `SELECT 
            u.id as user_id, u.email, u.avatar_url, u.full_name as name, u.phone, u.role, u.is_active,
            sp.id as profile_id, sp.staff_code, sp.role_title, sp.color_hex,
            sp.working_days_json, sp.work_start_time, sp.work_end_time,
            sp.break_start_time, sp.break_end_time, sp.unavailable_dates_json,
            sp.kpi_score, sp.jobs_completed, sp.revisits,
            sp.home_address, sp.home_postcode, sp.duty_status
          FROM users u
          LEFT JOIN staff_profiles sp ON u.id = sp.user_id
          WHERE u.id = ?`,
          [id]
        );
      }
    }

    if (!rows || rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Staff profile not found with ID ${id}`,
      });
    }

    const r = rows[0];
    const staffObj = {
      id: r.profile_id ? `stf-${r.profile_id}` : `usr-${r.user_id}`,
      profileId: r.profile_id,
      userId: r.user_id,
      staffCode: r.staff_code || `STF-${100 + r.user_id}`,
      name: r.name,
      email: r.email,
      avatarUrl: r.avatar_url || '',
      phone: r.phone || '',
      role: r.role_title || 'Maintenance Specialist',
      color: r.color_hex || '#009bf2',
      workingDays: r.working_days_json || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      workingHours: {
        start: r.work_start_time ? String(r.work_start_time).substring(0, 5) : '08:00',
        end: r.work_end_time ? String(r.work_end_time).substring(0, 5) : '17:00',
      },
      breakTime: {
        start: r.break_start_time ? String(r.break_start_time).substring(0, 5) : '12:00',
        end: r.break_end_time ? String(r.break_end_time).substring(0, 5) : '13:00',
      },
      unavailable: r.unavailable_dates_json || [],
      kpiScore: r.kpi_score || 0,
      jobsCompleted: r.jobs_completed || 0,
      revisits: r.revisits || 0,
      homeAddress: r.home_address || '',
      home_address: r.home_address || '',
      homePostcode: r.home_postcode || '',
      home_postcode: r.home_postcode || '',
      dutyStatus: r.dutyStatus || r.duty_status || 'AVAILABLE',
    };

    res.status(200).json({
      success: true,
      data: staffObj,
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Create new staff / technician profile
// @route   POST /api/v1/staff
// @access  Private (Office Admin Only)
const createStaff = async (req, res, next) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const {
      full_name, name, email, phone, role, role_title, color,
      workingDays, startTime, endTime, breakStartTime, breakEndTime,
      leaveFrom, leaveTo, unavailableDates, password
    } = req.body;

    const staffName = (full_name || name || '').trim();
    const rawPhone = (phone || '').trim();
    const staffPhone = normalizePhoneNumber(rawPhone);
    const staffRoleTitle = (role_title || role || 'Maintenance Technician').trim();

    if (!staffName) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({
        success: false,
        message: 'Validation Error: Staff Full Name is required.',
      });
    }

    if (!staffPhone) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({
        success: false,
        message: 'Validation Error: Phone Number is required.',
      });
    }

    // Generate unique email if not provided
    const staffEmail = (email && email.trim() !== '')
      ? email.trim().toLowerCase()
      : `tech.${Date.now()}@nexusfms.com`;

    // Hash provided password or default for new technician account
    const salt = await bcrypt.genSalt(10);
    const plainPassword = (password && password.trim() !== '') ? password.trim() : 'Password123!';
    const passwordHash = await bcrypt.hash(plainPassword, salt);

    let avatarPath = req.body.avatarUrl || req.body.avatar_url || null;
    if (req.file) {
      const upRes = await uploadMediaFile(req.file, 'avatars');
      avatarPath = upRes?.url || `/uploads/${req.file.filename}`;
    }

    // 1. Create User
    const [userResult] = await connection.query(
      'INSERT INTO users (email, password_hash, full_name, role, phone, avatar_url, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [staffEmail, passwordHash, staffName, 'MAINTENANCE_STAFF', staffPhone, avatarPath, 1]
    );

    const userId = userResult.insertId;
    const staffCode = `STF-${100 + userId}`;
    const staffColor = color || '#009bf2';

    let daysArray = workingDays;
    if (typeof daysArray === 'string') {
      try {
        daysArray = JSON.parse(daysArray);
      } catch (e) {
        daysArray = daysArray.split(',').map(d => d.trim());
      }
    }
    const daysJson = JSON.stringify(daysArray || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

    // Break & Leave configuration
    const breakStart = breakStartTime || '12:00:00';
    const breakEnd = breakEndTime || '13:00:00';

    let unavailJson = null;
    if (leaveFrom && leaveTo) {
      const dateList = generateDateRange(leaveFrom, leaveTo);
      if (dateList.length > 0) unavailJson = JSON.stringify(dateList);
    } else if (unavailableDates) {
      unavailJson = typeof unavailableDates === 'string' ? unavailableDates : JSON.stringify(unavailableDates);
    }

    // 2. Create Staff Profile
    const [profileResult] = await connection.query(
      `INSERT INTO staff_profiles 
        (user_id, staff_code, role_title, color_hex, working_days_json, work_start_time, work_end_time, break_start_time, break_end_time, unavailable_dates_json) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, staffCode, staffRoleTitle, staffColor, daysJson, startTime || '08:00:00', endTime || '17:00:00', breakStart, breakEnd, unavailJson]
    );

    const profileId = profileResult.insertId;

    await connection.commit();
    connection.release();

    // 1. Notify Admins in-app
    try {
      const [adminRows] = await pool.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
      for (const admin of adminRows) {
        await notificationService.createNotification({
          recipientUserId: admin.id,
          type: 'NEW_STAFF',
          title: 'New Staff Member Added',
          message: `Technician "${staffName}" has been added to the system.`,
          relatedEntityType: 'staff_profiles',
          relatedEntityId: profileId,
          actionUrl: '/admin/staff',
          skipWebhook: true,
        });
      }
    } catch (notifErr) {
      console.error('[Notification] Failed to notify on staff creation:', notifErr);
    }

    // 2. Notify the newly registered Technician via SMS and Email with login credentials & direct portal link
    try {
      const frontendBase = (process.env.FRONTEND_URL || process.env.VITE_PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || 'https://nexus-fms.netlify.app').replace(/\/$/, '');
      const portalUrl = `${frontendBase}/maintenance/my-tasks`;
      const techSms = `Hello ${staffName}, welcome to Nexus FMS! Your technician account has been created.\nStaff ID: ${staffCode}\nPortal: ${portalUrl}\nEmail: ${staffEmail}\nPassword: ${plainPassword}\nPlease log in to view and manage your assigned tasks.`;
      const techEmailSubject = 'Welcome to Nexus FMS - Technician Account Details';
      const techEmailBody = `Hello ${staffName},\n\nYour Nexus FMS Maintenance Technician account has been created successfully!\n\nStaff ID: ${staffCode}\nDesignation: ${staffRoleTitle}\nPortal Link: ${portalUrl}\nEmail / Username: ${staffEmail}\nPassword: ${plainPassword}\n\nPlease log in to the Technician Portal to view and manage your assigned maintenance work orders.\n\nThank you,\nNexus FMS Operations Team`;

      // Dispatch SMS directly via sms provider (forwards to N8N_SMS_WEBHOOK_URL)
      if (staffPhone) {
        sendSms({ to: staffPhone, message: techSms }).catch(err => {
          console.warn('[StaffRegistration] SMS delivery warning:', err.message);
        });
      }

      // Dispatch Email directly via email provider if email is provided
      if (staffEmail) {
        sendEmail({ to: staffEmail, subject: techEmailSubject, body: techEmailBody }).catch(err => {
          console.warn('[StaffRegistration] Email delivery warning:', err.message);
        });
      }

      // Create In-App Welcome Notification for the new technician user
      await notificationService.createNotification({
        recipientUserId: userId,
        recipientRole: 'MAINTENANCE_STAFF',
        type: 'WELCOME_STAFF',
        title: 'Welcome to Nexus FMS',
        message: `Welcome to the team, ${staffName}! Your technician portal is active.`,
        relatedEntityType: 'staff_profiles',
        relatedEntityId: profileId,
        actionUrl: '/maintenance/my-tasks',
        skipWebhook: true,
      }).catch(err => console.warn('[StaffRegistration] In-app notification warning:', err.message));

      // Dispatch N8N Webhook for STAFF_REGISTRATION event
      dispatchN8NWebhook('STAFF_REGISTRATION', {
        event: 'STAFF_REGISTRATION',
        type: 'STAFF_REGISTRATION',
        technicianId: profileId,
        userId: userId,
        staffCode: staffCode,
        name: staffName,
        technicianName: staffName,
        recipientName: staffName,
        phone: staffPhone,
        contactPhone: staffPhone,
        technicianPhone: staffPhone,
        to: staffPhone,
        email: staffEmail,
        contactEmail: staffEmail,
        technicianEmail: staffEmail,
        password: plainPassword,
        roleTitle: staffRoleTitle,
        actionUrl: portalUrl,
        portalUrl: portalUrl,
        subject: techEmailSubject,
        message: techSms,
        emailBody: techEmailBody,
      }).catch(err => {
        console.warn('[StaffRegistration] N8N Webhook dispatch warning:', err.message);
      });
    } catch (techMsgErr) {
      console.warn('[StaffRegistration] Notification dispatch error:', techMsgErr.message);
    }

    res.status(201).json({
      success: true,
      message: 'Staff member created successfully.',
      data: {
        id: `stf-${profileId}`,
        profileId: profileId,
        userId: userId,
        staffCode: staffCode,
        name: staffName,
        email: staffEmail,
        phone: staffPhone,
        role: staffRoleTitle,
        color: staffColor,
      },
    });
  } catch (err) {
    await connection.rollback();
    connection.release();
    next(err);
  }
};

// @desc    Update staff profile
// @route   PUT /api/v1/staff/:id
// @access  Private (Office Admin Only)
const updateStaff = async (req, res, next) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const strId = String(id);
    const {
      full_name, name, phone, email, avatarUrl, avatar_url, role, role_title, color,
      workingDays, startTime, endTime, breakStartTime, break_start_time, breakEndTime, break_end_time,
      leaveFrom, leaveTo, clearLeave, unavailableDates, unavailable_dates,
      password, home_address, homeAddress, home_postcode, homePostcode, dutyStatus, duty_status
    } = req.body;

    let existing;
    if (strId.startsWith('stf-')) {
      const cleanId = strId.replace('stf-', '');
      [existing] = await connection.query(
        'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.id = ?',
        [cleanId]
      );
    } else if (strId.startsWith('usr-')) {
      const cleanId = strId.replace('usr-', '');
      [existing] = await connection.query(
        'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.user_id = ?',
        [cleanId]
      );
    } else {
      [existing] = await connection.query(
        'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.id = ?',
        [id]
      );
      if (existing.length === 0) {
        [existing] = await connection.query(
          'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.user_id = ?',
          [id]
        );
      }
    }

    if (!existing || existing.length === 0) {
      connection.release();
      return res.status(404).json({
        success: false,
        message: `Staff profile not found with ID ${id}`,
      });
    }

    // Authorization Check: User can update if they are an admin or if it is their own profile
    const isSelf = existing[0].user_id === req.user.id;
    const isAdmin = req.user.role === 'OFFICE_ADMIN';
    if (!isAdmin && !isSelf) {
      connection.release();
      return res.status(403).json({
        success: false,
        message: 'Forbidden. You are not authorized to update this profile.'
      });
    }

    const profileId = existing[0].profile_id;
    const userId = existing[0].user_id;
    const staffName = (full_name || name || '').trim();
    const rawPhone = (phone || '').trim();
    const staffPhone = rawPhone ? normalizePhoneNumber(rawPhone) : '';
    const staffEmail = (email || '').trim().toLowerCase();

    // Prevent duplicate email constraint crash if updated email belongs to someone else
    if (staffEmail) {
      const [emailCheck] = await connection.query(
        'SELECT id FROM users WHERE email = ? AND id != ?',
        [staffEmail, userId]
      );
      if (emailCheck.length > 0) {
        connection.release();
        return res.status(400).json({
          success: false,
          message: `The email '${staffEmail}' is already used by another account. Please choose a different email.`
        });
      }
    }

    await connection.beginTransaction();

    let staffAvatar = (avatarUrl !== undefined || avatar_url !== undefined) ? (avatarUrl || avatar_url || '') : null;
    if (req.file) {
      const upRes = await uploadMediaFile(req.file, 'avatars');
      staffAvatar = upRes?.url || `/uploads/${req.file.filename}`;
    }
    const staffRoleTitle = (role_title || role || 'Maintenance Technician').trim();

    if (staffName) {
      await connection.query(
        `UPDATE users SET 
          full_name = ?, 
          phone = ?, 
          email = COALESCE(NULLIF(?, ''), email),
          avatar_url = CASE WHEN ? IS NOT NULL THEN NULLIF(?, '') ELSE avatar_url END
         WHERE id = ?`,
        [staffName, staffPhone, staffEmail, staffAvatar, staffAvatar, userId]
      );
    }

    if (password && password.trim() !== '') {
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(password.trim(), salt);
      await connection.query(
        'UPDATE users SET password_hash = ? WHERE id = ?',
        [hashedPassword, userId]
      );
    }

    let daysArray = workingDays;
    if (typeof daysArray === 'string') {
      try {
        daysArray = JSON.parse(daysArray);
      } catch (e) {
        daysArray = daysArray.split(',').map(d => d.trim());
      }
    }
    const daysJson = daysArray ? JSON.stringify(daysArray) : null;
    const staffHomeAddress = home_address || homeAddress || null;
    const staffHomePostcode = home_postcode || homePostcode || null;
    const staffDutyStatus = dutyStatus || duty_status || null;
    const breakStart = breakStartTime || break_start_time || null;
    const breakEnd = breakEndTime || break_end_time || null;

    let hasLeaveUpdate = false;
    let finalUnavailJson = null;

    if (clearLeave === 'true' || clearLeave === true) {
      hasLeaveUpdate = true;
      finalUnavailJson = null;
    } else if (leaveFrom && leaveTo) {
      hasLeaveUpdate = true;
      const dateList = generateDateRange(leaveFrom, leaveTo);
      finalUnavailJson = dateList.length > 0 ? JSON.stringify(dateList) : null;
    } else if (leaveTo) {
      hasLeaveUpdate = true;
      const todayStr = new Date().toISOString().split('T')[0];
      const dateList = generateDateRange(todayStr, leaveTo);
      finalUnavailJson = dateList.length > 0 ? JSON.stringify(dateList) : null;
    } else if (unavailableDates !== undefined || unavailable_dates !== undefined) {
      hasLeaveUpdate = true;
      const raw = unavailableDates !== undefined ? unavailableDates : unavailable_dates;
      finalUnavailJson = typeof raw === 'string' ? raw : JSON.stringify(raw);
    }

    // Guard: approved Annual Leave dates must never be removed from the Staff page.
    // Re-add any approved (current/future) leave days missing from the incoming block list.
    if (hasLeaveUpdate) {
      try {
        const [approvedLeaves] = await connection.query(
          `SELECT id, start_date, end_date, reason
           FROM staff_leave_requests
           WHERE staff_id = ? AND status = 'APPROVED' AND end_date >= CURDATE()`,
          [profileId]
        );

        if (approvedLeaves.length > 0) {
          let blocks = [];
          try { blocks = finalUnavailJson ? JSON.parse(finalUnavailJson) : []; } catch { blocks = []; }
          if (!Array.isArray(blocks)) blocks = [];

          const coveredDates = new Set(
            blocks
              .map((b) => (typeof b === 'string' ? b : (b && (b.isFullDay || !b.startTime) ? b.date : null)))
              .filter(Boolean)
          );

          for (const lv of approvedLeaves) {
            const start = String(lv.start_date).slice(0, 10);
            const end = String(lv.end_date).slice(0, 10);
            const guardDates = [];
            const cur = new Date(`${start}T00:00:00Z`);
            const last = new Date(`${end}T00:00:00Z`);
            while (cur <= last && guardDates.length <= 366) {
              guardDates.push(cur.toISOString().slice(0, 10));
              cur.setUTCDate(cur.getUTCDate() + 1);
            }
            for (const d of guardDates) {
              if (!coveredDates.has(d)) {
                blocks.push({
                  id: `annual-leave-${lv.id}-${d}`,
                  date: d,
                  isFullDay: true,
                  reason: lv.reason ? `Annual Leave: ${lv.reason}` : 'Annual Leave (Approved)',
                  leaveRequestId: lv.id,
                });
                coveredDates.add(d);
              }
            }
          }

          finalUnavailJson = blocks.length > 0 ? JSON.stringify(blocks) : null;
        }
      } catch (leaveGuardErr) {
        // If the annual leave table does not exist yet, skip the guard silently.
        if (leaveGuardErr.code !== 'ER_NO_SUCH_TABLE') throw leaveGuardErr;
      }
    }
    await connection.query(
      `UPDATE staff_profiles SET 
        role_title = COALESCE(?, role_title),
        color_hex = COALESCE(?, color_hex),
        working_days_json = COALESCE(?, working_days_json),
        work_start_time = COALESCE(?, work_start_time),
        work_end_time = COALESCE(?, work_end_time),
        break_start_time = COALESCE(?, break_start_time),
        break_end_time = COALESCE(?, break_end_time),
        home_address = CASE WHEN ? IS NOT NULL THEN ? ELSE home_address END,
        home_postcode = CASE WHEN ? IS NOT NULL THEN ? ELSE home_postcode END,
        duty_status = COALESCE(?, duty_status),
        unavailable_dates_json = CASE WHEN ? = 1 THEN ? ELSE unavailable_dates_json END
       WHERE id = ?`,
      [
        staffRoleTitle, color, daysJson, startTime, endTime,
        breakStart, breakEnd,
        staffHomeAddress, staffHomeAddress, staffHomePostcode, staffHomePostcode,
        staffDutyStatus,
        hasLeaveUpdate ? 1 : 0, finalUnavailJson,
        profileId
      ]
    );

    await connection.commit();
    connection.release();

    res.status(200).json({
      success: true,
      message: 'Staff profile updated successfully.',
    });
  } catch (err) {
    await connection.rollback();
    connection.release();
    next(err);
  }
};

// @desc    Delete staff profile & user account (Clean Cascade for Office Admin)
// @route   DELETE /api/v1/staff/:id
// @access  Private (Office Admin Only)
const deleteStaff = async (req, res, next) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const strId = String(id);

    let rows;
    if (strId.startsWith('stf-')) {
      const cleanId = strId.replace('stf-', '');
      [rows] = await connection.query(
        'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.id = ?',
        [cleanId]
      );
    } else if (strId.startsWith('usr-')) {
      const cleanId = strId.replace('usr-', '');
      [rows] = await connection.query(
        'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.user_id = ?',
        [cleanId]
      );
    } else {
      [rows] = await connection.query(
        'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.id = ?',
        [id]
      );
      if (rows.length === 0) {
        [rows] = await connection.query(
          'SELECT sp.id as profile_id, sp.user_id FROM staff_profiles sp WHERE sp.user_id = ?',
          [id]
        );
      }
    }

    if (!rows || rows.length === 0) {
      connection.release();
      return res.status(404).json({
        success: false,
        message: `Staff profile not found with ID ${id}`,
      });
    }

    const profileId = rows[0].profile_id;
    const userId = rows[0].user_id;

    await connection.beginTransaction();

    // SAFE ARCHIVAL / SOFT-DEACTIVATION (Data Integrity Protection):
    // Never hard-delete staff_job_completions, staff_completion_media, job_material_costs,
    // staff_profiles, or users when historical work exists — doing so destroys historical
    // visit reports, proof photos, and financial records (and triggers ON DELETE CASCADE).
    const [
      [[compCountRow]],
      [[mediaCountRow]],
      [[matCountRow]],
      [[woCountRow]],
      [[jalCountRow]],
    ] = await Promise.all([
      connection.query('SELECT COUNT(*) AS cnt FROM staff_job_completions WHERE staff_id = ?', [profileId]),
      connection.query(
        `SELECT COUNT(*) AS cnt FROM staff_completion_media m
         JOIN staff_job_completions c ON m.completion_id = c.id
         WHERE c.staff_id = ?`,
        [profileId]
      ),
      connection.query('SELECT COUNT(*) AS cnt FROM job_material_costs WHERE technician_id = ?', [profileId]).catch(() => [[{ cnt: 0 }]]),
      connection.query(
        'SELECT COUNT(*) AS cnt FROM work_orders WHERE assigned_staff_id = ? OR created_by = ?',
        [profileId, userId]
      ),
      connection.query('SELECT COUNT(*) AS cnt FROM job_assignment_logs WHERE staff_id = ?', [profileId]).catch(() => [[{ cnt: 0 }]]),
    ]);

    const hasHistoricalRecords =
      Number(compCountRow?.cnt || 0) > 0 ||
      Number(mediaCountRow?.cnt || 0) > 0 ||
      Number(matCountRow?.cnt || 0) > 0 ||
      Number(woCountRow?.cnt || 0) > 0 ||
      Number(jalCountRow?.cnt || 0) > 0;

    // 1. Always unassign from open/future non-completed work orders & pending booking preferences
    await connection.query(
      `UPDATE work_orders
       SET assigned_staff_id = NULL
       WHERE assigned_staff_id = ?
         AND (pipeline_stage IS NULL OR pipeline_stage NOT IN ('Completed Jobs', 'Invoiced', 'Invoice'))`,
      [profileId]
    );

    try {
      const targetProfileId = normalizeStaffId(profileId);
      const [openJobs] = await connection.query(
        `SELECT id, assigned_staff_ids FROM work_orders
         WHERE assigned_staff_ids IS NOT NULL
           AND (pipeline_stage IS NULL OR pipeline_stage NOT IN ('Completed Jobs', 'Invoiced', 'Invoice'))`
      );
      for (const j of openJobs) {
        let ids = [];
        try {
          ids = typeof j.assigned_staff_ids === 'string' ? JSON.parse(j.assigned_staff_ids) : j.assigned_staff_ids;
        } catch (e) { }
        if (Array.isArray(ids) && ids.some(x => normalizeStaffId(x) === targetProfileId)) {
          const updatedIds = ids.filter(x => normalizeStaffId(x) !== targetProfileId);
          await connection.query('UPDATE work_orders SET assigned_staff_ids = ? WHERE id = ?', [
            updatedIds.length > 0 ? JSON.stringify(updatedIds) : null,
            j.id
          ]);
        }
      }
    } catch (jsonErr) {
      console.warn('[deleteStaff] assigned_staff_ids cleanup skipped:', jsonErr.message);
    }

    await connection.query(
      'UPDATE booking_requests SET assignment_preference_staff_id = NULL WHERE assignment_preference_staff_id = ?',
      [profileId]
    );

    if (hasHistoricalRecords) {
      // Soft-deactivate account so login is blocked (authenticateToken checks is_active) and
      // staff is hidden from active dispatch, while preserving 100% of historical reports,
      // photos, material costs, job assignments, and technician identity.
      await connection.query('UPDATE users SET is_active = 0 WHERE id = ?', [userId]);
      await connection.commit();
      connection.release();

      return res.status(200).json({
        success: true,
        archived: true,
        message: `Staff member ID ${id} has been deactivated and archived. All historical reports, photos, and job records have been preserved.`,
      });
    }

    // Only hard-delete if the staff member has ZERO historical work, reports, photos, or logs
    try {
      await connection.query('DELETE FROM notifications WHERE user_id = ?', [userId]);
    } catch (notifErr) { }
    await connection.query('DELETE FROM staff_profiles WHERE id = ?', [profileId]);
    await connection.query('DELETE FROM users WHERE id = ?', [userId]);

    await connection.commit();
    connection.release();

    res.status(200).json({
      success: true,
      archived: false,
      message: `Staff member ID ${id} and login account deleted successfully.`,
    });
  } catch (err) {
    try {
      await connection.rollback();
    } catch (rbErr) { }
    connection.release();
    next(err);
  }
};

// @desc    Save mobile app push notification token for logged-in user
// @route   PUT /api/v1/staff/push-token
// @access  Private (JWT Required)
const savePushToken = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { pushToken } = req.body;
    if (!pushToken || typeof pushToken !== 'string') {
      return res.status(400).json({ success: false, message: 'Valid pushToken is required' });
    }

    // Auto-ensure column exists in users table safely
    try {
      await pool.query('ALTER TABLE users ADD COLUMN push_token VARCHAR(255) DEFAULT NULL');
    } catch (colErr) {
      // Column already exists or already updated, safe to continue
    }

    await pool.query('UPDATE users SET push_token = ? WHERE id = ?', [pushToken.trim(), userId]);
    return res.status(200).json({
      success: true,
      message: 'Mobile push notification token registered successfully.',
    });
  } catch (err) {
    console.error('[savePushToken] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to save push token' });
  }
};

module.exports = {
  getStaff,
  getStaffById,
  createStaff,
  updateStaff,
  deleteStaff,
  savePushToken,
};

