/**
 * Audit DB-08: conversations with the same updated_at are paged in a stable order
 * (updated_at DESC, id DESC); none is repeated or skipped. Real API and PostgreSQL.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const h = require('../streaming/stream.helpers');

let org;
const ids = [];
beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('db08', ['member']);
  for (let i = 0; i < 5; i += 1) {
    const { rows: [c] } = await pool.query(
      "INSERT INTO conversations (organization_id, user_id, title, updated_at) VALUES ($1, $2, $3, '2026-01-01T00:00:00Z') RETURNING id",
      [org.orgId, org.users.member.id, `c${i}`]);
    ids.push(c.id);
  }
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

test('page size 2 over 5 conversations with one timestamp: each once, ordered by id descending', async () => {
  const seen = [];
  for (let page = 1; page <= 3; page += 1) {
    const res = await supertest(app).get(`/api/conversations?page=${page}&limit=2`)
      .set('Authorization', `Bearer ${org.users.member.token}`).set('X-Organization-Id', org.orgId);
    expect(res.status).toBe(200);
    seen.push(...res.body.data.conversations.map(c => c.id));
  }
  expect(seen).toEqual([...ids].sort().reverse());
});
