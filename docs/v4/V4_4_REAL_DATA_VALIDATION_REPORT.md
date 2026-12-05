# V4.4 — Rapporto di collaudo su copia locale dei dati reali

## Esito

È stato possibile verificare l’archivio Garmin locale in un database effimero isolato. Non è stato possibile collaudare la preparazione della Mezza di Venezia 2026: il dump disponibile non contiene cicli Planning, sedute o associazioni. Non è stata inventata una gara, una data o una relazione tra sedute e attività.

## Stato Git e protezione

- Branch iniziale/finale: `feature/v4-4-coach-improvements`.
- HEAD iniziale: `203f19fdee3171d5478752fe9486f06117b1c99a`.
- Nessuna modifica applicativa, database, API, migration o dipendenza.
- Nessun push o merge.
- Nessun accesso al NAS, ai servizi Cloud, a Garmin o ai credential store.
- Il rapporto non contiene nomi di attività, misure, date personali, identificativi, credenziali o hash del dump.

## Provenienza e isolamento

È stata trovata una copia protetta PostgreSQL custom già presente localmente. Il checksum del dump coincideva con il manifest e con il dump incluso nel pacchetto di trasferimento già locale. Il restore è stato eseguito nel container temporaneo previsto da `deploy/self-hosted/Test-Restore.ps1`; rete Docker disabilitata, nessuna porta pubblicata, mount del backup in sola lettura e filesystem/volume del database limitato al container effimero. Il test esistente ha verificato checksum, inventario aggregato, Auth/allowlist e ACL Planning rispetto al database locale sorgente, senza modifiche alla sorgente. Il container è stato rimosso; i file temporanei d’audit e la copia estratta sono stati eliminati. Il backup originale protetto non è stato modificato.

Le RPC archivio e Planning sono state lette sulla copia locale ripristinata. Le chiamate Planning acquisiscono lock `FOR SHARE`, quindi non possono essere invocate dentro una transazione PostgreSQL `READ ONLY`; l’analisi è avvenuta in una transazione terminata con `ROLLBACK`, contenente solo chiamate di lettura e un claim Auth transazionale. Non sono stati eseguiti DML o DDL nella copia ripristinata dopo il restore.

## Verifiche funzionali sui dati disponibili

- Le pagine delle RPC archivio per attività e metriche giornaliere risultano complete; i contatori di anomalie attività e metriche sono nulli.
- Sono presenti valori normalizzati per sonno, HRV, Body Battery, stress e campi del daily summary. La copertura osservata contiene stati conclusi e stati parziali/falliti, distinti nella vista Recovery; il riepilogo non trasforma tali stati in readiness o causalità.
- Nella settimana corrente analizzata, il daily summary disponibile non risultava privo dei campi normalizzati esposti dal contratto dashboard.
- L’aggregazione settimanale è stata eseguita sui dati reali usando in memoria soltanto una finestra di osservazione sintetica, non persistita: sono emerse settimane complete e settimane parziali, con corse registrate. La finestra serve a verificare il calcolo sul formato reale dell’archivio; non equivale a un ciclo Planning né a una valutazione della gara.
- La settimana corrente contiene giorni con copertura attività verificata e giorni con copertura parziale/sconosciuta. Le attività senza link sono mantenute distinte; non vengono attribuite a sedute per data o distanza.

## Limite che impedisce la verifica della gara

La RPC `planning_list_cycles_v1` ha restituito un elenco vuoto sul dump disponibile; anche le RPC delle associazioni globali non hanno restituito link. Di conseguenza non sono presenti nel campione:

- ciclo della Mezza di Venezia 2026 e data gara esplicita;
- sedute pianificate prima e dopo la gara;
- lunghi collegati ad attività Garmin con link verificati;
- dati sufficienti a confrontare il riepilogo coach con il programma reale.

Con ciclo assente, l’interfaccia non genera un volume “del ciclo” e non classifica lunghi o allenamenti successivi alla gara. Questo comportamento evita conclusioni simulate. Non è emerso un bug V4.4 da correggere sulla base del campione disponibile.

## Test e build

Eseguiti nuovamente sul codice invariato:

- `npm run test:analytics` — 62 superati, nessun fallimento.
- `npm run test:load` — 5 superati, nessun fallimento.
- `npm run build` — TypeScript e Vite superati.
- `npm run test:charts` — 57 superati, 5 skip preesistenti, nessun fallimento; desktop e mobile.
- `git diff --check` — superato.

## Prossimo collaudo indispensabile

Per completare la revisione reale di preparazione/post-gara serve una nuova copia protetta del database locale autorizzato che contenga il ciclo, l’eventuale obiettivo gara, le sedute e i link Planning effettivamente persistiti. Il proprietario può collocare il dump e il relativo manifest nella directory protetta locale già usata per gli altri backup. Non serve concedere accesso al NAS o a servizi remoti. La copia verrà restaurata nuovamente in Docker effimero e processata senza conservare righe personali nel repository.

Fino a quel momento la validazione reale riguarda l’archivio Garmin, la copertura Recovery e il comportamento missing-safe; non certifica il ciclo della mezza maratona, i lunghi né il confronto pianificato/eseguito.

## V4.3

Nessun deploy, modifica o test con scritture sulla V4.3 NAS. Database, storico, cron, writer, backup e servizi esistenti sono rimasti intatti.
