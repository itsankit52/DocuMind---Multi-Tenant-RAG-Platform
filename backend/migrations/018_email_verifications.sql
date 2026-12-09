-- Migration 018: email verification for password sign-up (Phase 5.2, security finding H1).
--
-- Until now /auth/register created an active account for any email address without proof of
-- ownership, and membership is granted by email (add-member, invitation acceptance). Someone
-- could pre-register victim@corp.com and later be added to the victim's organization.
--
-- New flow: /auth/register only records a PENDING registration here and emails a one-time link.
-- The users row is created when the link is used, so every account (password or Google) has a
-- proven email address and no unverified account ever exists. Each pending row carries the
-- password hash of its own sign-up attempt: whoever controls the mailbox decides which attempt
-- becomes the account, so an attacker's earlier attempt cannot fix the password.
--
-- Stores only the SHA-256 of the random token (never the token itself). Identity-level data
-- (like users and refresh_tokens), so no RLS: only the API login role can touch it.
--
-- Additive only: a new table; existing users are unchanged (they keep signing in as before).
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS email_verifications (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email          TEXT        NOT NULL CHECK (email = lower(email) AND length(email) <= 320),
    password_hash  TEXT        NOT NULL,
    full_name      TEXT        CHECK (full_name IS NULL OR length(full_name) <= 200),
    token_hash     CHAR(64)    NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at     TIMESTAMPTZ NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    consumed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_email_verifications_email ON email_verifications (email, created_at DESC);

REVOKE ALL ON TABLE email_verifications FROM PUBLIC;
-- 002 set default privileges that give documind_app everything on new tables; the RLS-bound
-- tenant role never needs this table.
REVOKE ALL ON TABLE email_verifications FROM documind_app;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE email_verifications TO documind_api;
    END IF;
    -- Legacy self-hosted login role (migration 007), kept for image rollback only.
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_runtime') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE email_verifications TO documind_runtime;
    END IF;
END $$;
