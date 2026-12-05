-- Migration 011: session revocation on password change.
--
-- A JWT is a bearer credential: without a version marker, changing a password
-- leaves every previously issued token valid until it expires. `token_version`
-- is embedded in the token and compared with the row on every request, so a
-- password change (self-service or admin reset) revokes older sessions while
-- the caller receives a freshly signed token.
--
-- Idempotent and replay-safe on fresh and hosted databases.

SET @chsc_has_token_version = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'users'
    AND COLUMN_NAME = 'token_version'
);
SET @chsc_token_version_sql = IF(
  @chsc_has_token_version = 0,
  'ALTER TABLE users ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER password_hash',
  'DO 1'
);
PREPARE chsc_migration_011 FROM @chsc_token_version_sql;
EXECUTE chsc_migration_011;
DEALLOCATE PREPARE chsc_migration_011;
