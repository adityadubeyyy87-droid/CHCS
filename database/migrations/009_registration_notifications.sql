-- Migration 009: registration confirmation notifications.
--
-- A new patient account is confirmed on the two channels supplied at signup:
-- an SMS to that phone number and an email to that address. The audit trail
-- needs a dedicated type so a signup confirmation is never confused with a
-- booking event. Idempotent and replay-safe on fresh and hosted databases.

SET @chsc_notify_type = (
  SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'notifications_log'
    AND COLUMN_NAME = 'type'
);
SET @chsc_notify_type_sql = IF(
  @chsc_notify_type IS NULL OR LOCATE('ACCOUNT_CREATED', @chsc_notify_type) = 0,
  'ALTER TABLE notifications_log MODIFY COLUMN type ENUM(
     ''ACCOUNT_CREATED'',''BOOKING_CONFIRMED'',''WAITLIST_JOINED'',''WAITLIST_PROMOTED'',
     ''REMINDER_24H'',''REMINDER_2H'',''CANCELLATION'',''RESCHEDULED'',''CHECK_IN'',
     ''ANNOUNCEMENT'',''PASSWORD_RESET'') NOT NULL',
  'DO 1'
);
PREPARE chsc_migration_009 FROM @chsc_notify_type_sql;
EXECUTE chsc_migration_009;
DEALLOCATE PREPARE chsc_migration_009;
