# NPU 2.0 — Gate PG3: status and how to resume

> **SUPERSEDED 2026-12-29:** gate PG3 was run and passed (console and Australia); the outcome is in `v200_spec.md` (§9.1 PG3, V3, V7, R7, D15, R11). This file is kept as the record of the plan; do not resume from it.


**Written:** 2026-12-22 (project suspended by the product owner).
**Branch:** `release/2.0`, last commit `f7c92a2` ("PG2 passed: service user PATCH, padlock, attachment"), pushed, working tree clean before this file was added.
**Phase:** 2 (Remote). PG1, PG1b, T5 and PG2 passed and are committed. **PG3 is planned but not started: no instance write has been made for it.**

## 1. What was done in this session

Read-only only. Nothing was written to any instance, nothing was committed.

- Read `CLAUDE.md`, the memory notes and `v200_spec.md` (§9 V1, V3, V6, V7, §9.1, D3, D4, D15, R4, R5, R7, R9, R11).
- Read the live state of the three instances with the `admin` credential from `~/.config/jarvis/instances.json` (never printed).
- Read the CI/CD API page of the Brazil documentation.
- Made one login test with the Brazil service user (one read, HTTP 200).
- Ran read-only `POST …/appmanager/batch/dependencies` probes (they do not write).
- Wrote a detailed plan for PG3 and asked for four decisions. **The product owner has not answered them yet and has not given the go for any write.**

Local scripts (scratchpad of this session, may be cleared): `/private/tmp/claude-502/s/288060695959/scratchpad/pg3/` (`ro.py` … `ro10.py`, the saved update lists `updates_*.json`, the downloaded docs page `cicd.md`).

## 2. Measured state of the instances (2026-12-22, about 17:20–17:40 UTC)

| Instance | Updates available | State |
|---|---|---|
| Brazil target `demobcrmeraptor172149` (Patch 3w51) | **0** (935 installed apps, none with a newer latest version). Last Store sync 03:55 UTC | No open batch plan, 0 `sys_padlock`, 0 running workers. Service user `svc_npu_console` (`4f300335c31917509bf7310a05013118`) active, not locked, `failed_attempts` 0, password file valid (36 characters, Basic returned 200). Two Running trackers from 2026-11-23 and one Pending from 2026-12-20 already existed: do not touch them |
| Australia `democrmfalectriae163723` (Patch 9w51, `sn_appclient` 29.7.0) | **16** | No open batch plan. **No service user exists** (0 `sys_user` rows named `svc_npu_console`). Roles `snc_basic_auth_api_access`, `sn_cicd.sys_ci_automation`, `admin`, `snc_internal` exist. 20 old Pending trackers (Nov–Dec): V7 on 2026-12-22 12:23 worked despite them, so they probably do not block (inference) |
| Console `empgmarongiu1` (Patch 3w51, MFA) | 49 | Same build as the Brazil target. Not yet probed for open plans or auto-upgrade slots |

**Auto-upgrade job.** `sn_appclient.auto_update=true` on both targets. The job "SN Managed Apps Auto Upgrade" runs every 8 hours. "Auto-upgrade batch" plans appear around 02:00 / 10:00 / 18:00 UTC on Brazil and around :49 on Australia (next Australia run: 18:49:34 UTC). It can hold the install mutex during a test and give a false 409 or a queued call. Do not launch within about 15 minutes before a slot, and read `next_action` of the trigger in the pre-flight. The five Australia candidates checked have `auto_update=false`.

## 3. Findings from the documentation (Brazil, CI/CD API)

1. `POST /sn_cicd/app/batch/install` documents only 200, 401, 403 and 405. **There is no documented 409.** The page also says that since Tokyo the CI/CD endpoints that need the instance-wide lock/mutex **queue requests instead of rejecting them** (queue visible in System Diagnostic → Application Operation Queue; a pending operation can be cancelled by setting its execution tracker to cancelled). So the expected behaviour of a second call while one runs is "accepted and queued", not 409. The 409 in the PG3 gate is an unsupported hypothesis. Proposed rewording of the gate: "measure what the second call does".
2. **Rollback is documented:** `POST /sn_cicd/app/batch/rollback/{rollback_id}` rolls back all packages of one batch plan (not individual ones; uninstalls if there is no previous version). The id comes from `links.rollback.id` of the install response (already seen in V7), and the rollback is only available after the install completes. It has never been called. Rollback is out of scope for 2.0.
3. The docs say "two or more packages"; V7 measured that one package is accepted.
4. Documented: `app/batch/install`, `app/batch/results`, `progress`, `app_repo/install`, `app/batch/rollback`. **Not documented:** `appmanager/*`, `sys_app_version`, `sys_batch_install_*`. The latter are used only for pre-flight reads and for reading the installed version (the arbiter), because `sys_store_app` answers 403.

## 4. Candidate packages (all probes clean: 1-package plan, no conflicts, no dependency to update, `block_install=false`, no demo data)

- **Australia:** `sn_na_analytics` AI Analytics 5.5.2→5.5.4 (0 dependencies); `sn_ac` Automation Center 16.0.0→16.0.3 (2 dependencies, installed); third: `sn_workflow_studio` Workflow Studio 29.2.2→29.2.5 (4 dependencies installed; core of Flow Designer, the most delicate) or alternatively `sn_aia` 9.1.9→9.2.3 (minor jump).
- **Console (Brazil family):** `sn_na_analytics` 5.5.2→5.5.4; `sn_ciwf_ui_cmpnt` 5.1.0→5.1.1 (0 dependencies); `sn_cmdb_int_util` 2.26.0→2.26.1 (1 dependency).
- **Brazil target:** none today.
- **Failing item:** no real failing install. Use `requested_version` `99.99.99` and an unknown package `id` on an app that is already current. This proves validation failure only, not runtime failure; the spec must say so.
- Cost: 30–60 s per install (V3: 28 s for two; V7: 42 s for one), 5–8 minutes per instance. Installs cannot be undone by me; the documented batch rollback is untested.

## 5. The plan (every write needs the product owner's explicit go)

| Phase | Write | Records / files |
|---|---|---|
| 1 | Create `svc_npu_console` on Australia | 1 `sys_user` plus roles (`snc_basic_auth_api_access`, `admin`, `sn_cicd.sys_ci_automation`, WSAO, same as Brazil so only one variable changes; PG2b without admin stays separate). Created by a one-shot `sys_trigger` script as in PG1. New 36-character password (upper, lower, digits, `#-_.!`) in a 600 file in the scratchpad. Read back `user_password` (length > 0, contains `$`, not equal to the plain text) before any authentication; stop at the first failure. Then 3 read-only Basic calls |
| 2a (optional) | Store sync on the Brazil target with the service user (`sync_apps`, about 16 s), after the 18:00 UTC slot | Also gives a PG6 data point |
| 2b | Brazil-family run: on the target if 2a finds at least 3 clean updates, otherwise on the console | For the console: 1 more service user, same technique as phase 1 |
| 3 | Australia run | No records of mine, 5 REST calls with the service user |
| 4 | Documentation | Update §9 V3 and V7, the PG3 row of §9.1, R7, D15, R11 and the status line of `v200_spec.md`, plus memory, separating measured from deduced. No commit or push unless asked |

**Run sequence (per instance):**
1. Pre-flight, read-only: no plan `in_progress`/`ready`, no padlock, `apps_sync_progress` 0, no auto-upgrade slot within 15 minutes, `batch/dependencies` probe clean.
2. Call 1 with P1 (one package per call, R7), then poll `batch/results`, the tracker and the installed version.
3. Within about 5 seconds call 2 with P2 while P1 runs. Record HTTP code, body, tracker and plan states. If the answer is 409, wait for P1 and resend.
4. Call 3 with P3 only after P2 is verified by installed version.
5. The two failing-item calls.

Record for every call: HTTP code, links (progress, results, rollback id), `sys_created_by` of the plan (expected: the service user), notes, timings. The only arbiter of the outcome is the installed version, never `state_code` or `completion_code` of `sys_progress_worker`. Stop at any anomaly; do not cancel anything in the queue without asking.

Dry-run: writes go through local scripts (so the password never enters the conversation). Give the scripts a `--dry-run` flag that prints method, URL and body with secrets redacted, and show it before each phase.

## 6. Decisions still open (asked, not answered)

1. Brazil family: sync the target first (phase 2a) with fallback to the console (recommended), or go straight to the console. Note: if only the console is used, the Brazil family is covered by the console, not by the target, and the spec must say so.
2. Service user roles on Australia (and console): same as Brazil including `admin` (recommended) or a reduced set.
3. Third Australia package: Workflow Studio patch (recommended) or `sn_aia`.
4. Rollback: do not test it (recommended) or add it as a separate test.

## 7. Where to resume

1. Read this file, `CLAUDE.md`, `v200_spec.md` §9 V3/V6/V7, §9.1, R7, D15, R11, and the memory notes `project-npu-v2-phase1-progress`, `servicenow-service-user-password-policy`, `servicenow-alias-connection-info`, `jarvis-script-tool-trigger-fallback`.
2. Re-read the live state first (updates available, open plans, padlocks, auto-upgrade `next_action`), because it changes over time: the available updates, the sync time and the auto-upgrade slots above are a snapshot.
3. Get the answers to the four decisions, show the phase 1 dry-run, and wait for the go.
4. Do not do the Block 3 cleanup or PG2b inside PG3: the product owner decides them after PG3.

## 8. Records and files left on the instances and locally (unchanged by this session)

- Target Brazil: user `svc_npu_console`; the update set "Now Plugin Updater 2.0.0 - Phase 1 spikes" (`d4cf8abdc355935043a2bbaf0501316b`), which can only be deleted from the UI, and the product owner decides. The current update set of `admin` is Default (`56af40eb…`).
- Console: alias `NPU_PG1_Target1` (`0a044f7d87ddd310188eeace8bbb35d0`), `basic_auth_credentials` "NPU PG1 - target1 svc_npu_console" (`65354b3187111710188eeace8bbb352b`), `http_connection` "NPU PG1 - target1" (`a9354b3187111710188eeace8bbb352c`). The OAuth records were already deleted.
- Left in history, not to be touched: the V3 plan on the console (Email Interaction Core 1.4.2, Resolution Shaper 29.3.4) and the V7 plan on Australia (AI Asset Management 6.3.5).
- Local: the service user password file `/private/tmp/claude-502/s/218798990354/scratchpad/pg1/svc_pw.txt` (600, 36 characters; it may be cleaned up, and if missing the password is unknown and a reset must be proposed and confirmed). The password must never be printed or written into the project.
- Uncommitted work in the repository: only this file.

## 9. Standing rules (from CLAUDE.md and the product owner)

- Explicit `instance:` on every call; never the instance named in `CLAUDE.md`.
- Plan, then explicit approval, before every write. Deletions on instances only with confirmation, one by one.
- Server scripts are ES5. Application texts are in English, identifiers in English, conversation in Italian.
- Admin credentials only from `~/.config/jarvis/instances.json`; never print them. No files outside the project folder (temporary files in the scratchpad). No `rm -rf`, `dd`, `mkfs`, `truncate`, `shred`.
- If Playwright says "Browser is already in use", do not kill processes that are not yours.
- Commit only when asked (imperative message, at most 60 characters, final `Co-Authored-By` line); push only on explicit request.
