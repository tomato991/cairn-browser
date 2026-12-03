// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinuxHost } from "../../dist/src/linux/host.js";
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
