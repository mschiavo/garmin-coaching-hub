BEGIN;

DO $$
BEGIN
  IF pg_catalog.to_regclass('planning_private.session_activity_links') IS NULL
     OR pg_catalog.to_regclass('planning_private.api_state') IS NULL
     OR pg_catalog.to_regclass('planning_private.plan_change_events') IS NULL
     OR pg_catalog.to_regclass('coaching.garmin_activities') IS NULL
     OR pg_catalog.to_regclass('coaching.import_coverage') IS NULL THEN
    RAISE EXCEPTION 'V4.2 coaching persistence requires migrations 0034-0037';
  END IF;
END $$;

CREATE TABLE planning_private.coach_decisions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  actor_id uuid NOT NULL,
  proposal_id text NOT NULL CHECK (pg_catalog.length(proposal_id) BETWEEN 1 AND 200),
  cycle_id uuid NOT NULL REFERENCES planning_private.plan_cycles(id) ON DELETE RESTRICT,
  session_id uuid REFERENCES planning_private.planned_sessions(id) ON DELETE RESTRICT,
  decision text NOT NULL CHECK (decision IN ('approved','rejected')),
  algorithm_version text NOT NULL CHECK (algorithm_version = 'gch-coach-rules/0.1.0'),
  reference_date date NOT NULL CHECK (pg_catalog.isfinite(reference_date)),
  valid_until date NOT NULL CHECK (pg_catalog.isfinite(valid_until)),
  archive_revision bigint NOT NULL CHECK (archive_revision >= 0),
  expected_api_revision bigint NOT NULL CHECK (expected_api_revision >= 0),
  expected_cycle_revision bigint NOT NULL CHECK (expected_cycle_revision > 0),
  expected_session_revision bigint CHECK (expected_session_revision IS NULL OR expected_session_revision > 0),
  session_type_before text,
  session_type_after text,
  session_title_before text,
  session_title_after text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (actor_id, proposal_id),
  CHECK ((session_id IS NULL) = (expected_session_revision IS NULL)),
  CHECK ((decision = 'approved') = (session_type_after IS NOT NULL)),
  CHECK ((session_type_before IS NULL) = (session_type_after IS NULL)),
  CHECK ((session_title_before IS NULL) = (session_title_after IS NULL))
);

ALTER TABLE planning_private.coach_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE planning_private.coach_decisions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE planning_private.coach_decisions FROM PUBLIC, anon, authenticated;

CREATE FUNCTION planning_private.reject_coach_decision_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'Coach decision history is append-only' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER coach_decisions_no_update_or_delete
  BEFORE UPDATE OR DELETE ON planning_private.coach_decisions
  FOR EACH ROW EXECUTE FUNCTION planning_private.reject_coach_decision_mutation();
CREATE TRIGGER coach_decisions_no_truncate
  BEFORE TRUNCATE ON planning_private.coach_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION planning_private.reject_coach_decision_mutation();
REVOKE ALL ON FUNCTION planning_private.reject_coach_decision_mutation() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.planning_list_activity_links_v1(
  p_session_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 100,
  p_after_id uuid DEFAULT NULL,
  p_expected_revision text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; api_revision bigint; total_count integer; page_rows jsonb; has_more boolean; next_id uuid;
BEGIN
  subject := planning_private.require_allowed_user();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
     OR (p_expected_revision IS NOT NULL AND p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$') THEN
    RAISE EXCEPTION 'Invalid activity link page' USING ERRCODE = '22023';
  END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR SHARE;
  IF p_expected_revision IS NOT NULL AND api_revision::text <> p_expected_revision THEN
    RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE = '40001';
  END IF;
  SELECT pg_catalog.count(*)::integer INTO total_count
  FROM planning_private.session_activity_links l
  WHERE l.unlinked_at IS NULL AND (p_session_id IS NULL OR l.session_id = p_session_id);
  WITH page AS (
    SELECT l.id, l.session_id, l.activity_id, l.link_source, l.verification_state, l.linked_at, l.revision
    FROM planning_private.session_activity_links l
    WHERE l.unlinked_at IS NULL AND (p_session_id IS NULL OR l.session_id = p_session_id)
      AND (p_after_id IS NULL OR l.id > p_after_id)
    ORDER BY l.id LIMIT p_limit + 1
  ), numbered AS (SELECT page.*, pg_catalog.row_number() OVER (ORDER BY id) AS rn FROM page)
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', id::text, 'session_id', session_id::text, 'activity_id', activity_id::text,
      'link_source', link_source, 'verification_state', verification_state,
      'linked_at', linked_at, 'revision', revision::text) ORDER BY id) FILTER (WHERE rn <= p_limit), '[]'::jsonb),
    coalesce(pg_catalog.bool_or(rn > p_limit), false), (pg_catalog.max(id::text) FILTER (WHERE rn = p_limit))::uuid
  INTO page_rows, has_more, next_id FROM numbered;
  RETURN pg_catalog.jsonb_build_object('revision', api_revision::text, 'count', total_count,
    'has_more', has_more, 'next_cursor', CASE WHEN has_more THEN next_id::text ELSE NULL END,
    'rows', page_rows);
END $$;

CREATE FUNCTION public.planning_link_activity_v1(
  p_session_id uuid, p_activity_id text, p_expected_revision text, p_confirm boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; api_revision bigint; session_row planning_private.planned_sessions%ROWTYPE;
  new_link planning_private.session_activity_links%ROWTYPE; activity_value bigint;
BEGIN
  subject := planning_private.require_allowed_user();
  IF p_confirm IS DISTINCT FROM true OR p_activity_id IS NULL
     OR p_activity_id !~ '^[1-9][0-9]{0,18}$'
     OR p_expected_revision IS NULL OR p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$' THEN
    RAISE EXCEPTION 'Invalid manual activity link' USING ERRCODE = '22023';
  END IF;
  IF p_activity_id::numeric > 9223372036854775807
     OR p_expected_revision::numeric > 9223372036854775807 THEN
    RAISE EXCEPTION 'Invalid manual activity link' USING ERRCODE = '22023';
  END IF;
  activity_value := p_activity_id::bigint;
  SELECT * INTO session_row FROM planning_private.planned_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND OR session_row.status NOT IN ('planned','completed') THEN
    RAISE EXCEPTION 'Planning session unavailable' USING ERRCODE = '23503';
  END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR UPDATE;
  IF api_revision::text <> p_expected_revision THEN
    RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE = '40001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM coaching.garmin_activities a WHERE a.activity_id = activity_value) THEN
    RAISE EXCEPTION 'Activity unavailable for manual association' USING ERRCODE = '23503';
  END IF;
  INSERT INTO planning_private.session_activity_links(session_id, activity_id, link_source, verification_state)
  VALUES (p_session_id, activity_value, 'manual', 'verified')
  RETURNING * INTO new_link;
  api_revision := planning_private.bump_api_revision();
  INSERT INTO planning_private.plan_change_events(entity_kind, entity_id, revision, event_kind, actor_id)
  VALUES ('activity_link', new_link.id, new_link.revision, 'linked', subject);
  RETURN pg_catalog.jsonb_build_object('revision', api_revision::text,
    'link', pg_catalog.jsonb_build_object('id', new_link.id::text, 'session_id', new_link.session_id::text,
      'activity_id', new_link.activity_id::text, 'link_source', new_link.link_source,
      'verification_state', new_link.verification_state,
      'linked_at', new_link.linked_at, 'revision', new_link.revision::text));
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'Activity already has an active planning link' USING ERRCODE = '23505';
END $$;

CREATE FUNCTION public.planning_unlink_activity_v1(p_link_id uuid, p_expected_revision text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; api_revision bigint; link_row planning_private.session_activity_links%ROWTYPE;
  linked_session_id uuid;
  session_row planning_private.planned_sessions%ROWTYPE;
BEGIN
  subject := planning_private.require_allowed_user();
  IF p_expected_revision IS NULL OR p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$'
     OR p_expected_revision::numeric > 9223372036854775807 THEN
    RAISE EXCEPTION 'Invalid Planning revision' USING ERRCODE = '22023';
  END IF;
  SELECT session_id INTO linked_session_id FROM planning_private.session_activity_links
    WHERE id = p_link_id AND unlinked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Activity link unavailable' USING ERRCODE = '23503'; END IF;
  SELECT * INTO session_row FROM planning_private.planned_sessions WHERE id = linked_session_id FOR UPDATE;
  SELECT * INTO link_row FROM planning_private.session_activity_links
    WHERE id = p_link_id AND unlinked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Activity link unavailable' USING ERRCODE = '23503'; END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR UPDATE;
  IF api_revision::text <> p_expected_revision THEN
    RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE = '40001';
  END IF;
  UPDATE planning_private.session_activity_links SET unlinked_at = pg_catalog.clock_timestamp()
    WHERE id = p_link_id RETURNING * INTO link_row;
  api_revision := planning_private.bump_api_revision();
  INSERT INTO planning_private.plan_change_events(entity_kind, entity_id, revision, event_kind, actor_id)
  VALUES ('activity_link', link_row.id, link_row.revision, 'unlinked', subject);
  RETURN pg_catalog.jsonb_build_object('revision', api_revision::text, 'unlinked', true,
    'link_id', link_row.id::text);
END $$;

CREATE FUNCTION public.planning_record_coach_decision_v1(
  p_proposal_id text,
  p_cycle_id uuid,
  p_expected_cycle_revision text,
  p_session_id uuid,
  p_expected_session_revision text,
  p_expected_api_revision text,
  p_archive_revision text,
  p_algorithm_version text,
  p_reference_date date,
  p_valid_until date,
  p_decision text,
  p_change jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE subject uuid; cycle_row planning_private.plan_cycles%ROWTYPE;
  session_row planning_private.planned_sessions%ROWTYPE; api_revision bigint; archive_revision bigint;
  existing planning_private.coach_decisions%ROWTYPE; decision_row planning_private.coach_decisions%ROWTYPE;
  verified_misses integer := 0; changed planning_private.planned_sessions%ROWTYPE;
  expected_api_revision_value bigint; expected_archive_revision_value bigint;
  change_key_count integer;
BEGIN
  subject := planning_private.require_allowed_user();
  IF p_cycle_id IS NULL
     OR p_proposal_id IS NULL OR pg_catalog.length(p_proposal_id) NOT BETWEEN 1 AND 200
     OR p_proposal_id !~ '^[A-Za-z0-9/._:-]+$'
     OR p_algorithm_version IS DISTINCT FROM 'gch-coach-rules/0.1.0'
     OR p_decision IS NULL OR p_decision NOT IN ('approved','rejected')
     OR p_reference_date IS NULL OR NOT pg_catalog.isfinite(p_reference_date)
     OR p_valid_until IS NULL OR NOT pg_catalog.isfinite(p_valid_until)
     OR p_valid_until <> p_reference_date + 7 OR p_valid_until < CURRENT_DATE
     OR p_reference_date NOT BETWEEN CURRENT_DATE - 1 AND CURRENT_DATE + 1
     OR p_expected_cycle_revision IS NULL OR p_expected_cycle_revision !~ '^[1-9][0-9]{0,18}$'
     OR p_expected_api_revision IS NULL OR p_expected_api_revision !~ '^(0|[1-9][0-9]{0,18})$'
     OR p_archive_revision IS NULL OR p_archive_revision !~ '^(0|[1-9][0-9]{0,18})$'
     OR (p_expected_session_revision IS NOT NULL AND p_expected_session_revision !~ '^[1-9][0-9]{0,18}$')
     OR (p_session_id IS NULL) <> (p_expected_session_revision IS NULL)
     OR (p_decision = 'rejected' AND p_change IS NOT NULL) THEN
    RAISE EXCEPTION 'Invalid coach decision' USING ERRCODE = '22023';
  END IF;

  IF p_decision = 'approved' THEN
    IF p_change IS NULL OR pg_catalog.jsonb_typeof(p_change) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Invalid coach change' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.count(*)::integer INTO change_key_count
      FROM pg_catalog.jsonb_object_keys(p_change);
    IF change_key_count <> 2 THEN
      RAISE EXCEPTION 'Invalid coach change' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT * INTO existing FROM planning_private.coach_decisions
    WHERE actor_id = subject AND proposal_id = p_proposal_id;
  IF FOUND THEN
    IF existing.decision <> p_decision OR existing.cycle_id <> p_cycle_id
       OR existing.session_id IS DISTINCT FROM p_session_id
       OR existing.expected_cycle_revision::text <> p_expected_cycle_revision
       OR existing.expected_session_revision::text IS DISTINCT FROM p_expected_session_revision
       OR existing.expected_api_revision::text <> p_expected_api_revision
       OR existing.archive_revision::text <> p_archive_revision
       OR existing.reference_date <> p_reference_date OR existing.valid_until <> p_valid_until
       OR (p_decision = 'approved' AND (
         existing.session_type_after IS DISTINCT FROM p_change->>'session_type'
         OR existing.session_title_after IS DISTINCT FROM p_change->>'title')) THEN
      RAISE EXCEPTION 'Decision key already used' USING ERRCODE = '23505';
    END IF;
    RETURN pg_catalog.jsonb_build_object('decision_id', existing.id::text, 'proposal_id', existing.proposal_id,
      'decision', existing.decision, 'applied', existing.decision = 'approved', 'idempotent', true,
      'revision', (SELECT revision::text FROM planning_private.api_state WHERE singleton),
      'session', CASE WHEN existing.session_id IS NULL THEN NULL ELSE planning_private.session_json(existing.session_id) END);
  END IF;

  IF p_expected_cycle_revision::numeric > 9223372036854775807
     OR p_expected_api_revision::numeric > 9223372036854775807
     OR p_archive_revision::numeric > 9223372036854775807
     OR (p_expected_session_revision IS NOT NULL AND p_expected_session_revision::numeric > 9223372036854775807) THEN
    RAISE EXCEPTION 'Invalid coach decision revision' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO cycle_row FROM planning_private.plan_cycles WHERE id = p_cycle_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Planning cycle unavailable' USING ERRCODE = '23503'; END IF;
  IF p_session_id IS NOT NULL THEN
    SELECT * INTO session_row FROM planning_private.planned_sessions WHERE id = p_session_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Planning session unavailable' USING ERRCODE = '23503'; END IF;
  END IF;
  -- Lock order matches Planning mutations: entity rows, then the global snapshot row.
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR UPDATE;
  -- Recheck idempotency after all mutation locks but before stale-revision checks.
  -- A concurrent double-click sees the committed request after waiting, rather
  -- than failing solely because the first request advanced the revisions.
  SELECT * INTO existing FROM planning_private.coach_decisions
    WHERE actor_id = subject AND proposal_id = p_proposal_id;
  IF FOUND THEN
    IF existing.decision <> p_decision OR existing.cycle_id <> p_cycle_id
       OR existing.session_id IS DISTINCT FROM p_session_id
       OR existing.expected_cycle_revision::text <> p_expected_cycle_revision
       OR existing.expected_session_revision::text IS DISTINCT FROM p_expected_session_revision
       OR existing.expected_api_revision::text <> p_expected_api_revision
       OR existing.archive_revision::text <> p_archive_revision
       OR existing.reference_date <> p_reference_date OR existing.valid_until <> p_valid_until
       OR (p_decision = 'approved' AND (
         existing.session_type_after IS DISTINCT FROM p_change->>'session_type'
         OR existing.session_title_after IS DISTINCT FROM p_change->>'title')) THEN
      RAISE EXCEPTION 'Decision key already used' USING ERRCODE = '23505';
    END IF;
    RETURN pg_catalog.jsonb_build_object('decision_id', existing.id::text, 'proposal_id', existing.proposal_id,
      'decision', existing.decision, 'applied', existing.decision = 'approved', 'idempotent', true,
      'revision', api_revision::text,
      'session', CASE WHEN existing.session_id IS NULL THEN NULL ELSE planning_private.session_json(existing.session_id) END);
  END IF;

  IF api_revision::text <> p_expected_api_revision THEN
    RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE = '40001';
  END IF;
  IF cycle_row.revision::text <> p_expected_cycle_revision OR cycle_row.status NOT IN ('draft','active') THEN
    RAISE EXCEPTION 'Planning cycle revision conflict' USING ERRCODE = '40001';
  END IF;
  IF p_session_id IS NOT NULL AND
     (session_row.cycle_id IS DISTINCT FROM p_cycle_id OR session_row.revision::text <> p_expected_session_revision) THEN
    RAISE EXCEPTION 'Planning session revision conflict' USING ERRCODE = '40001';
  END IF;
  SELECT revision INTO archive_revision FROM coaching.intelligence_state WHERE singleton FOR SHARE;
  IF archive_revision::text <> p_archive_revision THEN
    RAISE EXCEPTION 'Garmin archive revision conflict' USING ERRCODE = '40001';
  END IF;
  expected_api_revision_value := api_revision;
  expected_archive_revision_value := archive_revision;

  IF p_proposal_id !~ '^gch-coach-rules/0[.]1[.]0:(abstain|maintain|modify):[A-Za-z0-9._:-]+$' THEN
    RAISE EXCEPTION 'Invalid coach proposal identifier' USING ERRCODE = '22023';
  END IF;
  IF p_decision = 'approved' THEN
    IF p_session_id IS NULL OR session_row.status <> 'planned'
       OR session_row.session_type <> 'quality'
       OR session_row.session_date < p_reference_date
       OR session_row.session_date > p_reference_date + 7
       OR p_proposal_id <> 'gch-coach-rules/0.1.0:modify:' || session_row.id::text || ':' || session_row.session_date::text
       OR p_change->>'session_type' IS DISTINCT FROM 'easy'
       OR p_change->>'title' IS DISTINCT FROM session_row.title || ' · versione facile proposta'
       OR pg_catalog.length(p_change->>'title') > 160 THEN
      RAISE EXCEPTION 'Coach proposal is no longer applicable' USING ERRCODE = '40001';
    END IF;
    SELECT pg_catalog.count(*)::integer INTO verified_misses
    FROM planning_private.planned_sessions s
    WHERE s.cycle_id = p_cycle_id AND s.status = 'planned' AND s.session_date < p_reference_date
      AND NOT EXISTS (SELECT 1 FROM planning_private.session_activity_links l
        WHERE l.session_id = s.id AND l.unlinked_at IS NULL)
      AND EXISTS (SELECT 1 FROM coaching.import_coverage c
        WHERE c.day = s.session_date AND c.source = 'activities'
          AND c.attempt_state = c.evidence AND c.evidence IN ('success_with_data','success_empty')
          AND c.succeeded_at IS NOT NULL AND c.reconciliation = 'verified'
          AND c.item_count = c.observed_count AND c.missing_count = 0
          AND c.item_count = (SELECT pg_catalog.count(*) FROM coaching.garmin_activities a
            WHERE a.activity_date = c.day AND a.activity_id > 0));
    IF verified_misses < 2 THEN
      RAISE EXCEPTION 'Coach proposal evidence is no longer sufficient' USING ERRCODE = '40001';
    END IF;
    UPDATE planning_private.planned_sessions SET
      session_type = 'easy', title = p_change->>'title'
      WHERE id = p_session_id RETURNING * INTO changed;
    api_revision := planning_private.bump_api_revision();
    INSERT INTO planning_private.plan_change_events(entity_kind, entity_id, revision, event_kind, actor_id)
      VALUES ('session', changed.id, changed.revision, 'edited', subject);
  ELSE
    -- Rejections are durable user decisions and advance the same snapshot
    -- revision so cursors and clients observe the new audit record.
    api_revision := planning_private.bump_api_revision();
  END IF;

  INSERT INTO planning_private.coach_decisions(
    actor_id, proposal_id, cycle_id, session_id, decision, algorithm_version,
    reference_date, valid_until, archive_revision, expected_api_revision,
    expected_cycle_revision, expected_session_revision, session_type_before, session_type_after,
    session_title_before, session_title_after)
  VALUES (subject, p_proposal_id, p_cycle_id, p_session_id, p_decision, p_algorithm_version,
    p_reference_date, p_valid_until, expected_archive_revision_value, expected_api_revision_value,
    cycle_row.revision, CASE WHEN p_session_id IS NULL THEN NULL ELSE session_row.revision END,
    CASE WHEN p_decision = 'approved' THEN session_row.session_type ELSE NULL END,
    CASE WHEN p_decision = 'approved' THEN changed.session_type ELSE NULL END,
    CASE WHEN p_decision = 'approved' THEN session_row.title ELSE NULL END,
    CASE WHEN p_decision = 'approved' THEN changed.title ELSE NULL END)
  RETURNING * INTO decision_row;
  RETURN pg_catalog.jsonb_build_object('decision_id', decision_row.id::text, 'proposal_id', decision_row.proposal_id,
    'decision', decision_row.decision, 'applied', decision_row.decision = 'approved', 'idempotent', false,
    'revision', api_revision::text,
    'session', CASE WHEN p_session_id IS NULL THEN NULL ELSE planning_private.session_json(p_session_id) END);
END $$;

CREATE FUNCTION public.planning_list_coach_decisions_v1(
  p_limit integer DEFAULT 100,
  p_after_id uuid DEFAULT NULL,
  p_expected_revision text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE api_revision bigint; total_count integer; page_rows jsonb; has_more boolean; next_id uuid;
BEGIN
  PERFORM planning_private.require_allowed_user();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
     OR (p_expected_revision IS NOT NULL AND p_expected_revision !~ '^(0|[1-9][0-9]{0,18})$') THEN
    RAISE EXCEPTION 'Invalid coach decision page' USING ERRCODE = '22023';
  END IF;
  SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR SHARE;
  IF p_expected_revision IS NOT NULL AND api_revision::text <> p_expected_revision THEN
    RAISE EXCEPTION 'Planning revision conflict' USING ERRCODE = '40001';
  END IF;
  SELECT pg_catalog.count(*)::integer INTO total_count FROM planning_private.coach_decisions;
  WITH page AS (
    SELECT d.id,d.proposal_id,d.cycle_id,d.session_id,d.decision,d.algorithm_version,
      d.reference_date,d.valid_until,d.archive_revision,d.expected_api_revision,
      d.expected_cycle_revision,d.expected_session_revision,d.session_type_before,d.session_type_after,
      d.session_title_before,d.session_title_after,d.created_at
    FROM planning_private.coach_decisions d WHERE p_after_id IS NULL OR d.id > p_after_id
    ORDER BY d.id LIMIT p_limit + 1
  ), numbered AS (SELECT page.*, pg_catalog.row_number() OVER (ORDER BY id) AS rn FROM page)
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id',id::text,'proposal_id',proposal_id,'cycle_id',cycle_id::text,'session_id',session_id::text,
      'decision',decision,'algorithm_version',algorithm_version,'reference_date',reference_date::text,
      'valid_until',valid_until::text,'archive_revision',archive_revision::text,
      'expected_api_revision',expected_api_revision::text,'expected_cycle_revision',expected_cycle_revision::text,
      'expected_session_revision',expected_session_revision::text,'session_type_before',session_type_before,
      'session_type_after',session_type_after,'session_title_before',session_title_before,
      'session_title_after',session_title_after,'created_at',created_at)
      ORDER BY id) FILTER (WHERE rn <= p_limit),'[]'::jsonb),
    coalesce(pg_catalog.bool_or(rn > p_limit),false),(pg_catalog.max(id::text) FILTER (WHERE rn = p_limit))::uuid
  INTO page_rows,has_more,next_id FROM numbered;
  RETURN pg_catalog.jsonb_build_object('revision',api_revision::text,'count',total_count,
    'has_more',has_more,'next_cursor',CASE WHEN has_more THEN next_id::text ELSE NULL END,'rows',page_rows);
END $$;

REVOKE ALL ON FUNCTION public.planning_list_activity_links_v1(uuid,integer,uuid,text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.planning_link_activity_v1(uuid,text,text,boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.planning_unlink_activity_v1(uuid,text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.planning_list_coach_decisions_v1(integer,uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.planning_list_activity_links_v1(uuid,integer,uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.planning_link_activity_v1(uuid,text,text,boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.planning_unlink_activity_v1(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.planning_record_coach_decision_v1(text,uuid,text,uuid,text,text,text,text,date,date,text,jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.planning_list_coach_decisions_v1(integer,uuid,text) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
