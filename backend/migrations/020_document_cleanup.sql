-- Migration 020: retryable cleanup after document deletion (Phase 5.3).
--
-- Deleting a document soft-deletes the row first, then removes the stored file (MinIO/B2) and its
-- vectors (Qdrant). Until now a failure of that second part was only logged, leaving orphaned
-- files or vectors. Now:
--   - documents.cleanup_completed_at is set once the file and vectors are gone;
--   - the worker's maintenance run retries documents deleted at least a few minutes ago whose
--     cleanup has not completed (worker_document_cleanup_candidates below), inside each
--     document's tenant transaction (documind_app, RLS), exactly like the stale-job sweep.
--
-- Existing soft-deleted documents are marked as cleaned up (cleanup_completed_at = deleted_at):
-- this migration never triggers retroactive deletion of production data. Their state can be
-- inspected read-only with the orphan report (docs, Phase 5.3).
--
-- Discovery follows migration 013: one read-only SECURITY DEFINER function owned by the NOLOGIN
-- documind_worker_router, which may read exactly five columns of documents through a SELECT-only
-- policy for that role alone. Output: document id and organization id only.
-- Additive; idempotent.

ALTER TABLE documents ADD COLUMN IF NOT EXISTS cleanup_completed_at TIMESTAMPTZ;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS cleanup_attempts INT NOT NULL DEFAULT 0;

-- backfill:start
-- Audit DB-04: documents has FORCE ROW LEVEL SECURITY and no tenant is set here, so for an owner
-- without BYPASSRLS this UPDATE used to match 0 rows silently (and the worker would then delete
-- the files of documents deleted before this migration). The table owner is exempt from RLS
-- while it is not forced: lift FORCE for the backfill and its check only, inside this
-- migration's transaction.
ALTER TABLE documents NO FORCE ROW LEVEL SECURITY;
UPDATE documents SET cleanup_completed_at = deleted_at
 WHERE deleted_at IS NOT NULL AND cleanup_completed_at IS NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM documents WHERE deleted_at IS NOT NULL AND cleanup_completed_at IS NULL) THEN
    RAISE EXCEPTION 'migration 020: soft-deleted documents were left without cleanup_completed_at';
  END IF;
END
$$;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
-- backfill:end

CREATE INDEX IF NOT EXISTS idx_documents_cleanup_pending ON documents (deleted_at)
    WHERE deleted_at IS NOT NULL AND cleanup_completed_at IS NULL;

GRANT SELECT (id, organization_id, deleted_at, cleanup_completed_at, cleanup_attempts) ON documents TO documind_worker_router;

DROP POLICY IF EXISTS worker_router_cleanup_scan ON documents;
CREATE POLICY worker_router_cleanup_scan ON documents
    AS PERMISSIVE FOR SELECT TO documind_worker_router
    USING (current_user = 'documind_worker_router'); -- as narrowed by migration 016

CREATE OR REPLACE FUNCTION public.worker_document_cleanup_candidates(p_min_age_minutes integer, p_max_attempts integer, p_limit integer)
RETURNS TABLE (document_id uuid, organization_id uuid)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT d.id, d.organization_id
    FROM public.documents AS d
    WHERE d.deleted_at IS NOT NULL
      AND d.cleanup_completed_at IS NULL
      AND d.deleted_at < now() - make_interval(mins => GREATEST(p_min_age_minutes, 1))
      AND d.cleanup_attempts < GREATEST(p_max_attempts, 1)
    ORDER BY d.deleted_at
    LIMIT LEAST(GREATEST(p_limit, 1), 200)
$$;

-- Ownership transfer exactly as in migration 013 (managed Postgres: the owner is not a superuser).
DO $$
DECLARE
    su boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
BEGIN
    IF NOT su THEN
        EXECUTE format('GRANT documind_worker_router TO %I WITH INHERIT TRUE, SET TRUE', current_user);
        GRANT CREATE ON SCHEMA public TO documind_worker_router;
    END IF;
    ALTER FUNCTION public.worker_document_cleanup_candidates(integer, integer, integer) OWNER TO documind_worker_router;
    IF NOT su THEN
        REVOKE CREATE ON SCHEMA public FROM documind_worker_router;
    END IF;
END $$;
REVOKE ALL ON FUNCTION public.worker_document_cleanup_candidates(integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.worker_document_cleanup_candidates(integer, integer, integer) TO documind_worker;

DO $$
BEGIN
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.worker_document_cleanup_candidates(integer, integer, integer)'::regprocedure) THEN
        RAISE EXCEPTION '020 verification: cleanup discovery function must be SECURITY DEFINER';
    END IF;
    IF has_function_privilege('documind_app', 'public.worker_document_cleanup_candidates(integer, integer, integer)', 'EXECUTE') THEN
        RAISE EXCEPTION '020 verification: documind_app must not execute the cleanup discovery function';
    END IF;
END $$;
