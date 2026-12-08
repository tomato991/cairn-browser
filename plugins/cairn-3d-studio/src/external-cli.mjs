// Optional Forma / Blender external CLI bridge with strict execFile isolation and builtin-csg fallback.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_CLI_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
export const INTERNAL_BLENDER_BRIDGE_TOKEN = Symbol(
  "cairn.blender.internalBridgeToken",
);

/**
 * Return true when raw Blender arbitrary-script CLI flags must be blocked.
 * Active whenever `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT` is unset or `!== "0"`.
 */
export function isArbitraryScriptDisabled(env = process.env) {
  return (env?.CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT ?? "1").trim() !== "0";
}

function findBlockedBlenderScriptFlag(args) {
  for (const arg of args) {
    if (
      arg === "-P" ||
      arg.startsWith("-P=") ||
      arg.startsWith("-P") ||
      arg === "--python" ||
      arg.startsWith("--python=") ||
      arg === "--python-expr" ||
      arg.startsWith("--python-expr=") ||
      arg === "--python-console" ||
      arg === "--python-text" ||
      arg.startsWith("--python-text=") ||
      arg === "-y" ||
      arg === "--enable-autoexec" ||
      arg === "-c" ||
      arg === "--command" ||
      arg.startsWith("--command=")
    ) {
      return arg;
    }
  }
  return null;
}

const BASE_MINIMAL_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
];

const TELA_MINIMAL_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TELA_MODELS",
  "TELA_OVERWRITE",
  "TELA_CACHE",
];

function pickAllowedEnv(env, keys) {
  const safe = {};
  if (!env || typeof env !== "object") return safe;
  for (const key of keys) {
    if (typeof env[key] === "string" && env[key].length > 0) {
      safe[key] = env[key];
    }
  }
  return safe;
}

/** Build minimal allowlisted environment variables for external CAD subprocesses. */
export function buildMinimalEnv(env = process.env) {
  return pickAllowedEnv(env, BASE_MINIMAL_ENV_KEYS);
}

/** Build minimal allowlisted environment variables for sfumato-ai/tela subprocesses. */
export function buildTelaMinimalEnv(env = process.env) {
  const safe = pickAllowedEnv(env, TELA_MINIMAL_ENV_KEYS);
  const modelsDir =
    typeof env?.CAIRN_H3_MODELS_DIR === "string"
      ? env.CAIRN_H3_MODELS_DIR.trim()
      : "";
  if (modelsDir) {
    safe.TELA_MODELS = modelsDir;
  }
  return safe;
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

function resolveBinary(envVarName, fallbackNames, env) {
  const configured = env?.[envVarName];
  if (typeof configured === "string" && configured.trim()) {
    const trimmed = configured.trim();
    if (path.isAbsolute(trimmed) || trimmed.includes(path.sep)) {
      return isExecutableFile(trimmed)
        ? { available: true, path: trimmed, source: envVarName }
        : {
            available: false,
            path: null,
            source: envVarName,
            reason: "configured binary not executable",
          };
    }
    const found = findOnPath(trimmed, env.PATH);
    return found
      ? { available: true, path: found, source: envVarName }
      : {
          available: false,
          path: null,
          source: envVarName,
          reason: "configured binary not found on PATH",
        };
  }
  for (const name of fallbackNames) {
    const found = findOnPath(name, env?.PATH);
    if (found) return { available: true, path: found, source: "PATH" };
  }
  return { available: false, path: null, source: "none" };
}

/**
 * Probe optional Forma / Blender binaries without invoking a shell.
 */
export async function probeBackends({
  env = process.env,
  verifyVersion = false,
} = {}) {
  const forma = resolveBinary(
    "CAIRN_3D_FORMA_BIN",
    ["forma", "forma-cli"],
    env,
  );
  const blender = resolveBinary("CAIRN_3D_BLENDER_BIN", ["blender"], env);

  if (verifyVersion) {
    const minimalEnv = buildMinimalEnv(env);
    for (const entry of [forma, blender]) {
      if (!entry.available || !entry.path) continue;
      try {
        const { stdout } = await execFileAsync(entry.path, ["--version"], {
          shell: false,
          env: minimalEnv,
          timeout: 5_000,
          maxBuffer: 64 * 1024,
        });
        entry.version =
          String(stdout ?? "")
            .split("\n")[0]
            ?.trim() || "unknown";
      } catch (err) {
        entry.available = false;
        entry.reason = err?.message ?? "version probe failed";
      }
    }
  }

  return {
    activeDefault: "builtin-csg",
    backends: {
      "builtin-csg": {
        available: true,
        kind: "builtin",
        engine: "pure-js-bsp-v1",
      },
      forma,
      blender,
    },
  };
}

/**
 * Run an optional external backend (`forma` or `blender`) via `execFile` (`shell: false`),
 * automatically falling back to `builtin-csg` when unavailable or on execution failure
 * unless `failClosed` is enabled or a blocked Blender arbitrary-script flag is supplied.
 */
export async function runExternalBackend({
  backend = "builtin-csg",
  args = [],
  env = process.env,
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  fallback = undefined,
  failClosed = false,
  internalBridgeToken = undefined,
  execFileImpl = undefined,
} = {}) {
  const runFallback = async (reason) => {
    const value = typeof fallback === "function" ? await fallback() : undefined;
    return {
      backendUsed: "builtin-csg",
      fallback: backend !== "builtin-csg",
      reason,
      result: value,
    };
  };

  if (backend === "builtin-csg") {
    return runFallback("builtin requested");
  }
  if (backend !== "forma" && backend !== "blender") {
    if (failClosed) {
      const err = new RangeError(`Unsupported backend: ${backend}`);
      err.code = "CAIRN_EXTERNAL_BACKEND_UNSUPPORTED";
      throw err;
    }
    return runFallback(`unsupported backend: ${backend}`);
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    throw new TypeError("args must be an array of strings");
  }

  if (
    backend === "blender" &&
    isArbitraryScriptDisabled(env) &&
    internalBridgeToken !== INTERNAL_BLENDER_BRIDGE_TOKEN
  ) {
    const blockedFlag = findBlockedBlenderScriptFlag(args);
    if (blockedFlag) {
      const err = new Error(
        `Blocked Blender arbitrary script flag '${blockedFlag}' because CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT is active`,
      );
      err.code = "CAIRN_BLENDER_ARBITRARY_SCRIPT_DISABLED";
      err.flag = blockedFlag;
      throw err;
    }
  }

  const probe = await probeBackends({ env });
  const target = probe.backends[backend];
  if (!target?.available || !target.path) {
    const reason = target?.reason ?? `${backend} binary unavailable`;
    if (failClosed) {
      const err = new Error(reason);
      err.code = "CAIRN_EXTERNAL_BACKEND_UNAVAILABLE";
      throw err;
    }
    return runFallback(reason);
  }

  const runExec = execFileImpl ?? execFileAsync;
  try {
    const { stdout, stderr } = await runExec(target.path, args, {
      shell: false,
      env: buildMinimalEnv(env),
      timeout: timeoutMs,
      maxBuffer,
    });
    return {
      backendUsed: backend,
      fallback: false,
      stdout,
      stderr,
    };
  } catch (err) {
    if (failClosed) {
      const wrapped = new Error(err?.message ?? `${backend} execution failed`);
      wrapped.code = "CAIRN_EXTERNAL_BACKEND_FAILED";
      wrapped.cause = err;
      throw wrapped;
    }
    return runFallback(err?.message ?? `${backend} execution failed`);
  }
}
