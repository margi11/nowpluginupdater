/*
 * Now Plugin Updater 2.0 — NPUBase: base class of the NPU* modules.
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo dai moduli NPU* e da PluginUpdaterAjax.
 *
 * Cosa contiene:
 *  - initialize(adapter, shared): punto di innesto dell'adapter di accesso ai dati
 *    (AR1). In 2.0 Fase 0 l'unico adapter e' quello locale e i moduli usano ancora
 *    GlideRecord direttamente: l'interfaccia vera dell'adapter si disegna in Fase 2,
 *    sui contratti REST verificati in Fase 1 (spec §9 V5). Un modulo creato con un
 *    adapter non locale oggi lancia un errore gia' nel costruttore (_requireLocal),
 *    invece di leggere in silenzio l'istanza locale.
 *  - shared: stato condiviso fra i moduli creati da una stessa richiesta (istanze
 *    dei moduli, stati del tracker letti da sys_choice). Nessuna cache statica: lo
 *    Script Include puo' restare in memoria fra transazioni diverse.
 *  - _ok/_err: forma unica del risultato di ogni metodo pubblico di modulo,
 *    { ok, code, error, data }. Il façade la trasforma nella risposta AR5.
 *  - helper comuni (versioni, date, stati del tracker, detail_message, ricerca
 *    dell'operazione radice di un'app — AR7).
 */
var NPUBase = Class.create();
NPUBase.prototype = {

    LOCAL_ADAPTER_KIND: 'local',

    initialize: function(adapter, shared) {
        this.adapter = adapter || { kind: this.LOCAL_ADAPTER_KIND, instanceId: '' };
        this._shared = shared || { mods: {}, states: null };
        if (!this._shared.mods) { this._shared.mods = {}; }
        this._requireLocal();
    },

    // Fase 0: solo l'adapter locale e' implementato (vedi l'intestazione).
    _requireLocal: function() {
        if (this.adapter.kind !== this.LOCAL_ADAPTER_KIND) {
            throw new Error('NPU: data adapter "' + this.adapter.kind + '" is not implemented yet');
        }
    },

    // ---- moduli condivisi (creati alla prima richiesta, una volta per richiesta) ----
    _mod: function(key, make) {
        var mods = this._shared.mods;
        if (!mods.hasOwnProperty(key)) { mods[key] = make(this.adapter, this._shared); }
        return mods[key];
    },
    _catalog:     function() { return this._mod('catalog',    function(a, s) { return new NPUCatalog(a, s); }); },
    _storeSync:   function() { return this._mod('sync',       function(a, s) { return new NPUStoreSync(a, s); }); },
    _log:         function() { return this._mod('log',        function(a, s) { return new NPUInstallLog(a, s); }); },
    _reconciler:  function() { return this._mod('reconciler', function(a, s) { return new NPUReconciler(a, s); }); },
    _queueHealth: function() { return this._mod('queue',      function(a, s) { return new NPUQueueHealth(a, s); }); },

    // ---- risultato dei metodi pubblici di modulo ----
    // code: ok | bad_request | not_found | conflict | error. conflict = la richiesta
    // e' valida ma lo stato attuale la rifiuta (riga gia' lanciata, rilascio
    // rifiutato...): data porta i dettagli che la UI mostra.
    _ok: function(data) { return { ok: true, code: 'ok', error: '', data: (data === undefined) ? null : data }; },
    _err: function(code, error, data) { return { ok: false, code: code || 'error', error: '' + (error || ''), data: (data === undefined) ? null : data }; },

    // ---- costanti condivise ----
    // Stati "attivi" di una riga di log: la riga non e' ancora finale.
    ACTIVE_STATUSES: 'queued,installing,in_progress',
    LOG_TABLE:       'u_plugin_updater_install_log',
    BATCH_TABLE:     'u_plugin_updater_batch',
    CICD_WORKER:     'CICDAppRepoService$CICDInstallWorker',
    QH_SUBJECT:      'sys.applifecycle.operation',
    // 2.0 (S8) — un'operazione ancora Pending senza aggiornamenti da piu' di queste
    // ore e' considerata morta: la coda NowMQ scade dopo circa 3 giorni (spec v1
    // §4.6). Non la chiude nessun automatismo: Cancel queued puo' annullarne la
    // riga e inFlightApps non la conta piu' come installazione in corso.
    PENDING_STALE_HOURS: 72,
    // 2.0 (PN2) — finestra delle operazioni radice pending/running lette da
    // inFlightApps: un'operazione 'running' creata da piu' di 7 giorni e' ferma,
    // e la mostra la scheda della coda (blocked), non il Wizard.
    TRACKER_WINDOW_DAYS: 7,
    // Blocchi delle liste "IN" (come loadOps).
    IN_CHUNK: 400,

    // ---- helper comuni ----
    // sys_id presi dal client: solo 32 caratteri esadecimali (niente encoded query injection).
    // 2.0 — token di scrittura condizionata (casRow, failRows, stato della sync): 13 cifre
    // di millisecondi dall'epoca (larghezza fissa, quindi l'ordine alfabetico e' quello
    // temporale) + 26 caratteri del GUID = 39 (i campi u_cas_token sono string 40).
    // updateMultiple NON aggiorna sys_mod_count ne' sys_updated_on (misurato 2026-12-21):
    // la condizione e il segnale di cambiamento stanno in un campo che la scrittura stessa imposta.
    _newCasToken: function() {
        var ms = '' + new GlideDateTime().getNumericValue();
        while (ms.length < 13) { ms = '0' + ms; }
        return ms + ('' + gs.generateGUID()).substring(0, 26);
    },

    _sysId: function(v) { v = ('' + (v || '')).trim(); return /^[0-9a-f]{32}$/i.test(v) ? v : ''; },

    // _cmpVer — confronto semantico di versione: -1, 0, 1.
    // Serve perché l'uguaglianza stretta non basta: se un batch successivo (o la
    // sync dello Store) ha portato l'app oltre il target di questo batch, quella
    // installazione è comunque riuscita. Solo una versione INFERIORE al target
    // indica che l'update non è stato applicato.
    _cmpVer: function(a, b) {
        var pa = ('' + (a || '')).split(/[.\-]/), pb = ('' + (b || '')).split(/[.\-]/);
        var n = Math.max(pa.length, pb.length);
        for (var i = 0; i < n; i++) {
            var x = parseInt(pa[i], 10); if (isNaN(x)) { x = 0; }
            var y = parseInt(pb[i], 10); if (isNaN(y)) { y = 0; }
            if (x !== y) { return (x > y) ? 1 : -1; }
        }
        return 0;
    },

    // GlideAggregate restituisce le date in formato interno (UTC): la converto nel
    // fuso e formato dell'utente, come farebbe getDisplayValue su un GlideRecord.
    _fmtDateTime: function(raw) {
        if (!raw) { return ''; }
        try {
            var gdt = new GlideDateTime(raw);
            return gdt.getDisplayValue();
        } catch (e) { return '' + raw; }
    },

    // v1.7.1 — property di piattaforma della sync lette dal record, non da
    // gs.getProperty: la piattaforma le riscrive senza invalidare la cache delle
    // property, e gs.getProperty restituiva il valore vecchio (misurato su Brazil
    // Patch 2, 2026-11-12, spec v1 §15.23).
    _platformProp: function(name, dflt) {
        var p = new GlideRecord('sys_properties');
        p.addQuery('name', name);
        p.setLimit(1);
        p.query();
        if (!p.next()) { return dflt; }
        var v = p.getValue('value');
        return (v === null || v === undefined) ? dflt : ('' + v);
    },

    // 2.0 (S12) — come _platformProp, con l'ora dell'ultima scrittura (UTC).
    // { value, updated } o null se la property non esiste.
    _platformPropRec: function(name) {
        var p = new GlideRecord('sys_properties');
        p.addQuery('name', name);
        p.setLimit(1);
        p.query();
        if (!p.next()) { return null; }
        return { value: '' + (p.getValue('value') || ''), updated: '' + (p.getValue('sys_updated_on') || '') };
    },

    // 2.0 (P3) — piu' property di piattaforma in UNA query: { nome: { value, updated } },
    // senza la chiave se la property non esiste.
    _platformProps: function(names) {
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

    // 2.0 (P6, P7) — visita per livelli dei tracker sotto un insieme di radici:
    // una query per livello ("parent IN" a blocchi di IN_CHUNK), condivisa da
    // tutte le radici. opts:
    //   depth    — livelli da leggere;
    //   levelCap — nodi massimi per livello (somma dei blocchi); raggiunto il
    //              tetto il livello si ferma e truncated = true;
    //   onNode(gr, rootId, level) — chiamata per ogni nodo (level da 0).
    // Restituisce { truncated, frontier } (frontier = nodi dell'ultimo livello letto).
    _trackerLevels: function(rootIds, opts) {
        var owner = {}, frontier = [], truncated = false;
        for (var i = 0; i < rootIds.length; i++) {
            var rid = this._sysId(rootIds[i]);
            if (rid && !owner.hasOwnProperty(rid)) { owner[rid] = rid; frontier.push(rid); }
        }
        for (var level = 0; level < opts.depth && frontier.length; level++) {
            var next = [], levelCount = 0, full = false;
            for (var c = 0; c < frontier.length && !full; c += this.IN_CHUNK) {
                var gr = new GlideRecord('sys_execution_tracker');
                gr.addQuery('parent', 'IN', frontier.slice(c, c + this.IN_CHUNK).join(','));
                gr.setLimit(opts.levelCap - levelCount);
                gr.query();
                while (gr.next()) {
                    levelCount++;
                    var childId = '' + gr.getUniqueValue();
                    var rootOf = owner['' + gr.getValue('parent')];
                    if (!rootOf || owner.hasOwnProperty(childId)) { continue; }
                    owner[childId] = rootOf;
                    next.push(childId);
                    opts.onNode(gr, rootOf, level);
                }
                if (levelCount >= opts.levelCap) { full = true; truncated = true; }
            }
            frontier = next;
        }
        return { truncated: truncated, frontier: frontier };
    },

    // Valori di sys_execution_tracker.state letti da sys_choice (lingua en),
    // come lo sblocco manuale; i default sono quelli osservati su Brazil.
    // v1.7.1 (F29) — solo scelte attive, in ordine di sequence; se i cinque valori
    // letti non sono distinti (o failed coincide con running/pending) si usano i
    // default: un valore sbagliato qui farebbe portare a Failed il tracker giusto
    // con lo stato sbagliato, o considerare "running" un'operazione finita.
    // Letti una volta per richiesta e condivisi fra i moduli (shared.states).
    _trackerStates: function() {
        if (this._shared.states) { return this._shared.states; }
        var DEF = { pending: '0', running: '1', successful: '2', failed: '3', cancelled: '4' };
        var v = { pending: DEF.pending, running: DEF.running, successful: DEF.successful, failed: DEF.failed, cancelled: DEF.cancelled };
        var c = new GlideRecord('sys_choice');
        c.addQuery('name', 'sys_execution_tracker');
        c.addQuery('element', 'state');
        c.addQuery('language', 'en');
        c.addQuery('inactive', false);
        c.orderBy('sequence');
        c.setLimit(20);
        c.query();
        var got = {};
        while (c.next()) {
            var k = ('' + c.getValue('label')).toLowerCase();
            if (v.hasOwnProperty(k) && !got.hasOwnProperty(k)) { v[k] = '' + c.getValue('value'); got[k] = true; }
        }
        var distinct = {}, nDistinct = 0;
        for (var dk in v) { if (v.hasOwnProperty(dk) && !distinct.hasOwnProperty(v[dk])) { distinct[v[dk]] = true; nDistinct++; } }
        if (nDistinct !== 5 || v.failed === v.running || v.failed === v.pending) {
            gs.warn('[PluginUpdater] sys_execution_tracker.state choices are not consistent (' + JSON.stringify(v) + '): using the defaults');
            v = DEF;
        }
        var name = {};
        for (var n in v) { if (v.hasOwnProperty(n)) { name[v[n]] = n; } }
        this._shared.states = { v: v, name: name };
        return this._shared.states;
    },

    // Etichetta leggibile di uno stato del tracker ("Failed"), per i messaggi.
    _stateLabel: function(value, st) {
        var n = st.name['' + value];
        return n ? (n.charAt(0).toUpperCase() + n.substring(1)) : ('state ' + value);
    },

    // detail_message del tracker radice, es.
    // "operation=app_install, app=<sys_id sys_store_app>, version=1.2.3, baseVersion=null, ..."
    _parseOpDetail: function(dm) {
        dm = '' + (dm || '');
        function pick(k) {
            var m = dm.match(new RegExp('(?:^|,)\\s*' + k + '=([^,]*)'));
            var s = m ? ('' + m[1]).trim() : '';
            return s === 'null' ? '' : s;
        }
        var app = pick('app');
        return { operation: pick('operation'), appId: /^[0-9a-f]{32}$/i.test(app) ? app : '', version: pick('version') };
    },

    // AR7 — operazione di install radice per un'app, creata da fromMs in poi
    // (sys_execution_tracker senza parent, type sys.applifecycle.operation, creata
    // alla POST CICD — verificato su Brazil Patch 2, detail_message "app=<sys_id>").
    // Unica ricerca condivisa da NPUInstallLog.findLaunch (F07) e da
    // NPUReconciler._ownsInstall (S5); fino alla 1.7.2 erano due copie.
    // 120 s di margine per gli orologi di nodi diversi. Restituisce
    // { available: false } se la tabella o i campi non esistono su questa release,
    // altrimenti { available: true, id: '<sys_id della piu' recente>' | '' }.
    _findRootOperation: function(appId, fromMs) {
        var tr = new GlideRecord('sys_execution_tracker');
        if (!tr.isValid() || !tr.isValidField('detail_message') || !tr.isValidField('type')) { return { available: false, id: '' }; }
        appId = this._sysId(appId);
        if (!appId || !fromMs) { return { available: true, id: '' }; }
        var from = new GlideDateTime();
        from.setNumericValue(fromMs - 120000);
        tr.addNullQuery('parent');
        tr.addQuery('type', this.QH_SUBJECT);
        tr.addQuery('detail_message', 'CONTAINS', 'app=' + appId);
        tr.addQuery('sys_created_on', '>=', from);
        tr.orderByDesc('sys_created_on');
        tr.setLimit(1);
        tr.query();
        return { available: true, id: tr.next() ? ('' + tr.getUniqueValue()) : '' };
    },

    // Ore trascorse da un datetime interno (UTC); -1 se vuoto. Non arrotondato:
    // i confronti con la soglia usano il valore esatto, la UI quello arrotondato.
    _ageHours: function(utc) {
        if (!utc) { return -1; }
        return (new GlideDateTime().getNumericValue() - new GlideDateTime('' + utc).getNumericValue()) / 3600000;
    },

    _round1: function(h) { return Math.round(h * 10) / 10; },

    // Durata leggibile per i messaggi: minuti sotto l'ora, ore con un decimale sopra.
    _fmtHours: function(h) { return (1 > h) ? (Math.max(0, Math.round(h * 60)) + ' min') : (this._round1(h) + ' h'); },

    type: 'NPUBase'
};
