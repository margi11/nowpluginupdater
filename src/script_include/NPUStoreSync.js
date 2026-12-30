/*
 * Now Plugin Updater 2.0 — NPUStoreSync: Store sync (Run Once job + state table)
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUStoreSync = Class.create();
NPUStoreSync.prototype = Object.extendsObject(NPUBase, {

    // =======================================================================
    // STORE SYNC (stato esplicito)
    //
    // La sync ha uno stato proprio, scritto da noi: non e' inferito da due
    // property di piattaforma (apps_sync_progress, apps_last_sync_time) piu'
    // euristiche lato client. Lo stato evita quattro problemi:
    //
    //   - pct===0 e' ambiguo (idle oppure finita): disambiguarlo lato client
    //     confrontando STRINGHE di data (lastSync >= startedAt) e' arbitrario con
    //     fusi o formati diversi.
    //   - se checkAvailableUpdates lancia, l'eccezione va comunicata: altrimenti
    //     il client polla fino al timeout e mostra "la sync continua sul server",
    //     messaggio falso, la sync e' morta.
    //   - il timeout client (5 min) e' piu' corto della sync reale: ~112s
    //     misurati su 1.200 app, ma l'istanza ne ha 1.363 e cresce.
    //   - _syncRunning() legge apps_sync_progress, che resta 0 nella finestra
    //     fra creazione del job e sua prima fase: un secondo click in quella
    //     finestra avvierebbe una SECONDA sync concorrente.
    //
    // Lo stato e' unico, scritto da noi e quindi non ambiguo (riga 'store_sync' di
    // u_plugin_updater_state):
    //
    //   { state: running|done|error, startedAt, finishedAt, message, by }
    //
    // state='running' e' il LOCK: vale come tale finche' non scade
    // SYNC_LOCK_TTL_MS, cosi' un job morto senza scrivere l'esito non blocca la
    // sync per sempre. Il job scrive 'done' o 'error' al termine, quindi il
    // client non deve indovinare e puo' riagganciarsi a una sync in
    // corso invece di seguirla a vista.
    // =======================================================================

    SYNC_JOB_NAME:     'Plugin Updater - Store Sync (once)',

    // Lo stato e il LOCK della sync stanno nella tabella u_plugin_updater_state
    // (riga u_key = 'store_sync'), non in una property. Motivo: updateMultiple su
    // sys_properties non scrive nulla (misurato 2026-12-21), quindi una property
    // non permette una scrittura condizionata. E' un DATO, non un metadato: i record di una tabella senza
    // update_synch non finiscono negli update set (la tabella si', come definizione).
    //
    // Scrittura condizionata come casRow (_casSyncState): la condizione e' lo stesso
    // u_cas_token letto (o la sua assenza), il segnale di vittoria e' il token che la
    // scrittura stessa imposta (39 caratteri, NPUBase._newCasToken). La prima creazione
    // della riga e' resa atomica da un sys_id FISSO (SYNC_STATE_ID): l'insert del perdente
    // trova la chiave primaria occupata e restituisce null (misurato 2026-12-21). Il flag
    // unique di u_key NON basta: misurato, il dizionario lo riporta a 1 ma non crea
    // l'indice e un secondo insert con la stessa u_key riesce.
    // La property x_npu.sync_runtime_state non viene letta ne' scritta (puo' restare
    // orfana su un'istanza aggiornata; reset_npu_instance.js la rimuove).
    SYNC_STATE_TABLE:  'u_plugin_updater_state',
    SYNC_STATE_KEY:    'store_sync',
    SYNC_STATE_ID:     '6e70755f73796e635f73746174655f31',   // hex di npu_sync_state_1

    SYNC_LOCK_TTL_MS:  1800000,   // 30 min: oltre, un 'running' e' considerato morto

    // Remoto (R9): senza tracker (risposta della POST persa) l'esito si aspetta
    // dalle sole property per questo tempo.
    REMOTE_NO_TRACKER_MS: 300000,
    PROP_PROGRESS:  'sn_appclient.apps_sync_progress',
    PROP_LAST_SYNC: 'sn_appclient.apps_last_sync_time',

    // Una riga di stato per istanza, con sys_id fisso (stesso insert atomico).
    _remote: function() { return this.adapter.kind !== this.LOCAL_ADAPTER_KIND; },
    _syncId: function() {
        return this._remote() ? '73796e63' + this._instanceId().substring(8) : this.SYNC_STATE_ID;
    },
    _syncKey: function() {
        return this._remote() ? 'sync:' + this._instanceId() : this.SYNC_STATE_KEY;
    },

    // Istantanea della riga di stato (null se assente):
    // { state, startedAt, finishedAt, message, by } piu' id e token.
    _readSyncState: function() {
        var g = new GlideRecord(this.SYNC_STATE_TABLE);
        if (!g.get(this._syncId())) { return null; }
        return {
            id: '' + g.getUniqueValue(),
            state: '' + (g.getValue('u_state') || ''),
            startedAt: '' + (g.getValue('u_started_at') || ''),
            finishedAt: '' + (g.getValue('u_finished_at') || ''),
            message: '' + (g.getValue('u_message') || ''),
            by: '' + (g.getValue('u_by') || ''),
            token: '' + (g.getValue('u_cas_token') || '')
        };
    },

    // Scrittura condizionata dello stato. expect = istantanea letta (con id e token)
    // oppure null se la riga non esisteva. Restituisce 'won' | 'lost' | 'error':
    //   won    la riga porta il token appena scritto;
    //   lost   un'altra scrittura e' arrivata prima (il lock lo ha preso un altro);
    //   error  la tabella non e' scrivibile o la riga non esiste dopo la scrittura.
    _casSyncState: function(st, expect) {
        var tok = this._newCasToken();
        try {
            var t = new GlideRecord(this.SYNC_STATE_TABLE);
            if (!t.isValid()) { gs.error('[PluginUpdater] table ' + this.SYNC_STATE_TABLE + ' is missing'); return 'error'; }
            if (!expect) {
                var ins = new GlideRecord(this.SYNC_STATE_TABLE);
                ins.initialize();
                ins.setNewGuidValue(this._syncId());
                ins.setValue('u_key', this._syncKey());
                this._setSyncFields(ins, st, tok);
                ins.setWorkflow(false);
                ins.insert();
            } else {
                var g = new GlideRecord(this.SYNC_STATE_TABLE);
                g.addQuery('sys_id', expect.id);
                if (expect.token) { g.addQuery('u_cas_token', expect.token); } else { g.addNullQuery('u_cas_token'); }
                this._setSyncFields(g, st, tok);
                g.setWorkflow(false);
                g.updateMultiple();
            }
        } catch (e) {
            gs.error('[PluginUpdater] impossibile scrivere ' + this.SYNC_STATE_TABLE + ': ' + e);
            return 'error';
        }
        var after = this._readSyncState();
        if (!after) { return 'error'; }
        return after.token === tok ? 'won' : 'lost';
    },

    _setSyncFields: function(g, st, tok) {
        g.setValue('u_state', '' + st.state);
        g.setValue('u_started_at', '' + (st.startedAt || ''));
        g.setValue('u_finished_at', '' + (st.finishedAt || ''));
        g.setValue('u_message', ('' + (st.message || '')).substring(0, 1000));
        g.setValue('u_by', ('' + (st.by || '')).substring(0, 80));
        g.setValue('u_cas_token', tok);
    },

    // Lock attivo? Solo uno stato 'running' NON scaduto conta.
    _syncLocked: function(st) {
        st = (st === undefined) ? this._readSyncState() : st;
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

    // Esito della sync, scritto dal job one-shot (e dal ramo di errore di start) solo se
    // la riga e' ancora quella della PROPRIA sync (stesso startedAt): un job scaduto non
    // sovrascrive la sync successiva. Fino a 3 tentativi se un'altra scrittura arriva
    // tra la lettura e la scrittura. Non lancia mai. Restituisce true se scritto.
    finish: function(startedAt, outcome, message) {
        for (var i = 0; i < 3; i++) {
            var cur = this._readSyncState();
            if (!cur || cur.startedAt !== ('' + startedAt)) {
                gs.warn('[PluginUpdater] sync ' + startedAt + ': state belongs to another sync, not overwritten');
                return false;
            }
            var r = this._casSyncState({ state: outcome, startedAt: '' + startedAt, finishedAt: '' + new GlideDateTime(),
                                         message: message || '', by: '' + gs.getUserName() }, cur);
            if (r === 'won') { return true; }
            if (r === 'error') { return false; }
        }
        gs.warn('[PluginUpdater] sync ' + startedAt + ': outcome "' + outcome + '" not written after 3 attempts');
        return false;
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
        if (this._remote()) { return this._startRemote(); }
        this._requireLocal('the Store sync job');

        var startedAt = new GlideDateTime();
        var prevSync  = this.adapter.property('sn_appclient.apps_last_sync_time', '');

        // Lock esplicito: copre anche la finestra in cui il job e' creato
        // ma apps_sync_progress e' ancora 0.
        var snap = this._readSyncState();
        var locked = this._syncLocked(snap);
        if (locked || this._syncRunning()) {
            var cur = snap || {};
            // Sync avviata fuori da questa app (Application Manager):
            // il nostro lock non e' preso, quindi il suo startedAt e' quello di una
            // sync precedente. external:true dice al client di seguire la
            // percentuale della piattaforma invece del nostro esito.
            return this._ok({
                queued: false, alreadyRunning: true, external: !locked,
                startedAt: locked ? (cur.startedAt || ('' + startedAt)) : ('' + startedAt),
                lastSync: prevSync
            });
        }

        // Prendo il lock PRIMA di creare il job, con una scrittura condizionata:
        // se due click arrivano insieme, uno solo rilegge il proprio token.
        // Senza lock niente job: un job partito comunque permetterebbe sync
        // concorrenti e non registrerebbe l'esito (il client mostrerebbe
        // "Still running after 5 minutes").
        var lockRes = this._casSyncState({
            state: 'running', startedAt: '' + startedAt,
            finishedAt: '', message: '', by: gs.getUserName()
        }, snap);
        if (lockRes === 'lost') {
            var now = this._readSyncState() || {};
            return this._ok({
                queued: false, alreadyRunning: true, external: false,
                startedAt: now.startedAt || ('' + startedAt),
                lastSync: prevSync
            });
        }
        if (lockRes !== 'won') {
            return this._err('error', 'Could not record the sync state. Check that the table ' + this.SYNC_STATE_TABLE + ' exists and is writable.',
                             { queued: false, startedAt: '' + startedAt, lastSync: prevSync });
        }

        this._cleanupSyncJobs();

        // Il job conosce il PROPRIO sys_id: e' generato prima dell'insert
        // (gs.generateGUID + setNewGuidValue) e incorporato nello script, perche'
        // un sys_id condiviso fra job si sovrascriverebbe e un job tardivo
        // potrebbe cancellare il record del job nuovo. Il job scrive
        // l'esito solo se lo stato e' ancora quello della SUA sync (stesso
        // startedAt): un job scaduto non sovrascrive la sync successiva.
        // Il job va inserito GIA' attivo: misurato su Brazil Patch 2, un job
        // run_type=once inserito inattivo e attivato con un update non riceve
        // nessun sys_trigger (run_start e' gia' passato) e non parte mai.
        var jobId = this._sysId(gs.generateGUID());
        var scopeError = '';
        var ins = this._sysId(this.adapter.insertSyncJob({
            sysId: jobId, name: this.SYNC_JOB_NAME, script: this._syncJobScript('' + startedAt, jobId), runStart: startedAt
        }));
        if (!jobId || ins !== jobId) {
            // Se la piattaforma ignora setNewGuidValue, l'insert crea un job con un
            // altro sys_id: quel job resterebbe attivo (jobId non esiste), eseguirebbe
            // la sync e non si autocancellerebbe; si cancellano quindi jobId e ins.
            var strayIds = [jobId, ins];
            for (var si = 0; si < strayIds.length; si++) {
                if (strayIds[si]) { this.adapter.deleteSyncJob(strayIds[si]); }
            }
            if (ins) { gs.error('[PluginUpdater] syncStore: job inserted as ' + ins + ' instead of ' + jobId + ': removed'); }
            jobId = '';
        } else {
            // Verifica sul record: se la piattaforma ha ignorato lo scope esplicito,
            // il job viene tolto subito, prima che lo scheduler lo prenda in carico.
            var scope = this.adapter.syncJobScope(jobId);
            if (scope !== null && scope !== 'global') {
                gs.error('[PluginUpdater] syncStore: job one-shot creato nello scope ' +
                         scope + ' invece di global: rimosso');
                this.adapter.deleteSyncJob(jobId);
                jobId = '';
                scopeError = 'Could not start the sync job in the Global scope (current application: ' +
                             this.adapter.currentAppName() + '). Switch the application picker to Global and try again.';
            }
        }

        if (!jobId) {
            gs.error('[PluginUpdater] syncStore: impossibile creare il job one-shot di sync');
            // Rilascio il lock: nessuna sync e' partita.
            this.finish('' + startedAt, 'error', scopeError || 'Could not create the sync job');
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

    // -----------------------------------------------------------------------
    // Remoto (R9): una sola richiesta sync_apps al target, mai ripetuta; nessun
    // job sulla console, l'esito si calcola quando lo stato viene letto. Nel
    // campo u_message, finche' lo stato e' 'running': { base, tracker }, dove
    // base e' l'ultima sync del target prima della richiesta (orologio del target).
    // -----------------------------------------------------------------------
    _startRemote: function() {
        var snap = this._readSyncState();
        // Una sync nostra gia' finita ma mai letta si chiude prima (status, poi property).
        // Uno stato scaduto non si valuta: un tracker che il target non legge piu'
        // bloccherebbe ogni nuova sync.
        if (this._syncLocked(snap) && this._evaluateRemote(snap)) { snap = this._readSyncState(); }
        var props = this.adapter.properties([this.PROP_PROGRESS, this.PROP_LAST_SYNC]);
        var progRec = props.hasOwnProperty(this.PROP_PROGRESS) ? props[this.PROP_PROGRESS] : null;
        var prevSync = props.hasOwnProperty(this.PROP_LAST_SYNC) ? props[this.PROP_LAST_SYNC].value : '';
        var startedAt = '' + new GlideDateTime();
        var locked = this._syncLocked(snap);
        if (locked || this._syncRunning(progRec)) {
            return this._ok({ queued: false, alreadyRunning: true, external: !locked,
                              startedAt: locked ? snap.startedAt : startedAt, lastSync: prevSync });
        }
        var st = { state: 'running', startedAt: startedAt, finishedAt: '', by: gs.getUserName(),
                   message: JSON.stringify({ base: prevSync, tracker: '' }) };
        var lockRes = this._casSyncState(st, snap);
        if (lockRes === 'lost') {
            var now = this._readSyncState() || {};
            return this._ok({ queued: false, alreadyRunning: true, external: false,
                              startedAt: now.startedAt || startedAt, lastSync: prevSync });
        }
        if (lockRes !== 'won') {
            return this._err('error', 'Could not record the sync state. Check that the table ' + this.SYNC_STATE_TABLE + ' exists and is writable.',
                             { queued: false, startedAt: startedAt, lastSync: prevSync });
        }
        var res = this.adapter.triggerStoreSync();
        var d = (res.ok && res.data) ? (res.data.result || res.data) : null;
        var tracker = this._sysId(d ? d.trackerId : '');
        // Rifiuto certo: stessa classificazione del lancio di un install (NPUInstallLog).
        var rejected = !res.ok && ({ '400': 1, '401': 1, '403': 1, '404': 1, '405': 1, '409': 1, '429': 1 }.hasOwnProperty('' + res.status) ||
                       (!res.status && { bad_request: 1, not_found: 1, refused: 1, auth: 1 }.hasOwnProperty(res.code)));
        if (rejected) {
            var msg = 'The remote instance did not accept the Store sync request: ' + res.error;
            this.finish(startedAt, 'error', msg);
            return this._err('error', msg, { queued: false, startedAt: startedAt, lastSync: prevSync });
        }
        if (tracker) {
            st.message = JSON.stringify({ base: prevSync, tracker: tracker });
            var cur = this._readSyncState();
            if (cur && cur.startedAt === startedAt) { this._casSyncState(st, cur); }
        }
        gs.info('[PluginUpdater] remote Store sync on ' + this._instanceId() + ' requested by ' + gs.getUserName() +
                (tracker ? ' (tracker ' + tracker + ')' : ' (not confirmed)'));
        return this._ok({ queued: true, jobId: tracker, unverified: !tracker, startedAt: startedAt, lastSync: prevSync });
    },

    // Chiude lo stato 'running' se il target mostra che la sync e' finita.
    // Restituisce true se ha scritto l'esito. Una lettura fallita lancia: non
    // chiude nulla. Lo stato del worker si legge PRIMA delle property.
    _evaluateRemote: function(st) {
        var info = {};
        try { info = JSON.parse(st.message) || {}; } catch (e) { info = {}; }
        var tracker = this._sysId(info.tracker);
        var age = new GlideDateTime().getNumericValue() - new GlideDateTime(st.startedAt).getNumericValue();
        var complete = false;
        if (tracker) {
            complete = this.adapter.storeSyncStatus(tracker).complete;
            if (!complete) { return false; }
        }
        var props = this.adapter.properties([this.PROP_PROGRESS, this.PROP_LAST_SYNC]);
        var progRec = props.hasOwnProperty(this.PROP_PROGRESS) ? props[this.PROP_PROGRESS] : null;
        var last = props.hasOwnProperty(this.PROP_LAST_SYNC) ? props[this.PROP_LAST_SYNC].value : '';
        if (this._syncRunning(progRec)) { return false; }
        var stuck = progRec && parseFloat(progRec.value) > 0;
        var advanced = !!last && last > ('' + (info.base || ''));
        if (advanced && !stuck) { return this.finish(st.startedAt, 'done', ''); }
        if (!complete && !(age > this.REMOTE_NO_TRACKER_MS)) { return false; }
        return this.finish(st.startedAt, 'error', complete
            ? 'The sync worker on the remote instance ended, but the last Store sync time did not change. ' +
              'The update mutex may be busy, Store calls may be disabled, or there was nothing to do.'
            : 'The Store sync request was not confirmed and the remote instance shows no new Store sync.');
    },

    // Script del job one-shot. Scrive l'esito nella tabella di stato
    // (NPUStoreSync.finish, scrittura condizionata, solo se lo stato e' ancora quello
    // della propria sync) e si autocancella con il proprio sys_id incorporato.
    _syncJobScript: function(startedAt, jobId) {
        return ''
            + "// Now Plugin Updater - one-shot Store sync (creato da syncStore, v2.0)\n"
            + "(function () {\n"
            + "    var started = '" + startedAt + "', jobId = '" + jobId + "';\n"
            + "    function state(st, msg) {\n"
            + "        try { new global.NPUBase()._storeSync().finish(started, st, msg); }\n"
            + "        catch (e) { gs.error('[PluginUpdater] sync state write failed: ' + e); }\n"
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

    // Una sync è in corso? apps_sync_progress è > 0 solo durante l'elaborazione
    // (a fine corsa la piattaforma la riporta a 0).
    // Un valore > 0 non aggiornato da piu' di SYNC_LOCK_TTL_MS non e'
    // una sync in corso: una sync della piattaforma morta a meta' fase lascia la
    // property, per esempio, a 20, e syncStore risponderebbe alreadyRunning per sempre.
    // La piattaforma aggiorna il record a ogni fase (sys_updated_on verificato su
    // Brazil Patch 3w51, 2026-12-21: sys_mod_count 4480).
    // rec (facoltativo): il record di apps_sync_progress gia' letto dal chiamante.
    _syncRunning: function(rec) {
        if (rec === undefined) { rec = this.adapter.propertyRecord('sn_appclient.apps_sync_progress'); }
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

    // Pulizia dei job one-shot di sync.
    //
    // Il job si CANCELLA DA SE' al termine (vedi lo script generato in
    // syncStore): questa pulizia raccoglie solo i residui. Misurato
    // sull'istanza: un job del 13 agosto ancora active=true tre settimane dopo.
    //
    // Il filtro non e' solo su sys_created_on (che cancellerebbe anche job
    // creati >10 min prima ma non ancora eseguiti dallo scheduler, facendo
    // sparire la sync in silenzio): si eliminano solo i job GIA' ESEGUITI
    // (run_start nel passato) e comunque piu' vecchi di un'ora: doppia
    // condizione, nessun job in attesa viene toccato.
    _cleanupSyncJobs: function() {
        var cutoff = new GlideDateTime();
        cutoff.addSeconds(-3600);
        var n = this.adapter.cleanupSyncJobs(this.SYNC_JOB_NAME, cutoff);
        if (n) { gs.info('[PluginUpdater] cleaned up ' + n + ' stale one-shot sync job(s)'); }
        return n;
    },

    // -----------------------------------------------------------------------
    // progress (Ajax getSyncProgress) — avanzamento REALE della sincronizzazione con lo Store.
    //
    // Restituisce un ESITO, non un numero ambiguo. Il campo
    // `outcome` vale 'running' | 'done' | 'error' | 'idle' e viene letto dallo
    // stato che scriviamo noi, non inferito. Il client non deve confrontare
    // stringhe di data per capire se la sync e' finita.
    //
    // apps_sync_progress resta la fonte della PERCENTUALE (la piattaforma la
    // aggiorna a ogni fase: 1 fixUpdateAvailableField, 3 fetchAppUpdates, 20-70
    // updateAppRecords, 85 refreshStoreResponseCache, 96 syncGoldenConfigs, poi
    // 0 = finita). La scala e' 0-100, verificato in corsa.
    // -----------------------------------------------------------------------
    // Chiamata ogni 3 s durante una sync: le due property di piattaforma arrivano
    // da una sola query e _syncRunning riusa il record letto; lo stato e' una
    // lettura a parte.
    progress: function() {

        if (this._remote()) {
            var run = this._readSyncState();
            if (this._syncLocked(run)) { this._evaluateRemote(run); }
        }
        var props = this.adapter.properties(['sn_appclient.apps_sync_progress', 'sn_appclient.apps_last_sync_time']);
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
            // In remoto, durante la corsa u_message porta { base, tracker }.
            message    = (this._remote() && outcome === 'running') ? '' : (st.message || '');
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
        // una sync avviata dall'Application Manager non scrive il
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
