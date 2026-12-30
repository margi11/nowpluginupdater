/*
 * Now Plugin Updater 2.0 — NPUFleet: vista di flotta (v2 spec §4.2, H1/H3).
 * Autore: Gianmario Marongiu
 * Global, non client-callable. Chiamato dal job "Plugin Updater - Fleet Snapshot" e da PluginUpdaterAjax.
 *
 * Cosa contiene:
 *  - runSnapshot(): per l'istanza locale e per ogni istanza remota ATTIVA rilegge lo
 *    snapshot piu' vecchio di npu.fleet.snapshot_minutes. Il job gira ogni minuto,
 *    cosi' la property si cambia senza toccare il job.
 *  - refresh(id): la stessa lettura, subito, per una card.
 *  - matrixColumn(id): le app attive di un'istanza per la matrice delle versioni (H5), a richiesta.
 *  - fleetRun(run): i batch di un fleet run (M1/M5), solo dalle tabelle della console.
 *  - live(id): solo coda e install in corso, per le istanze con un batch attivo (refresh live).
 *  - getFleet(): le card, solo da tabelle della console (nessuna chiamata remota).
 *
 * Una riga per istanza in u_plugin_updater_fleet_snapshot, con sys_id fisso (quello
 * dell'istanza; LOCAL_ROW_ID per la locale): il flag unique non crea un indice.
 * Una lettura fallita non cancella gli ultimi dati buoni (u_data_on) e non ferma
 * le altre istanze. Un'istanza con l'ultimo test di connessione fallito non viene
 * chiamata: un 401 ripetuto blocca il service user.
 */
var NPUFleet = Class.create();
NPUFleet.prototype = Object.extendsObject(NPUBase, {

    SNAPSHOT_TABLE: 'u_plugin_updater_fleet_snapshot',
    INSTANCE_TABLE: 'u_plugin_updater_instance',
    BATCH_TABLE:    'u_plugin_updater_batch',
    LOCAL_ROW_ID:   '6e70755f666c6565745f6c6f63616c31',
    DEFAULT_MINUTES: 15,
    DEFAULT_LIVE_SECONDS: 20,
    // Margine sul confronto di eta': il job gira ogni minuto e non deve saltare un giro.
    DUE_SLACK_MS: 30000,

    snapshotMinutes: function() { return this._bounded('npu.fleet.snapshot_minutes', this.DEFAULT_MINUTES, 1, 1440); },
    liveSeconds: function() { return this._bounded('npu.fleet.live_refresh_seconds', this.DEFAULT_LIVE_SECONDS, 15, 30); },

    _bounded: function(name, dflt, min, max) {
        var n = parseInt(gs.getProperty(name, '' + dflt), 10);
        if (isNaN(n)) { return dflt; }
        return Math.max(min, Math.min(max, n));
    },

    // ---- job ----------------------------------------------------------------------
    runSnapshot: function() {
        if (!gs.hasRole('admin')) {
            gs.error('[PluginUpdater] fleet snapshot aborted: caller "' + gs.getUserName() +
                     '" lacks the admin role. Check the "Run as" user on the Scheduled Job.');
            return this._err('forbidden', 'forbidden: admin role required');
        }
        var targets = [''], list = this._activeInstances(), i;
        for (i = 0; i < list.length; i++) { targets.push(list[i].id); }
        var minutes = this.snapshotMinutes();
        var res = { targets: targets.length, read: 0, failed: 0, fresh: 0 };
        for (i = 0; i < targets.length; i++) {
            try {
                if (!this._due(targets[i], minutes)) { res.fresh++; continue; }
                if (this.snapshot(targets[i]) === 'ok') { res.read++; } else { res.failed++; }
            } catch (e) {
                res.failed++;
                gs.error('[PluginUpdater] fleet snapshot of ' + (targets[i] || 'this instance') + ' failed: ' + e);
            }
        }
        return this._ok(res);
    },

    // "Refresh" di una card ('' = questa istanza).
    refresh: function(instanceId) {
        var id = '';
        if (instanceId) {
            id = this._sysId(instanceId);
            if (!id) { return this._err('bad_request', 'Invalid instance.'); }
            var g = new GlideRecord(this.INSTANCE_TABLE);
            if (!g.get(id)) { return this._err('not_found', 'The instance does not exist.'); }
            if (!this._isOn(g.getValue('u_active'))) { return this._err('bad_request', 'The instance is not active.'); }
        }
        return this._ok({ status: this.snapshot(id) });
    },

    // Colonna della matrice (decisione F): letta a richiesta, non salvata, senza
    // toccare lo snapshot. Righe [scope, nome, versione installata, versione di
    // aggiornamento o '']. "Aggiornabile" = nella lista del Wizard di quell'istanza.
    matrixColumn: function(instanceId) {
        var id = '';
        if (instanceId) {
            id = this._sysId(instanceId);
            if (!id) { return this._err('bad_request', 'Invalid instance.'); }
            var g = new GlideRecord(this.INSTANCE_TABLE);
            if (!g.get(id)) { return this._err('not_found', 'The instance does not exist.'); }
            if (!this._isOn(g.getValue('u_active'))) { return this._err('bad_request', 'The instance is not active.'); }
        }
        var registry = new NPUInstances();
        if (id && registry.accessBlocked(id)) {
            return this._err('blocked', 'Not read: the last connection test of this instance failed. Test the connection again.');
        }
        var store;
        try {
            var m = new NPUBase(id ? new NPURemoteAdapter(id) : null, { mods: {}, states: null });
            store = m._catalog()._loadStore();
        } catch (e) {
            var code = (e && e.npuRemoteCode) || '';
            if (id && (code === 'auth' || code === 'forbidden')) { registry.recordAccessFailure(id, e.message); }
            gs.warn('[PluginUpdater] version matrix of ' + (id || 'this instance') + ' failed: ' + e);
            return this._err(code || 'error', (e && e.message) ? e.message : '' + e);
        }
        var update = {}, rows = [], i, scope;
        for (i = 0; i < store.apps.length; i++) { update[('' + store.apps[i].scope).trim()] = store.apps[i].latest; }
        for (scope in store.index) {
            if (!store.index.hasOwnProperty(scope)) { continue; }
            var a = store.index[scope];
            if (!a.active || a.hideOnUi) { continue; }
            rows.push([scope, '' + a.name, '' + a.current, update.hasOwnProperty(scope) ? '' + update[scope] : '']);
        }
        return this._ok({ instance: id, rows: rows, truncated: store.truncated });
    },

    // Legge un'istanza e salva la riga. Restituisce lo stato salvato:
    // ok | unreachable | blocked | error.
    snapshot: function(instanceId) {
        var row = this._claimRow(instanceId);
        if (!row) { return 'error'; }
        var registry = new NPUInstances();
        if (instanceId && registry.accessBlocked(instanceId)) {
            return this._fail(row, 'blocked', 'Not checked: the last connection test of this instance failed. Test the connection again.');
        }
        var data;
        try { data = this._collect(instanceId); }
        catch (e) { return this._readFailed(row, instanceId, registry, e); }
        for (var f in data) {
            if (data.hasOwnProperty(f)) { row.setValue(f, data[f]); }
        }
        row.setValue('u_status', 'ok');
        row.setValue('u_data_on', new GlideDateTime());
        row.setValue('u_error', '');
        row.setValue('u_error_since', '');
        row.update();
        return 'ok';
    },

    // Refresh live (decisione I): coda e install in corso, poche chiamate. Non tocca
    // u_data_on (il resto della card resta di allora) ne' u_checked_on (lo snapshot
    // completo del job non deve slittare). Senza uno snapshot completo non legge nulla.
    live: function(instanceId) {
        var id = '';
        if (instanceId) {
            id = this._sysId(instanceId);
            if (!id) { return this._err('bad_request', 'Invalid instance.'); }
            var g = new GlideRecord(this.INSTANCE_TABLE);
            if (!g.get(id)) { return this._err('not_found', 'The instance does not exist.'); }
            if (!this._isOn(g.getValue('u_active'))) { return this._err('bad_request', 'The instance is not active.'); }
        }
        var row = new GlideRecord(this.SNAPSHOT_TABLE);
        if (!row.get(id || this.LOCAL_ROW_ID) || !row.getValue('u_data_on')) { return this._ok({ status: 'no_snapshot' }); }
        var registry = new NPUInstances();
        if (id && registry.accessBlocked(id)) { return this._ok({ status: 'blocked' }); }
        var running, queue;
        try {
            var m = new NPUBase(id ? new NPURemoteAdapter(id) : null, { mods: {}, states: null });
            running = m._reconciler().liveInstallWorkers('running').length;
            try { queue = m._queueHealth().health(false); }
            catch (qe) { queue = { status: 'unavailable', waiting: 0 }; }
        } catch (e) {
            return this._ok({ status: this._readFailed(row, id, registry, e) });
        }
        row.setValue('u_installs_running', running);
        row.setValue('u_queue_status', '' + (queue.status || ''));
        row.setValue('u_queue_waiting', queue.waiting || 0);
        // Un'istanza tornata raggiungibile: gli altri errori li chiarisce solo lo snapshot completo.
        if ('' + row.getValue('u_status') === 'unreachable') {
            row.setValue('u_status', 'ok');
            row.setValue('u_error', '');
            row.setValue('u_error_since', '');
        }
        row.update();
        return this._ok({ status: '' + row.getValue('u_status') });
    },

    // Errore di lettura: salva lo stato sulla riga; un 401/403 blocca l'istanza.
    _readFailed: function(row, instanceId, registry, e) {
        var code = (e && e.npuRemoteCode) || '';
        if (instanceId && (code === 'auth' || code === 'forbidden')) {
            registry.recordAccessFailure(instanceId, e.message);
            return this._fail(row, 'blocked', e.message);
        }
        gs.warn('[PluginUpdater] fleet snapshot of ' + (instanceId || 'this instance') + ' failed: ' + e);
        return this._fail(row, (code === 'network' || code === 'timeout') ? 'unreachable' : 'error', (e && e.message) ? e.message : '' + e);
    },

    // Le stesse letture della Home di un'istanza: il conteggio degli aggiornamenti
    // e' quello della lista del Wizard. Lancia se una lettura comune fallisce.
    _collect: function(instanceId) {
        var adapter = instanceId ? new NPURemoteAdapter(instanceId) : null;
        var m = new NPUBase(adapter, { mods: {}, states: null });
        var info = m._catalog().instanceInfo();
        var store = m._catalog()._loadStore();
        // Remoto (R6): "up to date" non si ricava; al suo posto le app installate.
        var installed = adapter ? adapter.installedCount() : null;
        var queue;
        try { queue = m._queueHealth().health(false); }
        catch (e) { queue = { status: 'unavailable', waiting: 0 }; }
        var build = '' + (info.rawBuild || '');
        var parsed = new NPUInstances().parseBuild(build);
        var sync = '' + (info.lastStoreSync || '');
        return {
            u_family: parsed.family,
            u_patch: parsed.patch,
            u_build: build.substring(0, 255),
            u_updates: store.apps.length,
            u_up_to_date: adapter ? '' : store.upToDate,
            u_installed: (installed === null || installed === undefined) ? '' : installed,
            u_last_sync: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(sync) ? sync : '',
            u_queue_status: '' + (queue.status || ''),
            u_queue_waiting: queue.waiting || 0,
            u_installs_running: info.installsRunning || 0
        };
    },

    // Riga dell'istanza, creata se manca, con u_checked_on scritto PRIMA di leggere:
    // una lettura lenta non viene ripetuta dal giro successivo.
    _claimRow: function(instanceId) {
        var id = instanceId || this.LOCAL_ROW_ID;
        var g = new GlideRecord(this.SNAPSHOT_TABLE);
        if (g.get(id)) {
            g.setValue('u_checked_on', new GlideDateTime());
            g.update();
            return g;
        }
        g.initialize();
        g.setNewGuidValue(id);
        if (instanceId) { g.setValue('u_instance', instanceId); }
        g.setValue('u_checked_on', new GlideDateTime());
        if (!g.insert()) {
            gs.warn('[PluginUpdater] fleet snapshot row of ' + (instanceId || 'this instance') + ' could not be created');
            return null;
        }
        var again = new GlideRecord(this.SNAPSHOT_TABLE);
        return again.get(id) ? again : null;
    },

    _fail: function(row, status, message) {
        row.setValue('u_status', status);
        row.setValue('u_error', ('' + message).substring(0, 500));
        if (!row.getValue('u_error_since')) { row.setValue('u_error_since', new GlideDateTime()); }
        row.update();
        return status;
    },

    _due: function(instanceId, minutes) {
        var g = new GlideRecord(this.SNAPSHOT_TABLE);
        if (!g.get(instanceId || this.LOCAL_ROW_ID) || !g.getValue('u_checked_on')) { return true; }
        return this._ageMs(g.getValue('u_checked_on')) >= minutes * 60000 - this.DUE_SLACK_MS;
    },

    _ageMs: function(utc) {
        var then = new GlideDateTime();
        then.setValue(utc);
        return new GlideDateTime().getNumericValue() - then.getNumericValue();
    },

    _isOn: function(v) { return '' + v === '1' || '' + v === 'true'; },

    _activeInstances: function() {
        var out = [];
        var g = new GlideRecord(this.INSTANCE_TABLE);
        g.addQuery('u_active', true);
        g.orderBy('u_name');
        g.setLimit(50);
        g.query();
        while (g.next()) {
            out.push({ id: '' + g.getUniqueValue(), name: '' + (g.getValue('u_name') || ''), url: '' + (g.getValue('u_url') || '') });
        }
        return out;
    },

    // ---- card ----------------------------------------------------------------------
    // { instances:[card], remoteCount, snapshotMinutes, liveSeconds }. La locale e'
    // sempre la prima. card: { id, name, url, snapshot|null, stale, lastBatch|null, running:[] }.
    getFleet: function() {
        var remote = this._activeInstances();
        var list = [{ id: '', name: '' + gs.getProperty('instance_name', ''), url: '' }].concat(remote);
        var minutes = this.snapshotMinutes();
        for (var i = 0; i < list.length; i++) {
            var card = list[i];
            card.snapshot = this._snapshotOf(card.id);
            // Dati piu' vecchi dell'intervallo (piu' il giro del job): da segnalare.
            card.stale = !card.snapshot || card.snapshot.ageMinutes === null || card.snapshot.ageMinutes > minutes + 1;
            var last = this._batches(card.id, '', 1);
            card.lastBatch = last.length ? last[0] : null;
            card.running = this._batches(card.id, 'running', 10);
        }
        return this._ok({ instances: list, remoteCount: remote.length, snapshotMinutes: minutes, liveSeconds: this.liveSeconds() });
    },

    // ---- fleet run -----------------------------------------------------------------
    // { fleetRun, batches:[{ instance, name, batch, state, total, complete, failed,
    // cancelled, startedOn }] }. Di qualsiasi admin, come le card.
    fleetRun: function(run) {
        run = '' + (run || '');
        if (!/^f_[a-z0-9]{6,30}$/.test(run)) { return this._err('bad_request', 'Invalid fleet run id.'); }
        var g = new GlideRecord(this.BATCH_TABLE);
        g.addQuery('u_fleet_run', run);
        g.orderBy('u_started_on');
        g.setLimit(50);
        g.query();
        var out = [];
        var num = function(f) { return parseInt(g.getValue(f), 10) || 0; };
        while (g.next()) {
            var id = '' + (g.getValue('u_target_instance') || '');
            out.push({
                instance: id,
                name: this._instanceName(id),
                batch: '' + (g.getValue('u_batch_id') || ''),
                state: '' + (g.getValue('u_state') || ''),
                total: num('u_total'), complete: num('u_complete'), failed: num('u_failed'), cancelled: num('u_cancelled'),
                startedOn: g.getValue('u_started_on') ? '' + g.getDisplayValue('u_started_on') : ''
            });
        }
        if (!out.length) { return this._err('not_found', 'The fleet run does not exist.'); }
        return this._ok({ fleetRun: run, batches: out });
    },

    _instanceName: function(id) {
        if (!id) { return '' + gs.getProperty('instance_name', ''); }
        var g = new GlideRecord(this.INSTANCE_TABLE);
        return g.get(id) ? '' + (g.getValue('u_name') || '') : '';
    },

    _snapshotOf: function(instanceId) {
        var g = new GlideRecord(this.SNAPSHOT_TABLE);
        if (!g.get(instanceId || this.LOCAL_ROW_ID)) { return null; }
        var num = function(f) { var v = g.getValue(f); return (v === null || v === '') ? null : parseInt(v, 10); };
        var str = function(f) { return '' + (g.getValue(f) || ''); };
        var date = function(f) { return g.getValue(f) ? '' + g.getDisplayValue(f) : ''; };
        return {
            status: str('u_status'),
            dataOn: date('u_data_on'),
            ageMinutes: g.getValue('u_data_on') ? Math.floor(this._ageMs(g.getValue('u_data_on')) / 60000) : null,
            checkedOn: date('u_checked_on'),
            error: str('u_error'),
            errorSince: date('u_error_since'),
            family: str('u_family'),
            patch: str('u_patch'),
            updates: num('u_updates'),
            upToDate: num('u_up_to_date'),
            installed: num('u_installed'),
            lastSync: date('u_last_sync'),
            queueStatus: str('u_queue_status'),
            queueWaiting: num('u_queue_waiting'),
            installsRunning: num('u_installs_running')
        };
    },

    // Batch dell'istanza dalla tabella dei batch (di qualsiasi admin), dal piu' recente.
    _batches: function(instanceId, state, limit) {
        var out = [];
        var g = new GlideRecord(this.BATCH_TABLE);
        this._whereInstance(g, instanceId);
        if (state) { g.addQuery('u_state', state); }
        g.orderByDesc('u_started_on');
        g.setLimit(limit);
        g.query();
        var num = function(f) { return parseInt(g.getValue(f), 10) || 0; };
        while (g.next()) {
            out.push({
                batch: '' + (g.getValue('u_batch_id') || ''),
                state: '' + (g.getValue('u_state') || ''),
                total: num('u_total'), complete: num('u_complete'), failed: num('u_failed'), cancelled: num('u_cancelled'),
                startedOn: g.getValue('u_started_on') ? '' + g.getDisplayValue('u_started_on') : '',
                fleetRun: '' + (g.getValue('u_fleet_run') || '')
            });
        }
        return out;
    },

    type: 'NPUFleet'
});
