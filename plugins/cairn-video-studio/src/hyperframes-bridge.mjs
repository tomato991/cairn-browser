// Zero-shell Apache-2.0 HyperFrames (hyperframes@0.10.25) bridge for @cairn/video-studio.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_RENDER_TIMEOUT_MS,
  MAX_RENDER_TIMEOUT_MS,
  runExternalCli,
} from "./external-cli.mjs";
import {
  resolveExportRoot,
  resolveSafeDirPath,
  resolveSafeExportPath,
} from "./path-guard.mjs";

export const HYPERFRAMES_INSTALL_HINT = "npm install -g hyperframes@0.10.25";
export const BLOCKED_HYPERFRAMES_SUBCOMMANDS = Object.freeze(
  new Set(["preview", "cloud", "share", "publish"]),
);
export const HYPERFRAMES_TEMPLATES = Object.freeze([
  "blank",
  "title-card",
  "lower-third",
  "broadcast-hud",
]);
export const HYPERFRAMES_QUALITIES = Object.freeze(["low", "medium", "high"]);
export const HYPERFRAMES_FORMATS = Object.freeze([
  "mp4",
  "webm",
  "mov",
  "gif",
  "png-sequence",
]);
export const HYPERFRAMES_VALIDATE_MODES = Object.freeze(["check", "lint"]);

const REQUIRED_DOCTOR_KEYS = new Set([
  "node",
  "ffmpeg",
  "ffprobe",
  "chromium",
  "chrome",
  "browser",
]);
const OPTIONAL_DOCTOR_KEYS = new Set(["whisper", "kokoro", "musicgen"]);
const HTML_EXTENSIONS = new Set([".html"]);

function createHfError(code, message, cause = undefined) {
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

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Explicitly block local preview servers and remote cloud/share/publish flows.
 */
export function assertAllowedHyperframesAction(commandOrAction) {
  if (typeof commandOrAction !== "string") return;
  const normalized = commandOrAction.trim().toLowerCase();
  if (BLOCKED_HYPERFRAMES_SUBCOMMANDS.has(normalized)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_BLOCKED",
      `HyperFrames subcommand '${normalized}' is blocked by local-only zero-egress security policy`,
    );
  }
}

function parseDoctorText(stdout, stderr) {
  const combined = [stdout, stderr].filter(Boolean).join("\n");
  const versionMatch = combined.match(
    /(?:hyperframes\s+v?|version[:\s]+v?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i,
  );
  const version = versionMatch ? versionMatch[1] : null;

  const requiredChecks = {};
  const optionalChecks = {};
  let hasRequiredFailure = false;

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();

    const isPass =
      /\b(ok|pass|passed|ready|available|installed|found)\b/.test(lower) ||
      line.includes("✓") ||
      line.includes("[ok]") ||
      line.includes("[pass]");
    const isFail =
      /\b(fail|failed|missing|unavailable|not found|error)\b/.test(lower) ||
      line.includes("✗") ||
      line.includes("[fail]") ||
      line.includes("[error]");

    for (const key of OPTIONAL_DOCTOR_KEYS) {
      if (lower.includes(key)) {
        optionalChecks[key] = isPass && !isFail ? "ok" : "missing-optional";
      }
    }
    for (const key of REQUIRED_DOCTOR_KEYS) {
      if (lower.includes(key)) {
        const status = isFail ? "fail" : isPass ? "ok" : "unknown";
        requiredChecks[key] = status;
        if (status === "fail") {
          hasRequiredFailure = true;
        }
      }
    }
  }

  return { version, requiredChecks, optionalChecks, hasRequiredFailure };
}

function parseDoctorJson(parsed) {
  const version =
    typeof parsed.version === "string"
      ? parsed.version
      : typeof parsed.cliVersion === "string"
        ? parsed.cliVersion
        : null;

  const requiredChecks = {};
  const optionalChecks = {};
  let hasRequiredFailure = false;

  const checksSource = isPlainObject(parsed.checks)
    ? parsed.checks
    : isPlainObject(parsed.dependencies)
      ? parsed.dependencies
      : null;

  if (checksSource) {
    for (const [rawKey, val] of Object.entries(checksSource)) {
      const key = rawKey.toLowerCase();
      const passed =
        typeof val === "boolean"
          ? val
          : isPlainObject(val)
            ? Boolean(val.ok ?? val.available ?? val.status === "ok")
            : String(val).toLowerCase() === "ok";
      if (OPTIONAL_DOCTOR_KEYS.has(key)) {
        optionalChecks[key] = passed ? "ok" : "missing-optional";
      } else {
        requiredChecks[key] = passed ? "ok" : "fail";
        if (!passed) {
          hasRequiredFailure = true;
        }
      }
    }
  }

  if (typeof parsed.ok === "boolean" && !parsed.ok && !checksSource) {
    hasRequiredFailure = true;
  }

  return { version, requiredChecks, optionalChecks, hasRequiredFailure };
}

/**
 * Probe local `hyperframes` via `hyperframes doctor`.
 * Parses version and required check status; never fails when optional
 * `whisper`, `kokoro`, or `musicgen` tools are missing.
 */
export async function probeHyperframes({
  env = process.env,
  execFileImpl = undefined,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  let stdout = "";
  let stderr = "";
  let exitFailed = false;
  let failureMessage = null;

  try {
    const res = await runExternalCli("hyperframes", ["doctor"], {
      env,
      execFileImpl,
      timeoutMs,
    });
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    if (err?.code === "CAIRN_VIDEO_BINARY_UNAVAILABLE") {
      return {
        available: false,
        ok: false,
        version: null,
        requiredChecks: {},
        optionalChecks: {},
        reason: err.message,
        installHint: HYPERFRAMES_INSTALL_HINT,
      };
    }
    exitFailed = true;
    stdout = typeof err?.stdout === "string" ? err.stdout : "";
    stderr = typeof err?.stderr === "string" ? err.stderr : "";
    failureMessage = err?.message ?? "hyperframes doctor failed";
  }

  const trimmed = stdout.trim();
  let parsedInfo;
  if (trimmed.startsWith("{")) {
    try {
      parsedInfo = parseDoctorJson(JSON.parse(trimmed));
    } catch {
      parsedInfo = parseDoctorText(stdout, stderr);
    }
  } else {
    parsedInfo = parseDoctorText(stdout, stderr);
  }

  const hasRequiredEntries = Object.keys(parsedInfo.requiredChecks).length > 0;
  const ok =
    !parsedInfo.hasRequiredFailure && (!exitFailed || hasRequiredEntries);

  return {
    available: true,
    ok,
    version: parsedInfo.version,
    requiredChecks: parsedInfo.requiredChecks,
    optionalChecks: parsedInfo.optionalChecks,
    reason: ok
      ? null
      : failureMessage || "One or more required HyperFrames checks failed",
    installHint: HYPERFRAMES_INSTALL_HINT,
  };
}

function buildTemplateFiles(template, opts = {}) {
  const title = escapeHtml(opts.title ?? "Cairn Video Studio");
  const subtitle = escapeHtml(
    opts.subtitle ?? "Deterministic Broadcast Overlay",
  );
  const badge = escapeHtml(opts.badge ?? "CAIRN LIVE");
  const durationSec =
    typeof opts.durationSec === "number" &&
    Number.isFinite(opts.durationSec) &&
    opts.durationSec > 0
      ? opts.durationSec
      : 5;
  const width = Number.isInteger(opts.width) ? opts.width : 1920;
  const height = Number.isInteger(opts.height) ? opts.height : 1080;

  if (template === "blank") {
    return {
      html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <div id="root" data-composition="blank" data-duration="${durationSec}"></div>
  <script src="./timeline.js"></script>
</body>
</html>
`,
      css: `html, body {
  margin: 0;
  width: ${width}px;
  height: ${height}px;
  background: transparent;
  overflow: hidden;
  font-family: system-ui, -apple-system, sans-serif;
}
#root {
  position: relative;
  width: 100%;
  height: 100%;
}
`,
      js: `window.__hfDurationSec = ${durationSec};
`,
    };
  }

  if (template === "lower-third") {
    return {
      html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <div id="root" data-composition="lower-third" data-duration="${durationSec}">
    <div class="lower-third">
      <div class="badge">${badge}</div>
      <div class="copy">
        <div class="title">${title}</div>
        <div class="subtitle">${subtitle}</div>
      </div>
    </div>
  </div>
  <script src="./timeline.js"></script>
</body>
</html>
`,
      css: `html, body {
  margin: 0;
  width: ${width}px;
  height: ${height}px;
  background: transparent;
  overflow: hidden;
  font-family: "DejaVu Sans", system-ui, sans-serif;
}
#root {
  position: relative;
  width: 100%;
  height: 100%;
}
.lower-third {
  position: absolute;
  left: 64px;
  bottom: 72px;
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 18px 28px;
  border-radius: 14px;
  background: rgba(15, 23, 42, 0.88);
  border: 2px solid rgba(56, 189, 248, 0.55);
  color: #f8fafc;
}
.badge {
  padding: 8px 14px;
  border-radius: 8px;
  background: #0ea5e9;
  color: #082f49;
  font-weight: 800;
  font-size: 20px;
  letter-spacing: 0.06em;
}
.title {
  font-size: 32px;
  font-weight: 700;
  line-height: 1.15;
}
.subtitle {
  font-size: 22px;
  color: #cbd5e1;
  margin-top: 4px;
}
`,
      js: `window.__hfDurationSec = ${durationSec};
`,
    };
  }

  if (template === "broadcast-hud") {
    return {
      html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <div id="root" data-composition="broadcast-hud" data-duration="${durationSec}">
    <header class="hud-bar">
      <span class="pill">${badge}</span>
      <span class="phase">${title}</span>
      <span class="meta">${subtitle}</span>
    </header>
  </div>
  <script src="./timeline.js"></script>
</body>
</html>
`,
      css: `html, body {
  margin: 0;
  width: ${width}px;
  height: ${height}px;
  background: transparent;
  overflow: hidden;
  font-family: "DejaVu Sans Mono", monospace;
}
.hud-bar {
  position: absolute;
  top: 32px;
  left: 36px;
  right: 36px;
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 14px 24px;
  border-radius: 12px;
  background: rgba(2, 6, 23, 0.84);
  border: 1px solid rgba(148, 163, 184, 0.35);
  color: #f8fafc;
}
.pill {
  padding: 6px 12px;
  border-radius: 6px;
  background: #22c55e;
  color: #052e16;
  font-weight: 700;
  font-size: 20px;
}
.phase {
  font-size: 26px;
  font-weight: 700;
}
.meta {
  margin-left: auto;
  font-size: 22px;
  color: #94a3b8;
}
`,
      js: `window.__hfDurationSec = ${durationSec};
`,
    };
  }

  // title-card
  return {
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <div id="root" data-composition="title-card" data-duration="${durationSec}">
    <main class="card">
      <div class="eyebrow">${badge}</div>
      <h1>${title}</h1>
      <p>${subtitle}</p>
    </main>
  </div>
  <script src="./timeline.js"></script>
</body>
</html>
`,
    css: `html, body {
  margin: 0;
  width: ${width}px;
  height: ${height}px;
  background: radial-gradient(circle at 20% 20%, #0f172a 0%, #020617 75%);
  color: #f8fafc;
  display: grid;
  place-items: center;
  font-family: "DejaVu Sans", system-ui, sans-serif;
}
.card {
  max-width: 1280px;
  padding: 64px 80px;
  border-radius: 24px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(56, 189, 248, 0.35);
}
.eyebrow {
  font-size: 24px;
  letter-spacing: 0.14em;
  color: #38bdf8;
  font-weight: 700;
  margin-bottom: 18px;
}
h1 {
  margin: 0 0 20px;
  font-size: 76px;
  line-height: 1.08;
}
p {
  margin: 0;
  font-size: 34px;
  color: #cbd5e1;
}
`,
    js: `window.__hfDurationSec = ${durationSec};
`,
  };
}

/**
 * Scaffold a HyperFrames HTML/CSS/JS composition directory strictly inside `exportRoot`.
 */
export async function scaffoldHyperframesComposition(
  args = {},
  { exportRoot = undefined, env = process.env, execFileImpl = undefined } = {},
) {
  if (!isPlainObject(args)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "scaffold arguments must be an object",
    );
  }
  const root = resolveExportRoot({ exportRoot, env });
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);

  const safeDir = resolveSafeDirPath(realRoot, args.compositionDir);
  const template = args.template ?? "title-card";
  if (
    typeof template !== "string" ||
    !HYPERFRAMES_TEMPLATES.includes(template)
  ) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      `template must be one of: ${HYPERFRAMES_TEMPLATES.join(", ")}`,
    );
  }

  fs.mkdirSync(safeDir, { recursive: true });

  if (args.useCliInit) {
    await runExternalCli("hyperframes", ["init", "."], {
      cwd: safeDir,
      env,
      execFileImpl,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    });
  }

  const defaults = buildTemplateFiles(template, {
    title: args.title,
    subtitle: args.subtitle,
    badge: args.badge,
    durationSec: args.durationSec,
    width: args.width,
    height: args.height,
  });

  const files = isPlainObject(args.files) ? args.files : {};
  const payload = {
    "index.html": files.html ?? defaults.html,
    "styles.css": files.css ?? defaults.css,
    "timeline.js": files.js ?? defaults.js,
  };

  const filesWritten = [];
  for (const [name, content] of Object.entries(payload)) {
    if (typeof content !== "string" || content.includes("\0")) {
      throw createHfError(
        "CAIRN_HYPERFRAMES_INVALID_ARGS",
        `Invalid content for ${name}`,
      );
    }
    const targetFile = path.join(safeDir, name);
    fs.writeFileSync(targetFile, content, "utf8");
    filesWritten.push(path.relative(realRoot, targetFile));
  }

  return {
    ok: true,
    compositionDir: path.relative(realRoot, safeDir),
    entryHtml: path.relative(realRoot, path.join(safeDir, "index.html")),
    template,
    filesWritten,
  };
}

function resolveCompositionTarget(realRoot, targetRelPath) {
  if (typeof targetRelPath !== "string" || !targetRelPath.trim()) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "compositionPath must be a non-empty relative path",
    );
  }
  const trimmed = targetRelPath.trim();
  if (trimmed.toLowerCase().endsWith(".html")) {
    const safeHtml = resolveSafeExportPath(realRoot, trimmed, {
      allowedExtensions: HTML_EXTENSIONS,
    });
    if (!fs.existsSync(safeHtml) || !fs.statSync(safeHtml).isFile()) {
      throw createHfError(
        "CAIRN_HYPERFRAMES_INVALID_ARGS",
        `Composition HTML file does not exist inside exportRoot: ${targetRelPath}`,
      );
    }
    return { compDir: path.dirname(safeHtml), entryHtml: safeHtml };
  }

  const safeDir = resolveSafeDirPath(realRoot, trimmed);
  if (!fs.existsSync(safeDir) || !fs.statSync(safeDir).isDirectory()) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      `Composition directory does not exist inside exportRoot: ${targetRelPath}`,
    );
  }
  const entryHtml = path.join(safeDir, "index.html");
  if (!fs.existsSync(entryHtml) || !fs.statSync(entryHtml).isFile()) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      `Composition directory lacks index.html: ${targetRelPath}`,
    );
  }
  return { compDir: safeDir, entryHtml };
}

/**
 * Validate a HyperFrames composition directory via `hyperframes check` (or `lint`).
 */
export async function validateHyperframesComposition(
  args = {},
  { exportRoot = undefined, env = process.env, execFileImpl = undefined } = {},
) {
  if (!isPlainObject(args)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "validate arguments must be an object",
    );
  }
  const mode = args.mode ?? "check";
  assertAllowedHyperframesAction(mode);
  if (typeof mode !== "string" || !HYPERFRAMES_VALIDATE_MODES.includes(mode)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      `mode must be one of: ${HYPERFRAMES_VALIDATE_MODES.join(", ")}`,
    );
  }

  const root = resolveExportRoot({ exportRoot, env });
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const { compDir } = resolveCompositionTarget(
    realRoot,
    args.compositionPath ?? args.compositionDir,
  );

  const res = await runExternalCli("hyperframes", [mode, compDir], {
    cwd: compDir,
    env,
    execFileImpl,
    timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
  });

  return {
    ok: true,
    mode,
    compositionDir: path.relative(realRoot, compDir),
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

/**
 * Render a local HyperFrames HTML/CSS/JS composition to video or PNG sequence
 * via zero-shell `hyperframes render` inside `exportRoot`.
 */
export async function renderHyperframesComposition(
  args = {},
  { exportRoot = undefined, env = process.env, execFileImpl = undefined } = {},
) {
  if (!isPlainObject(args)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "render arguments must be an object",
    );
  }
  if (args.subcommand !== undefined) {
    assertAllowedHyperframesAction(args.subcommand);
  }
  if (args.action !== undefined) {
    assertAllowedHyperframesAction(args.action);
  }

  const root = resolveExportRoot({ exportRoot, env });
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);

  const { entryHtml } = resolveCompositionTarget(
    realRoot,
    args.compositionPath ?? args.compositionDir,
  );

  const inferredExt =
    typeof args.outputPath === "string"
      ? path.extname(args.outputPath.trim()).slice(1).toLowerCase()
      : "";
  const format = args.format ?? (inferredExt || "mp4");
  if (typeof format !== "string" || !HYPERFRAMES_FORMATS.includes(format)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      `format must be one of: ${HYPERFRAMES_FORMATS.join(", ")}`,
    );
  }

  const quality = args.quality ?? "high";
  if (typeof quality !== "string" || !HYPERFRAMES_QUALITIES.includes(quality)) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      `quality must be one of: ${HYPERFRAMES_QUALITIES.join(", ")}`,
    );
  }

  const fps = args.fps === undefined ? 30 : args.fps;
  if (
    typeof fps !== "number" ||
    !Number.isFinite(fps) ||
    fps < 1 ||
    fps > 120
  ) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "fps must be a finite number in [1, 120]",
    );
  }

  const workers = args.workers === undefined ? 2 : args.workers;
  if (
    typeof workers !== "number" ||
    !Number.isInteger(workers) ||
    workers < 1 ||
    workers > 32
  ) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "workers must be an integer in [1, 32]",
    );
  }

  let safeFramesCacheDir = null;
  if (args.framesCacheDir !== undefined) {
    safeFramesCacheDir = resolveSafeDirPath(realRoot, args.framesCacheDir);
  }

  let variablesJson = null;
  if (args.variables !== undefined) {
    if (!isPlainObject(args.variables)) {
      throw createHfError(
        "CAIRN_HYPERFRAMES_INVALID_ARGS",
        "variables must be a plain object",
      );
    }
    variablesJson = JSON.stringify(args.variables);
    if (variablesJson.includes("\0")) {
      throw createHfError(
        "CAIRN_HYPERFRAMES_INVALID_ARGS",
        "Null byte rejected in variables",
      );
    }
  }

  const timeoutMs =
    args.timeoutMs === undefined
      ? DEFAULT_RENDER_TIMEOUT_MS
      : Math.min(Number(args.timeoutMs), MAX_RENDER_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw createHfError(
      "CAIRN_HYPERFRAMES_INVALID_ARGS",
      "timeoutMs must be a positive finite number",
    );
  }

  const isSeq = format === "png-sequence";
  const safeOutputPath = isSeq
    ? resolveSafeDirPath(realRoot, args.outputPath)
    : resolveSafeExportPath(realRoot, args.outputPath, {
        allowedExtensions: new Set([`.${format}`]),
      });

  const compDir = path.dirname(entryHtml);
  const relEntryHtml = path.basename(entryHtml);

  const buildArgv = (targetOut) => [
    "render",
    "-c",
    relEntryHtml,
    "-o",
    targetOut,
    "--fps",
    String(fps),
    "--quality",
    quality,
    "--format",
    format,
    "--workers",
    String(workers),
    ...(args.noBrowserGpu ? ["--no-browser-gpu"] : []),
    ...(safeFramesCacheDir ? ["--frames-cache-dir", safeFramesCacheDir] : []),
    ...(variablesJson ? ["--variables", variablesJson] : []),
  ];

  if (args.dryRun) {
    return {
      ok: true,
      dryRun: true,
      compositionPath: path.relative(realRoot, entryHtml),
      outputPath: path.relative(realRoot, safeOutputPath),
      format,
      quality,
      fps,
      workers,
      hyperframesArgs: buildArgv(safeOutputPath),
    };
  }

  if (isSeq) {
    fs.mkdirSync(safeOutputPath, { recursive: true });
    if (safeFramesCacheDir)
      fs.mkdirSync(safeFramesCacheDir, { recursive: true });
    const startedAt = performance.now();
    await runExternalCli("hyperframes", buildArgv(safeOutputPath), {
      cwd: compDir,
      env,
      execFileImpl,
      timeoutMs,
    });
    const frames = fs
      .readdirSync(safeOutputPath)
      .filter((f) => f.toLowerCase().endsWith(".png"));
    return {
      ok: true,
      dryRun: false,
      compositionPath: path.relative(realRoot, entryHtml),
      outputPath: path.relative(realRoot, safeOutputPath),
      format,
      quality,
      fps,
      workers,
      frameCount: frames.length,
      elapsedSec: Math.max(
        1e-6,
        Number(((performance.now() - startedAt) / 1000).toFixed(6)),
      ),
    };
  }

  const outDir = path.dirname(safeOutputPath);
  fs.mkdirSync(outDir, { recursive: true });
  if (safeFramesCacheDir) fs.mkdirSync(safeFramesCacheDir, { recursive: true });
  const ext = `.${format}`;
  const outBase = path.basename(safeOutputPath, ext);
  const tmpOut = path.join(
    outDir,
    `.${outBase}.${process.pid}.${randomBytes(6).toString("hex")}.tmp${ext}`,
  );

  try {
    const startedAt = performance.now();
    await runExternalCli("hyperframes", buildArgv(tmpOut), {
      cwd: compDir,
      env,
      execFileImpl,
      timeoutMs,
    });
    let stat;
    try {
      stat = fs.statSync(tmpOut);
    } catch {
      throw createHfError(
        "CAIRN_HYPERFRAMES_RENDER_FAILED",
        "hyperframes render exited without producing output file",
      );
    }
    if (!stat.isFile()) {
      throw createHfError(
        "CAIRN_HYPERFRAMES_RENDER_FAILED",
        "hyperframes render output is not a regular file",
      );
    }
    fs.renameSync(tmpOut, safeOutputPath);
    const bytes = fs.statSync(safeOutputPath).size;
    return {
      ok: true,
      dryRun: false,
      compositionPath: path.relative(realRoot, entryHtml),
      outputPath: path.relative(realRoot, safeOutputPath),
      format,
      quality,
      fps,
      workers,
      bytes,
      elapsedSec: Math.max(
        1e-6,
        Number(((performance.now() - startedAt) / 1000).toFixed(6)),
      ),
    };
  } finally {
    if (fs.existsSync(tmpOut)) {
      fs.rmSync(tmpOut, { force: true });
    }
  }
}
