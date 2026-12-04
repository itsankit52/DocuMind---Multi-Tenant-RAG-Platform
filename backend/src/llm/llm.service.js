/**
 * LLM service singleton: the Cloudflare Workers AI text-generation provider, instrumented.
 * Consumers (RAG, chat streaming, health) depend only on the LLMProvider contract
 * (src/ai/interfaces.js): generateAnswer, generateStream, healthCheck.
 */

const { CloudflareLLMProvider } = require('../ai/providers/cloudflare-llm.provider');
const { assertLLMProvider } = require('../ai/interfaces');
const { instrumentLLM } = require('../observability/instrument');

module.exports = instrumentLLM(assertLLMProvider(new CloudflareLLMProvider()));
