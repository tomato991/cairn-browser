import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SKILL_PATH = path.resolve(
  __dirname,
  "..",
  "skills",
  "cairn-camera-craft",
  "SKILL.md",
);

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

function trimStr(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeToken(value) {
  return trimStr(value)
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const CAMERA_MOVES_CATALOG = deepFreeze({
  basic: [
    {
      id: "static_lock",
      label: "Static Lock",
      group: "basic",
      aliases: ["static", "locked", "tripod", "fixed camera", "固定机位"],
      avoidWhen: "Subject is completely motionless",
    },
    {
      id: "slow_push_in",
      label: "Slow Push-In",
      group: "basic",
      aliases: ["push in", "slow push", "dolly in", "缓慢推进"],
      avoidWhen: "First-frame resolution is too low for tight framing",
    },
    {
      id: "crash_push_in",
      label: "Crash Push-In",
      group: "basic",
      aliases: ["crash push", "rapid push in", "snap push", "急推"],
      avoidWhen: "Calm or lyrical beats where abrupt speed clashes",
    },
    {
      id: "slow_pull_back",
      label: "Slow Pull-Back",
      group: "basic",
      aliases: ["pull back", "slow pull", "dolly out", "缓慢拉远"],
      avoidWhen: "Cluttered frame edges create background artifacts",
    },
    {
      id: "rapid_pull_back",
      label: "Rapid Pull-Back",
      group: "basic",
      aliases: ["fast pull back", "crash pull out", "急速拉远"],
      avoidWhen: "Opening on an extreme facial close-up",
    },
    {
      id: "lateral_track",
      label: "Lateral Track",
      group: "basic",
      aliases: ["truck", "slider", "crab", "lateral slide", "横移"],
      avoidWhen: "Foreground pillars occlude the subject",
    },
    {
      id: "tilt_up_down",
      label: "Tilt Up / Down",
      group: "basic",
      aliases: ["tilt up", "tilt down", "tilt", "上摇", "下摇"],
      avoidWhen: "Tilt concludes without a concrete visual anchor",
    },
    {
      id: "pan_left_right",
      label: "Pan Left / Right",
      group: "basic",
      aliases: ["pan left", "pan right", "pan", "左摇", "右摇"],
      avoidWhen: "Rotation exceeds 90 degrees and invents mismatched background",
    },
    {
      id: "pedestal_rise",
      label: "Pedestal Rise",
      group: "basic",
      aliases: ["crane up", "boom up", "vertical rise", "垂直升起"],
      avoidWhen: "Low-ceiling interior restricts vertical travel",
    },
    {
      id: "pedestal_drop",
      label: "Pedestal Drop",
      group: "basic",
      aliases: ["crane down", "boom down", "vertical drop", "垂直下降"],
      avoidWhen: "Subject sits near the top edge of the frame",
    },
  ],
  orbit_follow: [
    {
      id: "arc_half_orbit",
      label: "180-Degree Half Orbit",
      group: "orbit_follow",
      aliases: ["half orbit", "180 orbit", "arc shot", "半环绕"],
      avoidWhen: "Front product typography must stay readable",
    },
    {
      id: "orbit_360",
      label: "360-Degree Orbit",
      group: "orbit_follow",
      aliases: ["360 orbit", "full orbit", "orbit", "360度环绕", "360 度环绕"],
      avoidWhen: "Multi-person crowd scenes cause rear geometry collapse",
    },
    {
      id: "follow_behind",
      label: "Follow Behind",
      group: "orbit_follow",
      aliases: ["trailing follow", "chase behind", "后跟拍"],
      avoidWhen: "Facial expressions must be read",
    },
    {
      id: "lead_front_track",
      label: "Lead Front Track",
      group: "orbit_follow",
      aliases: ["front track", "lead track", "leading shot", "前跟拍"],
      avoidWhen: "Fast sprinting tangles legs without wider framing",
    },
    {
      id: "side_parallel_track",
      label: "Side Parallel Track",
      group: "orbit_follow",
      aliases: ["parallel track", "side follow", "tracking shot", "侧跟拍"],
      avoidWhen: "Subject is static",
    },
    {
      id: "handheld_follow",
      label: "Handheld Follow",
      group: "orbit_follow",
      aliases: ["handheld", "documentary follow", "手持跟拍"],
      avoidWhen: "Polished commercial product showcases",
    },
  ],
  impact_transition: [
    {
      id: "fpv_dive",
      label: "FPV Dive",
      group: "impact_transition",
      aliases: ["drone dive", "fpv plunge", "穿越机俯冲"],
      avoidWhen: "Extreme speed causes ground texture flicker",
    },
    {
      id: "fpv_low_skim",
      label: "FPV Low Skim",
      group: "impact_transition",
      aliases: ["low skim", "fpv skim", "穿越机贴飞"],
      avoidWhen: "Dense obstacles risk camera clipping",
    },
    {
      id: "portal_pass_through",
      label: "Portal Pass-Through",
      group: "impact_transition",
      aliases: ["pass through", "window pass", "doorway pass", "穿过门窗"],
      avoidWhen: "Aperture is too narrow or dark",
    },
    {
      id: "whip_pan",
      label: "Whip Pan",
      group: "impact_transition",
      aliases: ["swish pan", "snap pan", "甩镜头"],
      avoidWhen: "Placed mid-segment instead of segment tail",
    },
    {
      id: "dolly_zoom",
      label: "Dolly Zoom (Vertigo)",
      group: "impact_transition",
      aliases: ["vertigo", "zolly", "hitchcock zoom", "希区柯克变焦"],
      avoidWhen: "Lighthearted casual scenes",
    },
    {
      id: "bullet_time_freeze",
      label: "Bullet-Time Arc",
      group: "impact_transition",
      aliases: ["bullet time", "freeze arc", "time slice", "子弹时间"],
      avoidWhen: "Entangled multi-limb motion (prefer EDL speed ramping)",
    },
  ],
});

const MOVE_LOOKUP = new Map();
for (const moves of Object.values(CAMERA_MOVES_CATALOG)) {
  for (const move of moves) {
    MOVE_LOOKUP.set(normalizeToken(move.id), move);
    MOVE_LOOKUP.set(normalizeToken(move.label), move);
    for (const alias of move.aliases) {
      MOVE_LOOKUP.set(normalizeToken(alias), move);
    }
  }
}

export const ENGINE_PROFILES = deepFreeze({
  minimax_h3_fl2va: {
    id: "minimax_h3_fl2va",
    minFrames: 49,
    defaultFrames: 61,
    maxFrames: 73,
    fps: 24,
    maxTotalSec: 3.04,
    forbidsMidPins: true,
    recommendedSampler: "lcm",
    recommendedCfg: 1.0,
    defersTo: "cairn-fight-director",
  },
  cloud_long_take: {
    id: "cloud_long_take",
    minBeatSec: 5,
    maxBeatSec: 8,
    minTotalSec: 2,
    maxTotalSec: 45,
    previewResolution: "480P",
    finalResolutions: ["720P", "1080P"],
  },
  cloud_continuation: {
    id: "cloud_continuation",
    minTotalSec: 4,
    maxTotalSec: 30,
    maxResolution: "4K",
    supportsExtend: true,
  },
  keyframe_image: {
    id: "keyframe_image",
    resolutions: ["1K", "2K", "4K"],
    requiresZeroTextGuard: true,
  },
});

export const CAMERA_CRAFT_CONTRACT = deepFreeze({
  skill: "cairn-camera-craft",
  version: "1.0.0",
  upstreamAttribution: "lonely-dance-lab/ai-video-guide (MIT)",
  defersTo: ["cairn-fight-director"],
  composesWith: ["cairn-fight-director", "cairn-video-studio"],
  universalSlotGrammar: {
    firstFrame: "<first_frame>",
    lastFrame: "<last_frame>",
    characterRefPattern: "<ref_char_X>",
    sceneRefPattern: "<ref_scene_N>",
  },
  fourPartGrammar: ["camera", "subject", "environment", "pacing"],
  engineProfiles: ENGINE_PROFILES,
  circuitBreaker: {
    maxRerollRounds: 2,
    requireDiagnosisBeforeReroll: true,
  },
  movesCount: Object.values(CAMERA_MOVES_CATALOG).reduce(
    (sum, group) => sum + group.length,
    0,
  ),
});

const FOUR_PART_FIELDS = ["camera", "subject", "environment", "pacing"];
const STACKED_CAMERA_RE =
  /\b(?:push[- ]?in|pull[- ]?back|orbit|whip[- ]?pan|dolly[- ]?zoom|tilt\s+(?:up|down)|pan\s+(?:left|right)|fpv\s+(?:dive|skim)|lateral\s+track)\b[^.!;]*\b(?:and|while|plus|simultaneously|\+)\b[^.!;]*\b(?:push[- ]?in|pull[- ]?back|orbit|whip[- ]?pan|dolly[- ]?zoom|tilt\s+(?:up|down)|pan\s+(?:left|right)|fpv\s+(?:dive|skim)|lateral\s+track)\b/i;
const PROP_HOLD_RE =
  /\b(?:holds?|holding|carries|carrying|picks?\s+up|grabs?|grabbing|wields?|wielding)\b|拿着|拿起|手持/i;
const PROP_EXIT_RE =
  /\b(?:places?|sets?\s+down|drops?|holsters?|puts?\s+(?:down|away|into)|pockets?|exits?|leaves?|releases?|rests?|remains?\s+in\s+hand)\b|放到|放下|收起|带出/i;
const ZERO_TEXT_RE =
  /\b(?:zero|no|without|avoid)\s+(?:generated\s+)?(?:text|subtitles?|watermarks?|logos?|signage)\b|无文字|无字幕|无水印/i;

function resolveSingleMove(rawMove) {
  const key = normalizeToken(rawMove);
  return key ? (MOVE_LOOKUP.get(key) ?? null) : null;
}

function splitMoveTokens(rawMove) {
  return trimStr(rawMove)
    .split(/\s*(?:\+|,|\/|&|\band\b|\bthen\b|\bplus\b|\bwhile\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function hasMidPins(target) {
  if (!target || typeof target !== "object") return false;
  if (target.useMidPins === true) return true;
  if (Array.isArray(target.pins)) {
    return target.pins.some((p) => trimStr(p).length > 0);
  }
  if (typeof target.pins === "string") {
    return target.pins.trim().length > 0;
  }
  if (target.pins && typeof target.pins === "object") {
    return Object.values(target.pins).some((v) => trimStr(v).length > 0);
  }
  return false;
}

export function getCameraCraftPlaybook() {
  const markdown = fs.existsSync(BUNDLED_SKILL_PATH)
    ? fs.readFileSync(BUNDLED_SKILL_PATH, "utf8")
    : "";
  return {
    ok: markdown.length > 0,
    version: CAMERA_CRAFT_CONTRACT.version,
    skillName: "cairn-camera-craft",
    skillPath: path.relative(path.resolve(__dirname, ".."), BUNDLED_SKILL_PATH),
    contract: CAMERA_CRAFT_CONTRACT,
    cameraMovesCatalog: CAMERA_MOVES_CATALOG,
    playbookMarkdown: markdown,
  };
}

export function validateCameraPlan(input = {}) {
  const plan =
    input &&
    typeof input === "object" &&
    input.plan &&
    typeof input.plan === "object" &&
    !Array.isArray(input.plan)
      ? input.plan
      : input;

  const violations = [];
  const warnings = [];

  const rawProfile = trimStr(plan?.engineProfile);
  const engineProfile = rawProfile || "cloud_long_take";
  if (!Object.hasOwn(ENGINE_PROFILES, engineProfile)) {
    violations.push(
      `engineProfile '${engineProfile}' is unknown; expected one of ${Object.keys(ENGINE_PROFILES).join(", ")}`,
    );
  }

  const hasFirstFrame = trimStr(plan?.firstFrame).length > 0;
  const hasLastFrame = trimStr(plan?.lastFrame).length > 0;
  const hasRefs =
    Array.isArray(plan?.referenceImages) && plan.referenceImages.length > 0;

  if ((hasFirstFrame || hasLastFrame) && hasRefs) {
    violations.push(
      "conditioning mutual exclusion: firstFrame/lastFrame cannot be combined with referenceImages in the same task",
    );
  }
  if (hasFirstFrame && trimStr(plan?.aspectRatio).length > 0) {
    violations.push(
      "aspectRatio must be omitted when firstFrame is bound (output aspect ratio follows firstFrame)",
    );
  }

  const segments = Array.isArray(plan?.segments) ? plan.segments : [];
  if (segments.length === 0) {
    violations.push("plan.segments must be a non-empty array");
  }

  let prevEndSec = null;
  let firstStartSec = null;
  let emittedH3DurationWarning = false;
  let hasZeroTextGuard =
    ZERO_TEXT_RE.test(trimStr(plan?.negativePrompt)) ||
    (Array.isArray(plan?.avoid) &&
      plan.avoid.some((item) => ZERO_TEXT_RE.test(trimStr(item))));

  for (const [idx, seg] of segments.entries()) {
    const id = trimStr(seg?.id) || `seg_${idx + 1}`;
    const startSec =
      typeof seg?.startSec === "number" && Number.isFinite(seg.startSec)
        ? seg.startSec
        : null;
    const endSec =
      typeof seg?.endSec === "number" && Number.isFinite(seg.endSec)
        ? seg.endSec
        : null;

    if (startSec === null || startSec < 0) {
      violations.push(
        `segments[${id}]: startSec must be a finite number >= 0`,
      );
    }
    if (endSec === null || (startSec !== null && endSec <= startSec)) {
      violations.push(
        `segments[${id}]: endSec must be a finite number greater than startSec`,
      );
    }

    if (idx === 0 && startSec !== null) {
      firstStartSec = startSec;
      if (Math.abs(startSec) > 1e-6) {
        warnings.push(
          `segments[${id}]: first segment starts at ${startSec}s instead of 0s`,
        );
      }
    }

    if (prevEndSec !== null && startSec !== null) {
      if (startSec < prevEndSec - 1e-6) {
        violations.push(
          `segments[${id}]: overlaps previous segment (${startSec}s < ${prevEndSec}s)`,
        );
      } else if (startSec > prevEndSec + 1e-6) {
        violations.push(
          `segments[${id}]: timeline gap between ${prevEndSec}s and ${startSec}s; segments must be contiguous`,
        );
      }
    }
    if (endSec !== null) {
      prevEndSec = endSec;
    }

    if (Array.isArray(seg?.moves)) {
      if (seg.moves.length !== 1) {
        violations.push(
          `segments[${id}]: must specify exactly 1 primary move (found ${seg.moves.length})`,
        );
      } else {
        const resolved = resolveSingleMove(seg.moves[0]);
        if (!resolved) {
          violations.push(
            `segments[${id}]: unknown camera move '${seg.moves[0]}' not in CAMERA_MOVES_CATALOG`,
          );
        }
      }
    } else {
      const rawMove = trimStr(seg?.move ?? seg?.cameraMove ?? seg?.primaryMove);
      if (!rawMove) {
        violations.push(
          `segments[${id}]: missing required primary camera move from CAMERA_MOVES_CATALOG`,
        );
      } else {
        const direct = resolveSingleMove(rawMove);
        if (!direct) {
          const parts = splitMoveTokens(rawMove);
          const resolvedParts = parts.map(resolveSingleMove).filter(Boolean);
          if (parts.length > 1 && resolvedParts.length >= 2) {
            violations.push(
              `segments[${id}]: stacked multiple camera moves ('${rawMove}'); use exactly 1 primary move per segment`,
            );
          } else {
            violations.push(
              `segments[${id}]: unknown camera move '${rawMove}' not in CAMERA_MOVES_CATALOG`,
            );
          }
        }
      }
    }

    for (const field of FOUR_PART_FIELDS) {
      if (trimStr(seg?.[field]).length === 0) {
        violations.push(
          `segments[${id}]: missing required 4-part field '${field}'`,
        );
      }
    }

    const cameraText = trimStr(seg?.camera);
    if (cameraText && STACKED_CAMERA_RE.test(cameraText)) {
      violations.push(
        `segments[${id}]: camera description stacks multiple competing moves; isolate one primary move per segment`,
      );
    }

    const segDuration =
      startSec !== null && endSec !== null && endSec > startSec
        ? Number((endSec - startSec).toFixed(4))
        : null;

    if (engineProfile === "minimax_h3_fl2va") {
      const frames =
        typeof seg?.frames === "number" && Number.isFinite(seg.frames)
          ? seg.frames
          : null;
      const cfg =
        typeof seg?.cfg === "number" && Number.isFinite(seg.cfg)
          ? seg.cfg
          : null;
      if (frames !== null && frames > 73) {
        emittedH3DurationWarning = true;
        warnings.push(
          `segments[${id}]: frames (${frames}) exceeds 73f (3.04s @ 24fps) minimax_h3_fl2va ceiling; defer combat sequencing to cairn-fight-director 49f-73f beats`,
        );
      } else if (frames !== null && frames < 49) {
        warnings.push(
          `segments[${id}]: frames (${frames}) is below 49f minimax_h3_fl2va atomic floor; prefer 61f-73f @ 24fps`,
        );
      } else if (segDuration !== null && segDuration > 3.04 + 1e-6) {
        emittedH3DurationWarning = true;
        warnings.push(
          `segments[${id}]: duration (${segDuration}s) exceeds 3.04s (73f @ 24fps) minimax_h3_fl2va ceiling; defer combat sequencing to cairn-fight-director`,
        );
      }
      if (hasMidPins(seg)) {
        warnings.push(
          `segments[${id}]: mid-frame pins violate cairn-fight-director v2.0.0 first+last frame only law`,
        );
      }
      if (cfg !== null && cfg > 1.5) {
        warnings.push(
          `segments[${id}]: high cfg (${cfg} > 1.5) conflicts with cairn-fight-director Pika 6-step LCM cfg=1.0 profile`,
        );
      }
    } else if (
      engineProfile === "cloud_long_take" &&
      segDuration !== null &&
      segDuration > 8 + 1e-6
    ) {
      warnings.push(
        `segments[${id}]: segment duration (${segDuration}s) exceeds recommended 5-8s beat window`,
      );
    }

    const subjectText = trimStr(seg?.subject);
    const pacingText = trimStr(seg?.pacing);
    const hasPropList =
      (Array.isArray(seg?.props) && seg.props.length > 0) ||
      trimStr(seg?.props).length > 0;
    if (hasPropList || PROP_HOLD_RE.test(subjectText)) {
      const hasExit =
        trimStr(seg?.propExit).length > 0 ||
        PROP_EXIT_RE.test(subjectText) ||
        PROP_EXIT_RE.test(pacingText);
      if (!hasExit) {
        warnings.push(
          `segments[${id}]: held prop has no explicit exit or resting placement`,
        );
      }
    }

    if (
      !hasZeroTextGuard &&
      (ZERO_TEXT_RE.test(trimStr(seg?.negativePrompt)) ||
        (Array.isArray(seg?.avoid) &&
          seg.avoid.some((item) => ZERO_TEXT_RE.test(trimStr(item)))))
    ) {
      hasZeroTextGuard = true;
    }
  }

  const totalDurationSec =
    segments.length > 0 && firstStartSec !== null && prevEndSec !== null
      ? Number(Math.max(0, prevEndSec - firstStartSec).toFixed(4))
      : 0;

  if (engineProfile === "cloud_long_take" && totalDurationSec > 45 + 1e-6) {
    violations.push(
      `total duration (${totalDurationSec}s) exceeds cloud_long_take ceiling of 45s`,
    );
  }
  if (engineProfile === "cloud_continuation" && totalDurationSec > 30 + 1e-6) {
    violations.push(
      `total duration (${totalDurationSec}s) exceeds cloud_continuation ceiling of 30s`,
    );
  }
  if (engineProfile === "minimax_h3_fl2va") {
    if (hasMidPins(plan)) {
      warnings.push(
        "plan mid-frame pins violate cairn-fight-director v2.0.0 first+last frame only law",
      );
    }
    if (totalDurationSec > 3.04 + 1e-6 && !emittedH3DurationWarning) {
      warnings.push(
        `total duration (${totalDurationSec}s) exceeds minimax_h3_fl2va 73f (3.04s @ 24fps) atomic ceiling; defer combat sequencing to cairn-fight-director`,
      );
    }
  }

  if (
    typeof plan?.rerollCount === "number" &&
    Number.isFinite(plan.rerollCount) &&
    plan.rerollCount > 2
  ) {
    warnings.push(
      `rerollCount (${plan.rerollCount}) exceeds max 2 surgical rerolls; pause and re-segment, simplify action, or switch camera move`,
    );
  }

  if (!hasZeroTextGuard) {
    warnings.push(
      "missing explicit zero-text / no-watermark guard in negativePrompt or avoid list",
    );
  }

  const penalty = violations.length * 1.5 + warnings.length * 0.25;
  const score = Number(Math.max(0, 10 - penalty).toFixed(2));
  const ok = violations.length === 0;

  return {
    ok,
    readyForProduction: ok,
    engineProfile,
    score,
    totalDurationSec,
    checkedSegments: segments.length,
    violations,
    warnings,
  };
}
