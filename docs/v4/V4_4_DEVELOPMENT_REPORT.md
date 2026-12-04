# V4.4 — Prima slice del Coach per la mezza maratona

## Stato

Sviluppo locale sul branch `feature/v4-4-coach-improvements`, basato sulla V4.3 validata. Nessuna modifica è stata distribuita. Database, NAS, Supabase Cloud, sincronizzazioni e servizi esistenti non sono stati contattati.

## Funzionalità implementata

Nel Coach Center compare **Lunghi di corsa · dati osservati**. La vista riassume gli ultimi lunghi e quelli imminenti del ciclo selezionato, usando esclusivamente le sedute Planning marcate `running` e `long`.

- Mostra il target Planning e la distanza Garmin solo quando una singola associazione è verificata.
- Distingue seduta pianificata, attività associata, completamento manuale, associazione non verificata o multipla, copertura verificata senza attività e copertura parziale/sconosciuta.
- Se nella giornata c'è un'attività Garmin non collegata al lungo, la segnala come non associata: non la attribuisce alla seduta e non la considera prova di completamento o assenza.
- Mostra sonno e HRV della stessa data come contesto descrittivo, senza inferire causalità, readiness o prescrizioni. Duplicati discordanti restano espliciti.
- Non cambia il piano, non aggiunge formule o soglie fisiologiche, non modifica contratti RPC o migration.

Il riepilogo è utile per la preparazione alla mezza maratona quando il ciclo contiene lunghi espliciti; non assume che esista una gara o un obiettivo persistito.

## Verifiche sul tree finale

- `npm run test:analytics` — 57 test superati; include 3 regressioni nuove del riepilogo e della semantica di associazione/copertura.
- `npm run test:load` — 5 test superati.
- `npm run build` — TypeScript e Vite superati.
- `npm run test:charts` — 62 scenari Playwright desktop/mobile: 57 superati e 5 skip già presenti nella suite prima della slice. Il test nuovo del riepilogo passa in entrambi i viewport.
- Screenshot sintetici: `dashboard/test-results/v44-long-run-desktop-1280x900.png` e `dashboard/test-results/v44-long-run-mobile-390x900.png`.
- `git diff --check` — superato.

Questi risultati non equivalgono a un collaudo con i dati reali NAS né a una pubblicazione. Non sono state modificate dipendenze o migration.

## Demo locale

Da `dashboard`, avviare Vite con `npm run dev -- --host 127.0.0.1 --port 4179`; aprire `http://127.0.0.1:4179/tests/coach-long-run-preview.html`. La pagina usa esclusivamente fixture sintetiche e non richiede login né chiama servizi esterni.

## Prossimi incrementi

La slice non introduce una progressione prescrittiva del carico, un piano gara, tapering, score Recovery o decisioni automatiche. Tali comportamenti restano fuori da questa implementazione; saranno valutati soltanto sulla base di contratti e criteri approvati, con ulteriori test mirati.
