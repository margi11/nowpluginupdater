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
    // Metodo di dati (restituisce l'oggetto, puo' lanciare): lo usano getHomeData
    // e getInstanceInfo del façade.
    instanceInfo: function() {
        var info = {};

        var buildtag  = gs.getProperty('glide.buildtag', '');
        var buildname = gs.getProperty('glide.buildname', '');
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

        // v1.7.2 (S3) — una sola lettura dell'ultimo upgrade della piattaforma,
        // usata sia per la versione di riserva sia per "Last upgraded".
        var lastUp = this._lastPlatformUpgrade();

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

        // NOTE: the platform-plugin count (two COUNT aggregates over the v_plugin
        // view) was removed in v1.3.2. The first v_plugin hit cost 10-40s on Home
        // load (cold view), and the value is no longer shown anywhere in the UI.

        // Installs actually running NOW (CICD worker state = running) — Home "In Progress" KPI.
        // v1.7.2 (S6) — non contano i worker la cui operazione radice e' gia'
        // Failed/Cancelled (per esempio dopo il rilascio di un'operazione bloccata).
        info.installsRunning = this._reconciler().liveInstallWorkers('running').length;

        // --- Header context (instance identity) ---
        info.instanceName = gs.getProperty('instance_name', '');

        // Data center: parse the cluster node system_id (e.g. "app133037.ams101.service-now.com:inst001")
        // -> 2nd DNS label "ams101" -> "AMS101". Same host shown on stats.do.
        info.dataCenter = '';
        var cs = new GlideRecord('sys_cluster_state');
        cs.orderBy('system_id');
        cs.setLimit(1);
        cs.query();
        if (cs.next()) {
            var host = (cs.getValue('system_id') || '').split(':')[0];
            var labels = host.split('.');
            if (labels.length >= 2 && labels[1]) { info.dataCenter = labels[1].toUpperCase(); }
        }

        // Database engine (glide.db.rdbms); PostgreSQL is branded RaptorDB.
        var rdbms = (gs.getProperty('glide.db.rdbms', '') || '').toLowerCase();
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
        // v1.7.1 (O6) — getDisplayValue().split(' ')[0] si rompeva con i formati
        // di data che contengono spazi. Si parte dal valore interno (UTC) e si
        // prende la data locale dell'utente nel suo formato.
        if (lastUp.when) {
            var whenGdt = new GlideDateTime();
            whenGdt.setValue(lastUp.when);
            info.lastUpgraded = '' + whenGdt.getLocalDate().getDisplayValue();
        }

        // Last successful sync with the ServiceNow Store (App Manager parity).
        info.lastStoreSync = this._platformProp('sn_appclient.apps_last_sync_time', '');

        return info;
    },

    // v1.7.2 (S3) — ultimo upgrade della PIATTAFORMA. Fino alla 1.7.1:
    //  - si leggevano i campi 'completed'/'started', che su sys_upgrade_history
    //    non esistono (si chiamano upgrade_finished/upgrade_started), quindi si
    //    ricadeva sempre su sys_created_on;
    //  - sys_upgrade_history registra anche le installazioni delle app
    //    (from_version 'n/a', to_version = scope), e la riga piu' recente era
    //    quasi sempre un'app. Solo gli upgrade della piattaforma hanno
    //    to_version che inizia per 'glide-' (verificato su empgmarongiu1,
    //    Brazil Patch 2, 2026-11-22).
    _lastPlatformUpgrade: function() {
        var res = { toVersion: '', when: '' };
        var uh = new GlideRecord('sys_upgrade_history');
        uh.addQuery('to_version', 'STARTSWITH', 'glide-');
        uh.orderByDesc('sys_created_on');
        uh.setLimit(1);
        uh.query();
        if (uh.next()) {
            res.toVersion = '' + (uh.getValue('to_version') || '');
            res.when = '' + (uh.getValue('upgrade_finished') || uh.getValue('upgrade_started') ||
                             uh.getValue('sys_created_on') || '');
        }
        return res;
    },

    // updatableApps — { apps:[...], appsUpToDate, inFlight:[...], impact, impactError? }.
    // Conteggio allineato all'Application Manager nativo. Metodo di dati.
    updatableApps: function() {
        var result = {};

        var utd = new GlideAggregate('sys_store_app');
        utd.addQuery('active', true);
        utd.addQuery('update_available', false);
        utd.addQuery('hide_on_ui', false);
        utd.addAggregate('COUNT');
        utd.query();
        result.appsUpToDate = utd.next() ? (parseInt(utd.getAggregate('COUNT'), 10) || 0) : 0;

        // In-flight apps — used by the wizard to disable apps already being installed.
        // v1.7.1 (F03): ogni voce porta appId (sys_id di sys_store_app).
        result.inFlight = this.inFlightApps();

        var gr = new GlideRecord('sys_store_app');
        gr.addQuery('update_available', true);
        gr.addQuery('active', true);
        gr.addQuery('hide_on_ui', false);
        gr.orderBy('name');
        gr.query();

        var apps = [];
        while (gr.next()) {
            apps.push({
                sysId:    gr.getUniqueValue(),
                name:     gr.getValue('name') || '',
                scope:    gr.getValue('scope') || '',
                current:  gr.getValue('version') || '',
                latest:   gr.getValue('latest_version') || ''
            });
        }

        result.apps = apps;

        // v1.5 — fold the dependency impact (§6) into the same response: no
        // second round-trip, consistent with the getHomeData consolidation.
        try { result.impact = this.updateImpact(null); }
        catch (eImpact) { result.impact = null; result.impactError = '' + eImpact; }

        return result;
    },

    // _inFlightApps — v1.7.1 (F03). Fino alla v1.7.0 inFlight conteneva i sys_id
    // dei sys_progress_worker, che il client confrontava con i sys_id di
    // sys_store_app: non coincidevano mai, quindi le app in installazione restavano
    // selezionabili. Ora ogni voce e' risolta all'app:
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

        var lg = new GlideRecord('u_plugin_updater_install_log');
        lg.addQuery('u_status', 'IN', this.ACTIVE_STATUSES);
        lg.addNotNullQuery('u_store_app_id');
        lg.setLimit(2000);
        lg.query();
        while (lg.next()) {
            var st = '' + lg.getValue('u_status');
            add(this._sysId(lg.getValue('u_store_app_id')), (st === 'queued') ? 'queued' : 'installing', 'log');
        }

        // v1.7.2 (S6) — solo i worker la cui operazione radice non e' Failed o
        // Cancelled. Fino alla 1.7.1 il ramo "sys_id IN worker" della query sotto
        // non aveva filtro di stato (^NQ = A OR (B AND C AND D)): un worker rimasto
        // 'running' dopo il rilascio della sua operazione teneva l'app "in flight"
        // per sempre e il Wizard non la lasciava selezionare.
        var rootIds = this._reconciler().liveInstallWorkers('pending,running');

        var tr = new GlideRecord('sys_execution_tracker');
        if (tr.isValid() && tr.isValidField('detail_message') && tr.isValidField('type')) {
            var ts = this._trackerStates();
            var q = 'sys_idIN' + (rootIds.length ? rootIds.join(',') : '-') +
                    '^NQparentISEMPTY^type=' + this.QH_SUBJECT + '^stateIN' + ts.v.pending + ',' + ts.v.running;
            tr.addEncodedQuery(q);
            tr.setLimit(400);
            tr.query();
            var nowMs = new GlideDateTime().getNumericValue(), staleMs = this.PENDING_STALE_HOURS * 3600000;
            while (tr.next()) {
                var d = this._parseOpDetail(tr.getValue('detail_message'));
                var s = '' + tr.getValue('state');
                // 2.0 (S8) — un'operazione Pending ferma da piu' di PENDING_STALE_HOURS
                // non e' in corso: teneva l'app non selezionabile nel Wizard e, con
                // S14, rifiutata da createBatch per sempre. Vale per entrambi i rami
                // della query (worker e tracker radice).
                var upd = '' + (tr.getValue('sys_updated_on') || '');
                if (s === ts.v.pending && upd && (nowMs - new GlideDateTime(upd).getNumericValue()) > staleMs) { continue; }
                add(d.appId, (s === ts.v.running) ? 'installing' : 'queued', 'platform');
            }
        }
        return out;
    },

    // -----------------------------------------------------------------------
    // getUpdateImpact (v1.5, §6) — apps updated *in addition to* what the admin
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
    // v1.5.1 removed a third, heuristic branch that walked
    // sys_store_app.dependencies (the INSTALLED version's floor, not the
    // target's) breadth-first with no version check. Measured on this
    // instance: for "Content Understanding" that produced 19 unrelated
    // Platform Analytics sub-components (real update_available=1 rows, but
    // reached only because a hub dependency — Generative AI Controller —
    // declares 40+ sub-dependencies, none of which "Content Understanding"
    // has anything to do with). The two branches kept here both carry an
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
    // _suiteImpact — ramo suite di getUpdateImpact, estratto in v1.6.3 (O1) per
    // poter essere calcolato prima di decidere se leggere sys_app_version.
    // sys_suite_config (compatible=true, versione piu' alta) + il suo m2m danno
    // il target esplicito per ogni app membro.
    _suiteImpact: function(index, selectedScopes) {
        var result = null, memberScopes = {};
        // v1.7.1 (F31) — sys_suite_config.version e' una STRINGA (verificato su
        // Brazil Patch 2): orderByDesc('version') ordina come testo e 30.10
        // finirebbe sotto 30.9. Inoltre setLimit(1) su tutte le suite considerava
        // una sola famiglia. Ora si legge ogni config compatibile, si sceglie in
        // memoria la versione piu' alta con _cmpVer PER NOME di suite, e si
        // uniscono i membri di tutte le famiglie.
        var bestByName = {}, names = [];
        var sc = new GlideRecord('sys_suite_config');
        sc.addQuery('compatible', true);
        sc.setLimit(1000);
        sc.query();
        while (sc.next()) {
            var sName = ('' + (sc.getValue('name') || 'Suite')).trim();
            var sVer  = ('' + (sc.getValue('version') || '')).trim();
            if (!bestByName.hasOwnProperty(sName)) { names.push(sName); }
            else if (this._cmpVer(sVer, bestByName[sName].version) <= 0) { continue; }
            bestByName[sName] = { id: '' + sc.getUniqueValue(), name: sName, version: sVer };
        }
        var suiteApps = [], byScope = {}, usedNames = [], usedVersion = '';
        for (var sn = 0; sn < names.length; sn++) {
            var cfg = bestByName[names[sn]], cfgHasApps = false;
            var m2m = new GlideRecord('sys_suite_config_app_version_m2m');
            m2m.addQuery('suite_config', cfg.id);
            m2m.setLimit(5000);
            m2m.query();
            while (m2m.next()) {
                var mScope  = ('' + (m2m.getValue('app_scope') || '')).trim();
                var mTarget = ('' + (m2m.getValue('app_version') || '')).trim();
                if (!mScope) { continue; }
                if (selectedScopes && !selectedScopes.hasOwnProperty(mScope)) { continue; }
                // 2.0 (S10) — una riga sys_store_app inattiva (app disinstallata) non
                // e' un'app installata: fino alla 1.7.2 compariva come impatto "X -> Y".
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
        return { result: result, memberScopes: memberScopes };
    },

    // updateImpact — metodo di dati (puo' lanciare). scopesCsv = null|'' -> tutti
    // gli updatable; altrimenti solo i root nella selezione.
    updateImpact: function(scopesCsv) {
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

        // ---- Load sys_store_app ONCE into a scope-keyed index (§6.7) ----
        var index = {}; // scope -> { name, current, latest, hideOnUi, updateAvailable }
        var sa = new GlideRecord('sys_store_app');
        sa.setLimit(20000);
        sa.query();
        while (sa.next()) {
            var scope = ('' + (sa.getValue('scope') || '')).trim();
            if (!scope) { continue; }
            // v1.7.1 (F30) — con piu' righe per lo stesso scope vince quella attiva:
            // fino alla v1.7.0 vinceva l'ultima letta, anche se inattiva. Le righe
            // inattive restano nell'indice solo se lo scope non ne ha una attiva.
            var saActive = ('' + sa.getValue('active')) === 'true' || ('' + sa.getValue('active')) === '1';
            if (index.hasOwnProperty(scope) && index[scope].active && !saActive) { continue; }
            index[scope] = {
                active:          saActive,
                name:            sa.getValue('name') || scope,
                current:         sa.getValue('version') || '',
                latest:          sa.getValue('latest_version') || '',
                hideOnUi:        sa.getValue('hide_on_ui') === 'true' || sa.getValue('hide_on_ui') === '1',
                updateAvailable: sa.getValue('update_available') === 'true' || sa.getValue('update_available') === '1'
            };
        }

        // ---- Root da espandere: calcolati PRIMA di leggere sys_app_version ----
        // v1.6.3 (O1) — se non c'e' nessun root, non c'e' nulla da risolvere:
        // si esce subito. Fino alla v1.6.2 sys_app_version (ogni versione di ogni
        // app, tipicamente 10-50k righe) veniva caricata INTERAMENTE a ogni
        // chiamata, e getUpdatableApps la invoca sempre — anche con
        // "updates available = 0", lo stato normale, dove tutto quel lavoro
        // produceva un risultato vuoto.
        var roots = [];
        if (selectedScopes) {
            for (var rs0 in selectedScopes) { if (selectedScopes.hasOwnProperty(rs0) && index.hasOwnProperty(rs0)) { roots.push(rs0); } }
        } else {
            for (var allScope in index) {
                // Stesso insieme di _updatableApps: attive, con update, visibili (F30).
                if (index.hasOwnProperty(allScope) && index[allScope].active && index[allScope].updateAvailable && !index[allScope].hideOnUi) { roots.push(allScope); }
            }
        }

        var suiteEarly = this._suiteImpact(index, selectedScopes);
        if (!roots.length) {
            // Nessun root: solo l'eventuale impatto di suite, niente ricorsione.
            return { suite: suiteEarly.result, dependenciesByRoot: null, dependencies: null };
        }

        // ---- Load sys_app_version into a "scope@version" -> deps index ----
        // Mirrors what the native DependencyProcessor reads per target version.
        // v1.6.3 (O1) — la lettura e' ristretta agli scope in gioco (i root piu'
        // le loro dipendenze, risolte per livelli) invece di scansionare tutta la
        // tabella. Il primo livello parte dai soli root.
        var versionIndex = {}; // "scope@version" -> [{scope, minVersion}]
        var loadedScopes = {};
        var self = this;
        function loadVersionsFor(scopeList) {
            var todo = [];
            for (var i = 0; i < scopeList.length; i++) {
                if (!loadedScopes.hasOwnProperty(scopeList[i])) { loadedScopes[scopeList[i]] = true; todo.push(scopeList[i]); }
            }
            if (!todo.length) { return []; }
            var discovered = {};
            var av = new GlideRecord('sys_app_version');
            av.addQuery('scope', 'IN', todo.join(','));
            av.setLimit(20000);
            av.query();
            while (av.next()) {
                // v1.7.1 (O7) — '' + : valori Glide come stringhe JS; trim di scope,
                // versione e di ogni voce "scope:minVersion" della glide_list.
                var avScope = ('' + (av.getValue('scope') || '')).trim();
                var avVersion = ('' + (av.getValue('version') || '')).trim();
                if (!avScope || !avVersion) { continue; }
                var depsRaw = '' + (av.getValue('dependencies') || '');
                var deps = [];
                if (depsRaw) {
                    var depEntries = depsRaw.split(',');
                    for (var d = 0; d < depEntries.length; d++) {
                        var entry = depEntries[d];
                        var colon = entry.indexOf(':');
                        if (colon < 0) { continue; }
                        var depS = entry.substring(0, colon).trim(), depV = entry.substring(colon + 1).trim();
                        if (!depS) { continue; }
                        deps.push({ scope: depS, minVersion: depV });
                    }
                }
                versionIndex[avScope + '@' + avVersion] = deps;
                for (var dq = 0; dq < deps.length; dq++) { discovered[deps[dq].scope] = true; }
            }
            var outList = [];
            for (var dk in discovered) {
                if (discovered.hasOwnProperty(dk) && !loadedScopes.hasOwnProperty(dk)) { outList.push(dk); }
            }
            return outList;
        }
        // Carico per livelli finche' emergono nuovi scope (profondita' misurata 2-3).
        var frontier = roots.slice(), depth = 0;
        while (frontier.length && depth < 12) { frontier = loadVersionsFor(frontier); depth++; }

        // ---- Dependency branch (DependencyProcessor-style, target-version recursion) ----
        // `roots`, `suiteEarly` e `versionIndex` sono gia' pronti (vedi O1 sopra).
        var suiteResult      = suiteEarly.result;
        var suiteMemberScopes = suiteEarly.memberScopes;

        var depByRoot = {};  // rootScope -> [impact node, ...] — per-row expansion (§14)
        var unionNodes = {}; // scope -> impact node, deduped across ALL roots (§6.4, confirm dialog)
        for (var r = 0; r < roots.length; r++) {
            var rootScope = roots[r];
            var rootEntry = index[rootScope];
            if (!rootEntry) { continue; }
            // v1.7.1 (F14) — fino alla v1.7.0 lo scope veniva marcato "visitato"
            // PRIMA del controllo di versione: una dipendenza raggiunta prima da un
            // arco gia' soddisfatto (X:1.0) non veniva piu' rivalutata quando un arco
            // successivo chiedeva una versione piu' alta (Y:2.0 -> X:2.0). Ora si
            // tiene la versione richiesta PIU' ALTA per scope: uno scope viene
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

                    // dependency scope not installed (or only an inactive row, S10) — not impact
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
            dependencies: unionList.length ? unionList : null
        };
    },

    type: 'NPUCatalog'

});
