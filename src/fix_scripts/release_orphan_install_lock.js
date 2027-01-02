/**
 * Now Plugin Updater — sblocco di una coda di installazione bloccata da lock orfani (v1.7.0, rivisto in v1.7.1)
 * ---------------------------------------------------------------------------
 * PERCHE'
 * La piattaforma esegue le operazioni di installazione (Application Manager, CICD,
 * Now Plugin Updater) da una coda NowMQ (subject sys.applifecycle.operation), una
 * alla volta. Ogni operazione prende dei lock di risorsa su sys_padlock con
 * lock_key = 'r*' + <sys_id del tracker radice>. Se il thread di
 * un'installazione muore a meta', quei padlock restano: ogni operazione in coda
 * viene ritentata circa una volta al secondo senza ottenerli, e tutte le
 * installazioni restano Queued per giorni.
 *
 * E' l'alternativa da Scripts - Background al pulsante "Release blocked
 * operation..." del Monitor: stesse verifiche, stesso effetto. Non dipende dallo
 * Script Include, quindi funziona anche se l'app non e' installata o la pagina
 * non si apre.
 *
 * COSA FA
 *   1. trova i padlock di operazione (lock_key 'r*') e ne valuta i proprietari;
 *      con TRACKER_ID vuoto li elenca tutti e sceglie da solo SOLO se c'e'
 *      esattamente un'operazione sbloccabile;
 *   2. verifica: radice di un'operazione di install, Running, albero di al massimo
 *      500 tracker, nessun tracker aggiornato entro STALE_HOURS, padlock piu'
 *      vecchi di STALE_HOURS;
 *   3. stampa il backup JSON dei record che cambiera' (e in APPLY lo salva anche
 *      come allegato sul tracker radice: se non riesce, non cambia nulla).
 *      L'allegato e' la copia autorevole: il JSON stampato nel log puo' essere
 *      troncato;
 *   4. in APPLY: porta a Failed i tracker Running/Pending dell'albero e cancella
 *      SOLO i padlock valutati al punto 2 (per sys_id); poi verifica e scrive la
 *      riga finale di log (con app e versione dell'operazione).
 *   2.0 (F13) — se la tabella u_plugin_updater_audit esiste, lascia la stessa
 *   traccia dello Script Include: una riga 'attempt' scritta PRIMA del backup e
 *   di ogni modifica (se non si salva, non cambia nulla), chiusa alla fine con
 *   l'esito (released / partial / error / refused). Senza la tabella (app non
 *   installata o versione < 2.0) lo dice nel log e prosegue.
 *   v1.7.1 — fail closed: prima del backup e prima della prima scrittura rilegge
 *   l'intero albero e si ferma senza toccare nulla se uno stato o un
 *   sys_updated_on e' cambiato; non cancella nessun padlock se un tracker non
 *   si e' potuto portare a Failed; rifiuta con 100 o piu' padlock da verificare.
 *
 * COSA NON FA, MAI
 *   Non tocca i messaggi NowMQ, i latch e gli altri padlock (lock_key vuota o
 *   diversa), i tracker fuori dall'albero, i trigger. Non termina transazioni e
 *   non riavvia nodi. Da script server non si puo' sapere se il thread e' vivo
 *   (v_cluster_transaction restituisce 0 righe): lo deve controllare l'admin.
 *
 * COME SI USA
 *   1) Esegui cosi' com'e' (MODE = 'DRY_RUN'): non scrive nulla, elenca i
 *      candidati, le verifiche, il backup e il piano.
 *   2) Apri System Diagnostics > Active Transactions (v_cluster_transaction_list.do)
 *      e controlla che non ci sia una transazione dell'installazione bloccata
 *      (stesso nodo, avviata all'ora indicata).
 *   3) Imposta MODE = 'APPLY' e CONFIRM_NO_ACTIVE_TX = true, lascia attivo
 *      "Record for rollback" e riesegui. Rieseguirlo dopo e' innocuo: se non c'e'
 *      piu' niente da sbloccare lo dice.
 *   Le installazioni in coda ripartono entro un paio di minuti; quella bloccata
 *   non si e' completata e va rilanciata.
 *
 * Scope: global. Da lanciare in Scripts - Background come admin. ES5.
 * Nota Rhino: i valori delle API Glide sono stringhe Java (convertirle con '' +
 * prima di usare metodi JS) e un array vuoto e' falsy (testare sempre .length).
 */
(function () {
    'use strict';

    // ---- Configurazione -----------------------------------------------------
    var MODE = 'DRY_RUN';              // 'DRY_RUN' | 'APPLY'
    var CONFIRM_NO_ACTIVE_TX = false;  // true solo dopo il controllo del punto 2
    var TRACKER_ID = '';               // vuoto = rilevamento automatico
    var STALE_HOURS = parseFloat(gs.getProperty('x_npu.stuck_op_hours', '6'));
    if (isNaN(STALE_HOURS)) { STALE_HOURS = 6; }
    if (STALE_HOURS < 1) { STALE_HOURS = 1; }

    var SUBJECT = 'sys.applifecycle.operation';
    var TREE_CAP = 500, TREE_DEPTH = 8, LOCK_CAP = 100;
    var APPLY = (MODE === 'APPLY');
    var P = '[PluginUpdater release] ';

    // ---- Utility ------------------------------------------------------------
    function log(s) { gs.info(P + s); }
    function stop(s) { log('STOP: ' + s + ' -> nessuna modifica eseguita.'); }
    function str(v) { return '' + (v === null || v === undefined ? '' : v); }
    // v1.7.2 (S7) — tracker portato a Failed da un rilascio (script o app).
    function ours(gr) { return str(gr.getValue('message')).indexOf('Marked Failed by Now Plugin Updater') === 0; }
    function ageHours(utc) {
        if (!utc) { return -1; }
        return (new GlideDateTime().getNumericValue() - new GlideDateTime(str(utc)).getNumericValue()) / 3600000;
    }
    function fmtH(h) { return (h < 1) ? (Math.max(0, Math.round(h * 60)) + ' min') : ((Math.round(h * 10) / 10) + ' h'); }

    function toObj(gr) {
        var o = { _table: str(gr.getTableName()) }, els = gr.getElements(), n = els.size ? els.size() : els.length;
        for (var i = 0; i < n; i++) {
            var el = els.get ? els.get(i) : els[i], name = str(el.getName()), v = gr.getValue(name);
            if (v !== null && v !== '') { o[name] = str(v); }
        }
        return o;
    }

    // Valori di sys_execution_tracker.state da sys_choice (lingua en).
    // v1.7.1 (F29): solo scelte attive, in ordine di sequence; se i cinque valori
    // non sono distinti (o failed coincide con running/pending) valgono i default.
    function trackerStates() {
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
            var k = str(c.getValue('label')).toLowerCase();
            if (v.hasOwnProperty(k) && !got.hasOwnProperty(k)) { v[k] = str(c.getValue('value')); got[k] = true; }
        }
        var seen = {}, n = 0;
        for (var d in v) { if (v.hasOwnProperty(d) && !seen.hasOwnProperty(v[d])) { seen[v[d]] = true; n++; } }
        if (n !== 5 || v.failed === v.running || v.failed === v.pending) {
            log('scelte di sys_execution_tracker.state incoerenti (' + JSON.stringify(v) + '): uso i default');
            return DEF;
        }
        return v;
    }

    function schemaMissing() {
        var need = {
            sys_padlock: ['resource_type', 'resource_id', 'lock_key'],
            sys_execution_tracker: ['state', 'parent', 'node', 'type', 'message', 'detail_message', 'percent_complete'],
            sys_nowmq_message: ['subject', 'state', 'attempt_count']
        }, miss = [];
        for (var t in need) {
            if (!need.hasOwnProperty(t)) { continue; }
            var g = new GlideRecord(t);
            if (!g.isValid()) { miss.push(t); continue; }
            for (var i = 0; i < need[t].length; i++) { if (!g.isValidField(need[t][i])) { miss.push(t + '.' + need[t][i]); } }
        }
        return miss;
    }

    // Albero dei tracker, un livello per query. truncated = non verificabile per intero.
    function opTree(rootId) {
        var root = new GlideRecord('sys_execution_tracker');
        if (!root.get(rootId)) { return null; }
        var nodes = [{ id: rootId, state: str(root.getValue('state')), updated: str(root.getValue('sys_updated_on')), ours: ours(root) }];
        var seen = {}, frontier = [rootId], truncated = false;
        seen[rootId] = true;
        for (var d = 0; d < TREE_DEPTH && frontier.length && !truncated; d++) {
            var g = new GlideRecord('sys_execution_tracker');
            g.addQuery('parent', 'IN', frontier.join(','));
            g.setLimit(TREE_CAP + 1);
            g.query();
            var next = [];
            while (g.next()) {
                var id = str(g.getUniqueValue());
                if (seen.hasOwnProperty(id)) { continue; }
                if (nodes.length >= TREE_CAP) { truncated = true; break; }
                seen[id] = true;
                nodes.push({ id: id, state: str(g.getValue('state')), updated: str(g.getValue('sys_updated_on')), ours: ours(g) });
                next.push(id);
            }
            frontier = next;
        }
        if (!truncated && frontier.length) {
            var more = new GlideRecord('sys_execution_tracker');
            more.addQuery('parent', 'IN', frontier.join(','));
            more.setLimit(1);
            more.query();
            truncated = more.hasNext();
        }
        var last = '';
        for (var i = 0; i < nodes.length; i++) { if (nodes[i].updated > last) { last = nodes[i].updated; } }
        return { root: root, nodes: nodes, last: last, truncated: truncated };
    }

    // v1.7.1 (F10) — l'albero e' ancora quello valutato? '' se invariato.
    function treeChanged(rootId, before) {
        var now = opTree(rootId);
        if (!now) { return 'il tracker radice non esiste piu\''; }
        if (now.truncated) { return 'l\'albero non e\' piu\' verificabile per intero'; }
        if (now.nodes.length !== before.nodes.length) { return 'numero di tracker cambiato (' + before.nodes.length + ' -> ' + now.nodes.length + ')'; }
        var was = {};
        for (var i = 0; i < before.nodes.length; i++) { was[before.nodes[i].id] = before.nodes[i]; }
        for (var j = 0; j < now.nodes.length; j++) {
            var n = now.nodes[j], o = was.hasOwnProperty(n.id) ? was[n.id] : null;
            if (!o) { return 'nuovo tracker ' + n.id; }
            if (o.state !== n.state || o.updated !== n.updated) { return 'tracker ' + n.id + ' cambiato dopo la verifica'; }
        }
        return '';
    }

    // Verifiche su un proprietario: restituisce { ok, reasons[], plan }
    function evaluate(rootId, st) {
        var key = 'r*' + rootId, res = { id: rootId, key: key, ok: false, reasons: [], locks: [], toFail: [], tree: null };
        // v1.7.1 (F11) — conteggio prima della lettura: oltre il tetto non si
        // verifica un sottoinsieme, si rifiuta.
        var lc = new GlideAggregate('sys_padlock');
        lc.addQuery('lock_key', key);
        lc.addAggregate('COUNT');
        lc.query();
        var lockCount = lc.next() ? (parseInt(lc.getAggregate('COUNT'), 10) || 0) : 0;
        if (lockCount >= LOCK_CAP) { res.reasons.push('troppi padlock da verificare (' + lockCount + ', limite ' + (LOCK_CAP - 1) + ')'); return res; }
        var p = new GlideRecord('sys_padlock');
        p.addQuery('lock_key', key);
        p.setLimit(LOCK_CAP);
        p.query();
        while (p.next()) { res.locks.push(toObj(p)); }
        if (!res.locks.length) { res.reasons.push('nessun padlock con lock_key ' + key + ': niente da sbloccare'); res.nothing = true; return res; }
        var tree = opTree(rootId);
        res.tree = tree;
        if (!tree) { res.reasons.push('tracker radice non trovato (proprietario mancante): sblocco manuale'); return res; }
        var root = tree.root, rs = str(root.getValue('state'));
        res.info = 'state=' + rs + ' ' + str(root.getValue('percent_complete')) + '% | node=' + str(root.getValue('node')) +
                   ' | ultimo aggiornamento albero=' + tree.last + ' UTC (' + fmtH(ageHours(tree.last)) + ' fa) | tracker=' + tree.nodes.length +
                   ' | ' + str(root.getValue('detail_message')).substring(0, 160);
        if (str(root.getValue('parent')).length) { res.reasons.push('il tracker non e\' la radice dell\'operazione'); }
        if (str(root.getValue('type')) !== SUBJECT) { res.reasons.push('il tracker non e\' un\'operazione di installazione (type=' + str(root.getValue('type')) + ')'); }
        if (rs !== st.running) { res.reasons.push('l\'operazione non e\' Running (state=' + rs + ')'); }
        if (tree.truncated) { res.reasons.push('albero troppo grande da verificare (oltre ' + TREE_CAP + ' tracker)'); }
        for (var i = 0; i < tree.nodes.length; i++) {
            // v1.7.2 (S7) — un tracker gia' portato a Failed da un rilascio interrotto
            // (di questo script o dell'app) non e' un segno di vita.
            if (tree.nodes[i].ours && tree.nodes[i].state === st.failed) { continue; }
            var a = ageHours(tree.nodes[i].updated);
            if (STALE_HOURS > a) { res.reasons.push('tracker ' + tree.nodes[i].id + ' aggiornato ' + fmtH(a) + ' fa: l\'installazione potrebbe essere viva'); }
            if (tree.nodes[i].state === st.running || tree.nodes[i].state === st.pending) { res.toFail.push(tree.nodes[i].id); }
        }
        for (var j = 0; j < res.locks.length; j++) {
            // 2.0 (F13) — lc2: lc e' gia' il conteggio dei padlock qui sopra.
            var lu = res.locks[j].sys_updated_on || '', lc2 = res.locks[j].sys_created_on || '';
            var la = ageHours(lu > lc2 ? lu : lc2);
            if (STALE_HOURS > la) { res.reasons.push('padlock ' + res.locks[j].sys_id + ' recente (' + fmtH(la) + ')'); }
        }
        res.ok = !res.reasons.length;
        return res;
    }

    // 2.0 (F13) — app e versione dell'operazione dal detail_message del tracker
    // radice ("operation=app_install, app=<sys_id>, version=1.2.3, ..."), con lo
    // stesso parsing di NPUBase._parseOpDetail; nome (scope) da sys_store_app.
    function opApp(root) {
        var dm = str(root.getValue('detail_message'));
        function pick(k) {
            var m = dm.match(new RegExp('(?:^|,)\\s*' + k + '=([^,]*)'));
            var v = m ? str(m[1]).trim() : '';
            return v === 'null' ? '' : v;
        }
        var appId = pick('app'), out = { appId: /^[0-9a-f]{32}$/i.test(appId) ? appId : '', version: pick('version'), label: '' };
        out.label = out.appId;
        if (out.appId) {
            var a = new GlideRecord('sys_store_app');
            if (a.get(out.appId)) { out.label = str(a.getValue('name')) + ' (' + str(a.getValue('scope')) + ')'; }
        }
        return out;
    }

    // 2.0 (F13) — traccia in u_plugin_updater_audit, come NPUQueueHealth._auditWrite.
    var AUDIT = 'u_plugin_updater_audit';
    var AUDIT_FIELDS = ['u_action', 'u_user', 'u_instance', 'u_tracker', 'u_app', 'u_app_version', 'u_locks',
                        'u_locks_released', 'u_backup_id', 'u_result', 'u_detail'];
    function auditAvailable() {
        var g = new GlideRecord(AUDIT);
        if (!g.isValid()) { return false; }
        for (var i = 0; i < AUDIT_FIELDS.length; i++) { if (!g.isValidField(AUDIT_FIELDS[i])) { return false; } }
        return true;
    }
    // aud.id vuoto: insert; altrimenti update. true se salvato. Non lancia mai.
    function auditWrite(aud, result, f) {
        if (!aud.on) { return false; }
        f = f || {};
        try {
            var g = new GlideRecord(AUDIT);
            if (aud.id) {
                if (!g.get(aud.id)) { return false; }
            } else {
                g.initialize();
                g.setValue('u_user', gs.getUserID());
                g.setValue('u_instance', str(gs.getProperty('instance_name', '')));
                g.setValue('u_tracker', aud.tracker);
            }
            g.setValue('u_action', 'release_operation');
            g.setValue('u_app', aud.app.substring(0, 255));
            g.setValue('u_app_version', aud.version.substring(0, 40));
            g.setValue('u_locks', aud.locks);
            g.setValue('u_locks_released', f.released || 0);
            g.setValue('u_backup_id', f.backup || aud.backup || '');
            g.setValue('u_result', result);
            g.setValue('u_detail', ('release_orphan_install_lock.js: ' + (f.detail || '')).substring(0, 1000));
            var sid = aud.id ? g.update() : g.insert();
            if (!sid) { return false; }
            aud.id = str(sid);
            return true;
        } catch (eW) {
            log('errore nella scrittura dell\'audit: ' + eW);
            return false;
        }
    }
    // Stop dopo la verifica: chiude (o crea, best effort) la riga di audit con l'esito.
    function stopAudit(aud, s, result, f) {
        stop(s);
        f = f || {};
        f.detail = f.detail || s;
        if (aud.on && !auditWrite(aud, result, f)) { log('riga di audit non salvata con l\'esito ' + result); }
    }

    // ---- 0. Ambiente --------------------------------------------------------
    log('=========================================================');
    log('MODE=' + MODE + ' | CONFIRM_NO_ACTIVE_TX=' + CONFIRM_NO_ACTIVE_TX + ' | STALE_HOURS=' + STALE_HOURS +
        ' | TRACKER_ID=' + (TRACKER_ID || '(automatico)') + ' | ora UTC=' + str(new GlideDateTime().getValue()));
    var miss = schemaMissing();
    if (miss.length) { stop('tabelle o campi attesi assenti su questa release: ' + miss.join(', ')); return; }
    var st = trackerStates();

    // ---- 1. Coda e padlock di operazione ------------------------------------
    var mq = new GlideAggregate('sys_nowmq_message');
    mq.addQuery('subject', SUBJECT);
    mq.addQuery('state', '!=', 'DELIVERED');
    mq.addAggregate('COUNT');
    mq.addAggregate('MAX', 'attempt_count');
    mq.query();
    var waiting = 0, maxAtt = 0;
    if (mq.next()) { waiting = parseInt(mq.getAggregate('COUNT'), 10) || 0; maxAtt = parseInt(mq.getAggregate('MAX', 'attempt_count'), 10) || 0; }
    log('coda ' + SUBJECT + ': ' + waiting + ' operazioni in attesa, tentativi massimi ' + maxAtt);

    var keys = [], seenKey = {};
    var pl = new GlideRecord('sys_padlock');
    pl.addQuery('lock_key', 'STARTSWITH', 'r*');
    pl.orderBy('sys_created_on');
    pl.setLimit(LOCK_CAP);
    pl.query();
    var plRows = 0;
    while (pl.next()) {
        plRows++;
        var k = str(pl.getValue('lock_key'));
        if (!seenKey.hasOwnProperty(k)) { seenKey[k] = true; keys.push(k); }
    }
    log('padlock di operazione (lock_key r*): ' + keys.length + ' proprietari' + (plRows >= LOCK_CAP ? ' (letti i primi ' + LOCK_CAP + ' padlock: potrebbero essercene altri)' : ''));

    // ---- 2. Valutazione dei proprietari -------------------------------------
    var target = null, candidates = 0;
    var ids = [];
    if (TRACKER_ID) {
        if (!/^[0-9a-f]{32}$/i.test(TRACKER_ID)) { stop('TRACKER_ID non e\' un sys_id'); return; }
        ids.push(TRACKER_ID);
    } else {
        for (var q = 0; q < keys.length; q++) { ids.push(keys[q].substring(2)); }
    }
    if (!ids.length) { log('nessun lock di operazione: la coda non e\' bloccata da lock orfani. Niente da fare.'); return; }
    for (var e = 0; e < ids.length; e++) {
        var r = evaluate(ids[e], st);
        log('---- proprietario ' + r.id + ' (lock_key ' + r.key + '): ' + (r.ok ? 'SBLOCCABILE' : 'non sbloccabile'));
        if (r.info) { log('     ' + r.info); }
        log('     padlock: ' + r.locks.length + ' | tracker da portare a Failed: ' + r.toFail.length);
        for (var m = 0; m < r.reasons.length; m++) { log('     - ' + r.reasons[m]); }
        if (r.ok) { candidates++; target = r; }
        if (TRACKER_ID && r.nothing) { log('Niente da sbloccare per ' + TRACKER_ID + ' (forse gia\' sbloccato).'); return; }
    }
    if (!candidates) { log('Nessuna operazione sbloccabile con le verifiche attuali. Niente da fare.'); return; }
    if (candidates > 1) { stop(candidates + ' operazioni sbloccabili: imposta TRACKER_ID per sceglierne una'); return; }

    // ---- 3. Backup ----------------------------------------------------------
    var trackers = [];
    for (var b = 0; b < target.toFail.length; b++) {
        var tg = new GlideRecord('sys_execution_tracker');
        if (tg.get(target.toFail[b])) { trackers.push(toObj(tg)); }
    }
    var now = str(new GlideDateTime().getValue()), user = str(gs.getUserName());
    var backup = { _note: 'Now Plugin Updater - release_orphan_install_lock.js backup. trackers_to_fail are shown with their state before the change; padlocks_to_delete are the sys_padlock records to delete.',
                   taken_utc: now, by: user, threshold_hours: STALE_HOURS, root: target.id, lock_key: target.key,
                   trackers_to_fail: trackers, padlocks_to_delete: target.locks };
    var json = JSON.stringify(backup);
    var fileName = 'npu_release_backup_' + now.replace(/[^0-9]/g, '') + '.json';
    log('BEGIN BACKUP (' + json.length + ' caratteri)');
    gs.info(json);
    log('END BACKUP');
    if (!APPLY) {
        log('Il JSON qui sopra puo\' essere troncato dal log: in APPLY la copia autorevole del backup e\' l\'allegato ' +
            'npu_release_backup_<ora UTC>.json salvato sul tracker radice ' + target.id + ' prima di ogni modifica.');
    }

    // ---- 4. Piano / esecuzione ----------------------------------------------
    var app = opApp(target.tree.root);
    log('PIANO: app ' + (app.label || '(sconosciuta)') + ' versione ' + (app.version || '(sconosciuta)') + ' | ' +
        target.toFail.length + ' tracker -> Failed; ' + target.locks.length + ' padlock con lock_key ' + target.key + ' da cancellare');
    if (!APPLY) { log('DRY_RUN completato. Nessuna modifica. Per applicare: MODE = \'APPLY\' e CONFIRM_NO_ACTIVE_TX = true.'); return; }
    if (!CONFIRM_NO_ACTIVE_TX) { stop('CONFIRM_NO_ACTIVE_TX non e\' true: controlla prima Active Transactions'); return; }

    var aud = { id: '', on: auditAvailable(), app: app.label, version: app.version, tracker: target.id, locks: target.locks.length, backup: '' };
    if (!aud.on) { log('audit: tabella ' + AUDIT + ' non presente su questa istanza (app non installata o < 2.0): nessuna riga di audit, resta solo questo log.'); }

    // v1.7.1 (F10) — prima di qualsiasi scrittura l'albero deve essere identico a
    // quello valutato (stato e sys_updated_on di ogni tracker).
    var ch = treeChanged(target.id, target.tree);
    if (ch) { stopAudit(aud, 'l\'operazione e\' cambiata durante la verifica (' + ch + '): l\'installazione potrebbe essere viva', 'refused'); return; }

    // 2.0 (F13) — la riga 'attempt' prima del backup e di ogni modifica: se non si
    // salva, non si procede (come lo Script Include).
    if (aud.on && !auditWrite(aud, 'attempt', { detail: 'release started by ' + user })) {
        stop('riga di audit non salvata in ' + AUDIT);
        return;
    }

    var attId = '';
    try { attId = str(new GlideSysAttachment().write(target.tree.root, fileName, 'application/json', json)); } catch (eA) { log('errore backup: ' + eA); }
    if (!/^[0-9a-f]{32}$/i.test(attId)) { stopAudit(aud, 'backup non salvato come allegato', 'refused'); return; }
    aud.backup = attId;
    log('backup salvato: ' + fileName + ' (sys_attachment ' + attId + ') sul tracker ' + target.id +
        ': e\' la copia autorevole del backup (il JSON stampato sopra puo\' essere troncato dal log).');

    var note = ('Marked Failed by Now Plugin Updater release_orphan_install_lock.js (' + user + ', ' + now + ' UTC): no progress since ' +
                target.tree.last + ' UTC and its resource locks were blocking the install queue. Backup: ' + fileName + ' on this tracker.').substring(0, 4000);
    // Seconda verifica, subito prima della prima scrittura sui tracker.
    ch = treeChanged(target.id, target.tree);
    if (ch) { stopAudit(aud, 'l\'operazione e\' cambiata dopo il backup (' + ch + '); il backup ' + fileName + ' resta sul tracker', 'refused'); return; }

    // Dentro il ciclo si controlla solo lo stato: portare a Failed un tracker puo'
    // far aggiornare gli altri dalla piattaforma (effetto di questa scrittura).
    // v1.7.2 (S7) — prima le foglie, la radice per ultima (come lo Script Include):
    // un'interruzione lascia la radice Running e il rilascio si puo' ripetere. Un
    // figlio chiuso da solo (Successful/Cancelled) si salta.
    var failed = 0, failErr = 0, settled = 0;
    var order = target.toFail.slice().reverse();
    for (var f = 0; f < order.length && !failErr; f++) {
        var u = new GlideRecord('sys_execution_tracker');
        if (!u.get(order[f])) { failErr++; break; }
        var s = str(u.getValue('state'));
        if (s === st.failed) { failed++; continue; }
        if (order[f] !== target.id && (s === st.successful || s === st.cancelled)) { settled++; continue; }
        if (s !== st.running && s !== st.pending) { failErr++; break; }
        u.setValue('state', st.failed);
        u.setValue('message', note);
        if (u.update()) { failed++; } else { failErr++; }
    }
    if (failErr) {
        stopAudit(aud, failed + ' tracker a Failed, poi un tracker e\' cambiato o non si e\' potuto aggiornare: NESSUN padlock cancellato, ' +
                  'radice non toccata (va per ultima): si puo\' rieseguire. Backup ' + fileName, 'error');
        return;
    }
    // v1.7.1 (F10) — solo i padlock valutati, per sys_id, e solo se invariati.
    var del = 0, delErr = 0, gone = 0;
    for (var dl = 0; dl < target.locks.length; dl++) {
        var lk = target.locks[dl], dp = new GlideRecord('sys_padlock');
        if (!dp.get(lk.sys_id)) { gone++; continue; }
        if (str(dp.getValue('lock_key')) !== target.key || str(dp.getValue('sys_updated_on')) !== (lk.sys_updated_on || '')) { delErr++; continue; }
        dp.setWorkflow(false);
        if (dp.deleteRecord()) { del++; } else { delErr++; }
    }

    var left = new GlideAggregate('sys_padlock');
    left.addQuery('lock_key', target.key);
    left.addAggregate('COUNT');
    left.query();
    var nLeft = left.next() ? (parseInt(left.getAggregate('COUNT'), 10) || 0) : 0;

    var clean = (nLeft === 0 && !delErr);
    var result = clean ? 'released' : 'partial';
    var summary = 'trackersFailed=' + failed + '/' + target.toFail.length + ' locksDeleted=' + del + '/' + target.locks.length +
                  ' locksAlreadyGone=' + gone + ' lockErrors=' + delErr + ' locksLeft=' + nLeft;
    if (aud.on && !auditWrite(aud, result, { released: del, detail: summary })) { log('riga di audit ' + aud.id + ' non aggiornata con l\'esito ' + result); }
    gs.info('[PluginUpdater] release_orphan_install_lock tracker=' + target.id + ' by=' + user + ' app=' + (app.label || '(unknown)') +
            ' version=' + (app.version || '(unknown)') + ' ' + summary + ' backup=sys_attachment:' + attId + ' audit=' + (aud.id || 'none'));
    log('=========================================================');
    log((clean ? 'APPLICATO' : 'APPLICATO CON ERRORI') + ': tracker a Failed ' + failed + '/' + target.toFail.length +
        ' (errori ' + failErr + ') | padlock cancellati ' + del + '/' + target.locks.length + ' (gia\' rilasciati ' + gone + ', errori ' + delErr + ') | residui ' + nLeft);
    log('Le installazioni in coda dovrebbero ripartire entro un paio di minuti; quella bloccata va rilanciata.');
})();
