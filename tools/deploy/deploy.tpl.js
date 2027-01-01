// NPU — deploy generico da manifest. ES5, scope global, eseguito con now-sdk exec (tools/snexec.py).
// Generato da tools/deploy/build.js: non modificare a mano.
// MODE dryrun: nessuna scrittura, stato di file e operazioni. execute: scrive dentro l'update set del manifest
// (creato, o ripreso se ha la stessa descrizione), poi ripristina l'update set corrente. verify: solo controlli.
var CFG = __CFG__;
var FILES = __FILES__;
(function () {
    var MODE = CFG.mode, out = [], dg = new GlideDigest();
    function log(s) { out.push(s); }
    function done() { gs.info(CFG.tag + ' ' + MODE + ' rev ' + CFG.rev + '\n' + out.join('\n')); }
    function sha(s) { return ('' + dg.getSHA256Hex(s)).toLowerCase(); }
    function count(table, q) { var ga = new GlideAggregate(table); ga.addEncodedQuery(q); ga.addAggregate('COUNT'); ga.query(); return ga.next() ? parseInt(ga.getAggregate('COUNT'), 10) : 0; }
    function one(table, q) { var g = new GlideRecord(table); g.addEncodedQuery(q); g.setLimit(2); g.query(); if (g.getRowCount() !== 1) { return g.getRowCount() ? 'many' : null; } g.next(); return g; }
    function roleId(name) { var r = one('sys_user_role', 'name=' + name); return (r && r !== 'many') ? r.getUniqueValue() : ''; }

    if ('' + gs.getProperty('instance_name') !== CFG.instance) { log('ABORT wrong instance'); return done(); }
    for (var f0 = 0; f0 < FILES.length; f0++) {
        var ff = FILES[f0];
        if (ff.content === null) { if (MODE !== 'verify') { log('ABORT file content missing'); return done(); } continue; }
        if (ff.content.length !== ff.length || sha(ff.content) !== ff.sha256) { log('ABORT embedded file corrupted: ' + ff.name); return done(); }
    }

    // ---- stato dei file
    function fileRec(F) { return one(F.table, 'name=' + F.name); }
    function fileState(F) {
        var g = fileRec(F);
        if (g === 'many') { return 'duplicate'; }
        if (!g) { return F.isNew ? 'absent (new)' : 'missing'; }
        var cur = sha('' + g.getValue(F.field));
        return cur === F.sha256 ? 'new' : (F.prev && cur === F.prev) ? 'previous' : 'other ' + cur.substring(0, 12);
    }

    // ---- operazioni: ognuna dice lo stato e sa applicarsi (idempotente)
    var OPS = {
        column: function (o) {
            var d = one('sys_dictionary', 'name=' + o.table + '^element=' + o.element);
            if (d === 'many') { return { state: 'duplicate' }; }
            if (d) { return { state: (d.getValue('internal_type') === o.type && parseInt(d.getValue('max_length'), 10) === o.max_length) ? 'done' : 'differs ' + d.getValue('internal_type') + '/' + d.getValue('max_length') }; }
            return { state: 'absent', apply: function () {
                var g = new GlideRecord('sys_dictionary'); g.initialize();
                g.setValue('name', o.table); g.setValue('element', o.element); g.setValue('internal_type', o.type);
                g.setValue('max_length', o.max_length); g.setValue('column_label', o.label); g.setValue('active', true);
                return g.insert();
            } };
        },
        property: function (o) {
            var p = one('sys_properties', 'name=' + o.name);
            if (p === 'many') { return { state: 'duplicate' }; }
            if (p) { return { state: p.getValue('value') === o.value ? 'done' : 'differs value=' + p.getValue('value') }; }
            return { state: 'absent', apply: function () {
                var g = new GlideRecord('sys_properties'); g.initialize();
                g.setValue('name', o.name); g.setValue('value', o.value); g.setValue('type', o.type); g.setValue('description', o.description);
                return g.insert();
            } };
        },
        role: function (o) {
            var r = one('sys_user_role', 'name=' + o.name);
            if (r === 'many') { return { state: 'duplicate' }; }
            if (r) { return { state: 'done' }; }
            return { state: 'absent', apply: function () {
                var g = new GlideRecord('sys_user_role'); g.initialize();
                g.setValue('name', o.name); g.setValue('description', o.description);
                return g.insert();
            } };
        },
        acl_role: function (o) {
            var a = new GlideRecord('sys_security_acl');
            if (!a.get(o.acl)) { return { state: 'ACL missing' }; }
            var rid = roleId(o.role);
            if (rid && count('sys_security_acl_role', 'sys_security_acl=' + o.acl + '^sys_user_role=' + rid)) { return { state: 'done' }; }
            return { state: 'absent' + (rid ? '' : ' (role not yet created)'), apply: function () {
                var g = new GlideRecord('sys_security_acl_role'); g.initialize();
                g.setValue('sys_security_acl', o.acl); g.setValue('sys_user_role', roleId(o.role));
                return g.insert();
            } };
        },
        acl: function (o) {
            var a = one('sys_security_acl', 'name=' + o.name + '^operation=' + o.operation + '^type=' + o.type);
            if (a === 'many') { return { state: 'duplicate' }; }
            if (a) {
                var miss = [];
                for (var i = 0; i < o.roles.length; i++) { if (!count('sys_security_acl_role', 'sys_security_acl=' + a.getUniqueValue() + '^sys_user_role.name=' + o.roles[i])) { miss.push(o.roles[i]); } }
                return { state: miss.length ? 'differs missing roles ' + miss.join(',') : 'done' };
            }
            return { state: 'absent', apply: function () {
                var g = new GlideRecord('sys_security_acl'); g.initialize();
                g.setValue('type', o.type); g.setValue('name', o.name); g.setValue('operation', o.operation);
                g.setValue('active', true); g.setValue('admin_overrides', true); g.setValue('description', o.description);
                var id = g.insert();
                if (!id) { return id; }
                for (var j = 0; j < o.roles.length; j++) {
                    var r = new GlideRecord('sys_security_acl_role'); r.initialize();
                    r.setValue('sys_security_acl', id); r.setValue('sys_user_role', roleId(o.roles[j]));
                    if (!r.insert()) { throw new Error('ACL role ' + o.roles[j] + ' not inserted'); }
                }
                return id;
            } };
        },
        set_field: function (o) {
            var g = new GlideRecord(o.table);
            if (!g.get(o.sys_id)) { return { state: 'record missing' }; }
            var cur = '' + g.getValue(o.field);
            if (cur === o.value) { return { state: 'done' }; }
            if (cur !== o.from) { return { state: 'differs ' + o.field + '=' + cur }; }
            return { state: 'absent', apply: function () { g.setValue(o.field, o.value); return g.update(); } };
        }
    };
    function opLabel(o) { return o.op + ' ' + (o.label || o.name || (o.table + '.' + o.element)); }

    if (MODE === 'verify') { return verify(); }

    // ---- dryrun / piano
    var clean = true;
    for (var k = 0; k < FILES.length; k++) {
        var st = fileState(FILES[k]);
        if (st !== 'previous' && st !== 'absent (new)' && st !== 'new') { clean = false; }
        log('file ' + FILES[k].table + ' ' + FILES[k].name + ': ' + st + ' -> len=' + FILES[k].length + ' sha=' + FILES[k].sha256.substring(0, 12));
    }
    for (var o1 = 0; o1 < CFG.ops.length; o1++) {
        var s1 = OPS[CFG.ops[o1].op](CFG.ops[o1]).state;
        if (s1 !== 'done' && s1.indexOf('absent') !== 0) { clean = false; }
        log('op ' + opLabel(CFG.ops[o1]) + ': ' + s1);
    }
    var us = one('sys_update_set', 'name=' + CFG.updateSet);
    var usState = !us ? 'absent' : us === 'many' ? 'duplicate' : (us.getValue('state') === 'in progress' && us.getValue('description') === CFG.description) ? 'resume ' + us.getUniqueValue() : 'foreign ' + us.getValue('state');
    if (usState !== 'absent' && usState.indexOf('resume') !== 0) { clean = false; }
    var active = count('u_plugin_updater_install_log', 'u_statusINqueued,installing,in_progress');
    log('update set "' + CFG.updateSet + '": ' + usState + '; active log rows=' + active + '; user=' + gs.getUserName() + ' app=' + gs.getCurrentApplicationId() + ' security_admin=' + gs.hasRole('security_admin'));
    if (active || '' + gs.getCurrentApplicationId() !== 'global') { clean = false; }
    log('plan: ' + (clean ? 'clean' : 'NOT clean: execute will refuse'));
    if (MODE !== 'execute') { return done(); }
    if (!clean) { log('ABORT not clean'); return done(); }

    // ---- execute
    var gus = new GlideUpdateSet(), prevSet = '' + gus.get(), usId;
    if (usState === 'absent') {
        var n = new GlideRecord('sys_update_set'); n.initialize();
        n.setValue('name', CFG.updateSet); n.setValue('application', 'global'); n.setValue('state', 'in progress'); n.setValue('description', CFG.description);
        usId = '' + n.insert();
        if (!usId || usId === 'null') { log('ABORT update set not created'); return done(); }
    } else { usId = us.getUniqueValue(); }
    gus.set(usId);
    if ('' + new GlideUpdateSet().get() !== usId) { log('ABORT could not make the update set current'); return done(); }
    log('update set ' + usId + ' current (previous ' + prevSet + ')');
    try {
        for (var o2 = 0; o2 < CFG.ops.length; o2++) {
            var O = CFG.ops[o2], r2 = OPS[O.op](O);
            if (!r2.apply) { log('skip ' + opLabel(O) + ': ' + r2.state); continue; }
            var id2 = r2.apply();
            log((id2 ? 'wrote ' : 'FAILED ') + opLabel(O) + ' ' + (id2 || ''));
        }
        for (var q = 0; q < FILES.length; q++) {
            var W = FILES[q], g = fileRec(W);
            if (g === 'many') { log('FAILED file ' + W.name + ' duplicate'); continue; }
            if (g && sha('' + g.getValue(W.field)) === W.sha256) { log('skip file ' + W.name + ' already new'); continue; }
            if (!g) {
                g = new GlideRecord(W.table); g.initialize(); g.setValue('name', W.name);
                for (var key in W.init) { if (W.init.hasOwnProperty(key)) { g.setValue(key, W.init[key]); } }
                g.setValue(W.field, W.content);
                log((g.insert() ? 'inserted ' : 'FAILED insert ') + W.table + ' ' + W.name);
            } else {
                g.setValue(W.field, W.content);
                log((g.update() ? 'updated ' : 'FAILED update ') + W.table + ' ' + W.name);
            }
        }
    } catch (ex) {
        log('ERROR ' + ex);
    }
    new GlideUpdateSet().set(prevSet);
    log('current update set restored to ' + new GlideUpdateSet().get());
    return verify();

    function verify() {
        var ok = true;
        function chk(label, cond, extra) { log((cond ? 'ok   ' : 'FAIL ') + label + (extra ? ' (' + extra + ')' : '')); if (!cond) { ok = false; } }
        for (var v = 0; v < FILES.length; v++) { var fs1 = fileState(FILES[v]); chk('file ' + FILES[v].name, fs1 === 'new', fs1); }
        for (var w = 0; w < CFG.ops.length; w++) { var s2 = OPS[CFG.ops[w].op](CFG.ops[w]).state; chk(opLabel(CFG.ops[w]), s2 === 'done', s2); }
        var usg = one('sys_update_set', 'name=' + CFG.updateSet);
        if (usg && usg !== 'many') {
            var ga = new GlideAggregate('sys_update_xml'); ga.addQuery('update_set', usg.getUniqueValue()); ga.groupBy('type'); ga.addAggregate('COUNT'); ga.query();
            var types = [];
            while (ga.next()) { types.push(ga.getValue('type') + '=' + ga.getAggregate('COUNT')); }
            log('update set ' + usg.getUniqueValue() + ' entries: ' + types.join(', '));
        } else { chk('update set exists', false); }
        log('RESULT ' + (ok ? 'OK' : 'NOT OK'));
        return done();
    }
})();
