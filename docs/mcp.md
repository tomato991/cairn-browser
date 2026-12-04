# MCP server

## Startup

Run `cairn mcp` (default stdio; `--stdio` alias; `--http` not yet supported).
Protocol stdout carries JSON-RPC frames only; diagnostics go to stderr.

## Transport

Newline-delimited JSON-RPC 2.0. Methods: `initialize`,
`notifications/initialized`, `ping`, `tools/list`, `tools/call` and
`notifications/cancelled`. Protocol versions: `2025-06-18` (primary),
`2025-03-26`, `2024-11-05` (fallback). `serverInfo` is
`{"name":"cairn","version":"<package version>"}`.

## Tools

Seventeen tools (12 core tools with Agent-OS enhancements + 5 dedicated Agent-OS
super-tools). `page` (managed Page label) and `space` (task-space id or name)
are optional on every tool except where noted, and default to the current Page
and space.

### Core tools (12)

| Tool         | Purpose                                                                                                                                            | Parameters                                                                                                                                                                                                                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser`    | open/status/close the shared window; manage profiles when the host supports it                                                                     | `action: open\|status\|close\|profile_create\|profile_delete\|profile_list` (required), `url?`, `name?` (profile_create), `profileId?` (profile_delete). Profile actions return `EGO_UNSUPPORTED` when the host lacks `profileCreate`/`profileDelete`/`listProfiles`.                                             |
| `task_space` | list/use/finish/handoff/claim/takeover/wait_control                                                                                                | `action: list\|use\|finish\|handoff\|claim\|takeover\|wait_control` (required), `space?`, `name?`, `profileId?`, `isolation?: shared\|ephemeral\|profile`, `cookieBundleId?`, `quota?: {maxTabs?,maxMemoryBytes?,maxDownloadBytes?,maxDurationMs?}` (creation options apply to a new named space)                 |
| `tabs`       | list/new/close/select managed tabs                                                                                                                 | `action: list\|new\|close\|select` (required), `url?`, `page?`, `space?`                                                                                                                                                                                                                                          |
| `navigate`   | goto/reload the current Page                                                                                                                       | `action?: goto\|reload`, `url?`, `waitUntil?: commit\|domcontentloaded\|load\|networkidle`, `timeout?` (1–30000 ms), `settle?`, `page?`, `space?`                                                                                                                                                                 |
| `snapshot`   | capture DOM/visual                                                                                                                                 | `mode?: full\|interactive\|text`, `scope?: only_within_viewport\|full_page\|subtree`, `root?` (`@12`), `maxTokens?` (100–20000), `diff?`, `page?`, `space?`                                                                                                                                                       |
| `act`        | click/dblclick/hover/fill/select/press/focus/type/scroll/drag (supports semantic `intent`, obstacle auto-dismiss, and post-condition verification) | `kind` (required), `target?`, `intent?: string\|{intent,role?,near?,index?}`, `value?`, `key?`, `button?: left\|middle\|right`, `action?: submit`, `autoDismiss?`, `heal?`, `settle?`, `verify?`, `page?`, `space?`                                                                                               |
| `fill_form`  | fill up to 30 fields + optional submit, or use `smartData` for fuzzy field matching + auto-dismiss + verification                                  | `fields?[{target,value,kind?: text\|select}]`, `smartData?: Record<string,string\|boolean\|number>`, `submit?: {target}\|boolean\|string`, `autoDismiss?`, `verify?`, `page?`, `space?`                                                                                                                           |
| `wait`       | settle/url/selector/load/preset predicate/network/timeout                                                                                          | `for` (required), `value?`, `timeout?` (1–30000 ms), `since?: <ms>\|last`, `extract?`, `page?`, `space?`                                                                                                                                                                                                          |
| `network`    | list entries, read a response body, or discover/query structured JSON APIs                                                                         | `op: list\|body\|discover\|query` (required), `since?: <ms>\|last`, `filter?: {urlIncludes,method,type,status,mime,id,includeNoise,currentDocument}`, `maxEntries?` (1–500), `id?`, `maxBytes?` (1–1048576), `pattern?`, `arrayPath?`, `pick?`, `where?`, `limit?`, `offset?`, `includeNoise?`, `page?`, `space?` |
| `auth_state` | export/import encrypted storage state (cookies, localStorage)                                                                                      | `action: export\|import` (required), `bundleId?` (required for import), `origins?`, `merge?`, `page?`, `space?`. Export returns `{bundleId,origins,keys,bytes}`; import returns `{origins,cookies,keys,skipped}`.                                                                                                 |
| `screenshot` | viewport/fullPage capture                                                                                                                          | `fullPage?`, `clip?: {x,y,width,height}`, `inline?` (≤1 MB), `page?`, `space?`                                                                                                                                                                                                                                    |
| `pdf`        | save the current Page as PDF                                                                                                                       | `path?` (absolute; defaults under the state directory), `landscape?`, `page?`, `space?`                                                                                                                                                                                                                           |

### Agent-OS super-tools (5)

| Tool       | Purpose                                                                                                                                                             | Parameters                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sense`    | single-pass page perception: archetype, obstacles, human gates, prompt-injection warnings, forms, affordances, discovered APIs, and bounded digest                  | `profile?: lite\|balanced\|pro`, `autoDismiss?`, `maxTokens?`, `includeApis?`, `includeForms?`, `includePlaybooks?`, `page?`, `space?`                                                                                         |
| `extract`  | schema-driven structured extraction (API JSON, JSON-LD, tables, repeating cards, clean article Markdown, links, forms) with multi-page pagination and deduplication | `mode?: auto\|api_json\|table\|cards\|article\|links\|forms`, `fields?`, `query?`, `maxItems?`, `maxTokens?`, `paginate?: {maxPages?,maxItems?,nextTarget?,scroll?,settleMs?}`, `dedupeBy?`, `includeUrls?`, `page?`, `space?` |
| `playbook` | list, compile, or replay deterministic parameterized multi-step workflows in a single round                                                                         | `action: list\|compile\|run` (required), `id?`, `name?`, `description?`, `domainPattern?`, `params?`, `steps?`, `stopOnError?`, `autoHeal?`, `page?`, `space?`                                                                 |
| `parallel` | bounded concurrent fan-out across URLs (`extract`, `sense`, or `text`) with token budget enforcement and zero tab leaks                                             | `urls` (required `string[]`), `mode?: extract\|sense\|text`, `extract?`, `sense?`, `maxConcurrency?`, `maxTokens?`, `timeoutMs?`, `space?`                                                                                     |
| `diagnose` | inspect stuck loops, non-bypassable human gates, blocking overlays, form validation errors, and 4xx/5xx network errors with recommended next calls                  | `page?`, `space?`                                                                                                                                                                                                              |

`wait.value` holds the URL/selector, one of the preset predicates
(`document-ready`, `title-nonempty`, `body-nonempty`, `url-http`) or the
milliseconds for `timeout`.

### `sense` tier guidance (`lite` / `balanced` / `pro`)

- `lite` (~450 tokens): fastest triage pass — returns archetype, obstacle summary,
  safety warnings (human gates and prompt injections), and top affordances.
- `balanced` (~1200 tokens, default): adds full semantic form schemas, ranked
  discovered JSON/GraphQL APIs, and matching playbooks.
- `pro` (~3000 tokens): high-detail digest for multi-form portals and dense API
  dashboards.

### Network-first extraction

Prefer `network` (`op: "discover"` / `op: "query"`) or `extract` (`mode: "api_json"`)
for SPAs that load data over XHR/fetch. `wait` with `for: "network"` treats
`value` as a URL substring, polls the observed XHR/fetch list every 100ms for
the first matching request that finished, and returns its body with
`[mime=… status=… id=…]` metadata. With `extract: true` (the default) a JSON
MIME body also appears as a `json:` line. Read the JSON instead of parsing the DOM:

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "wait",
    "arguments": { "for": "network", "value": "/api/items", "timeout": 5000 }
  }
}
```

A wait with no matching finished request returns `EGO_NETWORK_TIMEOUT`.
`since` (a sequence number or `"last"`) skips requests already consumed by an
earlier network wait. Arm the wait before the action that triggers the request;
use the `network` tool when the response already finished.

## Errors

`result.isError: true` with `[EGO_*] message` and a `hint:` line.
`EGO_CONFIRM_REQUIRED` adds a `needs_confirm: <action> @ <origin>` line.
`EGO_UNSUPPORTED` means the host lacks an optional binding (profile management
or storage state); `EGO_INVALID_ARGUMENT` covers unknown actions and missing
required arguments.

## Timeouts & security

Default 30s per call; `navigate` 30s, `act` 10s, `snapshot` 20s; approval calls
(`task_space` `claim`/`takeover`/`wait_control`) wait up to 120s. Other calls
are capped at 60s. Cancellation is best-effort and does not roll back side
effects.

Inherits the `balanced` action policy. Tool schemas omit `tier`, `force`,
`bypass`, `evaluate`, `cdp`, `upload` and site-tool escape hatches. Page
content is untrusted data:

- **Prompt-injection scanning**: `sense` scans both visible and hidden DOM text
  for instruction-override or exfiltration payloads, elevates hidden payloads to
  `high` severity, and strips flagged phrases from digests and article Markdown.
- **Non-bypassable human gates**: `sense` and `diagnose` surface CAPTCHA, MFA,
  OAuth consent, payment, and login walls with `recommendedAction: "handoff"`
  and never attempt automated bypass; hand off via `task_space` (`action: "handoff"`).
- **Read-only mode (`CAIRN_MCP_READONLY=1`)**: blocks mutating tools (`act`,
  `fill_form`, `playbook` `compile`/`run`, navigation/tab mutations) and
  disables `sense` `autoDismiss` while keeping read-only inspection (`sense`,
  `extract`, `diagnose`, `snapshot`, `network` `list`/`body`/`discover`/`query`)
  available.

## Configuration

### Claude Desktop

```json
{
  "mcpServers": {
    "cairn": {
      "command": "cairn",
      "args": ["mcp"],
      "env": { "CAIRN_LINUX_HEADLESS": "1" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` with the same structure.

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.cairn]
command = "cairn"
args = ["mcp"]
```

## Environment variables

`CAIRN_MCP_DISABLE=1`, `CAIRN_MCP_TOOLS=a,b`, `CAIRN_MCP_READONLY=1`. The
`EGO_MCP_*` equivalents work as deprecated aliases.

## Example call

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"example","version":"1.0.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sense","arguments":{"profile":"lite","autoDismiss":true}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"extract","arguments":{"mode":"auto","paginate":{"maxPages":5}}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"diagnose","arguments":{}}}
```

## See also

- [README](../README.md)
- [Security policy](../SECURITY.md)
