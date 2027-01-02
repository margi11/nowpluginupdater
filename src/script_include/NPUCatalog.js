/*
 * Now Plugin Updater 2.0 — NPUCatalog: instance info, updatable apps, in-flight apps, dependency impact
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUCatalog = Class.create();
NPUCatalog.prototype = Object.extendsObject(NPUBase, {

    // instanceInfo — { versionLabel, rawBuild, installsRunning, instanceName,
    // dataCenter, dbType, lastUpgraded, lastStoreSync }. versionLabel:
    // "Family · Patch N · Hot Fix M" da glide.buildname / glide.buildtag.
    // Metodo di dati (restituisce l'oggetto, puo' lanciare): lo usa getHomeData
    // (getInstanceInfo non e' esposto dal façade).
    instanceInfo: function() {
        var info = {};

        var identity  = this.adapter.identity();
        var buildtag  = identity.buildTag;
        var buildname = identity.buildName;
        info.rawBuild = buildtag;

        var family = '';
        if (buildname) {
            family = buildname;
        } else if (buildtag) {
            var famMatch = buildtag.match(/^glide-([a-z]+)-/i);
            if (famMatch) { family = famMatch[1].charAt(0).toUpperCase() + famMatch[1].slice(1); }
        }

        var patch = '', hotfix = '';
        if (buildtag) {
            var patchMatch = buildtag.match(/__patch(\d+)/i);
            if (patchMatch) { patch = patchMatch[1]; }
            var hfMatch = buildtag.match(/hotfix([0-9a-z]+)/i);
            if (hfMatch) { hotfix = hfMatch[1]; }
        }

        // Una sola lettura dell'ultimo upgrade della piattaforma,
        // usata sia per la versione di riserva sia per "Last upgraded".
        var lastUp = this.adapter.lastPlatformUpgrade();

        if (family) {
            var label = family;
            if (patch)  { label += ' · Patch ' + patch; }
            if (hotfix) { label += ' · Hot Fix ' + hotfix; }
            info.versionLabel = label;
        } else if (buildtag) {
            info.versionLabel = buildtag;
        } else {
            info.versionLabel = lastUp.toVersion || 'Unknown';
        }

        // NOTE: no platform-plugin count (COUNT aggregates over the v_plugin
        // view). The first v_plugin hit costs 10-40s on Home load (cold view),
        // and the value is not shown anywhere in the UI.

        // Installs actually running NOW (CICD worker state = running) — Home "In Progress" KPI.
        // Non contano i worker la cui operazione radice e' gia'
        // Failed/Cancelled (per esempio dopo il rilascio di un'operazione bloccata).
        info.installsRunning = this._reconciler().runningInstalls().length;

        // --- Header context (instance identity) ---
        info.instanceName = identity.instanceName;

        // Data center: parse the cluster node system_id (e.g. "app133037.ams101.service-now.com:inst001")
        // -> 2nd DNS label "ams101" -> "AMS101". Same host shown on stats.do.
        info.dataCenter = '';
        var nodeId = this.adapter.clusterNode();
        if (nodeId) {
            var host = nodeId.split(':')[0];
            var labels = host.split('.');
            if (labels.length >= 2 && labels[1]) { info.dataCenter = labels[1].toUpperCase(); }
        }

        // Database engine (glide.db.rdbms); PostgreSQL is branded RaptorDB.
        var rdbms = (identity.dbms || '').toLowerCase();
        if (rdbms === 'mysql') {
            info.dbType = 'MySQL';
        } else if (rdbms === 'postgres' || rdbms === 'postgresql') {
            info.dbType = 'PostgreSQL (RaptorDB)';
        } else if (rdbms) {
            info.dbType = rdbms.charAt(0).toUpperCase() + rdbms.slice(1);
        } else {
            info.dbType = '';
        }

        // Last platform upgrade date (finished, then started, then created).
        info.lastUpgraded = '';
        // getDisplayValue().split(' ')[0] si rompe con i formati di data che
        // contengono spazi: si parte dal valore interno (UTC) e si prende la data
        // locale dell'utente nel suo formato.
        if (lastUp.when) {
            var whenGdt = new GlideDateTime();
            whenGdt.setValue(lastUp.when);
            info.lastUpgraded = '' + whenGdt.getLocalDate().getDisplayValue();
        }

        // Last successful sync with the ServiceNow Store (App Manager parity).
        info.lastStoreSync = this.adapter.property('sn_appclient.apps_last_sync_time', '');

        return info;
    },

    // updatableApps — { apps:[...], appsUpToDate, inFlight:[...], impact, impactError? }.
    // Conteggio allineato all'Application Manager nativo. Metodo di dati.
    updatableApps: function() {
        var result = {};

        // sys_store_app letta UNA volta (conteggio, lista e indice dell'impatto
        // vengono dalla stessa lettura). Conteggio e lista sono presi
        // riga per riga, come farebbero due query separate (anche righe duplicate o senza
        // scope); l'indice per scope e' lo stesso di updateImpact.
        var store = this._loadStore();
        result.appsUpToDate = store.upToDate;
        // Remoto (R6): il KPI "up to date" non si ricava; al suo posto il conteggio
        // delle app installate di App Manager. La risposta locale non cambia.
        if (this.adapter.kind !== this.LOCAL_ADAPTER_KIND) {
            result.appsUpToDate = null;
            result.appsInstalled = this.adapter.installedCount();
        }

        // In-flight apps — used by the wizard to disable apps already being installed.
        // Ogni voce porta appId (sys_id di sys_store_app).
        result.inFlight = this.inFlightApps();

        result.apps = store.apps;

        // Demo data (DD1): hasDemoData se la versione target e' has_demo_data. Un errore
        // di lettura lascia tutte le caselle spente e lo dice (demoDataError).
        var ids = [];
        for (var a = 0; a < store.apps.length; a++) { store.apps[a].hasDemoData = false; ids.push(store.apps[a].sysId); }
        try {
            var demo = this.demoDataSet(ids);
            for (var d = 0; d < store.apps.length; d++) {
                store.apps[d].hasDemoData = demo.hasOwnProperty(store.apps[d].sysId + '@' + store.apps[d].latest);
            }
        } catch (eDemo) {
            result.demoDataError = 'The demo data of the updates could not be read.';
            gs.warn('[PluginUpdater] updatableApps: demo data not read: ' + eDemo);
        }

        // Fold the dependency impact (§6) into the same response: no
        // second round-trip, consistent with the getHomeData consolidation.
        try { result.impact = this.updateImpact(null, store); }
        catch (eImpact) { result.impact = null; result.impactError = '' + eImpact; }

        return result;
    },

    STORE_CAP: 20000,

    // { "sys_id@versione": true } delle versioni con demo data delle app indicate.
    // Puo' lanciare (lettura remota).
    demoDataSet: function(ids) {
        var out = {};
        if (!ids || !ids.length) { return out; }
        var byApp = this.adapter.demoDataVersions(ids);
        for (var k in byApp) {
            if (!byApp.hasOwnProperty(k)) { continue; }
            for (var v in byApp[k]) { if (byApp[k].hasOwnProperty(v)) { out[k + '@' + v] = true; } }
        }
        return out;
    },

    _isTrue: function(v) { v = '' + v; return v === 'true' || v === '1'; },
    // Un booleano NULL non e' ne' vero ne' falso, come nella query: su Brazil Patch
    // 3w51 415 righe attive hanno update_available NULL e la condizione
    // una query con update_available=false non le conta (misurato 2026-12-21).
    _isFalse: function(v) { v = '' + v; return v === 'false' || v === '0'; },

    // Lettura unica di sys_store_app, ordinata per nome:
    //   index    — scope -> { active, name, current, latest, hideOnUi, updateAvailable }
    //              (con piu' righe per scope vince quella attiva);
    //   apps     — app attive, con update, visibili (la lista del Wizard);
    //   upToDate — app attive, senza update, visibili (KPI della Home);
    //   truncated — la tabella supera STORE_CAP righe.
    _loadStore: function() {
        var out = { index: {}, apps: [], upToDate: 0, truncated: false };
        var rows = this.adapter.storeApps(this.STORE_CAP), n = rows.length;
        for (var i = 0; i < n; i++) {
            var sa = rows[i];
            var saActive = this._isTrue(sa.active);
            var hide = this._isTrue(sa.hideOnUi);
            var upd = this._isTrue(sa.updateAvailable);
            // Condizioni equivalenti a due query separate: lista = active=true,
            // update_available=true, hide_on_ui=false; KPI = active=true,
            // update_available=false, hide_on_ui=false (NULL escluso in entrambe).
            if (saActive && this._isFalse(sa.hideOnUi)) {
                if (upd) {
                    out.apps.push({
                        sysId:    sa.sysId,
                        name:     sa.name || '',
                        scope:    sa.scope || '',
                        current:  sa.version || '',
                        latest:   sa.latestVersion || ''
                    });
                } else if (this._isFalse(sa.updateAvailable)) { out.upToDate++; }
            }
            var scope = ('' + (sa.scope || '')).trim();
            if (!scope) { continue; }
            if (out.index.hasOwnProperty(scope) && out.index[scope].active && !saActive) { continue; }
            out.index[scope] = {
                active:          saActive,
                name:            sa.name || scope,
                current:         sa.version || '',
                latest:          sa.latestVersion || '',
                hideOnUi:        hide,
                updateAvailable: upd
            };
        }
        if (n >= this.STORE_CAP) {
            out.truncated = true;
            gs.warn('[PluginUpdater] sys_store_app: ' + this.STORE_CAP + ' rows read, the cap: the catalog and the impact may be incomplete');
        }
        return out;
    },

    // _inFlightApps — ogni voce e' risolta all'app (appId = sys_id di sys_store_app):
    // il client la confronta con i sys_id di sys_store_app, e quelli dei
    // sys_progress_worker non coinciderebbero mai, quindi le app in installazione
    // resterebbero selezionabili.
    //   1) righe di log attive (queued/installing) di QUALSIASI batch: coprono
    //      anche i primi minuti dopo il lancio, quando il worker non esiste ancora
    //      (misurato su Brazil: inFlight vuoto subito dopo il lancio). Le righe senza
    //      progress id sono incluse di proposito: createBatch rifiuta comunque
    //      un'app con una riga attiva, quindi mostrarla selezionabile sarebbe falso;
    //   2) worker CICD pending/running e operazioni di install radice
    //      (sys_execution_tracker, type sys.applifecycle.operation) pending/running:
    //      coprono le installazioni avviate fuori da questa app, risolte con
    //      detail_message "app=<sys_id>" (stesso parsing di _parseOpDetail).
    // Restituisce [{ appId, state, source }], senza duplicati per appId.
    inFlightApps: function() {
        var out = [], seen = {};
        function add(appId, state, source) {
            if (!appId || seen.hasOwnProperty(appId)) { return; }
            seen[appId] = true;
            out.push({ appId: appId, state: state, source: source });
        }

        var lg = new GlideRecord(this.LOG_TABLE);
        lg.addQuery('u_status', 'IN', this.ACTIVE_STATUSES);
        lg.addNotNullQuery('u_store_app_id');
        // Il log e' della console: solo le righe dell'istanza che si sta guardando
        // (vuoto = locale), altrimenti si mescolano due istanze.
        this._whereInstance(lg, this._instanceId());
        lg.setLimit(2000);
        lg.query();
        while (lg.next()) {
            var st = '' + lg.getValue('u_status');
            add(this._sysId(lg.getValue('u_store_app_id')), (st === 'queued') ? 'queued' : 'installing', 'log');
        }

        // Solo i worker la cui operazione radice non e' Failed o Cancelled: un worker
        // rimasto 'running' dopo il rilascio della sua operazione terrebbe l'app
        // "in flight" per sempre e il Wizard non la lascerebbe selezionare. Il ramo
        // "sys_id IN worker" della query sotto non ha filtro di stato
        // (^NQ = A OR (B AND C AND D)).
        var rootIds = this._reconciler().liveAnyWorkers('pending,running');

        var ts = this._trackerStates();
        // Il ramo delle radici pending/running e' limitato agli ultimi
        // TRACKER_WINDOW_DAYS giorni. Il ramo dei worker
        // e' per sys_id e non ne ha bisogno.
        var ops = this.adapter.inFlightTrackers(rootIds, this.QH_SUBJECT, ts.v.pending + ',' + ts.v.running, this.TRACKER_WINDOW_DAYS, 400);
        var nowMs = new GlideDateTime().getNumericValue(), staleMs = this.PENDING_STALE_HOURS * 3600000;
        for (var i = 0; i < ops.length; i++) {
            var d = this._parseOpDetail(ops[i].detail);
            var s = '' + ops[i].state;
            // Un'operazione Pending ferma da piu' di PENDING_STALE_HOURS
            // non e' in corso: terrebbe l'app non selezionabile nel Wizard e,
            // poiche' createBatch salta le app in corso sulla piattaforma,
            // rifiutata per sempre. Vale per entrambi i rami
            // della query (worker e tracker radice).
            var upd = '' + (ops[i].updated || '');
            if (s === ts.v.pending && upd && (nowMs - new GlideDateTime(upd).getNumericValue()) > staleMs) { continue; }
            add(d.appId, (s === ts.v.running) ? 'installing' : 'queued', 'platform');
        }
        return out;
    },

    // -----------------------------------------------------------------------
    // getUpdateImpact (§6) — apps updated *in addition to* what the admin
    // selects, the same visibility the native App Manager gives in its "Review
    // Installation Details" dialog. Two independent, both-certain mechanisms:
    //
    //   suite branch      — sys_suite_config (compatible=true, highest version)
    //                       + sys_suite_config_app_version_m2m. Explicit
    //                       per-app target version.
    //   dependency branch — mirrors the platform's own DependencyProcessor
    //                       (the logic behind Application Manager's Update
    //                       button): for the app's TARGET version, read
    //                       sys_app_version (source_app_id/scope + version =
    //                       the target) and its `dependencies` glide_list.
    //                       For each dependency, if installed < required,
    //                       include it AND recurse into ITS target version's
    //                       own dependencies; if installed >= required, stop
    //                       — do not recurse into an already-satisfied node.
    //
    // There is deliberately no third, heuristic branch that walks
    // sys_store_app.dependencies (the INSTALLED version's floor, not the
    // target's) breadth-first with no version check. Measured on this
    // instance: for "Content Understanding" that produces 19 unrelated
    // Platform Analytics sub-components (real update_available=1 rows, but
    // reached only because a hub dependency — Generative AI Controller —
    // declares 40+ sub-dependencies, none of which "Content Understanding"
    // has anything to do with). The two branches here both carry an
    // explicit version constraint against the TARGET, so both are shown with
    // the same certainty — there is no "may" here, matching the native
    // dialog, which badges every row identically.
    //
    // Verified live: "Content Understanding" 7.0.4→7.0.5 has zero dependency-
    // branch impact (its 3 direct deps are already at the versions its own
    // target requires) — the suite branch alone accounts for its 8 sibling
    // apps. "Setup Hub" 2.0.4→2.0.8 has zero suite impact but a 3-app
    // dependency-branch chain (Setup Hub Content → Common → Config),
    // terminating correctly at Admin Center (already satisfied) instead of
    // continuing into unrelated apps.
    //
    // Params: sysparm_scopes — optional CSV of selected scopes. Present ->
    // both branches are restricted to roots within that selection (confirm
    // dialog, deduplicated union). Omitted -> both branches run over every
    // updatable app (Step 1 / Step 2 initial render, folded into
    // getUpdatableApps, §6.7 — no query inside the recursion).
    // -----------------------------------------------------------------------
    // _suiteImpact — ramo suite di getUpdateImpact, calcolato a parte per poterlo
    // avere prima di decidere se leggere sys_app_version.
    // sys_suite_config (compatible=true, versione piu' alta) + il suo m2m danno
    // il target esplicito per ogni app membro.
    _suiteImpact: function(index, selectedScopes) {
        var result = null, memberScopes = {};
        // sys_suite_config.version e' una STRINGA (verificato su
        // Brazil Patch 2): orderByDesc('version') ordinerebbe come testo e 30.10
        // finirebbe sotto 30.9, e setLimit(1) su tutte le suite considererebbe
        // una sola famiglia. Si legge quindi ogni config compatibile, si sceglie in
        // memoria la versione piu' alta con _cmpVer PER NOME di suite, e si
        // uniscono i membri di tutte le famiglie.
        var bestByName = {}, names = [];
        var configs = this.adapter.suiteConfigs(1000);
        for (var c0 = 0; c0 < configs.length; c0++) {
            var sName = ('' + (configs[c0].name || 'Suite')).trim();
            var sVer  = ('' + (configs[c0].version || '')).trim();
            if (!bestByName.hasOwnProperty(sName)) { names.push(sName); }
            else if (this._cmpVer(sVer, bestByName[sName].version) <= 0) { continue; }
            bestByName[sName] = { id: configs[c0].sysId, name: sName, version: sVer };
        }
        // I membri di tutte le config scelte in UNA query (a blocchi di
        // IN_CHUNK config), raggruppati in memoria per config. Il tetto e' 5000 righe per config, sommato sul blocco.
        var cfgIds = [], members = {}, truncated = false;
        for (var ci = 0; ci < names.length; ci++) { cfgIds.push(bestByName[names[ci]].id); members[bestByName[names[ci]].id] = []; }
        for (var cc = 0; cc < cfgIds.length; cc += this.IN_CHUNK) {
            var chunk = cfgIds.slice(cc, cc + this.IN_CHUNK), lim = 5000 * chunk.length;
            var rows = this.adapter.suiteMembers(chunk, lim);
            for (var m0 = 0; m0 < rows.length; m0++) {
                var owner = '' + (rows[m0].config || '');
                if (!members.hasOwnProperty(owner)) { continue; }
                members[owner].push({ scope: ('' + (rows[m0].scope || '')).trim(), target: ('' + (rows[m0].version || '')).trim() });
            }
            if (rows.length >= lim) { truncated = true; }
        }
        var suiteApps = [], byScope = {}, usedNames = [], usedVersion = '';
        for (var sn = 0; sn < names.length; sn++) {
            var cfg = bestByName[names[sn]], cfgHasApps = false, list = members[cfg.id];
            for (var mi = 0; mi < list.length; mi++) {
                var mScope  = list[mi].scope;
                var mTarget = list[mi].target;
                if (!mScope) { continue; }
                if (selectedScopes && !selectedScopes.hasOwnProperty(mScope)) { continue; }
                // Una riga sys_store_app inattiva (app disinstallata) non
                // e' un'app installata: non deve comparire come impatto "X -> Y".
                if (!index.hasOwnProperty(mScope) || !index[mScope].active) { continue; }
                var local = index[mScope];                              // non installata (§6.2)
                if (this._cmpVer(mTarget, local.current) <= 0) { continue; } // gia' a versione
                memberScopes[mScope] = true;
                cfgHasApps = true;
                if (byScope.hasOwnProperty(mScope)) {
                    // Scope in due famiglie: resta il target piu' alto.
                    if (this._cmpVer(mTarget, byScope[mScope].target) > 0) { byScope[mScope].target = mTarget; }
                    continue;
                }
                byScope[mScope] = {
                    scope: mScope, name: local.name,
                    current: local.current, target: mTarget, hidden: local.hideOnUi
                };
                suiteApps.push(byScope[mScope]);
            }
            if (cfgHasApps) { usedNames.push(cfg.name); usedVersion = cfg.version; }
        }
        if (suiteApps.length) {
            // Forma invariata ({ name, version, apps }): con una sola famiglia (il caso
            // di oggi) name e version sono quelli della config scelta.
            result = { name: usedNames.join(', '), version: (usedNames.length === 1) ? usedVersion : '', apps: suiteApps };
        }
        // §6.9 — nessuna suite compatible=true, o nessun membro con impatto:
        // non e' un errore, semplicemente non c'e' nulla da mostrare.
        return { result: result, memberScopes: memberScopes, truncated: truncated };
    },

    // updateImpact — metodo di dati (puo' lanciare). scopesCsv = null|'' -> tutti
    // gli updatable; altrimenti solo i root nella selezione.
    // store (facoltativo): il risultato di _loadStore gia' letto dal chiamante.
    // La risposta porta truncated: true se un tetto di lettura e' stato
    // raggiunto (sys_store_app, sys_app_version, membri delle suite).
    updateImpact: function(scopesCsv, store) {
        var scopesParam = ('' + (scopesCsv || '')).trim();
        var selectedScopes = null;
        if (scopesParam) {
            selectedScopes = {};
            var parts = scopesParam.split(',');
            for (var p = 0; p < parts.length; p++) {
                var sc = parts[p].trim();
                if (sc) { selectedScopes[sc] = true; }
            }
        }

        // ---- sys_store_app ONCE into a scope-keyed index (§6.7, _loadStore) ----
        if (!store) { store = this._loadStore(); }
        var index = store.index; // scope -> { active, name, current, latest, hideOnUi, updateAvailable }
        var truncated = !!store.truncated;

        // ---- Root da espandere: calcolati PRIMA di leggere sys_app_version ----
        // Se non c'e' nessun root, non c'e' nulla da risolvere: si esce subito,
        // senza caricare sys_app_version (ogni versione di ogni app, tipicamente
        // 10-50k righe). getUpdatableApps invoca updateImpact sempre — anche con
        // "updates available = 0", lo stato normale, dove tutto quel lavoro
        // darebbe un risultato vuoto.
        var roots = [];
        if (selectedScopes) {
            for (var rs0 in selectedScopes) { if (selectedScopes.hasOwnProperty(rs0) && index.hasOwnProperty(rs0)) { roots.push(rs0); } }
        } else {
            for (var allScope in index) {
                // Stesso insieme di _updatableApps: attive, con update, visibili.
                if (index.hasOwnProperty(allScope) && index[allScope].active && index[allScope].updateAvailable && !index[allScope].hideOnUi) { roots.push(allScope); }
            }
        }

        var suiteEarly = this._suiteImpact(index, selectedScopes);
        if (suiteEarly.truncated) { truncated = true; }
        if (!roots.length) {
            // Nessun root: solo l'eventuale impatto di suite, niente ricorsione.
            return { suite: suiteEarly.result, dependenciesByRoot: null, dependencies: null, truncated: truncated };
        }

        // ---- Load sys_app_version into a "scope@version" -> deps index ----
        // Mirrors what the native DependencyProcessor reads per target version.
        // La lettura e' ristretta agli scope in gioco (i root piu'
        // le loro dipendenze, risolte per livelli) invece di scansionare tutta la
        // tabella.
        // La BFS sotto guarda solo coppie esatte: root@latest e
        // dep@minVersion, e accoda una dipendenza solo se non e' com.*, e' installata
        // e attiva e la versione richiesta supera quella installata. Si leggono quindi
        // per livelli solo quelle coppie (scope IN S, version IN V, tenute in memoria
        // solo le coppie chieste): un sovrainsieme di cio' che la BFS visita, quindi
        // il risultato non cambia rispetto a leggere tutte le versioni. Il tetto e'
        // segnalato con truncated.
        var versionIndex = {}; // "scope@version" -> [{scope, minVersion}]
        var asked = {};        // "scope@version" gia' richiesta
        var self = this;
        function parseDeps(depsRaw) {
            var deps = [];
            if (!depsRaw) { return deps; }
            var depEntries = depsRaw.split(',');
            for (var d = 0; d < depEntries.length; d++) {
                var entry = depEntries[d];
                var colon = entry.indexOf(':');
                if (colon < 0) { continue; }
                var depS = entry.substring(0, colon).trim(), depV = entry.substring(colon + 1).trim();
                if (!depS) { continue; }
                deps.push({ scope: depS, minVersion: depV });
            }
            return deps;
        }
        function wanted(depScope, minVersion) {
            if (!depScope || /^com\./.test(depScope)) { return false; }
            if (!index.hasOwnProperty(depScope) || !index[depScope].active) { return false; }
            return self._cmpVer(minVersion, index[depScope].current) > 0;
        }
        function loadPairs(pairs) {
            var next = [];
            for (var c = 0; c < pairs.length; c += self.IN_CHUNK) {
                var slice = pairs.slice(c, c + self.IN_CHUNK), sSet = {}, vSet = {}, sList = [], vList = [], want = {};
                for (var i = 0; i < slice.length; i++) {
                    want[slice[i].scope + '@' + slice[i].version] = true;
                    if (!sSet.hasOwnProperty(slice[i].scope)) { sSet[slice[i].scope] = true; sList.push(slice[i].scope); }
                    if (!vSet.hasOwnProperty(slice[i].version)) { vSet[slice[i].version] = true; vList.push(slice[i].version); }
                }
                var found = self.adapter.appVersions(sList, vList, self.STORE_CAP);
                var n = found.length;
                for (var f = 0; f < n; f++) {
                    // '' + : valori Glide come stringhe JS; trim di scope,
                    // versione e di ogni voce "scope:minVersion" della glide_list.
                    var avScope = ('' + (found[f].scope || '')).trim();
                    var avVersion = ('' + (found[f].version || '')).trim();
                    var key = avScope + '@' + avVersion;
                    if (!avScope || !avVersion || !want.hasOwnProperty(key)) { continue; }
                    var deps = parseDeps('' + (found[f].dependencies || ''));
                    versionIndex[key] = deps;
                    for (var dq = 0; dq < deps.length; dq++) {
                        var pk = deps[dq].scope + '@' + deps[dq].minVersion;
                        if (asked.hasOwnProperty(pk) || !wanted(deps[dq].scope, deps[dq].minVersion)) { continue; }
                        asked[pk] = true;
                        next.push({ scope: deps[dq].scope, version: deps[dq].minVersion });
                    }
                }
                if (n >= self.STORE_CAP) { truncated = true; }
            }
            return next;
        }
        var frontier = [];
        for (var r0 = 0; r0 < roots.length; r0++) {
            var rv = ('' + (index[roots[r0]].latest || '')).trim(), rk = roots[r0] + '@' + rv;
            if (rv && !asked.hasOwnProperty(rk)) { asked[rk] = true; frontier.push({ scope: roots[r0], version: rv }); }
        }
        // Carico per livelli finche' emergono nuove coppie (profondita' misurata 2-3).
        var depth = 0;
        while (frontier.length && depth < 12) { frontier = loadPairs(frontier); depth++; }
        if (frontier.length) { truncated = true; }

        // ---- Dependency branch (DependencyProcessor-style, target-version recursion) ----
        // `roots`, `suiteEarly` e `versionIndex` sono gia' pronti (vedi sopra).
        var suiteResult      = suiteEarly.result;
        var suiteMemberScopes = suiteEarly.memberScopes;

        var depByRoot = {};  // rootScope -> [impact node, ...] — per-row expansion (§14)
        var unionNodes = {}; // scope -> impact node, deduped across ALL roots (§6.4, confirm dialog)
        for (var r = 0; r < roots.length; r++) {
            var rootScope = roots[r];
            var rootEntry = index[rootScope];
            if (!rootEntry) { continue; }
            // Si tiene la versione richiesta PIU' ALTA per scope: marcare lo scope
            // "visitato" PRIMA del controllo di versione farebbe perdere una dipendenza
            // raggiunta prima da un arco gia' soddisfatto (X:1.0) quando un arco
            // successivo chiede una versione piu' alta (Y:2.0 -> X:2.0). Uno scope viene
            // rimesso in coda quando compare un minVersion maggiore, e il guard
            // anti-ciclo e' sulla coppia (scope, versione), non sul solo scope.
            var required = {};   // scope -> versione richiesta piu' alta finora
            var seenPair = {};   // "scope@versione" gia' accodato (guard anti-ciclo)
            seenPair[rootScope + '@' + rootEntry.latest] = true;
            // BFS from the root's OWN target version (its latest_version, i.e.
            // what this batch installs) down through each dependency's target.
            // No query here — `latest` already sits in the §6.7 in-memory index.
            var queue = [{ scope: rootScope, version: rootEntry.latest }];
            var rootNodes = {}, rootOrder = [];

            while (queue.length) {
                var node = queue.shift();
                if (!node.version) { continue; }
                var vKey = node.scope + '@' + node.version;
                if (!versionIndex.hasOwnProperty(vKey)) { continue; } // no sys_app_version row for that exact target — nothing to resolve further
                var deps = versionIndex[vKey];

                for (var di = 0; di < deps.length; di++) {
                    var dep = deps[di];
                    var depScope = dep.scope;
                    if (!depScope || depScope === rootScope) { continue; }
                    if (/^com\./.test(depScope)) { continue; } // platform plugin, not a Store app — not tracked here

                    // dependency scope not installed (or only an inactive row) — not impact
                    if (!index.hasOwnProperty(depScope) || !index[depScope].active) { continue; }
                    var depEntry = index[depScope];

                    var cmpDep = this._cmpVer(dep.minVersion, depEntry.current);
                    if (cmpDep <= 0) { continue; } // already satisfies the target's requirement — stop, no recursion (mirrors the native processor)

                    // Gia' richiesto a una versione uguale o superiore: niente di nuovo.
                    if (required.hasOwnProperty(depScope) && this._cmpVer(dep.minVersion, required[depScope]) <= 0) { continue; }
                    required[depScope] = dep.minVersion;

                    if (!suiteMemberScopes[depScope]) {
                        var impactNode = {
                            scope:   depScope,
                            name:    depEntry.name,
                            current: depEntry.current,
                            target:  dep.minVersion,
                            hidden:  depEntry.hideOnUi
                        };
                        if (!rootNodes.hasOwnProperty(depScope)) { rootOrder.push(depScope); }
                        rootNodes[depScope] = impactNode;   // il target piu' alto vince
                        if (!unionNodes.hasOwnProperty(depScope) ||
                            this._cmpVer(impactNode.target, unionNodes[depScope].target) > 0) {
                            unionNodes[depScope] = impactNode;
                        }
                    }
                    var pKey = depScope + '@' + dep.minVersion;
                    if (!seenPair.hasOwnProperty(pKey)) {
                        seenPair[pKey] = true;
                        queue.push({ scope: depScope, version: dep.minVersion }); // recurse into ITS target's own deps
                    }
                }
            }

            var rootDeps = [];
            for (var ro = 0; ro < rootOrder.length; ro++) { rootDeps.push(rootNodes[rootOrder[ro]]); }
            if (rootDeps.length) { depByRoot[rootScope] = rootDeps; }
        }

        // Exclude roots from the UNION only when the caller passed an explicit
        // selection (confirm dialog: "N MORE apps beyond what was picked"). The
        // per-row breakdown (depByRoot) is never filtered by root membership —
        // e.g. Setup Hub Content is both a root (it's independently updatable)
        // and Setup Hub's own dependency-branch impact; the per-row view answers
        // "what does THIS app pull in", so it must show that regardless.
        var unionList = [];
        if (selectedScopes) {
            var rootSet = {};
            for (var rr = 0; rr < roots.length; rr++) { rootSet[roots[rr]] = true; }
            for (var us in unionNodes) { if (unionNodes.hasOwnProperty(us) && !rootSet.hasOwnProperty(us)) { unionList.push(unionNodes[us]); } }
        } else {
            for (var us2 in unionNodes) { if (unionNodes.hasOwnProperty(us2)) { unionList.push(unionNodes[us2]); } }
        }

        return {
            suite: suiteResult,
            dependenciesByRoot: Object.keys(depByRoot).length ? depByRoot : null,
            dependencies: unionList.length ? unionList : null,
            truncated: truncated
        };
    },

    type: 'NPUCatalog'

});
