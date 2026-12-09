# Garmin Data Integrity & Analytics Consolidation

## Stato e perimetro

- Branch isolato: `feature/garmin-data-consolidation`.
- Commit di riferimento del consolidamento: `3c6fa0ee79b8d2925d81b9eba79ac4acd8550d8f`; stato V4.6 padre `8dc7af150136046a398ce1bdc1c612010e270c82` (`2d277640ace2b5997627f73d8c826d9a9c8e1df4` come padre successivo).
- La chiusura TLS/integration è registrata nel commit locale finale di questo branch; nessun push è autorizzato.
- Il worktree V4.6 originale, il NAS V4.5, i writer Cloud, backup, cron, ScoutAnalyzer e Home Assistant non sono stati modificati o contattati.
- Nessuna migration o dipendenza applicativa aggiunta; il writer locale è stato modificato solo per imporre la verifica TLS PostgreSQL. Non è stata eseguita una chiamata Garmin reale né un deploy.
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
- **Rilievo storico precedente a questa chiusura:** il writer usava `sslmode="require"`, senza autenticare CA/hostname. La correzione e le evidenze di verifica sono riportate nella sezione “TLS writer — correzione e collaudo” sotto; la configurazione self-hosted aggiornata non è stata applicata al NAS.
- Il dump è protetto e verificabile da script backup/restore esistenti; il ripristino in questo audit è stato limitato allo schema `coaching` e il container è stato isolato con rete disabilitata. Non si è verificato il restore Auth/Vault né la corrispondenza delle identità utente.

## TLS writer — correzione e collaudo

- **Garmin HTTPS:** `garmin-connect-personal-api-python==1.1.0` usa `requests.Session` senza `verify=False` o override permissivi; la verifica CA e hostname predefinita resta attiva. Il certificato pubblico di Garmin è validato dal trust store Requests. Non sono stati aggiunti bypass né eccezioni.
- **PostgreSQL writer e repair dry-run:** `garmin_coverage.connect_verified()` ora impone `sslmode=verify-full`, preserva una CA esplicita oppure usa il bundle CA Requests; rifiuta DSN con `sslmode=disable`, `allow` o `prefer`. `writer()` e il percorso read-only di `repair_garmin.py` condividono la funzione. Gli errori di connessione non riportano il DSN.
- **PostgreSQL self-hosted:** il DB pubblica soltanto il certificato server in un volume `db-ca` dedicato; la chiave privata rimane nel volume DB. Bootstrap e writer montano la CA in sola lettura e connettono all'hostname Docker `db` con `verify-full`.
- **Test TLS effettivi:** il gate Docker ha verificato una connessione libpq e il writer effettivo con `pg_stat_ssl=true`; CA non attendibile, hostname discordante e certificato scaduto sono stati rifiutati per PostgreSQL. Il client Garmin effettivo ha completato token exchange e GET contro HTTPS sintetico con CA attendibile e ha rifiutato CA non attendibile, hostname IP discordante e certificato scaduto. Nessuna chiamata a Garmin reale.
- Il protocollo interno Auth/PostgREST usa HTTP sulla rete Docker privata, non un trasporto TLS: non esce dal network del Compose e non espone porte Auth/PostgREST sull'host. Solo gateway e frontend sono pubblicati in loopback nel test integrato.

## Difetti riprodotti e correzioni

1. **Somma distanza mostrata come completa con misure mancanti.** `DashboardHome` sommava solo le distanze positive e dichiarava il totale `available` quando la copertura attività era disponibile, anche se una corsa non aveva distanza valida. Se tutte le distanze mancavano, uno zero apparente era possibile. Aggiunta `runDistanceSummary`: distingue zero verificato, somma osservata parziale e misura sconosciuta; la card mostra stato e conteggio `valide/totali`.
2. **Volume nei riepiloghi Analytics e calendario.** `main.tsx` convertiva `null` in zero (`distance_m || 0`), sommava valori parziali nei totali settimanali/mensili e mostrava “Nessuna corsa” anche senza copertura verificata. Ora la distanza ignota resta `null`; totali del periodo, corsa più lunga, settimana/mese e confronto periodo precedente sono pubblicati come completi solo con distanze e coverage complete. Il calendario distingue nessuna corsa verificata da coverage sconosciuta e marca le distanze incomplete come parziali. I valori validi osservati restano visibili senza spacciarli per totale completo.

Regressione aggiunta in `dashboard/tests/analytics.test.mjs`: zero senza corse con coverage verificata, misura mancante, somma parziale, record noto con coverage incompleta e totale completo. Non sono stati ridotti timeout, retry o asserzioni.

## Validazione archivio autorizzato, in isolamento

Archivio storico ripristinato da una copia locale protetta in PostgreSQL Docker usa-e-getta senza rete. SHA-256 del dump coincidente con il manifest e TOC leggibile; percorso e impronta omessi. Nessuna riga, identificativo o segreto è stato aggiunto al repository.

| Verifica | Atteso indipendente | Ottenuto | Esito/limite |
|---|---:|---:|---|
| Attività e unicità | query SQL indipendenti su PK e ID | conteggi e unicità verificati; dettagli quantitativi omessi | Verificato nello snapshot selettivo |
| Distribuzione per tipo | conteggio SQL per `activity_type` | distribuzione verificata; valori omessi | Verificato; le analytics podistiche includono solo running/trail |
| Intervallo attività | min/max `activity_date` | estremi e giornate distinte verificati; date omesse | Verificato sullo snapshot, non rappresenta lo stato odierno |
| Corse con misure fondamentali | distance/duration/HR non-null e positivi | coerenza dei campi verificata; conteggi omessi | Verificato nello snapshot |
| Somma corsa | SQL raw indipendente vs helper dashboard | aggregazioni ISO confrontate; volumi omessi | Scarto entro tolleranza 0,001 km; non confrontato con Garmin Connect |
| Durata corsa | somma indipendente dei secondi / 3600 | aggregazione verificata; valore omesso | Verificato internamente; non confrontato con Garmin Connect |
| Metriche giornaliere | righe/date SQL | presenza e intervallo verificati; date e conteggi omessi | Verificato sullo snapshot |
| Payload con misura valida | conteggio indipendente per campo | presenza per campo verificata; conteggi omessi | Verificato secondo limiti parser; non certifica qualità semantica della singola misura |
| Coverage per sorgente | ledger `import_coverage` | stati e coerenza per sorgente verificati; distribuzioni omesse | Coverage presente, non equivale a validazione esterna Garmin |
| Separazione sorgente/API/calcolo | SQL PostgreSQL diretto vs `runDistanceSummary` e `buildTrainingLoad` | aggregazioni confrontate senza scarti oltre tolleranza; valori omessi | Verifica interna indipendente, non confronto Garmin Connect |

Non sono stati creati cicli Planning né link; nessuna attività dello storico Venezia è stata riconciliata durante questa verifica.

## Dashboard e sicurezza

- Il dashboard legge principalmente API V2: metadati/revisione, attività, giornate e coverage paginati a 250 righe. Le pagine verificano revisione, cursore, ordinamento, conteggi, duplicati e shape. La lettura riprova una sola volta una revisione mutata; non trasforma errori 401/403 in archivio vuoto. Il fallback legacy `dashboard_data()` è limitato a 2.000 righe e non offre coverage.
- RPC V2 sono `SECURITY DEFINER`, `search_path=''`, verificano `auth.uid()` e allowlist prima della lettura; migration 0034/0035 revocano accesso diretto anon/authenticated a tabelle e schema coaching e concedono execute alle RPC ad authenticated. I test catalogo/SQL delle funzioni e ACL sono riportati sotto. Default ACL e compatibilità di ogni installazione preesistente non sono stati auditati sul NAS in questa sessione.
- L'allowlist dell'archivio è uno spazio personale/condiviso con accesso comune, non isolamento per utente Garmin. Planning V4.6 ha ownership separata, ma il writer e l'archivio legacy non sono BYOK multiutente. **Non consentire utenti con archivi Garmin personali condivisi prima di una separazione schema/ownership e test di isolamento del writer.**
- Tabelle dell'archivio non isolate per account: `coaching.garmin_activities`, `coaching.garmin_daily_metrics`, `coaching.import_coverage` e `coaching.intelligence_state` sono globali al progetto. Il ruolo `gch_writer` opera sull'archivio comune. Le RPC archivio `dashboard_data()`, `dashboard_metadata_v2()`, `dashboard_activities_v2()`, `dashboard_daily_v2()` e `dashboard_coverage_v2()` autorizzano l'allowlist ma restituiscono lo stesso archivio a tutti gli utenti ammessi. `dashboard_private.allowed_users` è una lista di accesso condiviso, non un confine di ownership. Le RPC Planning persistenti e le tabelle `planning_private` hanno controlli actor/ownership previsti dai contratti 0036–0038; ciò non rende per-account le tabelle Garmin.
- Recovery UI visualizza valori registrati e copertura disponibile nel Quality Center. Medie sui valori disponibili non sono, da sole, evidenza di copertura completa; la UI le descrive come valori registrati e non come verdetto di recupero. Grafici mensili non implicano dato per mesi senza righe.
- Etichette, unità e calcoli principali sono mappati sopra. Il confronto con il dashboard reale di Garmin Connect non è stato possibile: non dichiarare fedeltà esterna certificata.

## Test eseguiti sul tree finale

- Python Community (`.venv` Python 3.12, `unittest discover -s tests`): **72 pass**.
- Test backup pytest (`python:3.12-slim` effimero con rete attiva solo per installare pytest; il container è stato eliminato): **16 pass**. L'esecuzione pytest nativa Windows non è supportata da questi test perché invocano POSIX `sh`; non è stata interpretata come difetto di backup.
- Python compile (`sync_garmin.py`, `import_garmin_history.py`, `garmin_coverage.py`, `repair_garmin.py`, staging fixture/probe): **pass**.
- PostgreSQL Docker 17.6 effimero, loopback soltanto, system identifier verificato, quattro database sintetici: migration 0034/0035, ACL, upgrade, paginazione, writer, preservation, errori, concorrenza e crash lock: **17 pass** (`test_intelligence` 8, `test_reliability` 9). Container rimosso dopo il test.
- Dashboard analytics/data API/Planning/Coach: **85/85 pass**.
- Training Load: **5/5 pass**.
- Build TypeScript/Vite: **pass**.
- Playwright desktop/mobile offline: **61 pass, 5 skip preesistenti, 66 totali**. Le skip non sono state introdotte o modificate.
- `git diff --check`: ripetuto sul tree finale prima del commit.
- Un `pytest -q` lanciato senza variabili del PostgreSQL effimero ha fallito setup in test SQL/staging e ha incontrato test backup dipendenti da Docker/Linux. Non è stato considerato un test del codice; i gate applicabili sono stati rilanciati nelle modalità previste. `test_staging` non è incluso nel gate Python standard e non è stato dichiarato passato in questa esecuzione.

### Evidenza end-to-end sul tree consolidato

`tests/staging/run_data_chain.py` ha creato un Compose self-hosted temporaneo con PostgreSQL, GoTrue, PostgREST 16.6, gateway e frontend; ogni porta host era loopback-only e il progetto/volumi avevano un nome univoco. Le migration/bootstrap V4.3 sono state installate in un database effimero. Nessuna credenziale reale è stata usata.

Il writer attuale è stato invocato nella sua entry point `sync_garmin.main` con il client Garmin effettivo puntato a un server HTTPS sintetico locale: token exchange, elenco attività, dettaglio, sonno, HRV, Body Battery, stress e daily summary. Il writer ha aperto PostgreSQL con `verify-full`, salvato 1 attività, 3 giorni metriche e 18 righe di copertura; la seconda sync ha aggiornato la stessa attività senza duplicarla. L'API Auth/PostgREST autenticata ha letto le stesse righe tramite `dashboard_data()`; la chiamata anonima è stata negata. Il frontend Compose ha restituito HTTP 200 e il test Playwright `live local Supabase login, analytics, account switch and logout` è passato (1/1). Il teardown ha rimosso container, rete e volumi dell'istanza effimera.

Questo verifica la catena interna sul codice esatto. Non verifica la risposta di Garmin Connect reale, i valori rispetto al suo sito/app, o l'installazione e i dati correnti del NAS.

### Confronto indipendente con Garmin Connect

Non era disponibile una sessione Garmin Connect autorizzata; non sono stati richiesti né usati login personali. Il confronto esterno resta **non verificabile**. Checklist manuale privata, senza riportare identificativi nel repository:

1. Nel backup locale isolato, selezionare un'attività breve e una lunga usando data civile e ID presenti solo localmente; confrontare su Garmin Connect distanza, durata, tempo in movimento, FC media, tipo e data/ora locale.
2. Se disponibili, selezionare una corsa prossima alla mezzanotte e verificare la data assegnata da `startTimeLocal` rispetto al fuso mostrato su Garmin Connect.
3. Selezionare un'attività con distanza o FC assente e verificare che la dashboard mostri dato non disponibile/parziale, non zero.
4. Scegliere una giornata coperta per sonno, HRV, Body Battery e stress; confrontare i valori grezzi, unità e data. Separare le giornate senza coverage da quelle con risposta Garmin senza misura.
5. Annotare localmente esito e scostamento; non esportare screenshot o valori personali in GitHub o nel repository.

## Stato criteri e anomalie residue

| Classe | Esito |
|---|---|
| **VERIFICATO** | Writer HTTPS sintetico → DB PostgreSQL con CA/hostname verificati → Auth/PostgREST → RPC archivio → frontend HTTP e Playwright autenticato; CA/hostname/certificato scaduto rifiutati per Garmin e PostgreSQL; 72 test Python, 17 test SQL PostgreSQL, 16 test backup pytest Linux, 85 test analytics, 5 Training Load, build, 61 Playwright offline (5 skip preesistenti), 1 Playwright Auth/PostgREST; dati sintetici idempotenti e teardown dei volumi effimeri verificati. Il ripristino dello snapshot e i ricalcoli descritti sopra sono verifiche interne storiche, non dati correnti. |
| **NON VERIFICABILE SENZA GARMIN CONNECT** | Confronto esterno di valori Garmin originali (distanza, durata, FC, giorno/fuso e singole metriche Recovery). È inclusa la checklist manuale privata; nessun valore personale viene pubblicato. |
| **BLOCCANTE (multiutente)** | Il modello Garmin legacy è globale: un utente in allowlist può leggere l'archivio comune; il writer non isola credenziali/righe per account. Non consentire condivisione di archivi personali o BYOK. Non blocca l'uso personale su istanza singola. |


| Criterio | Stato |
|---|---|
| Origine/trasformazioni delle metriche del prodotto documentate | **Parzialmente verificato**: mapping principale completo; non tutte le varianti vendor/payload sono confrontate esternamente |
| Calcoli/aggregazioni principali verificati indipendentemente | **Verificato internamente** per volume corsa, settimane e misure valide dello snapshot |
| Duplicati/null/copertura gestiti | **Verificato** con regressioni e test SQL; un valore senza prova resta parziale/sconosciuto |
| Coerenza temporale | **Parzialmente verificata**: date civili locali e settimane ISO verificate; fuso dell'account e attività attraversanti mezzanotte non confrontati con Garmin Connect |
| Recovery senza giudizi non supportati | **Verificato nel codice/test**; il valore registrato non equivale a readiness |
| API→UI corrispondenti | **Verificato su ambiente effimero Auth/PostgREST e browser; non verificato live sull'API NAS** |
| Catena writer→DB→API→frontend attuale | **Verificato in ambiente sintetico effimero sul tree finale**: HTTPS Garmin stub→writer reale→PostgreSQL verify-full→Auth/PostgREST→RPC→frontend/Playwright; non è una verifica Garmin Connect reale |
| Archivio reale isolato | **Verificato come snapshot storico**; non attuale, nessun confronto esterno Garmin |
| Sicurezza multiutente per account Garmin distinti | **Non supportata**: archivio e writer sono globali al progetto; onboarding di archivi personali separati è bloccato |
| Tutti i criteri di consolidamento | **PARZIALI**: resta il confronto manuale Garmin Connect e l'isolamento multiutente prima della condivisione; la catena Auth/PostgREST è stata collaudata sul tree finale. |

Gravità residua:

- **Alta — isolamento multiutente archivio/writer non presente:** mantenere l'accesso condiviso attuale; nessun BYOK o onboarding pubblico.
- **Media — mapping non attestato esternamente su Garmin Connect:** il test copre payload sintetici e TLS; resta da confrontare un campione manuale dell'account/fuso reale.
- **Bassa — fallback legacy senza coverage:** fino alla migrazione a V2 non può attestare assenza attività e non deve alimentare confronti che richiedono completezza.

## Migration, NAS e recupero

- Migration create/modificate: **nessuna**. Non modificare retroattivamente `0034`–`0044`.
- Dipendenze runtime aggiunte: **nessuna**. Il test container usa solo dipendenze di collaudo.
- Patch: writer/repair e deployment self-hosted impongono verify-full con CA; test TLS regressivi, test integrazione effimera; nessuna modifica alle RPC, allo schema applicativo o al frontend.
- Compatibilità NAS/PostgREST 16.6: il protocollo RPC e il database non cambiano. La configurazione di TLS nel deployment self-hosted viene generata per nuove istanze; non è stata applicata o verificata sul NAS esistente. Nessun deploy.
- Rollback: ripristinare il solo artefatto frontend precedente; non serve rollback DB. Prima di un futuro rilascio, confrontare con il tree/immagine V4.5 conservati e usare deploy atomico con controllo HTTP e rollback frontend. Non rimuovere volumi o dati.

## Decisione conclusiva

La correzione dei casi di distanza ignota e della verifica TLS del writer è implementata e testata. La catena tecnica sintetica HTTPS stub→writer→PostgreSQL→Auth/PostgREST→RPC→dashboard è verificata sul tree finale. Il consolidamento rispetto a Garmin Connect resta **parziale, non certificato** finché il proprietario non confronta localmente il campione indicato. L'archivio globale non isola account Garmin distinti: l'uso condiviso/BYOK è **bloccante** finché ownership e isolamento del writer non vengono progettati e testati; l'uso personale su istanza singola non è bloccato da questo rilievo. Nessuna modifica o chiamata è stata fatta al NAS, ai writer Cloud, al database reale o a Garmin Personal API; nessun rilascio è avvenuto.
