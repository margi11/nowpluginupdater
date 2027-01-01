/*
 * Now Plugin Updater 2.0 — NPUInstallLog: batches and install-log rows: create, snapshot, CAS, claim, batch table
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUInstallLog = Class.create();
NPUInstallLog.prototype = Object.extendsObject(NPUBase, {

    ROW_CAP:           500,   // tetto alle righe restituite da batchStatus

    // Claim di lancio. Variante senza modifiche allo schema (spec §18.7): la riga
    // resta 'queued' e u_error_message porta questo prefisso
    // con l'ora UTC del claim. Un claim piu' vecchio di CLAIM_TTL_MS e' considerato
    // abbandonato (tab chiuso durante il lancio): il watchdog del client chiude
    // ogni lancio entro 120 s.
    CLAIM_PREFIX:    'Launching: claimed by the browser at ',

    CLAIM_TTL_MS:    600000,

    // =======================================================================
    // BATCH ORCHESTRATION (unattended, credential-free)
    // =======================================================================

    // createBatch(apps) — apps: array [{ sysId, name, depVersions }] gia' decodificato
    // dal façade. Inserisce una riga 'queued' per app e il record del
    // batch in u_plugin_updater_batch (spec §6, O1).
    // fleetRun (opzionale): id del fleet run, scritto solo sul record del batch
    // (un batch per istanza, stesso id).
    // schedule (opzionale): { start: UTC } — righe e batch 'scheduled' (NPUSchedule).
    // opts.suite (opzionale, solo da NPUSuite: il façade non lo passa): { configId, name }.
    //   Target di ogni riga = a.target del piano (decisione S), niente demo data (O),
    //   tutto o niente (P): se un'app non si puo' accodare non nasce nessuna riga.
    createBatch: function(apps, fleetRun, schedule, opts) {
        if (!apps || !apps.length) { return this._err('bad_request', 'No applications to queue.', { skipped: [] }); }

        fleetRun = '' + (fleetRun || '');
        if (fleetRun) {
            if (!this._isFleetRun(fleetRun)) { return this._err('bad_request', 'Invalid fleet run id.', { skipped: [] }); }
            if (!this._batchTableOk() || !new GlideRecord(this.BATCH_TABLE).isValidField('u_fleet_run')) {
                return this._err('error', 'The batch table has no fleet run field: fleet runs are not available.', { skipped: [] });
            }
        }

        if (schedule && (!this._batchTableOk() || !new GlideRecord(this.BATCH_TABLE).isValidField('u_schedule_start') ||
                         !new GlideRecord(this.LOG_TABLE).isValidField('u_schedule'))) {
            return this._err('error', 'The install log has no schedule fields: schedules are not available.', { skipped: [] });
        }

        // Demo data (DD): non in un fleet run (decisione J) ne' in una schedulazione
        // (decisione I: la schedulazione nativa usa il flag per item solo per le suite).
        var wantsDemo = false;
        for (var w = 0; w < apps.length; w++) { if (apps[w] && apps[w].loadDemoData === true) { wantsDemo = true; break; } }
        if (wantsDemo && fleetRun) { return this._err('bad_request', 'Demo data cannot be loaded in a fleet run.', { skipped: [] }); }
        if (wantsDemo && schedule) { return this._err('bad_request', 'Demo data cannot be loaded by a scheduled install.', { skipped: [] }); }
        if (wantsDemo && !new GlideRecord(this.LOG_TABLE).isValidField('u_load_demo_data')) {
            return this._err('error', 'The install log has no demo data field: demo data is not available.', { skipped: [] });
        }
        var suite = (opts && opts.suite) ? opts.suite : null;
        // RF2: il nuovo batch punta a quello di origine, sulla stessa istanza.
        var relaunchOf = '';
        if (opts && opts.relaunchOf) {
            var rel = this._relaunchSource('' + opts.relaunchOf);
            if (rel.error) { return this._err('bad_request', rel.error, { skipped: [] }); }
            relaunchOf = rel.sysId;
        }
        var preflight = (opts && opts.preflight) ? opts.preflight : null;
        if (suite) {
            if (fleetRun || schedule) { return this._err('bad_request', 'A suite update cannot be part of a fleet run or a schedule.', { skipped: [] }); }
            if (wantsDemo) { return this._err('bad_request', 'Demo data cannot be loaded by a suite update.', { skipped: [] }); }
            if (!this._sysId(suite.configId)) { return this._err('bad_request', 'valid suite config required', { skipped: [] }); }
            if (!this._batchTableOk() || !new GlideRecord(this.BATCH_TABLE).isValidField('u_suite_config')) {
                return this._err('error', 'The batch table has no suite fields: suite updates are not available.', { skipped: [] });
            }
        }

        // Le app oltre il tetto non vengono troncate in silenzio: sono riportate in
        // `skipped` e il client non le lancia.
        var CAP = 1000, skipped = [];
        for (var c = CAP; c < apps.length; c++) {
            skipped.push({ sysId: this._sysId((apps[c] || {}).sysId), name: '' + ((apps[c] || {}).name || ''), reason: 'over the ' + CAP + '-application limit of one batch' });
        }
        if (apps.length > CAP) { apps = apps.slice(0, CAP); }

        // Istanza di destinazione ('' = locale). Senza il campo sulle righe un
        // batch remoto diventerebbe un batch locale: si rifiuta.
        var inst = this._instanceId();
        if (inst && !new GlideRecord(this.LOG_TABLE).isValidField('u_target_instance')) {
            return this._err('error', 'The install log has no target instance field: remote installs are not available.', { skipped: [] });
        }

        // Nome, scope, versione corrente e target vengono dal record
        // sys_store_app validato, non dal client. Una sola query per tutte le app.
        var ids = [];
        for (var k = 0; k < apps.length; k++) { var vid = this._sysId((apps[k] || {}).sysId); if (vid) { ids.push(vid); } }
        var store = {};
        if (ids.length) {
            var found = this.adapter.storeAppsById(ids, CAP);
            for (var sk in found) {
                if (!found.hasOwnProperty(sk)) { continue; }
                var s = found[sk];
                store[sk] = {
                    name:    s.name,
                    scope:   s.scope,
                    current: s.version,
                    latest:  s.latestVersion,
                    ok:      s.active === '1' || s.active === 'true'
                };
            }
        }
        // La richiesta del client vale solo se la versione target ha demo data
        // (DD1): si rilegge dalla piattaforma. Se la lettura fallisce si rifiuta il
        // batch invece di installare senza i demo data chiesti.
        var demoSet = {};
        if (wantsDemo) {
            try { demoSet = this._catalog().demoDataSet(ids); }
            catch (eD) {
                gs.warn('[PluginUpdater] createBatch: demo data not read: ' + eD);
                return this._err('error', 'The demo data of the selected updates could not be checked. Nothing was queued.', { skipped: [] });
            }
        }
        // Un'app con una riga attiva (queued/installing) in un
        // QUALSIASI batch non viene accodata due volte.
        var busy = {};
        if (ids.length) {
            var bz = new GlideRecord(this.LOG_TABLE);
            bz.addQuery('u_store_app_id', 'IN', ids.join(','));
            // Un'app gia' schedulata non si schedula due volte; l'installazione immediata resta permessa.
            bz.addQuery('u_status', 'IN', schedule ? this.ACTIVE_STATUSES + ',scheduled' : this.ACTIVE_STATUSES);
            this._whereInstance(bz, inst);
            bz.setLimit(CAP);
            bz.query();
            while (bz.next()) { busy['' + bz.getValue('u_store_app_id')] = true; }
        }
        // Un'app non si accoda nemmeno se e' gia' in corso un'installazione avviata
        // fuori dall'app (Application Manager, CICD, un'altra scheda con un client
        // vecchio), non solo se ha una riga di log attiva.
        var platformBusy = {};
        if (ids.length) {
            var inFlight = this._catalog().inFlightApps();
            for (var f = 0; f < inFlight.length; f++) {
                if (inFlight[f].source === 'platform') { platformBusy[inFlight[f].appId] = true; }
            }
        }

        // Motivo per cui un'app non si accoda ('' = si accoda). target: per una suite
        // la versione del piano, altrimenti l'ultima disponibile.
        var self = this;
        var whyNot = function(sid, rec, target, seen) {
            if (!rec) { return 'application record not found'; }
            if (!rec.ok) { return 'application is not active'; }
            if (!target || self._cmpVer(target, rec.current) <= 0) { return 'no update available any more'; }
            if (busy.hasOwnProperty(sid) || seen.hasOwnProperty(sid)) { return schedule ? 'already scheduled, queued or installing' : 'already queued or installing'; }
            if (platformBusy.hasOwnProperty(sid)) { return 'already being installed outside Now Plugin Updater'; }
            return '';
        };
        var targetOf = function(a, rec) { return suite ? '' + (a.target || '') : (rec ? rec.latest : ''); };
        // Suite: prima si controllano tutte le app, poi si inserisce (decisione P).
        if (suite) {
            var refused = [], seenPre = {};
            for (var q0 = 0; q0 < apps.length; q0++) {
                var a0 = apps[q0] || {}, s0 = this._sysId(a0.sysId), r0 = s0 ? store[s0] : null;
                var w0 = whyNot(s0, r0, targetOf(a0, r0), seenPre);
                if (w0) { refused.push({ sysId: s0, name: r0 ? r0.name : ('' + (a0.name || '')).substring(0, 255), reason: w0 }); }
                if (s0) { seenPre[s0] = true; }
            }
            if (refused.length || skipped.length) {
                return this._err('conflict', 'The suite plan cannot be queued as a whole: nothing was queued.', { skipped: skipped.concat(refused) });
            }
        }

        // u_session_id è un campo da 32 char: la chiave va tenuta corta con margine.
        // Timestamp in base36 (~8 char per i prossimi secoli) + 8 char di user id
        // Quattro caratteri casuali in coda: un fleet run crea piu' batch dello
        // stesso utente nello stesso istante.
        // => 'b_' + 8 + '_' + 8 + '_' + 4 = 24 char.
        // Number(...) forza il long Java di getNumericValue() a un numero JS prima
        // di toString(36) — su Rhino il metodo nativo del long non è affidabile.
        var batchKey = 'b_' + Number(new GlideDateTime().getNumericValue()).toString(36) +
                       '_' + ('' + gs.getUserID()).substring(0, 8) +
                       '_' + ('000' + Math.floor(Math.random() * 1679616).toString(36)).slice(-4);
        var now = new GlideDateTime();
        var rows = [], queuedIds = {}, demoDropped = [];
        for (var i = 0; i < apps.length; i++) {
            var a = apps[i] || {};
            var sid = this._sysId(a.sysId), rec = sid ? store[sid] : null;
            var label = rec ? rec.name : ('' + (a.name || '')).substring(0, 255);
            var target = targetOf(a, rec);
            var why = whyNot(sid, rec, target, queuedIds);
            if (why) { skipped.push({ sysId: sid, name: label, reason: why }); continue; }
            var gr = new GlideRecord(this.LOG_TABLE);
            gr.initialize();
            gr.setValue('u_app_name',         rec.name.substring(0, 255));
            gr.setValue('u_app_scope',        rec.scope.substring(0, 100));
            gr.setValue('u_store_app_id',     sid);
            gr.setValue('u_previous_version', rec.current.substring(0, 40));
            gr.setValue('u_target_version',   target.substring(0, 40));
            // Snapshot of each dependency's pre-install version, taken from the
            // client's getUpdateImpact result at launch time — sys_execution_tracker
            // (§10.3) only carries the target version GlideAppLoader installs, never
            // the version it started from, so this is the only place that data is
            // available (sys_store_app.version is already the target once the
            // install has run, so it cannot be reconstructed after the fact).
            // Il JSON non si taglia con substring (con le suite grandi non sarebbe piu'
            // JSON valido e il Monitor perderebbe TUTTE le versioni correnti della riga):
            // le voci si aggiungono una alla volta finche' il JSON resta nel campo.
            var depSnapJson = '';
            try { depSnapJson = this._boundedJson(a.depVersions, 4000); } catch (e2) { depSnapJson = ''; }
            gr.setValue('u_dependency_snapshot', depSnapJson);
            gr.setValue('u_status',           schedule ? 'scheduled' : 'queued');
            gr.setValue('u_session_id',       batchKey);
            gr.setValue('u_triggered_by',     gs.getUserID());
            gr.setValue('u_started_at',       now);
            gr.setValue('u_percent_complete', 0);
            if (inst) { gr.setValue('u_target_instance', inst); }
            var demo = false;
            if (a.loadDemoData === true) {
                demo = demoSet.hasOwnProperty(sid + '@' + target);
                if (!demo) { demoDropped.push(label); }
                gr.setValue('u_load_demo_data', demo);
            }
            var logId = gr.insert();
            if (!this._sysId(logId)) {
                gs.error('[PluginUpdater] createBatch: insert failed for app ' + sid + ' in batch ' + batchKey);
                skipped.push({ sysId: sid, name: label, reason: 'the install log row could not be created' });
                continue;
            }
            queuedIds[sid] = true;
            // target: il client lancia la versione validata qui, non la sua copia.
            var row = { sysId: sid, logSysId: '' + logId, target: target, demo: demo };
            // In locale una riga con demo data la lancia il browser con batch/install
            // (decisioni B, K): il corpo, con il marcatore nelle note, lo compone il server.
            if (demo && !inst) { row.body = this._installBody({ id: '' + logId, name: rec.name, appId: sid, target: target, demo: true }); }
            rows.push(row);
        }
        if (skipped.length) {
            gs.info('[PluginUpdater] createBatch batch=' + batchKey + ' queued=' + rows.length + ' skipped=' + skipped.length);
        }
        if (!rows.length) {
            return this._err('conflict', 'None of the selected applications could be queued.', { skipped: skipped });
        }
        // Record del batch. Se l'insert fallisce le righe restano valide: il
        // batch si legge raggruppando il log, come i batch legacy.
        if (!this._insertBatch(batchKey, rows.length, now, inst, fleetRun, schedule, suite, { preflight: preflight, relaunchOf: relaunchOf })) {
            // Senza il record una riga di suite si potrebbe lanciare da sola: si annulla tutto.
            if (suite) {
                for (var x = 0; x < rows.length; x++) {
                    var rs = this.rowSnap(rows[x].logSysId);
                    if (rs) { this.casRow(rs, { u_status: 'cancelled', u_error_message: 'The suite batch record could not be created: nothing was launched.', u_percent_complete: 100, u_completed_at: new GlideDateTime() }); }
                }
                gs.error('[PluginUpdater] createBatch: the suite batch record of ' + batchKey + ' could not be created; its rows were cancelled');
                return this._err('error', 'The suite batch could not be created. Nothing was queued.', { skipped: skipped });
            }
            gs.error('[PluginUpdater] createBatch: the batch record of ' + batchKey + ' could not be created; the batch is read from the log');
        }
        if (demoDropped.length) {
            gs.info('[PluginUpdater] createBatch batch=' + batchKey + ': demo data not available for ' + demoDropped.length + ' application(s), installed without');
        }
        var out = { batch: batchKey, total: rows.length, rows: rows, skipped: skipped, demoDropped: demoDropped };
        if (preflight) { out.preflight = preflight; }
        if (relaunchOf) { out.relaunchOf = '' + opts.relaunchOf; }
        return this._ok(out);
    },

    // Batch di origine di un relaunch (RF2): chiave u_batch_id di un batch della stessa istanza.
    // { sysId } oppure { error }.
    _relaunchSource: function(key) {
        if (!/^b_[a-z0-9_]{6,40}$/.test(key)) { return { error: 'Invalid batch to relaunch.' }; }
        if (!this._batchTableOk() || !new GlideRecord(this.BATCH_TABLE).isValidField('u_relaunch_of')) {
            return { error: 'The batch table has no relaunch field: Relaunch failed is not available.' };
        }
        var b = new GlideRecord(this.BATCH_TABLE);
        b.addQuery('u_batch_id', key);
        this._whereInstance(b, this._instanceId());
        b.setLimit(1);
        b.query();
        if (b.next()) { return { sysId: '' + b.getUniqueValue() }; }
        // Batch senza record (legacy 1.7.2, o _insertBatch fallito): esiste solo nel log. Il rilancio
        // e' valido, ma non c'e' un record a cui puntare: u_relaunch_of resta vuoto.
        var lg = new GlideRecord(this.LOG_TABLE);
        lg.addQuery('u_session_id', key);
        this._whereInstance(lg, this._instanceId());
        lg.setLimit(1);
        lg.query();
        if (lg.hasNext()) { return { sysId: '' }; }
        return { error: 'The batch to relaunch was not found on this instance.' };
    },

    // Serializza un oggetto piatto {chiave: valore} aggiungendo
    // voci finche' il JSON resta entro maxLen. Il risultato e' sempre JSON valido.
    _boundedJson: function(obj, maxLen) {
        var out = {}, json = '{}';
        if (!obj || typeof obj !== 'object') { return json; }
        for (var k in obj) {
            if (!obj.hasOwnProperty(k)) { continue; }
            out[k] = obj[k];
            var next = JSON.stringify(out);
            if (next.length > maxLen) {
                delete out[k];
                gs.warn('[PluginUpdater] dependency snapshot truncated at ' + maxLen + ' chars');
                break;
            }
            json = next;
        }
        return json;
    },

    // getMyLatestBatch — most recent batch key for the current user.
    // allUsers (RO1, viewer): il piu' recente di qualsiasi utente.
    myLatestBatch: function(allUsers) {
        var gr = new GlideRecord(this.LOG_TABLE);
        if (!allUsers) { gr.addQuery('u_triggered_by', gs.getUserID()); }
        gr.addNotNullQuery('u_session_id');
        this._whereInstance(gr, this._instanceId());
        gr.orderByDesc('sys_created_on');
        gr.setLimit(1);
        gr.query();
        return this._ok({ batch: gr.next() ? ('' + gr.getValue('u_session_id')) : '' });
    },

    // getActiveBatch — il batch che sta installando adesso.
    // Il KPI Installing della Home conta i worker CICD 'running' dell'istanza, di
    // qualunque origine; il click apre il batch in esecuzione quando c'e', non
    // l'ultimo con una riga attiva qualsiasi (anche solo queued). Ordine:
    //   1) riga di log (di qualsiasi utente) il cui pid e' un worker running;
    //   2) batch dell'utente con una riga installing/in_progress (u_started_at);
    //   3) batch dell'utente con una riga queued;
    //   4) nessuno: external=true se ci sono worker running (install avviata
    //      fuori da Now Plugin Updater).
    activeBatch: function() {
        if (this._instanceId()) { return this._activeRemoteBatch(); }
        var running = this._reconciler().runningInstalls();
        var gr;
        if (running.length > 0) {
            gr = new GlideRecord(this.LOG_TABLE);
            gr.addQuery('u_progress_id', 'IN', running.join(','));
            gr.addNotNullQuery('u_session_id');
            this._whereInstance(gr, '');
            gr.orderByDesc('u_started_at');
            gr.setLimit(1);
            gr.query();
            if (gr.next()) { return this._ok({ batch: '' + gr.getValue('u_session_id'), external: false }); }
        }
        var tiers = ['installing,in_progress', 'queued'];
        for (var i = 0; i < tiers.length; i++) {
            gr = new GlideRecord(this.LOG_TABLE);
            gr.addQuery('u_triggered_by', gs.getUserID());
            gr.addQuery('u_status', 'IN', tiers[i]);
            gr.addNotNullQuery('u_session_id');
            this._whereInstance(gr, '');
            gr.orderByDesc('u_started_at');
            gr.setLimit(1);
            gr.query();
            if (gr.next()) { return this._ok({ batch: '' + gr.getValue('u_session_id'), external: false }); }
        }
        return this._ok({ batch: '', external: running.length > 0 });
    },

    // Remoto: i worker della console non dicono nulla del target. Prima una riga
    // installing di qualsiasi utente, poi una queued dell'utente.
    _activeRemoteBatch: function() {
        var tiers = [{ status: 'installing,in_progress', mine: false }, { status: 'queued', mine: true }];
        for (var i = 0; i < tiers.length; i++) {
            var gr = new GlideRecord(this.LOG_TABLE);
            if (tiers[i].mine) { gr.addQuery('u_triggered_by', gs.getUserID()); }
            gr.addQuery('u_status', 'IN', tiers[i].status);
            gr.addNotNullQuery('u_session_id');
            this._whereInstance(gr, this._instanceId());
            gr.orderByDesc('u_started_at');
            gr.setLimit(1);
            gr.query();
            if (gr.next()) { return this._ok({ batch: '' + gr.getValue('u_session_id'), external: false }); }
        }
        return this._ok({ batch: '', external: false });
    },

    // listBatches — recent distinct batches for the current user (most recent 20),
    // each with app count and outcome so the selector is readable at a glance.
    // I batch con un record si leggono dalla tabella dei batch (gli ultimi 20
    // dell'utente, a qualsiasi data). L'aggregato sul log (una GlideAggregate
    // raggruppata, non una scansione delle righe) serve solo ai batch legacy senza
    // record ed e' limitato agli ultimi LIST_WINDOW_DAYS giorni.
    LIST_WINDOW_DAYS: 90,

    // allUsers (RO1): il viewer legge il Monitor e la cronologia di tutti gli utenti, non solo i propri.
    listBatches: function(allUsers) {
        var order = [], meta = {};

        if (this._batchTableOk()) {
            var bt = new GlideRecord(this.BATCH_TABLE);
            if (!allUsers) { bt.addQuery('u_owner', gs.getUserID()); }
            this._whereInstance(bt, this._instanceId());
            bt.orderByDesc('u_started_on');
            bt.setLimit(20);
            bt.query();
            while (bt.next()) {
                var bk = '' + (bt.getValue('u_batch_id') || '');
                if (!bk || meta.hasOwnProperty(bk)) { continue; }
                var tot = parseInt(bt.getValue('u_total'), 10) || 0;
                var cmp = parseInt(bt.getValue('u_complete'), 10) || 0;
                var fl  = parseInt(bt.getValue('u_failed'), 10) || 0;
                var cn  = parseInt(bt.getValue('u_cancelled'), 10) || 0;
                meta[bk] = { total: tot, failed: fl, active: Math.max(0, tot - cmp - fl - cn), complete: cmp, cancelled: cn };
                order.push({ batch: bk, when: '' + (bt.getValue('u_started_on') || bt.getValue('sys_created_on') || '') });
            }
        }

        // Batch legacy: aggregato sul log, nella finestra.
        var ag = new GlideAggregate(this.LOG_TABLE);
        if (!allUsers) { ag.addQuery('u_triggered_by', gs.getUserID()); }
        ag.addNotNullQuery('u_session_id');
        this._whereInstance(ag, this._instanceId());
        ag.addQuery('sys_created_on', '>=', gs.daysAgoStart(this.LIST_WINDOW_DAYS));
        ag.groupBy('u_session_id');
        ag.addAggregate('MAX', 'sys_created_on');
        ag.query();
        while (ag.next()) {
            var b = '' + (ag.getValue('u_session_id') || '');
            if (!b || meta.hasOwnProperty(b)) { continue; }
            order.push({ batch: b, when: '' + ag.getAggregate('MAX', 'sys_created_on') });
        }
        // Ordinamento esplicito: la direzione di orderByAggregate non e'
        // affidabile (il selettore mostrava i batch dal piu' vecchio), e con piu' di
        // 20 batch lo slice avrebbe tenuto i 20 piu' vecchi. Si ordina per data
        // decrescente (formato interno 'yyyy-MM-dd HH:mm:ss', confrontabile come
        // stringa) PRIMA di tagliare: il primo elemento e' il piu' recente.
        order.sort(function(x, y) { return (x.when < y.when) ? 1 : ((x.when > y.when) ? -1 : 0); });
        order = order.slice(0, 20);
        var keys = [];
        for (var i = 0; i < order.length; i++) { keys.push(order[i].batch); }

        // Batch legacy (senza record): un solo passaggio aggregato per stato.
        var legacy = [];
        for (var l = 0; l < keys.length; l++) { if (!meta.hasOwnProperty(keys[l])) { legacy.push(keys[l]); meta[keys[l]] = { total: 0, failed: 0, active: 0, complete: 0, cancelled: 0 }; } }
        if (legacy.length) {
            var st = new GlideAggregate(this.LOG_TABLE);
            st.addQuery('u_session_id', 'IN', legacy.join(','));
            st.groupBy('u_session_id');
            st.groupBy('u_status');
            st.addAggregate('COUNT');
            st.query();
            while (st.next()) {
                var k = '' + st.getValue('u_session_id'), s = '' + st.getValue('u_status');
                var n = parseInt(st.getAggregate('COUNT'), 10) || 0;
                if (!meta.hasOwnProperty(k)) { continue; }
                meta[k].total += n;
                if (s === 'failed') { meta[k].failed += n; }
                else if (s === 'complete') { meta[k].complete += n; }
                else if (s === 'cancelled') { meta[k].cancelled += n; }
                else { meta[k].active += n; }
            }
        }

        var out = [];
        for (var j = 0; j < order.length; j++) {
            var key = order[j].batch, m = meta[key];
            out.push({
                batch:   key,
                started: this._fmtDateTime(order[j].when),
                total:   m.total,
                failed:  m.failed,
                active:  m.active,
                // Stato con la stessa regola del Monitor (§5.7).
                state:   this.batchState({ total: m.total, complete: m.complete, failed: m.failed, cancelled: m.cancelled,
                                           installing: m.active, queued: 0 })
            });
        }
        return this._ok({ batches: out });
    },

    // getBatchStatus — param: batch. Restituisce righe + conteggi.
    //
    // Due vincoli:
    //   - l'albero delle dipendenze e' risolto UNA VOLTA per tutto il batch
    //     (_dependencyTreeForBatch), non con una BFS per riga;
    //   - i conteggi sono calcolati con GlideAggregate sull'INTERO batch, e le
    //     righe restituite sono limitate a ROW_CAP: senza setLimit un batch da
    //     1000 app (il cap di createBatch) restituirebbe 1000 righe piu' i loro
    //     deps a ogni ciclo di polling, ogni 15s. RENDER_CAP lato client limita
    //     solo il rendering, non il payload.
    // batchStatus(batch, wantReconcile, activeDepsOnly) — parametri Ajax batch,
    // reconcile=1, deps=active (letti dal façade).
    //
    // Filtro e finestra lato server: se il client filtrasse le prime ROW_CAP righe
    // per nome, in un batch oltre ROW_CAP "Show only failures" e i filtri KPI
    // perderebbero righe.
    // opts (tutti facoltativi; senza, la finestra e' quella di default, le prime
    // ROW_CAP righe per nome):
    //   status — CSV di stati UI (complete, failed, installing, queued, cancelled);
    //   offset — prima riga della finestra (default 0);
    //   limit  — righe della finestra (1..ROW_CAP, default ROW_CAP);
    //   order  — 'name' (default) o 'active' (prima le righe non finali, poi le
    //            finali, ciascun gruppo per nome).
    // Campi aggiuntivi della risposta: rowsMatched (righe che rispettano il filtro), offset, limit,
    // maxUpdated (sys_updated_on massimo del batch).
    //
    // Delta polling. Ogni risposta completa porta 'token', una stringa
    // opaca (_pollState). Se il client rimanda opts.since uguale al token attuale,
    // la risposta e' { unchanged: true, token, counts, status, checkedAt }: senza
    // righe, _statusSegments, nomi da sys_store_app. Mai con reconcile=1 (il
    // reconcile scrive: la risposta deve rifletterlo). Il token si calcola PRIMA di
    // leggere le righe: un cambio nel mezzo rende il token piu' vecchio dei dati e
    // il poll dopo e' completo (mai una modifica persa).
    batchStatus: function(batch, wantReconcile, activeDepsOnly, opts) {
        batch = ('' + (batch || '')).trim();
        if (!batch) { return this._err('bad_request', 'batch required'); }
        if (this.otherInstanceBatch(batch)) { return this._err('bad_request', 'This batch belongs to another instance.'); }
        var remote = !!this._instanceId();
        var win = this._statusWindow(opts || {});
        if (win.error) { return this._err('bad_request', win.error); }

        // "Refresh now": con reconcile=1 il log viene prima allineato a
        // tracker/worker e versione installata (stessa logica del job), cosi' la
        // risposta riflette lo stato reale e non quello dell'ultimo ciclo del job.
        // deps=active: l'albero delle dipendenze viene risolto solo per
        // le righe non finali (il polling automatico del Monitor). L'albero di una
        // riga finale non cambia piu': il client tiene quello ricevuto al primo
        // caricamento (deps=all, il default, compatibile con i client precedenti).
        wantReconcile = !!wantReconcile;
        activeDepsOnly = !!activeDepsOnly;
        // Remoto: la passata riguarda l'istanza del batch; se non parte o fallisce la
        // risposta lo dice (reconcileError), le righe restano quelle del log.
        var reconcileError = '';
        if (wantReconcile) {
            try {
                if (remote) { reconcileError = this._reconciler().refreshRemote(batch); }
                else { this._reconciler().run(batch); }
            } catch (er) { gs.warn('[PluginUpdater] getBatchStatus reconcile failed: ' + er); }
        }

        // ---- Token di polling e risposta 'unchanged' ----
        var poll = this._pollState(batch, win);
        var since = ('' + ((opts && opts.since) || '')).substring(0, 600);

        // ---- Conteggi sull'intero batch (una query aggregata) ----
        var counts = this.batchCounts(batch);
        // Un batch senza righe (chiave sbagliata, righe cancellate) non e' 'running'
        // con 0 righe: il Monitor lo pollerebbe per sempre.
        if (counts.total === 0) { return this._err('not_found', 'Batch not found: ' + batch); }
        if (!wantReconcile && since && poll.token && since === poll.token) {
            return this._ok({
                batch:     batch,
                unchanged: true,
                token:     poll.token,
                status:    this.batchState(counts),
                counts:    counts,
                checkedAt: '' + new GlideDateTime().getDisplayValue()
            });
        }

        // Batch schedulato: id e orario (UTC) per la UI.
        var schedule = null;
        if (counts.scheduled > 0 && this._batchTableOk()) {
            var sb = new GlideRecord(this.BATCH_TABLE);
            sb.addQuery('u_batch_id', batch);
            sb.setLimit(1);
            sb.query();
            if (sb.next()) { schedule = { id: '' + (sb.getValue('u_schedule') || ''), startUtc: '' + (sb.getValue('u_schedule_start') || '') }; }
        }

        // ---- Righe: filtro e finestra ----
        var rows = [], progressIds = [];
        var segs = this._statusSegments(batch, win);
        var rowsMatched = 0;
        for (var sg = 0; sg < segs.length; sg++) { rowsMatched += segs[sg].count; }
        var skip = win.offset, take = win.limit;
        for (var sx = 0; sx < segs.length && take > 0; sx++) {
            var seg = segs[sx];
            if (skip >= seg.count) { skip -= seg.count; continue; }
            var gr = new GlideRecord(this.LOG_TABLE);
            gr.addQuery('u_session_id', batch);
            gr.addQuery('u_status', 'IN', seg.raw.join(','));
            gr.orderBy('u_app_name');
            gr.orderBy('sys_id');
            gr.chooseWindow(skip, skip + take);
            gr.query();
            var got = 0;
            while (gr.next()) {
                got++;
                var raw = gr.getValue('u_status') || 'queued';
                var st = (raw === 'in_progress') ? 'installing' : raw;
                if (['scheduled','complete','failed','installing','cancelled','queued'].indexOf(st) < 0) { st = 'queued'; }
                // Gli alberi dei tracker stanno sul target: nessuna riga di dipendenza in remoto.
                var pid = remote ? '' : gr.getValue('u_progress_id');
                var rowFinal = (st === 'complete' || st === 'failed' || st === 'cancelled');
                var skipDeps = activeDepsOnly && rowFinal;
                if (pid && !skipDeps) { progressIds.push(pid); }
                rows.push({
                    logSysId:   gr.getUniqueValue(),
                    name:       gr.getValue('u_app_name'),
                    scope:      gr.getValue('u_app_scope') || '',
                    current:    gr.getValue('u_previous_version'),
                    latest:     gr.getValue('u_target_version'),
                    status:     st,
                    demo:       this._isTrue(gr.getValue('u_load_demo_data')),
                    pct:        parseInt(gr.getValue('u_percent_complete'), 10) || 0,
                    // Il claim di lancio e' un marcatore interno: in UI
                    // diventa una frase leggibile.
                    message:    this.isClaim(gr.getValue('u_error_message')) ? (remote ? 'The install request is being confirmed.' : 'Being launched from the browser.') : ('' + (gr.getValue('u_error_message') || '')),
                    startedAt:  gr.getDisplayValue('u_started_at'),
                    _pid:       skipDeps ? '' : pid,
                    _skipDeps:  skipDeps,
                    _snapshot:  gr.getValue('u_dependency_snapshot')
                });
            }
            take -= got;
            skip = 0;
        }

        // ---- Dipendenze: un albero per tutto il batch ----
        // Suite (4.7c): le righe non hanno albero; le dipendenze osservate sono quelle
        // fuori dal piano, dallo snapshot (versione di partenza e minima richiesta).
        var suiteOf = rows.length ? this._suiteOf(batch) : null;
        var tree = (remote || suiteOf) ? { byRoot: {}, truncated: false } : this._dependencyTreeForBatch(progressIds);
        var depScopeSet = {};
        for (var ri = 0; ri < rows.length; ri++) {
            rows[ri].deps = suiteOf ? [] : this._depRowsFor(tree.byRoot, rows[ri]._pid, rows[ri].scope, rows[ri]._snapshot);
            if (suiteOf && !rows[ri]._skipDeps) { rows[ri]._suiteDeps = this._suiteDepsOf(rows[ri]._snapshot); }
            if (rows[ri]._skipDeps) { rows[ri].depsOmitted = true; }
            delete rows[ri]._pid; delete rows[ri]._snapshot; delete rows[ri]._skipDeps;
            for (var di = 0; di < rows[ri].deps.length; di++) { depScopeSet[rows[ri].deps[di].scope] = true; }
        }

        // Nomi leggibili per gli scope delle dipendenze, in UNA query (§6.7).
        var depScopeList = [];
        for (var ds in depScopeSet) { depScopeList.push(ds); }
        if (depScopeList.length) {
            var nameByScope = this.adapter.storeAppNames(depScopeList, 5000);
            for (var rj = 0; rj < rows.length; rj++) {
                for (var dj = 0; dj < rows[rj].deps.length; dj++) {
                    var dep = rows[rj].deps[dj];
                    dep.name = nameByScope[dep.scope] || dep.scope;
                }
            }
        }

        if (suiteOf) { this._fillSuiteDeps(rows); }

        var bStatus = this.batchState(counts);
        var out = {
            batch:    batch,
            suite:    suiteOf ? { configId: suiteOf.config, name: suiteOf.name, notLaunched: this._suiteNotLaunched(batch) } : null,
            status:   bStatus,
            counts:   counts,
            rows:     rows,
            rowsShown: rows.length,
            rowsMatched: rowsMatched,
            offset:   win.offset,
            limit:    win.limit,
            truncated: (rowsMatched > rows.length),
            maxUpdated: poll.max,
            token:    poll.token,
            depsTruncated: tree.truncated,
            // Ora del server nel fuso e formato dell'utente, come
            // "Checked" della scheda della coda: una sola convenzione per schermata.
            checkedAt: '' + new GlideDateTime().getDisplayValue()
        };
        if (reconcileError) { out.reconcileError = reconcileError; }
        if (schedule) { out.schedule = schedule; }
        // Fase 5: esito del pre-flight salvato (PF) e batch di origine di un relaunch (RF2).
        var meta = this._batchMeta(batch);
        if (meta.preflight) { out.preflight = meta.preflight; }
        if (meta.relaunchOf) { out.relaunchOf = meta.relaunchOf; }
        return this._ok(out);
    },

    // { preflight (oggetto compatto o null), relaunchOf (chiave del batch di origine o '') } dal record del batch.
    _batchMeta: function(batch) {
        var out = { preflight: null, relaunchOf: '' };
        if (!this._batchTableOk()) { return out; }
        var b = new GlideRecord(this.BATCH_TABLE);
        b.addQuery('u_batch_id', '' + batch);
        b.setLimit(1);
        b.query();
        if (!b.next()) { return out; }
        if (b.isValidField('u_preflight')) {
            var txt = '' + (b.getValue('u_preflight') || '');
            if (txt) { try { out.preflight = JSON.parse(txt); } catch (e) { out.preflight = null; } }
        }
        if (b.isValidField('u_relaunch_of') && b.getValue('u_relaunch_of')) {
            out.relaunchOf = '' + (b.u_relaunch_of.u_batch_id || '');
        }
        return out;
    },

    // relaunchCandidates (RF1) — le app delle righe failed del batch (un timeout e' una riga
    // failed con il motivo), una per app, con il motivo. Il client le preseleziona nel Wizard
    // dell'istanza del batch, con la versione latest di adesso. Suite: il membro scelto
    // (riga con '#root' nello snapshot), perche' una suite si rilancia dalla sua review.
    relaunchCandidates: function(batch) {
        batch = ('' + (batch || '')).trim();
        if (!batch) { return this._err('bad_request', 'batch required'); }
        if (this.otherInstanceBatch(batch)) { return this._err('bad_request', 'This batch belongs to another instance.'); }
        var gr = new GlideRecord(this.LOG_TABLE);
        gr.addQuery('u_session_id', batch);
        this._whereInstance(gr, this._instanceId());
        gr.addQuery('u_status', 'failed');
        gr.orderBy('u_app_name');
        gr.setLimit(1000);
        gr.query();
        var apps = [], seen = {};
        while (gr.next()) {
            var sid = '' + (gr.getValue('u_store_app_id') || '');
            if (!sid || seen.hasOwnProperty(sid)) { continue; }
            seen[sid] = true;
            apps.push({ sysId: sid, name: '' + (gr.getValue('u_app_name') || ''), scope: '' + (gr.getValue('u_app_scope') || ''),
                        target: '' + (gr.getValue('u_target_version') || ''), reason: ('' + (gr.getValue('u_error_message') || '')).substring(0, 300) });
        }
        var suite = this._suiteOf(batch);
        var out = { batch: batch, apps: apps };
        if (suite) {
            out.suite = { configId: suite.config, name: suite.name, rootScope: this._suiteRootScope(batch) };
        }
        return this._ok(out);
    },

    // Scope del membro scelto di un batch di suite: la riga con '#root' nello snapshot
    // (batch creati dalla Fase 5; i precedenti danno '' e il client apre la suite).
    _suiteRootScope: function(batch) {
        var gr = new GlideRecord(this.LOG_TABLE);
        gr.addQuery('u_session_id', '' + batch);
        gr.addQuery('u_dependency_snapshot', 'CONTAINS', '"#root"');
        gr.setLimit(1);
        gr.query();
        return gr.next() ? '' + (gr.getValue('u_app_scope') || '') : '';
    },

    // _dependencyTreeForBatch — risolve in UNA PASSATA l'albero dei
    // tracker per TUTTE le righe del batch, e restituisce
    // { progressId -> { scope -> nodo } }.
    //
    // Si fa una query per LIVELLO dell'albero, condivisa da tutte le righe:
    // tipicamente 3-4 query in totale. Una BFS per riga, con una GlideRecord per
    // ogni nodo visitato, su un batch di 50 app con alberi di profondita' 3
    // produrrebbe centinaia di query per singolo polling, e il Monitor polla ogni 15s.
    //
    // sys_progress_worker e sys_execution_tracker condividono il sys_id del nodo
    // radice (misurato). Ogni app che GlideAppLoader installa sotto quella radice
    // — la richiesta e le dipendenze che ha dovuto aggiornare — ha un nodo
    // discendente "Installing application <scope>:<version>". Le dipendenze gia'
    // soddisfatte non producono nodi (§6.1): questo mostra cio' che e' realmente
    // avvenuto, non cio' che avevamo previsto con getUpdateImpact.
    // Restituisce { byRoot, truncated }: truncated=true se un livello ha raggiunto
    // il tetto di 5000 nodi (il taglio non e' silenzioso).
    _dependencyTreeForBatch: function(rootIds) {
        var byRoot = {};   // progressId -> { scope -> nodo }
        var res = { byRoot: byRoot, truncated: false };
        if (!rootIds || !rootIds.length) { return res; }

        var roots = [];
        for (var i = 0; i < rootIds.length; i++) {
            var rid = this._sysId(rootIds[i]);
            if (!rid) { continue; }
            byRoot[rid] = {};
            roots.push(rid);
        }
        if (!roots.length) { return res; }

        var re = /^Installing application ([A-Za-z0-9_.]+):(.+)$/;
        // Gli stati del tracker si leggono da sys_choice (_trackerStates), come negli
        // altri moduli: un valore diverso dai default osservati su Brazil non va perso.
        var ts = this._trackerStates();
        var statusOf = { pending: 'queued', running: 'installing', successful: 'complete', failed: 'failed', cancelled: 'cancelled' };

        // Una query per livello: parent IN (tutti i nodi del livello precedente).
        // La lista e' spezzata in blocchi da IN_CHUNK (NPUBase._trackerLevels), per non
        // produrre un unico IN fino a 5000 id. Il tetto di 5000 nodi vale per livello,
        // sommato sui blocchi.
        var lv = this._trackerLevels(roots, { depth: 8, levelCap: 5000, onNode: function(node, rootOf) {
            var m = re.exec(node.name || '');
            if (!m) { return; }
            var depScope = m[1];
            if (byRoot[rootOf][depScope]) { return; }  // primo nodo vince
            byRoot[rootOf][depScope] = {
                scope:   depScope,
                version: m[2],
                status:  statusOf[ts.name['' + parseInt(node.state, 10)]] || 'queued',
                pct:     parseInt(node.percent, 10) || 0
            };
        } });
        res.truncated = lv.truncated;
        return res;
    },

    // _depRowsFor — proietta l'albero risolto sulla singola riga: esclude lo scope
    // dell'app richiesta (non e' una sua dipendenza) e applica lo snapshot delle
    // versioni di partenza.
    //
    // depSnapshotJson: il nome del nodo tracker porta solo la versione
    // TARGET, mai quella di partenza — e quando questo codice gira,
    // sys_store_app.version e' gia' il target, quindi "current" non e'
    // ricostruibile a posteriori. createBatch ne salva uno snapshot pre-install in
    // u_dependency_snapshot; questa e' quella mappa, scope -> versione corrente.
    _depRowsFor: function(tree, progressId, ownScope, depSnapshotJson) {
        var pid = this._sysId(progressId);
        if (!pid || !tree[pid]) { return []; }
        var depCurrent = {};
        if (depSnapshotJson) {
            try { depCurrent = JSON.parse(depSnapshotJson) || {}; } catch (e) { depCurrent = {}; }
        }
        var out = [];
        var found = tree[pid];
        for (var scope in found) {
            if (scope === ownScope) { continue; }
            var n = found[scope];
            out.push({
                scope:   n.scope,
                current: depCurrent[scope] || '',
                version: n.version,
                status:  n.status,
                pct:     n.pct
            });
        }
        return out;
    },

    // Dipendenze fuori dal piano di una riga di suite: scope -> 'da|minimo' (createSuiteBatch).
    _suiteDepsOf: function(json) {
        var m = this._suiteMeta(json), out = [];
        for (var k in m) {
            if (!m.hasOwnProperty(k) || k.charAt(0) === '#') { continue; }
            var parts = ('' + m[k]).split('|');
            out.push({ scope: k, current: parts[0] || '', version: parts[1] || '', status: 'queued', pct: 0, observed: true });
        }
        return out;
    },

    // Nome e stato delle dipendenze osservate, con UNA lettura delle versioni installate:
    // raggiunta la minima -> complete; non raggiunta su una riga finale -> failed.
    _fillSuiteDeps: function(rows) {
        var scopes = [], seen = {}, i, j, d;
        for (i = 0; i < rows.length; i++) {
            var list = rows[i]._suiteDeps || [];
            for (j = 0; j < list.length; j++) { if (!seen.hasOwnProperty(list[j].scope)) { seen[list[j].scope] = true; scopes.push(list[j].scope); } }
        }
        var vs = {};
        if (scopes.length) {
            try { vs = this.adapter.versionsByScope(scopes); }
            catch (e) { gs.warn('[PluginUpdater] batchStatus: the versions of the suite dependencies could not be read: ' + e); vs = null; }
        }
        for (i = 0; i < rows.length; i++) {
            var deps = rows[i]._suiteDeps || [], fin = (rows[i].status === 'complete' || rows[i].status === 'failed' || rows[i].status === 'cancelled');
            for (j = 0; j < deps.length; j++) {
                d = deps[j];
                var v = (vs && vs.hasOwnProperty(d.scope)) ? vs[d.scope] : null;
                d.name = v ? (v.name || d.scope) : d.scope;
                if (vs === null) { d.status = 'queued'; d.installed = ''; }
                else if (v && v.version && (!d.version || this._cmpVer(v.version, d.version) >= 0)) { d.status = 'complete'; d.pct = 100; d.installed = v.version; }
                else { d.status = fin ? 'failed' : 'queued'; d.installed = v ? v.version : ''; }
            }
            rows[i].deps = deps;
            delete rows[i]._suiteDeps;
        }
    },

    // Istantanea di una riga (stringhe JS). E' la base delle scritture condizionate.
    // Booleano di un campo: '1' o 'true' (NULL non e' vero).
    _isTrue: function(v) { v = '' + v; return v === 'true' || v === '1'; },

    snap: function(gr) {
        return {
            id:      '' + gr.getUniqueValue(),
            status:  '' + (gr.getValue('u_status') || 'queued'),
            msg:     '' + (gr.getValue('u_error_message') || ''),
            pid:     this._sysId(gr.getValue('u_progress_id')),
            // Istanza ('' = locale), piano remoto (results.id) e nome dell'app.
            inst:    this._sysId(gr.getValue('u_target_instance')),
            plan:    this._sysId(gr.getValue('u_remote_plan')),
            schedule: this._sysId(gr.getValue('u_schedule')),
            demo:    this._isTrue(gr.getValue('u_load_demo_data')),
            name:    '' + (gr.getValue('u_app_name') || ''),
            appId:   this._sysId(gr.getValue('u_store_app_id')),
            target:  '' + (gr.getValue('u_target_version') || ''),
            batch:   '' + (gr.getValue('u_session_id') || ''),
            started: '' + (gr.getValue('u_started_at') || ''),
            pct:     parseInt(gr.getValue('u_percent_complete'), 10) || 0,
            // Token dell'ultima scrittura condizionata (casRow).
            token:   '' + (gr.getValue('u_cas_token') || '')
        };
    },

    rowSnap: function(logSysId) {
        var gr = new GlideRecord(this.LOG_TABLE);
        return (logSysId && gr.get(logSysId)) ? this.snap(gr) : null;
    },

    // Righe di un batch (o di tutti, batch='') negli stati indicati.
    // Si leggono TUTTE, a pagine da ACTIVE_PAGE per sys_id (ordine stabile anche se
    // le righe vengono scritte durante il giro), fino a ACTIVE_SCAN_CAP con un
    // avviso. Non si ordina per sys_updated_on con un limite: una riga che non
    // cambia non viene riscritta e tiene il sys_updated_on piu' vecchio, quindi
    // oltre il limite le stesse resterebbero in testa e le piu' recenti non
    // verrebbero mai riconciliate. Il tetto in pratica non si raggiunge:
    // createBatch ammette una sola riga attiva per app.
    ACTIVE_PAGE:     500,
    ACTIVE_SCAN_CAP: 10000,

    // Il batch e' di un'istanza diversa da quella in vista? (Un batch ha righe di
    // una sola istanza.) Un batch senza righe non e' di nessuno.
    otherInstanceBatch: function(batch) {
        var gr = new GlideRecord(this.LOG_TABLE);
        gr.addQuery('u_session_id', batch);
        gr.setLimit(1);
        gr.query();
        return gr.next() && this._sysId(gr.getValue('u_target_instance')) !== this._instanceId();
    },

    // Righe attive dell'istanza in vista: le remote le chiude il monitor remoto,
    // mai la console con le proprie versioni.
    activeRows: function(batch, statusCsv, limit) {
        var out = [], cap = limit || this.ACTIVE_SCAN_CAP, last = '', self = this;
        function page(n) {
            var gr = new GlideRecord(self.LOG_TABLE);
            gr.addQuery('u_status', 'IN', statusCsv || self.ACTIVE_STATUSES);
            if (batch) { gr.addQuery('u_session_id', batch); }
            self._whereInstance(gr, self._instanceId());
            if (last) { gr.addQuery('sys_id', '>', last); }
            gr.orderBy('sys_id');
            gr.setLimit(n);
            gr.query();
            return gr;
        }
        while (cap > out.length) {
            var want = Math.min(this.ACTIVE_PAGE, cap - out.length), gr = page(want), got = 0;
            while (gr.next()) { got++; var s = this.snap(gr); last = s.id; out.push(s); }
            if (want > got) { return out; }
        }
        // Tetto raggiunto: si avvisa solo se oltre c'e' davvero un'altra riga.
        if (!page(1).hasNext()) { return out; }
        gs.warn('[PluginUpdater] activeRows: ' + cap + ' active rows read' + (batch ? ' for batch ' + batch : '') +
                ', the cap of one pass: rows beyond it are not checked. More active rows than applications means duplicate active rows.');
        return out;
    },

    // sys_id delle istanze con righe che il monitor remoto deve guardare: attive,
    // oppure fallite con un piano chiuse nelle ultime `hours` ore.
    instancesToCheck: function(hours) {
        var probe = new GlideRecord(this.LOG_TABLE);
        // Una condizione su un campo assente verrebbe ignorata.
        if (!probe.isValidField('u_target_instance') || !probe.isValidField('u_remote_plan')) { return []; }
        var seen = {}, out = [], self = this;
        function collect(ga) {
            ga.addNotNullQuery('u_target_instance');
            ga.groupBy('u_target_instance');
            ga.addAggregate('COUNT');
            ga.query();
            while (ga.next()) {
                var id = self._sysId(ga.getValue('u_target_instance'));
                if (id && !seen.hasOwnProperty(id)) { seen[id] = true; out.push(id); }
            }
        }
        var active = new GlideAggregate(this.LOG_TABLE);
        active.addQuery('u_status', 'IN', this.ACTIVE_STATUSES + ',scheduled');
        collect(active);
        var failed = new GlideAggregate(this.LOG_TABLE);
        failed.addQuery('u_status', 'failed');
        failed.addNotNullQuery('u_remote_plan');
        failed.addQuery('u_completed_at', '>=', gs.hoursAgo(hours));
        collect(failed);
        return out;
    },

    // Righe fallite con un piano, dell'istanza dell'adapter, da riverificare.
    remoteFailedRows: function(hours) {
        var g = new GlideRecord(this.LOG_TABLE);
        g.addQuery('u_status', 'failed');
        g.addNotNullQuery('u_remote_plan');
        g.addNotNullQuery('u_target_version');
        g.addQuery('u_completed_at', '>=', gs.hoursAgo(hours));
        this._whereInstance(g, this._instanceId());
        g.orderByDesc('u_completed_at');
        g.setLimit(600);
        g.query();
        var out = [];
        while (g.next()) { out.push(this.snap(g)); }
        return out;
    },

    pidsOf: function(rows) { var o = []; for (var i = 0; i < rows.length; i++) { if (rows[i].pid) { o.push(rows[i].pid); } } return o; },

    appIdsOf: function(rows) { var o = []; for (var i = 0; i < rows.length; i++) { if (rows[i].appId) { o.push(rows[i].appId); } } return o; },

    // Scrittura condizionata: aggiorna la riga SOLO se stato e
    // messaggio sono ancora quelli letti nell'istantanea. updateMultiple esegue un
    // unico UPDATE con quella condizione, quindi due scrittori concorrenti (job,
    // Refresh now, Cancel queued, browser) non si sovrascrivono a vicenda.
    // Restituisce true solo se e' QUESTA scrittura ad aver aggiornato la riga.
    // Ogni scrittura porta un token unico (u_cas_token) e vince solo chi rilegge il
    // proprio: non basta che la riga riletta porti i valori scritti (se un altro
    // scrittore partito dalla stessa istantanea ha gia' scritto lo stesso esito,
    // l'updateMultiple non tocca nulla ma entrambi risponderebbero true e
    // conterebbero la riga due volte) e non basta sys_mod_count: il perdente
    // rilegge lo stesso +1 scritto dal vincitore.
    // Senza il campo (update set parziale) vale il confronto dei valori scritti:
    // un token scritto su un campo inesistente farebbe fallire ogni scrittura.
    _casTokenOk: function() {
        if (this._casTok === undefined) { this._casTok = new GlideRecord(this.LOG_TABLE).isValidField('u_cas_token'); }
        return this._casTok;
    },

    // _newCasToken e' in NPUBase (condiviso con lo stato della sync).
    // updateMultiple NON aggiorna sys_mod_count ne' sys_updated_on (misurato 2026-12-21):
    // MAX(u_cas_token) e' l'unico aggregato che vede le scritture di casRow e failRows;
    // _pollState lo usa.
    casRow: function(r, set) {
        var tok = this._casTokenOk() ? this._newCasToken() : '';
        var g = new GlideRecord(this.LOG_TABLE);
        g.addQuery('sys_id', r.id);
        g.addQuery('u_status', r.status);
        if (r.msg) { g.addQuery('u_error_message', r.msg); } else { g.addNullQuery('u_error_message'); }
        for (var k in set) { if (set.hasOwnProperty(k)) { g.setValue(k, set[k]); } }
        if (tok) { g.setValue('u_cas_token', tok); }
        g.updateMultiple();
        var after = this.rowSnap(r.id);
        if (!after) { return false; }
        if (tok && after.token !== tok) { return false; }
        var wantStatus = set.hasOwnProperty('u_status') ? '' + set.u_status : r.status;
        if (after.status !== wantStatus) { return false; }
        if (set.hasOwnProperty('u_error_message') && after.msg !== ('' + set.u_error_message).substring(0, 1000)) { return false; }
        if (set.hasOwnProperty('u_progress_id') && after.pid !== this._sysId(set.u_progress_id)) { return false; }
        return true;
    },

    // La scrittura cambierebbe qualcosa? (niente update a vuoto ogni minuto)
    differs: function(r, set) {
        for (var k in set) {
            if (!set.hasOwnProperty(k)) { continue; }
            if (k === 'u_status') { if (r.status !== '' + set[k]) { return true; } }
            else if (k === 'u_percent_complete') { if (r.pct !== (parseInt(set[k], 10) || 0)) { return true; } }
            else if (k === 'u_error_message') { if (r.msg !== '' + set[k]) { return true; } }
            else { return true; }
        }
        return false;
    },

    isClaim: function(msg) { return ('' + (msg || '')).indexOf(this.CLAIM_PREFIX) === 0; },

    claimTimeMs: function(msg) {
        if (!this.isClaim(msg)) { return 0; }
        var m = ('' + msg).substring(this.CLAIM_PREFIX.length).match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
        return m ? new GlideDateTime(m[1]).getNumericValue() : 0;
    },

    claimFresh: function(msg, nowMs) {
        var t = this.claimTimeMs(msg);
        return !!t && (nowMs - t) < this.CLAIM_TTL_MS;
    },

    // -----------------------------------------------------------------------
    // claimRow — param: log_sys_id. Il browser lo chiama subito
    // prima di ogni POST CICD: porta la riga da "in attesa" a "in lancio" in modo
    // atomico e rifiuta se la riga non e' piu' lanciabile (annullata da Cancel
    // queued, gia' lanciata, gia' finale). Il client salta le righe rifiutate.
    // -----------------------------------------------------------------------
    claimRow: function(logSysId) {
        var id = this._sysId(logSysId);
        if (!id) { return this._err('bad_request', 'valid log_sys_id required'); }
        var r = this.rowSnap(id);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.inst) { return this._remoteRow(); }
        if (this._suiteOf(r.batch)) { return this._suiteRowRefused(); }
        if (r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        // Con un piano l'installazione l'ha gia' avviata una schedulazione.
        if (r.pid || r.plan) { return this._err('conflict', 'already launched', { reason: 'already launched', status: r.status }); }
        if (this.isClaim(r.msg)) { return this._err('conflict', 'already claimed', { reason: 'already claimed', status: r.status }); }
        if (!this._claim(r)) {
            var now = this.rowSnap(id);
            return this._err('conflict', 'status changed', { reason: 'status changed', status: now ? now.status : '' });
        }
        return this._ok({ claimed: true });
    },

    _claim: function(r) {
        return this.casRow(r, { u_error_message: this.CLAIM_PREFIX + new GlideDateTime().getValue() + ' UTC' });
    },

    // I metodi del lancio locale non toccano le righe di un'altra istanza.
    _remoteRow: function() { return this._err('bad_request', 'This row belongs to a remote instance.'); },

    // =======================================================================
    // Lancio remoto (R7): la POST la fa il server della console, una per riga e
    // una sola volta. Il 200 significa "inviata", mai "installata": un pacchetto
    // rifiutato risponde 200 e il piano diventa Invalid dopo (spec §9 V7). La riga
    // resta 'queued' con il piano in u_remote_plan; l'esito e' del monitor remoto.
    // =======================================================================
    LAUNCH_MARKER: 'npu:',
    POST_TIMEOUT_MS: 30000,
    // Stati HTTP con cui il target ha sicuramente rifiutato la richiesta. Ogni
    // altro esito non riuscito (timeout, rete, 5xx, risposta illeggibile) e'
    // incerto: la richiesta puo' essere partita.
    REJECTED_HTTP: { '400': true, '401': true, '403': true, '404': true, '405': true, '409': true, '429': true },
    UNSENT_CODES: { bad_request: true, not_found: true, refused: true, auth: true },

    launchRemote: function(logSysId) {
        var inst = this._instanceId();
        if (!inst) { return this._err('bad_request', 'Select a remote instance.'); }
        var id = this._sysId(logSysId);
        if (!id) { return this._err('bad_request', 'valid log_sys_id required'); }
        var r = this.rowSnap(id);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.inst !== inst) { return this._err('bad_request', 'This row does not belong to the selected instance.'); }
        if (this._suiteOf(r.batch)) { return this._suiteRowRefused(); }
        if (r.plan || r.pid) { return this._err('conflict', 'already launched', { reason: 'already launched', status: r.status }); }
        if (r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        // Riga gia' reclamata (risposta persa, altra scheda): si cerca il piano
        // sul target, la POST non si ripete mai.
        if (this.isClaim(r.msg)) { return this._recoverLaunch(r); }
        if (!r.appId || !r.target) { return this._err('bad_request', 'The row has no application or target version.'); }
        if (!this._claim(r)) {
            var changed = this.rowSnap(id);
            return this._err('conflict', 'status changed', { reason: 'status changed', status: changed ? changed.status : '' });
        }
        r = this.rowSnap(id);
        if (this._launchedElsewhere(r)) {
            return this._failRemote(r, 'Not launched: this application is already being installed on the instance by another batch.',
                                    'conflict', { launched: false, reason: 'already being installed' });
        }
        var res = this.adapter.installBatch(this._installBody(r), this.POST_TIMEOUT_MS);
        if (res.ok) {
            var links = (res.data && res.data.result) ? res.data.result.links : null;
            var planId = this._sysId(links && links.results ? links.results.id : '');
            var progressId = this._sysId(links && links.progress ? links.progress.id : '');
            if (planId) { return this._attachPlan(r, planId, progressId, false); }
        } else if (this.REJECTED_HTTP.hasOwnProperty('' + res.status) || (!res.status && this.UNSENT_CODES.hasOwnProperty(res.code))) {
            var msg = res.status ? 'The remote instance refused the install request (HTTP ' + res.status + ').'
                                 : 'Not launched: the install request could not be sent to the remote instance.';
            return this._failRemote(r, msg, 'error', { launched: false, reason: res.code, status: res.status }, res.error);
        }
        gs.warn('[PluginUpdater] launchRemote: row ' + id + ' not confirmed (' + res.code + ', HTTP ' + res.status + ')');
        return this._recoverLaunch(r);
    },

    // Nome, note e un solo pacchetto (D15, R11). Il marcatore nelle note e' cio'
    // che ritrova il piano quando la risposta si perde.
    _installBody: function(r) {
        var notes = 'Launched by ' + gs.getUserName() + ' from ' + gs.getProperty('instance_name', 'the console') +
                    ' via Now Plugin Updater [' + this.LAUNCH_MARKER + r.id + ']';
        return {
            name:  ('Now Plugin Updater: ' + r.name).substring(0, 100),
            notes: notes,
            packages: [{ id: r.appId, type: 'application', requested_version: r.target, load_demo_data: !!r.demo, notes: notes }]
        };
    },

    // Un'altra riga attiva della stessa app sulla stessa istanza gia' reclamata o
    // lanciata. Se due lanci si vedono a vicenda falliscono entrambi: meglio
    // nessuna POST che due.
    _launchedElsewhere: function(r) {
        var g = new GlideRecord(this.LOG_TABLE);
        g.addQuery('u_store_app_id', r.appId);
        g.addQuery('u_status', 'IN', this.ACTIVE_STATUSES);
        g.addQuery('sys_id', '!=', r.id);
        this._whereInstance(g, r.inst);
        g.setLimit(50);
        g.query();
        while (g.next()) {
            var o = this.snap(g);
            if (o.plan || o.pid || this.isClaim(o.msg)) { return true; }
        }
        return false;
    },

    _recoverLaunch: function(r) {
        var planId = '';
        try { planId = this._sysId(this.adapter.findInstallPlan(this.LAUNCH_MARKER + r.id)); }
        catch (e) { gs.warn('[PluginUpdater] launchRemote: the install plan of row ' + r.id + ' could not be searched: ' + e); }
        if (planId) { return this._attachPlan(r, planId, '', true); }
        return this._err('error', 'The install request may have reached the remote instance but it could not be confirmed. It is not sent again.',
                         { launched: null, unverified: true });
    },

    // Collega il piano alla riga. Il piano esiste comunque: la risposta e'
    // launched:true anche se la riga nel frattempo e' cambiata (attached:false).
    _attachPlan: function(r, planId, progressId, recovered) {
        var set = { u_remote_plan: planId, u_error_message: '' };
        if (progressId) { set.u_progress_id = progressId; }
        var attached = this.casRow(r, set);
        if (!attached) {
            // Un recupero concorrente puo' aver collegato lo stesso piano.
            var now = this.rowSnap(r.id);
            attached = !!now && now.plan === planId;
            if (attached && progressId && !now.pid) { this.casRow(now, { u_progress_id: progressId }); }
        }
        if (!attached) { gs.warn('[PluginUpdater] launchRemote: row ' + r.id + ' changed, plan ' + planId + ' not linked'); }
        return this._ok({ launched: true, planId: planId, attached: attached, recovered: recovered });
    },

    // Il testo salvato nel log lo compone il server; quello del target torna solo
    // nella risposta (gia' ripulito da NPURemote).
    _failRemote: function(r, message, code, data, detail) {
        if (this.casRow(r, { u_status: 'failed', u_error_message: message, u_percent_complete: 100, u_completed_at: new GlideDateTime() })) {
            this.refreshBatch(r.batch);
        }
        return this._err(code, detail ? message + ' ' + detail : message, data);
    },

    // =======================================================================
    // Suite (SU2, PG5, 4.7c): un piano = un batch = una riga per pacchetto, lanciato
    // con UNA POST app/batch/install (decisioni C, M). Le righe di una suite non si
    // lanciano mai da sole: claimRow, launchRemote, findLaunch e attachPlan le
    // rifiutano. Il marcatore nelle note e' la chiave del batch.
    // Locale (decisione A): claimSuite -> POST dal browser con il corpo del server ->
    // attachSuitePlan (findSuiteLaunch se la risposta si perde). Remoto: launchSuite.
    // Posizione nel piano, nota del pacchetto e nome del piano stanno nello snapshot
    // della riga (chiavi '#pos', '#note', '#plan'; le altre chiavi sono le
    // dipendenze fuori dal piano, scope -> 'da|minimo').
    // =======================================================================
    SUITE_ROW_CAP: 100,
    SUITE_GC_PREFIX: 'gc_id:',

    // Batch di suite creato e mai lanciato: tutte le righe in attesa, senza piano,
    // worker o claim. Il Monitor offre il lancio solo in questo caso (4.8): una riga
    // gia' lanciata e' 'queued' anche lei e dal solo stato non si distingue.
    _suiteNotLaunched: function(batch) {
        var rows = this._suiteRows(batch);
        if (!rows.length) { return false; }
        var st = this._suiteState(rows);
        return !st.err && !st.claimed;
    },

    // { config, name } del batch di suite, o null.
    _suiteOf: function(batch) {
        if (!batch || !this._batchTableOk()) { return null; }
        var b = new GlideRecord(this.BATCH_TABLE);
        if (!b.isValidField('u_suite_config')) { return null; }
        b.addQuery('u_batch_id', '' + batch);
        b.setLimit(1);
        b.query();
        if (!b.next()) { return null; }
        var c = this._sysId(b.getValue('u_suite_config'));
        return c ? { config: c, name: '' + (b.getValue('u_suite_name') || '') } : null;
    },

    _suiteRowRefused: function() {
        return this._err('bad_request', 'This row is part of a suite update: it is launched only with the whole suite plan.');
    },

    // Chiavi dei batch di suite fra quelle indicate (una query).
    suiteBatchSet: function(keys) {
        var out = {};
        if (!keys || !keys.length || !this._batchTableOk()) { return out; }
        var b = new GlideRecord(this.BATCH_TABLE);
        if (!b.isValidField('u_suite_config')) { return out; }
        b.addQuery('u_batch_id', 'IN', keys.join(','));
        b.addNotNullQuery('u_suite_config');
        b.query();
        while (b.next()) { out['' + b.getValue('u_batch_id')] = true; }
        return out;
    },

    suiteMarker: function(batch) { return this.LAUNCH_MARKER + batch; },

    _suiteMeta: function(json) {
        var m = {};
        try { m = JSON.parse(json || '{}') || {}; } catch (e) { m = {}; }
        return (m && typeof m === 'object') ? m : {};
    },

    // Righe del batch sull'istanza in vista, nell'ordine del piano.
    _suiteRows: function(batch) {
        var g = new GlideRecord(this.LOG_TABLE);
        g.addQuery('u_session_id', '' + batch);
        this._whereInstance(g, this._instanceId());
        g.setLimit(this.SUITE_ROW_CAP);
        g.query();
        var out = [];
        while (g.next()) {
            var r = this.snap(g), meta = this._suiteMeta(g.getValue('u_dependency_snapshot'));
            r.pos = parseInt(meta['#pos'], 10);
            if (isNaN(r.pos)) { r.pos = 999; }
            r.note = '' + (meta['#note'] || '');
            r.planName = '' + (meta['#plan'] || '');
            out.push(r);
        }
        out.sort(function(a, b) { return a.pos - b.pos; });
        return out;
    },

    _suiteCheck: function(batchIn) {
        var batch = ('' + (batchIn || '')).trim();
        if (!/^[A-Za-z0-9_]{3,40}$/.test(batch)) { return { err: this._err('bad_request', 'valid batch required') }; }
        var suite = this._suiteOf(batch);
        if (!suite) { return { err: this._err('bad_request', 'This batch is not a suite update.') }; }
        var rows = this._suiteRows(batch);
        if (!rows.length) { return { err: this._err('not_found', 'The suite batch has no rows on this instance.') }; }
        return { batch: batch, suite: suite, rows: rows };
    },

    // Corpo di app/batch/install: nome del piano, note 'gc_id:<config>' poi il testo
    // R11 col marcatore (decisione Q), pacchetti nell'ordine del piano con la nota
    // della piattaforma, mai demo data (O).
    _suiteBody: function(batch, suite, rows) {
        var text = 'Launched by ' + gs.getUserName() + ' from ' + gs.getProperty('instance_name', 'the console') +
                   ' via Now Plugin Updater [' + this.suiteMarker(batch) + ']';
        var pk = [];
        for (var i = 0; i < rows.length; i++) {
            pk.push({ id: rows[i].appId, type: 'application', requested_version: rows[i].target, load_demo_data: false,
                      notes: rows[i].note || text });
        }
        var name = (rows.length && rows[0].planName) ? rows[0].planName : 'Now Plugin Updater: ' + (suite.name || 'suite update');
        return { name: name.substring(0, 100), notes: this.SUITE_GC_PREFIX + suite.config + '\n' + text, packages: pk };
    },

    // Prima i controlli su tutte le righe; se una sola non si puo' lanciare, nessuna.
    _suiteState: function(rows) {
        var claimed = 0;
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].plan || rows[i].pid) { return { err: this._err('conflict', 'already launched', { reason: 'already launched', status: rows[i].status }) }; }
            if (rows[i].status !== 'queued') { return { err: this._err('conflict', 'status changed', { reason: 'status changed', status: rows[i].status }) }; }
            if (this.isClaim(rows[i].msg)) { claimed++; }
        }
        return { claimed: claimed };
    },

    // Claim di tutte le righe; se uno fallisce si tolgono quelli gia' presi.
    _claimAll: function(rows) {
        var done = [];
        for (var i = 0; i < rows.length; i++) {
            var now = this._claim(rows[i]) ? this.rowSnap(rows[i].id) : null;
            if (!now) { this._unclaim(done); return false; }
            now.pos = rows[i].pos; now.note = rows[i].note; now.planName = rows[i].planName;
            rows[i] = now;
            done.push(now);
        }
        return true;
    },

    _unclaim: function(list) {
        for (var i = 0; i < list.length; i++) {
            if (this.isClaim(list[i].msg)) { this.casRow(list[i], { u_error_message: '' }); }
        }
    },

    _busyElsewhere: function(rows) {
        for (var i = 0; i < rows.length; i++) { if (this._launchedElsewhere(rows[i])) { return true; } }
        return false;
    },

    // Collega il piano a ogni riga; numero di righe collegate.
    _attachAll: function(rows, planId, progressId, recovered) {
        var n = 0;
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].plan === planId) { n++; continue; }
            var res = this._attachPlan(rows[i], planId, progressId, recovered);
            if (res.data && res.data.attached) { n++; }
        }
        return n;
    },

    _failAll: function(rows, message) {
        var touched = false;
        for (var i = 0; i < rows.length; i++) {
            if (this.casRow(rows[i], { u_status: 'failed', u_error_message: message, u_percent_complete: 100, u_completed_at: new GlideDateTime() })) { touched = true; }
        }
        if (touched && rows.length) { this.refreshBatch(rows[0].batch); }
    },

    _recoverSuite: function(c, rows) {
        rows = rows || c.rows;
        var planId = '';
        try { planId = this._sysId(this.adapter.findInstallPlan(this.suiteMarker(c.batch))); }
        catch (e) { gs.warn('[PluginUpdater] launchSuite: the install plan of batch ' + c.batch + ' could not be searched: ' + e); }
        if (planId) {
            return this._ok({ launched: true, planId: planId, attached: this._attachAll(rows, planId, '', true), rows: rows.length, recovered: true });
        }
        return this._err('error', 'The install request may have reached the remote instance but it could not be confirmed. It is not sent again.',
                         { launched: null, unverified: true });
    },

    // launchSuite — remoto: UNA POST per l'intero piano, mai ripetuta.
    launchSuite: function(batchIn) {
        if (!this._instanceId()) { return this._err('bad_request', 'Select a remote instance.'); }
        var c = this._suiteCheck(batchIn);
        if (c.err) { return c.err; }
        var st = this._suiteState(c.rows);
        if (st.err) { return st.err; }
        // Righe gia' reclamate (risposta persa, altra scheda): si cerca, non si ripete.
        if (st.claimed) { return this._recoverSuite(c); }
        var rows = c.rows;
        if (!this._claimAll(rows)) { return this._err('conflict', 'status changed', { reason: 'status changed' }); }
        if (this._busyElsewhere(rows)) {
            var busyMsg = 'Not launched: an application of this suite plan is already being installed on the instance by another batch.';
            this._failAll(rows, busyMsg);
            return this._err('conflict', busyMsg, { launched: false, reason: 'already being installed' });
        }
        var res = this.adapter.installBatch(this._suiteBody(c.batch, c.suite, rows), this.POST_TIMEOUT_MS);
        if (res.ok) {
            var links = (res.data && res.data.result) ? res.data.result.links : null;
            var planId = this._sysId(links && links.results ? links.results.id : '');
            var progressId = this._sysId(links && links.progress ? links.progress.id : '');
            if (planId) {
                return this._ok({ launched: true, planId: planId, attached: this._attachAll(rows, planId, progressId, false), rows: rows.length, recovered: false });
            }
        } else if (this.REJECTED_HTTP.hasOwnProperty('' + res.status) || (!res.status && this.UNSENT_CODES.hasOwnProperty(res.code))) {
            var msg = res.status ? 'The remote instance refused the install request (HTTP ' + res.status + ').'
                                 : 'Not launched: the install request could not be sent to the remote instance.';
            this._failAll(rows, msg);
            return this._err('error', res.error ? msg + ' ' + res.error : msg, { launched: false, reason: res.code, status: res.status });
        }
        gs.warn('[PluginUpdater] launchSuite: batch ' + c.batch + ' not confirmed (' + res.code + ', HTTP ' + res.status + ')');
        return this._recoverSuite(c, rows);
    },

    // claimSuite — locale: reclama tutte le righe e restituisce il corpo che il
    // browser invia a app/batch/install.
    claimSuite: function(batchIn) {
        if (this._instanceId()) { return this._remoteRow(); }
        var c = this._suiteCheck(batchIn);
        if (c.err) { return c.err; }
        var st = this._suiteState(c.rows);
        if (st.err) { return st.err; }
        if (st.claimed) { return this._err('conflict', 'already claimed', { reason: 'already claimed' }); }
        var rows = c.rows;
        if (!this._claimAll(rows)) { return this._err('conflict', 'status changed', { reason: 'status changed' }); }
        if (this._busyElsewhere(rows)) {
            this._unclaim(rows);
            return this._err('conflict', 'An application of this suite plan is already being installed by another batch.', { reason: 'already being installed' });
        }
        return this._ok({ claimed: rows.length, body: this._suiteBody(c.batch, c.suite, rows) });
    },

    // attachSuitePlan — locale: il piano della POST del browser su tutte le righe.
    // Nessun progress id: le righe si giudicano dal piano e dalla versione installata.
    attachSuitePlan: function(batchIn, planIdIn) {
        if (this._instanceId()) { return this._remoteRow(); }
        var planId = this._sysId(planIdIn);
        if (!planId) { return this._err('bad_request', 'valid plan_id required'); }
        var c = this._suiteCheck(batchIn);
        if (c.err) { return c.err; }
        for (var i = 0; i < c.rows.length; i++) {
            var r = c.rows[i];
            if (r.pid || (r.plan && r.plan !== planId)) { return this._err('conflict', 'different plan', { reason: 'different plan', status: r.status }); }
            if (!r.plan && r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        }
        return this._ok({ attached: this._attachAll(c.rows, planId, '', false), rows: c.rows.length });
    },

    // findSuiteLaunch — locale: risposta persa nel browser, il piano si cerca col
    // marcatore. Senza claim non si cerca (unknown, come findLaunch).
    findSuiteLaunch: function(batchIn) {
        if (this._instanceId()) { return this._remoteRow(); }
        var c = this._suiteCheck(batchIn);
        if (c.err) { return c.err; }
        var claimed = false;
        for (var i = 0; i < c.rows.length; i++) {
            if (c.rows[i].plan) { return this._ok({ found: true, planId: c.rows[i].plan }); }
            if (this.claimTimeMs(c.rows[i].msg)) { claimed = true; }
        }
        if (!claimed) { return this._ok({ found: false, unknown: true, reason: 'not claimed' }); }
        var planId = '';
        try { planId = this._sysId(this.adapter.findInstallPlan(this.suiteMarker(c.batch))); }
        catch (e) {
            gs.warn('[PluginUpdater] findSuiteLaunch: the install plan of batch ' + c.batch + ' could not be searched: ' + e);
            return this._ok({ found: false, unknown: true });
        }
        if (!planId) { return this._ok({ found: false }); }
        return this._ok({ found: true, planId: planId, attached: this._attachAll(c.rows, planId, '', true) });
    },

    // -----------------------------------------------------------------------
    // findLaunch — param: log_sys_id. Dopo un errore di rete sulla
    // POST il browser non sa se la piattaforma ha accodato l'install (risposta
    // persa). Prima di riprovare chiede qui: se la riga ha gia' un progress id, o
    // se esiste un'operazione di install radice per la stessa app creata dopo il
    // claim (sys_execution_tracker, type sys.applifecycle.operation, creata alla
    // POST — verificato su Brazil Patch 2), la registra sulla riga e risponde
    // found:true, e il browser NON ripete la POST.
    // -----------------------------------------------------------------------
    findLaunch: function(logSysId) {
        var id = this._sysId(logSysId);
        if (!id) { return this._err('bad_request', 'valid log_sys_id required'); }
        var r = this.rowSnap(id);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.inst) { return this._remoteRow(); }
        if (this._suiteOf(r.batch)) { return this._suiteRowRefused(); }
        if (r.pid) { return this._ok({ found: true, progressId: r.pid, status: r.status }); }
        if (r.demo) { return this._findDemoLaunch(r); }
        if (!r.appId) { return this._ok({ found: false }); }
        // Senza claim non si cerca: una ricerca basata su u_started_at potrebbe
        // agganciare l'install di un altro admin (Application Manager). Ogni POST del
        // browser e' preceduta da claimRow: una riga senza claim e senza pid non e'
        // in lancio da questo browser. unknown:true, non found:false: con found:false
        // il client ripeterebbe la POST (afterLostResponse -> retryOrFail).
        var claimMs = this.claimTimeMs(r.msg);
        if (!claimMs) { return this._ok({ found: false, unknown: true, reason: 'not claimed' }); }
        // Stessa ricerca di NPUReconciler._ownsInstall (NPUBase._findRootOperation).
        var op = this._findRootOperation(r.appId, claimMs);
        if (!op.available) { return this._ok({ found: false, unknown: true }); }
        if (!op.id) { return this._ok({ found: false }); }
        // L'esito della scrittura conta: la risposta e' found:true anche se il CAS
        // fallisce, perche' l'operazione esiste comunque (la POST non va ripetuta),
        // ma la riga e' collegata solo se rileggendola porta quel pid.
        var attached = false, now = r;
        if (r.status === 'queued') {
            attached = this.casRow(r, { u_progress_id: op.id, u_error_message: '' });
        }
        if (!attached) {
            now = this.rowSnap(id) || r;
            attached = (now.pid === op.id);
        }
        if (attached) {
            gs.info('[PluginUpdater] findLaunch: row ' + id + ' matched operation ' + op.id + ' (response lost in the browser)');
        } else {
            gs.warn('[PluginUpdater] findLaunch: row ' + id + ' matched operation ' + op.id + ' but the row changed (status ' +
                    now.status + '): not linked');
        }
        return this._ok({ found: true, progressId: op.id, attached: attached, status: now.status });
    },

    // Riga locale con demo data (lanciata con batch/install): il piano si ritrova
    // dal marcatore nelle note. Senza claim non si cerca (come findLaunch).
    _findDemoLaunch: function(r) {
        if (r.plan) { return this._ok({ found: true, planId: r.plan, status: r.status }); }
        if (!this.claimTimeMs(r.msg)) { return this._ok({ found: false, unknown: true, reason: 'not claimed' }); }
        var planId = '';
        try { planId = this._sysId(this.adapter.findInstallPlan(this.LAUNCH_MARKER + r.id)); }
        catch (e) {
            gs.warn('[PluginUpdater] findLaunch: the install plan of row ' + r.id + ' could not be searched: ' + e);
            return this._ok({ found: false, unknown: true });
        }
        if (!planId) { return this._ok({ found: false }); }
        var res = this._attachPlan(r, planId, '', true);
        gs.info('[PluginUpdater] findLaunch: row ' + r.id + ' matched install plan ' + planId + ' (response lost in the browser)');
        return this._ok({ found: true, planId: planId, attached: !!(res.data && res.data.attached), status: r.status });
    },

    // attachPlan — solo locale, solo righe con demo data: registra sulla riga il
    // piano di batch/install lanciato dal browser. La riga si giudica poi come una
    // schedulazione partita (stato del piano + versione installata), senza worker.
    attachPlan: function(logSysIdIn, planIdIn) {
        var logSysId = this._sysId(logSysIdIn), planId = this._sysId(planIdIn);
        if (!logSysId) { return this._err('bad_request', 'valid log_sys_id required'); }
        if (!planId) { return this._err('bad_request', 'valid plan_id required'); }
        var r = this.rowSnap(logSysId);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.inst) { return this._remoteRow(); }
        if (this._suiteOf(r.batch)) { return this._suiteRowRefused(); }
        if (!r.demo) { return this._err('bad_request', 'This row does not load demo data.'); }
        if (r.plan === planId) { return this._ok({ status: r.status }); }
        if (r.plan || r.pid) { return this._err('conflict', 'different plan', { reason: 'different plan', status: r.status }); }
        if (r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        var res = this._attachPlan(r, planId, '', false);
        if (res.data && res.data.attached) { return this._ok({ status: r.status }); }
        var now = this.rowSnap(logSysId);
        return this._err('conflict', 'status changed', { reason: 'status changed', status: now ? now.status : '' });
    },

    // attachWorker — UPDATE ONLY: registra il worker sulla riga di log.
    //
    // Lo stato viene riportato a 'queued' SOLO se la riga e' ancora in attesa: se il
    // monitor job (che gira ogni minuto) girasse fra la POST CICD e questa chiamata,
    // una riga gia' 'complete' o 'failed' tornerebbe 'queued', il batch non
    // chiuderebbe mai e la riga riapparirebbe in coda dopo essere finita.
    // Toglie anche il claim di lancio: la riga ora ha un worker.
    attachWorker: function(logSysIdIn, progressIdIn) {
        var logSysId = this._sysId(logSysIdIn);
        var pid      = this._sysId(progressIdIn);
        if (!logSysId) { return this._err('bad_request', 'valid log_sys_id required'); }
        // Un pid vuoto o non valido non viene scritto: cancellerebbe un pid gia'
        // presente (per esempio trovato da findLaunch) e toglierebbe il claim, e dopo
        // 60 minuti la riga fallirebbe come "never launched".
        if (!pid) { return this._err('bad_request', 'valid progress_id required'); }
        var r = this.rowSnap(logSysId);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.inst) { return this._remoteRow(); }
        if (r.pid && r.pid !== pid) {
            gs.warn('[PluginUpdater] attachWorker: riga ' + logSysId + ' ha gia\' il worker ' + r.pid +
                    ', ' + pid + ' rifiutato');
            return this._err('conflict', 'different worker', { reason: 'different worker', status: r.status });
        }

        // Scrittura condizionata (casRow), come il resto del percorso di lancio.
        var set = { u_progress_id: pid };
        if (r.status === 'queued' || r.status === 'in_progress') {
            set.u_status = 'queued';
            if (this.isClaim(r.msg)) { set.u_error_message = ''; }
        } else {
            gs.info('[PluginUpdater] attachWorker: riga ' + logSysId + ' gia\' in stato "' +
                    r.status + '", stato preservato (worker registrato comunque)');
        }
        if (r.pid === pid && !set.hasOwnProperty('u_error_message') && set.u_status === r.status) {
            return this._ok({ status: r.status });   // niente da cambiare
        }
        if (!this.casRow(r, set)) {
            var now = this.rowSnap(logSysId);
            return this._err('conflict', 'status changed', { reason: 'status changed', status: now ? now.status : '' });
        }
        return this._ok({ status: '' + (set.u_status || r.status) });
    },

    // Il client invia un codice motivo (e lo stato HTTP) e il server compone il
    // testo che finisce nel log persistente: nessun testo del browser (ne' della risposta
    // della piattaforma) viene salvato. Codice sconosciuto = '' (il chiamante risponde
    // bad_request). Lo stato HTTP e' accettato solo come intero 100-599.
    FAIL_REASONS: {
        launch_timeout:         'The install took too long to launch (no answer within 120 seconds).',
        reserve_failed:         'The row could not be reserved for launch.',
        no_progress_id:         'The install was accepted but no progress ID was returned, so it cannot be tracked.',
        no_plan_id:             'The install was accepted but no install plan was returned, so it cannot be tracked.',
        http_rejected:          'The platform rejected the install request{status}.',
        retries_exhausted:      'The platform kept rejecting the install request after 8 retries{status}.',
        unverified_after_error: 'The install request failed and it could not be checked whether the install was accepted. If it was, its row turns Complete by itself.',
        launch_failed:          'Failed to launch.',
        session_expired:        'Not launched: the session expired during the launch.',
        batch_timeout:          'Not launched: the server took too long to create the batch. Launch the application again.'
    },

    failMessage: function(reason, httpStatus) {
        var key = ('' + (reason || '')).replace(/[^a-z_]/g, '');
        if (key !== ('' + (reason || '')) || !this.FAIL_REASONS.hasOwnProperty(key)) { return ''; }
        var raw = ('' + (httpStatus || '')).trim();
        var n = /^\d{3}$/.test(raw) ? parseInt(raw, 10) : 0;
        var st = (n >= 100 && n <= 599) ? (' (HTTP ' + n + ')') : '';
        return this.FAIL_REASONS[key].replace('{status}', st).substring(0, 1000);
    },

    // failRow — UPDATE ONLY: segna 'failed' una riga il cui lancio e' fallito.
    // Scrive SOLO se la riga e' ancora 'queued' (anche con il claim di lancio): non
    // sovrascrive uno stato finale, per esempio 'complete'.
    failRow: function(logSysIdIn, reason, httpStatus) {
        var logSysId = this._sysId(logSysIdIn);
        var msg = this.failMessage(reason, httpStatus);
        if (!msg) { return this._err('bad_request', 'unknown reason code'); }
        if (!logSysId) { return this._err('bad_request', 'valid log_sys_id required'); }
        var r = this.rowSnap(logSysId);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.inst) { return this._remoteRow(); }
        if (r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        if (!this.casRow(r, { u_status: 'failed', u_error_message: msg, u_percent_complete: 100, u_completed_at: new GlideDateTime() })) {
            var now = this.rowSnap(logSysId);
            return this._err('conflict', 'status changed', { reason: 'status changed', status: now ? now.status : '' });
        }
        this.refreshBatch(r.batch);
        return this._ok({ failed: true });
    },

    // failRows — log_sys_ids (CSV), message. Sessione scaduta
    // durante il lancio: il browser si ferma e segna in UNA chiamata le righe non
    // lanciate. Tocca solo righe 'queued' senza progress id.
    failRows: function(idsCsv, reason, httpStatus) {
        var raw = ('' + (idsCsv || '')).split(',');
        var msg = this.failMessage(reason, httpStatus);
        if (!msg) { return this._err('bad_request', 'unknown reason code'); }
        // Remoto: solo righe mai lanciate di questa istanza, per un lancio che il
        // browser ha interrotto. Le altre le giudica il monitor remoto.
        var inst = this._instanceId();
        if (inst && reason !== 'batch_timeout' && reason !== 'session_expired') { return this._err('bad_request', 'This reason does not apply to a remote instance.'); }
        var ids = [];
        for (var i = 0; i < raw.length && ids.length < 1000; i++) { var v = this._sysId(raw[i]); if (v) { ids.push(v); } }
        if (!ids.length) { return this._ok({ failed: 0, skipped: 0 }); }
        var gr = new GlideRecord(this.LOG_TABLE);
        gr.addQuery('sys_id', 'IN', ids.join(','));
        gr.setLimit(1000);
        gr.query();
        var rows = [];
        while (gr.next()) { rows.push(this.snap(gr)); }
        var failed = 0, skipped = ids.length - rows.length, touched = {};
        // Le righe in attesa SENZA messaggio (il caso normale: sessione scaduta prima
        // del claim) sono scritte in un solo updateMultiple per blocco (non uno e una
        // rilettura per riga, fino a 1000 righe), con la stessa condizione del CAS per
        // riga (queued, nessun pid, messaggio vuoto) e un unico token: i vincitori
        // sono le righe che rileggono quel token. Le righe con un messaggio (claim
        // di lancio) restano sul CAS per riga, perche' un claim scritto dopo
        // l'istantanea deve far perdere la scrittura. Senza u_cas_token: per riga.
        var bulk = [], single = [];
        for (var j = 0; j < rows.length; j++) {
            var r = rows[j];
            if (r.status !== 'queued' || r.pid || r.inst !== inst || (inst && (r.plan || r.msg))) { skipped++; continue; }
            if (!r.msg && this._casTokenOk()) { bulk.push(r.id); } else { single.push(r); }
        }
        if (bulk.length) {
            var tok = this._newCasToken(), when = new GlideDateTime();
            for (var c = 0; c < bulk.length; c += this.IN_CHUNK) {
                var u = new GlideRecord(this.LOG_TABLE);
                u.addQuery('sys_id', 'IN', bulk.slice(c, c + this.IN_CHUNK).join(','));
                u.addQuery('u_status', 'queued');
                u.addNullQuery('u_progress_id');
                u.addNullQuery('u_error_message');
                // Un lancio concorrente lascia il messaggio vuoto e scrive il piano.
                if (inst) { u.addNullQuery('u_remote_plan'); }
                u.setValue('u_status', 'failed');
                u.setValue('u_error_message', msg);
                u.setValue('u_percent_complete', 100);
                u.setValue('u_completed_at', when);
                u.setValue('u_cas_token', tok);
                u.updateMultiple();
            }
            var won = 0, w = new GlideRecord(this.LOG_TABLE);
            w.addQuery('u_cas_token', tok);
            w.setLimit(bulk.length);
            w.query();
            while (w.next()) { won++; touched['' + w.getValue('u_session_id')] = true; }
            failed += won;
            skipped += bulk.length - won;
        }
        for (var s = 0; s < single.length; s++) {
            var r1 = single[s];
            if (this.casRow(r1, { u_status: 'failed', u_error_message: msg, u_percent_complete: 100, u_completed_at: new GlideDateTime() })) { failed++; touched[r1.batch] = true; }
            else { skipped++; }
        }
        this.refreshBatches(touched);
        gs.info('[PluginUpdater] failRows by=' + gs.getUserName() + ' failed=' + failed + ' skipped=' + skipped);
        return this._ok({ failed: failed, skipped: skipped });
    },

    // =======================================================================
    // Tabella dei batch u_plugin_updater_batch (spec v2 §6, decisione O1)
    //
    // Un record per batch, chiave u_batch_id = u_session_id delle righe di log.
    // Il log resta la fonte di verita' delle righe: i contatori e lo stato del
    // record sono un riassunto, ricalcolato da refreshBatch dopo ogni scrittura
    // che cambia l'esito di una riga (reconcile, cancel queued, failRow/failRows).
    // I batch legacy non hanno un record: si leggono raggruppando il log (nessun
    // back-fill). Se la tabella non esiste (UI Page su un'istanza senza lo
    // schema) le funzioni non fanno nulla e tutto si legge dal log.
    // =======================================================================

    _batchTableOk: function() {
        if (!this._shared.hasOwnProperty('batchTableOk')) { this._shared.batchTableOk = new GlideRecord(this.BATCH_TABLE).isValid(); }
        return this._shared.batchTableOk;
    },

    _isFleetRun: function(id) { return /^f_[a-z0-9]{6,30}$/.test('' + id); },

    // extra: { preflight (oggetto di NPUPreflight.run), relaunchOf (sys_id) } — campi della Fase 5, scritti solo se esistono.
    _insertBatch: function(batchKey, total, startedOn, instanceId, fleetRun, schedule, suite, extra) {
        if (!this._batchTableOk()) { return false; }
        var b = new GlideRecord(this.BATCH_TABLE);
        b.initialize();
        b.setValue('u_batch_id', batchKey);
        b.setValue('u_owner', gs.getUserID());
        b.setValue('u_state', schedule ? 'scheduled' : 'running');
        if (schedule) { b.setValue('u_schedule_start', schedule.start); }
        b.setValue('u_started_on', startedOn);
        b.setValue('u_total', total);
        b.setValue('u_complete', 0);
        b.setValue('u_failed', 0);
        b.setValue('u_cancelled', 0);
        if (instanceId) { b.setValue('u_target_instance', instanceId); }
        if (fleetRun) { b.setValue('u_fleet_run', fleetRun); }
        if (suite) {
            b.setValue('u_suite_config', suite.configId);
            b.setValue('u_suite_name', ('' + (suite.name || '')).substring(0, 100));
        }
        if (extra && extra.relaunchOf && b.isValidField('u_relaunch_of')) { b.setValue('u_relaunch_of', extra.relaunchOf); }
        if (extra && extra.preflight && b.isValidField('u_preflight')) {
            try { b.setValue('u_preflight', this._preflight().compact(extra.preflight)); }
            catch (eP) { gs.warn('[PluginUpdater] createBatch: pre-flight result not stored: ' + eP); }
        }
        return !!this._sysId(b.insert());
    },

    // Conteggi per stato sull'intero batch (una query aggregata). Le righe legacy
    // 'in_progress' contano come 'installing'.
    batchCounts: function(batch) {
        var counts = { total: 0, scheduled: 0, complete: 0, failed: 0, installing: 0, queued: 0, cancelled: 0 };
        var ag = new GlideAggregate(this.LOG_TABLE);
        ag.addQuery('u_session_id', batch);
        ag.groupBy('u_status');
        ag.addAggregate('COUNT');
        ag.query();
        while (ag.next()) {
            var st0 = '' + (ag.getValue('u_status') || 'queued');
            var n0  = parseInt(ag.getAggregate('COUNT'), 10) || 0;
            if (st0 === 'in_progress') { st0 = 'installing'; }
            if (!counts.hasOwnProperty(st0)) { st0 = 'queued'; }
            counts[st0] += n0;
            counts.total += n0;
        }
        return counts;
    },

    // Stati UI -> valori di u_status. 'installing' copre anche il legacy
    // 'in_progress' (come batchCounts).
    UI_STATUS_RAW: {
        scheduled:  ['scheduled'],
        queued:     ['queued'],
        installing: ['installing', 'in_progress'],
        complete:   ['complete'],
        failed:     ['failed'],
        cancelled:  ['cancelled']
    },

    // Valida i parametri della finestra. { status:[...], offset, limit, order } o { error }.
    _statusWindow: function(opts) {
        var out = { status: [], offset: 0, limit: this.ROW_CAP, order: 'name' };
        var csv = ('' + (opts.status || '')).trim();
        if (csv) {
            var parts = csv.split(',');
            for (var i = 0; i < parts.length; i++) {
                var st = parts[i].trim();
                if (!st) { continue; }
                if (!this.UI_STATUS_RAW.hasOwnProperty(st)) { return { error: 'unknown status: ' + st }; }
                if (out.status.indexOf(st) < 0) { out.status.push(st); }
            }
        }
        if (opts.offset !== undefined && opts.offset !== null && ('' + opts.offset) !== '') {
            var o = parseInt('' + opts.offset, 10);
            if (isNaN(o) || o < 0) { return { error: 'offset must be a non-negative integer' }; }
            out.offset = o;
        }
        if (opts.limit !== undefined && opts.limit !== null && ('' + opts.limit) !== '') {
            var l = parseInt('' + opts.limit, 10);
            if (isNaN(l) || l < 1) { return { error: 'limit must be a positive integer' }; }
            out.limit = Math.min(l, this.ROW_CAP);
        }
        var ord = ('' + (opts.order || '')).trim();
        if (ord) {
            if (ord !== 'name' && ord !== 'active') { return { error: 'order must be name or active' }; }
            out.order = ord;
        }
        return out;
    },

    // Gruppi di righe nell'ordine della risposta, ciascuno con i valori
    // grezzi di u_status e il numero di righe (una query aggregata).
    _statusSegments: function(batch, win) {
        var wanted = win.status.length ? win.status : ['scheduled', 'queued', 'installing', 'complete', 'failed', 'cancelled'];
        var groups = (win.order === 'active')
            ? [['scheduled', 'queued', 'installing'], ['complete', 'failed', 'cancelled']]
            : [['scheduled', 'queued', 'installing', 'complete', 'failed', 'cancelled']];
        var byRaw = {};
        var ag = new GlideAggregate(this.LOG_TABLE);
        ag.addQuery('u_session_id', batch);
        ag.groupBy('u_status');
        ag.addAggregate('COUNT');
        ag.query();
        while (ag.next()) { byRaw['' + (ag.getValue('u_status') || '')] = parseInt(ag.getAggregate('COUNT'), 10) || 0; }
        var segs = [];
        for (var g = 0; g < groups.length; g++) {
            var raw = [], n = 0;
            for (var k = 0; k < groups[g].length; k++) {
                var ui = groups[g][k];
                if (wanted.indexOf(ui) < 0) { continue; }
                var list = this.UI_STATUS_RAW[ui];
                for (var j = 0; j < list.length; j++) {
                    raw.push(list[j]);
                    if (byRaw.hasOwnProperty(list[j])) { n += byRaw[list[j]]; }
                }
            }
            if (raw.length) { segs.push({ raw: raw, count: n }); }
        }
        return segs;
    },

    // Stato di polling del batch: { token, max }.
    // sys_updated_on ha risoluzione al secondo e le dipendenze delle righe attive
    // cambiano sui tracker senza toccare il log, quindi il token somma:
    //   - COUNT + SUM(sys_mod_count) + MAX(sys_updated_on) + MAX(u_cas_token) del
    //     batch (un aggregato). Le scritture di casRow/failRows passano da
    //     updateMultiple, che non muove sys_mod_count ne' sys_updated_on: le vede
    //     solo MAX(u_cas_token), che cresce a ogni scrittura (_newCasToken). COUNT,
    //     SUM e MAX(sys_updated_on) coprono inserimenti, cancellazioni, update();
    //   - numero di nodi e MAX(sys_updated_on) dell'albero dei tracker delle sole
    //     righe attive (stessa camminata a livelli di _dependencyTreeForBatch);
    //   - i parametri della richiesta (filtro, finestra, ordine): un token non vale
    //     per un'altra vista dello stesso batch. 'deps' non c'entra: cambia solo
    //     quali righe portano le dipendenze, e il client le tiene dalla risposta
    //     completa (un token di una risposta completa vale anche per deps=active).
    // max e' sys_updated_on massimo delle righe (UTC, '' se vuoto).
    _pollState: function(batch, win) {
        var ag = new GlideAggregate(this.LOG_TABLE);
        ag.addQuery('u_session_id', batch);
        var casOk = this._casTokenOk();
        ag.addAggregate('COUNT');
        ag.addAggregate('SUM', 'sys_mod_count');
        ag.addAggregate('MAX', 'sys_updated_on');
        if (casOk) { ag.addAggregate('MAX', 'u_cas_token'); }
        ag.setGroup(false);
        ag.query();
        var cnt = '0', sum = '0', mx = '', cas = '';
        if (ag.next()) {
            cnt = '' + (ag.getAggregate('COUNT') || '0');
            sum = '' + (ag.getAggregate('SUM', 'sys_mod_count') || '0');
            mx  = '' + (ag.getAggregate('MAX', 'sys_updated_on') || '');
            if (casOk) { cas = '' + (ag.getAggregate('MAX', 'u_cas_token') || ''); }
        }
        // Albero delle sole righe attive (con pid): una query sul log + i livelli.
        var roots = [];
        var ar = new GlideRecord(this.LOG_TABLE);
        ar.addQuery('u_session_id', batch);
        ar.addQuery('u_status', 'IN', this.ACTIVE_STATUSES);
        ar.addNotNullQuery('u_progress_id');
        ar.setLimit(2000);
        ar.query();
        while (ar.next()) { if (!this._instanceId()) { roots.push('' + ar.getValue('u_progress_id')); } }
        var nodes = 0, treeMax = '';
        if (roots.length > 0) {
            this._trackerLevels(roots, { depth: 8, levelCap: 5000, onNode: function(node) {
                nodes++;
                var u = '' + (node.updated || '');
                if (u > treeMax) { treeMax = u; }
            } });
        }
        var key = [win.status.join('+'), win.offset, win.limit, win.order].join(',');
        // Senza u_cas_token (aggiornamento parziale) le scritture di casRow sono
        // invisibili: token vuoto, il client non lo usa e il server non risponde mai
        // 'unchanged'.
        return { max: mx, token: casOk ? ['1', cnt, sum, mx, cas, nodes, treeMax, key].join('|') : '' };
    },

    // Stato del batch dai conteggi: stessa regola per Monitor, record e selettore.
    // Un batch con righe complete e cancellate (nessuna fallita) non e' 'complete'
    // (il Monitor direbbe "All updates installed"). Regola:
    //   complete>0 e (failed>0 o cancelled>0)  -> partial
    //   complete=0 e failed>0                  -> failed
    //   complete=0, failed=0, cancelled>0      -> cancelled
    //   solo complete                          -> complete
    batchState: function(counts) {
        var c = function(k) { return parseInt(counts[k], 10) || 0; };
        if (c('total') > 0 && c('installing') === 0 && c('queued') === 0) {
            if (c('scheduled') > 0) { return 'scheduled'; }
            if (c('complete') > 0) { return (c('failed') > 0 || c('cancelled') > 0) ? 'partial' : 'complete'; }
            if (c('failed') > 0) { return 'failed'; }
            if (c('cancelled') > 0) { return 'cancelled'; }
            return 'complete';
        }
        return 'running';
    },

    // Ricalcola contatori, stato e fine del record di un batch. Restituisce lo
    // stato, o '' se il batch non ha un record (legacy) o la tabella manca.
    // Non lancia: un errore qui non deve fermare il chiamante (job, cancel...).
    refreshBatch: function(batch) {
        batch = ('' + (batch || '')).trim();
        if (!batch || !this._batchTableOk()) { return ''; }
        try {
            var b = new GlideRecord(this.BATCH_TABLE);
            b.addQuery('u_batch_id', batch);
            b.setLimit(1);
            b.query();
            if (!b.next()) { return ''; }
            var c = this.batchCounts(batch), state = this.batchState(c);
            var set = { u_total: c.total, u_complete: c.complete, u_failed: c.failed, u_cancelled: c.cancelled, u_state: state };
            var changed = false;
            for (var k in set) {
                if (set.hasOwnProperty(k) && ('' + (b.getValue(k) || '')) !== ('' + set[k])) { b.setValue(k, set[k]); changed = true; }
            }
            var isFinal = (state !== 'running' && state !== 'scheduled');
            var ended = '' + (b.getValue('u_ended_on') || '');
            if (isFinal && !ended) { b.setValue('u_ended_on', new GlideDateTime()); changed = true; }
            // Una riga riverificata puo' riaprire il conteggio solo verso 'complete',
            // ma per coerenza un batch tornato 'running' perde la data di fine.
            if (!isFinal && ended) { b.setValue('u_ended_on', ''); changed = true; }
            if (changed) { b.update(); }
            return state;
        } catch (e) {
            gs.warn('[PluginUpdater] refreshBatch ' + batch + ' failed: ' + e);
            return '';
        }
    },

    // keys: oggetto { batchKey: true } (o array): un refresh per batch distinto.
    refreshBatches: function(keys) {
        var list = [];
        if (keys && typeof keys.length === 'number') { list = keys; }
        else if (keys) { for (var k in keys) { if (keys.hasOwnProperty(k)) { list.push(k); } } }
        var done = {};
        for (var i = 0; i < list.length; i++) {
            var key = '' + (list[i] || '');
            if (!key || done.hasOwnProperty(key)) { continue; }
            done[key] = true;
            this.refreshBatch(key);
        }
    },

    type: 'NPUInstallLog'
});
