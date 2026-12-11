-- Migration 026: worker backlog probe (audit INF-07).
--
-- The worker has no public endpoint, so a stopped worker was invisible: uploads just waited.
-- public.oldest_waiting_job_seconds() returns ONE number — how long the longest-waiting
-- runnable job has waited (0 if none) — across all tenants, and nothing else (no ids, no tenant
-- data). The API's /health/ready reports "worker_backlog: down" when it exceeds
-- WORKER_BACKLOG_ALERT_SECONDS, which the scheduled uptime check (.github/workflows/uptime.yml)
-- turns into an alert.
--
-- "Runnable" = pending/queued, or retrying whose next_attempt_at (migration 023) has passed; a
-- job deferred until the AI quota resets is not waiting on the worker. It counts from the later
-- of updated_at and next_attempt_at.
--
-- Same pattern as migration 020: SECURITY DEFINER, owned by the NOLOGIN documind_worker_router,
-- which reads jobs only through its own policy (worker_router_stale_scan) and only the columns
-- granted here. EXECUTE for the API login role only. Additive; safe to re-run.

GRANT SELECT (next_attempt_at) ON document_processing_jobs TO documind_worker_router;

CREATE OR REPLACE FUNCTION public.oldest_waiting_job_seconds()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT COALESCE(
        floor(extract(epoch FROM now() - min(GREATEST(j.updated_at, COALESCE(j.next_attempt_at, j.updated_at)))))::integer,
        0)
    FROM public.document_processing_jobs AS j
    WHERE j.status IN ('pending', 'queued', 'retrying')
      AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= now())
$$;

DO $$
DECLARE
    su boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
    IF NOT su THEN
        EXECUTE format('GRANT documind_worker_router TO %I WITH INHERIT TRUE, SET TRUE', current_user);
        GRANT CREATE ON SCHEMA public TO documind_worker_router;
    END IF;
    ALTER FUNCTION public.oldest_waiting_job_seconds() OWNER TO documind_worker_router;
    IF NOT su THEN
        REVOKE CREATE ON SCHEMA public FROM documind_worker_router;
    END IF;
END $$;
REVOKE ALL ON FUNCTION public.oldest_waiting_job_seconds() FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN
        GRANT EXECUTE ON FUNCTION public.oldest_waiting_job_seconds() TO documind_api;
    END IF;
    -- Legacy self-hosted login role (migration 007), kept for image rollback only.
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.oldest_waiting_job_seconds() TO documind_runtime;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.oldest_waiting_job_seconds()'::regprocedure) THEN
        RAISE EXCEPTION '026 verification: backlog probe must be SECURITY DEFINER';
    END IF;
    IF has_function_privilege('documind_app', 'public.oldest_waiting_job_seconds()', 'EXECUTE') THEN
        RAISE EXCEPTION '026 verification: documind_app must not execute the backlog probe';
    END IF;
END $$;
