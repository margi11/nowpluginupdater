/*
 * Now Plugin Updater 2.0 — NPUSchedule: native installation schedules (create, attach, move, cancel, list, monitor)
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1, SC1-SC5). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 *
 * Contratto (spec §7.3, decisioni A e H):
 *  - locale: la schedulazione la crea e la cancella il BROWSER (wrapper REST di App
 *    Manager, sessione admin); il server prepara le righe, il payload e verifica
 *    leggendo le tabelle native. Remoto: tutte le chiamate le fa il server.
 *  - le righe nascono 'scheduled'; quando il piano di installazione esiste passano
 *    a 'queued' con u_remote_plan e le giudica il monitor (piano + versione installata).
 *  - il nome della schedulazione contiene la chiave del batch: la piattaforma lo da'
 *    al piano e lo conserva nella copia di retry_next_day ("Rescheduled : <nome>"),
 *    che invece perde additional_args.
 */
var NPUSchedule = Class.create();
NPUSchedule.prototype = Object.extendsObject(NPUBase, {

    NAME_PREFIX:    'Now Plugin Updater ',
    COPY_PREFIX:    'Rescheduled : ',
    STRATEGIES:     { stop: true, retry_next_day: true },
    MIN_LEAD_MS:    300000,     // orario minimo: fra 5 minuti
    ATTACH_WAIT_MS: 600000,     // riga senza schedulazione: attesa prima di cercarla
    GRACE_MS:       7200000,    // oltre l'orario, senza piano ne' evento: non e' partita
    COPY_GAP_MS:    82800000,   // la copia parte almeno 23 h dopo l'originale
    TZ_SPAN_MS:     50400000,   // 14 h: il massimo scarto di un fuso orario da UTC
    CREATE_TRIES:   3,
    REMOTE_NEAR_MS: 300000,     // remoto lontano dall'orario: un controllo ogni 30 minuti
    DEFERRED_PREFIX: 'Deferred by the platform (instance busy): next attempt at ',

    _remote: function() { return !!this._instanceId(); },
    _nameOf: function(batchKey) { return this.NAME_PREFIX + batchKey; },
    _ms: function(utc) { return utc ? new GlideDateTime(utc).getNumericValue() : 0; },
    _now: function() { return new GlideDateTime().getNumericValue(); },
    _utc: function(ms) { var d = new GlideDateTime(); d.setNumericValue(ms); return '' + d.getValue(); },

    // '' se l'orario (UTC, 'YYYY-MM-DD HH:MM:SS') e la strategia sono validi.
    _problem: function(start, strategy) {
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test('' + start)) { return 'The start time must be a UTC date and time (YYYY-MM-DD HH:MM:SS).'; }
        if (!this.STRATEGIES.hasOwnProperty(strategy)) { return 'Unknown failure strategy.'; }
        if (this._ms(start) - this._now() < this.MIN_LEAD_MS) { return 'The start time must be at least 5 minutes from now.'; }
        return '';
    },

    // ---- creazione ---------------------------------------------------------
    // Locale: data { batch, total, rows, skipped, payload }: il browser invia il
    // payload e poi chiama attach. Remoto: la schedulazione viene creata qui.
    // opts (opzionale): { preflight, relaunchOf } passati a NPUInstallLog.createBatch.
    create: function(apps, start, strategy, opts) {
        strategy = '' + (strategy || 'stop');
        var why = this._problem(start, strategy);
        if (why) { return this._err('bad_request', why, { skipped: [] }); }
        var res = this._log().createBatch(apps, '', { start: '' + start }, opts);
        if (!res.ok) { return res; }
        var batch = res.data.batch, payload = null, known = null;
        try {
            payload = this._payload(batch, start, strategy);
            if (this._remote()) { known = this._knownSchedules(); }
        } catch (e) {
            // Non e' partito nulla: le righe si chiudono subito, non dopo l'attesa del monitor.
            var why2 = 'The schedule was not created: ' + e;
            this._refuse(batch, why2);
            return this._err('error', why2);
        }
        if (!this._remote()) { res.data.payload = payload; return res; }
        var made = this._createRemote(batch, payload, start, known);
        if (!made.ok) { return made; }
        res.data.scheduleId = made.data.scheduleId;
        res.data.confirmed = made.data.confirmed;
        return res;
    },

    _rows: function(batch) { return this._log().activeRows(batch, 'scheduled'); },

    // Corpo di create_schedule. start_time e' letto nel fuso di chi chiama: in
    // locale il browser ha la stessa sessione, in remoto si corregge dopo (decisione H).
    _payload: function(batch, start, strategy) {
        var rows = this._rows(batch), apps = [], scopes = [], versions = [], i;
        var full = [];
        for (i = 0; i < rows.length; i++) {
            var g = new GlideRecord(this.LOG_TABLE);
            if (!g.get(rows[i].id)) { continue; }
            full.push({ name: '' + g.getValue('u_app_name'), scope: '' + g.getValue('u_app_scope'), id: rows[i].appId, version: rows[i].target });
            scopes.push('' + g.getValue('u_app_scope'));
            versions.push(rows[i].target);
        }
        var deps = {};
        var found = full.length ? this.adapter.appVersions(scopes, versions, 5000) : [];
        for (i = 0; i < found.length; i++) { deps[found[i].scope + '@' + found[i].version] = '' + (found[i].dependencies || ''); }
        for (i = 0; i < full.length; i++) {
            var a = full[i];
            apps.push({ name: a.name, scope: a.scope, source_app_id: a.id, version: a.version, is_store_app: true,
                        is_plugin: false, load_demo_data: false, dependencies: deps[a.scope + '@' + a.version] || '' });
        }
        var startTime = this._remote() ? '' + start : '' + new GlideDateTime('' + start).getDisplayValueInternal();
        return {
            name: this._nameOf(batch), start_time: startTime, failure_strategy: strategy, load_demo_data: false,
            additional_args: { installPlanNotes: 'Scheduled by ' + gs.getUserName() + ' from ' +
                               gs.getProperty('instance_name', 'the console') + ' via Now Plugin Updater' },
            list_of_apps: apps
        };
    },

    // Decisione H: il target legge start_time nel fuso dell'utente di servizio, che si
    // conosce solo dalla risposta. Nessun invio deve poter cadere nel passato: se l'ora
    // chiesta dista meno di TZ_SPAN_MS, il primo invio e' spostato avanti di altrettanto;
    // dallo scarto restituito si ricrea con il valore corretto (fino a CREATE_TRIES
    // invii: l'ora legale puo' cambiare lo scarto). Esito incerto (nessuna risposta): le
    // righe restano senza schedulazione e le risolve il monitor.
    _createRemote: function(batch, payload, start, known) {
        var want = this._ms(start), made = null;
        var sent = (want - this._now() > this.TZ_SPAN_MS) ? '' + start : this._utc(want + this.TZ_SPAN_MS);
        var shifted = sent !== '' + start;
        for (var attempt = 0; attempt < this.CREATE_TRIES; attempt++) {
            payload.start_time = sent;
            made = this.adapter.createSchedule(payload);
            if (!made.ok) {
                // Invio di prova (orario spostato): il monitor non puo' riconoscerlo per orario.
                if (made.unknown && shifted && attempt === 0) {
                    var lost = 'The answer of the remote instance was lost. ' + (this._dropStray(batch, known)
                        ? 'The schedule it had created was removed: schedule again.'
                        : 'A schedule with a wrong start time may exist on the remote instance: check Application Manager there and delete it before scheduling again.');
                    this._refuse(batch, lost);
                    return this._err('error', lost);
                }
                if (made.unknown) { return this._ok({ scheduleId: '', confirmed: false }); }
                this._refuse(batch, 'The schedule was not created on the remote instance. ' + made.error);
                return this._err('error', made.error);
            }
            if (this._ms(made.start) === want) {
                this._save(batch, made.id, start);
                return this._ok({ scheduleId: made.id, confirmed: true });
            }
            try { this._drop(made.id); }
            catch (e) {
                // La schedulazione di prova resta sul target: il batch la tiene, con la sua ora vera.
                this._save(batch, made.id, made.start);
                return this._err('error', 'A schedule for ' + made.start + ' UTC was created on the remote instance and could not be deleted (' +
                                          e + '). Cancel or reschedule it from the Monitor.');
            }
            sent = this._utc(want - (this._ms(made.start) - this._ms(sent)));
        }
        var msg = 'The remote instance did not accept the requested start time.';
        this._close(this._rows(batch), 'failed', msg);
        return this._err('error', msg);
    },

    // Id delle schedulazioni che il target ha gia' prima del primo invio.
    _knownSchedules: function() {
        var map = this.adapter.scheduleList(), out = {};
        for (var k in map) { if (map.hasOwnProperty(k)) { out[map[k].scheduleId] = true; } }
        return out;
    },

    // Nessuna schedulazione e' stata creata: righe 'failed' senza rileggere il target,
    // che dopo un errore di trasporto non risponde piu' in questa richiesta.
    _refuse: function(batch, message) {
        var rows = this._rows(batch), rec = this._reconciler(), log = this._log(), touched = {};
        for (var i = 0; i < rows.length; i++) {
            if (log.casRow(rows[i], rec._finalSet('failed', message))) { touched[rows[i].batch] = true; }
        }
        log.refreshBatches(touched);
    },

    // Risposta persa su un invio di prova: la schedulazione, se esiste, ha l'ora sbagliata.
    // true = trovata (nuova, con tutte le app del batch alla versione chiesta) e cancellata.
    _dropStray: function(batch, known) {
        try {
            var id = this._sharedId(this._rows(batch), this.adapter.scheduleList());
            if (!id || known.hasOwnProperty(id)) { return false; }
            this._drop(id);
            return true;
        } catch (e) {
            gs.warn('[PluginUpdater] the schedule of batch ' + batch + ' could not be searched or deleted: ' + e);
            return false;
        }
    },

    // Cancella la schedulazione remota e il suo evento, che delete_schedule lascia.
    _drop: function(scheduleId) {
        this.adapter.deleteSchedule(scheduleId);
        this._dropEvents(scheduleId);
    },

    _dropEvents: function(scheduleId) {
        if (!scheduleId) { return; }
        try {
            var ev = this.adapter.scheduleEvents(scheduleId);
            for (var i = 0; i < ev.length; i++) { if (ev[i].state === 'ready') { this.adapter.deleteEvent(ev[i].id); } }
        } catch (e) {
            gs.warn('[PluginUpdater] the event of schedule ' + scheduleId + ' could not be deleted: ' + e);
        }
    },

    // ---- righe e record del batch -----------------------------------------
    // u_schedule sulle righe e sul batch; start ('' = invariato) sul batch.
    _save: function(batch, scheduleId, start) {
        var rows = this._rows(batch), log = this._log();
        for (var i = 0; i < rows.length; i++) { log.casRow(rows[i], { u_schedule: scheduleId }); }
        this._saveBatch(batch, scheduleId, start);
    },

    _batchRecord: function(batch) {
        var b = new GlideRecord(this.BATCH_TABLE);
        b.addQuery('u_batch_id', batch);
        b.setLimit(1);
        b.query();
        return b.next() ? b : null;
    },

    _saveBatch: function(batch, scheduleId, start) {
        var b = this._batchRecord(batch);
        if (!b) { return; }
        if (scheduleId !== null) { b.setValue('u_schedule', scheduleId); }
        if (start) { b.setValue('u_schedule_start', start); }
        b.update();
    },

    // Chiude righe 'scheduled'. L'arbitro resta la versione installata.
    _close: function(rows, status, message) {
        if (!rows.length) { return; }
        var rec = this._reconciler(), log = this._log(), touched = {};
        var cache = rec.loadVersions(log.appIdsOf(rows));
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i], v = rec.verify(r.appId, r.target, cache);
            var done = !!r.target && v.matches;
            var set = done ? rec._finalSet('complete', '') : rec._finalSet(status, message);
            if (log.casRow(r, set)) { touched[r.batch] = true; }
        }
        log.refreshBatches(touched);
    },

    // ---- aggancio, spostamento, annullo ------------------------------------
    _guardBatch: function(batch) {
        if (!batch) { return this._err('bad_request', 'batch required'); }
        if (this._log().otherInstanceBatch(batch)) { return this._err('bad_request', 'This batch belongs to another instance.'); }
        if (!this._rows(batch).length) { return this._err('conflict', 'This batch has no scheduled application any more.'); }
        return null;
    },

    // Locale: il browser ha creato la schedulazione. Si accetta solo se il nome e
    // gli item sono quelli del batch. previousId: quella sostituita da un
    // reschedule, di cui resta l'evento.
    attach: function(batch, scheduleId, previousId) {
        var bad = this._guardBatch(batch);
        if (bad) { return bad; }
        if (this._remote()) { return this._err('bad_request', 'Remote schedules are attached by the server.'); }
        var id = this._sysId(scheduleId);
        var rec = id ? this.adapter.scheduleRecord(id) : null;
        if (!rec || !rec.active) { return this._err('not_found', 'The schedule was not found.'); }
        if (rec.name !== this._nameOf(batch)) { return this._err('bad_request', 'This schedule does not belong to the batch.'); }
        if (!this._sameItems(this._rows(batch), this.adapter.scheduleItems(id))) {
            return this._err('conflict', 'The applications of the schedule are not those of the batch.');
        }
        this._save(batch, id, rec.start);
        var old = this._sysId(previousId);
        if (old && old !== id && !this.adapter.scheduleRecord(old)) { this._dropEvents(old); }
        return this._ok({ scheduleId: id, start: rec.start });
    },

    _sameItems: function(rows, items) {
        var have = {};
        for (var i = 0; i < items.length; i++) { have[items[i].appId + '@' + items[i].version] = true; }
        for (var j = 0; j < rows.length; j++) { if (!have.hasOwnProperty(rows[j].appId + '@' + rows[j].target)) { return false; } }
        return items.length === rows.length;
    },

    // SC3: modificare = cancellare e ricreare (nuovo id). Le righe perdono prima il
    // riferimento, cosi' il monitor non scambia la cancellazione per un annullo.
    reschedule: function(batch, start, strategy) {
        strategy = '' + (strategy || 'stop');
        var bad = this._guardBatch(batch);
        if (bad) { return bad; }
        var why = this._problem(start, strategy);
        if (why) { return this._err('bad_request', why); }
        if (this._plan(batch)) { return this._err('conflict', 'This schedule has already started.'); }
        var rows = this._rows(batch), old = rows[0].schedule, log = this._log(), now = new GlideDateTime();
        var b = this._batchRecord(batch), previousStart = b ? '' + (b.getValue('u_schedule_start') || '') : '';
        // Payload ed elenco delle schedulazioni si leggono prima di toccare righe e vecchia
        // schedulazione: se una lettura sul target non riesce, tutto resta com'era.
        var payload = this._payload(batch, start, strategy), known = this._remote() ? this._knownSchedules() : null;
        for (var i = 0; i < rows.length; i++) { log.casRow(rows[i], { u_schedule: '', u_started_at: now, u_error_message: '' }); }
        this._saveBatch(batch, '', '' + start);
        if (old && this._remote()) {
            // Se la delete fallisce la vecchia schedulazione resta attiva: si torna com'era.
            try { this._drop(old); }
            catch (e) { this._save(batch, old, previousStart); throw e; }
        }
        if (!this._remote()) { return this._ok({ previousId: old, payload: payload }); }
        return this._createRemote(batch, payload, start, known);
    },

    // Locale: il browser cancella prima la schedulazione. Remoto: la cancella il server.
    cancel: function(batch) {
        var bad = this._guardBatch(batch);
        if (bad) { return bad; }
        if (this._plan(batch)) { return this._err('conflict', 'This schedule has already started.'); }
        var rows = this._rows(batch), id = rows[0].schedule;
        if (id && this._remote()) { this._drop(id); }
        if (id && !this._remote()) {
            var rec = this.adapter.scheduleRecord(id);
            if (rec && rec.active) { return this._err('conflict', 'Delete the schedule in Application Manager first.'); }
            this._dropEvents(id);
        }
        this._close(rows, 'cancelled', 'Cancelled by ' + gs.getUserName() + ' before the schedule started');
        return this._ok({ cancelled: rows.length });
    },

    // ---- elenco (SC3): anche le schedulazioni esterne, in sola lettura ------
    list: function() {
        var mine = {}, rows = this._log().activeRows('', 'scheduled'), i;
        for (i = 0; i < rows.length; i++) { if (rows[i].schedule) { mine[rows[i].schedule] = rows[i].batch; } }
        var out = [], byId = {};
        if (!this._remote()) {
            var all = this.adapter.activeSchedules(200);
            for (i = 0; i < all.length; i++) {
                var s = all[i];
                out.push({ id: s.id, name: s.name, start: s.start, apps: this.adapter.scheduleItems(s.id).length,
                           batch: mine.hasOwnProperty(s.id) ? mine[s.id] : '' });
            }
        } else {
            // get_all_schedules non da' il nome e tiene una sola voce per app.
            var map = this.adapter.scheduleList();
            for (var appId in map) {
                if (!map.hasOwnProperty(appId)) { continue; }
                var sid = map[appId].scheduleId;
                if (!byId.hasOwnProperty(sid)) {
                    byId[sid] = { id: sid, name: '', start: map[appId].start, apps: 0, batch: mine.hasOwnProperty(sid) ? mine[sid] : '' };
                    out.push(byId[sid]);
                }
                byId[sid].apps++;
            }
        }
        // start locale = UTC; remoto = come lo mostra il target al suo utente.
        // startUtc: per le schedulazioni NPU sempre quello del batch.
        for (i = 0; i < out.length; i++) {
            var b = out[i].batch ? this._batchRecord(out[i].batch) : null;
            out[i].startUtc = b ? '' + (b.getValue('u_schedule_start') || '') : (this._remote() ? '' : out[i].start);
        }
        return this._ok({ schedules: out, startIsUtc: !this._remote() });
    },

    // Solo locale: App Manager legge e scrive gli orari nel fuso di chi chiama, il
    // browser lavora in UTC. Si passa `utc` oppure `local` (formato dell'utente).
    times: function(utc, local) {
        utc = '' + (utc || ''); local = '' + (local || '');
        var iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
        var d;
        if (iso.test(utc)) {
            d = new GlideDateTime(utc);
            return this._ok({ utc: utc, local: '' + d.getDisplayValueInternal() });
        }
        if (!local) { return this._err('bad_request', 'A UTC or local date and time is required.'); }
        d = new GlideDateTime();
        if (iso.test(local)) { d.setDisplayValueInternal(local); } else { d.setDisplayValue(local); }
        var value = '' + (d.getValue() || '');
        if (!value) { return this._err('bad_request', 'The date and time could not be read.'); }
        return this._ok({ utc: value, local: local });
    },

    nextSlot: function(count) {
        if (!this._remote()) { return this._err('bad_request', 'The browser asks Application Manager for local slots.'); }
        var n = Math.max(1, Math.min(1000, parseInt(count, 10) || 1));
        return this._ok({ nextSlot: this.adapter.nextSlot(n) });
    },

    // ---- monitor ------------------------------------------------------------
    // Una passata sulle righe 'scheduled' dell'istanza dell'adapter. batchFilter
    // ('' = tutte); everyTime salta il diradamento remoto (Refresh now).
    pass: function(batchFilter, everyTime) {
        var rows = this._log().activeRows(batchFilter, 'scheduled');
        var groups = {}, order = [], i;
        for (i = 0; i < rows.length; i++) {
            if (!groups.hasOwnProperty(rows[i].batch)) { groups[rows[i].batch] = []; order.push(rows[i].batch); }
            groups[rows[i].batch].push(rows[i]);
        }
        var map = null, self = this;
        function remoteList() { if (map === null) { map = self.adapter.scheduleList(); } return map; }
        for (i = 0; i < order.length; i++) {
            try { this._passBatch(order[i], groups[order[i]], remoteList, !!everyTime || !!batchFilter); }
            catch (e) {
                if (e.npuRemoteCode) { throw e; }
                gs.warn('[PluginUpdater] schedule check of batch ' + order[i] + ' failed: ' + e);
            }
        }
    },

    _plan: function(batch) { return this.adapter.planByName(this._nameOf(batch)); },

    _passBatch: function(batch, rows, remoteList, everyTime) {
        var now = this._now(), b = this._batchRecord(batch);
        var start = this._ms(b ? b.getValue('u_schedule_start') : '');
        if (this._remote() && !everyTime && start - now > this.REMOTE_NEAR_MS && new GlideDateTime().getNumericValue() % 1800000 >= 60000) { return; }

        var plan = this._plan(batch);
        if (plan) { this._launched(rows, plan.id); return; }

        var id = rows[0].schedule;
        if (!id) { this._adopt(batch, rows, start, remoteList); return; }
        if (this._remote()) { this._passRemote(batch, rows, id, start, now, remoteList()); }
        else { this._passLocal(batch, rows, id, start, now); }
    },

    // Il piano esiste: le righe entrano nel giro normale del monitor.
    _launched: function(rows, planId) {
        var log = this._log(), now = new GlideDateTime(), touched = {};
        for (var i = 0; i < rows.length; i++) {
            if (log.casRow(rows[i], { u_status: 'queued', u_remote_plan: planId, u_started_at: now, u_error_message: '' })) { touched[rows[i].batch] = true; }
        }
        log.refreshBatches(touched);
    },

    // Riga senza schedulazione (browser chiuso, risposta persa): dopo l'attesa si
    // cerca per nome (locale) o per app, versione e orario dell'evento (remoto).
    _adopt: function(batch, rows, start, remoteList) {
        if (this._now() - this._ms(rows[0].started) < this.ATTACH_WAIT_MS) { return; }
        var found = '';
        if (this._remote()) {
            var other = this._sharedId(rows, remoteList());
            if (other && Math.abs(this._eventTime(other) - start) <= 120000) { found = other; }
        } else {
            var rec = this.adapter.scheduleByName(this._nameOf(batch));
            if (rec) { found = rec.id; start = this._ms(rec.start); }
        }
        if (found) { this._save(batch, found, this._utc(start)); return; }
        this._close(rows, 'failed', 'The schedule could not be confirmed: it was not found on the instance.');
    },

    // L'unico id di schedulazione che contiene tutte le app del batch alla versione
    // richiesta, o ''.
    _sharedId: function(rows, map) {
        var id = '';
        for (var i = 0; i < rows.length; i++) {
            var e = map.hasOwnProperty(rows[i].appId) ? map[rows[i].appId] : null;
            if (!e || e.version !== rows[i].target || (id && e.scheduleId !== id)) { return ''; }
            id = e.scheduleId;
        }
        return id;
    },

    // Evento 'ready' della schedulazione: { at (ms), attempt } o null.
    _readyEvent: function(scheduleId) {
        var ev = this.adapter.scheduleEvents(scheduleId);
        for (var i = 0; i < ev.length; i++) {
            if (ev[i].state === 'ready') { return { at: this._ms(ev[i].processOn), attempt: parseInt(ev[i].parm1, 10) || 0 }; }
        }
        return null;
    },

    _eventTime: function(scheduleId) { var e = this._readyEvent(scheduleId); return e ? e.at : 0; },

    // Schedulazione ancora in piedi: rinvio per sistema occupato, oppure non partita.
    _waiting: function(batch, rows, id, start, now) {
        var ev = this._readyEvent(id);
        if (ev && ev.attempt > 0) {
            var at = this._utc(ev.at), msg = this.DEFERRED_PREFIX + at + ' UTC (attempt ' + (ev.attempt + 1) + ').';
            var log = this._log();
            for (var i = 0; i < rows.length; i++) { if (rows[i].msg !== msg) { log.casRow(rows[i], { u_error_message: msg }); } }
            if (ev.at !== start) { this._saveBatch(batch, null, at); }
            return;
        }
        if (!ev && start && now - start > this.GRACE_MS) {
            this._close(rows, 'failed', 'The schedule did not run: no install plan and no pending event.');
        }
    },

    _passLocal: function(batch, rows, id, start, now) {
        var rec = this.adapter.scheduleRecord(id);
        if (rec && rec.active) { this._waiting(batch, rows, id, start, now); return; }
        var copy = this.adapter.scheduleByName(this.COPY_PREFIX + this._nameOf(batch));
        if (copy && copy.id !== id) { this._follow(batch, rows, copy.id, copy.start); return; }
        if (!rec) {
            this._dropEvents(id);
            this._close(rows, 'cancelled', 'The schedule was deleted outside Now Plugin Updater.');
            return;
        }
        var why = rec.comments, items = why ? [] : this.adapter.scheduleItems(id);
        for (var i = 0; i < items.length && !why; i++) { why = items[i].reason; }
        this._close(rows, 'failed', 'The platform retired the schedule without installing' + (why ? ': ' + why : '.'));
    },

    _passRemote: function(batch, rows, id, start, now, map) {
        var here = false, elsewhere = false, i;
        for (i = 0; i < rows.length; i++) {
            var e = map.hasOwnProperty(rows[i].appId) ? map[rows[i].appId] : null;
            if (e && e.scheduleId === id) { here = true; } else if (e) { elsewhere = true; }
        }
        if (here) { this._waiting(batch, rows, id, start, now); return; }
        var other = this._sharedId(rows, map);
        var at = other ? this._eventTime(other) : 0;
        if (at && start && at - start >= this.COPY_GAP_MS) { this._follow(batch, rows, other, this._utc(at)); return; }
        // Nessuna app del batch in nessuna schedulazione, prima dell'orario: cancellata.
        if (!elsewhere && start - now > 60000) {
            this._dropEvents(id);
            this._close(rows, 'cancelled', 'The schedule was deleted outside Now Plugin Updater.');
            return;
        }
        // Dubbio (in esecuzione, o un'altra schedulazione con le stesse app): si aspetta.
        if (start && now - start > this.GRACE_MS) {
            this._close(rows, 'failed', 'The schedule did not run: it is no longer listed and no install plan was found.');
        }
    },

    // Copia di retry_next_day: nuovo id, righe ancora 'scheduled'.
    _follow: function(batch, rows, newId, newStart) {
        var log = this._log(), msg = 'Rescheduled by the platform to ' + newStart + ' UTC.';
        for (var i = 0; i < rows.length; i++) { log.casRow(rows[i], { u_schedule: newId, u_error_message: msg }); }
        this._saveBatch(batch, newId, newStart);
    },

    type: 'NPUSchedule'
});
