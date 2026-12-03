const assert = require('assert');
const path = require('path');

// Mock config/db and services/ai.service so this plain-Node test runs with zero external deps
const dbPath = require.resolve(path.join(__dirname, '..', 'config', 'db.js'));
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { pool: { query: async () => [[]] } },
};

const aiPath = require.resolve(path.join(__dirname, '..', 'services', 'ai.service.js'));
require.cache[aiPath] = {
  id: aiPath,
  filename: aiPath,
  loaded: true,
  exports: { categorizeWorkOrder: async () => ({ category: 'General Maintenance' }) },
};

const {
  findStaffOverlappingJobs,
  parseSlotRange,
  intervalsOverlap,
  extractPartialDayBlocks,
  getCurrentLondonDateAndMinutes,
} = require('../services/availability.service');

// In-memory work_orders fixture simulating DB rows
const mockJobs = [
  {
    id: 101,
    job_number: 'JOB-101',
    title: 'Boiler Check',
    scheduled_date: '2026-12-10',
    scheduled_time_slot: '09:00 - 10:30',
    assigned_staff_id: 10,
    assigned_staff_ids: JSON.stringify([10]),
    pipeline_stage: 'Jobs',
  },
  {
    id: 102,
    job_number: 'JOB-102',
    title: 'Multi-Contractor Plumbing',
    scheduled_date: '2026-12-10',
    scheduled_time_slot: '13:00 - 14:30',
    assigned_staff_id: 11,
    assigned_staff_ids: JSON.stringify([11, 12]),
    pipeline_stage: 'Jobs',
  },
  {
    id: 103,
    job_number: 'JOB-103',
    title: 'Cancelled Job',
    scheduled_date: '2026-12-10',
    scheduled_time_slot: '15:00 - 16:00',
    assigned_staff_id: 10,
    assigned_staff_ids: JSON.stringify([10]),
    pipeline_stage: 'Cancelled',
  },
];

// Mock MySQL connection filtering mockJobs by date, non-cancelled stage, and staff_id / assigned_staff_ids
const mockConnection = {
  query: async (sql, params) => {
    const targetDate = params[0];
    const hasExclude = sql.includes('w.id != ?');
    const excludeId = hasExclude ? params[1] : null;
    const staffParams = params.slice(hasExclude ? 2 : 1);
    const queriedStaffIds = new Set(staffParams.map(Number));

    const matched = mockJobs.filter((j) => {
      if (j.scheduled_date !== targetDate) return false;
      if (excludeId !== null && j.id === excludeId) return false;
      if (['Cancelled', 'Jobs Waiting Booking', 'Jobs Awaiting Booking', 'Waiting Job Booking'].includes(j.pipeline_stage)) {
        return false;
      }
      const multi = JSON.parse(j.assigned_staff_ids || '[]').map(Number);
      return queriedStaffIds.has(j.assigned_staff_id) || multi.some((id) => queriedStaffIds.has(id));
    });

    return [matched];
  },
};

(async () => {
  // 1. Overlapping slot ("10:00 - 11:00" vs "09:00 - 10:30") for same staff MUST be rejected
  const overlapReq = parseSlotRange('10:00 - 11:00');
  const conflicts1 = await findStaffOverlappingJobs(10, '2026-12-10', overlapReq.start, overlapReq.end, {
    connection: mockConnection,
  });
  assert.strictEqual(conflicts1.length, 1, 'Expected 10:00 - 11:00 to overlap 09:00 - 10:30 for staff 10');
  assert.strictEqual(conflicts1[0].id, 101);

  // 2. Non-overlapping adjacent slot ("10:30 - 12:00") for same staff MUST work
  const adjacentReq = parseSlotRange('10:30 - 12:00');
  const conflicts2 = await findStaffOverlappingJobs(10, '2026-12-10', adjacentReq.start, adjacentReq.end, {
    connection: mockConnection,
  });
  assert.strictEqual(conflicts2.length, 0, 'Expected adjacent 10:30 - 12:00 to be allowed for staff 10');

  // 3. Overlapping slot ("10:00 - 11:00") for DIFFERENT staff (staff 11) MUST work
  const conflicts3 = await findStaffOverlappingJobs(11, '2026-12-10', overlapReq.start, overlapReq.end, {
    connection: mockConnection,
  });
  assert.strictEqual(conflicts3.length, 0, 'Expected 10:00 - 11:00 to be allowed for different staff 11');

  // 4. Co-contractor in assigned_staff_ids (staff 12 on JOB-102 13:00-14:30) MUST be blocked for 13:30-15:00
  const multiReq = parseSlotRange('13:30 - 15:00');
  const conflicts4 = await findStaffOverlappingJobs(12, '2026-12-10', multiReq.start, multiReq.end, {
    connection: mockConnection,
  });
  assert.strictEqual(conflicts4.length, 1, 'Expected co-contractor 12 to be blocked by assigned_staff_ids');
  assert.strictEqual(conflicts4[0].id, 102);

  // 5. Cancelled job (15:00 - 16:00) MUST NOT block staff 10
  const cancelledReq = parseSlotRange('15:00 - 16:00');
  const conflicts5 = await findStaffOverlappingJobs(10, '2026-12-10', cancelledReq.start, cancelledReq.end, {
    connection: mockConnection,
  });
  assert.strictEqual(conflicts5.length, 0, 'Expected cancelled job not to block slot');

  // 6. Partial-day blocked range extraction
  const blocks = extractPartialDayBlocks(
    [{ date: '2026-12-10', startTime: '11:00', endTime: '12:30', isFullDay: false }],
    '2026-12-10'
  );
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(intervalsOverlap(blocks[0].start, blocks[0].end, 660, 720), true);

  // 7. London time helper sanity check
  const london = getCurrentLondonDateAndMinutes();
  assert.match(london.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(london.minutes >= 0 && london.minutes < 1440);

  console.log('ALL DOUBLE-BOOKING TESTS PASSED (7/7 assertions)');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});

