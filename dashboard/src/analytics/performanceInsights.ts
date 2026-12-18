import { inside, isRun, median, monday, positive, shift, validDate, type ActivityRow, type DailyRow, type Period } from './dates.ts';
import { efficiency, homogeneousEfficiency, type EfficientRun } from './efficiency.ts';
import { recovery } from './recovery.ts';
import { recoveryDayEvidence } from './recoveryCoverage.ts';
import type { Archive } from '../dataApi.ts';
import type { Covered } from './coverage.ts';
import { projectRace, raceDistances } from './performance.ts';

const endOfWeek = (mondayDate: string) => shift(mondayDate, 6);

export type CompleteWeek = { week: string; km: number | null; runs: number; longestKm: number | null; complete: boolean };
export type VolumeWindow = { weeks: number; start: string; end: string; km: number | null; meanKm: number | null; runs: number | null; longestKm: number | null; previousKm: number | null; changeKm: number | null; complete: boolean };

/** Weekly distance is an observed-volume description. Unknown coverage never becomes zero. */
export function weeklyVolume(rows: ActivityRow[], period: Period, today: string, covered: Covered): CompleteWeek[] {
  if (!validDate(period.start) || !validDate(period.end) || !validDate(today) || period.start > period.end) return [];
  const last = monday(period.end);
  const latest = last === monday(today) ? shift(last, -7) : last;
  const first = monday(shift(latest, -161)) < monday(period.start) ? monday(shift(latest, -161)) : monday(period.start);
  const result: CompleteWeek[] = [];
  for (let week = first; week <= latest; week = shift(week, 7)) {
    const start = week, end = endOfWeek(week);
    const fullInPeriod = end < today;
    const weekRuns = rows.filter(row => row.date >= start && row.date <= end && isRun(row));
    const validDistances = weekRuns.map(row => row.distance_m).filter((distance): distance is number => positive(distance));
    const complete = fullInPeriod && covered({ start, end }) && validDistances.length === weekRuns.length;
    result.push({ week, km: complete ? validDistances.reduce((sum, distance) => sum + distance, 0) / 1000 : null,
      runs: weekRuns.length, longestKm: complete && validDistances.length ? Math.max(...validDistances) / 1000 : null, complete });
  }
  return result;
}

function summarizeWeeks(weeks: CompleteWeek[], count: number, previous: boolean): VolumeWindow {
  const selected = (previous ? weeks.slice(-count * 2, -count) : weeks.slice(-count));
  const hasExactCount = selected.length === count;
  const complete = hasExactCount && selected.every(week => week.complete && week.km !== null);
  const km = complete ? selected.reduce((sum, week) => sum + (week.km ?? 0), 0) : null;
  const start = selected[0]?.week ?? '';
  const end = selected.at(-1) ? endOfWeek(selected.at(-1)!.week) : '';
  return { weeks: count, start, end, km, meanKm: km === null ? null : km / count,
    runs: complete ? selected.reduce((sum, week) => sum + week.runs, 0) : null,
    longestKm: complete && selected.some(week => week.longestKm !== null)
      ? Math.max(...selected.flatMap(week => week.longestKm === null ? [] : [week.longestKm])) : null,
    previousKm: null, changeKm: null, complete };
}

export function volumeWindows(rows: ActivityRow[], period: Period, today: string, covered: Covered): VolumeWindow[] {
  const weeks = weeklyVolume(rows, period, today, covered);
  return [4, 8, 12].map(count => {
    let current = summarizeWeeks(weeks, count, false);
    const previous = summarizeWeeks(weeks, count, true);
    const leadingOverlapDays = current.start ? (Date.parse(period.start + 'T00:00:00Z') - Date.parse(current.start + 'T00:00:00Z')) / 86400000 : Infinity;
    if (!current.start || leadingOverlapDays > 6 || current.end > period.end) {
      current = { ...current, km: null, meanKm: null, runs: null, longestKm: null, complete: false };
    }
    const previousKm = previous.complete ? previous.km : null;
    return { ...current, previousKm,
      changeKm: current.km !== null && previousKm !== null ? current.km - previousKm : null };
  });
}

export type EfficiencyComparison = {
  available: boolean; reason: string; direction: 'favorable' | 'stable' | 'less_favorable' | 'unknown';
  recentCount: number; previousCount: number; recentPace: number | null; previousPace: number | null;
  recentHr: number | null; previousHr: number | null; changePct: number | null; period: Period;
};

export function formSignal(paceAtHr: EfficiencyComparison, hrAtPace: EfficiencyComparison) {
  const comparison = paceAtHr.available ? paceAtHr : hrAtPace.available ? hrAtPace : null;
  if (!comparison) return { state: 'Dati insufficienti', direction: 'unknown' as const,
    reason: paceAtHr.reason + ' ' + hrAtPace.reason };
  const direction = comparison.direction;
  return { state: direction === 'favorable' ? 'Trend favorevole' : direction === 'less_favorable' ? 'Trend meno favorevole' : 'Trend stabile',
    direction, reason: (paceAtHr.available ? 'Passo a FC comparabile. ' : 'FC a passo comparabile. ') + comparison.reason };
}

const emptyEfficiency = (period: Period, reason: string): EfficiencyComparison => ({ available: false, reason,
  direction: 'unknown', recentCount: 0, previousCount: 0, recentPace: null, previousPace: null,
  recentHr: null, previousHr: null, changePct: null, period });

/** Reuses the existing same-distance/10-bpm cohort and disjoint 4-week windows. */
export function comparePaceAtSimilarHeartRate(rows: ActivityRow[], lastWeek: string, covered: Covered): EfficiencyComparison {
  const all = efficiency(rows);
  const comparison = homogeneousEfficiency(all, lastWeek, covered);
  const period = comparison.period;
  if (!comparison.complete) return emptyEfficiency(period, 'La copertura delle due finestre di quattro settimane non è completa.');
  if (comparison.change === null) return emptyEfficiency(period, 'Servono almeno 3 corse confrontabili in ciascuna finestra.');
  const group = all.filter(run => [run.cohort.type, run.cohort.distance, run.cohort.heart].join('/') === comparison.key);
  const recent = group.filter(run => inside(run.row.date, comparison.recentPeriod));
  const previous = group.filter(run => inside(run.row.date, comparison.previousPeriod));
  return { available: true, reason: 'Campioni dello stesso tipo, fascia di distanza e fascia FC di 10 bpm; fattori esterni non controllati.',
    direction: comparison.change > 0 ? 'favorable' : comparison.change < 0 ? 'less_favorable' : 'stable',
    recentCount: recent.length, previousCount: previous.length,
    recentPace: median(recent.map(run => run.pace)), previousPace: median(previous.map(run => run.pace)),
    recentHr: median(recent.map(run => run.hr)), previousHr: median(previous.map(run => run.hr)),
    changePct: comparison.change, period };
}

/** At similar pace, compares median heart rate within same type/distance/60 s·km⁻¹ group. */
export function compareHeartRateAtSimilarPace(rows: ActivityRow[], lastWeek: string, covered: Covered): EfficiencyComparison {
  const previousPeriod = { start: shift(lastWeek, -49), end: shift(lastWeek, -22) };
  const recentPeriod = { start: shift(lastWeek, -21), end: shift(lastWeek, 6) };
  const period = { start: previousPeriod.start, end: recentPeriod.end };
  if (!covered(previousPeriod) || !covered(recentPeriod)) return emptyEfficiency(period, 'La copertura delle due finestre di quattro settimane non è completa.');
  const groups = new Map<string, EfficientRun[]>();
  for (const run of efficiency(rows)) {
    if (run.cohort.distance === 0 || !inside(run.row.date, period)) continue;
    const key = [run.cohort.type, run.cohort.distance, Math.floor(run.pace / 60)].join('/');
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const ranked = [...groups].map(([key, group]) => ({ key,
    recent: group.filter(run => inside(run.row.date, recentPeriod)),
    previous: group.filter(run => inside(run.row.date, previousPeriod)),
  })).sort((a, b) => Number(Math.min(b.recent.length, b.previous.length) >= 3) - Number(Math.min(a.recent.length, a.previous.length) >= 3) ||
    Math.min(b.recent.length, b.previous.length) - Math.min(a.recent.length, a.previous.length) || a.key.localeCompare(b.key));
  const best = ranked[0];
  if (!best || best.recent.length < 3 || best.previous.length < 3) return emptyEfficiency(period, 'Servono almeno 3 corse per finestra nella stessa fascia di ritmo, tipo e distanza.');
  const recentHr = median(best.recent.map(run => run.hr)), previousHr = median(best.previous.map(run => run.hr));
  if (recentHr === null || previousHr === null || previousHr <= 0) return emptyEfficiency(period, 'Frequenza cardiaca insufficiente per il confronto.');
  const changePct = 100 * (recentHr / previousHr - 1);
  return { available: true, reason: 'Campioni dello stesso tipo, fascia di distanza e fascia di ritmo di 60 s/km; fattori esterni non controllati.',
    direction: changePct < 0 ? 'favorable' : changePct > 0 ? 'less_favorable' : 'stable',
    recentCount: best.recent.length, previousCount: best.previous.length,
    recentPace: median(best.recent.map(run => run.pace)), previousPace: median(best.previous.map(run => run.pace)),
    recentHr, previousHr, changePct, period };
}

const recoverySource: Record<string, string> = { sleep_h: 'sleep', hrv: 'hrv', bb_charged: 'body_battery', stress: 'stress' };
export function verifiedRecovery(rows: DailyRow[], archive: Archive | null, period: Period, today: string) {
  return (['sleep_h', 'hrv', 'bb_charged', 'stress'] as const).map(key => {
    const source = recoverySource[key];
    const sourceRows = rows.filter(row => recoveryDayEvidence(archive, row.date, today).find(item => item.source === source)?.state === 'available');
    const metric = recovery(sourceRows, period).find(item => item.key === key)!;
    const evidence = archive ? archive.coverage.filter(item => item.source === source && item.date >= period.start && item.date <= period.end) : [];
    return { ...metric, source, verifiedDays: sourceRows.filter(row => typeof row[key] === 'number').length,
      evidenceDays: evidence.length, coverageKnown: !!archive?.metadata };
  });
}

const raceName = /\b(race|gara|test|time\s*trial|crono|parkrun)\b/i;
const referenceDistancesKm = [5, 10, 21.0975] as const;
export type RaceTestCandidate = ActivityRow & { candidateReason: 'name' | 'distance' };
export function raceTestCandidates(rows: ActivityRow[], period: Period, covered: Covered) {
  const recentStart = shift(period.end, -89);
  return rows.flatMap(row => {
    if (!isRun(row) || !validDate(row.date) || row.date < recentStart || !inside(row.date, period) ||
      !positive(row.distance_m) || !positive(row.duration_s) || row.distance_m / 1000 < 3 ||
      row.distance_m / 1000 > 42.195 || !covered({ start: row.date, end: row.date })) return [];
    const named = raceName.test(row.name ?? '');
    const distanceCandidate = row.type === 'running' && referenceDistancesKm.some(target =>
      Math.abs(row.distance_m! / 1000 - target) <= Math.max(0.1, target * 0.01));
    if (!named && !distanceCandidate) return [];
    return [{ ...row, candidateReason: named ? 'name' as const : 'distance' as const }];
  });
}

export function conditionalRacePredictions(reference: ActivityRow | undefined) {
  if (!reference) return [];
  return raceDistances.map(distance => ({ distance, seconds: projectRace(reference, distance) }));
}
