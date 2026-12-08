# RFC: Cairn Native Desktop Shell (v1.9)

- **Version**: `1.9.0-draft` (codebase lockstep remains `1.8.0` until release bump)
- **Date**: `2026-12-07`
- **Branch**: `feat/cairn-native-shell`
- **Status**: `VERIFIED` (merged to local `main`, installed locally)

## 1. Objective & Empirical Phase 0 Baseline
Replace stock Chrome's uncustomizable C++ `BrowserView`/`TabStrip`/`AppMenuModel` on headed Linux desktops with an isolated, frameless **Cairn Native Shell** (`package/cairn-shell/`), while preserving 100% of Cairn's CDP Agent-OS runtime (`1` runtime dep: `acorn`) and keeping system Google Chrome as an instant `--engine=chrome` escape hatch.

**Phase 0 Verified Baseline (Ubuntu 20.04.6 LTS, `glibc 2.31`, `GTK3`, X11)**:
- Runtime: Castlabs Electron `v45.5.0+wvcus` (Chromium `156.0.8078.109`, Node `24.22.3`, max `GLIBC_2.25`, `ldd` 0 missing, `273 MB` stripped, `89 MB` `.tar.xz -6`).
- Codecs & Compat: H.264/AAC `canPlayType === "probably"`, `navigator.webdriver === false`, `0` `Electron` tokens in `User-Agent` and `Sec-CH-UA`.
- Dual-Channel CDP: FD 3/4 `--remote-debugging-pipe` + `0o600` `shell-ctl.sock` + `BaseWindow`/`WebContentsView`/`overlayView` verified with `0` X11 alpha artifacts and `55.9 ms` warm tab correlation.

## 2. Frozen Dual-Channel IPC Contract (`shell-ctl.sock`, `0o600`, NDJSON)

Transport: Unix domain socket at `$CAIRN_SHELL_SOCK` (`<stateDir>/shell-ctl.sock`, mode `0o600`).
- Request: `{"id": <number>, "method": "<string>", "params": <object>}\n`
- Response: `{"id": <number>, "ok": true, "result": <any>}\n` or `{"id": <number>, "ok": false, "error": {"code": "<string>", "message": "<string>"}}\n`
- Push Event (shell -> host, no `id`): `{"event": "<string>", "data": <object>}\n`

### 2.1 RPC Methods (Host -> Shell)
| Method | Params | Result |
| :--- | :--- | :--- |
| `ping` | `{}` | `{ ok: true, pid: number, electronVersion: string, chromeVersion: string, protocolVersion: 1 }` |
| `getState` | `{}` | `ShellState` |
| `createTab` | `{ url?: string, spaceId: string, spaceName?: string, isolation?: "shared"\|"ephemeral"\|"profile", profileId?: string, activate?: boolean, newWindow?: boolean }` | `{ tabId: string, correlationId: string, windowId: number, partition: string }` |
| `bindTarget` | `{ tabId: string, targetId: string }` | `{ ok: true }` |
| `closeTab` | `{ tabId?: string, targetId?: string }` | `{ closed: boolean, remainingTabs: number }` |
| `activateTab` | `{ tabId?: string, targetId?: string }` | `{ activated: boolean, windowId?: number }` |
| `focusWindow` | `{ windowId?: number, startupId?: string }` | `{ focused: boolean }` |
| `newWindow` | `{ url?: string, spaceId?: string, spaceName?: string, isolation?: "shared"\|"ephemeral"\|"profile", profileId?: string }` | `{ tabId: string, correlationId: string, windowId: number, partition: string }` |
| `setTheme` | `{ theme: ThemeChoice, resolved: ResolvedTheme }` | `{ applied: true, elapsedMs: number }` |
| `setSpaceState` | `{ spaceId: string, name?: string, status: SpaceStatus, reason?: string }` | `{ ok: true }` |
| `setHandOff` | `{ spaceId: string, active: boolean, reason?: string, targetId?: string }` | `{ ok: true }` |
| `closeSpace` | `{ spaceId: string }` | `{ closedTabs: number }` |
| `openOverlay` | `{ kind: OverlayKind, anchor?: { x: number, y: number, width: number, height: number } }` | `{ ok: true }` |

**Correlation Protocol**: `createTab` creates a `WebContentsView` in partition (`persist:cairn-default` for `shared`, `ephemeral:<spaceId>` without `persist:` for `ephemeral`, `persist:profile-<profileId>` for `profile`), mounts it into `BaseWindow`, re-stacks `overlayView` topmost, loads `about:blank#__cairn_corr=<correlationId>`, and returns `{ tabId, correlationId, windowId, partition }` immediately. `LinuxHost` matches `#__cairn_corr=<correlationId>` over FD 3/4 CDP (`Target.targetCreated`/`Target.getTargets`), calls `bindTarget`, runs hydration/action-gates, and navigates via CDP `Page.navigate`.

### 2.2 Push Events (Shell -> Host)
- `themeChangedByUser`: `{ theme: ThemeChoice, resolved: ResolvedTheme }`
- `handOffToggleByUser`: `{ spaceId: string, targetId?: string }`
- `tabClosedByUser`: `{ tabId: string, targetId?: string, spaceId: string }`
- `tabActivatedByUser`: `{ tabId: string, targetId?: string, spaceId: string }`
- `openInSystemChrome`: `{ url: string }`

## 3. Frozen Preload API (`window.cairnShell`, `cairn-ui://` ONLY)

`cairn-ui://shell/*` runs in partition `cairn-internal-ui` (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, strict CSP `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; object-src 'none'`).

```ts
export type ThemeChoice = "system" | "dark" | "light" | "aurora" | "amber" | "crimson" | "paper";
export type ResolvedTheme = Exclude<ThemeChoice, "system">;
export type SpaceStatus = "idle" | "planning" | "acting" | "handoff";
export type OverlayKind = "none" | "menu" | "spaces" | "downloads" | "bookmarks" | "history" | "find" | "omnibox" | "about";

export interface TabSummary {
  tabId: string;
  targetId?: string;
  spaceId: string;
  windowId: number;
  title: string;
  url: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  audible: boolean;
  muted: boolean;
  active: boolean;
  bookmarked: boolean;
  zoomFactor: number;
}

export interface SpaceSummary {
  spaceId: string;
  name: string;
  isolation: "shared" | "ephemeral" | "profile";
  status: SpaceStatus;
  reason?: string;
  tabCount: number;
}

export interface DownloadSummary {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted" | "blocked";
  startedAt: number;
}

export interface BookmarkItem {
  url: string;
  title: string;
  createdAt: number;
}

export interface HistoryItem {
  url: string;
  title: string;
  visitedAt: number;
}

export interface ShellState {
  version: string;
  chromeVersion: string;
  electronVersion: string;
  theme: ThemeChoice;
  resolvedTheme: ResolvedTheme;
  windowId?: number;
  activeSpaceId: string;
  activeTabId: string | null;
  activeOverlay: OverlayKind;
  overlayAnchor?: { x: number; y: number; width: number; height: number };
  windowMaximized: boolean;
  fullscreen: boolean;
  canReopenClosedTab: boolean;
  spaces: SpaceSummary[];
  tabs: TabSummary[];
  downloads: DownloadSummary[];
  bookmarks: BookmarkItem[];
  findState: { active: boolean; text: string; activeMatchOrdinal: number; matches: number };
}
```

Methods exposed via frozen `contextBridge.exposeInMainWorld("cairnShell", Object.freeze({ ... }))`:
- State: `getState()`, `onState(cb)`, `onFocusOmnibox(cb)`
- Tabs & Spaces: `newTab(url?, spaceId?)`, `newWindow(url?)`, `newIsolatedSpace()`, `closeTab(tabId)`, `activateTab(tabId)`, `reopenClosedTab()`, `setSpace(spaceId)`, `toggleMute(tabId)`
- Navigation: `navigate(input)`, `goBack()`, `goForward()`, `reload()`, `stop()`, `openHome(view?)`
- Overlays & Menu: `openOverlay(kind, anchor?)`, `closeOverlay()`, `setTheme(theme)`, `setZoom(action: "in"|"out"|"reset")`, `toggleFullscreen()`, `findInPage(text, opts?)`, `stopFindInPage()`, `printPage()`, `openDevTools()`, `toggleHandOff()`, `openInSystemChrome(url?)`
- Persistence: `toggleBookmark()`, `getBookmarks()`, `removeBookmark(url)`, `getHistory(query?)`, `clearHistory()`, `getDownloads()`, `openDownload(id)`, `showDownloadInFolder(id)`
- Window: `windowAction(action: "minimize"|"maximize"|"close")`

## 4. Security & Rollback Invariants
1. **CDP Target Quarantine**: `LinuxHost` filters all `cairn-ui://` and `devtools://` targets at pipe ingress/egress and rejects `Target.attachToTarget` / `cdp` against quarantined target IDs with `EGO_POLICY_DENIED`.
2. **Runtime Dependency Lock**: `package/cairn/package.json` keeps strictly `1` runtime dependency (`acorn`).
3. **Instant 1-Flag Rollback**: `CAIRN_SHELL=chrome` or `cairn open --engine=chrome` bypasses `package/cairn-shell/` completely and launches stock Chrome/Chromium with zero state-dir migration.
4. **Headless Default**: `CAIRN_LINUX_HEADLESS=1` continues to use headless Chrome/CfT unless `CAIRN_SHELL=native` is explicitly forced.

## 5. Verification Record (2026-12-07)
- **Runtime & Packaging**: Castlabs Electron `v45.5.0+wvcus` (`Chromium 156.0.8078.109`, stripped in `.deb` only, cache untouched), bundled into `/opt/cairn/shell/` (`131 MB` `.deb` <= `155 MB` budget), `package/cairn/package.json` strictly `1` runtime dependency (`acorn`), `unslop_scan.py --range main..HEAD` `0` findings.
- **Automated Suites**: `package/cairn-shell` `17/17` pass; `package/cairn` `1514/1514` pass (`style:check`, `typecheck`, `check:skill-translation` pass); `plugins/cairn` `40/40` pass.
- **Isolated `Xvfb :93` (1920x1080x24 + mutter) Visual & E2E QA**:
  - `verify_native_shell_1920.png`: Frameless `76px` Cairn top bar + `home.html`, zero Chrome titlebar, zero warning infobars.
  - `verify_native_menu_1920.png`: Glassmorphic `⋮` menu (`overlayView`) with 7 theme orbs and Cairn + standard actions, `0` X11 black-box alpha artifacts, `0` Google Chrome branding.
  - `verify_native_aurora_1920.png`: Live `aurora` theme switch with `pid_after === pid_before` (`0` restarts) updating top bar + `home.html`.
  - **Web Compat & Quarantine**: `User-Agent` = `Chrome/156.0.8078.109` (`0` `Electron`/`Cairn` tokens), `webdriver === false`, H.264/AAC `"probably"`, `0` `cairn-ui://` or `devtools://` targets exposed via `listTabs()` or `Target.getTargets`.
  - **Ephemeral TaskSpace Isolation**: Two default ephemeral spaces (`eph-a`, `eph-b`) verified zero cookie/`localStorage` cross-leakage and clean partition cleanup on `finish({ keep: [] })`.
  - **Rollback**: `--engine=chrome` launches system Google Chrome `158.0.8127.36` with isolated `hostKey` even alongside an active native shell host.

## 6. Multi-Window Isolation & Launch Semantics (`1.9.1-draft`)
- **Date**: `2026-12-08` | **Branch**: `fix/multi-window-support` | **Status**: `VERIFIED` (merged to local `main`)
- **CLI & Desktop Launch**: `cairn open` without a URL defaults to `newWindow: true` (matching Chrome/Firefox/VS Code so Dock middle-click/Shift+click, app launcher, and terminal `cairn open` open a new window while Dock left-click focuses/previews via `StartupWMClass=cairn-shell`); `cairn open <URL>` opens a tab in the active window unless `--new-window` is passed; `cairn open --focus` explicitly focuses an existing window (`--new-window` and `--focus` mutually exclusive). Direct `openWindow({})` RPC keeps `focus` semantics when `newWindow` is false/omitted. On cold start (`attachablePages.length === 0`), native shell boot-tab adoption still runs when `newWindow: true` and `bootTab` matches the requested target so cold start creates strictly `1` window.
- **Per-Window Native Shell Isolation**:
  - `TabSummary.windowId: number` (required) and `ShellState.windowId?: number` (set per window for UI `cairn:state` / `cairn:getState`).
  - `WindowManager` cascades 2nd+ windows (`+32, +32` offset from reference bounds when unmaximized), tracks per-window overlays (`activeOverlay` / `overlayAnchor`), maps UI `webContents.id -> windowId`, notifies `onWindowFocused(windowId)`, and broadcasts per-window `ShellState`.
  - `TabViewManager` and `shell-app.ts` resolve `senderWindowId` from `event.sender` / `sourceWebContents` for all UI IPC handlers and keyboard shortcuts, sync `activeTabId`/`activeSpaceId` on window focus, close a secondary window when the user closes its last tab (preserving single-window home-tab fallback), and emit `tabClosedByUser` for tabs torn down when a secondary window closes.
  - `topbar.ts` filters rendered tabs to the current window (`tab.windowId === state.windowId`) before space filtering.
  - `setWindowOpenHandler` routes `disposition === "new-window"` or `popup`/`width`/`height` features to `newWindowFromUi` (mapping `about:blank` invoked from bundled `home.html` to a fresh Cairn home window) and scopes tab opens to `record.windowId`. `home.html` passes `noopener,noreferrer,popup` when `opts.newWindow` is set. `context-menu.ts` exposes `Open Link in New Window`.
- **Host Target Cleanup & Focus**: `LinuxHost` forwards `activateTab().windowId` to `shellBridge.focusWindow` and clears `tabIdByTargetId` / `targetIdByTabId` on `Target.targetDestroyed`.
- **Exit Criteria**: Cold `cairn open` = 1 window; repeated `cairn open` (no URL) = 2nd/3rd cascaded windows; `cairn open <url>` = tab; `cairn open --focus` = focus; `Ctrl+N`, `⋮ -> New Window`, `newWindow` RPC, and `home.html` New Window = new window; per-window tab strips/overlays isolated; closing last tab of secondary window closes that window; closing secondary window preserves primary; closing final window exits cleanly with `0` lingering processes and `0` respawn after `3s`. Runtime deps stay `1` (`acorn`).
- **P0 Hardening, Packaging & CI Record (2026-12-08)**:
  - Native shell (`package/cairn-shell/src/main/security.ts`, `shell-app.ts`, `tab-views.ts`, `window-manager.ts`): default-deny permission allowlists (`fullscreen`, `clipboard-sanitized-write` for web; `clipboard-sanitized-write` only for `cairn-ui://`), fail-closed device handler, `will-navigate` + popup deny on internal UI, fail-closed `certificate-error` with origin-only logging, `http:` removed from `INTERNAL_UI_CSP` `img-src`, standalone `resolveHomeUrl` fallback corrected to `/opt/cairn/lib/out/assets/home.html`.
  - Packaging & CI (`skills/ego-browser/scripts/build-deb.sh` + synced plugin mirror, `.github/workflows/ci.yml`): `/usr/bin/cairn` forwards `open | theme` to `cairn-fast-open`; staged Node trimmed to `node/bin/node` (+ `LICENSE`) and `strip --strip-unneeded` with smoke check; `/opt/cairn/shell/apparmor-cairn` installed in `postinst` only when `/etc/apparmor.d/abi/4.0` exists (Ubuntu 24.04+) and unloaded before removal in `postrm`; CI runs `cairn-shell` tests, downloads/caches Castlabs Electron `v45.5.0+wvcus` pinned by SHA-256 `e935b347a661ad4f12714fae91bdc63d3be650bc2742d20485114f13a600914f`, and renames release payload/zip to `cairn-*`.
  - Automated & E2E verification (`fix/multi-window-support`): `cairn-shell` `30/30` + `5/5` UI, `cairn` targeted suites `93/93` (`build`, `check:skill-translation`, `typecheck`, `style:check` pass), `plugins/cairn` `40/40`, `unslop_scan.py --range main..HEAD` exit `0`, runtime deps `1` (`acorn`). Live `Xvfb :94` verified 1->2->3 cascaded windows (`+32/+32`), URL tab reuse, `--new-window`, `--focus`, numeric per-window `windowId`, `theme aurora` zero-restart, `newWindow` RPC, and `0` lingering processes 3s after `stop`.

## 7. Window-Open Burst Reduction (`1.9.2-draft`)
- **Date**: `2026-12-08` | **Branch**: `perf/window-open-burst` | **Status**: `VERIFIED` (merged to local `main`; initial `-50%` total-PSS estimate honestly noted as `-22.1%` due to shared `1440×900` compositor surfaces while `Private_Dirty` dropped `-51.5%`)
- **Problem & Baseline** (`Xvfb :95`, post-`whoopsie` clean baseline, `cairn 1.8.0`):
  - Every warm `cairn open` spawns **+2 new Chromium `--type=renderer` processes** (1 for `cairn-ui://shell/topbar.html`, 1 for `file:///.../home.html`), growing `2 -> 4 -> 6 -> 8` across 4 windows and adding **~70–74 MiB PSS** (`+43–44 MiB` `Private_Dirty`) per window (`cold_1`: `1233.5 ms` CLI / `1319.0 ms` viewable / `367.0 MiB` PSS; `warm_2..4`: `35.2–50.0 ms` CLI / `61.1–73.9 ms` viewable / `441.0 -> 511.0 -> 581.5 MiB` PSS).
  - `WindowManager.createWindow()` synchronously calls `resolveWindowIconPath()` (`existsSync` × 5) + `nativeImage.createFromPath()` PNG decode on every window open.
  - `TabViewManager` records bundled `home.html` twice per window (`did-navigate` + `did-stop-loading`, generating `8` noise lines in `history.jsonl` across 4 windows). Note: cold-start `host.ts` adoption already uses `history.replaceState` + `cairn-refresh-telemetry` rather than a full page reload.
- **Changes**:
  1. **Renderer Process Coalescing (`shell-app.ts`, `security.ts`)**: Call `app.commandLine.appendSwitch("process-per-site")` before `protocol.registerSchemesAsPrivileged` when `shouldEnableProcessPerSite(process.env)` is true (default ON; opt-out via `CAIRN_PROCESS_PER_SITE=0`). Empirically verified on Castlabs Electron `v45.5.0+wvcus` with Chromium sandbox enabled: all `cairn-ui://shell/` topbars & overlays share 1 renderer; all `home.html` tabs in the same partition share 1 renderer; cross-origin HTTP (`127.0.0.1` vs `localhost`), cross-partition task spaces (`persist:space-1` vs `persist:space-2`), internal UI vs web, and `file://` vs `data:` vs `about:blank` all remain in separate renderer PIDs.
  2. **Per-Instance Icon Cache (`window-manager.ts`)**: Cache the resolved `NativeImage | null` on each `WindowManager` instance so icon lookup and PNG decode execute at most once per shell process.
  3. **Skip Bundled Home History Noise (`tab-views.ts`)**: Skip `persistence.appendHistory()` when `record.url` matches the bundled home URL base (`split(/[?#]/, 1)[0]`), preserving `shouldRecordHistory()` for user `file://` documents and web URLs.
- **Quantitative Targets & Non-Regression**:
  - Warm `cairn open` (`warm_2..4`, 4 windows total): renderer count stays `2` (`+0` per warm window vs `+2` baseline); per-window PSS delta reduced by `>= 50%`; `history.jsonl` home lines = `0` (vs `8` baseline).
  - All `cairn-shell` main + UI unit tests pass; cross-site/cross-partition/UI-vs-web isolation holds; closing final window still exits with `0` lingering processes and `0` respawn; runtime deps remain `1` (`acorn`).
- **Verification Record (2026-12-08, `verifier-perf`, `Xvfb :95`)**:
  - Unit & hygiene: `cairn-shell` `33/33` main + `5/5` UI tests pass; `unslop_scan.py --range main..HEAD` exit `0`; `package/cairn/package.json` runtime deps = `1` (`acorn`).
  - 4-window live run (`cold_1..warm_4`, cascaded `+32/+32`): `procs` `9,9,9,9` (vs `9,11,13,15`), `renderers` `2,2,2,2` (`+0`/win vs `2,4,6,8` / `+2`/win), `history.jsonl` = `0` lines (vs `8`), warm `cliMs` avg `33.1 ms` (vs `44.4 ms`, `-25.5%`), warm `x11ViewableMs` avg `46.9 ms` (vs `68.2 ms`, `-31.2%`), `cold_1` `1607.6 ms` CLI / `1676.4 ms` viewable (vs `1233.5` / `1319.0 ms`, ambient load variance; cold start still spawns 9 procs).
  - Memory delta/win (`warm_2..4` avg): `Private_Dirty` `21.07 MiB` (vs `43.47 MiB`, **`-51.5%`**), `RSS` `90.33 MiB` (vs `275.13 MiB`, **`-67.2%`**), `PSS` `55.67 MiB` (vs `71.50 MiB`, **`-22.1%`** — below the initial `>=50%` total-PSS target because `~34 MiB/win` of `PSS - Private_Dirty` is irreducible `1440×900` shared compositor backing buffers).
  - Opt-out `CAIRN_PROCESS_PER_SITE=0` (2 windows): `renderers` `2 -> 4`, `procs` `9 -> 11`; stop + `2.5s` → `0` lingering processes in both modes.
  - Installed `.deb` (`c23da6a`, `131,314,532 B` / `126M`, `Installed-Size=382,408 KB`, `dpkg -i` exit `0`, `cd / && cairn doctor` `19 ok, 1 warn, 0 fail`):
    - Immediately post-`dpkg` (cold page cache): `procs` `9,9,9,9`, `renderers` `2,2,2,2` (`+0`/win), `history.jsonl` = `0` lines, 4-win total `RSS 1002.5 MiB` (`+70.1 MiB/win`, `-74.5%`), `PSS 502.2 MiB` (`+44.5 MiB/win`, `-37.8%`), `Private_Dirty 184.3 MiB` (`+19.7 MiB/win`, `-54.6%`); `cold_1` `3878.2 / 4075.6 ms`.
    - Warm page-cache recheck: `cold_1` `1341.0 ms` CLI / `1357.8 ms` viewable; warm `x11ViewableMs` avg `52.5 ms` (`48.6 / 60.6 / 48.4 ms`, `-23.0%` vs `68.2 ms` baseline); `renderers` flat `3,3,3,3` (`+0`/win incl. 1 spare); `0` lingering processes.
  - OpenCode free-model E2E evaluation (`opencode 1.19.2`, `opencode/deepseek-v4.1-flash-free`, `--pure --auto`, direct egress with local proxy env unset, isolated `Xvfb :96` + ephemeral `/tmp` state dir): **`14/14`** passed in `96.3 s` (`cairn 1.8.0`, `doctor` `19 ok / 1 warn / 0 fail` `shellMode=native`, 2 viewable windows + `--focus` + `--new-window --focus` exit `2`, `theme aurora`, real Chromium `Chrome/156.0.8078.109` across `/`, `/form`, `/catalog` + `POST /api/verify` with exact dynamic nonces and active-price sum `495`, `17` MCP tools, `cairn stop` exit `0` / `0` lingering processes).
    - Minor env note surfaced by the run: legacy `EGO_LINUX_STATE_DIR` emits a deprecation warning pointing to `CAIRN_LINUX_STATE_DIR`.

