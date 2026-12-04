# Cairn ExternalProc Wire Protocol (`cairn-ext-v1`)

`ExternalProcEngine` provides an out-of-process browser kernel adapter (`engineKind: "external-proc"`) communicating over newline-delimited JSON (NDJSON). Isolating third-party or copyleft browser runtimes in a separate OS process acts as a clean license and security boundary: Cairn only exchanges serializable semantic commands and `PortableSessionBundle` payloads over IPC.

## 1. Transports & Framing

Two transports are supported by `ExternalProcTransport`:

1. **`stdio` mode**:
   - Cairn spawns `command` with `args`, `cwd`, and a sanitized environment (`stdio: ["pipe", "pipe", "pipe"]`).
   - Requests are written to child `stdin`; responses are read from child `stdout`. `stderr` is captured (tail up to 4 KiB) for diagnostics only and must never carry protocol frames.
2. **`unix` domain socket mode**:
   - Cairn either spawns `command` (e.g. `--socket <unix_path>`) or connects directly to a pre-bound `socketPath`.
   - Requests and responses flow bidirectionally over the AF_UNIX stream socket.

### Framing & Limits

- **Line-delimited JSON**: Every message is a single UTF-8 JSON object terminated by `\n` (`\r\n` tolerated on read; empty lines ignored).
- **Maximum line size**: `maxLineBytes` defaults to `8 MiB` (`8 * 1024 * 1024` bytes). Exceeding this limit triggers `LINE_TOO_LARGE` and aborts the transport.
- **Timeouts & Restarts**:
  - `startupTimeoutMs`: `10000` ms default (`hello` handshake and Unix socket bind wait).
  - `rpcTimeoutMs`: `15000` ms default per RPC call.
  - `maxRestarts`: `2` default automatic session restarts after unexpected process/socket termination (`MAX_RESTARTS_EXCEEDED` thereafter).

## 2. Wire Envelope

### Request

```json
{
  "id": 1,
  "method": "navigate",
  "params": {
    "contextId": "ext-ctx-1",
    "pageId": "ext-page-1",
    "url": "https://example.com"
  }
}
```

- `id`: Monotonic positive integer assigned by the Cairn host.
- `method`: String RPC method name.
- `params`: JSON object (defaults to `{}`).

### Response

Success:

```json
{
  "id": 1,
  "ok": true,
  "result": {
    "url": "https://example.com",
    "status": 200,
    "title": "Example",
    "epoch": 1,
    "elapsedMs": 12
  }
}
```

Error:

```json
{
  "id": 1,
  "ok": false,
  "error": {
    "code": "PAGE_NOT_FOUND",
    "message": "Page not found: ext-page-99"
  }
}
```

## 3. Method Contracts

### Required Methods

| Method          | Params                                                                          | Result Contract                                                                                               |
| --------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `hello`         | `{ protocol: "cairn-ext-v1", client: "cairn" }`                                 | `{ protocol: "cairn-ext-v1", engine?: "external-proc", displayName?, capabilities?, pid? }`                   |
| `healthCheck`   | `{}`                                                                            | `{ ok: boolean, detail?: string, estimatedMemoryMb?: number }`                                                |
| `createContext` | `{ name: string, options?: CreateContextOptions }`                              | `{ contextId: string }`                                                                                       |
| `closeContext`  | `{ contextId: string }`                                                         | `{ closed?: boolean }`                                                                                        |
| `newPage`       | `{ contextId: string, url?: string }`                                           | `{ pageId: string, url?: string, title?: string }`                                                            |
| `closePage`     | `{ contextId: string, pageId: string }`                                         | `{ closed?: boolean }`                                                                                        |
| `navigate`      | `{ contextId: string, pageId: string, url: string, opts?: EngineNavigateOpts }` | `EngineNavigateResult` (`{ url, status, title, epoch, elapsedMs, headers? }`)                                 |
| `snapshot`      | `{ contextId: string, pageId: string, opts?: EngineSnapshotOptions }`           | `EngineSnapshotResult` (`{ epoch, url, title, text, nodes, delta?, taintFlags, elapsedMs, estimatedTokens }`) |
| `act`           | `{ contextId: string, pageId: string, cmd: SemanticActionCommand }`             | `EngineActionOutcome` (`{ ok, url, epoch, detail?, elapsedMs }`)                                              |
| `dehydrate`     | `{ contextId: string, pageId: string }`                                         | `PortableSessionBundle` (`schemaVersion: "1.0"`, `cookies`, `storage`, `ephemeralDomDraft`, `taintManifest`)  |
| `hydrate`       | `{ contextId: string, pageId: string, bundle: PortableSessionBundle }`          | `{ ok?: boolean, hydrated?: boolean }`                                                                        |

### Optional Methods (Graceful `METHOD_NOT_FOUND` Degradation)

If an external engine does not implement an optional method, it must reply with `error.code = "METHOD_NOT_FOUND"` (or `"-32601"`). `ExternalProcEngine` degrades gracefully as follows:

| Method              | Params                                    | Result Contract                                                   | Host Fallback on `METHOD_NOT_FOUND`                            |
| ------------------- | ----------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------- |
| `url`               | `{ contextId, pageId }`                   | `{ url: string }` or `string`                                     | Cached URL from `navigate`/`snapshot`/`dehydrate`              |
| `title`             | `{ contextId, pageId }`                   | `{ title: string }` or `string`                                   | Cached title                                                   |
| `evaluate`          | `{ contextId, pageId, expression, arg? }` | `{ value: unknown }` or direct value                              | Returns `undefined`                                            |
| `network`           | `{ contextId, pageId, opts? }`            | `{ entries: EngineNetworkEntry[] }`                               | Returns `{ entries: [] }`                                      |
| `responseBody`      | `{ contextId, pageId, id, opts? }`        | `{ id, mime?, status?, body?, text?, json?, bytes?, truncated? }` | Returns `{ id, bytes: 0, truncated: false }`                   |
| `inspectEscalation` | `{ contextId, pageId }`                   | `EscalationSentinelResult`                                        | Returns `{ shouldEscalate: false, confidence: 0, ... }`        |
| `fork`              | `{ contextId, pageId }`                   | `{ pageId: string, url?, title? }`                                | Falls back to `dehydrate()` + `context.importBundle()`         |
| `dispose`           | `{}`                                      | `{ disposed?: boolean }`                                          | Proceeds directly to stream/socket close & `SIGTERM`/`SIGKILL` |

## 4. Error Codes

| Code                                   | Origin | Meaning                                                                              |
| -------------------------------------- | ------ | ------------------------------------------------------------------------------------ |
| `METHOD_NOT_FOUND` / `-32601`          | Server | Optional or unknown method; triggers graceful fallback for optional methods          |
| `PROTOCOL_MISMATCH`                    | Host   | Server `hello.protocol` !== `"cairn-ext-v1"`                                         |
| `INVALID_JSON` / `PROTOCOL_ERROR`      | Either | Malformed JSON or non-NDJSON output on protocol stream                               |
| `LINE_TOO_LARGE`                       | Host   | Inbound or outbound NDJSON frame exceeded `maxLineBytes`                             |
| `RPC_TIMEOUT`                          | Host   | No response within `rpcTimeoutMs`                                                    |
| `STARTUP_TIMEOUT`                      | Host   | Socket or `hello` handshake did not complete within `startupTimeoutMs`               |
| `PROCESS_EXITED` / `TRANSPORT_CLOSED`  | Host   | Child exited or stream/socket closed while RPCs were in flight (rejects immediately) |
| `MAX_RESTARTS_EXCEEDED`                | Host   | Unexpected disconnect recovery exceeded `maxRestarts`                                |
| `ENGINE_DISPOSED`                      | Host   | `dispose()` was called on `ExternalProcEngine`                                       |
| `CONTEXT_NOT_FOUND` / `PAGE_NOT_FOUND` | Server | Referenced context or page ID does not exist                                         |

## 5. Security & Environment Isolation

- **Sanitized Environment Allowlist**: `buildIsolatedEnv()` in `ExternalProcEngine` strips parent environment variables (credentials, API keys, host tokens) and forwards **only**:
  - `PATH`, `LANG`, `TZ`, `NODE_ENV`, `TMPDIR` (if set)
  - `CAIRN_EXT_PROTOCOL="cairn-ext-v1"`
  - Explicit key-value pairs declared in `transport.env`
- **Process Lifecycle & Anti-Zombie Tracking**: All spawned child processes are registered in a process-level tracker with a host `exit` `SIGKILL` cleanup hook. `dispose()` sends RPC `dispose`, closes streams/sockets, sends `SIGTERM`, and escalates to `SIGKILL` after `350ms` if still alive.
- **Socket Hygiene**: Unix socket daemons must unlink any stale socket path on startup and clean up the socket file on `SIGTERM`/`SIGINT`/`dispose`.
- **State Boundary**: Session migration across engines happens strictly via schema-checked `PortableSessionBundle` (`dehydrate`/`hydrate`), never shared memory or host credentials.

## 6. Reference Template & Self-Check

- Reference server: `package/cairn/scripts/external-proc-template.mjs` (zero external dependencies; supports `--stdio` and `--socket <unix_path>`).
- Automated self-check:

```bash
cd package/cairn
npm run external-proc:check
# or directly after build:
node scripts/external-proc-selfcheck.mjs
```

The self-check verifies both `stdio` and `--socket` transports end-to-end, validates that parent environment secrets never leak to the child process, and asserts zero zombie PIDs and zero leftover socket files after `dispose()`.
