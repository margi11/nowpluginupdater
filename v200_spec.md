# Now Plugin Updater 2.0 — Requirements, decisions and implementation plan

**Application:** Now Plugin Updater · **Author:** Gianmario Marongiu
**Status:** brainstorming output (2026-12-21), input for implementation. Phase 0 in progress: steps 0.1 (hygiene), 0.2 (offline checks) and 0.3–0.10 (§5.7–§5.18) are done, and the exit criterion of §7 was run on `empgmarongiu1` (§5.18); nothing of 0.9b and 0.10 is committed yet.
**Baseline:** v1.7.2 (`NowPluginUpdater172.xml`, §18.8 of `plugin_updater_spec.md`).
**Companion documents:** `plugin_updater_spec.md` (the v1.x specification; its §2 constraints and §15 lessons still apply unless this document overrides them explicitly), `v172_backlog.md` (finding ids S*, P*, U*, A*, C*, F*).

Legend used throughout:
- **✔ verified** — checked on the code or on an instance.
- **~ to verify** — plausible, must be validated on the platform before it is relied on (§9).

---

## 1. Goal and positioning

v2.0 turns Now Plugin Updater from a single-instance batch updater into a **fleet updater**: one console instance that shows, updates, schedules and monitors Store applications on itself **and on remote instances**.

It must clearly beat the third-party fork `robertodossi/SN-NowPluginUpdaterBA` (§2) in a side-by-side comparison, on three axes:

1. **Breadth** — everything the fork does (remote instances, AI Suite install, demo data, REST sync), plus what it does not (fleet dashboard, multi-instance update, native scheduling, pre-flight check, relaunch failed, queue health, observed dependency rows).
2. **Correctness** — the v1.x outcome rules (installed version is the only arbiter, CAS claim against double launch, re-verification) hold for local *and* remote rows.
3. **Ease of adoption** — still **one update set XML**, no build, no toolchain, works on any instance of the supported families.

---

## 2. The fork — what it is, what we take, what we reject

### 2.1 Summary
A scoped (`x_snc_now_plugin_u`) Fluent SDK 4.15 + React 19 rewrite of NPU (git history v1…v12, 7–20/12/2026). Its server Script Include (3,701 lines) is a rewrite, not a patch of ours.

| Fork feature | How it works | v2.0 decision |
|---|---|---|
| Remote instances | Table `x_snc_now_plugin_u_instance` (URL, user, Password2). The local instance proxies every call: GlideAjax → `sn_ws.RESTMessageV2` Basic Auth → remote Table API / App Manager / CICD. A read-only `NPURemoteRecord` shim mimics GlideRecord over REST; `sys_store_app` (403 via Table API) is read through `POST /api/sn_appclient/v1/appmanager/apps`. The monitor job reconciles each row against its own target. | **Adopt the concept, rebuild it** (§4.1) with Credential Alias, host allow-list, no password reveal, our outcome rules. |
| AI Suite install | `sys_suite_config` overview, per-member plan, dependency resolution through `POST …/appmanager/batch/dependencies`, install through `…/appmanager/product/install`, one tracker for all rows. Experimental "Align" mode. | **Adopt** suite update (§4.5), after platform validation. **Reject** Align mode. |
| Demo data opt-in | Checks `sys_app_version.demo_data == 'has_demo_data'`; installs with `sn_appclient.AppUpgrader().installAndUpdateApps({…load_demo_data})`; sequential with mutex wait and one requeue. | **Adopt** (§4.6), after validation. |
| Store sync via REST | `GET /api/sn_appclient/v1/appmanager/sync_apps?request_type=trigger_apps_sync`, then `get_apps_sync_status`. | **Adopt if an A/B test beats our Run Once job** (§4.7). |
| Fixed Horizon theme | Forces `--now-*` palette with `!important`. | **Reject** (our UI is self-contained under `#app`). |
| Export panel, KPI cards | Instructions/links; clickable KPIs. | Nothing new for us. |

### 2.2 Fork defects we must not reproduce (selling points for v2.0)
1. **`state_code` used as a failure criterion** (`_readTracker`), against our lesson §15.7: a delayed `sys_store_app` turns a successful install into `failed`.
2. **`revealInstancePassword`** returns the remote password in clear to the browser.
3. **No host allow-list:** an admin can make the instance call any https host with stored credentials.
4. Remote requires Basic Auth, no SSO, no MFA; the remote audit shows only the service user.
5. **No queue health, no CAS claim** (double launch possible), **no observed dependency rows**.
6. Uses `…/appmanager/product/install` (our lesson §15.2) and `gs.getProperty` for sync properties (lesson §15.23).
7. Repository incomplete: `.gitignore` excludes `target/`, so the instance-management UI is missing and the last commit does not build.

### 2.3 Good ideas from the fork to reuse
- **Target lock** during long operations (the target cannot change mid-launch).
- **Prescriptive REST error messages** for 401/403 (non-SSO user, MFA, required roles).
- `deleteInstance` refused while the instance has open rows.
- Robust tracker-id extraction from heterogeneous responses (`_findTrackerId`).
- Busy check (`_installActivity`) before each launch.
- One transport outcome type for local and remote calls.

---

## 3. Decisions (decision record for 2.0)

| # | Decision | Rationale |
|---|---|---|
| D1 | **Architecture stays no-build**: UI Page vanilla JS IIFE, Script Includes ES5, Global scope, one classic update set. | Strongest differentiator against the fork: one XML, no toolchain. All `plugin_updater_spec.md` §2 constraints remain, except D3. |
| D2 | **Remote update is mandatory**, with full parity (discover, impact, install, monitor, sync, queue health) and a **fleet view**. | Explicit user requirement; it is the fork's headline feature. |
| D3 | **Remote credentials live in an OOB Connection & Credential Alias** (`sys_alias` + Basic or OAuth 2.0 client-credentials credential). NPU stores no password field of its own. | Overrides, **deliberately and only for remote targets**, the rule "no stored credentials" (§2.3, §15.5 of the v1 spec). Local installs keep using the admin session. Standard rotation and management, OAuth option avoids the MFA/SSO limit. |
| D4 | **Remote identity = one service user per instance.** The real admin is written to the local log and to the notes of the remote batch. | Per-user OAuth would make the periodic job need a service identity anyway. |
| D5 | **The fleet dashboard is the new Home.** The local instance is always the first card. Without remote instances the Home behaves like v1.7.2. | Single-page view of instances, versions and running jobs (user request). |
| D6 | **Dashboard data: a periodic snapshot job (default 15 min, property) plus live refresh (15–30 s) of instances with active batches while the page is open.** | Fast open, no REST storm per visit, live where it matters. |
| D7 | **Fleet action = "update on several instances"** to the latest version, one batch per instance. No golden-instance alignment. | User choice. |
| D8 | **Scheduling uses the native engine** (`sys_installation_schedule`), and NPU monitors it with the installed-version rule. | The platform already has scheduling, busy retries and `retry_next_day` (§4.4). |
| D9 | From the fork: **demo data opt-in, AI Suite update, REST sync** (the last after an A/B test). | User choice. |
| D10 | New features: **Pre-flight check** and **Relaunch failed**. | User choice. |
| D11 | Roles: **admin** (everything) + new **read-only viewer role**. | Dashboard and history visible to release managers / auditors without admin. |
| D12 | **Quality is Phase 0**: outcome bugs, deferred §19.15 findings, Script Include split, single response contract, offline checks, ATF tests — before features. | Remote doubles every code path; building it on the 160 KB monolith multiplies risk. |
| D13 | UX scope: **responsive layout and dark mode**. | User choice. |
| D14 | Test instances: console **empgmarongiu1**; remote targets **demobcrmeraptor172149** and **democrmfalectriae163723**. | User choice. |

**Out of scope for 2.0:** e-mail notifications, platform plugins (`com.*`), auto-update policies, golden-instance alignment, pinned/excluded apps, Change Request integration, fixed theme, a dedicated WCAG AA pass, merging Wizard Step 1 and Step 2, rollback, category grouping, editing/deleting log rows from the UI.

---

## 4. Functional requirements

### 4.1 Remote instances (R)

**R1 — Instance registry.** New Global table `u_plugin_updater_instance` (name TBD at build):

| Field | Type | Notes |
|---|---|---|
| `u_name` | String | Display name |
| `u_url` | URL | Normalized, `https://` only, no path |
| `u_alias` | Reference `sys_alias` | Connection & Credential Alias; NPU never reads the secret itself |
| `u_active` | True/False | |
| `u_last_test_status`, `u_last_test_message`, `u_last_tested_on` | | Result of the connection test |
| `u_family`, `u_build` | String | Filled by the test / snapshot |

ACLs: CRUD admin only; read for the viewer role without the alias reference. No web service access.

**R2 — Host allow-list.** Property (e.g. `npu.remote.allowed_hosts`, default `*.service-now.com`). A URL that does not match is refused at save time and at every call.

**R3 — Credentials never reach the browser.** No reveal method. The client only sees name, URL, status. The alias is created in the standard Connection & Credential Aliases UI; NPU links to it and validates it.

**R4 — Connection test** (`testInstance`): instance name and build, service user identity, required roles (`admin`; `sn_cicd.sys_ci_automation` for the CICD install API), App Manager reachability. Prescriptive messages for 401/403/timeouts (fork idea, §2.3).

**R5 — Proxy transport.** The browser talks only to the console. Every NPU Ajax method accepts an optional instance id; the server routes to the local implementation or to a remote adapter built on `sn_ws.RESTMessageV2` with the alias (~ how to bind an alias to `RESTMessageV2` in a script, §9 V1). All remote calls go through one function with: an allow-list of endpoints (as the fork), timeout, body size cap, one uniform outcome `{ok, code, status, data, error}`.

**R6 — Remote data access.** `sys_store_app` is 403 via Table API (✔ v1 lesson §15.13): read it through the App Manager apps endpoint (~ §9 V5), other tables through Table API / Aggregate API. Rewrite the shim idea under our Rhino rules (no array truthiness §15.17, `'' +` on Java strings §15.18, ES3 reserved words §15.20).

**R7 — Remote install.** Same sequential, single-flight launch as local (§7.3 of v1 spec), via `POST /api/sn_cicd/app_repo/install` on the target, retries and backoff included. Different instances may launch in parallel; one instance never runs two launches at once. CAS claim (`claimRow`/`findLaunch`) applies to remote rows too.

**R8 — Remote monitor.** `u_plugin_updater_install_log` gets `u_target_instance` (reference, empty = local). The monitor job reconciles every open row against its own instance, with the **installed version as the only arbiter** (v1 §10.2) — never `state_code`. One remote read of installed versions per instance per cycle, not per row.

**R9 — Remote sync and queue health.** Store sync (§4.7) and queue health (`getQueueHealth`) work on remote instances. `releaseStuckOperation` remote: only if the service user can update `sys_execution_tracker` and delete `sys_padlock` rows through REST (~ §9 V6); otherwise the card is read-only with the background-script instructions.

**R10 — Target lock.** While a launch, sync or release runs on an instance, the UI cannot switch that instance's context.

**R11 — Traceability.** Local log: real admin (`u_triggered_by`) + instance. Remote: the batch notes / install request carry "Launched by <user> from <console instance> via Now Plugin Updater" where the API allows (~ §9 V7). `deleteInstance` refused while the instance has open rows.

### 4.2 Fleet dashboard — new Home (H)

**H1 — Instance cards**, local first, then remote by name. Each card: name, family/patch, connection status, last Store sync, updates available / up to date, installs running, queue health traffic light, upcoming native schedules, last batch outcome (link to Monitor), "as of" timestamp.

**H2 — Running activity**: NPU batches, installs started outside NPU (App Manager, CICD — same detection as `_inFlightApps`), active native schedules.

**H3 — Snapshot job.** New table `u_plugin_updater_fleet_snapshot` (one current row per instance + optional short history) filled by a Scheduled Job every N minutes (`npu.fleet.snapshot_minutes`, default 15). A failure on one instance never blocks the others; the card shows "unreachable since …".

**H4 — Live refresh.** While the page is open, instances with active batches refresh every 15–30 s; a manual "Refresh" per card and for the whole fleet.

**H5 — Version matrix** (second view): rows = apps, columns = instances, cells = installed version, highlight the ones behind the latest available. Filters: only differences, only updatable, by instance.

**H6 — Drill-down.** Clicking a card enters that instance's context (Wizard, Monitor, Queue) with a visible context bar "Working on: <instance>".

**H7 — No remote configured** → the Home looks and behaves like v1.7.2, with an "Add instance" entry point.

### 4.3 Multi-instance update (M)

**M1.** From the version matrix or the Wizard: select apps and N instances → "Update to latest" creates **one batch per instance**, grouped by a fleet-run id (new field on the log, or a batch table — §10 open question O1).
**M2.** Each instance's target version = latest available **on that instance** (instances can have different families/entitlements). Dependency impact computed per instance and shown in one confirm dialog, grouped by instance.
**M3.** Pre-flight (§4.8) runs on every selected instance; instances that fail are excluded with the reason, not silently.
**M4.** Launch: instances in parallel, apps sequential per instance (R7).
**M5.** The Monitor shows the fleet run with one section per instance and an aggregate summary.

### 4.4 Native scheduling (SC)

What exists on the platform (✔ read on `democrmfalectriae152010`, 2026-12-21):
- tables `sys_installation_schedule` and `sys_installation_schedule_item` (apps and plugins; `version`, `load_demo_data`, `offering`, `failure_strategy`, `state`, `execution_tracker_id`);
- `sn_appclient.ScheduledInstallService` (**package_private**): create/update/delete, slot conflict check (`isConflictingSchedule`, `getNextAvailableScheduleSlot`, 1 h per app estimate), event `sn_appclient.install.scheduled.plugins` queued at `start_time`, processing via `new AppUpgrader().installBatch(payload, true)`, busy check (`sn_app_api.AppStoreAPI.isUpdateMutexAvailable()`, retry every 15 min up to 3 times), `failure_strategy = retry_next_day`;
- `sn_appclient.AppUpgrader` is **public**.

Requirements:
**SC1.** In the Wizard confirm dialog: "Install now" or "Schedule for <date/time>", with the next free slot suggested and conflicts shown.
**SC2.** NPU creates the native schedule (so it is also visible in Application Manager) and an NPU batch whose rows are `scheduled`; when the schedule runs, the monitor reconciles the rows with the installed-version rule.
**SC3.** List, edit and cancel NPU-created schedules from the Monitor; show foreign schedules read-only.
**SC4.** Remote instances: same, through REST, if the creation path works remotely (~ §9 V2).
**SC5.** Failure strategy selectable (stop / retry next day), demo data per item (§4.6).

Open platform risks: how to create a schedule **from Global** (package_private service; direct inserts may not queue the event — §9 V2), and whether `installBatch` is reliable server-side (v1 lesson §15.2 is about the REST batch endpoint — §9 V3).

### 4.5 AI Suite update (SU)
**SU1.** Suites panel: installed suites (`sys_suite_config`), latest compatible version (no RC), per-member plan (update / current / unavailable / blocked).
**SU2.** "Update suite" creates one batch with all members; dependency resolution as the Upgrade Console (~ §9 V4).
**SU3.** Outcome per member with the installed-version rule; no `state_code`.
**SU4.** Local and remote. No "Align" mode.

### 4.6 Demo data opt-in (DD)
**DD1.** Per row (and "all") checkbox "Load demo data", enabled only when the target version has demo data (`sys_app_version.demo_data`, ~ value to verify).
**DD2.** Install path with demo data validated on the platform (`AppUpgrader.installAndUpdateApps` locally, CICD/App Manager parameter remotely — ~ §9 V5).
**DD3.** Sequential, mutex-aware (wait idle, one requeue on "Another update operation…").
**DD4.** The log row records `u_load_demo_data`.

### 4.7 Store sync via REST (SY)
**SY1.** A/B test on the console and on one remote: `sync_apps` endpoint vs the v1.7.2 Run Once job (duration, real progress, outcome visibility, behaviour with a scoped app selected in the picker — the buildagentitalia incident).
**SY2.** If REST wins: use it locally and remotely, keep the job path as fallback for one release. If not: job locally, REST only for remote.
**SY3.** Platform sync properties read from the record, never `gs.getProperty` (§15.23).

### 4.8 Pre-flight check (PF)
Runs before every launch/schedule, per target instance. Blocking (✖) or warning (⚠):

| Check | Level | Origin |
|---|---|---|
| Application picker on Global (local) | ✖ | buildagentitalia incident (memory "Current-app scope trap") |
| Store download enabled (`upload_base_url` not pointing to `disabled.service-now.com`) | ✖ | sicuritaliafsmau incident |
| Platform install queue free / no stuck operation | ✖ | v1.7.0 queue health |
| Install already running outside NPU for a selected app | ✖ | S14 |
| Last Store sync older than N hours (property) | ⚠ + "Sync now" | |
| Remote: connection, roles, alias valid | ✖ | R4 |
| Demo data requested on a version without demo data | ⚠ | DD1 |

The result is shown in the confirm dialog and stored on the batch.

### 4.9 Relaunch failed (RF)
**RF1.** From a batch summary (local, remote or fleet run): "Relaunch failed" opens the Wizard on that instance with only the failed/timed-out apps preselected, target = latest available now.
**RF2.** The new batch references the original one; the original rows keep their failure reason (see N01).

### 4.10 Roles (RO)
**RO1.** New role (Global, name TBD, e.g. `npu_viewer`, created as a real `sys_user_role` with its `sys_security_acl_role` rows — v1 lesson §15.14): read dashboard, version matrix, Monitor, history, queue health.
**RO2.** Every write method stays admin-only **server-side**; the viewer UI hides actions but the server is the guard.

### 4.11 UX (UX)
**UX-R1 Responsive:** breakpoints for nav, dashboard cards, KPI grid and tables (secondary columns hidden), usable in narrow Polaris panels.
**UX-R2 Dark mode:** follows `prefers-color-scheme` / Polaris dark theme; token-based palette under `#app`, keep the Apple-inspired style. The `html,body` background exception (§14.9) follows the theme.
**UX-R3** Keep the v1 rules: CSS under `#app`, prefix `.npu-`, never `.modal`, no angle brackets outside `<script>` (§15.16).

---

## 5. Phase 0 — quality foundations

### 5.1 Hygiene
- `buildagentitalia.cred` in the repo root holds a plain-text password and was not ignored: add `*.cred` to `.gitignore`.
- ✔ Decided 2026-12-21: `buildagentitalia.cred` stays local, ignored by `*.cred`; `v171_spec.md`, `v172_backlog.md` and this document are committed.

### 5.2 Outcome bugs (new, from the 2026-12-21 review)
| Id | Sev. | Where | Problem | Fix |
|---|---|---|---|---|
| N01 ✔ | high | SI `_reverifyPass` | A `failed` row **with pid** becomes `complete` when the same app is installed by another batch; `u_error_message` is wiped. `cancelled` rows with pid have no age limit. | For rows with pid, complete only if that pid's operation succeeded, or apply "no newer row for the same app"; never wipe the message ("Superseded: …"). |
| N02 ✔ | med | SI `getBatchStatus` / UI Monitor | KPI filter and "Show only failures" work client-side on the first 500 rows (ROW_CAP, by name). | Server-side `status` filter and pagination, or non-complete rows first. |
| N03 ✔ | med | UI `handleTrigger` | `attachWorker` result ignored; on timeout/`ok:false` the row keeps the claim without pid and later fails as "never launched". | Retry `attachWorker`, then `findLaunch`, warn in the Launch view. |
| N04 ✔ | med | UI Steps 1–2 | `impactError` / `queueHealthError` never read: impact failure is silent. | Banner "Dependency impact unavailable". |
| N05 ✔ | low | UI top-bar Refresh | Always reloaded the Home, even from the Monitor, which stayed still; the Monitor batch selector was never reloaded (§5.7). | View-aware Refresh; selector reloaded when the batch state changes. |
| N06 ✔ | low | SI `activeBatch` / UI Installing KPI | The KPI counts every running CICD worker; the click opened the user's latest batch with any active row (often a queued-only batch, or none). | Batch of the running worker first, then installing, then queued; `external` when the install is not ours. |
| N07 ✔ | low | SI `batchState` / UI `batchSummary` | Complete + cancelled (no failed) was `complete`: "All updates installed". | `partial`; summary "Partially installed". |
| N08 ✔ | low | SI `casRow` | A writer whose `updateMultiple` matched nothing still returned true when another writer had written the same values: double counts. | Per-write token `u_cas_token`. |
| N09 ✔ | low | UI `isTransient` | The bare words "another" / "in progress" retried permanent errors 8 times and hid the cause. | 409/429/503, or an explicit busy-queue message. |

✔ = fixed. N01–N04 are fixed in step 0.4a (§5.8), N05–N09 in step 0.4b (§5.9), P1–P8 and PN2 in step 0.6a (§5.11).

### 5.3 Deferred v1.7.2 findings (§19.15) — all re-confirmed present on 2026-12-21
- Script Include: S8 ✔, S9 ✔, S10 ✔, S11 ✔, S12 ✔, S13, S14 ✔, S16 ✔, S17 ✔, S18 ✔, S19 ✔ (not reachable), S20 ✔, S21 ✔ — step 0.5 (§5.10). S13 moves to step 0.7 (state table, §5.5).
- Performance: P1 ✔, P2 ✔, P3 ✔, P4 ✔ (server in 0.6a; UI notice in 0.6b, §5.12), P5 ✔, P6 ✔, P7 ✔, P8 ✔ — step 0.6a (§5.11).
- UI Page: U7 ✔, U8 ✔, U9 ✔, U10 ✔, U11 ✔, U12 ✔ (closed: AR5), U13 ✔ (closed: AR5), U14 ✔, U15 ✔, U16 ✔, U17 ✔, U18 ✔, U19 ✔ (closed: not reproducible); accessibility A1 ✔, A2 ✔ — step 0.8b (§5.15).
- Clean-up: C2 ✔, C3 ✔, C4 ✔, C5 ✔ (closed: already done) — step 0.9b (§5.17); C6 ✔, C7 ✔, C8 ✔ — step 0.8b (§5.15).
- Fix scripts: F1–F13 ✔, G1 ✔ — step 0.9 (§5.16).

All are fixed in Phase 0 unless the Script Include split removes the code they live in.

### 5.4 Performance (new)
- **PN1 ✔** (0.6b, §5.12) Delta polling of the Monitor: opaque `token` + `since` → `unchanged:true` with counts, instead of up to 500 rows every 15 s. The first design (max `sys_updated_on`, then COUNT + SUM(`sys_mod_count`) + MAX(`sys_updated_on`)) could not work: `updateMultiple` does not move the system fields (§5.12).
- **PN2 ✔** (0.6a, §5.11) Bound every `sys_execution_tracker` query by `sys_created_on` (e.g. 7 days); avoid `detail_message CONTAINS` where possible; measure.
- **PN3** Log retention: date bound in `listBatches` (e.g. 90 days) + OOB Table Cleaner (`sys_auto_flush`) on final rows older than N months. `listBatches` part ✔ in 0.6a (§5.11); Table Cleaner rules ✔ in 0.6b (§5.12). **Decided 2026-12-21:** no property: the `age` of the `sys_auto_flush` record is the setting (12 months = 31,536,000 s); the `listBatches` window is a constant (90 days).
- **PN4 ✔ (closed, not built)** Server cache of the dependency impact keyed by last sync time + max `sys_store_app.sys_updated_on`. Measured in 0.6a (§5.11): `updatableApps` ~160 ms on Brazil Patch 3w51 (1,588 `sys_store_app` rows), almost all of it the one catalog scan, which a cache key would still need (max `sys_updated_on`) and the Wizard list needs anyway. **Closed on these numbers (decided 2026-12-21):** no cache.

### 5.5 Security (new) — SEC1–SEC3 and S13 ✔ in step 0.7 (§5.13)
- **SEC1 ✔** `releaseStuckOperation`: persistent audit record (who, when, instance, tracker, app, lock count, backup id). `security_admin` is **not** required (decided 2026-12-21).
- **SEC2 ✔** `monitorBatches` and the unused `getInstanceInfo` are no longer client-callable: the job calls `NPUReconciler.runJob()`.
- **SEC3 ✔** The client sends reason codes + HTTP status, the server composes the log text.
- **S13 ✔** (from §5.3, decided 2026-12-21): the Store sync lock moved from the `x_npu.sync_runtime_state` property to the state table `u_plugin_updater_state` with a conditional write like `casRow` (data, not metadata: not captured in update sets). Reason: `updateMultiple` on `sys_properties` writes nothing (§5.10).
- **✔ Template helper with escaping by default in the UI** (step 0.8a, §5.14): `h()` / `raw()`; `esc()` is only called inside `h()` and `tools/check.js` fails otherwise.

### 5.6 Architecture
- **AR1 Split the Script Include** (Global, non client-callable, unique names to avoid §15.10 shadowing):
  `NPUCatalog` (index, updatable apps, impact) · `NPUStoreSync` · `NPUInstallLog` (snapshots, CAS, claim) · `NPUReconciler` (monitor, re-verify) · `NPUQueueHealth` · `NPURemote` (alias, transport, remote adapters) · `NPUFleet` (snapshot, matrix) · `NPUSchedule` · `PluginUpdaterAjax` reduced to a façade (guard, parameters, JSON).
  Local and remote share one interface: each module receives a data-access adapter (local GlideRecord / remote REST).
- **AR2 ✔ (step 0.9b, §5.17)** Move version history out of code comments into the spec; keep invariants only.
- **AR3 ✔ (step 0.8a, §5.14; the JS stays in the page, decided 2026-12-21)** UI modules inside the IIFE: Api, State, Router, views (Home/Fleet, Wizard, Monitor, Queue, Instances, Guide), Render helpers. Remove dead state (`installRows`, `historyRows`, `sessionId`, `POLL_*`, `BATCH`, `pollTimers`, `pollDeadlines`, `if(true) return ''` in `renderSuitePanel`). ~ Evaluate moving the JS into the `client_script` field of `sys_ui_page` (not a UI Script, so allowed by CLAUDE.md) to escape the Jelly parser constraints (§15.16).
- **AR5 Single response contract** for every Ajax method: `{ok, code, error, data, apiVersion}`. An `apiVersion` mismatch shows "The app was updated, reload the page".
- **AR6 Tests:**
  - offline check script **committed in the repo** (`node --check`, ES3 reserved-word check, strict-XML check of the UI Page with `<script>` masked);
  - ATF server-side tests for `_cmpVer`, bounded JSON, operation-detail parsing, impact walk on fixtures, CAS flows, outcome rule. **Moved to Phase 7 (decided 2026-12-22, §5.17):** no ATF test exists yet; until then `tools/harness.js` (Node, in-memory emulation of the Glide APIs) is the only automated test.
- **AR7** De-duplicate root-operation lookup (`findLaunch` / `_ownsInstall`); remove `_findWorker` (no callers).

### 5.7 Step 0.3 — Script Include split and batch table ✔ (2026-12-21)
Covers AR1, AR5, AR7 and the batch table of §6 (O1). Commit `440064a` on `release/2.0`. The other Phase 0 items (N01–N09, §19.15, PN, SEC, AR2, AR3, AR6 ATF; there is no AR4) are untouched: the outcome logic moved, it did not change.

**Modules** (`src/script_include/`, Global, `client_callable=false`, `access=package_private`):

| Script Include | Content |
|---|---|
| `NPUBase` | Base class of every module. `initialize(adapter, shared)`: the **adapter seam** of AR1 — only the local adapter exists, the modules still use GlideRecord directly, and a non-local adapter throws in the constructor. The interface is designed in Phase 2 on the REST contracts verified in Phase 1 (V5). `shared` holds the module instances and the tracker states of one request (no static cache). `_ok`/`_err` result shape `{ ok, code, error, data }`; common helpers (`_sysId`, `_cmpVer`, `_trackerStates`, `_parseOpDetail`, `_platformProp`, …); `_findRootOperation` (AR7). |
| `NPUCatalog` | instance info, updatable apps, in-flight apps, dependency impact |
| `NPUStoreSync` | Store sync (Run Once job, `x_npu.sync_runtime_state`) |
| `NPUInstallLog` | createBatch, row snapshot, CAS, claim, attach/fail, batch reads and status, batch table |
| `NPUReconciler` | monitor (`run`), re-verify passes, Cancel queued |
| `NPUQueueHealth` | install queue health and stuck-operation release |
| `PluginUpdaterAjax` | the only client-callable record: admin guard, parameters, AR5 response. `monitorBatches` kept for the job (`new global.PluginUpdaterAjax().monitorBatches()`). |

`NPURemote`, `NPUFleet`, `NPUSchedule` are not created yet (Phases 2–4). Endpoint-level module methods return `{ ok, code, error, data }`; data-level methods (`instanceInfo`, `updatableApps`, `updateImpact`, `health`, …) return the object and may throw.

**AR5 contract.** Every Ajax method returns `{ ok, code, error, data, apiVersion }`, `code` ∈ `ok | forbidden | bad_request | not_found | conflict | error`. `conflict` = valid request refused by the current state (claim of a row no longer launchable, release refused): `data` carries the details. An unhandled exception becomes `code: error` (before: empty response). `getQueueHealth` with status `unavailable` is still `ok` (a queue state, not a call failure); a partial release is `ok` with `data.ok=false`. `apiVersion` is `2.0.0` (changes with every release, O3). UI: `ajax()` calls `cb(err, data, env)`; on a mismatch, or on a response without the envelope, a one-time banner asks to reload the page.

**AR7.** `NPUBase._findRootOperation(appId, fromMs)` is the single lookup of the root `sys_execution_tracker` (no parent, type `sys.applifecycle.operation`, `detail_message` contains `app=<sys_id>`, created from `fromMs` − 120 s). `_findWorker` removed.

**Batch table.** `createBatch` inserts the record after the rows (`u_state=running`, `u_total`; an insert failure is logged and the batch is read from the log). `NPUInstallLog.refreshBatch` recomputes counters, `u_state` (same rule as the Monitor: `running`/`complete`/`partial`/`failed`/`cancelled`) and `u_ended_on`; it is called by the reconcile for every batch with a finalized row, by Cancel queued, `failRow` and `failRows`. `listBatches` takes the counters from the record and groups the log only for legacy batches; `getActiveBatch`/`getMyLatestBatch` still read the log. `scheduled` and `u_relaunch_of` are defined but not used yet.

**Deployed** on `demobcrmeraptor172149` (Brazil Patch 3w51), update set *Now Plugin Updater 2.0.0 - Phase 0.3* (local, in progress, 43 entries): table `u_plugin_updater_batch` (`ws_access=false`) with the 10 fields of §6, 6 `u_state` choices, 4 record ACLs + 4 `sys_security_acl_role` on `admin` (written by an admin background script, no elevation needed), 6 new Script Includes, `PluginUpdaterAjax` and `pgi_plugin_updater` updated; every script and the page verified by length and SHA-256 against `src/`. Deploy path that keeps the code out of the conversation: the files are uploaded as one JSON attachment and read server-side with `new GlideSysAttachment().getContentStream(id)` + `GlideTextReader` (`getContent`/`getContentBase64` return undefined in that global context), then written with GlideRecord (never REST for `html`, v1 §12.1).

**Verified:** offline checks; a Node harness (AR5 envelope, `forbidden`/`bad_request`, batch state rule, `_cmpVer`, shared modules, adapter refusal); a read-only smoke test of the façade on the instance (every method in the new contract, `conflict` on a claim of a complete row, 6 legacy batches listed, queue healthy); the monitor job runs on the new code without errors. Found and fixed by the smoke test: `createBatch` with `[]` reported "apps must be an array" because an empty array is falsy in the global Rhino (v1 §15.17).

**Verified on 2026-12-21 (browser and real install):**
- UI in the browser (Playwright, autonomous login): Home (v2.0.0, instance data, KPIs), Wizard up to the confirmation dialog and back with "Review selection", Monitor (queue healthy, legacy batches, batch detail), Guide; no NPU error in the console, no "reload the page" banner. `getUpdateImpact` answers in the AR5 envelope (`apiVersion` 2.0.0).
- Store sync from the Home button (NPUStoreSync): finished in ~90 s, 1 update found (ITOM Cloud Services Core 4.3.0 → 4.3.4).
- Batch record without install: `createBatch` + Cancel queued (`b_mxx3d6yl_6816f79c`) → record created with `u_total=1`, closed `cancelled` with `u_cancelled=1` and `u_ended_on`.
- Real install from the Wizard (`b_mxx3e9fz_6816f79c`): installed version 4.3.4; row `complete` with pid; batch record `complete`, `u_complete=1`, `u_ended_on` set (~75 s). The `cancelled` row of the same app in the previous batch stayed `cancelled` with its message.
- Found: after the batch completes, the Monitor batch selector still labels it "running" (the list is not reloaded); to fix with N05.


### 5.8 Step 0.4a — outcome bugs N01–N04 ✔ (2026-12-21)
On `release/2.0`. Update set *Now Plugin Updater 2.0.0 - Phase 0.4* (local, in progress, 4 entries) on `demobcrmeraptor172149`. No new table, field or ACL; `apiVersion` stays `2.0.0` (O3).

**N01 — re-verify rule** (`NPUReconciler._reverifyPass`). The installed version says the app is installed, not who installed it.
- A `failed`/`cancelled` row **with pid** becomes `complete` only if there is **no newer row of the same app** in any batch (`_newerRow`: later `u_started_at`; a `cancelled` row without pid does not count, it never launched anything).
- With a newer row the status is kept and the message becomes, once: `Superseded: the application was installed by a later batch (<batch>, <time>). Original reason: <message>`.
- The message is never wiped: a row turned `complete` reads `Installed after re-check. Earlier: <message>`.
- `cancelled` rows with pid are re-verified only for `REVERIFY_PID_DAYS` = 7 days (`u_completed_at`); before, no age limit.
- Rows without pid: rule S5 (`_ownsInstall`) unchanged.

**N02 — server-side filter and window** (`NPUInstallLog.batchStatus`, `getBatchStatus`). New optional parameters: `status` (CSV of `queued`, `installing` (+ legacy `in_progress`), `complete`, `failed`, `cancelled`), `offset`, `limit` (1–`ROW_CAP` = 500), `order` (`name` default, `active` = non-final rows first, each group by name). Invalid values → `bad_request`. New response fields: `rowsMatched`, `offset`, `limit`, `maxUpdated` (max `sys_updated_on` of the batch, UTC; informational: it does not see `updateMultiple` writes, §5.12; the PN1 token is `token`); `truncated` now means `rowsMatched > rows`. Without parameters the rows are those of 1.7.2. UI: the Monitor always asks `order=active`; KPI filters and "Show only failures" send `status` to the server; beyond 500 rows "Previous/Next 500" move the window. Column sorting stays client-side, within the window (no server `sort` parameter).

**N03 — accepted launch** (UI `attachAccepted`). After an accepted CICD POST: up to 3 `attachWorker` attempts (`conflict` "different worker" counts as linked), then `findLaunch` (which links the found operation itself). If still unlinked the install counts as launched, is never re-POSTed, and the Launch view stays open with "launched, to be checked". The 120 s watchdog no longer marks an accepted install as failed.

**N04 — silent errors** (UI). Wizard steps 1–2 show "Dependency impact unavailable" when `getUpdatableApps` returns `impactError`; the Home shows "Install queue status unavailable" on `queueHealthError` or queue status `unavailable`.

**Tools** (AR6): `tools/harness.js` — the modules in Node on an in-memory emulation of the Glide APIs (8 N01 tests, 7 N02 tests); `tools/build_bundle.js` — deploy bundle with length and SHA-256 per file.

**Verified:** `tools/check.js` and `tools/harness.js` (15/15); deploy verified by length and SHA-256 against `src/`; read-only smoke test of `getBatchStatus` (filter, window, `bad_request`, `maxUpdated`) and of the Monitor filters (request carries `status`) on the 130-app legacy batch; N01 on the instance with test data on the step 0.3 batch (complete with kept reason; Superseded with a synthetic newer row, written once; data restored, synthetic row deleted); N03/N04 in the browser with simulated responses and a fake app (no write reached the instance, CICD POST simulated).

### 5.9 Step 0.4b — outcome bugs N05–N09 ✔ (2026-12-21)
On `release/2.0`. Same update set as 0.4a, *Now Plugin Updater 2.0.0 - Phase 0.4*, on `demobcrmeraptor172149`. One new field (`u_cas_token`); no new table, ACL or choice (`partial` already existed); `apiVersion` stays `2.0.0`.

**N05 — view-aware Refresh** (UI). The top-bar Refresh calls `refreshCurrentView()`: in the Monitor it does what "Refresh now" does (reconcile, queue health) and reloads the batch selector; elsewhere it reloads the Home data (in the Wizard `afterAppsReload` redraws steps 1–2). **§5.7 defect:** `pollMonitor` reloads the selector when the batch state changes (e.g. `running` → `complete`); `listBatches` returns `state` (same rule as the Monitor) and the selector labels `running`, `partial`, `cancelled`.

**N06 — Installing KPI** (`NPUInstallLog.activeBatch`). Order: (1) a log row, of any user, whose `u_progress_id` is a running CICD worker; (2) the user's batch with an `installing`/`in_progress` row (latest `u_started_at`); (3) the user's batch with a `queued` row; (4) none, with `external: true` when workers are running. UI: with `external` the Monitor opens with "The install running now was started outside Now Plugin Updater"; a batch not among the user's 20 is added to the selector. Guide text updated.

**N07 — `partial`** (`NPUInstallLog.batchState`, used by the Monitor, `refreshBatch` and `listBatches`). Final batch: complete > 0 and (failed > 0 or cancelled > 0) → `partial`; complete = 0 and failed > 0 → `failed`; only cancelled → `cancelled`; only complete → `complete`. Summary: "Finished with failures" when failed > 0, otherwise "Partially installed". Existing records are recomputed when their batch is touched again; the Monitor computes the state from the counts.

**N08 — conditional write** (`NPUInstallLog.casRow`). The loser of two writers on one snapshot cannot be told apart by the row's own values (same status and message). *(Correction 2026-12-21, §5.12: the harness assumed that `updateMultiple` increments `sys_mod_count`; it does not. The token fixes N08 regardless.)* Each write now sets a unique token (`gs.generateGUID()`) in the new field `u_plugin_updater_install_log.u_cas_token` (string 40, "CAS Token"); a writer wins only if it re-reads its own token. The condition (status and message read in the snapshot) is unchanged. Without the field (partial update set) `casRow` keeps the 1.7.2 rule instead of failing every write.

**N09 — transient launch errors** (UI `isTransient`). HTTP 409/429/503 stay transient (409 = single-flight conflict). Other statuses only with `mutex`, `enqueue`, `try again`, or "another/an operation|install|upgrade … in progress|running". A 400 naming "another application" now fails at once with its message. Out of scope, still open: `retryOrFail` re-POSTs without `offering` (v172 backlog).

**Deployed:** field `u_cas_token` (`sys_dictionary` + `sys_documentation`, `sys_scope=global`); `NPUInstallLog` and `pgi_plugin_updater` verified by length and SHA-256 against `src/`. The update set holds 8 app entries (0.4a: 3 Script Includes and the UI Page; 0.4b: dictionary and label of `u_cas_token`) plus entries the platform captures into the admin's current set: 2 `Task Filter` entries (`dynamic_schedule_task_filter_*`, re-captured every hour at :35, cannot be moved to Default: the move is ignored) were deleted from the set; 8 `MetricBase Dashboard Stats` entries were moved to Default, and 6 more were captured again during the browser tests. Before the set is closed, list and remove every entry that is not app metadata. The Phase 0.3 set holds the same kind of entries (8 MetricBase, 2 Task Filter, 1 ECC Queue Authorization Policy): to check before packaging (Phase 7).

**Verified:** `tools/check.js`; `tools/harness.js` 34/34 (19 new: N07 rule, `refreshBatch` and `listBatches` state; N08 two writers on one snapshot, `cancelRemaining` twice, missing field; N06 priorities and `external`). Read-only on the instance: the two step 0.3 batches keep `cancelled` and `complete`; `activeBatch` empty, not external; `listBatches` carries `state`; the monitor job runs on the new code without errors. Browser with simulated responses: N05 (Refresh in the Monitor = reconcile + selector, no Home reload; in the Guide = Home reload), §5.7 + N07 (selector `running` → `partial`, "Partially installed"), N06 (another user's batch selected; external notice, cleared on reopen), N09 (400 "another application": 1 POST, failed at once; 409: retried).

**Incident during testing.** A first browser run removed its routes before leaving the page; a `beforeunload` dialog kept the page alive and one 409 retry reached the real CICD API for the fake app id. The platform created one failed `sys_execution_tracker` ("Unable to process schema and dependencies"); no worker, no log or batch row, queue healthy. The test now clears `onbeforeunload`, goes to `about:blank` and only then removes its routes. The failed tracker was left in place.

### 5.10 Step 0.5 — Script Include findings S8–S21 ✔ (S13 → step 0.7, done: §5.13) (2026-12-21)
On `release/2.0`. New update set *Now Plugin Updater 2.0.0 - Phase 0.5* (`11ea21a1c3119f1043a2bbaf0501312d`, local, in progress) on `demobcrmeraptor172149`. No new table, field or ACL; `apiVersion` stays `2.0.0`. Phase 0.4 stays in progress until its noise is cleaned. AR4 does not exist: AR numbering skips from AR3 to AR5 since the first draft.

| Id | Where | Fix |
|---|---|---|
| S8 ✔ | `NPUReconciler.cancelRemaining`, `NPUCatalog.inFlightApps`, `NPUBase.PENDING_STALE_HOURS` | Manual, not automatic (decided 2026-12-21, see below). A row whose operation is Pending with no update for more than `PENDING_STALE_HOURS` = 72 h (the NowMQ queue expires after about 3 days, v1 §4.6) can be cancelled by *Cancel queued*: "Cancelled by <user>: the platform operation stayed Pending for N h"; the result carries `stalePending`. If the app installs later anyway, the re-verify of cancelled rows with pid (7 days, N01) turns the row `complete`. The monitor never closes such a row by itself. `inFlightApps` skips the same operations in both query branches, so the app is selectable again and `createBatch` (S14) accepts it. |
| S9 ✔ | `NPUQueueHealth._qhLockOwners` / `_qhLockOwner` / `_releasePlan` | The padlock read is capped at 100 rows for all owners: count and lock age now come from one `GlideAggregate` per `lock_key` (`_qhLockStats`: COUNT, MAX created/updated, MIN created). Card and release share `_releaseRefusal` (too many locks, not root, not an install, not running, tree too large): the card no longer offers *Release* above `QH_LOCK_CAP`. New owner field `locksShown`. |
| S10 ✔ | `NPUCatalog.updateImpact`, `_suiteImpact` | A scope with only an inactive `sys_store_app` row is not installed: no dependency or suite impact. |
| S11 ✔ | `NPUStoreSync.start` | If the job is inserted with another sys_id, both ids are deleted (before: the real job stayed active and never removed itself). |
| S12 ✔ | `NPUStoreSync._syncRunning`, `NPUBase._platformPropRec` | `apps_sync_progress` > 0 not updated for more than `SYNC_LOCK_TTL_MS` (30 min) is a dead platform sync: no more `alreadyRunning` forever. Verified: the platform updates the record at every phase (`sys_mod_count` 4480 on Brazil Patch 3w51). |
| S14 ✔ | `NPUInstallLog.createBatch` | Apps in flight on the platform (`NPUCatalog.inFlightApps`, `source: platform`) are skipped: "already being installed outside Now Plugin Updater". |
| S16 ✔ | `NPUInstallLog.activeRows`, `NPUReconciler.run` | Every active row is read in `sys_id` pages of 500 (before: `sys_updated_on` order + `setLimit(2000)` starved the rows beyond 2000). Cap `ACTIVE_SCAN_CAP` = 10,000 with a warning only if a row lies beyond it; one active row per app (`busy` rule) keeps the count far below. |
| S17 ✔ | `NPUInstallLog.findLaunch` | No claim and no pid → `{found:false, unknown:true}`, no fallback to `u_started_at` (could match another admin's install); `unknown` never makes the client re-POST. The write result counts: `attached` true only if the re-read row carries the pid; with a lost CAS the answer stays `found:true` (`found:false` would trigger `retryOrFail`, a second POST). |
| S18 ✔ | `NPUReconciler.opState` | A tracker-only operation with a state outside the five known ones is "no operation": version rule, then the 60-minute timeout (before: `queued` forever). |
| S19 ✔ | `PluginUpdaterAjax` | Verified in the browser: GlideAjax does not run `_`-prefixed methods (`_okRes`, `_guard`, `_p` answer null), and the non client-callable modules answer null even for public methods. No change. |
| S20 ✔ | `NPUReconciler.cancelRemaining` | A lost CAS on a running row counts as `changed`, not `alreadyStarted`. |
| S21 ✔ | `NPUInstallLog.batchStatus`, UI `pollMonitor` | A batch without rows answers `not_found` (before: `running` with 0 rows); the Monitor shows "This batch no longer exists. Choose another batch.", hides *Cancel queued* and stops polling. `batchState` unchanged. |

**Fixes stopped during implementation and re-decided (2026-12-21):**
- **S8.** The first approved rule closed the row automatically when no undelivered `sys_nowmq_message` carried the tracker id. On Brazil Patch 3w51 the subject `sys.applifecycle.operation` exists but has no message at all, live or in `sys_nowmq_message_archive`: delivered operation messages are deleted, not archived (none for the step 0.3 install). The body format (`sys_execution_tracker_id`) was verified only on Brazil Patch 1 during the 1.7.0 incident (v1 §4.6); with a changed format "no message found" would close live rows. **Decision:** manual cancel only (table above).
- **S13.** The approved CAS (`updateMultiple` on the property record, condition on `value`, `setWorkflow(false)`) is not possible: `updateMultiple` on `sys_properties` writes nothing, not even with the name as only condition, while the same condition matches in a query (measured 2026-12-21, value restored, 0 captures). **Decision:** state table in step 0.7 (§5.5). Rejected: a lock row in `u_plugin_updater_batch` (mixes batches and sync state) and an insert-based lock on a unique property name (the delete at the end of each sync would likely leave a `sys_metadata_delete` row).

**Deployed:** `NPUBase`, `NPUCatalog`, `NPUInstallLog`, `NPUQueueHealth`, `NPUReconciler`, `NPUStoreSync`, `pgi_plugin_updater`, verified by length and SHA-256 against `src/` (S8 in a second deploy of `NPUBase`, `NPUCatalog`, `NPUReconciler`); bundle attachments deleted. The 8 `MetricBase Dashboard Stats` entries the platform captured into the set were moved to Default (approved): the set holds exactly the 7 app entries (6 Script Includes, the UI Page).

**Verified:** `tools/check.js`; `tools/harness.js` 66/66 (32 new, 5 for S8: cancel after 4 days, not after 2, never by the monitor, later install re-verified, `inFlightApps` skip; emulation extended with `get(field, value)`, `deleteRecord`, `setNewGuidValue`, `STARTSWITH`, MIN, a minimal `addEncodedQuery`). Read-only on the instance: queue health (`healthy`), impact (no updatable app, no `impactError`), `_syncRunning` false, 0 active rows, `not_found` on a missing batch, the step 0.3 batch still `complete`, `findLaunch` on a complete row unchanged, the monitor runs without errors, no warn/error in `syslog`. Browser with simulated responses (the `not_found` came from the real server): S21 message, no further poll after 20 s, *Cancel queued* hidden; Monitor on the real step 0.3 batch unchanged; no JS error, 0 CICD POST, no `sn_cicd` transaction. S10 could not be compared against real impact data (no updatable app on the instance).

### 5.11 Step 0.6a — performance P1–P8, PN2 and the `listBatches` part of PN3 ✔ (2026-12-21)
On `release/2.0`. New update set *Now Plugin Updater 2.0.0 - Phase 0.6* (`d7f47d61c359df109bf7310a05013162`, local, in progress) on `demobcrmeraptor172149`, shared with step 0.6b. Server only: no new table, field, property or ACL, no UI change; `apiVersion` stays `2.0.0`. Step 0.6 was split (decided 2026-12-21): 0.6b holds PN1 (server and UI), the UI notice of P4 `truncated`, and the Table Cleaner rules of PN3, which need a browser test and a live test with test data. PN4 is closed on the numbers below (decided 2026-12-21): no cache.

| Id | Where | Fix | Measured (harness: queries/rows; instance: median of 10 runs) |
|---|---|---|---|
| P1 ✔ | `NPUCatalog.updatableApps`, new `_loadStore` | One read of `sys_store_app` (ordered by name) gives the index, the Wizard list and the up-to-date count; `updateImpact(scopes, store)` reuses it. Same conditions as the two 0.5 queries: a NULL boolean is neither true nor false. | `sys_store_app` queries 3 → 1. Instance: 937 up to date and the same list/impact hashes as before; time ~160 ms before and after (the full scan dominates). |
| P2 ✔ | `NPUCatalog._suiteImpact` | Members of every chosen config in one `suite_config IN` query (chunks of 400), grouped in memory. | m2m queries: one per suite family → 1. |
| P3 ✔ | `NPUStoreSync.progress`, `NPUBase._platformProps`, `_syncRunning(rec)` | Both platform properties in one `nameIN` query; `_syncRunning` reuses the record. The state read stays (S13 moves it to a table in 0.7). | `sys_properties` reads per poll 4 → 2. Instance: 6 → 3 ms. |
| P4 ✔ | `NPUCatalog.updateImpact` | Only the exact `scope@version` pairs the walk looks up are read, level by level (`scope IN ^ version IN`, chunks of 400): `root@latest`, then `dep@minVersion` for deps that are not `com.*`, installed and active, and above the installed version. Superset of what the walk visits, so the result is the same. New `truncated` when a read cap (`sys_store_app`, `sys_app_version`, suite members, depth 12) is hit, with a warning. | Harness fixture: `sys_app_version` rows 39 → 8 (queries 2 → 4: one per level of pairs). Same result as 0.5 on the fixture and on 200 random graphs. Instance: only 4 installed apps have a `sys_app_version` row for their latest version, so no measurable difference there. |
| P5 ✔ | `NPUReconciler.run`, new `_reverifyCandidates` | No worker read without active rows. One query for both re-verify passes: (A or B) and (A or C) inside the 7-day window, where A = closed in the last 6 h, B = cancelled, C = with pid; newest first, cap 600 with a warning. | Idle run: queries 5 → 2. Instance: 9 → 5 ms. Same rows re-checked as 0.5. |
| P6 ✔ | `NPUReconciler.run`, new `NPUQueueHealth.treesLastUpdated` | The stalled running operations of one run are checked with one shared level walk (`NPUBase._trackerLevels`) instead of `opTree` per row. **Decided 2026-12-21:** a truncated tree (over `QH_TREE_CAP` nodes or `QH_TREE_DEPTH` levels) does not close the row (before: the newest of the nodes read). `opTree` is unchanged (release). | 3 stalled rows: tracker queries 14 → 5. |
| P7 ✔ | `NPUInstallLog._dependencyTreeForBatch` | Level walk on `_trackerLevels`: `parent IN` in chunks of 400; the 5,000-node cap is per level, summed over chunks. | 450 roots: largest IN list 450 → 400, same tree as 0.5. |
| P8 ✔ | `NPUInstallLog.failRows` | Queued rows with no pid and an empty message: one `updateMultiple` per chunk with that condition and one CAS token, then one read of the token for the winners. Rows with a claim keep the per-row CAS (a claim written after the read must win). Without `u_cas_token`: per row. | 104 rows: log DB calls 205 → 7, same outcome. |
| PN2 ✔ | `NPUCatalog.inFlightApps` | The pending/running root branch is bounded to `TRACKER_WINDOW_DAYS` = 7 days (`sys_created_on>=javascript:gs.daysAgoStart(7)`). The level walks are not bounded: no measurable gain (below). `_findRootOperation` was already bounded; its `detail_message CONTAINS` stays (the tracker has no app field). | Instance (13,417 trackers, 171 roots): every tracker query 1–2 ms with or without a date bound; `sys_index` lists no index for the table. The encoded `javascript:` condition counts the same as `addQuery` (24 roots in 7 days). |
| PN3 (part) | `NPUInstallLog.listBatches` | Batches with a record come from the batch table (last 20 of the owner, any date); the log aggregate covers only legacy batches of the last `LIST_WINDOW_DAYS` = 90 days. | Instance: the same 8 batches, order and states as the 0.5 rule; ~4 ms. |

**Found during implementation.** The first deploy of P1 counted 1,352 up-to-date apps instead of 937: 415 active `sys_store_app` rows have `update_available` NULL, which the 0.5 condition `update_available=false` does not match. Fixed the same day (`_isFalse`, harness test with NULL values), NPUCatalog redeployed, hashes equal to the baseline. In `_reverifyPass` an `if (!finals)` on an array was replaced before the deploy (v1 §15.17).

**Deployed:** `NPUBase`, `NPUCatalog` (twice), `NPUInstallLog`, `NPUQueueHealth`, `NPUReconciler`, `NPUStoreSync`, verified by length and SHA-256 against `src/`; bundle attachments deleted. The 6 `MetricBase Dashboard Stats` entries the platform captured into the set were moved to Default (approved 2026-12-21): the set holds exactly the 6 Script Include entries.

**Verified:** `tools/check.js`; `tools/harness.js` 91/91 (25 new). Harness additions: query and row counter per table, parity tests that load the 0.5 modules from commit `9efa81d` with `git show` and compare results and query counts, comparison operators and `javascript:gs.<fn>(n)` in `addEncodedQuery`, default `sys_created_on`. Instance, read-only before and after the deploy (`.playwright-mcp/bg_measure_06.js`, `bg_verify_06.js`): results and hashes above, the 130-row batch status unchanged (14 ms, 32,981 bytes, the PN1 baseline), the install log not written (count and SUM of `sys_mod_count` unchanged), the monitor job runs without warnings or errors.

### 5.12 Step 0.6b — PN1 delta polling, P4 notice, PN3 Table Cleaner ✔ (2026-12-21)
On `release/2.0`. Same update set as 0.6a, *Now Plugin Updater 2.0.0 - Phase 0.6* (`d7f47d61c359df109bf7310a05013162`), on `demobcrmeraptor172149`. No new table, field or property; `apiVersion` stays `2.0.0`. Two new `sys_auto_flush` rules (data model, §6).

**Platform fact found by the measurement (decided 2026-12-21: option A).** `GlideRecord.updateMultiple` does **not** increment `sys_mod_count` and does **not** update `sys_updated_on` (measured on `u_plugin_updater_install_log`, 2.5 s pause, also through the real `casRow`: mod 0 → 0; `update()` does move both). Every write of the app on the log goes through `updateMultiple` (`casRow`, `failRows`, claim, cancel). The token approved in 0.6 (COUNT + SUM(`sys_mod_count`) + MAX(`sys_updated_on`)) was therefore blind to all of them and `maxUpdated` (N02) never saw a status change. It was deployed for ~10 minutes (no active batch), found by the first on-instance measurement, and replaced. Rejected: status counts + SUM(percent) (a claim changes only the message), a new millisecond field (a schema change for a problem solvable without).

**PN1 — delta polling** (`NPUInstallLog._pollState`, `batchStatus`, façade `getBatchStatus` parameter `since`; UI `pollMonitor`).
- `_newCasToken()`: 13 digits of epoch milliseconds + 26 characters of a GUID = 39 (field `u_cas_token` is string 40). Fixed width, so alphabetical order is time order. `casRow` and `failRows` use it (before: a bare GUID). `MAX(u_cas_token)` grows with every write.
- Token = `1 | COUNT | SUM(sys_mod_count) | MAX(sys_updated_on) | MAX(u_cas_token) | tree nodes | tree MAX(sys_updated_on) | status,offset,limit,order`. One `GlideAggregate` for the first four; the tree is the level walk (`_trackerLevels`, depth 8, cap 5,000 per level) from the `u_progress_id` of the **active** rows only (one read of the log, cap 2,000). `deps` is not in the key: a token from a complete response is valid for `deps=active`. Without `u_cas_token` (partial update set) the token is empty and the server never answers `unchanged`.
- With `since` equal to the current token the answer is `{unchanged:true, token, counts, status, checkedAt}`: no rows, no `_statusSegments`, no `sys_store_app` read. Never with `reconcile=1`. The token is computed **before** the rows are read: a change in between makes it older than the data, so the next poll is complete (a change is never lost). Ties: two writes in the same millisecond with a decreasing GUID would not move the maximum (accepted, negligible).
- UI: `since` is sent only by timer polls (every 15 s, active batches only, `monIsActive`) on the same view (batch, filter, offset) and never on a complete poll. Every explicit start (`startMonitorPolling`: open, filter, page, Refresh now, outcome of Cancel) clears the token and polls completely. On `unchanged` the Monitor updates counts, status and "Last refreshed" without redrawing; a status change reloads the batch selector.

| Measured on the instance (median of 15) | complete poll | unchanged poll |
|---|---|---|
| batch `b_mwtp8yo9_6816f79c`, 130 rows, no active row | 15 ms, 33,037 bytes (0.6a baseline: 14 ms, 32,981) | 3 ms, 247 bytes |
| 4 test rows, 2 active, real 5-node tree | 15 ms, 1,266 bytes | 6 ms, 254 bytes |

The saving is in log reads and bytes; an unchanged poll still walks the tracker tree of the active rows (it is what makes the token see dependency changes). Harness: queries 9 → 6, bytes 28,263 → 248. On the instance every write type moved the token: `casRow` status, percent only, message only (claim), `failRows`; the same state gave the same token and `unchanged`. A `deps=all` token is accepted for `deps=active`, another view or `reconcile=1` is not.

**P4 — notice** (UI `impactBanner`). `impact.truncated` shows "Dependency impact may be incomplete" in Wizard steps 1–2; `impactError` keeps "Dependency impact unavailable" (N04) and wins when both are set.

**PN3 — Table Cleaner rules** (inserted with GlideRecord, `sys_scope=global`, active, `cascade_delete=false`, captured in the update set; the platform also created one `sys_dm_policy` per table, captured with them):

| Table | `conditions` | `matchfield` | `age` |
|---|---|---|---|
| `u_plugin_updater_install_log` (`7ffaf9a5…310e`) | `u_statusINcomplete,failed,cancelled^EQ` | `u_completed_at` | 31,536,000 (12 months) |
| `u_plugin_updater_batch` (`440b3da5…314a`) | `u_stateINcomplete,partial,failed,cancelled^EQ` | `u_ended_on` | 31,536,000 (12 months) |

No property: the `age` of the record is the setting (decided 2026-12-21). `running` and `scheduled` batches and non-final rows are never deleted; a final row with an empty `u_completed_at` is never deleted either.

**The "Table Cleaner" trigger (`a1de683d…`).** Not broken: `trigger_type=2` is *Disabled* (choice list of `sys_trigger`), `job_classification` "On Demand.Table Cleaner", handler `BulkTableCleanerJob`, empty script, `run_count` 6, last updated 2026-11-20 by `system`; 427 triggers have the same type. The stale `next_action` is meaningless. The native *Execute Now* of `sys_trigger` is excluded for type 2 (`trigger_type != 2`) and the `sysauto` one needs a `sysauto` record: there is no documented way to run this trigger and it was not touched. What really runs the rules is the Data Management job **DMTableCleaner** (`sys_dm_job` `33eadc07…f204`, runs in `sys_dm_run`), **once an hour at :19:12** (verified over 8 hours of runs). The `[TableCleaner]` lines in `syslog` come from other jobs, not from this one.

**Proof with a temporary rule** (test key `b_npu_cleaner_test`, age 120 s, conditions limited to the key; test data inserted 13:30). The 13:19 run did not see the rules; at **14:19:12** `DMTableCleaner` ran both: log rule `record_count=3`, batch rule `record_count=1`, no error. Left alone: L3 (`installing`, old `u_completed_at`: the state filter works; the app's monitor failed it at 14:19:50 with the usual "never launched" timeout). Deleted: L1 (`complete`), L2 (`cancelled`), L4 (`failed`, completed more than 120 s before) and the `complete` batch. Then the test rows were deleted and the rules set to the final values above (verified by reading them back). The install log is back to 167 rows (SUM `sys_mod_count` 3), 2 batches.

**Deployed:** `NPUInstallLog` (twice), `PluginUpdaterAjax`, `pgi_plugin_updater`, verified by length and SHA-256 against `src/`; bundle attachments deleted. The 8 `MetricBase Dashboard Stats` entries the platform captured were moved to Default (approved), three times.

**Verified:** `tools/check.js`; `tools/harness.js` **115/115** (24 new: 14 for the token, 6 for writes through `updateMultiple` — the emulation now behaves like the platform, 3 of them fail with the first token — 4 for the banner and the UI conditions). Browser with a simulated server (`.playwright-mcp/test_06b.js`, timer 15 s shortened to 600 ms): 6 consecutive `unchanged` polls with `since`, DOM untouched, "Last refreshed" updated; a change gives a complete answer, a redraw and the new token; Refresh now = complete poll with `reconcile`, no `since`; KPI filter = complete then delta on the same view; a finished batch stops the polling and the selector no longer says "running"; P4 banner in steps 1 and 2; no JS error, 0 CICD POST, 0 blocked writes, no `sn_cicd` row in `syslog_transaction`.

**Open before packaging (Phase 7).** The update set still holds 2 `Task Filter` entries (re-captured hourly, cannot be moved: to delete with approval); the two `sys_dm_policy` entries come with the rules and stay. Phase 0.3 and 0.4 sets still hold platform noise.

### 5.13 Step 0.7 — SEC1–SEC3 and S13 ✔ (2026-12-21)
On `release/2.0`. New update set *Now Plugin Updater 2.0.0 - Phase 0.7* (`787b0229c3199f1043a2bbaf0501311e`, local, in progress) on `demobcrmeraptor172149`: 66 entries (2 tables, 20 dictionary entries and field labels, 8 ACL + 8 `sys_security_acl_role`, 7 Script Includes, the UI Page). `apiVersion` stays `2.0.0`. Before the step the 6 `MetricBase Dashboard Stats` of the 0.6 set were moved to Default and the 2 `Task Filter` entries deleted (approved): the 0.6 set holds its 12 entries; the same cleanup ran on the 0.7 set. The 0.3 and 0.4 sets were not touched.

**Decisions (2026-12-21).** D1: `security_admin` is not required for the release (the guard stays `admin`; the audit record is the control). D2: no automatic retention on the audit table (no `sys_auto_flush`, so no `sys_dm_policy`). D3: audit ACL write and delete are `answer = false` with `admin_overrides=false` (rows are written by the app only; scripts bypass ACLs, so the app and the reset script still work). `gs.hasRole('security_admin')` was measured only non-elevated (false for `admin`); the elevated case was not needed after D1.

**Tables** (Global, `access=public`, `ws_access=false`, created like the batch table of 0.3: `sys_db_object` + `sys_dictionary`). No `update_synch` attribute: records are never captured; measured with the workflow on, `sys_update_xml` 0 → 0 for insert, `updateMultiple` and `update()`. ACL: 4 per table, type record, one `sys_security_acl_role` each on `admin`, read back (no duplicates). The state table has `create/read/write/delete` on `admin`; the audit table `create/read` on `admin` and `write/delete` denied.

**S13 — Store sync lock** (`NPUStoreSync`). `_readSyncState` reads the row with the fixed sys_id `6e70755f73796e635f73746174655f31` (hex of `npu_sync_state_1`); `_casSyncState(state, expected)` returns `won`/`lost`/`error`: update = `updateMultiple` with condition on `sys_id` and the `u_cas_token` just read (or empty), the winner is the one who re-reads its own token (`NPUBase._newCasToken`, 39 characters, moved from `NPUInstallLog`); creation = insert with the fixed sys_id. `start` takes the lock before creating the job (a lost CAS answers `alreadyRunning`); the job script calls `new global.NPUBase()._storeSync().finish(startedAt, outcome, message)`, which writes only if the row still carries its own `startedAt` (up to 3 attempts). The old property is no longer read or written (it stays on an instance upgraded from 1.7.2; `reset_npu_instance.js` removes it).

**Platform facts measured.** (1) `updateMultiple` on the state table sets the fields and the token but, as on the other tables, not `sys_mod_count` nor `sys_updated_on`; the token is the only signal (this is why the condition and the signal are in `u_cas_token`). A stale-token write changes nothing; a NULL-token condition matches 0 rows when the token is set. (2) **The `unique` flag of a dictionary entry is not enforced on a table created this way**: `u_key` shows `unique=1` (as `u_batch_id` of the batch table) but a second insert with the same value succeeds (2 rows). The creation race is therefore closed by the fixed sys_id: a second insert with the same sys_id returns `null` (measured). The same may hold for `u_plugin_updater_batch.u_batch_id`; not measured; closed in step 0.9 as not relevant (§5.16, E). (3) `sysauto_script` has `update_synch=false` (collection attribute): a change to a Scheduled Job is **not captured** in the update set (see open point).

**SEC1** (`NPUQueueHealth`). `release` = `_releaseRun` + audit. After the plan and the first check pass, and before the backup or any change, an `attempt` row is inserted; if it cannot be saved, nothing is changed ("The audit record could not be saved, so nothing was changed."). The row is updated at the end (`released`, `partial`, `error` after a failure that changed something, `refused` after the backup) even if the body throws. A refusal by the checks writes a `refused` row (best effort); "nothing to release" writes nothing. `u_backup_id` is the sys_id of the backup attachment on the root tracker. On the instance: the `attempt` → `released` update path and the field values were read back on a test row (deleted); the real release of a stuck operation was **not** run (no stuck operation on the instance, and a fake lock was not created).

**SEC2.** `PluginUpdaterAjax` no longer has `getInstanceInfo`, `monitorBatches` and `_guardServer`; `NPUReconciler.runJob()` has the same guard (admin, `gs.error` if missing) and the same body. The Scheduled Job *Plugin Updater - Monitor Batches* (`4b2edfa0…`) now runs `new global.NPUBase()._reconciler().runJob()`. Verified through the real GlideAjax path (`xmlhttp.do`, session of the admin): both methods answer an empty answer, `getQueueHealth` answers normally; the job logged `monitorBatches checked=0 finalized=0` on the new code every minute, no warn/error.

**SEC3** (`NPUInstallLog.failMessage`, UI `failTrigger`). `failRow(log_sys_id, reason, http_status)` and `failRows(log_sys_ids, reason)` replace the `message` parameter. Codes: `launch_timeout`, `reserve_failed`, `no_progress_id`, `http_rejected`, `retries_exhausted`, `unverified_after_error`, `launch_failed`, `session_expired`, `batch_timeout`; an unknown or malformed code is `bad_request` and the row is untouched. The status is accepted only as a 3-digit integer 100–599 and appended as ` (HTTP nnn)`. The text of the platform answer is shown in the local error list of the page only; it is no longer sent or saved. Verified on the real server: `bad_request` for an unknown code, an injected code, free text and the old `message` parameter; `not_found` for a valid code on a missing row.

**Open point (decide before packaging).** The change to the monitor job script (SEC2) is deployed on the dev instance but is **not in the update set**: `sysauto_script` is not update-synchronized, so a change to a Scheduled Job is not captured (the entries of the 1.7.2 set were added by another route, 2026-11-22/23). `GlideUpdateManager2.saveRecord` is not in the official documentation and was not used. Options: add the job to the release set at packaging (Phase 7) from the published lineage; or validate an explicit add on `empgmarongiu1`.

**Deployed:** `NPUBase`, `NPUCatalog`, `NPUInstallLog`, `NPUQueueHealth`, `NPUReconciler`, `NPUStoreSync`, `PluginUpdaterAjax`, `pgi_plugin_updater`, plus the job script, verified by length and SHA-256 against `src/`; bundle attachment deleted. `reset_npu_instance.js` now cleans the four tables (rows, choices, labels, dictionary, history) and keeps removing the old property; not run (it only runs on `empgmarongiu1`).

**Verified:** `tools/check.js`; `tools/harness.js` **143/143** (28 new: state table CAS and lock, audit paths, façade without the removed endpoints, `runJob`, reason codes; the parity tests of 0.6 compare against 0.5 with the state read from the table). On the instance, a real Store sync from `NPUStoreSync.start`: lock row with a 39-character token, a second start `alreadyRunning`, one job, outcome `done` written by `finish` (14:46:50), the job removed itself, the old property untouched, 0 entries in the update set for the state rows, 0 `sn_cicd` transactions, no warn/error in `syslog`. **Not done:** the browser check of the page (the Playwright profile was locked by another process started at 14:27, not stopped); the UI wiring of the reason codes is covered by the harness (call sites and parameters read from the page source) and the server side by the real `xmlhttp.do` calls above. To repeat in step 0.8a with the browser.


### 5.14 Step 0.8a — AR3: UI modules, dead state, `h()` helper ✔ (2026-12-21)
On `release/2.0`. New update set *Now Plugin Updater 2.0.0 - Phase 0.8* (`dacc9a6dc31d9f1043a2bbaf0501313d`, local, in progress, **shared with 0.8b**) on `demobcrmeraptor172149`; the 0.7 set stays closed. Only the UI Page changed (`pgi_plugin_updater`, 167,355 characters, SHA-256 `119e1cd5…030d1c`, verified by length and hash after the write; the bundle attachment was deleted). `apiVersion` stays `2.0.0`. Nothing else was written: no table, field, property or server code.

**Decisions (2026-12-21).** The JS stays in the page (the `client_script` field of `sys_ui_page` was not measured and the page uses no `${}`). The dead suite panel is removed, not kept. CSS is untouched, so the `.impact-panel*` rules are now unused (`.impact-list` is still used by the confirmation dialog). Out of scope, left for 0.8b: U7–U19, A1–A2, C6–C8.

**(a) Dead code.** Removed from `S`: `installRows`, `historyRows`, `sessionId`, `pollTimers`, `pollDeadlines`, `POLL_INTERVAL`, `POLL_TIMEOUT`, `BATCH`. Removed: `renderSuitePanel` (it returned `''` through `if(true)`), `wireSuitePanel`, `wireToggle` (only used by the previous one) and their four call sites. `impactRowsHtml` stays.

**(b) Modules inside the IIFE.** `S` (State) first, then `Render` (esc, dialogs, sorting, pagination, `h`/`raw`), `Api` (GlideAjax, timeouts, `apiVersion`), `Router` (view switch, refresh, `init`), `Home`, `Sync`, `Wizard` (steps 1–2, impact, confirmation dialog), `Launch`, `Monitor`, `Queue`, `Guide`. Each module returns only what other modules call; cross-module references read `Module.name`, evaluated at call time. The helpers used everywhere (`$`, `esc`→now internal, `num`, `plural`, `once`, `debounce`, `statusPill`, `ajax`, `h`, `raw`) are local aliases taken at construction, so `Render` and `Api` are built first. The move was done by an AST script (every top-level declaration assigned to a module, references resolved by scope; it stops on a name without a module, a cross-module write or a name clash), not by hand. No outcome rule, text or CSS class changed.

**(c) `h()` and `raw()`.** `h('<td>{}</td>', value)`: positional `{}`, every value escaped with `esc`; `raw(html)` marks a fragment that is already safe. The result is a plain string, so a forgotten `raw()` shows up as a visible double escape, never as an injection. `h()` throws if placeholders and values differ. No `${}` and no template literal (Jelly evaluates `${...}` in the document). All render points were converted: 95 concatenation chains became `h()`, 9 lone `esc()` became `h('{}', x)`; what was not escaped before is now an explicit `raw(...)` (126 places, the audit points) or a plain argument when it is a number or a literal without markup (36). The 15 local variables called `h` became `markup` (`host` in `closeModal`). `innerHTML` is now assigned only static text, `''`, the result of `h()` or the HTML already stored in `S.syncView.html` / `S.queueResult.html`.

**`tools/check.js` (new rules).** `esc(` outside `h()`; the first argument of `h()` must be a constant string and the number of `{}` must equal the number of values; no template literal or `"${"`; `innerHTML` is not assigned a concatenation with dynamic values. Each rule was shown failing on a deliberately wrong copy.

**Method — golden master.** Before touching the code, 44 scenarios were captured from the deployed 0.7 with a fully simulated server (fixed fixtures, so the HTML does not depend on instance data; names with `<`, `&`, `"` and `'`): Home (with and without apps, error, queue healthy / blocked / unavailable; busy renders as healthy), Wizard step 1 (sort by name and scope, page 2, page size, dependency tree, banner truncated / error, empty), step 2 (filter, scope filter, select all / none, page 2, three apps selected), confirmation dialog (open, lists expanded, cancelled), Launch with errors (and a reason opened), Monitor (running batch, complete, partial, missing, no batches, KPI filters, page 2, sort, "Why failed", queue blocked / busy), Guide. A second run of the Monitor family was identical byte for byte. After the refactor and the deploy the same 44 were captured again: **44/44 identical, 0 differences** (`.playwright-mcp/golden/before` vs `after`).

**SEC3 in the browser (open since 0.7).** Server simulated, the CICD POST always answered by a route (15 simulated POSTs, 0 real, 0 `sn_cicd` rows in `syslog_transaction`). What the client sends to `failRow` / `failRows`, before and after the refactor (identical): `retries_exhausted` with `http_status=503` (1 + 8 POSTs), `no_progress_id`, `unverified_after_error` (lost response and `findLaunch` failing), `launch_timeout` (watchdog; timers scaled 1/100), `reserve_failed` (`claimRow` refused, no POST), `http_rejected` with 400 and with 500, `failRows` with `session_expired` (ids only), `failRows` with `batch_timeout` (batch created after the client stopped waiting). Only `log_sys_id`, `reason`, `http_status` / `log_sys_ids` travel; no `message`. `launch_failed` is only the default and no path reaches it.

**Verified.** `tools/check.js` green; `tools/harness.js` **149/149** (143 + 6 for `h()`: `<`, `&`, `"`, `'`, `null`, `undefined`, `0`, `false`, `raw`, nested `raw(h())`, order, a value containing `{}`, `$&` in values, a mismatch throws, no `${` or backtick in the script). Static check: no undeclared identifier; no declared function uses `this` directly (calls became `Module.f()`). In the browser: 0 JS errors, 0 CICD POST, 0 blocked writes; no warn/error from the app in `syslog` (the platform noise there comes from Flow Designer, the demo-hub app, the ITOM metrics job and the CMDB data manager).

**Open.** The set holds 2 `MetricBase Dashboard Stats` entries captured by the platform (to move to Default with approval, as in 0.6 and 0.7, before closing). The `harness` regex for `impactBanner` now expects the 4-space closing of a module function.

### 5.15 Step 0.8b — UI Page U7–U19, A1–A2, C6–C8 ✔ (2026-12-21)
On `release/2.0`, committed as `efcbe82` (pushed). Same update set as 0.8a (*Now Plugin Updater 2.0.0 - Phase 0.8*, `dacc9a6dc31d9f1043a2bbaf0501313d`). Only the UI Page changed (`pgi_plugin_updater`, 170,543 characters, SHA-256 `533cb4a2b0e35b58023e128b94c2434ce8df4970fa8d07891ca5ae1339037edc`, verified by length and hash after the write; the bundle attachment was deleted). `apiVersion` stays `2.0.0`. No table, field, property or server code was touched. Out of scope and untouched: C2–C5, AR2, F1–F13 (0.9), ATF and the exit criterion (0.10).

Method: each finding was re-read against the current code (line numbers of the 1.7.2 backlog no longer apply), then **fixed** or **closed with a reason**. Fixes were done in seven groups, with `tools/check.js` and `tools/harness.js` green after each one and a new test per fix that fails on the 0.8a code.

| Id | Decision | What changed |
|---|---|---|
| U7 | fixed | `ctl.settled`: `failTrigger` and `sessionExpired` take `ctl` and return if the app is already settled; the watchdog returns if `ctl.settled`; `linked`, `unlinkedLaunch` and the "found by `findLaunch`" path set it. The double count (`6 / 5`) happened when the watchdog fired while `failRow`/`failRows` was still in flight. |
| U8 | fixed | `offeringId` travels `fire` → `handleTrigger` / `afterLostResponse` → `retryOrFail` → `fire`: a retry after the offering was discovered no longer costs two POSTs (10 POSTs instead of 18 for 8 retries). |
| U9 | fixed | `selectMonBatch` puts "Loading batch…" in `#mon-body` and hides `#mon-cancel` when the batch changes (only for a real batch). Side effect: while a batch loads for the first time, a failed poll leaves the placeholder, because "Last refresh failed" lives in the rendered body. |
| U10 | fixed | `hadNeedFull` is read before the flag is reset; a failed poll restores it and retries even when the batch is no longer active. |
| U11 | fixed | `#app{overflow:hidden;overflow:clip}`: measured A/B in the same page, nav at `top:0` after a 400 px scroll with `clip`, `-394` with `hidden`. |
| U12, U13 | **closed** | AR5 (§5.6): a server error is `ok:false`, so the callback gets `e`; Home, Wizard, `claimRow` and `findLaunch` already treat it as unknown/failed. Only `code==='conflict'` reads as "changed". |
| U14 | fixed | The `getUpdateImpact` callback returns if the active view is not `wizard2` or `#modal-back` exists. |
| U15 | fixed (client only) | "Updating the application catalog…" only with `pct>0` (or an external sync); with `running` and `pct==0` the wait message is shown; `done()` clears `S.syncView` before the Home refresh. See the real-sync measurement below. |
| U16 | fixed | `renderWizard1` ignores a shared sort by `status`. |
| U17 | fixed | A queue-health exception shows `q.error` when `reason==='error'`. The server contract is unchanged. |
| U18 | fixed | The confirmation dialog passes the lists as `extraHtml` (inside `.npu-modal-extra`, 13 px), not inside the `<p>`; the empty `<p></p>` is gone. |
| U19 | **closed** | Not reproducible: `window.onbeforeunload` is `null` in the frame and in the top page at load, so nobody else's handler can be overwritten. The fix (`addEventListener`) would also break the test teardown (`window.onbeforeunload = null` in six scripts no longer removes it; a `beforeunload` dialog already let one real CICD POST escape in 0.4b). Decided 2026-12-21. |
| A1 | fixed | `#mon-live` (same id) is the first child of `#app`, outside every `.view`; `announce` is also called when the sync ends ("Store sync finished."), when it does not complete, and when a launch ends ("Launch finished: N of M installs launched[, K failed to launch]."). |
| A2 | fixed | `aria-current="page"` on the active nav tab (initial HTML and `showView`); `role="progressbar"` with `aria-valuemin/max/now` and an `aria-label` on the four bars (sync, launch, Monitor row, dependency row); `aria-checked` removed from the native "select all" checkbox; `aria-hidden="true"` on the Refresh svg. |
| C6 | fixed | Removed `.pill-success`, `.pill-in_progress`, `.cap-note-inline`, `.impact-panel`, `.impact-panel-head`, `.impact-panel-title`, `.impact-panel-title .accent-num`. `.impact-list`, `.impact-row`, `.cap-note` stay. |
| C7 | fixed | `S.loadedHome` removed with its dead check (`init()` calls `refresh()` before any click). |
| C8 | fixed | `wv` moved out of the `else` block to the Monitor module. |

**Tests.** `tools/harness.js` **169/169** (149 + 20): C6–C8, A1, A2 (source checks and an `h()` check for the escaped label), U9, U10, U11, U14, U16, U17, U18 (source checks), and U7, U8, U15 **by behaviour**: the `Launch` and `Sync` modules run in a `vm` sandbox with `fetch`, timers and `ajax` simulated and a synchronous promise. On the 0.8a code all the new tests fail, with the expected symptom (watchdog count 2 instead of 1, retry body `undefined`, "Updating…" at 0 %). The existing SEC3 regex was updated for the new `failTrigger(L, item, ctl, …)` signature.

**Golden master (§5.14 method).** Base regenerated from the deployed 0.8a (identical to the old "after", 44/44), then the deployed 0.8b: raw comparison 0/44 identical because every scenario captures the whole `#app` (nav, live region, svg). `.playwright-mcp/golden_norm.py` strips only the intended A1/A2 changes: **40/44 identical**, the other 4 are intended: `confirm_dialog` and `confirm_dialog_lists_open` (U18: the `.npu-modal-extra` wrapper, the empty `<p>` gone), `launch_errors` and `launch_errors_why_open` (U9: "Loading batch…" in the hidden Monitor body, and the new live-region text). 163 progress bars, none without a role, `aria-valuenow` equal to the bar width in all of them. The golden was not edited.

**Browser verification.** `test_sec3_08.js`: same reason codes and HTTP statuses as 0.8a (`retries_exhausted` 503 with 9 POSTs, `no_progress_id`, `unverified_after_error`, `launch_timeout`, `reserve_failed`, `http_rejected` 400, `failRows` `session_expired`, `batch_timeout`), 15 simulated POSTs. `test_fixes_08b.js` (server simulated, 11 simulated POSTs, 0 JS errors): A1, U7, U8, U9, U10, U11, U14, U16, U17 as in the table; screenshot for U18 (clean dialog).

**U15 on a real sync** (`test_sync_u15.js`, Sync with Store on `demobcrmeraptor172149`, approved 2026-12-21, 66 s): `getSyncProgress` answers `running` with `pct` 3 (first poll, ~3 s), 85 (from 14 s to 66 s), then `done` with 100; "Finished · 100%" at 66 s, the box empty at 68 s. 22 answers, never `running` with `pct 0`: no counter-example to "running means `pct>0`", but the scheduler picked the job up before the first poll, so the wait branch has not been seen on a real instance (covered by the sandbox tests only).

**Final checks.** 0 new `/api/sn_cicd` rows in `syslog_transaction` (the only one in 6 h is the 0.4b incident, 11:45:49); no app warn/error in `syslog` after the deploy (the only one in 3 h is the 0.7 duplicate-key probe on `u_plugin_updater_state`, 14:44). Careful with the queries: `messageLIKENPU` matches "inputs" and `urlLIKEsn_cicd` matches our own checks; use `STARTSWITH`.

**Open.**
- The set holds 5 entries: the UI Page, 2 `Task Filter` (cannot be moved; deleting them needs approval) and 2 `MetricBase Dashboard Stats` that the platform **re-captured** after the 8 were moved to Default (approved 2026-12-21); move them again before closing or exporting.
- Sets 0.3 and 0.4 still carry platform noise; clean only with approval.
- Committed as `efcbe82` (2026-12-21), pushed to `origin/release/2.0`.

### 5.16 Step 0.9 — fix scripts F1–F13 ✔ (2026-12-22)
On `release/2.0`, committed as `85e9ba8` (pushed). Only `src/fix_scripts/` and `tools/harness.js` changed. The app code is unchanged: no deploy, no update set, `apiVersion` stays `2.0.0`. The scripts run from Scripts - Background. No instance record was written in this step.

**Decisions (2026-12-21).** (A) Repair `CUTOFF = '2026-08-11 00:00:00'` UTC, documented at the top of the script: the outcome-rule fix shipped with 1.4.0. (B) Reset `verify` checks the 59 `sys_update_name` of `NowPluginUpdater172.xml` plus class checks on the 2.0 tables; the final 2.0 list is added in Phase 7. (C) Reset allowlist: the `ORDER` tables plus `sys_dictionary`, `sys_documentation`, `sys_choice`, `sys_choice_set`, `sys_auto_flush`, `sys_dm_policy`. Anything else captured in an NPU set is listed as "unexpected, not deleted", and its history outside the NPU sets is not touched. Its entries *inside* an NPU set go with the set (approved). (D) Release audit: a row in `u_plugin_updater_audit` when the table exists, plus app and version in the log line. (E) `u_plugin_updater_batch.u_batch_id` uniqueness: closed as **not relevant**. The key is generated by the server and the code does not rely on uniqueness; enforcement cannot be measured (`sys_index` is not readable through the API). No action. (G1, added and approved) Background shows only `gs.info`, so every `gs.warn` / `gs.error` of the scripts is also printed with `gs.info`.

| Id | Script | Decision | What changed |
|---|---|---|---|
| F4, F6 | repair | already in 1.7.2 | regression tests only |
| F5 | repair | fixed | `sys_created_on < CUTOFF`; the cutoff is printed in the header line |
| F7 | repair | fixed | `updated` / `updateFailed` from the result of `gr.update()`; a refused row is marked `UPDATE REFUSED` and the outcome is `APPLICATO CON ERRORI` |
| F13 | release | fixed | `lc2` for the padlock age (`lc` is the lock count); the log says the attachment is the authoritative copy of the backup (the printed JSON can be truncated); app (scope) and version, parsed as in `NPUBase._parseOpDetail`, in the plan and the final line; audit as in `NPUQueueHealth`: an `attempt` row before the backup and any change (if it cannot be saved, nothing changes), closed as `released` / `partial` / `error` / `refused`; without the table the log says so and the release goes on |
| F1 | reset | fixed | job history: `sysauto_script_<id>` of the existing `Plugin Updater - *` jobs, **`sys_metadata_delete` with `sys_db_object=sysauto_script` and the job name in `sys_name`** (one-shot jobs delete themselves, so this is the only trace; verified on `demobcrmeraptor172149`), and `sys_update_xml` with `target_nameSTARTSWITH Plugin Updater - ` and a `sysauto_script_` name |
| F2 | reset | fixed | property names also from `sys_update_xml` (`target_nameIN` RUNTIME_PROPS) and `sys_metadata_delete` (`sys_db_object=sys_properties`, `sys_nameIN`), so a rerun after the properties were deleted still cleans their history |
| F3 | reset | fixed | `verify` adds the 59 names of 1.7.2 in `sys_metadata`, `sys_update_xml`, `sys_update_version` and `sys_metadata_delete`, names with any app table, ACLs and ACL roles of the app tables, `sys_auto_flush` / `sys_dm_policy` (`tablename`), Script Includes `NPU*`, job and property history, backup attachments; final line `RESULT: CLEAN` or `NOT CLEAN (n checks not at zero)` |
| F8 | reset | fixed | without NPU update sets: `NOT RESET`, nothing deleted, if any app table, `Plugin Updater - *` job or trigger, or runtime property remains; "already reset" only when nothing remains |
| F9 | reset | fixed | allowlist (decision C), applied to the inventory and again when resolving each record. Cascade deletions (`ua_table_licensing_config`, `snc_internal` ACL roles) keep their history cleanup: they are recognised by a DELETE entry on an app target, the platform has already deleted the record, and the allowlist applies to records captured in NPU sets |
| F10 | reset | fixed | every delete goes through `purge()`, which refuses: an empty query (except emptying an app table); a field the table does not have (with the default `glide.invalid_query.returns_no_rows`, absent on `empgmarongiu1`, the platform would ignore the condition); an empty or `'null'` value; more than 5000 rows per call (except a whole app table). In `execute` every known delete is checked **before the first one**: one refusal means nothing is deleted. A refusal found later stops the remaining deletes and keeps the NPU sets. Empty and `'null'` names never enter the inventory |
| F11 | reset | fixed | `x_npu.stuck_op_hours` in RUNTIME_PROPS; `npu_release_backup_*` attachments on `sys_execution_tracker` deleted through `GlideSysAttachment.deleteAttachment` |
| F12 | reset | fixed | header rewritten (current runtime state, old properties kept for 1.7.0 upgrades, the scoped-app case, allowlist, delete safety, CLEAN / NOT CLEAN) |
| G1 | all | fixed | repair: `warn()` = `gs.info` + `gs.warn`; reset: the whole output goes through `gs.info`, error outcomes (instance guard, FAILED, STOPPED, NOT RESET) also through `gs.error` |

**Tests.** `tools/harness.js` **200/200** (169 + 31). A dedicated fake DB (`FX`) runs the three scripts from source with their configuration constants replaced. A missing constant fails the test, so a test never runs with the default configuration. It supports `^`, `^OR`, `^NQ`, `=`, `!=`, `IN`, `NOT IN`, `LIKE`, `NOT LIKE`, `STARTSWITH`, `ENDSWITH`, `ISEMPTY`, `ISNOTEMPTY`, comparisons, `ORDERBY`, `deleteMultiple`, `deleteRecord`, `sys_metadata` as the parent of the metadata tables, the table drop on `sys_db_object` delete, and invalid fields ignored as on the platform. On the 0.8b code, 24 of the new tests failed with the expected symptom and the 7 regression tests passed. The regression tests are F4, F6, repair DRY_RUN, release DRY_RUN, "already reset", a whole app table emptied over the cap, and reset dryrun/verify writing nothing. One fixture run end to end: `execute` followed by a separate `verify` gives `RESULT: CLEAN`, with the platform noise kept and listed. `tools/check.js` green.

**On the instances (read only, approved 2026-12-21).**
- `demobcrmeraptor172149`, repair `DRY_RUN=true`: `esaminate=0`. All 166 `complete` rows were created after the cutoff (MCP count): without F5 they would have been judged again.
- `demobcrmeraptor172149`, release `DRY_RUN`: 0 waiting operations, 0 orphan locks, so the script stops before the backup. The new F13 branches are covered by the harness only.
- `empgmarongiu1` (1.7.2 installed), reset `dryrun`: 59 app objects, 12 job history names, 0 unexpected, 0 refused, every delete under the cap: 118 `sys_update_xml`, 59 `sys_update_version`, 12 `sys_metadata_delete`, 36 app records, 59 + 59 entries in the 1 remote + 1 local NPU set.
- `empgmarongiu1`, reset `verify`: `RESULT: NOT CLEAN (23 checks not at zero)`, as expected with the app installed. Among them: `sys_metadata_delete jobs Plugin Updater - *: 12`, which the 0.8b `verify` did not see.
- `execute` was not run (step 0.10).

**Method notes.** On `demobcrmeraptor172149` the scripts ran over HTTP (`sys.scripts.do` with the `sn_login.py` session), because the Playwright profile was held by another session's server. On `empgmarongiu1`, `sn_login.py` reported `session_ok=True` while the platform answered `X-Is-Logged-In: false`. The instance now requires MFA after the password (`validate_multifactor_auth_code.do`). `sn_login.py` was fixed: it resends the hidden fields of the login form, checks `X-Is-Logged-In`, and prints a diagnostic without values. The user logged in with MFA in the Playwright browser and the runners used that session. Each runner refuses any configuration other than `dryrun` / `verify` / `DRY_RUN`. The current-app check through `concoursepicker` returned 401 (no `g_ck` on the Background page); it does not matter for read-only runs and must be redone before 0.10.

**Open.**
- `execute` of the reset on `empgmarongiu1`, then `verify` = CLEAN, belong to step 0.10.
- Unchanged: the two identical `sys_security_acl_role` on admin, the noise in sets 0.3 / 0.4 and in the Phase 0.8 set (2 Task Filter, 2 MetricBase), the failed tracker of 0.4b, the old Table Cleaner trigger.
- Committed as `85e9ba8` (2026-12-22), pushed to `origin/release/2.0`.

### 5.17 Step 0.9b — C2–C5, AR2 ✔ (2026-12-22)
On `release/2.0`, not committed. Same update set as 0.8 (*Now Plugin Updater 2.0.0 - Phase 0.8*, `dacc9a6dc31d9f1043a2bbaf0501313d`). Only Script Includes, the UI Page and `tools/harness.js` changed; no table, field, property or ACL. `apiVersion` stays `2.0.0`.

**Decisions (2026-12-22) for the rest of Phase 0.**
- **Code on `empgmarongiu1` (step 0.10): alternative A.** Reset, import of the published `NowPluginUpdater172.xml` from scratch, then import of a Phase 0 *candidate* update set (the sets 0.3–0.8 merged on `demobcrmeraptor172149`, exported natively) as an upgrade. Rejected: B (deploy from `src/` with GlideRecord: tests the code but no update set, and no schema script exists) and C (the Phase 7 packaging done early). The candidate is a throw-away: Phase 7 builds the release set again on the published lineage.
- **ATF (AR6) moved to Phase 7.** There is no ATF test on either instance (0 NPU tests; `sn_atf.runner.enabled` is `false` on `empgmarongiu1`, `true` on `demobcrmeraptor172149`).
- **Exit criterion of Phase 0 rewritten** (§7): points 1–10 and 12 of v1 §16 on `empgmarongiu1`, offline checks green. Point 11 (from-scratch install of the 2.0 set) and the ATF tests move to Phase 7.
- **Real installs for points 3–5 and 7:** *Appointment calendar component* and *Export entities* (the apps of the 1.7.2 tests, §18.8 of v1). If one has no update, alternatives come from the Wizard on `empgmarongiu1` and the choice is made before each install.
- **AR2 scope:** comments of the six modules, the façade and the UI Page; the `description` fields of the records and the CSS comments are not touched.

| Id | Decision | What changed |
|---|---|---|
| C2 | fixed | The log table name (5 literals) and `'queued,installing,in_progress'` (1) now use `LOG_TABLE` / `ACTIVE_STATUSES` of `NPUBase`; `CICD_WORKER` was already a constant. Files: `NPUCatalog`, `NPUInstallLog`, `NPUReconciler` |
| C3 | fixed / closed | **Fixed:** `NPUReconciler._trackerFailure` removed (unreachable: the only producer of worker objects, `_opState`, always sets `trackerFail`; `failMessage` reads `w.trackerFail`); `verify().exact` removed (never read); three redundant `detail` tests in `NPUQueueHealth._qhMessages` removed (the function returns early when `detail` is false). **Closed:** `_findWorker` (gone in AR7), `var self` (now used), `planned.hasOwnProperty` in the stuck-operation release (always true, kept as a guard in destructive code) |
| C4 | fixed | `NPUInstallLog._dependencyTreeForBatch` maps the tracker states through `_trackerStates()` (sys_choice) instead of the hand-written `{0..4}` table; an unknown state is `queued` as before |
| C5 | closed | Already done: no `pluginCount` in the headers; `updatableApps` calls `setLimit(STORE_CAP)` |
| AR2 | fixed | Version tags (`v1.7.1 (F13)`, `2.0 (S13)`), finding ids and "until 1.7.x it did…" sentences removed from the comments; invariants and reasons kept, in the present tense. Version mentions in the six modules and the façade: 169 → 1 (the example `version=1.2.3` in `NPUBase`); in the UI Page, 111 matching lines → 11 (10 CSS comments, 1 example in a comment). Two obsolete items of the `NPUReconciler.run` invariants list were dropped (ordering by `sys_updated_on`; the age limit of `cancelled` rows) because the code no longer does that |

**Tests.** `tools/harness.js` **208/208** (200 + 8): C2 (source check, two methods), C3 (`_trackerFailure` gone with the same message from `trackerFail`, `verify` answer, `_qhMessages` source and answers with and without detail), C4 (non-default tracker states, default states and an unknown one). On the 0.9 sources 5 of the 8 fail with the expected symptom (`queued` instead of `installing`; `exact` in the answer; the literals) and 3 are regression tests. `tools/check.js` green (11 files).

**Method for AR2.** The comments were rewritten by three sub-agents (core modules; `NPUInstallLog`, `NPUQueueHealth`, `NPUReconciler`; UI Page) and the diffs were read by sampling. The guarantee that no code changed is mechanical: for each of the 8 files the AST without comments (and, for the UI Page, the document outside `<script>` byte for byte) is identical to the file before AR2 — 8/8 "same code". The golden master was not rerun: the AST equality covers the comments, and C2–C4 do not touch the page.

**Deployed** on `demobcrmeraptor172149` (bundle attachment, then `GlideRecord`, verified by length and SHA-256 against `src/`; the script first checked that each record equalled the committed version; the attachment was deleted): `NPUBase` 14,869, `NPUCatalog` 34,433, `NPUInstallLog` 61,298, `NPUQueueHealth` 40,280, `NPUReconciler` 34,022, `NPUStoreSync` 23,573, `PluginUpdaterAjax` 13,303, `pgi_plugin_updater` 168,523 characters (SHA-256 `7b779b6d…a82cdc`). All `scope=global`. The set went from 16 to 23 entries: the 7 Script Includes are new, the UI Page was already there. The Home renders with real data (0.9b code), the only console errors are Polaris 404s (`consumerAccount/unreadConversation`), no warn/error of the app in `syslog` after the deploy, 0 `sn_cicd` transactions.

**Rehearsal of the candidate path (2026-12-22, approved).** Before the irreversible merge of the Phase 0 sets, the set *Phase 0.8* alone (the 7 Script Includes and the UI Page, the newest entry of each) was exported from `demobcrmeraptor172149` (native `UpdateSetExport`, in-page fetch, console chunks; 429,502 bytes, SHA-256 `42d33f1a…491856` after rebuilding) and **previewed without Commit** on `empgmarongiu1`, which has the published 1.7.2 installed. Result: `previewed`, summary 8, **updated 2** (`PluginUpdaterAjax`, the UI Page), **inserted 6**, **collisions 0, 0 preview problems**: the lineage of dev holds (v1 §12.2). The new `tools/lineage_check.js` (entries bound to the remote set, no platform noise, guid or payload hash of the previous release in the history, code equal to `src/`) passed on the file and fails when the two files are swapped. The Retrieved Update Set was deleted afterwards (entries cascaded, 0 left; the live Script Include and the 1.7.2 set untouched). Measured: the platform captured 6 new *MetricBase* entries in the set at 08:00, one hour after the cleanup — the noise returns every hour, so the cleanup is repeated right before any merge or export (the first export of the rehearsal carried them and was redone).

**Open.**
- **Platform noise cleaned (approved 2026-12-22).** In the sets 0.3, 0.4, 0.5, 0.7 and 0.8: 35 *MetricBase Dashboard Stats* entries and the *ECC Queue Authorization Policy* of set 0.3 moved to Default (each move read back: 0 ignored); 8 *Task Filter* entries and the 3 *System Property* entries that could not be moved (`sn_awh_config.mcp_registry_updated_since`, `sn_irm_shared_cmn.license_snapshot_job_status`, `sn_irm_shared_cmn.estimated_scores_last_calculated_on`; the move was silently ignored, probably because they belong to other scopes) deleted from the sets — only the `sys_update_xml` rows, never the platform records. The fourth property (`taxonomy.topic_path_translations_job_last_run`) moved to Default. Result: 0.3 = 40 entries, 0.4 = 6, 0.5 = 7, 0.6 = 12 (untouched, it had none), 0.7 = 66, 0.8 = 8, all app metadata. The platform re-captures this noise (Task Filter hourly), so the check is repeated right before the merge.
- 10 CSS comments of the UI Page and two strings inside the generated one-shot job script of `NPUStoreSync` ("creato da syncStore, v2.0", a `B3` tag) still carry version tags: they are code or CSS, outside the AR2 scope above.
- Comments in `NPUReconciler` still say `_casRow` and `_opState`; the methods are `casRow` and `opState`.
- Not committed.

### 5.18 Step 0.10 — reset of `empgmarongiu1` and the Phase 0 exit criterion ✔ (2026-12-22)
Nothing changed in `src/`. This step produced the candidate update set, rebuilt `empgmarongiu1` from scratch with the published 1.7.2, upgraded it with the candidate and ran the exit criterion of §7 on it. Every instance write was confirmed by the user before it ran.

**Candidate update set.** Right before the merge the noise was cleaned again (the platform re-captures it every hour; 8 *MetricBase* entries had come back) and the sets 0.3–0.8 were completed. The *Merge Completed Sets* page showed exactly the 6 sets (filter on their sys_ids) and merged them into *Now Plugin Updater 2.0.0 - Phase 0 candidate* (`5f4b7539c351935043a2bbaf050131ae`, completed afterwards). Content: **104 entries**, no platform noise (7 Script Include, 1 UI Page, 3 Table, 32 Dictionary, 32 Field Label, 12 Access Control, 12 Access Roles, 2 Auto Flush, 2 Data Management Policy, 1 Choice list). Exported natively (707,609 bytes, SHA-256 `58678e5e…efae0`, equal to the one computed in the browser). The lines `NPUX|i|n|…` of the Playwright console log end with ` @ :11`: it must be removed before the base64 join, otherwise the file is 175 bytes longer and the SHA differs. `tools/lineage_check.js` against `NowPluginUpdater172.xml`: all checks pass (104 entries bound to the remote set, no noise, `PluginUpdaterAjax` and `pgi_plugin_updater` carry the 1.7.2 guid in their history, 2 objects in common, 102 new, 57 only in 1.7.2 and left alone; the code of the 7 Script Includes and the UI Page equals `src/` by length and SHA-256).

**Reset.** Runner `.playwright-mcp/run_fix_09_5.js` (only `execute`, only `empgmarongiu1`). It first checks the session (`g_ck`, `security_admin` elevated, current application Global from `concoursepicker`), repeats the `dryrun` in the same session and stops if the numbers differ from the ones verified on 2026-12-22. They matched: 59 app objects, 12 job/property history names, 0 unexpected, 0 refused, 1 local + 1 remote NPU set. `execute` deleted 1 trigger, 36 app records, 176 `sys_update_xml`, 125 `sys_update_version`, 71 `sys_metadata_delete`, the remote and the local set; no `FAILED` or `STOPPED`. `verify` in a separate run: **`RESULT: CLEAN`**.

**Code on the instance.**
1. Import of `NowPluginUpdater172.xml` (SHA-256 `44bfd5e5…70d5f`): preview 59 inserted, 0 collisions, 0 problems; committed. State: only `PluginUpdaterAjax`, the UI Page and `u_plugin_updater_install_log`.
2. Import of the candidate as an upgrade: preview **104 entries, 2 updated, 102 inserted, 0 deleted, 0 collisions, 0 problems**; committed (the runner commits only when the numbers are exactly these). The 7 Script Includes and the UI Page on the instance equal `src/` by length and SHA-256; the 4 tables exist.
3. **J1 — the Monitor job.** `sysauto_script` has `update_synch=false`, so the candidate does not carry the new script. After the commit it was written by `GlideRecord` (354 characters, equal to the job on the dev instance): `new global.NPUBase()._reconciler().runJob()`. The 1.7.2 script called `PluginUpdaterAjax().monitorBatches()`, which SEC2 removed. The run at 08:36:50 wrote `monitorBatches checked=0 finalized=0` with no error. How the job reaches the release set is still a Phase 7 decision.

**Exit criterion — v1 §16 on `empgmarongiu1`.** Real evidence is marked R, evidence with a simulated server S (browser routes: no row and no install reached the instance).

| # | Result | Evidence |
|---|---|---|
| 1 | ✔ R | Apps 544 = Up to Date 491 + Updates 53, Installing 0, equal to independent `GlideAggregate` counts; release "Brazil · Patch 3", DUB101, MySQL, last upgrade 2026-12-21 (the app reads only `to_version` starting with `glide-`), last sync equal to the property. After the installs: 495 + 49, Apps unchanged |
| 2 | ✔ R | The independent query of the three §8 filters gives 53 apps; `getHomeData` and Step 1 list the same 53 (scope, versions, order by name; compared by eye) |
| 3 | ✔ R + S | 3 real `POST /api/sn_cicd/app_repo/install` with only `cookie` and `x-usertoken`, 3 new `CICDInstallWorker`; 0 `x_npu*`/`plugin_updater`/`npu.*` properties and 0 credential records. S: the 400 "offering required" is retried once with `{"offering":"…"}`, then `attachWorker`, no `failRow` |
| 4 | ✔ R + S | R: 3 apps launched in sequence in 5 s. S: two 409 mutex answers retried after ≈2.0 s and ≈2.8 s ("retry n/8"), the second app starts only after the `attachWorker` of the first, never more than one POST in flight; a `claimRow` that never answers is closed as `reserve_failed` after ≈45 s (the GlideAjax timeout) and the queue goes on |
| 5 | ✔ R + synthetic rows | R: page closed right after the launch, the job finalized all 3 rows, `complete` with installed ≥ target. Synthetic rows (`NPUSYN-*`, created and deleted, 0 batch and 0 audit rows left): no worker + installed ≥ target → `complete`; no worker + installed < target + idle 180 min → `failed` "never launched"; same with 10 min → stays `queued`; worker `complete` but installed 27.2.4 < target → `failed`, never `complete`; unknown worker + idle 180 min → `failed` "did not start"; worker `complete` + installed ≥ target → `complete` |
| 6 | ✔ R + harness | The dialog lists the 3 selected apps and "1 more" (*Content Publishing*, root-excluded union). Cycles: harness test "cycle back to the root" (208/208). Not shown on the instance: hidden-app badge, empty impact |
| 7 | ✔ R | The Monitor shows `DEPENDENCY Content Publishing 37.6.3→37.6.4`, "Showing 1–3 of 3 applications · 1 dependency row" |
| 8 | ✔ R | Step 1 and Step 2: independent page sizes (w1 100 → sel stays 25 → sel 50 → w1 stays 100; the Monitor 50 leaves w1 at 25), Select All = 53 with 25 per page, selection kept across pages and filter, page 3 clamped to "1–10 of 10" by a filter |
| 9 | ✔ partial | The Complete filter keeps the dependency row under its parent and toggles off. Not shown: a filter on Installing, Queued or Failed (all 0); only the harness golden master covers them |
| 10 | ✔ R | Home, Wizard 1, Wizard 2, Monitor, Guide: 0 console errors, 0 `pageerror`; `html` and `body` background equal to `--bg` (245,245,247); `#app` as tall as the viewport on the short views |
| 12 | ✔ R | Offline `lineage_check` + real import of the candidate over the 1.7.2: 0 problems |
| 13 | ✔ | Not claimed: no mention of Zurich in the UI Page or the Script Includes |

**Real installs.** *Appointment calendar component* and *Export entities* were not among the 53 updatable apps. By the rule of §5.17 the choice came from the Wizard and was confirmed first: *WebRTC Voice* 1.0.7→1.1.0, *Special Handling Instruction* 27.0.3→27.2.4 and *Content Experiences* 33.3.3→33.3.4. The confirm dialog announced "1 more application": *Content Publishing* 37.6.3→37.6.4, the dependency already shown as "1 more" in the Wizard list. One batch (`b_mxygplf0_6816f79c`, 08:49:05), 3 rows plus the observed dependency; all `complete` (the last at 08:52:50) and the installed versions equal to the targets; Home afterwards Up to Date 495, Updates 49, Installing 0.

**Not proven, to be said plainly.**
- The 120 s launch watchdog (POST accepted, no answer) was not exercised: the simulated lost callback was closed by the 45 s GlideAjax timeout.
- The comparison of the 53 apps between UI and the independent query is by eye, not an automatic diff.
- Hidden-app badge and empty impact on the instance (point 6), filters on Installing / Queued / Failed (point 9).
- Point 11 (from-scratch install of the 2.0 set) and ATF stay in Phase 7, as decided in §5.17.

**Open.**
- Observation, not investigated: the Monitor shows "Checked 2026-12-22 00:40:11" while the server time is 08:40 (and Home prints the raw sync time); probably the browser time zone, to check in Phase 1.
- The route for the Monitor job script into the release set (J1 was applied by hand) is a Phase 7 decision.
- All the work of 0.9b and 0.10 (`tools/lineage_check.js` included) and this spec are not committed.

---

## 6. Data model changes (summary)

| Object | Change |
|---|---|
| `u_plugin_updater_instance` | New (R1) |
| `u_plugin_updater_fleet_snapshot` | New (H3) |
| `u_plugin_updater_install_log` | + `u_target_instance`, `u_fleet_run`, `u_load_demo_data`, `u_schedule` (native schedule id), `u_relaunch_of`; choices + `scheduled`, `partial` batch state if O1 keeps batches implicit |
| `u_plugin_updater_batch` | ✔ Created in step 0.3 (§5.7). New in Phase 0 (O1, schema confirmed 2026-12-21): `u_batch_id` (String, unique, = log `u_session_id`), `u_owner` (ref `sys_user`), `u_state` (choice `scheduled`/`running`/`complete`/`partial`/`failed`/`cancelled`), `u_started_on`, `u_ended_on`, counters `u_total`/`u_complete`/`u_failed`/`u_cancelled` (updated by every reconciliation), `u_relaunch_of` (ref batch). Phases 2–5 add `u_target_instance`, `u_fleet_run`, `u_schedule`, `u_preflight`. Legacy 1.7.2 batches without a record are read by grouping the log (no back-fill script). |
| `u_plugin_updater_audit` | ✔ New in step 0.7 (SEC1, §5.13): `u_action`, `u_user` (ref `sys_user`), `u_instance`, `u_tracker`, `u_app`, `u_app_version`, `u_locks`, `u_locks_released`, `u_backup_id`, `u_result` (`attempt`/`released`/`partial`/`refused`/`error`), `u_detail`. No Table Cleaner rule (audit trail). |
| `u_plugin_updater_state` | ✔ New in step 0.7 (S13, §5.13): `u_key`, `u_state`, `u_started_at`, `u_finished_at`, `u_message`, `u_by`, `u_cas_token`. One row (fixed sys_id) per state key; today only `store_sync`. |
| Viewer role + ACLs | New (RO1) |
| Table Cleaner | ✔ 2 `sys_auto_flush` rules (+ the 2 `sys_dm_policy` the platform creates with them), step 0.6b (§5.12) |
| Properties | `npu.remote.allowed_hosts`, `npu.fleet.snapshot_minutes`, `npu.fleet.live_refresh_seconds`, `npu.preflight.max_sync_age_hours`, names TBD; no retention property (PN3, decided 2026-12-21) |
| Scheduled Jobs | Fleet snapshot job (new); monitor job extended to remote rows |
| Script Includes | ✔ Split per AR1 (step 0.3, §5.7) |

All new tables/roles/ACLs must be captured with their `sys_security_acl_role` rows and the update set must follow the lineage rules (v1 §12.2, memory "Update set lineage").

---

## 7. Implementation plan

| Phase | Content | Exit criteria |
|---|---|---|
| **0 — Foundations** | §5: hygiene, N01–N09, deferred §19.15, PN1–PN4, SEC1–SEC3, AR1–AR3, AR5, AR7 (ATF of AR6 moved to Phase 7). No new feature. | Points 1–10 and 12 of the v1.7.2 acceptance criteria (v1 §16) pass on empgmarongiu1 on the refactored code (point 12 on the Phase 0 candidate set, as an upgrade of the published 1.7.2); offline checks green. Moved to Phase 7 (decided 2026-12-22, §5.17): point 11 (from-scratch install of the 2.0 set) and the ATF tests. |
| **1 — Platform validation** | Spikes for §9 V1–V8 on empgmarongiu1 and the two targets. Read-only first; writes only with explicit approval. | Each V item marked verified / rejected with evidence; requirements adjusted. |
| **2 — Remote** | R1–R11, adapters behind the AR1 interface, Instances view, context bar, target lock. | Discover, impact, install, monitor, sync, queue health work on both targets from empgmarongiu1; outcome rule holds (§8). |
| **3 — Fleet dashboard + multi-instance** | H1–H7, M1–M5, snapshot job. | Home shows 3 instances with correct data; a fleet run on 2 instances completes and is monitored. |
| **4 — Scheduling, Suite, Demo data, Sync** | SC1–SC5, SU1–SU4, DD1–DD4, SY1–SY3. | As in each section; A/B sync result documented. |
| **5 — Pre-flight, Relaunch, Roles** | PF, RF1–RF2, RO1–RO2. | Each pre-flight check demonstrated failing and passing; viewer cannot call any write method. |
| **6 — UX** | UX-R1–R3. | Layout usable at 768 px and in a Polaris side panel; dark mode on all views. |
| **7 — Packaging & certification** | Update set built on the published 1.7.2 lineage; ATF tests (AR6); spec + README + landing page. | From-scratch install on empgmarongiu1 and 1.7.2 → 2.0 upgrade with 0 preview problems; ATF green; remote targets verified. |

Before each instance-changing step: show the plan (records and files) and wait for explicit approval (CLAUDE.md).

---

## 8. Acceptance criteria (2.0 additions)

- A remote instance can be added only with an allowed `https` host and a valid Credential Alias; no API ever returns a credential to the client.
- On a remote instance, Discover lists exactly the same apps that NPU on that instance would list (same §8 filters of the v1 spec).
- A remote install is launched sequentially, claimed (no double launch with two tabs), and finalized `complete` **only** if the remote installed version ≥ target; the page can be closed after launch.
- A failed row is never turned into `complete` by another batch's install, and its reason is never lost (N01).
- The Home shows one card per instance with data not older than the snapshot interval, and live data for instances with active batches.
- A multi-instance update creates one batch per instance; one unreachable instance does not block the others.
- A native schedule created from NPU appears in Application Manager, runs without a browser, and its rows are finalized by the version rule.
- Pre-flight blocks the launch for each blocking condition in §4.8 with a clear reason.
- "Relaunch failed" preselects exactly the failed apps of the batch on the right instance.
- The viewer role sees the dashboard, Monitor and history, and every write method refuses it server-side.
- The UI is usable at 768 px width and in dark mode.
- Still: no build, no JS errors, no `.modal` class, one update set with 0 preview problems from scratch and as an upgrade of 1.7.2.

---

## 9. Platform facts to verify before building (Phase 1)

| Id | Question | Where it matters |
|---|---|---|
| V1 | How to bind a Connection & Credential Alias to an outbound call from a Global script (e.g. `RESTMessageV2` authentication profile vs the connection-info API), for Basic and OAuth 2.0 client credentials. | R3, R5 |
| V2 | How to create a native schedule from Global: can Global insert into `sys_installation_schedule(_item)`? Does an insert queue `sn_appclient.install.scheduled.plugins`, or only `ScheduledInstallService.createSchedule` (package_private)? Is there a REST endpoint that wraps it (needed for remote)? | SC2, SC4 |
| V3 | Is `AppUpgrader.installBatch` (server-side) reliable for multi-app schedules, given lesson §15.2 on the REST batch endpoint? | SC2 |
| V4 | Contract of `…/appmanager/batch/dependencies` and `…/appmanager/product/install` for suites (undocumented, reconstructed by the fork). | SU2 |
| V5 | Demo data: value of `sys_app_version.demo_data`; signature of `AppUpgrader.installAndUpdateApps`; whether `/api/sn_cicd/app_repo/install` or an App Manager endpoint supports demo data remotely; contract of `POST …/appmanager/apps` used to read remote `sys_store_app`. | DD, R6 |
| V6 | Can a service user update `sys_execution_tracker` and delete `sys_padlock` through the Table API (remote release)? | R9 |
| V7 | Can install notes / requester text be set on a remote install so the remote audit shows the real admin? | R11 |
| V8 | Contract and behaviour of `sync_apps` (`trigger_apps_sync`, `get_apps_sync_status`), including with a scoped app selected in the picker. | SY1 |
| V9 ✔ | Release family of `demobcrmeraptor172149`. **Verified 2026-12-21: Brazil Patch 3w51** (`glide-brazil-08-25-2026__patch3w51-12-11-2026_12-16-2026_1307`), NPU 1.7.2 installed before step 0.3. | Certification |

---

## 10. Open questions for implementation

- **O1** ✔ **Decided 2026-12-21: real batch table `u_plugin_updater_batch`, introduced in Phase 0.** Original question: introduce a real batch table (`u_plugin_updater_batch`: name, owner, instance, fleet run, schedule, pre-flight result, start/end, counts) or keep the batch as a string on the log? The review recommends the table (visibility across admins, reports, retention); fleet runs and schedules make it more attractive.
- **O2** Names: tables, role, properties (Global scope: `u_` tables, no scope prefix).
- **O3** ✔ **Decided 2026-12-21: one release, `2.0.0`; Phase 0 is not shipped alone.** Original question: version number of the client/server and whether Phase 0 is shipped alone as an intermediate release.

---

## 11. Test instances

| Role | Instance | Family |
|---|---|---|
| Console (from-scratch install and 1.7.2 → 2.0 upgrade) | `empgmarongiu1` | Brazil (dedicated to reset tests) |
| Remote target; development instance for Phase 0 (step 0.3 deployed) | `demobcrmeraptor172149` | Brazil Patch 3w51 (✔ V9) |
| Remote target | `democrmfalectriae163723` | Australia (Patch 8w47 at v1.7.2) |

Zurich remains "not tested" unless an instance is added.
