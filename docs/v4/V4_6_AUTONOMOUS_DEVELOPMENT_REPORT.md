# V4.6 Coach autonomo — rapporto release candidate

## Stato

- Branch: `feature/v4-6-autonomous-coach`.
- Base: `1293e88e2a38d71d7aeb561865a1769279ceedf1`.
- Release: candidate locale per revisione; nessun push o deploy.
- Produzione NAS, database NAS, writer, cron, backup e Supabase Cloud: non modificati.
- Tutti i dati usati nelle scritture d'integrazione e negli screenshot sono sintetici e confinati a Supabase locale effimero.

## Funzionalità implementate

- Percorso guidato **Nuova preparazione** per obiettivo, gara, data e tempo facoltativo, gare intermedie, disponibilità, indisponibilità e volume/lungo dichiarati quando lo storico non basta.
- Motore deterministico con chiave stabile della proposta, validazione dei vincoli, baseline ricavata solo da settimane con copertura attività completa, limite della singola seduta basato sul lungo recente verificato, obiettivo gara valutato soltanto su prestazione osservata della stessa distanza e assenza di ritmi/zone inventati.
- Anteprima giornaliera e settimanale con corse facili/lungo, riposo esplicito, indisponibilità e gare inserite dall'atleta. La generazione non scrive automaticamente. Salvataggio bozza, rifiuto/revisione, approvazione esplicita, pubblicazione atomica nel Planning e cronologia persistente.
- Lettura del goal strutturato del ciclo tramite RPC autenticata e revisione attesa; il Coach Overview espone la seduta odierna/prossima e l'obiettivo attivo, con dettagli analitici secondari.
- Migration `0039_v46_autonomous_coach.sql`: goal, bozze/eventi e RPC owner-scoped per lista/salvataggio/approvazione/rifiuto; creazione del ciclo/sedute e archiviazione del ciclo attivo in transazione.
- Migration `0040_v46_garmin_matching.sql`: riconciliazione delle nuove attività con sedute future candidate, collegamento automatico solo in caso stretto e univoco, suggerimenti ambigui da confermare e risoluzione idempotente. Nessun matching storico retroattivo per data/distanza.
- L'adattatore di pianificazione ignora riposo e gare come sedute saltate e preserva le guardie V4.5 su revisioni e decisioni esplicite.

## Collaudo ed evidenze

- `npm run test:analytics`: 75/75 passati.
- `npm run test:load`: 5/5 passati.
- `npm run build`: TypeScript e Vite superati.
- `npm run test:charts`: 61 passati, 5 skip preesistenti (66 totali), desktop e mobile; rieseguito dopo la correzione del taper.
- Supabase CLI 3.4.0, PostgreSQL/Auth/PostgREST effimeri: percorso RPC autenticato superato; il test end-to-end del Coach è passato dopo l'ultima modifica, includendo anteprima, scrittura bozza, approvazione, reload e Planning persistito.
- La suite browser d'integrazione completa (4 test) e il runner SQL/PostgREST (inclusi matching, replay/idempotenza, approvazione/rifiuto, ACL/RLS e isolamento account) erano già passati sulle stesse migration e RPC. In questa sessione il flusso Coach browser è stato ripetuto sul codice finale; non è stato ripetuto il runner SQL perché le migration e il codice SQL non sono cambiati.
- `python -m py_compile tools/local_supabase_planning_e2e.py` e `git diff --check`: superati.

Screenshot sintetici:

- Desktop: [v46-coach-plan-desktop.png](artifacts/v46-coach-plan-desktop.png).
- Mobile: [v46-coach-plan-mobile.png](artifacts/v46-coach-plan-mobile.png).

## Limiti funzionali da non confondere con una prescrizione validata

- Il piano corrente è una bozza prudenziale di continuità: propone sedute facili e un lungo ancorati al volume/distanza osservati. Non crea sedute di qualità o intervalli, né prescrive zone, ritmi o durata dove mancano dati affidabili. Perciò è operativo come struttura di calendario, non ancora un programma prestativo completo personalizzato per preparare una gara.
- La fase pre-gara è segnalata ma non applica una riduzione percentuale generica: il taper va revisionato dall'atleta o basato su evidenze individuali verificate. Il test assicura che il sistema non dichiari un taper quantitativo non dimostrato.
- La valutazione del tempo obiettivo è deliberatamente limitata; non estrapola prestazioni fra distanze diverse e non garantisce il risultato.
- Il matching automatico riguarda nuove attività e un insieme ristretto di segnali. Le situazioni ambigue restano da confermare. Correzioni manuali del link non applicano automaticamente doppie decisioni o adattamenti.
- L'adattamento riusa le proposte V4.5 con approvazione esplicita; non è un motore fisiologico che ricalcola autonomamente ogni componente del programma.
- Non è stato utilizzato un backup dei dati personali Garmin in questo branch; non sono stati eseguiti writer reali, matching storico o test sul NAS.

## Migration e rollback

- Nuove migration additive: `0039_v46_autonomous_coach.sql` e `0040_v46_garmin_matching.sql`. Non sono state applicate alla produzione.
- La prova d'integrazione ha applicato le migration soltanto a un progetto locale effimero.
- Nessun down migration distruttivo è previsto. Per una futura prova NAS: backup e restore verificato prima delle migration; mantenere frontend e schema additivo retrocompatibili; rollback applicativo al frontend V4.5 senza cancellare goal, eventi, collegamenti o cicli creati. Una rimozione dello schema richiede una procedura separata con inventario e backup.

## Riproduzione demo locale

1. Avviare un progetto locale Supabase con il percorso bootstrap e le migration del repository, includendo 0039 e 0040.
2. Eseguire `python tools/local_supabase_planning_e2e.py` con progetto e porte ammessi dallo script. Il runner crea account sintetici e verifica Auth/PostgREST, RPC e sicurezza; usare esclusivamente l'ambiente temporaneo.
3. Configurare il test browser con endpoint locale e account sintetico emessi dal runner, quindi eseguire `npm run test:integration` dalla cartella `dashboard`.
4. Eseguire `npm run test:analytics`, `npm run test:load`, `npm run build` e `npm run test:charts`.

## File e modifiche principali

- Generatore e UI: `dashboard/src/analytics/planGenerator.ts`, `dashboard/src/components/v4/AutonomousPlanBuilder.tsx`, Coach Overview e Planning workspace.
- Contratti client e snapshot: `dashboard/src/planning/client.ts`, `dashboard/src/planning/usePlanningSnapshot.ts`, `dashboard/src/analytics/planningAdapter.ts`.
- Persistenza e matching: migration 0039–0040 e `tools/local_supabase_planning_e2e.py`.
- Test: unitari del generatore/Planning, fixture Coach, regressioni Playwright e flusso autenticato d'integrazione.

## Non implementato

- Nessun deploy o modifica NAS/Cloud.
- Nessuna sincronizzazione Garmin reale né matching automatico retroattivo.
- Nessuna prescrizione automatica di intensità/ritmi, programma d'intervalli personalizzato, taper quantitativo o previsione gara fra distanze.
- Nessun adattamento automatico del programma senza consenso.
- Nessun isolamento multiutente validato per una distribuzione condivisa: l'uso dimostrato è owner-scoped in ambiente locale; non invitare utenti esterni.

La release candidate è pronta per revisione e demo isolata. La qualifica di coach autonomo completo per una preparazione prestativa e qualsiasi rilascio NAS richiedono ulteriore validazione sportiva e una successiva autorizzazione di deploy.
