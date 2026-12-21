/*
 * Now Plugin Updater 2.0 — NPUQueueHealth: platform install queue health and stuck-operation release
 * Autore: Gianmario Marongiu
 * Global, non client-callable (v2 spec AR1). Chiamato solo da PluginUpdaterAjax e dagli altri moduli NPU*.
 */
var NPUQueueHealth = Class.create();
NPUQueueHealth.prototype = Object.extendsObject(NPUBase, {

    // =======================================================================
    // v1.7.0 — Salute della coda di installazione della piattaforma (§4.6)
    //
    // PERCHE'
    // La piattaforma esegue le operazioni di installazione (CICD, App Repository)
    // da una coda NowMQ (subject sys.applifecycle.operation), una alla volta. Ogni
    // operazione chiede dei lock di risorsa su sys_padlock, con
    // lock_key = 'r*' + <sys_id del tracker radice>. Se il thread di
    // un'installazione muore a meta', i suoi padlock restano: ogni operazione in
    // coda viene ritentata circa una volta al secondo senza ottenerli mai, e
    // tutte le installazioni restano Queued. Osservato su Brazil: circa 3 giorni,
    // fino allo sblocco manuale (tracker dell'albero a Failed, cancellazione dei
    // soli padlock con quella lock_key; la coda e' ripartita entro un minuto).
    //
    // COSA FA
    //   health() (Ajax getQueueHealth)         sola lettura: stato della coda e proprietari dei lock
    //   release() (Ajax releaseStuckOperation)  solo su richiesta esplicita dell'admin: ripete TUTTE
    //                            le verifiche, salva un backup, porta a Failed i
    //                            tracker Running/Pending dell'albero e cancella SOLO i
    //                            padlock con lock_key 'r*<radice>'
    //
    // COSA NON FA, MAI
    //   - niente di automatico: nessun job chiama questi metodi;
    //   - non tocca i messaggi NowMQ, i latch e gli altri padlock con lock_key
    //     vuota o diversa, i tracker fuori dall'albero, i trigger;
    //   - non termina transazioni e non riavvia nodi.
    //
    // LIMITI
    //   - da script server non si puo' sapere se il thread e' vivo
    //     (v_cluster_transaction restituisce 0 righe): per questo la conferma
    //     "nessuna transazione attiva" e' un parametro OBBLIGATORIO dell'API,
    //     che l'admin attesta dopo aver controllato Active Transactions;
    //   - tabelle e campi sono interni e non documentati: se mancano, lo stato e'
    //     'unavailable' e lo sblocco rifiuta.
    // =======================================================================

    QH_HOURS_PROP:    'x_npu.stuck_op_hours', // opzionale, non nell'update set (§18.6)
    QH_HOURS_DEFAULT: 6,
    QH_HOURS_MIN:     1,     // valori piu' bassi nella proprieta' vengono alzati a 1
    QH_TREE_DEPTH:    8,
    QH_TREE_CAP:      500,   // oltre, l'albero non e' verificabile: niente sblocco
    QH_LOCK_CAP:      100,
    QH_OWNER_CAP:     10,
    QH_BACKUP_PREFIX: 'npu_release_backup_',

    // v1.7.2 (S7) — inizio del messaggio scritto sui tracker portati a Failed dal
    // rilascio: serve a riconoscerli in un nuovo tentativo (_isOurFail).
    QH_FAIL_NOTE:     'Marked Failed by Now Plugin Updater',

    QH_SCHEMA: {
        sys_padlock:           ['resource_type', 'resource_id', 'lock_key'],
        sys_execution_tracker: ['state', 'parent', 'node', 'type', 'message', 'detail_message', 'percent_complete'],
        sys_nowmq_message:     ['subject', 'state', 'attempt_count', 'sequence', 'queue_expiration', 'last_attempted', 'body']
    },

    // health — metodo di dati (puo' lanciare). Corpo di getQueueHealth (detail=true) e della versione leggera usata da
    // getHomeData (detail=false: solo { status, waiting }).
    health: function(detail) {
        var hours = this._stuckHours();
        var res = { status: 'healthy', waiting: 0 };
        var miss = this._qhSchemaMissing();
        if (miss.length) {
            res.status = 'unavailable';
            if (detail) {
                res.reason = 'This release does not expose the expected install-queue tables or fields (missing: ' + miss.join(', ') + ').';
                res.thresholdHours = hours; res.owners = []; res.releasable = false;
            }
            return res;
        }
        var q = this._qhMessages(detail);
        res.waiting = q.waiting;
        var owners = this._qhLockOwners(detail, hours);
        var stale = false, releasable = false;
        for (var i = 0; i < owners.list.length; i++) {
            if (owners.list[i].stale) { stale = true; }
            if (owners.list[i].releasable) { releasable = true; }
        }
        if (owners.list.length) { res.status = stale ? 'blocked' : 'busy'; }
        if (detail) {
            res.thresholdHours = hours;
            res.checkedAt = '' + new GlideDateTime().getDisplayValue();
            res.queue = q;
            res.owners = owners.list;
            res.ownersTruncated = owners.truncated;
            res.releasable = releasable;
        }
        return res;
    },

    // Tabelle e campi attesi (verificati su Brazil). Restituisce cio' che manca.
    _qhSchemaMissing: function() {
        var miss = [];
        for (var t in this.QH_SCHEMA) {
            if (!this.QH_SCHEMA.hasOwnProperty(t)) { continue; }
            var gr = new GlideRecord(t);
            if (!gr.isValid()) { miss.push(t); continue; }
            var f = this.QH_SCHEMA[t];
            for (var i = 0; i < f.length; i++) {
                if (!gr.isValidField(f[i])) { miss.push(t + '.' + f[i]); }
            }
        }
        return miss;
    },

    // Soglia in ore oltre la quale un albero senza aggiornamenti e' "fermo".
    // La proprieta' e' opzionale: non e' nell'update set, perche' ogni release e'
    // un set completo e la riporterebbe al default a ogni upgrade.
    _stuckHours: function() {
        var h = parseFloat(gs.getProperty(this.QH_HOURS_PROP, '' + this.QH_HOURS_DEFAULT));
        if (isNaN(h)) { h = this.QH_HOURS_DEFAULT; }
        return (this.QH_HOURS_MIN > h) ? this.QH_HOURS_MIN : h;
    },

    // Copia di un record in un oggetto (solo campi valorizzati): forma del backup.
    _recordToObj: function(gr) {
        var o = { _table: '' + gr.getTableName() }, els = gr.getElements(), n = els.size ? els.size() : els.length;
        for (var i = 0; i < n; i++) {
            var el = els.get ? els.get(i) : els[i], name = '' + el.getName(), val = gr.getValue(name);
            if (val !== null && val !== '') { o[name] = '' + val; }
        }
        return o;
    },

    // Albero dei tracker sotto una radice, un livello per query (come
    // _dependencyTreeForBatch). truncated=true se supera QH_TREE_CAP o
    // QH_TREE_DEPTH: in quel caso l'albero non e' verificabile per intero.
    _isOurFail: function(gr) {
        return ('' + (gr.getValue('message') || '')).indexOf(this.QH_FAIL_NOTE) === 0;
    },

    opTree: function(rootId) {
        var root = new GlideRecord('sys_execution_tracker');
        if (!root.get(rootId)) { return null; }
        var nodes = [{ sysId: rootId, state: '' + root.getValue('state'), updated: '' + root.getValue('sys_updated_on'),
                       ours: this._isOurFail(root) }];
        var seen = {}, frontier = [rootId], truncated = false;
        seen[rootId] = true;
        for (var depth = 0; depth < this.QH_TREE_DEPTH && frontier.length && !truncated; depth++) {
            var gr = new GlideRecord('sys_execution_tracker');
            gr.addQuery('parent', 'IN', frontier.join(','));
            gr.setLimit(this.QH_TREE_CAP + 1);
            gr.query();
            var next = [];
            while (gr.next()) {
                var id = gr.getUniqueValue();
                if (seen[id]) { continue; }
                if (nodes.length >= this.QH_TREE_CAP) { truncated = true; break; }
                seen[id] = true;
                nodes.push({ sysId: id, state: '' + gr.getValue('state'), updated: '' + gr.getValue('sys_updated_on'),
                             ours: this._isOurFail(gr) });
                next.push(id);
            }
            frontier = next;
        }
        if (!truncated && frontier.length) {
            // profondita' esaurita: se c'e' ancora un livello sotto, non lo conosciamo
            var more = new GlideRecord('sys_execution_tracker');
            more.addQuery('parent', 'IN', frontier.join(','));
            more.setLimit(1);
            more.query();
            truncated = more.hasNext();
        }
        var last = '';
        for (var i = 0; i < nodes.length; i++) { if (nodes[i].updated > last) { last = nodes[i].updated; } }
        return { root: root, nodes: nodes, lastUpdated: last, truncated: truncated };
    },

    // 2.0 (P6) — ultimo aggiornamento dei NODI FIGLI di piu' alberi in una sola
    // visita per livelli (NPUBase._trackerLevels), per il monitor. Restituisce
    // { rootId: { lastMs, truncated } }. truncated: l'albero supera QH_TREE_CAP
    // nodi o ha un livello oltre QH_TREE_DEPTH, quindi non e' verificabile (stessi
    // limiti di opTree, che resta per lo sblocco). L'aggiornamento della radice lo
    // conosce gia' il chiamante (worker e tracker radice).
    treesLastUpdated: function(rootIds) {
        var out = {}, count = {}, self = this;
        for (var i = 0; i < rootIds.length; i++) {
            var id = this._sysId(rootIds[i]);
            if (id) { out[id] = { lastMs: 0, truncated: false, _last: '' }; count[id] = 1; }
        }
        var lv = this._trackerLevels(rootIds, { depth: this.QH_TREE_DEPTH + 1, levelCap: (this.QH_TREE_CAP + 1) * rootIds.length,
            onNode: function(gr, rootOf, level) {
                var o = out[rootOf];
                if (level >= self.QH_TREE_DEPTH) { o.truncated = true; return; }   // un livello in piu' esiste
                count[rootOf]++;
                if (count[rootOf] > self.QH_TREE_CAP) { o.truncated = true; }
                var u = '' + (gr.getValue('sys_updated_on') || '');
                if (u > o._last) { o._last = u; }
            } });
        for (var k in out) {
            if (!out.hasOwnProperty(k)) { continue; }
            if (lv.truncated) { out[k].truncated = true; }
            out[k].lastMs = out[k]._last ? new GlideDateTime(out[k]._last).getNumericValue() : 0;
            delete out[k]._last;
        }
        return out;
    },

    // Messaggi della coda NowMQ delle operazioni. waiting = non DELIVERED.
    _qhMessages: function(detail) {
        var out = { waiting: 0 };
        if (!detail) {
            // v1.7.1 (O3) — versione leggera (Home): un solo COUNT, niente groupBy.
            var lc = new GlideAggregate('sys_nowmq_message');
            lc.addQuery('subject', this.QH_SUBJECT);
            lc.addQuery('state', '!=', 'DELIVERED');
            lc.addAggregate('COUNT');
            lc.query();
            out.waiting = lc.next() ? (parseInt(lc.getAggregate('COUNT'), 10) || 0) : 0;
            return out;
        }
        var ga = new GlideAggregate('sys_nowmq_message');
        ga.addQuery('subject', this.QH_SUBJECT);
        ga.addAggregate('COUNT');
        if (detail) { ga.addAggregate('MAX', 'attempt_count'); }
        ga.groupBy('state');
        ga.query();
        var byState = {}, maxAtt = 0;
        while (ga.next()) {
            var st = '' + ga.getValue('state'), n = parseInt(ga.getAggregate('COUNT'), 10) || 0;
            byState[st] = n;
            if (st === 'DELIVERED') { continue; }
            out.waiting += n;
            if (detail) {
                var a = parseInt(ga.getAggregate('MAX', 'attempt_count'), 10) || 0;
                if (a > maxAtt) { maxAtt = a; }
            }
        }
        if (!detail) { return out; }
        out.byState = byState;
        out.maxAttempts = maxAtt;
        out.oldest = null;
        if (out.waiting > 0) {
            var h = new GlideRecord('sys_nowmq_message');
            h.addQuery('subject', this.QH_SUBJECT);
            h.addQuery('state', '!=', 'DELIVERED');
            h.orderBy('sequence');
            h.setLimit(1);
            h.query();
            if (h.next()) {
                var body = '' + (h.getValue('body') || '');
                out.oldest = {
                    since:         this._fmtDateTime(h.getValue('sys_created_on')),
                    attempts:      parseInt(h.getValue('attempt_count'), 10) || 0,
                    lastAttempted: this._fmtDateTime(h.getValue('last_attempted')),
                    expires:       this._fmtDateTime(h.getValue('queue_expiration')),
                    trackerId:     (body.match(/"sys_execution_tracker_id"\s*:\s*"([0-9a-f]{32})"/) || [])[1] || ''
                };
            }
        }
        return out;
    },

    // Padlock di operazione (lock_key 'r*'), raggruppati per proprietario.
    // I padlock con lock_key vuota o diversa (latch di cluster, sys_repo_config,
    // ...) non vengono nemmeno letti.
    _qhLockOwners: function(detail, hours) {
        var st = this._trackerStates();
        var p = new GlideRecord('sys_padlock');
        p.addQuery('lock_key', 'STARTSWITH', 'r*');
        p.orderBy('sys_created_on');
        p.setLimit(this.QH_LOCK_CAP);
        p.query();
        var byKey = {}, keys = [], lockRows = 0;
        while (p.next()) {
            lockRows++;
            var k = '' + p.getValue('lock_key');
            // hasOwnProperty, non !byKey[k]: nel Rhino dello scope global un array
            // vuoto e' falsy (verificato su Brazil), quindi mai testare un array.
            if (!byKey.hasOwnProperty(k)) { byKey[k] = []; keys.push(k); }
            byKey[k].push({
                sysId:    p.getUniqueValue(),
                type:     '' + (p.getValue('resource_type') || ''),
                resource: '' + (p.getValue('resource_id') || ''),
                created:  '' + (p.getValue('sys_created_on') || ''),
                updated:  '' + (p.getValue('sys_updated_on') || '')
            });
        }
        // 2.0 (S9) — il setLimit sopra vale per TUTTI i lock insieme: lockCount e
        // l'eta' dei lock di un proprietario erano calcolati su un sottoinsieme, e la
        // card offriva Release anche oltre QH_LOCK_CAP, che _releasePlan rifiuta.
        // Conteggio ed eta' veri da un aggregato per lock_key.
        var owners = [];
        for (var o = 0; o < keys.length && this.QH_OWNER_CAP > owners.length; o++) { owners.push(keys[o]); }
        var aggs = this._qhLockStats(owners);
        var list = [];
        for (var i = 0; i < owners.length; i++) {
            list.push(this._qhLockOwner(owners[i].substring(2), byKey[owners[i]], detail, hours, st,
                                        aggs.hasOwnProperty(owners[i]) ? aggs[owners[i]] : null));
        }
        // v1.7.1 (O8) — anche con QH_LOCK_CAP righe lette possono esserci altri
        // proprietari non visti: lo si dice.
        return { list: list, truncated: (keys.length > list.length) || (lockRows >= this.QH_LOCK_CAP) };
    },

    // Un proprietario di lock. stale = albero E lock fermi oltre la soglia.
    // releasable = stale + radice Running di un'operazione di install + albero
    // verificabile per intero. Altrimenti reason spiega perche' non si propone.
    // S9 — per ogni lock_key: { count, newest, oldest } su TUTTI i suoi lock (una
    // query aggregata, raggruppata per lock_key).
    _qhLockStats: function(keys) {
        var out = {};
        if (!keys.length) { return out; }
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

    // S9 — controlli di struttura dello sblocco, condivisi da card (_qhLockOwner)
    // e azione (_releasePlan): prima erano duplicati e la card non contava i lock.
    // root: GlideRecord del tracker radice. Restituisce { code, text } o null.
    _releaseRefusal: function(root, tree, lockCount, st) {
        var rs = '' + root.getValue('state');
        if (lockCount >= this.QH_LOCK_CAP) {
            return { code: 'too_many_locks', text: 'Too many locks to verify (' + lockCount + ', limit ' + (this.QH_LOCK_CAP - 1) + ').' };
        }
        if (('' + (root.getValue('parent') || '')).length) { return { code: 'not_root', text: 'The tracker is not the root of the operation.' }; }
        if ('' + root.getValue('type') !== this.QH_SUBJECT) { return { code: 'not_install', text: 'The tracker is not an application install operation.' }; }
        if (rs !== st.v.running) { return { code: 'not_running', text: 'The operation is not running (state: ' + this._stateLabel(rs, st) + ').' }; }
        if (tree.truncated) { return { code: 'too_large', text: 'The operation is too large to verify (more than ' + this.QH_TREE_CAP + ' trackers).' }; }
        return null;
    },

    _qhLockOwner: function(rawId, locks, detail, hours, st, agg) {
        var o = { trackerId: rawId, lockCount: locks.length, state: 'missing', stale: false, releasable: false, reason: '' };
        var newestLock = '', oldestLock = '';
        for (var j = 0; j < locks.length; j++) {
            var t = (locks[j].updated > locks[j].created) ? locks[j].updated : locks[j].created;
            if (t > newestLock) { newestLock = t; }
            if (!oldestLock || oldestLock > locks[j].created) { oldestLock = locks[j].created; }
        }
        // S9 — conteggio ed eta' su tutti i lock del proprietario, non solo su quelli letti.
        if (agg) {
            o.lockCount = agg.count;
            if (agg.newest > newestLock) { newestLock = agg.newest; }
            if (agg.oldest && (!oldestLock || oldestLock > agg.oldest)) { oldestLock = agg.oldest; }
        }
        o.locksShown = locks.length;
        var lockAge = this._ageHours(newestLock);
        var id = this._sysId(rawId);
        // v1.7.1 (O3) — nella versione leggera (Home) un lock piu' giovane della
        // soglia non puo' essere 'stale' (stale richiede lockAge >= soglia): l'albero
        // del proprietario non serve e non viene letto.
        if (!detail && hours > lockAge) {
            o.state = 'unknown';
            return o;
        }
        var tree = id ? this.opTree(id) : null;
        if (!tree) {
            o.stale = lockAge >= hours;
            o.reason = id ? 'The operation that holds the lock no longer exists. Release it manually (see the README).'
                          : 'Unrecognised lock owner.';
        } else {
            var root = tree.root, rs = '' + root.getValue('state'), idle = this._ageHours(tree.lastUpdated);
            o.state = st.name[rs] || ('state ' + rs);
            o.idleHours = this._round1(idle);
            o.treeSize = tree.nodes.length;
            o.toFail = 0;
            for (var n = 0; n < tree.nodes.length; n++) {
                if (tree.nodes[n].state === st.v.running || tree.nodes[n].state === st.v.pending) { o.toFail++; }
            }
            o.stale = (idle >= hours) && (lockAge >= hours);
            var refusal = o.stale ? this._releaseRefusal(root, tree, o.lockCount, st) : null;
            if (!o.stale) {
                o.reason = '';
            } else if (refusal && refusal.code === 'not_running') {
                o.reason = 'The operation that holds the lock is ' + this._stateLabel(rs, st) +
                           ', not running. Release it manually (see the README).';
            } else if (refusal) {
                o.reason = refusal.text;
            } else {
                o.releasable = true;
            }
            if (detail) {
                var d = this._parseOpDetail(root.getValue('detail_message'));
                o.lastUpdated = this._fmtDateTime(tree.lastUpdated);
                o.node = '' + (root.getValue('node') || '');
                o.percent = parseInt(root.getValue('percent_complete'), 10) || 0;
                o.operation = d.operation;
                o.appId = d.appId;
                o.version = d.version;
                o.app = '';
                if (d.appId) {
                    var a = new GlideRecord('sys_store_app');
                    if (a.get(d.appId)) { o.app = '' + (a.getValue('name') || ''); o.scope = '' + (a.getValue('scope') || ''); }
                }
                o.message = ('' + (root.getValue('message') || '')).substring(0, 300);
            }
        }
        if (detail) {
            o.lockedSince = this._fmtDateTime(oldestLock);
            o.lockAgeHours = this._round1(lockAge);
            o.locks = [];
            for (var q = 0; q < locks.length; q++) { o.locks.push({ type: locks[q].type, resource: locks[q].resource }); }
        }
        return o;
    },

    // Verifiche dello sblocco, in sola lettura. Usato da _releaseStuck e
    // richiamabile da script per una prova a secco. Restituisce:
    //   { ok:true, nothing:true, message }   nessun lock: niente da fare
    //   { ok:false, error }                  una verifica non e' passata
    //   { ok:true, rootId, key, hours, toFail[], locks[], lastUpdated, detail }
    _releasePlan: function(id) {
        var NOTHING = ' Nothing was changed.';
        var miss = this._qhSchemaMissing();
        if (miss.length) { return { ok: false, error: 'Not available on this release (missing: ' + miss.join(', ') + ').' + NOTHING }; }
        var hours = this._stuckHours(), st = this._trackerStates(), key = 'r*' + id;
        // v1.7.1 (F11) — si conta PRIMA di leggere: oltre il tetto non si puo'
        // verificare ogni lock, quindi si rifiuta invece di lavorare su un sottoinsieme.
        var lc = new GlideAggregate('sys_padlock');
        lc.addQuery('lock_key', key);
        lc.addAggregate('COUNT');
        lc.query();
        var lockCount = lc.next() ? (parseInt(lc.getAggregate('COUNT'), 10) || 0) : 0;
        if (!lockCount) { return { ok: true, nothing: true, message: 'Nothing to release: this operation holds no resource lock.' }; }
        if (lockCount >= this.QH_LOCK_CAP) {
            return { ok: false, error: 'Too many locks to verify (' + lockCount + ', limit ' + (this.QH_LOCK_CAP - 1) + ').' + NOTHING };
        }
        var locks = [];
        var p = new GlideRecord('sys_padlock');
        p.addQuery('lock_key', key);
        p.setLimit(this.QH_LOCK_CAP);
        p.query();
        while (p.next()) { locks.push(this._recordToObj(p)); }
        if (!locks.length) { return { ok: true, nothing: true, message: 'Nothing to release: this operation holds no resource lock.' }; }

        var tree = this.opTree(id);
        if (!tree) { return { ok: false, error: 'The operation tracker was not found.' + NOTHING }; }
        var root = tree.root;
        // S9 — stessi controlli della card (_releaseRefusal).
        var refusal = this._releaseRefusal(root, tree, lockCount, st);
        if (refusal) { return { ok: false, error: refusal.text + NOTHING }; }
        var toFail = [];
        for (var i = 0; i < tree.nodes.length; i++) {
            // v1.7.2 (S7) — un tracker portato a Failed da un rilascio precedente
            // interrotto non e' un segno di vita: senza questa eccezione il nuovo
            // tentativo restava rifiutato per QH stuck hours.
            if (tree.nodes[i].ours && tree.nodes[i].state === st.v.failed) { continue; }
            var age = this._ageHours(tree.nodes[i].updated);
            if (hours > age) {
                return { ok: false, error: 'A tracker of this operation was updated ' + this._fmtHours(age) + ' ago (threshold ' +
                         hours + ' h): the install may still be alive.' + NOTHING };
            }
            if (tree.nodes[i].state === st.v.running || tree.nodes[i].state === st.v.pending) { toFail.push(tree.nodes[i].sysId); }
        }
        for (var j = 0; j < locks.length; j++) {
            var lu = locks[j].sys_updated_on || '', lc2 = locks[j].sys_created_on || '';
            var lAge = this._ageHours(lu > lc2 ? lu : lc2);
            if (hours > lAge) {
                return { ok: false, error: 'A lock of this operation is only ' + this._fmtHours(lAge) + ' old (threshold ' + hours + ' h).' + NOTHING };
            }
        }
        return { ok: true, rootId: id, key: key, hours: hours, toFail: toFail, locks: locks, nodes: tree.nodes, treeSize: tree.nodes.length,
                 lastUpdated: tree.lastUpdated, detail: this._parseOpDetail(root.getValue('detail_message')) };
    },

    // v1.7.1 (F10) — l'albero e' ancora quello del piano? Rilegge ogni tracker
    // dell'albero e confronta insieme, stato e sys_updated_on. '' se invariato,
    // altrimenti il motivo.
    _planChanged: function(plan) {
        var tree = this.opTree(plan.rootId);
        if (!tree) { return 'the operation tracker no longer exists'; }
        if (tree.truncated) { return 'the operation grew beyond what can be verified'; }
        if (tree.nodes.length !== plan.nodes.length) { return 'the number of trackers changed (' + plan.nodes.length + ' -> ' + tree.nodes.length + ')'; }
        var was = {};
        for (var i = 0; i < plan.nodes.length; i++) { was[plan.nodes[i].sysId] = plan.nodes[i]; }
        for (var j = 0; j < tree.nodes.length; j++) {
            var n = tree.nodes[j], o = was.hasOwnProperty(n.sysId) ? was[n.sysId] : null;
            if (!o) { return 'a new tracker appeared (' + n.sysId + ')'; }
            if (o.state !== n.state || o.updated !== n.updated) { return 'tracker ' + n.sysId + ' changed since the check'; }
        }
        return '';
    },

    // Sblocco vero e proprio: verifiche (_releasePlan), backup, tracker a
    // Failed, cancellazione dei soli padlock del piano, verifica finale.
    // Senza backup salvato non si modifica nulla.
    //
    // v1.7.1 (F10) — fail closed:
    //   - prima del backup e di nuovo prima della prima scrittura si rilegge ogni
    //     tracker del piano: se uno stato o un sys_updated_on e' cambiato, si
    //     rifiuta senza toccare nulla (fino alla v1.7.0 i tracker cambiati venivano
    //     saltati in silenzio e il resto proseguiva);
    //   - se un tracker non si puo' portare a Failed, i lock NON vengono cancellati;
    //   - si cancellano solo i sys_id dei padlock del piano, e solo se il loro
    //     sys_updated_on e' invariato (prima: tutti i padlock con la lock_key,
    //     trovati con una nuova query).
    //
    // 2.0 (SEC1) — ogni tentativo che supera le verifiche lascia un record in
    // u_plugin_updater_audit (chi, quando, istanza, tracker, app, lock, backup,
    // esito). Il record 'attempt' e' scritto PRIMA di qualsiasi modifica: se non si
    // riesce a salvarlo, la release non parte. L'esito lo aggiorna alla fine, anche
    // se il corpo lancia un'eccezione. I rifiuti delle verifiche sono registrati come
    // 'refused' (best effort: non modificano nulla). Nessuna retention (decisione
    // 2026-12-21): e' una traccia di audit.
    release: function(id) {
        var aud = { id: '', plan: null };
        var res;
        try { res = this._releaseRun(id, aud); }
        catch (e) { this._auditEnd(aud, { ok: false, released: false, error: '' + e }, 'error'); throw e; }
        this._auditEnd(aud, res, '');
        return res;
    },

    AUDIT_TABLE: 'u_plugin_updater_audit',

    _auditApp: function(plan) {
        var d = (plan && plan.detail) || {}, id = this._sysId(d.appId), out = { app: '' + (d.appId || ''), version: '' + (d.version || '') };
        if (id) {
            var a = new GlideRecord('sys_store_app');
            if (a.get(id)) { out.app = ('' + (a.getValue('name') || '')) + ' (' + ('' + (a.getValue('scope') || '')) + ')'; }
        }
        return out;
    },

    // Scrive (aud.id vuoto: insert; altrimenti update) un record di audit. Restituisce
    // true se il record e' stato salvato. Non lancia mai.
    _auditWrite: function(aud, id, result, res) {
        try {
            var g = new GlideRecord(this.AUDIT_TABLE);
            if (aud.id) { if (!g.get(aud.id)) { return false; } } else { g.initialize(); }
            var app = this._auditApp(aud.plan);
            res = res || {};
            g.setValue('u_action', 'release_operation');
            if (!aud.id) {
                g.setValue('u_user', gs.getUserID());
                g.setValue('u_instance', '' + gs.getProperty('instance_name', ''));
                g.setValue('u_tracker', '' + id);
            }
            g.setValue('u_app', ('' + app.app).substring(0, 255));
            g.setValue('u_app_version', ('' + app.version).substring(0, 40));
            g.setValue('u_locks', aud.plan && aud.plan.locks ? aud.plan.locks.length : 0);
            g.setValue('u_locks_released', res.locksDeleted || 0);
            g.setValue('u_backup_id', '' + (res.backupId || aud.backupId || ''));
            g.setValue('u_result', result);
            g.setValue('u_detail', ('' + (res.error || res.message || '')).substring(0, 1000));
            var sid = aud.id ? g.update() : g.insert();
            if (!sid) { return false; }
            aud.id = '' + sid;
            return true;
        } catch (e) {
            gs.error('[PluginUpdater] audit write failed: ' + e);
            return false;
        }
    },

    // Prima di qualsiasi modifica: se il record non si salva, non si procede.
    _auditBegin: function(aud, id, plan) {
        aud.plan = plan;
        return this._auditWrite(aud, id, 'attempt', null);
    },

    // Rifiuto prima della modifica: traccia best effort, non cambia l'esito.
    _auditRefused: function(id, error) {
        this._auditWrite({ id: '', plan: null }, id, 'refused', { error: error });
    },

    // Esito finale. Con aud.id vuoto (rifiuto gia' registrato, niente da rilasciare)
    // non scrive nulla. forced: esito imposto (eccezione).
    _auditEnd: function(aud, res, forced) {
        if (!aud.id) { return; }
        res = res || {};
        var result = forced;
        if (!result) {
            if (res.released) { result = res.ok ? 'released' : 'partial'; }
            else if ((res.trackersFailed || 0) > 0 || (res.trackerErrors || 0) > 0) { result = 'error'; }
            else { result = 'refused'; }
        }
        aud.backupId = res.backupId || aud.backupId || '';
        if (!this._auditWrite(aud, '', result, res)) {
            gs.error('[PluginUpdater] audit record ' + aud.id + ' could not be updated with the result "' + result + '"');
        }
    },

    _releaseRun: function(id, aud) {
        // '' + : le API Glide restituiscono stringhe Java. Su una stringa Java,
        // replace() con una regex e' ambiguo e lancia un InternalError (CP4).
        var user = '' + gs.getUserName();
        var plan = this._releasePlan(id);
        if (plan.ok && plan.nothing) {
            gs.info('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ': nothing to release');
            return { ok: true, released: false, message: plan.message };
        }
        if (!plan.ok) {
            gs.warn('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ' refused: ' + plan.error);
            this._auditRefused(id, plan.error);
            return { ok: false, released: false, error: plan.error };
        }
        var changed = this._planChanged(plan);
        if (changed) {
            gs.warn('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ' refused: ' + changed);
            var chErr = 'The operation changed during the check (' + changed + '): the install may still be alive. Nothing was changed.';
            this._auditRefused(id, chErr);
            return { ok: false, released: false, error: chErr };
        }
        if (!this._auditBegin(aud, id, plan)) {
            gs.error('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ': audit record not saved, nothing changed');
            return { ok: false, released: false, error: 'The audit record could not be saved, so nothing was changed.' };
        }
        var st = this._trackerStates(), now = '' + new GlideDateTime().getValue();
        var planned = {};
        for (var pn = 0; pn < plan.nodes.length; pn++) { planned[plan.nodes[pn].sysId] = plan.nodes[pn]; }

        // 1. Backup: solo i record che verranno modificati o cancellati.
        var trackers = [];
        for (var i = 0; i < plan.toFail.length; i++) {
            var t = new GlideRecord('sys_execution_tracker');
            if (t.get(plan.toFail[i])) { trackers.push(this._recordToObj(t)); }
        }
        var backup = {
            _note: 'Now Plugin Updater - backup taken before releaseStuckOperation. trackers_to_fail are shown with their state ' +
                   'before the change; padlocks_to_delete are the deleted sys_padlock records.',
            taken_utc: now, by: user, threshold_hours: plan.hours, root: id, lock_key: plan.key,
            trackers_to_fail: trackers, padlocks_to_delete: plan.locks
        };
        var fileName = this.QH_BACKUP_PREFIX + now.replace(/[^0-9]/g, '') + '.json';
        var attId = '';
        try {
            var rootGr = new GlideRecord('sys_execution_tracker');
            if (rootGr.get(id)) { attId = '' + (new GlideSysAttachment().write(rootGr, fileName, 'application/json', JSON.stringify(backup)) || ''); }
        } catch (eB) {
            gs.error('[PluginUpdater] releaseStuckOperation tracker=' + id + ' backup error: ' + eB);
        }
        if (!this._sysId(attId)) {
            gs.error('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ': backup not saved, nothing changed');
            return { ok: false, released: false, error: 'The backup could not be saved, so nothing was changed.' };
        }
        aud.backupId = attId;
        // Seconda verifica, subito prima della prima scrittura sui tracker. La
        // scrittura dell'allegato non aggiorna il tracker radice: se qualcosa e'
        // cambiato, e' stata la piattaforma.
        changed = this._planChanged(plan);
        if (changed) {
            gs.warn('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ' refused after backup: ' + changed);
            return { ok: false, released: false, backupFile: fileName,
                     error: 'The operation changed during the check (' + changed + '): the install may still be alive. ' +
                            'No tracker or lock was changed (the backup ' + fileName + ' was kept on the tracker).' };
        }

        // 2. Tracker Running/Pending dell'albero -> Failed, con un messaggio esplicativo.
        var note = (this.QH_FAIL_NOTE + ' (' + user + ', ' + now + ' UTC): no progress since ' + plan.lastUpdated +
                    ' UTC and its resource locks were blocking the install queue. Backup: ' + fileName + ' on this tracker.').substring(0, 4000);
        var failed = 0, failErr = 0, settled = 0;
        // Il confronto completo (stato + sys_updated_on) e' appena stato fatto su
        // tutto l'albero. Dentro il ciclo si controlla solo lo stato: portare a
        // Failed un tracker puo' far aggiornare gli altri dalla piattaforma, e quello
        // e' un effetto di questa scrittura, non un segno di vita. Un tracker gia'
        // Failed conta come fatto; uno in qualsiasi altro stato ferma tutto.
        // v1.7.2 (S7) — prima le foglie, la radice per ultima (toFail segue l'ordine
        // in ampiezza di _opTree: invertito). Fino alla 1.7.1 la radice andava a
        // Failed per prima: se il ciclo si interrompeva dopo, la radice era gia'
        // Failed, i lock restavano e _releasePlan rifiutava il nuovo tentativo
        // ("The operation is not running"). Ora un'interruzione lascia la radice
        // Running e il rilascio si puo' ripetere.
        // Un figlio arrivato da solo a Successful/Cancelled durante il ciclo non e'
        // piu' running: si salta invece di interrompere. La radice no: se si chiude
        // da sola, i lock non si toccano.
        var order = plan.toFail.slice().reverse();
        for (var k = 0; k < order.length && !failErr; k++) {
            var u = new GlideRecord('sys_execution_tracker');
            if (!planned.hasOwnProperty(order[k]) || !u.get(order[k])) { failErr++; break; }
            var s = '' + u.getValue('state');
            if (s === st.v.failed) { failed++; continue; }
            if (order[k] !== id && (s === st.v.successful || s === st.v.cancelled)) { settled++; continue; }
            if (s !== st.v.running && s !== st.v.pending) { failErr++; break; }
            u.setValue('state', st.v.failed);
            u.setValue('message', note);
            if (u.update()) { failed++; } else { failErr++; }
        }
        if (failErr) {
            gs.error('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ': ' + failErr +
                     ' tracker(s) could not be marked Failed after ' + failed + '; root tracker not changed (it is marked last), ' +
                     'locks NOT deleted, the release can be retried. Backup: sys_attachment:' + attId);
            return {
                ok: false, released: false,
                trackersFailed: failed, trackersExpected: plan.toFail.length, trackerErrors: failErr,
                locksDeleted: 0, locksExpected: plan.locks.length, locksLeft: plan.locks.length, lockErrors: 0,
                backupId: attId, backupFile: fileName,
                error: (failed ? (failed + ' tracker(s) were marked Failed, but another one changed or could not be updated, ')
                               : 'A tracker changed or could not be updated, ') +
                       'so no lock was deleted and the operation is still marked running: you can retry the release. ' +
                       'Check the system log for [PluginUpdater]; the backup ' + fileName + ' is on the tracker.'
            };
        }

        // 3. Solo i padlock del piano, per sys_id, e solo se invariati. Alcuni possono
        //    essere gia' stati rilasciati dalla piattaforma al passo 2.
        var del = 0, delErr = 0, gone = 0;
        for (var q = 0; q < plan.locks.length; q++) {
            var lk = plan.locks[q], pg = new GlideRecord('sys_padlock');
            if (!pg.get(lk.sys_id)) { gone++; continue; }
            if ('' + pg.getValue('lock_key') !== plan.key || '' + (pg.getValue('sys_updated_on') || '') !== (lk.sys_updated_on || '')) { delErr++; continue; }
            pg.setWorkflow(false);
            if (pg.deleteRecord()) { del++; } else { delErr++; }
        }

        // 4. Verifica finale.
        var ga = new GlideAggregate('sys_padlock');
        ga.addQuery('lock_key', plan.key);
        ga.addAggregate('COUNT');
        ga.query();
        var left = ga.next() ? (parseInt(ga.getAggregate('COUNT'), 10) || 0) : 0;

        gs.info('[PluginUpdater] releaseStuckOperation tracker=' + id + ' by=' + user + ' app=' + plan.detail.appId +
                ' version=' + plan.detail.version + ' idleSince=' + plan.lastUpdated + 'Z trackersFailed=' + failed + '/' +
                plan.toFail.length + ' settledOnTheirOwn=' + settled + ' locksDeleted=' + del + '/' + plan.locks.length + ' locksAlreadyGone=' + gone +
                ' lockErrors=' + delErr + ' locksLeft=' + left + ' backup=sys_attachment:' + attId);
        var msg;
        if (left === 0 && delErr === 0) {
            msg = 'The blocked operation was released' + (gone ? (' (' + gone + ' lock(s) had already been released by the platform)') : '') +
                  '. Queued installs should start within a minute or two.';
        } else {
            msg = left + ' lock(s) are still held' + (delErr ? (', ' + delErr + ' changed or could not be deleted') : '') +
                  '. Check the system log for [PluginUpdater].';
        }
        return {
            ok: left === 0 && delErr === 0, released: true,
            trackersFailed: failed, trackersSettled: settled, trackersExpected: plan.toFail.length, trackerErrors: 0,
            locksDeleted: del, locksAlreadyGone: gone, locksExpected: plan.locks.length, locksLeft: left, lockErrors: delErr,
            backupId: attId, backupFile: fileName,
            message: msg
        };
    },

    type: 'NPUQueueHealth'

});
