/**
 * Comprehensive Isolated Offline Tests for Phase 2B: Google Review SMS Automation
 * -------------------------------------------------------------------------------
 * Covers all 12 required scenarios with zero live DB writes and zero live SMS/network calls:
 *   1. Initial invitation on Invoiced transition
 *   2. Multiple Work Orders for the same tenant (resident_id & primary phone dedup)
 *   3. 72-hour reminder timing
 *   4. No reminder before 72 hours (even if INVOICE_REMINDER_INTERVAL_HOURS=24)
 *   5. No third SMS
 *   6. REVIEW_SUBMITTED stops reminders + blocks future jobs + RBAC check
 *   7. STOP_REMINDERS stops reminders + blocks future jobs
 *   8. Invalid/landline phone handling + primary phone only (ignores additional_phones)
 *   9. SMS provider failure & skipped results (never SENT, never consumes slot, retries cleanly)
 *  10. Concurrent scheduler & concurrent tenant claim execution
 *  11. Existing invoice reminder regression & legacy column preservation
 *  12. Migration schema compatibility (validated against scripts/migrate-google-review-tracking.sql)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const savedEnv = { ...process.env };
const originalFetch = global.fetch;

const restoreEnv = () => {
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) delete process.env[k];
  }
  Object.assign(process.env, savedEnv);
};

// Configure production-like SMS path with mocked fetch (zero real network I/O)
process.env.NODE_ENV = 'production';
process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_MOCK_SID';
process.env.TWILIO_AUTH_TOKEN = 'mock_token';
process.env.TWILIO_PHONE_NUMBER = '+447700900000';
process.env.INVOICE_REMINDER_INTERVAL_HOURS = '24'; // Verify legacy 24h env NEVER overrides 72h rule
process.env.ENABLE_EXTERNAL_WEBHOOKS = 'false';

const formatUtc = (d = new Date()) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');

/**
 * Stateful in-memory transactional MySQL mock that enforces:
 *  - Row mutex serialization
 *  - UNIQUE KEY uk_wort_work_order
 *  - UNIQUE KEY uk_wort_resident_claim (when claim_state='CLAIMED' & resident_id != null)
 *  - UNIQUE KEY uk_wort_phone_claim (when claim_state='CLAIMED' & normalized_phone != null)
 */
const createInMemoryDbMock = () => {
  const state = {
    missingTrackingTables: false,
    simulateRaceBeforeClaimOnce: false,
    failPhase3Once: false,
    clockNow: null,
    nextTrackingId: 1,
    nextEventId: 1,
    nextDeliveryId: 1,
    nextHistId: 1,
    nextNotifId: 1,
    settings: {
      invoiceRemindersEnabled: true,
      googleReviewLink: 'https://share.google/Lc4k7bsomXdNuh0Z5',
      companyName: 'Nexus FMS',
    },
    users: [
      { id: 1, full_name: 'Office Admin', email: 'admin@nexusfms.com', role: 'OFFICE_ADMIN', phone: '+447700900999' },
      { id: 2, full_name: 'Office Team', email: 'team@nexusfms.com', role: 'OFFICE_TEAM', phone: '+447700900998' },
      { id: 3, full_name: 'Tech One', email: 'tech@nexusfms.com', role: 'MAINTENANCE_STAFF', phone: '+447700900997' },
    ],
    staff_profiles: [{ id: 10, user_id: 3, staff_code: 'STF-10', color_hex: '#009bf2' }],
    residents: [],
    work_orders: [],
    work_order_review_tracking: [],
    work_order_review_events: [],
    notification_delivery: [],
    notifications: [],
    appointment_history: [],
  };

  let txChain = Promise.resolve();
  const serializeTx = (fn) => {
    const run = txChain.then(fn, fn);
    txChain = run.catch(() => {});
    return run;
  };

  const reset = () => {
    state.missingTrackingTables = false;
    state.simulateRaceBeforeClaimOnce = false;
    state.failPhase3Once = false;
    state.clockNow = null;
    state.nextTrackingId = 1;
    state.nextEventId = 1;
    state.nextDeliveryId = 1;
    state.nextHistId = 1;
    state.nextNotifId = 1;
    state.settings = {
      invoiceRemindersEnabled: true,
      googleReviewLink: 'https://share.google/Lc4k7bsomXdNuh0Z5',
      companyName: 'Nexus FMS',
    };
    state.residents = [];
    state.work_orders = [];
    state.work_order_review_tracking = [];
    state.work_order_review_events = [];
    state.notification_delivery = [];
    state.notifications = [];
    state.appointment_history = [];
  };

  const assertTrackingTablesExist = () => {
    if (state.missingTrackingTables) {
      const e = new Error("Table 'railway.work_order_review_tracking' doesn't exist");
      e.code = 'ER_NO_SUCH_TABLE';
      e.errno = 1146;
      throw e;
    }
  };

  const checkUniqueClaims = (candidate, excludeId = null) => {
    if (candidate.claim_state !== 'CLAIMED') return;
    for (const row of state.work_order_review_tracking) {
      if (excludeId && row.id === excludeId) continue;
      if (row.claim_state !== 'CLAIMED') continue;
      if (candidate.resident_id != null && row.resident_id === candidate.resident_id) {
        const e = new Error("Duplicate entry for key 'work_order_review_tracking.uk_wort_resident_claim'");
        e.code = 'ER_DUP_ENTRY';
        e.errno = 1062;
        throw e;
      }
      if (candidate.normalized_phone != null && row.normalized_phone === candidate.normalized_phone) {
        const e = new Error("Duplicate entry for key 'work_order_review_tracking.uk_wort_phone_claim'");
        e.code = 'ER_DUP_ENTRY';
        e.errno = 1062;
        throw e;
      }
    }
  };

  const runSql = async (sqlRaw, params = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();

    if (sql.includes('SELECT settings_json FROM system_settings')) {
      return [[{ settings_json: JSON.stringify(state.settings) }]];
    }

    if (sql.startsWith('SELECT id, assigned_staff_id, assigned_staff_ids, pipeline_stage FROM work_orders')) {
      const id = Number(params[0]);
      const rows = state.work_orders.filter((w) => w.id === id);
      return [rows.map((w) => ({ ...w }))];
    }

    if (sql.startsWith('SELECT id, job_number, title, description, property_address, pipeline_stage')) {
      const id = Number(params[0]);
      const rows = state.work_orders.filter((w) => w.id === id);
      return [rows.map((w) => ({ ...w }))];
    }

    if (sql.startsWith('UPDATE work_orders SET pipeline_stage = ? WHERE id = ?')) {
      const [stage, id] = params;
      const wo = state.work_orders.find((w) => w.id === Number(id));
      if (wo) wo.pipeline_stage = stage;
      return [{ affectedRows: wo ? 1 : 0 }];
    }

    if (sql.startsWith('UPDATE work_orders SET pipeline_stage = ? WHERE id = ?') === false && sql.startsWith('UPDATE work_orders SET') && sql.includes('WHERE id = ?') && !sql.includes('invoice_reminder_count')) {
      // updateJobStatus update path
      const id = Number(params[params.length - 1]);
      const wo = state.work_orders.find((w) => w.id === id);
      if (wo && sql.includes('pipeline_stage = ?')) {
        wo.pipeline_stage = params[0];
      }
      return [{ affectedRows: wo ? 1 : 0 }];
    }

    if (sql.startsWith('INSERT INTO appointment_history')) {
      state.appointment_history.push({ id: state.nextHistId++, work_order_id: params[0], action_type: 'STAGE_CHANGE' });
      return [{ insertId: state.nextHistId - 1 }];
    }

    if (sql.startsWith('SELECT w.*,') && sql.includes('FROM work_orders w')) {
      const id = Number(params[0]);
      const wo = state.work_orders.find((w) => w.id === id);
      if (!wo) return [[]];
      const res = state.residents.find((r) => r.id === wo.resident_id) || {};
      return [[{
        ...wo,
        live_resident_name: res.full_name || null,
        live_contact_phone: res.phone || null,
        live_additional_phones: res.additional_phones || null,
        live_contact_email: res.email || null,
        live_property_address: res.address || wo.property_address,
        staff_name: 'Tech One',
        staff_color: '#009bf2',
        staff_code: 'STF-10',
      }]];
    }

    if (sql.startsWith("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'")) {
      return [state.users.filter((u) => u.role === 'OFFICE_ADMIN').map((u) => ({ id: u.id }))];
    }

    if (sql.startsWith('SELECT id FROM users WHERE id = ?')) {
      const id = Number(params[0]);
      return [state.users.filter((u) => u.id === id).map((u) => ({ id: u.id }))];
    }

    if (sql.startsWith('SELECT push_token FROM users WHERE id = ?')) {
      return [[]];
    }

    if (sql.startsWith('INSERT INTO notifications')) {
      const id = state.nextNotifId++;
      state.notifications.push({ id, user_id: params[0], type: params[1], title: params[2], message: params[3] });
      return [{ insertId: id }];
    }

    if (sql.startsWith('INSERT INTO notification_delivery')) {
      const id = state.nextDeliveryId++;
      const ts = state.clockNow ? formatUtc(state.clockNow) : formatUtc();
      state.notification_delivery.push({
        id,
        notification_id: params[0],
        channel: params[1],
        recipient: params[2],
        status: 'PENDING',
        attempts: 0,
        work_order_id: params[3],
        provider: null,
        provider_message_id: null,
        error_message: null,
        created_at: ts,
        sent_at: null,
        last_attempt_at: null,
      });
      return [{ insertId: id }];
    }

    if (sql.startsWith('UPDATE notification_delivery SET attempts = ?')) {
      const [attempts, id] = params;
      const d = state.notification_delivery.find((x) => x.id === id);
      if (d) {
        d.attempts = attempts;
        d.last_attempt_at = state.clockNow ? formatUtc(state.clockNow) : formatUtc();
      }
      return [{ affectedRows: d ? 1 : 0 }];
    }

    if (sql.startsWith("UPDATE notification_delivery SET status = 'SENT'")) {
      const [provider, messageId, id] = params;
      const d = state.notification_delivery.find((x) => x.id === id);
      if (d) {
        d.status = 'SENT';
        d.sent_at = state.clockNow ? formatUtc(state.clockNow) : formatUtc();
        d.provider = provider;
        d.provider_message_id = messageId;
      }
      return [{ affectedRows: d ? 1 : 0 }];
    }

    if (sql.includes('FROM notification_delivery nd LEFT JOIN notifications n ON nd.notification_id = n.id')) {
      const [woId, winStart, winEnd] = params;
      const rows = state.notification_delivery
        .filter((d) => {
          if (Number(d.work_order_id) !== Number(woId) || d.channel !== 'SMS') return false;
          const ts = d.sent_at || d.last_attempt_at || d.created_at || '';
          return ts >= winStart && ts <= winEnd;
        })
        .sort((a, b) => b.id - a.id)
        .map((d) => {
          const notif = d.notification_id
            ? state.notifications.find((n) => Number(n.id) === Number(d.notification_id))
            : null;
          return {
            ...d,
            notification_type: notif ? notif.type : null,
          };
        });
      return [rows];
    }

    if (sql.startsWith("UPDATE notification_delivery SET status = 'SKIPPED'")) {
      const [provider, errMsg, id] = params;
      const d = state.notification_delivery.find((x) => x.id === id);
      if (d) {
        d.status = 'SKIPPED';
        d.failed_at = formatUtc();
        d.provider = provider;
        d.error_message = errMsg;
      }
      return [{ affectedRows: d ? 1 : 0 }];
    }

    if (sql.startsWith("UPDATE notification_delivery SET status = 'FAILED'")) {
      const [errMsg, id] = params;
      const d = state.notification_delivery.find((x) => x.id === id);
      if (d) {
        d.status = 'FAILED';
        d.failed_at = formatUtc();
        d.error_message = errMsg;
      }
      return [{ affectedRows: d ? 1 : 0 }];
    }

    // ── Review Tracking SQL Handlers ────────────────────────────────────────
    if (sql.includes('work_order_review_tracking') || sql.includes('work_order_review_events')) {
      assertTrackingTablesExist();
    }

    // 1. Candidate scheduler query
    if (sql.includes('FROM work_orders w LEFT JOIN work_order_review_tracking t ON t.work_order_id = w.id')) {
      const [maxSms, nowStr, cutoffStr] = params;
      const matched = state.work_orders
        .filter((w) => ['Invoiced', 'Invoice'].includes(w.pipeline_stage))
        .filter((w) => {
          const t = state.work_order_review_tracking.find((x) => x.work_order_id === w.id);
          if (!t) return true;
          if (t.review_status !== 'PENDING' || t.sms_sent_count >= maxSms) return false;
          if (t.sms_sent_count === 0) return true;
          if (t.next_eligible_at != null) return t.next_eligible_at <= nowStr;
          if (t.initial_sent_at != null) return t.initial_sent_at <= cutoffStr;
          return false;
        })
        .sort((a, b) => a.id - b.id)
        .map((w) => ({ id: w.id }));
      return [matched];
    }

    // 2. Work order FOR UPDATE fetch
    if (sql.includes('FROM work_orders w LEFT JOIN residents r ON w.resident_id = r.id WHERE w.id = ? FOR UPDATE')) {
      const id = Number(params[0]);
      const wo = state.work_orders.find((w) => w.id === id);
      if (!wo) return [[]];
      const res = state.residents.find((r) => r.id === wo.resident_id) || {};
      return [[{
        ...wo,
        fallback_resident_name: wo.resident_name || null,
        fallback_resident_phone: wo.contact_phone || null,
        resident_name: res.full_name || null,
        resident_phone: res.phone || null,
      }]];
    }

    // 3. INSERT IGNORE tracking row
    if (sql.startsWith('INSERT IGNORE INTO work_order_review_tracking')) {
      const [workOrderId, residentId, normalizedPhone] = params;
      const exists = state.work_order_review_tracking.find((t) => t.work_order_id === Number(workOrderId));
      if (!exists) {
        state.work_order_review_tracking.push({
          id: state.nextTrackingId++,
          work_order_id: Number(workOrderId),
          resident_id: residentId || null,
          normalized_phone: normalizedPhone || null,
          review_status: 'PENDING',
          claim_state: 'NONE',
          sms_sent_count: 0,
          initial_sent_at: null,
          reminder_sent_at: null,
          last_attempt_at: null,
          last_attempt_error: null,
          next_eligible_at: null,
          legacy_invoice_reminder_count: 0,
          legacy_verified_invoice_sms_at: null,
          legacy_verified_delivery_id: null,
          sms_category: 'NONE',
          reconciliation_status: 'NOT_APPLICABLE',
          status_updated_by: null,
          status_updated_at: null,
          admin_notes: null,
        });
      }
      return [{ insertId: exists ? 0 : state.nextTrackingId - 1 }];
    }

    // 4. SELECT * tracking FOR UPDATE
    if (sql.startsWith('SELECT * FROM work_order_review_tracking WHERE work_order_id = ? FOR UPDATE')) {
      const id = Number(params[0]);
      const t = state.work_order_review_tracking.find((x) => x.work_order_id === id);
      return [t ? [{ ...t }] : []];
    }

    if (sql.startsWith('SELECT * FROM work_order_review_tracking WHERE id = ?')) {
      const t = state.work_order_review_tracking.find((x) => x.id === Number(params[0]));
      return [t ? [{ ...t }] : []];
    }

    // 5. Refresh resident/phone on unclaimed pending row
    if (sql.startsWith('UPDATE work_order_review_tracking SET resident_id = ?, normalized_phone = ? WHERE id = ?')) {
      const [resId, phone, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (t) {
        t.resident_id = resId;
        t.normalized_phone = phone;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 6. Check existing tenant claims / Admin stop locks
    if (sql.includes('FROM work_order_review_tracking WHERE work_order_id != ?')) {
      if (state.simulateRaceBeforeClaimOnce) {
        state.simulateRaceBeforeClaimOnce = false;
        return [[]]; // Deliberately bypass check once so Step 7 tests UNIQUE index ER_DUP_ENTRY safety net
      }
      const [woId, r1, r2, p1, p2] = params;
      const stopSet = new Set(['REVIEW_SUBMITTED', 'STOP_REMINDERS', 'COMPLETED_MAX_SMS']);
      const hits = state.work_order_review_tracking.filter((row) => {
        if (row.work_order_id === Number(woId)) return false;
        const locked = row.claim_state === 'CLAIMED' || stopSet.has(row.review_status);
        if (!locked) return false;
        const resMatch = r1 != null && row.resident_id === r2;
        const phoneMatch = p1 != null && row.normalized_phone === p2;
        return resMatch || phoneMatch;
      });
      return [hits.slice(0, 1).map((x) => ({ ...x }))];
    }

    // 7. Mark duplicate / stopped / max reached
    if (sql.startsWith('UPDATE work_order_review_tracking SET review_status = ?, claim_state = \'NONE\', next_eligible_at = NULL')) {
      const [status, notes, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (t) {
        t.review_status = status;
        t.claim_state = 'NONE';
        t.next_eligible_at = null;
        t.admin_notes = notes;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    if (sql.startsWith('UPDATE work_order_review_tracking SET review_status = ?, next_eligible_at = NULL WHERE id = ?')) {
      const [status, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (t) {
        t.review_status = status;
        t.next_eligible_at = null;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    if (sql.startsWith("UPDATE work_order_review_tracking SET review_status = 'COMPLETED_MAX_SMS'")) {
      const t = state.work_order_review_tracking.find((x) => x.id === params[0]);
      if (t) {
        t.review_status = 'COMPLETED_MAX_SMS';
        t.next_eligible_at = null;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 8. Invalid/landline phone update (excludes expired uncertain IN_FLIGHT which preserves claim_state='CLAIMED')
    if (sql.startsWith("UPDATE work_order_review_tracking SET review_status = 'NEEDS_MANUAL_REVIEW'") && !sql.includes("claim_state = 'CLAIMED'")) {
      if (params.length === 4) {
        const [attemptAt, err, notes, id] = params;
        const t = state.work_order_review_tracking.find((x) => x.id === id);
        if (t) {
          t.review_status = 'NEEDS_MANUAL_REVIEW';
          t.claim_state = t.sms_sent_count > 0 || t.legacy_verified_delivery_id != null ? 'CLAIMED' : 'NONE';
          t.next_eligible_at = null;
          t.last_attempt_at = attemptAt;
          t.last_attempt_error = err;
          t.admin_notes = notes;
        }
      } else {
        const t = state.work_order_review_tracking.find((x) => x.id === params[0]);
        if (t) {
          t.review_status = 'NEEDS_MANUAL_REVIEW';
          t.last_attempt_error = 'Missing initial_sent_at/next_eligible_at for 72h check';
        }
      }
      return [{ affectedRows: 1 }];
    }

    // 9. Acquire CLAIMED + IN_FLIGHT lease BEFORE Twilio call
    if (sql.includes("claim_state = 'CLAIMED'") && sql.includes('last_attempt_error = ? WHERE id = ?')) {
      const [resId, phone, attemptAt, marker, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (!t) return [{ affectedRows: 0 }];
      checkUniqueClaims({ resident_id: resId, normalized_phone: phone, claim_state: 'CLAIMED' }, id);
      t.resident_id = resId;
      t.normalized_phone = phone;
      t.claim_state = 'CLAIMED';
      t.last_attempt_at = attemptAt;
      t.last_attempt_error = marker;
      return [{ affectedRows: 1 }];
    }

    // 10. ER_DUP_ENTRY fallback update
    if (sql.includes("review_status = 'SKIPPED_DUPLICATE_TENANT'") && sql.includes('WHERE id = ? AND sms_sent_count = 0')) {
      const t = state.work_order_review_tracking.find((x) => x.id === params[0] && x.sms_sent_count === 0);
      if (t) {
        t.review_status = 'SKIPPED_DUPLICATE_TENANT';
        t.claim_state = 'NONE';
        t.next_eligible_at = null;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 11. Release in-flight lease on failure
    if (sql.includes('WHEN sms_sent_count > 0 OR legacy_verified_delivery_id IS NOT NULL')) {
      const [attemptAt, safeErr, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (t) {
        t.claim_state = t.sms_sent_count > 0 || t.legacy_verified_delivery_id != null ? 'CLAIMED' : 'NONE';
        t.last_attempt_at = attemptAt;
        t.last_attempt_error = safeErr;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 12. Finalize SMS #1 delivered (and expired-lease recovery update)
    if (sql.startsWith('UPDATE work_order_review_tracking SET sms_sent_count = 1')) {
      if (state.failPhase3Once) {
        state.failPhase3Once = false;
        throw new Error('Simulated Phase 3 DB connection drop after Twilio send');
      }
      const hasNotes = sql.includes('admin_notes = ?');
      const [initialAt, nextEligibleAt, attemptAt] = params;
      const id = params[params.length - 1];
      const t = state.work_order_review_tracking.find((x) => x.id === id && x.sms_sent_count === 0);
      if (t) {
        t.sms_sent_count = 1;
        t.initial_sent_at = initialAt;
        t.next_eligible_at = ['REVIEW_SUBMITTED', 'STOP_REMINDERS'].includes(t.review_status) ? null : nextEligibleAt;
        t.last_attempt_at = attemptAt;
        t.last_attempt_error = null;
        t.sms_category = 'DEDICATED_GOOGLE_REVIEW';
        t.reconciliation_status = 'VERIFIED_DELIVERED';
        t.claim_state = 'CLAIMED';
        if (hasNotes) t.admin_notes = params[3];
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 13. Finalize SMS #2 delivered (and expired-lease recovery update)
    if (sql.startsWith('UPDATE work_order_review_tracking SET sms_sent_count = 2')) {
      if (state.failPhase3Once) {
        state.failPhase3Once = false;
        throw new Error('Simulated Phase 3 DB connection drop after reminder send');
      }
      const hasNotes = sql.includes('admin_notes = ?');
      const [remAt, attemptAt] = params;
      const id = params[params.length - 1];
      const t = state.work_order_review_tracking.find((x) => x.id === id && x.sms_sent_count === 1);
      if (t) {
        t.sms_sent_count = 2;
        t.reminder_sent_at = remAt;
        t.next_eligible_at = null;
        t.review_status = ['REVIEW_SUBMITTED', 'STOP_REMINDERS'].includes(t.review_status) ? t.review_status : 'COMPLETED_MAX_SMS';
        t.last_attempt_at = attemptAt;
        t.last_attempt_error = null;
        if (t.sms_category === 'NONE') t.sms_category = 'DEDICATED_GOOGLE_REVIEW';
        t.reconciliation_status = 'VERIFIED_DELIVERED';
        t.claim_state = 'CLAIMED';
        if (hasNotes) t.admin_notes = params[2];
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 13B. Expired uncertain IN_FLIGHT -> NEEDS_MANUAL_REVIEW + CLAIMED preserved
    if (sql.includes("SET review_status = 'NEEDS_MANUAL_REVIEW'") && sql.includes("claim_state = 'CLAIMED'")) {
      const [attemptAt, errMsg, notes, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (t) {
        t.review_status = 'NEEDS_MANUAL_REVIEW';
        t.reconciliation_status = 'NEEDS_MANUAL_REVIEW';
        t.claim_state = 'CLAIMED';
        t.next_eligible_at = null;
        t.last_attempt_at = attemptAt;
        t.last_attempt_error = errMsg;
        t.admin_notes = notes;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    // 14. Admin update REVIEW_SUBMITTED / STOP_REMINDERS / PENDING
    if (sql.startsWith("UPDATE work_order_review_tracking SET review_status = 'PENDING'")) {
      const [nextElig, actorId, updAt, notes, id] = params;
      const t = state.work_order_review_tracking.find((x) => x.id === id);
      if (t) {
        t.review_status = 'PENDING';
        t.next_eligible_at = nextElig;
        t.status_updated_by = actorId;
        t.status_updated_at = updAt;
        if (notes != null) t.admin_notes = notes;
      }
      return [{ affectedRows: t ? 1 : 0 }];
    }

    if (sql.startsWith('UPDATE work_order_review_tracking SET review_status = ?, next_eligible_at = NULL, status_updated_by = ?')) {
      if (sql.includes('WHERE id = ?')) {
        const [status, actorId, updAt, notes, id] = params;
        const t = state.work_order_review_tracking.find((x) => x.id === id);
        if (t) {
          t.review_status = status;
          t.next_eligible_at = null;
          t.status_updated_by = actorId;
          t.status_updated_at = updAt;
          if (notes != null) t.admin_notes = notes;
        }
      } else {
        const [status, actorId, updAt, notes, workOrderId, r1, r2, p1, p2] = params;
        for (const t of state.work_order_review_tracking) {
          if (t.work_order_id !== Number(workOrderId) && t.review_status === 'PENDING') {
            if ((r1 != null && t.resident_id === r2) || (p1 != null && t.normalized_phone === p2)) {
              t.review_status = status;
              t.next_eligible_at = null;
              t.status_updated_by = actorId;
              t.status_updated_at = updAt;
              t.admin_notes = notes;
            }
          }
        }
      }
      return [{ affectedRows: 1 }];
    }

    // 15. Review tracking GET queries
    if (sql.startsWith('SELECT t.*, u.full_name AS status_updated_by_name FROM work_order_review_tracking')) {
      const t = state.work_order_review_tracking.find((x) => x.work_order_id === Number(params[0]));
      return [t ? [{ ...t, status_updated_by_name: 'Office Admin' }] : []];
    }

    if (sql.startsWith('SELECT e.*, u.full_name AS actor_name FROM work_order_review_events')) {
      const evs = state.work_order_review_events
        .filter((e) => e.work_order_id === Number(params[0]))
        .sort((a, b) => b.id - a.id);
      return [evs];
    }

    // 16. Events INSERT
    if (sql.startsWith('INSERT INTO work_order_review_events')) {
      const [workOrderId, residentId, eventType, actorUserId, actorRole, notes] = params;
      const ev = {
        id: state.nextEventId++,
        work_order_id: Number(workOrderId),
        resident_id: residentId || null,
        event_type: eventType,
        actor_user_id: actorUserId,
        actor_role: actorRole,
        notes,
        created_at: formatUtc(),
      };
      state.work_order_review_events.push(ev);
      return [{ insertId: ev.id }];
    }

    return [[]];
  };

  // Transaction snapshot rollback support
  const pool = {
    async query(sql, params) {
      return runSql(sql, params);
    },
    async getConnection() {
      let inTx = false;
      let snapshot = null;
      let txUnlock = null;

      return {
        async beginTransaction() {
          await new Promise((resolve) => {
            serializeTx(() => new Promise((release) => {
              txUnlock = release;
              inTx = true;
              snapshot = {
                tracking: state.work_order_review_tracking.map((x) => ({ ...x })),
                eventsCount: state.work_order_review_events.length,
              };
              resolve();
            }));
          });
        },
        async query(sql, params) {
          return runSql(sql, params);
        },
        async commit() {
          inTx = false;
          snapshot = null;
          if (txUnlock) {
            const fn = txUnlock;
            txUnlock = null;
            fn();
          }
        },
        async rollback() {
          if (inTx && snapshot) {
            state.work_order_review_tracking = snapshot.tracking.map((x) => ({ ...x }));
            state.work_order_review_events.length = snapshot.eventsCount;
          }
          inTx = false;
          snapshot = null;
          if (txUnlock) {
            const fn = txUnlock;
            txUnlock = null;
            fn();
          }
        },
        release() {
          if (txUnlock) {
            const fn = txUnlock;
            txUnlock = null;
            fn();
          }
        },
      };
    },
  };

  return { state, reset, pool };
};

// Inject DB mock into require cache BEFORE loading services/controllers
const dbModulePath = require.resolve('../config/db');
const mockDb = createInMemoryDbMock();
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: {
    pool: mockDb.pool,
    testDbConnection: async () => true,
  },
};

// Now require modules under test
const GoogleReviewTrackingService = require('../services/googleReviewTracking.service');
const {
  runInvoiceReminderJob,
  getInvoiceSettings,
  MAX_INVOICE_REMINDERS,
  REVIEW_REMINDER_INTERVAL_HOURS,
} = require('../scheduler/invoiceReminderJob');
const jobController = require('../controllers/job.controller');
const jobRoutes = require('../routes/job.routes');
const NotificationService = require('../services/notification.service');

const createMockRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    status(c) {
      out.statusCode = c;
      return this;
    },
    json(b) {
      out.body = b;
      return out;
    },
    out,
  };
};

(async () => {
  let twilioCalls = [];
  let twilioBehavior = 'SUCCESS'; // 'SUCCESS' | 'HTTP_500' | 'FAIL_ONCE_THEN_OK'

  global.fetch = async (url, init) => {
    assert.ok(String(url).includes('api.twilio.com'), `Unexpected external URL in offline test: ${url}`);
    if (twilioBehavior === 'HTTP_500') {
      return { ok: false, status: 500, json: async () => ({ message: 'Twilio outage 500' }) };
    }
    if (twilioBehavior === 'FAIL_ONCE_THEN_OK') {
      twilioBehavior = 'SUCCESS';
      return { ok: false, status: 502, json: async () => ({ message: 'Transient Twilio 502' }) };
    }
    const params = new URLSearchParams(init.body);
    const sid = `SM_TEST_${twilioCalls.length + 1}`;
    twilioCalls.push({ to: params.get('To'), from: params.get('From'), body: params.get('Body'), sid });
    return { ok: true, status: 201, json: async () => ({ sid }) };
  };

  try {
    // ── TEST 1: Initial invitation on Invoiced transition ────────────────────
    mockDb.reset();
    twilioCalls = [];
    twilioBehavior = 'SUCCESS';

    mockDb.state.residents.push({
      id: 101,
      full_name: 'Alice Tenant',
      phone: '07990629101',
      additional_phones: ['07990629199'],
    });
    mockDb.state.work_orders.push({
      id: 1001,
      job_number: 'JOB-1001',
      title: 'Boiler Check',
      property_address: '10 High St',
      pipeline_stage: 'Completed Jobs',
      resident_id: 101,
      contact_phone: '07990629101',
      invoice_reminder_count: 0,
      last_invoice_reminder_at: null,
    });

    const reqMove = {
      params: { id: '1001' },
      body: { pipeline_stage: 'Invoiced' },
      user: { id: 1, full_name: 'Office Admin', role: 'OFFICE_ADMIN' },
    };
    const resMove = createMockRes();
    await jobController.moveJobStage(reqMove, resMove, (err) => { throw err; });

    assert.strictEqual(resMove.out.statusCode, 200);
    assert.strictEqual(twilioCalls.length, 1, 'Expected initial Google Review SMS on move to Invoiced');
    assert.strictEqual(twilioCalls[0].to, '+447990629101');
    assert.ok(twilioCalls[0].body.includes('https://share.google/Lc4k7bsomXdNuh0Z5'), 'Expected configured Google Review URL');

    const trk1001 = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 1001);
    assert.ok(trk1001);
    assert.strictEqual(trk1001.sms_sent_count, 1);
    assert.strictEqual(trk1001.claim_state, 'CLAIMED');
    assert.strictEqual(trk1001.review_status, 'PENDING');
    assert.ok(trk1001.initial_sent_at);
    assert.ok(trk1001.next_eligible_at);
    assert.strictEqual(mockDb.state.work_orders[0].invoice_reminder_count, 0, 'Must NEVER use/mutate legacy invoice_reminder_count');
    console.log('✓ Test 1 PASS: Initial invitation triggered on Invoiced transition');

    // Also test transition via updateJobStatus
    mockDb.state.residents.push({ id: 102, full_name: 'Bob Tenant', phone: '07990629102' });
    mockDb.state.work_orders.push({
      id: 1002,
      job_number: 'JOB-1002',
      title: 'Tap Fix',
      property_address: '12 High St',
      pipeline_stage: 'Completed Jobs',
      resident_id: 102,
      contact_phone: '07990629102',
      invoice_reminder_count: 0,
    });
    const resStatus = createMockRes();
    await jobController.updateJobStatus(
      { params: { id: '1002' }, body: { pipeline_stage: 'Invoiced' }, user: { id: 1, full_name: 'Office Admin', role: 'OFFICE_ADMIN' } },
      resStatus,
      (err) => { throw err; }
    );
    assert.strictEqual(resStatus.out.statusCode, 200);
    assert.strictEqual(twilioCalls.length, 2, 'Expected initial Google Review SMS via updateJobStatus -> Invoiced');
    console.log('  ✓ Transition via updateJobStatus also verified');

    // ── TEST 2: Multiple Work Orders for same tenant (lifetime dedup) ────────
    mockDb.state.work_orders.push({
      id: 1003,
      job_number: 'JOB-1003',
      title: 'Second Job Same Resident',
      pipeline_stage: 'Completed Jobs',
      resident_id: 101, // Same resident as 1001
      contact_phone: '07990629101',
    });
    await jobController.moveJobStage(
      { params: { id: '1003' }, body: { pipeline_stage: 'Invoiced' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      createMockRes(),
      (err) => { throw err; }
    );
    const trk1003 = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 1003);
    assert.strictEqual(twilioCalls.length, 2, 'Second work order for same resident must NOT send SMS');
    assert.strictEqual(trk1003.review_status, 'SKIPPED_DUPLICATE_TENANT');
    assert.strictEqual(trk1003.claim_state, 'NONE');

    // Different resident_id sharing the SAME primary normalized phone
    mockDb.state.residents.push({ id: 103, full_name: 'Alice Partner', phone: '+44 7990 629101' });
    mockDb.state.work_orders.push({
      id: 1004,
      job_number: 'JOB-1004',
      title: 'Same Phone Different Resident Row',
      pipeline_stage: 'Completed Jobs',
      resident_id: 103,
      contact_phone: '07990629101',
    });
    await jobController.moveJobStage(
      { params: { id: '1004' }, body: { pipeline_stage: 'Invoiced' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      createMockRes(),
      (err) => { throw err; }
    );
    const trk1004 = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 1004);
    assert.strictEqual(twilioCalls.length, 2, 'Second work order sharing normalized phone must NOT send SMS');
    assert.strictEqual(trk1004.review_status, 'SKIPPED_DUPLICATE_TENANT');

    // Rule 2 compatibility: unverified LEGACY_FROZEN with claim_state='NONE' must NOT block future eligible job
    mockDb.state.residents.push({ id: 104, full_name: 'Legacy Tenant', phone: '07990629104' });
    mockDb.state.work_orders.push({ id: 500, pipeline_stage: 'Invoiced', resident_id: 104, invoice_reminder_count: 2 });
    mockDb.state.work_order_review_tracking.push({
      id: mockDb.state.nextTrackingId++,
      work_order_id: 500,
      resident_id: 104,
      normalized_phone: '+447990629104',
      review_status: 'LEGACY_FROZEN',
      claim_state: 'NONE',
      sms_sent_count: 0,
      legacy_invoice_reminder_count: 2,
    });
    mockDb.state.work_orders.push({ id: 1005, job_number: 'JOB-1005', title: 'New Eligible', pipeline_stage: 'Completed Jobs', resident_id: 104 });
    await jobController.moveJobStage(
      { params: { id: '1005' }, body: { pipeline_stage: 'Invoiced' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      createMockRes(),
      (err) => { throw err; }
    );
    assert.strictEqual(twilioCalls.length, 3, 'New eligible job for tenant with unverified LEGACY_FROZEN (claim=NONE) SHOULD send SMS #1');
    console.log('✓ Test 2 PASS: Multiple Work Orders per tenant deduplicated; unverified legacy NONE allows future claim');

    // ── TEST 4: No reminder before 72 hours (even with INVOICE_REMINDER_INTERVAL_HOURS=24) ──
    assert.strictEqual(REVIEW_REMINDER_INTERVAL_HOURS, 72);
    const t0 = new Date('2026-12-01T10:00:00Z');
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 201, full_name: 'Timing Tenant', phone: '07990629201' });
    mockDb.state.work_orders.push({
      id: 2001,
      job_number: 'JOB-2001',
      title: 'Timing Check',
      pipeline_stage: 'Invoiced',
      resident_id: 201,
    });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(2001, { now: t0, retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1);

    // Run scheduler at +24h and +71h59m
    const res24h = await runInvoiceReminderJob({ now: new Date('2026-12-02T10:00:00Z'), retryDelayMs: 0 });
    const res71h59m = await runInvoiceReminderJob({ now: new Date('2026-12-04T09:59:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1, 'Must NOT send reminder at 24h or 71h59m');
    assert.strictEqual(res24h.sent, 0);
    assert.strictEqual(res71h59m.sent, 0);
    console.log('✓ Test 4 PASS: No reminder before 72 hours');

    // ── TEST 3: 72-hour reminder timing ──────────────────────────────────────
    const res72h = await runInvoiceReminderJob({ now: new Date('2026-12-04T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(res72h.sent, 1);
    assert.strictEqual(twilioCalls.length, 2, 'Reminder SMS #2 MUST fire at exact 72h mark');
    const trk2001 = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 2001);
    assert.strictEqual(trk2001.sms_sent_count, 2);
    assert.strictEqual(trk2001.review_status, 'COMPLETED_MAX_SMS');
    assert.ok(trk2001.reminder_sent_at);
    assert.strictEqual(trk2001.next_eligible_at, null);
    console.log('✓ Test 3 PASS: 72-hour reminder fires accurately at >= 72h');

    // ── TEST 5: No third SMS ─────────────────────────────────────────────────
    const resAfterCap = await runInvoiceReminderJob({ now: new Date('2026-12-10T10:00:00Z'), retryDelayMs: 0 });
    const directResAfterCap = await GoogleReviewTrackingService.handleWorkOrderInvoiced(2001, {
      now: new Date('2026-12-15T10:00:00Z'),
      retryDelayMs: 0,
    });
    assert.strictEqual(resAfterCap.sent, 0);
    assert.strictEqual(directResAfterCap.sent, false);
    assert.strictEqual(twilioCalls.length, 2, 'Must NEVER send a third Google Review SMS');
    console.log('✓ Test 5 PASS: Strictly capped at 2 SMS (no 3rd SMS)');

    // ── TEST 6: REVIEW_SUBMITTED stops reminders + RBAC guard ────────────────
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 301, full_name: 'Reviewer Tenant', phone: '07990629301' });
    mockDb.state.work_orders.push({ id: 3001, job_number: 'JOB-3001', pipeline_stage: 'Invoiced', resident_id: 301 });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(3001, { now: t0, retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1);

    // RBAC checks on controller & route middleware
    const resForbiddenTeam = createMockRes();
    await jobController.updateJobReviewStatus(
      { params: { id: '3001' }, body: { review_status: 'REVIEW_SUBMITTED' }, user: { id: 2, role: 'OFFICE_TEAM' } },
      resForbiddenTeam,
      (e) => { throw e; }
    );
    assert.strictEqual(resForbiddenTeam.out.statusCode, 403, 'OFFICE_TEAM must be forbidden');

    // Route middleware verification
    const reviewStatusLayer = jobRoutes.stack.find((l) => l.route && l.route.path === '/:id/review-status' && l.route.methods.put);
    const reviewTrackLayer = jobRoutes.stack.find((l) => l.route && l.route.path === '/:id/review-tracking' && l.route.methods.get);
    assert.ok(reviewStatusLayer, 'PUT /:id/review-status must be mounted');
    assert.ok(reviewTrackLayer, 'GET /:id/review-tracking must be mounted');

    const resAdminRev = createMockRes();
    await jobController.updateJobReviewStatus(
      { params: { id: '3001' }, body: { review_status: 'REVIEW_SUBMITTED', notes: 'Verified on Google Maps' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      resAdminRev,
      (e) => { throw e; }
    );
    assert.strictEqual(resAdminRev.out.statusCode, 200);
    assert.strictEqual(resAdminRev.out.body.data.review_status, 'REVIEW_SUBMITTED');

    // Wait >= 72h -> reminder must NOT fire
    await runInvoiceReminderJob({ now: new Date('2026-12-06T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1, 'REVIEW_SUBMITTED must stop 72h reminder immediately');

    // Future Invoiced work order for same tenant must ALSO be blocked
    mockDb.state.work_orders.push({ id: 3002, job_number: 'JOB-3002', pipeline_stage: 'Invoiced', resident_id: 301 });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(3002, { now: new Date('2026-12-07T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1, 'Future work orders for REVIEW_SUBMITTED tenant must stay blocked');
    console.log('✓ Test 6 PASS: REVIEW_SUBMITTED stops reminders + blocks future jobs + RBAC enforced');

    // ── TEST 7: STOP_REMINDERS stops reminders & blocks future jobs ──────────
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 401, full_name: 'OptOut Tenant', phone: '07990629401' });
    mockDb.state.work_orders.push({ id: 4001, job_number: 'JOB-4001', pipeline_stage: 'Invoiced', resident_id: 401 });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(4001, { now: t0, retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1);

    const resStop = createMockRes();
    await jobController.updateJobReviewStatus(
      { params: { id: '4001' }, body: { review_status: 'STOP_REMINDERS' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      resStop,
      (e) => { throw e; }
    );
    assert.strictEqual(resStop.out.statusCode, 200);
    await runInvoiceReminderJob({ now: new Date('2026-12-06T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1, 'STOP_REMINDERS must stop 72h reminder immediately');

    mockDb.state.work_orders.push({ id: 4002, job_number: 'JOB-4002', pipeline_stage: 'Invoiced', resident_id: 401 });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(4002, { now: new Date('2026-12-07T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1, 'Future work order after STOP_REMINDERS must stay blocked');
    console.log('✓ Test 7 PASS: STOP_REMINDERS stops reminders & blocks future tenant SMS');

    // ── TEST 8: Invalid / landline phone handling & primary phone only ────────
    mockDb.reset();
    twilioCalls = [];
    // Resident has UK landline as PRIMARY phone, even though additional_phones has a valid mobile!
    mockDb.state.residents.push({
      id: 501,
      full_name: 'Landline Tenant',
      phone: '01214960000',
      additional_phones: ['07990629999'],
    });
    mockDb.state.residents.push({
      id: 502,
      full_name: 'Invalid Text Tenant',
      phone: 'COLLECTKEYS',
    });
    mockDb.state.work_orders.push({ id: 5001, job_number: 'JOB-5001', pipeline_stage: 'Invoiced', resident_id: 501, contact_phones: ['07990629999'] });
    mockDb.state.work_orders.push({ id: 5002, job_number: 'JOB-5002', pipeline_stage: 'Invoiced', resident_id: 502 });

    const r5001 = await GoogleReviewTrackingService.handleWorkOrderInvoiced(5001, { now: t0, retryDelayMs: 0 });
    const r5002 = await GoogleReviewTrackingService.handleWorkOrderInvoiced(5002, { now: t0, retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 0, 'Must NEVER send to landline or invalid number or additional_phones fallback');
    assert.strictEqual(r5001.reason, 'INVALID_OR_LANDLINE_PHONE');
    assert.strictEqual(r5002.reason, 'INVALID_OR_LANDLINE_PHONE');

    const t5001 = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 5001);
    assert.strictEqual(t5001.review_status, 'NEEDS_MANUAL_REVIEW');
    assert.strictEqual(t5001.claim_state, 'NONE', 'Landline must NOT lock tenant claim');
    assert.strictEqual(t5001.sms_sent_count, 0, 'Landline must NOT consume an SMS slot');
    assert.strictEqual(mockDb.state.notification_delivery.filter((d) => d.status === 'SENT').length, 0);
    console.log('✓ Test 8 PASS: Landline/invalid phone skipped using primary phone only; 0 slots consumed');

    // ── TEST 9: Provider failure & skipped result NEVER log SENT or burn slot ─
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 601, full_name: 'Retry Tenant', phone: '07990629601' });
    mockDb.state.work_orders.push({ id: 6001, job_number: 'JOB-6001', pipeline_stage: 'Invoiced', resident_id: 601 });

    twilioBehavior = 'HTTP_500';
    const failRes = await GoogleReviewTrackingService.handleWorkOrderInvoiced(6001, { now: t0, retryDelayMs: 0 });
    assert.strictEqual(failRes.sent, false);
    assert.strictEqual(failRes.failed, true);

    const trk6001Fail = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 6001);
    assert.strictEqual(trk6001Fail.sms_sent_count, 0, 'Failed SMS #1 MUST NOT increment sms_sent_count');
    assert.strictEqual(trk6001Fail.claim_state, 'NONE', 'Failed SMS #1 must release tenant claim');
    assert.ok(mockDb.state.notification_delivery.every((d) => d.status === 'FAILED'), 'notification_delivery must be FAILED, never SENT');

    // Direct NotificationService skipped provider contract check
    const skipRes = await NotificationService._processChannelDelivery(
      mockDb.pool,
      null,
      'SMS',
      '+447700900111',
      async () => ({ success: false, skipped: true, reason: 'Blocked test skip' }),
      6001,
      { retryDelayMs: 0 }
    );
    assert.strictEqual(skipRes.success, false);
    assert.strictEqual(skipRes.skipped, true);
    const latestDelivery = mockDb.state.notification_delivery[mockDb.state.notification_delivery.length - 1];
    assert.strictEqual(latestDelivery.status, 'SKIPPED', 'Skipped provider result MUST NEVER log as SENT');

    // Retry succeeds when Twilio recovers
    twilioBehavior = 'SUCCESS';
    const retryRes = await runInvoiceReminderJob({ now: new Date('2026-12-01T11:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(retryRes.sent, 1);
    assert.strictEqual(twilioCalls.length, 1);
    const trk6001Ok = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 6001);
    assert.strictEqual(trk6001Ok.sms_sent_count, 1);
    assert.strictEqual(trk6001Ok.claim_state, 'CLAIMED');
    console.log('✓ Test 9 PASS: Provider failure/skip never logs SENT, preserves slot, and retries cleanly');

    // ── TEST 10: Concurrent scheduler & concurrent tenant execution ──────────
    mockDb.reset();
    twilioCalls = [];
    twilioBehavior = 'SUCCESS';
    mockDb.state.residents.push({ id: 701, full_name: 'Concurrent Tenant', phone: '07990629701' });
    mockDb.state.work_orders.push({ id: 7001, job_number: 'JOB-7001', pipeline_stage: 'Invoiced', resident_id: 701 });
    mockDb.state.work_orders.push({ id: 7002, job_number: 'JOB-7002', pipeline_stage: 'Invoiced', resident_id: 701 });

    // A: Two parallel dispatches on the SAME job
    await Promise.all([
      GoogleReviewTrackingService.handleWorkOrderInvoiced(7001, { now: t0, retryDelayMs: 0 }),
      GoogleReviewTrackingService.handleWorkOrderInvoiced(7001, { now: t0, retryDelayMs: 0 }),
    ]);
    assert.strictEqual(twilioCalls.length, 1, 'Concurrent calls on same job must send strictly 1 SMS');

    // B: Two parallel scheduler runs at >= 72h
    await Promise.all([
      runInvoiceReminderJob({ now: new Date('2026-12-04T11:00:00Z'), retryDelayMs: 0 }),
      runInvoiceReminderJob({ now: new Date('2026-12-04T11:00:00Z'), retryDelayMs: 0 }),
    ]);
    assert.strictEqual(twilioCalls.length, 2, 'Concurrent scheduler runs must send strictly 1 reminder (total 2)');

    // C: Forced ER_DUP_ENTRY race condition on two jobs for SAME tenant
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 702, full_name: 'Race Tenant', phone: '07990629702' });
    mockDb.state.work_orders.push({ id: 7003, job_number: 'JOB-7003', pipeline_stage: 'Invoiced', resident_id: 702 });
    mockDb.state.work_orders.push({ id: 7004, job_number: 'JOB-7004', pipeline_stage: 'Invoiced', resident_id: 702 });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(7003, { now: t0, retryDelayMs: 0 });
    mockDb.state.simulateRaceBeforeClaimOnce = true;
    const raceRes = await GoogleReviewTrackingService.handleWorkOrderInvoiced(7004, { now: t0, retryDelayMs: 0 });
    assert.strictEqual(raceRes.sent, false);
    assert.strictEqual(raceRes.reason, 'DUPLICATE_TENANT_RACE');
    assert.strictEqual(twilioCalls.length, 1, 'UNIQUE claim index ER_DUP_ENTRY backstop must prevent duplicate send');
    console.log('✓ Test 10 PASS: Concurrent scheduler & tenant race execution strictly serialized');

    // ── TEST 11: Existing invoice reminder regression ────────────────────────
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.settings.invoiceRemindersEnabled = false;
    mockDb.state.residents.push({ id: 801, full_name: 'Disabled Setting Tenant', phone: '07990629801' });
    mockDb.state.work_orders.push({ id: 8001, job_number: 'JOB-8001', pipeline_stage: 'Invoiced', resident_id: 801, invoice_reminder_count: 0 });

    const disabledRes = await runInvoiceReminderJob({ now: t0, retryDelayMs: 0 });
    assert.strictEqual(disabledRes.enabled, false);
    assert.strictEqual(twilioCalls.length, 0, 'invoiceRemindersEnabled=false must pause review automation');

    const cfgCheck = await getInvoiceSettings();
    assert.strictEqual(cfgCheck.googleReviewLink, 'https://share.google/Lc4k7bsomXdNuh0Z5');

    // Verify migrated #942-style job: invoice_reminder_count=1, sms_sent_count=1 -> ignores 24h, waits 72h
    mockDb.state.settings.invoiceRemindersEnabled = true;
    mockDb.state.residents.push({ id: 802, full_name: 'Migrated 942', phone: '07990629802' });
    mockDb.state.work_orders.push({
      id: 942,
      job_number: 'JOB-942',
      pipeline_stage: 'Invoiced',
      resident_id: 802,
      invoice_reminder_count: 1,
      last_invoice_reminder_at: '2026-12-17 09:15:34',
    });
    mockDb.state.work_order_review_tracking.push({
      id: mockDb.state.nextTrackingId++,
      work_order_id: 942,
      resident_id: 802,
      normalized_phone: '+447990629802',
      review_status: 'PENDING',
      claim_state: 'CLAIMED',
      sms_sent_count: 1,
      initial_sent_at: '2026-12-17 09:15:34',
      next_eligible_at: '2026-12-20 09:15:34',
      legacy_invoice_reminder_count: 1,
      legacy_verified_invoice_sms_at: '2026-12-17 09:15:34',
      legacy_verified_delivery_id: 8195,
      sms_category: 'INVOICE_REMINDER_WITH_REVIEW_LINK',
      reconciliation_status: 'VERIFIED_DELIVERED',
    });
    // Mark #8001 LEGACY_FROZEN so only #942 is pending
    mockDb.state.work_order_review_tracking.push({
      id: mockDb.state.nextTrackingId++,
      work_order_id: 8001,
      resident_id: 801,
      normalized_phone: '+447990629801',
      review_status: 'LEGACY_FROZEN',
      claim_state: 'NONE',
      sms_sent_count: 0,
    });

    await runInvoiceReminderJob({ now: new Date('2026-12-18 10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 0, '#942 must NOT fire at 24h under legacy interval');
    await runInvoiceReminderJob({ now: new Date('2026-12-20 09:16:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 1, '#942 reminder #2 fires after 72h');
    assert.strictEqual(mockDb.state.work_orders.find((w) => w.id === 942).invoice_reminder_count, 1, 'Legacy counter untouched');
    console.log('✓ Test 11 PASS: Settings toggle, exports, legacy counter preservation, and #942 72h rule verified');

    // ── TEST 12: Migration schema compatibility ──────────────────────────────
    const sqlText = fs.readFileSync(path.resolve(__dirname, 'migrate-google-review-tracking.sql'), 'utf8');
    const requiredTokens = [
      'CREATE TABLE IF NOT EXISTS work_order_review_tracking',
      'CREATE TABLE IF NOT EXISTS work_order_review_events',
      'uk_wort_work_order',
      'uk_wort_resident_claim',
      'uk_wort_phone_claim',
      'active_resident_claim',
      'active_phone_claim',
      "'PENDING'",
      "'COMPLETED_MAX_SMS'",
      "'REVIEW_SUBMITTED'",
      "'STOP_REMINDERS'",
      "'SKIPPED_DUPLICATE_TENANT'",
      "'LEGACY_FROZEN'",
      "'NEEDS_MANUAL_REVIEW'",
      "'INITIAL_SMS_SENT'",
      "'REMINDER_SMS_SENT'",
      "'SMS_SKIPPED_INVALID_PHONE'",
      "'SMS_SKIPPED_DUPLICATE_TENANT'",
      "'SMS_DELIVERY_FAILED'",
      "'ADMIN_MARKED_REVIEW_SUBMITTED'",
      "'ADMIN_MARKED_STOP_REMINDERS'",
      "'ADMIN_REENABLED_REMINDERS'",
      "'DEDICATED_GOOGLE_REVIEW'",
      "'VERIFIED_DELIVERED'",
    ];
    for (const tok of requiredTokens) {
      assert.ok(sqlText.includes(tok), `Migration SQL missing expected schema token: ${tok}`);
    }

    // Missing tables fail-safe check (pre-migration deploy safety)
    mockDb.state.missingTrackingTables = true;
    const preMigTransition = await GoogleReviewTrackingService.handleWorkOrderInvoiced(942, { now: t0, retryDelayMs: 0 });
    const preMigScheduler = await runInvoiceReminderJob({ now: t0, retryDelayMs: 0 });
    assert.strictEqual(preMigTransition.reason, 'REVIEW_TRACKING_TABLES_MISSING');
    assert.strictEqual(preMigScheduler.reason, 'REVIEW_TRACKING_TABLES_MISSING');
    assert.strictEqual(twilioCalls.length, 1, 'Pre-migration missing tables must safely no-op without sending legacy SMS');
    console.log('✓ Test 12 PASS: Migration schema tokens & pre-migration safe no-op verified');

    // ── FIX 1 TESTS: Twilio Success + DB Failure, Crash, Expired Lease & Uncertain Outcomes ─
    // Case F1-A: Twilio succeeds on Initial SMS #1, Phase 3 DB finalization fails
    mockDb.reset();
    twilioCalls = [];
    twilioBehavior = 'SUCCESS';
    const baseFix1 = new Date('2026-12-10T10:00:00Z');
    mockDb.state.clockNow = baseFix1;
    mockDb.state.residents.push({ id: 901, full_name: 'Phase3 Fail Tenant', phone: '07990629901' });
    mockDb.state.work_orders.push({ id: 9001, job_number: 'JOB-9001', pipeline_stage: 'Invoiced', resident_id: 901 });
    mockDb.state.failPhase3Once = true;

    let phase3ErrCaught = false;
    try {
      await GoogleReviewTrackingService.handleWorkOrderInvoiced(9001, { now: baseFix1, retryDelayMs: 0 });
    } catch (e) {
      phase3ErrCaught = /Simulated Phase 3 DB/.test(e.message);
    }
    assert.ok(phase3ErrCaught, 'Expected Phase 3 DB failure error to propagate cleanly');
    assert.strictEqual(twilioCalls.length, 1, 'Twilio actually delivered SMS #1 once before Phase 3 DB failed');

    const trk9001Mid = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 9001);
    assert.strictEqual(trk9001Mid.sms_sent_count, 0);
    assert.strictEqual(trk9001Mid.claim_state, 'CLAIMED');
    assert.ok(String(trk9001Mid.last_attempt_error).startsWith('IN_FLIGHT:SMS1'));

    // Before 5 minutes: blocked as CONCURRENT_IN_FLIGHT (0 extra SMS)
    const beforeLeaseExp = await runInvoiceReminderJob({ now: new Date('2026-12-10T10:03:00Z'), retryDelayMs: 0 });
    assert.strictEqual(beforeLeaseExp.sent, 0);
    assert.strictEqual(twilioCalls.length, 1);

    // After 5 minutes: expired lease reconciles confirmed TWILIO notification_delivery and RECOVERS SMS #1 (0 duplicate sends!)
    const afterLeaseExp = await runInvoiceReminderJob({ now: new Date('2026-12-10T10:06:00Z'), retryDelayMs: 0 });
    assert.strictEqual(afterLeaseExp.sent, 0);
    assert.strictEqual(twilioCalls.length, 1, 'Confirmed Twilio delivery MUST recover without sending duplicate initial SMS');

    const trk9001Recovered = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 9001);
    assert.strictEqual(trk9001Recovered.sms_sent_count, 1);
    assert.strictEqual(trk9001Recovered.claim_state, 'CLAIMED');
    assert.strictEqual(trk9001Recovered.reconciliation_status, 'VERIFIED_DELIVERED');
    assert.strictEqual(trk9001Recovered.last_attempt_error, null);
    assert.strictEqual(trk9001Recovered.initial_sent_at, '2026-12-10 10:00:00');
    assert.strictEqual(trk9001Recovered.next_eligible_at, '2026-12-13 10:00:00');

    // Also verify Reminder #2 recovery after 72h when Phase 3 DB fails!
    const tRem9001 = new Date('2026-12-13T10:05:00Z');
    mockDb.state.clockNow = tRem9001;
    mockDb.state.failPhase3Once = true;
    try {
      await GoogleReviewTrackingService.dispatchGoogleReviewSmsForWorkOrder(9001, { now: tRem9001, retryDelayMs: 0 });
    } catch (e) {
      assert.ok(/Simulated Phase 3 DB/.test(e.message));
    }
    assert.strictEqual(twilioCalls.length, 2, 'Twilio sent reminder SMS #2 once before Phase 3 DB drop');

    await runInvoiceReminderJob({ now: new Date('2026-12-13T10:12:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 2, 'Confirmed Twilio reminder MUST recover without duplicate reminder SMS');
    const trk9001Max = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 9001);
    assert.strictEqual(trk9001Max.sms_sent_count, 2);
    assert.strictEqual(trk9001Max.review_status, 'COMPLETED_MAX_SMS');
    assert.strictEqual(trk9001Max.next_eligible_at, null);

    // Subsequent run after max 2 -> strictly 0 SMS
    await runInvoiceReminderJob({ now: new Date('2026-12-20T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 2, 'Strictly max 2 SMS after recovery');
    console.log('✓ Test 13 PASS (Fix 1A): Twilio success + Phase 3 DB fail recovers SMS #1 & #2 from notification_delivery with ZERO duplicates');

    // Case F1-B: Generic INVOICE_REMINDER / non-Twilio / PENDING crash (uncertain delivery outcome)
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 902, full_name: 'Uncertain Crash Tenant', phone: '07990629902' });
    mockDb.state.work_orders.push({ id: 9002, job_number: 'JOB-9002', pipeline_stage: 'Invoiced', resident_id: 902 });

    // Seed an expired IN_FLIGHT lease + an old generic INVOICE_REMINDER notification (must NOT count as Google Review proof!)
    // + a crashed PENDING delivery (uncertain whether Twilio HTTP completed)
    mockDb.state.notifications.push({
      id: 777,
      user_id: null,
      type: 'INVOICE_REMINDER',
      title: 'Generic Invoice Reminder',
      message: 'Old generic msg',
    });
    mockDb.state.notification_delivery.push({
      id: 888,
      notification_id: 777,
      channel: 'SMS',
      recipient: '+447990629902',
      status: 'SENT',
      provider: 'TWILIO',
      provider_message_id: 'SM_GENERIC_WRONG_TYPE',
      work_order_id: 9002,
      sent_at: '2026-12-10 10:00:02',
      created_at: '2026-12-10 10:00:02',
    });
    mockDb.state.notification_delivery.push({
      id: 889,
      notification_id: null,
      channel: 'SMS',
      recipient: '+447990629902',
      status: 'PENDING',
      provider: null,
      provider_message_id: null,
      work_order_id: 9002,
      sent_at: null,
      created_at: '2026-12-10 10:00:03',
    });
    mockDb.state.work_order_review_tracking.push({
      id: mockDb.state.nextTrackingId++,
      work_order_id: 9002,
      resident_id: 902,
      normalized_phone: '+447990629902',
      review_status: 'PENDING',
      claim_state: 'CLAIMED',
      sms_sent_count: 0,
      last_attempt_at: '2026-12-10 10:00:00',
      last_attempt_error: 'IN_FLIGHT:SMS1:GOOGLE_REVIEW_INVITATION',
    });

    await runInvoiceReminderJob({ now: new Date('2026-12-10T10:10:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 0, 'Uncertain expired lease & generic INVOICE_REMINDER must NEVER trigger auto-resend');
    const trk9002 = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === 9002);
    assert.strictEqual(trk9002.review_status, 'NEEDS_MANUAL_REVIEW');
    assert.strictEqual(trk9002.reconciliation_status, 'NEEDS_MANUAL_REVIEW');
    assert.strictEqual(trk9002.claim_state, 'CLAIMED', 'Lifetime tenant claim MUST be preserved on uncertain outcome');
    assert.strictEqual(trk9002.sms_sent_count, 0);

    // Another new job for the same tenant stays blocked by preserved CLAIMED lock
    mockDb.state.work_orders.push({ id: 9003, job_number: 'JOB-9003', pipeline_stage: 'Invoiced', resident_id: 902 });
    await GoogleReviewTrackingService.handleWorkOrderInvoiced(9003, { now: new Date('2026-12-11T10:00:00Z'), retryDelayMs: 0 });
    assert.strictEqual(twilioCalls.length, 0, 'Sibling job must remain blocked while uncertain job holds tenant claim');
    console.log('✓ Test 14 PASS (Fix 1B): Generic INVOICE_REMINDER rejected & uncertain crash outcome -> NEEDS_MANUAL_REVIEW + CLAIMED preserved');

    // ── FIX 2 TESTS: Protect Terminal Admin Review Statuses from PENDING Override ──
    mockDb.reset();
    twilioCalls = [];
    mockDb.state.residents.push({ id: 910, full_name: 'Terminal Guard Tenant', phone: '07990629910' });
    const protectedCases = [
      { woId: 9101, status: 'REVIEW_SUBMITTED', smsCount: 1, claim: 'CLAIMED' },
      { woId: 9102, status: 'LEGACY_FROZEN', smsCount: 0, claim: 'NONE' },
      { woId: 9103, status: 'SKIPPED_DUPLICATE_TENANT', smsCount: 0, claim: 'NONE' },
      { woId: 9104, status: 'COMPLETED_MAX_SMS', smsCount: 2, claim: 'CLAIMED' },
    ];
    for (const pc of protectedCases) {
      mockDb.state.work_orders.push({ id: pc.woId, job_number: `JOB-${pc.woId}`, pipeline_stage: 'Invoiced', resident_id: 910 });
      mockDb.state.work_order_review_tracking.push({
        id: mockDb.state.nextTrackingId++,
        work_order_id: pc.woId,
        resident_id: 910,
        normalized_phone: '+447990629910',
        review_status: pc.status,
        claim_state: pc.claim,
        sms_sent_count: pc.smsCount,
      });

      const resBlock = createMockRes();
      await jobController.updateJobReviewStatus(
        { params: { id: String(pc.woId) }, body: { review_status: 'PENDING' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
        resBlock,
        (e) => { throw e; }
      );
      assert.strictEqual(resBlock.out.statusCode, 400, `PENDING MUST be rejected with HTTP 400 from ${pc.status}`);
      const rowAfter = mockDb.state.work_order_review_tracking.find((t) => t.work_order_id === pc.woId);
      assert.strictEqual(rowAfter.review_status, pc.status, `${pc.status} must remain unchanged`);
    }

    // Also verify PENDING cannot bypass an existing lifetime tenant claim on another work order
    mockDb.state.residents.push({ id: 911, full_name: 'Stop Reverse Tenant', phone: '07990629911' });
    mockDb.state.work_orders.push({ id: 9111, pipeline_stage: 'Invoiced', resident_id: 911 });
    mockDb.state.work_orders.push({ id: 9112, pipeline_stage: 'Invoiced', resident_id: 911 });
    mockDb.state.work_order_review_tracking.push({
      id: mockDb.state.nextTrackingId++,
      work_order_id: 9111,
      resident_id: 911,
      normalized_phone: '+447990629911',
      review_status: 'COMPLETED_MAX_SMS',
      claim_state: 'CLAIMED',
      sms_sent_count: 2,
    });
    mockDb.state.work_order_review_tracking.push({
      id: mockDb.state.nextTrackingId++,
      work_order_id: 9112,
      resident_id: 911,
      normalized_phone: '+447990629911',
      review_status: 'NEEDS_MANUAL_REVIEW',
      claim_state: 'NONE',
      sms_sent_count: 0,
    });
    const resBypass = createMockRes();
    await jobController.updateJobReviewStatus(
      { params: { id: '9112' }, body: { review_status: 'PENDING' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      resBypass,
      (e) => { throw e; }
    );
    assert.strictEqual(resBypass.out.statusCode, 400, 'PENDING must NOT bypass existing lifetime tenant claim on #9111');

    // Verify STOP_REMINDERS & REVIEW_SUBMITTED still work normally when set by Admin
    mockDb.state.residents.push({ id: 912, full_name: 'Admin Stop OK Tenant', phone: '07990629912' });
    mockDb.state.work_orders.push({ id: 9121, pipeline_stage: 'Invoiced', resident_id: 912 });
    const resStopOk = createMockRes();
    await jobController.updateJobReviewStatus(
      { params: { id: '9121' }, body: { review_status: 'STOP_REMINDERS' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      resStopOk,
      (e) => { throw e; }
    );
    assert.strictEqual(resStopOk.out.statusCode, 200);
    assert.strictEqual(resStopOk.out.body.data.review_status, 'STOP_REMINDERS');

    const resRevOk = createMockRes();
    await jobController.updateJobReviewStatus(
      { params: { id: '9121' }, body: { review_status: 'REVIEW_SUBMITTED' }, user: { id: 1, role: 'OFFICE_ADMIN' } },
      resRevOk,
      (e) => { throw e; }
    );
    assert.strictEqual(resRevOk.out.statusCode, 200);
    assert.strictEqual(resRevOk.out.body.data.review_status, 'REVIEW_SUBMITTED');
    console.log('✓ Test 15 PASS (Fix 2): Terminal statuses & lifetime tenant claims protected against PENDING override; STOP_REMINDERS & REVIEW_SUBMITTED intact');

    console.log('\nALL 15 PHASE 2B + AUDIT FIX TESTS PASSED (ZERO DB WRITES, ZERO LIVE NETWORK CALLS).');
  } finally {
    global.fetch = originalFetch;
    restoreEnv();
  }
})();
