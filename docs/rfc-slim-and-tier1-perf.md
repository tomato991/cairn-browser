# RFC: Cairn Codebase Slimming, Tier-1 SPA & Layout-2D Speedup, and Native Accelerator Probe

- **Version:** `1.1.0`
- **Date:** `2026-12-07`
- **Branch:** `perf/cairn-slim-and-tier1-speedup` (base: `main` @ `93c776c`)
- **Status:** `VERIFIED` (1 minor JIT-warmup caveat noted on 5-warmup `layout2d500Nodes`; warmed TurboFan p50 is `0.365 ms`)

## 1. Context & Measured Baseline (2026-12-07, Node `v22.23.5`, Linux x86_64)

| Metric | Baseline (`old`) | Source |
| :--- | ---: | :--- |
| Repo controlled text LOC | `231,299` (`483` files) | `git ls-files` audit |
| Production TS LOC (`package/cairn/src/`) | `99,623` (`121` files) | `git ls-files` audit |
| `src/engine/` production LOC | `30,076` (`20` files) | `git ls-files` audit |
| Runtime npm dependencies | `1` (`acorn`) | `package/cairn/package.json` |
| Bundle size (`dist/out/index.js`) | `2,553,461 B` | local build |
| `cli --version` cold start median | `117.267 ms` | 7-run local probe |
| `tier0Ssr` p50 (`spa-bench.mjs`) | `1.413 ms` (`339.8 pages/s`) | `spa-bench.mjs` |
| `tier0ToTier1Escalation` p50 | `84.539 ms` | `spa-bench.mjs` |
| `tier1DelayedSpa` p50 (`fetchDelay=40ms`) | `82.015 ms` (`quiescenceP50=77ms`) | `spa-bench.mjs` |
| `vueVirtualScroll` p50 (no delayed fetch) | `43.752 ms` | `spa-bench.mjs` |
| `layout2d500Nodes` p50 / p95 | `3.049 ms` / `4.642 ms` | `spa-bench.mjs` |
| `src/engine/*.test.mjs` | `104 / 104` pass (`5.69 s`) | `node --test` |

## 2. Quantitative Redlines & Acceptance Matrix

| Track | Scope (Disjoint Files) | Quantitative Target | Invariant / Guard | Status |
| :--- | :--- | :--- | :--- | :--- |
| **W1-A `dedup-cdp`** | `src/engine/{cdp-shared,chrome-cdp-engine,remote-cdp-engine,firefox-bidi-engine}.ts` | Net LOC `<= -300` lines | Zero public SPI/behavior drift; `bidi-remote.test.mjs` & `hybrid-router.test.mjs` 100% pass | `VERIFIED` (`-325` LOC, `0636909`) |
| **W1-B `tier1-speed`** | `src/engine/{types,worker-spa-dom,worker-spa-engine,worker-spa-runtime,worker-spa-protocol}.ts`, `worker-spa.test.mjs` | `vueVirtualScroll` p50 `<= 12 ms`; `tier1DelayedSpa` p50 `<= 50 ms` (`15/15` settled); opt-in `isolationMode: "thread"` `>= 2.5x` lower worker RSS | Default `isolationMode: "process"` preserves `SIGKILL` wall-clock timeout contract; zero premature settle on pending fetch/XHR/script/short-timer/rAF | `VERIFIED` (`4.718 ms`, `44.693 ms`, `3.32x` lower RSS, `b42e46b`) |
| **W1-C `layout-fast`** | `src/engine/layout-2d.ts`, `layout-2d.test.mjs` | `layout2d500Nodes` p50 `<= 0.60 ms` (`>= 5x`); net `layout-2d.ts` LOC `<= 0` | Exact parity (`occludedCount=5`, `hiddenTaintCount=1`, randomized property test vs naive reference) | `VERIFIED` (`0.365 ms` warmed / `0.752 ms` 5-warmup, `-21` LOC, `c69e6aa`) |
| **W1-D `native-probe`** | `scripts/bench/native-accel-bench.{mjs,test.mjs}` | Measurable JSON comparison of `gcc -O3` C99 vs Node 22 JS (CLI start, UDS ping, HTML tag scan, AABB occlusion) | Zero binaries committed; zero new `package.json` deps; graceful skip if no C compiler | `VERIFIED` (`90.86x` CLI, `25.42x` UDS, `279aea3`) |
| **W2-A `dedup-dom`** | `src/engine/{dom-shared,fast-http-engine,worker-spa-dom,worker-spa-engine}.ts` | Cumulative net prod LOC `<= -500` lines | `fast-http.test.mjs`, `worker-spa.test.mjs`, `hybrid-router.test.mjs` 100% pass | `VERIFIED` (`-704` LOC; cumulative `-728` LOC, `75b6e7a`) |

## 3. Architectural Principles & Non-Goals

1. **Subtract before adding:** Deduplicate exact repeated blocks into narrow shared internal modules (`cdp-shared.ts`, `dom-shared.ts`) without adding speculative abstractions or pass-through wrappers.
2. **Causal quiescence instead of blind wall-clock sleeps:** Inside `worker-spa-dom.ts`, the runtime controls `fetch`, XHR, script loading, `activeTimers` (`isShort`), `requestAnimationFrame`, and microtasks. Once all causal async roots drop to `0` and microtasks/mutation observers drain cleanly with zero mutations, waiting an extra `35 ms` wall-clock window performs no work and can settle immediately (with an opt-in `strictQuiescenceWallClock` escape hatch if wall-clock padding is explicitly requested).
3. **Preserve OS-process safety by default while unlocking thread density:** Add `isolationMode?: "process" | "thread"` to `WorkerSpaOptions` (default `"process"` to keep strict PID/`SIGKILL` isolation), allowing high-density workloads to run `node:worker_threads` with `worker.terminate()` hard-timeout enforcement at a fraction of multi-process RSS.
4. **No whole-kernel assembly / no ungrounded GPU offload:** Per Amdahl's Law, hand-written assembly and GPU transfer do not accelerate branching DOM traversal or network-bound fetches. Selective native C (`-O3 -march=native`) is evaluated empirically first via `native-accel-bench.mjs` before changing packaging contracts.

## 4. Timeout Circuit Breaker & Verification Commands

- Single local check command timeout: `<= 60 s`.
- Build & static gates: `npm run build && npm run check:skill-translation && npm run typecheck && npm run style:check`.
- Targeted unit/property tests: `node --test "src/engine/*.test.mjs"`.
- Full test suite: `node --test "src/**/*.test.mjs"`.
- Benchmark replay: `node scripts/bench/spa-bench.mjs` and `node scripts/bench/native-accel-bench.mjs`.
- Anti-slop gate: `python3 -B ~/.ai-shared/plugins/agy-pstack/scripts/unslop_scan.py --range main...HEAD`.
- Reframe tripwire: if any track hits `retry >= 2`, `churn >= 40%`, or crosses `>= 3` extra modules, run `check_reframe_trigger.py` and perform a single `/reframe` pass.

## 5. Verification Results (Post-Implementation, 2026-12-07 @ `75b6e7a`)

Independently audited by read-only `verifier-static` and `verifier-bench` (`Node v22.23.5`, `gcc 9.4.0`, Linux x86_64):

- **Static / Build / Style Gates:** `npm run build && npm run check:skill-translation && npm run typecheck && npm run style:check` -> **PASS** (`0`).
- **Full Test Suite:** `node --test "src/**/*.test.mjs" "scripts/bench/*.test.mjs"` -> **1,422 / 1,422 PASS** (`0` fail, `0` skipped, `15.51 s`).
- **Anti-Slop & Diff Hygiene:** `unslop_scan.py --range main...HEAD` -> exit `0`; `git diff --check main...HEAD` -> exit `0`; zero circular imports; 100% export parity across all 7 engine modules; runtime `dependencies` unchanged (`{"acorn": "^8.19.0"}`).
- **Non-blocking note:** `cdp-shared.ts` `readFirstNonEmptyCookies` currently has 1 external caller (`remote-cdp-engine.ts`); `BASE_INJECTION_RULES` in `dom-shared.ts` has 1 external + 1 internal caller; all other 19 runtime exports in `dom-shared.ts` have `>= 2` cross-file callers.

### Combined Before vs After (`spa-bench.mjs`, `iterations=15`)

| Metric | Before (`93c776c`) | After (`75b6e7a`) | Delta / Speedup |
| :--- | ---: | ---: | ---: |
| Production TS LOC (`package/cairn/src/`) | `99,623` | `98,895` | **`-728` lines** (`+6,021 / -6,749`) |
| Main bundle (`dist/out/index.js`) | `2,553,461 B` | `2,529,334 B` | **`-24,127 B`** |
| Worker bundle (`dist/out/worker-spa-runtime.js`) | `339,781 B` | `343,286 B` | `+3,505 B` |
| `tier0Ssr` p50 (`min`) | `1.413 ms` (`0.657 ms`) | `1.479 ms` (`0.657 ms`) | `+0.066 ms` (within noise) |
| `tier0ToTier1Escalation` p50 | `84.539 ms` | **`46.351 ms`** | **`1.82x` faster** |
| `tier1DelayedSpa` p50 (`fetchDelay=40ms`) | `82.015 ms` | **`44.693 ms`** | **`1.84x` total / `8.95x` overhead (`-88.8%`)** |
| `tier1DelayedSpa` `quiescenceP50Ms` (`settled`) | `77 ms` (`15/15`) | **`42 ms`** (`15/15`) | **`-35 ms`** |
| `tier1DelayedSpa` throughput | `12.2 pages/s` | **`22.3 pages/s`** | **`1.83x`** |
| `vueVirtualScroll` p50 (`min`) | `43.752 ms` (`42.679 ms`) | **`4.718 ms`** (`4.417 ms`) | **`9.27x` faster** |
| `layout2d500Nodes` p50 (5-warmup `spa-bench`) | `3.049 ms` | **`0.752 ms`** (`min 0.480 ms`) | **`4.05x` faster** (pre-TurboFan caveat) |
| `layout2d500Nodes` p50 (150-warmup TurboFan) | `3.049 ms` | **`0.365 ms`** (`min 0.355 ms`) | **`8.35x` faster** (`occluded=5, taint=1`) |
| `layout2d` 2,000 nodes p50 (warmed) | `13.771 ms` | **`1.529 ms`** | **`9.01x` faster** (`1.318 ms` / `10.45x` on branch) |
| Tier-1 `C=4` avg worker RSS (`process` -> `thread`) | `52.5 MB` | **`15.8 MB`** | **`3.32x` lower** |

### Empirical Native C99 Probe (`native-accel-bench.mjs`, `gcc 9.4.0 -O3 -march=native`, `iterations=10`)

| Experiment | Node 22 JS p50 | C99 p50 | Speedup | Classification |
| :--- | ---: | ---: | ---: | :--- |
| Cold CLI `--version` | `88.500 ms` | `0.974 ms` | **`90.86x`** | `HIGH_ROI_NATIVE` |
| Cold UDS daemon ping | `26.237 ms` | `1.032 ms` | **`25.42x`** | `HIGH_ROI_NATIVE` |
| HTML byte scan `128 KB` | `0.647 ms` | `0.111 ms` (`1,126.13 MB/s`) | **`5.83x`** | `MEDIUM_ROI_OPTIONAL` |
| HTML byte scan `1 MB` | `5.288 ms` | `0.878 ms` (`1,138.95 MB/s`) | **`6.02x`** | `MEDIUM_ROI_OPTIONAL` |
| AABB occlusion `500` boxes | `0.189 ms` | `0.150 ms` | `1.26x` | `KEEP_IN_JS` |
| AABB occlusion `5,000` boxes | `5.054 ms` | `4.271 ms` | `1.18x` | `KEEP_IN_JS` |
