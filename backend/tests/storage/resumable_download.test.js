/**
 * Phase 3: a download that is dropped or stalls continues from the last byte received.
 * Part 1 uses a local HTTP server that misbehaves on demand; part 2 uses the real MinIO client and
 * server through a TCP proxy that cuts the connection.
 */
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const Minio = require('minio');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const { downloadToBuffer } = require('../../src/storage/resumable-download');

const FILE = crypto.randomBytes(300000);
const SHA = crypto.createHash('sha256').update(FILE).digest('hex');
const FAST = { baseDelayMs: 1, idleTimeoutMs: 1000 };
const listen = server => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

describe('downloadToBuffer', () => {
  let server;
  let port;
  let script; // one entry per request: { send, then: 'drop' | 'hang' | 'end', headers, status, file }
  let offsets;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const offset = Number((/^bytes=(\d+)-$/.exec(req.headers.range || '') || [0, 0])[1]);
      offsets.push(offset);
      const step = script.shift() || {};
      if (step.then === 'refuse') { req.socket.destroy(); return; }
      if (step.then === 'silent') return;
      const file = step.file || FILE;
      const rest = file.subarray(offset);
      res.writeHead(offset ? 206 : 200, {
        'content-length': rest.length, etag: '"v1"',
        ...(offset ? { 'content-range': `bytes ${offset}-${file.length - 1}/${file.length}` } : {}),
        ...step.headers,
      });
      if (!step.then) { res.end(rest); return; }
      res.write(rest.subarray(0, step.send), () => { if (step.then === 'drop') setTimeout(() => res.destroy(), 20); });
    });
    port = await listen(server);
  });
  afterAll(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  beforeEach(() => { offsets = []; script = []; });

  const open = offset => new Promise((resolve, reject) => {
    http.get({ port, host: '127.0.0.1', agent: false, headers: offset ? { range: `bytes=${offset}-` } : {} }, resolve).on('error', reject);
  });
  const download = (options = {}) => downloadToBuffer(open, { ...FAST, sha256: SHA, ...options });

  test('an undisturbed download is one request', async () => {
    const onResume = jest.fn();
    expect((await download({ onResume })).equals(FILE)).toBe(true);
    expect(offsets).toEqual([0]);
    expect(onResume).not.toHaveBeenCalled();
  });

  test('drops: continues from the last byte and returns the identical file', async () => {
    script = [{ send: 100000, then: 'drop' }, { send: 50000, then: 'drop' }];
    const onResume = jest.fn();
    expect((await download({ onResume })).equals(FILE)).toBe(true);
    expect(offsets).toEqual([0, 100000, 150000]);
    expect(onResume.mock.calls.map(c => c[0])).toEqual([
      { resumes: 1, received: 100000, total: FILE.length, code: 'ECONNRESET' },
      { resumes: 2, received: 150000, total: FILE.length, code: 'ECONNRESET' },
    ]);
  });

  test('a connection that goes silent, before or during the file, is replaced', async () => {
    script = [{ then: 'silent' }, { send: 100000, then: 'hang' }];
    expect((await download({ idleTimeoutMs: 150 })).equals(FILE)).toBe(true);
    expect(offsets).toEqual([0, 0, 100000]);
  });

  test('gives up after 5 tries in a row without new data, with the original error', async () => {
    script = Array.from({ length: 20 }, () => ({ then: 'refuse' }));
    await expect(download()).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(offsets).toHaveLength(5);
  });

  test('progress resets that limit', async () => {
    script = Array.from({ length: 12 }, () => ({ send: 20000, then: 'drop' }));
    expect((await download()).equals(FILE)).toBe(true);
    expect(offsets).toHaveLength(13);
  });

  test('starts no further try after the deadline', async () => {
    script = [{ send: 1000, then: 'drop' }, { send: 1000, then: 'drop' }];
    await expect(download({ deadlineMs: 0 })).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(offsets).toEqual([0]);
  });

  test('errors that are not network errors are thrown at once, unchanged', async () => {
    const denied = Object.assign(new Error('Access Denied.'), { code: 'AccessDenied' });
    const failing = jest.fn().mockRejectedValue(denied);
    await expect(downloadToBuffer(failing, FAST)).rejects.toBe(denied);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['the file changed (ETag)', { headers: { etag: '"v2"' } }, /changed during the download/],
    ['the range was ignored', { headers: { 'content-range': '' } }, /did not return the requested part/],
    ['another range was sent', { headers: { 'content-range': `bytes 5-${FILE.length - 1}/${FILE.length}` } }, /did not return the requested part/],
    ['the content differs', { file: Buffer.concat([FILE.subarray(0, 200000), crypto.randomBytes(100000)]) }, /recorded checksum/],
  ])('never returns a wrongly assembled file: %s', async (_label, second, message) => {
    script = [{ send: 100000, then: 'drop' }, second];
    await expect(download()).rejects.toThrow(message);
  });
});

describe('minioService.downloadObject with real storage', () => {
  const key = `resume-test/${crypto.randomUUID()}.bin`;
  let proxy;
  let cuts; // bytes to let through per connection before cutting it
  let connections;
  let savedClient;
  const openSockets = new Set();

  beforeAll(async () => {
    await minioService.ensureBucketExists();
    await minioService.uploadObject(key, FILE, 'application/octet-stream');
    const region = await minioService.client.getBucketRegionAsync(env.MINIO_BUCKET);
    proxy = net.createServer((socket) => {
      connections += 1;
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
      let left = cuts.length ? cuts.shift() : Infinity;
      const upstream = net.connect(env.MINIO_PORT, env.MINIO_ENDPOINT);
      const close = () => { socket.destroy(); upstream.destroy(); };
      socket.on('error', close).on('close', close).pipe(upstream);
      upstream.on('error', close).on('close', close).on('data', (d) => {
        if (left <= 0) return;
        const part = d.subarray(0, left);
        left -= part.length;
        socket.write(part, () => { if (left <= 0) setTimeout(close, 20); });
      });
    });
    savedClient = minioService.client;
    minioService.client = new Minio.Client({
      endPoint: '127.0.0.1', port: await listen(proxy), useSSL: false, region,
      accessKey: env.MINIO_ACCESS_KEY, secretKey: env.MINIO_SECRET_KEY,
    });
  });
  afterAll(async () => {
    if (savedClient) minioService.client = savedClient;
    await minioService.deleteObject(key);
    // proxy.close() waits for kept-alive connections, longer than the hook's time limit
    for (const socket of openSockets) socket.destroy();
    await new Promise((resolve) => { proxy.close(resolve); });
  });
  beforeEach(() => { connections = 0; cuts = []; });

  test('the connection is cut twice: the file is complete and identical', async () => {
    cuts = [120000, 80000];
    const seen = [];
    const buffer = await minioService.downloadObject(key, { ...FAST, sha256: SHA, onResume: i => seen.push(i) });
    expect(buffer.equals(FILE)).toBe(true);
    expect(connections).toBe(3);
    expect(seen.map(i => i.resumes)).toEqual([1, 2]);
    expect(seen[1].received).toBeGreaterThan(seen[0].received);
  });

  test('a missing object fails at once', async () => {
    const onResume = jest.fn();
    await expect(minioService.downloadObject(`${key}-missing`, { ...FAST, onResume })).rejects.toMatchObject({ code: 'NoSuchKey' });
    expect(onResume).not.toHaveBeenCalled();
  });
});
