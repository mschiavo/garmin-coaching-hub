# Garmin Coaching Hub V4.3 personale

Preparare la directory di lavoro fuori dal repository, sotto una cartella privata. Il generatore richiede Python e PyYAML e parte dal Compose Supabase ufficiale fissato a `self-hosted/v0.8.6`. Le credenziali generate sono specifiche dell'installazione.

```powershell
python deploy/self-hosted/prepare.py $directory
docker compose --project-directory $directory up -d --build --wait
docker compose --project-directory $directory run --build --rm --no-deps bootstrap
python deploy/self-hosted/smoke.py $directory
```

Il frontend PC è su `http://127.0.0.1:8782/`. Email e password sono in `owner-login.env` nella directory privata. Il gateway e PostgreSQL sono interni alla rete Docker. L'unico bind host è quello del frontend.

Il certificato pubblico PostgreSQL è copiato dal container DB in un volume dedicato `db-ca`; la chiave privata resta nel volume di configurazione del database. Bootstrap e job writer montano solo il volume CA in sola lettura. Il writer usa `sslmode=verify-full` con hostname `db` e quel certificato come trust anchor. Non montare `db-config` o il volume dati DB nel container writer. Le connessioni PostgreSQL esterne usano sempre `verify-full` e, se il DSN non specifica una CA, il bundle CA di Requests. Le chiamate Garmin usano la verifica TLS predefinita Requests; non impostare `REQUESTS_CA_BUNDLE` con CA non attendibili.

Su Windows copiare il solo valore della chiave, su una riga, e avviare `Configure-GarminKey.ps1` nella directory privata generata. Su Linux usare un editor locale protetto e impostare `GARMIN_PERSONAL_API_KEY` in `garmin.env`. Per la prima sincronizzazione usare una giornata e misurare il picco del cgroup del job. Per lo storico scegliere il mese e ripetere la misura sul job storico separato.

```powershell
docker compose --project-directory $directory run --build --rm --no-deps -e SYNC_DAYS=1 writer sh -c 'python sync_garmin.py; rc=$?; cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes; exit $rc'
docker compose --project-directory $directory run --rm --no-deps -e IMPORT_MONTH=YYYY-MM writer sh -c 'python import_garmin_history.py; rc=$?; cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes; exit $rc'
```

Per Synology rigenerare il pacchetto in una nuova directory privata con `--public-url` uguale all'URL finale della dashboard e `--bind` uguale all'indirizzo e porta selezionati. Dietro un reverse proxy HTTPS sul NAS usare un bind loopback. Trasferire il pacchetto tramite SSH, mantenendo i file env privati. Trasferire eventuali dati tra istanze con dump e restore verificati, conservando il mapping Auth e allowlist. Gli accessi diretti al database e a Studio non fanno parte del pacchetto.

Su DSM pianificare con Task Scheduler `sh /percorso/source/deploy/self-hosted/run-writer.sh /percorso sync` e, in orario distinto, `sh /percorso/source/deploy/self-hosted/backup.sh /percorso /percorso-backup-privato`. Il writer e lo storico condividono il lock PostgreSQL già previsto. Il backup si pubblica atomicamente solo dopo controllo di TOC e checksum; lo stdout contiene esclusivamente il percorso finale, mentre la verifica checksum non contamina il valore catturato dal chiamante. Conservare sette copie notturne dopo avere verificato l'ultima copia e mantenere una copia indipendente su un supporto separato. I dump includono dati Auth e restano nella directory protetta.

Sul PC verificare un backup con `./deploy/self-hosted/Test-Restore.ps1 -Stack $directory -Backup $backup`. Il verificatore avvia un container temporaneo senza rete, ripristina in transazione e confronta l'inventario aggregato con lo stack sorgente. Per un aggiornamento, conservare prima i file env, il dump verificato e il riferimento Compose. Preparare la nuova configurazione a parte e provare il ripristino prima di sostituire l'istanza. Conservare il database originale per il rollback.

Il dump contiene il database ma non le credenziali dei ruoli PostgreSQL. Per migrare il writer, predisporre sul destinatario il ruolo `gch_writer` con una password protetta concordante con `writer.env` prima del restore delle ACL. Ripristinare quello stesso backup nel nuovo stack dedicato con il solo database avviato. Avviare Auth e il frontend dopo confronto dell'inventario. Gli account restaurati conservano l'identità Auth e i riferimenti dell'allowlist.

## Trasferimento personale su DS224+

`prepare_nas_transfer.py` confeziona lo stack PC privato e un dump già verificato, adattando solo gli URL LAN. `build_nas_web.py` crea sul PC un'immagine frontend con l'URL LAN senza cambiare il tag usato dal fallback. `export_images.py` esporta le sei immagini amd64 già collaudate. `transfer_private.py` invia gli archivi in una home privata via SSH con host key nota e confronta SHA-256 prima di procedere. Archivi, manifest e configurazioni reali restano fuori dal repository.

L'installazione NAS richiede una sola invocazione amministrativa di `nas-install.sh` tramite l'account SSH e `sudo`. Lo script ripete il preflight di memoria e salute dei servizi esistenti, verifica archivi e dump, carica le immagini senza build sul NAS, ripristina il database in un volume dedicato, confronta Auth, allowlist, conteggi, RLS e ACL, esegue smoke autenticato, monitora cinque minuti di risorse, poi avvia un solo sync e un backup verificato. Riavvia lo stack e ricontrolla identità, RPC e persistenza. In caso di errore arresta solo i container Garmin e lascia intatto il PC.

I gate misurati sono almeno 400 MiB disponibili prima di installare, almeno 150 MiB durante l'osservazione, crescita dello swap-out non oltre 64 MiB in cinque minuti, nessun OOM e nessuna regressione di salute dei container preesistenti. `nas-jobs.sh` usa un lock host comune per sync e backup e registra soltanto esito e timestamp. Il cron dedicato esegue il sync alle 02:30 e il backup alle 05:30 ora NAS, conserva sette backup verificati e non cambia i task degli altri progetti. La copia su un supporto fisicamente indipendente richiede ancora un supporto separato e una prova di ripristino da quella copia.

Il bind usa esclusivamente l'IP LAN del NAS sulla porta 8782. Per l'accesso remoto serve un endpoint HTTPS applicativo distinto; non aprire direttamente Docker, PostgreSQL, SSH o Studio a Internet. Il PC resta il fallback fino al collaudo desktop e mobile sul NAS.
