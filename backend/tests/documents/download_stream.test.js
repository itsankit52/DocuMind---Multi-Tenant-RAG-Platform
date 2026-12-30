/**
 * Audit BE-11: document downloads end cleanly when storage fails mid-transfer, and the storage
 * stream is destroyed when the client goes away (no hung response, no leaked socket).
 */
const http = require('http');
const { PassThrough } = require('stream');
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const documentService = require('../../src/documents/document.service');
const h = require('../streaming/stream.helpers');

let org;
const DOC_ID = '00000000-0000-4000-8000-000000000001';
const doc = { mime_type: 'application/pdf', original_name: 'x.pdf', file_size: 1000 };
const url = `/api/documents/${DOC_ID}/download`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('dl-stream', ['admin']);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await h.truncateAll();
  await require('../../src/queue/rabbitmq.service').close().catch(() => {});
  await pool.end();
});

const auth = (r) => r.set('Authorization', `Bearer ${org.users.admin.token}`).set('X-Organization-Id', org.orgId);

test('a storage error before any byte: 500 JSON error', async () => {
  const source = new PassThrough();
  // The clock starts when the route has asked for the file, not before the request is sent
  jest.spyOn(documentService, 'downloadDocument').mockImplementation(async () => {
    setTimeout(() => source.destroy(new Error('storage unavailable')), 20);
    return { stream: source, doc };
  });
  const res = await auth(supertest(app).get(url));
  expect(res.status).toBe(500);
  expect(res.body.message).toBe('Failed to stream file.');
});

test('a storage error mid-transfer ends the response instead of hanging', async () => {
  const source = new PassThrough();
  jest.spyOn(documentService, 'downloadDocument').mockResolvedValue({ stream: source, doc });
  setTimeout(() => { source.write(Buffer.alloc(100)); setTimeout(() => source.destroy(new Error('socket reset')), 30); }, 20);
  const outcome = await new Promise((resolve) => {
    auth(supertest(app).get(url)).timeout(5000).end((err) => resolve(err ? (err.timeout ? 'timeout' : 'aborted') : 'ended'));
  });
  expect(outcome).not.toBe('timeout'); // before: the response hung until a timeout
});

test('a client that disconnects destroys the storage stream', async () => {
  const source = new PassThrough();
  jest.spyOn(documentService, 'downloadDocument').mockResolvedValue({ stream: source, doc });
  const server = app.listen(0);
  try {
    await new Promise((resolve) => {
      const req = http.get({
        port: server.address().port, path: url,
        headers: { Authorization: `Bearer ${org.users.admin.token}`, 'X-Organization-Id': org.orgId },
      }, (res) => { res.once('data', () => req.destroy()); res.on('error', () => {}); resolve(); });
      req.on('error', () => {});
      setTimeout(() => source.write(Buffer.alloc(100)), 20);
    });
    for (let i = 0; i < 50 && !source.destroyed; i++) await sleep(20);
    expect(source.destroyed).toBe(true);
  } finally {
    await new Promise(r => server.close(r));
  }
});
