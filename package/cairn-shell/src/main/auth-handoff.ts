import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

export const GOOGLE_SIGNIN_FALLBACK_URL =
  "https://accounts.google.com/ServiceLogin";

export const TRUSTED_CHROME_NO_BROWSER_HINT =
  "Install Google Chrome, Brave, or Firefox to sign in with Google.";

export type SystemBrowserKind =
  | "chrome"
  | "brave"
  | "edge"
  | "chromium"
  | "firefox";

export interface SystemBrowserInfo {
  binary: string;
  kind: SystemBrowserKind;
  displayName: string;
}

export interface AuthHandoffHint {
  reason: "google_embedded_signin_rejected";
  provider: "Google";
  blockedUrl: string;
  handoffUrl: string;
  label: string;
  message: string;
}

export interface SystemBrowserDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  isExecutable?: (filePath: string) => boolean;
  realpath?: (filePath: string) => string;
}

export interface LaunchSystemBrowserOptions extends SystemBrowserDiscoveryOptions {
  spawnFn?: typeof spawn;
  isAppBundle?: (path: string) => boolean;
  sourceUrl?: string;
  onError?: (err: Error) => void;
  profileDir?: string;
  skipProfileInit?: boolean;
}

export type LaunchSystemBrowserResult =
  | {
      launched: true;
      binary: string;
      url: string;
      browserKind?: SystemBrowserKind | "safari";
      browserName?: string;
      profileDir?: string;
    }
  | {
      launched: false;
      url: string;
      reason: "no_system_browser" | "invalid_url" | "spawn_failed";
      installHint?: string;
      failedLaunch?: LaunchSystemBrowserResult;
    };

export const TRUSTED_GOOGLE_ROUTE_HOSTS: ReadonlySet<string> = new Set([
  "accounts.google.com",
  "myaccount.google.com",
  "gemini.google.com",
  "aistudio.google.com",
  "mail.google.com",
  "drive.google.com",
  "docs.google.com",
  "sheets.google.com",
  "slides.google.com",
  "calendar.google.com",
  "console.cloud.google.com",
  "cloud.google.com",
  "colab.research.google.com",
  "notebooklm.google.com",
  "labs.google",
  "console.firebase.google.com",
  "firebase.google.com",
  "meet.google.com",
  "photos.google.com",
  "play.google.com",
  "admin.google.com",
  "workspace.google.com",
  "chat.google.com",
  "keep.google.com",
  "contacts.google.com",
  "developers.google.com",
  "stitch.google.com",
]);

interface BrowserFamilySpec {
  kind: SystemBrowserKind;
  displayName: string;
  fixedPaths: readonly string[];
  pathNames: readonly string[];
}

const SYSTEM_BROWSER_FAMILIES: readonly BrowserFamilySpec[] = [
  {
    kind: "chrome",
    displayName: "Google Chrome",
    fixedPaths: [
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
    ],
    pathNames: ["google-chrome-stable", "google-chrome"],
  },
  {
    kind: "brave",
    displayName: "Brave",
    fixedPaths: [
      "/usr/bin/brave-browser",
      "/opt/brave.com/brave/brave-browser",
    ],
    pathNames: ["brave-browser"],
  },
  {
    kind: "edge",
    displayName: "Microsoft Edge",
    fixedPaths: [
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/microsoft-edge",
      "/opt/microsoft/msedge/microsoft-edge",
    ],
    pathNames: ["microsoft-edge-stable", "microsoft-edge"],
  },
  {
    kind: "chromium",
    displayName: "Chromium",
    fixedPaths: [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    ],
    pathNames: ["chromium", "chromium-browser"],
  },
  {
    kind: "firefox",
    displayName: "Firefox",
    fixedPaths: [
      "/usr/bin/firefox",
      "/usr/bin/firefox-esr",
      "/snap/bin/firefox",
    ],
    pathNames: ["firefox", "firefox-esr"],
  },
];

const DISPLAY_NAMES: Record<SystemBrowserKind, string> = {
  chrome: "Google Chrome",
  brave: "Brave",
  edge: "Microsoft Edge",
  chromium: "Chromium",
  firefox: "Firefox",
};

const GOOGLE_SIGNIN_REJECTED_PATH_RE =
  /^\/(?:v\d+\/)?signin\/rejected(?:\/|$)/i;
const CAIRN_MANAGED_BASENAME_RE = /^(?:cairn(?:-.*)?|electron)$/i;
const CAIRN_MANAGED_DIR_RE = /(?:^|\/)(?:opt\/cairn|cairn\.app)(?:\/|$)/i;

function darwinBrowserPaths(
  kind: SystemBrowserKind,
  homeDir: string,
): readonly string[] {
  const app = (bundle: string, exe: string, root = "/Applications") =>
    join(root, `${bundle}.app`, "Contents", "MacOS", exe);
  const userApps =
    homeDir && isAbsolute(homeDir) ? join(homeDir, "Applications") : null;
  const both = (bundle: string, exe: string) => [
    app(bundle, exe),
    ...(userApps ? [app(bundle, exe, userApps)] : []),
  ];
  switch (kind) {
    case "chrome":
      return [
        ...both("Google Chrome", "Google Chrome"),
        ...both("Google Chrome Canary", "Google Chrome Canary"),
      ];
    case "brave":
      return both("Brave Browser", "Brave Browser");
    case "edge":
      return both("Microsoft Edge", "Microsoft Edge");
    case "chromium":
      return both("Chromium", "Chromium");
    case "firefox":
      return both("Firefox", "firefox");
  }
}
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;

function defaultIsExecutable(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const STRIP_EXTERNAL_BROWSER_ENV_KEYS = [
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "CHROME_REMOTE_DEBUGGING_PORT",
  "CHROME_REMOTE_DEBUGGING_PIPE",
  "CAIRN_SHELL_SOCK",
  "CAIRN_BOOT_URL",
  "CAIRN_SHELL",
] as const;

export function sanitizeExternalBrowserEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const key of STRIP_EXTERNAL_BROWSER_ENV_KEYS) {
    delete clean[key];
  }
  for (const key of [
    "GOOGLE_API_KEY",
    "GOOGLE_DEFAULT_CLIENT_ID",
    "GOOGLE_DEFAULT_CLIENT_SECRET",
  ] as const) {
    if (clean[key] === "no") delete clean[key];
  }
  return clean;
}

function defaultRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function isGoogleSigninRejectedParsed(parsed: URL): boolean {
  return (
    parsed.hostname === "accounts.google.com" &&
    GOOGLE_SIGNIN_REJECTED_PATH_RE.test(parsed.pathname)
  );
}

function isSafeContinueTarget(rawCandidate: string): string | null {
  const candidate = rawCandidate.trim();
  if (!candidate || /[\u0000-\u001f\u007f]/.test(candidate) || candidate.startsWith("-"))
    return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (isGoogleSigninRejectedParsed(parsed)) return null;
  if (parsed.protocol === "https:") return parsed.href;
  if (
    parsed.protocol === "http:" &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return parsed.href;
  }
  return null;
}

export function isSafeExternalHttpUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith("-"))
    return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    return parsed.href;
  }
  return null;
}

/**
 * Exact-host pre-router predicate for opt-in Trusted Chrome routing.
 * Enforces HTTPS, default port, zero whitespace/control chars, and an explicit allowlist.
 */
export function isTrustedGoogleRouteUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  if (CONTROL_OR_WHITESPACE_RE.test(rawUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.port !== "") return false;
  if (parsed.username || parsed.password) return false;
  return TRUSTED_GOOGLE_ROUTE_HOSTS.has(parsed.hostname.toLowerCase());
}

/**
 * Resolve a clean, safe external browser URL for RFC 8252 auth handoff.
 * Never returns a Google `/signin/rejected` dead-end or non-HTTP(S) scheme.
 */
export function resolveExternalAuthUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") return GOOGLE_SIGNIN_FALLBACK_URL;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return GOOGLE_SIGNIN_FALLBACK_URL;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }

  if (isGoogleSigninRejectedParsed(parsed)) {
    const continueParam = parsed.searchParams.get("continue");
    if (continueParam) {
      const safeContinue = isSafeContinueTarget(continueParam);
      if (safeContinue) return safeContinue;
    }
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }

  return isSafeExternalHttpUrl(trimmed) ?? GOOGLE_SIGNIN_FALLBACK_URL;
}

/**
 * Detect whether the given URL is a Google embedded-webview sign-in rejection
 * requiring an external RFC 8252 system browser handoff.
 */
export function detectAuthHandoffRequirement(
  url: string,
): AuthHandoffHint | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.hostname !== "accounts.google.com") return null;

  const isRejectedPath = GOOGLE_SIGNIN_REJECTED_PATH_RE.test(parsed.pathname);
  const isDisallowedUserAgent =
    parsed.searchParams.get("error") === "disallowed_useragent";
  if (!isRejectedPath && !isDisallowedUserAgent) return null;

  return {
    reason: "google_embedded_signin_rejected",
    provider: "Google",
    blockedUrl: url,
    handoffUrl: resolveExternalAuthUrl(url),
    label: "Continue in System Browser",
    message: "Google sign-in requires an external system browser.",
  };
}

/** Guard against self-launch loops when Cairn is registered as the default browser. */
export function isCairnManagedBrowserPath(
  candidatePath: string,
  realpathFn: (filePath: string) => string = defaultRealpath,
): boolean {
  if (!candidatePath) return true;
  const check = (p: string): boolean => {
    const normalized = p.replace(/\\/g, "/");
    const base = basename(normalized);
    return (
      CAIRN_MANAGED_BASENAME_RE.test(base) ||
      CAIRN_MANAGED_DIR_RE.test(normalized)
    );
  };
  if (check(candidatePath)) return true;
  const resolved = realpathFn(candidatePath);
  return check(resolved);
}

function classifyBrowserKind(
  candidatePath: string,
  realpathFn: (filePath: string) => string,
): SystemBrowserKind {
  const hint = `${basename(candidatePath)} ${basename(realpathFn(candidatePath))}`.toLowerCase();
  if (hint.includes("firefox")) return "firefox";
  if (hint.includes("brave")) return "brave";
  if (hint.includes("edge") || hint.includes("msedge")) return "edge";
  if (hint.includes("chromium")) return "chromium";
  return "chrome";
}

function resolveCandidateExecutable(
  candidate: string,
  env: NodeJS.ProcessEnv,
  isExecutable: (filePath: string) => boolean,
  realpathFn: (filePath: string) => string,
): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || trimmed.includes("/")) {
    return isExecutable(trimmed) &&
      !isCairnManagedBrowserPath(trimmed, realpathFn)
      ? trimmed
      : undefined;
  }
  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of pathDirs) {
    const full = join(dir, trimmed);
    if (isExecutable(full) && !isCairnManagedBrowserPath(full, realpathFn)) {
      return full;
    }
  }
  return undefined;
}

/**
 * Discover an external system browser with runtime kind metadata.
 * Priority: Google Chrome -> Brave -> Microsoft Edge -> Chromium -> Firefox.
 */
export function findSystemBrowser(
  opts: SystemBrowserDiscoveryOptions = {},
): SystemBrowserInfo | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? homedir();
  const isExecutable = opts.isExecutable ?? defaultIsExecutable;
  const realpathFn = opts.realpath ?? defaultRealpath;

  const override = env.CAIRN_SYSTEM_BROWSER_BIN?.trim();
  if (override) {
    const hit = resolveCandidateExecutable(
      override,
      env,
      isExecutable,
      realpathFn,
    );
    if (hit) {
      const kind = classifyBrowserKind(hit, realpathFn);
      return { binary: hit, kind, displayName: DISPLAY_NAMES[kind] };
    }
  }

  for (const family of SYSTEM_BROWSER_FAMILIES) {
    const fixedPaths =
      platform === "darwin"
        ? [...darwinBrowserPaths(family.kind, homeDir), ...family.fixedPaths]
        : family.fixedPaths;
    for (const fixedPath of fixedPaths) {
      if (
        isExecutable(fixedPath) &&
        !isCairnManagedBrowserPath(fixedPath, realpathFn)
      ) {
        return {
          binary: fixedPath,
          kind: family.kind,
          displayName: family.displayName,
        };
      }
    }
    for (const name of family.pathNames) {
      const hit = resolveCandidateExecutable(name, env, isExecutable, realpathFn);
      if (hit) {
        return {
          binary: hit,
          kind: family.kind,
          displayName: family.displayName,
        };
      }
    }
  }

  return undefined;
}

/**
 * Discover an external, un-instrumented Linux system browser binary path.
 * Never resolves to Cairn itself or Cairn's `/opt/cairn/**` installation.
 */
export function findUninstrumentedSystemBrowser(
  opts: SystemBrowserDiscoveryOptions = {},
): string | undefined {
  return findSystemBrowser(opts)?.binary;
}

export function resolveDefaultTrustedChromeProfileDir(
  homeDir: string = homedir(),
): string {
  return join(homeDir, ".local", "share", "cairn", "trusted-chrome");
}

/**
 * Prepare a clean Mode 1 Trusted Chrome profile directory without disabling sign-in.
 * Preserves existing Preferences files untouched.
 */
export function prepareTrustedChromeProfile(profileDir: string): void {
  const defaultDir = join(profileDir, "Default");
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });

  const firstRunPath = join(profileDir, "First Run");
  if (!existsSync(firstRunPath)) {
    writeFileSync(firstRunPath, "", { mode: 0o600 });
  }

  const prefsPath = join(defaultDir, "Preferences");
  if (!existsSync(prefsPath)) {
    // INVARIANT: Never write signin.allowed: false or allowed_on_next_startup: false.
    const initialPrefs = { browser: { has_seen_welcome_page: true } };
    writeFileSync(prefsPath, `${JSON.stringify(initialPrefs, null, 2)}\n`, {
      mode: 0o600,
    });
  }
}

/**
 * Check whether an existing Chromium instance holds the SingletonLock/SingletonSocket
 * for this Trusted Chrome profile directory.
 */
export function hasTrustedChromeSingleton(profileDir: string): boolean {
  const socketPath = join(profileDir, "SingletonSocket");
  const lockPath = join(profileDir, "SingletonLock");
  // SingletonLock is a dangling symlink (`<host>-<pid>`), so check via readlinkSync rather than existsSync.
  if (!existsSync(socketPath)) return false;
  try {
    const linkTarget = readlinkSync(lockPath);
    const pidMatch = /-(\d+)$/.exec(linkTarget);
    if (!pidMatch) return false;
    const pid = Number(pidMatch[1]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Launch the external system browser cleanly with ONLY `[handoffUrl]`:
 * zero `--remote-debugging-pipe`, zero `--test-type`, zero `--user-data-dir` overrides.
 */
export function launchUninstrumentedSystemBrowser(
  rawUrl: string,
  opts: LaunchSystemBrowserOptions = {},
): LaunchSystemBrowserResult {
  const targetUrl = resolveExternalAuthUrl(rawUrl);
  const safeUrl = isSafeExternalHttpUrl(targetUrl);
  if (!safeUrl) {
    return {
      launched: false,
      url: GOOGLE_SIGNIN_FALLBACK_URL,
      reason: "invalid_url",
    };
  }

  const browser = findSystemBrowser(opts);
  if (!browser) {
    return {
      launched: false,
      url: safeUrl,
      reason: "no_system_browser",
      installHint: TRUSTED_CHROME_NO_BROWSER_HINT,
    };
  }

  const spawnImpl = opts.spawnFn ?? spawn;
  try {
    const child = spawnImpl(browser.binary, [safeUrl], {
      env: sanitizeExternalBrowserEnv(opts.env ?? process.env),
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (err: Error) => {
      opts.onError?.(err);
    });
    child.unref();
    return {
      launched: true,
      binary: browser.binary,
      browserKind: browser.kind,
      browserName: browser.displayName,
      url: safeUrl,
    };
  } catch {
    return { launched: false, url: safeUrl, reason: "spawn_failed" };
  }
}

const SAFARI_APP = "/Applications/Safari.app";
const DARWIN_OPEN = "/usr/bin/open";
const failedLaunches = new WeakMap<Error, LaunchSystemBrowserResult>();

function isGoogleAuthEntry(rawUrl: string): boolean {
  if (!isTrustedGoogleRouteUrl(rawUrl)) return false;
  const url = new URL(rawUrl);
  return url.hostname === "accounts.google.com" &&
    /^\/(?:ServiceLogin|AccountChooser|(?:v\d+\/)?signin(?:\/.*)?|o\/oauth2\/(?:v2\/)?auth)\/?$/i.test(url.pathname);
}

function hasSafariBundle(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Launch Three-Zero Clean Trusted Chrome Space:
 * - Zero env pollution (GOOGLE_*="no", ELECTRON_RUN_AS_NODE, CHROME_REMOTE_DEBUGGING_PORT stripped)
 * - Zero sign-in lockout prefs (only First Run + browser.has_seen_welcome_page: true)
 * - Zero automation CLI flags (ONLY --user-data-dir, --class=CairnTrusted, safeUrl; or [safeUrl] for Firefox)
 * Note: Chromium natively handles SingletonSocket tab handoff when invoked with --user-data-dir.
 */
export function launchTrustedChromeSpace(
  rawUrl: string,
  opts: LaunchSystemBrowserOptions = {},
): LaunchSystemBrowserResult {
  if (typeof rawUrl !== "string" || !isSafeExternalHttpUrl(rawUrl)) {
    return {
      launched: false,
      url: GOOGLE_SIGNIN_FALLBACK_URL,
      reason: "invalid_url",
    };
  }
  const safeUrl = resolveExternalAuthUrl(rawUrl);
  const browser = findSystemBrowser(opts);
  const platform = opts.platform ?? process.platform;
  const safari = !browser && platform === "darwin" &&
    isGoogleAuthEntry(rawUrl) && isGoogleAuthEntry(safeUrl) &&
    (opts.sourceUrl === undefined || isGoogleAuthEntry(opts.sourceUrl)) &&
    (opts.isAppBundle ?? hasSafariBundle)(SAFARI_APP) &&
    !isCairnManagedBrowserPath(SAFARI_APP, opts.realpath) &&
    (opts.isExecutable ?? defaultIsExecutable)(DARWIN_OPEN);
  if (!browser && !safari) {
    return {
      launched: false,
      url: safeUrl,
      reason: "no_system_browser",
      installHint: TRUSTED_CHROME_NO_BROWSER_HINT,
    };
  }

  const profileDir = !browser || browser.kind === "firefox"
    ? undefined
    : opts.profileDir?.trim() || resolveDefaultTrustedChromeProfileDir();

  if (profileDir && !opts.skipProfileInit) {
    try {
      prepareTrustedChromeProfile(profileDir);
    } catch {
      return { launched: false, url: safeUrl, reason: "spawn_failed" };
    }
  }

  const binary = browser?.binary ?? DARWIN_OPEN;
  const launchArgs = !browser
    ? ["-a", SAFARI_APP, safeUrl]
    : profileDir
      ? [`--user-data-dir=${profileDir}`, ...(platform === "darwin" ? [] : ["--class=CairnTrusted"]), safeUrl]
      : [safeUrl];
  const result: LaunchSystemBrowserResult = {
    launched: true,
    binary,
    browserKind: browser?.kind ?? "safari",
    browserName: browser?.displayName ?? "Safari",
    ...(profileDir ? { profileDir } : {}),
    url: safeUrl,
  };

  const spawnImpl = opts.spawnFn ?? spawn;
  try {
    const child = spawnImpl(binary, launchArgs, {
      env: sanitizeExternalBrowserEnv(opts.env ?? process.env),
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      failedLaunches.set(err, result);
      opts.onError?.(err);
    };
    child.on("error", fail);
    if (safari) {
      child.on("exit", (code) => {
        if (code !== 0) fail(new Error("Safari handoff failed"));
        settled = true;
      });
    }
    child.unref();
    return result;
  } catch {
    return { launched: false, url: safeUrl, reason: "spawn_failed" };
  }
}

/**
 * Classify async child_process spawn errors without misclassifying EACCES/ENOEXEC
 * as a missing browser installation.
 */
export function classifyTrustedChromeSpawnError(
  url: string,
  err: unknown,
): LaunchSystemBrowserResult {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const targetUrl = resolveExternalAuthUrl(url);
  const failedLaunch = err instanceof Error ? failedLaunches.get(err) : undefined;
  return {
    launched: false,
    url: targetUrl,
    ...(failedLaunch ? { failedLaunch } : {}),
    reason: code === "ENOENT" ? "no_system_browser" : "spawn_failed",
    installHint: code === "ENOENT"
      ? TRUSTED_CHROME_NO_BROWSER_HINT
      : code
        ? `Failed to launch external system browser (${code}).`
        : "Failed to launch external system browser.",
  };
}

export const launchSystemBrowser = launchTrustedChromeSpace;
