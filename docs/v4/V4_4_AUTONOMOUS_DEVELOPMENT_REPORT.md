# V4.4 — Rapporto di sviluppo autonomo

## Stato Git

- Branch di lavoro: `feature/v4-4-coach-improvements`.
- HEAD iniziale di questa sessione: `fc8a7db4dd78c6060dcf3ee2f23411ca68e7945c`.
- Commit funzionale creato: `48253c813bbf3e9fde2b71e50c4aa2e75e09214f` (`feat(coach): add weekly training and recovery context`).
- Il rapporto e gli screenshot sono aggiunti con un commit documentale separato.
- Base V4.3 non modificata; nessun push o merge.

## Funzionalità implementate

### Relazione Planning e attività

- Il Coach distingue sedute pianificate, associazioni Garmin verificate, completamenti manuali, completamenti senza link verificabile, attività non associate nello stesso giorno, associazioni non verificate o multiple, copertura discordante e giornate senza attività soltanto quando la copertura è verificata.
- Le attività collegate fuori dal ciclo restano distinte da quelle prive di qualsiasi collegamento.
- I link globali multipli non sono più ridotti all'ultimo record ricevuto.
- È stato aggiunto un riepilogo settimanale deterministico con conteggi espliciti e finestre di copertura; non formula prescrizioni.

### Volume di corsa

- Nuovo aggregato per settimana ISO, limitato all'intersezione tra ciclo, intervallo richiesto, archivio acquisito e giorni conclusi.
- Mostra distanza, durata, uscite e lunghi associati esclusivamente tramite link verificati.
- Distingue metriche assenti, zero verificato, metriche parziali e settimane non complete; le somme osservate parziali restano visibili ma sono marcate.
- La vista usa grafico, tabella desktop accessibile e schede mobile. Blu indica una settimana completa verificata; ambra una somma parziale o con copertura non verificata.

### Contesto Recovery

- Aggiunta copertura per fonte e per giorno per sonno, HRV, Body Battery, stress e daily summary.
- Stati espliciti: disponibile, assenza confermata, parziale, fallita, non supportata, sconosciuta, storica, discordante e giorno futuro.
- I valori storici restano visibili con la loro provenienza incerta; duplicati incompatibili non vengono scelti arbitrariamente.
- Sonno, HRV, Body Battery e stress sono presentati come contesto descrittivo. Non vengono inferiti causalità, readiness o giudizi clinici.

### Leggibilità e demo

- La legenda del grafico è stata abbreviata per evitare sovrapposizioni su viewport stretti; il significato completo è nel sottotitolo.
- Aggiunte regressioni analytics/Planning e verifica browser per riepilogo, copertura, dettaglio settimanale e layout mobile.
- Screenshot desktop e mobile generati esclusivamente dalla fixture sintetica.

## File principali

- `dashboard/src/analytics/coachCenter.ts`
- `dashboard/src/analytics/coachWeekly.ts`
- `dashboard/src/analytics/recoveryCoverage.ts`
- `dashboard/src/analytics/longRunReview.ts`
- `dashboard/src/components/v4/CoachOverview.tsx`
- `dashboard/src/components/v4/v4-components.css`
- `dashboard/tests/analytics.test.mjs`
- `dashboard/tests/planning.test.mjs`
- `dashboard/tests/coach-long-run-preview.tsx`
- `dashboard/tests/coach-long-run.spec.ts`

## Verifiche finali

Eseguite sul tree funzionale `48253c813bbf3e9fde2b71e50c4aa2e75e09214f`, dopo l'ultima modifica del grafico:

- `npm run test:analytics` — 62 test superati, 0 falliti, 0 skip.
- `npm run test:load` — 5 test superati, 0 falliti.
- `npm run build` — `tsc -b` e build Vite superati.
- `npm run test:charts` — 62 scenari: 57 superati, 5 skip preesistenti, 0 falliti; include desktop e mobile.
- `npx playwright test tests/coach-long-run.spec.ts` — 2/2 passati (desktop e mobile).
- `git diff --check` — superato prima del commit funzionale.
- Revisione visiva degli screenshot: legenda mobile leggibile e senza sovrapposizione; nessun overflow orizzontale globale nel test.

Nessun test SQL, integrazione Supabase o Python è stato eseguito: non sono stati modificati database, RPC, migration o codice Python.

## Screenshot e demo riproducibile

- Desktop, viewport 1280×900: [`screenshots/v44-coach-desktop-1280x900.png`](screenshots/v44-coach-desktop-1280x900.png).
- Mobile, viewport 390×900: [`screenshots/v44-coach-mobile-390x900.png`](screenshots/v44-coach-mobile-390x900.png).
- Da `dashboard/`: `npm run dev -- --host 127.0.0.1 --port 4179`; aprire `http://127.0.0.1:4179/tests/coach-long-run-preview.html`.
- La demo usa dati inventati in fixture locale; non chiama Garmin o servizi backend e non contiene dati personali.

## Decisioni progettuali

- Le associazioni Planning/attività dipendono da link espliciti; non si inferiscono da data, distanza o prossimità.
- La copertura archivio limita ogni aggregato. Una somma registrata non viene presentata come volume completo quando mancano giorni o misure.
- I lunghi sono identificati dal Planning e dall'associazione verificata, mai da una soglia di distanza.
- I riepiloghi sono deterministici e descrittivi; le decisioni esplicite esistenti restano separate dalle evidenze ricalcolate.
- Nessun contratto API, migration, dipendenza o comportamento di scrittura è stato cambiato.

## Non implementato

- Nessuna prescrizione automatica di ritmo, volume, intensità o recupero.
- Nessuna modifica automatica del Planning, tapering, obiettivo gara implicito o score fisiologico/readiness.
- Nessun LLM o servizio cloud.
- Nessun modello causale tra sonno/HRV e prestazione.
- Nessun collaudo con dati Garmin reali e nessuna distribuzione NAS/cloud.
- Nessuna nuova funzionalità V4.4 relativa a multiutente, privacy/export o cancellazione dati.

## Limiti, rischi e prossime evoluzioni

- La qualità dei riepiloghi dipende dai contratti di copertura e dai link espliciti disponibili nell'archivio; dati storici senza copertura verificabile restano storici/sconosciuti.
- Il numero di uscite riflette le attività di corsa presenti nell'archivio acquisito; le settimane incomplete possono sottostimare la realtà.
- La vista Recovery riassume lo stato per fonte, non valida clinicamente le misure.
- Prossimo incremento consigliato: verificare con fixture ulteriori casi di cambio ciclo e archivio, quindi raccogliere feedback d'uso prima di introdurre nuove interpretazioni. Ogni eventuale prescrizione richiede criteri e approvazione separati.

## Protezione della V4.3

Non sono stati contattati o modificati NAS, database di produzione, Supabase Cloud, credential store, writer Garmin, cron, backup, ScoutAnalyzer o Home Assistant. Non sono stati eseguiti import o sincronizzazioni reali.
