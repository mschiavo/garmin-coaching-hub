# V4.6 Coach autonomo — rapporto di completamento e validazione

## Stato della release candidate

- Branch: `feature/v4-6-autonomous-coach`.
- Base iniziale: `94c8f8b3d719fc210bae725b75d6e142ae4170b`.
- Produzione: V4.5 sul NAS. NAS, Supabase Cloud, writer, cron, backup e servizi condivisi non sono stati modificati.
- Esito: slice V4.6 implementata e collaudata localmente; release candidate non pubblicata. Il Coach è operativo per bozze, approvazioni, matching prudente e una classe circoscritta di adattamento. Non è certificato come programma sportivo completo né come prescrittore autonomo.

## Funzionalità implementate

- **Nuova preparazione** acquisisce obiettivo, gara, data e tempo facoltativo, gare intermedie, disponibilità, preferenze, indisponibilità e limiti dichiarati. Le incongruenze sono rifiutate dal validatore.
- Il generatore deterministico (`gch-plan/0.3.0`) ricava baseline, settimane complete, frequenza, volume, lungo recente, continuità, recupero e prove gara dalla copertura e dalle attività disponibili. Se la copertura recente è incompleta, non trasferisce il volume storico a una ripresa presunta.
- Il piano distingue sedute facili, lungo, riposo/indisponibilità, gare, settimane di consolidamento personali e fase pre-gara. Il volume rimane ancorato alle evidenze: non è applicato un aumento percentuale standard e le sedute saltate non vengono accumulate.
- Una qualità strutturata è utilizzata soltanto quando esistono segmenti ordinati e copertura/continuità sufficienti. In assenza di struttura, esposizioni Garmin recenti ripetute possono motivare esclusivamente una seduta progressiva qualitativa basata sul talk test; non vengono inventati ripetizioni, zone, ritmi o soglie.
- Il flusso della proposta è: anteprima → bozza persistente → approvazione o rifiuto esplicito → pubblicazione atomica nel Planning. Bozze, goal, revisioni e decisioni sono persistiti con RPC owner-scoped e idempotenza.
- Migration 0040 aggiunge il punto di riconciliazione sul writer PostgreSQL: una nuova riga attività può produrre un link automatico solo con candidata unica e segnali forti; casi ambigui diventano suggerimenti espliciti. Non viene eseguito matching retroattivo.
- Il Coach confronta le attività già collegate descrittivamente e può proporre la conversione di una futura seduta di qualità in facile dopo scostamenti ripetuti o assenze con copertura verificata. La decisione richiede approvazione e registra una revisione append-only; il piano non viene mutato durante la generazione della proposta.
- Migration 0041 espone tramite RPC soltanto etichette allowlistate di Training Effect e tipo gara, senza restituire payload Garmin grezzi.
- Coach Center mostra seduta odierna/prossima, obiettivo e sintesi; calendario e approfondimenti restano accessibili. Screenshot aggiornati usano esclusivamente account, piano e attività sintetiche.

## Validazione con archivio Garmin reale isolato

È stato riutilizzato il backup locale autorizzato del 4 dicembre, ripristinato in un container PostgreSQL effimero distinto dalla produzione. Il generatore ha ricevuto solo campi necessari alla baseline; nei log e nel repository non sono stati salvati record, nomi, ID o dettagli personali.

- Archivio letto: 122 attività; 338 giornate con copertura attività.
- Alla data sorgente usata per l’analisi (`2026-12-01`): baseline `verified_archive`, 12 settimane complete, continuità `established`, lungo recente disponibile e copertura Recovery recente `complete`.
- Sono state rilevate 6 esposizioni Garmin recenti classificate con etichette di sforzo elevato, ma nessuna struttura di workout ordinata riutilizzabile e nessuna prestazione esplicitamente classificata gara utile al confronto sul tempo.
- Con obiettivo e disponibilità di prova sintetici, il generatore ha prodotto una bozza `ready` di 16 settimane e 47 sedute, di cui 7 qualitative e 0 strutturate. La qualità proposta resta descrittiva; non equivale a una prescrizione verificata. Il tempo gara è rimasto non valutabile.
- Non sono stati importati i cicli storici di Venezia, creati link Planning-Garmin reali o scritti dati nel NAS. Lo storico è stato usato solo per fatti osservabili e il clone è stato arrestato dopo il controllo.

Il backup è uno snapshot storico, non un inventario live. Le 338 giornate si riferiscono alla copia disponibile, non alla copertura successiva al suo punto di acquisizione.

## Integrazione e regressioni

Esecuzione su Supabase CLI 3.4.0, Auth/GoTrue, PostgreSQL e PostgREST effimeri, database inizializzato da zero con bootstrap e migration 0034–0041. Auth e RPC non erano mock.

- Login e sessione sintetica; accesso anonimo negato.
- Allowlist e isolamento fra due account verificati.
- Salvataggio, replay idempotente, rifiuto e approvazione della bozza; obiettivo e sessioni leggibili dopo la persistenza.
- Proposta malformata non approvabile; sostituzione atomica del ciclo attivo e rimozione dei blocchi strutturati quando una seduta viene convertita in facile.
- Trigger reale sulla tabella Garmin verificato con righe sintetiche: link unico affidabile, suggerimento ambiguo, conferma esplicita, replay idempotente e guardia contro matching storico.
- RPC esistente di decisione Coach verificata con assenza certificata sintetica, due sedute pregresse, approvazione della conversione quality→easy, aggiornamento Planning, audit append-only e replay idempotente.
- Playwright integrato con Auth/PostgREST reali: 4/4 test superati, inclusa generazione, anteprima, bozza, approvazione e reload.
- Build TypeScript/Vite superata.
- `npm run test:analytics`: 81/81.
- `npm run test:load`: 5/5.
- Suite Python: 61/61; test del backup con pytest: 16 passati, 1 skip preesistente.
- Suite SQL su PostgreSQL 17 effimero: 17/17.
- `npm run test:charts`: 61 passati, 5 skip preesistenti (66 totali), desktop e mobile. Un primo run aveva compilato `dist` con configurazione Auth sintetica del test integrato; dopo build pulita senza variabili Vite E2E, il test del bundle senza configurazione e l’intera suite sono passati.
- `py_compile` dei moduli Python interessati e `git diff --check` inclusi nei controlli conclusivi.

## Limiti aperti e valutazione sportiva

- Il risultato reale mostra capacità di generare una bozza ancorata allo storico; non prova che un piano prepari a una gara obiettivo. Con i dati disponibili non sono giustificati un tempo gara, un taper quantitativo o una progressione del lungo oltre quanto osservato. L'atleta deve rivedere questi aspetti prima dell'uso.
- La logica di qualità usa struttura ordinata osservata oppure, nei casi ammessi, una sola forma qualitativa descritta. Non produce workout intervallati Garmin né una periodizzazione di picco validata da un professionista.
- L'adattamento persistente dimostrato è circoscritto alla conversione prudente di una seduta futura di qualità in facile. Spostamento automatico, ripresa progressiva, ricalibrazione obiettivo e gestione autonoma di tutte le situazioni richieste non sono implementati.
- Il trigger SQL è stato collaudato con inserimenti Postgres sintetici, non con una chiamata live a Garmin Personal API né con un job writer NAS. Il percorso usa il trigger quando il writer inserisce nella tabella interessata; la sync reale resta da collaudare in staging.
- Auth/RLS è stato verificato in un progetto locale effimero. Nessun multiutente condiviso è autorizzato: la allowlist esistente non dimostra isolamento di un'istanza condivisa.
- Non eseguiti deploy, migration, sincronizzazioni reali o verifiche di carico sul NAS. La V4.6 non è compatibile automaticamente con la produzione V4.5 finché migration 0039–0041 non siano approvate e collaudate sul target in un successivo rilascio autorizzato.

## Migration e rollback

Migration additive nuove: `0039_v46_autonomous_coach.sql`, `0040_v46_garmin_matching.sql`, `0041_v46_coach_evidence.sql`. Verificate sul clone locale con Auth/PostgREST; nessuna migration applicata al NAS.

Per un futuro rilascio: backup NAS e restore verificato prima delle scritture; preflight PostgREST/ACL/RLS; promozione dei soli componenti approvati. Rollback iniziale al frontend V4.5 mantenendo lo schema additivo e i dati V4.6. Non eliminare goal, bozze, audit o link. La rimozione delle migration richiede piano separato con backup e inventario.

## Screenshot e demo riproducibile

- Desktop sintetico: [v46-coach-plan-desktop.png](artifacts/v46-coach-plan-desktop.png).
- Mobile sintetico: [v46-coach-plan-mobile.png](artifacts/v46-coach-plan-mobile.png).
- Ambiente Auth/PostgREST locale: usare Supabase CLI 3.4.0, porte loopback ammesse dal runner e `tools/local_supabase_planning_e2e.py`; il runner applica il set SQL 0034–0041 e crea utenti/dati sintetici. Eseguire dalla directory repository.
- Per browser integrato, esportare le credenziali sintetiche solo in un environment file privato del runner, avviare i proxy locali su loopback e lanciare `npm run test:integration` dalla cartella `dashboard`. Non copiare le chiavi generate nei log.
- Per la demo archivio reale, serve un backup autorizzato ripristinato in un container effimero; non usare un endpoint NAS/Cloud.

## File principali

- Generatore/baseline: `dashboard/src/analytics/planGenerator.ts`.
- Assessment Coach: `dashboard/src/analytics/coaching.ts` e `planningAdapter.ts`.
- Builder e visualizzazione: `AutonomousPlanBuilder.tsx`, `CoachOverview.tsx`, `PlanningWorkspace.tsx`.
- Contratti RPC: `dashboard/src/dataApi.ts`, `dashboard/src/planning/client.ts`.
- Persistenza e writer hook: migration 0039–0041.
- E2E sintetico: `tools/local_supabase_planning_e2e.py`; regressioni: test analytics, Planning e `tests/test_v46_local_e2e_ports.py`.

## Non implementato

- Nessun deploy o modifica NAS/Cloud, nessun writer Garmin reale.
- Nessun trasferimento workout su orologio, AI esterna, app mobile nativa o V4.7.
- Nessun matching automatico retroattivo.
- Nessun piano prestativo o taper con formule non validate; nessuna promessa sul tempo gara.
- Nessun auto-spostamento o auto-aggiornamento del piano senza approvazione.
- Nessun uso condiviso multiutente autorizzato.

La V4.6 è una release candidate locale con persistenza e riconciliazione dimostrate su servizi effimeri. Non va presentata come coach prestativo completo né distribuita sul NAS prima della revisione dei limiti sopra.
