/**
 * Citation Repository
 * Persists source citations produced by the RAG pipeline against an assistant message.
 * All methods accept a pg client operating within a withTenantTransaction context.
 * RLS on the citations table enforces organization_id isolation automatically.
 *
 * Maps from RAG service source objects:
 *   { documentId, chunkId, documentName, chunkIndex, pageStart, score }
 * to citations table columns:
 *   { message_id, document_id, organization_id, chunk_id, chunk_index,
 *     document_name, page_number, relevance_score, created_at }
 *
 * Deliberately does NOT store:
 *   - raw embeddings
 *   - Qdrant internal payloads
 *   - system prompts or model configuration
 */

/**
 * Persist all citations for an assistant message in a single bulk INSERT.
 *
 * @param {object} client - Tenant transaction client
 * @param {object} params
 * @param {string} params.messageId      - The assistant message these citations belong to
 * @param {string} params.organizationId - Must come from tenant context
 * @param {Array}  params.sources        - RAG service sources array
 * @returns {Promise<Array>} Inserted citation rows
 */
async function createCitations(client, { messageId, organizationId, sources }) {
  // Audit DB-10: citations.document_id is NOT NULL, so a source without one is skipped here
  // instead of failing the whole assistant-message transaction.
  const usable = (sources || []).filter(s => s && s.documentId);
  if (usable.length === 0) return [];

  const valueRows = [];
  const params = [];
  let idx = 1;

  for (const source of usable) {
    valueRows.push(
      `($${idx++}::uuid, $${idx++}::uuid, $${idx++}::uuid, $${idx++}::uuid, $${idx++}::int, $${idx++}::varchar, $${idx++}::int, $${idx++}::double precision)`,
    );
    params.push(
      messageId,                                            // message_id
      source.documentId,                                   // document_id
      organizationId,                                      // organization_id
      source.chunkId || null,                              // chunk_id
      typeof source.chunkIndex === 'number'
        ? source.chunkIndex : 0,                           // chunk_index
      source.documentName || null,                         // document_name
      source.pageStart || null,                            // page_number (use pageStart)
      typeof source.score === 'number' ? source.score : null, // relevance_score
    );
  }

  // Retrieval reads Qdrant, which can briefly point at chunks the database no longer has (a
  // document being reprocessed or deleted while a question is answered). Such sources are
  // skipped instead of failing the foreign keys and losing the whole answer.
  const query = `
    INSERT INTO citations
      (message_id, document_id, organization_id, chunk_id,
       chunk_index, document_name, page_number, relevance_score, created_at)
    SELECT v.message_id, v.document_id, v.organization_id, v.chunk_id,
           v.chunk_index, v.document_name, v.page_number, v.relevance_score, now()
    FROM (VALUES ${valueRows.join(', ')})
      AS v(message_id, document_id, organization_id, chunk_id,
           chunk_index, document_name, page_number, relevance_score)
    WHERE (v.chunk_id IS NULL OR EXISTS (SELECT 1 FROM document_chunks c WHERE c.id = v.chunk_id))
      AND EXISTS (SELECT 1 FROM documents d WHERE d.id = v.document_id)
    RETURNING *
  `;

  const { rows } = await client.query(query, params);
  return rows;
}

/**
 * Retrieve all citations for a specific message.
 * Returns only safe display fields — no raw embeddings or internal payloads.
 */
/** Audit MT-02: citation reads also require the owner of the conversation. */
function ownerOf(userId) {
  if (typeof userId !== 'string' || !userId) throw new Error('citation reads require the owning userId');
  return userId;
}

async function getCitationsByMessageId(client, messageId, userId) {
  const { rows } = await client.query(
    `SELECT
       id,
       message_id,
       document_id,
       organization_id,
       chunk_id,
       chunk_index,
       document_name,
       page_number,
       relevance_score,
       created_at
     FROM citations
     WHERE message_id = $1
       AND EXISTS (SELECT 1 FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
                    WHERE m.id = citations.message_id AND cv.user_id = $2)
     ORDER BY relevance_score DESC NULLS LAST, chunk_index ASC`,
    [messageId, ownerOf(userId)],
  );
  return rows;
}

/**
 * Retrieve citations for all assistant messages in a conversation, or only for `messageIds`
 * (one page of its history).
 */
async function getCitationsByConversationId(client, conversationId, userId, messageIds = null) {
  const { rows } = await client.query(
    `SELECT
       c.id,
       c.message_id,
       c.document_id,
       c.chunk_id,
       c.chunk_index,
       c.document_name,
       c.page_number,
       c.relevance_score,
       c.created_at
     FROM citations c
     JOIN messages m ON m.id = c.message_id
     JOIN conversations cv ON cv.id = m.conversation_id
     WHERE m.conversation_id = $1 AND cv.user_id = $2${messageIds ? ' AND c.message_id = ANY($3::uuid[])' : ''}
     ORDER BY m.created_at ASC, c.relevance_score DESC NULLS LAST`,
    messageIds ? [conversationId, ownerOf(userId), messageIds] : [conversationId, ownerOf(userId)],
  );
  return rows;
}

module.exports = {
  createCitations,
  getCitationsByMessageId,
  getCitationsByConversationId,
};
