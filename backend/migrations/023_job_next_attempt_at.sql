-- Migration 023: when a retried or deferred processing job is due (audit DOC-03).
--
-- The worker now waits longer between attempts (30 s, then 2 min, instead of 2 s and 4 s) and
-- defers a job whose embedding provider reported the daily allocation exhausted (Cloudflare 3036)
-- until shortly after 00:00 UTC, instead of failing it. While a job waits, its message sits in the
-- retry queue. next_attempt_at records when it is due, so stale-job recovery
-- (src/workers/job-recovery.js) does not treat a deliberately waiting job as lost and requeue it
-- early; it still recovers it if the message never arrives (next_attempt_at + lock timeout).
--
-- Additive and nullable: existing rows and older code are unaffected. documind_app already has
-- table-level privileges on this table, which cover the new column. Safe to re-run.

ALTER TABLE document_processing_jobs ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
