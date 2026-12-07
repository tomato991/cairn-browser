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
| `activateTab` | `{ tabId?: string, targetId?: string }` | `{ activated: boolean }` |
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

`cairn-ui://shell/*` runs in partition `cairn-internal-ui` (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, strict CSP `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; object-src 'none'`).

```ts
export type ThemeChoice = "system" | "dark" | "light" | "aurora" | "amber" | "crimson" | "paper";
export type ResolvedTheme = Exclude<ThemeChoice, "system">;
export type SpaceStatus = "idle" | "planning" | "acting" | "handoff";
export type OverlayKind = "none" | "menu" | "spaces" | "downloads" | "bookmarks" | "find" | "about";

export interface TabSummary {
  tabId: string;
  targetId?: string;
  spaceId: string;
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
- State: `getState()`, `onState(cb)`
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

