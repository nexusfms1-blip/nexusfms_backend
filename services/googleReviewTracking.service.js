/**
 * Google Review SMS Automation & Tenant Deduplication Service
 * ---------------------------------------------------------------------------
 * Uses prepared tables from scripts/migrate-google-review-tracking.sql:
 *   - work_order_review_tracking (state, lifetime resident/phone claims, 2 SMS cap)
 *   - work_order_review_events   (append-only audit trail)
 *
 * Business & Safety Guarantees:
 *   1. Initial Google Review SMS triggers when Work Order moves to Invoiced.
 *   2. Strict lifetime limit of ONE initial invitation per tenant (resident_id or
 *      normalized primary mobile phone), enforced via DB transactions + UNIQUE claim keys.
 *   3. At most ONE follow-up reminder >= 72 hours after initial SMS (strict max = 2 SMS total).
 *   4. Admin stop statuses (REVIEW_SUBMITTED, STOP_REMINDERS) immediately halt all future SMS
 *      for both the work order and the tenant across future work orders.
 *   5. Primary phone only (residents.phone fallback to work_orders.contact_phone); landlines
 *      and invalid numbers are skipped without consuming an SMS slot or tenant claim.
 *   6. Never uses work_orders.invoice_reminder_count as the review SMS counter.
 *   7. Never consumes an SMS slot when the SMS provider fails or skips delivery.
 */

const { pool } = require('../config/db');
const NotificationService = require('./notification.service');
const { dispatchN8NWebhook } = require('./webhook.service');
const { normalizePhoneNumber, isUKLandline, canReceiveSMS } = require('../utils/phoneNormalizer');

const DEFAULT_GOOGLE_REVIEW_LINK = 'https://share.google/Lc4k7bsomXdNuh0Z5';
const REVIEW_REMINDER_INTERVAL_HOURS = Math.max(
  1,
  parseInt(process.env.GOOGLE_REVIEW_REMINDER_INTERVAL_HOURS || '72', 10) || 72
);
const MAX_GOOGLE_REVIEW_SMS = 2;
const IN_FLIGHT_PREFIX = 'IN_FLIGHT';
const IN_FLIGHT_LEASE_MS = 5 * 60 * 1000;

const ADMIN_STOP_STATUSES = ['REVIEW_SUBMITTED', 'STOP_REMINDERS'];
const NON_REENABLEABLE_STATUSES = [
  'REVIEW_SUBMITTED',
  'LEGACY_FROZEN',
  'SKIPPED_DUPLICATE_TENANT',
  'COMPLETED_MAX_SMS',
];
const TERMINAL_OR_BLOCKED_STATUSES = [
  'COMPLETED_MAX_SMS',
  'REVIEW_SUBMITTED',
  'STOP_REMINDERS',
  'SKIPPED_DUPLICATE_TENANT',
  'LEGACY_FROZEN',
  'NEEDS_MANUAL_REVIEW',
];

const isInFlightMarker = (val) => typeof val === 'string' && val.startsWith(IN_FLIGHT_PREFIX);

const buildInFlightMarker = (smsSlot, actionType) =>
  `${IN_FLIGHT_PREFIX}:SMS${smsSlot}:${actionType}`;

const parseInFlightMarker = (val, fallbackCount = 0) => {
  if (typeof val === 'string') {
    const m = val.match(/^IN_FLIGHT:SMS(\d+):([A-Z_]+)$/);
    if (m) {
      return { slot: Number(m[1]), actionType: m[2] };
    }
  }
  const slot = Math.min(MAX_GOOGLE_REVIEW_SMS, Number(fallbackCount || 0) + 1);
  return {
    slot,
    actionType: slot === 1 ? 'GOOGLE_REVIEW_INVITATION' : 'GOOGLE_REVIEW_REMINDER',
  };
};

const formatMysqlUtc = (dateInput = new Date()) => {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    return formatMysqlUtc(new Date());
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
};

const addHours = (dateInput, hours) => {
  const d = dateInput instanceof Date ? new Date(dateInput.getTime()) : new Date(dateInput);
  return new Date(d.getTime() + hours * 60 * 60 * 1000);
};

const parseUtcDate = (val) => {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  // MySQL dateStrings come back as 'YYYY-MM-DD HH:mm:ss' in UTC (db.js timezone: '+00:00')
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

const isMissingTrackingTableError = (err) => {
  const msg = String(err?.message || '');
  return (
    err?.code === 'ER_NO_SUCH_TABLE' ||
    err?.errno === 1146 ||
    /table .*work_order_review_(tracking|events).* doesn't exist/i.test(msg)
  );
};

const resolveValidatedPrimaryPhone = (residentPhone, contactPhone) => {
  const raw =
    (residentPhone && String(residentPhone).trim()) ||
    (contactPhone && String(contactPhone).trim()) ||
    null;

  if (!raw) {
    return {
      rawPhone: null,
      normalizedPhone: null,
      valid: false,
      reason: 'Missing primary phone number',
    };
  }

  const normalized = normalizePhoneNumber(raw);
  const landline = isUKLandline(normalized) || isUKLandline(raw);
  if (!normalized || landline || !canReceiveSMS(normalized)) {
    return {
      rawPhone: raw,
      normalizedPhone: null,
      valid: false,
      reason: landline ? 'Primary phone is a UK landline (SMS unsupported)' : 'Invalid or non-SMS primary phone',
    };
  }

  return {
    rawPhone: raw,
    normalizedPhone: normalized,
    valid: true,
    reason: null,
  };
};

const getGoogleReviewConfig = async (db = pool) => {
  const fallback = {
    enabled: true,
    googleReviewLink: (process.env.GOOGLE_REVIEW_LINK || DEFAULT_GOOGLE_REVIEW_LINK).trim() || DEFAULT_GOOGLE_REVIEW_LINK,
    companyName: 'Nexus FMS',
  };

  try {
    const [rows] = await db.query('SELECT settings_json FROM system_settings ORDER BY id DESC LIMIT 1');
    if (rows.length > 0 && rows[0].settings_json) {
      const parsed = typeof rows[0].settings_json === 'string'
        ? JSON.parse(rows[0].settings_json)
        : rows[0].settings_json;
      return {
        enabled: parsed.invoiceRemindersEnabled !== false,
        googleReviewLink:
          (parsed.googleReviewLink || process.env.GOOGLE_REVIEW_LINK || DEFAULT_GOOGLE_REVIEW_LINK).trim() ||
          DEFAULT_GOOGLE_REVIEW_LINK,
        companyName: parsed.companyName || 'Nexus FMS',
      };
    }
  } catch (err) {
    console.warn('[GoogleReviewTracking] Could not read system_settings:', err.message);
  }

  return fallback;
};

const buildReviewSmsBody = ({ smsNumber, recipientName, jobRef, jobTitle, companyName, googleReviewLink }) => {
  const reviewUrl = (googleReviewLink || DEFAULT_GOOGLE_REVIEW_LINK).trim();
  const safeName = recipientName || 'Customer';
  const safeTitle = jobTitle || 'Maintenance';
  const safeCompany = companyName || 'Nexus FMS';

  if (smsNumber === 1) {
    return `Hi ${safeName}, thank you for choosing ${safeCompany} for your maintenance work on ${jobRef} (${safeTitle}). If you have a moment, we would really appreciate your Google review here: ${reviewUrl}`;
  }

  return `Hi ${safeName}, just a quick reminder from ${safeCompany} — if you haven't already left a review for your completed maintenance work (${jobRef}), we would truly value your feedback here: ${reviewUrl}`;
};

const insertReviewEvent = async (
  db,
  { workOrderId, residentId = null, eventType, actorUserId = null, actorRole = 'SYSTEM_SCHEDULER', notes = null }
) => {
  await db.query(
    `INSERT INTO work_order_review_events
      (work_order_id, resident_id, event_type, actor_user_id, actor_role, notes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [workOrderId, residentId || null, eventType, actorUserId || null, actorRole || 'SYSTEM_SCHEDULER', notes ? String(notes).slice(0, 500) : null]
  );
};

/**
 * Releases an in-flight lease if an unexpected failure happened before finalizing.
 * Preserves existing tenant claims on rows that already delivered at least 1 SMS or legacy verified delivery.
 */
const releaseInFlightLease = async ({ trackingId, workOrderId, residentId, smsSlot, errorMsg, actorUserId, actorRole, now }) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const nowStr = formatMysqlUtc(now);
    const safeErr = String(errorMsg || 'SMS dispatch failed').slice(0, 250);

    await conn.query(
      `UPDATE work_order_review_tracking
       SET claim_state = CASE
             WHEN sms_sent_count > 0 OR legacy_verified_delivery_id IS NOT NULL THEN 'CLAIMED'
             ELSE 'NONE'
           END,
           last_attempt_at = ?,
           last_attempt_error = ?
       WHERE id = ?`,
      [nowStr, safeErr, trackingId]
    );

    await insertReviewEvent(conn, {
      workOrderId,
      residentId,
      eventType: 'SMS_DELIVERY_FAILED',
      actorUserId,
      actorRole: actorRole || 'SYSTEM_SCHEDULER',
      notes: `Review SMS #${smsSlot} failed (slot preserved): ${safeErr}`,
    });

    await conn.commit();
  } catch (relErr) {
    await conn.rollback().catch(() => {});
    console.error(`[GoogleReviewTracking] Failed releasing lease for job #${workOrderId}:`, relErr.message);
  } finally {
    conn.release();
  }
};

/**
 * Atomically claims & sends Google Review SMS (#1 initial or #2 after >= 72h) for one work order.
 */
const dispatchGoogleReviewSmsForWorkOrder = async (
  workOrderId,
  {
    cfg = null,
    now = new Date(),
    actorUserId = null,
    actorRole = 'SYSTEM_SCHEDULER',
    triggerSource = 'SCHEDULER',
    retryDelayMs = 1000,
  } = {}
) => {
  const effectiveNow = now instanceof Date ? now : new Date(now);
  const effectiveCfg = cfg || (await getGoogleReviewConfig(pool));

  if (!effectiveCfg.enabled) {
    return { sent: false, skipped: true, reason: 'AUTOMATION_DISABLED' };
  }

  let lease = null;
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const [woRows] = await conn.query(
      `SELECT w.id, w.job_number, w.title, w.property_address, w.quote_amount, w.pipeline_stage,
              w.resident_id, w.resident_name AS fallback_resident_name, w.contact_phone AS fallback_resident_phone,
              w.manager_name, w.manager_email, w.original_sender_email,
              r.full_name AS resident_name, r.phone AS resident_phone
       FROM work_orders w
       LEFT JOIN residents r ON w.resident_id = r.id
       WHERE w.id = ?
       FOR UPDATE`,
      [workOrderId]
    );

    if (woRows.length === 0) {
      await conn.rollback();
      return { sent: false, skipped: true, reason: 'WORK_ORDER_NOT_FOUND' };
    }

    const job = woRows[0];
    if (!['Invoiced', 'Invoice'].includes(job.pipeline_stage)) {
      await conn.rollback();
      return { sent: false, skipped: true, reason: 'NOT_INVOICED' };
    }

    const phoneInfo = resolveValidatedPrimaryPhone(job.resident_phone, job.fallback_resident_phone);
    const residentId = job.resident_id || null;

    // Ensure tracking row exists idempotently
    await conn.query(
      `INSERT IGNORE INTO work_order_review_tracking
        (work_order_id, resident_id, normalized_phone, review_status, claim_state)
       VALUES (?, ?, ?, 'PENDING', 'NONE')`,
      [workOrderId, residentId, phoneInfo.normalizedPhone]
    );

    const [trkRows] = await conn.query(
      `SELECT * FROM work_order_review_tracking WHERE work_order_id = ? FOR UPDATE`,
      [workOrderId]
    );
    const tracking = trkRows[0];

    // Keep resident/normalized_phone fresh when still unclaimed & pending
    if (
      tracking.review_status === 'PENDING' &&
      tracking.claim_state === 'NONE' &&
      (tracking.resident_id !== residentId || tracking.normalized_phone !== phoneInfo.normalizedPhone)
    ) {
      await conn.query(
        `UPDATE work_order_review_tracking SET resident_id = ?, normalized_phone = ? WHERE id = ?`,
        [residentId, phoneInfo.normalizedPhone, tracking.id]
      );
      tracking.resident_id = residentId;
      tracking.normalized_phone = phoneInfo.normalizedPhone;
    }

    // 1. Respect terminal & Admin stop statuses immediately
    if (TERMINAL_OR_BLOCKED_STATUSES.includes(tracking.review_status)) {
      await conn.rollback();
      return { sent: false, skipped: true, reason: `STATUS_${tracking.review_status}` };
    }

    // 2. Enforce strict cap = 2 SMS
    if (Number(tracking.sms_sent_count || 0) >= MAX_GOOGLE_REVIEW_SMS) {
      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = 'COMPLETED_MAX_SMS', next_eligible_at = NULL
         WHERE id = ?`,
        [tracking.id]
      );
      await conn.commit();
      return { sent: false, skipped: true, reason: 'MAX_SMS_REACHED' };
    }

    // 3. Enforce strict lifetime per-tenant claim & Admin stop status propagation check
    const [tenantLocks] = await conn.query(
      `SELECT id, work_order_id, review_status, claim_state
       FROM work_order_review_tracking
       WHERE work_order_id != ?
         AND (
           (? IS NOT NULL AND resident_id = ? AND (claim_state = 'CLAIMED' OR review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS', 'COMPLETED_MAX_SMS')))
           OR
           (? IS NOT NULL AND normalized_phone = ? AND (claim_state = 'CLAIMED' OR review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS', 'COMPLETED_MAX_SMS')))
         )
       LIMIT 1
       FOR UPDATE`,
      [workOrderId, residentId, residentId, phoneInfo.normalizedPhone, phoneInfo.normalizedPhone]
    );

    if (tenantLocks.length > 0 && tracking.claim_state !== 'CLAIMED') {
      const blockingRow = tenantLocks[0];
      const mappedStatus = ADMIN_STOP_STATUSES.includes(blockingRow.review_status)
        ? blockingRow.review_status
        : 'SKIPPED_DUPLICATE_TENANT';

      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = ?, claim_state = 'NONE', next_eligible_at = NULL,
             admin_notes = ?
         WHERE id = ?`,
        [
          mappedStatus,
          `Blocked by lifetime tenant record on work_order #${blockingRow.work_order_id} (${blockingRow.review_status}).`,
          tracking.id,
        ]
      );

      await insertReviewEvent(conn, {
        workOrderId,
        residentId,
        eventType: 'SMS_SKIPPED_DUPLICATE_TENANT',
        actorUserId,
        actorRole,
        notes: `Skipped due to existing tenant claim/status (${blockingRow.review_status}) on work_order #${blockingRow.work_order_id}.`,
      });

      await conn.commit();
      return {
        sent: false,
        skipped: true,
        reason: mappedStatus === 'SKIPPED_DUPLICATE_TENANT' ? 'DUPLICATE_TENANT' : `TENANT_${mappedStatus}`,
      };
    }

    // Also re-check if tenant was stopped elsewhere even when current row holds CLAIMED
    if (tenantLocks.length > 0 && ADMIN_STOP_STATUSES.includes(tenantLocks[0].review_status)) {
      const stopStatus = tenantLocks[0].review_status;
      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = ?, next_eligible_at = NULL
         WHERE id = ?`,
        [stopStatus, tracking.id]
      );
      await conn.commit();
      return { sent: false, skipped: true, reason: `TENANT_${stopStatus}` };
    }

    // 4. Primary phone validation (invalid or UK landline never consumes an SMS slot or tenant claim)
    if (!phoneInfo.valid) {
      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = 'NEEDS_MANUAL_REVIEW',
             claim_state = CASE WHEN sms_sent_count > 0 OR legacy_verified_delivery_id IS NOT NULL THEN 'CLAIMED' ELSE 'NONE' END,
             next_eligible_at = NULL,
             last_attempt_at = ?,
             last_attempt_error = ?,
             admin_notes = ?
         WHERE id = ?`,
        [
          formatMysqlUtc(effectiveNow),
          phoneInfo.reason.slice(0, 250),
          `${phoneInfo.reason}; skipped safely without consuming SMS slot.`,
          tracking.id,
        ]
      );

      await insertReviewEvent(conn, {
        workOrderId,
        residentId,
        eventType: 'SMS_SKIPPED_INVALID_PHONE',
        actorUserId,
        actorRole,
        notes: phoneInfo.reason,
      });

      await conn.commit();
      return { sent: false, skipped: true, reason: 'INVALID_OR_LANDLINE_PHONE', detail: phoneInfo.reason };
    }

    // 5. Timing check for Reminder (#2)
    const sentSoFar = Number(tracking.sms_sent_count || 0);
    const smsSlot = sentSoFar + 1; // 1 or 2

    if (smsSlot === 2) {
      const nextEligible =
        parseUtcDate(tracking.next_eligible_at) ||
        (parseUtcDate(tracking.initial_sent_at)
          ? addHours(parseUtcDate(tracking.initial_sent_at), REVIEW_REMINDER_INTERVAL_HOURS)
          : null);

      if (!nextEligible) {
        await conn.query(
          `UPDATE work_order_review_tracking
           SET review_status = 'NEEDS_MANUAL_REVIEW',
               last_attempt_error = 'Missing initial_sent_at/next_eligible_at for 72h check'
           WHERE id = ?`,
          [tracking.id]
        );
        await conn.commit();
        return { sent: false, skipped: true, reason: 'MISSING_REMINDER_ANCHOR' };
      }

      if (effectiveNow.getTime() < nextEligible.getTime()) {
        await conn.rollback();
        return {
          sent: false,
          skipped: true,
          reason: 'BEFORE_72H_WINDOW',
          nextEligibleAt: nextEligible.toISOString(),
        };
      }
    }

    // 6. Prevent concurrent duplicate in-flight dispatch & reconcile expired IN_FLIGHT leases
    if (isInFlightMarker(tracking.last_attempt_error) && tracking.last_attempt_at) {
      const leaseStartDate = parseUtcDate(tracking.last_attempt_at);
      const leaseStartMs = leaseStartDate ? leaseStartDate.getTime() : 0;
      const attemptAgeMs = effectiveNow.getTime() - leaseStartMs;

      if (attemptAgeMs >= 0 && attemptAgeMs < IN_FLIGHT_LEASE_MS) {
        await conn.rollback();
        return { sent: false, skipped: true, reason: 'CONCURRENT_IN_FLIGHT' };
      }

      // Lease is expired (process crash or Phase 3 DB failure after provider call).
      // Reconcile notification_delivery BEFORE ever considering a resend.
      const leaseMeta = parseInFlightMarker(tracking.last_attempt_error, tracking.sms_sent_count);
      const expectedSlot = leaseMeta.slot;
      const expectedActionType = leaseMeta.actionType;
      const windowStartStr = formatMysqlUtc(new Date(leaseStartMs - 5000));
      const windowEndStr = formatMysqlUtc(new Date(leaseStartMs + IN_FLIGHT_LEASE_MS + 60000));

      const [deliveryCandidates] = await conn.query(
        `SELECT nd.id, nd.notification_id, nd.channel, nd.recipient, nd.status,
                nd.provider, nd.provider_message_id, nd.sent_at, nd.last_attempt_at, nd.created_at,
                n.notification_type
         FROM notification_delivery nd
         LEFT JOIN notifications n ON nd.notification_id = n.id
         WHERE nd.work_order_id = ?
           AND nd.channel = 'SMS'
           AND COALESCE(nd.sent_at, nd.last_attempt_at, nd.created_at) >= ?
           AND COALESCE(nd.sent_at, nd.last_attempt_at, nd.created_at) <= ?
         ORDER BY nd.id DESC`,
        [workOrderId, windowStartStr, windowEndStr]
      );

      const initialSentMs = parseUtcDate(tracking.initial_sent_at)?.getTime() || null;
      const confirmedDelivery = deliveryCandidates.find((d) => {
        if (tracking.legacy_verified_delivery_id != null && Number(d.id) === Number(tracking.legacy_verified_delivery_id)) {
          return false;
        }
        if (d.status !== 'SENT' || d.provider !== 'TWILIO') return false;
        if (!d.provider_message_id || !String(d.provider_message_id).trim()) return false;
        if (!d.recipient || normalizePhoneNumber(d.recipient) !== phoneInfo.normalizedPhone) return false;
        if (d.notification_type && d.notification_type !== expectedActionType) return false;
        const dTimeMs = parseUtcDate(d.sent_at || d.created_at)?.getTime();
        if (!dTimeMs || dTimeMs < leaseStartMs - 5000 || dTimeMs > leaseStartMs + IN_FLIGHT_LEASE_MS + 60000) {
          return false;
        }
        if (expectedSlot === 2 && initialSentMs && dTimeMs <= initialSentMs) {
          return false;
        }
        return true;
      });

      if (confirmedDelivery) {
        const verifiedSentDate = parseUtcDate(confirmedDelivery.sent_at || confirmedDelivery.created_at) || leaseStartDate || effectiveNow;
        const verifiedSentStr = formatMysqlUtc(verifiedSentDate);
        const nowCheckStr = formatMysqlUtc(effectiveNow);

        if (expectedSlot === 1 && Number(tracking.sms_sent_count || 0) === 0) {
          const nextEligibleStr = formatMysqlUtc(addHours(verifiedSentDate, REVIEW_REMINDER_INTERVAL_HOURS));
          await conn.query(
            `UPDATE work_order_review_tracking
             SET sms_sent_count = 1,
                 initial_sent_at = ?,
                 next_eligible_at = CASE
                   WHEN review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS') THEN NULL
                   ELSE ?
                 END,
                 last_attempt_at = ?,
                 last_attempt_error = NULL,
                 sms_category = 'DEDICATED_GOOGLE_REVIEW',
                 reconciliation_status = 'VERIFIED_DELIVERED',
                 claim_state = 'CLAIMED',
                 admin_notes = ?
             WHERE id = ? AND sms_sent_count = 0`,
            [
              verifiedSentStr,
              nextEligibleStr,
              nowCheckStr,
              `Recovered confirmed Twilio delivery #${confirmedDelivery.id} (${confirmedDelivery.provider_message_id}) from expired IN_FLIGHT lease.`,
              tracking.id,
            ]
          );
          await insertReviewEvent(conn, {
            workOrderId,
            residentId,
            eventType: 'INITIAL_SMS_SENT',
            actorUserId,
            actorRole,
            notes: `Recovered Google Review SMS #1/${MAX_GOOGLE_REVIEW_SMS} via TWILIO (${confirmedDelivery.provider_message_id}) after Phase 3 interruption.`,
          });
        } else if (expectedSlot === 2 && Number(tracking.sms_sent_count || 0) === 1) {
          await conn.query(
            `UPDATE work_order_review_tracking
             SET sms_sent_count = 2,
                 reminder_sent_at = ?,
                 next_eligible_at = NULL,
                 review_status = CASE
                   WHEN review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS') THEN review_status
                   ELSE 'COMPLETED_MAX_SMS'
                 END,
                 last_attempt_at = ?,
                 last_attempt_error = NULL,
                 sms_category = CASE
                   WHEN sms_category = 'NONE' THEN 'DEDICATED_GOOGLE_REVIEW'
                   ELSE sms_category
                 END,
                 reconciliation_status = 'VERIFIED_DELIVERED',
                 claim_state = 'CLAIMED',
                 admin_notes = ?
             WHERE id = ? AND sms_sent_count = 1`,
            [
              verifiedSentStr,
              nowCheckStr,
              `Recovered confirmed Twilio reminder #${confirmedDelivery.id} (${confirmedDelivery.provider_message_id}) from expired IN_FLIGHT lease.`,
              tracking.id,
            ]
          );
          await insertReviewEvent(conn, {
            workOrderId,
            residentId,
            eventType: 'REMINDER_SMS_SENT',
            actorUserId,
            actorRole,
            notes: `Recovered Google Review SMS #2/${MAX_GOOGLE_REVIEW_SMS} via TWILIO (${confirmedDelivery.provider_message_id}) after Phase 3 interruption.`,
          });
        }

        await conn.commit();
        return {
          sent: false,
          recovered: true,
          skipped: true,
          reason: 'RECOVERED_CONFIRMED_DELIVERY',
          smsNumber: expectedSlot,
          messageId: confirmedDelivery.provider_message_id,
        };
      }

      // Uncertain delivery outcome (e.g. PENDING/missing SID/non-Twilio/no confirmed delivery):
      // Do NOT automatically resend; mark NEEDS_MANUAL_REVIEW while preserving lifetime tenant claim.
      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = 'NEEDS_MANUAL_REVIEW',
             reconciliation_status = 'NEEDS_MANUAL_REVIEW',
             claim_state = 'CLAIMED',
             next_eligible_at = NULL,
             last_attempt_at = ?,
             last_attempt_error = ?,
             admin_notes = ?
         WHERE id = ?`,
        [
          formatMysqlUtc(effectiveNow),
          'Uncertain expired IN_FLIGHT lease (no confirmed Twilio SENT record); manual review required.',
          `Preserved lifetime tenant claim after uncertain IN_FLIGHT SMS #${expectedSlot} attempt; auto-resend blocked to prevent duplicates.`,
          tracking.id,
        ]
      );
      await insertReviewEvent(conn, {
        workOrderId,
        residentId,
        eventType: 'SMS_DELIVERY_FAILED',
        actorUserId,
        actorRole,
        notes: `Expired IN_FLIGHT SMS #${expectedSlot} had uncertain delivery outcome; marked NEEDS_MANUAL_REVIEW (tenant claim preserved, no auto-resend).`,
      });

      await conn.commit();
      return {
        sent: false,
        uncertain: true,
        skipped: true,
        reason: 'UNCERTAIN_DELIVERY_NEEDS_MANUAL_REVIEW',
        smsSlotAttempted: expectedSlot,
      };
    }

    // 7. Claim tenant + acquire IN_FLIGHT lease BEFORE calling Twilio (commit before network I/O)
    const nowStr = formatMysqlUtc(effectiveNow);
    const expectedActionType = smsSlot === 1 ? 'GOOGLE_REVIEW_INVITATION' : 'GOOGLE_REVIEW_REMINDER';
    const inFlightMarker = buildInFlightMarker(smsSlot, expectedActionType);
    try {
      await conn.query(
        `UPDATE work_order_review_tracking
         SET resident_id = ?,
             normalized_phone = ?,
             claim_state = 'CLAIMED',
             last_attempt_at = ?,
             last_attempt_error = ?
         WHERE id = ?`,
        [residentId, phoneInfo.normalizedPhone, nowStr, inFlightMarker, tracking.id]
      );
      await conn.commit();
    } catch (claimErr) {
      await conn.rollback().catch(() => {});
      if (claimErr?.code === 'ER_DUP_ENTRY' || claimErr?.errno === 1062) {
        // Concurrent worker just claimed the same resident_id or normalized_phone
        const dupConn = await pool.getConnection();
        try {
          await dupConn.beginTransaction();
          await dupConn.query(
            `UPDATE work_order_review_tracking
             SET review_status = 'SKIPPED_DUPLICATE_TENANT',
                 claim_state = 'NONE',
                 next_eligible_at = NULL,
                 admin_notes = 'Skipped after concurrent tenant claim lock (ER_DUP_ENTRY).'
             WHERE id = ? AND sms_sent_count = 0`,
            [tracking.id]
          );
          await insertReviewEvent(dupConn, {
            workOrderId,
            residentId,
            eventType: 'SMS_SKIPPED_DUPLICATE_TENANT',
            actorUserId,
            actorRole,
            notes: 'Concurrent claim prevented duplicate tenant SMS via UNIQUE claim lock.',
          });
          await dupConn.commit();
        } catch {
          await dupConn.rollback().catch(() => {});
        } finally {
          dupConn.release();
        }
        return { sent: false, skipped: true, reason: 'DUPLICATE_TENANT_RACE' };
      }
      throw claimErr;
    }

    lease = {
      trackingId: tracking.id,
      workOrderId: job.id,
      residentId,
      smsSlot,
      sentSoFar,
      job,
      recipientName: job.resident_name || job.fallback_resident_name || 'Customer',
      normalizedPhone: phoneInfo.normalizedPhone,
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (isMissingTrackingTableError(err)) {
      console.warn(
        `[GoogleReviewTracking] Review tracking tables do not exist yet; skipping job #${workOrderId} safely (no legacy SMS sent).`
      );
      return { sent: false, skipped: true, reason: 'REVIEW_TRACKING_TABLES_MISSING' };
    }
    throw err;
  } finally {
    conn.release();
  }

  // Phase 2: Dispatch SMS outside the short transaction; finalize or release on failure
  const jobRef = lease.job.job_number || `JOB-${lease.workOrderId}`;
  const messageBody = buildReviewSmsBody({
    smsNumber: lease.smsSlot,
    recipientName: lease.recipientName,
    jobRef,
    jobTitle: lease.job.title,
    companyName: effectiveCfg.companyName,
    googleReviewLink: effectiveCfg.googleReviewLink,
  });

  let dispatchResult = null;
  let dispatchErrMsg = null;

  try {
    dispatchResult = await NotificationService.dispatch({
      recipientUserId: null,
      recipientRole: 'TENANT',
      type: lease.smsSlot === 1 ? 'GOOGLE_REVIEW_INVITATION' : 'GOOGLE_REVIEW_REMINDER',
      title: lease.smsSlot === 1 ? `Google Review Invitation: ${jobRef}` : `Google Review Reminder: ${jobRef}`,
      messageTemplate: messageBody,
      structuredData: {
        jobNumber: jobRef,
        reviewSmsNumber: lease.smsSlot,
        maxReviewSms: MAX_GOOGLE_REVIEW_SMS,
        googleReviewLink: effectiveCfg.googleReviewLink,
        triggerSource,
      },
      relatedEntityType: 'work_orders',
      relatedEntityId: lease.workOrderId,
      channels: ['SMS'],
      contactPhone: lease.normalizedPhone,
      contactEmail: null,
      skipWebhook: true,
      retryDelayMs,
    });

    if (!dispatchResult || !dispatchResult.smsDelivered) {
      dispatchErrMsg =
        dispatchResult?.sms?.error ||
        dispatchResult?.sms?.reason ||
        'SMS provider failed or skipped delivery';
    }
  } catch (sendErr) {
    dispatchErrMsg = sendErr.message || 'SMS dispatch threw unexpected error';
  }

  if (dispatchErrMsg) {
    await releaseInFlightLease({
      trackingId: lease.trackingId,
      workOrderId: lease.workOrderId,
      residentId: lease.residentId,
      smsSlot: lease.smsSlot,
      errorMsg: dispatchErrMsg,
      actorUserId,
      actorRole,
      now: effectiveNow,
    });
    return {
      sent: false,
      failed: true,
      reason: 'PROVIDER_FAILED',
      error: dispatchErrMsg,
      smsSlotAttempted: lease.smsSlot,
    };
  }

  // Phase 3: Commit delivered slot cleanly without clobbering any concurrent Admin stop
  const finConn = await pool.getConnection();
  try {
    await finConn.beginTransaction();
    const sentAtStr = formatMysqlUtc(effectiveNow);
    const nextEligibleStr = lease.smsSlot === 1
      ? formatMysqlUtc(addHours(effectiveNow, REVIEW_REMINDER_INTERVAL_HOURS))
      : null;

    if (lease.smsSlot === 1) {
      await finConn.query(
        `UPDATE work_order_review_tracking
         SET sms_sent_count = 1,
             initial_sent_at = ?,
             next_eligible_at = CASE
               WHEN review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS') THEN NULL
               ELSE ?
             END,
             last_attempt_at = ?,
             last_attempt_error = NULL,
             sms_category = 'DEDICATED_GOOGLE_REVIEW',
             reconciliation_status = 'VERIFIED_DELIVERED',
             claim_state = 'CLAIMED'
         WHERE id = ? AND sms_sent_count = 0`,
        [sentAtStr, nextEligibleStr, sentAtStr, lease.trackingId]
      );
    } else {
      await finConn.query(
        `UPDATE work_order_review_tracking
         SET sms_sent_count = 2,
             reminder_sent_at = ?,
             next_eligible_at = NULL,
             review_status = CASE
               WHEN review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS') THEN review_status
               ELSE 'COMPLETED_MAX_SMS'
             END,
             last_attempt_at = ?,
             last_attempt_error = NULL,
             sms_category = CASE
               WHEN sms_category = 'NONE' THEN 'DEDICATED_GOOGLE_REVIEW'
               ELSE sms_category
             END,
             reconciliation_status = 'VERIFIED_DELIVERED'
         WHERE id = ? AND sms_sent_count = 1`,
        [sentAtStr, sentAtStr, lease.trackingId]
      );
    }

    await insertReviewEvent(finConn, {
      workOrderId: lease.workOrderId,
      residentId: lease.residentId,
      eventType: lease.smsSlot === 1 ? 'INITIAL_SMS_SENT' : 'REMINDER_SMS_SENT',
      actorUserId,
      actorRole: actorRole || 'SYSTEM_SCHEDULER',
      notes: `Google Review SMS #${lease.smsSlot}/${MAX_GOOGLE_REVIEW_SMS} delivered via ${dispatchResult.sms?.provider || 'SMS'} (${dispatchResult.sms?.messageId || 'no-sid'}) [trigger=${triggerSource}].`,
    });

    await finConn.commit();
  } catch (finErr) {
    await finConn.rollback().catch(() => {});
    console.error(`[GoogleReviewTracking] Post-send DB finalization failed for job #${lease.workOrderId}:`, finErr.message);
    throw finErr;
  } finally {
    finConn.release();
  }

  // Non-SMS N8N audit hook: strictly force skipSms=true & sendSms=false so N8N can NEVER resend SMS
  await dispatchN8NWebhook('INVOICE_REMINDER', {
    workOrderId: lease.workOrderId,
    jobNumber: jobRef,
    title: lease.job.title,
    propertyAddress: lease.job.property_address,
    quoteAmount: lease.job.quote_amount,
    residentName: lease.recipientName,
    residentPhone: lease.normalizedPhone,
    residentEmail: null,
    managerName: lease.job.manager_name,
    managerEmail: lease.job.manager_email || lease.job.original_sender_email || null,
    reminderNumber: lease.smsSlot,
    maxReminders: MAX_GOOGLE_REVIEW_SMS,
    googleReviewLink: effectiveCfg.googleReviewLink,
    message: messageBody,
    skipSms: true,
    sendSms: false,
  }).catch((err) => {
    console.warn(`[GoogleReviewTracking] Non-blocking webhook notice failed for ${jobRef}:`, err.message);
  });

  return {
    sent: true,
    smsNumber: lease.smsSlot,
    workOrderId: lease.workOrderId,
    normalizedPhone: lease.normalizedPhone,
    provider: dispatchResult.sms?.provider || null,
    messageId: dispatchResult.sms?.messageId || null,
  };
};

/**
 * Trigger entry point when a Work Order transitions to Invoiced.
 */
const handleWorkOrderInvoiced = async (
  workOrderId,
  { actorUserId = null, actorRole = 'OFFICE_ADMIN', triggerSource = 'STAGE_TRANSITION', now = new Date(), retryDelayMs = 1000 } = {}
) => {
  return dispatchGoogleReviewSmsForWorkOrder(workOrderId, {
    actorUserId,
    actorRole,
    triggerSource,
    now,
    retryDelayMs,
  });
};

/**
 * Runs periodic due review checks:
 *  - Processes any Invoiced jobs missing tracking rows (initial SMS #1 subject to tenant deduplication)
 *  - Sends reminder #2 strictly when sms_sent_count = 1 and >= 72h elapsed
 *  - Never touches LEGACY_FROZEN, REVIEW_SUBMITTED, STOP_REMINDERS, NEEDS_MANUAL_REVIEW, COMPLETED_MAX_SMS, or SKIPPED_DUPLICATE_TENANT
 */
const runDueReviewAutomations = async ({ now = new Date(), retryDelayMs = 1000 } = {}) => {
  const effectiveNow = now instanceof Date ? now : new Date(now);
  const cfg = await getGoogleReviewConfig(pool);
  if (!cfg.enabled) {
    return { enabled: false, checked: 0, sent: 0, skipped: 0, failed: 0 };
  }

  const nowStr = formatMysqlUtc(effectiveNow);
  const cutoffStr = formatMysqlUtc(addHours(effectiveNow, -REVIEW_REMINDER_INTERVAL_HOURS));

  let candidateRows;
  try {
    const [rows] = await pool.query(
      `SELECT w.id
       FROM work_orders w
       LEFT JOIN work_order_review_tracking t ON t.work_order_id = w.id
       WHERE w.pipeline_stage IN ('Invoiced', 'Invoice')
         AND (
           t.id IS NULL
           OR (
             t.review_status = 'PENDING'
             AND t.sms_sent_count < ?
             AND (
               t.sms_sent_count = 0
               OR (t.next_eligible_at IS NOT NULL AND t.next_eligible_at <= ?)
               OR (t.next_eligible_at IS NULL AND t.initial_sent_at IS NOT NULL AND t.initial_sent_at <= ?)
             )
           )
         )
       ORDER BY w.id ASC`,
      [MAX_GOOGLE_REVIEW_SMS, nowStr, cutoffStr]
    );
    candidateRows = rows;
  } catch (err) {
    if (isMissingTrackingTableError(err)) {
      console.warn('[GoogleReviewTracking] Tracking tables not yet migrated; skipping scheduled pass safely.');
      return { enabled: true, checked: 0, sent: 0, skipped: 0, failed: 0, reason: 'REVIEW_TRACKING_TABLES_MISSING' };
    }
    throw err;
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of candidateRows) {
    try {
      const res = await dispatchGoogleReviewSmsForWorkOrder(row.id, {
        cfg,
        now: effectiveNow,
        actorRole: 'SYSTEM_SCHEDULER',
        triggerSource: 'HOURLY_SCHEDULER',
        retryDelayMs,
      });
      if (res.sent) sent++;
      else if (res.failed) failed++;
      else skipped++;
    } catch (innerErr) {
      failed++;
      console.error(`[GoogleReviewTracking] Error processing job #${row.id}:`, innerErr.message);
    }
  }

  return {
    enabled: true,
    checked: candidateRows.length,
    sent,
    skipped,
    failed,
  };
};

/**
 * Admin Action: Set REVIEW_SUBMITTED, STOP_REMINDERS, or re-enable PENDING.
 * Immediately stops all future SMS for this work order AND propagates Admin stop status
 * across any open PENDING rows for the same resident_id or normalized_phone.
 */
const updateAdminReviewStatus = async (
  workOrderId,
  { reviewStatus, actorUserId = null, actorRole = 'OFFICE_ADMIN', notes = null, now = new Date() }
) => {
  const allowed = ['REVIEW_SUBMITTED', 'STOP_REMINDERS', 'PENDING'];
  if (!allowed.includes(reviewStatus)) {
    const err = new Error(`Invalid review_status '${reviewStatus}'. Allowed: ${allowed.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }

  const effectiveNow = now instanceof Date ? now : new Date(now);
  const nowStr = formatMysqlUtc(effectiveNow);
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const [woRows] = await conn.query(
      `SELECT w.id, w.resident_id, w.contact_phone, w.pipeline_stage, r.phone AS resident_phone
       FROM work_orders w
       LEFT JOIN residents r ON w.resident_id = r.id
       WHERE w.id = ?
       FOR UPDATE`,
      [workOrderId]
    );
    if (woRows.length === 0) {
      const notFound = new Error(`Work order not found with ID ${workOrderId}`);
      notFound.statusCode = 404;
      throw notFound;
    }

    const job = woRows[0];
    const phoneInfo = resolveValidatedPrimaryPhone(job.resident_phone, job.contact_phone);
    const residentId = job.resident_id || null;

    await conn.query(
      `INSERT IGNORE INTO work_order_review_tracking
        (work_order_id, resident_id, normalized_phone, review_status, claim_state)
       VALUES (?, ?, ?, 'PENDING', 'NONE')`,
      [workOrderId, residentId, phoneInfo.normalizedPhone]
    );

    const [trkRows] = await conn.query(
      `SELECT * FROM work_order_review_tracking WHERE work_order_id = ? FOR UPDATE`,
      [workOrderId]
    );
    const current = trkRows[0];

    if (reviewStatus === 'PENDING') {
      if (NON_REENABLEABLE_STATUSES.includes(current.review_status)) {
        const terminalErr = new Error(
          `Cannot transition review_status from terminal/protected status '${current.review_status}' to 'PENDING'.`
        );
        terminalErr.statusCode = 400;
        throw terminalErr;
      }

      if (Number(current.sms_sent_count || 0) >= MAX_GOOGLE_REVIEW_SMS) {
        const capErr = new Error('Maximum of 2 Google Review SMS already sent for this work order; cannot re-enable.');
        capErr.statusCode = 400;
        throw capErr;
      }

      const [tenantConflictRows] = await conn.query(
        `SELECT id, work_order_id, review_status, claim_state
         FROM work_order_review_tracking
         WHERE work_order_id != ?
           AND (
             (? IS NOT NULL AND resident_id = ? AND (claim_state = 'CLAIMED' OR review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS', 'COMPLETED_MAX_SMS')))
             OR
             (? IS NOT NULL AND normalized_phone = ? AND (claim_state = 'CLAIMED' OR review_status IN ('REVIEW_SUBMITTED', 'STOP_REMINDERS', 'COMPLETED_MAX_SMS')))
           )
         LIMIT 1
         FOR UPDATE`,
        [workOrderId, residentId, residentId, phoneInfo.normalizedPhone, phoneInfo.normalizedPhone]
      );
      if (tenantConflictRows.length > 0) {
        const conflictErr = new Error(
          `Cannot set review_status to PENDING: tenant already has lifetime claim or stop status on work_order #${tenantConflictRows[0].work_order_id} (${tenantConflictRows[0].review_status}).`
        );
        conflictErr.statusCode = 400;
        throw conflictErr;
      }

      const nextEligibleStr =
        Number(current.sms_sent_count || 0) === 1 && current.initial_sent_at
          ? formatMysqlUtc(addHours(parseUtcDate(current.initial_sent_at), REVIEW_REMINDER_INTERVAL_HOURS))
          : null;

      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = 'PENDING',
             next_eligible_at = ?,
             status_updated_by = ?,
             status_updated_at = ?,
             admin_notes = COALESCE(?, admin_notes)
         WHERE id = ?`,
        [nextEligibleStr, actorUserId, nowStr, notes, current.id]
      );

      await insertReviewEvent(conn, {
        workOrderId,
        residentId,
        eventType: 'ADMIN_REENABLED_REMINDERS',
        actorUserId,
        actorRole,
        notes: notes || `Admin reset review_status to PENDING from ${current.review_status}.`,
      });
    } else {
      await conn.query(
        `UPDATE work_order_review_tracking
         SET review_status = ?,
             next_eligible_at = NULL,
             status_updated_by = ?,
             status_updated_at = ?,
             admin_notes = COALESCE(?, admin_notes)
         WHERE id = ?`,
        [reviewStatus, actorUserId, nowStr, notes, current.id]
      );

      // Immediately propagate Admin stop status to any other active PENDING rows for the same tenant
      if (residentId !== null || phoneInfo.normalizedPhone !== null) {
        await conn.query(
          `UPDATE work_order_review_tracking
           SET review_status = ?,
               next_eligible_at = NULL,
               status_updated_by = ?,
               status_updated_at = ?,
               admin_notes = ?
           WHERE work_order_id != ?
             AND review_status = 'PENDING'
             AND (
               (? IS NOT NULL AND resident_id = ?)
               OR (? IS NOT NULL AND normalized_phone = ?)
             )`,
          [
            reviewStatus,
            actorUserId,
            nowStr,
            `Stopped immediately by tenant-level ${reviewStatus} action on work_order #${workOrderId}.`,
            workOrderId,
            residentId,
            residentId,
            phoneInfo.normalizedPhone,
            phoneInfo.normalizedPhone,
          ]
        );
      }

      await insertReviewEvent(conn, {
        workOrderId,
        residentId,
        eventType:
          reviewStatus === 'REVIEW_SUBMITTED'
            ? 'ADMIN_MARKED_REVIEW_SUBMITTED'
            : 'ADMIN_MARKED_STOP_REMINDERS',
        actorUserId,
        actorRole,
        notes: notes || `Admin marked ${reviewStatus} (all future reminders stopped).`,
      });
    }

    const [updatedRows] = await conn.query(
      `SELECT * FROM work_order_review_tracking WHERE id = ?`,
      [current.id]
    );
    await conn.commit();
    return updatedRows[0];
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (isMissingTrackingTableError(err)) {
      const migErr = new Error('Review tracking database tables have not been migrated yet.');
      migErr.statusCode = 503;
      throw migErr;
    }
    throw err;
  } finally {
    conn.release();
  }
};

/**
 * Fetch tracking state and append-only audit events for a single Work Order.
 */
const getWorkOrderReviewTracking = async (workOrderId, db = pool) => {
  try {
    const [trackingRows] = await db.query(
      `SELECT t.*, u.full_name AS status_updated_by_name
       FROM work_order_review_tracking t
       LEFT JOIN users u ON t.status_updated_by = u.id
       WHERE t.work_order_id = ?`,
      [workOrderId]
    );

    const [events] = await db.query(
      `SELECT e.*, u.full_name AS actor_name
       FROM work_order_review_events e
       LEFT JOIN users u ON e.actor_user_id = u.id
       WHERE e.work_order_id = ?
       ORDER BY e.created_at DESC, e.id DESC`,
      [workOrderId]
    );

    return {
      available: true,
      tracking: trackingRows[0] || null,
      events,
    };
  } catch (err) {
    if (isMissingTrackingTableError(err)) {
      return { available: false, tracking: null, events: [] };
    }
    throw err;
  }
};

module.exports = {
  DEFAULT_GOOGLE_REVIEW_LINK,
  REVIEW_REMINDER_INTERVAL_HOURS,
  MAX_GOOGLE_REVIEW_SMS,
  ADMIN_STOP_STATUSES,
  resolveValidatedPrimaryPhone,
  getGoogleReviewConfig,
  buildReviewSmsBody,
  dispatchGoogleReviewSmsForWorkOrder,
  handleWorkOrderInvoiced,
  runDueReviewAutomations,
  updateAdminReviewStatus,
  getWorkOrderReviewTracking,
  formatMysqlUtc,
};
