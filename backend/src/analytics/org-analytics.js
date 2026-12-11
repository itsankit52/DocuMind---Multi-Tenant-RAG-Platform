/**
 * Phase 5.5 — organization usage analytics (admin only).
 *
 * Aggregates over existing tables inside the tenant transaction (documind_app, FORCE RLS): no new
 * table, no new service. Conversations are private to their creator (Phase 5.2, M1), so this
 * returns ORGANIZATION-WIDE COUNTS ONLY — never message text, titles or per-person figures.
 * Token usage is not reported: the provider's usage is not recorded, and it is never estimated.
 */
const { withTenantTransaction } = require('../db/transaction');

const PERIODS = [7, 30, 90];

const SQL = {
  documents: `
    SELECT status, count(*)::int AS n, COALESCE(sum(file_size), 0)::bigint AS bytes
      FROM documents WHERE deleted_at IS NULL GROUP BY status`,
  processing: `
    SELECT count(*) FILTER (WHERE status IN ('completed', 'success'))::int AS succeeded,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at))
             FILTER (WHERE status IN ('completed', 'success') AND started_at IS NOT NULL AND finished_at >= started_at) AS median_seconds
      FROM document_processing_jobs WHERE created_at >= now() - make_interval(days => $1)`,
  questionsByDay: `
    SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, count(*)::int AS n
      FROM messages WHERE role = 'user' AND created_at >= now() - make_interval(days => $1)
     GROUP BY 1 ORDER BY 1`,
  chat: `
    SELECT count(*) FILTER (WHERE role = 'user')::int AS questions,
           count(*) FILTER (WHERE role = 'assistant')::int AS answers,
           count(DISTINCT user_id) FILTER (WHERE role = 'user')::int AS active_users
      FROM messages WHERE created_at >= now() - make_interval(days => $1)`,
  conversations: 'SELECT count(*)::int AS n FROM conversations WHERE deleted_at IS NULL',
  failures: `
    SELECT count(*) FILTER (WHERE action = 'CHAT_GENERATION_FAILED')::int AS chat,
           count(*) FILTER (WHERE action = 'DOCUMENT_PROCESSING_FAILED')::int AS processing
      FROM audit_logs WHERE created_at >= now() - make_interval(days => $1)
       AND action IN ('CHAT_GENERATION_FAILED', 'DOCUMENT_PROCESSING_FAILED')`,
};

/** Every UTC day of the period, oldest first, with zero for days without questions. */
function fillDays(rows, days, now = new Date()) {
  const byDay = new Map(rows.map(r => [r.day, r.n]));
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    out.push({ day: key, questions: byDay.get(key) || 0 });
  }
  return out;
}

async function getOrgAnalytics({ organizationId, days = 30 }) {
  const period = PERIODS.includes(days) ? days : 30;
  return withTenantTransaction(organizationId, async (client) => {
    const q = async (sql, params = []) => (await client.query(sql, params)).rows;
    const docs = await q(SQL.documents);
    const [processing] = await q(SQL.processing, [period]);
    const [chat] = await q(SQL.chat, [period]);
    const [conversations] = await q(SQL.conversations);
    const [failures] = await q(SQL.failures, [period]);
    const daily = await q(SQL.questionsByDay, [period]);

    const byStatus = Object.fromEntries(docs.map(r => [r.status, r.n]));
    return {
      periodDays: period,
      generatedAt: new Date().toISOString(),
      documents: {
        total: docs.reduce((s, r) => s + r.n, 0),
        byStatus,
        storageBytes: docs.reduce((s, r) => s + Number(r.bytes), 0),
      },
      processing: {
        succeeded: processing.succeeded,
        failed: processing.failed,
        medianSeconds: processing.median_seconds === null ? null : Math.round(Number(processing.median_seconds) * 10) / 10,
      },
      chat: {
        questions: chat.questions,
        answers: chat.answers,
        activeUsers: chat.active_users,
        conversations: conversations.n,
        failedAnswers: failures.chat,
      },
      questionsByDay: fillDays(daily, period),
    };
  });
}

module.exports = { getOrgAnalytics, fillDays, PERIODS };
