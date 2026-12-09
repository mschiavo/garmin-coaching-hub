# Garmin Data Integrity & Analytics Consolidation

## Stato e perimetro

- Branch isolato: `feature/garmin-data-consolidation`.
- Base: `8dc7af150136046a398ce1bdc1c612010e270c82` (commit padre `2d277640ace2b5997627f73d8c826d9a9c8e1df4`).
- Il worktree V4.6 originale, il NAS V4.5, i writer Cloud, backup, cron, ScoutAnalyzer e Home Assistant non sono stati modificati o contattati.
- Nessuna migration, dipendenza, modifica al writer, sincronizzazione Garmin o deploy è stata eseguita.
- I test di scrittura hanno usato PostgreSQL Docker effimero con credenziali e record sintetici. Il backup reale autorizzato è stato ripristinato selettivamente in un container isolato senza rete; il dump include anche Auth/Vault, ma queste parti non sono state ripristinate né interrogate.

## Catena dei dati

| Sorgente | Acquisizione e payload | Persistenza | Conversione/validazione | Esposizione |
|---|---|---|---|---|
| Attività Garmin | `garmin-connect-personal-api-python==1.1.0`; `search_activities(start, limit=50, start_date, end_date)`, pagine fino a 5.000; `get_activity(activityId)` per ogni riga. L'attività usa `startTimeLocal` per la data civile e `activityType.typeKey` per il tipo. Sono salvati summary e detail originali in JSON. | `coaching.garmin_activities`, PK `activity_id bigint`; UPSERT aggiorna data, tipo, raw JSON e `synced_at`. | ID interi positivi entro bigint; paginazione controlla duplicati e stabilità della prima pagina. I valori sono accettati solo entro i limiti `ACTIVITY_FIELDS`; se il nuovo payload è incompleto, i campi scalari validi precedenti consentiti vengono preservati. Spostamenti di data invalidano la copertura interessata. | `dashboard_activities_v2` a pagine da 250, snapshot di revisione. `dataApi.ts` valida ID, tipi e forme; Analytics, archivio, dashboard e Coach usano i campi derivati. |
| Sonno | `get_daily_sleep(date)`; `sleepTimeSeconds`. | `coaching.garmin_daily_metrics.sleep_data`, una riga per giorno. | Secondi Garmin convertiti in ore, arrotondate a 3 decimali. L'acquisizione considera valido 1–86.400 secondi. `null`, `0` e sorgente senza misura non vengono equiparati. | `dashboard_daily_v2`; Recovery, grafici, riepilogo settimanale e contesto Coach. |
| HRV | `get_daily_hrv(date)`; `hrvSummary.lastNightAvg`. | `hrv_data`. | Millisecondi; intervallo di validazione 1–500. Viene mostrato il valore giornaliero Garmin, non uno score di readiness. | RPC giornaliera; Recovery, trend, riepiloghi e Coach con coverage esplicita. |
| Body Battery | `get_daily_body_battery(start_date, end_date)`; `charged`, `drained`. | `body_battery_data`. | Due grandezze giornaliere separate in punti; 0–1.000, zero valido. Non sono il livello al risveglio né un giudizio di recupero. | RPC giornaliera; card/grafici Recovery; nel Coach rimane evidenza descrittiva. |
| Stress | `get_daily_stress(start_date, end_date)`; `values.overallStressLevel`. | `stress_data`. | Indice Garmin 0–100; zero valido, non misura clinica. | RPC giornaliera; Recovery, grafici e contesto Coach. |
| Riepilogo giornaliero | `get_daily_summaries(start_date, end_date)`; primo elemento di `data`: `heartRate.restingValue`, `movement.steps.value`. | `daily_summary`. | FC a riposo 20–250 bpm; passi 0–200.000. Questi sono due campi distinti, entrambi possono mancare. | RPC giornaliera; Recovery, qualità dati, analytics e contesto Coach. |
| Copertura/import | Stato per giorno e sorgente, tentativo, ultima evidenza valida, conteggio, qualità, errore sanitizzato, riconciliazione e differenza conteggi. | `coaching.import_coverage`, PK `(day, source)`; `intelligence_state.revision`. | `success_empty` è ammesso solo per attività; le metriche giornaliere senza misure restano senza evidenza positiva. `0035` riconcilia ID e invalida attestazioni dopo modifiche legacy. | `dashboard_coverage_v2`, `dashboard_metadata_v2`, Quality Center e `indexCoverage`; una giornata senza corsa è zero solo se riconciliata e coperta. |

### Unità, aggregazioni e interpretazione

- **Giorno civile:** `activity_date` proviene dalla data di `startTimeLocal`; le metriche giornaliere sono richieste per la data civile configurata (`GARMIN_TIMEZONE`, predefinita `Europe/Rome`). Non si ripartisce una corsa fra giorni: una corsa che attraversa mezzanotte resta assegnata al giorno locale di avvio. Il raw JSON conserva i timestamp originali. Se fuso Garmin, fuso account e configurazione divergono, il dato può cadere in un giorno diverso; verificare la configurazione prima di confrontare con Garmin Connect.
- **Distanza/durata/ritmo:** summary Garmin in metri/secondi; il frontend converte metri in km e secondi in ore o s/km. Il ritmo deriva da durata/distanza valide. Sono esclusi valori mancanti o non positivi; non si deriva un ritmo da dati incompleti.
- **Volume:** running e trail running; settimane ISO iniziano lunedì. Training Load è volume descrittivo in km, non un carico fisiologico. Baseline a quattro settimane disponibile solo se tutte le settimane di confronto sono coperte e le distanze valide. Periodi parziali e settimane con misure mancanti non devono diventare zeri.
- **Recovery:** le medie/trend frontend aggregano valori salvati validi; la funzione Recovery usa mediane e quantità minime per le variazioni. Il Coach richiede copertura per le conclusioni persistenti e non interpreta una singola HRV, Body Battery o misura di sonno come diagnosi o readiness.
- **Performance/Efficiency:** ritmo e rapporto velocità/FC sono descrittivi. Efficiency richiede coorti omogenee, finestre ISO disgiunte concluse e campioni minimi; terreno, meteo, dislivello e pausa non sono controllati, quindi non è una misura causale di fitness.
- **VO₂max, GPS/traccia, lap completi e pause:** non sono esposti come serie complete dal contratto dashboard corrente. `workout_splits` contiene solo i segmenti ammessi dal parser/API quando presenti; non equivale a una traccia o a tutti i lap Garmin.

## Audit writer e persistenza

- `sync_garmin.py` limita la sync recente a 1–31 giorni. La ricerca usa pagine da 50, massimo 5.000; ID duplicati, pagina mutata o limite raggiunto falliscono in modo esplicito. Ogni dettaglio è richiesto individualmente.
- Le cinque sorgenti giornaliere hanno retry massimo quattro tentativi; retry limitati a timeout/rete e HTTP 408/429/500/502/503/504. `Retry-After` oltre 120 secondi interrompe invece di attendere senza limite. HTTP 403 non viene ritentato.
- Ogni sorgente aggiorna la copertura; eccezioni sorgente e DB producono errori codificati. Errori di database risalgono e interrompono la transazione; errori di sorgente metriche restano visibili nello stato per sorgente. Il riepilogo JSON dell'ImportJob separa `success`, `partial`, `failed`, `conflict`, `no_measurement`, conteggi salvati/aggiornati/spostati e retry. Exit 0 significa assenza di errori tecnici/conflitti, non che ogni sorgente abbia prodotto una misura: il riepilogo e la coverage devono essere consultati.
- Writer e import storico usano advisory lock condiviso; la scansione storica lavora in blocchi di 7 giorni, riprendibili secondo `repair_plan`, e rivede i blocchi legacy privi di coverage. Gli upsert per chiave Garmin e per data metriche sono idempotenti. Le attività corrette con data variata aggiornano la stessa PK e invalidano la copertura dei giorni coinvolti.
- Le metriche quotidiane precedenti vengono preservate per i campi scalari validi allowlisted quando la nuova risposta contiene valori parziali. Il raw payload della nuova chiamata resta invece la rappresentazione dell'ultima acquisizione; campi raw non allowlisted possono non essere conservati da una risposta successiva incompleta.
- Connessione writer usa `psycopg.connect(..., sslmode="require")`: richiede TLS cifrato, ma non verifica CA/hostname. Nel network Docker privato l'esposizione è limitata, ma l'identità TLS del server non è attestata. È una limitazione di sicurezza da risolvere prima di un modello di minaccia che includa container sibling compromessi; non è stata cambiata qui perché servirebbe configurare CA e SAN interni e collaudarli sul deployment.
- Il dump è protetto e verificabile da script backup/restore esistenti; il ripristino in questo audit è stato limitato allo schema `coaching` e il container è stato isolato con rete disabilitata. Non si è verificato il restore Auth/Vault né la corrispondenza delle identità utente.

## Difetti riprodotti e correzioni

1. **Somma distanza mostrata come completa con misure mancanti.** `DashboardHome` sommava solo le distanze positive e dichiarava il totale `available` quando la copertura attività era disponibile, anche se una corsa non aveva distanza valida. Se tutte le distanze mancavano, uno zero apparente era possibile. Aggiunta `runDistanceSummary`: distingue zero verificato, somma osservata parziale e misura sconosciuta; la card mostra stato e conteggio `valide/totali`.
2. **Volume nei riepiloghi Analytics e calendario.** `main.tsx` convertiva `null` in zero (`distance_m || 0`), sommava valori parziali nei totali settimanali/mensili e mostrava “Nessuna corsa” anche senza copertura verificata. Ora la distanza ignota resta `null`; totali del periodo, corsa più lunga, settimana/mese e confronto periodo precedente sono pubblicati come completi solo con distanze e coverage complete. Il calendario distingue nessuna corsa verificata da coverage sconosciuta e marca le distanze incomplete come parziali. I valori validi osservati restano visibili senza spacciarli per totale completo.

Regressione aggiunta in `dashboard/tests/analytics.test.mjs`: zero senza corse con coverage verificata, misura mancante, somma parziale, record noto con coverage incompleta e totale completo. Non sono stati ridotti timeout, retry o asserzioni.

## Validazione archivio autorizzato, in isolamento

Archivio storico ripristinato da `D:\GarminCoachingHub-Secure\v43-release\backup-pc-real-20261204-085913`, in PostgreSQL Docker usa-e-getta senza rete. SHA-256 del dump `CC4BBD52F1A2497E6276B2DC54B1A2D44C9B402595DFBF5799E374E771E1506C`, coincidente con il manifest; TOC leggibile. Nessuna riga o segreto è stata copiata nel repository.

| Verifica | Atteso indipendente | Ottenuto | Esito/limite |
|---|---:|---:|---|
| Attività totali e ID unici | PK/ID distinti | 122 / duplicati 0 | Verificato nel dump selettivo |
| Tipi | conteggio SQL per `activity_type` | running 108, trail 1, walking 12, indoor cycling 1 | Verificato; le analytics podistiche includono solo running/trail |
| Intervallo attività | min/max `activity_date` | 2026-01-06–2026-12-01; 118 date distinte | Verificato sullo snapshot, non rappresenta lo stato odierno |
| Corse con misure fondamentali | distance/duration/HR non-null e positivi | 109/109 | Verificato nello snapshot |
| Somma corsa | SQL raw indipendente vs helper dashboard | 1.150,812 km in 46 settimane con corse | Scarto massimo settimanale: 0 km; tolleranza 0,001 km |
| Durata corsa | somma indipendente dei secondi / 3600 | 125,913 h | Verificato internamente; non confrontato con Garmin Connect |
| Metriche giornaliere | righe/date SQL | 338 dal 2026-01-01 al 2026-12-04 | Verificato sullo snapshot |
| Payload con misura valida | conteggio indipendente per campo | sonno 337/338; HRV 337/338; BB caricata 338/338 e consumata 338/338; stress 338/338; FC riposo 338/338; passi 338/338 | Verificato secondo limiti parser; non certifica qualità semantica della singola misura |
| Coverage per sorgente | ledger `import_coverage` | Attività: 219 `success_empty`, 118 `success_with_data`, 1 `partial`; BB/daily summary 337 complete + 1 partial; HRV/sonno 336 complete + 2 partial; stress 337 complete + 1 partial | Coverage presente, non equivale a validazione esterna Garmin |
| Separazione sorgente/API/calcolo | SQL PostgreSQL diretto vs `runDistanceSummary` e `buildTrainingLoad` | Totale 1.150,812 km; 46 settimane con corsa; massimo scarto settimanale 0 | Verifica interna indipendente, non confronto Garmin Connect |

Non sono stati creati cicli Planning né link; nessuna attività dello storico Venezia è stata riconciliata durante questa verifica.

## Dashboard e sicurezza

- Il dashboard legge principalmente API V2: metadati/revisione, attività, giornate e coverage paginati a 250 righe. Le pagine verificano revisione, cursore, ordinamento, conteggi, duplicati e shape. La lettura riprova una sola volta una revisione mutata; non trasforma errori 401/403 in archivio vuoto. Il fallback legacy `dashboard_data()` è limitato a 2.000 righe e non offre coverage.
- RPC V2 sono `SECURITY DEFINER`, `search_path=''`, verificano `auth.uid()` e allowlist prima della lettura; migration 0034/0035 revocano accesso diretto anon/authenticated a tabelle e schema coaching e concedono execute alle RPC ad authenticated. I test catalogo/SQL delle funzioni e ACL sono riportati sotto. Default ACL e compatibilità di ogni installazione preesistente non sono stati auditati sul NAS in questa sessione.
- L'allowlist dell'archivio è uno spazio personale/condiviso con accesso comune, non isolamento per utente Garmin. Planning V4.6 ha ownership separata, ma il writer e l'archivio legacy non sono BYOK multiutente. **Non consentire utenti con archivi Garmin personali condivisi prima di una separazione schema/ownership e test di isolamento del writer.**
- Recovery UI visualizza valori registrati e copertura disponibile nel Quality Center. Medie sui valori disponibili non sono, da sole, evidenza di copertura completa; la UI le descrive come valori registrati e non come verdetto di recupero. Grafici mensili non implicano dato per mesi senza righe.
- Etichette, unità e calcoli principali sono mappati sopra. Il confronto con il dashboard reale di Garmin Connect non è stato possibile: non dichiarare fedeltà esterna certificata.

## Test eseguiti sul tree finale

- Python Community (`unittest discover -s tests`): **67 pass**.
- Python compile (`sync_garmin.py`, `import_garmin_history.py`, `garmin_coverage.py`, `repair_garmin.py`, staging fixture/probe): **pass**.
- PostgreSQL Docker 17.6 effimero, loopback soltanto, system identifier verificato, quattro database sintetici: migration 0034/0035, ACL, upgrade, paginazione, writer, preservation, errori, concorrenza e crash lock: **17 pass** (`test_intelligence` 8, `test_reliability` 9). Container rimosso dopo il test.
- Dashboard analytics/data API/Planning/Coach: **85/85 pass**.
- Training Load: **5/5 pass**.
- Build TypeScript/Vite: **pass**.
- Playwright desktop/mobile offline: **61 pass, 5 skip preesistenti, 66 totali**. Le skip non sono state introdotte o modificate.
- `git diff --check`: pass prima del report; sarà ripetuto dopo.
- Un `pytest -q` lanciato senza variabili del PostgreSQL effimero ha fallito setup in test SQL/staging e ha incontrato test backup dipendenti da Docker/Linux. Non è stato considerato un test del codice; i gate applicabili sono stati rilanciati nelle modalità previste. `test_staging` non è incluso nel gate Python standard e non è stato dichiarato passato in questa esecuzione.

### Evidenza end-to-end: limiti

La persistenza writer→PostgreSQL→coverage è stata verificata nei test SQL effimeri tramite le funzioni reali `sync_window`/`activity_import` con trasporto Garmin stub. Il percorso Auth/PostgREST, API e browser reale effimero è documentato come superato in `V4_6_AUTONOMOUS_DEVELOPMENT_REPORT.md` sul precedente tree V4.6 con migration 0034–0044; in questa sessione non è stato ricreato lo stack Auth/PostgREST, né il writer ha chiamato Garmin Personal API. Playwright attuale usa fixture sintetiche. I confronti sull'archivio reale sono read-only e interni a PostgreSQL/frontend. La sincronizzazione Garmin corrente e i dati NAS correnti non sono stati verificati.

## Stato criteri e anomalie residue

| Criterio | Stato |
|---|---|
| Origine/trasformazioni delle metriche del prodotto documentate | **Parzialmente verificato**: mapping principale completo; non tutte le varianti vendor/payload sono confrontate esternamente |
| Calcoli/aggregazioni principali verificati indipendentemente | **Verificato internamente** per volume corsa, settimane e misure valide dello snapshot |
| Duplicati/null/copertura gestiti | **Verificato** con regressioni e test SQL; un valore senza prova resta parziale/sconosciuto |
| Coerenza temporale | **Parzialmente verificata**: date civili locali e settimane ISO verificate; fuso dell'account e attività attraversanti mezzanotte non confrontati con Garmin Connect |
| Recovery senza giudizi non supportati | **Verificato nel codice/test**; il valore registrato non equivale a readiness |
| API→UI corrispondenti | **Verificato con fixture browser e confronto helper/SQL; non verificato live sull'API NAS** |
| Catena writer→DB→API→frontend attuale | **Parzialmente verificata**: writer/DB reale effimero e API/UI sintetiche nella sessione; Auth/PostgREST reale solo evidenza precedente, non ripetuta sul tree finale |
| Archivio reale isolato | **Verificato come snapshot storico**; non attuale, nessun confronto esterno Garmin |
| Sicurezza multiutente per account Garmin distinti | **Non verificata e non supportata** dal modello globale dell'archivio |
| Tutti i criteri di consolidamento | **NON COMPLETATI**: mancano confronto Garmin Connect, E2E Auth/PostgREST sul tree finale e prova di copertura su sorgenti reali aggiornate. |

Gravità residua:

- **Alta — isolamento multiutente archivio/writer non presente:** mantenere l'accesso condiviso attuale; nessun BYOK o onboarding pubblico.
- **Media — TLS writer senza verify-full:** TLS è richiesto ma peer non autenticato; per un modello di minaccia più forte configurare CA/SAN interni, testare verify-full e solo allora distribuire.
- **Media — nessuna attestazione esterna Garmin Connect:** snapshot e contabilità sono coerenti internamente ma i mapping non sono certificati contro ogni payload/account/fuso.
- **Bassa — fallback legacy senza coverage:** fino alla migrazione a V2 non può attestare assenza attività e non deve alimentare confronti che richiedono completezza.

## Migration, NAS e recupero

- Migration create/modificate: **nessuna**. Non modificare retroattivamente `0034`–`0044`.
- Patch applicativa: solo `dashboard/src/analytics/load.ts`, `dashboard/src/components/v4/DashboardHome.tsx`, `dashboard/src/main.tsx`; regressione `dashboard/tests/analytics.test.mjs`.
- Compatibilità NAS/PostgREST 16.6: la patch non cambia RPC, schema, ruoli o dipendenze; la build è compatibile al livello frontend. Nessuna verifica runtime sul NAS e nessun deploy sono stati eseguiti.
- Rollback: ripristinare il solo artefatto frontend precedente; non serve rollback DB. Prima di un futuro rilascio, confrontare con il tree/immagine V4.5 conservati e usare deploy atomico con controllo HTTP e rollback frontend. Non rimuovere volumi o dati.

## Decisione conclusiva

La correzione locale dei casi accertati di distanza ignota è implementata e testata. Il consolidamento complessivo dei dati è **parziale, non certificato** secondo i criteri richiesti. Sono pronti i mapping interni, i controlli SQL/frontend e le evidenze sullo snapshot; restano da verificare la catena Auth/PostgREST sul tree finale, il confronto esterno con Garmin Connect e l'isolamento multiutente prima di qualsiasi uso condiviso. Nessun rilascio è autorizzato o avvenuto.
