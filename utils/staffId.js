// Normalizes any staff-id representation (105, "105", "stf-105", "usr-105") into a plain integer.
// Needed because assigned_staff_id is always stored as a clean integer, but assigned_staff_ids
// (JSON array for multi-contractor team jobs) has historically been written in mixed formats
// depending on which endpoint created/updated the job — causing ownership checks to silently
// fail (false 403s) for legitimately-assigned co-contractors.
const normalizeStaffId = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return isNaN(value) ? null : Math.floor(value);
  const parsed = parseInt(String(value).replace(/^(stf-|usr-)/i, '').trim(), 10);
  return isNaN(parsed) ? null : parsed;
};

// True if targetId matches either the single assigned_staff_id or is present (in any format)
// inside the assigned_staff_ids JSON array/string.
const isStaffAssignedToJob = (targetId, assignedStaffId, assignedStaffIds) => {
  const target = normalizeStaffId(targetId);
  if (target === null) return false;

  if (normalizeStaffId(assignedStaffId) === target) return true;

  if (assignedStaffIds) {
    let ids = assignedStaffIds;
    if (typeof ids === 'string') {
      try { ids = JSON.parse(ids); } catch { ids = []; }
    }
    if (Array.isArray(ids) && ids.some(id => normalizeStaffId(id) === target)) return true;
  }

  return false;
};

module.exports = { normalizeStaffId, isStaffAssignedToJob };
