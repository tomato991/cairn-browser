import { execFileSync } from "node:child_process";
import { findChrome } from "../../dist/src/linux/launcher.js";

/**
 * Probe short git commit SHA for a repository directory.
 * Returns null if git is unavailable or the path is outside a repository.
 */
export function probeGitCommit(repoDir) {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Probe host Google Chrome / Chromium version string without exposing executable paths.
 */
export function probeChromeVersion(env = process.env) {
  try {
    const executable = findChrome(env);
    if (!executable) {
      return null;
    }
    const out = execFileSync(executable, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Format an MCP `initialize` `serverInfo` payload as `name@version`.
 */
export function formatMcpServerVersion(serverInfo) {
  const name =
    typeof serverInfo?.name === "string" && serverInfo.name.length > 0
      ? serverInfo.name
      : null;
  const version =
    typeof serverInfo?.version === "string" && serverInfo.version.length > 0
      ? serverInfo.version
      : null;
  if (name && version) {
    return `${name}@${version}`;
  }
  return version ?? name ?? null;
}

/**
 * Assemble normalized software and competitor version metadata for benchmark reports.
 */
export function collectBenchEnvironmentVersions({
  pkgDir,
  cairnVersion,
  playwrightMcpPackage = null,
  mcpServerInfo = null,
  pythonPlaywrightVersion = null,
  chromiumVersion = null,
  llmModel = null,
  env = process.env,
}) {
  return {
    cairn: cairnVersion,
    cairnCommit: probeGitCommit(pkgDir),
    node: process.version,
    chrome: probeChromeVersion(env),
    playwrightMcp: playwrightMcpPackage,
    playwrightMcpServer: formatMcpServerVersion(mcpServerInfo),
    pythonPlaywright: pythonPlaywrightVersion ?? null,
    chromium: chromiumVersion ?? null,
    llmModel: llmModel ?? null,
  };
}
