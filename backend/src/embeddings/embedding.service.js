/**
 * Embedding service singleton: the Cloudflare Workers AI embedding provider, instrumented.
 * Used by the worker (document chunks) and RAG retrieval (questions) so both always share the
 * same model and vector space. Contract: EmbeddingProvider in src/ai/interfaces.js.
 */

const { CloudflareEmbeddingProvider } = require('../ai/providers/cloudflare-embedding.provider');
const { assertEmbeddingProvider } = require('../ai/interfaces');
const { instrumentEmbeddings } = require('../observability/instrument');

module.exports = instrumentEmbeddings(assertEmbeddingProvider(new CloudflareEmbeddingProvider()));
