# Now Plugin Updater — backlog per la release 1.7.2

Documento di passaggio tra conversazioni, scritto il 2026-11-22. Raccoglie la correzione già fatta (scope Global per job e property di sync) e tutte le opportunità di miglioramento emerse dalla revisione completa del codice.

I numeri di riga si riferiscono al **working tree del 2026-11-22**, che contiene già la correzione dello scope non committata. Ricontrollali prima di modificare.

Legenda:
- **✔ verificato:** controllato direttamente sul codice o sull'istanza.
- **~ da verificare:** riportato dai revisori e plausibile, non ancora confermato.

---

## 0. Stato di partenza

### 0.1 Correzione già fatta (non committata)

**Origine.** Su `buildagentitalia` (Brazil Patch 2, app ≤ 1.7.0), il 20/11/2026 alle 12:06 `francesco.dimaggio` ha avviato la sync con lo Store mentre aveva **Marketing Tender Portal** (`x_snc_mar_ten_por`) come applicazione corrente nell'application picker. Effetti:
- comparsi gli errori "Not allowing update of property: x_npu.sync_state" e "…__npu_sync_job_id";
- il job one-shot `c6e0fdeb…` è nato in quello scope ed è rimasto orfano.

La piattaforma usa l'applicazione corrente della sessione, non lo scope dello script, e un insert con GlideRecord di un record di metadati ne eredita lo scope.

**Modifiche** in `src/script_include/PluginUpdaterAjax.js`:
- `_writeSyncState`: `sys_scope`/`sys_package` = `global` su `x_npu.sync_runtime_state`, sia nel primo insert sia per riparare un record esistente;
- `syncStore`: `sys_scope`/`sys_package` = `global` sul job one-shot, poi rilettura del record. Se lo scope non è global, il job viene cancellato, il lock rilasciato con `error` e il client riceve "Could not start the sync job in the Global scope (current application: X). Switch the application picker to Global and try again.";
- nuovo helper `_currentAppName()`, basato su `gs.getCurrentApplicationId()`.

**Test su `empgmarongiu1`** (2026-11-22, Brazil Patch 2). L'applicazione corrente è stata verificata sulla sessione, non sulla preferenza.

| Caso | Job | Property | Esito | Il job si cancella da solo |
|---|---|---|---|---|
| 1.7.1, app scoped selezionata | scope dell'app scoped | scope dell'app scoped | `done` | **no**: orfano, nessun errore nel log |
| Correzione, app scoped selezionata | Global | riparata a Global | `done` | sì |
| Correzione, Global selezionata | Global | Global | `done` | sì |

In nessun caso il job o la property sono finiti in un update set.

**Non testato:** il ramo di fallback, cioè quello in cui la piattaforma ignora lo scope esplicito (job cancellato e messaggio d'errore).

**Stato di empgmarongiu1:**
- lo Script Include contiene la correzione (SHA-256 `59A815C2E268E39D7DFC2DEABD3A4912B4FB7D620034451BC6FDEEDCB279A9C1`), catturato nell'update set **Default**;
- l'app di test `NPU Scope Test` e tutti i suoi residui sono stati rimossi;
- l'applicazione corrente dell'admin è di nuovo Global.

### 0.2 Note operative
- **Credenziali:** `buildagentitalia.cred` è nella root del repo, contiene una password in chiaro e git non lo ignora. **Non committarlo.** Va cancellato.
- **`v171_spec.md`:** l'ha cancellato l'utente di proposito. Non ripristinarlo.
- **Release:** costruire l'XML 1.7.2 **partendo dall'ultimo XML pubblicato** (`NowPluginUpdater171.xml`), non da un export dell'istanza (vedi memoria "Update set lineage"). Aggiornare `plugin_updater_spec.md` (§18 decision record, §19) e `README.md`.
- **Test sull'istanza:**
  - l'istanza di test è `empgmarongiu1` (admin via MCP `jarvis-servicenow`); va chiesta conferma prima di ogni scrittura;
  - `GET /api/now/ui/concoursepicker/current` mostra l'applicazione corrente della sessione; `PUT /api/now/ui/concoursepicker/application {app_id}` la cambia;
  - il record `sys_user_preference apps.current_app` non si aggiorna subito: non usarlo come verifica;
  - la pagina dei risultati di `sys.scripts.do` non ha `g_ck`: tornare in Home prima di chiamare la REST dal browser;
  - deploy dello Script Include: Scripts - Background via Playwright (route+fulfill da un file in `.playwright-mcp/`), poi verifica dello SHA-256 rispetto a `src/`.
- **Controlli offline obbligatori:** `node --check` e il controllo delle parole riservate ES3 come chiavi o proprietà (acorn del Now SDK). Lo script del controllo va ricreato: era nello scratchpad.

---

## 1. Proposta per la 1.7.2

Modifiche piccole e locali: **S1–S5, U1–U6, F4, F6, C1**. Da provare prima su empgmarongiu1: **S6, S7**. Tutto il resto può andare in una release successiva.

---

## 2. Script Include — `src/script_include/PluginUpdaterAjax.js`

### Bug

**S1 ✔ — `u_dependency_snapshot` troncato, quindi JSON non valido** (L1063; effetto a L1488-1490)
```js
depSnapJson = JSON.stringify(a.depVersions || {}).substring(0, 4000);
...
try { depCurrent = JSON.parse(depSnapshotJson) || {}; } catch (e) { depCurrent = {}; }
```
- **Problema:** il taglio a 4000 caratteri produce JSON non valido, e il Monitor perde *tutte* le versioni correnti delle dipendenze di quella riga. Succede con le suite grandi: N4 ne aveva 80 scope, circa 2,4 KB.
- **Fix:** aggiungere voci finché il JSON serializzato resta ≤ 4000, oppure togliere prima i fratelli di suite.

**S2 ✔ — `syncStore` ignora il fallimento della scrittura del lock** (L743-746)
- **Problema:** `_writeSyncState` restituisce `false` se fallisce, ma il job viene creato lo stesso. Senza lock si possono avviare sync concorrenti. Il job poi non registra l'esito ("property missing" o "belongs to another sync") e il client mostra "Still running after 5 minutes".
- **Fix:** se la scrittura restituisce false, `return {queued:false, error:'Could not record the sync state'}` prima di creare il job.

**S3 ✔ — "Last upgraded" e versione di riserva sbagliati** (L68-72, L117-125)
- **Problema 1:** il codice legge `getValue('completed')` e `getValue('started')`, ma su `sys_upgrade_history` i campi si chiamano `upgrade_started` e `upgrade_finished` (verificato su buildagentitalia). Si ricade quindi sempre su `sys_created_on`.
- **Problema 2:** `sys_upgrade_history` registra anche le installazioni delle app (`to_version` = nome dello scope, `from_version` = `n/a`). `orderByDesc('sys_created_on')` + `setLimit(1)` prende quindi l'ultima app installata: in Home "Last upgraded" mostra quella data e non l'ultimo upgrade della piattaforma.
- **Problema 3:** la stessa query è ripetuta due volte.
- **Fix:** filtrare gli upgrade della piattaforma, per esempio `to_versionSTARTSWITHglide-` (da verificare sull'istanza), leggere `upgrade_finished`/`upgrade_started` e fare una sola query.

**S4 ✔ — `attachWorker` scrive senza condizioni e accetta un `pid` non valido** (L1672-1677)
```js
var pid = this._sysId(this.getParameter('sysparm_progress_id') || ...);   // '' se non valido
gr.setValue('u_progress_id', pid);                                          // senza condizioni
```
- **Problema:** un `progress_id` vuoto o non valido cancella un pid già presente (per esempio uno trovato da `findLaunch`) e toglie il claim. Dopo 60 minuti la riga fallisce come "never launched". È l'unica scrittura del percorso di lancio che non passa da `_casRow`.
- **Fix:** rifiutare la chiamata se `!pid`, e scrivere tramite `_casRow` solo se il pid è vuoto o uguale.

**S5 ✔ — La riverifica marca `complete` righe mai lanciate** (`_reverifyPass`, L1885-1915)
- **Problema:** le righe `cancelled`/`failed` senza pid, chiuse nelle ultime 6 h, diventano `complete` se la versione target risulta installata. Scenario: la sessione scade durante il lancio ("Not launched: the session expired…"), l'utente rilancia in un batch B e l'app si installa. La riga del batch A, che non ha mai avuto una POST, diventa `complete` e il batch A dichiara un successo che non è suo. Lo stesso succede con *Cancel queued* seguito da un rilancio.
- **Fix:** per le righe senza pid, richiedere un tracker root `app=<id>` creato dopo `u_started_at` (stessa ricerca di `findLaunch`), oppure saltare le righe la cui app ha una riga `complete` più recente in un altro batch.

**S6 ~ — `_inFlightApps`: ramo OR senza filtro di stato** (L228-247; stesso problema a L81 e L1778-1783)
```js
var q = 'sys_idIN' + rootIds + '^NQparentISEMPTY^type=' + this.QH_SUBJECT + '^stateIN' + pending + ',' + running;
```
- **Problema:** `^NQ` significa `A OR (B AND C AND D)`, quindi il primo ramo non ha filtro su `state`. Se un `sys_progress_worker` resta `running` mentre il tracker root è Failed (per esempio dopo `releaseStuckOperation`, scenario §4.6/F24), l'app resta "in flight" e non si può più selezionare nel Wizard. Stesso problema altrove: il KPI `installsRunning` resta a 1 e `queueActive` resta true, quindi le righe senza worker non vanno mai in timeout.
- **Fix:** ripetere `^stateIN…` anche nel primo ramo. Per i controlli sui worker, combinarli con lo stato del tracker, come fa già `_opState`.
- **Da verificare** sull'istanza che un worker sopravviva davvero al rilascio.

**S7 ~ — `_releaseStuck` mette Failed prima la root: se si interrompe, il rilascio resta a metà** (L2703-2725; con L2355 e L2584)
- **Problema:** il primo elemento di `toFail` è la root. Se dopo la root un figlio cambia stato (Cancelled/Successful) o un `update()` fallisce, il ciclo si interrompe. La root è già Failed ma i padlock restano, quindi la coda resta bloccata. `_releasePlan` rifiuta il nuovo tentativo ("The operation is not running"), e il controllo "updated 0 min ago" lo bloccherebbe comunque per 6 h.
- **Fix:** mettere Failed prima le foglie e la root per ultima, e trattare Cancelled/Successful raggiunti durante il ciclo come "non più running" invece che come interruzione.

**S8 ~ — Una riga con operazione Pending non si chiude mai** (L1844-1847, L1863-1865; `cancelRemaining` L1247-1255; `createBatch` L1022-1027)
- **Problema:** F24 considera solo `running`. Un tracker root che resta Pending (per esempio un messaggio NowMQ scaduto per `queue_expiration`, circa 3 giorni, o padlock puliti a mano) lascia la riga `queued` per sempre. Il batch resta `running`, *Cancel queued* non la toglie e `createBatch` rifiuta l'app per sempre.
- **Fix:** chiudere con la regola della versione un'operazione Pending vecchia e senza messaggio NowMQ non consegnato, o almeno permettere a `cancelRemaining` di annullare un Pending più vecchio di una soglia lunga.

**S9 ~ — L'owner card mostra `releasable:true` per un rilascio che verrà sempre rifiutato** (L2448-2450, L2482-2486, L2510-2524 contro L2568-2570)
- **Problema:** con 100 o più padlock la card offre "Release", ma `_releasePlan` risponde "Too many locks to verify". Inoltre `newestLock` e `lockCount` sono calcolati solo sui primi 100 lock letti.
- **Fix:** in `_qhLockOwner`, `releasable=false` con motivo quando `locks.length >= QH_LOCK_CAP`, oppure un `GlideAggregate` per owner. Mettere i controlli di rilasciabilità in un helper condiviso tra card e azione: oggi sono duplicati in `_qhLockOwner` e `_releasePlan`.

**S10 ~ — Le righe `sys_store_app` inattive contano come installate nell'analisi d'impatto** (L398-407, L332-334, L524-528)
- **Problema:** F30 tiene nell'indice anche le righe inattive, e i rami suite e dipendenze usano `index.hasOwnProperty` come test di "installata". Un'app disinstallata compare come impatto "X → Y" e gonfia "N more".
- **Fix:** aggiungere `|| !index[s].active` alle condizioni di esclusione.

**S11 ~ — Insert del job con sys_id diverso lascia un job orfano attivo** (L779-784)
- **Problema:** se `setNewGuidValue` viene ignorato, `insert()` restituisce un id X. Il codice cancella `jobId`, che non esiste, e lascia X attivo. X esegue la sync, sovrascrive `error` con `done` (stesso `startedAt`) e non riesce a cancellarsi da solo.
- **Fix:** `var ins = '' + job.insert();` e cancellare `ins` se non è vuoto ed è diverso da `jobId`.

**S12 ~ — Un `apps_sync_progress` bloccato sopra 0 blocca le sync per sempre** (L728, L881-884, L962)
- **Problema:** il nostro lock ha un TTL di 30 minuti, il percorso "external" no. Se una sync della piattaforma muore a metà fase e la proprietà resta, per esempio, a 20, `syncStore` risponde sempre `alreadyRunning` e `getSyncProgress` sempre `running`.
- **Fix:** far restituire a `_platformProp` anche `sys_updated_on` e considerare superato un `progress > 0` non aggiornato da più di `SYNC_LOCK_TTL_MS`.

**S13 ~ — Il lock di sync non è atomico** (L727-746)
- **Problema:** il lock è fatto di lettura, controllo e scrittura separati. Due richieste sovrapposte possono creare due job, e `startedAt` ha risoluzione al secondo.
- **Fix:** non ce n'è uno economico. Almeno rileggere lo stato dopo la scrittura confrontando `by`/`startedAt`, oppure aggiungere un GUID allo stato.

**S14 ~ — `createBatch` controlla solo le righe di log, non le installazioni della piattaforma** (L1020-1028, L1047)
- **Problema:** un client vecchio o una seconda scheda possono accodare un'app che Application Manager o CICD stanno già installando.
- **Fix:** usare `_inFlightApps()` per riempire `busy`.

**S16 ~ — L'ordinamento F26 combinato con O1 lascia indietro le righe appena cambiate** (L1546-1547, L1771, L1868)
- **Problema:** le righe che non cambiano non vengono riscritte (O1), quindi tengono il `sys_updated_on` più vecchio e occupano sempre i primi 2000 posti. Con più di 2000 righe attive, le più nuove non vengono mai riconciliate.
- **Fix:** paginare con un cursore persistito, o almeno alzare il limite e loggare un avviso quando `rows.length === limit`.

**S17 ~ — `findLaunch` ignora l'esito del CAS e può agganciare l'installazione di un altro** (L1642, L1654-1658)
- **Problema:** restituisce `found:true` anche quando il CAS fallisce. Senza claim, ripiega sull'ora di creazione del batch e può agganciare un'installazione fatta da Application Manager da un altro admin.
- **Fix:** restituire `found:false` (o `attached:false`) se il CAS fallisce, e richiedere un'ora di claim.

**S18 ~ — Operazione solo-tracker con stato sconosciuto resta `queued` per sempre** (L1972, L1983, L1992-1995, L1864)
- **Fix:** trattare uno stato sconosciuto come "nessuna operazione", cioè regola della versione e poi timeout di 60 minuti.

**S19 ~ — Metodi privati `_*` senza guard** (sicurezza, da verificare)
- **Problema:** `_reconcile`, `_cleanupSyncJobs`, `_writeSyncState`, `_casRow` e altri non chiamano `_guard()`. Si affidano al fatto che GlideAjax non esegua i nomi con prefisso `_`.
- **Verifica:** chiamare `_cleanupSyncJobs` via GlideAjax con un utente non admin. Se viene eseguito, aggiungere i guard o rinominare.

**S20 ~ — `cancelRemaining` conta `alreadyStarted` anche quando il CAS fallisce** (L1249-1251)
- **Fix:** se `_casRow` restituisce false, contare la riga in `changed`.

**S21 ~ — `getBatchStatus` su un batch inesistente o vuoto restituisce `status:'running'` con 0 righe** (L1381-1386)
- **Fix:** restituire `'unknown'` o un errore.

### Performance

**P1 — Home: `sys_store_app` letta tre volte per `getHomeData`** (L152 COUNT, L164 lista, L389 indice fino a 20000 righe)
- **Fix:** ricavare `appsUpToDate` e la lista dall'indice già caricato da `_updateImpact`.

**P2 — `_suiteImpact` fa una query per suite (N+1)** (L321-326)
- **Fix:** una sola query con `suite_config IN <ids>` e raggruppamento in memoria.

**P3 — `getSyncProgress` legge `sys_properties` tre volte** (L931, L962 tramite `_syncRunning`, L973); viene chiamata ogni 3 secondi
- **Fix:** riusare `pct`.

**P4 — `_updateImpact`: limiti silenziosi a 20000 righe e righe inutili** (L389-391, L448-451, L472-477)
- **Problema:** carica tutte le versioni storiche di ogni scope; con circa 400 root può arrivare al limite e troncare senza segnalarlo. `discovered` mette in coda anche scope `com.*` e scope fuori dall'indice.
- **Fix:** filtrare `discovered` con `index.hasOwnProperty(dk) && !/^com\./.test(dk)`, aggiungere un flag `truncated`, e opzionalmente limitare il livello 1 a `version IN` dei `latest` delle root.

**P5 — `monitorBatches` (ogni minuto) fa lavoro fisso anche senza righe attive** (L1778-1783, L1871-1872, L1891)
- **Problema:** il `GlideAggregate` sui worker gira anche con `rows.length === 0`, e `_reverifyPass` fa 3 query più una lettura di `sys_store_app` ogni minuto. Il passaggio "cancelled with pid" non ha limite di età e rilegge per sempre le stesse 200 righe.
- **Fix:** saltare quando non ci sono righe e limitare il passaggio con pid, per esempio a 7 giorni.

**P6 — Il percorso ad albero di F24 è N+1 ogni minuto** (L1847-1851)
- **Problema:** `_opTree` costa fino a 9 query per riga.
- **Fix:** cache dell'esito per pid (per esempio 1 h) o raggruppamento come `_dependencyTreeForBatch`.

**P7 — `_dependencyTreeForBatch` costruisce un `IN` non spezzato fino a 5000 id** (L1443-1444)
- **Fix:** blocchi da 400, come `_loadOps`.

**P8 — `failRows` fa 3 chiamate al DB per riga, fino a 1000 righe** (L1722-1726)
- **Fix:** un solo `updateMultiple` con `sys_idIN… ^u_status=queued ^u_progress_idISEMPTY ^(u_error_messageISEMPTY ^OR u_error_messageSTARTSWITH <CLAIM_PREFIX>)`, più un conteggio.

### Pulizia

**C1 ✔ — Commenti fuorvianti sulla property di stato** (L620-633, descrizione a L653)
- **Problema:** dicono ancora che `is_private` evita la cattura nell'update set. È stato smentito: serve `setWorkflow(false)` (§15.21). Un manutentore potrebbe togliere `setWorkflow(false)`.
- **Fix:** riscrivere i commenti e correggere il testo di `description`.

**C2 — Letterali duplicati**
- `'CICDAppRepoService$CICDInstallWorker'` (L81, L229, L1779): farne una costante;
- `getActiveBatch` (L1106) usa `'queued,installing,in_progress'` invece di `this.ACTIVE_STATUSES`;
- il nome di tabella letterale è usato al posto di `LOG_TABLE` alle righe L217, L1022, L1049, L1092, L1104, L1121, L1147, L1306, L1322.

**C3 — Codice morto**
- `_findWorker` (L2024-2028) non ha chiamanti;
- `_trackerFailure` (L2037-2045) è praticamente irraggiungibile;
- `_verify(...).exact` non viene mai letto;
- controlli `if (detail)` ridondanti in `_qhMessages` (L2403, L2412, L2417);
- `!planned.hasOwnProperty(...)` a L2705 è sempre false;
- `var self = this;` inutilizzato in `_updateImpact` (L440).

**C4 — `_dependencyTreeForBatch` codifica `stMap` a mano** (L1437) invece di usare `_trackerStates()`, che era la correzione di coerenza F29.

**C5 — Header e convenzioni**
- l'header (L27-28) elenca ancora `pluginCount` e non elenca `lastStoreSync`;
- `_updatableApps` (L164-169) non usa `setLimit`.

---

## 3. UI Page — `src/ui_page/pgi_plugin_updater.xhtml`

### Bug

**U1 ✔ — Il timeout di 45 s di `ajax()` taglia anche le scritture lunghe** (L598, L607, L1516-1530)
- **Problema:** vale anche per `createBatch` (fino a 1000 insert), `releaseStuckOperation`, `cancelRemaining` e `failRows`, e una risposta tardiva viene scartata. Il client mostra "Error creating batch: timeout" mentre il server completa: restano righe `queued` mai lanciate e un rilancio risponde "already queued". Con `releaseStuckOperation` il client dice "Release failed" mentre il rilascio è avvenuto.
- **Fix:** timeout per singola chiamata (per esempio 180 s per le scritture). Dopo un timeout di `createBatch`, chiamare `getMyLatestBatch` e recuperare il batch oppure chiamare `failRows` sulle sue righe.

**U2 ✔ — Un errore della Home svuota la lista del wizard** (L635)
```js
if(e || !d){ S.info={}; S.appData=normalizeApps(null); ... }
```
- **Problema:** un Refresh, o il `refresh()` automatico dopo una sync, durante lo Step 2. Se fallisce, `S.appData.apps=[]` ma la tabella mostra ancora le vecchie righe, e **Install** non fa nulla senza dirlo (`confirmInstalls` L1424, `startInstalls` L1509).
- **Fix:** in caso di errore tenere il precedente `S.appData`, e far usare a `startInstalls` lo snapshot `selApps` del dialog.

**U3 ✔ — "Start Wizard" resta disabilitato dopo un lancio finito con errori** (L1490, L1555)
- **Problema:** `setLaunching(false)` non lo riabilita mai.
- **Fix:** `hs.disabled = !(S.appData.apps||[]).length` in `setLaunching(false)`, oppure `refresh()` in `finishLaunch`.

**U4 ✔ — Il filtro del Monitor passa al batch successivo** (L1784-1786)
- **Problema:** `selectMonBatch` non azzera `S.monFilter` né `S.page.mon`, quindi il nuovo batch si apre filtrato su "failed" e sembra vuoto.
- **Fix:** nel ramo `batch!==S.currentBatch`, aggiungere `S.monFilter=''; resetPage('mon');`.

**U5 ✔ — La versione nel client è ancora `version:'1.7.1'`** (L476)
Alimenta i footer di Home e Guide. Portarla a `1.7.2`.

**U6 ✔ — I dialog distruttivi mettono il focus sul pulsante distruttivo** (L587)
- **Problema:** in *Cancel queued*, un Invio accidentale annulla le installazioni.
- **Fix:** `danger ? no.focus() : yes.focus()`.

**U7 ~ — Il watchdog del lancio può contare due volte la stessa app** (L1569-1574, L1702-1711)
- **Problema:** `failTrigger` e `sessionExpired` non controllano `ctl.aborted`, e il guard viene azzerato solo in `fin`. Il contatore può arrivare a "6 / 5". Se il watchdog scatta durante `attachWorker`, un lancio riuscito viene contato come fallito.
- **Fix:** un flag `settled` impostato prima di ogni chiamata terminale.

**U8 ~ — Il retry transitorio perde l'offering id** (L1655, L1678)
- **Problema:** dopo il retry con offering, un 409/mutex rifà la POST senza offering, quindi ogni tentativo costa due POST.
- **Fix:** passare `withOffering` e `offeringId` a `retryOrFail`.

**U9 ~ — Cambiando batch, la tabella del batch precedente resta a schermo e i controlli non rispondono** (L1785, L1837-1844)
- **Problema:** `S.monData=null`, ma `#mon-body` non viene ripulito e `root.onclick` esce subito. *Cancel queued* resta visibile.
- **Fix:** mostrare un placeholder di caricamento e nascondere `#mon-cancel` al cambio di batch.

**U10 ~ — Se l'ultimo poll completo fallisce, le dipendenze restano in uno stato non finale** (L1828-1829, L1842-1843)
- **Fix:** azzerare `monNeedFull` solo in caso di successo, o programmare un nuovo tentativo.

**U11 ~ — La nav sticky non resta ferma** (L28 `#app{…overflow:hidden}`, L34 `.nav{position:sticky}`)
- **Fix:** usare `overflow:clip` o togliere la regola. Verificare a vista.

**U12 ~ — Home e Wizard ignorano le risposte `{error:…}`** (L635-640, L883)
- **Problema:** un utente non admin vede zeri e il messaggio "All store applications are up to date", senza nessun avviso.
- **Fix:** trattare `d.error` come `e`, come fa già `pollMonitor`.

**U13 ~ — Le risposte di errore di `claimRow` e `findLaunch` vengono classificate male** (L1578, L1667)
- **Problema:** `{ok:false,error:'log row not found'}` viene mostrato come "changed … by Cancel queued". Per `findLaunch`, un `{error:'forbidden'}` senza campo `ok` porta a ripetere la POST alla cieca, proprio quello che F07 deve evitare.
- **Fix:** trattare `error` o un `ok` mancante come stato sconosciuto o fallito.

**U14 ~ — Il dialog di conferma può aprirsi dopo che l'utente ha lasciato lo Step 2** (L1427-1459)
- **Problema:** il callback di `getUpdateImpact`, che può arrivare fino a 45 s dopo, controlla solo `S.launching`, e può sostituire un dialog Release o Cancel già aperto.
- **Fix:** `if(activeView()!=='wizard2' || $('modal-back')) return;`.

**U15 ~ — Sync: il messaggio "waiting for the scheduler" non può mai comparire, e "Finished" resta in Home** (L793-819)
- **Problema:** `p.running` è true fin dal primo poll, perché il server scrive `running` prima che il job esista, e il controllo `p.external` è irraggiungibile. Dopo `done()`, `S.syncView` mantiene la barra al 100 %.
- **Fix:** far restituire al server `jobStarted` (oppure usare `pct===0 && !sawProgress`) e azzerare `S.syncView` dopo il refresh.

**U16 ~ — Il sort condiviso del wizard applica un sort per "status" invisibile allo Step 1** (L896-923, L1160)
- **Fix:** in `renderWizard1`, ignorare `k==='status'`.

**U17 ~ — Un'eccezione di queue-health mostra come motivo la parola "error"** (server L2192 `{status:'unavailable', reason:'error', error:''+e}`; client L1935)
- **Fix:** `if(q.reason==='error' && q.error) meta.push(esc(q.error))`.

**U18 ~ — Il dialog di conferma mette le liste dentro un `<p>`** (L553, L1454)
- **Problema:** il parser chiude il `<p>` in anticipo e lascia un `<p>` vuoto.
- **Fix:** passare `selectedHtml + unionHtml` tramite `extraHtml`, come previsto da §14.5.

**U19 ~ — `window.onbeforeunload` viene sovrascritto e poi annullato** (L1487)
- **Fix:** `addEventListener` / `removeEventListener('beforeunload', fn)`.

### Accessibilità

**A1 — Lancio e sync non vengono mai annunciati** (L591)
- **Problema:** `announce()` scrive in `#mon-live`, che si trova dentro la vista Monitor nascosta.
- **Fix:** una regione `role="status"` a livello di pagina.

**A2 — Altri punti**
- le tab di navigazione non hanno `aria-current="page"` (L618-626);
- le progress bar non hanno `role="progressbar"`/`aria-valuenow` (L1728, L2159, L846);
- `aria-checked` su una checkbox nativa (L1314) va tolto;
- l'`<svg>` del Refresh (L316) non ha `aria-hidden="true"`.

### Pulizia
- **C6 — CSS inutilizzato:** `.cap-note-inline` (L258), `.pill-success` (L93), `.pill-in_progress` (L95).
- **C7 — Controllo morto:** `!S.loadedHome` (L2312) è sempre false.
- **C8 — Dichiarazione di funzione in un blocco:** `function wv(n)` dentro un `if/else` in strict mode (L1899); spostarla fuori dal blocco.

**Verificato e a posto:**
- **XSS:** tutte le stringhe del server o dello Store passano da `esc()`; `loadBatchList` usa `textContent`.
- **CSS:** nessun selettore fuori da `#app` (salvo `html,body`, documentato) e nessuna classe `.modal`.
- **Contratto client↔server:** allineato, salvo U12, U13 e U17.
- **Logica di supporto:** sequenze di polling (`monSeq`, `qhSeq`), paginazione e chiave O4 corrette.

---

## 4. Fix script — `src/fix_scripts/`

### `repair_install_log_140.js`

**F4 ✔ — Esamina le 5000 righe più recenti, ma quelle da riparare sono le più vecchie** (L46, L91-92: `orderByDesc('sys_created_on')` + `setLimit(5000)`)
- **Fix:** ordinare in ordine crescente o limitare per data, e avvisare quando `examined === LIMIT`.

**F5 ~ — Nessun limite di data**
- **Problema:** rieseguito su dati 1.7.x, può marcare `failed` righe corrette, per esempio dopo il rollback di un'app.
- **Fix:** aggiungere `sys_created_on < CUTOFF`.

**F6 ✔ — Nome di chiave sbagliato** (L76-81 contro L125)
- **Problema:** `workerOutcome` restituisce `msg`, ma il motivo legge `w.message`, quindi il messaggio del worker non viene mai aggiunto.
- **Fix:** usare `w.msg`.

**F7 ~ — `gr.update()` non viene controllato** (L141-146)
- **Problema:** il riepilogo conta come riparate anche righe il cui aggiornamento è stato rifiutato.
- **Fix:** contare gli aggiornamenti riusciti e quelli falliti.

### `reset_npu_instance.js`

**F1 ~ — La storia dei job one-shot non viene mai raccolta** (L132-138, L235, L242-257)
- **Problema:** i nomi `sysauto_script_<id>` non stanno negli update set NPU, e il loro `target_name` è il nome del job. Restano le righe `sys_metadata_delete` (una per sync) e, per le versioni ≤ 1.7.1 usate con un'app scoped selezionata, le voci `sys_update_xml` negli update set di quell'app. `verify` non le vede.
- **Fix:** aggiungere a `historyNames` i `sysauto_script_<sys_id>` dei job JOB_PREFIX e i nomi da `sys_update_xml` con `target_nameSTARTSWITH` JOB_PREFIX.

**F2 ~ — La storia delle property si perde alla riesecuzione documentata** (L133-137 contro L176, L220-227)
- **Problema:** se il primo `execute` si ferma (per esempio senza `security_admin`), le property sono già state cancellate. Alla riesecuzione `propNames=[]`, quindi le loro voci `sys_update_xml` e `sys_metadata_delete` restano.
- **Fix:** ricavare i nomi anche da `sys_update_xml` con `target_nameIN` RUNTIME_PROPS, oppure cancellare le property dopo il controllo FAILED.

**F3 ~ — `verify` può dare tutto a zero anche se resta storia dell'app** (L143-172)
- **Problema:** controlla solo `LIKE u_plugin_updater_install_log` e i sys_id di UI Page e Script Include. Non controlla, tra gli altri:
  - `sys_db_object_f6f7a598…`;
  - `sysauto_script_4b2edfa0…` (il job Monitor);
  - `sys_app_application_4deba150…`, `sys_app_module_5bebe5d4…`;
  - le ACL e gli ACL role.
- **Fix:** includere i 59 `sys_update_name` spediti (da `NowPluginUpdater171.xml`) e contarli in `sys_update_xml`, `sys_update_version` e `sys_metadata_delete`.

**F8 ✔ — Risponde "already reset" senza controllare** (L117-121)
- **Problema:** se non trova update set NPU esce con "NOTHING TO DO … looks already reset", senza guardare tabella, job, trigger e property. Se gli update set sono stati cancellati ma l'app è installata, non cancella nulla e dichiara l'istanza pulita.
- **Fix:** controllare tabella, job, trigger e RUNTIME_PROPS prima di uscire.

**F9 ~ — Nessuna allowlist delle tabelle**
- **Problema:** viene cancellato qualunque record catturato in un update set "Now Plugin Updater*".
- **Fix:** cancellare solo le tabelle in `ORDER` più dictionary, documentation e choice, e segnalare il resto come "unexpected, not deleted".

**F10 ~ — `purge` non controlla le dimensioni** (L80-96)
- **Problema:** un campo non valido o un `'null'` in `historyNames` potrebbe svuotare un'intera tabella di storia.
- **Fix:** controllare `isValidField` e mettere un tetto per chiamata (per esempio 5000) salvo override esplicito.

**F11 ~ — Record dell'app mai rimossi**
- la property `x_npu.stuck_op_hours`;
- gli allegati `npu_release_backup_*.json` su `sys_execution_tracker`.

**F12 ✔ — Header obsoleto** (L20-21)
Cita ancora `x_npu.sync_state` / `__npu_sync_job_id`, non cita `x_npu.sync_runtime_state` né il caso dei record creati nello scope di un'app scoped. Il codice usa i nomi corretti; le property vecchie in RUNTIME_PROPS restano di proposito, per gli upgrade dalla 1.7.0.

### `release_orphan_install_lock.js`
- **F13 — Variabile e output:**
  - `var lc` viene ridichiarata (L191 contro L220): usare `lc2`, come lo Script Include;
  - il backup è stampato con un unico `gs.info` e può essere troncato: dire che l'allegato è la copia autorevole;
  - la riga di audit non include app e versione.
- **Il resto è a posto:** il dry run non scrive, e i controlli coincidono con `_releasePlan`/`_releaseStuck`.

---

## 5. Controlli già fatti (non ripeterli)
- **Parole riservate ES3** come chiavi o proprietà: 0 nello Script Include e nei 3 fix script (acorn del Now SDK).
- **Injection nelle query codificate:** nessuna. Tutti i sys_id del client passano da `_sysId`, e le chiavi di batch usano `addQuery` a due argomenti.
- **Date e fusi orari:** usati in modo coerente (valori interni UTC; `checkedAt` è un valore di visualizzazione per scelta, N3).
- **Array testati per verità:** nessuno con effetto sul comportamento.
- **Altri inserimenti di metadati esposti al problema dello scope:** nessuno, oltre ai due corretti. Gli altri inserimenti vanno nella tabella dati `u_plugin_updater_install_log` o modificano `sys_execution_tracker`, `sys_padlock` e `sys_attachment`.
