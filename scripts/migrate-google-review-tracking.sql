-- ============================================================================
-- Nexus FMS — Google Review SMS Automation Tracking & Deduplication Migration
-- PHASE 2A PREPARED ARTIFACT — DO NOT EXECUTE WITHOUT BACKUP & EXPLICIT APPROVAL
--
-- Target Schema Verified:
--   MySQL 9.7.4 | InnoDB | utf8mb4_unicode_ci
--   work_orders.id  = BIGINT (signed)
--   residents.id    = BIGINT (signed)
--   users.id        = BIGINT (signed)
--
-- Guarantees:
--   1. Purely additive (ZERO DROP / TRUNCATE / ALTER on work_orders or delivery tables).
--   2. Preserves existing work_orders.invoice_reminder_count & last_invoice_reminder_at.
--   3. Preserves all notification_delivery & notifications history.
--   4. Enforces strict lifetime per-tenant deduplication via DB-level UNIQUE claim keys
--      on both resident_id AND normalized_phone (MySQL stored generated columns).
--   5. Idempotent backfill following approved Business Rules:
--      - Rule 1: Verified Invoice+Review SMS (#921, #942) counts as Google Review SMS #1
--        (review_status='PENDING', claim_state='CLAIMED', sms_sent_count=1,
--        initial_sent_at=verified_sent_at, next_eligible_at=verified_sent_at + 72h).
--      - Rule 2: Verified legacy count>=2 jobs keep claim_state='CLAIMED' & LEGACY_FROZEN;
--        unverified legacy count>=2 jobs (canonical & sibling) get LEGACY_FROZEN + claim_state='NONE';
--        invalid/landline count=1 jobs get NEEDS_MANUAL_REVIEW + claim_state='NONE'.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Core Review Tracking Table (1 row per Invoiced Work Order)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_order_review_tracking (
  id BIGINT NOT NULL AUTO_INCREMENT,
  work_order_id BIGINT NOT NULL,
  resident_id BIGINT NULL DEFAULT NULL,
  normalized_phone VARCHAR(32) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL,

  -- Lifecycle & Admin-controlled stop status
  review_status ENUM(
    'PENDING',
    'COMPLETED_MAX_SMS',
    'REVIEW_SUBMITTED',
    'STOP_REMINDERS',
    'SKIPPED_DUPLICATE_TENANT',
    'LEGACY_FROZEN',
    'NEEDS_MANUAL_REVIEW'
  ) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'PENDING',

  -- Tenant-level lifetime lock ('CLAIMED' = canonical sequence or Admin block holder;
  -- 'NONE' = duplicate/secondary historical row so multiple rows per tenant can still exist for audit)
  claim_state ENUM('NONE', 'CLAIMED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'NONE',

  -- Stored generated columns allow DB-level UNIQUE enforcement ONLY when claim_state = 'CLAIMED'
  -- (InnoDB allows unlimited NULL values while blocking any duplicate non-NULL claim concurrently)
  active_resident_claim BIGINT GENERATED ALWAYS AS (
    CASE WHEN claim_state = 'CLAIMED' THEN resident_id ELSE NULL END
  ) STORED,
  active_phone_claim VARCHAR(32) COLLATE utf8mb4_unicode_ci GENERATED ALWAYS AS (
    CASE WHEN claim_state = 'CLAIMED' THEN normalized_phone ELSE NULL END
  ) STORED,

  -- Dedicated Google Review SMS tracking (strict max = 2: SMS 1 initial + SMS 2 at >= 72h)
  -- Note: Never fabricated from legacy invoice_reminder_count; stays 0/NULL unless a
  -- verified invitation exists under an approved business rule.
  sms_sent_count INT NOT NULL DEFAULT 0,
  initial_sent_at TIMESTAMP NULL DEFAULT NULL,
  reminder_sent_at TIMESTAMP NULL DEFAULT NULL,
  last_attempt_at TIMESTAMP NULL DEFAULT NULL,
  last_attempt_error VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL,
  next_eligible_at TIMESTAMP NULL DEFAULT NULL,

  -- Legacy Invoice Reminder separation & verified delivery audit fields
  legacy_invoice_reminder_count INT NOT NULL DEFAULT 0,
  legacy_verified_invoice_sms_at TIMESTAMP NULL DEFAULT NULL,
  legacy_verified_delivery_id BIGINT NULL DEFAULT NULL,
  sms_category ENUM('NONE', 'INVOICE_REMINDER_WITH_REVIEW_LINK', 'DEDICATED_GOOGLE_REVIEW', 'UNVERIFIED_LEGACY')
    COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'NONE',

  -- Historical delivery reconciliation audit flag
  reconciliation_status ENUM('NOT_APPLICABLE', 'VERIFIED_DELIVERED', 'NEEDS_MANUAL_REVIEW')
    COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'NOT_APPLICABLE',

  -- Admin action metadata
  status_updated_by BIGINT NULL DEFAULT NULL,
  status_updated_at TIMESTAMP NULL DEFAULT NULL,
  admin_notes VARCHAR(500) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL,

  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uk_wort_work_order (work_order_id),
  UNIQUE KEY uk_wort_resident_claim (active_resident_claim),
  UNIQUE KEY uk_wort_phone_claim (active_phone_claim),
  INDEX idx_wort_resident_status (resident_id, review_status, initial_sent_at),
  INDEX idx_wort_phone_status (normalized_phone, review_status, initial_sent_at),
  INDEX idx_wort_eligible (review_status, sms_sent_count, next_eligible_at),
  INDEX idx_wort_reconciliation (reconciliation_status),

  CONSTRAINT fk_wort_work_order
    FOREIGN KEY (work_order_id) REFERENCES work_orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_wort_resident
    FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE SET NULL,
  CONSTRAINT fk_wort_updated_by
    FOREIGN KEY (status_updated_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. Append-Only Audit Log of Admin Review Actions & SMS Dispatch Outcomes
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_order_review_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  work_order_id BIGINT NOT NULL,
  resident_id BIGINT NULL DEFAULT NULL,
  event_type ENUM(
    'LEGACY_SEEDED',
    'INITIAL_SMS_SENT',
    'REMINDER_SMS_SENT',
    'SMS_SKIPPED_INVALID_PHONE',
    'SMS_SKIPPED_DUPLICATE_TENANT',
    'SMS_DELIVERY_FAILED',
    'ADMIN_MARKED_REVIEW_SUBMITTED',
    'ADMIN_MARKED_STOP_REMINDERS',
    'ADMIN_REENABLED_REMINDERS'
  ) COLLATE utf8mb4_unicode_ci NOT NULL,
  actor_user_id BIGINT NULL DEFAULT NULL,
  actor_role VARCHAR(50) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL,
  notes VARCHAR(500) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  INDEX idx_wore_work_order (work_order_id, created_at),
  INDEX idx_wore_resident (resident_id, created_at),
  INDEX idx_wore_event_type (event_type, created_at),

  CONSTRAINT fk_wore_work_order
    FOREIGN KEY (work_order_id) REFERENCES work_orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_wore_actor
    FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. Idempotent Legacy Backfill for Existing Invoiced Work Orders
--    - Preserves all work_orders.invoice_reminder_count & last_invoice_reminder_at
--    - NEVER fabricates initial_sent_at or reminder_sent_at from legacy counters
--    - Rule 1 (count=1 + verified TWILIO/N8N_SMS_GATEWAY delivery):
--      Treats confirmed INVOICE_REMINDER_WITH_REVIEW_LINK SMS as Review SMS #1
--      (sms_sent_count=1, initial_sent_at=verified_sent_at, next_eligible_at=+72h,
--      claim_state='CLAIMED' on canonical row, review_status='PENDING')
--    - Rule 2 (historical legacy records):
--      * Verified legacy count>=2: LEGACY_FROZEN, claim_state='CLAIMED' (preserves tenant claim)
--      * Unverified legacy count>=2 (canonical & secondary sibling): LEGACY_FROZEN, claim_state='NONE'
--      * Invalid/landline or unverified count=1: NEEDS_MANUAL_REVIEW, claim_state='NONE'
--      * Count=0: PENDING, claim_state='NONE' (or SKIPPED_DUPLICATE_TENANT if tenant has verified claim)
-- ----------------------------------------------------------------------------
INSERT IGNORE INTO work_order_review_tracking (
  work_order_id,
  resident_id,
  normalized_phone,
  review_status,
  claim_state,
  sms_sent_count,
  initial_sent_at,
  reminder_sent_at,
  next_eligible_at,
  legacy_invoice_reminder_count,
  legacy_verified_invoice_sms_at,
  legacy_verified_delivery_id,
  sms_category,
  reconciliation_status,
  admin_notes
)
SELECT
  ranked.work_order_id,
  ranked.resident_id,
  ranked.norm_mobile,
  CASE
    WHEN ranked.legacy_count >= 2 THEN 'LEGACY_FROZEN'
    WHEN ranked.legacy_count = 1 AND ranked.verified_delivery_id IS NULL THEN 'NEEDS_MANUAL_REVIEW'
    WHEN (ranked.has_res_verified_claim = 1 OR ranked.has_phone_verified_claim = 1)
      AND ranked.is_canonical_claim = 0
      THEN 'SKIPPED_DUPLICATE_TENANT'
    ELSE 'PENDING'
  END AS review_status,
  CASE
    WHEN ranked.verified_delivery_id IS NOT NULL AND ranked.is_canonical_claim = 1 THEN 'CLAIMED'
    ELSE 'NONE'
  END AS claim_state,
  CASE
    WHEN ranked.legacy_count = 1
      AND ranked.verified_delivery_id IS NOT NULL
      AND ranked.is_canonical_claim = 1
      AND ranked.norm_mobile IS NOT NULL
      THEN 1
    WHEN ranked.legacy_count >= 2
      AND ranked.verified_delivery_id IS NOT NULL
      THEN 1
    ELSE 0
  END AS sms_sent_count,
  CASE
    WHEN ranked.legacy_count = 1
      AND ranked.verified_delivery_id IS NOT NULL
      AND ranked.is_canonical_claim = 1
      AND ranked.norm_mobile IS NOT NULL
      THEN ranked.verified_sent_at
    ELSE NULL
  END AS initial_sent_at,
  NULL AS reminder_sent_at,
  CASE
    WHEN ranked.legacy_count = 1
      AND ranked.norm_mobile IS NOT NULL
      AND ranked.verified_delivery_id IS NOT NULL
      AND ranked.is_canonical_claim = 1
      THEN DATE_ADD(ranked.verified_sent_at, INTERVAL 72 HOUR)
    ELSE NULL
  END AS next_eligible_at,
  ranked.legacy_count AS legacy_invoice_reminder_count,
  ranked.verified_sent_at AS legacy_verified_invoice_sms_at,
  ranked.verified_delivery_id AS legacy_verified_delivery_id,
  CASE
    WHEN ranked.legacy_count = 0 THEN 'NONE'
    WHEN ranked.verified_delivery_id IS NOT NULL THEN 'INVOICE_REMINDER_WITH_REVIEW_LINK'
    ELSE 'UNVERIFIED_LEGACY'
  END AS sms_category,
  CASE
    WHEN ranked.legacy_count = 0 THEN 'NOT_APPLICABLE'
    WHEN ranked.verified_delivery_id IS NOT NULL THEN 'VERIFIED_DELIVERED'
    ELSE 'NEEDS_MANUAL_REVIEW'
  END AS reconciliation_status,
  CASE
    WHEN ranked.legacy_count >= 2 AND ranked.verified_delivery_id IS NULL AND ranked.is_canonical_claim = 0
      THEN 'Legacy count>=2 unverified secondary sibling job frozen (claim_state=NONE; zero unsolicited SMS).'
    WHEN ranked.legacy_count >= 2 AND ranked.verified_delivery_id IS NULL
      THEN 'Legacy count>=2 unverified canonical job frozen safely (claim_state=NONE; future eligible job may claim).'
    WHEN ranked.legacy_count >= 2 AND ranked.is_canonical_claim = 0
      THEN 'Legacy count>=2 frozen safely (secondary verified historical job for tenant; claim_state=NONE).'
    WHEN ranked.legacy_count >= 2
      THEN 'Legacy count>=2 frozen safely; verified invoice+review SMS delivery preserved in legacy_verified_invoice_sms_at (claim_state=CLAIMED).'
    WHEN ranked.legacy_count = 1 AND ranked.verified_delivery_id IS NULL AND ranked.norm_mobile IS NULL
      THEN 'Legacy count=1 on non-SMS-capable number (landline/invalid); NEEDS_MANUAL_REVIEW; claim_state=NONE; no SMS sent.'
    WHEN ranked.legacy_count = 1 AND ranked.verified_delivery_id IS NULL
      THEN 'Legacy count=1 without verified TWILIO delivery; NEEDS_MANUAL_REVIEW; claim_state=NONE.'
    WHEN ranked.legacy_count = 1 AND ranked.is_canonical_claim = 0
      THEN 'Legacy count=1 verified invoice+review SMS skipped as duplicate tenant (lifetime claim held by prior verified job).'
    WHEN ranked.legacy_count = 1 AND ranked.norm_mobile IS NULL
      THEN 'Legacy count=1 with verified delivery on non-mobile primary number; initial_sent_at kept NULL.'
    WHEN ranked.legacy_count = 1
      THEN 'Rule 1 applied: verified Invoice+Review SMS counts as Google Review SMS #1 (1 reminder permitted >=72h).'
    WHEN (ranked.has_res_verified_claim = 1 OR ranked.has_phone_verified_claim = 1) AND ranked.is_canonical_claim = 0
      THEN 'Legacy count=0 skipped due to lifetime verified tenant claim on another work order.'
    ELSE 'Legacy count=0 pending initial invitation subject to tenant deduplication.'
  END AS admin_notes
FROM (
  SELECT
    base.*,
    CASE
      WHEN base.rn_res = 1 AND (base.norm_mobile IS NULL OR base.rn_phone = 1) THEN 1
      ELSE 0
    END AS is_canonical_claim,
    MAX(CASE WHEN base.verified_delivery_id IS NOT NULL THEN 1 ELSE 0 END)
      OVER (PARTITION BY COALESCE(base.resident_id, -base.work_order_id)) AS has_res_verified_claim,
    MAX(CASE WHEN base.norm_mobile IS NOT NULL AND base.verified_delivery_id IS NOT NULL THEN 1 ELSE 0 END)
      OVER (PARTITION BY base.norm_mobile) AS has_phone_verified_claim
  FROM (
    SELECT
      w.id AS work_order_id,
      w.resident_id,
      COALESCE(w.invoice_reminder_count, 0) AS legacy_count,
      w.last_invoice_reminder_at,
      cleaned.norm_mobile,
      matched_nd.verified_delivery_id,
      matched_nd.verified_sent_at,
      ROW_NUMBER() OVER (
        PARTITION BY COALESCE(w.resident_id, -w.id)
        ORDER BY (matched_nd.verified_delivery_id IS NOT NULL) DESC,
                 COALESCE(w.invoice_reminder_count, 0) DESC,
                 COALESCE(w.last_invoice_reminder_at, w.updated_at) DESC,
                 w.id DESC
      ) AS rn_res,
      ROW_NUMBER() OVER (
        PARTITION BY cleaned.norm_mobile
        ORDER BY (matched_nd.verified_delivery_id IS NOT NULL) DESC,
                 COALESCE(w.invoice_reminder_count, 0) DESC,
                 COALESCE(w.last_invoice_reminder_at, w.updated_at) DESC,
                 w.id DESC
      ) AS rn_phone
    FROM work_orders w
    LEFT JOIN residents r ON w.resident_id = r.id
    LEFT JOIN LATERAL (
      SELECT
        nd.id AS verified_delivery_id,
        COALESCE(nd.sent_at, nd.created_at) AS verified_sent_at
      FROM notification_delivery nd
      WHERE nd.work_order_id = w.id
        AND nd.channel = 'SMS'
        AND nd.status = 'SENT'
        AND nd.provider IN ('TWILIO', 'N8N_SMS_GATEWAY')
        AND nd.provider_message_id IS NOT NULL
        AND nd.provider_message_id != ''
        AND w.last_invoice_reminder_at IS NOT NULL
        AND ABS(TIMESTAMPDIFF(SECOND, nd.created_at, w.last_invoice_reminder_at)) <= 10
      ORDER BY ABS(TIMESTAMPDIFF(SECOND, nd.created_at, w.last_invoice_reminder_at)) ASC, nd.id DESC
      LIMIT 1
    ) matched_nd ON TRUE
    CROSS JOIN LATERAL (
      SELECT
        CASE
          WHEN raw_clean = '' THEN NULL
          -- Reject UK landlines (01/02 or +441/+442)
          WHEN raw_clean REGEXP '^([+]44[12]|0[12])[0-9]{8,9}$' THEN NULL
          -- Normalize UK mobile 07xxxxxxxxx -> +447xxxxxxxxx
          WHEN raw_clean REGEXP '^07[0-9]{9}$' THEN CONCAT('+44', SUBSTRING(raw_clean, 2))
          -- Normalize 447xxxxxxxxx -> +447xxxxxxxxx
          WHEN raw_clean REGEXP '^447[0-9]{9}$' THEN CONCAT('+', raw_clean)
          -- Normalize 00... -> +...
          WHEN raw_clean REGEXP '^00[0-9]{8,15}$' THEN CONCAT('+', SUBSTRING(raw_clean, 3))
          -- Valid E.164 international mobile (+...)
          WHEN raw_clean REGEXP '^[+][0-9]{8,15}$' THEN raw_clean
          -- Valid 10-digit Indian mobile [6-9]xxxxxxxxx -> +91...
          WHEN raw_clean REGEXP '^[6-9][0-9]{9}$' THEN CONCAT('+91', raw_clean)
          ELSE NULL
        END AS norm_mobile
      FROM (
        SELECT REGEXP_REPLACE(
          TRIM(COALESCE(NULLIF(TRIM(r.phone), ''), w.contact_phone, '')),
          '[[:space:]()-]',
          ''
        ) AS raw_clean
      ) stripped
    ) cleaned
    WHERE w.pipeline_stage IN ('Invoiced', 'Invoice')
  ) base
) ranked;

-- Seed initial LEGACY_SEEDED audit events idempotently
INSERT INTO work_order_review_events (work_order_id, resident_id, event_type, actor_role, notes)
SELECT
  t.work_order_id,
  t.resident_id,
  'LEGACY_SEEDED',
  'SYSTEM_MIGRATION',
  CONCAT('Backfilled status=', t.review_status, ', sms_sent_count=', t.sms_sent_count, ', reconciliation=', t.reconciliation_status)
FROM work_order_review_tracking t
WHERE NOT EXISTS (
  SELECT 1
  FROM work_order_review_events e
  WHERE e.work_order_id = t.work_order_id
    AND e.event_type = 'LEGACY_SEEDED'
);

-- ============================================================================
-- POST-MIGRATION VERIFICATION QUERIES (READ-ONLY — RUN MANUALLY AFTER APPLYING)
-- ============================================================================
-- 1. Confirm total seeded rows match total Invoiced work_orders:
--    SELECT COUNT(*) AS tracked_rows FROM work_order_review_tracking;
--
-- 2. Confirm breakdown by review_status, claim_state, sms_sent_count, reconciliation_status:
--    SELECT review_status, claim_state, sms_sent_count, reconciliation_status, COUNT(*) AS cnt
--    FROM work_order_review_tracking
--    GROUP BY review_status, claim_state, sms_sent_count, reconciliation_status;
--
-- 3. Confirm zero work_orders counters were modified:
--    SELECT COALESCE(invoice_reminder_count, 0) AS cnt, COUNT(*) AS jobs
--    FROM work_orders WHERE pipeline_stage IN ('Invoiced', 'Invoice')
--    GROUP BY COALESCE(invoice_reminder_count, 0);
--
-- 4. Confirm specific jobs #775, #804 (count=0) and #921, #938, #939, #942, #953, #962 (count=1):
--    SELECT work_order_id, review_status, claim_state, sms_sent_count, legacy_invoice_reminder_count,
--           sms_category, initial_sent_at, legacy_verified_invoice_sms_at, next_eligible_at, reconciliation_status
--    FROM work_order_review_tracking WHERE work_order_id IN (775, 804, 921, 938, 939, 942, 953, 962);
-- ============================================================================

-- ============================================================================
-- ROLLBACK SQL PROPOSAL (ONLY IF COMPLETELY REVERTING THIS FEATURE)
-- Preserves 100% of existing work_orders counters & notification_delivery rows:
--   DROP TABLE IF EXISTS work_order_review_events;
--   DROP TABLE IF EXISTS work_order_review_tracking;
-- ============================================================================
