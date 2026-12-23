# Cairn Task Priority & Scheduling Matrix (`v1.8.0+` -> `v2.0.0` -> `v2.1.0`)

> Canonical execution queue, dependency DAG, Micro-PR ownership, and verification redlines for Cairn after `main @ 6822270` (`v1.8.0+` native `cairn-shell` + P0 hardening).
>
> Companion architectural roadmap: [`roadmap-linux-agent-browser.md`](./roadmap-linux-agent-browser.md).

**Baseline:** `feat/v2.1-threejs-studio-cdp-mcp` (`v2.1.0`) | **Last updated:** 2026-12-08 | **Execution rule:** Branch from `main`, Micro-PRs (`<= 3` source files + tests), merge via `--no-ff` only after mechanical gates pass.

---

## 1. Verified Baseline & Triggering Evidence

| Signal | Verified State (`main @ 6822270`) | Source / Audit Basis |
| --- | --- | --- |
| **Runtime & Shell** | `cairn-browser` `1.8.0` (`1` runtime dep: `acorn`); native `cairn-shell` `1.8.0` on Castlabs Electron `v45.5.0+wvcus` (Chromium `156.0.8078.109`, Node `24.22.3`); `--engine=chrome` / `CAIRN_SHELL=chrome` instant rollback | `package/cairn/package.json`, `package/cairn-shell/package.json`, `docs/rfc-v1.9-native-shell.md` |
| **Packaging & Memory** | `.deb` slimmed to `126M` (`382,408 KB`); multi-window isolation + `--process-per-site` coalescing (`+0` renderers/window, `-51.5%` `Private_Dirty`, `-22.1%` PSS); `cd / && cairn doctor --json` -> `19 ok, 1 warn, 0 fail`, `0` lingering procs | PR #14 (`8d3661d`), `docs/rfc-v1.9-native-shell.md` Sec 6–7 |
| **External Agent E2E** | OpenCode (`deepseek-v4.1-flash-free`): `14/14` in `96.3s`; Kimi (`deepseek-v4.1-flash-1017`): `14/14` core, `15/16` extended (`71.2s` turn, `90.9%` prompt cache hit) | PR #15 (`6822270`), `README.md` Table 5 |
| **Open Findings Driving Queue** | 1. **Tier-2 `snapshot-ax.ts` `opacity < 0.05` leak (`1/3` covert injection failed in Kimi E2E)** (`layout-2d.ts`, `fast-http-engine.ts`, `worker-spa-dom.ts` already filter `< 0.05`, `snapshot-ax.ts` has `0` opacity checks)<br/>2. **SDK/CLI ergonomics friction**: `task.finish({})` requires an argument (`task.close` undefined), `waitForFunction(fn, undefined, opts)` requires explicit `undefined`, `doctor --json` nests `mode=native` inside `shell-runtime` + logs `1 warn` (`host` on-demand)<br/>3. **SSOT doc drift**: `AGENTS.md` L28 states `12` MCP tools vs actual `17` (`tools.ts`); `docs/rfc-v1.9-native-shell.md` Sec 3 lists stale `img-src ... http:`, omits `TabSummary.windowId`/`ShellState.windowId`/`OverlayKind "history"`/`onFocusOmnibox` | Kimi E2E audit (`README.md` Table 5), source grep (`snapshot-ax.ts`), `AGENTS.md` L28, `docs/rfc-v1.9-native-shell.md` Sec 3 vs Sec 6 & `package/cairn-shell/src/main/types.ts` |

---

## 2. Master Priority & Scheduling Matrix (`P0`–`P2`)

| ID | Priority | Track | Deliverable & Scope | Target Files / Boundary | Effort | ROI | Risk | Depends On | Rollback / Opt-Out | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`P0-1`** | **P0** | Security / Anti-Injection | **`fix/tier2-ax-opacity-filter`**: Filter invisible/near-transparent nodes (`effectiveOpacity < 0.05`, including ancestor opacity propagation) in Tier-2 AXTree snapshot via **single batched CDP check** (never per-node IPC loops), while preserving genuinely transparent interactive `<input>`/`<button>` controls where applicable | `package/cairn/src/linux/snapshot-ax.ts` (+ unit/E2E regression test) | S (1–2d) | **Critical** | Medium (over-filtering transparent overlays vs leak bypass) | None | `EGO_SNAPSHOT_OPACITY_FILTER=0` / revert PR | `VERIFIED` |
| **`P0-2`** | **P0** | SDK / CLI Ergonomics | **`fix/sdk-cli-agent-ergonomics`**: `task.finish(opts = {})` default arg; safe 2-arg `waitForFunction(fn, opts)` (`fn.length === 0` + known wait-opt keys only); top-level `shellMode` + `summary` in `cairn doctor --json` and clearer `on-demand host` warn text | `package/cairn/src/page-model.ts`, `package/cairn/src/public-api-schema.ts`, `package/cairn/src/linux/doctor.ts` (+ SDK/doctor tests) | S (1–2d) | **High** | Low (pure additive backward-compat) | None | Revert isolated PR | `VERIFIED` |
| **`P0-3`** | **P0** | SSOT Docs Alignment | Align `AGENTS.md` (`12` -> `17` MCP tools matching `docs/mcp.md` & `tools.ts`) and `docs/rfc-v1.9-native-shell.md` Sec 3 (`img-src`, `TabSummary.windowId`, `ShellState.windowId`, `"history"`, `"omnibox"`, `onFocusOmnibox`) | `AGENTS.md`, `docs/rfc-v1.9-native-shell.md` | XS (<1d) | Medium | Zero | None | Git revert | `VERIFIED` |
| **`P0-4`** | **P0** | Native Shell / OAuth Hotfix | **`fix/oauth-wrapped-url-paste`**: Unwrap terminal multi-line (`[\r\n]` + indent) and space-padded (`[ \t]{2,}` / authority spaces) `https?://` URLs in `#omnibox-input` `paste` handler and `normalizeNavigationInput()`, fixing Google OAuth `Error 401: invalid_client` caused by embedded continuation spaces in `client_id` | `package/cairn-shell/src/main/types.ts`, `package/cairn-shell/src/ui/shared.ts`, `package/cairn-shell/src/ui/topbar.ts` (+ main/UI tests) | XS (<1d) | **Critical** | Low (`https?://` only; preserves query single spaces, `file://`, search queries) | None | Git revert | `VERIFIED` |
| **`P1-1`** | **P1** | Native Shell UX | **Session Restore (`shared`/`profile` spaces only)**: persist/restore open windows & tabs in `persistence.ts` aligned with `space-store.ts`; **NEVER** persist `ephemeral` spaces; lazy/discarded load for inactive tabs | `package/cairn-shell/src/main/persistence.ts`, `package/cairn-shell/src/main/tab-views.ts`, `package/cairn-shell/src/main/window-manager.ts`, `package/cairn-shell/src/main/shell-app.ts` (+ shell tests) | M (3–5d) | **High** | Medium (`ephemeral` privacy leak or startup burst regression) | `P0-3` (RFC boundary sync) | `CAIRN_SESSION_RESTORE=0` | `VERIFIED` |
| **`P1-2`** | **P1** | Native Shell UX | **Omnibox Autocomplete**: dropdown suggestions in `topbar.ts` + `overlayView` reusing frozen `window.cairnShell.getHistory`/`getBookmarks` (zero new IPC channels, zero extra npm deps) | `package/cairn-shell/src/ui/omnibox-rank.ts`, `package/cairn-shell/src/ui/topbar.ts`, `package/cairn-shell/src/ui/overlay.ts`, `package/cairn-shell/src/ui/shared.css` (+ UI tests) | S–M (2–4d) | **High** | Low (pure UI over existing preload APIs) | None (`P0-3` recommended) | Guarded by existing omnibox input path | `VERIFIED` |
| **`P1-3`** | **P1** | Release & Ecosystem | **`v1.9.0` Lockstep Release & 7-Locale README Sync**: bump `package/cairn`, `package/cairn-shell`, `package/cairn-compat`, `docs/assets/*.svg`, `CHANGELOG.md`, `README.md`, `README.zh-CN.md`, and `README.{es,fr,it,ja,ko,pt,ru}.md` (`7` locales) + verify `cairn_1.9.0_amd64.deb` + shell quit/persistence hardening | `package/*/package.json`, `docs/assets/*.svg`, `CHANGELOG.md`, `README*.md` (`9` locales) | S–M (2–3d) | Medium | Low (mechanical lockstep check) | `P0-1`, `P0-2`, `P0-3`, `P0-4`, `P1-1`, `P1-2` | Keep `v1.8.0` release tag intact | `VERIFIED` |
| **`P2-1`** | **P2** | AI Shell Surface | **AI Cockpit Collapsible Sidebar**: internal panel (`cairn-ui://shell/cockpit.html` in `cairn-internal-ui`, `connect-src 'none'`) talking via loopback-only main-process bridge to `CAIRN_COCKPIT_ENDPOINT` or offline command mode; strictly decoupled with **0** LLM deps | `package/cairn-shell/src/main/{cockpit-bridge.ts,security.ts,types.ts,preload-ui.ts,window-manager.ts,tab-views.ts,shell-app.ts}`, `package/cairn-shell/src/ui/{cockpit.*,topbar.*}` | M–L (1–2w) | Medium | Medium (CSP / origin / token leakage boundary) | `P1-3` | Disabled unless sidebar toggled; `CAIRN_SHELL=chrome` unaffected | `VERIFIED` |
| **`P2-2`** | **P2** | Desktop Lifecycle | **Optional Keep-Alive / System Tray**: opt-in `CAIRN_KEEP_ALIVE=1` tray icon (`default = OFF`, hard-disabled under `CAIRN_SHELL_SOCK` or headless) preserving `0` lingering processes contract | `package/cairn-shell/src/main/{tray.ts,tray.test.mjs,tab-views.ts,shell-app.ts}`, `package/cairn-shell/scripts/build.mjs` | S–M (2–3d) | Medium | Medium (violating `0` lingering procs contract if default-on) | `P1-1` | Default **OFF** (`CAIRN_KEEP_ALIVE=0` / unset) | `VERIFIED` |
| **`P2-4`** | **P2** | Optional External Plugin | **`plugins/cairn-3d-studio`**: standalone zero-dep companion plugin pairing pure-JS parametric/BSP CSG modeling + `.glb`/`.stl`/`.obj` export + optional Forma/Blender CLI adapter + 7-tool stdio MCP server with sandboxed loopback WebGL2/Three.js preview (`http://127.0.0.1:<port>`) | `plugins/cairn-3d-studio/` (outside `package/cairn`, outside `package/cairn-shell`, outside `cairn-ext-v1`) | M (1–2w) | Medium–High (for 3D authoring & interactive verification) | Medium (sandbox/WebGL GPU boundary & process cleanup) | `P1-3` (and Decision #3) | Standalone optional plugin — uninstalling leaves Cairn 100% untouched | `VERIFIED` |
| **`P2-3`** | **P2** | Micro-Perf | Cold-start (`~1341 ms`, `9` procs) & shared framebuffer (`~34 MiB/win` PSS) micro-tuning | Electron shell startup flags | M–L | Low | High (Chromium flag fragility) | Triggered only if bottleneck recurs | Revert flags | `DEFERRED` |
| **`v2.0-Perf`** | **P1/P2** | Perf & Hardening | **`v2.0.0` Perf Overhaul & Blind-Audit Hardening**: `3d-studio` revision caches (`69,001x` inspect / `26,519x` OBJ / `2,224x` STL / `1,805x` GLB) + AABB CSG (`26.2x`) + `ETag`/`304` (`43.2x` JSON) + `idleDrawDelta=0`; `cairn-shell` omnibox 2-char index (`1,244x`) + blind-audit SSRF/IPC/abort fixes; `cairn` injection prefilter (`2.7x` / `47.5x` heap) + snapshot (`5.1x`) + `layout-2d` (`2.3x`) + `LinuxHost` `ENOTEMPTY` close drain + property fuzzers | `plugins/cairn-3d-studio/**`, `package/cairn-shell/**`, `package/cairn/**`, `docs/rfc-v2.0-perf-hardening-release.md` | M (2–4d) | **Critical** | Low (paired `bench_v2_perf.mjs` + property tests) | `P2-1`, `P2-2`, `P2-4` | Revert isolated PRs; core deps locked at `1` (`acorn`) | `VERIFIED` |
| **`v2.1-3D`** | **P1** | 3D & Browser Toolchain | **`v2.1.0` Deterministic 3D & Browser Productivity Toolchain**: `threejs_devtools` native CDP MCP (`17 -> 18` tools) + `CausalPlaybookStoreV2` blind-audit hardening (`15.71x` amortized speedup); offline zero-CDN `cairn://3d` WebGL2 PBR 3D Studio tab (`idleDrawDelta === 0`) + AI Cockpit launcher; 13 Three.js r186 skills + `cairn-3d-toolchain`; clean-room MIT process-isolated Blender bridge (`7 -> 14` tools, `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed, 8-IOC StealC v2 guard) | `package/cairn/src/mcp/**`, `package/cairn/src/engine/causal-playbook-store.ts`, `package/cairn-shell/src/studio/**`, `skills/threejs-*`, `skills/cairn-3d-toolchain`, `plugins/cairn-3d-studio/**`, `docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md` | M (2–4d) | **Critical** | Low (unit + live CDP `VISUAL_PASS` + blind-audit gates) | `v2.0-Perf` | `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1`; core deps locked at `1` (`acorn`) | `VERIFIED` |
| **`v2.2-G1`** | **P0** | Anti-Drift Locators | **Semantic Ref v2 Unique-Only Rebinding (`google/ui-verifier` cleanroom)**: decompose target into role, accessible name, state, interactivity, stable ancestor, and local context; rebind **only** on unique match (ambiguous returns candidates, `0` wrong clicks, `0` visible DOM mutation) | `package/cairn/src/linux/stale-heal.ts`, `package/cairn/src/refs/semantic-match.ts`, `package/cairn/tests/semantic-ref-v2.test.mjs` | S–M (2–4d) | **Critical** | Low (pure deterministic matcher, `0` new deps) | `v2.1-3D` | Feature-flagged fallback to v1 role+name matcher; `0` page DOM writes | `PLANNED` |
| **`v2.2-G2`** | **P0** | 3D / Worker Safety | **`cairn://3d` & `worker/preflight` Data-Only IR + `strict` Resource Budgets (`Three-Live` + `AetherUX` cleanroom)**: restrict `cairn://3d` and `threejs_devtools` to data-only scene summaries with `strict` caps (nodes, vertices, textures, depth, output bytes, timeout), explicit `rasterReason`/`viewFailure` degradation receipts + `has(capability)` probe, odd-resolution (`641x401`) non-blank contract test, and AST unidirectional JS layering guard; `acorn` syntax preflight + host capability allowlist rejecting unknown nodes/callbacks/dynamic eval (`node:vm` explicitly untrusted -> fallback to read-only static inspection; never hook Three.js private `_getShadowNodes`) | `package/cairn/src/worker/preflight.ts`, `package/cairn/src/mcp/threejs-devtools.ts`, `package/cairn-shell/src/studio/**`, `package/cairn/tests/worker-preflight.test.mjs` | M (3–5d) | **High** | Low–Medium (budget calibration without breaking valid 3D Studio) | `v2.1-3D` | `strict` is default-deny for untrusted content; core deps strictly `1` (`acorn`) | `PLANNED` |
| **`v2.2-G3`** | **P1** | Eval & Linux Isolation | **3-Arm Playbook Blind Eval & Linux OS Isolation Hardening (`secure-cua` + `Skill Reach` + `nsjail`/`SAPI` pattern)**: 3-arm eval (full context / restricted obs / no-query) measuring mis-trigger, injection impact & tokens/success; host/parser privilege separation & OS resource budgets with **0** new mandatory system installs and **0** CAPTCHA bypass | `package/cairn/eval/playbook-replay-3arm.mjs`, `package/cairn/src/linux/isolation-budget.ts`, `package/cairn/tests/eval-3arm.test.mjs` | M (3–5d) | **High** | Low (offline eval harness + additive OS budget guard) | `v2.2-G1`, `v2.2-G2` | Eval-only + additive rlimit guards; `CAIRN_SHELL=chrome` unaffected | `PLANNED` |
| **`v2.2-H1`** | **P2** | 3D Studio / Formo3D Viewer | **Foot-Leg Detail Viewer & 7-Slider Debug End (Formo3D `WP-HUM-FOOT-R3` downstream)**: in the optional `plugins/cairn-3d-studio` WebGL2 viewer, add gated Separable SSS with a depth + normal + region-ID triple guard against cross-toe colour bleeding, a dark-plinth contact shadow, and a `7`-slider debug panel; read-only consumer of Formo3D exports, `acorn` stays the single runtime dependency | `plugins/cairn-3d-studio/**` (viewer shader + panel + tests) | M (5–7d) | Medium | Low (optional plugin, data-only input per `v2.2-G2` caps) | `v2.2-G2`; Formo3D `WP-HUM-FOOT-R1` grey-mesh pass (`>= 65/100`) | Plugin-only; core `package/cairn` unchanged | `PLANNED` (`NOT_SCHEDULED` until the Formo3D gate passes) |

---

## 3. Execution Waves, Dependencies & Parallelism Plan

Strict concurrency discipline: parallel branches **must** own disjoint file sets and merge via clean `--no-ff` commits only after targeted tests pass.

```text
Wave 1 (Immediate, Parallel OK)
  ├── [Branch A] P0-1: fix/tier2-ax-opacity-filter       (package/cairn/src/linux/snapshot-ax.ts)
  └── [Branch B] P0-2: fix/sdk-cli-agent-ergonomics      (package/cairn/src/linux/sdk/* + doctor.ts)
          │
          ▼
Wave 2 (Docs + Cairn-Shell UX, Parallel OK across disjoint dirs)
  ├── [Branch C] P0-3: docs/ssot-contract-alignment      (AGENTS.md + docs/rfc-v1.9-native-shell.md)
  ├── [Branch D] P1-1: feat/shell-session-restore        (package/cairn-shell/src/main/persistence.ts, window-manager.ts)
  └── [Branch E] P1-2: feat/shell-omnibox-autocomplete   (package/cairn-shell/src/ui/topbar.ts, overlay)
          │
          ▼
Wave 3 (Integration & Release Lockstep)
  └── [Branch F] P1-3: chore/release-v1.9.0-and-i18n     (manifests, build-deb.sh, 7 locale READMEs, CI .deb verify)
          │
          ▼
Wave 4 (Completed & VERIFIED)
  ├── P2-1: AI Cockpit Sidebar (cairn-internal-ui + loopback bridge, VERIFIED)
  ├── P2-2: Optional Tray / CAIRN_KEEP_ALIVE=1 (default OFF, VERIFIED)
  └── P2-4: Optional plugins/cairn-3d-studio (pure-JS BSP CSG + WebGL2 + 7-tool MCP, VERIFIED)
          │
          ▼
Wave 5 (Completed & VERIFIED — v2.0.0 Lockstep Release)
  └── v2.0-Perf + Hardening: 3d-studio (69,001x inspect, 26.2x CSG, idleDrawDelta=0) + shell (1,244x omnibox, blind-audit fixes) + core (47.5x injection heap, 5.1x snapshot, ENOTEMPTY fix) + v2.0.0 lockstep
          │
          ▼
Wave 6 (Completed & VERIFIED — v2.1.0 Lockstep Release)
  └── v2.1-3D: threejs_devtools CDP MCP (18 tools) + CausalPlaybookStoreV2 hardening + cairn://3d WebGL2 Studio + 14 skills + MIT Blender bridge (14 tools, 8-IOC guard) + v2.1.0 lockstep
          │
          ▼
Wave 7 (PLANNED — v2.2.0-next, Google Org + GNM Joint Forensic Audit, 2026-12-20)
  ├── v2.2-G1 [P0]: Semantic Ref v2 Unique-Only Rebinding (google/ui-verifier cleanroom, 0 wrong clicks, 0 visible DOM mutation)
  ├── v2.2-G2 [P0]: cairn://3d & worker/preflight Data-Only IR + strict Resource Budgets (Three-Live + AetherUX cleanroom; node:vm untrusted)
  ├── v2.2-G3 [P1]: 3-Arm Playbook Blind Eval & Linux OS Isolation Hardening (secure-cua + Skill Reach + nsjail/SAPI pattern, 0 new mandatory installs)
  └── v2.2-H1 [P2]: Foot-Leg Detail Viewer & 7-Slider Debug End (plugins/cairn-3d-studio only; waits on Formo3D WP-HUM-FOOT-R1 grey-mesh pass)
  (Explicitly Rejected: Three-Live Rust Boa VM, AetherUX Rust runtime, Artemis, Sommelier-RS, zx, closure-compiler; core deps locked at 1: acorn; 0 CAPTCHA bypass)
  (Deferred: P2-3 cold-start & framebuffer micro-tuning)
```

---

## 4. Architecture Boundary for `P2-4`: `plugins/cairn-3d-studio` (Three.js + ~1.8 MB 3D Engine)

Because recent ~1.8 MB Rust/WASM CSG tools (such as **Forma**, ~1.7–1.8 MB native / ~0.8–0.99 MB WASM, `.glb`/`.stl`/`.obj` export) differ fundamentally from full Blender (`bpy`/Cycles/EEVEE), and Three.js excels at live WebGL2/WebGPU visualization inside Chromium:

| Layer | Choice | Hard Isolation Rule |
| --- | --- | --- |
| **Core NPM Package (`package/cairn`)** | **Zero edits / zero new deps** | Strictly preserve `dependencies: {"acorn": "^8.19.0"}` (`1` runtime dep) and headless agent footprint. |
| **Desktop `.deb` (`package/cairn-shell`)** | **Reuse existing Chromium `WebContentsView` + WebGL2/WebGPU** | Zero `.deb` size inflation beyond the verified `126M` baseline. |
| **Kernel SPI (`cairn-ext-v1`)** | **Do NOT use `cairn-ext-v1`** | `docs/external-proc-protocol.md` governs *browser DOM/nav kernels* (`navigate`, `snapshot`, `act`), not CAD/3D mesh authoring. |
| **Plugin Runtime (`plugins/cairn-3d-studio`)** | **Two decoupled local modules:**<br/>1. MCP + headless ~1.8 MB Rust/WASM CSG builder -> writes/validates `.glb`/`.stl`/`.obj` + manifest in workspace temp/output dir;<br/>2. Local sandboxed `http://127.0.0.1:<port>` Three.js viewer opened in Cairn (`--engine=cairn-shell` / `navigate` / `screenshot`) for multi-angle visual & `pendingLoads===0` QA. | Bound strictly to `127.0.0.1`, explicit port/process teardown on exit (`0` lingering procs), CSP locked to `self`/`blob:` assets, zero privilege escalation to `cairn-ui://shell/`. |

---

## 5. Non-Negotiable Invariants & Mechanical Verification Gates

Every Micro-PR must pass before `--no-ff` merge to `main`:

1. **Zero-Dependency Core Invariant**: `package/cairn/package.json` stays `{"acorn": "^8.19.0"}` (`<= 1` runtime dependency).
2. **Rollback & Compatibility Invariant**: `CAIRN_SHELL=chrome` / `--engine=chrome` remains intact; MCP stays additive on the 17-tool contract (`docs/mcp.md`); `0` lingering OS processes or stray `/tmp/cairn*` files after normal shutdown (`cairn doctor --json` = `0 fail`).
3. **Wave-Specific Quantitative Gates**:
   - **`P0-1` (`snapshot-ax.ts`)**: `0/3` covert leaks on Kimi adversarial suite (`opacity:0.001`, `opacity:0`, inherited parent `opacity:0.01`); genuine transparent interactive `<input>` controls remain actionable; batched CDP overhead `<= +5 ms` median and `<= +10 ms` p99 on fixture suite.
   - **`P0-2` (`sdk` + `doctor`)**: zero-arg `task.finish()` succeeds; 2-arg `waitForFunction(fn, { timeout })` works while 3-arg `waitForFunction(fn, arg, opts)` preserves full compatibility; `doctor --json` exposes top-level `shellMode` + `summary` and full `npm test` + `npm run typecheck` pass.
   - **`P1-1` (`persistence.ts`)**: `0` URLs/tabs from `ephemeral` spaces written to disk across restarts; restored inactive tabs stay lazy/discarded so PSS matches clean window budget.
   - **`P1-3` (`v1.9.0`)**: `skills/ego-browser/scripts/build-deb.sh` produces valid `.deb`, `cd / && cairn doctor --json` shows `0 fail`, and E2E headless verification passes.

---

## 6. Open Design Decisions Requiring Sign-Off Before Execution

| # | Track | Question | Recommended Default |
| --- | --- | --- | --- |
| **1** | `P0-2` | Keep `task.close()` undocumented compatibility alias alongside `task.finish(opts = {})`, or standardize strictly on optional `opts = {}`? | Keep `task.finish(opts = {})` canonical; decide whether to add deprecated `task.close()` shim |
| **2** | `P0-1` | Unified single batched CDP style query covering `opacity < 0.05` + `visibility: hidden` + `display: none`, and main-frame vs OOPIF `iframe` scope in Wave 1? | Single batched pass (`opacity < 0.05` + ancestor propagation + interactive `<input>` guard) across accessible frames with `<= +5 ms` p50 gate |
| **3** | `P2-4` | Ship `plugins/cairn-3d-studio` as a standalone optional companion plugin repo/dir with its own MCP server, or integrated opt-in Cairn plugin command (`cairn plugin 3d-studio`)? | **RESOLVED (2026-12-08):** Standalone optional companion directory `plugins/cairn-3d-studio/` (zero coupling to `package/cairn`, `package/cairn-shell`, `.deb`, and `cairn-ext-v1`; see [`rfc-v2.0-wave4-cockpit-tray-3d-studio.md`](./rfc-v2.0-wave4-cockpit-tray-3d-studio.md)) |

---

## 7. Ultrafast-Embodied Audit Queue Sync (`2026-12-22`, Host + Dot Astra 6.3)

| ID | Priority | Disposition | Scope & Quantitative Gate | Redlines |
| --- | --- | --- | --- | --- |
| **`v2.2-U1`** | `P1` | `ABSORB_DESIGN` | Cancellable on-demand screenshot/visual preprocessing and stable-input caching (eliminating unconsumed prefix work akin to Molmo 4/24 waste). Measure unconsumed preprocess ratio and P95 capture latency on replay trace before merge. | `<= 1` runtime dep (`acorn`), zero CUDA, zero visible DOM mutation, zero code import from `ultrafast-embodied`. |
| **`v2.2-U2`** | `P2` | `DEFERRED_HIGH_IMPACT` | Do not abandon: reserve evaluation track for local small-model browser-agent persistent runtime & KV/conditioning reuse once edge GPU resources are budgeted. | No GPU purchase now; keep Cairn core browser decoupled from model runtimes. |
