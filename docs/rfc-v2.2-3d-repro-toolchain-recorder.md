# RFC: Cairn v2.2.0 Reproducible In-Browser 3D Toolchain (Declarative Blender Assembly, Split Arena, QA Audit & Native Video Recorder)

- **Version**: `2.2.0-draft`
- **Date**: `2026-12-08`
- **Branch**: `feat/v2.2-3d-repro-toolchain`
- **Status**: `DESIGN_READY / UNVERIFIED`

## 1. Strategic Objective

Close the 4 reproducibility gaps identified in the Cairn v2.1.0 dual-plugin 3D showcase audit so that **any developer using any AI model (including DeepSeek, Claude, Gemini, or GPT)** can reproduce a complete **Build (Left Three.js Scene + Right Blender High-Detail PBR Asset) -> Auto-QA -> Deploy & Battle -> In-Browser Video + Audio Recording** workflow **100% natively inside Cairn Browser**, with zero external scripting hacks and zero security regression:

1. **Workstream A (`plugins/cairn-3d-studio` — `core-blender`)**: Add safe, deterministic, declarative hard-surface assembly MCP tool **`blender_build_assembly`** (`14 -> 15` tools). Preserves `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` (zero `exec`/`eval`/`bpy.ops.script`) and 8-IOC preflight while allowing compact JSON blueprints (or built-in parametric presets `mecha_raijin`, `spider_kumo`, `scifi_drone` + custom overrides) to produce 80–210 beveled symmetric PBR parts with semantic `rigGroup` hierarchy, `.blend`, `.glb`, and auto-framed studio preview `.png` in a single call.
2. **Workstream B (`package/cairn-shell/src/studio` — `core-studio`)**: Upgrade offline `cairn://3d` (`3d-studio.{html,ts,css}`) with:
   - **Native 50/50 Split-Screen Arena Mode** (`data-layout="split-arena"`): Left Three.js/WebGL2 scene (`default` | `urban-cyberpunk` preset + live timer HUD) & Right Blender GLB Turntable + EEVEE preview HUD + live timer.
   - **Zero-Dependency Binary GLB 2.0 Loader & Semantic Rig Battle** (`parseGlbBytes` + `deployGlbToArena`): imports Blender `.glb` preserving node TRS hierarchy & `rigGroup` semantics (`pelvis/torso/head/arm_l/arm_r/leg_l/leg_r/wings/weapon_l/weapon_r`), mounts hero into the left scene (`minWorldY = 0`), and runs a choreographed 6.0s combat/showcase animation timeline.
   - **Native In-Browser Studio Recorder (`studioRecorder`)**: 2D compositor (50/50 split or single pane + HUD timers) via `canvas.captureStream(30)` + procedural WebAudio synth SFX (`AudioContext.createMediaStreamDestination`) + `MediaRecorder` (`video/webm;codecs=vp9,opus` -> `vp8,opus` -> `video/webm`), plus `qaAudit` implementation and unified `window.__cairnThreeDevTools` / `window.__CAIRN_THREE_DEVTOOLS__` / `window.__cairn3d` automation surface.
3. **Workstream C (`package/cairn/src/mcp` + `skills/` — `core-mcp`)**: Extend `threejs_devtools` CDP MCP with 3 new deterministic actions (`7 -> 10` actions on existing `threejs_devtools` tool, preserving 18 total Cairn MCP tools and zero `FORBIDDEN_SURFACE` violations):
   - **`qa_audit`** (read-only): GPU renderer detection, downsampled Rec.709 canvas luminance (`meanLuma`, `p95`, `pctClippedGt245`, `isBlank`, `leftRightBalance`), per-node frustum NDC bounding margins (`edgeClipped |ndc|>0.92`, `hudOverlap |ndcY|>0.84`), ground penetration (`minWorldY < -0.05`), and structured single-step `suggestedPatch` hints for lightweight LLMs.
   - **`studio_action`** (mutating): Drives `cairn://3d` arena layout (`single` | `split-arena`), scene preset (`default` | `urban-cyberpunk`), base64 GLB import (`load_glb_base64` / `load_glb_path` under `runtimeStateDir()` / `exportRoot`), `deploy_battle`, and deterministic `seek_timeline` (`timeSec`).
   - **`record_video`** (mutating): Drives `start` | `stop` | `record_timeline` (`durationMs` `[250, 30000]`, `fps` `[10, 60]`), persists `.webm` inside path-guarded `runtimeStateDir()/mcp/videos`, and optionally remuxes to `.mp4` via non-shell `execFile("ffmpeg", ...)` with graceful `.webm`-only fallback if `ffmpeg` is unavailable.
   - Update `skills/cairn-3d-toolchain/SKILL.md` (and verify symlink mirror) with the reproducible 1-prompt DeepSeek/Claude/Gemini/GPT playbook.

## 2. Frozen Cross-Module Contracts & Decisions

### 2.1 `blender_build_assembly` Contract (`plugins/cairn-3d-studio`)

- **Security Invariants (Non-Negotiable)**:
  - `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` remains enforced; zero occurrences of `exec(`, `eval(`, `compile(`, `__import__`, `bpy.ops.script`, or `subprocess` in `blender-worker.py` and `assembly-presets.py`.
  - 8-IOC denylist (`assertNoBlenderIoc`) scans nested `parts[]` with recursion guards (`maxDepth=8`, `maxItems=8192`).
  - All output paths (`blendPath`, `glbPath`, optional `previewPath`) validated via `resolveSafeExportPath(realRoot, ...)` with strict extensions (`.blend`, `.glb`, `.png`).
  - **Post-expansion cap**: `totalExpandedParts <= 320` (preset + custom overrides + `mirrorX` clones), staying well below `MAX_SCENE_OBJECTS = 500`.
- **Enums & Bounds**:
  - `preset`: `"mecha_raijin" | "spider_kumo" | "scifi_drone"` (optional; required if `parts` empty).
  - `primitive`: `"box" | "cylinder" | "cone" | "sphere" | "torus" | "wedge"`.
  - `material`: `"armor_white_panel" | "armor_navy_stealth" | "gunmetal_brushed" | "gold_anodized" | "crimson_accent" | "emissive_cyan" | "emissive_magenta" | "emissive_amber"`.
  - `rigGroup`: `"pelvis" | "torso" | "head" | "arm_l" | "arm_r" | "leg_l" | "leg_r" | "wings" | "weapon_l" | "weapon_r"`.
  - `rot`: strictly **radians** (matching `blender_create_primitive.rotationEuler`), finite within `[-64, 64]`; `pos` within `[-1000, 1000]`; `scale` within `[1e-4, 1000]`; `bevel.width` clamped `[0, 0.25]`, `bevel.segments` integer `[1, 6]`.
- **PBR & Render Policy**:
  - Principled BSDF scalar `default_value`s guarantee fast clean `.glb` export (`export_cameras=False, export_lights=False`), while procedural `ShaderNodeTexNoise` + `ShaderNodeBump` adds micro-panel relief for `.blend` and EEVEE `.png`.
  - Preview engine defaults to `EEVEE` via `resolve_render_engine`, falling back cleanly to `WORKBENCH` / `CYCLES` only if EEVEE context init fails on headless CI.
- **Output Payload**: `{ ok: true, action: "build_assembly", blendPath, glbPath, previewPath, parts, verts, polys, tris, glbBytes, previewBytes, elapsedSec, iocClean: true }`.

### 2.2 Frozen `window.__cairnThreeDevTools` v2 Contract (`3d-studio.ts` <-> `threejs-devtools.ts`)

Both `core-studio` and `core-mcp` MUST implement this exact additive contract (100% backward-compatible with v1):

```ts
export interface QaAuditIssue {
  code: "BLANK_FRAME" | "LOW_EXPOSURE" | "HIGHLIGHT_CLIP" | "FRUSTUM_EDGE_CLIP" | "HUD_OVERLAP" | "GROUND_CLIP";
  severity: "error" | "warn";
  targetName: string;
  message: string;
  suggestedPatch?: Record<string, unknown>;
}

export interface QaAuditResult {
  ok: true;
  gpuRenderer: string;
  isSoftwareRenderer: boolean;
  canvasSize: [number, number];
  luminance: {
    meanLuma: number;
    p95: number;
    pctClippedGt245: number;
    isBlank: boolean;
    leftRightBalance: number;
  };
  nodes: Array<{
    uuid: string;
    name: string;
    ndcMin: [number, number];
    ndcMax: [number, number];
    minWorldY: number;
    edgeClipped: boolean;
    hudOverlap: boolean;
    groundClipped: boolean;
  }>;
  issues: QaAuditIssue[];
  passed: boolean;
}

export interface StudioActionParams {
  studioOp:
    | "set_layout"          // layout: "single" | "split-arena"
    | "load_scene_preset"   // preset: "default" | "urban-cyberpunk"
    | "load_glb_base64"     // glbBase64: string, label?: string, elapsedSec?: number
    | "deploy_battle"       // starts 6.0s semantic-rig combat timeline
    | "seek_timeline"       // timeSec: number (deterministic frame stepping)
    | "set_timers"          // leftSec?: number, rightSec?: number, leftLabel?: string, rightLabel?: string
    | "get_status";
  layout?: "single" | "split-arena";
  preset?: "default" | "urban-cyberpunk";
  glbBase64?: string;
  label?: string;
  elapsedSec?: number;
  timeSec?: number;
  leftSec?: number;
  rightSec?: number;
  leftLabel?: string;
  rightLabel?: string;
}

export interface RecorderContract {
  start(opts?: { fps?: number; maxDurationMs?: number; includeAudio?: boolean }): Promise<{ ok: boolean; mimeType: string; hasAudioTrack: boolean; error?: string }>;
  stop(): Promise<{ ok: boolean; mimeType: string; durationMs: number; bytes: number; hasAudioTrack: boolean; dataBase64?: string; error?: string }>;
  recordTimeline(opts?: { durationMs?: number; fps?: number; includeAudio?: boolean }): Promise<{ ok: boolean; mimeType: string; durationMs: number; bytes: number; hasAudioTrack: boolean; dataBase64?: string; error?: string }>;
  getStatus(): { recording: boolean; mimeType: string; elapsedMs: number; hasAudioTrack: boolean };
}
```

- **Global Exports**: `window.__cairnThreeDevTools` (canonical, extended with `qaAudit`, `studioAction`, `recorder`), plus aliases `window.__CAIRN_THREE_DEVTOOLS__` and `window.__cairn3d`.
- **CSP (`3d-studio.html`)**: Add `media-src 'self' blob:` while keeping `connect-src 'none'`, `object-src 'none'`, zero `preload-ui.cjs`, zero `UI_IPC`.
- **Surface Guard (`tools.ts`)**: ZERO substrings matching `FORBIDDEN_SURFACE` (`/(strict|open|opt-in|bypass|disable|force|EGO_SECURITY)/i`) anywhere in `tools.ts` tool names/descriptions/schemas.

## 3. Quantitative Redlines & Regression Matrix

| Gate | Target Threshold | Verification Command | Status |
| :--- | :--- | :--- | :--- |
| G1: Blender Assembly Security | `0` forbidden Python calls; `100%` IOC/path-guard/cap rejection; `arbitraryScriptDisabled=true` | `node --test plugins/cairn-3d-studio/test/*.test.mjs` | `UNVERIFIED` |
| G2: Blender Live Preset Build | All 3 presets emit `80 <= parts <= 210`, valid `.blend`/`.glb`/`.png` `< 60s`, `rigGroup` intact | Real Blender 3.6.5 integration test | `UNVERIFIED` |
| G3: Cairn Shell Studio Build & Unit | `cairn-shell` builds cleanly; `parseGlbBytes` round-trips `buildGlbBytes` & Blender GLB; `idleDrawDelta === 0` | `npm --prefix package/cairn-shell test` | `UNVERIFIED` |
| G4: Cairn MCP Surface & Unit | `assertSafeToolSurface` `0` violations; `qa_audit`/`studio_action`/`record_video` unit + readonly guard pass | `npm --prefix package/cairn test` | `UNVERIFIED` |
| G5: Real-Browser E2E + Live DeepSeek Test | Real Chromium GPU run on `cairn://3d`: Blender assembly -> split arena -> `qa_audit` pass -> deploy & battle -> in-browser `record_video` `.webm`/`.mp4` (`bytes > 1024`, `hasAudioTrack: true`); live DeepSeek prompt driving Cairn MCP tools end-to-end | Dedicated E2E + Live DeepSeek harness | `UNVERIFIED` |
| G6: Anti-Slop & Git Hygiene | `unslop_scan.py --range main...HEAD` `0` blockers; `git diff --check` clean | `unslop_scan.py` + `git diff --check` | `UNVERIFIED` |
