/**
 * Cloudflare Workers AI embedding provider (document chunks and user questions).
 *
 * Request:  { text: string[] (≤ 100 items), pooling: 'cls' | 'mean' }
 * Response: { result: { shape: [n, dim], data: number[n][dim] } }
 *
 * `version` (model + pooling) identifies the vector space. It is stored with every vector
 * (Qdrant payload `embedding_version`, document_chunks.embedding_version) and used as a
 * retrieval filter, so vectors from different models/options are never compared.
 */

const env = require('../../config/env');
const { CloudflareAIClient, CloudflareAIError } = require('../cloudflare-client');

const MAX_BATCH_SIZE = 100; // Workers AI text-embedding array limit

class CloudflareEmbeddingProvider {
  constructor(config = {}) {
    this.client = config.client || new CloudflareAIClient(config.clientConfig);
    this.model = CloudflareAIClient.assertModelId(config.model || env.CLOUDFLARE_EMBEDDING_MODEL);
    this.dimension = config.dimension || env.CLOUDFLARE_EMBEDDING_DIMENSION;
    this.pooling = config.pooling || env.CLOUDFLARE_EMBEDDING_POOLING;
    this.batchSize = config.batchSize || env.CLOUDFLARE_EMBEDDING_BATCH_SIZE;
    this.concurrency = config.concurrency || env.CLOUDFLARE_EMBEDDING_CONCURRENCY;
    this.maxTextLength = config.maxTextLength || env.CLOUDFLARE_EMBEDDING_MAX_CHARS;
    if (!Number.isInteger(this.dimension) || this.dimension < 1) {
      throw new Error('CLOUDFLARE_EMBEDDING_DIMENSION must be a positive integer.');
    }
    if (!['cls', 'mean'].includes(this.pooling)) {
      throw new Error("CLOUDFLARE_EMBEDDING_POOLING must be 'cls' or 'mean'.");
    }
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > MAX_BATCH_SIZE) {
      throw new Error(`CLOUDFLARE_EMBEDDING_BATCH_SIZE must be between 1 and ${MAX_BATCH_SIZE}.`);
    }
  }

  /** Identifies the vector space produced by this provider. */
  get version() {
    return `${this.model}#${this.pooling}`;
  }

  async healthCheck() {
    return this.client.healthCheck([this.model]);
  }

  validateInput(text) {
    if (text === undefined || text === null) {
      throw new Error('Embedding input text must not be null or undefined.');
    }
    if (typeof text !== 'string') {
      throw new Error(`Embedding input must be a string, received ${typeof text}.`);
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      throw new Error('Embedding input text cannot be empty or whitespace only.');
    }
    if (trimmed.length > this.maxTextLength) {
      throw new Error(`Embedding input text exceeds maximum allowed size of ${this.maxTextLength} characters.`);
    }
    return trimmed;
  }

  validateEmbedding(embedding) {
    if (!Array.isArray(embedding)) {
      throw new Error('Embedding provider returned invalid embedding format: expected array.');
    }
    if (embedding.length === 0) {
      throw new Error('Embedding provider returned an empty embedding array.');
    }
    if (embedding.length !== this.dimension) {
      throw new Error(`Embedding dimension mismatch: expected ${this.dimension}, received ${embedding.length}.`);
    }
    for (let i = 0; i < embedding.length; i++) {
      if (typeof embedding[i] !== 'number' || !Number.isFinite(embedding[i])) {
        throw new Error(`Embedding array contains non-numeric value at index ${i}.`);
      }
    }
    return embedding;
  }

  /** One Workers AI call for ≤ batchSize already-validated texts. */
  async _embedBatch(texts) {
    const result = await this.client.run(this.model, { text: texts, pooling: this.pooling }, { operation: 'embedding' });
    const data = result && result.data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new CloudflareAIError(
        `Cloudflare Workers AI returned ${Array.isArray(data) ? data.length : 'no'} embeddings for ${texts.length} inputs.`,
        { kind: 'malformed' },
      );
    }
    if (Array.isArray(result.shape) && result.shape.length === 2 && Number(result.shape[1]) !== this.dimension) {
      throw new Error(`Embedding dimension mismatch: expected ${this.dimension}, received ${result.shape[1]}.`);
    }
    return data.map(vector => this.validateEmbedding(vector));
  }

  /** @returns {Promise<number[]>} */
  async embedText(text) {
    const [vector] = await this._embedBatch([this.validateInput(text)]);
    return vector;
  }

  /**
   * Embeds texts in batches of `batchSize`, `concurrency` batches at a time. Output order matches
   * input order. All inputs are validated before any request is sent.
   * @returns {Promise<number[][]>}
   */
  async embedTexts(texts, { concurrency = this.concurrency } = {}) {
    if (!Array.isArray(texts)) {
      throw new Error('embedTexts expects an array of strings.');
    }
    if (texts.length === 0) return [];
    const validated = texts.map(t => this.validateInput(t));

    const batches = [];
    for (let i = 0; i < validated.length; i += this.batchSize) {
      batches.push(validated.slice(i, i + this.batchSize));
    }
    const results = new Array(batches.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < batches.length && !failed) {
        const index = next++;
        try {
          results[index] = await this._embedBatch(batches[index]);
        } catch (err) {
          failed = true; // stop scheduling further batches (saves neurons on a doomed job)
          throw err;
        }
      }
    };
    const width = Math.max(1, Math.min(concurrency, batches.length));
    await Promise.all(Array.from({ length: width }, () => worker()));
    return results.flat();
  }
}

module.exports = { CloudflareEmbeddingProvider, MAX_BATCH_SIZE };
