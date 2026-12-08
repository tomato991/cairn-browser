# RFC: Cairn Wave 4 — AI Cockpit Sidebar, Opt-In System Tray & Standalone 3D Studio Plugin

- **Version:** `2.0.0-wave4-rfc` (targeting Cairn `v1.9.0+` -> `v2.0`)
- **Date:** 2026-12-08
- **Branch:** `feat/v2.0-wave4-cockpit-tray-3d` (from `main @ 5e218d9`, release `v1.9.0`)
- **Status:** `VERIFIED` (Stage 4 independent verification & Visual QA passed on 2026-12-08)
- **Companion Docs:** [`task-priority-matrix.md`](./task-priority-matrix.md), [`roadmap-linux-agent-browser.md`](./roadmap-linux-agent-browser.md), [`rfc-v1.9-native-shell.md`](./rfc-v1.9-native-shell.md)

---

## 1. Scope & Hard Architectural Invariants

Wave 4 delivers three strictly decoupled P2 capabilities (`P2-1`, `P2-2`, `P2-4`) while preserving every core Cairn invariant:

1. **Zero Core Bloat:**
   - `package/cairn/package.json` runtime dependencies stay strictly **`1`** (`{"acorn": "^8.19.0"}`), with **`0`** files modified under `package/cairn/`.
   - `package/cairn-shell/package.json` runtime dependencies stay strictly **`0`**.
   - `plugins/cairn-3d-studio/package.json` runtime dependencies stay strictly **`0`** (pure Node 22 ESM, completely outside `package/cairn`, `package/cairn-shell`, `.deb`, and `cairn-ext-v1`).
2. **Zero-Lingering-Process Contract:**
   - Default shell runs (`CAIRN_KEEP_ALIVE` unset/`0`, and ALL host-controlled `CAIRN_SHELL_SOCK` CLI/agent runs) exit immediately on last window close with `0` lingering processes.
   - `plugins/cairn-3d-studio` tracks every open HTTP socket and SSE stream and destroys all handles deterministically on `close()`, `SIGINT`, `SIGTERM`, or MCP `stdin` EOF.
3. **Security & Rollback Preservation:**
   - `cairn-ui://shell/*` enforces `connect-src 'none'; script-src 'self'; object-src 'none'`.
   - `CAIRN_SHELL=chrome` / `--engine=chrome` instant rollback remains untouched.
   - Removing `plugins/cairn-3d-studio/` leaves Cairn 100% unaffected.

---

## 2. Track A — `P2-2` Optional Keep-Alive / System Tray (`package/cairn-shell`)

### 2.1 Activation Policy & State Machine (`src/main/tray.ts`)

- `resolveKeepAlivePolicy(env, opts)` enables keep-alive **only** when ALL three hold:
  1. `(env.CAIRN_KEEP_ALIVE ?? "").trim() === "1"`,
  2. `!opts.hasControlSocket` (`CAIRN_SHELL_SOCK` unset so agent/CLI runs never hang),
  3. GUI display available (`Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)`).
- Pure `KeepAliveStateMachine` states: `DISABLED` (default) | `ACTIVE_VISIBLE` | `ACTIVE_HIDDEN` | `QUITTING`.
- `ShellTrayController` creates Electron `Tray` using `resolveWindowIconPath(appPath)` + `nativeImage`; if icon load fails or `new Tray()` throws on headless/no-StatusNotifier desktops, degrades safely to `DISABLED` and preserves default quit behavior.

### 2.2 Non-Terminal Session Flush & Clean Quit

- `TabViewManager.saveSessionNow()` flushes the current `SessionSnapshot` without setting the irreversible `quitting = true` flag used by `beginQuitAndSaveSession()`.
- When closing the last window under `ACTIVE_VISIBLE`: flush via `saveSessionNow()`, transition to `ACTIVE_HIDDEN`, and return from `window-all-closed` without `notifyHostUserClosing` or `app.quit()`.
- Tray menu: **Show / New Window**, **New Window**, **Quit Cairn** (`keepAlive.requestQuit()` -> `app.quit()`).
- `before-quit`, `SIGINT`, and `SIGTERM`: force `keepAlive.requestQuit()`, destroy tray synchronously, and flush session within `QUIT_FLUSH_CAP_MS` (`500 ms`).

---

## 3. Track B — `P2-1` AI Cockpit Collapsible Sidebar (`package/cairn-shell`)

### 3.1 Origin, CSP & Loopback-Only Bridge

- Loaded strictly at `COCKPIT_URL = "cairn-ui://shell/cockpit.html"` inside `UI_PARTITION = "cairn-internal-ui"` (`src/main/window-manager.ts`; unit test stubs in `src/main/*.test.mjs` mock `UI_PARTITION` as `"persist:cairn-ui"`) with `sandbox: true, contextIsolation: true, nodeIntegration: false`.
- `INTERNAL_UI_CSP` tightened with `connect-src 'none'`; `INTERNAL_UI_HTML_ALLOWLIST` enumerates `topbar.html`, `overlay.html`, `pages.html`, `cockpit.html`.
- `src/main/cockpit-bridge.ts` (main process only):
  - `validateLoopbackEndpoint(raw)` permits only `http:`/`https:`, rejects embedded credentials (`user:pass@`), and requires hostname in `{"127.0.0.1", "localhost", "[::1]", "::1"}`.
  - **Offline Local Mode** (default when `CAIRN_COCKPIT_ENDPOINT` unset): deterministic built-in commands (`/help`, `/status`, `/tabs`, `/spaces`, `/theme <name>`) with zero network calls.
  - **Loopback Bridge Mode** (valid loopback `CAIRN_COCKPIT_ENDPOINT`): Node 22 `fetch` with `redirect: "error"` (blocks 302 SSRF), `AbortSignal.timeout(15_000)`, `256 KiB` response cap, forwarding only user prompt + sanitized `{ title, origin, tabCount, spaceCount }` (`sanitizeTabOrigin` / `sanitizeOriginForLog`) — never cookies, query strings, or auth headers.
  - **Fail-Closed Blocked Mode** (invalid/non-loopback endpoint): zero network I/O, structured refusal status.

### 3.2 Lazy View, Split Layout & Theme Parity

- `ManagedWindow` initializes `cockpitView = null`, `cockpitOpen = false`, `cockpitWidth = 360`.
- `ensureCockpitView(m)` allocates the `WebContentsView` lazily on first open (`0` idle RAM/IPC overhead when closed).
- When `cockpitOpen && !fullscreen`: `cockpitW = Math.min(cockpitWidth, Math.floor(winW * 0.45))`; `mountedTabView` occupies `width = winW - cockpitW` and `cockpitView` occupies `{ x: winW - cockpitW, y: topOffset, width: cockpitW, height: bodyH }`; `overlayView` stays topmost; `find` overlay height stays `Math.min(96, bodyH)`.
- `broadcastState` skips sending `"cairn:state"` to hidden `cockpitView`; `applyTheme` updates `cockpitView` background color; closing cockpit restores focus to `mountedTabView`.
- Toggle via Topbar `#cockpit-toggle` button (inline crisp SVG, no emojis) or `Ctrl+Shift+A`; styled with `themes.css` across all 6 themes (`dark`, `light`, `aurora`, `amber`, `crimson`, `paper`; `cockpit-bridge.ts` `THEME_ALIASES` maps `obsidian -> dark`, `alabaster -> light`, `sandstone -> paper`, `noir-gold -> amber`, `velvet-rose -> crimson`) with visible focus rings and `textContent`-only rendering (zero `innerHTML`).

---

## 4. Track C — `P2-4` Standalone External Plugin (`plugins/cairn-3d-studio/`)

### 4.1 Zero-Dependency 3D Modeling Kernel & Exporters

- **Location:** `plugins/cairn-3d-studio/` (`"type": "module"`, Node `>=22`, `"dependencies": {}`).
- **Modules:**
  - `src/math.mjs`: Float64 Vec3/Mat4/Plane/AABB/winding utilities.
  - `src/primitives.mjs`: Parametric manifold builders (`box`, `sphere`, `cylinder`, `cone`, `torus`, `extrude`) with PBR material metadata (`baseColorFactor`, `metallicFactor`, `roughnessFactor`, `emissiveFactor`).
  - `src/csg.mjs`: Pure-JS BSP-tree Boolean CSG (`union`, `subtract`, `intersect`) with triangle tessellation, vertex normals, AABB, signed volume, edge-manifold stats, and deterministic complexity caps (`MAX_RADIAL_SEGMENTS = 32`, `MAX_POLYGONS = 40000`).
  - `src/scene.mjs`: Scene graph with named nodes, transforms, materials, demo mechanical assembly builder, and revision counter for SSE updates.
  - `src/exporters.mjs`: Spec-compliant binary `.glb` (glTF 2.0, `0x46546C67` v2, 4-byte aligned `JSON` + `BIN` chunks, `POSITION` min/max, `NORMAL`, `UNSIGNED_INT` indices, `pbrMetallicRoughness`), binary `.stl` (`84 + 50 * triCount` bytes), and `.obj`.
  - `src/path-guard.mjs`: Canonical `realpath`-verified export jail rejecting `..`, null bytes, symlink escapes, and extensions outside `{.glb, .stl, .obj}`.
  - `src/external-cli.mjs`: Optional external Forma / Blender binary detector & runner using `execFile` (`shell: false`), allowlisted minimal env, timeout, and seamless fallback to the built-in JS kernel.

### 4.2 Sandboxed Loopback Preview Studio & Standalone MCP Server

- **Preview Server (`src/preview-server.mjs` + `src/viewer/`):**
  - Strictly binds `127.0.0.1:0` (ephemeral loopback port) with zero-CDN CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'`).
  - Serves `/`, `/studio.css`, `/studio.js`, `/scene.glb`, `/scene.json`, `/events` (SSE live reload), and optional local-only `/vendor/three.module.js` when `--three-dir` / `CAIRN_3D_THREE_DIR` is supplied.
  - Built-in offline WebGL2 PBR viewport renders `/scene.glb` directly with orbital camera, studio 3-point lighting, ground grid, wireframe toggle, bounding-box/triangle HUD, and OLED-dark developer styling (`#0F172A` / `#1E293B` / `#22C55E`, zero emojis, keyboard-accessible controls).
- **Standalone Stdio MCP Server (`src/mcp-server.mjs`):**
  - JSON-RPC 2.0 over stdio (`stdout` protocol-only, `stderr` diagnostics) exposing 7 tools: `studio_create_primitive`, `studio_boolean`, `studio_set_material`, `studio_inspect_scene`, `studio_export_model`, `studio_preview_control`, `studio_probe_backends`.

---

## 5. Quantitative Acceptance Gates (Stage 4)

| Gate | Requirement | Quantitative Redline |
| --- | --- | --- |
| **G1: Dependency Lock** | Runtime dependencies unchanged across core + plugin | `package/cairn` = `1` (`acorn`), `package/cairn-shell` = `0`, `plugins/cairn-3d-studio` = `0` |
| **G2: Track A (`P2-2`)** | Opt-in keep-alive tray FSM & process hygiene | `tray.test.mjs` 100% PASS; `0` lingering procs when `CAIRN_KEEP_ALIVE` unset/`0` or under `CAIRN_SHELL_SOCK` |
| **G3: Track B (`P2-1`)** | Lazy Cockpit sidebar, CSP, loopback bridge, 6 themes | `invariants.test.mjs` + `cockpit-bridge.test.mjs` + `src/ui/*.test.mjs` 100% PASS; `cockpitView === null` at boot; `connect-src 'none'` enforced; `100%` non-loopback/cred/redirect SSRF vectors rejected |
| **G4: Track C (`P2-4`)** | CSG kernel, exporters, path guard, server, 7-tool MCP | `plugins/cairn-3d-studio/test/*.test.mjs` 100% PASS; `.glb` valid magic+v2+4B alignment; `.stl` `84 + 50*tris` exact; `100%` traversal/symlink escapes rejected; `0` lingering handles after close/EOF |
| **G5: Repo & CI Parity** | Full regression + Prettier + static hygiene | `package/cairn` `1,548/1,548` PASS; `plugins/cairn` PASS; `prettier --check "plugins/**/*.{mjs,js,json,md}"` exit `0`; `unslop_scan.py` exit `0`; `git diff --check` exit `0` |
| **G6: Real Visual QA** | Headless Chrome WebGL2 live viewport + Cockpit UI | `1440x900` real captures verified by independent visual subagent (non-blank WebGL2 CSG mesh, legible HUD, zero clipping) |

---

## 6. Stage 4 Independent Verification Results (2026-12-08)

Verified independently by read-only Stage 4 verifier (`verifier-wave4`) and independent visual QA inspector on `feat/v2.0-wave4-cockpit-tray-3d`:

- **G1 Dependency & Scope Lock (`PASS`):** `0` files modified in `package/cairn/`; runtime deps locked at `package/cairn` = `1` (`{"acorn":"^8.19.0"}`), `package/cairn-shell` = `0`, `plugins/cairn-3d-studio` = `0`; `git diff --check main...HEAD` exit `0`.
- **G2 Track A (`P2-2`) & Track B (`P2-1`) Shell Suite (`PASS`):** `package/cairn-shell` `npm test` **`52/52` PASS** (`1.82 s`), `node --test "src/ui/*.test.mjs"` **`12/12` PASS** (`0.55 s`). Confirmed `INTERNAL_UI_CSP` enforces `connect-src 'none'` (`src/main/shell-app.ts:21`) and `cockpitView` stays `null` at boot until toggled (`src/main/window-manager.ts:237`, `ensureCockpitView` `L129-140`).
- **G3 Track C (`P2-4`) & Plugins (`PASS`):** `plugins/cairn-3d-studio` `npm test` **`12/12` PASS** (`1.78 s`); `plugins/cairn` `npm test` **`40/40` PASS** (`6.79 s`); `prettier --check "plugins/**/*.{mjs,js,json,md}"` exit `0`. Demo scene manifold audit: all 4 parts (`mounting_plate` 5305 tris, `seal_ring` 576 tris, `locator_pin` 80 tris, `clamp_collar` 276 tris; total 6,237 tris) confirmed `isWatertight: true`, `boundaryEdges: 0`, `nonManifoldEdges: 0`.
- **G4 Core Regression (`PASS`):** `package/cairn` `npm run build && npm run typecheck && npm run style:check && npm test` exit `0`, **`1,548/1,548` PASS** (`0` fail, `0` skip).
- **G5 Static & Process Hygiene (`PASS`):** `unslop_scan.py --range main...HEAD` exit `0` (`0` findings); `0` lingering `cairn-3d-studio` / `cairn-shell` processes.
- **G6 Visual QA (`VISUAL_PASS`):**
  - `plugins/cairn-3d-studio` headless Chrome WebGL2 (`1440x900`, `CONSOLE_ERRORS: []`): initial audit caught `clamp_collar` occluded beneath `mounting_plate`; fixed (`f0c91c9`) by seating a CSG-bored hexagonal `clamp_collar` visibly on the top boss inside the widened `seal_ring` with clean radial clearance around `locator_pin`, then re-verified **`VISUAL_PASS`**.
  - `package/cairn-shell` AI Cockpit UI (`1440x900`, `CONSOLE_ERRORS: []`): real compiled `topbar.html` + `cockpit.html` verified side-by-side in `obsidian` (dark, `Offline`) and `paper` (light, `Loopback`) — crisp WCAG contrast, zero emojis, monochrome SVGs, zero overlap/clipping, **`VISUAL_PASS`**.
