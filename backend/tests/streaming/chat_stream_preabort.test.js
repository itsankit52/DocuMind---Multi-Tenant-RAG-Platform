/**
 * Audit BE-01: a client that disconnects during the pre-stream checks must not start retrieval,
 * and a retrieval failure after the abort must not become an unhandled rejection (which ends the
 * API process and every other tenant's stream). Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const chatStreamService = require('../../src/conversations/chat-stream.service');
const ragService = require('../../src/rag/rag.service');
const { ABORT_CODES } = require('../../src/sse/sse-session');
const h = require('./stream.helpers');

let org;
let conversationId;

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('preabort', ['admin']);
  const c = await h.requestWithAuth(org.users.admin.token, org.orgId).post('/api/conversations').send({});
  conversationId = c.body.data.conversation.id;
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

const abortedSignal = () => {
  const ac = new AbortController();
  ac.abort(Object.assign(new Error('client went away'), { code: ABORT_CODES.CLIENT_DISCONNECTED }));
  return ac.signal;
};

test('pre-aborted stream: grounding is never started and nothing is left unhandled', async () => {
  const grounding = jest.spyOn(ragService, 'prepareGroundedContext')
    .mockImplementation(() => Promise.reject(new Error('quota exhausted')));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const prepared = await chatStreamService.prepareStream({
      organizationId: org.orgId, userId: org.users.admin.id, conversationId, content: 'Anything?',
    });
    const events = [];
    const result = await chatStreamService.runStream(prepared, { signal: abortedSignal(), emit: (e, d) => events.push([e, d]) });
    await new Promise(r => setTimeout(r, 50)); // let any stray rejection surface
    expect(result).toMatchObject({ status: 'cancelled', code: ABORT_CODES.CLIENT_DISCONNECTED });
    expect(grounding).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('abort during grounding, then grounding rejects: cancelled, no unhandled rejection', async () => {
  const ac = new AbortController();
  jest.spyOn(ragService, 'prepareGroundedContext').mockImplementation(() => new Promise((_, reject) => {
    ac.abort(Object.assign(new Error('client went away'), { code: ABORT_CODES.CLIENT_DISCONNECTED }));
    setTimeout(() => reject(new Error('retrieval failed later')), 20);
  }));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const prepared = await chatStreamService.prepareStream({
      organizationId: org.orgId, userId: org.users.admin.id, conversationId, content: 'Anything else?',
    });
    const result = await chatStreamService.runStream(prepared, { signal: ac.signal, emit: () => true });
    await new Promise(r => setTimeout(r, 80));
    expect(result.status).toBe('cancelled');
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
