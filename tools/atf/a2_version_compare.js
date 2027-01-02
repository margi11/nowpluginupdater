(function(outputs, steps, stepResult, assertEqual) {
    var fails = [];
    function eq(what, got, want) { if (got !== want) { fails.push(what + ': expected ' + want + ', got ' + got); } }
    var b = new global.NPUBase();
    [['1.10.0', '1.9.0', 1], ['1.9.0', '1.10.0', -1], ['2.0', '2.0.0', 0], ['30.1.3', '30.1.2', 1],
     ['1.0.1', '1.0', 1], ['', '', 0], ['3.0.0', '', 1]].forEach(function(c) {
        eq('_cmpVer(' + c[0] + ', ' + c[1] + ')', b._cmpVer(c[0], c[1]), c[2]);
    });
    stepResult.setOutputMessage(fails.length ? fails.join('; ') : 'ok');
    return fails.length === 0;
})(outputs, steps, stepResult, assertEqual);
