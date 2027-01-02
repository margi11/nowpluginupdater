# Now Plugin Updater 2.0.1 — piano (correzioni post-GA)

**Stato:** approvato il 2027-01-02 (piano e perimetro); passi 1.0-1.4 chiusi. Esiti in §6.
**Baseline:** 2.0.0 (`NowPluginUpdater200.xml`, SHA-256 `4793cf58dde603d1…`), branch `release/2.0.1` da `main` (`712a9e1`).
**Origine:** sessione di test post-GA del 2027-01-02 (470/470 verdi; difetti riprodotti con script a mock, quindi provano la logica e non la piattaforma).

## 1. Ambito: 9 difetti

Nessuna nuova funzione, campo, tabella, ruolo o ACL.

| # | Difetto | Correzione | File | Prova |
|---|---|---|---|---|
| 1 | Schedule remoto: il primo `create_schedule` può essere nel passato per un fuso avanti su UTC | Primo invio mai nel passato: `start` se dista piu' di 14 h, altrimenti `start + 14h`; dalla risposta si ricava lo scarto e si ricrea. Fino a 3 tentativi (ora legale). Se la delete del tentativo fallisce, il batch conserva l'id e l'errore lo dice | `NPUSchedule` `_createRemote` | harness + Australia |
| 2 | Cambio istanza durante Reschedule / Cancel schedule | `Context.blocker()` considera `S.scheduleBusy` | UI Page | harness + browser |
| 3 | `appsError` mostra "All up to date" e azzera la selezione | Si tiene la lista precedente, niente `afterAppsReload`, `appsFetchedAt = 0`; senza lista, conteggio non disponibile invece di 0 | UI Page `loadHome` | harness + browser |
| 4 | Vecchia schedulazione cancellata prima di costruire la nuova | `_payload` prima di toccare righe e schedulazione; in `create`, se fallisce le righe si chiudono subito con il motivo | `NPUSchedule` `create`, `reschedule` | harness |
| 5 | Cancel queued annulla come "non partita" un'app gia' in coda | Riga con claim scaduto e senza progress id: prima `_findRootOperation`. Trovata: si collega. Ricerca non riuscita: `launching`. Da controllare anche `_cancelRemote` | `NPUReconciler` | harness |
| 6 | Motivo di errore di un'altra app su tutte le righe del piano | Motivo cercato sull'item dell'app della riga; piano con piu' righe senza item corrispondente: nessun motivo aggiunto | `NPUReconciler`, `NPULocalAdapter`, `NPURemoteAdapter` | harness (dopo probe P1) |
| 7 | Dopo un rilascio parziale sparisce il pulsante Release | In `_qhLockOwner` l'eta' ignora i tracker `ours` in Failed | `NPUQueueHealth` | harness |
| 8 | Monitor: spinner infinito o falso "No install batches yet" | Errore scritto nel corpo se non ci sono dati; `openMonitor` distingue errore e assenza | UI Page | harness + browser |
| 9 | Sessione scaduta: il lancio continua | Errore di trasporto su `claimRow`: un nuovo tentativo, poi coda fermata con avviso; le righe restanti restano `queued` (Cancel queued) | UI Page `launchOne` | harness + browser (dopo probe P2) |

Rinviati: gli altri 10 (timori minori e i due solo da lettura sul remoto/viewer), elencati nella memoria di progetto.

## 2. Passi

1. **1.0 probe in sola lettura.** P1: campo che lega `sys_installation_schedule_item`, `sys_batch_install_item` e gli item di `batch/results` all'app. P2: risposta di `xmlhttp.do` con sessione scaduta.
2. **1.1 codice e test.** Per ogni difetto, prima un test dell'harness che fallisce, poi la correzione. Un commit per difetto. Versione 2.0.1. Revisione indipendente del diff.
3. **1.2 prove di interfaccia offline** sulla pagina simulata (difetti 2, 3, 8, 9).
4. **1.3 deploy unico** sulla console, update set "Now Plugin Updater 2.0.1".
5. **1.4 prove dal vivo.**
   - Australia come remoto: schedulazione a ~20 minuti (fuso UTC+1, il caso del difetto 1), verifica dell'ora, reschedule, cancel; poi una schedulazione lasciata eseguire (unica installazione remota).
   - Console: un'installazione reale dal Wizard (unica locale); errori intercettati nel browser per 3, 8, 9, senza scritture.
6. **1.5 release.** Merge nativo con il set di release, `NowPluginUpdater201.xml`, `lineage_check` contro 2.0.0, manifest.
7. **1.6 upgrade reale** 2.0.0 -> 2.0.1 su Australia: preview con 0 problemi, commit, codice uguale a `src/`, smoke.
8. **1.7 documentazione** (README, `Update-Sets/README.md`, landing, guida se serve) sul branch. XML 2.0.0 in `Old Releases/`.

## 3. Perimetro di scrittura

- **Console `empgmarongiu1`:** update set "Now Plugin Updater 2.0.1" e suo merge; Script Include `NPUSchedule`, `NPUReconciler`, `NPULocalAdapter`, `NPURemoteAdapter`, `NPUQueueHealth` (ed eventuale `PluginUpdaterAjax`/`NPUBase` se la versione lo richiede); UI Page `pgi_plugin_updater`; batch e righe di log di test; 1 installazione di una patch di un'app piccola.
- **Australia `democrmfalectriae163723` (condivisa con un altro progetto):** schedulazioni di prova e relativi eventi, creati e cancellati via console con l'utente di servizio esistente; 1 installazione schedulata di una patch; import, preview e commit dell'XML 2.0.1; application picker modificato se serve e riportato al valore letto.
- **Brazil:** nessuna scrittura.
- **Utenti, ruoli, ACL, property, credenziali:** nessuna modifica. Nessun utente di test.
- **Cleanup:** solo schedulazioni ed eventi creati dalla fase. Batch e log di test restano.
- **Git:** commit e push su `release/2.0.1`. `main` non si tocca.

Fuori perimetro (approvazione a parte): merge su `main`, tag, GitHub release, pubblicazione della landing.

## 4. Non coperto

- Installazione da zero della 2.0.1: richiede un reset globale della console (distruttivo). La 2.0.1 cambia solo codice di oggetti gia' presenti, quindi si propone il solo upgrade.
- Difetti 5, 6, 7: solo harness, perche' riprodurli dal vivo richiede installazioni fallite o una coda bloccata.

## 5. Criteri di uscita

Harness e `check.js` verdi con un test per difetto; ora della schedulazione su Australia uguale a quella chiesta; upgrade 2.0.0 -> 2.0.1 con 0 problemi di preview; `lineage_check` verde.

## 6. Esiti (2027-01-02)

- **1.0** P1: l'item del piano si lega all'app con `source_app_id` (`sys_installation_schedule_item`), `id` (`sys_batch_install_item`), `item_id` (`batch/results`). P2: sessione assente -> `xmlhttp.do` 401 `invalid token`; **su 401/500 `GlideAjax.getXMLAnswer` non richiama la callback**, decide il timeout della pagina (45 s per `claimRow`: 45+2+45 = 92 s, sotto il watchdog di 120 s).
- **1.1** 9 correzioni + 3 difetti trovati dalla revisione del diff (`_dropStray` solo su id nuovi, avviso se resta una schedulazione con orario errato, chiusura righe senza rileggere il target). Harness 495/495, `check.js` verde, versione 2.0.1.
- **1.3** deploy sulla console: 7 file, SHA uguale al repo, update set "Now Plugin Updater 2.0.1" `4dc72b5983e5131076f69320ceaad3ce` (7 voci).
- **1.4** difetto 1 su Australia (UTC+1): create confermato all'ora chiesta; reschedule da UI e cancel ok. Difetto 2: cambio istanza rifiutato durante il reschedule. Difetto 3: errore mostrato, conteggi "—". Installazione remota schedulata `sn_uibtk_condirend` 29.6.8 (13:13 UTC, batch `b_myefowxt_6816f79c_aud3`) e locale dal Wizard `sn_uibtk_mcp` 30.1.23: verificate (30.1.23 sulla console, 29.6.8 su Australia, righe di log `complete`); su Australia resta il piano eseguito (`installed`), nessun job o trigger pendente. **Passo 1.4 chiuso.** Difetti 8 e 9 dal vivo: passati (errore al posto di spinner e di "nessun batch"; coda fermata dopo due `claimRow` senza risposta, nessuna CICD). Da valutare: nella vista Launch la voce di connessione persa ha l'etichetta "Failed" anche se le righe restano `queued`. Cookie di sessione cancellati.
- Intercettazioni: `page.route` su `xmlhttp.do` non va bene (GlideAjax raggruppa le richieste e le ripresenta in loop); sostituire `getXMLAnswer` nella pagina.
