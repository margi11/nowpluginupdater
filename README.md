# Now Plugin Updater

A ServiceNow administration application that lets an administrator discover, select, and batch-install the available updates for Store applications on an instance — replacing the per-app flow in the native Application Manager.

**Version 2.0.0 · by Gianmario Marongiu · Global scope · no build, no external dependencies.**

## What it does

The native Application Manager updates one application at a time, on one instance. Now Plugin Updater groups updates into a single, monitored workflow, and in 2.0 does it for several instances from one console.

- **Batch install** — filter, select multiple applications, and launch the batch in one action, with the dependency impact shown per row and in the confirmation dialog.
- **Fleet dashboard** — one card per instance (family and patch, last Store sync, updates available, installs running, queue health) and a version matrix across instances.
- **Remote instances** — discover, install, monitor, sync and check the queue of other instances through a Connection & Credential Alias.
- **Multi-instance updates** — one run, one batch per instance.
- **Native scheduling** — install now or schedule; schedules are the platform's own and show in Application Manager.
- **AI Suites**, **demo data opt-in**, **pre-flight checks** before every launch, **Relaunch failed** from a batch summary.
- **Read-only role** `npu_viewer` for dashboards, Monitor and history.
- **Server-side monitoring and verified outcomes** — close the page after launch; a run counts as Complete only if the installed version reaches the target.
- **Install queue health** — see a blocked platform install queue; on the local instance an admin can release it.
- **Responsive layout and dark mode.**
- **Built on the platform** — one UI Page in vanilla JavaScript, no React, no bundler, no external libraries.

## What's new in 2.0.0

Everything above marked beyond batch install, monitoring and queue health is new: remote instances, fleet dashboard, multi-instance updates, native scheduling, AI Suites, demo data, pre-flight, relaunch, the viewer role and the new layout. The server logic was split into modules (`NPU*` Script Includes) behind one client-callable `PluginUpdaterAjax`.

**Verified on Brazil Patch 3 Hot Fix 1w53** (console): from-scratch install (275 / inserted 275) and 1.7.2 → 2.0.0 upgrade (275 / inserted 222 / updated 53), both with 0 collisions and 0 preview problems; 6 ATF tests green in both cases. **Verified on Australia Patch 10w53** (console): 1.7.2 → 2.0.0 upgrade with 0 preview problems. Remote targets checked: Brazil Patch 4w53 and Australia Patch 10w53. Real updates run from the Brazil console, from the Australia console (an AI Suite member) and from Australia to Brazil. The blocking pre-flight conditions were checked on a live instance except *Store downloads disabled* (offline tests only); the Polaris dark theme was checked on every tab.

**Not tested:** Zurich; the Polaris side panel (the layout was tested at 480 and 380 px width); the *Installing* status of a suite row during an install (offline tests only).

**Known limits:** an install launched by another Now Plugin Updater console blocks the launch through the queue check, but in *schedule* mode its applications are not left out one by one; the Suites view does not refresh by itself while an install runs.

## What's new in 1.7.2

A bug-fix release from a second full review (1.7.1) plus live tests: no new features.

- **The Store sync works whatever application is selected.** The one-shot sync job and its state property (`x_npu.sync_runtime_state`) are always created in the **Global** scope. Before, with a scoped application selected in the application picker, they were created in that application's scope: the job was left behind and the platform refused the property writes. If the sync state cannot be recorded, the sync is not started.
- **Longer timeout for write calls.** Creating a batch, *Cancel queued*, failing rows and the queue release wait up to 180 s (read calls keep 45 s). If the batch is created after the browser stopped waiting, its rows are marked *Failed* ("Not launched: the server took too long to create the batch") instead of staying *Queued* and blocking a relaunch.
- **Correct batch history.** A row without a progress id becomes *Complete* only if its own install ran: a platform install operation for the app created after the row, and no newer row for the same app. Before, a relaunch in a later batch also completed the earlier, never-launched row. `attachWorker` rejects a missing or different progress id instead of erasing the one already recorded.
- **Dependency snapshot always valid.** The dependency versions stored at launch are cut at a whole entry, so large suites no longer lose all of them in the Monitor.
- **Queue release you can retry.** The release marks the trackers *Failed* from the leaves to the root, so a release interrupted halfway leaves the root *Running* and can be run again; a child that finishes by itself during the release is skipped. The same change is in `release_orphan_install_lock.js`.
- **Workers of a released operation no longer count.** An install worker still *running* under a *Failed* or *Cancelled* root no longer keeps the app "in flight" in the Wizard, the Home *Installing* card at 1, or the Monitor's queue active.
- **Home *Last upgraded*** shows the last platform upgrade (`sys_upgrade_history` `to_version` starting with `glide-`, finished time) instead of the last application install.
- **Smaller fixes:** *Start Wizard* is enabled again after a launch with errors; a failed Home refresh keeps the wizard list, and *Install* uses the applications shown in the dialog; the Monitor filter and page reset when the batch changes; destructive dialogs focus the cancel button; `repair_install_log_140.js` scans the oldest rows first and shows the worker message.

**Certified on Brazil Patch 2:** from-scratch install (59 / inserted 59 / collisions 0) and 1.7.1 → 1.7.2 upgrades on Brazil Patch 2w47 and Australia Patch 8w47 (59 / updated 53 / inserted 6 / collisions 0), all with 0 preview problems, plus functional tests in the browser and simulations of the queue release (see `plugin_updater_spec.md` §18.8). **Zurich is not tested yet.**

## What's new in 1.7.1

A bug-fix release from a full review of 1.7.0 plus live tests: no new features.

- **Select header checkbox** is tri-state (all, none, some) and the confirmation lists page through 25 applications at a time, alphabetically, so no row is capped away.
- **Applications already installing are not selectable again**, in this tab or in a second one, and **a second launch cannot start** while one is running. *Cancel queued* stops the browser and reports how many installs the platform had already queued (they stay *Queued* and will install).
- **An expired session stops the launch** with "Session expired — sign in again and relaunch the remaining apps." The rows not launched are marked in one call; the row already launched is never marked failed by mistake. The install POST is no longer retried blindly.
- **Guarded row updates.** A row that is already *Complete*, *Cancelled* or *Failed* is not overwritten by a late write, and *Failed* rows are re-verified against the installed version.
- **A Monitor and a Store sync that recover.** Every GlideAjax call has a 45 s watchdog: one failed poll no longer stops the Monitor or leaves the sync stuck. The sync ends on the server outcome, follows a sync started from the Application Manager, and no longer reads stale platform values (`sn_appclient.apps_last_sync_time`, `apps_sync_progress`).
- **The sync leaves your update set alone.** Its runtime state (`x_npu.sync_runtime_state`) is written with workflow off, so nothing is captured in your current update set, and the one-shot sync job is inserted active with its own sys_id, so it starts reliably.
- **Fail-closed maintenance.** Release of a stuck install re-checks that the install is still dead right before the first write and refuses if anything changed; the reset script guards empty lists.
- **Correct dependency impact** (the highest required version is kept) and a visible error when the impact lookup fails.
- **Smaller fixes:** numeric version sorting, the launch summary count, the Monitor keeps focus and scroll on refresh, keyboard access for the *Installing* card and the dialog, and the real tracker percentage when the worker has none.

**Certified on Brazil Patch 2** (`glide-brazil-08-25-2026__patch2-10-22-2026`): from-scratch install (59 / inserted 59 / collisions 0) and a 1.7.0 → 1.7.1 upgrade (59 / updated 53 / inserted 6 / collisions 0), both with 0 preview problems, and 12 functional tests driven in the browser (see `plugin_updater_spec.md` §18.7). **Also tested on Australia Patch 8** (upgrade 1.6.6 → 1.7.1, 0 preview problems, non-destructive functional tests and a batch of 5 apps). **Zurich is not tested yet.**

**Known notes:** on instances upgraded from earlier releases the old properties `x_npu.sync_state` and `__npu_sync_job_id` stay; 1.7.1 neither reads nor writes them. Two behaviours were observed but not investigated: the Monitor's *Checked* time is in the instance time zone while *STORE SYNCED* is in UTC, and the Home *Installing* card shows 0 while the batch rows are still queued.

## What's new in 1.7.0

A blocked platform install queue is detected and can be released from the Monitor, safely and only on request.

When an install dies half-way, it can leave its resource locks behind (`sys_padlock` rows owned by its tracker). Every install queued after it — from the Application Manager, CICD or this app — then waits, retried about once a second, for hours or days. Observed on Brazil: installs stuck *Queued* for about three days.

- **Platform install queue card** at the top of the Monitor: *Healthy*, *Busy* (an install is running), *Blocked* or *Unavailable*. When blocked it says since when, by which application and version, on which node, and how many operations are waiting.
- **Warning on Home** when the queue is blocked, with a link to the Monitor.
- **Release blocked operation…** — offered only when the server confirms the operation can be released: its whole tracker tree has made no progress for longer than the threshold (6 hours by default, optional system property `x_npu.stuck_op_hours`) and its locks are as old. The confirmation lists what will change and requires you to confirm that you checked *Active Transactions*.
- **The server decides and repeats every check** at release time. It saves a JSON backup of the records it changes as an attachment on the operation's tracker, marks the stuck operation's Running/Pending trackers as *Failed*, deletes **only** that operation's locks and writes an audit line to the system log. Calling it again is harmless.
- **Never automatic, and nothing else is touched:** no job, no release without a click and a confirmation; queued operations, other locks, other trackers and running transactions are left as they are.
- **Background-script alternative:** `src/fix_scripts/release_orphan_install_lock.js` does the same from *Scripts - Background* (dry run by default), even if the app is not installed or the page does not open.

**Known limits:** the page cannot tell whether the install's thread is still alive (the platform does not expose it to server scripts), so checking *Active Transactions* stays with the admin. A lock whose operation is no longer *Running* (for example already *Failed*), or whose tracker no longer exists, is shown but not released from the page. The backup attachment lives on the tracker, so it is removed when the platform cleans up old trackers (30 days on the Brazil instance tested); download it if you need to keep it. On a release that does not expose the expected tables or fields, the card shows *Unavailable* and nothing can be released.

## What's new in 1.6.6

A Monitor you can trust while a batch is still running: failures surface right away, cancelling no longer contradicts the platform, and one click brings the view up to date.

- **Early failures show up as failures.** When an install fails before a worker exists, the Monitor reads the platform's installation tracker (`sys_execution_tracker`) and marks the row Failed with the platform's own reason (e.g. "application depends on other applications which are not accessible at app store"), instead of leaving it Queued for an hour.
- **The installed version has the last word.** Failed and cancelled rows are re-checked against the version actually installed, just like successful ones. If an application you cancelled was already accepted by the platform and installs anyway, its row turns Complete.
- **Cancel queued checks first.** Before cancelling a row, the app checks whether that application is already installing or already installed. Those rows are kept, and the confirmation tells you how many had already started and will finish.
- **Refresh now means now.** It asks the server to reconcile the batch against the platform before answering, without waiting for the next background cycle.
- **Newest batch first.** The Monitor's batch selector always lists the most recent batches first.
- **A quieter wizard.** The suite banner above the Discover and Select lists is gone; the per-row *N more* links and the confirmation dialog still show exactly which other applications each choice brings with it. The in-app Guide copy was corrected.
- **Certified on the Brazil release** (alongside Australia), including a from-scratch install and a clean 1.6.5 → 1.6.6 upgrade with 0 preview problems.

**Known limit:** *Cancel queued* updates the install log only; it does not remove an operation from the platform's own install queue.

## Previous releases (1.5 → 1.6.5)

**1.6.5 — Pagination and Monitor filters**
- **Pagination** in Step 1, Step 2 and the Monitor (25/50/100/150/200 rows, default 25), replacing the old 150-row cap. Selection persists across pages, and *Select All* still applies to everything matching the filter.
- **Monitor KPI cards are a status filter** — click Failed, Complete, etc. to filter, click again (or Total) to reset.
- The pager label names its unit ("Showing 1-2 of 2 applications · 6 dependency rows").
- Uniform page background.

**1.6.2 → 1.6.4 — Packaging and install reliability**
- The update set is a **complete from-scratch install**: menu, module, table, fields, labels, choice list, ACLs and **ACL-role bindings** are all tracked, so the effective role no longer depends on the target instance's defaults.
- Batch and launch fixes, faster dependency/impact queries, and an explicit Store-sync state.

**1.6 – 1.6.1 — Observed dependencies**
- The Monitor shows the dependency applications **actually installed** per row, with `current → target` versions.
- The confirmation dialog lists the selected applications separately from the dependency impact.

**1.5 – 1.5.4 — Dependency impact**
- Per-row *N more* expansion showing which applications an update pulls in, including suite members, following the native Application Manager's behaviour.

**1.4.3 — Store sync**
- Sync runs through a one-shot scheduled job (the platform event queue can take 9–13 hours) and shows elapsed wait time.

**1.4.0 – 1.4.2**
- **Installed version is the sole arbiter** of success (failed installs are no longer reported as Complete), launch watchdog, real Store-sync progress, confirmation dialog, scope filter, *Cancel queued*, end-of-batch summary, accessibility improvements.
- Fixed an invisible confirmation dialog (`.modal` collided with Next Experience) and a stale selection when re-entering the wizard.

The full history is in [`plugin_updater_spec.md`](plugin_updater_spec.md) §20.

## Get started

### 1. Download
Download `NowPluginUpdater200.xml`, one update set with the full app (UI Page, Script Includes, Business Rules, 6 tables, ACLs, the `npu_viewer` role, menu and 2 scheduled jobs; 275 objects).

[`index.html`](index.html) is the landing page: it embeds the same XML and shows the screens in `assets/screens/`. The user guide is [`guide.html`](guide.html).

### 2. Install
1. Open **All → System Update Sets → Retrieved Update Sets**.
2. Click **Import Update Set from XML**, choose `NowPluginUpdater200.xml`, and upload.
3. Open the retrieved record and click **Preview Update Set**; resolve any preview problems.
4. Click **Commit Update Set**.

Optional: `NowPluginUpdater200_ATF.xml` adds the ATF suite *NPU 2.0 smoke* (6 server-side tests, no remote calls, no installs). ATF must be enabled to run it.

### 3. Use
1. Open **All → Now Plugin Updater → Plugin Updater** (or `/now/nav/ui/classic/params/target/pgi_plugin_updater.do`).
2. On **Home**, click **Start Wizard**, select the applications, review the confirmation dialog and its pre-flight result, then install now or schedule.
3. Follow progress in **Monitor**. The page can be closed.

### 4. Add a remote instance (optional)
1. On the target, create a service user with `admin`, `sn_cicd.sys_ci_automation` and, for Basic authentication, `snc_basic_auth_api_access`.
2. On the console, create a **Connection & Credential Alias** (HTTP connection to the target URL) with that user's credential.
3. In **Instances**, click **Add instance**, pick the alias and run the connection test.

The app stores no password: the credential stays in the platform record, is read server-side at call time and never reaches the browser. The target's audit shows the service user; the administrator who launched is kept in the console log and in the install notes.

## Requirements

- The **admin** role (`npu_viewer` for read-only access).
- **Global** scope.

## Optional system properties

None is shipped: create one only to change its default, and an upgrade never overwrites it.

| Property | Default | Meaning |
|---|---|---|
| `npu.remote.allowed_hosts` | `*.service-now.com` | Comma-separated hosts a remote instance may use. Absent = default; **empty = no host allowed** |
| `npu.fleet.snapshot_minutes` | 15 | Fleet snapshot interval |
| `npu.fleet.live_refresh_seconds` | 20 | Refresh of instances with active batches while the page is open |
| `npu.preflight.max_sync_age_hours` | 24 | Older Store sync = pre-flight warning |
| `x_npu.stuck_op_hours` | 6 | Inactivity after which a blocked install can be released |

## Compatibility

| Family | Status |
|--------|--------|
| Brazil (Patch 3 HF 1w53) | **v2.0.0 verified** as console (from scratch and upgrade from 1.7.2); remote target on Patch 4w53 |
| Australia (Patch 10w53) | **v2.0.0 verified** as console (upgrade from 1.7.2, one real update, one remote update) and as remote target |
| Australia (Patch 6, Patch 7) | Verified up to 1.6.6 — dependency impact, tracker, batches, upgrade path |
| Brazil (Patch 1) | **v1.6.6 certified** — real batches, Monitor, Polaris rendering, from-scratch install |
| Brazil (Patch 2) | **v1.7.2 certified** (from scratch on Patch 2, 1.7.1 → 1.7.2 upgrade on Patch 2w47, browser tests and queue-release simulations); **v1.7.1 certified** (from scratch, 1.7.0 → 1.7.1 upgrade on two instances, 12 browser tests); **v1.7.0 certified** — from-scratch install and a clean 1.6.6 → 1.7.0 upgrade on two instances, with 0 preview problems; install queue health tested on a development instance: detection, simulated blocked queue with a real install waiting, release from the Monitor and from the background script |
| Australia (Patch 8) | **v1.7.2 verified** — upgrade 1.7.1 → 1.7.2 on Patch 8w47 with 0 preview problems and a smoke test of every page; **v1.7.1 verified** — upgrade 1.6.6 → 1.7.1 with 0 preview problems, select/dialog/Monitor/sync tests and a batch of 5 apps (all *Complete*); install/release simulation tests not repeated |
| Zurich | Not verified |

The app reads internal platform tables (`sys_app_version`, `sys_suite_config*`, `sys_execution_tracker`; since 1.7.0 also `sys_padlock` and `sys_nowmq_message`), so each new release family should be re-checked.

## Repository layout

| Path | Description |
|------|-------------|
| `src/ui_page/pgi_plugin_updater.xhtml` | UI Page: Jelly body fragment, CSS scoped under `#app`, vanilla JS |
| `src/script_include/` | `PluginUpdaterAjax` (GlideAjax, role-guarded) and the `NPU*` modules |
| `src/business_rule/`, `src/scheduled_job/` | Instance validation and protection rules; monitor and fleet snapshot jobs |
| `src/fix_scripts/` | Log repair, test-instance reset, queue release |
| `tools/` | Offline tests (`harness.js`, `check.js`), update set lineage check, ATF sources, deploy kit |
| `NowPluginUpdater200.xml`, `NowPluginUpdater200_ATF.xml` | Release update set and optional ATF suite |
| `Old Releases/` | Earlier releases, kept for lineage checks |
| `index.html`, `guide.html`, `assets/screens/` | Landing page, user guide and screenshots (sample data), published to Netlify |
| `v200_spec.md`, `plugin_updater_spec.md` | Specifications (2.0 and 1.x) |

## Upgrading

**From 1.7.2:** import, preview and commit `NowPluginUpdater200.xml` as for a new install (tested: 0 preview problems). The install history is kept. **Older releases** were checked offline only (update history comparison, no live import): 1.3.7, 1.6.0 and 1.6.5–1.7.1 are fully covered; 1.4.0–1.4.3 have one entry outside the history (the install log status choice list) and 1.6.2–1.6.4 have 21–26, so expect preview problems to resolve there.

**From 1.3.x:** after committing the update set, run `src/fix_scripts/repair_install_log_140.js` once in **Scripts - Background**. Because of a bug fixed in 1.4.0, existing rows may claim *Complete* for installs that never applied; the script reclassifies them against the version actually installed.

It runs as a **dry run by default** — it prints what it would change without writing. Review the output, then set `DRY_RUN = false` and run it again to apply. Rows whose application is no longer present are left untouched.

## Troubleshooting

**"Empty response from server" on Home (empty header, all counters 0):** the instance has a *duplicate* `PluginUpdaterAjax` Script Include shadowing the app's one — this happens when a `PluginUpdaterAjax` already existed before importing the update set. Delete the copy that does **not** contain the app's methods (`getHomeData`, `createBatch`, `syncStore`); keep the one from this update set, then reload the page.

**Every install fails with "Unable to download app package":** a platform issue, not an app error — the Application Manager fails the same way. Check that the system properties `sn_appclient.upload_base_url` and `sn_appauthor.upload_base_url` are not set to `https://disabled.service-now.com`; clearing them fixes it. Since 1.6.6 the Monitor shows this as Failed with the reason instead of leaving the rows Queued.

**The first install starts a few minutes after launch:** installs go through the platform's `AppOperationQueue` one operation at a time, so about 3 minutes can pass before the first worker appears. This is normal.

**Installs stay Queued for hours** (in this app, the Application Manager and CICD alike): an earlier install may have died and left its resource locks behind. Since 1.7.0 the Monitor's *Platform install queue* card shows *Blocked* and Home shows a warning.
1. Open *System Diagnostics → Active Transactions* (`v_cluster_transaction_list.do`) and check that no transaction of the blocked install is still running on the node the card names.
2. In the Monitor, click **Release blocked operation…**, confirm the Active Transactions check, and click **Release**. Queued installs should start within a minute or two; the blocked install itself did not complete and must be run again.
3. If the page cannot be opened, use `src/fix_scripts/release_orphan_install_lock.js` in *Scripts - Background* instead: run it as a dry run first, read its output, then apply it.
4. If the card shows the lock with a reason instead of a release button — the operation that holds it is no longer *Running* (for example *Failed*) or its tracker no longer exists — neither the page nor the script releases it, because the checks that make the release safe do not apply. The script's dry run prints the operation's tracker sys_id and its `lock_key` (`r*<sys_id>`); after the same *Active Transactions* check, delete only the `sys_padlock` rows with that exact `lock_key`.

The backup of the changed records is a `npu_release_backup_<timestamp>.json` attachment on the operation's tracker (*Install from the App Repository* in `sys_execution_tracker`).

## Notes

- The UI Page is a classic UI Page rendered as a Jelly body fragment (no full HTML document), with all CSS scoped under `#app` to stay isolated from the Next Experience shell.
- Installs use the platform CICD App Repo install API, which is single-flight, so a batch is enqueued one application at a time with automatic retry on a busy queue.
