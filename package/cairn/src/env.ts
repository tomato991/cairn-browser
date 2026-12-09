import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadEnvFile as loadNodeEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

import { applyCairnEnvAliases } from "./env-compat.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SRC_DIR, "..");

export function agentWorkspace() {
  const configured =
    process.env.CAIRN_BROWSER_AGENT_WORKSPACE ||
    process.env.EGO_BROWSER_AGENT_WORKSPACE;
  if (configured) {
    return resolvePath(configured);
  }

  const bundledSkill = resolve(SRC_DIR, "agent-skills", "cairn-browser");
  if (existsSync(bundledSkill)) {
    return bundledSkill;
  }

  const cairnSkill = resolve(REPO_ROOT, "..", "..", "skills", "cairn-browser");
  return existsSync(cairnSkill)
    ? cairnSkill
    : resolve(REPO_ROOT, "..", "..", "skills", "ego-browser");
}

/**
 * Root of the per-user state Cairn keeps between rounds: Page ledgers
 * and the shared download directory.
 */
export function runtimeStateDir() {
  return resolvePath(
    process.env.CAIRN_BROWSER_STATE_DIR ||
      process.env.EGO_BROWSER_STATE_DIR ||
      join(homedir(), ".cairn", "state"),
  );
}

function resolvePath(path) {
  if (path.startsWith("~")) {
    return resolve(
      process.env.HOME || process.env.USERPROFILE || ".",
      path.slice(1),
    );
  }
  return resolve(path);
}

function loadEnvFile(path) {
  if (!existsSync(path)) {
    return;
  }
  loadNodeEnvFile(path);
}

export function loadEnv() {
  // CAIRN_* aliases must land before the workspace lookup and before .env
  // content is visible to the rest of the harness.
  applyCairnEnvAliases();
  loadEnvFile(resolve(REPO_ROOT, ".env"));
  applyCairnEnvAliases();
  loadEnvFile(resolve(agentWorkspace(), ".env"));
  applyCairnEnvAliases();
}
