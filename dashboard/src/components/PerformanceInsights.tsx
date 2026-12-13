import React from 'react';
import { Activity, Gauge, HeartPulse, Moon, TrendingUp } from 'lucide-react';
import { Plot, color } from '../charts';
import { compareHeartRateAtSimilarPace, comparePaceAtSimilarHeartRate, conditionalRacePredictions, formSignal, raceTestCandidates, verifiedRecovery, volumeWindows, weeklyVolume } from '../analytics/performanceInsights';
import { lastCompleteWeek, type ActivityRow, type DailyRow, type Period } from '../analytics/dates';
import type { Archive } from '../dataApi';
import type { Covered } from '../analytics/coverage';
import { ChartPanel } from './v4/ChartPanel';
import { DataState } from './v4/DataState';

const number = (value: number | null, digits = 1) => value === null || !Number.isFinite(value)
  ? '—' : value.toLocaleString('it-IT', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pace = (seconds: number | null) => seconds === null ? '—' : Math.floor(seconds / 60) + ':' + String(Math.round(seconds % 60)).padStart(2, '0');
const duration = (seconds: number | null) => seconds === null ? '—' : Math.floor(seconds / 3600) + ' h ' + Math.floor(seconds % 3600 / 60) + ' min';
const date = (value: string) => new Date(value + 'T12:00:00Z').toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

export function PerformanceInsights({ activities, daily, archive, period, today, covered }: {
  activities: ActivityRow[]; daily: DailyRow[]; archive: Archive; period: Period; today: string; covered: Covered;
}) {
  const [referenceId, setReferenceId] = React.useState('');
  const [confirmed, setConfirmed] = React.useState(false);
  const windows = volumeWindows(activities, period, today, covered);
  const weeks = weeklyVolume(activities, period, today, covered).slice(-12);
  const latestWeek = lastCompleteWeek(period.end, today);
  const paceAtHr = comparePaceAtSimilarHeartRate(activities, latestWeek, covered);
  const hrAtPace = compareHeartRateAtSimilarPace(activities, latestWeek, covered);
  const recoveryData = verifiedRecovery(daily, archive, period, today);
  const candidates = raceTestCandidates(activities, period, covered);
  const reference = candidates.find(row => String(row.id) === referenceId);
  const predictions = confirmed ? conditionalRacePredictions(reference) : [];
  const stateSignal = formSignal(paceAtHr, hrAtPace);
  const state = stateSignal.state;
  const stateReason = stateSignal.reason;
  const changeText = (km: number | null) => km === null ? 'confronto non disponibile' : (km > 0 ? '+' : '') + number(km, 1) + ' km';
  return <section className="performance-insights" aria-label="Stato di forma e prestazioni">
    <DataState kind={archive.metadata ? 'available' : 'partial'} title={state}>
      {stateReason} Periodo di confronto: {date(paceAtHr.period.start)} – {date(paceAtHr.period.end)}.
      {archive.metadata ? ' La copertura V2 distingue giornate verificate e sconosciute.' : ' API legacy: la copertura è sconosciuta e i confronti che la richiedono restano non disponibili.'}
    </DataState>

    <div className="v4-metric-grid performance-insights__summary">
      <article className="v4-metric-card"><div className="v4-metric-card__top"><h2>Continuità · ultime 4 settimane complete</h2><Activity size={18}/></div>
        <div className="v4-metric-card__value"><strong>{windows[0]?.runs ?? '—'}</strong><span>corse</span></div>
        <p className="v4-metric-card__detail">La settimana senza copertura non viene conteggiata come settimana a zero corse.</p></article>
      <article className="v4-metric-card"><div className="v4-metric-card__top"><h2>Volume recente</h2><TrendingUp size={18}/></div>
        <div className="v4-metric-card__value"><strong>{number(windows[0]?.meanKm ?? null)}</strong><span>km / settimana</span></div>
        <p className="v4-metric-card__detail">{windows[0]?.complete ? 'Media di 4 settimane ISO complete e coperte.' : 'Servono 4 settimane complete, coperte e con distanze valide.'}</p></article>
      <article className="v4-metric-card"><div className="v4-metric-card__top"><h2>Ritmo a FC comparabile</h2><Gauge size={18}/></div>
        <div className="v4-metric-card__value"><strong>{pace(paceAtHr.available ? paceAtHr.recentPace : null)}</strong><span>min/km</span></div>
        <p className="v4-metric-card__detail">{paceAtHr.available ? 'Mediana recente · FC nella stessa fascia di 10 bpm.' : paceAtHr.reason}</p></article>
      <article className="v4-metric-card"><div className="v4-metric-card__top"><h2>HRV rispetto alla baseline personale</h2><HeartPulse size={18}/></div>
        <div className="v4-metric-card__value"><strong>{number(recoveryData.find(item => item.key === 'hrv')?.latest?.value ?? null)}</strong><span>ms</span></div>
        <p className="v4-metric-card__detail">{recoveryData.find(item => item.key === 'hrv')?.baseline === null || !recoveryData.find(item => item.key === 'hrv')?.baseline
          ? 'Baseline non disponibile: servono almeno 14 giornate precedenti verificate.' : 'Baseline personale basata sui 28 giorni precedenti.'}</p></article>
    </div>

    <div className="performance-insights__grid">
      <ChartPanel title="Evoluzione del volume podistico" description="Solo settimane ISO complete e con copertura verificata. I km non sono Training Load fisiologico." unit="km / settimana"
        table={<div className="v4-table-scroll performance-insights__table-scroll" role="region" aria-label="Tabella volumi recenti, scorribile orizzontalmente" tabIndex={0}><span className="performance-insights__scroll-hint">Scorri la tabella orizzontalmente per vedere tutte le colonne.</span><table><caption>Riepilogo volumi recenti e periodo precedente</caption><thead><tr><th>Finestra</th><th>Km nel periodo</th><th>Media km/settimana</th><th>Corse</th><th>Più lungo</th><th>vs finestra prima</th></tr></thead><tbody>
          {windows.map(window => <tr key={window.weeks}><td>{window.weeks} settimane</td><td>{number(window.km)}</td><td>{number(window.meanKm)}</td><td>{window.runs ?? '—'}</td><td>{window.longestKm === null ? '—' : number(window.longestKm) + ' km'}</td><td>{changeText(window.changeKm)}</td></tr>)}
        </tbody></table></div>}>
        {weeks.some(week => week.km !== null) ? <>
          <p className="performance-insights__trend">{windows[0]?.changeKm === null || windows[0]?.changeKm === undefined ? 'Trend volume: non determinabile senza due finestre complete e coperte.' :
            'Trend volume 4 settimane: ' + (windows[0].changeKm > 0 ? 'crescente' : windows[0].changeKm < 0 ? 'decrescente' : 'stabile') +
            ' (' + changeText(windows[0].changeKm) + ' rispetto alle 4 settimane precedenti).'}</p>
          <Plot title="Chilometri per settimana completa" subtitle="Settimana ISO da lunedì a domenica · copertura completa richiesta" data={weeks.map(week => ({ label: week.week, km: week.km }))}
            series={[{ key: 'km', name: 'km', color: color.blue }]} kind="bar" meta={{ x: 'Lunedì della settimana ISO', y: 'Distanza (km)', unit: 'km', zero: true }}/>
          <div className="v4-table-scroll performance-insights__table-scroll" role="region" aria-label="Settimane recenti, scorribili orizzontalmente" tabIndex={0}><span className="performance-insights__scroll-hint">Scorri la tabella orizzontalmente per vedere tutte le colonne.</span><table><caption>Settimane recenti, sedute e lunghi registrati</caption><thead><tr><th>Settimana</th><th>Km</th><th>Corse archiviate</th><th>Lungo</th><th>Stato</th></tr></thead><tbody>
            {weeks.slice(-8).map(week => <tr key={week.week}><td>{date(week.week)}</td><td>{number(week.km)}</td><td>{week.runs}</td><td>{week.longestKm === null ? '—' : number(week.longestKm) + ' km'}</td><td>{week.complete ? 'Completa' : 'Copertura/distanze incomplete'}</td></tr>)}
          </tbody></table></div>
        </> : <DataState kind="empty">Nessuna settimana completa con copertura verificata nell’intervallo. Seleziona un periodo più ampio o aggiorna l’archivio.</DataState>}
      </ChartPanel>

      <ChartPanel title="Efficienza descrittiva della corsa" description="Confronti omogenei, non una misura clinica né prova di adattamento fisiologico." unit="min/km · bpm">
        <div className="performance-insights__comparison">
          <div><h3>Ritmo a frequenza cardiaca simile</h3>{paceAtHr.available ? <p>{pace(paceAtHr.previousPace)} → <strong>{pace(paceAtHr.recentPace)} min/km</strong> · FC mediana {number(paceAtHr.previousHr, 0)} → {number(paceAtHr.recentHr, 0)} bpm. {paceAtHr.previousCount} e {paceAtHr.recentCount} corse.</p> : <p>{paceAtHr.reason}</p>}</div>
          <div><h3>Frequenza cardiaca a ritmo simile</h3>{hrAtPace.available ? <p>{number(hrAtPace.previousHr, 0)} → <strong>{number(hrAtPace.recentHr, 0)} bpm</strong> · ritmo mediano {pace(hrAtPace.previousPace)} → {pace(hrAtPace.recentPace)} min/km. {hrAtPace.previousCount} e {hrAtPace.recentCount} corse.</p> : <p>{hrAtPace.reason}</p>}</div>
        </div>
        <p className="performance-insights__caveat">Superficie, pendenza, temperatura, vento, soste e tipo di seduta non sono pienamente controllati. Se cambiano, il confronto può essere fuorviante. {paceAtHr.available ? paceAtHr.reason : ''}</p>
      </ChartPanel>

      <ChartPanel title="Carico podistico e recupero" description="Il volume in km è un proxy descrittivo; non equivale al Training Load fisiologico Garmin." unit="km · metriche Garmin">
        <div className="performance-insights__recovery">{recoveryData.map(metric => <article key={metric.key}>
          <strong>{metric.label}</strong><span>{number(metric.latest?.value ?? null)} {metric.unit}</span>
          <small>{metric.verifiedDays} giornate con dato verificato nel filtro · baseline: {metric.baseline === null ? 'non disponibile' : number(metric.baseline) + ' ' + metric.unit}</small>
          <small>{metric.key === 'sleep_h' ? <Moon size={12}/> : null} {metric.delta === null ? 'Confronto con baseline non disponibile.' : 'Scostamento descrittivo dalla mediana personale: ' + (metric.delta > 0 ? '+' : '') + number(metric.delta) + ' ' + metric.unit + '.'}</small>
        </article>)}</div>
        <p className="performance-insights__caveat">I dati di sonno, HRV, Body Battery e stress descrivono misure disponibili; non formulano diagnosi o punteggi di readiness. Una singola variazione non genera una valutazione automatica.</p>
      </ChartPanel>

      <ChartPanel title="Stime condizionate sulle distanze" description="Riegel: T₂ = T₁ × (D₂/D₁)^1,06. Estrapolazione da un singolo sforzo, non previsione calibrata." unit="5 km · 10 km · 21,1 km">
        {candidates.length ? <div className="performance-insights__prediction">
          <label>Riferimento recente identificato come gara/test
            <select aria-label="Riferimento gara o test" value={referenceId} onChange={event => { setReferenceId(event.target.value); setConfirmed(false); }}>
              <option value="">Seleziona un’attività</option>{candidates.map(row => <option key={row.id} value={String(row.id)}>{row.date} · {row.name} · {number(row.distance_m! / 1000, 2)} km · {duration(row.duration_s)}</option>)}
            </select>
          </label>
          <label className="performance-insights__confirm"><input type="checkbox" checked={confirmed} disabled={!reference} onChange={event => setConfirmed(event.target.checked)}/>
            Confermo che era uno sforzo di gara/test e che rappresenta la mia forma attuale.</label>
          {confirmed && reference ? <div className="v4-table-scroll performance-insights__table-scroll" role="region" aria-label="Stime condizionate, scorribili orizzontalmente" tabIndex={0}><span className="performance-insights__scroll-hint">Scorri la tabella orizzontalmente per vedere tutte le colonne.</span><table><caption>Stime condizionate alle distanze gara</caption><thead><tr><th>Distanza</th><th>Tempo stimato</th><th>Riferimento</th></tr></thead><tbody>
            {predictions.map(prediction => <tr key={prediction.distance}><td>{prediction.distance === 21.0975 ? 'Mezza maratona' : prediction.distance + ' km'}</td><td>{prediction.seconds === null ? 'Non disponibile' : duration(prediction.seconds)}</td><td>{date(reference.date)} · {number(reference.distance_m! / 1000, 2)} km</td></tr>)}
          </tbody></table><p>Non viene mostrato un intervallo di confidenza: non è calibrato sui dati personali. Il modello presuppone che il riferimento sia rappresentativo e che vi sia preparazione adeguata per la distanza bersaglio.</p></div>
            : <p>La stima resta nascosta finché non confermi natura e rappresentatività del riferimento.</p>}
        </div> : <DataState kind="empty">Previsione non disponibile. Serve, negli ultimi 90 giorni, una corsa nominata come gara/test, con distanza, durata e copertura verificata. Le corse facili non vengono usate come prestazioni massimali.</DataState>}
      </ChartPanel>
    </div>
    <details className="performance-insights__method"><summary>Metodo, affidabilità e limiti</summary>
      <p>Il volume somma le distanze positive delle attività running e trail running; le settimane ISO parziali, senza copertura o con distanza mancante restano sconosciute. Le finestre 4/8/12 settimane vengono confrontate con la finestra precedente della stessa durata solo quando entrambi i periodi sono completi.</p>
      <p>L’efficienza riutilizza le coorti esistenti: stessa tipologia, fascia di distanza e FC per passo a FC simile; per FC a passo simile, fascia di ritmo di 60 s/km. Ogni finestra richiede almeno 3 osservazioni e copertura verificata. Non controlla tutte le condizioni esterne.</p>
      <p>Le metriche di recupero entrano nei confronti solo nei giorni marcati disponibili dalla coverage specifica della sorgente. La baseline è la mediana personale sui 28 giorni precedenti e richiede almeno 14 osservazioni, secondo il modulo Recovery esistente.</p>
      <p>La formula Riegel è una relazione empirica distanza-tempo (P. S. Riegel, “Athletic Records and Human Endurance”, American Scientist 69, 1981). Un’analisi su runner ricreativi ha trovato prestazioni ragionevoli fino alla mezza maratona, ma non garanzia individuale; per questo la stima è mostrata solo dopo conferma esplicita dell’atleta e senza intervalli inventati.</p>
    </details>
  </section>;
}
