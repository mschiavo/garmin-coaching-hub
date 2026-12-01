BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
DO $$
BEGIN
  IF to_regclass('planning_private.api_state') IS NULL OR to_regclass('planning_private.coach_decisions') IS NULL THEN
    RAISE EXCEPTION 'Inventario V4.3 incompleto';
  END IF;
END
$$;

SELECT format(
  'SELECT %L, count(*), md5(coalesce(string_agg(md5(to_jsonb(t)::text), '''' ORDER BY md5(to_jsonb(t)::text)), '''')) FROM %I.%I t',
  tablename, schemaname, tablename)
FROM pg_tables WHERE schemaname = 'planning_private' ORDER BY tablename
\gexec

SELECT nspname, coalesce(nspacl, acldefault('n', nspowner))
FROM pg_namespace WHERE nspname = 'planning_private';

SELECT d.defaclobjtype, d.defaclacl::text
FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
WHERE n.nspname = 'planning_private' ORDER BY 1, 2;

SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
       coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'planning_private' AND c.relkind NOT IN ('i', 'I') ORDER BY 1;

SELECT c.relname, k.conname, k.convalidated, pg_get_constraintdef(k.oid)
FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'planning_private' ORDER BY 1, 2;

SELECT c.relname, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid)
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'planning_private' AND NOT t.tgisinternal ORDER BY 1, 2;

SELECT tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies WHERE schemaname = 'planning_private' ORDER BY 1, 2;

SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
       md5(pg_get_functiondef(p.oid)), p.prosecdef, coalesce(p.proacl, acldefault('f', p.proowner))
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prokind = 'f' AND (n.nspname = 'planning_private' OR
  (n.nspname = 'public' AND p.proname ~ '^(planning|coach)_'))
ORDER BY 1, 2, 3;

ROLLBACK;
