/*
 * Now Plugin Updater 2.0 — NPUBase: base class of the NPU* modules.
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo dai moduli NPU* e da PluginUpdaterAjax.
 *
 * Cosa contiene:
 *  - initialize(adapter, shared): punto di innesto dell'adapter di accesso ai dati
 *    (AR1). Le tabelle di piattaforma si leggono e scrivono SOLO tramite this.adapter
 *    (default NPULocalAdapter); le tabelle dell'app restano nei moduli. Cio' che
 *    esiste solo in locale (rilascio di un blocco, job di sync) e' protetto metodo
 *    per metodo da _requireLocal.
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
        this.adapter = adapter || new NPULocalAdapter();
        this._shared = shared || { mods: {}, states: null };
        if (!this._shared.mods) { this._shared.mods = {}; }
    },

    // Per le operazioni che un adapter remoto non offre.
    _requireLocal: function(what) {
        if (this.adapter.kind !== this.LOCAL_ADAPTER_KIND) {
            throw new Error('NPU: ' + what + ' is only available on the local instance');
        }
    },

    // Dati della CONSOLE (per esempio l'allow-list), anche quando l'adapter e' remoto.
    _local: function() {
        return (this.adapter.kind === this.LOCAL_ADAPTER_KIND) ? this.adapter : new NPULocalAdapter();
    },

    // ---- istanza delle righe di log e dei batch (R8) ----
    // Il log sta sulla console: u_target_instance vuoto = istanza locale. Ogni
    // lettura delle righe dichiara di quale istanza sono, per non mescolarne due.
    _instanceId: function() {
        return (this.adapter.kind === this.LOCAL_ADAPTER_KIND) ? '' : '' + this.adapter.instanceId;
    },
    _whereInstance: function(gr, instanceId) {
        if (instanceId) { gr.addQuery('u_target_instance', instanceId); }
        else { gr.addNullQuery('u_target_instance'); }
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
    _fleet:       function() { return this._mod('fleet',      function(a, s) { return new NPUFleet(a, s); }); },
    _schedule:    function() { return this._mod('schedule',   function(a, s) { return new NPUSchedule(a, s); }); },
    _suite:       function() { return this._mod('suite',      function(a, s) { return new NPUSuite(a, s); }); },
    _preflight:   function() { return this._mod('preflight',  function(a, s) { return new NPUPreflight(a, s); }); },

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
    // Worker di POST /api/sn_cicd/app/batch/install (lancio remoto).
    CICD_BATCH_WORKER: 'CICDBatchInstallService$CICDBatchInstallWorker',
    // Worker di un'installazione schedulata e dei batch di App Manager (PG4).
    PLATFORM_BATCH_WORKER: 'BatchInstallWorker',
    QH_SUBJECT:      'sys.applifecycle.operation',
    // Un'operazione ancora Pending senza aggiornamenti da piu' di queste
    // ore e' considerata morta: la coda NowMQ scade dopo circa 3 giorni (spec v1
    // §4.6). Non la chiude nessun automatismo: Cancel queued puo' annullarne la
    // riga e inFlightApps non la conta piu' come installazione in corso.
    PENDING_STALE_HOURS: 72,
    // Finestra delle operazioni radice pending/running lette da
    // inFlightApps: un'operazione 'running' creata da piu' di 7 giorni e' ferma,
    // e la mostra la scheda della coda (blocked), non il Wizard.
    TRACKER_WINDOW_DAYS: 7,
    // Blocchi delle liste "IN" (come loadOps).
    IN_CHUNK: 400,

    // ---- helper comuni ----
    // sys_id presi dal client: solo 32 caratteri esadecimali (niente encoded query injection).
    // Token di scrittura condizionata (casRow, failRows, stato della sync): 13 cifre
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

    // Visita per livelli dei tracker sotto un insieme di radici:
    // una query per livello ("parent IN" a blocchi di IN_CHUNK), condivisa da
    // tutte le radici. opts:
    //   depth    — livelli da leggere;
    //   levelCap — nodi massimi per livello (somma dei blocchi); raggiunto il
    //              tetto il livello si ferma e truncated = true;
    //   onNode(node, rootId, level) — chiamata per ogni nodo dell'adapter (level da 0).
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
                var nodes = this.adapter.trackerChildren(frontier.slice(c, c + this.IN_CHUNK), opts.levelCap - levelCount);
                for (var k = 0; k < nodes.length; k++) {
                    levelCount++;
                    var childId = nodes[k].sysId;
                    var rootOf = owner['' + nodes[k].parent];
                    if (!rootOf || owner.hasOwnProperty(childId)) { continue; }
                    owner[childId] = rootOf;
                    next.push(childId);
                    opts.onNode(nodes[k], rootOf, level);
                }
                if (levelCount >= opts.levelCap) { full = true; truncated = true; }
            }
            frontier = next;
        }
        return { truncated: truncated, frontier: frontier };
    },

    // Valori di sys_execution_tracker.state letti da sys_choice (lingua en),
    // come lo sblocco manuale; i default sono quelli osservati su Brazil.
    // Solo scelte attive, in ordine di sequence; se i cinque valori
    // letti non sono distinti (o failed coincide con running/pending) si usano i
    // default: un valore sbagliato qui farebbe portare a Failed il tracker giusto
    // con lo stato sbagliato, o considerare "running" un'operazione finita.
    // Letti una volta per richiesta e condivisi fra i moduli (shared.states).
    _trackerStates: function() {
        if (this._shared.states) { return this._shared.states; }
        var DEF = { pending: '0', running: '1', successful: '2', failed: '3', cancelled: '4' };
        var v = { pending: DEF.pending, running: DEF.running, successful: DEF.successful, failed: DEF.failed, cancelled: DEF.cancelled };
        var choices = this.adapter.trackerStateChoices();
        var got = {};
        for (var i = 0; i < choices.length; i++) {
            var k = ('' + choices[i].label).toLowerCase();
            if (v.hasOwnProperty(k) && !got.hasOwnProperty(k)) { v[k] = '' + choices[i].value; got[k] = true; }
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

    // Operazione di install radice per un'app, creata da fromMs in poi
    // (sys_execution_tracker senza parent, type sys.applifecycle.operation, creata
    // alla POST CICD — verificato su Brazil Patch 2, detail_message "app=<sys_id>").
    // Unica ricerca condivisa da NPUInstallLog.findLaunch e da
    // NPUReconciler._ownsInstall.
    // 120 s di margine per gli orologi di nodi diversi. Restituisce
    // { available: false } se la tabella o i campi non esistono su questa release,
    // altrimenti { available: true, id: '<sys_id della piu' recente>' | '' }.
    _findRootOperation: function(appId, fromMs) {
        return this.adapter.rootOperation(this._sysId(appId), fromMs, this.QH_SUBJECT);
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
