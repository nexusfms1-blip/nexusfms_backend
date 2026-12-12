const { pool } = require('../config/db');
const notificationService = require('../services/notification.service');

const DEFAULT_ANNUAL_LEAVE_ALLOWANCE = 28;

const isMigrationMissingError = (err) => {
  if (!err) return false;
  const code = err.code || '';
  const msg = String(err.message || '');
  return (
    code === 'ER_NO_SUCH_TABLE' ||
    code === 'ER_BAD_FIELD_ERROR' ||
    msg.includes("staff_leave_requests") && msg.includes("doesn't exist") ||
    msg.includes('annual_leave_allowance')
  );
};

const handleMigrationMissing = (res) =>
  res.status(503).json({
    success: false,
    migrationRequired: true,
    message:
      'Annual Leave database tables are not yet initialized. Please run scripts/migrate-annual-leave.sql after approval.',
  });

const isValidDateStr = (val) => typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());

/**
 * Generates an inclusive array of YYYY-MM-DD strings between startDate and endDate.
 */
const expandDateRange = (startStr, endStr) => {
  const dates = [];
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  const curr = new Date(Date.UTC(sy, sm - 1, sd));
  const end = new Date(Date.UTC(ey, em - 1, ed));

  while (curr <= end && dates.length <= 366) {
    const yyyy = curr.getUTCFullYear();
    const mm = String(curr.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(curr.getUTCDate()).padStart(2, '0');
    dates.push(`${yyyy}-${mm}-${dd}`);
    curr.setUTCDate(curr.getUTCDate() + 1);
  }
  return dates;
};

/**
 * Calculates requested leave days between startStr and endStr (inclusive).
 * Counts Mon-Fri weekdays; if the selected range falls exclusively on a weekend,
 * falls back to counting the selected calendar days so weekend-shift staff are supported.
 */
const calculateLeaveDays = (startStr, endStr) => {
  const allDates = expandDateRange(startStr, endStr);
  if (allDates.length === 0) return 0;

  let weekdays = 0;
  for (const dStr of allDates) {
    const [y, m, d] = dStr.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun, 6=Sat
    if (dow !== 0 && dow !== 6) weekdays++;
  }
  return weekdays > 0 ? weekdays : allDates.length;
};

const formatDateOnly = (val) => {
  if (!val) return null;
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const yyyy = val.getFullYear();
    const mm = String(val.getMonth() + 1).padStart(2, '0');
    const dd = String(val.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  return String(val).slice(0, 10);
};

const parseUnavailableDates = (raw) => {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const formatLeaveRow = (r) => ({
  id: r.id,
  staffId: r.staff_id,
  userId: r.user_id,
  staffName: r.staff_name || 'Staff Member',
  staffCode: r.staff_code || null,
  staffRole: r.staff_role || null,
  leaveYear: Number(r.leave_year),
  startDate: formatDateOnly(r.start_date),
  endDate: formatDateOnly(r.end_date),
  daysRequested: Number(r.days_requested || 0),
  reason: r.reason || '',
  status: r.status || 'PENDING',
  reviewedBy: r.reviewed_by || null,
  reviewedByName: r.reviewed_by_name || null,
  reviewedAt: r.reviewed_at || null,
  reviewNotes: r.review_notes || '',
  createdAt: r.created_at || null,
});

const resolveStaffProfileForUser = async (userId) => {
  const [rows] = await pool.query(
    `SELECT sp.id, sp.user_id, sp.staff_code, sp.annual_leave_allowance, u.full_name, u.role
     FROM staff_profiles sp
     JOIN users u ON sp.user_id = u.id
     WHERE sp.user_id = ?
     LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
};

const computeStaffBalance = async (connOrPool, staffId, year, allowanceOverride = null) => {
  let allowance = allowanceOverride;
  if (allowance === null || allowance === undefined) {
    const [spRows] = await connOrPool.query(
      'SELECT annual_leave_allowance FROM staff_profiles WHERE id = ? LIMIT 1',
      [staffId]
    );
    allowance = spRows.length > 0 && spRows[0].annual_leave_allowance !== null
      ? Number(spRows[0].annual_leave_allowance)
      : DEFAULT_ANNUAL_LEAVE_ALLOWANCE;
  }

  const [aggRows] = await connOrPool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN days_requested ELSE 0 END), 0) AS approved_days,
       COALESCE(SUM(CASE WHEN status = 'PENDING' THEN days_requested ELSE 0 END), 0) AS pending_days
     FROM staff_leave_requests
     WHERE staff_id = ? AND leave_year = ?`,
    [staffId, year]
  );

  const approvedDays = Number(aggRows[0]?.approved_days || 0);
  const pendingDays = Number(aggRows[0]?.pending_days || 0);
  const remainingDays = Math.max(0, Number((allowance - approvedDays).toFixed(1)));
  const availableAfterPending = Math.max(0, Number((allowance - approvedDays - pendingDays).toFixed(1)));

  return {
    year,
    allowanceDays: Number(allowance),
    approvedDays,
    pendingDays,
    remainingDays,
    availableAfterPending,
  };
};

// @desc    Get logged-in staff member's annual leave balance & request history
// @route   GET /api/v1/leave/my-summary
// @access  Private (MAINTENANCE_STAFF, OFFICE_TEAM, OFFICE_ADMIN, SUPER_ADMIN)
const getMyLeaveSummary = async (req, res, next) => {
  try {
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const profile = await resolveStaffProfileForUser(req.user.id);

    if (!profile) {
      return res.status(200).json({
        success: true,
        data: {
          hasStaffProfile: false,
          year,
          allowanceDays: DEFAULT_ANNUAL_LEAVE_ALLOWANCE,
          approvedDays: 0,
          pendingDays: 0,
          remainingDays: DEFAULT_ANNUAL_LEAVE_ALLOWANCE,
          availableAfterPending: DEFAULT_ANNUAL_LEAVE_ALLOWANCE,
          requests: [],
        },
      });
    }

    const balance = await computeStaffBalance(pool, profile.id, year, profile.annual_leave_allowance);

    const [reqRows] = await pool.query(
      `SELECT r.*, u.full_name AS staff_name, sp.staff_code, u.role AS staff_role, rev.full_name AS reviewed_by_name
       FROM staff_leave_requests r
       JOIN staff_profiles sp ON r.staff_id = sp.id
       JOIN users u ON r.user_id = u.id
       LEFT JOIN users rev ON r.reviewed_by = rev.id
       WHERE r.staff_id = ? AND r.leave_year = ?
       ORDER BY r.created_at DESC, r.id DESC`,
      [profile.id, year]
    );

    res.status(200).json({
      success: true,
      data: {
        hasStaffProfile: true,
        staffId: profile.id,
        staffName: profile.full_name,
        staffCode: profile.staff_code,
        ...balance,
        requests: reqRows.map(formatLeaveRow),
      },
    });
  } catch (err) {
    if (isMigrationMissingError(err)) return handleMigrationMissing(res);
    next(err);
  }
};

// @desc    Submit a new annual leave request
// @route   POST /api/v1/leave/requests
// @access  Private (MAINTENANCE_STAFF, OFFICE_TEAM, OFFICE_ADMIN, SUPER_ADMIN)
const createLeaveRequest = async (req, res, next) => {
  try {
    const { startDate, endDate, reason } = req.body;
    const cleanStart = String(startDate || '').trim();
    const cleanEnd = String(endDate || '').trim();
    const cleanReason = String(reason || '').trim();

    if (!isValidDateStr(cleanStart) || !isValidDateStr(cleanEnd)) {
      return res.status(400).json({
        success: false,
        message: 'Valid startDate and endDate (YYYY-MM-DD) are required.',
      });
    }

    if (cleanEnd < cleanStart) {
      return res.status(400).json({
        success: false,
        message: 'End date cannot be earlier than start date.',
      });
    }

    const startYear = Number(cleanStart.slice(0, 4));
    const endYear = Number(cleanEnd.slice(0, 4));
    if (startYear !== endYear) {
      return res.status(400).json({
        success: false,
        message: 'Leave requests cannot span across two calendar years. Please submit separate requests per year.',
      });
    }

    const profile = await resolveStaffProfileForUser(req.user.id);
    if (!profile) {
      return res.status(400).json({
        success: false,
        message: 'No staff profile is associated with your account. Please ask an Admin to create your staff profile.',
      });
    }

    const daysRequested = calculateLeaveDays(cleanStart, cleanEnd);
    if (daysRequested <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Requested leave range must include at least 1 day.',
      });
    }

    // Overlap check against existing PENDING or APPROVED requests for this staff member
    const [overlaps] = await pool.query(
      `SELECT id, start_date, end_date, status
       FROM staff_leave_requests
       WHERE staff_id = ?
         AND status IN ('PENDING', 'APPROVED')
         AND start_date <= ?
         AND end_date >= ?
       LIMIT 1`,
      [profile.id, cleanEnd, cleanStart]
    );
    if (overlaps.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Overlapping leave request already exists (${formatDateOnly(overlaps[0].start_date)} to ${formatDateOnly(overlaps[0].end_date)}, status: ${overlaps[0].status}).`,
      });
    }

    // Balance check (allowance - approved - pending)
    const balance = await computeStaffBalance(pool, profile.id, startYear, profile.annual_leave_allowance);
    if (daysRequested > balance.availableAfterPending) {
      return res.status(400).json({
        success: false,
        message: `Insufficient annual leave balance. Requested ${daysRequested} day(s), but only ${balance.availableAfterPending} day(s) available (${balance.approvedDays} approved, ${balance.pendingDays} pending out of ${balance.allowanceDays}).`,
      });
    }

    const [insertRes] = await pool.query(
      `INSERT INTO staff_leave_requests
        (staff_id, user_id, leave_year, start_date, end_date, days_requested, reason, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
      [profile.id, req.user.id, startYear, cleanStart, cleanEnd, daysRequested, cleanReason || null]
    );

    // Non-blocking in-app notification to Office Admins
    (async () => {
      try {
        const [admins] = await pool.query("SELECT id FROM users WHERE role IN ('OFFICE_ADMIN', 'SUPER_ADMIN')");
        for (const admin of admins) {
          await notificationService.createNotification({
            recipientUserId: admin.id,
            recipientRole: 'OFFICE_ADMIN',
            type: 'LEAVE_REQUEST_SUBMITTED',
            title: `Annual Leave Request — ${profile.full_name}`,
            message: `${profile.full_name} requested ${daysRequested} day(s) of annual leave (${cleanStart} to ${cleanEnd}).`,
            relatedEntityType: 'staff_leave_requests',
            relatedEntityId: insertRes.insertId,
            actionUrl: '/admin/leave',
            channels: ['IN_APP'],
            skipWebhook: true,
          }).catch(() => { });
        }
      } catch { }
    })();

    const [createdRows] = await pool.query(
      `SELECT r.*, u.full_name AS staff_name, sp.staff_code, u.role AS staff_role
       FROM staff_leave_requests r
       JOIN staff_profiles sp ON r.staff_id = sp.id
       JOIN users u ON r.user_id = u.id
       WHERE r.id = ?`,
      [insertRes.insertId]
    );

    res.status(201).json({
      success: true,
      message: 'Annual leave request submitted and awaiting Admin approval.',
      data: formatLeaveRow(createdRows[0]),
    });
  } catch (err) {
    if (isMigrationMissingError(err)) return handleMigrationMissing(res);
    next(err);
  }
};

// @desc    Cancel own PENDING leave request
// @route   DELETE /api/v1/leave/requests/:id
// @access  Private (Owner or OFFICE_ADMIN)
const cancelMyLeaveRequest = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT * FROM staff_leave_requests WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Leave request not found.' });
    }

    const reqRow = rows[0];
    const isAdmin = ['OFFICE_ADMIN', 'SUPER_ADMIN'].includes(req.user.role);
    if (!isAdmin && Number(reqRow.user_id) !== Number(req.user.id)) {
      return res.status(403).json({ success: false, message: 'Forbidden. You can only cancel your own leave requests.' });
    }

    if (reqRow.status !== 'PENDING') {
      return res.status(400).json({
        success: false,
        message: `Only PENDING leave requests can be cancelled (current status: ${reqRow.status}).`,
      });
    }

    await pool.query("UPDATE staff_leave_requests SET status = 'CANCELLED' WHERE id = ?", [id]);
    res.status(200).json({ success: true, message: 'Leave request cancelled.' });
  } catch (err) {
    if (isMigrationMissingError(err)) return handleMigrationMissing(res);
    next(err);
  }
};

// @desc    Admin overview: all leave requests + all staff leave balances for a year
// @route   GET /api/v1/leave/requests
// @access  Private (OFFICE_ADMIN, SUPER_ADMIN)
const getAllLeaveRequests = async (req, res, next) => {
  try {
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();

    let sql = `
      SELECT r.*, u.full_name AS staff_name, sp.staff_code, u.role AS staff_role, rev.full_name AS reviewed_by_name
      FROM staff_leave_requests r
      JOIN staff_profiles sp ON r.staff_id = sp.id
      JOIN users u ON r.user_id = u.id
      LEFT JOIN users rev ON r.reviewed_by = rev.id
      WHERE r.leave_year = ?
    `;
    const params = [year];
    if (['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(statusFilter)) {
      sql += ' AND r.status = ?';
      params.push(statusFilter);
    }
    sql += " ORDER BY FIELD(r.status, 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'), r.start_date ASC, r.id DESC";

    const [requestRows] = await pool.query(sql, params);

    const [staffRows] = await pool.query(
      `SELECT sp.id AS staff_id, sp.user_id, sp.staff_code, sp.role_title, sp.annual_leave_allowance,
              u.full_name, u.email, u.role, u.is_active,
              COALESCE(SUM(CASE WHEN lr.status = 'APPROVED' AND lr.leave_year = ? THEN lr.days_requested ELSE 0 END), 0) AS approved_days,
              COALESCE(SUM(CASE WHEN lr.status = 'PENDING' AND lr.leave_year = ? THEN lr.days_requested ELSE 0 END), 0) AS pending_days
       FROM staff_profiles sp
       JOIN users u ON sp.user_id = u.id
       LEFT JOIN staff_leave_requests lr ON lr.staff_id = sp.id
       WHERE u.is_active = 1
       GROUP BY sp.id, sp.user_id, sp.staff_code, sp.role_title, sp.annual_leave_allowance, u.full_name, u.email, u.role, u.is_active
       ORDER BY u.full_name ASC`,
      [year, year]
    );

    const staffBalances = staffRows.map((s) => {
      const allowance = s.annual_leave_allowance !== null && s.annual_leave_allowance !== undefined
        ? Number(s.annual_leave_allowance)
        : DEFAULT_ANNUAL_LEAVE_ALLOWANCE;
      const approved = Number(s.approved_days || 0);
      const pending = Number(s.pending_days || 0);
      return {
        staffId: s.staff_id,
        userId: s.user_id,
        staffCode: s.staff_code,
        staffName: s.full_name,
        email: s.email,
        role: s.role,
        roleTitle: s.role_title || 'Maintenance Technician',
        allowanceDays: allowance,
        approvedDays: approved,
        pendingDays: pending,
        remainingDays: Math.max(0, Number((allowance - approved).toFixed(1))),
      };
    });

    res.status(200).json({
      success: true,
      data: {
        year,
        requests: requestRows.map(formatLeaveRow),
        staffBalances,
      },
    });
  } catch (err) {
    if (isMigrationMissingError(err)) return handleMigrationMissing(res);
    next(err);
  }
};

// @desc    Admin sets/updates annual leave allowance for a staff member
// @route   PUT /api/v1/leave/allowance/:staffId
// @access  Private (OFFICE_ADMIN, SUPER_ADMIN)
const updateStaffLeaveAllowance = async (req, res, next) => {
  try {
    const staffId = parseInt(req.params.staffId, 10);
    const allowance = Number(req.body.allowanceDays);

    if (!staffId || Number.isNaN(allowance) || allowance < 0 || allowance > 365) {
      return res.status(400).json({
        success: false,
        message: 'Valid staffId and allowanceDays (between 0 and 365) are required.',
      });
    }

    const [existing] = await pool.query('SELECT id FROM staff_profiles WHERE id = ? LIMIT 1', [staffId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: `Staff profile not found (ID ${staffId}).` });
    }

    await pool.query(
      'UPDATE staff_profiles SET annual_leave_allowance = ? WHERE id = ?',
      [Number(allowance.toFixed(1)), staffId]
    );

    const year = parseInt(req.body.year, 10) || new Date().getFullYear();
    const updatedBalance = await computeStaffBalance(pool, staffId, year, allowance);

    res.status(200).json({
      success: true,
      message: `Annual leave allowance updated to ${allowance} day(s).`,
      data: {
        staffId,
        ...updatedBalance,
      },
    });
  } catch (err) {
    if (isMigrationMissingError(err)) return handleMigrationMissing(res);
    next(err);
  }
};

// @desc    Admin approves or rejects a PENDING leave request
// @route   PUT /api/v1/leave/requests/:id/review
// @access  Private (OFFICE_ADMIN, SUPER_ADMIN)
const reviewLeaveRequest = async (req, res, next) => {
  const connection = await pool.getConnection();
  try {
    const requestId = parseInt(req.params.id, 10);
    const decision = String(req.body.status || '').trim().toUpperCase();
    const reviewNotes = String(req.body.reviewNotes || '').trim();

    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      connection.release();
      return res.status(400).json({
        success: false,
        message: 'Decision status must be APPROVED or REJECTED.',
      });
    }

    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT r.*, sp.unavailable_dates_json, sp.annual_leave_allowance, u.role AS requester_role
       FROM staff_leave_requests r
       JOIN staff_profiles sp ON r.staff_id = sp.id
       JOIN users u ON r.user_id = u.id
       WHERE r.id = ?
       FOR UPDATE`,
      [requestId]
    );

    if (rows.length === 0) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ success: false, message: 'Leave request not found.' });
    }

    const leaveReq = rows[0];
    if (leaveReq.status !== 'PENDING') {
      await connection.rollback();
      connection.release();
      return res.status(400).json({
        success: false,
        message: `Leave request has already been processed (status: ${leaveReq.status}).`,
      });
    }

    // Re-verify remaining balance inside the transaction before approving
    if (decision === 'APPROVED') {
      const balance = await computeStaffBalance(
        connection,
        leaveReq.staff_id,
        Number(leaveReq.leave_year),
        leaveReq.annual_leave_allowance
      );
      if (Number(leaveReq.days_requested) > balance.remainingDays) {
        await connection.rollback();
        connection.release();
        return res.status(400).json({
          success: false,
          message: `Cannot approve: staff only has ${balance.remainingDays} remaining day(s), but request is for ${leaveReq.days_requested} day(s).`,
        });
      }
    }

    await connection.query(
      `UPDATE staff_leave_requests
       SET status = ?, reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
       WHERE id = ?`,
      [decision, req.user.id, reviewNotes || null, requestId]
    );

    // On APPROVED: sync approved leave dates into staff_profiles.unavailable_dates_json
    // so Dispatch Calendar & Booking availability automatically respect the leave.
    if (decision === 'APPROVED') {
      const existingBlocks = parseUnavailableDates(leaveReq.unavailable_dates_json);
      const startStr = formatDateOnly(leaveReq.start_date);
      const endStr = formatDateOnly(leaveReq.end_date);
      const dateList = expandDateRange(startStr, endStr);

      const existingFullDayDates = new Set(
        existingBlocks
          .filter((b) => (typeof b === 'string') || (b && b.isFullDay !== false && !b.startTime))
          .map((b) => (typeof b === 'string' ? b : b.date))
      );

      const newBlocks = dateList
        .filter((d) => !existingFullDayDates.has(d))
        .map((d) => ({
          id: `annual-leave-${requestId}-${d}`,
          date: d,
          isFullDay: true,
          reason: leaveReq.reason ? `Annual Leave: ${leaveReq.reason}` : 'Annual Leave (Approved)',
          leaveRequestId: requestId,
        }));

      if (newBlocks.length > 0) {
        const mergedBlocks = [...existingBlocks, ...newBlocks];
        await connection.query(
          'UPDATE staff_profiles SET unavailable_dates_json = ? WHERE id = ?',
          [JSON.stringify(mergedBlocks), leaveReq.staff_id]
        );
      }
    }
    await connection.commit();
    connection.release();

    // Non-blocking notification to the requesting staff member
    const startStr = formatDateOnly(leaveReq.start_date);
    const endStr = formatDateOnly(leaveReq.end_date);
    const requesterRole = leaveReq.requester_role || 'MAINTENANCE_STAFF';
    const leavePageUrl = requesterRole === 'OFFICE_TEAM' ? '/office/leave'
      : (requesterRole === 'OFFICE_ADMIN' || requesterRole === 'SUPER_ADMIN') ? '/admin/leave'
        : '/maintenance/leave';
    notificationService.createNotification({
      recipientUserId: leaveReq.user_id,
      recipientRole: requesterRole,
      type: decision === 'APPROVED' ? 'LEAVE_REQUEST_APPROVED' : 'LEAVE_REQUEST_REJECTED',
      title: `Annual Leave ${decision === 'APPROVED' ? 'Approved' : 'Rejected'}`,
      message: `Your annual leave request (${startStr} to ${endStr}, ${leaveReq.days_requested} day(s)) was ${decision.toLowerCase()}.${reviewNotes ? ` Note: ${reviewNotes}` : ''}`,
      relatedEntityType: 'staff_leave_requests',
      relatedEntityId: requestId,
      actionUrl: leavePageUrl,
      channels: ['IN_APP'],
      skipWebhook: true,
    }).catch(() => { });

    const [updatedRows] = await pool.query(
      `SELECT r.*, u.full_name AS staff_name, sp.staff_code, u.role AS staff_role, rev.full_name AS reviewed_by_name
       FROM staff_leave_requests r
       JOIN staff_profiles sp ON r.staff_id = sp.id
       JOIN users u ON r.user_id = u.id
       LEFT JOIN users rev ON r.reviewed_by = rev.id
       WHERE r.id = ?`,
      [requestId]
    );

    res.status(200).json({
      success: true,
      message: `Leave request ${decision.toLowerCase()} successfully.`,
      data: formatLeaveRow(updatedRows[0]),
    });
  } catch (err) {
    try { await connection.rollback(); } catch { }
    connection.release();
    if (isMigrationMissingError(err)) return handleMigrationMissing(res);
    next(err);
  }
};

module.exports = {
  calculateLeaveDays,
  expandDateRange,
  getMyLeaveSummary,
  createLeaveRequest,
  cancelMyLeaveRequest,
  getAllLeaveRequests,
  updateStaffLeaveAllowance,
  reviewLeaveRequest,
};
