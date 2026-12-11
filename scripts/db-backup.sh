#!/usr/bin/env bash
# PostgreSQL logical backup (custom format, compressed).
#   scripts/db-backup.sh [output-dir]          (default: $BACKUP_DIR, else ~/documind-backups)
#
# Two modes:
#   * BACKUP_DATABASE_URL set (hosted database, e.g. Neon): pg_dump runs in a throwaway
#     postgres:16-alpine container (no local PostgreSQL client needed). Use the owner connection
#     string of the DIRECT endpoint (not "-pooler"). The URL is passed to the container by
#     variable name only, so it never appears on a command line or in the process list.
#   * otherwise (self-hosted compose stack): pg_dump runs inside the postgres container.
#     Env: COMPOSE_FILE_ARGS (default "-f docker-compose.prod.yml"), ENV_FILE (default .env.production)
#
# Env (both modes): BACKUP_RETENTION_DAYS (default 14; older documind-*.dump files in the output
# directory are pruned). Dumps contain password hashes and document text: keep the output
# directory outside cloud-synced folders (OneDrive, Dropbox, ...) or encrypt it.
set -euo pipefail

# Default is outside the repository, which may live in a cloud-synced folder (audit SEC-08).
OUT_DIR="${1:-${BACKUP_DIR:-${HOME}/documind-backups}}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
PG_IMAGE="${BACKUP_PG_IMAGE:-postgres:16-alpine}"

mkdir -p "${OUT_DIR}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="${OUT_DIR}/documind-${STAMP}.dump"

if [ -n "${BACKUP_DATABASE_URL:-}" ]; then
  case "${BACKUP_DATABASE_URL}" in
    *-pooler.*) echo "[backup] ERROR: use the direct endpoint, not the pooler" >&2; exit 1 ;;
  esac
  dump()   { docker run --rm -i -e BACKUP_DATABASE_URL "${PG_IMAGE}" sh -c 'pg_dump "$BACKUP_DATABASE_URL" -Fc --no-owner'; }
  verify() { docker run --rm -i "${PG_IMAGE}" pg_restore --list > /dev/null; }
else
  ENV_FILE="${ENV_FILE:-.env.production}"
  COMPOSE_FILE_ARGS="${COMPOSE_FILE_ARGS:--f docker-compose.prod.yml}"
  compose() { docker compose ${COMPOSE_FILE_ARGS} --env-file "${ENV_FILE}" "$@"; }
  dump()   { compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc'; }
  verify() { compose exec -T postgres pg_restore --list > /dev/null; }
fi

echo "[backup] dumping database to ${FILE}"
# -Fc: custom format (compressed, selective restore via pg_restore). Roles are cluster-level and
# are recreated by migrations (002/007/012/013), so only the database is dumped.
dump > "${FILE}.partial"
mv "${FILE}.partial" "${FILE}"

SIZE=$(wc -c < "${FILE}")
if [ "${SIZE}" -le 0 ]; then echo "[backup] ERROR: empty backup" >&2; exit 1; fi
# Verify the archive is readable (lists the table of contents).
verify < "${FILE}"
sha256sum "${FILE}" > "${FILE}.sha256" 2>/dev/null || shasum -a 256 "${FILE}" > "${FILE}.sha256"
echo "[backup] OK ${FILE} (${SIZE} bytes)"

find "${OUT_DIR}" -name 'documind-*.dump*' -type f -mtime "+${RETENTION_DAYS}" -print -delete || true
