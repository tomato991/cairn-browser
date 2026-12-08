// Canonical realpath-verified export path jail.

import fs from "node:fs";
import path from "node:path";

export const ALLOWED_EXPORT_EXTENSIONS = new Set([".glb", ".stl", ".obj"]);

function isInsideRoot(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

/**
 * Resolve a user-supplied relative export path strictly inside `exportRoot`.
 * Rejects absolute paths, `..`, null bytes, symlink escapes, and disallowed extensions.
 */
export function resolveSafeExportPath(
  exportRoot,
  relPath,
  options = undefined,
) {
  let allowedExtensions = ALLOWED_EXPORT_EXTENSIONS;
  if (options instanceof Set) {
    allowedExtensions = options;
  } else if (Array.isArray(options)) {
    allowedExtensions = new Set(
      options.map((ext) => String(ext).toLowerCase()),
    );
  } else if (
    options &&
    typeof options === "object" &&
    options.allowedExtensions != null
  ) {
    allowedExtensions =
      options.allowedExtensions instanceof Set
        ? options.allowedExtensions
        : new Set(
            [...options.allowedExtensions].map((ext) =>
              String(ext).toLowerCase(),
            ),
          );
  }
  if (typeof exportRoot !== "string" || !exportRoot.trim()) {
    throw new TypeError("exportRoot must be a non-empty directory path");
  }
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new TypeError("Export path must be a non-empty relative path");
  }
  if (relPath.includes("\0") || exportRoot.includes("\0")) {
    throw new Error("Null byte rejected in export path");
  }

  const trimmed = relPath.trim();
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Absolute export paths are forbidden: ${relPath}`);
  }

  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === "..")) {
    throw new Error(
      `Parent traversal ('..') is forbidden in export path: ${relPath}`,
    );
  }

  const ext = path.extname(trimmed).toLowerCase();
  if (!allowedExtensions.has(ext)) {
    throw new Error(
      `Unsupported export extension '${ext || "(none)"}'; allowed: ${[...allowedExtensions].join(", ")}`,
    );
  }

  const realRoot = fs.realpathSync(exportRoot);
  const candidate = path.resolve(realRoot, trimmed);

  if (candidate === realRoot || !candidate.startsWith(realRoot + path.sep)) {
    throw new Error(`Export path escapes exportRoot: ${relPath}`);
  }

  // Walk upward to the nearest existing ancestor and verify its canonical realpath stays inside realRoot.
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
    throw new Error(`Symlink parent escapes exportRoot: ${relPath}`);
  }

  // If the target path already exists (e.g., as a symlink), ensure it does not point outside realRoot.
  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.realpathSync(candidate);
      if (!isInsideRoot(realRoot, linkTarget)) {
        throw new Error(`Symlink target escapes exportRoot: ${relPath}`);
      }
    }
  }

  return path.join(realParent, ...missingTail);
}
