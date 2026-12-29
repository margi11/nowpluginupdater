// Now Plugin Updater 2.0 — Business Rule "NPU - Validate instance"
// Tabella u_plugin_updater_instance, before insert/update, order 100 (v2 spec R1-R3).
// Autore: Gianmario Marongiu
// Normalizza nome e URL e rifiuta il salvataggio se URL, allow-list o alias non vanno.
// Su update rivalida solo quando cambia un campo che conta: la scrittura dell'esito
// del connection test (Fase 2.4) non deve fallire se nel frattempo l'allow-list e' cambiata.
(function executeRule(current, previous /* null when async */) {
    if (current.operation() === 'update') {
        var reactivated = current.u_active.changes() && ('' + current.getValue('u_active') === '1' || '' + current.getValue('u_active') === 'true');
        if (!current.u_url.changes() && !current.u_alias.changes() && !current.u_name.changes() && !reactivated) { return; }
    }
    var problem = new global.NPUInstances().validateRecord(current);
    if (problem) {
        gs.addErrorMessage(problem);
        current.setAbortAction(true);
    }
})(current, previous);
