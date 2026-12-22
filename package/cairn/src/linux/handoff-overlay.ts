import { randomBytes, timingSafeEqual } from "node:crypto";

export type HandOffOptions = {
  reason?: string;
  actionLabel?: string;
  timeoutMs?: number;
};

export type NormalizedHandOffOptions = {
  reason: string;
  actionLabel: string;
  timeoutMs?: number;
};

export type HandoffAction = "handback" | "cancel";

export type HandoffOverlayRenderParams = {
  spaceId: number;
  spaceName: string;
  reason: string;
  actionLabel: string;
  cancelLabel?: string;
  statusLabel?: string;
  bindingName: string;
  nonce: string;
  mountedKey: string;
  teardownKey: string;
  expiresAt?: number;
};

export type HandoffBindingMessage = {
  spaceId: number;
  nonce: string;
  action: HandoffAction;
};

export const DEFAULT_HANDOFF_STATUS = "等待人工处理";
export const DEFAULT_HANDOFF_REASON =
  "请完成当前页面的手动操作，完成后交还控制权给 AI。";
export const DEFAULT_HANDOFF_ACTION_LABEL = "已完成，交还给 AI";
export const DEFAULT_HANDOFF_CANCEL_LABEL = "取消/保持人工控制";

export const HANDOFF_NONCE_BYTES = 24;
export const HANDOFF_NONCE_TTL_MS = 30_000;
export const MAX_HANDOFF_REASON_CHARS = 240;
export const MAX_HANDOFF_ACTION_LABEL_CHARS = 48;
export const MAX_HANDOFF_STATUS_CHARS = 32;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_BINDING_PAYLOAD_BYTES = 4096;
const HANDOFF_NONCE_REGEX = /^[A-Za-z0-9_-]{32}$/;
const HANDOFF_OPTION_KEYS = new Set(["reason", "actionLabel", "timeoutMs"]);
const BINDING_PAYLOAD_KEYS = new Set(["spaceId", "nonce", "action"]);

function invalidArg(message: string): never {
  throw Object.assign(new TypeError(message), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
}

function truncateChars(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : text;
}

function normalizeLabelText(
  value: unknown,
  field: string,
  maxChars: number,
): string {
  if (typeof value !== "string") {
    invalidArg(`handOff ${field} must be a non-empty string`);
  }
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) {
    invalidArg(`handOff ${field} must be a non-empty string`);
  }
  return truncateChars(compact, maxChars);
}

function toSafeJsLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function requireNonEmptyParam(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    invalidArg(`handoff overlay ${field} must be a non-empty string`);
  }
  return value;
}

/** Generate a 192-bit base64url single-use nonce for handoff click auth. */
export function generateHandoffNonce(): string {
  return randomBytes(HANDOFF_NONCE_BYTES).toString("base64url");
}

/** Check whether a nonce matches the 192-bit base64url token format. */
export function isValidHandoffNonce(value: unknown): value is string {
  return typeof value === "string" && HANDOFF_NONCE_REGEX.test(value);
}

/** Constant-time UTF-8 comparison for handoff nonces. */
export function safeEqualHandoffNonce(
  actual: unknown,
  expected: string,
): boolean {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  if (expected.length === 0) return false;
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/** Validate and normalize public `task.handOff(options?)` arguments. */
export function normalizeHandOffOptions(
  raw?: unknown,
): NormalizedHandOffOptions {
  if (raw === undefined) {
    return {
      reason: DEFAULT_HANDOFF_REASON,
      actionLabel: DEFAULT_HANDOFF_ACTION_LABEL,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    invalidArg("handOff options must be a plain object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!HANDOFF_OPTION_KEYS.has(key)) {
      invalidArg(`handOff does not accept option: ${key}`);
    }
  }
  const reason =
    obj.reason === undefined
      ? DEFAULT_HANDOFF_REASON
      : normalizeLabelText(obj.reason, "reason", MAX_HANDOFF_REASON_CHARS);
  const actionLabel =
    obj.actionLabel === undefined
      ? DEFAULT_HANDOFF_ACTION_LABEL
      : normalizeLabelText(
          obj.actionLabel,
          "actionLabel",
          MAX_HANDOFF_ACTION_LABEL_CHARS,
        );
  let timeoutMs: number | undefined;
  if (obj.timeoutMs !== undefined) {
    if (
      typeof obj.timeoutMs !== "number" ||
      !Number.isFinite(obj.timeoutMs) ||
      obj.timeoutMs <= 0
    ) {
      invalidArg("handOff timeoutMs must be a positive finite number");
    }
    timeoutMs = Math.min(
      Math.max(1, Math.floor(obj.timeoutMs)),
      MAX_TIMEOUT_MS,
    );
  }
  return timeoutMs === undefined
    ? { reason, actionLabel }
    : { reason, actionLabel, timeoutMs };
}

/** Parse and validate a `Runtime.bindingCalled` payload string or object. */
export function parseHandoffBindingPayload(
  raw: unknown,
): HandoffBindingMessage | null {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length === 0 || raw.length > MAX_BINDING_PAYLOAD_BYTES) {
      return null;
    }
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length !== BINDING_PAYLOAD_KEYS.size ||
    !keys.every((k) => BINDING_PAYLOAD_KEYS.has(k))
  ) {
    return null;
  }
  const { spaceId, nonce, action } = obj;
  if (
    typeof spaceId !== "number" ||
    !Number.isSafeInteger(spaceId) ||
    spaceId < 0
  ) {
    return null;
  }
  if (typeof nonce !== "string" || nonce.length === 0 || nonce.length > 256) {
    return null;
  }
  if (action !== "handback" && action !== "cancel") {
    return null;
  }
  return { spaceId, nonce, action };
}

/** Parse and authenticate a binding payload against expected spaceId & nonce. */
export function verifyHandoffBindingPayload(
  raw: unknown,
  expected: { spaceId: number; nonce: string },
): HandoffBindingMessage | null {
  const msg = parseHandoffBindingPayload(raw);
  if (!msg) return null;
  if (msg.spaceId !== expected.spaceId) return null;
  if (!safeEqualHandoffNonce(msg.nonce, expected.nonce)) return null;
  return msg;
}

const HANDOFF_SHADOW_CSS = [
  ":host{all:initial;position:fixed;top:12px;left:0;right:0;margin:0 auto;z-index:2147483647;display:block;visibility:visible;opacity:1;pointer-events:auto;width:max-content;max-width:calc(100vw - 24px);box-sizing:border-box}",
  '.cairn-ho-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;max-width:min(920px,calc(100vw - 24px));padding:9px 14px;background:rgba(13,16,23,0.94);-webkit-backdrop-filter:blur(14px) saturate(140%);backdrop-filter:blur(14px) saturate(140%);color:#F4F6FA;border:1px solid rgba(245,176,65,0.52);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,0.48),0 2px 8px rgba(0,0,0,0.28),inset 0 1px 0 rgba(255,255,255,0.08);font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px;line-height:18px;box-sizing:border-box;user-select:none}',
  ".cairn-ho-badge{display:inline-flex;align-items:center;gap:7px;padding:3px 9px;border-radius:999px;background:rgba(245,176,65,0.14);border:1px solid rgba(245,176,65,0.42);color:#F5B041;font-size:12px;font-weight:600;line-height:16px;white-space:nowrap;flex:none}",
  ".cairn-ho-dot{width:7px;height:7px;border-radius:999px;background:#F5B041;box-shadow:0 0 8px rgba(245,176,65,0.85);flex:none;animation:cairn-ho-pulse 1.2s cubic-bezier(0.22,1,0.36,1) infinite}",
  '.cairn-ho-space{padding:2px 7px;border-radius:6px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);color:#94A3B8;font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:11px;line-height:16px;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none}',
  ".cairn-ho-reason{flex:1 1 auto;min-width:0;color:#F4F6FA;font-size:13px;font-weight:500;line-height:18px;overflow-wrap:anywhere}",
  '.cairn-ho-timer{font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;color:#F5B041;white-space:nowrap;flex:none}',
  ".cairn-ho-actions{display:inline-flex;align-items:center;gap:8px;margin-left:auto;flex:none;flex-wrap:wrap}",
  ".cairn-ho-btn{appearance:none;border-radius:8px;padding:6px 12px;font-family:inherit;font-size:12px;font-weight:600;line-height:16px;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,border-color 140ms ease,opacity 140ms ease}",
  ".cairn-ho-btn:disabled{opacity:0.6;cursor:wait}",
  ".cairn-ho-btn-primary{background:#10B981;border:1px solid #10B981;color:#042118}",
  ".cairn-ho-btn-primary:hover:not(:disabled){background:#34D399;border-color:#34D399}",
  ".cairn-ho-btn-secondary{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.2);color:#E2E8F0}",
  ".cairn-ho-btn-secondary:hover:not(:disabled){background:rgba(255,255,255,0.12);border-color:rgba(255,255,255,0.34)}",
  "@keyframes cairn-ho-pulse{0%,100%{opacity:0.45}50%{opacity:1}}",
  "@media (prefers-reduced-motion:reduce){.cairn-ho-dot,.cairn-ho-btn{animation:none!important;transition:none!important}}",
].join("");

/**
 * Build a pure isolated-world script for `Page.addScriptToEvaluateOnNewDocument`
 * and `Runtime.evaluate`. Zero `<style>`, zero `innerHTML`, zero `postMessage`.
 */
export function buildHandoffOverlayScript(
  params: HandoffOverlayRenderParams,
): string {
  if (
    typeof params.spaceId !== "number" ||
    !Number.isSafeInteger(params.spaceId) ||
    params.spaceId < 0
  ) {
    invalidArg("handoff overlay spaceId must be a non-negative safe integer");
  }
  const spaceName =
    typeof params.spaceName === "string"
      ? truncateChars(params.spaceName.replace(/\s+/g, " ").trim(), 48)
      : "";
  const reason = normalizeLabelText(
    params.reason,
    "reason",
    MAX_HANDOFF_REASON_CHARS,
  );
  const actionLabel = normalizeLabelText(
    params.actionLabel,
    "actionLabel",
    MAX_HANDOFF_ACTION_LABEL_CHARS,
  );
  const cancelLabel =
    params.cancelLabel === undefined
      ? DEFAULT_HANDOFF_CANCEL_LABEL
      : normalizeLabelText(
          params.cancelLabel,
          "cancelLabel",
          MAX_HANDOFF_ACTION_LABEL_CHARS,
        );
  const statusLabel =
    params.statusLabel === undefined
      ? DEFAULT_HANDOFF_STATUS
      : normalizeLabelText(
          params.statusLabel,
          "statusLabel",
          MAX_HANDOFF_STATUS_CHARS,
        );
  const bindingName = requireNonEmptyParam(params.bindingName, "bindingName");
  const nonce = requireNonEmptyParam(params.nonce, "nonce");
  const mountedKey = requireNonEmptyParam(params.mountedKey, "mountedKey");
  const teardownKey = requireNonEmptyParam(params.teardownKey, "teardownKey");

  let expiresAt: number | null = null;
  if (params.expiresAt !== undefined) {
    if (
      typeof params.expiresAt !== "number" ||
      !Number.isFinite(params.expiresAt) ||
      params.expiresAt <= 0
    ) {
      invalidArg("handoff overlay expiresAt must be a positive finite number");
    }
    expiresAt = params.expiresAt;
  }

  const cfg = {
    spaceId: params.spaceId,
    spaceName,
    reason,
    actionLabel,
    cancelLabel,
    statusLabel,
    bindingName,
    nonce,
    mountedKey,
    teardownKey,
    expiresAt,
  };

  return `(() => {
  const cfg = ${toSafeJsLiteral(cfg)};
  const cssText = ${toSafeJsLiteral(HANDOFF_SHADOW_CSS)};
  const scope = typeof window !== "undefined" ? window : globalThis;
  try {
    if (scope.top !== undefined && scope.self !== undefined && scope.self !== scope.top) return;
  } catch {
    return;
  }
  if (typeof document === "undefined" || typeof document.createElement !== "function") return;
  if (typeof scope[cfg.teardownKey] === "function") {
    try { scope[cfg.teardownKey](); } catch {}
  }

  const createEl = (tag) =>
    typeof document.createElementNS === "function"
      ? document.createElementNS("http://www.w3.org/1999/xhtml", tag)
      : document.createElement(tag);

  const setImportant = (el, styles) => {
    if (!el || !el.style || typeof el.style.setProperty !== "function") return;
    for (let i = 0; i < styles.length; i++) {
      const prop = styles[i][0];
      const val = styles[i][1];
      const curVal = typeof el.style.getPropertyValue === "function" ? el.style.getPropertyValue(prop) : "";
      const curPrio = typeof el.style.getPropertyPriority === "function" ? el.style.getPropertyPriority(prop) : "";
      if (curVal !== val || curPrio !== "important") {
        el.style.setProperty(prop, val, "important");
      }
    }
  };

  const hostStyles = [
    ["position", "fixed"],
    ["top", "12px"],
    ["left", "0"],
    ["right", "0"],
    ["margin", "0 auto"],
    ["z-index", "2147483647"],
    ["display", "block"],
    ["visibility", "visible"],
    ["opacity", "1"],
    ["pointer-events", "auto"],
    ["width", "max-content"],
    ["max-width", "calc(100vw - 24px)"],
    ["padding", "0"],
    ["border", "0"],
    ["background", "transparent"],
    ["box-sizing", "border-box"],
  ];

  const host = createEl("cairn-handoff-host");
  if (typeof host.attachShadow !== "function") return;
  const shadow = host.attachShadow({ mode: "closed" });

  let adopted = false;
  try {
    if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in shadow) {
      const sheet = new CSSStyleSheet();
      if (typeof sheet.replaceSync === "function") {
        sheet.replaceSync(cssText);
        shadow.adoptedStyleSheets = [sheet];
        adopted = true;
      }
    }
  } catch {
    adopted = false;
  }

  const bar = createEl("div");
  bar.className = "cairn-ho-bar";
  bar.setAttribute("data-cairn-handoff", "bar");
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", cfg.statusLabel);

  const badge = createEl("span");
  badge.className = "cairn-ho-badge";
  const dot = createEl("span");
  dot.className = "cairn-ho-dot";
  dot.setAttribute("aria-hidden", "true");
  const statusEl = createEl("span");
  statusEl.textContent = cfg.statusLabel;
  badge.appendChild(dot);
  badge.appendChild(statusEl);
  bar.appendChild(badge);

  let spaceEl = null;
  if (cfg.spaceName) {
    spaceEl = createEl("span");
    spaceEl.className = "cairn-ho-space";
    spaceEl.textContent = cfg.spaceName;
    bar.appendChild(spaceEl);
  }

  const reasonEl = createEl("span");
  reasonEl.className = "cairn-ho-reason";
  reasonEl.textContent = cfg.reason;
  bar.appendChild(reasonEl);

  let timerEl = null;
  const updateTimer = () => {
    if (!timerEl || cfg.expiresAt === null) return;
    const remSec = Math.max(0, Math.ceil((cfg.expiresAt - Date.now()) / 1000));
    const mins = String(Math.floor(remSec / 60)).padStart(2, "0");
    const secs = String(remSec % 60).padStart(2, "0");
    timerEl.textContent = mins + ":" + secs;
  };
  if (cfg.expiresAt !== null) {
    timerEl = createEl("span");
    timerEl.className = "cairn-ho-timer";
    timerEl.setAttribute("aria-live", "off");
    updateTimer();
    bar.appendChild(timerEl);
  }

  const actionsEl = createEl("div");
  actionsEl.className = "cairn-ho-actions";

  const primaryBtn = createEl("button");
  primaryBtn.type = "button";
  primaryBtn.className = "cairn-ho-btn cairn-ho-btn-primary";
  primaryBtn.setAttribute("data-cairn-handoff-action", "handback");
  primaryBtn.textContent = cfg.actionLabel;

  const secondaryBtn = createEl("button");
  secondaryBtn.type = "button";
  secondaryBtn.className = "cairn-ho-btn cairn-ho-btn-secondary";
  secondaryBtn.setAttribute("data-cairn-handoff-action", "cancel");
  secondaryBtn.textContent = cfg.cancelLabel;

  actionsEl.appendChild(primaryBtn);
  actionsEl.appendChild(secondaryBtn);
  bar.appendChild(actionsEl);
  shadow.appendChild(bar);

  if (!adopted) {
    setImportant(bar, [
      ["display", "flex"],
      ["align-items", "center"],
      ["gap", "12px"],
      ["flex-wrap", "wrap"],
      ["max-width", "min(920px, calc(100vw - 24px))"],
      ["padding", "9px 14px"],
      ["background", "rgba(13,16,23,0.94)"],
      ["color", "#F4F6FA"],
      ["border", "1px solid rgba(245,176,65,0.52)"],
      ["border-radius", "12px"],
      ["box-shadow", "0 12px 32px rgba(0,0,0,0.48)"],
      ["font-family", 'Inter,system-ui,-apple-system,"Segoe UI",sans-serif'],
      ["font-size", "13px"],
      ["line-height", "18px"],
      ["box-sizing", "border-box"],
    ]);
    setImportant(badge, [
      ["display", "inline-flex"],
      ["align-items", "center"],
      ["gap", "7px"],
      ["padding", "3px 9px"],
      ["border-radius", "999px"],
      ["background", "rgba(245,176,65,0.14)"],
      ["border", "1px solid rgba(245,176,65,0.42)"],
      ["color", "#F5B041"],
      ["font-size", "12px"],
      ["font-weight", "600"],
      ["white-space", "nowrap"],
    ]);
    setImportant(dot, [
      ["width", "7px"],
      ["height", "7px"],
      ["border-radius", "999px"],
      ["background", "#F5B041"],
      ["display", "inline-block"],
    ]);
    if (spaceEl) {
      setImportant(spaceEl, [
        ["padding", "2px 7px"],
        ["border-radius", "6px"],
        ["background", "rgba(255,255,255,0.07)"],
        ["border", "1px solid rgba(255,255,255,0.12)"],
        ["color", "#94A3B8"],
        ["font-size", "11px"],
        ["white-space", "nowrap"],
      ]);
    }
    setImportant(reasonEl, [
      ["flex", "1 1 auto"],
      ["min-width", "0"],
      ["color", "#F4F6FA"],
      ["font-size", "13px"],
      ["font-weight", "500"],
    ]);
    if (timerEl) {
      setImportant(timerEl, [
        ["color", "#F5B041"],
        ["font-size", "11px"],
        ["white-space", "nowrap"],
      ]);
    }
    setImportant(actionsEl, [
      ["display", "inline-flex"],
      ["align-items", "center"],
      ["gap", "8px"],
      ["margin-left", "auto"],
    ]);
    const baseBtnStyles = [
      ["border-radius", "8px"],
      ["padding", "6px 12px"],
      ["font-size", "12px"],
      ["font-weight", "600"],
      ["line-height", "16px"],
      ["cursor", "pointer"],
      ["white-space", "nowrap"],
    ];
    setImportant(primaryBtn, [
      ...baseBtnStyles,
      ["background", "#10B981"],
      ["border", "1px solid #10B981"],
      ["color", "#042118"],
    ]);
    setImportant(secondaryBtn, [
      ...baseBtnStyles,
      ["background", "rgba(255,255,255,0.06)"],
      ["border", "1px solid rgba(255,255,255,0.2)"],
      ["color", "#E2E8F0"],
    ]);
  }

  let disposed = false;
  let submitted = false;
  let healing = false;
  let lastHealAt = 0;
  let healTimer = null;
  let docObserver = null;
  let rootObserver = null;
  let hostObserver = null;
  let observedRoot = null;
  let intervalId = null;

  const submitAction = (action, event) => {
    if (disposed || submitted) return;
    if (!event || event.isTrusted !== true) return;
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    const binding = scope[cfg.bindingName];
    if (typeof binding !== "function") return;
    submitted = true;
    primaryBtn.disabled = true;
    secondaryBtn.disabled = true;
    if (action === "handback") {
      primaryBtn.textContent = "正在交还...";
    } else {
      secondaryBtn.textContent = "正在取消...";
    }
    try {
      binding(JSON.stringify({ spaceId: cfg.spaceId, nonce: cfg.nonce, action }));
    } catch {
      submitted = false;
      primaryBtn.disabled = false;
      secondaryBtn.disabled = false;
      primaryBtn.textContent = cfg.actionLabel;
      secondaryBtn.textContent = cfg.cancelLabel;
    }
  };

  primaryBtn.addEventListener("click", (e) => submitAction("handback", e));
  secondaryBtn.addEventListener("click", (e) => submitAction("cancel", e));

  const mount = () => {
    if (disposed || healing) return;
    const root = document.documentElement;
    if (!root) return;
    healing = true;
    try {
      if (!host.isConnected || host.parentNode !== root) {
        root.appendChild(host);
      }
      setImportant(host, hostStyles);
      if (docObserver && observedRoot !== root) {
        docObserver.disconnect();
        docObserver = null;
      }
      if (typeof MutationObserver === "function" && observedRoot !== root) {
        observedRoot = root;
        if (rootObserver) rootObserver.disconnect();
        rootObserver = new MutationObserver(() => scheduleHeal());
        rootObserver.observe(root, { childList: true });
        if (hostObserver) hostObserver.disconnect();
        hostObserver = new MutationObserver(() => {
          if (!healing) scheduleHeal();
        });
        hostObserver.observe(host, {
          attributes: true,
          attributeFilter: ["style", "class", "hidden"],
        });
      }
    } finally {
      if (hostObserver && typeof hostObserver.takeRecords === "function") {
        hostObserver.takeRecords();
      }
      healing = false;
    }
  };

  const scheduleHeal = () => {
    if (disposed || healing) return;
    const now = Date.now();
    const delay = Math.max(0, 80 - (now - lastHealAt));
    if (delay === 0) {
      lastHealAt = now;
      mount();
      return;
    }
    if (healTimer !== null) return;
    healTimer = scope.setTimeout(() => {
      healTimer = null;
      lastHealAt = Date.now();
      mount();
    }, delay);
  };

  const onDomReady = () => mount();
  const onPageShow = () => mount();

  const teardown = () => {
    if (disposed) return;
    disposed = true;
    if (healTimer !== null && typeof scope.clearTimeout === "function") {
      scope.clearTimeout(healTimer);
      healTimer = null;
    }
    if (intervalId !== null && typeof scope.clearInterval === "function") {
      scope.clearInterval(intervalId);
      intervalId = null;
    }
    if (docObserver) {
      docObserver.disconnect();
      docObserver = null;
    }
    if (rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
    if (hostObserver) {
      hostObserver.disconnect();
      hostObserver = null;
    }
    if (typeof document.removeEventListener === "function") {
      document.removeEventListener("DOMContentLoaded", onDomReady);
    }
    if (typeof scope.removeEventListener === "function") {
      scope.removeEventListener("pageshow", onPageShow);
    }
    try {
      if (typeof host.remove === "function") host.remove();
      else if (host.parentNode && typeof host.parentNode.removeChild === "function") {
        host.parentNode.removeChild(host);
      }
    } catch {}
    try { delete scope[cfg.mountedKey]; } catch {}
    try { delete scope[cfg.teardownKey]; } catch {}
  };

  scope[cfg.mountedKey] = true;
  scope[cfg.teardownKey] = teardown;

  if (cfg.expiresAt !== null && typeof scope.setInterval === "function") {
    intervalId = scope.setInterval(updateTimer, 1000);
  }
  if (typeof document.addEventListener === "function") {
    document.addEventListener("DOMContentLoaded", onDomReady, { once: true });
  }
  if (typeof scope.addEventListener === "function") {
    scope.addEventListener("pageshow", onPageShow);
  }

  if (document.documentElement) {
    mount();
  } else if (typeof MutationObserver === "function") {
    docObserver = new MutationObserver(() => {
      if (document.documentElement) mount();
    });
    docObserver.observe(document, { childList: true });
  }
})();`;
}

/** Build an isolated-world script to cleanly unmount an active handoff overlay. */
export function buildHandoffTeardownScript(teardownKey: string): string {
  const key = requireNonEmptyParam(teardownKey, "teardownKey");
  return `(() => {
  const key = ${toSafeJsLiteral(key)};
  const scope = typeof window !== "undefined" ? window : globalThis;
  try {
    const fn = scope[key];
    if (typeof fn === "function") fn();
  } catch {}
})();`;
}
