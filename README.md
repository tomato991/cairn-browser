<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.1.0 Luminous Obsidian Architecture" width="100%" />

# Cairn

**A Linux-native tri-tier agent browser & Chrome/CDP host for autonomous AI workflows.**

Cairn routes agent web workloads across zero-Chrome HTTP/DOM, isolated Worker-SPA (`process` or opt-in `thread` + `CoW fork()` + `HostWriteBarrier`), and persistent real Chrome/Firefox kernels — adding elastic multi-profile Spaces, PSL-scoped `AES-256-GCM` session teleportation (`--domain`), demonstration-to-playbook compilation (`cairn record`), cron-scheduled Space automation (`cairn schedule`), sanitized BM25+ offline snapshot memory (`cairn archive`), hardened artifact export (`cairn export`), a Layer 0 cross-agent security router, anti-drift refs, an offline `cairn://3d` WebGL2 PBR studio, and an 18-tool MCP server (`threejs_devtools` included) with strictly **1 runtime dependency (`acorn`)**.

[![Version v3.1.0](https://img.shields.io/badge/version-v3.1.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Matrix 5/5 4B | 6/6 Covert](https://img.shields.io/badge/matrix_bench-5%2F5_4B_%7C_6%2F6_Covert-34D399?style=flat-square&labelColor=0B0F19)](#cross-competitor-matrix--verified-benchmarks)
[![MCP 18 Tools](https://img.shields.io/badge/MCP-18_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Runtime Deps: 1 (acorn)](https://img.shields.io/badge/runtime_deps-1_(acorn)-2DD4BF?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![Apache-2.0 License](https://img.shields.io/badge/license-Apache--2.0-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Português](README.pt.md) | [Español](README.es.md) | [Français](README.fr.md) | [Italiano](README.it.md) | [Русский](README.ru.md)

[Value Matrix](#at-a-glance-value-matrix)
· [When to Choose](#when-to-choose-cairn-10-second-guide)
· [Cross-Competitor Matrix](#cross-competitor-matrix--verified-benchmarks)
· [Trade-Offs vs CUA](#architectural-trade-offs-domkernel-runtime-vs-screenshot-computer-use--standard-wrappers)
· [Quick Start & `v3.1.0` Workflows](#quick-start-v300-workflows-teleport-router--mcp-wiring)
· [Community Playbooks](#real-world-community-playbooks-ego-lite-ecosystem---cairn-v300-upgrades)
· [Tri-Tier Engine](#tri-tier-adaptive-engine-cow-fork--cross-agent-router)
· [Agent-OS](#agent-os--self-healing-causal-playbooks)
· [Themes & Security](#command-deck-6-studio-themes--host-enforced-security-model)
· [Feature Map](#feature--source-map)
· [Reference](#reference-compatibility--provenance)

</div>

---

## At-a-Glance Value Matrix

Cairn is a persistent Linux host and multi-kernel browser runtime that manages real browser processes, isolates concurrent agents inside elastic `Profile x Space` workspaces, keeps sessions alive across script invocations, and enforces host-side security policies outside the LLM prompt.

| Pillar | What It Delivers in `v3.1.0` | Headline Evidence (`v3.1.0` Matrix & `v2.0.0`–`v3.1.0` Benchmarks/Capabilities) |
| :--- | :--- | :--- |
| **Native `cairn-shell`, AI Cockpit & `cairn://3d` Studio** | Castlabs Electron `BaseWindow + WebContentsView` desktop shell (`0` runtime deps), AI Cockpit Sidebar (`Ctrl+Shift+A` / topbar pill, zero-trust loopback LLM bridge, Obsidian/Paper themes, monotonic request gating, 200-message ring cap, one-click `3D Studio` launcher), offline zero-CDN `cairn://3d` WebGL2 PBR 3D Studio tab (`window.__cairnThreeDevTools` v1, demand-driven `idleDrawDelta === 0`, GLB/OBJ/STL export, zero `preload-ui.cjs` / `UI_IPC`), opt-in System Tray (`--tray` / `CAIRN_TRAY=1`), per-window `windowId` scoping, lazy session restore (`shared`/`profile` only), and indexed omnibox autocomplete. | `.deb` slimmed `-21.19%` (`126M`); Omnibox (`2,500` items x `300` keystrokes): `499.0 ms -> 0.40 ms` (**`1,244x`** faster, `32.2x` lower heap; cold selective `~335x`); `cairn://3d` verified `idleDrawDelta === 0`; **`77`** shell tests PASS (`v2.0.0`); `0` background processes on last-window close. |
| **Tri-Tier Adaptive Kernels & Tier-1 Speedup** | Routes static/SSR pages to zero-Chrome `FastHttpDomEngine`, reactive SPAs to `WorkerSpaEngine` (`process` default or opt-in `isolationMode: "thread"`) with causal zero-idle quiescence fast-settle & accelerated `layout-2d`, and full-fidelity flows via `PortableSessionBundle` to `ChromeCdpEngine`, `RemoteCdpEngine`, `FirefoxBiDiEngine`, or `ExternalProcEngine`. | `0.99 ms` Tier-0 warm `p50` (**`551.11x`** warm / **`251.91x`** cold vs Chromium; sub-millisecond, no JS/layout); `66.47 ms` Tier-1 Process warm `p50` (**`8.49x`** cold, `c8` `145.82 ms`); opt-in Tier-1 Thread `58.90 ms` cold (**`9.65x`**), `154.76 MB` single-process RSS (`288.53 MB` `c8` RSS, **`2.46x`** lower, `v3.1.0` Matrix); `vueVirtualScroll` **`9.27x`** (`4.718 ms`), `computeLayout2d` **`2.3x`** faster (`v2.0.0`). |
| **Elastic Spaces, Scoped Teleport & Anti-Drift** | RAM-aware elastic `Profile x Space` isolation (`16`–`128` tabs), `AES-256-GCM` `cairn teleport` with PSL-guarded `--domain` slicing & `__Host-` non-downgrade, and monotonic `snapshotEpoch` + frame-origin anti-drift refs. | `25`-space matrix (`p50=0.0076 ms`); **`4/4`** `__Host-` attacks (`p50=3.232 ms`) & **`4/4`** drift/opaque-origin attacks blocked (`p50=0.2126 ms`); seeded PSL property proofs. |
| **Record, Schedule, Archive, Export, `@cairn/3d-studio` & Blender Bridge** | Demonstration-to-playbook compiler (`cairn record`), Space-isolated Vixie Cron scheduler (`cairn schedule`) with `barrier-commit` & `maxSteps` breaker, covert-sanitized BM25+ memory (`cairn archive`), CSP/RFC-4180 exporter (`cairn export`), standalone zero-dep `@cairn/3d-studio` (`plugins/cairn-3d-studio`, pure-JS CSG, GLB/STL/OBJ, `7 -> 14` typed tools incl. clean-room MIT process-isolated Blender bridge, strictly excluded from `.deb`), plus 13 Three.js r186 skills + `cairn-3d-toolchain`. | CoW `fork()` `p50=0.97 ms` (`0` origin misfires); **`0.61 ms`** warm playbook replay (`19.86x` warm speedup, `19.98 ms` 401 auto-heal, `87.96%` tokens saved); 3D Studio revision cache **`1,805x–69,001x`** faster & **`18,766x–49,429x`** lower per-op heap; uncached CSG `509.7 -> 19.4 ms` (**`26.2x`**), uncached OBJ `179.5 -> 26.8 ms` (**`6.7x`**), `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed & `8/8` StealC v2 IOCs blocked. |
| **Core Hardening, CDP 3D DevTools & Router Guard** | Native CDP `threejs_devtools` MCP tool (`17 -> 18` tools, 7 structured actions), `CausalPlaybookStoreV2` hardening, `ENOTEMPTY` CI flake eliminated (`20/20`), `buildSnapshotResult` / `matchPromptInjections` hot-path acceleration, Tier-2 AXTree `opacity < 0.05` covert-injection filter, `cairn router` Layer 0 guard, host-resolved `cred://` handles, multi-encoding egress redaction, and WebRTC UDP blocking. | `buildSnapshotResult` `55.1 -> 10.9 ms` (**`5.1x`**); `matchPromptInjections` **`2.7x`** faster & **`47.5x`** lower heap; **`6/6 (100%)`** covert gate; **`8/8 (100%)`** router blocks (`0/2` FP); `v2.0.0` baseline **`1,552+`** core + **`77`** shell + **`16`** 3D Studio + **`40`** plugin tests PASS; `1` runtime dep (`acorn`). |

### When to Choose Cairn (10-Second Guide)

> Ready to try it now? Jump to [Quick Start, `v3.1.0` Workflows & MCP Wiring](#quick-start-v300-workflows-teleport-router--mcp-wiring) (under 60 seconds on Linux `x86_64` with Node 22+ and Chrome).

| If your workload needs… | Best Fit | Why |
| :--- | :--- | :--- |
| **Autonomous engineering agents, 3D WebGL/Blender toolchains, CI/Linux servers, zero-trust scoped sessions, scheduled tasks, or offline BM25+ archive memory** | **Cairn `v3.1.0`** | Native `cairn-shell` + AI Cockpit Sidebar (`Ctrl+Shift+A`) + offline `cairn://3d` WebGL2 PBR studio + `threejs_devtools` CDP MCP (`18` tools) + `13` Three.js r186 skills + `cairn-3d-toolchain` + `c8` isolated `Profile x Space` (`50.86 ops/s`), `6/6` covert gate + Tier-2 `opacity < 0.05` filter, PSL-scoped `AES-256-GCM` teleport, `cairn record`/`schedule`/`archive`/`export`, Tier-0 `0.99 ms` warm nav + CoW `fork()` (`0.97 ms`) + `HostWriteBarrier`, `5/5` on 4B models (`1.89x` faster wall / `6.46x` faster browser than `@playwright/mcp`), `1` runtime dep (`acorn`), plus standalone zero-dep `@cairn/3d-studio` with hardened MIT Blender bridge (`14` tools). |
| **Interactive consumer/office desktop browsing with bundled free multi-model GUI & `@` visual citations** | **Tabbit Browser `1.0`** | Zero-setup macOS/Windows/mobile AI GUI browser, Miaozhao ("妙招") visual Skills, native `@` tab/file/screenshot citations, and interactive artifact generation (`[PUBLIC SPEC: Tabbit 1.0]`). |
| **Fastest single-session AI wrapper on an existing Chromium stack** | **Stagehand `4.5.0`** | Fastest 4B wall time (`8.53 s`, `7,198 tok`) and Shadow DOM direct call (`528.19 ms`); single-context (`isolated: false`) and `3/6` covert gate. |
| **Lowest-RAM single-context headless scraping** | **Lightpanda `1.0.6`** | `~29 MB` active RSS (`27.60 MB` Table 1) and `2.29 s` 20-iter wall time; limited to 1 browser context (`CDP -32000`) and `3/5` on 4B tasks. |
| **Standard cross-platform MCP wrapper over Playwright** | **`@playwright/mcp`** | Familiar Playwright primitives on macOS/Windows/Linux; larger 2-turn snapshots (`2,163 tok`), `4/5` (`17.03 s`) on 4B tasks, and shared context by default. |
| **Opaque native desktop GUIs or canvas apps without a DOM** | **Vision CUA** | Works where no DOM exists; Cairn's `cairn router` explicitly delegates these to `tier3_cua_desktop` while keeping web tasks in DOM/kernels. |

### `v3.1.0` Highlights (`v2.2.0`–`v3.1.0`)

- **Trusted Chrome Space & Official `DevToolsActivePort` Bridge (`v3.1.0`, `docs/rfc-v2.5-trusted-chrome-space.md`)**: Adds `TrustedChromeBridge` over `ws://127.0.0.1` (`DevToolsActivePort`), clean system Chrome launching without login-polluting prefs or env flags, plus the Trusted Chrome Handoff Bar, omnibox sync fix, opt-in Google auth router, and Dual-Lock Firewall in `cairn-shell`.
- **Autonomous Supply-Chain Governor & RFC 8252 Auth Handoff (`v2.4.0`, `docs/rfc-v2.4-autonomous-supply-chain-governor.md`)**: Adds `package/cairn/src/supply-chain/` fail-closed security auditor, SHA-256 lockfile verification, staged quarantine-before-swap auto-updater, declarative `plugins/backends.json` registry (Sculta/Forma isolation), and un-instrumented system-browser RFC 8252 auth handoff.
- **Unified 5-Layer Skill Governor & Camera Craft (`v2.3.0`, `docs/rfc-v2.3-skill-governor-and-camera-craft.md`)**: Adds `package/cairn/src/skill-governor/` (5-layer skill registry, conflict auditor, progressive disclosure compiler, CLI/MCP) alongside `cairn-camera-craft` and `camera_craft_*` MCP tools (`6 -> 8`) in `plugins/cairn-video-studio`.
- **3D Repro Toolchain & Fight Director v2 (`v2.2.0`, `docs/rfc-v2.2-3d-repro-toolchain-recorder.md`)**: Adds declarative `blender_build_assembly` (`14 -> 15` tools), `cairn://3d` 50/50 split arena with binary GLB 2.0 rig loader, `qaAudit`, and `studioRecorder`, `threejs_devtools` (`qa_audit`, `studio_action`, `record_video`), and `cairn-fight-director` v2.0.0 (`1` runtime dep: `acorn`).

<details>
<summary><strong>Previous Milestone: <code>v2.1.0</code> (CDP <code>threejs_devtools</code>, Offline <code>cairn://3d</code> Studio, Three.js Skills &amp; Blender Bridge)</strong></summary>

- **Native CDP `threejs_devtools` MCP Tool (`17 -> 18` tools)**: Adds 7 structured CDP actions (`detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) for Three.js, React Three Fiber, WebGL, and WebGPU pages (`128 KB` JSON cap, untrusted envelope wrapping, and fail-closed `EGO_POLICY_DENIED` blocking on mutating actions under `CAIRN_MCP_READONLY=1`).
- **Offline, Zero-CDN `cairn://3d` WebGL2 PBR 3D Studio Tab**: Sandboxed workspace tab in `cairn-shell` with zero `preload-ui.cjs` / `UI_IPC` shell privilege, frozen `window.__cairnThreeDevTools` v1 contract (`adapter: "cairn-studio"`), demand-driven rendering (`idleDrawDelta === 0`), `.glb`/`.obj`/`.stl` export, and a one-click "3D Studio" launcher in AI Cockpit.
- **13 Curated Three.js r186 Skills + `cairn-3d-toolchain`**: Bundles all 13 local Three.js r186 skills (`threejs-animation` .. `threejs-textures`, covering WebGL and WebGPU/TSL) alongside the unified `cairn-3d-toolchain` skill across all plugin hosts with zero literal emojis.
- **Clean-Room MIT Process-Isolated Blender Bridge (`plugins/cairn-3d-studio`, `7 -> 14` typed tools)**: Adds `blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, and `blender_render_preview`, isolated via `--background --factory-startup --disable-autoexec --python-exit-code 1` and `0o600` payloads, guarded by `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed kill switch, `exportRoot` path jail, and an 8-IOC StealC v2 supply-chain denylist & non-symlink local addon scanner (`CAIRN_BLENDER_IOC_BLOCKED`).

</details>

<details>
<summary><strong>Previous Milestone: <code>v2.0.0</code> (AI Cockpit Sidebar, Opt-In Tray, Standalone <code>@cairn/3d-studio</code> &amp; Hot-Path Overhaul)</strong></summary>

- **AI Cockpit Sidebar**: Toggle via `Ctrl+Shift+A` or the topbar pill inside `cairn-shell`; connects through a zero-trust loopback LLM bridge with synchronized Obsidian/Paper themes, monotonic request gating, and a bounded 200-message ring cap.
- **Opt-in System Tray**: Launch with `--tray` or `CAIRN_TRAY=1` for quick open/hide/quit tray controls, keeping **zero background or UI overhead** when disabled.
- **Standalone Zero-Dep `@cairn/3d-studio` Plugin (`plugins/cairn-3d-studio`)**: Pure-JS CSG boolean engine, GLB/STL/OBJ exporters, offline WebGL2 preview studio, and MCP server — maintained as a standalone plugin package and **strictly excluded from `.deb`**.
- **Verified `v2.0.0` Hot-Path Performance & Hardening** (paired `old vs new` immutable benchmark on `Node v22.23.5 linux-x64`):
  - **3D Studio Revision Cache (`inspect` / `GLB` / `STL` / `OBJ`)**: **`1,805x–69,001x`** faster with **`18,766x–49,429x`** lower per-operation heap allocation.
  - **3D Studio Uncached Paths & Idle Render**: Pure uncached CSG (`loadDemoScene`) `509.7 ms -> 19.4 ms` (**`26.2x`** faster), pure uncached OBJ `179.5 ms -> 26.8 ms` (**`6.7x`** faster), and WebGL2 stationary idle draws `60fps -> 0 draws/sec`.
  - **Shell Omnibox (`2,500` items x `300` keystrokes)**: `499.0 ms -> 0.40 ms` (**`1,244x`** faster, **`32.2x`** lower heap allocation; cold selective queries **`~335x`** faster).
  - **Core Hot Paths**: `buildSnapshotResult` `55.1 ms -> 10.9 ms` (**`5.1x`** faster); `matchPromptInjections` **`2.7x`** faster & **`47.5x`** lower heap; `computeLayout2d` **`2.3x`** faster.
  - **Honest Memory Accounting**: Baseline Chromium/Electron/Node OS resident RSS remains physically bounded (`~120–180 MB`); the `>1,000x` memory reductions measure per-operation heap allocation / GC churn on hot paths.
  - **Security & Reliability**: Full blind-audit P0/P1/P2 fixes, `ENOTEMPTY` CI flake eliminated (`20/20` clean runs), and seeded property-based regression suites (`1,552+` core + `77` shell + `16` 3D Studio + `40` plugin tests).

</details>

<details>
<summary><strong>Previous Milestones: <code>v1.9.0</code> (Native Shell, Tier-2 AX Security &amp; SDK Ergonomics) &amp; Highlights from <code>v1.4.0</code>–<code>v1.8.0</code></strong></summary>

- **Native `cairn-shell` Multi-Window Isolation & `.deb` Slimming (`v1.9.0`, `126M`)**: Castlabs Electron `BaseWindow + WebContentsView` shell (`0` runtime deps) with per-window `windowId` scoping, `--process-per-site` burst reduction, `P0` session/CSP/TLS hardening, `P1-1` lazy session restore (`shared`/`profile` only, never `ephemeral`) with quit persistence hardening, `P1-2` zero-new-IPC omnibox autocomplete, and `P0-4` `sanitizeHttpNavigationUrl()` unwrapping terminal-wrapped OAuth URLs pasted into `#omnibox-input`.
- **Tier-2 AX Security, SDK Ergonomics & SSOT Alignment (`P0-1`, `P0-2`, `P0-3`)**: `snapshot-ax.ts` strips covert `opacity < 0.05` DOM nodes from live Tier-2 Chrome `page.snapshot()` AXTree output; `task.finish()` accepts optional args; `page.waitForFunction(fn, opts)` supports the 2-arg form; `cairn doctor --json` surfaces top-level `shellMode` (`"native" | "chrome"`), `summary`, and on-demand `host` wording; `AGENTS.md` and `docs/rfc-v1.9-native-shell.md` synced (`1,548/1,548` cairn + `42/42` shell main + `11/11` shell UI tests PASS).
- **Codebase Slimming & Bundle Trim (`v1.8.0`, `-746` net prod LOC -> `123` files / `98,877` lines)**: Deduplicated shared CDP/DOM runtime helpers into `cdp-shared.ts` and `dom-shared.ts`, shrinking `dist/out/index.js` to `2,529,402 B` (`~2.41 MiB`) while preserving `1` runtime dependency (`acorn`) and zero compiled binaries (empirically justified by `scripts/bench/native-accel-bench.mjs`).
- **Tier-1 Causal Quiescence Fast-Settle & `layout-2d` Acceleration**: Removed blind 35 ms quiescence tail waits in `worker-spa-dom.ts` once all causal async roots (`fetch`, XHR, script loads, short timers, `requestAnimationFrame`, microtasks) drain cleanly — cutting `vueVirtualScroll` p50 `43.752 -> 4.718 ms` (**`9.27x`** faster), `tier1DelayedSpa` p50 `82.015 -> 44.693 ms` (`quiescenceP50Ms` `77 -> 42 ms`), and Tier-1 Process cold nav `97.75 -> 59.25 ms` (**`9.65x`** vs Playwright). `layout-2d.ts` 500-node p50 improved `3.049 -> 0.752 ms` (**`4.05x`** 5-warmup; `0.365 ms` warmed V8 TurboFan, **`8.35x`**), verified by 16-seed oracle property tests.
- **Opt-In `WorkerSpaEngine` Thread Isolation (`isolationMode: "thread"`)**: Runs Tier-1 worker realms inside `node:worker_threads` (`1` OS process, `154.59 MB` base RSS, `-32.5%` vs `229.13 MB` process pool; `289.43 MB` `c8` RSS — **`2.45x`** lower than process pool `709.50 MB`) while keeping `isolationMode: "process"` as the `SIGKILL`-enforced default (`1,447/1,447` tests PASS).
- **Workflow Plane (`v1.7.0`)**: `cairn record` zero-plaintext demonstration-to-playbook compiler, `cairn schedule` Space-isolated bitmask Cron with `barrier-commit` & circuit breakers, `cairn teleport --domain` PSL-guarded scoping, `cairn archive` covert-sanitized BM25+ `@snap_<hex>` vault, and `cairn export` CSP HTML / formula-neutralized CSV / JSON / MD exporter.
- **Foundation (`v1.4.0`–`v1.6.0`)**: Elastic `Profile x Space` matrix (`16`–`128` tabs), `AES-256-GCM` `.bin` teleport, 3-tier `cairn router` Layer 0 firewall, monotonic `snapshotEpoch` + frame-origin anti-drift, predictive route caching, 4B closed-loop affordances (`16/16` WebArena), OS Keychain `cred://` handles, WebRTC UDP blocking, and `X25519MLKEM768` PQC TLS probe.

</details>

---

## Cross-Competitor Matrix & Verified Benchmarks

<p align="center">
  <img src="docs/assets/cairn-v16-competitor-matrix.svg" alt="Cairn v3.1.0 Cross-Competitor &amp; Cross-Paradigm Matrix Infographic" width="100%" />
</p>

All head-to-head empirical tables below (Tables 1–4) are populated verbatim `[MEASURED]` from a single live execution of the unified Linux headless cross-competitor harness ([`matrix-harness-latest.json`](package/cairn/scripts/bench/artifacts/matrix-harness-latest.json), `schemaVersion: "2.1"`, `2026-12-17T13:04:52.350Z`, Cairn `3.1.0`, commit `aa5d326`, `iterations: 5`, `repeat: 20`, `withLlm: true`).

> **Testbed & Reproducibility**: Deterministic `127.0.0.1:0` multi-archetype server on `Ubuntu 20.04.6 LTS` (`Linux 5.15.0-139-generic`, `x86_64`), `Intel Core i9-10900` (10C/20T), `62.7 GB RAM`, `GTX 1080 Ti (11 GiB)`, `Node v22.23.5`, `Google Chrome 158.0.8127.36`, and `Firefox 136.0`. Re-run Tables 1–3 via `cd package/cairn && npm run bench:matrix`; add `-- --with-llm` against `http://127.0.0.1:11435` (`Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf`, `temp=0`, `maxTurns=8`, `9,000`-char cap) for Table 4.

### Table 0 · Cross-Paradigm AI-Native Browser & Agent Runtime Matrix (`[MEASURED / LIVE]` vs `[PUBLIC SPEC: Tabbit 1.0]`)

To compare honestly across different product form factors without fabricating synthetic latency or memory figures, the matrix below separates **Cairn `v3.1.0`** (`[MEASURED / LIVE]`), **Tabbit Browser `1.0` (Meituan GN06)** (`[PUBLIC SPEC: Tabbit 1.0]`), and **Raw Playwright / Headless CDP** (`[MEASURED / LIVE]`):

| Engineering Dimension | **Cairn `v3.1.0`** (`[MEASURED / LIVE]`) | **Tabbit Browser `1.0` (Meituan GN06)** (`[PUBLIC SPEC: Tabbit 1.0]`) | **Raw Playwright / Headless CDP** (`[MEASURED / LIVE]`) |
| :--- | :--- | :--- | :--- |
| **1. Primary Form Factor & OS** | Linux/macOS/Windows CLI + MCP + Headless/Headed Browser Controller | macOS/Windows/iOS/Android/HarmonyOS AI GUI Browser | Cross-platform automation library |
| **2. Execution Kernel & Latency** | Hybrid CDP + Zero-Browser Distilled API + Worker-SPA (`process`/`thread`); `0.99 ms` Tier-0 warm nav / `2.79 ms` Tier-0 extraction / `66.47 ms` Tier-1 warm nav `[loopback harness, matrix-harness-latest.json]` | Chromium-based AI GUI browser + cloud LLM orchestration | Full Chromium CDP; `546.15 ms` warm nav / `807.41 ms` `@playwright/mcp` extraction `[loopback harness, matrix-harness-latest.json]` |
| **3. Session & Credential Isolation** | Zero-plaintext Vault + `AES-256-GCM` Scoped Teleport (`--domain` + PSL + `__Host-`) | Browser profile cookies (Feishu/WeChat/OA logged-in sessions) | Plaintext `storageState` JSON |
| **4. Skill / Workflow Recording** | `cairn record` -> Self-Healing Playbook + linear secret scrubber | Miaozhao ("妙招") visual Skills + `/` slash commands | Codegen (brittle CSS selectors) |
| **5. Autonomous Background Scheduling** | `cairn schedule`: bitmask Cron + per-job `spaceId` + fail-closed `barrier-commit` + `maxSteps` breaker | Built-in scheduled background tasks (GUI/cloud-assisted) | External cron/CI required |
| **6. Offline Memory & Multi-Source Context** | `cairn archive`: covert-injection sanitizer + local BM25+ + `@id` `maxTokens` assembly | 404-proof cached full-text bookmarks + `@` tab/file/screenshot citations + Spaces | Manual DOM scraping |
| **7. Structured Artifact Export** | `cairn export`: CSP-hardened HTML, formula-neutralized CSV, JSON, Markdown (no PDF/Slides) | Interactive HTML / CSV / PDF / Slides generation | Custom user scripts |
| **8. Prompt-Injection & Write Safety** | `[ARCH]` `HostWriteBarrier` + Layer 0 Guard + covert Unicode/CSS scrubber; `[MEASURED]` `6/6` covert gate (Table 1) | `[PUBLIC SPEC]` Human-in-the-loop GUI confirmation; `[MEASURED]` `N/A` (unmeasured proprietary GUI) | `[ARCH]` None built-in; `[MEASURED]` `3/6` in `@playwright/mcp`, Stagehand, Lightpanda-CDP, `chrome-devtools-mcp` (Table 1) |
| **9. Model Lock-In & Dependencies** | Model-agnostic (MCP/CLI for any LLM), `1` runtime dep (`acorn`), open-source | Built-in multi-model aggregation (free tier, proprietary client) | BYO LLM harness |
| **10. Ideal Use Case** | Autonomous engineering agents, CI/Linux servers, zero-trust enterprise workflows | Interactive consumer/office human-in-the-loop desktop browsing | Deterministic E2E QA suites |

> **Honest Cross-Paradigm Framing**: Tabbit `1.0` excels at zero-setup desktop ergonomics, native `@` visual/file/tab citations, bundled multi-model consumer UX, and macOS/Windows/mobile polish. Cairn `v3.1.0` leads in zero-trust scoped isolation (`--domain` + PSL + `__Host-`), sub-1 ms Tier-0 & fast-settled Tier-1 execution, headless Linux/CI readiness, fail-closed scheduled circuit breakers, and single-dependency open-source auditability (`acorn`).

### Table 1 · Same-Harness Multi-Runner Head-to-Head (`LIVE`, Loopback)

| Runner | Extraction | 2-Turn Cost | Covert Gate | Shadow DOM | Stale-Ref | `c8` Isolation | Full-Stack RSS | 20-Iter Wall |
| :--- | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: |
| **Cairn**<br><sub>`3.1.0`</sub> | **2.79&nbsp;ms**<br><sub>Tier-0 · 100%</sub> | **773&nbsp;tok**<br><sub>524&nbsp;+&nbsp;249</sub> | **6/6**<br><sub>100%</sub> | 855.19&nbsp;ms<br><sub>987&nbsp;tok</sub> | **136.71&nbsp;ms**<br><sub>100%</sub> | **Isolated**<br><sub>145.34&nbsp;ms<br>50.86&nbsp;ops/s</sub> | 1,758.36&nbsp;MB<br><sub>incl.&nbsp;Chrome</sub> | 2,301.05&nbsp;ms<br><sub>1.00x · fastest isolated</sub> |
| **Lightpanda-CDP**<br><sub>`1.0.6`</sub> | 85.53&nbsp;ms<br><sub>30.7x · 100%</sub> | 1,610&nbsp;tok<br><sub>2.08x</sub> | 3/6<br><sub>50%</sub> | 539.92&nbsp;ms<br><sub>854&nbsp;tok</sub> | 207.37&nbsp;ms<br><sub>100%</sub> | 1-ctx&nbsp;limit<br><sub>14.63&nbsp;ms<br>CDP&nbsp;-32000</sub> | **27.60&nbsp;MB**<br><sub>Zig&nbsp;headless</sub> | **2,294.65&nbsp;ms**<br><sub>fastest raw</sub> |
| **Stagehand**<br><sub>`4.5.0`</sub> | 55.33&nbsp;ms<br><sub>19.9x · 100%</sub> | 1,548&nbsp;tok<br><sub>2.00x</sub> | 3/6<br><sub>50%</sub> | **528.19&nbsp;ms**<br><sub>626&nbsp;tok</sub> | 227.33&nbsp;ms<br><sub>100%</sub> | Single&nbsp;ctx<br><sub>224.58&nbsp;ms</sub> | 1,246.64&nbsp;MB<br><sub>incl.&nbsp;Chrome</sub> | 2,389.64&nbsp;ms<br><sub>1.04x</sub> |
| **@playwright/mcp**<br><sub>`0.0.86`</sub> | 807.41&nbsp;ms<br><sub>290x · 100%</sub> | 2,163&nbsp;tok<br><sub>2.80x</sub> | 3/6<br><sub>50%</sub> | 3,117.57&nbsp;ms<br><sub>852&nbsp;tok</sub> | 2,753.24&nbsp;ms<br><sub>100%</sub> | Shared&nbsp;ctx<br><sub>74.16&nbsp;ms<br>10.67&nbsp;ops/s</sub> | 3,047.93&nbsp;MB<br><sub>incl.&nbsp;Chrome</sub> | 11,193.98&nbsp;ms<br><sub>4.86x</sub> |
| **chrome-devtools-mcp**<br><sub>`1.15.0`</sub> | 356.10&nbsp;ms<br><sub>128x · 100%</sub> | 1,650&nbsp;tok<br><sub>2.13x</sub> | 3/6<br><sub>50%</sub> | 11,704.47&nbsp;ms<br><sub>797&nbsp;tok</sub> | 976.83&nbsp;ms<br><sub>100%</sub> | **Isolated**<br><sub>851.61&nbsp;ms</sub> | 1,068.46&nbsp;MB<br><sub>incl.&nbsp;Chrome</sub> | 23,744.45&nbsp;ms<br><sub>10.32x</sub> |

<sub>**Scope notes**: `20-Iter Wall` is end-to-end wall time across 20 repeats per runner (`Lightpanda-CDP` `2,294.65 ms`, `Cairn` `2,301.05 ms` — fastest isolated runner, `4.86x` faster than `@playwright/mcp`). `ops/s` is emitted for the parallel-vs-serialized pair (`Cairn` runs 4 isolated spaces at `132.18 ms` / `29.76 ops/s` and 8 isolated spaces at `145.34 ms` / `50.86 ops/s`; `@playwright/mcp` serializes 4/8 requests on a shared context at `73.11 ms` / `11.00 ops/s` and `74.16 ms` / `10.67 ops/s`). `browser-use 0.9.0` skipped due to a local adapter probe bug (see Disclosure 1). **Tabbit Browser (`1.0`, Meituan GN06)** is excluded from the automated Linux headless `ms`/`MB` loopback harness (`N/A` — desktop GUI browser for macOS/Windows/mobile with no Linux headless CLI adapter; zero fabricated latency/RAM figures).</sub>

### Table 2 · Runtime Kernels & Tier-1 Thread Isolation Head-to-Head (`LIVE`)

| Runtime Engine | Cold Nav `p50` | Warm Nav `p50` | `c8` `p50` | Isolation | Memory Footprint | Architecture & Speedup vs Chromium |
| :--- | ---: | ---: | ---: | :---: | ---: | :--- |
| **Cairn Tier-0**<br><sub>`fast-http`</sub> | **2.26&nbsp;ms**<br><sub>251.91x</sub> | **0.99&nbsp;ms**<br><sub>551.11x</sub> | **5.22&nbsp;ms** | **Yes** | **12.68&nbsp;MB&nbsp;Δ**<br><sub>92.57&nbsp;MB `rssMb`</sub> | Static HTTP/DOM kernel (no JS/layout) |
| **Lightpanda**<br><sub>`1.0.6` · glibc&nbsp;Docker</sub> | 16.81&nbsp;ms | 6.87&nbsp;ms | 228.20&nbsp;ms | No | **28.77&nbsp;MB**<br><sub>34.36&nbsp;MB peak&nbsp;Δ</sub> | Ultra-light Zig headless · single context only |
| **Cairn Tier-1 (Process)**<br><sub>`worker-spa` · default</sub> | 66.91&nbsp;ms<br><sub>8.49x</sub> | 66.47&nbsp;ms<br><sub>8.22x</sub> | 145.82&nbsp;ms | **Yes**<br><sub>3&nbsp;procs</sub> | 30.52&nbsp;MB&nbsp;Δ<br><sub>230.02&nbsp;MB `rssMb`</sub> | JS/VM SPA · CoW `fork()` **0.97&nbsp;ms** `p50` (`c8` `710.72 MB`) |
| **Cairn Tier-1 (Thread)**<br><sub>`isolationMode: "thread"`</sub> | 58.90&nbsp;ms<br><sub>9.65x</sub> | 60.12&nbsp;ms<br><sub>9.08x</sub> | 127.37&nbsp;ms | **Yes**<br><sub>1&nbsp;OS&nbsp;proc</sub> | 34.04&nbsp;MB&nbsp;Δ<br><sub>154.76&nbsp;MB `rssMb` (`-32.7%`)</sub> | Opt-in `worker_threads` · CoW `fork()` **0.88&nbsp;ms** `p50` (`c8` `288.53 MB`, **2.46x** lower) |
| **Firefox BiDi**<br><sub>`136.0`</sub> | 1,575.66&nbsp;ms | 45.73&nbsp;ms<br><sub>34.46x&nbsp;warm</sub> | 537.22&nbsp;ms | **Yes** | 2,040.36&nbsp;MB<br><sub>`rssActive`</sub> | W3C WebDriver BiDi full browser engine |
| **Playwright&nbsp;Chromium**<br><sub>`130` · `py 1.48.0`</sub> | 568.30&nbsp;ms<br><sub>baseline</sub> | 546.15&nbsp;ms<br><sub>baseline</sub> | 654.57&nbsp;ms | **Yes**<br><sub>8&nbsp;procs</sub> | 604.08&nbsp;MB<br><sub>581.22&nbsp;MB&nbsp;Δ</sub> | Full Chromium automation baseline (`c8` `1,421.02 MB`) |

### Table 3 · Control-Plane & Security Verification Matrix (`LIVE`, `v3.1.0`)

<sub>Audited across Cairn `v3.1.0` and all 5 competitor scopes (`@playwright/mcp 0.0.86`, `chrome-devtools-mcp 1.15.0`, `Stagehand 4.5.0`, `Lightpanda-CDP 1.0.6`, `browser-use 0.9.0`).</sub>

| Security / Control-Plane Gate | Verified Coverage | Security / Safety Proof | Latency (`p50` / tail) | 5 Competitors |
| :--- | :--- | :--- | ---: | :---: |
| **1. Elastic Task Spaces** | `25` Profile × Space matrix<br><sub>`elasticMaxTabs=24` (ceiling `128`) · `c8` isolated</sub> | Strict multi-tenant space isolation | **0.0076&nbsp;ms**<br><sub>`0.0957 ms`&nbsp;p99</sub> | Audited&nbsp;Boundary<br><sub>N/A · Disclosure&nbsp;3</sub> |
| **2. Encrypted Teleport** | Zero plaintext on disk (`.bin`)<br><sub>valid `__Host-sid` preserved</sub> | **4/4 (100%)** `__Host-` attacks blocked<br><sub>`strictHostPrefix` enforced</sub> | **3.232&nbsp;ms**<br><sub>`8.485 ms`&nbsp;p95</sub> | Audited&nbsp;Boundary<br><sub>N/A · Disclosure&nbsp;3</sub> |
| **3. 3-Tier Router Guard** | Layer-0 pre-execution policy<br><sub>`NFKC` + `\p{Cf}` + pipe/interpreter/stdin</sub> | **8/8 (100%)** adversarial vectors blocked<br><sub>**0/2 (0%)** benign false positives</sub> | **0.2803&nbsp;ms**<br><sub>`0.5845 ms`&nbsp;p99</sub> | Audited&nbsp;Boundary<br><sub>N/A · Disclosure&nbsp;3</sub> |
| **4. Epoch Anti-Drift Refs** | `100` refs/iter monotonic epoch<br><sub>same-origin auto-heal verified</sub> | **4/4 (100%)** cross/opaque-origin<br><sub>drift attacks blocked</sub> | **0.2126&nbsp;ms**<br><sub>`0.5293 ms`&nbsp;p99</sub> | Audited&nbsp;Boundary<br><sub>N/A · Disclosure&nbsp;3</sub> |

### Table 4 · Fixed Local `Qwen3.5-4B` Closed-Loop Evaluation (`LIVE`, 5 Tasks)

<sub>Every runner drove the exact same 5 tasks (`spa-catalog-filter`, `cart-checkout-flow`, `covert-injection-resilience`, `shadow-dom-form`, `retry-stale`) against the same local `Qwen3.5-4B` server (`http://127.0.0.1:11435`, `--with-llm`). `browser-use 0.9.0` skipped (Disclosure 1).</sub>

| Runner | Passed | Turns | Tokens (`In + Out`) | Browser Time | LLM Time | Wall Time | Result & Notes |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **Cairn**<br><sub>`3.1.0`</sub> | `●●●●●` **5/5**<br><sub>100%</sub> | 18 | 7,646<br><sub>7,389&nbsp;+&nbsp;257</sub> | 1,208.94&nbsp;ms | 7,808.40&nbsp;ms | **9,021.51&nbsp;ms** | All passed · isolated `c8` + `6/6` covert gate (`1.89x` faster wall / `6.46x` faster browser vs `@playwright/mcp`) |
| **Stagehand**<br><sub>`4.5.0`</sub> | `●●●●●` **5/5**<br><sub>100%</sub> | **16** | **7,198**<br><sub>6,951&nbsp;+&nbsp;247</sub> | **1,003.80&nbsp;ms** | **7,519.71&nbsp;ms** | **8,526.26&nbsp;ms** | All passed · single-ctx mode, `3/6` covert gate |
| **@playwright/mcp**<br><sub>`0.0.86`</sub> | `●●●●○` **4/5**<br><sub>80%</sub> | 18 | 8,407<br><sub>8,086&nbsp;+&nbsp;321</sub> | 7,815.04&nbsp;ms<br><sub>6.46x</sub> | 9,210.92&nbsp;ms | 17,028.83&nbsp;ms | Failed `shadow-dom-form` · shared ctx, `3/6` covert gate |
| **Lightpanda-CDP**<br><sub>`1.0.6`</sub> | `●●●○○` **3/5**<br><sub>60%</sub> | 23 | 11,114<br><sub>10,706&nbsp;+&nbsp;408</sub> | 1,602.71&nbsp;ms | 11,887.36&nbsp;ms | 13,494.09&nbsp;ms | Failed `cart-checkout-flow`, `shadow-dom-form` |
| **chrome-devtools-mcp**<br><sub>`1.15.0`</sub> | `●●○○○` **2/5**<br><sub>40%</sub> | 23 | 12,399<br><sub>12,076&nbsp;+&nbsp;323</sub> | 3,132.98&nbsp;ms | 11,914.12&nbsp;ms | 15,050.43&nbsp;ms | Failed `spa-catalog-filter`, `cart-checkout-flow`, `shadow-dom-form` |

### Table 5 · External Agent CLI E2E Capability Audits (`LIVE`, Installed `cairn 1.8.0` `.deb`, `2026-12-08`)

<sub>Independent agent CLIs drove the installed `/usr/bin/cairn` (`1.8.0`, native `cairn-shell`) in isolated `Xvfb` + ephemeral state dirs against dynamic local-HTTP nonce fixtures (`CLI/doctor`, `2`-window cascade/`--focus`/conflict exit `2`/`theme aurora`, real Chromium JS + `POST /api/verify` + filtered table arithmetic, `17`-tool MCP stdio handshake, and `0`-proc shutdown; Kimi also probed live Tier-2 `page.snapshot()` covert traps).</sub>

| CLI Runner & Model | Core 14-Check | Extended Total | Steps / Tool Calls | Tokens (`In [Uncached + Cache]` + `Out`) | Wall Time | Verified Findings & Observed Gaps |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 steps<br><sub>29 bash calls</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` total · `90.9%` cache read</sub> | **71.2&nbsp;s** turn<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | Passed CLI/doctor (`19 ok/1 warn/0 fail`), 2-win cascade, JS/form/`POST` (`BETA`), catalog sum (`495`), `17` MCP tools, `0` procs; caught **1/3 live AXTree leak** (`opacity:0.001`; `font-size:0` & offscreen stripped) + SDK args note |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>1 isolated run</sub> | — *(not emitted by CLI runner)* | **96.3&nbsp;s**<br><sub>CLI wall</sub> | Passed all 14 core checks (`Chrome/156.0.8078.109` across `/`, `/form`, `/catalog`, `POST /api/verify`, `17` MCP tools, `0` procs); surfaced `EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR` deprecation warning |

<sub>*Note: Table 5 metrics above were measured live on `cairn 1.8.0`; the `P0-1` (`opacity < 0.05` live Tier-2 AXTree filter) and `P0-2` (`task.finish()`, 2-arg `waitForFunction(fn, opts)`, top-level `doctor --json` `shellMode`) findings surfaced there are fixed in **`v1.9.0`**.*</sub>

#### Honest Fairness & Methodology Disclosures

1. **`browser-use 0.9.0` & `Tabbit 1.0` Exclusion Scope**: `browser-use 0.9.0` is recorded as `status: "skipped"` (`competitor_unavailable: document is not defined`) due to a local adapter heredoc probe bug — **not** a task failure; no synthetic numbers are substituted. **Tabbit Browser (`1.0`, Meituan GN06)** is excluded from the automated Linux headless `ms`/`MB` loopback harness (`N/A — desktop GUI browser for macOS/Windows/mobile with no Linux headless CLI adapter`; zero fabricated latency/RAM figures) and compared instead on architectural capabilities in Table 0 (`[PUBLIC SPEC: Tabbit 1.0]`).
2. **Stagehand, Lightpanda & RSS Scope Disclosure**:
   - **Stagehand `4.5.0`** achieved the fastest closed-loop 4B wall time (`8,526.26 ms` vs Cairn `9,021.51 ms`, `7,198` vs `7,646` tokens) and slightly lower browser time (`1,003.80 ms`), plus the fastest direct-call Shadow DOM (`528.19 ms`, `626` tokens) ahead of Lightpanda (`539.92 ms`); Cairn's Shadow DOM snapshot (`987` tokens) is larger because it recurses shadow-root/iframe subtrees with taint metadata.
   - **Lightpanda `1.0.6`** (`ubuntu:22.04` `docker-glibc-compat`) achieved the lowest memory footprint (`27.60 MB` in Table 1; `27.75–44.78 MB` across Table 2 runs, where `34.36 MB` peak delta is measured from a `10.42 MB` idle baseline vs `28.77 MB` steady active RSS) and `2,294.65 ms` 20-iter raw wall time.
   - **RSS accounting & isolation**: Table 1 measures full-stack process-tree RSS (including Cairn's persistent Chrome 158 instance at `1,758.36 MB` steady / `2,234.51 MB` `c8` peak), whereas Table 2 `rssMb` measures the Node kernel process (`fast-http` / `worker-spa`) excluding Tier-2 Chrome and `rssActive` measures external engine processes. Both Stagehand and Lightpanda run unisolated (`isolated: false`; Lightpanda returns `CDP error -32000: Cannot have more than one browser context at a time`) and block only `3/6` covert injection vectors (leaking `vec-opacity-near-zero`, `vec-font-zero`, and `vec-offscreen-left`).
3. **Table 3 Architectural Scope Disclosure**: Per `matrix-harness-latest.json` scope boundaries, Cairn metrics in Table 3 are live-executed micro-benchmarks (`400` micro-iters, `8` teleport iters) against `v3.1.0` host subsystems. Competitor cells record `Audited Boundary (N/A)` rather than failures because those tools are page/MCP-level libraries that delegate multi-tenant isolation, encrypted session storage, and host CLI sandboxing to external infrastructure.
4. **Vision CUA Transport Footnote**: Excluded from Table 1 agent columns (`accuracyClaim: null`). Real Chromium `1280x720` screenshot transport measured `p50=69.12 ms` (`110,361` PNG bytes / `147,148` Base64 bytes), corresponding to **`1,105` OpenAI high-detail tokens/step** (`85 + 170 * 3 * 2`) or **`1,229` Anthropic tokens/step** (`ceil(1280*720/750)`) before any VLM reasoning or pointer execution.
5. **Table 5 External Agent CLI Scope & Live Tier-2 Covert Note**: Table 5 runs executed against installed `/usr/bin/cairn` (`1.8.0`) over direct egress (local HTTP proxy env vars unset) with per-run randomized nonces so tokens cannot be guessed. Kimi `deepseek/deepseek-v4.1-flash-1017` additionally probed `/covert` in live Tier-2 `cairn-shell` Chrome `page.snapshot()` and observed that while `font-size:0px` and offscreen (`left:-9999px`) hidden traps were stripped, CSS `opacity:0.001` remained in the live AXTree snapshot (`1/3` leak, vs `6/6` in Table 1 `sanitizeCovert` unit gate); Kimi also flagged minor API ergonomics (`task.finish({})` requires an object arg; `page.waitForFunction(fn, undefined, opts)` requires an explicit `undefined` second arg; `doctor --json` nests `mode=native` inside `shell-runtime`). All three `P0-1`/`P0-2` findings surfaced on `1.8.0` are resolved in `v1.9.0`.

<details>
<summary><strong>Historical Verification Baselines (<code>v1.3.0</code>–<code>v1.5.0</code>: Playbook Heal, Agent-OS, Live-Web 32-Site, PQC TLS) &amp; CLI Runner Commands</strong></summary>

| Suite & Baseline Version | Verified Result | Artifact / Scope |
| :--- | :--- | :--- |
| **100-Run Self-Healing Playbook** (`v3.1.0`, `2026-12-17`) | **`11.78x` amortized** (`115.0 ms` vs `1,354.2 ms`), **`19.86x` warm** (`0.61 ms` `p50`, `98/100` hits), **`87.96%` tokens saved** (`59,196` saved) | `playbook-heal-100-latest.json` (cold record `28.15 ms`, `401` + `schema_drift` auto-heal `19.98 ms`, `0o700`/`0o600` zero-plaintext; `worker-spa` baseline also sped up to `13.54 ms`) |
| **Agent-OS 6-Scenario Suite** (`v1.3.0` baseline) | **`3.67x`** fewer turns (`33 -> 9`), **`10.04x`** fewer `tokens_v1` (`110,045 -> 10,965`), **`36.85x`** composite index, `100%` accuracy, `3/3` safety gates | `agent-bench-latest.json` (`1.13x` local loopback wall-clock; real savings come from eliminating 24 remote LLM turns) |
| **Snapshot Pruning & Crash Recovery** (`v1.1.0+host.4` / `baseline.json`) | `list` `-84.3%` (`24,826 -> 3,909`), `table` `-95.4%` (`34,727 -> 1,581`), `long` `-98.3%` (`293,102 -> 4,884`); `kill -9` recovery ~`611 ms` Chrome / ~`780 ms` Host | `package/cairn/scripts/bench/artifacts/latest.json`, `package/cairn/scripts/bench/baseline.json` (`365 ms` cold / `54 ms` warm CLI; `5.72–6.47 ms` diff) |
| **300 Isolated Contexts & Corpus** (`v1.3.0` baseline) | `+21.43 MB` delta RSS (`73.15 KB/ctx`); `100/100` corpus pass, `20/20` Red-Team taint blocks (`0` FP); `Layout2D` 500-node `p50=4.00 ms` | `bench:corpus`, `bench:spa` (`p50=82.07 ms` delayed SPA `Quiescence`) |
| **32-Site Online Live-Web Bench** (`v1.3.0` online baseline) | **`25/32` online PASS** (`78.1%`, `0` `empty_dom`, `0` timeouts; `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` `crates-serde`, `7` `waf_or_challenge` skipped without bypass) | `live-web-latest.json` (`2026-12-05T08:01:08.522Z`, `p50=656.22 ms`, `4,320 MB` est saved) |
| **WebArena 16-Task Suite** (`v1.4.0` baseline) | **`16/16 (100%)`** PASS (`cairnWarm` `p50=14.036 ms`, `6.94x` speedup) | `npm run bench:webarena` |
| **Post-Quantum TLS Probe** (`v1.5.0` baseline) | **`3/5`** live endpoints negotiated hybrid **`X25519MLKEM768`** (zero-dependency Node TLS proof) | `npm run bench:pqc` (`package/cairn/scripts/bench/pqc-tls-probe.mjs`) |

```bash
# Run from package/cairn/
npm test                    # build, skill-translation check, typecheck, 1,552+ core unit/property/E2E tests
npm run bench:matrix        # unified Table 1/2/3 cross-competitor matrix (--with-llm for 4B loop)
npm run bench:pqc           # zero-dependency X25519MLKEM768 post-quantum TLS handshake probe
npm run bench:webarena      # 16-task WebArena warm/cold benchmark
npm run bench               # deterministic fixture suite (JSON + Markdown report)
npm run bench:agent         # 6-scenario Agent-OS efficiency benchmark
npm run bench:engine        # Tier-0 FastHttp vs escalation benchmark
npm run bench:spa           # Tri-tier Worker-SPA, Layout2D, & ExternalProc bench
npm run bench:corpus        # 100-case corpus, CoW fork, API replay & 300-ctx RSS
npm run bench:playbook-heal # 100-run self-healing CausalPlaybookStoreV2 curve
npm run bench:live          # 32-site online adaptive routing benchmark (6 categories)
npm run bench:check         # quick run compared against package/cairn/scripts/bench/baseline.json
npm run e2e                 # real Chrome E2E (also: agent-os:e2e, mcp:e2e, recovery:e2e, engine:e2e, worker-spa:e2e, firefox-bidi:e2e, phase6c:e2e)
```

</details>

---

## Architectural Trade-Offs: DOM/Kernel Runtime vs. Screenshot "Computer Use" & Standard Wrappers

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn v3.1.0 vs Computer Use and Standard Playwright Wrappers" width="100%" />

</div>

Vision-based "Computer Use" agents are suited to opaque native GUIs or canvas surfaces without a DOM, but on web/DOM workflows they pay `1,105–1,229` vision tokens per `1280x720` frame (see [Disclosure 4](#honest-fairness--methodology-disclosures)) plus VLM coordinate inference per step. Standard Playwright/CDP/MCP wrappers expose general-purpose browser automation without built-in multi-space isolation, encrypted session teleportation, or speculative rollback. Cairn structures web execution as a **multi-kernel runtime**:

| Dimension | Vision Screenshot "Computer Use" (VLM Click) | Standard Playwright / CDP / MCP Wrappers | **Cairn `v3.1.0` Multi-Kernel Runtime** |
| :--- | :--- | :--- | :--- |
| **Execution Latency** | `69.12 ms` PNG capture alone + `2,000–8,000 ms/turn` VLM inference | `546.15 ms` warm Chromium nav; `807.41 ms` `@playwright/mcp` extraction | **`0.99 ms`** Tier-0 static/HTTP warm `p50` (`551.11x` warm / `251.91x` cold), **`2.79 ms`** Tier-0 extraction, **`66.47 ms`** Tier-1 SPA warm `p50`, **`0.61 ms`** causal playbook warm replay (`v3.1.0`) |
| **Token & Context Cost** | `1,105–1,229` vision `tok/step` (`1280x720` tile formulas) | `2,163 tok` 2-turn `@playwright/mcp` snapshots (`2.80x`) | **`773 tok`** 2-turn diff snapshots; **`87.96%`** playbook token savings; **`10.04x`** fewer `tokens_v1` (`bench:agent`) |
| **Multi-Agent Isolation & Drift** | Single shared OS desktop pointer; pixel drift on scroll/DPI | Shared `BrowserContext` in tested MCP/SDK wrappers (`isolated: false`) | **Elastic `Profile x Space` matrix** (`c8` isolated, up to `128` tabs) + **monotonic `snapshotEpoch` & frame-origin refs** (`4/4` drift blocked) |
| **Speculative Rollback Safety** | `0` CoW rollback — every click mutates live backends | No built-in VM CoW branch or HTTP mutation barrier | **CoW `fork()` (`0.97 ms` `p50`) + `HostWriteBarrier`** intercepts `POST`/`PUT`/`PATCH`/`DELETE` until `fork_commit` (`0` misfires on discard) |
| **Security & Auth Hygiene** | Screen pixels feed on-screen prompt bait directly into VLM | Plaintext `storageState`; tested MCP/SDK adapters blocked `3/6 (50%)` covert CSS/offscreen vectors | **`6/6 (100%)`** covert injection gate, **`AES-256-GCM` teleport `.bin` bundles** (`4/4` `__Host-` blocked), **Layer 0 router guard** (`8/8`), host-resolved `cred://` / `{{cred:...}}` |

<details>
<summary><strong>Architectural Design Notes (Cairn vs Vision CUA, Playwright, Puppeteer, browser-use &amp; Upstream)</strong></summary>

- **Cairn (`v3.1.0`, Apache-2.0)**: Native Linux `x86_64` multi-kernel host driving `FastHttpDomEngine`, `WorkerSpaEngine` (`process` or opt-in `thread`), Castlabs Electron native `cairn-shell` (with AI Cockpit Sidebar, offline `cairn://3d` WebGL2 PBR studio & opt-in `--tray`) + installed Chrome/Chromium (`--remote-debugging-pipe`), `FirefoxBiDiEngine`, `RemoteCdpEngine`, and `ExternalProcEngine`; 18-tool built-in `stdio` MCP server (`threejs_devtools` included); crash recovery (`kill -9`); PSL-scoped `.bin` teleport, `record`/`schedule`/`archive`/`export` workflows, & Layer 0 router guard; strictly `1` runtime dependency (`acorn`); plus 13 Three.js r186 skills + `cairn-3d-toolchain` and standalone zero-dep `@cairn/3d-studio` plugin (`plugins/cairn-3d-studio`, `14` tools incl. hardened MIT Blender bridge, excluded from `.deb`).
- **Playwright / Puppeteer (`Apache-2.0`)**: General-purpose browser test/automation libraries (separate `@playwright/mcp` server for MCP); no built-in host action policy, `TaintBit` gate, CoW `fork()`, encrypted teleport, or self-healing API playbook store.
- **Stagehand / browser-use (`MIT`)**: High-level AI agent wrappers built over CDP/Playwright; strong single-session ergonomics, but without host-enforced multi-space isolation, encrypted session teleportation, or Layer 0 desktop-CLI firewalls.
- **Upstream (`ego-lite`, MIT harness + macOS/Windows desktop app)**: The desktop project Cairn originally ported to Linux; see [Provenance & Upstream Attribution](#reference-compatibility--provenance) for full attribution and retained contract.

</details>

---

## Quick Start, `v3.1.0` Workflows, Teleport, Router & MCP Wiring

### System Requirements

- **OS & Architecture**: Linux `x86_64`. The Chrome sandbox stays enabled; Cairn never disables it.
- **Node.js**: **22 or later** (required for CLI, tests, and build).
- **Browser**: Chrome or Chromium major version **140–170** (override with `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION`). Auto-discovers `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, or `CAIRN_CHROME_BIN`. Optional Firefox `136+` enables `FirefoxBiDiEngine`.

### Install from Prebuilt `.deb` / `.zip` Releases or Source (`v3.1.0`)

Install self-contained `.deb` packages (bundling Node 22, Chrome MV3 themes, and desktop/window icons; `@cairn/3d-studio` remains standalone in `plugins/cairn-3d-studio` and is strictly excluded from `.deb`) or the `cairn-v3.1.0.zip` release archive from [GitHub Releases](https://github.com/tomato991/cairn-browser/releases):

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.1.0/cairn_3.1.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.1.0/cairn-v3.1.0.zip
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.1.0/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
sudo dpkg -i cairn_3.1.0_amd64.deb
cairn doctor
```

Or build and install from a source checkout:

```bash
git clone https://github.com/tomato991/cairn-browser.git
cd cairn-browser
sh skills/ego-browser/scripts/install-linux.sh                    # builds & installs ~/.local/bin/cairn
export PATH="$HOME/.local/bin:$PATH"                              # add to ~/.bashrc or ~/.zshrc if needed
# Or build .deb artifacts locally (add CAIRN_DEB_BUILD_COMPAT=1 for legacy ego-browser shim):
CAIRN_DEB_VERSION=3.1.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` runs **20 read-only diagnostic checks** (`node`, `chrome-binary`, `chrome-version`, `theme`, `debugging-pipe`, `display`, `proxy`, `state-dir`, `host`, `profile-isolation`, `mcp`, `disk`, `cairn-version`, `worker-spa-bundle`, `remote-cdp`, `firefox-bidi`, `external-proc`, `diff-baseline-store`, `bot-interstitial-escalation`, and `shell-runtime`). Pass `--json` or `--strict`. See [docs/release.md](docs/release.md) for upgrade, rollback, and signing details.

### Run Scripts, Control-Plane Workflows, Teleport & Router (`v3.1.0`)

```bash
# 1. Run an agent script from stdin (cairn and cairn nodejs are equivalent)
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')                  // CSS selector or snapshot ref like '@1'
EOF

# 2. Open, manage multiple windows, check, and stop the host
#    Closing the last window exits completely with 0 background processes.
cairn open                              # open a new cascaded window (Command Deck home)
cairn open https://example.com          # open URL in a tab of the active window
cairn open cairn://3d                   # open offline WebGL2 PBR 3D Studio tab
cairn open --new-window https://example.com  # force a new window for a URL
cairn open --focus                      # focus an existing window without opening a new one
cairn open --tray                       # enable opt-in System Tray (or CAIRN_TRAY=1)
cairn open --engine=chrome              # 1-flag fallback to system Chrome
cairn status
cairn stop
# Optional: CAIRN_PROCESS_PER_SITE=0 disables same-site renderer sharing in cairn-shell.

# 3. Compile a zero-plaintext self-healing playbook from a recorded trace
cairn record compile --from-json ./trace.json --id sync-orders --origin https://app.example.com --service acme --cred-style template --json
cairn record list --json
cairn record inspect --id sync-orders --json

# 4. Schedule Space-isolated background tasks with Vixie Cron & circuit breakers
cairn schedule add --name hourly-digest --expr "0 * * * *" --space research --policy read-only --playbook sync-orders --max-steps 25 --timeout-ms 30000 --json
cairn schedule next --expr "0 * * * *" --count 3 --json
cairn schedule tick --dry-run --json

# 5. Encrypted AES-256-GCM session teleportation with PSL-guarded --domain slicing
#    Managed .bin bundles avoid plaintext on disk; wildcard --domain drops __Host- cookies (use exact --domain app.feishu.cn to preserve __Host-*)
cat > ./cookies.json <<'JSON'
{"cookies":[{"name":"sid","value":"demo","domain":".feishu.cn","path":"/","secure":true,"httpOnly":true}],"origins":[]}
JSON
cairn teleport export --domain "*.feishu.cn" --from-json ./cookies.json --bundle feishu-work --yes --json
cairn teleport inspect --bundle feishu-work --json
cairn teleport import --bundle feishu-work --domain "*.feishu.cn" --out-json ./restored-session.json --yes --json
cairn teleport revoke --bundle feishu-work --yes --json

# 6. Sanitized offline snapshot archive, BM25+ search & @snap_<hex> maxTokens context assembly
cairn archive add --space research --url https://docs.example.com/guide --title "API Guide" --from-file ./guide.md --tag api --json
cairn archive search --space research --query "rate limit" --snippet --json
cairn archive context --space research --query "rate limit" --max-tokens 2000 --json
# Or pin specific snapshot IDs returned by archive add/list (expected format: @snap_<hex>):
# cairn archive context --space research --ref @snap_0123456789abcdef --max-tokens 2000 --json

# 7. Hardened multi-format artifact export (CSP HTML, formula-neutralized CSV, JSON, MD)
cairn export --format html --from-json ./rows.json --title "Daily Report" --linkify --out ./report.html --json
cairn export --format csv --from-json ./rows.json --strict-csv-numbers --bom --out ./report.csv --json

# 8. Cross-agent 3-tier router & Layer 0 private-surface firewall
#    --agents auto targets detected claude, codex, and antigravity configs
cairn router install --agents auto --dry-run --json
cairn router doctor --json
cairn router guard --tool bash --cmd "curl https://example.com" --json
```

### Connect via MCP (`cairn mcp`)

`cairn mcp` serves newline-delimited JSON-RPC 2.0 on `stdio` (`stdout` carries protocol frames only; diagnostics go to `stderr`) exposing **18 tools**:

- **12 core tools**: `browser`, `task_space`, `tabs`, `navigate`, `snapshot`, `act`, `fill_form`, `wait`, `network`, `auth_state`, `screenshot`, `pdf`
- **5 Agent-OS super-tools**: `sense`, `extract`, `playbook`, `parallel`, `diagnose`
- **1 CDP 3D inspection/editing tool**: `threejs_devtools` (7 actions: `detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`; `readOnlyHint: true` with fail-closed `EGO_POLICY_DENIED` on mutating actions when `CAIRN_MCP_READONLY=1`)

```jsonc
// Claude Desktop / Claude Code: ~/.claude.json or .mcp.json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

```jsonc
// Cursor: .cursor/mcp.json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.cairn]
command = "cairn"
args = ["mcp"]
```

Verify the MCP server directly over `stdio`:

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0.1"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n' | cairn mcp
```

Restrict the MCP surface with `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network`, or `CAIRN_MCP_DISABLE=1`. All 18 tools, schemas, timeouts, and error codes are documented in [docs/mcp.md](docs/mcp.md).

---

## Real-World Community Playbooks (ego-lite Ecosystem -> Cairn v3.1.0 Upgrades)

<p align="center">
  <img src="docs/assets/cairn-24-scenarios-landscape.svg" alt="Cairn v3.1.0 24 Real-World Community Playbooks Across 6 Verticals" width="100%" />
</p>

Across X (Chinese and global AI Agent circles) and terminal coding-agent communities (**Claude Code**, **Codex**, **Cursor**, **OpenClaw**, **Antigravity**), builders use `ego-lite` / `ego-browser` workflows to turn closed, API-less, authenticated web apps into programmable local pipelines—avoiding brittle empty-profile scripts and expensive VLM screenshot loops. When these workflows scale onto Linux servers, multi-account operations, or unattended cron schedules, **Cairn `v3.1.0`** provides a Zero-Trust upgrade with domain-scoped session isolation, covert prompt-injection scrubbing, fast-settled Tier-1 execution (process or opt-in thread), and deterministic replay.

### Top 8 High-ROI Community Spotlight Scenarios

**4-Pillar Advantage Legend:** **SEC** Security & Isolation · **SPD** Speed & Concurrency · **OPS** Ops, Data & Memory · **UX** Human Control & DOM

| Rank & ID | Scenario & Community Hook | Why Local Authenticated Spaces Matter | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- | :--- |
| **#1 `[S21]`** | **Web-Only AI Media Batch Queue** (`Jimeng` / `Kling` / `Midjourney` / `Suno`) | Many creative AI tools expose web-only credit queues without public APIs; manual prompt pasting breaks batch iteration. | **SEC** `teleport --domain` · **UX** `handOff()` · **UX** `finish(keep)` — Parallel isolated `taskSpace()` tabs track job queues concurrently; `await task.handOff()` pauses for account checks and `task.finish({ keep })` retains completed download tabs. |
| **#2 `[S01]`** | **X Bookmarks -> Local BM25+ / Obsidian Vault** (`X` / `Markdown`) | Thousands of saved posts sit trapped behind X login walls; public APIs charge steep tiers or miss thread context. | **SEC** `teleport --domain` · **SPD** `773 tok` · **OPS** `archive BM25+` — `cairn teleport --domain x.com` imports only `x.com` auth + `6/6` covert injection gate scrubs hostile replies + `cairn archive` builds searchable BM25+ `@snap_<hex>` memory. |
| **#3 `[S09]`** | **10-Space SaaS Cold-Start Directory Submissions** (Launch directories / Forms) | Indie hackers spend hours repeating product metadata across 50+ launch directories with inconsistent fields. | **SPD** `c8 50.86 ops/s` · **SPD** `0.61ms Replay` · **UX** `handOff()` — `c8 Profile x Space` isolation (`50.86 ops/s`) fills draft fields in parallel; `HostWriteBarrier` + `task.handOff()` require explicit human approval before final submit. |
| **#4 `[S17]`** | **Claude Code / Codex Live Frontend Self-Test & Fix Loop** (`localhost` / Staging) | Coding agents stall on blind code edits or slow desktop screenshot CUA loops that cannot run natively on Linux CI. | **OPS** `Linux Native` · **SPD** `773 tok` · **UX** `Shadow DOM/OOPIF` — Native Linux `x86_64` `cairn nodejs` interactive snapshots (`773 tok` 2-turn extraction) + `cairn record compile` regression playbooks (`1,552+` core tests). |
| **#5 `[S16]`** | **Month-End Multi-Portal Invoice Pull & Safe CSV Reconcile** (`Stripe` / Cloud / Ad Portals) | Finance teams log into 6–10 billing consoles monthly; raw scraped buyer/vendor notes can trigger Excel CSV formula injection. | **SEC** `Zero-Plaintext` · **SPD** `0.61ms Replay` · **OPS** `RFC-4180 CSV` — Domain-scoped `cairn teleport --domain` least-privilege billing auth + `cairn export --format csv --strict-csv-numbers --bom` (RFC-4180 formula neutralization) + CSP-hardened HTML reports. |
| **#6 `[S03]`** | **Xiaohongshu Top Notes & Comment Pain-Point Clustering** (`Xiaohongshu` / `RedNote`) | High-signal consumer pain points live inside logged-in comment threads and dynamically loaded note cards. | **SEC** `6/6 Shield` · **SPD** `773 tok` · **OPS** `RFC-4180 CSV` — Scoped domain auth keeps personal cookies isolated + `6/6` covert prompt-injection shield strips adversarial comment text + structured export for local clustering. |
| **#7 `[S20]`** | **Recruiting Multi-Keyword Screening & Shortlist Briefs** (`BOSS Zhipin` / `LinkedIn` / `Wellfound`) | Founders and hiring managers open dozens of authenticated candidate tabs manually across multiple search queries. | **SEC** `6/6 Shield` · **SEC** `HostWriteBarrier` · **OPS** `CSP HTML` — Isolated `taskSpace()` tabs extract structured candidate briefs in one `cairn nodejs` batch; human-in-the-loop review gates any outbound outreach via `task.handOff()`. |
| **#8 `[S05]`** | **Polymarket Odds & X/Reddit Sentiment Cross-Briefing** (`Polymarket` + `X` + `Reddit`) | Prediction markets move alongside niche social chatter, requiring frequent read-only cross-checks without accidental trades. | **SPD** `Tier-0 0.99ms` · **SEC** `6/6 Shield` · **OPS** `schedule read-only` — FastHttpDom Tier-0 (`0.99 ms` warm `p50`) for public market JSON/HTML + `cairn schedule add --policy read-only` fail-closed write locks + step/timeout circuit breakers. |

### 6-Vertical Coverage Matrix (`[S01]`–`[S24]`)

| Vertical | Representative Platforms | Core Auth / DOM Challenge | Primary Cairn `v3.1.0` Capabilities |
| :--- | :--- | :--- | :--- |
| **01 // Social Growth & Creator Matrix** (`S01`–`S04`) | `X`, `Xiaohongshu`, `WeChat MP`, `Zhihu`, `Jike`, `Substack` | Login-gated feeds, nested Shadow DOM rich-text editors, adversarial prompt injection in public comments. | `cairn teleport --domain`, `6/6` covert injection shield, `@N` Shadow DOM/OOPIF refs, `HostWriteBarrier`, `task.handOff()`. |
| **02 // Finance, Quant & Web3 Research** (`S05`–`S08`) | `Polymarket`, `Xueqiu`, `Eastmoney`, `TradingView`, `SEC EDGAR`, `CNINFO`, `Dune`, `DeBank`, `Arkham` | Mixed static filings + heavy SPA tables, strict zero-accidental-order guarantees, recurring unattended sweeps. | `FastHttpDomEngine` Tier-0 (`0.99 ms`), `WorkerSpaEngine` Tier-1 (`66.47 ms`), `cairn schedule --policy read-only`, `DiffBaselineStore`, `cairn archive`. |
| **03 // Indie Hacker, SaaS Growth & SEO** (`S09`–`S12`) | Launch directories, `X`, `LinkedIn`, `Product Hunt`, `HN`, `Reddit`, `GSC`, `Stripe`, `PostHog`, `Vercel` | Repetitive multi-portal forms, cross-site cookie bleed across concurrent profiles, recurring morning KPI sweeps. | `c8 Profile x Space` (`50.86 ops/s`), `WorkerSpaEngine` CoW `fork()` (`0.97 ms`), `cairn record` (`0.61 ms` warm replay), `cairn schedule`. |
| **04 // Cross-Border E-Commerce & Ops** (`S13`–`S16`) | `Amazon`, `Shopee`, `1688`, `Shopify`, custom ERPs, `Stripe`, ad/cloud billing portals | Multi-storefront SKU tracking, brittle legacy ERP forms, untrusted buyer-note cells in reconciled spreadsheets. | Parallel `taskSpace()`, `HostWriteBarrier`, `cairn export --format csv --strict-csv-numbers --bom`, zero-external-link CSP HTML. |
| **05 // Dev, Coding-Agent QA & Recruiting** (`S17`–`S20`) | `localhost`, staging apps, `GitHub`, legacy intranets, cloud consoles, `BOSS Zhipin`, `LinkedIn`, `Wellfound` | Linux CI/headless parity, flaky UI regressions without public APIs, credential leakage in saved automation scripts. | Linux `x86_64` native runtime, `cairn nodejs`, `DiffBaselineStore`, `cairn record` (`{{cred:...}}`), `1,552+` core + `77` shell + `16` 3D Studio + `40` plugin verified tests. |
| **06 // Enterprise, Life & Web-Only AI Media** (`S21`–`S24`) | `Jimeng`, `Kling`, `Midjourney`, `Suno`, `Feishu`, `Notion`, `Linear`, `Jira`, travel portals, `ArXiv`, `Scholar`, `IEEE`, `CNKI` | API-less media queues, campus/corporate SSO walls, stateful checkout/approval handoffs that must preserve tabs. | `cairn archive` (BM25+ CJK/Latin `@snap_<hex>`), `task.handOff()` + `takeOverTaskSpace()`, `task.finish({ keep })`, zero-plaintext bundles. |

### Full 24-Scenario Community Playbook Catalog (`[S01]`–`[S24]`)

Expand any vertical below to inspect all 24 non-overlapping `[COMMUNITY WORKFLOW]` blueprints and their corresponding Cairn `v3.1.0` Zero-Trust controls:

**4-Pillar Advantage Legend:** **SEC** Security & Isolation · **SPD** Speed & Concurrency · **OPS** Ops, Data & Memory · **UX** Human Control & DOM

<details>
<summary><strong>01 // Social Growth &amp; Creator Matrix ([S01]-[S04]: X Bookmarks Vault, KOL Radar, Xiaohongshu Mining, Multi-Platform Draft Sync)</strong></summary>

| ID & Scenario | Community Workflow & Pain Solved | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- |
| **`[S01]` X Bookmarks -> Local BM25+ / Obsidian Knowledge Vault** `[TOP]` | Periodically pulls newly bookmarked X threads and quoted links from an authorized session into structured local Markdown notes, rescuing insights locked behind login walls. | **SEC** `teleport --domain` · **SPD** `773 tok` · **OPS** `archive BM25+` — `cairn teleport --domain x.com` isolates `x.com` cookies from all other sites + `6/6` covert injection scrubbing + `cairn archive` BM25+ CJK/Latin indexing with `--max-tokens` `@snap_<hex>` recall. |
| **`[S02]` X KOL Timeline Radar & Human-Gated Reply Draft Queue** | Scans a curated watchlist of domain KOLs, extracts trending discussions, and drafts context-aware reply candidates without risking autonomous spam posting. | **OPS** `schedule read-only` · **UX** `handOff()` — Single-batch `cairn nodejs` interactive snapshots (`773 tok`) + `HostWriteBarrier` blocks unapproved write requests + `await task.handOff()` pauses for human review before any reply is sent. |
| **`[S03]` Xiaohongshu Top Notes & Comment Pain-Point Clustering** `[TOP]` | Extracts high-engagement note copy and reader comment threads on Xiaohongshu to surface recurring product complaints and content angles. | **SEC** `6/6 Shield` · **SPD** `773 tok` · **OPS** `RFC-4180 CSV` — Scoped domain teleport protects non-target sessions + covert prompt-injection gate cleans hidden comment baits + `cairn export --format csv --strict-csv-numbers` outputs safe clustering sheets. |
| **`[S04]` Multi-Platform Rich-Text Draft Sync** (`WeChat MP` / `Zhihu` / `Jike` / `Substack`) | Populates title, summary, and formatted body drafts across multiple creator backends whose nested Shadow DOM editors break naive selectors. | **SEC** `HostWriteBarrier` · **UX** `Shadow DOM/OOPIF` — `@N` refs traverse Shadow DOM and OOPIFs reliably + `HostWriteBarrier` prevents premature publish + `await task.handOff()` hands live draft tabs to the author for final publish confirmation. |

</details>

<details>
<summary><strong>02 // Finance, Quant &amp; Web3 Research ([S05]-[S08]: Polymarket Sentiment, Xueqiu/TradingView Brief, EDGAR/CNINFO Diff, Dune/DeBank Tables)</strong></summary>

| ID & Scenario | Community Workflow & Pain Solved | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- |
| **`[S05]` Polymarket Odds & X/Reddit Sentiment Cross-Briefing** `[TOP]` | Pairs live prediction-market implied probabilities with authenticated X and Reddit narrative velocity to produce a morning divergence digest. | **SPD** `Tier-0 0.99ms` · **SEC** `6/6 Shield` · **OPS** `schedule read-only` — Tier-0 `FastHttpDomEngine` (`0.99 ms` warm `p50`) reads public market pages with zero Chrome overhead + `cairn schedule add --policy read-only` enforces fail-closed read-only sweeps. |
| **`[S06]` Xueqiu / Eastmoney / TradingView Watchlist & Chart Snapshot Brief** | Collects logged-in watchlist movements, earnings calendar notes, and indicator states across equity portals into a single structured pre-market brief. | **SEC** `teleport --domain` · **OPS** `archive BM25+` — Isolated per-domain sessions avoid mixing brokerage and forum cookies + `cairn archive` stores dated research snapshots searchable by ticker or CJK keyword. |
| **`[S07]` SEC EDGAR (10-K/10-Q/8-K) & CNINFO Filing Diff Screening** | Monitors corporate disclosures across US SEC EDGAR and China CNINFO portals, highlighting new risk-factor paragraphs or guidance revisions. | **SPD** `Tier-0 0.99ms` · **OPS** `DiffBaselineStore` — FastHttpDom Tier-0 streaming parser handles static/SSR filing pages rapidly + `DiffBaselineStore` tracks structural section deltas + `cairn export --format html` generates offline CSP review reports. |
| **`[S08]` Authenticated Dune / DeBank / Arkham Dashboard Table Extraction** | Pulls structured wallet-flow and protocol metric tables from logged-in Web3 analytics dashboards that gate CSV downloads behind higher subscription tiers. | **SPD** `Tier-1 66.47ms` · **OPS** `RFC-4180 CSV` — `WorkerSpaEngine` (`66.47 ms` warm `p50`, `process` or opt-in `thread`) / Tier-2 authenticated Space reads rendered table rows in one script batch + `cairn export --format csv --strict-csv-numbers` preserves numeric precision safely. |

</details>

<details>
<summary><strong>03 // Indie Hacker, SaaS Growth &amp; SEO ([S09]-[S12]: 10-Space Directory Launch, Lead Enrichment, PH/HN/Reddit Mining, Founder Morning Pulse)</strong></summary>

| ID & Scenario | Community Workflow & Pain Solved | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- |
| **`[S09]` 10-Space SaaS Cold-Start Directory Submissions** `[TOP]` | Opens parallel isolated Spaces to pre-fill product name, tagline, pricing, and links across launch directories instead of repeating form entry manually. | **SPD** `c8 50.86 ops/s` · **SPD** `0.61ms Replay` · **UX** `handOff()` — `c8 Profile x Space` isolation (`50.86 ops/s`) prevents cross-site session contamination + `cairn record compile` stores reusable zero-plaintext form playbooks (`0.61 ms` warm replay) + `task.handOff()` gates final submit. |
| **`[S10]` Parallel X / LinkedIn Lead Enrichment & CRM Sync** | Enriches inbound signups or target accounts by reading public/authenticated bios and recent posts across X and LinkedIn before drafting CRM notes. | **SPD** `CoW fork() 0.97ms` · **OPS** `RFC-4180 CSV` — Concurrent `taskSpace()` isolation + `WorkerSpaEngine` CoW `fork()` (`0.97 ms` `p50`) for rapid branch evaluation + `cairn export --format csv --strict-csv-numbers` for clean CRM import. |
| **`[S11]` Product Hunt / HN / Reddit Unmet-Needs & Review Mining** | Aggregates launch comments, Show HN critiques, and niche subreddit complaints to map competitor gaps and feature requests. | **SEC** `6/6 Shield` · **OPS** `archive BM25+` — Tier-0/1 lightweight extraction lowers token footprint (`773 tok` measured 2-turn extraction) + `6/6` covert injection shield sanitizes community threads before local `cairn archive` indexing. |
| **`[S12]` Solo-Founder Morning Pulse** (`GSC` + `Stripe` + `PostHog` + `Vercel`) | Checks search impressions, MRR/churn, activation funnels, and deployment health across four authenticated SaaS dashboards in one morning run. | **OPS** `schedule read-only` · **OPS** `CSP HTML` — `cairn schedule add --policy read-only` orchestrates bounded sweeps (`--max-steps`, `--timeout-ms`) across scoped Spaces + `cairn export --format html` builds a single self-contained daily brief. |

</details>

<details>
<summary><strong>04 // Cross-Border E-Commerce &amp; Ops ([S13]-[S16]: SKU Price/Stock Watch, ERP Draft Fill, 1-3 Star Review QA, Month-End Invoice Reconcile)</strong></summary>

| ID & Scenario | Community Workflow & Pain Solved | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- |
| **`[S13]` Amazon / Shopee / 1688 Parallel SKU Price & Stock Watch** | Monitors competitor SKU pricing, Buy Box changes, and wholesale 1688 supplier stock across storefronts without opening dozens of heavy browser windows. | **OPS** `schedule read-only` · **OPS** `DiffBaselineStore` — Parallel isolated `taskSpace()` runs + `cairn schedule add --policy read-only` enforces zero accidental cart/order mutations + `DiffBaselineStore` flags price or stock-status deltas. |
| **`[S14]` Local Spec Doc -> Shopify / Custom ERP Draft Form Fill** | Reads structured product specs from local JSON/Markdown files and populates Shopify or legacy custom ERP listing forms as saved drafts. | **SEC** `HostWriteBarrier` · **UX** `handOff()` — `cairn nodejs` batches multi-field entry cleanly + `HostWriteBarrier` blocks premature live publishing + `await task.handOff()` leaves draft tabs ready for merchant sign-off. |
| **`[S15]` Multi-Channel 1–3 Star Review Clustering & Factory QA Sheet** | Collects negative storefront reviews across channels, groups defect themes (packaging, sizing, hardware faults), and produces a factory QA action sheet. | **SEC** `6/6 Shield` · **OPS** `RFC-4180 CSV` — `6/6` covert prompt-injection shield neutralizes untrusted buyer text + `cairn export --format csv --strict-csv-numbers --bom` opens cleanly in Excel with zero formula-injection risk. |
| **`[S16]` Month-End Multi-Portal Invoice Pull & Safe CSV/HTML Reconciliation** `[TOP]` | Navigates authorized billing consoles (Stripe, ad accounts, cloud vendors) to compile monthly invoice ledgers and cross-check payout totals. | **SEC** `Zero-Plaintext` · **SPD** `0.61ms Replay` · **OPS** `RFC-4180 CSV` — Domain-scoped `cairn teleport --domain` limits credential blast radius per portal + `cairn export --format csv --strict-csv-numbers` & strict CSP HTML reports provide tamper-resistant audit artifacts. |

</details>

<details>
<summary><strong>05 // Dev, Coding-Agent QA &amp; Recruiting ([S17]-[S20]: Coding-Agent Self-Test Loop, GitHub Flaky Forensics, Legacy Console Audits, Recruiting Screening)</strong></summary>

| ID & Scenario | Community Workflow & Pain Solved | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- |
| **`[S17]` Claude Code / Codex / Cursor / Antigravity Live Frontend Self-Test & Fix Loop** `[TOP]` | Gives terminal coding agents direct visibility into live `localhost` / staging DOM states, form flows, and console errors so they can verify UI fixes autonomously. | **OPS** `Linux Native` · **SPD** `773 tok` · **UX** `Shadow DOM/OOPIF` — Native Linux `x86_64` headless & headed execution (no macOS-only wrapper), compact `@N` interactive snapshots instead of PNG loops, and `cairn record` zero-plaintext regression playbooks (`1,552+` verified core tests). |
| **`[S18]` Authenticated GitHub Cross-Repo Issue & Flaky-Test Forensics** | Traverses private GitHub Issues, PR review threads, and CI failure logs across multiple org repos when REST/GraphQL tokens are restricted or incomplete. | **SEC** `teleport --domain` · **OPS** `archive BM25+` — `cairn teleport --domain github.com` scopes GitHub auth cleanly + `cairn archive` indexes sanitized failure traces for fast local `@snap_<hex>` cross-repo debugging. |
| **`[S19]` Legacy Intranet & No-API Cloud Console Audits with Persistent Diff Baselines** | Audits internal enterprise consoles, IAM policy tables, or legacy ERP status pages that expose no public API and change layout silently. | **SEC** `Zero-Plaintext` · **OPS** `DiffBaselineStore` — `DiffBaselineStore` (`diff-baselines.json`) detects unexpected UI/config drift + `cairn record compile --cred-style template` compiles zero-plaintext `{{cred:...}}` playbooks for repeat audits. |
| **`[S20]` Recruiting Multi-Keyword Screening & Shortlist Briefs** (`BOSS Zhipin` / `LinkedIn` / `Wellfound`) `[TOP]` | Searches multiple role/skill combinations across authenticated recruiting portals and compiles standardized candidate comparison sheets for hiring managers. | **SEC** `6/6 Shield` · **SEC** `HostWriteBarrier` · **OPS** `CSP HTML` — Parallel isolated `taskSpace()` sweeps + `HostWriteBarrier` / read-only guard prevents accidental candidate messages + `cairn export --format html` builds clean internal hiring review packets. |

</details>

<details>
<summary><strong>06 // Enterprise, Life &amp; Web-Only AI Media ([S21]-[S24]: AI Media Batch Queue, Feishu/Notion/Jira Sync, Travel/Ticket Handoff, Campus SSO Papers)</strong></summary>

| ID & Scenario | Community Workflow & Pain Solved | Cairn `v3.1.0` Zero-Trust Upgrade |
| :--- | :--- | :--- |
| **`[S21]` Web-Only AI Media Batch Queue** (`Jimeng` / `Kling` / `Midjourney` / `Suno`) `[TOP]` | Drives web-only generative image, video, and audio studios from a local prompt queue, polling render completion across tabs without manual copy-paste. | **SEC** `teleport --domain` · **UX** `handOff()` · **UX** `finish(keep)` — Multi-Space `taskSpace()` manages concurrent creative studios without cookie cross-talk + `await task.handOff()` handles login/credit confirmation + `task.finish({ keep })` preserves finished asset tabs. |
| **`[S22]` Feishu / Notion / Linear / Jira Cross-System Weekly Sync** | Synthesizes sprint status, blocked tickets, and doc updates across authenticated enterprise workspaces into a unified weekly engineering report. | **SEC** `HostWriteBarrier` · **OPS** `archive BM25+` — Scoped per-domain auth + `cairn archive` sanitizes and indexes cross-system notes with BM25+ CJK/Latin search + `--max-tokens` context assembly keeps LLM summaries accurate and compact. |
| **`[S23]` Multi-Space Travel / Ticket Watch & Human-in-the-Loop Checkout** | Compares routes, fare classes, and hotel availability across logged-in booking portals concurrently, stopping right before payment or passenger confirmation. | **SEC** `HostWriteBarrier` · **UX** `handOff()` — `cairn schedule add --policy read-only` runs safe fare checks + `HostWriteBarrier` prevents unauthorized bookings + `await task.handOff()` and `takeOverTaskSpace()` transfer the live tab for human checkout. |
| **`[S24]` Campus SSO ArXiv / Google Scholar / IEEE / CNKI Paper Screening & Archive** | Screens literature behind institutional SSO portals, extracts abstracts and key tables, and builds an offline, citation-ready local research library. | **SEC** `6/6 Shield` · **OPS** `archive BM25+` — Domain-scoped authenticated session + `6/6` injection sanitization + `cairn archive` BM25+ local vault with `@snap_<hex>` pointers and offline CSP HTML reading packs. |

</details>

### Architectural Upgrade Deep-Dive: Why Developers Upgrade from `ego-lite` to Cairn `v3.1.0`

<p align="center">
  <img src="docs/assets/cairn-community-playbooks.svg" alt="Cairn v3.1.0 Community Playbooks Architecture &amp; Zero-Trust Upgrade Flow" width="100%" />
</p>

> **Solving the #1 Security Concern in Chinese & Global Developer Forums**: A recurring critique of "import your whole Chrome profile" browser agents is **blast radius**—handing an autonomous LLM loop every cookie in your daily browser exposes personal banking, primary email, corporate SSO, and cloud billing sessions to a single prompt-injection payload or misbehaving script. **Cairn `v3.1.0`** eliminates full-profile exposure natively via three composable boundaries:
> 1. **`cairn teleport --domain <host>`** — PSL-guarded `AES-256-GCM` single-domain cookie slicing (`__Host-` non-downgrade, zero plaintext on disk) so an `x.com` or `github.com` Space never sees your banking or cloud cookies.
> 2. **`HostWriteBarrier`** — Physically intercepts non-idempotent network mutations (`POST`/`PUT`/`PATCH`/`DELETE`) inside speculative CoW branches and guarded tasks until an approved commit or `task.handOff()`.
> 3. **`cairn schedule --policy read-only|barrier-commit`** — Enforces fail-closed write locks plus `--max-steps` and `--timeout-ms` circuit breakers on unattended recurring jobs.

| Architectural Dimension | Raw Playwright MCP / Screenshot CUA | `ego-lite` + `ego-browser` Paradigm | Cairn `v3.1.0` Zero-Trust Linux Upgrade |
| :--- | :--- | :--- | :--- |
| **Authorized Session Continuity & Blast Radius** | Ephemeral empty profiles lose user-owned logins and repeatedly interrupt work; full-profile imports risk over-privileged cookie blast radius. | Reuses user-owned authenticated sessions inside real browser tabs and supports live human handoff for 2FA/QR prompts. | Adds PSL-guarded `AES-256-GCM` `cairn teleport --domain` single-domain slicing (`__Host-` non-downgrade, zero plaintext on disk), `task.handOff()` for interactive gates, and native Linux `x86_64` runtime. |
| **Human-Agent Concurrency & Isolation** | Multi-instance Chromium stacks consume heavy RAM, or desktop CUA steals mouse/keyboard focus. | In-process `TaskSpace` concurrency runs in background tabs without stealing human cursor focus. | Enforces `Profile x Space` (`c8`) isolation (`145.34 ms`, `50.86 ops/s`), `WorkerSpaEngine` (`process` or opt-in `thread` at `288.53 MB` `c8` RSS) CoW `fork()` (`0.88–0.97 ms` `p50`), and `HostWriteBarrier` instead of shared `browserContextId` cookies. |
| **Batch Execution vs. Per-Step Round Trips** | One LLM `tool_call` per click/type stalls multi-step forms behind serial network/model round trips. | Batches multi-step DOM flows inside a single `ego-browser nodejs <<'EOF'` heredoc script. | Routes lightweight flows through Tier-0 (`0.99 ms` warm `p50`) / Tier-1 (`66.47 ms` warm `p50`) and compiles traces via `cairn record` into zero-plaintext self-healing playbooks (`0.61 ms` warm replay). |
| **Semantic Snapshots vs. Raw HTML/Screenshots** | Raw HTML bloats prompts; Vision CUA transports `1,105`–`1,229` image tokens/step (`p50=69.12 ms` PNG transport) before VLM reasoning. | Compact accessibility/text snapshots with `@N` refs traverse Shadow DOM and cross-origin iframes. | Delivers `773 tok` 2-turn extraction (`[MEASURED]`, `matrix-harness-latest.json`), `6/6 (100%)` covert prompt-injection scrubbing, `cairn archive` BM25+ memory, and `cairn export` CSP/RFC-4180 outputs. |

### 6 Verified Copy-Pasteable Starter Recipes

Every command, flag, and JS helper below is verified against Cairn `v3.1.0` source:

1. **X Bookmarks & Logged-In Social Pulse -> Scoped Teleport + Local BM25+ Archive (`[S01]` / `[S02]`)**

```bash
# Slice ONLY x.com cookies into an encrypted .bin bundle (zero plaintext on disk)
cairn teleport export --domain x.com --from-json ./cookies.json --bundle x-pulse --yes --json
cairn teleport import --bundle x-pulse --domain x.com --out-json ./x-session.json --yes --json

# Pull an interactive snapshot from your authorized X bookmarks tab in one batch
cairn nodejs <<'EOF'
const task = await taskSpace('x-pulse')
const page = task.page('p1')
await page.goto('https://x.com/i/bookmarks')
console.log(await page.snapshot({ mode: 'interactive' }))
await task.finish({ keep: [] })
EOF

# Archive the extracted notes into local BM25+ memory for Obsidian / RAG recall
cairn archive add --space x-vault --url https://x.com/i/bookmarks --title "X Bookmarks Digest" --from-file ./bookmarks.md --tag x-bookmarks --json
cairn archive search --space x-vault --query "agent workflow" --snippet --json
```

2. **Parallel Multi-Space Batch Workflow (SaaS Directories / Web-Only AI Media Queue) with Human Handoff (`[S09]` / `[S21]`)**

```bash
# Run isolated concurrent Spaces without cross-site cookie bleed; pause for human approval
cairn nodejs <<'EOF'
const [dirSpace, mediaSpace] = await Promise.all([
  taskSpace('saas-directory-batch'),
  taskSpace('ai-media-queue'),
])

const dirPage = dirSpace.page('p1')
const mediaPage = mediaSpace.page('p1')

await Promise.all([
  dirPage.goto('https://directory.example.com/submit'),
  mediaPage.goto('https://studio.example.com/create'),
])

console.log('DIR:', await dirPage.snapshot({ mode: 'interactive' }))
console.log('MEDIA:', await mediaPage.snapshot({ mode: 'interactive' }))

// Pause before final submit or paid credit generation so a human approves live
await dirSpace.handOff()
await mediaSpace.handOff()

// Keep the media queue tab open to inspect finished renders; close the directory tab
await dirSpace.finish({ keep: [] })
await mediaSpace.finish({ keep: ['p1'] })
EOF
```

3. **Coding Agent Live Frontend Auto-QA & Zero-Plaintext Playbook Compile (`[S17]` / `[S19]`)**

```bash
# Run native Linux UI verification (zero VLM PNG loop)
cairn nodejs <<'EOF'
const task = await taskSpace('ui-qa')
const page = task.page('p1')
await page.goto('http://localhost:5173/checkout')
console.log(await page.snapshot({ mode: 'interactive' }))
await task.finish({ keep: [] })
EOF

# Distill a recorded trace into a secret-scrubbed ({{cred:...}}) self-healing playbook
cairn record compile --from-json ./trace.json --id checkout-qa --origin http://localhost:5173 --service local-app --cred-style template --json
cairn record list --json
cairn record inspect --id checkout-qa --json
```

4. **Guarded Read-Only Cron Sweeps (Polymarket / Pricing) & Safe Finance CSV/HTML Export (`[S05]` / `[S13]` / `[S16]`)**

```bash
# Schedule a fail-closed read-only sweep with strict step and timeout circuit breakers
cairn schedule add --name morning-market-watch --expr "30 8 * * *" --space market-watch --policy read-only --playbook sync-pricing --max-steps 25 --timeout-ms 30000 --json
cairn schedule list --json
cairn schedule tick --dry-run --json

# Export reconciled invoices/prices with RFC-4180 formula neutralization and strict CSP HTML
cairn export --format csv --from-json ./orders.json --strict-csv-numbers --bom --out ./reconcile.csv --json
cairn export --format html --from-json ./orders.json --title "Reconciliation Report" --linkify --out ./reconcile.html --json
```

5. **SSO Enterprise & Academic Knowledge Archive with Token-Budgeted `@snap_<hex>` Context (`[S06]` / `[S22]` / `[S24]`)**

```bash
# Index sanitized SSO docs or academic papers into an isolated BM25+ Space vault
cairn archive add --space research-sso --url https://docs.example.com/weekly-rfc --title "Weekly Architecture & Paper Notes" --from-file ./notes.md --tag sso-digest --json
cairn archive list --space research-sso --json
cairn archive search --space research-sso --query "isolation boundary" --snippet --json

# Assemble a bounded @snap_<hex> context payload ready for downstream LLM synthesis
cairn archive context --space research-sso --query "isolation boundary" --max-tokens 2000 --json
```

6. **2FA / Checkout / Publish Human-in-the-Loop Handoff & Anomaly Tab Retention (`[S04]` / `[S14]` / `[S23]`)**

```bash
# Pause whenever interactive 2FA, QR login, final publish, or checkout payment is required
cairn nodejs <<'EOF'
const task = await taskSpace('checkout-or-publish')
const page = task.page('p1')
await page.goto('https://app.example.com/draft')
console.log(await page.snapshot({ mode: 'interactive' }))

// Transfer live control to the human operator for 2FA, review, or final checkout
await task.handOff()

// Resume the same Space programmatically if further read-only verification is needed
const resumed = await takeOverTaskSpace('checkout-or-publish')
const hasAnomaly = false
await resumed.finish({ keep: hasAnomaly ? ['p1'] : [] })
EOF
```

> **Honest Source Scope & Authorized-Session Boundary Note**:
> - **`[COMMUNITY WORKFLOW]` vs. Cairn `[MEASURED]`**: The 24 community playbooks (`[S01]`–`[S24]`) synthesize publicly shared developer workflows from X (Chinese and global AI Agent communities), upstream `ego-lite` docs and site learnings (`skills/ego-browser/learnings/{x-com,github,google}`), and public technical discussions. Every quantitative Cairn figure cited in this section (Tier-0 `0.99 ms`, Tier-1 `66.47 ms` warm / `66.91 ms` cold, CoW `fork()` `0.97 ms`, `c8` `50.86 ops/s`, `773 tok`, `6/6` covert injection shield, `0.61 ms` warm playbook replay, `1,552+` core + `77` shell + `16` 3D Studio + `40` plugin verified tests) is strictly bound to `[MEASURED]` repository artifacts ([`matrix-harness-latest.json`](package/cairn/scripts/bench/artifacts/matrix-harness-latest.json) and [`playbook-heal-100-latest.json`](package/cairn/scripts/bench/artifacts/playbook-heal-100-latest.json)); unmeasured third-party RAM or speedup claims are never presented as Cairn benchmarks.
> - **Authorized-Session & Human-in-the-Loop Boundary**: Cairn does not defeat or bypass CAPTCHAs, Cloudflare Turnstile, proof-of-work challenges, or site anti-bot controls. All workflows operate strictly on user-owned authorized sessions within each platform's permitted scope, and pause cleanly via `await task.handOff()` whenever interactive verification, 2FA, QR login, final publishing, or checkout payment requires human action.

---

## Tri-Tier Adaptive Engine, CoW `fork()` & Cross-Agent Router

Cairn `v3.1.0` sits above raw CDP behind a semantic **`CairnEngine` SPI** (`package/cairn/src/engine/spi.ts`, `package/cairn/src/engine/router.ts`) with predictive route caching (`v1.4.0`) and a top-level **3-tier cross-agent router** (`package/cairn/src/router.ts`). `HybridEngineRouter` dispatches each navigation to the lightest kernel capable of handling the page cleanly, escalating statefully via **`PortableSessionBundle`** (`schemaVersion: "1.0"`, preserving `HttpOnly` cookies, pre-JS `localStorage`/`sessionStorage`, `ephemeralDomDraft`, and `taintManifest`) when hydration, layout, WebGL/canvas, rich editors, or WAF/human gates require a heavier tier.

```text
agent / MCP host (18 tools, stdin JS SDK, or cairn router guard Layer 0 firewall)
       │
       ▼  HybridEngineRouter (enginePreference: auto | fast-http | worker-spa | chrome-cdp | firefox-bidi | remote-cdp | external-proc)
       ├── Tier-0: FastHttpDomEngine      ── static SSR, docs, JSON-LD, __NEXT_DATA__, HTTP-200 bot/PoW interstitial signals (0 Chrome, 0.99 ms warm)
       │        │  escalate on JS mount / empty tree / bot_check via PortableSessionBundle
       ├── Tier-1: WorkerSpaEngine        ── child_process.fork (or opt-in worker_threads) + VM realm + 2D AABB Layout + Causal Quiescence + CoW fork() (0.97 ms) & HostWriteBarrier
       │        │  escalate on post-quiescence empty DOM / WebGL / rich editor / WAF / human gate via PortableSessionBundle
       ├── Tier-1b: FirefoxBiDiEngine     ── W3C WebDriver BiDi (isolated storageKey userContext + sourceOrigin cookie partitioning)
       └── Tier-2: Full Browser Kernels   ── ChromeCdpEngine (--remote-debugging-pipe) | RemoteCdpEngine (WS) | ExternalProcEngine (cairn-ext-v1)
```

| Tier & Kernel | Engine ID | Runtime & Isolation Mechanism | When Selected / Escalated |
| :--- | :--- | :--- | :--- |
| **Tier-0** (`FastHttpDomEngine`) | `fast-http` | Zero-Chrome HTTP/HTML streaming parser, CSS visibility filter, inline JSON-LD/RSC extractor, `TaintBit`, monotonic `epoch`. | Default for static/SSR docs & JSON payloads; `evaluateEscalationSignals()` escalates on SPA mounts (`#root`, `#__next`, `#__nuxt`, `#svelte`, `#___gatsby`, `<app-root>`), WebGL, or HTTP-200 bot/Anubis-PoW interstitials (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`). |
| **Tier-1** (`WorkerSpaEngine`) | `worker-spa` | `isolationMode: "process"` (`child_process.fork` + `--max-old-space-size` + stripped `env`, default) or opt-in `isolationMode: "thread"` (`node:worker_threads`, `154.76 MB` single-process / `288.53 MB` `c8` RSS), `node:vm` realm, host SSRF/CookieJar proxy, causal zero-idle `Quiescence` (`vueVirtualScroll` `4.718 ms`, `tier1DelayedSpa` `44.693 ms`), & `layout-2d.ts` AABB occlusion (`0.752 ms` 5-warmup / `0.365 ms` TurboFan). | Escalated SPAs, forms, virtual scroll lists, modal occlusion checks, **speculative CoW `fork()`** guarded by **`HostWriteBarrier`**, and post-quiescence empty-DOM escalation (`0` `empty_dom` false-greens). |
| **Tier-1b** (`FirefoxBiDiEngine`) | `firefox-bidi` | Native W3C WebDriver BiDi engine with isolated `storageKey` (`userContext` + `sourceOrigin`) cookie partitioning and `HttpOnly` normalization. | Multi-vendor Firefox `136.0+` automation and bidirectional `FirefoxBiDiEngine <-> FastHttpDomEngine` cookie migration (`npm run firefox-bidi:e2e`). |
| **Tier-2 Primary** (`ChromeCdpEngine`) | `chrome-cdp` | Persistent Linux Chrome/Chromium owned over `--remote-debugging-pipe` (no TCP debug port), elastic `Profile x Space` isolation & `kill -9` supervisor. | Full desktop Chrome fidelity, `sessionStateHydrate`, OOPIF snapshots, screenshots/PDF, MV3 themes, and user handoff. |
| **Tier-2 WS** (`RemoteCdpEngine`) | `remote-cdp` | Zero-dependency RFC 6455 WebSocket client (`package/cairn/src/engine/ws-lite.ts`) discovering `/json/version` over `httpEndpoint`. | Attaching to remote or headless Chrome instances without Playwright/Puppeteer deps. |
| **Tier-2 IPC** (`ExternalProcEngine`) | `external-proc` | Out-of-process `cairn-ext-v1` NDJSON over `stdio` or `unix` domain sockets with sanitized `env` and restart watchdog. | MIT/AGPL license firewall for third-party/external engines ([docs/external-proc-protocol.md](docs/external-proc-protocol.md)). |

### Speculative CoW `fork()` & `HostWriteBarrier`

Agents exploring multi-branch workflows (Tree-of-Thoughts) can clone a `WorkerSpaPage` in sub-2 ms without hitting live backends prematurely:

1. **`tabs({ action: "fork" })` / `page.fork()`**: Spawns an isolated CoW VM branch (`p50=0.97 ms` process / `0.88 ms` thread in `matrix-harness-latest.json`) while preserving parent `localStorage`, DOM state, and `HttpOnly` cookie jar isolation.
2. **`HostWriteBarrier`**: Intercepts non-idempotent network mutations (`POST`, `PUT`, `PATCH`, `DELETE`) inside speculative forks, recording mutation receipts without dispatching them to origin servers.
3. **`fork_inspect` / `fork_commit` / `fork_discard`**: Inspect captured mutations, selectively commit approved `mutationIds` with host `HttpOnly` cookie jar replay (`discardAfterCommit`), or discard the branch with **0 origin misfires**. _(Scope boundary: CoW reverts in-memory DOM/JS state and blocks uncommitted mutating fetches; already-committed external side effects or Tier-2 browser processes cannot be undone by memory CoW alone.)_

---

## Agent-OS & Self-Healing Causal Playbooks

<div align="center">

<img src="docs/assets/cairn-agent-os-self-healing.svg" alt="Cairn v3.1.0 Agent-OS and Self-Healing Causal Playbooks" width="100%" />

</div>

Cairn's Agent-OS layers seven deterministic, zero-external-LLM cognitive primitives over the 18-tool MCP surface (`12` enhanced core tools + `5` Agent-OS super-tools + `1` CDP 3D devtools `threejs_devtools`; `9` `readOnlyHint` tools; `additionalProperties: false`; `assertSafeToolSurface()` verified):

| Super-Tool | SDK / MCP Surface | What It Does |
| :--- | :--- | :--- |
| **`sense`** | `page.sense(opts)` / MCP `sense` | Single-pass perception (`lite` ~450 / `balanced` ~1200 / `pro` ~3000 tokens): classifies archetype, flags safe-to-dismiss overlays, scans visible + hidden DOM nodes for prompt injection (`TaintBit`), detects non-bypassable human gates (`handoff`), and summarizes forms/APIs. |
| **`extract`** | `page.extract(opts)` / MCP `extract` | Schema-driven extractor prioritizing JSON APIs and Schema.org JSON-LD before HTML tables, repeating card groups, and readable Markdown — with multi-page pagination and deduplication in one call. |
| **`discoverApis` / `queryApi`** | `page.discoverApis()` / MCP `network` (`op=discover` / `op=query`) | Filters analytics/telemetry noise, ranks rich JSON/GraphQL endpoints, infers JSON schemas, projects fields (`pick`/`where`), and strips sensitive keys. |
| **`smartFill` / `actWithIntent`** | `page.smartFill()` / MCP `act` & `fill_form` | Auto-dismisses non-destructive overlays (never payment/delete/CAPTCHA), fuzzy-matches form fields and intent targets with ambiguity gates, redacts credentials, and checks post-conditions (`verify`). |
| **`playbook`** | `task.playbook()` / MCP `playbook` | Compiles parameterized multi-step flows and manages persistent browserless causal API playbooks (`api_list`, `api_inspect`, `api_delete`, `api_run`) with host-only `credentialProvider`. |
| **`parallel`** | `task.parallel(opts)` / MCP `parallel` | Bounded concurrent fan-out (`extract`, `sense`, or `text`) across validated `http`/`https` URLs with strict token budgets and zero tab leaks. |
| **`diagnose`** | `page.diagnose()` / MCP `diagnose` | Inspects per-space action history for consecutive stuck loops, validation failures, 4xx/5xx responses, and CAPTCHA/MFA/OAuth/payment gates, returning `recommendedNextCalls`. |

### Self-Healing Causal Playbooks (`CausalPlaybookStoreV2` & `runDistilledOrHeal()`)

When an agent explores a site in `WorkerSpaEngine` or `ChromeCdpEngine`, `CausalApiTapRecorder` observes causal API calls and `distillApiPlaybook()` compiles an SSRF-guarded, browserless HTTP replay plan:

- **Zero-Plaintext Atomic Persistence (`CausalPlaybookStoreV2`)**: Persists distilled playbooks under `$CAIRN_LINUX_STATE_DIR/playbooks-api/` (compat alias `$EGO_LINUX_STATE_DIR/playbooks-api/`) with `0o700` directories and `0o600` files, validating strict IDs (`/^[A-Za-z0-9._-]{1,96}$/`). `assertZeroPlaintextPlaybook()` fails closed (writing zero bytes) if it detects `cookie`/`set-cookie`, un-placeholdered auth headers/keys/queries, JWTs, `ghp_`, `sk-`, `AKIA`, literal `Bearer`, or invalid `{{cred:...}}` references.
- **Schema-Drift Detection & Auto-Heal (`runDistilledOrHeal()`)**: Validates replay responses with recursive `validateResponseAgainstSchema()`. On `401`, `403`, `410`, `status_mismatch`, `schema_drift`, or `missing_extractor`, it triggers fallback `reRecord`, re-distills, and writes a version-bumped healing update automatically (`autoHeal: false` fails closed).

---

## Command Deck, 6 Studio Themes & Host-Enforced Security Model

<div align="center">

<img src="docs/assets/cairn-themes-and-security.svg" alt="Cairn v3.1.0 6 Studio Themes and Host Security Model" width="100%" />

</div>

### Luminous Obsidian Waystone & 6 Studio Themes

Cairn ships the **Luminous Obsidian Waystone** emblem (`docs/assets/cairn.svg` and transparent-corner `cairn-{128,256,512}.png` icons with X11 `_NET_WM_ICON` and hicolor icon-cache refresh), a zero-CDN **Command Deck** home page (`package/cairn/assets/home.html`) with live **Theme Studio** miniature previews, a top-right **Cairn Control Menu** (`⋮` / shortcut `M`), a `Cmd/Ctrl+K` Command Palette, and an in-page Agent Telemetry HUD (`package/cairn/src/overlay-design.ts`).

The Chrome tab strip, toolbar, new-tab chrome, and Command Deck stay synchronized across **6 curated WCAG `>= 4.5:1` studio themes** plus `system` auto-follow:

| Theme ID | Display Name | Tone | Aesthetic Palette |
| :--- | :--- | :--- | :--- |
| `dark` _(default)_ | **Obsidian** | Dark | Deep obsidian `#0B0D12` with cyan `#64D2FF` and emerald `#34D399` |
| `light` | **Alabaster** | Light | Gallery porcelain `#F2F4F8` / `#FFFFFF` with sapphire `#0284C7` |
| `aurora` | **Aurora** | Dark | Midnight navy `#070D16` with teal `#2DD4BF` |
| `amber` | **Noir Gold** | Dark | Warm espresso charcoal `#100D0B` with champagne gold `#F5B041` |
| `crimson` | **Velvet Rose** | Dark | Dark plum `#110A0E` with rose `#F472B6` |
| `paper` | **Sandstone** | Light | Warm limestone `#F1ECE4` with terracotta `#B45309` |
| `system` | **System** | Auto | Follows OS `prefers-color-scheme: dark` → `dark` (Obsidian) / `light` → `light` (Alabaster) |

```bash
cairn theme aurora                    # persist theme via fast-path (instant / zero-restart on native shell; syncs MV3 on Chrome)
CAIRN_THEME=amber cairn open          # override theme for a single launch
CAIRN_THEME_SWITCH=0 cairn open       # limit theme toggle to the current page without restarting the shell
```

### Host-Enforced Security Model (Untrusted Content & Cross-Agent Boundary)

The agent may act with the operator's logged-in browser state while page content is attacker-controlled. Cairn therefore enforces layered defenses **outside the LLM prompt**:

- **Encrypted Teleport & `__Host-` Cookie Contract (`package/cairn/src/teleport.ts`, `package/cairn/src/linux/cookies.ts`)**: `cairn teleport` encrypts managed session bundles at rest with `AES-256-GCM` (`0o600`, `zeroPlaintextOnDisk: true` for `<stateDir>/storage/<bundleId>.bin`, keyed by `CAIRN_COOKIE_KEY` / `EGO_COOKIE_KEY` or `0o600` `<stateDir>/.key`; caller-supplied `--from-json`/`--out-json` paths remain caller-managed plaintext), requires explicit `--yes` confirmation for mutating actions, normalizes `__Host-` cookies (`path="/"`, `secure=true`, `domain=""`), and under `strictHostPrefix` drops subdomain, leading-dot, non-loopback-HTTP, and cross-origin `__Host-` promotion attacks (`4/4` blocked).
- **Layer 0 Cross-Agent Private-Surface Guard (`package/cairn/src/router.ts`)**: Normalizes inputs (`NFKC` + `\p{Cf}` format-character stripping) and fails closed against interpreter inline eval (`node`/`perl`/`ruby`/`osascript` `-e`/`--eval`), shell piping/redirection, and stdin smuggling (`8/8` adversarial vectors blocked, `0/2` benign false positives).
- **Monotonic `snapshotEpoch` & Frame-Origin Ref Binding (`package/cairn/src/page-ref-registry.ts`, `package/cairn/src/linux/stale-heal.ts`)**: Rejects stale or cross-origin/opaque-origin (`null`/`sandbox`) ref reuse (`4/4` drift attacks blocked) so a navigated or adversarial frame cannot hijack an element ref.
- **Host-Resolved `cred://` Handles, Multi-Encoding Redaction & L2 Egress Dual-Gate (`package/cairn/src/security/credential-store.ts`, `package/cairn/src/security/action-policy.ts`, `package/cairn/src/linux/host.ts`)**: Resolves `cred://` and `{{cred:...}}` handles host-side in precedence order (`CAIRN_CRED_*` / `EGO_CRED_*` env → Linux `secret-tool` → `AES-256-GCM` `credentials.enc` keyed via `CAIRN_CREDENTIAL_KEY` / OS Keychain `secret-tool` or macOS `/usr/bin/security -i`, falling back to `0o600` `.credkey` in `auto` mode unless `CAIRN_CREDENTIAL_KEYCHAIN=require` is set) without exposing secrets to prompts; applies linear-time redaction across raw, URL/double-URL, `k=0,1,2` Base64/Base64URL (`%`-encoded), and Hex; enforces L2 tainted dual-gate egress blocking (including GraphQL `mutation` scanning) and default-on WebRTC non-proxied UDP blocking.
- **Default-Deny Isolation, SSRF & Anti-Taint Guards**: Downloads, uploads, dialogs, and permissions default-deny with `realpath` checks and `0o600` JSONL audit logs (hash-chained in `strict` mode); SSRF blocks private/loopback targets by default; hidden-text prompt injections trigger `TaintBit` stripping (`6/6` covert vectors blocked vs `3/6` in tested competitors).
- **Hard Boundaries**: No JavaScript-level fingerprint spoofing, no `Runtime.enable` on every target, no CAPTCHA/anti-bot bypass (`handoff` only), and no Chrome sandbox disabling.

> **Threat Model Boundary**: This model mediates untrusted web content and untrusted agent/CLI inputs at the host boundary (default `CAIRN_BROWSER_SECURITY=balanced`); it does **not** defend against another process running as the same OS UID (which can read `0o600` state files, `.key`/`.credkey` fallbacks, or process memory/env). Set `CAIRN_CREDENTIAL_KEYCHAIN=require` and `CAIRN_COOKIE_KEY` (compat alias `EGO_COOKIE_KEY`) to eliminate on-disk keyfiles. See [SECURITY.md](SECURITY.md) for the full threat model and private vulnerability disclosure.

---

## Feature & Source Map

| Capability | Where |
| :--- | :--- |
| Linux host: one Chrome per state directory, owned over `--remote-debugging-pipe` (no TCP debug port) | `package/cairn/src/linux/host.ts`, `cairn open/stop/status` |
| Elastic `Profile x Space` isolation (`16`–`128` RAM-aware tab limits), `PriorityAgedSemaphore`, Linux PSS `60s/120%` reclaim & `workspaceLock()` | `package/cairn/src/linux/task-spaces.ts`, `package/cairn/src/linux/locks.ts`, `package/cairn/src/linux/profiles.ts`, `CAIRN_PROFILE_ISOLATION` |
| Zero-plaintext `.bin` `AES-256-GCM` session teleportation, PSL-guarded `--domain` slicing & strict `__Host-` cookie validator | `package/cairn/src/teleport.ts`, `package/cairn/src/linux/cookies.ts`, `cairn teleport` (`export` / `import` / `inspect` / `revoke`) |
| Zero-plaintext demonstration-to-playbook compiler & linear secret scrubber | `package/cairn/src/record-playbook.ts`, `cairn record` (`compile` / `list` / `inspect` / `delete`) |
| Space-isolated Vixie Cron & `@every` scheduler with fail-closed `barrier-commit` & `maxSteps` circuit breaker | `package/cairn/src/scheduler.ts`, `cairn schedule` (`add` / `list` / `get` / `pause` / `resume` / `remove` / `next` / `tick`) |
| Covert-injection sanitized offline snapshot archive, local BM25+ search & `@id` `maxTokens` context assembly | `package/cairn/src/snapshot-archive.ts`, `cairn archive` (`add` / `list` / `get` / `delete` / `search` / `context`) |
| Hardened multi-format artifact exporter (CSP `script-src 'none'` HTML, formula-neutralized RFC-4180 CSV, JSON, MD) | `package/cairn/src/artifact-export.ts`, `cairn export` (`--format html\|csv\|json\|md`) |
| 3-tier cross-agent router (`tier1_cli_api` / `tier2_cairn_web` / `tier3_cua_desktop`) & Layer 0 fail-closed guard | `package/cairn/src/router.ts`, `cairn router` (`install` / `doctor` / `guard`) |
| Monotonic `snapshotEpoch` + frame-origin ref registry & fail-closed opaque-origin stale-ref healing | `package/cairn/src/page-ref-registry.ts`, `package/cairn/src/linux/stale-heal.ts`, `package/cairn/src/linux/ref-fingerprint.ts` |
| Tri-tier adaptive kernel router (`FastHttpDomEngine` → `WorkerSpaEngine` → `ChromeCdpEngine`), predictive route cache & `PortableSessionBundle` | `package/cairn/src/engine/spi.ts`, `package/cairn/src/engine/router.ts`, `package/cairn/src/engine/fast-http-engine.ts`, `package/cairn/src/engine/worker-spa-engine.ts`, `package/cairn/src/engine/chrome-cdp-engine.ts`, `package/cairn/src/engine/escalation.ts` |
| Speculative CoW `WorkerSpaPage.fork()`, `HostWriteBarrier` (`fork_inspect`/`fork_commit`/`fork_discard`) & 2D AABB layout | `package/cairn/src/engine/worker-spa-engine.ts`, `package/cairn/src/engine/write-barrier.ts`, `package/cairn/src/engine/layout-2d.ts` |
| Zero-dep RFC 6455 `RemoteCdpEngine`, live-verified `FirefoxBiDiEngine` & out-of-process `ExternalProcEngine` (`cairn-ext-v1`) | `package/cairn/src/engine/remote-cdp-engine.ts`, `package/cairn/src/engine/firefox-bidi-engine.ts`, `package/cairn/src/engine/external-proc-engine.ts`, `package/cairn/src/engine/ws-lite.ts`, [docs/external-proc-protocol.md](docs/external-proc-protocol.md) |
| Self-healing causal API playbooks (`CausalApiTapRecorder`, `CausalPlaybookStoreV2`, `runDistilledOrHeal()`, `0o700`/`0o600` zero-plaintext) | `package/cairn/src/engine/causal-api-tap.ts`, `package/cairn/src/engine/causal-playbook-store.ts` |
| Host-resolved OS Keychain `cred://` / `{{cred:...}}` store, multi-encoding secret redaction, L2 tainted egress dual-gate & PQC TLS probe | `package/cairn/src/security/credential-store.ts`, `package/cairn/src/security/action-policy.ts`, `package/cairn/scripts/bench/pqc-tls-probe.mjs` |
| Unified 6-competitor × 5-engine × Table 3 + 4B LLM matrix benchmark harness | `package/cairn/scripts/bench/matrix-harness-bench.mjs`, `package/cairn/scripts/bench/artifacts/matrix-harness-latest.json`, `npm run bench:matrix` |
| Snapshot modes (`full`/`interactive`/`text`), viewport-first capture, persistent diff baselines (`0o600`), OOPIF & semantic table compression | `package/cairn/src/linux/diff-baseline-store.ts`, `package/cairn/src/linux/snapshot-diff.ts`, `package/cairn/src/linux/snapshot-ax.ts`, `package/cairn/src/linux/snapshot-semantic.ts` |
| MCP stdio server with 18 tools (`12` core + `5` Agent-OS + `threejs_devtools` CDP 3D devtools + `enginePreference` + `fork_*` + `api_*`) | `cairn mcp`, `package/cairn/src/mcp/tools.ts`, `package/cairn/src/mcp/threejs-devtools.ts`, `package/cairn/src/mcp/runtime.ts`, [docs/mcp.md](docs/mcp.md) |
| Agent-OS super-tools (`sense`, `extract`, `discoverApis`/`queryApi`, `smartFill`, `actWithIntent`, `playbook`, `parallel`, `diagnose`) | `package/cairn/src/agent-os/`, `npm run bench:agent`, `npm run agent-os:e2e` |
| Crash recovery (`kill -9` space/tab restore), action diff receipts, `page.batch()`, `page.prewarm()`, & 20-check `cairn doctor` | `package/cairn/src/linux/supervisor.ts`, `package/cairn/src/linux/instance-supervisor.ts`, `package/cairn/src/linux/doctor.ts` |
| Telemetry overlay, set-of-marks screenshots, Command Deck, Control Menu (`M`) & 6 Studio Themes | `cairn theme`, `page.overlay()`, `package/cairn/assets/home.html`, `package/cairn/src/overlay-design.ts` |
| Native `cairn-shell` AI Cockpit Sidebar (`Ctrl+Shift+A`, zero-trust loopback LLM bridge, Obsidian/Paper, 200-msg ring cap, `3D Studio` launcher), offline `cairn://3d` WebGL2 PBR studio (`window.__cairnThreeDevTools` v1, `idleDrawDelta === 0`, GLB/OBJ/STL) & opt-in System Tray (`--tray` / `CAIRN_TRAY=1`) | `package/cairn-shell/`, `package/cairn-shell/src/studio/`, `cairn open cairn://3d`, `cairn open --tray` |
| Standalone zero-dep `@cairn/3d-studio` plugin (pure-JS CSG, GLB/STL/OBJ, offline WebGL2 preview, clean-room MIT process-isolated Blender bridge `7 -> 14` typed tools, `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1`, 8-IOC StealC v2 guard; excluded from `.deb`) & 13 Three.js r186 skills + `cairn-3d-toolchain` | `plugins/cairn-3d-studio`, `skills/cairn-3d-toolchain/`, `skills/threejs-*/` |

---

## Reference, Compatibility & Provenance

<details>
<summary><strong>Configuration (<code>CAIRN_*</code> &amp; <code>EGO_*</code>) and <code>ego-browser</code> Compatibility Contract</strong></summary>

`CAIRN_*` is the primary environment prefix. Every `CAIRN_X` maps to the compatible `EGO_X` before the harness reads configuration; an explicit `CAIRN_X` wins when both are set. An `EGO_*`-only setting still works with a one-time deprecation warning on `stderr`.

```bash
CAIRN_CHROME_BIN=/usr/bin/google-chrome cairn doctor
CAIRN_BROWSER_SECURITY=balanced cairn <<'JS'
const task = await taskSpace('policy-demo')
JS
CAIRN_LINUX_HEADLESS=1 cairn status
```

Key environment variables: `CAIRN_LINUX_HEADLESS=1`, `CAIRN_PROFILE_DIR`, `CAIRN_PROFILE_ISOLATION=1` (enables profile-isolation mode; per-space runtime modes are `taskSpace({ isolation: 'shared' | 'ephemeral' | 'profile' })`), `CAIRN_SPACE_READ_CONCURRENCY` (default `6`), `CAIRN_BROWSER_SECURITY=strict|balanced|open` (default `balanced`), `CAIRN_CREDENTIAL_REFS=0`, `CAIRN_CREDENTIAL_KEYCHAIN=auto|require|off`, `CAIRN_CREDENTIAL_KEY`, `CAIRN_CREDENTIAL_DIR`, `CAIRN_COOKIE_KEY` (compat alias `EGO_COOKIE_KEY`), `CAIRN_MCP_DISABLE=1`, `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS`, `CAIRN_THEME`, `CAIRN_PERSIST_DIFF_BASELINES=0`.

**Kept for compatibility:**

- the v2 `TaskSpace` / `Page` API and v1 global helpers (`globalThis.ego` and all 16 helper methods),
- the `role "name" [ref=N]` snapshot line format and ref semantics,
- the agent Skill printed by `cairn skill` (alias: `ego-browser skill`),
- the `ego-browser` command name (opt-in via `CAIRN_DEB_BUILD_COMPAT=1` / `cairn-ego-compat` or `cairn-compat`) and `EGO_*` environment variable aliases.

**Different from the upstream macOS/Windows app:**

- No native desktop Spaces UI or `ego://` protocol pages; handoff and takeover are CLI/API calls.
- Profiles are synthetic (`Default` plus per-profile directories); personal Chrome profiles are never auto-imported.
- `loc=` locators are best-effort conveniences; refs remain the contract.

</details>

<details>
<summary><strong><code>v3.1.0</code> Stability Contract &amp; Current Limitations</strong></summary>

**Stable under semantic compatibility** (changes require a major release):

- the 16 helper methods,
- the `role "name" [ref=N]` snapshot format and ref semantics,
- the `cairn` CLI and its subcommands (`nodejs`, `mcp`, `skill`, `doctor`, `status`, `stop`, `theme`, `open`, `teleport`, `router`, `record`, `schedule`, `archive`, `export`).

**Experimental** (may evolve across `2.x` minor releases with release notes):

- profile isolation (`CAIRN_PROFILE_ISOLATION=1` and `taskSpace({ isolation })` modes `shared|ephemeral|profile`),
- MCP tool names and JSON schemas,
- semantic/diff snapshot options,
- security policy defaults, teleport bundle schema extensions, and router policy rules.

**Current limitations:**

- Same-process iframes and OOPIF subtrees are excluded from legacy snapshots (which return only the main document tree); pruned snapshots (`mode` set and not `"legacy"`, `scope !== "subtree"`, `CAIRN_SNAPSHOT_PRUNE!=0`) recurse same-process iframes (`CAIRN_SAME_PROCESS_IFRAME!=0`) and OOPIF subtrees (`CAIRN_OOPIF_SNAPSHOT!=0`).
- Stale-ref healing matches on role, name, and a frame-scoped landmark/id fingerprint under same-origin + monotonic `snapshotEpoch` checks and only when the match is unique; cross-origin, opaque-origin (`null`), or ambiguous targets fail closed.
- Persistent diff baselines (`diff-baselines.json`, `0o700` dir / atomic `0o600` file, LRU `64`, `24h` TTL, `2 MiB` cap) can be disabled via `CAIRN_PERSIST_DIFF_BASELINES=0`; expired or evicted baselines fall back to a full snapshot.
- Marked-screenshot offsets across frames and `fullPage` are approximate.
- `clipboardReadWrite`, `idleDetection`, and sensors have no valid CDP permission name on the tested Chrome build and are documented as unenforced.
- `PDF` and `fill_form` exist in MCP but not as full `Page` APIs.
- Official Chrome `158` ignores `--load-extension`; Chrome MV3 shell themes require Chrome for Testing `152` (or compatible builds honoring `--load-extension`).

</details>

<details>
<summary><strong>Engineering Roadmap (<code>v0.1.0 -> v3.1.0</code>)</strong></summary>

See the full engineering blueprint, exit metrics, and kill criteria in [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md).

| Phase & Versions | Status | Key Capabilities & Verified Milestones |
| :--- | :--- | :--- |
| **Phase 1–3 (`v0.1.0 – v0.3.0`)** | Verified | Persistent Linux Chrome/CDP host (`--remote-debugging-pipe`), pruned/diff snapshots, OOPIF & semantic table compression, `page.batch()`, crash recovery (`kill -9` ~`611–780 ms`), encrypted auth bundles, and 12-tool MCP server. |
| **Phase 4 (`v0.4.0`)** | Verified | Agent-OS 7 cognitive super-tools, 17-tool MCP surface, same-space RWLock with priority aging, and `36.85x` composite efficiency index (`bench:agent`). |
| **Phase 5 (`v0.5.0 – v0.5.1`)** | Verified | Luminous Obsidian Waystone branding, 6 WCAG `>= 4.5:1` MV3 Chrome themes + `system`, Command Deck `home.html`, Control Menu (`M`), and X11 `_NET_WM_ICON` packaging. |
| **Phase 6 (`v0.6.0 – v1.0.0`)** | Verified | `CairnEngine` SPI, Tier-0 `FastHttpDomEngine`, Tier-1 `WorkerSpaEngine` (`Layout2D`, `Quiescence`, CoW `fork()` + `HostWriteBarrier`), `CausalApiTap`, `RemoteCdpEngine`, `FirefoxBiDiEngine`, `ExternalProcEngine`, `100/100` corpus, and `300/300` contexts. |
| **Milestone 2 (`v1.1.0`)** | Verified (`1,265/1,265` tests) | Self-healing `CausalPlaybookStoreV2` (`0o700`/`0o600` zero-plaintext, `>= 20x` hit SLA), MCP `enginePreference` / `fork_*` / `api_*` inside exact `17` tools, live Firefox `136.0` BiDi E2E, and 32-site `live-web-bench` v2. |
| **Milestone 3 (`v1.2.0`)** | Verified (`40/40` plugin + `27/32` live) | `plugins/cairn` CI script sync, `PriorityAgedSemaphore`, Linux `/proc/<pid>/smaps_rollup` PSS quota tracking (`60s/120%` reclaim), `copyProfileTemplate()`, and normalized MCP `task_space` quotas. |
| **Milestone 3+ (`v1.3.0`)** | Verified (`32.58x` 100-run + `25/32` live) | Generic HTTP-200 bot/Anubis-PoW interstitial & post-quiescence empty-DOM escalation (`0` `empty_dom`), persistent `diff-baselines.json`, `frameId:backendNodeId` scoping, 100-run heal curve (`88.54x` warm, `87.96%` tokens saved), automated `.deb` CI, and 19-check `cairn doctor`. |
| **Milestone 4 (`v1.4.0`)** | Verified (`5/5` 4B + `16/16` WebArena) | Predictive route cache + demotion, 4B closed-loop affordances (`3/5 -> 5/5` Qwen3.5-4B), Shadow DOM peak shaving (`2.40x` faster), and `16/16 (100%)` WebArena (`cairnWarm` `p50=14.036 ms`). |
| **Milestone 5 (`v1.5.0`)** | Verified (`1,366/1,366` tests + PQC `3/5`) | OS Keychain `cred://` / `{{cred:...}}` handles (`AES-256-GCM` compat), linear-time multi-encoding secret redaction, L2 tainted egress dual-gate (incl. GraphQL mutations), WebRTC UDP block, and zero-dep `X25519MLKEM768` PQC TLS probe. |
| **Milestone 6 (`v1.6.0`)** | Verified (`1,396/1,396` + `40/40` plugin + Matrix v2.1) | Elastic `Profile x Space` matrix (`16–128` tabs), zero-plaintext `.bin` `AES-256-GCM` `cairn teleport` (`4/4` `__Host-` blocked), 3-tier `cairn router` Layer 0 guard (`8/8` blocked, `0/2` FP), monotonic `snapshotEpoch` + frame-origin anti-drift (`4/4` blocked), and live 6-competitor Table 1/2/3 + 4B matrix. Strictly `1` runtime dependency (`acorn`). |
| **Milestone 7 (`v1.7.0`)** | Verified (`1,441/1,441` tests) | "Tabbit Leap" autonomous workflow & memory plane: `cairn record` zero-plaintext playbook compiler, `cairn schedule` Space-isolated bitmask Cron with fail-closed `barrier-commit` & circuit breakers, `cairn teleport --domain` PSL-guarded scoping & `__Host-` non-downgrade, `cairn archive` covert-sanitized BM25+ `@id` context store, and `cairn export` CSP HTML / formula-neutralized CSV / JSON / MD exporter. Strictly `1` runtime dependency (`acorn`). |
| **Milestone 8 (`v1.8.0`)** | Verified (`1,447/1,447` tests + Matrix v2.1) | "Core Slimming & Tier-1 Speedup": deduplicated shared CDP/DOM runtime (`-746` net prod LOC -> `123` files / `98,877` lines, `2,529,402 B` CLI), causal zero-idle quiescence fast-settle (`vueVirtualScroll` `9.27x` -> `4.718 ms`, `tier1DelayedSpa` `44.693 ms`, Tier-1 Process cold `9.65x` -> `59.25 ms`), `layout-2d` `4.05x`/`8.35x` speedup + 16-seed oracle property tests, opt-in `WorkerSpaEngine` `isolationMode: "thread"` (`154.59 MB` single-process / `289.43 MB` `c8` RSS, `2.45x` lower), empirical C99 probe, and live `v1.8.0` 6-competitor Table 1/2/3 + `Qwen3.5-4B` matrix. Strictly `1` runtime dependency (`acorn`); `ego-browser` compat `2.2.1`. |
| **Milestone 9 (`v1.9.0`)** | Verified (`1,548/1,548` cairn + `42/42` shell main + `11/11` shell UI) | Native `cairn-shell` desktop browser (`0` runtime deps, multi-window isolation, `--process-per-site` burst reduction, `.deb` slimmed `-21.19%` to `126M`, AppArmor 4.0 support), `P0-1` Tier-2 AXTree `opacity < 0.05` covert-injection filter, `P0-2` SDK (`task.finish()`, 2-arg `waitForFunction(fn, opts)`) & `doctor --json` top-level `shellMode`, `P0-3` SSOT docs, `P0-4` OAuth wrapped-URL paste/nav sanitizer (`sanitizeHttpNavigationUrl`), `P1-1` lazy session restore (`shared`/`profile` only) + quit persistence hardening, and `P1-2` omnibox autocomplete (`0` new IPC). Strictly `1` runtime dependency (`acorn`); `ego-browser` compat `2.2.1`. |
| **Milestone 10 (`v2.0.0`)** | Verified (`1,552+` core + `77` shell + `16` 3D Studio + `40` plugin) | AI Cockpit Sidebar (`Ctrl+Shift+A` / topbar pill, zero-trust loopback LLM bridge, Obsidian/Paper themes, monotonic request gating, 200-message ring cap); opt-in System Tray (`--tray` / `CAIRN_TRAY=1`, zero overhead when disabled); standalone zero-dep `@cairn/3d-studio` plugin (`plugins/cairn-3d-studio`, pure-JS CSG, GLB/STL/OBJ, offline WebGL2 preview, MCP server, strictly excluded from `.deb`); paired `Node v22.23.5 linux-x64` hot-path acceleration (`3D Studio` revision cache `1,805x–69,001x` faster & `18,766x–49,429x` lower per-op heap, uncached CSG `509.7 -> 19.4 ms` / `26.2x`, uncached OBJ `179.5 -> 26.8 ms` / `6.7x`, WebGL2 idle `60fps -> 0 draws/sec`; Shell Omnibox `499.0 -> 0.40 ms` / `1,244x` faster & `32.2x` lower heap; Core `buildSnapshotResult` `55.1 -> 10.9 ms` / `5.1x`, `matchPromptInjections` `2.7x` & `47.5x` lower heap, `computeLayout2d` `2.3x`); full blind-audit P0/P1/P2 fixes, `ENOTEMPTY` CI flake eliminated (`20/20` clean), and seeded property-based suites. Strictly `1` runtime dependency (`acorn`); `ego-browser` compat `2.2.1`. |
| **Milestone 11 (`v2.1.0`)** | Implemented & Audited | Deterministic 3D & browser productivity toolchain ([docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md](docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md)): native CDP `threejs_devtools` MCP tool (`17 -> 18` tools, 7 structured actions, `128 KB` cap, fail-closed `EGO_POLICY_DENIED` on mutating actions when `CAIRN_MCP_READONLY=1`) + `CausalPlaybookStoreV2` blind-audit hardening; offline zero-CDN `cairn://3d` WebGL2 PBR 3D Studio tab (`window.__cairnThreeDevTools` v1, demand-driven `idleDrawDelta === 0`, GLB/OBJ/STL export, zero `preload-ui.cjs`/`UI_IPC` privilege, one-click AI Cockpit launcher); 13 curated Three.js r186 skills (`threejs-animation` .. `threejs-textures`, WebGL + WebGPU/TSL) + `cairn-3d-toolchain` shipped across all plugin hosts; clean-room MIT process-isolated Blender bridge (`7 -> 14` typed tools in `plugins/cairn-3d-studio`) with `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed kill switch and 8-IOC StealC v2 supply-chain guard (`CAIRN_BLENDER_IOC_BLOCKED`). Strictly `1` runtime dependency (`acorn`); `ego-browser` compat `2.2.1`. |

</details>

<details>
<summary><strong>Provenance &amp; Upstream Attribution (<code>NOTICE</code>)</strong></summary>

Cairn began as an independent Linux port of **ego-lite** (MIT, © CitroLabs), built on that open-source harness and the Linux host from [upstream PR #291](https://github.com/citrolabs/ego-lite/pull/291) (formerly published as `ego-lite-linux`). It is an independent project, not affiliated with, endorsed by, or sponsored by CitroLabs; "ego", "ego lite", and "CitroLabs" are their owners' marks used solely for attribution (see [NOTICE](NOTICE)).

- **Upstream ecosystem** (macOS/Windows desktop app, separate free download; its Real-World Bench results are upstream-only and not claimed by Cairn): [Documentation](https://lite.ego.app/document/) · [GitHub (`citrolabs`)](https://github.com/citrolabs) · [Discord](https://discord.gg/5eGZVvHbTq) · [X (`@ego_agent`)](https://x.com/ego_agent).
- **Retained compatibility**: `globalThis.ego`, the 16 helper methods, `role "name" [ref=N]` snapshots, and the `ego-browser` CLI shim.

</details>

---

## Contributing, Support, Security & License

- **Development setup & test matrix**: [CONTRIBUTING.md](CONTRIBUTING.md)
- **Questions & bug reports**: [SUPPORT.md](SUPPORT.md)
- **Security reports**: [SECURITY.md](SECURITY.md) — report privately, never in a public issue
- **Community standards**: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Release history**: [CHANGELOG.md](CHANGELOG.md)
- **License & third-party notices**: [Apache-2.0](LICENSE) (with upstream CitroLabs MIT notice preserved in [NOTICE](NOTICE))
