// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { type CdpTransport, LinuxBridge } from "./bridge.js";
import { connectUnixCdpTransport } from "./unix-cdp-transport.js";
import {
  resolveTrustedChromeProfileDir,
  type TrustedChromiumKind,
} from "./trusted-bridge.js";
import {
  assetsDirectory,
  homeUrl,
  themeArguments,
  themeDirectory,
} from "./assets.js";
import {
  preferredThemeMode,
  resolveTheme,
  type ResolvedTheme,
  type ThemeMode,
} from "./theme.js";
import { CAIRN_VERSION } from "../version.js";

export type ChromeChannel = "cft" | "chromium" | "system" | "none";

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathDirectories(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "").split(":").filter(Boolean);
}

function resolveExecutable(
  value: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (isAbsolute(value)) return isExecutable(value) ? value : undefined;
  for (const directory of pathDirectories(env)) {
    const file = join(directory, value);
    if (isExecutable(file)) return file;
  }
  return undefined;
}

/** CAIRN_CHROME_BIN / EGO_CHROME_BIN always win over auto-discovery. */
export function explicitChromeBinary(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.CAIRN_CHROME_BIN?.trim() || env.EGO_CHROME_BIN?.trim();
}

export const BUNDLED_CHROME_PATH = "/opt/cairn/chrome/chrome";

/** Bundled Chromium discovery is on by default; CAIRN_USE_BUNDLED_CHROME=0 disables. */
export function useBundledChrome(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env.CAIRN_USE_BUNDLED_CHROME ?? env.EGO_USE_BUNDLED_CHROME ?? "1") !== "0"
  );
}

/** Force Cairn's bundled Chromium even when a newer system Chrome exists. */
export function forceBundledChrome(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env.CAIRN_FORCE_BUNDLED_CHROME ?? env.EGO_FORCE_BUNDLED_CHROME ?? "0") ===
    "1"
  );
}

/** Whether a binary path points to Cairn's bundled Chromium build. */
export function isBundledChromeBinary(
  binary: string | undefined,
  bundledPath?: string,
): boolean {
  if (!binary) return false;
  if (bundledPath && binary === bundledPath) return true;
  return (
    binary === BUNDLED_CHROME_PATH ||
    /(?:^|\/)cairn\/chrome\/chrome$/.test(binary)
  );
}

/**
 * Locate Cairn's bundled open-source Chromium binary when enabled.
 * Passing `bundledChrome: null` disables bundled discovery (useful in tests),
 * while a non-empty `bundledChrome` string checks only that override path.
 */
export function findBundledChrome(
  env: NodeJS.ProcessEnv = process.env,
  options: { bundledChrome?: string | null; execPath?: string } = {},
): string | undefined {
  if (options.bundledChrome === null || !useBundledChrome(env))
    return undefined;
  const candidates =
    typeof options.bundledChrome === "string" && options.bundledChrome.trim()
      ? [options.bundledChrome.trim()]
      : [
          ...new Set([
            join(
              dirname(options.execPath ?? process.execPath),
              "..",
              "..",
              "chrome",
              "chrome",
            ),
            BUNDLED_CHROME_PATH,
          ]),
        ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Chrome for Testing shows a hardcoded non-dismissible testing infobar, so
 * bundled Chromium and system Chrome/Chromium are preferred by default unless
 * CAIRN_PREFER_CFT=1 (or EGO_PREFER_CFT=1) is set.
 */
export function preferCft(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CAIRN_PREFER_CFT ?? env.EGO_PREFER_CFT ?? "0") === "1";
}

function versionSegments(name: string): number[] {
  const match = /(\d+(?:\.\d+)*)$/.exec(name);
  if (!match) return [];
  return match[1].split(".").map(Number);
}

function compareVersionDescending(a: string, b: string): number {
  const left = versionSegments(a);
  const right = versionSegments(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (right[index] ?? 0) - (left[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

/**
 * Chrome for Testing installs, newest first. Puppeteer caches full Chrome
 * versions, so they come before Playwright's Chromium builds.
 */
export function cftChromeCandidates(home: string = homedir()): string[] {
  const sources = [
    {
      root: join(home, ".cache", "puppeteer", "chrome"),
      prefix: "linux-",
      binary: join("chrome-linux64", "chrome"),
    },
    {
      root: join(home, ".cache", "ms-playwright"),
      prefix: "chromium-",
      binary: join("chrome-linux", "chrome"),
    },
  ];
  const candidates: string[] = [];
  for (const source of sources) {
    let entries: string[];
    try {
      entries = readdirSync(source.root).filter((name) =>
        name.startsWith(source.prefix),
      );
    } catch {
      continue;
    }
    entries.sort(compareVersionDescending);
    for (const entry of entries)
      candidates.push(join(source.root, entry, source.binary));
  }
  return candidates;
}

function darwinChromeCandidates(home = homedir()): string[] {
  const app = (name: string, root = "/Applications") =>
    join(root, `${name}.app`, "Contents", "MacOS", name);
  const userApps = join(home, "Applications");
  return [
    app("Google Chrome"),
    app("Google Chrome", userApps),
    app("Google Chrome Canary"),
    app("Chromium"),
    app("Chromium", userApps),
    app("Brave Browser"),
    app("Microsoft Edge"),
  ];
}

/**
 * Locate a browser in hybrid priority order:
 * 1. Explicit `CAIRN_CHROME_BIN` / `EGO_CHROME_BIN` (always wins).
 * 2. `CAIRN_FORCE_BUNDLED_CHROME=1` / `EGO_FORCE_BUNDLED_CHROME=1` -> bundled Chromium.
 * 3. `CAIRN_PREFER_CFT=1` / `EGO_PREFER_CFT=1` -> Chrome for Testing cache.
 * 4. Hybrid system vs bundled: if both exist and bundled has a known major
 *    version, prefer system only when `systemMajor >= bundledMajor`; otherwise
 *    return bundled Chromium so stale or unversioned system browsers cannot
 *    downgrade the kernel.
 * 5. Chrome for Testing cache as a last-resort fallback.
 */
export function findChrome(
  env = process.env,
  options: {
    home?: string;
    platform?: NodeJS.Platform;
    bundledChrome?: string | null;
    detectMajor?: (binary: string) => number | null;
  } = {},
): string | undefined {
  const explicit = explicitChromeBinary(env);
  if (explicit) return resolveExecutable(explicit, env);
  if (forceBundledChrome(env)) {
    const forcedBundled = findBundledChrome(env, {
      bundledChrome: options.bundledChrome,
    });
    if (forcedBundled) return forcedBundled;
  }
  const firstCft = () => {
    for (const candidate of cftChromeCandidates(options.home)) {
      if (isExecutable(candidate)) return candidate;
    }
    return undefined;
  };
  if (preferCft(env)) {
    const cft = firstCft();
    if (cft) return cft;
  }
  const names = [
    ...((options.platform ?? process.platform) === "darwin"
      ? darwinChromeCandidates(options.home)
      : []),
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "/snap/bin/chromium",
  ];
  let system: string | undefined;
  for (const name of names) {
    const file = resolveExecutable(name, env);
    if (file) {
      system = file;
      break;
    }
  }
  const bundled = findBundledChrome(env, {
    bundledChrome: options.bundledChrome,
  });
  if (system && bundled) {
    const getMajor =
      options.detectMajor ??
      ((bin: string) => detectChromeMajorVersion(bin)?.major ?? null);
    const bundledMajor = getMajor(bundled);
    if (bundledMajor !== null) {
      const systemMajor = getMajor(system);
      return systemMajor !== null && systemMajor >= bundledMajor
        ? system
        : bundled;
    }
    return system;
  }
  if (system) return system;
  if (bundled) return bundled;
  return firstCft();
}

/** Classify the binary so doctor can explain whether extension flags work. */
export function classifyChromeBinary(
  binary: string | undefined,
  versionText?: string | null,
): ChromeChannel {
  if (!binary) return "none";
  const version = versionText ?? "";
  if (/Chrome for Testing/i.test(version)) return "cft";
  if (/Chromium/i.test(version)) return "chromium";
  if (/(puppeteer|ms-playwright)/.test(binary)) return "cft";
  if (/Google Chrome/i.test(version)) return "system";
  if (isBundledChromeBinary(binary) || /chromium/i.test(binary))
    return "chromium";
  return "system";
}

export type ShellEngine = "native" | "chrome";
export type CdpBackend = "electron" | "chromium";

export interface ChromiumDiscoveryOptions {
  platform?: NodeJS.Platform;
  darwinAppPaths?: readonly string[];
  home?: string;
  installedPath?: string;
  systemPath?: string;
}

export function resolveCdpBackend(
  env: NodeJS.ProcessEnv = process.env,
  options: ChromiumDiscoveryOptions = {},
): CdpBackend {
  const requested = env.CAIRN_BACKEND?.trim().toLowerCase();
  if (requested === "electron") return "electron";
  if (requested === "chromium") return "chromium";
  if (env.CAIRN_CHROMIUM_BIN?.trim()) {
    return (options.platform ?? process.platform) === "darwin" &&
      !findCairnChromium(env, options)
      ? "electron"
      : "chromium";
  }
  if (
    !env.EGO_CHROME_BIN?.trim() &&
    !env.CAIRN_CHROME_BIN?.trim() &&
    Boolean(findCairnChromium(env, options))
  ) {
    return "chromium";
  }
  return "electron";
}

function isNativeDarwinChromium(
  file: string,
  allowStandalone = false,
): boolean {
  if (!isExecutable(file)) return false;
  try {
    const actual = realpathSync(file);
    if (!statSync(actual).isFile()) return false;
    if (!/\.app\//i.test(actual))
      return allowStandalone && !/\.app\//i.test(file);

    const macOS = dirname(actual);
    const contents = dirname(macOS);
    if (
      basename(macOS) !== "MacOS" ||
      basename(contents) !== "Contents" ||
      !dirname(contents).toLowerCase().endsWith(".app") ||
      // An app alias may resolve to another app; a binary inside an app may
      // not escape its own bundle.
      (/\.app\//i.test(file) &&
        realpathSync(dirname(dirname(dirname(file)))) !== dirname(contents))
    )
      return false;

    const frameworks = join(contents, "Frameworks");
    if (
      realpathSync(frameworks) !== frameworks ||
      readdirSync(frameworks).some(
        (name) => name.toLowerCase() === "electron framework.framework",
      )
    )
      return false;
    return ["Cairn", "Chromium", "Google Chrome"].some((name) => {
      const framework = join(frameworks, name + " Framework.framework");
      if (!statSync(framework, { throwIfNoEntry: false })?.isDirectory())
        return false;
      return realpathSync(framework).startsWith(frameworks + "/");
    });
  } catch {
    return false;
  }
}

function darwinCairnCandidates(
  home: string,
  appPaths?: readonly string[],
): string[] {
  const base = join(home, ".local", "share", "cairn-chromium");
  const apps = appPaths ?? [
    join(home, "Applications", "Cairn.app"),
    "/Applications/Cairn.app",
  ];
  return [
    ...["release", "slice0"].flatMap((build) =>
      ["Cairn", "Chromium"].map((name) => join(base, build, name + ".app")),
    ),
    ...apps,
  ].flatMap((path) => {
    if (!path.endsWith(".app")) return [path];
    const name = basename(path, ".app");
    const executables = new Set(
      name === "Chromium" ? [name] : [name, "Cairn", "Chromium"],
    );
    return [...executables].map((exe) => join(path, "Contents", "MacOS", exe));
  });
}

export function findCairnChromium(
  env: NodeJS.ProcessEnv = process.env,
  options: ChromiumDiscoveryOptions = {},
): string | undefined {
  const explicit = env.CAIRN_CHROMIUM_BIN?.trim();
  if ((options.platform ?? process.platform) === "darwin") {
    if (explicit) {
      const binary = resolveExecutable(explicit, env);
      return binary && isNativeDarwinChromium(binary, true)
        ? binary
        : undefined;
    }
    return darwinCairnCandidates(
      options.home ?? homedir(),
      options.darwinAppPaths,
    ).find((path) => isNativeDarwinChromium(path));
  }
  if (explicit) return resolveExecutable(explicit, env);
  const home = options.home ?? homedir();
  const candidates = [
    options.installedPath ?? "/opt/cairn/chrome/chrome",
    options.systemPath ?? "/usr/lib/cairn-browser/cairn-chrome",
    join(home, ".local", "share", "cairn-chromium", "release", "chrome"),
    join(home, ".local", "share", "cairn-chromium", "slice0", "chrome"),
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export function resolveCdpSocketPath(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
  instanceTag?: string,
): string {
  const xdgDir = env.XDG_RUNTIME_DIR?.trim();
  const baseDir = xdgDir && existsSync(xdgDir) ? xdgDir : directory;
  const rand = randomBytes(4).toString("hex");
  const safeTag = instanceTag?.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
  const filename = safeTag
    ? `cairn-cdp-${process.pid}-${safeTag}-${rand}.sock`
    : `cairn-cdp-${process.pid}-${rand}.sock`;
  const candidate = join(baseDir, filename);
  if (Buffer.byteLength(candidate) < 100) return candidate;
  const fallback = join(tmpdir(), filename);
  if (Buffer.byteLength(fallback) < 100) return fallback;
  return join("/tmp", `cairn-cdp-${process.pid}-${rand}.sock`);
}

export interface NativeShellPaths {
  binary: string;
  appDir: string;
}

const GTK4_LIB_CANDIDATES = [
  "/lib/x86_64-linux-gnu/libgtk-4.so.1",
  "/usr/lib/x86_64-linux-gnu/libgtk-4.so.1",
  "/lib/aarch64-linux-gnu/libgtk-4.so.1",
  "/usr/lib/aarch64-linux-gnu/libgtk-4.so.1",
  "/usr/lib/libgtk-4.so.1",
];

function cairnPackageRoot(moduleUrl: string | URL = import.meta.url): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirname(fileURLToPath(moduleUrl));
}

function isValidShellAppDir(dir: string): boolean {
  return (
    existsSync(join(dir, "main.cjs")) || existsSync(join(dir, "package.json"))
  );
}

/**
 * Locate Castlabs Electron and Cairn Native Shell app bundle.
 * Setting `CAIRN_SHELL_BIN=""` or `CAIRN_SHELL_APP=""` explicitly disables discovery.
 */
export function findNativeShell(
  env: NodeJS.ProcessEnv = process.env,
  options: { home?: string; pkgRoot?: string; optShellDir?: string } = {},
): NativeShellPaths | null {
  const pkgRoot = options.pkgRoot ?? cairnPackageRoot();
  const home = options.home ?? homedir();
  const optShellDir = options.optShellDir ?? "/opt/cairn/shell";

  let binary: string | undefined;
  if (env.CAIRN_SHELL_BIN !== undefined) {
    const explicitBin = env.CAIRN_SHELL_BIN.trim();
    if (!explicitBin) return null;
    binary = resolveExecutable(explicitBin, env);
    if (!binary) return null;
  } else {
    const cacheBase = join(home, ".cache", "cairn", "electron-shell");
    const cachedBins: string[] = [join(cacheBase, "v45.5.0+wvcus", "electron")];
    try {
      const entries = readdirSync(cacheBase);
      entries.sort(compareVersionDescending);
      for (const entry of entries) {
        const candidate = join(cacheBase, entry, "electron");
        if (!cachedBins.includes(candidate)) cachedBins.push(candidate);
      }
    } catch {}
    const binCandidates = [
      join(optShellDir, "electron"),
      join(pkgRoot, "..", "cairn-shell", "dist", "electron"),
      ...cachedBins,
    ];
    for (const candidate of binCandidates) {
      if (isExecutable(candidate)) {
        binary = candidate;
        break;
      }
    }
  }
  if (!binary) return null;

  let appDir: string | undefined;
  if (env.CAIRN_SHELL_APP !== undefined) {
    const explicitApp = env.CAIRN_SHELL_APP.trim();
    if (!explicitApp || !isValidShellAppDir(explicitApp)) return null;
    appDir = explicitApp;
  } else {
    const appCandidates = [
      join(pkgRoot, "..", "cairn-shell", "dist"),
      join(optShellDir, "app"),
    ];
    for (const candidate of appCandidates) {
      if (isValidShellAppDir(candidate)) {
        appDir = candidate;
        break;
      }
    }
  }
  if (!appDir) return null;

  return { binary, appDir };
}

/**
 * Resolve effective browser shell engine (`"native"` vs `"chrome"`).
 * Precedence: explicit `opts.engine` > `CAIRN_SHELL` > headless defaults to
 * `"chrome"` > headed with detected native shell > `"chrome"` fallback.
 */
export function resolveShellEngine(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { headless?: boolean; engine?: string },
): ShellEngine {
  const explicitOpt = opts?.engine?.trim().toLowerCase();
  if (explicitOpt === "chrome" || explicitOpt === "native") return explicitOpt;
  const explicitEnv = (env.CAIRN_SHELL ?? env.EGO_SHELL)?.trim().toLowerCase();
  if (explicitEnv === "chrome" || explicitEnv === "native") return explicitEnv;
  const headless = opts?.headless ?? resolveHeadless(env);
  if (headless) return "chrome";
  if (findNativeShell(env)) return "native";
  return "chrome";
}

/** Fast sync check for GTK4 vs GTK3 runtime flag without spawning subprocesses. */
export function detectGtkFlag(
  exists: (path: string) => boolean = existsSync,
): "--gtk-version=4" | "--gtk-version=3" {
  return GTK4_LIB_CANDIDATES.some((path) => exists(path))
    ? "--gtk-version=4"
    : "--gtk-version=3";
}

export interface ChromeInstance {
  ownedProcess: true;
  process: ChildProcess;
  bridge: CdpTransport;
  headless: boolean;
  /** Absolute path of the executable that was actually launched. */
  binary: string;
  /** Chrome user-data-dir path for this instance. */
  profileDir?: string;
  shellMode?: ShellEngine;
  shellSockPath?: string;
  cdpSocketPath?: string;
  versionInfo?: { product?: string; userAgent?: string };
  close(): Promise<void>;
}

function safeDockPath(path: string, platform = process.platform): boolean {
  return (
    isAbsolute(path) &&
    !path.includes("\0") &&
    normalize(path) === path &&
    Buffer.byteLength(path) < (platform === "darwin" ? 104 : 108)
  );
}

function dockParentStat(directory: string, uid: number) {
  if (directory === "/tmp" || directory === "/private/tmp") {
    throw new Error("Dock Cairn socket cannot use shared /tmp");
  }
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Dock Cairn socket parent must be a real directory");
  }
  if (stat.uid !== uid)
    throw new Error("Dock Cairn socket parent has the wrong owner");
  if (stat.mode & 0o022)
    throw new Error("Dock Cairn socket parent is group/world-writable");
  return stat;
}

export function resolveDockCdpSocketCandidates(
  env = process.env,
  platform = process.platform,
  home = homedir(),
  expectedUid = process.getuid?.(),
): string[] {
  const candidates: string[] = [];
  const add = (candidate: string) => {
    if (safeDockPath(candidate, platform)) candidates.push(candidate);
  };
  if (env.CAIRN_CDP_SOCKET?.trim()) add(env.CAIRN_CDP_SOCKET.trim());
  if (env.XDG_RUNTIME_DIR && safeDockPath(env.XDG_RUNTIME_DIR, platform)) {
    add(join(env.XDG_RUNTIME_DIR, "cairn-cdp.sock"));
  }
  const tmp = env.TMPDIR?.replace(/\/+$/, "");
  if (
    platform === "darwin" &&
    tmp &&
    safeDockPath(tmp, platform) &&
    expectedUid !== undefined
  ) {
    try {
      dockParentStat(tmp, expectedUid);
      add(join(tmp, "cairn-cdp.sock"));
    } catch {
      // Chromium's temp candidate is never used for Dock attach if unsafe.
    }
  }
  if (safeDockPath(home, platform)) {
    add(
      join(
        home,
        platform === "darwin" ? "Library/Caches/cairn" : ".cache/cairn",
        "cairn-cdp.sock",
      ),
    );
  }
  return [...new Set(candidates)];
}

export function validateUnixSocketSecurity(
  socketPath: string,
  expectedUid: number,
  platform = process.platform,
): string {
  if (
    !safeDockPath(socketPath, platform) ||
    !Number.isSafeInteger(expectedUid) ||
    expectedUid < 0
  ) {
    throw new Error("Invalid Dock Cairn Unix socket path or UID");
  }
  const parent = dirname(socketPath);
  const parentStat = dockParentStat(parent, expectedUid);
  // A private immediate parent is insufficient below an untrusted directory.
  // Permit root-owned aliases (such as macOS /var) and trusted sticky ancestors.
  const realParent = realpathSync(parent);
  for (const start of new Set([dirname(parent), dirname(realParent)])) {
    for (let path = start; ; path = dirname(path)) {
      const stat = lstatSync(path);
      if (
        !(stat.isDirectory() || (stat.isSymbolicLink() && stat.uid === 0)) ||
        (stat.uid !== 0 && stat.uid !== expectedUid) ||
        (stat.isDirectory() &&
          (stat.mode & 0o022) !== 0 &&
          (stat.mode & 0o1000) === 0)
      ) {
        throw new Error("Dock Cairn socket has an untrusted parent ancestor");
      }
      if (path === dirname(path)) break;
    }
  }
  const stat = lstatSync(socketPath);
  if (stat.isSymbolicLink())
    throw new Error("Dock Cairn socket is a symbolic link");
  if (!stat.isSocket()) throw new Error("Dock Cairn path is not a socket");
  if (stat.uid !== expectedUid)
    throw new Error("Dock Cairn socket has the wrong owner");
  if (stat.mode & 0o077)
    throw new Error("Dock Cairn socket has group/other permissions");
  return [parentStat.dev, parentStat.ino, stat.dev, stat.ino].join(":");
}

export interface DockCairnInstance extends Omit<
  ChromeInstance,
  "ownedProcess" | "process" | "binary"
> {
  ownedProcess: false;
  process?: never;
  binary?: never;
}

export async function attachDockCairn(
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
    socketPath?: string;
    expectedUid?: number;
    connectTimeoutMs?: number;
    requestTimeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<DockCairnInstance> {
  const uid = options.expectedUid ?? process.getuid?.();
  if (uid === undefined)
    throw new Error("Dock Cairn attach requires a POSIX UID");
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const explicit =
    (options.socketPath?.trim() || undefined) ??
    (env.CAIRN_CDP_SOCKET?.trim() || undefined);
  try {
    const candidates = resolveDockCdpSocketCandidates(
      env,
      platform,
      options.home,
      uid,
    );
    const path =
      explicit ??
      candidates.find((candidate) => {
        return lstatSync(candidate, { throwIfNoEntry: false }) !== undefined;
      });
    if (!path) throw new Error("missing Dock socket");
    const fingerprint = validateUnixSocketSecurity(path, uid, platform);
    const verifySocket = () => {
      if (validateUnixSocketSecurity(path, uid, platform) !== fingerprint) {
        throw new Error("Dock socket changed during attach");
      }
    };
    const bridge = await connectUnixCdpTransport(path, {
      connectTimeoutMs: options.connectTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs ?? 2_000,
      signal: options.signal,
      unlinkOnClose: false,
      verifySocket,
    });
    try {
      verifySocket();
      const versionInfo = await bridge.call("Browser.getVersion");
      if (
        typeof versionInfo?.product !== "string" ||
        !versionInfo.product.trim()
      ) {
        throw new Error("Invalid Browser.getVersion response");
      }
      return {
        ownedProcess: false,
        bridge,
        headless: false,
        shellMode: "chrome",
        cdpSocketPath: path,
        versionInfo,
        close: async () => bridge.close(),
      };
    } catch (error) {
      bridge.close();
      throw error;
    }
  } catch (cause) {
    const reason =
      (cause as NodeJS.ErrnoException).code === "ENOENT"
        ? "missing Dock socket"
        : String(cause);
    throw new Error("Dock Cairn attach failed: " + reason, { cause });
  }
}

/** Chrome declutter flags and preference seeding are on by default; =0 disables. */
export function declutterEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env.CAIRN_CHROME_DECLUTTER ?? env.EGO_CHROME_DECLUTTER ?? "1") !== "0"
  );
}

export const CHROME_DECLUTTER_PREFS = {
  bookmark_bar: { show_on_all_tabs: false },
  credentials_enable_service: false,
  credentials_enable_autosignin: false,
  autofill: { profile_enabled: false, credit_card_enabled: false },
  translate: { enabled: false },
  signin: { allowed: false, allowed_on_next_startup: false },
  browser: { has_seen_welcome_page: true, check_default_browser: false },
  profile: {
    exit_type: "Normal",
    exited_cleanly: true,
    password_manager_leak_detection: false,
  },
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergePrefs(
  target: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(overlay)) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMergePrefs(result[key], value);
    } else {
      result[key] = isPlainObject(value) ? deepMergePrefs({}, value) : value;
    }
  }
  return result;
}

/**
 * Atomically seed Chrome Default/Preferences with declutter settings without
 * clobbering extensions, browser.theme, browser.window_placement, or
 * profile.content_settings.
 */
export async function seedChromePreferences(
  profileDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!declutterEnabled(env)) return;
  const defaultDir = join(profileDir, "Default");
  await mkdir(defaultDir, { recursive: true, mode: 0o700 });
  const prefsPath = join(defaultDir, "Preferences");
  let existing: Record<string, unknown> = {};
  try {
    const raw = await readFile(prefsPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed)) existing = parsed;
  } catch {
    // Missing or malformed Preferences JSON is non-fatal; seed a clean object.
  }
  const merged = deepMergePrefs(
    existing,
    CHROME_DECLUTTER_PREFS as unknown as Record<string, unknown>,
  );
  await writeAtomicPrivateFile(
    prefsPath,
    JSON.stringify(merged, null, 2) + "\n",
  );
}

async function writeAtomicPrivateFile(
  targetPath: string,
  content: string,
): Promise<void> {
  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    await writeFile(tmpPath, content, { mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export interface ChromeVersionInfo {
  major: number | null;
  version: string | null;
}

const chromeVersionCache = new Map<string, ChromeVersionInfo>();
const chromeVersionTextCache = new Map<string, string | null>();

function parseChromeVersion(
  raw: string,
  pattern: RegExp,
): ChromeVersionInfo | null {
  const match = raw.match(pattern);
  if (!match) return null;
  const version = match[1];
  const major = Number.parseInt(version.split(".")[0], 10);
  if (!Number.isInteger(major)) return null;
  return { major, version };
}

/**
 * Detect a Chrome/Chromium executable's version and major number, cached by path.
 * Prefers sibling BUILD_INFO to avoid spawning the binary on every launch.
 */
export function detectChromeMajorVersion(
  executable: string,
): ChromeVersionInfo {
  const cached = chromeVersionCache.get(executable);
  if (cached) return cached;

  try {
    const buildInfo = readFileSync(
      join(dirname(executable), "BUILD_INFO"),
      "utf8",
    );
    const parsed = parseChromeVersion(
      buildInfo,
      /^(?:detected_version|version)=.*?(\d+\.\d+(?:\.\d+)*)/m,
    );
    if (parsed) {
      chromeVersionCache.set(executable, parsed);
      chromeVersionTextCache.set(executable, parsed.version);
      return parsed;
    }
  } catch {
    // Missing or unreadable BUILD_INFO; fall back to --version.
  }

  let detected: ChromeVersionInfo = { major: null, version: null };
  let versionText: string | null = null;
  try {
    const stdout = execFileSync(executable, ["--version"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    versionText = stdout.trim() || null;
    const parsed = parseChromeVersion(stdout, /(\d+(?:\.\d+)+)/);
    if (parsed) detected = parsed;
  } catch {
    // Unexecutable or failing --version; treat version as unknown.
  }

  chromeVersionCache.set(executable, detected);
  chromeVersionTextCache.set(executable, versionText);
  return detected;
}

function detectChromeVersionText(executable: string): string | null {
  if (!chromeVersionTextCache.has(executable)) {
    detectChromeMajorVersion(executable);
  }
  return chromeVersionTextCache.get(executable) ?? null;
}

const PROFILE_META_FILE = ".cairn-chrome-profile.json";

interface ProfileMeta {
  binary?: string;
  major?: number | null;
  version?: string | null;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readProfileMeta(metaPath: string): Promise<ProfileMeta | null> {
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    const { binary, major, version } = parsed;
    return {
      binary: typeof binary === "string" ? binary : undefined,
      major:
        typeof major === "number" ? major : major === null ? null : undefined,
      version:
        typeof version === "string"
          ? version
          : version === null
            ? null
            : undefined,
    };
  } catch {
    return null;
  }
}

async function readLastVersionMajor(profile: string): Promise<number | null> {
  try {
    const raw = await readFile(join(profile, "Last Version"), "utf8");
    const match = raw.trim().match(/^(\d+)(?:\.|$)/);
    if (!match) return null;
    const major = Number.parseInt(match[1], 10);
    return Number.isInteger(major) ? major : null;
  } catch {
    return null;
  }
}

async function nextBackupPath(profile: string, now: number): Promise<string> {
  const base = `${profile}.bak-${now}`;
  let candidate = base;
  let suffix = 1;
  while (await pathExists(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * Guard a shared Chrome user-data-dir against incompatible major-version downgrades
 * (e.g. Chrome for Testing 152 -> bundled Chromium 141) by archiving the old
 * directory non-destructively before initializing a fresh profile.
 */
export async function ensureCompatibleProfileDir(
  profile: string,
  executable: string,
  options?: {
    current?: ChromeVersionInfo;
    now?: number;
  },
): Promise<{ rotated: boolean; backupPath?: string; reason?: string }> {
  const metaPath = join(profile, PROFILE_META_FILE);
  const current = options?.current ?? detectChromeMajorVersion(executable);
  const now = options?.now ?? Date.now();
  const meta = await readProfileMeta(metaPath);

  let reason: string | undefined;
  if (!meta) {
    const hasState =
      (await pathExists(join(profile, "Local State"))) ||
      (await pathExists(join(profile, "Default")));
    if (hasState) {
      const lastMajor = await readLastVersionMajor(profile);
      if (
        lastMajor !== null &&
        current.major !== null &&
        lastMajor > current.major
      ) {
        reason = "downgrade";
      } else if (isBundledChromeBinary(executable)) {
        // Untracked legacy profiles may already have Last Version overwritten by
        // a crashed downgrade attempt, so migrate bundled Chromium proactively.
        reason = "legacy-migration";
      }
    }
  } else if (
    typeof meta.major === "number" &&
    current.major !== null &&
    meta.major > current.major
  ) {
    reason = "downgrade";
  } else if (
    typeof meta.binary === "string" &&
    meta.binary &&
    meta.binary !== executable &&
    typeof meta.major === "number" &&
    current.major !== null &&
    meta.major !== current.major
  ) {
    reason = "binary-major-change";
  }

  let backupPath: string | undefined;
  if (reason) {
    backupPath = await nextBackupPath(profile, now);
    await rename(profile, backupPath);
  }
  await mkdir(profile, { recursive: true, mode: 0o700 });

  if (
    !meta ||
    reason ||
    meta.binary !== executable ||
    meta.major !== current.major ||
    meta.version !== current.version
  ) {
    await writeAtomicPrivateFile(
      metaPath,
      JSON.stringify(
        {
          binary: executable,
          major: current.major,
          version: current.version,
          updatedAt: now,
        },
        null,
        2,
      ) + "\n",
    );
  }

  return reason ? { rotated: true, backupPath, reason } : { rotated: false };
}

export function isSafeWindowUrl(url: unknown): url is string {
  if (typeof url !== "string" || !url || url.startsWith("-")) return false;
  if (/[\r\n\0]/.test(url)) return false;
  if (url === "about:blank") return true;
  if (!/^(?:https?|file):\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "file:"
    );
  } catch {
    return false;
  }
}

/**
 * Dispatch an `--app=<url>` open directly over Chrome's `SingletonSocket`
 * (`ProcessSingleton` wire protocol) to avoid spawning a transient Chrome
 * process. Returns `true` on `"ACK"`, or `false` on any error/timeout so the
 * caller can fall back to `openChromeAppWindow`.
 */
export async function openChromeAppSocket(
  profileDir: string,
  binary: string,
  url: string,
  timeoutMs = 500,
  options: { className?: string; appMode?: boolean } = {},
): Promise<boolean> {
  if (!profileDir || !binary || !isSafeWindowUrl(url)) return false;
  let socketTarget: string;
  try {
    socketTarget = await readlink(join(profileDir, "SingletonSocket"));
  } catch {
    return false;
  }
  if (!socketTarget) return false;
  const socketPath = isAbsolute(socketTarget)
    ? socketTarget
    : join(profileDir, socketTarget);
  const className = options.className ?? "Cairn";
  const targetArg = options.appMode === false ? url : `--app=${url}`;
  const payload = [
    "START",
    process.cwd(),
    binary,
    `--user-data-dir=${profileDir}`,
    `--class=${className}`,
    targetArg,
  ].join("\0");

  return new Promise((resolve) => {
    let settled = false;
    let received = "";
    const socket = createConnection(socketPath);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    timer.unref?.();
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.once("end", () => finish(received.startsWith("ACK")));
    socket.once("connect", () => {
      if (settled) return;
      socket.end(payload);
    });
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (received.startsWith("ACK")) {
        finish(true);
        return;
      }
      if (received.length >= 3 || !"ACK".startsWith(received)) {
        finish(false);
      }
    });
  });
}

/**
 * Ask the running Chrome session (matching `profileDir`) to open an App-Shell
 * window (`--app=<url>`) with `WM_CLASS=Cairn`.
 */
export function openChromeAppWindow(
  binary: string,
  profileDir: string,
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5000,
): Promise<void> {
  if (!isSafeWindowUrl(url)) {
    return Promise.reject(
      new Error(
        "Refusing invalid app window URL; expected http://, https://, file://, or about:blank",
      ),
    );
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary,
      [`--user-data-dir=${profileDir}`, "--class=Cairn", `--app=${url}`],
      { stdio: ["ignore", "pipe", "pipe"], env },
    );
    let stderr = "";
    let settled = false;
    child.stdout?.on("data", () => {});
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`openChromeAppWindow timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const detail = stderr.trim();
      reject(
        new Error(
          `openChromeAppWindow failed (code=${code ?? "null"}, signal=${signal ?? "none"})${detail ? `: ${detail}` : ""}`,
        ),
      );
    });
  });
}

// `<-loopback>` must come first: Chrome 158 drops the implicit loopback
// bypass when it appears last, even if loopback hosts are listed explicitly.
const defaultBypass = [
  "<-loopback>",
  "localhost",
  "127.0.0.1",
  "::1",
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "*.local",
];
const defaultCandidates = [
  "127.0.0.1:7890",
  "127.0.0.1:7899",
  "192.168.0.245:7890",
];
const probeTimeoutMs = 200;

/** Proxy candidates for automatic detection, in priority order. */
export function proxyCandidates(env = process.env): string[] {
  const configured = env.EGO_CHROME_PROXY_CANDIDATES;
  if (configured === undefined) return defaultCandidates;
  return configured
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function environmentProxy(env: NodeJS.ProcessEnv): string | undefined {
  return (
    env.https_proxy?.trim() ||
    env.HTTPS_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.all_proxy?.trim() ||
    env.ALL_PROXY?.trim() ||
    env.CAIRN_PROXY?.trim() ||
    env.EGO_PROXY?.trim()
  );
}

/**
 * True when no explicit proxy mode and no proxy variable is configured, so the
 * launcher should probe the local candidates instead of trusting system PAC.
 */
export function needsProxyDetection(env = process.env): boolean {
  const explicit =
    env.CAIRN_CHROME_PROXY?.trim() || env.EGO_CHROME_PROXY?.trim();
  if (explicit === "off" || explicit === "system") return false;
  if (explicit && explicit !== "auto") return false;
  return !environmentProxy(env);
}

function parseCandidate(
  candidate: string,
): { host: string; port: number } | null {
  const value = candidate
    .replace(/^[a-z0-9+.-]+:\/\//i, "")
    .replace(/\/+$/, "");
  const split = value.lastIndexOf(":");
  if (split <= 0) return null;
  const port = Number(value.slice(split + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: value.slice(0, split).replace(/^\[|\]$/g, ""), port };
}

function canConnect(
  host: string,
  port: number,
  timeout = probeTimeoutMs,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    const timer = setTimeout(() => finish(false), timeout);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

let detection: { key: string; value: Promise<string | null> } | undefined;
const PROXY_CACHE_TTL_MS = 5 * 60_000;
const PROXY_CACHE_REFRESH_MS = 60_000;

async function probeProxyCandidates(
  candidates: string[],
): Promise<string | null> {
  const results = await Promise.all(
    candidates.map(async (candidate) => {
      const target = parseCandidate(candidate);
      return target && (await canConnect(target.host, target.port))
        ? `http://${target.host}:${target.port}`
        : null;
    }),
  );
  return results.find((item) => item !== null) ?? null;
}

function readProxyCache(
  cacheDir: string,
  key: string,
): { proxy: string | null; stale: boolean } | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(join(cacheDir, "proxy-cache.json"), "utf8"),
    );
    if (
      parsed?.key === key &&
      typeof parsed.updatedAt === "number" &&
      (typeof parsed.proxy === "string" || parsed.proxy === null)
    ) {
      const age = Date.now() - parsed.updatedAt;
      if (age >= 0 && age < PROXY_CACHE_TTL_MS) {
        return {
          proxy: parsed.proxy,
          stale: age > PROXY_CACHE_REFRESH_MS,
        };
      }
    }
  } catch {}
  return undefined;
}

async function writeProxyCache(
  cacheDir: string,
  key: string,
  proxy: string | null,
): Promise<void> {
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(cacheDir, "proxy-cache.json"),
      JSON.stringify({ key, proxy, updatedAt: Date.now() }) + "\n",
      { mode: 0o600 },
    );
  } catch {}
}

/**
 * First reachable local proxy as an HTTP endpoint, or null. Probed once per
 * process and candidate list; a mixed HTTP/SOCKS port accepts HTTP CONNECT.
 * Explicit/environment proxy settings skip TCP probing and still persist
 * `proxy-cache.json` when `cacheDir` is provided.
 */
export function detectLocalProxy(
  env = process.env,
  options: { cacheDir?: string } = {},
): Promise<string | null> {
  const explicit =
    env.CAIRN_CHROME_PROXY?.trim() || env.EGO_CHROME_PROXY?.trim();
  const direct =
    explicit === "off" || explicit === "system"
      ? null
      : (explicit && explicit !== "auto" ? explicit : undefined) ||
        environmentProxy(env);
  if (direct !== undefined) {
    const key =
      direct === null
        ? `explicit:${explicit}`
        : `${explicit && explicit !== "auto" ? "explicit" : "env"}:${direct}`;
    if (options.cacheDir) {
      const cached = readProxyCache(options.cacheDir, key);
      if (cached) return Promise.resolve(cached.proxy);
      return writeProxyCache(options.cacheDir, key, direct).then(() => direct);
    }
    return Promise.resolve(direct);
  }
  const candidates = proxyCandidates(env);
  const key = candidates.join(",");
  if (options.cacheDir) {
    const cached = readProxyCache(options.cacheDir, key);
    if (cached) {
      if (cached.stale) {
        void probeProxyCandidates(candidates).then((fresh) =>
          writeProxyCache(options.cacheDir!, key, fresh),
        );
      }
      return Promise.resolve(cached.proxy);
    }
  }
  if (detection?.key === key) {
    if (!options.cacheDir) return detection.value;
    return detection.value.then(async (resolved) => {
      await writeProxyCache(options.cacheDir!, key, resolved);
      return resolved;
    });
  }
  const value = probeProxyCandidates(candidates).then(async (resolved) => {
    if (options.cacheDir) {
      await writeProxyCache(options.cacheDir, key, resolved);
    }
    return resolved;
  });
  detection = { key, value };
  return value;
}

/**
 * Proxy flags for Chrome. `EGO_CHROME_PROXY` is the explicit switch (`off`,
 * `system`, `auto`, a proxy URL, or `pac+<url>`). Otherwise proxy variables are
 * honored, then a reachable local candidate is used, and only when nothing is
 * found do the platform settings stay in charge.
 */
export function resolveProxyArgs(
  env = process.env,
  detected?: string | null,
): string[] {
  const explicit =
    env.CAIRN_CHROME_PROXY?.trim() || env.EGO_CHROME_PROXY?.trim();
  if (explicit === "off") return ["--no-proxy-server"];
  if (explicit === "system") return [];
  const value =
    (explicit && explicit !== "auto" ? explicit : undefined) ||
    environmentProxy(env) ||
    detected ||
    undefined;
  if (!value) return [];
  if (value.startsWith("pac+"))
    return [`--proxy-pac-url=${value.slice("pac+".length)}`];
  const server = value.startsWith("socks5h://")
    ? `socks5://${value.slice("socks5h://".length)}`
    : value;
  const extra = (env.EGO_CHROME_PROXY_BYPASS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const bypass = [...new Set([...defaultBypass, ...extra])];
  return [
    `--proxy-server=${server}`,
    `--proxy-bypass-list=${bypass.join(";")}`,
  ];
}

/** Quartz/Aqua does not require an X11 or Wayland display. */
export function resolveHeadless(
  env = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    env.CAIRN_HEADLESS === "1" ||
    env.EGO_LINUX_HEADLESS === "1" ||
    (platform !== "darwin" &&
      env.EGO_LINUX_HEADLESS !== "0" &&
      !env.DISPLAY &&
      !env.WAYLAND_DISPLAY)
  );
}

export function resolveDarwinCanonicalProfileDir(home = homedir()): string {
  return join(home, "Library", "Application Support", "Cairn", "Chromium");
}

export function usesDarwinCanonicalProfile(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  headless = resolveHeadless(env, platform),
): boolean {
  const explicitChromium =
    env.CAIRN_BACKEND?.trim().toLowerCase() === "chromium";
  return (
    platform === "darwin" &&
    !headless &&
    env.EGO_CHROME_EPHEMERAL !== "1" &&
    !env.CAIRN_PROFILE_DIR?.trim() &&
    !env.EGO_LINUX_STATE_DIR &&
    !env.CAIRN_LINUX_STATE_DIR &&
    (explicitChromium ||
      (env.CAIRN_SHELL?.trim().toLowerCase() !== "native" &&
        !env.CAIRN_SHELL_BIN?.trim())) &&
    resolveCdpBackend(env, { platform }) === "chromium"
  );
}

/** Per-channel default profile directory name to prevent cross-channel profile clashes. */
export function defaultProfileDirName(
  headless: boolean,
  executable: string,
  versionText?: string | null,
  shellMode?: ShellEngine,
): string {
  if (shellMode === "native") {
    return headless ? "profile-headless-shell" : "profile-headed-shell";
  }
  const base = headless ? "profile-headless" : "profile-headed";
  if (isBundledChromeBinary(executable)) return `${base}-bundled`;
  const channel = classifyChromeBinary(executable, versionText);
  if (channel === "system") return `${base}-system`;
  if (channel === "cft") return `${base}-cft`;
  return base;
}

export function sanitizeNativeShellA11yEnv(
  target: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv = target,
): NodeJS.ProcessEnv {
  if (source.CAIRN_ENABLE_A11Y === "1") return target;
  target.NO_AT_BRIDGE = "1";
  if (typeof target.GTK_MODULES === "string") {
    const remaining = target.GTK_MODULES.split(":")
      .map((token) => token.trim())
      .filter((token) => token && token !== "gail" && token !== "atk-bridge");
    if (remaining.length > 0) target.GTK_MODULES = remaining.join(":");
    else delete target.GTK_MODULES;
  }
  return target;
}

/**
 * Environment variables for spawning Chrome. When declutter is enabled, fill
 * missing Google API key placeholders with `"no"` so unbranded Chromium builds
 * do not display the "Google API keys are missing" infobar.
 */
export function chromeSpawnEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  if (!declutterEnabled(env)) return next;
  if (next.GOOGLE_API_KEY === undefined) next.GOOGLE_API_KEY = "no";
  if (next.GOOGLE_DEFAULT_CLIENT_ID === undefined)
    next.GOOGLE_DEFAULT_CLIENT_ID = "no";
  if (next.GOOGLE_DEFAULT_CLIENT_SECRET === undefined)
    next.GOOGLE_DEFAULT_CLIENT_SECRET = "no";
  return next;
}

/**
 * Branded system Chrome >= 137 ignores `--load-extension`, so headed sessions
 * load the theme extension via CDP `Extensions.loadUnpacked` after startup.
 */
export function shouldLoadThemeViaCdp(
  headless: boolean,
  channel: ChromeChannel,
  major: number | null,
): boolean {
  return !headless && channel === "system" && (major === null || major >= 137);
}

/** Load an unpacked extension directory over the CDP pipe without failing launch on error. */
export async function loadThemeViaCdp(
  bridge: Pick<CdpTransport, "call">,
  directory: string,
): Promise<boolean> {
  try {
    await bridge.call("Extensions.loadUnpacked", { path: directory });
    return true;
  } catch {
    return false;
  }
}

export function chromeArguments(
  profile: string,
  headless: boolean,
  env = process.env,
  detected?: string | null,
  options: {
    theme?: boolean;
    themeMode?: ResolvedTheme;
    cdpSocketPath?: string;
    platform?: NodeJS.Platform;
  } = {},
): string[] {
  const isDarwin = (options.platform ?? process.platform) === "darwin";
  const antiDetect = env.EGO_CHROME_ANTI_DETECT !== "0";
  const allowWebRtcRaw =
    env.CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP ??
    env.EGO_WEBRTC_ALLOW_NON_PROXIED_UDP;
  const allowWebRtcUdp = allowWebRtcRaw === "1";
  const theme =
    options.theme === false
      ? []
      : themeArguments(
          env,
          undefined,
          options.themeMode,
          options.cdpSocketPath
            ? { allowThirdPartyExtensions: true }
            : undefined,
        );
  return [
    options.cdpSocketPath
      ? `--cairn-cdp-socket=${options.cdpSocketPath}`
      : "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    ...(isDarwin
      ? []
      : [options.cdpSocketPath ? "--class=cairn-chrome" : "--class=Cairn"]),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-component-update",
    "--disable-domain-reliability",
    ...(declutterEnabled(env)
      ? [
          "--disable-sync",
          "--disable-session-crashed-bubble",
          "--disable-features=Translate,LensOverlay,SidePanelPinning,ChromeWhatsNewUI,PasswordManagerOnboarding",
        ]
      : []),
    ...(headless
      ? [
          "--headless=new",
          ...(env.EGO_CHROME_DISABLE_GPU === "1"
            ? ["--disable-gpu"]
            : ["--enable-gpu"]),
          ...(env.EGO_CHROME_LOW_MEM === "1"
            ? ["--disable-dev-shm-usage", "--renderer-process-limit=2"]
            : []),
          ...(!isDarwin && antiDetect
            ? ["--ozone-override-screen-size=1920,1080"]
            : []),
        ]
      : [
          ...(!isDarwin ? ["--ozone-platform-hint=auto"] : []),
          "--no-startup-window",
        ]),
    ...(env.EGO_BROWSER_LOCALE?.trim()
      ? [`--lang=${env.EGO_BROWSER_LOCALE.trim()}`]
      : []),
    ...(allowWebRtcUdp
      ? []
      : [
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--enforce-webrtc-ip-permission-check",
        ]),
    ...(antiDetect
      ? [
          "--disable-blink-features=AutomationControlled",
          "--window-size=1920,1080",
          ...(declutterEnabled(env) ? ["--test-type"] : []),
        ]
      : []),
    ...resolveProxyArgs(env, detected),
    ...theme,
    "about:blank",
  ];
}

/**
 * Remove a SingletonLock left behind by a dead Chrome. The lock is a symlink to
 * `<hostname>-<pid>`; a live pid means another Chrome still owns the profile.
 */
export async function clearStaleSingleton(profile: string): Promise<boolean> {
  const lock = join(profile, "SingletonLock");
  let target: string;
  try {
    target = await readlink(lock);
  } catch {
    return false;
  }
  const pid = Number(target.slice(target.lastIndexOf("-") + 1));
  if (Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
  }
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"])
    await unlink(join(profile, name)).catch(() => {});
  return true;
}

export async function prepareChromeProfile(
  directory: string,
  executable: string,
  headless: boolean,
  ephemeral: boolean,
  versionText: string | null,
  explicitProfileDir: string | undefined,
  env: NodeJS.ProcessEnv,
  {
    platform = process.platform,
    home = homedir(),
  }: {
    platform?: NodeJS.Platform;
    home?: string;
  } = {},
): Promise<string> {
  explicitProfileDir ||= env.CAIRN_PROFILE_DIR?.trim();
  if (
    !explicitProfileDir &&
    !ephemeral &&
    usesDarwinCanonicalProfile(env, platform, headless)
  ) {
    const canonical = resolveDarwinCanonicalProfileDir(home);
    // Shared with Dock: never rotate, clear singleton files or rewrite prefs.
    const lastMajor = await readLastVersionMajor(canonical);
    const current = parseChromeVersion(versionText ?? "", /(\d+(?:\.\d+)+)/);
    if (lastMajor !== null && (!current || current.major! < lastMajor)) {
      throw new Error(
        "Cannot safely open the canonical Cairn profile with this Chromium version",
      );
    }
    await mkdir(canonical, { recursive: true, mode: 0o700 });
    return canonical;
  }
  let profile: string;
  if (explicitProfileDir) {
    profile = explicitProfileDir;
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await clearStaleSingleton(profile);
  } else if (ephemeral) {
    profile = await mkdtemp(join(directory, "profile-"));
  } else {
    profile = join(
      directory,
      defaultProfileDirName(headless, executable, versionText, "chrome"),
    );
    await ensureCompatibleProfileDir(profile, executable);
    await clearStaleSingleton(profile);
  }
  if (declutterEnabled(env)) {
    await seedChromePreferences(profile, env);
  }
  return profile;
}

async function spawnBridgeProcess(opts: {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  profile: string;
  ephemeral: boolean;
  label: string;
  cdpSocketPath?: string;
}): Promise<{
  child: ChildProcess;
  bridge: CdpTransport;
  versionInfo?: { product?: string; userAgent?: string };
  close: () => Promise<void>;
}> {
  const useUnixSocket = Boolean(opts.cdpSocketPath);
  const child = spawn(opts.executable, opts.args, {
    stdio: useUnixSocket
      ? ["ignore", "ignore", "pipe"]
      : ["ignore", "ignore", "pipe", "pipe", "pipe"],
    env: opts.env,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });

  let bridge: CdpTransport | undefined;
  let earlyFailure: Error | undefined;
  const connectAbort = useUnixSocket ? new AbortController() : undefined;

  const recordFailure = (error: Error) => {
    if (!earlyFailure) earlyFailure = error;
    connectAbort?.abort(error);
    bridge?.close(error);
  };
  const onEarlyExit = () =>
    recordFailure(new Error(`${opts.label} exited. ${stderr}`));

  child.once("error", recordFailure);
  child.once("exit", onEarlyExit);

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      connectAbort?.abort();
      bridge?.close();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
          child.kill("SIGTERM");
        });
      }
      if (opts.cdpSocketPath) {
        await unlink(opts.cdpSocketPath).catch(() => {});
        await unlink(`${opts.cdpSocketPath}.lock`).catch(() => {});
      }
      if (opts.ephemeral)
        await rm(opts.profile, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
    })());

  let versionInfo: { product?: string; userAgent?: string } | undefined;
  try {
    if (opts.cdpSocketPath) {
      bridge = await connectUnixCdpTransport(opts.cdpSocketPath, {
        unlinkOnClose: true,
        signal: connectAbort?.signal,
      });
    } else {
      bridge = new LinuxBridge(
        child.stdio[3] as Writable,
        child.stdio[4] as Readable,
      );
    }
    if (earlyFailure) {
      bridge.close(earlyFailure);
      throw earlyFailure;
    }
    versionInfo = await bridge.call("Browser.getVersion");
  } catch (error: any) {
    await close();
    throw new Error(
      `Could not start ${opts.label}: ${error.message}. ${stderr}`,
    );
  } finally {
    child.off("error", recordFailure);
    child.off("exit", onEarlyExit);
  }
  child.once("error", (error) => bridge?.close(error));
  child.once("exit", () =>
    bridge?.close(new Error(`${opts.label} exited. ${stderr}`)),
  );
  return { child, bridge, versionInfo, close };
}

export function resolveBootUrl(
  env: NodeJS.ProcessEnv,
  themeMode: ThemeMode,
  resolvedHomeUrl: string,
  headless: boolean,
): string | undefined {
  if (headless) return undefined;
  const raw = env.CAIRN_BOOT_URL?.trim();
  if (!raw) return undefined;
  if (raw === "__home__") {
    if (!resolvedHomeUrl) return "about:blank";
    return themeMode === "system"
      ? resolvedHomeUrl
      : `${resolvedHomeUrl}?theme=${encodeURIComponent(themeMode)}`;
  }
  if (/^(https?:\/\/|file:\/\/|about:)/i.test(raw)) return raw;
  return undefined;
}

export async function launchChrome(
  directory: string,
  env = process.env,
  options: {
    id?: string;
    profileDir?: string;
    themeMode?: ResolvedTheme;
    engine?: string;
  } = {},
): Promise<ChromeInstance> {
  const headless = resolveHeadless(env);
  const cdpBackend = resolveCdpBackend(env);
  const explicitChromium =
    env.CAIRN_BACKEND?.trim().toLowerCase() === "chromium";
  const explicitNativeShell =
    options.engine?.trim().toLowerCase() === "native" ||
    (!explicitChromium &&
      (env.CAIRN_SHELL?.trim().toLowerCase() === "native" ||
        Boolean(env.CAIRN_SHELL_BIN?.trim())));
  const useChromiumBackend = cdpBackend === "chromium" && !explicitNativeShell;
  const shellMode = useChromiumBackend
    ? "chrome"
    : resolveShellEngine(env, {
        headless,
        engine: options.engine,
      });
  const explicitProfileDir =
    options.profileDir || env.CAIRN_PROFILE_DIR?.trim();
  const ephemeral = !explicitProfileDir && env.EGO_CHROME_EPHEMERAL === "1";
  const proxyPromise = detectLocalProxy(env, { cacheDir: directory });

  if (shellMode === "native") {
    const shell = findNativeShell(env);
    if (!shell) {
      throw new Error(
        "Cairn Native Shell not found; set CAIRN_SHELL_BIN/CAIRN_SHELL_APP or pass --engine=chrome",
      );
    }
    const shellSockPath = join(directory, "shell-ctl.sock");
    let profile: string;
    const prepPromise = (async () => {
      if (explicitProfileDir) {
        profile = explicitProfileDir;
        await mkdir(profile, { recursive: true, mode: 0o700 });
        await clearStaleSingleton(profile);
      } else if (ephemeral) {
        profile = await mkdtemp(join(directory, "profile-"));
      } else {
        profile = join(
          directory,
          defaultProfileDirName(headless, shell.binary, undefined, "native"),
        );
        await mkdir(profile, { recursive: true, mode: 0o700 });
        await clearStaleSingleton(profile);
      }
    })();
    const [detected] = await Promise.all([proxyPromise, prepPromise]);
    const themeForShell: ThemeMode =
      options.themeMode ?? preferredThemeMode(env);
    const resolvedHomeUrl = homeUrl(env) ?? "";
    const bootUrl = options.themeMode
      ? undefined
      : resolveBootUrl(env, themeForShell, resolvedHomeUrl, headless);
    const args = [
      shell.appDir,
      "--remote-debugging-pipe",
      "--ozone-platform-hint=auto",
      detectGtkFlag(),
      "--disable-blink-features=AutomationControlled",
      `--user-data-dir=${profile!}`,
      ...resolveProxyArgs(env, detected),
    ];
    const baseSpawnEnv = chromeSpawnEnv(env);
    delete baseSpawnEnv.CAIRN_BOOT_URL;
    const spawnEnv: NodeJS.ProcessEnv = sanitizeNativeShellA11yEnv(
      {
        ...baseSpawnEnv,
        CAIRN_SHELL_SOCK: shellSockPath,
        CAIRN_STATE_DIR: directory,
        CAIRN_THEME: themeForShell,
        CAIRN_HOME_URL: resolvedHomeUrl,
        ...(bootUrl ? { CAIRN_BOOT_URL: bootUrl } : {}),
        CAIRN_VERSION,
        GOOGLE_API_KEY: env.GOOGLE_API_KEY ?? "no",
        GOOGLE_DEFAULT_CLIENT_ID: env.GOOGLE_DEFAULT_CLIENT_ID ?? "no",
        GOOGLE_DEFAULT_CLIENT_SECRET: env.GOOGLE_DEFAULT_CLIENT_SECRET ?? "no",
      },
      env,
    );
    const { child, bridge, versionInfo, close } = await spawnBridgeProcess({
      executable: shell.binary,
      args,
      env: spawnEnv,
      profile: profile!,
      ephemeral,
      label: "Cairn Native Shell",
    });
    return {
      ownedProcess: true,
      process: child,
      bridge,
      headless,
      binary: shell.binary,
      profileDir: profile!,
      shellMode: "native",
      shellSockPath,
      versionInfo,
      close,
    };
  }

  const detected = await proxyPromise;

  if (useChromiumBackend) {
    const executable = findCairnChromium(env);
    if (!executable) {
      throw new Error(
        "Cairn Chromium not found; set CAIRN_CHROMIUM_BIN or install cairn-chrome",
      );
    }
    const versionText = detectChromeVersionText(executable);
    const profile = await prepareChromeProfile(
      directory,
      executable,
      headless,
      ephemeral,
      versionText,
      explicitProfileDir,
      env,
    );
    const cdpSocketPath = resolveCdpSocketPath(directory, env, options.id);
    await unlink(cdpSocketPath).catch(() => {});
    await unlink(`${cdpSocketPath}.lock`).catch(() => {});
    const chromeEnv = chromeSpawnEnv(env);
    delete chromeEnv.CAIRN_BOOT_URL;
    chromeEnv.CAIRN_CDP_SOCKET = cdpSocketPath;
    const resolvedAssetsDir = assetsDirectory();
    if (resolvedAssetsDir && !chromeEnv.CAIRN_ASSETS_DIR) {
      chromeEnv.CAIRN_ASSETS_DIR = resolvedAssetsDir;
    }
    chromeEnv.CAIRN_THEME =
      options.themeMode ?? resolveTheme(preferredThemeMode(env), env);
    const resolvedHomeUrl = homeUrl(env);
    if (resolvedHomeUrl && !chromeEnv.CAIRN_HOME_URL) {
      chromeEnv.CAIRN_HOME_URL = resolvedHomeUrl;
    }
    if (!chromeEnv.CAIRN_VERSION) {
      chromeEnv.CAIRN_VERSION = CAIRN_VERSION;
    }
    const { child, bridge, versionInfo, close } = await spawnBridgeProcess({
      executable,
      args: chromeArguments(profile, headless, env, detected, {
        themeMode: options.themeMode,
        cdpSocketPath,
      }),
      env: chromeEnv,
      profile,
      ephemeral,
      label: "Cairn Chromium",
      cdpSocketPath,
    });
    return {
      ownedProcess: true,
      process: child,
      bridge,
      headless,
      binary: executable,
      profileDir: profile,
      shellMode: "chrome",
      cdpSocketPath,
      versionInfo,
      close,
    };
  }

  const executable = findChrome(env);
  if (!executable)
    throw new Error(
      "Chrome/Chromium not found; set EGO_CHROME_BIN to an executable path",
    );
  const { major } = detectChromeMajorVersion(executable);
  const versionText = detectChromeVersionText(executable);
  const channel = classifyChromeBinary(executable, versionText);
  const useCdpTheme = shouldLoadThemeViaCdp(headless, channel, major);
  const profile = await prepareChromeProfile(
    directory,
    executable,
    headless,
    ephemeral,
    versionText,
    explicitProfileDir,
    env,
  );
  const chromeEnv = chromeSpawnEnv(env);
  delete chromeEnv.CAIRN_BOOT_URL;
  const { child, bridge, close } = await spawnBridgeProcess({
    executable,
    args: chromeArguments(profile, headless, env, detected, {
      theme: useCdpTheme ? false : undefined,
      themeMode: options.themeMode,
    }),
    env: chromeEnv,
    profile,
    ephemeral,
    label: "sandboxed Chrome",
  });
  if (useCdpTheme) {
    const dir = themeDirectory(env, undefined, options.themeMode);
    if (dir) await loadThemeViaCdp(bridge, dir);
  }
  return {
    ownedProcess: true,
    process: child,
    bridge,
    headless,
    binary: executable,
    profileDir: profile,
    shellMode: "chrome",
    close,
  };
}

export type TrustedBrowserKind = TrustedChromiumKind | "firefox";

export interface TrustedBrowserInfo {
  binary: string;
  kind: TrustedBrowserKind;
}

export interface LaunchTrustedChromeOptions {
  profileDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  browser?: TrustedBrowserInfo | null;
  spawnFn?: typeof spawn;
  socketReuseTimeoutMs?: number;
}

export type LaunchTrustedChromeResult =
  | {
      launched: true;
      url: string;
      binary: string;
      kind: TrustedBrowserKind;
      profileDir?: string;
      reusedSocket: boolean;
      pid?: number;
    }
  | {
      launched: false;
      url: string;
      reason: "no_system_browser";
    };

const TRUSTED_BROWSER_CANDIDATES: ReadonlyArray<{
  kind: TrustedBrowserKind;
  names: readonly string[];
}> = [
  {
    kind: "chrome",
    names: [
      "google-chrome-stable",
      "/opt/google/chrome/chrome",
      "google-chrome",
    ],
  },
  { kind: "brave", names: ["brave-browser"] },
  {
    kind: "edge",
    names: ["microsoft-edge", "microsoft-edge-stable"],
  },
  { kind: "chromium", names: ["chromium", "chromium-browser"] },
  { kind: "firefox", names: ["firefox"] },
];

const TRUSTED_STRIP_ENV_KEYS = [
  "CHROME_REMOTE_DEBUGGING_PORT",
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "CAIRN_SHELL_SOCK",
  "CAIRN_BOOT_URL",
  "CAIRN_SHELL",
] as const;

function assertSafeHttpUrl(url: unknown): string {
  if (typeof url !== "string" || !url || url.startsWith("-")) {
    throw Object.assign(
      new Error("Invalid trusted Chrome URL; expected http:// or https://"),
      { code: "E_INVALID_URL" },
    );
  }
  if (/[\r\n\0]/.test(url)) {
    throw Object.assign(
      new Error("Invalid trusted Chrome URL; control characters disallowed"),
      { code: "E_INVALID_URL" },
    );
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return url;
    }
  } catch {
    // Fall through to unified E_INVALID_URL rejection.
  }
  throw Object.assign(
    new Error("Invalid trusted Chrome URL; expected http:// or https://"),
    { code: "E_INVALID_URL" },
  );
}

function isCairnManagedBrowserBinary(binary: string): boolean {
  if (isBundledChromeBinary(binary)) return true;
  let resolved = binary;
  try {
    resolved = realpathSync(binary);
  } catch {
    // Unresolvable symlink target falls back to checking the literal path.
  }
  for (const candidate of [binary, resolved]) {
    if (isBundledChromeBinary(candidate)) return true;
    if (candidate === "/opt/cairn" || candidate.startsWith("/opt/cairn/")) {
      return true;
    }
    if (/(?:^|\/)cairn-shell\/(?:dist|app)\//i.test(candidate)) {
      return true;
    }
    if (
      /^(?:cairn|cairn-shell|electron)(?:\.exe)?$/i.test(basename(candidate))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strip Cairn declutter placeholders and runtime injection vars before
 * spawning a user-facing Trusted Chrome instance.
 */
export function trustedChromeSpawnEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  if (next.GOOGLE_API_KEY === "no") delete next.GOOGLE_API_KEY;
  if (next.GOOGLE_DEFAULT_CLIENT_ID === "no")
    delete next.GOOGLE_DEFAULT_CLIENT_ID;
  if (next.GOOGLE_DEFAULT_CLIENT_SECRET === "no")
    delete next.GOOGLE_DEFAULT_CLIENT_SECRET;
  for (const key of TRUSTED_STRIP_ENV_KEYS) {
    delete next[key];
  }
  return next;
}

/**
 * Initialize a clean Mode 1 Trusted Chrome profile directory without writing
 * sign-in lockout prefs (`signin.allowed: false`).
 */
export async function prepareTrustedChromeProfile(
  profileDir: string,
): Promise<void> {
  const defaultDir = join(profileDir, "Default");
  await mkdir(defaultDir, { recursive: true, mode: 0o700 });
  const firstRunPath = join(profileDir, "First Run");
  try {
    await writeFile(firstRunPath, "", { flag: "wx", mode: 0o600 });
  } catch (error: any) {
    if (error?.code !== "EEXIST") throw error;
  }
  const prefsPath = join(defaultDir, "Preferences");
  try {
    await writeFile(
      prefsPath,
      JSON.stringify({ browser: { has_seen_welcome_page: true } }, null, 2) +
        "\n",
      { flag: "wx", mode: 0o600 },
    );
  } catch (error: any) {
    if (error?.code !== "EEXIST") throw error;
  }
}

/**
 * Build minimal Three-Zero CLI arguments for a Trusted Chrome or Firefox launch.
 */
export function trustedChromeArguments(
  profileDir: string,
  url: string,
  browserKind: TrustedBrowserKind = "chrome",
): string[] {
  const safeUrl = assertSafeHttpUrl(url);
  if (browserKind === "firefox") {
    return [safeUrl];
  }
  return [`--user-data-dir=${profileDir}`, "--class=CairnTrusted", safeUrl];
}

/**
 * Discover an installed system browser for Trusted Chrome Space while skipping
 * Cairn-managed binaries to prevent self-launch loops.
 */
export function discoverTrustedSystemBrowser(
  options: {
    env?: NodeJS.ProcessEnv;
    resolveExec?: (value: string, env: NodeJS.ProcessEnv) => string | undefined;
    isManaged?: (binary: string) => boolean;
  } = {},
): TrustedBrowserInfo | null {
  const env = options.env ?? process.env;
  const resolveFn = options.resolveExec ?? resolveExecutable;
  const isManaged = options.isManaged ?? isCairnManagedBrowserBinary;
  for (const candidate of TRUSTED_BROWSER_CANDIDATES) {
    for (const name of candidate.names) {
      const resolved = resolveFn(name, env);
      if (!resolved || isManaged(resolved)) continue;
      return { binary: resolved, kind: candidate.kind };
    }
  }
  return null;
}

/**
 * Launch a URL in a clean Trusted Chrome Space (or Firefox fallback), reusing
 * an active Chromium `SingletonSocket` when available.
 */
export async function launchTrustedChrome(
  url: string,
  options: LaunchTrustedChromeOptions = {},
): Promise<LaunchTrustedChromeResult> {
  const safeUrl = assertSafeHttpUrl(url);
  const env = options.env ?? process.env;
  const browser =
    options.browser !== undefined
      ? options.browser
      : discoverTrustedSystemBrowser({ env });
  if (!browser) {
    return { launched: false, url: safeUrl, reason: "no_system_browser" };
  }

  let profileDir: string | undefined;
  if (browser.kind !== "firefox") {
    profileDir =
      options.profileDir ??
      resolveTrustedChromeProfileDir("dedicated", undefined, options.homeDir);
    await prepareTrustedChromeProfile(profileDir);
    const reused = await openChromeAppSocket(
      profileDir,
      browser.binary,
      safeUrl,
      options.socketReuseTimeoutMs ?? 500,
      { className: "CairnTrusted", appMode: false },
    );
    if (reused) {
      return {
        launched: true,
        url: safeUrl,
        binary: browser.binary,
        kind: browser.kind,
        profileDir,
        reusedSocket: true,
      };
    }
  }

  const args = trustedChromeArguments(profileDir ?? "", safeUrl, browser.kind);
  const spawnEnv = trustedChromeSpawnEnv(env);
  const spawnFn = options.spawnFn ?? spawn;
  const child = spawnFn(browser.binary, args, {
    detached: true,
    stdio: "ignore",
    env: spawnEnv,
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();

  return {
    launched: true,
    url: safeUrl,
    binary: browser.binary,
    kind: browser.kind,
    ...(profileDir ? { profileDir } : {}),
    reusedSocket: false,
    pid: child.pid,
  };
}
