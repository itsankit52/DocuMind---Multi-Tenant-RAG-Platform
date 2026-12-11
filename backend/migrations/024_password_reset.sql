-- Migration 024: password reset and change (audit SEC-04).
--
-- password_resets: one-time links emailed to an account's address (same pattern as
-- email_verifications, migration 018): only sha256(token) is stored, a link expires after one
-- hour, and using one consumes every other open link of that account.
--
-- users.password_changed_at: set when a password is reset or changed. The API rejects access
-- tokens issued before it, so a stolen session ends at once rather than when its access token
-- expires (refresh tokens are revoked in the same transaction).
--
-- Identity data, not tenant data: no RLS, and the RLS-bound tenant role documind_app gets no
-- access (as for email_verifications and refresh_tokens). The API login role gets exactly what
-- the reset/change code uses. Additive; safe to re-run.

CREATE TABLE IF NOT EXISTS password_resets (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   CHAR(64)    NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at   TIMESTAMPTZ NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    consumed_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets (user_id, created_at DESC);

ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

REVOKE ALL ON TABLE password_resets FROM PUBLIC;
REVOKE ALL ON TABLE password_resets FROM documind_app;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE password_resets TO documind_api;
        GRANT UPDATE (password_hash, password_changed_at) ON TABLE users TO documind_api;
    END IF;
    -- Legacy self-hosted login role (migration 007), kept for image rollback only.
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_runtime') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE password_resets TO documind_runtime;
    END IF;
END $$;

DO $$
BEGIN
    IF has_table_privilege('documind_app', 'password_resets', 'SELECT')
       OR has_column_privilege('documind_app', 'users', 'password_changed_at', 'SELECT') THEN
        RAISE EXCEPTION 'SEC-04 verification failed: documind_app can read password reset data';
    END IF;
END $$;
