/** Phase 4: at startup a failed connection is retried briefly; a missing migration never is. */
const { assertSchemaCurrentWithRetry } = require('../../src/db/schema-check');

const files = ['001_a.sql', '002_b.sql'];
const timeout = () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
const applied = (...names) => ({ rows: names.map(filename => ({ filename })) });
const check = db => assertSchemaCurrentWithRetry(db, { files, delayMs: 1 });

test('a connection that fails while the database wakes up is retried', async () => {
  const db = { query: jest.fn().mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout()).mockResolvedValue(applied(...files)) };
  await expect(check(db)).resolves.toBeUndefined();
  expect(db.query).toHaveBeenCalledTimes(3);
});

test('gives up with the original error after three attempts', async () => {
  const db = { query: jest.fn().mockRejectedValue(timeout()) };
  await expect(check(db)).rejects.toMatchObject({ code: 'ETIMEDOUT' });
  expect(db.query).toHaveBeenCalledTimes(3);
});

test('a missing migration refuses at once', async () => {
  const db = { query: jest.fn().mockResolvedValue(applied('001_a.sql')) };
  await expect(check(db)).rejects.toMatchObject({ code: 'SCHEMA_BEHIND', missing: ['002_b.sql'] });
  expect(db.query).toHaveBeenCalledTimes(1);
});
