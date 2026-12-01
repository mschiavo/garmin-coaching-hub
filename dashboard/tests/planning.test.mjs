import {coachCalendar, decisionBlockReason} from '../src/analytics/coachCenter.ts';
import {efficiency, homogeneousEfficiency} from '../src/analytics/efficiency.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanningClient, PlanningError } from '../src/planning/client.ts';
import { adaptPlanningToCoaching, applicableSessionChange } from '../src/analytics/planningAdapter.ts';

const cycle = { id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c201', name: 'Synthetic', start_date: '2026-11-21', end_date: '2026-12-05', timezone: 'Europe/Rome', status: 'draft', revision: '1' };
const session = (id, day, type, title = type) => ({ id: `a98e4552-8c7b-4bb5-9f0c-9aa3bf31c20${id}`, cycle_id: cycle.id, week_start: '2026-11-16', session_date: day, sport: 'running', session_type: type, title, description: null, notes: null, target_distance_m: null, target_duration_s: null, status: 'planned', completion_kind: null, revision: '1' });
const sessions = [session(1, '2026-11-21', 'easy'), session(2, '2026-11-24', 'easy'), session(3, '2026-11-27', 'easy'), session(4, '2026-11-30', 'quality', 'Tempo')];
const archive = (coverage = []) => ({
  activities: [{ id: '9010000000000001', date: '2026-11-27', type: 'trail_running', name: 'Synthetic run', distance_m: 8000, duration_s: 2700, average_hr: null }], daily: [], updated_at: null,
  metadata: { api_version: 2, schema_version: 34, reliability_version: 1, revision: '17', activities: { min: '2026-11-21', max: '2026-11-28', count: 1 }, daily: { min: null, max: null, count: 0 }, coverage: { min: '2026-11-21', max: '2026-11-28', count: coverage.length }, coverage_status: 'available', anomalies: { activities: 0, daily: 0 }, updated_at: null },
  coverage, requested: { start: '2026-11-21', end: '2026-11-28' }, acquired: { start: '2026-11-21', end: '2026-11-28' },
});
const verifiedEmpty = day => ({ date: day, source: 'activities', attempt_state: 'success_empty', evidence: 'success_empty', attempted_at: `${day}T23:00:00Z`, succeeded_at: `${day}T23:00:00Z`, item_count: 0, quality: 'source_empty', error_code: null, reconciliation: 'verified', observed_count: 0, missing_count: 0 });
const link = { id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c299', session_id: sessions[2].id, activity_id: '9010000000000001', link_source: 'manual', verification_state: 'verified', linked_at: '2026-11-28T12:00:00Z', revision: '1' };
const signal = () => new AbortController().signal;

test('Planning client validates DTOs, preserves bigint text, pages and aborts requests', async () => {
  const calls = [];
  const rpc = async (name, args, abortSignal) => {
    calls.push([name, args]); assert.ok(abortSignal instanceof AbortSignal);
    if (args.p_cursor === null) return { data: { revision: '8', count: 2, has_more: true, next_cursor: 'opaque-cursor', rows: [cycle] }, error: null };
    return { data: { revision: '8', count: 2, has_more: false, next_cursor: null, rows: [{ ...cycle, id: 'b98e4552-8c7b-4bb5-9f0c-9aa3bf31c201' }] }, error: null };
  };
  const page = await createPlanningClient(rpc, signal()).listCycles();
  assert.equal(page.rows.length, 2); assert.equal(calls.length, 2); assert.equal(calls[1][1].p_cursor, 'opaque-cursor');
  const linkResponse = { revision: '9', link };
  const linked = await createPlanningClient(async () => ({ data: linkResponse, error: null }), signal()).linkActivity(sessions[0].id, '9010000000000001', '8');
  assert.equal(linked.link.activity_id, '9010000000000001');
  await assert.rejects(createPlanningClient(async () => ({ data: { ...linkResponse, link: { ...link, activity_id: 9007199254740993 } }, error: null }), signal()).linkActivity(sessions[0].id, '9010000000000001', '8'), PlanningError);
  await assert.rejects(createPlanningClient(async () => ({ data: { revision: 1, count: 0, rows: [], has_more: false, next_cursor: null }, error: null }), signal()).listCycles(), error => error instanceof PlanningError && error.kind === 'invalid');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(createPlanningClient(async () => ({ data: null, error: null }), abort.signal).listCycles(), { name: 'AbortError' });
  await assert.rejects(createPlanningClient((name, args, timeoutSignal) => new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 100);
    timeoutSignal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error('aborted')); }, {once: true});
  }), signal(), 5).listCycles(), error => error instanceof PlanningError && error.kind === 'unavailable');
});

test('Planning client returns neutral typed stale-revision and authorization errors', async () => {
  for (const [code, kind] of [['40001', 'conflict'], ['42501', 'denied']]) {
    await assert.rejects(createPlanningClient(async () => ({ data: null, error: { code } }), signal()).listCycles(), error => error instanceof PlanningError && error.kind === kind && !error.message.includes(code));
  }
});

test('coach adapter requires verified complete coverage and explicit activity links', () => {
  const sufficient = [verifiedEmpty('2026-11-21'), verifiedEmpty('2026-11-24')];
  const ready = adaptPlanningToCoaching(cycle, sessions, [link], archive(sufficient), '2026-11-28');
  assert.equal(ready.status, 'ready');
  if (ready.status !== 'ready') return;
  assert.equal(ready.assessment.sessions.completed, 1);
  assert.equal(ready.assessment.sessions.missedVerified, 2);
  assert.equal(ready.assessment.sessions.uncertain, 0);
  assert.equal(ready.input.activities[0].plannedWorkoutId, sessions[2].id);
  assert.equal(ready.assessment.proposals[0].decision, 'modify');
  assert.equal(ready.assessment.proposals[0].change.after.intensity, 'unspecified');
  const applicable = applicableSessionChange(ready);
  assert.equal(applicable?.sessionType, 'easy');

  const incomplete = adaptPlanningToCoaching(cycle, sessions, [link], archive([verifiedEmpty('2026-11-21')]), '2026-11-28');
  assert.equal(incomplete.status, 'ready');
  if (incomplete.status === 'ready') {
    const abstention = incomplete.assessment.proposals[0];
    assert.equal(abstention.decision, 'abstain');
    assert.equal(abstention.id, `gch-coach-rules/0.1.0:abstain:coverage:${cycle.id}`);
  }
  const noLink = adaptPlanningToCoaching(cycle, sessions, [], archive(sufficient), '2026-11-28');
  assert.equal(noLink.status, 'ready');
  if (noLink.status === 'ready') assert.equal(noLink.assessment.sessions.completed, 0);
  assert.equal(adaptPlanningToCoaching(cycle, [sessions[0], { ...sessions[1], session_type: 'tempo-unknown' }], [], archive(sufficient), '2026-11-28').status, 'abstain');
  assert.equal(adaptPlanningToCoaching(cycle, sessions, [{ ...link, activity_id: '9223372036854775808' }], archive(sufficient), '2026-11-28').status, 'abstain');
  assert.equal(applicableSessionChange({ status: 'abstain', reason: 'missing', limitations: [] }), null);
});

test('only conflicts on past session dates invalidate the planning assessment', () => {
  const conflict = day => ({ ...verifiedEmpty(day), reconciliation: 'conflict', missing_count: 1 });
  const unrelated = adaptPlanningToCoaching(cycle, sessions, [link],
    archive([verifiedEmpty('2026-11-21'), verifiedEmpty('2026-11-24'), conflict('2026-11-23')]), '2026-11-28');
  assert.equal(unrelated.status, 'ready');
  assert.equal(unrelated.assessment.proposals[0].decision, 'modify');
  assert.equal(unrelated.input.coverage.find(row => row.date === '2026-11-23').status, 'partial');

  const relevant = adaptPlanningToCoaching(cycle, sessions, [link],
    archive([conflict('2026-11-21'), verifiedEmpty('2026-11-24')]), '2026-11-28');
  assert.equal(relevant.status, 'ready');
  assert.equal(relevant.assessment.status, 'invalid');
  assert.equal(relevant.assessment.proposals[0].decision, 'abstain');
});

test('snapshot pagination rejects a missing final row and a repeated identifier', async () => {
  const page = (rows, count, more) => ({data: {rows, count, revision: '1', has_more: more, next_cursor: more ? 'next' : null}, error: null});
  for (const fetch of [
    () => page([cycle], 2, false),
    (_, args) => page([cycle], 2, args.p_cursor === null),
  ]) {
    await assert.rejects(createPlanningClient(fetch, signal()).listCycles(), error => error.kind === 'invalid');
  }
});

test('Coach calendar classifies global links and keeps a verified absence distinct from a missing day', () => {
  const snapshot = {cycles: [cycle], cycleId: cycle.id, revision: '2', sessions, links: [], globalLinks: [link], decisions: []};
  snapshot.globalLinks = [{ ...link, session_id: 'other-cycle-session' }];
  const calendar = coachCalendar(snapshot, archive([verifiedEmpty('2026-11-24')]), '2026-11-27', '2026-11-28');
  assert.equal(calendar.next.id, sessions[2].id);
  assert.equal(calendar.days.find(day => day.date === '2026-11-27').observed[0].association, 'Associata fuori da questo ciclo');
  assert.equal(calendar.days.find(day => day.date === '2026-11-24').planned[0].state, 'Non associata · copertura verificata');
  assert.equal(calendar.days.find(day => day.date === '2026-11-27').planned[0].state, 'Non valutabile');
});

test('Coach guards historical, ambiguous timezone, server date and shared precedent before any write', () => {
  const proposal = {id: 'same-proposal', validUntil: '2026-12-05'};
  const snapshot = {decisions: []};
  const context = {proposal, cycle, snapshot, archive: archive(), timezone: cycle.timezone,
    today: '2026-11-28', referenceDate: '2026-11-28', utcToday: '2026-11-27', unavailable: false};
  assert.equal(decisionBlockReason(context), null);
  assert.match(decisionBlockReason({...context, referenceDate: '2026-11-27'}), /sola lettura/);
  assert.match(decisionBlockReason({...context, timezone: 'UTC'}), /Fusi/);
  assert.match(decisionBlockReason({...context, utcToday: '2026-11-26'}), /contratto server/);
  assert.match(decisionBlockReason({...context, unavailable: true}), /snapshot/);
  snapshot.decisions.push({cycle_id: cycle.id, proposal_id: proposal.id});
  assert.match(decisionBlockReason(context), /condivisa/);
});

test('Coach efficiency does not pool underpopulated cohorts', () => {
  const rows = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-10-04', '2026-10-05', '2026-10-06']
    .map((date, index) => ({date, type: index % 3 === 0 ? 'trail_running' : 'running',
      distance_m: 6000, duration_s: 2000, average_hr: 148}));
  assert.equal(homogeneousEfficiency(efficiency(rows), '2026-11-02', () => true).change, null);
  const runs = efficiency(rows.map(row => ({...row, type: 'running'})));
  assert.equal(homogeneousEfficiency(runs, '2026-11-02', () => true).change, 0);
});
