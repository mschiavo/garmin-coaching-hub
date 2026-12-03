# Garmin Coaching Hub V4.3 personale

Preparare la directory di lavoro fuori dal repository, sotto una cartella privata. Il generatore richiede Python e PyYAML e parte dal Compose Supabase ufficiale fissato a `self-hosted/v0.8.6`. Le credenziali generate sono specifiche dell'installazione.

```powershell
python deploy/self-hosted/prepare.py $directory
docker compose --project-directory $directory up -d --build --wait
docker compose --project-directory $directory run --build --rm --no-deps bootstrap
python deploy/self-hosted/smoke.py $directory
```

Il frontend PC è su `http://127.0.0.1:8782/`. Email e password sono in `owner-login.env` nella directory privata. Il gateway e PostgreSQL sono interni alla rete Docker. L'unico bind host è quello del frontend.

Su Windows copiare il solo valore della chiave, su una riga, e avviare `Configure-GarminKey.ps1` nella directory privata generata. Su Linux usare un editor locale protetto e impostare `GARMIN_PERSONAL_API_KEY` in `garmin.env`. Per la prima sincronizzazione usare una giornata e misurare il picco del cgroup del job. Per lo storico scegliere il mese e ripetere la misura sul job storico separato.

```powershell
docker compose --project-directory $directory run --build --rm --no-deps -e SYNC_DAYS=1 writer sh -c 'python sync_garmin.py; rc=$?; cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes; exit $rc'
docker compose --project-directory $directory run --rm --no-deps -e IMPORT_MONTH=YYYY-MM writer sh -c 'python import_garmin_history.py; rc=$?; cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes; exit $rc'
```

Per Synology rigenerare il pacchetto in una nuova directory privata con `--public-url` uguale all'URL finale della dashboard e `--bind` uguale all'indirizzo e porta selezionati. Dietro un reverse proxy HTTPS sul NAS usare un bind loopback. Trasferire il pacchetto tramite SSH, mantenendo i file env privati. Trasferire eventuali dati tra istanze con dump e restore verificati, conservando il mapping Auth e allowlist. Gli accessi diretti al database e a Studio non fanno parte del pacchetto.

Su DSM pianificare con Task Scheduler `sh /percorso/source/deploy/self-hosted/run-writer.sh /percorso sync` e, in orario distinto, `sh /percorso/source/deploy/self-hosted/backup.sh /percorso /percorso-backup-privato`. Il writer e lo storico condividono il lock PostgreSQL già previsto. Il backup si pubblica solo dopo controllo di TOC e checksum. Conservare sette copie notturne dopo avere verificato l'ultima copia e mantenere una copia indipendente su un supporto separato. I dump includono dati Auth e restano nella directory protetta.

Sul PC verificare un backup con `./deploy/self-hosted/Test-Restore.ps1 -Stack $directory -Backup $backup`. Il verificatore avvia un container temporaneo senza rete, ripristina in transazione e confronta l'inventario aggregato con lo stack sorgente. Per un aggiornamento, conservare prima i file env, il dump verificato e il riferimento Compose. Preparare la nuova configurazione a parte e provare il ripristino prima di sostituire l'istanza. Conservare il database originale per il rollback.

Il dump contiene il database ma non le credenziali dei ruoli PostgreSQL. Per migrare il writer, predisporre sul destinatario il ruolo `gch_writer` con una password protetta concordante con `writer.env` prima del restore delle ACL. Ripristinare quello stesso backup nel nuovo stack dedicato con il solo database avviato. Avviare Auth e il frontend dopo confronto dell'inventario. Gli account restaurati conservano l'identità Auth e i riferimenti dell'allowlist.
