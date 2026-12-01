# V4.3 — Coach Center operativo

Base di sviluppo `43d041bf7137d215b7f212117ef86850d64e84d2`, branch `feature/v4-visual-foundation`. Il riferimento V4.2 resta il tag locale `v4.2-validated` su `d98518837f5da519cc2d27dc0d273bfe2e527b12`.

## Funzionalità

Coach è una sezione autenticata della dashboard. Il report si ricalcola dall’archivio V2 e dallo snapshot Planning. Mostra giorno e settimana ISO, sincronia e finestra acquisita, prossima seduta, confronto tra programma ed eseguito, provenienza e campioni. Il calendario distingue i collegamenti al ciclo, i collegamenti fuori ciclo, le attività senza alcun link e le sedute con evidenza incompleta. Le operazioni di calendario rimangono in Planning.

Planning e Coach condividono il caricamento dello snapshot, il client e il percorso di scrittura. Il client verifica revisione, pagine, conteggi, duplicati e cursori. Il cambio di identità annulla il caricamento e scarta le risposte tardive. La pagina usa il fuso archivio e mantiene le date civili persistite del ciclo. Una differenza di fuso sospende le decisioni. Le nuove creazioni in Planning usano il fuso configurato dell’archivio.

L’unica modifica al programma rimane una proposta `quality → easy` confermata dall’utente tramite 0038. Le viste storiche sono in sola lettura. Date fuori finestra server, conflitti, revisioni obsolete e precedenti condivisi bloccano l’invio oppure richiedono ricarica. Il workspace legge i precedenti del ciclo senza attribuirli alla sessione corrente. I report non diventano record storici. Chiavi delle proposte, versione delle regole, RPC, schema e dipendenze restano quelli della V4.2.

P1, export settimanale da Coach, è rimasto fuori per preservare il perimetro P0; l’export esistente è disponibile in Advanced Analytics. Obiettivi persistenti, punteggi, tapering, automazioni e storico completo delle evidenze non appartengono alla slice.

## Matrice P0

| Criterio | Evidenza |
|---|---|
| P0.1 · Auth, identità, snapshot e cambio ciclo | Spec browser con risposta Planning tardiva e account fuori allowlist. Controlli unitari di pagine incomplete o duplicate. Gate Supabase con CRUD, cambio account, ACL e RPC anonima. |
| P0.2 · Prossima seduta e confronto | Test unitario su link globali, copertura e assenza distinta. Il browser integrato verifica agenda, calendario e link Garmin persistito. |
| P0.3 · Report e qualità | Modello con stati verificata, storica, parziale, discordante e sconosciuta. Fixture locale con giorni riconciliati, conflitto e giornata corrente parziale. Controlli unitari sui dati pertinenti e fuori ciclo. |
| P0.4 · Settimana ISO, Load, Recovery, Efficiency | Riuso dei calcoli esistenti, confronto Efficiency su coorte omogenea e settimane concluse. Test sui campioni insufficienti per coorte, confini civili e copertura. |
| P0.5 · Proposta verificabile e mutazione esplicita | Browser effimero con dettaglio prima/dopo, conferma Coach e reload Planning. Test della finestra temporale e del fuso. RPC e SQL testano stale revision e doppio invio concorrente con un solo inserimento. |
| P0.6 · Continuità | Rifiuto effettivo in Coach, blocco del reinvio con precedente condiviso, traccia persistita e ricaricata. Storico filtrato per ciclo, ordinato per timestamp e ID. |
| P0.7 · Gate, compatibilità e revisione visiva | Verifica dei path del gate specialistico. Suite Community e Planning, compatibilità V3.4.1 e restore con fixture sintetiche. Screenshot desktop/mobile dal flusso autenticato locale. |

## Staging e limiti operativi

Il collaudo con Garmin reale resta aperto. Il [runbook staging](V4_3_STAGING_PLAN.md) documenta installazione, upgrade, backup di `planning_private`, ripristino isolato e il percorso dedicato del writer.

## Evidenze GitHub della base V4.3

Sul commit `4e7a81c1b3204f745cdcfc1bca56a4bf7d73b2be` sono riusciti [Community Edition Checks 46644868156](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46644868156) e [Planning RPC Supabase E2E 46644868137](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46644868137).

## Risultati Docker locali

Tree applicativo e workflow collaudati: `72d9436e970fc498327a5d114f81a7ce75495227`. L’archivio passato ai runner è stato confrontato con i 176 blob Git del tree. Il report è stato aggiunto a collaudo ultimato.

| Prova | Risultato e log locale |
|---|---|
| Gate Planning PostgreSQL 17.6 | 15 controlli statici, 14 test SQL e 1 test di restore superati. Fresh, upgrade, rollback atomico, ACL/RLS, concorrenza e ripristino custom-format verificati. `tmp/v43-release-sql.log` |
| Supabase Planning/Coach | CLI 3.4.0, quattro immagini fissate, loopback e identità cluster verificati. RPC anonima respinta con 401/42501; due invii concorrenti e replay con un unico ID persistito. Tre scenari Playwright integrati superati. `tmp/v43-release-e2e.log` |
| Supabase legacy V3.4.1 | 17 controlli parser immagini e prova Auth/REST/browser superati, incluso cambio account. `tmp/v43-release-legacy.log` |
| Community Python e SQL | 59 test Python e 17 test SQL su PostgreSQL 17 superati. `tmp/v43-release-community-python.log`, `tmp/v43-release-community-sql.log` |
| Community dashboard desktop/mobile | Build riuscita, 5 test Training Load, 52 test analytics e 3 test ring superati. Playwright: 55 pass e 5 skip preesistenti. `tmp/v43-release-community-browser.log` |

I gate dati hanno usato il runner Ubuntu 24.04 e i runtime fissati dai workflow Planning e legacy. La dashboard Community ha usato Ubuntu 26.04, Node 22.23.5 e Chromium dal lockfile Playwright 1.65.1. Gli step sono stati riprodotti localmente nel daemon Docker isolato senza pubblicare porte sull’host. I filtri path E2E comprendono tutti i file dashboard modificati. Le migration e la configurazione dei timeout/retry/skip restano quelle della baseline.

Screenshot sintetici salvati in `tmp/v43-release-screenshots/coach-center-desktop.png` e `tmp/v43-release-screenshots/coach-center-mobile.png`. Il flusso integrato verifica anche assenza di overflow orizzontale a 390 px.
