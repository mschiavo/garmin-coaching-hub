# V4.3 — Inventario e runbook di rilascio

Base autorizzata `09dae1ea86a10452cdd3fb40f7789db242d9858e`. I due run sul commit risultano riusciti. [Community Edition Checks 46677321250](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46677321250) · [Planning Supabase E2E 46677321123](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46677321123)

## Evidenza disponibile

- Il progetto autorizzato è `ipnqliqcftemcpscskpp`. Coincide con il ref del frontend locale precedente e della variabile Pages di GitHub. Il proprietario ha fornito l’inventario da SQL Editor in modalità `REPEATABLE READ READ ONLY`. PostgreSQL 17.12, database `postgres`, schemi `coaching` e `dashboard_private` presenti, `planning_private` e ledger assenti. Tutti gli indicatori 0034–0038 sono assenti. Allowlist con un account. `dashboard_data()` è SECURITY DEFINER, eseguibile da `authenticated` e non da `anon`. Le tabelle Garmin hanno RLS attiva e accesso diretto negato ai due ruoli browser.
- Storico confermato dal proprietario. 121 attività, 117 giornate dal 6 gennaio al 27 novembre 2026, zero senza data e ultima sincronizzazione attività il 29 novembre alle 17:57:24 UTC. 335 giornate di metriche dal 1° gennaio al 1° dicembre 2026, con payload presenti per ciascuna delle cinque fonti. Ultima sincronizzazione metriche il 1° dicembre alle 05:52:41 UTC. La validità delle singole misure resta distinta dalla presenza dei payload.
- Il writer schedulato su `main` usa il secret `SUPABASE_DATABASE_URL`. La configurazione frontend e il successo delle esecuzioni periodiche non permettono di risalire al DSN. Destinazione effettiva del writer **non confermata**. [Garmin Sync 46586159858](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46586159858)
- Pages resta a `https://mschiavo.github.io/garmin-coaching-hub/`. L’ultimo deploy verificato proviene da `main` al commit `58df16989f8d781672dc6b5278efb91a7187bed4`. La policy dell’environment Pages ammette `main`. [Deploy Pages 45137808517](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/45137808517)

## Verifica ripetibile della destinazione

Nel Dashboard Supabase verificare il ref ed eseguire al bisogno lo [script di inventario](../../tools/production_inventory_readonly.sql) nel SQL Editor. La sessione usa `REPEATABLE READ READ ONLY` e termina con `ROLLBACK`. Per backup e migrazione serve ancora una connessione PostgreSQL diretta con CA fidata e `verify-full`. Il ref autorizzato, l’host `db.ipnqliqcftemcpscskpp.supabase.co` e il database `postgres` devono corrispondere. Il controllo va eseguito senza stampare il DSN.

Il ledger delle migration può mancare o essere incompleto se alcuni file furono applicati tramite SQL Editor. Incrociare il ledger con tabelle, colonne, vincoli, trigger, hash delle definizioni RPC e ACL. I conteggi dei payload giornalieri descrivono la disponibilità delle colonne. Per la copertura usare anche gli stati e la riconciliazione per fonte. Un risultato vuoto per una sezione del catalogo va distinto da un errore o da privilegi insufficienti.

Lo script è stato verificato in un container PostgreSQL 17.6 senza rete, sullo schema legacy e sugli stati a 0034, 0035, 0037 e 0038. In ciascuna esecuzione la sessione ha riportato `read_only=on`.

## Prova sintetica e compatibilità writer

`tests/staging/run-production-rehearsal.ps1` usa il runner Docker locale già predisposto con PostgreSQL 17.6 e Python su rete disabilitata. Riproduce 121 attività, 117 giornate, 335 righe giornaliere, un utente ammesso, RLS e ACL legacy. Dopo dump e restore verifica fingerprint di dati, allowlist, vincoli, ACL, policy e RPC legacy. Un errore iniettato dopo il corpo di 0038 dimostra il rollback di tutte e cinque le migration. L’applicazione successiva riesce e conserva lo snapshot legacy. Log in `tmp/v43-production-rehearsal.log`.

La prova usa i due UPSERT estratti dal writer di `main` al commit `58df16989f8d781672dc6b5278efb91a7187bed4`, con un ruolo sintetico limitato alle tabelle Garmin. Gli UPSERT riescono dopo 0038 e aggiornano la revisione archivio. Il writer legacy non popola `import_coverage`. Storico e conteggi restano disponibili, mentre Efficiency e le valutazioni che richiedono copertura riconciliata possono astenersi. Qualsiasi riconciliazione futura deve attestare solo giornate riscontrate alla fonte e rientrare in un intervento autorizzato separatamente.

Il writer attuale forza `sslmode=require`. La compatibilità SQL collaudata non verifica l’host del suo secret: il proprietario deve confrontare localmente il DSN d’origine con il ref e con l’inventario del proprio ruolo, senza mostrarlo. Se manca questa evidenza, la riattivazione resta sospesa. Per ottenere anche verifica TLS del writer serve un intervento separato sul percorso di connessione. La promozione proposta mantiene il codice e il calendario del writer su `main`.

## Sequenza esecutiva

| Fase | Successo richiesto | Arresto e recupero |
|---|---|---|
| 1. Destinazioni | Verificare connessione diretta, CA, hostname, ref e stato legacy a scritture ancora attive. Confermare ref writer e URL Pages. Verificare prerequisiti di backup e ripristino. | Con ref o stato discordanti fermarsi e rifare l’inventario. |
| 2. Sospensione writer | Registrare lo stato di `garmin-sync.yml` e `garmin-history.yml`, disabilitare le due entrate durante la finestra e attendere la fine delle esecuzioni attive. Escludere altre scritture amministrative. | Con writer attivo o esecuzione non risolta, rinviare la finestra. Ripristinare lo stato dei workflow se il rilascio viene annullato prima della migrazione. |
| 3. Backup | Creare il dump applicativo e l’export separato di allowlist/mapping in una cartella protetta. Acquisire inventario, TOC, checksum e revisione delle ACL. | Fermarsi su dump incompleto, metadati incoerenti o accessi al backup non controllati. |
| 4. Restore | Ripristinare il dump verificato in Docker e confrontare aggregati, fingerprint e struttura. Provare l’upgrade sul ripristino e salvare l’esito. | Divergenze, ruoli mancanti o TOC non ricostruibile bloccano la migrazione. Correggere il piano e ripetere il restore. |
| 5. Migration | Applicare 0034–0038 nell’ordine, in **un’unica transazione**, dopo aver ricontrollato lo stato legacy. Generare il bundle dalla radice con `python tools/assemble_v43_upgrade.py > upgrade.sql` e applicarlo sulla connessione diretta verificata con `psql -X -w -v ON_ERROR_STOP=1 --single-transaction -f upgrade.sql`. Il backup precede la migrazione. | Primo errore implica rollback completo. Rieseguire l’inventario conservando il writer sospeso. |
| 6. Verifica post-migrazione | Riconciliare conteggi, fingerprint, allowlist, RLS, ACL, RPC legacy/V2 e Planning/Coach, revisioni e coverage iniziale vuota. | Bloccare Pages e diagnosi su clone se emerge una divergenza. |
| 7. Pubblicazione Pages | Promuovere su `main` il solo workflow Pages e avviarlo manualmente con `v4.3`. Verificare SHA sorgente, build, deploy e URL esistente. | Mantenere o ripubblicare la build precedente se l’artefatto o l’URL sono discordanti. |
| 8. Collaudo autenticato | Desktop e mobile con l’account ammesso, verifica dello storico e stati Coach/Planning coerenti. Da sessione anonima verificare assenza di dati prima del login e dopo il logout. Usare la prova sintetica già eseguita per il secondo account fuori allowlist. | Se la vista reale, le ACL o il login non sono coerenti, tornare al frontend precedente e mantenere il writer sospeso. |
| 9. Riattivazione | Ripristinare lo stato precedente dei workflow writer una volta confermata la destinazione. Osservare la prossima esecuzione schedulata approvata. | Nessun avvio manuale di import. Su errore o destinazione incerta, sospendere di nuovo e verificare l’esito DB prima di retry. |
| 10. Chiusura | Registrare SHA, run Pages, esito di restore, inventario prima/dopo e revisione dopo la prima sync. Verificare assenza di nuove attestazioni implicite. | Conservare dump e log protetti e aprire l’analisi prima di ulteriori operazioni. |

### Backup e ripristino

Usare client PostgreSQL 17 con connessione verificata e credenziali conferite per il rilascio tramite configurazione locale protetta. In un ambiente dedicato impostare host diretto, database, CA, `PGSSLMODE=verify-full` e `PGGSSENCMODE=disable`. Prima del dump verificare identità e inventario in sola lettura. Eseguire i comandi nella cartella protetta.

```bash
pg_dump -w -Fc -n coaching -n dashboard_private -n public -T 'public.*' \
  --exclude-table-data=dashboard_private.allowed_users -f before.dump
pg_dump -w -Fc --data-only -t dashboard_private.allowed_users -f allowlist.dump
pg_restore --list before.dump > backup.toc
sha256sum before.dump allowlist.dump > backup.sha256
sha256sum -c backup.sha256
```

Separare l’allowlist dall’artefatto applicativo. Conservare ACL e inventario dei ruoli e dell’identità Auth protetti, con mapping degli UUID di allowlist e procedura amministrativa per recuperare gli account se mai necessario. Il restore applicativo sullo stesso progetto presuppone che Auth sia intatto. Per Docker usare stub Auth e ruoli senza login, evitare l’export di credenziali Auth e usare UUID sintetici quando si verificano gli accessi. Mantenere il dump reale offline, con accessi minimi e conservazione concordata. Annotare insieme agli hash la versione client e la destinazione.

Revisionare la TOC per oggetti applicativi e dipendenze. Commentare la voce di creazione di `public` già predisposto, conservando ACL e commenti pertinenti. Applicare `pg_restore --exit-on-error --single-transaction --use-list=restore.toc` esclusivamente al container di recupero. Confrontare le firme dei dati, policy, ACL, vincoli e RPC con l’origine. Trattare eventuali differenze di ownership come mapping espliciti da verificare.

### Rollback

Per Pages selezionare `rollback-v2` dal workflow manuale. Usa lo SHA già distribuito. Il commit legacy non contiene un lockfile npm, quindi si tratta di una ricostruzione funzionale. In Docker la build dallo SHA precedente è riuscita con configurazione sintetica e base path `/garmin-coaching-hub/`. Gli artefatti del run precedente non erano disponibili via API. Per un rollback byte-identico serve acquisire e verificare una copia dell’artefatto attualmente servito prima del rilascio. Per il DB, prima del commit il recupero è il rollback della transazione. Dopo il commit preferire ripristino del frontend e correzione in avanti del DB. Un eventuale restore DB va autorizzato separatamente e verificato sul clone: fermare le scritture, conservare lo stato post-rilascio, riconciliare il delta e la mappatura Auth prima di sostituire dati. Le guardie staging restano quelle esistenti.

## Checklist unica del proprietario

- Rendere disponibile in locale, tramite canale protetto, una connessione diretta PostgreSQL con CA verificata e privilegi sufficienti per backup, migrazione e verifica. Confermare ref, ruolo writer e destinazione del secret dalla configurazione d’origine.
- Confermare finestra di sospensione, accesso e conservazione del backup e chi può provarne il login autenticato su desktop/mobile. Confermare l’approvazione della promozione del solo workflow su `main` e dell’eventuale riattivazione del writer.
- Autorizzare l’esecuzione della sequenza come un unico rilascio, con arresto ai punti indicati.
