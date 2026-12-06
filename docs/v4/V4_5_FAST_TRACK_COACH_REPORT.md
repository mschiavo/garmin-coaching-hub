# V4.5 Coach operativo — report release candidate locale

## Stato e ramo

- Base V4.4: `4fab033578b166538fb73977a22c69ba4a23305e`.
- Ramo di lavoro: `feature/v4-5-fast-track-coach`.
- Ambiente: codice V4.5 locale, isolato dal NAS e da Supabase Cloud.
- Nessuna migration, dipendenza, modifica RPC o writer.

## Funzioni presenti

- Il Coach Center autenticato ricalcola il report selezionato con il ciclo e lo snapshot Planning correnti, l’archivio Garmin V2, la copertura e Recovery descrittivo.
- La scheda giornaliera include riepilogo del giorno, attività osservate, sedute pianificate, copertura, ultimo aggiornamento e prossima seduta. Il riepilogo settimanale, volume, Recovery e lunghi riutilizzano gli aggregati V4.4 esistenti.
- La valutazione giornaliera ora mostra nel Coach Center la proposta deterministica già prodotta da `adaptPlanningToCoaching`, con motivi, fonti, periodo, campioni, alternative, limiti, versione e scadenza.
- Le proposte restano consultive. La sola modifica già ammessa dal motore (seduta di qualità futura proposta come facile dopo scostamenti ripetuti con copertura verificata) richiede conferma e passa dalla RPC `planning_record_coach_decision_v1`.
- Rifiuti e approvazioni usano la cronologia append-only e l’idempotenza già definite nella migration 0038. Gli identificativi e `gch-coach-rules/0.1.0` non sono stati cambiati.
- Data storica, snapshot incompleto, errore di caricamento, fuso discordante, ciclo non modificabile, proposta scaduta o decisione già registrata continuano a bloccare le mutazioni. Senza ciclo si può leggere l’archivio e il contesto, ma non viene inventato un piano o generata una modifica.
- L’analisi persistente del Coach e quella della pagina Planning sono ora distinte visivamente; l’interfaccia non duplica proposta e pulsanti.

## Evidenze e limiti

- La fixture end-to-end usa Planning, copertura, Recovery e attività sintetiche. Rifiuto e approvazione sono verificati attraverso un RPC mock, incluso il testo di conferma; non è una scrittura su un database reale.
- Il report V4.4 `V4_4_REAL_DATA_VALIDATION_REPORT.md` documenta il precedente restore isolato dell’archivio Garmin reale e la verifica delle analitiche senza ciclo Planning. In questo incremento non è stato ripetuto il restore: il dump disponibile non contiene il ciclo ricostruito e il codice analitico esistente non è stato modificato.
- Non sono stati verificati con questo incremento una proposta legata al ciclo Venezia persistito, una decisione scritta su Supabase locale o un login reale. Le credenziali E2E non erano presenti nell’ambiente. La sincronizzazione Garmin, il NAS e Supabase Cloud non sono stati contattati.
- Le candidature Planning–Garmin restano non confermate; nessun link è stato creato.

## Test

- `npm run test:analytics` — 62 superati.
- `npm run test:load` — 5 superati.
- `npm run build` — TypeScript e Vite superati.
- `npx playwright test tests/coach-operational.spec.ts` — 4 superati tra desktop e mobile.
- `npm run test:charts` — 61 superati, 5 skip preesistenti, 0 falliti.
- `git diff --check` — superato.

I test Playwright nuovi esercitano desktop e mobile per presentazione della proposta, prove e provenienza, rifiuto persistito nella fixture, blocco dopo la decisione e conferma esplicita prima dell’approvazione.

Demo sintetica riproducibile: dalla directory `dashboard`, eseguire `npm run dev -- --host 127.0.0.1 --port 4179` e aprire `http://127.0.0.1:4179/tests/coach-operational-preview.html`.

La suite `npm run test:integration` non è stata eseguita: l’ambiente non contiene le variabili dell’account E2E locale. La fixture browser verifica l’integrazione UI/RPC simulata, non sostituisce la verifica Auth/PostgREST contro un database effimero.

## Non implementato / prerequisiti prima dell’uso NAS

- Nessuna importazione o ricostruzione automatica delle 19 settimane è stata aggiunta. Per avere confronti con quel programma, un ciclo e le sue sedute devono essere persistiti nel Planning attraverso il percorso già disponibile; l’assenza di link non viene aggirata.
- Il comportamento non è stato distribuito. Il NAS resta sulla V4.3; per usarlo lì servono revisione e autorizzazione separate alla pubblicazione.
- Questa release candidate non introduce prescrizioni di ritmo, volume, tapering, score Recovery o modifiche automatiche al piano.

## Commit

- Funzionalità: `b1760fb4302f424e946a336a704b952d060ab74f`.
- Report: sarà inserito nel commit documentale successivo.
