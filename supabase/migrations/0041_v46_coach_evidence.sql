BEGIN;

-- Expose only bounded, allowlisted Garmin classifications needed for coach evidence.
CREATE OR REPLACE FUNCTION public.dashboard_activities_v2(
  p_start text, p_end text, p_revision text, p_limit integer DEFAULT 250,
  p_after_date text DEFAULT NULL, p_after_key text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_revision text := dashboard_private.check_v2(p_start,p_end,p_limit);
  v_start date := dashboard_private.iso_date_v2(p_start);
  v_end date := dashboard_private.iso_date_v2(p_end);
  v_after date := dashboard_private.iso_date_v2(p_after_date);
BEGIN
  IF p_revision IS NULL OR p_revision !~ '^[0-9]{1,19}$' OR
     (p_after_date IS NOT NULL AND v_after NOT BETWEEN v_start AND v_end) OR
     ((p_after_date IS NULL) <> (p_after_key IS NULL)) OR (p_after_key !~ '^[1-9][0-9]{0,18}$' OR
       CASE WHEN p_after_key ~ '^[1-9][0-9]{0,18}$' THEN p_after_key::numeric > 9223372036854775807 ELSE false END) THEN
    RAISE EXCEPTION 'Cursore o revisione non validi' USING ERRCODE = '22023';
  END IF;
  IF p_revision <> v_revision THEN
    RAISE EXCEPTION 'Revisione cambiata' USING ERRCODE = '40001';
  END IF;
  RETURN (
    WITH candidates AS MATERIALIZED (
      SELECT * FROM coaching.garmin_activities
      WHERE activity_date BETWEEN v_start AND v_end AND activity_id > 0
        AND (p_after_date IS NULL OR (activity_date, activity_id) > (v_after,p_after_key::bigint))
      ORDER BY activity_date, activity_id
      LIMIT p_limit + 1
    ), page AS (
      SELECT * FROM candidates ORDER BY activity_date, activity_id LIMIT p_limit
    ), enriched AS (
      SELECT jsonb_build_object('date',activity_date,'id',activity_id::text,'type',activity_type,'name',left(raw_data -> 'summary' ->> 'activityName',200),
        'distance_m',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'distance',0.001,10000000),
        'duration_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'duration',0.001,864000),
        'average_hr',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'averageHR',20,250),
        'elevation_gain_m',coalesce(dashboard_private.metric_v2(raw_data -> 'summary' ->> 'elevationGain',0,60000),
          dashboard_private.metric_v2(raw_data #>> '{detail,summaryDTO,elevationGain}',0,60000)),
        'elevation_loss_m',coalesce(dashboard_private.metric_v2(raw_data -> 'summary' ->> 'elevationLoss',0,60000),
          dashboard_private.metric_v2(raw_data #>> '{detail,summaryDTO,elevationLoss}',0,60000)),
        'cadence_spm',coalesce(dashboard_private.metric_v2(raw_data -> 'summary' ->> 'averageRunningCadenceInStepsPerMinute',1,300),
          dashboard_private.metric_v2(raw_data #>> '{detail,summaryDTO,averageRunCadence}',1,300)),
        'power_w',dashboard_private.metric_v2(raw_data #>> '{detail,summaryDTO,averagePower}',0,4000),
        'temperature_c',dashboard_private.metric_v2(raw_data #>> '{detail,summaryDTO,averageTemperature}',-90,70),
        'fastest_1000_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'fastestSplit_1000',60,86400),
        'hr_zone_1_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'hrTimeInZone_1',0,864000),
        'hr_zone_2_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'hrTimeInZone_2',0,864000),
        'hr_zone_3_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'hrTimeInZone_3',0,864000),
        'hr_zone_4_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'hrTimeInZone_4',0,864000),
        'hr_zone_5_s',dashboard_private.metric_v2(raw_data -> 'summary' ->> 'hrTimeInZone_5',0,864000),
        'training_effect_label',CASE WHEN upper(coalesce(raw_data #>> '{summary,trainingEffectLabel}',raw_data #>> '{detail,trainingEffectLabel}')) IN ('RECOVERY','AEROBIC_BASE','TEMPO','LACTATE_THRESHOLD','VO2MAX','SPEED') THEN upper(coalesce(raw_data #>> '{summary,trainingEffectLabel}',raw_data #>> '{detail,trainingEffectLabel}')) END,
        'event_type',CASE WHEN lower(coalesce(raw_data #>> '{summary,eventType}',raw_data #>> '{detail,eventTypeDTO,typeKey}')) IN ('race','training','uncategorized') THEN lower(coalesce(raw_data #>> '{summary,eventType}',raw_data #>> '{detail,eventTypeDTO,typeKey}')) END) AS item,
        jsonb_build_object('date',activity_date,'key',activity_id::text) AS cursor,
        row_number() OVER (ORDER BY activity_date, activity_id) AS position
      FROM page
    )
    SELECT jsonb_build_object('revision',v_revision,'limit',p_limit,
      'count',(SELECT count(*) FROM page),
      'has_more',(SELECT count(*) > p_limit FROM candidates),
      'next_cursor', CASE WHEN (SELECT count(*) > p_limit FROM candidates)
        THEN (SELECT cursor FROM enriched WHERE position = p_limit) END,
      'rows',coalesce((SELECT jsonb_agg(item ORDER BY position) FROM enriched),'[]'::jsonb))
  );
END $$;
REVOKE ALL ON FUNCTION public.dashboard_activities_v2(text,text,text,integer,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dashboard_activities_v2(text,text,text,integer,text,text) TO authenticated;

NOTIFY pgrst,'reload schema';
COMMIT;
