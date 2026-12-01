import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Activity, CalendarPlus, Link2, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import type { Archive } from '../../dataApi.ts';
import { adaptPlanningToCoaching, applicableSessionChange } from '../../analytics/planningAdapter.ts';
import { createPlanningClient, PlanningError, type PlanningRpc, type Cycle, type Session, type ActivityLink, type DecisionRow } from '../../planning/client.ts';

type Props = { rpc: PlanningRpc; archive: Archive | null; today: string };
type State = { revision: string; cycles: Cycle[]; sessions: Session[]; links: ActivityLink[]; decisions: DecisionRow[] };
const monday = (date: string) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const safeError = (error: unknown) => error instanceof PlanningError ? error.message : 'Operazione Planning non riuscita.';

export function PlanningWorkspace({ rpc, archive, today }: Props) {
  const controllerRef = useRef<AbortController | null>(null);
  const cycleIdRef = useRef('');
  const selectedSessionIdRef = useRef('');
  const [state, setState] = useState<State | null>(null);
  const [cycleId, setCycleId] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [activityId, setActivityId] = useState('');
  const [analysisRequested, setAnalysisRequested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const reload = useCallback(async (signal: AbortSignal) => {
    const api = createPlanningClient(rpc, signal);
    const cycles = await api.listCycles({ p_limit: 100 });
    const currentId = cycleIdRef.current && cycles.rows.some(cycle => cycle.id === cycleIdRef.current) ? cycleIdRef.current : cycles.rows[0]?.id ?? '';
    let sessions: Session[] = [];
    if (currentId) {
      const sessionPage = await api.listSessions({ p_cycle_id: currentId, p_limit: 100 });
      if (sessionPage.revision !== cycles.revision) throw new PlanningError('conflict', 'Il piano è cambiato durante il caricamento. Ricaricalo.');
      sessions = sessionPage.rows;
    }
    const linksPage = await api.listLinks(null, cycles.revision);
    const decisionPage = await api.listDecisions(cycles.revision);
    const sessionIds = new Set(sessions.map(session => session.id));
    const links = linksPage.rows.filter(link => sessionIds.has(link.session_id));
    const decisions = decisionPage.rows;
    signal.throwIfAborted();
    setState({ revision: cycles.revision, cycles: cycles.rows, sessions, links, decisions });
    cycleIdRef.current = currentId; setCycleId(currentId);
    const nextSessionId = sessions.some(session => session.id === selectedSessionIdRef.current) ? selectedSessionIdRef.current : sessions[0]?.id ?? '';
    selectedSessionIdRef.current = nextSessionId; setSelectedSessionId(nextSessionId);
    setAnalysisRequested(false);
  }, [rpc]);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController(); controllerRef.current = controller;
    setBusy(true); setError(''); setMessage('');
    try { await reload(controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setError(safeError(reason)); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }, [reload]);

  useEffect(() => { void load(); return () => { controllerRef.current?.abort(); controllerRef.current = null; }; }, [load]);

  const currentCycle = state?.cycles.find(cycle => cycle.id === cycleId) ?? null;
  const currentSession = state?.sessions.find(session => session.id === selectedSessionId) ?? null;
  const analysis = currentCycle && archive ? adaptPlanningToCoaching(currentCycle, state?.sessions ?? [], state?.links ?? [], archive, today) : null;
  const applicable = analysis?.status === 'ready' ? applicableSessionChange(analysis) : null;
  const archiveActivities = archive?.activities ?? [];

  async function transact(task: (api: ReturnType<typeof createPlanningClient>) => Promise<unknown>, success: string) {
    controllerRef.current?.abort();
    const controller = new AbortController(); controllerRef.current = controller;
    const api = createPlanningClient(rpc, controller.signal);
    setBusy(true); setError(''); setMessage('');
    try { await task(api); controller.signal.throwIfAborted(); setMessage(success); await reload(controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setError(safeError(reason)); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }

  const createCycle = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const start = String(form.get('cycle_start') ?? ''); const end = String(form.get('cycle_end') ?? '');
    void transact(api => api.createCycle({ p_name: String(form.get('cycle_name') ?? ''), p_start_date: start, p_end_date: end, p_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', p_status: 'draft' }), 'Ciclo creato e ricaricato dal server.');
    event.currentTarget.reset();
  };
  const createSession = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!currentCycle) return;
    const form = new FormData(event.currentTarget); const day = String(form.get('session_date') ?? '');
    const sessionType = String(form.get('session_type') ?? '');
    const title = String(form.get('session_title') ?? '');
    const distance = String(form.get('distance_m') ?? ''); const duration = String(form.get('duration_min') ?? '');
    const typeToSport: Record<string, string> = { rest: 'rest', easy: 'running', quality: 'running', long: 'running', cross_training: 'other' };
    void transact(api => api.createSession({ p_session_date: day, p_sport: typeToSport[sessionType] ?? 'other', p_session_type: sessionType, p_title: title, p_cycle_id: currentCycle.id,
      p_week_start: monday(day), p_ordinal: 0, p_target_distance_m: distance ? Number(distance) : null,
      p_target_duration_s: duration ? Number(duration) * 60 : null, p_description: null, p_notes: null }), 'Seduta creata e ricaricata dal server.');
    event.currentTarget.reset();
  };
  const linkActivity = () => {
    if (!currentSession || !activityId || !state) return;
    const activity = archiveActivities.find(row => String(row.id) === activityId);
    if (!activity || !window.confirm(`Confermi il collegamento dell’attività del ${activity.date} alla seduta “${currentSession.title}”?`)) return;
    void transact(api => api.linkActivity(currentSession.id, activityId, state.revision), 'Attività collegata manualmente.');
  };
  const decide = (decision: 'approved' | 'rejected') => {
    if (!currentCycle || !state || analysis?.status !== 'ready' || !analysis.assessment.proposals[0]) return;
    const proposal = analysis.assessment.proposals[0];
    const target = proposal.change?.before;
    if (decision === 'approved' && !applicable) return;
    if (decision === 'rejected' && !window.confirm('Registrare il rifiuto della proposta coach?')) return;
    const targetSession = target ? state.sessions.find(session => session.id === target.id) : null;
    if (target && !targetSession) { setError('Seduta della proposta non disponibile; ricarica il piano.'); return; }
    const args = {
      p_proposal_id: proposal.id, p_cycle_id: currentCycle.id, p_expected_cycle_revision: currentCycle.revision,
      p_session_id: targetSession?.id ?? null, p_expected_session_revision: targetSession?.revision ?? null,
      p_expected_api_revision: state.revision, p_archive_revision: archive?.metadata?.revision ?? '',
      p_algorithm_version: proposal.algorithmVersion, p_reference_date: analysis.assessment.referenceDate,
      p_valid_until: proposal.validUntil, p_decision: decision,
      p_change: decision === 'approved' && applicable ? { session_type: applicable.sessionType, title: applicable.title } : null,
    };
    void transact(api => api.recordDecision(args), decision === 'approved' ? 'Proposta approvata, applicata e registrata.' : 'Rifiuto registrato.');
  };

  if (!state) return <section className="planning-live" aria-busy={busy}><p role={error ? 'alert' : 'status'}>{error || 'Caricamento Planning persistente…'}</p>{error && <button type="button" className="outline" onClick={() => void load()}>Riprova</button>}</section>;
  return <section className="planning-live" aria-label="Planning persistente">
    <header className="planning-live__head"><div><p className="eyebrow">V4.2 · PLANNING AUTENTICATO</p><h2>Piano e analisi coach</h2><p>Cicli, sedute e decisioni sono letti e scritti tramite RPC server autorizzate.</p></div><button type="button" className="outline" onClick={() => void load()} disabled={busy}><RefreshCw size={16}/> Ricarica</button></header>
    <p className="planning-live__notice"><ShieldCheck size={16}/> I collegamenti alle attività richiedono conferma. Le proposte coach sono deterministiche e non modificano il piano senza approvazione.</p>
    {error && <p role="alert" className="errorbox">{error}</p>}{message && <p role="status" className="planning-live__success">{message}</p>}
    <div className="planning-live__grid">
      <section className="panel planning-live__panel"><h3>Crea ciclo</h3><form onSubmit={createCycle} className="planning-live__form"><label>Nome<input name="cycle_name" required maxLength={120}/></label><label>Inizio<input name="cycle_start" type="date" required/></label><label>Fine<input name="cycle_end" type="date" required/></label><button className="primary" disabled={busy}><CalendarPlus size={16}/> Salva ciclo</button></form>
        <label className="planning-live__select">Ciclo attivo nella vista<select aria-label="Ciclo Planning" value={cycleId} onChange={event => { cycleIdRef.current = event.target.value; setCycleId(event.target.value); setAnalysisRequested(false); void load(); }}><option value="">Seleziona un ciclo</option>{state.cycles.map(cycle => <option key={cycle.id} value={cycle.id}>{cycle.name} · {cycle.start_date} — {cycle.end_date}</option>)}</select></label>
      </section>
      <section className="panel planning-live__panel"><h3>Aggiungi seduta</h3>{!currentCycle ? <p>Crea o seleziona prima un ciclo.</p> : <form onSubmit={createSession} className="planning-live__form"><label>Data<input name="session_date" type="date" min={currentCycle.start_date} max={currentCycle.end_date} required/></label><label>Tipologia<select name="session_type"><option value="easy">Facile</option><option value="quality">Qualità</option><option value="long">Lungo</option><option value="cross_training">Cross training</option><option value="rest">Riposo</option></select></label><label>Titolo<input name="session_title" required maxLength={160}/></label><label>Target distanza (m)<input name="distance_m" type="number" min="1" step="1"/></label><label>Target durata (min)<input name="duration_min" type="number" min="1" step="1"/></label><button className="primary" disabled={busy}>Salva seduta</button></form>}</section>
    </div>
    <section className="panel planning-live__panel"><div className="panel-head"><div><h3>Sedute pianificate</h3><p>{state.sessions.length} sedute nel ciclo selezionato · revisioni server</p></div></div>{state.sessions.length === 0 ? <p>Nessuna seduta salvata nel ciclo.</p> : <div className="planning-live__sessions">{state.sessions.map(session => {
      const linked = state.links.filter(link => link.session_id === session.id);
      return <article key={session.id} className={selectedSessionId === session.id ? 'is-selected' : ''}><label><input type="radio" name="coach-session" checked={selectedSessionId === session.id} onChange={() => { selectedSessionIdRef.current = session.id; setSelectedSessionId(session.id); setAnalysisRequested(false); }}/><span><strong>{session.session_date} · {session.title}</strong><small>{session.sport} / {session.session_type} · {session.status} · rev. {session.revision}</small></span></label>{linked.map(link => { const activity = archiveActivities.find(row => String(row.id) === link.activity_id); return <small key={link.id} className="planning-live__link"><Link2 size={14}/> Attività {link.activity_id}{activity ? ` · ${activity.date} · ${activity.type}` : ' · fuori dall’archivio caricato'}</small>; })}</article>;
    })}</div>}</section>
    {currentSession && <section className="panel planning-live__panel"><h3>Associa attività Garmin</h3>{archiveActivities.length === 0 ? <p>L’archivio attualmente caricato non contiene attività disponibili.</p> : <div className="planning-live__link-form"><label>Attività archiviate<select aria-label="Attività Garmin da associare" value={activityId} onChange={event => setActivityId(event.target.value)}><option value="">Scegli un’attività…</option>{archiveActivities.map(activity => <option key={String(activity.id)} value={String(activity.id)}>{activity.date} · {activity.name || activity.type} · {activity.distance_m == null ? 'distanza non disponibile' : `${Math.round(activity.distance_m)} m`}</option>)}</select></label><button type="button" className="outline" onClick={linkActivity} disabled={busy || !activityId}><Link2 size={16}/> Conferma collegamento</button></div>}</section>}
    <section className="panel planning-live__panel planning-live__coach"><div className="panel-head"><div><h3><Sparkles size={18}/> Analisi coach</h3><p>Usa archivio V2, coverage verificata, recovery descrittivo e link manuali.</p></div><button className="outline" type="button" onClick={() => setAnalysisRequested(true)} disabled={!currentCycle || busy}><Activity size={16}/> Analizza</button></div>
      {!currentCycle ? <p>Seleziona un ciclo con sedute per avviare un’analisi.</p> : !archive?.metadata ? <p>Analisi in astensione: metadati affidabili dell’archivio V2 non disponibili.</p> : !analysisRequested ? <p>Avvia l’analisi per valutare le sedute senza trasformare giorni non coperti in mancate attività.</p> : analysis?.status === 'abstain' ? <div className="planning-live__abstain"><strong>Astensione</strong><p>{analysis.reason}</p></div> : analysis && <><div className="planning-live__proposal"><strong>{analysis.assessment.proposals[0]?.title}</strong><p>{analysis.assessment.proposals[0]?.explanation}</p><p>{analysis.assessment.sessions.completed} associate · {analysis.assessment.sessions.missedVerified} non associate con copertura verificata · {analysis.assessment.sessions.uncertain} non valutabili.</p><ul className="planning-live__evidence-list">{analysis.assessment.proposals[0]?.evidence.map(item => <li key={item.code}><strong>{item.code} · {item.status}</strong><span>{item.summary}</span><small>Fonte: {item.sources.join(' · ')} · campioni {item.sampleCount}{item.period ? ` · ${item.period.start} — ${item.period.end}` : ''}</small></li>)}</ul><small>Regola {analysis.assessment.algorithmVersion} · valida fino al {analysis.assessment.proposals[0]?.validUntil}</small></div><div className="planning-live__evidence"><h4>Provenienza e limiti</h4><p>Archivio Garmin · RPC V2, revisione {archive.metadata?.revision}; le misure Recovery derivano dalle righe osservate in daily_summary e sono descrittive. Nessuna metrica clinica viene inferita.</p>{analysis.assessment.recovery.map(signal => {
        const labels: Record<string, [string, string]> = { hrv: ['HRV', 'ms'], resting_hr: ['FC a riposo', 'bpm'], sleep_h: ['Sonno', 'h'], stress: ['Stress', 'punti'], bb_charged: ['Body Battery caricata', 'punti'], bb_drained: ['Body Battery scaricata', 'punti'] };
        const [label, unit] = labels[signal.metric] ?? [signal.metric, ''];
        return <small key={signal.metric}>{label}: {signal.value == null ? 'non disponibile' : `${signal.value} ${unit}`} · osservato {signal.observedOn ?? 'data non disponibile'} · baseline {signal.baseline == null ? 'non disponibile' : `${signal.baseline} ${unit}`} (n={signal.baselineSampleCount}) · fonte {signal.source} · {signal.status}</small>;
      })}{analysis.limitations.map(item => <small key={item}>{item}</small>)}</div>
        {analysis.assessment.proposals[0]?.decision !== 'maintain' && <div className="planning-live__decision"><button type="button" className="primary" onClick={() => decide('approved')} disabled={busy || !applicable} title={!applicable ? 'Questa proposta non è rappresentabile dai campi Planning supportati.' : undefined}>Approva modifica</button><button type="button" className="outline" onClick={() => decide('rejected')} disabled={busy}>Rifiuta proposta</button>{!applicable && <small>Non esiste una modifica applicabile, oppure le evidenze portano ad astensione.</small>}</div>}</>}
    </section>
    <section className="panel planning-live__panel"><h3>Decisioni persistenti</h3>{state.decisions.length ? state.decisions.map(decision => <article className="planning-live__decision-row" key={decision.id}><p><strong>{decision.decision === 'approved' ? 'Approvata' : 'Rifiutata'}</strong> · {decision.proposal_id} · {decision.created_at} · archivio rev. {decision.archive_revision}</p>{decision.decision === 'approved' && <p>Applicata: {decision.session_title_before} → {decision.session_title_after} · tipo {decision.session_type_before} → {decision.session_type_after}</p>}</article>) : <p>Nessuna decisione registrata.</p>}</section>
  </section>;
}
