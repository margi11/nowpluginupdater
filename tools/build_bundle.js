#!/usr/bin/env node
/*
 * Now Plugin Updater — bundle di deploy (v2 spec AR6, percorso di deploy di §5.7).
 * Autore: Gianmario Marongiu
 *
 * Uso:  node tools/build_bundle.js <file...>
 *       es. node tools/build_bundle.js src/script_include/NPUReconciler.js src/ui_page/pgi_plugin_updater.xhtml
 *
 * Scrive .playwright-mcp/npu_bundle.json (ignorato da git):
 *   { "files": [ { "kind": "script_include"|"ui_page", "name", "length", "sha256", "content" } ] }
 * Il bundle si carica come allegato e lo script di deploy lo legge lato server
 * (GlideSysAttachment.getContentStream + GlideTextReader), scrive con GlideRecord
 * e confronta lunghezza e SHA-256 (GlideDigest) con i valori qui calcolati.
 * Stampa solo nomi, lunghezze e hash: il codice non passa dalla conversazione.
 */
'use strict';
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var ROOT = path.resolve(__dirname, '..');
var args = process.argv.slice(2);
if (!args.length) { console.error('usage: node tools/build_bundle.js <file...>'); process.exit(2); }

var files = args.map(function(a) {
    var abs = path.resolve(ROOT, a);
    var rel = path.relative(ROOT, abs);
    var kind = rel.indexOf('src/script_include/') === 0 ? 'script_include'
             : rel.indexOf('src/ui_page/') === 0 ? 'ui_page' : '';
    if (!kind) { console.error('not a deployable file: ' + rel); process.exit(2); }
    var content = fs.readFileSync(abs, 'utf8');
    return {
        kind: kind,
        name: path.basename(rel).replace(/\.(js|xhtml)$/, ''),
        length: content.length,
        sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
        content: content
    };
});

var out = path.join(ROOT, '.playwright-mcp', 'npu_bundle.json');
fs.writeFileSync(out, JSON.stringify({ built: new Date().toISOString(), files: files }));
files.forEach(function(f) { console.log(f.kind + '  ' + f.name + '  len=' + f.length + '  sha256=' + f.sha256); });
console.log('-> ' + path.relative(ROOT, out));
