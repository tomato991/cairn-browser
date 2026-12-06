# RFC: Cairn v1.6.0 — Elastic Multi-Profile Spaces, Zero-Plaintext Teleport, Cross-Agent Router & Epoch-Bound Refs

- **Status:** `DESIGN_READY` (UNVERIFIED — Implementation Pending)
- **Target Version:** `1.6.0`
- **Date:** `2026-12-06`
- **Branch:** `feat/v1.6-spaces-teleport-router` (branched off `personal/main` `3b8fb22`, `v1.5.0`)
- **Co-Design Partners:** AGY Coordinator + `4 Carbon (High)` (`architecture_20261206_083729_70591c`)
- **Methodology:** Poteto Mode (`Plan-Stack-Verify`, `<=3`-file Micro-PR slices, `unslop_scan.py` 0-token gate, Red-Team blind diff audit)

---

## 1. Motivation & Problem Statement

Comparative analysis of real-world multi-agent desktop workflows (`Ego-Lite + trycua/cua + agent-desktop-router`) against Cairn `v1.5.0` exposed four high-leverage gaps that can be closed cleanly without violating Cairn's single-dependency (`acorn`) architecture:

1. **Hard `tabs: 8` ceiling & single hardcoded profile**: `LinuxTaskSpaces.listProfiles()` (`src/linux/task-spaces.ts:51-57`) hardcodes a single `"Default"` entry, and `normalizeQuota()` (`src/linux/task-spaces.ts:287-308`) hard-caps `tabs: 8` regardless of available Linux PSS memory headroom, blocking multi-profile × multi-space parallel fan-out and automatic Space spillover.
2. **2FA / Logged-in Session Onboarding Friction**: Users need to bring already-authenticated web sessions into isolated Agent Spaces without handing plaintext passwords to LLMs or hijacking their primary desktop browser profile. Cairn already has AES-256-GCM `StorageStateBundleStore` (`src/linux/cookies.ts`), but lacks a user-facing origin-locked, confirmation-gated `cairn teleport` workflow — and `normalizeCookieBundle()` (`src/linux/cookies.ts:109,113`) skips domain filtering for `__Host-` cookies after clearing `domain = ""`.
3. **Host-Side Cross-Agent Routing & Private-Surface Guard**: Cairn enforces web-side zero-trust policies (`action-policy.ts`, `host.ts`), but lacks a zero-dependency cross-agent installer (`Claude Code`, `Codex`, `Antigravity`), 3-tier routing (`CLI/API -> Cairn Web -> External CUA Desktop`), and fail-closed `PreToolUse` guard blocking private messengers/vaults while exempting work tools (`WeCom`, `WeRead`, `Official Accounts`).
4. **Ref Drift Across Async Navigations / Origin Transitions**: `PageRefRegistry` tracks `documentId`, but lacks a monotonic `snapshotEpoch` counter and canonical `origin` binding on `StoredRef` / `stale-heal.ts`, leaving room for stale ref replay or cross-origin healing edge cases.

---

## 2. Hard Invariants & Backward Compatibility

- **Runtime `dependencies` in `package/cairn/package.json`:** strictly `1` (`{ "acorn": "^8.16.0" }`). Zero new npm dependencies, zero Python/Rust/Swift sidecars, zero VM hypervisors, zero native desktop GUI drivers.
- **Zero edits to `plugins/cairn/`** (preserves 38/38 pure-Skill isolation tests).
- **Zero breakage to existing contracts:**
  - `normalizeQuota()` 1-arg default MUST remain `tabs: 8` (`task-spaces-quota.test.mjs`, `phase24a-e2e.mjs`).
  - `listProfiles().profiles[0].id === "Default"` (`linux-smoke.mjs`).
  - `RefMap.get()` object shape stays unchanged when epoch/origin metadata is not requested (`page-ref-registry.test.mjs:97-104`).
  - Legacy persisted `PageRefState` without `snapshotEpoch`/`origin` validates cleanly (`page-ledger.ts`).
  - `DOCTOR_CHECK_NAMES.length === 19` in `src/linux/doctor.ts` remains untouched.
  - Never run Prettier on `package/cairn/assets/home.html`.

---

## 3. Slice-by-Slice Technical Design (`<= 3` Files per Slice)

### Slice 1 (`core-spaces`) — Multi-Profile Discovery, PSS Elastic Tab Quota & Spillover Matrix

- **Exclusive files:** `package/cairn/src/linux/task-spaces.ts`, `package/cairn/src/linux/task-spaces-quota.test.mjs`, `package/cairn/src/linux/task-spaces.test.mjs`
- **Contracts:**
  1. **Backward-compatible `normalizeQuota(input?, opts?)`**:
     - Calling `normalizeQuota(input)` without `opts` keeps identical `caps.tabs = 8` behavior.
     - Optional second parameter `opts?: { maxTabsCap?: number }` allows an authoritative host cap up to `ELASTIC_MAX_TABS_CEILING = 24` (clamped `[1, 24]`).
  2. **PSS-Driven Elastic Tab Limit (`resolveElasticTabLimit`)**:
     ```ts
     export const ELASTIC_MAX_TABS_CEILING = 24;
     export type ElasticTabDecision = {
       effectiveMaxTabs: number;
       baseMaxTabs: number;
       memoryRatio: number | null;
       band: "healthy" | "warm" | "pressure";
       shouldSpillover: boolean;
       shouldReclaim: boolean;
     };
     export function resolveElasticTabLimit(
       quota: { tabs: number; memoryBytes: number },
       memoryUsageBytes: number | null,
       opts?: { elasticMaxTabs?: number; currentTabs?: number },
     ): ElasticTabDecision;
     ```
     - `elasticCap = clamp(opts?.elasticMaxTabs ?? 16, quota.tabs, 24)`.
     - If `memoryUsageBytes === null` or `memoryRatio < 0.65` -> `band: "healthy"`, `effectiveMaxTabs: elasticCap`.
     - If `0.65 <= memoryRatio < 0.85` -> `band: "warm"`, `effectiveMaxTabs: Math.max(quota.tabs, Math.min(elasticCap, 12))`.
     - If `memoryRatio >= 0.85` -> `band: "pressure"`, `effectiveMaxTabs: quota.tabs`, `shouldReclaim: true`.
     - `shouldSpillover = (opts?.currentTabs ?? 0) >= effectiveMaxTabs` (or `band === "pressure"` when `currentTabs >= quota.tabs`).
  3. **Multi-Profile Discovery & Fan-Out Matrix**:
     - `discoverProfiles(env?: NodeJS.ProcessEnv): Promise<{ profiles: Array<{ id: string; name: string; isDefault: boolean; kind: "default" | "profile"; createdAt?: number }> }>`: ALWAYS puts `{ id: "Default", name: "Isolated Linux sessions", isDefault: true, kind: "default" }` at index `0`, then appends valid disk profiles from `listProfileDirs(env)` (skipping any duplicate `"Default"`/`"default"`).
     - `planProfileSpaceMatrix(input: { profiles: readonly string[]; spacesPerProfile: number; maxTotalSpaces?: number; tabsPerSpace?: number })`: pure deterministic planner returning `{ slots: Array<{ profileId: string; spaceName: string; slotIndex: number; isolation: "shared" | "profile"; quota: ReturnType<typeof normalizeQuota> }>; totalSpaces: number; truncated: boolean }` (validates bounds, deduplicates profiles, hard-caps `maxTotalSpaces` default `32`, max `64`).
     - `planTabSpillover(spaces: readonly { id: number; profileId: string; tabCount: number; effectiveMaxTabs: number }[], targetSpaceId: number)`: returns `{ action: "reuse" | "spillover_existing" | "spillover_new"; spaceId?: number; reason: string }`.

### Slice 2 (`core-teleport`) — Zero-Plaintext Encrypted `cairn teleport` & `__Host-` Filter Fix

- **Exclusive files:** `package/cairn/src/teleport.ts`, `package/cairn/src/teleport.test.mjs`, `package/cairn/src/linux/cookies.ts`
- **Contracts:**
  1. **Fix `__Host-` Cross-Origin Filter Gap (`src/linux/cookies.ts`)**:
     - In `normalizeCookieBundle(input, domains, nowSeconds)`, when `domains.length > 0`, capture the cookie's source host (`raw.domain` OR hostname from `raw.url` / `raw.origin`) **before** clearing `domain = ""` for `__Host-` cookies, and enforce `domainAllowed(sourceHost, domains)` (rejecting `__Host-` cookies that have no matching host when `domains` filtering is active!).
  2. **Zero-Plaintext `cairn teleport` (`src/teleport.ts`)**:
     - Exports `parseTeleportArgs`, `filterCookiesForOrigins`, `teleportExport`, `teleportImport`, `teleportInspect`, `teleportRevoke`, and `runTeleportCli(opts)`.
     - **Origin validation**: every `--origin` is canonicalized via `originKey()` (`https://...`, or `http://localhost` / `http://127.0.0.1` / `http://[::1]` only for loopback dev); non-loopback plain `http://`, wildcards, paths, userinfo, and forbidden schemes are rejected fail-closed (`TELEPORT_INVALID_ORIGIN`).
     - **Approval gate**: mutating actions (`export`, `import`, `revoke`) require explicit `--yes` OR injected/interactive `confirm()` returning `true`; non-interactive invocation without `--yes` fails closed (`TELEPORT_CONFIRMATION_REQUIRED`, exit code `2`).
     - **Encrypted storage**: reuses `StorageStateBundleStore(stateDir)` (AES-256-GCM + `0o600` file mode + AAD binding) and `validateStorageState` / `filterStorageState` / `redactStorageStateForAudit`.
     - **Zero secret leakage**: CLI text output, `--json` receipts, and error messages NEVER contain cookie values or storage item values — only `{ ok, action, bundleId, origins, cookieCount, storageKeyCount, bytes, sha256 }`.

### Slice 3 (`core-router`) — Cross-Agent 3-Tier Router & Fail-Closed Private-Surface Guard

- **Exclusive files:** `package/cairn/src/router.ts`, `package/cairn/src/router.test.mjs`
- **Contracts:**
  1. **Default Protected Surfaces (`defaultBlockedSurfaces()`)**:
     - Blocks private messengers (`WeChat`/`微信`, `iMessage`, `WhatsApp`, `Telegram`, `Signal`), credential vaults (`1Password`, `Bitwarden`, `Keychain Access`/`钥匙串访问`, `KeePassXC`, `Seahorse`), OS notification surfaces (`blockNotificationCenter: true`), and private web origins (`web.wechat.com`, `wx.qq.com`, `web.whatsapp.com`, `web.telegram.org`, `*.1password.com`, `vault.bitwarden.com`).
     - Exempts work surfaces (`WeCom`/`企业微信`/`com.tencent.WeWorkMac`/`work.weixin.qq.com`, `WeChat Official Accounts`/`微信公众号`/`mp.weixin.qq.com`, `WeRead`/`微信读书`/`com.tencent.weread`).
  2. **Fail-Closed Guard (`evaluateRouterGuard(input, configOrRawJson)`)**:
     - Malformed/invalid config JSON -> `{ decision: "deny", tier: "blocked", reason: "invalid_config" }` (fail-closed!).
     - Compound-term exemption precedence: strips/checks `allowedTerms` & `allowedBundles` before matching `blockedPatterns` so `"企业微信"` or `"mp.weixin.qq.com"` is allowed while `"微信"` or `"web.wechat.com"` is denied — EXCEPT if the same input ALSO targets a non-exempt blocked surface (mixed-target attack -> `"deny"`!).
     - Anti-bypass checks on shell commands: blocks `$VAR` / `${VAR}` / `$(...)` / backticks, `xargs`, `batch`, and script-wrapping (`bash -c`, `sh -c`, `python -c`, `node -e`) around guarded desktop automation tools (`agent-desktop`, `cua-driver`, `lcu`).
     - No blind frontmost fallback: rejects unscoped desktop `snapshot`/`screenshot`/`find`/`press`/`click`/`focus-window` calls missing explicit `--app`, `--window-id`, or `@snapshot:...` ref.
  3. **3-Tier Task Escalation (`routeTaskTier(input)`)**:
     - `blocked` (Layer 0 private surface) > `tier1_cli_api` (local files/git/API/CLI) > `tier2_cairn_web` (HTTP/HTTPS URLs, DOM, SPA, login web flows) > `tier3_cua_desktop` (native desktop GUI apps like video editors, iPhone Mirroring, OS dialogs).
  4. **CLI (`runRouterCli`)**:
     - `cairn router install [--agents auto|claude|codex|antigravity] [--home <dir>] [--config-dir <dir>] [--dry-run] [--json]`: idempotently writes `blocked-surfaces.json` (`0o600`) and managed marker blocks (`<!-- cairn-router:start -->` ... `<!-- cairn-router:end -->`) without touching untouched user settings; never mutates `plugins/cairn/`.
     - `cairn router doctor [--home <dir>] [--config-dir <dir>] [--json] [--strict]`: validates config JSON schema, file permissions, agent hook installation, Cairn binary, and optional `cua-driver` presence.
     - `cairn router guard [--tool <name>] [--cmd <str>] [--url <url>] [--app <app>] [--bundle <id>] [--config <path>] [--json]`: returns JSON decision (`exit 0` on allow, `exit 2` on deny).

### Slice 4 (`core-epoch`) — Monotonic `snapshot_epoch` & Origin-Bound Ref Anti-Drift

- **Exclusive files:** `package/cairn/src/page-ref-registry.ts`, `package/cairn/src/linux/stale-heal.ts`, `package/cairn/src/page-ref-registry.test.mjs`
- **Contracts:**
  1. **Backward-Compatible `PageRefState` & `StoredRef` (`src/page-ref-registry.ts`)**:
     - Optional `snapshotEpoch?: number` on `PageRefState` (monotonic `>= 0`; legacy ledgers without it remain valid).
     - Optional `snapshotEpoch?: number` and `origin?: string` on `SnapshotRef` & `StoredRef`.
     - Widen `staleReason` in `validatePageRefState()` to `undefined | "restarted" | "origin_changed"`.
     - `#register()` increments `state.snapshotEpoch = (state.snapshotEpoch ?? 0) + 1`, stamps `snapshotEpoch: state.snapshotEpoch` and normalized `origin` (when provided) on every registered `StoredRef`.
     - `currentEpoch(targetId): number` and `getRefMeta(targetId, refId)` expose epoch & origin metadata **without altering `RefMap.get()`'s 6-key shape** (preserving `page-ref-registry.test.mjs:97-104`).
     - `invalidateChangedOrigins(targetId, origins: Map<string, string>): boolean`: invalidates any active ref whose stored `origin` differs from the current frame origin (setting `active = false`, `staleReason = "origin_changed"`).
     - `parseEpochRef(input: string): { refId: string; expectedEpoch?: number } | null`: parses `@e<epoch>:<ref>` / `e<epoch>:<ref>` as well as legacy `@<ref>` / `ref=<ref>` / `<ref>`.
     - `verifyRefEpochAndOrigin(meta, currentEpoch, currentOrigin?, expectedEpoch?)`: returns `{ ok: true }` or `{ ok: false, reason: "epoch_mismatch" | "origin_changed" | "inactive" }`.
  2. **Origin-Safe Healing (`src/linux/stale-heal.ts`)**:
     - Extend `HealRefEntry` / `HealCandidateRef` with optional `origin?: string`.
     - In `matchHealCandidates(target, candidates)`, filter out any candidate whose `origin` differs from `target.origin` (when both are non-empty) so a stale ref can NEVER heal across origins!

### Post-Merge Minimal Runtime Wiring (Coordinator)

- `package/cairn/src/run.ts`: register `cairn teleport` and `cairn router` subcommands + update `HELP` / `USAGE`.
- `package/cairn/src/linux/host.ts`: wire `CAIRN_PROFILE_ISOLATION ?? EGO_PROFILE_ISOLATION` + `CAIRN_ELASTIC_TABS === "1"` (`resolveElasticTabLimit` inside `enforceQuota("tabs")`).
- `package/cairn/src/page-model.ts`: extract frame `origins` from existing `Page.getFrameTree` response (0 extra CDP calls), stamp `ref.origin` during `#snapshotPage()`, call `invalidateChangedOrigins()` in `#refMapForAction()`, and pass `origin` into `#healStaleRef()`.

---

## 4. Swarm File Ownership & Verification Gates

| Worker | Model | Worktree / Branch | Exclusive Files (`<= 3`) |
| :--- | :--- | :--- | :--- |
| `core-spaces` | `gemini-4-hydrogen-high` | `/tmp/cairn-v16-spaces` (`swarm/v1.6/core-spaces`) | `src/linux/task-spaces.ts`, `src/linux/task-spaces-quota.test.mjs`, `src/linux/task-spaces.test.mjs` |
| `core-teleport` | `gemini-4-hydrogen-high` | `/tmp/cairn-v16-teleport` (`swarm/v1.6/core-teleport`) | `src/teleport.ts`, `src/teleport.test.mjs`, `src/linux/cookies.ts` |
| `core-router` | `gemini-4-hydrogen-high` | `/tmp/cairn-v16-router` (`swarm/v1.6/core-router`) | `src/router.ts`, `src/router.test.mjs` |
| `core-epoch` | `gemini-4-hydrogen-high` | `/tmp/cairn-v16-epoch` (`swarm/v1.6/core-epoch`) | `src/page-ref-registry.ts`, `src/linux/stale-heal.ts`, `src/page-ref-registry.test.mjs` |
| `verifier-v16-a` | `gemini-4-hydrogen-high` | read-only (`inherit`) | Verifies `core-spaces` + `core-teleport` |
| `verifier-v16-b` | `gemini-4-hydrogen-high` | read-only (`inherit`) | Verifies `core-router` + `core-epoch` + final integration |
| `monitor-v16` | `gemini-4-hydrogen-high` | read-only (`inherit`) | Stall detection (`swarm_monitor`) |

- **Quantitative Gates**:
  - Runtime `dependencies === ["acorn"]` (`count === 1`).
  - `npm run style:check && npm test` -> `0` fail, `0` skip (`> 1,366` tests).
  - `plugins/cairn` `npm test` -> `38/38 PASS`.
  - `unslop_scan.py --range` -> `0` findings on every worker branch before waking verifiers.
  - Independent `4 Carbon (High)` Red-Team blind diff audit -> `APPROVE`.

---

## 5. Anti-Scope & Rollback

- **Anti-Scope:** No VM/container hypervisors (`Lume`/`gVisor`), no OS native GUI key/mouse drivers, no vision perception weights (`OmniParser`/`CUA-S1`), no Python/Rust/Swift runtime sidecars, no edits to `plugins/cairn/`.
- **Rollback switches:** `CAIRN_ELASTIC_TABS=0`, `CAIRN_PROFILE_ISOLATION=0`, or per-slice atomic `git revert`.

---

## 6. Verification Status

- **State:** `DESIGN_READY` (UNVERIFIED — awaiting Stage 3 implementation, Stage 4 independent verification & `4 Carbon High` blind audit)
