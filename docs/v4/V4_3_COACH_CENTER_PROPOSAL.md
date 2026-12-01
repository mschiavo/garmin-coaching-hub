# V4.3 — Proposta Coach Center operativo

**Stato: proposta per revisione tecnica.** Base [V4.2 validata](V4_2_VERTICAL_SLICE_REPORT.md). I limiti dei contratti sono nell’[audit funzionale](V4_3_FUNCTIONAL_AUDIT.md).

## Percorso utente

L’utente autenticato apre **Coach**, sceglie un ciclo e vede la data civile dell’archivio, l’ultima sincronizzazione, la prossima seduta, il riepilogo del giorno e la settimana. Dalla riga di una seduta vede target, attività associate, stato e fonte. Se il motore propone un cambiamento può ispezionare evidenza, limiti e valori prima/dopo, poi approvare o rifiutare. Le decisioni del ciclo restano consultabili dopo ricarica. Il workspace Planning rimane proprietario delle operazioni di calendario e dei link manuali.

## Architettura proposta

1. **Ingresso autenticato.** Aggiungere una sezione all’`AppShell` reale, con lifecycle per identità come Planning. Usare l’archivio V2 già letto dal client e il client Planning esistente. Estrarre dal workspace il caricamento coerente di ciclo, sedute, link e decisioni da riusare, mantenendo un solo percorso per conferme e ricarica. Cambio ciclo, data, filtro o sessione invalida le letture in volo. Nessun servizio browser aggiuntivo.
2. **Composizione pura.** Un modello di vista riceve `Archive`, snapshot Planning, data di riferimento e fuso visualizzato. Genera schede giornaliere e settimanali, senza persistere report derivati. Rendere esplicita la finestra effettivamente acquisita, distinguendo archivio in ritardo, incompleto e indisponibile. Le viste mostrano fonte, finestra, campioni e revisioni. Lettura parziale non abilita operazioni che richiedono un trasferimento completo.
3. **Periodo e agenda.** Usare funzioni civili di `dates.ts`. Giorno corrente provvisorio, giorni passati eleggibili a valutazione solo con evidenza. La prossima seduta è la prima `planned` del ciclo dalla data di riferimento inclusa, ordinata per data, ordinale se disponibile nel DTO, altrimenti ID come spareggio deterministico. Per più sedute nello stesso giorno, indicare il giorno e mostrare le sedute a pari data senza inventare un orario. Settimana ISO selezionabile con indicazione aperta, conclusa o parziale, riusando `weeklyReport`, `loadTotals`, `recovery` e la selezione di coorte già presente in Advanced Analytics.
4. **Pianificato ed eseguito.** L’aderenza deriva da link espliciti. Separare attività collegate, completamento manuale, seduta passata non associata con coverage verificata, seduta non valutabile e casi con più link o dati discordanti. Escludere annullate e saltate dalle mancate. Mostrare le attività fuori piano separatamente. Confrontare distanza e durata soltanto quando il target e la misura osservata sono disponibili e comparabili. Una somma osservata parziale rimane etichettata, e lo zero richiede evidenza.
5. **Proposte e conferme.** Riutilizzare `adaptPlanningToCoaching`, `assessTraining` e `applicableSessionChange`. Mostrare regola/versione, evidenze, campioni, orizzonte e motivi di astensione. L’azione approvabile resta `quality → easy` conforme a 0038, con conferma esplicita e revisioni ricontrollate dal DB. Le azioni usano la valutazione corrente con validità di sette giorni; le viste storiche sono in sola lettura. Un conflitto impone ricarica e nuova valutazione. Mantenimento e astensione informano l’utente, senza modifiche automatiche. Sono esclusi punteggi, trend fisiologici nuovi, prescrizioni da Recovery e automatismi di recupero.
6. **Continuità.** Usare le righe append-only esistenti, filtrate nel client per ciclo e ordinate per `created_at` con ID come spareggio dopo il caricamento delle pagine. Mostrare stato storico, data, revisione e cambiamento effettivo. Una corrispondenza per proposta nel workspace condiviso è un precedente del workspace, perché la lista non identifica l’attore. Rendere visibile un precedente con la stessa chiave e distinguere il nuovo calcolo dalle evidenze storiche. Bloccare un reinvio ambiguo dalla vista e rinviare la rivalutazione persistibile con stessa chiave a un contratto esplicito, anziché modificare artificiosamente gli ID. Il replay identico, quando necessario, usa lo stesso payload e le garanzie server.
7. **UI e schema.** Riutilizzare `DataState`, `MetricCard`, `EvidenceTooltip` e i componenti Planning già utili. Proposta iniziale con zero nuove dipendenze e zero migration. I dati a disposizione del Coach arrivano dalle RPC esistenti. Obiettivi persistenti, storico completo delle evidenze e proprietà per atleta rimangono fuori dalla slice.

## Backlog e complessità

Stime comparative per implementazione e collaudo, esclusi approvazioni e provisioning. **S** indica circa 0,5–1,5 giorni, **M** 2–3, **L** 4–6. P0 è indispensabile alla slice, P1 completa l’esperienza dopo P0, P2 resta fuori dalla prima consegna. Lavori sovrapposti richiedono una stima di calendario separata.

| Priorità | Funzionalità e costo | Criteri di accettazione |
|---|---|---|
| P0.1 | Coach autenticato e snapshot condiviso · L | A ammesso vede ciclo e archivio; anon e B fuori allowlist non vedono dati. Test con pagina tardiva, cambio filtro/ciclo/logout e revisione incompatibile. Nessuna singola vista mescola due snapshot Planning. |
| P0.2 | Prossima seduta e confronto piano/eseguito · M | Risultato deterministico anche con più sedute nello stesso giorno, a cavallo di DST e senza prossima seduta. Link esplicito anche tra giorni diversi; dati discordanti, manuali, mancanti, multi-link e fuori piano hanno stati distinti. |
| P0.3 | Report giornaliero e stati delle evidenze · M | Report del giorno con provenienza, data di sincronizzazione, osservazioni e coverage; oggi provvisorio, zero verificato distinto dal dato assente, misure parziali segnalate. Test con fixture completa, legacy, incompleta e conflittuale e recupero dopo errore. |
| P0.4 | Sintesi settimanale · M | Settimana ISO visibile con piano/eseguito e analisi esistente. Nessun delta su finestra incompleta; Efficiency mostra confronto solo su coorte omogenea, settimane chiuse e campioni minimi. Test di confine domenica/lunedì e periodo assente. |
| P0.5 | Proposte spiegabili e applicazione esplicita · M | Motivi e fonti visibili, caso di astensione ripetibile, sola modifica ammessa con conferma. Revisioni obsolete, evidenza discordante sulla seduta pertinente e doppio invio testati con RPC reale effimera. |
| P0.6 | Cronologia e continuità · M | Approva/rifiuta e ricarica mostrano la stessa decisione con pre/post e revisione. Ordinamento stabile, filtro ciclo, precedente visibile, invio ambiguo gestito e rifiuto senza variazione della seduta. |
| P0.7 | Validazione della slice · M | Test puri, Playwright fixture, E2E Auth/PostgREST, contratti SQL intatti. Flusso completo su desktop/mobile e verbale staging sintetico. La verifica Garmin separata segue il [piano staging](V4_3_STAGING_PLAN.md). |
| P1 | Export settimanale da Coach · S | Riutilizza la serializzazione esistente con gli stessi periodi, unità e limiti mostrati a schermo. |
| P2 | Goal Center reale, rivalutazioni multiple e storico delle evidenze · L ciascuno, preliminare | Richiedono requisiti e contratti dedicati. Prima di stimare il multi-atleta serve decidere proprietà, segregazione, migrazione e autorizzazioni. |

## Decisioni da ratificare

- Confermare workspace a singolo archivio condiviso nel perimetro V4.3 e il trattamento dei precedenti del workspace senza identificazione dell’attore.
- Confermare fuso archivio come riferimento della pagina e regole di visualizzazione per un ciclo con fuso differente.
- Confermare che la prima slice salva le decisioni esplicite e ricalcola i report all’apertura. Una riproduzione storica identica dopo nuove importazioni richiederebbe persistenza delle evidenze e una decisione sulla conservazione.
