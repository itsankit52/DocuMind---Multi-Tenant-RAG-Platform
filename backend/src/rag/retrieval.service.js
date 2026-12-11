/**
 * RAG Retrieval Service
 * Implements two-stage tenant-safe document retrieval:
 * 1. Question embedding generation via the embedding provider (Cloudflare Workers AI)
 * 2. Qdrant vector similarity search filtered strictly by organization_id AND by the embedding
 *    version, so question vectors are only ever compared with vectors from the same model
 * 3. PostgreSQL RLS cross-verification of chunk content and document status
 */

const env = require('../config/env');
const embeddingService = require('../embeddings/embedding.service');
const embeddingCache = require('./query-embedding-cache');
const qdrantService = require('../vector/qdrant.service');
const chunkRepo = require('../repositories/chunk.repository');
const { withTenantTransaction } = require('../db/transaction');
const AppError = require('../utils/AppError');
const usageGuard = require('../ai/usage-guard');
const logger = require('../observability/logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SCOPED_DOCUMENTS = 20;

class RetrievalService {
  /**
   * Phase 5.4: optional per-question document scope. undefined/null/[] → the whole organization.
   * Returns a de-duplicated, lower-cased id list or null. Ownership is enforced by the filters
   * below and by RLS: another organization's id simply matches nothing.
   */
  validateDocumentScope(documentIds) {
    if (documentIds === undefined || documentIds === null) return null;
    if (!Array.isArray(documentIds) || !documentIds.every(id => typeof id === 'string' && UUID_RE.test(id))) {
      throw new AppError('documentIds must be a list of document ids.', 400);
    }
    const ids = [...new Set(documentIds.map(id => id.toLowerCase()))];
    if (ids.length > MAX_SCOPED_DOCUMENTS) {
      throw new AppError(`Select at most ${MAX_SCOPED_DOCUMENTS} documents.`, 400);
    }
    return ids.length > 0 ? ids : null;
  }

  /**
   * Validates user question string.
   */
  validateQuestion(question) {
    if (question === undefined || question === null) {
      throw new AppError('Question must not be null or undefined.', 400);
    }
    if (typeof question !== 'string') {
      throw new AppError(`Question must be a string, received ${typeof question}.`, 400);
    }
    const trimmed = question.trim();
    if (trimmed.length === 0) {
      throw new AppError('Question cannot be empty or whitespace only.', 400);
    }
    const maxLen = env.RAG_MAX_QUESTION_LENGTH || 1000;
    if (trimmed.length > maxLen) {
      throw new AppError(`Question exceeds maximum allowed length of ${maxLen} characters.`, 400);
    }
    return trimmed;
  }

  /**
   * Retrieve relevant document chunks for a question under strict tenant context.
   *
   * @param {object} params - { organizationId, question, topK, scoreThreshold, documentIds, stats }
   *   `stats` (optional, Phase 4.5 P1) receives stage timings and counts — numbers only.
   * @returns {Promise<Array<object>>} - List of verified chunk objects with similarity scores
   */
  async retrieveContext({ organizationId, question, topK, scoreThreshold, documentIds, stats }) {
    if (!organizationId) {
      throw new AppError('Tenant isolation violation: organizationId is required for retrieval.', 403);
    }

    const validatedQuestion = this.validateQuestion(question);
    const scope = this.validateDocumentScope(documentIds);
    const k = Math.min(Math.max(1, topK || env.RAG_TOP_K || 5), 50); // Clamp between 1 and 50
    const threshold = scoreThreshold !== undefined ? scoreThreshold : (env.RAG_SCORE_THRESHOLD || 0.0);

    const now = () => Number(process.hrtime.bigint() / 1000000n);
    let t0 = now();

    // Stage 1: Generate query embedding
    let queryVector;
    try {
      // Cached per organization in Redis (fail-open); retrieval below always runs live
      queryVector = await embeddingCache.getOrCompute(
        { organizationId, model: embeddingService.version, question: validatedQuestion, stats },
        () => embeddingService.embedText(validatedQuestion),
      );
    } catch (embErr) {
      // Provider details (quota, model, upstream text) stay in the log, never in the response
      logger.warn('Query embedding failed', { error: embErr });
      if (usageGuard.isQuotaError(embErr)) throw usageGuard.quotaError(); // audit RAG-07
      throw new AppError('Failed to generate query embedding. Please try again shortly.', 503);
    }

    if (stats) stats.encodeMs = now() - t0;
    t0 = now();

    // Stage 2: Qdrant similarity search with mandatory organization_id filter
    let searchResults;
    try {
      searchResults = await qdrantService.searchPoints(env.QDRANT_COLLECTION, {
        vector: queryVector,
        organizationId,
        limit: k * 2, // Fetch extra to allow post-filtering
        filter: {
          must: [
            { key: 'embedding_version', match: { value: embeddingService.version } },
            // Phase 5.4: question scoped to selected documents (document_id is payload-indexed)
            ...(scope ? [{ key: 'document_id', match: { any: scope } }] : []),
          ],
        },
        // Phase 3.4: only id + score are used (point id = chunk UUID; content and metadata come
        // from the PostgreSQL cross-check under RLS), so the payload is not transferred.
        withPayload: false,
      });
    } catch (qdrantErr) {
      // The versioned collection is created by the worker on first indexing: until then nothing
      // has been indexed for any organization, which is "no results", not an outage.
      if (qdrantService.isMissingCollectionError(qdrantErr)) {
        return [];
      }
      logger.warn('Vector search failed', { error: qdrantErr });
      throw new AppError('Document search is temporarily unavailable. Please try again shortly.', 503);
    }

    if (stats) {
      stats.searchMs = now() - t0;
      stats.hits = searchResults ? searchResults.length : 0;
    }
    if (!searchResults || searchResults.length === 0) {
      return [];
    }

    // Filter by score threshold
    // Keep the whole over-fetched set: stale/deleted hits are dropped by the PG verification
    // below, and only then is the result trimmed to k.
    const filteredMatches = searchResults.filter(match => match.score >= threshold);
    if (filteredMatches.length === 0) {
      return [];
    }

    // Map chunk ID to Qdrant score & metadata
    const scoreMap = new Map();
    const candidateChunkIds = [];
    for (const match of filteredMatches) {
      const chunkId = match.id || match.payload?.chunk_id;
      if (chunkId) {
        scoreMap.set(chunkId, match.score);
        candidateChunkIds.push(chunkId);
      }
    }

    // Stage 3: Two-stage cross-verification in PostgreSQL under tenant RLS transaction
    t0 = now();
    const verifiedChunks = await withTenantTransaction(organizationId, async (client) => {
      const dbChunks = await chunkRepo.findChunksWithDocumentByIds(client, candidateChunkIds);

      // Defense-in-depth: Ensure every chunk strictly belongs to the authoritative organization
      const safeChunks = [];
      for (const row of dbChunks) {
        if (row.organization_id !== organizationId) {
          logger.warn('Cross-tenant chunk rejected during retrieval', {
            chunkId: row.chunk_id,
            expectedOrg: organizationId,
          });
          continue;
        }

        if (scope && !scope.includes(String(row.document_id).toLowerCase())) continue; // defense in depth
        const score = scoreMap.get(row.chunk_id) || 0;
        safeChunks.push({
          chunkId: row.chunk_id,
          documentId: row.document_id,
          organizationId: row.organization_id,
          documentName: row.original_name || row.filename || 'Document',
          chunkIndex: row.chunk_index,
          pageStart: row.page_start,
          pageEnd: row.page_end,
          characterCount: row.character_count,
          content: row.content,
          score: typeof score === 'number' ? Number(score.toFixed(4)) : 0,
        });
      }

      // Sort by similarity score descending
      safeChunks.sort((a, b) => b.score - a.score);
      return safeChunks.slice(0, k);
    });

    if (stats) stats.verifyMs = now() - t0;
    return verifiedChunks;
  }
}

module.exports = require('../observability/instrument').instrumentRetrieval(new RetrievalService());
