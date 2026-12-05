import type {Archive} from '../dataApi.ts';
import type {ActivityLink, Session} from '../planning/client.ts';
import type {PlanningSnapshot} from '../planning/usePlanningSnapshot.ts';
import {planningDayEvidence} from './planningAdapter.ts';
import {recoveryDayEvidence, type RecoveryEvidenceState} from './recoveryCoverage.ts';

type RecoveryMeasure = {value: number | null; state: RecoveryEvidenceState};

export type LongRunReviewRow = {
  session: Session;
  state: 'planned' | 'linked' | 'manual' | 'verified_empty' | 'partial' | 'conflict' | 'unknown';
  stateLabel: string;
  activity: Archive['activities'][number] | null;
  targetDistanceM: number | null;
  distanceDifferenceM: number | null;
  recovery: {sleep: RecoveryMeasure; hrv: RecoveryMeasure; batteryCharged: RecoveryMeasure; batteryDrained: RecoveryMeasure; stress: RecoveryMeasure};
  recoveryContext: RecoveryEvidenceState;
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
      const evidence = recoveryDayEvidence(archive, session.session_date, today);
      const measure = (source: string, key: string): RecoveryMeasure => {
        const item = evidence.find(row => row.source === source);
        const value = item?.values[key];
        return {value: typeof value === 'number' ? value : null, state: item?.state ?? 'unknown'};
      };
      const recovery = {
        sleep: measure('sleep', 'sleep_h'), hrv: measure('hrv', 'hrv'),
        batteryCharged: measure('body_battery', 'bb_charged'), batteryDrained: measure('body_battery', 'bb_drained'),
        stress: measure('stress', 'stress'),
      };
      const recoveryStates = evidence.map(row => row.state);
      const recoveryContext: RecoveryEvidenceState = recoveryStates.includes('conflict') ? 'conflict' :
        recoveryStates.includes('partial') ? 'partial' : recoveryStates.includes('available') ? 'available' :
        recoveryStates.includes('historical') ? 'historical' : recoveryStates.includes('failed') ? 'failed' :
        recoveryStates.includes('confirmed_empty') ? 'confirmed_empty' : recoveryStates.includes('unsupported') ? 'unsupported' : 'unknown';
      return {
        session, state, stateLabel, activity,
        targetDistanceM: target !== null && Number.isFinite(target) ? target : null,
        distanceDifferenceM: distance !== null && target !== null && Number.isFinite(target) ? distance - target : null,
        recovery, recoveryContext,
      };
    });
  const past = rows.filter(row => row.session.session_date < today);
  const upcoming = rows.filter(row => row.session.session_date >= today);
  const pastLimit = Math.ceil(limit * 0.625);
  return [...past.slice(-pastLimit), ...upcoming.slice(0, Math.max(0, limit - pastLimit))];
}
