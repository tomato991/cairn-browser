# RFC: Cairn Codebase Slimming, Tier-1 SPA & Layout-2D Speedup, and Native Accelerator Probe

- **Version:** `1.0.0`
- **Date:** `2026-12-07`
- **Branch:** `perf/cairn-slim-and-tier1-speedup` (base: `main` @ `93c776c`)
- **Status:** `DESIGN_READY / UNVERIFIED`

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
| **W1-A `dedup-cdp`** | `src/engine/{cdp-shared,chrome-cdp-engine,remote-cdp-engine,firefox-bidi-engine}.ts` | Net LOC `<= -300` lines | Zero public SPI/behavior drift; `bidi-remote.test.mjs` & `hybrid-router.test.mjs` 100% pass | `UNVERIFIED` |
| **W1-B `tier1-speed`** | `src/engine/{worker-spa-dom,worker-spa-engine,worker-spa-runtime,worker-spa-protocol}.ts`, `worker-spa.test.mjs` | `vueVirtualScroll` p50 `<= 12 ms`; `tier1DelayedSpa` p50 `<= 50 ms` (`15/15` settled); opt-in `isolationMode: "thread"` `>= 2.5x` lower worker RSS | Default `isolationMode: "process"` preserves `SIGKILL` wall-clock timeout contract; zero premature settle on pending fetch/XHR/script/short-timer/rAF | `UNVERIFIED` |
| **W1-C `layout-fast`** | `src/engine/layout-2d.ts`, `layout-2d.test.mjs` | `layout2d500Nodes` p50 `<= 0.60 ms` (`>= 5x`); net `layout-2d.ts` LOC `<= 0` | Exact parity (`occludedCount=5`, `hiddenTaintCount=1`, randomized property test vs naive reference) | `UNVERIFIED` |
| **W1-D `native-probe`** | `scripts/bench/native-accel-bench.{mjs,test.mjs}` | Measurable JSON comparison of `gcc -O3` C99 vs Node 22 JS (CLI start, UDS ping, HTML tag scan, AABB occlusion) | Zero binaries committed; zero new `package.json` deps; graceful skip if no C compiler | `UNVERIFIED` |
| **W2-A `dedup-dom`** | `src/engine/{dom-shared,fast-http-engine,worker-spa-dom,worker-spa-engine}.ts` | Cumulative net prod LOC `<= -500` lines | `fast-http.test.mjs`, `worker-spa.test.mjs`, `hybrid-router.test.mjs` 100% pass | `UNVERIFIED` |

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

## 5. Verification Results (Post-Implementation)

_Pending execution (`UNVERIFIED`)._
