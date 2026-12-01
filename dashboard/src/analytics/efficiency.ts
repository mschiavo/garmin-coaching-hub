import { inside, isRun, median, monday, positive, shift, validDate, weeks, type ActivityRow, type Period } from './dates.ts';
import type { Covered } from './coverage.ts';

export const distanceLabels = ['<3 km', '3–<5 km', '5–<10 km', '10–<15 km', '15–<22 km', '≥22 km'];
export const distanceBand = (km: number) => [3, 5, 10, 15, 22, Infinity].findIndex(limit => km < limit);
export type Cohort = { type: string; distance: number; heart: number };

export function runPace(row: ActivityRow): number | null {
  if (!positive(row.distance_m) || !positive(row.duration_s)) return null;
  const pace = (row.duration_s / row.distance_m) * 1000;
  return positive(pace) ? pace : null;
}

export function efficiency<T extends ActivityRow>(rows: T[]) {
  return rows.flatMap(row => {
    const pace = runPace(row);
    if (!isRun(row) || !validDate(row.date) || !positive(pace) || !positive(row.average_hr) || !positive(row.distance_m) ||
        row.average_hr < 20 || row.average_hr > 250 || pace < 100 || pace > 3600) return [];
    const speed = 3600 / pace;
    const index = speed / row.average_hr;
    if (!positive(speed) || !positive(index)) return [];
    return [{ row, pace, speed, index, hr: row.average_hr, cohort: {
      type: row.type, distance: distanceBand(row.distance_m / 1000), heart: Math.floor(row.average_hr / 10) * 10,
    } }];
  });
}

export type EfficientRun = ReturnType<typeof efficiency>[number];
export const cohortKey = (cohort: Cohort) => [cohort.type, cohort.distance, cohort.heart].join('/');

export function weeklyEfficiency(runs: EfficientRun[], period: Period) {
  const grouped = new Map<string, EfficientRun[]>();
  for (const run of runs) {
    if (!inside(run.row.date, period)) continue;
    const week = monday(run.row.date);
    const sample = grouped.get(week);
    if (sample) sample.push(run);
    else grouped.set(week, [run]);
  }
  return weeks(period).map(week => {
    const sample = grouped.get(week) ?? [];
    return {
      date: week, count: sample.length, index: median(sample.map(run => run.index)),
      pace: median(sample.map(run => run.pace)), hr: median(sample.map(run => run.hr)),
    };
  });
}

function comparisonWindows(lastWeek: string) {
  const window = (offset: number): Period => ({
    start: shift(lastWeek, offset - 21), end: shift(lastWeek, offset + 6),
  });
  return { recentPeriod: window(0), previousPeriod: window(-28) };
}

export function efficiencyChange(runs: EfficientRun[], lastWeek: string) {
  const { recentPeriod, previousPeriod } = comparisonWindows(lastWeek);
  const recent = runs.filter(run => inside(run.row.date, recentPeriod));
  const previous = runs.filter(run => inside(run.row.date, previousPeriod));
  const baseline = median(previous.map(run => run.index));
  const current = median(recent.map(run => run.index));
  const change = recent.length >= 3 && previous.length >= 3 && positive(baseline) && positive(current)
    ? 100 * (current / baseline - 1) : null;
  return { recent: recent.length, previous: previous.length, change: Number.isFinite(change) ? change : null };
}

export function homogeneousEfficiency<T extends EfficientRun>(runs: T[], lastWeek: string, covered: Covered) {
  const windows = comparisonWindows(lastWeek);
  const period = {start: windows.previousPeriod.start, end: windows.recentPeriod.end};
  const complete = covered(windows.previousPeriod) && covered(windows.recentPeriod);
  const groups = new Map<string, T[]>();
  for (const run of runs) {
    if (run.cohort.distance === 0 || !inside(run.row.date, period)) continue;
    const key = cohortKey(run.cohort);
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  const ranked = [...groups].map(([key, group]) => ({key, runs: group, ...efficiencyChange(group, lastWeek)}))
    .sort((a, b) => Number(b.change !== null) - Number(a.change !== null) ||
      Math.min(b.recent, b.previous) - Math.min(a.recent, a.previous) ||
      b.recent + b.previous - a.recent - a.previous || a.key.localeCompare(b.key));
  const result = ranked[0] ?? {key: '', runs: [], recent: 0, previous: 0, change: null};
  return {...result, ...windows, period, complete, change: complete ? result.change : null};
}
