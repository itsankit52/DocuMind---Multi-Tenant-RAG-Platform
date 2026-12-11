
/**
 * Benchmark fixtures for the ISOLATED API
 * (scripts/perf/start-bench-api.mjs, port 3100).
 *
 * Usage:
 *   node scripts/perf/bench-fixtures.mjs create
 *   node scripts/perf/bench-fixtures.mjs refresh
 *
 * Every record is clearly named:
 * bench01..bench10@documind-bench.test
 *
 * IDs (not secrets) are written to docs/perf/fixtures.json.
 * Passwords and session cookies are written ONLY to BENCH_SECRETS
 * (outside the repository) and never printed.
 */

import { randomBytes } from 'node:crypto';

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Written by start-bench-api.mjs (development "log" email provider of the isolated API)
const BENCH_MAIL_LOG = path.join(os.tmpdir(), 'documind-bench-mail.log');

/** The newest verification token mailed to `email` (polls the isolated API's mail log). */
async function verificationToken(email) {
  for (let i = 0; i < 50; i += 1) {
    const lines = existsSync(BENCH_MAIL_LOG) ? readFileSync(BENCH_MAIL_LOG, 'utf8').split('\n') : [];
    const line = lines.reverse().find((l) => l.includes(email) && /#token=[A-Za-z0-9_-]{43}/.test(l));
    if (line) return /#token=([A-Za-z0-9_-]{43})/.exec(line)[1];
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no verification email for ${email} in ${BENCH_MAIL_LOG} (is start-bench-api.mjs running?)`);
}

// --------------------------------------------------
// Configuration
// --------------------------------------------------

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);

const API = process.env.BENCH_API || 'http://127.0.0.1:3100';
const SECRETS = process.env.BENCH_SECRETS;

const FIXTURES = path.join(
  ROOT,
  'docs',
  'perf',
  'fixtures.json'
);

const USERS = 10;

if (!SECRETS) {
  console.error(
    'Set BENCH_SECRETS to a file path outside the repository.'
  );
  process.exit(2);
}

const secretsPath = path.resolve(SECRETS);
const relativeSecretsPath = path.relative(ROOT, secretsPath);

if (
  relativeSecretsPath === '' ||
  (!relativeSecretsPath.startsWith(`..${path.sep}`) &&
    relativeSecretsPath !== '..' &&
    !path.isAbsolute(relativeSecretsPath))
) {
  console.error(
    'BENCH_SECRETS must be a file path outside the repository.'
  );
  process.exit(2);
}

// --------------------------------------------------
// Cookie handling
// --------------------------------------------------

const cookieHeader = (jar) =>
  Object.entries(jar)
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');

function absorb(jar, res) {
  for (const cookie of res.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const index = pair.indexOf('=');

    if (index === -1) continue;

    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);

    jar[name] = value;
  }
}

// --------------------------------------------------
// HTTP helper
// --------------------------------------------------

async function call(method, url, { jar, json, form, org } = {}) {
  const headers = {};

  if (jar) {
    headers.Cookie = cookieHeader(jar);
  }

  if (org) {
    headers['X-Organization-Id'] = org;
  }

  let body;

  if (json) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }

  if (form) {
    body = form;
  }

  const res = await fetch(API + url, {
    method,
    headers,
    body,
  });

  const responseText = await res.text();

  let data = null;

  try {
    data = JSON.parse(responseText);
  } catch {
    // Non-JSON response.
  }

  if (!res.ok) {
    throw new Error(
      `${method} ${url} -> ${res.status} ${data?.message || ''}`
    );
  }

  // Only absorb cookies after a successful HTTP response.
  if (jar) {
    absorb(jar, res);
  }

  return data?.data ?? data;
}

// --------------------------------------------------
// PDF fixture
// --------------------------------------------------

/** Minimal valid one-page PDF generated in memory. */
function tinyPdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  const text =
    'BT /F1 12 Tf 72 720 Td (DocuMind benchmark fixture - retention policy sample text.) Tj ET';

  objs[3] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;

  let out = '%PDF-1.4\n';

  const offsets = [];

  objs.forEach((obj, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${obj}\nendobj\n`;
  });

  const xref = out.length;

  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;

  out += offsets
    .map(
      (offset) =>
        `${String(offset).padStart(10, '0')} 00000 n \n`
    )
    .join('');

  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\n`;
  out += `startxref\n${xref}\n%%EOF\n`;

  return Buffer.from(out, 'latin1');
}

// --------------------------------------------------
// Fixture creation
// --------------------------------------------------

async function create() {
  if (existsSync(FIXTURES)) {
    console.error(
      `${FIXTURES} exists; refusing to create a second fixture set.`
    );
    process.exit(2);
  }

  const users = [];

  for (let i = 1; i <= USERS; i += 1) {
    const email = `bench${String(i).padStart(2, '0')}@documind-bench.test`;

    const password = randomBytes(18).toString('base64url');

    // Phase 5.2: registration sends a link; the account exists once the link is verified.
    await call('POST', '/api/auth/register', {
      json: {
        email,
        fullName: `Bench User ${i}`,
      },
    });
    // The password is chosen on the verification link (audit SEC-02).
    await call('POST', '/api/auth/verify-email', {
      json: { token: await verificationToken(email), password },
    });

    const jar = {};

    await call('POST', '/api/auth/login', {
      jar,
      json: {
        email,
        password,
      },
    });
    const me = await call('GET', '/api/auth/me', { jar });

    users.push({
      id: me.user.id,
      email,
      password,
      jar,
    });
  }

  const owner = users[0];

  const { org } = await call('POST', '/api/organizations', {
    jar: owner.jar,
    json: {
      name: 'DocuMind Benchmark Org',
      slug: 'documind-bench',
    },
  });

  // Phase 5.2: people join through an invitation (admins can no longer add them directly).
  for (const user of users.slice(1)) {
    const invite = await call('POST', `/api/organizations/${org.id}/invitations`, {
      jar: owner.jar, json: { email: user.email, role: 'admin' },
    });
    await call('POST', '/api/invitations/accept', { jar: user.jar, json: { token: invite.token } });
  }

  const invitations = [];

  for (let i = 1; i <= 3; i += 1) {
    const result = await call(
      'POST',
      `/api/organizations/${org.id}/invitations`,
      {
        jar: owner.jar,
        json: {
          email: `invitee${i}@documind-bench.test`,
          role: 'member',
        },
      }
    );

    invitations.push(result.invitation.id);
  }

  const pdf = tinyPdf();

  const form = new FormData();

  form.append(
    'file',
    new Blob([pdf], { type: 'application/pdf' }),
    'bench-fixture.pdf'
  );

  const upload = await call('POST', '/api/documents', {
    jar: owner.jar,
    org: org.id,
    form,
  });

  const conversation = await call('POST', '/api/conversations', {
    jar: owner.jar,
    org: org.id,
    json: {
      title: 'Benchmark conversation',
    },
  });

  const fixtures = {
    createdAt: new Date().toISOString(),
    api: API,
    database: 'documind_test',
    organizationId: org.id,
    organizationSlug: 'documind-bench',
    userIds: users.map((user) => user.id),
    userEmails: users.map((user) => user.email),
    invitationIds: invitations,
    documentId: upload.document.id,
    documentBytes: pdf.length,
    conversationId: conversation.conversation.id,
  };

  mkdirSync(path.dirname(FIXTURES), {
    recursive: true,
  });

  writeFileSync(
    FIXTURES,
    `${JSON.stringify(fixtures, null, 2)}\n`
  );

  writeFileSync(
    SECRETS,
    JSON.stringify({
      users: users.map(({ email, password, jar }) => ({
        email,
        password,
        jar,
      })),
    }),
    { mode: 0o600 }
  );

  console.log(
    `created org=${org.id} users=${users.length} invitations=${invitations.length} document=${upload.document.id} (${pdf.length} B) conversation=${conversation.conversation.id}`
  );
}

// --------------------------------------------------
// Atomic file writing
// --------------------------------------------------

function atomicWrite(filePath, content) {
  const tempPath = `${filePath}.tmp-${process.pid}`;

  try {
    writeFileSync(tempPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });

    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Preserve the original error.
    }

    throw err;
  }
}

// --------------------------------------------------
// Session refresh
// --------------------------------------------------

async function refresh() {
  const secrets = JSON.parse(
    readFileSync(SECRETS, 'utf8')
  );

  if (
    !Array.isArray(secrets.users) ||
    secrets.users.length === 0
  ) {
    throw new Error(
      'Secrets file must contain a non-empty users array.'
    );
  }

  // Work on a copy. Original sessions remain unchanged
  // until every user's refresh succeeds.
  const updatedUsers = structuredClone(secrets.users);

  for (const user of updatedUsers) {
    if (!user.jar?.refreshToken) {
      throw new Error(
        `Missing refresh token for ${user.email}.`
      );
    }

    const jar = {
      refreshToken: user.jar.refreshToken,
    };

    await call('POST', '/api/auth/refresh', { jar });

    if (!jar.accessToken || !jar.refreshToken) {
      throw new Error(
        `Refresh response did not provide both tokens for ${user.email}.`
      );
    }

    user.jar = {
      ...user.jar,
      ...jar,
    };
  }

  // Prepare both outputs before writing.
  const updatedSecrets = JSON.stringify({
    ...secrets,
    users: updatedUsers,
  });

  // k6 reads only access-token cookie headers.
  const k6Sessions = JSON.stringify(
    updatedUsers.map((user) =>
      cookieHeader({
        accessToken: user.jar.accessToken,
      })
    )
  );

  // Save refreshed sessions.
  try {
    atomicWrite(SECRETS, updatedSecrets);

    atomicWrite(
      `${SECRETS}.k6.json`,
      k6Sessions
    );
  } catch (err) {
    throw new Error(
      `Failed to save refreshed benchmark sessions: ${err.message}`
    );
  }

  console.log(
    `refreshed ${updatedUsers.length} sessions`
  );
}

// --------------------------------------------------
// CLI
// --------------------------------------------------

const cmd = process.argv[2];

if (cmd === 'create') {
  await create();
} else if (cmd === 'refresh') {
  await refresh();
} else {
  console.error(
    'usage: bench-fixtures.mjs create|refresh'
  );
  process.exit(2);
}
