// Strict zero-shell external CLI runner (execFile only, shell: false).

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
export const DEFAULT_RENDER_TIMEOUT_MS = 600_000;
export const MAX_RENDER_TIMEOUT_MS = 1_800_000;
export const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;
export const MAX_BOUNDED_OUTPUT_CHARS = 256 * 1024;

export const MINIMAL_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "HYPERFRAMES_BROWSER_PATH",
  "HYPERFRAMES_EXTRACT_CACHE_DIR",
]);

export const TOOL_SPECS = Object.freeze({
  ffmpeg: Object.freeze({
    envVar: "CAIRN_VIDEO_FFMPEG_BIN",
    defaultNames: Object.freeze(["ffmpeg"]),
    installHint:
      "Install ffmpeg on PATH or set CAIRN_VIDEO_FFMPEG_BIN to an executable binary.",
  }),
  ffprobe: Object.freeze({
    envVar: "CAIRN_VIDEO_FFPROBE_BIN",
    defaultNames: Object.freeze(["ffprobe"]),
    installHint:
      "Install ffprobe on PATH or set CAIRN_VIDEO_FFPROBE_BIN to an executable binary.",
  }),
  hyperframes: Object.freeze({
    envVar: "CAIRN_VIDEO_HYPERFRAMES_BIN",
    defaultNames: Object.freeze(["hyperframes"]),
    installHint:
      "Install HyperFrames CLI with `npm install -g hyperframes@0.10.25` or set CAIRN_VIDEO_HYPERFRAMES_BIN.",
  }),
  remotion: Object.freeze({
    envVar: "CAIRN_VIDEO_REMOTION_BIN",
    defaultNames: Object.freeze(["remotion"]),
    installHint:
      "Install Remotion CLI locally or set CAIRN_VIDEO_REMOTION_BIN to an executable binary.",
  }),
  zerochrome: Object.freeze({
    envVar: "CAIRN_VIDEO_ZEROCHROME_BIN",
    defaultNames: Object.freeze(["remotion-rattle"]),
    installHint:
      "Install ZeroChrome locally or set CAIRN_VIDEO_ZEROCHROME_BIN to an executable renderer.",
  }),
});

/**
 * Build minimal allowlisted child environment for FFmpeg / HyperFrames subprocesses.
 * Always forces HYPERFRAMES_SKIP_SKILLS=1 and HYPERFRAMES_TELEMETRY_DISABLED=1.
 */
export function buildMinimalEnv(env = process.env) {
  const safe = {};
  if (env && typeof env === "object") {
    for (const key of MINIMAL_ENV_KEYS) {
      if (typeof env[key] === "string" && env[key].length > 0) {
        safe[key] = env[key];
      }
    }
  }
  safe.HYPERFRAMES_SKIP_SKILLS = "1";
  safe.HYPERFRAMES_TELEMETRY_DISABLED = "1";
  return safe;
}

export function truncateBoundedOutput(
  text,
  maxChars = MAX_BOUNDED_OUTPUT_CHARS,
) {
  const str = String(text ?? "");
  if (str.length <= maxChars) return str;
  const omitted = str.length - maxChars;
  return `${str.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(binName, pathEnv) {
  if (!pathEnv || typeof pathEnv !== "string") return null;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function createCliError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Resolve an external tool binary using:
 * 1) validated env override (`CAIRN_VIDEO_*_BIN`)
 * 2) executable scan on `PATH`
 * Fails closed without invoking `npx` or any shell.
 */
export function resolveToolBinary(
  tool,
  { env = process.env, allowVirtualMock = false } = {},
) {
  const spec = TOOL_SPECS[tool];
  if (!spec) {
    throw new RangeError(`Unsupported external tool: ${tool}`);
  }

  const configured = env?.[spec.envVar];
  if (configured !== undefined && configured !== null && configured !== "") {
    if (typeof configured !== "string" || !configured.trim()) {
      return {
        available: false,
        path: null,
        source: spec.envVar,
        reason: `${spec.envVar} must be a non-empty binary path or command name`,
        installHint: spec.installHint,
      };
    }
    if (configured.includes("\0")) {
      return {
        available: false,
        path: null,
        source: spec.envVar,
        reason: `Null byte rejected in ${spec.envVar}`,
        installHint: spec.installHint,
      };
    }
    const trimmed = configured.trim();
    if (trimmed.startsWith("-")) {
      return {
        available: false,
        path: null,
        source: spec.envVar,
        reason: `Leading '-' rejected in ${spec.envVar}`,
        installHint: spec.installHint,
      };
    }

    if (
      path.isAbsolute(trimmed) ||
      trimmed.includes(path.sep) ||
      trimmed.includes("/")
    ) {
      if (isExecutableFile(trimmed)) {
        return { available: true, path: trimmed, source: spec.envVar };
      }
      if (allowVirtualMock && !fs.existsSync(trimmed)) {
        return { available: true, path: trimmed, source: spec.envVar };
      }
      return {
        available: false,
        path: null,
        source: spec.envVar,
        reason: `${spec.envVar} binary not executable: ${trimmed}. ${spec.installHint}`,
        installHint: spec.installHint,
      };
    }

    const found = findOnPath(trimmed, env?.PATH);
    if (found) {
      return { available: true, path: found, source: spec.envVar };
    }
    if (allowVirtualMock) {
      return { available: true, path: trimmed, source: spec.envVar };
    }
    return {
      available: false,
      path: null,
      source: spec.envVar,
      reason: `${spec.envVar} binary '${trimmed}' not found on PATH. ${spec.installHint}`,
      installHint: spec.installHint,
    };
  }

  for (const name of spec.defaultNames) {
    const found = findOnPath(name, env?.PATH);
    if (found) {
      return { available: true, path: found, source: "PATH" };
    }
  }

  if (
    allowVirtualMock &&
    (!env || !Object.hasOwn(env, "PATH") || env.PATH === process.env.PATH)
  ) {
    return {
      available: true,
      path: spec.defaultNames[0],
      source: "mock-default",
    };
  }

  return {
    available: false,
    path: null,
    source: "none",
    reason: `${tool} binary not found on PATH. ${spec.installHint}`,
    installHint: spec.installHint,
  };
}

/**
 * Run an allowed external binary (`ffmpeg`, `ffprobe`, `hyperframes`) via `execFile`
 * with `shell: false`, minimal child env, timeout + SIGKILL, and bounded output.
 */
export async function runExternalCli(
  tool,
  args = [],
  {
    env = process.env,
    cwd = undefined,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    maxBuffer = DEFAULT_MAX_BUFFER,
    maxOutputChars = MAX_BOUNDED_OUTPUT_CHARS,
    execFileImpl = undefined,
  } = {},
) {
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new TypeError("args must be an array of strings");
  }
  for (const arg of args) {
    if (arg.includes("\0")) {
      throw new Error("Null byte rejected in CLI argument");
    }
  }

  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new RangeError("timeoutMs must be a positive finite number");
  }
  const boundedTimeoutMs = Math.min(timeoutMs, MAX_RENDER_TIMEOUT_MS);

  const allowVirtualMock = typeof execFileImpl === "function";
  const resolved = resolveToolBinary(tool, { env, allowVirtualMock });
  if (!resolved.available || !resolved.path) {
    throw createCliError(
      "CAIRN_VIDEO_BINARY_UNAVAILABLE",
      resolved.reason || `${tool} binary unavailable`,
      { tool, installHint: resolved.installHint },
    );
  }

  const runSubprocess = execFileImpl ?? execFileAsync;
  const childOpts = {
    shell: false,
    env: buildMinimalEnv(env),
    timeout: boundedTimeoutMs,
    killSignal: "SIGKILL",
    maxBuffer,
  };
  if (cwd !== undefined) {
    childOpts.cwd = cwd;
  }

  try {
    const res = await runSubprocess(resolved.path, args, childOpts);
    return {
      bin: resolved.path,
      source: resolved.source,
      stdout: truncateBoundedOutput(res?.stdout, maxOutputChars),
      stderr: truncateBoundedOutput(res?.stderr, maxOutputChars),
    };
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw createCliError(
        "CAIRN_VIDEO_BINARY_UNAVAILABLE",
        `${tool} binary unavailable (${resolved.path}). ${TOOL_SPECS[tool].installHint}`,
        { tool, installHint: TOOL_SPECS[tool].installHint, cause: err },
      );
    }
    const timedOut =
      Boolean(err?.killed) ||
      err?.signal === "SIGKILL" ||
      err?.code === "ETIMEDOUT";
    throw createCliError(
      timedOut ? "CAIRN_VIDEO_CLI_TIMEOUT" : "CAIRN_VIDEO_CLI_FAILED",
      timedOut
        ? `${tool} timed out after ${boundedTimeoutMs}ms`
        : err?.message || `${tool} subprocess failed`,
      {
        tool,
        bin: resolved.path,
        stdout: truncateBoundedOutput(err?.stdout, maxOutputChars),
        stderr: truncateBoundedOutput(err?.stderr, maxOutputChars),
        exitCode: typeof err?.code === "number" ? err.code : null,
        signal: err?.signal ?? null,
        cause: err,
      },
    );
  }
}
