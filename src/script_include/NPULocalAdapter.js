/*
 * Now Plugin Updater 2.0 — NPULocalAdapter: porta di accesso ai dati di piattaforma, istanza locale (v2 spec AR1).
 * Autore: Gianmario Marongiu
 * Global, non client-callable. Usato solo dai moduli NPU* tramite this.adapter.
 *
 * Contratto della porta:
 *  - qui stanno TUTTE le letture e scritture sulle tabelle di piattaforma; le tabelle
 *    dell'app (log, batch, state, audit, instance) restano nei moduli;
 *  - restituisce solo oggetti, array e stringhe: mai un GlideRecord;
 *  - tetti, finestre e costanti arrivano come argomenti (i proprietari sono i moduli);
 *  - i valori sono quelli di getValue (anche null): l'interpretazione resta nei moduli.
 *
 * I metodi nella sezione "Solo locale" scrivono sull'istanza o leggono la sessione
 * dell'admin: un adapter remoto non li implementa, e i moduli controllano il tipo di
 * adapter prima di chiamarli (NPUBase._requireLocal).
 */
var NPULocalAdapter = Class.create();
NPULocalAdapter.prototype = {

    initialize: function() {
        this.kind = 'local';
        this.instanceId = '';
    },

    // =======================================================================
    // Info istanza
    // =======================================================================

    identity: function() {
        return {
            buildTag:     gs.getProperty('glide.buildtag', ''),
            buildName:    gs.getProperty('glide.buildname', ''),
            instanceName: gs.getProperty('instance_name', ''),
            dbms:         gs.getProperty('glide.db.rdbms', '')
        };
    },

    // system_id del primo nodo del cluster, o ''.
    clusterNode: function() {
        var cs = new GlideRecord('sys_cluster_state');
        cs.orderBy('system_id');
        cs.setLimit(1);
        cs.query();
        return cs.next() ? ('' + (cs.getValue('system_id') || '')) : '';
    },

    // Ultimo upgrade della PIATTAFORMA: { toVersion, when }.
    //  - su sys_upgrade_history i campi si chiamano upgrade_finished/upgrade_started
    //    ('completed'/'started' non esistono);
    //  - sys_upgrade_history registra anche le installazioni delle app
    //    (from_version 'n/a', to_version = scope), e la riga piu' recente e'
    //    quasi sempre un'app. Solo gli upgrade della piattaforma hanno
    //    to_version che inizia per 'glide-' (verificato su empgmarongiu1,
    //    Brazil Patch 2, 2026-11-22).
    lastPlatformUpgrade: function() {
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

    // Property di piattaforma lette dal record, non da gs.getProperty: la piattaforma
    // riscrive quelle della sync senza invalidare la cache delle property, e
    // gs.getProperty restituiva il valore vecchio (misurato su Brazil Patch 2,
    // 2026-11-12, spec v1 §15.23).
    property: function(name, dflt) {
        var p = new GlideRecord('sys_properties');
        p.addQuery('name', name);
        p.setLimit(1);
        p.query();
        if (!p.next()) { return dflt; }
        var v = p.getValue('value');
        return (v === null || v === undefined) ? dflt : ('' + v);
    },

    // Come property, con l'ora dell'ultima scrittura (UTC).
    // { value, updated } o null se la property non esiste.
    propertyRecord: function(name) {
        var p = new GlideRecord('sys_properties');
        p.addQuery('name', name);
        p.setLimit(1);
        p.query();
        if (!p.next()) { return null; }
        return { value: '' + (p.getValue('value') || ''), updated: '' + (p.getValue('sys_updated_on') || '') };
    },

    // Piu' property in UNA query: { nome: { value, updated } },
    // senza la chiave se la property non esiste.
    properties: function(names) {
        var out = {};
        var p = new GlideRecord('sys_properties');
        p.addQuery('name', 'IN', names.join(','));
        p.setLimit(names.length * 2);
        p.query();
        while (p.next()) {
            var n = '' + p.getValue('name');
            if (out.hasOwnProperty(n)) { continue; }
            out[n] = { value: '' + (p.getValue('value') || ''), updated: '' + (p.getValue('sys_updated_on') || '') };
        }
        return out;
    },

    // =======================================================================
    // Applicazioni dello Store, versioni e suite
    // =======================================================================

    // Tutte le righe di sys_store_app (fino a cap), ordinate per nome.
    storeApps: function(cap) {
        var out = [];
        var sa = new GlideRecord('sys_store_app');
        sa.orderBy('name');
        sa.setLimit(cap);
        sa.query();
        while (sa.next()) {
            out.push({
                sysId:           sa.getUniqueValue(),
                name:            sa.getValue('name'),
                scope:           sa.getValue('scope'),
                version:         sa.getValue('version'),
                latestVersion:   sa.getValue('latest_version'),
                active:          sa.getValue('active'),
                hideOnUi:        sa.getValue('hide_on_ui'),
                updateAvailable: sa.getValue('update_available')
            });
        }
        return out;
    },

    // { sys_id: { name, scope, version, latestVersion, active } } per le app trovate.
    storeAppsById: function(ids, limit) {
        var out = {};
        var sa = new GlideRecord('sys_store_app');
        sa.addQuery('sys_id', 'IN', ids.join(','));
        sa.setLimit(limit);
        sa.query();
        while (sa.next()) {
            out['' + sa.getUniqueValue()] = {
                name:          '' + (sa.getValue('name') || ''),
                scope:         '' + (sa.getValue('scope') || ''),
                version:       '' + (sa.getValue('version') || ''),
                latestVersion: '' + (sa.getValue('latest_version') || ''),
                active:        '' + sa.getValue('active')
            };
        }
        return out;
    },

    // Una app per sys_id: { name, scope, version } o null.
    storeApp: function(id) {
        var gr = new GlideRecord('sys_store_app');
        if (!gr.get(id)) { return null; }
        return { name: '' + (gr.getValue('name') || ''), scope: '' + (gr.getValue('scope') || ''), version: '' + (gr.getValue('version') || '') };
    },

    // { scope: nome } per gli scope trovati.
    storeAppNames: function(scopes, limit) {
        var out = {};
        var sa = new GlideRecord('sys_store_app');
        sa.addQuery('scope', 'IN', scopes.join(','));
        sa.setLimit(limit);
        sa.query();
        while (sa.next()) { out[sa.getValue('scope')] = sa.getValue('name') || sa.getValue('scope'); }
        return out;
    },

    // Versioni installate: { sys_id: version } per le app trovate.
    installedVersions: function(ids) {
        var out = {};
        var g = new GlideRecord('sys_store_app');
        g.addQuery('sys_id', 'IN', ids.join(','));
        g.query();
        while (g.next()) { out['' + g.getUniqueValue()] = '' + (g.getValue('version') || ''); }
        return out;
    },

    // Righe di sys_app_version per scope IN e version IN.
    appVersions: function(scopes, versions, limit) {
        var out = [];
        var av = new GlideRecord('sys_app_version');
        av.addQuery('scope', 'IN', scopes.join(','));
        av.addQuery('version', 'IN', versions.join(','));
        av.setLimit(limit);
        av.query();
        while (av.next()) {
            out.push({ scope: av.getValue('scope'), version: av.getValue('version'), dependencies: av.getValue('dependencies'),
                       sourceAppId: '' + (av.getValue('source_app_id') || ''), blockInstall: '' + (av.getValue('block_install') || '') });
        }
        return out;
    },

    // Demo data (DD1): { sys_id dell'app: { versione: true } } per le versioni
    // has_demo_data delle app indicate. Il flag sta su sys_app_version (§9 V5).
    demoDataVersions: function(ids) {
        var out = {}, CHUNK = 500;
        for (var c = 0; c < ids.length; c += CHUNK) {
            var g = new GlideRecord('sys_app_version');
            g.addQuery('source_app_id', 'IN', ids.slice(c, c + CHUNK).join(','));
            g.addQuery('demo_data', 'has_demo_data');
            g.setLimit(20000);
            g.query();
            while (g.next()) {
                var a = '' + g.getValue('source_app_id');
                if (!out.hasOwnProperty(a)) { out[a] = {}; }
                out[a]['' + g.getValue('version')] = true;
            }
        }
        return out;
    },

    suiteConfigs: function(limit) {
        var out = [];
        var sc = new GlideRecord('sys_suite_config');
        sc.addQuery('compatible', true);
        sc.setLimit(limit);
        sc.query();
        while (sc.next()) {
            out.push({ sysId: '' + sc.getUniqueValue(), name: sc.getValue('name'), version: sc.getValue('version') });
        }
        return out;
    },

    // Suite del pannello (SU1, 4.7c): compatibili o installate, con i due flag.
    suiteConfigsAll: function(limit) {
        var out = [];
        var sc = new GlideRecord('sys_suite_config');
        var q = sc.addQuery('compatible', true);
        q.addOrCondition('installed', true);
        sc.setLimit(limit);
        sc.query();
        var flag = function(v) { v = '' + v; return v === 'true' || v === '1'; };
        while (sc.next()) {
            out.push({ sysId: '' + sc.getUniqueValue(), name: '' + (sc.getValue('name') || ''), version: '' + (sc.getValue('version') || ''),
                       compatible: flag(sc.getValue('compatible')), installed: flag(sc.getValue('installed')) });
        }
        return out;
    },

    // App dello Store attive per scope: { scope: { id, name, version } } (SU1, 4.7c).
    versionsByScope: function(scopes) {
        var out = {};
        for (var c = 0; c < scopes.length; c += 400) {
            var g = new GlideRecord('sys_store_app');
            g.addQuery('scope', 'IN', scopes.slice(c, c + 400).join(','));
            g.addQuery('active', true);
            g.query();
            while (g.next()) {
                out['' + g.getValue('scope')] = { id: '' + g.getUniqueValue(), name: '' + (g.getValue('name') || ''), version: '' + (g.getValue('version') || '') };
            }
        }
        return out;
    },

    suiteMembers: function(configIds, limit) {
        var out = [];
        var m2m = new GlideRecord('sys_suite_config_app_version_m2m');
        m2m.addQuery('suite_config', 'IN', configIds.join(','));
        m2m.setLimit(limit);
        m2m.query();
        while (m2m.next()) {
            out.push({ config: m2m.getValue('suite_config'), scope: m2m.getValue('app_scope'), version: m2m.getValue('app_version') });
        }
        return out;
    },

    // =======================================================================
    // Operazioni in corso: tracker e worker
    // =======================================================================

    // Scelte attive di sys_execution_tracker.state (lingua en), in ordine di sequence.
    trackerStateChoices: function() {
        var out = [];
        var c = new GlideRecord('sys_choice');
        c.addQuery('name', 'sys_execution_tracker');
        c.addQuery('element', 'state');
        c.addQuery('language', 'en');
        c.addQuery('inactive', false);
        c.orderBy('sequence');
        c.setLimit(20);
        c.query();
        while (c.next()) { out.push({ label: c.getValue('label'), value: c.getValue('value') }); }
        return out;
    },

    // Operazione radice piu' recente di un'app: { available, id }. available=false se
    // tabella o campi non esistono su questa release. appId gia' validato.
    rootOperation: function(appId, fromMs, type) {
        var tr = new GlideRecord('sys_execution_tracker');
        if (!tr.isValid() || !tr.isValidField('detail_message') || !tr.isValidField('type')) { return { available: false, id: '' }; }
        if (!appId || !fromMs) { return { available: true, id: '' }; }
        var from = new GlideDateTime();
        from.setNumericValue(fromMs - 120000);
        tr.addNullQuery('parent');
        tr.addQuery('type', type);
        tr.addQuery('detail_message', 'CONTAINS', 'app=' + appId);
        tr.addQuery('sys_created_on', '>=', from);
        tr.orderByDesc('sys_created_on');
        tr.setLimit(1);
        tr.query();
        return { available: true, id: tr.next() ? ('' + tr.getUniqueValue()) : '' };
    },

    // I tracker dei worker indicati piu' le radici pending/running recenti.
    // [] se tabella o campi non esistono.
    inFlightTrackers: function(rootIds, type, states, windowDays, limit) {
        var out = [];
        var tr = new GlideRecord('sys_execution_tracker');
        if (!tr.isValid() || !tr.isValidField('detail_message') || !tr.isValidField('type')) { return out; }
        var q = 'sys_idIN' + (rootIds.length ? rootIds.join(',') : '-') +
                '^NQparentISEMPTY^type=' + type + '^stateIN' + states +
                '^sys_created_on>=javascript:gs.daysAgoStart(' + windowDays + ')';
        tr.addEncodedQuery(q);
        tr.setLimit(limit);
        tr.query();
        while (tr.next()) {
            out.push({ state: tr.getValue('state'), updated: tr.getValue('sys_updated_on'), detail: tr.getValue('detail_message') });
        }
        return out;
    },

    // sys_id dei worker con quel nome negli stati indicati (CSV).
    installWorkers: function(name, states, limit) {
        var out = [];
        var w = new GlideRecord('sys_progress_worker');
        w.addQuery('name', name);
        w.addQuery('state', 'IN', states);
        w.setLimit(limit);
        w.query();
        while (w.next()) { out.push('' + w.getUniqueValue()); }
        return out;
    },

    // { sys_id: true } dei tracker, fra quelli indicati, in uno degli stati dati (CSV).
    closedTrackers: function(ids, states) {
        var out = {};
        var t = new GlideRecord('sys_execution_tracker');
        if (!t.isValid()) { return out; }
        t.addQuery('sys_id', 'IN', ids.join(','));
        t.addQuery('state', 'IN', states);
        t.setLimit(ids.length);
        t.query();
        while (t.next()) { out['' + t.getUniqueValue()] = true; }
        return out;
    },

    // { sys_id: { state, message, error, pct, updated } } da sys_progress_worker.
    workerStatus: function(ids) {
        var out = {};
        var w = new GlideRecord('sys_progress_worker');
        w.addQuery('sys_id', 'IN', ids.join(','));
        w.query();
        while (w.next()) {
            out['' + w.getUniqueValue()] = {
                state:   '' + (w.getValue('state') || ''),
                message: '' + (w.getValue('message') || ''),
                error:   '' + (w.getValue('error_message') || ''),
                pct:     parseInt(w.getValue('percent_complete'), 10) || 0,
                updated: '' + (w.getValue('sys_updated_on') || '')
            };
        }
        return out;
    },

    // { sys_id: { state, message, pct, updated } } da sys_execution_tracker.
    trackerStatus: function(ids) {
        var out = {};
        var t = new GlideRecord('sys_execution_tracker');
        t.addQuery('sys_id', 'IN', ids.join(','));
        t.query();
        while (t.next()) {
            out['' + t.getUniqueValue()] = {
                state:   '' + (t.getValue('state') || ''),
                message: '' + (t.getValue('message') || ''),
                pct:     parseInt(t.getValue('percent_complete'), 10) || 0,
                updated: '' + (t.getValue('sys_updated_on') || '')
            };
        }
        return out;
    },

    _trackerNode: function(gr) {
        return {
            sysId:   '' + gr.getUniqueValue(),
            parent:  gr.getValue('parent'),
            name:    gr.getValue('name'),
            type:    gr.getValue('type'),
            state:   gr.getValue('state'),
            updated: gr.getValue('sys_updated_on'),
            message: gr.getValue('message'),
            detail:  gr.getValue('detail_message'),
            node:    gr.getValue('node'),
            percent: gr.getValue('percent_complete')
        };
    },

    // Un tracker per sys_id, o null.
    tracker: function(id) {
        var gr = new GlideRecord('sys_execution_tracker');
        return gr.get(id) ? this._trackerNode(gr) : null;
    },

    // Un livello: i figli dei tracker indicati (al massimo limit).
    trackerChildren: function(parentIds, limit) {
        var out = [];
        var gr = new GlideRecord('sys_execution_tracker');
        gr.addQuery('parent', 'IN', parentIds.join(','));
        gr.setLimit(limit);
        gr.query();
        while (gr.next()) { out.push(this._trackerNode(gr)); }
        return out;
    },

    // =======================================================================
    // Coda di installazione e lock
    // =======================================================================

    // Tabelle e campi mancanti rispetto a { tabella: [campi] }.
    schemaMissing: function(schema) {
        var miss = [];
        for (var t in schema) {
            if (!schema.hasOwnProperty(t)) { continue; }
            var gr = new GlideRecord(t);
            if (!gr.isValid()) { miss.push(t); continue; }
            var f = schema[t];
            for (var i = 0; i < f.length; i++) {
                if (!gr.isValidField(f[i])) { miss.push(t + '.' + f[i]); }
            }
        }
        return miss;
    },

    // Messaggi della coda NowMQ delle operazioni. waiting = non DELIVERED.
    // Le date di oldest sono in formato interno (le formatta NPUQueueHealth).
    queueMessages: function(subject, detail) {
        var out = { waiting: 0 };
        if (!detail) {
            // Versione leggera (Home): un solo COUNT, niente groupBy.
            var lc = new GlideAggregate('sys_nowmq_message');
            lc.addQuery('subject', subject);
            lc.addQuery('state', '!=', 'DELIVERED');
            lc.addAggregate('COUNT');
            lc.query();
            out.waiting = lc.next() ? (parseInt(lc.getAggregate('COUNT'), 10) || 0) : 0;
            return out;
        }
        var ga = new GlideAggregate('sys_nowmq_message');
        ga.addQuery('subject', subject);
        ga.addAggregate('COUNT');
        ga.addAggregate('MAX', 'attempt_count');
        ga.groupBy('state');
        ga.query();
        var byState = {}, maxAtt = 0;
        while (ga.next()) {
            var st = '' + ga.getValue('state'), n = parseInt(ga.getAggregate('COUNT'), 10) || 0;
            byState[st] = n;
            if (st === 'DELIVERED') { continue; }
            out.waiting += n;
            var a = parseInt(ga.getAggregate('MAX', 'attempt_count'), 10) || 0;
            if (a > maxAtt) { maxAtt = a; }
        }
        out.byState = byState;
        out.maxAttempts = maxAtt;
        out.oldest = null;
        if (out.waiting > 0) {
            var h = new GlideRecord('sys_nowmq_message');
            h.addQuery('subject', subject);
            h.addQuery('state', '!=', 'DELIVERED');
            h.orderBy('sequence');
            h.setLimit(1);
            h.query();
            if (h.next()) {
                var body = '' + (h.getValue('body') || '');
                out.oldest = {
                    since:         h.getValue('sys_created_on'),
                    attempts:      parseInt(h.getValue('attempt_count'), 10) || 0,
                    lastAttempted: h.getValue('last_attempted'),
                    expires:       h.getValue('queue_expiration'),
                    trackerId:     (body.match(/"sys_execution_tracker_id"\s*:\s*"([0-9a-f]{32})"/) || [])[1] || ''
                };
            }
        }
        return out;
    },

    // Padlock di operazione (lock_key 'r*'), dal piu' vecchio. Gli altri (latch di
    // cluster, sys_repo_config, ...) non vengono nemmeno letti.
    padlocks: function(limit) {
        var out = [];
        var p = new GlideRecord('sys_padlock');
        p.addQuery('lock_key', 'STARTSWITH', 'r*');
        p.orderBy('sys_created_on');
        p.setLimit(limit);
        p.query();
        while (p.next()) {
            out.push({
                sysId:    p.getUniqueValue(),
                key:      '' + p.getValue('lock_key'),
                type:     '' + (p.getValue('resource_type') || ''),
                resource: '' + (p.getValue('resource_id') || ''),
                created:  '' + (p.getValue('sys_created_on') || ''),
                updated:  '' + (p.getValue('sys_updated_on') || '')
            });
        }
        return out;
    },

    // Per ogni lock_key: { count, newest, oldest } su TUTTI i suoi lock (una query aggregata).
    padlockStats: function(keys) {
        var out = {};
        var ga = new GlideAggregate('sys_padlock');
        ga.addQuery('lock_key', 'IN', keys.join(','));
        ga.addAggregate('COUNT');
        ga.addAggregate('MAX', 'sys_created_on');
        ga.addAggregate('MAX', 'sys_updated_on');
        ga.addAggregate('MIN', 'sys_created_on');
        ga.groupBy('lock_key');
        ga.query();
        while (ga.next()) {
            var mc = '' + (ga.getAggregate('MAX', 'sys_created_on') || ''), mu = '' + (ga.getAggregate('MAX', 'sys_updated_on') || '');
            out['' + ga.getValue('lock_key')] = {
                count:  parseInt(ga.getAggregate('COUNT'), 10) || 0,
                newest: (mu > mc) ? mu : mc,
                oldest: '' + (ga.getAggregate('MIN', 'sys_created_on') || '')
            };
        }
        return out;
    },

    countPadlocks: function(key) {
        var ga = new GlideAggregate('sys_padlock');
        ga.addQuery('lock_key', key);
        ga.addAggregate('COUNT');
        ga.query();
        return ga.next() ? (parseInt(ga.getAggregate('COUNT'), 10) || 0) : 0;
    },

    // =======================================================================
    // Solo locale: rilascio di un'operazione bloccata
    // =======================================================================

    // Copia di un record in un oggetto (solo campi valorizzati): forma del backup.
    _recordToObj: function(gr) {
        var o = { _table: '' + gr.getTableName() }, els = gr.getElements(), n = els.size ? els.size() : els.length;
        for (var i = 0; i < n; i++) {
            var el = els.get ? els.get(i) : els[i], name = '' + el.getName(), val = gr.getValue(name);
            if (val !== null && val !== '') { o[name] = '' + val; }
        }
        return o;
    },

    // Copia completa di un tracker per il backup, o null.
    trackerCopy: function(id) {
        var t = new GlideRecord('sys_execution_tracker');
        return t.get(id) ? this._recordToObj(t) : null;
    },

    // Copie complete dei padlock con quella lock_key.
    padlockCopies: function(key, limit) {
        var out = [];
        var p = new GlideRecord('sys_padlock');
        p.addQuery('lock_key', key);
        p.setLimit(limit);
        p.query();
        while (p.next()) { out.push(this._recordToObj(p)); }
        return out;
    },

    // Tracker da aggiornare: { state, fail(state, message) } sul record gia' letto, o null.
    trackerForUpdate: function(id) {
        var u = new GlideRecord('sys_execution_tracker');
        if (!u.get(id)) { return null; }
        return {
            state: '' + u.getValue('state'),
            fail: function(state, message) {
                u.setValue('state', state);
                u.setValue('message', message);
                return !!u.update();
            }
        };
    },

    // Padlock da cancellare: { key, updated, remove() } sul record gia' letto, o null.
    padlockForDelete: function(id) {
        var pg = new GlideRecord('sys_padlock');
        if (!pg.get(id)) { return null; }
        return {
            key:     '' + pg.getValue('lock_key'),
            updated: '' + (pg.getValue('sys_updated_on') || ''),
            remove: function() {
                pg.setWorkflow(false);
                return !!pg.deleteRecord();
            }
        };
    },

    // Allegato di backup sul tracker radice: sys_id dell'allegato o ''.
    saveBackup: function(trackerId, fileName, content) {
        var rootGr = new GlideRecord('sys_execution_tracker');
        if (!rootGr.get(trackerId)) { return ''; }
        return '' + (new GlideSysAttachment().write(rootGr, fileName, 'application/json', content) || '');
    },

    // =======================================================================
    // Schedulazioni native (SC) — tabelle in sola lettura: read_access da Global
    // =======================================================================

    // Piano piu' recente il cui nome contiene `name` (il nome della schedulazione), o null.
    planByName: function(name) {
        var g = new GlideRecord('sys_batch_install_plan');
        g.addQuery('name', 'CONTAINS', name);
        g.orderByDesc('sys_created_on');
        g.setLimit(1);
        g.query();
        return (g.next() && ('' + g.getValue('name')).indexOf(name) >= 0) ? { id: '' + g.getUniqueValue() } : null;
    },

    // { sys_id: { state, updated } } dei piani trovati.
    planStates: function(ids) {
        var out = {};
        var g = new GlideRecord('sys_batch_install_plan');
        g.addQuery('sys_id', 'IN', ids.join(','));
        g.query();
        while (g.next()) {
            out['' + g.getUniqueValue()] = { state: '' + (g.getValue('state') || ''), updated: '' + (g.getValue('sys_updated_on') || '') };
        }
        return out;
    },

    // Motivo scritto sull'item dell'app (schedulazione, poi batch/install), o ''. Per un
    // piano di una sola riga (shared false) vale anche il primo motivo di un altro item.
    planMessage: function(planId, appId, shared) {
        function reason(table, field, appField) {
            if (appField && !appId) { return ''; }
            var g = new GlideRecord(table);
            g.addQuery('batch_install_plan', planId);
            if (appField) { g.addQuery(appField, appId); }
            g.addNotNullQuery(field);
            g.setLimit(1);
            g.query();
            return g.next() ? ('' + g.getValue(field)) : '';
        }
        var own = reason('sys_installation_schedule_item', 'failure_reason', 'source_app_id') ||
                  reason('sys_batch_install_item', 'status_message', 'id');
        if (own || shared) { return own; }
        return reason('sys_installation_schedule_item', 'failure_reason', '') || reason('sys_batch_install_item', 'status_message', '');
    },

    // sys_id del piano le cui note contengono il marcatore, o '' (come il remoto).
    findInstallPlan: function(marker) {
        var g = new GlideRecord('sys_batch_install_plan');
        g.addQuery('notes', 'CONTAINS', marker);
        g.orderByDesc('sys_created_on');
        g.setLimit(1);
        g.query();
        return (g.next() && ('' + g.getValue('notes')).indexOf(marker) >= 0) ? '' + g.getUniqueValue() : '';
    },

    _schedules: function(field, value, limit) {
        var out = [];
        var g = new GlideRecord('sys_installation_schedule');
        g.addQuery(field, value);
        g.orderByDesc('sys_created_on');
        g.setLimit(limit);
        g.query();
        while (g.next()) {
            out.push({
                id:       '' + g.getUniqueValue(),
                name:     '' + (g.getValue('name') || ''),
                active:   g.getValue('active') === '1' || g.getValue('active') === 'true',
                comments: '' + (g.getValue('comments') || ''),
                start:    '' + (g.getValue('start_time') || '')
            });
        }
        return out;
    },

    scheduleRecord: function(id) { var r = this._schedules('sys_id', id, 1); return r.length ? r[0] : null; },

    // La schedulazione attiva con quel nome, o null.
    scheduleByName: function(name) {
        var r = this._schedules('name', name, 5);
        for (var i = 0; i < r.length; i++) { if (r[i].active) { return r[i]; } }
        return null;
    },

    activeSchedules: function(limit) { return this._schedules('active', true, limit); },

    scheduleItems: function(scheduleId) {
        var out = [];
        var g = new GlideRecord('sys_installation_schedule_item');
        g.addQuery('schedule', scheduleId);
        g.setLimit(1000);
        g.query();
        while (g.next()) { out.push({ appId: '' + (g.getValue('source_app_id') || ''), version: '' + (g.getValue('version') || ''),
                                  reason: '' + (g.getValue('failure_reason') || '') }); }
        return out;
    },

    // Eventi di una schedulazione, dal piu' recente.
    scheduleEvents: function(scheduleId) {
        var out = [];
        var g = new GlideRecord('sysevent');
        g.addQuery('name', 'sn_appclient.install.scheduled.plugins');
        g.addQuery('instance', scheduleId);
        g.orderByDesc('sys_created_on');
        g.setLimit(10);
        g.query();
        while (g.next()) {
            out.push({ id: '' + g.getUniqueValue(), state: '' + (g.getValue('state') || ''),
                       parm1: '' + (g.getValue('parm1') || ''), processOn: '' + (g.getValue('process_on') || '') });
        }
        return out;
    },

    deleteEvent: function(id) {
        var g = new GlideRecord('sysevent');
        if (g.get(id) && g.getValue('name') === 'sn_appclient.install.scheduled.plugins') { g.deleteRecord(); }
    },

    // =======================================================================
    // Solo locale: job one-shot di sync con lo Store
    // =======================================================================

    // Inserisce il job run-once, gia' attivo, in Global. Restituisce il sys_id
    // restituito dall'insert ('' se fallito).
    // Il job va inserito GIA' attivo: misurato su Brazil Patch 2, un job
    // run_type=once inserito inattivo e attivato con un update non riceve
    // nessun sys_trigger (run_start e' gia' passato) e non parte mai.
    // Il job deve girare in Global. Senza scope esplicito l'insert
    // prende lo scope dell'applicazione corrente dell'admin: su buildagentitalia
    // (2026-11-20) il job e' nato in "Marketing Tender Portal", ha
    // loggato con source x_snc_mar_ten_por e non ha scritto l'esito. In uno
    // scope applicativo la scrittura di sys_properties puo' essere negata: il
    // lock resterebbe 'running' fino al TTL (30 min).
    insertSyncJob: function(def) {
        var job = new GlideRecord('sysauto_script');
        job.initialize();
        if (def.sysId) { job.setNewGuidValue(def.sysId); }
        job.setValue('name', def.name);
        job.setValue('script', def.script);
        job.setValue('active', true);
        job.setValue('run_type', 'once');
        job.setValue('run_start', def.runStart);
        job.setValue('run_as', gs.getUserID());
        job.setValue('conditional', false);
        job.setValue('sys_scope', 'global');
        job.setValue('sys_package', 'global');
        return '' + (job.insert() || '');
    },

    // Scope del job, o null se il record non esiste.
    syncJobScope: function(id) {
        var chk = new GlideRecord('sysauto_script');
        return chk.get(id) ? ('' + chk.getValue('sys_scope')) : null;
    },

    deleteSyncJob: function(id) {
        var gr = new GlideRecord('sysauto_script');
        if (gr.get(id)) { gr.deleteRecord(); }
    },

    // Cancella i job di sync gia' eseguiti (run_start passato) creati prima di cutoff.
    cleanupSyncJobs: function(name, cutoff) {
        var gr = new GlideRecord('sysauto_script');
        gr.addQuery('name', name);
        gr.addQuery('sys_created_on', '<', cutoff);
        gr.addQuery('run_start', '<', new GlideDateTime()); // gia' scaduto = gia' eseguito
        gr.setLimit(50);
        gr.query();
        var n = 0;
        while (gr.next()) { gr.deleteRecord(); n++; }
        return n;
    },

    // Nome dell'applicazione corrente della sessione (application picker).
    currentAppName: function() {
        try {
            var id = '' + (gs.getCurrentApplicationId() || '');
            var sc = new GlideRecord('sys_scope');
            if (id && sc.get(id)) { return '' + sc.getValue('name'); }
            return id || 'unknown';
        } catch (e) { return 'unknown'; }
    },

    type: 'NPULocalAdapter'
};
