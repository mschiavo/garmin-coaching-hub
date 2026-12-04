import type {Archive} from '../dataApi.ts';
import type {ActivityLink, Session} from '../planning/client.ts';
import type {PlanningSnapshot} from '../planning/usePlanningSnapshot.ts';
import {planningDayEvidence} from './planningAdapter.ts';

export type LongRunReviewRow = {
  session: Session;
  state: 'planned' | 'linked' | 'manual' | 'verified_empty' | 'partial' | 'conflict' | 'unknown';
  stateLabel: string;
  activity: Archive['activities'][number] | null;
  targetDistanceM: number | null;
  distanceDifferenceM: number | null;
  sleepHours: number | null;
  hrv: number | null;
  recoveryContext: 'available' | 'partial' | 'unknown' | 'conflict';
};

/** Summarizes only Planning sessions explicitly typed as running long runs. It makes no training prescription. */
export function longRunReview(snapshot: PlanningSnapshot, archive: Archive | null, today: string, limit = 8): LongRunReviewRow[] {
  const activities = new Map((archive?.activities ?? []).map(activity => [String(activity.id), activity]));
  const links = new Map<string, ActivityLink[]>();
  for (const link of snapshot.links) {
    const bucket = links.get(link.session_id) ?? [];
    bucket.push(link);
    links.set(link.session_id, bucket);
  }
  const dailyByDate = new Map<string, NonNullable<Archive['daily']>>();
  for (const row of archive?.daily ?? []) {
    const bucket = dailyByDate.get(row.date) ?? [];
    bucket.push(row);
    dailyByDate.set(row.date, bucket);
  }

  const rows = snapshot.sessions
    .filter(session => session.sport === 'running' && session.session_type.toLowerCase() === 'long' && session.status !== 'cancelled' && session.status !== 'skipped')
    .sort((a, b) => a.session_date.localeCompare(b.session_date) || a.id.localeCompare(b.id))
    .map(session => {
      const sessionLinks = links.get(session.id) ?? [];
      let state: LongRunReviewRow['state'] = 'unknown';
      let stateLabel = 'Copertura non conosciuta';
      let activity: LongRunReviewRow['activity'] = null;
      if (sessionLinks.length > 1) {
        state = 'conflict'; stateLabel = 'Associazioni multiple';
      } else if (sessionLinks.length === 1) {
        const link = sessionLinks[0];
        const linkedActivity = activities.get(link.activity_id);
        if (link.verification_state !== 'verified' || !linkedActivity) {
          state = 'partial'; stateLabel = linkedActivity ? 'Associazione da verificare' : 'Attività collegata non caricata';
        } else {
          state = 'linked'; stateLabel = 'Attività associata e verificata'; activity = linkedActivity;
        }
      } else if (session.completion_kind === 'manual') {
        state = 'manual'; stateLabel = 'Completamento senza attività associata';
      } else if (session.status === 'completed') {
        state = 'partial'; stateLabel = 'Completamento senza associazione verificabile';
      } else if (session.session_date >= today && session.status === 'planned') {
        state = 'planned'; stateLabel = 'Pianificato';
      } else {
        const coverage = planningDayEvidence(archive, session.session_date, today);
        if (coverage.state === 'verified') {
          const observedOnDay = archive?.activities.some(row => row.date === session.session_date) ?? false;
          if (observedOnDay) {
            state = 'partial'; stateLabel = 'Attività del giorno non associata a questo lungo';
          } else {
            state = 'verified_empty'; stateLabel = 'Nessuna attività rilevata nella copertura verificata';
          }
        } else if (coverage.state === 'conflict') {
          state = 'conflict'; stateLabel = 'Copertura discordante';
        } else if (coverage.state === 'partial') {
          state = 'partial'; stateLabel = 'Copertura parziale';
        }
      }
      const target = session.target_distance_m === null ? null : Number(session.target_distance_m);
      const distance = activity?.distance_m ?? null;
      const dailyRows = dailyByDate.get(session.session_date) ?? [];
      const daily = dailyRows.length === 1 ? dailyRows[0] : null;
      const hasRecovery = !!daily && (daily.sleep_h !== null || daily.hrv !== null);
      return {
        session, state, stateLabel, activity,
        targetDistanceM: target !== null && Number.isFinite(target) ? target : null,
        distanceDifferenceM: distance !== null && target !== null && Number.isFinite(target) ? distance - target : null,
        sleepHours: daily?.sleep_h ?? null, hrv: daily?.hrv ?? null,
        recoveryContext: dailyRows.length > 1 ? 'conflict' as const : hasRecovery ? 'available' as const : daily ? 'partial' as const : 'unknown' as const,
      };
    });
  const past = rows.filter(row => row.session.session_date < today);
  const upcoming = rows.filter(row => row.session.session_date >= today);
  const pastLimit = Math.ceil(limit * 0.625);
  return [...past.slice(-pastLimit), ...upcoming.slice(0, Math.max(0, limit - pastLimit))];
}
