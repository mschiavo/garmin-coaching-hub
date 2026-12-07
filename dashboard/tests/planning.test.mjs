import {coachCalendar, coachWeekFacts, decisionBlockReason} from '../src/analytics/coachCenter.ts';
import {efficiency, homogeneousEfficiency} from '../src/analytics/efficiency.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanningClient, PlanningError } from '../src/planning/client.ts';
import { adaptPlanningToCoaching, applicableSessionChange } from '../src/analytics/planningAdapter.ts';
import { longRunReview } from '../src/analytics/longRunReview.ts';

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
  const goal={id:'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c299',cycle_id:cycle.id,scope:'race',metric:'race_time',target:'7200.00',unit:'s',direction:'lower_is_better',start_date:'2026-11-21',end_date:'2026-12-05',timezone:'Europe/Rome',event_name:'Synthetic',status:'active',revision:'1'};
  const goalPage=await createPlanningClient(async(name,args)=>({data:{revision:'8',rows:[goal]},error:null}),signal()).listCycleGoals(cycle.id,'8');
  assert.equal(goalPage.rows[0].target,'7200.00');
  await assert.rejects(createPlanningClient(async()=>({data:{revision:'8',rows:[{...goal,cycle_id:'b98e4552-8c7b-4bb5-9f0c-9aa3bf31c201'}]},error:null}),signal()).listCycleGoals(cycle.id,'8'),error=>error instanceof PlanningError&&error.kind==='invalid');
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

test('coach adapter uses an owned active race goal with provenance and does not infer a goal from the cycle title',()=>{
  const goal={id:'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c299',cycle_id:cycle.id,scope:'race',metric:'race_time',target:'7200',unit:'s',direction:'lower_is_better',start_date:cycle.start_date,end_date:cycle.end_date,timezone:cycle.timezone,event_name:'Mezza sintetica',status:'active',revision:'1'};
  const linked=adaptPlanningToCoaching(cycle,sessions,[link],archive([verifiedEmpty('2026-11-21')]),'2026-11-28',[goal]);
  assert.equal(linked.status,'ready');
  if(linked.status==='ready'){
    assert.deepEqual(linked.input.goal,{id:goal.id,kind:'race',target:7200,unit:'s',targetDate:goal.end_date,provenance:'Obiettivo atleta · RPC Planning V4.6 · race · Mezza sintetica'});
  }
  const absent=adaptPlanningToCoaching(cycle,sessions,[link],archive([verifiedEmpty('2026-11-21')]),'2026-11-28');
  assert.equal(absent.status,'ready');
  if(absent.status==='ready')assert.equal(absent.input.goal,null);
  const raceSession={...sessions[3],session_type:'race',title:'Gara obiettivo'};
  const withEvent=adaptPlanningToCoaching(cycle,sessions.map((row,index)=>index===3?raceSession:row),[link],archive([verifiedEmpty('2026-11-21')]),'2026-11-28',[goal]);
  assert.equal(withEvent.status,'ready');
  if(withEvent.status==='ready')assert.ok(withEvent.input.workouts.every(workout=>workout.id!==raceSession.id));
});

test('explicit rest and unavailability rows are visible in calendar but excluded from missed-workout and next-session logic',()=>{
  const rest={...session(5,'2026-11-24','rest','Indisponibilità programmata'),sport:'rest'};
  const snapshot={cycles:[cycle],cycleId:cycle.id,revision:'2',sessions:[rest,sessions[1],sessions[2]],links:[],globalLinks:[],decisions:[]};
  const calendar=coachCalendar(snapshot,archive([verifiedEmpty('2026-11-24')]),'2026-11-24','2026-11-28');
  assert.ok(calendar.days.find(day=>day.date==='2026-11-24').planned.some(row=>row.state==='Indisponibilità programmata'));
  assert.equal(calendar.next.id,sessions[1].id);
  const assessed=adaptPlanningToCoaching(cycle,[rest,sessions[0],sessions[1],sessions[2]],[],archive([verifiedEmpty('2026-11-21'),verifiedEmpty('2026-11-24')]),'2026-11-28');
  assert.equal(assessed.status,'ready');
  if(assessed.status==='ready'){
    assert.ok(assessed.input.workouts.every(workout=>workout.kind!=='rest'));
    assert.equal(assessed.assessment.sessions.missedVerified,2);
  }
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
  assert.equal(calendar.days.find(day => day.date === '2026-11-24').planned[0].state, 'Nessuna attività rilevata · copertura verificata');
  assert.equal(calendar.days.find(day => day.date === '2026-11-27').planned[0].state, 'Non valutabile');
  const facts = coachWeekFacts(calendar, '2026-11-28');
  assert.equal(facts.noActivityVerifiedDays, 1);
  assert.equal(facts.outsideCycleActivities, 1);
  assert.equal(facts.unknownCoverageDays, 5);
});

test('Coach week classifies same-day unlinked runs, unverified associations, and explicit manual completion separately', () => {
  const day = '2026-11-24';
  const twoRuns = [{...archive([verifiedEmpty(day)]).activities[0], id: '9010000000000001', date: day},
    {id: '9010000000000002', date: day, type: 'running', name: 'Synthetic', distance_m: 6000, duration_s: 2000, average_hr: null}];
  const state = archive([{...verifiedEmpty(day), attempt_state: 'success_with_data', evidence: 'success_with_data', item_count: 2, observed_count: 2, missing_count: 0}]);
  state.activities = twoRuns;
  const manual = {...sessions[0], session_date: day, status: 'completed', completion_kind: 'manual'};
  const completedUnlinked = {...sessions[1], session_date: day, status: 'completed', completion_kind: null};
  const pendingSession = {...sessions[2], session_date: day};
  const pendingLink = {...link, session_id: sessions[2].id, verification_state: 'pending'};
  const calendar = coachCalendar({cycles: [cycle], cycleId: cycle.id, revision: '2', sessions: [manual, completedUnlinked, pendingSession],
    links: [pendingLink], globalLinks: [pendingLink], decisions: []}, state, day, '2026-11-28');
  const entry = calendar.days.find(item => item.date === day);
  assert.deepEqual(entry.planned.map(row => row.state), ['Completamento manuale', 'Completamento dichiarato · link non verificato', 'Associazione non verificata']);
  assert.equal(entry.observed.length, 2);
  assert.deepEqual(entry.observed.map(row => row.association), ['Associazione non verificata', 'Senza associazione']);
  const facts = coachWeekFacts(calendar, '2026-11-28');
  assert.equal(facts.manual, 1);
  assert.equal(facts.completedUnverified, 1);
  assert.equal(facts.unverifiedActivities, 1);
  assert.equal(facts.unlinkedActivities, 1);
});

test('Coach week reports duplicate global links as discordant instead of selecting the last association', () => {
  const day = '2026-11-27';
  const duplicateLink = {...link, id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c298', session_id: 'other-cycle-session'};
  const calendar = coachCalendar({cycles: [cycle], cycleId: cycle.id, revision: '2', sessions: [], links: [], globalLinks: [link, duplicateLink], decisions: []}, archive([verifiedEmpty(day)]), day, '2026-11-28');
  assert.equal(calendar.days.find(item => item.date === day).observed[0].association, 'Associazioni discordanti');
  assert.equal(coachWeekFacts(calendar, '2026-11-28').conflictingActivities, 1);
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

test('half-marathon long-run review uses explicit verified links and keeps recovery descriptive', () => {
  const long = (id, day, extra = {}) => ({ ...session(id, day, 'long', `Long ${id}`), target_distance_m: '12000', ...extra });
  const linkedId = '9010000000000002';
  const linkedDay = '2026-11-23';
  const syntheticArchive = archive([
    {...verifiedEmpty('2026-11-22'), reconciliation: 'verified', observed_count: 0, missing_count: 0},
    {...verifiedEmpty(linkedDay), attempt_state: 'success_with_data', evidence: 'success_with_data', item_count: 1, reconciliation: 'verified', observed_count: 1},
  ]);
  syntheticArchive.activities.push({id: linkedId, date: linkedDay, type: 'running', name: 'Synthetic long', distance_m: 11800, duration_s: 5000, average_hr: null});
  syntheticArchive.daily.push({date: linkedDay, sleep_h: 7.5, hrv: 48, resting_hr: null, stress: null, bb_charged: null, bb_drained: null, steps: null});
  for (const source of ['sleep', 'hrv']) syntheticArchive.coverage.push({date: linkedDay, source, attempt_state: 'success_with_data', evidence: 'success_with_data', succeeded_at: `${linkedDay}T23:00:00Z`});
  const rows = [long(1, linkedDay), long(2, '2026-11-22'),
    long(3, '2026-11-24', {completion_kind: 'manual', status: 'completed'}),
    long(4, '2026-11-25'), long(6, '2026-11-26', {status: 'completed'}), long(5, '2026-11-30')];
  const verifiedLink = {...link, session_id: rows[0].id, activity_id: linkedId, verification_state: 'verified'};
  const snapshot = {
    sessions: rows, links: [verifiedLink], globalLinks: [verifiedLink],
  };
  const result = longRunReview(snapshot, syntheticArchive, '2026-11-29');
  assert.deepEqual(result.map(row => row.state), ['verified_empty', 'linked', 'manual', 'unknown', 'partial', 'planned']);
  assert.equal(result[1].distanceDifferenceM, -200);
  assert.equal(result[1].recovery.sleep.value, 7.5);
  assert.equal(result[1].recovery.hrv.value, 48);
  assert.equal(result[1].recovery.sleep.state, 'available');
  assert.equal(result[1].recovery.hrv.state, 'available');
  assert.equal(result[1].recoveryContext, 'available');
  assert.equal(result[0].activity, null, 'verified absence is not represented as a missed workout activity');
  assert.equal(result[4].stateLabel, 'Completamento senza associazione verificabile');
  assert.equal(longRunReview({...snapshot, sessions: rows.map((row, i) => i === 0 ? {...row, sport: 'cycling'} : row)}, syntheticArchive, '2026-11-29').length, 5);
});

test('long-run review surfaces duplicate links, unverified links, and conflicting recovery rows', () => {
  const baseSession = {...session(1, '2026-11-23', 'long'), target_distance_m: '12000'};
  const firstLink = {...link, session_id: baseSession.id};
  const secondLink = {...firstLink, id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c298', activity_id: '9010000000000002'};
  const syntheticArchive = archive();
  syntheticArchive.daily.push(
    {date: baseSession.session_date, sleep_h: 7, hrv: null, resting_hr: null, stress: null, bb_charged: null, bb_drained: null, steps: null},
    {date: baseSession.session_date, sleep_h: 8, hrv: 40, resting_hr: null, stress: null, bb_charged: null, bb_drained: null, steps: null},
  );
  const multiple = longRunReview({sessions: [baseSession], links: [firstLink, secondLink]}, syntheticArchive, '2026-11-29')[0];
  assert.equal(multiple.state, 'conflict');
  assert.equal(multiple.recoveryContext, 'conflict');
  const unverified = longRunReview({sessions: [baseSession], links: [{...firstLink, verification_state: 'pending'}]}, syntheticArchive, '2026-11-29')[0];
  assert.equal(unverified.state, 'partial');
  assert.equal(unverified.activity, null);
});

test('long-run review does not treat an unlinked same-day Garmin activity as verified absence or completion', () => {
  const planned = {...session(1, '2026-11-22', 'long'), target_distance_m: '12000'};
  const syntheticArchive = archive([
    {...verifiedEmpty(planned.session_date), attempt_state: 'success_with_data', evidence: 'success_with_data', item_count: 1, reconciliation: 'verified', observed_count: 1},
  ]);
  syntheticArchive.activities.push({id: '9010000000000002', date: planned.session_date, type: 'running', name: 'Unlinked synthetic activity', distance_m: 5000, duration_s: 1800, average_hr: null});
  const row = longRunReview({sessions: [planned], links: []}, syntheticArchive, '2026-11-29')[0];
  assert.equal(row.state, 'partial');
  assert.equal(row.stateLabel, 'Attività del giorno non associata a questo lungo');
  assert.equal(row.activity, null);
  assert.equal(row.distanceDifferenceM, null);
});
