import type {Archive} from '../../dataApi.ts';
import type {Cycle} from '../../planning/client.ts';
import type {PlanningSnapshot} from '../../planning/usePlanningSnapshot.ts';
import type {AthleteGoal} from '../../analytics/coaching.ts';
import {coachCalendar, coachWeekFacts} from '../../analytics/coachCenter.ts';
import {indexCoverage} from '../../analytics/coverage.ts';
import {cohortKey, efficiency, homogeneousEfficiency} from '../../analytics/efficiency.ts';
import {lastCompleteWeek, windowEnding} from '../../analytics/dates.ts';
import {format, weeklyReport} from '../../analytics/weeklyReport.ts';
import {recovery} from '../../analytics/recovery.ts';
import {loadTotals} from '../../analytics/load.ts';
import {longRunReview} from '../../analytics/longRunReview.ts';
import {coachWeeklyVolume} from '../../analytics/coachWeekly.ts';
import {recoveryWeekEvidence} from '../../analytics/recoveryCoverage.ts';
import {color, loadWeekLabel, Plot} from '../../charts.tsx';

const qualityLabels = {verified: 'Verificata', historical: 'Evidenza storica', conflict: 'Discordante', partial: 'Parziale', unknown: 'Sconosciuta'};
const recoveryLabels: Record<string, string> = {available: 'acquisizione conclusa', confirmed_empty: 'assenza confermata', partial: 'parziale o giornata in corso', failed: 'ultimo tentativo fallito', unsupported: 'fonte non supportata', unknown: 'copertura sconosciuta', historical: 'dato presente non verificato', conflict: 'discordante', not_due: 'giorno futuro'};

export function CoachOverview({archive, loading, snapshot, cycle, goal, today, day, timezone}: {
  archive: Archive | null; loading: boolean; snapshot: PlanningSnapshot; cycle: Cycle | null;
  goal: AthleteGoal|null;
  today: string; day: string; timezone: string;
}) {
  const calendar = coachCalendar(snapshot, archive, day, today);
  const selected = calendar.days.find(item => item.date === day)!;
  const selectedWorkouts=selected.planned.filter(item=>item.session.sport!=='rest'&&item.session.session_type!=='rest');
  const selectedRest=selected.planned.filter(item=>item.session.sport==='rest'||item.session.session_type==='rest');
  const covered = indexCoverage(archive, today);
  const lastWeek = lastCompleteWeek(day, day);
  const comparison = homogeneousEfficiency(efficiency(archive?.activities ?? []), lastWeek,
    period => !!archive?.requested && period.start >= archive.requested.start &&
      period.end <= archive.requested.end && covered(period));
  const weekly = archive?.acquired && archive.requested
    ? weeklyReport(archive.activities, archive.daily, comparison.runs, calendar.start,
        {...archive.requested, end: day < archive.requested.end ? day : archive.requested.end},
        archive.acquired, today, comparison.runs[0] ? cohortKey(comparison.runs[0].cohort) : '', covered)
    : null;
  const daily = archive ? loadTotals(archive.activities, {start: day, end: day}, covered) : null;
  const signals = recovery(archive?.daily ?? [], windowEnding(day, 28));
  const longRuns = longRunReview(snapshot, archive, today);
  const allLongRuns = longRunReview(snapshot, archive, today, 52);
  const weekFacts = coachWeekFacts(calendar, today);
  const weeklyVolume = coachWeeklyVolume(archive, cycle, today, allLongRuns, covered);
  const weeklyRecovery = recoveryWeekEvidence(archive, {start: calendar.start, end: calendar.end}, today);
  const km = (metres: number | null) => metres === null ? 'non disponibile' : `${format(metres / 1000)} km`;
  const recoveryValue = (measure: {value: number | null; state: string}, unit = '') => measure.value === null
    ? `non disponibile · ${recoveryLabels[measure.state]}` : `${format(measure.value)}${unit} · ${recoveryLabels[measure.state]}`;
  const goalValue=goal===null?null:goal.kind==='race'
    ? `${Math.floor((goal.target??0)/3600)}h ${String(Math.floor(((goal.target??0)%3600)/60)).padStart(2,'0')}m`
    : goal.kind==='distance'&&goal.unit==='m'?`${format((goal.target??0)/1000)} km`
    : `${format(goal.target)} ${goal.unit}`;

  return <>
    <div className="planning-live__grid">
      <section className="panel planning-live__panel">
        <h3>Riepilogo del giorno</h3>
        <p>{day} · {timezone} · {day === today ? 'Giornata in corso' : 'Report storico'}</p>
        {goal&&<p><strong>Obiettivo atleta:</strong> {goalValue}{goal.targetDate?` entro ${goal.targetDate}`:''} · {goal.provenance}</p>}
        <p>{loading ? 'Archivio in aggiornamento.' : !archive?.metadata ? 'Evidenze V2 indisponibili.' : !calendar.comparable ? 'Giornata fuori dalla finestra acquisita.' : `Copertura attività: ${qualityLabels[selected.status]}.`}</p>
        {day < today && <p>{selected.reason}</p>}
        <p>{selectedWorkouts.length} sedute nel programma · {selectedRest.length ? `${selectedRest.length} riposo/indisponibilità` : 'nessun riposo pianificato'} · {selected.observed.length} attività osservate</p>
        {selected.planned.length > 0 && <ul className="coach-center__today-sessions">{selected.planned.map(({session,state}) =>
          <li key={session.id}><strong>{session.title}</strong> · {state}
            {session.sport !== 'rest' && session.target_distance_m && <small> · {format(Number(session.target_distance_m)/1000)} km</small>}
            {session.sport !== 'rest' && session.target_duration_s && <small> · {format(Number(session.target_duration_s)/60)} min</small>}
            {session.description && session.sport !== 'rest' && <small>{session.description}</small>}
            {session.workout_spec && <details><summary>Blocchi della seduta</summary><ol>{session.workout_spec.blocks.map((block,index)=><li key={`${session.id}:block:${index}`}>{block.type} · {block.distanceM===null?'distanza n/d':`${format(block.distanceM)} m`} · {block.durationS===null?'durata n/d':`${format(block.durationS/60)} min`}</li>)}</ol><small>Provenienza: {session.workout_spec.provenance}</small></details>}
          </li>)}</ul>}
        <p>{archive?.updated_at ? `Ultima sincronizzazione: ${new Date(archive.updated_at).toLocaleString('it-IT', {timeZone: timezone})}` : 'Sincronizzazione sconosciuta'}</p>
        {archive?.acquired && <p>Archivio acquisito {archive.acquired.start} — {archive.acquired.end} · revisione {archive.metadata?.revision}</p>}
        {daily && calendar.comparable && <p>{format(daily.km)} km · {format(daily.hours)} h di corsa{daily.distanceComplete && daily.durationComplete ? '' : ' · metriche parziali o mancanti'}</p>}
      </section>
      <section className="panel planning-live__panel">
        <h3>Prossimo allenamento</h3>
        {calendar.next ? <><p><strong>{calendar.next.title}</strong><br/>{calendar.next.session_date} · {calendar.next.sport}
          {calendar.next.target_distance_m && <span> · {format(Number(calendar.next.target_distance_m)/1000)} km</span>}
          {calendar.next.target_duration_s && <span> · {format(Number(calendar.next.target_duration_s)/60)} min</span>}</p>
          {calendar.next.description && <p className="coach-center__workout-description">{calendar.next.description}</p>}
          {calendar.next.workout_spec && <details><summary>Struttura verificata della seduta</summary><ol>{calendar.next.workout_spec.blocks.map((block,index)=><li key={`${calendar.next!.id}:block:${index}`}>{block.type} · {block.distanceM===null?'distanza n/d':`${format(block.distanceM)} m`} · {block.durationS===null?'durata n/d':`${format(block.durationS/60)} min`}</li>)}</ol></details>}
        </> : <p>Nessuna seduta successiva nel ciclo.</p>}
        {cycle && <p>Fuso del ciclo: {cycle.timezone}{cycle.timezone !== timezone && ' · diverso dall’archivio, decisioni sospese'}</p>}
      </section>
    </div>
    <details className="coach-center__insights">
      <summary>Analisi, carico, Recovery e calendario · evidenze e limiti</summary>
    <section className="panel planning-live__panel coach-center__weekly-summary" aria-labelledby="coach-week-summary-title">
      <h3 id="coach-week-summary-title">Riepilogo coach · settimana ISO</h3>
      <p>{calendar.start} — {calendar.end} · {calendar.end < today ? 'settimana conclusa' : 'settimana in corso'}{weekly?.partial || !weekly?.totals.complete ? ' · periodo parziale o copertura non verificata' : ' · periodo verificato'}</p>
      <p><strong>Planning:</strong> {weekFacts.planned} pianificate · {weekFacts.linked} associate e verificate · {weekFacts.manual} completamenti manuali · {weekFacts.completedUnverified} completamenti senza link verificabile · {weekFacts.unlinkedSameDay} con attività presenti ma non associate · {weekFacts.sessionConflicts} con evidenze discordanti · {weekFacts.sessionUncertain} non valutabili.</p>
      <p><strong>Attività registrate:</strong> {weekly?.totals.runs ?? 0} corse nella finestra osservata. <strong>Associazioni:</strong> {weekFacts.unlinkedActivities} attività senza link · {weekFacts.outsideCycleActivities} link fuori dal ciclo · {weekFacts.unverifiedActivities} non verificati · {weekFacts.conflictingActivities} discordanti.</p>
      <p><strong>Copertura:</strong> {weekFacts.noActivityVerifiedDays} giorni passati senza attività rilevata con copertura verificata · {weekFacts.unknownCoverageDays} giorni con copertura parziale, storica o sconosciuta.</p>
      <p><strong>Volume registrato:</strong> {format(weekly?.totals.km)} km · {format(weekly?.totals.hours)} h · {weekly?.totals.distanceCount ?? 0}/{weekly?.totals.runs ?? 0} distanze e {weekly?.totals.durationCount ?? 0}/{weekly?.totals.runs ?? 0} durate disponibili{weekly?.partial || !weekly?.totals.complete ? ' · somma non rappresenta una settimana completa verificata' : ''}.</p>
      <p><strong>Lunghi associati:</strong> {weeklyVolume.find(row => row.week === calendar.start)?.verifiedLongRuns ?? 0} con associazione verificata nella settimana selezionata. Nessuna attività viene classificata come lungo in base alla sola distanza.</p>
      <details className="coach-center__recovery-coverage"><summary>Copertura Recovery per fonte · contesto descrittivo</summary>
        <p>La disponibilità simultanea di metriche e allenamenti non dimostra un rapporto causale né definisce la prontezza atletica.</p>
        <ul>{weeklyRecovery.map(item => <li key={item.source}><strong>{({sleep: 'Sonno', hrv: 'HRV', body_battery: 'Body Battery', stress: 'Stress', daily_summary: 'Daily summary'} as Record<string, string>)[item.source]}</strong>: {item.counts.available}/{item.days} giorni con dato e acquisizione conclusa · {item.counts.confirmed_empty} assenze confermate · {item.counts.partial + item.counts.failed + item.counts.conflict} parziali, falliti o discordanti · {item.counts.historical} dato storico non verificato · {item.counts.unknown} sconosciuti.</li>)}</ul>
        {weeklyRecovery.every(item => item.days === 0) && <p>Nessuna giornata Recovery confrontabile nella finestra acquisita.</p>}
      </details>
    </section>
    <section className="panel planning-live__panel">
      <h3>Settimana ISO</h3>
      <p>{calendar.start} — {calendar.end} · {calendar.end >= today ? 'Aperta' : 'Conclusa'}{!weekly || weekly.partial || !weekly.totals.complete ? ' · evidenze parziali' : ''}</p>
      <p>{calendar.days.reduce((total, entry) => total + entry.planned.length, 0)} sedute nel programma della settimana</p>
      {weekly && <p>Training Load · {format(weekly.totals.km)} km · {format(weekly.totals.hours)} h · {weekly.totals.runs} corse registrate{!weekly.totals.distanceComplete || !weekly.totals.durationComplete ? ' · misure incomplete' : ''}</p>}
      <p>Efficiency · {comparison.change !== null ? `${format(comparison.change)}% · coorte ${comparison.key}` :
        comparison.complete ? 'Campioni insufficienti per una coorte omogenea' : 'Copertura delle finestre non verificata'}</p>
      <p>Attività Garmin · {comparison.previousPeriod.start} — {comparison.previousPeriod.end} ({comparison.previous} campioni) · {comparison.recentPeriod.start} — {comparison.recentPeriod.end} ({comparison.recent} campioni)</p>
      <details><summary>Recovery descrittivo</summary><ul>{signals.map(signal => <li key={signal.key}>
        {signal.label} · {signal.latest ? `${format(signal.latest.value)} ${signal.unit} il ${signal.latest.date}` : 'misura non disponibile'}
        {' · '}baseline {format(signal.baseline)} ({signal.baselineCount}/28 giorni)
      </li>)}</ul></details>
    </section>
    <section className="panel planning-live__panel coach-center__volume" aria-labelledby="coach-volume-title">
      <h3 id="coach-volume-title">Volume di corsa nel ciclo</h3>
      <p>Settimane ISO del ciclo e dell’archivio selezionati. Le somme mostrano solo le registrazioni presenti; ogni settimana con finestra incompleta o metriche mancanti resta marcata come parziale.</p>
      {weeklyVolume.some(row => row.km !== null) && <Plot title="Distanza settimanale osservata" subtitle="Blu = settimana completa verificata · ambra = somma parziale o copertura non verificata" data={weeklyVolume.map(row => ({week: row.week, label: loadWeekLabel(row.week), verifiedKm: row.distanceComplete ? row.km : null, partialKm: row.distanceComplete ? null : row.km, runs: row.runs, partial: row.partial}))} series={[{key: 'verifiedKm', name: 'Verificata', color: color.blue}, {key: 'partialKm', name: 'Parziale / ignota', color: color.amber}]} kind="bar" height={230} meta={{x: 'Settimana ISO (lunedì)', y: 'Distanza registrata (km)', unit: 'km', zero: true}}/>}
      {!weeklyVolume.some(row => row.km !== null) && <p role="status">La distanza settimanale non è valutabile nella finestra acquisita.</p>}
      {weeklyVolume.length > 0 && <details><summary>Dettaglio settimanale di volume, uscite e lunghi</summary>
        <div className="coach-center__volume-mobile">{weeklyVolume.map(row => <article key={row.week}><h4>Settimana dal {row.week}</h4><dl>
          <div><dt>Distanza registrata</dt><dd>{format(row.km)} km{!row.distanceComplete && row.km !== null ? ' · parziale' : ''}</dd></div>
          <div><dt>Uscite</dt><dd>{row.runs}</dd></div>
          <div><dt>Durata registrata</dt><dd>{format(row.hours)} h{!row.durationComplete && row.hours !== null ? ' · parziale' : ''}</dd></div>
          <div><dt>Lunghi associati verificati</dt><dd>{row.verifiedLongRuns} · {format(row.verifiedLongKm)} km</dd></div>
          <div><dt>Copertura</dt><dd>{row.covered && row.distanceComplete && row.durationComplete ? 'Settimana completa verificata' : `Parziale o sconosciuta · ${row.observed.start} — ${row.observed.end}`}</dd></div>
        </dl></article>)}</div>
        <div className="v4-table-scroll coach-center__volume-desktop"><table><caption>Attività di corsa per settimana ISO nel ciclo selezionato</caption><thead><tr><th scope="col">Settimana dal</th><th scope="col">Distanza registrata</th><th scope="col">Uscite</th><th scope="col">Durata registrata</th><th scope="col">Lunghi associati verificati</th><th scope="col">Copertura</th></tr></thead><tbody>{weeklyVolume.map(row => <tr key={row.week}><th scope="row">{row.week}</th><td>{format(row.km)} km{!row.distanceComplete && row.km !== null ? ' · parziale' : ''}</td><td>{row.runs}</td><td>{format(row.hours)} h{!row.durationComplete && row.hours !== null ? ' · parziale' : ''}</td><td>{row.verifiedLongRuns} · {format(row.verifiedLongKm)} km</td><td>{row.covered && row.distanceComplete && row.durationComplete ? 'Settimana completa verificata' : `Parziale o sconosciuta · ${row.observed.start} — ${row.observed.end}`}</td></tr>)}</tbody></table></div>
      </details>}
      {weeklyVolume.length === 0 && <p>Nessuna settimana confrontabile tra ciclo selezionato e archivio acquisito.</p>}
    </section>
    <section className="panel planning-live__panel coach-center__long-runs" aria-labelledby="coach-long-runs-title">
      <h3 id="coach-long-runs-title">Lunghi di corsa · dati osservati</h3>
      <p>Riepilogo dei lunghi di corsa esplicitamente presenti nel Planning. Distanza, sonno e HRV sono osservazioni descrittive: non generano una valutazione fisiologica né modificano il programma.</p>
      {longRuns.length ? <ul>{longRuns.map(row => <li key={row.session.id}>
        <strong>{row.session.session_date} · {row.session.title}</strong>
        <span>{row.stateLabel}</span>
        <small>Target {km(row.targetDistanceM)} · attività associata {km(row.activity?.distance_m ?? null)}{row.distanceDifferenceM !== null ? ` · differenza osservata ${row.distanceDifferenceM > 0 ? '+' : ''}${format(row.distanceDifferenceM / 1000)} km` : ''}</small>
        <small>Contesto dello stesso giorno · non causale: sonno {recoveryValue(row.recovery.sleep, ' h')} · HRV {recoveryValue(row.recovery.hrv, ' ms')}</small>
        <details><summary>Body Battery e stress · {recoveryLabels[row.recoveryContext] ?? 'copertura sconosciuta'}</summary><p>Caricata {recoveryValue(row.recovery.batteryCharged)} · scaricata {recoveryValue(row.recovery.batteryDrained)} · stress {recoveryValue(row.recovery.stress)}</p></details>
      </li>)}</ul> : <p>Nessun lungo di corsa presente nel ciclo selezionato.</p>}
    </section>
    <section className="panel planning-live__panel coach-center__calendar">
      <h3>Programma ed eseguito</h3>
      {calendar.days.map(entry => <article key={entry.date} className="coach-center__day">
        <h4>{entry.date}{entry.date === day ? ' · selezionata' : ''}</h4>
        <small>{qualityLabels[entry.status]}</small>
        <ul>{entry.planned.map(({session, state, links, activity}) => <li key={session.id}>
          <strong>{session.title}</strong> · {state}
          {links.length > 0 && <span> · {links.length} link</span>}
          {state === 'Associata' && activity && <small className="coach-center__comparison">
            {activity.date} · {activity.name ?? activity.type}
            {session.target_distance_m && activity.distance_m != null && ` · ${activity.distance_m} m / ${session.target_distance_m} m previsti`}
            {session.target_duration_s && activity.duration_s != null && ` · ${activity.duration_s} s / ${session.target_duration_s} s previsti`}
          </small>}
        </li>)}
        {entry.observed.filter(item => item.association !== 'Associata a questo ciclo').map(({activity, association}) =>
          <li key={activity.id}>{activity.name ?? activity.type ?? 'Attività Garmin'} · {association}</li>)}</ul>
      </article>)}
    </section>
    </details>
  </>;
}
