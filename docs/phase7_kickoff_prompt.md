# Prompt di avvio — Fase 7 (nuova chat)

Da incollare come primo messaggio di una nuova sessione di Claude Code su questo progetto.

```
Progetto Now Plugin Updater 2.0 (branch release/2.0). Le Fasi 0–5 sono chiuse: la Fase 5, fusa con la 6, si è chiusa il 2027-01-01, commit 92af09b. Adesso tocca alla Fase 7 (Packaging & certification).

Leggi prima:
- CLAUDE.md, in particolare il modello a perimetro: un'approvazione per fase con perimetro di scrittura, letture libere, al massimo 1+1 installazioni reali, un deploy per fase, un commit per passo.
- v200_spec.md: §7 (riga della Fase 7 e criteri di uscita), §7.4 (esito della Fase 5), §11 (istanze).
- docs/phase7_prep.md: la preparazione offline della Fase 7 (inventario degli update set, piano 7.1–7.10, test ATF, rischi).
- La memoria: project-npu-v2-phase5-progress, servicenow-now-sdk-exec-deploy, servicenow-update-set-lineage, servicenow-update-set-xml-export, servicenow-global-app-reset.

Compito: proporre il piano della Fase 7 con il suo perimetro di scrittura (istanze, update set, record, installazioni, utenti di test, modifiche temporanee con il loro ripristino, cleanup). Non scrivere sulle istanze prima della mia approvazione del piano; le letture sono libere.

Il piano deve coprire:
1. I gap di preparazione:
   - G1: il job "Plugin Updater - Monitor Batches" è catturato solo alla versione 1.7.2, che chiama il metodo rimosso monitorBatches();
   - G2: il job "Plugin Updater - Fleet Snapshot" non è in nessun update set;
   - G3: gli script dei job non sono in src/;
   - G4: rifare l'inventario degli update set dopo la Fase 5: c'è il nuovo set "Now Plugin Updater 2.0.0 - Phase 5", 21 voci, sys_id 1fafa3c9876d1310188eeace8bbb3514;
   - G5: congelare src/ prima dell'export.
2. Update set 2.0 costruito sulla linea del 1.7.2 pubblicato (merge nativo). Obiettivo: installazione da zero su empgmarongiu1 e upgrade 1.7.2 → 2.0 con 0 problemi di preview.
3. Test ATF (AR6). Il runner ATF è spento (sn_atf.runner.enabled=false): serve una decisione su come attivarlo e poi ripristinarlo.
4. Aggiornamento di spec, README e landing page (che si pubblica da sola con il push su main).
5. Cleanup dei record di test lasciati dalla Fase 5: utente npu.viewer.test (8fdf270d876d1310188eeace8bbb352b) e i 4 batch di test.
6. Punti già assegnati alla Fase 8, da non rifare ora: lato che fallisce dei controlli del pre-flight dal vivo, test "PF bad host", pannello laterale e tema scuro di Polaris.

Strumenti:
- Deploy e test senza browser con `python3 -I tools/snexec.py <istanza> <file.js>` (now-sdk exec, credenziali solo da ~/.config/jarvis/instances.json) e con il kit manifest in tools/deploy/ (build.js + deploy.tpl.js, esempi phase5*.json).
- Se il browser del MCP Playwright è bloccato, usa un Chromium headless tuo (dettagli nella memoria servicenow-now-sdk-exec-deploy).
- Test offline: node tools/harness.js (465/465) e node tools/check.js.

Fai le domande che ti servono, poi presentami il piano della Fase 7 con il perimetro per l'approvazione.
```
