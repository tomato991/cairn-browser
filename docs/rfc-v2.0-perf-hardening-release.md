# RFC: Cairn v2.0.0 Performance Overhaul, Blind-Audit Hardening, and Release

- **Version**: `v2.0.0`
- **Date**: `2026-12-08`
- **Branch**: `feat/v2.0-perf-hardening-release`
- **Status**: `DESIGN_READY / UNVERIFIED`
- **Baseline Commit**: `ca26348` (`main`, post-PR #18)
- **Immutable Benchmark Harness**: `scratch/bench_v2_perf.mjs` (`SHA-256: b842ce850f68daa10058736b6312718a8dd681d77d878c1434f8090e3c3788ac`)

---

## 1. Objective and Honesty Contract

Deliver Cairn **`v2.0.0`** as a hardened, high-throughput release combining:

1. **Algorithmic Performance & Memory-Churn Overhaul (Poteto-Mode `perf-issue` + `delusional-four`)** across all three Cairn surfaces (`plugins/cairn-3d-studio`, `package/cairn-shell`, and `package/cairn` core):
   - Target **>= 1,000x** latency speedups and **>= 1,000x** per-operation heap allocation reductions on genuine hot paths where redundant recomputation, repeated serialization, O(N) full-table scans, or idle 60fps spin loops currently waste CPU and GC cycles.
   - Target **5x–40x** pure algorithmic speedups on uncached computational kernels (CSG boolean subtraction, raw GLB/OBJ binary/text packing, prompt-injection scanning, 2D layout, and semantic snapshot generation).
   - **Radical Honesty Contract on Total Process Memory**: Electron/Chromium + Node.js baseline OS resident memory (`~120–180 MB` RSS) has a physical floor dictated by the V8/Blink/Skia binaries and cannot be reduced 1,000x to 150 KB. Every speedup and memory reduction claimed in `v2.0.0` MUST cite the exact workload, metric (latency or per-op heap allocation delta), and paired `old vs new` run from the immutable harness.
2. **Complete Blind-Audit Security/Reliability Hardening + CI Flake Root-Cause Fix** (`blind_audit_20261208_083122_f4a3e0`, `blind_audit_20261208_084608_58dcd1`, and `diff-baseline-store.test.mjs:343` `ENOTEMPTY` flake).
3. **Generative Property-Based Regression Suites** (`delusional-four` Prompt #3) converting every fixed bug class and every new fast-path optimization into seeded equivalence/invariant fuzzers.
4. **Full `v2.0.0` Lockstep Release** across packages, Home version labels, 8 SVGs, `CHANGELOG.md`, 9-locale READMEs, GitHub PR + CI, annotated `v2.0.0` tag + GitHub Release, and rebuilt `cairn_2.0.0_amd64.deb`.

---

## 2. Measured `old` Baseline (`main @ ca26348`, Node `v22.23.5`, `linux-x64`)

Measured with `node --expose-gc` (1 warmup + 5 timed trials, GC barrier before each timed window):

| Workload | Ops/Trial | Old Median (ms) | Old p95 (ms) | Old per-op (us) | Old Heap Delta (KB) | Target Architecture |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `3d.loadDemoScene_csg` | 1 | 509.7148 | 566.1926 | 509,714.8 | 16,389.41 | AABB broad-phase CSG partition + spatial-hash T-junction weld |
| `3d.inspect_same_rev_50x` | 50 | 759.0135 | 786.4767 | 15,180.27 | 12,761.00 | `revision`-keyed cached inspect snapshot (>1,000x latency & heap) |
| `3d.exportGlb_scene_10x` | 10 | 17.1509 | 32.1785 | 1,715.09 | 26,046.72 | `revision`-keyed immutable GLB `Buffer` cache (>1,000x latency & heap) |
| `3d.exportStl_scene_10x` | 10 | 24.0229 | 24.6999 | 2,402.29 | 15,357.54 | `revision`-keyed immutable STL `Buffer` cache (>1,000x latency & heap) |
| `3d.exportObj_scene_10x` | 10 | 169.7232 | 184.0271 | 16,972.32 | 33,611.69 | `revision`-keyed immutable OBJ string cache (>1,000x latency & heap) |
| `3d.exportGlb_fresh_10x` | 10 | 17.7699 | 19.1211 | 1,776.99 | 25,649.97 | Single-pass pre-sized typed arrays + flat vertex write (no intermediate tuples) |
| `3d.exportObj_fresh_10x` | 10 | 179.4886 | 233.8700 | 17,948.86 | 32,378.22 | Flat chunked string assembly + quantized vertex cache |
| `3d.http_scene_glb_30x` | 30 | 92.4366 | 96.6278 | 3,081.22 | 13,548.74 | Pre-serialized `Buffer` + `ETag` + `304 Not Modified` |
| `3d.http_scene_json_30x` | 30 | 486.6614 | 559.6482 | 16,222.05 | 64,250.94 | Pre-serialized JSON `Buffer` + `ETag` + `304 Not Modified` (>25x HTTP, >1,000x server CPU) |
| `shell.omnibox_rank_2500_300x` | 300 | 498.9945 | 592.5494 | 1,663.32 | 6,147.48 | `WeakMap` precompiled index + 2-char inverted postings + zero-alloc top-K + bounded LRU (>1,000x typing session, >10x cold) |
| `core.matchPromptInjections_10k` | 10,000 | 12.6497 | 13.5000 | 1.265 | 318.91 | Length guard + single combined prefilter regex + shared frozen empty array (>10x latency, >1,000x heap on clean DOM) |
| `core.computeLayout2d_500_25x` | 25 | 21.1294 | 21.8516 | 845.18 | 12,579.24 | Hot-loop allocation & style-parsing reduction |
| `core.buildSnapshotResult_500_50x` | 50 | 55.1343 | 60.8339 | 1,102.69 | 13,828.78 | Single-pass node filtering + reduced transient allocations |

Additionally, in `plugins/cairn-3d-studio/src/viewer/studio.js`:
- Convert continuous idle `requestAnimationFrame` loop into **demand-driven dirty-flag rendering** (`0` idle frames/sec when stationary and auto-orbit disabled; full native display refresh rate during pointer drag, zoom, scene update, or active auto-orbit).

---

## 3. Blind-Audit Hardening and CI Flake Matrix

| ID | File(s) | Root Cause / Finding | Structural Fix |
| :--- | :--- | :--- | :--- |
| `A1` | `package/cairn/src/linux/diff-baseline-store.test.mjs`, `host.ts` | `ENOTEMPTY` on `rm(dir)` because `host4` (and prior hosts) leave async audit/debounced baseline writes racing with teardown | Add clean flush/teardown drain on `LinuxHost` and flush/close all hosts in `finally` before `rm(dir)`; verify 20x consecutive passes |
| `A2` | `package/cairn-shell/src/main/security.test.mjs`, `shell-app.ts` | Temp `uiDir` fixture omits `cockpit.html`; `registerInternalUiProtocol` must never silently fall back to repo `dist/ui/` when `appPath` points to isolated dir | Write `cockpit.html` in test fixture, verify strict single-root `uiDir` resolution, test `toggleCockpit` `will-navigate` + `setWindowOpenHandler` lockdown |
| `A3` | `package/cairn-shell/src/main/cockpit-bridge.ts` | `AbortSignal.timeout(this.timeoutMs)` outside `try` leaks `inFlight` on invalid `timeoutMs`; non-positive/`NaN` not clamped | Clamp/sanitize `timeoutMs` in constructor + move timeout signal creation inside `try` |
| `A4` | `package/cairn-shell/src/main/cockpit-bridge.ts`, `cockpit.ts` | Superseded/aborted queries reported as timeout/network error; stale responses can overwrite newer reply; unbounded transcript DOM growth | Distinguish `ABORTED` from `TIMEOUT`/`NETWORK`; add monotonic `requestSeq` gating + 200-message transcript ring cap in `cockpit.ts` |
| `A5` | `package/cairn-shell/src/main/cockpit-bridge.ts` | `validateLoopbackEndpoint` misses `http:///@127.0.0.1:8080` and `http:/\@127.0.0.1:8080`; `sanitizeTabOrigin` fails fallback on whitespace/control-only `url`; untrusted `req.windowId` & `"global"` collision; HTTP-200 `{ error }` and legacy `{ choices: [{ text }] }` unhandled | Harden authority extraction regex, fix `clean(url) \|\| clean(origin)`, ignore caller `req.windowId` when snapshot lacks `windowId` and use unique per-call in-flight key, support HTTP-200 `{ error }` and `choices[0].text` |
| `A6` | `package/cairn-shell/src/main/tab-views.ts`, `shell-app.ts` | `beginQuitAndSaveSession` not idempotent; `restoreSession` skips active tab if filtered; unfocused `handleWindowClosed` hijacks active tab; `UI_IPC` lacks partition + `cockpit.html` sender check; mid-flight closed window global theme leak | Cache `quitSavePromise`; fall back to first valid restored tab; guard unfocused window close; verify `UI_PARTITION` + `cockpit.html` sender for `cairn:cockpitQuery`; guard `setTheme` |
| `A7` | `package/cairn-shell/scripts/build.mjs`, `invariants.test.mjs` | Missing `uiEntries`/`staticUiFiles` silently skipped; `loadEsbuild` inconsistent in worktrees; flaky `setTimeout(r, 30)` in tests | Throw on missing build entry/static file; unify worktree `loadEsbuild`; replace sleep with deterministic promise latch |
| `A8` | `docs/rfc-v2.0-wave4-cockpit-tray-3d-studio.md` | Doc drift on `THEME_ALIASES`, `UI_PARTITION`, `tabCount`/`spaceCount` | Reconcile RFC doc accurately during version sync |

---

## 4. Worktree Isolation & Verification Gates

Three strictly disjoint worktrees execute in parallel on `gemini-4-hydrogen-high`:
- `v2-3d-perf` (`swarm/v2/3d-perf`): owns `plugins/cairn-3d-studio/**` exclusively
- `v2-shell-perf-audit` (`swarm/v2/shell-perf-audit`): owns `package/cairn-shell/**` exclusively
- `v2-core-perf-flake` (`swarm/v2/core-perf-flake`): owns `package/cairn/**` exclusively

Hard invariants enforced before merge and release:
- Runtime dependencies locked: `package/cairn` = `1` (`acorn`), `package/cairn-shell` = `0`, `plugins/cairn-3d-studio` = `0`.
- `package/cairn` build + typecheck + `style:check` + full test suite (`1,548+` tests) + `diff-baseline-store.test.mjs` x20 PASS.
- `package/cairn-shell` main + UI + property tests 100% PASS.
- `plugins/cairn-3d-studio` + `plugins/cairn` + Prettier exit `0`.
- `unslop_scan.py --range main...HEAD` exit `0`, `git diff --check` exit `0`, zero emojis.
- Headless WebGL2 (`cairn_3d_studio_webgl2.png`) and Cockpit (`cairn_cockpit_ui.png`) visual QA `VISUAL_PASS`.
- Immutable `bench_v2_perf.mjs` (`SHA-256: b842ce85...`) paired `old vs new` proof archived.
