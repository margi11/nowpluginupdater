/**
 * Now Plugin Updater — riparazione dello storico install-log (v1.4.0)
 * ---------------------------------------------------------------------------
 * PERCHE'
 * Fino alla v1.3.7 monitorBatches() leggeva 'completion_code' su
 * sys_progress_worker: un campo che NON esiste su quella tabella (il campo di
 * esito e' 'state_code'). Il ramo che rilevava l'errore non scattava mai, quindi
 * ogni worker con state='complete' veniva finalizzato come 'complete' anche
 * quando l'installazione era fallita (state_code='error') o non era stata
 * applicata (versione invariata).
 *
 * Risultato: righe storiche che dichiarano 'complete' un aggiornamento mai
 * avvenuto. Correggere il codice non basta — lo storico resta fuorviante, ed e'
 * proprio quello che un admin consulta per capire se un update e' passato.
 *
 * COSA FA
 * Rilegge le righe 'complete' e le riclassifica come 'failed' SOLO quando la
 * versione installata e' semanticamente INFERIORE al target.
 *
 * DUE CRITERI SCARTATI, entrambi misurati su un'istanza reale (1072 righe):
 *
 * 1) state_code del worker — NON utilizzabile. Su 725 righe con
 *    state_code='error', 723 avevano comunque raggiunto il target:
 *    l'installazione era riuscita. Il worker CICD chiude con state_code='error'
 *    anche in caso di successo.
 *
 * 2) uguaglianza stretta (cur === target) — NON utilizzabile. Darebbe 507
 *    "fallimenti", ma 503 di quelli hanno una versione SUPERIORE al target,
 *    perche' un batch successivo o la sync dello Store ha aggiornato ancora
 *    l'app. Quelle installazioni riuscirono.
 *
 * Con il confronto semantico i veri fallimenti risultano 4 su 1072.
 *
 * LIMITE DI DATA (2.0, F5)
 * Esamina solo le righe create PRIMA di CUTOFF. Il criterio di esito corretto
 * e' entrato con la v1.4.0: le righe successive sono state finalizzate dal
 * codice corretto e non vanno rigiudicate. Senza il limite, rieseguito su dati
 * 1.7.x, lo script potrebbe marcare 'failed' righe giuste (per esempio dopo il
 * rollback di un'app, quando la versione installata torna sotto il target).
 * CUTOFF = 2026-08-11 00:00:00 UTC (decisione 2026-12-21).
 *
 * COME SI USA
 *   1) Esegui cosi' com'e' (DRY_RUN = true): non scrive nulla, elenca solo cosa
 *      cambierebbe. Verifica l'output.
 *   2) Metti DRY_RUN = false e riesegui per applicare le correzioni.
 *      Il riepilogo conta le righe aggiornate e quelle il cui aggiornamento e'
 *      stato rifiutato (F7): con un rifiuto l'esito e' APPLICATO CON ERRORI.
 *
 * Scope: global. Da lanciare in Scripts - Background come admin.
 */
(function () {
    'use strict';

    // ---- Configurazione -----------------------------------------------------
    var DRY_RUN = true;   // <-- portare a false solo dopo aver letto l'output
    var LIMIT   = 5000;   // tetto di sicurezza sulle righe esaminate
    // 2.0 (F5) — solo righe create prima del fix del criterio di esito (v1.4.0). UTC.
    var CUTOFF  = '2026-08-11 00:00:00';

    // ---- Utility ------------------------------------------------------------
    // 2.0 (G1) — da Scripts - Background si vede solo l'output di gs.info: ogni
    // avviso passa anche da gs.info, oltre che da gs.warn (per il syslog).
    function warn(s) { gs.info(s); gs.warn(s); }

    // Confronto semantico di versione (-1, 0, 1). L'uguaglianza stretta non basta:
    // molte righe storiche hanno oggi una versione SUPERIORE al target, perche' un
    // batch successivo ha aggiornato ulteriormente l'app. Quelle installazioni
    // riuscirono. Solo actual < target indica un update non applicato.
    function cmpVer(a, b) {
        var pa = ('' + (a || '')).split(/[.\-]/), pb = ('' + (b || '')).split(/[.\-]/);
        var n = Math.max(pa.length, pb.length);
        for (var i = 0; i < n; i++) {
            var x = parseInt(pa[i], 10); if (isNaN(x)) { x = 0; }
            var y = parseInt(pb[i], 10); if (isNaN(y)) { y = 0; }
            if (x !== y) { return (x > y) ? 1 : -1; }
        }
        return 0;
    }

    function currentVersion(appSysId, cache) {
        if (!appSysId || !/^[0-9a-f]{32}$/i.test(appSysId)) { return null; }
        if (cache.hasOwnProperty(appSysId)) { return cache[appSysId]; }
        var app = new GlideRecord('sys_store_app');
        cache[appSysId] = app.get(appSysId) ? (app.getValue('version') || '') : null;
        return cache[appSysId];
    }

    function workerOutcome(pid) {
        if (!pid || !/^[0-9a-f]{32}$/i.test(pid)) { return null; }
        var w = new GlideRecord('sys_progress_worker');
        if (!w.get(pid)) { return null; }
        return {
            state: (w.getValue('state') || '').toLowerCase(),
            code:  (w.getValue('state_code') || '').toLowerCase(),
            error: w.getValue('error_message') || '',
            msg:   w.getValue('message') || ''
        };
    }

    // ---- Scansione ----------------------------------------------------------
    var verCache = {};
    var stats = { examined: 0, repaired: 0, alreadyOk: 0, unverifiable: 0, updated: 0, updateFailed: 0 };
    var changes = [];

    var gr = new GlideRecord('u_plugin_updater_install_log');
    gr.addQuery('u_status', 'complete');
    gr.addQuery('sys_created_on', '<', CUTOFF);   // 2.0 (F5)
    // v1.7.2 (F4) — ordine crescente: le righe da riparare (pre-1.4.0) sono le
    // piu' vecchie. Con orderByDesc il tetto prendeva le 5000 piu' recenti e
    // lasciava fuori proprio quelle.
    gr.orderBy('sys_created_on');
    gr.setLimit(LIMIT);
    gr.query();

    while (gr.next()) {
        stats.examined++;

        var appId  = gr.getValue('u_store_app_id');
        var target = gr.getValue('u_target_version') || '';
        var name   = gr.getValue('u_app_name') || '(unnamed)';
        var cur    = currentVersion(appId, verCache);

        // App non piu' presente (disinstallata o record rimosso): non giudicabile.
        // v1.7.1 (O9) — anche una versione installata VUOTA non e' giudicabile:
        // prima cmpVer('', target) la leggeva come 0.0.0 e la riga diventava 'failed'.
        if (cur === null || !('' + cur).trim()) {
            stats.unverifiable++;
            continue;
        }

        // Senza target non c'e' nulla da verificare.
        if (!target) { stats.alreadyOk++; continue; }

        // Unico criterio: la versione installata e' INFERIORE al target.
        // >= target significa installazione riuscita (eventualmente superata dopo).
        if (cmpVer(cur, target) >= 0) {
            stats.alreadyOk++;
            continue;
        }

        var w = workerOutcome(gr.getValue('u_progress_id'));

        // Motivo leggibile, coerente con _failMessage() dello Script Include.
        var reason = 'Install did not apply: still at ' + (cur || 'unknown') + ', below the target ' + target;
        // v1.7.2 (F6) — workerOutcome restituisce 'msg', non 'message'.
        var wm = ('' + ((w && (w.error || w.msg)) || '')).trim();
        if (wm && wm.toLowerCase().indexOf('executing queued operation') === -1) {
            reason += ' — ' + wm;
        }
        reason = reason.substring(0, 1000);

        var change = {
            sysId:  gr.getUniqueValue(),
            batch:  gr.getValue('u_session_id'),
            name:   name,
            target: target,
            actual: cur,
            code:   (w && w.code) || '-',
            reason: reason,
            refused: false
        };
        changes.push(change);

        if (!DRY_RUN) {
            gr.setValue('u_status', 'failed');
            gr.setValue('u_error_message', reason);
            // 2.0 (F7) — update() puo' essere rifiutato senza eccezione: si conta.
            if (gr.update()) { stats.updated++; } else { stats.updateFailed++; change.refused = true; }
        }
        stats.repaired++;
    }

    // ---- Report -------------------------------------------------------------
    gs.info('=========================================================');
    gs.info('[PluginUpdater repair] ' + (DRY_RUN ? 'DRY RUN — nessuna modifica scritta' :
            (stats.updateFailed ? 'APPLICATO CON ERRORI' : 'APPLICATO')) + ' | CUTOFF=' + CUTOFF + ' UTC');
    gs.info('[PluginUpdater repair] esaminate=' + stats.examined +
            ' da_correggere=' + stats.repaired +
            ' gia_corrette=' + stats.alreadyOk +
            ' non_verificabili=' + stats.unverifiable +
            (DRY_RUN ? '' : ' aggiornate=' + stats.updated + ' aggiornamenti_falliti=' + stats.updateFailed));
    gs.info('=========================================================');
    if (stats.examined >= LIMIT) {
        warn('[PluginUpdater repair] raggiunto il tetto di ' + LIMIT + ' righe: esaminate solo le piu\' vecchie. ' +
             'Alzare LIMIT e rieseguire per coprire le altre (le righe gia\' corrette restano nel risultato).');
    }
    if (stats.updateFailed) {
        warn('[PluginUpdater repair] ' + stats.updateFailed + ' aggiornamenti rifiutati: quelle righe restano \'complete\' ' +
             '(marcate UPDATE REFUSED nell\'elenco). Rieseguire dopo averne verificato la causa.');
    }

    for (var i = 0; i < changes.length; i++) {
        var c = changes[i];
        gs.info('[' + (i + 1) + '] ' + c.name +
                ' | batch=' + c.batch +
                ' | target=' + c.target + ' actual=' + c.actual +
                ' | state_code=' + c.code +
                (c.refused ? ' | UPDATE REFUSED' : '') +
                ' | ' + c.reason);
    }

    if (DRY_RUN && stats.repaired > 0) {
        gs.info('---------------------------------------------------------');
        gs.info('[PluginUpdater repair] Per applicare: DRY_RUN = false e rieseguire.');
    }
    if (stats.unverifiable > 0) {
        gs.info('[PluginUpdater repair] ' + stats.unverifiable +
                ' righe non verificabili (app non piu\' presente su sys_store_app): lasciate invariate.');
    }
})();
