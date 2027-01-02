/*
 * Now Plugin Updater 2.0 — NPURemoteAdapter: porta di accesso ai dati di un'istanza remota (v2 spec AR1, R6).
 * Autore: Gianmario Marongiu
 * Global, non client-callable. Usato solo dai moduli NPU* tramite this.adapter.
 *
 * Stesso contratto di NPULocalAdapter (oggetti semplici, valori stringa); ogni lettura
 * passa da NPURemote.call. Fase 2.6: discovery, impatto e info istanza. Fase 2.7:
 * install (installBatch, l'unica scrittura sul target) e ricerca del piano. Fase 2.8:
 * versioni installate e stato dei piani per il monitor. Fase 2.9: avvio e stato
 * della sync dello Store e letture della coda di installazione. Gli altri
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

    // HTTP con cui il target rifiuta di certo la richiesta.
    REFUSED_HTTP: { '400': true, '401': true, '403': true, '404': true },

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

    // { nome: { value, updated } } per le property presenti, in una sola chiamata.
    _props: function(names) {
        var key = names.join(',');
        if (!this._propCache.hasOwnProperty(key)) {
            var rows = this._page('sys_properties', 'nameIN' + key, 'name,value,sys_updated_on', names.length * 2).rows, out = {};
            for (var i = 0; i < rows.length; i++) {
                var n = this._s(rows[i].name);
                if (!out.hasOwnProperty(n)) { out[n] = { value: this._s(rows[i].value), updated: this._s(rows[i].sys_updated_on) }; }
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
        var v = function(n) { return p.hasOwnProperty(n) ? p[n].value : ''; };
        var tag = v('glide.buildtag.last') || v('glide.war').replace(/(_\d{2}-\d{2}-\d{4}_\d{4})?\.zip$/, '');
        return { buildTag: tag, buildName: '', instanceName: v('instance_name'), dbms: '' };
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
        return p.hasOwnProperty(name) ? p[name].value : dflt;
    },

    propertyRecord: function(name) {
        var p = this._props([name]);
        return p.hasOwnProperty(name) ? p[name] : null;
    },

    properties: function(names) { return this._props(names); },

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
                                 'scope,version,dependencies,source_app_id,block_install', limit - out.length);
            for (var i = 0; i < rows.length; i++) {
                out.push({ scope: rows[i].scope, version: rows[i].version, dependencies: rows[i].dependencies,
                           sourceAppId: this._s(rows[i].source_app_id), blockInstall: this._s(rows[i].block_install) });
            }
        }
        return out;
    },

    // Demo data (DD1): { sys_id dell'app: { versione: true } }. sys_app_version e'
    // leggibile dal service user (✔ 4.5a); il flag non e' nell'endpoint apps.
    demoDataVersions: function(ids) {
        var out = {}, parts = this._chunks(ids);
        for (var c = 0; c < parts.length; c++) {
            var rows = this._all('sys_app_version', 'source_app_idIN' + parts[c].join(',') + '^demo_data=has_demo_data^ORDERBYsys_id',
                                 'source_app_id,version', 20000);
            for (var i = 0; i < rows.length; i++) {
                var a = this._s(rows[i].source_app_id);
                if (!out.hasOwnProperty(a)) { out[a] = {}; }
                out[a][this._s(rows[i].version)] = true;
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

    // Suite del pannello (SU1, 4.7c): compatibili o installate, con i due flag.
    suiteConfigsAll: function(limit) {
        // Due letture semplici unite per sys_id (compatibili, poi installate).
        var rows = this._all('sys_suite_config', 'compatible=true^ORDERBYsys_id', 'sys_id,name,version,compatible,installed', limit)
            .concat(this._all('sys_suite_config', 'installed=true^ORDERBYsys_id', 'sys_id,name,version,compatible,installed', limit));
        var out = [], seen = {};
        for (var i = 0; i < rows.length; i++) {
            if (seen.hasOwnProperty(this._s(rows[i].sys_id))) { continue; }
            seen[this._s(rows[i].sys_id)] = true;
            out.push({ sysId: this._s(rows[i].sys_id), name: this._s(rows[i].name), version: this._s(rows[i].version),
                       compatible: this._s(rows[i].compatible) === 'true', installed: this._s(rows[i].installed) === 'true' });
        }
        return out;
    },

    // App dello Store attive per scope: { scope: { id, name, version } } (sys_scope, R6).
    versionsByScope: function(scopes) {
        var out = {}, parts = this._chunks(scopes);
        for (var c = 0; c < parts.length; c++) {
            var rows = this._page('sys_scope', 'sys_class_name=sys_store_app^active=true^scopeIN' + parts[c].join(','), 'sys_id,name,scope,version', parts[c].length * 2).rows;
            for (var i = 0; i < rows.length; i++) {
                out[this._s(rows[i].scope)] = { id: this._s(rows[i].sys_id), name: this._s(rows[i].name), version: this._s(rows[i].version) };
            }
        }
        return out;
    },

    // Piano di una suite (SU2): il result di batch/dependencies, o un errore (throw).
    batchDependencies: function(body) {
        var res = this._call('appmanager.batch_dependencies', { body: body, timeoutMs: 60000 });
        var r = res.data ? res.data.result : null;
        if (!r || typeof r !== 'object') { throw this._error('bad_response', 'The answer of the remote instance for the suite plan has no result.'); }
        return r;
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

    // status_message dell'item dell'app (batch/results, item_id = app), o ''. Per un piano
    // di una sola riga (shared false) vale anche il primo messaggio di un altro item.
    planMessage: function(planId, appId, shared) {
        if (!this._planItems) { this._planItems = {}; }
        if (!this._planItems.hasOwnProperty(planId)) {
            var res = this._call('cicd.batch_results', { args: { id: planId } });
            var list = (res.data && res.data.result) ? res.data.result.batch_items : null;
            this._planItems[planId] = this._isList(list) ? list : [];
        }
        var items = this._planItems[planId], first = '';
        for (var i = 0; i < items.length; i++) {
            var m = this._s(items[i].status_message);
            if (!m) { continue; }
            if (this._s(items[i].item_id) === appId) { return m; }
            if (!first) { first = m; }
        }
        return shared ? '' : first;
    },

    // =======================================================================
    // Schedulazioni native (SC)
    // =======================================================================

    // Come findInstallPlan, ma per nome: la copia di retry_next_day perde le note.
    planByName: function(name) {
        var rows = this._page('sys_batch_install_plan', 'nameLIKE' + name + '^ORDERBYDESCsys_created_on', 'sys_id,name', 1).rows;
        return (rows.length && this._s(rows[0].name).indexOf(name) >= 0) ? { id: this._s(rows[0].sys_id) } : null;
    },

    _write: function(key, opts) {
        if (this._down) { return { ok: false, code: 'refused', status: 0, data: null, error: this._down.message }; }
        if (!this._transport) { this._transport = new NPURemote(); }
        opts.allowWrite = true;
        return this._transport.call(this.instanceId, key, opts);
    },

    // { ok, id, start (UTC) } o { ok:false, unknown, error }. unknown = la richiesta
    // puo' essere arrivata: non si sa se la schedulazione esiste.
    createSchedule: function(payload) {
        var res = this._write('appmanager.schedule_create', { body: payload, timeoutMs: 60000 });
        if (!res.ok) {
            var sure = this.REFUSED_HTTP.hasOwnProperty('' + res.status) || res.code === 'refused' || res.code === 'bad_request';
            return { ok: false, unknown: !sure, error: res.error };
        }
        var d = res.data ? (res.data.result || res.data) : null;
        var items = d ? d.list_of_apps : null;
        var id = (this._isList(items) && items.length) ? this._s(items[0].schedule_id) : '';
        if (!id || !d.start_time) { return { ok: false, unknown: true, error: 'The answer of the remote instance has no schedule id.' }; }
        return { ok: true, id: id, start: this._s(d.start_time) };
    },

    deleteSchedule: function(id) {
        var res = this._write('appmanager.schedule_delete', { query: { schedule_id: id } });
        if (!res.ok) { throw this._error(res.code, res.error); }
    },

    // { appId: { scheduleId, version, start } }: la piattaforma da' una voce per app.
    scheduleList: function() {
        var res = this._call('appmanager.schedule_list', {});
        var d = res.data ? res.data.result : null;
        if (d === null || d === undefined || typeof d !== 'object') { throw this._error('bad_response', 'The schedule list of the remote instance has no result.'); }
        var out = {};
        for (var k in d) {
            if (d.hasOwnProperty(k) && d[k] && d[k].source_app_id) {
                out[this._s(d[k].source_app_id)] = { scheduleId: this._s(d[k].schedule_id), version: this._s(d[k].version), start: this._s(d[k].start_time) };
            }
        }
        return out;
    },

    nextSlot: function(count) {
        var res = this._call('appmanager.schedule_slot', { query: { appCount: count } });
        var d = res.data ? (res.data.result || res.data) : null;
        return d ? this._s(d.nextSlot) : '';
    },

    scheduleEvents: function(scheduleId) {
        var rows = this._page('sysevent', 'name=sn_appclient.install.scheduled.plugins^instance=' + scheduleId + '^ORDERBYDESCsys_created_on',
                              'sys_id,state,parm1,process_on', 10).rows, out = [];
        for (var i = 0; i < rows.length; i++) {
            out.push({ id: this._s(rows[i].sys_id), state: this._s(rows[i].state), parm1: this._s(rows[i].parm1), processOn: this._s(rows[i].process_on) });
        }
        return out;
    },

    deleteEvent: function(id) {
        var res = this._write('event.delete', { args: { id: id } });
        if (!res.ok) { throw this._error(res.code, res.error); }
    },

    // =======================================================================
    // Sync dello Store (R9) — endpoint App Manager non documentato
    // =======================================================================

    // Scrive sul target. Come installBatch: non lancia e non ricorda l'errore,
    // perche' dopo un esito incerto le property devono ancora potersi leggere.
    triggerStoreSync: function() {
        if (this._down) { return { ok: false, code: 'refused', status: 0, data: null, error: this._down.message }; }
        if (!this._transport) { this._transport = new NPURemote(); }
        return this._transport.call(this.instanceId, 'appmanager.sync_trigger', { allowWrite: true });
    },

    // { complete } del worker di sync. appsSyncProgress della risposta non si usa:
    // e' vecchio (spec §9 V8).
    storeSyncStatus: function(trackerId) {
        var res = this._call('appmanager.sync_status', { query: { tracker_id: trackerId } });
        var d = res.data ? (res.data.result || res.data) : null;
        if (!d || !d.hasOwnProperty('isComplete')) { throw this._error('bad_response', 'The sync status of the remote instance has no completion flag.'); }
        return { complete: this._s(d.isComplete) === 'true' };
    },

    // =======================================================================
    // Coda di installazione e lock (R9), sola lettura
    // =======================================================================

    // La Table API ignora una condizione su un campo assente e non restituisce il
    // campo: una riga senza un campo atteso rende la coda non verificabile.
    _require: function(row, tableName, fields) {
        for (var i = 0; i < fields.length; i++) {
            if (!row.hasOwnProperty(fields[i])) {
                throw this._error('bad_response', 'The remote instance does not expose ' + tableName + '.' + fields[i] + ': the install queue cannot be checked.');
            }
        }
    },

    // I campi si controllano su ogni riga letta (_require).
    schemaMissing: function() { return []; },

    LOCK_FIELDS: ['sys_id', 'lock_key', 'resource_type', 'resource_id', 'sys_created_on', 'sys_updated_on'],

    _lockRows: function(query, cap) {
        var rows = this._all('sys_padlock', query, this.LOCK_FIELDS.join(','), cap), out = [];
        for (var i = 0; i < rows.length; i++) {
            this._require(rows[i], 'sys_padlock', this.LOCK_FIELDS);
            if (this._s(rows[i].lock_key).indexOf('r*') === 0) { out.push(rows[i]); }
        }
        return out;
    },

    padlocks: function(limit) {
        var rows = this._lockRows('lock_keySTARTSWITHr*^ORDERBYsys_created_on', limit), out = [];
        for (var i = 0; i < rows.length; i++) {
            out.push({ sysId: this._s(rows[i].sys_id), key: this._s(rows[i].lock_key), type: this._s(rows[i].resource_type),
                       resource: this._s(rows[i].resource_id), created: this._s(rows[i].sys_created_on), updated: this._s(rows[i].sys_updated_on) });
        }
        return out;
    },

    // Come in locale, ma aggregato qui: la Aggregate API ammessa non ha MIN/MAX.
    // Le righe arrivano dalla piu' recente, cosi' newest e' giusto anche oltre PAGE.
    padlockStats: function(keys) {
        var rows = this._lockRows('lock_keyIN' + keys.join(',') + '^ORDERBYDESCsys_updated_on', this.PAGE), out = {};
        for (var i = 0; i < rows.length; i++) {
            var k = this._s(rows[i].lock_key), c = this._s(rows[i].sys_created_on), u = this._s(rows[i].sys_updated_on);
            if (!out.hasOwnProperty(k)) { out[k] = { count: 0, newest: '', oldest: '' }; }
            var o = out[k], t = (u > c) ? u : c;
            o.count++;
            if (t > o.newest) { o.newest = t; }
            if (!o.oldest || o.oldest > c) { o.oldest = c; }
        }
        return out;
    },

    TRACKER_FIELDS: ['sys_id', 'parent', 'name', 'type', 'state', 'sys_updated_on', 'message', 'detail_message', 'node', 'percent_complete'],

    _remoteNode: function(r) {
        this._require(r, 'sys_execution_tracker', ['parent', 'type', 'state', 'sys_updated_on', 'message', 'detail_message']);
        return { sysId: this._s(r.sys_id), parent: this._s(r.parent), name: this._s(r.name), type: this._s(r.type), state: this._s(r.state),
                 updated: this._s(r.sys_updated_on), message: this._s(r.message), detail: this._s(r.detail_message),
                 node: this._s(r.node), percent: this._s(r.percent_complete) };
    },

    tracker: function(id) {
        var rows = this._page('sys_execution_tracker', 'sys_id=' + id, this.TRACKER_FIELDS.join(','), 1).rows;
        return rows.length ? this._remoteNode(rows[0]) : null;
    },

    trackerChildren: function(parentIds, limit) {
        var out = [], parts = this._chunks(parentIds), wanted = {}, p;
        for (p = 0; p < parentIds.length; p++) { wanted[this._s(parentIds[p])] = true; }
        for (var c = 0; c < parts.length && limit > out.length; c++) {
            var rows = this._all('sys_execution_tracker', 'parentIN' + parts[c].join(',') + '^ORDERBYsys_id', this.TRACKER_FIELDS.join(','), limit - out.length);
            for (var i = 0; i < rows.length; i++) {
                var n = this._remoteNode(rows[i]);
                if (wanted.hasOwnProperty(n.parent)) { out.push(n); }
            }
        }
        return out;
    },

    storeApp: function(id) {
        var rows = this._page('sys_scope', 'sys_class_name=sys_store_app^sys_id=' + id, 'sys_id,name,scope,version', 1).rows;
        return rows.length ? { name: this._s(rows[0].name), scope: this._s(rows[0].scope), version: this._s(rows[0].version) } : null;
    },

    // sys_nowmq_message risponde 403 al service user (spec §9 V6): in attesa =
    // tracker radice di install Pending creati negli ultimi QUEUE_DAYS giorni.
    QUEUE_DAYS: 7,
    queueMessages: function(subject, detail, pendingState) {
        var q = 'parentISEMPTY^type=' + subject + '^state=' + pendingState +
                '^sys_created_on>=javascript:gs.daysAgoStart(' + this.QUEUE_DAYS + ')';
        var rows = this._all('sys_execution_tracker', q, 'sys_id,parent,type,state', this.PAGE), n = 0;
        for (var i = 0; i < rows.length; i++) {
            this._require(rows[i], 'sys_execution_tracker', ['parent', 'type', 'state']);
            if (!this._s(rows[i].parent) && this._s(rows[i].type) === subject && this._s(rows[i].state) === '' + pendingState) { n++; }
        }
        return { waiting: n, source: 'trackers' };
    },

    type: 'NPURemoteAdapter'
};

// Metodi della porta non ancora disponibili in remoto, con il passo che li porta.
// Release e job di sync restano solo locali (li protegge NPUBase._requireLocal);
// countPadlocks serve solo al release.
(function() {
    var later = {
        '2.11': ['storeAppNames', 'workerStatus', 'trackerStatus'],
        'remote release': ['countPadlocks']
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
