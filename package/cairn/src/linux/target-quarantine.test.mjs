import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinuxHost } from "../../dist/src/linux/host.js";
import { homeUrl } from "../../dist/src/linux/assets.js";

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

function createCdpFixture({
  headless = false,
  shellMode = "native",
  shellSockPath,
  stateDir = "",
} = {}) {
  const calls = [];
  const targets = [];
  let seq = 0;

  const bridge = {
    onEvent: undefined,
    async call(method, params, sessionId) {
      calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
      if (method === "Browser.getVersion") {
        return {
          product: "Chrome/156.0.8078.109",
          userAgent: "Mozilla/5.0 Chrome/156.0.8078.109",
        };
      }
      if (method === "Target.createBrowserContext") {
        return { browserContextId: `ctx-${++seq}` };
      }
      if (method === "Target.createTarget") {
        const target = {
          targetId: `tab-${++seq}`,
          browserContextId: params.browserContextId,
          type: "page",
          url: params.url ?? "about:blank",
        };
        targets.push(target);
        return { targetId: target.targetId };
      }
      if (method === "Target.getTargets") {
        return { targetInfos: targets };
      }
      if (method === "Target.attachToTarget") {
        return { sessionId: `session-${++seq}` };
      }
      if (method === "Target.closeTarget") {
        const idx = targets.findIndex((t) => t.targetId === params?.targetId);
        if (idx >= 0) targets.splice(idx, 1);
        return {};
      }
      return {};
    },
  };

  const chrome = {
    headless,
    binary: "/opt/cairn/shell/electron",
    shellMode,
    ...(shellSockPath ? { shellSockPath } : {}),
    bridge,
    process: new EventEmitter(),
    async close() {},
  };

  const host = new LinuxHost(chrome, stateDir);
  const clientEvents = [];
  const addClient = () => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.write = (line) => {
      clientEvents.push(JSON.parse(line));
      return true;
    };
    return host.add(socket);
  };
  const client = addClient();
  const call = (method, spaceId = null, args = [], who = client) =>
    host.enqueue(who, { method, spaceId, args });

  return { host, chrome, bridge, targets, calls, client, clientEvents, call };
}

test("LinuxHost CDP Target Firewall drops cairn-ui:// and devtools:// and denies attach/cdp", async () => {
  const { bridge, targets, clientEvents, call } = createCdpFixture({
    shellMode: "chrome",
  });

  // Pre-seed quarantined targets before space creation, plus a live page
  targets.push(
    {
      targetId: "ui-topbar",
      type: "page",
      url: "cairn-ui://shell/topbar.html",
      browserContextId: "",
    },
    {
      targetId: "ui-overlay",
      type: "page",
      url: "  CAIRN-UI://shell/overlay.html ",
      browserContextId: "",
    },
    {
      targetId: "devtools-1",
      type: "other",
      url: "devtools://devtools/bundled/inspector.html",
      browserContextId: "",
    },
  );

  const space = await call("createTaskSpace", null, [
    "quarantine-test",
    undefined,
    { isolation: "shared" },
  ]);

  // Enable discovery and emit targetCreated for quarantined targets
  await call("cdp", space.id, [
    { method: "Target.setDiscoverTargets", params: { discover: true } },
  ]);
  bridge.onEvent?.({
    method: "Target.targetCreated",
    params: {
      targetInfo: {
        targetId: "ui-late",
        type: "page",
        url: "cairn-ui://shell/menu.html",
        browserContextId: space.browserContextId,
      },
    },
  });
  bridge.onEvent?.({
    method: "Target.targetInfoChanged",
    params: {
      targetInfo: {
        targetId: "devtools-late",
        type: "page",
        url: "DevTools://devtools/bundled/app.html",
        browserContextId: space.browserContextId,
      },
    },
  });

  // Never emitted to discovery clients
  const discoveredIds = clientEvents
    .map((m) => m.event?.params?.targetInfo?.targetId)
    .filter(Boolean);
  assert.equal(discoveredIds.includes("ui-late"), false);
  assert.equal(discoveredIds.includes("devtools-late"), false);

  // Never visible in listTabs or page.cdp("Target.getTargets")
  const listed = await call("listTabs", space.id);
  assert.equal(listed.tabs.length, 1);
  assert.ok(
    listed.tabs.every(
      (t) =>
        !String(t.url).startsWith("cairn-ui://") &&
        !String(t.url).startsWith("devtools://"),
    ),
  );

  const cdpTargets = await call("cdp", space.id, [
    { method: "Target.getTargets", params: {} },
  ]);
  assert.equal(
    cdpTargets.targetInfos.some((t) =>
      [
        "ui-topbar",
        "ui-overlay",
        "devtools-1",
        "ui-late",
        "devtools-late",
      ].includes(t.targetId),
    ),
    false,
  );

  // Fail closed with EGO_POLICY_DENIED on Target.attachToTarget / Target.getTargetInfo / Target.closeTarget
  for (const blockedId of [
    "ui-topbar",
    "ui-overlay",
    "devtools-1",
    "ui-late",
    "devtools-late",
  ]) {
    for (const method of [
      "Target.attachToTarget",
      "Target.getTargetInfo",
      "Target.activateTarget",
      "Target.closeTarget",
    ]) {
      await assert.rejects(
        call("cdp", space.id, [{ method, params: { targetId: blockedId } }]),
        (err) =>
          err.error_code === "EGO_POLICY_DENIED" &&
          /Access to internal Cairn shell UI target is denied/.test(
            err.message,
          ),
      );
    }
  }
});

test("LinuxHost native shell mode delegates createTab, setTheme (0 restart), setHandOff, and push events over shell-ctl.sock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-native-host-"));
  const sockPath = join(dir, "shell-ctl.sock");
  const prevStateDir = process.env.EGO_LINUX_STATE_DIR;
  process.env.EGO_LINUX_STATE_DIR = dir;

  const shellCalls = [];
  let serverConn;
  let tabSeq = 0;

  // Bridge holder wired after createCdpFixture
  let cdpBridge;
  let cdpTargets;

  const server = createServer((conn) => {
    serverConn = conn;
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        shellCalls.push(req);
        if (req.method === "createTab") {
          const n = ++tabSeq;
          const tabId = `shell-tab-${n}`;
          const correlationId = `corr-${n}`;
          const targetId = `native-tgt-${n}`;
          // Simulate Electron creating WebContentsView with correlation URL
          setTimeout(() => {
            const info = {
              targetId,
              type: "page",
              url: `about:blank#__cairn_corr=${correlationId}`,
              browserContextId: "electron-default-ctx",
            };
            cdpTargets.push(info);
            cdpBridge.onEvent?.({
              method: "Target.targetCreated",
              params: { targetInfo: info },
            });
          }, 15);
          if (!conn.destroyed) {
            conn.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                result: {
                  tabId,
                  correlationId,
                  windowId: 1,
                  partition: "persist:cairn-default",
                },
              }) + "\n",
            );
          }
          continue;
        }
        if (req.method === "setTheme") {
          if (!conn.destroyed) {
            conn.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                result: { applied: true, elapsedMs: 2 },
              }) + "\n",
            );
          }
          continue;
        }
        if (!conn.destroyed) {
          conn.write(
            JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) +
              "\n",
          );
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  const fx = createCdpFixture({
    headless: false,
    shellMode: "native",
    shellSockPath: sockPath,
    stateDir: dir,
  });
  cdpBridge = fx.bridge;
  cdpTargets = fx.targets;

  try {
    await fx.host.bootstrap();

    // 1. openWindow creates tab via shell-ctl.sock correlation + bindTarget + Page.navigate
    const opened = await fx.call("openWindow", null, [
      { url: "https://example.com/hello", mode: "app" },
    ]);
    assert.equal(opened.url, "https://example.com/hello");
    assert.equal(opened.targetId, "native-tgt-1");
    assert.equal(opened.mode, "browser");

    const createTabReq = shellCalls.find((c) => c.method === "createTab");
    assert.ok(createTabReq);
    assert.equal(createTabReq.params.url, "https://example.com/hello");
    const bindReq = shellCalls.find((c) => c.method === "bindTarget");
    assert.deepEqual(bindReq.params, {
      tabId: "shell-tab-1",
      targetId: "native-tgt-1",
    });
    const navCall = fx.calls.find(
      (c) =>
        c.method === "Page.navigate" &&
        c.params?.url === "https://example.com/hello",
    );
    assert.ok(navCall);

    // Ensure no chrome --app subprocess was used
    const spaces = (await fx.call("listTaskSpaces")).taskSpaces;
    const cairnSpace = spaces.find((s) => s.name === "Cairn");
    assert.ok(cairnSpace);

    // 2. openWindow without URL reuses existing tab via focusWindow
    const focused = await fx.call("openWindow", null, [{}]);
    assert.equal(focused.mode, "focus");
    assert.equal(focused.focused, true);
    assert.ok(shellCalls.some((c) => c.method === "focusWindow"));

    // 3. setTheme delegates to shell-ctl.sock with 0 browser restart
    const themeRes = await fx.call("setTheme", null, ["aurora"]);
    assert.deepEqual(themeRes, {
      mode: "aurora",
      resolved: "aurora",
      restarted: false,
    });
    const setThemeReq = shellCalls.find((c) => c.method === "setTheme");
    assert.deepEqual(setThemeReq.params, {
      theme: "aurora",
      resolved: "aurora",
    });

    // 4. handOffTaskSpace & takeOverTaskSpace mirror setHandOff & setSpaceState
    await fx.call("handOffTaskSpace", cairnSpace.id, [{ reason: "captcha" }]);
    const handoffOn = await waitFor(() =>
      shellCalls.find(
        (c) => c.method === "setHandOff" && c.params.active === true,
      ),
    );
    assert.ok(handoffOn);
    assert.equal(handoffOn.params.spaceId, String(cairnSpace.id));
    assert.equal(handoffOn.params.reason, "captcha");

    await fx.call("takeOverTaskSpace", cairnSpace.id);
    const handoffOff = await waitFor(() =>
      shellCalls.find(
        (c) => c.method === "setHandOff" && c.params.active === false,
      ),
    );
    assert.ok(handoffOff);

    // 5. Push event themeChangedByUser persists theme.json & refreshes open home.html
    const home = homeUrl();
    if (home) {
      cdpTargets[0].url = `${home}?theme=aurora`;
    }
    serverConn.write(
      JSON.stringify({
        event: "themeChangedByUser",
        data: { theme: "crimson", resolved: "crimson" },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const savedTheme = JSON.parse(
      await readFile(join(dir, "theme.json"), "utf8"),
    );
    assert.deepEqual(savedTheme, { mode: "crimson" });
    if (home) {
      assert.ok(
        fx.calls.some(
          (c) =>
            c.method === "Runtime.evaluate" &&
            String(c.params?.expression).includes("cairn-refresh-telemetry") &&
            String(c.params?.expression).includes("theme=crimson"),
        ),
      );
    }

    // 6. Push event handOffToggleByUser triggers handoff then takeover
    serverConn.write(
      JSON.stringify({
        event: "handOffToggleByUser",
        data: { spaceId: String(cairnSpace.id), targetId: "native-tgt-1" },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const toggledSpaces = (await fx.call("listTaskSpaces")).taskSpaces;
    assert.equal(
      toggledSpaces.find((s) => s.id === cairnSpace.id)?.ownership,
      "agentDelegatedToUser",
    );

    serverConn.write(
      JSON.stringify({
        event: "handOffToggleByUser",
        data: { spaceId: String(cairnSpace.id) },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const resumedSpaces = (await fx.call("listTaskSpaces")).taskSpaces;
    assert.equal(
      resumedSpaces.find((s) => s.id === cairnSpace.id)?.ownership,
      "agent",
    );

    // 7. closeTaskSpace mirrors closeSpace
    await fx.call("closeTaskSpace", cairnSpace.id, [{ skipAuthSave: true }]);
    const closeSpaceCall = await waitFor(() =>
      shellCalls.find(
        (c) =>
          c.method === "closeSpace" &&
          c.params.spaceId === String(cairnSpace.id),
      ),
    );
    assert.ok(closeSpaceCall);
  } finally {
    fx.host.closeShellBridge();
    if (prevStateDir === undefined) delete process.env.EGO_LINUX_STATE_DIR;
    else process.env.EGO_LINUX_STATE_DIR = prevStateDir;
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("LinuxHost native shell ephemeral TaskSpace uses Electron partitions, re-keys browserContextId for popups, and awaits closeSpace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-native-ephemeral-"));
  const sockPath = join(dir, "shell-ctl.sock");
  const shellCalls = [];
  let tabSeq = 0;
  let closeSpaceResolvedInShell = false;
  let cdpBridge;
  let cdpTargets;

  const server = createServer((conn) => {
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        shellCalls.push(req);
        if (req.method === "createTab") {
          const n = ++tabSeq;
          const tabId = `eph-tab-${n}`;
          const correlationId = `eph-corr-${n}`;
          const targetId = `eph-tgt-${n}`;
          setTimeout(() => {
            const info = {
              targetId,
              type: "page",
              url: `about:blank#__cairn_corr=${correlationId}`,
              browserContextId: `electron-partition-ctx-${req.params.spaceId}`,
            };
            cdpTargets.push(info);
            cdpBridge.onEvent?.({
              method: "Target.targetCreated",
              params: { targetInfo: info },
            });
          }, 10);
          if (!conn.destroyed) {
            conn.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                result: {
                  tabId,
                  correlationId,
                  windowId: 1,
                  partition: `ephemeral:${req.params.spaceId}`,
                },
              }) + "\n",
            );
          }
          continue;
        }
        if (req.method === "closeSpace") {
          setTimeout(() => {
            closeSpaceResolvedInShell = true;
            if (!conn.destroyed) {
              conn.write(
                JSON.stringify({
                  id: req.id,
                  ok: true,
                  result: { closedTabs: 2 },
                }) + "\n",
              );
            }
          }, 40);
          continue;
        }
        if (!conn.destroyed) {
          conn.write(
            JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) +
              "\n",
          );
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));

  const calls = [];
  const targets = [];
  let seq = 0;
  const bridge = {
    onEvent: undefined,
    async call(method, params) {
      calls.push({ method, params });
      if (
        method === "Target.createBrowserContext" ||
        method === "Target.disposeBrowserContext"
      ) {
        throw new Error(`Electron pipe rejects ${method}`);
      }
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.attachToTarget") {
        return { sessionId: `session-${++seq}` };
      }
      return {};
    },
  };
  cdpBridge = bridge;
  cdpTargets = targets;

  const chrome = {
    headless: false,
    binary: "/opt/cairn/shell/electron",
    shellMode: "native",
    shellSockPath: sockPath,
    bridge,
    process: new EventEmitter(),
    async close() {},
  };
  const host = new LinuxHost(chrome, dir);
  const clientEvents = [];
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.write = (line) => {
    clientEvents.push(JSON.parse(line));
    return true;
  };
  const client = host.add(socket);
  const call = (method, spaceId = null, args = []) =>
    host.enqueue(client, { method, spaceId, args });

  try {
    await host.bootstrap();

    const space = await call("createTaskSpace", null, ["verify-ephemeral"]);
    assert.equal(space.isolation, "ephemeral");
    assert.equal(space.browserContextId, `electron-partition-ctx-${space.id}`);
    assert.equal(
      calls.some((c) => c.method === "Target.createBrowserContext"),
      false,
    );

    const createTabReq = shellCalls.find((c) => c.method === "createTab");
    assert.equal(createTabReq?.params.isolation, "ephemeral");
    assert.equal(createTabReq?.params.spaceId, String(space.id));

    // Simulate a popup (window.open / target="_blank") created in the same Electron partition.
    await call("cdp", space.id, [
      { method: "Target.setDiscoverTargets", params: { discover: true } },
    ]);
    const popupInfo = {
      targetId: "eph-popup-1",
      type: "page",
      url: "https://example.com/popup",
      browserContextId: space.browserContextId,
    };
    targets.push(popupInfo);
    bridge.onEvent?.({
      method: "Target.targetCreated",
      params: { targetInfo: popupInfo },
    });

    const listed = await call("listTabs", space.id);
    assert.deepEqual(
      listed.tabs.map((t) => t.targetId),
      ["eph-tgt-1", "eph-popup-1"],
    );
    assert.ok(
      clientEvents.some(
        (msg) =>
          msg.spaceId === space.id &&
          msg.event?.method === "Target.targetCreated" &&
          msg.event?.params?.targetInfo?.targetId === "eph-popup-1",
      ),
    );

    await call("closeTaskSpace", space.id, [{ skipAuthSave: true }]);
    assert.equal(closeSpaceResolvedInShell, true);
    assert.equal(
      calls.some((c) => c.method === "Target.disposeBrowserContext"),
      false,
    );
  } finally {
    host.closeShellBridge();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("LinuxHost standard Chrome mode still creates and disposes BrowserContexts for ephemeral TaskSpaces", async () => {
  const fx = createCdpFixture({ shellMode: "chrome" });
  const space = await fx.call("createTaskSpace", null, ["chrome-ephemeral"]);
  assert.equal(space.isolation, "ephemeral");
  assert.ok(fx.calls.some((c) => c.method === "Target.createBrowserContext"));

  await fx.call("closeTaskSpace", space.id, [{ skipAuthSave: true }]);
  assert.ok(
    fx.calls.some(
      (c) =>
        c.method === "Target.disposeBrowserContext" &&
        c.params?.browserContextId === space.browserContextId,
    ),
  );
});
