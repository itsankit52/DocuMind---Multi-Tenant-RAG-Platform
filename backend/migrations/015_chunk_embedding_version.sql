-- Migration 015: record which embedding model/version produced each chunk's vector.
--
-- Additive only: a nullable column plus an index. Existing rows keep NULL, which means
-- "embedded by the pre-Cloudflare model (or not embedded)"; scripts/reindex-documents.js uses
-- that to find documents that still need re-embedding. No data is rewritten or deleted.
-- Table-level grants (documind_app / api / worker roles) cover the new column automatically.

ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS embedding_version TEXT;

CREATE INDEX IF NOT EXISTS idx_document_chunks_org_embedding_version
    ON document_chunks (organization_id, embedding_version);
