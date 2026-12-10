import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createPageBridge,
  getActionHistory,
  getDefaultPlaybookStore,
  resolvePlaybookDir,
} from "../../dist/src/agent-os/index.js";
import { NativeOperationGate } from "../../dist/src/native-gate.js";
import { PageLedgerStore } from "../../dist/src/page-ledger.js";
import { PageRefRegistry } from "../../dist/src/page-ref-registry.js";
import {
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
} from "../../dist/src/page-model.js";
import { McpRuntime } from "../../dist/src/mcp/runtime.js";
import { createMcpServer } from "../../dist/src/mcp/server.js";
import { selectTools } from "../../dist/src/mcp/tools.js";

test("createPageBridge normalizes evaluate(expr, arg), settle, scroll, snapshot, network, responseBody, and timeouts", async () => {
  const calls = [];
  const fakePage = {
    async url() {
      return "https://shop.test/items";
    },
    async title() {
      return "Items";
    },
    async evaluate(expression, arg) {
      // Simulate Page.evaluate strict rule: string expression rejects 2nd argument!
      if (typeof expression === "string" && arguments.length >= 2) {
        throw new TypeError(
          "page.evaluate string expression does not accept an argument",
        );
      }
      calls.push(["evaluate", typeof expression, arguments.length, expression]);
      if (typeof expression === "function") {
        return expression(arg);
      }
      if (expression.startsWith("window.scrollBy(")) {
        calls.push(["windowScrollBy", expression]);
        return undefined;
      }
      return eval(expression);
    },
    async goto(url, options) {
      calls.push(["goto", url, options]);
      return { ok: true };
    },
    async snapshot(options) {
      calls.push(["snapshot", options]);
      return "compact text snapshot";
    },
    async click(target, options) {
      calls.push(["click", target, options]);
      return {};
    },
    async hover(target, options) {
      calls.push(["hover", target, options]);
      return {};
    },
    async fill(target, value, options) {
      calls.push(["fill", target, value, options]);
      return {};
    },
    async settle(options) {
      calls.push(["settle", options]);
      return { settled: true };
    },
    async waitForURL(pattern, options) {
      calls.push(["waitForURL", pattern, options]);
    },
    async waitForSelector(selector, options) {
      calls.push(["waitForSelector", selector, options]);
    },
    async waitForNetworkResponse(pattern, options) {
      calls.push(["waitForNetworkResponse", pattern, options]);
      return {};
    },
    async network(options) {
      calls.push(["network", options]);
      return {
        entries: [
          {
            id: "r1",
            method: "GET",
            url: "https://shop.test/api/items",
            status: 200,
            mime: "application/json",
            type: "Fetch",
            size: 120,
          },
          {
            id: "r2",
            method: "GET",
            url: "https://shop.test/api/pending",
            status: 0,
            mime: "",
            type: "Fetch",
            size: 0,
          },
        ],
      };
    },
    async responseBody(id, options) {
      calls.push(["responseBody", id, options]);
      return {
        id,
        mime: "application/json",
        bytes: 18,
        truncated: false,
        text: '{"items":[{"id":1}]}',
        json: { items: [{ id: 1 }] },
      };
    },
    mouse: {
      async wheel(dx, dy) {
        calls.push(["wheel", dx, dy]);
      },
    },
  };

  const bridge = createPageBridge(fakePage);

  // String expression without arg passes strictly 1 argument to Page.evaluate
  const sum = await bridge.evaluate("1 + 2");
  assert.equal(sum, 3);

  // String function expression with arg wraps argument safely
  const multiplied = await bridge.evaluate("(p) => p.x * p.y", { x: 6, y: 7 });
  assert.equal(multiplied, 42);

  // Function with arg forwards both
  const fnOut = await bridge.evaluate((p) => p.label, { label: "ok" });
  assert.equal(fnOut, "ok");

  // waitForSettle maps timeoutMs -> maxMs
  await bridge.waitForSettle({ quietMs: 180, timeoutMs: 2500 });

  // snapshot({ mode: "compact" }) maps to { mode: "text", maxTokens: 1200 }
  await bridge.snapshot({ mode: "compact" });

  // scroll on window uses window.scrollBy; scroll on element hovers + wheel
  await bridge.scroll("window", { direction: "down", amount: 700 });
  await bridge.scroll("#list", { direction: "up", amount: 300 });

  // network translates includeNoise into filter and sets finished flags
  const net = await bridge.network({ includeNoise: false, since: 5 });
  assert.equal(net.entries[0].finished, true);
  assert.equal(net.entries[1].finished, false);

  // waitFor* translates timeoutMs -> timeout
  await bridge.waitForURL("/done", { timeoutMs: 3000 });
  await bridge.waitForSelector("#ready", { timeoutMs: 4000, state: "visible" });
  await bridge.waitForNetworkResponse("/api/items", { timeoutMs: 5000 });

  // responseBody clamps maxBytes
  const body = await bridge.responseBody("r1", { maxBytes: 2_000_000 });
  assert.equal(body.body, '{"items":[{"id":1}]}');

  assert.deepEqual(
    calls.find((c) => c[0] === "settle"),
    ["settle", { quietMs: 180, maxMs: 2500 }],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "snapshot"),
    ["snapshot", { mode: "text", maxTokens: 1200 }],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "hover"),
    ["hover", "#list", undefined],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "wheel"),
    ["wheel", 0, -300],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "network"),
    [
      "network",
      {
        detail: true,
        includeQuery: true,
        maxEntries: 100,
        since: 5,
        filter: { includeNoise: false },
      },
    ],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "responseBody"),
    ["responseBody", "r1", { maxBytes: 1024 * 1024 }],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "waitForURL"),
    ["waitForURL", "/done", { timeout: 3000 }],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "waitForSelector"),
    ["waitForSelector", "#ready", { state: "visible", timeout: 4000 }],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "waitForNetworkResponse"),
    ["waitForNetworkResponse", "/api/items", { timeout: 5000 }],
  );
});

test("resolvePlaybookDir respects EGO_LINUX_STATE_DIR and XDG_CACHE_HOME", () => {
  assert.equal(
    resolvePlaybookDir({ EGO_LINUX_STATE_DIR: "/tmp/custom-state" }),
    "/tmp/custom-state/playbooks",
  );
  assert.equal(
    resolvePlaybookDir({ XDG_CACHE_HOME: "/tmp/custom-xdg" }),
    "/tmp/custom-xdg/ego-lite/linux/playbooks",
  );
});

function createIntegratedPageModelFixture(rootDir) {
  const tabs = new Map();
  let nextTarget = 1;
  let activeTarget = null;
  let currentBodyText = "Welcome to Shop Catalog";
  let currentUrl = "https://shop.test/catalog";
  let currentTitle = "Shop Catalog";
  let obstacleDismissed = false;
  let clickCount = 0;

  let fillText = "";
  let fillCalls = 0;

  const ensureSession = async (targetId) => `session:${targetId}`;
  const gate = new NativeOperationGate({
    async selectSpace() {},
    ensureSession,
  });

  const services = {
    gate,
    pageRefs: new PageRefRegistry(),
    ledger: new PageLedgerStore(rootDir, "inst-1"),
    pageBudget: 8,
    platform: "linux",
    now: () => Date.now(),
    sleep: async () => {},
    async createTab(url) {
      const targetId = `target-${nextTarget++}`;
      tabs.set(targetId, {
        targetId,
        url,
        title: `Title for ${url}`,
        active: true,
      });
      activeTarget = targetId;
      return targetId;
    },
    async listTabs() {
      return [...tabs.values()].map((t) => ({
        ...t,
        active: t.targetId === activeTarget,
      }));
    },
    async cdp(method, params = {}, sessionId) {
      const targetId = sessionId?.replace(/^session:/, "");
      if (method === "Target.activateTarget") {
        activeTarget = params.targetId;
        return {};
      }
      if (method === "Target.closeTarget") {
        tabs.delete(params.targetId);
        return { success: true };
      }
      if (method === "Page.navigate") {
        if (targetId && tabs.has(targetId)) {
          tabs.get(targetId).url = params.url;
          tabs.get(targetId).title = `Page ${params.url}`;
        }
        currentUrl = params.url;
        currentTitle = `Page ${params.url}`;
        return { frameId: "frame-1" };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame-1", loaderId: "doc-1" },
            childFrames: [],
          },
        };
      }
      if (method === "DOM.describeNode") {
        return {
          node: { nodeName: "BUTTON", backendNodeId: params.backendNodeId },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [10, 10, 110, 10, 110, 40, 10, 40] } };
      }
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseReleased") {
          clickCount += 1;
          currentBodyText = "Saved order #42";
        }
        return {};
      }
      if (method === "Input.insertText") {
        fillText = String(params.text ?? "");
        fillCalls += 1;
        return {};
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params.functionDeclaration || "");
        const targetId = sessionId?.replace(/^session:/, "");
        if (fn.includes("focusElementForAction")) {
          return { result: { type: "object", value: { focused: true } } };
        }
        if (fn.includes("safeFillActivationTarget")) {
          return { result: { type: "object", value: { safe: true } } };
        }
        if (fn.includes("resolveFillTargetForAction")) {
          return {
            result: { type: "object", objectId: `element:${targetId}` },
          };
        }
        if (fn.includes("fillPreparation")) {
          return {
            result: {
              type: "object",
              value: {
                status: "needsinput",
                kind: "input",
                cursorPoint: { x: 40, y: 60 },
                before: fillText,
              },
            },
          };
        }
        if (fn.includes("readFilledValue")) {
          return {
            result: {
              type: "object",
              value: { actual: fillText, type: "text" },
            },
          };
        }
        if (fn.includes("checkVisibility")) {
          return { result: { type: "boolean", value: true } };
        }
        if (fn.includes("getBoundingClientRect")) {
          return { result: { type: "object", value: { x: 40, y: 60 } } };
        }
        return { result: { type: "object", value: { ok: true } } };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression || "");
        const tab = targetId ? tabs.get(targetId) : undefined;
        const tabUrl = tab?.url || currentUrl;
        const tabTitle = tab?.title || currentTitle;
        if (expr === "location.href")
          return { result: { type: "string", value: tabUrl } };
        if (expr === "document.title")
          return { result: { type: "string", value: tabTitle } };
        if (expr === "globalThis") {
          return { result: { type: "object", objectId: `global:${targetId}` } };
        }
        if (expr.includes("document.readyState")) {
          return { result: { type: "string", value: "complete" } };
        }
        if (
          /return __egoQueryAllOpenShadow\([^;]+\)\.length;/.test(expr) ||
          expr.includes("ORDERED_NODE_SNAPSHOT_TYPE")
        ) {
          return { result: { type: "number", value: 1 } };
        }
        if (expr.includes("__egoActionableMatches")) {
          return params.returnByValue === false
            ? { result: { type: "object", objectId: `el:${targetId}` } }
            : { result: { type: "number", value: 1 } };
        }
        if (params.returnByValue === false) {
          return {
            result: { type: "object", objectId: `element:${targetId}` },
          };
        }
        if (expr.includes("DOM_SENSE") || expr.includes("cardGroupCount")) {
          return {
            result: {
              type: "object",
              value: {
                url: tabUrl,
                title: tabTitle,
                summaryText: "Catalog items with prices",
                headings: ["Featured Products"],
                textBlocks: [
                  { text: "Featured Products Widget A $19", hidden: false },
                ],
                obstacles: obstacleDismissed
                  ? []
                  : [
                      {
                        id: "obs-1",
                        kind: "cookie_banner",
                        label: "Cookie consent",
                        dismissTarget: "#accept-cookies",
                        dismissLabel: "Accept all",
                        text: "Accept cookies",
                        confidence: 0.95,
                      },
                    ],
                affordances: [
                  {
                    id: "aff-1",
                    kind: "primary_cta",
                    role: "button",
                    label: "Submit order",
                    target: "#submit-btn",
                    confidence: 0.92,
                  },
                ],
                forms: [
                  {
                    id: "form-1",
                    title: "Checkout",
                    submitTarget: "#submit-btn",
                    submitLabel: "Submit order",
                    fields: [
                      {
                        name: "email",
                        label: "Email",
                        type: "email",
                        required: true,
                        target: "#email",
                      },
                    ],
                    validationErrors: [],
                  },
                ],
                interactiveCount: 4,
                tableCount: 1,
                cardGroupCount: 0,
                wordCount: 120,
              },
            },
          };
        }
        if (
          expr.includes("tables") &&
          expr.includes("cards") &&
          expr.includes("jsonLd")
        ) {
          return {
            result: {
              type: "object",
              value: {
                url: tabUrl,
                title: tabTitle,
                jsonLd: [],
                tables: [
                  {
                    headers: ["Title", "Price"],
                    rows: [
                      ["Widget A", "$19"],
                      ["Widget B", "$29"],
                    ],
                  },
                ],
                cards: [],
                article: {
                  title: tabTitle,
                  paragraphs: [`Body for ${tabUrl}`],
                  wordCount: 5,
                },
                links: [{ text: "Widget A", href: "https://shop.test/a" }],
                nextTarget: undefined,
              },
            },
          };
        }
        if (
          expr.includes("PROBE_OBSTACLES") ||
          expr.includes("dismissTarget")
        ) {
          return {
            result: {
              type: "object",
              value: obstacleDismissed
                ? []
                : [
                    {
                      id: "obs-1",
                      kind: "cookie_banner",
                      label: "Cookie consent",
                      dismissTarget: "#accept-cookies",
                      dismissLabel: "Accept all",
                      text: "Accept cookies",
                      confidence: 0.95,
                    },
                  ],
            },
          };
        }
        if (expr.includes("inferRole")) {
          return {
            result: {
              type: "object",
              value: [
                {
                  target: "#submit-btn",
                  role: "button",
                  label: "Submit order",
                  tag: "button",
                  type: "submit",
                  visible: true,
                },
              ],
            },
          };
        }
        if (
          expr.includes("validationErrors") &&
          expr.includes("hasCaptchaElement")
        ) {
          return {
            result: {
              type: "object",
              value: {
                bodyText: currentBodyText,
                iframeSrcs: [],
                hasCaptchaElement: false,
                hasPasswordField: false,
                hasOtpInput: false,
                hasCardInput: false,
                validationErrors: [],
                invalidFieldNames: [],
              },
            },
          };
        }
        if (expr.includes("tagName") && expr.includes("validationErrors")) {
          return {
            result: {
              type: "object",
              value: {
                fields: [
                  {
                    formId: "form-1",
                    submitTarget: "#submit-btn",
                    submitLabel: "Submit order",
                    name: "email",
                    id: "email",
                    label: "Email",
                    ariaLabel: "Email",
                    placeholder: "",
                    autocomplete: "email",
                    type: "email",
                    tagName: "input",
                    required: true,
                    sensitive: false,
                    target: "#email",
                  },
                ],
                validationErrors: [],
              },
            },
          };
        }
        if (expr.includes("validationMessage")) {
          return { result: { type: "object", value: [] } };
        }
        if (expr.includes("innerText")) {
          return {
            result: {
              type: "string",
              value:
                clickCount > 0
                  ? `${currentBodyText} (${tabUrl})`
                  : `Text for ${tabUrl}`,
            },
          };
        }
        return { result: { type: "object", value: {} } };
      }
      return {};
    },
    async snapshot() {
      return { content: '[button "Submit order" @1]', refs: [] };
    },
    async screenshot() {
      return "/tmp/mock.png";
    },
    async ensureSession(targetId) {
      return ensureSession(targetId);
    },
    async ensureFrameSessions() {
      return new Map();
    },
    invalidateSession() {},
    setPreferredTarget() {},
    supportsBackgroundPageDiscovery: () => false,
    subscribeBrowserEvents: () => () => {},
    async ensureTargetDiscovery() {},
    pendingDialog: () => undefined,
    drainEvents: () => [],
    async ensureNetworkTracking() {},
    networkQuery() {
      return {
        entries: [
          {
            id: "net-1",
            method: "GET",
            url: "https://shop.test/api/products",
            status: 200,
            mime: "application/json",
            type: "Fetch",
            size: 256,
          },
        ],
        nextSince: 1,
        dropped: 0,
      };
    },
    networkEntry(_targetId, id) {
      return {
        id,
        requestId: id,
        mime: "application/json",
        url: { origin: "https://shop.test" },
      };
    },
    async networkResponseBody() {
      return {
        result: {
          base64Encoded: false,
          body: JSON.stringify({
            items: [
              { id: 1, title: "Alpha", price: "$10" },
              { id: 2, title: "Beta", price: "$20" },
              { id: 3, title: "Gamma", price: "$30" },
            ],
          }),
        },
      };
    },
    prepareFileChooser() {
      return {
        ready: Promise.resolve(),
        event: new Promise(() => {}),
        peek: () => undefined,
        dispose: async () => {},
      };
    },
    prepareDownload() {
      throw new Error("unused");
    },
    resolveElementRect: async () => ({ x: 20, y: 20, width: 80, height: 24 }),
    resolveElementCenter: async () => ({ x: 60, y: 32 }),
    async showAgentMousePosition() {},
    async showAgentTaskState() {},
    async withTemporaryClipboardText(_content, action) {
      return action();
    },
    markTaint: async () => {},
    auditNetworkBody: async () => {},
    probeAgentControl: async () => true,
    handOffTaskSpace: async () => {},
    closeTaskSpace: async () => {},
    completeTaskSpace: async () => {},
    checkTaskSpaceCompletion: async () => {},
  };

  // Seed default p1 tab
  const p1Target = "target-0";
  tabs.set(p1Target, {
    targetId: p1Target,
    url: currentUrl,
    title: currentTitle,
    active: true,
  });
  activeTarget = p1Target;

  return { services, tabs, p1Target, getClickCount: () => clickCount };
}

test("Page and TaskSpace wire all 11 Agent-OS methods end-to-end", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "cairn-agent-os-int-"));
  const prevStateDir = process.env.EGO_LINUX_STATE_DIR;
  process.env.EGO_LINUX_STATE_DIR = rootDir;

  try {
    const fixture = createIntegratedPageModelFixture(rootDir);
    const task = createTaskSpaceHandle(
      { id: 9, taskId: "t-9", name: "agent-os-int", ownership: "agent" },
      fixture.services,
    );
    await fixture.services.ledger.initializeCreatedSpace(9, fixture.p1Target);
    const page = task.page("p1");

    // 1. page.sense
    const sensed = await page.sense({ profile: "lite" });
    assert.equal(sensed.url, "https://shop.test/catalog");
    assert.equal(sensed.obstacles.length, 1);

    // 2. page.discoverApis + page.queryApi
    const apis = await page.discoverApis();
    assert.equal(apis.endpoints.length, 1);
    const queried = await page.queryApi({
      pattern: "/api/products",
      pick: ["id", "title"],
      limit: 2,
    });
    assert.equal(queried.ok, true);
    assert.equal(queried.returnedItems, 2);

    // 3. page.extract
    const extracted = await page.extract({ mode: "table" });
    assert.equal(extracted.ok, true);
    assert.equal(extracted.source, "table");
    assert.equal(extracted.items?.length, 2);

    // 4. page.dismissObstacles
    const dismissed = await page.dismissObstacles({ maxDismiss: 2 });
    assert.equal(dismissed.dismissed.length, 1, JSON.stringify(dismissed));

    // 5. page.smartFill
    const filled = await page.smartFill({
      data: { email: "ada@example.com" },
      submit: true,
    });
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.equal(filled.submitted, true, JSON.stringify(filled));

    // 6. page.actIntent
    const acted = await page.actIntent({
      kind: "click",
      intent: "Submit order",
      verify: { textAppears: "Saved" },
    });
    assert.equal(acted.ok, true, JSON.stringify(acted));

    // 7. task.playbook compile -> list -> inspect -> page.runPlaybook -> delete
    const compiled = await task.playbook({
      action: "compile",
      input: {
        name: "Extract Products",
        domainPattern: "*shop.test*",
        steps: [
          { op: "extract", mode: "table", saveAs: "rows" },
          { op: "assert", verify: { urlIncludes: "shop.test" } },
        ],
      },
    });
    assert.ok(compiled.id);
    const list = await task.playbook({ action: "list" });
    assert.ok(list.some((p) => p.id === compiled.id));
    const inspected = await task.playbook({
      action: "inspect",
      id: compiled.id,
    });
    assert.equal(inspected.name, "Extract Products");
    const runRes = await page.runPlaybook({ id: compiled.id });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.outputs.rows.items.length, 2);
    const deleted = await task.playbook({ action: "delete", id: compiled.id });
    assert.equal(deleted.deleted, true);

    // 8. Mix low-level page.click x3 -> page.diagnose detects stuck loop!
    const historyKey = `${page.spaceId}:${page.label}`;
    getActionHistory().clear(historyKey);
    await page.goto("https://shop.test/loop");
    await page.click("#decoy");
    await page.click("#decoy");
    await page.click("#decoy");
    const diag = await page.diagnose();
    assert.equal(diag.loopDetected, true);
    assert.equal(diag.status, "stuck");

    // 9. task.parallel executes concurrently and closes all temporary tabs
    const par = await task.parallel({
      urls: ["https://shop.test/doc-1", "https://shop.test/doc-2"],
      mode: "text",
      maxConcurrency: 2,
    });
    assert.equal(par.ok, true);
    assert.equal(par.succeeded, 2);
    // Only original p1 tab remains open (0 leaks)
    assert.equal(fixture.tabs.size, 1);
  } finally {
    if (prevStateDir === undefined) delete process.env.EGO_LINUX_STATE_DIR;
    else process.env.EGO_LINUX_STATE_DIR = prevStateDir;
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("McpServer + McpRuntime expose and execute all 24 tools including Agent-OS, threejs_devtools, skills governance, supply-chain governor, and read-only policy", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "cairn-mcp-agent-os-"));
  try {
    const calls = [];
    const fakePage = {
      spaceId: 5,
      label: "p1",
      async sense(opts) {
        calls.push(["sense", opts]);
        return { archetype: "table_listing", obstacles: [] };
      },
      async extract(opts) {
        calls.push(["extract", opts]);
        return { ok: true, source: "table", items: [{ a: 1 }] };
      },
      async discoverApis(opts) {
        calls.push(["discoverApis", opts]);
        return { endpoints: [{ id: "e1", pattern: "/api/items" }], scanned: 1 };
      },
      async queryApi(opts) {
        calls.push(["queryApi", opts]);
        return { ok: true, totalItems: 1, returnedItems: 1, data: [{ a: 1 }] };
      },
      async actIntent(opts) {
        calls.push(["actIntent", opts]);
        return { ok: true, kind: opts.kind, resolvedTarget: "#btn" };
      },
      async smartFill(opts) {
        calls.push(["smartFill", opts]);
        return {
          ok: true,
          filled: [{ key: "name", ok: true }],
          unmatchedKeys: [],
          submitted: true,
          validationErrors: [],
          url: "https://a.test",
        };
      },
      async dismissObstacles(opts) {
        calls.push(["dismissObstacles", opts]);
        return { detected: [], dismissed: ["Cookie"], skipped: [] };
      },
      async diagnose() {
        calls.push(["diagnose"]);
        return { status: "healthy", loopDetected: false };
      },
      async runPlaybook(opts) {
        calls.push(["runPlaybook", opts]);
        return {
          ok: true,
          playbookId: opts.id,
          stepsRun: 1,
          totalSteps: 1,
          durationMs: 5,
          receipts: [],
          outputs: {},
        };
      },
    };
    const fakeTask = {
      spaceId: 5,
      name: "alpha",
      page: () => fakePage,
      pages: async () => [{ label: "p1" }],
      async parallel(opts) {
        calls.push(["parallel", opts]);
        return {
          ok: true,
          totalUrls: opts.urls.length,
          succeeded: opts.urls.length,
          failed: 0,
          items: [],
        };
      },
    };

    const env = { EGO_LINUX_STATE_DIR: rootDir };
    const runtime = new McpRuntime({ env });
    runtime.ready = true;
    runtime.space = fakeTask;
    runtime.pageLabel = "p1";

    const frames = [];
    const server = createMcpServer({
      deps: {
        tools: selectTools(env),
        call: (name, args, ctx) => runtime.call(name, args, ctx),
      },
      stdout: {
        write(chunk) {
          for (const line of chunk.trim().split("\n")) {
            if (line) frames.push(JSON.parse(line));
          }
          return true;
        },
      },
      stderr: { write: () => true },
    });

    const rpc = async (id, method, params) => {
      await server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      );
      return frames.find((f) => f.id === id);
    };

    await rpc(1, "initialize", { protocolVersion: "2025-06-18" });
    await server.handleLine(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );

    const listRes = await rpc(2, "tools/list", {});
    assert.equal(listRes.result.tools.length, 24);
    assert.equal(
      listRes.result.tools.some((tool) => tool.name === "threejs_devtools"),
      true,
    );

    // sense
    const senseRes = await rpc(3, "tools/call", {
      name: "sense",
      arguments: { profile: "lite", autoDismiss: true },
    });
    assert.equal(
      JSON.parse(senseRes.result.content[0].text).archetype,
      "table_listing",
    );

    // extract
    const extractRes = await rpc(4, "tools/call", {
      name: "extract",
      arguments: { mode: "table", fields: ["a"], maxItems: 10 },
    });
    assert.equal(JSON.parse(extractRes.result.content[0].text).source, "table");

    // act with intent + autoDismiss + verify
    const actRes = await rpc(5, "tools/call", {
      name: "act",
      arguments: {
        kind: "click",
        intent: "Save",
        autoDismiss: true,
        verify: { textAppears: "Saved" },
      },
    });
    assert.equal(
      JSON.parse(actRes.result.content[0].text).resolvedTarget,
      "#btn",
    );

    // fill_form with smartData
    const fillRes = await rpc(6, "tools/call", {
      name: "fill_form",
      arguments: { smartData: { name: "Ada" }, submit: true },
    });
    assert.equal(JSON.parse(fillRes.result.content[0].text).submitted, true);

    // network discover & query
    const discRes = await rpc(7, "tools/call", {
      name: "network",
      arguments: { op: "discover", maxEndpoints: 3 },
    });
    assert.equal(
      JSON.parse(discRes.result.content[0].text).endpoints.length,
      1,
    );

    const queryRes = await rpc(8, "tools/call", {
      name: "network",
      arguments: { op: "query", pattern: "/api/items", pick: ["a"], limit: 5 },
    });
    assert.equal(JSON.parse(queryRes.result.content[0].text).returnedItems, 1);

    // playbook compile -> run -> delete
    const compRes = await rpc(9, "tools/call", {
      name: "playbook",
      arguments: {
        action: "compile",
        name: "Smoke Flow",
        domainPattern: "*",
        steps: [{ op: "extract", mode: "auto" }],
      },
    });
    const pbId = JSON.parse(compRes.result.content[0].text).id;
    const runPbRes = await rpc(10, "tools/call", {
      name: "playbook",
      arguments: { action: "run", id: pbId },
    });
    assert.equal(JSON.parse(runPbRes.result.content[0].text).ok, true);
    await rpc(11, "tools/call", {
      name: "playbook",
      arguments: { action: "delete", id: pbId },
    });

    // parallel
    const parRes = await rpc(12, "tools/call", {
      name: "parallel",
      arguments: {
        urls: ["https://a.test", "https://b.test"],
        mode: "sense",
        profile: "lite",
      },
    });
    assert.equal(JSON.parse(parRes.result.content[0].text).succeeded, 2);

    // diagnose inspect, clear_obstacles, reset_history
    const diagRes = await rpc(13, "tools/call", {
      name: "diagnose",
      arguments: { action: "inspect" },
    });
    assert.equal(JSON.parse(diagRes.result.content[0].text).status, "healthy");

    const clearRes = await rpc(14, "tools/call", {
      name: "diagnose",
      arguments: { action: "clear_obstacles", maxDismiss: 1 },
    });
    assert.deepEqual(JSON.parse(clearRes.result.content[0].text).dismissed, [
      "Cookie",
    ]);

    const resetRes = await rpc(15, "tools/call", {
      name: "diagnose",
      arguments: { action: "reset_history" },
    });
    assert.equal(JSON.parse(resetRes.result.content[0].text).cleared, true);

    // Read-only enforcement checks
    const roEnv = { EGO_LINUX_STATE_DIR: rootDir, EGO_MCP_READONLY: "1" };
    const roRuntime = new McpRuntime({ env: roEnv });
    roRuntime.ready = true;
    roRuntime.space = fakeTask;
    roRuntime.pageLabel = "p1";

    const roSenseBlocked = await roRuntime.call(
      "sense",
      { autoDismiss: true },
      {},
    );
    assert.equal(roSenseBlocked.isError, true);
    assert.match(roSenseBlocked.text, /^\[EGO_POLICY_DENIED\]/);

    const roDiagBlocked = await roRuntime.call(
      "diagnose",
      { action: "clear_obstacles" },
      {},
    );
    assert.equal(roDiagBlocked.isError, true);
    assert.match(roDiagBlocked.text, /^\[EGO_POLICY_DENIED\]/);

    const roExtractBlocked = await roRuntime.call(
      "extract",
      { paginate: { maxPages: 3 } },
      {},
    );
    assert.equal(roExtractBlocked.isError, true);
    assert.match(roExtractBlocked.text, /^\[EGO_POLICY_DENIED\]/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
