-- Migration 010: account self-service notifications.
--
-- A patient can now correct the email/phone that every confirmation and
-- reminder is delivered to, and can change their own password. Both actions
-- need their own audit type so they are never mistaken for a booking event or
-- a signup confirmation. Idempotent and replay-safe on fresh and hosted
-- databases.

SET @chsc_notify_type_010 = (
  SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'notifications_log'
    AND COLUMN_NAME = 'type'
);
SET @chsc_notify_type_sql_010 = IF(
  @chsc_notify_type_010 IS NULL
    OR LOCATE('CONTACT_UPDATED', @chsc_notify_type_010) = 0
    OR LOCATE('PASSWORD_CHANGED', @chsc_notify_type_010) = 0,
  'ALTER TABLE notifications_log MODIFY COLUMN type ENUM(
     ''ACCOUNT_CREATED'',''CONTACT_UPDATED'',''PASSWORD_CHANGED'',
     ''BOOKING_CONFIRMED'',''WAITLIST_JOINED'',''WAITLIST_PROMOTED'',
     ''REMINDER_24H'',''REMINDER_2H'',''CANCELLATION'',''RESCHEDULED'',''CHECK_IN'',
     ''ANNOUNCEMENT'',''PASSWORD_RESET'') NOT NULL',
  'DO 1'
);
PREPARE chsc_migration_010 FROM @chsc_notify_type_sql_010;
EXECUTE chsc_migration_010;
DEALLOCATE PREPARE chsc_migration_010;
