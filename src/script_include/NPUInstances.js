/*
 * Now Plugin Updater 2.0 — NPUInstances: registro delle istanze remote (R1, R2, R3).
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato dalle Business Rule della
 * tabella u_plugin_updater_instance e, dalla Fase 2.4, dal façade.
 *
 * Cosa garantisce:
 *  - URL normalizzato: solo https, niente path, query, frammento, userinfo o porta
 *    diversa da 443, niente indirizzi IP; forma salvata 'https://<host>' (R1).
 *  - Allow-list degli host (R2) dalla property npu.remote.allowed_hosts: CSV di host
 *    esatti o di '*.dominio' (uno o piu' livelli sotto il dominio, mai il dominio
 *    nudo). Property assente = default '*.service-now.com'; property presente ma vuota
 *    = nessun host ammesso (chiuso per difetto). Il controllo vale al salvataggio
 *    (qui) e a ogni chiamata (NPURemote, Fase 2.2).
 *  - Alias (R3): sys_alias di tipo connection / http_connection, con esattamente una
 *    http_connection attiva, una credenziale, e lo stesso URL dell'istanza. Qui non si
 *    legge MAI la credenziale: solo il riferimento.
 *  - Cancellazione rifiutata finche' l'istanza ha righe di log o batch aperti (R11).
 *  - URL non modificabile mentre sull'istanza c'e' lavoro in corso (R10): righe e
 *    sync in volo verrebbero giudicate sui dati di un'altra istanza.
 *  - Elenco per la UI e connection test (R4, Fase 2.4): le chiamate passano da
 *    NPURemote; qui si interpretano gli esiti e si scrivono u_last_test_*, u_family,
 *    u_build. Il test e' in sola lettura sul target.
 */
var NPUInstances = Class.create();
NPUInstances.prototype = Object.extendsObject(NPUBase, {

    INSTANCE_TABLE:        'u_plugin_updater_instance',
    ALLOWED_HOSTS_PROP:    'npu.remote.allowed_hosts',
    ALLOWED_HOSTS_DEFAULT: '*.service-now.com',
    // Stati di batch ancora aperti (u_plugin_updater_batch.u_state).
    OPEN_BATCH_STATES:     'running,scheduled',

    // ---- URL ----------------------------------------------------------------
    // { ok, url, host } oppure { ok:false, error }.
    normalizeUrl: function(raw) {
        var s = ('' + (raw === null || raw === undefined ? '' : raw)).trim();
        if (!s) { return this._urlErr('The URL is required.'); }
        if (/^http:\/\//i.test(s)) { return this._urlErr('Only https:// URLs are allowed.'); }
        var m = /^https:\/\/([^\/?#]+)(.*)$/i.exec(s);
        if (!m) { return this._urlErr('The URL must look like https://<instance>.service-now.com.'); }
        if (m[2] !== '' && m[2] !== '/') {
            return this._urlErr('The URL must not contain a path, a query or a fragment: use https://<host> only.');
        }
        var auth = m[1];
        if (auth.indexOf('@') >= 0) { return this._urlErr('The URL must not contain a user name or a password.'); }
        // IPv6 prima della porta: i due punti dentro le parentesi non sono una porta.
        if (auth.indexOf('[') >= 0 || auth.indexOf(']') >= 0) { return this._urlErr('IP addresses are not allowed: use the host name of the instance.'); }
        var host = auth.toLowerCase(), port = '';
        var colon = host.lastIndexOf(':');
        if (colon >= 0) { port = host.substring(colon + 1); host = host.substring(0, colon); }
        if (colon >= 0 && port !== '443') { return this._urlErr('Only the default https port (443) is allowed.'); }
        if (host.charAt(host.length - 1) === '.') { host = host.substring(0, host.length - 1); }
        if (this._isIpLike(host)) { return this._urlErr('IP addresses are not allowed: use the host name of the instance.'); }
        if (!this._validHost(host)) { return this._urlErr('The host name is not valid.'); }
        return { ok: true, url: 'https://' + host, host: host, error: '' };
    },

    _urlErr: function(msg) { return { ok: false, url: '', host: '', error: msg }; },

    // Nome host DNS: almeno due etichette, ognuna 1-63 caratteri [a-z0-9-], senza
    // trattino all'inizio o alla fine, totale fino a 253.
    _validHost: function(host) {
        if (!host || host.length > 253) { return false; }
        var labels = host.split('.');
        if (labels.length < 2) { return false; }
        for (var i = 0; i < labels.length; i++) {
            if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(labels[i])) { return false; }
        }
        return true;
    },

    // IPv4 (anche abbreviato), IPv6 tra parentesi, o un'ultima etichetta solo numerica.
    _isIpLike: function(host) {
        if (host.indexOf('[') >= 0 || host.indexOf(']') >= 0) { return true; }
        var labels = host.split('.');
        return /^[0-9]+$/.test(labels[labels.length - 1]);
    },

    // ---- allow-list (R2) ----------------------------------------------------
    // { patterns:[{exact}|{suffix}], invalid:[...], source:'default'|'property' }
    allowedPatterns: function() {
        var rec = this._local().propertyRecord(this.ALLOWED_HOSTS_PROP);
        var raw = rec ? rec.value : this.ALLOWED_HOSTS_DEFAULT;
        var out = { patterns: [], invalid: [], source: rec ? 'property' : 'default' };
        var parts = ('' + raw).split(',');
        for (var i = 0; i < parts.length; i++) {
            var p = parts[i].trim().toLowerCase();
            if (!p) { continue; }
            if (p.indexOf('*.') === 0) {
                var suffix = p.substring(2);
                if (this._validHost(suffix) && !this._isIpLike(suffix)) { out.patterns.push({ suffix: suffix }); }
                else { out.invalid.push(p); }
            } else if (this._validHost(p) && !this._isIpLike(p)) {
                out.patterns.push({ exact: p });
            } else {
                out.invalid.push(p);
            }
        }
        if (out.invalid.length) {
            gs.warn('[PluginUpdater] ' + this.ALLOWED_HOSTS_PROP + ': ignored invalid entries: ' + out.invalid.join(', '));
        }
        return out;
    },

    hostAllowed: function(host, allow) {
        host = ('' + (host || '')).toLowerCase();
        if (!host) { return false; }
        var pats = (allow || this.allowedPatterns()).patterns;
        for (var i = 0; i < pats.length; i++) {
            var p = pats[i];
            if (p.exact && p.exact === host) { return true; }
            if (p.suffix && host.length > p.suffix.length + 1 &&
                host.substring(host.length - p.suffix.length - 1) === '.' + p.suffix) { return true; }
        }
        return false;
    },

    // ---- alias (R3) ---------------------------------------------------------
    // '' se l'alias e' utilizzabile per url (gia' normalizzato), altrimenti il motivo.
    // Non legge la credenziale: controlla solo che la connessione ne abbia una.
    aliasProblem: function(aliasId, url) {
        aliasId = this._sysId(aliasId);
        if (!aliasId) { return 'Select a Connection & Credential alias.'; }
        var a = new GlideRecord('sys_alias');
        if (!a.get(aliasId)) { return 'The selected alias does not exist.'; }
        if ('' + a.getValue('type') !== 'connection' || '' + a.getValue('connection_type') !== 'http_connection') {
            return 'The alias must be a Connection alias of type HTTP(s) Connection.';
        }
        var c = new GlideRecord('http_connection');
        c.addQuery('connection_alias', aliasId);
        c.addQuery('active', true);
        c.setLimit(2);
        c.query();
        var n = 0, connUrl = '', cred = '';
        while (c.next()) {
            n++;
            connUrl = '' + (c.getValue('connection_url') || '');
            cred = '' + (c.getValue('credential') || '');
        }
        if (n === 0) { return 'The alias has no active HTTP(s) connection: create one in Connections & Credentials.'; }
        if (n > 1) { return 'The alias has more than one active HTTP(s) connection: keep exactly one.'; }
        if (!cred) { return 'The connection of the alias has no credential.'; }
        var cn = this.normalizeUrl(connUrl);
        if (!cn.ok || cn.url !== url) {
            return 'The URL of the alias connection (' + connUrl + ') does not match the instance URL (' + url + ').';
        }
        return '';
    },

    // ---- record (Business Rule "NPU - Validate instance") --------------------
    // Normalizza u_name e u_url sul record e restituisce '' o il motivo del rifiuto
    // (testo in inglese, mostrato all'utente).
    validateRecord: function(gr) {
        var errs = [];
        var name = ('' + (gr.getValue('u_name') || '')).trim();
        if (!name) { errs.push('The name is required.'); } else { gr.setValue('u_name', name); }
        var n = this.normalizeUrl(gr.getValue('u_url'));
        if (!n.ok) {
            errs.push(n.error);
        } else {
            gr.setValue('u_url', n.url);
            var allow = this.allowedPatterns();
            if (!allow.patterns.length) {
                errs.push('No remote host is allowed: the property ' + this.ALLOWED_HOSTS_PROP + ' is empty.');
            } else if (!this.hostAllowed(n.host, allow)) {
                errs.push('The host ' + n.host + ' is not in the allow-list (' + this.ALLOWED_HOSTS_PROP + ').');
            }
            if (this._urlInUse(n.url, gr.getUniqueValue())) { errs.push('Another instance already uses this URL.'); }
            var ap = this.aliasProblem(gr.getValue('u_alias'), n.url);
            if (ap) { errs.push(ap); }
        }
        return errs.join(' ');
    },

    _urlInUse: function(url, selfId) {
        var g = new GlideRecord(this.INSTANCE_TABLE);
        g.addQuery('u_url', url);
        if (selfId) { g.addQuery('sys_id', '!=', selfId); }
        g.setLimit(1);
        g.query();
        return g.hasNext();
    },

    // ---- cancellazione (Business Rule "NPU - Protect instance delete") -------
    // { rows, batches }: righe di log attive e batch aperti dell'istanza.
    openWork: function(instanceId) {
        var id = this._sysId(instanceId), out = { rows: 0, batches: 0 };
        if (!id) { return out; }
        out.rows = this._countOpen(this.LOG_TABLE, 'u_status', this.ACTIVE_STATUSES + ',scheduled', id);
        out.batches = this._countOpen(this.BATCH_TABLE, 'u_state', this.OPEN_BATCH_STATES, id);
        return out;
    },

    // Senza il campo u_target_instance non possono esistere righe remote: 0. Il
    // controllo serve perche' una condizione su un campo inesistente verrebbe
    // ignorata e conterebbe tutta la tabella.
    _countOpen: function(table, field, values, id) {
        var probe = new GlideRecord(table);
        if (!probe.isValid() || !probe.isValidField('u_target_instance')) { return 0; }
        var ga = new GlideAggregate(table);
        ga.addQuery('u_target_instance', id);
        ga.addQuery(field, 'IN', values);
        ga.addAggregate('COUNT');
        ga.query();
        return ga.next() ? (parseInt(ga.getAggregate('COUNT'), 10) || 0) : 0;
    },

    // '' se si puo' cancellare, altrimenti il motivo.
    deleteProblem: function(instanceId) {
        var w = this.openWork(instanceId);
        if (!w.rows && !w.batches) { return ''; }
        var parts = [];
        if (w.rows) { parts.push(w.rows + (w.rows === 1 ? ' install still open' : ' installs still open')); }
        if (w.batches) { parts.push(w.batches + (w.batches === 1 ? ' batch still open' : ' batches still open')); }
        return 'This instance cannot be deleted: it has ' + parts.join(' and ') +
               '. Wait until they finish, or cancel them from the Monitor, then delete it. To stop using it now, deactivate it.';
    },

    // ---- cambio di destinazione (Business Rule "NPU - Validate instance", R10) --
    // '' se l'URL puo' cambiare, altrimenti il motivo. Il confronto e' tra URL
    // normalizzati: una diversa grafia dello stesso host non e' un cambio.
    retargetProblem: function(current, previous) {
        var n = this.normalizeUrl(current.getValue('u_url')), old = this.normalizeUrl(previous.getValue('u_url'));
        if (n.ok && old.ok && n.url === old.url) { return ''; }
        var id = this._sysId(current.getUniqueValue());
        if (!id) { return ''; }
        var work = this.openWork(id), recent = this._recentFailedPlans(id), parts = [];
        if (work.rows) { parts.push(work.rows + (work.rows === 1 ? ' install still open' : ' installs still open')); }
        if (work.batches) { parts.push(work.batches + (work.batches === 1 ? ' batch still open' : ' batches still open')); }
        if (recent) { parts.push(recent + (recent === 1 ? ' failed install still being re-checked' : ' failed installs still being re-checked')); }
        if (this._syncActive(id)) { parts.push('a Store sync running'); }
        if (!parts.length) { return ''; }
        return 'The URL of this instance cannot be changed: it has ' + parts.join(', ') +
               '. Wait until this work ends, or register the other URL as a new instance.';
    },

    // Righe fallite con un piano che il monitor remoto ricontrolla ancora: stessa
    // finestra di NPUInstallLog.instancesToCheck.
    _recentFailedPlans: function(id) {
        var probe = new GlideRecord(this.LOG_TABLE);
        // Una condizione su un campo assente verrebbe ignorata.
        if (!probe.isValidField('u_target_instance') || !probe.isValidField('u_remote_plan')) { return 0; }
        var ga = new GlideAggregate(this.LOG_TABLE);
        ga.addQuery('u_target_instance', id);
        ga.addQuery('u_status', 'failed');
        ga.addNotNullQuery('u_remote_plan');
        ga.addQuery('u_completed_at', '>=', gs.hoursAgo(this._reconciler().REMOTE_REVERIFY_HOURS));
        ga.addAggregate('COUNT');
        ga.query();
        return ga.next() ? (parseInt(ga.getAggregate('COUNT'), 10) || 0) : 0;
    },

    // Sync dello Store dell'istanza ancora 'running' e non scaduta (nessuna
    // chiamata al target: si legge solo lo stato sulla console).
    _syncActive: function(id) {
        return new NPUBase(new NPURemoteAdapter(id))._storeSync()._syncLocked();
    },

    // ---- elenco per la UI ------------------------------------------------------
    // Nessun segreto: dell'alias solo il nome visualizzato.
    listInstances: function() {
        var out = [];
        var g = new GlideRecord(this.INSTANCE_TABLE);
        g.orderBy('u_name');
        g.setLimit(200);
        g.query();
        while (g.next()) { out.push(this._row(g)); }
        return this._ok({ instances: out });
    },

    _row: function(g) {
        var build = this._s(g.getValue('u_build'));
        return {
            id: '' + g.getUniqueValue(),
            name: this._s(g.getValue('u_name')),
            url: this._s(g.getValue('u_url')),
            active: this._true(g.getValue('u_active')),
            alias: this._s(g.getDisplayValue('u_alias')),
            family: this._s(g.getValue('u_family')),
            patch: this.parseBuild(build).patch,
            build: build,
            lastTest: { status: this._s(g.getValue('u_last_test_status')), message: this._s(g.getValue('u_last_test_message')),
                        on: g.getValue('u_last_tested_on') ? this._s(g.getDisplayValue('u_last_tested_on')) : '' }
        };
    },

    // Famiglia e patch dal valore di glide.war, per esempio
    // glide-brazil-08-25-2026__patch3w51-12-11-2026_12-16-2026_1307.zip -> Brazil, 3w51.
    parseBuild: function(war) {
        war = this._s(war);
        var f = /^glide-([a-z]+)-/i.exec(war), p = /__patch([0-9a-z]+?)(-|\.zip|$)/i.exec(war);
        var fam = f ? f[1].charAt(0).toUpperCase() + f[1].substring(1).toLowerCase() : '';
        return { family: fam, patch: p ? p[1] : '' };
    },

    // ---- connection test (R4) --------------------------------------------------
    TEST_TIMEOUT_MS: 20000,
    REQUIRED_ROLES: ['admin', 'sn_cicd.sys_ci_automation'],
    BASIC_RESTRICTION_ROLE: 'snc_basic_auth_api_access',
    // Tabelle non documentate che NPU usera' (spec R5): sondate con l'Aggregate API.
    PROBE_TABLES: ['sys_app_version', 'sys_suite_config', 'sys_batch_install_plan'],

    // Esegue il test, lo salva sul record e restituisce
    // { status: ok|warning|failed, message, checks:[{key, level, message}], family, patch, build, kind, user, ms }.
    // level: ok | info | warning | error.
    testInstance: function(instanceId) {
        var id = this._sysId(instanceId);
        if (!id) { return this._err('bad_request', 'Select an instance.'); }
        var g = new GlideRecord(this.INSTANCE_TABLE);
        if (!g.get(id)) { return this._err('not_found', 'The instance does not exist.'); }
        var res = this._runTest(id);
        this._saveTest(g, res);
        return this._ok(res);
    },

    _runTest: function(id) {
        var t0 = new Date().getTime();
        var res = { status: 'ok', message: '', checks: [], family: '', patch: '', build: '', kind: '', user: '', ms: 0 };
        var rem = new NPURemote();
        var self = this;
        function add(key, level, msg) { res.checks.push({ key: key, level: level, message: msg }); }
        function call(key, opts) { opts.timeoutMs = self.TEST_TIMEOUT_MS; return rem.call(id, key, opts); }
        function finish() { res.ms = new Date().getTime() - t0; return self._summary(res); }

        var tgt = rem.target(id);
        if (!tgt.ok) { add('target', 'error', tgt.error); return finish(); }
        res.kind = tgt.kind; res.user = tgt.user;

        // 1. connessione, autenticazione e build
        var o = call('table.read', { args: { table: 'sys_properties' }, query: { sysparm_query: 'name=glide.war', sysparm_fields: 'value', sysparm_limit: 1 } });
        if (!o.ok) { add('connection', 'error', this._hint(o, tgt)); return finish(); }
        var rows = this._rows(o);
        res.build = rows.length ? this._s(rows[0].value) : '';
        var pb = this.parseBuild(res.build);
        res.family = pb.family; res.patch = pb.patch;
        add('connection', 'ok', 'Connected to ' + tgt.url + ' (' + (tgt.kind === 'oauth' ? 'OAuth 2.0' : 'Basic') + ', ' + o.meta.ms + ' ms).');
        if (res.family) { add('build', 'ok', 'Release ' + res.family + (res.patch ? ' Patch ' + res.patch : '') + '.'); }
        else { add('build', 'warning', 'The release of the target could not be read (glide.war): the checks below cannot be tied to a family.'); }

        // 2. identita' e ruoli del service user (solo Basic: con OAuth l'utente non e' visibile dalla console)
        if (tgt.kind === 'basic') { this._checkUser(call, tgt, add); }
        else {
            add('identity', 'info', 'OAuth 2.0: the console cannot see which user the OAuth client runs as. ' +
                'Run the service-user check script on the target to verify its roles.');
        }

        // 3. indice delle applicazioni (documentato): serve a Discover e all'esito delle installazioni
        o = call('table.read', { args: { table: 'sys_scope' }, query: { sysparm_query: 'sys_class_name=sys_store_app', sysparm_fields: 'scope,version', sysparm_limit: 1 } });
        rows = this._rows(o);
        if (o.ok && rows.length === 1 && rows[0].hasOwnProperty('version')) {
            add('app_index', 'ok', 'Application index readable (' + (o.meta.total === null ? '?' : o.meta.total) + ' store applications).');
        } else {
            add('app_index', 'error', 'The application index (sys_scope) cannot be read: ' + this._why(o) +
                ' Discover and the install outcome need it.');
        }

        // 4. App Manager (non documentato): elenco degli aggiornamenti
        o = call('appmanager.apps', { query: { tab_context: 'updates', sysparm_limit: 1 } });
        // Niente verita' degli array (lezione v1 §15.17): in Rhino un array vuoto vale false,
        // e un target con 0 aggiornamenti sembrava un contratto cambiato (misurato su Brazil, 2026-12-30).
        var res0 = this._obj(o.ok ? o.data : null) ? o.data.result : null;
        var apps = (this._obj(res0) && res0.hasOwnProperty('apps') && this._obj(res0.apps)) ? res0.apps : null;
        var shapeOk = apps !== null && typeof apps.length === 'number' &&
            (apps.length === 0 || (apps[0].hasOwnProperty('sys_id') && apps[0].hasOwnProperty('scope') &&
             apps[0].hasOwnProperty('version') && apps[0].hasOwnProperty('latest_version')));
        if (shapeOk) {
            add('app_manager', 'ok', 'App Manager reachable (' + (o.meta.total === null ? '?' : o.meta.total) + ' updates available).');
        } else {
            add('app_manager', 'error', 'App Manager (not a documented API) did not answer as expected: ' + this._why(o) +
                this._familyNote(res) + ' Discover cannot list the updates of this instance.');
        }

        // 5. tabelle non documentate
        for (var i = 0; i < this.PROBE_TABLES.length; i++) {
            var tb = this.PROBE_TABLES[i];
            o = call('stats.read', { args: { table: tb }, query: { sysparm_count: 'true' } });
            var st = (o.ok && this._obj(o.data) && this._obj(o.data.result)) ? o.data.result.stats : null;
            var cnt = this._obj(st) ? st.count : undefined;
            if (cnt === undefined || cnt === null) {
                add('probe_' + tb, 'warning', 'The table ' + tb + ' (not documented) cannot be read: ' + this._why(o) + this._familyNote(res));
            } else {
                add('probe_' + tb, 'ok', 'Table ' + tb + ' readable.');
            }
        }
        return finish();
    },

    _checkUser: function(call, tgt, add) {
        var u = tgt.user;
        if (!u || /[\^=]/.test(u)) { add('identity', 'error', 'The Basic credential of the alias has no valid user name.'); return; }
        var o = call('table.read', { args: { table: 'sys_user' },
            query: { sysparm_query: 'user_name=' + u, sysparm_fields: 'sys_id,user_name,active,web_service_access_only,failed_attempts', sysparm_limit: 2 } });
        var rows = this._rows(o);
        if (!o.ok) { add('identity', 'error', this._hint(o, tgt)); return; }
        if (rows.length !== 1) { add('identity', 'error', 'The service user ' + u + ' was not found on the target.'); return; }
        var r = rows[0];
        add('identity', 'ok', 'Service user ' + u + '.');
        if (!this._true(r.web_service_access_only)) {
            add('web_service_access_only', 'warning', 'The service user ' + u + ' is not "Web service access only": recommended, so that the account cannot log in to the UI.');
        }
        var fa = parseInt(this._s(r.failed_attempts), 10);
        if (fa > 0) {
            add('failed_attempts', 'warning', fa + ' failed login attempts are recorded for ' + u + ' on the target: a lockout policy, if any, may lock the account.');
        }
        var uid = this._sysId(r.sys_id);
        o = call('table.read', { args: { table: 'sys_user_has_role' }, query: { sysparm_query: 'user=' + uid, sysparm_fields: 'role.name', sysparm_limit: 1000 } });
        if (!o.ok || !uid) { add('roles', 'error', 'The roles of ' + u + ' cannot be read: ' + this._why(o)); return; }
        var names = {}, rr = this._rows(o);
        for (var i = 0; i < rr.length; i++) { names[this._s(rr[i]['role.name'])] = true; }
        var missing = [];
        for (var j = 0; j < this.REQUIRED_ROLES.length; j++) { if (!names[this.REQUIRED_ROLES[j]]) { missing.push(this.REQUIRED_ROLES[j]); } }
        if (missing.length) {
            add('roles', 'error', 'The service user ' + u + ' lacks the role' + (missing.length > 1 ? 's ' : ' ') + missing.join(', ') +
                ': admin is needed to read the tables NPU uses, sn_cicd.sys_ci_automation by the CI/CD install API.');
        } else {
            add('roles', 'ok', 'Roles ' + this.REQUIRED_ROLES.join(' and ') + ' present.');
        }
        if (!names[this.BASIC_RESTRICTION_ROLE]) {
            add('basic_auth_role', 'warning', 'The service user ' + u + ' lacks the role ' + this.BASIC_RESTRICTION_ROLE +
                ': Basic authentication works now, but stops working if the target restricts Basic authentication (glide.authenticate.basic_auth.restriction.enforce).');
        }
    },

    // Messaggio prescrittivo per una chiamata fallita (R4).
    _hint: function(o, tgt) {
        if (o.code === 'auth' && o.status === 401) {
            if (tgt.kind === 'oauth') {
                return 'The target refused the OAuth token (HTTP 401), also after a fresh read of the alias. Check that the OAuth client on the target is active, ' +
                       'that the OAuth profile of the alias points to the token URL of the target (/oauth_token.do), and that client id and secret match.';
            }
            return 'Authentication failed (HTTP 401) for the service user ' + tgt.user + '. Check, in this order: ' +
                   '1) the password is really stored on the target: a password that does not satisfy the password policy of the target is saved EMPTY, without an error ' +
                   '(run the service-user check script on the target); ' +
                   '2) the user has the role ' + this.BASIC_RESTRICTION_ROLE + ', required when the target restricts Basic authentication; ' +
                   '3) the password in the credential of the alias matches the one of the target. ' +
                   'Every failed attempt raises the failed login count on the target: fix the cause before testing again.';
        }
        if (o.code === 'forbidden') {
            if (/unscoped api/i.test(o.error)) {
                return 'The target answered "Access to unscoped api is not allowed" (HTTP 403): the OAuth client on the target has no link to the auth scope useraccount. ' +
                       'Add it in the OAuth client record (Auth Scopes), then test again.';
            }
            return 'The target refused the read (HTTP 403): the service user needs the role admin. ' + o.error;
        }
        if (o.code === 'timeout') {
            return 'The target did not answer within ' + (this.TEST_TIMEOUT_MS / 1000) + ' seconds. A sleeping or hibernating instance answers only after it wakes up: open it in a browser, then test again.';
        }
        if (o.code === 'network') { return 'The console could not reach the target. ' + o.error + ' Check the URL and that the instance exists.'; }
        if (o.code === 'bad_response') {
            return 'The target answered with a page that is not JSON: the instance may be hibernating or redirecting to a login page. Open it in a browser, then test again.';
        }
        return o.error || ('The call failed (' + o.code + ').');
    },

    _why: function(o) {
        if (!o) { return 'no answer.'; }
        if (o.ok) { return 'the answer does not have the expected shape.'; }
        return (o.status ? 'HTTP ' + o.status + ', ' : '') + (o.error || o.code) + (/[.!?]$/.test(o.error || '') ? '' : '.');
    },

    _familyNote: function(res) {
        return res.family ? ' The contract may differ in ' + res.family + (res.patch ? ' Patch ' + res.patch : '') + '.' : '';
    },

    _summary: function(res) {
        var errs = [], warns = [];
        for (var i = 0; i < res.checks.length; i++) {
            if (res.checks[i].level === 'error') { errs.push(res.checks[i].message); }
            else if (res.checks[i].level === 'warning') { warns.push(res.checks[i].message); }
        }
        res.status = errs.length ? 'failed' : (warns.length ? 'warning' : 'ok');
        res.message = errs.length ? errs.join(' ') : (warns.length ? warns.join(' ') :
            'All checks passed' + (res.family ? ' (' + res.family + (res.patch ? ' Patch ' + res.patch : '') + ')' : '') + '.');
        return res;
    },

    // ---- monitor remoto (R8) ---------------------------------------------------
    // Ultimo test fallito: il monitor non chiama l'istanza finche' un test di
    // connessione non riesce ('ok' o 'warning').
    accessBlocked: function(instanceId) {
        var g = new GlideRecord(this.INSTANCE_TABLE);
        return g.get(this._sysId(instanceId)) && this._s(g.getValue('u_last_test_status')) === 'failed';
    },

    // 401 o 403 visto dal monitor: si registra come un test fallito.
    recordAccessFailure: function(instanceId, message) {
        var g = new GlideRecord(this.INSTANCE_TABLE);
        if (!g.get(this._sysId(instanceId))) { return; }
        this._saveTest(g, { status: 'failed', family: '', build: '',
            message: 'Monitoring stopped, access refused by the instance: ' + this._s(message) +
                     ' Fix the access, then run the connection test again.' });
    },

    // Il Business Rule di validazione non rivaluta il record: cambiano solo campi del test.
    _saveTest: function(g, res) {
        g.setValue('u_last_test_status', res.status);
        g.setValue('u_last_test_message', res.message.length > 4000 ? res.message.substring(0, 3997) + '...' : res.message);
        g.setValue('u_last_tested_on', new GlideDateTime());
        if (res.family) { g.setValue('u_family', res.family); }
        if (res.build) { g.setValue('u_build', res.build.substring(0, 255)); }
        g.update();
    },

    _rows: function(o) {
        if (!o || !o.ok || !this._obj(o.data)) { return []; }
        var r = o.data.result;
        return (this._obj(r) && typeof r.length === 'number') ? r : [];
    },
    // Oggetto o array (anche vuoto): mai la verita' di un array (v1 §15.17).
    _obj: function(v) { return v !== null && v !== undefined && typeof v === 'object'; },
    _s: function(v) { return (v === null || v === undefined) ? '' : '' + v; },
    _true: function(v) { v = this._s(v); return v === 'true' || v === '1'; },

    type: 'NPUInstances'
});
