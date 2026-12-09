# RFC: Cairn v2.3.0 5-Layer Skill Governor and Camera Craft

- **Version**: `v2.3.0`
- **Date**: `2026-12-10`
- **Branch**: `feat/v2.3-skill-governor-camera-craft`
- **Status**: `VERIFIED` (Node 22 GitHub Actions `CI/test` 1,569/1,569 PASS + 100/100 plugin tests PASS + Gate 3 cross-integration audit `errors: 0, warnings: 0, SYNCED_MIRROR: 18`)
- **Baseline Commit**: `72df544` (`main`; PR #21 merged at `18f70ef`)

---

## 1. Strategic Objective and Scope

Deliver Cairn **`v2.3.0`** as two strictly decoupled, contract-locked capabilities with zero new npm runtime dependencies and zero regressions across existing browser, 3D, and plugin packaging invariants:

1. **Workstream A — `cairn-camera-craft` Skill & Video Studio Camera Craft MCP (`plugins/cairn-video-studio`, `6 -> 8` MCP tools)**:
   - Introduce `skills/cairn-camera-craft/` (and byte-identical plugin copies in `plugins/cairn/skills/cairn-camera-craft/` and `plugins/cairn-video-studio/skills/cairn-camera-craft/`) adapted from `lonely-dance-lab/ai-video-guide` (`ai-camera-director`) under MIT License with complete vendor/Renoise decoupling.
   - Standardize a 22-move cinematic camera taxonomy (`basic`, `orbit_follow`, `impact_transition`), 4-part prompt structure (`camera`, `subject`, `environment`, `pacing`), universal media slot grammar (`<first_frame>`, `<last_frame>`, `<ref_char_A>`, `<ref_scene_1>`), and 4 explicit engine profiles (`minimax_h3_fl2va`, `cloud_long_take`, `cloud_continuation`, `keyframe_image`).
   - Harmonize seamlessly with `cairn-fight-director` `v2.0.0` via `defers_to: ["cairn-fight-director"]` and `composes_with: ["cairn-fight-director", "cairn-video-studio"]`.
   - Expose `camera_craft_get_playbook` and `camera_craft_validate_plan` in `plugins/cairn-video-studio/src/mcp-server.mjs`.

2. **Workstream B — 5-Layer Cairn Skill Governor (`package/cairn/src/skill-governor`, `18 -> 20` MCP tools, `9 -> 10` read-only)**:
   - Implement deterministic skill discovery, frontmatter governance parsing (backward-compatible with legacy `name` + `description`-only skills), 5-layer taxonomy ranking, conflict/contradiction auditing, atomic policy lockfile management (`skills-policy.json`), and token-budgeted progressive disclosure resolution (`ResolveBundle`).
   - Wire `cairn skills <list|audit|resolve|pin|unpin|disable|enable>` in `package/cairn/src/run.ts` without disturbing existing `cairn skill` output.
   - Expose `skills_inspect` (read-only) and `skills_policy` (mutating) in `package/cairn/src/mcp/tools.ts`, dispatched offline in `McpRuntime.call()` prior to `this.ensureReady()` so governance executes with zero Chromium/Linux host process.

3. **Workstream C — Authoritative Stage-2 RFC & MIT Attribution (`docs/`, `NOTICE`)**:
   - Freeze cross-module contracts, taxonomy, audit rules, progressive disclosure invariants, MIT decoupling matrix, and falsifiable Stage-4 verification gates in this RFC.
   - Record third-party MIT attribution for `lonely-dance-lab/ai-video-guide` in `NOTICE`.

---

## 2. Five-Layer Cairn Skill Taxonomy

```mermaid
flowchart TD
  L0["L0_runtime (rank 500) - Host & runtime invariants (cairn-browser)"]
  L1["L1_platform (rank 400) - Platform toolchains & studios (cairn-3d-toolchain, cairn-video-studio)"]
  L2["L2_orchestration (rank 300) - Multi-stage directors & workflows (cairn-fight-director)"]
  L3["L3_domain (rank 200) - Specialist domain craft (cairn-camera-craft, threejs-*)"]
  L4["L4_project (rank 100) - Workspace & user local overrides"]
  L0 --> L1 --> L2 --> L3 --> L4
```

### 2.1 Layer Definitions and Origin Specificity

| Layer | Rank | Scope | Representative Skills | Shadowing Rule |
| :--- | ---: | :--- | :--- | :--- |
| `L0_runtime` | 500 | Core browser host, security, and runtime invariants | `cairn-browser` | Cannot be shadowed by lower layers unless explicitly pinned in `skills-policy.json` |
| `L1_platform` | 400 | Integrated multi-tool platforms and studios | `cairn-3d-toolchain`, `cairn-video-studio` | Subsumes domain/project helpers on platform tool invariants |
| `L2_orchestration` | 300 | Multi-stage directors, pipeline playbooks | `cairn-fight-director` | Governs beat timing, QA cadence, and FL2VA choreography |
| `L3_domain` | 200 | Specialist craft, rendering, and authoring skills | `cairn-camera-craft`, `threejs-*` | Defers to `L2_orchestration` / `L1_platform` where `defers_to` is declared |
| `L4_project` | 100 | Repository/workspace/user local skills | Project-specific skills | Highest origin specificity within `L4_project`, never overrides `L0_runtime` silently |

Within the same layer, `SkillOrigin` breaks ties in strict specificity order:

`workspace (5) > user (4) > repo (3) > plugin (2) > bundled (1)`

### 2.2 Backward-Compatible Frontmatter Governance Schema

Parsers MUST support both top-level keys and `metadata:`-nested keys. Legacy skills declaring only `name` and `description` remain valid and infer defaults deterministically (`version: "0.0.0"`, `layerInferred: true`, `priority: 0`, empty relation arrays).

```ts
export type SkillLayer =
  | "L0_runtime"       // rank 500
  | "L1_platform"      // rank 400
  | "L2_orchestration" // rank 300
  | "L3_domain"        // rank 200
  | "L4_project";      // rank 100

export type SkillOrigin = "workspace" | "user" | "repo" | "plugin" | "bundled";
export type DisclosureTier = "T0_index" | "T1_contract" | "T2_full";

export interface SkillGovernanceMeta {
  version: string;             // default "0.0.0"
  layer: SkillLayer;           // explicit or inferred
  layerInferred: boolean;
  domain: string;              // e.g. "browser", "video-camera", "3d", "general"
  priority: number;            // default 0
  triggers: string[];          // normalized lowercase keywords/phrases
  conflictsWith: string[];     // YAML: conflicts_with
  supersedes: string[];        // YAML: supersedes
  defersTo: string[];          // YAML: defers_to
  composesWith: string[];      // YAML: composes_with
  exclusiveGroup?: string;     // YAML: exclusive_group
  license?: string;
}

export interface SkillRecord {
  id: string;                  // `${name}@${sha256.slice(0, 12)}#${originIndex}`
  name: string;
  description: string;
  origin: SkillOrigin;
  rootPath: string;
  dirPath: string;
  skillFilePath: string;
  sha256: string;              // SHA-256 of SKILL.md + sorted references/*.md
  meta: SkillGovernanceMeta;
  references: Array<{ relPath: string; bytes: number; estTokens: number }>;
  headings: string[];
  bodyBytes: number;
  estTokens: number;           // deterministic Math.ceil(utf8Bytes / 4)
  parseErrors: string[];
  brokenReferences: string[];
}
```

---

## 3. Conflict Resolution, Policy Lockfile, and Audit Matrix

### 3.1 Deterministic L2 Precedence Order

When resolving collisions (same `name`, `supersedes` target, or shared `exclusive_group`), candidates are ordered by:

1. **Policy `disabled` exclusion**: any skill listed in `skills-policy.json` `disabled` is removed from the active candidate set before ranking.
2. **Policy `pinned` match**: a candidate matching the active `pins[name]` (`version` / `sha256` / `source`) wins unconditionally.
3. **`L0_runtime` protection**: `L0_runtime` skills cannot be shadowed by `L1..L4` candidates unless explicitly overridden by a policy pin.
4. **Layer rank descending (`500 -> 100`)**, then **explicit `priority` descending**, then **origin specificity (`workspace > user > repo > plugin > bundled`)**, then **semver descending**, then **lexicographic `id` ascending**.

### 3.2 Conflict Resolution and Static Audit Matrix

| Audit Code | Default Severity | Detection Condition | Suppression / Resolution Rule |
| :--- | :--- | :--- | :--- |
| `SYNCED_MIRROR` | `info` | Duplicate `name` across scanned roots with identical `sha256` | Expected for canonical `skills/*` + `plugins/*/skills/*` mirrors; deduplicated in active set |
| `DIVERGENT_DUPLICATE` | `warn` | Duplicate `name` across roots with differing `sha256` | Higher-precedence candidate stays active; lower marked `superseded`; run `sync-skills` to reconcile |
| `DECLARED_CONFLICT` | `error` | Active pair where A lists B (or B lists A) in `conflicts_with` | Excluded via `supersedes` or policy `disable` |
| `EXCLUSIVE_GROUP_COLLISION` | `error` | Two active skills share `exclusive_group` without `supersedes` or `defers_to` | Winner retained by L2 precedence; loser excluded as `conflict_excluded` when resolved |
| `TRIGGER_OVERLAP` | `warn` | Active pair trigger-set Jaccard similarity `>= overlapThreshold` (default `0.55`) | Suppressed when pair declares `composes_with`, `defers_to`, or `supersedes` |
| `DIRECTIVE_CONTRADICTION` | `error` / `warn` | Opposing imperative polarity (`forbid/never/zero X` vs `require/always use X`) in overlapping domain | Suppressed when subordinate skill declares `defers_to` target skill |
| `PIN_DRIFT` | `error` | Entry in `policy.pins` matches zero discovered candidates for `version`/`sha256`/`source` | Update or `unpin` entry via `cairn skills unpin` / `skills_policy` |
| `ORPHAN_POLICY_ENTRY` | `warn` | Entry in `policy.disabled` or `policy.pins` references an undiscovered skill name | Clean up stale policy entry or add missing root |
| `SCHEMA_INVALID` | `error` | Missing or malformed `name`/`description` or unreadable frontmatter YAML | Repair `SKILL.md` frontmatter |
| `BROKEN_REFERENCE` | `warn` | Relative `references/*.md` link in `SKILL.md` missing on disk | Restore missing reference file or fix relative link |

### 3.3 `AuditReport` Contract

```ts
export interface AuditFinding {
  code: AuditCode;
  severity: "error" | "warn" | "info";
  skills: string[];
  message: string;
  evidence: Record<string, unknown>;
  recommendation: string;
}

export interface AuditReport {
  schemaVersion: 1;
  ok: boolean; // summary.errors === 0
  scannedRoots: string[];
  totalDiscovered: number;
  activeSkills: number;
  disabledSkills: number;
  summary: { errors: number; warnings: number; infos: number; byCode: Record<string, number> };
  findings: AuditFinding[];
}
```

### 3.4 Policy Lockfile (`skills-policy.json`)

- **Path precedence**:
  1. Explicit `--policy` / `policyPath` argument
  2. `CAIRN_SKILLS_POLICY_PATH`
  3. `${CAIRN_CONFIG_DIR}/skills-policy.json`
  4. `${XDG_CONFIG_HOME}/cairn/skills-policy.json`
  5. `~/.config/cairn/skills-policy.json`
- **Write invariant**: Atomic write via temp file in the target directory + `rename()` so concurrent readers never observe truncated JSON.
- **Schema**:

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-10T00:00:00.000Z",
  "pins": {
    "cairn-camera-craft": {
      "version": "1.0.0",
      "sha256": "...",
      "source": "...",
      "reason": "...",
      "pinnedAt": "..."
    }
  },
  "disabled": {
    "legacy-skill": {
      "reason": "...",
      "disabledAt": "..."
    }
  }
}
```

---

## 4. Progressive Disclosure and Token Budget Invariants

### 4.1 Disclosure Tiers

| Tier | Payload Contents | Intended Usage |
| :--- | :--- | :--- |
| `T0_index` | `name`, `layer`, `version`, `domain`, `triggers`, single-line `description` | Catalog discovery and zero-bloat routing |
| `T1_contract` | `T0_index` + frontmatter governance relations + `SKILL.md` headings/summary contract | Multi-skill coordination and conflict checking |
| `T2_full` | Full `SKILL.md` body + budgeted `references/*.md` attachments | Execution of the selected active skill(s) |

### 4.2 Hard Budget Invariants

1. **Token estimation**: `estTokens = Math.ceil(Buffer.byteLength(text, "utf8") / 4)` (deterministic across runs and platforms).
2. **Strict ceiling invariant**: For every `ResolveRequest` (`maxTokens` default `4000`, valid range `64..64000`), `compiler.ts` MUST guarantee:
   - `bundle.budget.usedTokens <= bundle.budget.maxTokens`
   - `bundle.budget.remainingTokens === bundle.budget.maxTokens - bundle.budget.usedTokens`
3. **Graceful tier downgrade**: If a matched skill exceeds remaining budget at `T2_full`, the compiler steps down to `T1_contract` or `T0_index` (respecting `maxTier`) before recording it in `omitted` with `reason: "token_budget_exceeded"`. If zero matched skills fit even at `T0_index`, `budget.budgetInsufficient` is set to `true` while preserving `usedTokens <= maxTokens`.
4. **Determinism**: Identical roots, policy, and `ResolveRequest` produce byte-identical `selected` ordering and identical `bundleSha256`.

```ts
export interface ResolveRequest {
  query?: string;
  domains?: string[];
  skills?: string[];
  maxTokens?: number;          // default 4000; clamped/validated 64..64000
  maxTier?: DisclosureTier;    // default "T2_full"
}

export interface ResolvedSkillItem {
  name: string;
  layer: SkillLayer;
  version: string;
  sha256: string;
  tier: DisclosureTier;
  score: number;
  estTokens: number;
  includedReferences: string[];
  content: string;
}

export interface ResolveBundle {
  schemaVersion: 1;
  budget: {
    maxTokens: number;
    usedTokens: number;
    remainingTokens: number;
    budgetInsufficient: boolean;
  };
  selected: ResolvedSkillItem[];
  omitted: Array<{
    name: string;
    layer: SkillLayer;
    reason: "token_budget_exceeded" | "disabled" | "superseded" | "conflict_excluded" | "unmatched";
  }>;
  activeConflicts: AuditFinding[];
  bundleSha256: string;
}
```

---

## 5. MCP Security Surface, Offline Dispatch, and Packaging Constraints

### 5.1 `FORBIDDEN_SURFACE` Compliance (`package/cairn/src/mcp/tools.ts`)

`package/cairn/src/mcp/tools.ts` enforces `FORBIDDEN_SURFACE = /(strict|open|opt-in|bypass|disable|force|EGO_SECURITY)/i` recursively across every tool's `name`, `description`, and `inputSchema` property keys and string values (skipping only `enum` and `const`).

- Action values (`"disable"`, `"enable"`) MUST reside exclusively inside `enum`.
- Property keys and descriptions MUST use neutral governance phrasing (`includeInactive`, `policyPath`, `failOnWarn`, `deactivate`, `reactivate`, `mute`).
- Every schema object MUST declare `additionalProperties: false`.

### 5.2 Frozen MCP Tool Schemas (`package/cairn`, `18 -> 20` total, `9 -> 10` read-only)

1. **`skills_inspect`** (`annotations: { readOnlyHint: true, destructiveHint: false }`, `additionalProperties: false`, `required: ["action"]`):
   - `action`: `enum: ["list", "audit", "resolve"]`
   - `roots`: `string[]`
   - `policyPath`: `string`
   - `layer`: `enum: ["L0_runtime", "L1_platform", "L2_orchestration", "L3_domain", "L4_project"]`
   - `includeInactive`: `boolean`
   - `query`: `string`
   - `domains`: `string[]`
   - `skills`: `string[]`
   - `maxTokens`: `integer` (`64..64000`)
   - `maxTier`: `enum: ["T0_index", "T1_contract", "T2_full"]`
   - `overlapThreshold`: `number` (`0.1..1.0`)
2. **`skills_policy`** (`annotations: { readOnlyHint: false, destructiveHint: false }`, `additionalProperties: false`, `required: ["action", "name"]`):
   - `action`: `enum: ["pin", "unpin", "disable", "enable"]`
   - `name`: `string`
   - `version`: `string`
   - `sha256`: `string` (`minLength: 8`, `maxLength: 64`)
   - `source`: `string`
   - `reason`: `string`
   - `policyPath`: `string`

### 5.3 Offline Dispatch and Runtime Isolation

- **Offline MCP dispatch**: `McpRuntime.call()` (`package/cairn/src/mcp/runtime.ts`) routes `skills_inspect` and `skills_policy` **before** calling `await this.ensureReady()` so Skill Governor queries and policy updates execute offline without launching Chromium.
- **Node 21.1.0 + Node 22+ compatibility**: `package/cairn/src/env.ts` imports Node 22+ `loadEnvFile`. `package/cairn/src/skill-governor/**` MUST NOT import `env.ts` directly, resolving policy paths from `process.env` (`CAIRN_SKILLS_POLICY_PATH`, `CAIRN_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME`) so all `skill-governor` and `tools.ts` checks run cleanly on Node `v21.1.0` as well as Node `22+`.
- **Test count alignment**:
  - `package/cairn/src/mcp/server.test.mjs`, `runtime.test.mjs`, `agent-os/integration.test.mjs`: `18 -> 20` total tools, `9 -> 10` read-only tools.
  - `plugins/cairn-video-studio/test/mcp-server.test.mjs`: `6 -> 8` tools (`camera_craft_get_playbook`, `camera_craft_validate_plan`).
  - `plugins/cairn/tests/plugin-packaging.test.mjs`: `shippedSkills` `16 -> 17` (`"cairn-camera-craft"` inserted alphabetically).
- **Plugin and `.claude-plugin` isolation**:
  - `plugins/scripts/package-plugins.mjs` forbids symlinks under canonical `skills/*`. Both `plugins/cairn/skills/cairn-camera-craft/` and `plugins/cairn-video-studio/skills/cairn-camera-craft/` MUST be real byte-identical copies managed by `plugins/scripts/sync-skills.mjs`.
  - `.claude-plugin/marketplace.json`, `plugins/cairn/.claude-plugin/plugin.json`, `plugins/cairn/{package.json,index.js}`, `skills/cairn-browser/**`, and `package/cairn/skill-body/SKILL.md` remain untouched (`plugins/cairn/` stays pure-skill).

---

## 6. `lonely-dance-lab/ai-video-guide` MIT Decoupling Matrix and Camera Craft Contract

### 6.1 Attribution and Provenance

`skills/cairn-camera-craft/` adapts camera movement taxonomy and prompt engineering patterns from `lonely-dance-lab/ai-video-guide` (`ai-camera-director`) under the MIT License:

- `skills/cairn-camera-craft/LICENSE.upstream.MIT` preserves `Copyright (c) 2026 lonely-dance-lab` and full MIT license text verbatim.
- `skills/cairn-camera-craft/SKILL.md` includes an explicit upstream attribution note.
- `NOTICE` records the third-party MIT attribution under `Third-party components`.

### 6.2 Upstream Decoupling Matrix

| Upstream `ai-video-guide` Concept | Vendor Lock-In Removed | Cairn `cairn-camera-craft` Replacement |
| :--- | :--- | :--- |
| Vendor-specific MCP tool names (`get_account`, `estimate_cost`, `create_tasks`, `wait_tasks`, `view_image`, `analyze_media`, `download_results`, `list_models`, `model-routing`) | 100% stripped (0 matches allowed) | Engine-agnostic prompt/plan playbook + deterministic `camera_craft_get_playbook` and `camera_craft_validate_plan` in `plugins/cairn-video-studio` |
| Vendor model IDs (`re-image-2.6`, `happywan-preview`, `seedream-5-5`) & Renoise branding | 100% stripped (0 matches allowed) | 4 explicit engine profiles: `minimax_h3_fl2va`, `cloud_long_take`, `cloud_continuation`, `keyframe_image` |
| Proprietary slot tokens (`@task:...`, `@material:...`) | 100% stripped | Universal slot grammar: `<first_frame>`, `<last_frame>`, `<ref_char_A>`, `<ref_scene_1>` |
| Generic 2-45s I2V camera movement rules | Harmonized with Cairn local FL2VA combat rules | `minimax_h3_fl2va` defers FL2VA constraints to `cairn-fight-director` `v2.0.0` (`49f-73f`, `61f` default @ 24fps, `2.04s-3.04s`, 6-step LCM `cfg=1.0`, first+last frame only, zero mid-pins, dense 5-frame QA, max 2 surgical rerolls) |
| Paid cloud generation without budget check | Implicit credit calls removed | `cloud_long_take` / `cloud_continuation` enforce 480P preview -> 720P/1080P final, single move/segment, and explicit cost/quota quote gate prior to paid spend |

### 6.3 `cairn-camera-craft` Governance Frontmatter and Validator Contract

`skills/cairn-camera-craft/SKILL.md` declares:
- Single-line plain `description`
- `metadata.version: "1.0.0"`
- `metadata.layer: "L3_domain"`
- `metadata.domain: "video-camera"`
- `metadata.triggers` (camera movement, shot framing, FL2VA/I2V prompt grammar keywords)
- `metadata.composes_with: ["cairn-fight-director", "cairn-video-studio"]`
- `metadata.defers_to: ["cairn-fight-director"]`
- `metadata.license: "MIT"`

`plugins/cairn-video-studio/src/camera-craft.mjs` exports `CAMERA_CRAFT_CONTRACT`, `CAMERA_MOVES_CATALOG` (22 moves grouped `basic` | `orbit_follow` | `impact_transition`), `getCameraCraftPlaybook()`, and `validateCameraPlan(input)` returning:

`{ ok, readyForProduction, engineProfile, score, checkedSegments, violations: string[], warnings: string[] }`

Deterministic validator rules:
- Non-empty contiguous non-overlapping `[startSec, endSec]` segments.
- Exactly 1 primary move per segment from `CAMERA_MOVES_CATALOG` (`>1` or stacked moves -> violation).
- Required 4-part fields (`camera`, `subject`, `environment`, `pacing`).
- Mutual exclusion: `firstFrame`/`lastFrame` combined with `referenceImages` -> violation.
- `aspectRatio` set when `firstFrame` is bound -> violation.
- `minimax_h3_fl2va` duration `> 3.04s`, `frames > 73`, or mid-pins -> violation/warning aligned with `cairn-fight-director` `v2.0.0`.
- `cloud_long_take` total duration `> 45s` -> violation.
- `rerollCount > 2` -> warning (2-reroll circuit breaker); missing prop exit or missing zero-text guard -> warning.

---

## 7. Disjoint Worktree Plan and Stage-4 Acceptance Gates

### 7.1 Disjoint Parallel File-Ownership Plan

| Workstream / Branch | Exclusive Write-Set | Forbidden Write-Set |
| :--- | :--- | :--- |
| `core-camera-craft` (`swarm/v23/core-camera-craft`) | `skills/cairn-camera-craft/**`, `plugins/cairn/skills/cairn-camera-craft/**`, `plugins/cairn-video-studio/skills/cairn-camera-craft/**`, `plugins/cairn-video-studio/{src/camera-craft.mjs,src/mcp-server.mjs,package.json,plugin.json,README.md,test/camera-craft.test.mjs,test/mcp-server.test.mjs}`, `plugins/marketplace.json`, `plugins/cairn/tests/plugin-packaging.test.mjs` | `package/cairn/**`, `.claude-plugin/**`, `.agents/**`, `.cursor-plugin/**`, `skills/cairn-browser/**`, `skills/cairn-fight-director/**`, `plugins/cairn-video-studio/{src/fight-director.mjs,test/fight-director.test.mjs}`, `plugins/cairn/{plugin.json,package.json,index.js}` |
| `core-skill-governor` (`swarm/v23/core-skill-governor`) | `package/cairn/src/skill-governor/**`, `package/cairn/src/run.ts`, `package/cairn/src/mcp/{tools.ts,runtime.ts,server.test.mjs,runtime.test.mjs}`, `package/cairn/src/agent-os/integration.test.mjs` | `skills/**`, `plugins/**`, `.claude-plugin/**`, `.agents/**`, `.cursor-plugin/**`, `package/cairn/skill-body/**`, `package/cairn/src/skill-package.test.mjs`, `package/cairn/scripts/check-skill-translation.mjs`, `package/cairn/src/env.ts` |
| `docs-rfc` (`swarm/v23/docs-rfc`) | `docs/rfc-v2.3-skill-governor-and-camera-craft.md`, `NOTICE` | `package/**`, `plugins/**`, `skills/**`, `README*.md`, `CHANGELOG.md` |

### 7.2 Falsifiable Stage-4 Verification Gates

- **Gate 1 (`core-camera-craft`)**:
  1. Zero vendor/Renoise leakage: `grep -rnEi "renoise|get_account|estimate_cost|create_tasks|wait_tasks|view_image|analyze_media|download_results|list_models|model-routing|@task:|@material:|re-image-2\.6|happywan-preview|seedream-5-5" skills/cairn-camera-craft plugins/cairn-video-studio/src/camera-craft.mjs` returns `0` matches.
  2. MIT attribution present: `grep -q "lonely-dance-lab" skills/cairn-camera-craft/LICENSE.upstream.MIT` exits `0`.
  3. Idempotent sync & packaging: `node plugins/scripts/sync-skills.mjs --all` yields zero diff; `node --test "plugins/cairn-video-studio/test/*.test.mjs"` passes all cases (8 MCP tools verified); `node --test "plugins/cairn/tests/*.test.mjs"` passes all cases (17 shipped skills, `.claude-plugin` isolation intact); `node plugins/scripts/package-plugins.mjs --all --output ./dist-plugins-check` packages `11/11` archives cleanly (cleanup scratch dir after check).

- **Gate 2 (`core-skill-governor`)**:
  1. Build and static gates: `npm --prefix package/cairn run build && npm --prefix package/cairn run typecheck && npm --prefix package/cairn run check:skill-translation && npm --prefix package/cairn run style:check` exits `0`.
  2. Node 21-compatible test suites: `node --test package/cairn/src/skill-governor/skill-governor.test.mjs package/cairn/src/skill-package.test.mjs package/cairn/src/skill-migration.test.mjs` passes `100%` (`0` fail, `0` skip).
  3. MCP security surface and schema check on `dist/src/mcp/tools.js`: `TOOLS.length === 20`, `selectTools({ EGO_MCP_READONLY: "1" }).length === 10`, `assertSafeToolSurface()` does not throw, and every tool schema enforces `additionalProperties === false`.
  4. Hard budget invariant: `resolve` across budgets `[128, 512, 2000, 8000]` strictly satisfies `bundle.budget.usedTokens <= bundle.budget.maxTokens` with deterministic `bundleSha256`.
  5. Updated MCP integration suites (`server.test.mjs`, `runtime.test.mjs`, `agent-os/integration.test.mjs`) pass `tsc` and Prettier aligned on `20` total / `10` read-only tools (execution requires Node `>=22` due to pre-existing `env.ts` `loadEnvFile` import).

- **Gate 3 (Post-Merge Cross-Integration)**:
  1. `cairn skills audit --root skills --root plugins/cairn/skills --root plugins/cairn-video-studio/skills --json` exits `0` with `ok: true`, `errors: 0`, `cairn-camera-craft` + `cairn-fight-director` harmonized with `0` contradiction/conflict findings, and plugin mirrors classified as `SYNCED_MIRROR` (`info`).
  2. `unslop_scan.py --range 72df544..HEAD --json` reports `clean: true`; `git diff --check` exits `0`; zero emojis and zero host paths across all modified files.
