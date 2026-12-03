const { pool } = require('../config/db');

// Helper to convert "HH:mm" time string to minutes from midnight
const timeToMinutes = (timeStr) => {
  if (!timeStr) return 0;
  const parts = String(timeStr).split(':');
  const hours = parseInt(parts[0], 10) || 0;
  const mins = parseInt(parts[1], 10) || 0;
  return hours * 60 + mins;
};

// Helper to convert minutes from midnight to "HH:mm" time string
const minutesToTime = (totalMinutes) => {
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  const hStr = hours < 10 ? `0${hours}` : `${hours}`;
  const mStr = mins < 10 ? `0${mins}` : `${mins}`;
  return `${hStr}:${mStr}`;
};

// Helper to get 3-letter day abbreviation for date string (YYYY-MM-DD)
const getDayAbbreviation = (dateStr) => {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dateObj = new Date(`${dateStr}T00:00:00`);
  return days[dateObj.getDay()];
};

const VALID_DAY_MAP = {
  sun: 'Sun', sunday: 'Sun',
  mon: 'Mon', monday: 'Mon',
  tue: 'Tue', tues: 'Tue', tuesday: 'Tue',
  wed: 'Wed', wednesday: 'Wed',
  thu: 'Thu', thur: 'Thu', thurs: 'Thu', thursday: 'Thu',
  fri: 'Fri', friday: 'Fri',
  sat: 'Sat', saturday: 'Sat',
};

// Normalize working_days_json safely (handles corrupted JSON, full names, lowercase, or empty array [])
const normalizeWorkingDays = (raw) => {
  let parsed = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (!Array.isArray(parsed)) return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  const normalized = parsed
    .map((d) => VALID_DAY_MAP[String(d || '').trim().toLowerCase()])
    .filter(Boolean);
  return normalized.length > 0 ? [...new Set(normalized)] : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
};

// Parse "HH:mm - HH:mm" (or "HH:mm-HH:mm") into { start, end } minutes from midnight
const parseSlotRange = (slotText) => {
  if (!slotText || typeof slotText !== 'string' || !slotText.includes('-')) return null;
  const parts = slotText.split('-').map((s) => s.trim());
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  const start = timeToMinutes(parts[0]);
  const end = timeToMinutes(parts[1]);
  if (end <= start) return null;
  return { start, end };
};

// Half-open interval overlap check: [startA, endA) vs [startB, endB)
const intervalsOverlap = (startA, endA, startB, endB) => startA < endB && endA > startB;

// Collect unique integer staff IDs from assigned_staff_id + assigned_staff_ids JSON
const parseStaffIdList = (assignedStaffId, assignedStaffIds) => {
  const ids = new Set();
  const addId = (val) => {
    if (val === null || val === undefined) return;
    const n = parseInt(String(val).replace(/^(stf-|usr-)/i, ''), 10);
    if (!isNaN(n) && n > 0) ids.add(n);
  };
  addId(assignedStaffId);
  if (assignedStaffIds) {
    let arr = assignedStaffIds;
    if (typeof arr === 'string') {
      try { arr = JSON.parse(arr); } catch { arr = []; }
    }
    if (Array.isArray(arr)) arr.forEach(addId);
  }
  return Array.from(ids);
};

// Extract partial-day blocked intervals from unavailable_dates_json for targetDate
const extractPartialDayBlocks = (unavail, targetDate) => {
  const blocks = [];
  if (!Array.isArray(unavail)) return blocks;
  for (const item of unavail) {
    if (typeof item === 'object' && item !== null && item.startTime && item.endTime && !item.isFullDay) {
      const matchesDate = item.endDate && item.date
        ? (targetDate >= item.date && targetDate <= item.endDate)
        : item.date === targetDate;
      if (matchesDate) {
        const bStart = timeToMinutes(item.startTime);
        const bEnd = timeToMinutes(item.endTime);
        if (bEnd > bStart) blocks.push({ start: bStart, end: bEnd });
      }
    }
  }
  return blocks;
};

// Current date ('YYYY-MM-DD') and minutes from midnight in Europe/London
const getCurrentLondonDateAndMinutes = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = parseInt(map.hour, 10) % 24;
  const minute = parseInt(map.minute, 10) || 0;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    minutes: hour * 60 + minute,
  };
};

/**
 * Find existing non-cancelled/non-waiting jobs for given staff ID(s) on targetDate
 * whose [start, end) minutes overlap [startMin, endMin).
 * Checks BOTH assigned_staff_id and assigned_staff_ids JSON.
 */
const findStaffOverlappingJobs = async (staffIds, targetDate, startMin, endMin, options = {}) => {
  const {
    excludeJobId = null,
    connection = pool,
    forUpdate = false,
    includeStaffName = false,
  } = options;

  const normalizedIds = Array.isArray(staffIds)
    ? [...new Set(staffIds.map((v) => parseInt(String(v).replace(/^(stf-|usr-)/i, ''), 10)).filter((n) => !isNaN(n) && n > 0))]
    : parseStaffIdList(staffIds, null);

  if (normalizedIds.length === 0 || !targetDate || startMin === null || endMin === null || endMin <= startMin) {
    return [];
  }

  const staffConditions = normalizedIds
    .map(() => '(w.assigned_staff_id = ? OR (w.assigned_staff_ids IS NOT NULL AND JSON_CONTAINS(w.assigned_staff_ids, CAST(? AS CHAR), "$")))')
    .join(' OR ');
  const staffParams = normalizedIds.flatMap((sId) => [sId, sId]);

  const selectCols = includeStaffName
    ? 'w.id, w.job_number, w.title, w.scheduled_time_slot, w.assigned_staff_id, w.assigned_staff_ids, u.full_name as staff_name'
    : 'w.id, w.job_number, w.title, w.scheduled_time_slot, w.assigned_staff_id, w.assigned_staff_ids';
  const joinSql = includeStaffName
    ? 'LEFT JOIN staff_profiles sp ON w.assigned_staff_id = sp.id LEFT JOIN users u ON sp.user_id = u.id'
    : '';

  const params = [targetDate];
  let excludeSql = '';
  if (excludeJobId !== null && excludeJobId !== undefined) {
    excludeSql = 'AND w.id != ?';
    params.push(excludeJobId);
  }
  params.push(...staffParams);

  const lockSql = forUpdate ? 'FOR UPDATE' : '';
  const [rows] = await connection.query(
    `SELECT ${selectCols}
     FROM work_orders w
     ${joinSql}
     WHERE w.scheduled_date = ? AND w.scheduled_time_slot IS NOT NULL
       ${excludeSql}
       AND (w.pipeline_stage IS NULL OR w.pipeline_stage NOT IN ('Cancelled', 'Jobs Waiting Booking', 'Jobs Awaiting Booking', 'Waiting Job Booking'))
       AND (${staffConditions})
     ${lockSql}`,
    params
  );

  return rows.filter((row) => {
    const parsed = parseSlotRange(row.scheduled_time_slot);
    return parsed ? intervalsOverlap(startMin, endMin, parsed.start, parsed.end) : false;
  });
};

/**
 * Calculate available booking slots for a technician on a specific date and duration
 * @param {number} staffProfileId 
 * @param {string} targetDate - 'YYYY-MM-DD'
 * @param {number} durationHours - Float (e.g. 1.0, 1.5, 2.0, 3.0)
 * @param {object} connection - Optional MySQL transaction connection
 */
const calculateStaffAvailableSlots = async (staffProfileId, targetDate, durationHours = 1.5, connection = pool) => {
  // 1. Fetch Staff Profile Working Hours & Days
  const [staffRows] = await connection.query(
    `SELECT 
      sp.id, sp.user_id, sp.role_title, sp.working_days_json, sp.work_start_time, sp.work_end_time,
      sp.break_start_time, sp.break_end_time, sp.unavailable_dates_json, sp.duty_status,
      u.full_name as staff_name, u.email as staff_email
     FROM staff_profiles sp
     JOIN users u ON sp.user_id = u.id
     WHERE sp.id = ?`,
    [staffProfileId]
  );

  if (staffRows.length === 0) {
    return {
      success: false,
      reason: 'Staff profile not found',
      availableSlots: [],
    };
  }

  const staff = staffRows[0];
  const dayAbbrev = getDayAbbreviation(targetDate);
  const londonNow = getCurrentLondonDateAndMinutes();

  const workingDays = normalizeWorkingDays(staff.working_days_json);

  // Check Working Day Requirement
  if (!workingDays.includes(dayAbbrev)) {
    const isWknd = dayAbbrev === 'Sat' || dayAbbrev === 'Sun';
    return {
      success: true,
      reason: isWknd 
        ? `Staff is off on weekends (${dayAbbrev}). Working days: ${workingDays.join(', ')}`
        : `Technician is off on ${dayAbbrev}s. Working days: ${workingDays.join(', ')}`,
      availableSlots: [],
    };
  }

  // Check Unavailable / Leave Dates (Supports full day strings and blocked time ranges)
  let unavail = staff.unavailable_dates_json;
  if (typeof unavail === 'string') {
    try { unavail = JSON.parse(unavail); } catch { unavail = []; }
  }
  const isFullDayBlocked = Array.isArray(unavail) && unavail.some(item => {
    if (typeof item === 'string') return item === targetDate;
    if (typeof item === 'object' && item !== null) {
      const isFull = Boolean(item.isFullDay || !item.startTime);
      if (isFull) {
        if (item.endDate && item.date) {
          return targetDate >= item.date && targetDate <= item.endDate;
        }
        return item.date === targetDate;
      }
    }
    return false;
  });

  if (isFullDayBlocked) {
    return {
      success: true,
      reason: `Technician is on leave / scheduled off on ${targetDate}`,
      availableSlots: [],
    };
  }

  // Check Duty Status (ON_LEAVE / OFF_DUTY applies to today only, not all future dates)
  if (targetDate === londonNow.date && (staff.duty_status === 'ON_LEAVE' || staff.duty_status === 'OFF_DUTY')) {
    return {
      success: true,
      reason: `Technician is currently ${staff.duty_status === 'ON_LEAVE' ? 'on leave' : 'off duty'} today`,
      availableSlots: [],
    };
  }

  const shiftStartMin = timeToMinutes(staff.work_start_time || '08:00:00');
  const shiftEndMin = timeToMinutes(staff.work_end_time || '17:00:00');
  const breakStartMin = timeToMinutes(staff.break_start_time || '12:00:00');
  const breakEndMin = timeToMinutes(staff.break_end_time || '13:00:00');
  const durationMins = Math.round(durationHours * 60);

  // 2. Fetch Existing Scheduled Jobs for this technician on targetDate (checks both single and multi-contractor columns)
  const [existingJobs] = await connection.query(
    `SELECT id, scheduled_time_slot, duration_hours 
     FROM work_orders 
     WHERE (assigned_staff_id = ? OR (assigned_staff_ids IS NOT NULL AND JSON_CONTAINS(assigned_staff_ids, CAST(? AS CHAR), "$")))
       AND scheduled_date = ? AND scheduled_time_slot IS NOT NULL
       AND (pipeline_stage IS NULL OR pipeline_stage NOT IN ('Cancelled', 'Jobs Waiting Booking', 'Jobs Awaiting Booking', 'Waiting Job Booking'))`,
    [staffProfileId, staffProfileId, targetDate]
  );

  const occupiedIntervals = [];

  for (const job of existingJobs) {
    const parsed = parseSlotRange(job.scheduled_time_slot);
    if (parsed) occupiedIntervals.push(parsed);
  }

  // Include custom blocked time intervals for targetDate
  occupiedIntervals.push(...extractPartialDayBlocks(unavail, targetDate));

  // Filter out past dates / past slots for today in Europe/London
  if (targetDate < londonNow.date) {
    return {
      success: true,
      staffId: staffProfileId,
      staffName: staff.staff_name,
      staffEmail: staff.staff_email,
      staffRole: staff.role_title || 'Maintenance Specialist',
      targetDate,
      dayAbbrev,
      durationHours,
      availableSlots: [],
    };
  }
  const minStartAllowed = targetDate === londonNow.date ? londonNow.minutes : -1;

  // 3. Generate Candidate Starting Slots (Every 30 mins)
  const candidateSlots = [];
  const step = 30; // 30-minute interval grid

  for (let slotStartMin = shiftStartMin; slotStartMin + durationMins <= shiftEndMin; slotStartMin += step) {
    if (slotStartMin <= minStartAllowed) continue;
    const slotEndMin = slotStartMin + durationMins;

    // Reject if overlaps break time
    if (intervalsOverlap(slotStartMin, slotEndMin, breakStartMin, breakEndMin)) continue;

    // Reject if overlaps existing job or blocked interval
    if (occupiedIntervals.some((jobInt) => intervalsOverlap(slotStartMin, slotEndMin, jobInt.start, jobInt.end))) continue;

    // Valid slot found!
    const startTimeStr = minutesToTime(slotStartMin);
    const endTimeStr = minutesToTime(slotEndMin);
    candidateSlots.push({
      timeSlot: `${startTimeStr} - ${endTimeStr}`,
      startTime: startTimeStr,
      endTime: endTimeStr,
      durationHours: durationHours,
      assignedStaffId: staffProfileId,
      assignedStaffName: staff.staff_name,
      assignedStaffEmail: staff.staff_email,
      assignedStaffRole: staff.role_title || 'Maintenance Specialist',
      assignedStaffCategory: staff.role_title || 'Maintenance Specialist',
    });
  }

  return {
    success: true,
    staffId: staffProfileId,
    staffName: staff.staff_name,
    staffEmail: staff.staff_email,
    staffRole: staff.role_title || 'Maintenance Specialist',
    targetDate,
    dayAbbrev,
    durationHours,
    availableSlots: candidateSlots,
  };
};

const { categorizeWorkOrder } = require('./ai.service');

// Helper to compute skill match score
const computeSkillMatchScore = (roleTitle, aiCategory, description) => {
  if (!roleTitle) return 0;
  const role = roleTitle.toLowerCase();
  const cat = (aiCategory || '').toLowerCase();
  const desc = (description || '').toLowerCase();

  let score = 10; // baseline score for any active staff

  if (cat.includes('electric') && (role.includes('electr') || role.includes('wire') || role.includes('light') || role.includes('power'))) score += 60;
  if (cat.includes('plumb') && (role.includes('plumb') || role.includes('pipe') || role.includes('drain') || role.includes('leak') || role.includes('sink'))) score += 60;
  if (cat.includes('hvac') && (role.includes('hvac') || role.includes('heat') || role.includes('air') || role.includes('boiler') || role.includes('vent'))) score += 60;
  if (cat.includes('lock') && (role.includes('lock') || role.includes('carpent') || role.includes('door') || role.includes('window'))) score += 60;
  if (cat.includes('appliance') && (role.includes('appliance') || role.includes('technician') || role.includes('repair') || role.includes('specialist'))) score += 60;

  // Keyword overlap
  const descWords = desc.split(/[^a-zA-Z0-9]+/).filter(w => w.length >= 4);
  for (const word of descWords) {
    if (role.includes(word)) score += 15;
  }

  return score;
};

// Helper to compute proximity score based on address/postcode similarity
const computeProximityScore = (staffAddress, staffPostcode, jobAddress) => {
  if (!jobAddress) return 0;
  let score = 0;
  const jAddr = jobAddress.toLowerCase();
  const sAddr = (staffAddress || '').toLowerCase();
  const sPost = (staffPostcode || '').toLowerCase().trim();

  if (sPost && sPost.length >= 2 && jAddr.includes(sPost)) {
    score += 40; // Exact postcode match
  }

  if (sAddr) {
    const sTokens = sAddr.split(/[, -]+/).filter(t => t.length >= 4);
    for (const token of sTokens) {
      if (jAddr.includes(token)) {
        score += 15; // City or locality match (e.g. Indore, London, Vaishali)
      }
    }
  }

  return score;
};

/**
 * Calculate available booking slots across all active technicians,
 * ranked by AI skill categorization and location proximity.
 */
const calculateMultiStaffAvailableSlots = async (
  targetDate,
  durationHours = 1.5,
  preferredStaffId = null,
  jobDetails = {},
  connection = pool
) => {
  const dayAbbrev = getDayAbbreviation(targetDate);
  const durationMins = Math.round(durationHours * 60);

  // 1. Fetch All Active Staff Profiles
  const [allStaffRows] = await connection.query(
    `SELECT 
      sp.id, sp.user_id, sp.role_title, sp.working_days_json, sp.work_start_time, sp.work_end_time,
      sp.break_start_time, sp.break_end_time, sp.home_address, sp.home_postcode, sp.color_hex,
      sp.duty_status, sp.unavailable_dates_json, u.full_name as staff_name, u.email as staff_email, u.phone as staff_phone
     FROM staff_profiles sp
     JOIN users u ON sp.user_id = u.id
     WHERE u.role = 'MAINTENANCE_STAFF' AND (u.is_active = 1 OR u.is_active IS NULL)
     ORDER BY sp.id ASC`
  );

  if (allStaffRows.length === 0) {
    return {
      success: true,
      targetDate,
      dayAbbrev,
      durationHours,
      availableSlots: [],
      message: 'No active maintenance technicians found in system.',
      workingDaysInfo: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
    };
  }

  // 2. Perform AI Categorization on job description
  const jobDesc = (jobDetails.description || jobDetails.title || '').trim();
  const jobAddress = jobDetails.property_address || jobDetails.address || '';
  const aiInfo = await categorizeWorkOrder(jobDesc);

  // 3. Rank Staff by Preference, Skill Match & Proximity
  const cleanPrefId = preferredStaffId ? parseInt(String(preferredStaffId).replace(/^(stf-|usr-)/, ''), 10) : null;
  const londonNow = getCurrentLondonDateAndMinutes();

  const rankedStaff = allStaffRows.map(staff => {
    const days = normalizeWorkingDays(staff.working_days_json);

    let unavail = staff.unavailable_dates_json;
    if (typeof unavail === 'string') {
      try { unavail = JSON.parse(unavail); } catch { unavail = []; }
    }
    const isDateUnavailable = Array.isArray(unavail) && unavail.some(item => {
      if (typeof item === 'string') return item === targetDate;
      if (typeof item === 'object' && item !== null) {
        if (item.endDate && item.date) {
          return targetDate >= item.date && targetDate <= item.endDate && (!item.startTime || item.isFullDay);
        }
        return item.date === targetDate && (!item.startTime || item.isFullDay);
      }
      return false;
    });
    const isOffDutyOrLeave = targetDate === londonNow.date && (staff.duty_status === 'ON_LEAVE' || staff.duty_status === 'OFF_DUTY');

    const isPreferred = cleanPrefId && (staff.id === cleanPrefId || staff.user_id === cleanPrefId);
    const skillScore = computeSkillMatchScore(staff.role_title, aiInfo.category, jobDesc);
    const proximityScore = computeProximityScore(staff.home_address, staff.home_postcode, jobAddress);
    const worksOnDay = days.includes(dayAbbrev) && !isDateUnavailable && !isOffDutyOrLeave;

    let totalScore = skillScore + proximityScore;
    if (isPreferred) totalScore += 1000;
    if (staff.duty_status === 'AVAILABLE' || !staff.duty_status) totalScore += 10;

    return {
      ...staff,
      workingDays: days,
      unavailDates: unavail,
      worksOnDay,
      isDateUnavailable,
      isOffDutyOrLeave,
      isPreferred,
      skillScore,
      proximityScore,
      totalScore,
      aiCategory: aiInfo.category,
    };
  });

  // Sort descending by match score
  rankedStaff.sort((a, b) => b.totalScore - a.totalScore);

  // Collect all working days across the team
  const allTeamWorkingDays = Array.from(new Set(rankedStaff.flatMap(s => s.workingDays)));

  // Filter staff who actually work and are available on targetDate
  const availableStaffOnDay = rankedStaff.filter(s => s.worksOnDay);

  if (availableStaffOnDay.length === 0) {
    const isWeekend = dayAbbrev === 'Sat' || dayAbbrev === 'Sun';
    const reasonMsg = isWeekend
      ? `Staff is off on weekends (${dayAbbrev}). Please select a working day (${allTeamWorkingDays.join(', ')}).`
      : `No maintenance technicians are available on ${dayAbbrev}, ${targetDate} (All staff are off, on leave, or outside scheduled days). Please choose another date.`;

    return {
      success: true,
      targetDate,
      dayAbbrev,
      durationHours,
      availableSlots: [],
      message: reasonMsg,
      workingDaysInfo: allTeamWorkingDays,
      aiCategory: aiInfo.category,
      rankedStaff: rankedStaff.map(s => ({
        id: s.id,
        name: s.staff_name,
        role: s.role_title,
        color: s.color_hex || '#009bf2',
        score: s.totalScore,
      })),
    };
  }

  // 4. Fetch all scheduled jobs on targetDate (check both assigned_staff_id and assigned_staff_ids)
  const staffIds = availableStaffOnDay.map(s => s.id);
  const [existingJobs] = await connection.query(
    `SELECT id, assigned_staff_id, assigned_staff_ids, scheduled_time_slot, duration_hours 
     FROM work_orders 
     WHERE scheduled_date = ? AND scheduled_time_slot IS NOT NULL
       AND (pipeline_stage IS NULL OR pipeline_stage NOT IN ('Cancelled', 'Jobs Waiting Booking', 'Jobs Awaiting Booking', 'Waiting Job Booking'))`,
    [targetDate]
  );

  // Map occupied intervals by staffId (including multi-contractor jobs & partial-day blocks)
  const occupiedByStaff = {};
  for (const tech of availableStaffOnDay) {
    occupiedByStaff[tech.id] = extractPartialDayBlocks(tech.unavailDates, targetDate);
  }

  for (const job of existingJobs) {
    const parsedRange = parseSlotRange(job.scheduled_time_slot);
    if (!parsedRange) continue;
    const jobStaffIds = parseStaffIdList(job.assigned_staff_id, job.assigned_staff_ids);
    for (const sId of jobStaffIds) {
      if (occupiedByStaff[sId]) {
        occupiedByStaff[sId].push(parsedRange);
      }
    }
  }

  const isPastDate = targetDate < londonNow.date;
  const minStartAllowed = targetDate === londonNow.date ? londonNow.minutes : -1;

  // 5. Build candidate slots for each working technician
  const bestTechnician = availableStaffOnDay[0];
  const candidateSlots = [];

  for (const tech of (isPastDate ? [] : availableStaffOnDay)) {
    const shiftStartMin = timeToMinutes(tech.work_start_time || '08:00:00');
    const shiftEndMin = timeToMinutes(tech.work_end_time || '17:00:00');
    const breakStartMin = timeToMinutes(tech.break_start_time || '12:00:00');
    const breakEndMin = timeToMinutes(tech.break_end_time || '13:00:00');
    const occupied = occupiedByStaff[tech.id] || [];

    const step = 30; // 30-min grid intervals

    for (let slotStartMin = shiftStartMin; slotStartMin + durationMins <= shiftEndMin; slotStartMin += step) {
      if (slotStartMin <= minStartAllowed) continue;
      const slotEndMin = slotStartMin + durationMins;

      // Check break overlap
      if (intervalsOverlap(slotStartMin, slotEndMin, breakStartMin, breakEndMin)) continue;

      // Check existing job or partial-day block overlap
      if (occupied.some((occ) => intervalsOverlap(slotStartMin, slotEndMin, occ.start, occ.end))) continue;

      const startTimeStr = minutesToTime(slotStartMin);
      const endTimeStr = minutesToTime(slotEndMin);
      const slotKey = `${startTimeStr} - ${endTimeStr}`;

      candidateSlots.push({
        slotId: `${startTimeStr}-${endTimeStr}-${tech.id}`,
        timeSlot: slotKey,
        startTime: startTimeStr,
        endTime: endTimeStr,
        durationHours: durationHours,
        assignedStaffId: tech.id,
        assignedStaffName: tech.staff_name,
        assignedStaffEmail: tech.staff_email,
        assignedStaffRole: tech.role_title || 'Maintenance Specialist',
        assignedStaffCategory: aiInfo.category || tech.role_title || 'General Maintenance',
        assignedStaffColor: tech.color_hex || '#009bf2',
        isRecommended: bestTechnician ? (tech.id === bestTechnician.id) : false,
      });
    }
  }

  // Sort slots by start time, then recommended first
  candidateSlots.sort((a, b) => {
    const diff = timeToMinutes(a.startTime) - timeToMinutes(b.startTime);
    if (diff !== 0) return diff;
    return (b.isRecommended ? 1 : 0) - (a.isRecommended ? 1 : 0);
  });

  return {
    success: true,
    targetDate,
    dayAbbrev,
    durationHours,
    availableSlots: candidateSlots,
    totalSlotsFound: candidateSlots.length,
    aiCategory: aiInfo.category,
    recommendedStaff: bestTechnician ? {
      id: bestTechnician.id,
      name: bestTechnician.staff_name,
      email: bestTechnician.staff_email,
      role: bestTechnician.role_title,
      color: bestTechnician.color_hex || '#009bf2',
      matchScore: bestTechnician.totalScore,
    } : null,
    rankedStaff: rankedStaff.map(s => ({
      id: s.id,
      name: s.staff_name,
      email: s.staff_email,
      role: s.role_title,
      color: s.color_hex || '#009bf2',
      worksOnDay: s.worksOnDay,
      score: s.totalScore,
    })),
    workingDaysInfo: allTeamWorkingDays,
  };
};

module.exports = {
  calculateStaffAvailableSlots,
  calculateMultiStaffAvailableSlots,
  findStaffOverlappingJobs,
  parseSlotRange,
  intervalsOverlap,
  parseStaffIdList,
  extractPartialDayBlocks,
  getCurrentLondonDateAndMinutes,
  computeSkillMatchScore,
  computeProximityScore,
  timeToMinutes,
  minutesToTime,
  getDayAbbreviation,
};
