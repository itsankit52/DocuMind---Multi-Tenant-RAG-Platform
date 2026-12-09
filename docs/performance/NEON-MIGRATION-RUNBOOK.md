# DocuMind production PostgreSQL cutover runbook: Render → Neon (final)

> **Updated 2026-12-10 for Phases 4.4–4.5 (approved):** the worker now uses one maintenance interval (`WORKER_MAINTENANCE_INTERVAL_MS`) and has the `/health/live` Docker health check built into the image; production is on commit `76ef30f`, worker image `documind-worker:phase4.5-76ef30f`. §9a, §9b, §11 (R1/R2) and the facts below are updated accordingly; the database steps §3–§8 are unchanged. Cutover moved forward from 20 Dec to 10 Dec (your decision).

Your three decisions are now built into the runbook; all earlier gates, checks and rollback steps are kept. To produce it I ran nothing, changed nothing and created no files. Nothing in it may be executed until you separately approve production execution.

**Decisions included**

| Decision | Where it now appears |
|---|---|
| **A1:** worker gets `WORKER_MAINTENANCE_INTERVAL_MS=1800000` (since Phase 4.4 one shared relay + recovery run; replaces the two old variables, which are no longer read). The `/health/live` Docker health check every 30 s is built into the image | §9b (exact command, plus checks), §10, §11 (R1/R2), next-day follow-up |
| **B:** `ALTER ROLE documind_runtime NOLOGIN NOBYPASSRLS;` on Neon after the migrations | §6c is now **mandatory**, with its own check; §8's expected difference changes |
| **C:** T0 = **Sunday 20 Dec 2026, 10:00 IST (04:30 UTC)** | §12 gives clock times in IST and UTC; G0 at 09:00 IST |

**Verified facts behind this runbook**
- **Render source:** owner `ankitdocumind` (not superuser, **no BYPASSRLS**), PostgreSQL 16.16, 12 MB.
- **Render schema:** 8 tables with FORCE, 10 policies, all 17 migrations in effect.
- **Neon target:** `documind-production` on PostgreSQL 16.16, us-west-2, owner `neondb_owner` with **BYPASSRLS**, empty.
- **API:** logs in as `documind_api`.
- **Worker:** logs in as `documind_worker` (both `DATABASE_URL` and `WORKER_DATABASE_URL`). Image `documind-worker:phase4.5-76ef30f`, restart `unless-stopped`, with `NODE_OPTIONS` and `WORKER_MAINTENANCE_INTERVAL_MS=300000` (temporary, until this cutover) passed by `-e`.
- **Rehearsal:** this exact procedure passed 80 of 80 checks.

---

## 1. Pre-migration checklist
| When | Item | Who | Pass criterion |
|---|---|---|---|
| By 18 Dec | Old PostgreSQL 18 Neon project deleted | You | only `documind-production` (PG 16) remains |
| By 18 Dec | Render owner **External** URL copied from the Render dashboard (database → Connect → External) | You | not pasted anywhere except the file in §2 |
| 19 Dec | `backend/.env.migration` prepared (§2) | You, then me (key names only) | 7 keys present; ignored by git; not tracked |
| 19 Dec | Read-only rechecks (separate approval) | Me | see the list after this table |
| 19 Dec | `docker pull postgres:16.16-alpine`; a read-only `SELECT 1` through psql to Render (owner) and Neon (owner), testing `sslmode=verify-full&sslrootcert=system` | Me | connects. If verify-full fails, use `sslmode=require` for psql only. |
| 19 Dec | Users told: maintenance on **Sun 20 Dec, 10:00–11:00 IST** | You | — |
| **20 Dec 09:00 IST (03:30 UTC)** | Rerun the 19 Dec rechecks, plus your public IP against the Render allow list | Me | **G0 go/no-go** |

**The 19 Dec read-only rechecks:**
- Neon is still empty (`neon-check.js`).
- Render database `available`, with the expiry unchanged.
- Your public IP matches the Render allow list.
- The worker is healthy.
- The live API `DATABASE_URL` matches local `backend/.env.render`, compared by hash, never printed (this is the rollback value).
- Note the currently deployed commit (expected `76ef30f`).

**G0:** anything red means postpone, to 21–24 Dec at 10:00 IST. **Don't start after 26 Dec.** Render becomes inaccessible on 28 Dec at 18:32 UTC (29 Dec 00:02 IST).

---

## 2. Secret-safe preparation of `backend/.env.migration` (19 Dec)
1. Create it yourself in Notepad: `notepad C:\Users\ankit\OneDrive\Desktop\DocuMind\backend\.env.migration`. It must contain exactly two lines, with no quotes:
   ```
   RENDER_OWNER_URL=<Render External URL of ankitdocumind>?sslmode=require
   NEON_DATABASE_URL=<Neon direct owner URL, same value as backend/.env.neon>
   ```
2. **Check the file is ignored by git, and generate the remaining secrets into it** (prints key names only):
   ```bash
   cd /c/Users/ankit/OneDrive/Desktop/DocuMind
   git check-ignore -v backend/.env.migration     # expect: .gitignore:8:.env.*
   git ls-files --error-unmatch backend/.env.migration 2>/dev/null && echo TRACKED || echo "not tracked"
   node -e "
   const fs=require('fs'),c=require('crypto'),f='backend/.env.migration';
   const e=require('./backend/node_modules/dotenv').parse(fs.readFileSync(f));
   if(!e.RENDER_OWNER_URL||!e.NEON_DATABASE_URL) throw new Error('missing source URLs');
   if(e.DB_API_PASSWORD||e.DB_WORKER_PASSWORD) throw new Error('already generated - not overwriting');
   if(/render\.com/.test(e.NEON_DATABASE_URL)) throw new Error('NEON_DATABASE_URL points at Render');
   const pw=()=>c.randomBytes(24).toString('hex');const p={api:pw(),worker:pw()};
   const node=(user,pass)=>{const u=new URL(e.NEON_DATABASE_URL);if(user){u.username=user;u.password=pass;}u.searchParams.delete('channel_binding');u.searchParams.set('sslmode','verify-full');return u.toString();};
   fs.appendFileSync(f,['','MIGRATION_DATABASE_URL='+node(),'DB_API_PASSWORD='+p.api,'DB_WORKER_PASSWORD='+p.worker,
    'NEON_API_DATABASE_URL='+node('documind_api',p.api),'NEON_WORKER_DATABASE_URL='+node('documind_worker',p.worker),'NODE_ENV=production',''].join('\n'));
   console.log('added: MIGRATION_DATABASE_URL DB_API_PASSWORD DB_WORKER_PASSWORD NEON_API_DATABASE_URL NEON_WORKER_DATABASE_URL NODE_ENV');"
   ```
3. **`DB_RUNTIME_PASSWORD` must never be in this file.** Keep the file until 28 Dec (rollback), then delete it, together with `backend/.env.neon`.

**Shell helpers used throughout** (Git Bash, from the repo root, at the start of the cutover):
```bash
cd /c/Users/ankit/OneDrive/Desktop/DocuMind
export MSYS_NO_PATHCONV=1
PGC="docker run --rm -i --env-file backend/.env.migration -v C:/Users/ankit/OneDrive/Desktop/DocuMind/backups:/backup postgres:16.16-alpine"
render_sql() { $PGC sh -c 'psql "$RENDER_OWNER_URL"  -X -q -A -t -F " " -v ON_ERROR_STOP=1'; }
neon_sql()   { $PGC sh -c 'psql "$NEON_DATABASE_URL" -X -q -A -t -F " " -v ON_ERROR_STOP=1'; }
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
```
Connection URLs are read only inside the container from the env file; they never appear on a command line or in output.

---

## 3. Freeze: suspend the Render API and stop the local worker (10:00 IST)
1. **Suspend the API.**
   - Dashboard: `documind-api` → Settings → Suspend.
   - Or the Render API: `POST https://api.render.com/v1/services/srv-dc9ga08u01pc7386th2g/suspend`.
   - Confirm the status is `suspended` and that `https://documind-api-lkeg.onrender.com/health/live` no longer answers 200.
2. **Stop the worker gracefully.** Keep this container; it's the worker rollback.
   ```bash
   docker stop -t 60 documind-render-worker
   docker ps -a --filter name=documind-render-worker --format '{{.Names}} | {{.Status}}'   # expect: Exited (0)
   ```
3. **Confirm nothing else is connected to Render** (counts by role only):
   ```bash
   render_sql <<'SQL'
   SELECT usename, count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename IS NOT NULL GROUP BY 1;
   SQL
   ```
   Expect only `ankitdocumind`, which is this session.

---

## 4. Render owner window: temporary NO FORCE, then FORCE
**4a. Open the window; record in-flight work; take the source fingerprint**
```bash
render_sql <<'SQL'
SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user;   -- expect: ankitdocumind f
BEGIN;
ALTER TABLE audit_logs               NO FORCE ROW LEVEL SECURITY;
ALTER TABLE citations                NO FORCE ROW LEVEL SECURITY;
ALTER TABLE conversations            NO FORCE ROW LEVEL SECURITY;
ALTER TABLE document_chunks          NO FORCE ROW LEVEL SECURITY;
ALTER TABLE document_processing_jobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE documents                NO FORCE ROW LEVEL SECURITY;
ALTER TABLE messages                 NO FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations NO FORCE ROW LEVEL SECURITY;
COMMIT;
SELECT 'jobs', status, count(*) FROM document_processing_jobs GROUP BY 2;   -- counts only
SELECT 'outbox', status, count(*) FROM outbox_events GROUP BY 2;
SQL
```
- **In-flight work:** jobs left `processing` or `pending` are recovered by the worker's stale-job scan, and `pending` outbox events are republished by the relay.
- **Recovery timing under A1:** the worker runs relay and recovery at startup, again about 35 s later (follow-up run), and then every 30 minutes (§9b). Duplicates are harmless, because `claimJob` lets exactly one delivery win.
- **NO FORCE affects only the owner;** the app's logins are not owners, as the rehearsal confirmed.

**Fingerprint query** (both sides; counts and MD5 hashes only, never row contents):
```bash
fp_sql() { cat <<'SQL'
SET TimeZone = 'UTC'; SET DateStyle = 'ISO, MDY'; SET IntervalStyle = 'postgres'; SET extra_float_digits = 1;
SELECT t, n, h FROM (
  SELECT 'audit_logs' t, count(*) n, md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) h FROM audit_logs x
  UNION ALL SELECT 'citations', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM citations x
  UNION ALL SELECT 'conversations', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM conversations x
  UNION ALL SELECT 'document_chunks', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM document_chunks x
  UNION ALL SELECT 'document_processing_jobs', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM document_processing_jobs x
  UNION ALL SELECT 'documents', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM documents x
  UNION ALL SELECT 'memberships', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM memberships x
  UNION ALL SELECT 'messages', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM messages x
  UNION ALL SELECT 'oauth_accounts', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM oauth_accounts x
  UNION ALL SELECT 'organization_invitations', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM organization_invitations x
  UNION ALL SELECT 'organizations', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM organizations x
  UNION ALL SELECT 'outbox_events', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM outbox_events x
  UNION ALL SELECT 'refresh_tokens', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM refresh_tokens x
  UNION ALL SELECT 'users', count(*), md5(coalesce(string_agg(x::text,'|' ORDER BY x.id::text),'')) FROM users x
) s ORDER BY t;
SQL
}
fp_sql | render_sql > backups/fp-render-$STAMP.txt && wc -l backups/fp-render-$STAMP.txt   # expect 14
```

**4b. Close the window** after §5, or **immediately if anything in §5 fails**:
```bash
render_sql <<'SQL'
BEGIN;
ALTER TABLE audit_logs               FORCE ROW LEVEL SECURITY;
ALTER TABLE citations                FORCE ROW LEVEL SECURITY;
ALTER TABLE conversations            FORCE ROW LEVEL SECURITY;
ALTER TABLE document_chunks          FORCE ROW LEVEL SECURITY;
ALTER TABLE document_processing_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE documents                FORCE ROW LEVEL SECURITY;
ALTER TABLE messages                 FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations FORCE ROW LEVEL SECURITY;
COMMIT;
SELECT count(*) FILTER (WHERE relforcerowsecurity) FROM pg_class
 WHERE relnamespace = 'public'::regnamespace AND relrowsecurity;          -- must print 8
SQL
```
**G2:** the result must be `8` before anything continues.

**4c. Write fence on Render (reversible).** This stops any stale API or worker instance from writing to the old database:
```bash
render_sql <<'SQL'
ALTER ROLE documind_api NOLOGIN;
ALTER ROLE documind_worker NOLOGIN;
SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('documind_api','documind_worker');   -- both f
SQL
```

---

## 5. PostgreSQL 16 data-only export and SHA-256 check (inside the window, between 4a and 4b)
```bash
$PGC sh -c "pg_dump \"\$RENDER_OWNER_URL\" --format=custom --data-only --exclude-table=public.schema_migrations --file=/backup/documind-render-data-$STAMP.dump"
$PGC sh -c "pg_restore --list /backup/documind-render-data-$STAMP.dump" | grep -c ' TABLE DATA public '               # expect 14
$PGC sh -c "pg_restore --list /backup/documind-render-data-$STAMP.dump" | grep -cE ' (TABLE|POLICY|FUNCTION) public ' # expect 0
( cd backups && sha256sum documind-render-data-$STAMP.dump > documind-render-data-$STAMP.dump.sha256 && sha256sum -c documind-render-data-$STAMP.dump.sha256 )
ls -l backups/documind-render-data-$STAMP.dump      # a few MB (database is 12 MB)
```
- **G1:** 14 TABLE DATA entries, 0 schema objects, and the checksum reports `OK`. Otherwise go to 4b, then rollback **R1**.
- `backups/` is git-ignored. Keep the dump and its `.sha256` file **until at least 31 Jan 2027**.

---

## 6. Neon: build the schema and import the data
**6a. Owner check** (expect `neondb_owner t f`, and `0 0`):
```bash
neon_sql <<'SQL'
SELECT current_user, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user;
SELECT (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'),
       (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'documind%');
SQL
```

**6b. Run the migrations twice** with the unchanged `migrate.js`, from an empty folder.

> **Neon password policy (found during the 2026-12-09 cutover):** Neon's control plane rejects weak role passwords, so migration 002 (`CREATE ROLE documind_app WITH LOGIN PASSWORD 'app_password'`) fails and rolls back on a fresh Neon database. First pre-create the role in its final state; 002's `IF NOT EXISTS` then skips the `CREATE` and still applies its grants, and 008 keeps it `NOLOGIN`:
> ```bash
> echo "CREATE ROLE documind_app NOLOGIN;" | neon_sql
> ```


```bash
mkdir -p /c/Users/ankit/neon-migrate && cd /c/Users/ankit/neon-migrate
node --env-file=C:/Users/ankit/OneDrive/Desktop/DocuMind/backend/.env.migration C:/Users/ankit/OneDrive/Desktop/DocuMind/backend/migrate.js   # applied 17/17, RLS verification 8 forced
node --env-file=C:/Users/ankit/OneDrive/Desktop/DocuMind/backend/.env.migration C:/Users/ankit/OneDrive/Desktop/DocuMind/backend/migrate.js   # applied 0 (idempotent)
cd /c/Users/ankit/OneDrive/Desktop/DocuMind
```

**6c. Runtime role hardening (approved decision B; mandatory)**
```bash
neon_sql <<'SQL'
ALTER ROLE documind_runtime NOLOGIN NOBYPASSRLS;
SELECT rolname, rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'documind_runtime';   -- expect: documind_runtime f f f
SQL
```
- The owner may do this: it has BYPASSRLS, CREATEROLE and admin rights over the role.
- Later `migrate.js` runs won't undo it, because migration 007 only creates the role when it's missing, as long as `DB_RUNTIME_PASSWORD` stays unset.
- **If the check doesn't print `f f f`, stop and go to R1.**

**6d. Data-only import** as the BYPASSRLS owner, all or nothing:
```bash
$PGC sh -c "pg_restore --dbname=\"\$NEON_DATABASE_URL\" --data-only --single-transaction --exit-on-error /backup/documind-render-data-$STAMP.dump" && echo RESTORE_OK
```

**6e. Neon manual snapshot:** Neon console → `documind-production` → Backup & restore → Create snapshot (the free plan includes one).

---

## 7. Row-count and fingerprint comparison
```bash
fp_sql | neon_sql > backups/fp-neon-$STAMP.txt
diff backups/fp-render-$STAMP.txt backups/fp-neon-$STAMP.txt && echo "FINGERPRINTS IDENTICAL (14 tables, counts + md5)"
```
**G3 (part 1):** there must be no output from `diff`.

---

## 8. RLS, FORCE, policies, roles, grants and function owners
```bash
struct_sql() { cat <<'SQL'
SELECT l FROM (
  SELECT 'rls '||relname||' rls='||relrowsecurity||' force='||relforcerowsecurity l FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'
  UNION ALL SELECT 'policy '||tablename||' '||policyname||' '||permissive||' '||roles::text||' '||cmd||' '||coalesce(qual,'')||' | '||coalesce(with_check,'') FROM pg_policies WHERE schemaname='public'
  UNION ALL SELECT 'role '||rolname||' login='||rolcanlogin||' bypassrls='||rolbypassrls||' super='||rolsuper||' inherit='||rolinherit FROM pg_roles WHERE rolname LIKE 'documind%'
  UNION ALL SELECT 'member '||m.rolname||'->'||r.rolname||' inherit='||a.inherit_option||' set='||a.set_option FROM pg_auth_members a JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles m ON m.oid=a.member WHERE m.rolname LIKE 'documind%'
  UNION ALL SELECT 'func '||p.proname||' owner='||pg_get_userbyid(p.proowner)||' secdef='||p.prosecdef||' config='||coalesce(array_to_string(p.proconfig,','),'')||' src='||md5(p.prosrc) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname IN ('invitation_organization_for_token_hash','worker_stale_job_candidates')
  UNION ALL SELECT 'grant '||c.relname||' '||pg_get_userbyid(a.grantee)||' '||a.privilege_type FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
  UNION ALL SELECT 'colgrant '||c.relname||'.'||t.attname||' '||pg_get_userbyid(a.grantee)||' '||a.privilege_type FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid, aclexplode(t.attacl) a WHERE c.relnamespace='public'::regnamespace
  UNION ALL SELECT 'fgrant '||p.proname||' '||CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END||' '||a.privilege_type FROM pg_proc p, aclexplode(p.proacl) a WHERE p.pronamespace='public'::regnamespace AND p.proname IN ('invitation_organization_for_token_hash','worker_stale_job_candidates')
  UNION ALL SELECT 'index '||indexdef FROM pg_indexes WHERE schemaname='public'
  UNION ALL SELECT 'constraint '||conrelid::regclass||' '||conname||' '||pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
  UNION ALL SELECT 'ext '||extname||' '||extversion FROM pg_extension
  UNION ALL SELECT 'migration '||filename FROM schema_migrations
) s ORDER BY 1;
SQL
}
struct_sql | render_sql | sed -E 's/ankitdocumind/OWNER/g' > backups/struct-render-$STAMP.txt
struct_sql | neon_sql   | sed -E 's/neondb_owner/OWNER/g'  > backups/struct-neon-$STAMP.txt
diff backups/struct-render-$STAMP.txt backups/struct-neon-$STAMP.txt
grep -c '^migration ' backups/struct-neon-$STAMP.txt                         # 17
grep -c 'force=true'  backups/struct-neon-$STAMP.txt                         # 8
grep -c '^policy '    backups/struct-neon-$STAMP.txt                         # 10
grep -E '^role documind_(api|worker|runtime) ' backups/struct-neon-$STAMP.txt
#   api/worker: login=true bypassrls=false super=false ; runtime: login=false bypassrls=false
grep -E '^func ' backups/struct-neon-$STAMP.txt                              # owners documind_token_router / documind_worker_router, secdef=true
```
**The only acceptable `diff` output (with decision B applied) is exactly these 4 lines**, all caused by the Render write fence (4c):
```
< role documind_api login=false bypassrls=false super=false inherit=…
< role documind_worker login=false bypassrls=false super=false inherit=…
> role documind_api login=true bypassrls=false super=false inherit=…
> role documind_worker login=true bypassrls=false super=false inherit=…
```
Any other difference, including any `documind_runtime` line, means **stop and go to R1**.

**Login test with the new connection URLs** (read-only):
```bash
node -e "
const {Client}=require('./backend/node_modules/pg');const e=require('./backend/node_modules/dotenv').parse(require('fs').readFileSync('backend/.env.migration'));
(async()=>{for(const k of ['NEON_API_DATABASE_URL','NEON_WORKER_DATABASE_URL']){const c=new Client({connectionString:e[k]});await c.connect();
const r=(await c.query('select current_user u, (select rolbypassrls from pg_roles where rolname=current_user) b')).rows[0];console.log(k,'->',r.u,'bypassrls='+r.b);await c.end();}})().catch(x=>{console.log('FAILED',x.code||x.message.replace(/postgres\S+/g,'<redacted>'));process.exit(1)});"
```
**G3 (part 2):** only the 4 expected diff lines; counts 17 / 8 / 10; runtime `login=false bypassrls=false`; both logins work with `bypassrls=false`. Otherwise go to **R1**.

---

## 9. Switching the API and worker
**9a. API** (`documind_api` → Neon)
1. Set the API's `DATABASE_URL` to the value of `NEON_API_DATABASE_URL`, using one of:
   - **Dashboard:** open `.env.migration` in Notepad, copy the value, then Environment → `DATABASE_URL` → Save.
   - **Render API, secret-safe:**
     ```bash
     node -e "
     const fs=require('fs');const key=fs.readFileSync(process.env.USERPROFILE+'/.render-api-key','utf8').trim();
     const e=require('./backend/node_modules/dotenv').parse(fs.readFileSync('backend/.env.migration'));
     fetch('https://api.render.com/v1/services/srv-dc9ga08u01pc7386th2g/env-vars/DATABASE_URL',{method:'PUT',
       headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({value:e.NEON_API_DATABASE_URL})})
       .then(r=>console.log('PUT DATABASE_URL ->',r.status));"
     ```
2. **Resume** the service, then **deploy the same commit** recorded at G0 (expected `76ef30f`, *not* "latest").
   - The write fence makes the order safe: if the old configuration starts briefly, it can't log in to Render and answers 503 rather than writing.
3. Wait for the deploy to show `live`, plus the ~27 s cold start. Then:
   ```bash
   curl -s https://documind-api-lkeg.onrender.com/health/ready     # status ready, postgres up
   ```

**9b. Worker** (`documind_worker` → Neon, **with the approved A1 settings**). The old container is kept for rollback.
```bash
cp backend/.env.worker backend/.env.worker.render-backup          # git-ignored (.env.*)
node -e "
const fs=require('fs');const f='backend/.env.worker';const e=require('./backend/node_modules/dotenv').parse(fs.readFileSync('backend/.env.migration'));
let s=fs.readFileSync(f,'utf8');let n=0;
s=s.replace(/^(DATABASE_URL|WORKER_DATABASE_URL)=[^\r\n]*/gm,(m,k)=>{n++;return k+'='+e.NEON_WORKER_DATABASE_URL;});
if(n!==2) throw new Error('expected 2 keys, found '+n);fs.writeFileSync(f,s);console.log('updated',n,'keys');"
docker rename documind-render-worker documind-render-worker-renderdb
docker run -d --name documind-render-worker --restart unless-stopped \
  --env-file backend/.env.worker \
  -e NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 \
  -e WORKER_MAINTENANCE_INTERVAL_MS=1800000 \
  documind-worker:phase4.5-76ef30f
```
The `/health/live` health check (30 s interval, 60 s start period) comes from the image's `HEALTHCHECK`, so no `--health-*` flags are needed.
- **Why these settings sit on the command line:** they're `docker run` options and container environment values only, so the image, the Dockerfile, the code and `.env.worker`'s other keys are unchanged.
- **`WORKER_MAINTENANCE_INTERVAL_MS` is not set in `.env.worker`** (checked 2026-12-10), so `-e` is its only source. Note the rollback container (`-renderdb`) keeps `300000` (5 min), which is fine against Render.

**Check the settings took effect** (the interval values aren't secret):
```bash
docker inspect documind-render-worker --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -cE '^WORKER_MAINTENANCE_INTERVAL_MS=1800000$'   # 1
docker inspect documind-render-worker --format '{{.Config.Image}}'                                     # documind-worker:phase4.5-76ef30f
docker inspect documind-render-worker --format '{{json .Config.Healthcheck}}' | grep -c '/health/live'   # 1
docker inspect documind-render-worker --format '{{.Config.Healthcheck.Interval}}'                         # 30s
```
After about 60 s, expect "PostgreSQL connected" in the logs and health `healthy`:
```bash
docker inspect documind-render-worker --format '{{.State.Health.Status}}'
docker logs --since 2m documind-render-worker 2>&1 | grep -ciE '"level":"error"|ECONN|terminated'      # 0
```
**Because the health check now only shows the process is alive,** database reachability is confirmed explicitly by the 9c session check, plus a one-off readiness read:
```bash
docker exec documind-render-worker wget -q -O - http://127.0.0.1:9464/health/ready      # postgres up, rabbitmq_consumer up
```

**9c. Session check, by role only:**
```bash
echo "SELECT usename, count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename IS NOT NULL GROUP BY 1;" | neon_sql   # documind_api, documind_worker
echo "SELECT usename, count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename IS NOT NULL GROUP BY 1;" | render_sql # only ankitdocumind
```
The worker's pool closes idle connections, so if `documind_worker` isn't listed at that moment, the `/health/ready` read above (`postgres up`) is sufficient.

**G4:** API ready; worker healthy with the A1 settings confirmed; worker readiness shows postgres up; Render shows only the owner. Otherwise go to **R2**.

---

## 10. Post-cutover functional tests
1. **Automated smoke test** through the public API.
   - It creates 4 uniquely named `smoke-*@example.test` users and 2 organizations, and uses a few Cloudflare AI calls.
   - It covers: auth (including an invalid token and a wrong password), organizations, RBAC, PDF upload, worker processing (B2 → extraction → chunks → embeddings → Qdrant), RAG over SSE, citations, and cross-tenant isolation.
   - Upload processing is triggered directly through RabbitMQ, so the 30-minute A1 intervals don't slow it down.
   ```bash
   node scripts/prod-smoke-test.mjs https://documind-api-lkeg.onrender.com      # exit 0, every check PASS
   ```
2. **Manual check on https://documind52.onrender.com with your own account** (proves the migrated data works):
   - Existing documents are listed and `ready`.
   - An old conversation shows its history and citations.
   - A new question streams, with citations from existing documents.
   - A small upload reaches `ready`.
   - Google sign-in works.
   - A logged-in session survives a reload (refresh tokens were migrated).
3. **Queue check.** Outbox events still `pending` from before the freeze are picked up by the worker's startup or follow-up maintenance run (within about a minute of §9b). Check at **T0+80 (11:20 IST)**, read-only:
   ```bash
   echo "SELECT status, count(*) FROM outbox_events GROUP BY 1;" | neon_sql
   ```
   This isn't a go-live blocker; G5 is.
4. **G5 → go-live:** items 1 and 2 pass. Announce the end of maintenance.
5. **Smoke-test cleanup** (separate approval later). Delete `smoke-*-<RUN>` users and organizations on Neon as the owner; no FORCE window is needed. The single smoke PDF in B2 and its vectors stay orphaned (a few KB) unless removed through the API.

---

## 11. Rollback procedures and decision points
| Gate | When | Failure leads to |
|---|---|---|
| G0 | 09:00 IST prechecks | postpone (21–24 Dec, 10:00 IST) |
| G1 | dump verified (14 entries, checksum OK) | 4b, then **R1** |
| G2 | FORCE count = 8 | **stop; fix FORCE first** (re-run 4b) |
| G3 | fingerprints identical; structure diff = only the 4 fence lines; runtime `f f f` | **R1** |
| G4 | API ready; worker healthy with A1 settings; postgres up | **R2** |
| G5 | smoke test and manual tests pass | **R2** |
| Time limit | G4 not reached by **11:15 IST (05:45 UTC)** | **R1** |

**R1: before the switch.** No data loss.
1. Run 4b if the window is open, and confirm `8`.
2. If fenced, unfence on Render:
   ```sql
   ALTER ROLE documind_api LOGIN;
   ALTER ROLE documind_worker LOGIN;
   ```
3. `docker start documind-render-worker`. This is the original container with its original Render settings (image `phase4.5-76ef30f`, 5-min maintenance interval).
4. Resume the API with no environment change; check `/health/ready`; run the smoke test.
5. Neon is left as it is. Resetting it (deleting and recreating the project) needs separate approval.

**R2: after the switch, before or shortly after go-live**
1. Suspend the API; `docker stop documind-render-worker` (the Neon one).
2. Set the API's `DATABASE_URL` back to the value in `backend/.env.render` (same one-liner, reading `.env.render`). Deploy the same commit.
3. Unfence on Render (`LOGIN` for both roles, as in R1).
4. Swap the worker back:
   ```bash
   docker rm documind-render-worker
   docker rename documind-render-worker-renderdb documind-render-worker
   docker start documind-render-worker
   cp backend/.env.worker.render-backup backend/.env.worker
   ```
   The restored container keeps its original settings; the A1 settings applied only to the Neon container.
5. Resume the API; check health; run the smoke test.
6. **Data written to Neon after the switch isn't carried back.** Before go-live that's only smoke-test data. If real users wrote data, export it from Neon first (owner, no window) and decide case by case.

**R3: after go-live, before 28 Dec.** Prefer fixing forward on Neon. Going back would need a reverse migration and a new export window, as a new plan.

**R4: after 28 Dec.** Render is gone. Recovery is from Neon's 6-hour restore window or snapshot, or from the `backups/` dump into any PostgreSQL 16 database.

**Keep until 28 Dec:**
- the Render database, unchanged apart from the fence;
- `documind-render-worker-renderdb`;
- `backend/.env.worker.render-backup`;
- `backend/.env.migration`.

---

## 12. Expected downtime and schedule (Sunday 20 Dec 2026)
**Planned downtime: about 50 minutes**, 10:00 to about 10:50 IST. **Worst case with rollback: about 90 minutes.**

| IST | UTC | Step | Section |
|---|---|---|---|
| Sat 19 Dec | | Prepare `.env.migration`; read-only rechecks; pull the image; connectivity tests; tell users | 1, 2 |
| **09:00** | 03:30 | **G0** prechecks (IP vs allow list, worker healthy, Neon empty, Render available, deployed commit noted) | 1 |
| 09:50 | 04:20 | Announce that maintenance is starting | — |
| **10:00** | **04:30** | **T0:** suspend the API; stop the worker; check sessions | 3 |
| 10:05 | 04:35 | Open the window; record in-flight work; source fingerprint | 4a |
| 10:08 | 04:38 | Data-only dump; list check; SHA-256 → **G1** | 5 |
| 10:10 | 04:40 | Restore FORCE → **G2** (= 8); write fence | 4b, 4c |
| 10:13 | 04:43 | Neon owner check; migrations (17, then an idempotent rerun); **runtime hardening** | 6a–6c |
| 10:18 | 04:48 | Data-only import; snapshot | 6d, 6e |
| 10:22 | 04:52 | Fingerprint and structure diffs; login test → **G3** | 7, 8 |
| 10:28 | 04:58 | API environment change; resume; deploy the same commit | 9a |
| 10:38 | 05:08 | Worker switch to a new container with the **A1** settings; settings and readiness checks; sessions → **G4** | 9b, 9c |
| 10:42 | 05:12 | Smoke test, manual test → **G5** | 10 |
| **~10:50** | ~05:20 | **Go-live** announced | — |
| 11:15 | 05:45 | Abort deadline if G4 not reached → R1 | 11 |
| 11:20 | 05:50 | Outbox drain check (A1 relay ran at least once) | 10.3 |

**Next-day follow-up, Mon 21 Dec 10:00 IST** (read-only):
- **Neon compute hours** (console → Usage). Expect about 1 CU-hour a day from the worker under A1, plus time the API is in use. Over 3 a day means investigate.
- **Worker:** health, 0 errors, and its database connection confirmed by reading `/health/ready` once.
- **Outbox and jobs:** no rows stuck `pending` or `processing`.
- **Render database:** fenced, idle, still `available` until 28 Dec.

---

## Decisions recorded
- **A (approved):** A1 settings applied only to the new Neon worker container at §9b and checked there. The rollback container keeps the original settings.
- **B (approved):** `ALTER ROLE documind_runtime NOLOGIN NOBYPASSRLS;` is mandatory at §6c, checked at §6c and §8.
- **C (approved):** 20 Dec 2026, 10:00 IST (04:30 UTC). Fallback dates 21–24 Dec; don't start after 26 Dec.

**Still needs your approval separately:**
1. **Production execution** of this runbook. That covers the Render write fence (4c), suspending, resuming and deploying the API, and the worker switch.
2. **The 19 Dec preparation and read-only rechecks** (§1–2).
3. **Smoke-test data cleanup** after go-live.

I'll wait for your explicit approval before running any of it.