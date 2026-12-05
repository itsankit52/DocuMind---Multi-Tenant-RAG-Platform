-- Migration 017: server-side refresh-token records (rotation, reuse detection, revocation).
--
-- Until now refresh tokens were stateless JWTs: logout only cleared cookies and a stolen token
-- stayed usable (and renewable) for its whole lifetime. Each issued refresh token now has a row
-- here holding only the SHA-256 of its random id (never the token itself):
--   - every /auth/refresh consumes the row and issues a successor in the same family;
--   - presenting an already-consumed token outside a short grace window revokes the family;
--   - logout revokes the family.
-- Identity-level data (like users), so no RLS: only the API login role can touch it, and every
-- query is keyed by the token hash or user id.
--
-- Additive only: a new table, no existing data is changed. Safe to re-run.

CREATE TABLE IF NOT EXISTS refresh_tokens (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_id    UUID NOT NULL,
    token_hash   CHAR(64) NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at   TIMESTAMPTZ NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at   TIMESTAMPTZ,
    replaced_by  UUID
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_expires ON refresh_tokens (user_id, expires_at);

REVOKE ALL ON TABLE refresh_tokens FROM PUBLIC;
-- 002 set default privileges that give documind_app everything on new tables; the RLS-bound
-- tenant role never needs this table.
REVOKE ALL ON TABLE refresh_tokens FROM documind_app;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE refresh_tokens TO documind_api;
    END IF;
    -- Legacy self-hosted login role (migration 007), kept for image rollback only.
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_runtime') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE refresh_tokens TO documind_runtime;
    END IF;
END $$;
