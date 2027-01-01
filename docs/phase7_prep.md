# Phase 7 preparation — Packaging & certification (NPU 2.0)

**Prepared:** 2027-01-01, offline. **Sources:** read-only Table API queries on `empgmarongiu1` (console) the same day, plus an offline parse of `NowPluginUpdater172.xml` and `.playwright-mcp/candidate/phase0_candidate.xml`. Nothing was written to any instance.
**Legend:** ✔ = measured today · ~ = to verify · ◐ = partly verified.
**Scope:** spec `v200_spec.md` §7 (Phase 7 row), §6, §8; lessons listed at the end.

---

## 1. Inventory of NPU update sets on `empgmarongiu1`

28 sets match `name LIKE "Plugin Updater"` ✔: 2 sets created by commits (`complete`) and 26 dev sets (`in progress`). There are no Phase 0.x dev sets on the console: Phase 0 was developed on `demobcrmeraptor172149` and reached the console as the *candidate*. No sets exist for steps 2.3, 3.9, 4.0, 4.1 and 4.6, which had no code. There are no Phase 5 sets yet.

| Set | sys_id | State | Created | # | Entries by type |
|---|---|---|---|---|---|
| Now Plugin Updater v1.7.2 (commit of the published XML) | `b26eb9b98715d310188eeace8bbb355a` | complete | 2026-12-22 08:23 | 59 | Dictionary 22, Field Label 16, Access Roles 9, ACL 5, Table 1, Choice 1, Menu 1, Module 1, Sched. Job 1, SI 1, UI Page 1 |
| … 2.0.0 - Phase 0 candidate (commit) | `fa5ff9fd8715d310188eeace8bbb35b2` | complete | 2026-12-22 08:27 | 104 | Dictionary 32, Field Label 32, Access Roles 12, ACL 12, SI 7, Table 3, Auto Flush 2, DM Policy 2, Choice 1, UI Page 1 |
| … Phase 2.1 | `37609c1087251b50188eeace8bbb35d0` | in progress | 2026-12-29 18:47 | 39 | Dictionary 13, Field Label 13, ACL 4, Access Roles 4, BR 2, Table 1, SI 1, **System Property 1** |
| … Phase 2.2 | `3a84541c87251b50188eeace8bbb3520` | in progress | 2026-12-29 19:05 | 1 | SI 1 |
| … Phase 2.4 | `bcc0a31887219b50188eeace8bbb3537` | in progress | 2026-12-30 09:58 | 3 | SI 3 |
| … Phase 2.5 | `d776e3dc83695b5076f69320ceaad33f` | in progress | 2026-12-30 10:23 | 9 | SI 9 |
| … Phase 2.6 | `6bbcebd087259b50188eeace8bbb35d7` | in progress | 2026-12-30 10:50 | 4 | SI 4 |
| … Phase 2.7 | `3870b35883e95b5076f69320ceaad38e` | in progress | 2026-12-30 11:06 | 6 | SI 6 |
| … Phase 2.8 | `6026fb9087e59b50188eeace8bbb35c4` | in progress | 2026-12-30 11:31 | 4 | SI 4 |
| … Phase 2.9 | `8bf87f1887e59b50188eeace8bbb356a` | in progress | 2026-12-30 11:43 | 4 | SI 4 |
| … Phase 2.10 | `b60dff1083ad5b5076f69320ceaad36a` | in progress | 2026-12-30 12:01 | 2 | SI 1, BR 1 |
| … Phase 2.11 | `6b3f3f5483ad5b5076f69320ceaad3a1` | in progress | 2026-12-30 12:11 | 4 | SI 3, UI Page 1 |
| … Phase 3.1 | `1f23d46483619b5076f69320ceaad38c` | in progress | 2026-12-30 13:38 | 47 | Dictionary 18, Field Label 18, ACL 4, Access Roles 4, Table 1, **System Property 2** |
| … Phase 3.2 | `365554a883619b5076f69320ceaad3f5` | in progress | 2026-12-30 13:47 | 3 | SI 3 |
| … Phase 3.3 | `3818546083a19b5076f69320ceaad313` | in progress | 2026-12-30 13:59 | 1 | UI Page 1 |
| … Phase 3.4 | `f1da542883a19b5076f69320ceaad3e7` | in progress | 2026-12-30 14:11 | 3 | SI 2, UI Page 1 |
| … Phase 3.5 | `837e186c83a19b5076f69320ceaad3a6` | in progress | 2026-12-30 14:27 | 3 | SI 2, UI Page 1 |
| … Phase 3.6 | `ef20ece083e19b5076f69320ceaad38b` | in progress | 2026-12-30 14:35 | 3 | SI 3 |
| … Phase 3.7 | `c9736ce083e19b5076f69320ceaad305` | in progress | 2026-12-30 14:49 | 1 | UI Page 1 |
| … Phase 3.8 | `fea7606483259b5076f69320ceaad349` | in progress | 2026-12-30 15:07 | 1 | UI Page 1 |
| … Phase 3.10 | `114238e883659b5076f69320ceaad300` | in progress | 2026-12-30 15:54 | 6 | SI 5, UI Page 1 |
| … Phase 4.2 | `f0c181a48761db50188eeace8bbb352a` | in progress | 2026-12-30 17:01 | 9 | Dictionary 4, Field Label 4, Choice 1 |
| … Phase 4.3 | `11258da483299b5076f69320ceaad3a3` | in progress | 2026-12-30 17:16 | 10 | SI 10 |
| … Phase 4.4 | `b39ffcf8836d1f5076f69320ceaad3ec` | in progress | 2026-12-31 11:31 | 4 | SI 3, UI Page 1 |
| … Phase 4.5 | `b903557087e55f50188eeace8bbb3527` | in progress | 2026-12-31 12:55 | 7 | SI 6, UI Page 1 |
| … Phase 4.7 | `424f464587691390188eeace8bbb3546` | in progress | 2027-01-01 11:57 | 12 | SI 8, Dictionary 2, Field Label 2 |
| … Phase 4.8 | `c8978bc98329131076f69320ceaad345` | in progress | 2027-01-01 16:03 | 2 | SI 1, UI Page 1 |
| … Phase 4.9 | `9a53930183a9131076f69320ceaad371` | in progress | 2027-01-01 16:54 | 2 | SI 1, UI Page 1 |

Totals ✔: **353 entries** (59 + 104 + 190 dev). All are `INSERT_OR_UPDATE`; there is no `DELETE` entry. The matching retrieved sets are `sys_remote_update_set` `c81ed494…` (v1.7.2) and `3b5b3939…` (candidate), both `committed`.

## 2. Cross-set analysis

**2.1 Unique objects.** The 190 dev entries cover **113 objects**, so 77 entries are superseded versions. The union of all 28 sets is **265 objects**: 59 from 1.7.2, plus 102 new in the candidate, plus 104 new in the dev sets. Without the 3 properties (§2.3) the release carries **262 objects**. With the Fleet Snapshot job (G2) it carries 263, before Phase 5 adds its own objects.

**2.2 Objects captured in several sets.** The native merge keeps the latest version (~ confirm after the merge by checking this table).

| Object | Sets (count) | Winner (latest `sys_updated_on`) |
|---|---|---|
| SI `PluginUpdaterAjax` (`37d62d14…`) | 1.7.2, cand, 2.4 2.5 2.6 2.7 2.9 2.11 3.2 3.4 3.5 3.6 4.3 4.4 4.5 4.7 (16) | 4.7 · 2027-01-01 12:20:26 |
| UI Page `pgi_plugin_updater` (`c14be11c…`) | 1.7.2, cand, 2.11 3.3 3.4 3.5 3.7 3.8 3.10 4.4 4.5 4.8 4.9 (13) | 4.9 · 2027-01-01 16:54:58 |
| SI `NPUInstallLog` | cand, 2.5 2.7 2.8 2.11 3.6 3.10 4.3 4.4 4.5 4.7 4.8 (12) | 4.8 · 2027-01-01 16:03:28 |
| SI `NPUReconciler` | cand, 2.5 2.7 2.8 2.11 3.10 4.3 4.5 4.7 4.9 (10) | 4.9 · 2027-01-01 16:54:58 |
| SI `NPURemoteAdapter` | 2.6 2.7 2.8 2.9 4.3 4.5 4.7 (7) | 4.7 · 11:59:47 |
| SI `NPUBase` | cand, 2.5 2.7 3.2 3.10 4.3 4.7 (7) | 4.7 · 11:59:45 |
| SI `NPUCatalog` | cand, 2.5 2.6 2.7 3.10 4.3 4.5 (7) | 4.5 · 2026-12-31 12:55:50 |
| SI `NPUInstances` | 2.1 2.4 2.5 2.8 2.10 4.3 (6) | 4.3 · 2026-12-30 17:16:43 |
| SI `NPURemote` | 2.2 2.4 2.6 4.3 4.7 (5) | 4.7 · 11:59:46 |
| SI `NPUFleet` | 3.2 3.4 3.5 3.6 3.10 (5) | 3.10 · 2026-12-30 15:54:14 |
| SI `NPULocalAdapter` | 2.5 4.3 4.5 4.7 (4) | 4.7 · 11:59:46 |
| SI `NPUStoreSync` | cand, 2.5 2.9 (3) | 2.9 · 2026-12-30 11:43:58 |
| SI `NPUQueueHealth` | cand, 2.5 2.9 (3) | 2.9 · 2026-12-30 11:43:57 |
| SI `NPUSchedule` | 4.3 4.4 (2) | 4.4 · 2026-12-31 11:31:02 |
| BR `NPU - Validate instance` | 2.1 2.10 (2) | 2.10 · 2026-12-30 12:01:40 |
| Choice list `install_log.u_status` | 1.7.2, 4.2 (2) | 4.2 · 2026-12-30 17:01:59 |

Single-set objects: SI `NPUSuite` (4.7) and BR `NPU - Protect instance delete` (2.1). All other objects (dictionary entries, labels, tables, ACLs, ACL roles, choices, Table Cleaner rules) are in exactly one set.

**2.3 Entries that do not belong in the release.**
- **Platform noise:** none ✔. None of the 28 sets holds MetricBase, Task Filter, ECC Queue Authorization Policy, or any type other than app metadata. This is a snapshot: noise comes back every hour (lesson), so sweep again right before close, merge and export.
- **System Property entries (3):** `npu.remote.allowed_hosts` (2.1), `npu.fleet.snapshot_minutes` and `npu.fleet.live_refresh_seconds` (3.1).
  - Their live values equal the code defaults ✔ (`*.service-now.com`, 15, 20).
  - `tools/lineage_check.js` fails on any `sys_properties_*` entry.
  - Rule from v1 §18.3.3: shipping a property resets the admin's value on every upgrade.
  - **Default: leave all 3 out of the release.**
- **Environment records, correctly outside the NPU sets:** 12 `Default` entries ✔, covering the aliases `NPU_PG1_Target1`, `NPU_Target_Australia` and `NPU_Target_Loopback`, their connection mappings, and the DELETEs of the PG1b/Spike aliases and OAuth entities. None of these may ever enter the release set.

**2.4 Gaps: NPU records on the instance that are in no set, or in the set with a stale payload.**

| # | Record | Finding | Severity |
|---|---|---|---|
| G1 | `sysauto_script` **Plugin Updater - Monitor Batches** `4b2edfa0…` | The live script is 2.0 (`new global.NPUBase()._reconciler().runJob()`, written by hand in J1 on 2026-12-22 08:36). Its only `sys_update_version` and its only `sys_update_xml` are the **1.7.2 payload** (hash `29780841`), which calls `PluginUpdaterAjax().monitorBatches()`, and SEC2 removed that method. If shipped as is, the monitor is broken on every install and upgrade. | high |
| G2 | `sysauto_script` **Plugin Updater - Fleet Snapshot** `4f5594a8…` | Created 2026-12-30 13:47 (step 3.2). It has no `sys_update_xml` and no `sys_update_version` (`update_synch=false`). A from-scratch install would have no snapshot job, so the Home would never refresh. | high |
| G3 | Job scripts | Not in `src/`, so there is no source of truth and `lineage_check.js` cannot compare them. | medium |
| G4 | Phase 5 objects | Not built yet: the viewer role (RO1) with its `sys_security_acl_role` rows, `u_preflight`, `install_log.u_relaunch_of` and the pre-flight property. The inventory must be re-run after Phase 5. | planned |
| G5 | Working tree | `src/script_include/PluginUpdaterAjax.js` is modified and uncommitted (Phase 5 in progress). `src/` must be frozen before the export. | process |

**Checked, no gap ✔:**

| What | Count | Detail |
|---|---|---|
| Dictionary | 121 rows | Every `u_` field of the 6 tables is captured: install_log 20, batch 16, fleet_snapshot 16, audit 11, instance 9, state 7 |
| Labels | 85/85 | |
| ACLs | 25/25 | 4 per table + the UI Page |
| ACL-role rows | 29/29 | All resolve to `admin` |
| Other app objects | all captured | SI 14/14 = `src/`, BR 2/2, UI Page 1, tables 6/6, choice sets 2/2 (batch 6 and log 5 choices), Table Cleaner 2 + DM policies 2, menu 1 and module 1 |

`ua_table_licensing_config` (6 rows) are created by the platform and are not shipped, as in 1.x. The `sys_metadata_delete` rows hold only runtime one-shot sync jobs and env aliases, so no app object was deleted.

## 3. Comparison with the 1.7.2 lineage (`NowPluginUpdater172.xml`, 59 objects)

| Class | Objects |
|---|---|
| **Modified by 2.0 (4)** | `PluginUpdaterAjax`, `pgi_plugin_updater`, Choice list `install_log.u_status` (4.2), Monitor job (live only, see G1) |
| **Unchanged (55)** | install_log table + 22 dictionary + 16 labels, 5 ACLs, 9 ACL roles (8 on install_log: duplicates from the 1.6.4 fix, all `admin`), menu, module. These ship with the 1.7.2 payload, the same pattern as 1.7.2 over 1.7.1. |
| **Dropped by 2.0 (0)** | All 59 still exist on the console ✔. No `DELETE` entry is needed. |
| **New (206)** | 102 from the candidate (3 tables, SIs, ACLs, cleaner) + 104 from the dev sets (2 tables, 7 SIs, 2 BRs, fields). Excluding the 3 properties and adding the Fleet Snapshot job (G2) gives 204. |

**Lineage evidence so far.**
- ✔ The Phase 4.7 entry of `PluginUpdaterAjax` carries in `update_guid_history` both the 1.7.2 guid `f3ad10d0…` and the candidate guid `254fe53d…`. The chain 1.7.2 → candidate → dev holds because every set was built on the same instance.
- ✔ `lineage_check.js 172 → candidate`:
  - checks 1–3 pass;
  - check 4 fails by design, because `src/` has moved on;
  - "only in previous = 57" is expected: the candidate was a delta.
- ~ Monitor job: there is no 2.0 version, so lineage with the 1.7.2 guid `bf53e670…` is unproven (G1).

**Tool fit.** `tools/lineage_check.js` is the right gate for the final XML. It needs these offline extensions in 7.1:
- (5) BR payload equals `src/business_rule/`;
- (6) `sysauto_script` script equals a new `src/scheduled_job/*.js`;
- (7) every `sys_security_acl` in the set has at least one ACL-role row in the set;
- (8) expected object count, and "only in previous" must be 0;
- (9) reject env types (`sys_alias`, connection mapping, `oauth_entity*`).

## 4. Draft Phase 7 plan

**Preconditions.** Phase 5 is closed. `src/` is frozen and committed. `node tools/harness.js` and `node tools/check.js` are green. The console runs `src/` (SHA).

| Step | What | Where | Check / exit |
|---|---|---|---|
| 7.1 | Offline prep: copy the 2 job scripts to `src/scheduled_job/` (read-only fetch), extend `lineage_check.js` (§3), write an expected manifest (~263 + Phase 5), draft the ATF scripts | repo | tools green on the candidate XML |
| 7.2 | Create the packaging set "Now Plugin Updater 2.0.0 - Phase 7" and make it current. Capture both jobs with `GlideUpdateManager2().saveRecord(gr)` (~ not in the docs; used for the 1.x sets). Check each new `sys_update_xml`: the payload script is 2.0, and the Monitor entry's history contains `bf53e670…`. | console | 2 entries, correct payload and history |
| 7.3 | Move the 3 `sys_properties_*` entries to Default. Sweep platform noise (move MetricBase to Default; delete Task Filter entries, the only delete). | console | 0 property and 0 noise entries in the NPU sets |
| 7.4 | Set the 26 dev sets, the Phase 5 sets and the packaging set to `complete` | console | states read back |
| 7.5 | **Native *Merge Completed Sets*** filtered by `sys_idIN` (v1.7.2 commit set + candidate + all dev/Phase 5/packaging sets) into **"Now Plugin Updater 2.0.0"**. The confirmation is a GlideModal (lesson). Then set the merged set to `complete`. | console | count = manifest; the §2.2 winners spot-checked; sources become `ignore` |
| 7.6 | **Export natively**: `UpdateSetExport().exportUpdateSet()` in Scripts - Background, then in-page `fetch('/export_update_set.do…')`, then base64 chunks in the console log (strip ` @ :NN`), with SHA-256. Save as `NowPluginUpdater200.xml` in the project root and move `NowPluginUpdater172.xml` to `Old Releases/`. Export the ATF set separately as `NowPluginUpdater200_ATF.xml`. | console → repo | `lineage_check.js NowPluginUpdater172.xml NowPluginUpdater200.xml`: all checks pass, 59/59 guids or hashes in the history, code = `src/` |
| 7.7 | **From scratch**: `reset_npu_instance.js` dryrun, with the runner gate recalibrated to the 2.0 inventory (it was 59/12/1+1), then execute, then verify (`RESULT: CLEAN`). Import `200.xml`, preview, commit. Import the ATF XML, run ATF. | console | preview: summary = manifest, 0 collisions, 0 problems. SI and UI Page SHA = `src/`; 6 tables; 2 jobs with 2.0 scripts; all ACL roles `admin`, no `snc_internal`; UI smoke; ATF green |
| 7.8 | **Upgrade 1.7.2 → 2.0**: reset again (same gates). Import the published `172.xml` and commit. Import `200.xml`, preview, commit. ATF. | console | 0 collisions, 0 problems. Monitor job on the 2.0 script (the G1 proof); Fleet job present; same checks as 7.7 |
| 7.9 | **Remote targets verified**: re-create the 2 `u_plugin_updater_instance` rows on the existing aliases (Brazil `demobcrmeraptor172149`, Australia `democrmfalectriae163723`). Then connection test, Discover, Fleet snapshot, Queue health. Read-only on the targets. | console + read-only targets | both cards green, Discover equals the target's own App Manager count |
| 7.10 | Docs: README (2.0 features, install/upgrade, optional properties, roles), `index.html` (version strings + embedded base64 of `200.xml`, exact length + round trip), `v200_spec.md` §7 status, `docs/v200_history.md` Phase 7 record, `Update-Sets/README.md` (stale: v1.3.0, old instance), memory. Commit and push `release/2.0`. | repo | the landing goes live only on merge to `main` (Netlify), so at GA |

**Order rationale.** The export comes before any reset, because the reset deletes every NPU set, including the merged one. The upgrade test runs last, so the console ends up like a real customer instance (1.7.2 → 2.0).

**ATF scope (AR6), minimal.**
- One suite "NPU 2.0 smoke", each test one *Run Server Side Script* step (✔ step exists on the console), plus *Impersonate* (✔ exists).
- No remote calls, no installs. ATF rolls back the records its tests create (~ rely on it only for NPU tables).
- `tools/harness.js` (439 tests) stays the main regression suite.

| Test | Proves |
|---|---|
| A1 Install integrity | 14 SIs instantiate; 6 tables exist; UI Page exists; both jobs active, with scripts calling `_reconciler().runJob()` and `_fleet().runSnapshot()` |
| A2 `NPUBase._cmpVer` | numeric ordering fixtures (`1.10 > 1.9`, equal, missing parts) |
| A3 `NPUInstances.normalizeUrl` / `hostAllowed` | https only, no IP/port/path; default allow-list when the property is absent; empty property = closed |
| A4 Fixed sys_id CAS | a second insert with the same fixed sys_id on `u_plugin_updater_state` returns null |
| A5 Outcome rule | on a fixture log row, the reconciler marks it `complete` only if the installed version ≥ the target (~ feasibility to check against the reconciler API) |
| A6 Server-side guard | impersonating a non-admin (and the Phase 5 viewer), NPU write entry points refuse (RO2) |

## 5. Write perimeter, for a single approval

All writes are on `empgmarongiu1` unless stated otherwise.

| # | Write | Records |
|---|---|---|
| W1 | Packaging set | 1 `sys_update_set` insert; the admin's current-set preference |
| W2 | Job capture | 2 `sys_update_xml` inserts (saveRecord) in the packaging set |
| W3 | Cleanup | `update_set` moved to Default for 3 property entries and any MetricBase entries; **delete** of any Task Filter noise entries |
| W4 | Close | `state=complete` on the 26 dev sets, the Phase 5 sets and the packaging set |
| W5 | Merge | 1 new set "Now Plugin Updater 2.0.0" (~263+ entries moved); sources set to `ignore` by the platform |
| W6 | Export | temporary `sys_remote_update_set` (deleted when done) |
| W7 | ATF | `sn_atf.runner.enabled=true` (today `false` ✔); ~6 `sys_atf_test` + steps + 1 suite in set "Now Plugin Updater 2.0.0 - ATF"; ATF result records |
| W8 | **Reset #1 (destructive)** | `reset_npu_instance.js execute`: all NPU app objects, app table rows, properties, triggers, history (`sys_update_xml`, `sys_update_version`, `sys_metadata_delete`), NPU update sets (local + remote); `security_admin` elevation |
| W9 | Install | import, preview and commit of `200.xml` + the ATF XML |
| W10 | **Reset #2 (destructive)** + upgrade | same as W8, then import and commit `172.xml` and `200.xml` + ATF |
| W11 | Data | 2 `u_plugin_updater_instance` rows; snapshot, state and audit rows written by the app and tests |
| W12 | Targets | **read-only** calls only (`demobcrmeraptor172149`, `democrmfalectriae163723`) |
| W13 | Repo | `NowPluginUpdater200.xml`, `NowPluginUpdater200_ATF.xml`, `172` moved to `Old Releases/`, `src/scheduled_job/*.js`, `tools/lineage_check.js`, the docs of 7.10; commit and push on `release/2.0` |

**Outside the perimeter** (each needs a new ok): any write on a target, any install of a Store app, any delete not listed above, MFA or policy changes, any merge or push to `main`.

## 6. Open risks and questions, each with a default

| # | Risk / question | Recommended default |
|---|---|---|
| R1 | The job capture route (G1/G2). `saveRecord` is not in the docs, and its `update_guid_history` for the Monitor job may lack the 1.7.2 guid, which would cause a collision on upgrade. | Try it in 7.2 and check offline. If the history lacks `bf53e670…`: stop and decide. The upgrade test 7.8 is the arbiter. Do not edit the merged payload in place (same guid: the job may be skipped on upgrade ~). |
| R2 | Properties left out of the set | Leave them out: the code defaults equal today's values. README lists them as optional, with `allowed_hosts` semantics (absent = `*.service-now.com`, empty = closed). |
| R3 | The resets wipe the console dev state: instance rows, batch/audit history, and the data behind the golden masters | Accept: the instance is dedicated to resets. Save the 2 instance rows (no credentials) to JSON first; the aliases survive (Default). |
| R4 | Which merge wins | Native merge keeps the latest (~ docs). After 7.5, compare the winners with §2.2 and the count with the manifest; lineage_check confirms the code. |
| R5 | Noise returns every hour | Sweep right before 7.4, 7.5 and 7.6; lineage_check step 2 is the gate. |
| R6 | Phase 5 runs in parallel | Start 7.2 only after Phase 5 closes. The packaging set is current only during Phase 7. |
| R7 | ATF runner is off; whether ATF ships with the app | Turn it on (W7). **Ship ATF as a separate XML**, not in the release set: customers may lack ATF, and the reset script would delete it with the NPU sets. Export it before each reset. |
| R8 | The upgrade is proven on Brazil only | Brazil only in Phase 7. Australia (different family, and whether it has NPU 1.7.2 is ~) goes to Phase 8. |
| R9 | The reset runner's hard-coded gate (59 objects, 12 names) no longer fits | Recalibrate from a dryrun in 7.7: record the numbers, then execute. |
| R10 | Residue after the reset (`sys_choice_set`, `ua_table_licensing_config`) | Keep the reset `verify` (`sys_metadata LIKE <table>` = 0) as a hard gate. |
| R11 | Landing page publishing | Prepare on `release/2.0`; it publishes at GA on merge to `main`. |
| R12 | Duplicate install_log ACL-role rows (8 for 4 ACLs, all `admin`) | Keep: harmless, and removing them needs deletes on customer instances. |
| R13 | Guide "Suites" section still open (from 4.8) | Cover it in Phase 5/6 UX, not in Phase 7. |
| Q1 | Set and file names | "Now Plugin Updater 2.0.0" / `NowPluginUpdater200.xml`. |
| Q2 | Fate of `Update-Sets/README.md` (stale) | Rewrite it as a short 2.0 import guide. |

**Lessons applied:** update-set lineage, XML export, platform noise, global app reset, ACL-role gap, `update_synch` of jobs, the Export-to-XML crash, Phase 0 exit (J1).
