(function(outputs, steps, stepResult, assertEqual) {
    var fails = [];
    function eq(what, got, want) { if (got !== want) { fails.push(what + ': expected ' + want + ', got ' + got); } }
    ['NPUBase', 'NPUCatalog', 'NPUStoreSync', 'NPUInstallLog', 'NPUReconciler', 'NPUQueueHealth', 'NPUFleet', 'NPUInstances',
     'NPURemote', 'NPURemoteAdapter', 'NPULocalAdapter', 'NPUSchedule', 'NPUSuite', 'NPUPreflight', 'PluginUpdaterAjax'].forEach(function(name) {
        var si = new GlideRecord('sys_script_include');
        eq('script include ' + name, si.get('name', name), true);
    });
    var base = new global.NPUBase();
    ['_catalog', '_storeSync', '_log', '_reconciler', '_queueHealth', '_fleet', '_schedule', '_suite', '_preflight'].forEach(function(m) {
        var ok = false;
        try { ok = !!base[m](); } catch (e) { fails.push(m + ' threw ' + e); }
        eq('module ' + m, ok, true);
    });
    ['install_log', 'batch', 'state', 'audit', 'instance', 'fleet_snapshot'].forEach(function(t) {
        eq('table u_plugin_updater_' + t, new GlideRecord('u_plugin_updater_' + t).isValid(), true);
    });
    var page = new GlideRecord('sys_ui_page');
    eq('UI page', page.get('name', 'pgi_plugin_updater'), true);
    [['Plugin Updater - Monitor Batches', '_reconciler().runJob()'], ['Plugin Updater - Fleet Snapshot', '_fleet().runSnapshot()']].forEach(function(j) {
        var job = new GlideRecord('sysauto_script');
        var found = job.get('name', j[0]);
        eq('job ' + j[0], found, true);
        if (found) {
            eq('job active ' + j[0], '' + job.getValue('active'), '1');
            eq('job script ' + j[0], ('' + job.getValue('script')).indexOf(j[1]) >= 0, true);
        }
    });
    stepResult.setOutputMessage(fails.length ? fails.join('; ') : 'ok');
    return fails.length === 0;
})(outputs, steps, stepResult, assertEqual);
