BEGIN;

CREATE TABLE planning_private.garmin_match_errors (
  activity_id bigint PRIMARY KEY CHECK(activity_id>0),
  sqlstate text NOT NULL CHECK(sqlstate ~ '^[0-9A-Z]{5}$'),
  last_failed_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
ALTER TABLE planning_private.garmin_match_errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE planning_private.garmin_match_errors FORCE ROW LEVEL SECURITY;
REVOKE ALL ON planning_private.garmin_match_errors FROM PUBLIC,anon,authenticated,gch_planning_api;
CREATE OR REPLACE FUNCTION planning_private.reconcile_garmin_activity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE activity_distance numeric; activity_duration numeric; candidate_count integer; candidate record;
  previous_owner text; inserted_count integer:=0; affected integer; failure_state text;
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
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS failure_state = RETURNED_SQLSTATE;
  IF previous_owner IS NOT NULL THEN PERFORM pg_catalog.set_config('gch.auto_match_owner',previous_owner,true); END IF;
  BEGIN
    INSERT INTO planning_private.garmin_match_errors(activity_id,sqlstate)
    VALUES(NEW.activity_id,failure_state)
    ON CONFLICT(activity_id) DO UPDATE SET sqlstate=EXCLUDED.sqlstate,last_failed_at=pg_catalog.clock_timestamp();
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RETURN NEW;
END $$;

COMMIT;
