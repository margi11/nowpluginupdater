#!/usr/bin/env node
/*
 * Now Plugin Updater — controllo offline di un update set XML esportato (spec §12.2).
 * Autore: Gianmario Marongiu
 *
 * Uso:  node tools/lineage_check.js <release-precedente.xml> <nuovo.xml>
 *       es. node tools/lineage_check.js "Old Releases/NowPluginUpdater172.xml" .playwright-mcp/candidate/set08_probe.xml
 *
 * Controlli (esce con codice 1 se uno fallisce):
 *  1. Ogni voce ha remote_update_set valorizzato e update_set vuoto (altrimenti l'import dice Total 0).
 *  2. Nessuna voce di rumore della piattaforma (MetricBase, Task Filter, System Property, ECC Queue
 *     Authorization Policy) e nessuna voce sys_properties_*.
 *  3. Lineage: per ogni voce presente in entrambi i file, l'update_guid della release precedente sta
 *     nella update_guid_history della voce nuova, oppure c'e' un payload_hash in comune (la preview
 *     confronta coppie guid:hash, basta una corrispondenza: spec §12.2).
 *  4. Script Include, UI Page, Business Rule e job: il codice del payload e' uguale a src/ (lunghezza e SHA-256).
 *     Nessun oggetto della release precedente manca nella nuova.
 *  5. Ogni ACL ha almeno una riga ruolo (sys_security_acl_role) nello stesso set.
 *  6. Nessun record d'ambiente (alias, connessioni, credenziali, OAuth).
 *  7. Con --manifest: le voci sono esattamente i nomi elencati nel file.
 * Stampa solo nomi, conteggi e hash: il codice non passa dalla conversazione.
 */
'use strict';
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var ROOT = path.resolve(__dirname, '..');
var NOISE = { 'MetricBase Dashboard Stats': 1, 'Task Filter': 1, 'System Property': 1, 'ECC Queue Authorization Policy': 1 };

function unesc(s) {
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function tag(e, t) {
    var m = new RegExp('<' + t + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + t + '>').exec(e);
    return m ? m[1] : '';
}
function parse(file) {
    var s = fs.readFileSync(file, 'utf8');
    var out = [];
    var re = /<sys_update_xml[^>]*>([\s\S]*?)<\/sys_update_xml>/g, m;
    while ((m = re.exec(s))) {
        var e = m[1];
        out.push({
            name: tag(e, 'name'), type: tag(e, 'type'), target: tag(e, 'target_name'),
            guid: tag(e, 'update_guid'), hash: tag(e, 'payload_hash'), history: tag(e, 'update_guid_history'),
            remote: tag(e, 'remote_update_set'), updateSet: tag(e, 'update_set'), payload: tag(e, 'payload')
        });
    }
    return out;
}
// Contenuto di <script> (Script Include) o <html> (UI Page) del payload, che puo' essere in CDATA o con le entita'.
function code(payload, field) {
    var inner = unesc(payload);
    var m = new RegExp('<' + field + '>([\\s\\S]*?)</' + field + '>').exec(inner);
    if (!m) { return null; }
    var v = m[1];
    var c = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(v);
    return c ? c[1].replace(/\]\]\]\]><!\[CDATA\[>/g, ']]>') : unesc(v);
}
function sha(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }

// Record il cui codice ha nome file diverso dal target_name dell'update set.
var SRC_BY_NAME = {
    'Business Rule|NPU - Protect instance delete': 'business_rule/npu_protect_instance_delete.js',
    'Business Rule|NPU - Validate instance': 'business_rule/npu_validate_instance.js',
    'Scheduled Script Execution|Plugin Updater - Monitor Batches': 'scheduled_job/npu_monitor_batches.js',
    'Scheduled Script Execution|Plugin Updater - Fleet Snapshot': 'scheduled_job/npu_fleet_snapshot.js'
};
// Record d'ambiente: non devono mai entrare nella release.
var ENV = /^(sys_alias|sys_connection|http_connection|basic_auth_credentials|oauth_entity|oauth_2_0_credentials)_/;

var args = process.argv.slice(2), manifest = null;
var mi = args.indexOf('--manifest');
if (mi >= 0) {
    manifest = fs.readFileSync(path.resolve(args[mi + 1]), 'utf8').split('\n').filter(Boolean);
    args.splice(mi, 2);
}
if (args.length < 2) { console.error('usage: node tools/lineage_check.js <previous.xml> <new.xml> [--manifest <file>]'); process.exit(2); }
var prev = parse(path.resolve(args[0])), next = parse(path.resolve(args[1]));
var fails = 0;
function fail(m) { fails++; console.log('  FAIL ' + m); }
function ok(m) { console.log('  ok   ' + m); }

var types = {};
next.forEach(function(e) { types[e.type] = (types[e.type] || 0) + 1; });
console.log('entries: previous ' + prev.length + ', new ' + next.length + ' — ' +
    Object.keys(types).sort().map(function(t) { return t + '=' + types[t]; }).join(', '));

console.log('\n1. every entry is bound to the remote set');
var bad1 = next.filter(function(e) { return !e.remote || e.updateSet; });
bad1.length ? bad1.forEach(function(e) { fail(e.name + ' remote_update_set=' + (e.remote ? 'set' : 'EMPTY') + ' update_set=' + (e.updateSet ? 'NOT EMPTY' : 'empty')); })
            : ok(next.length + ' entries: remote_update_set set, update_set empty');

console.log('\n2. no platform noise');
var bad2 = next.filter(function(e) { return NOISE[e.type] || /^sys_properties_/.test(e.name); });
bad2.length ? bad2.forEach(function(e) { fail(e.type + ' | ' + e.target); }) : ok('none of ' + Object.keys(NOISE).join(', '));

console.log('\n3. lineage against the previous release');
var byName = {};
next.forEach(function(e) { byName[e.name] = e; });
var common = 0, inserted = 0;
prev.forEach(function(p) {
    var n = byName[p.name];
    if (!n) { return; }
    common++;
    var pairs = n.history.split(',').map(function(x) { return x.split(':'); });
    var byGuid = pairs.some(function(x) { return x[0] === p.guid; });
    var byHash = pairs.some(function(x) { return x[1] && x[1] === p.hash; }) || n.hash === p.hash;
    if (byGuid) { ok(p.type + ' | ' + p.target + ': guid in history'); }
    else if (byHash) { ok(p.type + ' | ' + p.target + ': payload_hash in history (guid missing)'); }
    else { fail(p.type + ' | ' + p.target + ': neither guid ' + p.guid + ' nor hash ' + p.hash + ' is in the history'); }
});
next.forEach(function(n) { if (!prev.some(function(p) { return p.name === n.name; })) { inserted++; } });
console.log('  objects in both: ' + common + ', only in the new one: ' + inserted +
    ', only in the previous one: ' + prev.filter(function(p) { return !byName[p.name]; }).length);

var lost = prev.filter(function(p) { return !byName[p.name]; });
lost.forEach(function(p) { fail('only in the previous release: ' + p.type + ' | ' + p.target); });

console.log('\n4. code equal to src/');
next.forEach(function(n) {
    var file, field;
    var mapped = SRC_BY_NAME[n.type + '|' + n.target];
    if (mapped) { file = path.join(ROOT, 'src', mapped); field = 'script'; }
    else if (n.type === 'Business Rule' || n.type === 'Scheduled Script Execution') { fail(n.type + ' | ' + n.target + ': not mapped to src/'); return; }
    else if (n.type === 'Script Include') { file = path.join(ROOT, 'src', 'script_include', n.target + '.js'); field = 'script'; }
    else if (n.type === 'UI Page') { file = path.join(ROOT, 'src', 'ui_page', n.target + '.xhtml'); field = 'html'; }
    else { return; }
    if (!fs.existsSync(file)) { fail(n.type + ' | ' + n.target + ': no file in src/'); return; }
    var c = code(n.payload, field), want = fs.readFileSync(file, 'utf8');
    if (c === null) { fail(n.target + ': no <' + field + '> in the payload'); }
    else if (c === want) { ok(n.target + ' len=' + c.length + ' sha=' + sha(c).substring(0, 8)); }
    else { fail(n.target + ': payload len=' + c.length + ' sha=' + sha(c).substring(0, 8) + ' but src len=' + want.length + ' sha=' + sha(want).substring(0, 8)); }
});

console.log('\n5. every ACL ships with at least one role');
var roled = {};
next.forEach(function(n) {
    if (n.name.indexOf('sys_security_acl_role_') === 0) { roled[tag(unesc(n.payload), 'sys_security_acl')] = true; }
});
// Per nome e non per tipo: l'export della 1.7.2 marca alcune ACL come "record".
var acls = next.filter(function(n) { return /^sys_security_acl_[0-9a-f]{32}$/.test(n.name); });
var bare = acls.filter(function(n) { return !roled[n.name.replace('sys_security_acl_', '')]; });
bare.length ? bare.forEach(function(n) { fail('ACL without role rows: ' + n.target); }) : ok(acls.length + ' ACLs, all with role rows');

console.log('\n6. no environment records');
var env = next.filter(function(n) { return ENV.test(n.name); });
env.length ? env.forEach(function(n) { fail(n.type + ' | ' + n.target); }) : ok('no alias, connection, credential or OAuth record');

if (manifest) {
    console.log('\n7. entries equal to the manifest');
    var missing = manifest.filter(function(x) { return !byName[x]; });
    var extra = next.filter(function(n) { return manifest.indexOf(n.name) < 0; });
    missing.forEach(function(x) { fail('missing: ' + x); });
    extra.forEach(function(n) { fail('not in the manifest: ' + n.name); });
    if (next.length !== manifest.length) { fail('entries ' + next.length + ', manifest ' + manifest.length); }
    else if (!missing.length && !extra.length) { ok(next.length + ' entries, same names as the manifest'); }
}

console.log('\n' + (fails ? fails + ' check(s) FAILED' : 'All checks passed'));
process.exit(fails ? 1 : 0);
