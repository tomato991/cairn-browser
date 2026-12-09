import { existsSync } from "node:fs";

export const MACOS_CAIRN_CLI = "/Applications/Cairn.app/Contents/MacOS/cairn";

export function resolveCairnCli({
  configured = process.env.CAIRN_REAL_E2E_CLI ||
    process.env.EGO_BROWSER_REAL_E2E_CLI,
  platform = process.platform,
  pathExists = existsSync,
} = {}) {
  if (typeof configured === "string" && configured.trim()) {
    return configured.trim();
  }
  if (platform === "darwin" && pathExists(MACOS_CAIRN_CLI)) {
    return MACOS_CAIRN_CLI;
  }
  return "cairn";
}
