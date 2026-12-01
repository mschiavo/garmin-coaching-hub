#!/usr/bin/env bash
set -euo pipefail
cd /rehearsal
export PGUSER=postgres
for i in {1..30}; do pg_isready -h 127.0.0.1 -q && break; sleep 1; done
psql -X -v ON_ERROR_STOP=1 -Atc "SHOW server_version"
createdb legacy
psql -Xq -v ON_ERROR_STOP=1 -d legacy -f auth_stub.sql -f supabase/bootstrap.sql -f supabase/dashboard.sql
psql -Xq -v ON_ERROR_STOP=1 -d legacy <<'SQL'
ALTER TABLE coaching.garmin_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE coaching.garmin_daily_metrics ENABLE ROW LEVEL SECURITY;
CREATE ROLE rehearsal_writer NOLOGIN;
GRANT USAGE ON SCHEMA coaching TO rehearsal_writer;
GRANT SELECT, INSERT, UPDATE ON coaching.garmin_activities, coaching.garmin_daily_metrics TO rehearsal_writer;
CREATE POLICY writer_activities ON coaching.garmin_activities TO rehearsal_writer USING (true) WITH CHECK (true);
CREATE POLICY writer_daily ON coaching.garmin_daily_metrics TO rehearsal_writer USING (true) WITH CHECK (true);
INSERT INTO dashboard_private.allowed_users(user_id) VALUES ('00000000-0000-0000-0000-000000000001');
INSERT INTO coaching.garmin_activities
SELECT i, DATE '2026-01-06' + (i-1)%117, 'running', '{"summary":{"distance":6000}}'
FROM generate_series(1,121) i;
INSERT INTO coaching.garmin_daily_metrics
SELECT DATE '2026-01-01'+i,'{}','{}','[]','[]','{}' FROM generate_series(0,334) i;
SQL

snapshot() {
  psql -XAtq -v ON_ERROR_STOP=1 -d "$1" <<'SQL'
SET TIME ZONE 'UTC';
SELECT count(*), count(DISTINCT activity_date), md5(jsonb_agg(to_jsonb(a) ORDER BY activity_id)::text)
FROM coaching.garmin_activities a;
SELECT count(*), md5(jsonb_agg(to_jsonb(d) ORDER BY metric_date)::text) FROM coaching.garmin_daily_metrics d;
SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,coalesce(c.relacl,acldefault('r',c.relowner))
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='coaching' AND c.relname IN ('garmin_activities','garmin_daily_metrics') ORDER BY 1;
SELECT policyname,tablename,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='coaching' ORDER BY 1;
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid IN
 ('coaching.garmin_activities'::regclass,'coaching.garmin_daily_metrics'::regclass,
  'dashboard_private.allowed_users'::regclass) ORDER BY 1;
SELECT md5(pg_get_functiondef('public.dashboard_data()'::regprocedure)),
  has_function_privilege('authenticated','public.dashboard_data()','EXECUTE'),
  has_function_privilege('anon','public.dashboard_data()','EXECUTE');
SELECT count(*), md5(jsonb_agg(to_jsonb(u) ORDER BY user_id)::text) FROM dashboard_private.allowed_users u;
SQL
}

pg_dump -Fc -n coaching -n dashboard_private -n public -T 'public.*' \
  --exclude-table-data=dashboard_private.allowed_users -f before.dump legacy
pg_dump -Fc --data-only -t dashboard_private.allowed_users -f allowlist.dump legacy
sha256sum before.dump allowlist.dump > backup.sha256
sha256sum -c backup.sha256
pg_restore -l before.dump > backup.toc
! grep -q 'TABLE DATA dashboard_private allowed_users' backup.toc
sed -E '/^[0-9]+;[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+SCHEMA[[:space:]]+-[[:space:]]+public[[:space:]]/s/^/;/' backup.toc > restore.toc
createdb restored
psql -Xq -v ON_ERROR_STOP=1 -d restored -f auth_stub.sql
pg_restore --exit-on-error --single-transaction --use-list=restore.toc -d restored before.dump
[[ $(psql -XAtq -d restored -c 'SELECT count(*) FROM dashboard_private.allowed_users') == 0 ]]
pg_restore --exit-on-error --single-transaction -d restored allowlist.dump
snapshot legacy > original
snapshot restored > baseline
diff -u original baseline
echo 'Backup verificato con restore, storico, allowlist sintetica, ACL, RLS e vincoli equivalenti'

python3 tools/assemble_v43_upgrade.py > upgrade.sql
if psql -Xq -v ON_ERROR_STOP=1 -d restored -f upgrade.sql > autocommit.log 2>&1; then
  echo 'Atteso rifiuto della modalità autocommit' >&2
  exit 1
fi
grep -q 'Use psql with --single-transaction' autocommit.log
printf 'SELECT 1/0;\n' > fault.sql
if psql -Xq -v ON_ERROR_STOP=1 --single-transaction -d restored -f upgrade.sql -f fault.sql > fault.log 2>&1; then
  echo 'Atteso rollback dell’intero upgrade' >&2
  exit 1
fi
grep -q 'division by zero' fault.log || { cat fault.log >&2; exit 1; }
[[ $(psql -XAtq -d restored -c "SELECT to_regclass('coaching.intelligence_state') IS NULL AND to_regnamespace('planning_private') IS NULL") == t ]]
snapshot restored > after-fault
diff -u baseline after-fault
echo 'Errore iniettato e rollback completo verificati'
psql -Xq -v ON_ERROR_STOP=1 --single-transaction -d restored -f upgrade.sql
snapshot restored > upgraded
diff -u baseline upgraded
if psql -Xq -v ON_ERROR_STOP=1 --single-transaction -d restored -f upgrade.sql > repeat.log 2>&1; then
  echo 'Atteso rifiuto della seconda applicazione' >&2
  exit 1
fi
grep -q 'requires the inventoried legacy database' repeat.log

psql -Xq -v ON_ERROR_STOP=1 -d restored <<'SQL'
DO $$
BEGIN
  IF (SELECT count(*) FROM coaching.import_coverage) <> 0 OR
     to_regclass('planning_private.coach_decisions') IS NULL OR
     has_function_privilege('anon','public.dashboard_metadata_v2(text,text)','EXECUTE') OR
     has_table_privilege('authenticated','coaching.garmin_daily_metrics','SELECT') THEN
    RAISE EXCEPTION 'Contratto post-upgrade inatteso';
  END IF;
END $$;
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000001',true);
DO $$
BEGIN
  IF public.dashboard_data() IS NULL OR (public.dashboard_metadata_v2()->>'reliability_version')::integer IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'RPC dashboard incompatibili';
  END IF;
END $$;
SELECT set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000002',true);
DO $$
BEGIN
  PERFORM public.dashboard_metadata_v2();
  RAISE EXCEPTION 'Account fuori allowlist ammesso';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
ROLLBACK;
SQL
echo 'Upgrade 0034–0038, conservazione storico e compatibilità RPC verificati'

# Reuse the exact two SQL statements from main's save_to_supabase, without Garmin/API access.
python3 - <<'PY' > writer.sql
import ast
from pathlib import Path
tree = ast.parse(Path("legacy_writer.py").read_text())
save = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "save_to_supabase")
queries = [
    node.args[0].value for node in ast.walk(save)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
    and node.func.attr == "execute" and isinstance(node.args[0], ast.Constant)
]
fixtures = [
    ("1", "'2026-01-06'", "'running'", "'{\"summary\":{\"distance\":6100}}'"),
    ("'2026-01-01'", "'{}'", "'{}'", "'[]'", "'[]'", "'{}'"),
]
assert len(queries) == len(fixtures)
print("BEGIN; SET LOCAL ROLE rehearsal_writer;")
for query, values in zip(queries, fixtures, strict=True):
    assert query.count("%s") == len(values)
    print(query.replace("%s", "{}").format(*values), ";")
print("COMMIT;")
PY
psql -Xq -v ON_ERROR_STOP=1 -d restored -f writer.sql
[[ $(psql -XAtq -d restored -c "SELECT revision > 0 AND NOT EXISTS (SELECT FROM coaching.import_coverage) FROM coaching.intelligence_state") == t ]]
echo 'UPSERT del writer main compatibili con ruolo minimo; nessuna coverage inventata'
