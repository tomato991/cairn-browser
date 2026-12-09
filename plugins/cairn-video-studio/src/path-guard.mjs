// Canonical realpath-verified path containment for @cairn/video-studio.

import fs from "node:fs";
import path from "node:path";

export const ALLOWED_MEDIA_EXTENSIONS = Object.freeze(
  new Set([
    ".mp4",
    ".mkv",
    ".mov",
    ".webm",
    ".wav",
    ".aac",
    ".m4a",
    ".json",
    ".html",
    ".css",
    ".js",
    ".png",
    ".ass",
  ]),
);

function isInsideRoot(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

function normalizeAllowedExtensions(options) {
  if (!options) return ALLOWED_MEDIA_EXTENSIONS;
  if (options instanceof Set) return options;
  if (Array.isArray(options)) {
    return new Set(options.map((ext) => String(ext).toLowerCase()));
  }
  if (typeof options === "object" && options.allowedExtensions != null) {
    return options.allowedExtensions instanceof Set
      ? options.allowedExtensions
      : new Set(
          [...options.allowedExtensions].map((ext) =>
            String(ext).toLowerCase(),
          ),
        );
  }
  return ALLOWED_MEDIA_EXTENSIONS;
}

function validateRelativeSegments(exportRoot, relPath) {
  if (typeof exportRoot !== "string" || !exportRoot.trim()) {
    throw new TypeError("exportRoot must be a non-empty directory path");
  }
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new TypeError("Path must be a non-empty relative path");
  }
  if (relPath.includes("\0") || exportRoot.includes("\0")) {
    throw new Error("Null byte rejected in path");
  }

  const trimmed = relPath.trim();
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Absolute paths are forbidden: ${relPath}`);
  }

  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Parent traversal ('..') is forbidden in path: ${relPath}`);
  }
  if (trimmed.startsWith("-") || segments.some((seg) => seg.startsWith("-"))) {
    throw new Error(`Leading '-' filenames are forbidden in path: ${relPath}`);
  }

  return trimmed;
}

function ensureRealRoot(exportRoot) {
  const realRoot = fs.realpathSync(exportRoot);
  const rootStat = fs.statSync(realRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`exportRoot is not a directory: ${exportRoot}`);
  }
  return realRoot;
}

function verifyCandidateContainment(realRoot, candidate, rawRelPath) {
  let probe = path.dirname(candidate);
  const missingTail = [path.basename(candidate)];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missingTail.unshift(path.basename(probe));
    probe = parent;
  }

  const realParent = fs.realpathSync(probe);
  if (!isInsideRoot(realRoot, realParent)) {
    throw new Error(`Symlink parent escapes exportRoot: ${rawRelPath}`);
  }

  // Check lstatSync as well as existsSync so dangling symlinks pointing outside cannot slip through.
  let lstat = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (lstat && lstat.isSymbolicLink()) {
    let linkTarget;
    try {
      linkTarget = fs.realpathSync(candidate);
    } catch {
      throw new Error(`Symlink target escapes exportRoot: ${rawRelPath}`);
    }
    if (!isInsideRoot(realRoot, linkTarget)) {
      throw new Error(`Symlink target escapes exportRoot: ${rawRelPath}`);
    }
  }

  return path.join(realParent, ...missingTail);
}

/**
 * Resolve exportRoot with precedence: CAIRN_VIDEO_EXPORT_ROOT -> exportRoot -> process.cwd().
 */
export function resolveExportRoot({
  exportRoot = undefined,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const fromEnv = env?.CAIRN_VIDEO_EXPORT_ROOT;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    if (fromEnv.includes("\0")) {
      throw new Error("Null byte rejected in CAIRN_VIDEO_EXPORT_ROOT");
    }
    return path.resolve(fromEnv.trim());
  }
  if (exportRoot !== undefined && exportRoot !== null) {
    if (typeof exportRoot !== "string" || !exportRoot.trim()) {
      throw new TypeError("exportRoot must be a non-empty directory path");
    }
    if (exportRoot.includes("\0")) {
      throw new Error("Null byte rejected in exportRoot");
    }
    return path.resolve(exportRoot.trim());
  }
  return path.resolve(cwd);
}

/**
 * Resolve a user-supplied relative file path strictly inside `exportRoot`,
 * enforcing extension allowlist, non-leading-dash names, and realpath containment.
 */
export function resolveSafeExportPath(
  exportRoot,
  relPath,
  options = undefined,
) {
  const allowedExtensions = normalizeAllowedExtensions(options);
  const trimmed = validateRelativeSegments(exportRoot, relPath);

  const ext = path.extname(trimmed).toLowerCase();
  if (!allowedExtensions.has(ext)) {
    throw new Error(
      `Unsupported extension '${ext || "(none)"}'; allowed: ${[...allowedExtensions].join(", ")}`,
    );
  }

  const realRoot = ensureRealRoot(exportRoot);
  const candidate = path.resolve(realRoot, trimmed);
  if (candidate === realRoot || !candidate.startsWith(realRoot + path.sep)) {
    throw new Error(`Path escapes exportRoot: ${relPath}`);
  }

  return verifyCandidateContainment(realRoot, candidate, relPath);
}

/**
 * Resolve a user-supplied relative directory path strictly inside `exportRoot`.
 */
export function resolveSafeDirPath(
  exportRoot,
  relPath,
  { allowRoot = false } = {},
) {
  const trimmed = validateRelativeSegments(exportRoot, relPath);
  const realRoot = ensureRealRoot(exportRoot);
  const candidate = path.resolve(realRoot, trimmed);

  if (candidate === realRoot) {
    if (!allowRoot) {
      throw new Error(
        `Directory path must name a subdirectory inside exportRoot: ${relPath}`,
      );
    }
    return realRoot;
  }
  if (!candidate.startsWith(realRoot + path.sep)) {
    throw new Error(`Directory path escapes exportRoot: ${relPath}`);
  }

  return verifyCandidateContainment(realRoot, candidate, relPath);
}
