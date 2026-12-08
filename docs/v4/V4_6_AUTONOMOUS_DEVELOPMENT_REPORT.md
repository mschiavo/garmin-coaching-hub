# V4.6 — Finalizzazione e validazione del Coach

## Stato

- Branch: `feature/v4-6-autonomous-coach`.
- Base iniziale: `193e2f66728ae4bc292137c906c4fa3a667075d9`.
- Produzione NAS V4.5, Cloud, writer e job non toccati.
- Il flusso di persistenza completo è stato verificato in un Supabase CLI 3.4.0 effimero con Auth, PostgREST, gateway e PostgreSQL. Il prodotto **non è ancora pronto per il deploy come coach completo**: gli adattamenti restano circoscritti e il piano sull'archivio personale non giustifica lavoro di qualità o un target gara.

## Modifiche

- Il generatore può includere una seduta strutturata di qualità a basso dosaggio, basata su talk test, solo con archivio verificato, continuità stabilita, almeno sei settimane complete, frequenza minima, lungo recente, volume relativamente stabile, esposizioni recenti allo sforzo, almeno tre giorni disponibili e nessuna limitazione dichiarata. In assenza di soglie, non prescrive ritmo o frequenza cardiaca.
- Le fasi distinguono consolidamento, sviluppo, preparazione specifica e avvicinamento. Un taper di 14 giorni con volume obiettivo al 60% della baseline è limitato a storici completi e stabili, Recovery coperto e quota individuale del lungo disponibile; altrimenti viene omesso con motivazione. È un riferimento generale di meta-analisi, non una garanzia individuale ([Bosquet et al., 2007](https://pubmed.ncbi.nlm.nih.gov/17762369/); [Wang et al., 2023](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0282838)).
- Il calendario ora aggiunge una settimana post-gara senza corse programmate e senza rientro automatico. Migration `0044_v46_race_goal_deadline.sql` conserva la data della gara come scadenza dell'obiettivo, anche se il ciclo prosegue nella settimana di recupero.
- Migration `0042_v46_reconciliation_safety.sql` preserva la riga Garmin in caso di errore di riconciliazione e registra solo SQLSTATE sanitizzato. `0043_v46_recovery_decisions.sql` limita la proposta Recovery a evidenze individuali multiple e con copertura verificata. `0044` aggiorna la scadenza dell'obiettivo gara. Tutte sono additive e testate solo in ambienti effimeri.
- Il test d'integrazione usa `sync_garmin.import_activities`, cioè la funzione di persistenza del writer esistente, con chiamate di rete Garmin stub. Non usa un writer parallelo e non contatta Garmin reale.
- I sottoprocessi Node/Python scambiano JSON UTF-8 esplicito, correggendo il problema di codifica Windows che alterava titoli e impediva l'approvazione RPC.

## Evidenze PostgreSQL/Auth/PostgREST

Sul progetto sintetico pulito `final24`, migration 0034–0044:

- Auth/sessione reale; RPC anonima privata respinta (HTTP 401, SQLSTATE `42501`). Due account sintetici, allowlist e isolamento verificati.
- Generazione, salvataggio, approvazione, rifiuto, reload e replay idempotente del piano verificati via RPC reali.
- Writer sintetico → attività persistita → matching univoco automatico; ambiguità sottoposte a revisione; nessun falso positivo retroattivo.
- Riconciliazione in errore: record attività conservato e SQLSTATE registrato.
- Assessment Coach → proposta → approvazione Auth → Planning aggiornato → audit append-only e replay verificati.
- Recovery con coverage completa ammesso e persistito; coverage insufficiente rifiutata dal gate server-side.
- Migration 0044 verificata e riapplicata con ACL: `anon` senza EXECUTE, `authenticated` e `service_role` con EXECUTE.
- PostgreSQL 17.6 contract: 14 prove schema/RPC e 1 prova dump/restore superate.

## Archivio reale isolato

La precedente verifica del backup autorizzato aveva rilevato 122 attività, 338 giornate metriche, 12 settimane complete, continuità recente stabilita e Recovery recente coperto. Non è stato eseguito un nuovo restore dell'archivio in questa sessione.

La configurazione storica di prova (mezza maratona, 16 settimane, 3 sedute/settimana, nessun tempo obiettivo dedotto) aveva prodotto 16 settimane di preparazione, 46 sedute (30 facili, 15 lunghi, 1 gara, 0 qualità strutturate) e 60 giorni di riposo. Con la regola di calendario aggiunta, il risultato deterministico diventa 17 settimane calendario e 67 giorni senza corsa: si aggiunge una settimana post-gara con soli giorni di recupero. Questa settimana aggiunta è verificata con test sintetici ed E2E persistente; i dati personali non sono stati committati e non sono stati creati collegamenti allo storico Venezia.

La qualità strutturata è verificata con profilo sintetico stabile. Sul profilo reale la qualità resta esclusa perché l'evidenza disponibile non giustifica tale prescrizione. Il piano è prudente e basato sulla continuità, ma non dimostra la preparazione a un tempo specifico.

## Test finali

- Analytics: 84/84.
- Training Load: 5/5.
- Python: 67/67 (dipendenze installate in virtualenv temporaneo).
- PostgreSQL 17.6 schema/RPC e dump/restore: 15/15.
- Supabase Auth/PostgREST E2E con writer e migration 0034–0044: superato su progetto locale usa-e-getta.
- Build TypeScript/Vite: superata con configurazione locale temporanea e senza endpoint.
- Playwright desktop/mobile offline: 61 pass, 5 skip preesistenti (66 totali), dopo build pulita senza endpoint configurato.
- Playwright Auth/PostgREST su progetto sintetico pulito `final25`: 4/4; configurazione/approvazione piano, link, decisione rifiutata, sessione/Auth e logout.
- `git diff --check` e `py_compile` dei moduli modificati: superati.
- Screenshot sintetici: [desktop](artifacts/v46-coach-center-desktop.png) · [mobile](artifacts/v46-coach-center-mobile.png).

## Limiti aperti — non pronta per il deploy

1. Gli adattamenti applicati restano principalmente la conversione di una singola seduta futura di qualità in facile dopo deviazioni verificate o segnali Recovery persistenti. Spostamento/riprogrammazione e riduzione temporanea del volume non sono implementati end-to-end.
2. Il ritorno dopo inattività è trattato in modo conservativo quando sono disponibili sedute saltate verificabili, ma non copre tutti i casi di ripresa e di revisione del carico richiesti.
3. Matching e writer sono collaudati sul percorso reale di persistenza con Garmin stub, non contro Garmin Personal API. Nessuna chiamata Garmin reale è stata autorizzata o eseguita.
4. Le nuove migration non sono state applicate né sottoposte a preflight sul NAS/PostgREST 16.6; costi e pressione di memoria DS224+ restano da verificare prima di qualsiasi rilascio.
5. La settimana post-gara è verificata nel generatore, nella persistenza RPC e nel browser integrato. Il browser non simula un collaudo con Garmin Personal API reale.

## Rischi residui

| Gravità | Rischio | Mitigazione richiesta prima del deploy |
|---|---|---|
| Alta | Copertura incompleta degli adattamenti (spostamento e riduzione volume) e del rientro dopo stop; non equivale a coaching autonomo completo. | Revisione sportiva e test end-to-end degli scenari mancanti. |
| Alta | Nuove migration non applicate sul Synology e costi/compatibilità PostgREST 16.6 non misurati sul NAS. | Backup ripristinabile, preflight SQL/ACL e prova di carico isolata prima di una richiesta di deploy. |
| Media | Matching verificato con rete Garmin stub e dati sintetici, non con chiamata Personal API. | Collaudo autorizzato in ambiente controllato prima di abilitare il flusso reale. |
| Media | Il piano sull'archivio personale non giustifica qualità strutturata o un tempo gara. | Mantenere l'obiettivo come preferenza e richiedere revisione coach/atleta; non forzare l'intensità. |

## Deploy e rollback — solo predisposizione

Non eseguire il deploy finché la revisione sportiva non approva limiti e casi di adattamento mancanti. Un futuro rilascio richiederà backup NAS verificato, preflight compatibilità PostgREST/ACL/RLS, valutazione delle migration additive e promozione dei soli componenti necessari. Rollback applicativo al frontend V4.5 mantenendo migration additive e dati V4.6; non eliminare cicli, decisioni o link. Rollback DB richiede procedura separata verificata.

## Demo locale

1. Avviare un progetto effimero con Supabase CLI 3.4.0 e porte loopback.
2. Eseguire `python` sul runner `tools/local_supabase_planning_e2e.py` con target sintetico identificato e autorizzato dal runner; applica bootstrap e migration e usa account sintetici.
3. Per Playwright autenticato, generare credenziali esclusivamente tramite file environment temporaneo privato e verificare che URL/key puntino al progetto locale.
4. Per l'archivio personale, ripristinare il backup autorizzato in un container isolato e non configurare endpoint NAS/Cloud.

## Non implementato

- Spostamento di sedute e riduzione adattiva del volume; ricalibrazione obiettivo e copertura completa dei casi di ripresa dopo inattività.
- Integrazione Garmin Personal API reale, trasferimento workout all'orologio, AI esterna, app mobile nativa, deploy e condivisione multiutente.
- Nessuna modifica a NAS V4.5, database/cron/writer, Supabase Cloud, ScoutAnalyzer o Home Assistant.

**Giudizio:** le funzioni persistenti e il percorso writer→matching→analisi→adattamento approvato sono dimostrati in locale. V4.6 è pronta per revisione tecnica del codice e dei limiti, ma **non per il deploy NAS**.
