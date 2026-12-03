import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  collectDoctorChecks,
  DOCTOR_CHECK_NAMES,
  runDoctor,
  summarizeDoctor,
} from "../../dist/src/linux/doctor.js";

const sink = () => {
  let text = "";
  return {
    write(chunk) {
      text += chunk;
      return true;
    },
    get text() {
      return text;
    },
  };
};

async function makeDeps(overrides = {}, env = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "doctor-test-"));
  const deps = {
    env,
    nodeVersion: "22.1.0",
    findChrome: () =>
      "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
    chromeVersionText: () => "Google Chrome for Testing 152.0.7977.75",
    themeDir: () =>
      "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/assets/chrome-theme",
    probePipe: async () => ({ ok: true, detail: "pipe ok" }),
    hostStatus: async () => ({ running: true, instanceId: "host-1" }),
    stateDir,
    mcpAvailable: () => true,
    diskFree: async () => 10 * 1024 ** 3,
    proxyProbe: async () => "127.0.0.1:7890",
    ...overrides,
  };
  return {
    deps,
    stateDir,
    cleanup: () => rm(stateDir, { recursive: true, force: true }),
  };
}

async function collect(overrides, env) {
  const made = await makeDeps(overrides, env);
  try {
    return await collectDoctorChecks(made.deps, env);
  } finally {
    await made.cleanup();
  }
}

test("all checks pass with a supported Chrome", async () => {
  const checks = await collect({}, { EGO_CHROME_PROXY: "auto", DISPLAY: ":1" });
  assert.deepEqual(
    checks.map((check) => check.name),
    [...DOCTOR_CHECK_NAMES],
  );
  assert.deepEqual(
    checks.map((check) => check.status),
    Array.from({ length: checks.length }, () => "ok"),
  );
  assert.equal(summarizeDoctor(checks).status, "ok");
});

test("warnings exit 0 while failures exit 1", async () => {
  const warnChecks = await collect(
    {
      hostStatus: async () => ({ running: false }),
      proxyProbe: async () => null,
    },
    { EGO_CHROME_PROXY: "auto" },
  );
  const warnReport = summarizeDoctor(warnChecks);
  assert.equal(warnReport.status, "warn");
  assert.equal(
    warnChecks.find((check) => check.name === "proxy").status,
    "warn",
  );

  const failChecks = await collect({
    nodeVersion: "20.0.0",
    findChrome: () => undefined,
    chromeVersionText: () => null,
  });
  assert.equal(summarizeDoctor(failChecks).status, "fail");
  assert.equal(
    failChecks.find((check) => check.name === "node").status,
    "fail",
  );
  assert.equal(
    failChecks.find((check) => check.name === "chrome-binary").status,
    "fail",
  );
});

test("an out-of-range Chrome version fails the check", async () => {
  const checks = await collect({}, { EGO_CHROME_MAX_VERSION: "150" });
  const version = checks.find((check) => check.name === "chrome-version");
  assert.equal(version.status, "fail");
  assert.match(version.detail, /newer than the tested maximum 150/);
  assert.equal(summarizeDoctor(checks).status, "fail");
});

test("--strict escalates warnings to failures", async () => {
  const checks = await collect(
    { hostStatus: async () => ({ running: false }) },
    {},
  );
  assert.equal(summarizeDoctor(checks).status, "warn");
  assert.equal(summarizeDoctor(checks, { strict: true }).status, "fail");
});

test("runDoctor writes JSON only to stdout and exits 1 on failure", async () => {
  const made = await makeDeps();
  const stdout = sink();
  const stderr = sink();
  try {
    const code = await runDoctor({
      json: true,
      stdout,
      stderr,
      deps: made.deps,
      env: { DISPLAY: ":1" },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.text);
    assert.equal(parsed.status, "ok");
    assert.equal(parsed.checks.length, DOCTOR_CHECK_NAMES.length);
    assert.equal(stderr.text, "");

    const failing = sink();
    const failingCode = await runDoctor({
      json: true,
      stdout: failing,
      stderr: sink(),
      deps: { ...made.deps, nodeVersion: "18.0.0" },
      env: {},
    });
    assert.equal(failingCode, 1);
    assert.equal(JSON.parse(failing.text).status, "fail");
  } finally {
    await made.cleanup();
  }
});

test("theme check loads with CfT and warns for official Chrome", async () => {
  const cft = await collect({}, { DISPLAY: ":1" });
  const theme = cft.find((check) => check.name === "theme");
  assert.equal(theme.status, "ok");
  assert.match(theme.detail, /theme extension will load/);
  const binary = cft.find((check) => check.name === "chrome-binary");
  assert.match(binary.detail, /Chrome for Testing/);
  assert.match(binary.detail, /152\.0\.7977\.75/);

  const official = await collect(
    {
      findChrome: () => "/usr/bin/google-chrome",
      chromeVersionText: () => "Google Chrome 158.0.8127.36",
    },
    { DISPLAY: ":1" },
  );
  const warn = official.find((check) => check.name === "theme");
  assert.equal(warn.status, "warn");
  assert.match(warn.detail, /official Chrome ignores --load-extension/);
  assert.match(
    official.find((check) => check.name === "chrome-binary").detail,
    /official Chrome/,
  );
});

test("theme check honors CAIRN_CHROME_THEME=0 and missing assets", async () => {
  const disabled = await collect({}, { CAIRN_CHROME_THEME: "0" });
  const disabledTheme = disabled.find((check) => check.name === "theme");
  assert.equal(disabledTheme.status, "ok");
  assert.match(disabledTheme.detail, /theme disabled/);

  const missing = await collect({ themeDir: () => undefined }, {});
  const missingTheme = missing.find((check) => check.name === "theme");
  assert.equal(missingTheme.status, "warn");
  assert.match(missingTheme.detail, /not found/);
});
