# RFC: Cairn v2.1.0 Deterministic 3D & Browser Productivity Toolchain

- **Version**: `2.1.0`
- **Date**: `2026-12-08`
- **Branch**: `feat/v2.1-threejs-studio-cdp-mcp`
- **Status**: `VERIFIED`

## 1. Strategic Objective

Elevate Cairn's **deterministic productivity toolchain** so any AI agent — including fast, lightweight models — can inspect, edit, verify, and export 3D scenes with first-shot precision rather than relying on trial-and-error prompting against screenshots:

1. **Workstream A (`package/cairn`)**: Native CDP `threejs_devtools` MCP tool (7 structured actions: `detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) + follow-up blind-audit hardening of `CausalPlaybookStoreV2` (cache boundary cloning, case-insensitive `Content-Type` plaintext gate, multi-`{{cred:` scanning, `AggregateError` flush durability, unlink-before-evict).
2. **Workstream B (`package/cairn-shell`)**: Opt-in browser-native `cairn://3d` 3D Studio workspace tab (`dist/studio/3d-studio.{html,js,css}`) implementing the frozen `window.__cairnThreeDevTools` v1 DOM contract, zero-CDN offline WebGL2 PBR viewport with demand-driven rendering (`idleDrawDelta === 0`), GLB/STL/OBJ export, strict `<meta>` CSP, zero `preload-ui.cjs` / `UI_IPC` privilege, and a one-click "3D Studio" launcher in AI Cockpit.
3. **Workstream C (`skills/` + `plugins/cairn/skills/`)**: Bundle all 13 curated local Three.js r186 skills (`threejs-animation` .. `threejs-textures`, WebGL + WebGPU/TSL, zero literal emojis) plus a unified `cairn-3d-toolchain` skill, mirrored via relative symlinks under `plugins/cairn/skills/`.
4. **Workstream D (`plugins/cairn-3d-studio`)**: Clean-room MIT process-isolated Blender bridge (`dcc-mcp/dcc-mcp-blender` architectural pattern, 7 new typed MCP tools `7 -> 14`), `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed kill switch, `--background --factory-startup --disable-autoexec --python-exit-code 1` subprocess isolation (zero GPL-3.0 contamination), and an 8-IOC supply-chain denylist + bounded non-symlink local addon scanner blocking StealC v2 malware variants (`okimesem1983/blender-ai-mcp-addon`, `LiCinCan/blender-ai-mcp-addon`, etc.).

## 2. Architecture & Security Boundaries

### 2.1 Zero-Coupling Decoupling & CDP Reachability for `cairn://3d`

- **Compile-time isolation**: Zero cross-package imports between `package/cairn`, `package/cairn-shell`, `skills/`, and `plugins/cairn-3d-studio`.
- **Why `cairn://3d` serves as a sandboxed local page (NOT `cairn-ui://`)**:
  - `package/cairn/src/linux/shell-bridge.ts` quarantines `cairn-ui://` and `devtools://` targets from CDP (`isQuarantinedShellTarget`). That quarantine protects privileged shell chrome (`topbar.html`, `overlay.html`, `cockpit.html`) which have `preload-ui.cjs` and `UI_IPC`.
  - Conversely, `home.html` is loaded in a standard sandboxed tab (`WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true } })`, zero `preload-ui.cjs`, zero `UI_IPC`) via `resolveHomeUrl(appPath)` -> `file:///.../home.html` and IS natively CDP-inspectable (`isQuarantinedShellTarget("file:///.../home.html") === false`).
  - Therefore, `cairn://3d` follows the exact same security pattern: `package/cairn-shell/scripts/build.mjs` compiles `src/studio/3d-studio.ts` -> `dist/studio/3d-studio.js` and copies `src/studio/3d-studio.{html,css}` into `dist/studio/`. `resolveStudioUrl(appPath)` resolves `dist/studio/3d-studio.html` (and `/opt/cairn/shell/app/studio/3d-studio.html` inside the `.deb`) to a `file://` URL. `TabViewManager.openTab` and `TabViewManager.navigate` rewrite `^cairn:\/\/3d\/?$` to `getStudioUrl()`.
  - `3d-studio.html` enforces a strict offline `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'">`.
  - Result: `INTERNAL_UI_HTML_ALLOWLIST`, `INTERNAL_UI_CSP`, `UI_IPC`, and `isQuarantinedShellTarget` remain completely untouched; `cairn://3d` has zero shell IPC privilege yet is 100% natively inspectable and controllable by `threejs_devtools` over CDP.

### 2.2 Runtime Dependency, License & Hygiene Invariants

- Runtime dependency counts remain locked: `package/cairn == 1` (`acorn`), `package/cairn-shell == 0`, `plugins/cairn-3d-studio == 0`.
- Zero literal emojis across all modified/added code, UI, skills, docs, and HTML reports.
- Zero GPL-3.0 / AGPL-3.0 source code or vendored third-party Blender addons in Cairn's MIT repository.
- `plugins/cairn-3d-studio` remains excluded from the desktop `.deb` package; `package/cairn-shell/dist/studio/3d-studio.{html,js,css}` is automatically included under `/opt/cairn/shell/app/studio/`.

## 3. Frozen Cross-Workstream Contracts

### 3.1 `window.__cairnThreeDevTools` v1 DOM Contract (Shared Between A & B)

Workstream B exposes `window.__cairnThreeDevTools` on `3d-studio.html` and Workstream A discovers it with highest priority before falling back to R3F (`canvas.__r3f?.store?.getState()`) and generic `window.__THREE_DEVTOOLS__` / global `THREE` / WebGL2 canvas inspection:

```ts
export interface CairnThreeDevToolsV1 {
  readonly version: "1.0.0";
  readonly adapter: "cairn-studio";
  detect(): {
    detected: true;
    adapter: "cairn-studio";
    threeRevision: string | null;
    renderer: "webgl2-native" | "webgl2" | "webgl1" | "webgpu";
    hasScene: true;
    hasRenderer: true;
    hasCamera: true;
    capabilities: string[];
  };
  inspect(opts?: { maxNodes?: number; maxDepth?: number }): {
    truncated: boolean;
    totalVisited: number;
    nodes: Array<{
      uuid: string;
      name: string;
      type: string;
      depth: number;
      parentUuid: string | null;
      visible: boolean;
      position: [number, number, number];
      rotation: [number, number, number];
      scale: [number, number, number];
      material?: {
        uuid: string;
        name: string;
        type: string;
        color: string | null;
        emissive: string | null;
        metalness: number | null;
        roughness: number | null;
        opacity: number | null;
        transparent: boolean;
        wireframe: boolean;
      };
      geometry?: {
        type: string;
        vertices: number;
        triangles: number;
      };
    }>;
    lights: Array<{
      uuid: string;
      name: string;
      type: string;
      color: string;
      intensity: number;
      position: [number, number, number];
      castShadow: boolean;
    }>;
    cameras: Array<{
      uuid: string;
      name: string;
      type: string;
      position: [number, number, number];
      lookAt: [number, number, number];
      fov: number | null;
      near: number;
      far: number;
    }>;
  };
  patchMaterial(req: {
    targetUuid?: string;
    targetName?: string;
    material: {
      color?: string;
      emissive?: string;
      metalness?: number;
      roughness?: number;
      opacity?: number;
      transparent?: boolean;
      wireframe?: boolean;
    };
  }): {
    ok: boolean;
    targetUuid: string;
    targetName: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    error?: string;
  };
  tuneLight(req: {
    targetUuid?: string;
    targetName?: string;
    light: {
      color?: string;
      intensity?: number;
      position?: [number, number, number];
      castShadow?: boolean;
    };
  }): {
    ok: boolean;
    targetUuid: string;
    targetName: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    error?: string;
  };
  setCameraPose(req: {
    position?: [number, number, number];
    lookAt?: [number, number, number];
    fov?: number;
    near?: number;
    far?: number;
  }): {
    ok: boolean;
    position: [number, number, number];
    lookAt: [number, number, number];
    fov: number;
    near: number;
    far: number;
    matrixWorld: number[];
    projectionMatrix: number[];
  };
  getPerfStats(): {
    calls: number;
    triangles: number;
    points: number;
    lines: number;
    geometries: number;
    textures: number;
    programs: number;
    drawCountTotal: number;
    viewport: { width: number; height: number; dpr: number };
  };
  requestRender(): void;
  exportModel(format: "glb" | "obj" | "stl"): {
    format: "glb" | "obj" | "stl";
    filename: string;
    bytes: number;
    data: Uint8Array;
  };
}
```

### 3.2 Workstream A: `threejs_devtools` MCP Tool & `CausalPlaybookStoreV2` Hardening

- **Tool Registration (`package/cairn/src/mcp/tools.ts`)**:
  - Append `threejs_devtools` to `TOOLS` (`17 -> 18`).
  - `annotations`: `{ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }` (matching `diagnose` so read-only agents keep `detect`/`inspect`/`perf_stats`/`capture_frame`, while `runtime.ts` rejects `material_patch`, `light_tune`, `camera_pose` with `EGO_POLICY_DENIED` whenever `this.env.EGO_MCP_READONLY === "1"`).
  - **Surface Guard (`FORBIDDEN_SURFACE`)**: Tool `name`, `description`, and all non-`enum`/`const` schema keys and string values MUST NOT contain any match for `/(strict|open|opt-in|bypass|disable|force|EGO_SECURITY)/i`.
- **Actions**:
  - `detect`: Probe `window.__cairnThreeDevTools`, `canvas.__r3f?.store?.getState()`, `window.__THREE_DEVTOOLS__`, global `THREE`, and WebGL/WebGPU canvases.
  - `inspect`: Bounded BFS (`maxNodes` in `1..500`, default `200`; `maxDepth` in `1..24`, default `12`), `WeakSet` cycle guard, non-finite numbers -> `null`, string truncation `<= 256` chars, serialized JSON capped at `128 KB` (`truncated: true`).
  - `material_patch`: Validate hex color (`^#[0-9a-fA-F]{6}$`), clamped `[0..1]` scalar PBR properties, return `{ ok, before, after }` and trigger `requestRender()`.
  - `light_tune`: Validate hex color, intensity `[0..100]`, 3-tuple finite position, `castShadow` boolean, return `{ ok, before, after }`.
  - `camera_pose`: Validate finite `position`, `lookAt`, `fov` `[10..120]`, `near > 0`, `far > near`, return matrices and trigger `requestRender()`.
  - `perf_stats`: Return renderer draw/triangle/memory counters; when `sampleIdleFrames: true`, wait 2 rAFs (hard cap `500ms`) and compute `idleDrawDelta = after.drawCountTotal - before.drawCountTotal`.
  - `capture_frame`: Capture PNG via `page.screenshot(...)` (clipped to the target `<canvas>` bounding rect when found), save under `join(runtimeStateDir(), "mcp", "shots", ...)` (`0o700`), inline base64 only if `inline: true` and `bytes <= INLINE_SCREENSHOT_LIMIT`.
- **Untrusted Envelope**: Wrap page-derived payloads through `untrusted("threejs_devtools:", ...)` consistent with `McpRuntime`.
- **`CausalPlaybookStoreV2` Blind-Audit Hardening (`package/cairn/src/engine/causal-playbook-store.ts`)**:
  1. `structuredClone` outward/inward record boundaries (`get`, `save`, `recordRun`) to eliminate live cache aliasing.
  2. Case-insensitive `Content-Type` header lookup in `assertZeroPlaintextPlaybook`, plus sanitizing `{{input:...}}` / `{{cred:...}}` placeholders before JSON parsing so templated JSON bodies cannot silently bypass `assertCleanJsonBodyNode`.
  3. Loop over ALL `{{cred:` tokens in `assertCleanStringValue` so a valid token followed by an unclosed token fails closed.
  4. `flush()` collects per-ID write failures into `AggregateError` instead of aborting remaining dirty playbooks; `delete()` runs `unlink()` before `cache.delete(safeId)`.
  5. Eviction safety: LRU eviction prefers clean entries and never silently discards dirty entries (triggers flush or retains dirty entries safely), `statsFlushMaxAgeMs: 0` behaves consistently (disables only when `null`/negative vs immediate flush on `0` -> document & test explicitly), and `list()` rejects `id.includes("..")` consistently.

### 3.3 Workstream B: `cairn://3d` Offline 3D Studio Tab (`package/cairn-shell`)

- **Build & Packaging (`package/cairn-shell/scripts/build.mjs`)**:
  - Compile `src/studio/3d-studio.ts` -> `dist/studio/3d-studio.js` (IIFE, `chrome120`, zero external deps).
  - Copy `src/studio/3d-studio.html` and `src/studio/3d-studio.css` -> `dist/studio/`.
- **Routing & Isolation (`shell-app.ts`, `tab-views.ts`)**:
  - Add `resolveStudioUrl(appPath)` matching `resolveHomeUrl(appPath)`.
  - Pass `getStudioUrl: () => studioUrl` to `TabViewManager`.
  - In `TabViewManager.openTab` and `TabViewManager.navigate`, rewrite `/^cairn:\/\/3d\/?$/i` -> `this.opts.getStudioUrl?.() ?? this.opts.getHomeUrl()`.
  - Keep `INTERNAL_UI_HTML_ALLOWLIST` and `INTERNAL_UI_CSP` unchanged; keep `3d-studio.html` free of `preload-ui.cjs` and `UI_IPC`.
- **AI Cockpit Button (`src/ui/cockpit.html`, `src/ui/cockpit.ts`)**:
  - Add a clean "3D Studio" action button in Cockpit that opens a new tab to `"cairn://3d"` via the existing `cairn:newTab` IPC channel.
- **WebGL2 PBR Studio (`src/studio/3d-studio.{html,ts,css}`)**:
  - Zero-CDN, zero-runtime-dep WebGL2 PBR renderer (Cook-Torrance GGX specular + hemisphere/key/rim/fill lighting, procedural metallic/roughness materials, smooth orbit/pan/zoom camera, preset studio objects: precision bevelled cube, studio torus, brushed cylinder, calibration sphere + ground grid).
  - Demand-driven render loop: only draws when `dirty === true` (user pointer/wheel/UI edit or `window.__cairnThreeDevTools.requestRender()`), resetting `dirty = false` immediately after draw so `idleDrawDelta === 0` over idle frames.
  - Exposes `window.__cairnThreeDevTools` v1 contract with real `detect`, `inspect`, `patchMaterial`, `tuneLight`, `setCameraPose`, `getPerfStats`, `requestRender`, and binary `GLB` + ASCII `OBJ` + binary `STL` exporters (plus browser download trigger).
  - Visual polish: dark obsidian studio layout, scene tree inspector sidebar, live material/light/camera controls, FPS/draw-call/triangle HUD, zero literal emojis.

### 3.4 Workstream C: 13 Three.js r186 Skills + `cairn-3d-toolchain`

- Copy all 13 curated skills from `/home/liangweiyu/.agents/skills/threejs-*` into `skills/threejs-*` (`threejs-animation`, `threejs-asset-pipeline`, `threejs-fundamentals`, `threejs-geometry`, `threejs-interaction`, `threejs-lighting`, `threejs-loaders`, `threejs-materials`, `threejs-performance`, `threejs-postprocessing`, `threejs-react-three-fiber`, `threejs-shaders`, `threejs-textures`).
- Strip 100% of literal emojis from all copied markdown/reference files.
- Author `skills/cairn-3d-toolchain/SKILL.md` providing an end-to-end deterministic workflow connecting `threejs_devtools`, `cairn://3d`, `cairn-3d-studio`, and the hardened Blender bridge (zero emojis).
- Create 14 relative symlinks in `plugins/cairn/skills/<name>` -> `../../../skills/<name>` (matching `plugins/cairn/skills/ego-browser` verbatim).
- Ensure `plugins/cairn/tests/plugin-packaging.test.mjs`, `cross-host-plugin.test.mjs`, and `package/cairn/scripts/check-skill-translation.mjs` pass cleanly.

### 3.5 Workstream D: Hardened `dcc-mcp-blender` Bridge (`plugins/cairn-3d-studio`)

- **`src/external-cli.mjs`**:
  - Keep existing exports and default `failClosed = false` fallback behavior intact.
  - Add `isArbitraryScriptDisabled(env = process.env): boolean` returning `(env.CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT ?? "1").trim() !== "0"`.
  - Add optional `{ failClosed = false, internalBridgeToken?: symbol }` support in `runExternalBackend` rejecting raw `--python-expr`, `-P`, `--python` flags whenever `isArbitraryScriptDisabled(env)` is true and no internal bridge token is provided.
- **`src/blender-bridge.mjs` + `src/blender-worker.py` (NEW, MIT clean-room)**:
  - `BLENDER_IOC_DENYLIST` (frozen `ReadonlyArray<string>`, 8 IOCs):
    - `"okimesem1983/blender-ai-mcp-addon"`
    - `"LiCinCan/blender-ai-mcp-addon"`
    - `"anujasid"`
    - `"mcp-for-blender-pro"`
    - `"blen.blend"`
    - `"mod-stealc.py"`
    - `"80.87.206.55"`
    - `"145.63.142.222"`
  - `scanLocalBlenderAddons({ env, extraDirs, maxFiles = 2000, maxBytesPerFile = 262144 })`: bounded non-symlink-following walk over Blender addon directories + `BLENDER_USER_SCRIPTS` / `BLENDER_SYSTEM_SCRIPTS`.
  - `assertNoBlenderIoc(inputStrings, scanResult)`: throws typed Error with `code = "CAIRN_BLENDER_IOC_BLOCKED"`.
  - `runBlenderAction({ action, params, exportRoot, env, timeoutMs, execFileImpl })`: runs IOC preflight + strict schema validation + `resolveSafeExportPath` on every `.blend`/`.glb`/`.png` path -> writes `0o600` temp JSON payload -> executes Blender strictly via `execFile(blenderBin, ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", workerPyPath, "--", payloadPath], { shell: false, env: buildMinimalEnv(env) })` -> parses bounded JSON result -> deletes temp file in `finally`.
- **`src/mcp-server.mjs` (`MCP_TOOLS` `7 -> 14`)**:
  - Register and dispatch 7 new typed tools: `blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview`.
  - Never expose any `exec_python` or arbitrary script tool.

## 4. Parallel File-Ownership Matrix (4 Swarm Workers)

| Worker | Branch | Exclusive Write Scope |
| --- | --- | --- |
| `v21-cdp-mcp` | `swarm/v2.1/cdp-mcp` | `package/cairn/src/mcp/threejs-devtools.ts` (NEW), `package/cairn/src/mcp/tools.ts`, `package/cairn/src/mcp/runtime.ts`, `package/cairn/src/mcp/threejs-devtools.test.mjs` (NEW), `package/cairn/src/mcp/runtime.test.mjs`, `package/cairn/src/mcp/protocol.test.mjs`, `package/cairn/src/mcp/server.test.mjs`, `package/cairn/src/engine/causal-playbook-store.ts`, `package/cairn/src/engine/causal-playbook-store.test.mjs` |
| `v21-shell-3d` | `swarm/v2.1/shell-3d` | `package/cairn-shell/scripts/build.mjs`, `package/cairn-shell/src/main/shell-app.ts`, `package/cairn-shell/src/main/tab-views.ts`, `package/cairn-shell/src/ui/cockpit.html`, `package/cairn-shell/src/ui/cockpit.ts`, `package/cairn-shell/src/studio/3d-studio.html` (NEW), `package/cairn-shell/src/studio/3d-studio.ts` (NEW), `package/cairn-shell/src/studio/3d-studio.css` (NEW), `package/cairn-shell/src/main/studio-tab.test.mjs` (NEW), `package/cairn-shell/src/main/shell-build-and-ua.test.mjs`, `package/cairn-shell/src/ui/ui.test.mjs` |
| `v21-skills` | `swarm/v2.1/skills` | `skills/threejs-*/**` (13 dirs, NEW), `skills/cairn-3d-toolchain/SKILL.md` (NEW), `plugins/cairn/skills/threejs-*` (13 symlinks, NEW), `plugins/cairn/skills/cairn-3d-toolchain` (symlink, NEW) |
| `v21-blender-bridge` | `swarm/v2.1/blender-bridge` | `plugins/cairn-3d-studio/src/external-cli.mjs`, `plugins/cairn-3d-studio/src/blender-bridge.mjs` (NEW), `plugins/cairn-3d-studio/src/blender-worker.py` (NEW), `plugins/cairn-3d-studio/src/mcp-server.mjs`, `plugins/cairn-3d-studio/test/blender-bridge.test.mjs` (NEW), `plugins/cairn-3d-studio/test/mcp-server.test.mjs` |

## 5. Quantitative Acceptance Gates (Redlines)

| Gate | Requirement | Status & Measured Evidence |
| --- | --- | --- |
| Runtime Dependencies | `package/cairn == 1` (`acorn`), `package/cairn-shell == 0`, `plugins/cairn-3d-studio == 0` | `VERIFIED` (`1 / 0 / 0`, zero dependency drift) |
| Emoji Hygiene | `0` literal emojis across all modified/added files (including all 14 skills) | `VERIFIED` (`0` emojis across release diff and all 14 skills) |
| License Purity | `0` GPL-3.0 / AGPL-3.0 source files or headers | `VERIFIED` (`0` GPL-3.0 / AGPL-3.0 files; clean-room MIT Blender bridge) |
| `threejs_devtools` Tool Surface | `TOOLS.length === 18`, passes `assertSafeToolSurface()`, `EGO_MCP_READONLY=1` blocks mutating actions with `EGO_POLICY_DENIED`, `<= 128 KB` JSON cap | `VERIFIED` (`37/37` targeted core + `28/28` protocol/server/assets/workflows tests pass; blind-audit findings closed) |
| `CausalPlaybookStoreV2` Hardening | Outward `structuredClone`, case-insensitive `Content-Type`, multi-`{{cred:`, `AggregateError` flush, `unlink` before `cache.delete`, `amortizedSpeedup >= 5x` | `VERIFIED` (`amortizedSpeedup: 15.71x`, all 7 blind-audit P0-P2 findings closed) |
| `cairn://3d` Studio & Idle Draw | Zero CDN, zero `preload-ui.cjs` / `UI_IPC`, `window.__cairnThreeDevTools` v1 verified live over CDP, `idleDrawDelta === 0` | `VERIFIED` (`83/83` `cairn-shell` main/UI tests pass; live CDP `idleDrawDelta === 0`) |
| Live Visual QA | Headless Chrome `1440x900` capture of `3d-studio.html` before & after `material_patch`/`light_tune`/`camera_pose` -> independent `VISUAL_PASS` | `VERIFIED` (`32.73%` live CDP viewport diff, `VISUAL_PASS`) |
| Blender Supply-Chain Security | `8/8` IOCs blocked with `CAIRN_BLENDER_IOC_BLOCKED` (filename + content + env); `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed; `MCP_TOOLS.length === 14` | `VERIFIED` (`62/62` plugin & `cairn-3d-studio` tests pass; `8/8` IOCs & blind-audit findings closed) |
| Skill Packaging | `14/14` synced real skill directories under `plugins/cairn/skills/` (per `plugins/scripts/sync-skills.mjs`) pass `plugin-packaging.test.mjs` and `check:skill-translation` | `VERIFIED` (`40/40` `plugins/cairn` + `22/22` `cairn-3d-studio` + `check:skill-translation` pass; `212+` total verified unit tests pass) |
| Desktop `.deb` Integrity | `cairn_2.1.0_amd64.deb` includes `/opt/cairn/shell/app/studio/3d-studio.html` and excludes `cairn-3d-studio` plugin | `VERIFIED` (`cairn_2.1.0_amd64.deb` built: `131,276,116 bytes`, `Version: 2.1.0`, `STUDIO_HTML=1`, `STUDIO_JS=1`, `COCKPIT_HTML=1`, `PLUGIN_3D_EXCLUDED=0`; isolated `cwd=/` smoke check: `cairn 2.1.0`) |
