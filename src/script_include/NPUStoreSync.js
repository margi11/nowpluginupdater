/*
 * Now Plugin Updater 2.0 — NPUStoreSync: Store sync (Run Once job + private state property)
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUStoreSync = Class.create();
NPUStoreSync.prototype = Object.extendsObject(NPUBase, {

    // =======================================================================
    // STORE SYNC (v1.6.3 — stato esplicito)
    //
    // Fino alla v1.6.2 la sync non aveva stato proprio: tutto era inferito da due
    // property di piattaforma (apps_sync_progress, apps_last_sync_time) piu'
    // euristiche lato client. Da qui i quattro problemi corretti in questa
    // versione:
    //
    //   S1  pct===0 e' ambiguo (idle oppure finita) e il client lo disambiguava
    //       confrontando STRINGHE di data (lastSync >= startedAt): con fusi o
    //       formati diversi il confronto era arbitrario.
    //   S2  se checkAvailableUpdates lanciava, l'eccezione veniva loggata e mai
    //       comunicata: il client pollava fino al timeout e poi mostrava "la sync
    //       continua sul server" — messaggio falso, la sync era morta.
    //   S3  il timeout client (5 min) era piu' corto della sync reale: ~112s
    //       misurati su 1.200 app, ma l'istanza ne ha 1.363 e cresce.
    //   S4  _syncRunning() legge apps_sync_progress, che resta 0 nella finestra
    //       fra creazione del job e sua prima fase: un secondo click in quella
    //       finestra avviava una SECONDA sync concorrente.
    //
    // La soluzione e' un unico stato serializzato in una property applicativa,
    // scritto da noi e quindi non ambiguo (v1.7.1: x_npu.sync_runtime_state,
    // privata — vedi SYNC_STATE_PROP):
    //
    //   x_npu.sync_runtime_state = {"state":"running|done|error","startedAt":"...",
    //                       "finishedAt":"...","message":"...","by":"..."}
    //
    // state='running' e' il LOCK (S4): vale come tale finche' non scade
    // SYNC_LOCK_TTL_MS, cosi' un job morto senza scrivere l'esito non blocca la
    // sync per sempre. Il job scrive 'done' o 'error' al termine (S2), quindi il
    // client non deve piu' indovinare (S1) e puo' riagganciarsi a una sync in
    // corso invece di seguirla a vista (S3).
    // =======================================================================

    SYNC_JOB_NAME:     'Plugin Updater - Store Sync (once)',

    // v1.7.1 (F33, decisione D7 — spec §18.7). Fino alla v1.7.0 lo stato stava in
    // x_npu.sync_state, scritta con gs.setProperty, e il job leggeva il proprio
    // sys_id da __npu_sync_job_id: entrambe le property finivano nell'update set
    // corrente dell'admin (misurato su Brazil Patch 2, 2026-11-12), quindi un admin
    // al lavoro nel proprio update set le avrebbe spedite con le sue modifiche.
    // Ora lo stato sta in una property NUOVA, scritta e letta con GlideRecord.
    // v1.7.2 (C1) — ATTENZIONE: e' setWorkflow(false) in _writeSyncState che
    // evita la cattura nell'update set, NON is_private. Misurato su Brazil Patch 2
    // (2026-11-12, spec §15.21): con il solo is_private=true insert e update
    // finivano comunque nell'update set corrente dell'admin. Non togliere
    // setWorkflow(false). is_private=true resta per il suo significato
    // documentato (la property non viene importata da un update set).
    // ignore_cache=true: la scrittura non svuota la cache delle property del
    // cluster (lo stato si legge sempre con GlideRecord). La vecchia
    // x_npu.sync_state non viene piu' scritta ne' letta, e __npu_sync_job_id non
    // serve piu' (F34: l'id del job e' nel suo script).
    SYNC_STATE_PROP:   'x_npu.sync_runtime_state',

    SYNC_LOCK_TTL_MS:  1800000,   // 30 min: oltre, un 'running' e' considerato morto

    _readSyncState: function() {
        var p = new GlideRecord('sys_properties');
        if (!p.get('name', this.SYNC_STATE_PROP)) { return null; }
        var raw = '' + (p.getValue('value') || '');
        if (!raw) { return null; }
        try { return JSON.parse(raw); } catch (e) { return null; }
    },

    _writeSyncState: function(st) {
        try {
            var p = new GlideRecord('sys_properties');
            var exists = p.get('name', this.SYNC_STATE_PROP);
            if (!exists) {
                p.initialize();
                p.setValue('name', this.SYNC_STATE_PROP);
                p.setValue('type', 'string');
            }
            // v1.7.2 (C1) — testo corretto anche sui record esistenti: non e'
            // is_private a evitare la cattura, e' la scrittura senza workflow.
            p.setValue('description', 'Now Plugin Updater - Store sync state (runtime data, written without workflow so it is not captured in update sets)');
            // v1.7.2 — scope esplicito: un insert con GlideRecord prende lo scope
            // dell'applicazione corrente dell'admin (application picker), non quello
            // dello script. Osservato su buildagentitalia (Brazil Patch 2, 2026-11-20)
            // con "Marketing Tender Portal" selezionata. Riportato a Global anche su
            // un record esistente creato nello scope sbagliato.
            p.setValue('sys_scope', 'global');
            p.setValue('sys_package', 'global');
            p.setValue('is_private', true);
            p.setValue('ignore_cache', true);
            p.setValue('value', JSON.stringify(st));
            // is_private da solo NON basta: misurato su Brazil Patch 2 (2026-11-12),
            // insert e update della property finiscono comunque nell'update set
            // corrente dell'admin. Con setWorkflow(false) nessuna delle due scritture
            // viene catturata (0 sys_update_xml, 0 sys_update_version). I business
            // rule di sys_properties (flush della cache) non servono: lo stato si
            // legge sempre con GlideRecord.
            p.setWorkflow(false);
            return !!(exists ? p.update() : p.insert());
        } catch (e) {
            gs.error('[PluginUpdater] impossibile scrivere ' + this.SYNC_STATE_PROP + ': ' + e);
            return false;
        }
    },

    // Lock attivo? Solo uno stato 'running' NON scaduto conta (S4).
    _syncLocked: function() {
        var st = this._readSyncState();
        if (!st || st.state !== 'running' || !st.startedAt) { return false; }
        var started = new GlideDateTime(st.startedAt).getNumericValue();
        var age = new GlideDateTime().getNumericValue() - started;
        if (age > this.SYNC_LOCK_TTL_MS) {
            gs.warn('[PluginUpdater] lock di sync scaduto (' + Math.round(age / 60000) +
                    ' min): lo considero morto e ne consento una nuova');
            return false;
        }
        return true;
    },

    // -----------------------------------------------------------------------
    // start (Ajax syncStore) — avvia la sincronizzazione con lo Store.
    //
    // NON usa gs.eventQueue('sn_appclient.check.for.update'): misurato su questa
    // istanza, quell'evento veniva processato con 9-13 ore di ritardo perche'
    // finisce in una coda condivisa con centinaia di eventi pendenti. Usa invece
    // uno Scheduled Job "Run Once", che lo scheduler prende in carico entro pochi
    // secondi. Non lo eseguiamo in linea perche' supererebbe il timeout della
    // transazione GlideAjax.
    // -----------------------------------------------------------------------
    start: function() {

        var startedAt = new GlideDateTime();
        var prevSync  = this._platformProp('sn_appclient.apps_last_sync_time', '');

        // S4 — lock esplicito: copre anche la finestra in cui il job e' creato
        // ma apps_sync_progress e' ancora 0.
        var locked = this._syncLocked();
        if (locked || this._syncRunning()) {
            var cur = this._readSyncState() || {};
            // v1.7.1 (F13) — sync avviata fuori da questa app (Application Manager):
            // il nostro lock non e' preso, quindi il suo startedAt e' quello di una
            // sync precedente. external:true dice al client di seguire la
            // percentuale della piattaforma invece del nostro esito.
            return this._ok({
                queued: false, alreadyRunning: true, external: !locked,
                startedAt: locked ? (cur.startedAt || ('' + startedAt)) : ('' + startedAt),
                lastSync: prevSync
            });
        }

        // Prendo il lock PRIMA di creare il job: se due click arrivano insieme,
        // il secondo trova state='running'.
        // v1.7.2 (S2) — senza lock niente job: fino alla 1.7.1 il job partiva lo
        // stesso, si potevano avviare sync concorrenti e il job non registrava
        // l'esito (il client mostrava "Still running after 5 minutes").
        var lockOk = this._writeSyncState({
            state: 'running', startedAt: '' + startedAt,
            finishedAt: '', message: '', by: gs.getUserName()
        });
        if (!lockOk) {
            return this._err('error', 'Could not record the sync state. Check the permissions on the System Properties table.',
                             { queued: false, startedAt: '' + startedAt, lastSync: prevSync });
        }

        this._cleanupSyncJobs();

        // v1.7.1 (F34) — il job conosce il PROPRIO sys_id: e' generato prima
        // dell'insert (gs.generateGUID + setNewGuidValue) e incorporato nello
        // script. Fino alla v1.7.0 tutti i job condividevano __npu_sync_job_id: un
        // job tardivo poteva cancellare il record del job nuovo. Il job scrive
        // l'esito solo se lo stato e' ancora quello della SUA sync (stesso
        // startedAt): un job scaduto non sovrascrive la sync successiva.
        // Il job va inserito GIA' attivo: misurato su Brazil Patch 2, un job
        // run_type=once inserito inattivo e attivato con un update non riceve
        // nessun sys_trigger (run_start e' gia' passato) e non parte mai.
        var jobId = this._sysId(gs.generateGUID());
        var job = new GlideRecord('sysauto_script');
        job.initialize();
        if (jobId) { job.setNewGuidValue(jobId); }
        job.setValue('name', this.SYNC_JOB_NAME);
        job.setValue('script', this._syncJobScript('' + startedAt, jobId));
        job.setValue('active', true);
        job.setValue('run_type', 'once');
        job.setValue('run_start', startedAt);
        job.setValue('run_as', gs.getUserID());
        job.setValue('conditional', false);
        // v1.7.2 — il job deve girare in Global. Senza scope esplicito l'insert
        // prende lo scope dell'applicazione corrente dell'admin: su buildagentitalia
        // (2026-11-20, v1.7.0) il job e' nato in "Marketing Tender Portal", ha
        // loggato con source x_snc_mar_ten_por e non ha scritto l'esito. In uno
        // scope applicativo la scrittura di sys_properties puo' essere negata: il
        // lock resterebbe 'running' fino al TTL (30 min).
        job.setValue('sys_scope', 'global');
        job.setValue('sys_package', 'global');
        var scopeError = '';
        var ins = jobId ? this._sysId(job.insert()) : '';
        if (!jobId || ins !== jobId) {
            // 2.0 (S11) — se la piattaforma ignora setNewGuidValue, l'insert crea un
            // job con un altro sys_id: era quello a restare attivo (si cancellava
            // jobId, che non esiste), eseguiva la sync e non si autocancellava.
            var strayIds = [jobId, ins];
            for (var si = 0; si < strayIds.length; si++) {
                if (!strayIds[si]) { continue; }
                var stray = new GlideRecord('sysauto_script');
                if (stray.get(strayIds[si])) { stray.deleteRecord(); }
            }
            if (ins) { gs.error('[PluginUpdater] syncStore: job inserted as ' + ins + ' instead of ' + jobId + ': removed'); }
            jobId = '';
        } else {
            // Verifica sul record: se la piattaforma ha ignorato lo scope esplicito,
            // il job viene tolto subito, prima che lo scheduler lo prenda in carico.
            var chk = new GlideRecord('sysauto_script');
            if (chk.get(jobId) && chk.getValue('sys_scope') !== 'global') {
                gs.error('[PluginUpdater] syncStore: job one-shot creato nello scope ' +
                         chk.getValue('sys_scope') + ' invece di global: rimosso');
                chk.deleteRecord();
                jobId = '';
                scopeError = 'Could not start the sync job in the Global scope (current application: ' +
                             this._currentAppName() + '). Switch the application picker to Global and try again.';
            }
        }

        if (!jobId) {
            gs.error('[PluginUpdater] syncStore: impossibile creare il job one-shot di sync');
            // Rilascio il lock: nessuna sync e' partita.
            this._writeSyncState({
                state: 'error', startedAt: '' + startedAt,
                finishedAt: '' + new GlideDateTime(),
                message: scopeError || 'Could not create the sync job', by: gs.getUserName()
            });
            return this._err('error', scopeError || 'Could not start the sync job. Check the "Scheduled Script Execution" table permissions.',
                             { queued: false, startedAt: '' + startedAt, lastSync: prevSync });
        }

        gs.info('[PluginUpdater] syncStore: job one-shot ' + jobId + ' schedulato da ' + gs.getUserName());
        return this._ok({
            queued:    true,
            jobId:     jobId,
            startedAt: '' + startedAt,
            lastSync:  prevSync
        });
    },

    // Script del job one-shot (v1.7.1). Scrive l'esito nella property privata con
    // GlideRecord (D7) solo se lo stato e' ancora quello della propria sync, e si
    // autocancella con il proprio sys_id incorporato (F34).
    _syncJobScript: function(startedAt, jobId) {
        var prop = this.SYNC_STATE_PROP;
        return ''
            + "// Now Plugin Updater - one-shot Store sync (creato da syncStore, v1.7.1)\n"
            + "(function () {\n"
            + "    var started = '" + startedAt + "', jobId = '" + jobId + "';\n"
            + "    function state(st, msg) {\n"
            + "        try {\n"
            + "            var p = new GlideRecord('sys_properties');\n"
            + "            if (!p.get('name', '" + prop + "')) { gs.warn('[PluginUpdater] sync state property missing'); return; }\n"
            + "            var cur = {};\n"
            + "            try { cur = JSON.parse('' + (p.getValue('value') || '{}')) || {}; } catch (eP) { cur = {}; }\n"
            + "            if (cur.startedAt !== started) { gs.warn('[PluginUpdater] sync job ' + jobId + ': state belongs to another sync, not overwritten'); return; }\n"
            + "            p.setValue('is_private', true);\n"
            + "            p.setValue('ignore_cache', true);\n"
            + "            p.setValue('value', JSON.stringify({\n"
            + "                state: st, startedAt: started,\n"
            + "                finishedAt: '' + new GlideDateTime(),\n"
            + "                message: msg || '', by: '' + gs.getUserName()\n"
            + "            }));\n"
            + "            p.setWorkflow(false);   // D7: non catturata nell'update set\n"
            + "            p.update();\n"
            + "        } catch (e) { gs.error('[PluginUpdater] sync state write failed: ' + e); }\n"
            + "    }\n"
            + "    try {\n"
            + "        gs.info('[PluginUpdater] Store sync starting');\n"
            + "        new sn_appclient.UpdateChecker().checkAvailableUpdates(false, false, { forceUpdate: true });\n"
            + "        gs.info('[PluginUpdater] Store sync finished');\n"
            + "        state('done', '');\n"
            + "    } catch (e) {\n"
            + "        gs.error('[PluginUpdater] Store sync failed: ' + e);\n"
            + "        state('error', '' + e);\n"
            + "    }\n"
            + "    // B3 — il job one-shot si rimuove da se'.\n"
            + "    try {\n"
            + "        var me = new GlideRecord('sysauto_script');\n"
            + "        if (me.get(jobId)) { me.deleteRecord(); }\n"
            + "    } catch (e2) { gs.warn('[PluginUpdater] self-cleanup del job di sync fallito: ' + e2); }\n"
            + "})();\n";
    },

    // v1.7.2 — nome dell'applicazione corrente della sessione, per il messaggio
    // d'errore di syncStore. gs.getCurrentApplicationId() restituisce il sys_id
    // del record sys_scope selezionato nell'application picker.
    _currentAppName: function() {
        try {
            var id = '' + (gs.getCurrentApplicationId() || '');
            var sc = new GlideRecord('sys_scope');
            if (id && sc.get(id)) { return '' + sc.getValue('name'); }
            return id || 'unknown';
        } catch (e) { return 'unknown'; }
    },

    // Una sync è in corso? apps_sync_progress è > 0 solo durante l'elaborazione
    // (a fine corsa la piattaforma la riporta a 0).
    // 2.0 (S12) — un valore > 0 non aggiornato da piu' di SYNC_LOCK_TTL_MS non e'
    // una sync in corso: una sync della piattaforma morta a meta' fase lasciava la
    // property, per esempio, a 20, e syncStore rispondeva alreadyRunning per sempre.
    // La piattaforma aggiorna il record a ogni fase (sys_updated_on verificato su
    // Brazil Patch 3w51, 2026-12-21: sys_mod_count 4480).
    // rec (facoltativo, P3): il record di apps_sync_progress gia' letto dal chiamante.
    _syncRunning: function(rec) {
        if (rec === undefined) { rec = this._platformPropRec('sn_appclient.apps_sync_progress'); }
        var raw = rec ? parseFloat(rec.value) : 0;
        if (isNaN(raw) || !(raw > 0)) { return false; }
        if (rec.updated) {
            var age = new GlideDateTime().getNumericValue() - new GlideDateTime(rec.updated).getNumericValue();
            if (age > this.SYNC_LOCK_TTL_MS) {
                gs.warn('[PluginUpdater] apps_sync_progress=' + raw + ' not updated for ' + Math.round(age / 60000) +
                        ' min: the platform sync is considered dead');
                return false;
            }
        }
        return true;
    },

    // v1.6.3 (B3/B4) — pulizia dei job one-shot di sync.
    //
    // B3: il job ora si CANCELLA DA SE' al termine (vedi lo script generato in
    // syncStore), quindi non serve piu' un click successivo per rimuoverlo.
    // Fino alla v1.6.2 il cleanup girava PRIMA di creare il job nuovo e filtrava
    // su sys_created_on < now-600s: il job appena creato non era mai ripulito dal
    // proprio click. Misurato sull'istanza: un job del 13 agosto ancora
    // active=true tre settimane dopo.
    //
    // B4: il filtro non e' piu' solo su sys_created_on (che cancellava anche job
    // creati >10 min prima ma non ancora eseguiti dallo scheduler, facendo
    // sparire la sync in silenzio). Ora si eliminano solo i job GIA' ESEGUITI
    // (run_start nel passato) e comunque piu' vecchi di un'ora: doppia
    // condizione, nessun job in attesa viene toccato.
    _cleanupSyncJobs: function() {
        var cutoff = new GlideDateTime();
        cutoff.addSeconds(-3600);
        var gr = new GlideRecord('sysauto_script');
        gr.addQuery('name', this.SYNC_JOB_NAME);
        gr.addQuery('sys_created_on', '<', cutoff);
        gr.addQuery('run_start', '<', new GlideDateTime()); // gia' scaduto = gia' eseguito
        gr.setLimit(50);
        gr.query();
        var n = 0;
        while (gr.next()) { gr.deleteRecord(); n++; }
        if (n) { gs.info('[PluginUpdater] cleaned up ' + n + ' stale one-shot sync job(s)'); }
        return n;
    },

    // -----------------------------------------------------------------------
    // progress (Ajax getSyncProgress) — avanzamento REALE della sincronizzazione con lo Store.
    //
    // v1.6.3 — restituisce un ESITO, non piu' un numero ambiguo (S1/S2). Il campo
    // `outcome` vale 'running' | 'done' | 'error' | 'idle' e viene letto dallo
    // stato che scriviamo noi, non inferito. Il client non deve piu' confrontare
    // stringhe di data per capire se la sync e' finita.
    //
    // apps_sync_progress resta la fonte della PERCENTUALE (la piattaforma la
    // aggiorna a ogni fase: 1 fixUpdateAvailableField, 3 fetchAppUpdates, 20-70
    // updateAppRecords, 85 refreshStoreResponseCache, 96 syncGoldenConfigs, poi
    // 0 = finita). La scala e' 0-100, verificato in corsa.
    // -----------------------------------------------------------------------
    // 2.0 (P3) — chiamata ogni 3 s durante una sync: fino alla 0.5 leggeva
    // sys_properties fino a quattro volte (apps_sync_progress due volte, lo stato,
    // apps_last_sync_time). Ora le due property di piattaforma arrivano da una sola
    // query e _syncRunning riusa il record letto; lo stato resta una lettura a parte.
    progress: function() {

        var props = this._platformProps(['sn_appclient.apps_sync_progress', 'sn_appclient.apps_last_sync_time']);
        var progRec = props.hasOwnProperty('sn_appclient.apps_sync_progress') ? props['sn_appclient.apps_sync_progress'] : null;
        var pct = parseFloat(progRec ? progRec.value : '0');
        if (isNaN(pct)) { pct = 0; }
        pct = Math.round(pct);
        if (pct < 0)   { pct = 0; }
        if (pct > 100) { pct = 100; }

        var st = this._readSyncState();
        var outcome = 'idle', message = '', startedAt = '', finishedAt = '';
        if (st) {
            outcome    = st.state || 'idle';
            message    = st.message || '';
            startedAt  = st.startedAt || '';
            finishedAt = st.finishedAt || '';
            // Un 'running' scaduto non e' piu' credibile: il job e' morto senza
            // scrivere l'esito. Lo dichiaro fallito invece di far pollare a vuoto.
            if (outcome === 'running' && startedAt) {
                var age = new GlideDateTime().getNumericValue() - new GlideDateTime(startedAt).getNumericValue();
                if (age > this.SYNC_LOCK_TTL_MS) {
                    outcome = 'error';
                    message = 'The sync job stopped without reporting an outcome (timed out after ' +
                              Math.round(age / 60000) + ' minutes).';
                }
            }
        }

        // La piattaforma sta ancora lavorando? L'arbitro e' il nostro stato, ma
        // v1.7.1 (F13): una sync avviata dall'Application Manager non scrive il
        // nostro stato. Se la piattaforma e' in corsa (apps_sync_progress > 0) e il
        // nostro stato non e' 'running', la sync e' esterna: outcome 'running',
        // external true, e il client chiude quando la percentuale torna a 0.
        var external = false;
        if (outcome !== 'running' && this._syncRunning(progRec)) { outcome = 'running'; external = true; message = ''; }
        var running = (outcome === 'running');

        return this._ok({
            pct:        running ? pct : (outcome === 'done' ? 100 : pct),
            running:    running,
            external:   external,
            outcome:    outcome,
            message:    message,
            startedAt:  startedAt,
            finishedAt: finishedAt,
            lastSync:   props.hasOwnProperty('sn_appclient.apps_last_sync_time') ? props['sn_appclient.apps_last_sync_time'].value : ''
        });
    },

    type: 'NPUStoreSync'

});
