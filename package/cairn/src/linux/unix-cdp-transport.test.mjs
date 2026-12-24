import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { LinuxBridge } from "../../dist/src/linux/bridge.js";
import { connectUnixCdpTransport } from "../../dist/src/linux/unix-cdp-transport.js";
import {
  chromeArguments,
  findCairnChromium,
  launchChrome,
  resolveCdpBackend,
  resolveCdpSocketPath,
} from "../../dist/src/linux/launcher.js";

const tempDirs = [];

async function makeTempDir(prefix = "cairn-cdp-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeExecutable(filePath, script = "#!/bin/sh\nexit 0\n") {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, script);
  await chmod(filePath, 0o755);
  return filePath;
}

function startMockCdpServer(socketPath, onRequest) {
  const sockets = new Set();
  const server = createServer((conn) => {
    sockets.add(conn);
    conn.on("close", () => sockets.delete(conn));
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\0")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!frame) continue;
        onRequest(JSON.parse(frame), conn);
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve({
        server,
        sockets,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("UnixCdpTransport", () => {
  test("Target.getTargets round-trip over null-delimited Unix socket", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cdp.sock");
    const mock = await startMockCdpServer(sockPath, (req, conn) => {
      if (req.method === "Target.getTargets") {
        const payload = JSON.stringify({
          id: req.id,
          result: {
            targetInfos: [
              { targetId: "T1", type: "page", url: "https://example.com" },
            ],
          },
        });
        conn.write(payload.slice(0, 20));
        conn.write(payload.slice(20) + "\0");
      }
    });
    const transport = await connectUnixCdpTransport(sockPath);
    try {
      const res = await transport.call("Target.getTargets", {});
      assert.equal(res.targetInfos[0].targetId, "T1");
      assert.equal(res.targetInfos[0].url, "https://example.com");
    } finally {
      transport.close();
      await mock.close();
    }
  });

  test("Page.navigate preserves sessionId and delivers async events before response", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cdp.sock");
    const seen = [];
    const mock = await startMockCdpServer(sockPath, (req, conn) => {
      seen.push(req);
      if (req.method === "Page.navigate") {
        conn.write(
          JSON.stringify({
            method: "Page.loadEventFired",
            sessionId: req.sessionId,
            params: { timestamp: 123.45 },
          }) + "\0",
        );
        conn.write(
          JSON.stringify({
            id: req.id,
            result: { frameId: "F1", loaderId: "L1" },
          }) + "\0",
        );
      }
    });
    const transport = await connectUnixCdpTransport(sockPath);
    const events = [];
    transport.onEvent = (event) => events.push(event);
    try {
      const res = await transport.call(
        "Page.navigate",
        { url: "https://example.com" },
        "S1",
      );
      assert.equal(seen[0].sessionId, "S1");
      assert.deepEqual(res, { frameId: "F1", loaderId: "L1" });
      assert.equal(events.length, 1);
      assert.equal(events[0].method, "Page.loadEventFired");
      assert.equal(events[0].sessionId, "S1");
    } finally {
      transport.close();
      await mock.close();
    }
  });

  test("Runtime.evaluate resolves value and propagates -32000 CAIRN_FIREWALL_DENIED errors", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cdp.sock");
    const mock = await startMockCdpServer(sockPath, (req, conn) => {
      if (req.params?.expression === "1+1") {
        conn.write(
          JSON.stringify({
            id: req.id,
            result: { result: { type: "number", value: 2 } },
          }) + "\0",
        );
        return;
      }
      conn.write(
        JSON.stringify({
          id: req.id,
          error: {
            code: -32000,
            message: "CAIRN_FIREWALL_DENIED: navigation blocked by policy",
          },
        }) + "\0",
      );
    });
    const transport = await connectUnixCdpTransport(sockPath);
    try {
      const ok = await transport.call("Runtime.evaluate", {
        expression: "1+1",
      });
      assert.equal(ok.result.value, 2);

      await assert.rejects(
        transport.call("Runtime.evaluate", { expression: "blocked()" }),
        (err) =>
          err.code === -32000 && /CAIRN_FIREWALL_DENIED/.test(err.message),
      );
    } finally {
      transport.close();
      await mock.close();
    }
  });

  test("disconnect rejects inflight calls with EGO_BROWSER_RESTARTED, fires onClose once, and rejects subsequent calls", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cdp.sock");
    const mock = await startMockCdpServer(sockPath, (_req, conn) => {
      conn.destroy();
    });
    const transport = await connectUnixCdpTransport(sockPath);
    let closeCalls = 0;
    transport.onClose = () => {
      closeCalls += 1;
    };
    try {
      const inflight = transport.call("Browser.getVersion", {});
      await assert.rejects(
        inflight,
        (err) => err.error_code === "EGO_BROWSER_RESTARTED",
      );
      assert.equal(closeCalls, 1);
      await assert.rejects(transport.call("Browser.getVersion", {}), /closed/);
    } finally {
      transport.close();
      await mock.close();
    }
  });

  test("unanswered call rejects on per-call timeout and close unlinks socket and lock", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cdp.sock");
    const lockPath = `${sockPath}.lock`;
    await writeFile(lockPath, "123");
    const mock = await startMockCdpServer(sockPath, () => {});
    const transport = await connectUnixCdpTransport(sockPath, {
      unlinkOnClose: true,
    });
    try {
      await assert.rejects(
        transport.call("Target.getTargets", {}, undefined, 50),
        /CDP Target\.getTargets timed out after 50ms/,
      );
      assert.equal(existsSync(sockPath), true);
      assert.equal(existsSync(lockPath), true);

      transport.close();
      assert.equal(existsSync(sockPath), false);
      assert.equal(existsSync(lockPath), false);
    } finally {
      await mock.close();
    }
  });

  test("connectUnixCdpTransport retries ENOENT until socket server starts listening", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "delayed.sock");
    let mock;
    const serverReady = new Promise((resolve) => {
      setTimeout(async () => {
        mock = await startMockCdpServer(sockPath, (req, conn) => {
          conn.write(
            JSON.stringify({ id: req.id, result: { product: "Cairn/3.0" } }) +
              "\0",
          );
        });
        resolve();
      }, 45);
    });
    const transport = await connectUnixCdpTransport(sockPath, {
      connectTimeoutMs: 2000,
    });
    await serverReady;
    try {
      const version = await transport.call("Browser.getVersion", {});
      assert.equal(version.product, "Cairn/3.0");
    } finally {
      transport.close();
      await mock.close();
    }
  });

  test("LinuxBridge.call cleans up and rejects promptly when input.write throws synchronously", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    input.write = () => {
      throw new Error("sync write failure");
    };
    const bridge = new LinuxBridge(input, output, 5_000);
    await assert.rejects(
      bridge.call("Browser.getVersion", {}),
      /sync write failure/,
    );
    await assert.rejects(bridge.call("Browser.getVersion", {}), /closed/);
  });
});

describe("CAIRN_BACKEND=chromium discovery and launcher gate", () => {
  test("resolveCdpBackend defaults to chromium when installed and preserves electron escape hatch and legacy bin fallback", async () => {
    const dir = await makeTempDir();
    const emptyHome = join(dir, "empty-home");
    const missingInstalled = join(dir, "missing-opt-chrome");
    const missingSystem = join(dir, "missing-sys-chrome");
    const installedBin = await makeExecutable(join(dir, "opt-cairn-chrome"));

    // No chromium binary present and no env overrides -> electron fallback
    assert.equal(
      resolveCdpBackend(
        {},
        {
          home: emptyHome,
          platform: "linux",
          installedPath: missingInstalled,
          systemPath: missingSystem,
        },
      ),
      "electron",
    );

    // Chromium binary discovered -> defaults to chromium
    assert.equal(
      resolveCdpBackend(
        {},
        {
          home: emptyHome,
          platform: "linux",
          installedPath: installedBin,
          systemPath: missingSystem,
        },
      ),
      "chromium",
    );

    // CAIRN_BACKEND=electron escape hatch overrides discovered binary
    assert.equal(
      resolveCdpBackend(
        { CAIRN_BACKEND: "electron" },
        {
          home: emptyHome,
          platform: "linux",
          installedPath: installedBin,
          systemPath: missingSystem,
        },
      ),
      "electron",
    );

    // Explicit CAIRN_BACKEND=chromium
    assert.equal(resolveCdpBackend({ CAIRN_BACKEND: "CHROMIUM" }), "chromium");
    assert.equal(resolveCdpBackend({ CAIRN_BACKEND: "chromium" }), "chromium");

    // Explicit CAIRN_CHROMIUM_BIN selects chromium even when unset
    assert.equal(
      resolveCdpBackend(
        { CAIRN_CHROMIUM_BIN: installedBin },
        {
          home: emptyHome,
          platform: "linux",
          installedPath: missingInstalled,
          systemPath: missingSystem,
        },
      ),
      "chromium",
    );

    // Legacy EGO_CHROME_BIN / CAIRN_CHROME_BIN fallback to electron when CAIRN_BACKEND is unset
    assert.equal(
      resolveCdpBackend(
        { EGO_CHROME_BIN: "/usr/bin/google-chrome" },
        {
          home: emptyHome,
          platform: "linux",
          installedPath: installedBin,
          systemPath: missingSystem,
        },
      ),
      "electron",
    );
    assert.equal(
      resolveCdpBackend(
        { CAIRN_CHROME_BIN: "/usr/bin/google-chrome" },
        {
          home: emptyHome,
          platform: "linux",
          installedPath: installedBin,
          systemPath: missingSystem,
        },
      ),
      "electron",
    );
  });

  test("findCairnChromium follows CAIRN_CHROMIUM_BIN -> installedPath -> systemPath -> release/chrome -> slice0/chrome", async () => {
    const dir = await makeTempDir();
    const homeDir = join(dir, "home");
    const explicitBin = await makeExecutable(join(dir, "explicit-chrome"));
    const installedBin = await makeExecutable(join(dir, "opt-cairn-chrome"));
    const systemBin = await makeExecutable(join(dir, "usr-lib-cairn-chrome"));
    const releaseBin = await makeExecutable(
      join(homeDir, ".local", "share", "cairn-chromium", "release", "chrome"),
    );
    const slice0Bin = await makeExecutable(
      join(homeDir, ".local", "share", "cairn-chromium", "slice0", "chrome"),
    );

    assert.equal(
      findCairnChromium(
        { CAIRN_CHROMIUM_BIN: explicitBin },
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      explicitBin,
    );
    assert.equal(
      findCairnChromium(
        { CAIRN_CHROMIUM_BIN: join(dir, "does-not-exist") },
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      undefined,
    );
    assert.equal(
      findCairnChromium(
        {},
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      installedBin,
    );

    await rm(installedBin);
    assert.equal(
      findCairnChromium(
        {},
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      systemBin,
    );

    await rm(systemBin);
    assert.equal(
      findCairnChromium(
        {},
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      releaseBin,
    );

    await rm(releaseBin);
    assert.equal(
      findCairnChromium(
        {},
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      slice0Bin,
    );

    await rm(slice0Bin);
    assert.equal(
      findCairnChromium(
        {},
        {
          home: homeDir,
          platform: "linux",
          installedPath: installedBin,
          systemPath: systemBin,
        },
      ),
      undefined,
    );
  });

  test("resolveCdpSocketPath prefers XDG_RUNTIME_DIR and falls back to state directory", async () => {
    const dir = await makeTempDir();
    const xdgDir = join(dir, "xdg");
    await mkdir(xdgDir, { recursive: true });
    const stateDir = join(dir, "state");

    const fromXdg = resolveCdpSocketPath(
      stateDir,
      { XDG_RUNTIME_DIR: xdgDir },
      "work-1",
    );
    assert.ok(fromXdg.startsWith(xdgDir + "/cairn-cdp-"));
    assert.ok(fromXdg.includes(`-${process.pid}-work-1-`));
    assert.ok(fromXdg.endsWith(".sock"));

    const fallback = resolveCdpSocketPath(stateDir, {
      XDG_RUNTIME_DIR: join(dir, "missing-xdg"),
    });
    assert.ok(fallback.startsWith(stateDir + "/cairn-cdp-"));
    assert.ok(fallback.endsWith(".sock"));

    const deepDir = join(dir, "a".repeat(120));
    const capped = resolveCdpSocketPath(deepDir, {});
    assert.ok(Buffer.byteLength(capped) < 100);
    assert.ok(capped.startsWith(tmpdir()));
  });

  test("chromeArguments uses --cairn-cdp-socket and omits automation/pipe/port flags", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cairn.sock");
    const chromiumArgs = chromeArguments(dir, true, {}, null, {
      platform: "linux",
      cdpSocketPath: sockPath,
    });
    assert.ok(chromiumArgs.includes(`--cairn-cdp-socket=${sockPath}`));
    assert.ok(chromiumArgs.includes("--class=cairn-chrome"));
    assert.equal(
      chromiumArgs.some((a) => a.startsWith("--disable-extensions-except=")),
      false,
    );
    assert.equal(
      chromiumArgs.some((a) => a.startsWith("--remote-debugging-pipe")),
      false,
    );
    assert.equal(
      chromiumArgs.some((a) => a.startsWith("--remote-debugging-port")),
      false,
    );
    assert.equal(chromiumArgs.includes("--enable-automation"), false);

    const defaultArgs = chromeArguments(dir, true, {}, null);
    assert.ok(defaultArgs.includes("--remote-debugging-pipe"));
  });

  test("launchChrome with CAIRN_BACKEND=chromium spawns --cairn-cdp-socket without pipe/automation flags and cleans up on close", async () => {
    const dir = await makeTempDir();
    const xdgDir = join(dir, "run");
    const stateDir = join(dir, "state");
    await mkdir(xdgDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const argsLog = join(dir, "argv.json");
    const envLog = join(dir, "env.json");
    const mockChrome = await makeExecutable(
      join(dir, "mock-cairn-chrome"),
      `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
if (process.argv.includes("--version")) {
  process.stdout.write("Chromium 141.0.0.0\\n");
  process.exit(0);
}
const sockArg = process.argv.find((a) => a.startsWith("--cairn-cdp-socket="));
if (!sockArg) process.exit(2);
const sockPath = sockArg.slice("--cairn-cdp-socket=".length);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  CAIRN_ASSETS_DIR: process.env.CAIRN_ASSETS_DIR,
  CAIRN_THEME: process.env.CAIRN_THEME,
  CAIRN_HOME_URL: process.env.CAIRN_HOME_URL,
  CAIRN_VERSION: process.env.CAIRN_VERSION,
}));
fs.writeFileSync(sockPath + ".lock", String(process.pid));
const server = net.createServer((conn) => {
  let buf = "";
  conn.setEncoding("utf8");
  conn.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\\0")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!frame) continue;
      const req = JSON.parse(frame);
      if (req.method === "Browser.getVersion") {
        conn.write(JSON.stringify({ id: req.id, result: { product: "CairnChromium/141.0", userAgent: "Cairn/3.0" } }) + "\\0");
      } else if (req.method === "Runtime.evaluate") {
        conn.write(JSON.stringify({ id: req.id, error: { code: -32000, message: "CAIRN_FIREWALL_DENIED" } }) + "\\0");
      } else {
        conn.write(JSON.stringify({ id: req.id, result: { targetInfos: [] } }) + "\\0");
      }
    }
  });
});
server.listen(sockPath);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    const instance = await launchChrome(stateDir, {
      PATH: process.env.PATH ?? "",
      XDG_RUNTIME_DIR: xdgDir,
      EGO_LINUX_HEADLESS: "1",
      EGO_CHROME_PROXY: "off",
      CAIRN_BACKEND: "chromium",
      CAIRN_CHROMIUM_BIN: mockChrome,
    });
    try {
      assert.equal(instance.shellMode, "chrome");
      assert.equal(instance.binary, mockChrome);
      assert.equal(instance.versionInfo?.product, "CairnChromium/141.0");
      assert.ok(instance.cdpSocketPath?.startsWith(xdgDir));
      assert.equal(existsSync(instance.cdpSocketPath), true);

      const argv = JSON.parse(await readFile(argsLog, "utf8"));
      assert.ok(argv.includes(`--cairn-cdp-socket=${instance.cdpSocketPath}`));
      assert.equal(
        argv.includes("--class=cairn-chrome"),
        process.platform !== "darwin",
      );
      assert.equal(
        argv.some((a) => a.startsWith("--disable-extensions-except=")),
        false,
      );
      const childEnv = JSON.parse(await readFile(envLog, "utf8"));
      assert.ok(childEnv.CAIRN_ASSETS_DIR?.endsWith("assets"));
      assert.ok(childEnv.CAIRN_THEME);
      assert.ok(childEnv.CAIRN_HOME_URL?.startsWith("file://"));
      assert.equal(childEnv.CAIRN_VERSION, "3.2.0");
      assert.equal(
        argv.some((a) => a.startsWith("--remote-debugging-pipe")),
        false,
      );
      assert.equal(
        argv.some((a) => a.startsWith("--remote-debugging-port")),
        false,
      );
      assert.equal(argv.includes("--enable-automation"), false);

      const targets = await instance.bridge.call("Target.getTargets", {});
      assert.deepEqual(targets, { targetInfos: [] });

      await assert.rejects(
        instance.bridge.call("Runtime.evaluate", { expression: "1" }),
        (err) => err.code === -32000 && err.message === "CAIRN_FIREWALL_DENIED",
      );
    } finally {
      const sock = instance.cdpSocketPath;
      await instance.close();
      assert.equal(existsSync(sock), false);
      assert.equal(existsSync(`${sock}.lock`), false);
    }
  });

  test("launchChrome keeps default electron pipe path unchanged when CAIRN_BACKEND is unset", async () => {
    const dir = await makeTempDir();
    const stateDir = join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const argsLog = join(dir, "pipe-argv.json");
    const mockPipeChrome = await makeExecutable(
      join(dir, "mock-pipe-chrome"),
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("Chromium 141.0.0.0\\n");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
const pipeIn = fs.createReadStream(null, { fd: 3 });
const pipeOut = fs.createWriteStream(null, { fd: 4 });
let buf = "";
pipeIn.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\0")) >= 0) {
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!raw) continue;
    const req = JSON.parse(raw);
    pipeOut.write(JSON.stringify({ id: req.id, result: { product: "Chromium/141.0" } }) + "\\0");
  }
});
process.on("SIGTERM", () => process.exit(0));
`,
    );

    const instance = await launchChrome(stateDir, {
      PATH: process.env.PATH ?? "",
      EGO_LINUX_HEADLESS: "1",
      EGO_CHROME_PROXY: "off",
      CAIRN_CHROME_BIN: mockPipeChrome,
    });
    try {
      assert.equal(instance.cdpSocketPath, undefined);
      const argv = JSON.parse(await readFile(argsLog, "utf8"));
      assert.ok(argv.includes("--remote-debugging-pipe"));
      assert.equal(
        argv.some((a) => a.startsWith("--cairn-cdp-socket=")),
        false,
      );
    } finally {
      await instance.close();
    }
  });
});

async function appFixture(root, name, framework, exe = name) {
  const contents = join(root, name + ".app", "Contents");
  const frameworks = join(contents, "Frameworks");
  await mkdir(join(frameworks, framework + " Framework.framework"), {
    recursive: true,
  });
  return makeExecutable(join(contents, "MacOS", exe));
}

describe("darwin native Chromium discovery", () => {
  test("rejects Electron and unknown frameworks even via an explicit app path", async () => {
    const home = await makeTempDir();
    const bin = await appFixture(
      join(home, "Applications"),
      "Cairn",
      "Electron",
    );
    const options = { platform: "darwin", home, darwinAppPaths: [bin] };
    const frameworkDir = join(dirname(bin), "..", "Frameworks");
    await mkdir(join(frameworkDir, "Chromium Framework.framework"));
    for (const env of [{}, { CAIRN_CHROMIUM_BIN: bin }]) {
      assert.equal(findCairnChromium(env, options), undefined);
      assert.equal(resolveCdpBackend(env, options), "electron");
    }
    const other = await appFixture(home, "Other", "Unrelated");
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: other }, options),
      undefined,
    );
  });

  test("prefers release, slice0, user, then system; explicit paths are authoritative", async () => {
    const home = await makeTempDir();
    const base = join(home, ".local", "share", "cairn-chromium");
    const user = await appFixture(
      join(home, "Applications"),
      "Cairn",
      "Chromium",
    );
    const system = await appFixture(join(home, "system"), "Cairn", "Cairn");
    const options = {
      platform: "darwin",
      home,
      darwinAppPaths: [user, system],
    };
    const bins = [];
    for (const build of ["release", "slice0"]) {
      for (const name of ["Cairn", "Chromium"]) {
        bins.push(await appFixture(join(base, build), name, name));
      }
    }
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: system }, options),
      system,
    );
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: join(home, "missing") }, options),
      undefined,
    );
    for (const bin of [...bins, user, system]) {
      assert.equal(findCairnChromium({}, options), bin);
      assert.equal(resolveCdpBackend({}, options), "chromium");
      assert.equal(
        resolveCdpBackend({ CAIRN_BACKEND: "electron" }, options),
        "electron",
      );
      await rm(bin);
    }
    assert.equal(findCairnChromium({}, options), undefined);
  });

  test("prefers Cairn then Chromium inside Cairn.app before Chromium.app", async () => {
    const home = await makeTempDir();
    const release = join(home, ".local/share/cairn-chromium/release");
    const renamed = await appFixture(release, "Cairn", "Chromium", "Chromium");
    const cairn = await makeExecutable(join(dirname(renamed), "Cairn"));
    const chromium = await appFixture(release, "Chromium", "Chromium");
    const options = { platform: "darwin", home, darwinAppPaths: [] };
    assert.equal(findCairnChromium({}, options), cairn);
    await rm(cairn);
    assert.equal(findCairnChromium({}, options), renamed);
    await mkdir(
      join(dirname(renamed), "../Frameworks/Electron Framework.framework"),
    );
    assert.equal(findCairnChromium({}, options), chromium);
  });

  test("accepts a native app alias and external executable alias, not a bundle escape", async () => {
    const home = await makeTempDir();
    const native = await appFixture(home, "Cairn", "Chromium");
    const appAlias = join(home, "Alias.app");
    await symlink(join(home, "Cairn.app"), appAlias);
    const options = { platform: "darwin", home, darwinAppPaths: [appAlias] };
    assert.equal(
      findCairnChromium({}, options),
      join(appAlias, "Contents/MacOS/Cairn"),
    );

    const exeAlias = join(home, "native-chrome");
    await symlink(native, exeAlias);
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: exeAlias }, options),
      exeAlias,
    );

    const electron = await appFixture(home, "Electron", "Electron");
    await rm(electron);
    await symlink(native, electron);
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: electron }, options),
      undefined,
    );

    const framework = join(dirname(native), "../Frameworks");
    const outside = join(home, "outside-frameworks");
    await mkdir(outside);
    await mkdir(join(outside, "Chromium Framework.framework"));
    await rm(framework, { recursive: true });
    await symlink(outside, framework);
    assert.equal(findCairnChromium({}, options), undefined);
  });

  test("rebranding preserves Chromium internals and signs after staging assets", async () => {
    const home = await makeTempDir();
    const src = join(home, "out");
    const dest = join(home, "release");
    const chromium = await appFixture(src, "Chromium", "Chromium");
    const contents = join(dirname(chromium), "..");
    const plist = join(contents, "Info.plist");
    const icon = join(home, "Cairn custom.icns");
    const assets = join(home, "assets");
    const python = (code, ...args) =>
      spawnSync("python3", ["-c", code, ...args], { encoding: "utf8" });
    const seed = python(
      "import plistlib,sys; open(sys.argv[1],'wb').write(plistlib.dumps({'CFBundleExecutable':'Chromium'},fmt=plistlib.FMT_BINARY))",
      plist,
    );
    assert.equal(seed.status, 0, seed.stderr);
    const source = await readFile(plist);
    await writeFile(icon, "fixture-icon");
    await mkdir(join(assets, "studio"), { recursive: true });
    await writeFile(join(assets, "home.html"), "home");
    await writeFile(join(assets, "studio/3d-studio.html"), "studio");
    const framework = join(contents, "Frameworks/Chromium Framework.framework");
    await mkdir(join(framework, "Versions/159"), { recursive: true });
    await symlink("159", join(framework, "Versions/Current"));

    await makeExecutable(
      join(home, "codesign"),
      [
        "#!/bin/sh",
        'case "$1" in',
        '  --force) test -f "$5/Contents/Resources/cairn.icns" && test -f "$5/Contents/Resources/cairn-assets/home.html" && touch "$5/signed" ;;',
        '  --verify) test -f "$4/signed" ;;',
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    const script = fileURLToPath(
      new URL(
        "../../../../cairn-chromium/extract_runtime_bundle.sh",
        import.meta.url,
      ),
    );
    const run = (...flags) =>
      spawnSync("bash", [script, ...flags, src, dest], {
        encoding: "utf8",
        env: { ...process.env, PATH: home + ":" + process.env.PATH },
      });
    const branded = run(
      "--brand-as-cairn",
      "--icon",
      icon,
      "--assets-dir",
      assets,
      "--ad-hoc-sign",
    );
    assert.equal(branded.status, 0, branded.stderr);
    const app = join(dest, "Cairn.app");
    assert.ok(!existsSync(join(dest, "Chromium.app")));
    assert.ok(existsSync(join(app, "Contents/MacOS/Chromium")));
    assert.ok(
      existsSync(
        join(
          app,
          "Contents/Frameworks/Chromium Framework.framework/Versions/Current",
        ),
      ),
    );
    assert.equal(
      await readFile(join(app, "Contents/Resources/cairn.icns"), "utf8"),
      "fixture-icon",
    );
    const staged = join(app, "Contents/Info.plist");
    const decoded = python(
      "import json,plistlib,sys; print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))))",
      staged,
    );
    assert.equal(decoded.status, 0, decoded.stderr);
    assert.deepEqual(JSON.parse(decoded.stdout), {
      CFBundleExecutable: "Chromium",
      CFBundleDisplayName: "Cairn",
      CFBundleName: "Cairn",
      CFBundleIdentifier: "com.cairn.browser",
      CFBundleIconFile: "cairn.icns",
      CrProductDirName: "Cairn/Chromium",
    });
    assert.deepEqual(await readFile(plist), source);

    const before = await readFile(staged);
    await rm(plist);
    await symlink(staged, plist);
    assert.notEqual(run("--brand-as-cairn", "--clean").status, 0);
    assert.deepEqual(await readFile(staged), before);
  });

  test("uses the default user bundle, checks executable bits and resolves standalone overrides", async () => {
    const home = await makeTempDir();
    const bin = await appFixture(
      join(home, "Applications"),
      "Cairn",
      "Google Chrome",
    );
    const options = { platform: "darwin", home };
    assert.equal(findCairnChromium({}, options), bin);
    const standalone = await makeExecutable(join(home, "my-chrome"));
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: standalone }, options),
      standalone,
    );
    await chmod(bin, 0o644);
    assert.equal(
      findCairnChromium({ CAIRN_CHROMIUM_BIN: bin }, options),
      undefined,
    );
  });

  test("omits X11 class and Ozone switches in both launch modes", () => {
    for (const headless of [false, true]) {
      for (const cdpSocketPath of [undefined, "/tmp/cairn.sock"]) {
        const args = chromeArguments("/tmp/profile", headless, {}, null, {
          platform: "darwin",
          cdpSocketPath,
        });
        assert.equal(
          args.some(
            (a) => a.startsWith("--class=") || a.startsWith("--ozone-"),
          ),
          false,
        );
        if (cdpSocketPath) {
          assert.ok(args.includes(`--cairn-cdp-socket=${cdpSocketPath}`));
          assert.equal(
            args.some((a) => a.startsWith("--remote-debugging-")),
            false,
          );
        } else {
          assert.ok(args.includes("--remote-debugging-pipe"));
        }
      }
    }
  });
});
