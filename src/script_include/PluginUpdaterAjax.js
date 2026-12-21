var PluginUpdaterAjax = Class.create();
PluginUpdaterAjax.prototype = Object.extendsObject(AbstractAjaxProcessor, {

    // =======================================================================
    // Now Plugin Updater 2.0 — façade GlideAjax (v2 spec AR1, AR5).
    // Autore: Gianmario Marongiu
    //
    // Unico Script Include client-callable dell'app. Fa solo tre cose:
    //   1. guard: ogni metodo richiede il ruolo admin (il server e' l'arbitro);
    //   2. parametri: legge sysparm_<nome> (o <nome>) e li passa ai moduli;
    //   3. risposta: serializza il contratto unico AR5
    //        { ok, code, error, data, apiVersion }
    //      code: ok | forbidden | bad_request | not_found | conflict | error.
    //      Un'eccezione non gestita diventa code 'error' invece di una risposta
    //      vuota. La UI confronta apiVersion con la propria e, se diverse, chiede
    //      di ricaricare la pagina.
    //
    // La logica vive nei moduli Global NPU* (non client-callable):
    //   NPUBase (base comune), NPUCatalog, NPUStoreSync, NPUInstallLog,
    //   NPUReconciler, NPUQueueHealth.
    // Ogni richiesta crea un solo contesto condiviso (_ctx): i moduli si
    // ritrovano tra loro e leggono una volta sola gli stati del tracker.
    // Ogni sys_id preso dal client e' validato a 32 caratteri esadecimali nei
    // moduli (NPUBase._sysId) prima di entrare in una query.
    // =======================================================================

    // Versione del contratto client/server: cambia a ogni release (spec v2 O3).
    API_VERSION: '2.0.0',

    // ---- contesto e moduli ----
    _ctx: function() {
        if (!this._shared) { this._shared = { mods: {}, states: null }; }
        return this._shared;
    },
    // Punto di innesto dell'adapter (AR1): oggi sempre locale (null = adapter locale).
    _m: function() { return new NPUBase(null, this._ctx()); },
    _catalog:     function() { return this._m()._catalog(); },
    _storeSync:   function() { return this._m()._storeSync(); },
    _log:         function() { return this._m()._log(); },
    _reconciler:  function() { return this._m()._reconciler(); },
    _queueHealth: function() { return this._m()._queueHealth(); },

    // ---- guard ----
    _guard: function() { return gs.hasRole('admin'); },

    // Guard per i metodi eseguiti dallo Scheduled Job (contesto server, non client).
    // A differenza di _guard() logga a gs.error(): se il job venisse riconfigurato con
    // un "Run as" senza privilegi il monitoraggio si fermerebbe altrimenti in silenzio,
    // lasciando i batch appesi per sempre.
    _guardServer: function(who) {
        if (gs.hasRole('admin')) { return true; }
        gs.error('[PluginUpdater] ' + who + ' aborted: caller "' + gs.getUserName() +
                 '" lacks the admin role. Check the "Run as" user on the monitor Scheduled Job.');
        return false;
    },

    // ---- parametri ----
    _p: function(name) {
        var v = this.getParameter('sysparm_' + name);
        if (v === null || v === undefined || ('' + v) === '') { v = this.getParameter(name); }
        return (v === null || v === undefined) ? '' : ('' + v);
    },

    // ---- risposta AR5 ----
    _send: function(res) {
        res = res || { ok: false, code: 'error', error: 'No result', data: null };
        return JSON.stringify({
            ok:         !!res.ok,
            code:       '' + (res.code || (res.ok ? 'ok' : 'error')),
            error:      '' + (res.error || ''),
            data:       (res.data === undefined) ? null : res.data,
            apiVersion: this.API_VERSION
        });
    },
    _okRes:  function(data) { return { ok: true, code: 'ok', error: '', data: data }; },
    _errRes: function(code, error, data) { return { ok: false, code: code, error: '' + (error || ''), data: (data === undefined) ? null : data }; },

    // Esegue fn (che restituisce un risultato { ok, code, error, data }) dopo il
    // guard admin. Un'eccezione diventa code 'error' e finisce nel log di sistema.
    _run: function(method, fn) {
        if (!this._guard()) { return this._send(this._errRes('forbidden', 'forbidden: admin role required')); }
        try {
            return this._send(fn.call(this));
        } catch (e) {
            gs.error('[PluginUpdater] ' + method + ' failed: ' + e);
            return this._send(this._errRes('error', method + ' failed on the server: ' + e));
        }
    },

    // =======================================================================
    // Catalogo
    // =======================================================================

    // getInstanceInfo — { versionLabel, rawBuild, installsRunning, instanceName,
    // dataCenter, dbType, lastUpgraded, lastStoreSync }. Non usato dalla UI 1.7+
    // (che usa getHomeData); resta per compatibilita' (spec v2 SEC2).
    getInstanceInfo: function() {
        return this._run('getInstanceInfo', function() { return this._okRes(this._catalog().instanceInfo()); });
    },

    // getUpdatableApps — { apps:[...], appsUpToDate, inFlight:[...], impact, impactError? }
    getUpdatableApps: function() {
        return this._run('getUpdatableApps', function() { return this._okRes(this._catalog().updatableApps()); });
    },

    // getUpdateImpact — param: scopes (CSV, opzionale).
    // v1.7.1 (F17) — un'eccezione qui produceva una risposta vuota, che il
    // dialog di conferma mostrava come "nessun'altra app": un falso negativo.
    // L'errore torna esplicito e il client lo mostra come avviso.
    getUpdateImpact: function() {
        return this._run('getUpdateImpact', function() {
            var scopes = this._p('scopes').trim();
            try { return this._okRes(this._catalog().updateImpact(scopes)); }
            catch (e) {
                gs.warn('[PluginUpdater] getUpdateImpact failed: ' + e);
                return this._errRes('error', 'The dependency impact could not be computed: ' + e);
            }
        });
    },

    // getHomeData — info istanza + app aggiornabili + coda (versione leggera) in
    // una sola chiamata. Ogni parte fallisce in modo indipendente: la risposta e'
    // ok e porta infoError / appsError / queueHealthError.
    getHomeData: function() {
        return this._run('getHomeData', function() {
            var out = {};
            try { out.info = this._catalog().instanceInfo(); }
            catch (e) { out.info = {}; out.infoError = '' + e; }
            try { out.appData = this._catalog().updatableApps(); }
            catch (e2) { out.appData = { apps: [], inFlight: [], appsUpToDate: 0 }; out.appsError = '' + e2; }
            // v1.7.0 — stato della coda in versione leggera ({ status, waiting }).
            try { out.queueHealth = this._queueHealth().health(false); }
            catch (e3) { out.queueHealth = { status: 'unavailable', waiting: 0 }; out.queueHealthError = '' + e3; }
            return this._okRes(out);
        });
    },

    // =======================================================================
    // Store sync
    // =======================================================================

    syncStore: function() {
        return this._run('syncStore', function() { return this._storeSync().start(); });
    },

    getSyncProgress: function() {
        return this._run('getSyncProgress', function() { return this._storeSync().progress(); });
    },

    // =======================================================================
    // Batch e righe di log
    // =======================================================================

    // createBatch — param: apps (JSON array [{ sysId, name, depVersions }]).
    createBatch: function() {
        return this._run('createBatch', function() {
            var apps;
            try { apps = JSON.parse(this._p('apps') || '[]'); } catch (e) { return this._errRes('bad_request', 'apps is not valid JSON', { skipped: [] }); }
            // Niente test di verita' sull'array: nel Rhino del global un array vuoto
            // e' falsy (spec v1 §15.17).
            if (apps === null || typeof apps !== 'object' || typeof apps.length !== 'number') { return this._errRes('bad_request', 'apps must be an array', { skipped: [] }); }
            return this._log().createBatch(apps);
        });
    },

    getMyLatestBatch: function() {
        return this._run('getMyLatestBatch', function() { return this._log().myLatestBatch(); });
    },

    getActiveBatch: function() {
        return this._run('getActiveBatch', function() { return this._log().activeBatch(); });
    },

    listBatches: function() {
        return this._run('listBatches', function() { return this._log().listBatches(); });
    },

    // getBatchStatus — params: batch, reconcile ('1'), deps ('active');
    // 2.0 (N02): status (CSV), offset, limit, order ('name' | 'active');
    // 2.0 (PN1): since (token di una risposta precedente → {unchanged:true} se nulla e' cambiato).
    getBatchStatus: function() {
        return this._run('getBatchStatus', function() {
            return this._log().batchStatus(this._p('batch'), this._p('reconcile') === '1', this._p('deps') === 'active', {
                status: this._p('status'),
                offset: this._p('offset'),
                limit:  this._p('limit'),
                order:  this._p('order'),
                since:  this._p('since')
            });
        });
    },

    // cancelRemaining — param: batch.
    cancelRemaining: function() {
        return this._run('cancelRemaining', function() { return this._reconciler().cancelRemaining(this._p('batch')); });
    },

    // claimRow — param: log_sys_id. Rifiuto = code 'conflict', data { reason, status }.
    claimRow: function() {
        return this._run('claimRow', function() { return this._log().claimRow(this._p('log_sys_id')); });
    },

    // findLaunch — param: log_sys_id. data { found, progressId?, status?, unknown? }.
    findLaunch: function() {
        return this._run('findLaunch', function() { return this._log().findLaunch(this._p('log_sys_id')); });
    },

    // attachWorker — params: log_sys_id, progress_id.
    attachWorker: function() {
        return this._run('attachWorker', function() {
            return this._log().attachWorker(this._p('log_sys_id'), this._p('progress_id'));
        });
    },

    // failRow — params: log_sys_id, message.
    failRow: function() {
        return this._run('failRow', function() { return this._log().failRow(this._p('log_sys_id'), this._p('message')); });
    },

    // failRows — params: log_sys_ids (CSV), message.
    failRows: function() {
        return this._run('failRows', function() { return this._log().failRows(this._p('log_sys_ids'), this._p('message')); });
    },

    // monitorBatches — Scheduled Job "Plugin Updater - Monitor Batches" (ogni minuto,
    // server-side, nessun parametro): new global.PluginUpdaterAjax().monitorBatches().
    // La versione installata e' l'arbitro unico dell'esito (v1.4.0, spec v1 §10).
    // Il job ignora il valore restituito; la forma e' comunque quella AR5.
    monitorBatches: function() {
        if (!this._guardServer('monitorBatches')) { return this._send(this._errRes('forbidden', 'forbidden: admin role required')); }
        try {
            return this._send(this._okRes(this._reconciler().run('')));
        } catch (e) {
            gs.error('[PluginUpdater] monitorBatches failed: ' + e);
            return this._send(this._errRes('error', 'monitorBatches failed: ' + e));
        }
    },

    // =======================================================================
    // Coda di installazione della piattaforma
    // =======================================================================

    // getQueueHealth — sola lettura. data:
    // { status: healthy|busy|blocked|unavailable, waiting, thresholdHours,
    //   checkedAt, releasable, queue:{byState,maxAttempts,oldest}, owners:[...],
    //   ownersTruncated, reason? }
    //   healthy     nessun padlock 'r*' (le operazioni in coda vengono servite)
    //   busy        padlock 'r*' di un albero aggiornato entro la soglia
    //   blocked     padlock 'r*' di un albero fermo oltre la soglia, anche senza
    //               messaggi in attesa: il lock blocchera' la prossima install
    //   unavailable tabelle o campi attesi assenti (altra release), o eccezione
    // 'unavailable' e' uno stato della coda, non un errore della chiamata: la
    // risposta resta ok. releasable dice solo se lo sblocco puo' essere proposto:
    // il server rifa' comunque tutte le verifiche in releaseStuckOperation.
    getQueueHealth: function() {
        return this._run('getQueueHealth', function() {
            try { return this._okRes(this._queueHealth().health(true)); }
            catch (e) {
                gs.warn('[PluginUpdater] getQueueHealth failed: ' + e);
                return this._okRes({ status: 'unavailable', reason: 'error', error: '' + e, waiting: 0, owners: [], releasable: false });
            }
        });
    },

    // releaseStuckOperation — params: tracker_id, confirm_no_active_tx ('true').
    // Equivalente server dello sblocco manuale: verifiche, backup, tracker a
    // Failed, cancellazione dei soli padlock 'r*<tracker_id>'. Idempotente: se
    // l'operazione non possiede piu' lock risponde ok con { released:false }.
    // Un rifiuto (nessuna modifica) e' code 'conflict' con il dettaglio in data;
    // un rilascio parziale e' ok con data.ok=false.
    releaseStuckOperation: function() {
        return this._run('releaseStuckOperation', function() {
            var id = this._m()._sysId(this._p('tracker_id'));
            var ack = this._p('confirm_no_active_tx').trim();
            if (!id) { return this._errRes('bad_request', 'tracker_id required', { ok: false, released: false }); }
            if (ack !== 'true') {
                return this._errRes('bad_request', 'Confirmation required: check Active Transactions first and confirm that no transaction of this install is still running.',
                                    { ok: false, released: false });
            }
            var r;
            try { r = this._queueHealth().release(id); }
            catch (e) {
                gs.error('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + gs.getUserName() + ' failed: ' + e);
                return this._errRes('error', '' + e, { ok: false, released: false });
            }
            if (!r.ok && !r.released) { return this._errRes('conflict', r.error || 'Release refused', r); }
            return this._okRes(r);
        });
    },

    type: 'PluginUpdaterAjax'
});
