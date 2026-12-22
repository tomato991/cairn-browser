// `ego-browser doctor`: read-only environment diagnostics. A short headless
// Chrome probe checks --remote-debugging-pipe but never starts the long-lived
// host or opens a network connection beyond local TCP probes.

import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  statSync,
} from "node:fs";
import { access, mkdtemp, rm, stat, statfs } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { LinuxBridge } from "./bridge.js";
import {
  chromeArguments,
  classifyChromeBinary,
  detectGtkFlag,
  findBundledChrome,
  findCairnChromium,
  findChrome,
  findNativeShell,
  isBundledChromeBinary,
  proxyCandidates,
  resolveHeadless,
  type NativeShellPaths,
} from "./launcher.js";
import { themeDirectory, themeEnabled } from "./assets.js";
import { hostDirectory } from "./client.js";
import { HOST_VERSION } from "./host-version.js";
import { linuxHostStatus } from "./index.js";
import { runMcpServer } from "../mcp/server.js";
import { CAIRN_VERSION } from "../version.js";
import { RemoteCdpEngine } from "../engine/remote-cdp-engine.js";
import { discoverJsonEndpoint } from "../engine/ws-lite.js";
import { EXTERNAL_PROC_PROTOCOL } from "../engine/external-proc-engine.js";
import {
  evaluateEscalationSignals,
  FastHttpDomEngine,
} from "../engine/fast-http-engine.js";
import {
  compareChromeVersion,
  describeChromeSupport,
  formatChromeVersion,
  parseChromeVersion,
  type ChromeVersion,
} from "./chrome-version.js";

export type DoctorStatus = "ok" | "warn" | "fail";
export type DoctorShellMode = "native" | "chrome";
export type ShellRuntimeResolution = {
  mode: DoctorShellMode;
  detected: boolean;
  shell: NativeShellPaths | null;
  explicit?: string;
  gtkFlag: string;
};
export type DoctorCheck = {
  name: string;
  status: DoctorStatus;
  detail: string;
};
export type DoctorSummary = {
  ok: number;
  warn: number;
  fail: number;
};
export type DoctorReport = {
  version: string;
  hostProtocol: string;
  status: DoctorStatus;
  strict: boolean;
  shellMode: DoctorShellMode;
  summary: DoctorSummary;
  checks: DoctorCheck[];
};

export type HostStatusResult = {
  running: boolean;
  instanceId?: string;
  hostVersion?: string;
  chromeVersion?: string;
  ownedProcess?: boolean;
};

export type DoctorDependencies = {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion: string;
  findChrome: () => string | undefined;
  findBundledChrome?: () => string | undefined;
  findCairnChromium?: () => string | undefined;
  findNativeShell?: () => NativeShellPaths | null;
  chromeVersionText: (binary: string) => string | null;
  themeDir: () => string | undefined;
  probePipe: (binary: string) => Promise<{ ok: boolean; detail: string }>;
  hostStatus: () => Promise<HostStatusResult>;
  stateDir: string;
  mcpAvailable: () => boolean;
  diskFree: () => Promise<number | null>;
  proxyProbe: (targets: string[]) => Promise<string | null>;
  workerSpaBundlePaths: () => string[];
  binaryVersionText: (binary: string) => string | null;
};

type WriteSink = { write(chunk: string): unknown };

const ENGINE_PROBE_TIMEOUT_MS = 1_500;

export function defaultWorkerSpaBundleCandidates(
  moduleUrl: string | URL = import.meta.url,
): string[] {
  return [
    fileURLToPath(new URL("./worker-spa-runtime.js", moduleUrl)),
    fileURLToPath(new URL("../../out/worker-spa-runtime.js", moduleUrl)),
  ];
}

function readEnvFirst(
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveCommandExecutable(
  commandOrPath: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const value = commandOrPath.trim();
  if (!value) return undefined;
  if (isAbsolute(value) || value.includes("/")) {
    return isExecutableFile(value) ? value : undefined;
  }
  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, value);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function parseCommandToken(commandLine: string): string {
  const trimmed = commandLine.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    return end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
  }
  return trimmed.split(/\s+/)[0] ?? "";
}

function nodeMajor(version: string): number {
  const match = /^v?(\d+)/.exec(version.trim());
  return match ? Number(match[1]) : 0;
}

function parseProxyTarget(
  value: string,
): { host: string; port: number } | null {
  let text = value.trim();
  const scheme = text.indexOf("://");
  if (scheme >= 0) text = text.slice(scheme + 3);
  text = text.replace(/^.*@/, "");
  const split = text.lastIndexOf(":");
  if (split <= 0) return null;
  const host = text.slice(0, split).replace(/^\[|\]$/g, "");
  const port = Number(text.slice(split + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
    return null;
  return { host, port };
}

function canConnect(
  host: string,
  port: number,
  timeout = 400,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function canConnectUnix(
  socketPath: string,
  timeout = ENGINE_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ path: socketPath });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function firstReachable(targets: string[]): Promise<string | null> {
  for (const candidate of targets) {
    const target = parseProxyTarget(candidate);
    if (target && (await canConnect(target.host, target.port)))
      return `${target.host}:${target.port}`;
  }
  return null;
}

function probePipe(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ ok: boolean; detail: string }> {
  return (async () => {
    const directory = await mkdtemp(join(tmpdir(), "ego-doctor-"));
    const profile = join(directory, "profile");
    const probeEnv = {
      ...env,
      EGO_CHROME_PROXY: "off",
      EGO_CHROME_ANTI_DETECT: "0",
    };
    const child = spawn(
      binary,
      chromeArguments(profile, true, probeEnv, undefined, {
        theme: false,
        platform,
      }),
      {
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      },
    );
    const bridge = new LinuxBridge(
      child.stdio[3] as Writable,
      child.stdio[4] as Readable,
      8_000,
    );
    try {
      const version = await Promise.race([
        bridge.call("Browser.getVersion"),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("pipe probe timed out after 9s")),
            9_000,
          ),
        ),
      ]);
      return {
        ok: true,
        detail: `remote-debugging-pipe answered (${
          version?.product ?? "Chrome"
        })`,
      };
    } catch (error: any) {
      return { ok: false, detail: String(error?.message ?? error) };
    } finally {
      bridge.close();
      child.kill("SIGKILL");
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  })();
}

function defaultDependencies(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): DoctorDependencies {
  const stateDir =
    env.EGO_LINUX_STATE_DIR?.trim() || hostDirectory(env, platform);
  return {
    env,
    nodeVersion: process.versions.node,
    findChrome: () => findChrome(env, { platform }),
    findBundledChrome: () => findBundledChrome(env),
    findCairnChromium: () => findCairnChromium(env, { platform }),
    chromeVersionText: (binary) => {
      try {
        return execFileSync(binary, ["--version"], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return null;
      }
    },
    themeDir: () => themeDirectory(env),
    probePipe: (binary) => probePipe(binary, env, platform),
    hostStatus: () => linuxHostStatus(),
    stateDir,
    mcpAvailable: () => typeof runMcpServer === "function",
    diskFree: async () => {
      for (const candidate of [stateDir, dirname(stateDir), homedir()]) {
        try {
          const info = await statfs(candidate);
          return Number(info.bavail) * Number(info.bsize);
        } catch {}
      }
      return null;
    },
    proxyProbe: (targets) => firstReachable(targets),
    workerSpaBundlePaths: () => defaultWorkerSpaBundleCandidates(),
    binaryVersionText: (binary) => {
      try {
        return execFileSync(binary, ["--version"], {
          encoding: "utf8",
          timeout: 2_000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return null;
      }
    },
  };
}

function checkCairnVersion(
  host: HostStatusResult,
  localChrome: ChromeVersion | null,
  env: NodeJS.ProcessEnv,
  cairnChrome: ChromeVersion | null = null,
): DoctorCheck {
  const base = `Cairn ${CAIRN_VERSION} (host protocol v${HOST_VERSION})`;
  if (!host.running) {
    return {
      name: "cairn-version",
      status: "ok",
      detail: `${base}; host not running`,
    };
  }

  const hostChromeParsed = host.chromeVersion
    ? parseChromeVersion(host.chromeVersion)
    : null;
  const borrowedDock = host.ownedProcess === false;
  if (hostChromeParsed) {
    const hostChromeSupport = describeChromeSupport(hostChromeParsed, {}, env);
    if (!hostChromeSupport.supported) {
      const hint = borrowedDock
        ? "restart or update Cairn.app"
        : "run cairn stop";
      return {
        name: "cairn-version",
        status: "fail",
        detail: `${base}: running ${borrowedDock ? "borrowed Dock Cairn Chromium" : "host Chrome"} ${host.chromeVersion} unsupported (${hostChromeSupport.reason}); ${hint}`,
      };
    }
  }

  const mismatches: string[] = [];
  const actions: string[] = [];
  if (host.hostVersion && host.hostVersion !== HOST_VERSION) {
    mismatches.push(
      `host protocol mismatch (running v${host.hostVersion}, expected v${HOST_VERSION})`,
    );
    actions.push("run cairn stop");
  }
  if (borrowedDock) {
    if (host.chromeVersion && host.chromeVersion !== "unknown") {
      if (!hostChromeParsed) {
        mismatches.push(
          `running borrowed Dock Cairn Chromium "${host.chromeVersion}" unreadable`,
        );
        actions.push("restart or update Cairn.app");
      } else if (!cairnChrome) {
        mismatches.push(
          `running borrowed Dock Cairn Chromium ${formatChromeVersion(hostChromeParsed)} has no matching Cairn.app binary on disk`,
        );
        actions.push("reinstall or restart Cairn.app");
      } else if (compareChromeVersion(hostChromeParsed, cairnChrome) !== 0) {
        mismatches.push(
          `running borrowed Dock Cairn Chromium ${formatChromeVersion(hostChromeParsed)} differs from Cairn.app ${formatChromeVersion(cairnChrome)}`,
        );
        actions.push("restart or update Cairn.app");
      }
    }
    if (mismatches.length > 0) {
      return {
        name: "cairn-version",
        status: "warn",
        detail: `${base}: ${mismatches.join("; ")}; ${[...new Set(actions)].join("; ")}`,
      };
    }
    const systemDiffNote =
      hostChromeParsed &&
      localChrome &&
      compareChromeVersion(hostChromeParsed, localChrome) !== 0
        ? ` (system Chrome ${formatChromeVersion(localChrome)} differs; Dock Cairn uses its bundled binary)`
        : "";
    const chromeNote = host.chromeVersion
      ? `, borrowed Dock Cairn Chromium ${host.chromeVersion}`
      : ", borrowed Dock Cairn";
    return {
      name: "cairn-version",
      status: "ok",
      detail: `${base}${chromeNote}${systemDiffNote}`,
    };
  }
  if (host.chromeVersion && host.chromeVersion !== "unknown") {
    if (!hostChromeParsed) {
      mismatches.push(`running host Chrome "${host.chromeVersion}" unreadable`);
    } else if (!localChrome) {
      mismatches.push(
        `running host Chrome ${formatChromeVersion(hostChromeParsed)} has no matching local Chrome`,
      );
    } else if (compareChromeVersion(hostChromeParsed, localChrome) !== 0) {
      mismatches.push(
        `running host Chrome ${formatChromeVersion(hostChromeParsed)} differs from local ${formatChromeVersion(localChrome)}`,
      );
    }
  }

  if (mismatches.length > 0) {
    return {
      name: "cairn-version",
      status: "warn",
      detail: `${base}: ${mismatches.join("; ")}; run cairn stop`,
    };
  }

  const chromeNote = host.chromeVersion
    ? `, host Chrome ${host.chromeVersion}`
    : "";
  return {
    name: "cairn-version",
    status: "ok",
    detail: `${base}${chromeNote}`,
  };
}

async function checkWorkerSpaBundle(
  candidates: string[],
): Promise<DoctorCheck> {
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.R_OK);
      const info = await stat(candidate);
      if (info.isFile() && info.size > 0) {
        return {
          name: "worker-spa-bundle",
          status: "ok",
          detail: `${candidate} (${info.size} bytes)`,
        };
      }
      errors.push(`${candidate}: empty (${info.size} bytes)`);
    } catch (error: any) {
      errors.push(
        `${candidate}: ${error?.code ?? error?.message ?? "unreadable"}`,
      );
    }
  }
  return {
    name: "worker-spa-bundle",
    status: "fail",
    detail: `worker-spa-runtime.js missing or unreadable (${errors.join("; ")})`,
  };
}

async function checkRemoteCdp(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const endpoint = readEnvFirst(env, [
    "CAIRN_REMOTE_CDP_URL",
    "CAIRN_REMOTE_CDP_ENDPOINT",
    "EGO_REMOTE_CDP_URL",
    "EGO_REMOTE_CDP_ENDPOINT",
  ]);
  if (!endpoint) {
    const builtIn = typeof RemoteCdpEngine === "function";
    return {
      name: "remote-cdp",
      status: builtIn ? "ok" : "fail",
      detail: builtIn
        ? "optional; not configured (RemoteCdpEngine built-in)"
        : "RemoteCdpEngine unavailable",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return {
      name: "remote-cdp",
      status: "fail",
      detail: `invalid remote CDP URL: ${endpoint}`,
    };
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const versionUrl = parsed.pathname.endsWith("/json/version")
      ? parsed.toString()
      : new URL("/json/version", parsed).toString();
    try {
      const payload = await discoverJsonEndpoint<Record<string, unknown>>(
        versionUrl,
        ENGINE_PROBE_TIMEOUT_MS,
      );
      const browser =
        typeof payload?.Browser === "string" ? ` (${payload.Browser})` : "";
      return {
        name: "remote-cdp",
        status: "ok",
        detail: `reachable ${versionUrl}${browser}`,
      };
    } catch (error: any) {
      return {
        name: "remote-cdp",
        status: "warn",
        detail: `configured endpoint unreachable (${versionUrl}): ${error?.message ?? error}`,
      };
    }
  }

  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "wss:"
        ? 443
        : 80;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return {
        name: "remote-cdp",
        status: "fail",
        detail: `invalid remote CDP URL: ${endpoint}`,
      };
    }
    const reachable = await canConnect(host, port, ENGINE_PROBE_TIMEOUT_MS);
    return reachable
      ? {
          name: "remote-cdp",
          status: "ok",
          detail: `TCP reachable ${host}:${port} (${endpoint})`,
        }
      : {
          name: "remote-cdp",
          status: "warn",
          detail: `configured endpoint unreachable (${endpoint})`,
        };
  }

  return {
    name: "remote-cdp",
    status: "fail",
    detail: `unsupported remote CDP scheme "${parsed.protocol}" (expected http/https/ws/wss)`,
  };
}

async function checkFirefoxBiDi(
  env: NodeJS.ProcessEnv,
  readVersion: (binary: string) => string | null,
): Promise<DoctorCheck> {
  const endpoint = readEnvFirst(env, [
    "CAIRN_BIDI_ENDPOINT",
    "EGO_BIDI_ENDPOINT",
  ]);
  if (endpoint) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      return {
        name: "firefox-bidi",
        status: "warn",
        detail: `invalid BiDi endpoint URL: ${endpoint}`,
      };
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      return {
        name: "firefox-bidi",
        status: "warn",
        detail: `unsupported BiDi endpoint scheme "${parsed.protocol}": ${endpoint}`,
      };
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "wss:" || parsed.protocol === "https:"
        ? 443
        : 80;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return {
        name: "firefox-bidi",
        status: "warn",
        detail: `invalid BiDi endpoint host/port: ${endpoint}`,
      };
    }
    const reachable = await canConnect(host, port, ENGINE_PROBE_TIMEOUT_MS);
    return reachable
      ? {
          name: "firefox-bidi",
          status: "ok",
          detail: `BiDi endpoint reachable (${endpoint})`,
        }
      : {
          name: "firefox-bidi",
          status: "warn",
          detail: `configured BiDi endpoint unreachable (${endpoint})`,
        };
  }

  const explicitBin = readEnvFirst(env, [
    "CAIRN_FIREFOX_BIN",
    "EGO_FIREFOX_BIN",
  ]);
  if (explicitBin) {
    const resolved = resolveCommandExecutable(explicitBin, env);
    if (!resolved) {
      return {
        name: "firefox-bidi",
        status: "warn",
        detail: `configured Firefox binary not found or not executable: ${explicitBin}`,
      };
    }
    const version = readVersion(resolved);
    if (!version) {
      return {
        name: "firefox-bidi",
        status: "warn",
        detail: `configured Firefox binary failed --version: ${resolved}`,
      };
    }
    return {
      name: "firefox-bidi",
      status: "ok",
      detail: `${resolved} (${version})`,
    };
  }

  const detected: string[] = [];
  for (const name of ["firefox", "geckodriver"]) {
    const resolved = resolveCommandExecutable(name, env);
    if (!resolved) continue;
    const version = readVersion(resolved);
    detected.push(
      version ? `${resolved} (${version})` : `${resolved} (version unknown)`,
    );
  }
  if (detected.length > 0) {
    return {
      name: "firefox-bidi",
      status: "ok",
      detail: `optional; detected ${detected.join(", ")}`,
    };
  }
  return {
    name: "firefox-bidi",
    status: "ok",
    detail: "optional; not configured (no firefox/geckodriver on PATH)",
  };
}

async function checkExternalProc(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const cmd = readEnvFirst(env, [
    "CAIRN_EXTERNAL_PROC_CMD",
    "EGO_EXTERNAL_PROC_CMD",
  ]);
  const socketPath = readEnvFirst(env, [
    "CAIRN_EXTERNAL_PROC_SOCKET",
    "EGO_EXTERNAL_PROC_SOCKET",
  ]);

  if (!cmd && !socketPath) {
    const builtIn =
      typeof EXTERNAL_PROC_PROTOCOL === "string" &&
      EXTERNAL_PROC_PROTOCOL.length > 0;
    return {
      name: "external-proc",
      status: builtIn ? "ok" : "fail",
      detail: builtIn
        ? `optional; not configured (protocol ${EXTERNAL_PROC_PROTOCOL} built-in)`
        : "EXTERNAL_PROC_PROTOCOL unavailable",
    };
  }

  if (cmd) {
    const token = parseCommandToken(cmd);
    const resolved =
      resolveCommandExecutable(cmd, env) ??
      (token ? resolveCommandExecutable(token, env) : undefined);
    if (!resolved) {
      return {
        name: "external-proc",
        status: "warn",
        detail: `configured external-proc command not found or not executable: ${cmd}`,
      };
    }
    if (socketPath) {
      try {
        const info = await stat(socketPath);
        if (!info.isSocket()) {
          return {
            name: "external-proc",
            status: "warn",
            detail: `configured external-proc path is not a socket: ${socketPath}`,
          };
        }
        const reachable = await canConnectUnix(
          socketPath,
          ENGINE_PROBE_TIMEOUT_MS,
        );
        if (!reachable) {
          return {
            name: "external-proc",
            status: "warn",
            detail: `configured external-proc socket unreachable (${socketPath})`,
          };
        }
      } catch (error: any) {
        if (error?.code !== "ENOENT") {
          return {
            name: "external-proc",
            status: "warn",
            detail: `cannot inspect external-proc socket (${socketPath}): ${error?.message ?? error}`,
          };
        }
      }
      return {
        name: "external-proc",
        status: "ok",
        detail: `external-proc command available (${resolved}, socket ${socketPath}, protocol ${EXTERNAL_PROC_PROTOCOL})`,
      };
    }
    return {
      name: "external-proc",
      status: "ok",
      detail: `external-proc command available (${resolved}, protocol ${EXTERNAL_PROC_PROTOCOL})`,
    };
  }

  try {
    const info = await stat(socketPath!);
    if (!info.isSocket()) {
      return {
        name: "external-proc",
        status: "warn",
        detail: `configured external-proc path is not a socket: ${socketPath}`,
      };
    }
  } catch (error: any) {
    return {
      name: "external-proc",
      status: "warn",
      detail: `configured external-proc socket missing (${socketPath}): ${error?.code ?? error?.message ?? error}`,
    };
  }
  const reachable = await canConnectUnix(socketPath!, ENGINE_PROBE_TIMEOUT_MS);
  return reachable
    ? {
        name: "external-proc",
        status: "ok",
        detail: `external-proc socket reachable (${socketPath}, protocol ${EXTERNAL_PROC_PROTOCOL})`,
      }
    : {
        name: "external-proc",
        status: "warn",
        detail: `configured external-proc socket unreachable (${socketPath})`,
      };
}

function countBaselineEntries(parsed: Record<string, unknown>): number {
  const collection =
    parsed.entries ?? parsed.baselines ?? parsed.records ?? parsed.items;
  if (Array.isArray(collection)) return collection.length;
  if (collection && typeof collection === "object") {
    return Object.keys(collection).length;
  }
  return 0;
}

function checkDiffBaselineStore(
  stateDir: string,
  env: NodeJS.ProcessEnv,
): DoctorCheck {
  const disabled = env.CAIRN_PERSIST_DIFF_BASELINES?.trim() === "0";
  const storePath = join(stateDir, "diff-baselines.json");
  const quarantinePath = join(stateDir, "diff-baselines.json.quarantine");

  try {
    lstatSync(quarantinePath);
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `quarantined diff baseline store detected at ${quarantinePath}; inspect or remove it`,
    };
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      return {
        name: "diff-baseline-store",
        status: "warn",
        detail: `cannot inspect ${quarantinePath}: ${error?.message ?? error}`,
      };
    }
  }

  let info;
  try {
    info = lstatSync(storePath);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return {
        name: "diff-baseline-store",
        status: "ok",
        detail: disabled
          ? "disabled (CAIRN_PERSIST_DIFF_BASELINES=0)"
          : "persistent diff baseline store ready (no baselines written yet)",
      };
    }
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `cannot inspect ${storePath}: ${error?.message ?? error}`,
    };
  }

  if (info.isSymbolicLink()) {
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `${storePath} is a symlink; remove it for safe diff baseline persistence`,
    };
  }
  if (!info.isFile()) {
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `${storePath} is not a regular file; remove or replace it`,
    };
  }

  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) {
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `${storePath} is owned by uid ${info.uid} (expected ${uid}); fix ownership`,
    };
  }

  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `${storePath} has group/other permissions (mode ${mode.toString(8)}); run chmod 0600 ${storePath}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(storePath, "utf8"));
  } catch (error: any) {
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `${storePath} is unreadable or invalid JSON: ${error?.message ?? error}`,
    };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).schemaVersion !== 1
  ) {
    const version =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).schemaVersion
        : undefined;
    return {
      name: "diff-baseline-store",
      status: "warn",
      detail: `${storePath} has invalid schemaVersion (${String(version)}); expected 1`,
    };
  }

  const entryCount = countBaselineEntries(parsed as Record<string, unknown>);
  const suffix = disabled
    ? " (disabled via CAIRN_PERSIST_DIFF_BASELINES=0)"
    : "";
  return {
    name: "diff-baseline-store",
    status: "ok",
    detail: `${storePath} ready (${entryCount} ${entryCount === 1 ? "entry" : "entries"}, ${info.size} bytes)${suffix}`,
  };
}

function checkBotInterstitialEscalation(): DoctorCheck {
  if (
    typeof evaluateEscalationSignals !== "function" ||
    typeof FastHttpDomEngine !== "function"
  ) {
    return {
      name: "bot-interstitial-escalation",
      status: "warn",
      detail: "adaptive escalation exports unavailable",
    };
  }
  const challenge = evaluateEscalationSignals({
    url: "https://example.com/",
    status: 403,
    headers: { "cf-mitigated": "challenge" },
    html: "<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing</body></html>",
  });
  const clean = evaluateEscalationSignals({
    url: "https://example.com/",
    status: 200,
    headers: { "content-type": "text/html" },
    html: "<html><head><title>Example</title></head><body><main><p>Ready</p></main></body></html>",
  });
  if (
    !challenge.shouldEscalate ||
    challenge.reason !== "waf_challenge" ||
    clean.shouldEscalate
  ) {
    return {
      name: "bot-interstitial-escalation",
      status: "warn",
      detail: "adaptive escalation self-check failed sentinel evaluation",
    };
  }
  return {
    name: "bot-interstitial-escalation",
    status: "ok",
    detail:
      "adaptive escalation self-check ready (evaluateEscalationSignals + FastHttpDomEngine loaded)",
  };
}

export function resolveShellRuntime(
  env: NodeJS.ProcessEnv = process.env,
  findShell: () => NativeShellPaths | null = () => findNativeShell(env),
  platform: NodeJS.Platform = process.platform,
): ShellRuntimeResolution {
  const shell = findShell();
  const gtkFlag = detectGtkFlag();
  const explicit = (env.CAIRN_SHELL ?? env.EGO_SHELL)?.trim() || undefined;
  const normalizedExplicit = explicit?.toLowerCase();
  const mode: DoctorShellMode =
    normalizedExplicit === "chrome" || normalizedExplicit === "native"
      ? normalizedExplicit
      : resolveHeadless(env, platform)
        ? "chrome"
        : shell
          ? "native"
          : "chrome";
  return {
    mode,
    detected: shell !== null,
    shell,
    ...(explicit ? { explicit } : {}),
    gtkFlag,
  };
}

export function checkShellRuntime(
  env: NodeJS.ProcessEnv = process.env,
  findShell: () => NativeShellPaths | null = () => findNativeShell(env),
  platform: NodeJS.Platform = process.platform,
): DoctorCheck {
  const { mode, shell, explicit, gtkFlag } = resolveShellRuntime(
    env,
    findShell,
    platform,
  );
  if (shell) {
    return {
      name: "shell-runtime",
      status: "ok",
      detail: `cairn-shell detected (${shell.binary}, app=${shell.appDir}, mode=${mode}${explicit ? ` via CAIRN_SHELL=${explicit}` : ""}, ${gtkFlag})`,
    };
  }
  return {
    name: "shell-runtime",
    status: "ok",
    detail: `cairn-shell not detected; falling back to Chrome (mode=${mode}${explicit ? ` via CAIRN_SHELL=${explicit}` : ""}, ${gtkFlag})`,
  };
}

export async function collectDoctorChecks(
  overrides: Partial<DoctorDependencies> = {},
  env: NodeJS.ProcessEnv = overrides.env ?? process.env,
): Promise<DoctorCheck[]> {
  const platform = overrides.platform ?? process.platform;
  const deps = { ...defaultDependencies(env, platform), ...overrides, env };
  const checks: DoctorCheck[] = [];
  const push = (name: string, status: DoctorStatus, detail: string) =>
    checks.push({ name, status, detail });

  const major = nodeMajor(deps.nodeVersion);
  push(
    "node",
    major >= 22 ? "ok" : "fail",
    `Node ${deps.nodeVersion}${major >= 22 ? "" : " (22+ required)"}`,
  );

  const binary = deps.findChrome();
  let versionText: string | null = null;
  if (binary) versionText = deps.chromeVersionText(binary);
  const channel = classifyChromeBinary(binary, versionText);
  const baseChannelLabel =
    channel === "cft"
      ? "Chrome for Testing"
      : channel === "chromium"
        ? "Chromium"
        : channel === "system"
          ? "official Chrome"
          : "no binary";
  const channelLabel =
    channel !== "none" && isBundledChromeBinary(binary)
      ? `bundled ${baseChannelLabel}`
      : baseChannelLabel;
  const bundledFallback =
    binary && !isBundledChromeBinary(binary)
      ? deps.findBundledChrome
        ? deps.findBundledChrome()
        : findBundledChrome(deps.env)
      : undefined;
  const bundledSuffix = bundledFallback ? ", bundled fallback available" : "";
  push(
    "chrome-binary",
    binary ? "ok" : "fail",
    binary
      ? `${binary} (${versionText ?? "version unknown"}, ${channelLabel}${bundledSuffix})`
      : "Chrome/Chromium not found; set CAIRN_CHROME_BIN or EGO_CHROME_BIN",
  );

  const parsed = parseChromeVersion(versionText);
  const support = describeChromeSupport(parsed, {}, deps.env);
  push(
    "chrome-version",
    parsed ? (support.supported ? "ok" : "fail") : binary ? "warn" : "fail",
    parsed
      ? `${versionText} — ${support.reason}`
      : binary
        ? "could not read the Chrome version"
        : "no Chrome binary",
  );

  const themeDir = deps.themeDir();
  if (!themeEnabled(deps.env))
    push("theme", "ok", "theme disabled (CAIRN_CHROME_THEME=0)");
  else if (!themeDir) push("theme", "warn", "theme extension assets not found");
  else if (channel === "cft" || channel === "chromium")
    push("theme", "ok", `theme extension will load (${themeDir})`);
  else if (!binary)
    push("theme", "warn", "theme extension needs a Chrome binary");
  else if (channel === "system" && parsed && parsed.major >= 137)
    push(
      "theme",
      "ok",
      `theme extension will load via CDP Extensions.loadUnpacked (${themeDir})`,
    );
  else push("theme", "ok", `theme extension will load (${themeDir})`);

  if (binary) {
    const pipe = await deps.probePipe(binary);
    push("debugging-pipe", pipe.ok ? "ok" : "warn", pipe.detail);
  } else {
    push("debugging-pipe", "warn", "skipped: no Chrome binary");
  }

  if (deps.env.EGO_LINUX_HEADLESS === "1")
    push("display", "ok", "headless (EGO_LINUX_HEADLESS=1)");
  else if (platform === "darwin")
    push(
      "display",
      "ok",
      resolveHeadless(env, platform)
        ? "headless (CAIRN_HEADLESS=1)"
        : "macOS desktop (Quartz/Aqua)",
    );
  else if (deps.env.WAYLAND_DISPLAY)
    push("display", "ok", `wayland (${deps.env.WAYLAND_DISPLAY})`);
  else if (deps.env.DISPLAY) push("display", "ok", `x11 (${deps.env.DISPLAY})`);
  else
    push(
      "display",
      "warn",
      "no DISPLAY or WAYLAND_DISPLAY; headless mode only",
    );

  const explicitProxy = deps.env.EGO_CHROME_PROXY?.trim();
  if (explicitProxy === "off") {
    push("proxy", "ok", "disabled (--no-proxy-server)");
  } else if (explicitProxy === "system") {
    push("proxy", "ok", "system settings");
  } else if (explicitProxy?.startsWith("pac+")) {
    push("proxy", "ok", `PAC ${explicitProxy.slice("pac+".length)}`);
  } else {
    const environmentProxy =
      deps.env.https_proxy ||
      deps.env.HTTPS_PROXY ||
      deps.env.http_proxy ||
      deps.env.HTTP_PROXY ||
      deps.env.all_proxy ||
      deps.env.ALL_PROXY;
    const configured =
      explicitProxy && explicitProxy !== "auto"
        ? explicitProxy
        : environmentProxy;
    const targets = configured ? [configured] : proxyCandidates(deps.env);
    const reachable = await deps.proxyProbe(targets);
    push(
      "proxy",
      reachable || targets.length === 0 ? "ok" : "warn",
      reachable
        ? `reachable ${reachable}`
        : targets.length
          ? `no candidate reachable (${targets.join(",")})`
          : "no proxy configured",
    );
  }

  try {
    const info = await stat(deps.stateDir);
    const mode = info.mode & 0o777;
    const owned = info.uid === process.getuid?.();
    push(
      "state-dir",
      mode & 0o077 ? "fail" : owned ? "ok" : "fail",
      `${deps.stateDir} mode ${mode.toString(8)}${
        owned ? "" : " (not owned by this user)"
      }`,
    );
  } catch (error: any) {
    push(
      "state-dir",
      error?.code === "ENOENT" ? "ok" : "warn",
      error?.code === "ENOENT"
        ? `${deps.stateDir} will be created with mode 0700`
        : `cannot inspect ${deps.stateDir}: ${error?.message ?? error}`,
    );
  }

  const host = await deps.hostStatus().catch((): HostStatusResult => ({
    running: false,
  }));
  const borrowedDock = host.running && host.ownedProcess === false;
  push(
    "host",
    host.running ? "ok" : "warn",
    host.running
      ? borrowedDock
        ? `host running (borrowed Dock Cairn${host.instanceId ? `, ${host.instanceId}` : ""})`
        : `Linux host running${host.instanceId ? ` (${host.instanceId})` : ""}`
      : "Linux host not running (benign before first launch; host starts automatically on demand)",
  );

  const rawIsoKey =
    deps.env.CAIRN_PROFILE_ISOLATION !== undefined
      ? "CAIRN_PROFILE_ISOLATION"
      : deps.env.EGO_PROFILE_ISOLATION !== undefined
        ? "EGO_PROFILE_ISOLATION"
        : null;
  const isoEnabled =
    !borrowedDock && rawIsoKey !== null && deps.env[rawIsoKey] === "1";
  const isoPrefix = isoEnabled
    ? `per-profile Chrome dirs enabled (${rawIsoKey}=1)`
    : borrowedDock
      ? "per-profile Chrome dirs disabled (borrowed Dock Cairn)"
      : "per-profile Chrome dirs disabled (default)";
  const isoSuffix = borrowedDock
    ? "; default taskSpace() isolation is ephemeral (use claimTaskSpace() for a user window)"
    : "; default taskSpace() isolation is ephemeral";
  push("profile-isolation", "ok", `${isoPrefix}${isoSuffix}`);

  push(
    "mcp",
    deps.mcpAvailable() ? "ok" : "fail",
    deps.mcpAvailable() ? "stdio server available" : "MCP bundle missing",
  );

  const free = await deps.diskFree();
  if (free === null) push("disk", "warn", "free space could not be determined");
  else if (free < 256 * 1024 * 1024)
    push("disk", "fail", `${(free / 1024 ** 2).toFixed(0)} MiB free (<256)`);
  else if (free < 1024 ** 3)
    push("disk", "warn", `${(free / 1024 ** 2).toFixed(0)} MiB free (<1 GiB)`);
  else push("disk", "ok", `${(free / 1024 ** 3).toFixed(1)} GiB free`);

  const cairnBinary =
    host.running && host.ownedProcess === false
      ? deps.findCairnChromium
        ? deps.findCairnChromium()
        : findCairnChromium(deps.env, { platform })
      : undefined;
  const cairnVersionParsed = cairnBinary
    ? parseChromeVersion(deps.chromeVersionText(cairnBinary))
    : null;
  checks.push(checkCairnVersion(host, parsed, deps.env, cairnVersionParsed));
  checks.push(await checkWorkerSpaBundle(deps.workerSpaBundlePaths()));
  checks.push(await checkRemoteCdp(deps.env));
  checks.push(await checkFirefoxBiDi(deps.env, deps.binaryVersionText));
  checks.push(await checkExternalProc(deps.env));
  checks.push(checkDiffBaselineStore(deps.stateDir, deps.env));
  checks.push(checkBotInterstitialEscalation());
  checks.push(
    checkShellRuntime(
      deps.env,
      deps.findNativeShell ?? (() => findNativeShell(deps.env)),
      platform,
    ),
  );

  return checks;
}

function deriveShellModeFromChecks(checks: DoctorCheck[]): DoctorShellMode {
  const shellCheck = checks.find((check) => check.name === "shell-runtime");
  const matched = shellCheck?.detail.match(/\bmode=(native|chrome)\b/);
  return matched?.[1] === "native" ? "native" : "chrome";
}

export function summarizeDoctor(
  checks: DoctorCheck[],
  {
    strict = false,
    shellMode,
  }: { strict?: boolean; shellMode?: DoctorShellMode } = {},
): DoctorReport {
  const effective = checks.map((check) =>
    strict && check.status === "warn"
      ? { ...check, status: "fail" as const }
      : check,
  );
  const summary: DoctorSummary = {
    ok: effective.filter((check) => check.status === "ok").length,
    warn: effective.filter((check) => check.status === "warn").length,
    fail: effective.filter((check) => check.status === "fail").length,
  };
  const status: DoctorStatus =
    summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "ok";
  return {
    version: CAIRN_VERSION,
    hostProtocol: HOST_VERSION,
    status,
    strict,
    shellMode: shellMode ?? deriveShellModeFromChecks(checks),
    summary,
    checks: effective,
  };
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = report.checks.map(
    (check) => `[${check.status}] ${check.name}: ${check.detail}`,
  );
  const { ok, warn, fail } = report.summary;
  lines.push(
    `doctor: ${report.status} (${ok} ok, ${warn} warn, ${fail} fail) — cairn ${report.version}, host protocol v${report.hostProtocol}`,
  );
  return `${lines.join("\n")}\n`;
}

export async function runDoctor(options: {
  json?: boolean;
  strict?: boolean;
  stdout: WriteSink;
  stderr: WriteSink;
  env?: NodeJS.ProcessEnv;
  deps?: Partial<DoctorDependencies>;
}): Promise<number> {
  const checks = await collectDoctorChecks(options.deps, options.env);
  const report = summarizeDoctor(checks, { strict: options.strict === true });
  if (options.json)
    options.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else options.stdout.write(formatDoctorText(report));
  for (const check of report.checks)
    if (check.status !== "ok")
      options.stderr.write(`${check.status}: ${check.name}: ${check.detail}\n`);
  return report.status === "fail" ? 1 : 0;
}

// Keep the exported check names stable for callers and tests.
export const DOCTOR_CHECK_NAMES = [
  "node",
  "chrome-binary",
  "chrome-version",
  "theme",
  "debugging-pipe",
  "display",
  "proxy",
  "state-dir",
  "host",
  "profile-isolation",
  "mcp",
  "disk",
  "cairn-version",
  "worker-spa-bundle",
  "remote-cdp",
  "firefox-bidi",
  "external-proc",
  "diff-baseline-store",
  "bot-interstitial-escalation",
  "shell-runtime",
] as const;
