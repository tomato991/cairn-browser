import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

export const GOOGLE_SIGNIN_FALLBACK_URL =
  "https://accounts.google.com/ServiceLogin";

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
  isExecutable?: (filePath: string) => boolean;
  realpath?: (filePath: string) => string;
}

export interface LaunchSystemBrowserOptions extends SystemBrowserDiscoveryOptions {
  spawnFn?: typeof spawn;
  onError?: (err: Error) => void;
}

export type LaunchSystemBrowserResult =
  | { launched: true; binary: string; url: string }
  | {
      launched: false;
      url: string;
      reason: "no_system_browser" | "invalid_url" | "spawn_failed";
    };

const FIXED_SYSTEM_BROWSER_CANDIDATES: readonly string[] = [
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/brave-browser",
  "/usr/bin/firefox",
];

const PATH_SYSTEM_BROWSER_NAMES: readonly string[] = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "brave-browser",
  "firefox",
];

const GOOGLE_SIGNIN_REJECTED_PATH_RE =
  /^\/(?:v\d+\/)?signin\/rejected(?:\/|$)/i;
const CAIRN_MANAGED_BASENAME_RE = /^(?:cairn(?:-.*)?|electron)$/i;
const CAIRN_MANAGED_DIR_RE = /(?:^|\/)opt\/cairn(?:\/|$)/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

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
  if (!candidate || /[\r\n\0]/.test(candidate) || candidate.startsWith("-"))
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

function isSafeExternalHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed) || trimmed.startsWith("-"))
    return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    return trimmed;
  }
  return null;
}

/**
 * Resolve a clean, safe external browser URL for RFC 8252 auth handoff.
 * Never returns a Google `/signin/rejected` dead-end or non-HTTP(S) scheme.
 */
export function resolveExternalAuthUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") return GOOGLE_SIGNIN_FALLBACK_URL;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return GOOGLE_SIGNIN_FALLBACK_URL;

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
 * Discover an external, un-instrumented Linux system browser binary.
 * Never resolves to Cairn itself or Cairn's `/opt/cairn/**` installation.
 */
export function findUninstrumentedSystemBrowser(
  opts: SystemBrowserDiscoveryOptions = {},
): string | undefined {
  const env = opts.env ?? process.env;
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
    if (hit) return hit;
  }

  for (const fixedPath of FIXED_SYSTEM_BROWSER_CANDIDATES) {
    if (
      isExecutable(fixedPath) &&
      !isCairnManagedBrowserPath(fixedPath, realpathFn)
    ) {
      return fixedPath;
    }
  }

  for (const name of PATH_SYSTEM_BROWSER_NAMES) {
    const hit = resolveCandidateExecutable(name, env, isExecutable, realpathFn);
    if (hit) return hit;
  }

  return undefined;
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

  const binary = findUninstrumentedSystemBrowser(opts);
  if (!binary) {
    return { launched: false, url: safeUrl, reason: "no_system_browser" };
  }

  const spawnImpl = opts.spawnFn ?? spawn;
  try {
    const child = spawnImpl(binary, [safeUrl], {
      env: sanitizeExternalBrowserEnv(opts.env ?? process.env),
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (err: Error) => {
      opts.onError?.(err);
    });
    child.unref();
    return { launched: true, binary, url: safeUrl };
  } catch {
    return { launched: false, url: safeUrl, reason: "spawn_failed" };
  }
}
