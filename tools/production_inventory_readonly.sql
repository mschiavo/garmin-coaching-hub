-- SQL Editor: first verify project ref ipnqliqcftemcpscskpp in the Supabase console.
-- Returns catalog metadata and aggregates only. Run the entire script together.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog;

WITH checks(version, evidence, present) AS (
  VALUES
    ('0034', 'archive state and coverage', to_regclass('coaching.intelligence_state') IS NOT NULL AND to_regclass('coaching.import_coverage') IS NOT NULL),
    ('0035', 'archive invalidation and reconciliation', to_regprocedure('coaching.invalidate_archive_coverage()') IS NOT NULL AND EXISTS (
      SELECT FROM pg_attribute WHERE attrelid = to_regclass('coaching.import_coverage')
        AND attname = 'reconciliation' AND NOT attisdropped)),
    ('0036', 'Planning relations', NOT EXISTS (
      SELECT FROM unnest(ARRAY['plan_cycles','plan_weeks','planned_sessions','training_goals','goal_milestones',
        'session_activity_links','plan_change_events']) AS names(name)
      WHERE to_regclass('planning_private.' || name) IS NULL)),
    ('0037', 'Planning state and revision helper', to_regclass('planning_private.api_state') IS NOT NULL
      AND to_regprocedure('planning_private.bump_api_revision()') IS NOT NULL),
    ('0038', 'Coach decision history and append-only trigger function', to_regclass('planning_private.coach_decisions') IS NOT NULL
      AND to_regprocedure('planning_private.reject_coach_decision_mutation()') IS NOT NULL)
), scoped_tables AS (
  SELECT n.nspname, c.relname, c.oid, c.relrowsecurity, c.relforcerowsecurity, c.relowner, c.relacl
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('coaching','dashboard_private','planning_private') AND c.relkind IN ('r','p')
), rpc AS (
  SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
         p.prosecdef, pg_get_userbyid(p.proowner) AS owner, md5(pg_get_functiondef(p.oid)) AS definition_md5,
         has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
         coalesce(p.proacl, acldefault('f', p.proowner))::text AS acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prokind = 'f'
    AND p.proname ~ '^(dashboard_|planning_)'
)
SELECT 'session' AS section, jsonb_build_object('database',current_database(), 'postgres',current_setting('server_version'),
  'read_only',current_setting('transaction_read_only'), 'isolation',current_setting('transaction_isolation'))::text AS inventory
UNION ALL SELECT 'migration_signals', jsonb_agg(to_jsonb(checks) ORDER BY version)::text FROM checks
UNION ALL SELECT 'migration_ledger', CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
  query_to_xml('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version',false,false,'')::text
  ELSE 'ledger unavailable' END
UNION ALL SELECT 'schema_acl', jsonb_agg(jsonb_build_object('schema',nspname,
  'acl',coalesce(nspacl,acldefault('n',nspowner))::text) ORDER BY nspname)::text
  FROM pg_namespace WHERE nspname IN ('coaching','dashboard_private','planning_private')
UNION ALL SELECT 'tables', jsonb_agg(jsonb_build_object('schema',nspname,'table',relname,
  'owner',pg_get_userbyid(relowner),'rls',relrowsecurity,'force_rls',relforcerowsecurity,
  'acl',coalesce(relacl,acldefault('r',relowner))::text,
  'anon_select',has_table_privilege('anon',oid,'SELECT'),
  'authenticated_select',has_table_privilege('authenticated',oid,'SELECT'),
  'authenticated_write',has_table_privilege('authenticated',oid,'INSERT,UPDATE,DELETE,TRUNCATE'),
  'columns',(SELECT jsonb_object_agg(attname,format_type(atttypid,atttypmod)) FROM pg_attribute WHERE attrelid=st.oid AND attnum>0 AND NOT attisdropped),
  'constraints',(SELECT jsonb_object_agg(conname,convalidated) FROM pg_constraint WHERE conrelid=st.oid),
  'triggers',(SELECT jsonb_object_agg(tgname,tgenabled) FROM pg_trigger WHERE tgrelid=st.oid AND NOT tgisinternal))
  ORDER BY nspname,relname)::text FROM scoped_tables st
UNION ALL SELECT 'policies', jsonb_agg(jsonb_build_object('schema',schemaname,
  'table',tablename,'policy',policyname,'roles',roles,'command',cmd) ORDER BY schemaname,tablename,policyname)::text
  FROM pg_policies WHERE schemaname IN ('coaching','dashboard_private','planning_private')
UNION ALL SELECT 'rpc', jsonb_agg(to_jsonb(rpc) - 'oid' ORDER BY proname,arguments)::text FROM rpc
UNION ALL SELECT 'archive_state', CASE WHEN to_regclass('coaching.intelligence_state') IS NOT NULL THEN
  query_to_xml('SELECT schema_version,revision FROM coaching.intelligence_state',false,false,'')::text ELSE 'absent' END
UNION ALL SELECT 'planning_revision', CASE WHEN to_regclass('planning_private.api_state') IS NOT NULL THEN
  query_to_xml('SELECT revision FROM planning_private.api_state',false,false,'')::text ELSE 'absent' END
UNION ALL SELECT 'allowlist', CASE WHEN to_regclass('dashboard_private.allowed_users') IS NOT NULL THEN
  query_to_xml('SELECT count(*) AS allowed_accounts FROM dashboard_private.allowed_users',false,false,'')::text ELSE 'absent' END
UNION ALL SELECT 'activities', CASE WHEN to_regclass('coaching.garmin_activities') IS NOT NULL THEN query_to_xml($q$
  SELECT count(*) AS activities, count(DISTINCT activity_date) AS days, count(*) FILTER (WHERE activity_date IS NULL) AS undated,
    min(activity_date) AS first_day, max(activity_date) AS last_day, max(synced_at) AS latest_sync
  FROM coaching.garmin_activities$q$,false,false,'')::text ELSE 'absent' END
UNION ALL SELECT 'daily_metrics', CASE WHEN to_regclass('coaching.garmin_daily_metrics') IS NOT NULL THEN query_to_xml($q$
  SELECT count(*) AS days, min(metric_date) AS first_day, max(metric_date) AS last_day, max(synced_at) AS latest_sync,
    count(sleep_data) AS days_with_sleep_payload, count(hrv_data) AS days_with_hrv_payload,
    count(body_battery_data) AS days_with_body_battery_payload, count(stress_data) AS days_with_stress_payload,
    count(daily_summary) AS days_with_summary_payload
  FROM coaching.garmin_daily_metrics$q$,false,false,'')::text ELSE 'absent' END
UNION ALL SELECT 'coverage', CASE WHEN to_regclass('coaching.import_coverage') IS NOT NULL THEN query_to_xml($q$
  SELECT source, count(*) AS tracked_days, min(day) AS first_day, max(day) AS last_day,
    count(*) FILTER (WHERE evidence IS NOT NULL) AS days_with_evidence,
    count(*) FILTER (WHERE attempt_state IS DISTINCT FROM evidence) AS days_without_current_evidence,
    count(*) FILTER (WHERE to_jsonb(c)->>'reconciliation' = 'verified') AS verified_days,
    count(*) FILTER (WHERE to_jsonb(c)->>'reconciliation' IN ('conflict','invalidated')) AS discordant_days
  FROM coaching.import_coverage c GROUP BY source ORDER BY source$q$,false,false,'')::text ELSE 'absent' END;

ROLLBACK;
