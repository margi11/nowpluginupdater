// NPU 2.0 Fase 5 — test dal vivo lato server su empgmarongiu1 (passo 5.4), via tools/snexec.py.
// Chiama il façade PluginUpdaterAjax come farebbe GlideAjax (parametri finti). Dentro il perimetro approvato:
//  S1 pre-flight locale e remoto (Australia); S2 property a 0 e ritorno a 24; S3 istanza "PF bad host" creata e cancellata;
//  S4 utente npu.viewer.test (solo npu_viewer) + matrice del guard in impersonation; S5 batch fallito seminato
//  (createBatch + failRows, nessuna installazione) e relaunchCandidates, sulla console e su Australia.
// PART seleziona i blocchi: 'S1,S2,S3,S4,S5'.
var PART = '__PART__';
(function () {
    var out = [];
    function log(s) { out.push(s); }
    function has(p) { return (',' + PART + ',').indexOf(',' + p + ',') >= 0; }
    function call(m, P) {
        var a = new PluginUpdaterAjax();
        a.getParameter = function (n) { return P.hasOwnProperty(n) ? '' + P[n] : null; };
        return JSON.parse(a[m]());
    }
    function pfLine(r) {
        if (!r.ok) { return 'ERR ' + r.code + ' ' + r.error; }
        var d = r.data, s = [];
        for (var i = 0; i < d.checks.length; i++) { s.push(d.checks[i].id + '=' + d.checks[i].level + (d.checks[i].action ? '/' + d.checks[i].action : '')); }
        return 'blocked=' + d.blocked + ' excluded=' + d.excluded.length + ' canWrite=' + r.canWrite + ' [' + s.join(' ') + ']';
    }
    var AU = '09c0e31887219b50188eeace8bbb35e3';
    var LOCAL_APP = { sysId: 'd0f0c1303ba23200ce8a4d72f3efc4ac', name: 'Appointment Booking', loadDemoData: false };
    var AU_APP = { sysId: '53cb6facaf2b737ade697ea9cba6b6e0', name: 'Activity Timer', loadDemoData: false };
    if ('' + gs.getProperty('instance_name') !== 'empgmarongiu1') { gs.info('ABORT wrong instance'); return; }
    if ('' + gs.getCurrentApplicationId() !== 'global') { gs.info('ABORT current app not global'); return; }

    if (has('S1')) {
        log('S1 local now      ' + pfLine(call('getPreflight', { apps: JSON.stringify([LOCAL_APP]), mode: 'now' })));
        log('S1 local schedule ' + pfLine(call('getPreflight', { apps: JSON.stringify([LOCAL_APP]), mode: 'schedule' })));
        log('S1 local suite    ' + pfLine(call('getPreflight', { mode: 'suite' })));
        log('S1 AU now         ' + pfLine(call('getPreflight', { instance: AU, apps: JSON.stringify([AU_APP]), mode: 'now' })));
        var full = call('getPreflight', { apps: JSON.stringify([LOCAL_APP]), mode: 'now' });
        for (var c = 0; c < full.data.checks.length; c++) { log('   ' + full.data.checks[c].id + ': ' + full.data.checks[c].message); }
        log('   sync time raw=' + gs.getProperty('sn_appclient.apps_last_sync_time') + ' now=' + new GlideDateTime().getValue());
    }
    if (has('S2')) {
        var P = 'npu.preflight.max_sync_age_hours';
        gs.setProperty(P, '0');
        log('S2 prop=0  ' + pfLine(call('getPreflight', { mode: 'now' })) + ' read=' + gs.getProperty(P));
        gs.setProperty(P, '24');
        log('S2 prop=24 ' + pfLine(call('getPreflight', { mode: 'now' })) + ' read=' + gs.getProperty(P));
    }
    if (has('S3')) {
        var b = new GlideRecord('u_plugin_updater_instance'); b.initialize();
        b.setValue('u_name', 'PF bad host'); b.setValue('u_url', 'https://npu-pf-bad-host-0000.service-now.com');
        var bid = b.insert();
        log('S3 bad host inserted=' + !!bid);
        if (bid) {
            log('S3 bad host ' + pfLine(call('getPreflight', { instance: bid, apps: '[]', mode: 'now' })));
            var r3 = call('createBatch', { instance: bid, apps: JSON.stringify([AU_APP]) });
            log('S3 createBatch bad host ok=' + r3.ok + ' code=' + r3.code + ' err=' + r3.error.substring(0, 140));
            var d3 = new GlideRecord('u_plugin_updater_instance');
            log('S3 bad host deleted=' + (d3.get(bid) && d3.deleteRecord()));
        }
    }
    if (has('S4')) {
        var u = new GlideRecord('sys_user'); u.addQuery('user_name', 'npu.viewer.test'); u.query();
        var uid;
        if (u.next()) { uid = u.getUniqueValue(); } else {
            u.initialize(); u.setValue('user_name', 'npu.viewer.test'); u.setValue('first_name', 'NPU'); u.setValue('last_name', 'Viewer Test');
            u.setValue('active', true); uid = u.insert();
            var rl = new GlideRecord('sys_user_role'); rl.get('name', 'npu_viewer');
            var hr = new GlideRecord('sys_user_has_role'); hr.initialize(); hr.setValue('user', uid); hr.setValue('role', rl.getUniqueValue()); hr.insert();
        }
        var roles = [], q = new GlideRecord('sys_user_has_role'); q.addQuery('user', uid); q.query(); while (q.next()) { roles.push(q.role.name + ''); }
        log('S4 user ' + uid + ' roles=' + roles.join(','));
        var admin = gs.getUserID(), sess = gs.getSession();
        sess.impersonate(uid);
        try {
            log('S4 as ' + gs.getUserName() + ' admin=' + gs.hasRole('admin') + ' viewer=' + gs.hasRole('npu_viewer'));
            var reads = ['getHomeData', 'listInstances', 'getQueueHealth', 'listBatches', 'getSuites', 'listSchedules'];
            for (var i = 0; i < reads.length; i++) {
                var rr = call(reads[i], {});
                var extra = '';
                if (reads[i] === 'listInstances' && rr.ok) {
                    var rows = rr.data.instances || rr.data || [], leak = 0;
                    for (var k = 0; k < rows.length; k++) { if (rows[k].hasOwnProperty('alias')) { leak++; } }
                    extra = ' rows=' + rows.length + ' withAlias=' + leak;
                }
                log('S4 read  ' + reads[i] + ' ok=' + rr.ok + ' code=' + rr.code + ' canWrite=' + rr.canWrite + extra);
            }
            var writes = ['createBatch', 'createSuiteBatch', 'cancelRemaining', 'failRows', 'launchRemote', 'getPreflight', 'relaunchCandidates', 'testInstance', 'releaseStuckOperation', 'failRow'];
            for (var j = 0; j < writes.length; j++) {
                if (typeof PluginUpdaterAjax.prototype[writes[j]] !== 'function') { log('S4 write ' + writes[j] + ' (no such method)'); continue; }
                var rw = call(writes[j], { apps: '[]' });
                log('S4 write ' + writes[j] + ' ok=' + rw.ok + ' code=' + rw.code);
            }
            var g1 = new GlideRecordSecure('u_plugin_updater_instance'); g1.setLimit(1); g1.query();
            log('S4 secure read instance rows=' + (g1.next() ? 1 : 0) + ' alias canRead=' + (g1.isValidRecord() ? g1.u_alias.canRead() : 'n/a') + ' name canRead=' + (g1.isValidRecord() ? g1.u_name.canRead() : 'n/a'));
            var g2 = new GlideRecordSecure('u_plugin_updater_batch'); g2.setLimit(1); g2.query();
            log('S4 secure read batch rows=' + (g2.next() ? 1 : 0) + ' canWrite=' + (g2.isValidRecord() ? g2.canWrite() : 'n/a'));
        } catch (e4) { log('S4 ERROR ' + e4); }
        sess.impersonate(admin);
        log('S4 back to ' + gs.getUserName() + ' admin=' + gs.hasRole('admin'));
    }
    if (has('S5')) {
        var seeds = [{ label: 'local', P: {}, app: LOCAL_APP }, { label: 'AU', P: { instance: AU }, app: AU_APP }];
        for (var s = 0; s < seeds.length; s++) {
            var S = seeds[s], P5 = {};
            for (var key in S.P) { if (S.P.hasOwnProperty(key)) { P5[key] = S.P[key]; } }
            P5.apps = JSON.stringify([S.app]);
            var cb = call('createBatch', P5);
            if (!cb.ok) { log('S5 ' + S.label + ' createBatch FAILED ' + cb.code + ' ' + cb.error); continue; }
            var bd = cb.data, ids = [];
            for (var x = 0; x < bd.rows.length; x++) { ids.push(bd.rows[x].logSysId); }
            log('S5 ' + S.label + ' batch=' + bd.batch + ' rows=' + ids.join(',') + ' preflight=' + (bd.preflight ? bd.preflight.blocked + '/' + bd.preflight.checks.length : 'none'));
            // codici di failRows: launch_failed in locale; in remoto solo batch_timeout o session_expired (misurato 5.4)
            var F = { log_sys_ids: ids.join(','), reason: S.P.instance ? 'session_expired' : 'launch_failed' };
            if (S.P.instance) { F.instance = S.P.instance; }
            var fr = call('failRows', F);
            log('S5 ' + S.label + ' failRows ok=' + fr.ok + ' code=' + fr.code + ' ' + fr.error);
            var RC = { batch: bd.batch }; if (S.P.instance) { RC.instance = S.P.instance; }
            var rc = call('relaunchCandidates', RC);
            log('S5 ' + S.label + ' relaunchCandidates ok=' + rc.ok + ' ' + JSON.stringify(rc.data).substring(0, 400));
            var st = call('getBatchStatus', RC);
            log('S5 ' + S.label + ' status ok=' + st.ok + ' preflight=' + (st.ok && !!st.data.preflight) + ' relaunchOf=' + (st.ok ? st.data.relaunchOf : st.error));
            seeds[s].batch = bd.batch;
        }
        // relaunch_of non valido: rifiutato prima di ogni insert (NPUInstallLog.createBatch, _relaunchSource)
        var b1 = call('createBatch', { apps: JSON.stringify([LOCAL_APP]), relaunch_of: 'b_x' });
        log('S5 relaunch_of malformed -> ok=' + b1.ok + ' code=' + b1.code + ' ' + b1.error.substring(0, 120));
        if (seeds[0].batch) {
            var b2 = call('createBatch', { instance: AU, apps: JSON.stringify([AU_APP]), relaunch_of: seeds[0].batch });
            log('S5 relaunch_of of another instance -> ok=' + b2.ok + ' code=' + b2.code + ' ' + b2.error.substring(0, 120));
        }
    }
    gs.info('NPU5-LIVE ' + PART + '\n' + out.join('\n'));
})();
