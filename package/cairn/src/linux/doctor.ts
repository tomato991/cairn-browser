// `ego-browser doctor`: read-only environment diagnostics. A short headless
// Chrome probe checks --remote-debugging-pipe but never starts the long-lived
// host or opens a network connection beyond local TCP probes.

import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, stat, statfs } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { LinuxBridge } from "./bridge.js";
import {
  chromeArguments,
  classifyChromeBinary,
  findChrome,
  proxyCandidates,
} from "./launcher.js";
import { themeDirectory, themeEnabled } from "./assets.js";
import { hostDirectory } from "./client.js";
import { linuxHostStatus } from "./index.js";
import { runMcpServer } from "../mcp/server.js";
import { describeChromeSupport, parseChromeVersion } from "./chrome-version.js";

export type DoctorStatus = "ok" | "warn" | "fail";
export type DoctorCheck = {
  name: string;
  status: DoctorStatus;
  detail: string;
};
export type DoctorReport = { status: DoctorStatus; checks: DoctorCheck[] };

export type DoctorDependencies = {
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  findChrome: () => string | undefined;
  chromeVersionText: (binary: string) => string | null;
  themeDir: () => string | undefined;
  probePipe: (binary: string) => Promise<{ ok: boolean; detail: string }>;
  hostStatus: () => Promise<{ running: boolean; instanceId?: string }>;
  stateDir: string;
  mcpAvailable: () => boolean;
  diskFree: () => Promise<number | null>;
  proxyProbe: (targets: string[]) => Promise<string | null>;
};

type WriteSink = { write(chunk: string): unknown };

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
      chromeArguments(profile, true, probeEnv, undefined, { theme: false }),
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

function defaultDependencies(env: NodeJS.ProcessEnv): DoctorDependencies {
  const stateDir = env.EGO_LINUX_STATE_DIR?.trim() || hostDirectory(env);
  return {
    env,
    nodeVersion: process.versions.node,
    findChrome: () => findChrome(env),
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
    probePipe: (binary) => probePipe(binary, env),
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
  };
}

export async function collectDoctorChecks(
  overrides: Partial<DoctorDependencies> = {},
  env: NodeJS.ProcessEnv = overrides.env ?? process.env,
): Promise<DoctorCheck[]> {
  const deps = { ...defaultDependencies(env), ...overrides, env };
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
  const channelLabel =
    channel === "cft"
      ? "Chrome for Testing"
      : channel === "chromium"
        ? "Chromium"
        : channel === "system"
          ? "official Chrome"
          : "no binary";
  push(
    "chrome-binary",
    binary ? "ok" : "fail",
    binary
      ? `${binary} (${versionText ?? "version unknown"}, ${channelLabel})`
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
  else if (parsed && parsed.major >= 137)
    push(
      "theme",
      "warn",
      "official Chrome ignores --load-extension; use Chrome for Testing or load the theme manually",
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

  const host = await deps
    .hostStatus()
    .catch((): { running: boolean; instanceId?: string } => ({
      running: false,
    }));
  push(
    "host",
    host.running ? "ok" : "warn",
    host.running
      ? `Linux host running${host.instanceId ? ` (${host.instanceId})` : ""}`
      : "Linux host not running (starts on demand)",
  );

  push(
    "profile-isolation",
    "ok",
    deps.env.EGO_PROFILE_ISOLATION === "1"
      ? "enabled (EGO_PROFILE_ISOLATION=1)"
      : "disabled (default)",
  );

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

  return checks;
}

export function summarizeDoctor(
  checks: DoctorCheck[],
  { strict = false }: { strict?: boolean } = {},
): DoctorReport {
  const effective = checks.map((check) =>
    strict && check.status === "warn"
      ? { ...check, status: "fail" as const }
      : check,
  );
  const status = effective.some((check) => check.status === "fail")
    ? "fail"
    : effective.some((check) => check.status === "warn")
      ? "warn"
      : "ok";
  return { status, checks: effective };
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = report.checks.map(
    (check) => `[${check.status}] ${check.name}: ${check.detail}`,
  );
  const counts = {
    ok: report.checks.filter((check) => check.status === "ok").length,
    warn: report.checks.filter((check) => check.status === "warn").length,
    fail: report.checks.filter((check) => check.status === "fail").length,
  };
  lines.push(
    `doctor: ${report.status} (${counts.ok} ok, ${counts.warn} warn, ${counts.fail} fail)`,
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
] as const;
