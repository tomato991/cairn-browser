import test from "node:test";
import assert from "node:assert/strict";
import { createVideoMcpHandler } from "../src/mcp-server.mjs";
import {
  getFightDirectorPlaybook,
  validateFightManifest,
} from "../src/fight-director.mjs";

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
