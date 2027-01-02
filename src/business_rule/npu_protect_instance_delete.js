// Now Plugin Updater 2.0 — Business Rule "NPU - Protect instance delete"
// Tabella u_plugin_updater_instance, before delete, order 100 (v2 spec R11).
// Autore: Gianmario Marongiu
// Rifiuta la cancellazione finche' l'istanza ha righe di log o batch aperti.
// I riferimenti dello storico (u_target_instance su log e batch) hanno
// reference_cascade_rule = none: cancellare un'istanza non trasforma le sue righe
// finali in righe locali.
(function executeRule(current, previous /* null when async */) {
    var problem = new global.NPUInstances().deleteProblem(current.getUniqueValue());
    if (problem) {
        gs.addErrorMessage(problem);
        current.setAbortAction(true);
    }
})(current, previous);
