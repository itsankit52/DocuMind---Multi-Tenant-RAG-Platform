-- Migration 016: narrow the two routing policies and trim documind_app's privileges.
--
-- 1. token_router_lookup (012) and worker_router_stale_scan (013) are SELECT policies with
--    USING (true) for the NOLOGIN roles that own the two SECURITY DEFINER routing functions.
--    A policy TO <role> also applies to every role that INHERITS that role. On managed
--    PostgreSQL (Render) the database owner is not a superuser, so 012/013 had to grant it
--    membership in both router roles (WITH INHERIT TRUE) to transfer function ownership.
--    As a result the owner login could read every organization's invitations and
--    processing jobs without any tenant context. Both policies now also require
--    current_user to BE the router role, which is only true while the routing function
--    runs (SECURITY DEFINER switches current_user to the function owner). The functions
--    keep working; members of the router roles no longer match.
--
-- 2. documind_app (the RLS-bound role every tenant transaction runs as) got ALL privileges
--    on every table in 002. Nothing in the application deletes users, organizations,
--    memberships or OAuth links (removal is a status change), and audit_logs is
--    append-only. Those privileges are revoked so a bug or injection inside a tenant
--    transaction cannot delete identity rows or rewrite the audit trail. FK cascades run
--    with the table owner's rights and are unaffected.
--
-- Non-destructive: no data is read, changed or deleted. Safe to re-run.

ALTER POLICY token_router_lookup ON organization_invitations
    TO documind_token_router
    USING (current_user = 'documind_token_router');

ALTER POLICY worker_router_stale_scan ON document_processing_jobs
    TO documind_worker_router
    USING (current_user = 'documind_worker_router');

REVOKE DELETE ON users, organizations, memberships, oauth_accounts FROM documind_app;
REVOKE UPDATE, DELETE ON audit_logs FROM documind_app;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_policies WHERE policyname IN ('token_router_lookup', 'worker_router_stale_scan')
               AND qual = 'true') THEN
        RAISE EXCEPTION 'migration 016: a routing policy still uses USING (true)';
    END IF;
    IF has_table_privilege('documind_app', 'users', 'DELETE')
       OR has_table_privilege('documind_app', 'audit_logs', 'UPDATE')
       OR has_table_privilege('documind_app', 'audit_logs', 'DELETE') THEN
        RAISE EXCEPTION 'migration 016: documind_app still holds revoked privileges';
    END IF;
END $$;
