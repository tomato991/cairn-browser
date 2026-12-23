# Linux Agent Browser Roadmap

> 2026-12-03: this roadmap predates the **Cairn** rename. "The Linux port"
> below now ships as Cairn (`tomato991/cairn-browser`, formerly
> `tomato991/ego-lite-linux`), with `cairn` as the primary command and
> `ego-browser` as a compatible alias.

**Status:** Phase 1–6 VERIFIED (`v1.0.0`) | Milestone 2–3 VERIFIED (`v1.1.0–v1.3.0`) | Native Shell & P0–P2 Wave 4 VERIFIED (`v1.9.0`) | `v2.0.0` Perf Overhaul & Hardening VERIFIED | `v2.1.0` Deterministic 3D & Browser Productivity Toolchain VERIFIED | 2026-12-08
**Branch:** `feat/v2.1-threejs-studio-cdp-mcp` (`v2.1.0`) <- `swarm/v2.1/rel-version`
**Phase 1–4:** complete & verified (`v0.4.0` Agent-OS).
**Phase 5 (Cairn 0.5.0–0.5.1 Cinema Brand, Control Menu & Stability):** VERIFIED — Sculpted Obsidian Waystone logo (`cairn.svg` + `128/256/512` transparent-corner PNGs), 6 MV3 Chrome themes (`dark`, `light`, `aurora`, `amber`, `crimson`, `paper` + `system`), cinema Command Deck `home.html` with live `#themes` Studio & `Cmd/Ctrl+K` combobox palette, glassmorphic telemetry HUD, global min WCAG contrast `>= 4.78:1`, `0.5.1` shared-context fix for Chrome 152 native 3-dot crash (`openLinuxWindow`), redesigned top-right Cairn Control Menu (`#app-menu-btn`, shortcut `M`), X11 128px `_NET_WM_ICON` cap + hicolor `postinst`/`postrm` icon cache refresh, and `0.5.1` `.deb` verified.
**Phase 6 (Cairn 0.6.0 -> 1.0.0 Pluggable Browser Engine SPI & AI-Native Kernel):** **Phase 6A–6C VERIFIED** (`1,232/1,232` unit tests, `npm run bench:engine`, `npm run engine:e2e`, `npm run bench:spa`, `npm run worker-spa:e2e`, `npm run bench:corpus`, `npm run phase6c:e2e`, and `npm run bench:live` script lockstep for `v1.0.0`).
**Milestone 4 (`v1.8.0+` Native `cairn-shell`, Multi-Window, Slimming & External Agent Audits):** VERIFIED (`main @ 6822270`) — Castlabs Electron `v45.5.0+wvcus` native shell (`package/cairn-shell`), `.deb` slimmed to `126M` (`382,408 KB`), multi-window isolation + `--process-per-site` burst perf (`+0` renderers/window, `-51.5% Private_Dirty`, `-22.1% PSS`), `CI/test` & `CI/bench` green, OpenCode (`14/14`) & Kimi `deepseek-v4.1-flash-1017` (`14/14` core, `15/16` extended) E2E audits merged (`README.md` Table 5).
**Scope:** Our Linux port (`main` / `cairn-browser` + `cairn-shell`), not upstream ego-lite.
**Related:** [`task-priority-matrix.md`](./task-priority-matrix.md) | [`rfc-v1.9-native-shell.md`](./rfc-v1.9-native-shell.md) | [`skills/ego-browser/references/install-linux.md`](../skills/ego-browser/references/install-linux.md)

## 1. Positioning

This browser exists for AI agents, not for people browsing day to day. A human
opens tabs, reads pages, and manages profiles; an agent executes a task and pays
for every observation and every round trip. The Linux port is therefore
optimized for four things, in this order of internal design weight:

- **Token efficiency** — the snapshot and the conversation history are the
  dominant cost of a run.
- **Determinism** — the same page and the same script should produce the same
  observation and the same action target, run after run.
- **Speed** — wall-clock latency per step, not just tokens per step.
- **Safety** — unattended agents read attacker-controlled content and touch real
  credentials, downloads, and uploads.

Feature parity with a consumer browser is not a goal. A capability earns its
place only when it improves one of these four without making another worse.

## 2. Status (Phase 1)

Phase 1 is complete on `feat/linux-host`. Each row records the commit that
closed the item and the evidence the fixture set reported.

| Phase 1 item                                 | Status         | Commit               | Key evidence                                                                                                                                              |
| -------------------------------------------- | -------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Benchmark and token metrics**              | Done           | `020f64e`            | 13 deterministic fixtures; P50/P95 and token baseline; regression gate.                                                                                   |
| **Snapshot pruning**                         | Done           | `440122b`            | `mode=full/interactive/text` plus `maxTokens`; default output byte-identical; full: list -43%, table -60%, long -43%; interactive: long -98%, noise -97%. |
| **Stable refs and diff snapshot**            | Done           | `3cafb10`            | Diff savings form 92.5%, spa 90.6%, table 99.6%; `diffText` 14.1% of full; 7 fallback reasons.                                                            |
| **Settle, actionability, stale-ref healing** | Done           | `b42b2f2`            | 6 new fixtures; settle quiet 259 ms, long-poll timeout ~2 s; structured `blockedBy`; healing unique-only, wrong clicks 0.                                 |
| **Security defaults (balanced)**             | Done (partial) | `7cba510`, `e04cdb1` | Private download directories plus executable deny; upload `realpath` whitelist; dialog hold plus TTL; geolocation and peers denied; JSONL audit.          |

### Known gaps from Phase 1

- `Browser.setPermission` accepts only geolocation, notifications, camera,
  microphone, and midi on Chrome 158; `clipboardReadWrite`, `idleDetection`, and
  sensors have no valid CDP name and are documented as unenforced.
- Stale-ref healing matches by role plus name uniqueness; the `landmarkPath`/`id`
  fingerprint and a LRU-2000 cache are simplified or not implemented.
- Download-to-task routing uses per-context directories rather than
  frameId → target → space; cross-task isolation is by context directory.
- The sticky-header scroll assertion and the `action.retryCount` metric are not
  yet covered.
- _(Closed in `v1.3.0`: durable diff baseline persistence in `src/linux/diff-baseline-store.ts` (`diff-baselines.json`, atomic `0o600`, LRU `64`, `24h` TTL) survives host restarts; disable via `CAIRN_PERSIST_DIFF_BASELINES=0`.)_

## 3. Status (Phase 2)

Phase 2 is complete on `feat/linux-host`. Items 2.1 through 2.5 are complete;
each row records the commit that closed the item and the evidence the fixture
set reported.

| Phase 2 item                                      | Status      | Commit    | Key evidence                                                                                                                     |
| ------------------------------------------------- | ----------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Network observation**                           | Done        | `303d6f0` | `page.network` / `page.responseBody`; 100 XHR list 793 tokens; query/header redaction; strict denied.                            |
| **MCP server**                                    | Done        | `1785f3d` | 11 stdio JSON-RPC tools; initialize/tools/list/tools/call; snapshot + click + network e2e; 16 MCP unit tests.                    |
| **Crash supervisor + recovery**                   | Done        | `18cded6` | `kill -9` Chrome recovers in 611 ms; `kill -9` host in 780 ms; tabs/active restored; old refs stale(`restarted`); generation++.  |
| **Isolation modes + queues + quotas + locks**     | Done (2.4a) | `96bb49a` | shared/ephemeral; per-space lanes; tab/memory/download quotas; AES-GCM cookie bundles; account locks with fence.                 |
| **Profile isolation (separate Chrome instances)** | Done        | `43fe576` | Per-profile `user-data-dir`; A/B/C e2e pass: cookie isolation, killing one instance leaves the others serving, delete cleans up. |
| **Host-side policy engine**                       | Done        | `dd0a1b5` | Origin/action classes; confirm flow (`EGO_CONFIRM_ALLOW`/`EGO_CONFIRM_CMD`); credential refs; taint tracking.                    |
| **Marked screenshot (SoM)**                       | Done        | `5f6853a` | `screenshot({marks:true})`; at most 200 marks; overlay node removed in `finally`.                                                |

### Known gaps from Phase 2

- Marked-screenshot mark offsets across frames/OOPIFs and `fullPage`
  positioning are approximate.
- PDF and `fill_form` exist in MCP but not as full `Page` APIs.
- _(Closed in `v1.2.0`: priority + RR + aging semaphore in `src/linux/locks.ts`, Linux `/proc/<pid>/smaps_rollup` PSS quota & `60s/120%` background tab auto-reclaim in `src/linux/task-spaces.ts`, `copyProfileTemplate()` in `src/linux/profiles.ts`, and MCP `task_space` `isolation`/`cookieBundle`/`quota`/`authState` exposure in `src/mcp/runtime.ts`.)_

## 4. Status (Phase 3)

Phase 3 is complete on `feat/linux-host`. Items 3.1 through 3.5 are complete;
each row records the commit that closed the item and the evidence the fixture
set reported.

| Phase 3 item                           | Status | Commit      | Key evidence                                                                                                                                                                               |
| -------------------------------------- | ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Fingerprint locator + self-healing** | Done   | `41e7fc6`   | role+name+landmark+id/testid fingerprint; unique-only heal; ambiguous returns candidates; wrong clicks 0.                                                                                  |
| **Full iframe support**                | Done   | this change | Same-process and OOPIF snapshots share one frame plan; nested same-process → OOPIF works; `frameId` on child refs; click works; `EGO_SAME_PROCESS_IFRAME=0` rolls back.                    |
| **Semantic table/list output**         | Done   | `1542472`   | Text tables compressed into row summaries; full table tokens -61%; interactive refs preserved; legacy output byte-identical.                                                               |
| **Chrome version policy + doctor**     | Done   | `a4df950`   | parse/compare/range 140-170; `ego-browser doctor [--json] [--strict]` 11 checks; strict refuses an out-of-range version.                                                                   |
| **Auth state import/export**           | Done   | `73e9879`   | Encrypted cookies, localStorage, and sessionStorage bundles; AES-GCM; `0600`; no plaintext in audit or bundle; strict denied.                                                              |
| **Minimal agent overlay**              | Done   | `0971d28`   | Read-only Neon telemetry pill (state/intent/progress + expandable micro-log) plus 2px DOM highlight; escaped markup; one stylesheet per document/frame; TTL; clear; no page-content trust. |

### Known gaps from Phase 3

- Same-process iframe recursion is on by default for pruned snapshots
  (`EGO_SAME_PROCESS_IFRAME=0` disables it); the legacy snapshot path still
  ignores every child frame.
- _(Closed in `v1.3.0`: diff keys and stale-ref heal fingerprints are scoped by `frameId` (`frameId:backendNodeId`) across `snapshot-diff.ts`, `snapshot-ax.ts`, `stale-heal.ts`, and `host.ts`, preventing cross-frame backend-node-ID collisions.)_
- _(Closed in `v1.2.0`: profile template copy, `/proc/<pid>/smaps_rollup` PSS quotas, priority/RR aging semaphore, `60s/120%` automatic quota reclaim, and MCP `isolation`/`cookieBundle`/`quota`/`authState` exposure.)_

## 4.5. Phase 4 — Cairn 0.4.0 "Agent-Native Super-Browser (Agent-OS)"

**Version Target:** `0.4.0` (`feat/cairn-agent-os`)
**Design Date:** 2026-12-04
**Design Goal:** Elevate AI agents of every capability tier (from compact local 4B/Flash models to frontier reasoning models) to high-precision, low-turn, deterministic web execution — achieving an order-of-magnitude to 100x reduction in LLM turns, tokens, and wall-clock latency compared to raw low-level ReAct browser loops (`ego-lite` legacy) while preserving 100% backward compatibility and host-enforced security.

### First-Principles Efficiency Model

Low-level browser tools force every agent into a high-turn ReAct loop:

```text
total_task_cost = LLM_turns * (prompt_tokens + model_latency)
                + obstacle_and_retry_overhead
                + redundant_dom_parsing_tokens
```

Phase 4 collapses multi-turn browser choreography into deterministic, zero-external-LLM, sub-50ms browser-side primitives:

| Pillar                                                                  | Module (`package/cairn/src/`)                                 | SDK & MCP Surface                                                                             | Status     | Verified Evidence (Real Chrome 152.0.7977.75)                                                                                                                                                                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **4.1 Cognitive Page Sense Engine**                                     | `agent-os/sense.ts`                                           | `page.sense(opts)` / MCP `sense`                                                              | `VERIFIED` | `lite` digest `173–348` tokens (`<= 450` cap), archetype + obstacles + 6 hidden prompt injections + boundary escaping                                                                                                                                 |
| **4.2 Network API Auto-Discovery & Projection**                         | `agent-os/api-discover.ts`                                    | `page.discoverApis()` / `page.queryApi()` / MCP `network(op=discover\|query)`                 | `VERIFIED` | S2 SPA: `1` turn, `125.5 ms` (`2.74x` faster), `6.65x` fewer tokens, `100%` accuracy (50/50 orders vs 2% legacy)                                                                                                                                      |
| **4.3 API-First & Schema-Driven Extractor + Auto-Paginator**            | `agent-os/extract.ts`                                         | `page.extract(opts)` / MCP `extract`                                                          | `VERIFIED` | S1 5-page catalog: `60/60` deduped items in 1 extract call (`9.80x` fewer tokens, `3x` fewer turns, `29.4x` efficiencyIndex)                                                                                                                          |
| **4.4 Intent Act, Auto-Obstacle Shield, Semantic Smart-Fill & Verify**  | `agent-os/intent-act.ts`                                      | `page.actIntent()` / `page.smartFill()` / `page.dismissObstacles()` / MCP `act` & `fill_form` | `VERIFIED` | S3 8-field form + cookie modal: `1` turn (`11x` fewer), `17.16x` fewer tokens, `714.4 ms`, `100%` accuracy (`188.76x` efficiencyIndex)                                                                                                                |
| **4.5 Deterministic Playbook Compiler & Self-Healing Runner**           | `agent-os/playbooks.ts`                                       | `task.playbook()` / `page.runPlaybook()` / MCP `playbook`                                     | `VERIFIED` | S5 replay: `1` turn (`4x` fewer), `338` tokens (`58.58x` fewer vs legacy), `234.32x` efficiencyIndex, `0o600` store + `{{cred:...}}` preserved                                                                                                        |
| **4.6 Same-Space RWLock, Priority Queue & Multi-Page Parallel Fan-Out** | `linux/host.ts` + `agent-os/parallel.ts`                      | `task.parallel(opts)` / MCP `parallel`                                                        | `VERIFIED` | Concurrent same-space reads + priority aging + S4 5-URL fan-out in `654–916 ms` (`5x` fewer turns, `8.74x` fewer tokens, `0` tab leaks)                                                                                                               |
| **4.7 Co-Pilot Diagnostics, Anti-Loop & Human-Gate Handoff**            | `agent-os/diagnose.ts`                                        | `page.diagnose()` / MCP `diagnose`                                                            | `VERIFIED` | S6 adversarial: `inj:true, gate:true, loop:true` (clean `handoff`, zero CAPTCHA bypass) vs `0/3` in legacy and 0.3.0                                                                                                                                  |
| **4.8 CLI E2E Parity, Home Telemetry UI & `bench:agent` Gate**          | `run.ts`, `assets/home.html`, `scripts/bench/agent-bench.mjs` | `cairn nodejs --sdk-path`, `npm run bench:agent`, `npm run agent-os:e2e`                      | `VERIFIED` | Overall composite: `3.67x` turns, `10.04x` tokens_v1 (`13.80x` bytes), `1.13x` Chrome wall, `36.85x` efficiencyIndex, `100%` avg accuracy; `nodejs --sdk-path` verified (`EGO_BROWSER_REAL_E2E_CLI=~/.local/bin/cairn`); `.deb` `cwd=/` zero-arg pass |

### Security & Compatibility Invariants (Zero-Regression Redlines)

1. **100% Backward Compatibility**: All 16 native `ego` bindings, all 12 legacy MCP tools, and `role "name" [ref=N]` snapshot output remain intact.
2. **Host-Enforced Security**: Every Phase 4 primitive inherits `balanced`/`strict` action policy, `<untrusted_page_content>` framing, hidden-text prompt-injection scanning, taint tracking, `{{cred:service.field}}` redaction, and JSONL audit logging. `assertSafeToolSurface` continues to reject security-control leakage in MCP tool schemas.
3. **Human-Gate Compliance**: `dismissObstacles` only dismisses non-destructive overlays (cookie consent, newsletter/promo popups, generic close buttons) and NEVER auto-submits payment, login, destructive actions, or CAPTCHA/anti-bot challenges; detected human gates trigger clean `handoff` recommendations.
4. **Tier-Adaptive Scaffolding**: `profile: "lite" | "balanced" | "pro"` adapts output compactness and inline next-action menus so small/local models (`lite`, `<= 400–1200` tokens) achieve high completion rates without context overflow.

### Phase 4 Quantitative Acceptance Redlines

- **R1 (Correctness & Zero Regression)**: `npm test` (1083+ existing + all new Agent-OS unit tests), `npm run typecheck`, `npm run style:check`, `npm run mcp:e2e`, `npm run recovery:e2e`, `npm run phase24a:e2e`, and fixed `npm run e2e` all pass 100% with 0 skips/failures.
- **R2 (Efficiency Multiplier — `bench:agent`)**: Reproducible fixture benchmark comparing `ego-lite` legacy workflow vs `Cairn 0.3.0` vs `Cairn 0.4.0` Agent-OS demonstrates:
  - Multi-page paginated table/card extraction (5 pages): `>= 25x` token reduction and `>= 10x` LLM-turn reduction (1 turn vs 10+ turns).
  - Multi-URL parallel research (5 pages): `>= 10x` LLM-turn reduction and `>= 2.5x` wall-clock speedup via same-space concurrency.
  - Complex form + cookie banner + validation: `>= 6x` LLM-turn reduction and `100%` first-attempt field accuracy without obstacle failure.
  - Compiled Playbook replay (repeat multi-step task): `>= 50x` token reduction (1 call, 0 intermediate snapshots).
  - Composite Agent-OS Efficiency Index (turns × tokens reduction): documented honestly with raw JSON numbers, no synthetic padding.
- **R3 (Weak-Model Elevation — "人人成神" Gate)**: `sense(profile="lite")` digest stays `<= 500` tokens across standard/noise/form/table/SPA fixtures, emits deterministic semantic affordances + obstacle alerts + prompt-injection flags, and `diagnose()` catches synthetic stuck loops and human gates with `100%` precision.
- **R4 (Concurrency & Latency)**: Same-space read-only calls (`snapshot`/`sense`/`extract`/`network`) execute concurrently in `LinuxHost` while mutating actions retain strict per-space serialization.
- **R5 (Packaging & UI Integrity)**: Rebuilt `cairn_0.4.0_amd64.deb` and `cairn-ego-compat_0.4.0_amd64.deb` unpack cleanly into `/tmp`, launch with `cwd=/` and zero CLI arguments, pass `cairn doctor`, and upgraded `home.html` passes contrast & visual verification in both Light and Dark themes.

## 4.6. Phase 5 — Cairn 0.5.0–0.5.1 "Obsidian Monolith: Cinema-Grade Brand, 6-Theme Shell, Control Menu & Stability"

**Version Targets:** `0.5.0` (`feat/cairn-cinema-design-v050`) & `0.5.1` (`fix/cairn-v051-dock-icon-and-menu`)
**Design Intelligence Source:** `ui-ux-pro-max` (Glassmorphism + Dark Precision IDE/Developer Tool + Single-Family Geometric Sans/Mono + WCAG >= 4.5:1 + Reduced Motion + Focus Trap)

### Frozen 6-Theme Chrome MV3 & Page Token Specification

| Theme Key | Display Name | Extension Dir          | Chrome `frame`    | Chrome `frame_inactive` | Chrome `toolbar`  | Chrome `tab_text` | Chrome `tab_background_text` | Chrome `bookmark_text` | Chrome `ntp_background` | Chrome `ntp_text` | Chrome `button_background` | `ntp_logo_alternate` |
| --------- | ------------ | ---------------------- | ----------------- | ----------------------- | ----------------- | ----------------- | ---------------------------- | ---------------------- | ----------------------- | ----------------- | -------------------------- | -------------------: |
| `dark`    | Obsidian     | `chrome-theme`         | `[11, 13, 18]`    | `[17, 20, 28]`          | `[19, 22, 30]`    | `[244, 246, 250]` | `[148, 163, 184]`            | `[244, 246, 250]`      | `[11, 13, 18]`          | `[244, 246, 250]` | `[100, 210, 255]`          |                  `1` |
| `light`   | Alabaster    | `chrome-theme-light`   | `[242, 244, 248]` | `[230, 234, 241]`       | `[255, 255, 255]` | `[15, 23, 42]`    | `[71, 85, 105]`              | `[15, 23, 42]`         | `[242, 244, 248]`       | `[15, 23, 42]`    | `[2, 132, 199]`            |                  `0` |
| `aurora`  | Aurora       | `chrome-theme-aurora`  | `[7, 13, 22]`     | `[11, 20, 34]`          | `[13, 24, 38]`    | `[236, 254, 255]` | `[125, 173, 189]`            | `[236, 254, 255]`      | `[7, 13, 22]`           | `[236, 254, 255]` | `[45, 212, 191]`           |                  `1` |
| `amber`   | Noir Gold    | `chrome-theme-amber`   | `[16, 13, 11]`    | `[24, 20, 17]`          | `[26, 22, 18]`    | `[249, 244, 236]` | `[168, 154, 136]`            | `[249, 244, 236]`      | `[16, 13, 11]`          | `[249, 244, 236]` | `[245, 176, 65]`           |                  `1` |
| `crimson` | Velvet Rose  | `chrome-theme-crimson` | `[17, 10, 14]`    | `[26, 15, 21]`          | `[29, 17, 24]`    | `[253, 242, 248]` | `[186, 145, 165]`            | `[253, 242, 248]`      | `[17, 10, 14]`          | `[253, 242, 248]` | `[244, 114, 182]`          |                  `1` |
| `paper`   | Sandstone    | `chrome-theme-paper`   | `[241, 236, 228]` | `[229, 222, 211]`       | `[252, 250, 246]` | `[28, 25, 23]`    | `[87, 83, 78]`               | `[28, 25, 23]`         | `[241, 236, 228]`       | `[28, 25, 23]`    | `[180, 83, 9]`             |                  `0` |

### Phase 5 Deliverables & Quantitative Redlines

- **D1 Flagship Brand Logo**: Sculpted 3-tier Luminous Obsidian Waystone SVG (`package/cairn/assets/cairn.svg` == `docs/assets/cairn.svg`, `viewBox="0 0 512 512"`) + crisp Lanczos-supersampled `cairn-128.png` / `cairn-256.png` / `cairn-512.png` installed in `.deb` hicolor icon dirs.
- **D2 6-Theme Chrome Shell & CLI**: Full `system | dark | light | aurora | amber | crimson | paper` support across `theme.ts`, `assets.ts`, `run.ts` (`cairn theme <name>`), `home.html` URL sync (`#theme=`/`?theme=`), and 6 bundled MV3 Chrome theme extensions.
- **D3 Cinema Command Deck UI/UX (`home.html`)**: Volumetric ambient lighting, glassmorphic Bento overview, dedicated `#themes` Studio with live miniature Chrome-window preview cards, upgraded `#agent-os` interactive 7-tool inspector + tier gauge, Zero-CDN `#architecture` SVG pipeline, `#security` matrix, `Cmd/Ctrl+K` command palette with focus trap, `prefers-reduced-motion`, WCAG `>= 4.5:1` across all 6 themes, zero emojis, zero external CDNs.
- **D4 Glassmorphic In-Page Telemetry HUD (`overlay-design.ts`)**: Upgraded frosted glass pill & crisp corner-accent highlight preserving 100% of ARIA semantics and `overlay-design.test.mjs`.
- **D5 Documentation & Packaging Lockstep (`0.5.0` -> `0.5.1`)**: `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, `docs/release.md`, `version.ts`, `package.json`, `cairn-compat/package.json` synced through `0.5.1`; multi-theme real Chrome 152 screenshots visually verified; `cairn_0.5.1_amd64.deb` + `cairn-ego-compat_0.5.1_amd64.deb` built and verified with `cwd=/` zero-arg launch.
- **D6 Shared-Context Stability, Top-Right Control Menu & Icon Cache Refresh (`0.5.1`)**:
  - Fixed Chrome for Testing 152 deterministic `SIGSEGV` (`cr2=0x58`) on native three-dot AppMenu open by moving `openLinuxWindow()` `"Cairn"` from an `ephemeral` off-the-record `BrowserContext` to persistent `{ isolation: "shared" }` (auto-migrating empty legacy ephemeral `"Cairn"` spaces and falling back cleanly under `strict` policy `EGO_POLICY_DENIED`), while propagating all 6 resolved themes (`isResolvedTheme`).
  - Added the persistent top-right three-dot **Cairn Control Menu** (`#app-menu-btn`, shortcut `M`, `role="menu"` popover `#app-menu-popover`) across all 5 Command Deck views with 7-mode Theme orb strip, 3-tier Cognitive Budget switcher (`Lite 450` / `Balanced 1200` / `Pro 3000`), View switcher (`1`–`5`), Power Actions, and full roving-focus keyboard navigation.
  - Updated `install-linux.sh` and `build-deb.sh` with full hicolor sizes (`scalable` + `128x128`/`256x256`/`512x512`), `DEBIAN/postinst`/`postrm` `gtk-update-icon-cache` + `update-desktop-database` hooks, and clamped `set-window-icon.py` `_NET_WM_ICON` payloads (`cairn-128.png`) within X11's 16-bit `65,535`-word (`262,140`-byte) request length cap.

## 4.7. Phase 6 — Cairn 0.6.0 -> 1.0.0 "Pluggable Engine SPI & AI-Native Kernel (Cairn-Zero)"

**Version Target:** `0.6.0 -> 1.0.0` (`feat/cairn-v060-engine-spi`)
**Strategic Verdict:** Dual-Kernel Architecture + High-Level `CairnEngine` SPI + Stateful Escalation (2026-12-04).

### Why Dual-Kernel + Stateful Escalation (vs. Full Browser Rewrite or Chrome-Only)

- **Why not rewrite 35M lines of Chromium:** Roughly **~85% (~30M LoC)** of Chromium exists strictly for human pixel rasterization, GPU compositing (`cc/`, `gpu/`, `skia`, `angle`, `dawn` ~7.5M), audio/video/WebRTC/DRM (`media/`, `ffmpeg`, `webrtc`, `widevine` ~6.5M), desktop/mobile native shells (`chrome/`, `ash/`, `ui/views`, `android/`, `ios/` ~6.0M), DevTools/extensions (~4.2M), hardware/printing (`WebXR`, `WebUSB`, `PDFium` ~2.8M), and subpixel font shaping (~1.2M; only Latin/CJK monospace width estimation is retained so virtualized lists do not collapse). Reusing proven OSS crates (`V8`/`QuickJS-NG`, `html5ever`, `selectors`, `taffy`, `boring`/`hyper`) reduces a self-hosted AI-native DOM/CSSOM/Event-Loop/WebIDL kernel (**`Cairn-Zero`**) to **~48,000–76,000 LoC of Rust** covering 80%+ of real-world agent traffic.
- **Why not bet 100% on a custom engine:** The remaining ~15% (`Blink` DOM/CSSOM + WebIDL ~3.3M LoC) follows a steep power-law tail—the first 80% of sites take ~50k–76k LoC, while pushing 80% -> 98% collides with thousands of long-tail Web APIs and historical quirks. Conversely, Chrome+CDP alone pays **120–350 MB** per space and cross-process JSON/AXTree IPC on every observation.
- **80/20 Dual-Kernel + License Firewall:**
  - **Fast path (80%+ traffic):** Runs on built-in MIT-licensed **`Cairn-Zero`** (Tier-0 `FastHttpDomEngine` at 2–8 MB / < 5 ms -> Tier-1 isolated Worker SPA at 15–25 MB), unlocking native zero-copy semantic graphs, monotonic `epoch` DOM-delta, kernel-level `TaintBit` tracking, deterministic `Quiescence`, and Linux MMU CoW `page.fork()`.
  - **Hard-tail path (15%–20% traffic):** Canvas/WebGL/Figma, commercial WAF challenges (Turnstile/Akamai/DataDome/PerimeterX), complex rich-text editors (ProseMirror/Monaco/Slate), WebRTC/WebAuthn/3DS payment sandboxes, and human-takeover gates escalate deterministically in **150–300 ms** via **`PortableSessionBundle`** (`cookies`, per-origin `storage`, `historyStack`, `viewport`, `proxyBindingId`, `ephemeralDomDraft`, `taintManifest`) to an out-of-process adapter (**`ChromeCdpAdapter`**, **`FirefoxBiDiAdapter`**, **`RemoteCdpAdapter`**, or **`external-proc`**).
  - **MIT / AGPL License Firewall:** Built-in `CairnEngine` SPI, `ChromeCdpAdapter`, and `Cairn-Zero` remain strictly MIT / Apache-2.0 / BSD. Any AGPL-3.0 external micro-engine (e.g., Lightpanda) is strictly isolated out-of-process over Unix socket / WebSocket IPC via `external-proc` (`LightpandaAdapter`), never statically linked.
  - **High-Level Semantic SPI Boundary:** Existing Cairn code references 149 distinct CDP methods across 12 domains; `CairnEngine` (`package/cairn/src/engine/spi.ts`, `types.ts`) intentionally sits _above_ CDP (`navigate`, `snapshot`, `act`, `network`, `dehydrate`, `hydrate`, `fork`, `inspectEscalation`) so light kernels never emulate CDP JSON wire traffic while preserving all 17 MCP tools and Agent-OS capabilities (`sense`, `extract`, `smartFill`, `actIntent`, `playbook`, `parallel`, `diagnose`).

### Phase 6 Staged Roadmap, Exit Metrics & Kill Criteria

| Stage & Version                                                                                                                                   | Core Deliverables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Exit Metrics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Kill Criteria                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 6A (`v0.6.0`)** <br/> _Weeks 1–6_ <br/> **SPI + Tier-0 + Escalation**                                                                     | 1. Freeze `CairnEngine` SPI v1 (`types.ts`, `spi.ts`) and wrap Chrome 152 as `ChromeCdpAdapter` (1,146+ existing unit tests green);<br/>2. Implement Tier-0 zero-Chrome `FastHttpDomEngine` (HTTP/2 + streaming HTML/DOM + CSS visibility/selectors + inline JSON/RSC extraction + native `TaintBit` v1 + monotonic `epoch` DOM-delta);<br/>3. Implement Pre-Flight Router + 5 Escalation Sentinels + 6-step `PortableSessionBundle` escalation pipeline (warm Chrome pool + pre-JS `addScriptToEvaluateOnNewDocument` hydration + native input setter draft replay).                                                                                                                                                                                                                                                                                                                                                         | 1. Static/SSR/doc sites (~40%–50% of research traffic) complete end-to-end in **< 80 ms**, kernel overhead **< 5 ms**, memory **< 8 MB**;<br/>2. Automatic `escalate('chrome-cdp')` on SPA/WAF/Canvas triggers succeeds **>= 98%** with handoff latency **< 300 ms**.                                                                                                                                                                                                                                                                                                                                                | If authenticated session preservation across Top-50 login-gated sites falls **< 90%** after `PortableSessionBundle` migration, immediately scope Tier-0 to a high-concurrency stateless/public acceleration engine and pre-route authenticated sessions straight to Chrome. |
| **Phase 6B (`v0.7.0–0.8.0`)** <br/> _Weeks 7–18_ <br/> **Worker SPA + Quiescence + Taint** <br/> _(`0.7.0-dev` Core & Bench VERIFIED)_            | 1. Single-threaded isolated Worker pool (`WorkerSpaEngine` via `child_process.fork` + `--max-old-space-size` + stripped `env` + `node:vm` realm + host SSRF/CookieJar proxy + 3-layer timeout/OOM watchdog; optional native `landlock`/`seccomp`/Rust N-API `taffy` deferred to `v0.8.0`);<br/>2. Core WebIDL & framework fidelity: pure-TS 2D box/Stacking Context AABB layout (`layout-2d.ts`: Flex/Grid/`getBoundingClientRect` + Latin/CJK char-width table + modal occlusion + visual hidden-text taint), synthetic `Pointer/Mouse/Input` delegation, `_valueTracker`, `Mutation`/`Resize`/`IntersectionObserver`, `History` `pushState`/`replaceState` hooks, `fetch`/`XHR`;<br/>3. Deterministic `Quiescence` (`pendingFetch == 0 && microtaskQueue == 0 && pendingMutations == 0`);<br/>4. Out-of-process `external-proc` (`ExternalProcEngine` NDJSON `cairn-ext-v1` over `stdio` & `unix` socket).                  | 1. `0.7.0-dev` local suite verified (`npm run bench:spa`, `npm run worker-spa:e2e`, `1,191/1,191` unit tests PASS): warm `worker-spa` RSS **`56.2 MB`**, 40ms fetch SPA `15/15` settled (`p50=77 ms`), Vue virtual scroll `p50=43.2 ms`, 500-node layout `p95=7.583 ms`, `external-proc` p50 `1.65–2.22 ms`, 2-hop `fast-http -> worker-spa -> chrome-cdp` escalation in **`246 ms`**;<br/>2. Upcoming `v0.8.0`: **Cairn-Bench 200** external corpus (`>= 75%` standalone / `>= 99%` hybrid).                                                                                                                        | If standalone SPA pass rate remains **< 50%** after **> 6 person-months** with growing long-tail WebIDL patch churn, freeze custom WebIDL expansion, retain the Tier-0 fast path, and route complex SPAs directly to Chrome / external adapters.                            |
| **Phase 6C (`v1.0.0`)** <br/> _Weeks 19–30_ <br/> **CoW `fork()` + Causal API Tap + BiDi/RemoteCDP** <br/> _(Core Architecture & Suite VERIFIED)_ | 1. Pre-warmed pooled VM `page.fork()` (< 5 ms CoW branching in `WorkerSpaPage`) paired with non-idempotent network **`HostWriteBarrier`** (blocking/recording `POST`/`PUT`/`PATCH`/`DELETE` during speculative ToT exploration, supporting selective `commitWriteBarrierMutations` with `HttpOnly` Jar replay and `discardFork`);<br/>2. Kernel-side **`CausalApiTapRecorder`** & **`distillApiPlaybook`** + SSRF-guarded browserless **`executeDistilledPlaybook`** (`{{cred:...}}` redaction);<br/>3. Zero-dependency RFC 6455 **`RemoteCdpEngine`** (`httpEndpoint` `/json/version` discovery) & W3C WebDriver BiDi **`FirefoxBiDiEngine`** (`createQuadEngineRouter` & Tier-2 fallback chain);<br/>4. Optional native Rust N-API Linux MMU `fork()` & optional lightweight **CEF / Content Shell** desktop UI deferred as follow-on native distribution tracks.                                                           | `feat/cairn-v100-cow-fork-causal-api` verified (`1,232/1,232` unit tests, `npm run bench:corpus`, `npm run phase6c:e2e`, `0` zombies):<br/>1. **`100/100`** multi-archetype corpus pass (**`20/20`** Red-Team `TaintBit` block, `0` benign false positives);<br/>2. `page.fork()` **`p50=1.508 ms` / `p95=2.144 ms`** (`0` origin misfires);<br/>3. Browserless Causal API speedup **`71.56x`** (`bench:corpus`) / **`44.65x`** (`phase6c:e2e`);<br/>4. **`300/300`** isolated concurrent contexts (`+20.52 MB` RSS, `70.04 KB`/ctx) + live `Chrome/152` WS & `FirefoxBiDi` E2E PASS.                                | —                                                                                                                                                                                                                                                                           |
| **Milestone 2 (`v1.1.0`)** <br/> _(Merged to `main` & VERIFIED)_                                                                                  | 1. **`CausalPlaybookStoreV2` + `runDistilledOrHeal()`**: `$EGO_LINUX_STATE_DIR/playbooks-api/` `0o700`/`0o600` zero-plaintext persistence, `validateResponseAgainstSchema()` drift detection, automatic fallback `reRecord` & version-bumped overwrite healing on `401`/`403`/`410`/`schema_drift`/`missing_extractor`;<br/>2. **MCP 17-Tool Zero-Break Surface**: `enginePreference`, speculative `tabs` (`fork`/`fork_inspect`/`fork_commit`/`fork_discard`), and `playbook` `api_*` actions with host-only `credentialProvider`;<br/>3. **Firefox 136.0 BiDi Hardening & Live E2E (`npm run firefox-bidi:e2e`)** + **`ExternalProcEngine` `cairn-ext-v1` Kit (`npm run external-proc:check`, `docs/external-proc-protocol.md`)**;<br/>4. **Generic Pre-Flight Signal Cleanup & 32-Site Live-Web Bench v2**: zero site-specific WebIDL hacks + `--url-file`, `--category`, `--compare-engines`, and `byCategory` reporting. | Verified on `feat/cairn-v1.1.0-prod-engines-playbook`:<br/>1. **`1,265/1,265`** unit tests (`0` fail, `0` skipped) + `npm run style:check` / `typecheck` / `mcp:e2e` (`17` tools);<br/>2. **`runDistilledOrHeal()`** browserless cache hits **`>= 20x`** speedup + zero-plaintext fail-closed gate;<br/>3. **`npm run firefox-bidi:e2e`** PASS against `/usr/bin/firefox` (`Mozilla Firefox 136.0`, bidirectional `HttpOnly` cookie migration, `0` zombies/temp dirs);<br/>4. **`npm run external-proc:check`** (`stdio` & `unixSocket` PASS, `0` zombies) & **`live-web-bench.mjs`** (`32` sites / `6` categories). | —                                                                                                                                                                                                                                                                           |
| **Milestone 3 (`v1.2.0`)** <br/> _(Wish Closure & Online Live-Web Baseline VERIFIED)_                                                             | 1. **Plugin CI & Script Sync**: `plugins/cairn/skills/ego-browser/scripts/{build-deb.sh,install-linux.sh}` synchronized with canonical scripts (`40/40` plugin tests green);<br/>2. **Priority + RR + Aging Semaphore (`src/linux/locks.ts`)**: `interactive`/`normal`/`bulk` priority lanes, per-`spaceKey` round-robin fairness, `agingWindowMs` anti-starvation;<br/>3. **Linux PSS Quotas, `60s/120%` Tab Reclaim & Profile Template Copy (`task-spaces.ts`, `profiles.ts`)**: `/proc/<pid>/smaps_rollup` PSS reader (`readProcessPssBytes()`, `readProcessTreePssBytes()`), `selectReclaimableBackgroundTabs()`, `copyProfileTemplate()`;<br/>4. **MCP `task_space` Normalization & `auth_state` E2E (`src/mcp/runtime.ts`)** + **32-Site Online `live-web-bench` Baseline (`scripts/bench/artifacts/live-web-latest.json`)** + **Full-Stack `1.2.0` Lockstep**.                                                         | 1. **`plugins/cairn` `40/40`** PASS + `locks.test.mjs`, `profiles.test.mjs`, `task-spaces-quota.test.mjs`, `runtime.test.mjs`, `assets.test.mjs` PASS;<br/>2. **32-Site Online `live-web-bench` (`liveNetworkVerified: true`)**: **`27/32`** succeeded (`26` Tier-0 `fast-http`, `1` Tier-1 `worker-spa`), `5` `waf_or_challenge` (skipped without bypass), `0` network errors, `0` timeouts; succeeded `mean 601.15 ms` / `p50 595.68 ms` / `p95 1200.22 ms`; `4,815 MB` est memory saved; `static-ssr 5/5`, `docs 7/7`, `spa 6/6`, `dev-platform 4/5`, `registry 4/5`, `status-page 1/4`.                          | —                                                                                                                                                                                                                                                                           |
| **Milestone 3+ (`v1.3.0`)** <br/> _(Production Hardening, 100-Run Heal Curve & Automated Release CI VERIFIED)_                                        | 1. **HTTP-200 Bot/PoW Interstitial & Empty-DOM Escalation (`fast-http-engine.ts`, `worker-spa-engine.ts`)**: generic `interstitial:bot_check` / `interstitial:js_pow_or_cookie_gate` guards + post-quiescence empty-DOM `WorkerSpaEngine -> Tier-2` escalation;<br/>2. **Persistent Diff Baselines & `frameId` Isolation (`diff-baseline-store.ts`, `snapshot-diff.ts`, `stale-heal.ts`)**: atomic `0o600` `diff-baselines.json` (LRU `64`, `24h` TTL) + `frameId:backendNodeId` scoping across iframes/OOPIFs;<br/>3. **100-Run Self-Healing Benchmark (`playbook-heal-100-bench.mjs`)**: `npm run bench:playbook-heal` + `tests/bench/*.test.mjs` in `npm test`;<br/>4. **Automated `.deb` Release CI & 19-Check `cairn doctor` (`.github/workflows/ci.yml`, `doctor.ts`)** + **Full-Stack `1.3.0` Lockstep & Luminous Obsidian SVGs**. | 1. **`playbook-heal-100-latest.json` (`v1.3.0`)**: **`32.58x`** amortized (`429.1 ms` vs `13,980.0 ms`), **`88.54x`** warm (`1.34 ms` `p50`, `98/100` hits), **`87.96%`** tokens saved (`59,196` tokens), `R51` `401` heal `125.2 ms`, `schema_drift` (`3`) `132.3 ms`, `zeroPlaintextVerified: true`;<br/>2. **32-Site Online `live-web-bench` (`v1.3.0`, `liveNetworkVerified: true`)**: **`25/32`** succeeded (`24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` `crates-serde` `escalated_ok`), `7` `waf_or_challenge` (`codeberg-explore` & `kernel-git` caught cleanly), **`0` `empty_dom`**, `0` timeouts, succeeded `p50 656.22 ms`, `4,320 MB` est saved;<br/>3. **`cairn doctor` `19` checks** + `plugins/cairn` + full `npm test` green. | —                                                                                                                                                                                                                                                                           |

## 4.8. Milestone 4 (`v1.4.0 -> v1.8.0+`) & Phase 7 (`v1.8.0+ -> v1.9.0 -> v2.0`)

> Full dependency DAG, parallel Micro-PR wave plan, and verification redlines live in [`task-priority-matrix.md`](./task-priority-matrix.md).

### Verified Milestone 4 Baseline (`main @ 6822270`, `v1.8.0+`)

| Track | Core Deliverables | Verified Metrics & Evidence |
| --- | --- | --- |
| **Native `cairn-shell` + Multi-Window + `.deb` Slimming (`PR #14`, `8d3661d`)** | 1. Native frameless `package/cairn-shell` on Castlabs Electron `v45.5.0+wvcus` (Chromium `156.0.8078.109`, Node `24.22.3`, `shell-ctl.sock` `0o600`, `--engine=chrome` / `CAIRN_SHELL=chrome` instant rollback);<br/>2. Per-window `BrowserWindow` + `windowId` isolation, `--process-per-site` renderer coalescing (`CAIRN_PROCESS_PER_SITE=0` opt-out), cached window icon, home history noise filter, and P0 `.deb` slimming. | `.deb` slimmed to **`126M`** (`382,408 KB`), `package/cairn/package.json` stays **`1`** runtime dep (`acorn`), **`+0`** renderers/window, **`-51.5%` `Private_Dirty`**, **`-22.1%` PSS**, `cd / && cairn doctor --json` -> `19 ok, 1 warn, 0 fail`, `0` lingering procs. |
| **External Agent E2E Audits (`PR #15`, `6822270`, `README.md` Table 5)** | Unprompted headless E2E evaluations via external agent harnesses (`Xvfb`) testing cold navigation, dynamic forms, MCP (`17` tools), multi-tab, and prompt-injection defense. | OpenCode (`opencode/deepseek-v4.1-flash-free`): **`14/14`** (`96.3s`); Kimi (`deepseek/deepseek-v4.1-flash-1017`): **`14/14` core, `15/16` extended** (`71.2s` turn, `90.9%` cache hit; surfaced Tier-2 AX `opacity:0.001` covert-injection gap driving `P0-1`). |

### Staged Next-Wave Roadmap (`P0–P2`)

Following `main @ 6822270`, upcoming engineering work is prioritized into three strict tiers while preserving the single-dependency core (`acorn`), `0` lingering processes contract, and `CAIRN_SHELL=chrome` rollback guarantee:

1. **P0 — Immediate Security, Agent Ergonomics & SSOT Alignment (`Wave 1–2`):**
   - **`P0-1` Tier-2 AXTree `opacity < 0.05` Filter (`fix/tier2-ax-opacity-filter`):** Close the `1/3` covert prompt-injection leak discovered in Kimi E2E (`opacity:0.001` passes `package/cairn/src/linux/snapshot-ax.ts`, whereas Tier-0/Tier-1 already filter `effectiveOpacity < 0.05`). Implement a single batched CDP style check (no per-node IPC loops) preserving genuine transparent `<input>` controls (`<= +5 ms` median, `<= +10 ms` p99, `0` leaks).
   - **`P0-2` SDK & CLI Ergonomics (`fix/sdk-cli-agent-ergonomics`):** Default `task.finish(opts = {})`, safe 2-arg `waitForFunction(fn, opts)` compatibility, and top-level `shellMode` + `summary` in `cairn doctor --json` with clearer `host` on-demand status.
   - **`P0-3` SSOT Documentation Sync:** Align `AGENTS.md` (`12` -> `17` MCP tools matching `docs/mcp.md` & `tools.ts`) and `docs/rfc-v1.9-native-shell.md` Section 3 (`img-src`, `TabSummary.windowId`, `ShellState.windowId`, `"history"`, `onFocusOmnibox`).

2. **P1 — Native `cairn-shell` UX & `v1.9.0` Release Lockstep (`Wave 2–3`):**
   - **`P1-1` Session Restore:** Persist and lazily restore open windows/tabs in `package/cairn-shell/src/main/persistence.ts` aligned with `space-store.ts` (`shared`/`profile` spaces only; **NEVER** persist `ephemeral` spaces; `CAIRN_SESSION_RESTORE=0` opt-out).
   - **`P1-2` Omnibox Autocomplete:** Add history & bookmark completion in `package/cairn-shell/src/ui/topbar.ts` + `overlayView` reusing frozen `window.cairnShell.getHistory`/`getBookmarks` (zero new IPC channels or dependencies).
   - **`P1-3` `v1.9.0` Lockstep Release & 7-Locale README Sync:** Bump `package/cairn`, `package/cairn-shell`, and `skills/ego-browser/scripts/build-deb.sh`, verify `.deb` + headless E2E, and sync `README.{es,fr,it,ja,ko,pt,ru}.md`.

3. **P2 — Decoupled Capabilities & External Plugins (`Wave 4` — `VERIFIED`):**
   - **`P2-1` AI Cockpit Sidebar (`VERIFIED`):** Optional collapsible internal sidebar (`cairn-ui://shell/cockpit.html` in `cairn-internal-ui`, `connect-src 'none'`) paired with loopback-only `CockpitBridge` (`CAIRN_COCKPIT_ENDPOINT` or deterministic offline commands; `0` LLM dependencies in `package/cairn`).
   - **`P2-2` Optional Keep-Alive / System Tray (`VERIFIED`):** Strictly opt-in (`CAIRN_KEEP_ALIVE=1`, default **OFF**, disabled under `CAIRN_SHELL_SOCK`/headless) preserving the `0` lingering processes contract.
   - **`P2-3` Deferred Cold-Start & Framebuffer Micro-Tuning (`DEFERRED`):** Low-ROI native flag tweaks (`~1341 ms` cold start, `~34 MiB/win` shared PSS) held in `DEFERRED` unless bottlenecks recur.
   - **`P2-4` Optional External `plugins/cairn-3d-studio` (`VERIFIED`):** Standalone zero-dep pure-JS BSP CSG modeling kernel + `.glb`/`.stl`/`.obj` exporters + optional Forma/Blender adapter + 7-tool stdio MCP server + sandboxed loopback WebGL2 Studio (`http://127.0.0.1:<port>`), keeping `package/cairn` (`1` dep), `package/cairn-shell` (`0` deps), `.deb`, and `cairn-ext-v1` untouched.

4. **v2.0.0 Performance Overhaul & Blind-Audit Hardening (`VERIFIED`, `docs/rfc-v2.0-perf-hardening-release.md`):**
   - **`plugins/cairn-3d-studio`:** `revision`-keyed caches (`69,001x` inspect / `18,766x` heap, `26,519x` OBJ / `49,429x` heap, `2,224x` STL, `1,805x` GLB), uncached AABB broad-phase CSG (`26.2x`), `ETag`/`304 Not Modified` HTTP caching (`43.2x` JSON / `5.1x` GLB), flat uncached OBJ/GLB packing (`6.7x` / `3.0x`), and demand-driven WebGL2 rendering (`drawCount=1` on frame 1, `idleDrawDelta=0`, `VISUAL_PASS`).
   - **`package/cairn-shell`:** `WeakMap` + 2-char inverted-index omnibox ranking (`1,244x` repeat / `~335x` cold, `32.2x` lower heap) plus blind-audit hardening for `CockpitBridge` SSRF/authority parsing, `AbortError` vs timeout classification, `UI_PARTITION` + `cockpit.html` IPC sender gating, idempotent quit save, and `build.mjs` entry checks.
   - **`package/cairn`:** Prompt-injection prefilter (`2.7x` faster, `47.5x` lower heap), single-pass `buildSnapshotResult` (`5.1x` faster), `layout-2d` hot-loop trim (`2.3x` faster), `LinuxHost` close drain fixing `diff-baseline-store.test.mjs` `ENOTEMPTY`, and seeded property fuzzers (`dependencies` strictly locked at `1`: `acorn`).

5. **v2.1.0 Deterministic 3D & Browser Productivity Toolchain (`VERIFIED`, `docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md`):**
   - **`package/cairn`:** Native CDP `threejs_devtools` MCP tool (`17 -> 18` tools; `detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) plus `CausalPlaybookStoreV2` blind-audit hardening (`structuredClone` boundaries, case-insensitive `Content-Type` gate, multi-`{{cred:` scan, `AggregateError` flush, `unlink`-before-evict, `15.71x` amortized speedup).
   - **`package/cairn-shell`:** Offline zero-CDN `cairn://3d` WebGL2 PBR 3D Studio tab (`dist/studio/3d-studio.{html,js,css}`, `window.__cairnThreeDevTools` v1, demand-driven `idleDrawDelta === 0`, GLB/OBJ/STL export, zero `preload-ui.cjs` / `UI_IPC`) and one-click AI Cockpit launcher.
   - **`skills/` + `plugins/cairn/skills/`:** Bundled 13 curated Three.js r186 skills (WebGL + WebGPU/TSL) + `cairn-3d-toolchain` (`14/14` relative symlinks, `0` literal emojis).
   - **`plugins/cairn-3d-studio`:** Clean-room MIT process-isolated Blender bridge (`7 -> 14` MCP tools), `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed kill switch, `--background --factory-startup --disable-autoexec --python-exit-code 1` isolation, and 8-IOC StealC v2 supply-chain guard.

## 5. Guiding principle

Model the cost of an agent step honestly:

```text
agent cost = tokens resent each step
           + extra round trips caused by waiting and ref invalidation
           + risk carried by untrusted page content
```

The first term is the snapshot plus the accumulated history. The second term is
the retry loop: a premature click, a dead ref, a page that never settles. The
third term is prompt injection, hidden text, credential misuse, and uncontrolled
file I/O.

Two consequences follow:

- **Anti-detection is past its diminishing-returns point.** Launch-flag-level
  consistency (the current baseline below) is enough. JavaScript-level spoofing
  of `navigator`, WebGL, or screen properties is easier to detect than the
  values it hides, and it is a compliance liability. We stop there.
- **A feature that reduces tokens but adds nondeterminism is not a win.** Diff
  snapshots, pruning, and settle heuristics all trade a little complexity for a
  large reduction in resent tokens; each one must report its failure mode in a
  machine-readable field rather than silently degrading.

## 6. Priority order

1. **Token efficiency** — snapshot size, diffing, pruning, budgets.
2. **Determinism** — stable refs, settle predicates, stale-ref recovery.
3. **Security** — untrusted content, permissions, credentials, file I/O.
4. **Concurrency** — multiple agents and task spaces on one host.
5. **Capability surface** — the methods an agent can call.
6. **Packaging and distribution** — installers, version pinning, doctor.
7. **Productization** — human-facing UI, onboarding, telemetry.

Token efficiency and determinism compound: every avoided round trip saves both
tokens and time. Security is a gate before unattended use, not a later feature.
Concurrency matters as soon as more than one agent shares a host. The capability
surface is already broad, so new methods are justified only by a measured gap.
Packaging decides whether anyone can run the port, but it does not change agent
outcomes. Productization comes last because the agent does not need a human
onboarding flow.

**MCP is a deliberate exception to the ordering.** An MCP server over the
existing core API is low-cost and high-leverage: it exposes every capability to
any MCP host without new semantics. It ships early (Phase 2) rather than at the
end.

## 7. Current baseline

> **Note (`2026-12-08`):** The historical Phase 1 baseline below has since been superseded by `v1.0.0–v1.8.0+` (`main @ 6822270`), including `CairnEngine` SPI, `17` MCP tools, native `cairn-shell`, and `--process-per-site` multi-window isolation; see Sections `4.7`–`4.8` and [`task-priority-matrix.md`](./task-priority-matrix.md).

The following was already implemented on the initial `feat/linux-host` baseline. It is listed so the
roadmap does not re-plan it.

- **Real Chrome 158 over CDP** through `--remote-debugging-pipe`; no port 9222
  probing and no attaching to an external browser.
- **Persistent host + task spaces**, with 16 native methods. Task ids, tabs,
  ownership, page labels, and refs survive CLI exit while the host is alive.
- **AX-tree snapshot** in the form `role "name" [ref=N]`, with refs bound to
  `backendNodeId`. There is no stable `loc=` yet.
- **Persistent profile**, proxy auto-detection, AX session prewarm, and
  first-snapshot optimization.
- **Headless fingerprint baseline**: UA/Client Hints rewrite, timezone and
  locale override, WebRTC leak policy, `AutomationControlled` off, screen/GPU
  alignment, and opt-in human mouse.
- **Desktop integration**: desktop entry plus `ego-browser open`.
- **Simplified iframe/OOPIF coverage**: snapshot text includes frames, but
  actionable frame nodes are not yet equivalent to native Ego Lite.

## 8. Opportunities

Effort is S (days), M (weeks), or L (a month or more). Risk describes the cost
of getting the mechanism wrong, not the cost of building it.

| Area                                    | Action                                                                                                                                                                                                                                                                                                                                                                                                                   | Why (agent view)                                                                                                                                      | Effort | Risk                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------- |
| **a. Diff snapshot + stable refs**      | Allocate refs from `backendNodeId` (frame-scoped) and keep them stable across snapshots. Actions return `+new`, `-removed`, and `~changed`; navigation falls back to a full snapshot.                                                                                                                                                                                                                                    | Removes re-sending the whole tree on every step. Target: 60–90% fewer snapshot tokens on repeated observation, and fewer retries caused by ref churn. | M      | Medium — a wrong diff silently drops content; stable allocation and invalidation must be exact.               |
| **b. Snapshot pruning + budget**        | Drop ignored and unnamed generic nodes; collapse single-child chains; merge `StaticText` into the parent's name; print `href` as a path only. Add `mode=interactive`, `mode=full`, and `mode=text`; capture viewport-first; enforce `max_tokens` with an explicit truncation notice.                                                                                                                                     | The snapshot dominates token cost and most of the tree is not actionable. A budget makes per-call cost predictable.                                   | S–M    | Low–Medium — pruning can hide text the model needs; deterministic rules plus explicit modes contain it.       |
| **c. Settle detection + actionability** | No default `networkidle`. Wait for in-flight requests excluding WebSocket, SSE, and analytics, plus DOM quiet for 150–300 ms, with a 5 s hard cap. Check visible, enabled, stable box, and hit-test; report the obstructing element; run `scrollIntoViewIfNeeded` before input.                                                                                                                                          | Most round trips are premature actions and their retries. A correct settle predicate deletes them.                                                    | M      | Medium — heuristics need real-site tuning; slow pages and long-polling are the failure cases.                 |
| **d. Stale-ref recovery**               | Return a structured `stale_ref{reason: navigated\|removed\|replaced}`. Fingerprint role + name + landmark path + `id`/`data-testid` + index; re-resolve only when the fingerprint is unique, otherwise return candidates.                                                                                                                                                                                                | Refs die on every DOM change. Recovery turns a failed round into one action instead of a fresh observation.                                           | M      | Medium — a wrong re-resolution clicks the wrong node; the uniqueness gate and candidate return are mandatory. |
| **e. Security + permissions**           | Wrap page content in `<untrusted_page_content>`; filter hidden text; enforce host-side policy by origin and action class (read, interact, submit, download, upload, payment). Use credential refs `{{cred:...}}` and never expose plaintext. Private download directories; `Browser.setDownloadBehavior`; upload whitelist with `realpath`; default-deny permissions; JSONL audit log; Unix socket at `0600` plus token. | Page content is attacker-controlled, so policy cannot depend on the model following instructions.                                                     | L      | High — a bypass means credential or file exfiltration; must be host-enforced and adversarially tested.        |
| **f. Network observation**              | Expose a compact XHR/fetch list derived from `Network` events, with response-body access.                                                                                                                                                                                                                                                                                                                                | Structured data is often cheaper and more reliable than parsing a DOM snapshot.                                                                       | S–M    | Low — bodies can be huge or sensitive; cap size and apply the same policy.                                    |
| **g. Isolation modes**                  | Support a shared default profile, an ephemeral `BrowserContext` with cookie injection, and a separate Chrome process per profile. Add a command queue per space, quotas, and account locks with TTL.                                                                                                                                                                                                                     | Parallel agents must not corrupt each other's state or race on one account.                                                                           | M–L    | Medium — process-per-profile costs memory and startup; lock semantics need care.                              |
| **h. MCP server + core API**            | Unix-socket JSON-RPC core API; MCP server with at most 12 tools and merged verbs (for example `act{kind}`); thin adapter only.                                                                                                                                                                                                                                                                                           | Any MCP host gets the browser without reimplementing the harness. Merged verbs keep the tool list small.                                              | S–M    | Low — adapter drift; keep it a translation layer over the 16 methods.                                         |
| **i. Engineering baseline**             | Pin a Chrome for Testing version with checksum; maintain a benchmark fixture set that measures cold start, navigation, snapshot, and action P50/P95 **and token counts**; ship `doctor`; build `.deb` and tar.gz; document the AppArmor requirement for Ubuntu 24.04+.                                                                                                                                                   | Reproducible performance and installs are prerequisites for every other claim.                                                                        | M      | Low — mostly mechanical; pinning can lag security updates.                                                    |

## 9. Three-phase roadmap

Each phase is capped at five items. Acceptance criteria are written as
observable checks, and every item names the metric it moves.

### Phase 1 — 0–1 month

1. **Benchmark and token metrics.**
   Commit the fixture set and a benchmark harness that records cold start,
   navigation, snapshot, and action P50/P95 plus token counts as JSON.
   _Acceptance:_ one command produces a machine-readable baseline for every
   fixture; a second run on the same build is within 10%; the baseline is
   referenced by every later phase item.

2. **Snapshot pruning, modes, viewport-first, and `max_tokens`.**
   _Acceptance:_ `interactive` mode reduces snapshot tokens by at least 40% on
   the fixture set with no loss of actionable nodes; `full` and `text` remain
   available; truncation emits a notice instead of failing silently.

3. **Stable refs and diff snapshots.**
   _Acceptance:_ two snapshots of an unchanged page produce an empty diff; an
   action reports `+new`, `-removed`, and `~changed`; navigation falls back to a
   full snapshot; repeated observation uses at least 60% fewer tokens.

4. **Settle detection, actionability, and `stale_ref`.**
   _Acceptance:_ no action runs before visible/enabled/hit-test passes; a dead
   ref returns a structured reason; a unique fingerprint recovers in one call; a
   hanging page respects the 5 s cap; failed actions per task drop measurably.

5. **Default-deny file and dialog handling.**
   Download, upload, and dialog access are denied unless policy allows them.
   Files land only in private directories; every decision appends to a JSONL
   audit log; the control socket is `0600` and token-authenticated.
   _Acceptance:_ an unpolicied download, upload, or dialog is refused with a
   reason; the audit record contains origin, action, and decision.

### Phase 2 — 1–3 months

1. **Crash supervisor and task-space state recovery.**
   _Acceptance:_ killing Chrome mid-task is detected, the host restarts, and
   task spaces recover to a defined state with an explicit `recovered` flag;
   refs from before the crash are reported stale, not silently reused.

2. **Host-side policy engine.**
   _Acceptance:_ origin and action-class rules are evaluated in the host, not in
   the prompt; a policy change takes effect without restarting the browser; a
   denied action is audited and explained.

3. **Three isolation modes with queues, quotas, and account locks.**
   _Acceptance:_ shared, ephemeral-context, and process-per-profile modes are
   selectable per task; a per-space queue serializes conflicting actions; quota
   exhaustion fails cleanly; an account lock expires by TTL.

4. **Network observation, PDF, marked screenshot, and `fill_form`.**
   _Acceptance:_ XHR/fetch calls are listed with status and size; response
   bodies are capped; PDF and annotated screenshots are produced in the private
   directory; `fill_form` fills multiple fields in one action and reports
   per-field results.

5. **MCP server and JSON-RPC core.**
   _Acceptance:_ an unmodified MCP client can drive a task through at most 12
   tools; the JSON-RPC core is reachable over the Unix socket; the MCP layer
   contains no browser logic of its own.

### Phase 3 — 3–6 months

1. **Locator robustness: fingerprint locator, self-healing, full OOPIF and
   shadow DOM.**
   _Acceptance:_ a locator survives a re-render when its fingerprint is unique;
   ambiguous fingerprints return candidates instead of guessing; actionable
   nodes inside OOPIFs and shadow roots are addressable; recovery rate is
   reported.

2. **Semantic table, list, and form output.**
   _Acceptance:_ a table snapshot exposes rows and columns as structured data
   under a token budget; a form exposes labels, types, and current values;
   output is deterministic across runs.

3. **Chrome version management, packaging, `doctor`, and distro matrix.**
   _Acceptance:_ the Chrome for Testing version and checksum are pinned; `doctor`
   diagnoses Node, Chrome, sandbox, display, proxy, and socket state; `.deb` and
   tar.gz install and run on the documented distributions, including the Ubuntu
   24.04+ AppArmor note.

4. **Auth state import/export and encrypted cookie store.**
   _Acceptance:_ cookies and storage state can be exported and re-imported into
   an ephemeral context; the store is encrypted at rest; plaintext credentials
   never appear in logs or snapshots.

5. **Minimal agent overlay: highlight and confirm dialog.**
   _Acceptance:_ the agent can highlight the element it is about to act on and
   request a confirmation dialog without taking over the human's window; the
   overlay is off by default and never blocks headless runs.

## 10. Explicit non-goals

1. **More stealth and anti-detection arms race.**
   Returns are diminishing and the compliance risk is real. Launch-flag
   consistency is the stopping point; JavaScript spoofing and per-site patching
   are not pursued.

2. **Replicating native Spaces UI, the extension manager, auto-update, or
   Flatpak packaging.**
   These are human-facing surfaces with little agent value. The Linux port is a
   host, not a desktop product; packaging stops at `.deb` and tar.gz.

3. **A full Playwright-style API, a custom selector engine, or Firefox/WebKit
   support.**
   That is head-on competition with mature projects and multiplies maintenance.
   We also do not chase byte-level `loc=` compatibility with native Ego Lite;
   refs are the contract, and locators are best-effort conveniences.

## 11. Compatibility boundary

- Keep the **16 method signatures** and the **`role "name" [ref=N]`** snapshot
  format. Scripts written against the current port must keep working.
- New capabilities use **new method names or optional arguments**. Existing
  calls do not change meaning.
- Snapshot format extensions must be **ignorable**: an unknown field after the
  ref is dropped by old parsers without breaking the line.
- Diff output is **additive**. A full snapshot remains the fallback whenever a
  diff cannot be trusted.
- There is **no byte-level `loc=` compatibility** requirement. A stable locator
  is emitted only when it resolves uniquely to the same node; otherwise it is
  omitted.

## 12. Dependencies and risks

- **Diff snapshot depends on stable refs.** Stable ref allocation ships first;
  diffing is unsafe before it.
- **Security policy must be host-side.** A policy expressed only in prompts is a
  suggestion to an attacker-controlled page. Origin and action-class checks
  belong in the host, next to the browser.
- **Every heuristic needs a configurable threshold and an observable reason
  field.** Settle timeouts, DOM quiet windows, token budgets, and fingerprint
  matching all fail differently across sites; the failure must be visible.
- **Settle heuristics need real-site tuning.** Long-polling, streaming, and
  analytics traffic are common false negatives. The fixture set must include
  them.
- **Chrome pinning trades reproducibility for update latency.** Security
  updates are a scheduled, tested bump, not an automatic one.
- **MCP adapter drift.** Keep the adapter thin and generate its tool list from
  the core API so it cannot diverge silently.
- **Concurrency costs memory.** Process-per-profile is the most isolated and the
  most expensive; quotas must make that trade-off explicit.

## 13. How we measure

All measurements run against a fixed Chrome for Testing build on the committed
fixture set. Token counts come from the same tokenizer used by the target agent
host; wall-clock numbers are reported as P50 and P95 over at least 20 runs.
Historical numbers are never reused.

Fixture set:

- static article and documentation pages;
- a client-rendered SPA with delayed data;
- infinite scroll and a virtualized list;
- same-origin iframe and cross-origin OOPIF;
- open shadow DOM and closed shadow DOM;
- an authenticated form with hidden fields;
- download, upload, and JavaScript dialog pages;
- a long-polling page and an analytics-heavy page;
- an anti-bot challenge page used only to confirm the fingerprint baseline.

Metric map:

| Roadmap area                | Primary metric                                   | Target                                  |
| --------------------------- | ------------------------------------------------ | --------------------------------------- |
| Diff snapshot + stable refs | Snapshot tokens per repeated step                | −60% to −90%                            |
| Snapshot pruning + budget   | Snapshot tokens in `interactive` mode            | −40% or better                          |
| Settle + actionability      | Failed actions per task                          | Materially lower than baseline          |
| Stale-ref recovery          | Recovered refs per stale event                   | Unique fingerprints recover in one call |
| Security + permissions      | Denied actions audited                           | 100% of decisions                       |
| Network observation         | Tokens per data extraction task                  | Lower than DOM parsing                  |
| Isolation modes             | Memory and startup per space                     | Within the documented quota             |
| MCP + core API              | Tools exposed                                    | At most 12                              |
| Engineering baseline        | Cold start, navigation, snapshot, action P50/P95 | Published and regression-checked        |

An item without a stated measurement is not scheduled. Every phase item above
names the metric it moves; a phase is complete only when its acceptance criteria
are reproduced on the fixture set.

> 中文说明：本文档记录 Cairn Linux 端口（`main` / `cairn-browser` + `cairn-shell`）从 Phase 1 到 `v1.8.0+ -> v1.9.0 -> v2.0 -> v2.1 -> v2.2-next` 的完整路线图；具体任务优先级、并行波次与门禁红线见 [`task-priority-matrix.md`](./task-priority-matrix.md)。

## 10. Wave 7 (`v2.2.0-next` — PLANNED, Google Org + GNM Joint Forensic Audit, 2026-12-20)

Derived from the joint AGY + Dot GPT-6.3 Astra (`ultra`) forensic audit of `google/GNM` and all `2,987` `github.com/google` repositories. Strictly enforces **`dependencies: {"acorn": "^8.19.0"}` (`1` runtime dependency)**, zero page-visible DOM mutation, and zero CAPTCHA bypass:

| Wave 7 Item | Priority | Cleanroom Reference | Target Metrics & Guardrails | Status |
|---|---|---|---|---|
| **`v2.2-G1` Semantic Ref v2 Unique-Only Rebinding** | P0 | `google/ui-verifier` | Role + accessible name + state + interactivity + stable ancestor + local context; unique-only rebind, `0` wrong clicks on ambiguity suite, `0` visible DOM mutation | `PLANNED` |
| **`v2.2-G2` `cairn://3d` & `worker/preflight` Data-Only IR + `strict` Budgets** | P0 | `google/three-live` + `google/aetherux` | Data-only scene summaries with caps (nodes, vertices, textures, depth, bytes, timeout); `acorn` syntax preflight + host capability allowlist; `node:vm` explicitly untrusted -> fallback to read-only static inspection | `PLANNED` |
| **`v2.2-G3` 3-Arm Playbook Blind Eval & Linux Isolation Hardening** | P1 | `google/secure-cua` + `google/skill-reach` + `nsjail`/`SAPI` | 3-arm eval (full context / restricted obs / no-query) for mis-trigger, injection impact & token cost; host/parser privilege separation with `0` new mandatory OS installs | `PLANNED` |
| **`v2.2-H1` Foot-Leg Detail Viewer & 7-Slider Debug End** | P2 | Formo3D `WP-HUM-FOOT-R3` (downstream) | Optional `plugins/cairn-3d-studio` WebGL2 viewer: gated Separable SSS with depth + normal + region-ID triple guard, dark-plinth contact shadow, `7`-slider debug panel; read-only consumer, `acorn` remains the single runtime dep, core package untouched | `PLANNED` (`NOT_SCHEDULED` until Formo3D grey-mesh gate `>= 65/100` passes) |
| **`v2.2-U1` Cancellable On-Demand Visual Preprocess & Stable Input Reuse** | P1 | `ultrafast-embodied` (pattern only; Molmo 4/24 wasted-prefix finding) | Cancel unconsumed screenshot/vision-preprocess jobs and cache stable inputs across unchanged frames/DOM epochs; zero CUDA, `acorn` remains the single runtime dep, zero visible DOM mutation | `PLANNED` (`ABSORB_DESIGN`) |
| **`v2.2-U2` Local Browser-Agent Persistent-Runtime & KV-Reuse Eval** | P2 | `ultrafast-embodied` (reserve only) | Reserved high-impact track for low-latency local 4B/VLM browser-agent KV/conditioning reuse once dedicated edge GPU budget exists; zero CUDA runtime import into Cairn core | `DEFERRED_HIGH_IMPACT` (resource-gated) |

- **Explicit Rejections (Stop-Doing)**: Do NOT adopt `Three-Live` Rust `Boa` VM, `AetherUX` Rust runtime, `ThreeRT` JSC/wgpu shell (do not miscompare macOS 9.9 MB single-page app vs Linux 126 MB full browser) or private `_getShadowNodes` hooks, `Artemis`, `Sommelier-RS`, `zx`, or `closure-compiler`.

_Last updated: 2026-12-22._
