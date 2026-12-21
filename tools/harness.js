#!/usr/bin/env node
/*
 * Now Plugin Updater — harness offline dei moduli Script Include (v2 spec AR6).
 * Autore: Gianmario Marongiu
 *
 * Uso:  node tools/harness.js
 *
 * Carica i moduli di src/script_include in un contesto Node con un'emulazione
 * minima e in memoria delle API Glide usate dai moduli (GlideRecord,
 * GlideAggregate, GlideDateTime, gs, Class). Non e' la piattaforma: serve a
 * provare la logica (regola di esito, finestre, messaggi), non il comportamento
 * di Rhino o del database. I test sull'istanza restano necessari.
 * Esce con codice 1 se un test fallisce.
 */
'use strict';
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');
var SI = path.join(ROOT, 'src', 'script_include');

// ---- dati in memoria -------------------------------------------------------
var DB = {};
var NOW = '2026-12-21 10:00:00';            // "adesso" del contesto, UTC
function reset() { DB = {}; }
function table(name) { if (!DB[name]) { DB[name] = []; } return DB[name]; }
var idSeq = 0;
function newId() { idSeq++; var h = idSeq.toString(16); return ('00000000000000000000000000000000' + h).slice(-32); }
function put(name, rec) { rec.sys_id = rec.sys_id || newId(); rec.sys_updated_on = rec.sys_updated_on || NOW;
    if (rec.sys_created_on === undefined) { rec.sys_created_on = NOW; }
    if (rec.sys_mod_count === undefined) { rec.sys_mod_count = '0'; } table(name).push(rec); return rec; }
function bump(r) { r.sys_mod_count = '' + ((parseInt(r.sys_mod_count, 10) || 0) + 1); r.sys_updated_on = NOW; }

// date 'YYYY-MM-DD HH:MM:SS' (UTC)
function toMs(s) { return Date.parse(('' + s).replace(' ', 'T') + 'Z'); }
function fromMs(ms) { return new Date(ms).toISOString().replace('T', ' ').substring(0, 19); }

function GlideDateTime(s) { this.ms = (s === undefined) ? toMs(NOW) : toMs(s); }
GlideDateTime.prototype.getNumericValue = function() { return this.ms; };
GlideDateTime.prototype.getValue = function() { return fromMs(this.ms); };
GlideDateTime.prototype.setNumericValue = function(ms) { this.ms = ms; };
GlideDateTime.prototype.getDisplayValue = function() { return fromMs(this.ms); };
GlideDateTime.prototype.toString = function() { return fromMs(this.ms); };
GlideDateTime.prototype.addSeconds = function(s) { this.ms += s * 1000; };

var logLines = [];
var HAS_ROLE = ['admin'];
var gs = {
    hoursAgo: function(h) { return fromMs(toMs(NOW) - h * 3600000); },
    daysAgoStart: function(d) { return fromMs(toMs(NOW) - d * 86400000).substring(0, 10) + ' 00:00:00'; },
    info: function(m) { logLines.push('I ' + m); }, warn: function(m) { logLines.push('W ' + m); },
    error: function(m) { logLines.push('E ' + m); }, print: function(m) { logLines.push('P ' + m); },
    getUserID: function() { return '6816f79cc0a8016401c5a33be04be441'; },
    getUserName: function() { return 'admin'; },
    hasRole: function(r) { return HAS_ROLE.indexOf(r) >= 0; },
    getProperty: function(n, d) { return n === 'instance_name' ? 'demoinstance01' : d; },
    nil: function(v) { return v === null || v === undefined || v === ''; },
    generateGUID: function() { return require('crypto').randomBytes(16).toString('hex'); },
    getCurrentApplicationId: function() { return 'global'; }
};

function val(v) { return (v === undefined || v === null) ? '' : ('' + (v instanceof GlideDateTime ? v.getValue() : v)); }

function match(rec, c) {
    var v = val(rec[c.f]), x = c.v;
    switch (c.op) {
        case '=': return v === val(x);
        case '!=': return v !== val(x);
        case '>': return v > val(x);
        case '>=': return v >= val(x);
        case '<': return v < val(x);
        case '<=': return v <= val(x);
        case 'CONTAINS': return v.indexOf(val(x)) >= 0;
        case 'STARTSWITH': return v.indexOf(val(x)) === 0;
        case 'IN': return ('' + x).split(',').indexOf(v) >= 0;
        case 'NULL': return v === '';
        case 'NOTNULL': return v !== '';
        default: throw new Error('harness: unsupported operator ' + c.op);
    }
}

function GlideRecord(name) { this.t = name; this.conds = []; this.ord = []; this.lim = 0; this.win = null; this.rows = []; this.i = -1; this.cur = null; this.vals = {}; }
GlideRecord.prototype.addQuery = function(f, op, v) {
    if (arguments.length === 2) { v = op; op = '='; }
    var c = { any: [{ f: f, op: ('' + op).toUpperCase() === 'IN' ? 'IN' : op, v: v }] };
    this.conds.push(c);
    return { addOrCondition: function(f2, op2, v2) {
        if (arguments.length === 2) { v2 = op2; op2 = '='; }
        var o = ('' + op2).toUpperCase();
        c.any.push({ f: f2, op: o === 'ISNOTEMPTY' ? 'NOTNULL' : (o === 'ISEMPTY' ? 'NULL' : op2), v: v2 });
    } };
};
GlideRecord.prototype.addNullQuery = function(f) { this.conds.push({ any: [{ f: f, op: 'NULL' }] }); };
GlideRecord.prototype.addNotNullQuery = function(f) { this.conds.push({ any: [{ f: f, op: 'NOTNULL' }] }); };
GlideRecord.prototype.orderBy = function(f) { this.ord.push({ f: f, d: 1 }); };
GlideRecord.prototype.orderByDesc = function(f) { this.ord.push({ f: f, d: -1 }); };
GlideRecord.prototype.setLimit = function(n) { this.lim = n; };
// 2.0 (step 0.7) — tabelle "non esistenti" (INVALID_TABLES) per provare l'errore di scrittura dello stato.
var INVALID_TABLES = {};
GlideRecord.prototype.isValid = function() { return !INVALID_TABLES[this.t]; };
GlideRecord.prototype.isValidField = function() { return true; };
GlideRecord.prototype.chooseWindow = function(a, b) { this.win = [a, b]; };
// 2.0 (step 0.6) — contatore delle letture e scritture al DB per tabella (P1-P8):
// _select (query, updateMultiple, aggregati) e get.
var QC = { n: 0, by: {}, rows: {} };
function qcReset() { QC = { n: 0, by: {}, rows: {} }; }
function qcHit(t) { QC.n++; QC.by[t] = (QC.by[t] || 0) + 1; }
GlideRecord.prototype._select = function() {
    var self = this;
    qcHit(this.t);
    var out = table(this.t).filter(function(r) { return self.conds.every(function(c) {
        if (c.enc) { return c.enc.some(function(g) { return g.every(function(x) { return match(r, x); }); }); }
        return c.any.some(function(x) { return match(r, x); }); }); });
    if (this.ord.length) {
        out.sort(function(a, b) {
            for (var i = 0; i < self.ord.length; i++) {
                var x = val(a[self.ord[i].f]), y = val(b[self.ord[i].f]);
                if (x !== y) { return (x < y ? -1 : 1) * self.ord[i].d; }
            }
            return 0;
        });
    }
    if (this.win) { out = out.slice(this.win[0], this.win[1]); }
    if (this.lim) { out = out.slice(0, this.lim); }
    QC.rows[this.t] = (QC.rows[this.t] || 0) + out.length;
    return out;
};
GlideRecord.prototype.query = function() { this.rows = this._select(); this.i = -1; };
GlideRecord.prototype.next = function() { this.i++; this.cur = this.rows[this.i] || null; return !!this.cur; };
GlideRecord.prototype.hasNext = function() { return this.i + 1 < this.rows.length; };
GlideRecord.prototype.get = function(id) { qcHit(this.t); this.rows = table(this.t).filter(function(r) { return r.sys_id === id; }); this.i = -1; return this.next(); };
GlideRecord.prototype.getValue = function(f) { var v = this.cur ? this.cur[f] : undefined; return (v === undefined || v === '') ? null : val(v); };
GlideRecord.prototype.getDisplayValue = function(f) { return this.cur ? val(this.cur[f]) : ''; };
GlideRecord.prototype.getUniqueValue = function() { return this.cur ? this.cur.sys_id : ''; };
GlideRecord.prototype.setValue = function(f, v) { if (this.cur && !this.conds.length) { this.cur[f] = val(v); } this.vals[f] = val(v); };
GlideRecord.prototype.initialize = function() { this.cur = {}; this.vals = {}; };
// 2.0 (step 0.7) — un insert con un sys_id gia' presente fallisce e restituisce null (chiave primaria,
// misurato 2026-12-21). Il flag unique di un campo NON e' emulato: sulla piattaforma non crea l'indice.
GlideRecord.prototype.insert = function() {
    var id = this.vals.sys_id;
    if (id && table(this.t).some(function(r) { return r.sys_id === id; })) { return null; }
    var r = put(this.t, this.vals); return r.sys_id;
};
GlideRecord.prototype.update = function() { if (this.cur) { for (var k in this.vals) { this.cur[k] = this.vals[k]; } bump(this.cur); } return this.cur ? this.cur.sys_id : null; };
GlideRecord.prototype.updateMultiple = function() {
    var rs = this._select(), vals = this.vals;
    // 2.0 (PN1) — come la piattaforma (misurato 2026-12-21): updateMultiple scrive i campi ma NON
    // aggiorna sys_mod_count ne' sys_updated_on. (Fino alla 0.6 l'emulazione li aggiornava.)
    rs.forEach(function(r) { for (var k in vals) { r[k] = vals[k].substring(0, k === 'u_error_message' ? 1000 : 4000); } });
};

// 2.0 (step 0.5) — API in piu' usate dalle correzioni S9-S21.
// get(campo, valore) a due argomenti
var getById = GlideRecord.prototype.get;
GlideRecord.prototype.get = function(a, b) {
    if (arguments.length < 2) { return getById.call(this, a); }
    qcHit(this.t);
    this.rows = table(this.t).filter(function(r) { return val(r[a]) === val(b); }).slice(0, 1); this.i = -1; return this.next();
};
GlideRecord.prototype.deleteRecord = function() {
    var cur = this.cur, t = table(this.t), i = t.indexOf(cur);
    if (i >= 0) { t.splice(i, 1); return true; } return false;
};
GlideRecord.prototype.setWorkflow = function() { };
GlideRecord.prototype.getTableName = function() { return this.t; };
GlideRecord.prototype.getElements = function() {
    var cur = this.cur || {};
    return Object.keys(cur).map(function(k) { return { getName: function() { return k; } }; });
};
// IGNORE_NEW_GUID: simula la piattaforma che ignora setNewGuidValue (S11).
var IGNORE_NEW_GUID = false;
GlideRecord.prototype.setNewGuidValue = function(id) { if (!(IGNORE_NEW_GUID && this.t === 'sysauto_script')) { this.vals.sys_id = id; } };
// Query codificata minima: gruppi ^NQ, condizioni ^ con =, IN, ISEMPTY, ISNOTEMPTY.
GlideRecord.prototype.addEncodedQuery = function(q) {
    var groups = ('' + q).split('^NQ').map(function(g) {
        return g.split('^').filter(function(x) { return x; }).map(function(c) {
            var m;
            if ((m = c.match(/^([a-z_0-9.]+)ISNOTEMPTY$/))) { return { f: m[1], op: 'NOTNULL' }; }
            if ((m = c.match(/^([a-z_0-9.]+)ISEMPTY$/))) { return { f: m[1], op: 'NULL' }; }
            if ((m = c.match(/^([a-z_0-9.]+)IN(.*)$/))) { return { f: m[1], op: 'IN', v: m[2] }; }
            // 2.0 (PN2) — confronti con un valore o con javascript:gs.<funzione>(n)
            if ((m = c.match(/^([a-z_0-9.]+)(>=|<=|>|<)(.*)$/))) {
                var js = m[3].match(/^javascript:gs\.([A-Za-z]+)\((\d+)\)$/);
                return { f: m[1], op: m[2], v: js ? gs[js[1]](parseInt(js[2], 10)) : m[3] };
            }
            if ((m = c.match(/^([a-z_0-9.]+)=(.*)$/))) { return { f: m[1], op: '=', v: m[2] }; }
            throw new Error('harness: unsupported encoded condition ' + c);
        });
    });
    this.conds.push({ enc: groups });
};

function GlideAggregate(name) { GlideRecord.call(this, name); this.grp = null; this.aggs = []; this.res = []; }
GlideAggregate.prototype = Object.create(GlideRecord.prototype);
GlideAggregate.prototype.groupBy = function(f) { this.grp = f; };
GlideAggregate.prototype.setGroup = function() { };
GlideAggregate.prototype.addAggregate = function(a, f) { this.aggs.push({ a: a, f: f }); };
GlideAggregate.prototype.query = function() {
    var rs = this._select(), groups = {}, keys = [], g = this.grp;
    rs.forEach(function(r) { var k = g ? val(r[g]) : '*'; if (!groups[k]) { groups[k] = []; keys.push(k); } groups[k].push(r); });
    var aggs = this.aggs;
    this.rows = keys.map(function(k) {
        var row = { _rows: groups[k] }; if (g) { row[g] = k; }
        aggs.forEach(function(a) {
            if (a.a === 'COUNT') { row['COUNT'] = '' + groups[k].length; }
            if (a.a === 'MAX') { row['MAX.' + a.f] = groups[k].map(function(r) { return val(r[a.f]); }).sort().pop(); }
            if (a.a === 'SUM') { row['SUM.' + a.f] = '' + groups[k].reduce(function(t, r) { return t + (parseInt(val(r[a.f]), 10) || 0); }, 0); }
            if (a.a === 'MIN') { row['MIN.' + a.f] = groups[k].map(function(r) { return val(r[a.f]); }).sort()[0]; }
        });
        return row;
    });
    this.i = -1;
};
GlideAggregate.prototype.getAggregate = function(a, f) { return this.cur ? this.cur[a === 'COUNT' ? 'COUNT' : a + '.' + f] : null; };
GlideAggregate.prototype.getRowCount = function() { return this.rows.length; };

var Class = { create: function() { return function() { this.initialize.apply(this, arguments); }; } };
Object.extendsObject = function(base, ext) { var o = Object.create(base.prototype); for (var k in ext) { o[k] = ext[k]; } return o; };

// ---- caricamento dei moduli --------------------------------------------------
var ctx = vm.createContext({ GlideRecord: GlideRecord, GlideAggregate: GlideAggregate, GlideDateTime: GlideDateTime,
    gs: gs, Class: Class, Object: Object, JSON: JSON, Math: Math, parseInt: parseInt, isNaN: isNaN, Error: Error, String: String, Number: Number, Array: Array });
// Allegati: il backup della release (NPUQueueHealth) li scrive con GlideSysAttachment.write.
ctx.GlideSysAttachment = function() {
    this.write = function(gr, name, type, content) { return put('sys_attachment', { file_name: name, table_sys_id: gr.getUniqueValue(), content: content }).sys_id; };
};
['NPUBase', 'NPUCatalog', 'NPUStoreSync', 'NPUInstallLog', 'NPUReconciler', 'NPUQueueHealth'].forEach(function(n) {
    vm.runInContext(fs.readFileSync(path.join(SI, n + '.js'), 'utf8') + '\nthis.' + n + ' = ' + n + ';', ctx, { filename: n + '.js' });
});
var NPUReconciler = ctx.NPUReconciler, NPUInstallLog = ctx.NPUInstallLog;

// ---- test --------------------------------------------------------------------
var failures = 0, count = 0;
function test(name, fn) {
    count++;
    reset(); logLines = [];
    try { fn(); console.log('  ok   ' + name); }
    catch (e) { failures++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
function eq(a, b, what) { if (a !== b) { throw new Error((what || 'value') + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); } }
function ok(c, what) { if (!c) { throw new Error(what || 'assertion failed'); } }

var LOG = 'u_plugin_updater_install_log';
var SYNC_ID = '6e70755f73796e635f73746174655f31';   // sys_id fisso della riga di stato della sync (S13)
var APP = 'aaaa0000000000000000000000000001';
function app(version) { put('sys_store_app', { sys_id: APP, version: version, latest_version: version, active: 'true' }); }
function row(o) {
    return put(LOG, { u_session_id: o.batch, u_store_app_id: APP, u_app_name: o.name || 'App One', u_status: o.status,
        u_target_version: o.target || '2.0.0', u_progress_id: o.pid || '', u_error_message: o.msg || '',
        u_started_at: o.started, u_completed_at: o.completed || o.started });
}
function get(r) { return table(LOG).filter(function(x) { return x.sys_id === r.sys_id; })[0]; }
function reverify(status) { var rec = new NPUReconciler(); return rec._reverifyPass(status, '', {}, {}); }

console.log('N01 — re-verify of final rows');
test('failed row with pid, no newer row -> complete, reason kept', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'Version did not change', started: '2026-12-21 08:00:00' });
    eq(reverify('failed'), 1, 'finalized');
    eq(get(a).u_status, 'complete');
    eq(get(a).u_error_message, 'Installed after re-check. Earlier: Version did not change');
});
test('failed row with pid, newer launched row -> stays failed, Superseded', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'Version did not change', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_b', status: 'complete', pid: 'f0000000000000000000000000000002', started: '2026-12-21 09:00:00' });
    eq(reverify('failed'), 0, 'finalized');
    eq(get(a).u_status, 'failed');
    ok(get(a).u_error_message.indexOf('Superseded: the application was installed by a later batch (b_b') === 0, 'superseded prefix: ' + get(a).u_error_message);
    ok(get(a).u_error_message.indexOf('Original reason: Version did not change') > 0, 'original reason kept');
});
test('Superseded message is written once', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'X', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_b', status: 'complete', pid: 'f0000000000000000000000000000002', started: '2026-12-21 09:00:00' });
    reverify('failed'); var m1 = get(a).u_error_message;
    reverify('failed'); eq(get(a).u_error_message, m1, 'message after 2nd pass');
});
test('newer cancelled row without pid does not count', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'X', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_b', status: 'cancelled', msg: 'Cancelled by admin before the install started', started: '2026-12-21 09:00:00' });
    eq(reverify('failed'), 1, 'finalized');
    eq(get(a).u_status, 'complete');
});
test('newer cancelled row WITH pid counts', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'X', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_b', status: 'cancelled', pid: 'f0000000000000000000000000000002', started: '2026-12-21 09:00:00' });
    eq(reverify('failed'), 0, 'finalized');
    eq(get(a).u_status, 'failed');
});
test('cancelled row with pid older than 7 days is ignored', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'cancelled', pid: 'f0000000000000000000000000000001', msg: 'Cancelled', started: '2026-12-10 08:00:00' });
    eq(reverify('cancelled'), 0, 'finalized');
    eq(get(a).u_status, 'cancelled');
});
test('cancelled row with pid within 7 days, no newer row -> complete', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'cancelled', pid: 'f0000000000000000000000000000001', msg: 'Cancelled', started: '2026-12-18 08:00:00' });
    eq(reverify('cancelled'), 1, 'finalized');
    eq(get(a).u_status, 'complete');
    eq(get(a).u_error_message, 'Installed after re-check. Earlier: Cancelled');
});
test('version below target -> row untouched', function() {
    app('1.9.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'X', started: '2026-12-21 08:00:00' });
    eq(reverify('failed'), 0, 'finalized');
    eq(get(a).u_status, 'failed'); eq(get(a).u_error_message, 'X');
});

console.log('N02 — batchStatus filter and window');
function batchOf(n, statuses) {
    for (var i = 0; i < n; i++) {
        put(LOG, { u_session_id: 'b_w', u_store_app_id: 'app' + i, u_app_name: 'App ' + ('000' + i).slice(-3),
            u_status: statuses[i % statuses.length], u_target_version: '1.0.1', u_previous_version: '1.0.0',
            u_started_at: '2026-12-21 08:00:00', u_percent_complete: '0', sys_updated_on: '2026-12-21 09:' + ('0' + (i % 60)).slice(-2) + ':00' });
    }
}
function status(opts) {
    var log = new NPUInstallLog();
    log._dependencyTreeForBatch = function() { return { byRoot: {}, truncated: false }; };
    log._depRowsFor = function() { return []; };
    return log.batchStatus('b_w', false, true, opts);
}
test('no options: same rows as 1.7.2 (by name, up to ROW_CAP)', function() {
    batchOf(10, ['complete', 'failed']);
    var r = status(undefined);
    eq(r.ok, true); eq(r.data.rows.length, 10); eq(r.data.rowsMatched, 10); eq(r.data.truncated, false);
    eq(r.data.rows[0].name, 'App 000'); eq(r.data.counts.total, 10);
});
test('status filter returns all matching rows beyond the first ROW_CAP by name', function() {
    batchOf(700, ['complete', 'complete', 'complete', 'failed']);   // 175 failed spread over 700
    var r = status({ status: 'failed' });
    eq(r.data.rows.length, 175); eq(r.data.rowsMatched, 175); eq(r.data.truncated, false);
    ok(r.data.rows.every(function(x) { return x.status === 'failed'; }), 'only failed rows');
    eq(r.data.counts.total, 700, 'counts cover the whole batch');
});
test('window: offset and limit, truncated flag', function() {
    batchOf(700, ['complete']);
    var r1 = status({}); eq(r1.data.rows.length, 500); eq(r1.data.truncated, true); eq(r1.data.rowsMatched, 700);
    var r2 = status({ offset: 500 }); eq(r2.data.rows.length, 200); eq(r2.data.rows[0].name, 'App 500'); eq(r2.data.offset, 500);
    var r3 = status({ offset: 10, limit: 5 }); eq(r3.data.rows.length, 5); eq(r3.data.rows[0].name, 'App 010');
    var r4 = status({ limit: 9999 }); eq(r4.data.limit, 500, 'limit capped');
});
test('order=active puts non-final rows first, across the window', function() {
    batchOf(600, ['complete', 'complete', 'complete', 'complete', 'complete', 'queued']);   // 100 queued
    var r = status({ order: 'active', limit: 120 });
    eq(r.data.rows.length, 120);
    ok(r.data.rows.slice(0, 100).every(function(x) { return x.status === 'queued'; }), 'first 100 queued');
    ok(r.data.rows.slice(100).every(function(x) { return x.status === 'complete'; }), 'then complete');
    var r2 = status({ order: 'active', offset: 90, limit: 20 });
    eq(r2.data.rows[9].status, 'queued'); eq(r2.data.rows[10].status, 'complete');
});
test('installing filter includes legacy in_progress', function() {
    batchOf(4, ['in_progress', 'installing', 'complete', 'queued']);
    var r = status({ status: 'installing' });
    eq(r.data.rowsMatched, 2);
    ok(r.data.rows.every(function(x) { return x.status === 'installing'; }), 'mapped to installing');
});
test('maxUpdated is the latest sys_updated_on of the batch', function() {
    batchOf(30, ['complete']);
    eq(status({}).data.maxUpdated, '2026-12-21 09:29:00');
});
test('bad parameters -> bad_request', function() {
    batchOf(1, ['complete']);
    eq(status({ status: 'done' }).code, 'bad_request');
    eq(status({ offset: '-1' }).code, 'bad_request');
    eq(status({ limit: '0' }).code, 'bad_request');
    eq(status({ order: 'random' }).code, 'bad_request');
});

console.log('\nN07 — batch state rule');
function st(o) {
    var c = { total: 0, complete: 0, failed: 0, cancelled: 0, installing: 0, queued: 0 };
    for (var k in o) { c[k] = o[k]; } c.total = c.complete + c.failed + c.cancelled + c.installing + c.queued;
    return new NPUInstallLog().batchState(c);
}
test('complete + cancelled -> partial (was complete)', function() { eq(st({ complete: 3, cancelled: 2 }), 'partial'); });
test('complete + failed -> partial', function() { eq(st({ complete: 3, failed: 1 }), 'partial'); });
test('complete + failed + cancelled -> partial', function() { eq(st({ complete: 1, failed: 1, cancelled: 1 }), 'partial'); });
test('failed only, or failed + cancelled -> failed', function() { eq(st({ failed: 2 }), 'failed'); eq(st({ failed: 1, cancelled: 4 }), 'failed'); });
test('cancelled only -> cancelled', function() { eq(st({ cancelled: 2 }), 'cancelled'); });
test('complete only -> complete', function() { eq(st({ complete: 5 }), 'complete'); });
test('any queued or installing row -> running', function() { eq(st({ complete: 5, queued: 1 }), 'running'); eq(st({ installing: 1 }), 'running'); });
test('empty batch -> running', function() { eq(st({}), 'running'); });
test('refreshBatch stores partial on the batch record', function() {
    put('u_plugin_updater_batch', { u_batch_id: 'b_p', u_state: 'running' });
    row({ batch: 'b_p', status: 'complete', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_p', status: 'cancelled', started: '2026-12-21 08:00:00' });
    var log = new NPUInstallLog(); log._batchTableOk = function() { return true; };
    eq(log.refreshBatch('b_p'), 'partial');
    var b = table('u_plugin_updater_batch')[0];
    eq(b.u_state, 'partial'); eq(b.u_complete, '1'); eq(b.u_cancelled, '1'); ok(!!b.u_ended_on, 'ended');
});
test('listBatches carries the state (selector)', function() {
    row({ batch: 'b_l', status: 'complete', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_l', status: 'cancelled', started: '2026-12-21 08:00:00' });
    table(LOG).forEach(function(x) { x.u_triggered_by = gs.getUserID(); x.sys_created_on = '2026-12-21 08:00:00'; });
    put('u_plugin_updater_batch', { u_batch_id: 'b_l', u_owner: gs.getUserID(), u_started_on: '2026-12-21 08:00:00', u_total: '2', u_complete: '1', u_failed: '0', u_cancelled: '1' });
    var log = new NPUInstallLog(); log._batchTableOk = function() { return true; }; log._fmtDateTime = function(x) { return x; };
    var b = log.listBatches().data.batches[0];
    eq(b.batch, 'b_l'); eq(b.state, 'partial'); eq(b.active, 0);
});

console.log('\nN08 — conditional write counts once');
function snapOf(r) { return new NPUInstallLog().rowSnap(r.sys_id); }
test('first writer wins, second writer with the same snapshot and values loses', function() {
    var r = row({ batch: 'b_c', status: 'queued', started: '2026-12-21 08:00:00' });
    var s1 = snapOf(r), s2 = snapOf(r), log = new NPUInstallLog();
    var set = { u_status: 'cancelled', u_error_message: 'Cancelled by admin before the install started' };
    eq(log.casRow(s1, set), true, 'first');
    eq(log.casRow(s2, set), false, 'second');
    eq(get(r).sys_mod_count, '0', 'updateMultiple does not move sys_mod_count (platform behaviour)');
    ok(/^\d{13}[0-9a-f]{26}$/.test(get(r).u_cas_token), 'token = 13-digit ms + 26 GUID chars (39 <= field length 40)');
});
test('without the u_cas_token field casRow keeps the 1.7.2 rule', function() {
    var r = row({ batch: 'b_c', status: 'queued', started: '2026-12-21 08:00:00' });
    var log = new NPUInstallLog(); log._casTok = false;
    eq(log.casRow(snapOf(r), { u_status: 'cancelled' }), true);
    eq(get(r).u_cas_token, undefined, 'no token written');
});
test('cancelRemaining run twice on the same snapshot counts each row once', function() {
    app('1.0.0');
    row({ batch: 'b_c', status: 'queued', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_c', status: 'queued', started: '2026-12-21 08:00:00' });
    var log = new NPUInstallLog(), rows = log.activeRows('b_c', 'queued');
    // Due scrittori concorrenti: entrambi hanno letto le righe prima delle scritture.
    var shared = { mods: {}, states: null };
    var origActive = NPUInstallLog.prototype.activeRows;
    NPUInstallLog.prototype.activeRows = function() { return rows.map(function(x) { var o = {}; for (var k in x) { o[k] = x[k]; } return o; }); };
    try {
        var a = new NPUReconciler(); a.loadOps = function() { return {}; };
        var b = new NPUReconciler(); b.loadOps = function() { return {}; };
        var ra = a.cancelRemaining('b_c').data, rb = b.cancelRemaining('b_c').data;
        eq(ra.cancelled + rb.cancelled, 2, 'cancelled in total');
        eq(rb.changed, 2, 'second writer sees changed rows');
    } finally { NPUInstallLog.prototype.activeRows = origActive; }
});

console.log('\nN06 — batch opened by the Installing KPI');
var ME = '6816f79cc0a8016401c5a33be04be441', OTHER = 'bbbb0000000000000000000000000002';
function active(running) {
    var shared = { mods: {}, states: null };
    shared.mods.reconciler = { liveInstallWorkers: function() { return running || []; } };
    return new NPUInstallLog(undefined, shared).activeBatch().data;
}
function lrow(batch, status, user, started, pid) {
    return put(LOG, { u_session_id: batch, u_store_app_id: APP, u_status: status, u_triggered_by: user,
        u_started_at: started, u_progress_id: pid || '', sys_created_on: started });
}
test('row whose worker is running wins, even from another user', function() {
    var W = 'cccc0000000000000000000000000003';
    lrow('b_mine_new', 'queued', ME, '2026-12-21 09:00:00');
    lrow('b_other', 'installing', OTHER, '2026-12-21 08:00:00', W);
    var d = active([W]); eq(d.batch, 'b_other'); eq(d.external, false);
});
test('installing batch beats a newer queued-only batch', function() {
    lrow('b_inst', 'installing', ME, '2026-12-21 08:00:00');
    lrow('b_wait', 'queued', ME, '2026-12-21 09:00:00');
    eq(active([]).batch, 'b_inst');
});
test('legacy in_progress counts as installing', function() {
    lrow('b_leg', 'in_progress', ME, '2026-12-21 07:00:00');
    lrow('b_wait', 'queued', ME, '2026-12-21 09:00:00');
    eq(active([]).batch, 'b_leg');
});
test('queued batch when nothing is installing', function() {
    lrow('b_wait', 'queued', ME, '2026-12-21 09:00:00');
    lrow('b_done', 'complete', ME, '2026-12-21 10:00:00');
    eq(active([]).batch, 'b_wait');
});
test('running worker not in the log -> external', function() {
    lrow('b_done', 'complete', ME, '2026-12-21 10:00:00');
    var d = active(['dddd0000000000000000000000000004']); eq(d.batch, ''); eq(d.external, true);
});
test('nothing running, nothing active -> empty, not external', function() {
    var d = active([]); eq(d.batch, ''); eq(d.external, false);
});

// ============================================================================
// Step 0.5 — finding Script Include S9-S21
// ============================================================================
var NPUQueueHealth = ctx.NPUQueueHealth, NPUCatalog = ctx.NPUCatalog, NPUStoreSync = ctx.NPUStoreSync;
var TRK = 'eeee0000000000000000000000000005', OLD = '2026-12-21 00:00:00';   // 10 h prima di NOW

console.log('\nS9 — owner card counts every lock');
function lockOwner(nLocks) {
    put('sys_execution_tracker', { sys_id: TRK, state: '1', type: 'sys.applifecycle.operation', parent: '',
        sys_updated_on: OLD, detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0' });
    for (var i = 0; i < nLocks; i++) {
        put('sys_padlock', { lock_key: 'r*' + TRK, resource_type: 'schema', resource_id: 'r' + i, sys_created_on: OLD, sys_updated_on: OLD });
    }
}
test('150 locks: lockCount 150, not releasable, reason as in the release check', function() {
    lockOwner(150);
    var o = new NPUQueueHealth().health(true).owners[0];
    eq(o.lockCount, 150, 'lockCount'); eq(o.locksShown, 100, 'locks read');
    eq(o.releasable, false, 'releasable');
    ok(o.reason.indexOf('Too many locks to verify (150') === 0, 'reason: ' + o.reason);
    var plan = new NPUQueueHealth()._releasePlan(TRK);
    eq(plan.ok, false); ok(plan.error.indexOf('Too many locks to verify (150') === 0, 'plan: ' + plan.error);
});
test('3 stale locks of a running root: releasable', function() {
    lockOwner(3);
    var o = new NPUQueueHealth().health(true).owners[0];
    eq(o.lockCount, 3); eq(o.releasable, true, 'releasable: ' + o.reason);
});
test('lock age comes from every lock, not only the 100 read', function() {
    lockOwner(100);
    put('sys_padlock', { lock_key: 'r*' + TRK, resource_type: 'schema', resource_id: 'new', sys_created_on: '2026-12-21 09:30:00', sys_updated_on: '2026-12-21 09:30:00' });
    var o = new NPUQueueHealth().health(true).owners[0];
    eq(o.lockCount, 101); eq(o.stale, false, 'a 30-min-old lock keeps the owner fresh');
});
test('release plan refuses a non-root with the shared text', function() {
    lockOwner(2);
    table('sys_execution_tracker')[0].parent = 'ffff0000000000000000000000000006';
    var plan = new NPUQueueHealth()._releasePlan(TRK);
    eq(plan.ok, false); ok(plan.error.indexOf('The tracker is not the root of the operation.') === 0, plan.error);
});

console.log('\nS10 — inactive store rows are not installed apps');
function impactFixture(depActive) {
    put('sys_store_app', { scope: 'x_root', name: 'Root', version: '1.0.0', latest_version: '2.0.0', active: 'true', update_available: 'true', hide_on_ui: 'false' });
    put('sys_store_app', { scope: 'x_dep', name: 'Dep', version: '1.0.0', latest_version: '2.0.0', active: depActive ? 'true' : 'false', update_available: 'true', hide_on_ui: 'false' });
    put('sys_app_version', { scope: 'x_root', version: '2.0.0', dependencies: 'x_dep:2.0.0' });
}
test('dependency with only an inactive row: no impact', function() {
    impactFixture(false);
    var r = new NPUCatalog().updateImpact('');
    eq(r.dependencies, null, 'union'); eq(r.dependenciesByRoot, null, 'per root');
});
test('dependency with an active row: impact 1.0.0 -> 2.0.0 (control)', function() {
    impactFixture(true);
    var r = new NPUCatalog().updateImpact('x_root');
    eq(r.dependencies.length, 1); eq(r.dependencies[0].scope, 'x_dep'); eq(r.dependencies[0].target, '2.0.0');
});
test('suite member with only an inactive row: not in the suite impact', function() {
    impactFixture(false);
    put('sys_suite_config', { sys_id: 'abab0000000000000000000000000007', name: 'Suite', version: '1.0', compatible: 'true' });
    put('sys_suite_config_app_version_m2m', { suite_config: 'abab0000000000000000000000000007', app_scope: 'x_dep', app_version: '2.0.0' });
    var r = new NPUCatalog().updateImpact('');
    eq(r.suite, null, 'suite');
});

console.log('\nS11 / S12 — Store sync job and stale platform progress');
function syncProps(progress, updated) {
    put('sys_properties', { name: 'sn_appclient.apps_sync_progress', value: progress, sys_updated_on: updated || NOW });
    put('sys_properties', { name: 'sn_appclient.apps_last_sync_time', value: '2026-12-21 09:00:00' });
}
test('job inserted with another sys_id: both ids removed, no active job left', function() {
    syncProps('0');
    IGNORE_NEW_GUID = true;
    try { var r = new NPUStoreSync().start(); } finally { IGNORE_NEW_GUID = false; }
    eq(r.ok, false, 'start refused');
    eq(table('sysauto_script').length, 0, 'jobs left');
    ok(logLines.some(function(l) { return l.indexOf('instead of') > 0; }), 'logged');
});
test('job inserted with its own sys_id: queued (control)', function() {
    syncProps('0');
    var r = new NPUStoreSync().start();
    eq(r.ok, true); eq(r.data.queued, true); eq(table('sysauto_script').length, 1);
    eq(table('sysauto_script')[0].sys_id, r.data.jobId);
});
test('progress 20 updated 2 h ago: not running, a new sync starts', function() {
    syncProps('20', '2026-12-21 08:00:00');
    var s = new NPUStoreSync();
    eq(s._syncRunning(), false);
    eq(s.start().data.queued, true);
    eq(s.progress().data.external, false, 'no external sync reported');
});
test('progress 20 updated 1 min ago: running (control)', function() {
    syncProps('20', '2026-12-21 09:59:00');
    var s = new NPUStoreSync();
    eq(s._syncRunning(), true);
    var r = s.start().data; eq(r.alreadyRunning, true); eq(r.external, true);
});

console.log('\nS14 — platform installs block createBatch');
function catalogMock(list) { var shared = { mods: {}, states: null }; shared.mods.catalog = { inFlightApps: function() { return list; } }; return shared; }
test('app installed by the platform now: skipped with its reason', function() {
    put('sys_store_app', { sys_id: APP, name: 'App One', scope: 'x_one', version: '1.0.0', latest_version: '2.0.0', active: 'true' });
    var r = new NPUInstallLog(undefined, catalogMock([{ appId: APP, state: 'installing', source: 'platform' }])).createBatch([{ sysId: APP, name: 'App One' }]);
    eq(r.code, 'conflict');
    eq(r.data.skipped[0].reason, 'already being installed outside Now Plugin Updater');
    eq(table(LOG).length, 0, 'no row');
});
test('no install in flight: queued (control)', function() {
    put('sys_store_app', { sys_id: APP, name: 'App One', scope: 'x_one', version: '1.0.0', latest_version: '2.0.0', active: 'true' });
    var r = new NPUInstallLog(undefined, catalogMock([])).createBatch([{ sysId: APP, name: 'App One' }]);
    eq(r.ok, true); eq(r.data.total, 1);
});
test('inFlightApps reads platform roots with the encoded query', function() {
    put('sys_execution_tracker', { state: '1', type: 'sys.applifecycle.operation', parent: '', detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0' });
    var shared = { mods: {}, states: null }; shared.mods.reconciler = { liveInstallWorkers: function() { return []; } };
    var l = new NPUCatalog(undefined, shared).inFlightApps();
    eq(l.length, 1); eq(l[0].appId, APP); eq(l[0].source, 'platform'); eq(l[0].state, 'installing');
});

console.log('\nS16 — every active row is read');
test('2,600 active rows: all read, in sys_id pages', function() {
    for (var i = 0; i < 2600; i++) { put(LOG, { u_session_id: 'b_big', u_store_app_id: APP, u_status: 'queued', u_started_at: OLD }); }
    // le righe "vecchie" (sys_updated_on minimo) sono le ultime create: prima della 2.0 erano sempre le prime 2000
    table(LOG).forEach(function(r, n) { r.sys_updated_on = n >= 600 ? '2026-12-20 00:00:00' : NOW; });
    var rows = new NPUInstallLog().activeRows('', 'queued');
    eq(rows.length, 2600, 'rows');
    var ids = {}; rows.forEach(function(r) { ids[r.id] = true; }); eq(Object.keys(ids).length, 2600, 'distinct');
});
test('cap reached: warning logged', function() {
    for (var i = 0; i < 30; i++) { put(LOG, { u_session_id: 'b_cap', u_status: 'queued' }); }
    var rows = new NPUInstallLog().activeRows('', 'queued', 20);
    eq(rows.length, 20); ok(logLines.some(function(l) { return l.indexOf('W [PluginUpdater] activeRows: 20 active rows read') === 0; }), 'warn');
});

test('exactly the cap: no warning', function() {
    for (var i = 0; i < 20; i++) { put(LOG, { u_session_id: 'b_cap', u_status: 'queued' }); }
    eq(new NPUInstallLog().activeRows('', 'queued', 20).length, 20);
    ok(!logLines.some(function(l) { return l.indexOf('activeRows') >= 0; }), 'no warn');
});

console.log('\nS17 — findLaunch');
var OP = '9999000000000000000000000000000a';
function launchRow(msg, status) {
    var r = row({ batch: 'b_f', status: status || 'queued', msg: msg, started: '2026-12-21 09:00:00' });
    put('sys_execution_tracker', { sys_id: OP, parent: '', type: 'sys.applifecycle.operation', state: '0',
        detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0', sys_created_on: '2026-12-21 09:05:00' });
    return r;
}
var CLAIM = 'Launching: claimed by the browser at 2026-12-21 09:04:00 UTC';
test('claimed row: operation linked, attached:true', function() {
    var r = launchRow(CLAIM);
    var d = new NPUInstallLog().findLaunch(r.sys_id).data;
    eq(d.found, true); eq(d.attached, true); eq(get(r).u_progress_id, OP); eq(get(r).u_error_message, '');
});
test('row without claim: unknown, nothing written (no fallback to u_started_at)', function() {
    var r = launchRow('');
    var d = new NPUInstallLog().findLaunch(r.sys_id).data;
    eq(d.found, false); eq(d.unknown, true); eq(get(r).u_progress_id, '');
});
test('CAS lost (row changed): found:true so the POST is not repeated, attached:false', function() {
    var r = launchRow(CLAIM);
    var log = new NPUInstallLog();
    log.casRow = function() { get(r).u_status = 'cancelled'; return false; };
    var d = log.findLaunch(r.sys_id).data;
    eq(d.found, true); eq(d.attached, false); eq(d.status, 'cancelled'); eq(get(r).u_progress_id, '');
});

console.log('\nS18 — tracker-only operation with an unknown state');
test('unknown tracker state -> no operation (version rule, then timeout)', function() {
    var rec = new NPUReconciler();
    eq(rec.opState(OP, { w: {}, t: (function() { var t = {}; t[OP] = { state: '7', message: '', pct: 0, updated: NOW }; return t; })() }), null);
});
test('known pending tracker state -> pending (control)', function() {
    var rec = new NPUReconciler();
    var t = {}; t[OP] = { state: '0', message: '', pct: 0, updated: NOW };
    eq(rec.opState(OP, { w: {}, t: t }).state, 'pending');
});
test('row with an unknown-state tracker is finalized by the version rule', function() {
    app('2.0.0');
    var r = row({ batch: 'b_u', status: 'queued', pid: OP, started: '2026-12-21 09:00:00' });
    put('sys_execution_tracker', { sys_id: OP, state: '7', sys_updated_on: NOW });
    var rec = new NPUReconciler(); rec.liveInstallWorkers = function() { return []; };
    rec.run('b_u');
    eq(get(r).u_status, 'complete');
});

console.log('\nS20 — cancelRemaining counts a lost CAS as changed');
test('running operation, CAS lost: changed, not alreadyStarted', function() {
    app('1.0.0');
    row({ batch: 'b_s', status: 'queued', pid: OP, started: '2026-12-21 09:00:00' });
    var rec = new NPUReconciler();
    rec.loadOps = function() { var o = { w: {}, t: {} }; o.t[OP] = { state: '1', message: '', pct: 10, updated: NOW }; return o; };
    var shared = rec._shared, log = rec._log();
    log.casRow = function() { return false; };
    var d = rec.cancelRemaining('b_s').data;
    eq(d.alreadyStarted, 0); eq(d.changed, 1);
});
test('running operation, CAS won: alreadyStarted (control)', function() {
    app('1.0.0');
    var r = row({ batch: 'b_s', status: 'queued', pid: OP, started: '2026-12-21 09:00:00' });
    var rec = new NPUReconciler();
    rec.loadOps = function() { var o = { w: {}, t: {} }; o.t[OP] = { state: '1', message: '', pct: 10, updated: NOW }; return o; };
    var d = rec.cancelRemaining('b_s').data;
    eq(d.alreadyStarted, 1); eq(get(r).u_status, 'installing');
});

console.log('\nS8 — Pending operation stalled for more than 72 h');
function pendingOps(updated) { return function() { var o = { w: {}, t: {} }; o.t[OP] = { state: '0', message: '', pct: 0, updated: updated }; return o; }; }
test('Cancel queued cancels a row whose operation is Pending for 4 days', function() {
    app('1.0.0');
    var r = row({ batch: 'b_p8', status: 'queued', pid: OP, started: '2026-12-17 09:00:00' });
    var rec = new NPUReconciler(); rec.loadOps = pendingOps('2026-12-17 10:00:00');
    var d = rec.cancelRemaining('b_p8').data;
    eq(d.cancelled, 1); eq(d.stalePending, 1); eq(d.alreadyQueued, 0);
    eq(get(r).u_status, 'cancelled');
    ok(get(r).u_error_message.indexOf('stayed Pending for 96 h') > 0, get(r).u_error_message);
});
test('Pending for 2 days: still alreadyQueued (control)', function() {
    app('1.0.0');
    var r = row({ batch: 'b_p8', status: 'queued', pid: OP, started: '2026-12-19 09:00:00' });
    var rec = new NPUReconciler(); rec.loadOps = pendingOps('2026-12-19 10:00:00');
    var d = rec.cancelRemaining('b_p8').data;
    eq(d.alreadyQueued, 1); eq(d.cancelled, 0); eq(get(r).u_status, 'queued');
});
test('the monitor never closes a stalled Pending row by itself', function() {
    app('1.0.0');
    var r = row({ batch: 'b_p8', status: 'queued', pid: OP, started: '2026-12-17 09:00:00' });
    var rec = new NPUReconciler(); rec.loadOps = pendingOps('2026-12-17 10:00:00'); rec.liveInstallWorkers = function() { return []; };
    rec.run('b_p8');
    eq(get(r).u_status, 'queued');
});
test('cancelled row with pid turns complete when the app installs later', function() {
    app('2.0.0');
    var r = row({ batch: 'b_p8', status: 'cancelled', pid: OP, msg: 'Cancelled by admin: the platform operation stayed Pending for 96 h',
                  started: '2026-12-17 09:00:00', completed: '2026-12-21 09:00:00' });
    eq(reverify('cancelled'), 1); eq(get(r).u_status, 'complete');
});
test('inFlightApps skips a root operation Pending for 4 days, keeps a fresh one', function() {
    var APP2 = 'aaaa0000000000000000000000000002';
    put('sys_execution_tracker', { state: '0', type: 'sys.applifecycle.operation', parent: '', sys_updated_on: '2026-12-17 10:00:00',
        detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0' });
    put('sys_execution_tracker', { state: '0', type: 'sys.applifecycle.operation', parent: '', sys_updated_on: '2026-12-21 09:00:00',
        detail_message: 'operation=app_install, app=' + APP2 + ', version=2.0.0' });
    var shared = { mods: {}, states: null }; shared.mods.reconciler = { liveInstallWorkers: function() { return []; } };
    var l = new NPUCatalog(undefined, shared).inFlightApps();
    eq(l.length, 1); eq(l[0].appId, APP2);
});

console.log('\nS21 — unknown batch');
test('getBatchStatus on a batch without rows: not_found', function() {
    var r = new NPUInstallLog().batchStatus('b_missing', false, false, {});
    eq(r.ok, false); eq(r.code, 'not_found');
});
test('batch with rows: ok (control)', function() {
    row({ batch: 'b_here', status: 'complete', started: '2026-12-21 09:00:00' });
    eq(new NPUInstallLog().batchStatus('b_here', false, false, {}).ok, true);
});

// =============================================================================
// Step 0.6a — performance P1-P8, PN2, PN3 (v200_spec.md §5.3, §5.4).
// Parita': gli stessi dati passano dai moduli della 0.5 (commit 9efa81d, letti
// con git show) e da quelli di src/; si confrontano risultato e numero di query.
// =============================================================================
var OLD_REV = '9efa81d', octx = null;
try {
    var cpx = require('child_process');
    octx = vm.createContext({ GlideRecord: GlideRecord, GlideAggregate: GlideAggregate, GlideDateTime: GlideDateTime,
        gs: gs, Class: Class, Object: Object, JSON: JSON, Math: Math, parseInt: parseInt, isNaN: isNaN, Error: Error, String: String, Number: Number, Array: Array });
    ['NPUBase', 'NPUCatalog', 'NPUStoreSync', 'NPUInstallLog', 'NPUReconciler', 'NPUQueueHealth'].forEach(function(n) {
        var src = cpx.execSync('git show ' + OLD_REV + ':src/script_include/' + n + '.js', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        vm.runInContext(src + '\nthis.' + n + ' = ' + n + ';', octx, { filename: 'old/' + n + '.js' });
    });
} catch (eOld) { octx = null; }
function oldMod(n) { if (!octx) { throw new Error('old modules (' + OLD_REV + ') not available: git show failed'); } return octx[n]; }
function J(o) { return JSON.stringify(o); }
function measure(fn) { qcReset(); var out = fn(); var q = QC; qcReset(); return { out: out, q: q }; }
function sa(o) { return put('sys_store_app', { sys_id: o.id || newId(), name: o.name || o.scope, scope: o.scope === undefined ? '' : o.scope,
    version: o.v, latest_version: o.l || o.v, active: o.active === false ? 'false' : 'true',
    update_available: o.upd ? 'true' : 'false', hide_on_ui: o.hide ? 'true' : 'false' }); }
function av(scope, version, deps) { return put('sys_app_version', { scope: scope, version: version, dependencies: deps }); }
function noImpactTrunc(r) { if (r && r.impact) { delete r.impact.truncated; } return r; }

// Catalogo con radici, dipendenze, versioni storiche, cicli, com.*, scope non
// installati, inattivi, nascosti, duplicati e senza scope; due famiglie di suite.
function catalogFixture() {
    sa({ scope: 'x_a', v: '1.0', l: '2.0', upd: true });
    sa({ scope: 'x_b', v: '1.0', l: '1.1', upd: true });
    sa({ scope: 'x_c', v: '1.0', l: '2.0', upd: true, hide: true });
    sa({ scope: 'x_d', v: '1.0', l: '5.0', upd: true, active: false });
    sa({ scope: 'x_e', v: '1.0' });
    sa({ scope: 'x_e', v: '0.5', active: false });
    sa({ scope: 'x_f', v: '1.0' });
    sa({ scope: 'x_g', v: '1.0', active: false });
    sa({ scope: '', name: 'No scope app', v: '1.0', l: '1.2', upd: true });
    sa({ scope: 'x_u1', v: '3.0' }); sa({ scope: 'x_u2', v: '3.0', hide: true }); sa({ scope: 'x_u3', v: '3.0', active: false });
    av('x_a', '2.0', 'x_e:2.0,com.glide.foo:1.0,x_g:3.0,x_notinstalled:1.0');
    av('x_a', '1.0', 'x_f:9.0');
    av('x_e', '2.0', 'x_f:2.0, x_a:2.0');
    av('x_e', '1.5', 'x_f:5.0');
    av('x_f', '2.0', 'x_e:3.0');
    av('x_e', '3.0', 'x_f:2.0');
    av('x_b', '1.1', 'x_f:1.5,x_e:1.0');
    av('x_f', '1.5', '');
    av('com.glide.foo', '1.0', 'x_f:9.0');
    for (var h = 0; h < 30; h++) { av('x_f', '0.' + h, 'x_e:9.' + h); }
    var s1 = put('sys_suite_config', { name: 'Suite S', version: '1.0', compatible: 'true' });
    var s2 = put('sys_suite_config', { name: 'Suite S', version: '1.2', compatible: 'true' });
    var t3 = put('sys_suite_config', { name: 'Suite T', version: '3', compatible: 'true' });
    put('sys_suite_config_app_version_m2m', { suite_config: s1.sys_id, app_scope: 'x_f', app_version: '9.9' });
    put('sys_suite_config_app_version_m2m', { suite_config: s2.sys_id, app_scope: 'x_c', app_version: '2.0' });
    put('sys_suite_config_app_version_m2m', { suite_config: s2.sys_id, app_scope: 'x_f', app_version: '1.2' });
    put('sys_suite_config_app_version_m2m', { suite_config: t3.sys_id, app_scope: 'x_e', app_version: '1.9' });
    put('sys_suite_config_app_version_m2m', { suite_config: t3.sys_id, app_scope: 'x_d', app_version: '5' });
}
function noWorkers() { var sh = { mods: {}, states: null }; sh.mods.reconciler = { liveInstallWorkers: function() { return []; } }; return sh; }

console.log('\nP1 — sys_store_app read once for the Home');
test('updatableApps: same apps, count and impact as 0.5; sys_store_app 3 queries -> 1', function() {
    catalogFixture();
    var o = measure(function() { return new (oldMod('NPUCatalog'))(undefined, noWorkers()).updatableApps(); });
    var n = measure(function() { return new NPUCatalog(undefined, noWorkers()).updatableApps(); });
    eq(J(noImpactTrunc(n.out)), J(o.out), 'result');
    eq(o.q.by.sys_store_app, 3, 'old sys_store_app queries'); eq(n.q.by.sys_store_app, 1, 'new sys_store_app queries');
    eq(n.out.appsUpToDate, 3, 'up to date: x_e, x_f, x_u1 (active, visible, no update)');
    console.log('       sys_store_app queries ' + o.q.by.sys_store_app + ' -> ' + n.q.by.sys_store_app + ', total ' + o.q.n + ' -> ' + n.q.n);
});
test('NULL booleans count as in the 0.5 queries (update_available NULL is neither list nor up to date)', function() {
    catalogFixture();
    put('sys_store_app', { scope: 'x_n1', name: 'Null update', version: '1.0', latest_version: '1.0', active: 'true', update_available: '', hide_on_ui: 'false' });
    put('sys_store_app', { scope: 'x_n2', name: 'Null hide', version: '1.0', latest_version: '2.0', active: 'true', update_available: 'true', hide_on_ui: '' });
    var o = new (oldMod('NPUCatalog'))(undefined, noWorkers()).updatableApps();
    var n = new NPUCatalog(undefined, noWorkers()).updatableApps();
    eq(n.appsUpToDate, o.appsUpToDate, 'up to date'); eq(J(n.apps), J(o.apps), 'apps');
    // Valori '1'/'0' (come li restituisce la piattaforma): contati. L'emulazione non
    // traduce true in '1' nelle query, quindi qui non c'e' il confronto con la 0.5.
    put('sys_store_app', { scope: 'x_n3', name: 'Numeric', version: '1.0', latest_version: '1.0', active: '1', update_available: '0', hide_on_ui: '0' });
    eq(new NPUCatalog(undefined, noWorkers()).updatableApps().appsUpToDate, n.appsUpToDate + 1, 'numeric booleans');
});
test('the impact carries truncated:false, true when the store cap is reached', function() {
    catalogFixture();
    var c = new NPUCatalog(undefined, noWorkers());
    eq(c.updateImpact('').truncated, false);
    c.STORE_CAP = 3;
    eq(c.updateImpact('').truncated, true);
    ok(logLines.some(function(l) { return l.indexOf('W [PluginUpdater] sys_store_app: 3 rows read') === 0; }), 'warning');
});

console.log('\nP2 — suite members in one query');
test('suite impact equal to 0.5; m2m queries 2 -> 1', function() {
    catalogFixture();
    var o = measure(function() { return new (oldMod('NPUCatalog'))(undefined, noWorkers()).updateImpact(''); });
    var n = measure(function() { return new NPUCatalog(undefined, noWorkers()).updateImpact(''); });
    eq(J(n.out.suite), J(o.out.suite), 'suite');
    ok(n.out.suite && n.out.suite.apps.length === 3, 'three members with impact: x_c (hidden), x_f 1.2, x_e 1.9 (x_d inactive, x_f 9.9 of the older config ignored)');
    eq(o.q.by.sys_suite_config_app_version_m2m, 2, 'old'); eq(n.q.by.sys_suite_config_app_version_m2m, 1, 'new');
});

console.log('\nP3 — Store sync progress');
function syncProps(pct, upd) {
    put('sys_properties', { name: 'sn_appclient.apps_sync_progress', value: pct, sys_updated_on: upd || NOW });
    put('sys_properties', { name: 'sn_appclient.apps_last_sync_time', value: '2026-12-21 09:00:00' });
    // 0.5 (moduli vecchi): property; 0.7 (src/): riga di u_plugin_updater_state (S13).
    put('sys_properties', { name: 'x_npu.sync_runtime_state', value: J({ state: 'done', startedAt: '2026-12-21 08:58:00', finishedAt: '2026-12-21 09:00:00', message: '', by: 'admin' }) });
    put('u_plugin_updater_state', { sys_id: SYNC_ID, u_key: 'store_sync', u_state: 'done', u_started_at: '2026-12-21 08:58:00', u_finished_at: '2026-12-21 09:00:00', u_message: '', u_by: 'admin', u_cas_token: '1766307480000' + 'a'.repeat(26) });
}
test('idle: same answer as 0.5, sys_properties reads 4 -> 1 (the state moved to its table)', function() {
    syncProps('0');
    var o = measure(function() { return new (oldMod('NPUStoreSync'))().progress(); });
    var n = measure(function() { return new NPUStoreSync().progress(); });
    eq(J(n.out), J(o.out), 'result');
    eq(o.q.by.sys_properties, 4, 'old'); eq(n.q.by.sys_properties, 1, 'new'); eq(n.q.by.u_plugin_updater_state, 1, 'state table reads');
});
test('external platform sync at 40%: same answer as 0.5 (running, external)', function() {
    syncProps('40');
    var o = new (oldMod('NPUStoreSync'))().progress(), n = new NPUStoreSync().progress();
    eq(J(n), J(o)); eq(n.data.running, true); eq(n.data.external, true); eq(n.data.pct, 40);
});
test('dead platform progress (2 h old) is not running, as 0.5', function() {
    syncProps('20', '2026-12-21 08:00:00');
    var o = new (oldMod('NPUStoreSync'))().progress(), n = new NPUStoreSync().progress();
    eq(J(n), J(o)); eq(n.data.running, false);
});

console.log('\nP4 — dependency impact reads only the pairs the walk needs');
test('impact equal to 0.5 for all roots and for selections', function() {
    catalogFixture();
    ['', 'x_a', 'x_b', 'x_a,x_b', 'x_e', 'x_c,x_a'].forEach(function(sel) {
        var o = new (oldMod('NPUCatalog'))(undefined, noWorkers()).updateImpact(sel);
        var n = new NPUCatalog(undefined, noWorkers()).updateImpact(sel);
        delete n.truncated;
        eq(J(n), J(o), 'selection "' + sel + '"');
    });
});
test('x_a pulls x_e 3.0 and x_f 2.0 (highest requirement, cycle back to the root)', function() {
    catalogFixture();
    var d = new NPUCatalog(undefined, noWorkers()).updateImpact('x_a').dependenciesByRoot.x_a;
    eq(J(d.map(function(x) { return x.scope + ':' + x.target; }).sort()), J(['x_e:3.0', 'x_f:2.0']));
});
test('sys_app_version rows read: fewer than 0.5 (no history, no com.*, no uninstalled scopes)', function() {
    catalogFixture();
    var o = measure(function() { return new (oldMod('NPUCatalog'))(undefined, noWorkers()).updateImpact(''); });
    var n = measure(function() { return new NPUCatalog(undefined, noWorkers()).updateImpact(''); });
    ok(n.q.rows.sys_app_version < o.q.rows.sys_app_version, 'rows ' + n.q.rows.sys_app_version + ' < ' + o.q.rows.sys_app_version);
    console.log('       sys_app_version rows ' + o.q.rows.sys_app_version + ' -> ' + n.q.rows.sys_app_version + ', queries ' + o.q.by.sys_app_version + ' -> ' + n.q.by.sys_app_version);
});
test('random graphs: impact equal to 0.5 (200 cases)', function() {
    var seed = 7;
    function rnd(n) { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; }
    for (var c = 0; c < 200; c++) {
        reset();
        var N = 3 + rnd(8), scopes = [];
        for (var i = 0; i < N; i++) { scopes.push('x_s' + i); }
        scopes.forEach(function(sc) {
            var cur = 1 + rnd(3), lat = cur + rnd(2), act = rnd(6) > 0;
            sa({ scope: sc, v: cur + '.0', l: lat + '.0', upd: lat > cur, active: act, hide: rnd(8) === 0 });
            for (var v = 1; v <= 4; v++) {
                var deps = [], nd = rnd(3);
                for (var k = 0; k < nd; k++) { deps.push((rnd(7) === 0 ? 'com.x' : scopes[rnd(N)]) + ':' + (1 + rnd(4)) + '.0'); }
                if (rnd(5) > 0) { av(sc, v + '.0', deps.join(',')); }
            }
        });
        var sel = rnd(2) ? '' : scopes.filter(function() { return rnd(2) === 0; }).join(',');
        var o = new (oldMod('NPUCatalog'))(undefined, noWorkers()).updateImpact(sel);
        var n = new NPUCatalog(undefined, noWorkers()).updateImpact(sel);
        delete n.truncated;
        if (J(n) !== J(o)) { throw new Error('case ' + c + ' (sel "' + sel + '"): ' + J(n) + ' != ' + J(o)); }
    }
});

console.log('\nP5 — monitor run with no active rows');
test('idle run: queries 5 -> 2, no worker read', function() {
    var o = measure(function() { return new (oldMod('NPUReconciler'))().run(''); });
    var n = measure(function() { return new NPUReconciler().run(''); });
    eq(J(n.out), J(o.out), 'result');
    eq(o.q.n, 5, 'old queries'); eq(n.q.n, 2, 'new queries'); eq(n.q.by.sys_progress_worker || 0, 0, 'worker reads');
});
function reverifyFixture() {
    var spec = [
        ['failed',    true,  '2026-12-21 08:00:00'],   // 2 h, pid -> re-checked
        ['failed',    true,  '2026-12-19 10:00:00'],   // 2 days -> no
        ['cancelled', true,  '2026-12-18 10:00:00'],   // 3 days, pid -> re-checked
        ['cancelled', true,  '2026-12-11 10:00:00'],   // 10 days -> no
        ['cancelled', false, '2026-12-21 08:00:00'],   // 2 h, no pid -> read, S5 keeps it
        ['failed',    false, '2026-12-21 09:00:00'],   // 1 h, no pid -> read, S5 keeps it
        ['cancelled', true,  '2026-12-21 09:00:00'],   // 1 h, pid -> re-checked
        ['failed',    true,  '2026-12-21 09:30:00', ''] // no target -> never
    ];
    return spec.map(function(x, i) {
        var id = ('bbbb' + ('0000000000000000000000000000' + i).slice(-28));
        put('sys_store_app', { sys_id: id, version: '2.0.0', latest_version: '2.0.0', active: 'true' });
        return put(LOG, { u_session_id: 'b_rv', u_store_app_id: id, u_app_name: 'App ' + i, u_status: x[0],
            u_target_version: x.length > 3 ? x[3] : '2.0.0', u_progress_id: x[1] ? 'f' + ('000000000000000000000000000000' + i).slice(-31) : '',
            u_error_message: 'reason ' + i, u_started_at: x[2], u_completed_at: x[2] }).sys_id;
    });
}
test('re-verify: same rows re-checked as 0.5, in 1 query instead of 3', function() {
    var ids = reverifyFixture();
    var o = measure(function() { return new (oldMod('NPUReconciler'))().run(''); });
    var oldSt = ids.map(function(id) { return table(LOG).filter(function(r) { return r.sys_id === id; })[0].u_status; });
    reset(); ids = reverifyFixture();
    var n = measure(function() { return new NPUReconciler().run(''); });
    var newSt = ids.map(function(id) { return table(LOG).filter(function(r) { return r.sys_id === id; })[0].u_status; });
    eq(J(newSt), J(oldSt), 'statuses');
    eq(J(newSt), J(['complete', 'failed', 'complete', 'cancelled', 'cancelled', 'failed', 'complete', 'failed']), 'expected statuses');
    eq(n.out.finalized, o.out.finalized, 'finalized');
    console.log('       log reads in the re-verify ' + o.q.by[LOG] + ' -> ' + n.q.by[LOG] + ' (whole run, incl. writes and _newerRow)');
});
test('re-verify cap: warning when 600 final rows are read', function() {
    for (var i = 0; i < 610; i++) { put(LOG, { u_session_id: 'b_cap', u_store_app_id: APP, u_status: 'failed', u_target_version: '9.0.0', u_completed_at: '2026-12-21 09:00:00' }); }
    eq(new NPUReconciler()._reverifyCandidates('').length, 600);
    ok(logLines.some(function(l) { return l.indexOf('W [PluginUpdater] re-verify: 600 final rows read') === 0; }), 'warning');
});

console.log('\nP6 — stalled running operations: one tree walk for all rows');
var CICD = 'CICDAppRepoService$CICDInstallWorker';
function staleOp(i, childUpd, kids) {
    var pid = 'c' + ('0000000000000000000000000000000' + i).slice(-31), app = 'dddd' + ('0000000000000000000000000000' + i).slice(-28);
    put('sys_store_app', { sys_id: app, version: '1.0.0', latest_version: '2.0.0', active: 'true' });
    put('sys_progress_worker', { sys_id: pid, name: CICD, state: 'running', sys_updated_on: '2026-12-19 10:00:00' });
    put('sys_execution_tracker', { sys_id: pid, state: '1', parent: '', sys_updated_on: '2026-12-19 10:00:00' });
    var c1 = put('sys_execution_tracker', { state: '1', parent: pid, sys_updated_on: '2026-12-19 10:00:00' });
    put('sys_execution_tracker', { state: '1', parent: c1.sys_id, sys_updated_on: childUpd });
    for (var k = 0; k < (kids || 0); k++) { put('sys_execution_tracker', { state: '1', parent: pid, sys_updated_on: '2026-12-19 10:00:00' }); }
    return put(LOG, { u_session_id: 'b_st', u_store_app_id: app, u_app_name: 'Stale ' + i, u_status: 'installing', u_target_version: '2.0.0',
        u_progress_id: pid, u_started_at: '2026-12-19 09:00:00' }).sys_id;
}
function statusOf(id) { return table(LOG).filter(function(r) { return r.sys_id === id; })[0].u_status; }
test('grandchild updated 1 h ago: row kept, as 0.5', function() {
    var id = staleOp(1, '2026-12-21 09:00:00');
    new (oldMod('NPUReconciler'))().run(''); var o = statusOf(id);
    reset(); id = staleOp(1, '2026-12-21 09:00:00');
    new NPUReconciler().run(''); eq(statusOf(id), o); eq(o, 'installing');
});
test('whole tree stalled: row finalized by the version rule, as 0.5', function() {
    var id = staleOp(1, '2026-12-19 10:00:00');
    new (oldMod('NPUReconciler'))().run(''); var o = statusOf(id);
    reset(); id = staleOp(1, '2026-12-19 10:00:00');
    new NPUReconciler().run(''); eq(statusOf(id), o); eq(o, 'failed');
});
test('3 stalled rows: tracker queries in the walk shared (old opTree per row)', function() {
    for (var i = 1; i <= 3; i++) { staleOp(i, '2026-12-21 09:00:00'); }
    var o = measure(function() { return new (oldMod('NPUReconciler'))().run(''); });
    reset(); for (var j = 1; j <= 3; j++) { staleOp(j, '2026-12-21 09:00:00'); }
    var n = measure(function() { return new NPUReconciler().run(''); });
    ok(n.q.by.sys_execution_tracker < o.q.by.sys_execution_tracker, 'tracker queries ' + n.q.by.sys_execution_tracker + ' < ' + o.q.by.sys_execution_tracker);
    console.log('       sys_execution_tracker queries ' + o.q.by.sys_execution_tracker + ' -> ' + n.q.by.sys_execution_tracker);
});
test('truncated tree (over 500 nodes): row not closed (decision 2026-12-21)', function() {
    var id = staleOp(1, '2026-12-19 10:00:00', 520);
    new NPUReconciler().run('');
    eq(statusOf(id), 'installing');
});

console.log('\nP7 — dependency tree in IN chunks of 400');
function treeFixture(nRoots) {
    var roots = [];
    for (var i = 0; i < nRoots; i++) {
        var r = put('sys_execution_tracker', { state: '2', parent: '', name: 'root' });
        var c = put('sys_execution_tracker', { state: '2', parent: r.sys_id, name: 'Installing application x_dep' + (i % 7) + ':1.' + i, percent_complete: '100' });
        put('sys_execution_tracker', { state: '1', parent: c.sys_id, name: 'Installing application x_sub' + (i % 3) + ':2.0', percent_complete: '40' });
        roots.push(r.sys_id);
    }
    return roots;
}
test('450 roots: same tree as 0.5, no IN list above 400', function() {
    var roots = treeFixture(450);
    var o = new (oldMod('NPUInstallLog'))()._dependencyTreeForBatch(roots);
    var maxIn = 0, orig = GlideRecord.prototype.addQuery;
    GlideRecord.prototype.addQuery = function(f, op, v) { if (('' + op).toUpperCase() === 'IN' && this.t === 'sys_execution_tracker') { maxIn = Math.max(maxIn, ('' + v).split(',').length); } return orig.apply(this, arguments); };
    var n;
    try { n = measure(function() { return new NPUInstallLog()._dependencyTreeForBatch(roots); }); }
    finally { GlideRecord.prototype.addQuery = orig; }
    eq(J(n.out), J(o), 'tree');
    ok(maxIn <= 400, 'largest IN ' + maxIn);
    console.log('       largest IN list 450 -> ' + maxIn + ', tracker queries ' + n.q.by.sys_execution_tracker);
});
test('level cap 5000 summed over chunks: truncated', function() {
    var r = put('sys_execution_tracker', { state: '2', parent: '', name: 'root' });
    for (var i = 0; i < 5001; i++) { put('sys_execution_tracker', { state: '2', parent: r.sys_id, name: 'n' + i }); }
    eq(new NPUInstallLog()._dependencyTreeForBatch([r.sys_id]).truncated, true);
});

console.log('\nP8 — failRows in one conditional write');
function failFixture() {
    var ids = [];
    for (var i = 0; i < 100; i++) { ids.push(row({ batch: 'b_f', status: 'queued', started: '2026-12-21 09:00:00' }).sys_id); }
    ids.push(row({ batch: 'b_f', status: 'queued', msg: 'Launching (claim) 2026-12-21 09:59:00 UTC', started: '2026-12-21 09:00:00' }).sys_id);
    ids.push(row({ batch: 'b_g', status: 'queued', msg: 'Launching (claim) 2026-12-21 09:58:00 UTC', started: '2026-12-21 09:00:00' }).sys_id);
    ids.push(row({ batch: 'b_f', status: 'queued', pid: 'e0000000000000000000000000000001', started: '2026-12-21 09:00:00' }).sys_id);
    ids.push(row({ batch: 'b_f', status: 'complete', started: '2026-12-21 09:00:00' }).sys_id);
    return ids;
}
test('104 rows: same outcome as 0.5; DB calls on the log 200+ -> under 10', function() {
    var ids = failFixture();
    var o = measure(function() { return new (oldMod('NPUInstallLog'))().failRows(ids.join(','), 'Not launched: the session expired during the launch.'); });
    var oldSt = J(table(LOG).map(function(r) { return r.u_status + '|' + r.u_error_message; }));
    reset(); ids = failFixture();
    var n = measure(function() { return new NPUInstallLog().failRows(ids.join(','), 'session_expired', ''); });
    eq(J(n.out), J(o.out), 'result'); eq(n.out.data.failed, 102); eq(n.out.data.skipped, 2);
    eq(J(table(LOG).map(function(r) { return r.u_status + '|' + r.u_error_message; })), oldSt, 'rows');
    ok(o.q.by[LOG] > 200 && n.q.by[LOG] < 10, 'log calls ' + o.q.by[LOG] + ' -> ' + n.q.by[LOG]);
    console.log('       log DB calls ' + o.q.by[LOG] + ' -> ' + n.q.by[LOG]);
});
test('without u_cas_token: per-row path, same outcome', function() {
    var ids = failFixture();
    var log = new NPUInstallLog(); log._casTokenOk = function() { return false; };
    var r = log.failRows(ids.join(','), 'session_expired', '');
    eq(r.data.failed, 102); eq(r.data.skipped, 2);
});
test('a row claimed after the read is not overwritten (bulk condition: empty message)', function() {
    var a = row({ batch: 'b_f', status: 'queued', started: '2026-12-21 09:00:00' });
    var log = new NPUInstallLog(), snapFn = log.snap;
    // la riga viene "claimata" da un altro browser subito dopo la lettura di failRows
    log.snap = function(gr) { var s0 = snapFn.call(this, gr); get(a).u_error_message = 'Launching (claim) 2026-12-21 09:59:30 UTC'; return s0; };
    var r = log.failRows(a.sys_id, 'session_expired', '');
    eq(r.data.failed, 0); eq(r.data.skipped, 1); eq(get(a).u_status, 'queued');
});

console.log('\nPN2 — in-flight roots bounded to 7 days');
test('running root created 8 days ago ignored, 2 days ago kept', function() {
    var APP2 = 'aaaa0000000000000000000000000002';
    put('sys_execution_tracker', { state: '1', type: 'sys.applifecycle.operation', parent: '', sys_created_on: '2026-12-13 10:00:00',
        detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0' });
    put('sys_execution_tracker', { state: '1', type: 'sys.applifecycle.operation', parent: '', sys_created_on: '2026-12-19 10:00:00',
        detail_message: 'operation=app_install, app=' + APP2 + ', version=2.0.0' });
    var l = new NPUCatalog(undefined, noWorkers()).inFlightApps();
    eq(l.length, 1); eq(l[0].appId, APP2);
});

console.log('\nPN3 — batch selector');
test('record batch older than 90 days listed; legacy batch older than 90 days not; recent legacy listed', function() {
    put('u_plugin_updater_batch', { u_batch_id: 'b_rec', u_owner: gs.getUserID(), u_started_on: '2026-08-01 10:00:00', u_total: '1', u_complete: '1', u_failed: '0', u_cancelled: '0' });
    put(LOG, { u_session_id: 'b_rec', u_triggered_by: gs.getUserID(), u_status: 'complete', sys_created_on: '2026-08-01 10:00:00' });
    put(LOG, { u_session_id: 'b_oldleg', u_triggered_by: gs.getUserID(), u_status: 'complete', sys_created_on: '2026-08-01 10:00:00' });
    put(LOG, { u_session_id: 'b_newleg', u_triggered_by: gs.getUserID(), u_status: 'complete', sys_created_on: '2026-12-11 10:00:00' });
    put('u_plugin_updater_batch', { u_batch_id: 'b_other', u_owner: 'someoneelse0000000000000000000000', u_started_on: '2026-12-20 10:00:00', u_total: '1', u_complete: '1', u_failed: '0', u_cancelled: '0' });
    var log = new NPUInstallLog(); log._batchTableOk = function() { return true; }; log._fmtDateTime = function(x) { return x; };
    var keys = log.listBatches().data.batches.map(function(b) { return b.batch; });
    eq(J(keys), J(['b_newleg', 'b_rec']));
});

console.log('\nPN1 — delta polling token');
var PR = 'bbbb0000000000000000000000000001';     // root tracker of the active row
function pollBatch() {
    // 130 rows: 3 active (one with a pid and a 2-node tree), the rest final
    for (var i = 0; i < 130; i++) {
        var act = i < 3;
        put(LOG, { u_session_id: 'b_w', u_store_app_id: 'app' + i, u_app_name: 'App ' + ('000' + i).slice(-3),
            u_status: act ? (i === 0 ? 'installing' : 'queued') : 'complete', u_target_version: '1.0.1', u_previous_version: '1.0.0',
            u_progress_id: i === 0 ? PR : (i === 5 ? 'cccc0000000000000000000000000005' : ''), u_started_at: '2026-12-21 08:00:00',
            u_percent_complete: '0', sys_updated_on: '2026-12-21 09:00:00' });
    }
    put('sys_execution_tracker', { sys_id: 'dddd0000000000000000000000000001', parent: PR, name: 'Installing application x_a.b:1.0.1', state: '1', sys_updated_on: '2026-12-21 09:00:00' });
    put('sys_execution_tracker', { sys_id: 'dddd0000000000000000000000000002', parent: 'dddd0000000000000000000000000001', name: 'Installing application x_a.c:2.0.0', state: '1', sys_updated_on: '2026-12-21 09:00:05' });
    // tracker of a FINAL row (i === 5): not part of the token
    put('sys_execution_tracker', { sys_id: 'dddd0000000000000000000000000009', parent: 'cccc0000000000000000000000000005', name: 'Installing application x_f.g:1.0.0', state: '2', sys_updated_on: '2026-12-21 09:00:00' });
}
function pstatus(opts) {
    var log = new NPUInstallLog();
    log._dependencyTreeForBatch = function() { return { byRoot: {}, truncated: false }; };
    log._depRowsFor = function() { return []; };
    return log.batchStatus('b_w', !!(opts && opts.reconcile), true, opts);
}
function tokenOf(opts) { return pstatus(opts).data.token; }
test('full response carries an opaque token; same state -> same token', function() {
    pollBatch();
    var a = tokenOf({}), b = tokenOf({});
    ok(typeof a === 'string' && a.length > 0, 'token present'); eq(a, b);
});
test('since = token -> unchanged with counts, status, checkedAt and no rows', function() {
    pollBatch();
    var t = tokenOf({ order: 'active' });
    var r = pstatus({ order: 'active', since: t });
    eq(r.ok, true); eq(r.data.unchanged, true); eq(r.data.token, t);
    eq(r.data.counts.total, 130); eq(r.data.counts.installing, 1); eq(r.data.counts.queued, 2); eq(r.data.status, 'running');
    ok(!!r.data.checkedAt, 'checkedAt'); eq(r.data.rows, undefined); eq(r.data.rowsShown, undefined);
});
test('unchanged poll: no row read beyond the active ones, no segments, no sys_store_app', function() {
    pollBatch();
    var t = tokenOf({ order: 'active' });
    qcReset(); var full = pstatus({ order: 'active' });
    var fullQ = QC.n, fullRows = QC.rows[LOG] || 0;
    qcReset(); var un = pstatus({ order: 'active', since: t });
    eq(un.data.unchanged, true);
    ok(QC.n < fullQ, 'fewer queries: ' + QC.n + ' < ' + fullQ);
    ok((QC.rows[LOG] || 0) < fullRows, 'fewer log rows read: ' + (QC.rows[LOG] || 0) + ' < ' + fullRows);
    ok(!QC.by.sys_store_app, 'no sys_store_app read');
    console.log('       (full: ' + fullQ + ' queries, ' + fullRows + ' log rows, ' + JSON.stringify(full.data).length + ' bytes; unchanged: ' + QC.n + ' queries, ' + (QC.rows[LOG] || 0) + ' log rows, ' + JSON.stringify(un.data).length + ' bytes)');
});
test('a write in the same second changes the token (SUM of sys_mod_count)', function() {
    pollBatch();
    var t = tokenOf({}), r = table(LOG).filter(function(x) { return x.u_status === 'queued'; })[0];
    r.u_error_message = 'x'; bump(r); r.sys_updated_on = '2026-12-21 09:00:00';   // same second as before
    var r2 = pstatus({ since: t });
    ok(!r2.data.unchanged, 'not unchanged'); ok(r2.data.token !== t, 'token moved'); eq(r2.data.rows.length, 130);
});
test('a row finishing changes the token and the counts', function() {
    pollBatch();
    var t = tokenOf({}), r = table(LOG).filter(function(x) { return x.u_status === 'installing'; })[0];
    r.u_status = 'complete'; bump(r);
    var r2 = pstatus({ since: t }); ok(!r2.data.unchanged, 'full'); eq(r2.data.counts.installing, 0);
});
test('a deleted row changes the token (COUNT)', function() {
    pollBatch();
    var t = tokenOf({}), tb = table(LOG), last = tb[tb.length - 1]; tb.splice(tb.indexOf(last), 1);
    ok(!pstatus({ since: t }).data.unchanged, 'full'); 
});
test('dependency tree of an active row: new node and updated node change the token', function() {
    pollBatch();
    var t0 = tokenOf({});
    put('sys_execution_tracker', { sys_id: 'dddd0000000000000000000000000003', parent: 'dddd0000000000000000000000000001', name: 'Installing application x_a.d:1.0.0', state: '0', sys_updated_on: '2026-12-21 09:00:06' });
    var t1 = tokenOf({}); ok(t1 !== t0, 'new node');
    table('sys_execution_tracker').filter(function(x) { return x.sys_id === 'dddd0000000000000000000000000002'; })[0].sys_updated_on = '2026-12-21 09:00:40';
    var t2 = tokenOf({}); ok(t2 !== t1, 'updated node');
    eq(pstatus({ since: t1 }).data.unchanged, undefined, 'old token no longer valid');
});
test('tracker of a FINAL row does not move the token', function() {
    pollBatch();
    var t = tokenOf({});
    table('sys_execution_tracker').filter(function(x) { return x.sys_id === 'dddd0000000000000000000000000009'; })[0].sys_updated_on = '2026-12-21 09:30:00';
    eq(pstatus({ since: t }).data.unchanged, true);
});
test('a token is valid only for the same view (status, offset, limit, order)', function() {
    pollBatch();
    var t = tokenOf({ order: 'active' });
    eq(pstatus({ order: 'active', status: 'failed', since: t }).data.unchanged, undefined, 'other filter');
    eq(pstatus({ order: 'active', offset: 5, since: t }).data.unchanged, undefined, 'other offset');
    eq(pstatus({ order: 'name', since: t }).data.unchanged, undefined, 'other order');
    eq(pstatus({ order: 'active', since: t }).data.unchanged, true, 'same view');
});
test('reconcile=1 never answers unchanged', function() {
    pollBatch();
    var t = tokenOf({});
    var r = pstatus({ reconcile: true, since: t });
    eq(r.data.unchanged, undefined); eq(r.data.rows.length, 130);
});
test('deps=active token also valid for deps=all (same view)', function() {
    pollBatch();
    var log = new NPUInstallLog(); log._dependencyTreeForBatch = function() { return { byRoot: {}, truncated: false }; }; log._depRowsFor = function() { return []; };
    var tAll = log.batchStatus('b_w', false, false, {}).data.token;
    eq(log.batchStatus('b_w', false, true, { since: tAll }).data.unchanged, true);
});
test('garbage or oversize since -> full answer; missing batch with since -> not_found', function() {
    pollBatch();
    eq(pstatus({ since: 'nonsense' }).data.rows.length, 130);
    eq(pstatus({ since: new Array(2000).join('x') }).data.rows.length, 130);
    var log = new NPUInstallLog(); eq(log.batchStatus('b_missing', false, true, { since: 'x' }).code, 'not_found');
});
test('full response after a change: token matches the next unchanged poll', function() {
    pollBatch();
    var r = table(LOG)[1]; r.u_error_message = 'y'; bump(r);
    var full = pstatus({}); var un = pstatus({ since: full.data.token });
    eq(un.data.unchanged, true); eq(un.data.token, full.data.token);
});
test('empty active set: no tracker read', function() {
    for (var i = 0; i < 3; i++) { put(LOG, { u_session_id: 'b_w', u_status: 'complete', u_app_name: 'A' + i, u_progress_id: 'eeee000000000000000000000000000' + i }); }
    qcReset(); tokenOf({});
    ok(!QC.by.sys_execution_tracker, 'no tracker query');
});

console.log('\nPN1 — writes through updateMultiple (casRow, failRows) move the token');
function tick(sec) { NOW = fromMs(toMs(NOW) + sec * 1000); }
function withClock(fn) { var keep = NOW; try { fn(); } finally { NOW = keep; } }
function casLog() { var l = new NPUInstallLog(); l._dependencyTreeForBatch = function() { return { byRoot: {}, truncated: false }; }; l._depRowsFor = function() { return []; }; return l; }
function logTok() { return casLog().batchStatus('b_w', false, true, {}).data.token; }
function snapNow(r) { return casLog().rowSnap(r.sys_id); }
test('casRow status change: sys fields stay put, the token moves', function() { withClock(function() {
    pollBatch(); var t0 = logTok(), r = table(LOG).filter(function(x) { return x.u_status === 'queued'; })[0];
    tick(5); var modBefore = r.sys_mod_count, updBefore = r.sys_updated_on;
    eq(casLog().casRow(snapNow(r), { u_status: 'installing', u_percent_complete: 10 }), true);
    eq(r.sys_mod_count, modBefore, 'sys_mod_count untouched'); eq(r.sys_updated_on, updBefore, 'sys_updated_on untouched');
    var r2 = casLog().batchStatus('b_w', false, true, { since: t0 });
    ok(r2.data.unchanged !== true, 'not unchanged'); ok(r2.data.token !== t0, 'token moved');
}); });
test('casRow percent only and message only (claim-like) move the token', function() { withClock(function() {
    pollBatch(); var r = table(LOG).filter(function(x) { return x.u_status === 'queued'; })[0];
    var t0 = logTok(); tick(2);
    eq(casLog().casRow(snapNow(r), { u_percent_complete: 40 }), true);
    var t1 = logTok(); ok(t1 !== t0, 'percent'); tick(2);
    eq(casLog().casRow(snapNow(r), { u_error_message: 'Launching (claim) 2026-12-21 10:00:09 UTC' }), true);
    var t2 = logTok(); ok(t2 !== t1, 'message only, status unchanged'); eq(get(r).u_status, 'queued');
    eq(casLog().batchStatus('b_w', false, true, { since: t1 }).data.unchanged, undefined);
    eq(casLog().batchStatus('b_w', false, true, { since: t2 }).data.unchanged, true);
}); });
test('every write gets a larger token than the previous one (clock moving forward)', function() { withClock(function() {
    pollBatch(); var r = table(LOG)[1], prev = '';
    for (var i = 0; i < 6; i++) {
        tick(1); var pct = 10 + i; eq(casLog().casRow(snapNow(r), { u_percent_complete: pct }), true);
        ok(get(r).u_cas_token > prev, 'token ' + i + ' increases'); prev = get(r).u_cas_token;
    }
}); });
test('failRows bulk write moves the token', function() { withClock(function() {
    pollBatch(); var t0 = logTok(); tick(3);
    var ids = table(LOG).filter(function(x) { return x.u_status === 'queued'; }).map(function(x) { return x.sys_id; });
    var res = casLog().failRows(ids.join(','), 'session_expired', '');
    ok(res.data.failed >= 1, 'rows failed');
    var r2 = casLog().batchStatus('b_w', false, true, { since: t0 });
    ok(r2.data.unchanged !== true, 'full answer'); ok(r2.data.token !== t0, 'token moved'); eq(r2.data.counts.queued, 0);
}); });
test('without u_cas_token: empty token, never unchanged', function() {
    pollBatch();
    var l = casLog(); l._casTok = false;
    var r1 = l.batchStatus('b_w', false, true, {});
    eq(r1.data.token, ''); eq(l.batchStatus('b_w', false, true, { since: '' }).data.unchanged, undefined);
    eq(l.batchStatus('b_w', false, true, { since: '1|130|0|x' }).data.unchanged, undefined);
});
test('token field length: 39 characters, fits u_cas_token (40)', function() {
    var t = casLog()._newCasToken(); eq(t.length, 39); ok(/^\d{13}[0-9a-f]{26}$/.test(t), t);
});

console.log('\nP4 — impactBanner (UI)');
var uiSrc = fs.readFileSync(path.join(ROOT, 'src', 'ui_page', 'pgi_plugin_updater.xhtml'), 'utf8');
function bannerFor(appData) {
    var m = uiSrc.match(/function impactBanner\(\)\{[\s\S]*?\n    \}\n/);
    if (!m) { throw new Error('impactBanner not found'); }
    var c = vm.createContext({ S: { appData: appData } });
    vm.runInContext(m[0] + '\nthis.out = impactBanner();', c);
    return c.out;
}
test('impactError -> "Dependency impact unavailable" (N04 unchanged)', function() {
    ok(bannerFor({ impactError: 'x', impact: null }).indexOf('Dependency impact unavailable') >= 0);
});
test('impact.truncated -> "Dependency impact may be incomplete"', function() {
    var h = bannerFor({ impact: { truncated: true } });
    ok(h.indexOf('Dependency impact may be incomplete') >= 0, h); ok(h.indexOf('role="status"') >= 0);
});
test('complete impact -> no banner; both -> the error wins', function() {
    eq(bannerFor({ impact: { truncated: false } }), ''); eq(bannerFor({}), '');
    ok(bannerFor({ impactError: 'x', impact: { truncated: true } }).indexOf('unavailable') >= 0);
});
test('UI: step 1 and step 2 render the banner; poll sends since only on a timer poll of the same view', function() {
    eq((uiSrc.match(/impactBanner\(\)/g) || []).length >= 3, true, 'banner used in both steps');
    ok(/if\(!full && S\.monTok && S\.monTok\.key===tkKey\)\{ params\.since=S\.monTok\.token; \}/.test(uiSrc), 'since condition');
    ok(/function startMonitorPolling\(\)\{[^\n]*S\.monTok=null; pollMonitor\(\)/.test(uiSrc), 'explicit start clears the token');
});


// ============================================================================
// Step 0.7 — S13 (state table), SEC1 (audit), SEC2 (job-only), SEC3 (reason codes)
// ============================================================================
var STATE = 'u_plugin_updater_state', AUDIT = 'u_plugin_updater_audit';
function stateRows() { return table(STATE); }
function sqProps() { put('sys_properties', { name: 'sn_appclient.apps_sync_progress', value: '0' }); put('sys_properties', { name: 'sn_appclient.apps_last_sync_time', value: '2026-12-21 09:00:00' }); }
function runningRow(startedAt, token) {
    return put(STATE, { sys_id: SYNC_ID, u_key: 'store_sync', u_state: 'running', u_started_at: startedAt, u_finished_at: '', u_message: '', u_by: 'other', u_cas_token: token || ('1766307000000' + 'b'.repeat(26)) });
}

console.log('\nS13 — Store sync lock in the state table');
test('start: lock row written with a 39-character token, no property touched, job queued', function() {
    sqProps();
    var r = new NPUStoreSync().start();
    eq(r.ok, true); eq(r.data.queued, true);
    eq(stateRows().length, 1); var st = stateRows()[0];
    eq(st.u_key, 'store_sync'); eq(st.u_state, 'running'); eq(st.u_started_at, NOW);
    eq(st.u_cas_token.length, 39, 'token length'); ok(/^\d{13}[0-9a-f]{26}$/.test(st.u_cas_token), 'token shape');
    eq(table('sys_properties').filter(function(p) { return p.name.indexOf('x_npu') === 0; }).length, 0, 'x_npu property written');
    ok(table('sysauto_script')[0].script.indexOf("new global.NPUBase()._storeSync().finish(") > 0, 'job calls finish');
    ok(table('sysauto_script')[0].script.indexOf('sys_properties') < 0, 'job no longer writes the property');
});
test('second start while running: alreadyRunning, not external, one job only', function() {
    sqProps();
    var s = new NPUStoreSync();
    s.start();
    var r = s.start();
    eq(r.data.alreadyRunning, true); eq(r.data.external, false); eq(table('sysauto_script').length, 1, 'jobs');
});
test('two starts that read the same snapshot: only one wins the CAS', function() {
    var s = new NPUStoreSync();
    eq(s._casSyncState({ state: 'running', startedAt: NOW, by: 'a' }, null), 'won', 'first creation');
    var snap = s._readSyncState();
    eq(s._casSyncState({ state: 'running', startedAt: NOW, by: 'b' }, snap), 'won', 'first writer');
    var winner = s._readSyncState().token;
    eq(s._casSyncState({ state: 'running', startedAt: NOW, by: 'c' }, snap), 'lost', 'second writer, same snapshot');
    eq(s._readSyncState().token, winner, 'the winner row is untouched'); eq(s._readSyncState().by, 'b');
});
test('concurrent first creation: the fixed sys_id makes the loser insert fail -> lost', function() {
    var s = new NPUStoreSync();
    eq(s._casSyncState({ state: 'running', startedAt: NOW, by: 'a' }, null), 'won');
    eq(s._casSyncState({ state: 'running', startedAt: NOW, by: 'b' }, null), 'lost');
    eq(stateRows().length, 1, 'one row'); eq(stateRows()[0].u_by, 'a');
});
test('the CAS sees its own write although updateMultiple leaves sys_mod_count alone', function() {
    var s = new NPUStoreSync();
    s._casSyncState({ state: 'running', startedAt: NOW, by: 'a' }, null);
    var before = stateRows()[0].u_cas_token, mod = stateRows()[0].sys_mod_count;
    eq(s._casSyncState({ state: 'done', startedAt: NOW, by: 'a' }, s._readSyncState()), 'won');
    ok(stateRows()[0].u_cas_token !== before, 'token moved'); eq(stateRows()[0].sys_mod_count, mod, 'sys_mod_count unchanged (platform behaviour)');
    eq(stateRows()[0].u_state, 'done');
});
test('lock older than the TTL (40 min) does not block: a new sync starts and replaces it', function() {
    sqProps(); runningRow('2026-12-21 09:20:00');
    var r = new NPUStoreSync().start();
    eq(r.data.queued, true); eq(stateRows().length, 1); eq(stateRows()[0].u_started_at, NOW); eq(stateRows()[0].u_by, 'admin');
});
test('fresh lock of someone else (5 min): alreadyRunning', function() {
    sqProps(); runningRow('2026-12-21 09:55:00');
    var r = new NPUStoreSync().start();
    eq(r.data.alreadyRunning, true); eq(r.data.external, false); eq(r.data.startedAt, '2026-12-21 09:55:00'); eq(table('sysauto_script').length, 0);
});
test('finish: own sync -> outcome written; another sync -> not overwritten', function() {
    var s = new NPUStoreSync();
    s._casSyncState({ state: 'running', startedAt: '2026-12-21 09:00:00', by: 'a' }, null);
    eq(s.finish('2026-12-21 08:00:00', 'done', ''), false, 'foreign startedAt');
    eq(stateRows()[0].u_state, 'running');
    eq(s.finish('2026-12-21 09:00:00', 'error', 'boom'), true);
    eq(stateRows()[0].u_state, 'error'); eq(stateRows()[0].u_message, 'boom'); eq(stateRows()[0].u_finished_at, NOW);
});
test('finish retries after a lost CAS and stops at 3 attempts', function() {
    var s = new NPUStoreSync(), calls = 0, real = s._casSyncState;
    s._casSyncState({ state: 'running', startedAt: '2026-12-21 09:00:00', by: 'a' }, null);
    s._casSyncState = function(st, exp) { calls++; return calls === 1 ? 'lost' : real.call(s, st, exp); };
    eq(s.finish('2026-12-21 09:00:00', 'done', ''), true); eq(calls, 2);
    s._casSyncState = function() { calls++; return 'lost'; }; calls = 0;
    eq(s.finish('2026-12-21 09:00:00', 'done', ''), false); eq(calls, 3);
});
test('state table missing or not writable: start refuses, no job, no lock', function() {
    sqProps(); INVALID_TABLES[STATE] = true;
    try { var r = new NPUStoreSync().start(); } finally { INVALID_TABLES = {}; }
    eq(r.ok, false); ok(r.error.indexOf('Could not record the sync state') === 0, r.error); eq(table('sysauto_script').length, 0);
});
test('job creation failure releases the lock with the error outcome', function() {
    sqProps(); IGNORE_NEW_GUID = true;
    try { var r = new NPUStoreSync().start(); } finally { IGNORE_NEW_GUID = false; }
    eq(r.ok, false); eq(stateRows()[0].u_state, 'error'); ok(stateRows()[0].u_message.length > 0, 'message');
});
test('progress reads the state from the table (running lock, then dead after the TTL)', function() {
    sqProps(); runningRow('2026-12-21 09:55:00');
    var a = new NPUStoreSync().progress().data; eq(a.outcome, 'running'); eq(a.running, true); eq(a.external, false);
    reset(); sqProps(); runningRow('2026-12-21 09:00:00');
    var b = new NPUStoreSync().progress().data; eq(b.outcome, 'error'); ok(b.message.indexOf('timed out') > 0, b.message);
});

console.log('\nSEC1 — release leaves a persistent audit record');
function auditRows() { return table(AUDIT); }
function releaseFixture() {
    lockOwner(3);
    put('sys_store_app', { sys_id: APP, name: 'App One', scope: 'x_one', version: '1.0.0', latest_version: '2.0.0', active: 'true' });
    table('sys_execution_tracker')[0].sys_updated_on = OLD;
}
test('successful release: one audit row with who, instance, tracker, app, locks, backup and result', function() {
    releaseFixture();
    var r = new NPUQueueHealth().release(TRK);
    ok(r.released === true, 'released: ' + JSON.stringify(r));
    eq(auditRows().length, 1); var a = auditRows()[0];
    eq(a.u_action, 'release_operation'); eq(a.u_user, gs.getUserID()); eq(a.u_instance, 'demoinstance01'); eq(a.u_tracker, TRK);
    eq(a.u_app, 'App One (x_one)'); eq(a.u_app_version, '2.0.0'); eq(parseInt(a.u_locks, 10), 3); eq(parseInt(a.u_locks_released, 10), 3);
    eq(a.u_backup_id, r.backupId); ok(a.u_backup_id.length === 32, 'backup id is the attachment sys_id');
    eq(a.u_result, r.ok ? 'released' : 'partial');
});
test('the attempt row exists before the first change (written first)', function() {
    releaseFixture();
    var q = new NPUQueueHealth(), seen = null, real = q._planChanged, calls = 0;
    q._planChanged = function(p) { calls++; if (calls === 2) { seen = auditRows().length && auditRows()[0].u_result; } return real.call(q, p); };
    q.release(TRK);
    eq(seen, 'attempt', 'at the second plan check (after the backup) the row is already there');
});
test('audit row cannot be saved: nothing is changed, release refused', function() {
    releaseFixture();
    var q = new NPUQueueHealth(); q._auditWrite = function() { return false; };
    var r = q.release(TRK);
    eq(r.ok, false); eq(r.released, false); ok(r.error.indexOf('audit record could not be saved') >= 0, r.error);
    eq(table('sys_padlock').length, 3, 'locks untouched'); eq(table('sys_attachment').length, 0, 'no backup'); eq(table('sys_execution_tracker')[0].state, '1', 'tracker untouched');
});
test('plan refused (non-root): a refused audit row, nothing changed', function() {
    releaseFixture(); table('sys_execution_tracker')[0].parent = 'ffff0000000000000000000000000006';
    var r = new NPUQueueHealth().release(TRK);
    eq(r.ok, false); eq(auditRows().length, 1); eq(auditRows()[0].u_result, 'refused'); eq(auditRows()[0].u_tracker, TRK);
    ok(auditRows()[0].u_detail.indexOf('not the root') > 0, auditRows()[0].u_detail); eq(table('sys_padlock').length, 3);
});
test('nothing to release: ok and no audit row', function() {
    put('sys_execution_tracker', { sys_id: TRK, state: '2', type: 'sys.applifecycle.operation', parent: '', sys_updated_on: OLD, detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0' });
    var r = new NPUQueueHealth().release(TRK);
    eq(r.ok, true); eq(r.released, false); eq(auditRows().length, 0);
});
test('an exception in the body ends the audit row as error and is rethrown', function() {
    releaseFixture();
    var q = new NPUQueueHealth(); q._planChanged = (function(real) { var n = 0; return function(p) { n++; if (n === 2) { throw new Error('boom'); } return real.call(q, p); }; })(q._planChanged);
    var thrown = '';
    try { q.release(TRK); } catch (e) { thrown = '' + e.message; }
    eq(thrown, 'boom'); eq(auditRows().length, 1); eq(auditRows()[0].u_result, 'error'); ok(auditRows()[0].u_detail.indexOf('boom') >= 0);
});
test('security_admin is not required: an admin without it can release', function() {
    releaseFixture(); HAS_ROLE = ['admin'];
    var r = new NPUQueueHealth().release(TRK); eq(r.released, true);
});

console.log('\nSEC2 — the monitor job is not client-callable');
var Facade = (function() {
    var c2 = vm.createContext({ GlideRecord: GlideRecord, GlideAggregate: GlideAggregate, GlideDateTime: GlideDateTime, gs: gs, Class: Class, Object: Object, JSON: JSON,
        Math: Math, parseInt: parseInt, isNaN: isNaN, Error: Error, String: String, Number: Number, Array: Array, AbstractAjaxProcessor: function() {} });
    vm.runInContext(fs.readFileSync(path.join(SI, 'PluginUpdaterAjax.js'), 'utf8') + '\nthis.F = PluginUpdaterAjax;', c2);
    return c2.F;
})();
test('façade has no getInstanceInfo / monitorBatches / _guardServer; the other 18 endpoints remain', function() {
    var proto = Facade.prototype;
    ['getInstanceInfo', 'monitorBatches', '_guardServer'].forEach(function(m) { eq(typeof proto[m], 'undefined', m); });
    ['getUpdatableApps', 'getUpdateImpact', 'getHomeData', 'syncStore', 'getSyncProgress', 'createBatch', 'getMyLatestBatch', 'getActiveBatch', 'listBatches',
     'getBatchStatus', 'cancelRemaining', 'claimRow', 'findLaunch', 'attachWorker', 'failRow', 'failRows', 'getQueueHealth', 'releaseStuckOperation'].forEach(function(m) { eq(typeof proto[m], 'function', m); });
});
test('runJob: admin runs the reconciler; a caller without admin is refused with gs.error', function() {
    var r = new NPUReconciler().runJob(); eq(r.ok, true); ok(r.data.hasOwnProperty('checked'), 'checked');
    HAS_ROLE = [];
    try { var f = new NPUReconciler().runJob(); } finally { HAS_ROLE = ['admin']; }
    eq(f.ok, false); eq(f.code, 'forbidden'); ok(logLines.some(function(l) { return l.indexOf('E [PluginUpdater] monitorBatches aborted') === 0; }), 'logged as error');
});
test('the job script entry point is a module call: NPUBase()._reconciler().runJob()', function() {
    eq(typeof new ctx.NPUBase()._reconciler().runJob, 'function');
});

console.log('\nSEC3 — the client sends reason codes, the server composes the log text');
function queuedRow() { return row({ batch: 'b_s3', status: 'queued', started: '2026-12-21 09:00:00' }); }
test('http_rejected + 400: text composed by the server with the status', function() {
    var r = queuedRow(); var res = new NPUInstallLog().failRow(r.sys_id, 'http_rejected', '400');
    eq(res.ok, true); eq(get(r).u_status, 'failed'); eq(get(r).u_error_message, 'The platform rejected the install request (HTTP 400).');
});
test('status outside 100-599 or not an integer is dropped, never copied', function() {
    var m = new NPUInstallLog();
    eq(m.failMessage('http_rejected', '999'), 'The platform rejected the install request.');
    eq(m.failMessage('http_rejected', '<script>'), 'The platform rejected the install request.');
    eq(m.failMessage('retries_exhausted', 503), 'The platform kept rejecting the install request after 8 retries (HTTP 503).');
    eq(m.failMessage('http_rejected', ''), 'The platform rejected the install request.');
});
test('unknown or malformed reason code: bad_request, row untouched', function() {
    var r = queuedRow(), m = new NPUInstallLog();
    ['nope', '', 'http_rejected; DROP', 'constructor', '__proto__', 'HTTP_REJECTED'].forEach(function(c) {
        var res = m.failRow(r.sys_id, c, ''); eq(res.code, 'bad_request', c);
    });
    eq(get(r).u_status, 'queued'); eq(get(r).u_error_message, '');
    eq(m.failRows(r.sys_id, 'free text from the browser', '').code, 'bad_request');
});
test('failRows: session_expired and batch_timeout compose the text, no client text accepted', function() {
    var a = queuedRow(), b = queuedRow(), m = new NPUInstallLog();
    var res = m.failRows(a.sys_id + ',' + b.sys_id, 'session_expired', '');
    eq(res.ok, true); eq(res.data.failed, 2); eq(get(a).u_error_message, 'Not launched: the session expired during the launch.');
    var c = queuedRow(); m.failRows(c.sys_id, 'batch_timeout', '');
    eq(get(c).u_error_message, 'Not launched: the server took too long to create the batch. Launch the application again.');
});
test('every reason the UI can send is known to the server', function() {
    var codes = {}; (uiSrc.match(/'(launch_timeout|reserve_failed|no_progress_id|http_rejected|unverified_after_error|retries_exhausted|session_expired|batch_timeout|launch_failed)'/g) || []).forEach(function(c) { codes[c.replace(/'/g, '')] = true; });
    ok(Object.keys(codes).length >= 8, 'codes in the UI: ' + Object.keys(codes).join(','));
    Object.keys(codes).forEach(function(c) { ok(new NPUInstallLog().failMessage(c, '') !== '', 'server knows ' + c); });
});
test('UI: no free text goes to failRow/failRows; the codes reach the right call sites', function() {
    ok(!/ajax\('failRows?',\{[^}]*message:/.test(uiSrc), 'no message: parameter on failRow(s)');
    ok(/ajax\('failRow',\{ log_sys_id:item\.logSysId, reason:reason\|\|'launch_failed', http_status:\(status\|\|''\) \}/.test(uiSrc), 'failRow params');
    ok(/failTrigger\(L, item, ctl, 'HTTP ' \+ r\.status \+ ' — ' \+ msg, done, 'http_rejected', r\.status\)/.test(uiSrc), 'http_rejected carries the status');
    ok(/failTrigger\(L, item, ctl, 'Still rejected after '\+MAX\+' retries — ' \+ msg, done, 'retries_exhausted', status\)/.test(uiSrc), 'retries_exhausted carries the status');
});

// ---- 0.8a (c): helper h() con escaping di default (UI) ----
console.log('\n0.8a — h() / raw() (escaping by default)');
function uiHelpers() {
    var parts = [/    function esc\(s\)\{[^\n]*\n/, /    function Raw\(s\)\{[^\n]*\n/, /    function raw\(v\)\{[^\n]*\n/, /    function h\(tpl\)\{[\s\S]*?\n    \}\n/].map(function(r) {
        var m = uiSrc.match(r); if (!m) { throw new Error('helper not found: ' + r); } return m[0];
    });
    return vm.runInNewContext(parts.join('\n') + '\n({ h: h, raw: raw, esc: esc })', {});
}
test('h(): <, &, double and single quotes are escaped', function() {
    var H = uiHelpers();
    eq(H.h('<td>{}</td>', '<b>&"\'x</b>'), '<td>&lt;b&gt;&amp;&quot;\'x&lt;/b&gt;</td>');
    eq(H.h('<a title="{}">', 'a"b onload="x'), '<a title="a&quot;b onload=&quot;x">');
});
test('h(): null, undefined, 0 and false', function() {
    var H = uiHelpers();
    eq(H.h('[{}][{}][{}][{}]', null, undefined, 0, false), '[][][0][false]');
});
test('h(): raw() inserts the fragment as is; a plain string with markup is escaped', function() {
    var H = uiHelpers();
    eq(H.h('<p>{}</p>', H.raw('<b>ok</b>')), '<p><b>ok</b></p>');
    eq(H.h('<p>{}</p>', '<b>no</b>'), '<p>&lt;b&gt;no&lt;/b&gt;</p>');
    eq(H.h('{}', H.raw(H.h('<i>{}</i>', '<x>'))), '<i>&lt;x&gt;</i>', 'a nested h() result goes through raw()');
});
test('h(): positional order, values are not re-scanned, a mismatch throws', function() {
    var H = uiHelpers();
    eq(H.h('{}-{}-{}', 'a', 'b', 'c'), 'a-b-c');
    eq(H.h('<x>{}</x><y>{}</y>', '{}', 'z'), '<x>{}</x><y>z</y>', 'a value containing {} is not expanded');
    eq(H.h('{}$&{}', '$1', '$&'), '$1$&$&amp;', 'replacement patterns in values stay literal (the & of the value is escaped)');
    var threw = 0;
    try { H.h('<a>{}</a>'); } catch (e) { threw++; }
    try { H.h('<a>{}</a>', 'x', 'y'); } catch (e) { threw++; }
    eq(threw, 2, 'too few and too many values both throw');
});
test('h(): raw(x) keeps the old concatenation semantics (raw(null) is "null" as in "a"+null)', function() {
    var H = uiHelpers();
    eq(H.h('{}', H.raw(null)), 'null'); eq(H.h('{}', H.raw(5)), '5');
});
test('UI source: no ${ and no backtick outside comments; esc() only inside h() (also enforced by tools/check.js)', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'), uiSrc.lastIndexOf('</script>')).replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    ok(code.indexOf('${') < 0, 'no ${ in the script');
    ok(code.indexOf('`') < 0, 'no backtick in the script');
    eq((code.match(/\besc\(/g) || []).length, 2, 'esc( appears twice: the definition and the call inside h()');
});

// ---- Step 0.8b — pulizia (C6-C8) ----
test('UI 0.8b (C6): unused CSS is gone; the classes still used stay', function() {
    var css = uiSrc.slice(0, uiSrc.indexOf('</style>'));
    ['.cap-note-inline', '.pill-success', '.pill-in_progress', '.impact-panel', '.accent-num'].forEach(function(c) {
        ok(css.indexOf(c) < 0, c + ' removed');
    });
    ['.pill-complete', '.pill-queued', '.impact-list', '.cap-note{'].forEach(function(c) {
        ok(css.indexOf(c) >= 0, c + ' still present');
    });
});
test('UI 0.8b (C7): no S.loadedHome (it was always true when the Home tab could be clicked)', function() {
    ok(uiSrc.indexOf('loadedHome') < 0);
});
test('UI 0.8b (C8): no function declaration inside a block (strict mode)', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'), uiSrc.lastIndexOf('</script>')).replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    var lines = code.split('\n'), depthStack = [], bad = [];
    // pila delle graffe: 'f' = corpo di funzione/modulo, 'b' = blocco if/else/for/while/try
    var re = /\{|\}|\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g, m, i, prev;
    var flat = code, pos = 0;
    while ((m = re.exec(flat))) {
        if (m[0] === '{') {
            var before = flat.slice(Math.max(0, m.index - 80), m.index);
            var isFn = /\)\s*$/.test(before) && /\bfunction\b[^(]*\([^()]*\)\s*$/.test(before);
            var isBlk = /(\bif\s*\([^{}]*\)|\belse|\bfor\s*\([^{}]*\)|\bwhile\s*\([^{}]*\)|\btry|\bcatch\s*\([^)]*\)|\bfinally|\bdo)\s*$/.test(before);
            depthStack.push(isBlk && !isFn ? 'b' : 'f');
        } else if (m[0] === '}') { depthStack.pop(); }
        else if (depthStack.length && depthStack[depthStack.length - 1] === 'b') { bad.push(m[1]); }
    }
    eq(bad.join(','), '', 'function declarations directly inside a block');
});

// ---- Step 0.8b — accessibilità (A1, A2) ----
test('UI 0.8b (A1): the live region is page-level (outside every .view) and announce() is called for sync and launch outcomes', function() {
    var html = uiSrc.slice(uiSrc.indexOf('<div id="app">'), uiSrc.indexOf('<script>'));
    eq((html.match(/id="mon-live"/g) || []).length, 1, 'one live region');
    var firstView = html.indexOf('<div class="view');
    ok(html.indexOf('id="mon-live"') < firstView, 'before the first view, so never inside a hidden one');
    ok(/id="mon-live" class="sr-only" role="status" aria-live="polite"/.test(html));
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/function done\(\)\{\s*renderSync\(100,'Finished'\);\s*Render\.announce\(/.test(code), 'sync finished is announced');
    ok(/function finishSync\(msgHtml\)\{[^}]*Render\.announce\(/.test(code), 'sync failure is announced');
    ok(/function finishLaunch\(L, msg\)\{[\s\S]*?Render\.announce\(/.test(code), 'launch end is announced');
});
test('UI 0.8b (A2): aria-current on the nav tabs, progressbar semantics, no aria-checked on the native checkbox, decorative svg hidden', function() {
    var html = uiSrc.slice(0, uiSrc.indexOf('<script>')), code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/id="tab-home" aria-current="page"/.test(html), 'initial tab');
    ok(/setAttribute\('aria-current','page'\)/.test(code) && /removeAttribute\('aria-current'\)/.test(code), 'showView moves it');
    var bars = code.match(/<div class="prog-wrap"[^>]*>/g) || [];
    eq(bars.length, 4, 'four progress bars in the script');
    bars.forEach(function(b) {
        ok(/role="progressbar"/.test(b) && /aria-valuemin="0"/.test(b) && /aria-valuemax="100"/.test(b) && /aria-valuenow="\{\}"/.test(b) && /aria-label="/.test(b), b);
    });
    ok(code.indexOf('aria-checked') < 0 && html.indexOf('aria-checked') < 0, 'no aria-checked');
    ok(/<svg [^>]*aria-hidden="true"/.test(html), 'refresh svg');
});
test('UI 0.8b (A2): a progress bar built with h() carries the escaped application name and a numeric valuenow', function() {
    var H = uiHelpers();
    var out = H.h('<div class="prog-wrap" role="progressbar" aria-label="Progress of {}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="{}"></div>', 'Tom & "Jerry" <b>', H.raw(parseInt('42%', 10) || 0));
    ok(out.indexOf('aria-label="Progress of Tom &amp; &quot;Jerry&quot; &lt;b&gt;"') >= 0, out);
    ok(out.indexOf('aria-valuenow="42"') >= 0);
});

// ---- Step 0.8b — UI Page U11, U16, U17, U18 ----
test('UI 0.8b (U11): #app uses overflow:clip so the sticky nav can stick (hidden kept as fallback)', function() {
    var m = /\n#app\{[^}]*\}/.exec(uiSrc);
    ok(m && /overflow:hidden;overflow:clip;/.test(m[0]), 'the #app rule has hidden then clip');
});
test('UI 0.8b (U16): Step 1 ignores a shared sort by status (the column exists only in Step 2)', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/var sorted=\(S\.wizSort && S\.wizSort\.k==='status'\) \? base : appSortRows\(base\);/.test(code));
    // lo Step 2 continua a ordinare per stato
    ok(/var all=appSortRows\(filteredApps\(\)\)/.test(code));
    ok(/if\(k==='status'\)\{ if\(!iff\) iff=inFlightSet\(\);/.test(code));
});
test('UI 0.8b (U17): a queue-health exception shows its text, not the word "error"', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/if\(q\.reason==='error' && q\.error\)\{ meta\.push\(h\('\{\}', q\.error\)\); \}\s*else if\(q\.reason\)\{ meta\.push\(h\('\{\}', q\.reason\)\); \}/.test(code));
    // il contratto del server non cambia: reason 'error' + error
    ok(/reason: 'error', error: '' \+ e/.test(require('fs').readFileSync(__dirname + '/../src/script_include/PluginUpdaterAjax.js', 'utf8')));
});
test('UI 0.8b (U18): the confirmation dialog passes the lists as extraHtml, never inside the <p> body', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/bodyHtml: baseHtml,\s*extraHtml: selectedHtml \+ unionHtml,/.test(code));
    ok(code.indexOf('baseHtml + selectedHtml') < 0);
});

// ---- Step 0.8b — Monitor U9, U10 ----
test('UI 0.8b (U9): changing batch replaces the previous table with a placeholder and hides Cancel queued', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    var m = /function selectMonBatch\(batch\)\{([\s\S]*?)\n    \}\n/.exec(code);
    ok(m, 'selectMonBatch found');
    var body = m[1];
    ok(/if\(batch!==S\.currentBatch\)\{[\s\S]*S\.monData=null;/.test(body), 'state reset kept');
    ok(/if\(batch\)\{\s*var mb=\$\('mon-body'\);[^}]*Loading batch/.test(body), 'placeholder only for a real batch');
    ok(/\$\('mon-cancel'\);[^}]*style\.display='none'/.test(body), 'Cancel queued hidden');
    ok(body.indexOf('S.currentBatch=batch') > body.indexOf('Loading batch'), 'placeholder is set while the old batch is still known');
});
test('UI 0.8b (U10): a failed poll gives the final-tree flag back and retries even when the batch is no longer active', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/var hadNeedFull=!!S\.monNeedFull;\s*var full=force \|\| S\.monDepsBatch!==batch \|\| hadNeedFull;\s*S\.monNeedFull=false;/.test(code), 'flag read before the reset');
    ok(/if\(hadNeedFull\)\{ S\.monNeedFull=true; \}\s*var wasActive=/.test(code.replace(/var wasActive =/, 'var wasActive=')), 'flag restored on failure');
    ok(/if\(wasActive \|\| hadNeedFull\)\{ S\.monTimer=setTimeout\(pollMonitor, wait\); \}/.test(code), 'retry also when needed');
});

// ---- Step 0.8b — Wizard U14 ----
test('UI 0.8b (U14): the impact callback opens the confirmation only on Step 2 and with no other dialog open', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/S\.confirmLoading=false; updateSelCount\(\);\s*if\(S\.launching\) return;\s*(?:\/\/[^\n]*\s*)*if\(Router\.activeView\(\)!=='wizard2' \|\| \$\('modal-back'\)\) return;/.test(code));
    ok(/activeView:activeView/.test(code), 'Router exports activeView');
    ok(/data-view="wizard2"/.test(uiSrc), 'the view is called wizard2');
});

// ---- Step 0.8b — Launch U7, U8: il modulo Launch eseguito in un sandbox (server, fetch e timer simulati) ----
function launchSandbox(fetchImpl) {
    var start = uiSrc.indexOf('  Launch = (function(){');
    var end = uiSrc.indexOf('\n  })();', start) + '\n  })();'.length;
    var src = uiSrc.slice(start, end).replace('return { startInstalls:startInstalls };', 'return { startInstalls:startInstalls, launchOne:launchOne };');
    ok(src.indexOf('launchOne:launchOne') > 0, 'module found');
    // promessa sincrona: la catena di fetch si esegue senza microtask
    function SP(state, val) { this.st = state; this.v = val; }
    SP.resolve = function(v) { return new SP('ok', v); };
    SP.reject = function(v) { return new SP('err', v); };
    SP.prototype.then = function(f, r) {
        var h = this.st === 'ok' ? f : r;
        if (!h) { return this; }
        try { var o = h(this.v); return (o instanceof SP) ? o : SP.resolve(o); } catch (e) { return SP.reject(e); }
    };
    SP.prototype['catch'] = function(r) { return this.then(null, r); };
    var timers = [], nextId = 1, ajaxCalls = [], pending = [], fetchCalls = [];
    var H = uiHelpers();
    var any = function() { return { style: {}, innerHTML: '', classList: { toggle: function() {}, add: function() {}, remove: function() {} }, setAttribute: function() {}, querySelector: function() { return null; } }; };
    var ctx = {
        S: { launch: null, launching: true, page: {}, pageSize: {}, appData: { apps: [] } },
        window: { g_ck: '' },
        Render: { $: any, once: function(fn) { var c = false; return function() { if (c) { return; } c = true; return fn.apply(this, arguments); }; },
                  plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); }, statusPill: function() { return ''; }, h: H.h, raw: H.raw,
                  announce: function() {}, restoreFocus: function() {} },
        Api: { ajax: function(method, params, cb) {
            ajaxCalls.push({ method: method, params: params });
            if (method === 'claimRow') { cb(null, {}, { ok: true }); } else { pending.push({ method: method, cb: cb }); }
        } },
        Wizard: {}, Monitor: {}, Router: {},
        setTimeout: function(fn, ms) { var t = { id: nextId++, fn: fn, ms: ms }; timers.push(t); return t.id; },
        clearTimeout: function(id) { for (var i = 0; i < timers.length; i++) { if (timers[i].id === id) { timers.splice(i, 1); return; } } },
        AbortController: function() { this.signal = {}; this.abort = function() {}; },
        fetch: function(url, opts) {
            fetchCalls.push({ url: url, body: opts && opts.body });
            var r = fetchImpl(fetchCalls.length, url, opts);
            return SP.resolve({ type: 'basic', status: r.status, headers: { get: function() { return 'application/json'; } },
                                json: function() { return SP.resolve(r.body); }, text: function() { return SP.resolve(''); } });
        },
        Launch: null
    };
    vm.runInNewContext('var Launch;\n' + src + '\n', ctx);
    var item = { logSysId: 'e0000000000000000000000000000000', app: { sysId: 'a0000000000000000000000000000001', name: 'App 01', scope: 'x_app_01', latest: '1.1.0' } };
    var L = { total: 1, triggered: 0, failed: 0, skipped: 0, notQueued: 0, errors: [], whyOpen: {}, queue: [], stopped: '', batch: 'b', running: true };
    ctx.S.launch = L;
    var done = 0;
    return {
        L: L, item: item, ajaxCalls: ajaxCalls, pending: pending, fetchCalls: fetchCalls, timers: timers,
        run: function() { ctx.Launch.launchOne(L, item, function() { done++; }); },
        done: function() { return done; },
        timer: function(ms) { for (var i = 0; i < timers.length; i++) { if (timers[i].ms === ms) { return timers[i]; } } return null; },
        calls: function(m) { return ajaxCalls.filter(function(c) { return c.method === m; }).length; },
        answer: function(m, e, d, env) { for (var i = 0; i < pending.length; i++) { if (pending[i].method === m) { var p = pending.splice(i, 1)[0]; p.cb(e, d, env || null); return; } } throw new Error('no pending ' + m); }
    };
}
test('UI 0.8b (U7): the watchdog firing while failRow is in flight does not count the app twice', function() {
    var sb = launchSandbox(function() { return { status: 400, body: { error: { message: 'Not allowed' } } }; });
    sb.run();
    eq(sb.L.failed, 1, 'counted once by the rejection');
    eq(sb.calls('failRow'), 1);
    var g = sb.timer(120000); ok(g, 'the 120 s watchdog is still armed (failRow has not answered)');
    g.fn();
    eq(sb.L.failed, 1, 'the watchdog does not count it again');
    eq(sb.calls('failRow'), 1, 'and does not send a second failRow');
    eq(sb.L.errors.length, 1);
    sb.answer('failRow', null, {}, { ok: true });
    eq(sb.done(), 1, 'the item advances exactly once');
});
test('UI 0.8b (U7): the watchdog firing while failRows (session expired) is in flight does not add a failure', function() {
    var sb = launchSandbox(function() { return { status: 401, body: {} }; });
    sb.run();
    eq(sb.calls('failRows'), 1);
    eq(sb.L.failed, 0, 'failRows has not answered yet');
    sb.timer(120000).fn();
    eq(sb.L.failed, 0); eq(sb.calls('failRow'), 0, 'no failRow from the watchdog'); eq(sb.L.errors.length, 0);
    sb.answer('failRows', null, {}, { ok: true });
    eq(sb.L.failed, 1, 'counted once, by the session path'); eq(sb.L.errors.length, 1); eq(sb.done(), 1);
});
test('UI 0.8b (U7): a 200 without progress id (no_progress_id) followed by the watchdog is still one failure', function() {
    var sb = launchSandbox(function() { return { status: 200, body: { result: { links: {} } } }; });
    // la POST e' accettata ma senza progress id -> failTrigger no_progress_id; il watchdog non raddoppia
    sb.run();
    eq(sb.L.failed, 1); sb.timer(120000).fn(); eq(sb.L.failed, 1);
});
test('UI 0.8b (U8): a transient retry keeps the offering id, so it costs one POST, not two', function() {
    var sb = launchSandbox(function(n) {
        if (n === 1) { return { status: 400, body: { error: { message: 'Offering required [off123]' } } }; }
        return { status: 409, body: { error: { message: 'conflict' } } };
    });
    sb.run();
    eq(sb.fetchCalls.length, 2, 'first POST (no offering), then the POST with the offering');
    eq(sb.fetchCalls[0].body, undefined);
    eq(sb.fetchCalls[1].body, '{"offering":"off123"}');
    var t = sb.timer(2000); ok(t, 'a retry is scheduled after the 409');
    t.fn();
    eq(sb.fetchCalls.length, 3);
    eq(sb.fetchCalls[2].body, '{"offering":"off123"}', 'the retry carries the offering');
});

// ---- Step 0.8b — Sync U15: il modulo Sync in un sandbox ----
function syncSandbox(progressSeq) {
    var start = uiSrc.indexOf('  Sync = (function(){');
    var end = uiSrc.indexOf('\n  })();', start) + '\n  })();'.length;
    var src = uiSrc.slice(start, end);
    ok(src.indexOf('return { syncStore:syncStore };') > 0, 'module found');
    var H = uiHelpers(), timers = [], refreshed = 0, announced = [], polls = 0;
    var btn = { disabled: false, textContent: '' };
    var ctx = {
        S: { syncing: false, syncView: null },
        Render: { $: function(id) { return id === 'home-sync' ? btn : { innerHTML: '' }; }, h: H.h, raw: H.raw, announce: function(m) { announced.push(m); } },
        Api: { ajax: function(method, params, cb) {
            if (method === 'syncStore') { cb(null, { startedAt: 't1' }, { ok: true }); }
            else if (method === 'getSyncProgress') { var p = progressSeq[Math.min(polls++, progressSeq.length - 1)]; cb(null, p, { ok: true }); }
            else { throw new Error('unexpected ' + method); }
        } },
        Router: { refresh: function() { refreshed++; } },
        setTimeout: function(fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; }
    };
    vm.runInNewContext('var Sync;\n' + src.replace('return { syncStore:syncStore };', 'return { syncStore:syncStore };') + '\nthis.__sync = Sync;', ctx);
    return {
        S: ctx.S, announced: announced, refreshed: function() { return refreshed; },
        start: function() { ctx.__sync.syncStore(); },
        next: function() { var t = timers.shift(); ok(t, 'a timer is pending'); t.fn(); return t.ms; },
        pending: function() { return timers.map(function(t) { return t.ms; }); },
        html: function() { return (ctx.S.syncView && ctx.S.syncView.html) || ''; }
    };
}
test('UI 0.8b (U15): while the server says running but the platform progress is 0 the wait message is shown, then the real phases', function() {
    var sb = syncSandbox([
        { running: true, pct: 0, outcome: 'running', startedAt: 't1' },
        { running: true, pct: 40, outcome: 'running', startedAt: 't1' },
        { running: true, pct: 0, outcome: 'running', startedAt: 't1' },
        { running: false, pct: 100, outcome: 'done', startedAt: 't1' }
    ]);
    sb.start();
    sb.next();   // primo poll: job non ancora partito
    ok(sb.html().indexOf('Waiting for the sync job to start') >= 0, sb.html());
    ok(sb.html().indexOf('Updating the application catalog') < 0, 'not "Updating" yet');
    sb.next();   // 40%
    ok(sb.html().indexOf('Updating the application catalog') >= 0 && sb.html().indexOf('40%') >= 0);
    sb.next();   // tornata a 0, il job non ha ancora scritto l'esito
    ok(sb.html().indexOf('Finishing') >= 0, sb.html());
});
test('UI 0.8b (U15): after "Finished" the progress bar is cleared before the Home refresh, so it does not come back at 100%', function() {
    var sb = syncSandbox([{ running: false, pct: 100, outcome: 'done', startedAt: 't1' }]);
    sb.start(); sb.next();
    ok(sb.html().indexOf('Finished') >= 0 && sb.html().indexOf('aria-valuenow="100"') >= 0, 'Finished shown at 100%');
    eq(sb.announced.pop(), 'Store sync finished.');
    eq(sb.refreshed(), 0, 'refresh is delayed by 700 ms');
    eq(sb.pending()[0], 700);
    sb.next();
    eq(sb.S.syncView, null, 'syncView cleared before the refresh');
    eq(sb.refreshed(), 1);
});
test('UI 0.8b (U15): a sync started from the Application Manager (external) is still followed from the first running answer', function() {
    var sb = syncSandbox([{ running: true, external: true, pct: 0, outcome: 'running' }]);
    sb.start(); sb.next();
    ok(sb.html().indexOf('Updating the application catalog') >= 0, sb.html());
});

console.log('\n' + (count - failures) + '/' + count + ' passed');
process.exit(failures ? 1 : 0);
