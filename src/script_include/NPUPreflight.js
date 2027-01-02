/*
 * Now Plugin Updater 2.0 — NPUPreflight: pre-flight check before every launch or schedule (v2 spec §4.8, PF).
 * Autore: Gianmario Marongiu
 * Global, non client-callable. Chiamato da PluginUpdaterAjax (getPreflight e, come
 * seconda verifica lato server, createBatch / createSuiteBatch).
 *
 * run(apps, mode) -> { checkedAt, mode, blocked, checks:[...], excluded:[...] }
 *   apps: [{ sysId, name, loadDemoData }] (puo' essere vuoto: solo i controlli d'istanza)
 *   mode: 'now' (install now, default) | 'schedule' | 'suite'
 *   check: { id, level, message, action? }
 *     level: 'ok' | 'warn' | 'block' | 'info'
 *     action: 'sync' (Sync now) | 'queue' (Queue health) | 'test' (Test connection)
 *   excluded: app escluse dal lancio con il motivo (installazione in corso fuori da NPU).
 *   blocked: true se un controllo 'block' ferma l'intero lancio, o se tutte le app
 *   sono escluse, o (mode suite, decisione P) se un'app della suite e' esclusa.
 *
 * Controlli (tabella §4.8):
 *   picker          application picker su Global (solo locale)              block (now/suite) | warn (schedule)
 *   store_download  upload_base_url non punta a disabled.service-now.com    block
 *   queue           coda di installazione libera, nessuna operazione ferma  block (now/suite) | warn (schedule)
 *   in_flight       installazione in corso fuori da NPU per un'app scelta  app esclusa
 *   sync_age        ultima sync dello Store piu' vecchia di N ore            warn + Sync now
 *   remote          connessione, ruoli, alias (ultimo connection test)      block
 *   demo_data       demo data chiesti su una versione che non li ha          warn
 * Ogni controllo che non si riesce a eseguire diventa 'warn' (mai un 'ok' non verificato),
 * tranne la lettura remota che fallisce: senza connessione il lancio non puo' riuscire.
 */
var NPUPreflight = Class.create();
NPUPreflight.prototype = Object.extendsObject(NPUBase, {

    PROP_MAX_SYNC_AGE: 'npu.preflight.max_sync_age_hours',
    DEFAULT_MAX_SYNC_AGE: 24,
    DISABLED_HOST: 'disabled.service-now.com',
    UPLOAD_PROPS: ['sn_appclient.upload_base_url', 'sn_appauthor.upload_base_url'],
    INSTANCE_TABLE: 'u_plugin_updater_instance',

    run: function(apps, mode) {
        mode = (mode === 'schedule' || mode === 'suite') ? mode : 'now';
        apps = (apps && typeof apps.length === 'number') ? apps : [];
        var res = { checkedAt: '' + new GlideDateTime().getValue(), mode: mode, blocked: false, checks: [], excluded: [] };
        var remote = this.adapter.kind !== this.LOCAL_ADAPTER_KIND;
        var self = this;
        function add(id, level, message, action) {
            var c = { id: id, level: level, message: '' + message };
            if (action) { c.action = action; }
            res.checks.push(c);
            if (level === 'block') { res.blocked = true; }
        }

        // remote: prima di tutto, perche' ogni altra lettura passa dalla connessione.
        // Le letture remote che falliscono diventano un blocco 'remote' (una sola riga); dopo il
        // primo blocco 'remote' non parte nessun'altra lettura (ognuna aspetterebbe il proprio timeout).
        var remoteFailed = false;
        if (remote) {
            var rc = this._remoteCheck();
            add('remote', rc.level, rc.message, rc.level === 'ok' ? '' : 'test');
            if (rc.level === 'block') { remoteFailed = true; }
        }

        if (!remote) { this._pickerCheck(mode, add); }

        function guard(id, fn) {
            if (remoteFailed) { return; }
            try { fn(); }
            catch (e) {
                if (remote && e && e.npuRemoteCode) {
                    if (!remoteFailed) { add('remote', 'block', 'The instance could not be read during the pre-flight check: ' + e.message, 'test'); }
                    remoteFailed = true;
                } else {
                    gs.warn('[PluginUpdater] preflight ' + id + ' failed: ' + e);
                    add(id, 'warn', 'This check could not be run: ' + e);
                }
            }
        }

        guard('store_download', function() { self._storeDownloadCheck(add); });
        guard('queue', function() { self._queueCheck(mode, add); });
        guard('in_flight', function() { self._inFlightCheck(apps, add, res); });
        guard('sync_age', function() { self._syncAgeCheck(add); });
        guard('demo_data', function() { self._demoCheck(apps, add); });

        // Tutte le app escluse: non resta nulla da lanciare. Suite: tutto o niente (decisione P).
        if (apps.length && res.excluded.length && (res.excluded.length >= apps.length || mode === 'suite')) {
            res.blocked = true;
        }
        return res;
    },

    // Riassunto dei blocchi per il messaggio di rifiuto del server.
    blockText: function(res) {
        var out = [];
        for (var i = 0; i < res.checks.length; i++) { if (res.checks[i].level === 'block') { out.push(res.checks[i].message); } }
        if (!out.length && res.excluded.length) {
            out.push(res.mode === 'suite' ? 'An application of the suite plan is already being installed outside Now Plugin Updater.'
                                          : 'Every selected application is already being installed outside Now Plugin Updater.');
        }
        return out.join(' ');
    },

    // Forma compatta salvata su u_plugin_updater_batch.u_preflight (String 4000).
    compact: function(res) {
        var c = { at: res.checkedAt, mode: res.mode, checks: [], excluded: res.excluded.length };
        for (var i = 0; i < res.checks.length; i++) {
            c.checks.push({ id: res.checks[i].id, level: res.checks[i].level, message: ('' + res.checks[i].message).substring(0, 300) });
        }
        var txt = JSON.stringify(c);
        while (txt.length > 4000 && c.checks.length) { c.checks.pop(); c.truncated = true; txt = JSON.stringify(c); }
        return txt;
    },

    // ---- controlli -----------------------------------------------------------

    _pickerCheck: function(mode, add) {
        var id = '' + (gs.getCurrentApplicationId() || '');
        if (id === '' || id === 'global') {
            add('picker', 'ok', 'The application picker is on Global.');
            return;
        }
        var msg = 'The application picker is on "' + this.adapter.currentAppName() + '", not on Global: records the install creates could be captured in that application. Switch the application picker to Global.';
        add('picker', mode === 'schedule' ? 'warn' : 'block', msg);
    },

    _storeDownloadCheck: function(add) {
        var props = this.adapter.properties(this.UPLOAD_PROPS);
        var bad = [];
        for (var i = 0; i < this.UPLOAD_PROPS.length; i++) {
            var n = this.UPLOAD_PROPS[i];
            var v = props.hasOwnProperty(n) ? ('' + props[n].value).toLowerCase() : '';
            if (v.indexOf(this.DISABLED_HOST) >= 0) { bad.push(n); }
        }
        if (bad.length) {
            add('store_download', 'block', 'Store downloads are disabled on this instance: ' + bad.join(' and ') +
                ' point to https://' + this.DISABLED_HOST + '. Every install would fail with "Unable to download app package". Clear the value of the propert' +
                (bad.length > 1 ? 'ies' : 'y') + ' and try again.');
        } else {
            add('store_download', 'ok', 'Store downloads are enabled.');
        }
    },

    _queueCheck: function(mode, add) {
        var qh = this._queueHealth().health(false);
        var st = '' + (qh.status || '');
        var lvl = mode === 'schedule' ? 'warn' : 'block';
        if (st === 'healthy') { add('queue', 'ok', 'The platform install queue is free.'); return; }
        if (st === 'busy') {
            add('queue', lvl, 'The platform install queue is busy: another install or update operation is running' +
                (qh.waiting ? ' (' + qh.waiting + ' waiting)' : '') + '. Wait until it ends' + (mode === 'schedule' ? ' or pick a later slot.' : '.'), 'queue');
            return;
        }
        if (st === 'blocked') {
            add('queue', lvl, 'The platform install queue is blocked by an operation that stopped making progress. Open Queue health to check it and, if it is stuck, release it.', 'queue');
            return;
        }
        add('queue', 'warn', 'The state of the platform install queue could not be read on this instance.', 'queue');
    },

    _inFlightCheck: function(apps, add, res) {
        if (!apps.length) { return; }
        var wanted = {};
        for (var i = 0; i < apps.length; i++) { var s = this._sysId((apps[i] || {}).sysId); if (s) { wanted[s] = '' + ((apps[i] || {}).name || s); } }
        var list = this._catalog().inFlightApps();
        var seen = {};
        for (var f = 0; f < list.length; f++) {
            var it = list[f];
            if (it.source !== 'platform' || !wanted.hasOwnProperty(it.appId) || seen.hasOwnProperty(it.appId)) { continue; }
            seen[it.appId] = true;
            res.excluded.push({ sysId: it.appId, name: wanted[it.appId], reason: 'already being installed outside Now Plugin Updater' });
        }
        if (res.excluded.length) {
            var names = [];
            for (var k = 0; k < res.excluded.length; k++) { names.push(res.excluded[k].name); }
            add('in_flight', res.mode === 'suite' ? 'block' : 'warn', 'Already being installed outside Now Plugin Updater, so left out of this launch: ' + names.join(', ') + '.');
        } else {
            add('in_flight', 'ok', 'None of the selected applications is being installed outside Now Plugin Updater.');
        }
    },

    _syncAgeCheck: function(add) {
        var hours = this._maxSyncAge();
        var last = '' + (this.adapter.property('sn_appclient.apps_last_sync_time', '') || '');
        if (!last) { add('sync_age', 'warn', 'The Store was never synced on this instance: the list of updates may be incomplete.', 'sync'); return; }
        var ms = new GlideDateTime(last).getNumericValue();
        var ageH = (new GlideDateTime().getNumericValue() - ms) / 3600000;
        if (isNaN(ageH)) { add('sync_age', 'warn', 'The time of the last Store sync could not be read (' + last + ').', 'sync'); return; }
        if (ageH > hours) {
            add('sync_age', 'warn', 'The last Store sync was ' + this._ageText(ageH) + ' ago (limit ' + hours + ' h): newer versions may be missing. Sync now before the launch.', 'sync');
        } else {
            add('sync_age', 'ok', 'The Store was synced ' + this._ageText(ageH) + ' ago.');
        }
    },

    _demoCheck: function(apps, add) {
        var want = [], ids = [];
        for (var i = 0; i < apps.length; i++) {
            var a = apps[i] || {}, s = this._sysId(a.sysId);
            if (s && a.loadDemoData === true) { want.push({ sysId: s, name: '' + (a.name || s) }); ids.push(s); }
        }
        if (!want.length) { return; }
        var store = this.adapter.storeAppsById(ids, ids.length);
        var demo = this._catalog().demoDataSet(ids);
        var none = [];
        for (var k = 0; k < want.length; k++) {
            var rec = store[want[k].sysId];
            var key = want[k].sysId + '@' + (rec ? rec.latestVersion : '');
            if (!demo.hasOwnProperty(key)) { none.push(rec ? rec.name : want[k].name); }
        }
        if (none.length) {
            add('demo_data', 'warn', 'The target version has no demo data, so demo data will not be loaded for: ' + none.join(', ') + '.');
        } else {
            add('demo_data', 'ok', 'Demo data is available for every application that asks for it.');
        }
    },

    _remoteCheck: function() {
        var g = new GlideRecord(this.INSTANCE_TABLE);
        if (!g.get('' + this.adapter.instanceId)) { return { level: 'block', message: 'The remote instance is not registered.' }; }
        var st = '' + (g.getValue('u_last_test_status') || '');
        var msg = '' + (g.getValue('u_last_test_message') || '');
        var on = '' + (g.getValue('u_last_tested_on') || '');
        if (st === 'failed') { return { level: 'block', message: 'The last connection test of ' + g.getValue('u_name') + ' failed' + (on ? ' (' + on + ' UTC)' : '') + ': ' + msg + ' Run Test connection.' }; }
        if (st === 'ok') { return { level: 'ok', message: 'Connection, service user roles and alias passed the last connection test' + (on ? ' (' + on + ' UTC)' : '') + '.' }; }
        if (st === 'warning') { return { level: 'warn', message: 'The last connection test of ' + g.getValue('u_name') + ' passed with warnings: ' + msg }; }
        return { level: 'warn', message: 'The connection of ' + g.getValue('u_name') + ' was never tested: run Test connection to check the roles of the service user.' };
    },

    // ---- helper ----------------------------------------------------------------

    _maxSyncAge: function() {
        var v = parseInt(this._local().property(this.PROP_MAX_SYNC_AGE, '' + this.DEFAULT_MAX_SYNC_AGE), 10);
        if (isNaN(v)) { return this.DEFAULT_MAX_SYNC_AGE; }
        return Math.max(0, Math.min(720, v));
    },

    _ageText: function(h) {
        if (h < 1) { return Math.max(1, Math.round(h * 60)) + ' min'; }
        if (h < 48) { return Math.round(h) + ' h'; }
        return Math.round(h / 24) + ' days';
    },

    type: 'NPUPreflight'
});
