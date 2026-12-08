BEGIN;

-- A plan now includes a conservative recovery week after its goal race. Keep the
-- race-time objective's own end date on the event, not on the recovery cycle.
DO $$
DECLARE prior_admin boolean; prior_inherit boolean; prior_set boolean;
BEGIN
  SELECT m.admin_option,m.inherit_option,m.set_option
    INTO prior_admin,prior_inherit,prior_set
  FROM pg_catalog.pg_auth_members m
  WHERE m.roleid='gch_planning_api'::regrole AND m.member='postgres'::regrole
    AND m.grantor='postgres'::regrole;
  IF FOUND THEN
    IF NOT prior_set THEN
      EXECUTE pg_catalog.format('GRANT gch_planning_api TO postgres WITH ADMIN %s, INHERIT %s, SET TRUE',prior_admin,prior_inherit);
      PERFORM pg_catalog.set_config('gch.v46_restore_membership',pg_catalog.format('restore:%s:%s',prior_admin,prior_inherit),true);
    ELSE
      PERFORM pg_catalog.set_config('gch.v46_restore_membership','unchanged',true);
    END IF;
  ELSE
    EXECUTE 'GRANT gch_planning_api TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE';
    PERFORM pg_catalog.set_config('gch.v46_restore_membership','absent',true);
  END IF;
  IF NOT pg_catalog.has_schema_privilege('gch_planning_api','public','CREATE') THEN
    EXECUTE 'GRANT CREATE ON SCHEMA public TO gch_planning_api';
    PERFORM pg_catalog.set_config('gch.v46_restore_schema_create','revoke',true);
  ELSE
    PERFORM pg_catalog.set_config('gch.v46_restore_schema_create','unchanged',true);
  END IF;
END $$;
SET LOCAL ROLE gch_planning_api;
DO $$
DECLARE definition text; replaced text;
BEGIN
  definition:=pg_catalog.pg_get_functiondef(
    'public.planning_approve_generated_plan_v1(uuid,bigint)'::regprocedure);
  replaced:=pg_catalog.replace(definition,
    $old$'s','lower_is_better',
      (proposal.plan->>'startDate')::date,(proposal.plan->>'endDate')::date,proposal.config->>'timezone',$old$,
    $new$'s','lower_is_better',
      (proposal.plan->>'startDate')::date,(proposal.config->'mainRace'->>'date')::date,proposal.config->>'timezone',$new$);
  IF replaced=definition AND pg_catalog.strpos(definition,$marker$proposal.config->'mainRace'->>'date'$marker$)=0 THEN
    RAISE EXCEPTION 'Generated race-goal deadline clause not found';
  END IF;
  IF replaced<>definition THEN EXECUTE replaced; END IF;
  EXECUTE 'REVOKE ALL ON FUNCTION public.planning_approve_generated_plan_v1(uuid,bigint) FROM PUBLIC, anon';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.planning_approve_generated_plan_v1(uuid,bigint) TO authenticated';
END $$;
RESET ROLE;
DO $$
DECLARE state text; parts text[]; create_state text;
BEGIN
  create_state:=pg_catalog.current_setting('gch.v46_restore_schema_create',true);
  IF create_state='revoke' THEN
    EXECUTE 'REVOKE CREATE ON SCHEMA public FROM gch_planning_api';
  ELSIF create_state IS DISTINCT FROM 'unchanged' THEN
    RAISE EXCEPTION 'Cannot restore pre-migration public schema ACL';
  END IF;
  state:=pg_catalog.current_setting('gch.v46_restore_membership',true);
  IF state='absent' THEN
    EXECUTE 'REVOKE gch_planning_api FROM postgres';
  ELSIF state LIKE 'restore:%' THEN
    parts:=pg_catalog.string_to_array(state,':');
    EXECUTE pg_catalog.format('GRANT gch_planning_api TO postgres WITH ADMIN %s, INHERIT %s, SET FALSE',parts[2],parts[3]);
  ELSIF state IS DISTINCT FROM 'unchanged' THEN
    RAISE EXCEPTION 'Cannot restore pre-migration postgres role membership state';
  END IF;
END $$;

NOTIFY pgrst,'reload schema';
COMMIT;
