# RFC: Cairn Browser v2.4.0 Autonomous Supply-Chain Governor (Auto-Update, Security Audit & License-Isolated External Backends)

- **Version**: `v2.4.0`
- **Date**: `2026-12-10`
- **Branch**: `feat/v2.4-autonomous-supply-chain-governor`
- **Status**: `VERIFIED` (2026-12-10: `core-backends` 40/40, `core-supply-chain` + `core-cli-mcp` 61/61 offline suites, `core-auth-handoff` 80/80 shell + 9/9 UI + 8/8 host, live CLI `supply-chain audit|doctor` 26/26 PASS, `typecheck` & `style:check` green, 0 new runtime npm deps, independently verified by read-only `verifier-v24`)

## 1. Problem Statement & Goals

Cairn Browser v2.3.0 delivered the 5-layer offline **Skill Governor** (`package/cairn/src/skill-governor/`) and official plugin catalog (`plugins/marketplace.json`), but left three supply-chain & ecosystem automation gaps:
1. **Hardcoded External CLI Probing**: `plugins/cairn-3d-studio/src/external-cli.mjs` hardcodes `CAIRN_3D_FORMA_BIN` and `["forma", "forma-cli"]`. When upstream `wrong-nebula/forma` renamed to `wrong-nebula/sculta`, Cairn could not auto-detect `sculta` / `sculta-cli` or track upstream repository renames.
2. **No Unified Security Audit Gate for Skills, Plugins & External Tools**: While Blender has an 8-IOC supply-chain guard (`blender-bridge.mjs`), third-party `SKILL.md` bundles, marketplace plugins, and external CLI tools lack unified fail-closed static auditing (bidi/zero-width Unicode spoofing, prompt-injection directives, shell-pipe exfiltration, credential harvesting, `shell: true` / `eval` / `postinstall` abuse, copyleft contamination in MIT packages, and SHA-256 lockfile verification).
3. **No Safe Staged Auto-Update & Rollback Pipeline**: External plugins, skills, and user-scoped CLI tools lack an offline-testable upstream drift/rename tracker, quarantine-before-swap update state machine, and atomic rollback mechanism.

## 2. Frozen Architectural Contracts

### 2.1 Declarative External Tool & Backend Registry (`plugins/backends.json`)

Single source of truth for external tools consumed by both `plugins/cairn-3d-studio/src/external-cli.mjs` and `package/cairn/src/supply-chain/`.

- `schemaVersion`: `1`
- Canonical entries (`backends.<id>`):
  1. `sculta` (`displayName: "Sculta (formerly Forma)"`, `upstreamRepo: "wrong-nebula/sculta"`, `previousRepos: ["wrong-nebula/forma"]`, `aliases: ["sculta", "sculta-cli", "forma", "forma-cli"]`, `envVar: "CAIRN_3D_SCULTA_BIN"`, `legacyEnvVars: ["CAIRN_3D_FORMA_BIN"]`, `license: "GPL-3.0-or-later"`, `isolationMode: "process-isolated-cli"`, `managementScope: "user-managed"`)
  2. `blender` (`upstreamRepo: "blender/blender"`, `aliases: ["blender"]`, `envVar: "CAIRN_3D_BLENDER_BIN"`, `license: "GPL-3.0-or-later"`, `isolationMode: "process-isolated-cli"`, `managementScope: "externally-managed"`)
  3. `tela` (`upstreamRepo: "sfumato-ai/tela"`, `aliases: ["tela"]`, `envVar: "CAIRN_H3_TELA_BIN"`, `license: "Apache-2.0"`, `isolationMode: "process-isolated-cli"`, `managementScope: "user-managed"`)
  4. `hyperframes` (`upstreamRepo: "heygen-com/hyperframes"`, `aliases: ["hyperframes"]`, `envVar: "CAIRN_VIDEO_HYPERFRAMES_BIN"`, `license: "MIT"`, `isolationMode: "process-isolated-cli"`, `managementScope: "user-managed"`)
  5. `ffmpeg` (`upstreamRepo: "FFmpeg/FFmpeg"`, `aliases: ["ffmpeg"]`, `envVar: "CAIRN_VIDEO_FFMPEG_BIN"`, `license: "LGPL-2.1-or-later"`, `isolationMode: "process-isolated-cli"`, `managementScope: "externally-managed"`)
- **Backward Compatibility Seam**:
  - `probeBackends()` resolves `sculta` using `CAIRN_3D_SCULTA_BIN` -> `CAIRN_3D_FORMA_BIN` -> `PATH` (`sculta`, `sculta-cli`, `forma`, `forma-cli`), and exposes `backends.forma` as a compatibility alias (`aliasOf: "sculta"`).
  - `runExternalBackend({ backend: "forma", ... })` transparently routes to `sculta` while returning `resolvedBackend: "sculta"` and preserving existing fallback behavior.
- **License-Isolation Invariant (Fail-Closed)**:
  - Any backend or plugin with copyleft SPDX (`GPL-*`, `AGPL-*`, `LGPL-*`, `SSPL-*`, `CC-BY-SA-*`) MUST use `isolationMode: "process-isolated-cli"` or `"mcp-stdio"`. Declaring `"builtin-mit"` or importing GPL code in-process throws `CAIRN_LICENSE_ISOLATION_VIOLATION` (`BLOCK`).

### 2.2 Autonomous Security Auditor (`package/cairn/src/supply-chain/auditor.ts`)

Zero runtime npm dependencies (`node:fs`, `node:path`, `node:crypto`). Deterministic verdict lattice: `BLOCK` > `QUARANTINE` > `WARN` > `PASS`.

1. **Skills (`SKILL.md`, `references/**`, `scripts/**`)**:
   - Zero-width (`U+200B..U+200D`, `U+FEFF`) & bidi override (`U+202A..U+202E`, `U+2066..U+2069`) codepoints -> `BLOCK` (`SKILL_UNICODE_SPOOF`).
   - Prompt injection / directive hijack (`ignore (all )?previous instructions`, `<system>`, `[INST]`, hidden HTML comments with shell/tool commands) -> `QUARANTINE` / `BLOCK` (`SKILL_PROMPT_INJECTION`).
   - Shell exfiltration & credential harvesting (`curl ... | bash`, `wget ... | sh`, `nc -e`, `/dev/tcp/`, reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/cairn` tokens) -> `BLOCK` (`SKILL_EXFIL_OR_CREDENTIAL_HARVEST`).
   - Symlink escape outside skill root -> `QUARANTINE` (`SYMLINK_ESCAPE`); world-writable executable (`mode & 0o002 !== 0`) -> `QUARANTINE` (`WORLD_WRITABLE_ARTIFACT`).
2. **Plugins (`plugins/marketplace.json`, `plugins/*/package.json`, `plugins/*/src/**`)**:
   - Unpinned lifecycle scripts (`preinstall`, `install`, `postinstall`, `prepare`) -> `QUARANTINE` (`UNPINNED_LIFECYCLE_SCRIPT`).
   - Dangerous execution sinks (`shell: true`, `exec(`, `execSync(`, `eval(`, `new Function(`) -> `BLOCK` (`DANGEROUS_CODE_EXEC`), while explicitly permitting safe `execFile` / `execFileSync` with `shell: false`.
   - Copyleft dependency contamination in MIT plugins -> `BLOCK` (`CAIRN_LICENSE_ISOLATION_VIOLATION`).
3. **External Tools (`plugins/backends.json`, local PATH binaries, Blender addons)**:
   - Reuses Blender 8-IOC denylist + general typosquatting/malicious-repo IOC denylist (`IOC_DENYLIST_MATCH` -> `BLOCK`).
   - Fails closed on Blender addon scan truncation (`SCAN_TRUNCATED` -> `BLOCK`).
   - Verifies resolved binaries are non-world-writable and match SHA-256 lockfile entries when pinned (`DIGEST_MISMATCH` -> `BLOCK`).

### 2.3 Lockfile & Staged Auto-Update Engine (`lockfile.ts`, `updater.ts`)

- **Lockfile (`cairn-supply-chain.lock.json`)**:
  - `{ schemaVersion: 1, policyTier, updatedAt, entries: Record<string, LockEntry> }`
  - `LockEntry`: `{ kind: "backend" | "plugin" | "skill", id, upstreamRepo, ownerId?, previousRepos: string[], version, sha256, license, isolationMode, managementScope?, lastAuditedAt, verdict, snapshotDir? }`
  - Corrupt or tampered JSON fails closed (`CAIRN_LOCKFILE_CORRUPT`).
- **Pluggable Offline-Testable Transport**:
  - `checkUpstreamUpdates({ lockfile, backends, plugins, skills, fetchImpl, now })` accepts an injectable `fetchImpl` so 100% of unit/integration tests run offline with zero sockets.
  - Detects HTTP `301`/`302` redirects or GitHub `full_name !== upstreamRepo` -> emits `RENAMED_UPSTREAM` (e.g., `wrong-nebula/forma` -> `wrong-nebula/sculta`).
  - **Rename Trust Policy**: Pins `ownerId`; in `auto-patch-safe`, upstream renames are held at `PENDING_RENAME_APPROVAL`; only `auto-all-verified` with matching `ownerId` + `verdict === "PASS"` + verified SHA-256 can auto-reconcile a rename.
- **Fail-Closed Staged State Machine (`applyStagedUpdate`, `rollbackUpdate`)**:
  - Target directories live strictly in user-writable XDG overlays (`$XDG_CONFIG_HOME/cairn/{plugins,skills}`, `$XDG_DATA_HOME/cairn/bin`, `$XDG_STATE_HOME/cairn/supply-chain/rollback`) — never mutates `/usr/lib` or `/usr/bin` (`externally-managed` tools emit audit + upgrade hints only).
  - Stages: `FETCH_STAGE (0o700)` -> `AUDIT_STAGE` -> `VERIFY_SHA256 (timingSafeEqual)` -> `SNAPSHOT_AND_SWAP (POSIX rename)` -> `ROLLBACK` on post-swap failure.
  - Policy tiers: `"manual"` | `"audit-only"` (default) | `"auto-patch-safe"` | `"auto-all-verified"`.

### 2.4 Skill Governor Pre-Injection Gate, CLI & Offline MCP

- **Skill Governor (`package/cairn/src/skill-governor/`)**:
  - `SkillGovernanceMeta` gains optional `requiresBackends?: string[]` (parsed from frontmatter `requires_backends` / `requiresBackends`).
  - `AuditCode` adds `"SUPPLY_CHAIN_BLOCKED" | "SUPPLY_CHAIN_QUARANTINED" | "MISSING_REQUIRED_BACKEND"`.
  - `OmittedReason` adds `"supply_chain_blocked" | "supply_chain_quarantined" | "backend_unavailable"`.
  - `compileSkillBundle` & `auditSkills` invoke the supply-chain auditor before selecting skills: any skill with `BLOCK` or `QUARANTINE` is **never** injected (even if explicitly requested via `--skill`).
- **CLI (`cairn supply-chain ...`)**:
  - `cairn supply-chain audit [--root <dir>]... [--backends <path>] [--lockfile <path>] [--fail-on-warn] [--json]`
  - `cairn supply-chain check-updates [--lockfile <path>] [--backends <path>] [--json]`
  - `cairn supply-chain update [<id>] [--apply] [--rollback] [--policy <tier>] [--lockfile <path>] [--json]`
  - `cairn supply-chain doctor [--backends <path>] [--lockfile <path>] [--json]`
  - `cairn supply-chain lock [--verify] [--lockfile <path>] [--json]`
- **Offline MCP Tools (4 new tools -> 24 total)**:
  - `supply_chain_audit` (read-only)
  - `supply_chain_check_updates` (read-only)
  - `supply_chain_apply_update` (mutation, blocked when `EGO_MCP_READONLY === "1"` / `CAIRN_MCP_READONLY === "1"`)
  - `supply_chain_doctor` (read-only)

## 3. Quantitative Redlines & Verification Matrix

| Gate | Quantitative Threshold | Verification Command |
| :--- | :--- | :--- |
| Zero New Runtime Deps | `0` new `dependencies` across `package/cairn` and `plugins/*` | `package.json` diff check |
| Offline Determinism | 100% pass with `http_proxy=http://127.0.0.1:9` | All unit & integration tests |
| 3D Studio Backend Parity | `sculta`/`sculta-cli`/`forma`/`forma-cli` + GPL isolation + 8-IOC tests 100% PASS | `node --test plugins/cairn-3d-studio/test/*.test.mjs` |
| Supply-Chain Security Coverage | Bidi Unicode, prompt injection, `curl\|bash`, `~/.ssh`, `shell:true`, GPL violation, SHA-256 mismatch, `forma->sculta` rename + rollback 100% PASS | `npm --prefix package/cairn test` |
| TypeScript & Format Hygiene | `tsc --noEmit` + `prettier --check` + `unslop_scan.py` = 0 errors | `npm --prefix package/cairn run typecheck && style:check` |

## 4. Verification Status Table

| Module | Status | Evidence |
| :--- | :--- | :--- |
| `plugins/backends.json` + `external-cli.mjs` + `marketplace.json` | `UNVERIFIED` | Pending Wave 1 (`core-backends`) |
| `package/cairn/src/supply-chain/{types,lockfile,auditor,updater}.ts` | `UNVERIFIED` | Pending Wave 1 (`core-supply-chain`) |
| `skill-governor` Gate + `supply-chain/{cli,mcp}.ts` + `run.ts` + `mcp/*` | `UNVERIFIED` | Pending Wave 2 (`core-cli-mcp`) |
| Full Node 22 Suite + `unslop_scan.py` + `cairn supply-chain doctor --json` | `UNVERIFIED` | Pending `verifier-core` |
