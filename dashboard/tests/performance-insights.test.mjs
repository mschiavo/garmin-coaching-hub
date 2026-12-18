import test from 'node:test';
import assert from 'node:assert/strict';
import { compareHeartRateAtSimilarPace, comparePaceAtSimilarHeartRate, conditionalRacePredictions, formSignal, raceTestCandidates, verifiedRecovery, volumeWindows, weeklyVolume } from '../src/analytics/performanceInsights.ts';

const today = '2026-12-13';
const period = { start: '2026-06-01', end: today };
const covered = () => true;
const monday = date => {
  const value = new Date(date + 'T12:00:00Z');
  value.setUTCDate(value.getUTCDate() - ((value.getUTCDay() + 6) % 7));
  return value.toISOString().slice(0, 10);
};
const shift = (date, days) => {
  const value = new Date(date + 'T12:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};
function syntheticRuns() {
  const rows = [];
  for (let week = '2026-06-01', index = 0; week <= '2026-11-30'; week = shift(week, 7), index++) {
    for (let day = 1; day <= 3; day++) {
      const date = shift(week, day);
      rows.push({ id: String(index * 3 + day), date, name: 'Allenamento sintetico', type: 'running',
        distance_m: 8000, duration_s: (330 - Math.min(index, 40)) * 8, average_hr: 145 });
    }
  }
  return rows;
}

test('volume insights count complete weeks and retain unknown coverage as null', () => {
  const runs = syntheticRuns();
  const windows = volumeWindows(runs, period, today, covered);
  assert.deepEqual(windows.map(item => item.weeks), [4, 8, 12]);
  assert.ok(windows.every(item => item.km !== null && item.runs !== null));
  assert.equal(windows[0].runs, 12);
  assert.equal(windows[0].km, 96);
  assert.equal(windows[0].changeKm, 0);

  const noCoverage = volumeWindows(runs, period, today, () => false);
  assert.ok(noCoverage.every(item => item.km === null && item.runs === null));
  const partialWindow = volumeWindows(runs, { start: '2026-11-15', end: today }, today, covered);
  assert.equal(partialWindow[0].complete, true);
  assert.equal(partialWindow[1].km, null);
  assert.equal(partialWindow[2].km, null);
});

test('distance missing or unverified week is unknown, while verified empty week is zero', () => {
  const runs = syntheticRuns();
  const thisWeek = '2026-11-30';
  const missingDistance = runs.map(row => row.date === '2026-12-01' ? { ...row, distance_m: null } : row);
  const volumes = weeklyVolume(missingDistance, period, today, covered);
  assert.equal(volumes.find(week => week.week === thisWeek)?.km, null);
  const noRuns = runs.filter(row => row.date < thisWeek || row.date > shift(thisWeek, 6));
  const emptyCovered = weeklyVolume(noRuns, period, today, covered).find(week => week.week === thisWeek);
  assert.equal(emptyCovered?.km, 0);
  const emptyUnknown = weeklyVolume(noRuns, period, today, () => false).find(week => week.week === thisWeek);
  assert.equal(emptyUnknown?.km, null);
});

test('efficiency comparisons require complete coverage and comparable samples', () => {
  const runs = syntheticRuns();
  const pace = comparePaceAtSimilarHeartRate(runs, '2026-11-30', covered);
  assert.equal(pace.available, true);
  assert.equal(pace.previousCount, 12);
  assert.equal(pace.recentCount, 12);
  assert.equal(pace.direction, 'favorable');
  const heart = compareHeartRateAtSimilarPace(runs, '2026-11-30', covered);
  assert.equal(heart.available, true);
  assert.equal(heart.previousCount, 12);
  assert.equal(heart.recentCount, 12);
  assert.equal(comparePaceAtSimilarHeartRate(runs, '2026-11-30', () => false).available, false);
  assert.equal(compareHeartRateAtSimilarPace(runs.slice(0, 3), '2026-11-30', covered).available, false);
  const unavailable = comparePaceAtSimilarHeartRate(runs, '2026-11-30', () => false);
  assert.equal(formSignal(unavailable, heart).state, 'Trend stabile');
  assert.equal(formSignal(unavailable, unavailable).state, 'Dati insufficienti');
});

test('recovery requires source coverage and enough verified personal baseline samples', () => {
  const days = Array.from({ length: 42 }, (_, index) => ({ date: shift('2026-10-25', index), sleep_h: 7,
    hrv: 50 + index % 4, resting_hr: 55, stress: 20, bb_charged: 60, bb_drained: 40, steps: 8000 }));
  const noCoverage = { activities: [], daily: days, updated_at: null, metadata: { reliability_version: 1 },
    coverage: [], requested: period, acquired: period };
  assert.equal(verifiedRecovery(days, noCoverage, period, today).find(item => item.key === 'hrv')?.latest, undefined);
  const coverage = days.map(row => ({ date: row.date, source: 'hrv', attempt_state: 'success_with_data', evidence: 'success_with_data',
    attempted_at: row.date + 'T05:00:00Z', succeeded_at: row.date + 'T05:01:00Z', item_count: 1, quality: null, error_code: null }));
  const archive = { ...noCoverage, coverage };
  const result = verifiedRecovery(days, archive, period, today).find(item => item.key === 'hrv');
  assert.ok(result?.latest);
  assert.equal(result?.baselineCount, 28);
});

test('race/test candidates include named efforts and standard road distances for review, never as automatic confirmation', () => {
  const runs = [
    { id: '1', date: '2026-12-01', name: 'Corsa facile', type: 'running', distance_m: 5000, duration_s: 1800, average_hr: 140 },
    { id: '2', date: '2026-12-02', name: 'Test 5 km', type: 'running', distance_m: 5000, duration_s: 1500, average_hr: 170 },
    { id: '3', date: '2026-12-02', name: 'Gara senza distanza', type: 'running', distance_m: null, duration_s: 1500, average_hr: 170 },
    { id: '4', date: '2026-12-03', name: 'Corsa senza etichetta', type: 'running', distance_m: 9999, duration_s: 3300, average_hr: 165 },
    { id: '5', date: '2026-12-03', name: 'Trail 10 km', type: 'trail_running', distance_m: 10000, duration_s: 4000, average_hr: 160 },
    { id: '6', date: '2026-12-04', name: 'Test 5 km fuori copertura', type: 'running', distance_m: 5000, duration_s: 1500, average_hr: 170 },
  ];
  const candidates = raceTestCandidates(runs, { start: '2026-09-01', end: today }, ({ start }) => start !== '2026-12-04');
  assert.deepEqual(candidates.map(row => row.id), ['1', '2', '4']);
  assert.deepEqual(candidates.map(row => row.candidateReason), ['distance', 'name', 'distance']);
  assert.equal(conditionalRacePredictions(undefined).length, 0);
  assert.equal(conditionalRacePredictions(candidates[0]).length, 3); // candidate status alone does not confirm it in the UI
  const forecasts = conditionalRacePredictions(candidates[0]);
  assert.equal(forecasts[0].seconds, 1800);
  assert.equal(forecasts[2].seconds, null);
  assert.equal(raceTestCandidates(runs, { start: '2026-09-01', end: today }, () => false).length, 0);
});
