<div align="center">

**Cairn — a Linux Chrome/CDP host compatible with the ego-browser harness**

Cairn lets AI agents drive a real Chrome browser over the Chrome DevTools
Protocol, with task spaces, compact snapshots and an MCP server. It keeps the
upstream `ego-browser` helper API, snapshot format and command alias working.

[License](LICENSE) · [Notices](NOTICE) · [Changelog](CHANGELOG.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) ·
[Support](SUPPORT.md)

</div>

> [!IMPORTANT]
> **Cairn is derived from ego-lite (MIT, © CitroLabs). Not affiliated with or
> endorsed by CitroLabs.** It is an independent Linux host, formerly published
> as `ego-lite-linux`, and is built on the open-source [ego-lite
> harness](https://github.com/citrolabs/ego-lite) and its Linux host from
> [upstream PR #291](https://github.com/citrolabs/ego-lite/pull/291).
> "ego", "ego lite" and "CitroLabs" belong to their respective owners; see
> [NOTICE](NOTICE).

## Cairn for Linux

### 1. What this is

Upstream ego lite is a macOS/Windows browser with a built-in agent runtime.
Cairn keeps the open-source harness and replaces the closed-source app with a
Linux host: a small Node.js supervisor that launches Chrome, speaks CDP over a
pipe, and keeps task spaces alive between CLI calls. The primary command is
`cairn`; `ego-browser` remains a compatible alias for every subcommand.

The upstream harness, its snapshot format and its agent Skill are the work of
CitroLabs and its contributors. This port builds on their design, vendors the
Linux host files from [upstream PR #291](https://github.com/citrolabs/ego-lite/pull/291),
and records both in [NOTICE](NOTICE). If you are on macOS or Windows, use the
upstream project instead.

### 2. What it does

| Capability | Where |
| --- | --- |
| Linux host: one Chrome per state directory, owned over `--remote-debugging-pipe` (no TCP debug port) | `src/linux/host.ts`, `cairn open/stop/status` |
| Snapshot modes (`full`, `interactive`, `text`), viewport-first capture, `maxTokens`, diff snapshots | `page.snapshot({ mode, scope, maxTokens })` |
| Out-of-process iframe (OOPIF) snapshots, including nested frames | `EGO_OOPIF_SNAPSHOT`, `frameId` on child refs |
| Semantic compression of text-only tables, lists and definition lists | `EGO_SNAPSHOT_SEMANTIC` |
| Network observation: XHR/fetch list, redaction, response bodies | `page.network()`, `page.responseBody()` |
| MCP stdio server with 11 tools | `cairn mcp` |
| Crash recovery: spaces, tabs and ref staleness survive `kill -9` | `src/linux/supervisor.ts`, `instance-supervisor.ts` |
| Isolation modes: shared, ephemeral, process-per-profile, with queues, quotas and account locks | `EGO_PROFILE_ISOLATION`, `src/linux/task-spaces.ts` |
| Host-side action policy, confirmed classes, credential references | `EGO_BROWSER_SECURITY`, `src/security/action-policy.ts` |
| Encrypted auth-state import/export (cookies, localStorage, sessionStorage) | `page.exportStorageState()`, `page.importStorageState()` |
| Read-only agent overlay and set-of-marks screenshots | `page.overlay()`, `screenshot({ marks: true })` |
| Chrome version policy and diagnostics | `cairn doctor [--json] [--strict]` |

### 3. Architecture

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
- The **SDK** (`package/ego-browser`) is the bundle an agent script runs; every
  helper is injected into scope, and `help()` documents the surface.
- The **MCP server** is a thin adapter over the same core API; it contains no
  browser logic of its own.

### 4. Install

Requirements:

- Node.js **22 or later** (the CLI, tests and build).
- Chrome or Chromium, major version **140–170** (override with
  `EGO_CHROME_MIN_VERSION` / `EGO_CHROME_MAX_VERSION`). `google-chrome`,
  `google-chrome-stable`, `chromium` and `chromium-browser` are discovered, or
  set `EGO_CHROME_BIN`.
- Linux x86_64. The Chrome sandbox stays enabled; if your system cannot run
  sandboxed Chrome, fix that configuration — the host does not disable it.

From a checkout:

```bash
sh skills/ego-browser/scripts/install-linux.sh   # builds if needed, installs ~/.local/bin/cairn
cairn doctor
```

Build and install a self-contained `.deb` (bundles its own Node runtime):

```bash
CAIRN_DEB_VERSION=0.1.0 sh skills/ego-browser/scripts/build-deb.sh
sudo dpkg -i ~/Downloads/cairn_0.1.0_amd64.deb
cairn doctor
```

`doctor` checks Node, the Chrome version range, the headless probe, the display,
proxy reachability, state-dir permissions, host status, profile isolation, MCP
availability and disk space. `--strict` turns warnings into a non-zero exit.

### 5. Quick start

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

Serve the same helpers over MCP (`cairn mcp`, newline-delimited JSON-RPC 2.0 on
stdio; stdout carries protocol frames only). The old `ego-browser mcp` command
still works as an alias:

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

Narrow it with `EGO_MCP_READONLY=1`, `EGO_MCP_TOOLS=snapshot,network`, or
`EGO_MCP_DISABLE=1`.

### 6. Compatibility with the upstream API

Kept:

- the v2 `TaskSpace` / `Page` API and the v1 global helpers,
- the `role "name" [ref=N]` snapshot line format and ref semantics,
- the agent Skill printed by `cairn skill` (alias: `ego-browser skill`),
- the `globalThis.ego` bindings and all 16 helper methods,
- the `ego-browser` command name and the `EGO_*` environment variables. The
  `CAIRN_*` prefix is reserved for future aliases; `EGO_*` stays authoritative.

The desktop entry installs as **Cairn** and runs `cairn open %u`. The
`.deb` ships `/usr/bin/cairn`; set `CAIRN_DEB_COMPAT_ALIAS=1` when building to
also install `/usr/bin/ego-browser` as a symlink. The alias may later move to a
separate compat package.

Different from the macOS/Windows app:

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

### 7. Known limitations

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

### 8. Security model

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

### 9. Tests and benchmarks

```bash
cd package/ego-browser
npm test            # build, typecheck, node --test (unit + fixture + bench utils)
npm run e2e         # real Chrome, self-contained fixture server
npm run mcp:e2e     # MCP over pipes
npm run recovery:e2e # kill Chrome and the host, assert recovery
npm run bench       # fixture benchmark, JSON + Markdown report
npm run bench:check # quick run compared with scripts/bench/baseline.json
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

The numbers above are the only ones this fork claims; rerun the benchmark on
your machine rather than reusing them.

### 10. Contributing, support and license

- Development setup and the test matrix: [CONTRIBUTING.md](CONTRIBUTING.md).
- Questions and bug reports for Cairn: [SUPPORT.md](SUPPORT.md).
- Security reports: [SECURITY.md](SECURITY.md) — privately, never in a public
  issue.
- Community standards: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Changes: [CHANGELOG.md](CHANGELOG.md).
- License: [MIT](LICENSE). Attribution and third-party notices: [NOTICE](NOTICE).

---

## Upstream project

The rest of this document is the upstream ego lite description, kept for
context. It describes the macOS/Windows product, and features, downloads,
benchmarks and links below may not apply to Cairn.

ego (lite) is a browser where you and your AI agents work in parallel. Your agents run their browser tasks in their own Spaces, isolated workspaces inside the same browser, while you keep browsing in yours, so no agent ever takes the browser away from you. And the automation itself finishes faster, on fewer tokens.

Existing tools like browser-use and agent-browser are a bridge to the browser, not a browser of their own: they need a separate one to drive, your browser data rarely carries over intact, the connection is unstable, and you and the agent end up fighting over control of the browser. ego lite is one browser designed from the start for the two of you to share. No extra setup, and the agent can always reach your real logins and tabs through `ego-browser`.

### Upstream highlights

| Feature | What it does |
| --- | --- |
| **Code-based, not CLI-based: fewer round trips** | The capabilities ego lite exposes to the agent are wrapped as JavaScript functions the agent calls directly, so a multi-step task becomes one script instead of a command loop. |
| **A dedicated Space for every agent** | Each agent gets its own isolated Space; you can take it over or stop it at any time. |
| **Parallel workspaces** | Several agents run at once without colliding or stealing your tabs. |
| **Page Snapshot** | The browser engine produces a structured text view of the page, including deeply nested iframes. |
| **Any agent can drive it through `ego-browser`** | Snapshot, fill, click, wait, navigate and capture are exposed as in-page JavaScript tools. |
| **Experience accumulation** *(upstream, coming soon)* | The official Skill distills successful actions into reusable tools and workflows. |

### Upstream benchmark

Upstream reports that ego-browser led on speed, success rate and cost on
Real-World Bench: 31 complex tasks on live websites, driven by the same agent
and model, graded against per-task rubrics:

<div align="center">

<img src="docs/assets/real-world-bench.jpg" alt="Upstream Real-World Bench results" width="100%" />

</div>

These are upstream results for the macOS/Windows app. Cairn has not
reproduced them, and the numbers should not be read as a claim about this
repository. The measurements Cairn does claim are in section 9 above.

### Upstream docs and community

- Documentation: [lite.ego.app/document/](https://lite.ego.app/document/)
- Discord: [discord.gg/5eGZVvHbTq](https://discord.gg/5eGZVvHbTq)
- GitHub Discussions: [citrolabs/ego-lite/discussions](https://github.com/citrolabs/ego-lite/discussions)
- X/Twitter: [@ego_agent](https://x.com/ego_agent)

### Upstream license

The contents of the upstream repository are released under the [MIT License](LICENSE);
the ego lite browser itself is a separate, free download.
