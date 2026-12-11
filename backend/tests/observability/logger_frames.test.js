/**
 * Audit INF-07: logged errors say where they came from (stack frames), but never repeat the
 * message line of the stack, which can contain user data.
 */
const logger = require('../../src/observability/logger');

test('an Error field carries up to six "at …" frames and no message text', () => {
  const err = new Error('could not reach user alice@example.com with token=abc');
  const out = logger.sanitize({ error: err });
  expect(out.error.type).toBe('Error');
  expect(Array.isArray(out.error.frames)).toBe(true);
  expect(out.error.frames.length).toBeGreaterThan(0);
  expect(out.error.frames.length).toBeLessThanOrEqual(6);
  expect(out.error.frames.every(f => f.startsWith('at '))).toBe(true);
  expect(out.error.frames.join('\n')).not.toMatch(/alice@example\.com|token=abc/);
  expect(out.error.frames[0]).toContain('logger_frames.test.js'); // points at the throw site
});

test('an error without a stack has no frames field', () => {
  const err = new Error('x');
  err.stack = undefined;
  expect(logger.sanitize(err)).toEqual({ type: 'Error', message: 'x', code: undefined, frames: undefined });
});

test('the written JSON line includes the frames', () => {
  const lines = [];
  logger.configure({ level: 'debug', write: (l) => lines.push(l) });
  try {
    logger.error('worker task failed', { error: new Error('boom') });
  } finally {
    logger.configure({ level: 'silent', write: (l) => process.stdout.write(`${l}\n`) });
  }
  const entry = JSON.parse(lines[0]);
  expect(entry.error.frames[0]).toMatch(/^at /);
});
