import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { parse as parseAst } from "acorn";
import {
  DEFAULT_HANDOFF_ACTION_LABEL,
  DEFAULT_HANDOFF_CANCEL_LABEL,
  DEFAULT_HANDOFF_REASON,
  DEFAULT_HANDOFF_STATUS,
  HANDOFF_NONCE_BYTES,
  MAX_HANDOFF_ACTION_LABEL_CHARS,
  MAX_HANDOFF_REASON_CHARS,
  buildHandoffOverlayScript,
  buildHandoffTeardownScript,
  generateHandoffNonce,
  isValidHandoffNonce,
  normalizeHandOffOptions,
  parseHandoffBindingPayload,
  safeEqualHandoffNonce,
  verifyHandoffBindingPayload,
} from "../../dist/src/linux/handoff-overlay.js";

function createStyleMap() {
  const entries = new Map();
  return {
    setProperty(prop, value, priority = "") {
      entries.set(prop, { value: String(value), priority: String(priority) });
    },
    getPropertyValue(prop) {
      return entries.get(prop)?.value ?? "";
    },
    getPropertyPriority(prop) {
      return entries.get(prop)?.priority ?? "";
    },
    _entries: entries,
  };
}

function createDomHarness({
  hasDocumentElement = true,
  isTopWindow = true,
  allowAdoptedStyleSheets = true,
  strictTrustedTypes = true,
} = {}) {
  const listeners = new Map();
  const docListeners = new Map();
  const observers = [];
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimerId = 1;
  let nowMs = 1_700_000_000_000;

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, options) {
      this.targets.push({ target, options });
    }
    disconnect() {
      this.disconnected = true;
      this.targets = [];
    }
    takeRecords() {
      return [];
    }
    trigger(records = [{}]) {
      if (!this.disconnected) this.cb(records, this);
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName).toLowerCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = createStyleMap();
      this.className = "";
      this.type = "";
      this.disabled = false;
      this._textContent = "";
      this._closedShadow = null;
      this.shadowRoot = null;
    }
    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return (
        cur === document.documentElement && document.documentElement !== null
      );
    }
    get textContent() {
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v);
    }
    set innerHTML(_v) {
      if (strictTrustedTypes) {
        throw new TypeError("This document requires 'TrustedHTML' assignment.");
      }
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    attachShadow(init) {
      const shadow = {
        mode: init?.mode,
        children: [],
        adoptedStyleSheets: [],
        appendChild: (child) => {
          child.parentNode = shadow;
          shadow.children.push(child);
          return child;
        },
        removeChild: (child) => {
          const idx = shadow.children.indexOf(child);
          if (idx >= 0) shadow.children.splice(idx, 1);
          return child;
        },
      };
      this._closedShadow = shadow;
      if (init?.mode === "open") {
        this.shadowRoot = shadow;
      }
      return shadow;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      const list = this.listeners.get(evt.type) ?? [];
      for (const fn of list) fn(evt);
    }
  }

  const document = {
    documentElement: hasDocumentElement ? new MockElement("html") : null,
    createElement(tag) {
      if (strictTrustedTypes && String(tag).toLowerCase() === "style") {
        throw new Error("Blocked <style> creation under strict CSP");
      }
      return new MockElement(tag);
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of [...(docListeners.get(evt.type) ?? [])]) fn(evt);
    },
  };

  class MockCSSStyleSheet {
    constructor() {
      this.cssText = "";
    }
    replaceSync(text) {
      if (!allowAdoptedStyleSheets) {
        throw new Error("CSSStyleSheet.replaceSync disabled");
      }
      this.cssText = String(text);
    }
  }

  const windowObj = {
    document,
    MutationObserver: MockMutationObserver,
    CSSStyleSheet: allowAdoptedStyleSheets ? MockCSSStyleSheet : undefined,
    Date: { now: () => nowMs },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of [...(listeners.get(evt.type) ?? [])]) fn(evt);
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  windowObj.top = isTopWindow ? windowObj : {};
  windowObj.globalThis = windowObj;

  function findByAttr(root, attr, value) {
    const out = [];
    const walk = (node) => {
      if (node?.getAttribute?.(attr) === value) out.push(node);
      for (const child of node?.children ?? []) walk(child);
    };
    walk(root);
    return out;
  }

  return {
    windowObj,
    document,
    observers,
    intervals,
    timeouts,
    MockElement,
    setNow(ms) {
      nowMs = ms;
    },
    attachDocumentElement() {
      document.documentElement = new MockElement("html");
      for (const obs of [...observers]) {
        if (obs.targets.some((t) => t.target === document)) {
          obs.trigger([{ type: "childList" }]);
        }
      }
    },
    flushTimeouts() {
      for (const [id, entry] of [...timeouts.entries()]) {
        timeouts.delete(id);
        entry.fn();
      }
    },
    findBar(host) {
      return (
        findByAttr(host._closedShadow, "data-cairn-handoff", "bar")[0] ?? null
      );
    },
    findButton(host, action) {
      return (
        findByAttr(
          host._closedShadow,
          "data-cairn-handoff-action",
          action,
        )[0] ?? null
      );
    },
  };
}

test("normalizeHandOffOptions applies defaults, compacts whitespace, and truncates safely", () => {
  assert.deepEqual(normalizeHandOffOptions(), {
    reason: DEFAULT_HANDOFF_REASON,
    actionLabel: DEFAULT_HANDOFF_ACTION_LABEL,
  });

  const normalized = normalizeHandOffOptions({
    reason: "  Complete   2FA\nverification  ",
    actionLabel: "  Resume   AI ",
    timeoutMs: 1200.9,
  });
  assert.deepEqual(normalized, {
    reason: "Complete 2FA verification",
    actionLabel: "Resume AI",
    timeoutMs: 1200,
  });

  const longReason = normalizeHandOffOptions({
    reason: "x".repeat(MAX_HANDOFF_REASON_CHARS + 20),
    actionLabel: "y".repeat(MAX_HANDOFF_ACTION_LABEL_CHARS + 10),
  });
  assert.equal(
    Array.from(longReason.reason).length,
    MAX_HANDOFF_REASON_CHARS + 1,
  );
  assert.ok(longReason.reason.endsWith("…"));
  assert.equal(
    Array.from(longReason.actionLabel).length,
    MAX_HANDOFF_ACTION_LABEL_CHARS + 1,
  );
  assert.ok(longReason.actionLabel.endsWith("…"));
});

test("normalizeHandOffOptions rejects malformed options with TypeError and EGO_INVALID_ARGUMENT", () => {
  for (const bad of [
    null,
    "str",
    42,
    [],
    { unknown: true },
    { reason: "" },
    { reason: "   " },
    { reason: 123 },
    { actionLabel: "" },
    { actionLabel: null },
    { timeoutMs: 0 },
    { timeoutMs: -10 },
    { timeoutMs: Number.NaN },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { timeoutMs: "5000" },
  ]) {
    assert.throws(
      () => normalizeHandOffOptions(bad),
      (err) =>
        err instanceof TypeError && err.error_code === "EGO_INVALID_ARGUMENT",
    );
  }
});

test("generateHandoffNonce produces 192-bit base64url tokens and constant-time comparison rejects tampering", () => {
  const nonceA = generateHandoffNonce();
  const nonceB = generateHandoffNonce();
  assert.notEqual(nonceA, nonceB);
  assert.equal(
    Buffer.from(nonceA, "base64url").byteLength,
    HANDOFF_NONCE_BYTES,
  );
  assert.ok(isValidHandoffNonce(nonceA));
  assert.equal(isValidHandoffNonce(`${nonceA}a`), false);
  assert.equal(isValidHandoffNonce(nonceA.slice(0, -1)), false);
  assert.equal(isValidHandoffNonce("not+valid/base64="), false);

  assert.equal(safeEqualHandoffNonce(nonceA, nonceA), true);
  const flipped = nonceA.slice(0, -1) + (nonceA.endsWith("A") ? "B" : "A");
  assert.equal(safeEqualHandoffNonce(flipped, nonceA), false);
  assert.equal(safeEqualHandoffNonce(nonceA.slice(0, 16), nonceA), false);
  assert.equal(safeEqualHandoffNonce("", nonceA), false);
  assert.equal(safeEqualHandoffNonce(null, nonceA), false);
});

test("parseHandoffBindingPayload and verifyHandoffBindingPayload reject bad nonce, wrong spaceId, and invalid actions", () => {
  const nonce = generateHandoffNonce();
  const validJson = JSON.stringify({ spaceId: 7, nonce, action: "handback" });
  assert.deepEqual(parseHandoffBindingPayload(validJson), {
    spaceId: 7,
    nonce,
    action: "handback",
  });
  assert.deepEqual(
    verifyHandoffBindingPayload(
      JSON.stringify({ spaceId: 7, nonce, action: "cancel" }),
      { spaceId: 7, nonce },
    ),
    { spaceId: 7, nonce, action: "cancel" },
  );

  // Wrong spaceId
  assert.equal(
    verifyHandoffBindingPayload(validJson, { spaceId: 8, nonce }),
    null,
  );
  // Bad nonce (same length)
  const badNonce = `${nonce.slice(0, -1)}${nonce.endsWith("A") ? "B" : "A"}`;
  assert.equal(
    verifyHandoffBindingPayload(
      JSON.stringify({ spaceId: 7, nonce: badNonce, action: "handback" }),
      { spaceId: 7, nonce },
    ),
    null,
  );
  // Bad nonce (length mismatch)
  assert.equal(
    verifyHandoffBindingPayload(
      JSON.stringify({ spaceId: 7, nonce: "short", action: "handback" }),
      { spaceId: 7, nonce },
    ),
    null,
  );

  // Malformed payloads
  for (const bad of [
    "",
    "{not json",
    "[]",
    JSON.stringify({ spaceId: -1, nonce, action: "handback" }),
    JSON.stringify({ spaceId: 1.5, nonce, action: "handback" }),
    JSON.stringify({ spaceId: 7, nonce: "", action: "handback" }),
    JSON.stringify({ spaceId: 7, nonce, action: "takeover" }),
    JSON.stringify({ spaceId: 7, nonce, action: "handback", extra: 1 }),
    "x".repeat(5000),
  ]) {
    assert.equal(parseHandoffBindingPayload(bad), null);
    assert.equal(verifyHandoffBindingPayload(bad, { spaceId: 7, nonce }), null);
  }
});

test("generated overlay & teardown scripts are valid JS and forbid innerHTML, <style>, and postMessage", () => {
  const nonce = generateHandoffNonce();
  const overlayScript = buildHandoffOverlayScript({
    spaceId: 42,
    spaceName: "</style><script>alert(1)</script>",
    reason: "Sign in </style> & verify <img onerror=alert(1)>",
    actionLabel: DEFAULT_HANDOFF_ACTION_LABEL,
    bindingName: "__cairn_ho_test",
    nonce,
    mountedKey: "__cairn_ho_mounted",
    teardownKey: "__cairn_ho_teardown",
    expiresAt: Date.now() + 60_000,
  });
  const teardownScript = buildHandoffTeardownScript("__cairn_ho_teardown");

  assert.doesNotThrow(() => parseAst(overlayScript, { ecmaVersion: "latest" }));
  assert.doesNotThrow(() =>
    parseAst(teardownScript, { ecmaVersion: "latest" }),
  );

  for (const forbidden of [
    "innerHTML",
    "outerHTML",
    "insertAdjacentHTML",
    "postMessage",
    "eval(",
    "Function(",
  ]) {
    assert.equal(
      overlayScript.includes(forbidden),
      false,
      `found ${forbidden}`,
    );
    assert.equal(
      teardownScript.includes(forbidden),
      false,
      `found ${forbidden}`,
    );
  }
  assert.equal(/<style/i.test(overlayScript), false);
  assert.equal(/<script/i.test(overlayScript), false);

  assert.ok(overlayScript.includes('mode: "closed"'));
  assert.ok(overlayScript.includes("adoptedStyleSheets"));
  assert.ok(overlayScript.includes("isTrusted"));
  assert.ok(overlayScript.includes("MutationObserver"));
  assert.ok(overlayScript.includes("DOMContentLoaded"));
  assert.ok(overlayScript.includes("pageshow"));
});

test("overlay mounts under strict CSP + Trusted Types, verifies trusted click auth, and locks double-submit", () => {
  const nonce = generateHandoffNonce();
  const harness = createDomHarness({
    hasDocumentElement: true,
    allowAdoptedStyleSheets: true,
    strictTrustedTypes: true,
  });
  const calls = [];
  harness.windowObj.__cairn_ho_bind = (payload) => calls.push(payload);

  const script = buildHandoffOverlayScript({
    spaceId: 12,
    spaceName: "checkout",
    reason: "Finish 2FA challenge",
    actionLabel: DEFAULT_HANDOFF_ACTION_LABEL,
    bindingName: "__cairn_ho_bind",
    nonce,
    mountedKey: "__cairn_ho_mounted",
    teardownKey: "__cairn_ho_teardown",
    expiresAt: 1_700_000_065_000,
  });

  vm.runInNewContext(script, harness.windowObj);

  assert.equal(harness.windowObj.__cairn_ho_mounted, true);
  assert.equal(harness.document.documentElement.children.length, 1);
  const host = harness.document.documentElement.children[0];
  assert.equal(host.shadowRoot, null);
  assert.equal(host._closedShadow.adoptedStyleSheets.length, 1);
  assert.ok(
    host._closedShadow.adoptedStyleSheets[0].cssText.includes(
      "prefers-reduced-motion:reduce",
    ),
  );

  const bar = harness.findBar(host);
  assert.ok(bar);
  assert.equal(bar.getAttribute("role"), "region");
  assert.ok(
    bar.children[0].children[1].textContent.includes(DEFAULT_HANDOFF_STATUS),
  );
  assert.equal(bar.children[1].textContent, "checkout");
  assert.equal(bar.children[2].textContent, "Finish 2FA challenge");
  assert.equal(bar.children[3].textContent, "01:05");

  const primaryBtn = harness.findButton(host, "handback");
  const secondaryBtn = harness.findButton(host, "cancel");
  assert.equal(primaryBtn.textContent, DEFAULT_HANDOFF_ACTION_LABEL);
  assert.equal(secondaryBtn.textContent, DEFAULT_HANDOFF_CANCEL_LABEL);

  // Untrusted synthetic click and postMessage must be ignored
  primaryBtn.dispatchEvent({ type: "click", isTrusted: false });
  harness.windowObj.dispatchEvent({
    type: "message",
    data: { action: "handback", spaceId: 12, nonce },
  });
  assert.equal(calls.length, 0);

  // Trusted click emits authenticated binding payload once
  primaryBtn.dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(
    verifyHandoffBindingPayload(calls[0], { spaceId: 12, nonce }),
    { spaceId: 12, nonce, action: "handback" },
  );
  assert.equal(primaryBtn.disabled, true);
  assert.equal(secondaryBtn.disabled, true);

  // Double-submit lock blocks subsequent trusted clicks
  primaryBtn.dispatchEvent({ type: "click", isTrusted: true });
  secondaryBtn.dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(calls.length, 1);

  // Teardown removes host, disconnects observers, clears intervals and globals
  vm.runInNewContext(
    buildHandoffTeardownScript("__cairn_ho_teardown"),
    harness.windowObj,
  );
  assert.equal(harness.document.documentElement.children.length, 0);
  assert.equal(harness.windowObj.__cairn_ho_mounted, undefined);
  assert.equal(harness.windowObj.__cairn_ho_teardown, undefined);
  assert.equal(harness.intervals.size, 0);
  assert.ok(harness.observers.every((obs) => obs.disconnected));
});

test("overlay uses CSSOM important fallback when CSSStyleSheet is unavailable and supports cancel action", () => {
  const nonce = generateHandoffNonce();
  const harness = createDomHarness({
    hasDocumentElement: true,
    allowAdoptedStyleSheets: false,
    strictTrustedTypes: true,
  });
  const calls = [];
  harness.windowObj.__cairn_ho_bind = (payload) => calls.push(payload);

  const script = buildHandoffOverlayScript({
    spaceId: 5,
    spaceName: "",
    reason: DEFAULT_HANDOFF_REASON,
    actionLabel: DEFAULT_HANDOFF_ACTION_LABEL,
    bindingName: "__cairn_ho_bind",
    nonce,
    mountedKey: "__cairn_ho_mounted",
    teardownKey: "__cairn_ho_teardown",
  });

  vm.runInNewContext(script, harness.windowObj);

  const host = harness.document.documentElement.children[0];
  const bar = harness.findBar(host);
  const primaryBtn = harness.findButton(host, "handback");
  const secondaryBtn = harness.findButton(host, "cancel");

  assert.equal(bar.style.getPropertyValue("background"), "rgba(13,16,23,0.94)");
  assert.equal(bar.style.getPropertyPriority("background"), "important");
  assert.equal(primaryBtn.style.getPropertyValue("background"), "#10B981");
  assert.equal(primaryBtn.style.getPropertyPriority("background"), "important");

  secondaryBtn.dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(
    verifyHandoffBindingPayload(calls[0], { spaceId: 5, nonce }),
    { spaceId: 5, nonce, action: "cancel" },
  );
});

test("overlay survives null documentElement at injection time, heals removal/hiding, and skips iframes", () => {
  const nonce = generateHandoffNonce();
  const iframeHarness = createDomHarness({
    hasDocumentElement: true,
    isTopWindow: false,
  });
  const topHarness = createDomHarness({
    hasDocumentElement: false,
    isTopWindow: true,
  });

  const script = buildHandoffOverlayScript({
    spaceId: 9,
    spaceName: "oauth",
    reason: "Approve login",
    actionLabel: DEFAULT_HANDOFF_ACTION_LABEL,
    bindingName: "__cairn_ho_bind",
    nonce,
    mountedKey: "__cairn_ho_mounted",
    teardownKey: "__cairn_ho_teardown",
  });

  // Must not mount inside iframe
  vm.runInNewContext(script, iframeHarness.windowObj);
  assert.equal(iframeHarness.document.documentElement.children.length, 0);
  assert.equal(iframeHarness.windowObj.__cairn_ho_mounted, undefined);

  // Top frame starts with document.documentElement === null
  vm.runInNewContext(script, topHarness.windowObj);
  assert.equal(topHarness.windowObj.__cairn_ho_mounted, true);

  // When <html> appears, MutationObserver mounts the overlay host
  topHarness.attachDocumentElement();
  assert.equal(topHarness.document.documentElement.children.length, 1);
  const host = topHarness.document.documentElement.children[0];

  // Page script removes host & hides it -> observer self-heals
  host.remove();
  host.style.setProperty("display", "none", "important");
  assert.equal(topHarness.document.documentElement.children.length, 0);
  topHarness.setNow(1_700_000_000_200);
  for (const obs of topHarness.observers) obs.trigger([{}]);
  topHarness.flushTimeouts();

  assert.equal(topHarness.document.documentElement.children.length, 1);
  assert.equal(host.style.getPropertyValue("display"), "block");
  assert.equal(host.style.getPropertyPriority("display"), "important");

  // Re-evaluate same script -> idempotent, replaces previous mount cleanly
  vm.runInNewContext(script, topHarness.windowObj);
  assert.equal(topHarness.document.documentElement.children.length, 1);
});
