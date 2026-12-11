-- Migration 022: keep the RLS-bound tenant role away from other tenants' identity data (audit MT-01).
--
-- Every tenant transaction runs as documind_app with app.current_tenant set (src/db/transaction.js).
-- The eight content tables are FORCE RLS, but three tables that documind_app could also reach had
-- no RLS at all, so one injectable statement in tenant code would have escaped isolation:
--   users           - documind_app could read every password_hash
--   memberships     - documind_app could make anyone an admin of any organization
--   outbox_events   - documind_app could read, change or delete any tenant's queued events
--
-- After this migration:
--   * users: documind_app keeps only SELECT (id, email, full_name, status) and UPDATE (updated_at)
--     (the latter only because the invitation flow locks the inviter's row FOR SHARE, which needs
--     an UPDATE privilege on some column). No password_hash, no INSERT. oauth_accounts: nothing.
--     Google sign-in (src/repositories/oauth.repository.js) now runs as the API login role, which
--     gets the narrow privileges it needs below.
--   * memberships, outbox_events: RLS enabled. documind_app sees and writes only rows of the
--     current tenant. The login roles that legitimately work across organizations (documind_api:
--     tenant middleware, membership management, publishing; documind_worker: outbox relay;
--     legacy documind_runtime) get explicit allow-all policies, so their behaviour is unchanged.
--     Not FORCEd: the table owner (migrations only) is unaffected, as for the other tables.
--   * outbox_events: documind_app keeps SELECT, INSERT (createEvent ... RETURNING); UPDATE and
--     DELETE are revoked (publishing is done by the login roles).
--
-- ORDER: apply together with (before) the API code that stops switching to documind_app for
-- Google sign-in; the old code would fail on users/oauth_accounts after this migration.
-- Safe to re-run.

-- ── users / oauth_accounts ────────────────────────────────────────────────────
REVOKE ALL ON TABLE users FROM documind_app;
GRANT SELECT (id, email, full_name, status) ON TABLE users TO documind_app;
GRANT UPDATE (updated_at) ON TABLE users TO documind_app;
REVOKE ALL ON TABLE oauth_accounts FROM documind_app;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN
        GRANT UPDATE (full_name, avatar_url, updated_at) ON TABLE users TO documind_api;
        GRANT SELECT, INSERT, UPDATE ON TABLE oauth_accounts TO documind_api;
    END IF;
END $$;

-- ── memberships ───────────────────────────────────────────────────────────────
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memberships_tenant_isolation ON memberships;
CREATE POLICY memberships_tenant_isolation ON memberships
    TO documind_app
    USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ── outbox_events ─────────────────────────────────────────────────────────────
REVOKE UPDATE, DELETE ON TABLE outbox_events FROM documind_app;
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS outbox_events_tenant_isolation ON outbox_events;
CREATE POLICY outbox_events_tenant_isolation ON outbox_events
    TO documind_app
    USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ── login roles keep cross-organization access (privileges still limit what they can do) ──
DO $$
DECLARE
    login_role text;
BEGIN
    FOREACH login_role IN ARRAY ARRAY['documind_api', 'documind_worker', 'documind_runtime'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = login_role) THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON memberships', 'memberships_' || login_role);
            EXECUTE format('CREATE POLICY %I ON memberships TO %I USING (true) WITH CHECK (true)',
                           'memberships_' || login_role, login_role);
            EXECUTE format('DROP POLICY IF EXISTS %I ON outbox_events', 'outbox_events_' || login_role);
            EXECUTE format('CREATE POLICY %I ON outbox_events TO %I USING (true) WITH CHECK (true)',
                           'outbox_events_' || login_role, login_role);
        END IF;
    END LOOP;
END $$;

-- ── verification ──────────────────────────────────────────────────────────────
DO $$
BEGIN
    IF has_column_privilege('documind_app', 'users', 'password_hash', 'SELECT') THEN
        RAISE EXCEPTION 'MT-01 verification failed: documind_app can still read users.password_hash';
    END IF;
    IF has_table_privilege('documind_app', 'oauth_accounts', 'SELECT') THEN
        RAISE EXCEPTION 'MT-01 verification failed: documind_app can still read oauth_accounts';
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.memberships'::regclass)
       OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.outbox_events'::regclass) THEN
        RAISE EXCEPTION 'MT-01 verification failed: RLS is not enabled on memberships / outbox_events';
    END IF;
END $$;
