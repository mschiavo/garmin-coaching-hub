import test from 'node:test';
import assert from 'node:assert/strict';
import { assessTraining, COACHING_RULESET_VERSION } from '../src/analytics/coaching.ts';
import { shift } from '../src/analytics/dates.ts';

const referenceDate = '2026-11-28';
const cycle = { id: 'cycle-1', start: '2026-11-01', end: '2026-12-31', provenance: 'synthetic fixture' };
const workouts = [
  { id: 'easy-1', date: '2026-11-23', title: 'Easy', kind: 'easy', durationMinutes: 35, intensity: 'easy', status: 'planned' },
  { id: 'quality-1', date: '2026-11-25', title: 'Intervals', kind: 'quality', durationMinutes: 45, intensity: 'hard', status: 'planned' },
  { id: 'future-quality', date: '2026-11-30', title: 'Tempo', kind: 'quality', durationMinutes: 50, intensity: 'hard', status: 'planned' },
];
const activity = (id, date, plannedWorkoutId) => ({ id, date, type: 'running', name: 'Run', distance_m: 7000, duration_s: 2400, average_hr: 140, plannedWorkoutId });
const coveredDays = ['2026-11-23', '2026-11-25'].map(date => ({ date, status: 'available', source: 'synthetic' }));
const base = { goal: null, cycle, workouts, activities: [], daily: [], coverage: coveredDays, referenceDate };

test('Coach evidence records the two actual Efficiency windows and marks a coverage gap partial', () => {
  const first = '2026-09-28';
  const coverage = Array.from({length: 56}, (_, offset) => ({
    date: shift(first, offset), status: 'available', source: 'synthetic',
  })).concat(coveredDays);
  const activities = [0, 7, 27, 28, 35, 55].map(offset => activity(`run-${offset}`, shift(first, offset), null));
  const getEvidence = rows => assessTraining({...base, activities, coverage: rows}).proposals[0].evidence
    .find(item => item.code === 'PERFORMANCE_COHORT');
  const evidence = getEvidence(coverage);
  assert.equal(evidence.status, 'available');
  assert.deepEqual(evidence.period, {start: first, end: '2026-11-22'});
  assert.equal(evidence.sampleCount, 6);
  assert.deepEqual(evidence.sources, ['Attività fornite in input', 'synthetic']);
  assert.equal(getEvidence(coverage.slice(1)).status, 'partial');
  const anomalous = assessTraining({...base, activities, coverage, activityArchiveAnomalies: true});
  assert.equal(anomalous.performance.changePercent, null);
  assert.equal(anomalous.sessions.missedVerified, 2);
});

test('maintains a fully evaluated plan using explicit activity links and complete day coverage', () => {
  const result = assessTraining({ ...base, activities: [activity('a1', '2026-11-23', 'easy-1'), activity('a2', '2026-11-25', 'quality-1')] });
  assert.equal(result.proposals[0].decision, 'maintain');
  assert.deepEqual(result.sessions, { eligible: 2, completed: 2, missedVerified: 0, skippedExplicit: 0, uncertain: 0 });
  assert.equal(result.proposals[0].reason_codes.includes('PLAN_ADHERENCE_OBSERVED'), true);
});

test('an explicit matching activity is evidence of completion even when daily discovery coverage is absent', () => {
  const result = assessTraining({ ...base, coverage: [], activities: [activity('a1', '2026-11-23', 'easy-1'), activity('a2', '2026-11-25', 'quality-1')] });
  assert.equal(result.proposals[0].decision, 'maintain');
  assert.equal(result.sessions.completed, 2);
  assert.equal(result.sessions.uncertain, 0);
});

test('reviews linked Garmin execution descriptively and proposes one reviewed easy conversion only after repeated device labels', () => {
  const pastWorkouts=[
    {...workouts[0],id:'easy-a',date:'2026-11-10',distanceM:7000},
    {...workouts[0],id:'easy-b',date:'2026-11-18',distanceM:7000},
    {...workouts[0],id:'easy-c',date:'2026-11-23',distanceM:7000},
  ];
  const activities=pastWorkouts.map((workout,index)=>({...activity(`label-${index}`,workout.date,workout.id),distance_m:7300,duration_s:2500,training_effect_label:index?'TEMPO':'VO2MAX'}));
  const result=assessTraining({...base,workouts:[...pastWorkouts,workouts[2]],activities,coverage:[]});
  const review=result.executionReviews?.find(item=>item.workoutId==='easy-c');
  assert.equal(review?.garminLabel,'TEMPO');
  assert.equal(review?.distanceDifferenceM,300);
  assert.equal(review?.durationDifferenceS,400);
  assert.match(review?.interpretation??'',/etichetta del dispositivo/);
  assert.equal(result.proposals[0].decision,'modify');
  assert.equal(result.proposals[0].change?.before.id,'future-quality');
  assert.equal(result.proposals[0].change?.after.kind,'easy');
  assert.ok(result.proposals[0].reason_codes.includes('REPEATED_GARMIN_CLASSIFICATION_DIFFERENCE'));
});

test('proposes one conservative future change after repeated verified deviations; never catches sessions up', () => {
  const input = { ...base, referenceDate: '2026-11-28' };
  const first = assessTraining(input);
  const second = assessTraining(structuredClone(input));
  const proposal = first.proposals[0];
  assert.equal(proposal.decision, 'modify');
  assert.equal(proposal.change.before.id, 'future-quality');
  assert.equal(proposal.change.before.intensity, 'hard');
  assert.equal(proposal.change.after.intensity, 'unspecified');
  assert.equal(proposal.change.after.date, proposal.change.before.date);
  assert.deepEqual(first, second, 'same inputs produce byte-equivalent decision data');
  assert.equal(proposal.id, `${COACHING_RULESET_VERSION}:modify:future-quality:2026-11-30`);
  assert.ok(proposal.reason_codes.includes('NO_AUTOMATIC_CATCH_UP'));
  assert.equal(proposal.requiresHumanApproval, true);
});

test('abstains when a planned date has partial coverage rather than calling it missed', () => {
  const result = assessTraining({ ...base, coverage: [coveredDays[0], { ...coveredDays[1], status: 'partial' }] });
  assert.equal(result.proposals[0].decision, 'abstain');
  assert.equal(result.sessions.missedVerified, 1);
  assert.equal(result.sessions.uncertain, 1);
  assert.ok(result.proposals[0].reason_codes.includes('ACTIVITY_COVERAGE_INCOMPLETE'));
});

test('one explicitly skipped session keeps the next workout in place and never creates catch-up volume',()=>{
  const sessions=[{...workouts[0],status:'skipped'},workouts[1],workouts[2]];
  const result=assessTraining({...base,workouts:sessions,coverage:[],activities:[activity('done','2026-11-25','quality-1')]});
  assert.equal(result.sessions.skippedExplicit,1);
  assert.equal(result.proposals[0].decision,'maintain');
  assert.equal(result.proposals[0].change,null);
  assert.ok(result.proposals[0].reason_codes.includes('NO_AUTOMATIC_CATCH_UP'));
});

test('repeated explicit skips produce one approved-only easy-return proposal without moving or duplicating sessions',()=>{
  const sessions=[
    {...workouts[0],id:'skip-a',date:'2026-11-18',status:'skipped'},
    {...workouts[0],id:'skip-b',date:'2026-11-20',status:'skipped'},
    {...workouts[0],id:'skip-c',date:'2026-11-23',status:'skipped'},
    workouts[2],
  ];
  const result=assessTraining({...base,workouts:sessions,coverage:[]});
  assert.equal(result.proposals[0].decision,'modify');
  assert.equal(result.proposals[0].change.before.id,'future-quality');
  assert.equal(result.proposals[0].change.after.kind,'easy');
  assert.equal(result.proposals[0].change.after.date,result.proposals[0].change.before.date);
  assert.ok(result.proposals[0].reason_codes.includes('RETURN_AFTER_VERIFIED_BREAK'));
  assert.ok(result.proposals[0].reason_codes.includes('NO_AUTOMATIC_CATCH_UP'));
  assert.equal(result.sessions.skippedExplicit,3);
});

test('does not infer a plan association from matching dates alone', () => {
  const result = assessTraining({ ...base, activities: [activity('unlinked', '2026-11-23', null)] });
  assert.equal(result.sessions.completed, 0);
  assert.equal(result.proposals[0].decision, 'modify');
  assert.match(result.limitations[1], /plannedWorkoutId/);
});

test('rejects duplicate conflicting plan identifiers and dangling or skipped-session links', () => {
  const duplicate = assessTraining({ ...base, workouts: [workouts[0], { ...workouts[0], title: 'Different' }] });
  assert.equal(duplicate.proposals[0].decision, 'abstain');
  assert.equal(duplicate.status, 'invalid');
  const dangling = assessTraining({ ...base, activities: [activity('dangling', '2026-11-23', 'missing')] });
  assert.equal(dangling.proposals[0].reason_codes[0], 'INPUT_INVALID_OR_CONFLICTING');
  const mismatch = assessTraining({ ...base, activities: [activity('mismatch', '2026-11-24', 'easy-1')] });
  assert.notEqual(mismatch.status, 'invalid', 'a manually confirmed association can cross a civil date boundary');
  const skipped = assessTraining({ ...base, workouts: [{ ...workouts[0], status: 'skipped' }, workouts[1], workouts[2]], activities: [activity('skipped-link', '2026-11-23', 'easy-1')] });
  assert.equal(skipped.status, 'invalid');
});

test('duplicate activities for one planned session remain uncertain; no automatic completion count', () => {
  const result = assessTraining({ ...base, activities: [activity('a1', '2026-11-23', 'easy-1'), activity('a2', '2026-11-23', 'easy-1')] });
  assert.equal(result.sessions.completed, 0);
  assert.equal(result.proposals[0].decision, 'abstain');
  assert.ok(result.sessions.uncertain > 0);
});

test('duplicate identical identifiers and invalid rule bounds fail closed without throwing', () => {
  const duplicate = assessTraining({ ...base, activities: [activity('same-id', '2026-11-23', 'easy-1'), activity('same-id', '2026-11-23', 'easy-1')] });
  assert.equal(duplicate.status, 'invalid');
  const invalidRules = assessTraining({ ...base, rules: { proposalHorizonDays: Number.POSITIVE_INFINITY } });
  assert.equal(invalidRules.proposals[0].decision, 'abstain');
  assert.equal(invalidRules.status, 'invalid');
  const invalidTitle = assessTraining({ ...base, workouts: [{ ...workouts[0], title: null }] });
  assert.equal(invalidTitle.status, 'invalid');
  const invalidDate = assessTraining({ ...base, referenceDate: '2026-02-30' });
  assert.equal(invalidDate.status, 'invalid');
  assert.equal(invalidDate.proposals[0].decision, 'abstain');
});

test('completed-but-unlinked sessions and activities linked to cancelled sessions remain unresolved', () => {
  const manual = assessTraining({ ...base, workouts: [
    { ...workouts[0], status: 'completed' }, workouts[1], workouts[2],
  ], coverage: coveredDays });
  assert.equal(manual.proposals[0].decision, 'abstain');
  assert.equal(manual.sessions.uncertain, 1);
  const cancelled = assessTraining({ ...base, workouts: [
    { ...workouts[0], status: 'cancelled' }, workouts[1], workouts[2],
  ], activities: [activity('cancelled-link', '2026-11-23', 'easy-1')] });
  assert.equal(cancelled.status, 'invalid');
});

test('equivalent coverage rows do not depend on object property order', () => {
  const left = { date: '2026-11-23', status: 'available', source: 'synthetic', reason: 'verified' };
  const right = { reason: 'verified', source: 'synthetic', status: 'available', date: '2026-11-23' };
  const result = assessTraining({ ...base, coverage: [left, right], activities: [activity('a1', '2026-11-23', 'easy-1'), activity('a2', '2026-11-25', 'quality-1')] });
  assert.equal(result.proposals[0].decision, 'maintain');
});

test('coverage evidence explicitly marked invalid yields an invalid abstention state', () => {
  const result = assessTraining({ ...base, coverage: [{ date: '2026-11-23', status: 'invalid', source: 'synthetic invalidation' }] });
  assert.equal(result.status, 'invalid');
  assert.equal(result.proposals[0].decision, 'abstain');
});

test('civil-day windows stay stable through DST and candidates outside configured horizon are not changed', () => {
  const input = { ...base, referenceDate: '2026-03-29', cycle: { ...cycle, start: '2026-03-01', end: '2026-04-30' },
    workouts: [{ ...workouts[0], date: '2026-03-25' }, { ...workouts[1], date: '2026-03-27' }, { ...workouts[2], date: '2026-04-06' }],
    coverage: [{ date: '2026-03-25', status: 'available', source: 'synthetic' }, { date: '2026-03-27', status: 'available', source: 'synthetic' }] };
  assert.equal(assessTraining(input).proposals[0].decision, 'abstain');
  assert.equal(assessTraining({ ...input, referenceDate: '2026-03-28' }).referenceDate, '2026-03-28');
});

test('invalid or contradictory coverage fails closed and recovery stays contextual, not prescriptive', () => {
  const result = assessTraining({ ...base, coverage: [coveredDays[0], coveredDays[1], { ...coveredDays[1], status: 'unknown' }] });
  assert.equal(result.status, 'invalid');
  assert.equal(result.proposals[0].decision, 'abstain');
  assert.equal(result.proposals[0].change, null);
  assert.ok(result.limitations.some(line => /non determinano da sole/.test(line)));
});

test('future target proposals exclude cancelled, past, and easy sessions', () => {
  const input = { ...base, workouts: [
    ...workouts.slice(0, 2),
    { ...workouts[2], date: '2026-11-28', status: 'cancelled' },
    { ...workouts[2], id: 'past-quality', date: '2026-11-20' },
  ] };
  const result = assessTraining(input);
  assert.equal(result.proposals[0].decision, 'abstain');
  assert.equal(result.proposals[0].change, null);
});

test('a user-supplied race within the proposal horizon blocks unmodeled taper changes', () => {
  const result = assessTraining({ ...base, goal: { id: 'race-1', kind: 'race', target: 6000, targetDate: '2026-11-30', unit: 's', provenance: 'synthetic goal' } });
  assert.equal(result.proposals[0].decision, 'abstain');
  assert.equal(result.proposals[0].change, null);
  assert.ok(result.proposals[0].reason_codes.includes('EVENT_CONTEXT_UNMODELED'));
});

test('persistent multi-metric Recovery deviation proposes one easy conversion only with complete personal baseline',()=>{
  const sources=['hrv','sleep','body_battery','stress','daily_summary'];
  const daily=[];const recoveryCoverage=[];
  for(let offset=-33;offset<=-1;offset++){
    const date=shift(referenceDate,offset);const index=offset+33;const recentIndex=offset+5;
    const row={date,hrv:50+(index%6),sleep_h:7+(index%5)*0.2,bb_charged:70+(index%6)*3,resting_hr:52+(index%5),stress:20+(index%6)*2};
    if(recentIndex>=0&&recentIndex<5&&recentIndex%2===0){row.hrv=30;row.sleep_h=4;row.bb_charged=20;}
    daily.push(row);
    for(const source of sources)recoveryCoverage.push({date,source,status:'available'});
  }
  const result=assessTraining({...base,daily,recoveryCoverage});
  const proposal=result.proposals[0];
  assert.equal(proposal.decision,'modify');
  assert.match(proposal.id,/^gch-coach-recovery\/0\.1\.0:modify:/);
  assert.equal(proposal.change.before.id,'future-quality');
  assert.equal(proposal.change.after.kind,'easy');
  assert.ok(proposal.reason_codes.includes('PERSISTENT_MULTI_METRIC_RECOVERY_DEVIATION'));
  assert.match(proposal.explanation,/non una valutazione clinica/);
  const incomplete=recoveryCoverage.filter(row=>!(row.source==='hrv'&&row.date>=shift(referenceDate,-33)&&row.date<=shift(referenceDate,-19)));
  const refused=assessTraining({...base,coverage:[],daily,recoveryCoverage:incomplete});
  assert.ok(!refused.proposals[0].reason_codes.includes('PERSISTENT_MULTI_METRIC_RECOVERY_DEVIATION'));
});

test('unusual volume and discordant recovery readings remain contextual, never a hidden physiological rule', () => {
  const huge = { id: 'unplanned-large', date: '2026-11-27', type: 'running', name: 'Synthetic', distance_m: 80000, duration_s: 28000, average_hr: 145, plannedWorkoutId: null };
  const result = assessTraining({ ...base, activities: [activity('a1', '2026-11-23', 'easy-1'), activity('a2', '2026-11-25', 'quality-1'), huge],
    daily: [
      { date: '2026-11-27', hrv: 20, sleep_h: 4, resting_hr: 90, stress: 90, bb_charged: null, bb_drained: null, steps: null },
      { date: '2026-11-28', hrv: 90, sleep_h: 10, resting_hr: 40, stress: 5, bb_charged: null, bb_drained: null, steps: null },
    ] });
  assert.equal(result.proposals[0].decision, 'maintain');
  assert.equal(result.proposals[0].change, null);
  assert.equal(result.recovery.find(signal => signal.metric === 'hrv')?.baseline, null);
  assert.equal(result.recovery.find(signal => signal.metric === 'hrv')?.baselineSampleCount, 0);
});

test('missing performance baseline stays unknown or partial instead of producing a score', () => {
  const result = assessTraining({ ...base, activities: [activity('a1', '2026-11-23', 'easy-1')] });
  assert.equal(result.performance.changePercent, null);
  assert.ok(['unknown', 'partial'].includes(result.performance.status));
});
