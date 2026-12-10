import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  chromeArguments,
  launchChrome,
} from "../../dist/src/linux/launcher.js";
import { connectUnixCdpTransport } from "../../dist/src/linux/unix-cdp-transport.js";

const tempDirs = [];

async function makeTempDir(prefix = "cairn-chromium-e2e-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeExecutable(filePath, script) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, script);
  await chmod(filePath, 0o755);
  return filePath;
}

function startMockUnixCdpServer(socketPath, onRequest) {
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
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function sendCdpReply(conn, id, payload, sessionId) {
  const frame = sessionId ? { id, sessionId, ...payload } : { id, ...payload };
  conn.write(JSON.stringify(frame) + "\0");
}

function createFirewallMockHandler() {
  const sessions = new Map();
  let nextTarget = 1;
  let nextSession = 1;

  return (req, conn) => {
    const { id, method, params = {}, sessionId } = req;
    if (
      method === "Network.getAllCookies" ||
      method === "Network.getCookies" ||
      method === "Storage.getCookies"
    ) {
      sendCdpReply(
        conn,
        id,
        { error: { code: -32000, message: "CAIRN_FIREWALL_DENIED" } },
        sessionId,
      );
      return;
    }
    if (method === "Browser.getVersion") {
      sendCdpReply(conn, id, {
        result: {
          product: "Chromium/159.0.0.0",
          userAgent: "Mozilla/5.0 Cairn/3.0",
        },
      });
      return;
    }
    if (method === "Target.getTargets") {
      sendCdpReply(conn, id, {
        result: {
          targetInfos: [
            {
              targetId: "T0",
              type: "page",
              url: "about:blank",
              attached: false,
            },
          ],
        },
      });
      return;
    }
    if (method === "Target.createTarget") {
      const targetId = `T${nextTarget++}`;
      sessions.set(targetId, { url: params.url ?? "about:blank" });
      sendCdpReply(conn, id, { result: { targetId } });
      return;
    }
    if (method === "Target.attachToTarget") {
      const sid = `S${nextSession++}`;
      const target = sessions.get(params.targetId) ?? { url: "about:blank" };
      sessions.set(sid, target);
      sendCdpReply(conn, id, { result: { sessionId: sid } });
      return;
    }
    if (method === "Page.navigate") {
      const target = sessions.get(sessionId);
      if (target) target.url = params.url ?? "";
      sendCdpReply(conn, id, { result: { frameId: "F1" } }, sessionId);
      return;
    }
    if (method === "Runtime.evaluate") {
      const target = sessions.get(sessionId);
      if (target && /accounts\.google\.com/i.test(target.url)) {
        sendCdpReply(
          conn,
          id,
          { error: { code: -32000, message: "CAIRN_FIREWALL_DENIED" } },
          sessionId,
        );
        return;
      }
      if (params.expression === "navigator.webdriver") {
        sendCdpReply(
          conn,
          id,
          { result: { result: { type: "boolean", value: false } } },
          sessionId,
        );
        return;
      }
      sendCdpReply(
        conn,
        id,
        { result: { result: { type: "string", value: "ok" } } },
        sessionId,
      );
      return;
    }
    sendCdpReply(conn, id, { result: {} }, sessionId);
  };
}

function assertChromiumCliArgs(argv, cdpSocketPath) {
  assert.ok(argv.includes(`--cairn-cdp-socket=${cdpSocketPath}`));
  assert.equal(
    argv.some((a) => a.startsWith("--remote-debugging-")),
    false,
  );
  assert.equal(argv.includes("--enable-automation"), false);
}

async function assertFirewallDenied(fn) {
  await assert.rejects(
    fn,
    (err) => err?.code === -32000 && err?.message === "CAIRN_FIREWALL_DENIED",
  );
}

async function runChromiumAcceptanceRoundtrip(
  transport,
  {
    benignUrl = "data:text/html,<title>cairn-e2e</title>",
    authUrl = "https://accounts.google.com/",
  } = {},
) {
  const version = await transport.call("Browser.getVersion", {});
  assert.equal(typeof version?.product, "string");
  assert.ok(version.product.length > 0);

  const targets = await transport.call("Target.getTargets", {});
  assert.ok(Array.isArray(targets?.targetInfos));

  const created = await transport.call("Target.createTarget", {
    url: benignUrl,
  });
  assert.equal(typeof created?.targetId, "string");
  assert.ok(created.targetId.length > 0);

  const attached = await transport.call("Target.attachToTarget", {
    targetId: created.targetId,
    flatten: true,
  });
  assert.equal(typeof attached?.sessionId, "string");
  assert.ok(attached.sessionId.length > 0);

  const webdriverEval = await transport.call(
    "Runtime.evaluate",
    { expression: "navigator.webdriver", returnByValue: true },
    attached.sessionId,
  );
  assert.equal(webdriverEval?.result?.value, false);

  const nav = await transport.call(
    "Page.navigate",
    { url: authUrl },
    attached.sessionId,
  );
  assert.equal(typeof nav?.frameId, "string");

  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      await transport.call(
        "Runtime.evaluate",
        { expression: "document.title", returnByValue: true },
        attached.sessionId,
      );
      await new Promise((r) => setTimeout(r, 100));
    } catch (err) {
      if (err?.code === -32000 && err?.message === "CAIRN_FIREWALL_DENIED") {
        break;
      }
      throw err;
    }
  }
  await assertFirewallDenied(() =>
    transport.call(
      "Runtime.evaluate",
      { expression: "document.title", returnByValue: true },
      attached.sessionId,
    ),
  );

  await assertFirewallDenied(() =>
    transport.call("Network.getAllCookies", {}, attached.sessionId),
  );
  await assertFirewallDenied(() => transport.call("Network.getAllCookies", {}));

  return { version, targetId: created.targetId, sessionId: attached.sessionId };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("cairn-chromium E2E acceptance harness", () => {
  test("verifies Browser.getVersion, Target lifecycle, navigator.webdriver === false, and Page.navigate over Unix CDP", async () => {
    const dir = await makeTempDir();
    const sockPath = join(dir, "cairn-e2e.sock");
    const mock = await startMockUnixCdpServer(
      sockPath,
      createFirewallMockHandler(),
    );
    const transport = await connectUnixCdpTransport(sockPath);
    try {
      const result = await runChromiumAcceptanceRoundtrip(transport);
      assert.equal(result.version.product, "Chromium/159.0.0.0");
      assert.equal(result.targetId, "T1");
      assert.equal(result.sessionId, "S1");
    } finally {
      transport.close();
      await mock.close();
    }
  });

  test("enforces -32000 CAIRN_FIREWALL_DENIED on accounts.google.com via launchChrome with CAIRN_BACKEND=chromium", async () => {
    const dir = await makeTempDir();
    const xdgDir = join(dir, "run");
    const stateDir = join(dir, "state");
    const profileDir = join(dir, "profile");
    await mkdir(xdgDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const argsLog = join(dir, "chrome-argv.json");
    const mockChrome = await makeExecutable(
      join(dir, "cairn-chrome"),
      `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
if (process.argv.includes("--version")) {
  process.stdout.write("Chromium 159.0.0.0\\n");
  process.exit(0);
}
const sockArg = process.argv.find((a) => a.startsWith("--cairn-cdp-socket="));
if (!sockArg) process.exit(2);
const sockPath = sockArg.slice("--cairn-cdp-socket=".length);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
const state = new Map();
let nextT = 1;
let nextS = 1;
const server = net.createServer((conn) => {
  let buf = "";
  conn.setEncoding("utf8");
  conn.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\\0")) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!raw) continue;
      const req = JSON.parse(raw);
      const reply = (payload) => {
        const msg = req.sessionId ? { id: req.id, sessionId: req.sessionId, ...payload } : { id: req.id, ...payload };
        conn.write(JSON.stringify(msg) + "\\0");
      };
      if (req.method === "Network.getAllCookies") {
        reply({ error: { code: -32000, message: "CAIRN_FIREWALL_DENIED" } });
      } else if (req.method === "Browser.getVersion") {
        reply({ result: { product: "Chromium/159.0.0.0" } });
      } else if (req.method === "Target.getTargets") {
        reply({ result: { targetInfos: [] } });
      } else if (req.method === "Target.createTarget") {
        const targetId = "T" + nextT++;
        state.set(targetId, { url: req.params?.url || "about:blank" });
        reply({ result: { targetId } });
      } else if (req.method === "Target.attachToTarget") {
        const sessionId = "S" + nextS++;
        state.set(sessionId, state.get(req.params?.targetId) || { url: "about:blank" });
        reply({ result: { sessionId } });
      } else if (req.method === "Page.navigate") {
        const target = state.get(req.sessionId);
        if (target) target.url = req.params?.url || "";
        reply({ result: { frameId: "F1" } });
      } else if (req.method === "Runtime.evaluate") {
        const target = state.get(req.sessionId);
        if (target && /accounts\\.google\\.com/i.test(target.url)) {
          reply({ error: { code: -32000, message: "CAIRN_FIREWALL_DENIED" } });
        } else {
          reply({ result: { result: { type: "boolean", value: false } } });
        }
      } else {
        reply({ result: {} });
      }
    }
  });
});
server.listen(sockPath);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    const expectedArgs = chromeArguments(profileDir, true, {}, null, {
      cdpSocketPath: join(xdgDir, "probe.sock"),
    });
    assertChromiumCliArgs(expectedArgs, join(xdgDir, "probe.sock"));

    const instance = await launchChrome(
      stateDir,
      {
        PATH: process.env.PATH ?? "",
        XDG_RUNTIME_DIR: xdgDir,
        EGO_LINUX_HEADLESS: "1",
        EGO_CHROME_PROXY: "off",
        CAIRN_BACKEND: "chromium",
        CAIRN_CHROMIUM_BIN: mockChrome,
      },
      { profileDir },
    );

    try {
      assert.ok(instance.cdpSocketPath);
      assert.equal(existsSync(instance.cdpSocketPath), true);
      const argv = JSON.parse(await readFile(argsLog, "utf8"));
      assertChromiumCliArgs(argv, instance.cdpSocketPath);

      const result = await runChromiumAcceptanceRoundtrip(instance.bridge);
      await assertFirewallDenied(() =>
        instance.bridge.call(
          "Runtime.evaluate",
          { expression: "document.cookie", returnByValue: true },
          result.sessionId,
        ),
      );
    } finally {
      const sock = instance.cdpSocketPath;
      await instance.close();
      assert.equal(existsSync(sock), false);
    }
  });

  test(
    "live cairn-chrome E2E roundtrip, navigator.webdriver === false, and firewall denial",
    { skip: !process.env.CAIRN_E2E_CHROMIUM_BIN },
    async () => {
      const dir = await makeTempDir();
      const xdgDir = join(dir, "run");
      const stateDir = join(dir, "state");
      const profileDir = join(dir, "profile");
      await mkdir(xdgDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });

      const chromiumBin = process.env.CAIRN_E2E_CHROMIUM_BIN;
      const instance = await launchChrome(
        stateDir,
        {
          ...process.env,
          XDG_RUNTIME_DIR: xdgDir,
          EGO_LINUX_HEADLESS: process.env.CAIRN_E2E_HEADLESS ?? "1",
          ...(process.env.CAIRN_E2E_PROXY
            ? { EGO_CHROME_PROXY: process.env.CAIRN_E2E_PROXY }
            : {}),
          CAIRN_BACKEND: "chromium",
          CAIRN_CHROMIUM_BIN: chromiumBin,
        },
        { profileDir },
      );

      try {
        assert.equal(instance.binary, chromiumBin);
        assert.ok(instance.cdpSocketPath);
        assert.equal(existsSync(instance.cdpSocketPath), true);
        assertChromiumCliArgs(
          instance.process.spawnargs,
          instance.cdpSocketPath,
        );

        await runChromiumAcceptanceRoundtrip(instance.bridge);
      } finally {
        await instance.close();
      }
    },
  );
});
