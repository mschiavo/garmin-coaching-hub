import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { CalendarPlus, Check, RefreshCw, Sparkles } from 'lucide-react';
import type { Archive } from '../../dataApi.ts';
import { extractBaselineEvidence, generatePlan, parseGoalTime, WEEKDAYS, type GeneratedPlan, type GoalRace, type PreparationConfig, type RaceDistance, type RacePriority } from '../../analytics/planGenerator.ts';
import { createPlanningClient, PlanningError, type GeneratedPlanProposal, type PlanningRpc } from '../../planning/client.ts';

type Props = { rpc: PlanningRpc; archive: Archive|null; today: string; timezone: string; apiRevision: string; unavailable: boolean; hasActivePlan: boolean; onApproved: (cycleId: string) => void };
const DISTANCES: {value:RaceDistance;label:string}[] = [{value:'5k',label:'5 km'},{value:'10k',label:'10 km'},{value:'half_marathon',label:'Mezza maratona'},{value:'marathon',label:'Maratona'},{value:'general',label:'Miglioramento generale'}];
const selectedValues = (form: FormData, name: string) => Array.from(form.getAll(name), Number);
const cleanOptionalNumber = (value: FormDataEntryValue|null) => { const raw=String(value??'').trim(); if(!raw)return null; const n=Number(raw); return Number.isFinite(n)&&n>0?n:null; };
const proposedJson = (plan: GeneratedPlan) => ({...plan, status:plan.status});

export function AutonomousPlanBuilder({rpc,archive,today,timezone,apiRevision,unavailable,hasActivePlan,onApproved}:Props) {
  const [proposal,setProposal]=useState<GeneratedPlan|null>(null);
  const [saved,setSaved]=useState<GeneratedPlanProposal|null>(null);
  const [history,setHistory]=useState<GeneratedPlanProposal[]>([]);
  const [historyLoaded,setHistoryLoaded]=useState(false);
  const [configPayload,setConfigPayload]=useState<Record<string,unknown>|null>(null);
  const [evidencePayload,setEvidencePayload]=useState<Record<string,unknown>|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const [expanded,setExpanded]=useState(!hasActivePlan);
  const [races,setRaces]=useState<GoalRace[]>([]);
  const [unavailablePeriods,setUnavailablePeriods]=useState<{startDate:string;endDate:string}[]>([]);
  const [periodStart,setPeriodStart]=useState(''); const [periodEnd,setPeriodEnd]=useState('');
  const [raceName,setRaceName]=useState(''); const [raceDate,setRaceDate]=useState(''); const [raceDistance,setRaceDistance]=useState<RaceDistance>('10k'); const [racePriority,setRacePriority]=useState<RacePriority>('test');
  const evidence=useMemo(()=>archive?extractBaselineEvidence(archive,today):null,[archive,today]);

  useEffect(()=>{
    const controller=new AbortController(); const api=createPlanningClient(rpc,controller.signal);
    void api.listGeneratedPlans(30).then(rows=>{
      if(controller.signal.aborted)return;
      setHistory(rows);
      const current=rows.find(row=>row.status==='pending')??null;
      setSaved(current);
      if(current && current.plan.status==='ready') { setProposal(current.plan as unknown as GeneratedPlan); setExpanded(true); }
      setHistoryLoaded(true);
    }).catch(()=>{if(!controller.signal.aborted){setHistoryLoaded(true);setError('Le proposte salvate non sono disponibili. Riprova a caricare il Coach Center.');}});
    return ()=>controller.abort();
  },[rpc]);

  const runGeneration=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault(); setError('');setMessage('');setSaved(null);setProposal(null);
    if(unavailable||!archive?.metadata||!evidence){setError('Archivio non completo o ancora in caricamento: attendo evidenze verificabili.');return;}
    const form=new FormData(event.currentTarget);
    const goal=String(form.get('goal')) as RaceDistance;
    const date=String(form.get('main_race_date')??''); const mainRaceName=String(form.get('main_race_name')??'').trim();
    const goalTimeText=String(form.get('goal_time')??'').trim(); const parsedTime=parseGoalTime(goalTimeText);
    if(goalTimeText&&!parsedTime){setError('Il tempo obiettivo deve usare HH:MM oppure HH:MM:SS.');return;}
    const mainRace:GoalRace|null=goal!=='general'&&date?{id:'main-race',name:mainRaceName||'Gara obiettivo',date,distance:goal,priority:'primary',targetTimeSeconds:parsedTime}:null;
    const startDate=String(form.get('start_date')??'');
    const config:PreparationConfig={name:String(form.get('name')??'Preparazione').trim(),goal,startDate,mainRace,races,timezone,sessionsPerWeek:Number(form.get('sessions_per_week')),
      availableDays:selectedValues(form,'available_day'),preferredDays:selectedValues(form,'preferred_day'),unavailableDays:selectedValues(form,'unavailable_day'),unavailablePeriods,longRunDay:Number(form.get('long_run_day')),
      maxSessionMinutes:cleanOptionalNumber(form.get('max_session_minutes')),weeklyVolumeCapM:cleanOptionalNumber(form.get('weekly_cap_m')),restrictions:String(form.get('restrictions')??'').trim()};
    const weekly=cleanOptionalNumber(form.get('reported_weekly_m')); const longest=cleanOptionalNumber(form.get('reported_longest_m'));
    const base=extractBaselineEvidence(archive,today,weekly,longest);
    const next=generatePlan(config,base,today);
    setConfigPayload({name:config.name,goal:config.goal,timezone,mainRace:config.mainRace,races:config.races,availability:{sessionsPerWeek:config.sessionsPerWeek,availableDays:config.availableDays,preferredDays:config.preferredDays,unavailableDays:config.unavailableDays,unavailablePeriods:config.unavailablePeriods,longRunDay:config.longRunDay,maxSessionMinutes:config.maxSessionMinutes},restrictions:config.restrictions});
    setEvidencePayload({baseline:base,archiveRevision:archive.metadata.revision,generatedAt:today});
    if(next.status!=='ready'){setProposal(next);setError(next.status==='invalid'?next.issues.map(i=>i.message).join(' '):next.missing.join(' '));return;}
    setProposal(next);
  };

  const addRace=()=>{
    const name=raceName.trim(); if(!name||!/^\d{4}-\d{2}-\d{2}$/.test(raceDate))return;
    setRaces(current=>[...current,{id:`race-${Date.now()}-${current.length}`,name,date:raceDate,distance:raceDistance,priority:racePriority,targetTimeSeconds:null}]);
    setRaceName('');setRaceDate('');
  };

  const save=async()=>{
    if(!proposal||proposal.status!=='ready'||!proposal.proposalKey||!archive?.metadata||unavailable)return;
    setBusy(true);setError('');setMessage('');const controller=new AbortController();
    try{
      const api=createPlanningClient(rpc,controller.signal);
      if(!configPayload||!evidencePayload)throw new PlanningError('invalid','Configurazione della proposta non disponibile. Rigenera il piano.');
      const result=await api.saveGeneratedPlan({p_proposal_key:proposal.proposalKey,p_expected_api_revision:apiRevision,
        p_config:configPayload,p_evidence:evidencePayload,p_plan:proposedJson(proposal)});
      const rows=await api.listGeneratedPlans(30); const savedRow=rows.find(row=>row.id===result.id);
      if(!savedRow)throw new PlanningError('invalid','La proposta non è stata riletta dal server.');
      setHistory(rows);setSaved(savedRow);setProposal(savedRow.plan as unknown as GeneratedPlan);setExpanded(true);setMessage(result.idempotent?'Proposta già salvata; il server ha restituito la stessa versione.':'Proposta salvata. Esaminala prima di approvarla.');
    }catch(reason){setError(reason instanceof PlanningError?reason.message:'Salvataggio della proposta non riuscito.');}finally{setBusy(false);}
  };

  const approve=async()=>{
    if(!saved||saved.status!=='pending'||unavailable)return;
    if(!window.confirm('Approvare questa versione? Il server creerà il ciclo e le sedute nel Planning.'))return;
    setBusy(true);setError('');setMessage('');const controller=new AbortController();
    try{const api=createPlanningClient(rpc,controller.signal);const result=await api.approveGeneratedPlan(saved.id,saved.revision);
      setHistory(await api.listGeneratedPlans(30));setMessage(result.idempotent?'La stessa approvazione era già stata registrata.':'Piano approvato e pubblicato nel Planning.');setSaved({...saved,status:'approved',cycle_id:result.cycleId,revision:result.revision});setExpanded(false);onApproved(result.cycleId);
    }catch(reason){setError(reason instanceof PlanningError?reason.message:'Approvazione non riuscita. Ricarica lo snapshot prima di riprovare.');}finally{setBusy(false);}
  };

  const reject=async()=>{
    if(!saved||saved.status!=='pending'||unavailable)return;
    if(!window.confirm('Rifiutare questa bozza? La decisione resterà nella cronologia del Coach.'))return;
    setBusy(true);setError('');setMessage('');const controller=new AbortController();
    try{const api=createPlanningClient(rpc,controller.signal);const result=await api.rejectGeneratedPlan(saved.id,saved.revision);
      setSaved({...saved,status:'rejected',revision:result.revision});setProposal(null);setExpanded(true);setHistory(await api.listGeneratedPlans(30));setMessage(result.idempotent?'Il rifiuto era già stato registrato.':'Bozza rifiutata e registrata nella cronologia. Puoi creare una nuova versione.');
    }catch(reason){setError(reason instanceof PlanningError?reason.message:'Rifiuto non riuscito. Ricarica lo snapshot prima di riprovare.');}finally{setBusy(false);}
  };

  return <section className="panel planning-live__panel v46-builder" aria-labelledby="v46-builder-title" aria-busy={!historyLoaded}>
    <div className="panel-head"><div><h3 id="v46-builder-title"><Sparkles size={18}/> Nuova preparazione</h3><p>Definisci obiettivo e disponibilità. Il coach costruisce una bozza riproducibile, la salva e attende la tua approvazione.</p></div><button className="outline" type="button" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>{expanded?'Chiudi configurazione':'Crea o modifica il programma'}</button></div>
    {saved?.status==='pending'&&proposal?.status==='ready'&&<div className="v46-builder__saved" role="status"><strong>Bozza salvata · {proposal.weeks.length} settimane · {proposal.weeks.reduce((n,w)=>n+w.workouts.filter(item=>item.type!=='rest').length,0)} sedute · {proposal.weeks.reduce((n,w)=>n+w.workouts.filter(item=>item.type==='rest').length,0)} giorni di riposo/indisponibilità</strong><p>Creata {saved.created_at}. Rivedi il piano completo qui sotto; non è ancora attivo.</p><button className="primary" type="button" onClick={()=>void approve()} disabled={busy||unavailable}><Check size={16}/> Approva e attiva nel Planning</button><button className="outline" type="button" onClick={()=>void reject()} disabled={busy||unavailable}>Rifiuta bozza e richiedi revisione</button></div>}
    {expanded&&(!saved||saved.status!=='pending')&&<form className="v46-builder__form" onSubmit={runGeneration}>
      <label>Nome preparazione<input name="name" maxLength={120} required defaultValue="Preparazione"></input></label>
      <label>Obiettivo<select name="goal" defaultValue="half_marathon">{DISTANCES.map(item=><option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
      <label>Inizio preparazione<input name="start_date" type="date" min={today} defaultValue={today} required/></label>
      <label>Data gara principale<input name="main_race_date" type="date" min={today}/></label>
      <label>Nome gara<input name="main_race_name" maxLength={160} placeholder="Facoltativo"/></label>
      <label>Tempo obiettivo<input name="goal_time" placeholder="es. 1:55 oppure 1:55:00" inputMode="numeric"/></label>
      <label>Sedute settimanali<select name="sessions_per_week" defaultValue="3">{[2,3,4,5].map(n=><option key={n}>{n}</option>)}</select></label>
      <label>Giorno preferito per il lungo<select name="long_run_day" defaultValue="7">{WEEKDAYS.map((day,i)=><option key={day} value={i+1}>{day}</option>)}</select></label>
      <fieldset><legend>Giorni possibili (vincolo)</legend>{WEEKDAYS.map((day,i)=><label key={day}><input type="checkbox" name="available_day" value={i+1} defaultChecked={i!==2}/>{day}</label>)}</fieldset>
      <fieldset><legend>Preferenze (flessibili)</legend>{WEEKDAYS.map((day,i)=><label key={day}><input type="checkbox" name="preferred_day" value={i+1} defaultChecked={[1,3,6].includes(i)}/>{day}</label>)}</fieldset>
      <fieldset><legend>Non disponibile (vincolo)</legend>{WEEKDAYS.map((day,i)=><label key={day}><input type="checkbox" name="unavailable_day" value={i+1}/>{day}</label>)}</fieldset>
      <label>Durata massima (minuti)<input name="max_session_minutes" type="number" min="15" max="360"/></label>
      <label>Tetto volume settimanale (metri, facoltativo)<input name="weekly_cap_m" type="number" min="1"/></label>
      <label>Volume settimanale stimato (metri, solo se richiesto)<input name="reported_weekly_m" type="number" min="1" placeholder={evidence?.weeklyDistanceM?`Archivio: ${Math.round(evidence.weeklyDistanceM)}`:'Serve se copertura incompleta'}/></label>
      <label>Lungo recente (metri, solo se richiesto)<input name="reported_longest_m" type="number" min="1" placeholder={evidence?.recentLongestRunM?`Archivio: ${Math.round(evidence.recentLongestRunM)}`:'Serve se non presente'}/></label>
      <label className="v46-builder__wide">Limitazioni o indisponibilità programmate<textarea name="restrictions" maxLength={1000} rows={3} placeholder="Informazioni fornite dall’atleta; non usate per diagnosi."/></label>
      <div className="v46-builder__wide v46-builder__races"><strong>Periodi senza allenamento</strong><div><input aria-label="Inizio indisponibilità" type="date" min={today} value={periodStart} onChange={e=>setPeriodStart(e.target.value)}/><input aria-label="Fine indisponibilità" type="date" min={periodStart||today} value={periodEnd} onChange={e=>setPeriodEnd(e.target.value)}/><button type="button" className="outline" disabled={!periodStart||!periodEnd} onClick={()=>{setUnavailablePeriods(current=>[...current,{startDate:periodStart,endDate:periodEnd}]);setPeriodStart('');setPeriodEnd('');}}>Aggiungi periodo</button></div>{unavailablePeriods.map((period,index)=><p key={`${period.startDate}:${period.endDate}`}>{period.startDate} — {period.endDate} · nessuna seduta sarà programmata <button type="button" className="outline" onClick={()=>setUnavailablePeriods(current=>current.filter((_,i)=>i!==index))}>Rimuovi</button></p>)}</div>
      <div className="v46-builder__wide v46-builder__races"><strong>Gare intermedie (facoltative)</strong><div><input aria-label="Nome gara intermedia" value={raceName} onChange={e=>setRaceName(e.target.value)} placeholder="Nome"/><input aria-label="Data gara intermedia" type="date" min={today} value={raceDate} onChange={e=>setRaceDate(e.target.value)}/><select aria-label="Distanza gara intermedia" value={raceDistance} onChange={e=>setRaceDistance(e.target.value as RaceDistance)}>{DISTANCES.filter(d=>d.value!=='general').map(d=><option key={d.value} value={d.value}>{d.label}</option>)}</select><select aria-label="Priorità gara intermedia" value={racePriority} onChange={e=>setRacePriority(e.target.value as RacePriority)}><option value="preparation">Preparazione</option><option value="test">Test</option></select><button className="outline" type="button" onClick={addRace}>Aggiungi gara</button></div>{races.map(r=><p key={r.id}>{r.date} · {r.name} · {r.distance} · {r.priority} <button type="button" className="outline" onClick={()=>setRaces(current=>current.filter(item=>item.id!==r.id))}>Rimuovi</button></p>)}</div>
      <button className="primary v46-builder__wide" type="submit" disabled={unavailable||busy||archiveLoadingText(archive)}><CalendarPlus size={16}/> Analizza e genera anteprima</button>
    </form>}
    {error&&<p role="alert" className="v46-builder__error">{error}</p>}{message&&<p role="status" className="planning-live__success">{message}</p>}
    {history.length>0&&<details className="v46-builder__history"><summary>Cronologia bozze Coach ({history.length})</summary><ul>{history.map(row=><li key={row.id}>{row.created_at} · {row.status==='pending'?'in attesa':row.status==='approved'?'approvata':'rifiutata'} · {String(row.config.name??'Preparazione')} · algoritmo {String(row.plan.algorithmVersion??'non disponibile')}</li>)}</ul></details>}
    {expanded&&proposal&&proposal.status==='ready'&&<div className="v46-builder__preview"><h4>Anteprima · {proposal.weeks.length} settimane · {proposal.goalAssessment}</h4>{evidence&&<p>Baseline {evidence.source==='verified_archive'?'da archivio Garmin verificato':evidence.source==='athlete_reported'?'dichiarata dall’atleta':'non disponibile'} · continuità {evidence.continuity??'non valutabile'}{evidence.recentRunFrequencyPerWeek!==null&&evidence.recentRunFrequencyPerWeek!==undefined?` · corse recenti ${evidence.recentRunFrequencyPerWeek.toFixed(1)}/settimana`:''}{evidence.weeklyVolumeRangeM?` · volume nelle settimane complete ${Math.round(evidence.weeklyVolumeRangeM.min/1000*10)/10}–${Math.round(evidence.weeklyVolumeRangeM.max/1000*10)/10} km`:''}</p>}{proposal.warnings.map(w=><p className="v46-builder__warning" key={w}>{w}</p>)}{proposal.weeks.map(week=><details key={week.number}><summary>Settimana {week.number} · {week.start} — {week.end} · {week.phase} · {week.targetDistanceM===null?'volume non stimato':`${Math.round(week.targetDistanceM/1000*10)/10} km`} · {week.targetSessions} sedute</summary><p>{week.note}</p><ul>{week.workouts.map(workout=><li key={workout.id}><strong>{workout.date} · {workout.title}</strong> — {workout.distanceM?`${Math.round(workout.distanceM)} m`:'distanza non specificata'}{workout.durationMinutes?` · ${workout.durationMinutes} min`:''} · {workout.intensity}<br/><span>{workout.purpose} {workout.main}</span>{workout.structuredBlocks&&<ol aria-label="Blocchi workout osservati">{workout.structuredBlocks.map((block,index)=><li key={`${workout.id}:${index}`}>{block.type} · {block.distanceM===null?'distanza n/d':`${Math.round(block.distanceM)} m`} · {block.durationS===null?'durata n/d':`${Math.round(block.durationS/60)} min`}</li>)}</ol>}{workout.warmup&&<small>Riscaldamento: {workout.warmup}</small>}{workout.cooldown&&<small>Defaticamento: {workout.cooldown}</small>}{workout.notes&&<small>{workout.notes}</small>}</li>)}</ul></details>)}
      {!saved&&<button type="button" className="primary" onClick={()=>void save()} disabled={busy||unavailable||!proposal.proposalKey}><RefreshCw size={16}/> Salva bozza Coach</button>}
    </div>}
  </section>;
}
function archiveLoadingText(archive:Archive|null){return !archive?.metadata;}
