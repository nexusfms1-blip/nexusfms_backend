-- ============================================================================
-- Nexus FMS Safe Migration Plan: Preserve Historical Reports & Photos on Staff Removal
-- STATUS: PREPARED ONLY — DO NOT RUN AUTOMATICALLY AGAINST PRODUCTION
-- ============================================================================
--
-- PRE-MIGRATION BACKUP (Mandatory):
--   mysqldump -h <DB_HOST> -P <DB_PORT> -u <DB_USER> -p <DB_NAME> \
--     users staff_profiles staff_job_completions staff_completion_media \
--     job_material_costs job_assignment_logs > backup_before_staff_fk_migration.sql
--
-- PURPOSE:
--   Currently, `staff_job_completions.staff_id` is NOT NULL with:
--     CONSTRAINT `fk_staff_completions_staff`
--       FOREIGN KEY (`staff_id`) REFERENCES `staff_profiles` (`id`) ON DELETE CASCADE
--   If a `staff_profiles` row is ever hard-deleted, MySQL cascades and destroys
--   every completion report and every linked photo in `staff_completion_media`.
--
--   Application code in `controllers/staff.controller.js` (`deleteStaff`) now
--   soft-deactivates (`users.is_active = 0`) any staff member who has historical
--   records. This optional DB-level migration adds defense-in-depth at the schema
--   layer by changing `ON DELETE CASCADE` to `ON DELETE SET NULL`.
--
-- ============================================================================
-- FORWARD MIGRATION (Run during maintenance window after backup)
-- ============================================================================

ALTER TABLE `staff_job_completions`
  DROP FOREIGN KEY `fk_staff_completions_staff`;

ALTER TABLE `staff_job_completions`
  MODIFY COLUMN `staff_id` BIGINT NULL DEFAULT NULL;

ALTER TABLE `staff_job_completions`
  ADD CONSTRAINT `fk_staff_completions_staff`
  FOREIGN KEY (`staff_id`) REFERENCES `staff_profiles` (`id`)
  ON DELETE SET NULL;

-- ============================================================================
-- ROLLBACK MIGRATION (Only if needed and no NULL staff_id rows were introduced)
-- ============================================================================
-- ALTER TABLE `staff_job_completions`
--   DROP FOREIGN KEY `fk_staff_completions_staff`;
-- ALTER TABLE `staff_job_completions`
--   MODIFY COLUMN `staff_id` BIGINT NOT NULL;
-- ALTER TABLE `staff_job_completions`
--   ADD CONSTRAINT `fk_staff_completions_staff`
--   FOREIGN KEY (`staff_id`) REFERENCES `staff_profiles` (`id`)
--   ON DELETE CASCADE;
