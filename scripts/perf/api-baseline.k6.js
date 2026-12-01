/**
 * DocuMind read-only API baseline — ONE endpoint group per k6 run (see run-baseline.mjs).
 *
 * env: BASE, GROUP, VUS, DURATION, COOKIES (JSON array of Cookie headers, one per bench user),
 *      FIXTURES (docs/perf/fixtures.json), SUMMARY (output JSON path)
 *
 * Workload models:
 *  - "closed": VUS virtual users loop with no think time (max pressure for that endpoint).
 *  - "paced":  /api/organizations/* share a 120 req/min PER-USER rate limit (not changed for the
 *              benchmark). These run at a fixed arrival rate of 1.6 req/s per user (96/min),
 *              round-robin over VUS distinct admin users, so the RPS is a chosen rate, not capacity.
 * Stop rules (abortOnFail): error rate > 5 % or p95 > 5 s.
 */
import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const BASE = __ENV.BASE || 'http://127.0.0.1:3100';
const GROUP = __ENV.GROUP;
const VUS = Number(__ENV.VUS || 1);
const DURATION = __ENV.DURATION || '60s';
const COOKIES = JSON.parse(open(__ENV.COOKIES));
const F = JSON.parse(open(__ENV.FIXTURES));
const ORG = F.organizationId;

const respBytes = new Trend('resp_bytes');

// name -> [path, { auth, tenant, paced, binary }]
const GROUPS = {
  health_live: ['/health/live', {}],
  health_ready: ['/health/ready', {}],
  auth_me: ['/api/auth/me', { auth: true }],
  org_my: ['/api/organizations/my-organizations', { auth: true, paced: true }],
  org_members: [`/api/organizations/${ORG}/members`, { auth: true, paced: true }],
  org_invitations: [`/api/organizations/${ORG}/invitations?page=1&limit=10`, { auth: true, paced: true }],
  doc_list: ['/api/documents?page=1&limit=50', { auth: true, tenant: true }],
  doc_get: [`/api/documents/${F.documentId}`, { auth: true, tenant: true }],
  doc_processing: [`/api/documents/${F.documentId}/processing`, { auth: true, tenant: true }],
  doc_download: [`/api/documents/${F.documentId}/download`, { auth: true, tenant: true, binary: true }],
  conv_list: ['/api/conversations?page=1&limit=50', { auth: true, tenant: true }],
  conv_get: [`/api/conversations/${F.conversationId}`, { auth: true, tenant: true }],
};
if (!GROUPS[GROUP]) throw new Error(`unknown GROUP ${GROUP}`);
const [PATH, OPT] = GROUPS[GROUP];
if (OPT.paced && VUS > COOKIES.length) throw new Error('paced groups need one bench user per VU');

const scenario = OPT.paced
  ? { executor: 'constant-arrival-rate', rate: VUS * 8, timeUnit: '5s', duration: DURATION, preAllocatedVUs: VUS, maxVUs: VUS }
  : { executor: 'constant-vus', vus: VUS, duration: DURATION };

export const options = {
  scenarios: { [GROUP]: scenario },
  thresholds: {
    http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '10s' }],
    http_req_duration: [{ threshold: 'p(95)<5000', abortOnFail: true, delayAbortEval: '10s' }],
  },
  summaryTrendStats: ['min', 'avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
  discardResponseBodies: false,
  noConnectionReuse: false,
};

export default function () {
  // closed: one user per VU; paced: round-robin per iteration so each user stays under its limit
  const userIndex = OPT.paced ? exec.scenario.iterationInTest % VUS : (exec.vu.idInTest - 1) % COOKIES.length;
  const headers = {};
  if (OPT.auth) headers.Cookie = COOKIES[userIndex];
  if (OPT.tenant) headers['X-Organization-Id'] = ORG;
  const res = http.get(`${BASE}${PATH}`, { headers, responseType: OPT.binary ? 'binary' : 'text', tags: { group: GROUP } });
  check(res, { 'status 200': (r) => r.status === 200 });
  const body = res.body;
  respBytes.add(body ? (typeof body === 'string' ? body.length : body.byteLength) : 0);
}

export function handleSummary(data) {
  return { [__ENV.SUMMARY]: JSON.stringify(data) };
}
