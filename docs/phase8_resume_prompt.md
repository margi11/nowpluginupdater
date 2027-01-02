Progetto Now Plugin Updater 2.0 (branch release/2.0). La Fase 8 (test per il GA) è in corso: piano e perimetro di scrittura approvati il 2027-01-02, registrati in v200_spec.md §7.6. Non ripresentare il piano: riprendi da dove è arrivata.

Leggi: CLAUDE.md, v200_spec.md §7.6, docs/phase8_kickoff_prompt.md, la memoria project-npu-v2-phase8-progress.

Fatto:
- 8.0, 8.1 (Australia come console: upgrade 1.7.2 → 2.0.0, ATF 6/6, Brazil come remoto), 8.2–8.4 (tema Polaris e "Installing" sulle suite, deploy nello update set "Now Plugin Updater 2.0.0 - Phase 8" f0ace25d87e59310188eeace8bbb3563, tutti i controlli del pre-flight visti fallire; installazione reale locale 1 di 2: sn_uibtk_commons su empgmarongiu1).
- 8.5, da registrare nella spec: tema scuro su tutti i tab; larghezze 480 e 380 px usabili; POST rifiutata: con 403 la pagina dice "sessione scaduta" (scelta voluta), con 400 "The platform refused…" e righe failed; POST persa e piano Invalid provati (versione 99.99.99, nessuna installazione): il job monitor aggancia il piano da sé alla scadenza del claim (10 min).
- "Cancel queued" (4.9a): test a tempo lanciato alle 09:09:55 UTC del 2027-01-02, click previsto alle 09:19:58. Esito in /private/tmp/claude-502/-Users-gianmario-marongiu-Library-CloudStorage-OneDrive-ServiceNow-ClaudeProjects-NowPluginUpdater/9f266823-0f4e-4f87-ae71-6d220c949295/tasks/b1vn5fucq.output (righe "cancel at" e "after") e nelle righe di log dell'ultimo batch. Riuscito se il Monitor dice che le installazioni erano già in coda sulla piattaforma. Se il processo si è interrotto, ripetilo (job monitor al secondo :50, claim al secondo :55) oppure registra che resta provato offline.

Da decidere (chiedimelo subito se non ho già risposto): secondo deploy, solo UI Page pgi_plugin_updater, stesso update set. Correzioni committate ma non deployate: Guida (sezione "6 · Suites" prima di "Overview", presente dalla 137a184) e tabelle con fondo Polaris in tema scuro. Harness 469/469. Manifest: tools/deploy/phase8.json (portare files alla sola UI Page e baseRev a 0b431f0).

Restano:
- 8.6: XML di release ricostruito sulla stessa linea (merge del set di release con quello di Fase 8), lineage_check contro 1.7.2 e contro l'XML attuale, manifest; due reset di NPU su empgmarongiu1 (installazione da zero e upgrade da 1.7.2, con ATF); ricreare le istanze registrate (alias NPU_Target_Australia e il Brazil esistente); upgrade di Australia alla build finale.
- Installazioni reali rimaste, dopo l'upgrade di Australia: 1 locale da console Australia (possibilmente una suite da 1 pacchetto, per verificare "Installing") e 1 remota da Australia a Brazil, osservando da empgmarongiu1 l'esclusione per "install in corso" sul remoto.
- 8.7: README (upgrade: lineage offline coperta da 1.6.5–1.7.1; 1.4.3 una voce fuori, 1.6.2–1.6.4 21–26 fuori; pannello laterale Polaris provato solo per larghezza), index.html con il nuovo XML, spec.
- Cleanup: su Australia set ATF, alias/credenziale/connessione NPU_Target_Brazil e riga istanza Brazil (la 2.0.0 resta); su demobcrmeraptor172149 l'utente svc_npu_australia. main e landing pubblicata: non toccare.

Strumenti: driver headless della chat precedente in /private/tmp/claude-502/s/186843711472/scratchpad (br.js login+Chromium, import.js, rusact.js preview/commit, atf.py, smoke.js, ver.js); tools/snexec.py; tools/deploy/build.js. Per cambiare il picker: PUT /api/now/ui/concoursepicker/application {app_id}.
