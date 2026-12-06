# RFC: Cairn v1.5.0 — Zero-Trust Agent Credentials, Egress Defense & Tier 0 PQC TLS Probe

- **Version:** `1.5.0`
- **Date:** `2026-12-06`
- **Branch:** `feat/v1.5-zero-trust-security` (base: `181cc7b`, `v1.4.0`)
- **Status:** `VERIFIED (Local — Pending Authorized Release Push)`
- **Co-Design:** Antigravity Coordinator + AGY Gemini Bridge (`4 Carbon`, `High`) — 2-round Red vs Blue adversarial debate (`architecture_20261206_012105_4d959c`, `architecture_20261206_012651_d9c638`) + Stage 2 contract freeze (`architecture_20261206_071111_10a941`)

---

## 1. Goal & Non-Negotiable Constraints

Cairn v1.4.0 established Tier 0/1/2 adaptive routing speed (`2.674 ms` Tier 0 cold p50, `1.184 ms` warm p50, `88.5 MB` RSS) and single-task Chromium memory leadership (`1,844.33 MB`). Version `1.5.0` hardens the **agent credential boundary** and **tainted network egress surface**, ships a **zero-dependency Tier 0 post-quantum TLS 1.3 handshake probe**, and captures an honest **live public-web routing baseline**:

1. **Runtime dependency budget:** `package/cairn/package.json` `dependencies` MUST stay strictly equal to `1` (`{ "acorn": "^8.16.0" }`). No third-party/WASM PQC libraries, no native C++/Rust addons.
2. **Tier 0 hot-path latency gate:** Zero child-process spawns on Tier 0 navigation; key-provider memoization overhead `<= 0.05 ms` on repeated lookups; Tier 0 cold p50 `<= 2.75 ms`, warm p50 `<= 1.25 ms`.
3. **Backward compatibility:** Existing `AES-256-GCM` store schema (`Store = { version: 1, entries: Record<string, { iv, tag, data }> }`, `AAD = "${service}.${field}"`), `{{cred:service.field}}` syntax, and all `1331` existing tests MUST keep passing with zero breaking changes.
4. **Honest fail-closed semantics:** Invalid inputs/origins/credentials return `null` / `false` / `"deny"` (or throw without leaking secret values). Live probes distinguish `pass`, `skip` (e.g., `server_classical_only`, `proxy_unreachable`, `mitm_proxy_detected`), and `fail` honestly.

---

## 2. Stage 1 Empirical Findings & Blind-Spot Resolutions

Direct source forensics (`package/cairn/src/`) and live runtime verification established:

- **Env precedence (`src/env-compat.ts:28-57`):** Repository convention is **`CAIRN_*` overrides `EGO_*`** (`env.CAIRN_X ?? env.EGO_X`). Direct SDK callers bypassing CLI `applyCairnEnvAliases()` previously ignored `CAIRN_*` inside `credential-store.ts`.
- **Existing primitives to reuse (Subtract-First):**
  - `src/security/credential-store.ts` (`448` lines) already has `findSecretTool`, `fromSecretTool`, `.credkey` (`0o600`), atomic `credentials.enc` writes, and `AES-256-GCM`.
  - `src/security/action-policy.ts` (`277` lines) already has pure `decideAction`, `tainted?: boolean`, `parseCredentialRef` (`{{cred:service.field}}`), `redactCredentialRefs`, and `escalateForTaint`. Note: `escalateForTaint` currently has **0 production callers** (`src/linux/host.ts:3090-3103` inlined cross-origin checking).
  - `src/security/audit.ts` (`366` lines) already has `redactPath`, `redactEntry`, and internal `redactString` (does not yet redact credential refs or encoded active secrets).
  - `src/linux/launcher.ts:343-349` already emits `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, **but only inside `if (antiDetect)`**, and omits `--enforce-webrtc-ip-permission-check`.
- **Node `22.23.5` / OpenSSL `3.5.9` PQC TLS empirical probe (`2026-12-06`):**
  - `crypto.generateKeyPairSync("ml-kem-768")` and `("ml-dsa-65")` are unsupported in Node `22.23.5` (throws invalid key type).
  - `tls.DEFAULT_ECDH_CURVE === "auto"` **already negotiates `X25519MLKEM768` over TLS 1.3** against `pq.cloudflareresearch.com` (`traceKex: "X25519MLKEM768"`, `TLS_AES_256_GCM_SHA384`).
  - **Quirk discovered:** `TLSSocket.getEphemeralKeyInfo()` returns `{}` (empty object) for hybrid `X25519MLKEM768` in Node `22.23.5`, whereas classical `X25519` returns `{ type: "ECDH", name: "X25519", size: 253 }`.
  - **Verified detection strategy:** Probe (1) default `ecdhCurve: "auto"`, (2) **strict single-group `ecdhCurve: "X25519MLKEM768"`** (provable cryptographic handshake with zero classical fallback!), and (3) classical `X25519` baseline to classify `server_classical_only` accurately without requiring `/cdn-cgi/trace`. Optional `trace` check adds corroborating `kex=` when configured.

### Resolution of Stage 2 Blind-Spot Questions (`4 Carbon High`)

1. **Local proxy `127.0.0.1:7890` MITM check:** Verified pure L4 HTTP `CONNECT` pass-through (`CONNECT -> 200`, peer cert `issuer.CN === "WE1"`, `authorized === true`, zero MITM). Probe still records `issuerCN`, `authorized`, and `mitmDetected` generically.
2. **Single-segment `cred://alias` normalization:** `parseCredentialRef` accepts `cred://service.field` (split at last `.`, matching `{{cred:service.field}}`) **and** single-segment `cred://alias` normalized to `{ service: alias, field: "default" }`, while strictly rejecting `@` (userinfo), `:` (port), `/` (path), `?` (query), `#` (fragment), leading/trailing `.`, `..`, or `> 64`-char parts. `{{cred:...}}` rules stay unchanged (strictly 2 segments).
3. **Headless Linux `DBUS_SESSION_BUS_ADDRESS` fast-skip:** When `keychain === "auto"` on `linux` and `DBUS_SESSION_BUS_ADDRESS` is unset/empty and no explicit `secretToolBin` is injected, skip spawning `secret-tool` for master-key lookup immediately (`0 ms`). When `secretToolBin` is explicitly injected (e.g., unit tests) or `keychain === "require"`, invoke it and honor `require` fail-closed semantics.

---

## 3. Frozen Contracts & Slices

### Slice A — Master Key Hardening & Once-Cached OS Keychain (`credential-store.ts`)

- **Env fallback (`CAIRN_*` preferred over `EGO_*`):**
  - `CAIRN_CREDENTIAL_DIR` -> `EGO_CREDENTIAL_DIR`
  - `CAIRN_CREDENTIAL_KEY` -> `EGO_CREDENTIAL_KEY`
  - `CAIRN_CRED_<SERVICE>_<FIELD>` -> `EGO_CRED_<SERVICE>_<FIELD>` (keep exported `credentialEnvName` returning `EGO_CRED_...` for backward compat; add lookup helper checking `CAIRN_CRED_...` first)
  - `CAIRN_CREDENTIAL_KEYCHAIN` -> `EGO_CREDENTIAL_KEYCHAIN` (`"auto" | "require" | "off"`, default `"auto"`; unknown values fail closed to `"require"`? Wait: unknown values in `opts.keychain` throw `TypeError`; unknown env strings default to `"off"` or `"auto"` — freeze: `"auto" | "require" | "off"`, invalid env value returns fail-closed `null` on read / throws on write via `parseKeychainMode`).
- **Types (additive, backward-compatible):**
  ```ts
  export type CredentialSource = "env" | "secret-tool" | "keychain" | "file";
  export type KeychainMode = "auto" | "require" | "off";
  export type CredentialStoreOptions = {
    env?: NodeJS.ProcessEnv;
    stateDir?: string;
    secretToolBin?: string | null;
    secretToolTimeoutMs?: number;
    securityBin?: string | null; // macOS /usr/bin/security override (injectable for tests)
    keychain?: KeychainMode;     // default: env CAIRN_/EGO_CREDENTIAL_KEYCHAIN or "auto"
    platform?: NodeJS.Platform;  // optional test seam, default process.platform
  };
  export function clearCredentialKeyCache(): void;
  ```
- **Once-cached master-key memoization:**
  - Module-level `Map<string, Promise<Buffer | null>>` keyed by `(dir, platform, keychainMode, secretToolBinKey, securityBinKey, hasDbus, envKeySha256)`.
  - Evict rejected/transient `null`? Cache resolved `Buffer` (and `null` when key missing during `loadKey`? Cache invalidation on `setCredential` when a new key is generated/stored, plus bounded map size `<= 64` entries).
  - Never expose raw key buffers directly (or never mutate cached `Buffer`).
  - Linux master-key lookup/store reuses `secret-tool` (`service cairn-master field credkey`, read fallback `service ego-lite-master field credkey`).
  - macOS master-key lookup/store uses `/usr/bin/security` (`find-generic-password -s cairn-master -a credkey -w`, fallback `-s ego-lite-master`, store `add-generic-password -U -s cairn-master -a credkey -w ...` — **note: pass secret carefully and never log/include argv in errors!** On macOS test/mock, support `securityBin` override with `timeout` + `SIGKILL` + `maxBuffer: 64 KiB`).
  - `keychain: "off"` skips OS keychain for master key (uses env key or `.credkey`).
  - `keychain: "auto"` skips Linux `secret-tool` if `!env.DBUS_SESSION_BUS_ADDRESS && opts.secretToolBin === undefined`; falls back to `.credkey` (`0o600`) when OS keychain is unavailable/empty/locked/times out.
  - `keychain: "require"` requires an OS keychain master key when `CAIRN_CREDENTIAL_KEY`/`EGO_CREDENTIAL_KEY` is unset: if unavailable/missing/locked/timeout, `resolveCredential` returns `null` (fail closed), and `setCredential` throws without creating or writing `.credkey`.
  - Keep per-credential `fromSecretTool(service, field)` resolution intact when `keychain !== "off"` and `secretToolBin !== null` (preserve all existing `credential-store.test.mjs` behavior).

### Slice B — `cred://` Handles, Same-Origin Form/Frame Validation & Multi-Encoding Redaction (`action-policy.ts`, `audit.ts`)

- **Extend `parseCredentialRef(value: unknown): CredentialRef | null`** (`action-policy.ts`):
  - Keep existing `{{cred:service.field}}` exact parsing unchanged.
  - Add `cred://service.field` (split at last `.`, both parts match `CRED_PART` `1..64` chars, reject leading/trailing `.`, `..`, `@`, `:`, `/`, `?`, `#`, whitespace) and `cred://alias` (no `.`, matches `CRED_PART` `1..64` chars -> `{ service: alias, field: "default" }`).
- **Extend `redactCredentialRefs(text: string): string`** (`action-policy.ts`):
  - Replace `{{cred:...}}` -> `{{cred:***}}` AND `cred://[A-Za-z0-9._-]+` -> `cred://***`.
- **Add pure origin/form validation (`action-policy.ts`, zero edits to `storage-state.ts`):**
  ```ts
  export type FormOriginInput = {
    pageUrl: string;
    frameUrl?: string;
    formAction?: string;
    submitterFormAction?: string;
    allowedOrigins?: readonly string[];
  };
  export type FormOriginDecision = {
    allowed: boolean;
    pageOrigin: string | null;
    targetOrigin: string | null;
    reason: string;
  };
  export function normalizeHttpOrigin(input: unknown): string | null;
  export function validateFormSubmitOrigin(input: FormOriginInput): FormOriginDecision;
  ```
  - Only `http:` / `https:` origins allowed (rejects `javascript:`, `data:`, `blob:`, `file:`, `about:`, invalid URLs, empty strings). Uses `new URL(...).origin` so punycode IDNs (`xn--...`), default ports, uppercase hosts, and userinfo (`https://app.example@evil.example` -> `https://evil.example`) are canonicalized and never spoofed.
  - If `frameUrl` is provided, its normalized origin MUST equal `pageOrigin` (and be in `allowedOrigins` if provided); mismatch denies (`"cross_frame_origin_mismatch"`).
  - Resolve effective action URL in order: `submitterFormAction` (non-empty trimmed) ?? `formAction` (non-empty trimmed) ?? `pageUrl`, via `new URL(raw, pageUrl)`. Note: `formaction` attribute overrides `<form action>` per HTML Living Standard; protocol-relative `//evil.example/x` resolves against `pageUrl` scheme to `https://evil.example` and is denied (`"form_action_origin_mismatch"`).
  - If `allowedOrigins` is provided, fail closed when empty (`"origin_not_allowlisted"`) or when normalized `targetOrigin` / `pageOrigin` is not in the normalized set.
- **Add multi-encoding secret redaction (`action-policy.ts` + wired into `audit.ts`):**
  ```ts
  export type EgressEncoding = "raw" | "url" | "double-url" | "base64" | "base64url" | "hex";
  export const MIN_SECRET_REDACT_BYTES = 8;
  export function findEncodedSecret(
    text: string,
    secrets: readonly string[],
  ): { encoding: EgressEncoding } | null;
  export function redactSecretValues(
    text: string,
    secrets: readonly string[],
    replacement?: string,
  ): string;
  ```
  - Ignore secrets whose UTF-8 byte length `< 8` (avoids false positives on `"1"`, `"true"`, `"test"`).
  - Match encodings (case-insensitive for `%XX` and hex):
    - `raw`: verbatim secret
    - `url`: `encodeURIComponent(secret)` AND single-pass decoded text contains `secret` (handles full-byte `%XX` encoding such as `%73%33...` and `+` as space)
    - `double-url`: double-pass `decodeURIComponent` contains `secret` (catches `%2573%2533...` and `encodeURIComponent(encodeURIComponent(secret))`)
    - `base64`: standard padded AND unpadded (`=` stripped)
    - `base64url`: RFC 4648 §5 (`+`->`-`, `/`->`_`, unpadded and padded)
    - `hex`: lowercase/uppercase UTF-8 hex
  - In `src/security/audit.ts`:
    - Call `redactCredentialRefs` inside `redactString` so `{{cred:...}}` and `cred://...` never reach `audit.jsonl`.
    - Add optional `activeSecrets?: readonly string[]` parameter (third optional arg, default `undefined`) on `redactEntry(entry, home?, activeSecrets?)` and `AuditLog` options (`getActiveSecrets?: () => readonly string[]`) that invokes `redactSecretValues` on string fields before truncation (keeping existing 1- and 2-arg call sites 100% compatible).

### Slice C — L1/L2 Egress Defense & Default-On WebRTC UDP Protection (`action-policy.ts`, `launcher.ts`)

- **L1 Egress Payload Inspector (`action-policy.ts`):**
  ```ts
  export type EgressInspectInput = {
    url: string;
    method?: string;
    headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
    body?: string;
    secrets?: readonly string[];
    canaries?: readonly string[];
  };
  export type EgressDecision = {
    decision: Decision;
    reason: string;
    matchedEncoding?: EgressEncoding;
    matchedLocation?: "url" | "header" | "body";
  };
  export function inspectEgressPayload(input: EgressInspectInput): EgressDecision;
  ```
  - Scans `url`, every header value, and `body` using `findEncodedSecret` over `secrets` and `canaries` (note: canaries also require `>= 8` UTF-8 bytes).
  - Any match returns `{ decision: "deny", reason: "egress_secret_leak", matchedEncoding, matchedLocation }` (never echoes the secret value!).
  - Clean payloads return `{ decision: "allow", reason: "egress_clean" }`.
- **L2 Tainted Dual Capability Gate (`action-policy.ts`):**
  - Add optional `allowTaintedEgress?: boolean` to `PolicyRule` (and preserve it in `parsePolicyFile` when boolean).
  - Add helper `isGraphQLMutation(input: { method?: string; url?: string; body?: string }): boolean` detecting:
    - `POST`/`GET` requests with GraphQL `mutation` operation (JSON `{ "query": "mutation ..." }`, raw `application/graphql` body, or `GET ?query=mutation...`), stripping leading whitespace and `# ...` GraphQL comments (case-sensitive GraphQL keyword `mutation` followed by whitespace, `{`, `(`, or name — avoids false-positive matching inside query words like `"commutation"`).
  - Extend `escalateForTaint` (100% backward-compatible with existing 4-field signature!):
    ```ts
    export function escalateForTaint(input: {
      action: ActionClass;
      fromOrigin: string;
      toOrigin: string;
      tainted: boolean;
      tier?: PolicyTier;
      method?: string;
      url?: string;
      body?: string;
      hasPayload?: boolean;
      allowlistOrigins?: readonly string[];
      allowTaintedEgress?: boolean;
    }): Decision;
    ```
    - If `!tainted` -> `"allow"`.
    - If `allowTaintedEgress === true` -> `"allow"`.
    - If `tier === "open"` -> `"allow"` (only when `tier` is explicitly `"open"`; default remains `"balanced"`).
    - **Existing rule (preserved):** `action` in `navigate | submit | upload` and `fromOrigin !== toOrigin` -> `tier === "strict" ? "deny" : "confirm"`.
    - **Gate 1 (off-allowlist payload egress):** When `allowlistOrigins` is provided, normalized `toOrigin` is NOT in normalized `allowlistOrigins`, and request carries payload/query/body (`hasPayload === true`, non-empty `body`, or non-empty URL search query) -> `tier === "strict" ? "deny" : "confirm"`.
    - **Gate 2 (same-origin mutating writes / writeback defense):** When `method` (uppercased) is in `POST | PUT | PATCH | DELETE` **or** `isGraphQLMutation({ method, url, body })` is true -> `tier === "strict" ? "deny" : "confirm"` (even when `fromOrigin === toOrigin`!).
    - Allowlisted / same-origin read-only `GET`/`HEAD`/`OPTIONS` with no GraphQL `mutation` (e.g., OAuth callback `GET https://app.example/oauth/callback?code=abc&state=xyz`) -> `"allow"`.
- **Default-on WebRTC non-proxied UDP defense (`src/linux/launcher.ts`):**
  - Move `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` **out of** `if (antiDetect)` and pair it with `--enforce-webrtc-ip-permission-check`.
  - Both flags are emitted **unconditionally by default** (whether `antiDetect` is `true` or `false`), unless explicitly opted out via:
    - `env.CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP === "1"` or `env.EGO_WEBRTC_ALLOW_NON_PROXIED_UDP === "1"` (with `CAIRN_*` overriding `EGO_*`: if `CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP === "0"`, keep flags enabled even if `EGO_* === "1"`!).

### Slice D — Tier 0 Zero-Dependency PQC TLS Probe (`scripts/bench/pqc-tls-probe.mjs`)

- Pure Node `node:tls` + `node:http` + `node:net` ESM script (zero external deps, zero host paths in JSON output).
- Supports flags: `--target <url>` (repeatable; default `https://pq.cloudflareresearch.com`), `--proxy <http://host:port>` (optional; falls back to `CAIRN_PROBE_PROXY` / `HTTPS_PROXY` if set, with `--direct` override), `--timeout-ms <n>` (default `5000`), `--trace` (optional `/cdn-cgi/trace` `kex=` corroboration), `--out <path>` (optional JSON write).
- Probes each target with:
  1. `auto` (`ecdhCurve: "auto"`): captures `tlsVersion`, `cipher`, `ephemeralKeyInfo`, `issuerCN`, `authorized`, `handshakeMs`.
  2. `strictPqc` (`ecdhCurve: "X25519MLKEM768"`): verifies end-to-end TLS 1.3 handshake with ONLY `X25519MLKEM768` offered (no classical fallback).
  3. `classical` (`ecdhCurve: "X25519"`): run only if `strictPqc` fails, to separate `server_classical_only` from unreachable/MITM/cert failures.
- Emits deterministic schema (`schemaVersion: 1`, `timestamp`, `runtime: { node, openssl, defaultEcdhCurve, mlKemKeygenSupported }`, `proxy: { configured, mode, mitmDetected }`, `targets: [...]`, `summary: { pass, skip, fail }`).
- **Status semantics:**
  - `pass`: `tlsVersion === "TLSv1.3"` AND (`ephemeralKeyInfo.name` includes `MLKEM` OR `strictPqc.ok === true` OR `traceKex` includes `MLKEM`). Reports `evidence` (`"ephemeral-key-info" | "strict-group-handshake" | "trace-kex"`).
  - `skip`: `server_classical_only` (`strictPqc` handshake rejected while `X25519` succeeded), `proxy_unreachable` (refused/timeout connecting to proxy), `network_unreachable` (DNS/TCP timeout in offline envs), or `mitm_proxy_detected` (`!authorized` with self-signed/local-CA issuer error).
  - `fail`: local OpenSSL fails to recognize `X25519MLKEM768` config or non-MITM TLS error on direct connection.
- Note: **never** write absolute user home paths or proxy credentials into JSON output (redact `username:password` from proxy metadata).

### Post-Merge Minimal Runtime Wiring (Coordinator)

- `package/cairn/src/linux/host.ts` (`requireAction`, lines `3090-3103`): delegate inline cross-origin taint check to `escalateForTaint(...)` (closing the 0-caller gap).
- `package/cairn/src/page-model.ts` (`resolveCredentialInput`, lines `851-867`): check `CAIRN_CREDENTIAL_REFS` (`!== "0"` before `EGO_CREDENTIAL_REFS`), optionally accept origin/form validation context without breaking existing callers (`cred://...` works automatically through `parseCredentialRef`).
- `package/cairn/package.json`: add `"bench:pqc": "node scripts/bench/pqc-tls-probe.mjs"` (keep `dependencies` strictly `["acorn"]`).

---

## 4. Parallel Swarm File Ownership (Disjoint, Isolated Git Worktrees)

Because the parent conversation workspace is not a git repo, each write worker runs in a dedicated git worktree created off `feat/v1.5-zero-trust-security`:

| Worker | Model | Worktree / Branch | Exclusive Files |
| :--- | :--- | :--- | :--- |
| `core-cred` | `gemini-4-hydrogen-high` | `/tmp/cairn-v15-cred` (`swarm/v1.5/core-cred`) | `src/security/credential-store.ts`, `src/security/credential-store.test.mjs` |
| `core-policy` | `gemini-4-hydrogen-high` | `/tmp/cairn-v15-policy` (`swarm/v1.5/core-policy`) | `src/security/action-policy.ts`, `src/security/action-policy.test.mjs`, `src/security/audit.ts`, `src/security/audit.test.mjs`, `src/linux/launcher.ts`, `src/linux/launcher.test.mjs` |
| `core-probe` | `gemini-4-hydrogen-high` | `/tmp/cairn-v15-probe` (`swarm/v1.5/core-probe`) | `scripts/bench/pqc-tls-probe.mjs`, `scripts/bench/pqc-tls-probe.test.mjs` |
| `verifier-core` | `gemini-4-hydrogen-high` | read-only (`inherit`) | Verification only (zero edits) |
| `monitor` | `gemini-4-hydrogen-high` | read-only (`inherit`) | Stall detection (`swarm_monitor`) |

All paths above are relative to `package/cairn/`. **Zero file overlap across workers.**

---

## 5. Mandatory Red-Team Test Matrix & Verification Gates

1. `formaction` attribute override (`<form action="https://app.example/login">` + `submitterFormAction="https://evil.example/hook"`) -> denied.
2. Relative (`/login` -> allowed) and protocol-relative (`//evil.example/x` -> denied) action URLs.
3. Cross-frame origin mismatch (`frameUrl="https://ads.example"` inside `pageUrl="https://app.example"`) -> denied.
4. Userinfo (`https://app.example@evil.example`), subdomain (`https://app.example.evil.example`), and punycode IDN (`https://xn--pp-8kc.example` / Cyrillic `а`) spoofing -> denied.
5. `cred://service.field` and `cred://alias` parsing + rejection of userinfo/path/query/fragment/`..`/oversize parts + redaction in `redactCredentialRefs` and `audit.ts`.
6. Multi-encoding secret leak & redaction: raw, single URL-encoded (including `%XX` full-hex & `+`), double URL-encoded (`%2573...`), Base64 padded & unpadded, RFC 4648 §5 Base64url (`-`/`_`, padded & unpadded), Hex lower & upper; `< 8`-byte secrets ignored.
7. Same-origin mutating writeback under taint: `POST`/`PUT`/`PATCH`/`DELETE` and GraphQL `mutation` (both `POST` JSON with `# comment` and `GET ?query=mutation...`) -> `confirm` (`balanced`) / `deny` (`strict`).
8. Off-allowlist outbound request with query/body under taint -> `confirm` (`balanced`) / `deny` (`strict`), bypassed only with `allowTaintedEgress: true`.
9. Allowlisted / same-origin OAuth `GET https://app.example/oauth/callback?code=abc&state=xyz` (no secret leak, non-mutation) -> `allow` (no false positive).
10. WebRTC default-on flags: emitted when `antiDetect` is `false` (`EGO_CHROME_ANTI_DETECT=0`), omitted when `CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP=1` (and `CAIRN_...=0` overrides `EGO_...=1`).
11. Keychain caching & cold-start failure: mock binary invoked **once** across repeated `resolveCredential` calls (process cache hit = 0 extra forks); Linux `auto` without `DBUS_SESSION_BUS_ADDRESS` skips spawn; `auto` falls back to `.credkey`; `require` fails closed (`null` on read, throws on write without creating `.credkey`); macOS `securityBin` mock tested; `CAIRN_*` overrides `EGO_*`; legacy v1 `AES-256-GCM` ciphertext decrypts identically.
12. PQC TLS probe unit tests: `pass` via `ephemeralKeyInfo`, `pass` via `strict-group-handshake` when `getEphemeralKeyInfo()` is `{}` (Node 22.23 quirk), `skip` on `server_classical_only` / `proxy_unreachable` / `mitm_proxy_detected`, `fail` on invalid local curve, zero credential/home-path leakage in JSON.

### Quantitative Gates & Timeout Circuit Breakers

- Runtime `dependencies`: strictly `["acorn"]` (count `=== 1`).
- `npm run build && npm run style:check && npm test`: exit `0`, `0` fail, `0` skip, total tests `> 1331`.
- Never run Prettier on `package/cairn/assets/home.html`.
- Local commands strictly bounded `<= 60s` (`live-web-bench.mjs` bounded with `--max-urls` / `--timeout-ms`).
- `unslop_scan.py --range` run on every worker branch before waking `@verifier-core`.
- Independent Red-Team blind diff audit via `mcp_agy-gemini-bridge_bridge_run` (`4 Carbon`, `High`, `task_type="blind-audit"`, `preset="wish-audit"`).

---

## 6. Anti-Scope & Rollback

- **Explicitly deferred / rejected:** WASM or third-party PQC libraries; custom cryptography; OS kernel sandboxes (`bwrap`/`Seatbelt`/`AppContainer` -> v1.6.0); generic Canvas/WebGL human anti-fingerprinting; hijacking user's default full Chrome Profile (dedicated SSO Profile -> v1.6.0); native `ml-kem-768` envelope encryption (`v2.0.0` once Node LTS adds keygen API); edits to `storage-state.ts` or `policy.ts`.
- **Rollback switches:** `CAIRN_CREDENTIAL_KEYCHAIN=off`, `CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP=1`, `CAIRN_CREDENTIAL_REFS=0`, `CAIRN_ACTION_POLICY=0`, or `git revert` per isolated atomic merge commit on `feat/v1.5-zero-trust-security`.

---

## 7. Verification Status (Verified 2026-12-06)

- **State:** `VERIFIED (Local — Pending Authorized Release Push)`
- **Runtime Dependencies:** strictly `1` (`{ "acorn": "^8.16.0" }`).
- **Warm Key-Cache Overhead (isolated 200 paired interleaved ops):** median `kc - env = -0.0015 ms` (`p10 = -0.0213 ms`, `p90 = +0.0248 ms`, strictly `1` keychain fork on cold prime and `0` extra forks across `200` warm reads; beats `<= 0.05 ms` gate). Warm full file decrypt + cached key throughput: `0.1105 ms/op` (`1,000` ops in `110.49 ms`).
- **Tier 0 Local Baseline (`engine-bench.mjs` `/ssr-docs`, 20 iters):** `meanMs = 2.58 ms` (`totalElapsedMs = 100.61 ms`, RSS `71.53 -> 95.11 MB`).
- **Live PQC TLS Probe Artifact (`package/cairn/scripts/bench/artifacts/pqc-tls-probe-latest.json`, `2,658 B`, zero host paths):** Node `22.23.5` / OpenSSL `3.5.9` via `http://127.0.0.1:7890` (`http-connect-tunnel`, `mitmDetected: false`, `mlKemKeygenSupported: false`): **`3 pass` / `2 skip` / `0 fail`** — `pq.cloudflareresearch.com` (`491.83 ms`), `cloudflare.com` (`237.797 ms`), `example.com` (`495.978 ms`) all `pass` `X25519MLKEM768` (`evidence: "strict-group-handshake"`, `traceKex: "X25519MLKEM768"`, `TLS_AES_256_GCM_SHA384`); `github.com` (`442.325 ms`) and `en.wikipedia.org` (`386.62 ms`) honestly `skip` (`server_classical_only`, `X25519`).
- **Bounded Live Public-Web Smoke (6 URLs, direct Tier-0 `fast-http`, `timeout=5000 ms`, preserved original 32-URL `live-web-latest.json` untouched):** preflight `2/2 ok` (`example.com` `683.33 ms`, `iana.org` `1,205.43 ms`); **`3/6 ok`** (`example` `228.67 ms`, `rfc-editor-9110` `2,590.72 ms` / `6,490` nodes, `iana-reserved` `181.75 ms` / `125` nodes); `3/6 network_error` (`wikipedia-web-browser`, `hacker-news`, `lobsters` — direct `fetch()` without proxy in local network). Zero host paths in JSON output.
- **Full Test Suite:** `npm run style:check && npm test` (incl. `build`, `check:skill-translation`, `typecheck`, `assets.test.mjs` version lockstep) — `1,366 / 1,366 PASS` (`0` fail, `0` skip; `+35` new tests over v1.4.0's `1,331`).
- **Independent Swarm Verifier (`verifier-v15`, `gemini-4-hydrogen-high`):** `VERIFIED` across all 3 isolated slices (`#284`, `#287`), post-merge wiring (`#290`), and P1/P2 audit delta fixes (`#296`). `unslop_scan.py`: `0` findings on every range.
- **Carbon High Blind Audit (`4 Carbon`, `High`):**
  - Round 1 (`blind_audit_20261206_073728_2cbecb`): **`BLOCK`** — identified 3 P1 bypasses (`Base64 k=1,2` alignment shift & `%`-encoded Base64; GraphQL `mutation#c`/comma/leading-fragment/`form-urlencoded`; `escalateForTaint` strict cross-origin `download` & unconditional off-allowlist path exfil) + 2 P2 items (`KEY_CACHE` permanent `null` + coarse D-Bus key; optional `<base href>` `baseUrl`). All fixed in `3da0be9` and `d6ad9e3` (note: `credentialEnvName` `.`/`-`/`_` mapping kept unchanged for backward compat).
  - Round 2 delta sign-off (`blind_audit_20261206_074701_333273`): **`APPROVE`** — all previous P1/P2 items **CLOSED**, **None** new P0/P1 bugs.
- **Honest Deferred Gaps (v1.6.0 / v2.0.0):**
  1. CDP network/socket-layer wiring of `inspectEgressPayload` for WebRTC data channels, DNS/prefetch hints, and service workers.
  2. Live browser-side `<base href>` DOM mutation tracking and `fetch`/`sendBeacon` form-equivalent hooks.
  3. V8 immutable string heap zeroization, Windows keychain backend, OS-level `bwrap`/`Seatbelt` sandboxes (`v1.6.0`), and native `ml-kem-768` envelope encryption (`v2.0.0`).
