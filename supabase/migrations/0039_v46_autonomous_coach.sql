BEGIN;

DO $$
BEGIN
  IF to_regclass('planning_private.plan_cycles') IS NULL
     OR to_regclass('planning_private.coach_decisions') IS NULL THEN
    RAISE EXCEPTION 'V4.6 requires Planning migrations 0036-0038';
  END IF;
END $$;

-- Planning records become account-owned. Existing records can only be claimed
-- automatically when the allowlist has exactly one identity; otherwise stop.
DO $$
DECLARE allowed_count integer;
BEGIN
  SELECT count(*) INTO allowed_count FROM dashboard_private.allowed_users;
  IF allowed_count <> 1 AND (
    EXISTS (SELECT 1 FROM planning_private.plan_cycles) OR
    EXISTS (SELECT 1 FROM planning_private.planned_sessions) OR
    EXISTS (SELECT 1 FROM planning_private.plan_weeks) OR
    EXISTS (SELECT 1 FROM planning_private.training_goals) OR
    EXISTS (SELECT 1 FROM planning_private.goal_milestones) OR
    EXISTS (SELECT 1 FROM planning_private.session_activity_links) OR
    EXISTS (SELECT 1 FROM planning_private.plan_change_events)
  ) THEN
    RAISE EXCEPTION 'Existing Planning ownership is ambiguous; resolve it before V4.6';
  END IF;
END $$;

CREATE ROLE gch_planning_api NOLOGIN NOINHERIT NOBYPASSRLS;
ALTER ROLE gch_planning_api NOLOGIN NOINHERIT NOBYPASSRLS;

ALTER TABLE planning_private.plan_cycles ADD COLUMN owner_id uuid;
ALTER TABLE planning_private.plan_weeks ADD COLUMN owner_id uuid;
ALTER TABLE planning_private.planned_sessions ADD COLUMN owner_id uuid;
ALTER TABLE planning_private.training_goals ADD COLUMN owner_id uuid;
ALTER TABLE planning_private.goal_milestones ADD COLUMN owner_id uuid;
ALTER TABLE planning_private.session_activity_links ADD COLUMN owner_id uuid;
ALTER TABLE planning_private.plan_change_events ADD COLUMN owner_id uuid;

UPDATE planning_private.plan_cycles SET owner_id=(SELECT user_id FROM dashboard_private.allowed_users LIMIT 1);
UPDATE planning_private.plan_weeks w SET owner_id=c.owner_id FROM planning_private.plan_cycles c WHERE c.id=w.cycle_id;
UPDATE planning_private.planned_sessions s SET owner_id=coalesce(c.owner_id,(SELECT user_id FROM dashboard_private.allowed_users LIMIT 1))
  FROM planning_private.plan_cycles c WHERE c.id=s.cycle_id;
UPDATE planning_private.planned_sessions SET owner_id=(SELECT user_id FROM dashboard_private.allowed_users LIMIT 1) WHERE owner_id IS NULL;
UPDATE planning_private.training_goals g SET owner_id=coalesce(c.owner_id,(SELECT user_id FROM dashboard_private.allowed_users LIMIT 1))
  FROM planning_private.plan_cycles c WHERE c.id=g.cycle_id;
UPDATE planning_private.training_goals SET owner_id=(SELECT user_id FROM dashboard_private.allowed_users LIMIT 1) WHERE owner_id IS NULL;
UPDATE planning_private.goal_milestones m SET owner_id=g.owner_id FROM planning_private.training_goals g WHERE g.id=m.goal_id;
UPDATE planning_private.session_activity_links l SET owner_id=s.owner_id FROM planning_private.planned_sessions s WHERE s.id=l.session_id;
UPDATE planning_private.plan_change_events SET owner_id=coalesce(actor_id,(SELECT user_id FROM dashboard_private.allowed_users LIMIT 1));

ALTER TABLE planning_private.plan_cycles ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.plan_weeks ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.planned_sessions ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.training_goals ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.goal_milestones ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.session_activity_links ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.plan_change_events ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE planning_private.plan_cycles ADD CONSTRAINT plan_cycles_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE planning_private.plan_weeks ADD CONSTRAINT plan_weeks_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE planning_private.planned_sessions ADD CONSTRAINT planned_sessions_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE planning_private.training_goals ADD CONSTRAINT training_goals_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE planning_private.goal_milestones ADD CONSTRAINT goal_milestones_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE planning_private.session_activity_links ADD CONSTRAINT session_links_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE planning_private.plan_change_events ADD CONSTRAINT plan_events_owner_fk FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;

ALTER TABLE planning_private.planned_sessions
  ADD COLUMN workout_spec jsonb,
  ADD CONSTRAINT planned_sessions_workout_spec_check CHECK (
    workout_spec IS NULL OR (
      pg_catalog.jsonb_typeof(workout_spec)='object' AND workout_spec->>'version'='gch-workout-spec/1' AND
      CASE WHEN pg_catalog.jsonb_typeof(workout_spec->'blocks')='array'
        THEN pg_catalog.jsonb_array_length(workout_spec->'blocks') BETWEEN 1 AND 40 ELSE false END AND
      pg_catalog.pg_column_size(workout_spec)<=16384
    )
  );

CREATE FUNCTION planning_private.clear_quality_spec_on_easy_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.session_type='quality' AND NEW.session_type='easy' THEN
    NEW.workout_spec:=NULL;
    NEW.description:='Seduta convertita in corsa facile su decisione esplicita dell’atleta. I blocchi di qualità sono stati rimossi; distanza e durata pianificate restano visibili per revisione.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER clear_quality_spec_on_easy_change
  BEFORE UPDATE OF session_type ON planning_private.planned_sessions
  FOR EACH ROW EXECUTE FUNCTION planning_private.clear_quality_spec_on_easy_change();

CREATE OR REPLACE FUNCTION planning_private.cycle_json(p_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('id',c.id::text,'name',c.name,'start_date',c.start_date::text,
    'end_date',c.end_date::text,'timezone',c.timezone,'status',c.status,'revision',c.revision::text)
  FROM planning_private.plan_cycles c WHERE c.id=p_id AND c.owner_id=auth.uid()
$$;
CREATE OR REPLACE FUNCTION planning_private.session_json(p_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('id',s.id::text,'cycle_id',s.cycle_id::text,
    'week_start',w.week_start::text,'session_date',s.session_date::text,'sport',s.sport,
    'session_type',s.session_type,'title',s.title,'description',s.description,'notes',s.notes,
    'target_distance_m',s.target_distance_m::text,'target_duration_s',s.target_duration_s::text,'workout_spec',s.workout_spec,
    'status',s.status,'completion_kind',s.completion_kind,'revision',s.revision::text)
  FROM planning_private.planned_sessions s LEFT JOIN planning_private.plan_weeks w ON w.id=s.week_id
  WHERE s.id=p_id AND s.owner_id=auth.uid()
$$;

CREATE OR REPLACE FUNCTION planning_private.validate_activity_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.unlinked_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM coaching.garmin_activities a WHERE a.activity_id=NEW.activity_id
  ) THEN RAISE EXCEPTION 'Activity is unavailable for linking' USING ERRCODE='23503'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION planning_private.activity_exists(p_activity_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM coaching.garmin_activities a WHERE a.activity_id=p_activity_id)
$$;

-- Migration 0038's decision RPC locks the archive revision with SELECT FOR SHARE.
-- Keep the lock in a narrow postgres-owned helper instead of granting UPDATE on
-- the Garmin state table to the non-login API function owner.
CREATE FUNCTION planning_private.lock_archive_revision() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE current_revision bigint;
BEGIN
  SELECT revision INTO current_revision FROM coaching.intelligence_state WHERE singleton FOR SHARE;
  RETURN current_revision;
END $$;
REVOKE ALL ON FUNCTION planning_private.lock_archive_revision() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION planning_private.lock_archive_revision() TO gch_planning_api;

CREATE FUNCTION planning_private.assign_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE expected_owner uuid;
BEGIN
  IF TG_OP='UPDATE' AND NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'Planning ownership is immutable' USING ERRCODE='42501';
  END IF;
  IF TG_TABLE_NAME='plan_cycles' THEN
    expected_owner:=auth.uid();
  ELSIF TG_TABLE_NAME='plan_weeks' THEN
    SELECT owner_id INTO expected_owner FROM planning_private.plan_cycles WHERE id=NEW.cycle_id;
  ELSIF TG_TABLE_NAME='planned_sessions' THEN
    IF NEW.cycle_id IS NULL THEN expected_owner:=auth.uid();
    ELSE SELECT owner_id INTO expected_owner FROM planning_private.plan_cycles WHERE id=NEW.cycle_id; END IF;
  ELSIF TG_TABLE_NAME='training_goals' THEN
    IF NEW.cycle_id IS NULL THEN expected_owner:=auth.uid();
    ELSE SELECT owner_id INTO expected_owner FROM planning_private.plan_cycles WHERE id=NEW.cycle_id; END IF;
  ELSIF TG_TABLE_NAME='goal_milestones' THEN
    SELECT owner_id INTO expected_owner FROM planning_private.training_goals WHERE id=NEW.goal_id;
  ELSIF TG_TABLE_NAME='session_activity_links' THEN
    SELECT owner_id INTO expected_owner FROM planning_private.planned_sessions WHERE id=NEW.session_id;
  ELSIF TG_TABLE_NAME='plan_change_events' THEN
    expected_owner:=coalesce(NEW.actor_id,auth.uid());
  END IF;
  IF expected_owner IS NULL OR expected_owner IS DISTINCT FROM auth.uid()
     OR (NEW.owner_id IS NOT NULL AND NEW.owner_id IS DISTINCT FROM expected_owner) THEN
    RAISE EXCEPTION 'Planning ownership check failed' USING ERRCODE='42501';
  END IF;
  NEW.owner_id:=expected_owner;
  RETURN NEW;
END $$;

CREATE TRIGGER plan_cycles_owner BEFORE INSERT OR UPDATE ON planning_private.plan_cycles FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();
CREATE TRIGGER plan_weeks_owner BEFORE INSERT OR UPDATE ON planning_private.plan_weeks FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();
CREATE TRIGGER planned_sessions_owner BEFORE INSERT OR UPDATE ON planning_private.planned_sessions FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();
CREATE TRIGGER training_goals_owner BEFORE INSERT OR UPDATE ON planning_private.training_goals FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();
CREATE TRIGGER goal_milestones_owner BEFORE INSERT OR UPDATE ON planning_private.goal_milestones FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();
CREATE TRIGGER session_links_owner BEFORE INSERT OR UPDATE ON planning_private.session_activity_links FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();
CREATE TRIGGER plan_events_owner BEFORE INSERT OR UPDATE ON planning_private.plan_change_events FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();

CREATE FUNCTION planning_private.own_row(p_owner uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT p_owner=auth.uid() $$;
GRANT EXECUTE ON FUNCTION planning_private.own_row(uuid) TO gch_planning_api;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['plan_cycles','plan_weeks','planned_sessions','training_goals','goal_milestones','session_activity_links','plan_change_events'] LOOP
    EXECUTE format('CREATE POLICY v46_owner_select ON planning_private.%I FOR SELECT TO gch_planning_api USING (planning_private.own_row(owner_id))',t);
    EXECUTE format('CREATE POLICY v46_owner_insert ON planning_private.%I FOR INSERT TO gch_planning_api WITH CHECK (planning_private.own_row(owner_id))',t);
    EXECUTE format('CREATE POLICY v46_owner_update ON planning_private.%I FOR UPDATE TO gch_planning_api USING (planning_private.own_row(owner_id)) WITH CHECK (planning_private.own_row(owner_id))',t);
  END LOOP;
END $$;

CREATE POLICY v46_decisions_owner_select ON planning_private.coach_decisions FOR SELECT TO gch_planning_api USING (actor_id=auth.uid());
CREATE POLICY v46_decisions_owner_insert ON planning_private.coach_decisions FOR INSERT TO gch_planning_api WITH CHECK (actor_id=auth.uid());
CREATE POLICY v46_api_state_read ON planning_private.api_state FOR SELECT TO gch_planning_api USING (true);
-- Row-locking snapshot reads require an UPDATE policy even though the public
-- RPC never updates api_state directly; actual revision bumps stay in the
-- postgres-owned SECURITY DEFINER helper.
CREATE POLICY v46_api_state_lock ON planning_private.api_state FOR UPDATE TO gch_planning_api USING (true) WITH CHECK (true);
CREATE FUNCTION planning_private.api_archive_access() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM dashboard_private.allowed_users a WHERE a.user_id=auth.uid()
  )
$$;
REVOKE ALL ON FUNCTION planning_private.api_archive_access() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION planning_private.api_archive_access() TO gch_planning_api;
GRANT USAGE ON SCHEMA coaching TO gch_planning_api;
GRANT SELECT ON coaching.garmin_activities,coaching.import_coverage,coaching.intelligence_state TO gch_planning_api;
CREATE POLICY v46_planning_api_archive_read ON coaching.garmin_activities FOR SELECT TO gch_planning_api USING (planning_private.api_archive_access());
CREATE POLICY v46_planning_api_coverage_read ON coaching.import_coverage FOR SELECT TO gch_planning_api USING (planning_private.api_archive_access());
CREATE POLICY v46_planning_api_state_read ON coaching.intelligence_state FOR SELECT TO gch_planning_api USING (planning_private.api_archive_access());

CREATE TABLE planning_private.generated_plan_proposals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  proposal_key text NOT NULL CHECK (pg_catalog.length(proposal_key) BETWEEN 12 AND 160),
  expected_api_revision bigint NOT NULL CHECK (expected_api_revision>=0),
  config jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(config)='object'),
  evidence jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(evidence)='object'),
  plan jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(plan)='object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  cycle_id uuid REFERENCES planning_private.plan_cycles(id) ON DELETE RESTRICT,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  decided_at timestamptz,
  UNIQUE(owner_id,proposal_key),
  UNIQUE(cycle_id),
  CHECK ((status='approved')=(cycle_id IS NOT NULL))
);
ALTER TABLE planning_private.generated_plan_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE planning_private.generated_plan_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY generated_plan_owner_select ON planning_private.generated_plan_proposals FOR SELECT TO gch_planning_api USING (owner_id=auth.uid());
CREATE POLICY generated_plan_owner_insert ON planning_private.generated_plan_proposals FOR INSERT TO gch_planning_api WITH CHECK (owner_id=auth.uid());
CREATE POLICY generated_plan_owner_update ON planning_private.generated_plan_proposals FOR UPDATE TO gch_planning_api USING (owner_id=auth.uid()) WITH CHECK (owner_id=auth.uid());

CREATE TABLE planning_private.generated_plan_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  proposal_id uuid NOT NULL REFERENCES planning_private.generated_plan_proposals(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  event_kind text NOT NULL CHECK (event_kind IN ('created','approved','rejected')),
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  revision bigint NOT NULL CHECK (revision>0)
);
ALTER TABLE planning_private.generated_plan_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE planning_private.generated_plan_events FORCE ROW LEVEL SECURITY;
CREATE POLICY generated_plan_event_owner_select ON planning_private.generated_plan_events FOR SELECT TO gch_planning_api USING (owner_id=auth.uid());
CREATE POLICY generated_plan_event_owner_insert ON planning_private.generated_plan_events FOR INSERT TO gch_planning_api WITH CHECK (owner_id=auth.uid());
CREATE FUNCTION planning_private.reject_generated_event_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'Generated plan events are append-only' USING ERRCODE='55000'; END $$;
CREATE TRIGGER generated_events_immutable BEFORE UPDATE OR DELETE ON planning_private.generated_plan_events FOR EACH ROW EXECUTE FUNCTION planning_private.reject_generated_event_mutation();
CREATE TRIGGER generated_events_no_truncate BEFORE TRUNCATE ON planning_private.generated_plan_events FOR EACH STATEMENT EXECUTE FUNCTION planning_private.reject_generated_event_mutation();

CREATE FUNCTION public.planning_save_generated_plan_v1(
  p_proposal_key text,p_expected_api_revision bigint,p_config jsonb,p_evidence jsonb,p_plan jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; saved planning_private.generated_plan_proposals%ROWTYPE; current_revision bigint;
BEGIN
  subject:=planning_private.require_allowed_user();
  IF p_proposal_key IS NULL OR pg_catalog.length(p_proposal_key) NOT BETWEEN 12 AND 160
    OR p_expected_api_revision IS NULL OR p_expected_api_revision<0
    OR p_config IS NULL OR pg_catalog.jsonb_typeof(p_config)<>'object'
    OR p_evidence IS NULL OR pg_catalog.jsonb_typeof(p_evidence)<>'object'
    OR p_plan IS NULL OR pg_catalog.jsonb_typeof(p_plan)<>'object'
    OR p_plan->>'status'<>'ready' OR p_plan->>'algorithmVersion'<>'gch-plan/0.3.0'
    OR p_plan->>'proposalKey' IS DISTINCT FROM p_proposal_key
    OR pg_catalog.jsonb_typeof(p_plan->'weeks')<>'array'
    OR pg_catalog.jsonb_array_length(p_plan->'weeks') NOT BETWEEN 1 AND 53 THEN
    RAISE EXCEPTION 'Invalid generated plan proposal' USING ERRCODE='22023';
  END IF;
  SELECT revision INTO current_revision FROM planning_private.api_state WHERE singleton FOR SHARE;
  IF p_expected_api_revision<>current_revision THEN RAISE EXCEPTION 'Planning snapshot changed' USING ERRCODE='40001'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(subject::text||':'||p_proposal_key,7410039));
  SELECT * INTO saved FROM planning_private.generated_plan_proposals WHERE owner_id=subject AND proposal_key=p_proposal_key FOR UPDATE;
  IF FOUND THEN
    IF saved.config<>p_config OR saved.evidence<>p_evidence OR saved.plan<>p_plan THEN
      RAISE EXCEPTION 'Proposal key reused with different content' USING ERRCODE='23505';
    END IF;
    RETURN pg_catalog.jsonb_build_object('proposal_id',saved.id::text,'status',saved.status,'revision',saved.revision::text,'idempotent',true,'cycle_id',saved.cycle_id::text);
  END IF;
  INSERT INTO planning_private.generated_plan_proposals(owner_id,proposal_key,expected_api_revision,config,evidence,plan)
  VALUES(subject,p_proposal_key,p_expected_api_revision,p_config,p_evidence,p_plan) RETURNING * INTO saved;
  INSERT INTO planning_private.generated_plan_events(proposal_id,owner_id,event_kind,revision) VALUES(saved.id,subject,'created',1);
  RETURN pg_catalog.jsonb_build_object('proposal_id',saved.id::text,'status',saved.status,'revision',saved.revision::text,'idempotent',false,'cycle_id',NULL);
END $$;

CREATE FUNCTION public.planning_approve_generated_plan_v1(p_proposal_id uuid,p_expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; proposal planning_private.generated_plan_proposals%ROWTYPE; new_cycle_id uuid; cycle_revision bigint;
  api_revision bigint; week jsonb; workout jsonb; block jsonb; week_id uuid; week_start date; ordinal integer; cycle_name text; session_id uuid;
  prior_cycle record; prior_goal record;
BEGIN
  subject:=planning_private.require_allowed_user();
  SELECT * INTO proposal FROM planning_private.generated_plan_proposals WHERE id=p_proposal_id AND owner_id=subject FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Generated plan unavailable' USING ERRCODE='23503'; END IF;
  IF proposal.status='approved' THEN
    RETURN pg_catalog.jsonb_build_object('proposal_id',proposal.id::text,'status','approved','cycle_id',proposal.cycle_id::text,'revision',proposal.revision::text,'idempotent',true);
  END IF;
  IF proposal.status<>'pending' OR proposal.revision<>p_expected_revision THEN RAISE EXCEPTION 'Generated plan revision conflict' USING ERRCODE='40001'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(7410037,1);
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR SHARE;
  IF proposal.expected_api_revision<>api_revision THEN RAISE EXCEPTION 'Planning changed since proposal generation' USING ERRCODE='40001'; END IF;
  IF proposal.plan->>'status'<>'ready' OR pg_catalog.jsonb_typeof(proposal.plan->'weeks')<>'array' THEN RAISE EXCEPTION 'Stored plan is invalid' USING ERRCODE='22023'; END IF;
  FOR prior_cycle IN SELECT id,revision FROM planning_private.plan_cycles WHERE owner_id=subject AND status='active' ORDER BY id FOR UPDATE LOOP
    UPDATE planning_private.plan_cycles SET status='archived',revision=prior_cycle.revision+1,updated_at=pg_catalog.clock_timestamp() WHERE id=prior_cycle.id;
    INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id,owner_id)
      VALUES('cycle',prior_cycle.id,prior_cycle.revision+1,'edited',subject,subject);
    FOR prior_goal IN SELECT id,revision FROM planning_private.training_goals WHERE cycle_id=prior_cycle.id AND status='active' ORDER BY id FOR UPDATE LOOP
      UPDATE planning_private.training_goals SET status='archived',revision=prior_goal.revision+1,updated_at=pg_catalog.clock_timestamp() WHERE id=prior_goal.id;
      INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id,owner_id)
        VALUES('goal',prior_goal.id,prior_goal.revision+1,'edited',subject,subject);
    END LOOP;
  END LOOP;
  cycle_name:=coalesce(nullif(pg_catalog.btrim(proposal.config->>'name'),''),'Preparazione')||' · '||coalesce(proposal.config->>'goal','piano');
  IF pg_catalog.length(cycle_name)>120 THEN cycle_name:=pg_catalog.left(cycle_name,120); END IF;
  INSERT INTO planning_private.plan_cycles(name,start_date,end_date,timezone,status,owner_id)
  VALUES(cycle_name,(proposal.plan->>'startDate')::date,(proposal.plan->>'endDate')::date,proposal.config->>'timezone','active',subject)
  RETURNING id,revision INTO new_cycle_id,cycle_revision;
  IF proposal.config->'mainRace' IS NOT NULL AND proposal.config->'mainRace'<>'null'::jsonb
     AND nullif(proposal.config->'mainRace'->>'targetTimeSeconds','') IS NOT NULL THEN
    INSERT INTO planning_private.training_goals(cycle_id,owner_id,scope,metric,target,unit,direction,start_date,end_date,timezone,event_name)
    VALUES(new_cycle_id,subject,'race','race_time',(proposal.config->'mainRace'->>'targetTimeSeconds')::numeric,'s','lower_is_better',
      (proposal.plan->>'startDate')::date,(proposal.plan->>'endDate')::date,proposal.config->>'timezone',
      pg_catalog.left(proposal.config->'mainRace'->>'name',160));
  ELSIF proposal.config->>'goal' IN ('5k','10k','half_marathon','marathon') THEN
    INSERT INTO planning_private.training_goals(cycle_id,owner_id,scope,metric,target,unit,direction,start_date,end_date,timezone)
    VALUES(new_cycle_id,subject,'block','distance',CASE proposal.config->>'goal' WHEN '5k' THEN 5000 WHEN '10k' THEN 10000 WHEN 'half_marathon' THEN 21097.5 ELSE 42195 END,
      'm','at_least',(proposal.plan->>'startDate')::date,(proposal.plan->>'endDate')::date,proposal.config->>'timezone');
  ELSE
    INSERT INTO planning_private.training_goals(cycle_id,owner_id,scope,metric,target,unit,direction,start_date,end_date,timezone)
    VALUES(new_cycle_id,subject,'week','sessions',coalesce(nullif(proposal.config#>>'{availability,sessionsPerWeek}','')::numeric,2),
      'sessions','at_least',(proposal.plan->>'startDate')::date,least((proposal.plan->>'endDate')::date,(proposal.plan->>'startDate')::date+6),proposal.config->>'timezone');
  END IF;
  FOR week IN SELECT value FROM pg_catalog.jsonb_array_elements(proposal.plan->'weeks') LOOP
    week_start:=(week->>'start')::date;
    IF extract(isodow FROM week_start)<>1 OR pg_catalog.jsonb_typeof(week->'workouts')<>'array'
       OR pg_catalog.jsonb_array_length(week->'workouts')>8 THEN RAISE EXCEPTION 'Invalid week in generated plan' USING ERRCODE='22023'; END IF;
    INSERT INTO planning_private.plan_weeks(cycle_id,owner_id,week_start,ordinal,title,note,target_distance_m,target_sessions)
    VALUES(new_cycle_id,subject,week_start,coalesce((week->>'number')::integer,0),week->>'phase',week->>'note',nullif(week->>'targetDistanceM','')::numeric,nullif(week->>'targetSessions','')::integer)
    RETURNING id INTO week_id;
    INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id,owner_id)
    VALUES('week',week_id,1,'created',subject,subject);
    ordinal:=0;
    FOR workout IN SELECT value FROM pg_catalog.jsonb_array_elements(week->'workouts') LOOP
      IF (workout->>'date')::date NOT BETWEEN (proposal.plan->>'startDate')::date AND (proposal.plan->>'endDate')::date
         OR workout->>'type' NOT IN ('easy','long','quality','race','rest') THEN RAISE EXCEPTION 'Invalid session in generated plan' USING ERRCODE='22023'; END IF;
      IF workout ? 'structuredBlocks' AND workout->'structuredBlocks'<>'null'::jsonb THEN
        IF workout->>'type'<>'quality' OR pg_catalog.jsonb_typeof(workout->'structuredBlocks')<>'array'
          OR pg_catalog.jsonb_array_length(workout->'structuredBlocks') NOT BETWEEN 1 AND 40 THEN
          RAISE EXCEPTION 'Invalid structured workout' USING ERRCODE='22023';
        END IF;
        FOR block IN SELECT value FROM pg_catalog.jsonb_array_elements(workout->'structuredBlocks') LOOP
          IF pg_catalog.jsonb_typeof(block)<>'object' OR block->>'type' NOT IN ('warmup','active','recovery','cooldown') OR
             NOT (block ? 'distanceM') OR NOT (block ? 'durationS') OR
             (block ? 'distanceM' AND pg_catalog.jsonb_typeof(block->'distanceM') NOT IN ('number','null')) OR
             (block ? 'durationS' AND pg_catalog.jsonb_typeof(block->'durationS') NOT IN ('number','null')) OR
             (pg_catalog.jsonb_typeof(block->'distanceM')='number' AND (block->>'distanceM')::numeric NOT BETWEEN 1 AND 100000) OR
             (pg_catalog.jsonb_typeof(block->'durationS')='number' AND (block->>'durationS')::numeric NOT BETWEEN 1 AND 86400) OR
             (pg_catalog.jsonb_typeof(block->'distanceM')='null' AND pg_catalog.jsonb_typeof(block->'durationS')='null') THEN
            RAISE EXCEPTION 'Invalid structured workout block' USING ERRCODE='22023';
          END IF;
        END LOOP;
      END IF;
      INSERT INTO planning_private.planned_sessions(cycle_id,week_id,owner_id,session_date,sport,session_type,title,description,notes,ordinal,target_distance_m,target_duration_s,workout_spec)
      VALUES(new_cycle_id,week_id,subject,(workout->>'date')::date,CASE WHEN workout->>'type'='rest' THEN 'rest' ELSE 'running' END,
        workout->>'type',coalesce(nullif(workout->>'title',''),'Seduta'),
        pg_catalog.left(coalesce(workout->>'purpose','')||E'\n'||coalesce(workout->>'intensity','')||E'\n'||coalesce(workout->>'main',''),2000),
        pg_catalog.left(coalesce(workout->>'notes',''),2000),ordinal,
        nullif(workout->>'distanceM','')::numeric,nullif(workout->>'durationMinutes','')::numeric*60,
        CASE WHEN pg_catalog.jsonb_typeof(workout->'structuredBlocks')='array' THEN
          pg_catalog.jsonb_build_object('version','gch-workout-spec/1',
            'provenance',pg_catalog.left(coalesce(workout->>'notes','Garmin workout structure'),300),
            'blocks',workout->'structuredBlocks') ELSE NULL END) RETURNING id INTO session_id;
      ordinal:=ordinal+1;
      INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id,owner_id)
      VALUES('session',session_id,1,'created',subject,subject);
    END LOOP;
  END LOOP;
  api_revision:=planning_private.bump_api_revision();
  UPDATE planning_private.generated_plan_proposals SET status='approved',cycle_id=new_cycle_id,
    revision=revision+1,decided_at=pg_catalog.clock_timestamp()
  WHERE id=p_proposal_id RETURNING * INTO proposal;
  INSERT INTO planning_private.generated_plan_events(proposal_id,owner_id,event_kind,revision) VALUES(proposal.id,subject,'approved',proposal.revision);
  RETURN pg_catalog.jsonb_build_object('proposal_id',proposal.id::text,'status','approved','cycle_id',new_cycle_id::text,'revision',proposal.revision::text,'api_revision',api_revision::text,'idempotent',false);
END $$;

CREATE FUNCTION public.planning_list_generated_plans_v1(p_limit integer DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; result jsonb;
BEGIN
  subject:=planning_private.require_allowed_user();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid generated plan limit' USING ERRCODE='22023';
  END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id',p.id::text,'proposal_key',p.proposal_key,'expected_api_revision',p.expected_api_revision::text,
    'config',p.config,'evidence',p.evidence,'plan',p.plan,'status',p.status,
    'cycle_id',p.cycle_id::text,'revision',p.revision::text,'created_at',p.created_at,
    'decided_at',p.decided_at
  ) ORDER BY p.created_at DESC,p.id DESC),'[]'::jsonb)
  INTO result FROM (
    SELECT * FROM planning_private.generated_plan_proposals
    WHERE owner_id=subject ORDER BY created_at DESC,id DESC LIMIT p_limit
  ) p;
  RETURN pg_catalog.jsonb_build_object('rows',result);
END $$;

CREATE FUNCTION public.planning_list_cycle_goals_v1(p_cycle_id uuid DEFAULT NULL,p_expected_api_revision bigint DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; api_revision bigint; result jsonb;
BEGIN
  subject:=planning_private.require_allowed_user();
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR SHARE;
  IF p_expected_api_revision IS NOT NULL AND p_expected_api_revision<>api_revision THEN
    RAISE EXCEPTION 'Planning snapshot changed' USING ERRCODE='40001';
  END IF;
  IF p_cycle_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM planning_private.plan_cycles WHERE id=p_cycle_id AND owner_id=subject
  ) THEN RAISE EXCEPTION 'Planning cycle unavailable' USING ERRCODE='23503'; END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id',g.id::text,'cycle_id',g.cycle_id::text,'scope',g.scope,'metric',g.metric,'target',g.target::text,
    'unit',g.unit,'direction',g.direction,'start_date',g.start_date::text,'end_date',g.end_date::text,
    'timezone',g.timezone,'event_name',g.event_name,'status',g.status,'revision',g.revision::text
  ) ORDER BY CASE g.metric WHEN 'race_time' THEN 0 WHEN 'distance' THEN 1 ELSE 2 END,g.start_date,g.id),'[]'::jsonb)
  INTO result FROM planning_private.training_goals g
  WHERE g.owner_id=subject AND ((p_cycle_id IS NULL AND g.cycle_id IS NULL) OR g.cycle_id=p_cycle_id);
  RETURN pg_catalog.jsonb_build_object('revision',api_revision::text,'rows',result);
END $$;

CREATE FUNCTION public.planning_reject_generated_plan_v1(p_proposal_id uuid,p_expected_revision bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; proposal planning_private.generated_plan_proposals%ROWTYPE;
BEGIN
  subject:=planning_private.require_allowed_user();
  SELECT * INTO proposal FROM planning_private.generated_plan_proposals WHERE id=p_proposal_id AND owner_id=subject FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Generated plan unavailable' USING ERRCODE='23503'; END IF;
  IF proposal.status='rejected' THEN
    RETURN pg_catalog.jsonb_build_object('proposal_id',proposal.id::text,'status','rejected','revision',proposal.revision::text,'idempotent',true);
  END IF;
  IF proposal.status<>'pending' OR proposal.revision<>p_expected_revision THEN RAISE EXCEPTION 'Generated plan revision conflict' USING ERRCODE='40001'; END IF;
  UPDATE planning_private.generated_plan_proposals SET status='rejected',revision=revision+1,decided_at=pg_catalog.clock_timestamp()
    WHERE id=proposal.id RETURNING * INTO proposal;
  INSERT INTO planning_private.generated_plan_events(proposal_id,owner_id,event_kind,revision)
    VALUES(proposal.id,subject,'rejected',proposal.revision);
  RETURN pg_catalog.jsonb_build_object('proposal_id',proposal.id::text,'status','rejected','revision',proposal.revision::text,'idempotent',false);
END $$;

REVOKE ALL ON TABLE planning_private.generated_plan_proposals,planning_private.generated_plan_events FROM PUBLIC,anon,authenticated,gch_planning_api;
GRANT SELECT,INSERT,UPDATE ON planning_private.generated_plan_proposals TO gch_planning_api;
GRANT SELECT,INSERT ON planning_private.generated_plan_events TO gch_planning_api;
GRANT USAGE,SELECT ON SEQUENCE planning_private.generated_plan_events_id_seq TO gch_planning_api;

GRANT USAGE ON SCHEMA planning_private TO gch_planning_api;
GRANT SELECT,INSERT,UPDATE ON planning_private.plan_cycles,planning_private.plan_weeks,planning_private.planned_sessions,
  planning_private.training_goals,planning_private.goal_milestones,planning_private.session_activity_links,planning_private.plan_change_events,
  planning_private.coach_decisions,planning_private.api_state TO gch_planning_api;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA planning_private TO gch_planning_api;
GRANT EXECUTE ON FUNCTION planning_private.require_allowed_user(),planning_private.bump_api_revision(),
  planning_private.cycle_json(uuid),planning_private.session_json(uuid),planning_private.encode_cursor(jsonb),
  planning_private.activity_exists(bigint),planning_private.lock_archive_revision() TO gch_planning_api;
GRANT SELECT ON dashboard_private.allowed_users TO gch_planning_api;

GRANT CREATE ON SCHEMA public TO gch_planning_api;
GRANT gch_planning_api TO postgres;
ALTER FUNCTION public.planning_list_cycles_v1(text,date,date,integer,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_get_cycle_v1(uuid) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_create_cycle_v1(text,date,date,text,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_update_cycle_v1(uuid,text,jsonb) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_cancel_cycle_v1(uuid,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_list_sessions_v1(date,date,uuid,text,integer,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_get_session_v1(uuid) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_create_session_v1(date,text,text,text,uuid,date,integer,numeric,numeric,text,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_update_session_v1(uuid,text,jsonb) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_reschedule_session_v1(uuid,text,date) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_set_session_status_v1(uuid,text,text,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_list_activity_links_v1(uuid,integer,uuid,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_link_activity_v1(uuid,text,text,boolean) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_unlink_activity_v1(uuid,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_list_coach_decisions_v1(integer,uuid,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_save_generated_plan_v1(text,bigint,jsonb,jsonb,jsonb) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_approve_generated_plan_v1(uuid,bigint) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_list_generated_plans_v1(integer) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_list_cycle_goals_v1(uuid,bigint) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_reject_generated_plan_v1(uuid,bigint) OWNER TO gch_planning_api;
DO $$
DECLARE definition text; source_clause text := 'SELECT revision INTO archive_revision FROM coaching.intelligence_state WHERE singleton FOR SHARE;';
BEGIN
  definition:=pg_catalog.pg_get_functiondef('public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)'::regprocedure);
  IF pg_catalog.strpos(definition,source_clause)=0 THEN
    RAISE EXCEPTION 'V4.6 expected decision RPC archive-lock clause is absent';
  END IF;
  EXECUTE pg_catalog.replace(definition,source_clause,'archive_revision := planning_private.lock_archive_revision();');
END $$;
REVOKE CREATE ON SCHEMA public FROM gch_planning_api;
REVOKE gch_planning_api FROM postgres;

REVOKE ALL ON FUNCTION public.planning_save_generated_plan_v1(text,bigint,jsonb,jsonb,jsonb) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.planning_approve_generated_plan_v1(uuid,bigint) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.planning_save_generated_plan_v1(text,bigint,jsonb,jsonb,jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.planning_approve_generated_plan_v1(uuid,bigint) TO authenticated;
REVOKE ALL ON FUNCTION public.planning_list_generated_plans_v1(integer) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.planning_reject_generated_plan_v1(uuid,bigint) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.planning_list_generated_plans_v1(integer) TO authenticated;
REVOKE ALL ON FUNCTION public.planning_list_cycle_goals_v1(uuid,bigint) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.planning_list_cycle_goals_v1(uuid,bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.planning_reject_generated_plan_v1(uuid,bigint) TO authenticated;

GRANT gch_planning_api TO postgres;
CREATE OR REPLACE FUNCTION public.planning_link_activity_v1(
  p_session_id uuid,p_activity_id text,p_expected_revision text,p_confirm boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; api_revision bigint; session_row planning_private.planned_sessions%ROWTYPE;
  new_link planning_private.session_activity_links%ROWTYPE; activity_value bigint;
BEGIN
  subject:=planning_private.require_allowed_user();
  IF p_confirm IS DISTINCT FROM true OR p_activity_id IS NULL OR p_activity_id !~ '^[1-9][0-9]{0,18}$'
    OR p_expected_revision IS NULL OR p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$'
    OR p_activity_id::numeric>9223372036854775807 OR p_expected_revision::numeric>9223372036854775807 THEN
    RAISE EXCEPTION 'Invalid manual activity link' USING ERRCODE='22023';
  END IF;
  activity_value:=p_activity_id::bigint;
  SELECT * INTO session_row FROM planning_private.planned_sessions WHERE id=p_session_id FOR UPDATE;
  IF NOT FOUND OR session_row.status NOT IN ('planned','completed') THEN RAISE EXCEPTION 'Planning session unavailable' USING ERRCODE='23503'; END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR UPDATE;
  IF api_revision::text<>p_expected_revision THEN RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE='40001'; END IF;
  IF NOT planning_private.activity_exists(activity_value) THEN RAISE EXCEPTION 'Activity unavailable for manual association' USING ERRCODE='23503'; END IF;
  INSERT INTO planning_private.session_activity_links(session_id,activity_id,link_source,verification_state)
  VALUES(p_session_id,activity_value,'manual','verified') RETURNING * INTO new_link;
  api_revision:=planning_private.bump_api_revision();
  INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id)
  VALUES('activity_link',new_link.id,new_link.revision,'linked',subject);
  RETURN pg_catalog.jsonb_build_object('revision',api_revision::text,'link',pg_catalog.jsonb_build_object(
    'id',new_link.id::text,'session_id',new_link.session_id::text,'activity_id',new_link.activity_id::text,
    'link_source',new_link.link_source,'verification_state',new_link.verification_state,
    'linked_at',new_link.linked_at,'revision',new_link.revision::text));
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'Activity already has an active planning link' USING ERRCODE='23505';
END $$;
REVOKE gch_planning_api FROM postgres;
REVOKE ALL ON FUNCTION planning_private.activity_exists(bigint) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.planning_link_activity_v1(uuid,text,text,boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.planning_link_activity_v1(uuid,text,text,boolean) TO authenticated;

NOTIFY pgrst,'reload schema';
COMMIT;
