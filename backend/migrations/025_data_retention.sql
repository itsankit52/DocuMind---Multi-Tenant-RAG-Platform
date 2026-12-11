-- Migration 025: data retention (audit DB-03).
--
-- Published outbox events are only a delivery record once RabbitMQ has the message; the worker's
-- maintenance run now deletes those older than 7 days (src/queue/outbox.relay.js). That needs
-- DELETE for the worker login role, which already reads and updates every outbox row (policy
-- outbox_events_documind_worker, migration 022). The tenant role documind_app still cannot delete.
--
-- The other retention rules need no schema change:
--   * chunks of a deleted document are removed when its file/vector cleanup completes, in the
--     same tenant transaction (documind_app already deletes chunks on reprocess);
--   * expired or used sign-up links, password reset links and refresh tokens are purged by the
--     API (src/auth/identity-retention.js), whose login role already has DELETE on them.
-- Additive; safe to re-run.

CREATE INDEX IF NOT EXISTS idx_outbox_events_published_at
    ON outbox_events (published_at) WHERE status = 'published';

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_worker') THEN
        GRANT DELETE ON TABLE outbox_events TO documind_worker;
    END IF;
END $$;

DO $$
BEGIN
    IF has_table_privilege('documind_app', 'outbox_events', 'DELETE') THEN
        RAISE EXCEPTION 'DB-03 verification failed: documind_app must not delete outbox events';
    END IF;
END $$;
