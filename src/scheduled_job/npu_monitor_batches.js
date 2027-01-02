// Now Plugin Updater — server-side batch monitor (credential-free). Polls sys_progress_worker, verifies versions, finalizes install-log rows.
// 2.0 (SEC2): module call, not client-callable (was PluginUpdaterAjax.monitorBatches).
try {
  new global.NPUBase()._reconciler().runJob();
} catch (e) {
  gs.error('[PluginUpdater] monitor job error: ' + e);
}