# RFC: Cairn v2.0.0 Performance Overhaul, Blind-Audit Hardening, and Release

- **Version**: `v2.0.0`
- **Date**: `2026-12-08`
- **Branch**: `feat/v2.0-perf-hardening-release`
- **Status**: `VERIFIED` (`2026-12-08`)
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

## 2. Verified `old vs new` Performance Results (`bench_v2_perf.mjs`, Node `v22.23.5`, `linux-x64`)

Measured with `node --expose-gc` against immutable harness `bench_v2_perf.mjs` (`SHA-256: b842ce850f68daa10058736b6312718a8dd681d77d878c1434f8090e3c3788ac`, 1 warmup + 5 timed trials, GC barrier before each timed window):

| Workload | Old Median | New Median | Speedup | Old Heap Delta | New Heap Delta | Heap Reduction / Notes |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `3d.inspect_same_rev_50x` | 759.01 ms | 0.0110 ms | **69,001x** | 12,761 KB | 0.68 KB | **18,766x** lower allocation (`revision`-keyed inspect cache) |
| `3d.exportObj_scene_10x` | 169.72 ms | 0.0064 ms | **26,519x** | 33,612 KB | 0.68 KB | **49,429x** lower allocation (`revision`-keyed immutable OBJ cache) |
| `3d.exportStl_scene_10x` | 24.02 ms | 0.0108 ms | **2,224x** | 15,358 KB | 0.68 KB | **22,585x** lower allocation (`revision`-keyed immutable STL cache) |
| `3d.exportGlb_scene_10x` | 17.15 ms | 0.0095 ms | **1,805x** | 26,047 KB | 0.68 KB | **38,304x** lower allocation (`revision`-keyed immutable GLB cache) |
| `shell.omnibox_rank_2500_300x` | 498.99 ms | 0.4011 ms | **1,244x** | 6,147 KB | 191.08 KB | **32.2x** lower (`WeakMap` index + 2-char postings + LRU; cold selective `~335x`) |
| `3d.http_scene_json_30x` | 486.66 ms | 11.25 ms | **43.2x** | 64,251 KB | 1,952 KB | **32.9x** lower + `ETag` / `304 Not Modified` |
| `3d.loadDemoScene_csg` | 509.71 ms | 19.43 ms | **26.2x** | 16,389 KB | 4,581 KB | **3.6x** lower (pure uncached AABB broad-phase CSG + spatial weld) |
| `3d.exportObj_fresh_10x` | 179.49 ms | 26.84 ms | **6.7x** | 32,378 KB | 18,479 KB | **1.8x** lower (pure uncached OBJ flat chunked assembly) |
| `3d.http_scene_glb_30x` | 92.44 ms | 18.05 ms | **5.1x** | 13,549 KB | 2,367 KB | **5.7x** lower (`ETag` / `304 Not Modified` + cached `Buffer`) |
| `core.buildSnapshotResult_500_50x` | 55.13 ms | 10.85 ms | **5.1x** | 13,829 KB | 5,240 KB | **2.6x** lower (single-pass filter + reduced transient allocs) |
| `3d.exportGlb_fresh_10x` | 17.77 ms | 5.95 ms | **3.0x** | 25,650 KB | 14,427 KB | **1.8x** lower (pure uncached single-pass GLB typed arrays) |
| `core.matchPromptInjections_10k` | 12.65 ms | 4.62 ms | **2.7x** | 318.91 KB | 6.71 KB | **47.5x** lower (length guard + single prefilter + shared empty array) |
| `core.computeLayout2d_500_25x` | 21.13 ms | 9.37 ms | **2.3x** | 12,579 KB | 12,002 KB | Hot-loop allocation & style-parsing reduction |

- **WebGL2 3D Studio Idle Rendering (`plugins/cairn-3d-studio/src/viewer/studio.js`)**: Demand-driven dirty-flag `requestAnimationFrame` (`drawCount=1` on frame 1, `idleDrawDelta=0` over 1,000 ms stationary window, vs 60fps spin); verified `VISUAL_PASS`.
- **Honest RSS Note**: Baseline Electron/Chromium + Node.js resident RSS (`~120–180 MB`) is bounded by OS/V8/Blink binary pages; the `>1,000x` memory wins are verified per-operation heap allocation / GC churn reductions on hot paths.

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
- Headless WebGL2 (`cairn_3d_studio_webgl2.png`, `drawCount=1` on frame 1, `idleDrawDelta=0`) and Cockpit (`cairn_cockpit_ui.png`) visual QA **`VISUAL_PASS`**.
- Immutable `bench_v2_perf.mjs` (`SHA-256: b842ce850f68daa10058736b6312718a8dd681d77d878c1434f8090e3c3788ac`) paired `old vs new` proof archived.
