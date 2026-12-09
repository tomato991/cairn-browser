// Hardened zero-shell wrapper for MiniMax H3 (sfumato-ai/tela) neural cinema rendering.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { DEFAULT_MAX_BUFFER, buildTelaMinimalEnv } from "./external-cli.mjs";
import { resolveSafeExportPath } from "./path-guard.mjs";

const execFileAsync = promisify(execFile);

export const H3_DOCTOR_TIMEOUT_MS = 10_000;
export const DEFAULT_H3_RENDER_TIMEOUT_MS = 900_000;
export const MAX_H3_RENDER_TIMEOUT_MS = 1_800_000;
export const DEFAULT_H3_WIDTH = 1280;
export const DEFAULT_H3_HEIGHT = 704;
export const MIN_H3_DIM = 512;
export const MAX_H3_WIDTH = 1920;
export const MAX_H3_HEIGHT = 1088;
export const DEFAULT_H3_FRAMES = 124;
export const MIN_H3_FRAMES = 22;
export const MAX_H3_FRAMES = 243;
export const MAX_H3_SHOTS = 8;
export const DEFAULT_H3_VRAM_BUDGET = "8gb";
export const DEFAULT_H3_RAM_BUDGET = "25gb";
export const DEFAULT_H3_SPILL_DIR = "/var/tmp/tela-spill";
export const DEFAULT_H3_PRESET = "fl2va-pika-6step";
export const DEFAULT_H3_AUDIO_MODE = "generate";

const FRAME_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const OUTPUT_EXTENSIONS = new Set([".mp4"]);
const AUDIO_MODES = new Set(["generate", "none"]);
const BUDGET_RE = /^[0-9]+(mb|gb)$/i;
const PICTURE_TAG_RE = /<\s*Picture\s*\d+\s*>/i;

const SHARED_PREFIX_ARGS = Object.freeze([
  "render",
  "--checkpoint",
  "minimax-h3-fl2va-int4.safetensors",
  "--quant",
  "dit=w4a8",
  "--quant",
  "text=w4a8",
  "--quant",
  "attn=int8",
  "--quant",
  "vae-video-dec=int8",
  "--spark",
  "on",
]);

export const H3_PRESET_ARGS = Object.freeze({
  "fl2va-pika-6step": Object.freeze([
    "--lora",
    "none",
    "--lora",
    "pika_h3_flex_fl2va_v1_bf16.safetensors:1.0:branch",
    "--sampler",
    "lcm",
    "--cfg",
    "1.0",
    "--shift",
    "12/3",
    "--knots",
    "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
  ]),
  "fl2va-turbo-8step": Object.freeze([
    "--lora",
    "none",
    "--lora",
    "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors:1.0:branch",
    "--sampler",
    "euler",
    "--cfg",
    "1.0",
    "--shift",
    "6/3",
    "--knots",
    "1.0,0.976744,0.947368,0.909091,0.857143,0.782609,0.666667,0.461538,0.0",
  ]),
  "fl2va-base-25step": Object.freeze([
    "--lora",
    "none",
    "--sampler",
    "euler",
    "--steps",
    "25",
    "--cfg",
    "1.0",
    "--shift",
    "6/3",
  ]),
});

function createH3Error(code, message, cause = undefined) {
  const err = new Error(message);
  err.code = code;
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveTelaBin(env) {
  const configured = env?.CAIRN_H3_TELA_BIN;
  if (configured !== undefined && configured !== null && configured !== "") {
    if (typeof configured !== "string" || !configured.trim()) {
      throw createH3Error(
        "CAIRN_H3_INVALID_ARGS",
        "CAIRN_H3_TELA_BIN must be a non-empty binary path or command name",
      );
    }
    if (configured.includes("\0")) {
      throw createH3Error(
        "CAIRN_H3_INVALID_ARGS",
        "Null byte rejected in CAIRN_H3_TELA_BIN",
      );
    }
    return configured.trim();
  }
  return "tela";
}

function validateDimension(value, label, max, fallback) {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_H3_DIM ||
    value > max ||
    value % 32 !== 0
  ) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `${label} must be an integer multiple of 32 in [${MIN_H3_DIM}, ${max}]`,
    );
  }
  return value;
}

function validateBudget(value, label, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !BUDGET_RE.test(value.trim())) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `${label} must match /^[0-9]+(mb|gb)$/i`,
    );
  }
  return value.trim();
}

function validateSpillDir(value) {
  if (value === undefined) return DEFAULT_H3_SPILL_DIR;
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      "spillDir must be a non-empty directory path without null bytes",
    );
  }
  return value.trim();
}

function validateTimeoutMs(value) {
  if (value === undefined) return DEFAULT_H3_RENDER_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      "timeoutMs must be a finite positive number",
    );
  }
  return Math.min(value, MAX_H3_RENDER_TIMEOUT_MS);
}

function resolveSafePathOrReject(realRoot, relPath, allowedExtensions) {
  try {
    return resolveSafeExportPath(realRoot, relPath, { allowedExtensions });
  } catch (err) {
    throw createH3Error("CAIRN_H3_INVALID_ARGS", err.message, err);
  }
}

function validateKeyframe(realRoot, framePath, fieldName) {
  const safePath = resolveSafePathOrReject(
    realRoot,
    framePath,
    FRAME_EXTENSIONS,
  );
  let stat;
  try {
    stat = fs.statSync(safePath);
  } catch {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `${fieldName} does not exist inside exportRoot: ${framePath}`,
    );
  }
  if (!stat.isFile()) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `${fieldName} is not a regular file: ${framePath}`,
    );
  }
  return safePath;
}

function normalizeShot(shot, index, realRoot) {
  if (!isPlainObject(shot)) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `shots[${index}] must be an object`,
    );
  }
  if (
    typeof shot.prompt !== "string" ||
    !shot.prompt.trim() ||
    shot.prompt.includes("\0")
  ) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `shots[${index}].prompt must be a non-empty string`,
    );
  }
  const prompt = shot.prompt.trim();

  let name;
  if (shot.name !== undefined) {
    if (
      typeof shot.name !== "string" ||
      !shot.name.trim() ||
      shot.name.includes("\0")
    ) {
      throw createH3Error(
        "CAIRN_H3_INVALID_ARGS",
        `shots[${index}].name must be a non-empty string`,
      );
    }
    name = shot.name.trim();
  }

  const frames = shot.frames === undefined ? DEFAULT_H3_FRAMES : shot.frames;
  if (
    typeof frames !== "number" ||
    !Number.isInteger(frames) ||
    frames < MIN_H3_FRAMES ||
    frames > MAX_H3_FRAMES
  ) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `shots[${index}].frames must be an integer in [${MIN_H3_FRAMES}, ${MAX_H3_FRAMES}]`,
    );
  }

  let seed;
  if (shot.seed !== undefined) {
    if (typeof shot.seed !== "number" || !Number.isInteger(shot.seed)) {
      throw createH3Error(
        "CAIRN_H3_INVALID_ARGS",
        `shots[${index}].seed must be an integer`,
      );
    }
    seed = shot.seed;
  }

  const firstFrame =
    shot.firstFrame !== undefined && shot.firstFrame !== null
      ? validateKeyframe(
          realRoot,
          shot.firstFrame,
          `shots[${index}].firstFrame`,
        )
      : undefined;
  const lastFrame =
    shot.lastFrame !== undefined && shot.lastFrame !== null
      ? validateKeyframe(realRoot, shot.lastFrame, `shots[${index}].lastFrame`)
      : undefined;

  if ((firstFrame || lastFrame) && PICTURE_TAG_RE.test(prompt)) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `shots[${index}].prompt must not contain '<Picture 1>' when firstFrame/lastFrame is provided; FL2VA passes keyframes via first_frame/last_frame`,
    );
  }

  const normalized = { prompt, frames };
  // tela v0.5.16 strictly rejects unknown shot JSON keys (e.g. "name"); validate `name` for MCP callers but omit from tela payload.
  void name;
  if (seed !== undefined) normalized.seed = seed;
  // INVARIANT: disable cross-cut latent chaining whenever a keyframe is pinned.
  if (firstFrame !== undefined) {
    normalized.first_frame = firstFrame;
    normalized.chain = false;
  }
  if (lastFrame !== undefined) {
    normalized.last_frame = lastFrame;
  }
  return normalized;
}

function validateRenderArgs(args, env, exportRoot) {
  if (!isPlainObject(args)) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      "renderH3Storyboard arguments must be an object",
    );
  }

  const rawRoot =
    exportRoot || env?.CAIRN_3D_EXPORT_ROOT?.trim() || process.cwd();
  if (
    typeof rawRoot !== "string" ||
    !rawRoot.trim() ||
    rawRoot.includes("\0")
  ) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      "exportRoot must be a non-empty directory path without null bytes",
    );
  }
  fs.mkdirSync(rawRoot, { recursive: true });
  const realRoot = fs.realpathSync(rawRoot);

  if (
    !Array.isArray(args.shots) ||
    args.shots.length < 1 ||
    args.shots.length > MAX_H3_SHOTS
  ) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `shots must be an array with 1..${MAX_H3_SHOTS} items`,
    );
  }
  const shots = args.shots.map((shot, i) => normalizeShot(shot, i, realRoot));

  const safeOutputPath = resolveSafePathOrReject(
    realRoot,
    args.outputPath,
    OUTPUT_EXTENSIONS,
  );

  const width = validateDimension(
    args.width,
    "width",
    MAX_H3_WIDTH,
    DEFAULT_H3_WIDTH,
  );
  const height = validateDimension(
    args.height,
    "height",
    MAX_H3_HEIGHT,
    DEFAULT_H3_HEIGHT,
  );

  const audioMode = args.audioMode ?? DEFAULT_H3_AUDIO_MODE;
  if (typeof audioMode !== "string" || !AUDIO_MODES.has(audioMode)) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      "audioMode must be 'generate' or 'none'",
    );
  }

  const preset = args.preset ?? DEFAULT_H3_PRESET;
  if (typeof preset !== "string" || !Object.hasOwn(H3_PRESET_ARGS, preset)) {
    throw createH3Error(
      "CAIRN_H3_INVALID_ARGS",
      `preset must be one of: ${Object.keys(H3_PRESET_ARGS).join(", ")}`,
    );
  }

  return {
    realRoot,
    shots,
    safeOutputPath,
    width,
    height,
    audioMode,
    preset,
    vramBudget: validateBudget(
      args.vramBudget,
      "vramBudget",
      DEFAULT_H3_VRAM_BUDGET,
    ),
    ramBudget: validateBudget(
      args.ramBudget,
      "ramBudget",
      DEFAULT_H3_RAM_BUDGET,
    ),
    spillDir: validateSpillDir(args.spillDir),
    timeoutMs: validateTimeoutMs(args.timeoutMs),
  };
}

/**
 * Probe MiniMax H3 (`sfumato-ai/tela`) availability via `tela doctor --json`.
 * Fails closed when the binary is missing or returns non-JSON output.
 */
export async function probeH3Engine({
  env = process.env,
  execFileImpl = undefined,
} = {}) {
  let bin;
  try {
    bin = resolveTelaBin(env);
  } catch (err) {
    return {
      available: false,
      ok: false,
      version: null,
      gpu: null,
      models: null,
      reason: err.message,
    };
  }

  const runExec = execFileImpl ?? execFileAsync;
  let stdout;
  try {
    const res = await runExec(bin, ["doctor", "--json"], {
      shell: false,
      env: buildTelaMinimalEnv(env),
      timeout: H3_DOCTOR_TIMEOUT_MS,
      maxBuffer: DEFAULT_MAX_BUFFER,
    });
    stdout = res?.stdout;
  } catch (err) {
    const errStdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
    if (err?.code !== "ENOENT" && errStdout.startsWith("{")) {
      stdout = errStdout;
    } else {
      const reason =
        err?.code === "ENOENT"
          ? `tela binary unavailable: ${bin}`
          : err?.message || "tela doctor execution failed";
      return {
        available: false,
        ok: false,
        version: null,
        gpu: null,
        models: null,
        reason,
      };
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? "").trim());
  } catch {
    return {
      available: false,
      ok: false,
      version: null,
      gpu: null,
      models: null,
      reason: "Invalid JSON output from tela doctor --json",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      available: false,
      ok: false,
      version: null,
      gpu: null,
      models: null,
      reason: "Invalid doctor payload shape from tela doctor --json",
    };
  }

  const ok =
    typeof parsed.ok === "boolean"
      ? parsed.ok
      : parsed.status
        ? parsed.status === "ok"
        : true;

  return {
    available: true,
    ok,
    version: parsed.version ?? parsed.tela_version ?? null,
    gpu: parsed.gpu ?? parsed.device ?? null,
    models: parsed.models ?? null,
    reason:
      parsed.reason ??
      parsed.error ??
      (ok ? null : "tela doctor reported unhealthy state"),
  };
}

/**
 * Render a 1-8 shot storyboard into an MP4 video with optional 32kHz stereo audio
 * via zero-shell `tela render`, atomic `.tmp.mp4` rename, and path-jailed outputs.
 */
export async function renderH3Storyboard(
  args,
  { env = process.env, execFileImpl = undefined, exportRoot = undefined } = {},
) {
  const validated = validateRenderArgs(args, env, exportRoot);
  const bin = resolveTelaBin(env);
  const runExec = execFileImpl ?? execFileAsync;

  const outDir = path.dirname(validated.safeOutputPath);
  fs.mkdirSync(outDir, { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-h3-"));
  const storyboardPath = path.join(tmpDir, "storyboard.json");
  const tmpOut = path.join(
    outDir,
    `.${path.basename(validated.safeOutputPath, ".mp4")}.${process.pid}.${randomBytes(6).toString("hex")}.tmp.mp4`,
  );

  try {
    fs.writeFileSync(
      storyboardPath,
      JSON.stringify({ shots: validated.shots }, null, 2),
      { mode: 0o600 },
    );

    const argv = [
      ...SHARED_PREFIX_ARGS,
      ...H3_PRESET_ARGS[validated.preset],
      "--vram-budget",
      validated.vramBudget,
      "--ram-budget",
      validated.ramBudget,
      "--spill-dir",
      validated.spillDir,
      "--size",
      `${validated.width}x${validated.height}`,
      "--audio",
      validated.audioMode,
      "--preview",
      "off",
      "--shots",
      `@${storyboardPath}`,
      "-o",
      tmpOut,
    ];

    const startedAt = performance.now();
    try {
      await runExec(bin, argv, {
        shell: false,
        env: buildTelaMinimalEnv(env),
        timeout: validated.timeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
      });
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw createH3Error(
          "CAIRN_H3_UNAVAILABLE",
          `tela binary unavailable: ${bin}`,
          err,
        );
      }
      throw createH3Error(
        "CAIRN_H3_EXEC_FAILED",
        err?.message || "tela render execution failed",
        err,
      );
    }

    let tmpStat;
    try {
      tmpStat = fs.statSync(tmpOut);
    } catch {
      throw createH3Error(
        "CAIRN_H3_EXEC_FAILED",
        "tela render exited without producing output video",
      );
    }
    if (!tmpStat.isFile()) {
      throw createH3Error(
        "CAIRN_H3_EXEC_FAILED",
        "tela render output is not a regular file",
      );
    }

    fs.renameSync(tmpOut, validated.safeOutputPath);
    const bytes = fs.statSync(validated.safeOutputPath).size;
    const totalFrames = validated.shots.reduce((sum, s) => sum + s.frames, 0);
    const elapsedSec = Math.max(
      1e-6,
      Number(((performance.now() - startedAt) / 1000).toFixed(6)),
    );

    return {
      ok: true,
      outputPath: path.relative(validated.realRoot, validated.safeOutputPath),
      bytes,
      width: validated.width,
      height: validated.height,
      shotCount: validated.shots.length,
      totalFrames,
      preset: validated.preset,
      elapsedSec,
      audioMode: validated.audioMode,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(tmpOut)) {
      fs.rmSync(tmpOut, { force: true });
    }
  }
}
