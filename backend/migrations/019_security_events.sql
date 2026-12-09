-- Migration 019: per-user authentication events (Phase 5.6).
--
-- audit_logs is organization-scoped (organization_id NOT NULL, RLS by tenant), but sign-in,
-- sign-out and similar events belong to a user, not to an organization. They are recorded here
-- and shown to the user themself ("recent sign-in activity"). Organization admins never see them:
-- a user's sign-ins are not organization data.
--
-- Stored: the event name, a coarse client hint (IP address and a truncated User-Agent), and a
-- small sanitized metadata object. Never passwords, tokens, cookies or full request data.
-- Rows older than the retention window are deleted by the application on insert (per user).
--
-- Identity-level data (like users and refresh_tokens), so no RLS: only the API login role can
-- touch it, and every query is keyed by user_id. Additive only; safe to re-run.

CREATE TABLE IF NOT EXISTS security_events (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event       TEXT        NOT NULL CHECK (event ~ '^[A-Z_]{3,40}$'),
    ip          TEXT        CHECK (ip IS NULL OR length(ip) <= 64),
    user_agent  TEXT        CHECK (user_agent IS NULL OR length(user_agent) <= 300),
    metadata    JSONB       NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_security_events_user_created ON security_events (user_id, created_at DESC);

-- Audit read API (Phase 5.6): newest-first pages per organization, optionally per action.
CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created_id ON audit_logs (organization_id, created_at DESC, id DESC);

REVOKE ALL ON TABLE security_events FROM PUBLIC;
REVOKE ALL ON TABLE security_events FROM documind_app;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN
        GRANT SELECT, INSERT, DELETE ON TABLE security_events TO documind_api;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_runtime') THEN
        GRANT SELECT, INSERT, DELETE ON TABLE security_events TO documind_runtime;
    END IF;
END $$;
