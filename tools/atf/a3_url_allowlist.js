(function(outputs, steps, stepResult, assertEqual) {
    var fails = [];
    function eq(what, got, want) { if (got !== want) { fails.push(what + ': expected ' + want + ', got ' + got); } }
    var i = new global.NPUInstances();
    var ok = i.normalizeUrl(' HTTPS://Demo1.service-now.com/ ');
    eq('valid url ok', ok.ok, true);
    eq('valid url normalized', ok.url, 'https://demo1.service-now.com');
    ['http://demo1.service-now.com', 'https://10.0.0.1', 'https://demo1.service-now.com:8443', 'https://demo1.service-now.com/x',
     'https://user@demo1.service-now.com', 'https://[::1]', 'https://localhost', ''].forEach(function(u) {
        eq('refused ' + u, i.normalizeUrl(u).ok, false);
    });
    var allow = { patterns: [{ suffix: 'service-now.com' }], invalid: [] };
    eq('suffix match', i.hostAllowed('demo1.service-now.com', allow), true);
    eq('bare suffix', i.hostAllowed('service-now.com', allow), false);
    eq('look-alike', i.hostAllowed('evilservice-now.com', allow), false);
    eq('empty list is closed', i.hostAllowed('demo1.service-now.com', { patterns: [], invalid: [] }), false);
    var prop = new GlideRecord('sys_properties');
    if (!prop.get('name', 'npu.remote.allowed_hosts')) {
        eq('default allows service-now.com', i.hostAllowed('demo1.service-now.com'), true);
        eq('default refuses others', i.hostAllowed('demo1.example.com'), false);
    }
    stepResult.setOutputMessage(fails.length ? fails.join('; ') : 'ok');
    return fails.length === 0;
})(outputs, steps, stepResult, assertEqual);
