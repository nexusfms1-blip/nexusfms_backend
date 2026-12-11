-- ============================================================================
-- Nexus FMS — Staff Annual Leave Migration (DO NOT AUTO-RUN ON PRODUCTION)
-- Run manually on Staging first, then Production ONLY after DB backup & approval.
-- ============================================================================

-- 1. Add annual_leave_allowance column to staff_profiles (default 28 UK days/year)
--    (MySQL 8/9 compatible: run only if annual_leave_allowance does not already exist)
ALTER TABLE staff_profiles
  ADD COLUMN annual_leave_allowance DECIMAL(5,1) NOT NULL DEFAULT 28.0
  AFTER shift_end;

-- 2. Create staff_leave_requests table (BIGINT FKs matching staff_profiles.id & users.id)
CREATE TABLE IF NOT EXISTS staff_leave_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  staff_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  leave_year INT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days_requested DECIMAL(5,1) NOT NULL,
  reason TEXT NULL,
  status ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  reviewed_by BIGINT NULL,
  reviewed_at TIMESTAMP NULL DEFAULT NULL,
  review_notes TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_leave_staff_year_status (staff_id, leave_year, status),
  INDEX idx_leave_dates (start_date, end_date),
  INDEX idx_leave_status (status),
  CONSTRAINT fk_leave_staff_profile
    FOREIGN KEY (staff_id) REFERENCES staff_profiles(id) ON DELETE RESTRICT,
  CONSTRAINT fk_leave_user
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_leave_reviewer
    FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================================================
-- ROLLBACK (Run ONLY if reverting this feature completely):
--   DROP TABLE IF EXISTS staff_leave_requests;
--   ALTER TABLE staff_profiles DROP COLUMN IF EXISTS annual_leave_allowance;
-- ============================================================================
