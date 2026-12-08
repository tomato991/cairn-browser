// Theme preference and shell-theme selection for the Linux host.
//
// The Chrome window chrome is bundled as six MV3 theme extensions
// (`chrome-theme`, `chrome-theme-light`, `chrome-theme-aurora`,
// `chrome-theme-amber`, `chrome-theme-crimson`, `chrome-theme-paper`). A JSON
// preference under the Linux state directory decides which one launchChrome
// loads, so a page-side or CLI switch can restart Chrome into the matching shell.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type ResolvedTheme =
  "dark" | "light" | "aurora" | "amber" | "crimson" | "paper";
export type ThemeMode = "system" | ResolvedTheme;
export type ThemeApplyResult = {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  restarted: boolean;
  deferred?: boolean;
};

export type ThemeCatalogEntry = {
  id: ResolvedTheme;
  label: string;
  tone: "dark" | "light";
  dir: string;
  accentHex: string;
  surfaceHex: string;
  description: string;
};

export const RESOLVED_THEMES: readonly ResolvedTheme[] = [
  "dark",
  "light",
  "aurora",
  "amber",
  "crimson",
  "paper",
];

export const THEME_MODES: readonly ThemeMode[] = ["system", ...RESOLVED_THEMES];

export const THEME_CATALOG: readonly ThemeCatalogEntry[] = [
  {
    id: "dark",
    label: "Obsidian",
    tone: "dark",
    dir: "chrome-theme",
    accentHex: "#64D2FF",
    surfaceHex: "#0B0D12",
    description: "Deep obsidian studio chrome with precision cyan accents.",
  },
  {
    id: "light",
    label: "Alabaster",
    tone: "light",
    dir: "chrome-theme-light",
    accentHex: "#0284C7",
    surfaceHex: "#F2F4F8",
    description: "Gallery porcelain chrome with crisp sapphire ink.",
  },
  {
    id: "aurora",
    label: "Aurora",
    tone: "dark",
    dir: "chrome-theme-aurora",
    accentHex: "#2DD4BF",
    surfaceHex: "#070D16",
    description: "Nordic midnight fjord with bioluminescent teal glow.",
  },
  {
    id: "amber",
    label: "Noir Gold",
    tone: "dark",
    dir: "chrome-theme-amber",
    accentHex: "#F5B041",
    surfaceHex: "#100D0B",
    description: "Analog cinema charcoal with champagne gold highlights.",
  },
  {
    id: "crimson",
    label: "Velvet Rose",
    tone: "dark",
    dir: "chrome-theme-crimson",
    accentHex: "#F472B6",
    surfaceHex: "#110A0E",
    description: "Darkroom plum velvet with rose quartz accents.",
  },
  {
    id: "paper",
    label: "Sandstone",
    tone: "light",
    dir: "chrome-theme-paper",
    accentHex: "#B45309",
    surfaceHex: "#F1ECE4",
    description: "Architectural limestone with burnished terracotta ink.",
  },
];

const THEME_DIR_BY_ID: Record<ResolvedTheme, string> = Object.fromEntries(
  THEME_CATALOG.map((entry) => [entry.id, entry.dir]),
) as Record<ResolvedTheme, string>;

export function isResolvedTheme(value: unknown): value is ResolvedTheme {
  return (
    typeof value === "string" &&
    (RESOLVED_THEMES as readonly string[]).includes(value)
  );
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || isResolvedTheme(value);
}

/**
 * State directory that holds `theme.json`. Mirrors the Linux state root so one
 * preference covers headed and headless hosts.
 */
export function themeStateDirectory(env: NodeJS.ProcessEnv = process.env) {
  const explicit =
    env.CAIRN_LINUX_STATE_DIR?.trim() || env.EGO_LINUX_STATE_DIR?.trim();
  if (explicit) return resolve(explicit);
  return resolve(
    env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
    "ego-lite",
    "linux",
  );
}

export function themePreferencePath(env: NodeJS.ProcessEnv = process.env) {
  return join(themeStateDirectory(env), "theme.json");
}

/**
 * `CAIRN_THEME` (or the `EGO_THEME` alias) forces a mode for this launch and
 * takes precedence over the stored preference. It is used for screenshots and
 * one-off launches, not as persistent configuration.
 */
export function environmentTheme(
  env: NodeJS.ProcessEnv = process.env,
): ThemeMode | undefined {
  for (const name of ["CAIRN_THEME", "EGO_THEME"]) {
    const value = env[name]?.trim();
    if (isThemeMode(value)) return value;
  }
  return undefined;
}

/** Stored preference; a missing or malformed file means `system`. */
export function readThemePreference(
  env: NodeJS.ProcessEnv = process.env,
): ThemeMode {
  try {
    const parsed = JSON.parse(readFileSync(themePreferencePath(env), "utf8"));
    return isThemeMode(parsed?.mode) ? parsed.mode : "system";
  } catch {
    return "system";
  }
}

/** Atomic write: temp file in the same directory, fsync, then rename. */
export async function writeThemePreference(
  mode: ThemeMode,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isThemeMode(mode)) throw new Error(`invalid theme mode: ${mode}`);
  clearSystemThemeCache();
  const directory = themeStateDirectory(env);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = themePreferencePath(env);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ mode })}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, target);
}

/** Parse `gsettings get ... color-scheme` output. */
export function parseColorScheme(output: string): ResolvedTheme | undefined {
  const value = output.trim().replace(/^['"]|['"]$/g, "");
  if (value === "prefer-dark") return "dark";
  if (value === "prefer-light") return "light";
  return undefined;
}

/**
 * GNOME before 42 has no `color-scheme` key; the GTK theme name is then the
 * signal Chrome itself uses for `prefers-color-scheme`.
 */
export function themeFromGtkTheme(
  output: string | undefined,
): ResolvedTheme | undefined {
  if (output === undefined) return undefined;
  const name = output.trim().replace(/^['"]|['"]$/g, "");
  if (!name) return undefined;
  return /dark/i.test(name) ? "dark" : "light";
}

const SYSTEM_THEME_CACHE_TTL_MS = 15_000;
let cachedSystemTheme:
  { key: string; resolved: ResolvedTheme; expiresAt: number } | undefined;

export function clearSystemThemeCache(): void {
  cachedSystemTheme = undefined;
}

function systemThemeCacheKey(env: NodeJS.ProcessEnv): string {
  return [
    env.PATH ?? "",
    env.DBUS_SESSION_BUS_ADDRESS ?? "",
    env.GSETTINGS_BACKEND ?? "",
    env.XDG_DATA_DIRS ?? "",
  ].join("\0");
}

function probeSystemTheme(env: NodeJS.ProcessEnv): ResolvedTheme {
  try {
    const output = execFileSync(
      "gsettings",
      ["list-recursively", "org.gnome.desktop.interface"],
      {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env,
      },
    );
    let colorScheme: string | undefined;
    let gtkTheme: string | undefined;
    for (const rawLine of output.split(/\r?\n/)) {
      const match =
        /^org\.gnome\.desktop\.interface\s+(color-scheme|gtk-theme)\s+(.+)$/.exec(
          rawLine.trim(),
        );
      if (!match) continue;
      if (match[1] === "color-scheme") colorScheme = match[2];
      else gtkTheme = match[2];
    }
    return (
      parseColorScheme(colorScheme ?? "") ??
      themeFromGtkTheme(gtkTheme) ??
      "dark"
    );
  } catch {
    return "dark";
  }
}

/**
 * Detect the OS light/dark theme once via `gsettings` and memoize in-process
 * so cold-start callers do not spawn duplicate synchronous subprocesses.
 */
export function detectSystemTheme(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTheme {
  const key = systemThemeCacheKey(env);
  const now = Date.now();
  if (
    cachedSystemTheme &&
    cachedSystemTheme.key === key &&
    now < cachedSystemTheme.expiresAt
  ) {
    return cachedSystemTheme.resolved;
  }
  const resolved = probeSystemTheme(env);
  cachedSystemTheme = {
    key,
    resolved,
    expiresAt: now + SYSTEM_THEME_CACHE_TTL_MS,
  };
  return resolved;
}

/**
 * Resolve a mode to the shell that will actually load. `system` follows the
 * GNOME color-scheme, then the GTK theme name (Ubuntu 20.04 and other GNOME
 * releases without the key); when neither is readable it stays dark, which
 * matches the default Cairn palette.
 */
export function resolveTheme(
  mode: ThemeMode,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTheme {
  if (mode !== "system" && isResolvedTheme(mode)) return mode;
  return detectSystemTheme(env);
}

/**
 * Preference order: an explicit `CAIRN_THEME`/`EGO_THEME` value wins over the
 * `theme.json` state file, which wins over the `system` default.
 */
export function preferredThemeMode(
  env: NodeJS.ProcessEnv = process.env,
): ThemeMode {
  return environmentTheme(env) ?? readThemePreference(env);
}

/**
 * Asset directory for a resolved shell theme. Returns undefined when the
 * manifest is missing so a half-built tree cannot load a broken extension.
 */
export function themeDirectoryFor(
  resolved: ResolvedTheme,
  assets: string | undefined,
): string | undefined {
  if (!assets) return undefined;
  const dirName = THEME_DIR_BY_ID[resolved];
  if (!dirName) return undefined;
  const directory = join(assets, dirName);
  return existsSync(join(directory, "manifest.json")) ? directory : undefined;
}

/** CAIRN_THEME_SWITCH=0 keeps the page-only toggle without restarting Chrome. */
export function themeSwitchEnabled(env: NodeJS.ProcessEnv = process.env) {
  return (env.CAIRN_THEME_SWITCH ?? env.EGO_THEME_SWITCH ?? "1") !== "0";
}

/**
 * True when switching to `mode` would load a different shell than the one
 * Chrome is already using. Resolving first keeps `system` from restarting when
 * the OS color-scheme already matches the running shell.
 */
export function themeRestartNeeded(
  current: ResolvedTheme,
  mode: ThemeMode,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveTheme(mode, env) !== current;
}

/**
 * Read `#theme=<mode>` from the bundled home page only. The URL must be the
 * exact local `home.html` document (query allowed), and the fragment must be
 * that single parameter: any other path, host, page or mixed fragment is
 * ignored so ordinary in-page anchors never request a shell restart.
 */
export function themeModeFromUrl(
  url: string,
  home: string | undefined,
): ThemeMode | undefined {
  if (!home) return undefined;
  try {
    const target = new URL(url);
    if (!isHomeDocument(target, new URL(home))) return undefined;
    const match =
      /^#theme=(system|light|dark|aurora|amber|crimson|paper)$/.exec(
        target.hash,
      );
    return match ? (match[1] as ThemeMode) : undefined;
  } catch {
    return undefined;
  }
}

function isHomeDocument(target: URL, base: URL): boolean {
  return (
    target.protocol === base.protocol &&
    target.host === base.host &&
    target.pathname === base.pathname &&
    base.pathname.endsWith("/home.html")
  );
}

/**
 * Rewrite a bundled home URL so the query carries the resolved shell theme and
 * the fragment is dropped. Other query values (telemetry, view state) survive.
 * Non-home URLs, and any URL when `home` is unknown, return undefined.
 */
export function themeUrlWithResolved(
  url: string,
  resolved: ResolvedTheme,
  home: string | undefined,
): string | undefined {
  if (!home) return undefined;
  try {
    const target = new URL(url);
    if (!isHomeDocument(target, new URL(home))) return undefined;
    target.searchParams.set("theme", resolved);
    target.hash = "";
    return target.href;
  } catch {
    return undefined;
  }
}
