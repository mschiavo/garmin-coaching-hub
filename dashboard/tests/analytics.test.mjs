import test from 'node:test';
import assert from 'node:assert/strict';
import { validDate, shift, weeks, horizon, lastCompleteWeek } from '../src/analytics/dates.ts';
import { efficiency, weeklyEfficiency, efficiencyChange, homogeneousEfficiency, cohortKey } from '../src/analytics/efficiency.ts';
import { bestActivities, projectRace } from '../src/analytics/performance.ts';
import { metrics, recovery, recoveryTrend } from '../src/analytics/recovery.ts';
import { advancedLoad, loadDistribution, runDistanceSummary } from '../src/analytics/load.ts';
import { weeklyReport, reportMarkdown } from '../src/analytics/weeklyReport.ts';
import { coachWeeklyVolume } from '../src/analytics/coachWeekly.ts';
import { recoveryDayEvidence, recoveryWeekEvidence } from '../src/analytics/recoveryCoverage.ts';

const activity = (date, overrides = {}) => ({ id: 1, date, type: 'running', name: 'Sintetica', distance_m: 10000, duration_s: 3600, average_hr: 150, ...overrides });
const day = (date, overrides = {}) => ({ date, hrv: 50, resting_hr: 56, sleep_h: 7, stress: 0, bb_charged: 0, bb_drained: 0, steps: null, ...overrides });

test('Coach Efficiency requires both complete ISO windows and three samples of the same cohort on each side', () => {
  const previous = ['2025-12-29', '2026-01-03', '2026-01-25'].map(date => activity(date));
  const recent = ['2026-01-26', '2026-02-01', '2026-02-22'].map(date => activity(date, {duration_s: 3000}));
  const excluded = [activity('2025-12-28'), activity('2026-02-23'), activity('2026-02-01', {average_hr: 149})];
  const compare = (rows, covered) => homogeneousEfficiency(efficiency(rows), lastCompleteWeek('2026-02-23', '2026-02-23'), covered);
  const complete = compare([...previous, ...recent, ...excluded], () => true);
  assert.deepEqual(complete.previousPeriod, {start: '2025-12-29', end: '2026-01-25'});
  assert.deepEqual(complete.recentPeriod, {start: '2026-01-26', end: '2026-02-22'});
  assert.deepEqual([complete.previous, complete.recent], [3, 3]);
  assert.ok(Math.abs(complete.change - 20) < 1e-10);
  for (const missing of ['2025-12-29', '2026-02-22']) {
    const partial = compare([...previous, ...recent], ({start, end}) => missing < start || missing > end);
    assert.equal(partial.complete, false);
    assert.equal(partial.change, null);
  }
  assert.equal(compare([...previous, ...recent.slice(1), ...excluded], () => true).change, null);
});

test('calendar validates dates, crosses year boundaries and orders the observed horizon', () => {
  assert.equal(validDate('2026-02-30'), false);
  assert.equal(validDate('2100-02-29'), false);
  assert.equal(validDate('2024-02-29'), true);
  assert.equal(shift('2026-12-31', 1), '2027-01-01');
  assert.deepEqual(weeks({ start: '2026-12-31', end: '2027-01-04' }), ['2026-12-28', '2027-01-04']);
  assert.deepEqual(weeks({ start: '2027-01-02', end: '2027-01-01' }), []);
  assert.equal(horizon([], [], '2027-01-02'), null);
  assert.deepEqual(horizon([activity('2027-02-01'), activity('2027-01-01')], [day('2026-12-02')], '2027-01-02'),
    { start: '2026-12-02', end: '2027-01-01' });
  assert.equal(lastCompleteWeek('2026-02-08', '2026-02-08'), '2026-01-26');
  assert.equal(lastCompleteWeek('2026-02-08', '2026-02-09'), '2026-02-02');
});

test('efficiency validates inputs, separates cohorts and preserves gaps', () => {
  const reference = activity('2026-01-05');
  const runs = efficiency([
    reference, activity('2026-01-08', { duration_s: 3000 }), activity('2026-01-19'),
    activity('2026-01-05', { type: 'trail_running' }), activity('2026-01-05', { distance_m: 9999 }),
    activity('2026-01-05', { average_hr: 149.9 }), activity('2026-01-05', { average_hr: null }),
    activity('2026-01-05', { type: 'walking' }), activity('2026-01-05', { duration_s: Infinity }),
  ]);
  assert.equal(runs.length, 6);
  assert.equal(runs[0].index, 10 / 150);
  const key = cohortKey(runs[0].cohort);
  const same = runs.filter(run => cohortKey(run.cohort) === key);
  const weekly = weeklyEfficiency(same, { start: reference.date, end: '2026-01-19' });
  assert.deepEqual(weekly.map(row => row.count), [2, 0, 1]);
  assert.deepEqual(weekly.map(row => row.pace), [330, null, 360]);
});

test('efficiency comparison uses two disjoint four-week samples with a minimum of three each', () => {
  const runs = efficiency([
    ...[0, 1, 2].map(i => activity(shift('2026-01-05', i))),
    ...[0, 1, 2].map(i => activity(shift('2026-02-02', i), { duration_s: 3000 })),
    activity('2026-03-02', { duration_s: 1000 }),
  ]);
  const result = efficiencyChange(runs, '2026-02-23');
  assert.equal(result.previous, 3);
  assert.equal(result.recent, 3);
  assert.ok(Math.abs(result.change - 20) < 1e-9);
  assert.equal(efficiencyChange(runs.slice(1), '2026-02-23').change, null);
});

test('Riegel uses the selected full activity and rejects invalid distances and extrapolation', () => {
  const row = activity('2026-01-05');
  assert.equal(projectRace(undefined, 5), null);
  assert.equal(projectRace(row, 10), 3600);
  assert.ok(Math.abs(projectRace(row, 5) - 1727) < 1);
  assert.equal(projectRace(row, 25.001), null);
  assert.equal(projectRace(row, 3.999), null);
  assert.equal(projectRace(row, -1), null);
  assert.equal(projectRace({ ...row, duration_s: 0 }, 10), null);
  assert.equal(projectRace({ ...row, date: '2026-02-30' }, 10), null);
  assert.equal(bestActivities([row, activity('2026-01-06', { distance_m: 20000 })]).longest.value, 20000);
});

test('recovery uses 14 previous days, retains eligible zero and resolves duplicate rows by metric', () => {
  const previous = Array.from({ length: 14 }, (_, i) => day(shift('2026-01-01', i), { hrv: 40 + i }));
  const latest = day('2026-01-15', { hrv: 60 });
  const period = { start: '2026-01-01', end: '2026-01-20' };
  const result = recovery([...previous, latest, day(latest.date, { hrv: 62 }), day(latest.date, { hrv: null }), day('2026-01-21')], period);
  assert.equal(result[0].latest.date, latest.date);
  assert.equal(result[0].baseline, 46.5);
  assert.equal(result[0].delta, 15.5);
  assert.equal(result[0].baselineCount, 14);
  assert.equal(result[3].latest.value, 0);
  assert.equal(result[3].delta, 0);
  assert.equal(result[3].percent, null);
  const fromZero = recovery([...previous, day(latest.date, { stress: 10 })], period)[3];
  assert.equal(fromZero.delta, 10);
  assert.equal(fromZero.percent, null);
  assert.equal(recovery([...previous.slice(1), latest], period)[0].baseline, null);
  const trend = recoveryTrend(previous.slice(0, 4), metrics[0], { start: '2026-01-03', end: '2026-01-08' });
  assert.deepEqual(trend.map(row => row.count), [3, 4, 4, 4, 4, 3]);
  assert.deepEqual(trend.map(row => row.value), [null, 41.5, 41.5, 41.5, 41.5, null]);
});

test('advanced load handles inclusive windows, history outside the selected period and zero reference', () => {
  const end = '2026-02-08';
  const period = { start: '2026-02-04', end };
  const observed = { start: '2026-01-01', end };
  const rows = ['2026-01-04', '2026-01-05', '2026-02-01', '2026-02-02', '2026-02-08', '2026-02-09'].map(date => activity(date));
  const covered = ({start, end}) => start >= observed.start && end <= observed.end;
  const result = advancedLoad(rows, period, covered);
  assert.equal(result.last7.start, '2026-02-02');
  assert.equal(result.last28.start, '2026-01-12');
  assert.deepEqual(result.preceding, { start: '2026-01-05', end: '2026-02-01' });
  assert.equal(result.selected.km, 10);
  assert.equal(result.totals7.hours, 2);
  assert.equal(result.totals28.active, 3);
  assert.equal(result.baseline, 5);
  assert.equal(result.ratio, 4);
  assert.equal(advancedLoad([], period, covered).ratio, null);
  assert.equal(advancedLoad(rows, period, ({ start }) => start >= '2026-01-06').baseline, null);
  assert.equal(loadDistribution(rows, period).distances[3].count, 1);
});

test('run distance summary distinguishes verified zero, unknown coverage and incomplete measurements', () => {
  const known = activity('2026-02-01', { distance_m: 8000 });
  const missing = activity('2026-02-02', { id: 2, distance_m: null });
  assert.deepEqual(runDistanceSummary([], true), { km: 0, known: 0, total: 0, complete: true });
  assert.deepEqual(runDistanceSummary([], false), { km: null, known: 0, total: 0, complete: false });
  assert.deepEqual(runDistanceSummary([missing], true), { km: null, known: 0, total: 1, complete: false });
  assert.deepEqual(runDistanceSummary([known, missing], true), { km: 8, known: 1, total: 2, complete: false });
  assert.deepEqual(runDistanceSummary([known], false), { km: 8, known: 1, total: 1, complete: false });
  assert.deepEqual(runDistanceSummary([known], true), { km: 8, known: 1, total: 1, complete: true });
});

test('weekly report is reproducible and exposes partial and empty weeks', () => {
  const week = '2026-02-02';
  const observed = { start: '2026-01-05', end: '2026-02-08' };
  const rows = [activity(week), activity('2026-01-26', { distance_m: 5000 })];
  const daily = [day(week)];
  const runs = efficiency(rows);
  const report = weeklyReport(rows, daily, runs, week, observed, observed, '2026-02-09', cohortKey(runs[0].cohort), ({start,end}) => start >= observed.start && end <= observed.end);
  assert.equal(report.partial, false);
  assert.equal(report.prior.km, 5);
  assert.equal(report.fourKm, 1.25);
  const markdown = reportMarkdown(report, 'Coorte sintetica');
  assert.equal(markdown, reportMarkdown(report, 'Coorte sintetica'));
  assert.match(markdown, /10 km/);
  assert.match(markdown, /50 ms/);
  assert.match(markdown, /Coorte sintetica/);
  const empty = weeklyReport([], [], [], week, { ...observed, end: week }, observed, week, '');
  assert.equal(empty.partial, true);
  assert.match(reportMarkdown(empty, 'Indisponibile'), /Nessuna corsa registrata/);
  assert.doesNotMatch(reportMarkdown(empty, 'Indisponibile'), /NaN|Infinity/);
});

test('Coach weekly volume clips to cycle/archive, marks missing coverage or measurements, and keeps verified zero distinct', () => {
  const requested = {start: '2026-01-05', end: '2026-01-25'};
  const archive = {
    activities: [
      activity('2026-01-06', {distance_m: 8000, duration_s: 3600}),
      activity('2026-01-13', {distance_m: 10000, duration_s: null}),
      activity('2026-01-14', {distance_m: null, duration_s: null}),
    ], daily: [], updated_at: null,
    metadata: {api_version: 2, schema_version: 34, reliability_version: 1, revision: '1',
      activities: {min: '2026-01-06', max: '2026-01-14', count: 3}, daily: {min: null, max: null, count: 0},
      coverage: {min: requested.start, max: requested.end, count: 0}, coverage_status: 'unknown', anomalies: {activities: 0, daily: 0}, updated_at: null},
    coverage: [], requested, acquired: requested,
  };
  const cycle = {id: 'cycle', name: 'synthetic', start_date: requested.start, end_date: requested.end, timezone: 'UTC', status: 'active', revision: '1'};
  const longRows = [{state: 'linked', session: {session_date: '2026-01-06'}, activity: {distance_m: 8000}}];
  const full = coachWeeklyVolume(archive, cycle, '2026-01-26', longRows, () => true);
  assert.equal(full.length, 3);
  assert.deepEqual([full[0].km, full[0].hours, full[0].runs, full[0].verifiedLongRuns, full[0].verifiedLongKm], [8, 1, 1, 1, 8]);
  assert.equal(full[1].km, 10, 'available distances remain visible as an observed partial sum');
  assert.equal(full[1].distanceComplete, false);
  assert.equal(full[1].durationComplete, false);
  assert.deepEqual([full[2].km, full[2].hours, full[2].runs], [0, 0, 0]);
  assert.equal(full[2].distanceComplete, true, 'verified empty week is zero, unlike missing data');
  const clipped = coachWeeklyVolume(archive, cycle, '2026-01-20', [], () => true);
  assert.equal(clipped.at(-1).observed.end, '2026-01-19');
  assert.equal(clipped.at(-1).covered, false, 'current ISO week is partial even with a fully covered observed prefix');
});

test('weekly Recovery coverage separates confirmed empty, partial, failed, unknown, and historical values', () => {
  const period = {start: '2026-01-05', end: '2026-01-11'};
  const archive = {
    requested: period, acquired: period,
    daily: [day('2026-01-05', {sleep_h: 7, hrv: null, bb_charged: 35, bb_drained: 42}), day('2026-01-06', {sleep_h: null, hrv: 50})],
    coverage: [
      {date: '2026-01-05', source: 'sleep', attempt_state: 'success_with_data', evidence: 'success_with_data', succeeded_at: '2026-01-06T00:00:00Z'},
      {date: '2026-01-06', source: 'sleep', attempt_state: 'success_empty', evidence: 'success_empty', succeeded_at: '2026-01-07T00:00:00Z'},
      {date: '2026-01-07', source: 'sleep', attempt_state: 'partial', evidence: null, succeeded_at: null},
      {date: '2026-01-08', source: 'sleep', attempt_state: 'failed', evidence: null, succeeded_at: null},
      {date: '2026-01-05', source: 'hrv', attempt_state: 'success_with_data', evidence: 'success_with_data', succeeded_at: '2026-01-06T00:00:00Z'},
      {date: '2026-01-05', source: 'body_battery', attempt_state: 'success_with_data', evidence: 'success_with_data', succeeded_at: '2026-01-06T00:00:00Z'},
    ],
  };
  const evidence = recoveryWeekEvidence(archive, period, '2026-01-12');
  const sleep = evidence.find(item => item.source === 'sleep');
  assert.deepEqual([sleep.counts.available, sleep.counts.confirmed_empty, sleep.counts.partial, sleep.counts.failed, sleep.counts.unknown], [1, 1, 1, 1, 3]);
  assert.equal(evidence.find(item => item.source === 'hrv').counts.available, 0, 'a value without a same-day successful HRV acquisition is not called current');
  assert.equal(evidence.find(item => item.source === 'body_battery').counts.available, 1, 'charge and drain are distinct Body Battery measures, not duplicate conflicts');
  assert.equal(evidence.find(item => item.source === 'daily_summary').counts.historical, 2);
});

test('daily Recovery keeps stale values visible while marking failed or unknown source verification', () => {
  const date = '2026-01-05';
  const archive = {daily: [day(date, {sleep_h: 7, hrv: 48, bb_charged: 32, bb_drained: 41, stress: 0})], coverage: [
    {date, source: 'sleep', attempt_state: 'failed', evidence: null, succeeded_at: null},
    {date, source: 'body_battery', attempt_state: 'success_with_data', evidence: 'success_with_data', succeeded_at: `${date}T22:00:00Z`},
    {date, source: 'stress', attempt_state: 'success_with_data', evidence: 'success_with_data', succeeded_at: `${date}T22:00:00Z`},
  ]};
  const evidence = recoveryDayEvidence(archive, date, '2026-01-12');
  assert.deepEqual(evidence.find(item => item.source === 'sleep'), {source: 'sleep', state: 'failed', values: {sleep_h: 7}});
  assert.deepEqual(evidence.find(item => item.source === 'hrv'), {source: 'hrv', state: 'historical', values: {hrv: 48}});
  assert.deepEqual(evidence.find(item => item.source === 'body_battery'), {source: 'body_battery', state: 'available', values: {bb_charged: 32, bb_drained: 41}});
  assert.deepEqual(evidence.find(item => item.source === 'stress'), {source: 'stress', state: 'available', values: {stress: 0}});
});
