// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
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
import { join } from "node:path";
import {
  LinuxHost,
  shouldAutoRecoverChrome,
} from "../../dist/src/linux/host.js";
import { HOST_VERSION } from "../../dist/src/linux/host-version.js";
import { openChromeAppSocket } from "../../dist/src/linux/launcher.js";
import { BrowserWatchdog } from "../../dist/src/linux/supervisor.js";
import * as daemon from "../../dist/src/linux/host.js";
import { homeUrl } from "../../dist/src/linux/assets.js";
function fixture(headless = false, stateDir = "") {
  const calls = [];
  const targets = [];
  let sequence = 0;
  const chrome = {
    headless,
    bridge: {
      async call(method, params, sessionId) {
        calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
        if (method === "Target.createBrowserContext")
          return { browserContextId: `ctx-${++sequence}` };
        if (method === "Target.createTarget") {
          const target = {
            targetId: `tab-${++sequence}`,
            browserContextId: params.browserContextId,
            type: "page",
          };
          targets.push(target);
          return { targetId: target.targetId };
        }
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget")
          return { sessionId: `session-${++sequence}` };
        return {};
      },
    },
  };
  const host = new LinuxHost(chrome, stateDir);
  function client() {
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    return host.add(socket);
  }
  const a = client(),
    b = client();
  const call = (client, method, spaceId = null, args = []) =>
    host.enqueue(client, { method, spaceId, args });
  return { calls, targets, host, a, b, call, chrome };
}
test("target inventories and sessions cannot cross task or client boundaries", async () => {
  const { a, b, call } = fixture();
  const x = await call(a, "createTaskSpace", null, ["x"]);
  const y = await call(b, "createTaskSpace", null, ["y"]);
  const tab = (await call(a, "listTabs", x.id)).tabs[0].targetId;
  assert.equal((await call(a, "listTabs", x.id)).tabs.length, 1);
  await assert.rejects(
    call(b, "cdp", y.id, [
      { method: "Target.attachToTarget", params: { targetId: tab } },
    ]),
    { error_code: "EGO_WEB_CONTENTS_UNAVAILABLE" },
  );
  const { sessionId } = await call(a, "cdp", x.id, [
    { method: "Target.attachToTarget", params: { targetId: tab } },
  ]);
  for (const [client, task] of [
    [b, x.id],
    [a, y.id],
  ])
    await assert.rejects(
      call(client, "cdp", task, [{ method: "Runtime.evaluate", sessionId }]),
      { error_code: "EGO_CDP_SEND_FAILED" },
    );
  for (const method of [
    "Target.attachToBrowserTarget",
    "Target.sendMessageToTarget",
    "Browser.close",
  ])
    await assert.rejects(call(a, "cdp", x.id, [{ method, sessionId }]), {
      error_code: "EGO_CDP_SEND_FAILED",
    });
  for (const method of ["Storage.getCookies", "Target.exposeDevToolsProtocol"])
    await assert.rejects(call(a, "cdp", x.id, [{ method, sessionId }]), {
      error_code: "EGO_POLICY_DENIED",
    });
});
test("handoff blocks APIs and existing CDP sessions across clients until takeover", async () => {
  const { a, b, call } = fixture();
  const task = await call(a, "createTaskSpace", null, ["handoff"]);
  const targetId = (await call(a, "listTabs", task.id)).tabs[0].targetId;
  const { sessionId } = await call(a, "cdp", task.id, [
    { method: "Target.attachToTarget", params: { targetId } },
  ]);
  await call(b, "handOffTaskSpace", task.id);
  for (const method of [
    "listTabs",
    "createTab",
    "snapshot",
    "closeTaskSpace",
    "completeTaskSpace",
    "cdp",
  ])
    await assert.rejects(
      call(
        a,
        method,
        task.id,
        method === "cdp" ? [{ method: "Runtime.evaluate", sessionId }] : [],
      ),
      { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
    );
  await call(b, "takeOverTaskSpace", task.id);
  assert.equal((await call(b, "listTabs", task.id)).tabs.length, 1);
  await assert.rejects(
    call(a, "cdp", task.id, [{ method: "Runtime.evaluate", sessionId }]),
    { error_code: "EGO_CDP_SEND_FAILED" },
  );
});
test("headless handoff fails explicitly and preserves agent control", async () => {
  const { a, call } = fixture(true);
  const task = await call(a, "createTaskSpace", null, ["headless"]);
  await assert.rejects(
    call(a, "handOffTaskSpace", task.id),
    /headed Linux host/,
  );
  assert.equal((await call(a, "listTabs", task.id)).tabs.length, 1);
});

test("dialog handling proceeds while another CDP response is pending", async () => {
  const { a, call, chrome } = fixture();
  const task = await call(a, "createTaskSpace", null, ["dialog"]);
  const targetId = (await call(a, "listTabs", task.id)).tabs[0].targetId;
  const { sessionId } = await call(a, "cdp", task.id, [
    { method: "Target.attachToTarget", params: { targetId } },
  ]);
  const original = chrome.bridge.call;
  let release;
  let started;
  const running = new Promise((resolve) => (started = resolve));
  chrome.bridge.call = (method, ...args) => {
    if (method === "Runtime.evaluate") {
      started();
      return new Promise((resolve) => (release = resolve));
    }
    return original(method, ...args);
  };
  const evaluate = call(a, "cdp", task.id, [
    { method: "Runtime.evaluate", sessionId },
  ]);
  await running;
  let timer;
  try {
    await Promise.race([
      call(a, "cdp", task.id, [
        {
          method: "Page.handleJavaScriptDialog",
          params: { accept: true },
          sessionId,
        },
      ]),
      new Promise(
        (_, reject) =>
          (timer = setTimeout(
            () =>
              reject(
                new Error("dialog handler was blocked by pending evaluation"),
              ),
            500,
          )),
      ),
    ]);
  } finally {
    clearTimeout(timer);
    release({});
    await evaluate;
  }
});

test("active tabs persist across clients and fall back after target destruction", async () => {
  const { a, b, call, chrome, targets } = fixture();
  const task = await call(a, "createTaskSpace", null, ["active"]);
  const created = await call(a, "createTab", task.id, ["about:blank"]);
  assert.equal(
    (await call(b, "listTabs", task.id)).tabs.find((t) => t.active).targetId,
    created.targetId,
  );
  targets.splice(
    targets.findIndex((t) => t.targetId === created.targetId),
    1,
  );
  chrome.bridge.onEvent({
    method: "Target.targetDestroyed",
    params: { targetId: created.targetId },
  });
  assert.equal(
    (await call(b, "listTabs", task.id)).tabs.filter((t) => t.active).length,
    1,
  );
});

test("root detach events reach only the owning client and revoke child sessions", async () => {
  const { a, b, call, chrome } = fixture();
  const task = await call(a, "createTaskSpace", null, ["detach"]);
  const targetId = (await call(a, "listTabs", task.id)).tabs[0].targetId;
  const { sessionId } = await call(a, "cdp", task.id, [
    { method: "Target.attachToTarget", params: { targetId } },
  ]);
  const receivedA = [],
    receivedB = [];
  a.socket.write = (text) => receivedA.push(JSON.parse(text));
  b.socket.write = (text) => receivedB.push(JSON.parse(text));
  chrome.bridge.onEvent({
    method: "Target.attachedToTarget",
    sessionId,
    params: { sessionId: "child", targetInfo: { targetId: "worker" } },
  });
  chrome.bridge.onEvent({
    method: "Target.detachedFromTarget",
    params: { sessionId },
  });
  assert.equal(receivedA.at(-1).event.method, "Target.detachedFromTarget");
  assert.equal(receivedB.length, 0);
  for (const id of [sessionId, "child"])
    await assert.rejects(
      call(a, "cdp", task.id, [{ method: "Runtime.evaluate", sessionId: id }]),
      { error_code: "EGO_CDP_SEND_FAILED" },
    );
});

test("download cancellation forces the selected context", async () => {
  const { a, call, calls } = fixture();
  const task = await call(a, "createTaskSpace", null, ["download"]);
  await call(a, "cdp", task.id, [
    {
      method: "Browser.cancelDownload",
      params: { guid: "download-id", browserContextId: "foreign" },
    },
  ]);
  assert.deepEqual(calls.at(-1), {
    method: "Browser.cancelDownload",
    params: { guid: "download-id", browserContextId: task.browserContextId },
  });
});

test("handoff revokes a pending snapshot without blocking the control queue", async () => {
  const { a, call, chrome } = fixture();
  const task = await call(a, "createTaskSpace", null, ["snapshot"]);
  const original = chrome.bridge.call;
  let release, started;
  const running = new Promise((resolve) => (started = resolve));
  chrome.bridge.call = (method, ...args) => {
    if (method === "Accessibility.enable") {
      started();
      return new Promise((resolve) => (release = resolve));
    }
    return original(method, ...args);
  };
  const pending = call(a, "snapshot", task.id);
  const rejected = assert.rejects(pending, {
    error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
  });
  await running;
  let timer;
  try {
    await Promise.race([
      call(a, "handOffTaskSpace", task.id),
      new Promise(
        (_, reject) =>
          (timer = setTimeout(
            () => reject(new Error("snapshot blocked handoff")),
            500,
          )),
      ),
    ]);
  } finally {
    clearTimeout(timer);
    release({});
    await rejected;
  }
  assert.equal(a.sessions.size, 0);
});

test("disconnected clients cannot execute queued work", async () => {
  const { a, call, calls } = fixture();
  a.socket.destroyed = true;
  await assert.rejects(call(a, "createTaskSpace", null, ["disconnected"]), {
    error_code: "EGO_TASK_HOST_DISCONNECTED",
  });
  assert.equal(calls.length, 0);
});

const axTree = () => ({
  nodes: [
    {
      nodeId: "1",
      role: { value: "rootWebArea" },
      name: { value: "" },
      backendDOMNodeId: 10,
      childIds: ["2"],
    },
    {
      nodeId: "2",
      role: { value: "button" },
      name: { value: "Save" },
      backendDOMNodeId: 11,
      childIds: [],
    },
  ],
});

function withAxTree(chrome) {
  const original = chrome.bridge.call;
  chrome.bridge.call = (method, params, sessionId) =>
    method === "Accessibility.getFullAXTree"
      ? Promise.resolve(axTree())
      : original(method, params, sessionId);
  return original;
}

test("page targets are prewarmed once and snapshots reuse that session", async () => {
  const { a, call, calls, chrome, targets } = fixture();
  const task = await call(a, "createTaskSpace", null, ["ax"]);
  const target = targets.find(
    (t) => t.browserContextId === task.browserContextId,
  );
  chrome.bridge.onEvent({
    method: "Target.targetCreated",
    params: { targetInfo: target },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const attaches = calls.filter((c) => c.method === "Target.attachToTarget");
  assert.equal(attaches.length, 1);
  assert.deepEqual(attaches[0].params, {
    targetId: target.targetId,
    flatten: true,
  });
  const enable = calls.find((c) => c.method === "Accessibility.enable");
  assert.ok(enable.sessionId);
  withAxTree(chrome);
  const snapshot = await call(a, "snapshot", task.id, []);
  assert.match(snapshot.content, /button "Save" \[ref=11\]/);
  assert.equal(
    calls.filter((c) => c.method === "Target.attachToTarget").length,
    1,
  );
});

test("a lost AX session is recreated once and the snapshot is retried", async () => {
  const { a, call, calls, chrome, targets } = fixture();
  const task = await call(a, "createTaskSpace", null, ["ax-retry"]);
  const target = targets.find(
    (t) => t.browserContextId === task.browserContextId,
  );
  chrome.bridge.onEvent({
    method: "Target.targetCreated",
    params: { targetInfo: target },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  withAxTree(chrome);
  const original = chrome.bridge.call;
  let failed = false;
  chrome.bridge.call = (method, params, sessionId) => {
    if (method === "Accessibility.getFullAXTree" && !failed) {
      failed = true;
      return Promise.reject(new Error("Session with given id not found."));
    }
    return original(method, params, sessionId);
  };
  const snapshot = await call(a, "snapshot", task.id, []);
  assert.match(snapshot.content, /button "Save"/);
  assert.equal(
    calls.filter((c) => c.method === "Target.attachToTarget").length,
    2,
  );
});

test("destroying a prewarmed target clears its session", async () => {
  const { a, call, calls, chrome, targets } = fixture();
  const task = await call(a, "createTaskSpace", null, ["ax-destroy"]);
  const target = targets.find(
    (t) => t.browserContextId === task.browserContextId,
  );
  chrome.bridge.onEvent({
    method: "Target.targetCreated",
    params: { targetInfo: target },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  chrome.bridge.onEvent({
    method: "Target.targetDestroyed",
    params: { targetId: target.targetId },
  });
  withAxTree(chrome);
  await call(a, "snapshot", task.id, []);
  assert.equal(
    calls.filter((c) => c.method === "Target.attachToTarget").length,
    2,
  );
});

test("handing a space back derives the prewarmed session", async () => {
  const { a, call, calls, chrome, targets } = fixture();
  const task = await call(a, "createTaskSpace", null, ["ax-handoff"]);
  const target = targets.find(
    (t) => t.browserContextId === task.browserContextId,
  );
  chrome.bridge.onEvent({
    method: "Target.targetCreated",
    params: { targetInfo: { ...target, type: "page" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const session = calls.find(
    (c) => c.method === "Accessibility.enable",
  ).sessionId;
  await call(a, "handOffTaskSpace", task.id);
  assert.ok(
    calls.some(
      (c) =>
        c.method === "Target.detachFromTarget" &&
        c.params.sessionId === session,
    ),
  );
});

test("EGO_AX_PREWARM=0 leaves page targets alone", async () => {
  const saved = process.env.EGO_AX_PREWARM;
  process.env.EGO_AX_PREWARM = "0";
  try {
    const { a, call, calls, chrome, targets } = fixture();
    const task = await call(a, "createTaskSpace", null, ["ax-off"]);
    const target = targets.find(
      (t) => t.browserContextId === task.browserContextId,
    );
    chrome.bridge.onEvent({
      method: "Target.targetCreated",
      params: { targetInfo: target },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      calls.filter((c) => c.method === "Target.attachToTarget").length,
      0,
    );
  } finally {
    if (saved === undefined) delete process.env.EGO_AX_PREWARM;
    else process.env.EGO_AX_PREWARM = saved;
  }
});

function withVersion(chrome, ua) {
  const original = chrome.bridge.call;
  chrome.bridge.call = (method, params, sessionId) =>
    method === "Browser.getVersion"
      ? Promise.resolve({ product: "Chrome/158.0.8127.36", userAgent: ua })
      : original(method, params, sessionId);
  return original;
}

async function prewarmPage(fixtureParts) {
  const { a, call, chrome, targets } = fixtureParts;
  const task = await call(a, "createTaskSpace", null, ["ua"]);
  const target = targets.find(
    (item) => item.browserContextId === task.browserContextId,
  );
  chrome.bridge.onEvent({
    method: "Target.targetCreated",
    params: { targetInfo: { ...target, type: "page" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  return task;
}

test("headless pages get a Chrome UA override with matching metadata", async () => {
  const parts = fixture(true);
  withVersion(
    parts.chrome,
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.8127.36 Safari/537.36",
  );
  await prewarmPage(parts);
  const override = parts.calls.find(
    (call) => call.method === "Emulation.setUserAgentOverride",
  );
  assert.ok(override, "expected a UA override");
  assert.doesNotMatch(override.params.userAgent, /HeadlessChrome/);
  assert.match(override.params.userAgent, /Chrome\/158\.0\.8127\.36/);
  assert.equal(override.params.platform, "Linux x86_64");
  assert.equal(override.params.acceptLanguage, "en-US");
  const metadata = override.params.userAgentMetadata;
  assert.equal(metadata.platform, "Linux");
  assert.equal(metadata.architecture, "x86");
  assert.equal(metadata.bitness, "64");
  assert.equal(metadata.mobile, false);
  assert.ok(!JSON.stringify(metadata).includes("Headless"));
  assert.deepEqual(
    metadata.brands.map((brand) => brand.version),
    ["158", "158", "99"],
  );
});

test("a headed page keeps its UA, and UA_OVERRIDE=0 disables the rewrite", async () => {
  const headed = fixture(false);
  withVersion(
    headed.chrome,
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.36 Safari/537.36",
  );
  await prewarmPage(headed);
  assert.ok(
    !headed.calls.some(
      (call) => call.method === "Emulation.setUserAgentOverride",
    ),
  );

  const saved = process.env.EGO_BROWSER_UA_OVERRIDE;
  process.env.EGO_BROWSER_UA_OVERRIDE = "0";
  try {
    const headless = fixture(true);
    withVersion(
      headless.chrome,
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.8127.36 Safari/537.36",
    );
    await prewarmPage(headless);
    assert.ok(
      !headless.calls.some(
        (call) => call.method === "Emulation.setUserAgentOverride",
      ),
    );
  } finally {
    if (saved === undefined) delete process.env.EGO_BROWSER_UA_OVERRIDE;
    else process.env.EGO_BROWSER_UA_OVERRIDE = saved;
  }
});

test("timezone and locale overrides follow the environment", async () => {
  const saved = {
    timezone: process.env.EGO_BROWSER_TIMEZONE,
    locale: process.env.EGO_BROWSER_LOCALE,
  };
  process.env.EGO_BROWSER_TIMEZONE = "America/New_York";
  process.env.EGO_BROWSER_LOCALE = "zh-CN";
  try {
    const parts = fixture(true);
    withVersion(
      parts.chrome,
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.8127.36 Safari/537.36",
    );
    await prewarmPage(parts);
    const timezone = parts.calls.find(
      (call) => call.method === "Emulation.setTimezoneOverride",
    );
    assert.deepEqual(timezone.params, { timezoneId: "America/New_York" });
    const locale = parts.calls.find(
      (call) => call.method === "Emulation.setLocaleOverride",
    );
    assert.deepEqual(locale.params, { locale: "zh-CN" });
    const override = parts.calls.find(
      (call) => call.method === "Emulation.setUserAgentOverride",
    );
    assert.equal(override.params.acceptLanguage, "zh-CN");
  } finally {
    if (saved.timezone === undefined) delete process.env.EGO_BROWSER_TIMEZONE;
    else process.env.EGO_BROWSER_TIMEZONE = saved.timezone;
    if (saved.locale === undefined) delete process.env.EGO_BROWSER_LOCALE;
    else process.env.EGO_BROWSER_LOCALE = saved.locale;
  }
});

test("balanced cdp policy rejects cookie, download, fetch and unsafe uploads", async () => {
  const saved = process.env.EGO_BROWSER_SECURITY;
  process.env.EGO_BROWSER_SECURITY = "balanced";
  try {
    const { a, call } = fixture();
    const task = await call(a, "createTaskSpace", null, ["policy"]);
    const targetId = (await call(a, "listTabs", task.id)).tabs[0].targetId;
    const { sessionId } = await call(a, "cdp", task.id, [
      { method: "Target.attachToTarget", params: { targetId } },
    ]);
    for (const method of [
      "Page.setDownloadBehavior",
      "Page.setInterceptFileChooserDialog",
      "Network.setCookie",
      "Network.setCookies",
      "Network.deleteCookies",
      "Fetch.enable",
      "Security.setIgnoreCertificateErrors",
    ])
      await assert.rejects(
        call(a, "cdp", task.id, [{ method, sessionId, params: {} }]),
        { error_code: "EGO_POLICY_DENIED" },
        method,
      );
    await assert.rejects(
      call(a, "cdp", task.id, [
        {
          method: "DOM.setFileInputFiles",
          sessionId,
          params: { files: ["/etc/shadow"] },
        },
      ]),
      { error_code: "EGO_POLICY_DENIED" },
    );
  } finally {
    if (saved === undefined) delete process.env.EGO_BROWSER_SECURITY;
    else process.env.EGO_BROWSER_SECURITY = saved;
  }
});

test("strict cdp policy ignores eval opt-in and blocks network domains", async () => {
  const saved = process.env.EGO_BROWSER_SECURITY;
  const savedEval = process.env.EGO_BROWSER_ALLOW_EVAL;
  process.env.EGO_BROWSER_SECURITY = "strict";
  process.env.EGO_BROWSER_ALLOW_EVAL = "1";
  try {
    const { a, call } = fixture();
    const task = await call(a, "createTaskSpace", null, ["strict"]);
    const targetId = (await call(a, "listTabs", task.id)).tabs[0].targetId;
    const { sessionId } = await call(a, "cdp", task.id, [
      { method: "Target.attachToTarget", params: { targetId } },
    ]);
    for (const method of [
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Network.enable",
      "Fetch.enable",
      "Page.setDownloadBehavior",
      "Page.setBypassCSP",
    ])
      await assert.rejects(
        call(a, "cdp", task.id, [
          {
            method,
            sessionId,
            params:
              method === "Runtime.callFunctionOn"
                ? { functionDeclaration: "function(){return 1}" }
                : { expression: "1" },
          },
        ]),
        { error_code: "EGO_POLICY_DENIED" },
        method,
      );
  } finally {
    if (saved === undefined) delete process.env.EGO_BROWSER_SECURITY;
    else process.env.EGO_BROWSER_SECURITY = saved;
    if (savedEval === undefined) delete process.env.EGO_BROWSER_ALLOW_EVAL;
    else process.env.EGO_BROWSER_ALLOW_EVAL = savedEval;
  }
});

test("download behavior is allowed only inside the host download root", async () => {
  const saved = process.env.EGO_BROWSER_SECURITY;
  process.env.EGO_BROWSER_SECURITY = "balanced";
  const stateDir = await mkdtemp(join(tmpdir(), "host-policy-"));
  try {
    const { a, call } = fixture(false, stateDir);
    const task = await call(a, "createTaskSpace", null, ["downloads"]);
    const targetId = (await call(a, "listTabs", task.id)).tabs[0].targetId;
    const { sessionId } = await call(a, "cdp", task.id, [
      { method: "Target.attachToTarget", params: { targetId } },
    ]);
    const root = join(stateDir, "downloads");
    await call(a, "cdp", task.id, [
      {
        method: "Page.setDownloadBehavior",
        sessionId,
        params: { behavior: "allowAndName", downloadPath: root },
      },
    ]);
    await call(a, "cdp", task.id, [
      {
        method: "Page.setDownloadBehavior",
        sessionId,
        params: { behavior: "default" },
      },
    ]);
    await assert.rejects(
      call(a, "cdp", task.id, [
        {
          method: "Page.setDownloadBehavior",
          sessionId,
          params: { behavior: "allow", downloadPath: "/tmp" },
        },
      ]),
      { error_code: "EGO_POLICY_DENIED" },
    );
    await call(a, "cdp", task.id, [
      {
        method: "Page.setInterceptFileChooserDialog",
        sessionId,
        params: { enabled: true },
      },
    ]);
  } finally {
    if (saved === undefined) delete process.env.EGO_BROWSER_SECURITY;
    else process.env.EGO_BROWSER_SECURITY = saved;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("sampleMemory prefers Linux PSS via chrome pid and falls back to CDP estimate when unavailable", async () => {
  const mkHost = (chromeOverrides, readProcFile) => {
    const calls = [];
    const targets = [];
    let sequence = 0;
    const chrome = {
      headless: true,
      ...chromeOverrides,
      bridge: {
        async call(method, params = {}) {
          calls.push({ method, params });
          if (method === "Target.createBrowserContext")
            return { browserContextId: `ctx-${++sequence}` };
          if (method === "Target.createTarget") {
            const target = {
              targetId: `tab-${++sequence}`,
              browserContextId: params.browserContextId,
              type: "page",
            };
            targets.push(target);
            return { targetId: target.targetId };
          }
          if (method === "Target.getTargets") return { targetInfos: targets };
          if (method === "Target.attachToTarget")
            return { sessionId: `session-${++sequence}` };
          if (method === "Performance.getMetrics")
            return {
              metrics: [{ name: "JSHeapUsedSize", value: 12 * 1024 * 1024 }],
            };
          if (method === "Memory.getDOMCounters")
            return { nodes: 1024, jsEventListeners: 0 };
          return {};
        },
      },
    };
    const host = new LinuxHost(chrome, "", { readProcFile });
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);
    const call = (method, spaceId = null, args = []) =>
      host.enqueue(client, { method, spaceId, args });
    return { calls, host, call };
  };

  // 1) When chrome.pid is known and smaps_rollup succeeds, PSS wins over CDP estimate.
  const pssPaths = [];
  const pssFixture = mkHost({ pid: 4242 }, async (path) => {
    pssPaths.push(path);
    return "Rss: 65536 kB\nPss: 32768 kB\n";
  });
  const s1 = await pssFixture.call("createTaskSpace", null, ["pss-ok"]);
  const t1 = (await pssFixture.call("listTabs", s1.id)).tabs[0].targetId;
  const { sessionId: ses1 } = await pssFixture.call("cdp", s1.id, [
    { method: "Target.attachToTarget", params: { targetId: t1 } },
  ]);
  await pssFixture.call("cdp", s1.id, [
    { method: "Page.captureScreenshot", sessionId: ses1 },
  ]);
  const report1 = await pssFixture.call("quota", s1.id);
  assert.deepEqual(pssPaths, ["/proc/4242/smaps_rollup"]);
  assert.equal(report1.memoryBytes, 32768 * 1024);
  assert.equal(report1.memorySource, "pss");
  assert.equal(
    pssFixture.calls.some((c) => c.method === "Performance.getMetrics"),
    false,
  );

  // 2) When chrome.child.pid fails /proc read (ENOENT), falls back seamlessly to CDP estimate.
  const fallbackFixture = mkHost({ child: { pid: 9999 } }, async () => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  const s2 = await fallbackFixture.call("createTaskSpace", null, [
    "pss-fallback",
  ]);
  const t2 = (await fallbackFixture.call("listTabs", s2.id)).tabs[0].targetId;
  const { sessionId: ses2 } = await fallbackFixture.call("cdp", s2.id, [
    { method: "Target.attachToTarget", params: { targetId: t2 } },
  ]);
  await fallbackFixture.call("cdp", s2.id, [
    { method: "Page.captureScreenshot", sessionId: ses2 },
  ]);
  const report2 = await fallbackFixture.call("quota", s2.id);
  assert.equal(report2.memoryBytes, 12 * 1024 * 1024 + 1024 * 1024);
  assert.equal(report2.memorySource, "cdp");
});

test("memory >= 120% quota reclaims only >=60s idle background tabs, preserves active/fresh tabs, and logs audit", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "host-reclaim-"));
  const savedQuotaEnv = process.env.EGO_QUOTA;
  try {
    let clock = 1_000_000;
    let currentPssKb = 100 * 1024; // 100 MiB initially
    const targets = [];
    const closedTargets = [];
    let sequence = 0;
    const chrome = {
      headless: true,
      process: { pid: 7777 },
      bridge: {
        async call(method, params = {}) {
          if (method === "Target.createBrowserContext")
            return { browserContextId: `ctx-${++sequence}` };
          if (method === "Target.createTarget") {
            const target = {
              targetId: `tab-${++sequence}`,
              browserContextId: params.browserContextId,
              type: "page",
            };
            targets.push(target);
            return { targetId: target.targetId };
          }
          if (method === "Target.getTargets") return { targetInfos: targets };
          if (method === "Target.attachToTarget")
            return { sessionId: `session-${++sequence}` };
          if (method === "Target.closeTarget") {
            closedTargets.push(params.targetId);
            const idx = targets.findIndex(
              (t) => t.targetId === params.targetId,
            );
            if (idx >= 0) targets.splice(idx, 1);
            return { success: true };
          }
          return {};
        },
      },
    };
    const host = new LinuxHost(chrome, stateDir, {
      now: () => clock,
      readProcFile: async () => `Pss: ${currentPssKb} kB\n`,
    });
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);
    const call = (method, spaceId = null, args = []) =>
      host.enqueue(client, { method, spaceId, args });

    const quotaBytes = 100 * 1024 * 1024;
    const space = await call("createTaskSpace", null, [
      "reclaim-space",
      { quota: { tabs: 8, memoryBytes: quotaBytes } },
    ]);
    // t1 is initial tab; create t2 (idle), t3 (idle), t4 (active).
    const t1 = (await call("listTabs", space.id)).tabs[0].targetId;
    const t2 = (await call("createTab", space.id, ["about:blank"])).targetId;
    const t3 = (await call("createTab", space.id, ["about:blank"])).targetId;
    const t4 = (await call("createTab", space.id, ["about:blank"])).targetId;
    const { sessionId: s4 } = await call("cdp", space.id, [
      { method: "Target.attachToTarget", params: { targetId: t4 } },
    ]);

    // Advance 40s and perform a CDP action on t1 so t1 is recently used (<60s at reclaim time).
    clock += 40_000;
    const { sessionId: s1 } = await call("cdp", space.id, [
      { method: "Target.attachToTarget", params: { targetId: t1 } },
    ]);
    await call("cdp", space.id, [
      {
        method: "Runtime.evaluate",
        sessionId: s1,
        params: { expression: "1+1" },
      },
    ]);

    // Advance another 30s: now t2 and t3 are 70s idle (>=60s), t1 is 30s idle (<60s), t4 is active.
    clock += 30_000;

    // At 115% quota (<120%), no reclaim should occur even under warn mode.
    process.env.EGO_QUOTA = "warn";
    currentPssKb = 115 * 1024;
    await call("cdp", space.id, [
      { method: "Page.captureScreenshot", sessionId: s4 },
    ]);
    assert.deepEqual(closedTargets, []);

    // Advance 11s past sample cache window and spike PSS to 125% (>=120%).
    clock += 11_000; // t1 is now 41s idle (<60s), t2 and t3 are 81s idle (>=60s).
    currentPssKb = 125 * 1024;
    await call("cdp", space.id, [
      { method: "Page.captureScreenshot", sessionId: s4 },
    ]);

    assert.deepEqual(closedTargets.sort(), [t2, t3].sort());
    const remainingIds = (await call("listTabs", space.id)).tabs.map(
      (t) => t.targetId,
    );
    assert.deepEqual(remainingIds.sort(), [t1, t4].sort());

    const auditText = await readFile(
      join(stateDir, "audit", "audit.jsonl"),
      "utf8",
    );
    assert.match(auditText, /"action":"quota\.reclaim"/);
    assert.match(auditText, /"kind":"pss"/);
    assert.match(auditText, /"count":2/);

    // If memory stays > 100% even with only active/fresh tabs, normal enforcement still rejects.
    delete process.env.EGO_QUOTA;
    clock += 11_000;
    await assert.rejects(
      call("cdp", space.id, [
        { method: "Page.captureScreenshot", sessionId: s4 },
      ]),
      { error_code: "EGO_QUOTA_EXCEEDED" },
    );
  } finally {
    if (savedQuotaEnv === undefined) delete process.env.EGO_QUOTA;
    else process.env.EGO_QUOTA = savedQuotaEnv;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("openAppWindow validates schemes, falls back headless, and opens shared app shell when headed", async () => {
  const headless = fixture(true);
  const hSpace = await headless.call(headless.a, "createTaskSpace", null, [
    "Cairn",
    { isolation: "shared" },
  ]);
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "-bad", 123]) {
    await assert.rejects(
      headless.call(headless.a, "openAppWindow", hSpace.id, [bad]),
      { error_code: "EGO_INVALID_ARGUMENT" },
    );
  }
  const hRes = await headless.call(headless.a, "openAppWindow", hSpace.id, [
    "https://example.com",
  ]);
  assert.equal(hRes.mode, "browser");
  assert.ok(hRes.targetId);

  const dir = await mkdtemp(join(tmpdir(), "cairn-host-app-"));
  try {
    const okBin = join(dir, "chrome-ok");
    const launchedFlag = join(dir, "launched");
    await writeFile(okBin, `#!/bin/sh\ntouch "${launchedFlag}"\nexit 0\n`);
    await chmod(okBin, 0o755);

    const targets = [];
    const attachedTargets = [];
    let seq = 0;
    const chrome = {
      headless: false,
      binary: okBin,
      profileDir: join(dir, "profile"),
      bridge: {
        async call(method, params = {}) {
          if (method === "Target.createBrowserContext")
            return { browserContextId: `ctx-${++seq}` };
          if (method === "Target.createTarget") {
            const target = {
              targetId: `tab-${++seq}`,
              browserContextId: params.browserContextId,
              url: params.url,
              type: "page",
            };
            targets.push(target);
            return { targetId: target.targetId };
          }
          if (method === "Target.getTargets") {
            if (
              existsSync(launchedFlag) &&
              !targets.some((t) => t.targetId === "app-win-1")
            ) {
              targets.push({
                targetId: "app-win-1",
                browserContextId: "default-ctx",
                type: "page",
                url: "https://example.com/app",
              });
            }
            return { targetInfos: targets };
          }
          if (method === "Target.attachToTarget") {
            attachedTargets.push(params.targetId);
            return { sessionId: `session-${++seq}` };
          }
          return {};
        },
      },
    };
    const host = new LinuxHost(chrome, "");
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);
    const call = (method, spaceId = null, args = []) =>
      host.enqueue(client, { method, spaceId, args });

    const shared = await call("createTaskSpace", null, [
      "Cairn",
      { isolation: "shared" },
    ]);
    const opened = await call("openAppWindow", shared.id, [
      "https://example.com/app",
    ]);
    assert.deepEqual(opened, { targetId: "app-win-1", mode: "app" });

    // Shared-context home.html tabs report Chrome's real default browserContextId
    // rather than ""; Target.targetInfoChanged must still attach AX/Page events.
    const home = homeUrl();
    assert.ok(home);
    chrome.bridge.onEvent({
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: {
          targetId: "shared-home-1",
          browserContextId: "default-ctx",
          type: "page",
          url: `${home}?shell=app&theme=dark`,
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(attachedTargets.includes("shared-home-1"));

    const failBin = join(dir, "chrome-fail");
    await writeFile(failBin, "#!/bin/sh\nexit 1\n");
    await chmod(failBin, 0o755);
    chrome.binary = failBin;
    const fallback = await call("openAppWindow", shared.id, [
      "https://example.com/fallback",
    ]);
    assert.equal(fallback.mode, "browser");
    assert.ok(fallback.targetId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HOST_VERSION is 6 and createTaskSpace honors deferInitialTab on shared spaces", async () => {
  assert.equal(HOST_VERSION, "6");
  const { a, call, calls } = fixture(true);
  const hello = await call(a, "hello");
  assert.equal(hello.hostVersion, "6");

  const deferred = await call(a, "createTaskSpace", null, [
    "Cairn",
    { isolation: "shared", deferInitialTab: true },
  ]);
  assert.equal((await call(a, "listTabs", deferred.id)).tabs.length, 0);
  assert.equal(
    calls.some((entry) => entry.method === "Target.createTarget"),
    false,
  );

  const defaultShared = await call(a, "createTaskSpace", null, [
    "DefaultShared",
    { isolation: "shared" },
  ]);
  assert.equal((await call(a, "listTabs", defaultShared.id)).tabs.length, 1);
});

test("openChromeAppSocket sends ProcessSingleton START wire format and falls back on errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sock-"));
  try {
    const profileDir = join(dir, "profile");
    const binary = "/usr/bin/google-chrome";
    const url = "https://example.com/app";
    await chmod(dir, 0o700);

    // Missing SingletonSocket -> ENOENT fallback
    assert.equal(await openChromeAppSocket(profileDir, binary, url, 25), false);

    await mkdir(profileDir, { recursive: true });
    const sockFile = join(dir, "real.sock");
    const linkPath = join(profileDir, "SingletonSocket");
    await symlink(sockFile, linkPath);

    // Dead socket -> ECONNREFUSED/ENOENT fallback
    assert.equal(await openChromeAppSocket(profileDir, binary, url, 25), false);

    let receivedPayload = "";
    let serverBehavior = "ack";
    const conns = new Set();
    const server = createServer({ allowHalfOpen: true }, (conn) => {
      conns.add(conn);
      conn.on("close", () => conns.delete(conn));
      const chunks = [];
      conn.on("data", (chunk) => chunks.push(chunk));
      conn.on("end", () => {
        receivedPayload = Buffer.concat(chunks).toString("utf8");
        if (serverBehavior === "ack") {
          conn.end("ACK\0");
        } else if (serverBehavior === "delayed-ack") {
          setTimeout(() => {
            if (!conn.destroyed) conn.end("ACK\0");
          }, 100);
        } else if (serverBehavior === "nak") {
          conn.end("NAK\0");
        }
        // "hang": do not respond so timeout triggers
      });
    });
    await new Promise((resolve) => server.listen(sockFile, resolve));
    try {
      const ok = await openChromeAppSocket(profileDir, binary, url, 200);
      assert.equal(ok, true);
      const expected = [
        "START",
        process.cwd(),
        binary,
        `--user-data-dir=${profileDir}`,
        "--class=Cairn",
        `--app=${url}`,
      ].join("\0");
      assert.equal(receivedPayload, expected);
      assert.equal(receivedPayload.endsWith("\0"), false);

      serverBehavior = "nak";
      assert.equal(
        await openChromeAppSocket(profileDir, binary, url, 200),
        false,
      );

      serverBehavior = "hang";
      assert.equal(
        await openChromeAppSocket(profileDir, binary, url, 20),
        false,
      );

      // Default timeout waits well past 30ms (handles slow ACK) and times out near 500ms.
      serverBehavior = "delayed-ack";
      assert.equal(await openChromeAppSocket(profileDir, binary, url), true);

      serverBehavior = "hang";
      const hangStart = Date.now();
      assert.equal(await openChromeAppSocket(profileDir, binary, url), false);
      assert.ok(Date.now() - hangStart >= 400);
    } finally {
      for (const conn of conns) conn.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recreateSpaces restores empty shared Cairn space with 0 tabs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-recreate-"));
  try {
    const f = fixture(false, dir);
    await f.host.bootstrap({
      version: 1,
      hostInstanceId: "prev",
      generation: 1,
      tier: "standard",
      nextId: 2,
      savedAt: Date.now(),
      counters: { downloadTotal: 0, downloadDenied: 0 },
      restartTimestamps: [],
      spaces: [
        {
          id: 1,
          name: "Cairn",
          ownership: "agent",
          createdBy: "linux",
          profileId: "Default",
          profileName: "Isolated Linux sessions",
          createdAt: Date.now(),
          isolation: "shared",
          instanceId: "sp-1",
          quota: {
            tabs: 8,
            memoryBytes: 1024 * 1024 * 1024,
            downloadBytes: 500 * 1024 * 1024,
            taskMs: 1800000,
            idleMs: 600000,
          },
          lockIds: [],
          epoch: 1,
          tabs: [],
        },
      ],
    });
    const list = await f.call(f.a, "listTaskSpaces");
    assert.equal(list.taskSpaces.length, 1);
    assert.equal(list.taskSpaces[0].name, "Cairn");
    assert.equal((await f.call(f.a, "listTabs", 1)).tabs.length, 0);
    assert.equal(
      f.calls.some((entry) => entry.method === "Target.createTarget"),
      false,
    );
    assert.equal(Object.keys(list.degraded).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("openWindow creates shared Cairn space, focuses existing page, and opens newWindow on request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-openwin-"));
  try {
    const profileDir = join(dir, "profile");
    await mkdir(profileDir, { recursive: true });
    const sockFile = join(dir, "singleton.sock");
    await symlink(sockFile, join(profileDir, "SingletonSocket"));

    const calls = [];
    const targets = [];
    let seq = 0;
    const chrome = {
      headless: false,
      binary: "/usr/bin/google-chrome",
      profileDir,
      bridge: {
        async call(method, params = {}, sessionId) {
          calls.push({ method, params, sessionId });
          if (method === "Target.createTarget") {
            const target = {
              targetId: `tab-${++seq}`,
              browserContextId: params.browserContextId ?? "default-ctx",
              url: params.url,
              type: "page",
            };
            targets.push(target);
            chrome.bridge.onEvent({
              method: "Target.targetCreated",
              params: { targetInfo: target },
            });
            return { targetId: target.targetId };
          }
          if (method === "Target.getTargets") return { targetInfos: targets };
          if (method === "Target.attachToTarget")
            return { sessionId: `session-${++seq}` };
          return {};
        },
      },
    };
    const host = new LinuxHost(chrome, "");
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);
    const call = (method, spaceId = null, args = []) =>
      host.enqueue(client, { method, spaceId, args });

    const server = createServer((conn) => {
      const chunks = [];
      conn.on("data", (chunk) => chunks.push(chunk));
      conn.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const appArg = text
          .split("\0")
          .find((part) => part.startsWith("--app="));
        const launchedUrl = appArg
          ? appArg.slice("--app=".length)
          : "about:blank";
        const info = {
          targetId: `app-${++seq}`,
          browserContextId: "default-ctx",
          type: "page",
          url: launchedUrl,
        };
        targets.push(info);
        chrome.bridge.onEvent({
          method: "Target.targetCreated",
          params: { targetInfo: info },
        });
        conn.end("ACK\0");
      });
    });
    await new Promise((resolve) => server.listen(sockFile, resolve));

    try {
      const first = await call("openWindow", null, [{ theme: "dark" }]);
      assert.equal(first.mode, "browser");
      assert.equal(new URL(first.url).searchParams.has("shell"), false);
      assert.equal(first.headless, false);
      assert.equal(targets.length, 1);
      assert.equal(
        calls.some(
          (entry) =>
            entry.method === "Target.createTarget" &&
            entry.params?.url === "about:blank",
        ),
        false,
      );
      assert.equal(
        calls.some(
          (entry) =>
            entry.method === "Target.createTarget" &&
            entry.params?.newWindow === true,
        ),
        true,
      );

      // Re-opening without URL or --new-window focuses the existing home window
      const focused = await call("openWindow", null, [{ theme: "dark" }]);
      assert.equal(focused.mode, "focus");
      assert.equal(focused.focused, true);
      assert.equal(focused.targetId, first.targetId);
      assert.equal(targets.length, 1);
      assert.ok(calls.some((entry) => entry.method === "Page.bringToFront"));
      assert.ok(
        calls.some(
          (entry) =>
            entry.method === "Runtime.evaluate" &&
            String(entry.params?.expression ?? "").includes(
              "cairn-refresh-telemetry",
            ),
        ),
      );

      // Passing newWindow in browser mode creates a separate browser window
      const second = await call("openWindow", null, [
        { mode: "browser", newWindow: true, url: "example.com" },
      ]);
      assert.equal(second.mode, "browser");
      assert.equal(second.url, "https://example.com");
      assert.notEqual(second.targetId, first.targetId);
      assert.equal(targets.length, 2);
      const createCall = calls.findLast(
        (entry) => entry.method === "Target.createTarget",
      );
      assert.equal(createCall?.params?.newWindow, true);
      assert.equal(createCall?.params?.url, "https://example.com");
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("openWindow skips detached or destroyed targets instead of focusing dying windows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-attachable-"));
  try {
    const profileDir = join(dir, "profile");
    await mkdir(profileDir, { recursive: true });
    const sockFile = join(dir, "singleton.sock");
    await symlink(sockFile, join(profileDir, "SingletonSocket"));

    const targets = [];
    let seq = 0;
    const chrome = {
      headless: false,
      binary: "/usr/bin/google-chrome",
      profileDir,
      bridge: {
        async call(method, params = {}) {
          if (method === "Target.createTarget") {
            const target = {
              targetId: `tab-${++seq}`,
              browserContextId: params.browserContextId ?? "default-ctx",
              url: params.url,
              type: "page",
            };
            targets.push(target);
            chrome.bridge.onEvent({
              method: "Target.targetCreated",
              params: { targetInfo: target },
            });
            return { targetId: target.targetId };
          }
          if (method === "Target.getTargets") return { targetInfos: targets };
          if (method === "Target.attachToTarget")
            return { sessionId: `session-${++seq}` };
          return {};
        },
      },
    };
    const host = new LinuxHost(chrome, "");
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);
    const call = (method, spaceId = null, args = []) =>
      host.enqueue(client, { method, spaceId, args });

    const server = createServer((conn) => {
      const chunks = [];
      conn.on("data", (chunk) => chunks.push(chunk));
      conn.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const appArg = text
          .split("\0")
          .find((part) => part.startsWith("--app="));
        const info = {
          targetId: `app-${++seq}`,
          browserContextId: "default-ctx",
          type: "page",
          url: appArg ? appArg.slice("--app=".length) : "about:blank",
        };
        targets.push(info);
        chrome.bridge.onEvent({
          method: "Target.targetCreated",
          params: { targetInfo: info },
        });
        conn.end("ACK\0");
      });
    });
    await new Promise((resolve) => server.listen(sockFile, resolve));

    try {
      const first = await call("openWindow", null, [{ theme: "dark" }]);
      assert.equal(first.mode, "browser");

      // Closing window may report attached: false before Target.targetDestroyed arrives.
      targets[0].attached = false;
      const reopened = await call("openWindow", null, [{ theme: "dark" }]);
      assert.equal(reopened.mode, "browser");
      assert.notEqual(reopened.targetId, first.targetId);

      // With one detached target and one live target, openWindow focuses the live target.
      const focused = await call("openWindow", null, [{ theme: "dark" }]);
      assert.equal(focused.mode, "focus");
      assert.equal(focused.targetId, reopened.targetId);

      // Removing the live target on targetDestroyed leaves only the detached one, so it reopens.
      const idx = targets.findIndex((t) => t.targetId === reopened.targetId);
      targets.splice(idx, 1);
      chrome.bridge.onEvent({
        method: "Target.targetDestroyed",
        params: { targetId: reopened.targetId },
      });
      const third = await call("openWindow", null, [{ theme: "dark" }]);
      assert.equal(third.mode, "browser");
      assert.notEqual(third.targetId, first.targetId);
      assert.notEqual(third.targetId, reopened.targetId);
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("openWindow isolates app and browser focus pools and preserves shell=app on auto focus", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-openmode-"));
  try {
    const profileDir = join(dir, "profile");
    await mkdir(profileDir, { recursive: true });
    const sockFile = join(dir, "singleton.sock");
    await symlink(sockFile, join(profileDir, "SingletonSocket"));

    const calls = [];
    const targets = [];
    let seq = 0;
    const chrome = {
      headless: false,
      binary: "/usr/bin/google-chrome",
      profileDir,
      bridge: {
        async call(method, params = {}, sessionId) {
          calls.push({ method, params, sessionId });
          if (method === "Target.createTarget") {
            const target = {
              targetId: `tab-${++seq}`,
              browserContextId: params.browserContextId ?? "default-ctx",
              url: params.url,
              type: "page",
            };
            targets.push(target);
            chrome.bridge.onEvent({
              method: "Target.targetCreated",
              params: { targetInfo: target },
            });
            return { targetId: target.targetId };
          }
          if (method === "Target.getTargets") return { targetInfos: targets };
          if (method === "Target.attachToTarget")
            return { sessionId: `session-${++seq}` };
          return {};
        },
      },
    };
    const host = new LinuxHost(chrome, "");
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);
    const call = (method, spaceId = null, args = []) =>
      host.enqueue(client, { method, spaceId, args });

    const server = createServer((conn) => {
      const chunks = [];
      conn.on("data", (chunk) => chunks.push(chunk));
      conn.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const appArg = text
          .split("\0")
          .find((part) => part.startsWith("--app="));
        const info = {
          targetId: `app-${++seq}`,
          browserContextId: "default-ctx",
          type: "page",
          url: appArg ? appArg.slice("--app=".length) : "about:blank",
        };
        targets.push(info);
        chrome.bridge.onEvent({
          method: "Target.targetCreated",
          params: { targetInfo: info },
        });
        conn.end("ACK\0");
      });
    });
    await new Promise((resolve) => server.listen(sockFile, resolve));

    try {
      // Explicit mode="app" opens an App Shell window with shell=app
      const appWin = await call("openWindow", null, [
        { mode: "app", theme: "dark" },
      ]);
      assert.equal(appWin.mode, "app");
      assert.equal(new URL(appWin.url).searchParams.get("shell"), "app");

      // mode="auto" when only an app window is open focuses it and preserves shell=app
      const autoFocusApp = await call("openWindow", null, [
        { mode: "auto", theme: "light" },
      ]);
      assert.equal(autoFocusApp.mode, "focus");
      assert.equal(autoFocusApp.targetId, appWin.targetId);
      assert.equal(new URL(autoFocusApp.url).searchParams.get("shell"), "app");
      const refreshEval = calls.findLast(
        (entry) =>
          entry.method === "Runtime.evaluate" &&
          String(entry.params?.expression ?? "").includes(
            "cairn-refresh-telemetry",
          ),
      );
      assert.match(String(refreshEval?.params?.expression ?? ""), /shell=app/);

      // mode="browser" skips the app window and opens a new browser window
      const browserWin = await call("openWindow", null, [
        { mode: "browser", theme: "dark" },
      ]);
      assert.equal(browserWin.mode, "browser");
      assert.notEqual(browserWin.targetId, appWin.targetId);
      assert.equal(new URL(browserWin.url).searchParams.has("shell"), false);
      const createCall = calls.findLast(
        (entry) => entry.method === "Target.createTarget",
      );
      assert.equal(createCall?.params?.newWindow, true);

      // When both browser and app windows exist, mode="auto" prefers the browser window
      const autoPreferBrowser = await call("openWindow", null, [
        { mode: "auto", theme: "dark" },
      ]);
      assert.equal(autoPreferBrowser.mode, "focus");
      assert.equal(autoPreferBrowser.targetId, browserWin.targetId);
      assert.equal(
        new URL(autoPreferBrowser.url).searchParams.has("shell"),
        false,
      );

      // Removing the app window leaves only the browser window; mode="app" opens a new app window
      const appIdx = targets.findIndex((t) => t.targetId === appWin.targetId);
      targets.splice(appIdx, 1);
      chrome.bridge.onEvent({
        method: "Target.targetDestroyed",
        params: { targetId: appWin.targetId },
      });
      const secondAppWin = await call("openWindow", null, [
        { mode: "app", theme: "dark" },
      ]);
      assert.equal(secondAppWin.mode, "app");
      assert.notEqual(secondAppWin.targetId, browserWin.targetId);
      assert.equal(new URL(secondAppWin.url).searchParams.get("shell"), "app");
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Target.targetDestroyed clears targetChrome ownership for profile spaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-targetchrome-"));
  try {
    const f = fixture(false, dir);
    f.chrome.process = { exitCode: null, signalCode: null };
    await f.host.bootstrap({
      version: 1,
      hostInstanceId: "prev",
      generation: 1,
      tier: "standard",
      nextId: 2,
      savedAt: Date.now(),
      counters: { downloadTotal: 0, downloadDenied: 0 },
      restartTimestamps: [],
      spaces: [
        {
          id: 1,
          name: "ProfileSpace",
          ownership: "agent",
          createdBy: "linux",
          profileId: "Default",
          profileName: "Default",
          chromeId: "default",
          createdAt: Date.now(),
          isolation: "profile",
          instanceId: "sp-prof-1",
          quota: {
            tabs: 8,
            memoryBytes: 1024 * 1024 * 1024,
            downloadBytes: 500 * 1024 * 1024,
            taskMs: 1800000,
            idleMs: 600000,
          },
          lockIds: [],
          epoch: 1,
          tabs: [],
        },
      ],
    });

    const info = {
      targetId: "prof-tab-1",
      type: "page",
      url: "https://example.com/",
    };
    f.targets.push(info);
    f.chrome.bridge.onEvent({
      method: "Target.targetCreated",
      params: { targetInfo: info },
    });
    assert.deepEqual(
      (await f.call(f.a, "listTabs", 1)).tabs.map((t) => t.targetId),
      ["prof-tab-1"],
    );

    // Even if Target.getTargets retains a stale entry, targetDestroyed clears targetChrome.
    f.chrome.bridge.onEvent({
      method: "Target.targetDestroyed",
      params: { targetId: "prof-tab-1" },
    });
    assert.equal((await f.call(f.a, "listTabs", 1)).tabs.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function richHandoffFixture(stateDir = "", envOverrides = {}) {
  const prevEnv = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    prevEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const calls = [];
  const targets = [];
  const bindings = [];
  const addedScripts = [];
  const removedScripts = [];
  const cookiesByContext = new Map();
  const storageByOrigin = new Map();
  const sessionOrigins = new Map();
  let sequence = 0;
  let scriptSeq = 0;
  let worldSeq = 0;

  const chrome = {
    headless: false,
    bridge: {
      async call(method, params, sessionId) {
        calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
        if (method === "Target.createBrowserContext") {
          const id = `ctx-${++sequence}`;
          cookiesByContext.set(id, []);
          return { browserContextId: id };
        }
        if (method === "Target.createTarget") {
          const target = {
            targetId: `tab-${++sequence}`,
            browserContextId: params.browserContextId,
            type: "page",
            url: params.url ?? "about:blank",
          };
          targets.push(target);
          return { targetId: target.targetId };
        }
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget") {
          const sid = `session-${++sequence}`;
          const t = targets.find((item) => item.targetId === params.targetId);
          if (t?.url) {
            try {
              sessionOrigins.set(sid, new URL(t.url).origin);
            } catch {}
          }
          return { sessionId: sid };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-main" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: ++worldSeq };
        }
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          const id = `script-${++scriptSeq}`;
          addedScripts.push({ id, sessionId, ...params });
          return { identifier: id };
        }
        if (method === "Page.removeScriptToEvaluateOnNewDocument") {
          removedScripts.push({ sessionId, identifier: params.identifier });
          return {};
        }
        if (method === "Runtime.addBinding") {
          bindings.push({ sessionId, ...params });
          return {};
        }
        if (method === "Page.navigate") {
          return { frameId: "frame-main" };
        }
        if (method === "Storage.setCookies") {
          const list = cookiesByContext.get(params.browserContextId) ?? [];
          list.push(...(params.cookies ?? []));
          cookiesByContext.set(params.browserContextId, list);
          return {};
        }
        if (method === "Storage.getCookies") {
          return {
            cookies: cookiesByContext.get(params.browserContextId) ?? [],
          };
        }
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          if (expr === "location.origin" || expr === "window.location.origin") {
            return {
              result: { value: sessionOrigins.get(sessionId) ?? "null" },
            };
          }
          if (expr.includes("window.localStorage")) {
            const origin = sessionOrigins.get(sessionId);
            const data = storageByOrigin.get(origin)?.localStorage ?? [];
            return { result: { value: data.map((i) => [i.name, i.value]) } };
          }
          if (expr.includes("window.sessionStorage")) {
            const origin = sessionOrigins.get(sessionId);
            const data = storageByOrigin.get(origin)?.sessionStorage ?? [];
            return { result: { value: data.map((i) => [i.name, i.value]) } };
          }
          return { result: { value: undefined } };
        }
        return {};
      },
    },
  };

  const host = new LinuxHost(chrome, stateDir);
  function makeClient() {
    const events = [];
    const socket = new EventEmitter();
    socket.write = (text) => events.push(JSON.parse(text));
    socket.destroyed = false;
    const c = host.add(socket);
    return { client: c, events };
  }
  const a = makeClient();
  const b = makeClient();
  let reqSeq = 0;
  const call = (c, method, spaceId = null, args = []) =>
    host.enqueue(c.client, { id: ++reqSeq, method, spaceId, args });
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return {
    calls,
    targets,
    bindings,
    addedScripts,
    removedScripts,
    cookiesByContext,
    storageByOrigin,
    sessionOrigins,
    host,
    a,
    b,
    call,
    chrome,
    restoreEnv,
  };
}

test("native handoff overlay verifies binding payloads, handles handback/cancel/timeout, and bypasses control lane", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-handoff-unit-"));
  const f = richHandoffFixture(dir);
  try {
    const task = await f.call(f.a, "createTaskSpace", null, [
      "login-flow",
      { persistAuth: true },
    ]);
    const tab1 = (await f.call(f.a, "listTabs", task.id)).tabs[0].targetId;
    f.targets[0].url = "https://app.example.test/login";

    await f.call(f.a, "handOffTaskSpace", task.id, [
      { reason: "Sign in", actionLabel: "Resume AI", timeoutMs: 30_000 },
    ]);

    // Dedicated handoff session attaches Runtime.addBinding + isolated world without Accessibility.enable.
    assert.equal(f.bindings.length, 1);
    const binding = f.bindings[0];
    assert.ok(binding.name.startsWith("__cairn_ho_"));
    assert.ok(binding.executionContextName.startsWith("cairn_handoff_"));
    const handoffScript = f.addedScripts.find(
      (s) => s.worldName === binding.executionContextName,
    );
    assert.ok(handoffScript);
    assert.equal(
      f.calls.some(
        (c) =>
          c.method === "Accessibility.enable" &&
          c.sessionId === binding.sessionId,
      ),
      false,
    );

    // Extract generated nonce from overlay script config literal for positive test; verify spoof attempts fail.
    const nonceMatch = handoffScript.source.match(/"nonce":"([^"]+)"/);
    assert.ok(nonceMatch);
    const realNonce = nonceMatch[1];

    // New popup target created during handoff gets attached automatically.
    const popupTarget = {
      targetId: "tab-popup",
      browserContextId: task.browserContextId,
      type: "page",
      url: "https://idp.example.test/auth",
    };
    f.targets.push(popupTarget);
    f.chrome.bridge.onEvent({
      method: "Target.targetCreated",
      params: { targetInfo: popupTarget },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.bindings.length, 2);
    const popupBinding = f.bindings[1];

    // Start waiting in client b while control/timeout tests run.
    const waitPromise = f.call(f.b, "waitForHandoff", task.id, [
      { spaceId: task.id, timeoutMs: 5000 },
    ]);

    // Waiter timeout on a second short-lived waiter resolves only that waiter without changing ownership.
    const shortTimeout = await f.call(f.b, "waitForHandoff", task.id, [
      { spaceId: task.id, timeoutMs: 25 },
    ]);
    assert.equal(shortTimeout.resumed, false);
    assert.equal(shortTimeout.resolution, "timeout");
    assert.equal(
      (await f.call(f.a, "listTaskSpaces")).taskSpaces.find(
        (s) => s.id === task.id,
      ).ownership,
      "agentDelegatedToUser",
    );

    // Unrelated/spoofed Runtime.bindingCalled events are rejected.
    for (const spoof of [
      {
        sessionId: "forged-session",
        params: {
          name: binding.name,
          payload: JSON.stringify({
            spaceId: task.id,
            nonce: realNonce,
            action: "handback",
          }),
        },
      },
      {
        sessionId: binding.sessionId,
        params: {
          name: "wrong_binding",
          payload: JSON.stringify({
            spaceId: task.id,
            nonce: realNonce,
            action: "handback",
          }),
        },
      },
      {
        sessionId: binding.sessionId,
        params: {
          name: binding.name,
          payload: JSON.stringify({
            spaceId: task.id,
            nonce: "bad-nonce",
            action: "handback",
          }),
        },
      },
      {
        sessionId: binding.sessionId,
        params: {
          name: binding.name,
          payload: JSON.stringify({
            spaceId: task.id + 1,
            nonce: realNonce,
            action: "handback",
          }),
        },
      },
    ]) {
      f.chrome.bridge.onEvent({ method: "Runtime.bindingCalled", ...spoof });
    }
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      (await f.call(f.a, "listTaskSpaces")).taskSpaces.find(
        (s) => s.id === task.id,
      ).ownership,
      "agentDelegatedToUser",
    );

    // Record visited OAuth origin during handoff via Page.loadEventFired on popup session.
    f.sessionOrigins.set(popupBinding.sessionId, "https://idp.example.test");
    f.storageByOrigin.set("https://idp.example.test", {
      localStorage: [{ name: "idp_token", value: "IDP-SECRET" }],
      sessionStorage: [],
    });
    f.chrome.bridge.onEvent({
      method: "Page.loadEventFired",
      sessionId: popupBinding.sessionId,
      params: { timestamp: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Live tab origin & cookie on handback.
    f.targets[0].url = "https://app.example.test/dashboard";
    f.cookiesByContext.set(task.browserContextId, [
      {
        name: "__Host-sid",
        value: "HOST-COOKIE-1",
        domain: "",
        url: "https://app.example.test/dashboard",
        path: "/",
        secure: true,
        httpOnly: true,
      },
    ]);
    f.chrome.bridge.onEvent({
      method: "Runtime.bindingCalled",
      sessionId: binding.sessionId,
      params: {
        name: binding.name,
        payload: JSON.stringify({
          spaceId: task.id,
          nonce: realNonce,
          action: "handback",
        }),
      },
    });

    const outcome = await waitPromise;
    assert.equal(outcome.resumed, true);
    assert.equal(outcome.resolution, "user_handed_back");
    assert.equal(outcome.url, "https://app.example.test/dashboard");
    assert.equal(
      (await f.call(f.a, "listTaskSpaces")).taskSpaces.find(
        (s) => s.id === task.id,
      ).ownership,
      "agent",
    );

    // Late cross-process waiter sees lastHandoffOutcome immediately.
    const lateOutcome = await f.call(f.b, "waitForHandoff", task.id, [
      { spaceId: task.id, timeoutMs: 1000 },
    ]);
    assert.equal(lateOutcome.resumed, true);
    assert.equal(lateOutcome.resolution, "user_handed_back");

    // Broadcast event reached connected client.
    assert.ok(
      f.b.events.some(
        (m) =>
          m.event?.method === "Ego.handoffResolved" &&
          m.event?.params?.resolution === "user_handed_back",
      ),
    );

    // Verify encrypted auth file was saved on handback without plaintext leaks.
    const authPath = join(dir, "spaces", "login-flow.state.enc");
    const encRaw = await readFile(authPath, "utf8");
    assert.equal(encRaw.includes("HOST-COOKIE-1"), false);
    assert.equal(encRaw.includes("IDP-SECRET"), false);

    // Second handoff cancelled -> ownership=user, does NOT save auth.
    await f.call(f.a, "handOffTaskSpace", task.id);
    const secondScript = f.addedScripts.at(-1);
    const secondBinding = f.bindings.at(-1);
    const secondNonce = secondScript.source.match(/"nonce":"([^"]+)"/)[1];
    f.cookiesByContext.set(task.browserContextId, [
      {
        name: "cancelled_cookie",
        value: "MUST-NOT-SAVE",
        domain: "app.example.test",
        path: "/",
      },
    ]);
    const waitCancel = f.call(f.b, "waitForHandoff", task.id, [
      { timeoutMs: 2000 },
    ]);
    f.chrome.bridge.onEvent({
      method: "Runtime.bindingCalled",
      sessionId: secondBinding.sessionId,
      params: {
        name: secondBinding.name,
        payload: JSON.stringify({
          spaceId: task.id,
          nonce: secondNonce,
          action: "cancel",
        }),
      },
    });
    const cancelOutcome = await waitCancel;
    assert.equal(cancelOutcome.resumed, false);
    assert.equal(cancelOutcome.resolution, "user_cancelled");
    assert.equal(
      (await f.call(f.a, "listTaskSpaces")).taskSpaces.find(
        (s) => s.id === task.id,
      ).ownership,
      "user",
    );

    // Reclaim via claimTaskSpace & start third handoff -> takeOverTaskSpace dismisses overlay and unblocks waiter.
    await f.call(f.a, "claimTaskSpace", null, [task.id]);
    await f.call(f.a, "handOffTaskSpace", task.id);
    const waitTakeover = f.call(f.b, "waitForHandoff", task.id, [
      { timeoutMs: 2000 },
    ]);
    await f.call(f.a, "takeOverTaskSpace", task.id);
    const takeoverOutcome = await waitTakeover;
    assert.equal(takeoverOutcome.resumed, true);
    assert.equal(takeoverOutcome.resolution, "user_handed_back");

    // Destroying the last page target during handoff resolves as user_cancelled.
    await f.call(f.a, "handOffTaskSpace", task.id);
    const waitDestroyed = f.call(f.b, "waitForHandoff", task.id, [
      { timeoutMs: 2000 },
    ]);
    f.targets.length = 0;
    f.chrome.bridge.onEvent({
      method: "Target.targetDestroyed",
      params: { targetId: tab1 },
    });
    const destroyedOutcome = await waitDestroyed;
    assert.equal(destroyedOutcome.resumed, false);
    assert.equal(destroyedOutcome.resolution, "user_cancelled");
  } finally {
    f.restoreEnv();
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistAuth restores cookies and pre-JS isolated-world hydration across restarts and clears after navigation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-persist-unit-"));
  const f1 = richHandoffFixture(dir);
  try {
    const t1 = await f1.call(f1.a, "createTaskSpace", null, [
      "My Shop/1",
      { persistAuth: "shop-slot" },
    ]);
    assert.equal(t1.persistAuth, "shop-slot");
    const firstTab = (await f1.call(f1.a, "listTabs", t1.id)).tabs[0].targetId;
    f1.targets[0].url = "https://shop.example.test/home";
    f1.storageByOrigin.set("https://shop.example.test", {
      localStorage: [{ name: "auth", value: "TOKEN-ABC" }],
      sessionStorage: [{ name: "sess", value: "SESS-XYZ" }],
    });
    f1.cookiesByContext.set(t1.browserContextId, [
      {
        name: "__Host-auth",
        value: "HOST-VAL",
        domain: "",
        url: "https://shop.example.test/",
        path: "/",
        secure: true,
      },
    ]);
    const saved = await f1.call(f1.a, "spaceAuthSave", t1.id);
    assert.equal(saved.saved, true);
    assert.equal(saved.safeName, "shop-slot");
    // closeTaskSpace with skipAuthSave: true does not overwrite saved auth.
    await f1.call(f1.a, "closeTaskSpace", t1.id, [{ skipAuthSave: true }]);
  } finally {
    f1.restoreEnv();
  }

  // Simulate host restart with fresh fixture against same stateDir.
  const f2 = richHandoffFixture(dir);
  try {
    const t2 = await f2.call(f2.a, "createTaskSpace", null, [
      "Another Space",
      { persistAuth: "shop-slot" },
    ]);
    const restoredCookies = f2.cookiesByContext.get(t2.browserContextId) ?? [];
    assert.equal(restoredCookies.length, 1);
    assert.equal(restoredCookies[0].name, "__Host-auth");
    assert.equal(restoredCookies[0].url, "https://shop.example.test/");

    // Hydration script registered in cairn_auth_hydrate before returning from createTaskSpace.
    const initialHydrate = f2.addedScripts.find(
      (s) => s.worldName === "cairn_auth_hydrate",
    );
    assert.ok(initialHydrate);
    assert.match(initialHydrate.source, /TOKEN-ABC/);
    assert.match(initialHydrate.source, /SESS-XYZ/);

    // createTab for pending origin creates at about:blank -> installs script -> Page.navigate.
    const tabCallStart = f2.calls.length;
    await f2.call(f2.a, "createTab", t2.id, [
      "https://shop.example.test/account",
    ]);
    const tabCalls = f2.calls.slice(tabCallStart);
    const createCall = tabCalls.find((c) => c.method === "Target.createTarget");
    assert.equal(createCall.params.url, "about:blank");
    const navCall = tabCalls.find((c) => c.method === "Page.navigate");
    assert.equal(navCall.params.url, "https://shop.example.test/account");

    // Top-frame Page.frameNavigated removes origin from pending hydration & removes preload scripts.
    f2.chrome.bridge.onEvent({
      method: "Page.frameNavigated",
      sessionId: navCall.sessionId,
      params: { frame: { url: "https://shop.example.test/account" } },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(f2.removedScripts.length >= 1);

    // No-op save when persistAuth is not configured.
    const plain = await f2.call(f2.a, "createTaskSpace", null, ["plain"]);
    assert.deepEqual(await f2.call(f2.a, "spaceAuthSave", plain.id), {
      saved: false,
    });
  } finally {
    f2.restoreEnv();
    await rm(dir, { recursive: true, force: true });
  }
});

test("strict security tier and EGO_STORAGE_STATE=0 reject persistAuth and spaceAuthSave", async () => {
  const dir1 = await mkdtemp(join(tmpdir(), "cairn-persist-gate-1-"));
  const dir2 = await mkdtemp(join(tmpdir(), "cairn-persist-gate-2-"));
  const strictFix = richHandoffFixture(dir1, {
    EGO_BROWSER_SECURITY: "strict",
  });
  try {
    await assert.rejects(
      strictFix.call(strictFix.a, "createTaskSpace", null, [
        "strict-auth",
        { persistAuth: true },
      ]),
      { error_code: "EGO_POLICY_DENIED" },
    );
  } finally {
    strictFix.restoreEnv();
  }

  const disabledFix = richHandoffFixture(dir2, { EGO_STORAGE_STATE: "0" });
  try {
    await assert.rejects(
      disabledFix.call(disabledFix.a, "createTaskSpace", null, [
        "disabled-auth",
        { persistAuth: true },
      ]),
      { error_code: "EGO_UNSUPPORTED" },
    );
  } finally {
    disabledFix.restoreEnv();
    await new Promise((r) => setTimeout(r, 350));
    await rm(dir1, { recursive: true, force: true });
    await rm(dir2, { recursive: true, force: true });
  }
});

test("shouldAutoRecoverChrome disables headed auto-respawn by default and honors userClosed and env overrides", () => {
  assert.equal(
    shouldAutoRecoverChrome({ headless: false, env: {}, reason: "pipe" }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: false,
      env: {},
      exitCode: 1,
      signal: "SIGKILL",
      reason: "exit",
    }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: false,
      env: { CAIRN_AUTO_RESTART: "1" },
      exitCode: 1,
      reason: "exit",
    }),
    true,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: false,
      env: { CAIRN_AUTO_RESTART: "1" },
      userClosed: true,
      exitCode: 1,
      reason: "exit",
    }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: false,
      env: { CAIRN_AUTO_RESTART: "1" },
      exitCode: 0,
      signal: null,
      reason: "exit",
    }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({ headless: true, env: {}, reason: "pipe" }),
    true,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: true,
      env: {},
      exitCode: null,
      signal: "SIGKILL",
      reason: "exit",
    }),
    true,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: true,
      env: {},
      exitCode: 1,
      reason: "exit",
    }),
    true,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: true,
      env: { CAIRN_AUTO_RESTART: "0" },
      exitCode: 1,
      reason: "exit",
    }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: true,
      env: { EGO_AUTO_RESTART: "0" },
      reason: "pipe",
    }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: true,
      env: {},
      userClosed: true,
      exitCode: 1,
      reason: "exit",
    }),
    false,
  );
  assert.equal(
    shouldAutoRecoverChrome({
      headless: true,
      env: {},
      exitCode: 0,
      signal: null,
      reason: "exit",
    }),
    false,
  );
});

test("LinuxHost tracks shellClosingByUser from ShellControlBridge and resets it on restartChrome", async () => {
  let emitBridgeEvent;
  const fakeBridge = {
    isConnected: () => true,
    onEvent(handler) {
      emitBridgeEvent = handler;
      return () => {};
    },
    close() {},
  };
  const makeChrome = () => ({
    headless: false,
    shellMode: "native",
    bridge: {
      async call(method) {
        if (method === "Target.getTargets") return { targetInfos: [] };
        return {};
      },
    },
    async close() {},
  });
  const host = new LinuxHost(makeChrome(), "", { shellBridge: fakeBridge });
  assert.equal(host.isUserClosed(), false);
  emitBridgeEvent("shellClosingByUser", { reason: "window-all-closed" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(host.isUserClosed(), true);
  await host.restartChrome(makeChrome(), "theme");
  assert.equal(host.isUserClosed(), false);
  await host.shutdownCleanup(true);
});

test("openWindow in native shell mode reuses initial shell window unless newWindow is requested", async () => {
  const createTabCalls = [];
  const targets = [];
  let seq = 0;
  const fakeBridge = {
    isConnected: () => true,
    onEvent: () => () => {},
    close() {},
    async createTab(params) {
      createTabCalls.push(params);
      const tabId = `tab-${++seq}`;
      const correlationId = `corr-${seq}`;
      const targetId = `target-${seq}`;
      const info = {
        targetId,
        type: "page",
        browserContextId: "ctx-default",
        url: `about:blank#__cairn_corr=${correlationId}`,
      };
      targets.push(info);
      queueMicrotask(() =>
        chrome.bridge.onEvent({
          method: "Target.targetCreated",
          params: { targetInfo: info },
        }),
      );
      return {
        tabId,
        correlationId,
        windowId: 1,
        partition: "persist:cairn-default",
      };
    },
    async bindTarget() {
      return { ok: true };
    },
    async setSpaceState() {
      return { ok: true };
    },
    async activateTab() {
      return { activated: true };
    },
    async focusWindow() {
      return { focused: true };
    },
  };
  const chrome = {
    headless: false,
    shellMode: "native",
    bridge: {
      async call(method, params) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget")
          return { sessionId: `session-${++seq}` };
        if (method === "Target.getTargetInfo")
          return {
            targetInfo: targets.find((t) => t.targetId === params.targetId),
          };
        return {};
      },
    },
    async close() {},
  };
  const host = new LinuxHost(chrome, "", { shellBridge: fakeBridge });
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);

  await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{ url: "about:blank" }],
  });
  await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{ url: "https://example.com/2", newWindow: true }],
  });

  assert.equal(createTabCalls.length, 2);
  assert.equal(createTabCalls[0].newWindow, false);
  assert.equal(createTabCalls[1].newWindow, true);
  await host.shutdownCleanup(true);
});

test("openWindow adopts pre-warmed native shell boot tab without calling createTab", async () => {
  const home = homeUrl();
  const calls = [];
  const evalCalls = [];
  const preWarmedTarget = {
    targetId: "boot-target-1",
    type: "page",
    browserContextId: "ctx-default",
    url: `${home}?theme=dark`,
  };
  const fakeBridge = {
    isConnected: () => true,
    onEvent: () => () => {},
    close() {},
    async getState() {
      return {
        tabs: [
          {
            tabId: "boot-tab-1",
            spaceId: "default",
            url: `${home}?theme=dark`,
          },
        ],
      };
    },
    async createTab(params) {
      calls.push({ method: "createTab", params });
      return {
        tabId: "unexpected-tab",
        correlationId: "corr-unexpected",
        windowId: 1,
        partition: "persist:cairn-default",
      };
    },
    async bindTarget(params) {
      calls.push({ method: "bindTarget", params });
      return { ok: true };
    },
    async setSpaceState() {
      return { ok: true };
    },
    async activateTab(params) {
      calls.push({ method: "activateTab", params });
      return { activated: true };
    },
    async focusWindow(params) {
      calls.push({ method: "focusWindow", params });
      return { focused: true };
    },
  };
  const chrome = {
    headless: false,
    shellMode: "native",
    bridge: {
      async call(method, params) {
        if (method === "Target.getTargets") {
          return { targetInfos: [preWarmedTarget] };
        }
        if (method === "Target.attachToTarget") {
          return { sessionId: "session-boot-1" };
        }
        if (method === "Runtime.evaluate") {
          evalCalls.push(params);
        }
        return {};
      },
    },
    async close() {},
  };
  const host = new LinuxHost(chrome, "", { shellBridge: fakeBridge });
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);

  const opened = await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{ theme: "dark" }],
  });

  assert.equal(opened.targetId, "boot-target-1");
  assert.ok(opened.url.startsWith(`${home}?`));
  assert.equal(
    calls.filter((c) => c.method === "createTab").length,
    0,
    "should adopt pre-warmed tab instead of calling createTab",
  );
  assert.deepEqual(calls.find((c) => c.method === "bindTarget")?.params, {
    tabId: "boot-tab-1",
    targetId: "boot-target-1",
  });
  assert.deepEqual(calls.find((c) => c.method === "activateTab")?.params, {
    tabId: "boot-tab-1",
    targetId: "boot-target-1",
  });
  assert.ok(calls.some((c) => c.method === "focusWindow"));
  assert.ok(evalCalls.length >= 1);
  await host.shutdownCleanup(true);
});

test("native shell mode skips Browser.setDownloadBehavior CDP call and unavailable audit write", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "host-native-dl-"));
  const cdpMethods = [];
  const saved = process.env.EGO_BROWSER_SECURITY;
  process.env.EGO_BROWSER_SECURITY = "balanced";
  try {
    const fakeBridge = {
      isConnected: () => true,
      onEvent: () => () => {},
      close() {},
      async getState() {
        return { tabs: [] };
      },
      async createTab() {
        const correlationId = "corr-dl-1";
        const info = {
          targetId: "target-dl-1",
          type: "page",
          browserContextId: "ctx-default",
          url: `about:blank#__cairn_corr=${correlationId}`,
        };
        queueMicrotask(() =>
          chrome.bridge.onEvent({
            method: "Target.targetCreated",
            params: { targetInfo: info },
          }),
        );
        return {
          tabId: "tab-dl-1",
          correlationId,
          windowId: 1,
          partition: "persist:cairn-default",
        };
      },
      async bindTarget() {
        return { ok: true };
      },
      async setSpaceState() {
        return { ok: true };
      },
      async activateTab() {
        return { activated: true };
      },
      async focusWindow() {
        return { focused: true };
      },
    };
    const chrome = {
      headless: false,
      shellMode: "native",
      binary: "/usr/bin/cairn-shell",
      bridge: {
        async call(method) {
          cdpMethods.push(method);
          if (method === "Browser.getVersion") {
            return {
              product: "Chrome/156.0.8078.109",
              userAgent: "Mozilla/5.0 Chrome/156.0.8078.109",
            };
          }
          if (method === "Browser.setDownloadBehavior") {
            const err = new Error("Method not found");
            err.code = -32601;
            throw err;
          }
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                {
                  targetId: "target-dl-1",
                  type: "page",
                  browserContextId: "ctx-default",
                  url: "about:blank",
                },
              ],
            };
          }
          if (method === "Target.attachToTarget")
            return { sessionId: "session-dl-1" };
          return {};
        },
      },
      async close() {},
    };
    const host = new LinuxHost(chrome, stateDir, { shellBridge: fakeBridge });
    const socket = new EventEmitter();
    socket.write = () => {};
    socket.destroyed = false;
    const client = host.add(socket);

    await host.loadChromeVersionPolicy();
    await host.enqueue(client, {
      method: "openWindow",
      spaceId: null,
      args: [{ url: "about:blank" }],
    });

    assert.equal(cdpMethods.includes("Browser.setDownloadBehavior"), false);
    const auditRaw = await readFile(
      join(stateDir, "audit", "audit.jsonl"),
      "utf8",
    );
    assert.match(auditRaw, /"action":"policy\.init"/);
    assert.equal(auditRaw.includes("download_behavior_unavailable"), false);
    await host.shutdownCleanup(true);
  } finally {
    if (saved === undefined) delete process.env.EGO_BROWSER_SECURITY;
    else process.env.EGO_BROWSER_SECURITY = saved;
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("openWindow adopts pre-warmed native shell boot tab when newWindow is true on cold start", async () => {
  const home = homeUrl();
  const calls = [];
  const preWarmedTarget = {
    targetId: "boot-target-cold",
    type: "page",
    browserContextId: "ctx-default",
    url: `${home}?theme=dark`,
  };
  const fakeBridge = {
    isConnected: () => true,
    onEvent: () => () => {},
    close() {},
    async getState() {
      return {
        tabs: [
          {
            tabId: "boot-tab-cold",
            spaceId: "default",
            url: `${home}?theme=dark`,
          },
        ],
      };
    },
    async createTab(params) {
      calls.push({ method: "createTab", params });
      return {
        tabId: "unexpected-tab",
        correlationId: "corr-unexpected",
        windowId: 1,
        partition: "persist:cairn-default",
      };
    },
    async bindTarget(params) {
      calls.push({ method: "bindTarget", params });
      return { ok: true };
    },
    async setSpaceState() {
      return { ok: true };
    },
    async activateTab(params) {
      calls.push({ method: "activateTab", params });
      return { activated: true, windowId: 1 };
    },
    async focusWindow(params) {
      calls.push({ method: "focusWindow", params });
      return { focused: true };
    },
  };
  const chrome = {
    headless: false,
    shellMode: "native",
    bridge: {
      async call(method) {
        if (method === "Target.getTargets") {
          return { targetInfos: [preWarmedTarget] };
        }
        if (method === "Target.attachToTarget") {
          return { sessionId: "session-boot-cold" };
        }
        return {};
      },
    },
    async close() {},
  };
  const host = new LinuxHost(chrome, "", { shellBridge: fakeBridge });
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);

  const opened = await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{ theme: "dark", newWindow: true }],
  });

  assert.equal(opened.targetId, "boot-target-cold");
  assert.equal(calls.filter((c) => c.method === "createTab").length, 0);
  assert.deepEqual(calls.find((c) => c.method === "focusWindow")?.params, {
    windowId: 1,
  });
  await host.shutdownCleanup(true);
});

test("openWindow forwards activateTab windowId to focusWindow and clears tab/target mappings on Target.targetDestroyed", async () => {
  const home = homeUrl();
  const calls = [];
  let targets = [
    {
      targetId: "boot-target-reuse",
      type: "page",
      browserContextId: "ctx-default",
      url: `${home}?theme=dark`,
    },
  ];
  const fakeBridge = {
    isConnected: () => true,
    onEvent: () => () => {},
    close() {},
    async getState() {
      return {
        tabs: [
          {
            tabId: "boot-tab-reuse",
            spaceId: "default",
            url: `${home}?theme=dark`,
          },
        ],
      };
    },
    async createTab(params) {
      calls.push({ method: "createTab", params });
      return {
        tabId: "unexpected-tab",
        correlationId: "corr-unexpected",
        windowId: 1,
        partition: "persist:cairn-default",
      };
    },
    async bindTarget(params) {
      calls.push({ method: "bindTarget", params });
      return { ok: true };
    },
    async setSpaceState() {
      return { ok: true };
    },
    async activateTab(params) {
      calls.push({ method: "activateTab", params });
      return { activated: true, windowId: 77 };
    },
    async focusWindow(params) {
      calls.push({ method: "focusWindow", params });
      return { focused: true };
    },
  };
  const chrome = {
    headless: false,
    shellMode: "native",
    bridge: {
      async call(method) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget")
          return { sessionId: "session-reuse-1" };
        return {};
      },
    },
    async close() {},
  };
  const host = new LinuxHost(chrome, "", { shellBridge: fakeBridge });
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);

  // Adopt boot tab first.
  const first = await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{ theme: "dark" }],
  });
  assert.equal(first.targetId, "boot-target-reuse");

  // Second openWindow({}) focuses existing page and forwards windowId from activateTab.
  const focused = await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{}],
  });
  assert.equal(focused.mode, "focus");
  const focusCalls = calls.filter((c) => c.method === "focusWindow");
  assert.deepEqual(focusCalls.at(-1)?.params, { windowId: 77 });

  // Destroying the target clears both tabIdByTargetId and targetIdByTabId so boot-tab-reuse is unbound again.
  targets = [];
  chrome.bridge.onEvent({
    method: "Target.targetDestroyed",
    params: { targetId: "boot-target-reuse" },
  });
  targets = [
    {
      targetId: "boot-target-reuse-2",
      type: "page",
      browserContextId: "ctx-default",
      url: `${home}?theme=dark`,
    },
  ];
  const reAdopted = await host.enqueue(client, {
    method: "openWindow",
    spaceId: null,
    args: [{ theme: "dark" }],
  });
  assert.equal(reAdopted.targetId, "boot-target-reuse-2");
  assert.equal(calls.filter((c) => c.method === "createTab").length, 0);
  await host.shutdownCleanup(true);
});

test("applyTheme updates theme.json, profile cairn_theme.json, and open home.html tabs without restarting cairn-chrome", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "cairn-theme-state-"));
  const profileDir = await mkdtemp(join(tmpdir(), "cairn-theme-profile-"));
  const prevState = process.env.CAIRN_LINUX_STATE_DIR;
  process.env.CAIRN_LINUX_STATE_DIR = stateDir;
  const home = homeUrl();
  const evalExpressions = [];
  const chrome = {
    headless: false,
    shellMode: "chrome",
    profileDir,
    cdpSocketPath: join(stateDir, "cairn-cdp.sock"),
    bridge: {
      async call(method, params) {
        if (method === "Target.getTargets") {
          return {
            targetInfos: [
              {
                targetId: "home-tab-1",
                type: "page",
                url: `${home}?theme=dark`,
              },
            ],
          };
        }
        if (method === "Target.attachToTarget") {
          return { sessionId: "session-home-1" };
        }
        if (method === "Runtime.evaluate") {
          evalExpressions.push(params?.expression ?? "");
          return { result: { value: true } };
        }
        return {};
      },
    },
    async close() {},
  };
  const host = new LinuxHost(chrome, stateDir);
  try {
    await host.bootstrap(undefined);
    chrome.bridge.onEvent({
      method: "Target.targetCreated",
      params: {
        targetInfo: {
          targetId: "home-tab-1",
          type: "page",
          url: `${home}?theme=dark`,
        },
      },
    });
    const result = await host.applyTheme("paper");
    assert.deepEqual(result, {
      mode: "paper",
      resolved: "paper",
      restarted: false,
    });
    const pref = JSON.parse(
      await readFile(join(stateDir, "theme.json"), "utf8"),
    );
    assert.equal(pref.mode, "paper");
    const signal = JSON.parse(
      await readFile(join(profileDir, "cairn_theme.json"), "utf8"),
    );
    assert.equal(signal.mode, "paper");
    assert.equal(signal.theme, "paper");
    assert.equal(signal.resolved, "paper");
    // Allow void refreshOpenHomeTabs microtask to settle.
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      evalExpressions.some(
        (expr) =>
          expr.includes("history.replaceState") && expr.includes("theme=paper"),
      ),
    );
  } finally {
    await host.shutdownCleanup(true);
    if (prevState === undefined) delete process.env.CAIRN_LINUX_STATE_DIR;
    else process.env.CAIRN_LINUX_STATE_DIR = prevState;
    await rm(stateDir, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  }
});

function oopifCase(rows) {
  const targets = new Map(
    rows.map(([id, parent, child, error, frame]) => [
      id,
      {
        parent,
        child,
        error,
        frame: frame ?? "f" + id,
      },
    ]),
  );
  let reads = 0;
  function node(id, children = []) {
    return {
      frame: {
        get id() {
          ++reads;
          return id;
        },
      },
      childFrames: children,
    };
  }
  const root = node("root", [node("local"), node("dup")]);
  const tree = ({ frame, child }) => node(frame, child ? [node(child)] : []);
  return { targets, root, tree, reads: () => reads };
}

function slowOopif(rows) {
  const { targets, root, tree } = oopifCase(rows);
  const attach = [],
    detach = [],
    owners = [],
    output = [];
  const sessions = new Map(),
    known = new Set(),
    seen = new Set(),
    aliases = new Map();
  const visit = (node, session) => {
    sessions.set(node.frame.id, session);
    known.add(node.frame.id);
    for (const child of node.childFrames) visit(child, session);
  };
  visit(root, "page");
  function find(node, id) {
    if (node.frame.id === id) return node;
    for (const child of node.childFrames) {
      const match = find(child, id);
      if (match) return match;
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [id, t] of targets) {
      if (seen.has(id) || !known.has(t.parent)) continue;
      seen.add(id);
      attach.push(id);
      if (t.error === "attach") continue;
      detach.push(id);
      if (t.error) continue;
      if (!sessions.has(t.frame)) {
        const p = find(root, aliases.get(t.parent) ?? t.parent);
        if (p) {
          const child = tree(t);
          p.childFrames.push(child);
          visit(child, id);
        }
      }
      aliases.set(id, t.frame);
      known.add(id);
      known.add(t.frame);
      grew = true;
    }
  }
  const visited = new Set(["root"]);
  const remote = new Set(aliases.values());
  function walk(node) {
    const parent = node.frame.id;
    for (const child of node.childFrames) {
      const id = child.frame.id;
      if (visited.has(id)) continue;
      visited.add(id);
      owners.push([id, sessions.get(parent)]);
      output.push([
        id,
        parent,
        id === "missing" ? undefined : owners.length,
        sessions.get(id),
        remote.has(id) ? undefined : id,
      ]);
      walk(child);
    }
  }
  walk(root);
  return { attach, detach, owners, output };
}

async function checkOopif(rows) {
  const { targets, root, tree, reads } = oopifCase(rows);
  const { host, chrome } = fixture();
  const attach = [],
    detach = [],
    owners = [],
    output = [];
  chrome.bridge.call = async (method, params, session) => {
    if (method === "Target.getTargets")
      return {
        targetInfos: rows.map(([targetId, parent], i) => ({
          targetId,
          type: "iframe",
          [i % 2 ? "parentId" : "parentFrameId"]: parent,
        })),
      };
    if (method === "Target.attachToTarget") {
      attach.push(params.targetId);
      if (targets.get(params.targetId).error === "attach")
        throw Error("attach");
      return { sessionId: params.targetId };
    }
    if (method === "Page.getFrameTree") {
      if (session === "page") return { frameTree: root };
      const t = targets.get(session);
      if (t.error === "tree") throw Error("tree");
      if (t.error === "empty") return {};
      return { frameTree: tree(t) };
    }
    if (method === "DOM.getFrameOwner") {
      owners.push([params.frameId, session]);
      if (params.frameId === "missing") throw Error("owner");
      return { backendNodeId: owners.length };
    }
    if (method === "Target.detachFromTarget") {
      detach.push(params.sessionId);
      if (params.sessionId === "d") throw Error("detach");
      return {};
    }
    assert.equal(method, "Accessibility.getFullAXTree");
    return [session, params?.frameId];
  };
  const plan = await host.collectSnapshotFrames("main", "page", () => {});
  for (const f of plan.frames) {
    output.push([
      f.frameId,
      f.parentFrameId,
      f.ownerBackendNodeId,
      ...(await f.cdp("Accessibility.getFullAXTree", {})),
    ]);
  }
  await plan.detach();
  await plan.detach();
  assert.equal(new Set(attach).size, attach.length);
  assert.deepEqual({ attach, detach, owners, output }, slowOopif(rows));
  return reads();
}

test("OOPIF reverse chains and wide trees retain scan order without repeated frame-tree walks", async () => {
  for (const n of [8, 128, 1024])
    for (const chain of [true, false]) {
      const rows = Array.from({ length: n }, (_, i) => [
        String(i),
        chain && i ? "f" + (i - 1) : "root",
      ]).reverse();
      const reads = await checkOopif(rows);
      assert.ok(reads <= 12 * (n + 3), `${n} frames: ${reads} ID reads`);
    }
});

test("OOPIF deferred siblings preserve pass order, aliases, owners and failed-session cleanup", async () => {
  const rows = [
    ["a", "absent"],
    ["b", "c"],
    ["c", "fd", "nested"],
    ["e", "fc"],
    ["g", "nested"],
    ["h", "dup"],
    ["d", "local", "dup"],
    ["a", "b", undefined, undefined, "missing"],
    ["x", "d", null, "attach"],
    ["x", "d", null, "attach"],
    ["y", "x"],
    ["z", "g", null, "tree"],
    ["q", "z"],
    ["r", "local", null, "empty"],
    ["s", "fa"],
    ["t", "u"],
    ["u", "t"],
    ["v", "c", null, null, "fd"],
  ];
  let seed = 373;
  for (let k = 0; k < 80; k++) {
    await checkOopif(rows);
    for (let i = rows.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
  }
});

test("Dock startup is strict on attach failure and auto falls back only on absence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dock-host-mode-"));
  let launches = 0;
  const launch = async () => ({ ownedProcess: true, launched: ++launches });
  const socket = join(dir, "dock.sock");
  try {
    for (const mode of ["1", "auto"]) {
      const env = { CAIRN_DOCK_ATTACH: mode, CAIRN_CDP_SOCKET: socket };
      if (mode === "1") {
        await assert.rejects(
          daemon.openHostChrome(dir, env, { launch }),
          /missing Dock socket/,
        );
      } else {
        assert.equal(
          (await daemon.openHostChrome(dir, env, { launch })).ownedProcess,
          true,
        );
      }
    }
    for (const mode of ["1", "auto"]) {
      await writeFile(socket, "not a socket", { mode: 0o600 });
      const env = { CAIRN_DOCK_ATTACH: mode, CAIRN_CDP_SOCKET: socket };
      await assert.rejects(
        daemon.openHostChrome(dir, env, { launch }),
        /not a socket/,
      );
    }
    const attach = async () => ({ ownedProcess: false });
    const env = { CAIRN_DOCK_ATTACH: "1", CAIRN_CDP_SOCKET: socket };
    assert.equal(
      (await daemon.openHostChrome(dir, env, { attach, launch })).ownedProcess,
      false,
    );
    assert.equal(
      (await daemon.openHostChrome(dir, {}, { launch })).ownedProcess,
      true,
    );
    assert.equal(launches, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("borrowed Dock daemon multiplexes clients and detaches once across shutdown transitions", async (t) => {
  assert.equal(typeof daemon.openHostChrome, "function");
  for (const trigger of ["stop", "watchdog", "transport", "signal"]) {
    await t.test(trigger, async () => {
      const dir = await mkdtemp(join(tmpdir(), "dock-host-state-"));
      const hostSocket = join(dir, "host.sock");
      const externalSocket = join(dir, "dock.sock");
      const saved = join(dir, "spaces.json");
      const markers = [
        [hostSocket, "daemon"],
        [externalSocket, "external"],
        [saved, "owned session"],
      ];
      for (const [path, marker] of markers) await writeFile(path, marker);
      const { chrome, targets, calls } = fixture();
      const dispatch = chrome.bridge.call;
      let hanging = false;
      chrome.bridge.call = (method, ...args) =>
        hanging && method === "Browser.getVersion"
          ? new Promise(() => {})
          : dispatch(method, ...args);
      chrome.ownedProcess = false;
      let processReads = 0;
      Object.defineProperty(chrome, "process", {
        get() {
          processReads++;
          throw new Error("borrowed process accessed");
        },
      });
      let closes = 0;
      chrome.close = async () => {
        closes++;
        chrome.bridge.onClose?.();
      };
      let accepting = true;
      let connect;
      let watchdog;
      let opens = 0;
      const makeServer = (accept) =>
        Object.assign(new EventEmitter(), {
          listen(_path, ready) {
            connect = accept;
            ready();
          },
          close(done) {
            accepting = false;
            done();
          },
        });
      const makeClient = () => {
        assert.equal(accepting, true);
        const socket = Object.assign(new EventEmitter(), {
          destroyed: false,
          setEncoding() {},
          write(line) {
            socket.emit("reply", JSON.parse(line));
          },
          end(line, done) {
            socket.write(line);
            done();
          },
          destroy() {
            socket.destroyed = true;
            socket.emit("close");
          },
        });
        connect(socket);
        let id = 0;
        return {
          socket,
          call(method, spaceId = null, args = []) {
            const request = { id: ++id, method, spaceId, args };
            return new Promise((resolve, reject) => {
              const handler = (reply) => {
                if (reply.id !== request.id) return;
                socket.off("reply", handler);
                reply.error ? reject(reply.error) : resolve(reply.result);
              };
              socket.on("reply", handler);
              socket.emit("data", JSON.stringify(request) + "\n");
            });
          },
        };
      };
      const existingSignals = new Set(process.listeners("SIGTERM"));
      const liveSignals = () =>
        process.listeners("SIGTERM").filter((s) => !existingSignals.has(s));
      try {
        await daemon.runLinuxHost(dir, {
          openChrome: async () => {
            opens++;
            return chrome;
          },
          makeServer,
          Watchdog: class extends BrowserWatchdog {
            constructor(probe, hung) {
              super(probe, hung, { timeoutMs: 5, failures: 1 });
              watchdog = this;
            }
          },
        });
        assert.equal(opens, 1);
        const a = makeClient(),
          b = makeClient();
        const [x, y] = await Promise.all([
          a.call("createTaskSpace", null, ["a"]),
          b.call("createTaskSpace", null, ["b"]),
        ]);
        assert.notEqual(x.browserContextId, y.browserContextId);
        await assert.rejects(
          a.call("createTaskSpace", null, ["unsafe", { isolation: "shared" }]),
          { error_code: "EGO_POLICY_DENIED" },
        );
        await assert.rejects(a.call("setTheme", null, ["dark"]), {
          error_code: "EGO_POLICY_DENIED",
        });
        targets.push({ targetId: "user-tab", type: "page", url: homeUrl() });
        for (const method of ["Target.targetCreated", "Target.targetCrashed"]) {
          chrome.bridge.onEvent({
            method,
            params: { targetInfo: targets.at(-1), targetId: "user-tab" },
          });
        }
        const [
          {
            tabs: [tabA],
          },
          {
            tabs: [tabB],
          },
        ] = await Promise.all([
          a.call("listTabs", x.id),
          b.call("listTabs", y.id),
        ]);
        assert.notEqual(tabA.targetId, tabB.targetId);
        for (const targetId of ["user-tab", tabA.targetId]) {
          await assert.rejects(
            b.call("cdp", y.id, [
              { method: "Target.attachToTarget", params: { targetId } },
            ]),
            { error_code: "EGO_WEB_CONTENTS_UNAVAILABLE" },
          );
        }
        a.socket.destroy();
        assert.equal(closes, 0);
        assert.equal(
          (await b.call("listTabs", y.id)).tabs[0].targetId,
          tabB.targetId,
        );
        if (trigger === "stop") await b.call("stop");
        if (trigger === "transport") chrome.bridge.onClose?.();
        if (trigger === "signal") liveSignals()[0]();
        if (trigger === "watchdog") {
          hanging = true;
          const keepAlive = setTimeout(() => {}, 100);
          await watchdog.check().finally(() => clearTimeout(keepAlive));
        }
        for (let i = 0; i < 100 && existsSync(hostSocket); i++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(existsSync(hostSocket), false);
        assert.equal(accepting, false);
        assert.equal(closes, 1);
        assert.equal(processReads, 0);
        assert.equal(opens, 1);
        assert.equal(await readFile(externalSocket, "utf8"), "external");
        assert.equal(await readFile(saved, "utf8"), "owned session");
        assert.ok(
          !calls.some(
            ({ method, params }) =>
              method === "Browser.close" ||
              method === "Page.reload" ||
              params?.targetId === "user-tab",
          ),
        );
      } finally {
        liveSignals()[0]?.();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("borrowed Dock Cairn exposes user-opened tabs as ownership=user and protects them across claim/complete/close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dock-user-claim-"));
  await writeFile(join(dir, "host.sock"), "daemon");
  const { chrome, targets, calls } = fixture();
  chrome.ownedProcess = false;
  chrome.close = async () => {
    chrome.bridge.onClose?.();
  };
  let connect;
  const makeServer = (accept) =>
    Object.assign(new EventEmitter(), {
      listen(_path, ready) {
        connect = accept;
        ready();
      },
      close(done) {
        done();
      },
    });
  const makeClient = () => {
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      setEncoding() {},
      write(line) {
        socket.emit("reply", JSON.parse(line));
      },
      end(line, done) {
        socket.write(line);
        done();
      },
      destroy() {
        socket.destroyed = true;
        socket.emit("close");
      },
    });
    connect(socket);
    let id = 0;
    return {
      socket,
      call(method, spaceId = null, args = []) {
        const request = { id: ++id, method, spaceId, args };
        return new Promise((resolve, reject) => {
          const handler = (reply) => {
            if (reply.id !== request.id) return;
            socket.off("reply", handler);
            reply.error ? reject(reply.error) : resolve(reply.result);
          };
          socket.on("reply", handler);
          socket.emit("data", JSON.stringify(request) + "\n");
        });
      },
    };
  };
  const existingSignals = new Set(process.listeners("SIGTERM"));
  const liveSignals = () =>
    process.listeners("SIGTERM").filter((s) => !existingSignals.has(s));
  try {
    await daemon.runLinuxHost(dir, {
      openChrome: async () => chrome,
      makeServer,
    });
    const client = makeClient();
    const hello = await client.call("hello");
    assert.equal(hello.ownedProcess, false);

    // No user tabs yet: listTaskSpaces stays empty.
    assert.deepEqual((await client.call("listTaskSpaces")).taskSpaces, []);

    const agent = await client.call("createTaskSpace", null, ["agent-work"]);
    targets.push(
      {
        targetId: "user-tab-1",
        type: "page",
        url: "https://example.com/account",
        browserContextId: "default-dock-ctx",
      },
      {
        targetId: "user-tab-2",
        type: "page",
        url: "https://example.com/settings",
        browserContextId: "default-dock-ctx",
      },
    );

    const listed = (await client.call("listTaskSpaces")).taskSpaces;
    const userSpace = listed.find((space) => space.ownership === "user");
    assert.ok(userSpace, "expected borrowed Dock user space in listTaskSpaces");
    assert.equal(userSpace.id, 1);
    assert.equal(userSpace.createdBy, "user");
    assert.equal(userSpace.isolation, "shared");
    assert.equal(userSpace.profileName, "Cairn Dock (user)");
    assert.equal(userSpace.browserContextId, "");

    // Ephemeral agent space still cannot touch unclaimed user tabs.
    await assert.rejects(
      client.call("cdp", agent.id, [
        { method: "Target.attachToTarget", params: { targetId: "user-tab-1" } },
      ]),
      { error_code: "EGO_WEB_CONTENTS_UNAVAILABLE" },
    );
    assert.ok(
      !calls.some(
        ({ method, params }) =>
          (method === "Target.attachToTarget" ||
            method === "Target.closeTarget" ||
            method === "Page.reload" ||
            method === "Browser.close") &&
          String(params?.targetId ?? "").startsWith("user-tab-"),
      ),
    );

    // Explicit claim attaches existing user tabs to the claimed space.
    const claimed = await client.call("claimTaskSpace", null, [
      userSpace.id,
      "claimed-user",
    ]);
    assert.equal(claimed.id, userSpace.id);
    assert.equal(claimed.ownership, "agent");
    assert.equal(claimed.name, "claimed-user");
    const claimedTabs = (await client.call("listTabs", claimed.id)).tabs;
    assert.deepEqual(
      claimedTabs.map((t) => t.targetId),
      ["user-tab-1", "user-tab-2"],
    );

    // Completing returns control to user and releases tab ownership.
    await client.call("completeTaskSpace", claimed.id, [
      { skipAuthSave: true },
    ]);
    await assert.rejects(client.call("listTabs", claimed.id), {
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    });

    // Re-claim and close must never close pre-existing user tabs.
    await client.call("claimTaskSpace", null, [userSpace.id]);
    await client.call("closeTaskSpace", userSpace.id, [{ skipAuthSave: true }]);
    assert.ok(
      !calls.some(
        ({ method, params }) =>
          method === "Target.closeTarget" &&
          String(params?.targetId ?? "").startsWith("user-tab-"),
      ),
    );
    const afterClose = (await client.call("listTaskSpaces")).taskSpaces;
    const restored = afterClose.find((space) => space.id === userSpace.id);
    assert.ok(restored);
    assert.equal(restored.ownership, "user");

    // Closing all user tabs removes the synthetic user space on next listing.
    targets.length = 0;
    const afterTabsGone = (await client.call("listTaskSpaces")).taskSpaces;
    assert.equal(
      afterTabsGone.find((space) => space.id === userSpace.id),
      undefined,
    );

    await client.call("stop");
  } finally {
    for (const listener of liveSignals()) listener();
    await rm(dir, { recursive: true, force: true });
  }
});

test("host enforces overlayProtocol v1 Cairn.* firewall, pause input gate, Dock stop safety, and clean capture gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "host-overlay-v1-"));
  await writeFile(join(dir, "host.sock"), "daemon");
  const { chrome, targets, calls } = fixture();
  chrome.ownedProcess = false;
  chrome.close = async () => {
    chrome.bridge.onClose?.();
  };
  let failHide = false;
  const baseCall = chrome.bridge.call.bind(chrome.bridge);
  chrome.bridge.call = async (method, params, sessionId, timeoutMs) => {
    if (
      method === "Runtime.evaluate" &&
      String(params?.expression ?? "").includes("data-cairn-hidden")
    ) {
      return {
        result: {
          value: failHide
            ? { present: true, hidden: false }
            : { present: true, hidden: true },
        },
      };
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: true } };
    }
    if (method === "Page.captureScreenshot") {
      return { data: "iVBORw0KGgo=" };
    }
    return baseCall(method, params, sessionId, timeoutMs);
  };
  let connect;
  const makeServer = (accept) =>
    Object.assign(new EventEmitter(), {
      listen(_path, ready) {
        connect = accept;
        ready();
      },
      close(done) {
        done();
      },
    });
  const makeClient = () => {
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      setEncoding() {},
      write(line) {
        socket.emit("reply", JSON.parse(line));
      },
      end(line, done) {
        socket.write(line);
        done();
      },
      destroy() {
        socket.destroyed = true;
        socket.emit("close");
      },
    });
    connect(socket);
    let id = 0;
    return {
      socket,
      call(method, spaceId = null, args = []) {
        const request = { id: ++id, method, spaceId, args };
        return new Promise((resolve, reject) => {
          const handler = (reply) => {
            if (reply.id !== request.id) return;
            socket.off("reply", handler);
            reply.error ? reject(reply.error) : resolve(reply.result);
          };
          socket.on("reply", handler);
          socket.emit("data", JSON.stringify(request) + "\n");
        });
      },
    };
  };
  const existingSignals = new Set(process.listeners("SIGTERM"));
  const liveSignals = () =>
    process.listeners("SIGTERM").filter((s) => !existingSignals.has(s));
  try {
    await daemon.runLinuxHost(dir, {
      openChrome: async () => chrome,
      makeServer,
    });
    const client = makeClient();
    const hello = await client.call("hello");
    assert.equal(hello.overlayProtocol, 1);
    assert.equal(hello.overlayBackend, "page_fallback");

    const caps = await client.call("getOverlayCapabilities");
    assert.equal(caps.modeLabel, "PAGE_ONLY_FALLBACK");

    targets.push({
      targetId: "dock-user-1",
      type: "page",
      url: "https://example.com/user",
      browserContextId: "default-dock-ctx",
    });
    await client.call("listTaskSpaces");
    const claimed = await client.call("claimTaskSpace", null, [1, "UserDoc"]);
    const state = await client.call("getOverlayState", claimed.id);
    assert.equal(state.ownership, "user");

    // Private Cairn.* methods must never forward to renderer CDP.
    await assert.rejects(
      client.call("cdp", claimed.id, [{ method: "Cairn.controlTask" }]),
      { error_code: "EGO_POLICY_DENIED" },
    );

    // Hint mounts fallback overlay on active tab.
    const hintRes = await client.call("agentOverlayHint", claimed.id, [
      {
        spaceId: claimed.id,
        targetId: "dock-user-1",
        leaseEpoch: state.epoch,
        seq: 1,
        stateHint: "acting",
        action: {
          kind: "click",
          phase: "dispatch",
          point: { space: "root_viewport_css", x: 100, y: 120 },
        },
      },
    ]);
    assert.equal(hintRes.accepted, true);
    await new Promise((r) => setTimeout(r, 20));

    // Empty capabilityNonce must be rejected instead of falling back to trustedDirect.
    const emptyNonce = await client.call("controlTask", claimed.id, [
      {
        spaceId: claimed.id,
        leaseEpoch: state.epoch,
        requestId: "empty-nonce-1",
        command: "pause",
        capabilityNonce: "",
      },
    ]);
    assert.equal(emptyNonce.ok, false);
    assert.equal(emptyNonce.status, "rejected_invalid_nonce");

    // Pause via issued single-use nonce blocks subsequent agent Input.* dispatches.
    const pauseNonce = await client.call("issueControlNonce", claimed.id, [
      claimed.id,
      { command: "pause", ttlMs: 30_000 },
    ]);
    const paused = await client.call("controlTask", claimed.id, [
      {
        spaceId: claimed.id,
        leaseEpoch: state.epoch,
        requestId: "pause-1",
        command: "pause",
        capabilityNonce: pauseNonce.nonce,
      },
    ]);
    assert.equal(paused.ok, true);
    assert.equal(paused.state.state, "paused");
    await assert.rejects(
      client.call("cdp", claimed.id, [
        {
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: 1, y: 1 },
        },
      ]),
      { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
    );

    // Resume restores agent authority cleanly.
    const resumed = await client.call("controlTask", claimed.id, [
      {
        spaceId: claimed.id,
        leaseEpoch: paused.state.epoch,
        requestId: "resume-1",
        command: "resume",
      },
    ]);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.state.state, "planning");

    // Clean capture fails closed when overlay cannot be verified hidden.
    const { sessionId } = await client.call("cdp", claimed.id, [
      {
        method: "Target.attachToTarget",
        params: { targetId: "dock-user-1", flatten: true },
      },
    ]);
    failHide = true;
    await assert.rejects(
      client.call("cdp", claimed.id, [
        { method: "Page.captureScreenshot", sessionId },
      ]),
      { error_code: "CAPTURE_OVERLAY_UNVERIFIED" },
    );
    await assert.rejects(
      client.call("cdp", claimed.id, [
        { method: "Page.printToPDF", sessionId },
      ]),
      { error_code: "CAPTURE_OVERLAY_UNVERIFIED" },
    );
    failHide = false;
    const shot = await client.call("cdp", claimed.id, [
      { method: "Page.captureScreenshot", sessionId },
    ]);
    assert.equal(shot.data, "iVBORw0KGgo=");

    // Stop on borrowed Dock user space releases claim and never closes user tabs.
    const stopped = await client.call("controlTask", claimed.id, [
      {
        spaceId: claimed.id,
        leaseEpoch: resumed.state.epoch,
        requestId: "stop-1",
        command: "stop",
      },
    ]);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.releaseClaim, true);
    assert.equal(stopped.closeTargetsAllowed, false);
    assert.ok(
      !calls.some(
        ({ method, params }) =>
          method === "Target.closeTarget" && params?.targetId === "dock-user-1",
      ),
    );
    await client.call("stop");
  } finally {
    for (const listener of liveSignals()) listener();
    await rm(dir, { recursive: true, force: true });
  }
});
