# Garmin Coaching Hub — passaggio sessione (17 dicembre 2026)

## Stato operativo

Ultima richiesta: verificare i job automatici Garmin delle 02:30 e i backup delle 05:30 del 14 e 15 dicembre 2026, in sola lettura. Non sono state eseguite modifiche a NAS, cron, database, writer o container; non sono state lanciate sincronizzazioni manuali.

NAS: `192.168.0.27`  
Compose: `/volume1/docker/garmin-coaching-hub/stack/compose.yaml`  
Progetto Compose: `garmin-v43`  
Dashboard: `http://192.168.0.27:8782/`

## Evidenze già confermate

- 123 attività, 123 ID distinti.
- 343 giornate metriche.
- Scritture del 15 dicembre alle 01:30 UTC, coerenti con le 02:30 Europe/Rome.
- Backup del 14 e 15 dicembre verificati in precedenza per checksum e TOC PostgreSQL.
- Il registro configurato è `/volume1/docker/garmin-coaching-hub/job-status.log`.
- Il comando amministrativo read-only ha trovato tale registro, ma non ha restituito completamenti per il 14 o 15 dicembre.
- Non sono stati trovati log di sync nei percorsi configurati: `sync_logs=not_found_in_script_configured_job_logs`.
- La precedente query coverage con `GROUP BY` era errata; la CTE corretta è stata eseguita con successo in transazione read-only.

## Coverage risultante (giorno UTC del tentativo)

| Data UTC | Sorgente | Esito | Record |
|---|---|---|---:|
| 14 dic | activities | success_empty | 0 |
| 14 dic | body_battery | success_with_data | 2 |
| 14 dic | daily_summary | success_with_data | 2 |
| 14 dic | hrv | success_with_data | 1 |
| 14 dic | sleep | success_with_data | 1 |
| 14 dic | stress | success_with_data | 1 |
| 15 dic | activities | success_with_data | 1 |
| 15 dic | body_battery | success_with_data | 2 |
| 15 dic | daily_summary | success_with_data | 2 |
| 15 dic | hrv | success_with_data | 1 |
| 15 dic | sleep | success_with_data | 1 |
| 15 dic | stress | success_with_data | 1 |

Tutti i tentativi mostrati hanno `error_code=none`. I timestamp sono intorno alle 01:30 UTC (02:30 locale). `success_empty` per activities il 14 significa sorgente acquisita senza attività restituite; non è un errore.

## Conclusione da mantenere

La coverage per sorgente è documentata come riuscita nelle due date, con attività vuote il 14 e una attività il 15. Tuttavia, l'avvio da cron, il completamento globale del job e il relativo exit code **non sono dimostrabili** con le evidenze disponibili: non c'è una riga di completamento nel registro né sono stati trovati i log di sync. La coincidenza con l'orario pianificato e le scritture DB non provano che il job sia stato avviato da cron o sia terminato con exit code 0.

I backup sono verificati come sopra; non ripetere i controlli checksum/TOC senza un motivo concreto.

## Vincoli per la ripresa

- Non eseguire sincronizzazioni manuali.
- Non modificare produzione, cron, writer, database o container.
- Non ripetere controlli già conclusi.
- Non dedurre exit code o invocazione cron da coverage o timestamp dati.
- Se non arriva una nuova evidenza, mantenere la classificazione **NON DIMOSTRABILE** per il completamento end-to-end dei job del 14 e 15 dicembre.

## Ultimo output amministrativo

Output incollato dall'utente nella sessione del 17 dicembre. Il comando ha chiuso correttamente la transazione read-only (`COMMIT`) e la connessione SSH; non ha prodotto righe di completamento dal `job-status.log` né log sync.
