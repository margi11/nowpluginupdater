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
var gs = {
    hoursAgo: function(h) { return fromMs(toMs(NOW) - h * 3600000); },
    daysAgoStart: function(d) { return fromMs(toMs(NOW) - d * 86400000).substring(0, 10) + ' 00:00:00'; },
    info: function(m) { logLines.push('I ' + m); }, warn: function(m) { logLines.push('W ' + m); },
    error: function(m) { logLines.push('E ' + m); }, print: function(m) { logLines.push('P ' + m); },
    getUserID: function() { return '6816f79cc0a8016401c5a33be04be441'; },
    getUserName: function() { return 'admin'; },
    getProperty: function(n, d) { return d; },
    nil: function(v) { return v === null || v === undefined || v === ''; },
    generateGUID: function() { return newId(); },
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
GlideRecord.prototype.isValid = function() { return true; };
GlideRecord.prototype.isValidField = function() { return true; };
GlideRecord.prototype.chooseWindow = function(a, b) { this.win = [a, b]; };
GlideRecord.prototype._select = function() {
    var self = this;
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
    return out;
};
GlideRecord.prototype.query = function() { this.rows = this._select(); this.i = -1; };
GlideRecord.prototype.next = function() { this.i++; this.cur = this.rows[this.i] || null; return !!this.cur; };
GlideRecord.prototype.hasNext = function() { return this.i + 1 < this.rows.length; };
GlideRecord.prototype.get = function(id) { this.rows = table(this.t).filter(function(r) { return r.sys_id === id; }); this.i = -1; return this.next(); };
GlideRecord.prototype.getValue = function(f) { var v = this.cur ? this.cur[f] : undefined; return (v === undefined || v === '') ? null : val(v); };
GlideRecord.prototype.getDisplayValue = function(f) { return this.cur ? val(this.cur[f]) : ''; };
GlideRecord.prototype.getUniqueValue = function() { return this.cur ? this.cur.sys_id : ''; };
GlideRecord.prototype.setValue = function(f, v) { if (this.cur && !this.conds.length) { this.cur[f] = val(v); } this.vals[f] = val(v); };
GlideRecord.prototype.initialize = function() { this.cur = {}; this.vals = {}; };
GlideRecord.prototype.insert = function() { var r = put(this.t, this.vals); return r.sys_id; };
GlideRecord.prototype.update = function() { if (this.cur) { for (var k in this.vals) { this.cur[k] = this.vals[k]; } bump(this.cur); } return this.cur ? this.cur.sys_id : null; };
GlideRecord.prototype.updateMultiple = function() {
    var rs = this._select(), vals = this.vals;
    // updateMultiple incrementa sys_mod_count (non usato dalla regola: serve solo a contare le scritture nei test).
    rs.forEach(function(r) { for (var k in vals) { r[k] = vals[k].substring(0, k === 'u_error_message' ? 1000 : 4000); } bump(r); });
};

// 2.0 (step 0.5) — API in piu' usate dalle correzioni S9-S21.
// get(campo, valore) a due argomenti
var getById = GlideRecord.prototype.get;
GlideRecord.prototype.get = function(a, b) {
    if (arguments.length < 2) { return getById.call(this, a); }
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
GlideRecord.prototype.setNewGuidValue = function(id) { if (!IGNORE_NEW_GUID) { this.vals.sys_id = id; } };
// Query codificata minima: gruppi ^NQ, condizioni ^ con =, IN, ISEMPTY, ISNOTEMPTY.
GlideRecord.prototype.addEncodedQuery = function(q) {
    var groups = ('' + q).split('^NQ').map(function(g) {
        return g.split('^').filter(function(x) { return x; }).map(function(c) {
            var m;
            if ((m = c.match(/^([a-z_0-9.]+)ISNOTEMPTY$/))) { return { f: m[1], op: 'NOTNULL' }; }
            if ((m = c.match(/^([a-z_0-9.]+)ISEMPTY$/))) { return { f: m[1], op: 'NULL' }; }
            if ((m = c.match(/^([a-z_0-9.]+)IN(.*)$/))) { return { f: m[1], op: 'IN', v: m[2] }; }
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
    put('u_plugin_updater_batch', { u_batch_id: 'b_l', u_total: '2', u_complete: '1', u_failed: '0', u_cancelled: '1' });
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
    eq(get(r).sys_mod_count, '1', 'one write');
    ok(get(r).u_cas_token.length === 32, 'token is a GUID');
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

console.log('\n' + (count - failures) + '/' + count + ' passed');
process.exit(failures ? 1 : 0);
