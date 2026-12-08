import { assessTraining, type CoachingInput, type CoverageEvidence, type TrainingAssessment } from './coaching.ts';
import { reliability, type Reliability } from './coverage.ts';
import type { Archive } from '../dataApi.ts';
import type { ActivityLink, Cycle, CycleGoal, Session } from '../planning/client.ts';

export type PlanningAssessmentResult =
  | { status: 'ready'; input: CoachingInput; assessment: TrainingAssessment; limitations: string[] }
  | { status: 'abstain'; reason: string; limitations: string[] };

const dayWithin = (day: string, period: { start: string; end: string } | null | undefined) => !!period && period.start <= day && period.end >= day;
const canonicalId = (id: string | number) => {
  const value = String(id);
  return /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n ? value : null;
};

export function planningDayEvidence(archive: Archive | null, day: string, today: string): {state: Reliability; reason: string} {
  if (day > today) return {state: 'unknown', reason: 'Giornata futura'};
  if (day === today) return {state: 'partial', reason: 'Giornata in corso'};
  const capable = archive?.metadata?.reliability_version === 1;
  if (!capable || !archive || !dayWithin(day, archive.requested) || !dayWithin(day, archive.acquired)) {
    return {state: 'unknown', reason: 'Copertura V2 fuori dalla finestra del report o indisponibile'};
  }
  const row = archive.coverage.find(item => item.date === day && item.source === 'activities');
  const observed = archive.activities.filter(activity => activity.date === day).length;
  return reliability(row, day, today, observed, capable);
}

const kindMap: Record<string, 'easy' | 'quality' | 'long' | 'cross_training' | 'rest'> = {
  easy: 'easy', quality: 'quality', long: 'long', cross_training: 'cross_training', rest: 'rest',
};

export function adaptPlanningToCoaching(cycle: Cycle, sessions: Session[], links: ActivityLink[], archive: Archive | null, referenceDate: string, goals: CycleGoal[] = []): PlanningAssessmentResult {
  const limitations = [
    'Nessun obiettivo gara o target di allenamento è assunto se non è persistito e fornito da un contratto API.',
    'La copertura è considerata verificata solo con metadati API V2 reliability e conteggi riconciliati per la giornata.',
    'Durata/intensità mancanti restano non specificate; le etichette Garmin sono riportate come classificazioni del dispositivo, non come misure certe dello sforzo.',
    'Le gare o gli eventi sono mostrati nel calendario ma non sono conteggiati come normali sedute di allenamento nell’adattamento.',
    'Una proposta può essere applicata solo attraverso la validazione atomica e la revisione globale della RPC.',
  ];
  if (!archive?.metadata || archive.metadata.api_version !== 2 || archive.metadata.schema_version !== 34 || archive.metadata.reliability_version !== 1) {
    return { status: 'abstain', reason: 'Metadati dell’archivio Garmin non sufficienti per una valutazione attendibile.', limitations };
  }
  const activityById = new Map<string, (typeof archive.activities)[number]>();
  for (const activity of archive.activities) {
    const id = canonicalId(activity.id);
    if (!id || activityById.has(id)) return { status: 'abstain', reason: 'Identificativi attività ambigui o non validi; il coach si astiene.', limitations };
    activityById.set(id, activity);
  }
  const linkByActivity = new Map<string, string>();
  for (const link of links) {
    const activityId = canonicalId(link.activity_id);
    if (!activityId || linkByActivity.has(activityId) || !sessions.some(session => session.id === link.session_id)) {
      return { status: 'abstain', reason: 'Associazioni Planning incoerenti; ricarica il piano prima dell’analisi.', limitations };
    }
    if (!activityById.has(activityId)) return { status: 'abstain', reason: 'Un’attività collegata non è presente nell’archivio caricato; la valutazione si astiene.', limitations };
    linkByActivity.set(activityId, link.session_id);
  }
  const workouts = [];
  for (const session of sessions) {
    if (session.session_type.toLowerCase() === 'race') continue;
    const kind = kindMap[session.session_type.toLowerCase()];
    if (!kind) return { status: 'abstain', reason: `La tipologia “${session.session_type}” non ha una mappatura coach verificata; nessun valore viene dedotto.`, limitations };
    // Explicit rest/availability rows describe the calendar; they are never
    // missed workouts and must not enter load or adaptation calculations.
    if (kind === 'rest') continue;
    workouts.push({
      id: session.id, date: session.session_date, title: session.title, kind,
      durationMinutes: session.target_duration_s == null ? null : Number(session.target_duration_s) / 60,
      distanceM: session.target_distance_m == null ? null : Number(session.target_distance_m),
      intensity: (kind==='easy'||kind==='long'?'easy':'unspecified') as 'easy'|'unspecified',
      status: session.status === 'completed' ? 'completed' as const : session.status === 'cancelled' ? 'cancelled' as const : session.status === 'skipped' ? 'skipped' as const : 'planned' as const,
    });
  }
  const activities = archive.activities.map(activity => ({
    ...activity,
    id: canonicalId(activity.id)!,
    plannedWorkoutId: linkByActivity.get(canonicalId(activity.id)!) ?? null,
    provenance: 'Garmin archive RPC V2',
  }));
  const pastSessionDates = new Set(workouts
    .filter(workout => workout.date < referenceDate && workout.status !== 'skipped' && workout.status !== 'cancelled')
    .map(workout => workout.date));
  const coverage: CoverageEvidence[] = archive.coverage.filter(row => row.source === 'activities').map(row => {
    const evidence = planningDayEvidence(archive, row.date, referenceDate);
    const verified = evidence.state === 'verified';
    const relevantConflict = evidence.state === 'conflict' && pastSessionDates.has(row.date);
    return {
      date: row.date,
      status: verified ? 'available' : relevantConflict ? 'invalid' : 'partial',
      source: 'Garmin archive RPC V2 · activity coverage',
      reason: verified ? undefined : evidence.reason,
    };
  });
  const recoveryField = {sleep:'sleep_h',hrv:'hrv',body_battery:'bb_charged',stress:'stress',daily_summary:'resting_hr'} as const;
  const recoverySources = new Set(Object.keys(recoveryField));
  const recoveryCoverage: CoverageEvidence[] = archive.coverage.filter(row => recoverySources.has(row.source)).map(row => {
    const metric = recoveryField[row.source as keyof typeof recoveryField];
    const value = archive.daily.find(item => item.date === row.date)?.[metric];
    const verified = archive.metadata!.reliability_version === 1 && archive.metadata!.anomalies.daily === 0 &&
      row.attempt_state === 'success_with_data' && row.evidence === 'success_with_data' &&
      row.succeeded_at !== null && (row.item_count ?? 0) > 0 && typeof value === 'number' && Number.isFinite(value);
    return {
      date: row.date,
      status: verified ? 'available' as const : row.attempt_state === 'failed' ? 'partial' as const : 'unknown' as const,
      source: row.source,
      reason: verified ? undefined : 'La fonte o la misura Recovery non è verificata per questa giornata.',
    };
  });
  const activeGoals=goals.filter(goal=>goal.cycle_id===cycle.id&&goal.status==='active');
  const goalRow=activeGoals.find(goal=>goal.metric==='race_time')??activeGoals.find(goal=>goal.metric==='distance')??activeGoals.find(goal=>goal.metric==='sessions');
  const input: CoachingInput = {
    goal: goalRow ? {
      id:goalRow.id,
      kind:goalRow.metric==='race_time'?'race':goalRow.metric==='distance'?'distance':'consistency',
      target:Number(goalRow.target),unit:goalRow.unit,targetDate:goalRow.end_date,
      provenance:`Obiettivo atleta · RPC Planning V4.6 · ${goalRow.scope}${goalRow.event_name?` · ${goalRow.event_name}`:''}`,
    } : null,
    cycle: { id: cycle.id, start: cycle.start_date, end: cycle.end_date, provenance: 'Planning persistente RPC V1' },
    workouts, activities, daily: archive.daily, coverage, recoveryCoverage, referenceDate,
    activityArchiveAnomalies: archive.metadata.anomalies.activities > 0,
  };
  const assessment = assessTraining(input);
  const proposals = assessment.proposals.map(proposal => proposal.decision === 'abstain'
    ? { ...proposal, id: `${proposal.id}:${cycle.id}` }
    : proposal);
  return { status: 'ready', input, assessment: { ...assessment, proposals }, limitations };
}

export function applicableSessionChange(result: PlanningAssessmentResult) {
  if (result.status !== 'ready') return null;
  const proposal = result.assessment.proposals.find(item => item.decision === 'modify' && item.change);
  if (!proposal?.change || proposal.change.before.kind !== 'quality' || proposal.change.after.kind !== 'easy' ||
      proposal.change.before.id !== proposal.change.after.id || proposal.change.before.date !== proposal.change.after.date ||
      proposal.change.before.title + ' · versione facile proposta' !== proposal.change.after.title ||
      proposal.change.after.title.length > 160) return null;
  return { proposal, sessionId: proposal.change.before.id, sessionType: 'easy' as const, title: proposal.change.after.title };
}
