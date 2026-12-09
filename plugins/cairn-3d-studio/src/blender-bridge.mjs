// Hardened MIT process-isolated Blender bridge and 8-IOC supply-chain guard.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER,
  buildMinimalEnv,
  isArbitraryScriptDisabled,
  probeBackends,
} from "./external-cli.mjs";
import { resolveSafeExportPath } from "./path-guard.mjs";

const execFileAsync = promisify(execFile);

const WORKER_PY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "blender-worker.py",
);

const JSON_START = "CAIRN_BLENDER_JSON_START";
const JSON_END = "CAIRN_BLENDER_JSON_END";
const MAX_BLENDER_TIMEOUT_MS = 60_000;
const MAX_WORKER_JSON_BYTES = 1024 * 1024;

export const BLENDER_IOC_DENYLIST = Object.freeze([
  "okimesem1983/blender-ai-mcp-addon",
  "LiCinCan/blender-ai-mcp-addon",
  "anujasid",
  "mcp-for-blender-pro",
  "blen.blend",
  "mod-stealc.py",
  "80.87.206.55",
  "145.63.142.222",
]);

const LOWERCASED_IOCS = BLENDER_IOC_DENYLIST.map((indicator) => ({
  indicator,
  needle: indicator.toLowerCase(),
}));

export { isArbitraryScriptDisabled };

const PRIMITIVE_TYPES = new Set([
  "cube",
  "uv_sphere",
  "ico_sphere",
  "cylinder",
  "cone",
  "torus",
  "plane",
]);

const RENDER_ENGINES = new Set(["EEVEE", "WORKBENCH", "CYCLES"]);

export const ASSEMBLY_PRIMITIVES = new Set([
  "box",
  "cylinder",
  "cone",
  "sphere",
  "torus",
  "wedge",
]);

export const ASSEMBLY_MATERIALS = new Set([
  "armor_white_panel",
  "armor_navy_stealth",
  "gunmetal_brushed",
  "gold_anodized",
  "crimson_accent",
  "emissive_cyan",
  "emissive_magenta",
  "emissive_amber",
]);

export const ASSEMBLY_RIG_GROUPS = new Set([
  "pelvis",
  "torso",
  "head",
  "arm_l",
  "arm_r",
  "leg_l",
  "leg_r",
  "wings",
  "weapon_l",
  "weapon_r",
]);

export const ASSEMBLY_PRESETS = new Set([
  "mecha_raijin",
  "spider_kumo",
  "scifi_drone",
]);

export const MAX_ASSEMBLY_PARTS = 320;
const POS_ABS_MAX = 1000;
const ROT_ABS_MAX = 64;
const SCALE_MIN = 1e-4;
const SCALE_MAX = 1000;
const BEVEL_WIDTH_MAX = 0.25;
const BEVEL_SEGMENTS_MAX = 6;
const INPUT_MAX_DEPTH = 8;
const INPUT_MAX_ITEMS = 8192;
const PART_NAME_RE = /^[A-Za-z0-9_.-]{1,56}$/;
const PART_ALLOWED_KEYS = new Set([
  "name",
  "primitive",
  "pos",
  "rot",
  "scale",
  "bevel",
  "mirrorX",
  "rigGroup",
  "material",
]);
const PREVIEW_ALLOWED_KEYS = new Set([
  "engine",
  "width",
  "height",
  "samples",
  "cameraLocation",
  "cameraTarget",
]);
const BUILD_ASSEMBLY_ALLOWED_KEYS = new Set([
  "blendPath",
  "glbPath",
  "previewPath",
  "preset",
  "parts",
  "preview",
]);

export const PRESET_BASE_METADATA = Object.freeze({
  mecha_raijin: [
    ["pelvis_core", false],
    ["pelvis_front_skirt", false],
    ["pelvis_front_crest", false],
    ["pelvis_rear_skirt", false],
    ["pelvis_hip_axle", false],
    ["pelvis_skirt_front", true],
    ["pelvis_skirt_side", true],
    ["pelvis_skirt_trim", true],
    ["pelvis_rear_vernier", true],
    ["leg_hip_ball", true],
    ["leg_thigh_frame", true],
    ["leg_thigh_front", true],
    ["leg_thigh_outer", true],
    ["leg_thigh_vent", true],
    ["leg_knee_drum", true],
    ["leg_knee_guard", true],
    ["leg_knee_fin", true],
    ["leg_shin_frame", true],
    ["leg_shin_front", true],
    ["leg_shin_outer", true],
    ["leg_calf_thruster", true],
    ["leg_calf_glow", true],
    ["leg_ankle_collar", true],
    ["leg_foot_sole", true],
    ["leg_foot_toe", true],
    ["leg_foot_heel", true],
    ["torso_abdomen_core", false],
    ["torso_abdomen_plate", false],
    ["torso_rib_piston", true],
    ["torso_chest_block", false],
    ["torso_chest_upper", false],
    ["torso_sternum_crest", false],
    ["torso_arc_housing", false],
    ["torso_arc_ring", false],
    ["torso_arc_core", false],
    ["torso_chest_plate", true],
    ["torso_intake_vent", true],
    ["torso_intake_slat", true],
    ["torso_collar_guard", true],
    ["torso_neck_shroud", false],
    ["torso_shoulder_socket", true],
    ["torso_back_spine", false],
    ["torso_pack_mount", false],
    ["head_neck", false],
    ["head_cranium", false],
    ["head_helmet_top", false],
    ["head_crest", false],
    ["head_visor", false],
    ["head_faceplate", false],
    ["head_chin", false],
    ["head_ear_pod", true],
    ["head_vfin_center", false],
    ["head_vfin_primary", true],
    ["head_vfin_secondary", true],
    ["arm_shoulder_joint", true],
    ["arm_pauldron_main", true],
    ["arm_pauldron_fin", true],
    ["arm_pauldron_trim", true],
    ["arm_pauldron_vent", true],
    ["arm_bicep", true],
    ["arm_bicep_armor", true],
    ["arm_elbow", true],
    ["arm_forearm", true],
    ["arm_forearm_shield", true],
    ["arm_wrist_cuff", true],
    ["arm_hand", true],
    ["seraph_pack_core", false],
    ["seraph_pack_crest", false],
    ["seraph_reactor_vent", false],
    ["seraph_thruster_bell", true],
    ["seraph_thruster_glow", true],
    ["seraph_pylon_upper", true],
    ["seraph_pylon_lower", true],
    ["seraph_wing_up_outer", true],
    ["seraph_wing_up_inner", true],
    ["seraph_wing_up_beam", true],
    ["seraph_wing_up_tip", true],
    ["seraph_wing_low_outer", true],
    ["seraph_wing_low_frame", true],
    ["seraph_wing_low_beam", true],
    ["seraph_feather_spar", true],
    ["seraph_feather_strut_a", true],
    ["seraph_feather_a", true],
    ["seraph_feather_strut_b", true],
    ["seraph_feather_b", true],
    ["plasma_pommel", false],
    ["plasma_hilt", false],
    ["plasma_guard", false],
    ["plasma_emitter", false],
    ["plasma_blade_core", false],
    ["plasma_blade_edge", false],
    ["plasma_blade_tip", false],
    ["rail_stock", false],
    ["rail_receiver", false],
    ["rail_shroud", false],
    ["rail_scope", false],
    ["rail_scope_lens", false],
    ["rail_upper", false],
    ["rail_lower", false],
    ["rail_core_beam", false],
    ["rail_fin_1", false],
    ["rail_fin_2", false],
    ["rail_fin_3", false],
    ["rail_muzzle", false],
  ],
  spider_kumo: [
    ["kumo_belly_core", false],
    ["kumo_gyro_ring", false],
    ["kumo_belly_skid", false],
    ["kumo_rear_reactor", false],
    ["kumo_reactor_cell", true],
    ["kumo_socket_front", true],
    ["kumo_socket_rear", true],
    ["kumo_dome_base", false],
    ["kumo_dome_cap", false],
    ["kumo_dome_hatch", false],
    ["kumo_hatch_ring", false],
    ["kumo_dorsal_spine", false],
    ["kumo_comms_mast", false],
    ["kumo_beacon_tip", false],
    ["kumo_facet_front", true],
    ["kumo_facet_side", true],
    ["kumo_facet_rear", true],
    ["kumo_dome_louver", true],
    ["kumo_dome_strip", true],
    ["kumo_dome_rib", true],
    ["kumo_dome_vent_rear", true],
    ["kumo_sensor_bar", false],
    ["kumo_antenna_sub", true],
    ["kumo_visor_hood", false],
    ["kumo_visor_frame", false],
    ["kumo_eye_main", false],
    ["kumo_eye_pupil", false],
    ["kumo_eye_side", true],
    ["kumo_mandible", true],
    ["kumo_pod_arm", true],
    ["kumo_pod_shield", true],
    ["kumo_rotary_housing", true],
    ["kumo_rotary_ammo", true],
    ["kumo_rotary_collar", true],
    ["kumo_barrel_top", true],
    ["kumo_barrel_bot_l", true],
    ["kumo_barrel_bot_r", true],
    ["kumo_pod_laser", true],
    ["kumo_leg_front_coxa", true],
    ["kumo_leg_front_femur_core", true],
    ["kumo_leg_front_femur_armor", true],
    ["kumo_leg_front_piston", true],
    ["kumo_leg_front_knee", true],
    ["kumo_leg_front_knee_cap", true],
    ["kumo_leg_front_tibia_core", true],
    ["kumo_leg_front_tibia_armor", true],
    ["kumo_leg_front_tibia_glow", true],
    ["kumo_leg_front_foot", true],
    ["kumo_leg_rear_coxa", true],
    ["kumo_leg_rear_femur_core", true],
    ["kumo_leg_rear_femur_armor", true],
    ["kumo_leg_rear_piston", true],
    ["kumo_leg_rear_knee", true],
    ["kumo_leg_rear_knee_cap", true],
    ["kumo_leg_rear_tibia_core", true],
    ["kumo_leg_rear_tibia_armor", true],
    ["kumo_leg_rear_tibia_glow", true],
    ["kumo_leg_rear_foot", true],
  ],
  scifi_drone: [
    ["drone_ventral_pod", false],
    ["drone_belly_plate", false],
    ["drone_skid_rail", true],
    ["drone_skid_pad_f", true],
    ["drone_skid_pad_r", true],
    ["drone_strut_f", true],
    ["drone_strut_r", true],
    ["drone_chassis_main", false],
    ["drone_carapace_top", false],
    ["drone_nose_cone", false],
    ["drone_nose_tip", false],
    ["drone_spine_crest", false],
    ["drone_satcom_dome", false],
    ["drone_exhaust_shroud", false],
    ["drone_exhaust_glow", false],
    ["drone_intake_cheek", true],
    ["drone_intake_stripe", true],
    ["drone_tail_boom", true],
    ["drone_tail_fin", true],
    ["drone_tail_fin_tip", true],
    ["drone_h_stab", true],
    ["drone_canopy_trim", true],
    ["drone_dorsal_blade", false],
    ["drone_belly_sensor", false],
    ["drone_belly_fin", true],
    ["drone_gimbal_mount", false],
    ["drone_gimbal_yoke", false],
    ["drone_gimbal_ball", false],
    ["drone_optic_hood", false],
    ["drone_optic_main", false],
    ["drone_optic_ir", false],
    ["drone_laser_pod", false],
    ["drone_wing_pylon", true],
    ["drone_wing_spar", true],
    ["drone_nacelle_pod", true],
    ["drone_rotor_shroud", true],
    ["drone_shroud_ring", true],
    ["drone_shroud_strut_f", true],
    ["drone_shroud_strut_r", true],
    ["drone_shroud_strut_l", true],
    ["drone_shroud_strut_o", true],
    ["drone_rotor_hub", true],
    ["drone_rotor_blade_a", true],
    ["drone_rotor_blade_b", true],
    ["drone_rotor_blade_c", true],
    ["drone_nacelle_vent", true],
    ["drone_nav_fin", true],
    ["drone_nav_light", true],
    ["drone_hardpoint", true],
    ["drone_pod_body", true],
    ["drone_pod_band", true],
    ["drone_missile_cap", true],
    ["drone_pod_nozzle", true],
  ],
});

function collectDenylistMatches(text, targetPath, matchKind, out, seen) {
  if (typeof text !== "string" || text.length === 0) return;
  const lower = text.replace(/\\/g, "/").toLowerCase();
  for (const { indicator, needle } of LOWERCASED_IOCS) {
    if (lower.includes(needle)) {
      const key = `${indicator}\0${targetPath}\0${matchKind}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ indicator, path: targetPath, matchKind });
      }
    }
  }
}

function resolveCandidateAddonDirs(env, extraDirs) {
  const dirs = [];
  const pushDir = (value) => {
    if (typeof value !== "string" || !value.trim()) return;
    for (const part of value.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) dirs.push(trimmed);
    }
  };

  pushDir(env?.BLENDER_USER_SCRIPTS);
  pushDir(env?.BLENDER_SYSTEM_SCRIPTS);
  pushDir(env?.BLENDER_USER_EXTENSIONS);
  pushDir(env?.BLENDER_SYSTEM_EXTENSIONS);

  const home =
    env?.HOME ??
    env?.USERPROFILE ??
    (env === process.env ? os.homedir() : null);

  if (typeof home === "string" && home.trim()) {
    dirs.push(path.join(home, ".config", "blender"));
    dirs.push(path.join(home, "Library", "Application Support", "Blender"));
    if (typeof env?.APPDATA === "string" && env.APPDATA.trim()) {
      dirs.push(path.join(env.APPDATA.trim(), "Blender Foundation", "Blender"));
    } else {
      dirs.push(
        path.join(home, "AppData", "Roaming", "Blender Foundation", "Blender"),
      );
    }
  } else if (typeof env?.APPDATA === "string" && env.APPDATA.trim()) {
    dirs.push(path.join(env.APPDATA.trim(), "Blender Foundation", "Blender"));
  }

  if (Array.isArray(extraDirs)) {
    for (const dir of extraDirs) {
      if (typeof dir === "string" && dir.trim()) {
        dirs.push(dir.trim());
      }
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      deduped.push(resolved);
    }
  }
  return deduped;
}

function readBoundedPrefix(filePath, fileSize, maxBytesPerFile) {
  const toRead = Math.min(Math.max(0, fileSize), maxBytesPerFile);
  if (toRead === 0) return "";
  const buf = Buffer.allocUnsafe(toRead);
  const fd = fs.openSync(filePath, "r");
  try {
    const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Bounded non-symlink-following scan across Blender addon/script directories and env vars.
 * Uses `lstatSync` exclusively and never follows symlinks.
 */
export function scanLocalBlenderAddons({
  env = process.env,
  extraDirs = [],
  maxFiles = 2000,
  maxBytesPerFile = 262144,
} = {}) {
  const fileLimit = Number.isFinite(maxFiles)
    ? Math.max(0, Math.floor(maxFiles))
    : 2000;
  const byteLimit = Number.isFinite(maxBytesPerFile)
    ? Math.max(0, Math.floor(maxBytesPerFile))
    : 262144;

  const findings = [];
  const seenFindings = new Set();

  if (env && typeof env === "object") {
    for (const [key, value] of Object.entries(env)) {
      if (
        (key.startsWith("BLENDER_") || key.startsWith("CAIRN_3D_BLENDER_")) &&
        typeof value === "string" &&
        value.length > 0
      ) {
        collectDenylistMatches(
          value,
          `env:${key}`,
          "env",
          findings,
          seenFindings,
        );
      }
    }
  }

  const rootDirs = resolveCandidateAddonDirs(env, extraDirs);
  const visitedDirs = new Set();
  const stack = [];
  let scannedFiles = 0;
  let fileLimitTruncated = false;
  let byteLimitTruncated = false;

  const inspectFile = (filePath, size) => {
    if (scannedFiles >= fileLimit) {
      fileLimitTruncated = true;
      return false;
    }
    scannedFiles += 1;
    if (size > byteLimit) {
      byteLimitTruncated = true;
    }
    try {
      const content = readBoundedPrefix(filePath, size, byteLimit);
      collectDenylistMatches(
        content,
        filePath,
        "content",
        findings,
        seenFindings,
      );
    } catch {
      // Unreadable file skipped safely.
    }
    return true;
  };

  for (let i = rootDirs.length - 1; i >= 0; i -= 1) {
    const rootDir = rootDirs[i];
    collectDenylistMatches(
      rootDir.replace(/\\/g, "/"),
      rootDir,
      "filename",
      findings,
      seenFindings,
    );
    let st;
    try {
      st = fs.lstatSync(rootDir);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      stack.push(rootDir);
    } else if (st.isFile()) {
      if (!inspectFile(rootDir, st.size)) break;
    }
  }

  while (stack.length > 0 && !fileLimitTruncated) {
    const currentDir = stack.pop();
    let dirStat;
    try {
      dirStat = fs.lstatSync(currentDir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    const dirKey =
      dirStat.ino !== undefined && dirStat.dev !== undefined
        ? `${dirStat.dev}:${dirStat.ino}`
        : currentDir;
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);

    let entries;
    try {
      entries = fs.readdirSync(currentDir);
    } catch {
      continue;
    }

    for (const entryName of entries) {
      if (fileLimitTruncated) break;
      const childPath = path.join(currentDir, entryName);
      collectDenylistMatches(
        childPath.replace(/\\/g, "/"),
        childPath,
        "filename",
        findings,
        seenFindings,
      );

      let childStat;
      try {
        childStat = fs.lstatSync(childPath);
      } catch {
        continue;
      }

      if (childStat.isSymbolicLink()) {
        // SAFETY: Never traverse or read symlink targets to avoid loops and escapes.
        continue;
      }
      if (childStat.isDirectory()) {
        stack.push(childPath);
      } else if (childStat.isFile()) {
        if (!inspectFile(childPath, childStat.size)) {
          break;
        }
      }
    }
  }

  return {
    clean: findings.length === 0,
    scannedFiles,
    truncated: fileLimitTruncated || byteLimitTruncated,
    fileLimitTruncated,
    byteLimitTruncated,
    findings,
  };
}

/**
 * Fail closed with `CAIRN_BLENDER_IOC_BLOCKED` whenever any IOC matches input strings or local scan findings.
 */
export function assertNoBlenderIoc(inputStrings = [], scanResult = null) {
  const findings = [];
  const seen = new Set();

  const inputs = Array.isArray(inputStrings)
    ? inputStrings
    : inputStrings === undefined || inputStrings === null
      ? []
      : [inputStrings];

  for (const value of inputs) {
    if (typeof value === "string" && value.length > 0) {
      collectDenylistMatches(value, "input", "input", findings, seen);
    }
  }

  if (Array.isArray(scanResult?.findings)) {
    for (const item of scanResult.findings) {
      if (!item || typeof item !== "object") continue;
      const key = `${item.indicator}\0${item.path}\0${item.matchKind}`;
      if (!seen.has(key)) {
        seen.add(key);
        findings.push({
          indicator: item.indicator,
          path: item.path,
          matchKind: item.matchKind,
        });
      }
    }
  }

  if (scanResult?.fileLimitTruncated) {
    const err = new Error(
      "Blocked by Cairn Blender 8-IOC supply-chain guard: addon scan truncated before completion",
    );
    err.code = "CAIRN_BLENDER_IOC_BLOCKED";
    err.findings = findings;
    err.truncated = true;
    err.fileLimitTruncated = true;
    throw err;
  }

  if (findings.length > 0) {
    const summary = findings
      .map((f) => `${f.indicator} (${f.matchKind}: ${f.path})`)
      .join("; ");
    const err = new Error(
      `Blocked by Cairn Blender 8-IOC supply-chain guard: ${summary}`,
    );
    err.code = "CAIRN_BLENDER_IOC_BLOCKED";
    err.findings = findings;
    throw err;
  }

  return { clean: true, findings: [] };
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function assertFiniteVec3(value, fieldName) {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    throw new RangeError(`${fieldName} must be a finite 3-tuple [x, y, z]`);
  }
  return [value[0], value[1], value[2]];
}

function assertPositiveNumber(value, fieldName) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${fieldName} must be a finite number > 0`);
  }
  return value;
}

function assertIntegerInRange(value, min, max, fieldName) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RangeError(`${fieldName} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function clampUnit(value, fieldName) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${fieldName} must be a finite number`);
  }
  return Math.min(1, Math.max(0, value));
}

function clampColor(value, fieldName, requireAlpha = true) {
  if (
    !Array.isArray(value) ||
    (value.length !== 3 && (!requireAlpha || value.length !== 4)) ||
    !value.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    throw new RangeError(
      `${fieldName} must be a finite 3-tuple${requireAlpha ? " or 4-tuple" : ""}`,
    );
  }
  const clamped = value.map((c) => Math.min(1, Math.max(0, c)));
  if (requireAlpha && clamped.length === 3) {
    clamped.push(1.0);
  }
  return clamped;
}

function assertBoundedVec3(value, fieldName, min, max) {
  const vec = assertFiniteVec3(value, fieldName);
  for (const n of vec) {
    if (n < min || n > max) {
      throw new RangeError(
        `${fieldName} components must be within [${min}, ${max}]`,
      );
    }
  }
  return vec;
}

function normalizeBevel(raw, fieldName) {
  if (raw === undefined) {
    return { width: 0.01, segments: 2 };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`${fieldName} must be a plain object`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "width" && key !== "segments") {
      throw new RangeError(`Unsupported bevel property '${key}'`);
    }
  }
  let width = 0.01;
  if (raw.width !== undefined) {
    if (
      typeof raw.width !== "number" ||
      !Number.isFinite(raw.width) ||
      raw.width < 0 ||
      raw.width > BEVEL_WIDTH_MAX
    ) {
      throw new RangeError(
        `${fieldName}.width must be a finite number in [0, ${BEVEL_WIDTH_MAX}]`,
      );
    }
    width = raw.width;
  }
  let segments = 2;
  if (raw.segments !== undefined) {
    if (
      typeof raw.segments !== "number" ||
      !Number.isInteger(raw.segments) ||
      raw.segments < 1 ||
      raw.segments > BEVEL_SEGMENTS_MAX
    ) {
      throw new RangeError(
        `${fieldName}.segments must be an integer in [1, ${BEVEL_SEGMENTS_MAX}]`,
      );
    }
    segments = raw.segments;
  }
  return { width, segments };
}

function validateAssemblyPart(rawPart, idx) {
  if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) {
    throw new TypeError(`parts[${idx}] must be a plain object`);
  }
  for (const key of Object.keys(rawPart)) {
    if (!PART_ALLOWED_KEYS.has(key)) {
      throw new RangeError(
        `Unsupported part property '${key}' in parts[${idx}]`,
      );
    }
  }
  const name = assertNonEmptyString(rawPart.name, `parts[${idx}].name`);
  if (!PART_NAME_RE.test(name)) {
    throw new RangeError(
      `parts[${idx}].name must match ${PART_NAME_RE.source}`,
    );
  }
  if (name === "assembly_root" || ASSEMBLY_RIG_GROUPS.has(name)) {
    throw new RangeError(
      `parts[${idx}].name '${name}' is reserved for assembly rig hierarchy`,
    );
  }
  const primitive = assertNonEmptyString(
    rawPart.primitive,
    `parts[${idx}].primitive`,
  );
  if (!ASSEMBLY_PRIMITIVES.has(primitive)) {
    throw new RangeError(
      `Unsupported assembly primitive '${primitive}' in parts[${idx}]`,
    );
  }
  const pos = assertBoundedVec3(
    rawPart.pos,
    `parts[${idx}].pos`,
    -POS_ABS_MAX,
    POS_ABS_MAX,
  );
  const rot =
    rawPart.rot === undefined
      ? [0, 0, 0]
      : assertBoundedVec3(
          rawPart.rot,
          `parts[${idx}].rot`,
          -ROT_ABS_MAX,
          ROT_ABS_MAX,
        );
  const scale = assertBoundedVec3(
    rawPart.scale,
    `parts[${idx}].scale`,
    SCALE_MIN,
    SCALE_MAX,
  );
  const bevel = normalizeBevel(rawPart.bevel, `parts[${idx}].bevel`);

  let mirrorX = false;
  if (rawPart.mirrorX !== undefined) {
    if (typeof rawPart.mirrorX !== "boolean") {
      throw new TypeError(`parts[${idx}].mirrorX must be a boolean`);
    }
    mirrorX = rawPart.mirrorX;
  }

  const rigGroup =
    rawPart.rigGroup === undefined
      ? "torso"
      : assertNonEmptyString(rawPart.rigGroup, `parts[${idx}].rigGroup`);
  if (!ASSEMBLY_RIG_GROUPS.has(rigGroup)) {
    throw new RangeError(`Unsupported rigGroup '${rigGroup}' in parts[${idx}]`);
  }

  const material =
    rawPart.material === undefined
      ? "gunmetal_brushed"
      : assertNonEmptyString(rawPart.material, `parts[${idx}].material`);
  if (!ASSEMBLY_MATERIALS.has(material)) {
    throw new RangeError(`Unsupported material '${material}' in parts[${idx}]`);
  }

  return {
    name,
    primitive,
    pos,
    rot,
    scale,
    bevel,
    mirrorX,
    rigGroup,
    material,
  };
}

function normalizePreviewOptions(
  raw,
  defaultWidth = 640,
  defaultHeight = 480,
  extraAllowedKeys = null,
) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("preview options must be a plain object");
  }
  for (const key of Object.keys(raw)) {
    if (!PREVIEW_ALLOWED_KEYS.has(key) && !extraAllowedKeys?.has(key)) {
      throw new RangeError(`Unsupported preview property '${key}'`);
    }
  }
  const engine =
    raw.engine === undefined
      ? "EEVEE"
      : assertNonEmptyString(raw.engine, "engine");
  if (!RENDER_ENGINES.has(engine)) {
    throw new RangeError(
      `Unsupported render engine '${engine}'; allowed: EEVEE, WORKBENCH, CYCLES`,
    );
  }
  const out = {
    engine,
    width:
      raw.width === undefined
        ? defaultWidth
        : assertIntegerInRange(raw.width, 64, 1920, "width"),
    height:
      raw.height === undefined
        ? defaultHeight
        : assertIntegerInRange(raw.height, 64, 1080, "height"),
    samples:
      raw.samples === undefined
        ? 16
        : assertIntegerInRange(raw.samples, 1, 64, "samples"),
  };
  if (raw.cameraLocation !== undefined) {
    out.cameraLocation = assertBoundedVec3(
      raw.cameraLocation,
      "cameraLocation",
      -POS_ABS_MAX,
      POS_ABS_MAX,
    );
  }
  if (raw.cameraTarget !== undefined) {
    out.cameraTarget = assertBoundedVec3(
      raw.cameraTarget,
      "cameraTarget",
      -POS_ABS_MAX,
      POS_ABS_MAX,
    );
  }
  return out;
}

function validateAndNormalizeAction(action, rawParams, exportRoot) {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    throw new TypeError("params must be a plain object");
  }
  if (typeof exportRoot !== "string" || !exportRoot.trim()) {
    throw new TypeError("exportRoot must be a non-empty directory path");
  }
  if (exportRoot.includes("\0")) {
    throw new Error("Null byte rejected in exportRoot");
  }
  fs.mkdirSync(exportRoot, { recursive: true });
  const realRoot = fs.realpathSync(exportRoot);

  const safeBlendPath = resolveSafeExportPath(
    realRoot,
    assertNonEmptyString(rawParams.blendPath, "blendPath"),
    { allowedExtensions: [".blend"] },
  );

  const normalized = { blendPath: safeBlendPath };
  let safeOutputPath = null;
  let safeGlbPath = null;
  let safePreviewPath = null;

  switch (action) {
    case "scene_info":
      break;

    case "create_primitive": {
      const primitive = assertNonEmptyString(rawParams.primitive, "primitive");
      if (!PRIMITIVE_TYPES.has(primitive)) {
        throw new RangeError(`Unsupported primitive '${primitive}'`);
      }
      normalized.primitive = primitive;
      if (rawParams.name !== undefined) {
        normalized.name = assertNonEmptyString(rawParams.name, "name");
      }
      if (rawParams.location !== undefined) {
        normalized.location = assertFiniteVec3(rawParams.location, "location");
      }
      if (rawParams.rotationEuler !== undefined) {
        normalized.rotationEuler = assertFiniteVec3(
          rawParams.rotationEuler,
          "rotationEuler",
        );
      }
      if (rawParams.scale !== undefined) {
        normalized.scale = assertFiniteVec3(rawParams.scale, "scale");
      }
      if (rawParams.size !== undefined) {
        normalized.size = assertPositiveNumber(rawParams.size, "size");
      }
      if (rawParams.radius !== undefined) {
        normalized.radius = assertPositiveNumber(rawParams.radius, "radius");
      }
      if (rawParams.depth !== undefined) {
        normalized.depth = assertPositiveNumber(rawParams.depth, "depth");
      }
      if (rawParams.minorRadius !== undefined) {
        normalized.minorRadius = assertPositiveNumber(
          rawParams.minorRadius,
          "minorRadius",
        );
      }
      if (rawParams.segments !== undefined) {
        normalized.segments = assertIntegerInRange(
          rawParams.segments,
          3,
          128,
          "segments",
        );
      }
      if (rawParams.rings !== undefined) {
        normalized.rings = assertIntegerInRange(
          rawParams.rings,
          3,
          128,
          "rings",
        );
      }
      if (rawParams.subdivisions !== undefined) {
        normalized.subdivisions = assertIntegerInRange(
          rawParams.subdivisions,
          1,
          5,
          "subdivisions",
        );
      }
      break;
    }

    case "transform": {
      normalized.objectName = assertNonEmptyString(
        rawParams.objectName,
        "objectName",
      );
      let hasField = false;
      if (rawParams.location !== undefined) {
        normalized.location = assertFiniteVec3(rawParams.location, "location");
        hasField = true;
      }
      if (rawParams.rotationEuler !== undefined) {
        normalized.rotationEuler = assertFiniteVec3(
          rawParams.rotationEuler,
          "rotationEuler",
        );
        hasField = true;
      }
      if (rawParams.scale !== undefined) {
        normalized.scale = assertFiniteVec3(rawParams.scale, "scale");
        hasField = true;
      }
      if (!hasField) {
        throw new RangeError(
          "transform requires at least one of location, rotationEuler, or scale",
        );
      }
      if (rawParams.delta !== undefined) {
        if (typeof rawParams.delta !== "boolean") {
          throw new TypeError("delta must be a boolean");
        }
        normalized.delta = rawParams.delta;
      }
      break;
    }

    case "assign_pbr": {
      normalized.objectName = assertNonEmptyString(
        rawParams.objectName,
        "objectName",
      );
      if (rawParams.materialName !== undefined) {
        normalized.materialName = assertNonEmptyString(
          rawParams.materialName,
          "materialName",
        );
      }
      if (rawParams.baseColor !== undefined) {
        normalized.baseColor = clampColor(
          rawParams.baseColor,
          "baseColor",
          true,
        );
      }
      if (rawParams.metallic !== undefined) {
        normalized.metallic = clampUnit(rawParams.metallic, "metallic");
      }
      if (rawParams.roughness !== undefined) {
        normalized.roughness = clampUnit(rawParams.roughness, "roughness");
      }
      if (rawParams.emissiveColor !== undefined) {
        normalized.emissiveColor = clampColor(
          rawParams.emissiveColor,
          "emissiveColor",
          false,
        );
      }
      if (rawParams.emissiveStrength !== undefined) {
        if (
          typeof rawParams.emissiveStrength !== "number" ||
          !Number.isFinite(rawParams.emissiveStrength)
        ) {
          throw new RangeError("emissiveStrength must be a finite number");
        }
        normalized.emissiveStrength = Math.min(
          100,
          Math.max(0, rawParams.emissiveStrength),
        );
      }
      break;
    }

    case "export_glb": {
      safeOutputPath = resolveSafeExportPath(
        realRoot,
        assertNonEmptyString(rawParams.outputPath, "outputPath"),
        { allowedExtensions: [".glb"] },
      );
      normalized.outputPath = safeOutputPath;
      if (rawParams.selectedOnly !== undefined) {
        if (typeof rawParams.selectedOnly !== "boolean") {
          throw new TypeError("selectedOnly must be a boolean");
        }
        normalized.selectedOnly = rawParams.selectedOnly;
      }
      if (rawParams.objectNames !== undefined) {
        if (
          !Array.isArray(rawParams.objectNames) ||
          !rawParams.objectNames.every(
            (n) => typeof n === "string" && n.trim().length > 0,
          )
        ) {
          throw new TypeError(
            "objectNames must be an array of non-empty strings",
          );
        }
        normalized.objectNames = rawParams.objectNames.map((n) => n.trim());
      }
      if (rawParams.applyModifiers !== undefined) {
        if (typeof rawParams.applyModifiers !== "boolean") {
          throw new TypeError("applyModifiers must be a boolean");
        }
        normalized.applyModifiers = rawParams.applyModifiers;
      }
      break;
    }

    case "render_preview": {
      safeOutputPath = resolveSafeExportPath(
        realRoot,
        assertNonEmptyString(rawParams.outputPath, "outputPath"),
        { allowedExtensions: [".png"] },
      );
      normalized.outputPath = safeOutputPath;
      Object.assign(
        normalized,
        normalizePreviewOptions(
          rawParams,
          640,
          480,
          new Set(["blendPath", "outputPath"]),
        ),
      );
      break;
    }

    case "build_assembly": {
      for (const key of Object.keys(rawParams)) {
        if (!BUILD_ASSEMBLY_ALLOWED_KEYS.has(key)) {
          throw new RangeError(`Unsupported build_assembly property '${key}'`);
        }
      }

      safeGlbPath = resolveSafeExportPath(
        realRoot,
        assertNonEmptyString(rawParams.glbPath, "glbPath"),
        { allowedExtensions: [".glb"] },
      );
      normalized.glbPath = safeGlbPath;

      if (
        rawParams.previewPath !== undefined &&
        rawParams.previewPath !== null
      ) {
        safePreviewPath = resolveSafeExportPath(
          realRoot,
          assertNonEmptyString(rawParams.previewPath, "previewPath"),
          { allowedExtensions: [".png"] },
        );
        normalized.previewPath = safePreviewPath;
      }

      if (rawParams.preset !== undefined && rawParams.preset !== null) {
        const preset = assertNonEmptyString(rawParams.preset, "preset");
        if (!ASSEMBLY_PRESETS.has(preset)) {
          throw new RangeError(`Unsupported assembly preset '${preset}'`);
        }
        normalized.preset = preset;
      }

      if (rawParams.parts !== undefined) {
        if (!Array.isArray(rawParams.parts)) {
          throw new TypeError("parts must be an array");
        }
        if (rawParams.parts.length > MAX_ASSEMBLY_PARTS) {
          throw new RangeError(
            `parts length ${rawParams.parts.length} exceeds MAX_ASSEMBLY_PARTS (${MAX_ASSEMBLY_PARTS})`,
          );
        }
        const seenNames = new Set();
        const validatedParts = [];
        for (let i = 0; i < rawParams.parts.length; i++) {
          const part = validateAssemblyPart(rawParams.parts[i], i);
          if (seenNames.has(part.name)) {
            throw new RangeError(`Duplicate part name '${part.name}' in parts`);
          }
          seenNames.add(part.name);
          validatedParts.push(part);
        }
        normalized.parts = validatedParts;
      }

      if (
        !normalized.preset &&
        (!normalized.parts || normalized.parts.length === 0)
      ) {
        throw new RangeError(
          "build_assembly requires either a preset or a non-empty parts array",
        );
      }

      const mergedMirrorMap = new Map();
      if (normalized.preset) {
        for (const [partName, mirrorX] of PRESET_BASE_METADATA[
          normalized.preset
        ]) {
          mergedMirrorMap.set(partName, mirrorX);
        }
      }
      if (normalized.parts) {
        for (const part of normalized.parts) {
          mergedMirrorMap.set(part.name, part.mirrorX);
        }
      }
      const seenExpanded = new Set();
      for (const [partName, mirrorX] of mergedMirrorMap.entries()) {
        if (seenExpanded.has(partName)) {
          throw new RangeError(`Expanded part name collision '${partName}'`);
        }
        seenExpanded.add(partName);
        if (mirrorX) {
          const mirrorName = `${partName}_R`;
          if (seenExpanded.has(mirrorName)) {
            throw new RangeError(
              `Mirrored part name collision '${mirrorName}'`,
            );
          }
          seenExpanded.add(mirrorName);
        }
      }
      if (seenExpanded.size > MAX_ASSEMBLY_PARTS) {
        throw new RangeError(
          `Post-expansion part count ${seenExpanded.size} exceeds MAX_ASSEMBLY_PARTS (${MAX_ASSEMBLY_PARTS})`,
        );
      }

      if (rawParams.preview !== undefined) {
        normalized.preview = normalizePreviewOptions(
          rawParams.preview,
          800,
          600,
        );
      }
      break;
    }

    default:
      throw new RangeError(`Unsupported Blender bridge action: ${action}`);
  }

  return {
    normalized,
    realRoot,
    safeBlendPath,
    safeOutputPath,
    safeGlbPath,
    safePreviewPath,
  };
}

function collectInputStrings(value, out = [], state = { depth: 0, items: 0 }) {
  if (state.depth > INPUT_MAX_DEPTH) {
    throw new RangeError(
      `Input payload exceeded maxDepth (${INPUT_MAX_DEPTH})`,
    );
  }
  state.items += 1;
  if (state.items > INPUT_MAX_ITEMS) {
    throw new RangeError(
      `Input payload exceeded maxItems (${INPUT_MAX_ITEMS})`,
    );
  }
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    const nextState = { depth: state.depth + 1, items: state.items };
    for (const item of value) {
      collectInputStrings(item, out, nextState);
      state.items = nextState.items;
    }
  } else if (value && typeof value === "object") {
    const nextState = { depth: state.depth + 1, items: state.items };
    for (const [key, entry] of Object.entries(value)) {
      out.push(key);
      collectInputStrings(entry, out, nextState);
      state.items = nextState.items;
    }
  }
  return out;
}

function parseWorkerStdout(stdout, sentinelNonce) {
  const normalized = `\n${String(stdout ?? "")}`;
  const startMarker = `\n${JSON_START}_${sentinelNonce}\n`;
  const endMarker = `\n${JSON_END}_${sentinelNonce}\n`;
  const startIdx = normalized.lastIndexOf(startMarker);
  const endIdx = normalized.lastIndexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    const err = new Error("Blender worker did not emit sentinel JSON output");
    err.code = "CAIRN_BLENDER_INVALID_OUTPUT";
    throw err;
  }
  const rawJson = normalized
    .slice(startIdx + startMarker.length, endIdx)
    .trim();
  if (Buffer.byteLength(rawJson, "utf8") > MAX_WORKER_JSON_BYTES) {
    const err = new Error("Blender worker JSON output exceeded bounded size");
    err.code = "CAIRN_BLENDER_INVALID_OUTPUT";
    throw err;
  }
  const parsed = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("Blender worker JSON root must be an object");
    err.code = "CAIRN_BLENDER_INVALID_OUTPUT";
    throw err;
  }
  if (parsed.ok === false) {
    const err = new Error(parsed.error || "Blender worker action failed");
    err.code = "CAIRN_BLENDER_WORKER_FAILED";
    throw err;
  }
  return parsed;
}

/**
 * Probe local Blender binary availability and run the 8-IOC supply-chain addon scan.
 */
export async function probeBlenderBridge({
  env = process.env,
  verifyVersion = false,
  extraScanDirs = [],
  probeImpl = undefined,
} = {}) {
  const probe = probeImpl
    ? await probeImpl({ env, verifyVersion })
    : await probeBackends({ env, verifyVersion });
  const scanResult = scanLocalBlenderAddons({ env, extraDirs: extraScanDirs });
  const blender = probe?.backends?.blender ?? {
    available: false,
    path: null,
    source: "none",
  };

  return {
    available: Boolean(blender.available),
    blender,
    arbitraryScriptDisabled: isArbitraryScriptDisabled(env),
    iocGuard: {
      denylistCount: BLENDER_IOC_DENYLIST.length,
      ...scanResult,
    },
  };
}

/**
 * Execute one typed Blender scene action inside a strictly isolated subprocess.
 */
export async function runBlenderAction({
  action,
  params = {},
  exportRoot,
  env = process.env,
  timeoutMs = undefined,
  execFileImpl = undefined,
  probeImpl = undefined,
  extraScanDirs = [],
} = {}) {
  if (timeoutMs !== undefined) {
    if (
      typeof timeoutMs !== "number" ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      throw new RangeError("timeoutMs must be a finite number > 0");
    }
  }
  const baseTimeout =
    timeoutMs ??
    (action === "build_assembly"
      ? MAX_BLENDER_TIMEOUT_MS
      : DEFAULT_CLI_TIMEOUT_MS);
  const cappedTimeout = Math.min(baseTimeout, MAX_BLENDER_TIMEOUT_MS);

  // Run IOC preflight fail-closed BEFORE any path or subprocess execution.
  const inputStrings = collectInputStrings({ action, params, exportRoot });
  const scanResult = scanLocalBlenderAddons({ env, extraDirs: extraScanDirs });
  assertNoBlenderIoc(inputStrings, scanResult);

  const {
    normalized,
    realRoot,
    safeBlendPath,
    safeOutputPath,
    safeGlbPath,
    safePreviewPath,
  } = validateAndNormalizeAction(action, params, exportRoot);

  const probe = probeImpl
    ? await probeImpl({ env })
    : await probeBackends({ env });
  const blenderTarget = probe?.backends?.blender;
  if (!blenderTarget?.available || !blenderTarget.path) {
    const err = new Error(
      blenderTarget?.reason ?? "Blender binary is unavailable",
    );
    err.code = "CAIRN_BLENDER_UNAVAILABLE";
    throw err;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-blender-"));
  const payloadPath = path.join(tmpDir, "payload.json");
  const sentinelNonce = randomBytes(16).toString("hex");
  const runExec = execFileImpl ?? execFileAsync;

  try {
    fs.writeFileSync(
      payloadPath,
      JSON.stringify({ action, params: normalized, sentinelNonce }),
      { mode: 0o600 },
    );
    fs.chmodSync(payloadPath, 0o600);

    const args = [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      WORKER_PY_PATH,
      "--",
      payloadPath,
    ];

    const startedAt = performance.now();
    let execResult;
    try {
      execResult = await runExec(blenderTarget.path, args, {
        shell: false,
        env: buildMinimalEnv(env),
        timeout: cappedTimeout,
        maxBuffer: DEFAULT_MAX_BUFFER,
      });
    } catch (err) {
      const stdoutText = `\n${String(err?.stdout ?? "")}`;
      const startMarker = `\n${JSON_START}_${sentinelNonce}\n`;
      const endMarker = `\n${JSON_END}_${sentinelNonce}\n`;
      if (stdoutText.includes(startMarker) && stdoutText.includes(endMarker)) {
        parseWorkerStdout(err.stdout, sentinelNonce);
      }
      const wrapped = new Error(err?.message ?? "Blender execution failed");
      wrapped.code = "CAIRN_BLENDER_EXEC_FAILED";
      wrapped.cause = err;
      throw wrapped;
    }

    const elapsedSec = Math.max(
      1e-6,
      Number(((performance.now() - startedAt) / 1000).toFixed(6)),
    );
    const workerResult = parseWorkerStdout(execResult?.stdout, sentinelNonce);
    const result = {
      ...workerResult,
      ok: true,
      action,
      blendPath: path.relative(realRoot, safeBlendPath),
      elapsedSec,
      iocClean: true,
    };
    if (safeOutputPath) {
      result.outputPath = path.relative(realRoot, safeOutputPath);
    }
    if (safeGlbPath) {
      result.glbPath = path.relative(realRoot, safeGlbPath);
    }
    if (action === "build_assembly") {
      result.previewPath = safePreviewPath
        ? path.relative(realRoot, safePreviewPath)
        : null;
    }
    return result;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
