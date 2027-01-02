(function(outputs, steps, stepResult, assertEqual) {
    var fails = [];
    function eq(what, got, want) { if (got !== want) { fails.push(what + ': expected ' + want + ', got ' + got); } }
    var me = gs.getUserID();
    function makeUser(role) {
        var u = new GlideRecord('sys_user');
        u.initialize();
        u.setValue('user_name', 'npu.atf.' + gs.generateGUID().substring(0, 10));
        u.setValue('active', true);
        var uid = u.insert();
        if (role) {
            var r = new GlideRecord('sys_user_role');
            if (r.get('name', role)) {
                var h = new GlideRecord('sys_user_has_role');
                h.initialize();
                h.setValue('user', uid);
                h.setValue('role', r.getUniqueValue());
                h.insert();
            } else { fails.push('role ' + role + ' missing'); }
        }
        return uid;
    }
    var viewer = makeUser('npu_viewer'), nobody = makeUser('');
    var all = ('getUpdatableApps getUpdateImpact getHomeData listInstances testInstance getFleet refreshSnapshot refreshLive ' +
        'getMatrixColumn getFleetRun syncStore getSyncProgress createBatch launchRemote getSuites getSuitePlan checkSuitePlan ' +
        'createSuiteBatch relaunchCandidates getPreflight launchSuite claimSuite attachSuitePlan findSuiteLaunch attachSchedule ' +
        'rescheduleBatch cancelSchedule listSchedules scheduleTime nextSlot getMyLatestBatch getActiveBatch listBatches ' +
        'getBatchStatus cancelRemaining claimRow findLaunch attachWorker attachPlan failRow failRows getQueueHealth releaseStuckOperation').split(' ');
    try {
        gs.getSession().impersonate(viewer);
        var api = new global.PluginUpdaterAjax(), writes = 0;
        all.forEach(function(m) {
            if (api.READ_METHODS.hasOwnProperty(m)) { eq('viewer may read ' + m, api._guard(m), true); return; }
            writes++;
            var res = JSON.parse(api[m]());
            eq('viewer refused ' + m, res.code, 'forbidden');
            eq('viewer canWrite ' + m, res.canWrite, false);
        });
        eq('write methods checked', writes > 20, true);
        gs.getSession().impersonate(nobody);
        var other = new global.PluginUpdaterAjax();
        all.forEach(function(m) { eq('no role, refused ' + m, JSON.parse(other[m]()).code, 'forbidden'); });
    } finally {
        gs.getSession().impersonate(me);
    }
    stepResult.setOutputMessage(fails.length ? fails.join('; ') : 'ok');
    return fails.length === 0;
})(outputs, steps, stepResult, assertEqual);
