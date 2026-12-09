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
});
