export type RpcError = { code?: string } | null;
export type PlanningRpc = (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
  PromiseLike<{ data: unknown; error: RpcError; status?: number }>;

export class PlanningError extends Error {
  readonly kind: 'conflict' | 'denied' | 'invalid' | 'unavailable' | 'request';
  constructor(kind: 'conflict' | 'denied' | 'invalid' | 'unavailable' | 'request', message: string) {
    super(message);
    this.name = 'PlanningError';
    this.kind = kind;
  }
}

export type Cycle = { id: string; name: string; start_date: string; end_date: string; timezone: string; status: string; revision: string };
export type WorkoutSpec = {version:'gch-workout-spec/1'; provenance:string; blocks:{type:'warmup'|'active'|'recovery'|'cooldown';distanceM:number|null;durationS:number|null}[]};
export type Session = { id: string; cycle_id: string | null; week_start: string | null; session_date: string; sport: string; session_type: string; title: string; description: string | null; notes: string | null; target_distance_m: string | null; target_duration_s: string | null; workout_spec?: WorkoutSpec|null; status: 'planned' | 'completed' | 'skipped' | 'cancelled'; completion_kind: string | null; revision: string };
export type CyclePage = { revision: string; count: number; has_more: boolean; next_cursor: string | null; rows: Cycle[] };
export type SessionPage = { revision: string; count: number; has_more: boolean; next_cursor: string | null; rows: Session[] };
export type ActivityLink = { id: string; session_id: string; activity_id: string; link_source: string; verification_state: string; linked_at: string; revision: string };
export type DecisionRow = { id: string; proposal_id: string; cycle_id: string; session_id: string | null; decision: 'approved' | 'rejected'; algorithm_version: string; reference_date: string; valid_until: string; archive_revision: string; expected_api_revision: string; expected_cycle_revision: string; expected_session_revision: string | null; session_type_before: string | null; session_type_after: string | null; session_title_before: string | null; session_title_after: string | null; created_at: string };
export type Page<T> = { revision: string; count: number; has_more: boolean; next_cursor: string | null; rows: T[] };
export type GeneratedPlanProposal = { id: string; proposal_key: string; config: Record<string, unknown>; evidence: Record<string, unknown>; plan: Record<string, unknown>; status: 'pending'|'approved'|'rejected'; cycle_id: string|null; revision: string; created_at: string };
export type MatchSuggestion = { id:string; activity_id:string; session_id:string; session_date:string; session_title:string; target_distance_m:string; activity_date:string; activity_type:string; activity_distance_m:string; activity_duration_s:string; score_evidence:Record<string,unknown>; status:'pending' };
export type CycleGoal = { id:string; cycle_id:string|null; scope:'week'|'month'|'block'|'race'; metric:'distance'|'duration'|'sessions'|'race_time'; target:string; unit:'m'|'s'|'sessions'; direction:'at_least'|'lower_is_better'; start_date:string; end_date:string; timezone:string; event_name:string|null; status:'draft'|'active'|'completed'|'cancelled'|'archived'; revision:string };

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  return value as Record<string, unknown>;
};
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const BIGINT_MAX = 9223372036854775807n;
const revision = (value: unknown): value is string => text(value) && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BIGINT_MAX;
const positiveRevision = (value: unknown): value is string => revision(value) && value !== '0';
const uuid = (value: unknown) => text(value) && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const date = (value: unknown): value is string => text(value) && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const nullableText = (value: unknown) => value === null || typeof value === 'string';
const decimalId = (value: unknown) => text(value) && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= BIGINT_MAX;
const decimalTarget = (value: unknown) => text(value) && /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/.test(value) && Number(value) > 0;
function parseCycle(value: unknown): Cycle {
  const r = record(value);
  const startDate = r.start_date; const endDate = r.end_date;
  if (!uuid(r.id) || !text(r.name) || r.name.length > 120 || !date(startDate) || !date(endDate) || startDate > endDate || !text(r.timezone) || r.timezone.length > 100 || !['draft', 'active', 'completed', 'cancelled', 'archived'].includes(String(r.status)) || !positiveRevision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  return r as Cycle;
}
function parseSession(value: unknown): Session {
  const r = record(value);
  if (!uuid(r.id) || !(r.cycle_id === null || uuid(r.cycle_id)) || !nullableText(r.week_start) || (r.week_start !== null && !date(r.week_start)) || !date(r.session_date) || !['running', 'cycling', 'swimming', 'strength', 'other', 'rest'].includes(String(r.sport)) || !text(r.session_type) || r.session_type.trim() !== r.session_type || r.session_type.length > 60 || !text(r.title) || r.title.trim() !== r.title || r.title.length > 160 || !nullableText(r.description) || (typeof r.description === 'string' && r.description.length > 2000) || !nullableText(r.notes) || (typeof r.notes === 'string' && r.notes.length > 2000) || !nullableText(r.target_distance_m) || !nullableText(r.target_duration_s) || !['planned', 'completed', 'skipped', 'cancelled'].includes(String(r.status)) || !nullableText(r.completion_kind) || !positiveRevision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  for (const field of ['target_distance_m', 'target_duration_s']) if (r[field] !== null && !decimalTarget(r[field])) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  if (r.workout_spec !== undefined && r.workout_spec !== null) {
    const spec=record(r.workout_spec);
    if(spec.version!=='gch-workout-spec/1'||!text(spec.provenance)||spec.provenance.length>300||!Array.isArray(spec.blocks)||spec.blocks.length<1||spec.blocks.length>40||spec.blocks.some(value=>{
      const block=record(value); const distance=block.distanceM; const duration=block.durationS;
      return !['warmup','active','recovery','cooldown'].includes(String(block.type))||
        !(distance===null||(typeof distance==='number'&&Number.isFinite(distance)&&distance>0&&distance<=100000))||
        !(duration===null||(typeof duration==='number'&&Number.isFinite(duration)&&duration>0&&duration<=86400))||(distance===null&&duration===null);
    })) throw new PlanningError('invalid','Struttura workout non valida.');
  }
  return r as Session;
}
function parsePage<T>(value: unknown, parse: (row: unknown) => T): Page<T> {
  const r = record(value);
  if (!revision(r.revision) || !Number.isSafeInteger(r.count) || Number(r.count) < 0 || typeof r.has_more !== 'boolean' || !(r.next_cursor === null || text(r.next_cursor)) || !Array.isArray(r.rows)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  return { revision: r.revision as string, count: r.count as number, has_more: r.has_more, next_cursor: r.next_cursor as string | null, rows: r.rows.map(parse) };
}
function parseLink(value: unknown): ActivityLink {
  const r = record(value);
  if (!uuid(r.id) || !uuid(r.session_id) || !decimalId(r.activity_id) || !text(r.link_source) || !text(r.verification_state) || !text(r.linked_at) || !positiveRevision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  return r as ActivityLink;
}
function parseDecision(value: unknown): DecisionRow {
  const r = record(value);
  if (!uuid(r.id) || !text(r.proposal_id) || !uuid(r.cycle_id) || !(r.session_id === null || uuid(r.session_id)) || !['approved', 'rejected'].includes(String(r.decision)) || r.algorithm_version !== 'gch-coach-rules/0.1.0' || !date(r.reference_date) || !date(r.valid_until) || !revision(r.archive_revision) || !revision(r.expected_api_revision) || !positiveRevision(r.expected_cycle_revision) || !(r.expected_session_revision === null || positiveRevision(r.expected_session_revision)) || !nullableText(r.session_type_before) || !nullableText(r.session_type_after) || !nullableText(r.session_title_before) || !nullableText(r.session_title_after) || (r.decision === 'approved' && (!r.session_type_before || !r.session_type_after || !r.session_title_before || !r.session_title_after)) || (r.decision === 'rejected' && (r.session_type_before !== null || r.session_type_after !== null || r.session_title_before !== null || r.session_title_after !== null)) || !text(r.created_at)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
  return r as DecisionRow;
}

export function createPlanningClient(rpc: PlanningRpc, parentSignal: AbortSignal, timeoutMs = 30000) {
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    parentSignal.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    let result: { data: unknown; error: RpcError; status?: number };
    try { result = await rpc(name, args, AbortSignal.any([parentSignal, timeout])); }
    catch {
      parentSignal.throwIfAborted();
      throw new PlanningError(timeout.aborted ? 'unavailable' : 'request', timeout.aborted ? 'Richiesta Planning scaduta.' : 'Richiesta Planning non riuscita.');
    }
    parentSignal.throwIfAborted();
    if (timeout.aborted) throw new PlanningError('unavailable', 'Richiesta Planning scaduta.');
    if (result.error) {
      const code = result.error.code;
      if (code === '40001') throw new PlanningError('conflict', 'Il piano è cambiato. Ricaricalo prima di continuare.');
      if (code === '42501' || result.status === 401 || result.status === 403) throw new PlanningError('denied', 'Accesso Planning negato.');
      if (code === '22023') throw new PlanningError('invalid', 'Operazione Planning non valida.');
      if (code === '23503') throw new PlanningError('unavailable', 'La risorsa richiesta non è disponibile.');
      throw new PlanningError('request', 'Richiesta Planning non riuscita.');
    }
    return result.data;
  };
  const allPages = async <T extends {id: string}>(name: string, args: Record<string, unknown>, parse: (value: unknown) => Page<T>, cursorArgument = 'p_cursor', limit = 100): Promise<Page<T>> => {
    let cursor: string | null = null;
    let snapshot: string | null = null;
    const rows: T[] = [];
    let count: number | null = null;
    const ids = new Set<string>();
    const cursors = new Set<string>();
    for (let n = 0; n < 1000; n++) {
      const page = parse(await call(name, { ...args, p_limit: limit, [cursorArgument]: cursor }));
      if (snapshot !== null && page.revision !== snapshot) throw new PlanningError('conflict', 'Il piano è cambiato durante la lettura. Ricaricalo.');
      if ((count !== null && count !== page.count) ||
          page.rows.some(row => {
            if (ids.has(row.id)) return true;
            ids.add(row.id);
            return false;
          })) {
        throw new PlanningError('invalid', 'Paginazione Planning non valida.');
      }
      snapshot = page.revision;
      count = page.count;
      rows.push(...page.rows);
      if (rows.length > count || page.has_more !== (rows.length < count) ||
          (!page.has_more && page.next_cursor !== null)) throw new PlanningError('invalid', 'Paginazione Planning incompleta.');
      if (!page.has_more) return { revision: page.revision, count, has_more: false, next_cursor: null, rows };
      if (!page.rows.length || !page.next_cursor || cursors.has(page.next_cursor)) throw new PlanningError('invalid', 'Paginazione Planning non valida.');
      cursors.add(page.next_cursor);
      cursor = page.next_cursor;
    }
    throw new PlanningError('invalid', 'Risposta Planning troppo ampia.');
  };
  return {
    listCycles: (args: Record<string, unknown> = {}) => allPages('planning_list_cycles_v1', args, value => parsePage(value, parseCycle)),
    getCycle: async (id: string) => {
      const r = record(await call('planning_get_cycle_v1', { p_id: id }));
      const cycle = parseCycle(r.cycle);
      if (!Array.isArray(r.sessions) || !Array.isArray(r.weeks) || r.sessions_has_more === true) throw new PlanningError('invalid', 'Dettaglio ciclo non valido o incompleto.');
      return { cycle, sessions: r.sessions.map(parseSession), revision: null as string | null };
    },
    listSessions: (args: Record<string, unknown> = {}) => allPages('planning_list_sessions_v1', args, value => parsePage(value, parseSession)),
    createCycle: async (args: Record<string, unknown>) => { const r = record(await call('planning_create_cycle_v1', args)); if (!revision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.'); return { revision: r.revision, cycle: parseCycle(r.cycle) }; },
    createSession: async (args: Record<string, unknown>) => { const r = record(await call('planning_create_session_v1', args)); if (!revision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.'); return { revision: r.revision, session: parseSession(r.session) }; },
    listLinks: (sessionId: string | null, revisionValue?: string) =>
      allPages('planning_list_activity_links_v1', {p_session_id: sessionId, p_expected_revision: revisionValue ?? null},
        value => parsePage(value, parseLink), 'p_after_id', 200),
    linkActivity: async (sessionId: string, activityId: string, expectedRevision: string) => {
      if (!decimalId(activityId)) throw new PlanningError('invalid', 'Identificativo attività non valido.');
      const r = record(await call('planning_link_activity_v1', { p_session_id: sessionId, p_activity_id: activityId, p_expected_revision: expectedRevision, p_confirm: true }));
      if (!revision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
      return { revision: r.revision, link: parseLink(r.link) };
    },
    unlinkActivity: async (linkId: string, expectedRevision: string) => {
      const r = record(await call('planning_unlink_activity_v1', { p_link_id: linkId, p_expected_revision: expectedRevision }));
      if (!revision(r.revision) || r.unlinked !== true || r.link_id !== linkId) throw new PlanningError('invalid', 'Risposta Planning non valida.');
      return { revision: r.revision, linkId };
    },
    listDecisions: async (expectedRevision?: string) => allPages('planning_list_coach_decisions_v1', { p_expected_revision: expectedRevision ?? null }, value => parsePage(value, parseDecision), 'p_after_id'),
    listCycleGoals: async (cycleId:string|null,expectedRevision:string):Promise<{revision:string;rows:CycleGoal[]}>=>{
      const r=record(await call('planning_list_cycle_goals_v1',{p_cycle_id:cycleId,p_expected_api_revision:expectedRevision}));
      if(!revision(r.revision)||!Array.isArray(r.rows))throw new PlanningError('invalid','Obiettivi Planning non validi.');
      const rows=r.rows.map(value=>{const row=record(value);if(!uuid(row.id)||!(row.cycle_id===null||uuid(row.cycle_id))||!['week','month','block','race'].includes(String(row.scope))||!['distance','duration','sessions','race_time'].includes(String(row.metric))||!decimalTarget(row.target)||!['m','s','sessions'].includes(String(row.unit))||!['at_least','lower_is_better'].includes(String(row.direction))||!date(row.start_date)||!date(row.end_date)||row.start_date>row.end_date||!text(row.timezone)||!nullableText(row.event_name)||!['draft','active','completed','cancelled','archived'].includes(String(row.status))||!positiveRevision(row.revision))throw new PlanningError('invalid','Obiettivo Planning non valido.');return row as CycleGoal;});
      if(rows.some(row=>row.cycle_id!==cycleId))throw new PlanningError('invalid','Obiettivo fuori dal ciclo selezionato.');
      return {revision:r.revision,rows};
    },
    recordDecision: async (args: Record<string, unknown>) => {
      const r = record(await call('planning_record_coach_decision_v1', args));
      if (!uuid(r.decision_id) || !text(r.proposal_id) || !['approved', 'rejected'].includes(String(r.decision)) || typeof r.applied !== 'boolean' || typeof r.idempotent !== 'boolean' || !revision(r.revision)) throw new PlanningError('invalid', 'Risposta Planning non valida.');
      return { id: r.decision_id, proposalId: r.proposal_id, decision: r.decision as 'approved' | 'rejected', applied: r.applied, idempotent: r.idempotent, revision: r.revision };
    },
    listGeneratedPlans: async (limit = 20): Promise<GeneratedPlanProposal[]> => {
      const r = record(await call('planning_list_generated_plans_v1', {p_limit: limit}));
      if (!Array.isArray(r.rows)) throw new PlanningError('invalid', 'Elenco proposte non valido.');
      return r.rows.map(value => {
        const row = record(value);
        if (!uuid(row.id) || !text(row.proposal_key) || !['pending','approved','rejected'].includes(String(row.status)) ||
          !(row.cycle_id === null || uuid(row.cycle_id)) || !positiveRevision(row.revision) || !text(row.created_at) ||
          !row.config || typeof row.config !== 'object' || Array.isArray(row.config) || !row.evidence || typeof row.evidence !== 'object' || Array.isArray(row.evidence) ||
          !row.plan || typeof row.plan !== 'object' || Array.isArray(row.plan)) throw new PlanningError('invalid', 'Proposta salvata non valida.');
        return row as GeneratedPlanProposal;
      });
    },
    saveGeneratedPlan: async (args: Record<string, unknown>) => {
      const r = record(await call('planning_save_generated_plan_v1', args));
      if (!uuid(r.proposal_id) || !['pending','approved','rejected'].includes(String(r.status)) || !positiveRevision(r.revision) || typeof r.idempotent !== 'boolean') throw new PlanningError('invalid', 'Risposta proposta non valida.');
      return {id:r.proposal_id, status:r.status as GeneratedPlanProposal['status'], revision:r.revision, idempotent:r.idempotent, cycleId:uuid(r.cycle_id)?r.cycle_id:null};
    },
    approveGeneratedPlan: async (id: string, expectedRevision: string) => {
      const r = record(await call('planning_approve_generated_plan_v1', {p_proposal_id:id,p_expected_revision:expectedRevision}));
      if (!uuid(r.proposal_id) || r.status !== 'approved' || !uuid(r.cycle_id) || !positiveRevision(r.revision) || typeof r.idempotent !== 'boolean') throw new PlanningError('invalid', 'Risposta approvazione non valida.');
      return {id:r.proposal_id as string, cycleId:r.cycle_id as string, revision:r.revision as string, idempotent:r.idempotent};
    },
    rejectGeneratedPlan: async (id:string,expectedRevision:string) => {
      const r=record(await call('planning_reject_generated_plan_v1',{p_proposal_id:id,p_expected_revision:expectedRevision}));
      if(!uuid(r.proposal_id)||r.status!=='rejected'||!positiveRevision(r.revision)||typeof r.idempotent!=='boolean')throw new PlanningError('invalid','Risposta rifiuto proposta non valida.');
      return {id:r.proposal_id as string,revision:r.revision as string,idempotent:r.idempotent};
    },
    listMatchSuggestions: async (expectedRevision?:string):Promise<{revision:string;rows:MatchSuggestion[]}> => {
      const r=record(await call('planning_list_activity_match_suggestions_v1',{p_limit:100,p_expected_revision:expectedRevision??null}));
      if(!revision(r.revision)||!Array.isArray(r.rows))throw new PlanningError('invalid','Elenco associazioni candidate non valido.');
      const rows=r.rows.map(value=>{const row=record(value);if(!uuid(row.id)||!decimalId(row.activity_id)||!uuid(row.session_id)||!date(row.session_date)||!text(row.session_title)||!decimalTarget(row.target_distance_m)||!date(row.activity_date)||!text(row.activity_type)||!decimalTarget(row.activity_distance_m)||!decimalTarget(row.activity_duration_s)||!['pending'].includes(String(row.status))||!row.score_evidence||typeof row.score_evidence!=='object'||Array.isArray(row.score_evidence))throw new PlanningError('invalid','Associazione candidata non valida.');return row as MatchSuggestion;});
      return {revision:r.revision,rows};
    },
    resolveMatchSuggestion: async(id:string,decision:'accepted'|'rejected',expectedRevision:string)=>{
      const r=record(await call('planning_resolve_activity_match_v1',{p_suggestion_id:id,p_decision:decision,p_expected_revision:expectedRevision}));
      if(r.status!==decision||typeof r.idempotent!=='boolean'||!revision(r.revision))throw new PlanningError('invalid','Risposta di riconciliazione non valida.');
      return {status:decision,idempotent:r.idempotent,revision:r.revision};
    },
  };
}
