import type {Archive} from '../dataApi.ts';
import {isRun, positive, shift, weeks} from './dates.ts';
import type {Cycle} from '../planning/client.ts';
import type {Covered} from './coverage.ts';
import type {LongRunReviewRow} from './longRunReview.ts';

export type CoachWeekVolume = {
  week: string;
  observed: {start: string; end: string};
  covered: boolean;
  distanceComplete: boolean;
  durationComplete: boolean;
  partial: boolean;
  km: number | null;
  hours: number | null;
  runs: number;
  distanceCount: number;
  durationCount: number;
  verifiedLongRuns: number;
  verifiedLongKm: number | null;
};

/** Observed ISO-week totals, clipped to archive and cycle bounds. Partial sums are retained with an explicit partial flag. */
export function coachWeeklyVolume(archive: Archive | null, cycle: Cycle | null, today: string,
  longRuns: LongRunReviewRow[], covered: Covered, limit = 12): CoachWeekVolume[] {
  if (!archive?.metadata || !archive.requested || !archive.acquired || !cycle) return [];
  const metadata = archive.metadata;
  const start = [cycle.start_date, archive.requested.start, archive.acquired.start].sort().at(-1)!;
  const end = [cycle.end_date, archive.requested.end, archive.acquired.end, shift(today, -1)].sort()[0];
  if (start > end) return [];
  const weekStarts = weeks({start, end}).slice(-Math.max(1, Math.min(26, Number.isSafeInteger(limit) ? limit : 12)));
  return weekStarts.map(week => {
    const sunday = shift(week, 6);
    const observed = {start: week < start ? start : week, end: sunday > end ? end : sunday};
    const runs = archive.activities.filter(row => isRun(row) && row.date >= observed.start && row.date <= observed.end);
    const distances = runs.map(row => row.distance_m).filter(positive);
    const durations = runs.map(row => row.duration_s).filter(positive);
    const fullWeekCovered = observed.start === week && observed.end === sunday && sunday < today &&
      !metadata.anomalies.activities && covered({start: week, end: sunday});
    const distanceComplete = fullWeekCovered && distances.length === runs.length;
    const durationComplete = fullWeekCovered && durations.length === runs.length;
    const linkedLongs = longRuns.filter(row => row.state === 'linked' && row.session.session_date >= week && row.session.session_date <= sunday);
    const longDistances = linkedLongs.map(row => row.activity?.distance_m ?? null).filter(positive);
    return {
      week, observed, covered: fullWeekCovered, distanceComplete, durationComplete,
      partial: !fullWeekCovered || !distanceComplete || !durationComplete,
      km: distances.length ? distances.reduce((sum, value) => sum + value / 1000, 0) : distanceComplete && runs.length === 0 ? 0 : null,
      hours: durations.length ? durations.reduce((sum, value) => sum + value / 3600, 0) : durationComplete && runs.length === 0 ? 0 : null,
      runs: runs.length, distanceCount: distances.length, durationCount: durations.length,
      verifiedLongRuns: linkedLongs.length,
      verifiedLongKm: linkedLongs.length > 0 && longDistances.length === linkedLongs.length
        ? longDistances.reduce((sum, value) => sum + value / 1000, 0) : linkedLongs.length === 0 ? 0 : null,
    };
  });
}
