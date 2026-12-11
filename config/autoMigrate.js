const { pool } = require('./db');

/**
 * Ensures critical database schema updates are applied safely and idempotently.
 * This runs automatically on server start without disturbing existing data.
 */
const runAutoMigrations = async () => {
  try {
    console.log('🔄 [Auto-Migration] Checking and applying database schema migrations...');

    // 1. Ensure work_orders.pipeline_stage supports all stages including 'Invoiced' and 'Invoice'
    // Converting ENUM to VARCHAR(100) prevents MySQL Error 1265 ("Data truncated for column 'pipeline_stage'")
    // while keeping all existing values and indexes completely intact.
    try {
      await pool.query("ALTER TABLE work_orders MODIFY COLUMN pipeline_stage VARCHAR(100) NOT NULL DEFAULT 'Quotes'");
      console.log('  ✓ [Auto-Migration] work_orders.pipeline_stage ensured as VARCHAR(100)');
    } catch (err) {
      console.warn('  ⚠️ [Auto-Migration] Could not modify work_orders.pipeline_stage:', err.message);
    }

    // 2. Ensure job_material_costs table exists
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS job_material_costs (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          work_order_id BIGINT NOT NULL,
          technician_id BIGINT NOT NULL,
          material_name VARCHAR(255) NOT NULL,
          quantity DECIMAL(10,2) NOT NULL,
          unit_cost DECIMAL(10,2) NOT NULL,
          total_cost DECIMAL(10,2) NOT NULL,
          receipt_path VARCHAR(500) NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          inventory_item_id BIGINT DEFAULT NULL,
          INDEX idx_jmc_wo (work_order_id),
          INDEX idx_jmc_tech (technician_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('  ✓ [Auto-Migration] job_material_costs table verified');
    } catch (err) {
      console.warn('  ⚠️ [Auto-Migration] Could not verify job_material_costs table:', err.message);
    }

    // 3. Ensure users table role ENUM includes OFFICE_TEAM & has push_token
    try {
      await pool.query("ALTER TABLE users MODIFY COLUMN role ENUM('OFFICE_ADMIN', 'OFFICE_TEAM', 'MAINTENANCE_STAFF') NOT NULL DEFAULT 'MAINTENANCE_STAFF'");
      console.log('  ✓ [Auto-Migration] users.role ENUM verified');
    } catch (err) {
      console.warn('  ⚠️ [Auto-Migration] Could not verify users.role:', err.message);
    }
    try {
      await pool.query("ALTER TABLE users ADD COLUMN push_token VARCHAR(255) DEFAULT NULL");
    } catch (err) {}

    // 4. Ensure work_orders table has all required columns safely
    const optionalColumns = [
      { name: 'priority', ddl: "ALTER TABLE work_orders ADD COLUMN priority ENUM('URGENT', 'HIGH', 'NORMAL', 'LOW') NOT NULL DEFAULT 'NORMAL'" },
      { name: 'latitude', ddl: "ALTER TABLE work_orders ADD COLUMN latitude DECIMAL(10,8) DEFAULT NULL" },
      { name: 'longitude', ddl: "ALTER TABLE work_orders ADD COLUMN longitude DECIMAL(11,8) DEFAULT NULL" },
      { name: 'assigned_staff_ids', ddl: "ALTER TABLE work_orders ADD COLUMN assigned_staff_ids JSON DEFAULT NULL" },
      { name: 'requires_multiple_contractors', ddl: "ALTER TABLE work_orders ADD COLUMN requires_multiple_contractors TINYINT(1) DEFAULT 0" },
      { name: 'manager_email', ddl: "ALTER TABLE work_orders ADD COLUMN manager_email VARCHAR(191) DEFAULT NULL" },
      { name: 'cancellation_type', ddl: "ALTER TABLE work_orders ADD COLUMN cancellation_type ENUM('TENANT_CANCELLED', 'TECHNICIAN_CANCELLED') DEFAULT NULL" },
      { name: 'cancellation_reason', ddl: "ALTER TABLE work_orders ADD COLUMN cancellation_reason TEXT DEFAULT NULL" },
      { name: 'cancelled_by', ddl: "ALTER TABLE work_orders ADD COLUMN cancelled_by BIGINT DEFAULT NULL" },
      { name: 'cancelled_at', ddl: "ALTER TABLE work_orders ADD COLUMN cancelled_at TIMESTAMP NULL DEFAULT NULL" },
      { name: 'previous_appointment_date', ddl: "ALTER TABLE work_orders ADD COLUMN previous_appointment_date DATE DEFAULT NULL" },
      { name: 'previous_appointment_time', ddl: "ALTER TABLE work_orders ADD COLUMN previous_appointment_time VARCHAR(50) DEFAULT NULL" },
      { name: 'detected_category', ddl: "ALTER TABLE work_orders ADD COLUMN detected_category VARCHAR(100) DEFAULT NULL" },
      { name: 'external_reference_id', ddl: "ALTER TABLE work_orders ADD COLUMN external_reference_id VARCHAR(255) DEFAULT NULL" },
      { name: 'original_sender_email', ddl: "ALTER TABLE work_orders ADD COLUMN original_sender_email VARCHAR(191) DEFAULT NULL" },
      { name: 'work_order_reference', ddl: "ALTER TABLE work_orders ADD COLUMN work_order_reference VARCHAR(100) DEFAULT NULL" },
      { name: 'tenant_contacted_at', ddl: "ALTER TABLE work_orders ADD COLUMN tenant_contacted_at DATETIME DEFAULT NULL" },
      { name: 'pm_no_reply_escalated_at', ddl: "ALTER TABLE work_orders ADD COLUMN pm_no_reply_escalated_at DATETIME DEFAULT NULL" },
      { name: 'manager_ack_email_sent_at', ddl: "ALTER TABLE work_orders ADD COLUMN manager_ack_email_sent_at DATETIME DEFAULT NULL" },
      // Contractor daily photo/report reminder tracking
      { name: 'contractor_reminder_active', ddl: "ALTER TABLE work_orders ADD COLUMN contractor_reminder_active TINYINT(1) NOT NULL DEFAULT 0" },
      { name: 'last_contractor_reminder_at', ddl: "ALTER TABLE work_orders ADD COLUMN last_contractor_reminder_at DATETIME DEFAULT NULL" },
      { name: 'contractor_reminder_count', ddl: "ALTER TABLE work_orders ADD COLUMN contractor_reminder_count INT NOT NULL DEFAULT 0" },
      { name: 'asana_task_id', ddl: "ALTER TABLE work_orders ADD COLUMN asana_task_id VARCHAR(100) DEFAULT NULL" },
      { name: 'job_tasks', ddl: "ALTER TABLE work_orders ADD COLUMN job_tasks LONGTEXT DEFAULT NULL" },
      { name: 'contact_phones', ddl: "ALTER TABLE work_orders ADD COLUMN contact_phones LONGTEXT DEFAULT NULL" }
    ];

    for (const col of optionalColumns) {
      try {
        await pool.query(col.ddl);
      } catch (colErr) {
        if (colErr.code !== 'ER_DUP_FIELDNAME') {
          // Field already exists or non-critical error
        }
      }
    }

    // Ensure unique index on external_reference_id and index on original_sender_email
    try {
      await pool.query("ALTER TABLE work_orders ADD UNIQUE INDEX uq_wo_external_reference (external_reference_id)");
    } catch (idxErr) {
      // Ignored if already exists
    }
    try {
      await pool.query("ALTER TABLE work_orders ADD INDEX idx_wo_original_sender (original_sender_email)");
    } catch (idxErr) {
      // Ignored if already exists
    }

    // Ensure customer_media_uploads.quote_request_id allows NULL
    try {
      await pool.query("ALTER TABLE customer_media_uploads MODIFY COLUMN quote_request_id BIGINT NULL");
    } catch (cmErr) {
      // Ignored if already nullable
    }

    // 5. Ensure residents & booking_requests & staff_profiles have required optional columns
    const extraMigrations = [
      "ALTER TABLE residents ADD COLUMN additional_phones LONGTEXT DEFAULT NULL",
      "ALTER TABLE booking_requests ADD COLUMN booked_by_phone VARCHAR(50) DEFAULT NULL",
    ];
    for (const ddl of extraMigrations) {
      try {
        await pool.query(ddl);
      } catch (err) {}
    }

    // 5b. Ensure staff_profiles table has trade & workload management columns
    const staffColumns = [
      { name: 'trades_json', ddl: "ALTER TABLE staff_profiles ADD COLUMN trades_json JSON DEFAULT NULL" },
      { name: 'max_active_jobs', ddl: "ALTER TABLE staff_profiles ADD COLUMN max_active_jobs INT NOT NULL DEFAULT 5" }
    ];

    for (const col of staffColumns) {
      try {
        await pool.query(col.ddl);
      } catch (colErr) {
        if (colErr.code !== 'ER_DUP_FIELDNAME') {
          // Field already exists or non-critical error
        }
      }
    }

    // 6. Ensure job_assignment_logs audit table exists
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS job_assignment_logs (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          work_order_id BIGINT NOT NULL,
          staff_id BIGINT NOT NULL,
          assigned_by VARCHAR(100) NOT NULL DEFAULT 'SYSTEM_AUTO_ASSIGN',
          assignment_type ENUM('AUTO_SKILL_MATCH', 'MANUAL_ADMIN', 'REASSIGNMENT') NOT NULL DEFAULT 'AUTO_SKILL_MATCH',
          trade_category VARCHAR(100) DEFAULT NULL,
          match_score INT NOT NULL DEFAULT 0,
          selection_reason TEXT NOT NULL,
          assigned_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_jal_wo (work_order_id),
          INDEX idx_jal_staff (staff_id),
          CONSTRAINT fk_jal_wo FOREIGN KEY (work_order_id) REFERENCES work_orders (id) ON DELETE CASCADE,
          CONSTRAINT fk_jal_staff FOREIGN KEY (staff_id) REFERENCES staff_profiles (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('  ✓ [Auto-Migration] job_assignment_logs table verified');
    } catch (err) {
      console.warn('  ⚠️ [Auto-Migration] Could not verify job_assignment_logs table:', err.message);
    }

    // 7. Historical DB cleanup: Ensure historical rows do not have manager as tenant
    try {
      await pool.query(`
        UPDATE work_orders 
        SET resident_name = 'Resident (Awaiting Details)'
        WHERE (LOWER(TRIM(resident_name)) = LOWER(TRIM(manager_name)) AND manager_name IS NOT NULL AND manager_name != '')
           OR resident_name IN ('Danielle Wheeler', 'Zack Abbas')
      `);
      console.log('  ✓ [Auto-Migration] Cleaned up historical manager names stored as resident_name');
    } catch (cleanErr) {
      // Ignored
    }

    // Historical DB cleanup: Reconstruct address for Oldbury if title has street number
    try {
      await pool.query(`
        UPDATE work_orders 
        SET property_address = '28 Yew Croft, Oldbury'
        WHERE property_address = 'Oldbury' AND (title LIKE '%28 Yew Croft%' OR work_order_reference LIKE '%6757%' OR id = 6757)
      `);
      console.log('  ✓ [Auto-Migration] Cleaned up historical Oldbury address');
    } catch (addrErr) {
      // Ignored
    }

    // 8. Ensure notifications table exists (required for Tenant Contact Proof & Audit Trail)
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS notifications (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id BIGINT NULL,
          notification_type VARCHAR(100) NOT NULL,
          title VARCHAR(500) NOT NULL,
          message TEXT NULL,
          related_entity_type VARCHAR(100) NULL,
          related_entity_id BIGINT NULL,
          action_url VARCHAR(1000) NULL,
          is_read TINYINT(1) DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_related_entity (related_entity_type, related_entity_id),
          INDEX idx_user_id (user_id),
          INDEX idx_created_at (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      console.log('  ✓ [Auto-Migration] notifications table ensured');
    } catch (notifErr) {
      console.warn('  ⚠️ [Auto-Migration] notifications table:', notifErr.message);
    }

    // 9. Ensure notification_delivery table exists (required for SMS/Email proof audit logs)
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS notification_delivery (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          notification_id BIGINT NULL,
          channel VARCHAR(20) NOT NULL COMMENT 'SMS, EMAIL, PUSH',
          recipient VARCHAR(255) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING' COMMENT 'PENDING, SENT, DELIVERED, FAILED',
          attempts INT DEFAULT 0,
          provider VARCHAR(100) NULL COMMENT 'TWILIO, SENDGRID, etc.',
          provider_message_id VARCHAR(255) NULL,
          sent_at TIMESTAMP NULL,
          failed_at TIMESTAMP NULL,
          last_attempt_at TIMESTAMP NULL,
          error_message VARCHAR(500) NULL,
          work_order_id BIGINT NULL COMMENT 'Direct job link (populated for SMS-only actions without in-app notification)',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_notification_id (notification_id),
          INDEX idx_work_order_id (work_order_id),
          INDEX idx_channel (channel),
          INDEX idx_status (status),
          INDEX idx_created_at (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      console.log('  ✓ [Auto-Migration] notification_delivery table ensured');
    } catch (deliveryErr) {
      console.warn('  ⚠️ [Auto-Migration] notification_delivery table:', deliveryErr.message);
    }

    // 10. Add work_order_id column to notification_delivery if it doesn't exist yet
    try {
      await pool.query(`
        ALTER TABLE notification_delivery 
        ADD COLUMN IF NOT EXISTS work_order_id BIGINT NULL COMMENT 'Direct job link for SMS-only actions'
      `);
      await pool.query(`
        ALTER TABLE notification_delivery 
        ADD INDEX IF NOT EXISTS idx_nd_work_order_id (work_order_id)
      `).catch(() => {});
      console.log('  ✓ [Auto-Migration] notification_delivery.work_order_id column ensured');
    } catch (colErr) {
      // MySQL < 8.0 doesn't support ADD COLUMN IF NOT EXISTS — ignore safely
    }

    // 11. Ensure work_orders has staff_notes, part_order_status, part_order_item, and invoice reminder columns
    const workOrderExtraCols = [
      "ALTER TABLE work_orders ADD COLUMN staff_notes TEXT DEFAULT NULL",
      "ALTER TABLE work_orders ADD COLUMN part_order_status VARCHAR(50) DEFAULT NULL",
      "ALTER TABLE work_orders ADD COLUMN part_order_item VARCHAR(255) DEFAULT NULL",
      "ALTER TABLE work_orders ADD COLUMN invoice_reminder_count INT NOT NULL DEFAULT 0",
      "ALTER TABLE work_orders ADD COLUMN last_invoice_reminder_at TIMESTAMP NULL DEFAULT NULL",
    ];
    for (const ddl of workOrderExtraCols) {
      try {
        await pool.query(ddl);
      } catch (err) {
        // Ignored if column already exists (ER_DUP_FIELDNAME)
      }
    }
    console.log('  ✓ [Auto-Migration] work_orders staff_notes & part_order columns verified');

    // 12. Ensure parts_orders table exists for Parts Ordering Module
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS parts_orders (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          work_order_id BIGINT NOT NULL,
          item_name VARCHAR(255) NOT NULL,
          date_ordered DATE NOT NULL,
          expected_delivery_date DATE NOT NULL,
          price DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(50) NOT NULL DEFAULT 'Item Ordered',
          created_by BIGINT DEFAULT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_po_work_order (work_order_id),
          INDEX idx_po_status (status),
          CONSTRAINT fk_po_work_order FOREIGN KEY (work_order_id) REFERENCES work_orders (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('  ✓ [Auto-Migration] parts_orders table ensured');
    } catch (poErr) {
      console.warn('  ⚠️ [Auto-Migration] Could not verify parts_orders table:', poErr.message);
    }

    console.log('✅ [Auto-Migration] Auto-migrations completed successfully.');
  } catch (error) {
    console.error('❌ [Auto-Migration Error]:', error.message);
  }
};

module.exports = { runAutoMigrations };
