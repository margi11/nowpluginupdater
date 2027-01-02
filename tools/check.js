#!/usr/bin/env node
/*
 * Now Plugin Updater — controlli offline prima di ogni deploy (v2 spec AR6).
 * Autore: Gianmario Marongiu
 *
 * Uso:  node tools/check.js            (controlla tutto src/)
 *       node tools/check.js <file...>  (solo i file indicati)
 *
 * Controlli:
 *  1. Script server (src/script_include, src/business_rule, src/scheduled_job, src/fix_scripts): parse ES5 (vincolo Rhino),
 *     nessuna parola riservata ES3 come identificatore, chiave o proprieta'
 *     (lezione §15.20: node --check non la vede, Rhino rifiuta l'intero Script Include).
 *  2. UI Page (src/ui_page/*.xhtml): parse del JavaScript di ogni <script>;
 *     XML strict del documento con il contenuto dei <script> mascherato (lezione §15.16);
 *     nessuna classe .modal (collide con Polaris); nessun <!DOCTYPE>/<html>/<head>/<body>;
 *     nessun CDATA.
 *
 * Dipendenze: nessuna nel repo. Usa acorn dal Now SDK globale o da NPU_ACORN
 * (percorso del pacchetto acorn); xmllint (macOS/Linux) o python3 per l'XML.
 * Esce con codice 1 se un controllo fallisce.
 */
'use strict';
var fs = require('fs');
var path = require('path');
var cp = require('child_process');

var ROOT = path.resolve(__dirname, '..');

// ---- acorn -----------------------------------------------------------------
function loadAcorn() {
    var tries = [];
    if (process.env.NPU_ACORN) tries.push(process.env.NPU_ACORN);
    tries.push('acorn');
    try {
        var g = cp.execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        tries.push(path.join(g, '@servicenow/sdk/node_modules/acorn'));
        tries.push(path.join(g, 'acorn'));
    } catch (e) { /* npm assente: si prova il resto */ }
    for (var i = 0; i < tries.length; i++) {
        try { return require(tries[i]); } catch (e) { /* prossimo */ }
    }
    return null;
}
var acorn = loadAcorn();

// ---- parole riservate ES3 non piu' riservate in ES5 (Rhino le rifiuta) -----
var ES3_RESERVED = ['abstract', 'boolean', 'byte', 'char', 'class', 'const', 'debugger',
    'double', 'enum', 'export', 'extends', 'final', 'float', 'goto', 'implements', 'import',
    'int', 'interface', 'long', 'native', 'package', 'private', 'protected', 'public',
    'short', 'static', 'super', 'synchronized', 'throws', 'transient', 'volatile',
    // riservate in ogni versione: come chiave/proprieta' le rifiuta anche Rhino
    'break', 'case', 'catch', 'continue', 'default', 'delete', 'do', 'else', 'finally',
    'for', 'function', 'if', 'in', 'instanceof', 'new', 'return', 'switch', 'this',
    'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'true', 'false', 'null'];
var RESERVED = {};
ES3_RESERVED.forEach(function (w) { RESERVED[w] = true; });

var failures = 0;
function fail(file, line, msg) {
    failures++;
    console.log('  ✖ ' + path.relative(ROOT, file) + (line ? ':' + line : '') + '  ' + msg);
}

function lineOf(text, offset) {
    return text.slice(0, offset).split('\n').length;
}

// Visita generica dell'AST (senza acorn-walk).
function walk(node, fn) {
    if (!node || typeof node.type !== 'string') return;
    fn(node);
    for (var k in node) {
        if (k === 'loc' || k === 'start' || k === 'end') continue;
        var v = node[k];
        if (Array.isArray(v)) {
            for (var i = 0; i < v.length; i++) walk(v[i], fn);
        } else if (v && typeof v.type === 'string') {
            walk(v, fn);
        }
    }
}

function es3Check(file, src, ast, lineBase) {
    var seen = {};
    walk(ast, function (n) {
        // Basta l'Identifier: copre chiavi (Property.key), proprieta' (MemberExpression.property)
        // e nomi di variabile, perche' allowReserved li accetta tutti come Identifier.
        if (n.type !== 'Identifier' || !RESERVED.hasOwnProperty(n.name) || seen[n.start]) return;
        seen[n.start] = true;
        fail(file, lineBase + lineOf(src, n.start) - 1, 'ES3 reserved word "' + n.name + '" used as a name (Rhino rejects the whole script)');
    });
}

// ---- 1. Script server ---------------------------------------------------------
function checkServerScript(file) {
    var src = fs.readFileSync(file, 'utf8');
    if (!acorn) { fail(file, 0, 'acorn not found: set NPU_ACORN to an acorn package path'); return; }
    var ast;
    try {
        ast = acorn.parse(src, { ecmaVersion: 5, sourceType: 'script', allowReserved: true, allowReturnOutsideFunction: true });
    } catch (e) {
        fail(file, e.loc && e.loc.line, 'ES5 parse error: ' + e.message);
        return;
    }
    es3Check(file, src, ast, 1);
    if (/\bgs\.print\s*\(/.test(src) && file.indexOf('fix_scripts') < 0) {
        fail(file, lineOf(src, src.search(/\bgs\.print\s*\(/)), 'gs.print() in a non one-off script (use gs.info/warn/error)');
    }
}

// ---- 2. UI Page ---------------------------------------------------------------
function xmlWellFormed(xml) {
    // XML via stdin: nessun file temporaneo.
    function run(cmd, args) {
        var r = cp.spawnSync(cmd, args, { input: xml, encoding: 'utf8' });
        if (r.error && r.error.code === 'ENOENT') return undefined;
        return r.status === 0 ? null : ((r.stderr || '').trim() || cmd + ' error');
    }
    var res = run('xmllint', ['--noout', '-']);
    if (res === undefined) res = run('python3', ['-I', '-c', 'import sys,xml.dom.minidom;xml.dom.minidom.parseString(sys.stdin.buffer.read())']);
    if (res === undefined) return 'neither xmllint nor python3 available';
    return res;
}

// ---- 2b. UI Page: HTML solo con h() (AR3, 0.8a) --------------------------------
// Regole: (1) esc() si chiama solo dentro h(); (2) h(): primo argomento costante, tanti {} quanti sono i valori;
// (3) nessun template literal ne' ${ } (Jelly valuta ${...} nel documento); (4) innerHTML non si assegna con una
// concatenazione che contiene valori dinamici: si usa h().
function constStr(n) {
    if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
    if (n.type === 'BinaryExpression' && n.operator === '+') {
        var a = constStr(n.left), b = constStr(n.right);
        return (a === null || b === null) ? null : a + b;
    }
    return null;
}
function isStaticOperand(n) {
    if (n.type === 'Literal') return true;
    if (n.type === 'ConditionalExpression') return isStaticOperand(n.consequent) && isStaticOperand(n.alternate);
    if (n.type === 'BinaryExpression' && n.operator === '+') return isStaticOperand(n.left) && isStaticOperand(n.right);
    return false;
}
function uiHtmlRules(file, js, ast, base) {
    var fnStack = [];
    function at(n) { return base + lineOf(js, n.start) - 1; }
    function visit(n) {
        if (!n || typeof n.type !== 'string') return;
        var isFn = n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression';
        if (isFn) fnStack.push(n.id ? n.id.name : '');
        if (n.type === 'TemplateLiteral') fail(file, at(n), 'template literal (Jelly evaluates ${...} in the document; use h())');
        if (n.type === 'Literal' && typeof n.value === 'string' && n.value.indexOf('${') >= 0) fail(file, at(n), 'string containing "${" (Jelly would evaluate it)');
        if (n.type === 'CallExpression' && n.callee.type === 'Identifier') {
            if (n.callee.name === 'esc' && fnStack.indexOf('h') < 0) {
                fail(file, at(n), 'esc() outside the h() helper: build HTML with h(\'<td>{}</td>\', value) and raw(html) for safe fragments');
            }
            if (n.callee.name === 'h') {
                var t = n.arguments.length ? constStr(n.arguments[0]) : null;
                if (t === null) fail(file, at(n), 'h(): the first argument must be a constant string');
                else {
                    var holes = t.split('{}').length - 1;
                    if (holes !== n.arguments.length - 1) fail(file, at(n), 'h(): ' + holes + ' placeholder(s) {} but ' + (n.arguments.length - 1) + ' value(s)');
                }
            }
        }
        if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && !n.left.computed &&
            (n.left.property.name === 'innerHTML' || n.left.property.name === 'outerHTML')) {
            (function check(r) {
                if (r.type === 'ConditionalExpression') { check(r.consequent); check(r.alternate); return; }
                if (r.type === 'LogicalExpression') { check(r.left); check(r.right); return; }
                if (r.type === 'BinaryExpression' && r.operator === '+' && !isStaticOperand(r)) {
                    fail(file, at(r), 'innerHTML assigned a concatenation with dynamic values: build it with h()');
                }
            })(n.right);
        }
        for (var k in n) {
            if (k === 'loc' || k === 'start' || k === 'end') continue;
            var v = n[k];
            if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) visit(v[i]); }
            else if (v && typeof v.type === 'string') visit(v);
        }
        if (isFn) fnStack.pop();
    }
    visit(ast);
}

function checkUiPage(file) {
    var src = fs.readFileSync(file, 'utf8');
    var re = /<script>([\s\S]*?)<\/script>/g;
    var m, masked = '', last = 0, count = 0;
    while ((m = re.exec(src)) !== null) {
        count++;
        var bodyStart = m.index + '<script>'.length;
        var js = m[1];
        var base = lineOf(src, bodyStart);
        if (!acorn) {
            fail(file, 0, 'acorn not found: set NPU_ACORN to an acorn package path');
        } else {
            try {
                var uiAst = acorn.parse(js, { ecmaVersion: 2020, sourceType: 'script' });
                uiHtmlRules(file, js, uiAst, base);
            } catch (e) {
                fail(file, e.loc ? base + e.loc.line - 1 : base, 'JS parse error: ' + e.message);
            }
        }
        if (/<!\[CDATA\[/.test(js)) fail(file, base, 'CDATA inside <script> (breaks the Jelly field)');
        // Maschera mantenendo le righe, per numeri di riga utili negli errori XML.
        masked += src.slice(last, bodyStart) + js.replace(/[^\n]/g, '');
        last = bodyStart + js.length;
    }
    masked += src.slice(last);
    if (!count) fail(file, 0, 'no <script> block found');

    var err = xmlWellFormed(masked);
    if (err) fail(file, 0, 'strict XML (script masked) failed: ' + err);

    var mm = /\.modal(?![\w-])/.exec(src) || /class\s*=\s*["'](?:[^"']*\s)?modal(?:\s[^"']*)?["']/.exec(src);
    if (mm) fail(file, lineOf(src, mm.index), '"modal" class (hidden by the Polaris .modal{display:none} rule; use .npu-*)');
    var dm = /<!DOCTYPE|<html[\s>]|<head[\s>]|<body[\s>]/i.exec(masked);
    if (dm) fail(file, lineOf(masked, dm.index), 'full-document tag in a UI Page fragment');
}

// ---- main ---------------------------------------------------------------------
function listFiles(dir, ext) {
    var abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs).filter(function (f) { return f.slice(-ext.length) === ext; })
        .map(function (f) { return path.join(abs, f); });
}

var files = process.argv.slice(2).map(function (f) { return path.resolve(f); });
if (!files.length) {
    files = listFiles('src/script_include', '.js')
        .concat(listFiles('src/business_rule', '.js'))
        .concat(listFiles('src/scheduled_job', '.js'))
        .concat(listFiles('src/fix_scripts', '.js'))
        .concat(listFiles('src/ui_page', '.xhtml'));
}

files.forEach(function (f) {
    console.log('• ' + path.relative(ROOT, f));
    if (/\.xhtml$/.test(f)) checkUiPage(f);
    else checkServerScript(f);
});

if (failures) {
    console.log('\n' + failures + ' problem(s) found.');
    process.exit(1);
}
console.log('\nAll checks passed (' + files.length + ' files).');
