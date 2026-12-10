// Bundled browser assets (icons, home page, 6 theme extensions) live next to
// the build output. The same lookup serves `dist/out/index.js`, the per-file
// build under `dist/src`, and the package's source `assets/` tree during
// development.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  THEME_CATALOG,
  preferredThemeMode,
  resolveTheme,
  themeDirectoryFor,
  type ResolvedTheme,
} from "./theme.js";

const maxAssetWalk = 6;

/**
 * Find the directory that holds `home.html`. In the dist layout this is
 * `<out>/assets`; from the per-file build it resolves up to `package/cairn/assets`.
 */
export function assetsDirectory(
  moduleUrl: string | URL = import.meta.url,
): string | undefined {
  let directory = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < maxAssetWalk; depth += 1) {
    const candidate = join(directory, "assets");
    if (existsSync(join(candidate, "home.html"))) return candidate;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

function envFlag(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const cairn = env[`CAIRN_${name}`];
  const ego = env[`EGO_${name}`];
  return cairn ?? ego ?? fallback;
}

/** CAIRN_CHROME_THEME=0 turns the bundled theme extension off. */
export function themeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, "CHROME_THEME", "1") !== "0";
}

/** CAIRN_HOME=0 restores the plain about:blank startup page. */
export function homeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, "HOME", "1") !== "0";
}

/**
 * The theme extension directory for the current preference. `CAIRN_THEME`
 * overrides the stored mode for one launch, which is what the screenshot and
 * smoke-test workflow uses. An explicit `themeMode` wins over both: the host
 * passes the shell it resolved for a restart so a stale process env can never
 * pin Chrome to the old theme.
 */
export function themeDirectory(
  env: NodeJS.ProcessEnv = process.env,
  assets = assetsDirectory(),
  themeMode?: ResolvedTheme,
): string | undefined {
  if (!themeEnabled(env) || !assets) return undefined;
  const resolved = themeMode ?? resolveTheme(preferredThemeMode(env), env);
  return themeDirectoryFor(resolved, assets);
}

export function themeAssetDirectories(
  assets = assetsDirectory(),
): Record<ResolvedTheme, string | undefined> {
  return Object.fromEntries(
    THEME_CATALOG.map((entry) => [
      entry.id,
      themeDirectoryFor(entry.id, assets),
    ]),
  ) as Record<ResolvedTheme, string | undefined>;
}

/** Chrome flags that load the bundled theme extension (and optionally allow third-party extensions). */
export function themeArguments(
  env: NodeJS.ProcessEnv = process.env,
  assets = assetsDirectory(),
  themeMode?: ResolvedTheme,
  options?: { allowThirdPartyExtensions?: boolean },
): string[] {
  const directory = themeDirectory(env, assets, themeMode);
  if (!directory) return [];
  return options?.allowThirdPartyExtensions
    ? [`--load-extension=${directory}`]
    : [
        `--load-extension=${directory}`,
        `--disable-extensions-except=${directory}`,
      ];
}

/** file:// URL of the branded home page, or undefined when disabled/missing. */
export function homeUrl(
  env: NodeJS.ProcessEnv = process.env,
  assets = assetsDirectory(),
): string | undefined {
  if (!homeEnabled(env) || !assets) return undefined;
  const home = join(assets, "home.html");
  return existsSync(home) ? pathToFileURL(home).href : undefined;
}
