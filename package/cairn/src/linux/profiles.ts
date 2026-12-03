// Per-profile Chrome directories. Only the host touches this module; agents
// see profile ids and running state.

import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const DEFAULT_PROFILE = "default";

export function profilesRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(
    env.EGO_PROFILE_DIR ||
      join(
        env.XDG_DATA_HOME || join(env.HOME || ".", ".local", "share"),
        "ego-lite",
        "profiles",
      ),
  );
}

export function profileDir(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!PROFILE_ID.test(id))
    throw Object.assign(new Error("invalid profile id"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  return join(profilesRoot(env), id);
}

export async function listProfileDirs(
  env: NodeJS.ProcessEnv = process.env,
): Promise<
  Array<{ id: string; name: string; createdAt: number; running?: boolean }>
> {
  const root = profilesRoot(env);
  let entries: string[] = [];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  const result = [];
  for (const id of entries) {
    if (!PROFILE_ID.test(id)) continue;
    try {
      const info = await stat(join(root, id, "meta.json"));
      if (info.size > 64 * 1024) continue;
      const meta = JSON.parse(
        await readFile(join(root, id, "meta.json"), "utf8"),
      );
      result.push({
        id,
        name: typeof meta.name === "string" ? meta.name : id,
        createdAt: Number(meta.createdAt) || 0,
      });
    } catch {}
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export async function createProfile(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ id: string; name: string; createdAt: number }> {
  const id = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!PROFILE_ID.test(id) || id === DEFAULT_PROFILE)
    throw Object.assign(new Error("invalid profile id"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  const dir = profileDir(id, env);
  await mkdir(join(dir, "data"), { recursive: true, mode: 0o700 });
  const meta = { name: id, createdAt: Date.now() };
  await writeFile(join(dir, "meta.json"), JSON.stringify(meta), {
    mode: 0o600,
    flag: "wx",
  }).catch((error: any) => {
    if (error?.code !== "EEXIST") throw error;
  });
  return { id, ...meta };
}

export async function markProfileDeleting(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ movedTo: string; removed: boolean }> {
  if (id === DEFAULT_PROFILE)
    throw Object.assign(new Error("default profile cannot be deleted"), {
      error_code: "EGO_POLICY_DENIED",
    });
  const dir = profileDir(id, env);
  const movedTo = join(profilesRoot(env), `.deleting-${id}-${Date.now()}`);
  await rename(dir, movedTo);
  return { movedTo, removed: false };
}

export async function removeProfileDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 5 });
}

/** Remove stale `.deleting-*` directories left by an interrupted delete. */
export async function sweepDeletingProfiles(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const root = profilesRoot(env);
  let entries: string[] = [];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(".deleting-")) continue;
    await rm(join(root, entry), { recursive: true, force: true }).catch(
      () => {},
    );
  }
}

export async function profileExists(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!PROFILE_ID.test(id)) return false;
  try {
    return (await stat(join(profileDir(id, env), "meta.json"))).isFile();
  } catch {
    return false;
  }
}
