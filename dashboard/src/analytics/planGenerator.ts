import { isRun, validDate } from './dates.ts';
import type { Archive } from '../dataApi.ts';

export const PLAN_GENERATOR_VERSION = 'gch-plan/0.3.0';
export const WEEKDAYS = ['Lunedì', 'Martedì', 'Mercoledì', 'Giovedì', 'Venerdì', 'Sabato', 'Domenica'] as const;
export type RaceDistance = '5k' | '10k' | 'half_marathon' | 'marathon' | 'general';
export type RacePriority = 'primary' | 'preparation' | 'test';
export type GoalRace = { id: string; name: string; date: string; distance: RaceDistance; priority: RacePriority; targetTimeSeconds: number | null };
export type PreparationConfig = {
  name: string;
  goal: RaceDistance;
  startDate: string;
  mainRace: GoalRace | null;
  races: GoalRace[];
  timezone: string;
  sessionsPerWeek: number;
  availableDays: number[];
  preferredDays: number[];
  unavailableDays: number[];
  unavailablePeriods: { startDate: string; endDate: string }[];
  longRunDay: number;
  maxSessionMinutes: number | null;
  weeklyVolumeCapM: number | null;
  restrictions: string;
};
export type BaselineEvidence = {
  weeklyDistanceM: number | null;
  completeWeekCount: number;
  source: 'verified_archive' | 'athlete_reported' | 'missing';
  recentLongestRunM: number | null;
  recentLongestRunDays: number | null;
  recentLongestRunSource?: 'verified_archive' | 'athlete_reported' | 'missing';
  recoveryCoverage: 'complete' | 'partial' | 'unknown';
  observedPerformance: { distanceM: number; durationS: number; source: string } | null;
  observedRacePerformances?: { distanceM:number; durationS:number; source:string }[];
  recentRunFrequencyPerWeek?: number | null;
  weeklyVolumeRangeM?: { min: number; max: number } | null;
  consolidationWeekDistanceM?: number | null;
  continuity?: 'established' | 'limited' | 'returning_after_inactivity' | 'unknown';
  qualityTemplate?: { sourceActivityDate: string; distanceM: number; durationS: number; label: string; blocks: { type: 'warmup' | 'active' | 'recovery' | 'cooldown'; distanceM: number | null; durationS: number | null }[] } | null;
  qualitySessionsInWindow?: number;
  qualityExposureCountInWindow?: number;
  recentLongRunVolumeShare?: number | null;
};
export type PlannedBlock = { label: 'easy' | 'long' | 'quality' | 'race' | 'rest'; title: string; durationMinutes: number | null; distanceM: number | null; intensity: string; instructions: string[] };
export type ProposedWorkout = { id: string; date: string; weekStart: string; type: PlannedBlock['label']; title: string; purpose: string; distanceM: number | null; durationMinutes: number | null; intensity: string; warmup: string | null; main: string; cooldown: string | null; notes: string; source: 'observed' | 'athlete_input' | 'derived'; structuredBlocks?: { type: 'warmup' | 'active' | 'recovery' | 'cooldown'; distanceM: number | null; durationS: number | null }[]; };
export type ProposedWeek = { number: number; start: string; end: string; phase: string; targetDistanceM: number | null; targetSessions: number; note: string; workouts: ProposedWorkout[] };
export type PlanValidationIssue = { code: string; message: string; field?: string };
export type GeneratedPlan = { status: 'ready' | 'needs_input' | 'invalid'; algorithmVersion: string; proposalKey: string | null; startDate: string; endDate: string; goal: RaceDistance; goalAssessment: string; warnings: string[]; missing: string[]; issues: PlanValidationIssue[]; weeks: ProposedWeek[]; };

const distanceM: Record<RaceDistance, number | null> = { '5k': 5000, '10k': 10000, half_marathon: 21097.5, marathon: 42195, general: null };
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const DAY = 86400000;
const isoDay = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? NaN : (d.getUTCDay() || 7);
};
const shift = (date: string, days: number) => {
  const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
};
const monday = (date: string) => shift(date, 1 - isoDay(date));
const finitePositive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const sortedUniqueDays = (days: number[]) => [...new Set(days)].sort((a,b) => a-b);
const stableHash = (value: string) => {
  let hash = 2166136261;
  for (let i=0; i<value.length; i++) { hash ^= value.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

export function parseGoalTime(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{1,3}:[0-5]\d(?::[0-5]\d)?$/.test(trimmed)) return null;
  const parts = trimmed.split(':').map(Number);
  const seconds = parts.length === 2 ? parts[0] * 3600 + parts[1] * 60 : parts[0] * 3600 + parts[1] * 60 + parts[2];
  return seconds > 0 ? seconds : null;
}

export function validatePreparation(config: PreparationConfig): PlanValidationIssue[] {
  const issues: PlanValidationIssue[] = [];
  if (!config.name.trim() || config.name.length > 120) issues.push({code:'NAME_INVALID', message:'Inserisci un nome del ciclo entro 120 caratteri.', field:'name'});
  if (!validDate(config.startDate)) issues.push({code:'START_DATE_INVALID', message:'La data iniziale non è valida.', field:'startDate'});
  if (!['5k','10k','half_marathon','marathon','general'].includes(config.goal)) issues.push({code:'GOAL_INVALID', message:'Obiettivo sportivo non valido.', field:'goal'});
  try { new Intl.DateTimeFormat('en', {timeZone: config.timezone}); } catch { issues.push({code:'TIMEZONE_INVALID', message:'Fuso orario IANA non valido.', field:'timezone'}); }
  if (!Number.isInteger(config.sessionsPerWeek) || config.sessionsPerWeek < 2 || config.sessionsPerWeek > 5) issues.push({code:'SESSIONS_INVALID', message:'Scegli da 2 a 5 allenamenti settimanali.', field:'sessionsPerWeek'});
  const allDays = [...config.availableDays, ...config.preferredDays, ...config.unavailableDays];
  if (allDays.some(day => !Number.isInteger(day) || day < 1 || day > 7)) issues.push({code:'WEEKDAY_INVALID', message:'I giorni devono usare la settimana ISO, da lunedì a domenica.'});
  if (new Set(config.availableDays).size !== config.availableDays.length || new Set(config.preferredDays).size !== config.preferredDays.length || new Set(config.unavailableDays).size !== config.unavailableDays.length) issues.push({code:'WEEKDAY_DUPLICATE', message:'Ogni giorno può essere selezionato una sola volta.'});
  for (const period of config.unavailablePeriods) {
    if (!validDate(period.startDate) || !validDate(period.endDate) || period.startDate > period.endDate) issues.push({code:'UNAVAILABLE_PERIOD_INVALID',message:'Un periodo di indisponibilità ha date non valide o invertite.'});
    if (validDate(period.startDate) && validDate(config.startDate) && period.endDate < config.startDate) issues.push({code:'UNAVAILABLE_PERIOD_BEFORE_START',message:'Un periodo di indisponibilità termina prima della preparazione.'});
    if (validDate(period.startDate) && validDate(period.endDate) && validDate(config.mainRace?.date ?? '') && period.startDate > config.mainRace!.date) issues.push({code:'UNAVAILABLE_PERIOD_AFTER_RACE',message:'Un periodo di indisponibilità inizia dopo la gara principale.'});
  }
  const available = new Set(config.availableDays);
  if (config.availableDays.some(day => config.unavailableDays.includes(day))) issues.push({code:'DAY_CONFLICT', message:'Un giorno non può essere sia disponibile sia indisponibile.'});
  if (config.preferredDays.some(day => !available.has(day))) issues.push({code:'PREFERENCE_UNAVAILABLE', message:'I giorni preferiti devono essere anche disponibili.'});
  if (Number.isInteger(config.sessionsPerWeek) && config.sessionsPerWeek > available.size) issues.push({code:'SESSIONS_EXCEED_DAYS', message:'Il numero di sedute supera i giorni disponibili.'});
  if (config.mainRace && (config.mainRace.distance !== config.goal || config.mainRace.priority !== 'primary')) issues.push({code:'MAIN_RACE_MISMATCH', message:'La gara principale deve corrispondere all’obiettivo selezionato.'});
  const races = [...(config.mainRace ? [config.mainRace] : []), ...config.races];
  const seen = new Set<string>();
  for (const race of races) {
    if (!idPattern.test(race.id) || !race.name.trim() || race.name.length > 160 || !validDate(race.date) || !['5k','10k','half_marathon','marathon'].includes(race.distance) || !['primary','preparation','test'].includes(race.priority)) {
      issues.push({code:'RACE_INVALID', message:'Una gara contiene campi non validi.'}); continue;
    }
    if (race.date < config.startDate) issues.push({code:'RACE_BEFORE_START', message:`La gara “${race.name}” precede l’inizio della preparazione.`});
    const key = `${race.date}:${race.id}`;
    if (seen.has(key)) issues.push({code:'RACE_DUPLICATE', message:'Una gara è stata inserita più volte.'});
    seen.add(key);
    const planningEnd=config.mainRace?.date ?? (validDate(config.startDate)?shift(config.startDate,83):'');
    if(planningEnd&&race.date>planningEnd) issues.push({code:'RACE_AFTER_PLAN',message:`La gara “${race.name}” è successiva alla fine del programma.`});
    if(config.unavailablePeriods.some(period=>validDate(period.startDate)&&validDate(period.endDate)&&race.date>=period.startDate&&race.date<=period.endDate)) issues.push({code:'RACE_DURING_UNAVAILABILITY',message:`La gara “${race.name}” cade in un periodo di indisponibilità.`});
    if (race.targetTimeSeconds !== null && (!Number.isSafeInteger(race.targetTimeSeconds) || race.targetTimeSeconds <= 0)) issues.push({code:'TARGET_TIME_INVALID', message:`Il tempo obiettivo per “${race.name}” non è valido.`});
  }
  if (new Set(races.map(race => race.date)).size !== races.length) issues.push({code:'RACE_DATE_DUPLICATE', message:'Non inserire più di una gara nella stessa data.'});
  if (new Set(races.map(race => race.id)).size !== races.length) issues.push({code:'RACE_ID_DUPLICATE', message:'Ogni gara deve avere un identificativo distinto.'});
  if (config.longRunDay < 1 || config.longRunDay > 7 || !available.has(config.longRunDay)) issues.push({code:'LONG_RUN_DAY_INVALID', message:'Il giorno del lungo deve essere disponibile.'});
  if (config.maxSessionMinutes !== null && (!Number.isInteger(config.maxSessionMinutes) || config.maxSessionMinutes < 15 || config.maxSessionMinutes > 360)) issues.push({code:'MAX_DURATION_INVALID', message:'La durata massima deve essere tra 15 e 360 minuti.'});
  if (config.weeklyVolumeCapM !== null && (!finitePositive(config.weeklyVolumeCapM) || config.weeklyVolumeCapM > 250000)) issues.push({code:'VOLUME_CAP_INVALID', message:'Il limite settimanale inserito non è valido.'});
  if (config.restrictions.length > 1000) issues.push({code:'RESTRICTIONS_TOO_LONG', message:'Il testo delle limitazioni supera 1000 caratteri.'});
  return issues;
}

function goalAssessment(config: PreparationConfig, evidence: BaselineEvidence): string {
  const race = config.mainRace;
  if (!race?.targetTimeSeconds) return 'Non è stato indicato un tempo obiettivo. Il piano non inventa un ritmo gara.';
  const comparable=evidence.observedRacePerformances?.find(item=>item.distanceM===distanceM[race.distance])??
    (evidence.observedPerformance?.distanceM===distanceM[race.distance]?evidence.observedPerformance:null);
  if (!comparable) return evidence.observedPerformance||evidence.observedRacePerformances?.length
    ? 'Sono disponibili gare osservate soltanto su distanze differenti; non viene estrapolato un tempo gara.'
    : 'Il tempo obiettivo è registrato come preferenza. Non ci sono prove comparabili sufficienti per valutarne la plausibilità.';
  if (race.targetTimeSeconds < comparable.durationS) return 'L’obiettivo è più ambizioso della prestazione osservata sulla stessa distanza. Resta invariato e richiede una revisione dell’atleta; il piano non forza ritmi più veloci.';
  return 'Il tempo obiettivo non è più veloce della prestazione osservata sulla stessa distanza. La singola prestazione non garantisce il risultato.';
}

function chooseDays(config: PreparationConfig): number[] {
  const available = sortedUniqueDays(config.availableDays);
  const preferred = config.preferredDays.filter(day => available.includes(day));
  const order = [config.longRunDay, ...preferred.filter(day => day !== config.longRunDay), ...available.filter(day => !preferred.includes(day) && day !== config.longRunDay)];
  return order.slice(0, config.sessionsPerWeek).sort((a,b)=>a-b);
}

function phaseFor(weekNumber: number, total: number, raceDistance: RaceDistance, taperStartWeek: number | null, taperReady: boolean): string {
  if (taperStartWeek !== null && weekNumber >= taperStartWeek && taperReady) return 'Avvicinamento gara · taper personalizzato';
  if (total < 6) return 'Periodo breve · revisione necessaria';
  if (weekNumber <= Math.max(2, Math.ceil(total * 0.25))) return raceDistance === 'general' ? 'Consolidamento iniziale' : 'Consolidamento';
  if (weekNumber <= Math.ceil(total * 0.55)) return 'Sviluppo ancorato allo storico';
  if (weekNumber <= Math.ceil(total * 0.85)) return raceDistance === 'general' ? 'Continuità e sviluppo' : 'Preparazione specifica';
  return raceDistance === 'general' ? 'Continuità' : 'Avvicinamento gara · revisione';
}

const TAPER_DAYS = 14;
const TAPER_VOLUME_FACTOR = 0.6; // Lower edge of the 41–60% reduction range reported by endurance taper meta-analyses.

function structuredConservativeQuality(): NonNullable<ProposedWorkout['structuredBlocks']> {
  // Low-dose talk-test session. This is a declared template, not a reconstruction
  // of missing Garmin intervals or a pace/threshold prescription.
  return [
    { type: 'warmup', distanceM: null, durationS: 480 },
    { type: 'active', distanceM: null, durationS: 180 },
    { type: 'recovery', distanceM: null, durationS: 180 },
    { type: 'active', distanceM: null, durationS: 180 },
    { type: 'cooldown', distanceM: null, durationS: 480 },
  ];
}

export function generatePlan(config: PreparationConfig, evidence: BaselineEvidence, today: string): GeneratedPlan {
  const issues = validatePreparation(config);
  if (!validDate(today)) issues.push({code:'TODAY_INVALID', message:'La data di riferimento non è valida.'});
  // Carry the plan through one explicit recovery week while retaining the race
  // date as the performance-goal deadline in Planning.
  const endDate = config.mainRace
    ? validDate(config.mainRace.date) ? shift(monday(shift(config.mainRace.date, 7)), 6) : config.mainRace.date
    : shift(config.startDate, 83);
  const warnings: string[] = [];
  const missing: string[] = [];
  if (issues.length) return {status:'invalid', algorithmVersion:PLAN_GENERATOR_VERSION, proposalKey:null, startDate:config.startDate, endDate, goal:config.goal, goalAssessment:'', warnings, missing, issues, weeks:[]};
  if (!validDate(endDate) || config.startDate > endDate) return {status:'invalid', algorithmVersion:PLAN_GENERATOR_VERSION, proposalKey:null, startDate:config.startDate, endDate, goal:config.goal, goalAssessment:'', warnings, missing, issues:[{code:'PERIOD_INVALID', message:'L’intervallo della preparazione non è valido.'}], weeks:[]};
  if (evidence.recoveryCoverage !== 'complete') warnings.push('Copertura Recovery incompleta: i valori non vengono usati per aumentare l’intensità.');
  if (evidence.continuity === 'returning_after_inactivity') warnings.push('Le giornate recenti complete mostrano un’interruzione della corsa: la bozza non reintroduce lavori di qualità e richiede una ripresa concordata.');
  else if (evidence.continuity === 'unknown') warnings.push('La continuità recente non è verificabile per lacune di copertura; il Coach evita di dedurre una ripresa o una condizione stabile.');
  else if (evidence.continuity === 'limited') warnings.push('Lo storico recente è limitato: il programma mantiene il volume osservato e non deduce una capacità prestativa.');
  if (config.restrictions.trim()) warnings.push('Hai indicato limitazioni o periodi di stop: il piano richiede una revisione esplicita prima dell’approvazione.');
  const weeksOfEvidence = evidence.completeWeekCount;
  let baseM = evidence.weeklyDistanceM;
  let baseSource: ProposedWorkout['source'] = 'observed';
  if (evidence.source === 'verified_archive' && weeksOfEvidence < 3) {
    baseM = null;
    missing.push('Volume settimanale tipico: servono almeno tre settimane complete verificate oppure una stima inserita dall’atleta.');
  }
  if (baseM === null || !finitePositive(baseM)) {
    missing.push('Volume settimanale attuale in metri, se lo storico non offre tre settimane complete.');
    const unique = [...new Set(missing)];
    return {status:'needs_input', algorithmVersion:PLAN_GENERATOR_VERSION, proposalKey:null, startDate:config.startDate, endDate, goal:config.goal, goalAssessment:goalAssessment(config,evidence), warnings, missing:unique, issues:[], weeks:[]};
  }
  if (evidence.source === 'athlete_reported') { baseSource = 'athlete_input'; warnings.push('Il volume iniziale deriva dalla stima dell’atleta, non da una copertura Garmin verificata.'); }
  if (evidence.recoveryCoverage !== 'complete') warnings.push('Il programma mantiene intensità non specificate finché la copertura non consente una valutazione descrittiva affidabile.');
  const weeklyTarget = Math.min(baseM, config.weeklyVolumeCapM ?? Number.POSITIVE_INFINITY);
  if (config.weeklyVolumeCapM !== null && config.weeklyVolumeCapM < baseM) warnings.push('Il volume previsto è limitato dal tetto settimanale indicato dall’atleta.');
  const quality = evidence.qualityTemplate ?? null;
  const qualityExposureCount = evidence.qualityExposureCountInWindow ?? 0;
  const qualityWindowEligible = evidence.source === 'verified_archive' && evidence.continuity === 'established' &&
    evidence.completeWeekCount >= 6 && (evidence.recentRunFrequencyPerWeek ?? 0) >= 2 &&
    evidence.recentLongestRunDays !== null && evidence.recentLongestRunDays <= 14 &&
    evidence.weeklyVolumeRangeM !== undefined && evidence.weeklyVolumeRangeM !== null && evidence.weeklyVolumeRangeM.min > 0 &&
    evidence.weeklyVolumeRangeM.max <= evidence.weeklyVolumeRangeM.min * 2 &&
    qualityExposureCount >= 2 && config.sessionsPerWeek >= 3 && !config.restrictions.trim();
  const structuredQualityAvailable = !quality && qualityWindowEligible;
  if (!quality && !structuredQualityAvailable) warnings.push('Seduta strutturata esclusa: mancano continuità, esposizioni recenti, copertura o stabilità sufficienti. Il piano mantiene corse facili e lunghi osservati.');
  else if (quality) warnings.push(`L’eventuale seduta di qualità riutilizza la struttura osservata il ${quality.sourceActivityDate}; l’etichetta è quella Garmin e non una soglia fisiologica verificata.`);
  else if (structuredQualityAvailable) warnings.push(`Le ${qualityExposureCount} esposizioni Garmin recenti, insieme a continuità e volume verificati, consentono solo una seduta strutturata a basso volume ogni ${Math.ceil(8 / Math.max(1, Math.min(8, qualityExposureCount)))} settimane. Intensità esclusivamente talk-test; nessun ritmo o soglia è dedotto.`);
  if (structuredQualityAvailable && evidence.weeklyVolumeRangeM && evidence.weeklyVolumeRangeM.max > evidence.weeklyVolumeRangeM.min * 1.5) warnings.push('Il volume recente è variabile: le sedute strutturate restano diradate e ancorate al volume mediano personale.');
  if((quality||structuredQualityAvailable)&&evidence.recoveryCoverage!=='complete') {
    if(structuredQualityAvailable&&evidence.recoveryCoverage==='unknown') warnings.push('Recovery senza copertura verificabile: è ammessa solo la breve struttura talk-test derivata dallo storico attività; non equivale a readiness e va omessa in caso di affaticamento o limitazioni.');
    else warnings.push('La copertura Recovery recente è parziale: le sedute di qualità restano escluse dalla bozza.');
  }
  let longRunM = evidence.recentLongestRunM;
  let longSource: ProposedWorkout['source'] = evidence.recentLongestRunSource==='athlete_reported'?'athlete_input':'observed';
  if (!finitePositive(longRunM)) {
    missing.push('Distanza del lungo recente: forniscila se non è disponibile nello storico Garmin.');
    return {status:'needs_input', algorithmVersion:PLAN_GENERATOR_VERSION, proposalKey:null, startDate:config.startDate, endDate, goal:config.goal, goalAssessment:goalAssessment(config,evidence), warnings, missing, issues:[], weeks:[]};
  }
  if (evidence.recentLongestRunDays === null || evidence.recentLongestRunDays > 30 || evidence.recoveryCoverage !== 'complete') {
    warnings.push('La massima distanza recente non ha copertura completa degli ultimi 30 giorni: il coach non aumenta il lungo.');
  }
  if (longRunM > weeklyTarget) {
    warnings.push('Lungo osservato e volume settimanale sono discordanti o troppo concentrati. Il piano non ripartisce il carico automaticamente.');
    return {status:'needs_input', algorithmVersion:PLAN_GENERATOR_VERSION, proposalKey:null, startDate:config.startDate, endDate, goal:config.goal, goalAssessment:goalAssessment(config,evidence), warnings, missing:['Conferma la distanza del lungo recente e il volume settimanale prima di generare la bozza.'], issues:[], weeks:[]};
  }
  const days = chooseDays(config);
  if (days.length !== config.sessionsPerWeek || !days.includes(config.longRunDay)) return {status:'invalid', algorithmVersion:PLAN_GENERATOR_VERSION, proposalKey:null, startDate:config.startDate, endDate, goal:config.goal, goalAssessment:'', warnings, missing, issues:[{code:'SCHEDULE_CONFLICT', message:'Non è possibile inserire le sedute richieste nei giorni disponibili.'}], weeks:[]};
  const totalWeeks = Math.ceil((Date.parse(`${endDate}T12:00:00Z`) - Date.parse(`${config.startDate}T12:00:00Z`) + DAY) / (7 * DAY));
  if (totalWeeks > 52) warnings.push('La preparazione supera un anno: il programma è suddiviso per settimane ma richiede revisioni periodiche prima dell’uso.');
  const race = config.mainRace;
  const taperReady = !!race && totalWeeks >= 8 && evidence.source === 'verified_archive' && evidence.continuity === 'established' &&
    evidence.completeWeekCount >= 8 && evidence.recoveryCoverage === 'complete' &&
    evidence.recentLongestRunDays !== null && evidence.recentLongestRunDays <= 14 &&
    finitePositive(evidence.recentLongRunVolumeShare) && evidence.recentLongRunVolumeShare! < 1 && !config.restrictions.trim();
  const taperStartDate = race && race.date >= shift(today,TAPER_DAYS) && taperReady ? shift(race.date, -(TAPER_DAYS-1)) : null;
  const taperStartWeek = taperStartDate ? Math.max(1, Math.ceil((Date.parse(`${taperStartDate}T12:00:00Z`) - Date.parse(`${config.startDate}T12:00:00Z`)) / (7*DAY)) + 1) : null;
  if (race && race.date >= shift(today,TAPER_DAYS) && !taperReady) warnings.push('Taper non applicato: serve una baseline individuale completa (8 settimane), lungo recente, quota abituale del lungo, continuità e Recovery completi; richiedi revisione atleta/coach.');
  if (race && race.date < shift(today,TAPER_DAYS)) warnings.push('Meno di 14 giorni alla gara: nessun taper o lavoro di qualità viene ricostruito senza una baseline specifica attendibile.');
  const races = [...(config.mainRace ? [config.mainRace] : []), ...config.races].sort((a,b)=>a.date.localeCompare(b.date));
  const weeks: ProposedWeek[] = [];
  let date = config.startDate;
  let weekNumber = 1;
  while (date <= endDate) {
    const weekStart = monday(date);
    const weekEnd = shift(weekStart, 6);
    const activeStart = date;
    const activeEnd = weekEnd < endDate ? weekEnd : endDate;
    const postRaceRecovery=!!race&&activeStart>race.date;
    const weekRaces = races.filter(item => item.date >= activeStart && item.date <= activeEnd);
    const raceDistanceWeek = weekRaces.reduce((sum,r)=>sum+(distanceM[r.distance]??0),0);
    const trainingSlots=Math.max(0,config.sessionsPerWeek-weekRaces.length);
    const raceDates=new Set(weekRaces.map(item=>item.date));
    const weekDayOrder=[...new Set([config.longRunDay,...config.preferredDays,...days,...config.availableDays])];
    const weekDays=postRaceRecovery?[]:weekDayOrder.map(day=>({day,date:shift(activeStart,(day-isoDay(activeStart)+7)%7)}))
      .filter(item=>item.date>=activeStart&&item.date<=activeEnd&&!raceDates.has(item.date)&&
        (!race||item.date<=race.date)&&
        !config.unavailablePeriods.some(period=>item.date>=period.startDate&&item.date<=period.endDate))
      .slice(0,trainingSlots);
    if(!postRaceRecovery&&weekDays.length<trainingSlots&&!weekRaces.some(item=>item.id===race?.id))warnings.push(`Settimana ${weekNumber}: disponibilità e gare consentono ${weekDays.length+weekRaces.length} sedute invece delle ${config.sessionsPerWeek} richieste; il calendario non accumula sedute.`);
    const taper = !postRaceRecovery&&taperStartWeek!==null&&weekNumber>=taperStartWeek;
    const consolidationCandidate=evidence.source==='verified_archive'&&evidence.completeWeekCount>=6&&evidence.consolidationWeekDistanceM!=null&&weekNumber%4===0&&!taper&&weekRaces.length===0;
    const consolidation=consolidationCandidate&&evidence.consolidationWeekDistanceM!>=longRunM;
    const phase=postRaceRecovery?'Recupero post-gara · rivalutazione atleta':taper?phaseFor(weekNumber,totalWeeks,config.goal,taperStartWeek,taperReady):consolidation?'Consolidamento · volume storico personale':phaseFor(weekNumber,totalWeeks,config.goal,taperStartWeek,taperReady);
    // Consolidation uses the athlete's own lower-quartile complete-week volume
    // after three ordinary weeks. It is omitted if that evidence cannot contain
    // the already observed long run; no generic percentage is applied.
    const targetWeek = postRaceRecovery?0:taper ? Math.round(weeklyTarget*TAPER_VOLUME_FACTOR) : consolidation ? Math.min(weeklyTarget,evidence.consolidationWeekDistanceM!) : weeklyTarget;
    const recoveryAllowsQuality=evidence.recoveryCoverage==='complete'||(structuredQualityAvailable&&evidence.recoveryCoverage==='unknown');
    const qualityEligible=!postRaceRecovery&&(quality||structuredQualityAvailable)&&config.sessionsPerWeek>=3&&recoveryAllowsQuality&&(!taper||taperReady)&&!consolidation&&weekRaces.length===0;
    const availableTrainingVolume = Math.max(0, targetWeek - raceDistanceWeek);
    const nonRaceDays = weekDays;
    const longDate = (nonRaceDays.find(item => item.day === config.longRunDay)??nonRaceDays[0])?.date ?? null;
    const otherTrainingDays = nonRaceDays.filter(item => item.day !== config.longRunDay);
    const workouts: ProposedWorkout[] = [];
    for (const event of weekRaces) {
      const target = distanceM[event.distance];
      workouts.push({id:`event:${event.id}:${event.date}`,date:event.date,weekStart,type:'race',title:event.priority==='primary'?'Gara obiettivo':event.priority==='test'?'Test gara':'Gara di preparazione',purpose:`Evento ${event.name}; priorità ${event.priority}.`,distanceM:target,durationMinutes:event.targetTimeSeconds===null?null:Math.round(event.targetTimeSeconds/60),intensity:'Non prescritta',warmup:null,main:`Distanza evento ${target} m; il tempo indicato resta un obiettivo, non un ritmo prescritto.`,cooldown:null,notes:'Gara inserita dall’atleta; nessuna seduta viene collegata automaticamente a Garmin.',source:'athlete_input'});
    }
    if (longDate) {
      const observedLongShare=evidence.recentLongRunVolumeShare;
      const d = taper && finitePositive(observedLongShare) ? Math.min(longRunM,Math.floor(targetWeek*observedLongShare)) : longRunM;
      if (d > 0) workouts.push({id:`plan:${weekNumber}:${longDate}:long`,date:longDate,weekStart,type:'long',title:'Corsa lunga facile',purpose:'Continuità aerobica sulla distanza già osservata.',distanceM:Math.round(d),durationMinutes:null, intensity:'Facile · ritmo o zona non prescritti',warmup:'Avvio progressivo, senza target di ritmo.',main:`Corsa continua fino a ${Math.round(d)} m; riduci o interrompi se non rispecchia le tue condizioni.` ,cooldown:'Defaticamento facile.',notes:'Distanza ancorata al massimo recente; nessun incremento automatico del lungo.',source:longSource});
    }
    const otherTarget = Math.max(0, availableTrainingVolume - (longDate ? longRunM : 0));
    const dayGap = (a: string,b: string) => { const delta=Math.abs((Date.parse(`${a}T12:00:00Z`)-Date.parse(`${b}T12:00:00Z`))/DAY); return Math.min(delta,7-delta); };
    // Frequency is bounded by the count observed in the most recent eight complete
    // weeks. It is not a physiological percentage and never increases exposure.
    const observedQualityCount=quality?evidence.qualitySessionsInWindow??1:qualityExposureCount;
    const qualityCadence = qualityEligible ? Math.ceil(8 / Math.max(1, Math.min(8, observedQualityCount))) : Infinity;
    const qualityDay = qualityEligible && weekNumber % qualityCadence === 0
      ? otherTrainingDays.find(item => dayGap(item.date, longDate ?? item.date) >= 2 && otherTarget>0 && (!quality || quality.distanceM <= otherTarget)) ?? null
      : null;
    const qualityDistance = qualityDay ? quality?.distanceM ?? otherTarget / Math.max(1,otherTrainingDays.length) : 0;
    const easyDayCount=otherTrainingDays.length-(qualityDay?1:0);
    const each = easyDayCount>0 ? Math.max(0, otherTarget - qualityDistance) / easyDayCount : 0;
    otherTrainingDays.forEach(item=>{
      if (qualityDay?.date === item.date && quality) {
        const active=quality.blocks.filter(block=>block.type==='active').length;
        workouts.push({id:`plan:${weekNumber}:${item.date}:quality`,date:item.date,weekStart,type:'quality',title:'Qualità strutturata · modello Garmin osservato',purpose:'Ripetizione prudente di una struttura recente effettivamente svolta; non è una prescrizione di ritmo.',distanceM:quality.distanceM,durationMinutes:Math.round(quality.durationS/60),intensity:`Classificazione Garmin: ${quality.label} · intensità personale non verificata`,warmup:'Riscaldamento secondo i blocchi osservati.',main:`Struttura osservata: ${active} blocchi attivi con recuperi registrati. Segui solo i dettagli qui sotto; interrompi se non coerente con le tue condizioni.`,cooldown:'Defaticamento secondo i blocchi osservati.',notes:`Modello Garmin del ${quality.sourceActivityDate}; nessuna intensità numerica è stata dedotta.`,source:'observed',structuredBlocks:quality.blocks});
        return;
      }
      if (qualityDay?.date === item.date && structuredQualityAvailable) {
        const distance=Math.round(qualityDistance);
        const blocks=structuredConservativeQuality();
        workouts.push({id:`plan:${weekNumber}:${item.date}:quality`,date:item.date,weekStart,type:'quality',title:'Qualità strutturata · talk test',purpose:'Una breve esposizione controllata, consentita solo da continuità e carico recente verificati.',distanceM:distance,durationMinutes:null,intensity:'Moderato e controllato · deve restare possibile parlare in frasi brevi',warmup:'8 minuti facili, aumentando gradualmente.',main:'2 × 3 minuti a impegno controllato, con 3 minuti facili tra i due blocchi. Interrompi la parte attiva se il talk test non è rispettato, compaiono sintomi o la forma peggiora.',cooldown:'8 minuti facili.',notes:`Schema prudenziale gch-low-dose-talk-test/1: ${qualityExposureCount} esposizioni recenti verificate; non ricostruisce workout Garmin e non prescrive ritmo o frequenza cardiaca. Al massimo una seduta di qualità per la cadenza ricavata dalle esposizioni, mai in settimane di consolidamento.`,source:'derived',structuredBlocks:blocks});
        return;
      }
      if (each <= 0) return;
      const title = 'Corsa facile';
      const distance = Math.round(each);
      workouts.push({id:`plan:${weekNumber}:${item.date}:easy`,date:item.date,weekStart,type:'easy',title,purpose:'Mantenere continuita senza intensita dedotta.',distanceM:distance,durationMinutes:null,intensity:'Facile - ritmo o zona non prescritti',warmup:'Avvio progressivo, senza target di ritmo.',main:`Corsa facile fino a circa ${distance} m, adattando la durata alle tue condizioni.`,cooldown:'Defaticamento facile.',notes:config.maxSessionMinutes===null?'Durata non stimata: manca un ritmo verificato per convertirla.':`La durata effettiva non e prescritta; rispetta il limite atleta di ${config.maxSessionMinutes} minuti.`,source:baseSource});
    });
    workouts.sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
    for (let dayDate=activeStart; dayDate<=activeEnd; dayDate=shift(dayDate,1)) {
      if (workouts.some(workout=>workout.date===dayDate)) continue;
      const unavailable=config.unavailablePeriods.some(period=>dayDate>=period.startDate&&dayDate<=period.endDate);
      workouts.push({id:`plan:${weekNumber}:${dayDate}:rest`,date:dayDate,weekStart,type:'rest',title:unavailable?'Indisponibilità programmata':postRaceRecovery?'Recupero post-gara':'Riposo',purpose:unavailable?'Periodo di indisponibilità indicato dall’atleta.':postRaceRecovery?'Settimana senza corse programmate dopo la gara; rivaluta il rientro in base alle condizioni individuali.':'Recupero previsto dal calendario.',distanceM:null,durationMinutes:null,intensity:'Riposo',warmup:null,main:unavailable?'Nessun allenamento pianificato.':postRaceRecovery?'Nessuna corsa pianificata in questa settimana.':'Nessuna seduta prevista.',cooldown:null,notes:postRaceRecovery?'Recupero conservativo: il programma non prescrive un rientro automatico né interpreta sintomi o metriche.':'Il riposo non è un allenamento mancato e non genera sedute da recuperare.',source:'athlete_input'});
    }
    workouts.sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
    const sum = workouts.reduce((n,w)=>n+(w.distanceM??0),0);
    const trainingCount=workouts.filter(w=>w.type!=='rest').length;
    weeks.push({number:weekNumber,start:weekStart,end:activeEnd,phase,targetDistanceM:sum||null,targetSessions:trainingCount,note:postRaceRecovery?'Settimana successiva alla gara lasciata senza allenamenti di corsa; la ripresa richiede una nuova valutazione individuale e non recupera il volume precedente.':taper?`Taper step di 14 giorni: volume obiettivo pari al 60% della baseline personale (${Math.round(weeklyTarget)} m); riferimenti: Bosquet et al. 2007 e Wang et al. 2023. Frequenza non aumentata; il lungo è scalato sulla quota abituale osservata (${Math.round((evidence.recentLongRunVolumeShare??0)*100)}%). Strategia generale da approvare e rivedere con l’atleta.`:consolidation?`Settimana di consolidamento limitata al volume storico personale (${Math.round(targetWeek)} m), senza qualità. Nessuna percentuale standard.`:`Fase ${phase.toLowerCase()}; volume settimanale ancorato allo storico (${Math.round(weeklyTarget)} m), senza progressione forzata; qualità solo se criteri individuali superati.`,workouts});
    date = shift(activeEnd,1); weekNumber++;
  }
  const perSessionCeiling = evidence.recentLongestRunM;
  if (perSessionCeiling !== null && weeks.some(week => week.workouts.some(workout => workout.type !== 'race' && workout.distanceM !== null && workout.distanceM > perSessionCeiling))) {
    warnings.push('La ripartizione proposta supera la distanza massima osservata negli ultimi 30 giorni. Il piano si astiene: rivedi frequenza o volume con l’atleta.');
    return {status:'needs_input',algorithmVersion:PLAN_GENERATOR_VERSION,proposalKey:null,startDate:config.startDate,endDate,goal:config.goal,goalAssessment:goalAssessment(config,evidence),warnings,missing:['Rivedi il volume settimanale o aggiungi giorni di allenamento: la proposta supera la massima distanza recente per singola seduta.'],issues:[],weeks:[]};
  }
  if (evidence.source === 'verified_archive' && evidence.completeWeekCount < 6) warnings.push('Storico inferiore a sei settimane complete: volume mantenuto sul valore osservato; la capacità di preparazione non è inferibile.');
  if (race && race.date < shift(today, 42)) warnings.push('Meno di sei settimane alla gara: la bozza non può attestare una preparazione adeguata; richiede revisione dell’atleta.');
  // Keep the SQL-pinned identifier format/version, but isolate newly generated
  // calendar semantics from already stored proposals that ended on race day.
  const canonical = JSON.stringify({v:PLAN_GENERATOR_VERSION,calendarPolicy:'post-race-recovery-week/1',config:{...config,races:[...config.races].sort((a,b)=>a.date.localeCompare(b.date))},evidence});
  const proposalKey = `${PLAN_GENERATOR_VERSION}:${stableHash(canonical)}:${stableHash(canonical.split('').reverse().join(''))}`;
  return {status:'ready',algorithmVersion:PLAN_GENERATOR_VERSION,proposalKey,startDate:config.startDate,endDate,goal:config.goal,goalAssessment:goalAssessment(config,evidence),warnings,missing:[],issues:[],weeks};
}


const median = (values: number[]) => {
  const sorted = [...values].sort((a,b)=>a-b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const coveredAttempt = (archive: Archive, date: string, source: string) => archive.coverage.some(row =>
  row.date === date && row.source === source && (row.attempt_state === 'success_with_data' || row.attempt_state === 'success_empty'));

/** Derives only verified complete-week facts; a missing coverage row never means a rest day. */
export function extractBaselineEvidence(archive: Archive, today: string, reportedWeeklyDistanceM: number | null = null,
  reportedLongestRunM: number | null = null): BaselineEvidence {
  if (!validDate(today)) return {weeklyDistanceM:null,completeWeekCount:0,source:'missing',recentLongestRunM:null,recentLongestRunDays:null,recoveryCoverage:'unknown',observedPerformance:null};
  const coveredDates = new Set(archive.coverage.filter(row => row.source === 'activities' &&
    (row.attempt_state === 'success_with_data' || row.attempt_state === 'success_empty')).map(row => row.date));
  const fullWeeks: string[] = [];
  for (let offset = 7; offset <= 91; offset += 7) {
    const weekStart = monday(shift(today, -offset));
    const weekEnd = shift(weekStart, 6);
    if (weekEnd >= today || fullWeeks.includes(weekStart)) continue;
    if (Array.from({length:7},(_,i)=>shift(weekStart,i)).every(day=>coveredDates.has(day))) fullWeeks.push(weekStart);
    if (fullWeeks.length >= 12) break;
  }
  fullWeeks.sort((a,b)=>b.localeCompare(a));
  const recentCompleteDays=Array.from({length:28},(_,i)=>shift(today,-28+i));
  const recentCoverageComplete=recentCompleteDays.every(day=>coveredDates.has(day));
  const recentRunCount=archive.activities.filter(activity=>isRun(activity)&&activity.distance_m!==null&&activity.distance_m>0&&activity.date>=shift(today,-28)&&activity.date<=today).length;
  const continuity: BaselineEvidence['continuity']=!recentCoverageComplete?'unknown':recentRunCount===0?'returning_after_inactivity':fullWeeks.length<3?'limited':recentRunCount<4?'limited':'established';
  const weekDistances = fullWeeks.slice(0,6).map(weekStart => {
    const weekEnd = shift(weekStart,6);
    return archive.activities.filter(activity => isRun(activity) && activity.date >= weekStart && activity.date <= weekEnd)
      .reduce((sum,activity)=>sum+(activity.distance_m ?? 0),0);
  });
  const sortedRecentVolumes=[...weekDistances].sort((a,b)=>a-b);
  const consolidationWeekDistanceM=sortedRecentVolumes.length>=6?sortedRecentVolumes[Math.floor((sortedRecentVolumes.length-1)*0.25)]:null;
  const longShares=weekDistances.map((distance,index)=>{
    if(distance<=0)return null;
    const weekStart=fullWeeks[index];const weekEnd=shift(weekStart,6);
    const longest=archive.activities.filter(activity=>isRun(activity)&&activity.date>=weekStart&&activity.date<=weekEnd)
      .reduce((max,activity)=>Math.max(max,activity.distance_m??0),0);
    return longest>0?longest/distance:null;
  }).filter((value):value is number=>value!==null);
  const archiveWeekly = fullWeeks.length >= 3 && weekDistances.length >= 3 ? median(weekDistances) : null;
  const reported = reportedWeeklyDistanceM && reportedWeeklyDistanceM > 0 ? reportedWeeklyDistanceM : null;
  const source: BaselineEvidence['source'] = continuity==='returning_after_inactivity' ? (reported?'athlete_reported':'missing') : archiveWeekly !== null ? 'verified_archive' : reported ? 'athlete_reported' : 'missing';
  const weeklyDistanceM = continuity==='returning_after_inactivity' ? reported : archiveWeekly ?? reported;
  const runRows = archive.activities.filter(activity => isRun(activity) && activity.distance_m !== null && activity.distance_m > 0 && activity.date <= today);
  const recentStart = shift(today,-30);
  const recentRuns = runRows.filter(activity=>activity.date >= recentStart);
  const allRecentDaysCovered = Array.from({length:30},(_,i)=>shift(recentStart,i)).every(day=>coveredDates.has(day));
  const recentLongestRunM = allRecentDaysCovered && recentRuns.length ? Math.max(...recentRuns.map(row=>row.distance_m!)) : reportedLongestRunM;
  const recentLongestRunSource: BaselineEvidence['recentLongestRunSource']=allRecentDaysCovered&&recentRuns.length?'verified_archive':reportedLongestRunM?'athlete_reported':'missing';
  const longestDate = allRecentDaysCovered ? recentRuns.find(row=>row.distance_m===recentLongestRunM)?.date ?? null : null;
  const recoverySources = ['sleep','hrv','body_battery','stress','daily_summary'];
  const recoveryDays = Array.from({length:7},(_,i)=>shift(today,-7+i));
  const recoveryCoverage: BaselineEvidence['recoveryCoverage'] = recoveryDays.every(day=>recoverySources.every(sourceName=>coveredAttempt(archive,day,sourceName)))
    ? 'complete' : archive.coverage.some(row=>recoverySources.includes(row.source)) ? 'partial' : 'unknown';
  const performanceCandidates = runRows.filter(row => row.date >= shift(today,-90) && coveredDates.has(row.date) && row.distance_m !== null && row.duration_s !== null && row.duration_s > 0 && row.event_type?.toLowerCase() === 'race')
    .sort((a,b)=>b.date.localeCompare(a.date)||((b.distance_m??0)-(a.distance_m??0)));
  const observedRacePerformances=performanceCandidates.map(row=>({distanceM:row.distance_m!,durationS:row.duration_s!,source:`attività Garmin classificata gara · ${row.date}`}));
  const observedPerformance = observedRacePerformances[0]??null;
  const recentWeeks=weekDistances.length?weekDistances.slice(0,Math.min(6,weekDistances.length)) : [];
  const eightWeekStart=shift(today,-56);
  const qualityActivities=runRows.filter(row=>row.date>=eightWeekStart && row.training_effect_label && ['TEMPO','LACTATE_THRESHOLD','VO2MAX'].includes(row.training_effect_label.toUpperCase()) &&
    Array.isArray(row.workout_splits) && row.workout_splits.filter(split=>split.type==='INTERVAL_ACTIVE'&&split.duration_s!==null&&split.duration_s>0).length>=2 &&
    row.workout_splits.some(split=>split.type==='INTERVAL_RECOVERY'&&split.duration_s!==null&&split.duration_s>0) && row.duration_s!==null && row.distance_m!==null)
    .sort((a,b)=>b.date.localeCompare(a.date));
  const qualityExposureActivities=runRows.filter(row=>row.date>=eightWeekStart&&row.training_effect_label&&['TEMPO','LACTATE_THRESHOLD','VO2MAX','SPEED'].includes(row.training_effect_label.toUpperCase())&&row.distance_m!==null&&row.duration_s!==null&&row.duration_s>0);
  const qualityWindowComplete=Array.from({length:56},(_,i)=>shift(eightWeekStart,i)).every(day=>coveredDates.has(day));
  const qualityRow=qualityWindowComplete&&continuity==='established'?qualityActivities[0]:undefined;
  const qualityTemplate=qualityRow?{sourceActivityDate:qualityRow.date,distanceM:qualityRow.distance_m!,durationS:qualityRow.duration_s!,label:qualityRow.training_effect_label!,blocks:qualityRow.workout_splits!.filter(split=>['INTERVAL_WARMUP','INTERVAL_ACTIVE','INTERVAL_RECOVERY','INTERVAL_REST','INTERVAL_COOLDOWN'].includes(split.type)&&((split.duration_s??0)>0||(split.distance_m??0)>0)).map(split=>({type:(split.type==='INTERVAL_WARMUP'?'warmup':split.type==='INTERVAL_COOLDOWN'?'cooldown':split.type==='INTERVAL_ACTIVE'?'active':'recovery') as 'warmup'|'active'|'recovery'|'cooldown',distanceM:split.distance_m,durationS:split.duration_s}))}:null;
  return {weeklyDistanceM,completeWeekCount:fullWeeks.length,source,recentLongestRunM,recentLongestRunSource,recentLongestRunDays:longestDate ? Math.max(0,Math.floor((Date.parse(`${today}T12:00:00Z`)-Date.parse(`${longestDate}T12:00:00Z`))/DAY)) : null,
    recoveryCoverage,
    observedPerformance,observedRacePerformances,recentRunFrequencyPerWeek:recentCoverageComplete?recentRunCount/4:null,
    weeklyVolumeRangeM:recentWeeks.length?{min:Math.min(...recentWeeks),max:Math.max(...recentWeeks)}:null,
    consolidationWeekDistanceM,
    continuity,qualityTemplate,qualitySessionsInWindow:qualityWindowComplete?qualityActivities.length:0,
    qualityExposureCountInWindow:qualityWindowComplete&&continuity==='established'?qualityExposureActivities.length:0,
    recentLongRunVolumeShare:longShares.length>=6?median(longShares):null};
}
