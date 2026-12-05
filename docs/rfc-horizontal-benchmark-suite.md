# RFC: Cairn v1.3.0 Horizontal Comparison & Public Benchmark Suite

- **Version**: `1.3.0`
- **Date**: `2026-12-05`
- **Branch**: `feat/cairn-horizontal-benchmark-suite`
- **Status**: `VERIFIED` (`npm test` 1315/1315 pass + Track A/B live executions verified)

---

## 1. Purpose & Fair-Comparison Principle

Evaluating AI browser infrastructure fairly requires separating three orthogonal layers instead of conflating LLM intelligence, prompt-scaffolding strategy, and browser runtime overhead:

1. **Group A — Runtime Engine Layer (Zero LLM)**
   - Compares **Cairn (`FastHttpDomEngine` -> `WorkerSpaEngine` -> `HybridEngineRouter`)**, **Playwright Chromium Raw (Headless)**, and optional auto-detected **Lightpanda** (explicitly `skipped` if no binary is installed).
   - Measures: cold-start + navigation DOM-ready latency (`p50`/`p95` ms), state branch/reset cost (`WorkerSpaPage.fork()` CoW vs fresh Chromium `BrowserContext`), and process RSS memory delta (`/proc/<pid>/status`).
2. **Group B — Cognitive Host & Context Protocol Layer (Fixed LLM & Unified Tasks)**
   - Compares **Cairn v1.3.0** (`HybridEngineRouter` + semantic snapshot/diff + `WorkerSpaPage.fork()` + `CausalPlaybookStoreV2` + taint defense) vs **Playwright MCP** (`@playwright/mcp` real stdio JSON-RPC over headless Chromium/Chrome) vs **Playwright Raw (Accessibility + HTML DOM)**.
   - Closed-loop **Fixed-LLM Mode (`--with-llm`)**: locks exact local OpenAI-compatible LLM (`Qwen3.5-4B` on `:11435` or configured `--llm-url`, `temperature=0`, identical prompt & `maxTurns=8`) across `cairn-v1.3` and `playwright-mcp` to measure real `prompt_tokens`, `completion_tokens`, LLM turns, `browser_ms` vs `llm_ms` split, and pass rate.
   - Repeated workflow amortization (`N=1 -> N=20`): measures Cairn `CausalPlaybookStoreV2` warm replay (`runDistilledOrHeal`) vs per-run DOM/MCP execution.
   - Covert Prompt Injection Gate: measures hidden-element taint blocking (`display:none`, `visibility:hidden`, `opacity:0`, offscreen).
3. **Group C — Vision Pixel CUA Transport Reference (`vision-cua-reference`)**
   - Measures real Chromium `1280x720` PNG screenshot capture latency and base64 byte size, paired with an explicitly labeled standardized CUA vision tile token formula (`imageTokensPerStep`). Never fabricated as a full third-party model accuracy claim when external CUA API keys are absent.

---

## 2. Public Benchmark Selection & Honest Boundaries

| Benchmark                             | Decision           | Rationale                                                                                                                                                                                                                                                                                                                                                         |
| :------------------------------------ | :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **WebArena-Verified**                 | **Primary (P0)**   | Self-hosted deterministic SaaS domains (`shopping`, `shopping_admin`, `reddit`, `gitlab`) with type-normalized `agent_response` (`task_type`, `status`, `retrieved_data`) and state verification. Cleanly tests both `cairn-cold` (no playbook cache) and `cairn-warm` (`CausalPlaybookStoreV2`), plus `WorkerSpaPage.fork()` rollback on multi-step forms/carts. |
| **Online-Mind2Web**                   | **Secondary (P1)** | Live public-web generalization paired with HAL cost-vs-accuracy tradeoffs; reuses `live-web-bench.mjs` `waf_or_challenge` honest classifier (`Raw SR` and `Non-Blocked SR` reported separately).                                                                                                                                                                  |
| **WorkArena**                         | **Deferred (P2)**  | Enterprise ServiceNow DOM triggers heavy Tier-2 escalation; container setup is heavy for P0 CI gate.                                                                                                                                                                                                                                                              |
| **WebVoyager / Mind2Web 2 / OSWorld** | **Excluded**       | Search anti-bot variance (`WebVoyager`), deep-research synthesis (`Mind2Web 2`), or full desktop OS GUI (`OSWorld`, out of scope for headless browser runtime).                                                                                                                                                                                                   |

### Honest Architectural Boundaries (Must Be Disclosed in Every Report)

1. **No CAPTCHA / WAF Bypass**: Cloudflare Turnstile, `401/403/429`, and bot walls remain classified as `waf_or_challenge` and skipped.
2. **Tier-2 Heavy Rendering Escalation**: WebGL/Canvas/heavy-layout workflows escalate to Tier-2 (`ChromeCdpEngine` / `FirefoxBiDiEngine`), inheriting real browser RAM/cold-start baselines while retaining semantic diffing & Playbook replay.
3. **In-Memory CoW `fork()` Scope**: `WorkerSpaPage.fork()` rolls back in-process DOM/JS state (`~1.3 ms`); external committed HTTP POST side-effects or escalated Tier-2 processes cannot be undone by local memory CoW alone.

---

## 3. Dual-Track Implementation Plan

### Track B — `package/cairn/scripts/bench/matrix-harness-bench.mjs`

- CLI flags: `--out <path>`, `--iterations <n>`, `--repeat <n>`, `--with-llm`, `--llm-url <url>`, `--llm-model <id>`, `--no-mcp`, `--json`
- Deterministically serves local `127.0.0.1:0` multi-archetype tasks (SSR catalog, delayed SPA filtering/pagination, multi-step cart form + rollback, repeatable API catalog queries, covert injection trap).
- Runs real local engines (`cairn-tier0-fast-http`, `cairn-tier1-worker-spa`, `cairn-hybrid`, `cairn-playbook-warm`, `playwright-mcp`, `playwright-raw`, `vision-cua-reference`, plus optional `lightpanda`).
- Emits schema-validated JSON report (`runId`, `environment`, `versions`, `groupA_runtime`, `groupB_cognitive`, `groupC_vision_transport`, `closedLoopLlm`, `comparisonSummary`) with zero host path leaks.

### Track A — `package/cairn/scripts/bench/public-bench-bridge.mjs`

- Supports adapters:
  - `--adapter webarena-archetypes` (default built-in deterministic 16-task multi-domain suite across `shopping`, `shopping_admin`, `reddit`, `gitlab` conforming to `WebArena-Verified` `agent_response` `{ task_type, status, retrieved_data }` + `url_match` / `string_match` / `program_html` checks, running both `cairn-cold`, `cairn-warm`, and `playwright-mcp` baseline where enabled)
  - `--adapter webarena-live --urls-json <path>` (targets external running WebArena Docker sites via `WA_SHOPPING`, `WA_SHOPPING_ADMIN`, `WA_REDDIT`, `WA_GITLAB`)
  - `--adapter online-mind2web --tasks <jsonl|json>` (evaluates task JSONL with strict SSRF guard + `waf_or_challenge` honesty breakdown)
- Always tags `environment`: `"self_contained_webarena_archetypes"` vs `"live_webarena_docker"` vs `"live_online_mind2web"` so local verification and container runs are never conflated.

### Integration & Release Gates

- `package/cairn/package.json`: add `"bench:matrix"` and `"bench:webarena"` npm scripts.
- `package/cairn/scripts/bench/README.md`: document both suites and latest verified baselines.
- Behavioral tests:
  - `package/cairn/tests/bench/matrix-harness.test.mjs`
  - `package/cairn/tests/bench/public-bench-bridge.test.mjs`
- Quantitative Acceptance Gates (all executed after final merge under Node `>=22`):
  1. Existing `npm test` (`1304+` unit/bench tests) passes `100%` with new behavioral tests included.
  2. Track B (`matrix-harness-bench.mjs`) completes cleanly against real `@playwright/mcp` + real Playwright Chromium + real Cairn `v1.3.0` + real local `Qwen3.5-4B` (`--with-llm`), recording real measured ratios cleanly (`4.83x` 2-turn snapshot token compression and `19.0x` N=20 repeated token reduction `1,792 -> 94.3 tok/run` vs `@playwright/mcp`, `5.42x` N=20 `CausalPlaybookStoreV2` browser-baseline amortization / `1.35x` over uncached MCP re-runs, `295.6x` Tier-0 & `5.78x` Tier-1 runtime speedup over headless Chromium, plus `100%` `6/6` covert injection block rate vs `@playwright/mcp` `50%`).
  3. Track A (`public-bench-bridge.mjs`) passes `16/16` across all 4 `WebArena-Verified` archetypes (`shopping`, `shopping_admin`, `reddit`, `gitlab`) with clear `Tier-0/1/2` split and `cairn-cold` vs `cairn-warm` delta, zero host path leaks in generated artifacts.

---

## 4. Verified Run Summary (`2026-12-05`)

- **Track B (`package/cairn/scripts/bench/artifacts/matrix-harness-latest.json`)**:
  - Group A: `cairn-tier0-fast-http` `1.924 ms` p50 / `20.6 MB` RSS vs `playwright-chromium-raw` `568.737 ms` p50 / `585.02 MB` RSS (`295.6x` speedup); `cairn-tier1-worker-spa` `98.443 ms` p50 (`5.78x` vs Chromium), `fork()` CoW `1.116 ms` p50; `lightpanda` honestly reported as `skipped (binary_not_installed)`.
  - Group B: 2-turn snapshot `366` vs `1,768` tokens (`4.83x`); `N=20` repeat `708.73 ms` (`94.3 tokens/run`) vs `@playwright/mcp@0.0.86` `956.39 ms` (`1,792 tokens/run`); 6-vector covert injection block `100%` (`6/6`) vs `@playwright/mcp` `50%` (`3/6`).
  - Group C (`vision-cua-reference`): `1280x720` PNG capture `67.717 ms` p50, `110,361` bytes (`1,105` OpenAI / `1,229` Anthropic tile tokens/step).
  - Closed-Loop Fixed-LLM (`Qwen3.5-4B` `:11435`, `temperature=0`, 3 tasks): `cairn-v1.3` `3/3`, `3,851` prompt tokens, `380.06 ms` browserMs vs `@playwright/mcp` `3/3`, `6,917` prompt tokens (`1.80x` more), `3,058.64 ms` browserMs (`8.05x` slower runtime).
- **Track A (`package/cairn/scripts/bench/artifacts/webarena-archetypes-latest.json`)**:
  - `cairn-cold`: `48/48` (`100%` SR), `p50=98.907 ms`, `108.38 tokens/run`, `forkP50=1.365 ms`, hygiene `6/6`.
  - `cairn-warm` (`CausalPlaybookStoreV2`): `48/48` (`100%` SR), `p50=14.035 ms` (`7.05x` faster), `87.33 tokens/run`, `forkP50=1.176 ms`, hygiene `6/6`.
  - `@playwright/mcp@0.0.86`: `14/16` (`87.5%` SR), `p50=1109.451 ms`, `418.44 tokens/run`.
