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
        var rec = this._platformPropRec(this.ALLOWED_HOSTS_PROP);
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
        out.rows = this._countOpen(this.LOG_TABLE, 'u_status', this.ACTIVE_STATUSES, id);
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

    type: 'NPUInstances'
});
