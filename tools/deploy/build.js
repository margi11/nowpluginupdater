// Genera lo script server-side di deploy da un manifest (tools/deploy/<fase>.json) e dai sorgenti in src/.
// Uso: node tools/deploy/build.js <manifest.json> <dryrun|execute|verify> <out.js>
// Poi:  python3 -I tools/snexec.py <instance> <out.js> --reason npu:deploy
// Per ogni file: lunghezza + SHA-256 del sorgente e SHA-256 della versione baseRev (lo stato atteso sull'istanza).
'use strict';
var fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
var ROOT = path.resolve(__dirname, '..', '..');
var mf = process.argv[2], mode = process.argv[3], outFile = process.argv[4];
if (!mf || ['dryrun', 'execute', 'verify'].indexOf(mode) < 0 || !outFile) {
    console.error('usage: build.js <manifest.json> <dryrun|execute|verify> <out.js>'); process.exit(1);
}
function sha(c) { return crypto.createHash('sha256').update(c, 'utf8').digest('hex'); }
var M = JSON.parse(fs.readFileSync(mf, 'utf8'));
var dirty = cp.execFileSync('git', ['status', '--porcelain', '--', 'src'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (dirty && mode === 'execute') { console.error('src/ has uncommitted changes: commit first'); process.exit(1); }
var head = cp.execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
var files = M.files.map(function (f) {
    var c = fs.readFileSync(path.join(ROOT, f.file), 'utf8');
    var prev = f['new'] ? null : sha(cp.execFileSync('git', ['show', M.baseRev + ':' + f.file], { cwd: ROOT, encoding: 'utf8' }));
    return { table: f.table, name: f.name, field: f.field, isNew: !!f['new'], init: f.init || null,
        prev: prev, length: c.length, sha256: sha(c), content: mode === 'verify' ? null : c };
});
var tpl = fs.readFileSync(path.join(__dirname, 'deploy.tpl.js'), 'utf8');
var cfg = { mode: mode, instance: M.instance, tag: M.tag, updateSet: M.updateSet, description: M.description,
    rev: head + (dirty ? '+dirty' : ''), ops: M.ops || [] };
var out = tpl.replace('__CFG__', function () { return JSON.stringify(cfg); })
    .replace('__FILES__', function () { return JSON.stringify(files); });
fs.writeFileSync(outFile, out);
console.log(outFile, out.length, 'chars, rev', cfg.rev, 'files', files.length, 'ops', cfg.ops.length);
