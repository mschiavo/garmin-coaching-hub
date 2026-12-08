import { useEffect, useState, type FormEvent } from 'react';
import { Activity, CalendarPlus, Link2, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import type { Archive } from '../../dataApi.ts';
import { adaptPlanningToCoaching, applicableSessionChange } from '../../analytics/planningAdapter.ts';
import type { PlanningRpc } from '../../planning/client.ts';
import { usePlanningSnapshot } from '../../planning/usePlanningSnapshot.ts';
import { monday } from '../../analytics/dates.ts';
import { CoachOverview } from './CoachOverview.tsx';
import { decisionBlockReason } from '../../analytics/coachCenter.ts';
import { AutonomousPlanBuilder } from './AutonomousPlanBuilder.tsx';

type Props = {
  rpc: PlanningRpc; archive: Archive | null; today: string; timezone: string;
  archiveLoading: boolean; coach?: boolean; openPlanning?: () => void;
};

export function PlanningWorkspace({ rpc, archive, today, timezone, archiveLoading, coach = false, openPlanning }: Props) {
  const {snapshot: state, busy, error, message, reload: load, select, transact} = usePlanningSnapshot(rpc);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [activityId, setActivityId] = useState('');
  const [analysisRequested, setAnalysisRequested] = useState(false);
  const [reportDate, setReportDate] = useState<string | null>(null);
  const day = reportDate && reportDate <= today ? reportDate : today;
  const referenceDate = coach ? day : today;
  const currentCycle = state?.cycles.find(cycle => cycle.id === state.cycleId) ?? null;
  const currentSession = state?.sessions.find(session => session.id === selectedSessionId) ?? state?.sessions[0] ?? null;
  const analysis = currentCycle && archive && state ? adaptPlanningToCoaching(currentCycle, state.sessions, state.links, archive, referenceDate,state.goals) : null;
  const applicable = analysis ? applicableSessionChange(analysis) : null;
  const archiveActivities = archive?.activities ?? [];
  const proposal = analysis?.status === 'ready' ? analysis.assessment.proposals[0] : undefined;
  const block = decisionBlockReason({proposal, cycle: currentCycle, snapshot: state, archive, timezone, today, referenceDate,
    utcToday: new Date().toISOString().slice(0, 10), unavailable: busy || archiveLoading,
    assessmentStatus: analysis?.status === 'ready' ? analysis.assessment.status : undefined});

  useEffect(() => {
    setAnalysisRequested(false);
    setSelectedSessionId('');
    setActivityId('');
  }, [state?.cycleId]);

  const createCycle = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (busy || !state) return; const form = new FormData(event.currentTarget);
    const start = String(form.get('cycle_start') ?? ''); const end = String(form.get('cycle_end') ?? '');
    void transact(api => api.createCycle({ p_name: String(form.get('cycle_name') ?? ''), p_start_date: start, p_end_date: end, p_timezone: timezone, p_status: 'draft' }), 'Ciclo creato e ricaricato dal server.');
    event.currentTarget.reset();
  };
  const createSession = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!currentCycle || busy) return;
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
    if (!currentSession || !activityId || !state || busy || archiveLoading || !archive?.metadata) return;
    const activity = archiveActivities.find(row => String(row.id) === activityId);
    if (!activity || !window.confirm(`Confermi il collegamento dell’attività del ${activity.date} alla seduta “${currentSession.title}”?`)) return;
    void transact(api => api.linkActivity(currentSession.id, activityId, state.revision), 'Attività collegata manualmente.');
  };
  const decide = (decision: 'approved' | 'rejected') => {
    if (block || !currentCycle || !state || !proposal || analysis?.status !== 'ready') return;
    const target = proposal.change?.before;
    if (decision === 'approved' && !applicable) return;
    if (decision === 'rejected' && !window.confirm('Registrare il rifiuto della proposta coach?')) return;
    if (coach && decision === 'approved' && !window.confirm('Applicare la modifica alla seduta pianificata?')) return;
    const targetSession = target ? state.sessions.find(session => session.id === target.id) : null;
    if (target && !targetSession) return;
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
  const decisions = (coach ? state.decisions.filter(item => item.cycle_id === state.cycleId) : state.decisions)
    .slice().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id));
  const cyclePicker = <label className="planning-live__select">Ciclo attivo nella vista
    <select aria-label={coach ? 'Ciclo Coach' : 'Ciclo Planning'} value={state.cycleId} disabled={busy}
      onChange={event => select(event.target.value)}>
      {!state.cycles.length && <option value="">Nessun ciclo</option>}
      {state.cycles.map(cycle => <option key={cycle.id} value={cycle.id}>{cycle.name} · {cycle.start_date} — {cycle.end_date}</option>)}
    </select>
  </label>;
  return <section className="planning-live" aria-label={coach ? 'Coach Center' : 'Planning persistente'}>
    {coach ? <>
      <header className="planning-live__head"><div><h2>Coach Center</h2><p>Programma, allenamenti ed evidenze dell’archivio Garmin.</p></div>
        <button type="button" className="outline" onClick={openPlanning}>Apri Planning</button></header>
      <div className="panel planning-live__panel coach-center__controls">{cyclePicker}
        <label>Data del report<input type="date" value={day} max={today}
          onChange={event => { if (event.target.value) setReportDate(event.target.value); }}/></label>
        <button type="button" className="outline" onClick={() => setReportDate(null)}>Oggi</button>
        <button type="button" className="outline" disabled={busy} onClick={() => void load()}>Ricarica piano</button>
      </div>
      <CoachOverview archive={archive} loading={archiveLoading} snapshot={state} cycle={currentCycle} goal={analysis?.status==='ready'?analysis.input.goal:null} today={today} day={day} timezone={timezone}/>
      <AutonomousPlanBuilder rpc={rpc} archive={archive} today={today} timezone={timezone} apiRevision={state.revision}
        unavailable={busy||archiveLoading} hasActivePlan={state.cycles.some(item=>item.status==='active')} onApproved={cycleId=>select(cycleId)}/>
      {state.matchSuggestions.length>0&&<section className="panel planning-live__panel v46-match-suggestions" aria-labelledby="v46-match-title"><h3 id="v46-match-title">Attività da verificare</h3><p>Il Coach ha trovato più sedute compatibili. Nessuna è stata collegata automaticamente.</p>{state.matchSuggestions.map(item=><article key={item.id}><div><strong>{item.activity_date} · {item.activity_type} · {Math.round(Number(item.activity_distance_m))} m</strong><span>Possibile seduta: {item.session_date} · {item.session_title} · {Math.round(Number(item.target_distance_m))} m</span><small>Attività {item.activity_id} · durata osservata {Math.round(Number(item.activity_duration_s)/60)} min. Conferma solo se conosci la corrispondenza.</small></div><div><button type="button" className="primary" disabled={busy||archiveLoading} onClick={()=>{if(window.confirm('Confermi il collegamento esplicito tra questa attività e la seduta?'))void transact(api=>api.resolveMatchSuggestion(item.id,'accepted',state.revision),'Associazione confermata e ricaricata dal server.');}}>Conferma</button><button type="button" className="outline" disabled={busy||archiveLoading} onClick={()=>{if(window.confirm('Rifiutare questa candidata? L’attività resterà nell’archivio.'))void transact(api=>api.resolveMatchSuggestion(item.id,'rejected',state.revision),'Candidata rifiutata.');}}>Rifiuta</button></div></article>)}</section>}
      <section className="panel planning-live__panel planning-live__coach" aria-labelledby="coach-daily-assessment-title">
        <div className="panel-head"><div><h3 id="coach-daily-assessment-title"><Sparkles size={18}/> Valutazione e proposta del giorno</h3>
          <p>Ricalcolata sulle evidenze correnti. Una modifica richiede approvazione esplicita e validazione server.</p></div></div>
        {!currentCycle ? <p>Nessun ciclo Planning disponibile: il riepilogo Garmin e Recovery resta consultabile, ma non viene proposta una modifica al piano.</p>
          : !archive?.metadata ? <p>Metadati affidabili dell’archivio non disponibili: il coach si astiene.</p>
          : analysis?.status === 'abstain' ? <div className="planning-live__abstain"><strong>Astensione</strong><p>{analysis.reason}</p>{analysis.limitations.map(item => <small key={item}>{item}</small>)}</div>
          : analysis?.status === 'ready' && proposal ? <>
            <div className="planning-live__proposal"><strong>{proposal.title}</strong><p>{proposal.explanation}</p>
              {proposal.change && <p><strong>Seduta candidata:</strong> {proposal.change.before.date} · {proposal.change.before.title} → {proposal.change.after.title}. La modifica è solo una proposta fino all’approvazione.</p>}
              <p>{analysis.assessment.sessions.completed} associate esplicitamente · {analysis.assessment.sessions.missedVerified} senza attività in giornate con copertura verificata · {analysis.assessment.sessions.uncertain} non valutabili.</p>
              {!!analysis.assessment.executionReviews?.length&&<details><summary>Confronto delle corse collegate ({analysis.assessment.executionReviews.length})</summary><ul>{analysis.assessment.executionReviews.map(item=><li key={item.workoutId}><strong>{item.date} · {item.title}</strong><p>{item.interpretation}</p>{item.garminLabel&&<small>Etichetta Garmin: {item.garminLabel} · classificazione del dispositivo</small>}{(item.distanceDifferenceM!==null||item.durationDifferenceS!==null)&&<small>Scostamento osservato: distanza {item.distanceDifferenceM===null?'n/d':`${item.distanceDifferenceM>0?'+':''}${item.distanceDifferenceM} m`} · durata {item.durationDifferenceS===null?'n/d':`${item.durationDifferenceS>0?'+':''}${Math.round(item.durationDifferenceS/60)} min`}</small>}</li>)}</ul></details>}
              <details><summary>Dettagli delle evidenze</summary><ul className="planning-live__evidence-list">{proposal.evidence.map(item => <li key={item.code}><strong>{item.code} · {item.status}</strong><span>{item.summary}</span><small>Fonte: {item.sources.join(' · ')} · campioni {item.sampleCount}{item.period ? ` · ${item.period.start} — ${item.period.end}` : ''}</small></li>)}</ul></details>
              <details><summary>Alternative e limiti</summary><ul>{proposal.alternatives.map(item => <li key={item}>{item}</li>)}</ul>{analysis.limitations.map(item => <p key={item}>{item}</p>)}</details>
              <small>Regola {proposal.algorithmVersion} · proposta valida fino al {proposal.validUntil} · approvazione umana obbligatoria</small>
            </div>
            {proposal.decision !== 'maintain' && <div className="planning-live__decision">
              <button type="button" className="primary" onClick={() => decide('approved')} disabled={busy || archiveLoading || !!block || !applicable}>Approva modifica</button>
              <button type="button" className="outline" onClick={() => decide('rejected')} disabled={busy || archiveLoading || !!block}>Rifiuta proposta</button>
              {block && <small>{block}</small>}{!applicable && proposal.decision === 'modify' && <small>La modifica non corrisponde al contratto applicabile; approvazione sospesa.</small>}
            </div>}
          </> : <p role="status">Analisi coach non disponibile.</p>}
      </section>
    </> : <>
    <header className="planning-live__head"><div><p className="eyebrow">V4.2 · PLANNING AUTENTICATO</p><h2>Piano e analisi coach</h2><p>Cicli, sedute e decisioni sono letti e scritti tramite RPC server autorizzate.</p></div><button type="button" className="outline" onClick={() => void load()} disabled={busy}><RefreshCw size={16}/> Ricarica</button></header>
    <p className="planning-live__notice"><ShieldCheck size={16}/> I collegamenti alle attività richiedono conferma. Le proposte coach sono deterministiche e non modificano il piano senza approvazione.</p>
    <div className="planning-live__grid">
      <section className="panel planning-live__panel"><h3>Crea ciclo</h3><form onSubmit={createCycle} className="planning-live__form"><label>Nome<input name="cycle_name" required maxLength={120}/></label><label>Inizio<input name="cycle_start" type="date" required/></label><label>Fine<input name="cycle_end" type="date" required/></label><button className="primary" disabled={busy}><CalendarPlus size={16}/> Salva ciclo</button></form>
        {cyclePicker}
      </section>
      <section className="panel planning-live__panel"><h3>Aggiungi seduta</h3>{!currentCycle ? <p>Crea o seleziona prima un ciclo.</p> : <form onSubmit={createSession} className="planning-live__form"><label>Data<input name="session_date" type="date" min={currentCycle.start_date} max={currentCycle.end_date} required/></label><label>Tipologia<select name="session_type"><option value="easy">Facile</option><option value="quality">Qualità</option><option value="long">Lungo</option><option value="cross_training">Cross training</option><option value="rest">Riposo</option></select></label><label>Titolo<input name="session_title" required maxLength={160}/></label><label>Target distanza (m)<input name="distance_m" type="number" min="1" step="1"/></label><label>Target durata (min)<input name="duration_min" type="number" min="1" step="1"/></label><button className="primary" disabled={busy}>Salva seduta</button></form>}</section>
    </div>
    <section className="panel planning-live__panel"><div className="panel-head"><div><h3>Sedute pianificate</h3><p>{state.sessions.length} sedute nel ciclo selezionato · revisioni server</p></div></div>{state.sessions.length === 0 ? <p>Nessuna seduta salvata nel ciclo.</p> : <div className="planning-live__sessions">{state.sessions.map(session => {
      const linked = state.links.filter(link => link.session_id === session.id);
      return <article key={session.id} className={selectedSessionId === session.id ? 'is-selected' : ''}><label><input type="radio" name="coach-session" checked={selectedSessionId === session.id} onChange={() => { setSelectedSessionId(session.id); setAnalysisRequested(false); }}/><span><strong>{session.session_date} · {session.title}</strong><small>{session.sport} / {session.session_type} · {session.status} · rev. {session.revision}</small></span></label>{linked.map(link => { const activity = archiveActivities.find(row => String(row.id) === link.activity_id); return <small key={link.id} className="planning-live__link"><Link2 size={14}/> Attività {link.activity_id}{activity ? ` · ${activity.date} · ${activity.type}` : ' · fuori dall’archivio caricato'}</small>; })}</article>;
    })}</div>}</section>
    {currentSession && <section className="panel planning-live__panel"><h3>Associa attività Garmin</h3>{archiveActivities.length === 0 ? <p>L’archivio attualmente caricato non contiene attività disponibili.</p> : <div className="planning-live__link-form"><label>Attività archiviate<select aria-label="Attività Garmin da associare" value={activityId} onChange={event => setActivityId(event.target.value)}><option value="">Scegli un’attività…</option>{archiveActivities.map(activity => <option key={String(activity.id)} value={String(activity.id)}>{activity.date} · {activity.name || activity.type} · {activity.distance_m == null ? 'distanza non disponibile' : `${Math.round(activity.distance_m)} m`}</option>)}</select></label><button type="button" className="outline" onClick={linkActivity} disabled={busy || archiveLoading || !archive?.metadata || !activityId}><Link2 size={16}/> Conferma collegamento</button></div>}</section>}
    </>}
    {message && <p role="status" className="planning-live__success">{message}</p>}
    {!coach && <section className="panel planning-live__panel planning-live__coach"><div className="panel-head"><div><h3><Sparkles size={18}/> Analisi coach</h3><p>Usa archivio V2, coverage verificata, recovery descrittivo e link manuali.</p></div><button className="outline" type="button" onClick={() => setAnalysisRequested(true)} disabled={!currentCycle || busy}><Activity size={16}/> Analizza</button></div>
      {!currentCycle ? <p>Seleziona un ciclo con sedute per avviare un’analisi.</p> : !archive?.metadata ? <p>Analisi in astensione: metadati affidabili dell’archivio V2 non disponibili.</p> : !coach && !analysisRequested ? <p>Avvia l’analisi per valutare le sedute senza trasformare giorni non coperti in mancate attività.</p> : analysis?.status === 'abstain' ? <div className="planning-live__abstain"><strong>Astensione</strong><p>{analysis.reason}</p></div> : analysis && <><div className="planning-live__proposal"><strong>{analysis.assessment.proposals[0]?.title}</strong><p>{analysis.assessment.proposals[0]?.explanation}</p>{proposal?.change && <p><strong>Prima:</strong> {proposal.change.before.title} ({proposal.change.before.kind}) · <strong>Dopo:</strong> {proposal.change.after.title} ({proposal.change.after.kind})</p>}<p>{analysis.assessment.sessions.completed} associate · {analysis.assessment.sessions.missedVerified} non associate con copertura verificata · {analysis.assessment.sessions.uncertain} non valutabili.</p><ul className="planning-live__evidence-list">{analysis.assessment.proposals[0]?.evidence.map(item => <li key={item.code}><strong>{item.code} · {item.status}</strong><span>{item.summary}</span><small>Fonte: {item.sources.join(' · ')} · campioni {item.sampleCount}{item.period ? ` · ${item.period.start} — ${item.period.end}` : ''}</small></li>)}</ul><small>Regola {analysis.assessment.algorithmVersion} · valida fino al {analysis.assessment.proposals[0]?.validUntil}</small></div><div className="planning-live__evidence"><h4>Provenienza e limiti</h4><p>Archivio Garmin · RPC V2, revisione {archive.metadata?.revision}; le misure Recovery derivano dalle righe osservate in daily_summary e sono descrittive. Nessuna metrica clinica viene inferita.</p>{!coach && analysis.assessment.recovery.map(signal => {
        const labels: Record<string, [string, string]> = { hrv: ['HRV', 'ms'], resting_hr: ['FC a riposo', 'bpm'], sleep_h: ['Sonno', 'h'], stress: ['Stress', 'punti'], bb_charged: ['Body Battery caricata', 'punti'], bb_drained: ['Body Battery scaricata', 'punti'] };
        const [label, unit] = labels[signal.metric] ?? [signal.metric, ''];
        return <small key={signal.metric}>{label}: {signal.value == null ? 'non disponibile' : `${signal.value} ${unit}`} · osservato {signal.observedOn ?? 'data non disponibile'} · baseline {signal.baseline == null ? 'non disponibile' : `${signal.baseline} ${unit}`} (n={signal.baselineSampleCount}) · fonte {signal.source} · {signal.status}</small>;
      })}{analysis.limitations.map(item => <small key={item}>{item}</small>)}</div>
        {analysis.assessment.proposals[0]?.decision !== 'maintain' && <div className="planning-live__decision"><button type="button" className="primary" onClick={() => decide('approved')} disabled={!!block || !applicable} title={!applicable ? 'Questa proposta non è rappresentabile dai campi Planning supportati.' : undefined}>Approva modifica</button><button type="button" className="outline" onClick={() => decide('rejected')} disabled={!!block}>Rifiuta proposta</button>{block && <small>{block}</small>}{!applicable && <small>Non esiste una modifica applicabile, oppure le evidenze portano ad astensione.</small>}</div>}</>}
    </section>}
    <section className="panel planning-live__panel"><h3>Decisioni persistenti</h3>{coach && <p>Cronologia condivisa del ciclo. Le evidenze sopra sono ricalcolate.</p>}{decisions.length ? decisions.map(decision => <article className="planning-live__decision-row" key={decision.id}><p><strong>{decision.decision === 'approved' ? 'Approvata' : 'Rifiutata'}</strong> · {decision.proposal_id} · {decision.created_at} · archivio rev. {decision.archive_revision} · piano rev. {decision.expected_api_revision}</p>{decision.decision === 'approved' && <p>Applicata: {decision.session_title_before} → {decision.session_title_after} · tipo {decision.session_type_before} → {decision.session_type_after}</p>}</article>) : <p>Nessuna decisione registrata.</p>}</section>
  </section>;
}
