# Cairn Browser Supply-Chain Governor

The Cairn Browser v2.4.0 Autonomous Supply-Chain Governor protects skills, plugins, and external CLI backends with fail-closed static auditing, deterministic SHA-256 lockfiles, staged XDG overlay updates, atomic rollback, and license-isolation enforcement.

## Architecture Overview

1. **Declarative Backend Registry (`plugins/backends.json`)**:
   - Canonical entries for `sculta` (formerly `forma`), `blender`, `tela`, `hyperframes`, and `ffmpeg`.
   - Backward compatibility: `CAIRN_3D_FORMA_BIN` and binary names `forma` / `forma-cli` resolve cleanly to `sculta`, and `forma` is exposed as a compatibility alias (`aliasOf: "sculta"`).
   - **License-Isolation Invariant**: Copyleft backends (`GPL-*`, `AGPL-*`, `LGPL-*`, `SSPL-*`, `CC-BY-SA-*`) must run under `process-isolated-cli` or `mcp-stdio` (`execFile` with `shell: false` and minimal env). Declaring `builtin-mit` fails closed with `CAIRN_LICENSE_ISOLATION_VIOLATION`.

2. **Fail-Closed Static Security Auditor (`package/cairn/src/supply-chain/auditor.ts`)**:
   - Verdict lattice: `BLOCK > QUARANTINE > WARN > PASS`.
   - **Skills**: Detects zero-width/bidi/tag Unicode spoofing (`SKILL_UNICODE_SPOOF`), prompt injection directives (`SKILL_PROMPT_INJECTION`), shell-pipe exfiltration and credential harvesting (`SKILL_EXFIL_OR_CREDENTIAL_HARVEST`), symlink escapes (`SYMLINK_ESCAPE`), and world-writable files (`WORLD_WRITABLE_ARTIFACT`).
   - **Plugins**: Quarantines lifecycle scripts (`UNPINNED_LIFECYCLE_SCRIPT`), blocks dangerous execution sinks (`shell: true`, `exec()`, `execSync()`, `eval()`, `new Function()`, `vm.runInNewContext()`), and enforces MIT/copyleft isolation while permitting `execFile` with `shell: false`.
   - **External Tools & Blender Addons**: Enforces the Blender 8-IOC and global IOC denylists, fails closed on scan truncation (`SCAN_TRUNCATED`), and verifies SHA-256 digests against the lockfile.

3. **Skill Governor Pre-Injection Gate (`package/cairn/src/skill-governor/`)**:
   - During `scanSkills()`, `auditSkillDirectory()` runs automatically on every discovered skill (fail-closed to `BLOCK` on audit error) and attaches `securityVerdict`, `securityFindings`, and `securityBlocked`.
   - During `compileSkillBundle()` (`cairn skills resolve` and `skills_inspect`), skills with `BLOCK` or `QUARANTINE` are **never** injected into the compiled bundle, even when explicitly requested via `--skill` or `includeSkills`. Blocked skills are recorded in `blockedBySecurity`, `dropped` (`security-gate:<verdict>`), and `omitted`.
   - Skills may declare `requiresBackends` / `requires_backends` / `requires-backends` in `SKILL.md` frontmatter. Legacy `"forma"` resolves to canonical `"sculta"` via `plugins/backends.json`, surfacing `MISSING_REQUIRED_BACKEND` warnings and `missingBackends` metadata when the binary is unavailable.

4. **Lockfile, Update Policy Tiers & Atomic XDG Overlays**:
   - Lockfile path: `$XDG_CONFIG_HOME/cairn/cairn-supply-chain.lock.json` (fallback `~/.config/cairn/cairn-supply-chain.lock.json`).
   - User-managed overlays live strictly in XDG directories (`$XDG_CONFIG_HOME/cairn/{plugins,skills}`, `$XDG_DATA_HOME/cairn/bin`) and rollback snapshots live in `$XDG_STATE_HOME/cairn/supply-chain/rollback`. System paths (`/usr`, `/bin`, `/lib`, `/etc`, `/opt`) are never mutated; `externally-managed` tools (`blender`, `ffmpeg`) emit OS package manager hints only.
   - Policy tiers:
     - `manual`: check only without staging or applying.
     - `audit-only` (default): stage, security-audit, and verify SHA-256 without swapping unless explicitly applied.
     - `auto-patch-safe`: auto-apply strict semver patch bumps that pass security audit and SHA-256 verification; holds upstream renames at `PENDING_RENAME_APPROVAL`.
     - `auto-all-verified`: auto-apply verified updates including upstream renames when pinned `ownerId` matches and SHA-256 + `PASS` security verdict succeed.

## CLI Reference

```bash
cairn supply-chain audit [--plugins-dir <dir>]... [--skills-dir <dir>]... [--backends <path>] [--lockfile <path>] [--write-lockfile] [--fail-on-warn] [--json]
cairn supply-chain check-updates [--lockfile <path>] [--backends <path>] [--offline] [--json]
cairn supply-chain update (--id <id> | --all) [--policy <tier>] [--approve-rename] [--dry-run] [--target-dir <dir>] [--lockfile <path>] [--rollback-root <dir>] [--backends <path>] [--offline] [--json]
cairn supply-chain rollback --id <id> [--target-dir <dir>] [--lockfile <path>] [--rollback-root <dir>] [--json]
cairn supply-chain doctor [--plugins-dir <dir>]... [--skills-dir <dir>]... [--backends <path>] [--lockfile <path>] [--rollback-root <dir>] [--json]
cairn supply-chain lock [--plugins-dir <dir>]... [--skills-dir <dir>]... [--backends <path>] [--lockfile <path>] [--verify] [--json]
```

- `cairn supply-chain audit` exits `0` on `PASS`/`WARN` (`1` on `WARN` with `--fail-on-warn`) and `2` on `BLOCK`/`QUARANTINE`.
- `cairn supply-chain lock` writes deterministic SHA-256 entries only when audit verdict is `PASS` or `WARN`; `lock --verify` verifies targets against the existing lockfile without modifying it.

## Offline MCP Tools

Cairn Browser exposes 4 offline supply-chain MCP tools (no browser launch required):

| Tool | Mode | Purpose |
| :--- | :--- | :--- |
| `supply_chain_audit` | Read-only | Static security, license-isolation, and lockfile verification report |
| `supply_chain_check_updates` | Read-only | Check lockfile and backend targets for updates or upstream renames |
| `supply_chain_apply_update` | Mutating | Stage/apply verified updates or roll back via `action: "update" \| "rollback"` |
| `supply_chain_doctor` | Read-only | Unified diagnostics across lockfile, plugins, skills, and `sculta` / `forma` backends |

When `CAIRN_MCP_READONLY=1` or `EGO_MCP_READONLY=1` is set:
- `supply_chain_audit`, `supply_chain_check_updates`, and `supply_chain_doctor` remain available and never write or mutate `cairn-supply-chain.lock.json`.
- `supply_chain_apply_update` is rejected with `[EGO_POLICY_DENIED]`.
