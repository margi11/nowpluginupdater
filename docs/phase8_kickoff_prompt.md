Progetto Now Plugin Updater 2.0 (branch release/2.0). La Fase 7 (Packaging & certification) è stata eseguita il 2027-01-02 con tutti i criteri di uscita soddisfatti (commit 3b9c9bb); registra la sua chiusura nella spec con il primo commit della Fase 8. Adesso tocca alla Fase 8, la campagna di test per il GA.

Leggi prima:
- CLAUDE.md, in particolare il modello a perimetro: un'approvazione per fase con perimetro di scrittura, letture libere, al massimo 1+1 installazioni reali, un deploy per fase, un commit per passo.
- v200_spec.md: §7 (riga della Fase 8), §7.4 e §7.5 (cosa è stato provato e cosa no), §8 (criteri di accettazione), §11 (istanze).
- docs/v200_history.md §7.3: i punti lasciati aperti alla chiusura della Fase 4.
- La memoria: project-npu-v2-phase7-progress, project-npu-v2-phase5-progress, servicenow-now-sdk-exec-deploy, servicenow-update-set-lineage, servicenow-global-app-reset.

Compito: proporre il piano della Fase 8 con il suo perimetro di scrittura (istanze, update set, record, installazioni, utenti di test, modifiche temporanee con il loro ripristino, cleanup). Non scrivere sulle istanze prima della mia approvazione del piano.

Già assegnati alla Fase 8:
- lato che fallisce dei controlli del pre-flight dal vivo (picker, coda, install in corso, remoto, demo data; "Store download disabled" resta solo offline, deciso il 2027-01-01);
- test "PF bad host";
- pannello laterale e tema scuro di Polaris (il tema scuro di Polaris oggi non viene rilevato).

Candidati da valutare, dicendomi per ciascuno se lo includi e perché:
- Australia come console; upgrade da versioni più vecchie della 1.7.2 (dichiarati "non provati" nel README);
- dalla Fase 4: una riga di suite locale mostra "Queued 0%" mentre installa; failRows locale non salta le righe con un piano; il fix di "Cancel queued" (4.9a) non è mai stato provato su un'istanza; suite con dipendenze esterne, POST persa o rifiutata e piano Invalid provati solo offline;
- release della coda sull'istanza remota (PG2b, oggi sola lettura).

Stato di partenza:
- empgmarongiu1: 2.0.0 aggiornata dalla 1.7.2, set ATF installato, istanze Brazil (demobcrmeraptor172149) e Australia (democrmfalectriae163723) registrate, sn_atf.runner.enabled=false.
- Release: NowPluginUpdater200.xml (275 oggetti) e NowPluginUpdater200_ATF.xml.
- Se la campagna richiede una correzione al codice, l'XML di release va ricostruito sulla stessa linea (update_guid_history), ricontrollato con tools/lineage_check.js e tools/manifest_200.txt, riprovato da zero e in upgrade, e reincorporato in index.html. Mettilo nel piano.
- La landing e il merge su main (che la pubblica) si fanno al GA, dopo la Fase 8, con una mia approvazione separata.

Strumenti:
- python3 -I tools/snexec.py <istanza> <file.js> per script senza browser; kit di deploy in tools/deploy/. Uno script lungo (il reset) supera il timeout del client ma termina sull'istanza: controlla in lettura, non rilanciare.
- Chromium headless proprio con i cookie di .playwright-mcp/sn_login.py (da cancellare dopo l'uso) per UI, import/preview/commit ed export.
- ATF senza browser con POST /api/sn_cicd/testsuite/run.
- Test offline: node tools/harness.js (466/466) e node tools/check.js.

Fai le domande che ti servono, poi presentami il piano della Fase 8 con il perimetro per l'approvazione.
