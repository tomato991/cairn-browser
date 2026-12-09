import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type {
  PolicyDisabledEntry,
  PolicyPinEntry,
  SkillsPolicy,
} from "./types.js";

/** Resolve policy lockfile path without importing env.ts (Node 21+ safe). */
export function resolvePolicyPath(
  policyPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (policyPath && policyPath.trim()) {
    return resolve(policyPath.trim());
  }
  const explicit = env.CAIRN_SKILLS_POLICY_PATH?.trim();
  if (explicit) return resolve(explicit);
  const configDir = env.CAIRN_CONFIG_DIR?.trim();
  if (configDir) return join(resolve(configDir), "skills-policy.json");
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig) return join(resolve(xdgConfig), "cairn", "skills-policy.json");
  const home = env.HOME?.trim() || homedir();
  return join(resolve(home), ".config", "cairn", "skills-policy.json");
}

export function createEmptyPolicy(
  updatedAt = "1970-01-01T00:00:00.000Z",
): SkillsPolicy {
  return {
    schemaVersion: 1,
    updatedAt,
    pins: {},
    disabled: {},
  };
}

function normalizePins(raw: unknown): Record<string, PolicyPinEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, PolicyPinEntry> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (!name.trim() || !entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const normalized: PolicyPinEntry = {
      pinnedAt:
        typeof obj.pinnedAt === "string" && obj.pinnedAt
          ? obj.pinnedAt
          : "1970-01-01T00:00:00.000Z",
    };
    if (typeof obj.version === "string" && obj.version.trim()) {
      normalized.version = obj.version.trim();
    }
    if (typeof obj.sha256 === "string" && obj.sha256.trim()) {
      normalized.sha256 = obj.sha256.trim().toLowerCase();
    }
    if (typeof obj.source === "string" && obj.source.trim()) {
      normalized.source = obj.source.trim();
    }
    if (typeof obj.reason === "string" && obj.reason.trim()) {
      normalized.reason = obj.reason.trim();
    }
    out[name.trim()] = normalized;
  }
  return out;
}

function normalizeDisabled(raw: unknown): Record<string, PolicyDisabledEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, PolicyDisabledEntry> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (!name.trim() || !entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const normalized: PolicyDisabledEntry = {
      disabledAt:
        typeof obj.disabledAt === "string" && obj.disabledAt
          ? obj.disabledAt
          : "1970-01-01T00:00:00.000Z",
    };
    if (typeof obj.reason === "string" && obj.reason.trim()) {
      normalized.reason = obj.reason.trim();
    }
    out[name.trim()] = normalized;
  }
  return out;
}

export async function loadPolicy(
  policyPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string; exists: boolean; policy: SkillsPolicy }> {
  const targetPath = resolvePolicyPath(policyPath, env);
  if (!existsSync(targetPath)) {
    return {
      path: targetPath,
      exists: false,
      policy: createEmptyPolicy(),
    };
  }
  const raw = await readFile(targetPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: any) {
    throw new Error(
      `invalid skills-policy.json at ${targetPath}: ${error?.message ?? error}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `invalid skills-policy.json at ${targetPath}: expected object`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(
      `unsupported skills-policy.json schemaVersion at ${targetPath}: ${String(obj.schemaVersion)}`,
    );
  }
  return {
    path: targetPath,
    exists: true,
    policy: {
      schemaVersion: 1,
      updatedAt:
        typeof obj.updatedAt === "string" && obj.updatedAt
          ? obj.updatedAt
          : new Date(0).toISOString(),
      pins: normalizePins(obj.pins),
      disabled: normalizeDisabled(obj.disabled),
    },
  };
}

export async function savePolicy(
  targetPath: string,
  policy: SkillsPolicy,
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  const serialized = `${JSON.stringify(policy, null, 2)}\n`;
  await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  await rename(tmpPath, targetPath);
}

export interface PolicyMutationInput {
  name: string;
  version?: string;
  sha256?: string;
  source?: string;
  reason?: string;
  policyPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: string;
}

export interface PolicyMutationResult {
  ok: true;
  action: "pin" | "unpin" | "disable" | "enable";
  name: string;
  policyPath: string;
  changed: boolean;
  policy: SkillsPolicy;
}

function assertValidSkillName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("skill name must not be empty");
  }
  return trimmed;
}

export async function pinSkill(
  input: PolicyMutationInput,
): Promise<PolicyMutationResult> {
  const name = assertValidSkillName(input.name);
  const { path, policy } = await loadPolicy(input.policyPath, input.env);
  const now = input.now ?? new Date().toISOString();
  const nextEntry: PolicyPinEntry = {
    ...(input.version?.trim() ? { version: input.version.trim() } : {}),
    ...(input.sha256?.trim()
      ? { sha256: input.sha256.trim().toLowerCase() }
      : {}),
    ...(input.source?.trim() ? { source: input.source.trim() } : {}),
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    pinnedAt: now,
  };
  policy.pins[name] = nextEntry;
  policy.updatedAt = now;
  await savePolicy(path, policy);
  return {
    ok: true,
    action: "pin",
    name,
    policyPath: path,
    changed: true,
    policy,
  };
}

export async function unpinSkill(
  input: PolicyMutationInput,
): Promise<PolicyMutationResult> {
  const name = assertValidSkillName(input.name);
  const { path, policy } = await loadPolicy(input.policyPath, input.env);
  const existed = Object.prototype.hasOwnProperty.call(policy.pins, name);
  if (existed) {
    delete policy.pins[name];
    policy.updatedAt = input.now ?? new Date().toISOString();
    await savePolicy(path, policy);
  }
  return {
    ok: true,
    action: "unpin",
    name,
    policyPath: path,
    changed: existed,
    policy,
  };
}

export async function disableSkill(
  input: PolicyMutationInput,
): Promise<PolicyMutationResult> {
  const name = assertValidSkillName(input.name);
  const { path, policy } = await loadPolicy(input.policyPath, input.env);
  const now = input.now ?? new Date().toISOString();
  policy.disabled[name] = {
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    disabledAt: now,
  };
  policy.updatedAt = now;
  await savePolicy(path, policy);
  return {
    ok: true,
    action: "disable",
    name,
    policyPath: path,
    changed: true,
    policy,
  };
}

export async function enableSkill(
  input: PolicyMutationInput,
): Promise<PolicyMutationResult> {
  const name = assertValidSkillName(input.name);
  const { path, policy } = await loadPolicy(input.policyPath, input.env);
  const existed = Object.prototype.hasOwnProperty.call(policy.disabled, name);
  if (existed) {
    delete policy.disabled[name];
    policy.updatedAt = input.now ?? new Date().toISOString();
    await savePolicy(path, policy);
  }
  return {
    ok: true,
    action: "enable",
    name,
    policyPath: path,
    changed: existed,
    policy,
  };
}
