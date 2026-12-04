import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  ChromeCdpEngine,
  EscalationUnavailableError,
  buildStorageInjectorScript,
  createHybridEngineRouter,
  decideEngineRoute,
  escalatePage,
  replayDomDraftScriptFn,
  sanitizeBundleForLog,
  sanitizeCookiesForCdp,
} from "../../dist/src/engine/index.js";

function createMockFastHttpEngine(options = {}) {
  const createdContexts = [];
  let pageCounter = 0;

  return {
    kind: "fast-http",
    displayName: "Mock FastHttp Engine",
    capabilities: {
      javascript: false,
      screenshots: false,
      webgl: false,
      authInteractive: false,
      softNavigation: true,
      cowFork: true,
      nativeTaint: true,
      zeroCopyDelta: true,
    },
    createdContexts,
    async healthCheck() {
      return { ok: true, estimatedMemoryMb: 4 };
    },
    async createContext(name, ctxOpts) {
      const pages = [];
      const ctx = {
        id: `mock-tier0-ctx-${createdContexts.length + 1}`,
        name,
        engineKind: "fast-http",
        async newPage(url) {
          pageCounter += 1;
          let currentUrl = url ?? "about:blank";
          let currentTitle = "Tier0 Page";
          let closed = false;
          let epoch = 0;
          const bundleToExport = options.bundle ?? {
            schemaVersion: "1.0",
            sourceEngine: "fast-http",
            timestampMs: Date.now(),
            currentUrl,
            proxyBindingId: ctxOpts?.proxyBindingId,
            historyStack: [{ url: currentUrl, title: currentTitle }],
            viewport: {
              width: 1280,
              height: 720,
              deviceScaleFactor: 1,
              userAgent: "CairnFastHttp/0.6",
            },
            cookies: options.cookies ?? [
              {
                name: "sid",
                value: "SUPER_SECRET_SESSION_COOKIE",
                domain: "app.example.com",
                path: "/",
                secure: true,
                httpOnly: true,
              },
            ],
            storage: options.storage ?? {
              version: 1,
              origins: [
                {
                  origin: "https://app.example.com",
                  localStorage: [{ name: "theme", value: "dark" }],
                  sessionStorage: [{ name: "draftStep", value: "2" }],
                },
                {
                  origin: "https://other-origin.example.net",
                  localStorage: [{ name: "leakCheck", value: "MUST_NOT_LEAK" }],
                },
              ],
            },
            ephemeralDomDraft: options.ephemeralDomDraft ?? {
              focusedSelector: "#email",
              scrollPosition: { x: 0, y: 240 },
              dirtyInputs: [
                {
                  stableAnchor: {
                    id: "email",
                    name: "email",
                    cssPath: "form > input#email",
                  },
                  inputType: "text",
                  value: "alice@example.com",
                },
                {
                  stableAnchor: {
                    id: "password",
                    name: "password",
                    cssPath: "form > input#password",
                  },
                  inputType: "text",
                  value: "TopSecretPass!123",
                  isSensitive: true,
                },
              ],
            },
            taintManifest: [],
          };

          const page = {
            id: `tier0-page-${pageCounter}`,
            engineKind: "fast-http",
            capabilities: this.capabilities,
            get closed() {
              return closed;
            },
            async url() {
              return currentUrl;
            },
            async title() {
              return currentTitle;
            },
            async navigate(nextUrl) {
              currentUrl = nextUrl;
              epoch += 1;
              bundleToExport.currentUrl = nextUrl;
              const escalation = options.onNavigateEscalation?.(nextUrl);
              return {
                engine: "fast-http",
                url: nextUrl,
                status: 200,
                title: currentTitle,
                epoch,
                elapsedMs: 2,
                ...(escalation ? { escalation } : {}),
              };
            },
            async snapshot() {
              return {
                engine: "fast-http",
                epoch,
                url: currentUrl,
                title: currentTitle,
                text: `root\n  heading "${currentTitle}"`,
                nodes: [],
                taintFlags: [],
                elapsedMs: 1,
                estimatedTokens: 10,
              };
            },
            async act(cmd) {
              epoch += 1;
              const requiresEscalation = options.onActEscalation?.(cmd);
              return {
                ok: !requiresEscalation?.shouldEscalate,
                engine: "fast-http",
                url: currentUrl,
                epoch,
                elapsedMs: 1,
                ...(requiresEscalation ? { requiresEscalation } : {}),
              };
            },
            async dehydrate() {
              return structuredClone(bundleToExport);
            },
            async hydrate() {},
            async close() {
              closed = true;
            },
          };
          pages.push(page);
          return page;
        },
        async listPages() {
          return pages;
        },
        async exportBundle() {
          return pages[0].dehydrate();
        },
        async importBundle(bundle) {
          const p = await this.newPage(bundle.currentUrl);
          await p.hydrate(bundle);
          return p;
        },
        async close() {
          for (const p of pages) await p.close();
        },
      };
      createdContexts.push(ctx);
      return ctx;
    },
  };
}

function createFakeChromeHarness() {
  const cdpCalls = [];
  const evalHistory = [];
  let docScriptSeq = 0;

  const cdpClient = {
    async call(method, params = {}) {
      cdpCalls.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        docScriptSeq += 1;
        return { identifier: `doc-script-${docScriptSeq}` };
      }
      if (method === "Page.removeScriptToEvaluateOnNewDocument") {
        return {};
      }
      if (method === "Network.setCookies" || method === "Storage.setCookies") {
        return {};
      }
      if (method === "Network.getAllCookies") {
        return { cookies: [] };
      }
      return {};
    },
  };

  const spaceFactory = async (name) => ({
    id: 1,
    name,
    async newPage() {
      let currentUrl = "about:blank";
      let currentTitle = "Chrome Tab";
      return {
        label: "main",
        targetId: "target-1",
        async url() {
          return currentUrl;
        },
        async title() {
          return currentTitle;
        },
        async goto(url) {
          currentUrl = url;
          currentTitle = `Loaded ${new URL(url).hostname}`;
          return { navigated: true };
        },
        async snapshot() {
          return `root\n  textbox "Email" [ref=@1]\n  button "Sign in" [ref=@2]`;
        },
        async click() {
          return { clicked: true };
        },
        async fill() {
          return { filled: true };
        },
        async selectOption() {
          return ["us"];
        },
        async press() {
          return { pressed: true };
        },
        async evaluate(fn, arg) {
          evalHistory.push({
            fn: typeof fn === "function" ? fn.name : fn,
            arg,
          });
          if (typeof fn === "function") {
            return { replayed: arg?.dirtyInputs?.length ?? 0 };
          }
          return null;
        },
        async close() {},
      };
    },
    async finish() {},
  });

  const engine = new ChromeCdpEngine({
    spaceFactory,
    cdpClient,
    egoRuntime: { listTaskSpaces: async () => [] },
  });

  return { engine, cdpCalls, evalHistory };
}

test("decideEngineRoute classifies heavy-JS/auth domains vs standard http(s) URLs", () => {
  const figma = decideEngineRoute("https://www.figma.com/file/123", "auto");
  assert.equal(figma.selected, "chrome-cdp");
  assert.equal(figma.preFlight, true);

  const googleAuth = decideEngineRoute(
    "https://accounts.google.com/o/oauth2/v2/auth",
    "auto",
  );
  assert.equal(googleAuth.selected, "chrome-cdp");

  const stripe = decideEngineRoute(
    "https://checkout.stripe.com/c/pay/cs_test_123",
    "auto",
  );
  assert.equal(stripe.selected, "chrome-cdp");

  const docs = decideEngineRoute("https://docs.example.com/api/v1", "auto");
  assert.equal(docs.selected, "fast-http");
  assert.equal(docs.preFlight, true);

  const forcedChrome = decideEngineRoute(
    "https://docs.example.com/api/v1",
    "chrome-cdp",
  );
  assert.equal(forcedChrome.selected, "chrome-cdp");

  const forcedFast = decideEngineRoute(
    "https://www.figma.com/file/123",
    "fast-http",
  );
  assert.equal(forcedFast.selected, "fast-http");

  const nonHttp = decideEngineRoute("file:///tmp/test.html", "auto");
  assert.equal(nonHttp.selected, "chrome-cdp");
});

test("HybridEngineRouter escalates fast-http -> chrome-cdp preserving page.id, cookies, storage, and dirty inputs", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: (url) =>
      url.includes("/challenge")
        ? {
            shouldEscalate: true,
            reason: "waf_challenge",
            confidence: 0.96,
            detail: "Cloudflare challenge detected",
            signals: ["cf-challenge"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });
  const chrome = createFakeChromeHarness();
  const router = createHybridEngineRouter({
    fastHttp,
    chromeCdp: chrome.engine,
  });

  const ctx = await router.createContext("checkout", {
    proxyBindingId: "proxy-us-west-1",
  });

  // 1. Standard docs URL stays on Tier-0 without touching Chrome
  const docsPage = await ctx.newPage("https://docs.example.com/guide");
  assert.equal(docsPage.engineKind, "fast-http");
  assert.equal(chrome.cdpCalls.length, 0);

  // 2. Navigate same page to a challenge URL -> automatic stateful escalation
  const stableIdBefore = docsPage.id;
  const navResult = await docsPage.navigate(
    "https://app.example.com/challenge",
  );
  assert.equal(docsPage.id, stableIdBefore, "page.id must stay identical");
  assert.equal(docsPage.engineKind, "chrome-cdp");
  assert.equal(navResult.engine, "chrome-cdp");
  assert.equal(docsPage.escalationHistory.length, 1);
  assert.equal(docsPage.escalationHistory[0].reason, "waf_challenge");
  assert.equal(docsPage.escalationHistory[0].cookiesTransferred, 1);
  assert.equal(docsPage.escalationHistory[0].originsTransferred, 2);
  assert.equal(docsPage.escalationHistory[0].draftInputsTransferred, 2);

  // Verify CDP cookie injection + pre-JS storage script registration & removal
  const setCookiesCall = chrome.cdpCalls.find(
    (c) => c.method === "Network.setCookies",
  );
  assert.ok(setCookiesCall);
  assert.equal(setCookiesCall.params.cookies[0].name, "sid");
  assert.equal(setCookiesCall.params.cookies[0].domain, "app.example.com");

  const addScriptCall = chrome.cdpCalls.find(
    (c) => c.method === "Page.addScriptToEvaluateOnNewDocument",
  );
  assert.ok(addScriptCall);
  assert.ok(
    !addScriptCall.params.source.includes("MUST_NOT_LEAK"),
    "other origins must NOT be embedded in target origin injector script",
  );
  assert.ok(
    addScriptCall.params.source.includes('Symbol.for("__cairn_hydrated")'),
  );

  const removeScriptCall = chrome.cdpCalls.find(
    (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument",
  );
  assert.ok(removeScriptCall);
  assert.equal(removeScriptCall.params.identifier, "doc-script-1");

  // Verify dirty input replay call ran after navigation
  const replayCall = chrome.evalHistory.find(
    (e) => e.fn === "replayDomDraftScriptFn",
  );
  assert.ok(replayCall);
  assert.equal(replayCall.arg.dirtyInputs.length, 2);

  // Verify telemetry (include a dedicated Tier-0 page so net saved memory > 0)
  const apiPage = await ctx.newPage("https://api.example.com/status");
  assert.equal(apiPage.engineKind, "fast-http");
  const telemetry = router.getTelemetry();
  assert.equal(telemetry.tier0Count, 3);
  assert.equal(telemetry.escalatedCount, 1);
  assert.ok(telemetry.savedMemoryMbEst >= 180);

  // 3. Pre-flight routing directly sends figma.com to chrome-cdp
  const figmaPage = await ctx.newPage("https://www.figma.com/file/xyz");
  assert.equal(figmaPage.engineKind, "chrome-cdp");
  assert.equal(router.getTelemetry().directChromeCount, 1);

  await ctx.close();
});

test("HybridEngineRouter escalates automatically on act() requiresEscalation", async () => {
  const fastHttp = createMockFastHttpEngine({
    onActEscalation: (cmd) =>
      cmd.kind === "click"
        ? {
            shouldEscalate: true,
            reason: "js_hydration_required",
            confidence: 0.9,
            detail: "SPA click handler requires JS",
            signals: ["onclick-react"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });
  const chrome = createFakeChromeHarness();
  const router = createHybridEngineRouter({
    fastHttp,
    chromeCdp: chrome.engine,
  });
  const ctx = await router.createContext("act-escalation");
  const page = await ctx.newPage("https://app.example.com/form");
  const originalId = page.id;

  const outcome = await page.act({ kind: "click", target: "#submit-btn" });
  assert.equal(page.id, originalId);
  assert.equal(page.engineKind, "chrome-cdp");
  assert.equal(outcome.ok, true);
  assert.equal(outcome.engine, "chrome-cdp");
  assert.equal(page.escalationHistory.length, 1);
  await ctx.close();
});

test("HybridEngineRouter throws EscalationUnavailableError when escalation target absent", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "waf_challenge",
      confidence: 0.95,
      detail: "WAF gate",
      signals: ["waf"],
      recommendedTarget: "chrome-cdp",
    }),
  });
  const router = createHybridEngineRouter({ fastHttp });
  const ctx = await router.createContext("no-chrome");
  const page = await ctx.newPage();

  await assert.rejects(
    () => page.navigate("https://protected.example.com/"),
    (err) =>
      err instanceof EscalationUnavailableError &&
      err.code === "CAIRN_ESCALATION_TARGET_UNAVAILABLE" &&
      err.targetEngine === "chrome-cdp",
  );
  await ctx.close();
});

test("buildStorageInjectorScript populates only matching origin, guards idempotency, and blocks prototype keys", () => {
  const { script, itemCount } = buildStorageInjectorScript(
    {
      version: 1,
      origins: [
        {
          origin: "https://app.example.com",
          localStorage: [
            { name: "token", value: "abc-123" },
            { name: "__proto__", value: "polluted" },
          ],
          sessionStorage: [{ name: "step", value: "checkout" }],
        },
        {
          origin: "https://evil.example.org",
          localStorage: [{ name: "secret", value: "nope" }],
        },
      ],
    },
    "https://app.example.com/cart",
  );

  assert.equal(itemCount, 2);
  assert.ok(!script.includes("evil.example.org"));
  assert.ok(!script.includes("polluted"));

  const makeStore = () => {
    const map = new Map();
    return {
      map,
      setItem(k, v) {
        map.set(String(k), String(v));
      },
    };
  };
  const StorageCtor = function () {};
  StorageCtor.prototype.setItem = function (k, v) {
    this.setItem(k, v);
  };

  const ls = makeStore();
  const ss = makeStore();
  const win = {
    location: { origin: "https://app.example.com" },
    localStorage: ls,
    sessionStorage: ss,
  };
  vm.runInNewContext(script, {
    window: win,
    Storage: StorageCtor,
  });
  assert.equal(ls.map.get("token"), "abc-123");
  assert.equal(ss.map.get("step"), "checkout");
  assert.equal(
    Object.getOwnPropertyNames(win).includes("__cairn_hydrated"),
    false,
  );

  // Re-running on same window is idempotent
  ls.map.set("token", "mutated-by-app");
  vm.runInNewContext(script, { window: win, Storage: StorageCtor });
  assert.equal(ls.map.get("token"), "mutated-by-app");

  // Wrong origin does not populate storage
  const otherLs = makeStore();
  const otherWin = {
    location: { origin: "https://other.example.com" },
    localStorage: otherLs,
    sessionStorage: makeStore(),
  };
  vm.runInNewContext(script, { window: otherWin, Storage: StorageCtor });
  assert.equal(otherLs.map.size, 0);
});

test("replayDomDraftScriptFn uses native value setter, resets _valueTracker, and dispatches bubbling input+change", () => {
  const nativeSetCalls = [];
  const trackerSetCalls = [];
  const eventsFired = [];
  let scrolledTo = null;
  let focusedId = null;

  function FakeHTMLInputElement() {
    this._value = "";
    this.tagName = "INPUT";
    this._valueTracker = {
      setValue(v) {
        trackerSetCalls.push(v);
      },
    };
  }
  Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
    configurable: true,
    get() {
      return this._value;
    },
    set(val) {
      nativeSetCalls.push(val);
      this._value = val;
    },
  });
  FakeHTMLInputElement.prototype.dispatchEvent = function (evt) {
    eventsFired.push({ type: evt.type, bubbles: evt.bubbles });
    return true;
  };
  FakeHTMLInputElement.prototype.focus = function () {
    focusedId = this.id;
  };

  function FakeHTMLTextAreaElement() {}
  function FakeHTMLSelectElement() {}

  const emailInput = new FakeHTMLInputElement();
  emailInput.id = "email-input";

  const nameInput = new FakeHTMLInputElement();
  nameInput.id = "name-input";

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevEvent = globalThis.Event;

  globalThis.Event = class {
    constructor(type, init) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
    }
  };
  globalThis.window = {
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    HTMLSelectElement: FakeHTMLSelectElement,
    scrollTo(x, y) {
      scrolledTo = { x, y };
    },
  };
  globalThis.document = {
    getElementById(id) {
      return id === "email-input" ? emailInput : null;
    },
    querySelector(sel) {
      if (sel === '[name="fullName"]') return nameInput;
      if (sel === "#email-input") return emailInput;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  try {
    const res = replayDomDraftScriptFn({
      focusedSelector: "#email-input",
      scrollPosition: { x: 10, y: 350 },
      dirtyInputs: [
        {
          stableAnchor: { id: "email-input", cssPath: "input#email-input" },
          inputType: "text",
          value: "react@example.com",
        },
        {
          stableAnchor: { name: "fullName", cssPath: "input[name='fullName']" },
          inputType: "text",
          value: "Alice Cairn",
        },
      ],
    });

    assert.equal(res.replayed, 2);
    assert.equal(res.scrollRestored, true);
    assert.equal(res.focusRestored, true);
    assert.deepEqual(nativeSetCalls, ["react@example.com", "Alice Cairn"]);
    assert.deepEqual(trackerSetCalls, ["", ""]);
    assert.deepEqual(eventsFired, [
      { type: "input", bubbles: true },
      { type: "change", bubbles: true },
      { type: "input", bubbles: true },
      { type: "change", bubbles: true },
    ]);
    assert.deepEqual(scrolledTo, { x: 10, y: 350 });
    assert.equal(focusedId, "email-input");
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.Event = prevEvent;
  }
});

test("sanitizeCookiesForCdp omits empty domain, omits expires<=0, and drops secure cookies on http://", () => {
  const forHttp = sanitizeCookiesForCdp(
    [
      {
        name: "__Host-csrf",
        value: "tok",
        domain: "",
        path: "/",
        secure: true,
      },
      { name: "plain", value: "ok", domain: "", path: "/", expires: 0 },
    ],
    "http://localhost:3000/login",
  );
  assert.equal(forHttp.length, 1);
  assert.equal(forHttp[0].name, "plain");
  assert.equal("domain" in forHttp[0], false);
  assert.equal(forHttp[0].url, "http://localhost:3000/login");
  assert.equal("expires" in forHttp[0], false);

  const forHttps = sanitizeCookiesForCdp(
    [
      {
        name: "__Host-csrf",
        value: "tok",
        domain: "ignored.com",
        path: "/sub",
        secure: false,
        expires: 1893456000,
      },
    ],
    "https://app.example.com/login",
  );
  assert.equal(forHttps.length, 1);
  assert.equal("domain" in forHttps[0], false);
  assert.equal(forHttps[0].url, "https://app.example.com/login");
  assert.equal(forHttps[0].secure, true);
  assert.equal(forHttps[0].expires, 1893456000);
});

test("sanitizeBundleForLog redacts cookies, storage values, and isSensitive inputs without mutation", () => {
  const original = {
    schemaVersion: "1.0",
    sourceEngine: "fast-http",
    timestampMs: 1700000000000,
    currentUrl: "https://app.example.com/login",
    proxyBindingId: "proxy-1",
    historyStack: [{ url: "https://app.example.com/login", title: "Login" }],
    viewport: {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      userAgent: "UA",
    },
    cookies: [
      {
        name: "session",
        value: "RAW_COOKIE_SECRET",
        domain: "app.example.com",
        path: "/",
      },
    ],
    storage: {
      version: 1,
      origins: [
        {
          origin: "https://app.example.com",
          localStorage: [{ name: "jwt", value: "SECRET_JWT_VALUE" }],
          sessionStorage: [{ name: "csrf", value: "SECRET_CSRF" }],
        },
      ],
    },
    ephemeralDomDraft: {
      scrollPosition: { x: 0, y: 0 },
      dirtyInputs: [
        {
          stableAnchor: { id: "user", cssPath: "#user" },
          inputType: "text",
          value: "alice@example.com",
        },
        {
          stableAnchor: { id: "pass", cssPath: "#pass" },
          inputType: "text",
          value: "P@ssw0rd!Secret",
          isSensitive: true,
        },
      ],
    },
    taintManifest: [],
  };

  const sanitized = sanitizeBundleForLog(original);
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes("RAW_COOKIE_SECRET"), false);
  assert.equal(serialized.includes("SECRET_JWT_VALUE"), false);
  assert.equal(serialized.includes("SECRET_CSRF"), false);
  assert.equal(serialized.includes("P@ssw0rd!Secret"), false);
  assert.equal(sanitized.cookies[0].value, "[REDACTED]");
  assert.equal(
    sanitized.ephemeralDomDraft.dirtyInputs[0].value,
    "alice@example.com",
  );
  assert.equal(sanitized.ephemeralDomDraft.dirtyInputs[1].value, "[REDACTED]");
  // Original bundle remains untouched
  assert.equal(original.cookies[0].value, "RAW_COOKIE_SECRET");
  assert.equal(
    original.ephemeralDomDraft.dirtyInputs[1].value,
    "P@ssw0rd!Secret",
  );
});

test("escalatePage warns on proxyBindingId mismatch and rejects unsafe URL schemes during hydration", async () => {
  const fastHttp = createMockFastHttpEngine({
    bundle: {
      schemaVersion: "1.0",
      sourceEngine: "fast-http",
      timestampMs: Date.now(),
      currentUrl: "https://app.example.com/account",
      proxyBindingId: "proxy-wrong",
      historyStack: [{ url: "https://app.example.com/account", title: "Acct" }],
      viewport: {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: "UA",
      },
      cookies: [],
      storage: { version: 1, origins: [] },
      ephemeralDomDraft: { scrollPosition: { x: 0, y: 0 }, dirtyInputs: [] },
      taintManifest: [],
    },
  });
  const fastCtx = await fastHttp.createContext("src", {
    proxyBindingId: "proxy-wrong",
  });
  const srcPage = await fastCtx.newPage("https://app.example.com/account");

  const chrome = createFakeChromeHarness();
  const chromeCtx = await chrome.engine.createContext("dst");

  const warnings = [];
  const res = await escalatePage(
    srcPage,
    chrome.engine,
    chromeCtx,
    "explicit",
    {
      expectedProxyBindingId: "proxy-expected",
      onWarning: (w) => warnings.push(w),
    },
  );
  assert.equal(res.proxyBindingContinuity.matched, false);
  assert.equal(warnings.length, 1);
  assert.match(res.event.detail, /proxyBindingId mismatch/);

  const targetPage = await chromeCtx.newPage();
  await assert.rejects(
    () =>
      targetPage.hydrate({
        schemaVersion: "1.0",
        sourceEngine: "fast-http",
        timestampMs: Date.now(),
        currentUrl: "javascript:alert(1)",
        historyStack: [],
        viewport: {
          width: 1280,
          height: 720,
          deviceScaleFactor: 1,
          userAgent: "UA",
        },
        cookies: [],
        storage: { version: 1, origins: [] },
        ephemeralDomDraft: { scrollPosition: { x: 0, y: 0 }, dirtyInputs: [] },
        taintManifest: [],
      }),
    /http: and https: URLs/,
  );

  await fastCtx.close();
  await chromeCtx.close();
});
