# Performance Insights V1

## Stato

Implementata sul branch `feature/performance-insights-v1`, a partire dalla V4.5 Data Consolidation (`fe1657fc3551b8d07fdc3d37a3763ad54d072256`). Nessuna produzione, migration, writer, backup o configurazione NAS è stata modificata.

## Funzionalità

- Nuova sezione dashboard **Stato di forma e prestazioni** con continuità, volume, confronti di efficienza, metriche Recovery e stime condizionate.
- Volumi e confronti 4/8/12 settimane basati su settimane ISO complete e copertura verificata. Una settimana senza corse vale zero soltanto se la sorgente attività è stata verificata; copertura ignota o distanza mancante resta sconosciuta.
- Confronti descrittivi tra corse omogenee tramite le coorti esistenti: tipo e fascia distanza, FC entro 10 bpm per il confronto del ritmo; fascia ritmo di 60 s/km per il confronto della FC; almeno tre osservazioni per finestra e copertura verificata.
- Recovery riusa la baseline mediana personale già presente e include solo giornate con copertura specifica disponibile. Non calcola readiness o giudizi clinici.
- Stime 5 km, 10 km e mezza maratona basate sul modello empirico di Riegel già presente. Sono mostrate solo da un’attività recente identificata esplicitamente come gara/test, dopo conferma dell’atleta. Non sono mostrati intervalli non calibrati; i riferimenti storici non sono presentati come prova automatica della forma attuale. Riegel descrive una relazione empirica tra record e resistenza; un successivo studio su runner ricreativi non costituisce garanzia per il singolo atleta ([Riegel, 1981](https://www.rrtc.net/Articles/ARHE.pdf); [study](https://pmc.ncbi.nlm.nih.gov/articles/PMC5000509/)).
- Tabelle scrollabili con indicazione esplicita su mobile; grafici con unità e periodo; spiegazione di metodo, copertura e limiti.

## Verifica su archivio reale isolato

È stato verificato il checksum del backup autorizzato e ripristinata una copia limitata alle tre tabelle Garmin necessarie in PostgreSQL effimero, rete disabilitata e volume temporaneo. Il recupero ha prodotto l’inventario storico noto di 122 attività (108 `running`, 1 `trail_running`, 1 `indoor_cycling`, 12 `walking`), 338 giornate metriche e 2028 righe coverage. La dashboard considera quindi le corse e il trail per i volumi, non tutte le attività.

Il calcolo sullo snapshot ha mostrato che il confronto ritmo/FC comparabile non raggiungeva le condizioni minime; il confronto FC/ritmo disponeva invece di coorti sufficienti. Le metriche Recovery disponevano di copertura e baseline, mentre non è stato trovato un riferimento gara/test idoneo per le stime. Nessun ritmo, misura Recovery, data o nome personale è stato salvato nel repository. Queste evidenze riguardano il backup storico, non lo stato corrente del NAS.

## Test

- `npm run build`: superato.
- `npm run test:analytics`: 68 superati.
- `npm run test:load`: 5 superati.
- `npm run test:charts`: 65 superati, 5 saltati già previsti nel progetto.
- `npx playwright test tests/performance-insights.spec.ts`: 4 superati tra desktop e mobile, inclusi coverage ignota, dati verificati, gate esplicito delle stime e scorrimento delle tabelle.
- Test analytics dedicati: coverage ignota vs settimana verificata a zero, distanza assente, confronti omogenei e minimi campioni, Recovery verificato, rifiuto di stime senza riferimento credibile.
- `git diff --check`: superato prima della consegna.

Gli screenshot Playwright sono generati con fixture sintetiche e rimangono esclusi dal pacchetto sorgente.

## Limiti e stato operativo

- Efficienza è descrittiva: non controlla integralmente superficie, pendenza, vento, temperatura, soste e struttura della seduta.
- Le stime dipendono da un riferimento gara/test esplicito e dalla conferma dell’atleta; non valutano da sole l’adeguatezza della preparazione alla distanza bersaglio.
- L’esito della sincronizzazione automatica NAS delle 02:30 successiva al rilascio del 13 dicembre 2026 non è verificabile: il marker/job status NAS non era leggibile con i privilegi disponibili. Lo sviluppo non ha richiesto accesso o modifiche al NAS.
- Nessuna migration necessaria. Nessun deploy, push o modifica della V4.5 di produzione.

## Riproduzione

Da `dashboard/`:

```powershell
npm ci
npm run build
npm run test:analytics
npm run test:load
npm run test:charts
```

I test Playwright del componente si eseguono con:

```powershell
npx playwright test tests/performance-insights.spec.ts
```

I dataset browser sono sintetici; il controllo sul backup reale è stato eseguito separatamente in ambiente PostgreSQL effimero e non è riprodotto dai test UI.
