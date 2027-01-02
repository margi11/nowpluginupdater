/*
 * Now Plugin Updater 2.0 — NPUSuite: aggiornamento di una suite (v2 spec SU1-SU4, gate PG5, step 4.7c).
 * Autore: Gianmario Marongiu
 * Global, non client-callable. Chiamato da PluginUpdaterAjax.
 *
 * Cosa contiene:
 *  - overview() (SU1): le suite dell'istanza (sys_suite_config compatibili o installate),
 *    per nome l'ultima config compatibile, e per ogni membro update / current /
 *    not installed / blocked / unavailable. Le versioni installate si leggono in blocco
 *    (SU3). Il flag `installed` della config NON vuol dire "tutto aggiornato": la
 *    piattaforma lo mette su ogni config per cui e' stato installato un piano (§7.3 4.7b).
 *  - planRequest / planFor(config, scope): il corpo di
 *    POST …/appmanager/batch/dependencies?targetRelease=false con suiteInfo (§9 V4).
 *    Remoto: la chiamata la fa il server tramite l'alias. Locale (decisione A): il server
 *    restituisce il corpo, il browser fa la POST e manda il risultato a checkPlan.
 *  - checkPlan(config, raw, scope): valida il piano cosi' com'e' (note gc_id, pacchetti
 *    membri attivi della config alla versione del m2m e sopra quella installata, niente
 *    block_install, niente conflitti, niente demo data (O), al massimo 50 pacchetti (R)).
 *    Un piano che non passa non si lancia: torna con launchable false e i motivi.
 *  - createSuiteBatch(config, scope, raw, confirm): un batch con una riga per pacchetto,
 *    nell'ordine del piano, target = versione del piano (S), tutto o niente (P).
 *    Remoto: il piano si ricalcola sul server e si confronta con quello confermato.
 * Il lancio sta in NPUInstallLog (launchSuite remoto, claimSuite/attachSuitePlan/
 * findSuiteLaunch locale): UNA POST app/batch/install per l'intero piano (decisioni C, M).
 * L'esito di ogni riga resta la versione installata.
 */
var NPUSuite = Class.create();
NPUSuite.prototype = Object.extendsObject(NPUBase, {

    // Decisione R: un piano piu' grande non e' stato provato in una sola chiamata.
    MAX_PACKAGES: 50,
    CONFIG_CAP: 1000,
    MEMBER_CAP_PER_CONFIG: 5000,
    GC_PREFIX: 'gc_id:',
    // Stati delle dipendenze che la piattaforma cambiera' (§7.3 4.7a).
    OUTSIDE_STATES: { will_be_updated: true, will_be_installed: true },
    NOTE_MAX: 200,
    NAME_MAX: 100,

    _on: function(v) { v = ('' + v).toLowerCase(); return v === 'true' || v === '1'; },
    _list: function(v) { return v !== null && v !== undefined && typeof v === 'object' && typeof v.length === 'number'; },
    _str: function(v) { return (v === null || v === undefined) ? '' : ('' + v).trim(); },

    // ---- SU1 --------------------------------------------------------------------
    // Per nome di suite: l'ultima config compatibile (versione confrontata con _cmpVer:
    // sys_suite_config.version e' una stringa) e la config installata, se c'e'.
    _latestByName: function(configs) {
        var by = {}, names = [];
        for (var i = 0; i < configs.length; i++) {
            var c = configs[i], name = this._str(c.name) || 'Suite';
            if (!by.hasOwnProperty(name)) { by[name] = { name: name, latest: null, installed: null }; names.push(name); }
            var e = by[name];
            if (c.compatible && (!e.latest || this._cmpVer(c.version, e.latest.version) > 0)) { e.latest = c; }
            if (c.installed && (!e.installed || this._cmpVer(c.version, e.installed.version) > 0)) { e.installed = c; }
        }
        names.sort();
        var out = [];
        for (var n = 0; n < names.length; n++) { out.push(by[names[n]]); }
        return out;
    },

    // Membri delle config indicate: { configId: [ { scope, version } ] }.
    _members: function(configIds) {
        var out = {}, i;
        for (i = 0; i < configIds.length; i++) { out[configIds[i]] = []; }
        if (!configIds.length) { return out; }
        var rows = this.adapter.suiteMembers(configIds, this.MEMBER_CAP_PER_CONFIG * configIds.length);
        for (i = 0; i < rows.length; i++) {
            var owner = this._str(rows[i].config), scope = this._str(rows[i].scope);
            if (!out.hasOwnProperty(owner) || !scope) { continue; }
            out[owner].push({ scope: scope, version: this._str(rows[i].version) });
        }
        return out;
    },

    // { 'scope@version': { dependencies, sourceAppId, blocked } } per le coppie indicate.
    _versionRows: function(pairs) {
        var scopes = [], versions = [], seenS = {}, seenV = {}, want = {}, i;
        for (i = 0; i < pairs.length; i++) {
            want[pairs[i].scope + '@' + pairs[i].version] = true;
            if (!seenS.hasOwnProperty(pairs[i].scope)) { seenS[pairs[i].scope] = true; scopes.push(pairs[i].scope); }
            if (!seenV.hasOwnProperty(pairs[i].version)) { seenV[pairs[i].version] = true; versions.push(pairs[i].version); }
        }
        var out = {};
        for (var c = 0; c < scopes.length; c += this.IN_CHUNK) {
            var rows = this.adapter.appVersions(scopes.slice(c, c + this.IN_CHUNK), versions, 20000);
            for (var r = 0; r < rows.length; r++) {
                var k = this._str(rows[r].scope) + '@' + this._str(rows[r].version);
                if (!want.hasOwnProperty(k)) { continue; }
                out[k] = { dependencies: this._str(rows[r].dependencies), sourceAppId: this._str(rows[r].sourceAppId), blocked: this._on(rows[r].blockInstall) };
            }
        }
        return out;
    },

    overview: function() {
        var configs = this.adapter.suiteConfigsAll(this.CONFIG_CAP);
        var groups = this._latestByName(configs), ids = [], g, i;
        for (g = 0; g < groups.length; g++) { if (groups[g].latest) { ids.push(groups[g].latest.sysId); } }
        var members = this._members(ids);
        var scopes = [], seen = {};
        for (i = 0; i < ids.length; i++) {
            var ml = members[ids[i]];
            for (var m = 0; m < ml.length; m++) { if (!seen.hasOwnProperty(ml[m].scope)) { seen[ml[m].scope] = true; scopes.push(ml[m].scope); } }
        }
        var installed = scopes.length ? this.adapter.versionsByScope(scopes) : {};
        // block_install e disponibilita' solo per i membri indietro.
        var behind = [];
        for (i = 0; i < ids.length; i++) {
            var list = members[ids[i]];
            for (var b = 0; b < list.length; b++) {
                var inst = installed.hasOwnProperty(list[b].scope) ? installed[list[b].scope] : null;
                if (inst && list[b].version && this._cmpVer(list[b].version, inst.version) > 0) { behind.push(list[b]); }
            }
        }
        var vrows = behind.length ? this._versionRows(behind) : {};
        var suites = [];
        for (g = 0; g < groups.length; g++) {
            var e = groups[g];
            var s = { name: e.name, configId: e.latest ? e.latest.sysId : '', version: e.latest ? e.latest.version : '',
                      installedConfigId: e.installed ? e.installed.sysId : '', installedVersion: e.installed ? e.installed.version : '',
                      counts: { update: 0, current: 0, notInstalled: 0, blocked: 0, unavailable: 0 }, members: [] };
            var mem = e.latest ? members[e.latest.sysId] : [];
            for (var k = 0; k < mem.length; k++) {
                var x = mem[k], iv = installed.hasOwnProperty(x.scope) ? installed[x.scope] : null, status;
                if (!iv) { status = 'notInstalled'; }
                else if (!x.version || this._cmpVer(x.version, iv.version) <= 0) { status = 'current'; }
                else {
                    var vr = vrows.hasOwnProperty(x.scope + '@' + x.version) ? vrows[x.scope + '@' + x.version] : null;
                    status = !vr ? 'unavailable' : (vr.blocked ? 'blocked' : 'update');
                }
                s.counts[status]++;
                s.members.push({ scope: x.scope, name: iv ? iv.name : x.scope, appId: iv ? iv.id : '', current: iv ? iv.version : '', target: x.version, status: status });
            }
            s.members.sort(function(p, q) { return p.name.toLowerCase() < q.name.toLowerCase() ? -1 : (p.name.toLowerCase() > q.name.toLowerCase() ? 1 : 0); });
            suites.push(s);
        }
        return this._ok({ suites: suites });
    },

    // ---- piano ------------------------------------------------------------------
    // Config compatibile e membro indietro: { config, member, inst, vrow } o { err }.
    _root: function(configIdIn, scopeIn) {
        var configId = this._sysId(configIdIn), scope = this._str(scopeIn);
        if (!configId) { return { err: this._err('bad_request', 'valid suite config required') }; }
        if (!/^[A-Za-z0-9_]{1,100}$/.test(scope)) { return { err: this._err('bad_request', 'valid scope required') }; }
        var configs = this.adapter.suiteConfigsAll(this.CONFIG_CAP), config = null, i;
        for (i = 0; i < configs.length; i++) { if (configs[i].sysId === configId) { config = configs[i]; break; } }
        if (!config) { return { err: this._err('not_found', 'The suite does not exist on this instance.') }; }
        if (!config.compatible) { return { err: this._err('bad_request', 'This suite version is not compatible with the instance.') }; }
        var members = this._members([configId])[configId], member = null;
        for (i = 0; i < members.length; i++) { if (members[i].scope === scope) { member = members[i]; break; } }
        if (!member) { return { err: this._err('bad_request', 'The application is not part of this suite.') }; }
        var inst = this.adapter.versionsByScope([scope]);
        inst = inst.hasOwnProperty(scope) ? inst[scope] : null;
        if (!inst) { return { err: this._err('bad_request', 'The application is not installed.') }; }
        if (this._cmpVer(member.version, inst.version) <= 0) { return { err: this._err('bad_request', 'The application is already at the suite version.') }; }
        var vr = this._versionRows([member])[scope + '@' + member.version];
        if (!vr) { return { err: this._err('bad_request', 'The suite version of the application is not available on this instance.') }; }
        if (vr.blocked) { return { err: this._err('conflict', 'The installation of this application version is blocked.', { reason: 'blocked' }) }; }
        return { config: config, configId: configId, scope: scope, member: member, inst: inst, vrow: vr, members: members };
    },

    // Corpo di batch/dependencies con suiteInfo (§9 V4): selectedAppId = source_app_id.
    _requestBody: function(root) {
        return {
            dependencies: [{ scope: root.scope, version: root.member.version, dependencies: root.vrow.dependencies }],
            suiteInfo: { selectedSuiteId: root.configId, selectedAppId: root.vrow.sourceAppId || root.inst.id }
        };
    },

    planFor: function(configIdIn, scopeIn) {
        var root = this._root(configIdIn, scopeIn);
        if (root.err) { return root.err; }
        var body = this._requestBody(root);
        if (!this._instanceId()) {
            // Decisione A: in locale la POST la fa il browser con la sessione dell'admin.
            return this._ok({ local: true, request: body, endpoint: '/api/sn_appclient/v1/appmanager/batch/dependencies?targetRelease=false' });
        }
        var raw = this.adapter.batchDependencies(body);
        return this._check(root, raw);
    },

    // Il result della POST, con o senza l'involucro { result }.
    _unwrap: function(raw) {
        if (raw && typeof raw === 'object' && raw.result && typeof raw.result === 'object' && !raw.install_plan) { return raw.result; }
        return raw;
    },

    checkPlan: function(configIdIn, raw, scopeIn) {
        var root = this._root(configIdIn, scopeIn);
        if (root.err) { return root.err; }
        return this._check(root, raw);
    },

    _check: function(root, rawIn) {
        var raw = this._unwrap(rawIn), reasons = [], i;
        var plan = (raw && typeof raw === 'object') ? raw.install_plan : null;
        if (!plan || typeof plan !== 'object') { return this._err('bad_request', 'The suite plan has no install plan.'); }
        var pk = this._list(plan.packages) ? plan.packages : [];
        if (this._str(plan.notes) !== this.GC_PREFIX + root.configId) { reasons.push('The plan does not belong to this suite version.'); }
        if (!pk.length) { reasons.push('The plan has no applications to update.'); }
        if (pk.length > this.MAX_PACKAGES) { reasons.push('The plan has ' + pk.length + ' applications: at most ' + this.MAX_PACKAGES + ' are installed in one suite update.'); }
        var conflicts = this._conflicts(raw.conflicts);
        if (conflicts.length) { reasons.push('The plan has ' + conflicts.length + ' conflict' + (conflicts.length === 1 ? '' : 's') + '.'); }

        // Pacchetti: membri attivi della config, alla versione del m2m, sopra la installata.
        var mByScope = {}, ids = [], seenId = {}, pairs = [];
        for (i = 0; i < root.members.length; i++) { mByScope[root.members[i].scope] = root.members[i].version; }
        for (i = 0; i < pk.length && i < this.MAX_PACKAGES; i++) {
            var id = this._sysId(pk[i] ? pk[i].id : '');
            if (id && !seenId.hasOwnProperty(id)) { seenId[id] = true; ids.push(id); }
        }
        var store = ids.length ? this.adapter.storeAppsById(ids, ids.length) : {};
        var packages = [], inPlan = {}, hasRoot = false, keyParts = [], seenPk = {};
        for (i = 0; i < pk.length && i < this.MAX_PACKAGES; i++) {
            var p = pk[i] || {}, pid = this._sysId(p.id), ver = this._str(p.requested_version);
            var rec = (pid && store.hasOwnProperty(pid)) ? store[pid] : null;
            var label = rec ? rec.name : (this._str(p.id) || 'unknown package');
            var why = '';
            if (!pid) { why = 'invalid application id'; }
            else if (seenPk.hasOwnProperty(pid)) { why = 'listed twice'; }
            else if (this._str(p.type) !== 'application') { why = 'not an application'; }
            else if (p.load_demo_data === true || this._str(p.load_demo_data) === 'true') { why = 'asks for demo data, which a suite update does not load'; }
            else if (!rec || !this._on(rec.active)) { why = 'not an installed application'; }
            else if (!mByScope.hasOwnProperty(rec.scope)) { why = 'not part of this suite version'; }
            else if (!ver || ver !== mByScope[rec.scope]) { why = 'version ' + (ver || '(none)') + ' is not the suite version ' + mByScope[rec.scope]; }
            else if (this._cmpVer(ver, rec.version) <= 0) { why = 'already at ' + rec.version; }
            if (pid) { seenPk[pid] = true; }
            if (why) { reasons.push(label + ': ' + why + '.'); continue; }
            inPlan[rec.scope] = true;
            if (rec.scope === root.scope) { hasRoot = true; }
            pairs.push({ scope: rec.scope, version: ver });
            packages.push({ id: pid, scope: rec.scope, name: rec.name, current: rec.version, target: ver,
                            note: this._str(p.notes).substring(0, this.NOTE_MAX), pos: packages.length });
            keyParts.push(pid + '@' + ver);
        }
        if (packages.length && !hasRoot) { reasons.push('The plan does not include the selected application.'); }
        // block_install sulla versione di ogni pacchetto.
        var vrows = pairs.length ? this._versionRows(pairs) : {};
        for (i = 0; i < packages.length; i++) {
            var vr = vrows[packages[i].scope + '@' + packages[i].target];
            if (!vr) { reasons.push(packages[i].name + ': version ' + packages[i].target + ' is not available on the instance.'); }
            else if (vr.blocked) { reasons.push(packages[i].name + ': the installation of version ' + packages[i].target + ' is blocked.'); }
        }
        var outside = this._outside(raw, inPlan);
        return this._ok({
            launchable: !reasons.length,
            reasons: reasons,
            configId: root.configId,
            suiteName: this._str(root.config.name),
            suiteVersion: this._str(root.config.version),
            rootScope: root.scope,
            planName: this._str(plan.name).substring(0, this.NAME_MAX),
            packages: packages,
            outside: outside,
            conflicts: conflicts,
            key: keyParts.join(',')
        });
    },

    // Conflitti come testo, da un array o da un oggetto.
    _conflicts: function(c) {
        var out = [], k;
        if (!c || typeof c !== 'object') { return out; }
        if (this._list(c)) {
            for (k = 0; k < c.length; k++) { out.push(this._label(c[k])); }
            return out;
        }
        for (k in c) { if (c.hasOwnProperty(k)) { out.push(k + ': ' + this._label(c[k])); } }
        return out;
    },
    _label: function(v) {
        if (v && typeof v === 'object') { return this._str(v.scope || v.name || v.Id || v.message || JSON.stringify(v)).substring(0, 200); }
        return this._str(v).substring(0, 200);
    },

    // Dipendenze che la piattaforma aggiornera' o installera' ma fuori dal piano
    // (§7.3 4.7a): si mostrano e si osservano. { scope, name, current, min, status }.
    _outside: function(raw, inPlan) {
        var found = {}, order = [], lists = [raw.dependencies, raw.siblings], l, k;
        for (l = 0; l < lists.length; l++) {
            var src = lists[l], items = [];
            if (this._list(src)) { items = src; }
            else if (src && typeof src === 'object') { for (k in src) { if (src.hasOwnProperty(k)) { items.push(src[k]); } } }
            for (var i = 0; i < items.length; i++) {
                var d = items[i] || {}, scope = this._str(d.scope), st = this._str(d.status_value || d.status).toLowerCase();
                if (!scope || inPlan.hasOwnProperty(scope) || !this.OUTSIDE_STATES.hasOwnProperty(st)) { continue; }
                var min = this._str(d.minVersion || d.version);
                if (!found.hasOwnProperty(scope)) { found[scope] = { scope: scope, min: min, status: st }; order.push(scope); }
                else if (this._cmpVer(min, found[scope].min) > 0) { found[scope].min = min; }
            }
        }
        var vs = order.length ? this.adapter.versionsByScope(order) : {};
        var out = [];
        for (var o = 0; o < order.length; o++) {
            var f = found[order[o]], v = vs.hasOwnProperty(f.scope) ? vs[f.scope] : null;
            out.push({ scope: f.scope, name: v ? v.name : f.scope, current: v ? v.version : '', min: f.min, status: f.status });
        }
        return out;
    },

    // ---- batch ------------------------------------------------------------------
    // confirmKey: la chiave (id@versione, nell'ordine) del piano che l'utente ha visto.
    // extra (opzionale): { preflight } dal façade, salvato sul batch.
    createSuiteBatch: function(configIdIn, scopeIn, raw, confirmKey, extra) {
        var root = this._root(configIdIn, scopeIn);
        if (root.err) { return root.err; }
        if (this._instanceId()) { raw = this.adapter.batchDependencies(this._requestBody(root)); }
        else if (!raw) { return this._err('bad_request', 'The suite plan is required.'); }
        var chk = this._check(root, raw);
        if (!chk.ok) { return chk; }
        var plan = chk.data;
        if (!plan.launchable) { return this._err('conflict', 'The suite plan cannot be installed: ' + plan.reasons.join(' '), { reason: 'blocked', plan: plan }); }
        if (('' + (confirmKey || '')) !== plan.key) {
            return this._err('conflict', 'The suite plan changed since it was shown. Review it again.', { reason: 'plan changed', plan: plan });
        }
        var apps = [];
        for (var i = 0; i < plan.packages.length; i++) {
            var p = plan.packages[i], snap = { '#pos': p.pos, '#note': p.note };
            if (i === 0) { snap['#plan'] = plan.planName; }
            // Le dipendenze fuori dal piano stanno sulla riga dell'app scelta.
            if (p.scope === plan.rootScope) {
                // RF1: il membro scelto, per riaprirne la review con Relaunch failed.
                snap['#root'] = '1';
                for (var o = 0; o < plan.outside.length; o++) { snap[plan.outside[o].scope] = plan.outside[o].current + '|' + plan.outside[o].min; }
            }
            apps.push({ sysId: p.id, name: p.name, target: p.target, depVersions: snap });
        }
        var name = (plan.suiteName + ' ' + plan.suiteVersion).trim();
        var res = this._log().createBatch(apps, '', null, { suite: { configId: plan.configId, name: name }, preflight: (extra && extra.preflight) ? extra.preflight : null, relaunchOf: (extra && extra.relaunchOf) ? extra.relaunchOf : '' });
        if (res.ok && res.data) { res.data.suite = { configId: plan.configId, name: name, packages: plan.packages.length, outside: plan.outside.length }; }
        return res;
    },

    type: 'NPUSuite'
});
