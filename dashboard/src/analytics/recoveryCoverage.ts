import type {Archive, Coverage, Source} from '../dataApi.ts';
import {shift, validDate, type Period} from './dates.ts';

export type RecoveryEvidenceState = 'available' | 'confirmed_empty' | 'partial' | 'failed' | 'unsupported' | 'unknown' | 'historical' | 'conflict' | 'not_due';
export type RecoverySourceEvidence = {source: Source; days: number; values: number; counts: Record<RecoveryEvidenceState, number>};

const sourceFields: Partial<Record<Source, string[]>> = {
  sleep: ['sleep_h'], hrv: ['hrv'], body_battery: ['bb_charged', 'bb_drained'], stress: ['stress'],
};
const coverageSignature = (row: Coverage) => [row.attempt_state,row.evidence,row.succeeded_at,row.quality,row.reconciliation].join('|');

function valuesFor(source: Source, rows: Archive['daily']) {
  const fieldList = sourceFields[source] ?? [];
  return new Map(fieldList.map(field => [field, rows.map(row => row[field as keyof typeof row])
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
      (source === 'stress' || source === 'body_battery' ? true : value > 0))]));
}

function stateFor(source: Source, date: string, rows: Archive['daily'], records: Coverage[], today: string): RecoveryEvidenceState {
  if (date > today) return 'not_due';
  if (date === today) return 'partial';
  const fieldValuesByKey = valuesFor(source, rows);
  const fieldValues = [...fieldValuesByKey.values()].flat();
  const hasValue = source === 'daily_summary' ? rows.length > 0 : fieldValues.length > 0;
  if ([...fieldValuesByKey.values()].some(values => new Set(values).size > 1)) return 'conflict';
  const coverage = records.filter(row => row.date === date && row.source === source);
  if (new Set(coverage.map(coverageSignature)).size > 1) return 'conflict';
  const record = coverage.at(-1);
  if (!record) return hasValue ? 'historical' : 'unknown';
  const successful = record.succeeded_at !== null && record.evidence === record.attempt_state;
  if (hasValue) {
    if (record.attempt_state === 'failed') return 'failed';
    if (record.attempt_state === 'partial' || !successful) return 'partial';
    if (record.attempt_state === 'unsupported' || record.attempt_state === 'success_empty') return 'historical';
    if (record.attempt_state === 'success_with_data') return 'available';
  }
  if (record.attempt_state === 'unsupported') return 'unsupported';
  if (record.attempt_state === 'failed') return 'failed';
  if (record.attempt_state === 'partial' || !successful) return 'partial';
  if (record.attempt_state === 'success_empty') return 'confirmed_empty';
  return 'partial';
}

export function recoveryDayEvidence(archive: Archive | null, date: string, today: string) {
  if (!validDate(date) || !validDate(today)) return [];
  const sources: Source[] = ['sleep', 'hrv', 'body_battery', 'stress', 'daily_summary'];
  return sources.map(source => {
    const rows = archive?.daily.filter(row => row.date === date) ?? [];
    const valuesByKey = valuesFor(source, rows);
    const values = Object.fromEntries([...valuesByKey].map(([key, entries]) => [key, new Set(entries).size === 1 ? entries[0] : null]));
    return {source, state: stateFor(source, date, rows, archive?.coverage ?? [], today), values};
  });
}

/** Counts source-specific daily evidence within the selected ISO week, excluding future days. */
export function recoveryWeekEvidence(archive: Archive | null, period: Period, today: string): RecoverySourceEvidence[] {
  if (!validDate(period.start) || !validDate(period.end) || period.start > period.end || !validDate(today)) return [];
  const sources: Source[] = ['sleep', 'hrv', 'body_battery', 'stress', 'daily_summary'];
  const firstDay = archive?.requested && archive.acquired
    ? [period.start, archive.requested.start, archive.acquired.start].sort().at(-1)!
    : period.start;
  const endDay = [period.end, today].sort()[0];
  const dates: string[] = [];
  if (firstDay <= endDay) for (let date = firstDay; date <= endDay; date = shift(date, 1)) dates.push(date);
  return sources.map(source => {
    const counts = Object.fromEntries((['available','confirmed_empty','partial','failed','unsupported','unknown','historical','conflict','not_due'] as const).map(state => [state, 0])) as Record<RecoveryEvidenceState, number>;
    let values = 0;
    for (const date of dates) {
      const dailyRows = archive?.daily.filter(row => row.date === date) ?? [];
      const evidence = stateFor(source, date, dailyRows, archive?.coverage ?? [], today);
      counts[evidence]++;
      if (evidence === 'available') values++;
    }
    return {source, days: dates.length, values, counts};
  });
}
