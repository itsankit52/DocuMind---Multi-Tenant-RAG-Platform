/**
 * Phase 6: a long conversation is read one page at a time (?limit=&before=), newest first, and the
 * dashboard's document summary counts every document of the tenant. Real PostgreSQL.
 */
const request = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const h = require('../streaming/stream.helpers');

const TOTAL = 25;
let org;
let other;
let convId;
let ids; // message ids, oldest first

const get = (url, user = org.users.member, orgId = org.orgId) => request(app).get(url)
  .set('Authorization', `Bearer ${user.token}`).set('X-Organization-Id', orgId);
const page = async (query = '', ...as) => (await get(`/api/conversations/${convId}${query}`, ...as).expect(200)).body.data;
const addConversation = async () => (await pool.query(
  'INSERT INTO conversations (organization_id, user_id, title) VALUES ($1, $2, $3) RETURNING id', [org.orgId, org.users.member.id, 'c'])).rows[0].id;
const addDocument = async (o, status, size, deleted = false) => (await pool.query(
  `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status, deleted_at)
   VALUES ($1, $2, 'd.pdf', 'd.pdf', 'application/pdf', $3, gen_random_uuid()::text, $4, CASE WHEN $5 THEN now() END) RETURNING id`,
  [o.orgId, o.users.admin.id, size, status, deleted])).rows[0].id;

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('p6a', ['admin', 'member', 'viewer']);
  other = await h.createOrgWithUsers('p6b', ['admin']);
  convId = await addConversation();
  // Three messages share each timestamp, so pages have to break ties by id
  await pool.query(
    `INSERT INTO messages (conversation_id, organization_id, role, content, created_at)
     SELECT $1, $2, CASE WHEN g % 2 = 0 THEN 'user' ELSE 'assistant' END, 'm' || g, '2026-01-01'::timestamptz + (g / 3) * interval '1 microsecond'
       FROM generate_series(0, $3 - 1) g`, [convId, org.orgId, TOTAL]);
  ids = (await pool.query('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY created_at, id', [convId])).rows.map(r => r.id);
  const doc = await addDocument(org, 'ready', 1000);
  await pool.query(
    `INSERT INTO citations (message_id, organization_id, document_id, document_name, chunk_index, relevance_score)
     SELECT unnest($1::uuid[]), $2, $3, 'd.pdf', 0, 0.9`, [ids, org.orgId, doc]);
});
afterAll(async () => { await h.truncateAll(); await pool.end(); });

test('without parameters the whole history is returned, as before', async () => {
  const data = await page();
  expect(data.messages.map(m => m.id)).toEqual(ids);
  expect(data.messages.every(m => m.citations.length === 1)).toBe(true);
  expect(data.hasMore).toBe(false);
});

test('pages join up to the whole history: nothing missing, repeated or out of order', async () => {
  let seen = [];
  const more = [];
  for (let query = '?limit=10'; query;) {
    const data = await page(query);
    seen = [...data.messages, ...seen];
    more.push(data.hasMore);
    query = data.hasMore ? `?limit=10&before=${data.messages[0].id}` : null;
  }
  expect(seen.map(m => m.id)).toEqual(ids);
  expect(seen.every(m => m.citations.length === 1)).toBe(true);
  expect(more).toEqual([true, true, false]);
});

test('a page of exactly the remaining messages is the last one', async () => {
  expect((await page(`?limit=${TOTAL}`)).hasMore).toBe(false);
  expect((await page(`?limit=5&before=${ids[5]}`))).toMatchObject({ hasMore: false, messages: ids.slice(0, 5).map(id => ({ id })) });
  expect((await page(`?before=${ids[0]}`)).messages).toEqual([]);
});

test('a message of another conversation is not a usable position', async () => {
  const conv2 = await addConversation();
  const { rows: [m] } = await pool.query(
    "INSERT INTO messages (conversation_id, organization_id, role, content) VALUES ($1, $2, 'user', 'x') RETURNING id", [conv2, org.orgId]);
  expect((await page(`?limit=10&before=${m.id}`)).messages).toEqual([]);
});

test('colleagues and other organizations still get 404', async () => {
  await get(`/api/conversations/${convId}?limit=10`, org.users.admin).expect(404);
  await get(`/api/conversations/${convId}?limit=10&before=${ids[9]}`, other.users.admin, other.orgId).expect(404);
});

test.each(['?limit=0', '?limit=101', '?limit=abc', '?limit=2.5', '?before=1', '?limit=5&limit=6', "?before=' OR 1=1"])('%s is refused', async (query) => {
  await get(`/api/conversations/${convId}${encodeURI(query)}`).expect(400);
});

test('the document summary covers every document of this organization only', async () => {
  for (const [status, size] of [['ready', 2000], ['failed', 30], ['uploading', 1], ['uploaded', 1], ['processing', 1]]) await addDocument(org, status, size);
  await addDocument(org, 'ready', 5000, true); // deleted
  await addDocument(other, 'ready', 7);
  const summary = async (...as) => (await get('/api/documents/summary', ...as).expect(200)).body.data.summary;
  expect(await summary(org.users.viewer)).toEqual({ total: 6, ready: 2, processing: 3, failed: 1, bytes: 3033 });
  expect(await summary(other.users.admin, other.orgId)).toEqual({ total: 1, ready: 1, processing: 0, failed: 0, bytes: 7 });
  await request(app).get('/api/documents/summary').expect(401);
});
