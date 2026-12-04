# Cairn (Node helper runtime)

Cairn is a Linux Chrome/CDP host compatible with the `ego-browser` harness. The
host exposes an `ego` runtime (tabs, CDP, snapshots, task spaces); this package
bundles the agent-facing helpers that script that runtime. The primary command
is `cairn`; `ego-browser` remains a compatible alias.

```text
Cairn (Chrome/CDP) → globalThis.ego → helper functions → agent heredoc
```

## Build and run

```bash
npm ci
npm run build     # bundle to dist/out/index.js
npm test          # build + tsc --noEmit + node --test
```

The build emits a single ESM file `dist/out/index.js`. The host dispatches `cairn nodejs <<'EOF' ... EOF` heredocs to that bundle (`ego-browser nodejs` still works). The v2 `TaskSpace` and `Page` APIs are preloaded; the v1 global helpers remain available only for existing scripts.

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot())
EOF
```

`page.screenshot({ marks: true })` draws `@ref` number labels (max 200) on the image and removes them before returning; `{ marks: { refs: ["@12"] } }` annotates only selected refs.

`page.overlay({ text?, state?, detail?, actions?, progress?, expanded?, ref?, ttlMs? })` shows the read-only Neon telemetry pill (`state` is `idle`/`planning`/`acting`/`blocked`, with legacy `working`/`done`/`error` aliases; `progress` is `{current,total}` or a short string; `actions` keeps the last three expansion lines) and a 2px DOM highlight; it never accepts clicks; `page.clearOverlay()` removes it. The stylesheet is injected once per document/frame.

## Diagnostics

`cairn doctor` runs 17 read-only checks covering Node 22+, the Chrome binary and
version policy (default major range 140-170, override with
`EGO_CHROME_MIN_VERSION` / `EGO_CHROME_MAX_VERSION`), `--remote-debugging-pipe`
with a short headless probe, the display, local proxy reachability (TCP connect
only), state-dir permissions, host status, profile isolation, MCP availability,
disk space, `cairn-version` (Cairn CLI version and host protocol alignment),
`worker-spa-bundle` (`worker-spa-runtime.js` readability and non-zero size),
`remote-cdp` (`CAIRN_REMOTE_CDP_URL` / `CAIRN_REMOTE_CDP_ENDPOINT`),
`firefox-bidi` (`CAIRN_BIDI_ENDPOINT` / `CAIRN_FIREFOX_BIN` or passive `PATH`
version probe), and `external-proc` (`CAIRN_EXTERNAL_PROC_CMD` /
`CAIRN_EXTERNAL_PROC_SOCKET`, `EGO_*` aliases also supported). Unconfigured
optional remote engines report `ok` so `cairn doctor --strict` passes out of
the box. `--json` prints a structured `DoctorReport` (`version`, `hostProtocol`,
`status`, `strict`, `summary`, `checks`) on stdout and diagnostics on stderr;
any `fail` exits 1, and `--strict` turns warnings into failures.
`node scripts/doctor-linux.mjs [--strict]` prints the full JSON diagnostics
summary including `cairnVersion`, `hostProtocol`, `workerSpaBundle`, `engines`,
and all 17 checks.

## MCP server

`cairn mcp` serves the browser helpers over MCP stdio (alias: `ego-browser mcp`; newline-delimited
JSON-RPC 2.0). stdout carries protocol frames only; diagnostics go to stderr.
The server exposes 12 tools: `browser`, `task_space`, `tabs`, `navigate`,
`snapshot`, `act`, `fill_form`, `wait`, `network`, `auth_state`, `screenshot`
and `pdf`.

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "cairn": { "command": "cairn", "args": ["mcp"] }
  }
}
```

Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "cairn": { "command": "cairn", "args": ["mcp"] }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.cairn]
command = "cairn"
args = ["mcp"]
```

Rollback and narrowing: `EGO_MCP_DISABLE=1` disables the server,
`EGO_MCP_TOOLS=snapshot,network` exposes only the named tools, and
`EGO_MCP_READONLY=1` keeps read-only tools only.

Local invocation without the browser (for debugging the helper bundle itself) reads stdin:

```bash
node dist/out/index.js <<'JS'
help()
JS
```

Use `-h` or `--help` to print the local CLI usage.

## Linux host (experimental)

On Linux the package can run without the ego lite app. `src/linux/` launches a
private Chrome/Chromium over `--remote-debugging-pipe` (no TCP debugging port)
and installs a compatible `globalThis.ego`. Build and install with:

```bash
sh ../../skills/ego-browser/scripts/install-linux.sh
cairn status
```

The installer requires Node.js 22+ and a Chrome/Chromium binary (or
`EGO_CHROME_BIN`), writes `~/.local/bin/cairn` plus the `ego-browser` alias, and supports
`cairn -e CODE`, `cairn nodejs <<'EOF' ... EOF`, `skill`, `status`,
`stop`, and `open [URL]` (open a URL in a Chrome window and leave it running).
The installer also adds a `Cairn` desktop entry. See
`../../skills/ego-browser/references/install-linux.md` for configuration and
behavior.

Known limitations of the Linux host:

- Pruned snapshots recurse through same-process and out-of-process iframes
  (disable either kind with `EGO_SAME_PROCESS_IFRAME=0` or
  `EGO_OOPIF_SNAPSHOT=0`); the legacy snapshot keeps returning only the main
  document tree.
- There is no native Spaces UI or permission-prompt integration. Handoff and
  finish that retain tabs require a headed host.
- Each task space uses an isolated off-the-record BrowserContext; personal
  Chrome profiles and their logins are not imported.
- Clipboard paste needs `wl-clipboard` (Wayland) or `xclip` (X11).

## Skill workspace

The usage guide lives in `skill-body/SKILL.md`; the build renders it to `dist/out/ego-browser/SKILL.md`, where `cairn skill` prints it. Site learnings live in the entry Skill at `../../skills/ego-browser/learnings/`; the build copies the entry Skill to `dist/out/agent-skills/ego-browser`. By default the runtime loads agent helpers and site learnings from that bundled entry Skill:

```text
dist/out/agent-skills/ego-browser
```

Override with `EGO_BROWSER_AGENT_WORKSPACE`:

```bash
EGO_BROWSER_AGENT_WORKSPACE=/path/to/skill cairn nodejs <<'EOF'
cliLog(await siteSkills())
EOF
```

Site learnings under `agentWorkspace()/learnings/<site>/` are always active and read on every helper call. Validate them with:

```bash
npm run validate:site-skills
```

## Network-first extraction

Many pages render data that they already fetched as JSON. Reading that response
is cheaper and more stable than parsing the DOM, and it does not depend on
markup or timing. Arm the wait before the action that triggers the request:

```js
const pending = page.waitForNetworkResponse("/api/items");
await page.click("button[type=submit]");
const { entry, text, json } = await pending;
console.log(entry.status, json.items.length);
```

`waitForNetworkResponse(pattern, {timeout = 15000, since = 0, method?, extract = true, maxBytes = 262144})`
polls `page.network()` every 100ms for the first request whose URL contains
`pattern` and whose response has finished (a status, or a failure). It then
reads that body with `page.responseBody()`. When `extract` is true and the MIME
type is JSON, the parsed value is returned as `json` (token keys redacted);
otherwise only the untrusted `text` is returned. A wait that sees no matching
finished request throws `EGO_NETWORK_TIMEOUT`. Requests consumed by an earlier
wait are skipped, so a later wait for the same pattern resolves the next
response rather than replaying the first.

Use `page.network()`/`page.responseBody()` directly when the request already
finished before you could arm the wait.

## Page prewarm

Enter a Page before acting: `prewarm()` takes a viewport snapshot (building the
accessibility tree and the diff baseline) and then lets the page settle. It
never throws — a failure resolves `{warmed:false, reason}`, so a warm-up that
cannot run never blocks the round:

```js
const warm = await page.prewarm(); // {warmed:true, ms, contentLength}
```

Options are `{timeout = 5000, mode = "interactive", maxTokens = 200}`. Prefer a
`prewarm()` after navigation and before the first action when the next round
needs stable refs; a subsequent `snapshot()` reuses the warmed session and only
pays for the DOM read.

## Workspace locks

`workspaceLock(name, {ttlMs = 120000, waitMs = 0})` takes a cross-process lock
under the Linux host state directory, keyed by an arbitrary name (a file set, a
profile, a build directory) rather than an origin. A second process gets
`EGO_WORKSPACE_LOCKED` with `{holder, retryAfter}`; pass `waitMs` to poll
instead. An expired TTL or a holder pid that no longer exists is reclaimed, and
`fence` increases on every acquisition so a recovered holder is distinguishable
from the old one.

```js
const lock = await workspaceLock("dataset-build", { ttlMs: 60000 });
try {
  await workspaceRenew(lock.lockId, 60000);
  console.log(await workspaceLocks());
} finally {
  await workspaceUnlock(lock.lockId); // {released:true}
}
```

The locks are SDK-only: the MCP server keeps its 12-tool surface, so scripts
that need them run through `cairn nodejs` (or the embedded SDK). Non-Linux
runtimes return `EGO_UNSUPPORTED`.

## Parallel reads

A task space serializes its browser operations: two calls on Pages in the same
space run one after another, in call order. Different task spaces have
independent lanes, so read-only work across spaces can run concurrently with
`Promise.all`:

```js
const [first, second] = await Promise.all([
  firstPage.evaluate("document.title"),
  secondPage.evaluate("document.title"),
]);
```

Keep writes (navigation, clicks, form fills) serialized per space even when the
Pages are in different spaces: interleaving them makes failures and receipts
harder to attribute. Prefer `Promise.all` for independent reads, and await
mutations in the order they must happen.

## Source layout

```
src/
  run.ts                 CLI entry; reads stdin, injects helpers, executes
  helpers.ts             public helper surface (re-exports + glue)
  page-model.ts          TaskSpace/Page lifecycle and operations
  public-api-schema.ts   v2 validation, help, and reference source
  browser-runtime.ts     bridge to globalThis.ego (CDP, sessions, events)
  element-resolver.ts    resolves @N / CSS / XPath / ARIA targets
  driver/
    pointer.ts           click, hover, drag, scroll, scrollBy
    observe.ts           snapshot, captureScreenshot, elementCenter
    keyboard.ts          typeText, pressKey, fillInput, dispatchKey
    nav.ts               tabs, gotoUrl, openOrReuseTab, closeTab
    load.ts              waitForLoad and load orchestration
    waits.ts             waitForElement, waitForNetworkIdle, wait
    files.ts             uploadFile
  http.ts                serverFetch, browserFetch
  cdp-eval.ts            cdp() and js() raw eval
  learning/              site-learnings discovery and manifest validation
  linux/workspace-lock.ts  name-keyed cross-process workspace locks (SDK-only)
scripts/
  build.mjs              esbuild bundling
```

See `skill-body/SKILL.md` for the agent-facing workflow and `help()` for the v2
API reference.
The old global helpers remain available as a v1 compatibility surface for
existing scripts.

## Design constraints

- The browser runtime owns tabs, task spaces, CDP transport, snapshots, and event delivery. This package keeps only agent-facing ergonomics.
- Snapshot helpers use the browser runtime contract: `ego.snapshot({ scope, root, includeActionMarks, includeStableLocator })`; the Page API resolves a subtree `root` from a Page-scoped snapshot ref before invoking it.
- V2 Page refs are SDK-assigned ids bound to a frame, document, and backend node. Input actions preserve refs to unchanged nodes, allowing consecutive ref actions. Partial snapshots retain omitted refs; full-page snapshots replace the active set. The Page ledger persists mappings and invalidation across Agent rounds. Missing, stale, or unresolvable refs require a fresh snapshot rather than native renumbering or role/name fallback.
- Page selectors search the top document first. Input actions search frames
  when the top document has no match usable for that action, then require one
  usable frame match.
- The selector parser supports the documented Ego forms plus a narrow
  Playwright-compatible subset: `css=`, terminal `:has-text()`, `:text-is()`,
  `>> nth=N` after CSS/text/href selectors (`N >= 0` or `-1`), and role
  `name*=` matching.
- Clicks require an enabled element and a real hit target. Hover and drag keep
  the hit-target requirement but may address disabled elements. DOM-backed
  actions such as `selectOption()` require a rendered, enabled control but may
  operate on an opacity-zero native control used by a custom widget. Like
  Playwright, `selectOption()` can programmatically choose a disabled option.
- Network-idle waits use continuous per-Page and OOPIF request state; they do
  not consume the CDP events returned by `page.events()` or include other Pages.
- `fill()` verifies that editing took effect, not that application formatting
  preserved the requested string byte-for-byte. Business postconditions remain
  explicit Page reads or waits.
- New public APIs must be added to `public-api-schema.ts`; runtime validation,
  default `help()`, and the usage guide must remain aligned.
- Embedded hosts should await the exported `disposeEgoSdk()` hook before
  discarding a Node context, then drop that context.
- Site-specific reusable experience belongs under `../../skills/ego-browser/learnings/`, not in this package.

## License

MIT
