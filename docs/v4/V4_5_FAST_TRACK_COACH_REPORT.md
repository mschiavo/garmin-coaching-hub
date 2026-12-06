# V4.5 Coach operativo — report release candidate locale

## Stato e ramo

- Base V4.4: `4fab033578b166538fb73977a22c69ba4a23305e`.
- Ramo di lavoro: `feature/v4-5-fast-track-coach`.
- Ambiente: codice V4.5 locale, isolato dal NAS e da Supabase Cloud.
- Nessuna migration, dipendenza, modifica RPC o writer.

## Funzioni presenti

- Il Coach Center autenticato ricalcola il report selezionato con il ciclo e lo snapshot Planning correnti, l’archivio Garmin V2, la copertura e Recovery descrittivo.
- La scheda giornaliera include riepilogo del giorno, attività osservate, sedute pianificate, copertura, ultimo aggiornamento e prossima seduta. Il riepilogo settimanale, volume, Recovery e lunghi riutilizzano gli aggregati V4.4 esistenti.
- La valutazione giornaliera ora mostra nel Coach Center la proposta deterministica già prodotta da `adaptPlanningToCoaching`, con motivi, fonti, periodo, campioni, alternative, limiti, versione e scadenza.
- Le proposte restano consultive. La sola modifica già ammessa dal motore (seduta di qualità futura proposta come facile dopo scostamenti ripetuti con copertura verificata) richiede conferma e passa dalla RPC `planning_record_coach_decision_v1`.
- Rifiuti e approvazioni usano la cronologia append-only e l’idempotenza già definite nella migration 0038. Gli identificativi e `gch-coach-rules/0.1.0` non sono stati cambiati.
- Data storica, snapshot incompleto, errore di caricamento, fuso discordante, ciclo non modificabile, proposta scaduta o decisione già registrata continuano a bloccare le mutazioni. Senza ciclo si può leggere l’archivio e il contesto, ma non viene inventato un piano o generata una modifica.
- L’analisi persistente del Coach e quella della pagina Planning sono ora distinte visivamente; l’interfaccia non duplica proposta e pulsanti.

## Evidenze del commit iniziale (aggiornate dalla sezione finale)

Alla chiusura del primo commit la release usava fixture sintetiche con RPC mock; i controlli reali qui sotto sono stati completati successivamente.

- La fixture end-to-end usa Planning, copertura, Recovery e attività sintetiche. Rifiuto e approvazione sono verificati attraverso un RPC mock, incluso il testo di conferma; non è una scrittura su un database reale.
- Il report V4.4 `V4_4_REAL_DATA_VALIDATION_REPORT.md` documenta il precedente restore isolato dell’archivio Garmin reale e la verifica delle analitiche senza ciclo Planning. In questo incremento non è stato ripetuto il restore: il dump disponibile non contiene il ciclo ricostruito e il codice analitico esistente non è stato modificato.
- Non sono stati verificati con questo incremento una proposta legata al ciclo Venezia persistito, una decisione scritta su Supabase locale o un login reale. Le credenziali E2E non erano presenti nell’ambiente. La sincronizzazione Garmin, il NAS e Supabase Cloud non sono stati contattati.
- Le candidature Planning–Garmin restano non confermate; nessun link è stato creato.

## Test iniziali (commit feature)

- `npm run test:analytics` — 62 superati.
- `npm run test:load` — 5 superati.
- `npm run build` — TypeScript e Vite superati.
- `npx playwright test tests/coach-operational.spec.ts` — 4 superati tra desktop e mobile.
- `npm run test:charts` — 61 superati, 5 skip preesistenti, 0 falliti.
- `git diff --check` — superato.

I test Playwright nuovi esercitano desktop e mobile per presentazione della proposta, prove e provenienza, rifiuto persistito nella fixture, blocco dopo la decisione e conferma esplicita prima dell’approvazione.

Demo sintetica riproducibile: dalla directory `dashboard`, eseguire `npm run dev -- --host 127.0.0.1 --port 4179` e aprire `http://127.0.0.1:4179/tests/coach-operational-preview.html`.

Alla data del commit feature, la suite `npm run test:integration` non era stata eseguita. La verifica Auth/PostgREST reale successiva è riportata nella sezione “Integrazione finale V4.5”.

## Non implementato / prerequisiti prima dell’uso NAS

- Nessuna importazione o ricostruzione automatica delle 19 settimane è stata aggiunta. Per avere confronti con quel programma, un ciclo e le sue sedute devono essere persistiti nel Planning attraverso il percorso già disponibile; l’assenza di link non viene aggirata.
- Il comportamento non è stato distribuito. Il NAS resta sulla V4.3; per usarlo lì servono revisione e autorizzazione separate alla pubblicazione.
- Questa release candidate non introduce prescrizioni di ritmo, volume, tapering, score Recovery o modifiche automatiche al piano.

## Commit

- Funzionalità: `b1760fb4302f424e946a336a704b952d060ab74f`.
- Report: sarà inserito nel commit documentale successivo.

## Integrazione finale V4.5 — 6 dicembre 2026

### Ambiente effimero

La verifica è stata eseguita sul PC in un Compose separato dal runtime V4.3, con database/volumi dedicati e account sintetici. PostgreSQL era raggiungibile solo su loopback; Auth, PostgREST ed Envoy usavano una rete Compose distinta. Non sono stati contattati NAS, Supabase Cloud o Garmin.

Sono stati applicati, in ordine, bootstrap, dashboard e migration 0034–0038 sul database sintetico vuoto. L’integrazione Auth/PostgREST ha usato il vero GoTrue, PostgREST ed Envoy, non RPC mock. Il gate RPC esistente ha superato registrazione/login, sessione valida e logout, allowlist, ACL schema privato, CRUD Planning, revisioni, collegamento esplicito, rifiuto concorrente e replay idempotente. Il test Playwright integrato ha superato 3/3 casi: operazioni Planning, approvazione esplicita con persistenza, rifiuto e ricaricamento, login/analytics/cambio identità/logout. Il controllo SQL separato ha verificato che UPDATE e DELETE sulla cronologia delle decisioni siano respinti (`55000`), che l’accesso diretto autenticato alla tabella privata sia negato (`42501`) e che il numero di decisioni resti invariato.

### Compatibilità PostgREST

Durante il collaudo è stata osservata una differenza reale: PostgREST 14.18 lasciava pendere la risposta a una RPC che solleva SQLSTATE `40001` per una revisione obsoleta; la funzione PostgreSQL stessa restituiva subito `40001` quando invocata direttamente con il ruolo autenticato. PostgREST 16.6 ha restituito correttamente HTTP 500 con `code=40001`; il gate specialistico GitHub ammette la stessa immagine `public.ecr.aws/supabase/postgrest:v16.6`. Di conseguenza `deploy/self-hosted/prepare.py` ora fissa PostgREST 16.6 e la generazione del Compose è stata verificata.

Il controllo in sola lettura dell’immagine PostgREST effettivamente installata sul NAS non è riuscito con l’account SSH ordinario (il comando `docker` non è nel suo `PATH`). Nessun comando sudo è stato eseguito. Prima del deploy va quindi verificato che il Compose NAS venga aggiornato al tag 16.6: il deploy deve sostituire soltanto PostgREST e frontend; non servono migration. La V4.3 NAS è rimasta intatta.

### Archivio reale senza Planning

Il dump autorizzato già presente nella directory protetta è stato verificato contro il suo manifest SHA-256 e ripristinato in un volume Docker temporaneo. Il clone ha riportato 122 attività Garmin, 338 giornate di metriche e zero cicli, sedute, link e decisioni Planning. È stato aggiunto solo al clone un account Auth sintetico e la relativa allowlist. La verifica Playwright desktop/mobile ha confermato che Coach carica l’archivio e il contesto Recovery, dichiara esplicitamente l’assenza di un ciclo e non mostra azioni di approvazione o rifiuto. Il dump e il database sorgente non sono stati modificati; nessun dato Garmin è stato inserito nel repository o nel report oltre ai conteggi aggregati.

### Test finali

- RPC/Auth reali sul database sintetico, con PostgREST 16.6: superati.
- Browser Auth/PostgREST attraverso il gateway: 3/3 superati.
- Archivio reale ripristinato, vista Coach senza Planning: 1/1 superato, inclusa larghezza mobile.
- Cronologia append-only e ACL: superate.
- `npm run test:analytics`: 62/62.
- `npm run test:load`: 5/5.
- `npm run build`: superato (TypeScript e Vite).
- `npm run test:charts`: 61 superati, 5 skip preesistenti, 0 falliti.
- `git diff --check`: superato.

La prima esecuzione integrata ha evidenziato un selettore Playwright ambiguo dopo l’aggiunta del titolo “Riepilogo coach · settimana ISO”; il test è stato corretto con `exact: true` e l’intera integrazione è poi passata. Non sono emersi difetti applicativi V4.5.

### Prontezza e limiti

La release candidate è verificata con stack Auth/PostgREST reali e con un clone dell’archivio Garmin senza Planning. Non sono state eseguite operazioni di deploy. Compatibilità dello schema confermata senza nuove migration; il requisito runtime è PostgREST 16.6. Il tag PostgREST effettivamente in esecuzione sul NAS resta da verificare prima di autorizzare il rilascio. Il writer, i cron e i backup NAS non sono stati toccati.

Procedura di promozione da sottoporre ad autorizzazione:

1. Verificare in sola lettura la versione PostgREST attiva e che `0038_v42_coach_persistence.sql` sia già installata. Se la versione è precedente a 16.6, pianificare l’aggiornamento del solo servizio PostgREST al tag già collaudato `public.ecr.aws/supabase/postgrest:v16.6`.
2. Creare un nuovo dump NAS con `deploy/self-hosted/backup.sh`; verificare manifest SHA-256 e `pg_restore --list`. Conservare il dump corrente e l’identificativo dell’immagine web V4.3.
3. Costruire l’immagine web V4.5 mantenendo lo stesso URL Supabase e la sola chiave publishable già configurata sul NAS. Non trasferire file `.env` o credenziali nel pacchetto sorgente.
4. Aggiornare solo PostgREST (se sotto versione) e il frontend web. Lasciare invariati PostgreSQL, Auth, writer, cron, backup e tutti i volumi; non applicare migration.
5. Attendere healthcheck PostgREST, verificare login, RPC Coach, Planning e dati aggregati, poi collaudare desktop e mobile dalla LAN.
6. In caso di errore, ripristinare l’immagine web V4.3 precedente e mantenere il backup. Lasciare PostgREST a 16.6, compatibile con le migration installate; non ripristinare database o volumi per un rollback frontend.

Questo runbook non è stato eseguito sul NAS e non costituisce un’autorizzazione al deploy. Non viene fornito un comando amministrativo unico finché immagine PostgREST e riferimenti Compose effettivi sul NAS non sono verificati.
