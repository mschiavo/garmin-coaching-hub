BEGIN;

-- Server-verifiable, descriptive recovery evidence for a narrow reviewed change.
-- Returns only a boolean; raw Garmin payloads never leave this SECURITY DEFINER.
CREATE FUNCTION planning_private.recovery_deviation_v1(p_reference_date date)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH metric_rows AS (
    SELECT m.metric_date,
      dashboard_private.metric_v2(m.hrv_data->'hrvSummary'->>'lastNightAvg',1,500) AS hrv,
      dashboard_private.metric_v2(m.sleep_data->>'sleepTimeSeconds',1,86400)/3600 AS sleep_h,
      dashboard_private.metric_v2(m.body_battery_data->0->>'charged',0,1000) AS bb_charged,
      dashboard_private.metric_v2(m.daily_summary->'data'->0->'heartRate'->>'restingValue',20,250) AS resting_hr,
      dashboard_private.metric_v2(m.stress_data->0->'values'->>'overallStressLevel',0,100) AS stress,
      (SELECT pg_catalog.count(*)=5 FROM coaching.import_coverage c
       WHERE c.day=m.metric_date
         AND c.source IN ('sleep','hrv','body_battery','stress','daily_summary')
         AND c.attempt_state='success_with_data' AND c.evidence='success_with_data'
         AND c.succeeded_at IS NOT NULL AND c.item_count>0) AS sources_complete
    FROM coaching.garmin_daily_metrics m
    WHERE m.metric_date BETWEEN p_reference_date-33 AND p_reference_date-1
  ), complete_rows AS (
    SELECT * FROM metric_rows
    WHERE sources_complete AND hrv IS NOT NULL AND sleep_h IS NOT NULL AND bb_charged IS NOT NULL
      AND resting_hr IS NOT NULL AND stress IS NOT NULL
  ), baseline AS (
    SELECT * FROM complete_rows WHERE metric_date BETWEEN p_reference_date-33 AND p_reference_date-6
  ), recent AS (
    SELECT * FROM complete_rows WHERE metric_date BETWEEN p_reference_date-5 AND p_reference_date-1
  ), stats AS (
    SELECT pg_catalog.count(hrv) AS hrv_n,
      pg_catalog.percentile_cont(0.25) WITHIN GROUP (ORDER BY hrv) AS hrv_q1,
      pg_catalog.percentile_cont(0.75) WITHIN GROUP (ORDER BY hrv) AS hrv_q3,
      pg_catalog.count(sleep_h) AS sleep_n,
      pg_catalog.percentile_cont(0.25) WITHIN GROUP (ORDER BY sleep_h) AS sleep_q1,
      pg_catalog.percentile_cont(0.75) WITHIN GROUP (ORDER BY sleep_h) AS sleep_q3,
      pg_catalog.count(bb_charged) AS bb_n,
      pg_catalog.percentile_cont(0.25) WITHIN GROUP (ORDER BY bb_charged) AS bb_q1,
      pg_catalog.percentile_cont(0.75) WITHIN GROUP (ORDER BY bb_charged) AS bb_q3,
      pg_catalog.count(resting_hr) AS resting_hr_n,
      pg_catalog.percentile_cont(0.25) WITHIN GROUP (ORDER BY resting_hr) AS resting_hr_q1,
      pg_catalog.percentile_cont(0.75) WITHIN GROUP (ORDER BY resting_hr) AS resting_hr_q3,
      pg_catalog.count(stress) AS stress_n,
      pg_catalog.percentile_cont(0.25) WITHIN GROUP (ORDER BY stress) AS stress_q1,
      pg_catalog.percentile_cont(0.75) WITHIN GROUP (ORDER BY stress) AS stress_q3
    FROM baseline
  ), outliers AS (
    SELECT r.metric_date,v.metric
    FROM recent r CROSS JOIN stats s
    CROSS JOIN LATERAL (VALUES
      ('hrv',r.hrv,s.hrv_q1,s.hrv_q3,'low'),
      ('sleep',r.sleep_h,s.sleep_q1,s.sleep_q3,'low'),
      ('body_battery',r.bb_charged,s.bb_q1,s.bb_q3,'low'),
      ('resting_hr',r.resting_hr,s.resting_hr_q1,s.resting_hr_q3,'high'),
      ('stress',r.stress,s.stress_q1,s.stress_q3,'high')
    ) AS v(metric,value,q1,q3,direction)
    WHERE v.q3>v.q1 AND CASE WHEN v.direction='low'
      THEN v.value < v.q1-1.5*(v.q3-v.q1)
      ELSE v.value > v.q3+1.5*(v.q3-v.q1) END
  ), qualified_days AS (
    SELECT metric_date FROM outliers GROUP BY metric_date HAVING pg_catalog.count(DISTINCT metric)>=2
  ), contributing_metrics AS (
    SELECT metric FROM outliers GROUP BY metric HAVING pg_catalog.count(DISTINCT metric_date)>=3
  )
  SELECT (SELECT pg_catalog.count(*) FROM recent)>=4
    AND (SELECT pg_catalog.count(*) FROM qualified_days)>=3
    AND (SELECT pg_catalog.count(*) FROM contributing_metrics)>=2
    AND (SELECT hrv_n>=14 AND hrv_q3>hrv_q1 AND sleep_n>=14 AND sleep_q3>sleep_q1
      AND bb_n>=14 AND bb_q3>bb_q1 AND resting_hr_n>=14 AND resting_hr_q3>resting_hr_q1
      AND stress_n>=14 AND stress_q3>stress_q1 FROM stats)
$$;
ALTER FUNCTION planning_private.recovery_deviation_v1(date) OWNER TO postgres;
REVOKE ALL ON FUNCTION planning_private.recovery_deviation_v1(date) FROM PUBLIC,anon,authenticated,gch_planning_api;
GRANT EXECUTE ON FUNCTION planning_private.recovery_deviation_v1(date) TO gch_planning_api;

-- The existing decision RPC is owned by this restricted API role. Temporarily
-- grant membership to postgres so CREATE OR REPLACE can preserve that owner;
-- the membership is revoked again before this migration commits.
GRANT gch_planning_api TO postgres;

DO $$
DECLARE definition text; replaced text;
BEGIN
  definition:=pg_catalog.pg_get_functiondef(
    'public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb)'::regprocedure);

  replaced:=pg_catalog.replace(definition,
    $old$IF p_proposal_id !~ '^gch-coach-rules/0[.]1[.]0:(abstain|maintain|modify):[A-Za-z0-9._:-]+$' THEN$old$,
    $new$IF p_proposal_id !~ '^gch-coach-rules/0[.]1[.]0:(abstain|maintain|modify):[A-Za-z0-9._:-]+$'
     AND p_proposal_id !~ '^gch-coach-recovery/0[.]1[.]0:modify:[A-Za-z0-9._:-]+$' THEN$new$);
  IF replaced=definition THEN RAISE EXCEPTION 'V4.6 coach proposal identifier clause not found'; END IF;
  definition:=replaced;

  replaced:=pg_catalog.replace(definition,
    $old$OR p_proposal_id <> 'gch-coach-rules/0.1.0:modify:' || session_row.id::text || ':' || session_row.session_date::text$old$,
    $new$OR p_proposal_id NOT IN (
        'gch-coach-rules/0.1.0:modify:' || session_row.id::text || ':' || session_row.session_date::text,
        'gch-coach-recovery/0.1.0:modify:' || session_row.id::text || ':' || session_row.session_date::text)$new$);
  IF replaced=definition THEN RAISE EXCEPTION 'V4.6 coach proposal applicability clause not found'; END IF;
  definition:=replaced;

  replaced:=pg_catalog.replace(definition,
    $old$IF verified_misses < 2 THEN
      RAISE EXCEPTION 'Coach proposal evidence is no longer sufficient' USING ERRCODE = '40001';
    END IF;$old$,
    $new$IF (p_proposal_id LIKE 'gch-coach-recovery/%' AND NOT planning_private.recovery_deviation_v1(p_reference_date))
       OR (p_proposal_id NOT LIKE 'gch-coach-recovery/%' AND verified_misses < 2) THEN
      RAISE EXCEPTION 'Coach proposal evidence is no longer sufficient' USING ERRCODE = '40001';
    END IF;$new$);
  IF replaced=definition THEN RAISE EXCEPTION 'V4.6 coach evidence gate clause not found'; END IF;
  EXECUTE replaced;
END $$;

REVOKE gch_planning_api FROM postgres;
REVOKE ALL ON FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
