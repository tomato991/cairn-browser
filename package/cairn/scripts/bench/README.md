# Benchmark and token metrics

Phase 1 of [`docs/roadmap-linux-agent-browser.md`](../../../docs/roadmap-linux-agent-browser.md):
one command produces a machine-readable baseline for latency and token cost on
seven deterministic fixtures.

```sh
npm run bench                     # build + full run, writes artifacts/latest.json
npm run bench:live                # build + live public web routing benchmark (direct, no proxy)
npm run bench -- --only tokens    # token measurement only
npm run bench -- --quick          # 5 samples, 1 warmup, for CI smoke
npm run bench:update              # full run, also rewrites baseline.json
npm run bench:check               # quick run + compare against baseline.json
node scripts/bench/compare.mjs current.json baseline.json
```

Options: `--only startup|ops|tokens|workflows` (comma separated),
`--fixtures list,form,...`, `--iterations N`, `--warmup N`, `--cold-runs N`,
`--quick`, `--out PATH`, `--json`, `--update-baseline`.
Environment: `EGO_BENCH_TOKENIZER="<cmd>"` (stdin gets the snapshot text,
stdout an integer or `{"tokens":n}`, 10 s timeout, cached by sha256) and
`EGO_BENCH_KEEP=1` to keep the temporary state directory.

## Isolation

The runner always forces headless mode and
`EGO_CHROME_PROXY=http://127.0.0.1:9` with
`EGO_CHROME_PROXY_BYPASS=127.0.0.1,localhost`, so fixture traffic stays direct
while every other host fails through a dead proxy. Before measuring, it fetches
`http://bench-canary.invalid/` from the page; if that succeeds the run exits 2.
Each run uses temporary `EGO_LINUX_STATE_DIR`, `EGO_BROWSER_STATE_DIR` and
workspace directories, and stops the host and the fixture servers on exit
(including SIGINT/SIGTERM).

## Metrics

- `cold_start`: spawn the CLI until the first task space returns, fresh state
  directory per run (default 5).
- `warm_cli_start`: an empty CLI round while the host is already running (20).
- Ops, each summarised with `n/min/median/p95/max/noise/samples`:
  `task_space.create`, `page.new`, `rpc_noop`, and per fixture
  `goto`, `snapshot.first`, `snapshot.next`, `click`, `snapshot.after_action`,
  `screenshot`, plus `snapshot.mode.full|interactive|text.<fixture>`. `snapshot.diff` is reported as skipped until diff snapshots
  exist. `noise` is the relative range `(max-min)/median`; above 0.5 the sample
  is flagged `unstable`.
- Tokens: `full_page` and `only_within_viewport` per fixture and per snapshot
  mode (`legacy`, `full`, `interactive`, `text`), with
  `chars/bytes/lines/refs`, `tokens_v1` (heuristic-v1) and `tokens_b4`
  (UTF-8 bytes / 4). `tokens_external` is present only when a tokenizer command
  is configured; different tokenizers are never compared with each other.
  Ops also record `snapshot.mode.<mode>.<fixture>` first-snapshot timings and
  `snapshot.diff.<fixture>` for the form/SPA/table change scenarios; the report
  carries the resulting full/diff token counts and savings. A quality phase
  records settle waits/timeouts, blocked clicks, and heal attempt/success/
  ambiguous/miss/wrongClick on the new settle, actionability and stale fixtures.
- Workflows: form fill, SPA route changes, and a table row action. `naive_total`
  is the sum of a full snapshot after every action; `ideal_total` is the first
  snapshot plus the token count of lines that are new in later snapshots;
  `diff_potential = 1 - ideal/naive`.

heuristic-v1: English words `ceil(length/5)`, digit runs `ceil(length/3)`,
whitespace runs 1, ASCII punctuation 1, CJK 1.3, other non-ASCII 2, total
rounded up. It is an estimator for comparison, not a tokenizer claim.

## Baseline and comparison

`--update-baseline` writes `baseline.json` with fixture hashes, token stats and,
per machine id, latency medians and p95. A baseline is never written by a
normal run. `compare.mjs` exits 3 on a fixture hash mismatch, 1 when a token
grows more than 5% or a snapshot p95 grows more than 20% and 25 ms, and prints
warnings (not failures) when another metric grows more than 30% and 50 ms.
Latency is skipped when the machine id differs or the current sample count is
below 10.

## Fixtures

`list` (200 links plus repeated nav/aside/footer), `form` (12 fields),
`table` (100×6 with row buttons), `spa` (pushState routes from `/api/items`,
fixed 50 ms render), `iframe` (same-origin plus a cross-site `localhost` frame
through a redirect), `long` (3000 paragraphs, 300 controls), `noise` (deep
nesting, cookie banner, hidden text, ad placeholders), plus the Phase 1.4
fixtures: `spa-items` (delayed DOM append), `longpoll` (back-to-back short
polls), `cookie-banner` (fixed dialog over a button), `sticky-header` (fixed
header over a button), `stale-removed` (removable/restorable button) and
`dup-buttons` (three equal-name buttons). Content is generated
with mulberry32 from a fixed seed; no `Math.random`, no current time, no
external assets. Every response is `Cache-Control: no-store`, favicon is 204,
and each page hash is recorded in the report.

## Live public web routing (`bench:live`)

`live-web-bench.mjs` exercises Cairn's progressive three-tier router
(`FastHttpDomEngine` Tier-0 → `WorkerSpaEngine` Tier-1 → optional headless
Chrome `RemoteCdpEngine` Tier-2 with `--remote-debugging-port=0`) across 32
login-free public URLs in 6 categories (`static-ssr`, `docs`, `dev-platform`,
`registry`, `spa`, and `status-page`) over a direct connection by default
(ignoring broken local proxy environment variables unless `--proxy <url>` is
passed).

```sh
npm run bench:live -- --out artifacts/live.json
node scripts/bench/live-web-bench.mjs --max-urls 6 --no-chrome
node scripts/bench/live-web-bench.mjs --category static-ssr,docs --no-chrome
node scripts/bench/live-web-bench.mjs --url-file custom-urls.json --compare-engines
node scripts/bench/live-web-bench.mjs --simulate-offline --offline-fallback --compare-engines
```

Options: `--out <path>`, `--timeout-ms <ms>`, `--max-urls <n>`,
`--url-file <path>`, `--category <csv>`, `--compare-engines`, `--no-chrome`,
`--offline-fallback`, `--require-network`, `--simulate-offline`, `--proxy <url>`.

- **Custom URLs & category filtering**: `--url-file <json|txt>` loads custom
  benchmark targets (validating every URL with `assertValidHttpUrl` before any
  probe); `--category <csv>` filters targets by category; reports always include
  a `byCategory` summary breakdown alongside `counts`, `routing`, and
  `latencyMs`.
- **Cross-engine comparison (`--compare-engines`)**: evaluates `fast-http`,
  `worker-spa`, and the adaptive `HybridEngineRouter` (with optional Tier-2
  availability) side-by-side and emits `engineComparison` in the JSON report.
- **Honest preflight & fallback**: performs 2 lightweight connectivity probes at
  startup. If public network is unreachable:
  - default exits `0` with `mode: "live"`, `networkUnavailable: true`,
    `liveNetworkVerified: false`, `status: "network_unavailable"` (or exits `2`
    with `--require-network`).
  - `--offline-fallback` runs a built-in local `node:http` multi-archetype
    fixture server (with `allowLoopback: true`) and reports
    `mode: "offline-fallback"`, `networkUnavailable: true`,
    `liveNetworkVerified: false`.
- **No challenge bypass**: HTTP 401/403/429/451, Cloudflare Turnstile, and
  CAPTCHA pages are classified as `waf_or_challenge` and skipped without bypass.
- **SSRF guard**: live runs (and `--url-file` inputs) enforce
  `allowLoopback: false` and `allowPrivateNetwork: false`.
