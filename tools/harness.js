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
GlideDateTime.prototype.setValue = function(s) { this.ms = toMs(s); };
GlideDateTime.prototype.getLocalDate = function() { var d = fromMs(this.ms).substring(0, 10); return { getDisplayValue: function() { return d; } }; };
GlideDateTime.prototype.setNumericValue = function(ms) { this.ms = ms; };
GlideDateTime.prototype.getDisplayValue = function() { return fromMs(this.ms); };
GlideDateTime.prototype.getDisplayValueInternal = function() { return fromMs(this.ms); };
GlideDateTime.prototype.toString = function() { return fromMs(this.ms); };
GlideDateTime.prototype.setDisplayValueInternal = function(s) { this.ms = toMs(s); };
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
// Trasporto remoto (2.2): RESTMessageV2 e ConnectionInfoProvider finti, guidati da REST e CONN.
var REST = { calls: [], script: [] }, CONN = { aliases: {}, reads: 0 };
function FakeResp(r) { this.r = r; }
FakeResp.prototype.getStatusCode = function() { return this.r.status; };
FakeResp.prototype.getBody = function() { return this.r.body === undefined ? '' : this.r.body; };
FakeResp.prototype.getHeader = function(n) { var h = this.r.headers || {}; return h.hasOwnProperty(n) ? h[n] : null; };
FakeResp.prototype.getErrorMessage = function() { return this.r.err || ''; };
FakeResp.prototype.haveError = function() { return !!this.r.err; };
function FakeRM() { this.req = { endpoint: '', method: '', timeout: 0, headers: {}, query: [], body: null, basic: null }; }
FakeRM.prototype.setEndpoint = function(u) { this.req.endpoint = u; };
FakeRM.prototype.setHttpMethod = function(m) { this.req.method = m; };
FakeRM.prototype.setHttpTimeout = function(t) { this.req.timeout = t; };
FakeRM.prototype.setRequestHeader = function(n, v) { this.req.headers[n] = v; };
FakeRM.prototype.setQueryParameter = function(n, v) { this.req.query.push([n, v]); };
FakeRM.prototype.setRequestBody = function(b) { this.req.body = b; };
FakeRM.prototype.setBasicAuth = function(u, p) { this.req.basic = [u, p]; };
FakeRM.prototype.execute = function() {
    REST.calls.push(this.req);
    var r = REST.script.length ? REST.script.shift() : (REST.route ? REST.route : { status: 200, body: '{"result":[]}' });
    if (typeof r === 'function') { r = r(this.req); }
    if (r.thrown) { throw new Error(r.thrown); }
    return new FakeResp(r);
};
ctx.sn_ws = { RESTMessageV2: FakeRM };
ctx.sn_cc = { ConnectionInfoProvider: function() {
    this.getConnectionInfo = function(id) {
        CONN.reads++;
        var a = CONN.aliases[id];
        if (!a) { return null; }
        var tok = a.tokens && a.tokens.length ? (a.tokens.length > 1 ? a.tokens.shift() : a.tokens[0]) : '';
        return { getAttribute: function(n) { return n === 'connection_url' ? a.url : null; },
                 getCredentialAttribute: function(n) { return n === 'user_name' ? a.user : n === 'password' ? a.password : n === 'access_token' ? tok : null; } };
    };
} };
ctx.Date = Date;
['NPUBase', 'NPULocalAdapter', 'NPUCatalog', 'NPUStoreSync', 'NPUInstallLog', 'NPUReconciler', 'NPUQueueHealth', 'NPUInstances', 'NPURemote', 'NPURemoteAdapter', 'NPUFleet', 'NPUSchedule', 'NPUSuite', 'NPUPreflight'].forEach(function(n) {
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
    shared.mods.reconciler = { runningInstalls: function() { return running || []; } };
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
    var shared = { mods: {}, states: null }; shared.mods.reconciler = { liveInstallWorkers: function() { return []; }, liveAnyWorkers: function() { return []; } };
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
    var shared = { mods: {}, states: null }; shared.mods.reconciler = { liveInstallWorkers: function() { return []; }, liveAnyWorkers: function() { return []; } };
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
// 4.5: hasDemoData e' un campo nuovo delle app; per i confronti con 0.5 si toglie
// dopo aver controllato che sia un booleano.
function noDemo(apps) { return (apps || []).map(function(a) { var c = {}; for (var k in a) { if (k !== 'hasDemoData') { c[k] = a[k]; } }
    if (typeof a.hasDemoData !== 'boolean') { throw new Error('hasDemoData missing on ' + a.name); } return c; }); }
function noWorkers() { var sh = { mods: {}, states: null }; sh.mods.reconciler = { liveInstallWorkers: function() { return []; }, liveAnyWorkers: function() { return []; } }; return sh; }

console.log('\nP1 — sys_store_app read once for the Home');
test('updatableApps: same apps, count and impact as 0.5; sys_store_app 3 queries -> 1', function() {
    catalogFixture();
    var o = measure(function() { return new (oldMod('NPUCatalog'))(undefined, noWorkers()).updatableApps(); });
    var n = measure(function() { return new NPUCatalog(undefined, noWorkers()).updatableApps(); });
    n.out.apps = noDemo(n.out.apps);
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
    eq(n.appsUpToDate, o.appsUpToDate, 'up to date'); eq(J(noDemo(n.apps)), J(o.apps), 'apps');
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
test('idle run: queries 5 -> 3 (one for the scheduled rows, 4.3), no worker read', function() {
    var o = measure(function() { return new (oldMod('NPUReconciler'))().run(''); });
    var n = measure(function() { return new NPUReconciler().run(''); });
    eq(J(n.out), J(o.out), 'result');
    eq(o.q.n, 5, 'old queries'); eq(n.q.n, 3, 'new queries'); eq(n.q.by.sys_progress_worker || 0, 0, 'worker reads');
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
    ok(!/(ajax\(|call\(L,)'failRows?',\{[^}]*message:/.test(uiSrc), 'no message: parameter on failRow(s)');
    ok(/call\(L,'failRow',\{ log_sys_id:item\.logSysId, reason:reason\|\|'launch_failed', http_status:\(status\|\|''\) \}/.test(uiSrc), 'failRow params');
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
    eq(bars.length, 6, 'six progress bars in the script');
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
    ok(/bodyHtml: baseHtml,\s*extraHtml: Preflight\.html\(pf, pfErr, 'now'\) \+ Schedule\.formHtml\(true, nDemo>0\) \+ selectedHtml \+ unionHtml,/.test(code));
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
    var src = uiSrc.slice(start, end).replace('return { startInstalls:startInstalls, startFleet:startFleet, setLaunching:setLaunching };', 'return { startInstalls:startInstalls, launchOne:launchOne };');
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
        Wizard: {}, Monitor: {}, Router: {}, Schedule: { title: function() {} },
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
    ok(src.indexOf('return { syncStore:syncStore, attach:attach };') > 0, 'module found');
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
    vm.runInNewContext('var Sync;\n' + src + '\nthis.__sync = Sync;', ctx);
    return {
        S: ctx.S, announced: announced, refreshed: function() { return refreshed; },
        start: function() { ctx.__sync.syncStore(); },
        attach: function() { ctx.__sync.attach(); },
        polls: function() { return polls; },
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

// ============================================================================
// Step 2.11b — UI: contesto dell'istanza, lancio remoto, vista Instances.
// ============================================================================
console.log('\n2.11b — UI: instance context, remote launch, sync re-attach');
function uiModule(name) {
    var start = uiSrc.indexOf('  ' + name + ' = (function(){');
    var end = uiSrc.indexOf('\n  })();', start) + '\n  })();'.length;
    ok(start > 0 && end > start, 'module ' + name);
    return uiSrc.slice(start, end);
}
function fakeEl() { return { style: {}, innerHTML: '', className: '', textContent: '', classList: { toggle: function() {} }, setAttribute: function() {}, querySelector: function() { return null; } }; }
function apiSandbox() {
    var sent = [];
    function GA() { var p = {}; this.addParam = function(k, v) { p[k] = v; }; this.getXMLAnswer = function(cb) { sent.push({ params: p, reply: cb }); }; }
    var ctx = { S: { ctx: { id: '' }, ctxGen: 0 }, Render: { once: function(fn) { var c = false; return function() { if (c) { return; } c = true; return fn.apply(this, arguments); }; }, $: fakeEl, h: function() { return ''; }, raw: function(v) { return v; } },
                GlideAjax: GA, window: {}, document: {}, setTimeout: function() { return 1; }, clearTimeout: function() {} };
    vm.runInNewContext('var Api;\n' + uiModule('Api') + '\nthis.__api = Api;', ctx);
    return { S: ctx.S, sent: sent, ajax: ctx.__api.ajax };
}
var ENVOK = JSON.stringify({ ok: true, code: 'ok', error: '', data: { a: 1 }, apiVersion: '2.0.1' });
test('2.11b ajax(): adds the current instance, except on the registry methods', function() {
    var a = apiSandbox();
    a.ajax('getHomeData', {}, function() {}); eq(a.sent[0].params.sysparm_instance, undefined, 'local');
    a.S.ctx = { id: 'i1' };
    a.ajax('getHomeData', {}, function() {}); eq(a.sent[1].params.sysparm_instance, 'i1');
    a.ajax('listInstances', {}, function() {}); eq(a.sent[2].params.sysparm_instance, undefined);
    a.ajax('testInstance', { instance: 'i2' }, function() {}); eq(a.sent[3].params.sysparm_instance, 'i2', 'the target, not the context');
});
test('2.11b ajax(): a reply that arrives after a context switch is dropped; registry replies are not', function() {
    var a = apiSandbox(), got = [];
    a.ajax('getHomeData', {}, function() { got.push('home'); });
    a.ajax('listInstances', {}, function() { got.push('list'); });
    a.S.ctxGen++;
    a.sent[0].reply(ENVOK); a.sent[1].reply(ENVOK);
    eq(got.join(','), 'list');
});
function contextSandbox() {
    var els = {}, calls = [];
    var H = uiHelpers();
    var ctx = {
        S: { ctx: { id: '', name: '', url: '' }, ctxGen: 0, instances: [], selected: { a: true }, confirmLoading: true, launching: false, syncing: false, releasing: false, appData: { apps: [1] } },
        Render: { $: function(id) { return els[id] || (els[id] = fakeEl()); }, h: H.h, raw: H.raw, closeModal: function() {}, announce: function() {} },
        Monitor: { reset: function() { calls.push('reset'); } }, Router: { showView: function(v) { calls.push('view ' + v); }, refresh: function() { calls.push('refresh'); }, activeView: function() { return 'home'; } },
        Sync: { attach: function() { calls.push('attach'); } }, Suites: { reset: function() {} }
    };
    vm.runInNewContext('var Context;\n' + uiModule('Context') + '\nthis.__c = Context;', ctx);
    return { S: ctx.S, c: ctx.__c, calls: calls, el: function(id) { return els[id]; } };
}
var INST = { id: 'i1', name: 'Demo <b>', url: 'https://x.service-now.com' };
test('2.11b context switch: refused while launching, syncing or releasing', function() {
    ['launching', 'syncing', 'releasing'].forEach(function(k) {
        var x = contextSandbox(); x.S[k] = true;
        eq(x.c.switchTo(INST), false, k); eq(x.S.ctx.id, ''); eq(x.S.ctxGen, 0); eq(x.calls.length, 0);
        ok(x.c.blocker().length > 0);
    });
});
test('2.11b context switch: state of the previous instance is cleared, data reloaded, bar escaped', function() {
    var x = contextSandbox();
    eq(x.c.switchTo(INST), true); eq(x.S.ctx.id, 'i1'); eq(x.S.ctxGen, 1);
    eq(Object.keys(x.S.selected).length, 0); eq(x.S.confirmLoading, false); eq(x.S.appData.apps.length, 0);
    eq(x.calls.join(','), 'reset,view home,refresh,attach');
    var bar = x.el('ctx-bar'); eq(bar.style.display, 'flex'); ok(bar.innerHTML.indexOf('Demo &lt;b&gt;') >= 0, bar.innerHTML);
    eq(x.c.switchTo(INST), true); eq(x.S.ctxGen, 1, 'same instance: nothing happens');
    x.c.switchTo(null); eq(x.S.ctx.id, ''); eq(bar.style.display, 'none', 'no registered instance in this sandbox');
});
function fleetSandbox(opts) {
    opts = opts || {};
    var els = {}, sent = [], calls = [], timers = [], view = opts.view || 'home';
    var H = uiHelpers();
    var ctx = {
        S: { ctx: { id: '', name: '', url: '' }, fleetOn: false },
        Render: { $: function(id) { return els[id] || (els[id] = fakeEl()); }, h: H.h, raw: H.raw, plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); }, announce: function() {} },
        Api: { ajax: function(method, params, cb) { sent.push({ method: method, params: params, cb: cb }); } },
        Router: { activeView: function() { return view; }, showView: function(v) { view = v; calls.push('view ' + v); }, refresh: function() { calls.push('refresh'); } },
        Context: { paint: function() {}, switchTo: function() { return true; }, blocker: function() { return ''; } }, Monitor: {},
        document: { hidden: false, addEventListener: function() {} },
        setTimeout: function(fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; },
        clearTimeout: function(id) { if (timers[id - 1]) { timers[id - 1].fn = null; } }
    };
    vm.runInNewContext('var Fleet;\n' + uiModule('Fleet') + '\nthis.__f = Fleet;', ctx);
    return { S: ctx.S, f: ctx.__f, sent: sent, calls: calls, doc: ctx.document, pending: function() { return timers.filter(function(t) { return t.fn; }); },
        go: function(v) { view = v; }, view: function() { return view; }, html: function() { return els['fleet-body'].innerHTML; },
        of: function(m) { return sent.filter(function(x) { return x.method === m; }); } };
}
function fleetCard(id, snap, extra) {
    var c = { id: id, name: id ? 'Demo <b>' : 'console', url: 'https://x.service-now.com', snapshot: snap, stale: false, lastBatch: null, running: [] };
    for (var k in (extra || {})) { c[k] = extra[k]; }
    return c;
}
var SNAP_OK = { status: 'ok', dataOn: '2026-12-30 10:00', family: 'Australia', patch: '2', updates: 3, upToDate: 70, installed: 80, lastSync: '', queueStatus: 'healthy', queueWaiting: 0, installsRunning: 0, error: '', errorSince: '' };
test('3.3 fleet: with remote instances Home becomes the fleet view, a later load does not drop it', function() {
    var x = fleetSandbox();
    x.f.start(); x.f.sync();   // Instances.load() arriva mentre il primo getFleet e' in volo
    var r = { instances: [fleetCard('', SNAP_OK), fleetCard('i1', SNAP_OK)], remoteCount: 1 };
    x.sent[0].cb(null, r); eq(x.view(), 'home', 'superseded reply ignored');
    x.sent[1].cb(null, r); eq(x.view(), 'fleet'); eq(x.S.fleetOn, true); eq(x.of('refreshSnapshot').length, 0);
    var html = x.html(); ok(html.indexOf('Demo &lt;b&gt;') >= 0, html); ok(html.indexOf('Demo <b>') < 0);
    ok(html.indexOf('70') >= 0 && html.indexOf('80 store applications') >= 0, 'local: up to date; remote: installed');
});
test('3.3 fleet: no remote instance, or a reply without instances, leaves the old Home', function() {
    var x = fleetSandbox();
    x.f.start(); x.sent[0].cb(null, {}); eq(x.view(), 'home'); eq(x.calls.length, 0);
    x.f.sync(); x.sent[1].cb(null, { instances: [fleetCard('', SNAP_OK)], remoteCount: 0 }); eq(x.view(), 'home'); eq(x.S.fleetOn, false);
});
test('3.3 fleet: the last remote goes away while the fleet view is open: back to Home', function() {
    var x = fleetSandbox({ view: 'fleet' });
    x.f.sync(); x.sent[0].cb(null, { instances: [fleetCard('', SNAP_OK)], remoteCount: 0 });
    eq(x.calls.join(','), 'view home,refresh');
});
test('3.3 fleet: unread instances are read once, at most 3 in parallel; unreachable card keeps its data', function() {
    var x = fleetSandbox();
    var cards = ['', 'i1', 'i2', 'i3', 'i4'].map(function(id) { return fleetCard(id, null); });
    x.f.start(); x.sent[0].cb(null, { instances: cards, remoteCount: 4 });
    eq(x.of('refreshSnapshot').length, 3);
    x.of('refreshSnapshot')[0].cb('timeout', null); eq(x.of('refreshSnapshot').length, 4);
    for (var i = 1; i < x.of('refreshSnapshot').length; i++) { x.of('refreshSnapshot')[i].cb(null, {}); }
    eq(x.of('refreshSnapshot').length, 5);
    var last = x.of('getFleet'); last[last.length - 1].cb(null, { instances: cards, remoteCount: 4 });
    eq(x.of('refreshSnapshot').length, 5, 'no retry loop');
    var down = {}; for (var k in SNAP_OK) { down[k] = SNAP_OK[k]; }
    down.status = 'unreachable'; down.error = 'No route <x>'; down.errorSince = '2026-12-30 09:00';
    x.f.sync(); var g = x.of('getFleet'); g[g.length - 1].cb(null, { instances: [fleetCard('i1', down, { stale: true })], remoteCount: 1 });
    var html = x.html();
    ok(html.indexOf('Unreachable since 2026-12-30 09:00.') >= 0, html); ok(html.indexOf('No route &lt;x&gt;') >= 0, html);
    ok(html.indexOf('80 store applications') >= 0 && html.indexOf('outdated') >= 0, html);
});
test('3.3 fleet: running batches and installs started outside the app', function() {
    var x = fleetSandbox({ view: 'fleet' });
    var busy = {}; for (var k in SNAP_OK) { busy[k] = SNAP_OK[k]; } busy.installsRunning = 2;
    x.f.sync(); x.sent[0].cb(null, { remoteCount: 1, instances: [
        fleetCard('', busy),
        fleetCard('i1', SNAP_OK, { running: [{ batch: 'b<1>', startedOn: 'now', complete: 1, total: 4, failed: 1 }] }) ] });
    var html = x.html();
    ok(html.indexOf('2 installs are running, started outside Now Plugin Updater') >= 0, html);
    ok(html.indexOf('1 of 4 complete, 1 failed') >= 0 && html.indexOf('data-batch="b&lt;1&gt;"') >= 0, html);
});
function running(id) { return fleetCard(id, SNAP_OK, { running: [{ batch: 'b', startedOn: 'now', complete: 0, total: 2, failed: 0 }] }); }
function fire(x) { var t = x.pending()[0], fn = t.fn; t.fn = null; fn(); }
test('3.4 live: only instances with a running batch, at most 3 at once, then the cards are read again', function() {
    var x = fleetSandbox({ view: 'fleet' });
    var r = { remoteCount: 5, liveSeconds: 20, instances: [fleetCard('', SNAP_OK), running('i1'), running('i2'), running('i3'), running('i4'), fleetCard('i5', SNAP_OK)] };
    x.f.sync(); x.sent[0].cb(null, r);
    eq(x.pending().length, 1); eq(x.pending()[0].ms, 20000); ok(x.html().indexOf('every 20 seconds') >= 0);
    fire(x);
    eq(x.of('refreshLive').length, 3);
    x.of('refreshLive')[0].cb('timeout'); eq(x.of('refreshLive').length, 4);
    eq(x.of('refreshLive').map(function(c) { return c.params.instance; }).join(','), 'i1,i2,i3,i4');
    for (var i = 1; i < 4; i++) { x.of('refreshLive')[i].cb(null, {}); }
    eq(x.of('getFleet').length, 2); eq(x.pending().length, 0, 'waits for the cards');
    x.of('getFleet')[1].cb('boom'); eq(x.pending().length, 1, 'a failed read does not stop the loop');
});
test('3.4 live: no batch, hidden page or another view: no calls; visible again restarts', function() {
    var idle = fleetSandbox({ view: 'fleet' });
    idle.f.sync(); idle.sent[0].cb(null, { remoteCount: 1, instances: [fleetCard('', SNAP_OK)] });
    eq(idle.pending().length, 0); ok(idle.html().indexOf('every') < 0);
    var x = fleetSandbox({ view: 'fleet' }), r = { remoteCount: 1, liveSeconds: 15, instances: [running('i1')] };
    x.f.sync(); x.sent[0].cb(null, r);
    x.doc.hidden = true; fire(x); eq(x.sent.length, 1); eq(x.pending().length, 0);
    x.f.visible(); eq(x.sent.length, 1);
    x.doc.hidden = false; x.f.visible(); eq(x.of('getFleet').length, 2); x.sent[1].cb(null, r); eq(x.pending()[0].ms, 15000);
    x.go('monitor'); fire(x); eq(x.sent.length, 2); eq(x.pending().length, 0);
});
test('3.10 live: a queue left busy, waiting or installing is read until it settles; blocked or unreadable is not', function() {
    var snap = function(o) { var s = {}; for (var k in SNAP_OK) { s[k] = SNAP_OK[k]; } for (var j in o) { s[j] = o[j]; } return s; };
    var x = fleetSandbox({ view: 'fleet' });
    x.f.sync(); x.sent[0].cb(null, { remoteCount: 5, liveSeconds: 20, instances: [
        fleetCard('', SNAP_OK), fleetCard('i1', snap({ queueStatus: 'busy' })), fleetCard('i2', snap({ queueWaiting: 2 })),
        fleetCard('i3', snap({ installsRunning: 1 })), fleetCard('i4', snap({ queueStatus: 'blocked', queueWaiting: 3 })),
        fleetCard('i5', snap({ status: 'unreachable', queueStatus: 'busy' })) ] });
    fire(x);
    eq(x.of('refreshLive').map(function(c) { return c.params.instance; }).join(','), 'i1,i2,i3');
    x.of('refreshLive').forEach(function(c) { c.cb(null, {}); });
    x.of('getFleet')[1].cb(null, { remoteCount: 1, instances: [fleetCard('i1', SNAP_OK)] });
    eq(x.pending().length, 0, 'settled: the loop stops');
});
function matrixSandbox() {
    var els = {}, sent = [], view = 'fleet';
    var H = uiHelpers();
    var ctx = {
        Render: { $: function(id) { return els[id] || (els[id] = fakeEl()); }, h: H.h, raw: H.raw, plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); } },
        Api: { ajax: function(method, params, cb) { sent.push({ method: method, params: params, cb: cb }); } },
        Router: { showView: function(v) { view = v; }, activeView: function() { return view; } }, Fleet: { open: function() { view = 'fleet'; } },
        S: {}, Date: Date, Math: Math
    };
    var modals = [], launches = [];
    var w = uiModule('Wizard');
    ctx.Render.byNameAsc = function(a, b) { return a.name > b.name ? 1 : (a.name === b.name ? 0 : -1); };
    ctx.Render.confirmModal = function(o) { modals.push(o); };
    var real = ctx.Render.$;
    ctx.Render.$ = function(id) { return id === 'modal-back' ? null : real(id); };
    ctx.Wizard = vm.runInNewContext('(function(){' + w.match(/    function impactListFor\(imp, scope\)\{[\s\S]*?\n    \}\n/)[0] + w.match(/    function impactUnion\(res, selectedScopeSet\)\{[\s\S]*?\n    \}\n/)[0] + 'return { impactListFor:impactListFor, impactUnion:impactUnion }; })()', { Render: ctx.Render });
    ctx.Launch = { startFleet: function(plan, run) { launches.push({ plan: plan, run: run }); } };
    // Il modulo Preflight vero, sopra lo stesso Api finto: le sue chiamate arrivano in `sent`.
    vm.runInNewContext('var Preflight;\n' + uiModule('Preflight') + '\nthis.Preflight = Preflight;', ctx);
    vm.runInNewContext('var Matrix;\n' + uiModule('Matrix') + '\nthis.__m = Matrix;', ctx);
    ctx.__m.init();
    return { m: ctx.__m, sent: sent, modals: modals, launches: launches, view: function() { return view; }, el: function() { return els['matrix-body']; }, html: function() { return els['matrix-body'].innerHTML; } };
}
test('3.5 matrix: rows by scope, only updatable by default, filters and column toggle', function() {
    var x = matrixSandbox();
    x.m.open(['', 'i1', 'i2', 'i3'].map(function(id) { return fleetCard(id, null); }));
    eq(x.view(), 'matrix'); eq(x.sent.length, 3, 'at most 3 at once');
    x.sent[0].cb(null, { rows: [['x_a', 'Alpha', '1.0', '2.0'], ['x_b', 'Beta <b>', '1.0', ''], ['x_c', 'Gamma', '3.0', '']] });
    eq(x.sent.length, 4);
    x.sent[1].cb(null, { rows: [['x_a', 'Alpha', '2.0', ''], ['x_b', 'Beta <b>', '1.1', '']] });
    x.sent[2].cb('No route <x>', null);
    x.sent[3].cb(null, { rows: [['x_c', 'Gamma', '3.0', '']] });
    var html = x.html();
    ok(html.indexOf('1.0 &#8594; 2.0') >= 0, html); ok(html.indexOf('Alpha') >= 0); ok(html.indexOf('Beta') < 0 && html.indexOf('Gamma') < 0);
    ok(html.indexOf('1 application<') >= 0); ok(html.indexOf('No route &lt;x&gt;') >= 0); ok(html.indexOf('Not read') >= 0);
    x.el().onchange({ target: { id: 'mx-mode', value: 'differences' } });
    html = x.html(); ok(html.indexOf('Beta &lt;b&gt;') >= 0 && html.indexOf('Gamma') >= 0 && html.indexOf('3 applications') >= 0, html);
    x.el().onchange({ target: { id: '', value: '', checked: false, getAttribute: function(a) { return a === 'data-col' ? 'i3' : null; } } });
    x.el().onchange({ target: { id: '', value: '', checked: false, getAttribute: function(a) { return a === 'data-col' ? 'i1' : null; } } });
    html = x.html(); ok(html.indexOf('0 applications') >= 0, 'one column: no differences\n' + html);
});
test('3.5 matrix: a reload ignores the replies of the previous read', function() {
    var x = matrixSandbox();
    x.m.open([fleetCard('', null)]);
    x.m.reload(); x.sent[0].cb(null, { rows: [['x_old', 'Old', '1', '2']] });
    ok(x.html().indexOf('Old') < 0); x.sent[1].cb(null, { rows: [['x_new', 'New', '1', '2']] }); ok(x.html().indexOf('New') >= 0);
});
function click(x, id) { var b = { id: id, disabled: false }; x.el().onclick({ target: { closest: function() { return b; } } }); }
function pick(x, key, on) { x.el().onchange({ target: { id: '', checked: on, getAttribute: function(a) { return a === 'data-app' ? key : null; } } }); }
test('3.7 matrix: one plan per instance with its own ids and versions; an unreachable one is excluded with the reason', function() {
    var x = matrixSandbox();
    x.m.open(['', 'i1', 'i2'].map(function(id) { return fleetCard(id, null); }));
    x.sent[0].cb(null, { rows: [['x_a', 'Alpha', '1.0', '2.0']] });
    x.sent[1].cb(null, { rows: [['x_a', 'Alpha', '1.0', '1.5']] });
    x.sent[2].cb(null, { rows: [['x_a', 'Alpha', '1.0', '1.5']] });
    pick(x, 's:x_a', true);
    ok(x.html().indexOf('Install 3 updates on 3 instances') >= 0, x.html());
    x.sent.length = 0; click(x, 'mx-update');
    eq(x.sent.map(function(c) { return c.method + '@' + c.params.instance; }).join(','), 'getUpdatableApps@,getUpdatableApps@i1,getUpdatableApps@i2');
    x.sent[0].cb(null, { apps: [{ sysId: 'L', name: 'Alpha', scope: 'x_a', current: '1.0', latest: '2.0' }], inFlight: [] });
    x.sent[1].cb(null, { apps: [{ sysId: 'R', name: 'Alpha', scope: 'x_a', current: '1.0', latest: '1.5' }], inFlight: [] });
    x.sent[2].cb('No route <x>', null);
    var impact = { dependenciesByRoot: { x_a: [{ scope: 'x_d', name: 'Dep <b>', current: '3', target: '4' }] }, dependencies: [{ scope: 'x_d', name: 'Dep <b>', current: '3', target: '4' }] };
    x.sent.slice(3).forEach(function(c) { eq(c.method, 'getUpdateImpact'); eq(c.params.scopes, 'x_a'); });
    x.sent[3].cb(null, impact); x.sent[4].cb(null, impact);
    eq(x.modals.length, 0, 'waits for every queue');
    eq(x.sent[5].method, 'getPreflight'); eq(x.sent[5].params.instance, ''); eq(x.sent[6].params.instance, 'i1');
    eq(JSON.parse(x.sent[6].params.apps)[0].sysId, 'R');
    x.sent[5].cb(null, { checks: [{ id: 'queue', level: 'ok', message: 'free' }], blocked: false, excluded: [] });
    x.sent[6].cb(null, { checks: [{ id: 'queue', level: 'warn', message: 'The install queue <q> is busy' }], blocked: false, excluded: [] });
    eq(x.modals.length, 1);
    var m = x.modals[0];
    eq(m.title, 'Install 2 updates on 2 instances?');
    ok(m.extraHtml.indexOf('No route &lt;x&gt;') >= 0 && m.extraHtml.indexOf('is excluded') >= 0, m.extraHtml);
    ok(m.extraHtml.indexOf('Dep &lt;b&gt;') >= 0 && m.extraHtml.indexOf('The install queue &lt;q&gt; is busy') >= 0 && m.extraHtml.indexOf('Pre-flight check: 1 passed') >= 0, m.extraHtml);
    eq(x.launches.length, 0, 'nothing before the confirm');
    m.onConfirm();
    var p = x.launches[0];
    ok(/^f_[a-z0-9]{6,30}$/.test(p.run), p.run);
    eq(p.plan.map(function(t) { return t.id + ':' + t.apps[0].sysId + ':' + t.apps[0].latest + ':' + t.apps[0].depVersions.x_d; }).join(','), ':L:2.0:3,i1:R:1.5:3');
});
test('5 PF fleet run: an instance whose pre-flight blocks is excluded with the reason; one excluded app leaves the others', function() {
    var x = matrixSandbox();
    x.m.open(['', 'i1'].map(function(id) { return fleetCard(id, null); }));
    x.sent[0].cb(null, { rows: [['x_a', 'Alpha', '1.0', '2.0'], ['x_b', 'Beta', '1.0', '2.0']] });
    x.sent[1].cb(null, { rows: [['x_a', 'Alpha', '1.0', '2.0'], ['x_b', 'Beta', '1.0', '2.0']] });
    pick(x, 's:x_a', true); pick(x, 's:x_b', true);
    x.sent.length = 0; click(x, 'mx-update');
    var apps = [{ sysId: 'A', name: 'Alpha', scope: 'x_a', current: '1.0', latest: '2.0' }, { sysId: 'B', name: 'Beta', scope: 'x_b', current: '1.0', latest: '2.0' }];
    x.sent[0].cb(null, { apps: apps, inFlight: [] }); x.sent[1].cb(null, { apps: apps, inFlight: [] });
    x.sent[2].cb(null, {}); x.sent[3].cb(null, {});
    x.sent[4].cb(null, { checks: [{ id: 'in_flight', level: 'warn', message: 'left out' }], blocked: false, excluded: [{ sysId: 'B', name: 'Beta', reason: 'already being installed outside Now Plugin Updater' }] });
    x.sent[5].cb(null, { checks: [{ id: 'store_download', level: 'block', message: 'Store downloads are disabled <d>.' }], blocked: true, excluded: [] });
    eq(x.modals.length, 1);
    var m = x.modals[0];
    eq(m.title, 'Install 1 update on 1 instance?');
    ok(m.extraHtml.indexOf('the pre-flight check failed. Store downloads are disabled &lt;d&gt;.') >= 0, m.extraHtml);
    ok(m.extraHtml.indexOf('Beta: already being installed outside') >= 0, m.extraHtml);
    m.onConfirm(); eq(x.launches[0].plan.length, 1); eq(x.launches[0].plan[0].apps.map(function(a) { return a.sysId; }).join(), 'A');
});
test('3.7 matrix: nothing selectable means no launch; hidden columns are not targets', function() {
    var x = matrixSandbox();
    x.m.open(['', 'i1'].map(function(id) { return fleetCard(id, null); }));
    x.sent[0].cb(null, { rows: [['x_a', 'Alpha', '1.0', '2.0']] });
    x.sent[1].cb(null, { rows: [['x_a', 'Alpha', '1.0', '2.0']] });
    ok(/id="mx-update" disabled/.test(x.html()));
    pick(x, 's:x_a', true);
    x.el().onchange({ target: { id: '', checked: false, getAttribute: function(a) { return a === 'data-col' ? 'i1' : null; } } });
    ok(x.html().indexOf('Install 1 update on 1 instance<') >= 0, x.html());
});
function fleetLaunch() {
    var sent = [], fetched = [], opened = [], H = uiHelpers(), els = {};
    var ctx = {
        S: { ctx: { id: 'i9', name: 'Other' }, launching: false, appData: { apps: [] } }, window: {},
        Render: { $: function(id) { return els[id] || (els[id] = fakeEl()); }, once: function(fn) { var d = false; return function() { if (!d) { d = true; fn.apply(null, arguments); } }; }, plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); }, statusPill: function() { return ''; }, h: H.h, raw: H.raw, announce: function() {}, restoreFocus: function() {} },
        Api: { ajax: function(method, params, cb) { sent.push({ method: method, params: params, cb: cb }); } },
        Wizard: { updateSelCount: function() {} }, Monitor: { selectMonBatch: function() { throw new Error('context monitor touched'); }, openMonitor: function() { throw new Error('monitor opened'); } },
        Router: { showView: function() {} }, Fleet: { enter: function() {} }, FleetRun: { open: function(run) { opened.push(run); } },
        setTimeout: function() { return 1; }, clearTimeout: function() {},
        fetch: function(url) { fetched.push(url); return { then: function() { return this; }, 'catch': function() { return this; } }; }
    };
    vm.runInNewContext('var Launch;\n' + uiModule('Launch') + '\nthis.__l = Launch;', ctx);
    return { S: ctx.S, l: ctx.__l, sent: sent, fetched: fetched, opened: opened, html: function() { return els['launch-body'].innerHTML; } };
}
test('3.7 fleet launch: one queue per instance, every call carries its instance, a 401 stops its queue only', function() {
    var x = fleetLaunch(), app = function(i) { return { sysId: 'a' + i, name: 'App ' + i, scope: 's' + i, current: '1', latest: '2', depVersions: {} }; };
    x.l.startFleet([{ id: '', name: 'console', apps: [app(1)] }, { id: 'i1', name: 'Remote <b>', apps: [app(1), app(2)] }], 'f_abcdef');
    eq(x.S.launching, true);
    eq(x.sent.map(function(c) { return c.method + '@' + c.params.instance; }).join(','), 'getMyLatestBatch@,getMyLatestBatch@i1', 'in parallel');
    x.sent[0].cb(null, { batch: '' }); x.sent[1].cb(null, { batch: '' });
    eq(x.sent[2].params.fleet_run, 'f_abcdef'); eq(x.sent[3].params.instance, 'i1');
    x.sent[2].cb(null, { batch: 'b_l', rows: [{ sysId: 'a1', logSysId: 'l1', target: '2' }], skipped: [] });
    x.sent[3].cb(null, { batch: 'b_r', rows: [{ sysId: 'a1', logSysId: 'r1', target: '2' }, { sysId: 'a2', logSysId: 'r2', target: '2' }], skipped: [] });
    eq(x.sent[4].method + '@' + x.sent[4].params.instance, 'claimRow@');
    eq(x.sent[5].method + '@' + x.sent[5].params.instance, 'launchRemote@i1');
    x.sent[5].cb('forbidden', { reason: 'auth' }, { ok: false, code: 'forbidden' });
    eq(x.S.launching, true, 'the other queue goes on'); ok(x.html().indexOf('Remote &lt;b&gt;') >= 0, x.html());
    eq(x.sent.length, 6, 'the second remote row is not sent');
    x.sent[4].cb(null, { status: 'queued' }, { ok: true });
    eq(x.fetched.length, 1);
    eq(x.opened.length, 0);
});
test('3.7 fleet launch: done only when every queue is done', function() {
    var x = fleetLaunch(), app = { sysId: 'a1', name: 'A', scope: 's', current: '1', latest: '2', depVersions: {} };
    x.l.startFleet([{ id: 'i1', name: 'One', apps: [app] }, { id: 'i2', name: 'Two', apps: [app] }], 'f_abcdef');
    x.sent[0].cb(null, { batch: '' }); x.sent[1].cb(null, { batch: '' });
    x.sent[2].cb(null, { batch: 'b1', rows: [{ sysId: 'a1', logSysId: 'r1', target: '2' }] });
    x.sent[3].cb(null, { batch: 'b2', rows: [{ sysId: 'a1', logSysId: 'r2', target: '2' }] });
    x.sent[4].cb(null, { launched: true }, { ok: true });
    eq(x.S.launching, true); ok(x.html().indexOf('Open in Monitor') < 0);
    x.sent[5].cb(null, { launched: true }, { ok: true });
    eq(x.S.launching, false); ok(x.html().indexOf('data-batch="b1"') >= 0 && x.html().indexOf('data-batch="b2"') >= 0, x.html());
    ok(x.html().indexOf('data-run="f_abcdef"') >= 0); eq(x.opened.join(), 'f_abcdef', 'clean run opens its monitor');
});

function frSandbox() {
    var els = {}, sent = [], view = 'fleet', timers = [], entered = [], H = uiHelpers(), doc = { hidden: false, addEventListener: function() {} };
    var ctx = {
        Render: { $: function(id) { return els[id] || (els[id] = fakeEl()); }, h: H.h, raw: H.raw, plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); },
                  statusPill: function(st) { return '<i>' + st + '</i>'; }, verCell: function(a, b) { return a + '>' + b; }, announce: function() {},
                  byNameAsc: function(a, b) { return a.name > b.name ? 1 : (a.name === b.name ? 0 : -1); } },
        Api: { ajax: function(method, params, cb) { sent.push({ method: method, params: params, cb: cb }); } },
        Router: { showView: function(v) { view = v; }, activeView: function() { return view; } },
        Home: { kpi: function(label, val) { return '<k>' + label + '=' + val + '</k>'; } },
        Fleet: { open: function() { view = 'fleet'; }, enter: function(i, b) { entered.push(i + ':' + b); return true; } },
        Context: { blocker: function() { return ''; } },
        document: doc, setTimeout: function(fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; }, clearTimeout: function(id) { if (timers[id - 1]) { timers[id - 1].fn = null; } }
    };
    vm.runInNewContext('var FleetRun;\n' + uiModule('FleetRun') + '\nthis.__f = FleetRun;', ctx);
    ctx.__f.init();
    return { f: ctx.__f, sent: sent, doc: doc, entered: entered, go: function(v) { view = v; }, view: function() { return view; },
             pending: function() { return timers.filter(function(t) { return t.fn; }); }, html: function() { return els['fr-body'].innerHTML; }, el: function() { return els['fr-body']; } };
}
function frBatch(i) { return { instance: i, name: i ? 'Remote <b>' : 'console', batch: 'b_' + (i || 'l') }; }
function frData(status, counts, rows, extra) {
    var c = { total: 0, installing: 0, queued: 0, complete: 0, failed: 0, cancelled: 0 }, k;
    for (k in counts) { c[k] = counts[k]; }
    var d = { status: status, counts: c, rows: rows || [], rowsMatched: (rows || []).length, token: 't1' };
    for (k in (extra || {})) { d[k] = extra[k]; }
    return d;
}
test('3.8 fleet run view: one section per instance, totals, failed rows first, polls only what is active', function() {
    var x = frSandbox();
    x.f.open('f_abcdef');
    eq(x.view(), 'fleetrun'); eq(x.sent[0].params.fleet_run, 'f_abcdef');
    x.sent[0].cb(null, { batches: [frBatch(''), frBatch('i1')] });
    eq(x.sent.slice(1).map(function(c) { return c.method + '@' + c.params.instance + ':' + c.params.batch; }).join(','), 'getBatchStatus@:b_l,getBatchStatus@i1:b_i1');
    ok(!x.sent[1].params.reconcile && !x.sent[1].params.since, 'first read is complete');
    x.sent[1].cb(null, frData('complete', { total: 2, complete: 2 }, [{ name: 'Alpha', status: 'complete', current: '1', latest: '2', pct: 100 }]));
    ok(x.html().indexOf('cover 1 of 2 instances') >= 0, x.html()); eq(x.pending().length, 0, 'waits for every read');
    x.sent[2].cb(null, frData('running', { total: 3, installing: 1, failed: 1, complete: 1 }, [
        { name: 'Aaa', status: 'complete' }, { name: 'Bbb', status: 'failed', message: 'No <licence>' }, { name: 'Ccc', status: 'installing' }]));
    var html = x.html();
    ok(html.indexOf('<k>Total=5</k>') >= 0 && html.indexOf('<k>Complete=3</k>') >= 0 && html.indexOf('<k>Failed=1</k>') >= 0, html);
    ok(html.indexOf('Run status: <i>running</i>') >= 0 && html.indexOf('cover') < 0, html);
    ok(html.indexOf('Remote &lt;b&gt;') >= 0 && html.indexOf('No &lt;licence&gt;') >= 0, html);
    ok(html.indexOf('Ccc') < html.indexOf('Bbb') && html.indexOf('Bbb') < html.indexOf('Aaa'), 'installing, failed, complete');
    eq(x.pending().length, 1); eq(x.pending()[0].ms, 15000);
    x.sent.length = 0; var t = x.pending()[0], fn = t.fn; t.fn = null; fn();
    eq(x.sent.length, 1); eq(x.sent[0].params.instance, 'i1'); eq(x.sent[0].params.since, 't1');
    x.sent[0].cb(null, frData('partial', { total: 3, failed: 1, complete: 2 }, null, { unchanged: true }));
    ok(x.html().indexOf('Run status: <i>partial</i>') >= 0 && x.html().indexOf('Ccc') >= 0, 'rows kept\n' + x.html());
    eq(x.pending().length, 0, 'nothing active: no timer');
});
test('3.8 fleet run view: a failed section stays its own, Refresh now reconciles, stale replies are ignored', function() {
    var x = frSandbox();
    x.f.open('f_abcdef');
    x.sent[0].cb(null, { batches: [frBatch(''), frBatch('i1')] });
    x.sent[1].cb(null, frData('complete', { total: 1, complete: 1 }, [{ name: 'Alpha', status: 'complete' }]));
    x.sent[2].cb('timeout', null);
    ok(x.html().indexOf('could not be read: timeout') >= 0 && x.html().indexOf('Alpha') >= 0, x.html());
    ok(x.html().indexOf('Run status: <i>reading</i>') < 0 && x.html().indexOf('Run status: reading') >= 0, x.html());
    eq(x.pending().length, 1, 'retries');
    x.sent.length = 0; x.f.refresh(); eq(x.pending().length, 0);
    x.sent[0].cb(null, { batches: [frBatch(''), frBatch('i1')] });
    eq(x.sent[1].params.reconcile, 1); eq(x.sent[2].params.reconcile, 1);
    var old = x.sent[1];
    x.f.refresh(); old.cb(null, frData('running', { total: 9, installing: 9 }));
    ok(x.html().indexOf('<k>Total=9</k>') < 0);
    var b = { id: '', disabled: false, getAttribute: function(a) { return a === 'data-inst' ? 'i1' : (a === 'data-batch' ? 'b_i1' : null); } };
    x.el().onclick({ target: { closest: function() { return b; } } });
    eq(x.entered.join(), 'i1:b_i1');
});
test('3.8 fleet run view: hidden page or another view stops the polling; an unreadable run says why', function() {
    var x = frSandbox();
    x.f.open('f_abcdef');
    x.sent[0].cb(null, { batches: [frBatch('')] });
    x.sent[1].cb(null, frData('running', { total: 1, queued: 1 }));
    x.go('monitor'); var t = x.pending()[0], fn = t.fn; t.fn = null; fn();
    eq(x.sent.length, 2); eq(x.pending().length, 0);
    x.doc.hidden = true; x.go('fleetrun'); x.f.visible(); eq(x.sent.length, 2);
    x.doc.hidden = false; x.f.visible(); eq(x.sent.length, 3);
    var y = frSandbox(); y.f.open('f_abcdef'); y.sent[0].cb('The fleet run does not exist.', null);
    ok(y.html().indexOf('could not be read') >= 0 && y.html().indexOf('Loading') < 0, y.html());
});
function remoteLaunch(replies) {
    var sent = [], H = uiHelpers();
    var ctx = {
        S: { ctx: { id: 'i1' }, launching: true, appData: { apps: [] } }, window: {},
        Render: { $: fakeEl, once: function(fn) { return fn; }, plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); }, statusPill: function() { return ''; }, h: H.h, raw: H.raw, announce: function() {}, restoreFocus: function() {} },
        Api: { ajax: function(method, params, cb) { sent.push(method + ' ' + params.log_sys_id); var r = replies[sent.length - 1]; cb(r.err, r.data, r.env); } },
        Wizard: {}, Monitor: {}, Router: {}, Schedule: { title: function() {} }, setTimeout: function() { return 1; }, clearTimeout: function() {}
    };
    var src = uiModule('Launch').replace('return { startInstalls:startInstalls, startFleet:startFleet, setLaunching:setLaunching };', 'return { run:launchRemoteOne };');
    vm.runInNewContext('var Launch;\n' + src + '\nthis.__l = Launch;', ctx);
    var L = { triggered: 0, failed: 0, skipped: 0, unverified: 0, errors: [], queue: [], stopped: '' };
    ctx.S.launch = L;
    var rows = replies.map(function(r, i) { return { logSysId: 'r' + i, app: { name: 'App', scope: 'x', latest: '1' } }; });
    L.queue = rows.slice();
    (function next() { if (L.stopped || !L.queue.length) { return; } ctx.__l.run(L, L.queue.shift(), next); })();
    return { L: L, sent: sent };
}
test('2.11b remote launch: one launchRemote per row, never claimRow/attachWorker/failRow; each answer counted once', function() {
    var r = remoteLaunch([
        { err: null, data: { launched: true }, env: { ok: true, code: 'ok' } },
        { err: 'refused', data: { launched: false, status: 400 }, env: { ok: false, code: 'error' } },
        { err: 'not confirmed', data: { launched: null, unverified: true }, env: { ok: false, code: 'error' } },
        { err: 'timeout', data: null, env: null },
        { err: 'status changed', data: { status: 'cancelled' }, env: { ok: false, code: 'conflict' } },
        { err: 'busy', data: { reason: 'already being installed' }, env: { ok: false, code: 'conflict' } }
    ]);
    eq(r.sent.join(','), 'launchRemote r0,launchRemote r1,launchRemote r2,launchRemote r3,launchRemote r4,launchRemote r5');
    eq(r.L.triggered, 1); eq(r.L.failed, 2); eq(r.L.unverified, 2); eq(r.L.skipped, 1);
});
test('2.11b remote launch: refused access (401/403) stops the launch, the rest is not sent', function() {
    var r = remoteLaunch([
        { err: 'HTTP 401', data: { launched: false, status: 401 }, env: { ok: false, code: 'error' } },
        { err: null, data: { launched: true }, env: { ok: true } }, { err: null, data: { launched: true }, env: { ok: true } }
    ]);
    eq(r.sent.length, 1); eq(r.L.stopped, 'access'); eq(r.L.failed, 1); eq(r.L.skipped, 2);
});
test('2.11b sync: attach follows a running sync; a finished one is not followed', function() {
    var sb = syncSandbox([{ running: true, pct: 40, outcome: 'running', startedAt: 't1' }, { running: false, pct: 100, outcome: 'done', startedAt: 't1' }]);
    sb.attach(); eq(sb.S.syncing, true); ok(sb.html().indexOf('40%') >= 0, sb.html());
    sb.next(); ok(sb.html().indexOf('Finished') >= 0, sb.html()); eq(sb.S.syncing, false);
    var idle = syncSandbox([{ running: false, pct: 0, outcome: 'idle' }]);
    idle.S.syncGaveUp = true; idle.attach(); eq(idle.S.syncing, false); eq(idle.S.syncGaveUp, false); eq(idle.pending().length, 0);
});
test('2.11b UI: every Module.member used in the page is exported by that module', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    var missing = [];
    ['Render', 'Api', 'Router', 'Home', 'Sync', 'Wizard', 'Launch', 'Monitor', 'Queue', 'Guide', 'Context', 'Instances', 'Fleet', 'Matrix'].forEach(function(m) {
        var src = uiModule(m), ret = src.slice(src.lastIndexOf('return {'));
        var re = new RegExp('\\b' + m + '\\.([A-Za-z_$][\\w$]*)', 'g'), hit;
        while ((hit = re.exec(code))) { if (!new RegExp('[{,]\\s*' + hit[1].replace('$', '\\$') + '\\s*:').test(ret)) { missing.push(m + '.' + hit[1]); } }
    });
    eq(missing.join(','), '');
});
test('2.11b queue owner label: a tracker without an application is not reported as gone', function() {
    var m = uiSrc.match(/    function qhOwnerLabel\(o\)\{[\s\S]*?\n    \}\n/); ok(m, 'qhOwnerLabel');
    var f = vm.runInNewContext(m[0] + '\nqhOwnerLabel', {});
    eq(f({ state: 'Running' }), 'an install operation'); eq(f({ state: 'missing' }), 'an operation that no longer exists');
    eq(f({ app: 'A', version: '1.0', state: 'Running' }), 'A 1.0');
});
test('2.11b UI source: a single place changes S.ctx; the Instances view never asks for credentials', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    eq((code.match(/S\.ctx\s*=[^=]/g) || []).length, 1, 'one assignment, in Context.switchTo');
    ok(uiModule('Context').indexOf('S.ctx=') > 0);
    ok(!/type="password"/.test(uiSrc));
});

// ============================================================================
// Step 0.9 — fix script di src/fix_scripts in un fake DB dedicato (FX).
// Separato dal DB dei moduli (che resta com'e'). Supporta ^, ^OR, ^NQ, =, !=,
// IN, NOT IN, LIKE, NOT LIKE, STARTSWITH, ENDSWITH, ISEMPTY, ISNOTEMPTY, <, <=,
// >, >=, ORDERBY, deleteMultiple, deleteRecord, sys_metadata come padre delle
// tabelle di metadati, e il drop di una tabella quando si cancella il suo
// sys_db_object. Come la piattaforma con il default (glide.invalid_query.
// returns_no_rows assente su empgmarongiu1, verificato 2026-12-21) una
// condizione su un campo non valido viene IGNORATA, non rifiutata. I confronti
// di stringa non distinguono maiuscole e minuscole; un IN vuoto non trova nulla.
// Gli script girano dal sorgente, con le costanti di configurazione sostituite.
// ============================================================================
var FIXDIR = path.join(ROOT, 'src', 'fix_scripts');
var FX_SYSF = ['sys_id', 'sys_created_on', 'sys_updated_on', 'sys_mod_count', 'sys_class_name', 'sys_update_name',
               'sys_created_by', 'sys_updated_by', 'sys_name'];
var FX_META = ['sys_security_acl', 'sys_security_acl_role', 'sys_app_module', 'sys_app_application', 'sys_ui_page',
               'sys_script', 'sys_script_include', 'sysauto_script', 'sys_auto_flush', 'sys_dm_policy', 'sys_documentation', 'sys_choice',
               'sys_choice_set', 'sys_db_object', 'sys_dictionary', 'sys_properties', 'sys_user_role', 'mb_dashboard_stats', 'dynamic_schedule_task_filter'];
var FX_BASE = {
    sys_metadata: [],
    sys_update_set: ['name', 'state'], sys_remote_update_set: ['name'],
    sys_update_xml: ['name', 'update_set', 'remote_update_set', 'action', 'target_name', 'type'],
    sys_update_version: ['name', 'state'],
    sys_metadata_delete: ['sys_db_object'],
    sys_security_acl: ['name', 'operation'], sys_security_acl_role: ['sys_security_acl', 'sys_user_role'],
    sys_app_module: ['title'], sys_app_application: ['title'], sys_ui_page: ['name'], sys_script: ['name', 'collection'], sys_script_include: ['name'],
    sysauto_script: ['name'], sys_trigger: ['name'], sys_auto_flush: ['tablename', 'name'], sys_dm_policy: ['tablename', 'name'],
    sys_documentation: ['name', 'element', 'language'],
    sys_choice: ['name', 'element', 'value', 'label', 'language', 'inactive', 'sequence'],
    sys_choice_set: ['name', 'element'], sys_db_object: ['name', 'label'], sys_dictionary: ['name', 'element'],
    sys_user_role: ['name'],
    sys_properties: ['name', 'value'], sys_attachment: ['table_name', 'table_sys_id', 'file_name', 'content_type'],
    mb_dashboard_stats: ['name'], dynamic_schedule_task_filter: ['name'],
    sys_store_app: ['name', 'scope', 'version'], sys_progress_worker: ['state', 'state_code', 'error_message', 'message'],
    u_plugin_updater_install_log: ['u_status', 'u_store_app_id', 'u_target_version', 'u_app_name', 'u_progress_id', 'u_session_id', 'u_error_message'],
    u_plugin_updater_batch: ['u_batch_id'], u_plugin_updater_state: ['u_key'], u_plugin_updater_instance: ['u_name', 'u_url'],
    u_plugin_updater_audit: ['u_action', 'u_user', 'u_instance', 'u_tracker', 'u_app', 'u_app_version', 'u_locks', 'u_locks_released',
                             'u_backup_id', 'u_result', 'u_detail'],
    sys_padlock: ['resource_type', 'resource_id', 'lock_key'],
    sys_execution_tracker: ['state', 'parent', 'node', 'type', 'message', 'detail_message', 'percent_complete'],
    sys_nowmq_message: ['subject', 'state', 'attempt_count']
};
var FX = null;
function fxReset() {
    var sc = {};
    Object.keys(FX_BASE).forEach(function(t) { sc[t] = FX_SYSF.concat(FX_BASE[t]); });
    FX = { db: {}, schema: sc, instance: 'empgmarongiu1', logs: [], trace: [], refuse: {} };
}
function fxT(t) { if (!FX.db[t]) { FX.db[t] = []; } return FX.db[t]; }
function fxPut(t, rec) {
    rec.sys_id = rec.sys_id || newId();
    rec.sys_class_name = t;
    if (rec.sys_created_on === undefined) { rec.sys_created_on = NOW; }
    if (rec.sys_updated_on === undefined) { rec.sys_updated_on = rec.sys_created_on; }
    if (rec.sys_mod_count === undefined) { rec.sys_mod_count = '0'; }
    fxT(t).push(rec);
    return rec;
}
function fxAll(t) { return (FX.db[t] || []).slice(); }
function fxHas(t, rec) { return (FX.db[t] || []).indexOf(rec) >= 0; }
function fxRemove(rec) {
    var a = fxT(rec.sys_class_name), i = a.indexOf(rec);
    if (i >= 0) { a.splice(i, 1); }
    if (rec.sys_class_name === 'sys_db_object' && rec.name) {      // drop della tabella
        delete FX.schema[rec.name]; delete FX.db[rec.name];
        FX.db.sys_dictionary = fxAll('sys_dictionary').filter(function(d) { return d.name !== rec.name; });
    }
}
function fxValid(t) { return FX.schema.hasOwnProperty(t); }
function fxField(t, f) { return fxValid(t) && FX.schema[t].indexOf(f) >= 0; }
function fxRows(t) {
    if (t !== 'sys_metadata') { return fxAll(t); }
    var out = fxAll('sys_metadata');
    FX_META.forEach(function(c) { out = out.concat(fxAll(c)); });
    return out;
}
function fxLow(v) { return (v === undefined || v === null) ? '' : ('' + v).toLowerCase(); }
function fxMatch(rec, c) {
    var v = fxLow(rec[c.f]), x = fxLow(c.v);
    switch (c.op) {
        case '=': return v === x;
        case '!=': return v !== x;
        case 'IN': return x !== '' && x.split(',').indexOf(v) >= 0;
        case 'NOT IN': return x === '' || x.split(',').indexOf(v) < 0;
        case 'LIKE': return v.indexOf(x) >= 0;
        case 'NOT LIKE': return v.indexOf(x) < 0;
        case 'STARTSWITH': return v.indexOf(x) === 0;
        case 'ENDSWITH': return v.length >= x.length && v.substring(v.length - x.length) === x;
        case 'ISEMPTY': return v === '';
        case 'ISNOTEMPTY': return v !== '';
        case '<': return v < x;
        case '<=': return v <= x;
        case '>': return v > x;
        case '>=': return v >= x;
    }
    throw new Error('FX: unsupported operator ' + c.op);
}
var FX_OPS = /^([a-z_0-9]+)(ISNOTEMPTY|ISEMPTY|NOT LIKE|NOT IN|STARTSWITH|ENDSWITH|LIKE|IN|!=|>=|<=|=|>|<)(.*)$/;
function fxParse(gr, q) {
    return ('' + q).split('^NQ').map(function(g) {
        var ands = [];
        g.split('^').forEach(function(tok) {
            var m;
            if (!tok || tok === 'EQ') { return; }
            if ((m = tok.match(/^ORDERBYDESC(.+)$/))) { gr.ord.push({ f: m[1], d: -1 }); return; }
            if ((m = tok.match(/^ORDERBY(.+)$/))) { gr.ord.push({ f: m[1], d: 1 }); return; }
            var isOr = /^OR[a-z]/.test(tok), body = isOr ? tok.substring(2) : tok;
            m = body.match(FX_OPS);
            if (!m) { throw new Error('FX: unsupported encoded condition ' + tok); }
            var c = { f: m[1], op: m[2], v: m[3] };
            if (isOr) {
                if (!ands.length) { throw new Error('FX: ^OR without a previous condition'); }
                ands[ands.length - 1].push(c);
            } else { ands.push([c]); }
        });
        return ands;
    });
}
function FxGR(t) { this.t = t; this.encs = []; this.ands = []; this.ord = []; this.lim = 0; this.rows = []; this.i = -1; this.cur = null; this.vals = {}; this.isNew = false; }
FxGR.prototype.isValid = function() { return fxValid(this.t); };
FxGR.prototype.isValidField = function(f) { return fxField(this.t, f); };
FxGR.prototype.addQuery = function(f, op, v) {
    if (arguments.length === 2) { v = op; op = '='; }
    var list = [{ f: f, op: ('' + op).toUpperCase(), v: Array.isArray(v) ? v.join(',') : v }];
    this.ands.push(list);
    return { addOrCondition: function(f2, op2, v2) {
        if (arguments.length === 2) { v2 = op2; op2 = '='; }
        list.push({ f: f2, op: ('' + op2).toUpperCase(), v: v2 });
    } };
};
FxGR.prototype.addEncodedQuery = function(q) { this.encs.push(fxParse(this, q)); };
FxGR.prototype.addNullQuery = function(f) { this.ands.push([{ f: f, op: 'ISEMPTY' }]); };
FxGR.prototype.addNotNullQuery = function(f) { this.ands.push([{ f: f, op: 'ISNOTEMPTY' }]); };
FxGR.prototype.orderBy = function(f) { this.ord.push({ f: f, d: 1 }); };
FxGR.prototype.orderByDesc = function(f) { this.ord.push({ f: f, d: -1 }); };
FxGR.prototype.setLimit = function(n) { this.lim = n; };
FxGR.prototype.setWorkflow = function() { };
FxGR.prototype._ok = function(r) {
    var t = this.t;
    // condizione su un campo non valido: ignorata (default della piattaforma)
    function orl(list) {
        var vl = list.filter(function(c) { return fxField(t, c.f); });
        return !vl.length || vl.some(function(c) { return fxMatch(r, c); });
    }
    if (!this.ands.every(orl)) { return false; }
    return this.encs.every(function(groups) { return groups.some(function(ands) { return ands.every(orl); }); });
};
FxGR.prototype._select = function() {
    if (!fxValid(this.t)) { return []; }
    var self = this, rs = fxRows(this.t).filter(function(r) { return self._ok(r); }), o = this.ord;
    if (o.length) {
        rs.sort(function(a, b) {
            for (var i = 0; i < o.length; i++) {
                var x = fxLow(a[o[i].f]), y = fxLow(b[o[i].f]);
                if (x !== y) { return x < y ? -o[i].d : o[i].d; }
            }
            return 0;
        });
    }
    return this.lim ? rs.slice(0, this.lim) : rs;
};
FxGR.prototype.query = function() { this.rows = this._select(); this.i = -1; this.cur = null; };
FxGR.prototype.next = function() { this.i++; this.cur = this.rows[this.i] || null; this.vals = {}; this.isNew = false; return !!this.cur; };
FxGR.prototype.hasNext = function() { return this.i + 1 < this.rows.length; };
FxGR.prototype.getRowCount = function() { return this.rows.length; };
FxGR.prototype.get = function(a, b) {
    var two = arguments.length === 2, f = two ? a : 'sys_id', v = two ? b : a;
    this.cur = fxValid(this.t) ? (fxRows(this.t).filter(function(r) { return fxLow(r[f]) === fxLow(v); })[0] || null) : null;
    this.vals = {}; this.isNew = false;
    return !!this.cur;
};
FxGR.prototype.getValue = function(f) {
    if (!this.cur) { return null; }
    var v = this.vals.hasOwnProperty(f) ? this.vals[f] : this.cur[f];
    return (v === undefined || v === null || v === '') ? null : '' + v;
};
FxGR.prototype.getUniqueValue = function() { return this.cur ? this.cur.sys_id : null; };
FxGR.prototype.getTableName = function() { return this.t; };
FxGR.prototype.getElements = function() { return (FX.schema[this.t] || []).map(function(n) { return { getName: function() { return n; } }; }); };
FxGR.prototype.initialize = function() { this.cur = {}; this.vals = {}; this.isNew = true; };
FxGR.prototype.setValue = function(f, v) { this.vals[f] = (v === null || v === undefined) ? '' : '' + v; };
FxGR.prototype.insert = function() {
    var rec = {}, k;
    for (k in this.cur) { rec[k] = this.cur[k]; }
    for (k in this.vals) { rec[k] = this.vals[k]; }
    if (!fxValid(this.t) || (FX.refuse.insert && FX.refuse.insert(this.t, rec))) { return null; }
    fxPut(this.t, rec); FX.trace.push('insert:' + this.t);
    this.cur = rec; this.vals = {}; this.isNew = false;
    return rec.sys_id;
};
FxGR.prototype.update = function() {
    if (this.isNew) { return this.insert(); }
    if (!this.cur || (FX.refuse.update && FX.refuse.update(this.t, this.cur, this.vals))) { return null; }
    for (var k in this.vals) { this.cur[k] = this.vals[k]; }
    this.vals = {};
    this.cur.sys_mod_count = '' + ((parseInt(this.cur.sys_mod_count, 10) || 0) + 1);
    this.cur.sys_updated_on = NOW;
    FX.trace.push('update:' + this.t);
    return this.cur.sys_id;
};
FxGR.prototype.deleteRecord = function() {
    if (!this.cur || (FX.refuse.del && FX.refuse.del(this.cur.sys_class_name, this.cur))) { return false; }
    fxRemove(this.cur); FX.trace.push('delete:' + this.cur.sys_class_name);
    return true;
};
FxGR.prototype.deleteMultiple = function() {
    if (this.t === 'sys_properties') { return; }   // "Not allowing multiple record update to sys_property"
    var lim = this.lim; this.lim = 0;
    var rs = this._select(), n = 0;
    this.lim = lim;
    rs.forEach(function(r) { if (!(FX.refuse.del && FX.refuse.del(r.sys_class_name, r))) { fxRemove(r); n++; } });
    FX.trace.push('deleteMultiple:' + this.t + ':' + n);
};
function FxGA(t) { FxGR.call(this, t); this.aggs = []; this.grp = null; }
FxGA.prototype = Object.create(FxGR.prototype);
FxGA.prototype.addAggregate = function(a, f) { this.aggs.push({ a: a, f: f }); };
FxGA.prototype.groupBy = function(f) { this.grp = f; };
FxGA.prototype.query = function() {
    var rs = this._select(), g = this.grp, groups = {}, keys = [], aggs = this.aggs;
    rs.forEach(function(r) { var k = g ? fxLow(r[g]) : '*'; if (!groups[k]) { groups[k] = []; keys.push(k); } groups[k].push(r); });
    if (!g && !keys.length) { keys.push('*'); groups['*'] = []; }   // COUNT senza groupBy: una riga con 0
    this.rows = keys.map(function(k) {
        var o = {};
        aggs.forEach(function(a) {
            if (a.a === 'COUNT') { o.COUNT = '' + groups[k].length; }
            if (a.a === 'MAX') { o['MAX.' + a.f] = groups[k].length ? groups[k].map(function(r) { return '' + (r[a.f] || ''); }).sort().pop() : null; }
        });
        return o;
    });
    this.i = -1;
};
FxGA.prototype.getAggregate = function(a, f) { return this.cur ? (a === 'COUNT' ? this.cur.COUNT : this.cur[a + '.' + f]) : null; };
var fxGs = {
    info: function(m) { FX.logs.push('I ' + m); }, warn: function(m) { FX.logs.push('W ' + m); },
    error: function(m) { FX.logs.push('E ' + m); }, print: function(m) { FX.logs.push('P ' + m); },
    getProperty: function(n, d) {
        if (n === 'instance_name') { return FX.instance; }
        var p = fxAll('sys_properties').filter(function(r) { return r.name === n; })[0];
        return p ? p.value : d;
    },
    getUserName: function() { return 'admin'; },
    getUserID: function() { return '6816f79cc0a8016401c5a33be04be441'; }
};
function FxAtt() { }
FxAtt.prototype.write = function(gr, name, type, content) {
    if (FX.refuse.attach) { return null; }
    var r = fxPut('sys_attachment', { table_name: gr.getTableName(), table_sys_id: gr.getUniqueValue(), file_name: name, content_type: type, content: content });
    FX.trace.push('attach');
    return r.sys_id;
};
FxAtt.prototype.deleteAttachment = function(id) {
    var r = fxAll('sys_attachment').filter(function(a) { return a.sys_id === id; })[0];
    if (r && !(FX.refuse.del && FX.refuse.del('sys_attachment', r))) { fxRemove(r); FX.trace.push('delete:sys_attachment'); }
};
// Esegue un fix script dal sorgente con le costanti indicate. Fallisce se una
// costante non c'e' (cosi' un test non gira mai con la configurazione di default).
function fxRun(file, cfg) {
    var src = fs.readFileSync(path.join(FIXDIR, file), 'utf8');
    Object.keys(cfg || {}).forEach(function(k) {
        var re = new RegExp('var ' + k + '(\\s*)=\\s*[^;]+;');
        if (!re.test(src)) { throw new Error('fxRun: no "var ' + k + ' = ...;" in ' + file); }
        src = src.replace(re, function(all, sp) { return 'var ' + k + sp + '= ' + JSON.stringify(cfg[k]) + ';'; });
    });
    FX.logs = []; FX.trace = [];
    vm.runInNewContext(src, { GlideRecord: FxGR, GlideAggregate: FxGA, GlideDateTime: GlideDateTime, GlideSysAttachment: FxAtt, gs: fxGs,
        JSON: JSON, Math: Math, parseInt: parseInt, parseFloat: parseFloat, isNaN: isNaN, Object: Object, Array: Array,
        String: String, RegExp: RegExp, Error: Error, Number: Number }, { filename: file });
    var info = FX.logs.filter(function(l) { return l.indexOf('I ') === 0; }).map(function(l) { return l.substring(2); }).join('\n');
    return { info: info, all: FX.logs.join('\n') };
}
function fxSnap() { return JSON.stringify(FX.db); }

// ---- repair_install_log_140.js ---------------------------------------------
var REPAIR = 'repair_install_log_140.js';
function fxLogRow(o) {
    var appId = newId();
    fxPut('sys_store_app', { sys_id: appId, name: 'App ' + o.n, scope: 'x_app_' + o.n, version: o.cur });
    return fxPut(LOG, { u_status: o.status || 'complete', u_store_app_id: appId, u_target_version: o.target, u_app_name: 'App ' + o.n,
        u_session_id: 'b1', u_progress_id: o.pid || '', sys_created_on: o.created });
}
function fxStatus(r) { return fxAll(LOG).filter(function(x) { return x.sys_id === r.sys_id; })[0].u_status; }

test('FIX 0.9 repair (F4, regression): with the cap reached the OLDEST rows are examined', function() {
    fxReset();
    for (var d = 1; d <= 5; d++) { fxLogRow({ n: d, cur: d <= 2 ? '1.0.0' : '2.0.0', target: '2.0.0', created: '2026-03-0' + d + ' 10:00:00' }); }
    var r = fxRun(REPAIR, { DRY_RUN: true, LIMIT: 3 });
    ok(/da_correggere=2\b/.test(r.info), r.info);
});
test('FIX 0.9 repair (F6, regression): the worker message is appended to the reason', function() {
    fxReset();
    var pid = newId();
    fxPut('sys_progress_worker', { sys_id: pid, state: 'complete', state_code: 'error', message: 'Boom from the worker' });
    fxLogRow({ n: 1, cur: '1.0.0', target: '2.0.0', created: '2026-03-01 10:00:00', pid: pid });
    var r = fxRun(REPAIR, { DRY_RUN: true });
    ok(r.info.indexOf('\u2014 Boom from the worker') >= 0, r.info);
});
test('FIX 0.9 repair (F5): only rows created BEFORE the cutoff (2026-08-11 00:00:00 UTC) are repaired', function() {
    fxReset();
    var a = fxLogRow({ n: 1, cur: '1.0.0', target: '2.0.0', created: '2026-08-10 23:59:59' });
    var b = fxLogRow({ n: 2, cur: '1.0.0', target: '2.0.0', created: '2026-08-11 00:00:00' });
    var c = fxLogRow({ n: 3, cur: '1.0.0', target: '2.0.0', created: '2026-12-01 10:00:00' });
    var r = fxRun(REPAIR, { DRY_RUN: false });
    eq(fxStatus(a), 'failed', 'before the cutoff');
    eq(fxStatus(b), 'complete', 'at the cutoff');
    eq(fxStatus(c), 'complete', 'after the cutoff');
    ok(r.info.indexOf('CUTOFF=2026-08-11 00:00:00') >= 0, 'the cutoff is printed: ' + r.info);
});
test('FIX 0.9 repair (F7): a refused update is counted as failed, not as repaired', function() {
    fxReset();
    var a = fxLogRow({ n: 1, cur: '1.0.0', target: '2.0.0', created: '2026-03-01 10:00:00' });
    var b = fxLogRow({ n: 2, cur: '1.0.0', target: '2.0.0', created: '2026-03-02 10:00:00' });
    FX.refuse.update = function(t, rec) { return t === LOG && rec.sys_id === b.sys_id; };
    var r = fxRun(REPAIR, { DRY_RUN: false });
    eq(fxStatus(a), 'failed');
    eq(fxStatus(b), 'complete');
    ok(/aggiornate=1\b/.test(r.info) && /aggiornamenti_falliti=1\b/.test(r.info), r.info);
    ok(r.info.indexOf('APPLICATO CON ERRORI') >= 0, r.info);
});
test('FIX 0.9 repair (regression): DRY_RUN writes nothing', function() {
    fxReset();
    fxLogRow({ n: 1, cur: '1.0.0', target: '2.0.0', created: '2026-03-01 10:00:00' });
    var before = fxSnap();
    fxRun(REPAIR, { DRY_RUN: true });
    eq(fxSnap(), before);
    eq(FX.trace.length, 0);
});
test('FIX 0.9 repair (G1): the cap warning is visible in Scripts - Background (gs.info)', function() {
    fxReset();
    fxLogRow({ n: 1, cur: '2.0.0', target: '2.0.0', created: '2026-03-01 10:00:00' });
    fxLogRow({ n: 2, cur: '2.0.0', target: '2.0.0', created: '2026-03-02 10:00:00' });
    var r = fxRun(REPAIR, { DRY_RUN: true, LIMIT: 1 });
    ok(r.info.indexOf('raggiunto il tetto') >= 0, r.info);
});

// ---- release_orphan_install_lock.js ----------------------------------------
var RELEASE = 'release_orphan_install_lock.js';
var FX_OLD = '2026-12-20 22:00:00';   // 12 h prima di NOW: oltre STALE_HOURS (6)
var REL_APPLY = { MODE: 'APPLY', CONFIRM_NO_ACTIVE_TX: true };
function fxStaleOp() {
    var appId = 'dddd0000000000000000000000000002';
    fxPut('sys_store_app', { sys_id: appId, name: 'Demo App', scope: 'x_demo', version: '1.0.0' });
    var root = fxPut('sys_execution_tracker', { state: '1', type: 'sys.applifecycle.operation', node: 'node1', percent_complete: '40',
        detail_message: 'operation=app_install, app=' + appId + ', version=1.2.3, baseVersion=null', sys_created_on: FX_OLD, sys_updated_on: FX_OLD });
    var kid = fxPut('sys_execution_tracker', { state: '1', parent: root.sys_id, type: 'step', sys_created_on: FX_OLD, sys_updated_on: FX_OLD });
    var lock = fxPut('sys_padlock', { lock_key: 'r*' + root.sys_id, resource_type: 'app', resource_id: appId, sys_created_on: FX_OLD, sys_updated_on: FX_OLD });
    return { root: root, kid: kid, lock: lock };
}
test('FIX 0.9 release (F13): "lc" is declared once (the padlock-age variable is lc2)', function() {
    var src = fs.readFileSync(path.join(FIXDIR, RELEASE), 'utf8');
    eq((src.match(/(?:\bvar|,)\s*lc\s*=/g) || []).length, 1, 'declarations of lc');
    ok(/(?:\bvar|,)\s*lc2\s*=/.test(src), 'lc2 declared');
});
test('FIX 0.9 release (F13): the log says the attachment is the authoritative copy of the backup', function() {
    fxReset(); fxStaleOp();
    var d = fxRun(RELEASE, { MODE: 'DRY_RUN' });
    ok(d.info.indexOf('copia autorevole') >= 0, 'dry run: ' + d.info);
    fxReset(); fxStaleOp();
    var a = fxRun(RELEASE, REL_APPLY);
    ok(/backup salvato: npu_release_backup_\d+\.json .*copia autorevole/.test(a.info), 'apply: ' + a.info);
});
test('FIX 0.9 release (F13): the final line names the app and the version', function() {
    fxReset(); fxStaleOp();
    var a = fxRun(RELEASE, REL_APPLY);
    var line = a.info.split('\n').filter(function(l) { return l.indexOf('[PluginUpdater] release_orphan_install_lock tracker=') === 0; })[0] || '';
    ok(line.indexOf(' app=Demo App (x_demo) version=1.2.3 ') >= 0, line || a.info);
});
test('FIX 0.9 release (F13): an audit row is written before the first change and closed as released', function() {
    fxReset();
    var op = fxStaleOp();
    fxRun(RELEASE, REL_APPLY);
    var rows = fxAll('u_plugin_updater_audit');
    eq(rows.length, 1, 'audit rows');
    var au = rows[0], att = fxAll('sys_attachment')[0];
    eq(au.u_action, 'release_operation'); eq(au.u_result, 'released'); eq(au.u_tracker, op.root.sys_id);
    eq(au.u_app, 'Demo App (x_demo)'); eq(au.u_app_version, '1.2.3'); eq(au.u_locks, '1'); eq(au.u_locks_released, '1');
    eq(au.u_backup_id, att.sys_id); eq(au.u_instance, 'empgmarongiu1'); eq(au.u_user, '6816f79cc0a8016401c5a33be04be441');
    ok(('' + au.u_detail).indexOf('release_orphan_install_lock.js') >= 0, au.u_detail);
    var t = FX.trace, ia = t.indexOf('insert:u_plugin_updater_audit'), ib = t.indexOf('attach'), it = t.indexOf('update:sys_execution_tracker');
    ok(ia >= 0 && ia < ib && ib < it, t.join(' '));
    eq(fxAll('sys_padlock').length, 0, 'lock released');
    eq(op.root.state, '3', 'root failed');
});
test('FIX 0.9 release (F13): without the audit table the release still runs and says so', function() {
    fxReset();
    delete FX.schema.u_plugin_updater_audit;
    var op = fxStaleOp();
    var a = fxRun(RELEASE, REL_APPLY);
    eq(fxAll('sys_padlock').length, 0);
    eq(op.root.state, '3');
    ok(a.info.indexOf('u_plugin_updater_audit non presente') >= 0, a.info);
});
test('FIX 0.9 release (F13): if the audit row cannot be saved, nothing is changed', function() {
    fxReset();
    var op = fxStaleOp();
    FX.refuse.insert = function(t) { return t === 'u_plugin_updater_audit'; };
    var a = fxRun(RELEASE, REL_APPLY);
    eq(op.root.state, '1'); eq(op.kid.state, '1');
    eq(fxAll('sys_padlock').length, 1);
    eq(fxAll('sys_attachment').length, 0);
    ok(a.info.indexOf('STOP: ') >= 0 && a.info.indexOf('audit') >= 0, a.info);
});
test('FIX 0.9 release (F13): a backup that cannot be saved closes the audit row as refused', function() {
    fxReset();
    var op = fxStaleOp();
    FX.refuse.attach = true;
    fxRun(RELEASE, REL_APPLY);
    var rows = fxAll('u_plugin_updater_audit');
    eq(rows.length, 1, 'audit rows');
    eq(rows[0].u_result, 'refused');
    ok(('' + rows[0].u_detail).indexOf('backup') >= 0, rows[0].u_detail);
    eq(op.root.state, '1');
});
test('FIX 0.9 release (regression): DRY_RUN writes nothing, not even an audit row', function() {
    fxReset(); fxStaleOp();
    var before = fxSnap();
    fxRun(RELEASE, { MODE: 'DRY_RUN' });
    eq(fxSnap(), before);
    eq(FX.trace.length, 0);
});

// ---- reset_npu_instance.js -------------------------------------------------
var RESET = 'reset_npu_instance.js';
var FX_TABLES = [LOG, 'u_plugin_updater_batch', 'u_plugin_updater_state', 'u_plugin_updater_audit', 'u_plugin_updater_instance', 'u_plugin_updater_fleet_snapshot'];
function fxMeta(us, t, fields, updName) {
    var rec = fxPut(t, fields);
    rec.sys_update_name = updName || (t + '_' + rec.sys_id);
    if (us) {
        fxPut('sys_update_xml', { name: rec.sys_update_name, update_set: us.sys_id, action: 'INSERT_OR_UPDATE', target_name: rec.name || rec.title || '' });
        fxPut('sys_update_version', { name: rec.sys_update_name });
    }
    return rec;
}
// Istanza con l'app 2.0 installata: oggetti nel set NPU, dati runtime, storia
// dei job e delle property fuori dal set, rumore di piattaforma nel set, estranei.
function fxInstalled() {
    var us = fxPut('sys_update_set', { name: 'Now Plugin Updater 2.0.0 - Phase 0.9', state: 'complete' });
    var f = { us: us };
    FX_TABLES.forEach(function(T) { fxMeta(us, 'sys_db_object', { name: T, label: T }); });
    fxMeta(us, 'sys_dictionary', { name: LOG, element: 'u_status' }, 'sys_dictionary_' + LOG + '_u_status');
    fxMeta(us, 'sys_documentation', { name: LOG, element: 'u_status', language: 'en' }, 'sys_documentation_' + LOG + '_u_status_en');
    fxMeta(us, 'sys_choice_set', { name: LOG, element: 'u_status' }, 'sys_choice_' + LOG + '_u_status');
    fxPut('sys_choice', { name: LOG, element: 'u_status', value: 'complete', label: 'Complete', language: 'en' });
    var acl = fxMeta(us, 'sys_security_acl', { name: LOG, operation: 'read' });
    fxMeta(us, 'sys_security_acl_role', { sys_security_acl: acl.sys_id, sys_user_role: 'admin' });
    fxMeta(us, 'sys_ui_page', { name: 'pgi_plugin_updater' });
    fxMeta(us, 'sys_script_include', { name: 'PluginUpdaterAjax' });
    // 2.0 Fase 2.1: Business Rule della tabella delle istanze e property di configurazione nel set
    f.br = fxMeta(us, 'sys_script', { name: 'NPU - Validate instance', collection: 'u_plugin_updater_instance' });
    f.appProp = fxMeta(us, 'sys_properties', { name: 'npu.remote.allowed_hosts', value: '*.service-now.com' });
    f.keepBr = fxPut('sys_script', { name: 'Other rule', collection: 'incident' });
    fxMeta(us, 'sys_app_application', { title: 'Now Plugin Updater' });
    fxMeta(us, 'sys_app_module', { title: 'Plugin Updater' });
    fxMeta(us, 'sysauto_script', { name: 'Plugin Updater - Monitor' });
    fxMeta(us, 'sys_auto_flush', { tablename: LOG, name: 'Now Plugin Updater: install log retention' });
    fxMeta(us, 'sys_dm_policy', { tablename: LOG, name: LOG + ' policy' });
    fxPut(LOG, { u_status: 'complete' }); fxPut(LOG, { u_status: 'failed' });
    // rumore di piattaforma catturato nel set NPU (la sua storia e' fuori dal set)
    f.noise = fxMeta(us, 'mb_dashboard_stats', { name: 'stats' });
    f.noise2 = fxMeta(us, 'dynamic_schedule_task_filter', { name: 'Planned Maintenance Tasks' });
    // dati runtime e la loro storia
    fxPut('sys_trigger', { name: 'Plugin Updater - Store Sync (once)' });
    f.other = fxPut('sys_update_set', { name: 'Default', state: 'in progress' });
    var prop = fxMeta(null, 'sys_properties', { name: 'x_npu.sync_runtime_state', value: '{}' });
    fxPut('sys_update_xml', { name: prop.sys_update_name, update_set: f.other.sys_id, target_name: 'x_npu.sync_runtime_state' });
    f.stuck = fxMeta(null, 'sys_properties', { name: 'x_npu.stuck_op_hours', value: '6' });
    // storia dei job one-shot (F1): i job si sono gia' cancellati da soli
    f.jobDel = fxPut('sys_metadata_delete', { sys_update_name: 'sysauto_script_' + newId(), sys_db_object: 'sysauto_script', sys_name: 'Plugin Updater - Store Sync (once)' });
    f.jobXml = fxPut('sys_update_xml', { name: 'sysauto_script_' + newId(), update_set: f.other.sys_id, target_name: 'Plugin Updater - Store Sync (once)' });
    // allegati di backup della release (F11) e allegati estranei
    var tr = fxPut('sys_execution_tracker', { state: '3' });
    f.bk = fxPut('sys_attachment', { table_name: 'sys_execution_tracker', table_sys_id: tr.sys_id, file_name: 'npu_release_backup_20261220220000.json' });
    f.keepAtt1 = fxPut('sys_attachment', { table_name: 'sys_execution_tracker', table_sys_id: tr.sys_id, file_name: 'other.json' });
    f.keepAtt2 = fxPut('sys_attachment', { table_name: 'incident', table_sys_id: newId(), file_name: 'npu_release_backup_x.json' });
    // estranei che devono restare
    f.keepJob = fxPut('sysauto_script', { name: 'Other job' });
    f.keepVer = fxPut('sys_update_version', { name: 'sys_ui_page_' + newId() });
    f.keepDel = fxPut('sys_metadata_delete', { sys_update_name: 'sysauto_script_' + newId(), sys_db_object: 'sysauto_script', sys_name: 'Other job' });
    return f;
}
test('FIX 0.9 reset (F1): the history of the one-shot jobs is removed in execute', function() {
    fxReset();
    var f = fxInstalled();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(!fxHas('sys_metadata_delete', f.jobDel), 'sys_metadata_delete of a deleted job\n' + r.info);
    ok(!fxHas('sys_update_xml', f.jobXml), 'sys_update_xml of the job in another set');
    ok(fxHas('sys_metadata_delete', f.keepDel), 'history of another job kept');
    ok(fxHas('sysauto_script', f.keepJob), 'another job kept');
});
test('FIX 0.9 reset (F1/F3): verify counts the history of the one-shot jobs', function() {
    fxReset();
    delete FX.schema[LOG]; delete FX.schema.u_plugin_updater_batch; delete FX.schema.u_plugin_updater_state; delete FX.schema.u_plugin_updater_audit;
    fxPut('sys_metadata_delete', { sys_update_name: 'sysauto_script_' + newId(), sys_db_object: 'sysauto_script', sys_name: 'Plugin Updater - Store Sync (once)' });
    var r = fxRun(RESET, { MODE: 'verify' });
    ok(/sys_metadata_delete jobs Plugin Updater - \*: 1\b/.test(r.info), r.info);
    ok(/RESULT: NOT CLEAN/.test(r.info), r.info);
});
test('FIX 0.9 reset (F2): a rerun after the properties were deleted still removes their history', function() {
    fxReset();
    var f = fxInstalled(), pid = newId();
    var x = fxPut('sys_update_xml', { name: 'sys_properties_' + pid, update_set: f.other.sys_id, target_name: 'x_npu.sync_state' });
    var d = fxPut('sys_metadata_delete', { sys_update_name: 'sys_properties_' + pid, sys_db_object: 'sys_properties', sys_name: 'x_npu.sync_state' });
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(!fxHas('sys_update_xml', x), 'sys_update_xml of a deleted property\n' + r.info);
    ok(!fxHas('sys_metadata_delete', d), 'sys_metadata_delete of a deleted property');
});
test('FIX 0.9 reset (F3): verify reports the history left for a shipped 1.7.2 name and the 2.0 classes', function() {
    fxReset();
    fxPut('sys_update_version', { name: 'sys_app_module_5bebe5d4877503103ad5851d8bbb355e' });
    fxPut('sys_auto_flush', { tablename: 'u_plugin_updater_batch', name: 'x' });
    var r = fxRun(RESET, { MODE: 'verify' });
    ok(/sys_update_version \(1\.7\.2 names\): 1\b/.test(r.info), r.info);
    ok(/sys_auto_flush app tables: 1\b/.test(r.info), r.info);
    ok(/RESULT: NOT CLEAN/.test(r.info), r.info);
});
test('FIX 0.9 reset (F3): after execute, a separate verify reports CLEAN', function() {
    fxReset();
    fxInstalled();
    var e = fxRun(RESET, { MODE: 'execute' });
    var v = fxRun(RESET, { MODE: 'verify' });
    ok(/RESULT: CLEAN\b/.test(v.info), v.info + '\n--- execute:\n' + e.info);
});
test('FIX 0.9 reset (F8): without NPU update sets but with app residues it does not say "already reset" and deletes nothing', function() {
    fxReset();
    fxPut(LOG, { u_status: 'complete' });
    fxPut('sys_trigger', { name: 'Plugin Updater - Store Sync (once)' });
    var before = fxSnap();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(r.info.indexOf('already reset') < 0, r.info);
    ok(r.info.indexOf('NOT RESET') >= 0, r.info);
    eq(fxSnap(), before, 'nothing deleted');
});
test('FIX 0.9 reset (F8, regression): an instance with nothing left is reported as already reset', function() {
    fxReset();
    FX_TABLES.forEach(function(T) { delete FX.schema[T]; });
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(r.info.indexOf('already reset') >= 0, r.info);
    eq(FX.trace.length, 0);
});
test('FIX 0.9 reset (F9): records of other tables captured in an NPU set are listed as unexpected and kept, with their history', function() {
    fxReset();
    var f = fxInstalled();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(fxHas('mb_dashboard_stats', f.noise) && fxHas('dynamic_schedule_task_filter', f.noise2), 'noise records kept\n' + r.info);
    var vers = fxAll('sys_update_version').map(function(v) { return v.name; });
    ok(vers.indexOf(f.noise.sys_update_name) >= 0 && vers.indexOf(f.noise2.sys_update_name) >= 0, 'their history kept');
    ok(r.info.indexOf('unexpected, not deleted: 2') >= 0 && r.info.indexOf(f.noise.sys_update_name) >= 0, r.info);
});
test('FIX 0.9 reset (F10): a purge over the cap is refused and nothing at all is deleted', function() {
    fxReset();
    var f = fxInstalled(), page = fxAll('sys_ui_page')[0];
    for (var i = 0; i < 5001; i++) { fxPut('sys_update_version', { name: page.sys_update_name }); }
    var before = fxSnap();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(/REFUSED .*over the cap of 5000/.test(r.info), r.info);
    ok(/STOPPED/.test(r.info), r.info);
    eq(fxSnap(), before, 'nothing deleted');
    ok(fxHas('sys_update_set', f.us), 'NPU update set kept for the rerun');
});
test('FIX 0.9 reset (F10): a query on a field the table does not have is refused, not run on the whole table', function() {
    fxReset();
    fxInstalled();
    FX.schema.sys_metadata_delete = FX.schema.sys_metadata_delete.filter(function(x) { return x !== 'sys_update_name'; });
    var before = fxSnap();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(/REFUSED .*invalid field sys_update_name/.test(r.info), r.info);
    eq(fxSnap(), before, 'nothing deleted');
});
test('FIX 0.9 reset (F10): empty or "null" names never reach a history purge', function() {
    fxReset();
    var f = fxInstalled();
    fxPut('sys_update_xml', { name: 'null', update_set: f.us.sys_id });
    fxPut('sys_update_xml', { name: '', update_set: f.us.sys_id });
    var keep = fxPut('sys_update_version', { name: 'null' }), keep2 = fxPut('sys_update_version', { name: '' });
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(fxHas('sys_update_version', keep) && fxHas('sys_update_version', keep2), r.info);
});
test('FIX 0.9 reset (F10, regression): an app table is emptied in full even over the cap', function() {
    fxReset();
    fxInstalled();
    for (var i = 0; i < 5001; i++) { fxPut(LOG, { u_status: 'complete' }); }
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(FX.trace.indexOf('deleteMultiple:' + LOG + ':5003') >= 0, FX.trace.join(' ') + '\n' + r.info);
});
test('FIX 0.9 reset (F11): x_npu.stuck_op_hours and the release backups on sys_execution_tracker are removed', function() {
    fxReset();
    var f = fxInstalled();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(!fxHas('sys_properties', f.stuck), 'stuck_op_hours\n' + r.info);
    ok(!fxHas('sys_attachment', f.bk), 'release backup');
    ok(fxHas('sys_attachment', f.keepAtt1) && fxHas('sys_attachment', f.keepAtt2), 'other attachments kept');
});
test('FIX 0.9 reset (F12): the header describes the current runtime state and the scoped-app case', function() {
    var src = fs.readFileSync(path.join(FIXDIR, RESET), 'utf8'), head = src.substring(0, src.indexOf('(function'));
    ['x_npu.sync_runtime_state', 'x_npu.stuck_op_hours', 'npu_release_backup_', 'sys_metadata_delete', 'unexpected, not deleted', 'scoped']
        .forEach(function(w) { ok(head.indexOf(w) >= 0, 'header mentions ' + w); });
});
test('FIX 0.9 reset (G1): on another instance nothing is deleted and the block is visible (gs.info)', function() {
    fxReset();
    fxInstalled();
    FX.instance = 'demobcrmeraptor172149';
    var before = fxSnap();
    var r = fxRun(RESET, { MODE: 'execute' });
    eq(fxSnap(), before);
    ok(r.info.indexOf('blocked') >= 0, r.info);
});
test('FIX 0.9 reset (G1): a refused app-record delete is visible (gs.info) and the update sets are kept', function() {
    fxReset();
    var f = fxInstalled();
    FX.refuse.del = function(t) { return t === 'sys_security_acl'; };
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(r.info.indexOf('FAILED') >= 0, r.info);
    ok(fxHas('sys_update_set', f.us), 'NPU update set kept');
});
test('FIX 0.9 reset (regression): dryrun and verify write nothing', function() {
    fxReset();
    fxInstalled();
    var before = fxSnap();
    fxRun(RESET, { MODE: 'dryrun' });
    eq(fxSnap(), before, 'dryrun');
    fxRun(RESET, { MODE: 'verify' });
    eq(fxSnap(), before, 'verify');
    eq(FX.trace.length, 0);
});

test('FIX 2.1 reset: the Business Rules of the instance table and npu.remote.allowed_hosts are removed; other rules stay', function() {
    fxReset();
    var f = fxInstalled();
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(!fxHas('sys_script', f.br), 'NPU business rule\n' + r.info);
    ok(!fxHas('sys_properties', f.appProp), 'npu.remote.allowed_hosts');
    ok(fxHas('sys_script', f.keepBr), 'a rule of another table is kept');
    var v = fxRun(RESET, { MODE: 'verify' });
    ok(/sys_script \(Business Rules\) on app tables: 0\b/.test(v.info), v.info);
});

test('FIX 7.1 reset: the npu_viewer role and the pre-flight property are removed; other roles stay', function() {
    fxReset();
    var f = fxInstalled();
    var role = fxMeta(f.us, 'sys_user_role', { name: 'npu_viewer' });
    var keep = fxPut('sys_user_role', { name: 'itil' });
    var prop = fxMeta(f.us, 'sys_properties', { name: 'npu.preflight.max_sync_age_hours', value: '24' });
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(!fxHas('sys_user_role', role), 'npu_viewer\n' + r.info);
    ok(fxHas('sys_user_role', keep), 'another role is kept');
    ok(!fxHas('sys_properties', prop), 'npu.preflight.max_sync_age_hours');
    var v = fxRun(RESET, { MODE: 'verify' });
    ok(/sys_user_role npu_viewer: 0\b/.test(v.info), v.info);
});

console.log('\n0.9b — C2 literals, C3 dead code, C4 tracker states');
function siSource(n) { return fs.readFileSync(path.join(SI, n + '.js'), 'utf8'); }
function fnBody(src, name) {
    var a = src.indexOf('\n    ' + name + ': function(');
    if (a < 0) { throw new Error('function not found: ' + name); }
    var b = src.indexOf('\n    },', a);
    return src.substring(a, b);
}
test('C2: the log table name and the active statuses are written once (NPUBase)', function() {
    ['NPUCatalog', 'NPUInstallLog', 'NPUReconciler', 'NPUQueueHealth', 'NPUStoreSync', 'PluginUpdaterAjax'].forEach(function(n) {
        var src = siSource(n);
        ok(src.indexOf("'u_plugin_updater_install_log'") < 0, n + ' repeats the table name');
        ok(src.indexOf("'queued,installing,in_progress'") < 0, n + ' repeats the active statuses');
    });
    var base = siSource('NPUBase');
    eq(base.split("'u_plugin_updater_install_log'").length - 1, 1, 'NPUBase.LOG_TABLE');
    eq(base.split("'queued,installing,in_progress'").length - 1, 1, 'NPUBase.ACTIVE_STATUSES');
});
test('C2: myLatestBatch and _batchLastActivityMs still read the log table', function() {
    var r = row({ batch: 'b_c2', status: 'queued', started: '2026-12-21 09:00:00' });
    ok(new NPUInstallLog().myLatestBatch() !== undefined);
    ok(new NPUReconciler()._batchLastActivityMs('b_c2') >= 0);
    ok(r.sys_id);
});
test('C3: _trackerFailure is gone and failMessage uses the message of the tracker row', function() {
    ok(siSource('NPUReconciler').indexOf('_trackerFailure') < 0, '_trackerFailure still in NPUReconciler');
    var m = new NPUReconciler();
    var w = { source: 'worker', id: 'ffff0000000000000000000000000001', message: 'Executing queued operation', trackerFail: 'Aborting installation of x_dep' };
    eq(m.failMessage(w, { matches: false, current: '1.0' }, '2.0'), 'Install did not apply: still at 1.0, below the target 2.0 — Aborting installation of x_dep');
    eq(m.failMessage({ source: 'worker', id: 'ffff0000000000000000000000000001', message: 'Executing queued operation' }, { matches: false, current: '1.0' }, '2.0'),
       'Install did not apply: still at 1.0, below the target 2.0');
});
test('C3: verify() answers matches and current only (exact was never read)', function() {
    var a = put('sys_store_app', { name: 'App', scope: 'x_a', version: '1.5' });
    var r = new NPUReconciler().verify(a.sys_id, '1.5');
    eq(J(r), J({ matches: true, current: '1.5' }));
    eq(J(new NPUReconciler().verify(a.sys_id, '2.0')), J({ matches: false, current: '1.5' }));
});
test('C3: _qhMessages has no redundant detail checks after the early return', function() {
    var body = fnBody(siSource('NPULocalAdapter'), 'queueMessages');
    var after = body.substring(body.indexOf('var ga = '));
    ok(after.indexOf('if (detail)') < 0 && after.indexOf('if (!detail)') < 0, 'detail is tested again below the early return');
});
test('C3: _qhMessages answers the same with detail (byState, maxAttempts, oldest) and without (waiting only)', function() {
    put('sys_nowmq_message', { subject: 'sys.applifecycle.operation', state: 'READY', attempt_count: '3', sequence: '1', body: '{}' });
    put('sys_nowmq_message', { subject: 'sys.applifecycle.operation', state: 'DELIVERED', attempt_count: '9', sequence: '2', body: '{}' });
    var q = new NPUQueueHealth();
    var d = q._qhMessages(true), l = q._qhMessages(false);
    eq(d.waiting, 1); eq(d.maxAttempts, 3); eq(d.byState.READY, 1); eq(d.byState.DELIVERED, 1);
    eq(J(l), J({ waiting: 1 }));
});
test('C4: the dependency tree reads the tracker states from sys_choice, not from hard-coded numbers', function() {
    // Valori diversi dai default (0..4): con stMap a mano ogni nodo risultava 'queued'.
    var map = { pending: '10', running: '11', successful: '12', failed: '13', cancelled: '14' }, seq = 0;
    Object.keys(map).forEach(function(k) {
        put('sys_choice', { name: 'sys_execution_tracker', element: 'state', language: 'en', inactive: false,
                            label: k.charAt(0).toUpperCase() + k.slice(1), value: map[k], sequence: '' + (seq++) });
    });
    var r = put('sys_execution_tracker', { state: '11', parent: '', name: 'root' });
    ['x_p:1.0:10', 'x_r:1.0:11', 'x_s:1.0:12', 'x_f:1.0:13', 'x_c:1.0:14'].forEach(function(t) {
        var p = t.split(':');
        put('sys_execution_tracker', { state: p[2], parent: r.sys_id, name: 'Installing application ' + p[0] + ':' + p[1], percent_complete: '5' });
    });
    var t = new NPUInstallLog()._dependencyTreeForBatch([r.sys_id]).byRoot[r.sys_id];
    eq(t.x_p.status, 'queued'); eq(t.x_r.status, 'installing'); eq(t.x_s.status, 'complete');
    eq(t.x_f.status, 'failed'); eq(t.x_c.status, 'cancelled');
});
test('C4: with the default states the result is the one of 0.9 (and an unknown state is queued)', function() {
    var r = put('sys_execution_tracker', { state: '1', parent: '', name: 'root' });
    ['x_a:0', 'x_b:1', 'x_c:2', 'x_d:3', 'x_e:4', 'x_g:9'].forEach(function(s) {
        var p = s.split(':');
        put('sys_execution_tracker', { state: p[1], parent: r.sys_id, name: 'Installing application ' + p[0] + ':2.0', percent_complete: '0' });
    });
    var t = new NPUInstallLog()._dependencyTreeForBatch([r.sys_id]).byRoot[r.sys_id];
    eq(t.x_a.status, 'queued'); eq(t.x_b.status, 'installing'); eq(t.x_c.status, 'complete');
    eq(t.x_d.status, 'failed'); eq(t.x_e.status, 'cancelled'); eq(t.x_g.status, 'queued');
});

console.log('\n2.1 — instance registry: URL, allow-list, alias, delete guard (R1-R3, R11)');
var NPUInstances = ctx.NPUInstances;
var INST = 'u_plugin_updater_instance';
function inst() { return new NPUInstances(); }
// Record finto per validateRecord: getValue/setValue/getUniqueValue come un GlideRecord.
function fakeRec(vals, id) {
    return { v: vals, id: id || '',
        getValue: function(f) { var x = this.v[f]; return (x === undefined || x === '') ? null : '' + x; },
        setValue: function(f, x) { this.v[f] = '' + x; },
        getUniqueValue: function() { return this.id; } };
}
function aliasFixture(url, opt) {
    opt = opt || {};
    var a = put('sys_alias', { id: 'NPU_T', type: opt.type || 'connection', connection_type: opt.ctype || 'http_connection' });
    if (!opt.noConn) {
        put('http_connection', { connection_alias: a.sys_id, active: 'true', connection_url: url, credential: opt.noCred ? '' : 'cccc0000000000000000000000000001' });
    }
    if (opt.second) { put('http_connection', { connection_alias: a.sys_id, active: 'true', connection_url: url, credential: 'cccc0000000000000000000000000002' }); }
    if (opt.inactiveExtra) { put('http_connection', { connection_alias: a.sys_id, active: 'false', connection_url: 'https://other.service-now.com', credential: 'cccc0000000000000000000000000003' }); }
    return a.sys_id;
}

test('2.1 normalizeUrl: valid forms become https://<host> in lower case', function() {
    var m = inst();
    eq(m.normalizeUrl('https://Demo.Service-Now.com').url, 'https://demo.service-now.com');
    eq(m.normalizeUrl('  https://demo.service-now.com/  ').url, 'https://demo.service-now.com');
    eq(m.normalizeUrl('HTTPS://demo.service-now.com:443').url, 'https://demo.service-now.com');
    eq(m.normalizeUrl('https://demo.service-now.com.').url, 'https://demo.service-now.com');
});
test('2.1 normalizeUrl: refuses http, path, query, fragment, userinfo, other ports, IPs, single labels, empty', function() {
    var m = inst();
    [['http://demo.service-now.com', 'Only https'],
     ['https://demo.service-now.com/now/nav', 'path'],
     ['https://demo.service-now.com?x=1', 'path'],
     ['https://demo.service-now.com#a', 'path'],
     ['https://user:pw@demo.service-now.com', 'user name'],
     ['https://demo.service-now.com:8443', 'port'],
     ['https://10.0.0.1', 'IP'],
     ['https://[::1]', 'IP'],
     ['https://localhost', 'not valid'],
     ['https://-bad.service-now.com', 'not valid'],
     ['ftp://demo.service-now.com', 'must look like'],
     ['', 'required'],
     [null, 'required']].forEach(function(c) {
        var r = m.normalizeUrl(c[0]);
        ok(!r.ok && r.error.indexOf(c[1]) >= 0, JSON.stringify(c[0]) + ' -> ' + r.error);
    });
});
test('2.1 allowedPatterns: no property = the default *.service-now.com', function() {
    var a = inst().allowedPatterns();
    eq(a.source, 'default'); eq(J(a.patterns), J([{ suffix: 'service-now.com' }]));
});
test('2.1 allowedPatterns: an empty property allows nothing (fail closed)', function() {
    put('sys_properties', { name: 'npu.remote.allowed_hosts', value: '' });
    var a = inst().allowedPatterns();
    eq(a.source, 'property'); eq(a.patterns.length, 0);
    ok(!inst().hostAllowed('demo.service-now.com', a));
});
test('2.1 allowedPatterns: exact hosts and *.domain; *, *.com and IPs are ignored with a warning', function() {
    put('sys_properties', { name: 'npu.remote.allowed_hosts', value: ' *.Service-Now.com, example.org, *, *.com, 10.0.0.1 ,' });
    var a = inst().allowedPatterns();
    eq(J(a.patterns), J([{ suffix: 'service-now.com' }, { exact: 'example.org' }]));
    eq(J(a.invalid), J(['*', '*.com', '10.0.0.1']));
    ok(logLines.some(function(l) { return l.indexOf('W ') === 0 && l.indexOf('ignored invalid entries') >= 0; }), 'warning logged');
});
test('2.1 hostAllowed: *.domain matches one or more labels below it, never the bare domain or a look-alike', function() {
    var m = inst(), a = m.allowedPatterns();
    ok(m.hostAllowed('demo.service-now.com', a));
    ok(m.hostAllowed('a.b.service-now.com', a));
    ok(!m.hostAllowed('service-now.com', a), 'bare domain');
    ok(!m.hostAllowed('evilservice-now.com', a), 'look-alike');
    ok(!m.hostAllowed('demo.service-now.com.evil.io', a), 'suffix trick');
    ok(!m.hostAllowed('', a));
});
test('2.1 aliasProblem: a connection alias with one active HTTP(s) connection, a credential and the same URL is accepted', function() {
    var id = aliasFixture('https://demo.service-now.com/', { inactiveExtra: true });
    eq(inst().aliasProblem(id, 'https://demo.service-now.com'), '');
});
test('2.1 aliasProblem: each defect has its own message', function() {
    var u = 'https://demo.service-now.com';
    ok(inst().aliasProblem('', u).indexOf('Select') === 0);
    ok(inst().aliasProblem('not-a-sys-id', u).indexOf('Select') === 0);
    ok(inst().aliasProblem('aaaa0000000000000000000000000099', u).indexOf('does not exist') >= 0);
    reset(); ok(inst().aliasProblem(aliasFixture(u, { type: 'credential' }), u).indexOf('Connection alias') >= 0);
    reset(); ok(inst().aliasProblem(aliasFixture(u, { noConn: true }), u).indexOf('no active') >= 0);
    reset(); ok(inst().aliasProblem(aliasFixture(u, { second: true }), u).indexOf('more than one') >= 0);
    reset(); ok(inst().aliasProblem(aliasFixture(u, { noCred: true }), u).indexOf('no credential') >= 0);
    reset(); ok(inst().aliasProblem(aliasFixture('https://other.service-now.com', {}), u).indexOf('does not match') >= 0);
});
test('2.1 validateRecord: a valid record is accepted and stored normalized', function() {
    var id = aliasFixture('https://demo.service-now.com');
    var r = fakeRec({ u_name: '  Demo  ', u_url: 'HTTPS://Demo.service-now.com/', u_alias: id });
    eq(inst().validateRecord(r), '');
    eq(r.v.u_name, 'Demo'); eq(r.v.u_url, 'https://demo.service-now.com');
});
test('2.1 validateRecord: host outside the allow-list, empty allow-list, duplicate URL, missing name', function() {
    var id = aliasFixture('https://demo.example.net');
    ok(inst().validateRecord(fakeRec({ u_name: 'X', u_url: 'https://demo.example.net', u_alias: id })).indexOf('not in the allow-list') >= 0);
    reset(); id = aliasFixture('https://demo.service-now.com');
    put('sys_properties', { name: 'npu.remote.allowed_hosts', value: '' });
    ok(inst().validateRecord(fakeRec({ u_name: 'X', u_url: 'https://demo.service-now.com', u_alias: id })).indexOf('is empty') >= 0);
    reset(); id = aliasFixture('https://demo.service-now.com');
    var other = put(INST, { u_name: 'Old', u_url: 'https://demo.service-now.com' });
    ok(inst().validateRecord(fakeRec({ u_name: 'X', u_url: 'https://demo.service-now.com', u_alias: id })).indexOf('already uses') >= 0);
    eq(inst().validateRecord(fakeRec({ u_name: 'Old', u_url: 'https://demo.service-now.com', u_alias: id }, other.sys_id)), '', 'the record itself is not a duplicate');
    ok(inst().validateRecord(fakeRec({ u_name: ' ', u_url: 'https://demo.service-now.com', u_alias: id }, other.sys_id)).indexOf('name is required') >= 0);
});
test('2.1 deleteProblem: open rows or batches of THIS instance block the delete; final rows and other instances do not', function() {
    var A = 'ab000000000000000000000000000001', B = 'ab000000000000000000000000000002';
    eq(inst().deleteProblem(A), '');
    put(LOG, { u_target_instance: A, u_status: 'complete' });
    put(LOG, { u_target_instance: B, u_status: 'queued' });
    put('u_plugin_updater_batch', { u_target_instance: A, u_state: 'failed' });
    eq(inst().deleteProblem(A), '', 'only final rows');
    put(LOG, { u_target_instance: A, u_status: 'installing' });
    put('u_plugin_updater_batch', { u_target_instance: A, u_state: 'running' });
    var p = inst().deleteProblem(A);
    ok(p.indexOf('1 install still open') >= 0 && p.indexOf('1 batch still open') >= 0, p);
    eq(J(inst().openWork(B)), J({ rows: 1, batches: 0 }));
    eq(J(inst().openWork('bad')), J({ rows: 0, batches: 0 }));
});
test('2.1 R3: NPUInstances never reads a credential', function() {
    var src = siSource('NPUInstances');
    ["'password'", 'getCredentialAttribute', 'getDecryptedValue', 'ConnectionInfoProvider', 'basic_auth_credentials', 'user_password'].forEach(function(w) {
        ok(src.indexOf(w) < 0, 'NPUInstances mentions ' + w);
    });
});
function runBr(file, current, stub) {
    var calls = [], msgs = [];
    var g = { NPUInstances: function() { this.validateRecord = function(c) { calls.push('validate'); return stub(c); };
                                            this.retargetProblem = function() { return ''; };
                                            this.deleteProblem = function(id) { calls.push('delete:' + id); return stub(id); }; } };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'src', 'business_rule', file), 'utf8'),
        { current: current, previous: null, global: g, gs: { addErrorMessage: function(m) { msgs.push(m); } } });
    return { calls: calls, msgs: msgs };
}
function brCurrent(op, changed, active) {
    var c = { op: op, aborted: false, operation: function() { return this.op; },
        getValue: function(f) { return f === 'u_active' ? active : ''; },
        getUniqueValue: function() { return 'ab000000000000000000000000000001'; },
        setAbortAction: function(b) { this.aborted = b; } };
    ['u_url', 'u_alias', 'u_name', 'u_active'].forEach(function(f) { c[f] = { changes: function() { return changed.indexOf(f) >= 0; } }; });
    return c;
}
test('2.1 BR validate: insert always validates; a refusal aborts with the message', function() {
    var c = brCurrent('insert', [], '1');
    var r = runBr('npu_validate_instance.js', c, function() { return 'Bad URL.'; });
    eq(J(r.calls), J(['validate'])); eq(J(r.msgs), J(['Bad URL.'])); ok(c.aborted);
});
test('2.1 BR validate: an update of other fields (connection test result) is not revalidated', function() {
    var c = brCurrent('update', [], '1');
    var r = runBr('npu_validate_instance.js', c, function() { return 'should not run'; });
    eq(r.calls.length, 0); ok(!c.aborted);
});
test('2.1 BR validate: a change of URL, alias or name, or a reactivation, is revalidated; a deactivation is not', function() {
    ['u_url', 'u_alias', 'u_name'].forEach(function(f) {
        eq(runBr('npu_validate_instance.js', brCurrent('update', [f], '0'), function() { return ''; }).calls.length, 1, f);
    });
    eq(runBr('npu_validate_instance.js', brCurrent('update', ['u_active'], '1'), function() { return ''; }).calls.length, 1, 'reactivation');
    eq(runBr('npu_validate_instance.js', brCurrent('update', ['u_active'], '0'), function() { return ''; }).calls.length, 0, 'deactivation');
});
test('2.1 BR delete: a problem aborts the delete, no problem lets it through', function() {
    var c = brCurrent('delete', [], '1');
    var r = runBr('npu_protect_instance_delete.js', c, function() { return 'Open installs.'; });
    eq(J(r.calls), J(['delete:ab000000000000000000000000000001'])); ok(c.aborted);
    var c2 = brCurrent('delete', [], '1');
    runBr('npu_protect_instance_delete.js', c2, function() { return ''; });
    ok(!c2.aborted);
});

console.log('\n2.2 — remote transport: allow-list, target checks, auth, outcome, secrets (R5, R2, R3)');
var NPURemote = ctx.NPURemote;
var CANARY_PW = 'CANARY-pw-7Qx#9_kz', CANARY_TOK = 'CANARY-tok-A1b2C3', CANARY_TOK2 = 'CANARY-tok-D4e5F6';
var T_URL = 'https://demo.service-now.com';
var ALL_OUT = [];   // ogni esito di call(), per la canary finale
function rem() { return new NPURemote(); }
var ALL_LOGS = [];  // righe di log scritte durante ogni chiamata
function rcall(id, key, opts) { var n = logLines.length; var o = rem().call(id, key, opts); ALL_OUT.push(o); ALL_LOGS = ALL_LOGS.concat(logLines.slice(n)); return o; }
// Istanza remota completa: record, alias, connessione, credenziale (classe), provider finto.
function remoteFixture(opt) {
    opt = opt || {};
    REST = { calls: [], script: opt.script || [], route: opt.route || null }; CONN = { aliases: {}, reads: 0 };
    var aliasId = aliasFixture(opt.connUrl || T_URL, {});
    put('discovery_credentials', { sys_id: 'cccc0000000000000000000000000001',
        sys_class_name: opt.cls || (opt.oauth ? 'oauth_2_0_credentials' : 'basic_auth_credentials') });
    if (!opt.oauth && !opt.cls) { put('basic_auth_credentials', { sys_id: 'cccc0000000000000000000000000001', user_name: opt.user === undefined ? 'svc_npu' : opt.user }); }
    var i = put(INST, { u_name: 'Target', u_url: opt.url || T_URL, u_alias: aliasId, u_active: opt.inactive ? 'false' : 'true' });
    CONN.aliases[aliasId] = { url: opt.infoUrl || T_URL, user: opt.user === undefined ? 'svc_npu' : opt.user,
        password: opt.pw === undefined ? CANARY_PW : opt.pw, tokens: opt.tokens || [CANARY_TOK] };
    if (opt.noInfo) { delete CONN.aliases[aliasId]; }
    return i.sys_id;
}
function lastReq() { return REST.calls[REST.calls.length - 1]; }

test('2.2 Basic GET on the Table API: URL, method, query, default limit, headers, credential, outcome', function() {
    var id = remoteFixture({ script: [{ status: 200, body: '{"result":[{"version":"1.2.3"}]}', headers: { 'x-total-count': '1108' } }] });
    var o = rcall(id, 'table.read', { args: { table: 'sys_scope' }, query: { sysparm_query: 'sys_class_name=sys_store_app', sysparm_fields: 'version' } });
    eq(J(Object.keys(o)), J(['ok', 'code', 'status', 'data', 'error', 'meta']), 'outcome keys');
    ok(o.ok, o.error); eq(o.code, 'ok'); eq(o.status, 200); eq(o.data.result[0].version, '1.2.3');
    eq(o.meta.total, 1108); eq(o.meta.documented, true); eq(o.meta.write, false); eq(o.meta.attempts, 1);
    var r = lastReq();
    eq(r.endpoint, T_URL + '/api/now/table/sys_scope'); eq(r.method, 'GET'); eq(r.timeout, 30000);
    eq(J(r.query), J([['sysparm_query', 'sys_class_name=sys_store_app'], ['sysparm_fields', 'version'], ['sysparm_limit', '100']]));
    eq(r.headers.Accept, 'application/json'); ok(!r.headers.Authorization, 'no Bearer on Basic');
    eq(J(r.basic), J(['svc_npu', CANARY_PW]), 'the alias credential is used');
    eq(r.body, null, 'no body on GET');
});
test('2.2 documented flag: undocumented tables and App Manager endpoints are marked', function() {
    var id = remoteFixture();
    eq(rcall(id, 'table.read', { args: { table: 'sys_app_version' } }).meta.documented, false);
    eq(rcall(id, 'stats.read', { args: { table: 'sys_batch_install_plan' } }).meta.documented, false);
    eq(rcall(id, 'stats.read', { args: { table: 'sys_padlock' } }).meta.documented, true);
    eq(rcall(id, 'appmanager.apps', { query: { tab_context: 'installed' } }).meta.documented, false);
    var e = rem().endpoints(), by = {};
    e.forEach(function(x) { by[x.key] = x; });
    eq(by['appmanager.apps'].documented, false); eq(by['cicd.batch_results'].documented, true);
    eq(by['cicd.batch_install'].write, true); eq(by['appmanager.sync_trigger'].write, true);
});
test('2.2 allow-list: unknown endpoint, table, parameter, value, fixed parameter, limit, id and writes are refused before any call', function() {
    var id = remoteFixture();
    [[ 'nope', {}, 'Unknown remote endpoint' ],
     [ 'table.read', { args: { table: 'sys_store_app' } }, 'not in the remote allow-list' ],
     [ 'table.read', { args: { table: 'sys_user' }, query: { sysparm_view: 'x' } }, 'not allowed' ],
     [ 'appmanager.apps', { query: { tab_context: 'available' } }, 'value available' ],
     [ 'appmanager.sync_status', { query: { request_type: 'trigger_apps_sync' } }, 'request_type is not allowed' ],
     [ 'table.read', { args: { table: 'sys_user' }, query: { sysparm_limit: 10001 } }, 'sysparm_limit' ],
     [ 'table.read', { args: { table: 'sys_user' }, query: { sysparm_limit: 'all' } }, 'sysparm_limit' ],
     [ 'cicd.batch_results', { args: { id: '../../now/table/sys_user' } }, 'must be a sys_id' ],
     [ 'cicd.batch_install', { body: {} }, 'writes on the target' ],
     [ 'appmanager.sync_trigger', {}, 'writes on the target' ]].forEach(function(c) {
        var o = rcall(id, c[0], c[1]);
        ok(!o.ok && o.code === 'bad_request' && o.error.indexOf(c[2]) >= 0, c[0] + ' -> ' + o.code + ' ' + o.error);
    });
    eq(REST.calls.length, 0, 'no HTTP call'); eq(CONN.reads, 0, 'the credential was never read');
});
test('2.2 target checks at every call: id, missing, inactive, host allow-list, alias, credential class', function() {
    var id = remoteFixture();
    eq(rcall('', 'table.read', { args: { table: 'sys_user' } }).code, 'bad_request');
    eq(rcall('ab000000000000000000000000000099', 'table.read', { args: { table: 'sys_user' } }).code, 'not_found');
    put('sys_properties', { name: 'npu.remote.allowed_hosts', value: '*.example.org' });
    var o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.code === 'refused' && o.error.indexOf('allow-list') >= 0, 'allow-list re-checked: ' + o.error);
    reset(); id = remoteFixture({ inactive: true });
    ok(rcall(id, 'table.read', { args: { table: 'sys_user' } }).error.indexOf('not active') >= 0);
    reset(); id = remoteFixture({ connUrl: 'https://other.service-now.com' });
    ok(rcall(id, 'table.read', { args: { table: 'sys_user' } }).error.indexOf('does not match') >= 0, 'alias URL');
    reset(); id = remoteFixture({ cls: 'ssh_credentials' });
    ok(rcall(id, 'table.read', { args: { table: 'sys_user' } }).error.indexOf('Basic Auth or an OAuth 2.0') >= 0, 'credential class');
    eq(REST.calls.length, 0); eq(CONN.reads, 0);
});
test('2.2 provider checks: no connection info = auth; info pointing elsewhere = refused; no user or password = auth', function() {
    var id = remoteFixture({ noInfo: true });
    var o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.code === 'auth' && o.error.indexOf('ConnectionInfoProvider') >= 0, o.error);
    reset(); id = remoteFixture({ infoUrl: 'https://evil.service-now.com' });
    eq(rcall(id, 'table.read', { args: { table: 'sys_user' } }).code, 'refused');
    reset(); id = remoteFixture({ pw: '' });
    o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.code === 'auth' && o.error.indexOf('no password') >= 0, o.error);
    eq(REST.calls.length, 0);
});
test('2.2 POST: JSON body and Content-Type; writes only with allowWrite; oversized body refused', function() {
    var id = remoteFixture({ script: [{ status: 200, body: '{"result":{"links":{"results":{"id":"x"}}}}' }] });
    var o = rcall(id, 'cicd.batch_install', { allowWrite: true, body: { name: 'NPU', packages: [{ id: 'a', type: 'application', requested_version: '1.0.0' }] } });
    ok(o.ok, o.error); eq(o.meta.write, true);
    var r = lastReq();
    eq(r.method, 'POST'); eq(r.endpoint, T_URL + '/api/sn_cicd/app/batch/install');
    eq(r.headers['Content-Type'], 'application/json'); eq(JSON.parse(r.body).packages[0].requested_version, '1.0.0');
    var big = []; for (var i = 0; i < 3000; i++) { big.push({ id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', type: 'application' }); }
    eq(rcall(id, 'cicd.batch_install', { allowWrite: true, body: { packages: big } }).code, 'bad_request');
    o = rcall(id, 'appmanager.apps', { query: { tab_context: 'updates', sysparm_limit: 2000 } });
    eq(lastReq().body, '{}', 'POST without body sends {}');
    eq(J(lastReq().query), J([['tab_context', 'updates'], ['sysparm_limit', '2000']]));
});
test('2.2 fixed parameters come first and cannot be changed (sync status / trigger)', function() {
    var id = remoteFixture();
    rcall(id, 'appmanager.sync_status', { query: { tracker_id: 'abc' } });
    eq(J(lastReq().query), J([['request_type', 'get_apps_sync_status'], ['tracker_id', 'abc']]));
    rcall(id, 'appmanager.sync_trigger', { allowWrite: true });
    eq(J(lastReq().query), J([['request_type', 'trigger_apps_sync']]));
    rcall(id, 'cicd.batch_results', { args: { id: 'ABCDEF0123456789abcdef0123456789' } });
    eq(lastReq().endpoint, T_URL + '/api/sn_cicd/app/batch/results/ABCDEF0123456789abcdef0123456789');
});
test('2.2 OAuth: Bearer token from the alias; on 401 the alias is read once more and the call retried once', function() {
    var id = remoteFixture({ oauth: true, tokens: [CANARY_TOK, CANARY_TOK2], script: [{ status: 401, body: '{"error":{"message":"User Not Authenticated"}}' }, { status: 200, body: '{"result":[]}' }] });
    var o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.ok, o.error); eq(o.meta.attempts, 2); eq(REST.calls.length, 2); eq(CONN.reads, 2);
    eq(REST.calls[0].headers.Authorization, 'Bearer ' + CANARY_TOK); eq(REST.calls[1].headers.Authorization, 'Bearer ' + CANARY_TOK2);
    eq(REST.calls[0].basic, null, 'no Basic on OAuth');
    reset(); id = remoteFixture({ oauth: true, script: [{ status: 401, body: '' }, { status: 401, body: '' }, { status: 200, body: '{}' }] });
    o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    eq(o.code, 'auth'); eq(REST.calls.length, 2, 'only one retry');
});
test('2.2 OAuth: an empty token is re-read once; still empty = auth without any call', function() {
    var id = remoteFixture({ oauth: true, tokens: ['', CANARY_TOK] });
    var o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.ok, o.error); eq(REST.calls.length, 1); eq(CONN.reads, 2);
    reset(); id = remoteFixture({ oauth: true, tokens: [''] });
    o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.code === 'auth' && o.error.indexOf('no access token') >= 0, o.error); eq(REST.calls.length, 0);
});
test('2.2 Basic 401 is not retried (every retry raises failed_attempts on the target)', function() {
    var id = remoteFixture({ script: [{ status: 401, body: '{"error":{"message":"User Not Authenticated","detail":"Required to provide Auth information"}}' }] });
    var o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    eq(o.code, 'auth'); eq(o.status, 401); eq(REST.calls.length, 1);
    ok(o.error.indexOf('User Not Authenticated - Required to provide Auth information') >= 0, o.error);
});
test('2.2 outcome classes: 403, 500, timeout, network, not JSON, too large, empty 2xx, HTML error page', function() {
    var id = remoteFixture({ script: [
        { status: 403, body: '{"error":{"message":"Access to unscoped api is not allowed"}}' },
        { status: 500, body: '{"error":"boom"}' },
        { status: 0, err: 'Request timed out' },
        { status: 0, err: 'Connection refused' },
        { status: 200, body: '<html>login</html>' },
        { status: 200, body: '{"result":"' + new Array(200).join('x') + '"}' },
        { status: 204, body: '' },
        { status: 502, body: '<html><body><h1>Bad Gateway</h1></body></html>' }] });
    var q = { args: { table: 'sys_user' } };
    var o = rcall(id, 'table.read', q); ok(o.code === 'forbidden' && o.error.indexOf('unscoped api') >= 0, o.error);
    o = rcall(id, 'table.read', q); ok(o.code === 'http' && o.status === 500 && o.error.indexOf('boom') >= 0, o.error);
    o = rcall(id, 'table.read', q); ok(o.code === 'timeout' && o.error.indexOf('did not answer in time') >= 0, o.error);
    o = rcall(id, 'table.read', q); ok(o.code === 'network' && o.error.indexOf('Connection refused') >= 0, o.error);
    eq(rcall(id, 'table.read', q).code, 'bad_response');
    eq(rcall(id, 'table.read', { args: { table: 'sys_user' }, maxChars: 100 }).code, 'too_large');
    o = rcall(id, 'table.read', q); ok(o.ok && o.data === null && o.status === 204, 'empty 2xx');
    o = rcall(id, 'table.read', q); ok(o.code === 'http' && o.error.indexOf('Bad Gateway') >= 0 && o.error.indexOf('<') < 0, o.error);
    ok(logLines.filter(function(l) { return l.indexOf('W [PluginUpdater] remote table.read on Target: ') === 0; }).length >= 6, 'warnings logged');
});
test('2.2 timeout is clamped to 1-120 s', function() {
    var id = remoteFixture();
    rcall(id, 'table.read', { args: { table: 'sys_user' }, timeoutMs: 50 }); eq(lastReq().timeout, 1000);
    rcall(id, 'table.read', { args: { table: 'sys_user' }, timeoutMs: 999999 }); eq(lastReq().timeout, 120000);
    rcall(id, 'table.read', { args: { table: 'sys_user' }, timeoutMs: 'x' }); eq(lastReq().timeout, 30000);
});
test('2.2 R3 canary: a target that echoes the secret, and an exception that carries it, are scrubbed', function() {
    var id = remoteFixture({ script: [{ status: 400, body: '{"error":{"message":"bad password ' + CANARY_PW + '"}}' }, { thrown: 'socket closed for ' + CANARY_PW }] });
    var o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.error.indexOf('***') >= 0 && o.error.indexOf(CANARY_PW) < 0, o.error);
    o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.code === 'error' && o.error.indexOf('***') >= 0 && o.error.indexOf(CANARY_PW) < 0, o.error);
    reset(); id = remoteFixture({ oauth: true, script: [{ status: 400, body: '{"error":{"message":"token ' + CANARY_TOK + '"}}' }] });
    o = rcall(id, 'table.read', { args: { table: 'sys_user' } });
    ok(o.error.indexOf(CANARY_TOK) < 0, o.error);
});
// Ultimo test della sezione: ripercorre gli esiti e i log di tutti i test 2.2.
test('2.2 R3 canary: no password or token in any outcome or log line of this section, and only gs.warn in the module', function() {
    var dump = JSON.stringify(ALL_OUT) + '\n' + ALL_LOGS.join('\n') + '\n' + logLines.join('\n');
    ok(ALL_OUT.length >= 40, 'outcomes collected: ' + ALL_OUT.length);
    ok(ALL_LOGS.length >= 10, 'log lines collected: ' + ALL_LOGS.length);
    [CANARY_PW, CANARY_TOK, CANARY_TOK2].forEach(function(s) { ok(dump.indexOf(s) < 0, 'secret leaked: ' + s.substring(0, 10)); });
    var src = siSource('NPURemote');
    eq((src.match(/\bgs\.[a-zA-Z]+\(/g) || []).join(','), 'gs.warn(', 'gs calls in NPURemote');
    ok(src.indexOf('getDecryptedValue') < 0 && src.indexOf('user_password') < 0, 'no direct secret read');
});

console.log('\n2.4 — connection test, instance list, service-user check script (R4)');
var WAR = 'glide-brazil-08-25-2026__patch3w51-12-11-2026_12-16-2026_1307.zip';
var SVC_SYS = 'dddd0000000000000000000000000001';
// Target finto: risponde secondo il path e la query; o = eccezioni per singolo passo.
function targetRoute(o) {
    o = o || {};
    return function(req) {
        var q = {}; req.query.forEach(function(p) { q[p[0]] = p[1]; });
        var path = req.endpoint.replace(T_URL, '');
        function ans(key, dflt) { return o[key] ? (typeof o[key] === 'function' ? o[key](req) : o[key]) : dflt; }
        if (path === '/api/now/table/sys_properties') { return ans('war', { status: 200, body: J({ result: [{ value: WAR }] }) }); }
        if (path === '/api/now/table/sys_user') {
            return ans('user', { status: 200, body: J({ result: [{ sys_id: SVC_SYS, user_name: 'svc_npu', active: 'true', web_service_access_only: 'true', failed_attempts: '0' }] }) });
        }
        if (path === '/api/now/table/sys_user_has_role') {
            var roles = o.roles || ['admin', 'sn_cicd.sys_ci_automation', 'snc_basic_auth_api_access', 'snc_internal'];
            return { status: 200, body: J({ result: roles.map(function(r) { return { 'role.name': r }; }) }) };
        }
        if (path === '/api/now/table/sys_scope') { return ans('scope', { status: 200, body: J({ result: [{ scope: 'sn_x', version: '1.0.0' }] }), headers: { 'x-total-count': '1108' } }); }
        if (path === '/api/sn_appclient/v1/appmanager/apps') {
            return ans('apps', { status: 200, body: J({ result: { apps: [{ sys_id: 'a', scope: 'sn_x', version: '1.0.0', latest_version: '1.1.0' }] } }), headers: { 'x-total-count': '239' } });
        }
        if (path.indexOf('/api/now/stats/') === 0) { return ans('stats_' + path.substring(15), { status: 200, body: J({ result: { stats: { count: '5' } } }) }); }
        return { status: 404, body: J({ error: { message: 'no route ' + path } }) };
    };
}
function instRec(id) { return table(INST).filter(function(x) { return x.sys_id === id; })[0]; }
function checkOf(res, key) { return res.checks.filter(function(c) { return c.key === key; })[0]; }
function runTest(id) { var r = inst().testInstance(id); ALL_OUT.push(r); return r; }

test('2.4 parseBuild: family and patch from glide.war', function() {
    eq(J(inst().parseBuild(WAR)), J({ family: 'Brazil', patch: '3w51' }));
    eq(J(inst().parseBuild('glide-australia-02-11-2026__patch9w51-12-11-2026_12-16-2026_1336.zip')), J({ family: 'Australia', patch: '9w51' }));
    eq(J(inst().parseBuild('glide-zurich-07-01-2025__patch0-hotfix1-x.zip')), J({ family: 'Zurich', patch: '0' }));
    eq(J(inst().parseBuild('')), J({ family: '', patch: '' }));
});
test('2.4 testInstance, Basic, healthy target: ok, every check ok, record updated, read-only calls', function() {
    var id = remoteFixture({ route: targetRoute() });
    var r = runTest(id);
    ok(r.ok, r.error); var d = r.data;
    eq(d.status, 'ok'); eq(d.family, 'Brazil'); eq(d.patch, '3w51'); eq(d.build, WAR); eq(d.kind, 'basic'); eq(d.user, 'svc_npu');
    eq(d.message, 'All checks passed (Brazil Patch 3w51).');
    eq(d.checks.map(function(c) { return c.key + ':' + c.level; }).join(','),
       'connection:ok,build:ok,identity:ok,roles:ok,app_index:ok,app_manager:ok,probe_sys_app_version:ok,probe_sys_suite_config:ok,probe_sys_batch_install_plan:ok');
    ok(checkOf(d, 'app_index').message.indexOf('1108') >= 0 && checkOf(d, 'app_manager').message.indexOf('239') >= 0, 'totals shown');
    var rec = instRec(id);
    eq(rec.u_last_test_status, 'ok'); eq(rec.u_family, 'Brazil'); eq(rec.u_build, WAR); eq(rec.u_last_tested_on, NOW);
    eq(REST.calls.length, 8, 'calls: build, user, roles, index, App Manager, 3 probes'); ok(REST.calls.every(function(c) { return c.method === 'GET' || c.endpoint.indexOf('/appmanager/apps') > 0; }), 'only reads');
    ok(REST.calls.every(function(c) { return c.timeout === 20000; }), 'timeout 20 s');
    eq(J(REST.calls[1].query[0]), J(['sysparm_query', 'user_name=svc_npu']));
    eq(J(REST.calls[2].query[0]), J(['sysparm_query', 'user=' + SVC_SYS]));
});
test('2.4 testInstance: Basic 401 stops at the first call with the prescriptive message', function() {
    var id = remoteFixture({ route: targetRoute({ war: { status: 401, body: J({ error: { message: 'User Not Authenticated' } }) } }) });
    var d = runTest(id).data;
    eq(d.status, 'failed'); eq(REST.calls.length, 1);
    ['saved EMPTY', 'service-user check script', 'snc_basic_auth_api_access', 'failed login count'].forEach(function(w) { ok(d.message.indexOf(w) >= 0, 'mentions ' + w); });
    eq(instRec(id).u_last_test_status, 'failed'); ok(!instRec(id).u_family, 'family not written on failure');
});
test('2.4 testInstance: 403 unscoped api names the auth scope; other 403 names admin', function() {
    var id = remoteFixture({ oauth: true, route: targetRoute({ war: { status: 403, body: J({ error: { message: 'Access to unscoped api is not allowed' } }) } }) });
    ok(runTest(id).data.message.indexOf('auth scope useraccount') >= 0);
    reset(); id = remoteFixture({ route: targetRoute({ war: { status: 403, body: J({ error: { message: 'ACL' } }) } }) });
    ok(runTest(id).data.message.indexOf('role admin') >= 0);
});
test('2.4 testInstance: timeout, unreachable and non-JSON answers have their own advice', function() {
    var id = remoteFixture({ route: targetRoute({ war: { status: 0, err: 'Request timed out' } }) });
    ok(runTest(id).data.message.indexOf('within 20 seconds') >= 0);
    reset(); id = remoteFixture({ route: targetRoute({ war: { status: 0, err: 'UnknownHost' } }) });
    ok(runTest(id).data.message.indexOf('could not reach') >= 0);
    reset(); id = remoteFixture({ route: targetRoute({ war: { status: 200, body: '<html>Instance hibernating</html>' } }) });
    ok(runTest(id).data.message.indexOf('hibernating') >= 0);
});
test('2.4 testInstance: missing required role = failed; missing Basic role, no WSAO, failed attempts = warnings', function() {
    var id = remoteFixture({ route: targetRoute({ roles: ['admin'] }) });
    var d = runTest(id).data;
    eq(d.status, 'failed'); ok(checkOf(d, 'roles').message.indexOf('sn_cicd.sys_ci_automation') >= 0);
    eq(checkOf(d, 'basic_auth_role').level, 'warning');
    reset(); id = remoteFixture({ route: targetRoute({ user: { status: 200, body: J({ result: [{ sys_id: SVC_SYS, user_name: 'svc_npu', active: 'true', web_service_access_only: 'false', failed_attempts: '2' }] }) } }) });
    d = runTest(id).data;
    eq(d.status, 'warning'); eq(checkOf(d, 'web_service_access_only').level, 'warning'); eq(checkOf(d, 'failed_attempts').level, 'warning');
    ok(d.message.indexOf('2 failed login attempts') >= 0, d.message);
    eq(instRec(id).u_last_test_status, 'warning'); eq(instRec(id).u_family, 'Brazil');
});
test('2.4 testInstance: service user not found = failed', function() {
    var id = remoteFixture({ route: targetRoute({ user: { status: 200, body: J({ result: [] }) } }) });
    var d = runTest(id).data;
    eq(d.status, 'failed'); ok(checkOf(d, 'identity').message.indexOf('was not found') >= 0);
});
test('2.4 testInstance: App Manager or the index changed = failed with the family; an undocumented table = warning', function() {
    var id = remoteFixture({ route: targetRoute({ apps: { status: 200, body: J({ result: { list: [] } }) } }) });
    var d = runTest(id).data;
    eq(d.status, 'failed'); ok(checkOf(d, 'app_manager').message.indexOf('may differ in Brazil Patch 3w51') >= 0, checkOf(d, 'app_manager').message);
    reset(); id = remoteFixture({ route: targetRoute({ scope: { status: 403, body: J({ error: { message: 'denied' } }) } }) });
    eq(checkOf(runTest(id).data, 'app_index').level, 'error');
    reset(); id = remoteFixture({ route: targetRoute({ stats_sys_suite_config: { status: 403, body: J({ error: { message: 'denied' } }) } }) });
    d = runTest(id).data;
    eq(d.status, 'warning'); ok(checkOf(d, 'probe_sys_suite_config').message.indexOf('HTTP 403') >= 0, checkOf(d, 'probe_sys_suite_config').message);
});
test('2.4 testInstance: a target with 0 updates is healthy (Brazil, 2026-12-30) and no array is used as a condition', function() {
    var id = remoteFixture({ route: targetRoute({ apps: { status: 200, body: J({ result: { apps: [] } }), headers: { 'x-total-count': '0' } } }) });
    var d = runTest(id).data;
    eq(d.status, 'ok'); ok(checkOf(d, 'app_manager').message.indexOf('(0 updates available)') >= 0, checkOf(d, 'app_manager').message);
    // In Rhino un array vuoto vale false (v1 §15.17): il test di forma passa da _obj, non da "&& result.apps".
    var src = siSource('NPUInstances');
    ok(!/&&\s*o\.data\.result\.(apps|stats)\s*\)/.test(src) && src.indexOf('_obj: function') >= 0, 'array truthiness in the shape check');
});
test('2.4 testInstance: OAuth skips identity and roles with a note, status stays ok', function() {
    var id = remoteFixture({ oauth: true, route: targetRoute() });
    var d = runTest(id).data;
    eq(d.status, 'ok'); eq(d.kind, 'oauth'); eq(d.user, ''); eq(checkOf(d, 'identity').level, 'info');
    ok(!checkOf(d, 'roles'), 'no roles check'); eq(REST.calls.length, 6);
    ok(REST.calls.every(function(c) { return c.headers.Authorization === 'Bearer ' + CANARY_TOK; }), 'Bearer');
});
test('2.4 testInstance: refused target is saved as failed; bad or unknown id is not saved', function() {
    var id = remoteFixture({ inactive: true, route: targetRoute() });
    var d = runTest(id).data;
    eq(d.status, 'failed'); ok(d.message.indexOf('not active') >= 0); eq(REST.calls.length, 0); eq(instRec(id).u_last_test_status, 'failed');
    eq(runTest('x').code, 'bad_request'); eq(runTest('ab000000000000000000000000000099').code, 'not_found');
});
test('2.4 listInstances: rows for the UI, alias by name only, no secret', function() {
    var id = remoteFixture({ route: targetRoute() });
    runTest(id);
    var l = inst().listInstances(); ALL_OUT.push(l);
    ok(l.ok); eq(l.data.instances.length, 1);
    var x = l.data.instances[0];
    eq(J(Object.keys(x)), J(['id', 'name', 'url', 'active', 'alias', 'family', 'patch', 'build', 'lastTest']));
    eq(x.name, 'Target'); eq(x.active, true); eq(x.patch, '3w51'); eq(x.lastTest.status, 'ok'); eq(x.lastTest.on, NOW);
});
test('2.4 façade: listInstances and testInstance exist, need admin, pass the instance parameter', function() {
    var proto = Facade.prototype;
    eq(typeof proto.listInstances, 'function'); eq(typeof proto.testInstance, 'function');
    var f = Object.create(proto); var seen = null;
    f.getParameter = function(n) { return n === 'sysparm_instance' ? 'ab000000000000000000000000000001' : null; };
    f._instances = function() { return { testInstance: function(id) { seen = id; return { ok: true, code: 'ok', data: { status: 'ok' } }; } }; };
    eq(JSON.parse(f.testInstance()).data.status, 'ok'); eq(seen, 'ab000000000000000000000000000001');
    HAS_ROLE = [];
    try { eq(JSON.parse(f.listInstances()).code, 'forbidden'); } finally { HAS_ROLE = ['admin']; }
});
test('2.4 R3 canary: no password or token in any test result, list or log of this section', function() {
    var dump = JSON.stringify(ALL_OUT) + '\n' + logLines.join('\n') + '\n' + ALL_LOGS.join('\n');
    [CANARY_PW, CANARY_TOK, CANARY_TOK2].forEach(function(s) { ok(dump.indexOf(s) < 0, 'secret leaked: ' + s.substring(0, 10)); });
    var src = siSource('NPUInstances');
    ["'password'", 'getCredentialAttribute', 'getDecryptedValue', 'ConnectionInfoProvider', 'user_password'].forEach(function(w) { ok(src.indexOf(w) < 0, 'NPUInstances mentions ' + w); });
});
function runCheckScript(user, extra) {
    var lines = [];
    var g2 = Object.create(gs); g2.info = function(m) { lines.push(m); logLines.push('I ' + m); };
    var src = fs.readFileSync(path.join(ROOT, 'src', 'fix_scripts', 'check_service_user.js'), 'utf8');
    vm.runInNewContext(src, { GlideRecord: GlideRecord, GlideAggregate: GlideAggregate, gs: g2, parseInt: parseInt, JSON: JSON });
    return lines.join('\n');
}
function svcUser(o) {
    return put('sys_user', Object.assign({ user_name: 'svc_npu_console', active: 'true', locked_out: 'false', failed_attempts: '0',
        user_password: 'HASH-CANARY-$s$xyz', web_service_access_only: 'true' }, o || {}));
}
test('2.4 check script: healthy Basic service user = OK, never prints the stored hash', function() {
    var u = svcUser();
    ['admin', 'sn_cicd.sys_ci_automation', 'snc_basic_auth_api_access'].forEach(function(r) { put('sys_user_has_role', { user: u.sys_id, role: r }); });
    put('sys_properties', { name: 'glide.authenticate.basic_auth.restriction.enforce', value: 'true' });
    put('sys_properties', { name: 'glide.authenticate.basic_auth.allowed_roles', value: 'snc_basic_auth_api_access' });
    var out = runCheckScript();
    ok(out.indexOf('RESULT OK') >= 0, out); ok(out.indexOf('a password is stored') >= 0);
    ok(out.indexOf('HASH-CANARY') < 0, 'hash printed');
});
test('2.4 check script: empty password, missing role, restricted Basic without the role = problems', function() {
    var u = svcUser({ user_password: '', web_service_access_only: 'false', failed_attempts: '3' });
    put('sys_user_has_role', { user: u.sys_id, role: 'admin' });
    put('sys_properties', { name: 'glide.authenticate.basic_auth.restriction.enforce', value: 'true' });
    put('sys_properties', { name: 'glide.authenticate.basic_auth.allowed_roles', value: 'snc_basic_auth_api_access' });
    var out = runCheckScript();
    ['NO password is stored', 'Missing role sn_cicd.sys_ci_automation', 'every Basic call answers 401', 'RESULT 3 problem(s), 2 note(s)'].forEach(function(w) { ok(out.indexOf(w) >= 0, 'missing: ' + w + '\n' + out); });
});
test('2.4 check script: OAuth client without auth scope link or with the grant disabled = problems; unknown user = problem', function() {
    var u = svcUser();
    ['admin', 'sn_cicd.sys_ci_automation', 'snc_basic_auth_api_access'].forEach(function(r) { put('sys_user_has_role', { user: u.sys_id, role: r }); });
    put('oauth_entity', { name: 'NPU console', user: u.sys_id, active: 'true' });
    var out = runCheckScript();
    ok(out.indexOf('has no auth scope link') >= 0 && out.indexOf('grant_type.enabled is not true') >= 0, out);
    reset(); out = runCheckScript();
    ok(out.indexOf('No user svc_npu_console') >= 0 && out.indexOf('RESULT 1 problem(s)') >= 0, out);
});

console.log('\n2.5 — the data port: modules reach platform tables only through the adapter');
var NPULocalAdapter = ctx.NPULocalAdapter;
var CONSOLE_TABLES = { u_plugin_updater_install_log: 1, u_plugin_updater_batch: 1, u_plugin_updater_state: 1, u_plugin_updater_audit: 1, u_plugin_updater_instance: 1, u_plugin_updater_fleet_snapshot: 1 };
// Adapter finto: inoltra al locale tenendo traccia di "sono dentro la porta". Fuori dalla porta,
// ogni GlideRecord/GlideAggregate/allegato su una tabella non dell'app e' una violazione.
function guarded(fn) {
    var depth = 0, bad = [], used = {};
    var real = new NPULocalAdapter(), fake = { kind: 'local', instanceId: '' };
    Object.keys(NPULocalAdapter.prototype).forEach(function(k) {
        if (typeof NPULocalAdapter.prototype[k] !== 'function' || k === 'initialize') { return; }
        fake[k] = function() {
            used[k] = true; depth++;
            try {
                var out = real[k].apply(real, arguments);
                if (out && typeof out.fail === 'function') { var f = out.fail; out.fail = function() { depth++; try { return f.apply(out, arguments); } finally { depth--; } }; }
                if (out && typeof out.remove === 'function') { var r = out.remove; out.remove = function() { depth++; try { return r.apply(out, arguments); } finally { depth--; } }; }
                return out;
            } finally { depth--; }
        };
    });
    var saved = { gr: ctx.GlideRecord, ga: ctx.GlideAggregate, att: ctx.GlideSysAttachment, prop: gs.getProperty };
    ctx.GlideRecord = function(n) { if (!depth && !CONSOLE_TABLES[n]) { bad.push(n); } return new saved.gr(n); };
    ctx.GlideAggregate = function(n) { if (!depth && !CONSOLE_TABLES[n]) { bad.push(n); } return new saved.ga(n); };
    ctx.GlideSysAttachment = function() { if (!depth) { bad.push('GlideSysAttachment'); } return new saved.att(); };
    gs.getProperty = function(n, d) { if (!depth && n.indexOf('glide.') === 0) { bad.push('property ' + n); } return saved.prop(n, d); };
    try { fn(fake); }
    finally { ctx.GlideRecord = saved.gr; ctx.GlideAggregate = saved.ga; ctx.GlideSysAttachment = saved.att; gs.getProperty = saved.prop; }
    eq(bad.join(','), '', 'platform access outside the port');
    return used;
}
function usedAll(used, names) { names.forEach(function(n) { ok(used[n], 'port method not used: ' + n); }); }

test('2.5 control: the guard does catch a platform read outside the port', function() {
    var caught = '';
    try { guarded(function() { ctx.GlideRecord('sys_store_app'); }); } catch (e) { caught = e.message; }
    ok(caught.indexOf('sys_store_app') >= 0, 'guard silent: ' + caught);
});
test('2.5 catalog through the port', function() {
    catalogFixture();
    var used = guarded(function(a) {
        var c = new NPUCatalog(a);
        c.instanceInfo(); ok(c.updatableApps().apps.length > 0); c.updateImpact('x_a');
    });
    usedAll(used, ['identity', 'clusterNode', 'lastPlatformUpgrade', 'property', 'storeApps', 'appVersions', 'suiteConfigs', 'suiteMembers', 'installWorkers', 'inFlightTrackers', 'trackerStateChoices']);
});
test('2.5 install log and reconciler through the port', function() {
    app('2.0.0');
    put('sys_store_app', { sys_id: 'aaaa0000000000000000000000000009', name: 'Nine', scope: 'x_nine', version: '1.0.0', latest_version: '2.0.0', active: 'true' });
    row({ batch: 'b_port', status: 'queued', pid: OP, started: '2026-12-21 09:00:00' });
    var claimed = row({ batch: 'b_port2', status: 'queued', msg: CLAIM, started: '2026-12-21 09:00:00' });
    put('sys_progress_worker', { sys_id: OP, name: 'CICDAppRepoService$CICDInstallWorker', state: 'running', sys_updated_on: NOW });
    put('sys_execution_tracker', { sys_id: OP, state: '1', sys_updated_on: NOW, parent: '' });
    put('sys_execution_tracker', { parent: OP, state: '1', name: 'Installing application x_dep:1.0', sys_updated_on: NOW });
    var used = guarded(function(a) {
        var l = new NPUInstallLog(a);
        eq(l.batchStatus('b_port', true, false, {}).ok, true);
        l.activeBatch(); l.findLaunch(claimed.sys_id);
        l.createBatch([{ sysId: 'aaaa0000000000000000000000000009' }]);
        var r = new NPUReconciler(a);
        r.run(''); r.cancelRemaining('b_port'); r.verify(APP, '2.0.0');
    });
    usedAll(used, ['storeAppsById', 'storeApp', 'installedVersions', 'workerStatus', 'trackerStatus', 'trackerChildren', 'closedTrackers', 'rootOperation']);
});
test('2.5 queue health and release through the port', function() {
    releaseFixture();
    var used = guarded(function(a) {
        var q = new NPUQueueHealth(a);
        eq(q.health(true).status, 'blocked'); q.health(false); q.treesLastUpdated([TRK]);
        eq(q.release(TRK).released, true);
    });
    usedAll(used, ['schemaMissing', 'queueMessages', 'padlocks', 'padlockStats', 'countPadlocks', 'padlockCopies', 'tracker', 'trackerCopy', 'trackerForUpdate', 'padlockForDelete', 'saveBackup', 'storeApp']);
});
test('2.5 store sync through the port', function() {
    sqProps();
    var used = guarded(function(a) {
        var s = new NPUStoreSync(a);
        eq(s.start().ok, true); s.progress();
    });
    usedAll(used, ['property', 'properties', 'propertyRecord', 'insertSyncJob', 'syncJobScope', 'cleanupSyncJobs']);
});
test('2.5 a non-local adapter cannot release, and writes nothing', function() {
    releaseFixture();
    var remote = { kind: 'remote', instanceId: 'x' }, msgs = [];
    [function() { new NPUQueueHealth(remote).release(TRK); }].forEach(function(fn) {
        try { fn(); } catch (e) { msgs.push(e.message); }
    });
    eq(msgs.length, 1); msgs.forEach(function(m) { ok(m.indexOf('only available on the local instance') > 0, m); });
    eq(auditRows().length, 0); eq(table('sys_padlock').length, 3);
});
test('2.5 façade: a non-empty instance is refused, after the admin guard; the registry and remote read methods take it', function() {
    var f = Object.create(Facade.prototype), ran = [];
    f.getParameter = function(n) { return n === 'sysparm_instance' ? 'ab000000000000000000000000000001' : null; };
    ['_catalog', '_storeSync', '_log', '_reconciler', '_queueHealth', '_m'].forEach(function(k) { f[k] = function() { ran.push(k); return {}; }; });
    Object.keys(Facade.prototype).filter(function(k) {
        return typeof Facade.prototype[k] === 'function' && k.charAt(0) !== '_' && !Facade.prototype.REGISTRY_METHODS[k] && !Facade.prototype.REMOTE_METHODS[k] && String(Facade.prototype[k]).indexOf('this._run(') >= 0;
    }).forEach(function(k) {
        var r = JSON.parse(f[k]());
        eq(r.code, 'bad_request', k); eq(r.error, 'Remote instances are not supported yet for this operation.', k);
    });
    eq(ran.join(','), '', 'no module reached');
    f._instances = function() { return { listInstances: function() { return { ok: true, code: 'ok', data: { instances: [] } }; } }; };
    eq(JSON.parse(f.listInstances()).code, 'ok');
    HAS_ROLE = [];
    try { eq(JSON.parse(f.getHomeData()).code, 'forbidden'); } finally { HAS_ROLE = ['admin']; }
});

console.log('\n2.6 — remote reads: discovery, impact and instance info through NPURemoteAdapter');
var NPURemoteAdapter = ctx.NPURemoteAdapter;
ctx.AbstractAjaxProcessor = function() {};
vm.runInContext(fs.readFileSync(path.join(SI, 'PluginUpdaterAjax.js'), 'utf8') + '\nthis.PluginUpdaterAjax = PluginUpdaterAjax;', ctx);

// Target finto: risponde alle REST leggendo le tabelle in memoria (le stesse della console,
// cosi' remoto e locale si possono confrontare).
function fakeMatch(r, query) {
    return query.split('^NQ').some(function(group) {
        return group.split('^').every(function(c) {
            if (!c || c.indexOf('ORDERBY') === 0) { return true; }
            var m;
            if ((m = c.match(/^([a-z_0-9.]+)ISEMPTY$/))) { return val(r[m[1]]) === ''; }
            if ((m = c.match(/^([a-z_0-9.]+)LIKE(.*)$/))) { return val(r[m[1]]).indexOf(m[2]) >= 0; }
            if ((m = c.match(/^([a-z_0-9.]+)STARTSWITH(.*)$/))) { return val(r[m[1]]).indexOf(m[2]) === 0; }
            if ((m = c.match(/^([a-z_0-9.]+)IN(.*)$/))) { return m[2].split(',').indexOf(val(r[m[1]])) >= 0; }
            if ((m = c.match(/^([a-z_0-9.]+)>=javascript:gs\.daysAgoStart\((\d+)\)$/))) { return val(r[m[1]]) >= gs.daysAgoStart(+m[2]); }
            if ((m = c.match(/^([a-z_0-9.]+)=(.*)$/))) { return val(r[m[1]]) === m[2]; }
            throw new Error('fake target: unsupported condition ' + c);
        });
    });
}
function fakeQuery(req) { var q = {}; req.query.forEach(function(p) { q[p[0]] = p[1]; }); return q; }
function appsOf(tab) {
    return table('sys_store_app').filter(function(a) {
        return a.active === 'true' && (tab === 'installed' || (a.update_available === 'true' && a.hide_on_ui === 'false'));
    }).map(function(a) { return { sys_id: a.sys_id, name: a.name || '', scope: a.scope || '', version: a.version, latest_version: a.latest_version }; });
}
function fakeTarget(req) {
    var q = fakeQuery(req), p = req.endpoint.replace(T_URL, '');
    if (p === '/api/sn_appclient/v1/appmanager/apps') {
        var all = appsOf(q.tab_context);
        return { status: 200, headers: { 'x-total-count': '' + all.length },
                 body: JSON.stringify({ result: { apps: all.slice(0, +q.sysparm_limit) } }) };
    }
    var name = p.replace('/api/now/table/', '');
    var rows = name === 'sys_scope'
        ? table('sys_store_app').filter(function(a) { return a.active === 'true'; }).map(function(a) {
              return { sys_id: a.sys_id, name: a.name || '', scope: a.scope || '', version: a.version, active: a.active, sys_class_name: 'sys_store_app' }; })
        : table(name);
    var found = rows.filter(function(r) { return fakeMatch(r, q.sysparm_query || ''); });
    var by = (q.sysparm_query || '').match(/ORDERBY(DESC)?([a-z_0-9]+)/);
    if (by) { found = found.slice().sort(function(a, b) { var x = val(a[by[2]]), y = val(b[by[2]]); return x === y ? 0 : (x > y ? 1 : -1) * (by[1] ? -1 : 1); }); }
    var off = +(q.sysparm_offset || 0);
    var out = found.slice(off, off + +q.sysparm_limit).map(function(r) {
        var o = {};
        q.sysparm_fields.split(',').forEach(function(f) { o[f] = val(r[f]); });
        return o;
    });
    return { status: 200, headers: { 'x-total-count': '' + found.length }, body: JSON.stringify({ result: out }) };
}
function remoteTarget(route) { var id = remoteFixture({ route: route || fakeTarget }); return id; }
function noHidden(o) { return JSON.stringify(o, function(k, v) { return k === 'hidden' ? undefined : v; }); }
function ajax(method, params) {
    var f = Object.create(ctx.PluginUpdaterAjax.prototype);
    f.getParameter = function(n) { var k = n.replace('sysparm_', ''); return params.hasOwnProperty(k) ? params[k] : null; };
    return JSON.parse(f[method]());
}
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }

test('2.6 the remote adapter gives the same updatable apps and impact as the local one (hidden unknown)', function() {
    catalogFixture();
    var local = new NPUCatalog().updatableApps();
    var a = new NPURemoteAdapter(remoteTarget());
    var remote = new NPUCatalog(a).updatableApps();
    ok(local.apps.length > 0, 'fixture without apps');
    var sorted = function(l) { return JSON.stringify(l.slice().sort(function(x, y) { return x.sysId > y.sysId ? 1 : -1; })); };
    eq(sorted(remote.apps), sorted(local.apps), 'apps');
    eq(noHidden(remote.impact), noHidden(local.impact), 'impact');
    eq(remote.appsUpToDate, null, 'no up-to-date KPI from remote');
    eq(remote.appsInstalled, appsOf('installed').length, 'installed count');
    ok(!('appsInstalled' in local), 'local answer unchanged');
});
test('2.6 one selection: remote impact equals local', function() {
    catalogFixture();
    var l = new NPUCatalog().updateImpact('x_a,x_b');
    var r = new NPUCatalog(new NPURemoteAdapter(remoteTarget())).updateImpact('x_a,x_b');
    ok(l.dependencies || l.suite, 'fixture without impact'); eq(noHidden(r), noHidden(l));
});
test('2.6 installs running on the target; log rows of the console and of the target do not mix', function() {
    app('2.0.0');
    var id = remoteTarget();
    put('sys_progress_worker', { sys_id: OP, name: 'CICDAppRepoService$CICDInstallWorker', state: 'running' });
    put('sys_execution_tracker', { sys_id: OP, state: '1', parent: '', type: 'sys.applifecycle.operation',
        detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0' });
    var mine = row({ batch: 'b_local', status: 'installing', started: NOW }); mine.u_store_app_id = 'aaaa00000000000000000000000000a1';
    var theirs = row({ batch: 'b_rem', status: 'queued', started: NOW }); theirs.u_store_app_id = 'aaaa00000000000000000000000000b2';
    theirs.u_target_instance = id;
    var other = row({ batch: 'b_oth', status: 'queued', started: NOW }); other.u_store_app_id = 'aaaa00000000000000000000000000c3';
    other.u_target_instance = 'ab000000000000000000000000000099';
    var remote = new NPUCatalog(new NPURemoteAdapter(id)).inFlightApps().map(function(x) { return x.appId + ':' + x.source; });
    eq(remote.join(','), 'aaaa00000000000000000000000000b2:log,' + APP + ':platform', 'remote view');
    var local = new NPUCatalog().inFlightApps().map(function(x) { return x.appId + ':' + x.source; });
    eq(local.join(','), 'aaaa00000000000000000000000000a1:log,' + APP + ':platform', 'local view');
});
test('3.10 batch install workers count as running installs, not as apps in flight', function() {
    var id = remoteTarget();
    put('sys_progress_worker', { sys_id: OP, name: 'CICDBatchInstallService$CICDBatchInstallWorker', state: 'running' });
    var remote = new NPUCatalog(new NPURemoteAdapter(id));
    eq(remote.instanceInfo().installsRunning, 1, 'target');
    eq(new NPUCatalog().instanceInfo().installsRunning, 1, 'local');
    eq(remote.inFlightApps().length, 0);
    var a = new NPUInstallLog().activeBatch().data; eq(a.batch, ''); eq(a.external, true);
});
test('2.6 instance info: build tag from glide.war, no database, values of the target', function() {
    var id = remoteTarget();
    put('sys_properties', { name: 'glide.war', value: 'glide-brazil-08-25-2026__patch3w51-12-11-2026_12-16-2026_1307.zip' });
    put('sys_properties', { name: 'instance_name', value: 'target01' });
    put('sys_properties', { name: 'sn_appclient.apps_last_sync_time', value: '2026-12-20 08:00:00' });
    put('sys_cluster_state', { system_id: 'app1.ams101.service-now.com:target01' });
    put('sys_upgrade_history', { to_version: 'glide-brazil-x', upgrade_finished: '2026-12-01 10:00:00' });
    put('sys_upgrade_history', { to_version: 'x_some_app', sys_created_on: '2027-01-01 00:00:00' });
    var i = new NPUCatalog(new NPURemoteAdapter(id)).instanceInfo();
    eq(i.rawBuild, 'glide-brazil-08-25-2026__patch3w51-12-11-2026'); eq(i.versionLabel, 'Brazil · Patch 3');
    eq(i.instanceName, 'target01'); eq(i.dataCenter, 'AMS101'); eq(i.dbType, ''); eq(i.lastStoreSync, '2026-12-20 08:00:00');
    ok(i.lastUpgraded.indexOf('2026-12-01') === 0, i.lastUpgraded); eq(i.installsRunning, 0);
});
test('2.6 zero results: empty lists are answers, not contract errors', function() {
    var id = remoteTarget(function(req) {
        var apps = req.endpoint.indexOf('appmanager') > 0;
        return { status: 200, headers: { 'x-total-count': '0' }, body: apps ? '{"result":{"apps":[]}}' : '{"result":[]}' };
    });
    var r = new NPUCatalog(new NPURemoteAdapter(id)).updatableApps();
    eq(r.apps.length, 0); eq(r.inFlight.length, 0); eq(r.appsInstalled, 0); ok(!r.impactError, r.impactError);
    var src = siSource('NPURemoteAdapter');
    ok(!/\((up\.apps|apps|rows|res\.data\.result\.apps|res\.data\.result)\s*\?/.test(src), 'an array used as a condition');
});
test('2.6 401, 403, timeout, not JSON, empty body and wrong shape: an error, never an empty list', function() {
    var cases = [[{ status: 401, body: '{}' }, 'auth', true], [{ status: 403, body: '{}' }, 'forbidden', false],
        [{ status: 0, err: 'Read timed out' }, 'timeout', true], [{ status: 200, body: '<html>hibernating</html>' }, 'bad_response', true],
        [{ status: 200, body: '' }, 'bad_response', false], [{ status: 200, body: '{"result":{}}' }, 'bad_response', false]];
    cases.forEach(function(c) {
        reset();
        var a = new NPURemoteAdapter(remoteTarget(c[0]));
        var e = thrown(function() { a.storeApps(10); });
        ok(e && e.npuRemoteCode === c[1], c[1] + ': ' + (e && (e.npuRemoteCode + ' ' + e.message)));
        var before = REST.calls.length;
        thrown(function() { a.suiteConfigs(10); });
        // Errori di istanza: nessuna seconda chiamata (niente 401 ripetuti).
        if (c[2]) { eq(REST.calls.length, before, c[1] + ' latched'); eq(before, 1, c[1] + ' one call'); }
        else { ok(REST.calls.length > before, c[1] + ' must not latch'); }
    });
});
test('2.6 pagination and IN chunks', function() {
    var id = remoteTarget();
    for (var n = 0; n < 25; n++) { put('sys_suite_config_app_version_m2m', { suite_config: 'c1', app_scope: 'x_' + n, app_version: '1' }); }
    var a = new NPURemoteAdapter(id); a.PAGE = 10;
    eq(a.suiteMembers(['c1'], 1000).length, 25); eq(REST.calls.length, 3, 'three pages');
    REST.calls = []; eq(a.suiteMembers(['c1'], 12).length, 12, 'cap');
    var b = new NPURemoteAdapter(id); REST.calls = [];
    var scopes = []; for (var s = 0; s < 450; s++) { scopes.push('x_' + s); }
    b.appVersions(scopes, ['1'], 1000); eq(REST.calls.length, 3, '450 scopes in chunks of 200');
});
test('2.6 more updates than one page: an error, not a truncated list', function() {
    var a = new NPURemoteAdapter(remoteTarget({ status: 200, headers: { 'x-total-count': '2001' }, body: '{"result":{"apps":[]}}' }));
    var e = thrown(function() { a.storeApps(10); }); ok(e && e.npuRemoteCode === 'too_large', e && e.message);
});
test('2.6 every port method is implemented or refused on a remote instance; local-only ones are absent', function() {
    var localOnly = ['trackerCopy', 'padlockCopies', 'trackerForUpdate', 'padlockForDelete', 'saveBackup', 'insertSyncJob',
        'syncJobScope', 'deleteSyncJob', 'cleanupSyncJobs', 'currentAppName', '_recordToObj', '_trackerNode',
        '_schedules', 'scheduleRecord', 'scheduleByName', 'activeSchedules', 'scheduleItems'];
    Object.keys(NPULocalAdapter.prototype).forEach(function(k) {
        if (typeof NPULocalAdapter.prototype[k] !== 'function') { return; }
        eq(typeof NPURemoteAdapter.prototype[k], localOnly.indexOf(k) >= 0 ? 'undefined' : 'function', k);
    });
    var e = thrown(function() { new NPURemoteAdapter('x').workerStatus('y'); });
    ok(e && e.message.indexOf('not available on a remote instance yet') > 0, e && e.message);
});
test('2.6 façade: getHomeData, getUpdatableApps and getUpdateImpact read the target and no console platform table', function() {
    catalogFixture();
    var id = remoteTarget();
    put('sys_properties', { name: 'instance_name', value: 'target01' });
    var h = ajax('getHomeData', { instance: id });
    ok(h.ok, h.error); eq(h.data.info.instanceName, 'target01'); ok(!h.data.appsError && !h.data.infoError, h.data.appsError || h.data.infoError);
    eq(h.data.queueHealth.status, 'healthy'); ok(!h.data.queueHealthError, h.data.queueHealthError);
    ok(h.data.appData.apps.length > 0); eq(h.data.appData.appsUpToDate, null);
    eq(ajax('getUpdatableApps', { instance: id }).data.apps.length, h.data.appData.apps.length);
    ok(ajax('getUpdateImpact', { instance: id, scopes: 'x_a' }).ok);
    qcReset();
    ajax('getUpdatableApps', { instance: id });
    ['sys_store_app', 'sys_app_version', 'sys_suite_config', 'sys_progress_worker', 'sys_execution_tracker'].forEach(function(t) {
        // le sole letture "console" di queste tabelle sono quelle del target finto, che usa table() e non GlideRecord
        eq(QC.by[t] || 0, 0, 'console read of ' + t);
    });
});
test('2.6 façade: bad or unusable instance refused before any call; other methods still refused', function() {
    var id = remoteTarget();
    eq(ajax('getHomeData', { instance: 'nope' }).code, 'bad_request');
    eq(ajax('getHomeData', { instance: 'ab000000000000000000000000000099' }).code, 'not_found');
    eq(REST.calls.length, 0);
    var r = ajax('releaseStuckOperation', { instance: id, tracker_id: TRK, confirm_no_active_tx: 'true' });
    eq(r.code, 'bad_request'); eq(REST.calls.length, 0);
    reset(); id = remoteTarget({ status: 401, body: '{}' });
    var u = ajax('getUpdatableApps', { instance: id });
    eq(u.ok, false); eq(u.code, 'error'); ok(u.error.indexOf('401') > 0, u.error); eq(REST.calls.length, 1, 'one call with a bad password');
    reset(); id = remoteTarget({ status: 401, body: '{}' });
    var h = ajax('getHomeData', { instance: id });
    ok(h.ok && h.data.infoError && h.data.appsError, 'errors reported'); eq(REST.calls.length, 1, 'getHomeData: one call with a bad password');
    eq(h.data.appData.appsUpToDate, null);
});

console.log('\n2.7 — remote install: batch, single POST, recovery by the plan marker, local readers');
var PLAN = 'bbbb0000000000000000000000000001', PROG = 'cccc0000000000000000000000000009', APP2 = 'aaaa0000000000000000000000000002';
function storeFixture() {
    [APP, APP2].forEach(function(id, n) {
        put('sys_store_app', { sys_id: id, name: 'App ' + (n + 1), scope: 'x_' + n, version: '1.0.0', latest_version: '2.0.0',
            active: 'true', hide_on_ui: 'false', update_available: 'true' });
    });
}
// post: risposta della POST ({status, ...}) o 'ok'. plan: il piano viene creato sul target
// (anche quando la risposta si perde). search: risposta alla ricerca del piano.
function installTarget(opt) {
    opt = opt || {};
    var posts = [];
    var id = remoteTarget(function(req) {
        if (req.method === 'POST' && req.endpoint.indexOf('/api/sn_cicd/app/batch/install') > 0) {
            var body = JSON.parse(req.body);
            posts.push({ body: body, timeout: req.timeout });
            if (opt.plan !== false) { put('sys_batch_install_plan', { sys_id: PLAN, notes: body.notes }); }
            if (opt.post) { return opt.post; }
            return { status: 200, body: JSON.stringify({ result: { links: { results: { id: PLAN }, progress: { id: PROG } }, status: '0' } }) };
        }
        if (opt.search && req.endpoint.indexOf('sys_batch_install_plan') > 0) { return opt.search; }
        return fakeTarget(req);
    });
    return { id: id, posts: posts };
}
function newBatch(t) {
    var r = ajax('createBatch', { instance: t.id, apps: JSON.stringify([{ sysId: APP }]) });
    ok(r.ok, r.error);
    return { key: r.data.batch, row: r.data.rows[0].logSysId };
}
function logRow(id) { return table(LOG).filter(function(x) { return x.sys_id === id; })[0]; }
function launch(t, rowId) { return ajax('launchRemote', { instance: t.id, log_sys_id: rowId }); }

test('2.7 createBatch for a remote instance: versions from the target, instance on rows and batch', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t), r = logRow(b.row);
    eq(r.u_target_instance, t.id); eq(r.u_previous_version, '1.0.0'); eq(r.u_target_version, '2.0.0'); eq(r.u_app_name, 'App 1'); eq(r.u_status, 'queued');
    eq(table('u_plugin_updater_batch')[0].u_target_instance, t.id);
    eq(t.posts.length, 0, 'createBatch never launches');
});
test('2.7 a local active row does not block the same app on a remote instance, a remote one does there only', function() {
    storeFixture();
    row({ batch: 'b_local', status: 'queued', started: NOW });
    var t = installTarget(), b = newBatch(t);
    ok(b.row);
    eq(ajax('createBatch', { instance: t.id, apps: JSON.stringify([{ sysId: APP }]) }).code, 'conflict');
});
test('2.7 launchRemote: one POST with one package and the marker; plan and progress on the row; still queued', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t), r = launch(t, b.row);
    ok(r.ok, r.error); eq(r.data.launched, true); eq(r.data.planId, PLAN); eq(r.data.attached, true);
    eq(t.posts.length, 1); eq(t.posts[0].timeout, 30000);
    var body = t.posts[0].body, p = body.packages[0];
    eq(body.packages.length, 1); eq(p.id, APP); eq(p.type, 'application'); eq(p.requested_version, '2.0.0'); eq(p.load_demo_data, false);
    ok(body.notes.indexOf('from demoinstance01 via Now Plugin Updater [npu:' + b.row + ']') > 0, body.notes); eq(p.notes, body.notes);
    var row0 = logRow(b.row);
    eq(row0.u_remote_plan, PLAN); eq(row0.u_progress_id, PROG); eq(row0.u_status, 'queued'); eq(row0.u_error_message, '');
    // Seconda chiamata: nessuna seconda POST.
    var again = launch(t, b.row); eq(again.code, 'conflict'); eq(again.data.reason, 'already launched'); eq(t.posts.length, 1);
});
test('2.7 rejected by the target (400, 401, 403, 409, 429): row failed, server text in the log, one POST', function() {
    [400, 401, 403, 409, 429].forEach(function(code) {
        reset(); storeFixture();
        var t = installTarget({ plan: false, post: { status: code, body: '{"error":{"message":"secret-target-text"}}' } }), b = newBatch(t), r = launch(t, b.row);
        eq(r.ok, false); eq(r.data.launched, false); eq(r.data.status, code, 'status');
        var row0 = logRow(b.row);
        eq(row0.u_status, 'failed', '' + code); eq(row0.u_error_message, 'The remote instance refused the install request (HTTP ' + code + ').');
        eq(table('u_plugin_updater_batch')[0].u_state, 'failed'); eq(t.posts.length, 1);
    });
});
test('2.7 not sent (alias unusable after the batch): row failed, no POST', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t), a = new NPURemoteAdapter(t.id);
    a._down = a._error('auth', 'credential not usable');
    var r = new NPUInstallLog(a).launchRemote(b.row);
    eq(r.data.launched, false); eq(logRow(b.row).u_status, 'failed'); eq(t.posts.length, 0);
});
test('2.7 uncertain answers (timeout, 500, not JSON, 200 without id) with a plan on the target: linked, never re-posted', function() {
    [{ status: 0, err: 'Read timed out' }, { status: 500, body: '{}' }, { status: 200, body: '<html>x</html>' }, { status: 200, body: '{"result":{}}' }].forEach(function(post) {
        reset(); storeFixture();
        var t = installTarget({ post: post }), b = newBatch(t), r = launch(t, b.row);
        ok(r.ok, post.status + ': ' + r.error); eq(r.data.recovered, true); eq(logRow(b.row).u_remote_plan, PLAN); eq(t.posts.length, 1);
    });
});
test('2.7 uncertain and no plan found (or search failing): unverified, row keeps the claim, a retry only searches', function() {
    [{ plan: false, post: { status: 0, err: 'Read timed out' } }, { post: { status: 0, err: 'Read timed out' }, search: { status: 403, body: '{}' } }].forEach(function(o) {
        reset(); storeFixture();
        var t = installTarget(o), b = newBatch(t), r = launch(t, b.row);
        eq(r.ok, false); eq(r.data.unverified, true); eq(r.data.launched, null);
        var row0 = logRow(b.row);
        eq(row0.u_status, 'queued'); ok(row0.u_error_message.indexOf('Launching: claimed') === 0, row0.u_error_message);
        var again = launch(t, b.row); eq(again.data.unverified, true); eq(t.posts.length, 1, 'never re-posted');
    });
    // Il piano compare dopo: il retry lo collega.
    reset(); storeFixture();
    var t = installTarget({ plan: false, post: { status: 0, err: 'Read timed out' } }), b = newBatch(t);
    launch(t, b.row);
    put('sys_batch_install_plan', { sys_id: PLAN, notes: t.posts[0].body.notes });
    var r = launch(t, b.row); ok(r.ok, r.error); eq(logRow(b.row).u_remote_plan, PLAN); eq(t.posts.length, 1);
});
test('2.7 a plan of another row is not taken (marker checked on the notes)', function() {
    storeFixture();
    var t = installTarget({ plan: false, post: { status: 0, err: 'Read timed out' }, search: { status: 200, body: JSON.stringify({ result: [{ sys_id: PLAN, notes: 'other' }] }) } });
    var r = launch(t, newBatch(t).row); eq(r.data.unverified, true);
});
test('2.7 an Invalid plan is still a 200: the row stays queued for the remote monitor', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    launch(t, b.row);
    table('sys_batch_install_plan')[0].state = 'invalid';
    new NPUReconciler().run('');
    eq(logRow(b.row).u_status, 'queued');
});
test('2.7 two batches of the same app on one instance: only one POST', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    var other = row({ batch: 'b_other', status: 'queued', started: NOW }); other.u_target_instance = t.id;
    other.u_error_message = 'Launching: claimed by the browser at ' + NOW + ' UTC';
    var r = launch(t, b.row); eq(r.data.launched, false); eq(logRow(b.row).u_status, 'failed'); eq(t.posts.length, 0);
});
test('2.7 wrong instance, no instance, local row: refused before any write', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    eq(ajax('launchRemote', { log_sys_id: b.row }).code, 'bad_request');
    var local = row({ batch: 'b_local', status: 'queued', started: NOW });
    eq(launch(t, local.sys_id).code, 'bad_request');
    eq(local.u_error_message, ''); eq(t.posts.length, 0);
});
test('2.7 local launch methods refuse remote rows', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t), l = new NPUInstallLog();
    [l.claimRow(b.row), l.findLaunch(b.row), l.attachWorker(b.row, PROG), l.failRow(b.row, 'launch_failed')].forEach(function(r) {
        eq(r.code, 'bad_request'); eq(r.error, 'This row belongs to a remote instance.');
    });
    eq(l.failRows(b.row, 'session_expired').data.skipped, 1);
    var r0 = logRow(b.row); eq(r0.u_status, 'queued'); eq(r0.u_error_message || '', ''); eq(r0.u_progress_id || '', '');
});
test('2.7 monitor, cancel and local views ignore remote rows', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    // La console ha gia' la versione target: la riga remota non deve diventare 'complete'.
    table('sys_store_app').forEach(function(a) { a.version = '2.0.0'; });
    var res = new NPUReconciler().run(''); eq(res.checked, 0); eq(logRow(b.row).u_status, 'queued');
    logRow(b.row).u_status = 'failed'; logRow(b.row).u_completed_at = NOW;
    new NPUReconciler().run(''); eq(logRow(b.row).u_status, 'failed', 're-verify');
    var l = new NPUInstallLog();
    eq(l.myLatestBatch().data.batch, ''); eq(l.listBatches().data.batches.length, 0);
    logRow(b.row).u_status = 'queued';
    eq(l.activeBatch().data.batch, '');
    eq(l.batchStatus(b.key).code, 'bad_request');
    eq(new NPUReconciler().cancelRemaining(b.key).code, 'bad_request');
});
test('2.7 a remote row is never the newer row of a local one', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', msg: 'x', started: '2026-12-21 08:00:00' });
    var other = row({ batch: 'b_r', status: 'queued', started: '2026-12-21 09:00:00' }); other.u_target_instance = 'ab000000000000000000000000000099';
    eq(reverify('failed'), 1); eq(get(a).u_status, 'complete');
});
test('2.7 rootOperation on a remote instance: newest root operation after the start, else none', function() {
    var a = new NPURemoteAdapter(remoteTarget());
    put('sys_execution_tracker', { sys_id: OP, parent: '', type: 'sys.applifecycle.operation', detail_message: 'operation=app_install, app=' + APP,
        sys_created_on: '2026-12-21 10:00:00' });
    var at = function(s) { return new ctx.GlideDateTime(s).getNumericValue(); };
    eq(a.rootOperation(APP, at('2026-12-21 10:01:00'), 'sys.applifecycle.operation').id, OP);
    eq(a.rootOperation(APP, at('2026-12-21 11:00:00'), 'sys.applifecycle.operation').id, '');
});

console.log('\n2.8 — remote monitor: plan says when, installed version says what');
// Riga remota gia' lanciata, con il piano nello stato dato.
function monitored(state, opt) {
    opt = opt || {};
    storeFixture();
    var t = installTarget({ plan: false });
    var b = newBatch(t), r = logRow(b.row);
    r.u_remote_plan = PLAN; r.u_progress_id = PROG;
    if (state) { put('sys_batch_install_plan', { sys_id: PLAN, state: state, sys_updated_on: opt.updated || NOW }); }
    if (opt.version) { table('sys_store_app').forEach(function(a) { a.version = opt.version; }); }
    REST.calls.length = 0;
    return { t: t, b: b, row: r };
}
function monitor() { return new NPUReconciler().runRemoteAll(); }
function callsTo(s) { return REST.calls.filter(function(c) { return c.endpoint.indexOf(s) >= 0; }).length; }
function instRec(id) { return table(INST).filter(function(x) { return x.sys_id === id; })[0]; }
function claimAt(row, minutesAgo) { row.u_error_message = 'Launching: claimed by the browser at ' + fromMs(toMs(NOW) - minutesAgo * 60000) + ' UTC'; }
function unclaimed(minutesAgo, withPlan) {
    storeFixture();
    var t = installTarget({ plan: false }), b = newBatch(t), r = logRow(b.row);
    claimAt(r, minutesAgo);
    if (withPlan) { put('sys_batch_install_plan', { sys_id: PLAN, state: 'installed', notes: 'x [npu:' + b.row + ']', sys_updated_on: NOW }); }
    REST.calls.length = 0;
    return { t: t, b: b, row: r };
}

test('2.8 installed plan and target version: complete, batch closed, one versions read and one plans read', function() {
    var m = monitored('installed', { version: '2.0.0' });
    var res = monitor(); eq(res.instances, 1); eq(res.finalized, 1);
    eq(m.row.u_status, 'complete'); eq('' + m.row.u_percent_complete, '100'); ok(!!m.row.u_completed_at);
    eq(table('u_plugin_updater_batch')[0].u_state, 'complete');
    eq(callsTo('sys_scope'), 1); eq(callsTo('sys_batch_install_plan'), 1); eq(REST.calls.length, 2);
});
test('2.8 two rows of one instance: still one versions read and one plans read', function() {
    var m = monitored('installed', { version: '2.0.0' });
    var other = row({ batch: m.b.key, status: 'queued', started: NOW });
    other.u_target_instance = m.t.id; other.u_store_app_id = APP2; other.u_target_version = '2.0.0'; other.u_remote_plan = PLAN;
    eq(monitor().finalized, 2); eq(REST.calls.length, 2);
});
test('2.8 plan ready or in progress: queued or installing, even if the version is already there', function() {
    var m = monitored('in_progress', { version: '2.0.0' });
    monitor(); eq(m.row.u_status, 'installing'); ok(!m.row.u_completed_at);
    table('sys_batch_install_plan')[0].state = 'Ready';
    monitor(); eq(m.row.u_status, 'queued');
    table('sys_batch_install_plan')[0].state = 'In progress';
    monitor(); eq(m.row.u_status, 'installing');
});
test('2.8 invalid or failed plan below the target (any case): failed with the reason of the target, without markup', function() {
    ['invalid', 'Invalid', 'FAILED', 'Partial Install', 'rolled_back'].forEach(function(s) {
        reset();
        var m = monitored(s);
        var base = REST.route;
        REST.route = function(req) {
            if (req.endpoint.indexOf('/batch/results/') > 0) {
                return { status: 200, body: JSON.stringify({ result: { batch_items: [{ status_message: '<b>Specified version</b>  not valid ' + new Array(700).join('x') }] } }) };
            }
            return base(req);
        };
        monitor(); eq(m.row.u_status, 'failed', s);
        ok(m.row.u_error_message.indexOf('Install did not apply: still at 1.0.0') === 0, m.row.u_error_message);
        ok(m.row.u_error_message.indexOf('Specified version not valid') > 0 && m.row.u_error_message.indexOf('<b>') < 0, 'reason');
        ok(m.row.u_error_message.length <= 600, 'truncated');
    });
});
test('2.8 the results cannot be read: the row is failed all the same', function() {
    var m = monitored('invalid');
    var base = REST.route;
    REST.route = function(req) { return req.endpoint.indexOf('/batch/results/') > 0 ? { status: 500, body: '{}' } : base(req); };
    monitor(); eq(m.row.u_status, 'failed');
});
test('2.8 invalid plan but the version is at the target: complete', function() {
    var m = monitored('invalid', { version: '2.0.0' });
    monitor(); eq(m.row.u_status, 'complete');
});
test('2.8 plan without progress for 24 h: the version decides', function() {
    var m = monitored('ready', { updated: '2026-12-19 10:00:00' });
    monitor(); eq(m.row.u_status, 'failed'); ok(m.row.u_error_message.indexOf('No progress for 24 h') === 0, m.row.u_error_message);
    reset();
    var n = monitored('ready', { updated: '2026-12-19 10:00:00', version: '2.0.0' });
    monitor(); eq(n.row.u_status, 'complete');
});
test('2.8 plan not found: wait below the target, fail after 24 h, complete at the target', function() {
    var m = monitored('');
    monitor(); eq(m.row.u_status, 'queued');
    m.row.u_started_at = '2026-12-19 10:00:00';
    monitor(); eq(m.row.u_status, 'failed');
    reset();
    var n = monitored('', { version: '2.0.0' });
    monitor(); eq(n.row.u_status, 'complete');
});
test('2.8 claim without a plan: fresh is left alone, stale is searched by the marker and linked', function() {
    var f = unclaimed(5, true);
    monitor(); eq(f.row.u_status, 'queued'); eq(f.row.u_remote_plan || '', '');
    reset();
    var m = unclaimed(15, true);
    monitor(); eq(m.row.u_remote_plan, PLAN); eq(m.row.u_status, 'failed', 'judged in the same pass: installed plan, version below');
    ok(m.row.u_error_message.indexOf('Install did not apply') === 0, m.row.u_error_message);
});
test('2.8 marker not found: wait until 60 minutes, then the version decides', function() {
    var m = unclaimed(30);
    monitor(); eq(m.row.u_status, 'queued');
    claimAt(m.row, 61);
    monitor(); eq(m.row.u_status, 'failed'); ok(m.row.u_error_message.indexOf('could not be confirmed') > 0, m.row.u_error_message);
    reset();
    var n = unclaimed(61);
    table('sys_store_app').forEach(function(a) { a.version = '2.0.0'; });
    monitor(); eq(n.row.u_status, 'complete');
});
test('2.8 the marker search fails: the row is not touched, however old', function() {
    var m = unclaimed(600);
    var base = REST.route;
    REST.route = function(req) { return req.endpoint.indexOf('sys_batch_install_plan') > 0 ? { status: 500, body: '{}' } : base(req); };
    monitor(); eq(m.row.u_status, 'queued');
});
test('2.8 versions or plans cannot be read: nothing is closed', function() {
    var m = monitored('installed', { version: '2.0.0' });
    REST.route = function() { return { status: 500, body: '{}' }; };
    var res = monitor(); eq(res.errors, 1); eq(m.row.u_status, 'queued');
    eq(instRec(m.t.id).u_last_test_status || '', '', 'a 500 does not block the instance');
});
test('2.8 never claimed: failed only after the batch has been idle for 60 minutes', function() {
    storeFixture();
    var t = installTarget({ plan: false }), b = newBatch(t), r = logRow(b.row);
    r.u_started_at = fromMs(toMs(NOW) - 30 * 60000);
    monitor(); eq(r.u_status, 'queued');
    r.u_started_at = fromMs(toMs(NOW) - 61 * 60000);
    monitor(); eq(r.u_status, 'failed'); ok(r.u_error_message.indexOf('never launched') > 0);
});
test('2.8 401 or 403: recorded as a failed test, no more calls until a test succeeds', function() {
    [401, 403].forEach(function(code) {
        reset();
        var m = monitored('installed', { version: '2.0.0' });
        var base = REST.route;
        REST.route = function() { return { status: code, body: '{}' }; };
        monitor(); eq(REST.calls.length, 1, 'one call'); eq(m.row.u_status, 'queued');
        eq(instRec(m.t.id).u_last_test_status, 'failed');
        var res = monitor(); eq(res.blocked, 1); eq(REST.calls.length, 1, 'no further call');
        instRec(m.t.id).u_last_test_status = 'warning'; REST.route = base;
        monitor(); eq(m.row.u_status, 'complete');
    });
});
test('2.8 a failed remote row with a plan is re-checked for 6 h', function() {
    var m = monitored('invalid');
    monitor(); eq(m.row.u_status, 'failed');
    table('sys_store_app').forEach(function(a) { a.version = '2.0.0'; });
    REST.calls.length = 0;
    monitor(); eq(m.row.u_status, 'complete'); ok(m.row.u_error_message.indexOf('Installed after re-check') === 0); eq(callsTo('sys_scope'), 1);
});
test('2.8 nothing remote to check: no call; runJob reports the remote pass', function() {
    var m = monitored('installed', { version: '2.0.0' });
    m.row.u_status = 'complete';
    var r = new NPUReconciler().runJob(); eq(r.ok, true); eq(r.data.remote.instances, 0); eq(REST.calls.length, 0);
    m.row.u_status = 'queued';
    eq(new NPUReconciler().runJob().data.remote.finalized, 1);
});

console.log('\n2.9 — remote Store sync and queue health');
var SYNC_TRK = 'dddd0000000000000000000000000029';
function setProp(name, value) {
    var r = table('sys_properties').filter(function(x) { return x.name === name; })[0];
    if (!r) { r = put('sys_properties', { name: name }); }
    r.value = value; r.sys_updated_on = NOW;
}
// trigger / status: risposte dell'endpoint sync_apps; il resto e' il target finto.
function syncTarget(opt) {
    var st = { triggers: 0, complete: false };
    st.id = remoteTarget(function(req) {
        if (req.endpoint.indexOf('sync_apps') > 0) {
            if (fakeQuery(req).request_type === 'trigger_apps_sync') {
                st.triggers++;
                return opt && opt.trigger ? opt.trigger : { status: 200, body: JSON.stringify({ result: { trackerId: SYNC_TRK } }) };
            }
            return opt && opt.status ? opt.status : { status: 200, body: JSON.stringify({ result: { isComplete: st.complete, appsSyncProgress: '0.0' } }) };
        }
        return fakeTarget(req);
    });
    setProp('sn_appclient.apps_sync_progress', '0'); setProp('sn_appclient.apps_last_sync_time', '2026-12-20 08:00:00');
    return st;
}
function syncRow(id) { return table(STATE).filter(function(x) { return x.u_key === 'sync:' + id; })[0]; }

test('2.9 remote sync: one POSTless trigger, own state row, no job; done only when complete, idle and last sync advanced', function() {
    var t = syncTarget();
    var r = ajax('syncStore', { instance: t.id });
    ok(r.ok, r.error); eq(r.data.queued, true); eq(r.data.jobId, SYNC_TRK); eq(r.data.lastSync, '2026-12-20 08:00:00');
    eq(t.triggers, 1); eq(table('sysauto_script').length, 0); eq(table(STATE).length, 1); ok(syncRow(t.id).sys_id !== SYNC_ID, 'own row');
    setProp('sn_appclient.apps_sync_progress', '95'); setProp('sn_appclient.apps_last_sync_time', '2026-12-21 10:00:30');
    var p = ajax('getSyncProgress', { instance: t.id }).data;
    eq(p.outcome, 'running'); eq(p.pct, 95); eq(p.message, ''); eq(p.external, false);
    var again = ajax('syncStore', { instance: t.id }).data; eq(again.alreadyRunning, true); eq(t.triggers, 1, 'not repeated');
    t.complete = true; setProp('sn_appclient.apps_sync_progress', '0');
    p = ajax('getSyncProgress', { instance: t.id }).data;
    eq(p.outcome, 'done'); eq(p.pct, 100); eq(p.lastSync, '2026-12-21 10:00:30');
});
test('2.9 worker ended but last sync unchanged: error with the reason', function() {
    var t = syncTarget(); ajax('syncStore', { instance: t.id }); t.complete = true;
    var p = ajax('getSyncProgress', { instance: t.id }).data;
    eq(p.outcome, 'error'); ok(p.message.indexOf('did not change') > 0, p.message);
});
test('2.9 refused trigger (403): error, state closed; uncertain (500): running, not repeated, error after 5 minutes', function() {
    var t = syncTarget({ trigger: { status: 403, body: '{}' } });
    var r = ajax('syncStore', { instance: t.id }); eq(r.ok, false); eq(syncRow(t.id).u_state, 'error'); eq(t.triggers, 1);
    reset(); t = syncTarget({ trigger: { status: 500, body: '{}' } });
    r = ajax('syncStore', { instance: t.id }); ok(r.ok, r.error); eq(r.data.unverified, true);
    eq(ajax('getSyncProgress', { instance: t.id }).data.outcome, 'running');
    withClock(function() { tick(301); eq(ajax('getSyncProgress', { instance: t.id }).data.outcome, 'error'); });
    eq(t.triggers, 1);
});
test('2.9 status read fails: nothing is closed', function() {
    var t = syncTarget({ status: { status: 403, body: '{}' } });
    ajax('syncStore', { instance: t.id });
    eq(ajax('getSyncProgress', { instance: t.id }).ok, false); eq(syncRow(t.id).u_state, 'running');
});
test('2.9 an expired running state is not evaluated: a new sync can start even if the old tracker cannot be read', function() {
    var t = syncTarget({ status: { status: 403, body: '{}' } });
    ajax('syncStore', { instance: t.id });
    withClock(function() {
        tick(1801);
        eq(ajax('getSyncProgress', { instance: t.id }).data.outcome, 'error');
        var r = ajax('syncStore', { instance: t.id }); ok(r.ok, r.error); eq(r.data.queued, true); eq(t.triggers, 2);
    });
});
test('2.9 a sync started outside the app is external; the console state row is not touched', function() {
    var t = syncTarget(); setProp('sn_appclient.apps_sync_progress', '20');
    var r = ajax('syncStore', { instance: t.id }).data; eq(r.alreadyRunning, true); eq(r.external, true); eq(t.triggers, 0);
    var p = ajax('getSyncProgress', { instance: t.id }).data; eq(p.outcome, 'running'); eq(p.external, true); eq(table(STATE).length, 0);
});

function remoteQueue() { var id = remoteTarget(); releaseFixture(); return id; }
function padlockFields() { table('sys_execution_tracker').forEach(function(t) { ['message', 'detail_message', 'node', 'parent'].forEach(function(f) { if (t[f] === undefined) { t[f] = ''; } }); }); }
test('2.9 remote queue: blocked like local but read only; waiting from recent pending root trackers, NowMQ never read', function() {
    var id = remoteQueue(); padlockFields();
    put('sys_execution_tracker', { state: '0', type: 'sys.applifecycle.operation', parent: '', sys_created_on: NOW });
    put('sys_execution_tracker', { state: '0', type: 'sys.applifecycle.operation', parent: '', sys_created_on: '2026-12-01 00:00:00' });
    var local = new NPUQueueHealth().health(true);
    var r = ajax('getQueueHealth', { instance: id }); ok(r.ok, r.error);
    var q = r.data;
    eq(q.status, 'blocked', q.reason || q.error); eq(q.releasable, false); eq(q.readOnly, true); eq(q.source, 'trackers'); eq(q.queue, null); eq(q.waiting, 1);
    eq(q.owners[0].releasable, false); ok(q.owners[0].reason.indexOf('cannot be released from this console') > 0, q.owners[0].reason);
    eq(q.owners[0].lockCount, local.owners[0].lockCount); eq(q.owners[0].app, 'App One'); eq(q.owners[0].treeSize, local.owners[0].treeSize);
    ok(!('readOnly' in local), 'local answer unchanged'); eq(local.releasable, true);
    ok(REST.calls.every(function(c) { return c.endpoint.indexOf('nowmq') < 0; }), 'NowMQ read');
    var h = ajax('getHomeData', { instance: id }); eq(h.data.queueHealth.status, 'blocked'); eq(h.data.queueHealth.waiting, 1);
});
test('2.9 remote queue: a missing field or a 403 is unavailable, never healthy', function() {
    // il target non restituisce il campo message dei tracker
    var id = remoteTarget(function(req) {
        var r = fakeTarget(req);
        if (req.endpoint.indexOf('sys_execution_tracker') > 0) { var b = JSON.parse(r.body); b.result.forEach(function(x) { delete x.message; }); r.body = JSON.stringify(b); }
        return r;
    });
    releaseFixture();
    var q = ajax('getQueueHealth', { instance: id }).data; eq(q.status, 'unavailable'); ok(q.error.indexOf('does not expose') > 0, q.error);
    reset(); id = remoteTarget({ status: 403, body: '{}' });
    eq(ajax('getQueueHealth', { instance: id }).data.status, 'unavailable');
});

console.log('\n2.10 — target lock: the URL of an instance cannot change while work runs on it (R10)');
var RT_OLD = 'https://demo.service-now.com', RT_NEW = 'https://other.service-now.com';
var RT_ID = 'ab000000000000000000000000000001', RT_B = 'ab000000000000000000000000000002';
function retarget(url, id) { return inst().retargetProblem(fakeRec({ u_url: url }, id || RT_ID), fakeRec({ u_url: RT_OLD }, id || RT_ID)); }
function rtSyncRow(state, startedAt) {
    put('u_plugin_updater_state', { sys_id: '73796e63' + RT_ID.substring(8), u_key: 'sync:' + RT_ID, u_state: state, u_started_at: startedAt });
}
test('2.10 retarget: no work, another instance\'s work or final rows do not block', function() {
    eq(retarget(RT_NEW), '');
    put(LOG, { u_target_instance: RT_B, u_status: 'queued' });
    put(LOG, { u_target_instance: RT_ID, u_status: 'complete', u_remote_plan: 'p', u_completed_at: NOW });
    put(LOG, { u_target_instance: RT_ID, u_status: 'failed', u_remote_plan: 'p', u_completed_at: '2026-12-21 03:00:00' });
    put(LOG, { u_target_instance: RT_ID, u_status: 'failed', u_completed_at: NOW });
    put('u_plugin_updater_batch', { u_target_instance: RT_ID, u_state: 'partial' });
    rtSyncRow('done', NOW);
    eq(retarget(RT_NEW), '');
});
test('2.10 retarget: an open row, an open batch, a recently failed plan and a running sync each block', function() {
    function blocks(label) { var p = retarget(RT_NEW); ok(p.indexOf('cannot be changed') >= 0 && p.indexOf(label) >= 0, label + ' -> ' + p); }
    put(LOG, { u_target_instance: RT_ID, u_status: 'installing' }); blocks('1 install still open');
    reset(); put('u_plugin_updater_batch', { u_target_instance: RT_ID, u_state: 'running' }); blocks('1 batch still open');
    reset(); put(LOG, { u_target_instance: RT_ID, u_status: 'failed', u_remote_plan: 'p', u_completed_at: '2026-12-21 05:00:00' }); blocks('1 failed install still being re-checked');
    reset(); rtSyncRow('running', '2026-12-21 09:45:00'); blocks('a Store sync running');
});
test('2.10 retarget: an expired sync and a different spelling of the same URL do not block', function() {
    rtSyncRow('running', '2026-12-21 09:00:00');
    eq(retarget(RT_NEW), '', 'expired');
    put(LOG, { u_target_instance: RT_ID, u_status: 'queued' });
    eq(retarget('HTTPS://Demo.service-now.com/'), '');
    ok(retarget('not a url').indexOf('cannot be changed') >= 0, 'an invalid URL is still a change');
});
test('2.10 BR validate: a busy instance refuses the new URL before validation; alias and name changes are not frozen', function() {
    function run(changed, problem) {
        var calls = [], msgs = [], c = brCurrent('update', changed, '1');
        var g = { NPUInstances: function() { this.retargetProblem = function() { calls.push('retarget'); return problem; };
                                             this.validateRecord = function() { calls.push('validate'); return ''; }; } };
        vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'src', 'business_rule', 'npu_validate_instance.js'), 'utf8'),
            { current: c, previous: {}, global: g, gs: { addErrorMessage: function(m) { msgs.push(m); } } });
        return { calls: J(calls), msgs: J(msgs), aborted: c.aborted };
    }
    eq(J(run(['u_url'], 'Busy.')), J({ calls: J(['retarget']), msgs: J(['Busy.']), aborted: true }));
    eq(run(['u_url'], '').calls, J(['retarget', 'validate']));
    eq(run(['u_alias'], 'Busy.').calls, J(['validate']));
    eq(run(['u_name'], 'Busy.').calls, J(['validate']));
});

console.log('\n2.11a — Monitor and batches of a remote instance');
function rm(t, method, params) { var p = { instance: t.id }; Object.keys(params || {}).forEach(function(k) { p[k] = params[k]; }); return ajax(method, p); }
test('2.11 remote views: batch list, latest, active and status see only that instance; the local ones are unchanged', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    row({ batch: 'b_local', status: 'queued', started: NOW });
    launch(t, b.row);
    eq(rm(t, 'getMyLatestBatch').data.batch, b.key); eq(rm(t, 'getActiveBatch').data.batch, b.key); eq(rm(t, 'getActiveBatch').data.external, false);
    var list = rm(t, 'listBatches').data.batches; eq(list.length, 1); eq(list[0].batch, b.key);
    var st = rm(t, 'getBatchStatus', { batch: b.key }); ok(st.ok, st.error);
    eq(st.data.rows.length, 1); eq(st.data.rows[0].status, 'queued'); eq(J(st.data.rows[0].deps), '[]');
    eq(rm(t, 'getBatchStatus', { batch: b.key, since: st.data.token }).data.unchanged, true);
    var calls = REST.calls.length;
    rm(t, 'getBatchStatus', { batch: b.key }); eq(REST.calls.length, calls, 'no call to the target without reconcile');
    eq(rm(t, 'getBatchStatus', { batch: 'b_local' }).code, 'bad_request');
    eq(ajax('getBatchStatus', { batch: b.key }).code, 'bad_request');
    eq(rm(t, 'getBatchStatus', { batch: 'b_none' }).code, 'not_found');
    eq(ajax('getBatchStatus', { batch: 'b_local' }).data.rows.length, 1);
});
test('2.11 refresh now runs the remote pass; a failed or blocked one is reported, the rows stay', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    launch(t, b.row);
    var r = rm(t, 'getBatchStatus', { batch: b.key, reconcile: '1' }); ok(r.ok, r.error);
    var before = REST.calls.length; ok(before > 0);
    table(INST)[0].u_last_test_status = 'failed';
    var blocked = rm(t, 'getBatchStatus', { batch: b.key, reconcile: '1' });
    ok(blocked.ok, blocked.error); ok(blocked.data.reconcileError.indexOf('connection test') > 0, blocked.data.reconcileError);
    eq(REST.calls.length, before, 'no call when blocked'); eq(logRow(b.row).u_status, 'queued');
});
test('2.11 remote cancel: only rows never claimed, without calling the target', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    launch(t, b.row);
    var free = row({ batch: b.key, status: 'queued', started: NOW }); free.u_target_instance = t.id;
    var claimed = row({ batch: b.key, status: 'queued', started: NOW }); claimed.u_target_instance = t.id;
    claimed.u_error_message = 'Launching: claimed by the browser at ' + NOW + ' UTC';
    var calls = REST.calls.length, r = rm(t, 'cancelRemaining', { batch: b.key }); ok(r.ok, r.error);
    eq(r.data.cancelled, 1); eq(r.data.alreadyQueued, 1); eq(r.data.launching, 1); eq(REST.calls.length, calls);
    eq(free.u_status, 'cancelled'); eq(claimed.u_status, 'queued'); eq(logRow(b.row).u_status, 'queued');
    eq(ajax('cancelRemaining', { batch: b.key }).code, 'bad_request');
});
test('2.11 remote failRows: only never-launched rows of that instance, only for an interrupted launch', function() {
    storeFixture();
    var t = installTarget(), b = newBatch(t);
    launch(t, b.row);
    var free = row({ batch: b.key, status: 'queued', started: NOW }); free.u_target_instance = t.id;
    var local = row({ batch: 'b_local', status: 'queued', started: NOW });
    var ids = [b.row, free.sys_id, local.sys_id].join(',');
    eq(rm(t, 'failRows', { log_sys_ids: ids, reason: 'launch_failed' }).code, 'bad_request');
    var r = rm(t, 'failRows', { log_sys_ids: ids, reason: 'batch_timeout' }); ok(r.ok, r.error);
    eq(r.data.failed, 1); eq(r.data.skipped, 2);
    eq(free.u_status, 'failed'); eq(local.u_status, 'queued'); eq(logRow(b.row).u_status, 'queued');
});

test('FIX 3.1 reset: the fleet properties are removed and the fleet table is checked', function() {
    fxReset();
    var f = fxInstalled();
    var p = fxMeta(f.us, 'sys_properties', { name: 'npu.fleet.snapshot_minutes', value: '15' });
    var r = fxRun(RESET, { MODE: 'execute' });
    ok(!fxHas('sys_properties', p), 'npu.fleet.snapshot_minutes\n' + r.info);
    ok(fxRun(RESET, { MODE: 'verify' }).info.indexOf('u_plugin_updater_fleet_snapshot') >= 0, 'the fleet table is verified');
});

console.log('\n3.2 — fleet: snapshot per instance, cards from the console tables');
var SNAP = 'u_plugin_updater_fleet_snapshot', LOCAL_SNAP = '6e70755f666c6565745f6c6f63616c31';
function fleetRow(id) { return table(SNAP).filter(function(x) { return x.sys_id === id; })[0]; }
function fleetFixture(route) {
    catalogFixture();
    var id = remoteTarget(route);
    var inst = table('u_plugin_updater_instance')[0]; inst.u_active = 'true'; inst.u_name = 'Remote one';
    put('sys_properties', { name: 'instance_name', value: 'target01' });
    put('sys_properties', { name: 'sn_appclient.apps_last_sync_time', value: '2026-12-21 08:00:00' });
    return id;
}
test('3.2 runSnapshot: one row per target with a fixed sys_id; the update count equals the Wizard list', function() {
    var id = fleetFixture(), r = new ctx.NPUFleet().runSnapshot();
    ok(r.ok, r.error); eq(r.data.targets, 2); eq(r.data.read, 2, 'read'); eq(table(SNAP).length, 2);
    var l = fleetRow(LOCAL_SNAP), t = fleetRow(id), wizard = new NPUCatalog().updatableApps();
    eq(l.u_status, 'ok'); eq(t.u_status, 'ok', t.u_error); eq(t.u_instance, id);
    eq(l.u_updates, '' + wizard.apps.length); eq(t.u_updates, l.u_updates);
    eq(l.u_up_to_date, '' + wizard.appsUpToDate); eq(t.u_up_to_date, '', 'no up-to-date from remote');
    eq(t.u_installed, '' + appsOf('installed').length); eq(l.u_installed, '');
    eq(t.u_last_sync, '2026-12-21 08:00:00'); eq(t.u_queue_status, 'healthy'); eq(t.u_data_on, NOW);
});
test('3.2 a fresh row is not read again; an old one is', function() {
    var id = fleetFixture();
    new ctx.NPUFleet().runSnapshot();
    var calls = REST.calls.length, r = new ctx.NPUFleet().runSnapshot();
    eq(r.data.fresh, 2); eq(REST.calls.length, calls, 'no call when fresh');
    fleetRow(id).u_checked_on = '2026-12-21 09:45:00';
    r = new ctx.NPUFleet().runSnapshot();
    eq(r.data.read, 1); eq(r.data.fresh, 1); ok(REST.calls.length > calls);
});
test('3.2 an unreachable instance keeps its last data and does not stop the others', function() {
    var down = false, id = fleetFixture(function(req) { return down ? { status: 0, err: 'Read timed out' } : fakeTarget(req); });
    new ctx.NPUFleet().runSnapshot();
    var updates = fleetRow(id).u_updates;
    down = true; table(SNAP).forEach(function(x) { x.u_checked_on = '2026-12-21 09:00:00'; x.u_data_on = '2026-12-21 09:00:00'; });
    var r = new ctx.NPUFleet().runSnapshot();
    eq(r.data.read, 1); eq(r.data.failed, 1);
    var t = fleetRow(id);
    eq(t.u_status, 'unreachable'); eq(t.u_updates, updates); eq(t.u_data_on, '2026-12-21 09:00:00'); eq(t.u_error_since, NOW); ok(t.u_error, 'error text');
    eq(fleetRow(LOCAL_SNAP).u_data_on, NOW);
    down = false; t.u_checked_on = '2026-12-21 09:00:00';
    new ctx.NPUFleet().runSnapshot();
    eq(fleetRow(id).u_status, 'ok'); eq(fleetRow(id).u_error_since, ''); eq(fleetRow(id).u_error, '');
});
test('3.2 a 401 blocks the instance after one call', function() {
    var id = fleetFixture({ status: 401, body: '{}' });
    eq(new ctx.NPUFleet().snapshot(id), 'blocked'); eq(REST.calls.length, 1);
    eq(table('u_plugin_updater_instance')[0].u_last_test_status, 'failed');
    eq(new ctx.NPUFleet().snapshot(id), 'blocked'); eq(REST.calls.length, 1, 'no second call');
});
test('3.2 getFleet: local first, cards without any remote call, batches of each instance', function() {
    var id = fleetFixture();
    new ctx.NPUFleet().runSnapshot();
    put('u_plugin_updater_batch', { u_batch_id: 'b_old', u_state: 'complete', u_started_on: '2026-12-20 09:00:00', u_total: '1', u_complete: '1', u_target_instance: id });
    put('u_plugin_updater_batch', { u_batch_id: 'b_new', u_state: 'running', u_started_on: '2026-12-21 09:00:00', u_total: '2', u_target_instance: id, u_fleet_run: 'f_1' });
    var calls = REST.calls.length, r = ajax('getFleet', { instance: 'ignored' });
    ok(r.ok, r.error); eq(REST.calls.length, calls);
    var d = r.data;
    eq(d.remoteCount, 1); eq(d.instances.length, 2); eq(d.instances[0].id, ''); eq(d.instances[1].id, id);
    eq(d.instances[1].lastBatch.batch, 'b_new'); eq(d.instances[1].running.length, 1); eq(d.instances[1].running[0].fleetRun, 'f_1');
    eq(d.instances[0].lastBatch, null); eq(d.instances[1].stale, false); eq(d.snapshotMinutes, 15); eq(d.liveSeconds, 20);
});
test('3.4 live: updates queue and running installs only, keeps the snapshot dates', function() {
    var id = fleetFixture();
    new ctx.NPUFleet().runSnapshot();
    var t = fleetRow(id);
    t.u_data_on = '2026-12-21 09:00:00'; t.u_checked_on = '2026-12-21 09:00:00'; t.u_installs_running = '7'; t.u_updates = '99';
    t.u_status = 'unreachable'; t.u_error = 'x'; t.u_error_since = '2026-12-21 09:00:00';
    var r = ajax('refreshLive', { instance: id });
    ok(r.ok, r.error); eq(r.data.status, 'ok');
    t = fleetRow(id);
    eq(t.u_installs_running, '0'); eq(t.u_updates, '99'); eq(t.u_data_on, '2026-12-21 09:00:00'); eq(t.u_checked_on, '2026-12-21 09:00:00'); eq(t.u_error_since, '');
    eq(ajax('refreshLive', {}).data.status, 'ok');
    eq(ajax('refreshLive', { instance: 'nope' }).code, 'bad_request');
});
test('3.4 live: no snapshot or blocked means no call; a lost instance is marked', function() {
    var down = false, id = fleetFixture(function(req) { return down ? { status: 0, err: 'Read timed out' } : fakeTarget(req); });
    eq(new ctx.NPUFleet().live(id).data.status, 'no_snapshot'); eq(REST.calls.length, 0);
    new ctx.NPUFleet().runSnapshot();
    down = true; eq(new ctx.NPUFleet().live(id).data.status, 'unreachable'); ok(fleetRow(id).u_error);
    table('u_plugin_updater_instance')[0].u_last_test_status = 'failed';
    var calls = REST.calls.length;
    eq(new ctx.NPUFleet().live(id).data.status, 'blocked'); eq(REST.calls.length, calls);
});
test('3.5 matrixColumn: updatable rows equal the Wizard list, local and remote, nothing saved', function() {
    var id = fleetFixture(), wizard = new NPUCatalog().updatableApps();
    var l = ajax('getMatrixColumn', {}), t = ajax('getMatrixColumn', { instance: id });
    ok(l.ok, l.error); ok(t.ok, t.error);
    var upd = function(r) { return r.data.rows.filter(function(x) { return x[3]; }).map(function(x) { return x[0]; }).sort().join(','); };
    var want = wizard.apps.map(function(a) { return a.scope; }).filter(function(s) { return s; }).sort().join(',');
    ok(want, 'fixture has updates'); eq(upd(l), want); eq(upd(t), want);
    ok(l.data.rows.length > wizard.apps.length); eq(table(SNAP).length, 0);
});
test('3.5 matrixColumn: a lost or blocked instance is an error, without a second call', function() {
    var id = fleetFixture({ status: 401, body: '{}' });
    eq(ajax('getMatrixColumn', { instance: id }).code, 'auth'); eq(REST.calls.length, 1);
    eq(ajax('getMatrixColumn', { instance: id }).code, 'blocked'); eq(REST.calls.length, 1);
    eq(ajax('getMatrixColumn', { instance: 'nope' }).code, 'bad_request');
});
test('3.6 fleet run: one batch per instance, distinct keys in the same instant, read back by run id', function() {
    var id = fleetFixture();
    var app = new NPUCatalog().updatableApps().apps[0];
    var apps = JSON.stringify([{ sysId: app.sysId }]);
    var l = ajax('createBatch', { apps: apps, fleet_run: 'f_abc123' }), t = ajax('createBatch', { instance: id, apps: apps, fleet_run: 'f_abc123' });
    ok(l.ok, l.error); ok(t.ok, t.error); ok(l.data.batch !== t.data.batch, 'distinct keys'); ok(l.data.batch.length <= 32);
    eq(table('u_plugin_updater_batch').filter(function(b) { return b.u_fleet_run === 'f_abc123'; }).length, 2);
    ok(table('u_plugin_updater_install_log').every(function(r) { return !r.u_fleet_run; }), 'not on the log');
    var calls = REST.calls.length, r = ajax('getFleetRun', { instance: 'ignored', fleet_run: 'f_abc123' });
    ok(r.ok, r.error); eq(REST.calls.length, calls);
    eq(r.data.batches.map(function(b) { return b.instance + ':' + b.name + ':' + b.total; }).sort().join(','), [':demoinstance01:1', id + ':Remote one:1'].sort().join(','));
});
test('3.6 fleet run: bad or unknown ids are refused and nothing is queued', function() {
    fleetFixture();
    var app = new NPUCatalog().updatableApps().apps[0], apps = JSON.stringify([{ sysId: app.sysId }]);
    eq(ajax('createBatch', { apps: apps, fleet_run: "f_x' ^OR" }).code, 'bad_request');
    eq(table('u_plugin_updater_install_log').length, 0);
    eq(ajax('getFleetRun', {}).code, 'bad_request'); eq(ajax('getFleetRun', { fleet_run: 'f_missing1' }).code, 'not_found');
    var r = ajax('createBatch', { apps: apps }); ok(r.ok, r.error); ok(!table('u_plugin_updater_batch')[0].u_fleet_run);
});
test('3.2 inactive instances have no card and no read; refresh refuses them and bad ids', function() {
    var id = fleetFixture();
    table('u_plugin_updater_instance')[0].u_active = 'false';
    var r = new ctx.NPUFleet().runSnapshot();
    eq(r.data.targets, 1); eq(REST.calls.length, 0);
    eq(ajax('getFleet', {}).data.remoteCount, 0);
    eq(ajax('refreshSnapshot', { instance: id }).code, 'bad_request');
    eq(ajax('refreshSnapshot', { instance: 'nope' }).code, 'bad_request');
    eq(ajax('refreshSnapshot', {}).data.status, 'ok');
    HAS_ROLE = []; eq(ajax('refreshSnapshot', {}).code, 'forbidden'); eq(new ctx.NPUFleet().runSnapshot().code, 'forbidden'); HAS_ROLE = ['admin'];
});

console.log('\n4.3 — native schedules');
var BATCH = 'u_plugin_updater_batch', SCHED = 'sys_installation_schedule', ITEM = 'sys_installation_schedule_item', PLAN = 'sys_batch_install_plan';
var START = '2026-12-21 12:00:00';
function n43_atTime(t, fn) { var old = NOW; NOW = t; try { return fn(); } finally { NOW = old; } }
function n43_sched() { return new ctx.NPUSchedule(); }
function n43_monitor() { return new NPUReconciler().run(''); }
function n43_logRows() { return table(LOG); }
function n43_scheduled() {
    catalogFixture();
    var a = new NPUCatalog().updatableApps().apps[0];
    var r = n43_sched().create([{ sysId: a.sysId }], START, 'retry_next_day');
    ok(r.ok, r.error); return r.data;
}
function n43_native(data, o) {
    o = o || {};
    var s = put(SCHED, { name: o.name || data.payload.name, active: o.active || 'true', start_time: o.start || START, comments: o.comments || '' });
    data.payload.list_of_apps.forEach(function(a) { put(ITEM, { schedule: s.sys_id, source_app_id: a.source_app_id, version: a.version }); });
    return s;
}
function n43_event(id, o) { o = o || {}; return put('sysevent', { name: 'sn_appclient.install.scheduled.plugins', instance: id, state: 'ready', parm1: o.parm1 || '', process_on: o.at || START }); }
function n43_attached() { var d = n43_scheduled(), s = n43_native(d); n43_event(s.sys_id); var r = n43_sched().attach(d.batch, s.sys_id); ok(r.ok, r.error); return { d: d, s: s }; }
function n43_installed(version) { var id = n43_logRows()[0].u_store_app_id; table('sys_store_app').forEach(function(x) { if (x.sys_id === id) { x.version = version; } }); }

test('4.3 create: scheduled rows and batch, payload with the batch key; the same app cannot be scheduled twice but can be installed now', function() {
    var d = n43_scheduled();
    eq(n43_logRows()[0].u_status, 'scheduled'); eq(table(BATCH)[0].u_state, 'scheduled'); eq(table(BATCH)[0].u_schedule_start, START);
    eq(d.payload.name, 'Now Plugin Updater ' + d.batch); eq(d.payload.start_time, START); eq(d.payload.list_of_apps.length, 1);
    eq(n43_sched().create([{ sysId: n43_logRows()[0].u_store_app_id }], START, 'stop').code, 'conflict');
    ok(new NPUInstallLog().createBatch([{ sysId: n43_logRows()[0].u_store_app_id }]).ok);
});
test('4.3 create: past, near or badly written times and unknown strategies are refused', function() {
    eq(n43_sched().create([], '2026-12-21 10:02:00', 'stop').code, 'bad_request');
    eq(n43_sched().create([], '21/12/2026 12:00', 'stop').code, 'bad_request');
    eq(n43_sched().create([], START, 'retry_forever').code, 'bad_request');
    eq(table(LOG).length, 0);
});
test('4.3 attach: refuses a schedule of another batch or with other items', function() {
    var d = n43_scheduled(), other = n43_native(d, { name: 'Somebody else' });
    eq(n43_sched().attach(d.batch, other.sys_id).code, 'bad_request');
    var s = n43_native(d); table(ITEM).forEach(function(i) { if (i.schedule === s.sys_id) { i.version = '9.9'; } });
    eq(n43_sched().attach(d.batch, s.sys_id).code, 'conflict');
});
test('4.3 waiting: scheduled rows survive the monitor for hours; after the time plus grace without event they fail', function() {
    var x = n43_attached();
    n43_atTime('2026-12-21 11:30:00', n43_monitor); eq(n43_logRows()[0].u_status, 'scheduled');
    n43_atTime('2026-12-21 15:00:00', n43_monitor); eq(n43_logRows()[0].u_status, 'scheduled', 'a pending event keeps it waiting');
    table('sysevent').length = 0;
    n43_atTime('2026-12-21 15:00:00', n43_monitor); eq(n43_logRows()[0].u_status, 'failed'); eq(table(BATCH)[0].u_state, 'failed');
});
test('4.3 busy system: the next attempt is written on the batch and on the row, once', function() {
    var x = n43_attached(); table('sysevent').length = 0; n43_event(x.s.sys_id, { parm1: '1', at: '2026-12-21 12:15:00' });
    n43_atTime('2026-12-21 12:01:00', n43_monitor);
    eq(table(BATCH)[0].u_schedule_start, '2026-12-21 12:15:00');
    ok(n43_logRows()[0].u_error_message.indexOf('(attempt 2)') > 0, n43_logRows()[0].u_error_message);
    var tok = n43_logRows()[0].u_cas_token; n43_atTime('2026-12-21 12:02:00', n43_monitor); eq(n43_logRows()[0].u_cas_token, tok);
});
test('4.3 started: rows take the plan, then complete by the installed version', function() {
    var x = n43_attached(), plan = put(PLAN, { name: x.d.payload.name, state: 'in_progress' });
    n43_atTime('2026-12-21 12:01:00', n43_monitor);
    eq(n43_logRows()[0].u_status, 'installing'); eq(n43_logRows()[0].u_remote_plan, plan.sys_id); eq(table(BATCH)[0].u_state, 'running');
    plan.state = 'installed'; n43_installed(n43_logRows()[0].u_target_version);
    n43_atTime('2026-12-21 12:05:00', n43_monitor); eq(n43_logRows()[0].u_status, 'complete'); eq(table(BATCH)[0].u_state, 'complete');
});
test('4.3 started: a finished plan below the target fails with the reason of the schedule item', function() {
    var x = n43_attached(), plan = put(PLAN, { name: x.d.payload.name, state: 'installed' });
    table(ITEM)[0].batch_install_plan = plan.sys_id; table(ITEM)[0].failure_reason = 'Application version not available for installation';
    n43_atTime('2026-12-21 12:01:00', n43_monitor);
    eq(n43_logRows()[0].u_status, 'failed'); ok(n43_logRows()[0].u_error_message.indexOf('not available') > 0, n43_logRows()[0].u_error_message);
});
test('4.3 retry_next_day: the copy is followed, the rows stay scheduled', function() {
    var x = n43_attached(); x.s.active = 'false';
    var c = n43_native(x.d, { name: 'Rescheduled : ' + x.d.payload.name, start: '2026-12-22 12:00:00' });
    n43_atTime('2026-12-21 12:01:00', n43_monitor);
    eq(n43_logRows()[0].u_status, 'scheduled'); eq(n43_logRows()[0].u_schedule, c.sys_id); eq(table(BATCH)[0].u_schedule_start, '2026-12-22 12:00:00');
});
test('4.3 deleted outside: cancelled and the orphan event removed; already installed counts as complete', function() {
    var x = n43_attached(); table(SCHED).length = 0;
    n43_atTime('2026-12-21 11:00:00', n43_monitor);
    eq(n43_logRows()[0].u_status, 'cancelled'); eq(table('sysevent').length, 0); eq(table(BATCH)[0].u_state, 'cancelled');
    reset(); x = n43_attached(); n43_installed(n43_logRows()[0].u_target_version); table(SCHED).length = 0;
    n43_atTime('2026-12-21 11:00:00', n43_monitor); eq(n43_logRows()[0].u_status, 'complete');
});
test('4.3 never attached: found by name after ten minutes, otherwise failed', function() {
    var d = n43_scheduled();
    n43_atTime('2026-12-21 10:05:00', n43_monitor); eq(n43_logRows()[0].u_status, 'scheduled');
    var s = n43_native(d); n43_event(s.sys_id);
    n43_atTime('2026-12-21 10:11:00', n43_monitor); eq(n43_logRows()[0].u_schedule, s.sys_id);
    reset(); n43_scheduled(); n43_atTime('2026-12-21 10:11:00', n43_monitor); eq(n43_logRows()[0].u_status, 'failed');
});
test('4.3 cancel: needs the schedule deleted first; reschedule keeps the rows while the browser swaps it', function() {
    var x = n43_attached();
    eq(n43_sched().cancel(x.d.batch).code, 'conflict');
    var r = n43_sched().reschedule(x.d.batch, '2026-12-21 14:00:00', 'stop');
    ok(r.ok, r.error); eq(r.data.previousId, x.s.sys_id); eq(n43_logRows()[0].u_schedule, '');
    table(SCHED).length = 0; n43_atTime('2026-12-21 10:01:00', n43_monitor); eq(n43_logRows()[0].u_status, 'scheduled');
    var s2 = n43_native({ payload: r.data.payload }, { start: '2026-12-21 14:00:00' });
    ok(n43_sched().attach(x.d.batch, s2.sys_id, r.data.previousId).ok); eq(table('sysevent').length, 0, 'old event');
    table(SCHED).length = 0;
    var c = n43_sched().cancel(x.d.batch); ok(c.ok, c.error); eq(n43_logRows()[0].u_status, 'cancelled');
});
test('4.3 a scheduled row does not supersede an older one', function() {
    app('2.0.0');
    var a = row({ batch: 'b_a', status: 'failed', pid: 'f0000000000000000000000000000001', started: '2026-12-21 08:00:00' });
    row({ batch: 'b_b', status: 'scheduled', started: '2026-12-21 09:00:00' });
    eq(reverify('failed'), 1); eq(get(a).u_status, 'complete');
});

function scheduleTarget(state) {
    return function(req) {
        var q = {}; req.query.forEach(function(p) { q[p[0]] = p[1]; });
        var path = req.endpoint.replace(T_URL, '');
        if (path === '/api/sn_appclient/v1/appmanager/schedule') {
            if (q.action === 'create_schedule') {
                var body = JSON.parse(req.body), id = 'abc0000000000000000000000000000' + (state.created.length + 1);
                var utc = fromMs(toMs(body.start_time) - state.zoneMs);
                state.created.push({ id: id, sent: body.start_time, utc: utc, body: body });
                return { status: 200, body: J({ result: { start_time: utc, list_of_apps: [{ schedule_id: id }] } }) };
            }
            if (q.action === 'delete_schedule') { state.deleted.push(q.schedule_id); return { status: 200, body: J({ result: { success: true } }) }; }
            return { status: 200, body: J({ result: state.list }) };
        }
        if (path === '/api/now/table/sysevent') { return { status: 200, body: J({ result: state.events }) }; }
        if (path === '/api/now/table/sys_batch_install_plan') { return { status: 200, body: J({ result: state.plans }) }; }
        return fakeTarget(req);
    };
}
function remoteScheduled(state) {
    catalogFixture();
    var id = remoteTarget(scheduleTarget(state));
    var a = new NPUCatalog(new ctx.NPURemoteAdapter(id)).updatableApps().apps[0];
    var r = ajax('createBatch', { instance: id, apps: JSON.stringify([{ sysId: a.sysId }]), schedule_start: START, failure_strategy: 'stop' });
    ok(r.ok, r.error); return { id: id, data: r.data, appId: a.sysId };
}
function n43_remotePass(id) { return new NPUReconciler(new ctx.NPURemoteAdapter(id), { mods: {}, states: null }).runRemote(); }
function freshState() { return { zoneMs: 3600000, created: [], deleted: [], list: {}, events: [], plans: [] }; }

test('4.3 remote create: the time zone of the target is corrected once and checked', function() {
    var st = freshState(), x = remoteScheduled(st);
    eq(st.created.length, 2); eq(st.deleted.join(), st.created[0].id); eq(st.created[1].utc, START);
    eq(n43_logRows()[0].u_schedule, st.created[1].id); eq(x.data.confirmed, true); eq(n43_logRows()[0].u_target_instance, x.id);
});
test('4.3 remote monitor: waits, follows the copy, then takes the plan', function() {
    var st = freshState(); st.zoneMs = 0; var x = remoteScheduled(st), sid = st.created[0].id;
    var ver = n43_logRows()[0].u_target_version;
    st.list[x.appId] = { source_app_id: x.appId, schedule_id: sid, version: ver };
    n43_atTime('2026-12-21 11:59:00', function() { n43_remotePass(x.id); }); eq(n43_logRows()[0].u_status, 'scheduled');
    var copy = 'def00000000000000000000000000001';
    st.list[x.appId] = { source_app_id: x.appId, schedule_id: copy, version: ver };
    st.events = [{ sys_id: 'e0000000000000000000000000000001', state: 'ready', parm1: '', process_on: '2026-12-22 12:00:00' }];
    n43_atTime('2026-12-21 12:05:00', function() { n43_remotePass(x.id); }); eq(n43_logRows()[0].u_schedule, copy);
    var name = 'Now Plugin Updater ' + x.data.batch;
    st.plans = [{ sys_id: 'aaa00000000000000000000000000009', name: 'Rescheduled : ' + name, state: 'in_progress', sys_updated_on: '2026-12-22 12:00:30' }];
    n43_atTime('2026-12-22 12:01:00', function() { n43_remotePass(x.id); });
    eq(n43_logRows()[0].u_remote_plan, st.plans[0].sys_id); eq(n43_logRows()[0].u_status, 'installing');
});
test('4.3 remote: deleted before the time = cancelled; an instance with scheduled rows is not deletable', function() {
    var st = freshState(); st.zoneMs = 0; var x = remoteScheduled(st);
    ok(new ctx.NPUInstances().deleteProblem(x.id) !== '');
    ok(new NPUInstallLog().instancesToCheck(6).indexOf(x.id) >= 0);
    n43_atTime('2026-12-21 11:00:00', function() { n43_remotePass(x.id); });
    eq(n43_logRows()[0].u_status, 'cancelled');
});

test('4.3 a started scheduled row cannot be claimed by the browser', function() {
    var x = n43_attached(); put(PLAN, { name: x.d.payload.name, state: 'ready' });
    n43_atTime('2026-12-21 12:01:00', n43_monitor);
    eq(new NPUInstallLog().claimRow(n43_logRows()[0].sys_id).code, 'conflict');
});
test('4.3 remote reschedule: a failed delete leaves the schedule in place', function() {
    var st = freshState(); st.zoneMs = 0; var x = remoteScheduled(st), sent = st.created.length, sid = st.created[sent - 1].id;
    var P = ctx.NPURemoteAdapter.prototype, o = P.deleteSchedule;
    P.deleteSchedule = function() { throw new Error('delete refused'); };
    var r; try { r = ajax('rescheduleBatch', { instance: x.id, batch: x.data.batch, schedule_start: '2026-12-21 14:00:00', failure_strategy: 'stop' }); } finally { P.deleteSchedule = o; }
    ok(!r.ok); eq(n43_logRows()[0].u_schedule, sid); eq(table(BATCH)[0].u_schedule_start, START); eq(st.created.length, sent);
});

test('4.3 retired without a plan: the row fails with the reason of the item', function() {
    var x = n43_attached(); x.s.active = 'false'; table(ITEM)[0].failure_reason = 'Application version not available for installation';
    n43_atTime('2026-12-21 12:01:00', n43_monitor);
    eq(n43_logRows()[0].u_status, 'failed'); ok(n43_logRows()[0].u_error_message.indexOf('not available') > 0);
});

console.log('\n4.4 — scheduling UI support');
test('4.4 batch status carries the schedule id and UTC start only while rows are scheduled', function() {
    var x = n43_attached(), log = new NPUInstallLog();
    var st = log.batchStatus(x.d.batch, false, false, {}).data;
    eq(st.schedule.id, x.s.sys_id); eq(st.schedule.startUtc, START);
    n43_logRows()[0].u_status = 'cancelled';
    eq(log.batchStatus(x.d.batch, false, false, {}).data.schedule, undefined);
});
test('4.4 list: NPU schedules carry the start of the batch', function() {
    var x = n43_attached(); put(SCHED, { name: 'Foreign', active: 'true', start_time: '2026-12-22 09:00:00' });
    var out = n43_sched().list().data.schedules;
    var mine = out.filter(function(s) { return s.id === x.s.sys_id; })[0];
    eq(mine.batch, x.d.batch); eq(mine.startUtc, START);
    eq(out.filter(function(s) { return !s.batch; })[0].startUtc, '2026-12-22 09:00:00');
});
test('4.4 times: converts between UTC and the user time zone, refuses empty input', function() {
    var r = n43_sched().times(START, '').data; eq(r.utc, START);
    eq(n43_sched().times('', r.local).data.utc, START);
    eq(n43_sched().times('', '').code, 'bad_request');
});


console.log('\n4.5 — demo data (DD1-DD4)');
var BIP = 'sys_batch_install_plan', BII = 'sys_batch_install_item';
// Versioni con demo data: sys_app_version con source_app_id (il flag di DD1).
function n45_demo(appId, version) { return put('sys_app_version', { source_app_id: appId, version: version, demo_data: 'has_demo_data' }); }
function n45_apps() { storeFixture(); n45_demo(APP, '2.0.0'); n45_demo(APP2, '1.5.0'); }   // APP2: demo data solo su una versione vecchia
function n45_batch(apps, extra) { var p = { apps: JSON.stringify(apps) }; for (var k in (extra || {})) { p[k] = extra[k]; } return ajax('createBatch', p); }
function n45_claim(id, at) { var r = logRow(id); r.u_error_message = 'Launching: claimed by the browser at ' + (at || NOW) + ' UTC'; return r; }

test('4.5 updatableApps: hasDemoData only where the target version has demo data, local and remote', function() {
    n45_apps();
    var local = new NPUCatalog().updatableApps().apps, by = {};
    local.forEach(function(a) { by[a.sysId] = a.hasDemoData; });
    eq(by[APP], true, 'target 2.0.0 has demo data'); eq(by[APP2], false, 'only an older version has it');
    var remote = new NPUCatalog(new NPURemoteAdapter(remoteTarget())).updatableApps().apps, rb = {};
    remote.forEach(function(a) { rb[a.sysId] = a.hasDemoData; });
    eq(rb[APP], true, 'remote'); eq(rb[APP2], false, 'remote');
});
test('4.5 updatableApps: a failed demo data read turns every box off and says so', function() {
    n45_apps();
    var c = new NPUCatalog(); c.adapter.demoDataVersions = function() { throw new Error('boom'); };
    var r = c.updatableApps();
    ok(r.apps.length > 0); ok(r.apps.every(function(a) { return a.hasDemoData === false; })); ok(r.demoDataError, 'error reported');
});
test('4.5 createBatch: the flag is kept only where the platform has demo data; the local row gets the batch/install body', function() {
    n45_apps();
    var r = n45_batch([{ sysId: APP, loadDemoData: true }, { sysId: APP2, loadDemoData: true }]);
    ok(r.ok, r.error);
    var rows = {}; r.data.rows.forEach(function(x) { rows[x.sysId] = x; });
    eq(rows[APP].demo, true); eq(logRow(rows[APP].logSysId).u_load_demo_data, 'true');
    eq(rows[APP2].demo, false); eq(logRow(rows[APP2].logSysId).u_load_demo_data, 'false'); eq(r.data.demoDropped.join(), 'App 2');
    var b = rows[APP].body, p = b.packages[0];
    eq(b.packages.length, 1); eq(p.id, APP); eq(p.requested_version, '2.0.0'); eq(p.load_demo_data, true);
    ok(b.notes.indexOf('[npu:' + rows[APP].logSysId + ']') > 0, b.notes); eq(p.notes, b.notes);
    ok(!rows[APP2].hasOwnProperty('body'), 'no body without demo data');
    var plain = n45_batch([{ sysId: APP }]);
    eq(plain.code, 'conflict', 'already queued');
});
test('4.5 createBatch: demo data is refused in a fleet run, in a schedule, and when the flag cannot be checked', function() {
    n45_apps();
    eq(n45_batch([{ sysId: APP, loadDemoData: true }], { fleet_run: 'f_' + 'k12345678_abcdefgh_ab12' }).code, 'bad_request');
    eq(n45_batch([{ sysId: APP, loadDemoData: true }], { schedule_start: '2026-12-21 12:00:00', failure_strategy: 'stop' }).code, 'bad_request');
    eq(table(LOG).length, 0, 'nothing queued');
    var log = new NPUInstallLog(); log._catalog().adapter.demoDataVersions = function() { throw new Error('down'); };
    var r = log.createBatch([{ sysId: APP, loadDemoData: true }]);
    eq(r.ok, false); eq(table(LOG).length, 0);
    ok(n45_batch([{ sysId: APP, loadDemoData: 'true' }]).data.rows[0].demo === false, 'only a real true asks for demo data');
});
test('4.5 remote: the launch body carries load_demo_data of the row; no body is returned to the browser', function() {
    n45_apps();
    var t = installTarget();
    var r = ajax('createBatch', { instance: t.id, apps: JSON.stringify([{ sysId: APP, loadDemoData: true }]) });
    ok(r.ok, r.error); eq(r.data.rows[0].demo, true); ok(!r.data.rows[0].body, 'remote rows are launched by the server');
    // PLAN qui e' il nome della tabella (sezione 4.3): conta solo il corpo della POST.
    launch(t, r.data.rows[0].logSysId);
    eq(t.posts.length, 1); eq(t.posts[0].body.packages[0].load_demo_data, true);
});
test('4.5 attachPlan: only local demo rows; links the plan, clears the claim; another plan is a conflict', function() {
    n45_apps();
    var r = n45_batch([{ sysId: APP, loadDemoData: true }, { sysId: APP2 }]), rows = {};
    r.data.rows.forEach(function(x) { rows[x.sysId] = x.logSysId; });
    var PL = 'b1000000000000000000000000000001';
    eq(ajax('attachPlan', { log_sys_id: rows[APP2], plan_id: PL }).code, 'bad_request', 'not a demo row');
    eq(ajax('attachPlan', { log_sys_id: rows[APP], plan_id: 'x' }).code, 'bad_request');
    n45_claim(rows[APP]);
    var a = ajax('attachPlan', { log_sys_id: rows[APP], plan_id: PL });
    ok(a.ok, a.error); eq(logRow(rows[APP]).u_remote_plan, PL); eq(logRow(rows[APP]).u_error_message, ''); eq(logRow(rows[APP]).u_status, 'queued');
    ok(ajax('attachPlan', { log_sys_id: rows[APP], plan_id: PL }).ok, 'same plan again is fine');
    var c = ajax('attachPlan', { log_sys_id: rows[APP], plan_id: 'b1000000000000000000000000000002' });
    eq(c.code, 'conflict'); eq(c.data.reason, 'different plan');
});
test('4.5 local demo row: judged by the plan, complete only at the installed target version', function() {
    n45_apps();
    var id = n45_batch([{ sysId: APP, loadDemoData: true }]).data.rows[0].logSysId;
    var plan = put(BIP, { state: 'in_progress', notes: 'x' });
    n45_claim(id); ok(ajax('attachPlan', { log_sys_id: id, plan_id: plan.sys_id }).ok);
    new NPUReconciler().run('');
    eq(logRow(id).u_status, 'installing');
    plan.state = 'installed';
    new NPUReconciler().run('');
    eq(logRow(id).u_status, 'failed', 'plan installed but the version is still 1.0.0');
    reset(); n45_apps();
    id = n45_batch([{ sysId: APP, loadDemoData: true }]).data.rows[0].logSysId;
    plan = put(BIP, { state: 'installed', notes: 'x' }); n45_claim(id); ajax('attachPlan', { log_sys_id: id, plan_id: plan.sys_id });
    table('sys_store_app').forEach(function(a) { if (a.sys_id === APP) { a.version = '2.0.0'; } });
    new NPUReconciler().run('');
    eq(logRow(id).u_status, 'complete');
});
test('4.5 local demo row: the reason of a failed plan comes from its item', function() {
    n45_apps();
    var id = n45_batch([{ sysId: APP, loadDemoData: true }]).data.rows[0].logSysId;
    var plan = put(BIP, { state: 'failed', notes: 'x' });
    put(BII, { batch_install_plan: plan.sys_id, status_message: 'Package not found' });
    n45_claim(id); ajax('attachPlan', { log_sys_id: id, plan_id: plan.sys_id });
    new NPUReconciler().run('');
    eq(logRow(id).u_status, 'failed'); ok(logRow(id).u_error_message.indexOf('Package not found') >= 0, logRow(id).u_error_message);
});
test('4.9a local demo row: Cancel queued searches the plan of an expired claim before cancelling', function() {
    n45_apps();
    var d = n45_batch([{ sysId: APP, loadDemoData: true }]).data, id = d.rows[0].logSysId, batch = logRow(id).u_session_id;
    n45_claim(id);
    logRow(id).u_error_message = logRow(id).u_error_message.replace(/\d{4}-\d\d-\d\d/, '2000-01-01');
    var rec = new NPUReconciler(), seen = [];
    rec.adapter.findInstallPlan = function(m) { seen.push(m); return 'bbbb0000000000000000000000000d01'; };
    var r = rec.cancelRemaining(batch); ok(r.ok, r.error); eq(r.data.cancelled, 0); eq(r.data.alreadyQueued, 1);
    ok(seen[0].indexOf(id) >= 0, seen[0]); eq(logRow(id).u_status, 'queued'); eq(logRow(id).u_remote_plan, 'bbbb0000000000000000000000000d01');
});
test('4.5 lost response: findLaunch finds the plan by its marker; without a claim it does not search', function() {
    n45_apps();
    var id = n45_batch([{ sysId: APP, loadDemoData: true }]).data.rows[0].logSysId;
    eq(ajax('findLaunch', { log_sys_id: id }).data.unknown, true, 'not claimed');
    n45_claim(id);
    eq(ajax('findLaunch', { log_sys_id: id }).data.found, false, 'no plan yet');
    var plan = put(BIP, { state: 'ready', notes: 'Launched by admin via Now Plugin Updater [npu:' + id + ']' });
    var f = ajax('findLaunch', { log_sys_id: id });
    eq(f.data.found, true); eq(f.data.planId, plan.sys_id); eq(logRow(id).u_remote_plan, plan.sys_id);
});
test('4.5 monitor: an expired claim without plan is linked by the marker before it is judged', function() {
    n45_apps();
    var id = n45_batch([{ sysId: APP, loadDemoData: true }]).data.rows[0].logSysId;
    n45_claim(id, '2026-12-21 09:40:00');
    var plan = put(BIP, { state: 'in_progress', notes: '[npu:' + id + ']' });
    new NPUReconciler().run('');
    eq(logRow(id).u_remote_plan, plan.sys_id); eq(logRow(id).u_status, 'installing');
});
test('4.5 Monitor rows carry demo; the 4.5 failure reason exists', function() {
    n45_apps();
    var r = n45_batch([{ sysId: APP, loadDemoData: true }, { sysId: APP2 }]);
    var st = ajax('getBatchStatus', { batch: r.data.batch }), by = {};
    st.data.rows.forEach(function(x) { by[x.name] = x.demo; });
    eq(by['App 1'], true); eq(by['App 2'], false);
    var id = r.data.rows[0].logSysId; n45_claim(id);
    ok(ajax('failRow', { log_sys_id: id, reason: 'no_plan_id' }).ok);
    eq(logRow(id).u_error_message, 'The install was accepted but no install plan was returned, so it cannot be tracked.');
});

// ---- UI: lancio di una riga con demo data ----
function n45_launch(fetchImpl) {
    var sb = launchSandbox(fetchImpl);
    sb.item.demo = true;
    sb.item.body = { name: 'Now Plugin Updater: App 01', notes: 'n [npu:' + sb.item.logSysId + ']', packages: [{ id: sb.item.app.sysId, type: 'application', requested_version: '1.1.0', load_demo_data: true, notes: 'n' }] };
    return sb;
}
test('4.5 UI: a demo row is sent to batch/install with the server body and linked with attachPlan', function() {
    var sb = n45_launch(function() { return { status: 200, body: { result: { links: { results: { id: 'p1' }, progress: { id: 'w1' } } } } }; });
    sb.run();
    eq(sb.fetchCalls.length, 1); eq(sb.fetchCalls[0].url, '/api/sn_cicd/app/batch/install');
    eq(JSON.parse(sb.fetchCalls[0].body).packages[0].load_demo_data, true);
    eq(sb.calls('attachWorker'), 0); eq(sb.calls('attachPlan'), 1);
    var c = sb.ajaxCalls.filter(function(x) { return x.method === 'attachPlan'; })[0];
    eq(c.params.plan_id, 'p1');
    sb.answer('attachPlan', null, {}, { ok: true });
    eq(sb.L.triggered, 1); eq(sb.done(), 1);
});
test('4.5 UI: a plan already linked (different plan) counts as linked; a 200 without plan fails with no_plan_id', function() {
    var sb = n45_launch(function() { return { status: 200, body: { result: { links: { results: { id: 'p1' } } } } }; });
    sb.run();
    sb.answer('attachPlan', 'different plan', { reason: 'different plan' }, { ok: false, code: 'conflict' });
    eq(sb.L.triggered, 1);
    var sb2 = n45_launch(function() { return { status: 200, body: { result: { links: {} } } }; });
    sb2.run();
    eq(sb2.L.failed, 1);
    eq(sb2.ajaxCalls.filter(function(x) { return x.method === 'failRow'; })[0].params.reason, 'no_plan_id');
});
test('4.5 UI: a 400 on a demo row is not retried with an offering', function() {
    var sb = n45_launch(function() { return { status: 400, body: { error: { message: 'Offering required [off123]' } } }; });
    sb.run();
    eq(sb.fetchCalls.length, 1); eq(sb.L.failed, 1);
});
test('4.5 UI: the confirmation dialog turns scheduling off with demo data; the Select step has the demo column', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(code.indexOf("if(v.later && !nDemo){ Schedule.create(") > 0, 'a demo launch never goes to Schedule.create');
    ok(code.indexOf("(noLater?' disabled':'')") > 0, 'later radio disabled');
    ok(code.indexOf('class="check demo-cb"') > 0 && code.indexOf('id="sel-demoall"') > 0, 'demo boxes');
    ok(code.indexOf('if(!a.hasDemoData){ return') > 0, 'no box without demo data');
    // Il testo dei demo data e' dentro raw(): sommato fuori diventava "[object Object]" e tag escapati (visto offline).
    ok(code.indexOf("raw((S.ctx.id?h('<br/><br/>Remote instance:") > 0, 'remote and demo sentences inside one raw()');
});

console.log('\n4.7c — suite: overview, plan check, all or nothing, one POST per plan');
var S_CFG = 'dddd0000000000000000000000000001', S_CFG_OLD = 'dddd0000000000000000000000000002', S_CFG_PREV = 'dddd0000000000000000000000000003';
var S_ROOT = 'aaaa0000000000000000000000000c01', S_DEP = 'aaaa0000000000000000000000000c02', S_CUR = 'aaaa0000000000000000000000000c03',
    S_BLK = 'aaaa0000000000000000000000000c04', S_UNAV = 'aaaa0000000000000000000000000c05', S_OUT = 'aaaa0000000000000000000000000c06';
var S_PLAN = 'bbbb0000000000000000000000000c01', S_PROG = 'cccc0000000000000000000000000c09';
function suiteFixture() {
    put('sys_suite_config', { sys_id: S_CFG, name: 'Now assist', version: '30.10.1', compatible: 'true', installed: 'false' });
    put('sys_suite_config', { sys_id: S_CFG_PREV, name: 'Now assist', version: '30.9.0', compatible: 'true', installed: 'false' });
    put('sys_suite_config', { sys_id: S_CFG_OLD, name: 'Now assist', version: '28.5.1', compatible: 'false', installed: 'true' });
    [[S_ROOT, 'x_root', 'Root App', '1.0.0', '2.5.0'], [S_DEP, 'x_dep', 'Dep App', '1.0.0', '1.5.0'], [S_CUR, 'x_cur', 'Current App', '3.0.0', '3.0.0'],
     [S_BLK, 'x_blk', 'Blocked App', '1.0.0', '2.0.0'], [S_UNAV, 'x_unav', 'Unavailable App', '1.0.0', '1.0.0'], [S_OUT, 'x_out', 'Outside App', '1.0.0', '1.2.0']].forEach(function(a) {
        put('sys_store_app', { sys_id: a[0], scope: a[1], name: a[2], version: a[3], latest_version: a[4], active: 'true', hide_on_ui: 'false', update_available: 'true' });
    });
    [['x_root', '2.0.0'], ['x_dep', '1.5.0'], ['x_cur', '3.0.0'], ['x_blk', '2.0.0'], ['x_unav', '9.0.0'], ['x_gone', '1.0.0']].forEach(function(m) {
        put('sys_suite_config_app_version_m2m', { suite_config: S_CFG, app_scope: m[0], app_version: m[1] });
    });
    put('sys_suite_config_app_version_m2m', { suite_config: S_CFG_PREV, app_scope: 'x_root', app_version: '1.9.0' });
    [['x_root', '2.0.0', S_ROOT, ''], ['x_dep', '1.5.0', S_DEP, ''], ['x_blk', '2.0.0', S_BLK, 'true']].forEach(function(v) {
        put('sys_app_version', { scope: v[0], version: v[1], source_app_id: v[2], block_install: v[3], dependencies: 'x_dep:1.5.0,x_out:1.2.0' });
    });
}
function suiteRaw() {
    return { install_plan: { name: 'Suite Install for Root App 30.10.1', notes: 'gc_id:' + S_CFG, product_id: '',
        packages: [{ id: S_DEP, type: 'application', requested_version: '1.5.0', load_demo_data: false, notes: 'Dependency: Dep App' },
                   { id: S_ROOT, type: 'application', requested_version: '2.0.0', load_demo_data: false, notes: 'Parent Application: Root App' }] },
        dependencies: [{ scope: 'x_out', minVersion: '1.2.0', status_value: 'will_be_updated' }, { scope: 'x_dep', minVersion: '1.5.0', status_value: 'will_be_updated' },
                       { scope: 'x_cur', minVersion: '3.0.0', status_value: 'installed' }],
        siblings: [], conflicts: [] };
}
function suite(a) { return new ctx.NPUSuite(a); }
function suiteRows() { return table(LOG).filter(function(r) { return ('' + (r.u_dependency_snapshot || '')).indexOf('#pos') > 0; }).sort(function(x, y) { return JSON.parse(x.u_dependency_snapshot)['#pos'] - JSON.parse(y.u_dependency_snapshot)['#pos']; }); }
function localSuiteBatch() {
    var chk = suite().checkPlan(S_CFG, suiteRaw(), 'x_root');
    var res = suite().createSuiteBatch(S_CFG, 'x_root', suiteRaw(), chk.data.key);
    ok(res.ok, res.error);
    return res.data.batch;
}

test('4.7c overview: latest compatible config per name, installed one apart, member status from installed versions', function() {
    suiteFixture();
    var o = suite().overview(); ok(o.ok, o.error);
    eq(o.data.suites.length, 1);
    var s = o.data.suites[0];
    eq(s.configId, S_CFG, '30.10.1 above 30.9.0 (not text order)'); eq(s.installedVersion, '28.5.1');
    var st = {}; s.members.forEach(function(m) { st[m.scope] = m.status; });
    eq(Object.keys(st).sort().map(function(k) { return k + ':' + st[k]; }).join(','), 'x_blk:blocked,x_cur:current,x_dep:update,x_gone:notInstalled,x_root:update,x_unav:unavailable');
    eq(s.members[0].name, 'Blocked App', 'sorted by name');
    eq(JSON.stringify(s.counts), JSON.stringify({ update: 2, current: 1, notInstalled: 1, blocked: 1, unavailable: 1 }));
});
test('4.7c planFor local: the batch/dependencies body with suiteInfo, nothing posted by the server', function() {
    suiteFixture();
    var r = suite().planFor(S_CFG, 'x_root'); ok(r.ok, r.error);
    eq(r.data.local, true);
    eq(JSON.stringify(r.data.request), JSON.stringify({ dependencies: [{ scope: 'x_root', version: '2.0.0', dependencies: 'x_dep:1.5.0,x_out:1.2.0' }],
        suiteInfo: { selectedSuiteId: S_CFG, selectedAppId: S_ROOT } }));
    eq(r.data.endpoint, '/api/sn_appclient/v1/appmanager/batch/dependencies?targetRelease=false');
});
test('4.7c planFor refuses: bad ids, unknown or incompatible config, not a member, current, blocked', function() {
    suiteFixture();
    eq(suite().planFor('x', 'x_root').code, 'bad_request');
    eq(suite().planFor(S_CFG, 'x root;').code, 'bad_request');
    eq(suite().planFor('dddd00000000000000000000000000ff', 'x_root').code, 'not_found');
    eq(suite().planFor(S_CFG_OLD, 'x_root').code, 'bad_request');
    eq(suite().planFor(S_CFG, 'x_nope').error, 'The application is not part of this suite.');
    eq(suite().planFor(S_CFG, 'x_cur').error, 'The application is already at the suite version.');
    eq(suite().planFor(S_CFG, 'x_gone').error, 'The application is not installed.');
    eq(suite().planFor(S_CFG, 'x_unav').error, 'The suite version of the application is not available on this instance.');
    eq(suite().planFor(S_CFG, 'x_blk').code, 'conflict');
});
test('4.7c checkPlan: a valid plan keeps the platform order, lists the dependencies outside it, gives the key', function() {
    suiteFixture();
    var r = suite().checkPlan(S_CFG, { result: suiteRaw() }, 'x_root'); ok(r.ok, r.error);
    var d = r.data;
    eq(d.launchable, true, d.reasons.join(' ')); eq(d.reasons.length, 0);
    eq(d.packages.map(function(p) { return p.scope + ' ' + p.current + '>' + p.target; }).join(','), 'x_dep 1.0.0>1.5.0,x_root 1.0.0>2.0.0');
    eq(d.key, S_DEP + '@1.5.0,' + S_ROOT + '@2.0.0');
    eq(JSON.stringify(d.outside), JSON.stringify([{ scope: 'x_out', name: 'Outside App', current: '1.0.0', min: '1.2.0', status: 'will_be_updated' }]));
    eq(d.planName, 'Suite Install for Root App 30.10.1'); eq(d.suiteVersion, '30.10.1');
});
test('4.7c checkPlan: every rule blocks the plan with its reason', function() {
    var cases = [
        [function(x) { x.install_plan.notes = 'gc_id:' + S_CFG_PREV; }, 'does not belong to this suite version'],
        [function(x) { x.install_plan.packages = []; }, 'no applications to update'],
        [function(x) { for (var i = 0; i < 51; i++) { x.install_plan.packages.push({ id: S_DEP, type: 'application', requested_version: '1.5.0' }); } }, 'at most 50'],
        [function(x) { x.conflicts = [{ scope: 'x_dep' }]; }, '1 conflict'],
        [function(x) { x.install_plan.packages[0].load_demo_data = true; }, 'demo data'],
        [function(x) { x.install_plan.packages[0].id = S_OUT; x.install_plan.packages[0].requested_version = '1.2.0'; }, 'not part of this suite version'],
        [function(x) { x.install_plan.packages[0].requested_version = '1.6.0'; }, 'is not the suite version 1.5.0'],
        [function(x) { x.install_plan.packages[0].id = S_CUR; x.install_plan.packages[0].requested_version = '3.0.0'; }, 'already at 3.0.0'],
        [function(x) { x.install_plan.packages[0].id = S_BLK; x.install_plan.packages[0].requested_version = '2.0.0'; }, 'is blocked'],
        [function(x) { x.install_plan.packages[0].id = S_UNAV; x.install_plan.packages[0].requested_version = '9.0.0'; }, 'not available on the instance'],
        [function(x) { x.install_plan.packages.pop(); }, 'does not include the selected application'],
        [function(x) { x.install_plan.packages.push(x.install_plan.packages[0]); }, 'listed twice'],
        [function(x) { x.install_plan.packages[0].type = 'plugin'; }, 'not an application']
    ];
    cases.forEach(function(c) {
        reset(); suiteFixture();
        var raw = suiteRaw(); c[0](raw);
        var r = suite().checkPlan(S_CFG, raw, 'x_root'); ok(r.ok, r.error);
        eq(r.data.launchable, false, c[1]);
        ok(r.data.reasons.join(' ').indexOf(c[1]) >= 0, c[1] + ' in ' + r.data.reasons.join(' | '));
    });
    reset(); suiteFixture();
    eq(suite().checkPlan(S_CFG, { foo: 1 }, 'x_root').code, 'bad_request', 'no install_plan');
});
test('4.7c createSuiteBatch local: plan order, target from the plan (S), suite on the batch, snapshot keys', function() {
    suiteFixture();
    var b = localSuiteBatch(), rows = suiteRows();
    eq(rows.length, 2);
    eq(rows[0].u_store_app_id, S_DEP); eq(rows[1].u_store_app_id, S_ROOT);
    eq(rows[1].u_target_version, '2.0.0', 'plan version, not the Store latest 2.5.0'); eq(rows[1].u_previous_version, '1.0.0');
    var m0 = JSON.parse(rows[0].u_dependency_snapshot), m1 = JSON.parse(rows[1].u_dependency_snapshot);
    eq(m0['#plan'], 'Suite Install for Root App 30.10.1'); eq(m0['#note'], 'Dependency: Dep App'); ok(!m0.x_out, 'outside deps only on the root row');
    eq(m1.x_out, '1.0.0|1.2.0'); eq(m1['#pos'], 1);
    var br = table('u_plugin_updater_batch')[0];
    eq(br.u_batch_id, b); eq(br.u_suite_config, S_CFG); eq(br.u_suite_name, 'Now assist 30.10.1');
});
test('4.7c createSuiteBatch: a changed plan or a blocked plan creates nothing', function() {
    suiteFixture();
    var r = suite().createSuiteBatch(S_CFG, 'x_root', suiteRaw(), S_ROOT + '@2.0.0');
    eq(r.code, 'conflict'); eq(r.data.reason, 'plan changed'); eq(r.data.plan.packages.length, 2);
    var raw = suiteRaw(); raw.conflicts = ['x'];
    var r2 = suite().createSuiteBatch(S_CFG, 'x_root', raw, S_DEP + '@1.5.0,' + S_ROOT + '@2.0.0');
    eq(r2.code, 'conflict'); eq(r2.data.reason, 'blocked');
    eq(suite().createSuiteBatch(S_CFG, 'x_root', null, '').code, 'bad_request');
    eq(table(LOG).length, 0); eq(table('u_plugin_updater_batch').length, 0);
});
test('4.7c all or nothing (P): one package already queued elsewhere -> nothing queued, reason listed', function() {
    suiteFixture();
    put(LOG, { u_session_id: 'b_other', u_store_app_id: S_DEP, u_status: 'queued', u_started_at: NOW });
    var chk = suite().checkPlan(S_CFG, suiteRaw(), 'x_root');
    var r = suite().createSuiteBatch(S_CFG, 'x_root', suiteRaw(), chk.data.key);
    eq(r.code, 'conflict'); eq(r.error, 'The suite plan cannot be queued as a whole: nothing was queued.');
    eq(r.data.skipped.length, 1); eq(r.data.skipped[0].reason, 'already queued or installing');
    eq(table(LOG).length, 1); eq(table('u_plugin_updater_batch').length, 0);
});
test('4.7c createBatch with the suite option refuses demo data, fleet runs and schedules', function() {
    suiteFixture();
    var l = new NPUInstallLog(), apps = [{ sysId: S_ROOT, target: '2.0.0' }], o = { suite: { configId: S_CFG, name: 'S' } };
    eq(l.createBatch([{ sysId: S_ROOT, target: '2.0.0', loadDemoData: true }], '', null, o).error, 'Demo data cannot be loaded by a suite update.');
    eq(l.createBatch(apps, 'f_abcdef1', null, o).code, 'bad_request');
    eq(l.createBatch(apps, '', { start: '2026-12-22 10:00:00' }, o).code, 'bad_request');
    eq(l.createBatch(apps, '', null, { suite: { configId: 'x' } }).code, 'bad_request');
    eq(table(LOG).length, 0);
});
test('4.7c claimSuite local: all rows claimed, body = plan name, gc_id note first, marker, packages in order, no demo', function() {
    suiteFixture();
    var b = localSuiteBatch(), r = new NPUInstallLog().claimSuite(b); ok(r.ok, r.error);
    eq(r.data.claimed, 2);
    var body = r.data.body;
    eq(body.name, 'Suite Install for Root App 30.10.1');
    eq(body.notes.split('\n')[0], 'gc_id:' + S_CFG); ok(body.notes.indexOf('via Now Plugin Updater [npu:' + b + ']') > 0, body.notes);
    eq(JSON.stringify(body.packages), JSON.stringify([
        { id: S_DEP, type: 'application', requested_version: '1.5.0', load_demo_data: false, notes: 'Dependency: Dep App' },
        { id: S_ROOT, type: 'application', requested_version: '2.0.0', load_demo_data: false, notes: 'Parent Application: Root App' }]));
    suiteRows().forEach(function(x) { ok(x.u_error_message.indexOf('Launching: claimed') === 0, x.u_error_message); });
    eq(new NPUInstallLog().claimSuite(b).data.reason, 'already claimed');
});
test('4.7c a suite row is never launched alone: claimRow, findLaunch, attachPlan refuse it', function() {
    suiteFixture();
    localSuiteBatch();
    var l = new NPUInstallLog(), id = suiteRows()[0].sys_id;
    [l.claimRow(id), l.findLaunch(id), l.attachPlan(id, S_PLAN)].forEach(function(r) {
        eq(r.code, 'bad_request'); eq(r.error, 'This row is part of a suite update: it is launched only with the whole suite plan.');
    });
    eq(suiteRows()[0].u_error_message || '', '');
});
test('4.7c claimSuite: an app of the plan installed by another batch -> nothing claimed', function() {
    suiteFixture();
    var b = localSuiteBatch();
    put(LOG, { u_session_id: 'b_other', u_store_app_id: S_ROOT, u_status: 'installing', u_progress_id: 'f0000000000000000000000000000001', u_started_at: NOW });
    var r = new NPUInstallLog().claimSuite(b);
    eq(r.code, 'conflict'); eq(r.data.reason, 'already being installed');
    suiteRows().forEach(function(x) { eq(x.u_error_message || '', '', 'unclaimed'); });
});
test('4.7c attachSuitePlan and the local monitor: one plan, each row judged by its installed version', function() {
    suiteFixture();
    var b = localSuiteBatch(), l = new NPUInstallLog();
    l.claimSuite(b);
    var a = l.attachSuitePlan(b, S_PLAN); ok(a.ok, a.error); eq(a.data.attached, 2);
    eq(l.attachSuitePlan(b, 'bbbb0000000000000000000000000c02').data.reason, 'different plan');
    suiteRows().forEach(function(x) { eq(x.u_remote_plan, S_PLAN); eq(x.u_progress_id || '', ''); });
    put('sys_batch_install_plan', { sys_id: S_PLAN, state: 'partial_install' });
    table('sys_store_app').filter(function(x) { return x.sys_id === S_DEP; })[0].version = '1.5.0';
    qcReset();
    new NPUReconciler().run(b);
    eq(QC.by.sys_batch_install_plan, 1, 'plan state read once');
    var rows = suiteRows();
    eq(rows[0].u_status, 'complete'); eq(rows[1].u_status, 'failed');
    eq(table('u_plugin_updater_batch')[0].u_state, 'partial');
});
test('4.7c findSuiteLaunch and the local monitor: a lost answer is found by the batch marker, once per batch', function() {
    suiteFixture();
    var b = localSuiteBatch(), l = new NPUInstallLog();
    eq(l.findSuiteLaunch(b).data.unknown, true, 'not claimed: unknown');
    var body = l.claimSuite(b).data.body;
    eq(l.findSuiteLaunch(b).data.found, false);
    put('sys_batch_install_plan', { sys_id: S_PLAN, notes: body.notes, state: 'in_progress' });
    var f = l.findSuiteLaunch(b); eq(f.data.found, true); eq(f.data.planId, S_PLAN); eq(f.data.attached, 2);
    // Lo stesso dal monitor: claim scaduto, nessun piano sulle righe.
    reset(); suiteFixture();
    b = localSuiteBatch(); l = new NPUInstallLog();
    body = l.claimSuite(b).data.body;
    suiteRows().forEach(function(x) { x.u_error_message = 'Launching: claimed by the browser at 2026-12-21 09:00:00 UTC'; });
    put('sys_batch_install_plan', { sys_id: S_PLAN, notes: body.notes, state: 'in_progress' });
    qcReset();
    new NPUReconciler().run(b);
    suiteRows().forEach(function(x) { eq(x.u_remote_plan, S_PLAN); eq(x.u_status, 'installing'); });
});
test('4.7c batchStatus of a suite batch: suite named, dependencies outside the plan observed by version', function() {
    suiteFixture();
    var b = localSuiteBatch(), s = new NPUInstallLog().batchStatus(b); ok(s.ok, s.error);
    eq(JSON.stringify(s.data.suite), JSON.stringify({ configId: S_CFG, name: 'Now assist 30.10.1', notLaunched: true }));
    var root = s.data.rows.filter(function(r) { return r.latest === '2.0.0'; })[0];
    eq(root.deps.length, 1); eq(root.deps[0].scope, 'x_out'); eq(root.deps[0].status, 'queued'); eq(root.deps[0].name, 'Outside App');
    table('sys_store_app').filter(function(x) { return x.sys_id === S_OUT; })[0].version = '1.2.0';
    var s2 = new NPUInstallLog().batchStatus(b);
    eq(s2.data.rows.filter(function(r) { return r.latest === '2.0.0'; })[0].deps[0].status, 'complete');
    eq(s2.data.rows.filter(function(r) { return r.latest === '1.5.0'; })[0].deps.length, 0, 'no tree, no siblings as deps');
});

test('8 batchStatus of a local suite batch: rows with a running plan read installing (admin only, once)', function() {
    suiteFixture();
    var b = localSuiteBatch();
    put('sys_batch_install_plan', { sys_id: S_PLAN, state: 'in_progress' });
    table('u_plugin_updater_install_log').forEach(function(r) { r.u_remote_plan = S_PLAN; });
    var r = ajax('getBatchStatus', { batch: b }); ok(r.ok, r.error);
    eq(r.data.counts.installing, r.data.counts.total); eq(r.data.counts.queued, 0);
    eq(r.data.rows[0].status, 'installing');
    eq(new ctx.NPUReconciler().markPlansRunning(b), 0, 'already aligned');
});

// ---- remoto ----
function suiteTarget(opt) {
    opt = opt || {};
    var posts = [], plans = [];
    var id = remoteTarget(function(req) {
        if (req.method === 'POST' && req.endpoint.indexOf('/appmanager/batch/dependencies') > 0) {
            plans.push({ body: JSON.parse(req.body), query: req.query });
            return { status: 200, body: JSON.stringify({ result: opt.raw ? opt.raw() : suiteRaw() }) };
        }
        if (req.method === 'POST' && req.endpoint.indexOf('/api/sn_cicd/app/batch/install') > 0) {
            var body = JSON.parse(req.body);
            posts.push(body);
            if (opt.plan !== false) { put('sys_batch_install_plan', { sys_id: S_PLAN, notes: body.notes, state: 'pending' }); }
            if (opt.post) { return opt.post; }
            return { status: 200, body: JSON.stringify({ result: { links: { results: { id: S_PLAN }, progress: { id: S_PROG } }, status: '0' } }) };
        }
        return fakeTarget(req);
    });
    return { id: id, posts: posts, plans: plans };
}
function remoteSuiteBatch(t) {
    var p = ajax('getSuitePlan', { instance: t.id, config_id: S_CFG, app_scope: 'x_root' }); ok(p.ok, p.error);
    var r = ajax('createSuiteBatch', { instance: t.id, config_id: S_CFG, app_scope: 'x_root', confirm: p.data.key }); ok(r.ok, r.error);
    return r.data.batch;
}
test('4.7c remote getSuitePlan: batch/dependencies through the alias with targetRelease=false and suiteInfo', function() {
    suiteFixture();
    var t = suiteTarget(), p = ajax('getSuitePlan', { instance: t.id, config_id: S_CFG, app_scope: 'x_root' });
    ok(p.ok, p.error); eq(p.data.launchable, true); eq(p.data.packages.length, 2);
    eq(t.plans.length, 1); eq(JSON.stringify(t.plans[0].query), JSON.stringify([['targetRelease', 'false']]));
    eq(t.plans[0].body.suiteInfo.selectedSuiteId, S_CFG); eq(t.plans[0].body.dependencies[0].scope, 'x_root');
    ok(ajax('getSuites', { instance: t.id }).ok);
    eq(ajax('checkSuitePlan', { instance: t.id, config_id: S_CFG, app_scope: 'x_root', plan: '{}' }).code, 'bad_request', 'local only');
});
test('4.7c remote createSuiteBatch recomputes the plan on the server: a plan changed since it was shown is refused', function() {
    suiteFixture();
    var t = suiteTarget(), r = ajax('createSuiteBatch', { instance: t.id, config_id: S_CFG, app_scope: 'x_root', confirm: S_ROOT + '@2.0.0',
        plan: JSON.stringify(suiteRaw()) });
    eq(r.code, 'conflict'); eq(r.data.reason, 'plan changed'); eq(t.plans.length, 1, 'browser plan ignored, server asked');
    var b = remoteSuiteBatch(t);
    suiteRows().forEach(function(x) { eq(x.u_target_instance, t.id); eq(x.u_session_id, b); });
    eq(t.posts.length, 0, 'creating never launches');
});
test('4.7c launchSuite: ONE POST with every package, plan and progress on every row; a retry never posts again', function() {
    suiteFixture();
    var t = suiteTarget(), b = remoteSuiteBatch(t);
    var r = ajax('launchSuite', { instance: t.id, batch: b }); ok(r.ok, r.error);
    eq(r.data.planId, S_PLAN); eq(r.data.attached, 2); eq(t.posts.length, 1);
    eq(t.posts[0].packages.map(function(p) { return p.id; }).join(','), S_DEP + ',' + S_ROOT);
    eq(t.posts[0].notes.split('\n')[0], 'gc_id:' + S_CFG);
    suiteRows().forEach(function(x) { eq(x.u_remote_plan, S_PLAN); eq(x.u_progress_id, S_PROG); eq(x.u_status, 'queued'); });
    eq(ajax('launchSuite', { instance: t.id, batch: b }).data.reason, 'already launched'); eq(t.posts.length, 1);
    var row0 = suiteRows()[0];
    eq(ajax('launchRemote', { instance: t.id, log_sys_id: row0.sys_id }).code, 'bad_request');
    eq(ajax('launchSuite', { batch: b }).code, 'bad_request', 'no instance');
});
test('4.7c launchSuite rejected (400) or not sent: every row failed, one POST at most', function() {
    suiteFixture();
    var t = suiteTarget({ plan: false, post: { status: 400, body: '{"error":{"message":"bad"}}' } }), b = remoteSuiteBatch(t);
    var r = ajax('launchSuite', { instance: t.id, batch: b });
    eq(r.ok, false); eq(r.data.launched, false); eq(t.posts.length, 1);
    suiteRows().forEach(function(x) { eq(x.u_status, 'failed'); eq(x.u_error_message, 'The remote instance refused the install request (HTTP 400).'); });
});
test('4.7c launchSuite uncertain answer: the plan is found by the batch marker and linked to all rows, never re-posted', function() {
    suiteFixture();
    var t = suiteTarget({ post: { status: 0, err: 'Read timed out' } }), b = remoteSuiteBatch(t);
    var r = ajax('launchSuite', { instance: t.id, batch: b }); ok(r.ok, r.error);
    eq(r.data.recovered, true); eq(r.data.attached, 2); eq(t.posts.length, 1);
    reset(); suiteFixture();
    t = suiteTarget({ plan: false, post: { status: 0, err: 'Read timed out' } }); b = remoteSuiteBatch(t);
    var u = ajax('launchSuite', { instance: t.id, batch: b }); eq(u.data.unverified, true);
    suiteRows().forEach(function(x) { eq(x.u_status, 'queued'); ok(x.u_error_message.indexOf('Launching: claimed') === 0); });
    put('sys_batch_install_plan', { sys_id: S_PLAN, notes: t.posts[0].notes, state: 'pending' });
    var again = ajax('launchSuite', { instance: t.id, batch: b }); ok(again.ok, again.error); eq(again.data.recovered, true); eq(t.posts.length, 1);
});
test('4.7c launchSuite: an app of the plan claimed by another batch on the target -> all rows failed, no POST', function() {
    suiteFixture();
    var t = suiteTarget(), b = remoteSuiteBatch(t);
    put(LOG, { u_session_id: 'b_other', u_store_app_id: S_ROOT, u_status: 'queued', u_target_instance: t.id, u_started_at: NOW,
               u_error_message: 'Launching: claimed by the browser at ' + NOW + ' UTC' });
    var r = ajax('launchSuite', { instance: t.id, batch: b });
    eq(r.code, 'conflict'); eq(t.posts.length, 0);
    suiteRows().forEach(function(x) { eq(x.u_status, 'failed'); });
});
test('4.7c remote monitor: rows sharing one plan read its state and its message once, each judged by version', function() {
    suiteFixture();
    var t = suiteTarget(), b = remoteSuiteBatch(t);
    ajax('launchSuite', { instance: t.id, batch: b });
    table('sys_batch_install_plan')[0].state = 'failed';
    table('sys_store_app').filter(function(x) { return x.sys_id === S_DEP; })[0].version = '1.5.0';
    REST.calls = [];
    new NPUReconciler(new NPURemoteAdapter(t.id)).runRemote(b);
    var rows = suiteRows();
    eq(rows[0].u_status, 'complete'); eq(rows[1].u_status, 'failed');
    eq(REST.calls.filter(function(c) { return c.endpoint.indexOf('sys_batch_install_plan') > 0; }).length, 1, 'plan states read once');
    eq(REST.calls.filter(function(c) { return c.endpoint.indexOf('/batch/results/') > 0; }).length, 1, 'plan message read once');
});
test('4.7c remote monitor: stale claims of a suite batch are searched by the batch marker once', function() {
    suiteFixture();
    var t = suiteTarget({ plan: false, post: { status: 0, err: 'Read timed out' } }), b = remoteSuiteBatch(t);
    ajax('launchSuite', { instance: t.id, batch: b });
    suiteRows().forEach(function(x) { x.u_error_message = 'Launching: claimed by the browser at 2026-12-21 09:00:00 UTC'; });
    put('sys_batch_install_plan', { sys_id: S_PLAN, notes: t.posts[0].notes, state: 'in_progress' });
    REST.calls = [];
    new NPUReconciler(new NPURemoteAdapter(t.id)).runRemote(b);
    eq(REST.calls.filter(function(c) { return c.endpoint.indexOf('sys_batch_install_plan') > 0 && JSON.stringify(c.query).indexOf('notesLIKE') >= 0; }).length, 1, 'one search');
    suiteRows().forEach(function(x) { eq(x.u_remote_plan, S_PLAN); eq(x.u_status, 'installing'); });
});
test('4.7c façade: suite methods are admin only; local claim methods refuse an instance', function() {
    suiteFixture();
    HAS_ROLE = [];
    try { eq(ajax('getSuites', {}).code, 'forbidden'); } finally { HAS_ROLE = ['admin']; }
    var t = suiteTarget();
    ['claimSuite', 'attachSuitePlan', 'findSuiteLaunch', 'checkSuitePlan'].forEach(function(m) {
        eq(ajax(m, { instance: t.id, batch: 'b_x' }).error, 'Remote instances are not supported yet for this operation.', m);
    });
    var o = ajax('getSuites', {}); ok(o.ok, o.error); eq(o.data.suites[0].configId, S_CFG);
});

test('4.7d façade: no method reads a parameter that xmlhttp.do reserves (sysparm_scope, _name, _processor, _ck)', function() {
    var src = require('fs').readFileSync(__dirname + '/../src/script_include/PluginUpdaterAjax.js', 'utf8');
    var used = (src.match(/this\._p\('([a-z_]+)'\)/g) || []).map(function(x) { return x.replace(/^this\._p\('|'\)$/g, ''); });
    ok(used.length > 20, 'parameters found: ' + used.length);
    ['scope', 'name', 'processor', 'ck', 'want_session_messages'].forEach(function(r) { ok(used.indexOf(r) < 0, 'reserved parameter read: ' + r); });
    ok(used.indexOf('app_scope') >= 0, 'app_scope used');
});
console.log('\n4.8a — suite batches: not-launched flag, Cancel queued, rejection');
function notLaunched(batch, a) { return new ctx.NPUInstallLog(a).batchStatus(batch, false, false, {}).data.suite.notLaunched; }
function reconciler(a) { return new ctx.NPUReconciler(a); }
function expireClaims() { suiteRows().forEach(function(x) { x.u_error_message = x.u_error_message.replace(/\d{4}-\d\d-\d\d/, "2000-01-01"); }); }
test('4.8a notLaunched: true only while no row has a claim, a plan or a final state', function() {
    suiteFixture(); var b = localSuiteBatch();
    eq(notLaunched(b), true, 'created');
    new ctx.NPUInstallLog().claimSuite(b); eq(notLaunched(b), false, 'claimed');
    new ctx.NPUInstallLog().attachSuitePlan(b, S_PLAN); eq(notLaunched(b), false, 'launched: rows are still queued');
});
test('4.8a cancelRemaining on a never launched suite batch cancels every row; it cannot be claimed afterwards', function() {
    suiteFixture(); var b = localSuiteBatch();
    var r = reconciler().cancelRemaining(b); ok(r.ok, r.error); eq(r.data.cancelled, 2);
    suiteRows().forEach(function(x) { eq(x.u_status, 'cancelled'); });
    eq(notLaunched(b), false);
    eq(new ctx.NPUInstallLog().claimSuite(b).code, 'conflict');
});
test('4.8a cancelRemaining leaves suite rows being launched, and rows with a plan', function() {
    suiteFixture(); var b = localSuiteBatch();
    new ctx.NPUInstallLog().claimSuite(b);
    var r = reconciler().cancelRemaining(b); eq(r.data.launching, 2); eq(r.data.cancelled, 0);
    new ctx.NPUInstallLog().attachSuitePlan(b, S_PLAN);
    r = reconciler().cancelRemaining(b); eq(r.data.alreadyQueued, 2); eq(r.data.cancelled, 0);
    suiteRows().forEach(function(x) { eq(x.u_status, 'queued'); eq(x.u_remote_plan, S_PLAN); });
});
test('4.8a failRows on claimed suite rows (POST refused): every row failed with the reason, batch not launchable', function() {
    suiteFixture(); var b = localSuiteBatch();
    new ctx.NPUInstallLog().claimSuite(b);
    var ids = suiteRows().map(function(x) { return x.sys_id; }).join(',');
    var r = new ctx.NPUInstallLog().failRows(ids, 'http_rejected', ''); ok(r.ok, r.error); eq(r.data.failed, 2);
    suiteRows().forEach(function(x) { eq(x.u_status, 'failed'); eq(x.u_error_message, 'The platform rejected the install request.'); });
    eq(notLaunched(b), false);
});

test('4.9a cancelRemaining, expired suite claim with a platform plan: the plan is attached, nothing is cancelled', function() {
    suiteFixture(); var b = localSuiteBatch();
    new ctx.NPUInstallLog().claimSuite(b); expireClaims();
    var seen = [], rec = reconciler(); rec.adapter.findInstallPlan = function(m) { seen.push(m); return S_PLAN; };
    var r = rec.cancelRemaining(b); ok(r.ok, r.error); eq(r.data.cancelled, 0); eq(r.data.alreadyQueued, 2);
    eq(seen.length, 1, 'one search per batch'); ok(seen[0].indexOf(b) >= 0, seen[0]);
    suiteRows().forEach(function(x) { eq(x.u_status, 'queued'); eq(x.u_remote_plan, S_PLAN); });
});
test('4.9a cancelRemaining, expired suite claim: no plan cancels, a failed search leaves the rows', function() {
    suiteFixture(); var b = localSuiteBatch();
    new ctx.NPUInstallLog().claimSuite(b); expireClaims();
    var rec = reconciler(); rec.adapter.findInstallPlan = function() { throw new Error('read failed'); };
    var r = rec.cancelRemaining(b); eq(r.data.launching, 2); eq(r.data.cancelled, 0);
    rec.adapter.findInstallPlan = function() { return ''; };
    eq(rec.cancelRemaining(b).data.cancelled, 2);
});
test('4.9a Monitor: a row that turns final gets one full poll that refreshes its dependency rows', function() {
    var start = uiSrc.indexOf('    function pollMonitor(){'), end = uiSrc.indexOf('    function paintMonRefresh(){');
    ok(start > 0 && end > start, 'functions found');
    var sent = [], timers = [], drawn = [];
    var dep = function(st) { return [{ scope: 'x_dep', status: st }]; };
    var row = function(st, extra) { var r = { logSysId: 'l1', status: st }; for (var k in extra) { r[k] = extra[k]; } return r; };
    var answers = [
        { batch: 'b_1', status: 'running', rows: [row('installing', { deps: dep('queued') })] },
        { batch: 'b_1', status: 'complete', rows: [row('complete', { deps: [], depsOmitted: true })] },
        { batch: 'b_1', status: 'complete', rows: [row('complete', { deps: dep('complete') })] }
    ];
    var c = { S: { currentBatch: 'b_1' }, monitorActive: function() { return true; }, renderMonitorEmpty: function() {}, paintMonRefresh: function() {},
        loadBatchList: function() {}, monIsActive: function(d) { return d.status === 'running'; }, monDelay: function() { return 10000; }, $: fakeEl,
        renderMonitorIfChanged: function(d) { c.S.monData = d; drawn.push(d.rows[0].deps[0].status); },
        ajax: function(m, p, cb) { sent.push(p); cb(null, answers[sent.length - 1], { ok: true }); },
        setTimeout: function(fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; }, clearTimeout: function() {} };
    vm.runInNewContext(uiSrc.slice(start, end) + '\nthis.__p = pollMonitor;', c);
    c.__p(); timers.shift().fn();
    eq(sent[1].deps, 'active', 'automatic poll'); eq(drawn[1], 'queued', 'cached dependencies at first');
    eq(timers[0].ms, 1000, 'follow-up scheduled even if the batch is no longer active');
    timers.shift().fn();
    eq(sent[2].deps, undefined, 'full poll'); eq(drawn[2], 'complete'); eq(timers.length, 0, 'polling stops');
});

console.log('\n4.8a — UI: Suites tab with a fake server');
var SU_PLAN = { launchable: true, reasons: [], suiteName: 'Now assist', suiteVersion: '30.10.1', rootScope: 'x_root', key: 'a@1.5.0,b@2.0.0',
    packages: [{ scope: 'x_dep', name: 'Dep <b>', current: '1.0.0', target: '1.5.0' }, { scope: 'x_root', name: 'Root App', current: '1.0.0', target: '2.0.0' }],
    outside: [{ scope: 'x_out', name: 'Outside', current: '', min: '1.2.0', status: 'will_be_installed' }] };
var OKENV = { ok: true };
// server: { metodo: function(params) -> [err, data, env] }; net: function(url, n) -> { status, body } | 'lost'.
function pfStub(pf) {
    pf = pf || { checks: [], blocked: false, excluded: [] };
    return { fetch: function(apps, mode, cb) { cb(pf, ''); }, html: function() { return '<div id="npu-pf"></div>'; }, wire: function() {}, paint: function() {},
             blocked: function(p) { return !!(p && p.blocked); }, summaryHtml: function() { return ''; }, blockText: function() { return 'blocked'; } };
}
function suitesSandbox(server, net, opts) {
    opts = opts || {};
    function SP(state, val) { this.st = state; this.v = val; }
    SP.prototype.then = function(f, r) {
        var h = this.st === 'ok' ? f : r; if (!h) { return this; }
        try { var o = h(this.v); return (o instanceof SP) ? o : new SP('ok', o); } catch (e) { return new SP('err', e); }
    };
    SP.prototype['catch'] = function(r) { return this.then(null, r); };
    var els = {}, calls = [], posts = [], modals = [], opened = [], launching = [], H = uiHelpers();
    var ctx = {
        S: { ctx: { id: opts.instance || '', name: 'Remote', url: '' }, ctxGen: 0, info: {}, page: {}, pageSize: {}, launching: false, monData: null, currentBatch: '' },
        Render: { $: function(id) { if (id === 'modal-back') { return null; } return els[id] || (els[id] = fakeEl()); }, h: H.h, raw: H.raw,
                  plural: function(n, a, b) { return n + ' ' + (n === 1 ? a : b); }, announce: function() {}, verCell: function() { return ''; }, pagerHtml: function() { return ''; },
                  wirePager: function() {}, resetPage: function() {}, paginate: function(l) { return { rows: l }; }, confirmModal: function(o) { modals.push(o); } },
        Api: { ajax: function(method, params, cb) {
            calls.push({ method: method, params: params });
            var a = server[method] ? server[method](params) : [null, {}, OKENV];
            cb(a[0], a[1], a[2] === undefined ? OKENV : a[2]);
        } },
        Router: { showView: function() {}, activeView: function() { return 'suites'; } },
        Monitor: { openMonitor: function(b) { opened.push(b); }, startMonitorPolling: function() {} },
        Launch: { setLaunching: function(on) { ctx.S.launching = on; launching.push(on); } },
        Preflight: pfStub(opts.preflight),
        window: { g_ck: 't' }, setTimeout: function(fn, ms) { if (ms < 60000) { fn(); } return 1; }, clearTimeout: function() {},
        fetch: function(url, o) {
            posts.push({ url: url, body: o && o.body });
            var r = net(url, posts.length);
            if (r === 'lost') { return new SP('err', new Error('network')); }
            return new SP('ok', { type: 'basic', status: r.status, headers: { get: function() { return 'application/json'; } }, json: function() { return new SP('ok', r.body); } });
        }
    };
    vm.runInNewContext('var Suites;\n' + uiModule('Suites') + '\nthis.__s = Suites;', ctx);
    ctx.__s.init();
    var x = { s: ctx.__s, S: ctx.S, calls: calls, posts: posts, modals: modals, opened: opened, launching: launching,
        of: function(m) { return calls.filter(function(c) { return c.method === m; }); },
        installs: function() { return posts.filter(function(p) { return p.url === '/api/sn_cicd/app/batch/install'; }).length; },
        html: function() { return els['su-body'].innerHTML; },
        click: function(attrs) { els['su-body'].onclick({ target: { closest: function() { return { disabled: false, getAttribute: function(n) { return attrs[n]; } }; } } }); },
        review: function() { x.click({ 'data-su': 'open', 'data-id': S_CFG }); x.click({ 'data-su': 'review', 'data-scope': 'x_root' }); } };
    return x;
}
function suServer(extra) {
    var s = {
        getSuites: function() { return [null, { suites: [{ name: 'Now <assist>', configId: S_CFG, version: '30.10.1', installedVersion: '', counts: { update: 1, current: 0, notInstalled: 0, blocked: 0, unavailable: 0 },
            members: [{ scope: 'x_root', name: 'Root App', current: '1.0.0', target: '2.0.0', status: 'update' }] }] }]; },
        getSuitePlan: function() { return [null, { local: true, endpoint: '/api/sn_appclient/v1/appmanager/batch/dependencies?targetRelease=false', request: { q: 1 } }]; },
        checkSuitePlan: function() { return [null, SU_PLAN]; },
        createSuiteBatch: function() { return [null, { batch: 'b_1' }]; },
        claimSuite: function() { return [null, { claimed: 2, body: { name: 'n', notes: 'gc_id:x', packages: [] } }]; },
        attachSuitePlan: function() { return [null, { attached: 2, rows: 2 }]; },
        findSuiteLaunch: function() { return [null, { found: false }]; },
        getBatchStatus: function() { return [null, { rows: [{ logSysId: 'l1' }, { logSysId: 'l2' }] }]; }
    };
    for (var k in (extra || {})) { s[k] = extra[k]; }
    return s;
}
function suNet(install) {
    return function(url) { return url.indexOf('dependencies') > 0 ? { status: 200, body: { result: { install_plan: {} } } } : install; };
}
var INSTALL_OK = { status: 200, body: { result: { links: { results: { id: 'bbbb0000000000000000000000000c01' } } } } };
function opened(x) { x.s.load(); x.review(); return x; }
test('4.8a local: review, confirm, one install POST, plan attached, Monitor opened; names escaped', function() {
    var x = opened(suitesSandbox(suServer(), suNet(INSTALL_OK)));
    ok(x.html().indexOf('Now <assist>') < 0, 'escaped');
    var m = x.modals[0]; eq(m.noConfirm, false); ok(m.extraHtml.indexOf('Dep &lt;b&gt;') >= 0, m.extraHtml);
    ok(m.extraHtml.indexOf('new install') >= 0 && m.extraHtml.indexOf('not installed') >= 0);
    m.onConfirm();
    var c = x.of('createSuiteBatch')[0].params; eq(c.confirm, SU_PLAN.key); eq(c.config_id, S_CFG); eq(c.app_scope, 'x_root'); ok(c.plan);
    eq(x.installs(), 1); eq(x.of('attachSuitePlan')[0].params.plan_id, 'bbbb0000000000000000000000000c01');
    eq(x.of('findSuiteLaunch').length, 0); eq(x.opened.join(), 'b_1'); eq(x.launching.join(), 'true,true,false');
});
test('4.8a lost answer: the plan is searched up to 3 times, the POST is never repeated; found -> Monitor', function() {
    var x = opened(suitesSandbox(suServer(), suNet('lost'))); x.modals[0].onConfirm();
    eq(x.installs(), 1); eq(x.of('findSuiteLaunch').length, 3); eq(x.of('failRows').length, 0); eq(x.opened.length, 0);
    ok(x.html().indexOf('not sent again') >= 0, x.html()); eq(x.S.launching, false);
    var y = opened(suitesSandbox(suServer({ findSuiteLaunch: function() { return [null, { found: true }]; } }), suNet({ status: 500, body: {} })));
    y.modals[0].onConfirm(); eq(y.installs(), 1); eq(y.of('findSuiteLaunch').length, 1); eq(y.opened.join(), 'b_1');
});
test('4.8a refused POST (400): rows failed in one call, no retry, no search; session expired the same', function() {
    var x = opened(suitesSandbox(suServer(), suNet({ status: 400, body: { error: { message: 'bad <package>' } } }))); x.modals[0].onConfirm();
    eq(x.installs(), 1); eq(x.of('findSuiteLaunch').length, 0);
    var f = x.of('failRows')[0].params; eq(f.log_sys_ids, 'l1,l2'); eq(f.reason, 'http_rejected');
    ok(x.html().indexOf('bad &lt;package&gt;') >= 0, x.html()); eq(x.opened.length, 0);
    var y = opened(suitesSandbox(suServer(), suNet({ status: 401, body: {} }))); y.modals[0].onConfirm();
    eq(y.of('failRows')[0].params.reason, 'session_expired'); eq(y.installs(), 1);
});
test('4.8a claim refused or unanswered: nothing is posted', function() {
    var x = opened(suitesSandbox(suServer({ claimSuite: function() { return ['already claimed', null, { code: 'conflict' }]; } }), suNet(INSTALL_OK)));
    x.modals[0].onConfirm(); eq(x.installs(), 0); ok(x.html().indexOf('Not launched: already claimed') >= 0, x.html());
    var y = opened(suitesSandbox(suServer({ claimSuite: function() { return ['timeout', null, null]; } }), suNet(INSTALL_OK)));
    y.modals[0].onConfirm(); eq(y.installs(), 0); eq(y.S.launching, false);
});
test('4.8a remote: launchSuite once, no browser request; unverified is reported, not repeated', function() {
    var x = opened(suitesSandbox(suServer({ getSuitePlan: function() { return [null, SU_PLAN]; }, launchSuite: function() { return [null, { launched: true }]; } }), suNet(INSTALL_OK), { instance: 'i1' }));
    x.modals[0].onConfirm(); eq(x.posts.length, 0); eq(x.of('launchSuite').length, 1); eq(x.opened.join(), 'b_1');
    eq(x.of('createSuiteBatch')[0].params.plan, undefined);
    var y = opened(suitesSandbox(suServer({ getSuitePlan: function() { return [null, SU_PLAN]; }, launchSuite: function() { return ['it may have reached the instance', { unverified: true }, { code: 'error' }]; } }), suNet(INSTALL_OK), { instance: 'i1' }));
    y.modals[0].onConfirm(); eq(y.of('launchSuite').length, 1); eq(y.posts.length, 0); eq(y.opened.length, 0); ok(y.html().indexOf('may have reached') >= 0);
});
test('4.8a a plan that cannot be launched: reasons shown, no confirm button', function() {
    var x = opened(suitesSandbox(suServer({ checkSuitePlan: function() { return [null, { launchable: false, reasons: ['Blocked <x>.'], packages: [], outside: [], rootScope: 'x_root' }]; } }), suNet(INSTALL_OK)));
    eq(x.modals[0].noConfirm, true); ok(x.modals[0].extraHtml.indexOf('Blocked &lt;x&gt;.') >= 0); eq(x.of('createSuiteBatch').length, 0);
});
test('4.8a plan changed at creation: nothing launched, the new plan is read again for a new confirmation', function() {
    var x = opened(suitesSandbox(suServer({ createSuiteBatch: function() { return ['The suite plan changed', { reason: 'plan changed' }, { code: 'conflict' }]; } }), suNet(INSTALL_OK)));
    x.modals[0].onConfirm(); eq(x.installs(), 0); eq(x.modals.length, 2); eq(x.of('claimSuite').length, 0);
});
test('4.8a Monitor banner: launch offered only for a never launched batch; one POST from the Monitor', function() {
    var x = suitesSandbox(suServer(), suNet(INSTALL_OK));
    var b = x.s.bannerHtml({ suite: { name: 'Now <a>', notLaunched: true } }); ok(b.indexOf('mon-suite-launch') > 0); ok(b.indexOf('Now &lt;a&gt;') >= 0);
    ok(x.s.bannerHtml({ suite: { name: 'n', notLaunched: false } }).indexOf('mon-suite-launch') < 0); eq(x.s.bannerHtml({}), '');
    x.s.launchFromMonitor(); eq(x.modals.length, 0, 'no data, nothing');
    x.S.monData = { suite: { name: 'n', notLaunched: true }, counts: { total: 2 } }; x.S.currentBatch = 'b_9';
    x.s.launchFromMonitor(); x.modals[0].onConfirm();
    eq(x.of('claimSuite')[0].params.batch, 'b_9'); eq(x.installs(), 1); eq(x.S.launching, false); eq(x.S.monNotice, null);
});


// ============================================================================
console.log('\n5 — pre-flight (PF), relaunch failed (RF), viewer role (RO)');
// ============================================================================
var PF_A = 'aaaa0000000000000000000000000001', PF_B = 'aaaa0000000000000000000000000002';
// Adapter e moduli finti: ogni controllo si prova da solo, passando e fallendo.
function pfRun(o, apps, mode) {
    o = o || {};
    var props = o.props || {};
    var adapter = { kind: o.remote ? 'remote' : 'local', instanceId: o.remote ? 'iiii0000000000000000000000000001' : '',
        properties: function(names) { o.calls = (o.calls || 0) + 1; if (o.throwRemote) { var e = new Error('HTTP 401'); e.npuRemoteCode = 'unauthorized'; throw e; }
            var r = {}; names.forEach(function(n) { if (props.hasOwnProperty(n)) { r[n] = { value: props[n], updated: NOW }; } }); return r; },
        property: function(n, d) { return props.hasOwnProperty(n) ? props[n] : d; },
        storeAppsById: function(ids) { var r = {}; ids.forEach(function(i) { r[i] = { name: 'App ' + i.slice(-1), latestVersion: '2.0' }; }); return r; },
        currentAppName: function() { return 'Some App'; } };
    var shared = { mods: { queue: { health: function() { return o.queue || { status: 'healthy', waiting: 0 }; } },
        catalog: { inFlightApps: function() { return o.inFlight || []; }, demoDataSet: function() { return o.demo || {}; } } }, states: null };
    var saved = gs.getCurrentApplicationId;
    if (o.picker) { gs.getCurrentApplicationId = function() { return o.picker; }; }
    try { return new ctx.NPUPreflight(adapter, shared).run(apps || [], mode); }
    finally { gs.getCurrentApplicationId = saved; }
}
function pfCheck(r, id) { return r.checks.filter(function(c) { return c.id === id; })[0]; }
var PF_FRESH = { 'sn_appclient.apps_last_sync_time': fromMs(toMs(NOW) - 3600000) };
function pfProps(extra) { var p = JSON.parse(JSON.stringify(PF_FRESH)); for (var k in extra) { p[k] = extra[k]; } return p; }

test('5 PF all clear: every instance check ok, not blocked', function() {
    var r = pfRun({ props: pfProps({}) }, [{ sysId: PF_A, name: 'A' }]);
    eq(r.blocked, false); ['picker', 'store_download', 'queue', 'in_flight', 'sync_age'].forEach(function(id) { eq(pfCheck(r, id).level, 'ok', id); });
    ok(!pfCheck(r, 'remote'), 'no remote check locally'); ok(!pfCheck(r, 'demo_data'), 'no demo check without demo');
});
test('5 PF picker not on Global: block for install now and suite, warn for a schedule', function() {
    eq(pfCheck(pfRun({ props: pfProps({}), picker: 'bbbb0000000000000000000000000009' }, []), 'picker').level, 'block');
    eq(pfRun({ props: pfProps({}), picker: 'bbbb0000000000000000000000000009' }, [], 'suite').blocked, true);
    var s = pfRun({ props: pfProps({}), picker: 'bbbb0000000000000000000000000009' }, [], 'schedule');
    eq(pfCheck(s, 'picker').level, 'warn'); eq(s.blocked, false); ok(pfCheck(s, 'picker').message.indexOf('Some App') >= 0);
});
test('5 PF Store download disabled on either property: block, names the property', function() {
    var r = pfRun({ props: pfProps({ 'sn_appauthor.upload_base_url': 'https://disabled.service-now.com/' }) }, []);
    eq(pfCheck(r, 'store_download').level, 'block'); eq(r.blocked, true); ok(pfCheck(r, 'store_download').message.indexOf('sn_appauthor.upload_base_url') >= 0);
    eq(pfCheck(pfRun({ props: pfProps({ 'sn_appclient.upload_base_url': '' }) }, []), 'store_download').level, 'ok', 'empty value');
});
test('5 PF queue busy or blocked: block now, warn on a schedule; unavailable: warn', function() {
    eq(pfCheck(pfRun({ props: pfProps({}), queue: { status: 'busy', waiting: 2 } }, []), 'queue').level, 'block');
    eq(pfCheck(pfRun({ props: pfProps({}), queue: { status: 'blocked', waiting: 0 } }, []), 'queue').action, 'queue');
    eq(pfCheck(pfRun({ props: pfProps({}), queue: { status: 'busy', waiting: 0 } }, [], 'schedule'), 'queue').level, 'warn');
    var u = pfRun({ props: pfProps({}), queue: { status: 'unavailable', waiting: 0 } }, []); eq(pfCheck(u, 'queue').level, 'warn'); eq(u.blocked, false);
});
test('5 PF app installed outside NPU: excluded with the reason; all excluded or suite -> blocked', function() {
    var fl = [{ appId: PF_A, source: 'platform' }, { appId: PF_B, source: 'npu' }];
    var r = pfRun({ props: pfProps({}), inFlight: fl }, [{ sysId: PF_A, name: 'A' }, { sysId: PF_B, name: 'B' }]);
    eq(r.excluded.length, 1); eq(r.excluded[0].sysId, PF_A); eq(r.blocked, false); eq(pfCheck(r, 'in_flight').level, 'warn');
    eq(pfRun({ props: pfProps({}), inFlight: fl }, [{ sysId: PF_A, name: 'A' }]).blocked, true, 'only app excluded');
});
test('5 PF Store sync older than the limit: warn with Sync now; never synced: warn; limit 0 always warns', function() {
    var old = pfRun({ props: { 'sn_appclient.apps_last_sync_time': fromMs(toMs(NOW) - 30 * 3600000) } }, []);
    eq(pfCheck(old, 'sync_age').level, 'warn'); eq(pfCheck(old, 'sync_age').action, 'sync'); eq(old.blocked, false);
    eq(pfCheck(pfRun({ props: {} }, []), 'sync_age').level, 'warn');
    eq(pfCheck(pfRun({ props: pfProps({ 'npu.preflight.max_sync_age_hours': '0' }) }, []), 'sync_age').level, 'warn');
    eq(pfCheck(pfRun({ props: pfProps({ 'npu.preflight.max_sync_age_hours': '48' }) }, []), 'sync_age').level, 'ok');
});
test('5 PF demo data on a version without it: warn naming the app; with it: ok', function() {
    var r = pfRun({ props: pfProps({}) }, [{ sysId: PF_A, name: 'A', loadDemoData: true }]);
    eq(pfCheck(r, 'demo_data').level, 'warn'); ok(pfCheck(r, 'demo_data').message.indexOf('App 1') >= 0);
    var d = {}; d[PF_A + '@2.0'] = true;
    eq(pfCheck(pfRun({ props: pfProps({}), demo: d }, [{ sysId: PF_A, name: 'A', loadDemoData: true }]), 'demo_data').level, 'ok');
});
test('5 PF remote: last connection test decides; a failed remote read blocks once', function() {
    reset();
    put('u_plugin_updater_instance', { sys_id: 'iiii0000000000000000000000000001', u_name: 'Aus', u_last_test_status: 'failed', u_last_test_message: 'HTTP 401.' });
    var f = pfRun({ remote: true, props: pfProps({}) }, []); eq(pfCheck(f, 'remote').level, 'block'); eq(f.blocked, true); ok(!pfCheck(f, 'picker'), 'no picker remotely');
    table('u_plugin_updater_instance')[0].u_last_test_status = 'ok';
    var o = pfRun({ remote: true, props: pfProps({}) }, []); eq(pfCheck(o, 'remote').level, 'ok'); eq(o.blocked, false);
    var t = pfRun({ remote: true, throwRemote: true, props: pfProps({}) }, []);
    eq(t.checks.filter(function(c) { return c.id === 'remote' && c.level === 'block'; }).length, 1); eq(t.blocked, true);
    table('u_plugin_updater_instance')[0].u_last_test_status = '';
    eq(pfCheck(pfRun({ remote: true, props: pfProps({}) }, []), 'remote').level, 'warn', 'never tested');
});
test('5 PF remote: after the first remote block no other remote read starts (one row, no extra timeouts)', function() {
    reset();
    put('u_plugin_updater_instance', { sys_id: 'iiii0000000000000000000000000001', u_name: 'Aus', u_last_test_status: '', u_last_test_message: '' });
    var o1 = { remote: true, throwRemote: true, props: pfProps({}) }, t = pfRun(o1, [{ sysId: PF_A, name: 'A' }]);
    eq(o1.calls, 1, 'one remote read'); eq(t.checks.length, 2, JSON.stringify(t.checks)); eq(t.checks[1].id, 'remote'); eq(t.blocked, true);
    table('u_plugin_updater_instance')[0].u_last_test_status = 'failed';
    var o2 = { remote: true, throwRemote: true, props: pfProps({}) }, f = pfRun(o2, [{ sysId: PF_A, name: 'A' }]);
    eq(o2.calls || 0, 0, 'no remote read after a failed connection test'); eq(f.checks.length, 1); eq(f.checks[0].level, 'block');
});
test('5 RF relaunch of a batch without a batch record (legacy, or its insert failed): accepted, no link', function() {
    reset(); catalogFixture();
    var k = 'b_legacy0001_aaaaaaaa_0003';
    put(LOG, { u_session_id: k, u_status: 'failed', u_store_app_id: PF_A, u_app_name: 'A', u_app_scope: 'x_a' });
    var app0 = table('sys_store_app').filter(function(a) { return a.scope === 'x_a'; })[0];
    var r = ajax('createBatch', { apps: JSON.stringify([{ sysId: app0.sys_id, name: 'x_a' }]), relaunch_of: k });
    eq(r.ok, true, r.error); ok(!r.data.relaunchOf, 'no link');
    var b = table('u_plugin_updater_batch').filter(function(x) { return x.u_batch_id === r.data.batch; })[0];
    ok(!b.u_relaunch_of, 'u_relaunch_of empty');
    eq(ajax('createBatch', { instance: 'iiii0000000000000000000000000001', apps: JSON.stringify([{ sysId: app0.sys_id, name: 'x_a' }]), relaunch_of: k }).code !== 'ok', true, 'not from another instance');
});
test('5 PF compact result fits u_preflight (4000)', function() {
    var r = { checkedAt: NOW, mode: 'now', excluded: [], checks: [] };
    for (var i = 0; i < 40; i++) { r.checks.push({ id: 'c' + i, level: 'warn', message: new Array(400).join('x') }); }
    var c = new ctx.NPUPreflight(null, null).compact(r); ok(c.length <= 4000, 'length ' + c.length); eq(JSON.parse(c).truncated, true);
});
test('5 PF server re-check: createBatch refused with conflict and the pre-flight when Store downloads are disabled', function() {
    reset(); catalogFixture();
    put('sys_properties', { name: 'sn_appclient.upload_base_url', value: 'https://disabled.service-now.com' });
    var app0 = table('sys_store_app').filter(function(a) { return a.scope === 'x_a'; })[0];
    var r = ajax('createBatch', { apps: JSON.stringify([{ sysId: app0.sys_id, name: 'x_a' }]) });
    eq(r.code, 'conflict'); eq(r.data.preflight.blocked, true); ok(r.error.indexOf('pre-flight') >= 0);
    eq(table(LOG).length, 0, 'nothing queued');
});
test('5 PF getPreflight on a refused remote instance: ok answer with one blocking remote check', function() {
    reset();
    var r = ajax('getPreflight', { instance: 'ffff0000000000000000000000000009', mode: 'now' });
    eq(r.ok, true); eq(r.data.blocked, true); eq(r.data.checks[0].id, 'remote'); eq(r.data.checks[0].level, 'block');
});
test('5 RF createBatch with relaunch_of links the source batch and stores the pre-flight', function() {
    reset(); catalogFixture();
    put('u_plugin_updater_batch', { u_batch_id: 'b_src000001_aaaaaaaa_0001', u_state: 'failed' });
    var app0 = table('sys_store_app').filter(function(a) { return a.scope === 'x_a'; })[0];
    var r = ajax('createBatch', { apps: JSON.stringify([{ sysId: app0.sys_id, name: 'x_a' }]), relaunch_of: 'b_src000001_aaaaaaaa_0001' });
    eq(r.ok, true, r.error); eq(r.data.relaunchOf, 'b_src000001_aaaaaaaa_0001');
    var b = table('u_plugin_updater_batch').filter(function(x) { return x.u_batch_id === r.data.batch; })[0];
    eq(b.u_relaunch_of, table('u_plugin_updater_batch')[0].sys_id); ok(JSON.parse(b.u_preflight).checks.length >= 4, 'preflight stored');
    eq(ajax('createBatch', { apps: JSON.stringify([{ sysId: app0.sys_id, name: 'x_a' }]), relaunch_of: 'b_nothere_00000000_0000' }).code, 'bad_request');
    eq(ajax('createBatch', { apps: JSON.stringify([{ sysId: app0.sys_id, name: 'x_a' }]), relaunch_of: 'x; drop' }).code, 'bad_request');
});
test('5 RF relaunchCandidates: failed rows only, one per app, with the reason', function() {
    reset();
    var k = 'b_src000002_aaaaaaaa_0002';
    put(LOG, { u_session_id: k, u_status: 'failed', u_store_app_id: PF_A, u_app_name: 'A', u_app_scope: 'x_a', u_target_version: '2.0', u_error_message: 'Timed out' });
    put(LOG, { u_session_id: k, u_status: 'failed', u_store_app_id: PF_A, u_app_name: 'A', u_app_scope: 'x_a', u_target_version: '2.0', u_error_message: 'again' });
    put(LOG, { u_session_id: k, u_status: 'complete', u_store_app_id: PF_B, u_app_name: 'B', u_app_scope: 'x_b' });
    var r = ajax('relaunchCandidates', { batch: k });
    eq(r.ok, true, r.error); eq(r.data.apps.length, 1); eq(r.data.apps[0].sysId, PF_A); eq(r.data.apps[0].reason, 'Timed out'); ok(!r.data.suite);
});
test('5 RO viewer: every read method allowed, every other method forbidden; canWrite false; alias hidden', function() {
    reset();
    var f = Object.create(ctx.PluginUpdaterAjax.prototype);
    var methods = Object.keys(ctx.PluginUpdaterAjax.prototype).filter(function(m) {
        return typeof ctx.PluginUpdaterAjax.prototype[m] === 'function' && m.charAt(0) !== '_' && m !== 'initialize';
    });
    ok(methods.length >= 40, 'methods ' + methods.length);
    HAS_ROLE = ['npu_viewer'];
    try {
        methods.forEach(function(m) {
            var r = ajax(m, {});
            if (f.READ_METHODS.hasOwnProperty(m)) { ok(r.code !== 'forbidden', m + ' should be readable'); }
            else { eq(r.code, 'forbidden', m); }
            eq(r.canWrite, false, m + ' canWrite');
        });
        put('u_plugin_updater_instance', { u_name: 'Aus', u_url: 'https://x.service-now.com', u_active: 'true', u_alias: 'aaaa0000000000000000000000000077' });
        var li = ajax('listInstances', {}); eq(li.ok, true); ok(li.data.instances.length === 1 && !('alias' in li.data.instances[0]), 'alias stripped');
    } finally { HAS_ROLE = ['admin']; }
    eq(ajax('getHomeData', {}).canWrite, true, 'admin canWrite');
    HAS_ROLE = []; try { eq(ajax('getBatchStatus', { batch: 'b_1' }).code, 'forbidden', 'no role'); } finally { HAS_ROLE = ['admin']; }
});
test('5 RO viewer: Monitor lists and opens the batches of every user; admin keeps only its own', function() {
    reset();
    var other = 'uuuu0000000000000000000000000099';
    put('u_plugin_updater_batch', { u_batch_id: 'b_other00001_aaaaaaaa_0001', u_owner: other, u_started_on: NOW, u_total: '1', u_failed: '1' });
    put(LOG, { u_session_id: 'b_other00001_aaaaaaaa_0001', u_triggered_by: other, u_status: 'failed', sys_created_on: NOW });
    var adm = ajax('listBatches', {}), admL = ajax('getMyLatestBatch', {});
    HAS_ROLE = ['npu_viewer'];
    try {
        var v = ajax('listBatches', {}), vl = ajax('getMyLatestBatch', {});
        ok(JSON.stringify(v.data).indexOf('b_other00001_aaaaaaaa_0001') >= 0, 'viewer sees it: ' + JSON.stringify(v.data));
        eq(vl.data.batch, 'b_other00001_aaaaaaaa_0001');
    } finally { HAS_ROLE = ['admin']; }
    ok(JSON.stringify(adm.data).indexOf('b_other00001_aaaaaaaa_0001') < 0, 'admin list stays its own'); eq(admL.data.batch, '');
});
test('5 RO viewer: getBatchStatus ignores reconcile (no writes); admin keeps it', function() {
    reset();
    var seen = [], orig = ctx.NPUInstallLog.prototype.batchStatus;
    ctx.NPUInstallLog.prototype.batchStatus = function(b, rec) { seen.push(rec); return { ok: true, code: 'ok', error: '', data: {} }; };
    try {
        HAS_ROLE = ['npu_viewer']; ajax('getBatchStatus', { batch: 'b_1', reconcile: '1' });
        HAS_ROLE = ['admin']; ajax('getBatchStatus', { batch: 'b_1', reconcile: '1' });
    } finally { HAS_ROLE = ['admin']; ctx.NPUInstallLog.prototype.batchStatus = orig; }
    eq(seen.join(), 'false,true');
});


// ---- Fase 5: moduli UI Preflight e Relaunch, accesso in sola lettura ----
function pfUiSandbox(server) {
    var H = uiHelpers(), calls = [], modals = [], els = {}, views = [], wiz = [], su = [];
    var ctx = { S: { currentBatch: 'b_src', launching: false, canWrite: true },
        Render: { $: function(id) { return id === 'modal-back' ? null : (els[id] || (els[id] = fakeEl())); }, h: H.h, raw: H.raw,
                  confirmModal: function(o) { modals.push(o); }, closeModal: function() {} },
        Api: { ajax: function(m, p, cb) { calls.push({ method: m, params: p }); var a = (server[m] || function() { return [null, {}]; })(p); cb(a[0], a[1]); } },
        Router: { showView: function(v) { views.push(v); } }, Sync: { syncStore: function() {} }, Queue: { loadQueueHealth: function() {} }, Instances: { load: function() {} },
        Wizard: { startRelaunch: function(b, apps) { wiz.push({ batch: b, apps: apps }); } },
        Suites: { openForRelaunch: function(c, sc, b) { su.push([c, sc, b]); } }, document: { body: { contains: function() { return true; } } } };
    vm.runInNewContext('var Preflight, Relaunch;\n' + uiModule('Preflight') + '\n' + uiModule('Relaunch') + '\nthis.P = Preflight; this.R = Relaunch;', ctx);
    return { P: ctx.P, R: ctx.R, S: ctx.S, calls: calls, modals: modals, views: views, wiz: wiz, su: su };
}
var PF_UI = { checks: [{ id: 'queue', level: 'block', message: 'Queue <busy>', action: 'queue' }, { id: 'sync_age', level: 'warn', message: 'old', action: 'sync' },
                       { id: 'picker', level: 'ok', message: 'Global' }], blocked: true, excluded: [] };
test('5 PF UI: blocking check first, escaped, with its action; a schedule turns picker/queue blocks into warnings', function() {
    var x = pfUiSandbox({});
    var t = x.P.html(PF_UI, '', 'now');
    ok(t.indexOf('npu-pf-blocked') > 0 && t.indexOf('the launch is blocked') > 0, t);
    ok(t.indexOf('Queue &lt;busy&gt;') > 0 && t.indexOf('data-pf-act="queue"') > 0 && t.indexOf('data-pf-act="sync"') > 0, t);
    ok(t.indexOf('Queue &lt;busy&gt;') < t.indexOf('old') && t.indexOf('old') < t.indexOf('Global'), 'order block, warn, ok');
    eq(x.P.blocked(PF_UI, 'now'), true); eq(x.P.blocked(PF_UI, 'schedule'), false);
    ok(x.P.html(PF_UI, '', 'schedule').indexOf('passed') > 0);
    var store = { checks: [{ id: 'store_download', level: 'block', message: 'disabled' }], blocked: true, excluded: [] };
    eq(x.P.blocked(store, 'schedule'), true, 'a Store block stays in a schedule');
    eq(x.P.blocked({ checks: [{ id: 'in_flight', level: 'warn', message: 'x' }], blocked: true, excluded: [{}] }, 'schedule'), true, 'all apps excluded');
    ok(x.P.html(null, 'timeout', 'now').indexOf('could not be run (timeout)') > 0);
});
test('5 PF UI: fetch sends apps and mode; a failed call gives null and the error', function() {
    var got = null, x = pfUiSandbox({ getPreflight: function() { return ['down', null]; } });
    x.P.fetch([{ sysId: 'a' }], 'suite', function(pf, err) { got = [pf, err]; }, { instance: 'i1' });
    eq(x.calls[0].params.mode, 'suite'); eq(x.calls[0].params.instance, 'i1'); eq(JSON.parse(x.calls[0].params.apps)[0].sysId, 'a');
    eq(got[0], null); eq(got[1], 'down');
});
test('5 PF UI: the stored result is summarised in the Monitor', function() {
    var x = pfUiSandbox({});
    var t = x.P.summaryHtml({ mode: 'now', checks: [{ id: 'a', level: 'ok', message: 'm1' }, { id: 'b', level: 'warn', message: 'm<2>' }] });
    ok(t.indexOf('Pre-flight at creation: 1 passed, 1 warning') > 0 && t.indexOf('m&lt;2&gt;') > 0, t);
    eq(x.P.summaryHtml(null), '');
});
test('5 RF UI: banner only for an ended batch with failures, admin only; source link; routes to Wizard, Suites or a notice', function() {
    var x = pfUiSandbox({ relaunchCandidates: function(p) { return [null, { batch: p.batch, apps: [{ sysId: 'A', name: 'Alpha' }] }]; } });
    ok(x.R.bannerHtml({ counts: { failed: 2, complete: 1 } }).indexOf('id="mon-relaunch"') > 0);
    ok(x.R.bannerHtml({ counts: { failed: 2, installing: 1 } }).indexOf('mon-relaunch') < 0, 'still running');
    ok(x.R.bannerHtml({ counts: { failed: 0 } }).indexOf('mon-relaunch') < 0, 'nothing failed');
    x.S.canWrite = false; ok(x.R.bannerHtml({ counts: { failed: 1 } }).indexOf('mon-relaunch') < 0, 'viewer'); x.S.canWrite = true;
    ok(x.R.bannerHtml({ counts: {}, relaunchOf: 'b_<o>' }).indexOf('data-relaunch-src="b_&lt;o&gt;"') > 0);
    x.R.start(); eq(x.calls[0].params.batch, 'b_src'); eq(x.wiz[0].batch, 'b_src'); eq(x.wiz[0].apps[0].sysId, 'A');
    var y = pfUiSandbox({ relaunchCandidates: function() { return [null, { apps: [], suite: { configId: 'c1', rootScope: 'x_r' } }]; } });
    y.R.start(); eq(y.su[0].join(), 'c1,x_r,b_src'); eq(y.wiz.length, 0);
    var z = pfUiSandbox({ relaunchCandidates: function() { return [null, { apps: [] }]; } });
    z.R.start(); eq(z.modals.length, 1); eq(z.modals[0].noConfirm, true); eq(z.wiz.length, 0);
    var w = pfUiSandbox({ relaunchCandidates: function() { return ['boom', null]; } });
    w.R.start(); ok(w.modals[0].body.indexOf('boom') > 0);
});
test('5 RO UI: the Api reads canWrite from every answer and hides the write controls once', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/if\(typeof parsed\.canWrite==='boolean'\)\{ applyAccess\(parsed\.canWrite\); \}/.test(code));
    ['#tab-wizard', '#mon-cancel', '#mon-relaunch', '#qh-release', '#mx-update', '[data-su="review"]', '#home-sync'].forEach(function(c) { ok(code.indexOf("'" + c + "'") > 0, c); });
    var x = apiSandbox(); var r = null;
    x.ajax('getFleet', {}, function(e, d) { r = d; });
    x.sent[0].reply(JSON.stringify({ ok: true, code: 'ok', error: '', data: { a: 1 }, apiVersion: '2.0.1', canWrite: false }));
    eq(x.S.canWrite, false); eq(r.a, 1);
});
test('5 RO UI: every Add instance entry point is a hidden write control (Home, Fleet, Instances)', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    var wc = code.slice(code.indexOf('var WRITE_CONTROLS='), code.indexOf('];', code.indexOf('var WRITE_CONTROLS=')));
    ['#home-add', '#fleet-add', '#inst-add'].forEach(function(id) { ok(wc.indexOf("'" + id + "'") >= 0, id); });
    ok(/id="inst-add" href="\{\}-1"/.test(code), 'the Instances link has the id');
});
test('8 Guide: sections are in order', function() {
    var src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'ui_page', 'pgi_plugin_updater.xhtml'), 'utf8');
    var g = src.substring(src.indexOf('data-view="guide"'));
    var nums = (g.match(/<h3>(\d) &#183;/g) || []).map(function(x) { return x.charAt(4); }).join('');
    eq(nums, '12345678'); ok(g.indexOf('<h3>Overview</h3>') < g.indexOf('<h3>1 &#183;'));
});

test('8 Guide: covers pre-flight, relaunch and the viewer role', function() {
    var g = uiSrc.substring(uiSrc.indexOf('data-view="guide"'), uiSrc.indexOf('id="guide-foot"'));
    ok(g.indexOf('pre-flight checked') >= 0, 'pre-flight'); ok(g.indexOf('<strong>Relaunch failed</strong>') >= 0, 'relaunch');
    ok(g.indexOf('<code>npu_viewer</code>') >= 0, 'viewer'); ok(g.indexOf('restricted to the') < 0, 'no admin-only claim');
});

test('8 UX theme: the Polaris background decides; without it the system preference', function() {
    var src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'ui_page', 'pgi_plugin_updater.xhtml'), 'utf8');
    var isDark = eval('(' + src.match(/function isDarkTheme\(polarisBg, osDark\)\{[\s\S]*?\n  \}/)[0] + ')');
    eq(isDark('18,35,40', false), true); eq(isDark('255,255,255', true), false);
    eq(isDark('', true), true); eq(isDark('', false), false);
});

test('5 RF UI: Launch and Schedule send relaunch_of; a new Wizard entry drops it', function() {
    var code = uiSrc.slice(uiSrc.indexOf('<script>'));
    ok(/else if\(relaunchKeyFor\(apps\)\)\{ params\.relaunch_of=relaunchKeyFor\(apps\); \}/.test(code), 'launch');
    ok(/if\(relaunchKeyFor\(list\)\)\{ cp\.relaunch_of=relaunchKeyFor\(list\); \}/.test(code), 'schedule');
    // relaunchKeyFor: il batch di origine solo se il nuovo batch contiene almeno un'app fallita preselezionata
    var fn = code.slice(code.indexOf('function relaunchKeyFor'), code.indexOf('\n  }', code.indexOf('function relaunchKeyFor')) + 4);
    var c2 = { S: { relaunch: { batch: 'b_src', names: { a1: 'A' } } } };
    vm.runInNewContext(fn + '\nthis.k1 = relaunchKeyFor([{ sysId: "a2" }, { sysId: "a1" }]); this.k2 = relaunchKeyFor([{ sysId: "a2" }]); S.relaunch = null; this.k3 = relaunchKeyFor([{ sysId: "a1" }]);', c2);
    eq([c2.k1, c2.k2, c2.k3].join('|'), 'b_src||');
    ok(/if\(id!==open\)\{ relaunchOf=''; \}/.test(code) && /a==='back'\)\{ open=''; relaunchOf='';/.test(code), 'Suites: another suite or back drops the relaunch');
    ok(/S\.selected=\{\}; S\.demo=\{\}; S\.relaunch=null;/.test(code), 'startWizard');
    ok(/if\(relaunchOf\)\{ params\.relaunch_of=relaunchOf; \}/.test(code), 'suite');
});

console.log('2.0.1 — schedule remoto (difetti 1 e 4)');
function n201_remote(state, start) {
    catalogFixture();
    var id = remoteTarget(scheduleTarget(state));
    var a = new NPUCatalog(new ctx.NPURemoteAdapter(id)).updatableApps().apps[0];
    var r = ajax('createBatch', { instance: id, apps: JSON.stringify([{ sysId: a.sysId }]), schedule_start: start, failure_strategy: 'stop' });
    return { id: id, r: r };
}
function n201_noVersions(fn) {
    var P = ctx.NPURemoteAdapter.prototype, o = P.appVersions;
    P.appVersions = function() { throw new Error('read timeout'); };
    try { return fn(); } finally { P.appVersions = o; }
}
test('2.0.1 D1 remote create: no schedule is ever sent in the past (zone +1h, +14h, -8h, 0)', function() {
    [3600000, 14 * 3600000, -8 * 3600000, 0].forEach(function(z) {
        reset();
        var st = freshState(); st.zoneMs = z; var x = n201_remote(st, '2026-12-21 10:30:00');
        ok(x.r.ok, x.r.error);
        st.created.forEach(function(c) { ok(toMs(c.utc) > toMs(NOW), 'zone ' + z + ': sent ' + c.sent + ' stored in the past ' + c.utc); });
        eq(st.created[st.created.length - 1].utc, '2026-12-21 10:30:00', 'final, zone ' + z);
        eq(st.deleted.length, st.created.length - 1, 'probes deleted, zone ' + z);
    });
});
test('2.0.1 D1 remote create: more than 14 h away the requested time is sent at once', function() {
    var st = freshState(); st.zoneMs = 0; var x = n201_remote(st, '2026-12-23 10:00:00');
    ok(x.r.ok, x.r.error); eq(st.created.length, 1); eq(st.deleted.length, 0);
});
test('2.0.1 D1 remote create: a probe that cannot be deleted is kept on the batch and reported', function() {
    var st = freshState();
    var P = ctx.NPURemoteAdapter.prototype, o = P.deleteSchedule;
    P.deleteSchedule = function() { throw new Error('delete refused'); };
    var x; try { x = n201_remote(st, '2026-12-21 12:00:00'); } finally { P.deleteSchedule = o; }
    eq(x.r.ok, false); ok(x.r.error.indexOf('could not be deleted') >= 0, x.r.error);
    eq(n43_logRows()[0].u_schedule, st.created[0].id); eq(n43_logRows()[0].u_status, 'scheduled');
    eq(table(BATCH)[0].u_schedule_start, st.created[0].utc, 'the real time of the schedule is shown');
});
test('2.0.1 D1 remote create: answer lost on the probe, the schedule found on the target is removed', function() {
    var st = freshState();
    var P = ctx.NPURemoteAdapter.prototype, o = P.createSchedule;
    P.createSchedule = function(payload) {
        var made = o.call(this, payload), a = payload.list_of_apps[0];
        st.list[a.source_app_id] = { source_app_id: a.source_app_id, schedule_id: made.id, version: a.version };
        return { ok: false, unknown: true, error: 'timeout' };
    };
    var x; try { x = n201_remote(st, '2026-12-21 12:00:00'); } finally { P.createSchedule = o; }
    eq(x.r.ok, false); eq(st.deleted.join(), st.created[0].id); eq(n43_logRows()[0].u_status, 'failed');
});
test('2.0.1 D4 remote reschedule: a failed payload leaves the old schedule and its rows untouched', function() {
    var st = freshState(); st.zoneMs = 0; var x = remoteScheduled(st);
    var before = st.deleted.length, sid = n43_logRows()[0].u_schedule;
    var r = n201_noVersions(function() { return ajax('rescheduleBatch', { instance: x.id, batch: x.data.batch, schedule_start: '2026-12-21 14:00:00', failure_strategy: 'stop' }); });
    eq(r.ok, false); eq(st.deleted.length, before, 'nothing deleted');
    eq(n43_logRows()[0].u_schedule, sid); eq(table(BATCH)[0].u_schedule_start, START);
});
test('2.0.1 D4 remote create: a failed payload closes the rows at once with the reason', function() {
    var st = freshState();
    var x = n201_noVersions(function() { return n201_remote(st, '2026-12-21 12:00:00'); });
    eq(x.r.ok, false); eq(st.created.length, 0);
    eq(n43_logRows()[0].u_status, 'failed'); ok(n43_logRows()[0].u_error_message.indexOf('read timeout') >= 0);
});

console.log('2.0.1 — Cancel queued, motivo del piano, coda (difetti 5, 6, 7)');
var N201_CLAIM = 'Launching: claimed by the browser at 2026-12-21 09:30:00 UTC';
function n201_claimed() {
    app('1.0.0');
    return put(LOG, { u_session_id: 'b_c', u_store_app_id: APP, u_status: 'queued', u_target_version: '2.0.0',
        u_started_at: '2026-12-21 09:00:00', u_error_message: N201_CLAIM });
}
function n201_op() {
    return put('sys_execution_tracker', { state: '0', type: 'sys.applifecycle.operation', parent: '',
        detail_message: 'operation=app_install, app=' + APP + ', version=2.0.0', sys_created_on: '2026-12-21 09:30:05' });
}
test('2.0.1 D5 cancel queued: a claimed row whose install the platform has is linked, not cancelled', function() {
    var r = n201_claimed(), op = n201_op();
    var d = new NPUReconciler().cancelRemaining('b_c').data;
    eq(d.cancelled, 0); eq(d.alreadyQueued, 1); eq(get(r).u_status, 'queued'); eq(get(r).u_progress_id, op.sys_id);
});
test('2.0.1 D5 cancel queued: claim expired and no operation -> cancelled (control)', function() {
    var r = n201_claimed();
    var d = new NPUReconciler().cancelRemaining('b_c').data;
    eq(d.cancelled, 1); eq(get(r).u_status, 'cancelled');
});
test('2.0.1 D5 cancel queued: the operation belongs to a newer row of the app -> cancelled', function() {
    var r = n201_claimed(); n201_op();
    put(LOG, { u_session_id: 'b_n', u_store_app_id: APP, u_status: 'installing', u_started_at: '2026-12-21 09:30:01' });
    new NPUReconciler().cancelRemaining('b_c');
    eq(get(r).u_status, 'cancelled');
});
test('2.0.1 D5 cancel queued: operations not searchable -> left as launching', function() {
    var r = n201_claimed(), P = ctx.NPULocalAdapter.prototype, o = P.rootOperation;
    P.rootOperation = function() { return { available: false, id: '' }; };
    var d; try { d = new NPUReconciler().cancelRemaining('b_c').data; } finally { P.rootOperation = o; }
    eq(d.cancelled, 0); eq(d.launching, 1); eq(get(r).u_status, 'queued');
});
var N201_PLAN = 'dddd0000000000000000000000000001';
var N201_IDS = ['aaaa0000000000000000000000000001', 'aaaa0000000000000000000000000002', 'aaaa0000000000000000000000000003'];
function n201_plan(n) {
    put('sys_batch_install_plan', { sys_id: N201_PLAN, state: 'partial_install', notes: '' });
    N201_IDS.slice(0, n).forEach(function(a, i) {
        put('sys_store_app', { sys_id: a, version: '1.0.0' });
        put(LOG, { u_session_id: 'b_p', u_store_app_id: a, u_app_name: 'App ' + (i + 1), u_status: 'queued', u_target_version: '2.0.0',
            u_remote_plan: N201_PLAN, u_started_at: NOW });
    });
}
function n201_msgs() { return table(LOG).map(function(r) { return r.u_error_message.split(' — ')[1] || ''; }).join('|'); }
test('2.0.1 D6 shared plan: each failed row gets only its own reason', function() {
    n201_plan(3);
    put('sys_batch_install_item', { batch_install_plan: N201_PLAN, id: N201_IDS[0], status_message: 'App 1 installed' });
    put('sys_installation_schedule_item', { batch_install_plan: N201_PLAN, source_app_id: N201_IDS[1], failure_reason: 'missing entitlement' });
    new NPUReconciler().run('b_p');
    eq(n201_msgs(), 'App 1 installed|missing entitlement|');
});
test('2.0.1 D6 single-app plan: a reason from another item (a dependency) is still reported', function() {
    n201_plan(1);
    put('sys_batch_install_item', { batch_install_plan: N201_PLAN, id: 'ffff0000000000000000000000000001', status_message: 'dependency not valid' });
    new NPUReconciler().run('b_p');
    eq(n201_msgs(), 'dependency not valid');
});
test('2.0.1 D6 remote planMessage: matched on item_id, one read per plan', function() {
    var A = new ctx.NPURemoteAdapter('x'), reads = 0;
    A._call = function() { reads++; return { data: { result: { batch_items: [{ item_id: N201_IDS[1], status_message: 'second' }, { item_id: N201_IDS[0], status_message: 'first' }] } } }; };
    eq(A.planMessage(N201_PLAN, N201_IDS[0], true), 'first'); eq(A.planMessage(N201_PLAN, N201_IDS[1], true), 'second');
    eq(A.planMessage(N201_PLAN, N201_IDS[2], true), ''); eq(A.planMessage(N201_PLAN, N201_IDS[2], false), 'second'); eq(reads, 1);
});
test('2.0.1 D7 partial release: the tracker the app failed does not hide the retry', function() {
    var T = 'eeee0000000000000000000000000005', C = 'eeee0000000000000000000000000006', old = '2026-12-21 00:00:00';
    put('sys_execution_tracker', { sys_id: T, state: '1', type: 'sys.applifecycle.operation', parent: '', sys_updated_on: old, message: '' });
    put('sys_execution_tracker', { sys_id: C, state: '3', parent: T, sys_updated_on: NOW, message: 'Marked Failed by Now Plugin Updater (admin)' });
    put('sys_padlock', { lock_key: 'r*' + T, resource_type: 'x', resource_id: 'y', sys_created_on: old, sys_updated_on: old });
    var q = new NPUQueueHealth(), plan = q._releasePlan(T), card = q._qhLockOwners(true, 6).list[0];
    eq(plan.ok, true, plan.error); eq(card.stale, true, 'stale'); eq(card.releasable, true, 'releasable');
});

console.log('2.0.1 — interfaccia (difetti 2, 3, 8, 9)');
// Pagina finta: moduli veri della UI Page, GlideAjax e timer controllati dal test.
function n201_page(mods) {
    var els = {}, sent = [], timers = [];
    function el(id) {
        return els[id] || (els[id] = { style: {}, innerHTML: '', textContent: '', className: '', value: '', disabled: false,
            classList: { toggle: function() {}, contains: function() { return true; } }, setAttribute: function() {}, getAttribute: function() { return null; },
            querySelector: function() { return null; }, querySelectorAll: function() { return []; }, appendChild: function() {}, insertBefore: function() {}, contains: function() { return false; }, focus: function() {} });
    }
    var a = uiSrc.indexOf('  var S = {'), S = vm.runInNewContext(uiSrc.slice(a, uiSrc.indexOf('\n  };', a) + 5) + ';S');
    var c = { S: S, JSON: JSON, Date: Date, Math: Math, Object: Object, encodeURIComponent: encodeURIComponent, Intl: Intl, window: {},
        setTimeout: function(f, ms) { timers.push({ f: f, ms: ms, live: true }); return timers.length; }, clearTimeout: function(i) { if (timers[i - 1]) { timers[i - 1].live = false; } },
        document: { getElementById: el, querySelector: function() { return el('active-view'); }, querySelectorAll: function() { return []; }, body: { contains: function() { return true; } }, createElement: function() { return el('new'); } },
        GlideAjax: function() { var p = {}; this.addParam = function(k, v) { p[k] = v; }; this.getXMLAnswer = function(cb) { sent.push({ p: p, cb: cb, done: false }); }; },
        fetch: function() { return new Promise(function() {}); } };
    vm.createContext(c);
    vm.runInContext('var Render,Api,Router,Home,Sync,Wizard,Launch,Monitor,Queue,Guide,Context,Instances,Fleet,Matrix,FleetRun,Schedule,Suites,Preflight,Relaunch;', c);
    var k = uiSrc.indexOf('  function relaunchKeyFor'); vm.runInContext(uiSrc.slice(k, uiSrc.indexOf('\n  }\n', k) + 5), c);
    mods.forEach(function(m) { vm.runInContext(uiModule(m), c); });
    c.Render.announce = function() {};
    var page = { c: c, S: S, el: el, timers: timers,
        open: function(m) { return sent.filter(function(s) { return !s.done && s.p.sysparm_name === m; }); },
        // answer: oggetto envelope, oppure null = nessuna risposta (sessione scaduta, rete)
        reply: function(m, answer) {
            var s = page.open(m)[0]; if (!s) { throw new Error('no pending call ' + m); } s.done = true;
            s.cb(answer === null ? '' : JSON.stringify(answer));
        },
        fire: function(ms) { var t = timers.filter(function(x) { return x.live && x.ms === ms; })[0]; if (!t) { throw new Error('no timer ' + ms); } t.live = false; t.f(); } };
    return page;
}
function n201_ok(data) { return { ok: true, code: 'ok', error: '', data: data, apiVersion: '2.0.1', canWrite: true }; }
function n201_ko(error) { return { ok: false, code: 'error', error: error, data: null, apiVersion: '2.0.1', canWrite: true }; }

test('2.0.1 D2 context switch: refused while a schedule is being moved or cancelled', function() {
    var x = contextSandbox(); x.S.scheduleBusy = true;
    eq(x.c.switchTo({ id: 'i9', name: 'n', url: 'u' }), false); eq(x.S.ctx.id, ''); ok(x.c.blocker() !== '');
});

function n201_home() {
    var p = n201_page(['Render', 'Api', 'Wizard', 'Home']);
    p.c.Sync = { syncStore: function() {} }; p.c.Router = { activeView: function() { return 'home'; }, showView: function() {}, refresh: function() {} };
    p.c.Render.wireWizSort = function() {}; p.c.Render.wirePager = function() {};
    return p;
}
var N201_APPDATA = { apps: [{ sysId: 'a1', name: 'A', scope: 'sn_a', current: '1', latest: '2' }], inFlight: [], appsUpToDate: 10 };
var N201_BROKEN = { info: {}, appData: { apps: [], inFlight: [], appsUpToDate: 0 }, appsError: 'read failed', queueHealth: { status: 'healthy', waiting: 0 } };
test('2.0.1 D3 a failed app read keeps the previous list and the selection', function() {
    var p = n201_home(); p.S.appData = JSON.parse(JSON.stringify(N201_APPDATA)); p.S.selected = { a1: true };
    p.c.Home.loadHome(); p.reply('getHomeData', n201_ok(N201_BROKEN));
    eq(p.S.appData.apps.length, 1); eq(p.S.selected.a1, true); eq(p.S.appsFetchedAt, 0);
    p.c.Wizard.startWizard(); eq(p.open('getUpdatableApps').length, 1, 'the wizard reads again');
});
test('2.0.1 D3 a failed first read shows no count instead of zero, and no "up to date"', function() {
    var p = n201_home(); p.c.Home.loadHome(); p.reply('getHomeData', n201_ok(N201_BROKEN));
    var html = p.el('home-body').innerHTML;
    ok(html.indexOf('read failed') >= 0);
    ok(/Updates Available<\/div>\s*<div class="kpi-value">\u2014</.test(html) || /Updates Available<\/div><div class="kpi-value">\u2014</.test(html), 'count unavailable');
    p.c.Wizard.startWizard(); eq(p.open('getUpdatableApps').length, 1);
});

function n201_monitor() {
    var p = n201_page(['Render', 'Api', 'Monitor']);
    p.c.Router = { showView: function() {} }; p.c.Queue = { loadQueueHealth: function() {} }; p.c.Schedule = { loadList: function() {}, parseUtc: function() { return new Date(); } };
    return p;
}
test('2.0.1 D8 monitor: a first load that fails shows the error, not an endless spinner', function() {
    var p = n201_monitor(); p.c.Monitor.openMonitor('b1'); p.reply('getBatchStatus', n201_ko('boom'));
    var html = p.el('mon-body').innerHTML;
    ok(html.indexOf('boom') >= 0, html); ok(html.indexOf('spinner') < 0); p.fire(15000); eq(p.open('getBatchStatus').length, 1, 'still retrying');
});
test('2.0.1 D8 monitor: a failed latest-batch read is not "no batches"; reopening reads again', function() {
    var p = n201_monitor(); p.c.Monitor.openMonitor(''); p.reply('getMyLatestBatch', null);
    var html = p.el('mon-body').innerHTML;
    ok(html.indexOf('could not be read') >= 0, html); ok(html.indexOf('No install batches') < 0);
    p.c.Monitor.openMonitor(''); eq(p.open('getMyLatestBatch').length, 1);
});

function n201_launch() {
    var p = n201_page(['Render', 'Api', 'Launch']);
    p.c.Router = { showView: function() {} }; p.c.Wizard = { rowImpactList: function() { return []; }, updateSelCount: function() {}, selectedIds: function() { return []; } };
    p.c.Schedule = { title: function() {} }; p.c.Monitor = { selectMonBatch: function() {}, openMonitor: function() {} };
    var apps = [1, 2, 3, 4, 5].map(function(i) { return { sysId: 'a' + i, name: 'App' + i, scope: 's' + i, current: '1', latest: '2' }; });
    p.S.appData.apps = apps;
    p.c.Launch.startInstalls(apps.map(function(a) { return a.sysId; }), apps, {});
    p.reply('getMyLatestBatch', n201_ok({ batch: '' }));
    p.reply('createBatch', n201_ok({ batch: 'b1', rows: apps.map(function(a, i) { return { sysId: a.sysId, logSysId: 'l' + i, target: '2' }; }) }));
    return p;
}
test('2.0.1 D9 launch: no answer on claimRow is retried once, then the whole queue stops', function() {
    var p = n201_launch();
    p.reply('claimRow', null); p.fire(2000); p.reply('claimRow', null);
    eq(p.open('claimRow').length, 0); eq(p.open('failRow').length, 0);
    eq(p.S.launch.stopped, 'connection'); eq(p.S.launch.skipped, 5); eq(p.S.launching, false);
    ok(p.el('launch-body').innerHTML.indexOf('sign in again') >= 0);
});
test('2.0.1 D9 launch: a retry refused as already claimed closes the row as failed and goes on', function() {
    var p = n201_launch();
    p.reply('claimRow', null); p.fire(2000);
    p.reply('claimRow', { ok: false, code: 'conflict', error: 'claimed', data: { status: 'queued' }, apiVersion: '2.0.1' });
    eq(p.open('failRow').length, 1); p.reply('failRow', n201_ok({}));
    eq(p.open('claimRow').length, 1, 'next app'); eq(p.S.launch.stopped, '');
});

function n201_down(fn) {
    var P = ctx.NPURemoteAdapter.prototype, a = P.appVersions, i = P.installedVersions;
    P.appVersions = P.installedVersions = function() { throw new Error('read timeout'); };
    try { return fn(); } finally { P.appVersions = a; P.installedVersions = i; }
}
function n201_lost(st, listIt, fn) {
    var P = ctx.NPURemoteAdapter.prototype, o = P.createSchedule;
    P.createSchedule = function(payload) {
        var made = o.call(this, payload), a = payload.list_of_apps[0];
        if (listIt) { st.list[a.source_app_id] = { source_app_id: a.source_app_id, schedule_id: made.id, version: a.version }; }
        return { ok: false, unknown: true, error: 'timeout' };
    };
    try { return fn(); } finally { P.createSchedule = o; }
}
test('2.0.1 D4 remote create: target unreachable, rows are closed without reading it again', function() {
    var st = freshState();
    var x = n201_down(function() { return n201_remote(st, '2026-12-21 12:00:00'); });
    eq(x.r.ok, false); eq(n43_logRows()[0].u_status, 'failed'); ok(n43_logRows()[0].u_error_message.indexOf('read timeout') >= 0);
});
test('2.0.1 D1 remote create: a schedule that existed before is never deleted', function() {
    var st = freshState(); catalogFixture();
    var id = remoteTarget(scheduleTarget(st));
    var a = new NPUCatalog(new ctx.NPURemoteAdapter(id)).updatableApps().apps[0];
    var foreign = 'fff00000000000000000000000000001';
    st.list[a.sysId] = { source_app_id: a.sysId, schedule_id: foreign, version: a.latest };
    var r = n201_lost(st, false, function() { return ajax('createBatch', { instance: id, apps: JSON.stringify([{ sysId: a.sysId }]), schedule_start: '2026-12-21 12:00:00', failure_strategy: 'stop' }); });
    eq(st.deleted.indexOf(foreign), -1, 'foreign schedule kept'); eq(r.ok, false);
});
test('2.0.1 D1 remote create: answer lost and nothing to remove, the rows say a wrong schedule may exist', function() {
    var st = freshState();
    var x = n201_lost(st, false, function() { return n201_remote(st, '2026-12-21 12:00:00'); });
    eq(x.r.ok, false); eq(n43_logRows()[0].u_status, 'failed');
    ok(n43_logRows()[0].u_error_message.indexOf('Application Manager') >= 0, n43_logRows()[0].u_error_message);
});
test('2.0.1 D4 remote reschedule: an unreadable schedule list leaves the old schedule', function() {
    var st = freshState(); st.zoneMs = 0; var x = remoteScheduled(st), before = st.deleted.length, sid = n43_logRows()[0].u_schedule;
    var P = ctx.NPURemoteAdapter.prototype, o = P.scheduleList;
    P.scheduleList = function() { throw new Error('list unreadable'); };
    var r; try { r = ajax('rescheduleBatch', { instance: x.id, batch: x.data.batch, schedule_start: '2026-12-21 14:00:00', failure_strategy: 'stop' }); } finally { P.scheduleList = o; }
    eq(r.ok, false); eq(st.deleted.length, before); eq(n43_logRows()[0].u_schedule, sid);
});

console.log('\n' + (count - failures) + '/' + count + ' passed');
process.exit(failures ? 1 : 0);
