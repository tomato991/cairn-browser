import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CAMERA_CRAFT_CONTRACT,
  CAMERA_MOVES_CATALOG,
  ENGINE_PROFILES,
  getCameraCraftPlaybook,
  validateCameraPlan,
} from "../src/camera-craft.mjs";
import { createVideoMcpHandler } from "../src/mcp-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

test("CAMERA_CRAFT_CONTRACT and CAMERA_MOVES_CATALOG expose 22 deep-frozen moves across 3 groups", () => {
  assert.equal(Object.isFrozen(CAMERA_CRAFT_CONTRACT), true);
  assert.equal(Object.isFrozen(CAMERA_MOVES_CATALOG), true);
  assert.equal(Object.isFrozen(ENGINE_PROFILES), true);
  assert.equal(CAMERA_CRAFT_CONTRACT.version, "1.0.0");
  assert.deepEqual(CAMERA_CRAFT_CONTRACT.defersTo, ["cairn-fight-director"]);

  assert.equal(CAMERA_MOVES_CATALOG.basic.length, 10);
  assert.equal(CAMERA_MOVES_CATALOG.orbit_follow.length, 6);
  assert.equal(CAMERA_MOVES_CATALOG.impact_transition.length, 6);
  assert.equal(CAMERA_CRAFT_CONTRACT.movesCount, 22);
});

test("camera_craft_get_playbook returns bundled SKILL.md, catalog, and contract", async () => {
  const direct = getCameraCraftPlaybook();
  assert.equal(direct.ok, true);
  assert.equal(direct.skillName, "cairn-camera-craft");
  assert.match(direct.playbookMarkdown, /lonely-dance-lab\/ai-video-guide/);
  assert.match(direct.playbookMarkdown, /cairn-fight-director/);

  const handler = createVideoMcpHandler();
  const viaMcp = await handler.callTool("camera_craft_get_playbook", {});
  assert.equal(viaMcp.ok, true);
  assert.equal(viaMcp.version, "1.0.0");
  assert.equal(viaMcp.cameraMovesCatalog.basic.length, 10);
});

test("validateCameraPlan passes clean single-take and multi-character plans", async () => {
  const singleTake = validateCameraPlan({
    engineProfile: "cloud_long_take",
    firstFrame: "<first_frame>",
    negativePrompt: "zero text, zero subtitles, zero watermarks",
    segments: [
      {
        id: "open",
        startSec: 0,
        endSec: 6,
        move: "fpv_dive",
        camera: "FPV dive plunging smoothly down between concrete towers",
        subject: "Courier sprints across flooded plaza empty-handed",
        environment: "Rain mist rises off neon-lit wet asphalt",
        pacing: "Gradual acceleration settling behind courier shoulder",
      },
      {
        id: "follow",
        startSec: 6,
        endSec: 12,
        move: "follow_behind",
        camera: "Locks one meter behind courier at matched pace",
        subject: "Courier ducks under steel shutter into courtyard",
        environment: "Hanging cables sway in wind gusts",
        pacing: "Smooth inertial tracking with light peripheral blur",
      },
      {
        id: "outro",
        startSec: 12,
        endSec: 18,
        move: "pedestal_rise",
        camera: "Vertical pedestal rise above rooftops into city skyline",
        subject: "Courier halts beside transit gate looking upward",
        environment: "Distant bridge lights shimmer through drizzle",
        pacing: "Decelerates cleanly to a steady final hold",
      },
    ],
  });
  assert.equal(singleTake.ok, true);
  assert.equal(singleTake.readyForProduction, true);
  assert.equal(singleTake.score, 10);
  assert.equal(singleTake.totalDurationSec, 18);
  assert.equal(singleTake.checkedSegments, 3);
  assert.deepEqual(singleTake.violations, []);
  assert.deepEqual(singleTake.warnings, []);

  const handler = createVideoMcpHandler();
  const multiChar = await handler.callTool("camera_craft_validate_plan", {
    plan: {
      engineProfile: "cloud_continuation",
      referenceImages: ["<ref_char_A>", "<ref_char_B>", "<ref_scene_1>"],
      aspectRatio: "16:9",
      avoid: ["zero text", "no watermarks"],
      segments: [
        {
          id: "shot_1",
          startSec: 0,
          endSec: 5,
          move: "Slow Push-In",
          camera: "Smooth forward push-in onto Character A",
          subject: "Character A holds a brass key and places it on the desk",
          environment: "Dust motes drift across sunlit timber table",
          pacing: "Measured steady push settling before cut",
        },
      ],
    },
  });
  assert.equal(multiChar.ok, true);
  assert.equal(multiChar.score, 10);
  assert.deepEqual(multiChar.warnings, []);
});

test("validateCameraPlan catches structural, conditioning, move-stacking, and engine limit violations", () => {
  const empty = validateCameraPlan({});
  assert.equal(empty.ok, false);
  assert.equal(empty.readyForProduction, false);
  assert.ok(empty.violations.some((v) => v.includes("non-empty array")));

  const bad = validateCameraPlan({
    engineProfile: "cloud_long_take",
    firstFrame: "<first_frame>",
    lastFrame: "<last_frame>",
    referenceImages: ["<ref_char_A>"],
    aspectRatio: "16:9",
    rerollCount: 3,
    segments: [
      {
        id: "seg_a",
        startSec: 0,
        endSec: 10,
        move: "slow_push_in + orbit_360",
        camera: "Push in and 360 orbit around subject",
        subject: "Runner holds a glowing orb",
        environment: "",
        pacing: "Fast",
      },
      {
        id: "seg_b",
        startSec: 12,
        endSec: 50,
        move: "unknown_move_xyz",
        camera: "Glides sideways",
        subject: "Runner stops",
        environment: "Quiet street",
        pacing: "Steady",
      },
      {
        id: "seg_c",
        startSec: 48,
        endSec: 52,
        move: "static_lock",
        camera: "Locked off",
        subject: "Runner rests",
        environment: "Quiet street",
        pacing: "Still",
      },
    ],
  });

  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some((v) => v.includes("mutual exclusion")));
  assert.ok(bad.violations.some((v) => v.includes("aspectRatio must be omitted")));
  assert.ok(bad.violations.some((v) => v.includes("stacked multiple camera moves")));
  assert.ok(bad.violations.some((v) => v.includes("missing required 4-part field 'environment'")));
  assert.ok(bad.violations.some((v) => v.includes("unknown camera move 'unknown_move_xyz'")));
  assert.ok(bad.violations.some((v) => v.includes("timeline gap")));
  assert.ok(bad.violations.some((v) => v.includes("overlaps previous segment")));
  assert.ok(bad.violations.some((v) => v.includes("exceeds cloud_long_take ceiling of 45s")));

  assert.ok(bad.warnings.some((w) => w.includes("exceeds recommended 5-8s")));
  assert.ok(bad.warnings.some((w) => w.includes("held prop has no explicit exit")));
  assert.ok(bad.warnings.some((w) => w.includes("rerollCount (3) exceeds max 2")));
  assert.ok(bad.warnings.some((w) => w.includes("zero-text / no-watermark guard")));
});

test("validateCameraPlan harmonizes minimax_h3_fl2va constraints with cairn-fight-director v2.0.0", () => {
  const cleanH3 = validateCameraPlan({
    engineProfile: "minimax_h3_fl2va",
    firstFrame: "<first_frame>",
    lastFrame: "<last_frame>",
    negativePrompt: "zero text, zero watermarks",
    segments: [
      {
        id: "beat_1",
        startSec: 0,
        endSec: 2.54,
        frames: 61,
        cfg: 1.0,
        move: "slow_push_in",
        camera: "28mm steady forward push-in",
        subject: "Hero plants rear boot and raises gunmetal shield",
        environment: "Rain shatters across wet concrete",
        pacing: "Crisp 61f atomic impact settling on last frame",
      },
    ],
  });
  assert.equal(cleanH3.ok, true);
  assert.equal(cleanH3.score, 10);
  assert.deepEqual(cleanH3.warnings, []);

  const driftingH3 = validateCameraPlan({
    engineProfile: "minimax_h3_fl2va",
    firstFrame: "<first_frame>",
    lastFrame: "<last_frame>",
    negativePrompt: "zero text",
    segments: [
      {
        id: "beat_long",
        startSec: 0,
        endSec: 5.17,
        frames: 125,
        useMidPins: true,
        cfg: 3.5,
        move: "crash_push_in",
        camera: "Rapid push-in",
        subject: "Hero lunges forward",
        environment: "Rain lashes arena",
        pacing: "Long continuous span",
      },
    ],
  });
  assert.equal(driftingH3.ok, true);
  assert.ok(driftingH3.warnings.some((w) => w.includes("73f (3.04s @ 24fps)")));
  assert.ok(driftingH3.warnings.some((w) => w.includes("mid-frame pins")));
  assert.ok(driftingH3.warnings.some((w) => w.includes("high cfg (3.5 > 1.5)")));
});

test("canonical cairn-camera-craft skill and plugin copies are real byte-identical files with MIT attribution", () => {
  const relFiles = [
    "SKILL.md",
    "LICENSE.upstream.MIT",
    path.join("references", "camera-moves.md"),
    path.join("references", "prompt-templates.md"),
    path.join("references", "engine-profiles.md"),
    path.join("references", "troubleshooting.md"),
  ];
  const roots = [
    path.join(REPO_ROOT, "skills", "cairn-camera-craft"),
    path.join(REPO_ROOT, "plugins", "cairn", "skills", "cairn-camera-craft"),
    path.join(REPO_ROOT, "plugins", "cairn-video-studio", "skills", "cairn-camera-craft"),
  ];

  for (const rel of relFiles) {
    const contents = roots.map((root) => {
      const target = path.join(root, rel);
      const stat = fs.lstatSync(target);
      assert.equal(stat.isSymbolicLink(), false, `${target} must not be a symlink`);
      assert.equal(stat.isFile(), true, `${target} must be a regular file`);
      return fs.readFileSync(target, "utf8");
    });
    assert.equal(contents[0], contents[1], `cairn plugin copy differs for ${rel}`);
    assert.equal(contents[0], contents[2], `cairn-video-studio copy differs for ${rel}`);
  }

  const license = fs.readFileSync(
    path.join(roots[0], "LICENSE.upstream.MIT"),
    "utf8",
  );
  assert.match(license, /lonely-dance-lab/);
  assert.match(license, /MIT License/);
});
