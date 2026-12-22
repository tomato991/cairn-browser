import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAIRN_VERSION } from "../../dist/src/version.js";
import { HOST_VERSION } from "../../dist/src/linux/host-version.js";
import {
  collectDoctorChecks,
  defaultWorkerSpaBundleCandidates,
  DOCTOR_CHECK_NAMES,
  resolveShellRuntime,
  runDoctor,
  summarizeDoctor,
} from "../../dist/src/linux/doctor.js";
import { report as linuxDoctorScriptReport } from "../../scripts/doctor-linux.mjs";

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
    findBundledChrome: () => undefined,
    findNativeShell: () => null,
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

test("doctor distinguishes Quartz from Linux displays and explicit headless mode", async () => {
  const display = async (platform, env = {}) =>
    (await collect({ platform }, env)).find(
      (check) => check.name === "display",
    );
  assert.deepEqual(await display("darwin"), {
    name: "display",
    status: "ok",
    detail: "macOS desktop (Quartz/Aqua)",
  });
  for (const key of ["CAIRN_HEADLESS", "EGO_LINUX_HEADLESS"]) {
    const check = await display("darwin", { [key]: "1" });
    assert.equal(check.status, "ok");
    assert.match(check.detail, /^headless/);
  }
  assert.deepEqual(await display("linux"), {
    name: "display",
    status: "warn",
    detail: "no DISPLAY or WAYLAND_DISPLAY; headless mode only",
  });
  assert.equal((await display("linux", { DISPLAY: ":1" })).detail, "x11 (:1)");
  assert.equal(
    (await display("linux", { WAYLAND_DISPLAY: "w0" })).detail,
    "wayland (w0)",
  );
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

test("theme check loads via CDP on official Chrome >= 137 and bundled fallback is reported when present", async () => {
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
      findBundledChrome: () => "/opt/cairn/chrome/chrome",
      chromeVersionText: () => "Google Chrome 158.0.8127.36",
    },
    { EGO_CHROME_PROXY: "auto", DISPLAY: ":1" },
  );
  const officialTheme = official.find((check) => check.name === "theme");
  assert.equal(officialTheme.status, "ok");
  assert.match(
    officialTheme.detail,
    /theme extension will load via CDP Extensions\.loadUnpacked/,
  );
  assert.deepEqual(summarizeDoctor(official, { strict: true }).summary, {
    ok: 20,
    warn: 0,
    fail: 0,
  });
  const officialBinary = official.find(
    (check) => check.name === "chrome-binary",
  );
  assert.match(officialBinary.detail, /official Chrome/);
  assert.match(officialBinary.detail, /bundled fallback available/);

  const bundled = await collect(
    {
      findChrome: () => "/opt/cairn/chrome/chrome",
      findBundledChrome: () => "/opt/cairn/chrome/chrome",
      chromeVersionText: () => "Chromium 141.0.7390.37",
    },
    { DISPLAY: ":1" },
  );
  const bundledBinary = bundled.find((check) => check.name === "chrome-binary");
  assert.equal(bundledBinary.status, "ok");
  assert.match(bundledBinary.detail, /bundled Chromium/);
  assert.doesNotMatch(bundledBinary.detail, /bundled fallback available/);
  const bundledTheme = bundled.find((check) => check.name === "theme");
  assert.equal(bundledTheme.status, "ok");
  assert.match(bundledTheme.detail, /theme extension will load/);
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

async function withHttpServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withTcpServer(run) {
  const server = createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    return await run(address.port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function closedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("Phase 6 doctor exports 20 checks and structured DoctorReport metadata", async () => {
  assert.equal(DOCTOR_CHECK_NAMES.length, 20);
  for (const name of [
    "cairn-version",
    "worker-spa-bundle",
    "remote-cdp",
    "firefox-bidi",
    "external-proc",
    "diff-baseline-store",
    "bot-interstitial-escalation",
    "shell-runtime",
  ]) {
    assert.ok(DOCTOR_CHECK_NAMES.includes(name), `missing check ${name}`);
  }
  const checks = await collect({}, { EGO_CHROME_PROXY: "auto", DISPLAY: ":1" });
  const report = summarizeDoctor(checks);
  assert.equal(report.version, CAIRN_VERSION);
  assert.equal(report.hostProtocol, HOST_VERSION);
  assert.equal(report.strict, false);
  assert.equal(report.status, "ok");
  assert.deepEqual(report.summary, { ok: 20, warn: 0, fail: 0 });

  const made = await makeDeps();
  const stdout = sink();
  const stderr = sink();
  try {
    const code = await runDoctor({
      json: true,
      strict: true,
      stdout,
      stderr,
      deps: made.deps,
      env: { EGO_CHROME_PROXY: "auto", DISPLAY: ":1" },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.text);
    assert.equal(parsed.version, CAIRN_VERSION);
    assert.equal(parsed.hostProtocol, HOST_VERSION);
    assert.equal(parsed.strict, true);
    assert.deepEqual(parsed.summary, { ok: 20, warn: 0, fail: 0 });
  } finally {
    await made.cleanup();
  }
});

test("cairn-version validates CAIRN_VERSION, HOST_VERSION, and host Chrome alignment", async () => {
  const matching = await collect(
    {
      hostStatus: async () => ({
        running: true,
        instanceId: "h-1",
        hostVersion: HOST_VERSION,
        chromeVersion: "152.0.7977.75",
      }),
    },
    { DISPLAY: ":1" },
  );
  const okCheck = matching.find((c) => c.name === "cairn-version");
  assert.equal(okCheck.status, "ok");
  assert.ok(okCheck.detail.includes(CAIRN_VERSION));
  assert.ok(okCheck.detail.includes(`v${HOST_VERSION}`));

  const protoMismatch = await collect(
    {
      hostStatus: async () => ({
        running: true,
        instanceId: "h-2",
        hostVersion: "0",
        chromeVersion: "152.0.7977.75",
      }),
    },
    { DISPLAY: ":1" },
  );
  const protoWarn = protoMismatch.find((c) => c.name === "cairn-version");
  assert.equal(protoWarn.status, "warn");
  assert.match(protoWarn.detail, /cairn stop/);

  const chromeMismatch = await collect(
    {
      hostStatus: async () => ({
        running: true,
        instanceId: "h-3",
        hostVersion: HOST_VERSION,
        chromeVersion: "158.0.8127.36",
      }),
    },
    { DISPLAY: ":1" },
  );
  const chromeWarn = chromeMismatch.find((c) => c.name === "cairn-version");
  assert.equal(chromeWarn.status, "warn");
  assert.match(chromeWarn.detail, /cairn stop/);

  const outOfRange = await collect(
    {
      hostStatus: async () => ({
        running: true,
        instanceId: "h-4",
        hostVersion: HOST_VERSION,
        chromeVersion: "130.0.0.0",
      }),
    },
    { DISPLAY: ":1" },
  );
  const outFail = outOfRange.find((c) => c.name === "cairn-version");
  assert.equal(outFail.status, "fail");
});

test("worker-spa-bundle fails when missing or empty and resolves both layouts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doctor-bundle-"));
  try {
    const missingChecks = await collect(
      { workerSpaBundlePaths: () => [join(dir, "missing.js")] },
      { DISPLAY: ":1" },
    );
    assert.equal(
      missingChecks.find((c) => c.name === "worker-spa-bundle").status,
      "fail",
    );

    const emptyFile = join(dir, "empty.js");
    await writeFile(emptyFile, "");
    const emptyChecks = await collect(
      { workerSpaBundlePaths: () => [emptyFile] },
      { DISPLAY: ":1" },
    );
    const emptyCheck = emptyChecks.find((c) => c.name === "worker-spa-bundle");
    assert.equal(emptyCheck.status, "fail");
    assert.match(emptyCheck.detail, /empty/);

    const bundledCandidates = defaultWorkerSpaBundleCandidates(
      "file:///opt/cairn/lib/out/index.js",
    );
    assert.deepEqual(bundledCandidates, [
      "/opt/cairn/lib/out/worker-spa-runtime.js",
      "/opt/cairn/out/worker-spa-runtime.js",
    ]);
    const builtCandidates = defaultWorkerSpaBundleCandidates(
      "file:///repo/dist/src/linux/doctor.js",
    );
    assert.deepEqual(builtCandidates, [
      "/repo/dist/src/linux/worker-spa-runtime.js",
      "/repo/dist/out/worker-spa-runtime.js",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote-cdp probes HTTP /json/version, WS TCP, invalid schemes, and unreachable hosts", async () => {
  const defaultChecks = await collect({}, { DISPLAY: ":1" });
  const defaultRemote = defaultChecks.find((c) => c.name === "remote-cdp");
  assert.equal(defaultRemote.status, "ok");
  assert.match(defaultRemote.detail, /RemoteCdpEngine/);

  const badScheme = await collect(
    {},
    { DISPLAY: ":1", CAIRN_REMOTE_CDP_URL: "ftp://127.0.0.1:9222" },
  );
  assert.equal(badScheme.find((c) => c.name === "remote-cdp").status, "fail");

  const badUrl = await collect(
    {},
    { DISPLAY: ":1", CAIRN_REMOTE_CDP_URL: "not-a-valid-url" },
  );
  assert.equal(badUrl.find((c) => c.name === "remote-cdp").status, "fail");

  await withHttpServer(
    (req, res) => {
      if (req.url === "/json/version") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ Browser: "Chrome/152.0.7977.75" }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const checks = await collect(
        {},
        { DISPLAY: ":1", CAIRN_REMOTE_CDP_URL: baseUrl },
      );
      const remote = checks.find((c) => c.name === "remote-cdp");
      assert.equal(remote.status, "ok");
      assert.match(remote.detail, /Chrome\/152\.0\.7977\.75/);
    },
  );

  await withTcpServer(async (port) => {
    const checks = await collect(
      {},
      {
        DISPLAY: ":1",
        CAIRN_REMOTE_CDP_URL: `ws://127.0.0.1:${port}/devtools/browser/1`,
      },
    );
    const remote = checks.find((c) => c.name === "remote-cdp");
    assert.equal(remote.status, "ok");
    assert.match(remote.detail, /TCP reachable/);
  });

  const deadPort = await closedPort();
  const unreachable = await collect(
    {},
    { DISPLAY: ":1", CAIRN_REMOTE_CDP_URL: `http://127.0.0.1:${deadPort}` },
  );
  assert.equal(unreachable.find((c) => c.name === "remote-cdp").status, "warn");
});

test("firefox-bidi passively detects PATH binary versions and checks explicit configs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doctor-bidi-"));
  try {
    const emptyPathChecks = await collect({}, { DISPLAY: ":1", PATH: dir });
    const optionalCheck = emptyPathChecks.find(
      (c) => c.name === "firefox-bidi",
    );
    assert.equal(optionalCheck.status, "ok");
    assert.match(optionalCheck.detail, /optional/);

    const fakeFirefox = join(dir, "firefox");
    await writeFile(
      fakeFirefox,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Mozilla Firefox 136.0"; exit 0; fi\nexit 1\n',
    );
    await chmod(fakeFirefox, 0o755);

    const detectedChecks = await collect({}, { DISPLAY: ":1", PATH: dir });
    const detected = detectedChecks.find((c) => c.name === "firefox-bidi");
    assert.equal(detected.status, "ok");
    assert.match(detected.detail, /Mozilla Firefox 136\.0/);

    const missingExplicit = await collect(
      {},
      { DISPLAY: ":1", CAIRN_FIREFOX_BIN: join(dir, "missing-firefox") },
    );
    assert.equal(
      missingExplicit.find((c) => c.name === "firefox-bidi").status,
      "warn",
    );

    await withTcpServer(async (port) => {
      const reachable = await collect(
        {},
        { DISPLAY: ":1", CAIRN_BIDI_ENDPOINT: `ws://127.0.0.1:${port}` },
      );
      assert.equal(
        reachable.find((c) => c.name === "firefox-bidi").status,
        "ok",
      );
    });

    const deadPort = await closedPort();
    const unreachable = await collect(
      {},
      { DISPLAY: ":1", CAIRN_BIDI_ENDPOINT: `ws://127.0.0.1:${deadPort}` },
    );
    assert.equal(
      unreachable.find((c) => c.name === "firefox-bidi").status,
      "warn",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("external-proc validates protocol, command executables, and Unix sockets", async () => {
  const defaultChecks = await collect({}, { DISPLAY: ":1" });
  const defaultExt = defaultChecks.find((c) => c.name === "external-proc");
  assert.equal(defaultExt.status, "ok");
  assert.match(defaultExt.detail, /cairn-ext-v1/);

  const dir = await mkdtemp(join(tmpdir(), "doctor-extproc-"));
  const socketPath = join(dir, "ext.sock");
  const server = createServer((socket) => socket.end());
  try {
    const exePath = join(dir, "ext-engine");
    await writeFile(exePath, "#!/bin/sh\nexit 0\n");
    await chmod(exePath, 0o755);

    const validCmd = await collect(
      {},
      { DISPLAY: ":1", CAIRN_EXTERNAL_PROC_CMD: `${exePath} --stdio` },
    );
    assert.equal(validCmd.find((c) => c.name === "external-proc").status, "ok");

    const missingCmd = await collect(
      {},
      {
        DISPLAY: ":1",
        CAIRN_EXTERNAL_PROC_CMD: join(dir, "nonexistent-engine"),
      },
    );
    assert.equal(
      missingCmd.find((c) => c.name === "external-proc").status,
      "warn",
    );

    await new Promise((resolve) => server.listen(socketPath, resolve));
    const liveSocket = await collect(
      {},
      { DISPLAY: ":1", CAIRN_EXTERNAL_PROC_SOCKET: socketPath },
    );
    assert.equal(
      liveSocket.find((c) => c.name === "external-proc").status,
      "ok",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }

  const missingSocket = await collect(
    {},
    { DISPLAY: ":1", CAIRN_EXTERNAL_PROC_SOCKET: join(dir, "missing.sock") },
  );
  assert.equal(
    missingSocket.find((c) => c.name === "external-proc").status,
    "warn",
  );
});

test("runDoctor --strict returns exit code 1 on warnings and updates summary counts", async () => {
  const made = await makeDeps({ hostStatus: async () => ({ running: false }) });
  const warnOut = sink();
  const warnErr = sink();
  const strictOut = sink();
  const strictErr = sink();
  try {
    const warnCode = await runDoctor({
      json: true,
      strict: false,
      stdout: warnOut,
      stderr: warnErr,
      deps: made.deps,
      env: { DISPLAY: ":1" },
    });
    assert.equal(warnCode, 0);
    const warnParsed = JSON.parse(warnOut.text);
    assert.equal(warnParsed.status, "warn");
    assert.deepEqual(warnParsed.summary, { ok: 19, warn: 1, fail: 0 });
    assert.match(warnErr.text, /warn: host:/);

    const strictCode = await runDoctor({
      json: true,
      strict: true,
      stdout: strictOut,
      stderr: strictErr,
      deps: made.deps,
      env: { DISPLAY: ":1" },
    });
    assert.equal(strictCode, 1);
    const strictParsed = JSON.parse(strictOut.text);
    assert.equal(strictParsed.status, "fail");
    assert.equal(strictParsed.strict, true);
    assert.deepEqual(strictParsed.summary, { ok: 19, warn: 0, fail: 1 });
    assert.match(strictErr.text, /fail: host:/);
  } finally {
    await made.cleanup();
  }
});

test("CAIRN_* and EGO_* env variables are compatible with CAIRN_* precedence", async () => {
  const deadPort = await closedPort();
  await withTcpServer(async (livePort) => {
    const egoChecks = await collect(
      {},
      {
        DISPLAY: ":1",
        EGO_REMOTE_CDP_ENDPOINT: `ws://127.0.0.1:${livePort}`,
        EGO_BIDI_ENDPOINT: `ws://127.0.0.1:${deadPort}`,
        EGO_EXTERNAL_PROC_CMD: "/nonexistent/ego-ext",
      },
    );
    assert.equal(egoChecks.find((c) => c.name === "remote-cdp").status, "ok");
    assert.equal(
      egoChecks.find((c) => c.name === "firefox-bidi").status,
      "warn",
    );
    assert.equal(
      egoChecks.find((c) => c.name === "external-proc").status,
      "warn",
    );

    const precedenceChecks = await collect(
      {},
      {
        DISPLAY: ":1",
        CAIRN_REMOTE_CDP_URL: `ws://127.0.0.1:${livePort}`,
        EGO_REMOTE_CDP_URL: `ws://127.0.0.1:${deadPort}`,
      },
    );
    assert.equal(
      precedenceChecks.find((c) => c.name === "remote-cdp").status,
      "ok",
    );
  });
});

test("scripts/doctor-linux.mjs reports cairnVersion, hostProtocol, workerSpaBundle, engines, and 20 checks", async () => {
  const made = await makeDeps();
  try {
    const value = await linuxDoctorScriptReport({
      deps: made.deps,
      env: { DISPLAY: ":1", EGO_CHROME_PROXY: "auto" },
    });
    assert.equal(value.cairnVersion, CAIRN_VERSION);
    assert.equal(value.hostProtocol, HOST_VERSION);
    assert.equal(value.workerSpaBundle, true);
    assert.equal(value.checks.length, 20);
    assert.equal(value.engines.fastHttp.builtIn, true);
    assert.equal(value.engines.workerSpa.status, "ok");
    assert.equal(value.engines.remoteCdp.status, "ok");
    assert.equal(value.engines.firefoxBiDi.status, "ok");
    assert.equal(value.engines.externalProc.status, "ok");
  } finally {
    await made.cleanup();
  }
});

test("diff-baseline-store validates absence, kill-switch, permissions, symlinks, schema, and quarantine", async () => {
  const absentChecks = await collect({}, { DISPLAY: ":1" });
  const absent = absentChecks.find((c) => c.name === "diff-baseline-store");
  assert.equal(absent.status, "ok");
  assert.match(absent.detail, /ready/);

  const disabledChecks = await collect(
    {},
    { DISPLAY: ":1", CAIRN_PERSIST_DIFF_BASELINES: "0" },
  );
  const disabled = disabledChecks.find((c) => c.name === "diff-baseline-store");
  assert.equal(disabled.status, "ok");
  assert.match(disabled.detail, /CAIRN_PERSIST_DIFF_BASELINES=0/);

  const made = await makeDeps();
  const storePath = join(made.stateDir, "diff-baselines.json");
  const quarantinePath = join(made.stateDir, "diff-baselines.json.quarantine");
  try {
    await writeFile(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          "https://example.com": { snapshotId: "s1", seq: 1 },
          "https://example.org": { snapshotId: "s2", seq: 2 },
        },
      }),
      { mode: 0o600 },
    );
    await chmod(storePath, 0o600);
    const validChecks = await collectDoctorChecks(made.deps, { DISPLAY: ":1" });
    const valid = validChecks.find((c) => c.name === "diff-baseline-store");
    assert.equal(valid.status, "ok");
    assert.match(valid.detail, /2 entries/);
    assert.match(valid.detail, /bytes/);

    await chmod(storePath, 0o644);
    const badPermsChecks = await collectDoctorChecks(made.deps, {
      DISPLAY: ":1",
    });
    const badPerms = badPermsChecks.find(
      (c) => c.name === "diff-baseline-store",
    );
    assert.equal(badPerms.status, "warn");
    assert.match(badPerms.detail, /chmod 0600/);

    await chmod(storePath, 0o600);
    await writeFile(storePath, "{not-json");
    const badJsonChecks = await collectDoctorChecks(made.deps, {
      DISPLAY: ":1",
    });
    const badJson = badJsonChecks.find((c) => c.name === "diff-baseline-store");
    assert.equal(badJson.status, "warn");
    assert.match(badJson.detail, /invalid JSON/);

    await writeFile(storePath, JSON.stringify({ schemaVersion: 2 }));
    const badSchemaChecks = await collectDoctorChecks(made.deps, {
      DISPLAY: ":1",
    });
    const badSchema = badSchemaChecks.find(
      (c) => c.name === "diff-baseline-store",
    );
    assert.equal(badSchema.status, "warn");
    assert.match(badSchema.detail, /schemaVersion/);

    await rm(storePath, { force: true });
    const targetPath = join(made.stateDir, "target.json");
    await writeFile(targetPath, JSON.stringify({ schemaVersion: 1 }), {
      mode: 0o600,
    });
    await symlink(targetPath, storePath);
    const symlinkChecks = await collectDoctorChecks(made.deps, {
      DISPLAY: ":1",
    });
    const sym = symlinkChecks.find((c) => c.name === "diff-baseline-store");
    assert.equal(sym.status, "warn");
    assert.match(sym.detail, /symlink/);

    await rm(storePath, { force: true });
    await mkdir(storePath);
    const dirChecks = await collectDoctorChecks(made.deps, { DISPLAY: ":1" });
    const nonFile = dirChecks.find((c) => c.name === "diff-baseline-store");
    assert.equal(nonFile.status, "warn");
    assert.match(nonFile.detail, /not a regular file/);

    await rm(storePath, { recursive: true, force: true });
    await writeFile(quarantinePath, "corrupt", { mode: 0o600 });
    const quarantineChecks = await collectDoctorChecks(made.deps, {
      DISPLAY: ":1",
    });
    const quarantined = quarantineChecks.find(
      (c) => c.name === "diff-baseline-store",
    );
    assert.equal(quarantined.status, "warn");
    assert.match(quarantined.detail, /quarantine/);
  } finally {
    await made.cleanup();
  }
});

test("bot-interstitial-escalation performs fast in-memory self-check", async () => {
  const checks = await collect({}, { DISPLAY: ":1" });
  const escalation = checks.find(
    (c) => c.name === "bot-interstitial-escalation",
  );
  assert.equal(escalation.status, "ok");
  assert.match(escalation.detail, /adaptive escalation self-check ready/);
});

test("shell-runtime reports native shell when detected and stays ok on Chrome fallback", async () => {
  const fallback = await collect(
    { findNativeShell: () => null },
    { DISPLAY: ":1" },
  );
  const fbCheck = fallback.find((c) => c.name === "shell-runtime");
  assert.equal(fbCheck.status, "ok");
  assert.match(fbCheck.detail, /falling back to Chrome/);
  assert.match(fbCheck.detail, /--gtk-version=[34]/);

  const detected = await collect(
    {
      findNativeShell: () => ({
        binary: "/opt/cairn/shell/electron",
        appDir: "/opt/cairn/shell/app",
      }),
    },
    { DISPLAY: ":1" },
  );
  const detCheck = detected.find((c) => c.name === "shell-runtime");
  assert.equal(detCheck.status, "ok");
  assert.match(detCheck.detail, /cairn-shell detected/);
  assert.match(detCheck.detail, /mode=native/);
});

test("doctor --json exposes top-level shellMode consistent with shell-runtime and benign host warn wording", async () => {
  const nativeShell = () => ({
    binary: "/opt/cairn/shell/electron",
    appDir: "/opt/cairn/shell/app",
  });

  const cases = [
    {
      label: "default auto-detect with native shell",
      deps: {
        findNativeShell: nativeShell,
        hostStatus: async () => ({ running: false }),
      },
      env: { DISPLAY: ":1", EGO_CHROME_PROXY: "auto" },
      expectedShellMode: "native",
    },
    {
      label: "default auto-detect without native shell",
      deps: { findNativeShell: () => null },
      env: { DISPLAY: ":1", EGO_CHROME_PROXY: "auto" },
      expectedShellMode: "chrome",
    },
    {
      label: "CAIRN_SHELL=chrome overrides detected native shell",
      deps: { findNativeShell: nativeShell },
      env: { DISPLAY: ":1", EGO_CHROME_PROXY: "auto", CAIRN_SHELL: "chrome" },
      expectedShellMode: "chrome",
    },
    {
      label: "CAIRN_SHELL=native forces native",
      deps: { findNativeShell: () => null },
      env: { DISPLAY: ":1", EGO_CHROME_PROXY: "auto", CAIRN_SHELL: "native" },
      expectedShellMode: "native",
    },
    {
      label: "Linux auto-headless forces chrome",
      deps: { findNativeShell: nativeShell, platform: "linux" },
      env: { EGO_CHROME_PROXY: "auto" },
      expectedShellMode: "chrome",
    },
    {
      label: "macOS without X11 stays headed",
      deps: { findNativeShell: nativeShell, platform: "darwin" },
      env: { EGO_CHROME_PROXY: "auto" },
      expectedShellMode: "native",
    },
  ];

  for (const tc of cases) {
    const made = await makeDeps(tc.deps);
    const stdout = sink();
    const stderr = sink();
    try {
      const code = await runDoctor({
        json: true,
        stdout,
        stderr,
        deps: made.deps,
        env: tc.env,
      });
      assert.equal(code, 0, tc.label);
      const parsed = JSON.parse(stdout.text);
      assert.equal(parsed.shellMode, tc.expectedShellMode, tc.label);
      const shellCheck = parsed.checks.find((c) => c.name === "shell-runtime");
      assert.match(
        shellCheck.detail,
        new RegExp(`\\bmode=${tc.expectedShellMode}\\b`),
        tc.label,
      );
      assert.equal(
        parsed.shellMode,
        resolveShellRuntime(tc.env, tc.deps.findNativeShell, tc.deps.platform)
          .mode,
        tc.label,
      );
      assert.deepEqual(Object.keys(parsed.summary).sort(), [
        "fail",
        "ok",
        "warn",
      ]);
      assert.deepEqual(
        parsed.checks.map((c) => c.name),
        [...DOCTOR_CHECK_NAMES],
      );
      if (tc.deps.hostStatus) {
        const hostCheck = parsed.checks.find((c) => c.name === "host");
        assert.equal(hostCheck.status, "warn");
        assert.match(hostCheck.detail, /starts automatically on demand/i);
      }
    } finally {
      await made.cleanup();
    }
  }
});

test("doctor aligns profile-isolation with CAIRN_PROFILE_ISOLATION, ephemeral default, and borrowed Dock Cairn binary", async () => {
  const defaultChecks = await collect({}, { DISPLAY: ":1" });
  const defaultIso = defaultChecks.find((c) => c.name === "profile-isolation");
  assert.equal(defaultIso.status, "ok");
  assert.match(defaultIso.detail, /per-profile Chrome dirs disabled/i);
  assert.match(defaultIso.detail, /ephemeral/i);

  const cairnEnvChecks = await collect(
    {},
    { DISPLAY: ":1", CAIRN_PROFILE_ISOLATION: "1" },
  );
  const cairnIso = cairnEnvChecks.find((c) => c.name === "profile-isolation");
  assert.equal(cairnIso.status, "ok");
  assert.match(
    cairnIso.detail,
    /per-profile Chrome dirs enabled \(CAIRN_PROFILE_ISOLATION=1\)/i,
  );
  assert.match(cairnIso.detail, /ephemeral/i);

  const dockMatching = await collect(
    {
      platform: "darwin",
      findChrome: () =>
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      findCairnChromium: () =>
        "/Applications/Cairn.app/Contents/MacOS/Chromium",
      chromeVersionText: (bin) =>
        bin.includes("Cairn.app")
          ? "Chromium 159.0.8154.58"
          : "Google Chrome 159.0.8154.113",
      hostStatus: async () => ({
        running: true,
        instanceId: "h-dock",
        hostVersion: HOST_VERSION,
        chromeVersion: "159.0.8154.58",
        ownedProcess: false,
      }),
    },
    {},
  );
  const dockHost = dockMatching.find((c) => c.name === "host");
  assert.match(dockHost.detail, /borrowed Dock Cairn/i);
  const dockIso = dockMatching.find((c) => c.name === "profile-isolation");
  assert.match(dockIso.detail, /borrowed Dock/i);
  assert.match(dockIso.detail, /ephemeral/i);
  const dockVersionOk = dockMatching.find((c) => c.name === "cairn-version");
  assert.equal(dockVersionOk.status, "ok");
  assert.match(dockVersionOk.detail, /borrowed Dock Cairn/i);
  assert.match(dockVersionOk.detail, /159\.0\.8154\.58/);
  assert.match(dockVersionOk.detail, /159\.0\.8154\.113/);

  const dockMismatch = await collect(
    {
      platform: "darwin",
      findChrome: () =>
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      findCairnChromium: () =>
        "/Applications/Cairn.app/Contents/MacOS/Chromium",
      chromeVersionText: (bin) =>
        bin.includes("Cairn.app")
          ? "Chromium 159.0.8154.58"
          : "Google Chrome 159.0.8154.113",
      hostStatus: async () => ({
        running: true,
        instanceId: "h-dock",
        hostVersion: HOST_VERSION,
        chromeVersion: "159.0.8154.40",
        ownedProcess: false,
      }),
    },
    {},
  );
  const dockVersionWarn = dockMismatch.find((c) => c.name === "cairn-version");
  assert.equal(dockVersionWarn.status, "warn");
  assert.match(dockVersionWarn.detail, /Cairn\.app/i);
  assert.doesNotMatch(dockVersionWarn.detail, /run cairn stop/i);

  const overrideOffChecks = await collect(
    {},
    { DISPLAY: ":1", CAIRN_PROFILE_ISOLATION: "0", EGO_PROFILE_ISOLATION: "1" },
  );
  assert.match(
    overrideOffChecks.find((c) => c.name === "profile-isolation").detail,
    /per-profile Chrome dirs disabled/i,
  );

  const dockMissingBinary = await collect(
    {
      platform: "darwin",
      findCairnChromium: () => undefined,
      hostStatus: async () => ({
        running: true,
        instanceId: "h-dock",
        hostVersion: HOST_VERSION,
        chromeVersion: "159.0.8154.58",
        ownedProcess: false,
      }),
    },
    {},
  );
  const missingBinWarn = dockMissingBinary.find(
    (c) => c.name === "cairn-version",
  );
  assert.equal(missingBinWarn.status, "warn");
  assert.match(missingBinWarn.detail, /Cairn\.app/i);

  const stoppedDock = await collect(
    {
      hostStatus: async () => ({ running: false, ownedProcess: false }),
    },
    { DISPLAY: ":1" },
  );
  assert.equal(
    stoppedDock.find((c) => c.name === "cairn-version").status,
    "ok",
  );
  assert.match(
    stoppedDock.find((c) => c.name === "profile-isolation").detail,
    /disabled \(default\)/i,
  );
});
