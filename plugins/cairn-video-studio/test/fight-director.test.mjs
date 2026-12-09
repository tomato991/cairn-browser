import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createVideoMcpHandler } from "../src/mcp-server.mjs";
import {
  FIGHT_DIRECTOR_CONTRACT,
  FIGHT_DIRECTOR_PLAYBOOK,
  getFightDirectorPlaybook,
  validateFightManifest,
} from "../src/fight-director.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

test("fight_director_get_playbook exposes bundled SKILL.md and decoupled contract", async () => {
  const handler = createVideoMcpHandler();
  const res = await handler.callTool("fight_director_get_playbook", {});
  assert.equal(res.ok, true);
  assert.equal(res.skillName, "cairn-fight-director");
  assert.match(res.playbookMarkdown, /Strict Decoupled From-Zero 3D Pipeline/);
  assert.match(res.playbookMarkdown, /fight_director_validate_manifest/);
  assert.equal(res.contract.antiBlooperLaws.strict180DegreeAxis, true);
});

test("fight_director_validate_manifest passes clean battle manifest and catches leaks", async () => {
  const good = {
    imax_stills: [
      {
        id: "kf1_imax",
        prompt:
          "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still on a rain-lashed brutalist concrete causeway with Screen-Left white-titanium RAIJIN facing Screen-Right obsidian TITAN and zero signage anywhere.",
      },
      {
        id: "kf2_imax",
        prompt:
          "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still locking Screen-Left RAIJIN raising its gunmetal tower shield against Screen-Right TITAN elevating twin 12-tube missile pods.",
      },
    ],
    fl2va_shots: [
      {
        id: "shot1",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        prompt:
          "Screen-left weathered white-titanium RAIJIN strides forward across flooded concrete while Screen-right obsidian TITAN opens twin shoulder missile pods. 35mm anamorphic steady push-in. 0.0-1.6s heavy hydraulic footfalls splash storm water; 1.6-3.4s steam vents hiss from collar armor; 3.4-5.1s tower shield locks upright.",
      },
    ],
  };

  const handler = createVideoMcpHandler();
  const okRes = await handler.callTool("fight_director_validate_manifest", {
    manifest: good,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.readyForGpu, true);
  assert.equal(okRes.violations.length, 0);
  assert.equal(okRes.score, 10);

  const bad = validateFightManifest({
    imax_stills: [{ id: "kf1_imax", prompt: "A mecha under a glowing neon sign." }],
    fl2va_shots: [
      {
        id: "shot1",
        first_imax: "kf1_imax",
        last_imax: "missing_still",
        prompt: "Keep <Picture 1> pure clay look with no timecode.",
      },
      {
        id: "shot2",
        first_imax: "kf1_imax",
        last_imax: "kf1_imax",
        prompt: "Identical start/end anchors must fail validation 0.0-2.0s.",
      },
      {
        id: "shot3",
        prompt: "Missing anchors entirely must fail validation 0.0-2.0s.",
      },
    ],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.readyForGpu, false);
  assert.ok(bad.violations.some((v) => v.includes("must be distinct anchors")));
  assert.ok(bad.violations.some((v) => v.includes("missing required first_imax")));
  assert.ok(bad.violations.some((v) => v.includes("missing required last_imax")));

  const negatedList = validateFightManifest({
    imax_stills: [
      {
        id: "kf1_imax",
        prompt:
          "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still on wet concrete with zero text, numbers, signage, billboards, swords, or monsters anywhere in frame.",
      },
      {
        id: "kf2_imax",
        prompt:
          "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still with weathered white-titanium armor, obsidian siege rival, storm rain, and without neon signs or billboards.",
      },
    ],
    fl2va_shots: [
      {
        id: "shot1",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        prompt:
          "Screen-left RAIJIN braces shield against Screen-right TITAN missile pods. 28mm steady push-in. 0.0-1.6s rain lashes concrete; 1.6-3.4s steam hisses; 3.4-5.1s lock-on holds.",
      },
    ],
  });
  assert.equal(negatedList.ok, true);
  assert.equal(negatedList.score, 10);
  assert.ok(getFightDirectorPlaybook().ok);
});

test("fight_director v2.0.0 playbook exposes recommendedRenderProfile and contract alias", async () => {
  assert.equal(FIGHT_DIRECTOR_CONTRACT.version, "2.0.0");
  assert.equal(FIGHT_DIRECTOR_PLAYBOOK, FIGHT_DIRECTOR_CONTRACT);

  const handler = createVideoMcpHandler();
  const res = await handler.callTool("fight_director_get_playbook", {});
  assert.equal(res.ok, true);
  assert.equal(res.version, "2.0.0");
  assert.equal(res.contract.version, "2.0.0");
  assert.deepEqual(res.recommendedRenderProfile, {
    checkpoint: "minimax-h3-fl2va-int4.safetensors",
    sampler: "lcm",
    lora: "pika_h3_flex_fl2va_v1_bf16.safetensors:1.0:branch",
    cfg: 1.0,
    atomicFramesMin: 49,
    atomicFramesMax: 73,
    defaultFrames: 61,
    fps: 24,
    useMidPins: false,
    denseQaFramesPerShot: 5,
    minPassScore: 9.5,
    maxRerollRounds: 2,
  });
  assert.deepEqual(res.contract.recommendedRenderProfile, res.recommendedRenderProfile);
  assert.match(res.playbookMarkdown, /v2\.0\.0/);
  assert.match(res.playbookMarkdown, /61f/);
});

test("fight_director_validate_manifest emits non-blocking v2.0.0 warnings for >73f and mid-frame pins", () => {
  const baseStills = [
    {
      id: "kf1_imax",
      prompt:
        "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still on a rain-lashed brutalist concrete causeway with Screen-Left white-titanium RAIJIN facing Screen-Right obsidian TITAN.",
    },
    {
      id: "kf2_imax",
      prompt:
        "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still locking Screen-Left RAIJIN raising its gunmetal tower shield against Screen-Right TITAN firing twin missile pods.",
    },
  ];

  const longAndPinned = validateFightManifest({
    imax_stills: baseStills,
    fl2va_shots: [
      {
        id: "shot_long_frames",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 125,
        prompt:
          "Screen-left RAIJIN plants rear foot and braces tower shield against Screen-right TITAN missile salvo. 28mm anamorphic steady push-in. 0.0-0.8s pods open; 0.8-1.7s rockets streak; 1.7-2.5s explosions rock shield.",
      },
      {
        id: "shot_long_duration",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        durationSec: 5.17,
        prompt:
          "Screen-left RAIJIN braces shield against Screen-right TITAN salvo. 35mm steady push-in. 0.0-1.0s storm rain; 1.0-2.0s impact sparks; 2.0-3.0s steam vents.",
      },
      {
        id: "shot_pins_high_cfg",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61,
        cfg: 3.5,
        pins: ["30:kf_mid.png"],
        prompt:
          "Screen-left RAIJIN blocks Screen-right TITAN missile burst. 28mm steady push-in. 0.0-0.8s launch; 0.8-1.7s impact; 1.7-2.5s recoil.",
      },
      {
        id: "shot_pins_only",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61,
        pins: "30:kf_mid.png",
        prompt:
          "Screen-left RAIJIN blocks Screen-right TITAN missile burst. 28mm steady push-in. 0.0-0.8s launch; 0.8-1.7s impact; 1.7-2.5s recoil.",
      },
    ],
  });

  assert.equal(longAndPinned.ok, true);
  assert.equal(longAndPinned.readyForGpu, true);
  assert.equal(longAndPinned.violations.length, 0);
  assert.ok(
    longAndPinned.warnings.some(
      (w) => w.includes("shot_long_frames") && w.includes("125f") && w.includes("61f-73f"),
    ),
  );
  assert.ok(
    longAndPinned.warnings.some(
      (w) => w.includes("shot_long_duration") && w.includes("5.17s") && w.includes("61f-73f"),
    ),
  );
  assert.ok(
    longAndPinned.warnings.some(
      (w) =>
        w.includes("shot_pins_high_cfg") &&
        w.includes("cfg (3.5 > 1.5)") &&
        w.includes("morph snap"),
    ),
  );
  assert.ok(
    longAndPinned.warnings.some(
      (w) => w.includes("shot_pins_only") && w.includes("mid-frame pins"),
    ),
  );
});

test("featured marketplace catalog and synced cairn-fight-director SKILL.md copies meet v2.0.0 invariants", () => {
  const legacyBrandRe = new RegExp(
    `${["ego", "lite"].join("-")}|${["ego", "browser"].join("-")}`,
    "i",
  );
  const marketplacePath = path.join(REPO_ROOT, "plugins", "marketplace.json");
  const rawMarketplace = fs.readFileSync(marketplacePath, "utf8");
  assert.doesNotMatch(rawMarketplace, legacyBrandRe);

  const catalog = JSON.parse(rawMarketplace);
  assert.equal(catalog.catalogVersion, "1.0.0");
  assert.equal(catalog.featuredCollection, "cairn-cinema-studio-trio");
  assert.equal(Array.isArray(catalog.plugins), true);
  assert.equal(catalog.plugins.length, 3);

  const byName = new Map(catalog.plugins.map((p) => [p.name, p]));
  assert.deepEqual([...byName.keys()], ["cairn", "cairn-3d-studio", "cairn-video-studio"]);

  const core = byName.get("cairn");
  assert.equal(core.distribution, "default_preinstalled");
  assert.equal(core.bundledInDeb, true);
  assert.equal(core.recommended, true);

  for (const studioName of ["cairn-3d-studio", "cairn-video-studio"]) {
    const entry = byName.get(studioName);
    assert.equal(entry.distribution, "marketplace_featured");
    assert.equal(entry.bundledInDeb, false);
    assert.equal(entry.recommended, true);
    assert.ok(Array.isArray(entry.mcpTools) && entry.mcpTools.length > 0);
  }

  const skillCopies = [
    path.join(REPO_ROOT, "skills", "cairn-fight-director", "SKILL.md"),
    path.join(REPO_ROOT, "plugins", "cairn", "skills", "cairn-fight-director", "SKILL.md"),
    path.join(
      REPO_ROOT,
      "plugins",
      "cairn-video-studio",
      "skills",
      "cairn-fight-director",
      "SKILL.md",
    ),
  ];
  const contents = skillCopies.map((p) => fs.readFileSync(p, "utf8"));
  assert.equal(contents[0], contents[1]);
  assert.equal(contents[0], contents[2]);
  assert.match(contents[0], /v2\.0\.0/);
  assert.match(contents[0], /61f/);
  assert.doesNotMatch(contents[0], legacyBrandRe);

  const studio3dReadme = fs.readFileSync(
    path.join(REPO_ROOT, "plugins", "cairn-3d-studio", "README.md"),
    "utf8",
  );
  const studioVideoReadme = fs.readFileSync(
    path.join(REPO_ROOT, "plugins", "cairn-video-studio", "README.md"),
    "utf8",
  );
  assert.match(studio3dReadme, /Exposed MCP tools \(17\):/);
  assert.equal(byName.get("cairn-3d-studio").mcpTools.length, 17);
  assert.match(studioVideoReadme, /## MCP Tools \(8\)/);
  assert.equal(byName.get("cairn-video-studio").mcpTools.length, 8);
  assert.ok(byName.get("cairn-video-studio").mcpTools.includes("camera_craft_get_playbook"));
  assert.ok(byName.get("cairn-video-studio").mcpTools.includes("camera_craft_validate_plan"));
});

test("fight_director v2.0.0 deep-freezes shared contract and covers validator edge cases", () => {
  assert.equal(Object.isFrozen(FIGHT_DIRECTOR_CONTRACT), true);
  assert.equal(Object.isFrozen(FIGHT_DIRECTOR_CONTRACT.decoupledPipeline), true);
  assert.equal(Object.isFrozen(FIGHT_DIRECTOR_CONTRACT.recommendedRenderProfile), true);
  assert.equal(Object.isFrozen(FIGHT_DIRECTOR_CONTRACT.antiBlooperLaws), true);
  assert.equal(
    Object.isFrozen(FIGHT_DIRECTOR_CONTRACT.antiBlooperLaws.atomicShotDurationFrames),
    true,
  );
  assert.equal(Object.isFrozen(FIGHT_DIRECTOR_CONTRACT.antiBlooperLaws.fourBeatLoop), true);
  assert.equal(Object.isFrozen(FIGHT_DIRECTOR_CONTRACT.antiBlooperLaws.threeDetailAudit), true);

  const stills = [
    {
      id: "  kf1_imax  ",
      prompt:
        "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still on a rain-lashed brutalist concrete causeway with Screen-Left weathered white-titanium RAIJIN facing Screen-Right obsidian TITAN under storm skies.",
    },
    {
      id: "kf2_imax",
      prompt:
        "Transform <Picture 1> into a photorealistic 35mm IMAX live-action film still locking Screen-Left weathered white-titanium RAIJIN raising its gunmetal tower shield against Screen-Right obsidian TITAN firing twin missile pods.",
    },
  ];
  const basePrompt =
    "Screen-left RAIJIN plants rear foot and braces tower shield against Screen-right TITAN missile salvo. 28mm anamorphic steady push-in. 0.0-0.8s launch; 0.8-1.7s impact; 1.7-2.5s recoil.";

  // Boundary values inside recommended window + empty-string pins array should emit ZERO warnings.
  const cleanBoundary = validateFightManifest({
    imax_stills: stills,
    fl2va_shots: [
      {
        id: "shot_min",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 49,
        durationSec: 2.04,
        cfg: 1.0,
        sampler: "lcm",
        pins: ["", "   "],
        prompt: basePrompt,
      },
      {
        id: "shot_max",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 73,
        durationSec: 3.1,
        cfg: 1.5,
        pins: {},
        prompt: basePrompt,
      },
    ],
  });
  assert.equal(cleanBoundary.ok, true);
  assert.equal(cleanBoundary.readyForGpu, true);
  assert.equal(cleanBoundary.violations.length, 0);
  assert.equal(cleanBoundary.warnings.length, 0);
  assert.equal(cleanBoundary.score, 10);

  // Edge-case warnings: useMidPins, object-map pins, high-CFG/Euler without pins, boundary violations.
  const edgeWarnings = validateFightManifest({
    imax_stills: stills,
    fl2va_shots: [
      {
        id: "shot_use_mid_pins",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61,
        useMidPins: true,
        prompt: basePrompt,
      },
      {
        id: "shot_obj_pins_cfg_edge",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61,
        cfg: 1.51,
        pins: { 30: "kf_mid.png" },
        prompt: basePrompt,
      },
      {
        id: "shot_euler_high_cfg",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61,
        sampler: "euler",
        cfg: 3.5,
        prompt: basePrompt,
      },
      {
        id: "shot_euler_only",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61,
        sampler: "euler_a",
        cfg: 1.0,
        prompt: basePrompt,
      },
      {
        id: "shot_under_min_frames",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 48,
        prompt: basePrompt,
      },
      {
        id: "shot_over_max_frames",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 74,
        prompt: basePrompt,
      },
      {
        id: "shot_bad_frames_and_duration",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 61.5,
        duration_sec: 3.11,
        prompt: basePrompt,
      },
      {
        id: "shot_zero_duration",
        first_imax: "kf1_imax",
        last_imax: "kf2_imax",
        frames: 0,
        durationSec: 0,
        prompt: basePrompt,
      },
    ],
  });
  assert.equal(edgeWarnings.ok, true);
  assert.equal(edgeWarnings.readyForGpu, true);
  assert.equal(edgeWarnings.violations.length, 0);
  assert.ok(edgeWarnings.warnings.some((w) => w.includes("shot_use_mid_pins") && w.includes("mid-frame pins")));
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_obj_pins_cfg_edge") && w.includes("cfg (1.51 > 1.5)"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) =>
        w.includes("shot_euler_high_cfg") &&
        w.includes("sampler='euler'") &&
        w.includes("cfg=3.5"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_euler_only") && w.includes("sampler='euler_a'"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_under_min_frames") && w.includes("48f") && w.includes("49f"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_over_max_frames") && w.includes("74f"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_bad_frames_and_duration") && w.includes("positive integer"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_bad_frames_and_duration") && w.includes("3.11s"),
    ),
  );
  assert.ok(
    edgeWarnings.warnings.some(
      (w) => w.includes("shot_zero_duration") && w.includes("must be positive"),
    ),
  );

  // Duplicate still IDs, cross-clause false negation, null inputs, and score floor clamping at 0.
  const dupAndLeak = validateFightManifest({
    imax_stills: [
      {
        id: "kf1_imax",
        prompt:
          "Transform <Picture 1> into a photorealistic 35mm IMAX still. Zero monsters in frame, while a glowing neon sign towers overhead in the rain.",
      },
      {
        id: "kf1_imax",
        prompt: "Duplicate still with missing anchor and billboard and hud text and neon sign.",
      },
      null,
    ],
    fl2va_shots: [
      {
        id: "shot_fail",
        first_imax: "missing_a",
        last_imax: "missing_b",
        prompt: "<Picture 1> pure clay 3d render blender viewport under a billboard and neon sign",
      },
    ],
  });
  assert.equal(dupAndLeak.ok, false);
  assert.equal(dupAndLeak.readyForGpu, false);
  assert.equal(dupAndLeak.score, 0);
  assert.ok(dupAndLeak.violations.some((v) => v.includes("duplicate still id 'kf1_imax'")));
  assert.ok(
    dupAndLeak.violations.some(
      (v) => v.includes("imax_stills[kf1_imax]") && v.includes("'neon sign'"),
    ),
  );

  const nullRes = validateFightManifest(null);
  assert.equal(nullRes.ok, false);
  assert.equal(nullRes.readyForGpu, false);
});
