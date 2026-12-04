// Per-profile Chrome directories. Only the host touches this module; agents
// see profile ids and running state.

import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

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

const SKIP_TEMPLATE_ENTRIES = new Set([
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
  "Cache",
  "Code Cache",
  "GPUCache",
  "Crashpad",
  "ShaderCache",
  ".meta.json",
]);

function profileError(
  error_code: string,
  message: string,
): Error & { error_code: string } {
  return Object.assign(new Error(message), { error_code });
}

function normalizeProfileIdCandidate(name: string): string {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

function hasTraversalSegment(value: string): boolean {
  return value.includes("\0") || value.split(/[/\\]+/).includes("..");
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !isAbsolute(rel))
  );
}

async function resolveAllowedTemplateRoots(
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const rawRoots = env.EGO_PROFILE_TEMPLATE_ROOT
    ? [resolve(env.EGO_PROFILE_TEMPLATE_ROOT)]
    : [
        profilesRoot(env),
        ...(env.HOME ? [resolve(env.HOME)] : []),
        resolve(tmpdir()),
      ];
  return Promise.all(rawRoots.map((root) => realpath(root).catch(() => root)));
}

async function resolveTemplateSourceDir(
  templateIdOrDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ sourceRoot: string; skipRootMeta: boolean }> {
  if (typeof templateIdOrDir !== "string" || !templateIdOrDir.trim()) {
    throw profileError(
      "EGO_INVALID_ARGUMENT",
      "template path or id is required",
    );
  }
  if (hasTraversalSegment(templateIdOrDir)) {
    throw profileError(
      "EGO_INVALID_ARGUMENT",
      "path traversal is not allowed in template path",
    );
  }
  if (PROFILE_ID.test(templateIdOrDir)) {
    if (!(await profileExists(templateIdOrDir, env))) {
      throw profileError(
        "EGO_PROFILE_NOT_FOUND",
        `Profile template not found: ${templateIdOrDir}`,
      );
    }
    const baseDir = profileDir(templateIdOrDir, env);
    const realBase = await realpath(baseDir);
    const dataDir = join(baseDir, "data");
    try {
      const dataStat = await stat(dataDir);
      if (dataStat.isDirectory()) {
        const realData = await realpath(dataDir);
        if (!isWithinRoot(realData, realBase)) {
          throw profileError(
            "EGO_POLICY_DENIED",
            "profile template data directory escapes profile root",
          );
        }
        return { sourceRoot: realData, skipRootMeta: false };
      }
    } catch (error: any) {
      if (error?.error_code) throw error;
    }
    return { sourceRoot: realBase, skipRootMeta: true };
  }
  if (!isAbsolute(templateIdOrDir)) {
    throw profileError(
      "EGO_INVALID_ARGUMENT",
      "template must be a valid profile id or an absolute directory path",
    );
  }
  let realSource: string;
  try {
    realSource = await realpath(templateIdOrDir);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      throw profileError(
        "EGO_PROFILE_NOT_FOUND",
        `Profile template directory not found: ${templateIdOrDir}`,
      );
    }
    throw error;
  }
  const sourceStat = await stat(realSource);
  if (!sourceStat.isDirectory()) {
    throw profileError(
      "EGO_INVALID_ARGUMENT",
      "template path must be a directory",
    );
  }
  const allowedRoots = await resolveAllowedTemplateRoots(env);
  const withinAllowed = allowedRoots.some((root) =>
    isWithinRoot(realSource, root),
  );
  if (!withinAllowed) {
    throw profileError(
      "EGO_POLICY_DENIED",
      "template directory is outside allowed template root",
    );
  }
  return { sourceRoot: realSource, skipRootMeta: false };
}

type CopyPlan = {
  dirs: string[];
  files: Array<{ src: string; rel: string }>;
  skippedEntries: number;
};

async function collectTemplateCopyPlan(
  sourceRoot: string,
  skipRootMeta: boolean,
): Promise<CopyPlan> {
  const plan: CopyPlan = { dirs: [], files: [], skippedEntries: 0 };
  const rootStat = await stat(sourceRoot);
  const visitedDirs = new Set<string>([`${rootStat.dev}:${rootStat.ino}`]);

  async function walk(currentDir: string, relBase: string, depth: number) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        SKIP_TEMPLATE_ENTRIES.has(entry.name) ||
        (skipRootMeta && depth === 0 && entry.name === "meta.json")
      ) {
        plan.skippedEntries += 1;
        continue;
      }
      const entryPath = join(currentDir, entry.name);
      const relPath = relBase ? join(relBase, entry.name) : entry.name;
      const linkInfo = await lstat(entryPath);
      let copySrc = entryPath;
      let targetStat = linkInfo;
      if (linkInfo.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = await realpath(entryPath);
        } catch {
          throw profileError(
            "EGO_POLICY_DENIED",
            `template contains broken or escaping symlink: ${relPath}`,
          );
        }
        if (!isWithinRoot(resolvedTarget, sourceRoot)) {
          throw profileError(
            "EGO_POLICY_DENIED",
            `template symlink escapes source root: ${relPath}`,
          );
        }
        copySrc = resolvedTarget;
        targetStat = await stat(resolvedTarget);
      }
      if (targetStat.isDirectory()) {
        const dirKey = `${targetStat.dev}:${targetStat.ino}`;
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
        plan.dirs.push(relPath);
        await walk(copySrc, relPath, depth + 1);
      } else if (targetStat.isFile()) {
        plan.files.push({ src: copySrc, rel: relPath });
      }
    }
  }

  await walk(sourceRoot, "", 0);
  return plan;
}

/**
 * Copy a profile template (existing profile ID or safe absolute directory) into a new profile,
 * skipping Chrome transient locks/caches and rejecting path traversal or escaping symlinks.
 */
export async function copyProfileTemplate(
  templateIdOrDir: string,
  targetName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  id: string;
  name: string;
  createdAt: number;
  copiedFiles: number;
  skippedEntries: number;
}> {
  const { sourceRoot, skipRootMeta } = await resolveTemplateSourceDir(
    templateIdOrDir,
    env,
  );
  const plan = await collectTemplateCopyPlan(sourceRoot, skipRootMeta);
  const candidateId = normalizeProfileIdCandidate(targetName);
  const existedBefore = PROFILE_ID.test(candidateId)
    ? await profileExists(candidateId, env)
    : false;
  const created = await createProfile(targetName, env);
  const targetDir = profileDir(created.id, env);
  const targetDataDir = join(targetDir, "data");
  try {
    await mkdir(targetDataDir, { recursive: true, mode: 0o700 });
    for (const relDir of plan.dirs) {
      await mkdir(join(targetDataDir, relDir), {
        recursive: true,
        mode: 0o700,
      });
    }
    for (const file of plan.files) {
      await copyFile(file.src, join(targetDataDir, file.rel));
    }
  } catch (error) {
    if (!existedBefore) {
      await removeProfileDir(targetDir).catch(() => {});
    }
    throw error;
  }
  return {
    ...created,
    copiedFiles: plan.files.length,
    skippedEntries: plan.skippedEntries,
  };
}
