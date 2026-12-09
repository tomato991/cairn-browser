import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SKILL_PATH = path.resolve(
  __dirname,
  "..",
  "skills",
  "cairn-fight-director",
  "SKILL.md",
);

const FORBIDDEN_TEXT_TERMS = [
  "billboard",
  "neon sign",
  "kanji sign",
  "storefront sign",
  "hud text",
  "subtitle overlay",
];

const FORBIDDEN_FL2VA_LEAKS = [
  "<picture 1>",
  "pure clay",
  "clay white-model",
  "3d render",
  "blender viewport",
];

const TIMECODE_RE = /\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s*s/i;

function hasUnnegatedForbiddenTerm(lowerText, term) {
  let idx = lowerText.indexOf(term);
  while (idx !== -1) {
    const prefix = lowerText.slice(Math.max(0, idx - 140), idx);
    const negMatch = /\b(?:zero|no|without|avoid|ban|never)\b([^.!;]*)$/.exec(
      prefix,
    );
    const negated =
      negMatch !== null &&
      !/,\s*(?:while|but|although|whereas|yet|however)\b/.test(negMatch[1]);
    if (!negated) return true;
    idx = lowerText.indexOf(term, idx + term.length);
  }
  return false;
}

export const FIGHT_DIRECTOR_CONTRACT = Object.freeze({
  skill: "cairn-fight-director",
  version: "2.0.0",
  decoupledPipeline: Object.freeze([
    "Stage 1A (Left Pane, Three.js From Zero): Build ONLY static clay battle arena from empty grid (ZERO fighters inside).",
    "Stage 1B (Right Pane, Blender From Zero): Build articulated clay fighters from empty scene and export named-pivot .glb files.",
    "Stage 2 (Unified Assembly): Merge static arena + exported .glb fighters into one scene, articulate combat beats with floor clamping y>=0, and capture 1280x704 clay storyboards.",
    "Stage 3 (Pre-GPU QA + Manifest Validation): Verify unobstructed framing, 180-degree axis lock, and call fight_director_validate_manifest until readyForGpu === true.",
    "Stage 4 (H3 Lookdev -> Atomic 61f-73f FL2VA + 32kHz Audio -> Dense 5-Frame Per-Shot QA & Surgical Auto-Reroll -> HyperFrames Broadcast Cut -> Cairn 1x Playback).",
  ]),
  recommendedRenderProfile: Object.freeze({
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
  }),
  antiBlooperLaws: Object.freeze({
    zeroTextArena: true,
    strict180DegreeAxis: true,
    chainedAnchorContinuity: true,
    observableVerbsOnly: true,
    atomicShotDurationFrames: Object.freeze({
      min: 49,
      default: 61,
      max: 73,
      fps: 24,
    }),
    forbidMidFramePins: true,
    denseQaFramesPerShot: 5,
    minPassScore: 9.5,
    maxRerollRounds: 2,
    fourBeatLoop: Object.freeze([
      "Setup",
      "Impact",
      "Environmental Reaction",
      "Recovery",
    ]),
    threeDetailAudit: Object.freeze([
      "Environmental Pressure",
      "Physical Micro-Action",
      "Timecoded 32kHz Sound Anchor",
    ]),
  }),
});

export const FIGHT_DIRECTOR_PLAYBOOK = FIGHT_DIRECTOR_CONTRACT;

export function getFightDirectorPlaybook() {
  const markdown = fs.existsSync(BUNDLED_SKILL_PATH)
    ? fs.readFileSync(BUNDLED_SKILL_PATH, "utf8")
    : "";
  return {
    ok: markdown.length > 0,
    version: FIGHT_DIRECTOR_CONTRACT.version,
    skillName: "cairn-fight-director",
    skillPath: path.relative(path.resolve(__dirname, ".."), BUNDLED_SKILL_PATH),
    contract: FIGHT_DIRECTOR_CONTRACT,
    recommendedRenderProfile: FIGHT_DIRECTOR_CONTRACT.recommendedRenderProfile,
    playbookMarkdown: markdown,
  };
}

export function validateFightManifest(input = {}) {
  const manifest =
    input &&
    typeof input === "object" &&
    input.manifest &&
    typeof input.manifest === "object"
      ? input.manifest
      : input;

  const stills = Array.isArray(manifest?.imax_stills)
    ? manifest.imax_stills
    : [];
  const shots = Array.isArray(manifest?.fl2va_shots)
    ? manifest.fl2va_shots
    : [];
  const violations = [];
  const warnings = [];

  if (stills.length === 0) {
    violations.push("manifest.imax_stills must be a non-empty array");
  }
  if (shots.length === 0) {
    violations.push("manifest.fl2va_shots must be a non-empty array");
  }

  const stillIds = new Set();
  for (const [idx, s] of stills.entries()) {
    const rawId = typeof s?.id === "string" ? s.id.trim() : s?.id;
    const id = String(rawId || `still_${idx + 1}`);
    const prompt = String(s?.prompt ?? "");
    const lower = prompt.toLowerCase();
    if (stillIds.has(id)) {
      violations.push(`imax_stills[${id}]: duplicate still id '${id}'`);
    }
    stillIds.add(id);

    if (!prompt.includes("<Picture 1>")) {
      violations.push(
        `imax_stills[${id}]: missing required <Picture 1> geometry anchor`,
      );
    }
    if (prompt.trim().split(/\s+/).length < 25) {
      warnings.push(
        `imax_stills[${id}]: prompt is unusually short (<25 words)`,
      );
    }
    for (const term of FORBIDDEN_TEXT_TERMS) {
      if (hasUnnegatedForbiddenTerm(lower, term)) {
        violations.push(
          `imax_stills[${id}]: forbidden text/signage artifact term '${term}'`,
        );
      }
    }
  }

  for (const [idx, sh] of shots.entries()) {
    const id = String(sh?.id ?? `shot_${idx + 1}`);
    const prompt = String(sh?.prompt ?? "");
    const lower = prompt.toLowerCase();

    const firstImax =
      typeof sh?.first_imax === "string" ? sh.first_imax.trim() : "";
    const lastImax =
      typeof sh?.last_imax === "string" ? sh.last_imax.trim() : "";
    if (!firstImax) {
      violations.push(`fl2va_shots[${id}]: missing required first_imax anchor`);
    } else if (!stillIds.has(firstImax)) {
      violations.push(
        `fl2va_shots[${id}]: first_imax '${firstImax}' not found in imax_stills`,
      );
    }
    if (!lastImax) {
      violations.push(`fl2va_shots[${id}]: missing required last_imax anchor`);
    } else if (!stillIds.has(lastImax)) {
      violations.push(
        `fl2va_shots[${id}]: last_imax '${lastImax}' not found in imax_stills`,
      );
    }
    if (firstImax && lastImax && firstImax === lastImax) {
      violations.push(
        `fl2va_shots[${id}]: first_imax and last_imax must be distinct anchors ('${firstImax}')`,
      );
    }
    for (const leak of FORBIDDEN_FL2VA_LEAKS) {
      if (lower.includes(leak)) {
        violations.push(
          `fl2va_shots[${id}]: forbidden clay/anchor leak '${leak}' in FL2VA motion prompt`,
        );
      }
    }
    for (const term of FORBIDDEN_TEXT_TERMS) {
      if (hasUnnegatedForbiddenTerm(lower, term)) {
        violations.push(
          `fl2va_shots[${id}]: forbidden text/signage artifact term '${term}'`,
        );
      }
    }
    if (!TIMECODE_RE.test(prompt)) {
      warnings.push(
        `fl2va_shots[${id}]: missing explicit timecoded sound cue (e.g. 0.0-0.8s, 0.8-1.7s, 1.7-2.5s)`,
      );
    }

    const frames =
      typeof sh?.frames === "number" && Number.isFinite(sh.frames)
        ? sh.frames
        : null;
    const durationSec =
      typeof sh?.durationSec === "number" && Number.isFinite(sh.durationSec)
        ? sh.durationSec
        : typeof sh?.duration_sec === "number" &&
            Number.isFinite(sh.duration_sec)
          ? sh.duration_sec
          : null;

    let warnedLongDuration = false;
    if (frames !== null) {
      if (frames <= 0 || !Number.isInteger(frames)) {
        warnings.push(
          `fl2va_shots[${id}]: frames (${frames}) must be a positive integer within 49f-73f (default 61f @ 24fps)`,
        );
      } else if (frames < 49) {
        warnings.push(
          `fl2va_shots[${id}]: shot length (${frames}f) is below the 49f atomic combat floor; prefer 61f-73f atomic beats @ 24fps`,
        );
      } else if (frames > 73) {
        warnedLongDuration = true;
        warnings.push(
          `fl2va_shots[${id}]: shot length (${frames}f) exceeds 73f (3.04s @ 24fps) atomic combat ceiling, increasing mid-clip FL2VA morphing/blooper risk; split into 61f-73f atomic beats`,
        );
      }
    }
    if (durationSec !== null) {
      if (durationSec <= 0) {
        warnings.push(
          `fl2va_shots[${id}]: durationSec (${durationSec}s) must be positive (recommended 2.04s-3.04s / 49f-73f @ 24fps)`,
        );
      } else if (durationSec > 3.1 && !warnedLongDuration) {
        warnings.push(
          `fl2va_shots[${id}]: shot length (${durationSec}s) exceeds 73f (3.04s @ 24fps) atomic combat ceiling, increasing mid-clip FL2VA morphing/blooper risk; split into 61f-73f atomic beats`,
        );
      }
    }

    const hasPins =
      sh?.useMidPins === true ||
      (Array.isArray(sh?.pins) &&
        sh.pins.some((p) => String(p ?? "").trim().length > 0)) ||
      (typeof sh?.pins === "string" && sh.pins.trim().length > 0) ||
      (sh?.pins !== null &&
        typeof sh?.pins === "object" &&
        !Array.isArray(sh?.pins) &&
        Object.values(sh.pins).some((v) => String(v ?? "").trim().length > 0));
    const cfg =
      typeof sh?.cfg === "number" && Number.isFinite(sh.cfg) ? sh.cfg : null;
    const sampler =
      typeof sh?.sampler === "string" ? sh.sampler.trim().toLowerCase() : "";
    const isEuler = sampler === "euler" || sampler.startsWith("euler_");
    if (hasPins && cfg !== null && cfg > 1.5) {
      warnings.push(
        `fl2va_shots[${id}]: combining mid-frame pins with high cfg (${cfg} > 1.5) causes temporal stalling and late-frame morph snap (RTX 3080 ablation: B=8.9/10, C=8.0/10 at 4.9x GPU cost vs A=9.5/10 with first+last frame ONLY and Pika 6-step LCM cfg=1.0)`,
      );
    } else if (hasPins) {
      warnings.push(
        `fl2va_shots[${id}]: mid-frame pins risk temporal stalling and late-frame morph snap (RTX 3080 ablation: B=8.9/10, C=8.0/10 vs A=9.5/10); prefer first+last frame ONLY with Pika 6-step LCM cfg=1.0`,
      );
    } else if ((cfg !== null && cfg > 1.5) || isEuler) {
      const detail = [
        isEuler ? `sampler='${sampler}'` : null,
        cfg !== null && cfg > 1.5 ? `cfg=${cfg}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      warnings.push(
        `fl2va_shots[${id}]: high-CFG / multi-step Euler setting (${detail}) increases GPU cost and morph-snap risk (RTX 3080 ablation: C=8.0/10 at 4.9x GPU time vs A=9.5/10); prefer Pika 6-step LCM with cfg=1.0`,
      );
    }
  }

  const penalty = violations.length * 1.5 + warnings.length * 0.25;
  const score = Number(Math.max(0, 10 - penalty).toFixed(2));
  const ok = violations.length === 0;

  return {
    ok,
    readyForGpu: ok,
    score,
    checkedStills: stills.length,
    checkedShots: shots.length,
    violations,
    warnings,
  };
}
