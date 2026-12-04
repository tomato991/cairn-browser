<div align="center">

<img src="docs/assets/cairn.svg" alt="Cairn" width="96" />

# Cairn — a Linux Chrome/CDP host compatible with the ego-browser harness

Cairn lets AI agents drive a real Chrome browser over the Chrome DevTools
Protocol, with task spaces, compact snapshots and an MCP server. It is a
long-lived host plus a JavaScript helper harness: an agent writes one script,
and the browser keeps its spaces, tabs and logins between calls.

[License](LICENSE) · [Notices](NOTICE) · [Changelog](CHANGELOG.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) ·
[Support](SUPPORT.md)

</div>

## Why Cairn

Cairn is not another page-automation library. It is a host that owns a real
Chrome instance, gives each agent an isolated task space, and keeps that space
alive across script rounds. The table compares the design choices that matter
for agent-driven browsing; it records facts about each project, not a ranking.

| Dimension                        | Cairn                                                                                      | Playwright                                                          | Puppeteer                                                 | browser-use                                                       | Upstream                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Real Chrome, persistent identity | Drives installed Chrome/Chromium; per-profile state directories persist logins             | Bundled browsers; `launchPersistentContext` keeps a profile on disk | Bundled Chrome; `userDataDir` keeps a profile on disk     | Python agent on Playwright/CDP; can attach to an existing browser | Desktop app with the user's own browser profile and Spaces                   |
| Task space ownership             | `TaskSpace` and `Page` with agent/user ownership; CLI handoff and takeover                 | Isolated `BrowserContext` per test; no ownership model              | `BrowserContext` isolation; no ownership model            | One agent session controls tabs; no ownership model               | Spaces UI: each agent gets a space, the user can take over                   |
| Snapshot diff and pruning        | `full`/`interactive`/`text` modes, token caps, diff snapshots, OOPIF, semantic compression | ARIA/accessibility snapshots; no diff or pruning modes              | `page.accessibility.snapshot()`; no diff or pruning modes | DOM/AX extraction for the model; no diff or pruning modes         | Structured page snapshot, including nested iframes                           |
| Network observation              | Per-page XHR/fetch ring buffer, URL redaction, response bodies                             | Request/response events and HAR recording                           | Request interception and response events                  | Built on Playwright; no dedicated observation API documented      | Not documented in the public harness notes                                   |
| MCP                              | Built-in stdio server with 17 tools (`cairn mcp`, 12 core + 5 Agent-OS)                    | Official `@playwright/mcp` server, separate package                 | No bundled MCP server                                     | Agent library; MCP via integrations                               | Not documented                                                               |
| Crash recovery                   | Host restores spaces, tabs and stale refs after `kill -9`                                  | Test runner restarts tests; no live-session recovery                | No live-session recovery                                  | Session ends with the process                                     | App-managed Spaces; recovery behavior not documented                         |
| Security policy and credentials  | Host-side default-deny policy, `{{cred:...}}` refs, encrypted bundles, audit log           | No built-in action policy; `storageState` for auth state            | No built-in action policy; cookies API                    | No built-in action policy; uses the browser profile you provide   | Desktop permission prompts on macOS/Windows; no host policy layer documented |
| Linux native                     | Native Linux x86_64 host and `.deb`                                                        | Cross-platform, including Linux                                     | Cross-platform, including Linux                           | Python, runs on Linux                                             | macOS/Windows app; Linux through this host                                   |
| License                          | MIT                                                                                        | Apache-2.0                                                          | Apache-2.0                                                | MIT                                                               | MIT (harness); the app is a separate free download                           |

"Upstream" is the macOS/Windows project this host derives from; see
[Provenance & compatibility](#provenance--compatibility) for attribution and
the retained contract.

## Features

| Capability                                                                                                                                                                                                                                                                          | Where                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Linux host: one Chrome per state directory, owned over `--remote-debugging-pipe` (no TCP debug port)                                                                                                                                                                                | `src/linux/host.ts`, `cairn open/stop/status`                                  |
| Snapshot modes (`full`, `interactive`, `text`), viewport-first capture, `maxTokens`, diff snapshots                                                                                                                                                                                 | `page.snapshot({ mode, scope, maxTokens })`                                    |
| Out-of-process iframe (OOPIF) snapshots, including nested frames                                                                                                                                                                                                                    | `CAIRN_OOPIF_SNAPSHOT`, `frameId` on child refs                                |
| Semantic compression of text-only tables, lists and definition lists                                                                                                                                                                                                                | `CAIRN_SNAPSHOT_SEMANTIC`                                                      |
| Network observation: XHR/fetch list, redaction, response bodies                                                                                                                                                                                                                     | `page.network()`, `page.responseBody()`                                        |
| MCP stdio server with 17 tools (12 core enhanced + 5 Agent-OS: `sense`, `extract`, `playbook`, `parallel`, `diagnose`)                                                                                                                                                              | `cairn mcp`                                                                    |
| Agent-OS super-tools (`sensePage`, `extractStructured`, `discoverApis`/`queryApi`, `smartFill`, `actWithIntent`, `runPlaybook`, `runParallelPages`, `diagnosePage`)                                                                                                                 | `src/agent-os/`, `npm run bench:agent`, `npm run agent-os:e2e`                 |
| Crash recovery: spaces, tabs and ref staleness survive `kill -9`                                                                                                                                                                                                                    | `src/linux/supervisor.ts`, `instance-supervisor.ts`                            |
| Isolation modes: shared, ephemeral, process-per-profile, with queues, quotas and account locks                                                                                                                                                                                      | `CAIRN_PROFILE_ISOLATION`, `src/linux/task-spaces.ts`                          |
| Host-side action policy, confirmed classes, credential references                                                                                                                                                                                                                   | `CAIRN_BROWSER_SECURITY`, `src/security/action-policy.ts`                      |
| Encrypted auth-state import/export (cookies, localStorage, sessionStorage)                                                                                                                                                                                                          | `page.exportStorageState()`, `page.importStorageState()`                       |
| Read-only Neon telemetry overlay (state/intent/progress + DOM highlight) and set-of-marks screenshots                                                                                                                                                                               | `page.overlay()`, `screenshot({ marks: true })`                                |
| Chrome version policy and diagnostics                                                                                                                                                                                                                                               | `cairn doctor [--json] [--strict]`                                             |
| Action receipts with DOM-delta diffs, popups and dialogs                                                                                                                                                                                                                            | `page.click(...)` with `diff: true` / `CAIRN_ACTION_DIFF=1`                    |
| Action pipelines in one call                                                                                                                                                                                                                                                        | `page.batch([{ action, ... }, ...])`                                           |
| Snapshot token budget in kilobytes                                                                                                                                                                                                                                                  | `page.snapshot({ budgetKb })`                                                  |
| Network-first extraction: wait for a matching XHR/fetch response                                                                                                                                                                                                                    | `page.waitForNetworkResponse(pattern, options)`                                |
| Page prewarm: viewport snapshot and settle before the first action                                                                                                                                                                                                                  | `page.prewarm({ timeout, mode, maxTokens })`                                   |
| Cross-process workspace locks with TTL, wait and fencing                                                                                                                                                                                                                            | `workspaceLock()`, `workspaceRenew()`, `workspaceUnlock()`                     |
| Parallel reads across task spaces                                                                                                                                                                                                                                                   | documented in the Skill guide (`page.*` on independent spaces)                 |
| Cinema Brand, Control Menu & 6-Theme Studio: Obsidian Waystone logo, 6 MV3 Chrome themes (`dark`, `light`, `aurora`, `amber`, `crimson`, `paper` + `system`), Command Deck home UI, top-right three-dot Cairn Control Menu (`M`), `Cmd/Ctrl+K` palette & glassmorphic telemetry HUD | `cairn theme`, `assets/home.html`, `assets/cairn.svg`, `src/overlay-design.ts` |

## Architecture

```text
agent / MCP host
      │  stdin JS or MCP JSON-RPC
      ▼
cairn CLI (Node 22+, dist/out/index.js)
      │  helper API + task spaces
      ▼
Linux host (Unix socket, 0600)
      │  CDP over --remote-debugging-pipe
      ▼
Chrome / Chromium ── one managed instance per profile
```

- The **host** is a long-lived Node process that owns Chrome, maps task spaces to
  browser contexts, enforces policy and keeps the ref ledger. It stops on
  `cairn stop`, on 30 minutes without clients, or when the build changes.
- The **SDK** is the TypeScript package under `package/`: the bundle an agent
  script runs. Every helper is injected into scope, and `help()` documents the
  surface.
- The **MCP server** is a thin adapter over the same core API; it contains no
  browser logic of its own.

## Install

Requirements:

- Node.js **22 or later** (the CLI, tests and build).
- Chrome or Chromium, major version **140–170** (override with
  `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION`). `google-chrome`,
  `google-chrome-stable`, `chromium` and `chromium-browser` are discovered, or
  set `CAIRN_CHROME_BIN`.
- Linux x86_64. The Chrome sandbox stays enabled; if your system cannot run
  sandboxed Chrome, fix that configuration — the host does not disable it.

From a checkout (installer paths keep the upstream `skills/ego-browser/`
layout):

```bash
sh skills/ego-browser/scripts/install-linux.sh   # builds if needed, installs ~/.local/bin/cairn
sh skills/ego-browser/scripts/install-linux.sh --with-ego-alias  # also adds the ego-browser shim
cairn doctor
```

Build and install a self-contained `.deb` (bundles its own Node runtime):

```bash
CAIRN_DEB_VERSION=1.0.0 sh skills/ego-browser/scripts/build-deb.sh
sudo dpkg -i ~/Downloads/cairn_1.0.0_amd64.deb
sudo dpkg -i ~/Downloads/cairn-ego-compat_1.0.0_amd64.deb   # optional ego-browser shim
cairn doctor
```

`doctor` checks Node, the Chrome version range, the headless probe, the display,
proxy reachability, state-dir permissions, host status, profile isolation, MCP
availability and disk space. `--strict` turns warnings into a non-zero exit.

## Brand, Command Deck UI & 6 Studio Themes (1.0.0)

Cairn ships a sculpted **Luminous Obsidian Waystone** brand emblem (`docs/assets/cairn.svg` and multi-resolution transparent-corner `cairn-{128,256,512}.png` desktop/window icons with automatic hicolor icon-cache refresh), a zero-CDN glassmorphic **Command Deck** home page (`assets/home.html`) with live **Theme Studio** miniature browser previews, a top-right glassmorphic **Cairn Control Menu** (`⋮` / shortcut `M`), a keyboard-accessible `Cmd/Ctrl+K` Command Palette, and an upgraded frosted-glass in-page Agent Telemetry HUD (`src/overlay-design.ts`).

The Chrome tab strip, toolbar, new-tab chrome, and home Command Deck stay synchronized across **6 curated WCAG >= 4.5:1 studio themes** plus `system` auto-follow:

| Theme ID           | Display Name    | Tone  | Aesthetic Palette                                                                     |
| ------------------ | --------------- | ----- | ------------------------------------------------------------------------------------- |
| `dark` _(default)_ | **Obsidian**    | Dark  | Deep obsidian `#0B0D12` with precision cyan `#64D2FF` and emerald `#34D399`           |
| `light`            | **Alabaster**   | Light | Gallery porcelain `#F2F4F8` / `#FFFFFF` with sapphire `#0284C7`                       |
| `aurora`           | **Aurora**      | Dark  | Nordic midnight fjord `#070D16` with bioluminescent teal `#2DD4BF`                    |
| `amber`            | **Noir Gold**   | Dark  | Warm espresso charcoal `#100D0B` with champagne gold `#F5B041`                        |
| `crimson`          | **Velvet Rose** | Dark  | Cinema darkroom plum `#110A0E` with rose quartz `#F472B6`                             |
| `paper`            | **Sandstone**   | Light | Warm architectural limestone `#F1ECE4` with burnished terracotta `#B45309`            |
| `system`           | **System**      | Auto  | Follows OS `prefer-dark` -> `dark` (Obsidian) / `prefer-light` -> `light` (Alabaster) |

Switch themes from the CLI or directly inside the `#themes` Studio on the home page:

```bash
cairn theme aurora                    # persist theme and sync Chrome MV3 shell
CAIRN_THEME=amber cairn open          # override theme for a single launch
CAIRN_THEME_SWITCH=0 cairn open       # keep page toggle page-only without shell restart
```

Packaging, upgrade, rollback and signing details: [Release and installation](docs/release.md).

## Quick start

Run a script from stdin:

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Open a page in a Chrome window that outlives the CLI round:

```bash
cairn open https://example.com
```

Serve the same helpers over MCP (`cairn mcp`: newline-delimited JSON-RPC 2.0 on
stdio; stdout carries protocol frames only):

```jsonc
// Claude: ~/.claude.json or .mcp.json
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

Narrow it with `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network`, or
`CAIRN_MCP_DISABLE=1`. The 17 tools, their parameters, timeouts and error
codes are documented in [docs/mcp.md](docs/mcp.md).

## Configuration

`CAIRN_*` is the primary environment prefix. Every `CAIRN_X` is mapped to the
compatible `EGO_X` before the harness reads configuration; an explicit
`CAIRN_X` wins when both are set. An `EGO_*`-only setting still works but logs
a one-time deprecation warning on stderr.

```bash
CAIRN_CHROME_BIN=/usr/bin/google-chrome cairn doctor
CAIRN_BROWSER_SECURITY=balanced cairn <<'JS'
const task = await taskSpace('policy-demo')
JS
CAIRN_LINUX_HEADLESS=1 cairn status
```

## Compatibility

Kept for compatibility:

- the v2 `TaskSpace` / `Page` API and the v1 global helpers,
- the `role "name" [ref=N]` snapshot line format and ref semantics,
- the agent Skill printed by `cairn skill` (alias: `ego-browser skill`),
- `globalThis.ego` and all 16 helper methods,
- the `ego-browser` command name (via the `cairn-compat` shim) and the
  `EGO_*` environment variables. `CAIRN_*` is authoritative; `EGO_*` is
  mapped for compatibility and deprecated for new configuration.

The desktop entry installs as **Cairn** and runs `cairn open %u`. The `.deb`
split ships `/usr/bin/cairn` in `cairn` and `/usr/bin/ego-browser` as a shim in
`cairn-ego-compat`, which depends on `cairn (= <version>)`. Set
`CAIRN_DEB_COMPAT_ALIAS=1` when building for the pre-split behavior: one
package with `/usr/bin/ego-browser` as a symlink.

Different from the upstream macOS/Windows app:

- There is no native Spaces UI, no permission-prompt integration and no
  `ego://` protocol pages. Handoff and takeover are CLI calls.
- Profiles are synthetic: `Default` plus per-profile directories. Personal
  Chrome profiles and their logins are not imported.
- `loc=` locators are best-effort conveniences; refs remain the contract. There
  is no byte-level `loc=` compatibility.
- Same-process iframe content is still absent from snapshots; only OOPIF
  subtrees are recursed.
- MCP tools do not expose the `isolation`, `cookieBundle`, `quota` or
  `authState` options yet.
- New capabilities are added as new methods or optional arguments; existing
  calls keep their meaning.

## Provenance & compatibility

Cairn began as an independent Linux port of **ego-lite** (MIT, © CitroLabs),
built on that open-source harness and the Linux host from
[upstream PR #291](https://github.com/citrolabs/ego-lite/pull/291). It is an
independent project, not affiliated with, endorsed by, or sponsored by
CitroLabs; "ego", "ego lite" and "CitroLabs" are their owners' marks and are
used only for attribution (see [NOTICE](NOTICE)). Compatibility is deliberate:
`globalThis.ego`, the 16 helper methods, the snapshot format and the
`ego-browser` command alias are kept as a stable contract.

## Security model

The agent may act with the operator's logged-in browser state, while page
content is attacker-controlled. The host therefore enforces policy outside the
prompt:

- default-deny downloads, uploads, dialogs and permissions, with private
  directories, realpath checks and a JSONL audit log (`0600`, hash chain in
  strict mode);
- origin and action-class rules in the host, with confirmation hooks and
  `{{cred:...}}` references that never expose plaintext;
- encrypted, `0600` cookie and storage-state bundles;
- no JavaScript-level fingerprint spoofing, no `Runtime.enable` on every target,
  and no sandbox disabling.

This protects against a page that tries to steer the agent; it does not protect
against another process running as the same OS user. See [SECURITY.md](SECURITY.md)
for the full threat model and the private reporting process.

## Limitations

- Same-process iframes are not included in snapshots; only OOPIF content is.
- Stale-ref healing matches on role, name and a landmark/id fingerprint, and only
  when the match is unique; ambiguous matches return candidates.
- Diff baselines live in host memory; a host restart falls back to a full
  snapshot. OOPIF diff and heal have edge cases around backend-id collisions.
- Queue priority and round-robin aging are not implemented (the semaphore is
  FIFO), automatic background-tab quota reclaim is pending, and memory quotas
  count tabs and declared budgets rather than PSS.
- Marked-screenshot offsets across frames and `fullPage` are approximate.
- `clipboardReadWrite`, `idleDetection` and sensors have no valid CDP permission
  name on the tested Chrome build and are documented as unenforced.
- `PDF` and `fill_form` exist in MCP but not as full `Page` APIs.

## Cairn 0.4.0 Agent-OS

Cairn 0.4.0 layers seven composable Agent-OS capabilities on top of the real-Chrome CDP runtime and 17-tool MCP surface:

- **Single-pass `sense` (`lite` / `balanced` / `pro`)**: classifies page archetype, detects safe-to-dismiss overlays, scans visible and hidden DOM nodes for prompt-injection payloads, flags non-bypassable human gates (`handoff`), and summarizes forms, affordances, and APIs within a strict token budget.
- **Schema-driven `extract`**: prioritizes clean JSON APIs and Schema.org JSON-LD before HTML tables, repeating card groups, and readable article Markdown, with built-in multi-page pagination and deduplication.
- **Network-first `discoverApis` / `queryApi`**: filters telemetry/analytics beacons, ranks rich JSON/GraphQL endpoints, and slices/projects records while stripping sensitive keys.
- **Intent-driven `smartFill` / `actWithIntent`**: auto-dismisses safe cookie/newsletter overlays, fuzzy-matches form fields (inputs, `<select>`, checkboxes), redacts sensitive values, and verifies post-conditions.
- **Deterministic `playbooks`**: compiles parameterized multi-step flows (`goto`, `act`, `smartFill`, `extract`, `assert`) for single-round replay.
- **Bounded `parallel` fan-out**: executes concurrent `extract`, `sense`, or `text` passes across URLs with strict token budgets and zero tab leaks.
- **Stuck-loop and human-gate `diagnose`**: surfaces consecutive action loops, validation errors, 4xx/5xx failures, and CAPTCHA/MFA/OAuth/payment gates with structured `recommendedNextCalls`.

## Roadmap (v0.1.0 -> v1.0.0)

Cairn follows a staged evolution from a persistent Linux Chrome/CDP host (`v0.1.0`) to an Agent-OS cognitive browser (`v0.4.0`), cinema-grade control deck (`v0.5.0–v0.5.1`), and a pluggable dual-kernel AI-native engine (`v0.6.0 -> v1.0.0`). See the full engineering blueprint, exit metrics, and kill criteria in [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md).

| Phase & Versions                                    | Status                         | Key Capabilities & Milestones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1–3 (`v0.1.0 – v0.3.0`)**                   | Verified                       | Persistent Linux Chrome/CDP host (`--remote-debugging-pipe`), snapshot pruning (`full`/`interactive`/`text`, `maxTokens`/`budgetKb`), diff snapshots & stable refs, OOPIF & semantic table compression, action receipts (`diff:true`), `page.batch()`, `waitForNetworkResponse()`, `prewarm()`, `workspaceLock()`, network observation, crash recovery (`kill -9` in ~611–780 ms), AES-GCM auth/storage bundles, and 12-tool MCP server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Phase 4 (`v0.4.0`)**                              | Verified                       | Agent-OS cognitive super-tools (`sense`, `discoverApis`/`queryApi`, `extract`, `smartFill`, `actIntent`, `playbook`, `parallel`, `diagnose`), 17 MCP tools, same-space RWLock read concurrency + priority aging, and `36.85x` composite efficiency index (`npm run bench:agent`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Phase 5 (`v0.5.0 – v0.5.1`)**                     | Verified                       | Luminous Obsidian Waystone brand emblem & transparent-corner PNG icons, 6 WCAG >= 4.5:1 MV3 Chrome themes + `system`, Cinema Command Deck `home.html` (`Cmd/Ctrl+K`, `#themes`, `#agent-os`), top-right Cairn Control Menu (`M`), shared-context fix for Chrome 152 native 3-dot crash, and X11 `_NET_WM_ICON` + hicolor `postinst`/`postrm` refresh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Phase 6 (`v0.6.0 -> v1.0.0`)**                    | Phase 6A–6C Verified           | **Phase 6A (`0.6.0-dev` SPI, verified)**: High-level `CairnEngine` SPI + `ChromeCdpEngine` (`sessionStateHydrate`) + Tier-0 zero-Chrome `FastHttpDomEngine` (`npm run bench:engine` mean `0.97–2.99 ms`, `334–1,032 pages/s`) + `PortableSessionBundle` escalation (`190.5–206 ms`). **Phase 6B (`0.7.0-dev` Worker SPA & 2D Layout, verified)**: Process-isolated Tier-1 `WorkerSpaEngine` (`56.2 MB` warm RSS), deterministic `Quiescence` (`15/15` settled), pure-TS 2D box/AABB occlusion & hidden-text taint (`500` nodes `p95=6.214–7.583 ms`), out-of-process `ExternalProcEngine` (`1.47–2.22 ms`), and 2-hop Chrome 152 hot escalation (`246 ms`). **Phase 6C (`v0.8.0–v1.0.0` CoW Fork, Write-Barrier, Causal API & BiDi/RemoteCDP, verified)**: Speculative `WorkerSpaPage.fork()` (`p50=1.508 ms`, `p95=2.144 ms`) + non-idempotent network `HostWriteBarrier` (`0` origin misfires on discard + `HttpOnly` commit replay), kernel-side `CausalApiTap` + browserless `Playbook` distiller (`71.56x` corpus / `44.65x` E2E speedup, SSRF-guarded), zero-dependency `RemoteCdpEngine` (`Chrome/152` WS `/json/version`) & `FirefoxBiDiEngine`, `100/100` multi-archetype corpus (`20/20` Red-Team taint block, `0` false positives), and `300/300` concurrent lightweight isolated contexts (`20.52 MB` delta RSS, `70.04 KB`/ctx; `1,232/1,232` unit tests PASS; optional native Rust N-API `taffy`/`landlock` & optional CEF desktop shell left as future native tracks). |
| **Milestone 2 (`1.1.0` target, unreleased branch)** | Verified (`1,265/1,265` tests) | **Self-Healing Causal Playbooks (`CausalPlaybookStoreV2` + `runDistilledOrHeal`)**: Zero-plaintext `0o700`/`0o600` persistence, schema-drift validation, auto-re-record & overwrite healing on `401/403/410`/`schema_drift` (`>= 20x` hit speedup). **MCP & Production Engines**: `enginePreference`, `tabs` CoW `fork`/`fork_inspect`/`fork_commit`/`fork_discard`, and `playbook` `api_*` exposed inside the exact `17`-tool surface; `FirefoxBiDiEngine` hardened & live-verified against Firefox `136.0` (`npm run firefox-bidi:e2e`); `ExternalProcEngine` `cairn-ext-v1` template, [docs/external-proc-protocol.md](docs/external-proc-protocol.md), and `npm run external-proc:check`. **Pre-Flight & Live Bench v2**: False-positive cleanup in `evaluateEscalationSignals()` + `32`-site `6`-category `live-web-bench.mjs` (`--url-file`, `--category`, `--compare-engines`, `byCategory`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Benchmarks

Run from the SDK package directory (setup is in [CONTRIBUTING.md](CONTRIBUTING.md)):

```bash
npm test                 # build, typecheck, node --test (unit + fixture + bench utils)
npm run e2e              # real Chrome, self-contained fixture server
npm run agent-os:e2e     # real Chrome E2E across all 7 Agent-OS pillars
npm run mcp:e2e          # MCP over pipes
npm run recovery:e2e     # kill Chrome and the host, assert recovery
npm run bench            # fixture benchmark, JSON + Markdown report
npm run bench:agent      # 6-scenario Agent-OS efficiency benchmark (legacy vs 0.3.0 vs 0.4.0)
npm run bench:engine     # Tier-0 FastHttp vs escalation benchmark
npm run engine:e2e       # Phase 6A real Chrome 152 stateful escalation E2E
npm run bench:spa        # Phase 6B tri-tier Worker-SPA, Layout2D, & ExternalProc bench
npm run worker-spa:e2e   # Phase 6B 8-scenario Worker-SPA + Chrome 152 + ExternalProc E2E
npm run bench:corpus     # Phase 6C 100-case corpus, <5ms CoW fork, 71x API replay & 300-ctx RSS
npm run bench:live       # Live public-web dual-kernel & escalation benchmark (32 sites, 6 categories)
npm run firefox-bidi:e2e  # Real Firefox WebDriver BiDi + FastHttp HttpOnly migration E2E
npm run external-proc:check # ExternalProc cairn-ext-v1 stdio & Unix socket self-check
npm run phase6c:e2e      # Phase 6C Chrome WS RemoteCDP + BiDi + Fork Write-Barrier + Causal API E2E
npm run bench:check      # quick run compared with scripts/bench/baseline.json
```

Measured with Cairn, Chrome 158.0.8127.36, Linux 5.15, Intel i9-10900 (from
the committed fixture benchmark):

- `list` fixture (infinite scroll), full page: 24,826 tokens in legacy mode,
  14,081 in `full` mode (−43%) and 3,909 in `interactive` mode (−84%).
- `long` fixture (large document): 293,102 → 165,875 tokens in `full` mode
  (−43%) and 4,884 in `interactive` mode (−98%).
- `table` fixture: 34,727 → 13,881 tokens in `full` mode (−60%); text-only
  tables compress to about 61% fewer tokens in semantic mode.
- A 100-request XHR list reports as 793 tokens.
- `kill -9` on Chrome recovers in about 611 ms; `kill -9` on the host in about
  780 ms, with tabs and the active tab restored and old refs marked stale.

The numbers above are the only ones this project claims; rerun the benchmark on
your machine rather than reusing them.

## 1.0.0 stability

Stable under semantic compatibility (changes would be a breaking release):

- the 16 helper methods,
- the `role "name" [ref=N]` snapshot format and ref semantics,
- the `cairn` CLI and its subcommands.

Experimental (may evolve across `1.x` minor releases, with release notes):

- profile isolation modes (`EGO_PROFILE_ISOLATION`),
- MCP tool names and JSON schemas,
- semantic and diff snapshot options,
- security policy defaults and confirmation classes.

## Contributing, support and license

- Development setup and the test matrix: [CONTRIBUTING.md](CONTRIBUTING.md).
- Questions and bug reports: [SUPPORT.md](SUPPORT.md).
- Security reports: [SECURITY.md](SECURITY.md) — privately, never in a public
  issue.
- Community standards: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Changes: [CHANGELOG.md](CHANGELOG.md).
- License: [MIT](LICENSE). Attribution and third-party notices: [NOTICE](NOTICE).

---

## Upstream project notes

The notes below describe the upstream macOS/Windows browser this host derives
from. They are kept for context; features, downloads, benchmarks and links may
differ from Cairn and are not claims about this repository.

The upstream product is a browser where you and your AI agents work in parallel.
Agents run browser tasks in their own Spaces, isolated workspaces inside the same
browser, while you keep browsing in yours. Existing tools are often a bridge to
a browser rather than a browser of their own; the upstream design instead keeps
the agent and the user in one browser, and the agent can reach the user's real
logins and tabs through the helper API.

### Upstream highlights

| Feature                                               | What it does                                                                                                                                  |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Code-based, not CLI-based: fewer round trips**      | Capabilities are wrapped as JavaScript functions the agent calls directly, so a multi-step task becomes one script instead of a command loop. |
| **A dedicated Space for every agent**                 | Each agent gets its own isolated Space; you can take it over or stop it at any time.                                                          |
| **Parallel workspaces**                               | Several agents run at once without colliding or stealing your tabs.                                                                           |
| **Page Snapshot**                                     | The browser engine produces a structured text view of the page, including deeply nested iframes.                                              |
| **Any agent can drive it**                            | Snapshot, fill, click, wait, navigate and capture are exposed as in-page JavaScript tools.                                                    |
| **Experience accumulation** _(upstream, coming soon)_ | The official Skill distills successful actions into reusable tools and workflows.                                                             |

### Upstream benchmark

Upstream reports that its browser led on speed, success rate and cost on
Real-World Bench: 31 complex tasks on live websites, driven by the same agent
and model, graded against per-task rubrics. These are upstream results for the
macOS/Windows app. Cairn has not reproduced them, and the numbers should not be
read as a claim about this repository. The measurements Cairn does claim are in
[Benchmarks](#benchmarks).

### Upstream docs and community

- Documentation: [lite.ego.app/document/](https://lite.ego.app/document/)
- Discord: [discord.gg/5eGZVvHbTq](https://discord.gg/5eGZVvHbTq)
- GitHub: [citrolabs](https://github.com/citrolabs)
- X/Twitter: [@ego_agent](https://x.com/ego_agent)

### Upstream license

The contents of the upstream repository are released under the
[MIT License](LICENSE); the upstream browser itself is a separate, free
download.
