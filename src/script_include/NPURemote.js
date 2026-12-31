/*
 * Now Plugin Updater 2.0 — NPURemote: trasporto verso le istanze remote (R5, R2, R3).
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato dai moduli NPU* e dal façade
 * (dalla Fase 2.4); il browser non lo raggiunge mai direttamente.
 *
 * Una sola funzione per tutte le chiamate remote: call(instanceId, key, opts).
 *  - key sceglie un endpoint dell'allow-list ENDPOINTS (metodo, path, parametri
 *    ammessi, flag documented e write). Niente URL liberi: un endpoint nuovo si
 *    aggiunge qui, in un solo posto.
 *  - Table API e Aggregate API solo sulle tabelle di TABLES, ognuna marcata
 *    documentata o no (spec R5: sys_app_version, sys_suite_config, sys_batch_install_*
 *    non lo sono).
 *  - A ogni chiamata si ricontrollano istanza attiva, URL normalizzato, allow-list
 *    degli host (R2) e alias (NPUInstances.aliasProblem), poi l'URL restituito dal
 *    provider della connessione.
 *  - Credenziale (R3): si legge solo qui, in variabili locali, per la durata della
 *    chiamata, con sn_cc.ConnectionInfoProvider (verificato per misura, spec §9 V1:
 *    NON e' nella documentazione ufficiale). Basic: setBasicAuth. OAuth 2.0: header
 *    Bearer con il token dell'alias; su 401 o token vuoto si rilegge l'alias una volta
 *    (la piattaforma rinnova il token scaduto da sola, spec §9 V1 T5). La credenziale
 *    non entra mai nel risultato, nei messaggi o nei log: i testi che tornano dal
 *    target passano comunque da _scrub.
 *  - Endpoint che scrivono sul target (write): solo con opts.allowWrite === true.
 *  - Timeout, tetto sulla dimensione della richiesta e della risposta.
 *  - Esito unico: { ok, code, status, data, error, meta }.
 *    code: ok | bad_request | not_found | refused | auth | forbidden | http |
 *          timeout | network | too_large | bad_response | error.
 *    meta: { endpoint, documented, write, ms, total, attempts }.
 */
var NPURemote = Class.create();
NPURemote.prototype = Object.extendsObject(NPUBase, {

    INSTANCE_TABLE:     'u_plugin_updater_instance',
    DEFAULT_TIMEOUT_MS: 30000,
    MIN_TIMEOUT_MS:     1000,
    MAX_TIMEOUT_MS:     120000,
    DEFAULT_MAX_CHARS:  8000000,   // risposta: oltre, non si fa il parse (code too_large)
    MAX_REQUEST_CHARS:  100000,    // corpo della richiesta
    DEFAULT_TABLE_LIMIT: 100,
    MAX_TABLE_LIMIT:     10000,
    MAX_ERROR_CHARS:     500,

    // Tabelle leggibili via Table/Aggregate API, con il flag "documentata".
    // Leggibilita' dal service user misurata il 2026-12-29 (spec §7.1, passo 2.0) e il
    // 2026-12-30 per sys_choice e il m2m delle suite (passo 2.6).
    TABLES: {
        sys_user: true,
        sys_user_has_role: true,
        sys_properties: true,
        sys_scope: true,
        sys_choice: true,
        sys_execution_tracker: true,
        sys_padlock: true,
        sys_progress_worker: true,
        sys_cluster_state: true,
        sys_upgrade_history: true,
        sys_app_version: false,
        sys_suite_config: false,
        sys_suite_config_app_version_m2m: false,
        sys_batch_install_plan: false,
        sysevent: true
    },

    // Allow-list degli endpoint. params: nomi di query ammessi; values: valori ammessi
    // per un parametro; fixed: parametri imposti (il chiamante non li sceglie).
    ENDPOINTS: {
        'table.read': {
            method: 'GET', path: '/api/now/table/{table}', documented: true, write: false,
            params: ['sysparm_query', 'sysparm_fields', 'sysparm_limit', 'sysparm_offset',
                     'sysparm_display_value', 'sysparm_exclude_reference_link', 'sysparm_no_count']
        },
        'stats.read': {
            method: 'GET', path: '/api/now/stats/{table}', documented: true, write: false,
            params: ['sysparm_query', 'sysparm_count', 'sysparm_group_by', 'sysparm_display_value']
        },
        // Schedulazioni (wrapper di App Manager, non documentato) ed evento orfano.
        'appmanager.schedule_create': {
            method: 'POST', path: '/api/sn_appclient/v1/appmanager/schedule', documented: false, write: true,
            params: [], fixed: { action: 'create_schedule' }
        },
        'appmanager.schedule_delete': {
            method: 'POST', path: '/api/sn_appclient/v1/appmanager/schedule', documented: false, write: true,
            params: ['schedule_id'], fixed: { action: 'delete_schedule' }
        },
        'appmanager.schedule_list': {
            method: 'POST', path: '/api/sn_appclient/v1/appmanager/schedule', documented: false, write: false,
            params: [], fixed: { action: 'get_all_schedules' }
        },
        'appmanager.schedule_slot': {
            method: 'POST', path: '/api/sn_appclient/v1/appmanager/schedule', documented: false, write: false,
            params: ['appCount'], fixed: { action: 'get_next_available_slot' }
        },
        'event.delete': {
            method: 'DELETE', path: '/api/now/table/sysevent/{id}', documented: true, write: true, params: []
        },
        'cicd.batch_install': {
            method: 'POST', path: '/api/sn_cicd/app/batch/install', documented: true, write: true, params: []
        },
        'cicd.batch_results': {
            method: 'GET', path: '/api/sn_cicd/app/batch/results/{id}', documented: true, write: false, params: []
        },
        'cicd.progress': {
            method: 'GET', path: '/api/sn_cicd/progress/{id}', documented: true, write: false, params: []
        },
        'appmanager.apps': {
            method: 'POST', path: '/api/sn_appclient/v1/appmanager/apps', documented: false, write: false,
            params: ['tab_context', 'sysparm_limit'], values: { tab_context: ['installed', 'updates'] }
        },
        // Piano di una suite (SU2, PG5): POST di solo calcolo, non installa nulla.
        'appmanager.batch_dependencies': {
            method: 'POST', path: '/api/sn_appclient/v1/appmanager/batch/dependencies', documented: false, write: false,
            params: [], fixed: { targetRelease: 'false' }
        },
        'appmanager.sync_trigger': {
            method: 'GET', path: '/api/sn_appclient/v1/appmanager/sync_apps', documented: false, write: true,
            params: [], fixed: { request_type: 'trigger_apps_sync' }
        },
        'appmanager.sync_status': {
            method: 'GET', path: '/api/sn_appclient/v1/appmanager/sync_apps', documented: false, write: false,
            params: ['tracker_id'], fixed: { request_type: 'get_apps_sync_status' }
        }
    },

    // Elenco degli endpoint per la sonda di R4 (nessun dato del target).
    endpoints: function() {
        var out = [];
        for (var k in this.ENDPOINTS) {
            if (!this.ENDPOINTS.hasOwnProperty(k)) { continue; }
            var e = this.ENDPOINTS[k];
            out.push({ key: k, method: e.method, path: e.path, documented: e.documented, write: e.write });
        }
        return out;
    },

    // ---- chiamata ---------------------------------------------------------------
    // opts: { args: { table, id }, query: { nome: valore }, body: oggetto (POST),
    //         timeoutMs, maxChars, allowWrite }
    call: function(instanceId, key, opts) {
        opts = opts || {};
        var meta = { endpoint: '' + key, documented: false, write: false, ms: 0, total: null, attempts: 0 };
        var ep = this.ENDPOINTS.hasOwnProperty(key) ? this.ENDPOINTS[key] : null;
        if (!ep) { return this._out(false, 'bad_request', 0, null, 'Unknown remote endpoint: ' + key + '.', meta); }
        meta.write = ep.write;
        if (ep.write && opts.allowWrite !== true) {
            return this._out(false, 'bad_request', 0, null, 'The remote endpoint ' + key + ' writes on the target: the caller must allow it.', meta);
        }
        var p = this._path(ep, opts.args || {});
        if (!p.ok) { return this._out(false, 'bad_request', 0, null, p.error, meta); }
        meta.documented = p.documented;
        var q = this._query(key, ep, opts.query || {});
        if (!q.ok) { return this._out(false, 'bad_request', 0, null, q.error, meta); }
        var body = '';
        if (ep.method === 'POST') {
            try { body = JSON.stringify(opts.body === undefined || opts.body === null ? {} : opts.body); }
            catch (eb) { return this._out(false, 'bad_request', 0, null, 'The request body is not serializable.', meta); }
            if (body.length > this.MAX_REQUEST_CHARS) {
                return this._out(false, 'bad_request', 0, null, 'The request body is too large (' + body.length + ' characters).', meta);
            }
        }
        var t = this._target(instanceId);
        if (!t.ok) { return this._fail(t, meta, t.code, 0, t.error); }
        var timeout = this._clampTimeout(opts.timeoutMs);
        var maxChars = (opts.maxChars > 0) ? Math.min(opts.maxChars, this.DEFAULT_MAX_CHARS) : this.DEFAULT_MAX_CHARS;
        return this._send(t, ep, p.path, q.list, body, timeout, maxChars, meta);
    },

    // ---- path e parametri -------------------------------------------------------
    _path: function(ep, args) {
        var path = ep.path, documented = ep.documented;
        if (path.indexOf('{table}') >= 0) {
            var tb = this._str(args.table);
            if (!this.TABLES.hasOwnProperty(tb)) { return { ok: false, error: 'The table ' + (tb || '(none)') + ' is not in the remote allow-list.' }; }
            documented = documented && this.TABLES[tb];
            path = path.replace('{table}', tb);
        }
        if (path.indexOf('{id}') >= 0) {
            var id = this._sysId(args.id);
            if (!id) { return { ok: false, error: 'The remote id must be a sys_id.' }; }
            path = path.replace('{id}', id);
        }
        return { ok: true, path: path, documented: documented };
    },

    // Lista ordinata [[nome, valore]]: prima i parametri imposti, poi quelli del
    // chiamante, nell'ordine dato. Table API: sysparm_limit sempre presente e limitato.
    _query: function(key, ep, query) {
        var list = [], seen = {}, k;
        if (ep.fixed) {
            for (k in ep.fixed) { if (ep.fixed.hasOwnProperty(k)) { list.push([k, ep.fixed[k]]); seen[k] = true; } }
        }
        for (k in query) {
            if (!query.hasOwnProperty(k)) { continue; }
            if (seen[k] || ep.params.indexOf(k) < 0) { return { ok: false, error: 'The parameter ' + k + ' is not allowed on ' + key + '.' }; }
            var v = query[k];
            if (v === null || v === undefined) { continue; }
            v = '' + v;
            if (ep.values && ep.values.hasOwnProperty(k) && ep.values[k].indexOf(v) < 0) {
                return { ok: false, error: 'The value ' + v + ' of ' + k + ' is not allowed on ' + key + '.' };
            }
            list.push([k, v]);
            seen[k] = true;
        }
        if (key === 'table.read') {
            var lim = seen.sysparm_limit ? parseInt(this._paramOf(list, 'sysparm_limit'), 10) : this.DEFAULT_TABLE_LIMIT;
            if (isNaN(lim) || lim < 1 || lim > this.MAX_TABLE_LIMIT) {
                return { ok: false, error: 'sysparm_limit must be between 1 and ' + this.MAX_TABLE_LIMIT + '.' };
            }
            if (!seen.sysparm_limit) { list.push(['sysparm_limit', '' + lim]); }
        }
        return { ok: true, list: list };
    },

    _paramOf: function(list, name) {
        for (var i = 0; i < list.length; i++) { if (list[i][0] === name) { return list[i][1]; } }
        return '';
    },

    _clampTimeout: function(ms) {
        var n = parseInt(ms, 10);
        if (isNaN(n)) { return this.DEFAULT_TIMEOUT_MS; }
        return Math.max(this.MIN_TIMEOUT_MS, Math.min(this.MAX_TIMEOUT_MS, n));
    },

    // ---- istanza di destinazione (senza segreti) ---------------------------------
    // Pubblico per il connection test (R4): stessi controlli di ogni chiamata.
    // { ok, code, error, id, name, url, aliasId, kind: 'basic'|'oauth', user }
    // user = campo user_name della credenziale Basic (non e' un segreto); '' con OAuth.
    target: function(instanceId) {
        var t = this._target(instanceId);
        return { ok: t.ok, code: t.code, error: t.error, id: t.id || '', name: t.name || '', url: t.url || '',
                 aliasId: t.aliasId || '', kind: t.kind || '', user: t.user || '' };
    },

    // { ok, code, error, id, name, url, aliasId, kind: 'basic'|'oauth', user }
    _target: function(instanceId) {
        var id = this._sysId(instanceId);
        if (!id) { return { ok: false, code: 'bad_request', error: 'Select a remote instance.', name: '' }; }
        var g = new GlideRecord(this.INSTANCE_TABLE);
        if (!g.get(id)) { return { ok: false, code: 'not_found', error: 'The remote instance does not exist.', name: '' }; }
        var name = this._str(g.getValue('u_name'));
        var out = { ok: false, code: 'refused', error: '', id: id, name: name, url: '', aliasId: '', kind: '' };
        if (!this._isTrue(g.getValue('u_active'))) { out.error = 'The instance ' + name + ' is not active.'; return out; }
        var reg = new NPUInstances();
        var n = reg.normalizeUrl(g.getValue('u_url'));
        if (!n.ok) { out.error = 'The URL of ' + name + ' is not valid: ' + n.error; return out; }
        if (!reg.hostAllowed(n.host)) {
            out.error = 'The host ' + n.host + ' is not in the allow-list (' + reg.ALLOWED_HOSTS_PROP + ').';
            return out;
        }
        var aliasId = this._sysId(g.getValue('u_alias'));
        var ap = reg.aliasProblem(aliasId, n.url);
        if (ap) { out.error = ap; return out; }
        var cred = this._credential(aliasId);
        if (!cred.kind) {
            out.error = 'The credential of the alias must be a Basic Auth or an OAuth 2.0 credential.';
            return out;
        }
        out.ok = true; out.code = 'ok'; out.url = n.url; out.aliasId = aliasId; out.kind = cred.kind; out.user = cred.user;
        return out;
    },

    _credentialKind: function(aliasId) { return this._credential(aliasId).kind; },

    // { kind: 'basic'|'oauth'|'', user } dalla classe del record e, per Basic, dal
    // campo user_name del record figlio. Non legge password ne' token.
    _credential: function(aliasId) {
        var cid = this._credentialId(aliasId);
        if (!cid) { return { kind: '', user: '' }; }
        var cr = new GlideRecord('discovery_credentials');
        if (!cr.get(cid)) { return { kind: '', user: '' }; }
        var cls = this._str(cr.getValue('sys_class_name'));
        if (cls === 'oauth_2_0_credentials') { return { kind: 'oauth', user: '' }; }
        if (cls !== 'basic_auth_credentials') { return { kind: '', user: '' }; }
        // I campi della classe figlia si leggono dal record della sua tabella.
        var b = new GlideRecord('basic_auth_credentials');
        var user = b.get(cid) ? this._str(b.getValue('user_name')) : '';
        return { kind: 'basic', user: user };
    },

    _credentialId: function(aliasId) {
        var c = new GlideRecord('http_connection');
        c.addQuery('connection_alias', aliasId);
        c.addQuery('active', true);
        c.setLimit(1);
        c.query();
        if (!c.next()) { return ''; }
        return this._sysId(c.getValue('credential'));
    },

    // ---- invio --------------------------------------------------------------------
    _send: function(t, ep, path, qlist, body, timeout, maxChars, meta) {
        var secrets = [];
        var t0 = new Date().getTime();
        var resp = null, status = 0, attempt, info, prep;
        try {
            for (attempt = 0; attempt < 2; attempt++) {
                meta.attempts = attempt + 1;
                info = this._connectionInfo(t.aliasId);
                if (!info) {
                    return this._fail(t, meta, 'auth', 0, 'The alias of ' + t.name + ' could not be resolved by the platform (ConnectionInfoProvider returned nothing).');
                }
                var cu = new NPUInstances().normalizeUrl(this._str(info.getAttribute('connection_url')));
                if (!cu.ok || cu.url !== t.url) {
                    return this._fail(t, meta, 'refused', 0, 'The connection of the alias does not point to ' + t.url + '.');
                }
                var rm = new sn_ws.RESTMessageV2();
                rm.setEndpoint(t.url + path);
                rm.setHttpMethod(ep.method);
                rm.setHttpTimeout(timeout);
                rm.setRequestHeader('Accept', 'application/json');
                for (var i = 0; i < qlist.length; i++) { rm.setQueryParameter(qlist[i][0], qlist[i][1]); }
                if (ep.method === 'POST') {
                    rm.setRequestHeader('Content-Type', 'application/json');
                    rm.setRequestBody(body);
                }
                prep = this._auth(rm, info, t.kind, secrets);
                info = null;
                if (!prep.ok) {
                    if (prep.retry && attempt === 0) { continue; }
                    return this._fail(t, meta, 'auth', 0, prep.error);
                }
                resp = rm.execute();
                rm = null;
                status = parseInt(this._str(resp.getStatusCode()), 10) || 0;
                if (status === 401 && t.kind === 'oauth' && attempt === 0) { continue; }
                break;
            }
            meta.ms = new Date().getTime() - t0;
            return this._classify(t, meta, resp, status, maxChars, secrets);
        } catch (e) {
            // Il messaggio di un'eccezione (Java o JS) passa da _scrub prima di uscire.
            return this._fail(t, meta, 'error', 0, 'The remote call failed: ' + this._cut(this._scrub(this._str(e && e.message ? e.message : e), secrets)));
        } finally {
            secrets.length = 0;
            info = null;
        }
    },

    // Mette la credenziale sulla richiesta. { ok } o { ok:false, retry, error }.
    // I valori vanno solo in rm e in secrets (per _scrub), mai altrove.
    _auth: function(rm, info, kind, secrets) {
        if (kind === 'basic') {
            var u = this._str(info.getCredentialAttribute('user_name'));
            var pw = this._str(info.getCredentialAttribute('password'));
            if (!u || !pw) { return { ok: false, retry: false, error: 'The Basic Auth credential of the alias has no user name or no password.' }; }
            secrets.push(pw);
            rm.setBasicAuth(u, pw);
            return { ok: true };
        }
        var tok = this._str(info.getCredentialAttribute('access_token'));
        if (!tok) { return { ok: false, retry: true, error: 'The OAuth 2.0 credential of the alias returned no access token: check the OAuth profile and the client on the target.' }; }
        secrets.push(tok);
        rm.setRequestHeader('Authorization', 'Bearer ' + tok);
        return { ok: true };
    },

    _connectionInfo: function(aliasId) {
        var info = new sn_cc.ConnectionInfoProvider().getConnectionInfo(aliasId);
        return info || null;
    },

    // ---- esito ----------------------------------------------------------------
    _classify: function(t, meta, resp, status, maxChars, secrets) {
        if (!status) {
            var em = this._scrub(this._str(resp && resp.getErrorMessage ? resp.getErrorMessage() : ''), secrets);
            var code = /time ?out|timed out/i.test(em) ? 'timeout' : 'network';
            return this._fail(t, meta, code, 0, (code === 'timeout' ? t.name + ' did not answer in time' : t.name + ' could not be reached') +
                (em ? ' (' + this._cut(em) + ').' : '.'));
        }
        // Nome dell'header come misurato (spec §9 V1); l'altra grafia per sicurezza.
        var total = resp.getHeader('x-total-count');
        if (total === null || total === undefined || this._str(total) === '') { total = resp.getHeader('X-Total-Count'); }
        if (total !== null && total !== undefined && this._str(total) !== '') {
            var tn = parseInt(this._str(total), 10);
            meta.total = isNaN(tn) ? null : tn;
        }
        var text = this._str(resp.getBody());
        if (text.length > maxChars) {
            return this._fail(t, meta, 'too_large', status, 'The answer of ' + t.name + ' is too large (' + text.length + ' characters).');
        }
        var data = null, parsed = false;
        if (text !== '') {
            try { data = JSON.parse(text); parsed = true; } catch (ep) { data = null; }
        }
        if (status >= 200 && status < 300) {
            if (text !== '' && !parsed) {
                return this._fail(t, meta, 'bad_response', status, 'The answer of ' + t.name + ' is not JSON.');
            }
            return this._out(true, 'ok', status, data, '', meta);
        }
        var detail = this._scrub(this._remoteError(data, parsed ? '' : text), secrets);
        var c = (status === 401) ? 'auth' : (status === 403) ? 'forbidden' : 'http';
        return this._fail(t, meta, c, status, t.name + ' answered HTTP ' + status + (detail ? ': ' + this._cut(detail) : '.'));
    },

    // Messaggio d'errore della REST API di ServiceNow: { error: { message, detail } }.
    _remoteError: function(data, raw) {
        if (data && data.error) {
            var e = data.error;
            if (typeof e === 'string') { return e; }
            var m = this._str(e.message), d = this._str(e.detail);
            return d && d !== m ? (m ? m + ' - ' + d : d) : m;
        }
        return raw ? raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    },

    _fail: function(t, meta, code, status, error) {
        gs.warn('[PluginUpdater] remote ' + meta.endpoint + ' on ' + (t && t.name ? t.name : '(no instance)') + ': ' + code +
                (status ? ' (HTTP ' + status + ')' : ''));
        return this._out(false, code, status, null, error, meta);
    },

    _out: function(ok, code, status, data, error, meta) {
        return { ok: ok, code: code, status: status || 0, data: (data === undefined) ? null : data, error: '' + (error || ''), meta: meta };
    },

    // ---- utilita' ---------------------------------------------------------------
    // Toglie dai testi del target qualunque segreto usato nella chiamata.
    _scrub: function(text, secrets) {
        var s = '' + (text || '');
        for (var i = 0; i < secrets.length; i++) {
            if (secrets[i]) { s = s.split(secrets[i]).join('***'); }
        }
        return s;
    },

    _cut: function(s) { return s.length > this.MAX_ERROR_CHARS ? s.substring(0, this.MAX_ERROR_CHARS) + '...' : s; },

    // Stringa JavaScript da un valore Java o JS; null/undefined -> ''.
    _str: function(v) { return (v === null || v === undefined) ? '' : '' + v; },

    _isTrue: function(v) { v = this._str(v); return v === 'true' || v === '1'; },

    type: 'NPURemote'
});
