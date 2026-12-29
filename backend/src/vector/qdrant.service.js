/**
 * Qdrant Vector Store Service
 * Dedicated service for interacting with Qdrant Vector Database via HTTP REST API.
 * Enforces strict multi-tenant isolation and deterministic point IDs.
 */

const { Agent } = require('undici');
const env = require('../config/env');
const { iterateUpsertBatches, resolveBatchLimits } = require('./upsert-batches');

/**
 * Connection pool for Qdrant. fetch's default pool drops a connection after ~4 s idle, so with
 * Qdrant Cloud in another region nearly every request paid a new TCP + TLS handshake (measured:
 * ~860 ms per search after 10 s idle vs ~200 ms on a reused connection). Qdrant Cloud sends no
 * Keep-Alive hint and was measured keeping idle connections for at least 90 s, so idle connections
 * are kept for 75 s: the readiness check (Qdrant result cached 60 s) then keeps one warm. A server
 * hint, if one is ever sent, is honoured up to 120 s. A connection the server closed in the
 * meantime is covered by the single retry in _request.
 * TLS settings are the defaults (certificate verification on); no credentials live in the pool.
 */
const POOL_OPTIONS = Object.freeze({
  connections: 8, // per origin; API and worker issue few concurrent Qdrant calls
  keepAliveTimeout: 75000,
  keepAliveMaxTimeout: 120000,
  connect: { timeout: 10000 },
});

class QdrantService {
  constructor(config = {}) {
    this.baseUrl = config.baseUrl || env.QDRANT_URL || 'http://localhost:6333';
    this.collectionName = config.collectionName || env.QDRANT_COLLECTION || 'documind_chunks';
    this.apiKey = config.apiKey !== undefined ? config.apiKey : (env.QDRANT_API_KEY || '');
    this.dimension = config.dimension || env.CLOUDFLARE_EMBEDDING_DIMENSION;
    // collection|version pairs already verified by ensureCollection in this process
    this._verifiedCollections = new Set();
    // Creating the pool opens nothing; connections are made on the first request.
    this.dispatcher = config.dispatcher || new Agent(POOL_OPTIONS);
    this.lastResponseAt = 0; // read by qdrant-warmer.js
    // Upsert request bounds (P1-5); validated here so a bad value fails at construction.
    this.upsertBatchLimits = resolveBatchLimits({ maxBytes: config.upsertBatchMaxBytes, maxPoints: config.upsertBatchMaxPoints });
  }

  /** Close pooled connections (graceful shutdown). Waits for in-flight requests. */
  async close() {
    if (this.dispatcher && !this.dispatcher.closed) await this.dispatcher.close();
  }

  /** True when a Qdrant error means "this collection does not exist". */
  isMissingCollectionError(err) {
    const message = (err && err.message) || '';
    return /\(404\)/.test(message) && /not found|doesn't exist|does not exist/i.test(message);
  }

  /**
   * Helper to execute HTTP requests to Qdrant REST API.
   */
  async _request(path, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      ...(this.apiKey ? { 'api-key': this.apiKey } : {}),
      ...(options.headers || {}),
    };

    // Qdrant may close an idle pooled connection just as it is reused, failing the request
    // before it is processed. All operations here are idempotent
    // (deterministic point IDs), so one immediate retry on a network-level error is safe.
    let response;
    for (let attempt = 1; ; attempt++) {
      try {
        const timeout = AbortSignal.timeout(env.QDRANT_TIMEOUT_MS);
        response = await fetch(url, {
          ...options,
          headers,
          dispatcher: this.dispatcher,
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        });
        break;
      } catch (networkErr) {
        if (attempt >= 2 || (options.signal && options.signal.aborted)) {
          throw new Error(`Qdrant connection error: ${networkErr.message}`);
        }
      }
    }

    const text = await response.text();
    this.lastResponseAt = Date.now();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }

    if (!response.ok) {
      const errMsg = data?.status?.error || data?.message || text || response.statusText;
      throw new Error(`Qdrant API error (${response.status}): ${errMsg}`);
    }

    return data;
  }

  /**
   * Health check for Qdrant service.
   */
  async healthCheck() {
    try {
      const res = await this._request('/healthz', { method: 'GET' });
      return { status: 'healthy', data: res };
    } catch (err) {
      return { status: 'unhealthy', error: err.message };
    }
  }

  /**
   * Check if a collection exists.
   */
  async collectionExists(collectionName = this.collectionName) {
    try {
      const res = await this._request(`/collections/${collectionName}`, { method: 'GET' });
      return res?.result?.status !== undefined;
    } catch (err) {
      if (err.message.includes('404') || err.message.includes('Not found') || err.message.includes('doesn\'t exist')) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Ensure the collection exists with the specified dimension and distance metric.
   *
   * With `embeddingVersion` it also guarantees the collection only ever holds vectors from that
   * embedding model/version: an existing collection with a different vector size, or containing
   * any point whose `embedding_version` differs (including legacy points without one), is
   * rejected with a permanent error instead of being mixed into. Verified once per process.
   */
  async ensureCollection(collectionName = this.collectionName, dimension = this.dimension, distance = 'Cosine', { embeddingVersion } = {}) {
    const cacheKey = `${collectionName}|${dimension}|${embeddingVersion || ''}`;
    if (this._verifiedCollections.has(cacheKey)) return true;

    const exists = await this.collectionExists(collectionName);
    if (exists) {
      const info = await this.getCollectionInfo(collectionName);
      const vectors = info && info.config && info.config.params && info.config.params.vectors;
      const size = vectors && typeof vectors.size === 'number' ? vectors.size : null;
      if (size !== null && size !== dimension) {
        throw this._incompatible(`Qdrant collection '${collectionName}' has vector size ${size}, but the embedding model produces ${dimension}.`);
      }
      if (embeddingVersion) {
        const foreign = await this._request(`/collections/${collectionName}/points/scroll`, {
          method: 'POST',
          body: JSON.stringify({
            filter: { must_not: [{ key: 'embedding_version', match: { value: embeddingVersion } }] },
            limit: 1,
            with_payload: false,
            with_vector: false,
          }),
        });
        if (foreign && foreign.result && Array.isArray(foreign.result.points) && foreign.result.points.length > 0) {
          throw this._incompatible(
            `Qdrant collection '${collectionName}' contains vectors from a different embedding model/version; ` +
            `refusing to mix them with '${embeddingVersion}'. Point QDRANT_COLLECTION at a new versioned collection.`,
          );
        }
      }
    }
    if (!exists) {
      console.log(`[Qdrant] Creating collection '${collectionName}' with vector size ${dimension} (${distance})...`);
      await this._request(`/collections/${collectionName}`, {
        method: 'PUT',
        body: JSON.stringify({
          vectors: {
            size: dimension,
            distance: distance,
          },
        }),
      });

      console.log(`[Qdrant] Collection '${collectionName}' created successfully.`);
    }
    // Payload indexes for tenant-scoped filtering. Idempotent, and ensured on every verification
    // (audit WRK-04): they used to be created only together with the collection, so a transient
    // failure then left them missing for good. A failure now throws before the collection is
    // cached as verified, so the next job tries again.
    const indexed = ['organization_id', 'document_id', ...(embeddingVersion ? ['embedding_version'] : [])];
    for (const field of indexed) await this.createPayloadIndex(collectionName, field, 'keyword');
    this._verifiedCollections.add(cacheKey);
    return true;
  }

  _incompatible(message) {
    const err = new Error(message);
    err.name = 'IncompatibleCollectionError';
    err.permanent = true;
    return err;
  }

  /**
   * Create index on a payload field for efficient filtering.
   */
  async createPayloadIndex(collectionName, fieldName, fieldSchema = 'keyword') {
    try {
      // wait=true: "verified" must mean the index exists (Qdrant otherwise applies it later)
      await this._request(`/collections/${collectionName}/index?wait=true`, {
        method: 'PUT',
        body: JSON.stringify({
          field_name: fieldName,
          field_schema: fieldSchema,
        }),
      });
    } catch (err) {
      // An existing index is fine; anything else is a real failure (audit WRK-04: it was only
      // logged, leaving the index missing).
      if (!String(err && err.message).includes('already exists')) throw err;
    }
  }

  /**
   * Get collection details.
   */
  async getCollectionInfo(collectionName = this.collectionName) {
    const res = await this._request(`/collections/${collectionName}`, { method: 'GET' });
    return res.result;
  }

  /**
   * Upsert points into Qdrant collection.
   *
   * @param {string} collectionName
   * @param {Array<{id: string, vector: number[], payload: object}>} points
   */
  async upsertPoints(collectionName = this.collectionName, points = []) {
    if (!Array.isArray(points) || points.length === 0) {
      return { status: 'acknowledged', count: 0 };
    }

    // Validate points schema and mandatory tenant payload
    for (const point of points) {
      if (!point.id) {
        throw new Error('Each Qdrant point must have a unique deterministic ID (UUID).');
      }
      if (!Array.isArray(point.vector) || point.vector.length === 0) {
        throw new Error(`Point ${point.id} has invalid or empty vector.`);
      }
      if (!point.payload || !point.payload.organization_id) {
        throw new Error(`Point ${point.id} is missing mandatory organization_id payload for tenant isolation.`);
      }
      if (!point.payload.document_id) {
        throw new Error(`Point ${point.id} is missing mandatory document_id payload.`);
      }
      if (!point.payload.chunk_id) {
        throw new Error(`Point ${point.id} is missing mandatory chunk_id payload.`);
      }
    }

    // Bounded batches (P1-5), sent strictly one after another in input order, each with
    // wait=true. Every point was validated above, so a validation error never leaves a partial
    // write. A failed batch rejects with the original error and stops the loop: the caller's
    // existing failure path handles it (the processing transaction rolls back; the retry's
    // deleteByDocument, or the permanent-failure cleanup, removes points already written).
    // Re-sending a point ID overwrites it (upsert), so retries never duplicate points.
    let res;
    let batches = 0;
    let bytes = 0;
    let maxBatchBytes = 0;
    for (const batch of iterateUpsertBatches(points, this.upsertBatchLimits)) {
      try {
        res = await this._request(`/collections/${collectionName}/points?wait=true`, {
          method: 'PUT',
          body: batch.body,
        });
      } catch (err) {
        // Diagnostics only; the message (used for retry classification) is unchanged.
        err.upsertBatchIndex = batches;
        err.upsertPointsWritten = batch.firstIndex;
        throw err;
      }
      batches += 1;
      bytes += batch.bytes;
      maxBatchBytes = Math.max(maxBatchBytes, batch.bytes);
    }

    return {
      status: res.status || 'ok',
      result: res.result,
      count: points.length,
      batches,
      bytes,
      maxBatchBytes,
    };
  }

  /**
   * Retrieve a specific point by ID from Qdrant.
   */
  async getPoint(collectionName = this.collectionName, pointId) {
    if (!pointId) return null;
    try {
      const res = await this._request(`/collections/${collectionName}/points/${pointId}`, {
        method: 'GET',
      });
      return res.result || null;
    } catch (err) {
      if (err.message.includes('404') || err.message.includes('Not found')) {
        return null;
      }
      throw err;
    }
  }

  /**
   * How many of `pointIds` exist in the collection (no payloads or vectors are transferred).
   * Used after a failed reprocess (audit DOC-01) to tell whether a ready document's vectors are
   * still the ones its committed chunks point to.
   */
  async countExistingPoints(collectionName = this.collectionName, pointIds = [], batchSize = 256) {
    let found = 0;
    for (let i = 0; i < pointIds.length; i += batchSize) {
      const res = await this._request(`/collections/${collectionName}/points`, {
        method: 'POST',
        body: JSON.stringify({ ids: pointIds.slice(i, i + batchSize), with_payload: false, with_vector: false }),
      });
      found += Array.isArray(res && res.result) ? res.result.length : 0;
    }
    return found;
  }

  /**
   * Delete specific point IDs from Qdrant.
   */
  async deletePoints(collectionName = this.collectionName, pointIds = []) {
    if (!pointIds || pointIds.length === 0) return { status: 'acknowledged' };
    const res = await this._request(`/collections/${collectionName}/points/delete?wait=true`, {
      method: 'POST',
      body: JSON.stringify({
        points: pointIds,
      }),
    });
    return res;
  }

  /**
   * Delete points belonging to a specific document under tenant isolation.
   *
   * @param {object} params - { organizationId, documentId, collectionName }
   */
  /**
   * Delete a document's vectors (tenant-scoped). exceptIds (audit DOC-05): keep these point ids,
   * i.e. delete only the stale vectors of a document whose current chunks are those ids.
   */
  async deleteByDocument({ organizationId, documentId, collectionName = this.collectionName, ignoreMissingCollection = false, exceptIds = null }) {
    if (!organizationId || !documentId) {
      throw new Error('organizationId and documentId are required to delete document vectors safely.');
    }

    const filter = {
      must: [
        { key: 'organization_id', match: { value: organizationId } },
        { key: 'document_id', match: { value: documentId } },
      ],
    };
    if (Array.isArray(exceptIds) && exceptIds.length > 0) filter.must_not = [{ has_id: exceptIds }];

    try {
      return await this._request(`/collections/${collectionName}/points/delete?wait=true`, {
        method: 'POST',
        body: JSON.stringify({ filter }),
      });
    } catch (err) {
      if (ignoreMissingCollection && this.isMissingCollectionError(err)) {
        return { status: 'acknowledged', result: null };
      }
      throw err;
    }
  }

  /**
   * Build tenant-safe filter ensuring organization_id is always strictly enforced.
   */
  buildTenantFilter(organizationId, additionalMust = []) {
    if (!organizationId) {
      throw new Error('Cannot build Qdrant filter without authoritative organizationId.');
    }

    return {
      must: [
        { key: 'organization_id', match: { value: organizationId } },
        ...(Array.isArray(additionalMust) ? additionalMust : []),
      ],
    };
  }

  /**
   * Search points in Qdrant with MANDATORY tenant isolation.
   *
   * @param {string} collectionName
   * @param {object} params - { vector, organizationId, limit, filter, withPayload, withVector }
   */
  async searchPoints(collectionName = this.collectionName, {
    vector,
    organizationId,
    limit = 10,
    filter = null,
    withPayload = true,
    withVector = false,
  }) {
    if (!organizationId) {
      throw new Error('Tenant isolation violation: organizationId is required for vector search.');
    }
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error('Query vector must be a non-empty array of numbers.');
    }

    // Combine user filter with mandatory organization_id filter
    const tenantFilter = this.buildTenantFilter(
      organizationId,
      filter?.must ? (Array.isArray(filter.must) ? filter.must : [filter.must]) : []
    );

    const body = {
      vector,
      limit,
      filter: tenantFilter,
      with_payload: withPayload,
      with_vector: withVector,
    };

    const res = await this._request(`/collections/${collectionName}/points/search`, {
      method: 'POST',
      body: JSON.stringify(body),
    });

    return res.result || [];
  }
}

module.exports = require('../observability/instrument').instrumentQdrant(new QdrantService());
