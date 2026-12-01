# V4.2 — Planning persistente, collegamenti Garmin e decisioni coach

## Ambito e stato

Implementazione locale sul branch `feature/v4-visual-foundation`, a partire da `3e8293880fe58b762c4b11d27ecdeea66730ce6c`. La slice collega la dashboard autenticata alle RPC Planning V1, introduce le sole RPC incrementali necessarie per link manuali e decisioni coach, e lascia separate le preview offline.

**Stato finale al 2026-12-01 — V4.2 validata.** Riferimento stabile `d98518837f5da519cc2d27dc0d273bfe2e527b12` su `feature/v4-visual-foundation`, identificato anche dal tag locale `v4.2-validated`. Il collaudo con dati Garmin autorizzati è una fase separata, descritta nel [piano staging](V4_3_STAGING_PLAN.md).

| Gate GitHub | SHA verificato | Esito |
|---|---|---|
| [PostgreSQL contract 46616823927](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46616823927) | `98de2983e81b07c75ae3fa52a367f842c1b261eb` | Success |
| [Supabase E2E 46616824222](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46616824222) | `98de2983e81b07c75ae3fa52a367f842c1b261eb` | Success |
| [Community Edition Checks 46631968778](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46631968778) | `d98518837f5da519cc2d27dc0d273bfe2e527b12` | Success |

Il diff fra i due SHA aggiunge due righe a `dashboard/tests/data-intelligence.spec.ts`. I gate SQL e Supabase attestano il primo SHA. Community Checks attesta lo SHA finale, che sincronizza la navigazione del test dopo il secondo login.

## Percorso funzionale implementato

1. L’utente autenticato usa `Planning` nella dashboard reale per creare e rileggere cicli e sedute via RPC. Cicli, sedute e link sono ricaricati dal server dopo ogni mutazione.
2. Le attività sono selezionate dall’archivio Garmin V2 già caricato. Il collegamento richiede conferma esplicita, usa l’ID bigint come stringa decimale e non effettua associazioni per data. La RPC verifica che l’attività esista, che sia libera da altri link attivi e che la revisione globale attesa sia corrente.
3. L’adapter puro Planning/archivio produce l’input del motore coach esistente. Rifiuta metadati/coverage insufficienti, ID incoerenti, attività collegate non caricate e tipologie Planning non mappate. Un link manuale esplicito è la sola prova di associazione; il giorno uguale non lo è. Il recovery proviene dalle righe `daily_summary` e resta descrittivo.
4. Il motore deterministico espone decisione, spiegazione, limiti, coverage e provenienza. Una modifica è applicabile solo se è una proposta `quality → easy` che corrisponde alla trasformazione consentita. L’intensità non mappata resta `unspecified`.
5. Approvazione e rifiuto sono registrati via RPC. L’approvazione ricontrolla atomicamente revisioni API/ciclo/seduta/archivio, validità della proposta e almeno due sedute non associate in giornate con coverage riconciliata. Applica soltanto `session_type` e titolo, campi già supportati da Planning. Il rifiuto non modifica la seduta.
6. La cronologia append-only registra decisione, revisioni, versione del motore e valori pre/post della seduta. `proposal_id` è unico per utente; lo stesso invio è idempotente, anche quando due richieste arrivano insieme. Una chiave riutilizzata con payload diverso viene rifiutata.
7. Il cambio account smonta il workspace con chiave identità; l’unmount annulla le richieste. Il client applica timeout/abort, DTO runtime validation e messaggi d’errore neutrali. I conflitti `40001` non sono ritentati e richiedono ricarica esplicita.

## Migration 0038 e sicurezza

Creato `supabase/migrations/0038_v42_coach_persistence.sql`; le migration validate 0036 e 0037 non sono state modificate.

- Aggiunge `planning_private.coach_decisions`, senza privilegi diretti a `PUBLIC`, `anon` o `authenticated`, con RLS abilitata e forzata.
- Tabella decisioni append-only: update, delete e truncate sono rifiutati.
- Le RPC pubbliche hanno `SECURITY DEFINER`, `search_path = ''`, allowlist server-side e `EXECUTE` concesso soltanto a `authenticated` (revoca esplicita a `PUBLIC`/`anon`).
- Il link usa la tabella e gli eventi esistenti, `activity_id bigint`, conferma obbligatoria, unicità dell’attività collegata a una sola seduta attiva e possibilità di più attività per seduta.
- Tutte le mutazioni avanzano la revisione globale e scrivono gli eventi Planning. Revisioni obsolete restituiscono SQLSTATE `40001` senza aggiornamento automatico.
- L’idempotenza ricontrollata dopo i lock di ciclo/seduta/revisione globale permette al secondo invio concorrente di osservare la decisione già registrata prima dei controlli di stale revision; la comparazione include anche il payload esatto della modifica.
- L’audit conserva titolo e tipologia prima/dopo, così la traccia mostra il cambiamento effettivamente applicato.

## File modificati o aggiunti

- `.github/workflows/v41-planning-rpc-e2e.yml` — esteso il gate locale Supabase con build e Playwright Auth/PostgREST; include migration 0038, identity checks e cleanup `always()`.
- `.github/workflows/v41-planning-sql-gate.yml` — include migration 0038 tra le modifiche che attivano il gate SQL esistente.
- `supabase/migrations/0038_v42_coach_persistence.sql` — RPC link/unlink, decisioni append-only e controlli atomici.
- `dashboard/src/planning/client.ts` — client Planning V1 con tipi, validazione runtime, paginazione snapshot, bigint/revisioni testuali, timeout e abort.
- `dashboard/src/analytics/planningAdapter.ts` — adapter puro con mapping esplicito e astensione fail-closed.
- `dashboard/src/analytics/coaching.ts` — rappresenta sedute skipped come non eleggibili e non inventa intensità nel passaggio proposto; i link espliciti restano validi anche con data civile diversa.
- `dashboard/src/components/v4/PlanningWorkspace.tsx` — UI autenticata per cicli, sedute, link manuali, analisi, approvazione/rifiuto e cronologia persistente.
- `dashboard/src/components/v4/v4-components.css` — stili essenziali del workspace, senza redesign generale.
- `dashboard/src/main.tsx` — voce Planning V4.2 e collegamento al client RPC reale. Il hook `useMemo` Planning è stato spostato prima dei return condizionali: lasciarlo sotto i return causava un errore Rules of Hooks al passaggio login → dashboard.
- `dashboard/playwright.config.ts` — esclude i test di integrazione reale dal preset locale offline, mantenendoli nel config dedicato.
- `dashboard/playwright.integration.config.ts` — target effimero loopback e inclusione dei test Planning e cambio account.
- `dashboard/package.json` — test analytics includono regressioni Planning e usano Node 22 TypeScript stripping.
- `dashboard/tests/planning.test.mjs` — test client/adapter, coverage, mapping esplicito, bigint, paginazione, abort, errori e proposta.
- `dashboard/tests/planning.integration.spec.ts` — test browser Auth/PostgREST per creazione, persistenza dopo reload, link manuale, approvazione, astensione, rifiuto e cronologia.
- `dashboard/tests/coaching.test.mjs` e `dashboard/tests/coach-preview.spec.ts` — regressioni per link esplicito, sedute skipped e intensità non specificata.
- `tools/local_supabase_planning_e2e.py` — applica 0034–0038 sul target Supabase locale verificato, crea account sintetici e verifica RPC/allowlist/link/decisioni; include doppio invio concorrente e passa credenziali sintetiche ai soli step successivi tramite `GITHUB_ENV`, mai stdout.
- `tests/sql/v41_planning_contract.py` — include 0038 in fresh/upgrade/atomic/restore e verifica grant, link, revisione, decisione rifiutata e approvata, idempotenza, audit, RLS, append-only, dati/vincoli dopo restore.
- `tests/test_v41_planning_rpc_contract.py`, `tests/test_v41_planning_e2e_workflow.py`, `tests/test_v41_sql_workflow.py` — regressioni statiche delle nuove RPC e dei gate.
- `docs/v4/V4_2_VERTICAL_SLICE_REPORT.md` — questo report.

## Verifiche della prima consegna (storico)

| Controllo | Esito |
|---|---|
| Branch/HEAD iniziale/status | PASS: repository V4, branch corretto, HEAD iniziale esatto, worktree inizialmente pulito |
| Build TypeScript/Vite (`npm run build`, Node 22.13.1) | PASS |
| Analytics, client dati, coaching e Planning (`npm run test:analytics`) | PASS, 47 test |
| Training Load (`npm run test:load`) | PASS, 5 test |
| Playwright locale fixture/offline (`npm run test:charts`) | PASS, 53; 5 skip previsti dalle condizioni desktop/mobile dei test |
| Raccolta Playwright del config d’integrazione (`--list`) | PASS, 3 test raccolti; nessuno eseguito contro Supabase |
| Static RPC contract | PASS, 5 test |
| Static E2E workflow/sicurezza | PASS, 5 test |
| Static SQL workflow | PASS, 5 test |
| `py_compile` harness e suite SQL | PASS |
| Parsing YAML dei due workflow con Prettier YAML parser | PASS |
| `npm audit --audit-level=moderate` | PASS, zero vulnerabilità |
| `git diff --check` | PASS; Git segnala soltanto normalizzazioni di fine riga |

Il primo tentativo locale della suite Playwright era stato avviato mentre un server Vite diagnostico occupava le porte previste; quel risultato è stato interrotto e non conteggiato. Dopo aver chiuso il server avviato da questa sessione, la suite completa è passata. La regressione Hook rilevata durante il debug è stata corretta e coperta dai test Auth browser, ora verdi.

## Collaudo dinamico e metodo Docker

- Host Windows con WSL 3.0.5, Docker Desktop 4.101.0 e Engine 29.10.1 (`desktop-linux`). Runner Ubuntu 24.04 per i gate Planning e Ubuntu 26.04 per replicare Community Checks sullo SHA finale. Python in ambienti virtuali 3.12.10 per SQL e 3.12.8 per Supabase Planning. Node 22.13.1 per Planning E2E e 22.23.5 per Community, con Chromium di Playwright 1.65.1.
- Il runner riceveva un archivio del tree Git, verificato sui blob, senza configurazione locale o credenziali dell’host. Ha eseguito gli step dei workflow dal checkout corrispondente. Sul daemon Linux dedicato dentro Docker, le porte dei servizi erano sul loopback del runner e nessuna porta era pubblicata sull’host. Il tentativo diretto con Docker Desktop era stato fermato dalla guardia di binding prima del caricamento della fixture.
- PostgreSQL `17.6` con quattro DB nuovi, password sintetica e identità cluster verificata. Superati i controlli statici, 14 test SQL e il test di restore custom-format. Verificati fresh, upgrade 0034–0038, rollback, ACL/RLS, replay concorrente e ripristino di dati e vincoli.
- Supabase CLI `3.4.0`, fuso IANA disponibile nel runner, bridge dedicato e immagini fissate nei workflow. Verificati identità, allowlist, RPC anonima respinta, link bigint, replay concorrente con un’unica scrittura e 3 scenari browser reali locali. Superato anche il percorso legacy separato. Credenziali sintetiche passate privatamente fra gli step. Terminato il collaudo, rimossi container, volumi, reti e dump di test.
- Sul tree finale, il timeout Community è stato riprodotto localmente ritardando la risposta Auth sintetica. Su Ubuntu 26.04 e fixture originale sono passate 10 esecuzioni mirate, cinque per progetto browser, poi la build, 53 test Node e 53 scenari Playwright con 5 skip preesistenti. Diagnosticati trace, screenshot ed error context nell’[artefatto 15470413226](https://github.com/mschiavo/garmin-coaching-hub/actions/runs/46616824025/artifacts/15470413226).

## Scenario riproducibile nel gate effimero

Il workflow `.github/workflows/v41-planning-sql-gate.yml` applica bootstrap/dashboard e migration 0034–0038 a database PostgreSQL sintetici, quindi controlla fresh/upgrade, ACL/RLS, rollback atomico e backup/restore.

Il workflow `.github/workflows/v41-planning-rpc-e2e.yml` avvia Supabase CLI 3.4.0 sul runner effimero, verifica quattro container/versioni, rete dedicata, binding `127.0.0.1` e system identifier; installa le stesse migration; testa due account Auth sintetici, allowlist, CRUD, conflitti, link manuale bigint, unlink, decisione concorrente e cronologia; compila il frontend e lancia Playwright contro Auth/PostgREST reali locali. Il cleanup è in uno step `if: always()`; l’ambiente si elimina col runner.

## Trade-off e limiti

- Il motore coach resta puro e deterministico; nessun automatico modifica il piano.
- L’unica applicazione supportata in questa slice è la conversione di una seduta futura `quality` a `easy`, con suffisso titolo e revisione atomica. Se il proposal non è esattamente rappresentabile, il pulsante di approvazione resta disabilitato.
- La decisione è vincolata alla revisione dell’archivio e alle evidenze di coverage; una nuova importazione o una revisione stale richiede analisi e decisione nuove.
- Il client Planning paginato verifica la revisione dello snapshot. Il collaudo concorrente copre il replay della stessa proposta e la singola scrittura.
- Le preview rimangono demo offline. Non sono state usate come sostituto del percorso autenticato.

## Git e sicurezza operativa

Il tag locale punta allo SHA stabile pubblicato. Il consolidamento aggiorna solo documentazione e riferimento locale. Nessun deploy o collegamento a Supabase reale, Garmin o NAS in questa fase.

## Correzione diagnostica Gate V4.2 (2026-11-29)

Il test SQL `test_v42_manual_links_and_append_only_idempotent_decisions` eseguiva alcune query amministrative su `planning_private.api_state`, `coaching.intelligence_state` e `planning_private.coach_decisions` mentre la connessione era ancora `SET ROLE authenticated`. Il `permission denied for schema planning_private` osservato nel Gate SQL è quindi coerente con il modello deny-by-default: è stato corretto il test ripristinando esplicitamente il ruolo amministrativo effimero per fixture e ispezioni, e riapplicando `login_as(ALLOWED)` prima di ogni RPC. Non sono cambiati grant o migration.

Per la chiamata RPC anonima, il precedente controllo esigeva soltanto `HTTP 401` e SQLSTATE `42501`, e nel log non stampava i valori osservati. La diagnostica ora registra esclusivamente status, codice d'errore filtrato e booleano `private_data_returned`; non stampa body o header. La [tabella ufficiale PostgREST 16](https://docs.postgrest.org/en/v16/references/errors.html) documenta `42501` come 401 senza JWT e 403 con JWT; il test accetta entrambi. Accetta inoltre `404/PGRST202` come funzione non presente nello schema cache per il ruolo anonimo, ma la successiva chiamata autenticata allo stesso RPC deve riuscire, impedendo di mascherare una funzione mancante. Ogni 2xx resta fallimento, anche con risposta vuota; payload con risultati privati è sempre fallimento.

Nuove regressioni locali coprono il classificatore HTTP, l'assenza di output del body e l'uso del ruolo amministrativo per ogni SQL diretto agli schemi privati/archivio nel test Gate B. Seguirono le esecuzioni dinamiche riportate nelle evidenze finali.

## Correzioni emerse nel collaudo finale

- Lo storico condiviso rendeva fragile il test SQL che assumeva una sola decisione totale. Il test confronta le righe precedenti e verifica un solo nuovo inserimento con lo stesso ID dopo il replay. Sistemati anche i casi di revisione globale del link e la validazione oggetto JSONB prima del replay.
- La RPC di link salvava la riga ma ometteva `linked_at` dalla risposta, che il client validava. La risposta di scrittura coincide ora con la lettura. La RPC coach respinge `cycle_id` nullo e sedute non appartenenti al ciclo, comprese quelle senza ciclo.
- Planning circoscrive i link alle sedute del ciclo selezionato. L’astensione ha una chiave per ciclo. Un conflitto di coverage fuori dalle sedute passate rimane parziale per l’analisi, mentre il conflitto pertinente blocca la proposta. I test browser usano la navigazione effettiva e selettori circoscritti allo stato e alla decisione.
- Dopo il secondo login la suite Community poteva scegliere il controllo mobile prima del montaggio della dashboard desktop. Il commit finale attende il contenitore autenticato prima della scelta. Le asserzioni di isolamento, inclusa la risposta tardiva del primo account, sono rimaste invariate.

Documenti per la revisione successiva: [audit](V4_3_FUNCTIONAL_AUDIT.md), [piano staging](V4_3_STAGING_PLAN.md), [proposta V4.3 e backlog](V4_3_COACH_CENTER_PROPOSAL.md).
