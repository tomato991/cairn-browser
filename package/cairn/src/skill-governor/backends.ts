import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { BackendEntry, BackendRegistry } from "../supply-chain/types.js";

export interface ResolvedBackendStatus {
  requested: string;
  resolvedBackend: string;
  available: boolean;
  path?: string;
  source: string;
  license?: string;
  isolationMode?: string;
  managementScope?: string;
  reason?: string;
}

const BUILTIN_ALIASES: Record<string, string> = {
  forma: "sculta",
  "forma-cli": "sculta",
  "sculta-cli": "sculta",
};

const BUILTIN_ENV_VARS: Record<string, string[]> = {
  sculta: ["CAIRN_3D_SCULTA_BIN", "CAIRN_3D_FORMA_BIN"],
  blender: ["CAIRN_3D_BLENDER_BIN"],
  tela: ["CAIRN_H3_TELA_BIN"],
  hyperframes: ["CAIRN_VIDEO_HYPERFRAMES_BIN"],
  ffmpeg: ["CAIRN_VIDEO_FFMPEG_BIN"],
};

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(binName: string, pathEnv?: string): string | undefined {
  if (!pathEnv || typeof pathEnv !== "string") return undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export function resolveBackendsRegistryPath(
  options: {
    backendsPath?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): string | undefined {
  const candidates: string[] = [];
  if (options.backendsPath?.trim()) {
    candidates.push(resolve(options.backendsPath.trim()));
  }
  const envPath = options.env?.CAIRN_BACKENDS_PATH?.trim();
  if (envPath) {
    candidates.push(resolve(envPath));
  }
  if (options.cwd?.trim()) {
    candidates.push(resolve(options.cwd.trim(), "plugins", "backends.json"));
  }
  candidates.push(resolve(process.cwd(), "plugins", "backends.json"));

  let probeDir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    candidates.push(join(probeDir, "plugins", "backends.json"));
    const parent = dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }

  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return undefined;
}

export function loadBackendsRegistrySafe(
  options: {
    backendsPath?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): { registryPath?: string; registry?: BackendRegistry } {
  const registryPath = resolveBackendsRegistryPath(options);
  if (!registryPath) return {};
  try {
    const raw = readFileSync(registryPath, "utf8");
    const parsed = JSON.parse(raw) as BackendRegistry;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.backends &&
      typeof parsed.backends === "object"
    ) {
      return { registryPath, registry: parsed };
    }
  } catch {
    // Fall back to built-in alias mapping if registry cannot be read.
  }
  return { registryPath };
}

export function resolveBackendAlias(
  rawName: string,
  registry?: BackendRegistry,
): string {
  const key = rawName.trim().toLowerCase();
  if (!key) return key;

  const backends = registry?.backends;
  if (backends) {
    const direct = backends[key];
    if (direct && typeof direct === "object") {
      return (direct.aliasOf ?? key).trim().toLowerCase();
    }
    for (const [id, spec] of Object.entries(backends)) {
      if (!spec || typeof spec !== "object") continue;
      if (spec.aliases?.some((alias) => alias.trim().toLowerCase() === key)) {
        return (spec.aliasOf ?? id).trim().toLowerCase();
      }
      if (
        spec.previousRepos?.some((repo) =>
          repo.trim().toLowerCase().endsWith(`/${key}`),
        )
      ) {
        return (spec.aliasOf ?? id).trim().toLowerCase();
      }
    }
  }

  return BUILTIN_ALIASES[key] ?? key;
}

function resolveBinaryForEntry(
  id: string,
  entry: BackendEntry | undefined,
  env: NodeJS.ProcessEnv,
): { available: boolean; path?: string; source: string; reason?: string } {
  const envVars = [
    entry?.envVar,
    ...(entry?.legacyEnvVars ?? []),
    ...(BUILTIN_ENV_VARS[id] ?? []),
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const envVarName of new Set(envVars)) {
    const configured = env[envVarName]?.trim();
    if (!configured) continue;
    if (
      isAbsolute(configured) ||
      configured.includes("/") ||
      configured.includes("\\")
    ) {
      return isExecutableFile(configured)
        ? { available: true, path: configured, source: envVarName }
        : {
            available: false,
            source: envVarName,
            reason: `configured binary not executable: ${configured}`,
          };
    }
    const found = findOnPath(configured, env.PATH);
    return found
      ? { available: true, path: found, source: envVarName }
      : {
          available: false,
          source: envVarName,
          reason: `configured binary not found on PATH: ${configured}`,
        };
  }

  const aliases =
    entry?.aliases && entry.aliases.length > 0
      ? entry.aliases
      : id === "sculta"
        ? ["sculta", "sculta-cli", "forma", "forma-cli"]
        : [id];

  for (const alias of aliases) {
    const found = findOnPath(alias, env.PATH);
    if (found) {
      return { available: true, path: found, source: "PATH" };
    }
  }

  return {
    available: false,
    source: "none",
    reason: `${id} binary unavailable`,
  };
}

export function checkRequiredBackends(
  requiresBackends: string[],
  options: {
    backendsPath?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    registry?: BackendRegistry;
  } = {},
): ResolvedBackendStatus[] {
  if (!requiresBackends.length) return [];
  const env = options.env ?? process.env;
  const registry =
    options.registry ?? loadBackendsRegistrySafe({ ...options, env }).registry;

  const results: ResolvedBackendStatus[] = [];
  for (const rawName of requiresBackends) {
    const requested = rawName.trim();
    if (!requested) continue;
    const resolvedBackend = resolveBackendAlias(requested, registry);
    const entry = registry?.backends?.[resolvedBackend];
    const bin = resolveBinaryForEntry(resolvedBackend, entry, env);
    results.push({
      requested,
      resolvedBackend,
      available: bin.available,
      ...(bin.path ? { path: bin.path } : {}),
      source: bin.source,
      ...(entry?.license ? { license: entry.license } : {}),
      ...(entry?.isolationMode ? { isolationMode: entry.isolationMode } : {}),
      ...(entry?.managementScope
        ? { managementScope: entry.managementScope }
        : {}),
      ...(bin.reason ? { reason: bin.reason } : {}),
    });
  }
  return results;
}

export function probeRegistryBackends(
  options: {
    backendsPath?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): {
  registryPath?: string;
  backends: Record<string, Record<string, unknown>>;
} {
  const env = options.env ?? process.env;
  const { registryPath, registry } = loadBackendsRegistrySafe({
    ...options,
    env,
  });
  const backends: Record<string, Record<string, unknown>> = {};
  const entries = registry?.backends ?? {};

  for (const [id, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.aliasOf) continue;
    const resolved = resolveBinaryForEntry(id, entry, env);
    backends[id] = {
      id,
      displayName: entry.displayName ?? id,
      upstreamRepo: entry.upstreamRepo,
      available: resolved.available,
      path: resolved.path ?? null,
      source: resolved.source,
      license: entry.license,
      isolationMode: entry.isolationMode,
      managementScope: entry.managementScope,
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
  }

  if (backends.sculta) {
    backends.forma = {
      ...backends.sculta,
      id: "forma",
      aliasOf: "sculta",
    };
  }

  return { registryPath, backends };
}
