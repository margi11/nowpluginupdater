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
    generateGUID: function() { return newId(); }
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
    var out = table(this.t).filter(function(r) { return self.conds.every(function(c) { return c.any.some(function(x) { return match(r, x); }); }); });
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

console.log('\n' + (count - failures) + '/' + count + ' passed');
process.exit(failures ? 1 : 0);
