#!/usr/bin/env node
// Read-only diagnostics. Does not start or attach to any browser.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CAIRN_VERSION } from "../dist/src/version.js";
import { HOST_VERSION } from "../dist/src/linux/host-version.js";
import {
  collectDoctorChecks,
  summarizeDoctor,
} from "../dist/src/linux/doctor.js";
import {
  classifyChromeBinary,
  findChrome,
} from "../dist/src/linux/launcher.js";

export async function report({ strict = false, env = process.env, deps } = {}) {
  const binary = findChrome(env);
  let version = "";
  if (binary) {
    try {
      version = execFileSync(binary, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {}
  }
  const channel = classifyChromeBinary(binary, version);
  const checks = await collectDoctorChecks(deps, env);
  const doctorReport = summarizeDoctor(checks, { strict });
  const checkOf = (name) =>
    doctorReport.checks.find((item) => item.name === name);
  const hostBundle = existsSync(
    new URL("../dist/out/host.js", import.meta.url),
  );
  const workerSpaBundle = existsSync(
    new URL("../dist/out/worker-spa-runtime.js", import.meta.url),
  );
  return {
    cairnVersion: CAIRN_VERSION,
    hostProtocol: HOST_VERSION,
    version: doctorReport.version,
    status: doctorReport.status,
    strict: doctorReport.strict,
    summary: doctorReport.summary,
    node: process.version,
    platform: process.platform,
    chrome: {
      binary: binary ?? null,
      version,
      channel,
      cft: channel === "cft",
      available: Boolean(version),
    },
    transport:
      "owned Chrome process via remote-debugging-pipe (no TCP attachment)",
    sandbox: "enabled; startup fails if the OS cannot provide it",
    display: env.WAYLAND_DISPLAY
      ? "wayland"
      : env.DISPLAY
        ? "x11"
        : "none (headless)",
    hostBundle,
    workerSpaBundle,
    engines: {
      fastHttp: { status: "ok", builtIn: true },
      workerSpa: {
        status: checkOf("worker-spa-bundle")?.status ?? "fail",
        bundle: workerSpaBundle,
        detail: checkOf("worker-spa-bundle")?.detail ?? "",
      },
      chromeCdp: {
        status: checkOf("chrome-version")?.status ?? "fail",
        available: Boolean(version),
        detail: checkOf("chrome-version")?.detail ?? "",
      },
      remoteCdp: {
        status: checkOf("remote-cdp")?.status ?? "ok",
        detail: checkOf("remote-cdp")?.detail ?? "",
      },
      firefoxBiDi: {
        status: checkOf("firefox-bidi")?.status ?? "ok",
        detail: checkOf("firefox-bidi")?.detail ?? "",
      },
      externalProc: {
        status: checkOf("external-proc")?.status ?? "ok",
        detail: checkOf("external-proc")?.detail ?? "",
      },
    },
    checks: doctorReport.checks,
  };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--json" && arg !== "--strict");
  if (unknown.length > 0) {
    console.error(`Usage: doctor-linux.mjs [--json] [--strict]`);
    process.exitCode = 2;
  } else {
    const strict = args.includes("--strict");
    const value = await report({ strict });
    console.log(JSON.stringify(value, null, 2));
    process.exitCode =
      value.status !== "fail" &&
      value.chrome.available &&
      value.hostBundle &&
      value.workerSpaBundle
        ? 0
        : 1;
  }
}
