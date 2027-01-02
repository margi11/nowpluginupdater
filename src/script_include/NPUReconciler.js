/*
 * Now Plugin Updater 2.0 — NPUReconciler: monitor, re-verify, cancel queued (installed version is the only arbiter)
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUReconciler = Class.create();
NPUReconciler.prototype = Object.extendsObject(NPUBase, {

    // Oltre questa inattivita' di worker, tracker radice e albero, una riga
    // non finale viene chiusa con la regola della versione.
    ROW_STALE_HOURS: 24,

    // runJob — punto d'ingresso del Scheduled Job "Plugin Updater - Monitor Batches"
    // (ogni minuto, server-side, nessun parametro):
    //   new global.NPUBase()._reconciler().runJob()
    // Questo modulo non e' client-callable. Il guard di ruolo admin logga a
    // gs.error: se il job venisse riconfigurato con un "Run as" senza privilegi il
    // monitoraggio si fermerebbe altrimenti in silenzio, lasciando i batch appesi per sempre.
    // La versione installata e' l'arbitro unico dell'esito (spec v1 §10).
    runJob: function() {
        if (!gs.hasRole('admin')) {
            gs.error('[PluginUpdater] monitorBatches aborted: caller "' + gs.getUserName() +
                     '" lacks the admin role. Check the "Run as" user on the monitor Scheduled Job.');
            return { ok: false, code: 'forbidden', error: 'forbidden: admin role required', data: null };
        }
        // Il giro remoto parte anche se quello locale fallisce.
        var out, failure = '';
        try {
            out = this.run('');
        } catch (e) {
            gs.error('[PluginUpdater] monitorBatches failed: ' + e);
            failure = 'monitorBatches failed: ' + e;
        }
        var remote = null;
        try {
            remote = this.runRemoteAll();
        } catch (er) {
            gs.error('[PluginUpdater] remote monitor failed: ' + er);
        }
        if (failure) { return this._err('error', failure); }
        out.remote = remote;
        return this._ok(out);
    },

    // =======================================================================
    // Monitor remoto (R8): una passata per istanza con righe da controllare, con
    // UNA lettura delle versioni (sys_scope) e UNA dei piani per ciclo. L'arbitro
    // e' la versione installata; lo stato del piano dice solo QUANDO giudicare.
    // Una lettura fallita non chiude mai una riga.
    // =======================================================================
    PLAN_TERMINAL: { installed: true, invalid: true, failed: true, partial_install: true, rolled_back: true },
    SEARCH_GIVE_UP_MS: 3600000,   // claim senza piano: oltre, la riga si chiude
    IDLE_LIMIT_MS:     3600000,   // riga mai reclamata in un batch fermo
    REMOTE_REVERIFY_HOURS: 6,

    runRemoteAll: function() {
        var ids = this._log().instancesToCheck(this.REMOTE_REVERIFY_HOURS);
        var res = { instances: 0, checked: 0, finalized: 0, blocked: 0, errors: 0 };
        for (var i = 0; i < ids.length; i++) {
            var registry = new NPUInstances();
            // Un test di connessione fallito (anche registrato da qui dopo un 401/403)
            // ferma le chiamate: un 401 ripetuto blocca il service user.
            if (registry.accessBlocked(ids[i])) {
                res.blocked++;
                gs.info('[PluginUpdater] remote monitor: instance ' + ids[i] + ' skipped, its last connection test failed');
                continue;
            }
            try {
                var rec = new NPUReconciler(new NPURemoteAdapter(ids[i]), { mods: {}, states: null });
                var one = rec.runRemote();
                res.instances++;
                res.checked += one.checked;
                res.finalized += one.finalized;
            } catch (e) {
                res.errors++;
                if (e.npuRemoteCode === 'auth' || e.npuRemoteCode === 'forbidden') { registry.recordAccessFailure(ids[i], e.message); }
                gs.warn('[PluginUpdater] remote monitor of instance ' + ids[i] + ' failed: ' + e);
            }
        }
        return res;
    },

    // "Refresh now" di un batch remoto: la passata della sola istanza dell'adapter,
    // con le stesse regole del job. Restituisce '' o perche' non e' stata fatta.
    refreshRemote: function(batch) {
        var id = this._instanceId(), registry = new NPUInstances();
        if (registry.accessBlocked(id)) { return 'Not checked: the last connection test of this instance failed. Test the connection again.'; }
        try { this.runRemote(batch); }
        catch (e) {
            if (e.npuRemoteCode === 'auth' || e.npuRemoteCode === 'forbidden') { registry.recordAccessFailure(id, e.message); }
            gs.warn('[PluginUpdater] remote monitor of instance ' + id + ' failed: ' + e);
            return 'The remote instance could not be checked: ' + e.message;
        }
        return '';
    },

    // Passata sull'istanza dell'adapter. Lancia se le letture comuni falliscono.
    runRemote: function(batchFilter) {
        // Prima le righe schedulate: quelle partite entrano in questa stessa passata.
        try { this._schedule().pass(batchFilter || ''); }
        catch (es0) {
            if (es0.npuRemoteCode === 'auth') { throw es0; }
            gs.warn('[PluginUpdater] remote schedule check failed: ' + es0);
        }
        var log = this._log();
        var rows = log.activeRows('', this.ACTIVE_STATUSES);
        var finals = log.remoteFailedRows(this.REMOTE_REVERIFY_HOURS);
        var nowMs = new GlideDateTime().getNumericValue(), touched = {}, batchLast = {};
        var checked = rows.length, finalized = 0;

        // 1) Claim senza piano: prima di chiudere si cerca il marcatore sul target.
        // Le righe di una suite hanno il marcatore del batch (4.7c): una ricerca per batch.
        var unverified = {}, i, r, claimedBatches = [], seenB = {}, suites = {}, foundBy = {};
        for (i = 0; i < rows.length; i++) {
            if (!rows[i].plan && log.isClaim(rows[i].msg) && !seenB.hasOwnProperty(rows[i].batch)) { seenB[rows[i].batch] = true; claimedBatches.push(rows[i].batch); }
        }
        if (claimedBatches.length) { suites = log.suiteBatchSet(claimedBatches); }
        for (i = 0; i < rows.length; i++) {
            r = rows[i];
            if (r.plan || !log.isClaim(r.msg)) { continue; }
            if (log.claimFresh(r.msg, nowMs)) { unverified[r.id] = 'wait'; continue; }
            try {
                var marker = suites.hasOwnProperty(r.batch) ? log.suiteMarker(r.batch) : log.LAUNCH_MARKER + r.id;
                if (!foundBy.hasOwnProperty(marker)) { foundBy[marker] = this._sysId(this.adapter.findInstallPlan(marker)); }
                var planId = foundBy[marker];
                if (planId) {
                    log._attachPlan(r, planId, '', true);
                    rows[i] = log.rowSnap(r.id) || r;
                } else {
                    unverified[r.id] = 'absent';
                }
            } catch (es) {
                if (es.npuRemoteCode === 'auth' || es.npuRemoteCode === 'forbidden') { throw es; }
                unverified[r.id] = 'wait';
                gs.warn('[PluginUpdater] remote monitor: the install plan of row ' + r.id + ' could not be searched: ' + es);
            }
        }

        // 2) Una lettura delle versioni e una dei piani.
        var cache = (rows.length || finals.length) ? this.loadVersions(log.appIdsOf(rows.concat(finals))) : {};
        var planIds = [], seenP = {};
        for (i = 0; i < rows.length; i++) { if (rows[i].plan && !seenP.hasOwnProperty(rows[i].plan)) { seenP[rows[i].plan] = true; planIds.push(rows[i].plan); } }
        var plans = planIds.length ? this.adapter.planStates(planIds) : {};

        // 3) Esito riga per riga.
        for (i = 0; i < rows.length; i++) {
            r = rows[i];
            if (unverified[r.id] === 'wait') { continue; }
            var v = this.verify(r.appId, r.target, cache);
            var done = !!r.target && v.matches;
            var set = null;
            if (r.plan) {
                set = this._judgePlan(r, plans.hasOwnProperty(r.plan) ? plans[r.plan] : null, v, done, nowMs);
            } else if (done) {
                set = this._finalSet('complete', '');
            } else if (unverified[r.id] === 'absent') {
                if ((nowMs - log.claimTimeMs(r.msg)) >= this.SEARCH_GIVE_UP_MS) {
                    set = this._finalSet('failed', 'The install request could not be confirmed: no install plan was found on the remote instance. It was not sent again.');
                }
            } else {
                if (!batchLast.hasOwnProperty(r.batch)) { batchLast[r.batch] = this._batchLastActivityMs(r.batch); }
                var refMs = batchLast[r.batch] || new GlideDateTime(r.started).getNumericValue();
                if (refMs && (nowMs - refMs) > this.IDLE_LIMIT_MS) {
                    set = this._finalSet('failed', 'Timed out: the install was never launched on the remote instance.');
                }
            }
            if (set && log.differs(r, set) && log.casRow(r, set) && set.u_completed_at) { finalized++; touched[r.batch] = true; }
        }

        finalized += this._reverifyPass('failed', '', cache, touched, finals);
        log.refreshBatches(touched);
        gs.info('[PluginUpdater] remote monitor ' + this._instanceId() + ' checked=' + checked + ' finalized=' + finalized);
        return { checked: checked, finalized: finalized };
    },

    // Monitor locale: una riga installata con un piano (suite, demo data) non ha un
    // progress worker e resterebbe 'queued' fino alla versione finale, salvo il giro
    // del job. A ogni lettura di un admin si allinea lo stato 'installing' al piano.
    // Scrive solo queued -> installing: gli esiti restano al monitor.
    markPlansRunning: function(batch) {
        if (!batch || this._instanceId()) { return 0; }
        var log = this._log(), rows = log.activeRows(batch, 'queued'), cand = [], ids = [], seen = {}, i, r, n = 0;
        for (i = 0; i < rows.length; i++) {
            r = rows[i];
            if (!r.plan || r.pid) { continue; }
            cand.push(r);
            if (!seen.hasOwnProperty(r.plan)) { seen[r.plan] = true; ids.push(r.plan); }
        }
        if (!cand.length) { return 0; }
        var plans = this.adapter.planStates(ids);
        for (i = 0; i < cand.length; i++) {
            r = cand[i];
            var st = plans.hasOwnProperty(r.plan) ? ('' + plans[r.plan].state).toLowerCase().replace(/ /g, '_') : '';
            if (st === 'in_progress' && log.casRow(r, { u_status: 'installing' })) { n++; }
        }
        if (n) { log.refreshBatches((function() { var t = {}; t[batch] = true; return t; })()); }
        return n;
    },

    _finalSet: function(status, message) {
        return { u_status: status, u_error_message: ('' + message).substring(0, 1000), u_percent_complete: 100, u_completed_at: new GlideDateTime() };
    },

    // Riga con un piano. plan = { state, updated } o null se il piano non c'e'.
    _judgePlan: function(r, plan, v, done, nowMs) {
        var staleMs = this.ROW_STALE_HOURS * 3600000;
        var state = plan ? ('' + plan.state).toLowerCase().replace(/ /g, '_') : '';
        if (plan && this.PLAN_TERMINAL.hasOwnProperty(state)) {
            if (done) { return this._finalSet('complete', ''); }
            var message = this.failMessage(null, v, r.target);
            var reason = this._planReason(r);
            return this._finalSet('failed', reason ? message + ' — ' + reason : message);
        }
        if (plan) {
            var updated = plan.updated ? new GlideDateTime(plan.updated).getNumericValue() : 0;
            if (updated && (nowMs - updated) > staleMs) {
                return done ? this._finalSet('complete', '')
                            : this._finalSet('failed', 'No progress for ' + this.ROW_STALE_HOURS + ' h on the install plan (' + state + '). ' +
                                                       this.failMessage(null, v, r.target));
            }
            return { u_status: (state === 'in_progress') ? 'installing' : 'queued' };
        }
        if (done) { return this._finalSet('complete', ''); }
        var started = r.started ? new GlideDateTime(r.started).getNumericValue() : 0;
        if (started && (nowMs - started) > staleMs) {
            return this._finalSet('failed', 'The install plan was not found' + (r.inst ? ' on the remote instance' : '') + '. ' + this.failMessage(null, v, r.target));
        }
        return null;
    },

    // Motivo dato dal target: senza markup e troncato. Se non si legge, la riga si
    // chiude lo stesso: l'esito viene dalla versione.
    // Un piano di suite e' condiviso da piu' righe: ognuna riceve solo il motivo dell'item
    // della sua app; un piano di una sola riga accetta anche quello di un altro item (dipendenza).
    _planReason: function(r) {
        if (!this._planMsgs) { this._planMsgs = {}; this._planShared = {}; }
        var key = r.plan + '|' + r.appId;
        if (this._planMsgs.hasOwnProperty(key)) { return this._planMsgs[key]; }
        var msg = '';
        try {
            if (!this._planShared.hasOwnProperty(r.plan)) {
                var g = new GlideRecord(this.LOG_TABLE);
                g.addQuery('u_remote_plan', r.plan);
                g.setLimit(2);
                g.query();
                this._planShared[r.plan] = g.next() && g.next();
            }
            msg = ('' + this.adapter.planMessage(r.plan, r.appId, this._planShared[r.plan])).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 500);
        } catch (e) {
            gs.warn('[PluginUpdater] remote monitor: the results of plan ' + r.plan + ' could not be read: ' + e);
        }
        this._planMsgs[key] = msg;
        return msg;
    },

    // run — corpo di monitorBatches. Restituisce { checked, finalized }.
    // Dopo il giro ricalcola il record di ogni batch con una riga finalizzata
    // (NPUInstallLog.refreshBatches).
    // `batchFilter` (opzionale) limita
    // la riconciliazione a un solo batch, cosi' "Refresh now" del Monitor puo'
    // allineare subito il log a tracker e versione installata senza aspettare il
    // ciclo di un minuto del job. Senza filtro riconcilia tutte le righe attive.
    // Non fa alcun controllo di ruolo: lo fanno i chiamanti (_guard / _guardServer).
    //
    // Invarianti:
    //   - worker, tracker e versioni sono letti con query "sys_id IN" per tutto
    //     il giro (non due get() per riga), e una riga viene scritta solo se
    //     qualcosa cambia (non un update() di ogni riga ogni minuto);
    //   - ogni scrittura e' condizionata allo stato letto (_casRow): job e
    //     Refresh now non si annullano a vicenda per un ciclo;
    //   - senza worker, 'complete' richiede una versione target;
    //   - worker non finale ma tracker radice Failed/Cancelled, o nessun
    //     progresso per ROW_STALE_HOURS: esito con la regola della versione;
    //   - percentuale dal tracker radice quando quella del worker e' vuota.
    run: function(batchFilter) {
        // NON si filtra su u_progress_id NOT NULL. Una riga
        // senza worker (tab chiuso durante il lancio, POST riuscita ma risposta
        // persa, failRow mai eseguita) non sarebbe guardata da nessun ciclo del
        // job: resterebbe 'queued' per sempre, il batch resterebbe 'running' a vita e
        // getActiveBatch continuerebbe a restituirlo. Entra nel ciclo e viene
        // valutata come le altre: verifica di versione, poi timeout.
        // Tutte le righe attive, a pagine (NPUInstallLog.activeRows).
        try { this._schedule().pass(batchFilter || ''); }
        catch (es) { gs.warn('[PluginUpdater] schedule check failed: ' + es); }
        var rows = this._log().activeRows(batchFilter, this.ACTIVE_STATUSES);
        // Righe con demo data lanciate dal browser con batch/install (decisione K):
        // con il claim scaduto e senza piano (risposta persa, aggancio fallito) il
        // piano si cerca dal marcatore nelle note prima di giudicarle.
        // Le righe di una suite (4.7c) si cercano col marcatore del batch, una volta per batch.
        var nowMs0 = new GlideDateTime().getNumericValue(), log0 = this._log(), cand = [], candB = [], seenB0 = {}, suites0 = {}, found0 = {};
        for (var c0 = 0; c0 < rows.length; c0++) {
            var rc = rows[c0];
            if (rc.plan || rc.pid || !log0.isClaim(rc.msg) || log0.claimFresh(rc.msg, nowMs0)) { continue; }
            cand.push(c0);
            if (!rc.demo && !seenB0.hasOwnProperty(rc.batch)) { seenB0[rc.batch] = true; candB.push(rc.batch); }
        }
        if (candB.length) { suites0 = log0.suiteBatchSet(candB); }
        for (var d1 = 0; d1 < cand.length; d1++) {
            var d0 = cand[d1], rd = rows[d0], isSuite = suites0.hasOwnProperty(rd.batch);
            if (!rd.demo && !isSuite) { continue; }
            try {
                var mk = isSuite ? log0.suiteMarker(rd.batch) : log0.LAUNCH_MARKER + rd.id;
                if (!found0.hasOwnProperty(mk)) { found0[mk] = this._sysId(this.adapter.findInstallPlan(mk)); }
                var dPlan = found0[mk];
                if (dPlan) { log0._attachPlan(rd, dPlan, '', true); rows[d0] = log0.rowSnap(rd.id) || rd; }
            } catch (ed) { gs.warn('[PluginUpdater] monitor: the install plan of row ' + rd.id + ' could not be searched: ' + ed); }
        }
        var ops = this.loadOps(this._log().pidsOf(rows));
        var verifyCache = this.loadVersions(this._log().appIdsOf(rows));
        var checked = 0, finalized = 0, nowMs = new GlideDateTime().getNumericValue(), batchLast = {}, touched = {};
        // Is the platform install queue still active? While any CICD install worker
        // is pending/running, the single-flight queue is draining — never time out
        // waiting rows (avoids false "did not start" on large/slow batches).
        // Un worker 'running' con l'operazione radice Failed/Cancelled
        // non tiene la coda attiva: altrimenti le righe senza worker non andrebbero
        // mai in timeout.
        // Senza righe attive la lettura dei worker non serve (non gira a vuoto
        // ogni minuto).
        var queueActive = rows.length ? (this.liveAnyWorkers('pending,running').length > 0) : false;
        // Righe di una schedulazione partita: hanno un piano e nessun progress id.
        var planIds = [], seenP0 = {};
        for (var p0 = 0; p0 < rows.length; p0++) {
            if (rows[p0].plan && !rows[p0].pid && !seenP0.hasOwnProperty(rows[p0].plan)) { seenP0[rows[p0].plan] = true; planIds.push(rows[p0].plan); }
        }
        var plans = planIds.length ? this.adapter.planStates(planIds) : {};

        // Le operazioni 'running' senza progresso da ROW_STALE_HOURS si
        // guardano con UNA visita per livelli dei loro alberi, condivisa (non
        // opTree per riga: fino a 10 query a ogni giro).
        var staleMs = this.ROW_STALE_HOURS * 3600000, stalePids = [];
        for (var s0 = 0; s0 < rows.length; s0++) {
            var op0 = rows[s0].pid ? this.opState(rows[s0].pid, ops) : null;
            if (op0 && !op0.terminal && op0.state === 'running' && op0.updatedMs && (nowMs - op0.updatedMs) > staleMs) { stalePids.push(rows[s0].pid); }
        }
        var trees = stalePids.length ? this._queueHealth().treesLastUpdated(stalePids) : {};

        for (var i = 0; i < rows.length; i++) {
            var r = rows[i], set = null, isFinal = false;
            checked++;
            var op = r.pid ? this.opState(r.pid, ops) : null;
            if (r.plan && !r.pid) {
                var vp = this.verify(r.appId, r.target, verifyCache);
                set = this._judgePlan(r, plans.hasOwnProperty(r.plan) ? plans[r.plan] : null, vp, !!r.target && vp.matches, nowMs);
                isFinal = !!(set && set.u_completed_at);
            } else if (!op) {
                // Worker not found. Under the single-flight CICD install queue the
                // worker is created only when this app's turn comes, so a missing
                // worker usually means "not started yet", not a failure.
                // 1) Source of truth: if the app already reached the target version,
                //    the install succeeded and the worker simply rotated away.
                //    Serve un target dichiarato.
                var ver = this.verify(r.appId, r.target, verifyCache);
                if (r.target && ver.matches) {
                    set = { u_status: 'complete', u_error_message: '', u_percent_complete: 100, u_completed_at: new GlideDateTime() };
                    isFinal = true;
                } else if (queueActive) {
                    // 2) Not installed yet. While the install queue is still active
                    //    (any CICD worker pending/running), keep waiting — never fail.
                    set = null;
                } else if (!r.pid && this._log().claimFresh(r.msg, nowMs)) {
                    // Il browser sta lanciando questa riga adesso.
                    set = null;
                } else {
                    // 3) Queue is idle: fail only if the batch has made no progress for
                    //    >60 min (genuinely stalled / install never enqueued).
                    if (!batchLast.hasOwnProperty(r.batch)) { batchLast[r.batch] = this._batchLastActivityMs(r.batch); }
                    var refMs = batchLast[r.batch] || new GlideDateTime(r.started).getNumericValue();
                    if (refMs && (nowMs - refMs) > 3600000) {
                        set = { u_status: 'failed', u_percent_complete: 100, u_completed_at: new GlideDateTime(),
                                u_error_message: r.pid
                                    ? 'Timed out: install did not start (install queue idle, no progress for 60 minutes)'
                                    : 'Timed out: the install was never launched (no progress worker was ever attached to this row)' };
                        isFinal = true;
                    }
                }
            } else if (op.terminal) {
                // La versione effettivamente installata è l'ARBITRO UNICO dell'esito.
                //
                // Attenzione: NON si può usare state_code come criterio di fallimento.
                // Misurato su questa istanza, il worker CICD chiude con
                // state='complete' + state_code='error' anche quando l'installazione
                // è andata a buon fine (723 righe su 725 con state_code='error'
                // avevano la versione target corretta). Usare state_code qui
                // significherebbe marcare come fallite centinaia di installazioni
                // riuscite: un falso negativo peggiore del falso positivo che
                // questo fix corregge.
                //
                // Il mismatch di versione, invece, è inequivocabile: se l'app non ha
                // raggiunto il target, l'update non è stato applicato. Vale anche per
                // worker/tracker failed, error o cancelled.
                var v = this.verify(r.appId, r.target, verifyCache);
                set = v.matches
                    ? { u_status: 'complete', u_error_message: '' }
                    : { u_status: 'failed', u_error_message: this.failMessage(op, v, r.target) };
                set.u_percent_complete = 100;
                set.u_completed_at = new GlideDateTime();
                isFinal = true;
            } else {
                // pending / running / sconosciuto
                // Solo 'running': un'operazione 'pending' puo' attendere a lungo in una
                // coda lenta o bloccata (quel caso lo segnala la scheda della coda).
                if (op.state === 'running' && op.updatedMs && (nowMs - op.updatedMs) > staleMs) {
                    // Nessun progresso su worker e tracker radice: guardo l'intero
                    // albero (i figli si aggiornano anche quando la radice no).
                    // Un albero troncato (oltre QH_TREE_CAP nodi o QH_TREE_DEPTH livelli)
                    // non e' verificabile: la riga non si chiude (decisione 2026-12-21).
                    var tree = trees.hasOwnProperty(r.pid) ? trees[r.pid] : { lastMs: 0, truncated: false };
                    var lastMs = Math.max(tree.lastMs || 0, op.updatedMs);
                    if (!tree.truncated && (nowMs - lastMs) > staleMs) {
                        var vs = this.verify(r.appId, r.target, verifyCache);
                        set = (r.target && vs.matches)
                            ? { u_status: 'complete', u_error_message: '' }
                            : { u_status: 'failed', u_error_message: ('No progress for ' + this.ROW_STALE_HOURS + ' h on the platform install (' +
                                op.state + '): ' + this.failMessage(op, vs, r.target)).substring(0, 1000) };
                        set.u_percent_complete = 100;
                        set.u_completed_at = new GlideDateTime();
                        isFinal = true;
                    }
                }
                if (!set) {
                    set = { u_status: (op.state === 'running') ? 'installing' : 'queued' };
                    if (op.pct) { set.u_percent_complete = op.pct; }
                }
            }
            if (set && this._log().differs(r, set) && this._log().casRow(r, set) && isFinal) { finalized++; touched[r.batch] = true; }
        }

        // Una sola lettura delle righe da riverificare, per entrambi i passaggi.
        var finals = this._reverifyCandidates(batchFilter);
        finalized += this._reverifyPass('cancelled', batchFilter, verifyCache, touched, finals);
        finalized += this._reverifyPass('failed', batchFilter, verifyCache, touched, finals);
        this._log().refreshBatches(touched);
        gs.info('[PluginUpdater] monitorBatches checked=' + checked + ' finalized=' + finalized);
        return { checked: checked, finalized: finalized };
    },

    // Riverifica delle righe finali che la versione installata puo' smentire (§10.1).
    //   cancelled — l'annullamento tocca solo il log: un'operazione
    //       gia' accodata puo' installarsi comunque. Righe chiuse nelle ultime 6 h,
    //       piu' TUTTE quelle con progress id (nessun limite di eta').
    //   failed — una riga segnata 'failed' dal browser (lancio
    //       dato per fallito, risposta persa) la cui app poi si installa. Righe
    //       chiuse nelle ultime 6 h, con una versione target.
    // Se la versione target risulta installata la riga diventa 'complete'.
    //
    // La versione installata dice che l'app e' installata, non CHI l'ha installata:
    // una riga failed/cancelled con pid non deve diventare 'complete' quando
    // l'install e' di un batch successivo, ne' perdere il motivo originale. Regole:
    //  - riga con pid: 'complete' solo se non c'e' una riga piu' recente della
    //    stessa app (_newerRow); se c'e', lo stato resta e il messaggio diventa
    //    "Superseded: ..." (una volta sola), con il motivo originale;
    //  - riga senza pid: regola di _ownsInstall;
    //  - il messaggio non si azzera mai: "Installed after re-check. Earlier: ...";
    //  - le cancelled con pid hanno un limite di eta' (REVERIFY_PID_DAYS).
    REVERIFY_PID_DAYS: 7,
    SUPERSEDED_PREFIX: 'Superseded: ',
    RECHECK_PREFIX: 'Installed after re-check. ',

    // Righe finali da riverificare, in UNA query. Insieme letto:
    //   (failed o cancelled) chiuse nelle ultime 6 h, piu' le cancelled con pid
    //   chiuse negli ultimi REVERIFY_PID_DAYS giorni; sempre con un target.
    // La forma A o (B e C) non si scrive con addOrCondition: si usa la forma
    // equivalente (A o B) e (A o C), dentro la finestra dei 7 giorni che contiene
    // entrambe. Ordine per u_completed_at decrescente: le righe delle ultime 6 h
    // sono le piu' recenti e vengono sempre lette per prime; al tetto si avvisa.
    REVERIFY_CAP: 600,

    _reverifyCandidates: function(batchFilter) {
        var g = new GlideRecord(this.LOG_TABLE);
        g.addQuery('u_status', 'IN', 'cancelled,failed');
        g.addNotNullQuery('u_target_version');
        g.addQuery('u_completed_at', '>=', gs.daysAgoStart(this.REVERIFY_PID_DAYS));
        var recent = gs.hoursAgo(6);
        g.addQuery('u_completed_at', '>=', recent).addOrCondition('u_status', 'cancelled');
        g.addQuery('u_completed_at', '>=', recent).addOrCondition('u_progress_id', 'ISNOTEMPTY', '');
        if (batchFilter) { g.addQuery('u_session_id', batchFilter); }
        this._whereInstance(g, this._instanceId());
        g.orderByDesc('u_completed_at');
        g.setLimit(this.REVERIFY_CAP);
        g.query();
        var out = [];
        while (g.next()) { out.push(this._log().snap(g)); }
        if (out.length >= this.REVERIFY_CAP) {
            gs.warn('[PluginUpdater] re-verify: ' + this.REVERIFY_CAP + ' final rows read, the cap of one pass: older rows are not re-checked in this pass');
        }
        return out;
    },

    // finals (facoltativo): le righe di _reverifyCandidates gia' lette dal chiamante.
    _reverifyPass: function(status, batchFilter, verifyCache, touched, finals) {
        var rows = [];
        // Niente test di verita' sull'array: nel Rhino del global un array vuoto e' falsy (v1 §15.17).
        if (finals === undefined || finals === null) { finals = this._reverifyCandidates(batchFilter); }
        for (var f = 0; f < finals.length; f++) { if (finals[f].status === status) { rows.push(finals[f]); } }
        var missing = [];
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].appId && !verifyCache.hasOwnProperty(rows[i].appId)) { missing.push(rows[i].appId); }
        }
        var more = this.loadVersions(missing);
        for (var m in more) { if (more.hasOwnProperty(m)) { verifyCache[m] = more[m]; } }
        var n = 0;
        for (var j = 0; j < rows.length; j++) {
            var r = rows[j];
            var v = this.verify(r.appId, r.target, verifyCache);
            if (!r.target || !v.matches) { continue; }
            // Una riga remota con un piano ha lanciato, anche senza progress id.
            if (r.pid || r.plan) {
                // L'install e' di una riga piu' recente: questa resta com'e'.
                var newer = this._newerRow(r);
                if (newer) {
                    if (r.msg.indexOf(this.SUPERSEDED_PREFIX) !== 0) {
                        this._log().casRow(r, { u_error_message: this.supersededMessage(newer, r.msg) });
                    }
                    continue;
                }
            } else if (!this._ownsInstall(r)) {
                // Una riga senza pid diventa 'complete' solo se
                // l'installazione e' sua (vedi _ownsInstall).
                continue;
            }
            if (this._log().casRow(r, { u_status: 'complete', u_error_message: this.recheckMessage(r.msg) })) { n++; if (touched) { touched[r.batch] = true; } }
        }
        return n;
    },

    // Riga piu' recente della stessa app, in qualsiasi batch. Non conta una
    // riga annullata senza pid: non ha mai lanciato nulla, quindi non puo' essere
    // sua l'install. Restituisce { batch, started } o null.
    _newerRow: function(r) {
        if (!r.appId || !r.started) { return null; }
        var g = new GlideRecord(this.LOG_TABLE);
        g.addQuery('u_store_app_id', r.appId);
        g.addQuery('sys_id', '!=', r.id);
        g.addQuery('u_started_at', '>', r.started);
        this._whereInstance(g, r.inst);
        g.addQuery('u_status', '!=', 'scheduled');
        var launched = g.addQuery('u_status', '!=', 'cancelled');
        launched.addOrCondition('u_progress_id', 'ISNOTEMPTY', '');
        g.orderByDesc('u_started_at');
        g.setLimit(1);
        g.query();
        if (!g.next()) { return null; }
        return { batch: '' + (g.getValue('u_session_id') || ''), started: '' + (g.getDisplayValue('u_started_at') || '') };
    },

    // Messaggi: il motivo originale resta sempre leggibile (campo da 1000 char).
    supersededMessage: function(newer, msg) {
        var head = this.SUPERSEDED_PREFIX + 'the application was installed by a later batch (' + newer.batch +
                   (newer.started ? ', ' + newer.started : '') + ').';
        return (msg ? head + ' Original reason: ' + msg : head).substring(0, 1000);
    },

    recheckMessage: function(msg) {
        if (!msg) { return ''; }
        if (msg.indexOf(this.RECHECK_PREFIX) === 0) { return msg.substring(0, 1000); }
        return (this.RECHECK_PREFIX + 'Earlier: ' + msg).substring(0, 1000);
    },

    // Una riga senza progress id ha davvero lanciato l'install? Non basta che la
    // versione target risulti installata: se la sessione scade durante il lancio
    // (o dopo Cancel queued) e l'utente rilancia l'app in un batch B, la riga del
    // batch A, che non ha mai fatto la POST, diventerebbe 'complete' e il batch A
    // dichiarerebbe un successo non suo.
    // Servono entrambe le condizioni:
    //  (a) esiste un'operazione di install radice per l'app creata dopo l'avvio
    //      della riga (stessa ricerca di findLaunch: il caso legittimo, con la
    //      risposta della POST persa, la soddisfa);
    //  (b) nessuna riga piu' recente della stessa app: se c'e', il rilancio
    //      appartiene a quella riga.
    _ownsInstall: function(r) {
        if (!r.appId || !r.started) { return false; }
        if (this._hasLaterRow(r)) { return false; }
        // Stessa ricerca di findLaunch (NPUBase._findRootOperation).
        var op = this._findRootOperation(r.appId, new GlideDateTime(r.started).getNumericValue());
        return op.available && !!op.id;
    },

    // Una riga della stessa app, sulla stessa istanza, avviata dopo questa.
    _hasLaterRow: function(r) {
        var newer = new GlideRecord(this.LOG_TABLE);
        newer.addQuery('u_store_app_id', r.appId);
        newer.addQuery('sys_id', '!=', r.id);
        newer.addQuery('u_started_at', '>', r.started);
        newer.addQuery('u_status', '!=', 'scheduled');
        this._whereInstance(newer, r.inst);
        newer.setLimit(1);
        newer.query();
        return newer.hasNext();
    },

    // Riga reclamata dal browser senza progress id: l'operazione di install che le
    // appartiene, '' se non c'e', null se le operazioni non si possono cercare.
    _claimedLaunch: function(r) {
        if (!r.appId || this._hasLaterRow(r)) { return ''; }
        var op = this._findRootOperation(r.appId, this._log().claimTimeMs(r.msg));
        return op.available ? op.id : null;
    },

    // Worker CICD e tracker radice per un insieme di progress id, in query
    // "sys_id IN" a blocchi. sys_progress_worker e sys_execution_tracker
    // condividono il sys_id del nodo radice (misurato).
    loadOps: function(pids) {
        var res = { w: {}, t: {} };
        var uniq = [], seen = {};
        for (var i = 0; i < pids.length; i++) {
            var p = this._sysId(pids[i]);
            if (p && !seen.hasOwnProperty(p)) { seen[p] = true; uniq.push(p); }
        }
        for (var c = 0; c < uniq.length; c += 400) {
            var chunk = uniq.slice(c, c + 400);
            var w = this.adapter.workerStatus(chunk);
            for (var wk in w) { if (w.hasOwnProperty(wk)) { res.w[wk] = w[wk]; } }
            var t = this.adapter.trackerStatus(chunk);
            for (var tk in t) { if (t.hasOwnProperty(tk)) { res.t[tk] = t[tk]; } }
        }
        return res;
    },

    // sys_id dei worker CICD di install negli stati indicati, tolti
    // quelli il cui tracker radice (stesso sys_id) e' Failed o Cancelled. Stessa
    // regola di _opState: con il tracker radice chiuso vale il tracker.
    // Un worker senza tracker resta attivo.
    liveInstallWorkers: function(states, workerName) {
        var ids = this.adapter.installWorkers(workerName || this.CICD_WORKER, states, 200);
        if (!ids.length) { return ids; }
        var ts = this._trackerStates();
        var dead = this.adapter.closedTrackers(ids, ts.v.failed + ',' + ts.v.cancelled);
        var out = [];
        for (var i = 0; i < ids.length; i++) { if (!dead.hasOwnProperty(ids[i])) { out.push(ids[i]); } }
        return out;
    },

    // Installazioni in corso adesso, per i soli conteggi (KPI Installing e card
    // di flotta): anche quelle lanciate con batch/install. Un batch con piu' app
    // conta 1. inFlightApps e i timeout del monitor non usano questa lista.
    runningInstalls: function() {
        return this.liveAnyWorkers('running');
    },

    // I tre worker di installazione: CICD, batch CICD e quello delle schedulazioni.
    liveAnyWorkers: function(states) {
        return this.liveInstallWorkers(states)
            .concat(this.liveInstallWorkers(states, this.CICD_BATCH_WORKER), this.liveInstallWorkers(states, this.PLATFORM_BATCH_WORKER));
    },

    // Stato combinato worker + tracker radice di un'operazione, o null se
    // nessuno dei due esiste. state: pending|running|complete|success|failed|
    // error|cancelled. active/final ne derivano.
    //   - senza worker vale il tracker (install fallita prima di partire);
    //   - worker ancora pending/running ma tracker radice Failed o
    //     Cancelled (es. dopo uno sblocco della coda): vale il tracker;
    //   - worker gia' finale ma tracker radice ancora pending/running:
    //     l'installazione sta ancora lavorando, quindi 'running';
    //   - percentuale del tracker quando quella del worker manca.
    opState: function(pid, ops) {
        var w = ops.w.hasOwnProperty(pid) ? ops.w[pid] : null;
        var t = ops.t.hasOwnProperty(pid) ? ops.t[pid] : null;
        if (!w && !t) { return null; }
        var names = this._trackerStates().name;
        var tName = t ? (names[t.state] || '') : '';
        if (tName === 'successful') { tName = 'complete'; }
        var tFinal = (tName === 'complete' || tName === 'failed' || tName === 'cancelled');
        var tActive = (tName === 'pending' || tName === 'running');
        var state;
        if (w) {
            state = w.state.toLowerCase();
            var wActive = (state === 'pending' || state === 'running');
            if (wActive && (tName === 'failed' || tName === 'cancelled')) { state = tName; }
            else if (!wActive && tActive) { state = 'running'; }
        } else {
            // Solo tracker, con uno stato fuori dai cinque noti: state='' non e' ne'
            // terminale ne' running, e la riga resterebbe 'queued' per sempre. Vale
            // come "nessuna operazione": regola della versione, poi il timeout di
            // 60 minuti.
            if (!tFinal && !tActive) { return null; }
            state = tName;
        }
        var updated = '';
        if (w && w.updated > updated) { updated = w.updated; }
        if (t && t.updated > updated) { updated = t.updated; }
        return {
            id:          pid,
            source:      w ? 'worker' : 'tracker',
            state:       state,
            active:      (state === 'pending' || state === 'running'),
            // 'terminal', non 'final': in Rhino 'final' e' una parola riservata (ES3)
            // e come chiave non quotata rompe il parse dell'intero Script Include.
            terminal:    (state === 'complete' || state === 'success' || state === 'failed' || state === 'error' || state === 'cancelled'),
            message:     w ? w.message : (t ? t.message : ''),
            error:       w ? w.error : '',
            pct:         (w && w.pct) ? w.pct : (t ? t.pct : 0),
            trackerFail: (t && tFinal && tName !== 'complete') ? t.message.trim() : '',
            updatedMs:   updated ? new GlideDateTime(updated).getNumericValue() : 0
        };
    },

    // Versione installata per un insieme di sys_store_app: appId -> versione,
    // o null se il record non esiste. E' la cache usata da _verify.
    loadVersions: function(appIds) {
        var cache = {}, uniq = [];
        for (var i = 0; i < appIds.length; i++) {
            var a = this._sysId(appIds[i]);
            if (a && !cache.hasOwnProperty(a)) { cache[a] = null; uniq.push(a); }
        }
        for (var c = 0; c < uniq.length; c += 400) {
            var found = this.adapter.installedVersions(uniq.slice(c, c + 400));
            for (var k in found) { if (found.hasOwnProperty(k)) { cache[k] = found[k]; } }
        }
        return cache;
    },

    // _verify — confronta la versione installata con il target. `cache` è opzionale:
    // monitorBatches lo passa per non ripetere la stessa lettura su sys_store_app
    // a ogni giro del job (le righe di un batch puntano spesso alla stessa app).
    // matches = true quando la versione installata è >= target (vedi _cmpVer).
    verify: function(appSysId, target, cache) {
        appSysId = this._sysId(appSysId);
        if (!appSysId) { return { matches: false, current: '' }; }
        var cur;
        if (cache && cache.hasOwnProperty(appSysId)) {
            cur = cache[appSysId];
        } else {
            var found = this.adapter.storeApp(appSysId);
            cur = found ? found.version : null;
            if (cache) { cache[appSysId] = cur; }
        }
        if (cur === null) { return { matches: false, current: '' }; }
        // Nessun target dichiarato: non c'è nulla da verificare, non fallire.
        if (!target) { return { matches: true, current: cur }; }
        return { matches: (this._cmpVer(cur, target) >= 0), current: cur };
    },

    // Messaggio d'errore leggibile. Il fatto constatato (la versione non è cambiata)
    // viene prima, perché è l'unica informazione affidabile; l'eventuale errore del
    // worker viene accodato solo se aggiunge qualcosa di leggibile.
    failMessage: function(w, v, target) {
        var base;
        if (v && !v.matches) {
            base = v.current
                ? ('Install did not apply: still at ' + v.current + ', below the target ' + target)
                : 'Install did not apply: application record not found';
        } else {
            base = 'Install failed';
        }
        var m = ('' + ((w && (w.error || w.message)) || '')).trim();
        // "Executing queued operation" è il messaggio residuo del worker: non informa.
        var useless = !m || m.toLowerCase().indexOf('executing queued operation') !== -1;
        // In quel caso il motivo vero si cerca sul tracker (§19.13).
        if (useless && w && w.source === 'worker' && w.id) {
            // _opState porta gia' il messaggio del tracker radice.
            m = w.trackerFail || '';
        }
        if (m && m.toLowerCase().indexOf('executing queued operation') === -1) {
            base += ' — ' + m;
        }
        return base.substring(0, 1000);
    },

    // Most recent completion time (ms) across a batch — used to detect a stalled queue.
    _batchLastActivityMs: function(batch) {
        if (!batch) { return 0; }
        var gr = new GlideRecord(this.LOG_TABLE);
        gr.addQuery('u_session_id', batch);
        gr.addNotNullQuery('u_completed_at');
        gr.orderByDesc('u_completed_at');
        gr.setLimit(1);
        gr.query();
        if (gr.next()) { return new GlideDateTime(gr.getValue('u_completed_at')).getNumericValue(); }
        return 0;
    },

    // -----------------------------------------------------------------------
    // cancelRemaining — param: batch. Annulla le righe ancora in attesa che la
    // piattaforma NON ha ancora preso in carico.
    //
    // L'annullamento tocca solo il log: non esiste
    // un'API verificata per togliere un'operazione dalla coda della piattaforma
    // (§19.12). Quindi:
    //   - riga con progress id il cui worker o tracker radice e' pending/running:
    //     resta 'queued' (o diventa 'installing') e viene contata in
    //     alreadyQueued / alreadyStarted — si installera' comunque;
    //   - worker gia' finale: esito con la stessa regola di run (versione
    //     installata come arbitro), non 'cancelled';
    //   - riga in lancio dal browser (claim recente): non si tocca
    //     (launching), il browser la salta da solo se non l'ha ancora inviata;
    //   - solo le righe senza progress id, o senza worker ne' tracker, diventano
    //     'cancelled'. La scrittura e' condizionata (_casRow): se nel frattempo la
    //     riga e' cambiata, non viene sovrascritta.
    // -----------------------------------------------------------------------
    cancelRemaining: function(batch) {
        batch = ('' + (batch || '')).trim();
        if (!batch) { return this._err('bad_request', 'batch required'); }
        if (this._log().otherInstanceBatch(batch)) { return this._err('bad_request', 'This batch belongs to another instance.'); }
        if (this._instanceId()) { return this._cancelRemote(batch); }
        var rows = this._log().activeRows(batch, 'queued');
        var ops = this.loadOps(this._log().pidsOf(rows));
        var verifyCache = this.loadVersions(this._log().appIdsOf(rows));
        var res = { cancelled: 0, alreadyQueued: 0, alreadyStarted: 0, installed: 0, failed: 0, launching: 0, changed: 0, stalePending: 0 };
        var nowMs = new GlideDateTime().getNumericValue(), who = '' + gs.getUserName();
        var suite = rows.length ? this._log().suiteBatchSet([batch]).hasOwnProperty(batch) : false, found = {};
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            // Con un piano (schedulazione partita) l'installazione e' gia' sulla piattaforma.
            if (r.plan && !r.pid) { res.alreadyQueued++; continue; }
            if (!r.pid && this._log().claimFresh(r.msg, nowMs)) { res.launching++; continue; }
            var v = this.verify(r.appId, r.target, verifyCache);
            if (r.target && v.matches) {
                if (this._log().casRow(r, { u_status: 'complete', u_error_message: '', u_percent_complete: 100, u_completed_at: new GlideDateTime() })) { res.installed++; }
                else { res.changed++; }
                continue;
            }
            // Suite e demo data: la POST batch/install del browser non crea un worker
            // per riga. Con il claim scaduto e senza piano (risposta persa) il piano
            // si cerca dal marcatore prima di annullare; se la ricerca non riesce
            // la riga non si tocca.
            if (!r.pid && (suite || r.demo) && this._log().isClaim(r.msg)) {
                var log = this._log(), marker = suite ? log.suiteMarker(batch) : log.LAUNCH_MARKER + r.id;
                if (!found.hasOwnProperty(marker)) {
                    try { found[marker] = this._sysId(this.adapter.findInstallPlan(marker)); }
                    catch (e) { found[marker] = null; gs.warn('[PluginUpdater] cancelRemaining: the install plan of batch ' + batch + ' could not be searched: ' + e); }
                }
                if (found[marker] === null) { res.launching++; continue; }
                if (found[marker]) { log._attachPlan(r, found[marker], '', true); res.alreadyQueued++; continue; }
            }
            // Claim scaduto e nessun progress id: la POST puo' essere partita senza che la
            // riga sia stata collegata. Prima di dire "non partita" si cerca l'operazione.
            if (!r.pid && !suite && !r.demo && this._log().isClaim(r.msg)) {
                var pid = this._claimedLaunch(r);
                if (pid === null) { res.launching++; continue; }
                if (pid) {
                    if (this._log().casRow(r, { u_progress_id: pid, u_error_message: '' })) { res.alreadyQueued++; }
                    else { res.changed++; }
                    continue;
                }
            }
            var op = r.pid ? this.opState(r.pid, ops) : null;
            // Un'operazione Pending ferma da piu' di PENDING_STALE_HOURS
            // non verra' piu' eseguita (coda scaduta, padlock puliti a mano): la riga
            // resterebbe 'queued' per sempre e Cancel queued non la toglierebbe. Si
            // annulla, su richiesta esplicita dell'admin. Se l'install avviene
            // comunque, la riverifica delle cancelled con pid la porta a 'complete'.
            var stalePending = !!(op && op.state === 'pending' && op.updatedMs &&
                                  (nowMs - op.updatedMs) > this.PENDING_STALE_HOURS * 3600000);
            if (stalePending) {
                if (this._log().casRow(r, { u_status: 'cancelled', u_percent_complete: 100, u_completed_at: new GlideDateTime(),
                                            u_error_message: 'Cancelled by ' + who + ': the platform operation stayed Pending for ' +
                                                             Math.round((nowMs - op.updatedMs) / 3600000) + ' h' })) { res.cancelled++; res.stalePending++; }
                else { res.changed++; }
                continue;
            }
            if (op && op.active) {
                // Gia' presa in carico dalla piattaforma: non annullabile.
                if (op.state === 'running') {
                    // Un CAS fallito vuol dire che la riga e' cambiata nel
                    // frattempo: contarla come avviata sarebbe falso.
                    if (this._log().casRow(r, { u_status: 'installing' })) { res.alreadyStarted++; }
                    else { res.changed++; }
                } else {
                    res.alreadyQueued++;
                }
                continue;
            }
            if (op && op.terminal) {
                // Worker/tracker gia' chiuso sotto il target: stesso esito di run.
                if (this._log().casRow(r, { u_status: 'failed', u_error_message: this.failMessage(op, v, r.target),
                                      u_percent_complete: 100, u_completed_at: new GlideDateTime() })) { res.failed++; }
                else { res.changed++; }
                continue;
            }
            if (this._log().casRow(r, { u_status: 'cancelled', u_error_message: 'Cancelled by ' + who + ' before the install started',
                                  u_percent_complete: 100, u_completed_at: new GlideDateTime() })) { res.cancelled++; }
            else { res.changed++; }
        }
        res.kept = res.alreadyStarted + res.installed;   // campo mantenuto per compatibilita'
        gs.info('[PluginUpdater] cancelRemaining batch=' + batch + ' cancelled=' + res.cancelled + ' alreadyQueued=' + res.alreadyQueued +
                ' alreadyStarted=' + res.alreadyStarted + ' installed=' + res.installed + ' failed=' + res.failed +
                ' launching=' + res.launching + ' changed=' + res.changed + ' stalePending=' + res.stalePending);
        if (res.cancelled || res.installed || res.failed) { this._log().refreshBatch(batch); }
        return this._ok(res);
    },

    // Remoto: si annullano solo le righe mai reclamate. Una riga con un claim o un
    // piano e' (o puo' essere) gia' sul target: la chiude il monitor. Nessuna
    // chiamata al target.
    _cancelRemote: function(batch) {
        var log = this._log(), rows = log.activeRows(batch, 'queued'), who = '' + gs.getUserName();
        var res = { cancelled: 0, alreadyQueued: 0, alreadyStarted: 0, installed: 0, failed: 0, launching: 0, changed: 0, stalePending: 0 };
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            if (r.plan || r.pid) { res.alreadyQueued++; continue; }
            if (log.isClaim(r.msg)) { res.launching++; continue; }
            if (log.casRow(r, { u_status: 'cancelled', u_error_message: 'Cancelled by ' + who + ' before the install started',
                                u_percent_complete: 100, u_completed_at: new GlideDateTime() })) { res.cancelled++; }
            else { res.changed++; }
        }
        res.kept = 0;
        gs.info('[PluginUpdater] cancelRemaining remote batch=' + batch + ' cancelled=' + res.cancelled + ' alreadyQueued=' + res.alreadyQueued +
                ' launching=' + res.launching + ' changed=' + res.changed);
        if (res.cancelled) { log.refreshBatch(batch); }
        return this._ok(res);
    },

    type: 'NPUReconciler'

});
