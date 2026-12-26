/**
 * Audit INF-10: the API binds its port even when the storage endpoint accepts connections but
 * never answers. The bucket check runs after the port is bound (it used to delay it by up to 10 s)
 * and still gives up after 10 s.
 * Spawns the real server against documind_test with MinIO pointed at a silent local socket.
 */
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

jest.setTimeout(60000);

let silent;
let child;
const sockets = new Set();

afterAll(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise(r => { child.once('exit', r); setTimeout(r, 5000); });
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  for (const s of sockets) s.destroy();
  if (silent) await new Promise(r => silent.close(r));
});

const live = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/health/live', timeout: 1000 }, (res) => { res.resume(); resolve(res.statusCode); });
  req.on('error', () => resolve(null));
  req.on('timeout', () => { req.destroy(); resolve(null); });
});

test('the server listens although the bucket check never gets an answer', async () => {
  silent = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); }); // accepts, never replies
  await new Promise(r => silent.listen(0, '127.0.0.1', r));
  const port = 41000 + Math.floor(Math.random() * 2000);

  let output = '';
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, PORT: String(port), MINIO_ENDPOINT: '127.0.0.1', MINIO_PORT: String(silent.address().port), MINIO_USE_SSL: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });

  const started = Date.now();
  let status = null;
  while (Date.now() - started < 25000 && status !== 200 && child.exitCode === null) {
    status = await live(port);
    if (status !== 200) await new Promise(r => setTimeout(r, 500));
  }
  expect({ status, exited: child.exitCode }).toEqual({ status: 200, exited: null });
  expect(sockets.size).toBeGreaterThan(0); // the check was started...
  expect(output).not.toMatch(/bucket initialization warning/); // ...and had not finished yet
  expect(output).not.toMatch(/Refusing to start/);
});
