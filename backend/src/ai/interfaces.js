/**
 * Provider contracts used by the rest of the backend. Services depend only on these methods,
 * never on Cloudflare-specific details.
 *
 * @typedef {object} LLMProvider
 * @property {string} model
 * @property {string} defaultSystemPrompt
 * @property {(params: {userQuestion: string, contextText: string, systemPrompt?: string, temperature?: number}) => Promise<string>} generateAnswer
 * @property {(params: {userQuestion: string, contextText: string, systemPrompt?: string, temperature?: number,
 *   signal?: AbortSignal, onToken?: (text: string) => void}) => Promise<{fullAnswer: string, finishReason: 'stop'|'length'}>} generateStream
 *   Rejects with an Error named 'AbortError' when `signal` aborts.
 * @property {(params: {systemPrompt: string, userPrompt: string, maxTokens: number, timeoutMs: number}) => Promise<string>} complete
 * @property {() => Promise<{status: 'healthy'|'unhealthy', error?: string}>} healthCheck
 *
 * @typedef {object} EmbeddingProvider
 * @property {string} model
 * @property {string} version - identifies the vector space (model + options); stored with every vector
 * @property {number} dimension
 * @property {(text: string) => Promise<number[]>} embedText
 * @property {(texts: string[]) => Promise<number[][]>} embedTexts - same order as input
 * @property {(text: unknown) => string} validateInput
 * @property {(vector: unknown) => number[]} validateEmbedding
 * @property {() => Promise<{status: 'healthy'|'unhealthy', error?: string}>} healthCheck
 */

const LLM_METHODS = ['generateAnswer', 'generateStream', 'complete', 'healthCheck'];
const EMBEDDING_METHODS = ['embedText', 'embedTexts', 'validateInput', 'validateEmbedding', 'healthCheck'];

function assertImplements(provider, methods, name) {
  const missing = methods.filter(m => typeof provider[m] !== 'function');
  if (missing.length > 0) {
    throw new Error(`${name} provider is missing required method(s): ${missing.join(', ')}`);
  }
  return provider;
}

module.exports = {
  assertLLMProvider: (p) => assertImplements(p, LLM_METHODS, 'LLM'),
  assertEmbeddingProvider: (p) => assertImplements(p, EMBEDDING_METHODS, 'Embedding'),
};
