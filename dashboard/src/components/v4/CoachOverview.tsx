import type {Archive} from '../../dataApi.ts';
import type {Cycle} from '../../planning/client.ts';
import type {PlanningSnapshot} from '../../planning/usePlanningSnapshot.ts';
import {coachCalendar} from '../../analytics/coachCenter.ts';
import {indexCoverage} from '../../analytics/coverage.ts';
import {cohortKey, efficiency, homogeneousEfficiency} from '../../analytics/efficiency.ts';
import {lastCompleteWeek, windowEnding} from '../../analytics/dates.ts';
import {format, weeklyReport} from '../../analytics/weeklyReport.ts';
import {recovery} from '../../analytics/recovery.ts';
import {loadTotals} from '../../analytics/load.ts';
import {longRunReview} from '../../analytics/longRunReview.ts';

const qualityLabels = {verified: 'Verificata', historical: 'Evidenza storica', conflict: 'Discordante', partial: 'Parziale', unknown: 'Sconosciuta'};

export function CoachOverview({archive, loading, snapshot, cycle, today, day, timezone}: {
  archive: Archive | null; loading: boolean; snapshot: PlanningSnapshot; cycle: Cycle | null;
  today: string; day: string; timezone: string;
}) {
  const calendar = coachCalendar(snapshot, archive, day, today);
  const selected = calendar.days.find(item => item.date === day)!;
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
  const km = (metres: number | null) => metres === null ? 'non disponibile' : `${format(metres / 1000)} km`;

  return <>
    <div className="planning-live__grid">
      <section className="panel planning-live__panel">
        <h3>Riepilogo del giorno</h3>
        <p>{day} · {timezone} · {day === today ? 'Giornata in corso' : 'Report storico'}</p>
        <p>{loading ? 'Archivio in aggiornamento.' : !archive?.metadata ? 'Evidenze V2 indisponibili.' : !calendar.comparable ? 'Giornata fuori dalla finestra acquisita.' : `Copertura attività: ${qualityLabels[selected.status]}.`}</p>
        {day < today && <p>{selected.reason}</p>}
        <p>{selected.planned.length} sedute nel programma · {selected.observed.length} attività osservate</p>
        <p>{archive?.updated_at ? `Ultima sincronizzazione: ${new Date(archive.updated_at).toLocaleString('it-IT', {timeZone: timezone})}` : 'Sincronizzazione sconosciuta'}</p>
        {archive?.acquired && <p>Archivio acquisito {archive.acquired.start} — {archive.acquired.end} · revisione {archive.metadata?.revision}</p>}
        {daily && calendar.comparable && <p>{format(daily.km)} km · {format(daily.hours)} h di corsa{daily.distanceComplete && daily.durationComplete ? '' : ' · metriche parziali o mancanti'}</p>}
      </section>
      <section className="panel planning-live__panel">
        <h3>Prossimo allenamento</h3>
        {calendar.next ? <p><strong>{calendar.next.title}</strong><br/>{calendar.next.session_date} · {calendar.next.sport}</p> : <p>Nessuna seduta successiva nel ciclo.</p>}
        {cycle && <p>Fuso del ciclo: {cycle.timezone}{cycle.timezone !== timezone && ' · diverso dall’archivio, decisioni sospese'}</p>}
      </section>
    </div>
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
    <section className="panel planning-live__panel coach-center__long-runs" aria-labelledby="coach-long-runs-title">
      <h3 id="coach-long-runs-title">Lunghi di corsa · dati osservati</h3>
      <p>Riepilogo dei lunghi di corsa esplicitamente presenti nel Planning. Distanza, sonno e HRV sono osservazioni descrittive: non generano una valutazione fisiologica né modificano il programma.</p>
      {longRuns.length ? <ul>{longRuns.map(row => <li key={row.session.id}>
        <strong>{row.session.session_date} · {row.session.title}</strong>
        <span>{row.stateLabel}</span>
        <small>Target {km(row.targetDistanceM)} · attività associata {km(row.activity?.distance_m ?? null)}{row.distanceDifferenceM !== null ? ` · differenza osservata ${row.distanceDifferenceM > 0 ? '+' : ''}${format(row.distanceDifferenceM / 1000)} km` : ''}</small>
        <small>Contesto dello stesso giorno{row.recoveryContext === 'conflict' ? ' · righe Recovery discordanti' : ''}: sonno {row.sleepHours === null ? 'non disponibile' : `${format(row.sleepHours)} h`} · HRV {row.hrv === null ? 'non disponibile' : format(row.hrv)}{row.recoveryContext === 'unknown' ? ' · giornata non presente nell’archivio caricato' : ''}</small>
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
  </>;
}
