/**
 * Phase 4: Render runs the API as one file (npm run build:api, Dockerfile.api). Builds it exactly
 * as the image does, starts it against documind_test and checks what bundling could break: finding
 * the migrations folder, the native argon2 addon, and the main dependencies' clients.
 */
const http = require('http');
const path = require('path');
const { execSync, spawn } = require('child_process');
const supertest = require('supertest');
const { pool } = require('../../src/db');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

jest.setTimeout(90000);
const ROOT = path.join(__dirname, '..', '..');
const port = 43000 + Math.floor(Math.random() * 2000);
let child;

const request = (method, url, body) => new Promise((resolve) => {
  const payload = body ? JSON.stringify(body) : undefined;
  const req = http.request({ host: '127.0.0.1', port, path: url, method, timeout: 15000,
    headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, (res) => {
    let text = '';
    res.on('data', (d) => { text += d; });
    res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json }); });
  });
  req.on('error', () => resolve({ status: null }));
  req.on('timeout', () => { req.destroy(); });
  req.end(payload);
});

beforeAll(async () => {
  execSync('npm run build:api', { cwd: ROOT, stdio: 'pipe' });
  child = spawn(process.execPath, ['dist/api/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
  const started = Date.now();
  while (Date.now() - started < 30000 && child.exitCode === null) {
    if ((await request('GET', '/health/live')).status === 200) return;
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`the bundled API did not start (exit code ${child.exitCode})`);
});
afterAll(async () => {
  await pool.end();
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((r) => { child.once('exit', r); setTimeout(r, 5000); });
  if (child.exitCode === null) child.kill('SIGKILL');
});

test('reaches the database, finds its migrations and connects to Redis, storage and Qdrant', async () => {
  const { json } = await request('GET', '/health/ready');
  for (const name of ['postgres', 'schema', 'redis', 'minio', 'qdrant']) {
    expect({ name, status: json.checks[name].status }).toEqual({ name, status: 'up' });
  }
});

test('answers validation, authentication and password checks normally', async () => {
  expect((await request('GET', '/api/auth/me')).status).toBe(401);
  expect((await request('POST', '/api/auth/login', { email: 'not-an-email' })).status).toBe(400);
  // argon2 runs for an unknown account too (constant-time answer)
  expect((await request('POST', '/api/auth/login', { email: 'nobody@example.com', password: 'Wrong-password-1' })).status).toBe(401);
});

test('uploads a document, queues its job and streams an answer', async () => {
  await h.truncateAll();
  const org = await h.createOrgWithUsers('bundle', ['admin']);
  const api = supertest(`http://127.0.0.1:${port}`);
  const as = req => req.set('Authorization', `Bearer ${org.users.admin.token}`).set('X-Organization-Id', org.orgId);

  const upload = await as(api.post('/api/documents')).attach('file', await createTestPdf(['Employees get 24 days of leave.']), 'leave.pdf');
  expect(upload.status).toBe(201);
  const { id } = upload.body.data.document;
  const file = await as(api.get(`/api/documents/${id}/download`)).buffer().parse((res, done) => {
    const parts = [];
    res.on('data', d => parts.push(d)).on('end', () => done(null, Buffer.concat(parts)));
  });
  expect(file.body.subarray(0, 4).toString()).toBe('%PDF');
  const { rows: [event] } = await pool.query('SELECT * FROM outbox_events WHERE aggregate_id = $1', [id]);
  expect(event).toMatchObject({ status: 'published' }); // RabbitMQ confirmed the job

  const conv = await as(api.post('/api/conversations')).send({ title: 'Leave' });
  expect(conv.status).toBe(201);
  const chat = await as(api.post(`/api/conversations/${conv.body.data.conversation.id}/messages/stream`)).send({ content: 'How much leave?' });
  expect(chat.headers['content-type']).toContain('text/event-stream');
  expect(chat.text).toMatch(/event: start[\s\S]*event: done/);
  await h.truncateAll();
});
