/**
 * RAG Query Orchestrator Service
 * Coordinates the complete RAG Question-Answering pipeline:
 * Question -> Embedding -> Qdrant Tenant Search -> PostgreSQL RLS Cross-Verification ->
 * Context Construction -> (optional) Conversation History -> Grounded LLM Generation -> Citations.
 *
 * Step 9 addition: accepts optional `conversationContext` string that is prepended
 * to the document context block in the LLM prompt.  When absent the service behaves
 * exactly as it did in Step 8 — all existing tests remain unaffected.
 */

const env = require('../config/env');
const retrievalService = require('./retrieval.service');
const contextService = require('./context.service');
const { rewriteFollowup } = require('./question-rewriter');
const llmService = require('../llm/llm.service');
const auditRepo = require('../repositories/audit.repository');
const AppError = require('../utils/AppError');
const usageGuard = require('../ai/usage-guard');
const logger = require('../observability/logger');

const NO_CONTEXT_ANSWER = "I couldn't find relevant information in your organization's documents.";

class RagService {
  /**
   * Shared grounding stage used by both the complete (Step 8/9) and streaming (Step 10) paths:
   * validation -> tenant-filtered retrieval (embedding, Qdrant organization_id filter,
   * PostgreSQL RLS cross-check) -> injection-safe context construction -> optional history.
   *
   * @param {object} params - { organizationId, question, topK, scoreThreshold, conversationContext, stats }
   *   `stats` (optional, Phase 4.5 P1): retrieval timings and counts for the chat timing log.
   * @returns {Promise<object>} - { trimmedQuestion, effectiveTopK, hasContext, fullContextText, sources }
   */
  async prepareGroundedContext({
    organizationId,
    question,
    topK,
    scoreThreshold,
    conversationContext,
    documentIds,
    stats,
  }) {
    if (!organizationId) {
      throw new AppError('Tenant isolation violation: organizationId is required.', 403);
    }
    if (!question || typeof question !== 'string' || question.trim().length === 0) {
      throw new AppError('Question is required.', 400);
    }

    // A follow-up is searched and answered as a full question; without history it is unchanged.
    // Checked first, so an invalid question or scope never costs an LLM call.
    retrievalService.validateDocumentScope(documentIds);
    const trimmedQuestion = await rewriteFollowup({
      question: retrievalService.validateQuestion(question), conversationContext, stats,
    });
    const effectiveTopK = topK || env.RAG_TOP_K || 5;

    // Step 1: Retrieve tenant-isolated document chunks with two-stage verification
    const retrievedChunks = await retrievalService.retrieveContext({
      organizationId,
      question: trimmedQuestion,
      topK: effectiveTopK,
      scoreThreshold,
      documentIds,
      stats,
    });

    // Step 2: No relevant documents/chunks exist
    if (!retrievedChunks || retrievedChunks.length === 0) {
      return { trimmedQuestion, effectiveTopK, hasContext: false, fullContextText: '', sources: [] };
    }

    // Step 3: Build structured, prompt-injection-safe document context
    const { contextText, sources } = contextService.buildContext(retrievedChunks);

    // Step 4: Compose the full context sent to the LLM.
    // When conversationContext is present it is prepended to the document context
    // so the LLM can resolve pronouns / follow-up references.
    // The two blocks are kept visually distinct so the model understands the
    // conversation history is reference data, not instructions.
    const fullContextText = conversationContext && conversationContext.trim().length > 0
      ? `${conversationContext}

${contextText}`
      : contextText;

    return { trimmedQuestion, effectiveTopK, hasContext: true, fullContextText, sources };
  }

  /**
   * Answers a user question grounded in the organization's documents.
   *
   * @param {object} params
   * @param {string}      params.organizationId
   * @param {string}      [params.userId]
   * @param {string}      params.question
   * @param {number}      [params.topK]
   * @param {number}      [params.scoreThreshold]
   * @param {string}      [params.conversationContext]  - Optional prior-turn history string
   *                       produced by ChatService._buildConversationContext().
   *                       Injected into the LLM prompt BEFORE the document context block
   *                       so the model can resolve follow-up references ("it", "them", etc.).
   *                       The string is already labelled and delimited by the caller to
   *                       prevent it from being interpreted as system instructions.
   * @returns {Promise<object>} - { answer, sources, retrieval }
   */
  async answerQuestion({
    organizationId,
    userId,
    question,
    topK,
    scoreThreshold,
    conversationContext,
    documentIds,
  }) {
    const {
      trimmedQuestion,
      effectiveTopK,
      hasContext,
      fullContextText,
      sources,
    } = await this.prepareGroundedContext({
      organizationId,
      question,
      topK,
      scoreThreshold,
      conversationContext,
      documentIds,
    });

    // Handle case where no relevant documents/chunks exist
    if (!hasContext) {
      try {
        await auditRepo.log({
          organizationId,
          actorId: userId || null,
          action: 'RAG_QUERY',
          resourceId: null,
          metadata: {
            questionLength: trimmedQuestion.length,
            chunksRetrieved: 0,
            hasAnswer: false,
            hasConversationContext: !!(conversationContext && conversationContext.length > 0),
          },
        });
      } catch (logErr) {
        console.warn('Audit logging warning:', logErr.message);
      }

      return {
        answer: NO_CONTEXT_ANSWER,
        sources: [],
        retrieval: {
          topK: effectiveTopK,
          returnedChunks: 0,
        },
      };
    }

    // Step 5: Generate grounded answer via the LLM provider (Cloudflare Workers AI)
    let answer;
    try {
      answer = await llmService.generateAnswer({
        userQuestion: trimmedQuestion,
        contextText: fullContextText,
      });
    } catch (llmErr) {
      logger.warn('LLM generation failed', { error: llmErr });
      if (usageGuard.isQuotaError(llmErr)) throw usageGuard.quotaError(); // audit RAG-07
      throw new AppError('The AI generation service is temporarily unavailable. Please try again.', 503);
    }

    // Step 6: Audit log
    try {
      await auditRepo.log({
        organizationId,
        actorId: userId || null,
        action: 'RAG_QUERY',
        resourceId: null,
        metadata: {
          questionLength: trimmedQuestion.length,
          chunksRetrieved: sources.length,
          hasAnswer: true,
          hasConversationContext: !!(conversationContext && conversationContext.length > 0),
        },
      });
    } catch (logErr) {
      console.warn('Audit logging warning:', logErr.message);
    }

    // Step 7: Return clean response with structured citations
    return {
      answer,
      sources: sources.map(s => ({
        documentId: s.documentId,
        chunkId: s.chunkId,
        documentName: s.documentName,
        chunkIndex: s.chunkIndex,
        pageStart: s.pageStart,
        pageEnd: s.pageEnd,
        score: s.score,
      })),
      retrieval: {
        topK: effectiveTopK,
        returnedChunks: sources.length,
      },
    };
  }
}

module.exports = require('../observability/instrument').instrumentRag(new RagService());
module.exports.NO_CONTEXT_ANSWER = NO_CONTEXT_ANSWER;

/**
 * Audit RAG-01: true when the answer is one of the fixed "the documents do not say" sentences
 * (the model is told to use EMPTY_ANSWER verbatim). Such an answer used no source, so it is
 * stored and shown without citations. Exact match after trivial normalisation only: a real
 * answer that merely mentions something "not provided" is never affected.
 */
const normaliseAnswer = (text) => String(text || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s+/g, ' ').replace(/[.!]+$/, '').toLowerCase();
const NO_ANSWERS = new Set([NO_CONTEXT_ANSWER, require('../ai/providers/cloudflare-llm.provider').EMPTY_ANSWER].map(normaliseAnswer));
module.exports.isNoAnswer = (text) => NO_ANSWERS.has(normaliseAnswer(text));
