# V4.3 — Sicurezza e collaudo staging

- Base `4e7a81c1b3204f745cdcfc1bca56a4bf7d73b2be`, branch `feature/v4-visual-foundation`.
- Tree sottoposto ai collaudi `894ae89c1018f03c8e7c112ebf0158e8f7d3782e`. Verificati i 182 blob dell’archivio usato dai gate. Questo rapporto è stato aggiunto a collaudo ultimato.
- Docker Desktop con Engine 29.10.1. Gate applicativi Ubuntu 24.04, Python 3.12.8/3.12.10, Node 22.13.1/22.23.5, Chromium da Playwright 1.65.1 e Supabase CLI 3.4.0. Contratto TLS su PostgreSQL 17.6 e client PostgreSQL 17.6 con Python 3.12.10.

## Confronto Efficiency

Il Coach confronta le otto settimane ISO concluse prima della data del report. Ogni finestra contiene quattro settimane. Il confronto richiede copertura delle due finestre nell’intervallo richiesto e acquisito, con conteggi riconciliati per tutte le giornate. Le anomalie di archivio sospendono Efficiency. La valutazione delle singole sedute continua a usare le sue evidenze giornaliere.

La coorte usa gli stessi criteri di Advanced Analytics per tipo di corsa, fascia di distanza e fascia cardiaca. Sono necessari almeno tre campioni validi per finestra. La UI espone date e numerosità di ciascuna finestra. L’evidenza del motore riporta l’intervallo di 56 giorni e le fonti effettivamente consultate. Il calcolo della variazione resta quello esistente.

## Protezioni del writer, upgrade e ripristino

| Controllo | Evidenza sintetica |
|---|---|
| Identità e TLS | Ref approvato concordante con URL e host diretti, CA esplicita, `verify-full` e GSS disattivato. Ref non autorizzato, CA estranea, hostname non coperto dal certificato, marker discordante e giornata in corso fermano l’import prima dell’autenticazione simulata e prima di qualsiasi modifica all’archivio. |
| Connessione e permessi | Su target valido il writer usa la medesima sessione TLS per marker, lock e ingestione. Con risposte Garmin sintetiche scrive attraverso l’import esistente e riconcilia la giornata. Il ruolo non può alterare il marker o leggere le decisioni Coach. |
| Installazione e upgrade | Fresh fino a 0038, upgrade da 0035 con contenuto archivio preservato, errore simulato in 0038 e rollback atomico di 0036–0038. Una seconda applicazione sullo schema migrato viene respinta. |
| Backup e restore | Backup CLI custom-format con rilevamento Planning. La TOC contiene decisioni e revisioni ed esclude il contenuto di allowlist, marker e relazioni di `public`. Restore transazionale in un database sintetico distinto e confronto di contenuto, revisioni, vincoli, trigger, RLS e ACL effettive. Verificati l’ACL RPC di `service_role` e il vincolo append-only. |

Il runner TLS ha usato una rete Docker interna senza porte pubblicate. Solo il client di collaudo ha risolto i nomi sintetici al server locale. Installazione e upgrade usano il marker lato DB. I passaggi amministrativi e i prerequisiti per il primo campione reale sono nel [runbook e nella checklist](V4_3_STAGING_PLAN.md).

## Log dei collaudi

| Prova | Risultato | Log locale |
|---|---|---|
| Contratto staging TLS | Installazione, upgrade, rifiuti prima delle scritture, import sintetico e ripristino superati. | `tmp/v43-readiness-evidence-tls.log` |
| Community dashboard desktop/mobile | Build riuscita. 5 test Training Load, 54 analytics e 3 ring. Playwright 55 pass e 5 skip preesistenti. | `tmp/v43-readiness-evidence-community-browser.log` |
| Planning Supabase E2E | Tre scenari browser con Auth e PostgREST locali. ACL, cambio account, persistenza, revisioni e replay concorrente. | `tmp/v43-readiness-evidence-e2e.log` |
| Compatibilità Supabase V3.4.1 | Validazione config e immagini, prova Auth/REST/browser e cleanup. | `tmp/v43-readiness-evidence-legacy.log` |
| Planning PostgreSQL 17.6 | 15 controlli statici, 14 test SQL e una prova di ripristino. | `tmp/v43-readiness-evidence-sql.log` |
| Community Python e SQL | 59 test Python e 17 test SQL. | `tmp/v43-readiness-evidence-community-python.log`, `tmp/v43-readiness-evidence-community-sql.log` |

Per riprodurre il contratto TLS, eseguire `./tests/staging/run-v43.ps1 -Tree <tree>` dalla radice del repository, con Docker Desktop Linux. Il runner prepara un cluster effimero con CA sintetica e termina rimuovendo container e rete. Il collaudo con dati Garmin reali resta aperto. Il ripristino del runbook richiede una TOC revisionata e la mappatura dei ruoli e delle identità del progetto effettivo.
