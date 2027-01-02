/**
 * Now Plugin Updater — reset completo dell'istanza di test (disinstallazione)
 * ---------------------------------------------------------------------------
 * PERCHE'
 * L'app e' in scope Global: non esiste un "Uninstall" in App Manager. Per
 * ripetere un test di installazione da zero senza chiedere ogni volta una
 * nuova istanza, bisogna togliere non solo i record dell'app ma anche la loro
 * storia. Se restano sys_update_version o sys_metadata_delete con gli stessi
 * nomi, la preview del nuovo update set li vede come "cancellazione locale piu'
 * recente" e non come inserimenti puliti. Se resta l'update set locale da cui
 * e' stato fatto l'export (stesso remote_sys_id), l'import mostra un falso
 * successo (vedi spec §18 e la lezione della v1.6.5).
 *
 * COSA FA
 *  0) Guardia: gira SOLO sull'istanza in ALLOWED_INSTANCE.
 *  1) Inventario: i nomi (sys_update_name) degli oggetti presenti negli update
 *     set NPU, locali e remoti. Si cancellano SOLO i record delle tabelle in
 *     ALLOWED (ORDER piu' sys_dictionary e sys_choice_set): tutto il resto
 *     catturato in un set NPU (rumore di piattaforma come Task Filter,
 *     MetricBase Dashboard Stats, ECC Queue Authorization Policy) e' elencato
 *     come "unexpected, not deleted" e la sua storia fuori dai set NPU non si
 *     tocca. Esclude le property mcp.bg_result.* (artefatti del tool MCP) e i
 *     nomi vuoti o 'null'.
 *     Alla storia si aggiungono nomi che non stanno negli update set NPU:
 *     - i job one-shot (sysauto_script "Plugin Updater - *"): si cancellano da
 *       soli, quindi restano solo le righe sys_metadata_delete (una per sync,
 *       sys_db_object=sysauto_script, nome del job in sys_name) e, per le
 *       versioni <= 1.7.1 usate con un'app scoped selezionata nel picker, le
 *       voci sys_update_xml negli update set di quell'app scoped
 *       (target_name = nome del job);
 *     - le property runtime (RUNTIME_PROPS) e di configurazione (APP_PROPS, dalla
 *       2.0: npu.remote.allowed_hosts), anche se sono gia' state cancellate
 *       da un'esecuzione precedente: nomi presi da sys_update_xml (target_name)
 *       e da sys_metadata_delete (sys_name), non solo da sys_properties.
 *  2) Dati runtime: sys_trigger "Plugin Updater - *", le property RUNTIME_PROPS
 *     (x_npu.sync_runtime_state, stato privato della sync dalla v1.7.1;
 *     x_npu.sync_state e __npu_sync_job_id, tenute di proposito per chi arriva
 *     dalla 1.7.0; x_npu.stuck_op_hours), gli allegati npu_release_backup_* su
 *     sys_execution_tracker (backup della release dei lock), le righe di tutte
 *     le tabelle dell'app (TABLES).
 *  3) Oggetti dell'app, figli prima dei padri (ruoli ACL, ACL, modulo, menu,
 *     UI Page, Script Include, job, regole Table Cleaner con le loro policy,
 *     etichette, choice, tabella per ultima), poi i residui per tabella.
 *  4) Storia: sys_update_xml, sys_update_version, sys_metadata_delete con quei
 *     nomi (incluse le voci DELETE appena catturate nell'update set corrente e
 *     le cancellazioni a cascata della piattaforma), poi gli update set NPU
 *     locali e remoti con le loro voci (anche quelle "unexpected").
 *
 * SICUREZZA DELLE CANCELLAZIONI (2.0, F10)
 *  Ogni cancellazione passa da purge(), che rifiuta: una query vuota (salvo lo
 *  svuotamento di una tabella dell'app), un campo che la tabella non ha (la
 *  piattaforma ignorerebbe la condizione e cancellerebbe tutta la tabella), un
 *  valore vuoto o 'null', piu' di PURGE_CAP righe per chiamata (salvo le tabelle
 *  dell'app svuotate per intero). In 'execute' tutte le cancellazioni note sono
 *  verificate PRIMA della prima: con un rifiuto non si cancella nulla. Un
 *  rifiuto scoperto piu' avanti ferma le cancellazioni successive e lascia gli
 *  update set NPU, cosi' una riesecuzione ricostruisce l'inventario.
 *
 * COME SI USA (Scripts - Background, come admin)
 *   1) MODE = 'dryrun'  : non scrive nulla, stampa inventario, conteggi e rifiuti.
 *   2) MODE = 'execute' : esegue i passi 2-4. Le ACL richiedono la sessione
 *      elevata a security_admin: senza, deleteRecord() fallisce, lo script lo
 *      segnala e si ferma prima della storia (update set conservati).
 *   3) MODE = 'verify'  : in un'esecuzione separata (cache e dizionario gia'
 *      aggiornati) ricontrolla i 59 nomi spediti con la 1.7.2, le tabelle 2.0 e
 *      le loro classi (ACL, ruoli ACL, Table Cleaner, job, trigger, storia di job
 *      e property, allegati di backup), e chiude con RESULT: CLEAN o NOT CLEAN.
 *
 *  Senza update set NPU dice "already reset" solo se non restano tabelle, job,
 *  trigger o property dell'app; altrimenti dice NOT RESET e non cancella nulla
 *  (senza i set non c'e' un inventario sicuro).
 *  Tutto l'output passa da gs.info (l'unico visibile in Scripts - Background);
 *  gli esiti di errore anche da gs.error, per il syslog.
 *
 * Scope: global. Distruttivo e irreversibile in MODE = 'execute'. ES5.
 */
(function () {
    var MODE = 'dryrun';                      // 'dryrun' | 'execute' | 'verify'
    var ALLOWED_INSTANCE = 'empgmarongiu1';

    var SET_PREFIX = 'Now Plugin Updater';
    var LOG_TABLE = 'u_plugin_updater_install_log';
    // 2.0 — tutte le tabelle dell'app (log, batch, stato della sync, audit): righe, choice,
    // etichette e dizionario si puliscono per ciascuna.
    // 2.0 Fase 2.1: + il registro delle istanze remote.
    var TABLES = [LOG_TABLE, 'u_plugin_updater_batch', 'u_plugin_updater_state', 'u_plugin_updater_audit', 'u_plugin_updater_instance', 'u_plugin_updater_fleet_snapshot'];
    var JOB_PREFIX = 'Plugin Updater - ';
    // x_npu.sync_runtime_state: stato privato della sync dalla v1.7.1 (D7); x_npu.sync_state e
    // __npu_sync_job_id: fino alla v1.7.0; x_npu.stuck_op_hours: soglia della release (F11).
    var RUNTIME_PROPS = ['x_npu.sync_state', '__npu_sync_job_id', 'x_npu.sync_runtime_state', 'x_npu.stuck_op_hours'];
    // 2.0 Fase 2.1 — property di configurazione dell'app. L'inventario salta ogni voce
    // sys_properties_* degli update set (rumore mcp.bg_result.*), quindi le property
    // dell'app si trattano per nome come quelle runtime: record, storia, verifica.
    var APP_PROPS = ['npu.remote.allowed_hosts', 'npu.fleet.snapshot_minutes', 'npu.fleet.live_refresh_seconds', 'npu.preflight.max_sync_age_hours'];
    // 2.0 Fase 5 — ruolo di sola lettura dell'app (le assegnazioni agli utenti cadono col ruolo).
    var APP_ROLE = 'npu_viewer';
    var PROPS = RUNTIME_PROPS.concat(APP_PROPS);
    var BACKUP_PREFIX = 'npu_release_backup_';   // allegati di release_orphan_install_lock.js e della release dell'app
    var PURGE_CAP = 5000;                        // righe massime per una cancellazione (F10)

    // Ordine di cancellazione per tabella: figli prima dei padri, tabella per ultima.
    // sys_dictionary non compare: le colonne cadono con la tabella; eventuali
    // residui vengono rimossi nel passo successivo.
    // 2.0 Fase 2.1: sys_script = le Business Rule della tabella delle istanze.
    var ORDER = ['sys_security_acl_role', 'sys_security_acl', 'sys_app_module',
                 'sys_app_application', 'sys_ui_page', 'sys_script', 'sys_script_include',
                 'sysauto_script', 'sys_auto_flush', 'sys_dm_policy',
                 'sys_documentation', 'sys_choice', 'sys_user_role', 'sys_db_object'];
    // 2.0 (F9) — le sole tabelle i cui record catturati negli update set NPU si cancellano.
    var ALLOWED = ORDER.concat(['sys_dictionary', 'sys_choice_set']);

    // 2.0 (F3) — i 59 sys_update_name spediti con la 1.7.2 (NowPluginUpdater172.xml).
    // I 275 della 2.0 sono in tools/manifest_200.txt: dopo un reset si
    // controlla a parte che nessuno resti in metadata e storia (spec v2 §7.5).
    var SHIPPED_172 = [
        'sys_app_application_4deba150eb710310a9e2f5b9bad0cd65', 'sys_app_module_5bebe5d4877503103ad5851d8bbb355e',
        'sys_choice_u_plugin_updater_install_log_u_status', 'sys_db_object_f6f7a598877103103ad5851d8bbb3506',
        'sys_dictionary_u_plugin_updater_install_log_null', 'sys_dictionary_u_plugin_updater_install_log_sys_created_by',
        'sys_dictionary_u_plugin_updater_install_log_sys_created_on', 'sys_dictionary_u_plugin_updater_install_log_sys_id',
        'sys_dictionary_u_plugin_updater_install_log_sys_mod_count', 'sys_dictionary_u_plugin_updater_install_log_sys_updated_by',
        'sys_dictionary_u_plugin_updater_install_log_sys_updated_on', 'sys_dictionary_u_plugin_updater_install_log_u_app_name',
        'sys_dictionary_u_plugin_updater_install_log_u_app_scope', 'sys_dictionary_u_plugin_updater_install_log_u_completed_at',
        'sys_dictionary_u_plugin_updater_install_log_u_dependency_snapshot', 'sys_dictionary_u_plugin_updater_install_log_u_error_message',
        'sys_dictionary_u_plugin_updater_install_log_u_percent_complete', 'sys_dictionary_u_plugin_updater_install_log_u_previous_version',
        'sys_dictionary_u_plugin_updater_install_log_u_product_category', 'sys_dictionary_u_plugin_updater_install_log_u_progress_id',
        'sys_dictionary_u_plugin_updater_install_log_u_session_id', 'sys_dictionary_u_plugin_updater_install_log_u_started_at',
        'sys_dictionary_u_plugin_updater_install_log_u_status', 'sys_dictionary_u_plugin_updater_install_log_u_store_app_id',
        'sys_dictionary_u_plugin_updater_install_log_u_target_version', 'sys_dictionary_u_plugin_updater_install_log_u_triggered_by',
        'sys_documentation_u_plugin_updater_install_log__en', 'sys_documentation_u_plugin_updater_install_log_u_app_name_en',
        'sys_documentation_u_plugin_updater_install_log_u_app_scope_en',
        'sys_documentation_u_plugin_updater_install_log_u_completed_at_en',
        'sys_documentation_u_plugin_updater_install_log_u_dependency_snapshot_en',
        'sys_documentation_u_plugin_updater_install_log_u_error_message_en',
        'sys_documentation_u_plugin_updater_install_log_u_percent_complete_en',
        'sys_documentation_u_plugin_updater_install_log_u_previous_version_en',
        'sys_documentation_u_plugin_updater_install_log_u_product_category_en',
        'sys_documentation_u_plugin_updater_install_log_u_progress_id_en',
        'sys_documentation_u_plugin_updater_install_log_u_session_id_en', 'sys_documentation_u_plugin_updater_install_log_u_started_at_en',
        'sys_documentation_u_plugin_updater_install_log_u_status_en', 'sys_documentation_u_plugin_updater_install_log_u_store_app_id_en',
        'sys_documentation_u_plugin_updater_install_log_u_target_version_en',
        'sys_documentation_u_plugin_updater_install_log_u_triggered_by_en', 'sys_script_include_37d62d14877103103ad5851d8bbb3547',
        'sys_security_acl_1378659487b103103ad5851d8bbb3528', 'sys_security_acl_4778259487b103103ad5851d8bbb3542',
        'sys_security_acl_a24da91ceb710310a9e2f5b9bad0cd2a', 'sys_security_acl_af78a59487b103103ad5851d8bbb354b',
        'sys_security_acl_be78219487b103103ad5851d8bbb3527', 'sys_security_acl_role_0b78259487b103103ad5851d8bbb352a',
        'sys_security_acl_role_3b78a59487b103103ad5851d8bbb3554', 'sys_security_acl_role_6adfcbd7de5b4e729f2ac4865fd28153',
        'sys_security_acl_role_8e6db55a4ee74828acac7042abd983a4', 'sys_security_acl_role_b24da91ceb710310a9e2f5b9bad0cd92',
        'sys_security_acl_role_b431c1347ac64e2f9c98753d4b9586d5', 'sys_security_acl_role_d914a3f040154999a95606e31c0d0277',
        'sys_security_acl_role_df78259487b103103ad5851d8bbb354a', 'sys_security_acl_role_ef78659487b103103ad5851d8bbb3555',
        'sys_ui_page_c14be11ceb310310a9e2f5b9bad0cde1', 'sysauto_script_4b2edfa0eb358710a9e2f5b9bad0cd39'
    ];

    var out = [];
    function log(s) { out.push(s); }
    // 2.0 (G1) — da Scripts - Background si vede solo gs.info: l'output passa sempre
    // da li', e gli esiti di errore anche da gs.error (syslog).
    function flush(isError) {
        var text = out.join('\n');
        gs.info(text);
        if (isError) { gs.error(text); }
    }
    // Le API Glide restituiscono stringhe Java (o null): sempre una stringa JS.
    function str(v) { return (v === null || v === undefined) ? '' : '' + v; }
    function badName(n) { return !n || n.toLowerCase() === 'null'; }

    function count(table, q) {
        var ga = new GlideAggregate(table);
        ga.addEncodedQuery(q);
        ga.addAggregate('COUNT');
        ga.query();
        return ga.next() ? (parseInt(ga.getAggregate('COUNT'), 10) || 0) : 0;
    }
    function ids(table, q) {
        var r = [], gr = new GlideRecord(table);
        gr.addEncodedQuery(q);
        gr.setLimit(PURGE_CAP);
        gr.query();
        while (gr.next()) { r.push(str(gr.getUniqueValue())); }
        return r;
    }
    function values(table, q, field) {
        var r = [], gr = new GlideRecord(table);
        gr.addEncodedQuery(q);
        gr.setLimit(PURGE_CAP);
        gr.query();
        while (gr.next()) { r.push(str(gr.getValue(field))); }
        return r;
    }

    // 2.0 (F10) — '' se la query si puo' usare per cancellare (o contare), altrimenti
    // il motivo. Condizioni ammesse: campo=valore, IN, STARTSWITH, LIKE, unite da
    // ^, ^OR, ^NQ. full: query vuota ammessa solo per una tabella dell'app.
    var COND = /^([a-z_0-9]+)(STARTSWITH|LIKE|IN|=)(.*)$/;
    function checkQuery(table, q, full) {
        var g = new GlideRecord(table);
        if (!g.isValid()) { return 'table ' + table + ' does not exist'; }
        if (q === '') { return (full && TABLES.indexOf(table) >= 0) ? '' : 'empty query on ' + table; }
        var terms = q.split(/\^NQ|\^OR|\^/);
        for (var i = 0; i < terms.length; i++) {
            var m = terms[i].match(COND);
            if (!m) { return 'unsupported condition "' + terms[i].substring(0, 80) + '"'; }
            if (!g.isValidField(m[1])) { return 'invalid field ' + m[1] + ' on ' + table; }
            var vals = (m[2] === 'IN') ? m[3].split(',') : [m[3]];
            for (var j = 0; j < vals.length; j++) {
                if (badName(vals[j])) { return 'empty or "null" value for ' + m[1] + ' on ' + table; }
            }
        }
        return '';
    }

    // Una cancellazione: { table, q, label, full, oneByOne, attach }.
    // oneByOne: sys_properties non accetta deleteMultiple ("Not allowing multiple
    // record update to sys_property"). attach: allegati via GlideSysAttachment.
    function spec(table, q, label, opt) {
        opt = opt || {};
        return { table: table, q: q, label: label, full: !!opt.full, oneByOne: !!opt.oneByOne, attach: !!opt.attach };
    }
    function verdict(p) {
        var why = checkQuery(p.table, p.q, p.full);
        var n = why ? 0 : count(p.table, p.q);
        if (!why && n > PURGE_CAP && !p.full) { why = n + ' rows, over the cap of ' + PURGE_CAP + ' per call'; }
        return { why: why, n: n };
    }
    var halted = false;
    // Riporta il numero effettivamente cancellato (prima - dopo), non il conteggio
    // iniziale: alcune tabelle rifiutano la cancellazione senza eccezioni.
    function purge(p) {
        if (halted) { log('skipped (stopped)  ' + p.label); return false; }
        var v = verdict(p);
        if (v.why) {
            log('REFUSED ' + p.label + ': ' + v.why);
            if (MODE === 'execute') { halted = true; }
            return false;
        }
        if (MODE !== 'execute') { log('would delete ' + v.n + '  ' + p.label); return true; }
        if (v.n > 0) {
            var gr = new GlideRecord(p.table);
            gr.addEncodedQuery(p.q);
            if (p.attach) {
                gr.query();
                var sa = new GlideSysAttachment();
                while (gr.next()) { sa.deleteAttachment(str(gr.getUniqueValue())); }
            } else if (p.oneByOne) {
                gr.query();
                while (gr.next()) { gr.deleteRecord(); }
            } else {
                gr.setWorkflow(false);
                gr.deleteMultiple();
            }
        }
        var left = count(p.table, p.q);
        log('deleted ' + (v.n - left) + '  ' + p.label + (left ? '  (LEFT ' + left + ')' : ''));
        return true;
    }
    function purgeAll(list) { for (var i = 0; i < list.length; i++) { purge(list[i]); } }

    // Tabella di un sys_update_name: <tabella>_<sys_id>, oppure il prefisso piu' lungo
    // tra le tabelle ammesse (sys_dictionary_<tabella>_<campo>, sys_choice_<...>, ...).
    function tableOf(n) {
        var m = n.match(/^(.+)_([0-9a-f]{32})$/);
        if (m) { return m[1]; }
        var best = '';
        for (var a = 0; a < ALLOWED.length; a++) {
            if (n.indexOf(ALLOWED[a] + '_') === 0 && ALLOWED[a].length > best.length) { best = ALLOWED[a]; }
        }
        return best;
    }

    // --- 0) Guardia -------------------------------------------------------
    var inst = str(gs.getProperty('instance_name', ''));
    if (inst !== ALLOWED_INSTANCE) {
        log('[NPU reset] blocked: instance "' + inst + '" is not ' + ALLOWED_INSTANCE + '. Nothing was read or deleted.');
        flush(true);
        return;
    }
    log('[NPU reset] MODE=' + MODE + ' instance=' + inst);

    var localSets = ids('sys_update_set', 'nameSTARTSWITH' + SET_PREFIX);
    var remoteSets = ids('sys_remote_update_set', 'nameSTARTSWITH' + SET_PREFIX);
    log('local update sets: ' + localSets.length + '  remote update sets: ' + remoteSets.length);

    // --- verify: solo controlli (F3) ---------------------------------------
    if (MODE === 'verify') {
        var notZero = 0;
        var vcheck = function (label, table, q) {
            var why = checkQuery(table, q, false);
            if (why) { notZero++; log(label + ': CHECK FAILED (' + why + ')'); return; }
            var n = count(table, q);
            if (n) { notZero++; }
            log(label + ': ' + n);
        };
        for (var vt = 0; vt < TABLES.length; vt++) {
            var T = TABLES[vt], valid = new GlideRecord(T).isValid();
            if (valid) { notZero++; }
            log('table ' + T + ' valid: ' + valid);
            vcheck('sys_db_object ' + T, 'sys_db_object', 'name=' + T);
            vcheck('sys_dictionary ' + T, 'sys_dictionary', 'name=' + T);
            vcheck('sys_documentation ' + T, 'sys_documentation', 'name=' + T);
            vcheck('sys_choice ' + T, 'sys_choice', 'name=' + T);
            vcheck('sys_choice_set ' + T, 'sys_choice_set', 'name=' + T);
        }
        var shipped = SHIPPED_172.join(',');
        vcheck('sys_metadata (1.7.2 names)', 'sys_metadata', 'sys_update_nameIN' + shipped);
        vcheck('sys_update_xml (1.7.2 names)', 'sys_update_xml', 'nameIN' + shipped);
        vcheck('sys_update_version (1.7.2 names)', 'sys_update_version', 'nameIN' + shipped);
        vcheck('sys_metadata_delete (1.7.2 names)', 'sys_metadata_delete', 'sys_update_nameIN' + shipped);
        var likeT = TABLES.join('^ORnameLIKE'), likeU = TABLES.join('^ORsys_update_nameLIKE');
        vcheck('sys_metadata (names with an app table)', 'sys_metadata', 'sys_update_nameLIKE' + likeU);
        vcheck('sys_update_xml (names with an app table)', 'sys_update_xml', 'nameLIKE' + likeT);
        vcheck('sys_update_version (names with an app table)', 'sys_update_version', 'nameLIKE' + likeT);
        vcheck('sys_metadata_delete (names with an app table)', 'sys_metadata_delete', 'sys_update_nameLIKE' + likeU);
        vcheck('sys_security_acl app tables / pgi_plugin_updater', 'sys_security_acl',
            'nameSTARTSWITH' + TABLES.join('^ORnameSTARTSWITH') + '^ORname=pgi_plugin_updater');
        var aclIds = ids('sys_security_acl', 'nameSTARTSWITH' + TABLES.join('^ORnameSTARTSWITH') + '^ORname=pgi_plugin_updater');
        if (aclIds.length) { vcheck('sys_security_acl_role on app ACLs', 'sys_security_acl_role', 'sys_security_aclIN' + aclIds.join(',')); }
        else { log('sys_security_acl_role on app ACLs: 0'); }
        vcheck('sys_auto_flush app tables', 'sys_auto_flush', 'tablenameIN' + TABLES.join(','));
        vcheck('sys_dm_policy app tables', 'sys_dm_policy', 'tablenameIN' + TABLES.join(','));
        vcheck('sys_ui_page pgi_plugin_updater', 'sys_ui_page', 'name=pgi_plugin_updater');
        vcheck('sys_script_include PluginUpdaterAjax / NPU*', 'sys_script_include', 'name=PluginUpdaterAjax^ORnameSTARTSWITHNPU');
        vcheck('sys_script (Business Rules) on app tables', 'sys_script', 'collectionIN' + TABLES.join(','));
        vcheck('sys_user_role ' + APP_ROLE, 'sys_user_role', 'name=' + APP_ROLE);
        vcheck('sys_app_application Now Plugin Updater', 'sys_app_application', 'title=Now Plugin Updater');
        vcheck('sysauto_script ' + JOB_PREFIX + '*', 'sysauto_script', 'nameSTARTSWITH' + JOB_PREFIX);
        vcheck('sys_trigger ' + JOB_PREFIX + '*', 'sys_trigger', 'nameSTARTSWITH' + JOB_PREFIX);
        vcheck('sys_metadata_delete jobs ' + JOB_PREFIX + '*', 'sys_metadata_delete', 'sys_db_object=sysauto_script^sys_nameSTARTSWITH' + JOB_PREFIX);
        vcheck('sys_update_xml jobs ' + JOB_PREFIX + '*', 'sys_update_xml', 'target_nameSTARTSWITH' + JOB_PREFIX + '^nameSTARTSWITHsysauto_script_');
        vcheck('sys_properties runtime', 'sys_properties', 'nameIN' + PROPS.join(','));
        vcheck('sys_update_xml runtime properties', 'sys_update_xml', 'target_nameIN' + PROPS.join(',') + '^nameSTARTSWITHsys_properties_');
        vcheck('sys_metadata_delete runtime properties', 'sys_metadata_delete', 'sys_db_object=sys_properties^sys_nameIN' + PROPS.join(','));
        vcheck('sys_attachment ' + BACKUP_PREFIX + '* on sys_execution_tracker', 'sys_attachment',
            'table_name=sys_execution_tracker^file_nameSTARTSWITH' + BACKUP_PREFIX);
        log('sys_update_set NPU: ' + localSets.length + '  sys_remote_update_set NPU: ' + remoteSets.length);
        notZero += (localSets.length ? 1 : 0) + (remoteSets.length ? 1 : 0);
        vcheck('sys_update_xml DELETE on app targets (cascade)', 'sys_update_xml',
            'action=DELETE^target_nameSTARTSWITH' + TABLES.join('^ORtarget_nameSTARTSWITH') + '^ORtarget_nameSTARTSWITHpgi_plugin_updater');
        log(notZero ? 'RESULT: NOT CLEAN (' + notZero + ' checks not at zero)' : 'RESULT: CLEAN');
        flush(false);
        return;
    }

    // --- 1) Inventario ----------------------------------------------------
    // v1.7.1 (F12) — mai un IN vuoto in una query che alimenta delle cancellazioni:
    // ogni ramo OR si costruisce solo da una lista non vuota.
    var setBranches = [];
    if (localSets.length) { setBranches.push('update_setIN' + localSets.join(',')); }
    if (remoteSets.length) { setBranches.push('remote_update_setIN' + remoteSets.join(',')); }
    if (!setBranches.length) {
        // 2.0 (F8) — "already reset" solo se dell'app non resta niente.
        var residues = [];
        for (var rt0 = 0; rt0 < TABLES.length; rt0++) {
            if (new GlideRecord(TABLES[rt0]).isValid()) { residues.push('table ' + TABLES[rt0]); }
        }
        var nJob = count('sysauto_script', 'nameSTARTSWITH' + JOB_PREFIX), nTrg = count('sys_trigger', 'nameSTARTSWITH' + JOB_PREFIX);
        var nPrp = count('sys_properties', 'nameIN' + PROPS.join(','));
        if (nJob) { residues.push(nJob + ' sysauto_script ' + JOB_PREFIX + '*'); }
        if (nTrg) { residues.push(nTrg + ' sys_trigger ' + JOB_PREFIX + '*'); }
        if (nPrp) { residues.push(nPrp + ' app or runtime properties'); }
        if (residues.length) {
            log('NOT RESET: no "' + SET_PREFIX + '" update set (local or remote), but app residues remain: ' + residues.join(', ') +
                '. Without the update sets there is no safe inventory: nothing was deleted. Remove them by hand or import an NPU update set and rerun.');
            flush(true);
            return;
        }
        log('NOTHING TO DO: no "' + SET_PREFIX + '" update set (local or remote) and no app table, job, trigger or runtime property - it looks already reset. Nothing was deleted.');
        flush(false);
        return;
    }

    var names = {}, nameList = [], unexpected = [], ignoredMcp = 0, ignoredBad = 0;
    var x = new GlideRecord('sys_update_xml');
    x.addEncodedQuery(setBranches.join('^NQ'));
    x.query();
    while (x.next()) {
        var n = str(x.getValue('name'));
        if (badName(n)) { ignoredBad++; continue; }                     // F10: mai un nome vuoto o 'null'
        if (n.indexOf('sys_properties_') === 0) { ignoredMcp++; continue; }   // mcp.bg_result.*: non e' l'app
        var key = n.toLowerCase();                                        // _NULL e _null sono lo stesso nome
        if (names[key]) { continue; }
        names[key] = n;
        if (ALLOWED.indexOf(tableOf(n)) < 0) {                            // F9
            unexpected.push(n + ' (' + str(x.getValue('type')) + ')');
            continue;
        }
        nameList.push(n);
    }
    // Storia fuori dagli update set NPU (F1, F2): solo nomi, nessun record nuovo da cancellare.
    var extra = [];
    function addHistory(nm) {
        nm = str(nm);
        if (badName(nm)) { return; }
        var k = nm.toLowerCase();
        if (!names[k]) { names[k] = nm; extra.push(nm); }
    }
    var a1 = ids('sysauto_script', 'nameSTARTSWITH' + JOB_PREFIX), i1;
    for (i1 = 0; i1 < a1.length; i1++) { addHistory('sysauto_script_' + a1[i1]); }
    var a2 = values('sys_metadata_delete', 'sys_db_object=sysauto_script^sys_nameSTARTSWITH' + JOB_PREFIX, 'sys_update_name');
    for (i1 = 0; i1 < a2.length; i1++) { addHistory(a2[i1]); }
    var a3 = values('sys_update_xml', 'target_nameSTARTSWITH' + JOB_PREFIX + '^nameSTARTSWITHsysauto_script_', 'name');
    for (i1 = 0; i1 < a3.length; i1++) { addHistory(a3[i1]); }
    var a4 = ids('sys_properties', 'nameIN' + PROPS.join(','));
    for (i1 = 0; i1 < a4.length; i1++) { addHistory('sys_properties_' + a4[i1]); }
    var a5 = values('sys_update_xml', 'target_nameIN' + PROPS.join(',') + '^nameSTARTSWITHsys_properties_', 'name');
    for (i1 = 0; i1 < a5.length; i1++) { addHistory(a5[i1]); }
    var a6 = values('sys_metadata_delete', 'sys_db_object=sys_properties^sys_nameIN' + PROPS.join(','), 'sys_update_name');
    for (i1 = 0; i1 < a6.length; i1++) { addHistory(a6[i1]); }

    var historyNames = nameList.concat(extra);
    nameList.sort();
    log('app objects in inventory: ' + nameList.length + '  job/property history names: ' + extra.length +
        (ignoredMcp ? '  ignored mcp.bg_result.* entries: ' + ignoredMcp : '') + (ignoredBad ? '  ignored empty/null names: ' + ignoredBad : ''));
    log('unexpected, not deleted: ' + unexpected.length + (unexpected.length ? '\n  ' + unexpected.sort().join('\n  ') : ''));

    // Cancellazioni, in ordine di esecuzione.
    var runtimeSpecs = [
        spec('sys_trigger', 'nameSTARTSWITH' + JOB_PREFIX, 'sys_trigger ' + JOB_PREFIX + '*'),
        spec('sys_properties', 'nameIN' + PROPS.join(','), 'app and runtime properties', { oneByOne: true }),
        spec('sys_attachment', 'table_name=sys_execution_tracker^file_nameSTARTSWITH' + BACKUP_PREFIX,
            'sys_attachment ' + BACKUP_PREFIX + '* on sys_execution_tracker', { attach: true })
    ];
    for (var rt = 0; rt < TABLES.length; rt++) {
        if (new GlideRecord(TABLES[rt]).isValid()) { runtimeSpecs.push(spec(TABLES[rt], '', TABLES[rt] + ' rows', { full: true })); }
    }
    var leftoverSpecs = [];
    for (var ct = 0; ct < TABLES.length; ct++) {
        var CT = TABLES[ct];
        leftoverSpecs.push(spec('sys_choice', 'name=' + CT, 'sys_choice ' + CT));
        // Il contenitore della choice list (sys_choice_set, sys_update_name
        // sys_choice_<tabella>_<campo>) non cade con la tabella ne' con le sys_choice:
        // sopravvissuto a ogni reset, faceva risultare la choice list come "update".
        leftoverSpecs.push(spec('sys_choice_set', 'name=' + CT, 'sys_choice_set ' + CT, { oneByOne: true }));
        leftoverSpecs.push(spec('sys_documentation', 'name=' + CT, 'sys_documentation leftovers ' + CT));
        leftoverSpecs.push(spec('sys_dictionary', 'name=' + CT, 'sys_dictionary leftovers ' + CT));
        leftoverSpecs.push(spec('sys_auto_flush', 'tablename=' + CT, 'sys_auto_flush leftovers ' + CT));
        leftoverSpecs.push(spec('sys_dm_policy', 'tablename=' + CT, 'sys_dm_policy leftovers ' + CT));
    }
    leftoverSpecs.push(spec('sysauto_script', 'nameSTARTSWITH' + JOB_PREFIX, 'sysauto_script ' + JOB_PREFIX + '* leftovers'));
    function historySpecs(list) {
        var s = [];
        if (list.length) {
            var inNames = list.join(',');
            s.push(spec('sys_update_xml', 'nameIN' + inNames, 'sys_update_xml with app names (all sets)'));
            s.push(spec('sys_update_version', 'nameIN' + inNames, 'sys_update_version'));
            s.push(spec('sys_metadata_delete', 'sys_update_nameIN' + inNames, 'sys_metadata_delete'));
        }
        // Varianti di nome storiche (es. sys_choice_<tabella>_null della v1.4.0) e voci
        // DELETE con target non riconoscibile (es. quella del sys_choice_set).
        for (var nv = 0; nv < TABLES.length; nv++) {
            s.push(spec('sys_update_xml', 'nameLIKE' + TABLES[nv], 'sys_update_xml name variants ' + TABLES[nv]));
            s.push(spec('sys_update_version', 'nameLIKE' + TABLES[nv], 'sys_update_version name variants ' + TABLES[nv]));
            s.push(spec('sys_metadata_delete', 'sys_update_nameLIKE' + TABLES[nv], 'sys_metadata_delete name variants ' + TABLES[nv]));
        }
        if (remoteSets.length) {
            s.push(spec('sys_update_xml', 'remote_update_setIN' + remoteSets.join(','), 'sys_update_xml in NPU remote sets'));
            s.push(spec('sys_remote_update_set', 'sys_idIN' + remoteSets.join(','), 'sys_remote_update_set NPU'));
        }
        if (localSets.length) {
            s.push(spec('sys_update_xml', 'update_setIN' + localSets.join(','), 'sys_update_xml in NPU local sets'));
            s.push(spec('sys_update_set', 'sys_idIN' + localSets.join(','), 'sys_update_set NPU'));
        }
        return s;
    }

    // F10 — in 'execute' ogni cancellazione nota si verifica prima della prima.
    if (MODE === 'execute') {
        var pre = runtimeSpecs.concat(leftoverSpecs, historySpecs(historyNames)), nRef = 0;
        for (var pv = 0; pv < pre.length; pv++) {
            var vd = verdict(pre[pv]);
            if (vd.why) { nRef++; log('REFUSED ' + pre[pv].label + ': ' + vd.why); }
        }
        if (nRef) {
            log('STOPPED before any deletion: ' + nRef + ' deletion(s) refused (see REFUSED above). Nothing was deleted.');
            flush(true);
            return;
        }
    }

    // --- 2) Dati runtime --------------------------------------------------
    purgeAll(runtimeSpecs);

    // --- 3) Oggetti dell'app ---------------------------------------------
    // Risolve ogni nome nel record reale: <tabella>_<sys_id> per i nomi con
    // sys_id, sys_metadata.sys_update_name per dizionario ed etichette.
    var targets = [], unresolved = [];
    for (var i = 0; i < nameList.length && !halted; i++) {
        var nm = nameList[i], m = nm.match(/^(.+)_([0-9a-f]{32})$/);
        if (m) {
            targets.push({ table: m[1], id: m[2], name: nm });
        } else if (nm.indexOf('sys_choice_') === 0) {
            continue;   // gestite a parte: sys_choice non ha un record per nome
        } else {
            var md = new GlideRecord('sys_metadata');
            md.addQuery('sys_update_name', nm);
            md.setLimit(1);
            md.query();
            if (md.next()) {
                targets.push({ table: str(md.getValue('sys_class_name')), id: str(md.getUniqueValue()), name: nm });
            } else {
                unresolved.push(nm);
            }
        }
    }
    targets.sort(function (a, b) {
        var ia = ORDER.indexOf(a.table), ib = ORDER.indexOf(b.table);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });

    var deleted = 0, missing = 0, skipped = [], failed = [], notAllowed = [];
    for (var j = 0; j < targets.length && !halted; j++) {
        var t = targets[j];
        if (t.table === 'sys_dictionary') { skipped.push(t.name); continue; }  // cade con la tabella
        if (ALLOWED.indexOf(t.table) < 0) { notAllowed.push(t.name + ' (' + t.table + ')'); continue; }  // F9
        var gr = new GlideRecord(t.table);
        if (!gr.isValid() || !gr.get(t.id)) { missing++; continue; }
        if (MODE !== 'execute') { deleted++; continue; }
        if (gr.deleteRecord()) { deleted++; } else { failed.push(t.name); }
    }
    log((MODE === 'execute' ? 'deleted ' : 'would delete ') + deleted + '  app records (' +
        missing + ' already absent, ' + skipped.length + ' dictionary entries left to the table drop)');
    if (unresolved.length) { log('not found by sys_update_name (already absent): ' + unresolved.length); }
    if (notAllowed.length) { log('unexpected (resolved to a table outside the allowlist), not deleted: ' + notAllowed.join(', ')); }
    if (failed.length) {
        // Ci si ferma prima della storia: l'inventario nasce dagli update set NPU,
        // se li cancellassimo ora una seconda esecuzione non saprebbe piu' cosa togliere.
        log('FAILED (elevate to security_admin and rerun): ' + failed.join(', '));
        log('STOPPED before steps 3b-4: update sets kept so the rerun can rebuild the inventory');
        flush(true);
        return;
    }
    purgeAll(leftoverSpecs);

    // --- 4) Storia ---------------------------------------------------------
    // Le cancellazioni a cascata colpiscono record che non stanno in nessun update
    // set NPU (ruoli ACL snc_internal creati dal fallback di piattaforma,
    // ua_table_licensing_config creato con la tabella): si riconoscono dalla voce
    // DELETE catturata sul target dell'app, ovunque sia finita. Sono dell'app per
    // costruzione (il record l'ha gia' cancellato la piattaforma): l'allowlist F9
    // vale per i record catturati negli update set NPU, non per queste voci.
    var DELETE_TARGETS = 'action=DELETE^target_nameSTARTSWITH' + TABLES.join('^ORtarget_nameSTARTSWITH') +
                         '^ORtarget_nameSTARTSWITHpgi_plugin_updater';
    var cascade = 0;
    if (!halted) {
        var cn = values('sys_update_xml', DELETE_TARGETS, 'name');
        for (var c = 0; c < cn.length; c++) {
            if (badName(cn[c])) { continue; }
            if (!names[cn[c].toLowerCase()]) { names[cn[c].toLowerCase()] = cn[c]; historyNames.push(cn[c]); cascade++; }
        }
    }
    log('cascade-deleted names added to history cleanup: ' + cascade);
    if (!historyNames.length) { log('no app names in the inventory: name-based history purges skipped (F12)'); }
    purgeAll(historySpecs(historyNames));

    if (MODE === 'dryrun') { log('inventory:\n  ' + nameList.join('\n  ')); }
    if (halted) {
        log('STOPPED after a refused deletion: the deletions after it were skipped and the NPU update sets were kept, so a rerun can rebuild the inventory.');
        flush(true);
        return;
    }
    flush(false);
})();
