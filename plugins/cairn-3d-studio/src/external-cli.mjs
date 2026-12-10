// Optional Forma / Blender external CLI bridge with strict execFile isolation and builtin-csg fallback.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_BACKENDS_REGISTRY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../backends.json",
);
const COPYLEFT_SPDX_RE =
  /\b(?:GPL|AGPL|LGPL|SSPL|CC-BY-SA)(?:-[A-Za-z0-9.+-]+)?\b/i;
const SAFE_COPYLEFT_ISOLATION_MODES = new Set([
  "process-isolated-cli",
  "mcp-stdio",
]);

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

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Return true if the SPDX expression references a copyleft license family. */
export function isCopyleftLicense(license) {
  if (typeof license !== "string") return false;
  return COPYLEFT_SPDX_RE.test(license.trim());
}

/**
 * Validate a declarative backend registry and enforce fail-closed copyleft isolation.
 * Throws `CAIRN_LICENSE_ISOLATION_VIOLATION` if any copyleft backend is not isolated.
 */
export function validateBackendRegistry(registry) {
  if (
    !isPlainObject(registry) ||
    registry.schemaVersion !== 1 ||
    !isPlainObject(registry.backends)
  ) {
    const err = new Error(
      "Invalid backends registry: expected schemaVersion 1 and backends object",
    );
    err.code = "CAIRN_BACKEND_REGISTRY_INVALID";
    throw err;
  }

  for (const [id, spec] of Object.entries(registry.backends)) {
    if (!isPlainObject(spec)) {
      const err = new Error(`Invalid backend entry '${id}': expected object`);
      err.code = "CAIRN_BACKEND_REGISTRY_INVALID";
      throw err;
    }
    if (typeof spec.license !== "string" || !spec.license.trim()) {
      const err = new Error(`Backend '${id}' missing SPDX license`);
      err.code = "CAIRN_BACKEND_REGISTRY_INVALID";
      throw err;
    }
    if (typeof spec.isolationMode !== "string" || !spec.isolationMode.trim()) {
      const err = new Error(`Backend '${id}' missing isolationMode`);
      err.code = "CAIRN_BACKEND_REGISTRY_INVALID";
      throw err;
    }
    if (
      isCopyleftLicense(spec.license) &&
      !SAFE_COPYLEFT_ISOLATION_MODES.has(spec.isolationMode)
    ) {
      const err = new Error(
        `Copyleft backend '${id}' (${spec.license}) violates isolation invariant with mode '${spec.isolationMode}'`,
      );
      err.code = "CAIRN_LICENSE_ISOLATION_VIOLATION";
      throw err;
    }
    for (const arrayField of [
      "aliases",
      "legacyEnvVars",
      "versionArgs",
      "iocDenylist",
    ]) {
      if (
        spec[arrayField] !== undefined &&
        (!Array.isArray(spec[arrayField]) ||
          !spec[arrayField].every((v) => typeof v === "string"))
      ) {
        const err = new Error(
          `Backend '${id}' field '${arrayField}' must be a string array`,
        );
        err.code = "CAIRN_BACKEND_REGISTRY_INVALID";
        throw err;
      }
    }
    if (spec.envVar !== undefined && typeof spec.envVar !== "string") {
      const err = new Error(`Backend '${id}' field 'envVar' must be a string`);
      err.code = "CAIRN_BACKEND_REGISTRY_INVALID";
      throw err;
    }
  }

  return registry;
}

/** Load and validate the declarative backends registry JSON synchronously. */
export function loadBackendRegistry(
  registryPath = DEFAULT_BACKENDS_REGISTRY_PATH,
) {
  const raw = fs.readFileSync(registryPath, "utf8");
  const parsed = JSON.parse(raw);
  return validateBackendRegistry(parsed);
}

function resolveBinary(envVars, fallbackNames, env) {
  const vars = Array.isArray(envVars) ? envVars : [envVars];
  for (const envVarName of vars) {
    if (!envVarName) continue;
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
      const found = findOnPath(trimmed, env?.PATH);
      return found
        ? { available: true, path: found, source: envVarName }
        : {
            available: false,
            path: null,
            source: envVarName,
            reason: "configured binary not found on PATH",
          };
    }
  }
  for (const name of fallbackNames) {
    const found = findOnPath(name, env?.PATH);
    if (found) return { available: true, path: found, source: "PATH" };
  }
  return { available: false, path: null, source: "none" };
}

/**
 * Probe optional external backend CLIs declared in `plugins/backends.json` without invoking a shell.
 */
export async function probeBackends({
  env = process.env,
  verifyVersion = false,
  registryPath = DEFAULT_BACKENDS_REGISTRY_PATH,
} = {}) {
  const registry = loadBackendRegistry(registryPath);
  const backends = {
    "builtin-csg": {
      available: true,
      kind: "builtin",
      engine: "pure-js-bsp-v1",
    },
  };

  for (const [id, spec] of Object.entries(registry.backends)) {
    const envVars = [spec.envVar, ...(spec.legacyEnvVars ?? [])].filter(
      Boolean,
    );
    const aliases =
      Array.isArray(spec.aliases) && spec.aliases.length > 0
        ? spec.aliases
        : [id];
    const resolved = resolveBinary(envVars, aliases, env);
    backends[id] = {
      ...resolved,
      license: spec.license,
      isolationMode: spec.isolationMode,
      managementScope: spec.managementScope ?? "user-managed",
    };
  }

  if (verifyVersion) {
    const minimalEnv = buildMinimalEnv(env);
    for (const [id, spec] of Object.entries(registry.backends)) {
      const entry = backends[id];
      if (!entry?.available || !entry.path) continue;
      const versionArgs =
        Array.isArray(spec.versionArgs) && spec.versionArgs.length > 0
          ? spec.versionArgs
          : ["--version"];
      const probeEnv = id === "tela" ? buildTelaMinimalEnv(env) : minimalEnv;
      try {
        const { stdout } = await execFileAsync(entry.path, versionArgs, {
          shell: false,
          env: probeEnv,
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

  if (backends.sculta) {
    backends.forma = {
      ...backends.sculta,
      aliasOf: "sculta",
    };
  }

  return {
    activeDefault: "builtin-csg",
    backends,
  };
}

/**
 * Run an optional external backend (`sculta`, legacy `forma` alias, `blender`, `tela`, `hyperframes`, `ffmpeg`)
 * via `execFile` (`shell: false`), automatically falling back to `builtin-csg` when unavailable or on
 * execution failure unless `failClosed` is enabled or a blocked Blender arbitrary-script flag is supplied.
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
  registryPath = DEFAULT_BACKENDS_REGISTRY_PATH,
} = {}) {
  const runFallback = async (reason, extra = {}) => {
    const value = typeof fallback === "function" ? await fallback() : undefined;
    return {
      backendUsed: "builtin-csg",
      fallback: backend !== "builtin-csg",
      reason,
      result: value,
      ...extra,
    };
  };

  if (backend === "builtin-csg") {
    return runFallback("builtin requested");
  }

  const registry = loadBackendRegistry(registryPath);
  const resolvedBackend = backend === "forma" ? "sculta" : backend;

  if (!Object.hasOwn(registry.backends, resolvedBackend)) {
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
    resolvedBackend === "blender" &&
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

  const probe = await probeBackends({ env, registryPath });
  const target = probe.backends[resolvedBackend];
  if (!target?.available || !target.path) {
    const reason = target?.reason ?? `${resolvedBackend} binary unavailable`;
    if (failClosed) {
      const err = new Error(reason);
      err.code = "CAIRN_EXTERNAL_BACKEND_UNAVAILABLE";
      throw err;
    }
    return runFallback(reason, { resolvedBackend });
  }

  const runExec = execFileImpl ?? execFileAsync;
  const childEnv =
    resolvedBackend === "tela"
      ? buildTelaMinimalEnv(env)
      : buildMinimalEnv(env);
  try {
    const { stdout, stderr } = await runExec(target.path, args, {
      shell: false,
      env: childEnv,
      timeout: timeoutMs,
      maxBuffer,
    });
    return {
      backendUsed: backend,
      resolvedBackend,
      fallback: false,
      stdout,
      stderr,
    };
  } catch (err) {
    if (failClosed) {
      const wrapped = new Error(
        err?.message ?? `${resolvedBackend} execution failed`,
      );
      wrapped.code = "CAIRN_EXTERNAL_BACKEND_FAILED";
      wrapped.cause = err;
      throw wrapped;
    }
    return runFallback(err?.message ?? `${resolvedBackend} execution failed`, {
      resolvedBackend,
    });
  }
}
