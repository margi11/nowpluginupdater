/*
 * Now Plugin Updater 2.0 — NPUInstallLog: batches and install-log rows: create, snapshot, CAS, claim, batch table
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUInstallLog = Class.create();
NPUInstallLog.prototype = Object.extendsObject(NPUBase, {

    ROW_CAP:           500,   // O3: tetto alle righe restituite da batchStatus

    // F05 — claim di lancio. Variante senza modifiche allo schema (decisione v1.7.1,
    // spec §18.7): la riga resta 'queued' e u_error_message porta questo prefisso
    // con l'ora UTC del claim. Un claim piu' vecchio di CLAIM_TTL_MS e' considerato
    // abbandonato (tab chiuso durante il lancio): il watchdog del client chiude
    // ogni lancio entro 120 s.
    CLAIM_PREFIX:    'Launching: claimed by the browser at ',

    CLAIM_TTL_MS:    600000,

    // =======================================================================
    // BATCH ORCHESTRATION (unattended, credential-free)
    // =======================================================================

    // createBatch(apps) — apps: array [{ sysId, name, depVersions }] gia' decodificato
    // dal façade. Inserisce una riga 'queued' per app e, dalla 2.0, il record del
    // batch in u_plugin_updater_batch (spec §6, O1).
    createBatch: function(apps) {
        if (!apps || !apps.length) { return this._err('bad_request', 'No applications to queue.', { skipped: [] }); }

        // v1.7.1 (F15) — le app oltre il tetto non vengono piu' troncate in silenzio:
        // sono riportate in `skipped` e il client non le lancia. Prima il client
        // lanciava comunque ogni app selezionata, anche senza riga di log.
        var CAP = 1000, skipped = [];
        for (var c = CAP; c < apps.length; c++) {
            skipped.push({ sysId: this._sysId((apps[c] || {}).sysId), name: '' + ((apps[c] || {}).name || ''), reason: 'over the ' + CAP + '-application limit of one batch' });
        }
        if (apps.length > CAP) { apps = apps.slice(0, CAP); }

        // v1.7.1 (F15) — nome, scope, versione corrente e target vengono dal record
        // sys_store_app validato, non dal client. Una sola query per tutte le app.
        var ids = [];
        for (var k = 0; k < apps.length; k++) { var vid = this._sysId((apps[k] || {}).sysId); if (vid) { ids.push(vid); } }
        var store = {};
        if (ids.length) {
            var sa = new GlideRecord('sys_store_app');
            sa.addQuery('sys_id', 'IN', ids.join(','));
            sa.setLimit(CAP);
            sa.query();
            while (sa.next()) {
                store['' + sa.getUniqueValue()] = {
                    name:    '' + (sa.getValue('name') || ''),
                    scope:   '' + (sa.getValue('scope') || ''),
                    current: '' + (sa.getValue('version') || ''),
                    latest:  '' + (sa.getValue('latest_version') || ''),
                    ok:      ('' + sa.getValue('active')) === '1' || ('' + sa.getValue('active')) === 'true'
                };
            }
        }
        // v1.7.1 (F03) — un'app con una riga attiva (queued/installing) in un
        // QUALSIASI batch non viene accodata due volte.
        var busy = {};
        if (ids.length) {
            var bz = new GlideRecord('u_plugin_updater_install_log');
            bz.addQuery('u_store_app_id', 'IN', ids.join(','));
            bz.addQuery('u_status', 'IN', this.ACTIVE_STATUSES);
            bz.setLimit(CAP);
            bz.query();
            while (bz.next()) { busy['' + bz.getValue('u_store_app_id')] = true; }
        }
        // 2.0 (S14) — anche le installazioni avviate fuori dall'app (Application
        // Manager, CICD, un'altra scheda con un client vecchio): fino alla 1.7.2
        // bastava che non ci fosse una riga di log attiva.
        var platformBusy = {};
        if (ids.length) {
            var inFlight = this._catalog().inFlightApps();
            for (var f = 0; f < inFlight.length; f++) {
                if (inFlight[f].source === 'platform') { platformBusy[inFlight[f].appId] = true; }
            }
        }

        // u_session_id è un campo da 32 char: la chiave va tenuta corta con margine.
        // Timestamp in base36 (~8 char per i prossimi secoli) + 8 char di user id
        // => 'b_' + 8 + '_' + 8 = 19 char, contro i 28 della v1.3.7.
        // Number(...) forza il long Java di getNumericValue() a un numero JS prima
        // di toString(36) — su Rhino il metodo nativo del long non è affidabile.
        var batchKey = 'b_' + Number(new GlideDateTime().getNumericValue()).toString(36) +
                       '_' + ('' + gs.getUserID()).substring(0, 8);
        var now = new GlideDateTime();
        var rows = [], queuedIds = {};
        for (var i = 0; i < apps.length; i++) {
            var a = apps[i] || {};
            var sid = this._sysId(a.sysId), rec = sid ? store[sid] : null;
            var label = rec ? rec.name : ('' + (a.name || '')).substring(0, 255);
            var why = '';
            if (!rec) { why = 'application record not found'; }
            else if (!rec.ok) { why = 'application is not active'; }
            else if (!rec.latest || this._cmpVer(rec.latest, rec.current) <= 0) { why = 'no update available any more'; }
            else if (busy.hasOwnProperty(sid) || queuedIds.hasOwnProperty(sid)) { why = 'already queued or installing'; }
            else if (platformBusy.hasOwnProperty(sid)) { why = 'already being installed outside Now Plugin Updater'; }
            if (why) { skipped.push({ sysId: sid, name: label, reason: why }); continue; }
            var gr = new GlideRecord('u_plugin_updater_install_log');
            gr.initialize();
            gr.setValue('u_app_name',         rec.name.substring(0, 255));
            gr.setValue('u_app_scope',        rec.scope.substring(0, 100));
            gr.setValue('u_store_app_id',     sid);
            gr.setValue('u_previous_version', rec.current.substring(0, 40));
            gr.setValue('u_target_version',   rec.latest.substring(0, 40));
            // Snapshot of each dependency's pre-install version, taken from the
            // client's getUpdateImpact result at launch time — sys_execution_tracker
            // (§10.3) only carries the target version GlideAppLoader installs, never
            // the version it started from, so this is the only place that data is
            // available (sys_store_app.version is already the target once the
            // install has run, so it cannot be reconstructed after the fact).
            // v1.7.2 (S1) — fino alla 1.7.1 il JSON veniva tagliato a 4000 caratteri
            // con substring: con le suite grandi il risultato non era piu' JSON
            // valido e il Monitor perdeva TUTTE le versioni correnti della riga.
            // Ora le voci si aggiungono una alla volta finche' il JSON resta nel campo.
            var depSnapJson = '';
            try { depSnapJson = this._boundedJson(a.depVersions, 4000); } catch (e2) { depSnapJson = ''; }
            gr.setValue('u_dependency_snapshot', depSnapJson);
            gr.setValue('u_status',           'queued');
            gr.setValue('u_session_id',       batchKey);
            gr.setValue('u_triggered_by',     gs.getUserID());
            gr.setValue('u_started_at',       now);
            gr.setValue('u_percent_complete', 0);
            var logId = gr.insert();
            if (!this._sysId(logId)) {
                gs.error('[PluginUpdater] createBatch: insert failed for app ' + sid + ' in batch ' + batchKey);
                skipped.push({ sysId: sid, name: label, reason: 'the install log row could not be created' });
                continue;
            }
            queuedIds[sid] = true;
            // target: il client lancia la versione validata qui, non la sua copia.
            rows.push({ sysId: sid, logSysId: '' + logId, target: rec.latest });
        }
        if (skipped.length) {
            gs.info('[PluginUpdater] createBatch batch=' + batchKey + ' queued=' + rows.length + ' skipped=' + skipped.length);
        }
        if (!rows.length) {
            return this._err('conflict', 'None of the selected applications could be queued.', { skipped: skipped });
        }
        // 2.0 — record del batch. Se l'insert fallisce le righe restano valide: il
        // batch si legge raggruppando il log, come i batch 1.7.2 (legacy).
        if (!this._insertBatch(batchKey, rows.length, now)) {
            gs.error('[PluginUpdater] createBatch: the batch record of ' + batchKey + ' could not be created; the batch is read from the log');
        }
        return this._ok({ batch: batchKey, total: rows.length, rows: rows, skipped: skipped });
    },

    // v1.7.2 (S1) — serializza un oggetto piatto {chiave: valore} aggiungendo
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

    // getMyLatestBatch — most recent batch key for the current user
    myLatestBatch: function() {
        var gr = new GlideRecord('u_plugin_updater_install_log');
        gr.addQuery('u_triggered_by', gs.getUserID());
        gr.addNotNullQuery('u_session_id');
        gr.orderByDesc('sys_created_on');
        gr.setLimit(1);
        gr.query();
        return this._ok({ batch: gr.next() ? ('' + gr.getValue('u_session_id')) : '' });
    },

    // getActiveBatch — il batch che sta installando adesso.
    // 2.0 (N06) — il KPI Installing della Home conta i worker CICD 'running'
    // dell'istanza, di qualunque origine; fino alla 1.7.2 il click apriva l'ultimo
    // batch dell'utente con una riga attiva qualsiasi (anche solo queued), che
    // spesso non era quello in esecuzione. Ordine:
    //   1) riga di log (di qualsiasi utente) il cui pid e' un worker running;
    //   2) batch dell'utente con una riga installing/in_progress (u_started_at);
    //   3) batch dell'utente con una riga queued;
    //   4) nessuno: external=true se ci sono worker running (install avviata
    //      fuori da Now Plugin Updater).
    activeBatch: function() {
        var running = this._reconciler().liveInstallWorkers('running');
        var gr;
        if (running.length > 0) {
            gr = new GlideRecord(this.LOG_TABLE);
            gr.addQuery('u_progress_id', 'IN', running.join(','));
            gr.addNotNullQuery('u_session_id');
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
            gr.orderByDesc('u_started_at');
            gr.setLimit(1);
            gr.query();
            if (gr.next()) { return this._ok({ batch: '' + gr.getValue('u_session_id'), external: false }); }
        }
        return this._ok({ batch: '', external: running.length > 0 });
    },

    // listBatches — recent distinct batches for the current user (most recent 20),
    // each with app count and outcome so the selector is readable at a glance.
    // v1.4.0: una GlideAggregate raggruppata al posto della scansione di 3000 righe.
    // 2.0 (PN3) — i batch con un record si leggono dalla tabella dei batch (gli
    // ultimi 20 dell'utente, a qualsiasi data). L'aggregato sul log, che fino alla
    // 0.5 raggruppava TUTTE le righe dell'utente, serve solo ai batch legacy senza
    // record ed e' limitato agli ultimi LIST_WINDOW_DAYS giorni.
    LIST_WINDOW_DAYS: 90,

    listBatches: function() {
        var order = [], meta = {};

        if (this._batchTableOk()) {
            var bt = new GlideRecord(this.BATCH_TABLE);
            bt.addQuery('u_owner', gs.getUserID());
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
        ag.addQuery('u_triggered_by', gs.getUserID());
        ag.addNotNullQuery('u_session_id');
        ag.addQuery('sys_created_on', '>=', gs.daysAgoStart(this.LIST_WINDOW_DAYS));
        ag.groupBy('u_session_id');
        ag.addAggregate('MAX', 'sys_created_on');
        ag.query();
        while (ag.next()) {
            var b = '' + (ag.getValue('u_session_id') || '');
            if (!b || meta.hasOwnProperty(b)) { continue; }
            order.push({ batch: b, when: '' + ag.getAggregate('MAX', 'sys_created_on') });
        }
        // v1.6.6 — ordinamento esplicito: la direzione di orderByAggregate non e'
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
                // 2.0 (N07, §5.7) — stato con la stessa regola del Monitor.
                state:   this.batchState({ total: m.total, complete: m.complete, failed: m.failed, cancelled: m.cancelled,
                                           installing: m.active, queued: 0 })
            });
        }
        return this._ok({ batches: out });
    },

    // getBatchStatus — param: batch. Restituisce righe + conteggi.
    //
    // v1.6.3 — due cambi rispetto alla 1.6.2:
    //   O2: l'albero delle dipendenze e' risolto UNA VOLTA per tutto il batch
    //       (_dependencyTreeForBatch), non piu' con una BFS per riga.
    //   O3: i conteggi sono calcolati con GlideAggregate sull'INTERO batch, e le
    //       righe restituite sono limitate a ROW_CAP. Prima non c'era setLimit: un
    //       batch da 1000 app (il cap di createBatch) restituiva 1000 righe piu' i
    //       loro deps a ogni ciclo di polling, ogni 15s. RENDER_CAP lato client
    //       limitava solo il rendering, non il payload.
    // batchStatus(batch, wantReconcile, activeDepsOnly) — parametri Ajax batch,
    // reconcile=1, deps=active (letti dal façade).
    //
    // 2.0 (N02) — filtro e finestra lato server. Fino alla 1.7.2 il server
    // restituiva le prime ROW_CAP righe per nome e il client filtrava quelle: in un
    // batch oltre ROW_CAP, "Show only failures" e i filtri KPI perdevano righe.
    // opts (tutti facoltativi; senza, la risposta e' quella della 1.7.2 piu' i
    // campi nuovi):
    //   status — CSV di stati UI (complete, failed, installing, queued, cancelled);
    //   offset — prima riga della finestra (default 0);
    //   limit  — righe della finestra (1..ROW_CAP, default ROW_CAP);
    //   order  — 'name' (default) o 'active' (prima le righe non finali, poi le
    //            finali, ciascun gruppo per nome).
    // Campi nuovi: rowsMatched (righe che rispettano il filtro), offset, limit,
    // maxUpdated (sys_updated_on massimo del batch).
    //
    // 2.0 (PN1) — delta polling. Ogni risposta completa porta 'token', una stringa
    // opaca (_pollState). Se il client rimanda opts.since uguale al token attuale,
    // la risposta e' { unchanged: true, token, counts, status, checkedAt }: senza
    // righe, _statusSegments, nomi da sys_store_app. Mai con reconcile=1 (il
    // reconcile scrive: la risposta deve rifletterlo). Il token si calcola PRIMA di
    // leggere le righe: un cambio nel mezzo rende il token piu' vecchio dei dati e
    // il poll dopo e' completo (mai una modifica persa).
    batchStatus: function(batch, wantReconcile, activeDepsOnly, opts) {
        batch = ('' + (batch || '')).trim();
        if (!batch) { return this._err('bad_request', 'batch required'); }
        var win = this._statusWindow(opts || {});
        if (win.error) { return this._err('bad_request', win.error); }

        // v1.6.6 — "Refresh now": con reconcile=1 il log viene prima allineato a
        // tracker/worker e versione installata (stessa logica del job), cosi' la
        // risposta riflette lo stato reale e non quello dell'ultimo ciclo del job.
        // v1.7.1 (O2) — deps=active: l'albero delle dipendenze viene risolto solo per
        // le righe non finali (il polling automatico del Monitor). L'albero di una
        // riga finale non cambia piu': il client tiene quello ricevuto al primo
        // caricamento (deps=all, il default, compatibile con i client precedenti).
        wantReconcile = !!wantReconcile;
        activeDepsOnly = !!activeDepsOnly;
        if (wantReconcile) {
            try { this._reconciler().run(batch); }
            catch (er) { gs.warn('[PluginUpdater] getBatchStatus reconcile failed: ' + er); }
        }

        // ---- Token di polling (PN1) e risposta 'unchanged' ----
        var poll = this._pollState(batch, win);
        var since = ('' + ((opts && opts.since) || '')).substring(0, 600);

        // ---- Conteggi sull'intero batch (una query aggregata) ----
        var counts = this.batchCounts(batch);
        // 2.0 (S21) — un batch senza righe (chiave sbagliata, righe cancellate) era
        // 'running' con 0 righe, e il Monitor lo pollava per sempre.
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

        // ---- Righe: filtro e finestra (N02) ----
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
                if (['complete','failed','installing','cancelled','queued'].indexOf(st) < 0) { st = 'queued'; }
                var pid = gr.getValue('u_progress_id');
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
                    pct:        parseInt(gr.getValue('u_percent_complete'), 10) || 0,
                    // v1.7.1 (F05) — il claim di lancio e' un marcatore interno: in UI
                    // diventa una frase leggibile.
                    message:    this.isClaim(gr.getValue('u_error_message')) ? 'Being launched from the browser.' : ('' + (gr.getValue('u_error_message') || '')),
                    startedAt:  gr.getDisplayValue('u_started_at'),
                    _pid:       skipDeps ? '' : pid,
                    _skipDeps:  skipDeps,
                    _snapshot:  gr.getValue('u_dependency_snapshot')
                });
            }
            take -= got;
            skip = 0;
        }

        // ---- Dipendenze: un albero per tutto il batch (O2) ----
        var tree = this._dependencyTreeForBatch(progressIds);
        var depScopeSet = {};
        for (var ri = 0; ri < rows.length; ri++) {
            rows[ri].deps = this._depRowsFor(tree.byRoot, rows[ri]._pid, rows[ri].scope, rows[ri]._snapshot);
            if (rows[ri]._skipDeps) { rows[ri].depsOmitted = true; }
            delete rows[ri]._pid; delete rows[ri]._snapshot; delete rows[ri]._skipDeps;
            for (var di = 0; di < rows[ri].deps.length; di++) { depScopeSet[rows[ri].deps[di].scope] = true; }
        }

        // Nomi leggibili per gli scope delle dipendenze, in UNA query (§6.7).
        var depScopeList = [];
        for (var ds in depScopeSet) { depScopeList.push(ds); }
        if (depScopeList.length) {
            var nameByScope = {};
            var sa = new GlideRecord('sys_store_app');
            sa.addQuery('scope', 'IN', depScopeList.join(','));
            sa.setLimit(5000);
            sa.query();
            while (sa.next()) { nameByScope[sa.getValue('scope')] = sa.getValue('name') || sa.getValue('scope'); }
            for (var rj = 0; rj < rows.length; rj++) {
                for (var dj = 0; dj < rows[rj].deps.length; dj++) {
                    var dep = rows[rj].deps[dj];
                    dep.name = nameByScope[dep.scope] || dep.scope;
                }
            }
        }

        var bStatus = this.batchState(counts);
        return this._ok({
            batch:    batch,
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
            // v1.7.1 (N3) — ora del server nel fuso e formato dell'utente, come
            // "Checked" della scheda della coda: una sola convenzione per schermata.
            checkedAt: '' + new GlideDateTime().getDisplayValue()
        });
    },

    // _dependencyTreeForBatch — v1.6.3 (O2). Risolve in UNA PASSATA l'albero dei
    // tracker per TUTTE le righe del batch, e restituisce
    // { progressId -> { scope -> nodo } }.
    //
    // Fino alla v1.6.2 _dependencyRowsFromTracker era chiamata dentro il while su
    // ogni riga di getBatchStatus, e ciascuna chiamata faceva una BFS con una
    // GlideRecord per ogni nodo visitato (fino a 500). Un batch di 50 app con
    // alberi di profondita' 3 produceva centinaia di query per singolo polling —
    // e il Monitor polla ogni 15s. Ora si fa una query per LIVELLO dell'albero,
    // condivisa da tutte le righe: tipicamente 3-4 query in totale.
    //
    // sys_progress_worker e sys_execution_tracker condividono il sys_id del nodo
    // radice (misurato). Ogni app che GlideAppLoader installa sotto quella radice
    // — la richiesta e le dipendenze che ha dovuto aggiornare — ha un nodo
    // discendente "Installing application <scope>:<version>". Le dipendenze gia'
    // soddisfatte non producono nodi (§6.1): questo mostra cio' che e' realmente
    // avvenuto, non cio' che avevamo previsto con getUpdateImpact.
    // v1.7.1 (O2) — restituisce { byRoot, truncated }: truncated=true se un livello
    // ha raggiunto il tetto di 5000 nodi (prima il taglio era silenzioso).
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
        var stMap = { 0: 'queued', 1: 'installing', 2: 'complete', 3: 'failed', 4: 'cancelled' };

        // Una query per livello: parent IN (tutti i nodi del livello precedente).
        // 2.0 (P7) — la lista e' spezzata in blocchi da IN_CHUNK (NPUBase._trackerLevels):
        // fino alla 0.5 un livello poteva produrre un unico IN fino a 5000 id. Il
        // tetto di 5000 nodi vale per livello, sommato sui blocchi.
        var lv = this._trackerLevels(roots, { depth: 8, levelCap: 5000, onNode: function(gr, rootOf) {
            var m = re.exec(gr.getValue('name') || '');
            if (!m) { return; }
            var depScope = m[1];
            if (byRoot[rootOf][depScope]) { return; }  // primo nodo vince
            byRoot[rootOf][depScope] = {
                scope:   depScope,
                version: m[2],
                status:  stMap.hasOwnProperty(parseInt(gr.getValue('state'), 10))
                            ? stMap[parseInt(gr.getValue('state'), 10)] : 'queued',
                pct:     parseInt(gr.getValue('percent_complete'), 10) || 0
            };
        } });
        res.truncated = lv.truncated;
        return res;
    },

    // _depRowsFor — proietta l'albero risolto sulla singola riga: esclude lo scope
    // dell'app richiesta (non e' una sua dipendenza) e applica lo snapshot delle
    // versioni di partenza.
    //
    // depSnapshotJson (v1.6.1): il nome del nodo tracker porta solo la versione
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

    // Istantanea di una riga (stringhe JS). E' la base delle scritture condizionate.
    snap: function(gr) {
        return {
            id:      '' + gr.getUniqueValue(),
            status:  '' + (gr.getValue('u_status') || 'queued'),
            msg:     '' + (gr.getValue('u_error_message') || ''),
            pid:     this._sysId(gr.getValue('u_progress_id')),
            appId:   this._sysId(gr.getValue('u_store_app_id')),
            target:  '' + (gr.getValue('u_target_version') || ''),
            batch:   '' + (gr.getValue('u_session_id') || ''),
            started: '' + (gr.getValue('u_started_at') || ''),
            pct:     parseInt(gr.getValue('u_percent_complete'), 10) || 0,
            // 2.0 (N08) — token dell'ultima scrittura condizionata (casRow).
            token:   '' + (gr.getValue('u_cas_token') || '')
        };
    },

    rowSnap: function(logSysId) {
        var gr = new GlideRecord(this.LOG_TABLE);
        return (logSysId && gr.get(logSysId)) ? this.snap(gr) : null;
    },

    // Righe di un batch (o di tutti, batch='') negli stati indicati.
    // 2.0 (S16) — fino alla 1.7.2: ordinate per sys_updated_on con setLimit(2000)
    // (F26). Ma una riga che non cambia non viene riscritta (O1) e tiene il
    // sys_updated_on piu' vecchio: oltre 2000 righe attive le stesse restavano in
    // testa e le piu' recenti non venivano mai riconciliate. Ora si leggono TUTTE,
    // a pagine da ACTIVE_PAGE per sys_id (ordine stabile anche se le righe vengono
    // scritte durante il giro), fino a ACTIVE_SCAN_CAP con un avviso. Il tetto in
    // pratica non si raggiunge: createBatch ammette una sola riga attiva per app.
    ACTIVE_PAGE:     500,
    ACTIVE_SCAN_CAP: 10000,

    activeRows: function(batch, statusCsv, limit) {
        var out = [], cap = limit || this.ACTIVE_SCAN_CAP, last = '', self = this;
        function page(n) {
            var gr = new GlideRecord(self.LOG_TABLE);
            gr.addQuery('u_status', 'IN', statusCsv || self.ACTIVE_STATUSES);
            if (batch) { gr.addQuery('u_session_id', batch); }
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

    pidsOf: function(rows) { var o = []; for (var i = 0; i < rows.length; i++) { if (rows[i].pid) { o.push(rows[i].pid); } } return o; },

    appIdsOf: function(rows) { var o = []; for (var i = 0; i < rows.length; i++) { if (rows[i].appId) { o.push(rows[i].appId); } } return o; },

    // Scrittura condizionata (F05, F08, F25): aggiorna la riga SOLO se stato e
    // messaggio sono ancora quelli letti nell'istantanea. updateMultiple esegue un
    // unico UPDATE con quella condizione, quindi due scrittori concorrenti (job,
    // Refresh now, Cancel queued, browser) non si sovrascrivono a vicenda.
    // Restituisce true solo se e' QUESTA scrittura ad aver aggiornato la riga.
    // 2.0 (N08) — fino alla 1.7.2 bastava che la riga riletta portasse i valori
    // scritti: se un altro scrittore partito dalla stessa istantanea aveva gia'
    // scritto lo stesso esito, l'updateMultiple non toccava nulla ma entrambi
    // rispondevano true e contavano la riga due volte. Ora ogni scrittura porta un
    // token unico (u_cas_token) e vince solo chi rilegge il proprio. sys_mod_count
    // non basta: il perdente rilegge lo stesso +1 scritto dal vincitore.
    // Senza il campo (update set parziale) la regola torna quella della 1.7.2:
    // un token scritto su un campo inesistente farebbe fallire ogni scrittura.
    _casTokenOk: function() {
        if (this._casTok === undefined) { this._casTok = new GlideRecord(this.LOG_TABLE).isValidField('u_cas_token'); }
        return this._casTok;
    },

    // 2.0 (PN1) — _newCasToken e' in NPUBase (condiviso con lo stato della sync, S13).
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

    // La scrittura cambierebbe qualcosa? (O1: niente update a vuoto ogni minuto)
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
    // claimRow — param: log_sys_id. v1.7.1 (F05). Il browser lo chiama subito
    // prima di ogni POST CICD: porta la riga da "in attesa" a "in lancio" in modo
    // atomico e rifiuta se la riga non e' piu' lanciabile (annullata da Cancel
    // queued, gia' lanciata, gia' finale). Il client salta le righe rifiutate.
    // -----------------------------------------------------------------------
    claimRow: function(logSysId) {
        var id = this._sysId(logSysId);
        if (!id) { return this._err('bad_request', 'valid log_sys_id required'); }
        var r = this.rowSnap(id);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        if (r.pid) { return this._err('conflict', 'already launched', { reason: 'already launched', status: r.status }); }
        if (this.isClaim(r.msg)) { return this._err('conflict', 'already claimed', { reason: 'already claimed', status: r.status }); }
        var marker = this.CLAIM_PREFIX + new GlideDateTime().getValue() + ' UTC';
        if (!this.casRow(r, { u_error_message: marker })) {
            var now = this.rowSnap(id);
            return this._err('conflict', 'status changed', { reason: 'status changed', status: now ? now.status : '' });
        }
        return this._ok({ claimed: true });
    },

    // -----------------------------------------------------------------------
    // findLaunch — param: log_sys_id. v1.7.1 (F07). Dopo un errore di rete sulla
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
        if (r.pid) { return this._ok({ found: true, progressId: r.pid, status: r.status }); }
        if (!r.appId) { return this._ok({ found: false }); }
        // 2.0 (S17) — senza claim la ricerca ripiegava su u_started_at e poteva
        // agganciare l'install di un altro admin (Application Manager). Ogni POST del
        // browser e' preceduta da claimRow: una riga senza claim e senza pid non e'
        // in lancio da questo browser. unknown:true, non found:false: con found:false
        // il client ripeterebbe la POST (afterLostResponse -> retryOrFail).
        var claimMs = this.claimTimeMs(r.msg);
        if (!claimMs) { return this._ok({ found: false, unknown: true, reason: 'not claimed' }); }
        // AR7 — stessa ricerca di NPUReconciler._ownsInstall (NPUBase._findRootOperation).
        var op = this._findRootOperation(r.appId, claimMs);
        if (!op.available) { return this._ok({ found: false, unknown: true }); }
        if (!op.id) { return this._ok({ found: false }); }
        // S17 — l'esito della scrittura conta: fino alla 1.7.2 la risposta era
        // found:true anche se il CAS falliva. L'operazione esiste comunque (la POST
        // non va ripetuta), ma la riga e' collegata solo se rileggendola porta quel pid.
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

    // attachWorker — UPDATE ONLY: registra il worker sulla riga di log.
    //
    // v1.6.3 (B1) — lo stato viene riportato a 'queued' SOLO se la riga e' ancora
    // in attesa. Fino alla v1.6.2 la scrittura era incondizionata: se il monitor
    // job (che gira ogni minuto) girava fra la POST CICD e questa chiamata, una
    // riga gia' 'complete' o 'failed' tornava 'queued', il batch non chiudeva mai
    // e la riga riappariva in coda dopo essere finita.
    // v1.7.1 — toglie anche il claim di lancio (F05): la riga ora ha un worker.
    attachWorker: function(logSysIdIn, progressIdIn) {
        var logSysId = this._sysId(logSysIdIn);
        var pid      = this._sysId(progressIdIn);
        if (!logSysId) { return this._err('bad_request', 'valid log_sys_id required'); }
        // v1.7.2 (S4) — un pid vuoto o non valido non viene scritto: fino alla 1.7.1
        // cancellava un pid gia' presente (per esempio trovato da findLaunch) e
        // toglieva il claim, e dopo 60 minuti la riga falliva come "never launched".
        if (!pid) { return this._err('bad_request', 'valid progress_id required'); }
        var r = this.rowSnap(logSysId);
        if (!r) { return this._err('not_found', 'log row not found'); }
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

    // 2.0 (SEC3) — il client invia un codice motivo (e lo stato HTTP) e il server compone il
    // testo che finisce nel log persistente: nessun testo del browser (ne' della risposta
    // della piattaforma) viene salvato. Codice sconosciuto = '' (il chiamante risponde
    // bad_request). Lo stato HTTP e' accettato solo come intero 100-599.
    FAIL_REASONS: {
        launch_timeout:         'The install took too long to launch (no answer within 120 seconds).',
        reserve_failed:         'The row could not be reserved for launch.',
        no_progress_id:         'The install was accepted but no progress ID was returned, so it cannot be tracked.',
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
    // v1.7.1 (F08) — scrive SOLO se la riga e' ancora 'queued' (anche con il claim
    // di lancio). Fino alla v1.7.0 sovrascriveva qualsiasi stato, anche 'complete'.
    failRow: function(logSysIdIn, reason, httpStatus) {
        var logSysId = this._sysId(logSysIdIn);
        var msg = this.failMessage(reason, httpStatus);
        if (!msg) { return this._err('bad_request', 'unknown reason code'); }
        if (!logSysId) { return this._err('bad_request', 'valid log_sys_id required'); }
        var r = this.rowSnap(logSysId);
        if (!r) { return this._err('not_found', 'log row not found'); }
        if (r.status !== 'queued') { return this._err('conflict', 'status changed', { reason: 'status changed', status: r.status }); }
        if (!this.casRow(r, { u_status: 'failed', u_error_message: msg, u_percent_complete: 100, u_completed_at: new GlideDateTime() })) {
            var now = this.rowSnap(logSysId);
            return this._err('conflict', 'status changed', { reason: 'status changed', status: now ? now.status : '' });
        }
        this.refreshBatch(r.batch);
        return this._ok({ failed: true });
    },

    // failRows — log_sys_ids (CSV), message. v1.7.1 (D6). Sessione scaduta
    // durante il lancio: il browser si ferma e segna in UNA chiamata le righe non
    // lanciate. Tocca solo righe 'queued' senza progress id.
    failRows: function(idsCsv, reason, httpStatus) {
        var raw = ('' + (idsCsv || '')).split(',');
        var msg = this.failMessage(reason, httpStatus);
        if (!msg) { return this._err('bad_request', 'unknown reason code'); }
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
        // 2.0 (P8) — fino alla 0.5 ogni riga costava un updateMultiple e una
        // rilettura (casRow), fino a 1000 righe. Ora le righe in attesa SENZA
        // messaggio (il caso normale: sessione scaduta prima del claim) sono scritte
        // in un solo updateMultiple per blocco, con la stessa condizione del CAS per
        // riga (queued, nessun pid, messaggio vuoto) e un unico token: i vincitori
        // sono le righe che rileggono quel token. Le righe con un messaggio (claim
        // di lancio) restano sul CAS per riga, perche' un claim scritto dopo
        // l'istantanea deve far perdere la scrittura. Senza u_cas_token: per riga.
        var bulk = [], single = [];
        for (var j = 0; j < rows.length; j++) {
            var r = rows[j];
            if (r.status !== 'queued' || r.pid) { skipped++; continue; }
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
    // 2.0 — tabella dei batch u_plugin_updater_batch (spec v2 §6, decisione O1)
    //
    // Un record per batch, chiave u_batch_id = u_session_id delle righe di log.
    // Il log resta la fonte di verita' delle righe: i contatori e lo stato del
    // record sono un riassunto, ricalcolato da refreshBatch dopo ogni scrittura
    // che cambia l'esito di una riga (reconcile, cancel queued, failRow/failRows).
    // I batch 1.7.2 non hanno un record: si leggono raggruppando il log (nessun
    // back-fill). Se la tabella non esiste (pagina 2.0 su un'istanza senza lo
    // schema) le funzioni non fanno nulla e tutto si legge dal log.
    // =======================================================================

    _batchTableOk: function() {
        if (!this._shared.hasOwnProperty('batchTableOk')) { this._shared.batchTableOk = new GlideRecord(this.BATCH_TABLE).isValid(); }
        return this._shared.batchTableOk;
    },

    _insertBatch: function(batchKey, total, startedOn) {
        if (!this._batchTableOk()) { return false; }
        var b = new GlideRecord(this.BATCH_TABLE);
        b.initialize();
        b.setValue('u_batch_id', batchKey);
        b.setValue('u_owner', gs.getUserID());
        b.setValue('u_state', 'running');
        b.setValue('u_started_on', startedOn);
        b.setValue('u_total', total);
        b.setValue('u_complete', 0);
        b.setValue('u_failed', 0);
        b.setValue('u_cancelled', 0);
        return !!this._sysId(b.insert());
    },

    // Conteggi per stato sull'intero batch (una query aggregata). Le righe legacy
    // 'in_progress' contano come 'installing'.
    batchCounts: function(batch) {
        var counts = { total: 0, complete: 0, failed: 0, installing: 0, queued: 0, cancelled: 0 };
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

    // N02 — stati UI -> valori di u_status. 'installing' copre anche il legacy
    // 'in_progress' (come batchCounts).
    UI_STATUS_RAW: {
        queued:     ['queued'],
        installing: ['installing', 'in_progress'],
        complete:   ['complete'],
        failed:     ['failed'],
        cancelled:  ['cancelled']
    },

    // N02 — valida i parametri della finestra. { status:[...], offset, limit, order } o { error }.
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

    // N02 — gruppi di righe nell'ordine della risposta, ciascuno con i valori
    // grezzi di u_status e il numero di righe (una query aggregata).
    _statusSegments: function(batch, win) {
        var wanted = win.status.length ? win.status : ['queued', 'installing', 'complete', 'failed', 'cancelled'];
        var groups = (win.order === 'active')
            ? [['queued', 'installing'], ['complete', 'failed', 'cancelled']]
            : [['queued', 'installing', 'complete', 'failed', 'cancelled']];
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

    // 2.0 (PN1) — stato di polling del batch: { token, max }.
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
        ar.addQuery('u_status', 'IN', 'queued,installing,in_progress');
        ar.addNotNullQuery('u_progress_id');
        ar.setLimit(2000);
        ar.query();
        while (ar.next()) { roots.push('' + ar.getValue('u_progress_id')); }
        var nodes = 0, treeMax = '';
        if (roots.length > 0) {
            this._trackerLevels(roots, { depth: 8, levelCap: 5000, onNode: function(gr) {
                nodes++;
                var u = '' + (gr.getValue('sys_updated_on') || '');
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
    // 2.0 (N07) — un batch con righe complete e cancellate (nessuna fallita) era
    // 'complete' e il Monitor diceva "All updates installed". Ora:
    //   complete>0 e (failed>0 o cancelled>0)  -> partial
    //   complete=0 e failed>0                  -> failed
    //   complete=0, failed=0, cancelled>0      -> cancelled
    //   solo complete                          -> complete
    batchState: function(counts) {
        var c = function(k) { return parseInt(counts[k], 10) || 0; };
        if (c('total') > 0 && c('installing') === 0 && c('queued') === 0) {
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
