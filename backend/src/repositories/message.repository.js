/**
 * Message Repository
 * All methods accept a pg client operating within a withTenantTransaction context.
 * RLS on the messages table enforces organization_id isolation automatically.
 *
 * Role enforcement:
 *   - role must be 'user' or 'assistant' (enforced by DB CHECK constraint too)
 *   - user_id is set for 'user' messages, NULL for 'assistant' messages
 *   - idempotency_key is set on 'user' messages to prevent duplicate submissions
 */

/**
 * Persist a single message.
 *
 * @param {object} client - Tenant transaction client
 * @param {object} params
 * @param {string} params.conversationId
 * @param {string} params.organizationId  - Must come from tenant context, never client input
 * @param {string|null} params.userId     - NULL for assistant messages
 * @param {'user'|'assistant'} params.role
 * @param {string} params.content
 * @param {string|null} params.idempotencyKey - Only for 'user' messages
 * @param {object|null} params.metadata
 * @returns {Promise<object>} Persisted message row
 */
async function createMessage(client, {
  conversationId,
  organizationId,
  userId = null,
  role,
  content,
  idempotencyKey = null,
  metadata = null,
}) {
  const { rows } = await client.query(
    `INSERT INTO messages
       (conversation_id, organization_id, user_id, role, content, idempotency_key, metadata, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     RETURNING *`,
    [
      conversationId,
      organizationId,
      userId,
      role,
      content,
      idempotencyKey || null,
      metadata ? JSON.stringify(metadata) : null,
    ],
  );
  return rows[0];
}

/**
 * Audit MT-02: RLS isolates organizations, not people, so every read here also requires the
 * conversation's owner. A caller that forgets the ownership check gets nothing back.
 */
function ownerOf(userId) {
  if (typeof userId !== 'string' || !userId) throw new Error('message reads require the owning userId');
  return userId;
}
const OWNED = 'EXISTS (SELECT 1 FROM conversations cv WHERE cv.id = messages.conversation_id AND cv.user_id = $2)';

/**
 * Messages of one of the user's conversations, oldest first.
 *
 * @param {object} client
 * @param {string} conversationId
 * @param {object} opts
 * @param {string} opts.userId     - Owner of the conversation (required)
 * @param {number} [opts.limit]    - Only the N most recent messages (context window, history pages)
 * @param {string} [opts.before]   - With limit: only messages older than this message of the conversation
 * @returns {Promise<Array>}
 */
async function getConversationMessages(client, conversationId, { limit, before, userId } = {}) {
  const owner = ownerOf(userId);
  if (limit && limit > 0) {
    // Return the N most recent messages, but in ascending order for display
    const { rows } = await client.query(
      `SELECT * FROM (
         SELECT * FROM messages
         WHERE conversation_id = $1 AND ${OWNED}
         ${before ? 'AND (created_at, id) < (SELECT b.created_at, b.id FROM messages b WHERE b.id = $4 AND b.conversation_id = $1)' : ''}
         ORDER BY created_at DESC, id DESC
         LIMIT $3
       ) sub
       ORDER BY created_at ASC, id ASC`,
      before ? [conversationId, owner, limit, before] : [conversationId, owner, limit],
    );
    return rows;
  }

  const { rows } = await client.query(
    `SELECT * FROM messages
     WHERE conversation_id = $1 AND ${OWNED}
     ORDER BY created_at ASC, id ASC`,
    [conversationId, owner],
  );
  return rows;
}

/**
 * The message with this idempotency key in one of the user's conversations, or null.
 * Used to detect duplicate submissions.
 */
async function findByIdempotencyKey(client, conversationId, idempotencyKey, userId) {
  const { rows } = await client.query(
    `SELECT * FROM messages
     WHERE conversation_id = $1 AND ${OWNED}
       AND idempotency_key = $3
     LIMIT 1`,
    [conversationId, ownerOf(userId), idempotencyKey],
  );
  return rows[0] || null;
}

module.exports = {
  createMessage,
  getConversationMessages,
  findByIdempotencyKey,
};
