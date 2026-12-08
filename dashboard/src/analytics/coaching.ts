import { advancedLoad } from './load.ts';
import { efficiency, homogeneousEfficiency } from './efficiency.ts';
import { inside, lastCompleteWeek, shift, validDate, type ActivityRow, type DailyRow, type Period } from './dates.ts';
import { recovery } from './recovery.ts';

export const COACHING_RULESET_VERSION = 'gch-coach-rules/0.1.0';

export type EvidenceStatus = 'available' | 'partial' | 'unknown' | 'invalid';
export type Severity = 'info' | 'caution' | 'review_required';
export type AthleteGoal = { id: string; kind: 'distance' | 'race' | 'consistency'; target: number | null; targetDate?: string | null; unit: string; provenance: string };
export type PlanCycle = { id: string; start: string; end: string; goalId?: string | null; provenance: string };
export type PlannedWorkout = {
  id: string; date: string; title: string; kind: 'easy' | 'quality' | 'long' | 'cross_training' | 'rest';
  durationMinutes: number | null; distanceM?: number | null; intensity: 'easy' | 'moderate' | 'hard' | 'unspecified'; status: 'planned' | 'completed' | 'skipped' | 'cancelled';
};
export type ObservedActivity = ActivityRow & { plannedWorkoutId?: string | null; provenance?: string };
export type RecoverySignal = { metric: string; value: number | null; baseline: number | null; baselineSampleCount: number; status: EvidenceStatus; source: string; observedOn: string | null };
export type CoverageEvidence = { date: string; status: EvidenceStatus; source: string; reason?: string };
export type ProposalEvidence = { code: string; status: EvidenceStatus; summary: string; sources: string[]; sampleCount: number; period: Period | null };
export type ProposalDecision = 'maintain' | 'modify' | 'abstain';
export type WorkoutChange = { before: PlannedWorkout; after: PlannedWorkout };
export type CoachProposal = {
  id: string; decision: ProposalDecision; severity: Severity; title: string; explanation: string;
  reason_codes: string[]; evidence: ProposalEvidence[]; change: WorkoutChange | null; alternatives: string[];
  validUntil: string; algorithmVersion: string; requiresHumanApproval: true;
};
export type TrainingAssessment = {
  algorithmVersion: string; referenceDate: string; status: EvidenceStatus; situation: string;
  rulesApplied: { reviewAfterVerifiedMisses: number; proposalHorizonDays: number };
  sessions: { eligible: number; completed: number; missedVerified: number; skippedExplicit: number; uncertain: number };
  runningLoad: ReturnType<typeof advancedLoad>;
  performance: { status: EvidenceStatus; changePercent: number | null; recentSamples: number; priorSamples: number };
  recovery: RecoverySignal[];
  executionReviews?: { workoutId:string; date:string; title:string; plannedKind:string; garminLabel:string|null; distanceDifferenceM:number|null; durationDifferenceS:number|null; interpretation:string }[];
  proposals: CoachProposal[];
  limitations: string[];
};
export type CoachingInput = {
  goal: AthleteGoal | null; cycle: PlanCycle | null; workouts: PlannedWorkout[];
  activities: ObservedActivity[]; daily: DailyRow[]; coverage: CoverageEvidence[];
  recoveryCoverage?: CoverageEvidence[];
  activityArchiveAnomalies?: boolean;
  referenceDate: string; rules?: { reviewAfterVerifiedMisses?: number; proposalHorizonDays?: number };
};

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const sameCoverage = (a: CoverageEvidence, b: CoverageEvidence) =>
  a.date === b.date && a.status === b.status && a.source === b.source && a.reason === b.reason;
const periodFor = (end: string, days: number): Period => ({ start: shift(end, 1 - days), end });
const isCivilDate = (value: unknown): value is string => typeof value === 'string' && validDate(value);
const uniqueById = <T extends { id: string | number }>(rows: T[]) => {
  const map = new Map<string, T>();
  const conflicts = new Set<string>();
  for (const row of rows) {
    const key = String(row.id);
    if (!idPattern.test(key)) { conflicts.add(key); continue; }
    const old = map.get(key);
    if (old) conflicts.add(key);
    else if (!old) map.set(key, row);
  }
  return { rows: [...map.values()].filter(row => !conflicts.has(String(row.id))), conflicts };
};

const quantile=(values:number[],fraction:number)=>{
  const sorted=[...values].sort((a,b)=>a-b);
  if(!sorted.length)return null;
  const index=(sorted.length-1)*fraction;const low=Math.floor(index);const high=Math.ceil(index);
  return sorted[low]+(sorted[high]-sorted[low])*(index-low);
};

function persistentRecoveryDeviation(daily:DailyRow[],coverage:CoverageEvidence[],reference:string){
  const metricSource={hrv:'hrv',sleep_h:'sleep',bb_charged:'body_battery',resting_hr:'daily_summary',stress:'stress'} as const;
  const adverseDirection={hrv:'low',sleep_h:'low',bb_charged:'low',resting_hr:'high',stress:'high'} as const;
  const coverageByKey=new Map(coverage.map(row=>[`${row.date}:${row.source}`,row.status]));
  const valuesByDay=new Map(daily.map(row=>[row.date,row]));
  const covered=(day:string,source:string)=>coverageByKey.get(`${day}:${source}`)==='available';
  const recentDates=Array.from({length:5},(_,i)=>shift(reference,-5+i)).filter(day=>day<reference);
  const fullyCoveredRecent=recentDates.filter(day=>Object.values(metricSource).every(source=>covered(day,source)));
  if(fullyCoveredRecent.length<4)return {qualified:false,days:fullyCoveredRecent.length,metrics:0,sampleCount:0};
  let qualifiedDays=0;let contributingMetrics=new Set<string>();let baselineSamples=0;
  for(const [key,source] of Object.entries(metricSource) as [keyof typeof metricSource,string][]){
    const baselineDays=Array.from({length:28},(_,i)=>shift(reference,-33+i)).filter(day=>covered(day,source));
    const baseline=baselineDays.map(day=>valuesByDay.get(day)?.[key]).filter((value):value is number=>typeof value==='number'&&Number.isFinite(value));
    if(baseline.length<14)continue;
    baselineSamples=Math.max(baselineSamples,baseline.length);
    const q1=quantile(baseline,.25);const q3=quantile(baseline,.75);
    if(q1===null||q3===null||q3<=q1)continue;
    const spread=q3-q1;
    const lower=q1-1.5*spread;const upper=q3+1.5*spread;
    const recentOutliers=new Set<string>();
    for(const day of fullyCoveredRecent){
      const value=valuesByDay.get(day)?.[key];if(typeof value!=='number'||!Number.isFinite(value))continue;
      if((adverseDirection[key]==='low'&&value<lower)||(adverseDirection[key]==='high'&&value>upper))recentOutliers.add(day);
    }
    if(recentOutliers.size>=3)contributingMetrics.add(key);
  }
  for(const day of fullyCoveredRecent){
    const flagged=Object.entries(metricSource).filter(([rawKey,source])=>{
      const key=rawKey as keyof typeof metricSource;
      const baselineDays=Array.from({length:28},(_,i)=>shift(reference,-33+i)).filter(item=>covered(item,source));
      const baseline=baselineDays.map(item=>valuesByDay.get(item)?.[key]).filter((value):value is number=>typeof value==='number'&&Number.isFinite(value));
      if(baseline.length<14)return false;
      const q1=quantile(baseline,.25);const q3=quantile(baseline,.75);const value=valuesByDay.get(day)?.[key];
      if(q1===null||q3===null||q3<=q1||typeof value!=='number')return false;
      const spread=q3-q1;return adverseDirection[key]==='low'?value<q1-1.5*spread:value>q3+1.5*spread;
    });
    if(flagged.length>=2)qualifiedDays++;
  }
  return {qualified:qualifiedDays>=3&&contributingMetrics.size>=2,days:qualifiedDays,metrics:contributingMetrics.size,sampleCount:baselineSamples};
}

function proposal(input: Omit<CoachProposal, 'algorithmVersion' | 'requiresHumanApproval'>): CoachProposal {
  return { ...input, algorithmVersion: COACHING_RULESET_VERSION, requiresHumanApproval: true };
}

/** Pure, deterministic assessment. It returns suggestions only; it never mutates the supplied plan. */
export function assessTraining(input: CoachingInput): TrainingAssessment {
  const validReference = isCivilDate(input.referenceDate);
  const date = validReference ? input.referenceDate : '0001-01-01';
  const cycleValid = input.cycle === null || (idPattern.test(input.cycle.id) && isCivilDate(input.cycle.start) && isCivilDate(input.cycle.end) && input.cycle.start <= input.cycle.end);
  const requestedRules = { reviewAfterVerifiedMisses: input.rules?.reviewAfterVerifiedMisses ?? 2, proposalHorizonDays: input.rules?.proposalHorizonDays ?? 7 };
  const rulesValid = Number.isSafeInteger(requestedRules.reviewAfterVerifiedMisses) && requestedRules.reviewAfterVerifiedMisses >= 1 && requestedRules.reviewAfterVerifiedMisses <= 10 &&
    Number.isSafeInteger(requestedRules.proposalHorizonDays) && requestedRules.proposalHorizonDays >= 1 && requestedRules.proposalHorizonDays <= 14;
  const rules = rulesValid ? requestedRules : { reviewAfterVerifiedMisses: 2, proposalHorizonDays: 7 };
  const workouts = uniqueById(input.workouts);
  const activities = uniqueById(input.activities);
  const workoutMap = new Map(workouts.rows.map(row => [row.id, row]));
  const coverageDates = new Map<string, CoverageEvidence>();
  let coverageConflict = false;
  for (const row of input.coverage) {
    if (!isCivilDate(row.date) || typeof row.source !== 'string' || !row.source || !['available', 'partial', 'unknown', 'invalid'].includes(row.status)) coverageConflict = true;
    const previous = coverageDates.get(row.date);
    if (previous && !sameCoverage(previous, row)) coverageConflict = true;
    coverageDates.set(row.date, row);
  }
  const activityLinkConflict = activities.rows.some(activity => {
    if (!isCivilDate(activity.date)) return true;
    if (!activity.plannedWorkoutId) return false;
    const workout = workoutMap.get(activity.plannedWorkoutId);
    return !workout || workout.status === 'cancelled' || workout.status === 'skipped';
  });
  const conflicts = workouts.conflicts.size > 0 || activities.conflicts.size > 0;
  const badWorkout = workouts.rows.some(w => !isCivilDate(w.date) || typeof w.title !== 'string' || !w.title.trim() ||
    !['easy', 'quality', 'long', 'cross_training', 'rest'].includes(w.kind) || !['easy', 'moderate', 'hard', 'unspecified'].includes(w.intensity) ||
    !['planned', 'completed', 'skipped', 'cancelled'].includes(w.status) ||
    (w.durationMinutes !== null && (!Number.isFinite(w.durationMinutes) || w.durationMinutes <= 0)));
  const cycleMismatch = !!input.cycle && workouts.rows.some(w => w.date < input.cycle!.start || w.date > input.cycle!.end);
  const invalid = !validReference || !cycleValid || conflicts || badWorkout || cycleMismatch || coverageConflict ||
    input.coverage.some(row => row.status === 'invalid') || activityLinkConflict ||
    !rulesValid ||
    (input.goal !== null && (!idPattern.test(input.goal.id) || !['distance', 'race', 'consistency'].includes(input.goal.kind) || typeof input.goal.unit !== 'string' ||
      (input.goal.target !== null && (!Number.isFinite(input.goal.target) || input.goal.target <= 0)) ||
      (input.goal.targetDate != null && !isCivilDate(input.goal.targetDate)))) ||
    (!!input.cycle?.goalId && !!input.goal && input.cycle.goalId !== input.goal.id);
  const priorDays = validReference ? periodFor(shift(date, -1), 28) : { start: '0001-01-01', end: '0001-01-01' };
  const week = validReference ? periodFor(shift(date, -1), 7) : priorDays;
  const futureEnd = validReference ? shift(date, rules.proposalHorizonDays) : date;
  const coverageMap = new Map(input.coverage.map(row => [row.date, row]));
  const covered = (period: Period) => {
    if (!validDate(period.start) || !validDate(period.end) || period.end >= date) return false;
    for (let day = period.start; day <= period.end; day = shift(day, 1)) if (coverageMap.get(day)?.status !== 'available') return false;
    return true;
  };
  const load = advancedLoad(input.activities, week, covered, date);
  const runs = efficiency(activities.rows);
  const perf = validReference && !invalid ? homogeneousEfficiency(runs, lastCompleteWeek(date, date),
    period => !input.activityArchiveAnomalies && covered(period)) : null;
  const perfStatus: EvidenceStatus = perf?.change != null ? 'available' : (perf?.recent || perf?.previous ? 'partial' : 'unknown');
  const recoveryRows = recovery(input.daily, priorDays);
  const recoverySignals: RecoverySignal[] = recoveryRows.map(signal => ({
    metric: signal.key, value: signal.latest?.value ?? null, baseline: signal.baseline,
    baselineSampleCount: signal.baselineCount, status: signal.latest ? 'available' : 'unknown',
    source: 'daily_summary', observedOn: signal.latest?.date ?? null,
  }));
  const recoveryPattern=persistentRecoveryDeviation(input.daily,input.recoveryCoverage??[],date);

  const past = workouts.rows.filter(w => w.status !== 'cancelled' && w.date < date && (!input.cycle || (w.date >= input.cycle.start && w.date <= input.cycle.end)))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const future = workouts.rows.filter(w => w.status === 'planned' && w.date >= date && w.date <= futureEnd).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const activityByWorkout = new Map<string, ObservedActivity[]>();
  for (const activity of activities.rows) {
    if (!activity.plannedWorkoutId) continue;
    const list = activityByWorkout.get(activity.plannedWorkoutId) ?? [];
    list.push(activity); activityByWorkout.set(activity.plannedWorkoutId, list);
  }
  const matched = past.filter(w => w.status !== 'skipped' && activityByWorkout.has(w.id) && activityByWorkout.get(w.id)!.length === 1);
  const executionReviews=matched.map(workout=>{
    const activity=activityByWorkout.get(workout.id)![0];
    const highGarminLabel=activity.training_effect_label&&['TEMPO','LACTATE_THRESHOLD','VO2MAX','SPEED'].includes(activity.training_effect_label.toUpperCase());
    const distanceDifferenceM=workout.distanceM!=null&&activity.distance_m!=null?Math.round(activity.distance_m-workout.distanceM):null;
    const durationDifferenceS=workout.durationMinutes!=null&&activity.duration_s!=null?Math.round(activity.duration_s-workout.durationMinutes*60):null;
    const interpretation=highGarminLabel&&(workout.kind==='easy'||workout.kind==='long')
      ? `Garmin ha classificato l’attività come ${activity.training_effect_label}; è un’etichetta del dispositivo, non una misura certa dell’intensità percepita.`
      : distanceDifferenceM!==null||durationDifferenceS!==null?'Confronto descrittivo basato sui campi disponibili; non valuta da solo la qualità dell’allenamento.':'Dati insufficienti per confrontare la seduta.';
    return {workoutId:workout.id,date:workout.date,title:workout.title,plannedKind:workout.kind,garminLabel:activity.training_effect_label??null,distanceDifferenceM,durationDifferenceS,interpretation};
  });
  const skippedExplicit = past.filter(w => w.status === 'skipped');
  const missed = past.filter(w => w.status === 'skipped' || (w.status === 'planned' && !activityByWorkout.has(w.id) && coverageMap.get(w.date)?.status === 'available'));
  const uncertain = past.length - matched.length - missed.length;
  const sessionStatus: EvidenceStatus = invalid ? 'invalid' : past.length === 0 ? 'unknown' : uncertain ? 'partial' : 'available';
  const evidence = (code: string, status: EvidenceStatus, summary: string, sources: string[], sampleCount: number, period: Period | null): ProposalEvidence => ({ code, status, summary, sources, sampleCount, period });
  const planEvidence = evidence('PLAN_VS_ACTUAL', sessionStatus,
    `${matched.length} sedute associate; ${skippedExplicit.length} segnate esplicitamente come saltate; ${missed.length-skippedExplicit.length} senza attività in giornate coperte; ${uncertain} non valutabili.`,
    [input.cycle?.provenance ?? 'piano fornito in input', 'attività con plannedWorkoutId esplicito', 'copertura attività per giorno'], past.length, past.length ? { start: past[0].date, end: past[past.length - 1].date } : null);
  const goalEvidence = evidence('ATHLETE_GOAL', input.goal ? 'available' : 'unknown',
    input.goal ? `Obiettivo ${input.goal.kind}: target ${input.goal.target ?? 'non impostato'} ${input.goal.unit}${input.goal.targetDate ? ` · data ${input.goal.targetDate}` : ''}.` : 'Nessun obiettivo atleta configurato nell’input.',
    input.goal ? [input.goal.provenance || 'obiettivo fornito'] : ['obiettivo non fornito'], input.goal ? 1 : 0, input.cycle && cycleValid ? { start: input.cycle.start, end: input.cycle.end } : null);
  const loadEvidence = evidence('RUNNING_VOLUME', load.totals7.distanceComplete ? 'available' : load.totals7.runs ? 'partial' : 'unknown',
    load.totals7.km === null ? 'Volume non quantificabile con copertura e distanze complete.' : `${load.totals7.km.toFixed(1)} km registrati nella finestra; misura descrittiva, non carico fisiologico.`,
    ['analytics/load.ts', 'attività archiviate', 'copertura attività'], load.totals7.distanceCount, load.last7);
  const recoveryEvidence = evidence('RECOVERY_CONTEXT', recoveryPattern.qualified ? 'available' : input.recoveryCoverage?.length ? 'partial' : 'unknown',
    recoveryPattern.qualified
      ? `Più metriche individuali hanno mostrato outlier concordi in ${recoveryPattern.days} giornate su 5, contro almeno ${recoveryPattern.sampleCount} misure personali precedenti. È un segnale descrittivo per revisione, non una diagnosi.`
      : 'Le misure Recovery sono contesto descrittivo. Non emerge un pattern multi-metrica verificato che giustifichi una modifica.',
    ['HRV, sonno, Body Battery, FC a riposo e stress con coverage giornaliera verificata', 'baseline individuale di 28 giorni'], recoveryPattern.sampleCount || input.daily.length, priorDays);
  const performanceSources = new Set(perf?.runs.map(({row}) => row.provenance || 'Attività fornite in input'));
  if (perf) {
    for (const row of coverageMap.values()) {
      if (inside(row.date, perf.period)) performanceSources.add(row.source);
    }
  }
  const performanceEvidence = evidence('PERFORMANCE_COHORT', perfStatus,
    perf?.change != null ? `Variazione descrittiva della coorte ${perf.key}: ${perf.change.toFixed(1)}%.` :
      perf?.complete ? 'Campioni insufficienti per una coorte omogenea.' : 'Copertura delle finestre non verificata.',
    [...performanceSources].sort(),
    perf ? perf.recent + perf.previous : 0, perf?.period ?? null);

  const proposals: CoachProposal[] = [];
  const validity = validReference ? futureEnd : date;
  const baseAlternatives = ['Nessuna modifica: mantenere il piano attuale.', 'Rivedere manualmente obiettivo, disponibilità e contesto prima di applicare cambiamenti.'];
  if (invalid) {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:abstain:invalid`, decision: 'abstain', severity: 'review_required', title: 'Dati incoerenti: nessuna proposta',
      explanation: 'Il piano o i riferimenti contengono date, identificativi o valori in conflitto. Correggere la fonte prima di valutare adattamenti.', reason_codes: ['INPUT_INVALID_OR_CONFLICTING'], evidence: [planEvidence], change: null, alternatives: baseAlternatives, validUntil: validity }));
  } else if (!input.cycle || past.length === 0) {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:abstain:insufficient-plan`, decision: 'abstain', severity: 'caution', title: 'Informazioni insufficienti',
      explanation: 'Serve un ciclo e almeno una seduta passata valutabile per distinguere aderenza e mancanza di copertura. Nessuna seduta viene inferita dalle attività.', reason_codes: ['PLAN_OR_HISTORY_MISSING'], evidence: [planEvidence, loadEvidence, recoveryEvidence, performanceEvidence], change: null, alternatives: baseAlternatives, validUntil: validity }));
  } else if (uncertain > 0) {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:abstain:coverage`, decision: 'abstain', severity: 'caution', title: 'Copertura insufficiente per valutare il piano',
      explanation: 'Una seduta senza attività non viene classificata come saltata se la copertura del giorno non è verificata. Completa o riconcilia i dati prima di adattare il piano.', reason_codes: ['ACTIVITY_COVERAGE_INCOMPLETE'], evidence: [planEvidence, loadEvidence, recoveryEvidence], change: null, alternatives: baseAlternatives, validUntil: validity }));
  } else if (input.goal?.kind === 'race' && input.goal.targetDate && input.goal.targetDate >= date && input.goal.targetDate <= futureEnd) {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:abstain:event:${input.goal.id}:${input.goal.targetDate}`, decision: 'abstain', severity: 'caution', title: 'Gara nell’orizzonte di valutazione',
      explanation: 'La gara indicata è entro i prossimi sette giorni. Questo MVP non dispone di regole specifiche di tapering o post-gara: non modifica sedute vicino all’evento e richiede revisione umana.', reason_codes: ['GOAL_EVENT_WITHIN_HORIZON', 'EVENT_CONTEXT_UNMODELED'], evidence: [planEvidence, loadEvidence, recoveryEvidence, goalEvidence], change: null, alternatives: ['Confermare il piano gara e il recupero con atleta/coach.'], validUntil: validity }));
  } else if (recoveryPattern.qualified && future.some(w=>w.kind==='quality')) {
    const before=future.find(w=>w.kind==='quality')!;
    const after:PlannedWorkout={...before,title:`${before.title} · versione facile proposta`,kind:'easy',intensity:'unspecified'};
    proposals.push(proposal({id:`gch-coach-recovery/0.1.0:modify:${before.id}:${before.date}`,decision:'modify',severity:'caution',title:'Rivedere una seduta intensa per il recupero',
      explanation:`In ${recoveryPattern.days} delle ultime 5 giornate complete, almeno due misure si sono collocate oltre la variabilità abituale individuale; servono almeno 14 campioni precedenti per metrica. Proposta: rendere facile una sola seduta futura di qualità. È un controllo statistico descrittivo, non una valutazione clinica; rivedi anche sonno, malessere e carico percepito prima di decidere.`,
      reason_codes:['PERSISTENT_MULTI_METRIC_RECOVERY_DEVIATION','PERSONAL_DISTRIBUTION_OUTLIER','HUMAN_REVIEW_REQUIRED'],evidence:[planEvidence,loadEvidence,recoveryEvidence],change:{before,after},alternatives:baseAlternatives,validUntil:validity}));
  } else if (executionReviews.filter(item=>item.date>=shift(date,-28)&&['TEMPO','LACTATE_THRESHOLD','VO2MAX','SPEED'].includes((item.garminLabel??'').toUpperCase())&&(item.plannedKind==='easy'||item.plannedKind==='long')).length>=2 && future.some(w=>w.kind==='quality')) {
    const affected=executionReviews.filter(item=>item.date>=shift(date,-28)&&['TEMPO','LACTATE_THRESHOLD','VO2MAX','SPEED'].includes((item.garminLabel??'').toUpperCase())&&(item.plannedKind==='easy'||item.plannedKind==='long'));
    const before=future.find(w=>w.kind==='quality')!;
    const after:PlannedWorkout={...before,title:`${before.title} · versione facile proposta`,kind:'easy',intensity:'unspecified'};
    proposals.push(proposal({id:`${COACHING_RULESET_VERSION}:modify:${before.id}:${before.date}`,decision:'modify',severity:'caution',title:'Rivedere una seduta intensa futura',
      explanation:`In ${affected.length} sedute collegate negli ultimi 28 giorni Garmin ha riportato etichette di sforzo elevate rispetto alle sedute facili/lunghe previste. Le etichette non dimostrano da sole fatica o intensità percepita. Proposta: rimuovere i blocchi di qualità da una seduta futura e mantenerla facile; nessun allenamento passato viene modificato.`,
      reason_codes:['REPEATED_GARMIN_CLASSIFICATION_DIFFERENCE','HUMAN_REVIEW_REQUIRED'],evidence:[planEvidence,loadEvidence,recoveryEvidence],change:{before,after},alternatives:baseAlternatives,validUntil:validity}));
  } else if (missed.length >= rules.reviewAfterVerifiedMisses && future.some(w => w.kind === 'quality')) {
    const before = future.find(w => w.kind === 'quality')!;
    const after: PlannedWorkout = { ...before, title: `${before.title} · versione facile proposta`, kind: 'easy', intensity: 'unspecified' };
    const returnAfterBreak=missed.length>=3;
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:modify:${before.id}:${before.date}`, decision: 'modify', severity: 'caution', title: returnAfterBreak?'Ripresa prudente dopo un’interruzione':'Rivedere una seduta futura',
      explanation: `${skippedExplicit.length} sedute risultano segnate come saltate e ${missed.length-skippedExplicit.length} non hanno un’attività in giorni con copertura verificata. Proposta: convertire una sola seduta futura di qualità in facile${returnAfterBreak?' come rientro graduale dopo più sedute senza allenamento':''}. Non recuperare né accumulare il volume perso; la modifica richiede approvazione.`, reason_codes: [returnAfterBreak?'RETURN_AFTER_VERIFIED_BREAK':'REPEATED_VERIFIED_PLAN_DEVIATION', 'NO_AUTOMATIC_CATCH_UP'], evidence: [planEvidence, loadEvidence, recoveryEvidence, performanceEvidence], change: { before, after }, alternatives: baseAlternatives, validUntil: validity }));
  } else if (missed.length > 0 && future.some(w => w.kind === 'quality')) {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:maintain:single-deviation:${input.cycle.id}:${date}`, decision: 'maintain', severity: 'info', title: 'Una seduta non svolta: mantieni il calendario',
      explanation: 'La seduta è stata segnata come saltata oppure manca un’attività in una giornata con copertura completa. Una singola assenza non viene recuperata né usata per cambiare il piano: prosegui con la prossima seduta prevista.', reason_codes: ['SINGLE_VERIFIED_DEVIATION', 'NO_AUTOMATIC_CATCH_UP'], evidence: [planEvidence, loadEvidence], change: null, alternatives: ['Mantieni la prossima seduta prevista.', 'Se l’assenza dipende da indisponibilità o da una condizione persistente, aggiorna i vincoli e richiedi una nuova revisione.'], validUntil: validity }));
  } else if (missed.length > 0) {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:abstain:verified-deviation`, decision: 'abstain', severity: 'info', title: 'Scostamento verificato: nessun recupero automatico',
      explanation: `Sono state rilevate ${missed.length} sedute saltate o senza attività in giorni coperti, ma non c’è una seduta intensa eleggibile nell’orizzonte. Il Coach non accumula né riprogramma sedute in automatico.`, reason_codes: ['VERIFIED_DEVIATION_NO_ELIGIBLE_TARGET', 'NO_AUTOMATIC_CATCH_UP'], evidence: [planEvidence, loadEvidence], change: null, alternatives: baseAlternatives, validUntil: validity }));
  } else {
    proposals.push(proposal({ id: `${COACHING_RULESET_VERSION}:maintain:${input.cycle.id}:${date}`, decision: 'maintain', severity: 'info', title: 'Nessuna modifica consigliata',
      explanation: 'Le sedute passate valutabili risultano associate esplicitamente ad attività e la copertura è completa. Mantieni il piano corrente; il contesto recovery non viene interpretato come diagnosi.', reason_codes: ['PLAN_ADHERENCE_OBSERVED', 'NO_CHANGE_REQUIRED'], evidence: [planEvidence, loadEvidence, recoveryEvidence, performanceEvidence], change: null, alternatives: ['Continuare il monitoraggio alla prossima sincronizzazione.'], validUntil: validity }));
  }
  for (const item of proposals) item.evidence.push(goalEvidence);

  const status: EvidenceStatus = invalid ? 'invalid' : uncertain ? 'partial' : !input.cycle || past.length === 0 ? 'unknown' : 'available';
  return { algorithmVersion: COACHING_RULESET_VERSION, referenceDate: date, status,
    rulesApplied: rules,
    situation: proposals[0].explanation,
    sessions: { eligible: past.length, completed: matched.length, missedVerified: missed.length, skippedExplicit: skippedExplicit.length, uncertain },
    runningLoad: load,
    performance: { status: perfStatus, changePercent: perf?.change ?? null, recentSamples: perf?.recent ?? 0, priorSamples: perf?.previous ?? 0 },
    recovery: recoverySignals, executionReviews, proposals, limitations: [
      'Obiettivo e piano sono input espliciti effimeri; non sono collegati a Planning persistente.',
      'Solo plannedWorkoutId collega un’attività a una seduta; la coincidenza di data non prova l’associazione.',
      'Le regole descrivono aderenza e calendario, non fatica, rischio o diagnosi. La soglia di revisione è configurabile e non clinica.',
      'Le misure Garmin restano descrittive; segnali discordanti o senza baseline non producono score né prescrizioni e non determinano da sole una modifica.',
      'Accettazione e rifiuto sono simulazioni client: nessun dato o piano viene scritto.'
    ] };
}
