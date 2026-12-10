import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  auditSkills,
  compileSkillBundle,
  disableSkill,
  enableSkill,
  loadPolicy,
  parseSkillDocument,
  pinSkill,
  resolvePrecedence,
  runSkillsCli,
  scanSkills,
  unpinSkill,
  handleSkillsMcp,
} from "../../dist/src/skill-governor/index.js";
import {
  TOOLS,
  assertSafeToolSurface,
  selectTools,
} from "../../dist/src/mcp/tools.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(dirname(dirname(testDir))));

async function writeSkill(rootDir, name, content, refs = {}) {
  const skillDir = join(rootDir, name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), content, "utf8");
  for (const [relPath, body] of Object.entries(refs)) {
    const full = join(skillDir, relPath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body, "utf8");
  }
  return skillDir;
}

function makeSink() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(chunk) {
        out += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        err += String(chunk);
      },
    },
    read: () => ({ stdout: out, stderr: err }),
  };
}

test("frontmatter parser handles nested metadata, inline/block arrays, folded strings, and broken links", () => {
  const doc = parseSkillDocument(`---
name: sample-camera
description: >
  Multi-line description for
  camera moves.
metadata:
  version: "1.2.3"
  layer: L3_domain
  domain: video-camera
  triggers:
    - orbit shot
    - dolly move
  composes_with: [cairn-fight-director, cairn-video-studio]
  defers_to: ["cairn-fight-director"]
---

# Sample Camera

See [Move Catalog](references/camera-moves.md#orbit) and [Missing](references/missing.md).
`);
  assert.equal(doc.hasFrontmatter, true);
  assert.deepEqual(doc.parseErrors, []);
  assert.equal(doc.data.name, "sample-camera");
  assert.equal(
    doc.data.description,
    "Multi-line description for camera moves.",
  );
  assert.equal(doc.data.metadata.version, "1.2.3");
  assert.deepEqual(doc.data.metadata.triggers, ["orbit shot", "dolly move"]);
  assert.deepEqual(doc.data.metadata.composes_with, [
    "cairn-fight-director",
    "cairn-video-studio",
  ]);
  assert.deepEqual(doc.headings, ["Sample Camera"]);
  assert.deepEqual(doc.referenceLinks, [
    "references/camera-moves.md",
    "references/missing.md",
  ]);
});

test("L1 scanner + L2 5-layer precedence protects L0_runtime and respects origin/priority/semver", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "cairn-sg-l2-"));
  try {
    const repoSkills = join(tmp, "repo", "skills");
    const pluginSkills = join(tmp, "repo", "plugins", "p1", "skills");
    const workspaceSkills = join(tmp, "repo", ".agents", "skills");
    const policyPath = join(tmp, "policy", "skills-policy.json");

    await writeSkill(
      repoSkills,
      "cairn-browser",
      `---
name: cairn-browser
description: Runtime invariants for browser control.
metadata:
  version: "2.2.1"
  layer: L0_runtime
  domain: browser
---
# L0 Runtime
`,
    );
    await writeSkill(
      workspaceSkills,
      "cairn-browser",
      `---
name: cairn-browser
description: Local workspace attempt to shadow L0 runtime.
metadata:
  version: "9.9.9"
  layer: L4_project
  priority: 999
  domain: browser
---
# Local Shadow
`,
    );

    await writeSkill(
      repoSkills,
      "custom-studio",
      `---
name: custom-studio
description: Platform toolchain skill.
metadata:
  version: "1.0.0"
  layer: L1_platform
  domain: 3d
---
# Platform
`,
    );
    await writeSkill(
      pluginSkills,
      "fight-orch",
      `---
name: fight-orch
description: Orchestration director.
metadata:
  version: "2.0.0"
  layer: L2_orchestration
  domain: video
---
# Orchestrator
`,
    );
    await writeSkill(
      repoSkills,
      "cam-craft",
      `---
name: cam-craft
description: Domain craft skill.
metadata:
  version: "1.0.0"
  layer: L3_domain
  domain: video-camera
---
# Domain Repo
`,
    );
    await writeSkill(
      workspaceSkills,
      "cam-craft",
      `---
name: cam-craft
description: Workspace domain override with same layer.
metadata:
  version: "1.1.0"
  layer: L3_domain
  domain: video-camera
---
# Domain Workspace
`,
    );

    const { records } = await scanSkills({
      roots: [
        { path: repoSkills, origin: "repo" },
        { path: pluginSkills, origin: "plugin" },
        { path: workspaceSkills, origin: "workspace" },
      ],
      cwd: join(tmp, "repo"),
    });

    const { policy } = await loadPolicy(policyPath);
    const prec = resolvePrecedence(records, policy);

    const activeByName = new Map(prec.active.map((r) => [r.name, r]));
    // L0_runtime cannot be shadowed by L4_project even with higher priority/workspace origin.
    assert.equal(activeByName.get("cairn-browser")?.meta.layer, "L0_runtime");
    assert.equal(activeByName.get("cairn-browser")?.meta.version, "2.2.1");

    // Same-layer L3_domain picks workspace origin over repo.
    assert.equal(activeByName.get("cam-craft")?.origin, "workspace");
    assert.equal(activeByName.get("cam-craft")?.meta.version, "1.1.0");

    // All 5 layers represented.
    assert.equal(activeByName.get("custom-studio")?.meta.layer, "L1_platform");
    assert.equal(
      activeByName.get("fight-orch")?.meta.layer,
      "L2_orchestration",
    );

    // Explicit pin allows shadowing L0_runtime when operator explicitly pins version 9.9.9.
    await pinSkill({
      name: "cairn-browser",
      version: "9.9.9",
      reason: "operator test override",
      policyPath,
    });
    const { policy: pinnedPolicy } = await loadPolicy(policyPath);
    const pinnedPrec = resolvePrecedence(records, pinnedPolicy);
    assert.equal(
      pinnedPrec.active.find((r) => r.name === "cairn-browser")?.meta.version,
      "9.9.9",
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("L3 detector separates SYNCED_MIRROR from DIVERGENT_DUPLICATE and catches all conflict classes", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "cairn-sg-l3-"));
  try {
    const rootA = join(tmp, "skills");
    const rootB = join(tmp, "plugins", "demo", "skills");
    const policyPath = join(tmp, "skills-policy.json");

    const syncedContent = `---
name: synced-skill
description: Identical mirrored skill.
metadata:
  version: "1.0.0"
  layer: L3_domain
  domain: audio
---
# Synced
See [Guide](references/guide.md).
`;
    await writeSkill(rootA, "synced-skill", syncedContent, {
      "references/guide.md": "# Guide\nClean reference.\n",
    });
    await writeSkill(rootB, "synced-skill", syncedContent, {
      "references/guide.md": "# Guide\nClean reference.\n",
    });

    // Divergent duplicate
    await writeSkill(
      rootA,
      "div-skill",
      `---
name: div-skill
description: Copy A.
version: "1.0.0"
---
# Copy A
`,
    );
    await writeSkill(
      rootB,
      "div-skill",
      `---
name: div-skill
description: Copy B changed.
version: "1.0.1"
---
# Copy B
`,
    );

    // Declared conflict + exclusive group collision
    await writeSkill(
      rootA,
      "alpha-engine",
      `---
name: alpha-engine
description: Alpha engine.
metadata:
  layer: L3_domain
  domain: render
  conflicts_with: [beta-engine]
  exclusive_group: renderer-kernel
  triggers: [render frame, glb export, pbr shade, light bake]
---
# Alpha
Always require aspectRatio binding when rendering frame.
`,
    );
    await writeSkill(
      rootA,
      "beta-engine",
      `---
name: beta-engine
description: Beta engine.
metadata:
  layer: L3_domain
  domain: render
  exclusive_group: renderer-kernel
  triggers: [render frame, glb export, pbr shade, mesh clean]
---
# Beta
Never use aspectRatio binding when rendering frame.
`,
    );

    // Broken reference & invalid schema
    await writeSkill(
      rootA,
      "broken-doc",
      `---
name: broken-doc
description: Has broken reference link.
---
See [Missing](references/nonexistent.md).
`,
    );
    await writeSkill(
      rootA,
      "bad-schema",
      `# No frontmatter at all
`,
    );

    // Policy drift & orphan entry
    await pinSkill({
      name: "alpha-engine",
      version: "9.9.9",
      policyPath,
    });
    await disableSkill({
      name: "ghost-skill",
      reason: "cleanup test",
      policyPath,
    });

    const { scannedRoots, records } = await scanSkills({
      roots: [
        { path: rootA, origin: "repo" },
        { path: rootB, origin: "plugin" },
      ],
    });
    const { policy } = await loadPolicy(policyPath);
    const { report } = await auditSkills(records, policy, { scannedRoots });

    assert.equal(report.ok, false);
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has("SYNCED_MIRROR"));
    assert.ok(codes.has("DIVERGENT_DUPLICATE"));
    assert.ok(codes.has("DECLARED_CONFLICT"));
    assert.ok(codes.has("EXCLUSIVE_GROUP_COLLISION"));
    assert.ok(codes.has("TRIGGER_OVERLAP"));
    assert.ok(codes.has("DIRECTIVE_CONTRADICTION"));
    assert.ok(codes.has("PIN_DRIFT"));
    assert.ok(codes.has("ORPHAN_POLICY_ENTRY"));
    assert.ok(codes.has("BROKEN_REFERENCE"));
    assert.ok(codes.has("SCHEMA_INVALID"));

    const syncedFinding = report.findings.find(
      (f) => f.code === "SYNCED_MIRROR",
    );
    assert.equal(syncedFinding?.severity, "info");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("L3 detector suppresses TRIGGER_OVERLAP and DIRECTIVE_CONTRADICTION when composes_with + defers_to are declared", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "cairn-sg-defer-"));
  try {
    const root = join(tmp, "skills");
    await writeSkill(
      root,
      "director-base",
      `---
name: director-base
description: Base combat video director.
metadata:
  layer: L2_orchestration
  domain: video
  triggers: [fl2va, combat video, camera motion, storyboard]
---
# Base Director
Always require mid-pins for complex action cuts.
`,
    );
    await writeSkill(
      root,
      "camera-craft",
      `---
name: camera-craft
description: Camera craft skill composing with director-base.
metadata:
  layer: L3_domain
  domain: video-camera
  triggers: [fl2va, combat video, camera motion, storyboard]
  composes_with: [director-base]
  defers_to: [director-base]
---
# Camera Craft
Never use mid-pins in minimax_h3_fl2va; defer to director-base.
`,
    );

    const { scannedRoots, records } = await scanSkills({ roots: [root] });
    const { policy } = await loadPolicy(join(tmp, "missing-policy.json"));
    const { report } = await auditSkills(records, policy, { scannedRoots });

    assert.equal(report.ok, true);
    assert.equal(report.summary.errors, 0);
    assert.equal(report.summary.warnings, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("L4 compiler enforces hard usedTokens <= maxTokens across [128, 512, 2000, 8000] with deterministic bundleSha256", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "cairn-sg-l4-"));
  try {
    const root = join(tmp, "skills");
    const longGuide =
      "# Deep Reference\n" + "Camera motion guidance line.\n".repeat(120);

    await writeSkill(
      root,
      "skill-one",
      `---
name: skill-one
description: Primary camera craft skill for orbit and dolly sequences.
metadata:
  version: "1.0.0"
  layer: L2_orchestration
  domain: video
  triggers: [camera, orbit, dolly]
---
# Skill One

${"Instruction paragraph for skill one.\n".repeat(30)}
`,
      { "references/deep.md": longGuide },
    );

    await writeSkill(
      root,
      "skill-two",
      `---
name: skill-two
description: Secondary camera lighting and color grading skill.
metadata:
  version: "1.0.0"
  layer: L3_domain
  domain: video-camera
  triggers: [camera, lighting]
---
# Skill Two

${"Instruction paragraph for skill two.\n".repeat(25)}
`,
      {
        "references/light.md":
          "# Lighting\nKey light and rim light notes.\n".repeat(40),
      },
    );

    await writeSkill(
      root,
      "skill-unrelated",
      `---
name: skill-unrelated
description: Database migration guide.
metadata:
  layer: L3_domain
  domain: database
  triggers: [sql, migration]
---
# Database
`,
    );

    const { records } = await scanSkills({ roots: [root] });
    const { policy } = await loadPolicy(join(tmp, "policy.json"));

    for (const maxTokens of [128, 512, 2000, 8000]) {
      const b1 = await compileSkillBundle(records, policy, {
        query: "camera orbit lighting",
        maxTokens,
      });
      const b2 = await compileSkillBundle(records, policy, {
        query: "camera orbit lighting",
        maxTokens,
      });

      assert.ok(
        b1.budget.usedTokens <= b1.budget.maxTokens,
        `expected usedTokens (${b1.budget.usedTokens}) <= maxTokens (${maxTokens})`,
      );
      assert.equal(
        b1.budget.remainingTokens,
        b1.budget.maxTokens - b1.budget.usedTokens,
      );
      assert.equal(b1.bundleSha256, b2.bundleSha256);
      assert.ok(
        b1.omitted.some(
          (o) => o.name === "skill-unrelated" && o.reason === "unmatched",
        ),
      );
    }

    const tiny = await compileSkillBundle(records, policy, {
      query: "camera",
      maxTokens: 128,
    });
    assert.equal(tiny.budget.budgetInsufficient, true);
    const large = await compileSkillBundle(records, policy, {
      query: "camera",
      maxTokens: 8000,
    });
    assert.equal(large.budget.budgetInsufficient, false);
    assert.ok(large.selected.some((s) => s.tier === "T2_full"));
    assert.ok(large.selected.some((s) => s.includedReferences.length > 0));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("L5 policy persistence + CLI (list/audit/resolve/pin/unpin/disable/enable) + MCP offline dispatch", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "cairn-sg-l5-"));
  try {
    const root = join(tmp, "skills");
    const policyPath = join(tmp, "cfg", "skills-policy.json");

    await writeSkill(
      root,
      "cam-a",
      `---
name: cam-a
description: Camera skill A.
metadata:
  version: "1.0.0"
  layer: L3_domain
  domain: video-camera
  triggers: [camera, pan]
---
# Cam A
Use clean framing.
`,
    );
    await writeSkill(
      root,
      "cam-b",
      `---
name: cam-b
description: Camera skill B conflicting with A.
metadata:
  version: "1.0.0"
  layer: L3_domain
  domain: video-camera
  conflicts_with: [cam-a]
---
# Cam B
`,
    );

    // 1. CLI audit fails (exit 1) when conflicting skills are both active.
    const auditFailSink = makeSink();
    const auditFailCode = await runSkillsCli({
      argv: ["audit", "--root", root, "--policy", policyPath, "--json"],
      stdout: auditFailSink.stdout,
      stderr: auditFailSink.stderr,
    });
    assert.equal(auditFailCode, 1);
    const auditFailJson = JSON.parse(auditFailSink.read().stdout);
    assert.equal(auditFailJson.ok, false);

    // 2. CLI disable cam-b persists to policyPath and fixes audit (exit 0).
    const disableSink = makeSink();
    const disableCode = await runSkillsCli({
      argv: [
        "disable",
        "cam-b",
        "--reason",
        "prefer cam-a",
        "--policy",
        policyPath,
        "--json",
      ],
      stdout: disableSink.stdout,
      stderr: disableSink.stderr,
    });
    assert.equal(disableCode, 0);
    assert.equal(existsSync(policyPath), true);

    const auditPassSink = makeSink();
    const auditPassCode = await runSkillsCli({
      argv: ["audit", "--root", root, "--policy", policyPath, "--json"],
      stdout: auditPassSink.stdout,
      stderr: auditPassSink.stderr,
    });
    assert.equal(auditPassCode, 0);
    const auditPassJson = JSON.parse(auditPassSink.read().stdout);
    assert.equal(auditPassJson.ok, true);
    assert.equal(auditPassJson.disabledSkills, 1);

    // 3. CLI pin/unpin/enable/list/resolve + invalid flag exit code 2
    assert.equal(
      await runSkillsCli({
        argv: [
          "pin",
          "cam-a",
          "--version",
          "1.0.0",
          "--policy",
          policyPath,
          "--json",
        ],
        ...makeSink(),
      }),
      0,
    );
    const listSink = makeSink();
    assert.equal(
      await runSkillsCli({
        argv: [
          "list",
          "--root",
          root,
          "--policy",
          policyPath,
          "--include-inactive",
          "--json",
        ],
        stdout: listSink.stdout,
        stderr: listSink.stderr,
      }),
      0,
    );
    const listJson = JSON.parse(listSink.read().stdout);
    assert.equal(listJson.totalDiscovered, 2);
    assert.equal(listJson.activeSkills, 1);

    const resolveSink = makeSink();
    assert.equal(
      await runSkillsCli({
        argv: [
          "resolve",
          "--root",
          root,
          "--policy",
          policyPath,
          "--query",
          "camera",
          "--max-tokens",
          "512",
          "--json",
        ],
        stdout: resolveSink.stdout,
        stderr: resolveSink.stderr,
      }),
      0,
    );
    const resolveJson = JSON.parse(resolveSink.read().stdout);
    assert.equal(resolveJson.selected[0].name, "cam-a");
    assert.ok(resolveJson.budget.usedTokens <= 512);

    const badFlagSink = makeSink();
    assert.equal(
      await runSkillsCli({
        argv: ["list", "--bogus-flag"],
        stdout: badFlagSink.stdout,
        stderr: badFlagSink.stderr,
      }),
      2,
    );

    // 4. MCP handler offline dispatch + EGO_MCP_READONLY=1 enforcement
    const mcpAudit = await handleSkillsMcp("skills_inspect", {
      action: "audit",
      roots: [root],
      policyPath,
    });
    assert.equal(mcpAudit.isError, undefined);
    assert.equal(JSON.parse(mcpAudit.text).ok, true);

    const mcpDenied = await handleSkillsMcp(
      "skills_policy",
      { action: "enable", name: "cam-b", policyPath },
      { EGO_MCP_READONLY: "1" },
    );
    assert.equal(mcpDenied.isError, true);
    assert.match(mcpDenied.text, /EGO_POLICY_DENIED/);

    const mcpEnable = await handleSkillsMcp("skills_policy", {
      action: "enable",
      name: "cam-b",
      policyPath,
    });
    assert.equal(JSON.parse(mcpEnable.text).changed, true);

    await unpinSkill({ name: "cam-a", policyPath });
    await enableSkill({ name: "cam-b", policyPath });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("MCP tool surface includes 24 tools (13 read-only), closed schemas, and passes FORBIDDEN_SURFACE", () => {
  assert.equal(TOOLS.length, 24);
  assert.doesNotThrow(() => assertSafeToolSurface());
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
  const readonly = selectTools({ EGO_MCP_READONLY: "1" });
  assert.equal(readonly.length, 13);
  assert.ok(readonly.some((t) => t.name === "skills_inspect"));
  assert.ok(readonly.some((t) => t.name === "supply_chain_audit"));
  assert.ok(readonly.some((t) => t.name === "supply_chain_check_updates"));
  assert.ok(readonly.some((t) => t.name === "supply_chain_doctor"));
  assert.equal(
    readonly.some((t) => t.name === "skills_policy"),
    false,
  );
  assert.equal(
    readonly.some((t) => t.name === "supply_chain_apply_update"),
    false,
  );
});

test("Repo skills directory audits cleanly with zero errors", async () => {
  const repoSkillsRoot = join(repoRoot, "skills");
  if (!existsSync(repoSkillsRoot)) return;
  const { scannedRoots, records } = await scanSkills({
    roots: [{ path: repoSkillsRoot, origin: "repo" }],
    cwd: repoRoot,
  });
  const { policy } = await loadPolicy(
    join(repoRoot, ".nonexistent-skills-policy.json"),
  );
  const { report } = await auditSkills(records, policy, { scannedRoots });
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 2));
  assert.equal(report.summary.errors, 0);
  assert.ok(report.totalDiscovered >= 17);
});
