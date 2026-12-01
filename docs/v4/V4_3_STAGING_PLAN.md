# V4.3 — Runbook staging isolato

La base applicativa è `4e7a81c1b3204f745cdcfc1bca56a4bf7d73b2be`. Le evidenze GitHub della base sono nel [report V4.3](V4_3_IMPLEMENTATION_REPORT.md). L’attivazione reale richiede il provisioning separato qui sotto.

| Fase | Procedura ed esito atteso |
|---|---|
| 1. Identità e isolamento | Predisporre staging dedicato e destinazione di restore separata, credenziali specifiche, collegamento diretto TLS `verify-full` e marker `dashboard_private.staging_identity`. Verificare concordanza tra ref atteso, host DB e URL Auth/PostgREST, e distinzione dal ref produzione usando l’inventario, senza connessioni alla produzione. Profili browser e shell dedicati, niente schedule o segreti dei job abituali. |
| 2. Installazione e inventario | Su staging vuoto applicare bootstrap, dashboard e 0034–0038 in ordine, con esito per file, stop al primo errore e verifica dell’identità prima di ogni scrittura. Provare upgrade da un V3.4.1 sintetico separato con backup iniziale, 0036–0038 e confronto di righe archivio/schema. Controllare private schema, ACL/RLS, funzioni definer, trigger, revisioni e visibilità RPC PostgREST. Account A ammesso e B autenticabile fuori allowlist. |
| 3. Prove sintetiche | Usare la fixture staging con marker e archivio vuoto. Adattare la matrice del gate Planning al solo staging verificato: fresh/upgrade, ACL anon/B, CRUD, link bigint, conflitti, idempotenza concorrente, risposta tardiva al cambio identità, approvazione/rifiuto e reload. Frontend locale con sola chiave publishable e URL staging. Trattare un eventuale secondo utente ammesso come membro dello stesso workspace, senza testare una segregazione inesistente. |
| 4. Campione Garmin autorizzato | Dopo l’esito sintetico usare un target pulito separato o ricreato, con autorizzazione del titolare e perimetro di 1–3 giornate civili concluse, fonti e conservazione concordate. Eseguire il writer staging su date esplicite e con il fuso concordato. |
| 5. Riconciliazione e percorso UI | Confrontare con Garmin autorizzato tipo, data civile, unità, conteggi, endpoint dettaglio e misure effettivamente presenti. Verificare zero riconciliato, assenza di misura, parzialità e discordanza. Creare un ciclo di test, collegare manualmente un’attività, rileggere il link, verificare astensione quando manca evidenza. Mutazioni coach solo su sedute di collaudo con evidenze pertinenti. Richieste stale devono fallire prima di modificare seduta o audit. |
| 6. Backup/restore e chiusura | Inventariare `coaching`, `planning_private`, `dashboard_private` e le sole RPC applicative di `public`. Verificare TOC custom-format, ripristino in transazione e confronto di conteggi, chiavi, vincoli, trigger, revisioni e ACL. Separare Auth, allowlist e marker. Ricreare le identità sintetiche e documentare la corrispondenza con gli attori dell’audit prima di verificare replay. Conservare solo evidenze aggregate, con dump protetto e durata concordata. Rimuovere chiavi, dati temporanei e profili di prova secondo il piano approvato. |

## Checklist di provisioning reale

- [ ] Autorizzare titolare, giornate concluse, fuso, fonti, conservazione e cancellazione. Identificare i ref di staging e produzione da inventario. Creare un progetto staging dedicato, con collegamento diretto e CA ottenuta da una fonte verificata.
- [ ] Predisporre una shell e un profilo browser dedicati. Configurare il DSN di staging con `verify-full`, percorso CA assoluto e credenziali specifiche. Usare [le variabili d’esempio](../../tools/.env.example). Custodire CA, segreti e backup in percorsi protetti.
- [ ] Prima dell’installazione creare `dashboard_private` e il marker a riga singola dalla console del progetto verificato, seguendo il [runbook V3.4.1](../V3_4_1_STAGING_RUNBOOK.md). Lasciare lo schema privato. Verificare separatamente il ref tramite l’inventario e la connessione.
- [ ] Dopo l’installazione creare due account di test e ammettere solo A. Provisionare il login `gch_staging_writer` con credenziali distinte e soli grant indicati qui sotto. Concordare il cluster separato per la prova di restore.
- [ ] Completare il percorso sintetico, incluso restore e test UI, quindi predisporre un archivio pulito dedicato al campione autorizzato.

## Installazione e upgrade

Usare PowerShell 7.3+, il virtual environment Python con `requirements.txt` e un client PostgreSQL compatibile con le versioni di origine e del cluster di ripristino. Eseguire dalla radice del repository. `$ref` è il ref verificato. `$mode` è `Fresh43` su progetto vuoto con marker, oppure `Upgrade341` su V3.4.1 a 0035.

```powershell
./tools/Invoke-V341Staging.ps1 -Task Verify -ApproveCloud -ApprovedProjectRef $ref
# Su upgrade, acquisire backup e snapshot usando il profilo V3.4.1 prima dell’installazione.
./tools/Invoke-V341Staging.ps1 -Task Install -Mode $mode -ApproveCloud -ApprovedProjectRef $ref
./tools/Invoke-V341Staging.ps1 -Task Snapshot -Mode $mode -ApproveCloud -ApprovedProjectRef $ref
./tools/Invoke-V341Staging.ps1 -Task Backup -Mode $mode -ApproveCloud -ApprovedProjectRef $ref
```

`Fresh43` applica bootstrap, dashboard e 0034–0035 prima di Planning. `Upgrade341` richiede le strutture introdotte da 0035 e l’assenza di Planning. 0036–0038 sono applicate in un’unica transazione, con ricontrollo del marker prima di ogni file. Dopo un errore, verificare lo stato prima di selezionare un percorso di recupero. Se 0035 risulta completata e Planning assente, usare `Upgrade341`.

Per la fixture usare `-Task Fixture -Mode Fresh43` sul target sintetico vuoto. `-Task Probe` controlla le RPC archivio. Per Planning e Coach usare il frontend locale con URL e chiave publishable del progetto verificato e le due identità di test. Le prove E2E automatizzate restano vincolate ai servizi effimeri.

## Writer staging

Il login deve essere privo di privilegi amministrativi e membership applicative. Concedere soltanto questi diritti dopo avere creato il ruolo con una password gestita fuori dal repository.

```sql
GRANT USAGE ON SCHEMA coaching, dashboard_private TO gch_staging_writer;
GRANT SELECT ON dashboard_private.staging_identity, coaching.intelligence_state TO gch_staging_writer;
GRANT SELECT, INSERT, UPDATE ON coaching.garmin_activities, coaching.garmin_daily_metrics,
  coaching.import_coverage TO gch_staging_writer;
```

In una shell dedicata sostituire il DSN amministrativo con quello del writer. Impostare `GCH_STAGING_GARMIN_API_KEY` e `GARMIN_TIMEZONE` coerente con l’archivio. Usare le date civili approvate in formato ISO.

```powershell
python -m tools.staging_garmin --approved-project-ref $ref $start $end
```

L’import apre una connessione diretta con CA esplicita, verifica host e ref, legge il marker, verifica schema e lock, poi rilegge il marker prima dell’autenticazione Garmin. Le scritture usano la stessa connessione. In caso di errore verificare la copertura e riconciliare il campione prima di ripetere una finestra.

## Backup, ripristino e verifica

Il dump custom rileva automaticamente uno schema Planning completo. Include `coaching`, `planning_private`, `dashboard_private` e le funzioni di `public`. Esclude relazioni di `public` e dati Auth, allowlist e marker. Sospendere writer e mutazioni degli utenti fino alla fine dello snapshot e del backup per confrontare uno stato stabile. Revisionare `archive.toc`, conservando dati, funzioni e ACL applicative e rimuovendo eventuali oggetti estranei o gestiti dalla piattaforma. Trattare dump e TOC come materiale privato. Usare solo dump di origine fidata.

```powershell
./tools/Invoke-V341Staging.ps1 -Task Restore -Mode Fresh43 -DumpFile $dump -ReviewedToc $toc -PgBin $pgBin
```

`Restore` crea un cluster locale nuovo su loopback, installa le identità stub e i ruoli `service_role` e `gch_staging_writer` senza login, ripristina in transazione e stampa gli inventari. Per eventuali altri ruoli nelle ACL applicative revisionate, passarne i nomi con `-AdditionalRestoreRoles`. La copia locale della TOC salta la sola creazione di `public` perché lo schema è già presente nel cluster. Confrontare lo snapshot Planning di origine e destinazione per contenuto, revisioni, vincoli, trigger e ACL. Il restore locale rimappa l’owner al ruolo amministratore del cluster. Gli UUID storici delle decisioni restano quelli del dump. Prima di verificare replay o permessi su un ambiente ripristinato, riconciliare separatamente le identità e confermare la mappatura dei ruoli senza riscrivere gli attori storici.

Interrompere per ref o marker incoerenti, ACL inattese, revisioni o conteggi divergenti, dati discordanti senza spiegazione o restore non verificabile. Registrare solo dati aggregati, versioni ed esiti. Tenere payload, email, token e trace fuori dai log condivisi.
