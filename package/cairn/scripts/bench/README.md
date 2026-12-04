# Cairn Benchmark Suite & Token Metrics (`v1.1.0`)

<div align="center">

<img src="../../../../docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.1.0 Verified Benchmarks Infographic" width="100%" />

</div>

Phase 1-6 benchmarks of [`docs/roadmap-linux-agent-browser.md`](../../../../docs/roadmap-linux-agent-browser.md): reproducible fixture, Agent-OS, Tri-Tier kernel, CoW `fork()`, causal API replay, and live public-web routing harnesses.

## Suite Commands (Run from `package/cairn`)

```sh
npm run bench                     # build + fixture run, writes artifacts/latest.json
npm run bench:agent               # 6-scenario Agent-OS benchmark (legacy vs 0.3.0 vs 0.4.0)
npm run bench:engine              # Phase 6A Tier-0 FastHttp vs Chrome escalation benchmark
npm run bench:spa                 # Phase 6B Worker-SPA Quiescence, 500-node Layout2D, ExternalProc
npm run bench:corpus              # Phase 6C 100-case corpus, <5ms CoW fork, API replay & 300-ctx RSS
npm run bench:live                # Live public-web routing benchmark (32 sites, 6 categories, direct)
npm run bench -- --only tokens    # token measurement only
npm run bench -- --quick          # 5 samples, 1 warmup, for CI smoke
npm run bench:update              # full run, also rewrites baseline.json
npm run bench:check               # quick run + compare against baseline.json
node scripts/bench/compare.mjs current.json baseline.json
```

Related real-browser & engine E2E verification commands:

```sh
npm run e2e                       # real Chrome fixture E2E
npm run agent-os:e2e              # real Chrome 7-pillar Agent-OS E2E
npm run engine:e2e                # Phase 6A real Chrome stateful escalation E2E
npm run worker-spa:e2e            # Phase 6B 8-scenario Worker-SPA + Chrome + ExternalProc E2E
npm run firefox-bidi:e2e          # real Firefox 136 BiDi + FastHttp HttpOnly cookie migration E2E
npm run external-proc:check       # ExternalProc cairn-ext-v1 stdio & Unix socket self-check
npm run phase6c:e2e               # Phase 6C RemoteCDP WS + BiDi + Fork Write-Barrier + Causal API E2E
```

Options for `bench` (`run.mjs`): `--only startup|ops|tokens|workflows` (comma separated), `--fixtures list,form,...`, `--iterations N`, `--warmup N`, `--cold-runs N`, `--quick`, `--out PATH`, `--json`, `--update-baseline`. Environment: `EGO_BENCH_TOKENIZER="<cmd>"` (stdin gets the snapshot text, stdout an integer or `{"tokens":n}`, 10 s timeout, cached by sha256) and `EGO_BENCH_KEEP=1` to keep the temporary state directory.

## CPU-Load & Timing Sensitivity (`bench:corpus` / `bench:spa`)

> **Quiet-Host Requirement:** Both `bench:corpus` (`corpus-bench.mjs`) and `bench:spa` (`spa-bench.mjs`) enforce strict millisecond `p95` latency assertions (`WorkerSpaPage.fork()` `p50 < 5 ms` / `p95 < 5 ms`, and 500-node `computeLayout2d` `p95 <= 10 ms`) alongside 300-context concurrency RSS checks. Running them concurrently with heavy parallel builds, Chromium/Firefox E2E suites, or saturated CPU cores can cause OS scheduler jitter and transient `p95` assertion failures. Run `bench:corpus` and `bench:spa` on an uncontended host.

## Isolation (`run.mjs` & `agent-bench.mjs`)

The fixture runner always forces headless mode and `EGO_CHROME_PROXY=http://127.0.0.1:9` with `EGO_CHROME_PROXY_BYPASS=127.0.0.1,localhost`, so fixture traffic stays direct while every other host fails through a dead proxy. Before measuring, it fetches `http://bench-canary.invalid/` from the page; if that succeeds the run exits `2`. Each run uses temporary `EGO_LINUX_STATE_DIR`, `EGO_BROWSER_STATE_DIR`, and workspace directories, and stops the host and the fixture servers on exit (including `SIGINT`/`SIGTERM`).

## Metrics

- `cold_start`: spawn the CLI until the first task space returns, fresh state directory per run (default 5; `baseline.json` median `365 ms`).
- `warm_cli_start`: an empty CLI round while the host is already running (20; `baseline.json` median `54 ms`).
- Ops, each summarised with `n/min/median/p95/max/noise/samples`: `task_space.create`, `page.new`, `rpc_noop`, and per fixture `goto`, `snapshot.first`, `snapshot.next`, `click`, `snapshot.after_action`, `screenshot`, plus `snapshot.mode.full|interactive|text.<fixture>`. `noise` is the relative range `(max-min)/median`; above `0.5` the sample is flagged `unstable`.
- Tokens: `full_page` and `only_within_viewport` per fixture and per snapshot mode (`legacy`, `full`, `interactive`, `text`), with `chars/bytes/lines/refs`, `tokens_v1` (heuristic-v1), and `tokens_b4` (UTF-8 bytes / 4). `tokens_external` is present only when a tokenizer command is configured; different tokenizers are never compared with each other. Ops also record `snapshot.mode.<mode>.<fixture>` first-snapshot timings and `snapshot.diff.<fixture>` (`5.72-6.47 ms` median on SPA/form in `baseline.json`); the report carries the resulting full/diff token counts and savings. A quality phase records settle waits/timeouts, blocked clicks, and heal attempt/success/ambiguous/miss/wrongClick on the settle, actionability, and stale fixtures.
- Workflows: form fill, SPA route changes, and a table row action. `naive_total` is the sum of a full snapshot after every action; `ideal_total` is the first snapshot plus the token count of lines that are new in later snapshots; `diff_potential = 1 - ideal/naive`.

`heuristic-v1`: English words `ceil(length/5)`, digit runs `ceil(length/3)`, whitespace runs `1`, ASCII punctuation `1`, CJK `1.3`, other non-ASCII `2`, total rounded up. It is an estimator for comparison, not a tokenizer claim.

## Baseline and comparison

`--update-baseline` writes `baseline.json` with fixture hashes, token stats, and, per machine id, latency medians and p95. A baseline is never written by a normal run. `compare.mjs` exits `3` on a fixture hash mismatch, `1` when a token grows more than `5%` or a snapshot p95 grows more than `20%` and `25 ms`, and prints warnings (not failures) when another metric grows more than `30%` and `50 ms`. Latency is skipped when the machine id differs or the current sample count is below `10`.

## Fixtures

`list` (200 links plus repeated nav/aside/footer), `form` (12 fields), `table` (100x6 with row buttons), `spa` (pushState routes from `/api/items`, fixed 50 ms render), `iframe` (same-origin plus a cross-site `localhost` frame through a redirect), `oopif`, `long` (3000 paragraphs, 300 controls), `noise` (deep nesting, cookie banner, hidden text, ad placeholders), plus the Phase 1.4 fixtures: `spa-items` (delayed DOM append), `longpoll` (back-to-back short polls), `cookie-banner` (fixed dialog over a button), `sticky-header` (fixed header over a button), `stale-removed` (removable/restorable button), and `dup-buttons` (three equal-name buttons). Content is generated with mulberry32 from a fixed seed; no `Math.random`, no current time, no external assets. Every response is `Cache-Control: no-store`, favicon is `204`, and each page hash is recorded in the report.

## Agent-OS & Tri-Tier Kernel Suites (`bench:agent`, `bench:engine`, `bench:spa`, `bench:corpus`)

- **`bench:agent` (`agent-bench.mjs`)**: Runs 6 real-Chrome scenarios (`S1` paginated catalog, `S2` SPA API discovery, `S3` 8-field form + cookie modal, `S4` 5-URL parallel fan-out, `S5` playbook replay, `S6` adversarial injection + human gate + stuck loop) comparing `ego_lite_legacy`, `cairn_030`, and `cairn_040_agent_os` (`33 -> 9` turns `3.67x`, `110,045 -> 10,965` `tokens_v1` `10.04x`, `36.85x` composite efficiency index, `80.4% -> 100.0%` accuracy, `3/3` vs `0/3` S6 safety gates; local loopback wall speedup `1.13x` because remote LLM TTFT is absent in local fixtures).
- **`bench:engine` (`engine-bench.mjs`)**: Zero-Chrome Tier-0 `FastHttpDomEngine` vs `ChromeCdpEngine` stateful escalation over SSR docs, JSON-LD catalog, Next.js `__NEXT_DATA__`, and SPA challenge fixtures (`1.17-3.62 ms` mean, `276-852 pages/s`).
- **`bench:spa` (`spa-bench.mjs`)**: Tier-0 SSR vs Tier-1 `WorkerSpaEngine` 40 ms delayed SPA (`p50=82.07 ms`, `15/15` settled), Vue virtual scroll, 500-node `computeLayout2d` (`p50=4.00 ms / p95=8.71 ms`), and `ExternalProcEngine` (`stdio` & `unix` socket).
- **`bench:corpus` (`corpus-bench.mjs`)**: 100-case mixed archetype corpus (`20/20` Red-Team taint blocks, `0` false positives), 20-iteration CoW `WorkerSpaPage.fork()` (`p50=1.26 ms / p95=3.098 ms`, `0` origin misfires under `HostWriteBarrier`), `CausalApiTap` browserless API replay (`67.47x` speedup), and `300` concurrent isolated contexts (`+21.43 MB` delta RSS, `73.15 KB/ctx`).

## Live public web routing (`bench:live`)

`live-web-bench.mjs` exercises Cairn's progressive three-tier router (`FastHttpDomEngine` Tier-0 -> `WorkerSpaEngine` Tier-1 -> optional headless Chrome `RemoteCdpEngine` Tier-2 with `--remote-debugging-port=0`) across 32 login-free public URLs in 6 categories (`static-ssr`, `docs`, `dev-platform`, `registry`, `spa`, and `status-page`) over a direct connection by default (ignoring broken local proxy environment variables unless `--proxy <url>` is passed).

```sh
npm run bench:live -- --out artifacts/live.json
node scripts/bench/live-web-bench.mjs --max-urls 6 --no-chrome
node scripts/bench/live-web-bench.mjs --category static-ssr,docs --no-chrome
node scripts/bench/live-web-bench.mjs --url-file custom-urls.json --compare-engines
node scripts/bench/live-web-bench.mjs --simulate-offline --offline-fallback --compare-engines
```

Options: `--out <path>`, `--timeout-ms <ms>`, `--max-urls <n>`, `--url-file <path>`, `--category <csv>`, `--compare-engines`, `--no-chrome`, `--offline-fallback`, `--require-network`, `--simulate-offline`, `--proxy <url>`.

- **Custom URLs & category filtering**: `--url-file <json|txt>` loads custom benchmark targets (validating every URL with `assertValidHttpUrl` before any probe); `--category <csv>` filters targets by category; reports always include a `byCategory` summary breakdown alongside `counts`, `routing`, and `latencyMs`.
- **Cross-engine comparison (`--compare-engines`)**: evaluates `fast-http`, `worker-spa`, and the adaptive `HybridEngineRouter` (with optional Tier-2 availability) side-by-side and emits `engineComparison` in the JSON report.
- **Honest preflight & offline/online caveat (`liveNetworkVerified: false`)**: performs 2 lightweight connectivity probes at startup. If public network is unreachable (such as in air-gapped CI or sandboxed environments):
  - default exits `0` with `mode: "live"`, `networkUnavailable: true`, `liveNetworkVerified: false`, `status: "network_unavailable"` (or exits `2` with `--require-network`).
  - `--offline-fallback` runs a built-in local `node:http` multi-archetype fixture server (with `allowLoopback: true`) and reports `mode: "offline-fallback"`, `networkUnavailable: true`, `liveNetworkVerified: false`.
  - Treat any report with `liveNetworkVerified: false` as an offline/sandbox fallback sanity run rather than live internet proof; genuine public-web claims require an online run with `--require-network` yielding `liveNetworkVerified: true`.
- **No challenge bypass**: HTTP `401`/`403`/`429`/`451`, Cloudflare Turnstile, and CAPTCHA pages are classified as `waf_or_challenge` and skipped without bypass.
- **SSRF guard**: live runs (and `--url-file` inputs) enforce `allowLoopback: false` and `allowPrivateNetwork: false`.

### Verified 32-Site Online Baseline (`scripts/bench/artifacts/live-web-latest.json`)

- **Timestamp & Environment**: `2026-12-04T23:29:48.685Z`, Node `v22.23.5` (`NODE_USE_ENV_PROXY=1`), Tier-2 headless Chrome `remote-cdp` via `--proxy http://127.0.0.1:7890`, `--require-network --timeout-ms 12000`, `liveNetworkVerified: true`.
- **Command**:
  ```sh
  env http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 all_proxy=socks5h://127.0.0.1:7890 \
      HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 ALL_PROXY=socks5h://127.0.0.1:7890 \
      NODE_USE_ENV_PROXY=1 npm run bench:live -- --require-network --timeout-ms 12000 \
      --proxy http://127.0.0.1:7890 --out scripts/bench/artifacts/live-web-latest.json
  ```
- **Overall Results (`counts.total = 32`)**:
  - **Succeeded**: `27 / 32` (`84.4%` — `26` `ok` on Tier-0 `fast-http`, `1` `escalated_ok` on Tier-1 `worker-spa`)
  - **WAF / Challenge**: `5 / 32` (`waf_or_challenge`, all escalated to Tier-2 `remote-cdp` and skipped without bypass)
  - **Network Error / Timeout**: `0` `network_error`, `0` `timeout`
  - **Escalations**: `6 / 32` (`18.75%`: `1` Tier-0 -> Tier-1, `5` Tier-0 -> Tier-2)
  - **Latency (all 32)**: mean `1121.20 ms`, median (`p50`) `632.35 ms`, `p95` `4855.24 ms`, min `81.18 ms`, max `5402.80 ms`
  - **Latency (succeeded 27)**: mean `601.15 ms`, median (`p50`) `595.68 ms`, `p95` `1200.22 ms`, min `81.18 ms`, max `1435.19 ms`
  - **Estimated Memory Saved vs. Unconditional Chrome**: `4815 MB`

| Category       | Total | Succeeded |  Ok | Escalated Ok | WAF / Challenge | Timeout | Final Tiers (`T0 / T1 / T2`) | Overall `p50` / `p95` (ms) | Succeeded `p50` / `p95` (ms) |
| -------------- | ----: | --------: | --: | -----------: | --------------: | ------: | ---------------------------- | -------------------------: | ---------------------------: |
| `static-ssr`   |     5 |         5 |   5 |            0 |               0 |       0 | `5 / 0 / 0`                  |            851.52 / 872.89 |              851.52 / 872.89 |
| `docs`         |     7 |         7 |   7 |            0 |               0 |       0 | `7 / 0 / 0`                  |            324.88 / 616.54 |              324.88 / 616.54 |
| `dev-platform` |     5 |         4 |   4 |            0 |               1 |       0 | `4 / 0 / 1`                  |          1200.22 / 2189.21 |            1001.79 / 1435.19 |
| `registry`     |     5 |         4 |   3 |            1 |               1 |       0 | `3 / 1 / 1`                  |           739.36 / 2927.88 |              660.34 / 762.62 |
| `spa`          |     6 |         6 |   6 |            0 |               0 |       0 | `6 / 0 / 0`                  |            340.51 / 424.52 |              340.51 / 424.52 |
| `status-page`  |     4 |         1 |   1 |            0 |               3 |       0 | `1 / 0 / 3`                  |          4271.99 / 5402.80 |            1065.95 / 1065.95 |

- **Honest Failure & Interstitial Notes**:
  - `waf_or_challenge` (`5`): `gitlab-explore` (`human_gate` reCAPTCHA, `2189.21 ms`), `npm-acorn` (`http_status_403` Cloudflare `Just a moment...`, `2927.88 ms`), `github-status` (`human_gate` reCAPTCHA/sitekey, `5402.80 ms`), `npm-status` (`human_gate` reCAPTCHA/sitekey, `4271.99 ms`), and `python-status` (`human_gate` reCAPTCHA/sitekey, `4855.24 ms`).
  - `escalated_ok` (`1`): `crates-serde` (`https://crates.io/crates/serde`) escalated Tier-0 -> Tier-1 `worker-spa` (`empty_interactive_tree`, `739.36 ms`, `httpStatus: 200`, `nodeCount: 0`).
  - JS bot-check HTTP 200 interstitials: `codeberg-explore` (`"Cookie monster!"`, `nodeCount: 1`, `1001.79 ms`) and `kernel-git` (`"Making sure you're not a bot!"`, `nodeCount: 9`, `503.05 ms`) returned HTTP 200 interstitial pages that passed `fast-http` without triggering `waf_or_challenge` classification.
