(function(outputs, steps, stepResult, assertEqual) {
    var fails = [];
    function eq(what, got, want) { if (got !== want) { fails.push(what + ': expected ' + want + ', got ' + got); } }
    var r = new global.NPUBase()._reconciler();
    var id = '0123456789abcdef0123456789abcdef', cache = {};
    cache[id] = '2.1.0';
    eq('installed equals target', r.verify(id, '2.1.0', cache).matches, true);
    eq('installed above target', r.verify(id, '2.0.5', cache).matches, true);
    eq('installed below target', r.verify(id, '2.10.0', cache).matches, false);
    cache[id] = null;
    eq('application record missing', r.verify(id, '1.0.0', cache).matches, false);
    eq('bad id', r.verify('x', '1.0.0', {}).matches, false);
    var app = new GlideRecord('sys_store_app');
    app.addNotNullQuery('version');
    app.setLimit(1);
    app.query();
    if (app.next()) {
        eq('real app at its version', r.verify(app.getUniqueValue(), app.getValue('version')).matches, true);
        eq('real app below 9999', r.verify(app.getUniqueValue(), '9999.0.0').matches, false);
    }
    stepResult.setOutputMessage(fails.length ? fails.join('; ') : 'ok');
    return fails.length === 0;
})(outputs, steps, stepResult, assertEqual);
