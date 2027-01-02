Progetto Now Plugin Updater 2.0 (branch release/2.0). La Fase 8 (test per il GA) è in corso: piano e perimetro di scrittura approvati il 2027-01-02, registrati in v200_spec.md §7.6. Non ripresentare il piano: riprendi da dove è arrivata.

Leggi: CLAUDE.md, v200_spec.md §7.6, la memoria project-npu-v2-phase8-progress.

Fatto:
- 8.0–8.5 chiusi e registrati nella spec (secondo deploy della sola UI Page approvato ed eseguito il 2027-01-02). Installazione reale locale 1 di 2: sn_uibtk_commons su empgmarongiu1.
- 8.6, in parte:
  - NowPluginUpdater200.xml ricostruito (commit 15499d1): 275 voci, SHA-256 896f735bf01fd107…; lineage_check verde contro 1.7.2 (con manifest) e contro la 2.0.0 precedente. Dopo il merge una voce aveva il nome ..._install_log_NULL: riportato a ..._null prima dell'export.
  - Reset #1 di NPU su empgmarongiu1: CLEAN. Installazione da zero del nuovo XML: 275 inserite, 0 aggiornate, 0 collisioni, 0 problemi di preview, committata.

Stato alla fine della sessione: l'ultimo blocco è fallito per l'istanza non raggiungibile (502, poi timeout; login.do di nuovo 200 a fine sessione). Non eseguiti: verifica del codice contro src/, import di NowPluginUpdater200_ATF.xml, suite ATF (la POST di avvio è andata in timeout: controlla in lettura se esiste un risultato). sn_atf.runner.enabled=false.

Restano:
- 8.6: sull'installazione da zero, verifica codice + import ATF + suite; eliminare i record ATF; reset #2; 1.7.2 (Old Releases/), upgrade al nuovo XML, ATF; ricreare le righe istanza (Brazil: alias 0a044f7d87ddd310188eeace8bbb35d0, https://demobcrmeraptor172149.service-now.com; Australia: alias 4a8dc3dc872d5b50188eeace8bbb3539, https://democrmfalectriae163723.service-now.com); upgrade di Australia alla build finale.
- Installazioni reali, dopo l'upgrade di Australia: 1 locale da console Australia (possibilmente una suite da 1 pacchetto, per verificare "Installing") e 1 remota da Australia a Brazil, osservando da empgmarongiu1 l'esclusione per "install in corso" sul remoto.
- 8.7: README (upgrade: lineage offline coperta da 1.6.5–1.7.1; 1.4.3 una voce fuori, 1.6.2–1.6.4 21–26 fuori; pannello laterale Polaris provato solo per larghezza), index.html con il nuovo XML, Update-Sets/README.md se cambia qualcosa, spec (esito 8.6 e 8.7).
- Cleanup: su Australia set ATF, alias/credenziale/connessione NPU_Target_Brazil e riga istanza Brazil (la 2.0.0 resta); su demobcrmeraptor172149 l'utente svc_npu_australia. main e landing pubblicata: non toccare.

Strumenti (script in /private/tmp/claude-502/s/789114696314/scratchpad, possono sparire a un riavvio):
- imp.js <alias> <xml assoluto> <nome set> <voci> (upload, preview, commit se pulito); mkver.py rigenera ver.js da src/; atfon.js/atfoff.js; delatf.js (aggiorna SET con il sys_id del nuovo set locale "NPU 2.0 ATF"); reset_dry.js/reset_exec.js/reset_verify.js (copie di src/fix_scripts/reset_npu_instance.js con MODE cambiato).
- In /private/tmp/claude-502/s/186843711472/scratchpad: br.js (login + Chromium headless), atf.py <alias>, smoke.js.
- tools/snexec.py; tools/deploy/build.js.
