#!/usr/bin/env node
/**
 * DocuMind deployment verification — READ-ONLY (Phase 5.10).
 *
 *   node scripts/verify-deployment.mjs --api https://api.example.com --frontend https://app.example.com [--commit <sha>]
 *   (or VERIFY_API_URL / VERIFY_FRONTEND_URL / VERIFY_COMMIT)
 *
 * Creates no account, organization, document or message and changes no data. Every request is a
 * GET/OPTIONS, except one POST /api/auth/verify-email with a random, well-formed token that cannot
 * exist (a lookup that must answer 400; it proves the Phase 5.2 code and migration 018 are live).
 * Prints PASS/FAIL per check and exits 1 when any check fails. Never prints response bodies.
 */
import { randomBytes } from 'node:crypto';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const API = (arg('api') || process.env.VERIFY_API_URL || '').replace(/\/$/, '');
const FRONTEND = (arg('frontend') || process.env.VERIFY_FRONTEND_URL || '').replace(/\/$/, '');
const EXPECTED_COMMIT = (arg('commit') || process.env.VERIFY_COMMIT || '').toLowerCase();
const TIMEOUT_MS = 20000; // a scale-to-zero database or service may need a cold start

if (!API) {
  console.error('usage: node scripts/verify-deployment.mjs --api <url> [--frontend <url>] [--commit <sha>]');
  process.exit(2);
}

const results = [];
function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function request(url, init = {}) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
    let json = null;
    const text = await res.text();
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, json, text };
  } catch (err) {
    return { status: 0, headers: new Headers(), json: null, text: '', error: err.name };
  }
}

// ── API health and build ─────────────────────────────────────────────────────
const live = await request(`${API}/health/live`);
check('API is live (/health/live)', live.status === 200, `status ${live.status}${live.error ? ` ${live.error}` : ''}`);
const ready = await request(`${API}/health/ready`);
check('API dependencies are ready (/health/ready)', ready.status === 200, `status ${ready.status}`);
const version = await request(`${API}/health/version`);
const commit = version.json?.commit || null;
check('Build is identifiable (/health/version)', version.status === 200 && Boolean(commit),
  version.status === 404 ? 'endpoint missing: deployment predates Phase 5.9' : `commit ${commit ? commit.slice(0, 7) : 'unknown'}`);
if (EXPECTED_COMMIT) {
  check('Running the expected commit', Boolean(commit) && (commit.startsWith(EXPECTED_COMMIT) || EXPECTED_COMMIT.startsWith(commit)),
    `expected ${EXPECTED_COMMIT.slice(0, 7)}, running ${commit ? commit.slice(0, 7) : 'unknown'}`);
}

// ── Authentication is enforced (no credentials are sent) ──────────────────────
for (const path of ['/api/documents', '/api/auth/me', '/api/auth/security-events', '/api/organizations/my-organizations']) {
  const res = await request(`${API}${path}`);
  check(`Unauthenticated ${path} is rejected`, res.status === 401, `status ${res.status}`);
}

// ── Phase 5.2 sign-up verification is deployed (lookup only, nothing is written) ─
const probe = await request(`${API}/api/auth/verify-email`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: randomBytes(32).toString('base64url'), password: randomBytes(12).toString('base64url') }),
});
check('Email verification endpoint answers "invalid link" for an unknown token', probe.status === 400,
  probe.status === 404 ? 'endpoint missing: Phase 5.2 not deployed'
    : probe.status === 500 ? 'server error: is migration 018 applied?' : `status ${probe.status}`);

// ── Security headers on the API ──────────────────────────────────────────────
const h = live.headers;
check('API sends X-Content-Type-Options: nosniff', (h.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
check('API does not advertise its framework (no X-Powered-By)', !h.get('x-powered-by'));
if (API.startsWith('https://')) {
  check('API sends Strict-Transport-Security', Boolean(h.get('strict-transport-security')));
}

// ── Frontend ─────────────────────────────────────────────────────────────────
if (FRONTEND) {
  const page = await request(`${FRONTEND}/`);
  check('Frontend serves the app shell', page.status === 200 && /<div id="root">/.test(page.text), `status ${page.status}`);
  const deep = await request(`${FRONTEND}/settings/audit`);
  check('Frontend serves client-side routes (SPA fallback)', deep.status === 200 && /<div id="root">/.test(deep.text), `status ${deep.status}`);
  const preflight = await request(`${API}/api/auth/me`, {
    method: 'OPTIONS',
    headers: { Origin: FRONTEND, 'Access-Control-Request-Method': 'GET' },
  });
  const allowed = preflight.headers.get('access-control-allow-origin');
  check('API allows the frontend origin (CORS preflight)', allowed === FRONTEND, `allow-origin ${allowed || 'none'}`);
  const foreign = await request(`${API}/api/auth/me`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://not-documind.invalid', 'Access-Control-Request-Method': 'GET' },
  });
  check('API does not allow an unknown origin', foreign.headers.get('access-control-allow-origin') !== 'https://not-documind.invalid');
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
