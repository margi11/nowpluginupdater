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
    //   NPUReconciler, NPUQueueHealth, NPUFleet (card e snapshot), NPUInstances (registro e connection test,
    //   che chiama le istanze remote tramite NPURemote).
    // I moduli leggono la piattaforma dall'adapter: NPULocalAdapter, oppure
    // NPURemoteAdapter quando un metodo di REMOTE_METHODS riceve `instance`.
    // Ogni richiesta crea un solo contesto condiviso (_ctx): i moduli si
    // ritrovano tra loro e leggono una volta sola gli stati del tracker.
    // Ogni sys_id preso dal client e' validato a 32 caratteri esadecimali nei
    // moduli (NPUBase._sysId) prima di entrare in una query.
    // =======================================================================

    // Versione del contratto client/server: cambia a ogni release (spec v2 O3).
    API_VERSION: '2.0.1',

    // ---- contesto e moduli ----
    _ctx: function() {
        if (!this._shared) { this._shared = { mods: {}, states: null }; }
        return this._shared;
    },
    // Punto di innesto dell'adapter (AR1): null = NPULocalAdapter.
    _m: function() { return new NPUBase(this._remoteAdapter || null, this._ctx()); },
    _catalog:     function() { return this._m()._catalog(); },
    _storeSync:   function() { return this._m()._storeSync(); },
    _log:         function() { return this._m()._log(); },
    _reconciler:  function() { return this._m()._reconciler(); },
    _queueHealth: function() { return this._m()._queueHealth(); },
    _instances:   function() { return new NPUInstances(null, this._ctx()); },
    _fleet:       function() { return this._m()._fleet(); },
    _schedule:    function() { return this._m()._schedule(); },
    _suite:       function() { return this._m()._suite(); },
    _preflight:   function() { return this._m()._preflight(); },

    // ---- guard (RO1-RO2) ----
    // admin: ogni metodo. VIEWER_ROLE: solo i metodi di READ_METHODS (Home/Fleet,
    // matrice, Monitor, storico, coda, suite in sola lettura). Il server e' l'unico
    // guardiano: la UI nasconde le azioni, ma un metodo fuori elenco e' rifiutato qui.
    // refreshSnapshot/refreshLive riscrivono solo la cache della console (decisione 5 del piano di fase 5).
    VIEWER_ROLE: 'npu_viewer',
    READ_METHODS: { getUpdatableApps: true, getUpdateImpact: true, getHomeData: true,
                    listInstances: true, getFleet: true, refreshSnapshot: true, refreshLive: true,
                    getMatrixColumn: true, getFleetRun: true, getSyncProgress: true,
                    getSuites: true, listSchedules: true,
                    getMyLatestBatch: true, getActiveBatch: true, listBatches: true, getBatchStatus: true,
                    getQueueHealth: true },
    _isAdmin: function() { return gs.hasRole('admin'); },
    _guard: function(method) {
        if (this._isAdmin()) { return true; }
        return this.READ_METHODS.hasOwnProperty(method) && gs.hasRole(this.VIEWER_ROLE);
    },

    // ---- istanza di destinazione (AR1) ----
    // Ogni metodo accetta `instance` (vuoto = istanza locale). Solo quelli di
    // REMOTE_METHODS (letture 2.6, batch e lancio 2.7, sync e coda 2.9, Monitor 2.11) lavorano su un'altra istanza; per gli altri
    // un valore non vuoto e' rifiutato: non si deve mai eseguire in locale una
    // richiesta destinata a un'altra istanza. I metodi del registro lavorano sulla
    // console, e per testInstance, refreshSnapshot, refreshLive e getMatrixColumn `instance` e' il target.
    REGISTRY_METHODS: { listInstances: true, testInstance: true, getFleet: true, refreshSnapshot: true, refreshLive: true, getMatrixColumn: true, getFleetRun: true },
    REMOTE_METHODS:   { getHomeData: true, getUpdatableApps: true, getUpdateImpact: true, createBatch: true, launchRemote: true,
                        syncStore: true, getSyncProgress: true, getQueueHealth: true,
                        listBatches: true, getMyLatestBatch: true, getActiveBatch: true, getBatchStatus: true,
                        cancelRemaining: true, failRows: true,
                        rescheduleBatch: true, cancelSchedule: true, listSchedules: true, nextSlot: true,
                        getSuites: true, getSuitePlan: true, createSuiteBatch: true, launchSuite: true,
                        getPreflight: true, relaunchCandidates: true },

    // Controlla l'istanza PRIMA di leggere (registro, allow-list, alias) e prepara
    // l'adapter remoto. Restituisce null o il risultato di rifiuto.
    _useInstance: function(method, id) {
        if (!this.REMOTE_METHODS.hasOwnProperty(method)) {
            return this._errRes('bad_request', 'Remote instances are not supported yet for this operation.');
        }
        var t = new NPURemote().target(id);
        if (!t.ok) { return this._errRes(this._remoteCode(t.code), t.error); }
        this._remoteAdapter = new NPURemoteAdapter(t.id);
        return null;
    },

    // Codice di NPURemote -> codice AR5. 'forbidden' resta riservato al guard admin.
    _remoteCode: function(code) { return (code === 'bad_request' || code === 'not_found') ? code : 'error'; },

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
            apiVersion: this.API_VERSION,
            // RO2: la UI nasconde le azioni di scrittura quando canWrite e' false.
            canWrite:   this._isAdmin()
        });
    },
    _okRes:  function(data) { return { ok: true, code: 'ok', error: '', data: data }; },
    _errRes: function(code, error, data) { return { ok: false, code: code, error: '' + (error || ''), data: (data === undefined) ? null : data }; },

    // Esegue fn (che restituisce un risultato { ok, code, error, data }) dopo il
    // guard admin. Un'eccezione diventa code 'error' e finisce nel log di sistema.
    _run: function(method, fn) {
        if (!this._guard(method)) { return this._send(this._errRes('forbidden', 'forbidden: admin role required')); }
        try {
            var instance = this.REGISTRY_METHODS.hasOwnProperty(method) ? '' : this._p('instance').trim();
            if (instance) {
                var refused = this._useInstance(method, instance);
                if (refused && method === 'getPreflight') {
                    return this._send(this._okRes({ checkedAt: '' + new GlideDateTime().getValue(), mode: this._p('mode') || 'now', blocked: true, excluded: [],
                        checks: [{ id: 'remote', level: 'block', message: refused.error, action: 'test' }] }));
                }
                if (refused) { return this._send(refused); }
            }
            return this._send(fn.call(this));
        } catch (e) {
            gs.error('[PluginUpdater] ' + method + ' failed: ' + e);
            if (e && e.npuRemoteCode) { return this._send(this._errRes(this._remoteCode(e.npuRemoteCode), e.message)); }
            return this._send(this._errRes('error', method + ' failed on the server: ' + e));
        }
    },

    // =======================================================================
    // Catalogo
    // =======================================================================

    // getInstanceInfo non e' esposto dal façade: la UI usa getHomeData, che chiama
    // NPUCatalog.instanceInfo().

    // getUpdatableApps — { apps:[...], appsUpToDate, inFlight:[...], impact, impactError? }
    getUpdatableApps: function() {
        return this._run('getUpdatableApps', function() { return this._okRes(this._catalog().updatableApps()); });
    },

    // getUpdateImpact — param: scopes (CSV, opzionale).
    // Un'eccezione qui non deve dare una risposta vuota: il dialog di conferma
    // la mostrerebbe come "nessun'altra app", un falso negativo.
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
            catch (e2) { out.appData = { apps: [], inFlight: [], appsUpToDate: this._remoteAdapter ? null : 0 }; out.appsError = '' + e2; }
            // Stato della coda in versione leggera ({ status, waiting }).
            try { out.queueHealth = this._queueHealth().health(false); }
            catch (e3) { out.queueHealth = { status: 'unavailable', waiting: 0 }; out.queueHealthError = '' + e3; }
            return this._okRes(out);
        });
    },

    // =======================================================================
    // Istanze remote (Fase 2.4)
    // =======================================================================

    // listInstances — { instances:[{ id, name, url, active, alias, family, patch, build, lastTest }] }
    listInstances: function() {
        return this._run('listInstances', function() {
            var res = this._instances().listInstances();
            // R1/RO1: il viewer vede le istanze senza il riferimento all'alias.
            if (res && res.ok && !this._isAdmin() && res.data && res.data.instances) {
                for (var i = 0; i < res.data.instances.length; i++) { delete res.data.instances[i].alias; }
            }
            return res;
        });
    },

    // testInstance — param: instance (sys_id). Sola lettura sul target; salva l'esito sul record.
    testInstance: function() {
        return this._run('testInstance', function() { return this._instances().testInstance(this._p('instance')); });
    },

    // =======================================================================
    // Store sync
    // =======================================================================
    // Flotta (Fase 3.2)
    // =======================================================================

    // getFleet — { instances:[card], remoteCount, snapshotMinutes, liveSeconds }. Solo tabelle della console.
    getFleet: function() {
        return this._run('getFleet', function() { return this._fleet().getFleet(); });
    },

    // refreshSnapshot — param: instance ('' = questa istanza). Rilegge subito lo snapshot.
    refreshSnapshot: function() {
        return this._run('refreshSnapshot', function() { return this._fleet().refresh(this._p('instance').trim()); });
    },

    // refreshLive — param: instance ('' = questa istanza). Solo coda e install in corso.
    refreshLive: function() {
        return this._run('refreshLive', function() { return this._fleet().live(this._p('instance').trim()); });
    },

    // getMatrixColumn — param: instance ('' = questa istanza). { instance, rows:[[scope, name, version, update]], truncated }.
    getMatrixColumn: function() {
        return this._run('getMatrixColumn', function() { return this._fleet().matrixColumn(this._p('instance').trim()); });
    },

    // getFleetRun — param: fleet_run. { fleetRun, batches:[...] }. Solo tabelle della console.
    getFleetRun: function() {
        return this._run('getFleetRun', function() { return this._fleet().fleetRun(this._p('fleet_run').trim()); });
    },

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

    // createBatch — param: apps (JSON array [{ sysId, name, depVersions }]), fleet_run (opzionale, 'f_...').
    createBatch: function() {
        return this._run('createBatch', function() {
            var apps;
            try { apps = JSON.parse(this._p('apps') || '[]'); } catch (e) { return this._errRes('bad_request', 'apps is not valid JSON', { skipped: [] }); }
            // Niente test di verita' sull'array: nel Rhino del global un array vuoto
            // e' falsy (spec v1 §15.17).
            if (apps === null || typeof apps !== 'object' || typeof apps.length !== 'number') { return this._errRes('bad_request', 'apps must be an array', { skipped: [] }); }
            // Con schedule_start (UTC) il batch e' schedulato; non vale per un fleet run (decisione D).
            var start = this._p('schedule_start').trim();
            if (start && this._p('fleet_run').trim()) { return this._errRes('bad_request', 'A fleet run cannot be scheduled.', { skipped: [] }); }
            // PF: il server ripete il pre-flight (il dialog puo' essere vecchio) e salva l'esito sul batch.
            var pf = this._preflight().run(apps, start ? 'schedule' : 'now');
            if (pf.blocked) { return this._preflightRefusal(pf); }
            var opts = { preflight: pf, relaunchOf: this._p('relaunch_of').trim() };
            if (start) { return this._schedule().create(apps, start, this._p('failure_strategy').trim(), opts); }
            return this._log().createBatch(apps, this._p('fleet_run').trim(), null, opts);
        });
    },

    // launchRemote — params: instance, log_sys_id. Installa su un'istanza remota la
    // riga di un suo batch: la POST la fa il server, una sola volta. data
    // { launched: true|false|null, planId?, unverified? }.
    launchRemote: function() {
        return this._run('launchRemote', function() { return this._log().launchRemote(this._p('log_sys_id')); });
    },

    // ---- suite (SU1-SU4, 4.7c) ----
    // getSuites — le suite dell'istanza e lo stato di ogni membro.
    getSuites: function() {
        return this._run('getSuites', function() { return this._suite().overview(); });
    },

    // Lo scope dell'app si chiama app_scope: sysparm_scope lo legge xmlhttp.do per scegliere lo
    // scope del processor (con uno scope di app risponde 404 e getXMLAnswer non richiama mai; misurato 4.7d).
    // getSuitePlan — params: config_id, app_scope. Remoto: il piano validato; locale: il
    // corpo di batch/dependencies, che il browser invia (decisione A).
    getSuitePlan: function() {
        return this._run('getSuitePlan', function() { return this._suite().planFor(this._p('config_id'), this._p('app_scope')); });
    },

    // checkSuitePlan (solo locale) — params: config_id, app_scope, plan (il result della POST, JSON).
    checkSuitePlan: function() {
        return this._run('checkSuitePlan', function() {
            var plan = this._planParam();
            if (plan.err) { return plan.err; }
            return this._suite().checkPlan(this._p('config_id'), plan.value, this._p('app_scope'));
        });
    },

    // createSuiteBatch — params: config_id, app_scope, confirm (chiave del piano mostrato),
    // plan (solo locale). Remoto: il piano si ricalcola sul server.
    createSuiteBatch: function() {
        return this._run('createSuiteBatch', function() {
            var plan = { value: null };
            if (!this._remoteAdapter) { plan = this._planParam(); if (plan.err) { return plan.err; } }
            var pf = this._preflight().run([], 'suite');
            if (pf.blocked) { return this._preflightRefusal(pf); }
            return this._suite().createSuiteBatch(this._p('config_id'), this._p('app_scope'), plan.value, this._p('confirm'), { preflight: pf, relaunchOf: this._p('relaunch_of').trim() });
        });
    },

    // relaunchCandidates (RF1) — param: batch, instance. data: { batch, apps:[{ sysId, name, scope, target, reason }], suite? }.
    relaunchCandidates: function() {
        return this._run('relaunchCandidates', function() { return this._log().relaunchCandidates(this._p('batch')); });
    },

    // getPreflight (PF, sola lettura) — params: instance, apps (JSON [{ sysId, name, loadDemoData }], opzionale),
    // mode ('now' | 'schedule' | 'suite'). data: { checkedAt, mode, blocked, checks:[{ id, level, message, action? }], excluded:[] }.
    getPreflight: function() {
        return this._run('getPreflight', function() {
            var apps = [];
            var txt = this._p('apps');
            if (txt) {
                try { apps = JSON.parse(txt); } catch (e) { return this._errRes('bad_request', 'apps is not valid JSON'); }
                if (apps === null || typeof apps !== 'object' || typeof apps.length !== 'number') { return this._errRes('bad_request', 'apps must be an array'); }
            }
            return this._okRes(this._preflight().run(apps, this._p('mode').trim()));
        });
    },

    _preflightRefusal: function(pf) {
        return this._errRes('conflict', 'Nothing was queued: the pre-flight check failed. ' + this._preflight().blockText(pf), { skipped: [], preflight: pf });
    },

    _planParam: function() {
        var txt = this._p('plan');
        if (!txt) { return { err: this._errRes('bad_request', 'The suite plan is required.') }; }
        if (txt.length > 2000000) { return { err: this._errRes('bad_request', 'The suite plan is too large.') }; }
        try { return { value: JSON.parse(txt) }; } catch (e) { return { err: this._errRes('bad_request', 'plan is not valid JSON') }; }
    },

    // launchSuite (remoto) — param: batch. Una POST per l'intero piano.
    launchSuite: function() {
        return this._run('launchSuite', function() { return this._log().launchSuite(this._p('batch')); });
    },

    // claimSuite (locale) — param: batch. Restituisce il corpo di app/batch/install.
    claimSuite: function() {
        return this._run('claimSuite', function() { return this._log().claimSuite(this._p('batch')); });
    },

    // attachSuitePlan (locale) — params: batch, plan_id.
    attachSuitePlan: function() {
        return this._run('attachSuitePlan', function() { return this._log().attachSuitePlan(this._p('batch'), this._p('plan_id')); });
    },

    // findSuiteLaunch (locale) — param: batch.
    findSuiteLaunch: function() {
        return this._run('findSuiteLaunch', function() { return this._log().findSuiteLaunch(this._p('batch')); });
    },

    // ---- schedulazioni native (SC) ----
    // attachSchedule (solo locale) — params: batch, schedule_id, previous_id.
    attachSchedule: function() {
        return this._run('attachSchedule', function() {
            return this._schedule().attach(this._p('batch').trim(), this._p('schedule_id'), this._p('previous_id'));
        });
    },

    // rescheduleBatch — params: batch, schedule_start (UTC), failure_strategy.
    rescheduleBatch: function() {
        return this._run('rescheduleBatch', function() {
            return this._schedule().reschedule(this._p('batch').trim(), this._p('schedule_start').trim(), this._p('failure_strategy').trim());
        });
    },

    // cancelSchedule — param: batch.
    cancelSchedule: function() {
        return this._run('cancelSchedule', function() { return this._schedule().cancel(this._p('batch').trim()); });
    },

    listSchedules: function() {
        return this._run('listSchedules', function() { return this._schedule().list(); });
    },

    // scheduleTime (solo locale) — params: utc oppure local.
    scheduleTime: function() {
        return this._run('scheduleTime', function() { return this._schedule().times(this._p('utc').trim(), this._p('local').trim()); });
    },

    // nextSlot (solo remoto) — param: count.
    nextSlot: function() {
        return this._run('nextSlot', function() { return this._schedule().nextSlot(this._p('count')); });
    },

    getMyLatestBatch: function() {
        return this._run('getMyLatestBatch', function() { return this._log().myLatestBatch(!this._isAdmin()); });
    },

    getActiveBatch: function() {
        return this._run('getActiveBatch', function() { return this._log().activeBatch(); });
    },

    listBatches: function() {
        // RO1: il viewer (non admin) vede i batch di tutti gli utenti.
        return this._run('listBatches', function() { return this._log().listBatches(!this._isAdmin()); });
    },

    // getBatchStatus — params: batch, reconcile ('1'), deps ('active'),
    // status (CSV), offset, limit, order ('name' | 'active'),
    // since (token di una risposta precedente → {unchanged:true} se nulla e' cambiato).
    getBatchStatus: function() {
        return this._run('getBatchStatus', function() {
            // RO: reconcile scrive (esiti, contatori, schedulazioni): solo un admin lo chiede; il
            // viewer legge lo stato che il job Monitor Batches tiene aggiornato.
            var reconcile = this._p('reconcile') === '1' && this._isAdmin();
            // Righe con un piano in corso: 'installing' senza aspettare il job.
            if (!reconcile && this._isAdmin() && !this._p('instance')) {
                try { this._reconciler().markPlansRunning(this._p('batch')); }
                catch (e) { gs.warn('[PluginUpdater] getBatchStatus: the plan states could not be read: ' + e); }
            }
            return this._log().batchStatus(this._p('batch'), reconcile, this._p('deps') === 'active', {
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

    // attachPlan — params: log_sys_id, plan_id. Solo righe locali con demo data,
    // lanciate dal browser con batch/install (results.id).
    attachPlan: function() {
        return this._run('attachPlan', function() {
            return this._log().attachPlan(this._p('log_sys_id'), this._p('plan_id'));
        });
    },

    // failRow — params: log_sys_id, reason (codice), http_status (opzionale).
    // Il client non invia testo: il server compone il messaggio dal codice.
    failRow: function() {
        return this._run('failRow', function() { return this._log().failRow(this._p('log_sys_id'), this._p('reason'), this._p('http_status')); });
    },

    // failRows — params: log_sys_ids (CSV), reason (codice).
    failRows: function() {
        return this._run('failRows', function() { return this._log().failRows(this._p('log_sys_ids'), this._p('reason'), ''); });
    },

    // monitorBatches non e' esposto dal façade: il Scheduled Job "Plugin Updater - Monitor
    // Batches" chiama new global.NPUBase()._reconciler().runJob() (modulo non client-callable).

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
