#!/usr/bin/env bash
# Restore a backup made by scripts/db-backup.sh into a NEW, EMPTY database (never the live one).
#
# Two modes:
#   * RESTORE_DATABASE_URL set (hosted database, e.g. an empty Neon branch database used for a
#     restore drill):  scripts/db-restore.sh <backup.dump>
#     The target must contain no tables in schema public; the script refuses otherwise. It must
#     not be the URL in BACKUP_DATABASE_URL. pg_restore runs in a throwaway postgres:16-alpine
#     container; the URL is passed by variable name only.
#   * otherwise (self-hosted compose stack):  scripts/db-restore.sh <backup.dump> <target-db-name>
#     The target database must not exist.
# Promoting a restored database to primary is a deliberate manual step (docs/DEPLOYMENT.md → Restore).
set -euo pipefail

DUMP="${1:?usage: db-restore.sh <backup.dump> [target-db-name]}"
PG_IMAGE="${BACKUP_PG_IMAGE:-postgres:16-alpine}"
VERIFY_SQL="SELECT filename FROM schema_migrations ORDER BY filename; SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('documents','conversations','messages','document_chunks','memberships') ORDER BY 1; SELECT (SELECT count(*) FROM organizations) orgs, (SELECT count(*) FROM users) users, (SELECT count(*) FROM documents) documents, (SELECT count(*) FROM conversations) conversations;"

[ -s "${DUMP}" ] || { echo "backup file missing or empty: ${DUMP}" >&2; exit 1; }
if [ -f "${DUMP}.sha256" ]; then
  (cd "$(dirname "${DUMP}")" && (sha256sum -c "$(basename "${DUMP}").sha256" 2>/dev/null || shasum -a 256 -c "$(basename "${DUMP}").sha256"))
fi

if [ -n "${RESTORE_DATABASE_URL:-}" ]; then
  if [ -n "${BACKUP_DATABASE_URL:-}" ] && [ "${RESTORE_DATABASE_URL}" = "${BACKUP_DATABASE_URL}" ]; then
    echo "refusing to restore over the database that is being backed up" >&2; exit 1
  fi
  psql_t() { docker run --rm -i -e RESTORE_DATABASE_URL "${PG_IMAGE}" sh -c 'psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 -tA'; }
  TABLES=$(echo "SELECT count(*) FROM pg_tables WHERE schemaname = 'public';" | psql_t)
  if [ "${TABLES}" != "0" ]; then
    echo "target database is not empty (${TABLES} tables in public); refusing to restore" >&2; exit 1
  fi
  echo "[restore] restoring ${DUMP}"
  docker run --rm -i -e RESTORE_DATABASE_URL "${PG_IMAGE}" \
    sh -c 'pg_restore -d "$RESTORE_DATABASE_URL" --no-owner --exit-on-error' < "${DUMP}"
  echo "[restore] verifying"
  echo "${VERIFY_SQL}" | psql_t
  echo "[restore] OK"
  exit 0
fi

TARGET="${2:?usage: db-restore.sh <backup.dump> <target-db-name>}"
ENV_FILE="${ENV_FILE:-.env.production}"
COMPOSE_FILE_ARGS="${COMPOSE_FILE_ARGS:--f docker-compose.prod.yml}"
compose() { docker compose ${COMPOSE_FILE_ARGS} --env-file "${ENV_FILE}" "$@"; }

[[ "${TARGET}" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "invalid database name: ${TARGET}" >&2; exit 1; }

LIVE_DB=$(compose exec -T postgres sh -c 'printf %s "$POSTGRES_DB"')
if [ "${TARGET}" = "${LIVE_DB}" ]; then
  echo "refusing to restore over the live database '${LIVE_DB}'" >&2; exit 1
fi
EXISTS=$(compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d postgres -tAc \"SELECT 1 FROM pg_database WHERE datname = '${TARGET}'\"")
if [ "${EXISTS}" = "1" ]; then
  echo "database '${TARGET}' already exists; refusing to overwrite (drop it manually if intended)" >&2; exit 1
fi

echo "[restore] creating database ${TARGET}"
compose exec -T postgres sh -c "createdb -U \"\$POSTGRES_USER\" '${TARGET}'"
echo "[restore] restoring ${DUMP}"
compose exec -T postgres sh -c "pg_restore -U \"\$POSTGRES_USER\" -d '${TARGET}' --exit-on-error" < "${DUMP}"
echo "[restore] verifying"
compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d '${TARGET}' -v ON_ERROR_STOP=1 -c \"${VERIFY_SQL}\""
echo "[restore] OK — restored into '${TARGET}'"
