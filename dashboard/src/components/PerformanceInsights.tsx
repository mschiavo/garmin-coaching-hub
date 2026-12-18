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
const duration = (seconds: number | null) => seconds === null ? '—' :
  (seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds % 3600 / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}` :
    `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`);
const date = (value: string) => new Date(value + 'T12:00:00Z').toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
type ReferencePreference = { accountId: string | null; referenceId: string; raceConfirmed: boolean; currentFormConfirmed: boolean };
const emptyPreference = (accountId: string | null): ReferencePreference => ({ accountId, referenceId: '', raceConfirmed: false, currentFormConfirmed: false });
const preferenceKey = (accountId: string) => `gch.performance-reference.v1.${accountId}`;
function readPreference(accountId: string | null): ReferencePreference {
  if (!accountId) return emptyPreference(null);
  try {
    const raw = window.localStorage.getItem(preferenceKey(accountId));
    if (!raw) return emptyPreference(accountId);
    const value = JSON.parse(raw) as Partial<ReferencePreference>;
    if (typeof value.referenceId !== 'string' || typeof value.raceConfirmed !== 'boolean' ||
      typeof value.currentFormConfirmed !== 'boolean') return emptyPreference(accountId);
    return { accountId, referenceId: value.referenceId, raceConfirmed: value.raceConfirmed,
      currentFormConfirmed: value.raceConfirmed && value.currentFormConfirmed };
  } catch { return emptyPreference(accountId); }
}

export function PerformanceInsights({ accountId, activities, daily, archive, period, today, covered }: {
  accountId: string | null; activities: ActivityRow[]; daily: DailyRow[]; archive: Archive; period: Period; today: string; covered: Covered;
}) {
  const [preference, setPreference] = React.useState<ReferencePreference>(() => emptyPreference(null));
  React.useEffect(() => setPreference(readPreference(accountId)), [accountId]);
  React.useEffect(() => {
    if (!accountId || preference.accountId !== accountId) return;
    try {
      const key = preferenceKey(accountId);
      if (preference.referenceId || preference.raceConfirmed || preference.currentFormConfirmed)
        window.localStorage.setItem(key, JSON.stringify({ referenceId: preference.referenceId,
          raceConfirmed: preference.raceConfirmed, currentFormConfirmed: preference.currentFormConfirmed }));
      else window.localStorage.removeItem(key);
    } catch { /* Storage may be disabled; current-session controls remain usable. */ }
  }, [accountId, preference]);
  const activePreference = preference.accountId === accountId ? preference : emptyPreference(accountId);
  const referenceId = activePreference.referenceId;
  const raceConfirmed = activePreference.raceConfirmed;
  const currentFormConfirmed = activePreference.currentFormConfirmed;
  const updatePreference = (patch: Partial<Omit<ReferencePreference, 'accountId'>>) =>
    setPreference(previous => ({ ...(previous.accountId === accountId ? previous : emptyPreference(accountId)), ...patch, accountId }));
  const windows = volumeWindows(activities, period, today, covered);
  const weeks = weeklyVolume(activities, period, today, covered).slice(-12);
  const latestWeek = lastCompleteWeek(period.end, today);
  const paceAtHr = comparePaceAtSimilarHeartRate(activities, latestWeek, covered);
  const hrAtPace = compareHeartRateAtSimilarPace(activities, latestWeek, covered);
  const recoveryData = verifiedRecovery(daily, archive, period, today);
  const candidates = raceTestCandidates(activities, period, covered);
  const reference = candidates.find(row => String(row.id) === referenceId);
  const predictions = raceConfirmed ? conditionalRacePredictions(reference) : [];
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
          <label>Attività candidata da verificare
            <select aria-label="Attività candidata gara o test" value={referenceId} onChange={event => updatePreference({ referenceId: event.target.value, raceConfirmed: false, currentFormConfirmed: false })}>
              <option value="">Seleziona un’attività</option>{candidates.map(row => <option key={row.id} value={String(row.id)}>{row.date} · {row.name || 'Attività senza nome'} · {number(row.distance_m! / 1000, 2)} km · Garmin {duration(row.duration_s)} · movimento {row.moving_duration_s == null ? 'non disponibile' : duration(row.moving_duration_s)} · {row.candidateReason === 'name' ? 'nome gara/test' : 'distanza compatibile'}</option>)}
            </select>
          </label>
          {reference ? <div className="performance-insights__reference" aria-label="Dati del riferimento selezionato">
            <p><strong>{reference.name || 'Attività senza nome'}</strong> · {date(reference.date)} · {number(reference.distance_m! / 1000, 2)} km · durata Garmin registrata {duration(reference.duration_s)} · tempo in movimento Garmin {reference.moving_duration_s === undefined ? 'non esposto dall’API corrente' : reference.moving_duration_s === null ? 'non disponibile nei dati' : duration(reference.moving_duration_s)}{reference.average_hr ? ` · FC media ${number(reference.average_hr, 0)} bpm` : ''}.</p>
            <p>Durata Garmin e tempo in movimento sono campi distinti; nessuno dei due viene presentato come tempo ufficiale. Riegel usa la durata Garmin registrata mostrata sopra.</p>
            {reference.candidateReason === 'distance' ? <p role="note">La distanza vicina a una misura standard identifica soltanto una candidata da revisionare: non dimostra che fosse una gara o un test.</p> : null}
            <label className="performance-insights__confirm"><input type="checkbox" checked={raceConfirmed} disabled={!reference} onChange={event => updatePreference({ raceConfirmed: event.target.checked, currentFormConfirmed: event.target.checked && currentFormConfirmed })}/>
              Confermo che questa attività era una gara o un test.</label>
            <label className="performance-insights__confirm"><input type="checkbox" checked={currentFormConfirmed} disabled={!raceConfirmed} onChange={event => updatePreference({ currentFormConfirmed: event.target.checked })}/>
              Ritengo che questo riferimento storico rappresenti ancora la mia forma attuale.</label>
            <small>Scelta conservata localmente per l’account autenticato in questo browser; non viene inviata al server.</small>
          </div> : <p>Seleziona una candidata per controllarne i dati. Nessuna attività viene considerata gara/test automaticamente.</p>}
          {raceConfirmed && reference ? <div className="v4-table-scroll performance-insights__table-scroll" role="region" aria-label="Stime condizionate, scorribili orizzontalmente" tabIndex={0}><span className="performance-insights__scroll-hint">Scorri la tabella orizzontalmente per vedere tutte le colonne.</span><table><caption>Stime Riegel condizionate al riferimento storico confermato</caption><thead><tr><th>Distanza</th><th>Tempo stimato</th><th>Riferimento</th></tr></thead><tbody>
            {predictions.map(prediction => <tr key={prediction.distance}><td>{prediction.distance === 21.0975 ? 'Mezza maratona' : prediction.distance + ' km'}</td><td>{prediction.seconds === null ? 'Non disponibile' : duration(prediction.seconds)}</td><td>{date(reference.date)} · {number(reference.distance_m! / 1000, 2)} km</td></tr>)}
          </tbody></table><p>{currentFormConfirmed ? 'Hai indicato che il riferimento storico rappresenta ancora la tua forma attuale; la stima resta comunque un’estrapolazione del modello.' : 'Questa è una proiezione condizionata da un riferimento storico e non descrive automaticamente la forma attuale.'} Non viene mostrato un intervallo di confidenza: non è calibrato sui dati personali. Il modello presuppone preparazione adeguata per la distanza bersaglio.</p>
            <button type="button" onClick={() => updatePreference({ raceConfirmed: false, currentFormConfirmed: false })}>Revoca conferma</button></div>
            : <p>Le proiezioni restano nascoste finché non confermi esplicitamente che l’attività selezionata era una gara o un test. Questa scelta vale per la sessione corrente.</p>}
        </div> : <DataState kind="empty">Previsione non disponibile. Servono, negli ultimi 90 giorni, una corsa nominata come gara/test oppure una corsa su strada vicina a una distanza standard, con durata e copertura verificata. Una candidata per distanza richiede verifica esplicita; le corse facili non vengono usate automaticamente come prestazioni massimali.</DataState>}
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
