(function(outputs, steps, stepResult, assertEqual) {
    var fails = [];
    function eq(what, got, want) { if (got !== want) { fails.push(what + ': expected ' + want + ', got ' + got); } }
    var id = gs.generateGUID();
    function claim() {
        var g = new GlideRecord('u_plugin_updater_state');
        g.initialize();
        g.setNewGuidValue(id);
        g.setValue('u_key', 'npu_atf_claim');
        return g.insert();
    }
    eq('first claim wins', '' + claim(), '' + id);
    eq('second claim loses', !!claim(), false);
    var n = new GlideRecord('u_plugin_updater_state');
    n.addQuery('sys_id', id);
    n.query();
    eq('one row', n.getRowCount(), 1);
    stepResult.setOutputMessage(fails.length ? fails.join('; ') : 'ok');
    return fails.length === 0;
})(outputs, steps, stepResult, assertEqual);
