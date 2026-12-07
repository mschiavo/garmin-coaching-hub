BEGIN;

DO $$
BEGIN
  IF pg_catalog.to_regclass('planning_private.generated_plan_proposals') IS NULL
     OR pg_catalog.to_regclass('planning_private.plan_cycles') IS NULL THEN
    RAISE EXCEPTION 'Apply V4.6 migration 0039 before 0040';
  END IF;
END $$;

ALTER TABLE planning_private.session_activity_links
  DROP CONSTRAINT session_activity_links_link_source_check;
ALTER TABLE planning_private.session_activity_links
  ADD CONSTRAINT session_activity_links_link_source_check CHECK (link_source IN ('manual','garmin_match'));

CREATE TABLE planning_private.activity_match_suggestions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  activity_id bigint NOT NULL CHECK (activity_id>0),
  session_id uuid NOT NULL REFERENCES planning_private.planned_sessions(id) ON DELETE RESTRICT,
  score_evidence jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(score_evidence)='object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','resolved_elsewhere')),
  decided_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  decided_at timestamptz,
  UNIQUE(activity_id,session_id)
);
ALTER TABLE planning_private.activity_match_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE planning_private.activity_match_suggestions FORCE ROW LEVEL SECURITY;
CREATE POLICY v46_match_suggestion_select ON planning_private.activity_match_suggestions
  FOR SELECT TO gch_planning_api USING (owner_id=auth.uid());
CREATE POLICY v46_match_suggestion_insert ON planning_private.activity_match_suggestions
  FOR INSERT TO gch_planning_api WITH CHECK (owner_id=auth.uid());
CREATE POLICY v46_match_suggestion_update ON planning_private.activity_match_suggestions
  FOR UPDATE TO gch_planning_api USING (owner_id=auth.uid()) WITH CHECK (owner_id=auth.uid());
REVOKE ALL ON planning_private.activity_match_suggestions FROM PUBLIC,anon,authenticated,gch_planning_api;
GRANT SELECT,INSERT,UPDATE ON planning_private.activity_match_suggestions TO gch_planning_api;

-- Trusted writer-trigger mutations use a transaction-local owner context. An
-- authenticated RPC continues to require its JWT identity to match every row.
CREATE OR REPLACE FUNCTION planning_private.assign_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE expected_owner uuid; authenticated_owner uuid; automation_owner uuid;
BEGIN
  authenticated_owner:=auth.uid();
  automation_owner:=nullif(pg_catalog.current_setting('gch.auto_match_owner',true),'')::uuid;
  IF TG_OP='UPDATE' AND NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'Planning ownership is immutable' USING ERRCODE='42501';
  END IF;
  IF TG_OP='UPDATE' THEN NEW.owner_id:=OLD.owner_id; RETURN NEW; END IF;
  IF TG_TABLE_NAME='plan_cycles' THEN expected_owner:=auth.uid();
  ELSIF TG_TABLE_NAME='plan_weeks' THEN SELECT owner_id INTO expected_owner FROM planning_private.plan_cycles WHERE id=NEW.cycle_id;
  ELSIF TG_TABLE_NAME='planned_sessions' THEN
    IF NEW.cycle_id IS NULL THEN expected_owner:=auth.uid(); ELSE SELECT owner_id INTO expected_owner FROM planning_private.plan_cycles WHERE id=NEW.cycle_id; END IF;
  ELSIF TG_TABLE_NAME='training_goals' THEN
    IF NEW.cycle_id IS NULL THEN expected_owner:=auth.uid(); ELSE SELECT owner_id INTO expected_owner FROM planning_private.plan_cycles WHERE id=NEW.cycle_id; END IF;
  ELSIF TG_TABLE_NAME='goal_milestones' THEN SELECT owner_id INTO expected_owner FROM planning_private.training_goals WHERE id=NEW.goal_id;
  ELSIF TG_TABLE_NAME='session_activity_links' THEN SELECT owner_id INTO expected_owner FROM planning_private.planned_sessions WHERE id=NEW.session_id;
  ELSIF TG_TABLE_NAME='plan_change_events' THEN expected_owner:=coalesce(NEW.actor_id,auth.uid());
  ELSIF TG_TABLE_NAME='activity_match_suggestions' THEN SELECT owner_id INTO expected_owner FROM planning_private.planned_sessions WHERE id=NEW.session_id;
  END IF;
  IF expected_owner IS NULL
     OR expected_owner IS DISTINCT FROM coalesce(authenticated_owner,automation_owner)
     OR (NEW.owner_id IS NOT NULL AND NEW.owner_id IS DISTINCT FROM expected_owner) THEN
    RAISE EXCEPTION 'Planning ownership check failed' USING ERRCODE='42501';
  END IF;
  NEW.owner_id:=expected_owner;
  RETURN NEW;
END $$;
CREATE TRIGGER match_suggestions_owner BEFORE INSERT OR UPDATE ON planning_private.activity_match_suggestions
  FOR EACH ROW EXECUTE FUNCTION planning_private.assign_owner();

CREATE FUNCTION planning_private.reconcile_garmin_activity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE activity_distance numeric; activity_duration numeric; candidate_count integer; candidate record;
  previous_owner text; inserted_count integer:=0; affected integer;
BEGIN
  IF NEW.activity_date IS NULL OR NEW.activity_date NOT BETWEEN CURRENT_DATE-7 AND CURRENT_DATE+1
     OR lower(coalesce(NEW.activity_type,'')) !~ '(^|_)(running|trail_running|treadmill_running|track_running|road_running)(_|$)'
     OR coalesce(NEW.raw_data->'summary'->>'distance','') !~ '^[0-9]+([.][0-9]+)?$'
     OR coalesce(NEW.raw_data->'summary'->>'duration','') !~ '^[0-9]+([.][0-9]+)?$' THEN
    RETURN NEW;
  END IF;
  activity_distance:=(NEW.raw_data->'summary'->>'distance')::numeric;
  activity_duration:=(NEW.raw_data->'summary'->>'duration')::numeric;
  IF activity_distance<=0 OR activity_duration<=0 OR EXISTS (
    SELECT 1 FROM planning_private.session_activity_links l WHERE l.activity_id=NEW.activity_id AND l.unlinked_at IS NULL
  ) THEN RETURN NEW; END IF;

  WITH candidates AS (
    SELECT s.id,s.owner_id,s.session_date,s.session_type,c.timezone AS cycle_timezone,
      NEW.raw_data #>> '{detail,timeZoneUnitDTO,timeZone}' AS activity_timezone,s.target_distance_m,s.target_duration_s,
      pg_catalog.abs(s.target_distance_m-activity_distance) AS distance_delta,
      CASE WHEN s.target_duration_s IS NULL THEN NULL ELSE pg_catalog.abs(s.target_duration_s-activity_duration) END AS duration_delta
    FROM planning_private.planned_sessions s
    JOIN planning_private.plan_cycles c ON c.id=s.cycle_id AND c.owner_id=s.owner_id
    WHERE c.status='active' AND s.status='planned' AND s.sport='running'
      AND s.session_date=NEW.activity_date AND s.target_distance_m>0
      AND NOT EXISTS (SELECT 1 FROM planning_private.session_activity_links l WHERE l.session_id=s.id AND l.unlinked_at IS NULL)
      AND pg_catalog.abs(s.target_distance_m-activity_distance)<=greatest(250,s.target_distance_m*0.15)
      AND (s.target_duration_s IS NULL OR pg_catalog.abs(s.target_duration_s-activity_duration)<=greatest(300,s.target_duration_s*0.20))
  )
  SELECT pg_catalog.count(*)::integer INTO candidate_count FROM candidates;

  IF candidate_count=1 THEN
    SELECT s.id,s.owner_id,s.session_type,c.timezone AS cycle_timezone,
      NEW.raw_data #>> '{detail,timeZoneUnitDTO,timeZone}' AS activity_timezone,s.target_distance_m,s.target_duration_s,
      pg_catalog.abs(s.target_distance_m-activity_distance) AS distance_delta,
      CASE WHEN s.target_duration_s IS NULL THEN NULL ELSE pg_catalog.abs(s.target_duration_s-activity_duration) END AS duration_delta
    INTO candidate
    FROM planning_private.planned_sessions s JOIN planning_private.plan_cycles c ON c.id=s.cycle_id AND c.owner_id=s.owner_id
    WHERE c.status='active' AND s.status='planned' AND s.sport='running' AND s.session_date=NEW.activity_date
      AND s.target_distance_m>0 AND NOT EXISTS (SELECT 1 FROM planning_private.session_activity_links l WHERE l.session_id=s.id AND l.unlinked_at IS NULL)
      AND pg_catalog.abs(s.target_distance_m-activity_distance)<=greatest(250,s.target_distance_m*0.15)
      AND (s.target_duration_s IS NULL OR pg_catalog.abs(s.target_duration_s-activity_duration)<=greatest(300,s.target_duration_s*0.20));
    IF candidate.distance_delta<=greatest(75,candidate.target_distance_m*0.03)
       AND candidate.target_duration_s IS NOT NULL
       AND candidate.duration_delta<=greatest(120,candidate.target_duration_s*0.10)
       AND candidate.cycle_timezone=candidate.activity_timezone
       AND EXISTS(SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name=candidate.activity_timezone)
       AND NEW.raw_data #>> '{summary,startTimeLocal}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$'
       AND pg_catalog.left(NEW.raw_data #>> '{summary,startTimeLocal}',10)=NEW.activity_date::text
       AND candidate.session_type IN ('easy','long') THEN
      previous_owner:=pg_catalog.current_setting('gch.auto_match_owner',true);
      PERFORM pg_catalog.set_config('gch.auto_match_owner',candidate.owner_id::text,true);
      INSERT INTO planning_private.session_activity_links(session_id,activity_id,link_source,verification_state,owner_id)
      VALUES(candidate.id,NEW.activity_id,'garmin_match','verified',candidate.owner_id);
      PERFORM planning_private.bump_api_revision();
      INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id,owner_id)
      SELECT 'activity_link',l.id,l.revision,'linked',candidate.owner_id,candidate.owner_id
      FROM planning_private.session_activity_links l WHERE l.activity_id=NEW.activity_id AND l.unlinked_at IS NULL;
      PERFORM pg_catalog.set_config('gch.auto_match_owner',coalesce(previous_owner,''),true);
      RETURN NEW;
    END IF;
  END IF;

  IF candidate_count>0 THEN
    previous_owner:=pg_catalog.current_setting('gch.auto_match_owner',true);
    FOR candidate IN
      SELECT s.id AS session_id,s.owner_id,s.session_type,c.timezone AS cycle_timezone,
        NEW.raw_data #>> '{detail,timeZoneUnitDTO,timeZone}' AS activity_timezone,s.target_distance_m,s.target_duration_s,
        pg_catalog.abs(s.target_distance_m-activity_distance) AS distance_delta,
        CASE WHEN s.target_duration_s IS NULL THEN NULL ELSE pg_catalog.abs(s.target_duration_s-activity_duration) END AS duration_delta
      FROM planning_private.planned_sessions s JOIN planning_private.plan_cycles c ON c.id=s.cycle_id AND c.owner_id=s.owner_id
      WHERE c.status='active' AND s.status='planned' AND s.sport='running' AND s.session_date=NEW.activity_date
        AND s.target_distance_m>0 AND NOT EXISTS (SELECT 1 FROM planning_private.session_activity_links l WHERE l.session_id=s.id AND l.unlinked_at IS NULL)
        AND pg_catalog.abs(s.target_distance_m-activity_distance)<=greatest(250,s.target_distance_m*0.15)
        AND (s.target_duration_s IS NULL OR pg_catalog.abs(s.target_duration_s-activity_duration)<=greatest(300,s.target_duration_s*0.20))
    LOOP
      PERFORM pg_catalog.set_config('gch.auto_match_owner',candidate.owner_id::text,true);
      INSERT INTO planning_private.activity_match_suggestions(owner_id,activity_id,session_id,score_evidence)
      VALUES(candidate.owner_id,NEW.activity_id,candidate.session_id,
        pg_catalog.jsonb_build_object('method','local_date+running_type+distance+duration','distance_delta_m',candidate.distance_delta,
          'duration_delta_s',candidate.duration_delta,'candidate_count',candidate_count,'timezone_match',candidate.cycle_timezone=candidate.activity_timezone,
          'automatic_match',false,'review_reason',CASE WHEN candidate.cycle_timezone IS DISTINCT FROM candidate.activity_timezone THEN 'timezone_unverified'
            WHEN candidate.target_duration_s IS NULL THEN 'planned_duration_missing' WHEN candidate.session_type='quality' THEN 'workout_structure_not_sequence_verified' ELSE 'multiple_or_low_confidence_candidates' END))
      ON CONFLICT(activity_id,session_id) DO UPDATE SET score_evidence=EXCLUDED.score_evidence
        WHERE planning_private.activity_match_suggestions.status='pending';
      GET DIAGNOSTICS affected=ROW_COUNT; inserted_count:=inserted_count+affected;
    END LOOP;
    PERFORM pg_catalog.set_config('gch.auto_match_owner',coalesce(previous_owner,''),true);
    IF inserted_count>0 THEN PERFORM planning_private.bump_api_revision(); END IF;
  END IF;
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  IF previous_owner IS NOT NULL THEN PERFORM pg_catalog.set_config('gch.auto_match_owner',previous_owner,true); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER v46_garmin_activity_match AFTER INSERT OR UPDATE ON coaching.garmin_activities
  FOR EACH ROW EXECUTE FUNCTION planning_private.reconcile_garmin_activity();

CREATE FUNCTION public.planning_list_activity_match_suggestions_v1(p_limit integer DEFAULT 50,p_expected_revision text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; api_revision bigint; rows_value jsonb;
BEGIN
  subject:=planning_private.require_allowed_user();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR
    (p_expected_revision IS NOT NULL AND p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$') THEN
    RAISE EXCEPTION 'Invalid match suggestions page' USING ERRCODE='22023';
  END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR SHARE;
  IF p_expected_revision IS NOT NULL AND p_expected_revision<>api_revision::text THEN RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE='40001'; END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id',m.id::text,'activity_id',m.activity_id::text,
    'session_id',m.session_id::text,'session_date',s.session_date::text,'session_title',s.title,'target_distance_m',s.target_distance_m::text,
    'activity_date',a.activity_date::text,'activity_type',a.activity_type,'activity_distance_m',a.raw_data->'summary'->>'distance',
    'activity_duration_s',a.raw_data->'summary'->>'duration','score_evidence',m.score_evidence,'status',m.status,'created_at',m.created_at)
    ORDER BY m.created_at DESC,m.id DESC),'[]'::jsonb) INTO rows_value
  FROM (SELECT * FROM planning_private.activity_match_suggestions WHERE owner_id=subject AND status='pending'
    ORDER BY created_at DESC,id DESC LIMIT p_limit) m
  JOIN planning_private.planned_sessions s ON s.id=m.session_id AND s.owner_id=subject
  JOIN coaching.garmin_activities a ON a.activity_id=m.activity_id;
  RETURN pg_catalog.jsonb_build_object('revision',api_revision::text,'rows',rows_value);
END $$;

CREATE FUNCTION public.planning_resolve_activity_match_v1(p_suggestion_id uuid,p_decision text,p_expected_revision text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; suggestion planning_private.activity_match_suggestions%ROWTYPE; api_revision bigint; link_row planning_private.session_activity_links%ROWTYPE;
BEGIN
  subject:=planning_private.require_allowed_user();
  IF p_suggestion_id IS NULL OR p_decision NOT IN ('accepted','rejected') OR p_expected_revision IS NULL
    OR p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$' OR p_expected_revision::numeric>9223372036854775807 THEN
    RAISE EXCEPTION 'Invalid match decision' USING ERRCODE='22023';
  END IF;
  SELECT * INTO suggestion FROM planning_private.activity_match_suggestions
    WHERE id=p_suggestion_id AND owner_id=subject FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Match suggestion unavailable' USING ERRCODE='23503'; END IF;
  IF suggestion.status<>'pending' THEN
    IF suggestion.status=p_decision THEN RETURN pg_catalog.jsonb_build_object('status',suggestion.status,'idempotent',true,'revision',(SELECT revision::text FROM planning_private.api_state WHERE singleton)); END IF;
    RAISE EXCEPTION 'Match suggestion already resolved' USING ERRCODE='23505';
  END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR UPDATE;
  IF p_expected_revision<>api_revision::text THEN RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE='40001'; END IF;
  IF p_decision='accepted' THEN
    IF NOT EXISTS(SELECT 1 FROM planning_private.planned_sessions WHERE id=suggestion.session_id AND owner_id=subject AND status='planned')
       OR NOT planning_private.activity_exists(suggestion.activity_id)
       OR EXISTS(SELECT 1 FROM planning_private.session_activity_links WHERE activity_id=suggestion.activity_id AND unlinked_at IS NULL)
       OR EXISTS(SELECT 1 FROM planning_private.session_activity_links WHERE session_id=suggestion.session_id AND unlinked_at IS NULL) THEN
      RAISE EXCEPTION 'Match suggestion is no longer applicable' USING ERRCODE='40001';
    END IF;
    INSERT INTO planning_private.session_activity_links(session_id,activity_id,link_source,verification_state)
    VALUES(suggestion.session_id,suggestion.activity_id,'manual','verified') RETURNING * INTO link_row;
    INSERT INTO planning_private.plan_change_events(entity_kind,entity_id,revision,event_kind,actor_id)
    VALUES('activity_link',link_row.id,link_row.revision,'linked',subject);
    UPDATE planning_private.activity_match_suggestions SET status='accepted',decided_by=subject,decided_at=pg_catalog.clock_timestamp()
      WHERE id=suggestion.id;
    UPDATE planning_private.activity_match_suggestions SET status='resolved_elsewhere',decided_at=pg_catalog.clock_timestamp()
      WHERE activity_id=suggestion.activity_id AND owner_id=subject AND status='pending' AND id<>suggestion.id;
  ELSE
    UPDATE planning_private.activity_match_suggestions SET status='rejected',decided_by=subject,decided_at=pg_catalog.clock_timestamp()
      WHERE id=suggestion.id;
  END IF;
  api_revision:=planning_private.bump_api_revision();
  RETURN pg_catalog.jsonb_build_object('status',p_decision,'idempotent',false,'revision',api_revision::text,
    'link_id',CASE WHEN p_decision='accepted' THEN link_row.id::text ELSE NULL END);
EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'Activity or session already has an active link' USING ERRCODE='23505';
END $$;

GRANT USAGE ON SCHEMA planning_private TO gch_planning_api;
GRANT SELECT,INSERT,UPDATE ON planning_private.activity_match_suggestions TO gch_planning_api;
REVOKE ALL ON FUNCTION planning_private.reconcile_garmin_activity() FROM PUBLIC,anon,authenticated,gch_planning_api;
GRANT EXECUTE ON FUNCTION public.planning_list_activity_match_suggestions_v1(integer,text),
  public.planning_resolve_activity_match_v1(uuid,text,text) TO authenticated;
GRANT gch_planning_api TO postgres;
GRANT CREATE ON SCHEMA public TO gch_planning_api;
ALTER FUNCTION public.planning_list_activity_match_suggestions_v1(integer,text) OWNER TO gch_planning_api;
ALTER FUNCTION public.planning_resolve_activity_match_v1(uuid,text,text) OWNER TO gch_planning_api;
REVOKE CREATE ON SCHEMA public FROM gch_planning_api;
REVOKE gch_planning_api FROM postgres;
REVOKE ALL ON FUNCTION public.planning_list_activity_match_suggestions_v1(integer,text) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.planning_resolve_activity_match_v1(uuid,text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.planning_list_activity_match_suggestions_v1(integer,text),
  public.planning_resolve_activity_match_v1(uuid,text,text) TO authenticated;

NOTIFY pgrst,'reload schema';
COMMIT;
