-- Migration 027: index tuning (audit DB-06, DB-09).
--
-- Drops three indexes that exactly duplicate the index of a UNIQUE constraint on the same column
-- list (extra write cost, no read benefit):
--   idx_users_email          = users_email_key                               (users.email)
--   idx_organizations_slug   = organizations_slug_key                        (organizations.slug)
--   idx_chunks_doc_index     = document_chunks_document_id_chunk_index_key   (document_id, chunk_index)
--
-- Adds the indexes the stale-job sweep and the organization analytics need:
--   (status, updated_at) on document_processing_jobs: worker_stale_job_candidates (migration 013)
--     filters on status and updated_at across all organizations.
--   (organization_id, created_at) on document_processing_jobs and messages: the analytics
--     aggregates read one organization's rows of the last 7/30/90 days (audit_logs already has
--     idx_audit_logs_org_created).
--
-- CREATE INDEX (not CONCURRENTLY: the runner wraps each file in a transaction) blocks writes to
-- the table while the index builds; these tables are small. Additive except the three drops;
-- idempotent.

-- Each duplicate is dropped only if a plain UNIQUE index on exactly the same columns exists
-- (checked by definition, not by constraint name).
DO $$
DECLARE
  d record;
BEGIN
  FOR d IN SELECT * FROM (VALUES
      ('idx_users_email', 'users', ARRAY['email']),
      ('idx_organizations_slug', 'organizations', ARRAY['slug']),
      ('idx_chunks_doc_index', 'document_chunks', ARRAY['document_id', 'chunk_index'])
    ) AS v(idx, tbl, cols)
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_index i
       WHERE i.indrelid = to_regclass('public.' || d.tbl)
         AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL
         AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
                FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) = d.cols
    ) THEN
      EXECUTE format('DROP INDEX IF EXISTS public.%I', d.idx);
    ELSE
      RAISE NOTICE 'migration 027: % kept (no unique index on %(%))', d.idx, d.tbl, array_to_string(d.cols, ', ');
    END IF;
  END LOOP;
END
$$;

CREATE INDEX IF NOT EXISTS idx_doc_jobs_status_updated ON document_processing_jobs (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_doc_jobs_org_created ON document_processing_jobs (organization_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_org_created ON messages (organization_id, created_at);
