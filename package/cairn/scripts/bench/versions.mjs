import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  arch as osArch,
  cpus,
  machine,
  release,
  totalmem,
  type as osType,
} from "node:os";
import { findChrome } from "../../dist/src/linux/launcher.js";

/**
 * Probe OS distro string without exposing host paths.
 */
function probeOsDistro() {
  try {
    const raw = readFileSync("/etc/os-release", "utf8");
    const match = raw.match(/^PRETTY_NAME=(?:"([^"]+)"|([^\n]+))/m);
    if (match) {
      return (match[1] ?? match[2]).trim();
    }
  } catch {
    // Non-Linux or restricted hosts fall back to os.type() + os.release().
  }
  return `${osType()} ${release()}`;
}

/**
 * Probe host GNU libc version when available (Linux hosts).
 */
function probeGlibcVersion() {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    const out = execFileSync("ldd", ["--version"], {
      encoding: "utf8",
      timeout: 3000,
    });
    const firstLine = out.split(/\r?\n/, 1)[0] ?? "";
    const match = firstLine.match(/(\d+\.\d+)(?:\s*)$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Probe physical CPU core count when `lscpu` is available.
 */
function probePhysicalCores() {
  try {
    const out = execFileSync("lscpu", [], {
      encoding: "utf8",
      timeout: 3000,
    });
    const coresPerSocket = Number(
      out.match(/Core\(s\) per socket:\s*(\d+)/i)?.[1] ?? 0,
    );
    const sockets = Number(out.match(/Socket\(s\):\s*(\d+)/i)?.[1] ?? 1);
    if (coresPerSocket > 0 && sockets > 0) {
      return coresPerSocket * sockets;
    }
  } catch {
    // Hosts without lscpu still report logical thread count via os.cpus().
  }
  return null;
}

/**
 * Probe GPU model, VRAM, and driver via `nvidia-smi` when present.
 */
function probeGpuSummary() {
  try {
    const out = execFileSync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"],
      {
        encoding: "utf8",
        timeout: 3000,
      },
    ).trim();
    if (!out) {
      return null;
    }
    const firstGpu = out.split(/\r?\n/, 1)[0] ?? "";
    const parts = firstGpu.split(",").map((p) => p.trim());
    if (parts.length >= 3 && parts[0]) {
      return `${parts[0]} (${parts[1]}, driver ${parts[2]})`;
    }
    return firstGpu || null;
  } catch {
    return null;
  }
}

/**
 * Collect sanitized host hardware and operating system metadata for benchmarks.
 */
export function probeHardwareAndSystemEnv() {
  const cpuList = cpus();
  const cpuModel = cpuList?.[0]?.model?.replace(/\s+/g, " ").trim() || null;
  const cpuThreads =
    Array.isArray(cpuList) && cpuList.length > 0 ? cpuList.length : null;
  const ramGb = Math.round((totalmem() / 1024 ** 3) * 10) / 10;

  return {
    osDistro: probeOsDistro(),
    kernel: `${osType()} ${release()}`,
    arch: `${osArch()} (${typeof machine === "function" ? machine() : osArch()})`,
    glibc: probeGlibcVersion(),
    cpuModel,
    cpuCores: probePhysicalCores(),
    cpuThreads,
    ramGb,
    gpu: probeGpuSummary(),
  };
}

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
  lightpandaVersion = null,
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
    lightpanda: lightpandaVersion ?? null,
    llmModel: llmModel ?? null,
    system: probeHardwareAndSystemEnv(),
  };
}
