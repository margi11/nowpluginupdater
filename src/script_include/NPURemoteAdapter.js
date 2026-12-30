/*
 * Now Plugin Updater 2.0 — NPURemoteAdapter: porta di accesso ai dati di un'istanza remota (v2 spec AR1, R6).
 * Autore: Gianmario Marongiu
 * Global, non client-callable. Usato solo dai moduli NPU* tramite this.adapter.
 *
 * Stesso contratto di NPULocalAdapter (oggetti semplici, valori stringa); ogni lettura
 * passa da NPURemote.call. Fase 2.6: discovery, impatto e info istanza. Fase 2.7:
 * install (installBatch, l'unica scrittura sul target) e ricerca del piano. Fase 2.8:
 * versioni installate e stato dei piani per il monitor. Gli altri
 * metodi lanciano "non disponibile" invece di leggere i dati della console.
 *
 * Errori: una lettura fallita lancia un Error con npuRemoteCode (codice di NPURemote);
 * non diventa mai una lista vuota. Un errore che vale per l'intera istanza (LATCH)
 * viene ricordato per tutta la richiesta: nessun'altra chiamata parte, cosi' un 401
 * non si ripete (failed_attempts del service user) e un timeout non si moltiplica.
 *
 * Differenze misurate rispetto al locale:
 *  - App Manager (non documentato) non da' active, hide_on_ui ne' demo_data:
 *    la lista delle app viene da sys_scope (solo app attive) piu' la scheda
 *    "updates". hideOnUi e updateAvailable delle app senza aggiornamento sono
 *    "sconosciuto" (null) e "0";
 *  - glide.buildname, glide.buildtag e glide.db.rdbms non sono record di
 *    sys_properties: il build tag viene da glide.buildtag.last o glide.war,
 *    nome della release e database restano vuoti.
 */
var NPURemoteAdapter = Class.create();
NPURemoteAdapter.prototype = {

    PAGE: 10000,            // righe per chiamata Table API (tetto di NPURemote)
    UPDATES_LIMIT: 2000,    // App Manager "updates" in una sola pagina (non c'e' offset)
    CHUNK: 200,             // valori per lista "IN": la query va in una GET
    LATCH: { auth: true, network: true, timeout: true, refused: true, not_found: true, bad_response: true },

    initialize: function(instanceId, transport) {
        this.kind = 'remote';
        this.instanceId = '' + (instanceId || '');
        this._transport = transport || null;
        this._down = null;
        this._propCache = {};
    },

    // ---- trasporto ----------------------------------------------------------------
    _error: function(code, message) {
        var e = new Error(message);
        e.npuRemoteCode = code;
        return e;
    },

    _call: function(key, opts) {
        if (this._down) { throw this._down; }
        if (!this._transport) { this._transport = new NPURemote(); }
        var res = this._transport.call(this.instanceId, key, opts);
        if (res.ok) { return res; }
        var e = this._error(res.code, res.error);
        if (this.LATCH.hasOwnProperty(res.code)) { this._down = e; }
        throw e;
    },

    // Niente test di verita' sugli array: in Rhino un array vuoto vale false.
    _isList: function(v) { return v !== null && v !== undefined && typeof v === 'object' && typeof v.length === 'number'; },
    _s: function(v) { return (v === null || v === undefined) ? '' : '' + v; },

    // Una pagina Table API: { rows, total } (total null se il target non lo dice).
    _page: function(tableName, query, fields, limit, offset) {
        var q = { sysparm_query: query, sysparm_fields: fields, sysparm_limit: limit, sysparm_exclude_reference_link: 'true' };
        if (offset) { q.sysparm_offset = offset; }
        var res = this._call('table.read', { args: { table: tableName }, query: q });
        var rows = res.data ? res.data.result : null;
        if (!this._isList(rows)) { throw this._error('bad_response', 'The answer of the remote instance for ' + tableName + ' has no result list.'); }
        return { rows: rows, total: res.meta.total };
    },

    // Tutte le righe fino a cap.
    _all: function(tableName, query, fields, cap) {
        var out = [], offset = 0;
        while (cap > out.length) {
            var size = Math.min(this.PAGE, cap - out.length);
            var p = this._page(tableName, query, fields, size, offset);
            for (var i = 0; i < p.rows.length; i++) { out.push(p.rows[i]); }
            offset += size;
            if (p.total === null ? size > p.rows.length : offset >= p.total) { break; }
        }
        return out;
    },

    _chunks: function(list) {
        var out = [];
        for (var i = 0; i < list.length; i += this.CHUNK) { out.push(list.slice(i, i + this.CHUNK)); }
        return out;
    },

    // { nome: valore } per le property presenti, in una sola chiamata.
    _props: function(names) {
        var key = names.join(',');
        if (!this._propCache.hasOwnProperty(key)) {
            var rows = this._page('sys_properties', 'nameIN' + key, 'name,value', names.length * 2).rows, out = {};
            for (var i = 0; i < rows.length; i++) {
                var n = this._s(rows[i].name);
                if (!out.hasOwnProperty(n)) { out[n] = this._s(rows[i].value); }
            }
            this._propCache[key] = out;
        }
        return this._propCache[key];
    },

    // =======================================================================
    // Info istanza
    // =======================================================================

    identity: function() {
        var p = this._props(['glide.buildtag.last', 'glide.war', 'instance_name']);
        // glide.war = <build tag>_MM-GG-AAAA_HHMM.zip
        var tag = p['glide.buildtag.last'] || this._s(p['glide.war']).replace(/(_\d{2}-\d{2}-\d{4}_\d{4})?\.zip$/, '');
        return { buildTag: tag, buildName: '', instanceName: p.instance_name || '', dbms: '' };
    },

    clusterNode: function() {
        var rows = this._page('sys_cluster_state', 'ORDERBYsystem_id', 'system_id', 1).rows;
        return rows.length ? this._s(rows[0].system_id) : '';
    },

    lastPlatformUpgrade: function() {
        var rows = this._page('sys_upgrade_history', 'to_versionSTARTSWITHglide-^ORDERBYDESCsys_created_on',
                              'to_version,upgrade_finished,upgrade_started,sys_created_on', 1).rows;
        if (!rows.length) { return { toVersion: '', when: '' }; }
        var r = rows[0];
        return { toVersion: this._s(r.to_version), when: this._s(r.upgrade_finished || r.upgrade_started || r.sys_created_on) };
    },

    property: function(name, dflt) {
        var p = this._props([name]);
        return p.hasOwnProperty(name) ? p[name] : dflt;
    },

    // =======================================================================
    // Applicazioni dello Store, versioni e suite
    // =======================================================================

    // App Manager (non documentato): { apps, total } della scheda tab.
    _apps: function(tab, limit) {
        var res = this._call('appmanager.apps', { query: { tab_context: tab, sysparm_limit: limit } });
        var apps = (res.data && res.data.result) ? res.data.result.apps : null;
        if (!this._isList(apps)) { throw this._error('bad_response', 'The App Manager answer of the remote instance has no app list.'); }
        return { apps: apps, total: res.meta.total };
    },

    // Numero di app nella scheda "installed" di App Manager, o null se il target
    // non manda il totale. Non e' il conteggio delle app attive (spec R6).
    installedCount: function() { return this._apps('installed', 1).total; },

    // { sys_id: riga di App Manager } della scheda "updates", tutta o errore.
    _updates: function() {
        var up = this._apps('updates', this.UPDATES_LIMIT);
        if (up.total !== null && up.total > up.apps.length) {
            throw this._error('too_large', 'The remote instance has ' + up.total + ' updates, more than the ' + up.apps.length + ' that can be read.');
        }
        var updates = {};
        for (var i = 0; i < up.apps.length; i++) { updates[this._s(up.apps[i].sys_id)] = up.apps[i]; }
        return updates;
    },

    // Stesso contratto di NPULocalAdapter: la versione installata da sys_scope,
    // l'ultima disponibile da App Manager.
    storeAppsById: function(ids, limit) {
        var updates = this._updates(), out = {}, parts = this._chunks(ids), n = 0;
        for (var c = 0; c < parts.length && limit > n; c++) {
            var rows = this._page('sys_scope', 'sys_class_name=sys_store_app^sys_idIN' + parts[c].join(','),
                                  'sys_id,name,scope,version,active', parts[c].length).rows;
            for (var i = 0; i < rows.length && limit > n; i++, n++) {
                var id = this._s(rows[i].sys_id);
                var s = this._storeRow(id, rows[i], updates.hasOwnProperty(id) ? updates[id] : null);
                out[id] = { name: s.name, scope: s.scope, version: s.version, latestVersion: s.latestVersion, active: s.active };
            }
        }
        return out;
    },

    storeApps: function(cap) {
        var updates = this._updates(), i, id;

        var rows = this._all('sys_scope', 'sys_class_name=sys_store_app^ORDERBYname', 'sys_id,name,scope,version,active', cap);
        var out = [], seen = {};
        for (i = 0; i < rows.length; i++) {
            id = this._s(rows[i].sys_id);
            seen[id] = true;
            out.push(this._storeRow(id, rows[i], updates.hasOwnProperty(id) ? updates[id] : null));
        }
        var added = false;
        for (id in updates) {
            if (!updates.hasOwnProperty(id) || seen.hasOwnProperty(id)) { continue; }
            out.push(this._storeRow(id, null, updates[id]));
            added = true;
        }
        if (added) {
            var self = this;
            out.sort(function(a, b) {
                var x = self._s(a.name).toLowerCase(), y = self._s(b.name).toLowerCase();
                return x === y ? 0 : (x > y ? 1 : -1);
            });
        }
        return out;
    },

    _storeRow: function(id, scopeRow, upd) {
        var base = scopeRow || upd;
        return {
            sysId:           id,
            name:            this._s(base.name),
            scope:           this._s(base.scope),
            version:         this._s(base.version),
            latestVersion:   this._s(upd ? upd.latest_version : base.version),
            active:          scopeRow ? this._s(scopeRow.active) : 'true',
            hideOnUi:        upd ? 'false' : null,   // null = sconosciuto
            updateAvailable: upd ? 'true' : 'false'
        };
    },

    // Versioni installate: { sys_id: version } per le app trovate (sys_scope).
    installedVersions: function(ids) {
        var out = {}, parts = this._chunks(ids);
        for (var c = 0; c < parts.length; c++) {
            var rows = this._page('sys_scope', 'sys_class_name=sys_store_app^sys_idIN' + parts[c].join(','), 'sys_id,version', parts[c].length).rows;
            for (var i = 0; i < rows.length; i++) { out[this._s(rows[i].sys_id)] = this._s(rows[i].version); }
        }
        return out;
    },

    appVersions: function(scopes, versions, limit) {
        var out = [], parts = this._chunks(scopes);
        for (var c = 0; c < parts.length && limit > out.length; c++) {
            var rows = this._all('sys_app_version', 'scopeIN' + parts[c].join(',') + '^versionIN' + versions.join(',') + '^ORDERBYsys_id',
                                 'scope,version,dependencies', limit - out.length);
            for (var i = 0; i < rows.length; i++) {
                out.push({ scope: rows[i].scope, version: rows[i].version, dependencies: rows[i].dependencies });
            }
        }
        return out;
    },

    suiteConfigs: function(limit) {
        var rows = this._all('sys_suite_config', 'compatible=true^ORDERBYsys_id', 'sys_id,name,version', limit), out = [];
        for (var i = 0; i < rows.length; i++) {
            out.push({ sysId: this._s(rows[i].sys_id), name: rows[i].name, version: rows[i].version });
        }
        return out;
    },

    suiteMembers: function(configIds, limit) {
        var out = [], parts = this._chunks(configIds);
        for (var c = 0; c < parts.length && limit > out.length; c++) {
            var rows = this._all('sys_suite_config_app_version_m2m', 'suite_configIN' + parts[c].join(',') + '^ORDERBYsys_id',
                                 'suite_config,app_scope,app_version', limit - out.length);
            for (var i = 0; i < rows.length; i++) {
                out.push({ config: rows[i].suite_config, scope: rows[i].app_scope, version: rows[i].app_version });
            }
        }
        return out;
    },

    // =======================================================================
    // Operazioni in corso
    // =======================================================================

    trackerStateChoices: function() {
        var rows = this._page('sys_choice', 'name=sys_execution_tracker^element=state^language=en^inactive=false^ORDERBYsequence',
                              'label,value', 20).rows, out = [];
        for (var i = 0; i < rows.length; i++) { out.push({ label: rows[i].label, value: rows[i].value }); }
        return out;
    },

    installWorkers: function(name, states, limit) {
        var rows = this._page('sys_progress_worker', 'name=' + name + '^stateIN' + states, 'sys_id', limit).rows, out = [];
        for (var i = 0; i < rows.length; i++) { out.push(this._s(rows[i].sys_id)); }
        return out;
    },

    closedTrackers: function(ids, states) {
        var out = {}, parts = this._chunks(ids);
        for (var c = 0; c < parts.length; c++) {
            var rows = this._page('sys_execution_tracker', 'sys_idIN' + parts[c].join(',') + '^stateIN' + states, 'sys_id', parts[c].length).rows;
            for (var i = 0; i < rows.length; i++) { out[this._s(rows[i].sys_id)] = true; }
        }
        return out;
    },

    // Stessa query di NPULocalAdapter.inFlightTrackers: la Table API valuta
    // javascript:gs.daysAgoStart (misurato 2026-12-30). Come in locale, [] se
    // mancano i campi: una condizione su un campo inesistente non filtrerebbe.
    inFlightTrackers: function(rootIds, type, states, windowDays, limit) {
        var q = 'sys_idIN' + (rootIds.length ? rootIds.join(',') : '-') +
                '^NQparentISEMPTY^type=' + type + '^stateIN' + states +
                '^sys_created_on>=javascript:gs.daysAgoStart(' + windowDays + ')';
        var rows = this._page('sys_execution_tracker', q, 'state,sys_updated_on,detail_message,type', limit).rows, out = [];
        for (var i = 0; i < rows.length; i++) {
            if (!rows[i].hasOwnProperty('detail_message') || !rows[i].hasOwnProperty('type')) {
                gs.warn('[PluginUpdater] remote sys_execution_tracker has no detail_message/type: installs in progress not detected');
                return [];
            }
            out.push({ state: rows[i].state, updated: rows[i].sys_updated_on, detail: rows[i].detail_message });
        }
        return out;
    },

    // La data si confronta qui e non nella query: la Table API la leggerebbe nel
    // fuso dell'utente di servizio.
    rootOperation: function(appId, fromMs, type) {
        if (!appId || !fromMs) { return { available: true, id: '' }; }
        var q = 'parentISEMPTY^type=' + type + '^detail_messageLIKEapp=' + appId + '^ORDERBYDESCsys_created_on';
        var rows = this._page('sys_execution_tracker', q, 'sys_id,sys_created_on,detail_message,type', 1).rows;
        if (!rows.length) { return { available: true, id: '' }; }
        var r = rows[0];
        if (!r.hasOwnProperty('detail_message') || !r.hasOwnProperty('type')) { return { available: false, id: '' }; }
        var recent = new GlideDateTime(this._s(r.sys_created_on)).getNumericValue() >= fromMs - 120000;
        return { available: true, id: (recent && this._s(r.detail_message).indexOf('app=' + appId) >= 0) ? this._s(r.sys_id) : '' };
    },

    // =======================================================================
    // Install (R7)
    // =======================================================================

    // L'unica scrittura sul target. Restituisce il risultato di NPURemote senza
    // lanciare e senza ricordare l'errore: dopo un timeout la ricerca del piano
    // deve ancora poter chiamare.
    installBatch: function(body, timeoutMs) {
        if (this._down) { return { ok: false, code: 'refused', status: 0, data: null, error: this._down.message }; }
        if (!this._transport) { this._transport = new NPURemote(); }
        return this._transport.call(this.instanceId, 'cicd.batch_install', { body: body, allowWrite: true, timeoutMs: timeoutMs });
    },

    // sys_id del piano le cui note contengono il marcatore, o ''. Il piano ha lo
    // stesso id di results.id (misurato in PG3). Tabella non documentata. Le note si
    // ricontrollano: una condizione su un campo assente verrebbe ignorata.
    findInstallPlan: function(marker) {
        var rows = this._page('sys_batch_install_plan', 'notesLIKE' + marker + '^ORDERBYDESCsys_created_on', 'sys_id,notes', 1).rows;
        return (rows.length && this._s(rows[0].notes).indexOf(marker) >= 0) ? this._s(rows[0].sys_id) : '';
    },

    // { sys_id: { state, updated } } dei piani trovati. Tabella non documentata.
    planStates: function(ids) {
        var out = {}, parts = this._chunks(ids);
        for (var c = 0; c < parts.length; c++) {
            var rows = this._page('sys_batch_install_plan', 'sys_idIN' + parts[c].join(','), 'sys_id,state,sys_updated_on', parts[c].length).rows;
            for (var i = 0; i < rows.length; i++) {
                out[this._s(rows[i].sys_id)] = { state: this._s(rows[i].state), updated: this._s(rows[i].sys_updated_on) };
            }
        }
        return out;
    },

    // Primo status_message degli item di un piano (batch/results), o ''.
    planMessage: function(planId) {
        var res = this._call('cicd.batch_results', { args: { id: planId } });
        var items = (res.data && res.data.result) ? res.data.result.batch_items : null;
        if (!this._isList(items)) { return ''; }
        for (var i = 0; i < items.length; i++) {
            var m = this._s(items[i].status_message);
            if (m) { return m; }
        }
        return '';
    },

    type: 'NPURemoteAdapter'
};

// Metodi della porta non ancora disponibili in remoto, con il passo che li porta.
// Release e job di sync restano solo locali (li protegge NPUBase._requireLocal).
(function() {
    var later = {
        '2.11': ['storeApp', 'storeAppNames', 'workerStatus', 'trackerStatus', 'tracker', 'trackerChildren'],
        '2.9': ['properties', 'propertyRecord', 'schemaMissing', 'queueMessages', 'padlocks', 'padlockStats', 'countPadlocks']
    };
    function stub(name, step) {
        return function() {
            throw this._error('bad_request', name + ' is not available on a remote instance yet (step ' + step + ').');
        };
    }
    for (var step in later) {
        if (!later.hasOwnProperty(step)) { continue; }
        for (var i = 0; i < later[step].length; i++) {
            NPURemoteAdapter.prototype[later[step][i]] = stub(later[step][i], step);
        }
    }
})();
