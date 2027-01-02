/**
 * Now Plugin Updater 2.0 — controllo del service user su un'istanza TARGET (R4, Fase 2.4)
 * Autore: Gianmario Marongiu
 * ---------------------------------------------------------------------------
 * PERCHE'
 * Il connection test della console vede solo l'esito HTTP. Un 401 con la
 * password giusta ha cause che si vedono solo dal target: la password non e'
 * stata salvata (una password che non rispetta la password policy viene
 * memorizzata VUOTA, senza errore), manca il ruolo richiesto dalla restrizione
 * Basic, l'account e' bloccato. Questo script le controlla.
 *
 * COME SI USA
 * Sull'istanza target, come admin: System Definition > Scripts - Background,
 * scope global. Imposta USER_NAME e premi Run script. Non scrive nulla.
 *
 * COSA NON FA
 * Non crea ne' modifica utenti, ruoli o credenziali. Non stampa mai la password
 * ne' il suo hash: dice solo se una password e' memorizzata.
 */
var USER_NAME = 'svc_npu_console';

(function () {
    var REQUIRED = ['admin', 'sn_cicd.sys_ci_automation'];
    var BASIC_ROLE = 'snc_basic_auth_api_access';
    var out = [], problems = 0, notes = 0;
    function line(s) { out.push(s); }
    function problem(s) { problems++; line('PROBLEM ' + s); }
    function note(s) { notes++; line('NOTE    ' + s); }
    function good(s) { line('ok      ' + s); }
    function prop(name) {
        var p = new GlideRecord('sys_properties');
        p.addQuery('name', name);
        p.setLimit(1);
        p.query();
        return p.next() ? '' + (p.getValue('value') || '') : null;
    }
    function isTrue(v) { v = '' + v; return v === 'true' || v === '1'; }
    function done() {
        line('RESULT ' + (problems ? problems + ' problem(s)' : 'OK') + (notes ? ', ' + notes + ' note(s)' : ''));
        gs.info('[NPU service user check] ' + USER_NAME + ' on ' + gs.getProperty('instance_name') + '\n' + out.join('\n'));
    }

    var u = new GlideRecord('sys_user');
    u.addQuery('user_name', USER_NAME);
    u.setLimit(2);
    u.query();
    if (!u.next()) { problem('No user ' + USER_NAME + ' on this instance.'); return done(); }
    if (u.hasNext()) { problem('More than one user is named ' + USER_NAME + '.'); return done(); }

    if (isTrue(u.getValue('active'))) { good('active'); } else { problem('The user is not active.'); }
    if (isTrue(u.getValue('locked_out'))) { problem('The user is locked out: unlock it after fixing the cause of the failed logins.'); } else { good('not locked out'); }
    var fa = parseInt(u.getValue('failed_attempts'), 10) || 0;
    if (fa > 0) { note(fa + ' failed login attempt(s) recorded.'); } else { good('no failed login attempts'); }
    // Solo se e' presente: valore e hash non escono mai dallo script.
    var stored = !!u.getValue('user_password');
    if (stored) { good('a password is stored'); }
    else { problem('NO password is stored. A password that does not satisfy the password policy is saved empty without an error: set a long password with upper and lower case, digits and symbols, then run this script again.'); }
    if (isTrue(u.getValue('web_service_access_only'))) { good('Web service access only'); }
    else { note('The user is not "Web service access only": recommended, so that the account cannot log in to the UI.'); }

    var names = {};
    var r = new GlideRecord('sys_user_has_role');
    r.addQuery('user', u.getUniqueValue());
    r.setLimit(1000);
    r.query();
    while (r.next()) { names['' + r.getDisplayValue('role')] = true; }   // display value del ruolo = nome
    for (var i = 0; i < REQUIRED.length; i++) {
        if (names[REQUIRED[i]]) { good('role ' + REQUIRED[i]); } else { problem('Missing role ' + REQUIRED[i] + '.'); }
    }
    var enforce = prop('glide.authenticate.basic_auth.restriction.enforce');
    var allowed = prop('glide.authenticate.basic_auth.allowed_roles');
    var restricted = enforce !== null && isTrue(enforce);
    line('info    Basic authentication restriction: ' + (restricted ? 'enforced' : 'not enforced') +
         (allowed !== null ? ', allowed roles: ' + (allowed || '(none)') : ''));
    var allowedList = ('' + (allowed || '')).split(',');
    var hasAllowed = false;
    for (var j = 0; j < allowedList.length; j++) { if (names[allowedList[j].trim()]) { hasAllowed = true; } }
    if (names[BASIC_ROLE] || hasAllowed) { good('may use Basic authentication'); }
    else if (restricted) { problem('Basic authentication is restricted and the user has none of the allowed roles (' + (allowed || BASIC_ROLE) + '): every Basic call answers 401.'); }
    else { note('The user lacks ' + BASIC_ROLE + ': Basic works now, but stops working if the restriction is enforced.'); }

    // OAuth 2.0 client credentials: client con questo utente come OAuth Application User.
    var ent = new GlideRecord('oauth_entity');
    if (ent.isValid()) {
        ent.addQuery('user', u.getUniqueValue());
        ent.setLimit(20);
        ent.query();
        var nEnt = 0;
        while (ent.next()) {
            nEnt++;
            var nm = '' + ent.getValue('name');
            if (!isTrue(ent.getValue('active'))) { note('OAuth client "' + nm + '" is not active.'); continue; }
            var m = new GlideAggregate('oauth_entity_auth_scope_mapping');
            m.addQuery('oauth_entity', ent.getUniqueValue());
            m.addAggregate('COUNT');
            m.query();
            var nMap = m.next() ? parseInt(m.getAggregate('COUNT'), 10) : 0;
            if (nMap) { good('OAuth client "' + nm + '" has ' + nMap + ' auth scope link(s)'); }
            else { problem('OAuth client "' + nm + '" has no auth scope link: calls answer 403 "Access to unscoped api is not allowed". Link the auth scope useraccount.'); }
        }
        if (nEnt) {
            var cc = prop('glide.oauth.inbound.client.credential.grant_type.enabled');
            if (cc !== null && isTrue(cc)) { good('client credentials grant enabled'); }
            else { problem('The property glide.oauth.inbound.client.credential.grant_type.enabled is not true: the client credentials grant is refused.'); }
        } else {
            line('info    no OAuth client runs as this user (Basic only)');
        }
    }
    return done();
})();
