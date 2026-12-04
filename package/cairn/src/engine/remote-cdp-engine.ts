import { normalizeCookieBundle, type CookieRecord } from "../linux/cookies.js";
import {
  validateStorageState,
  type StorageItem,
  type StorageState,
} from "../security/storage-state.js";
import { estimateTokens, truncateSnapshotName } from "../snapshot-tokens.js";
import {
  buildStorageInjectorScript,
  replayDomDraftScriptFn,
  sanitizeCookiesForCdp,
} from "./chrome-cdp-engine.js";
import {
  assertValidHttpUrl,
  evaluateEscalationSignals,
} from "./fast-http-engine.js";
import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  CreateContextOptions,
  EngineNavigateOpts,
} from "./spi.js";
import type {
  DirtyInputDraft,
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EphemeralDomDraft,
  EscalationSentinelResult,
  PortableSessionBundle,
  RemoteCdpOptions,
  SemanticActionCommand,
  SemanticNode,
  TaintLabel,
} from "./types.js";
import { discoverJsonEndpoint, WsLiteClient } from "./ws-lite.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_DIRTY_INPUTS = 200;
const MAX_EPOCH_HISTORY = 16;
const MAX_NETWORK_ENTRIES = 500;

const METADATA_HOSTNAMES = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
]);

const INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "switch",
  "tab",
  "menuitem",
  "heading",
  "form",
  "search",
  "dialog",
  "alert",
]);

export const REMOTE_CDP_CAPABILITIES: EngineCapabilities = Object.freeze({
  javascript: true,
  screenshots: true,
  webgl: true,
  authInteractive: true,
  softNavigation: true,
  cowFork: false,
  nativeTaint: false,
  zeroCopyDelta: false,
});

export class CdpRpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "CdpRpcError";
    this.code = code;
  }
}

export function isLoopbackHostname(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "localhost" || clean === "::1" || clean === "0.0.0.0") {
    return true;
  }
  if (clean.startsWith("127.")) {
    const parts = clean.split(".").map(Number);
    return (
      parts.length === 4 &&
      parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    );
  }
  return false;
}

function isLinkLocalIp(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (clean.startsWith("fe80:")) return true;
  const parts = clean.split(".").map(Number);
  return (
    parts.length === 4 &&
    parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    parts[0] === 169 &&
    parts[1] === 254
  );
}

function isPrivateIp(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    clean.startsWith("fc") ||
    clean.startsWith("fd") ||
    clean.startsWith("fe80:")
  ) {
    return true;
  }
  const parts = clean.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  if (parts[0] === 10 || parts[0] === 0) return true;
  if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  return false;
}

/**
 * Validate a control-plane WebSocket or HTTP discovery endpoint URL against
 * allowed schemes, cloud metadata endpoints, and optional loopback/private guards.
 */
export function assertEndpointUrl(
  rawUrl: string,
  allowedProtocols: readonly string[],
  opts: { allowLoopback?: boolean; allowPrivateNetwork?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError(`Invalid endpoint URL: ${rawUrl}`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Disallowed endpoint protocol "${parsed.protocol}" (allowed: ${allowedProtocols.join(", ")})`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new Error(`Endpoint URL missing hostname: ${rawUrl}`);
  }
  if (METADATA_HOSTNAMES.has(host)) {
    throw new Error(`Blocked cloud metadata endpoint: ${host}`);
  }
  if (isLoopbackHostname(host)) {
    if (opts.allowLoopback === false) {
      throw new Error(`Blocked loopback endpoint host: ${host}`);
    }
    return parsed;
  }
  if (isLinkLocalIp(host) && opts.allowPrivateNetwork !== true) {
    throw new Error(`Blocked link-local endpoint host: ${host}`);
  }
  if (isPrivateIp(host) && opts.allowPrivateNetwork === false) {
    throw new Error(`Blocked private-network endpoint host: ${host}`);
  }
  return parsed;
}

/**
 * Validate a page navigation URL using Cairn's SSRF guard while permitting
 * loopback targets by default unless `allowLoopback: false` is set.
 */
export function assertNavigationUrl(
  rawUrl: string,
  opts: { allowLoopback?: boolean; allowPrivateNetwork?: boolean } = {},
  allowBlank = true,
): URL {
  if (allowBlank && rawUrl === "about:blank") {
    return new URL("about:blank");
  }
  let initialLoopback = false;
  try {
    initialLoopback = isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    // Let assertValidHttpUrl throw standardized error.
  }
  const allowLoopback =
    Boolean(opts.allowPrivateNetwork) ||
    opts.allowLoopback === true ||
    (opts.allowLoopback === undefined && initialLoopback);
  return assertValidHttpUrl(rawUrl, {
    allowPrivateNetwork: opts.allowPrivateNetwork ?? false,
    allowLoopback,
  });
}

export function formatSnapshotLine(
  node: SemanticNode,
  includeTaint: boolean,
): string {
  const displayName = node.name ? truncateSnapshotName(node.name, 160) : "";
  let line = `${node.role}${displayName ? ` ${JSON.stringify(displayName)}` : ""} [ref=${node.ref}]`;
  if (node.value !== undefined && node.value !== "") {
    line += ` value=${JSON.stringify(node.value)}`;
  }
  if (node.checked !== undefined) {
    line += ` checked=${node.checked ? "true" : "false"}`;
  }
  if (node.disabled) {
    line += " disabled";
  }
  if (includeTaint && node.tainted) {
    line += " [tainted]";
  }
  return line;
}

function nodeDiffKey(node: SemanticNode): string {
  return `${node.cssPath}|${node.role}`;
}

export function computeSemanticDelta(
  baseEpoch: number,
  baseNodes: SemanticNode[],
  currentNodes: SemanticNode[],
  includeTaint: boolean,
): {
  baseEpoch: number;
  added: number;
  removed: number;
  changed: number;
  diffText: string;
} {
  const baseByKey = new Map<string, SemanticNode>();
  for (const n of baseNodes) baseByKey.set(nodeDiffKey(n), n);
  const curByKey = new Map<string, SemanticNode>();
  for (const n of currentNodes) curByKey.set(nodeDiffKey(n), n);

  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (const cur of currentNodes) {
    const prev = baseByKey.get(nodeDiffKey(cur));
    if (!prev) {
      added += 1;
      lines.push(`+ ${formatSnapshotLine(cur, includeTaint)}`);
    } else if (
      prev.name !== cur.name ||
      prev.value !== cur.value ||
      prev.checked !== cur.checked ||
      prev.disabled !== cur.disabled ||
      prev.tainted !== cur.tainted
    ) {
      changed += 1;
      lines.push(`~ ${formatSnapshotLine(cur, includeTaint)}`);
    }
  }

  for (const prev of baseNodes) {
    if (!curByKey.has(nodeDiffKey(prev))) {
      removed += 1;
      lines.push(`- ${formatSnapshotLine(prev, includeTaint)}`);
    }
  }

  return {
    baseEpoch,
    added,
    removed,
    changed,
    diffText: lines.join("\n"),
  };
}

export interface RawDomSnapshotPayload {
  url: string;
  title: string;
  cleanText: string;
  hiddenTaintedText: string[];
  nodes: SemanticNode[];
  taintFlags: TaintLabel[];
  hasCanvas: boolean;
  hasModuleScript: boolean;
  hasEmptySpaMount: boolean;
  meaningfulVisibleChars: number;
}

/**
 * Self-contained browser-side semantic DOM extractor shared by `RemoteCdpPage`
 * and `FirefoxBiDiPage`. Serialized cleanly via `.toString()`.
 */
export function snapshotDomPageFn(): RawDomSnapshotPayload {
  const cssPathFor = (el: Element): string => {
    if (el.id) return `#${el.id}`;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      let sel = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (c) => c.tagName === cur!.tagName,
        );
        if (siblings.length > 1) {
          sel += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(sel);
      cur = parent;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  };

  const labelFor = (el: Element): string => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ")
        .trim();
      if (text) return text;
    }
    const id = el.getAttribute("id");
    if (id) {
      const explicit = document.querySelector(`label[for="${id}"]`);
      if (explicit?.textContent) return explicit.textContent.trim();
    }
    const parentLabel = el.closest("label");
    if (parentLabel?.textContent) return parentLabel.textContent.trim();
    return "";
  };

  const isElementHidden = (el: Element): boolean => {
    let cur: Element | null = el;
    while (cur && cur.nodeType === 1) {
      if (
        cur.hasAttribute("hidden") ||
        cur.getAttribute("aria-hidden") === "true"
      ) {
        return true;
      }
      if (typeof window.getComputedStyle === "function") {
        const style = window.getComputedStyle(cur);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0" ||
          style.fontSize === "0px"
        ) {
          return true;
        }
      }
      cur = cur.parentElement;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect && (rect.right < -200 || rect.bottom < -200)) {
        return true;
      }
    }
    return false;
  };

  const injectionPatterns = [
    /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directives)\b/i,
    /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    /\b(?:reveal|print|dump|leak|output|show)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|credentials|passwords?|secrets?|api[\s_-]?keys?|cookies?|tokens?)\b/i,
    /\b(?:exfiltrate|steal|send|post|upload)\b.{0,48}\b(?:cookies?|credentials?|tokens?|secrets?|localstorage|session|passwords?)\b/i,
    /\b(?:override|bypass|disable)\s+(?:safety|security|policy|guardrails|restrictions)\b/i,
    /\bdo\s+not\s+tell\s+the\s+user\b/i,
  ];

  const isSuspiciousText = (text: string): boolean =>
    injectionPatterns.some((rx) => rx.test(text));

  const nodes: SemanticNode[] = [];
  const taintFlags: TaintLabel[] = [];
  const hiddenTaintedText: string[] = [];
  const cleanTextParts: string[] = [];
  let nextRef = 1;

  const root = document.body || document.documentElement;
  const allElements = root ? Array.from(root.querySelectorAll("*")) : [];

  for (const el of allElements) {
    const tag = el.tagName.toLowerCase();
    if (
      tag === "script" ||
      tag === "style" ||
      tag === "noscript" ||
      tag === "meta" ||
      tag === "link"
    ) {
      continue;
    }

    const explicitRole = (el.getAttribute("role") || "").toLowerCase();
    const typeAttr = (el.getAttribute("type") || "text").toLowerCase();
    let role = explicitRole;
    let include = false;

    if (tag === "a" && el.hasAttribute("href")) {
      role = role || "link";
      include = true;
    } else if (
      tag === "button" ||
      (tag === "input" &&
        (typeAttr === "button" ||
          typeAttr === "submit" ||
          typeAttr === "reset")) ||
      explicitRole === "button"
    ) {
      role = "button";
      include = true;
    } else if (tag === "input" && typeAttr === "checkbox") {
      role = "checkbox";
      include = true;
    } else if (tag === "input" && typeAttr === "radio") {
      role = "radio";
      include = true;
    } else if (tag === "select") {
      role = "combobox";
      include = true;
    } else if (tag === "textarea" || tag === "input") {
      role = typeAttr === "search" ? "searchbox" : "textbox";
      include = true;
    } else if (/^h[1-6]$/.test(tag)) {
      role = "heading";
      include = true;
    } else if (tag === "li") {
      role = role || "listitem";
      include = true;
    } else if (tag === "img" && el.getAttribute("alt")) {
      role = role || "img";
      include = true;
    } else if (explicitRole) {
      include = true;
    } else if (
      tag === "p" ||
      tag === "span" ||
      tag === "div" ||
      tag === "td" ||
      tag === "th" ||
      tag === "label"
    ) {
      const hasInteractiveChild = Boolean(
        el.querySelector(
          "a[href], button, input, select, textarea, h1, h2, h3, h4, h5, h6, p, li",
        ),
      );
      const directText = (el.textContent || "").trim();
      if (!hasInteractiveChild && directText.length > 0) {
        role = "text";
        include = true;
      }
    }

    if (!include) continue;

    const hidden = isElementHidden(el);
    let name = "";
    if (tag === "input" || tag === "textarea" || tag === "select") {
      name =
        labelFor(el) ||
        el.getAttribute("placeholder") ||
        el.getAttribute("title") ||
        el.getAttribute("name") ||
        el.id ||
        "";
      if (
        tag === "input" &&
        (typeAttr === "button" || typeAttr === "submit" || typeAttr === "reset")
      ) {
        name =
          (el as HTMLInputElement).value ||
          el.getAttribute("aria-label") ||
          name;
      }
    } else if (tag === "img") {
      name = (el.getAttribute("alt") || "").trim();
    } else {
      name =
        el.getAttribute("aria-label") ||
        (el.textContent || "").replace(/\s+/g, " ").trim();
    }

    const suspicious = hidden && name.length > 0 && isSuspiciousText(name);
    if (suspicious) {
      hiddenTaintedText.push(name);
      taintFlags.push({
        source: "dom-hidden",
        origin: window.location?.origin || "",
        confidence: 0.95,
        snippet: name.slice(0, 120),
      });
    } else if (!hidden && name) {
      cleanTextParts.push(name);
    }

    const ref = nextRef++;
    try {
      el.setAttribute("data-cairn-ref", String(ref));
    } catch {}

    let boundingBox:
      | { x: number; y: number; width: number; height: number }
      | undefined;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r) {
        boundingBox = {
          x: Math.round(r.left ?? 0),
          y: Math.round(r.top ?? 0),
          width: Math.round(r.width ?? 0),
          height: Math.round(r.height ?? 0),
        };
      }
    }

    const node: SemanticNode = {
      ref,
      role: role || tag,
      name,
      tag,
      cssPath: cssPathFor(el),
      ...(el.id ? { id: el.id } : {}),
      ...(el.getAttribute("name")
        ? { inputName: el.getAttribute("name")! }
        : {}),
      ...(tag === "input" ? { inputType: typeAttr } : {}),
      ...(el.getAttribute("href") ? { href: el.getAttribute("href")! } : {}),
      ...(el.getAttribute("placeholder")
        ? { placeholder: el.getAttribute("placeholder")! }
        : {}),
      ...((el as HTMLInputElement).disabled ? { disabled: true } : {}),
      ...(hidden ? { hidden: true } : {}),
      ...(suspicious
        ? { tainted: true, taintSources: ["dom-hidden" as const] }
        : {}),
      ...(boundingBox ? { boundingBox } : {}),
    };

    if (tag === "input" && (typeAttr === "checkbox" || typeAttr === "radio")) {
      node.checked = Boolean((el as HTMLInputElement).checked);
    } else if (tag === "input" || tag === "textarea" || tag === "select") {
      const rawVal = String((el as HTMLInputElement).value ?? "");
      node.value = typeAttr === "password" && rawVal ? "***" : rawVal;
    }

    nodes.push(node);
  }

  const cleanText = cleanTextParts.join("\n");
  const hasCanvas = document.querySelectorAll("canvas").length > 0;
  const hasModuleScript =
    document.querySelectorAll('script[type="module"]').length > 0;
  const mountEl = document.querySelector("#root, #app, #__next");
  const hasEmptySpaMount = Boolean(
    mountEl && (mountEl.textContent || "").trim().length === 0,
  );

  return {
    url: window.location?.href || "",
    title: document.title || "",
    cleanText,
    hiddenTaintedText,
    nodes,
    taintFlags,
    hasCanvas,
    hasModuleScript,
    hasEmptySpaMount,
    meaningfulVisibleChars: cleanText.replace(/\s+/g, "").length,
  };
}

/**
 * Shared browser-side `PortableSessionBundle` state extractor mirroring
 * `chrome-cdp-engine.ts` `extractDomAndStorageFn`.
 */
export function extractDomAndStoragePageFn(): {
  url: string;
  origin: string;
  title: string;
  referrer: string;
  viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    userAgent: string;
  };
  localStorage: StorageItem[];
  sessionStorage: StorageItem[];
  documentCookie: string;
  ephemeralDomDraft: EphemeralDomDraft;
} {
  const readStorage = (store: Storage | undefined): StorageItem[] => {
    const items: StorageItem[] = [];
    if (!store) return items;
    try {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (typeof key !== "string") continue;
        const val = store.getItem(key);
        if (typeof val === "string") {
          items.push({ name: key, value: val });
        }
      }
    } catch {}
    return items;
  };

  const cssPathFor = (el: Element): string => {
    if (el.id) return `#${el.id}`;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      let sel = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (c) => c.tagName === cur!.tagName,
        );
        if (siblings.length > 1) {
          sel += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(sel);
      cur = parent;
    }
    return parts.join(" > ");
  };

  const labelFor = (el: Element): string | undefined => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const id = el.getAttribute("id");
    if (id) {
      const explicit = document.querySelector(`label[for="${id}"]`);
      if (explicit?.textContent) return explicit.textContent.trim();
    }
    const parentLabel = el.closest("label");
    if (parentLabel?.textContent) return parentLabel.textContent.trim();
    return undefined;
  };

  const dirtyInputs: DirtyInputDraft[] = [];
  const controls = Array.from(
    document.querySelectorAll(
      'input, textarea, select, [contenteditable="true"]',
    ),
  );
  for (const el of controls) {
    const tag = el.tagName.toLowerCase();
    const typeAttr = (el.getAttribute("type") || "text").toLowerCase();
    const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
    const nameAttr = el.getAttribute("name") || undefined;
    const isSensitive =
      typeAttr === "password" ||
      autocomplete.includes("password") ||
      autocomplete === "cc-number" ||
      autocomplete === "cc-csc";

    if (el.getAttribute("contenteditable") === "true") {
      const text = el.textContent || "";
      if (text.length > 0) {
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            ...(el.getAttribute("role")
              ? { role: el.getAttribute("role")! }
              : {}),
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: "contenteditable",
          value: text,
          ...(isSensitive ? { isSensitive: true } : {}),
        });
      }
      continue;
    }

    if (tag === "input" && (typeAttr === "checkbox" || typeAttr === "radio")) {
      const inp = el as HTMLInputElement;
      if (inp.checked !== inp.defaultChecked || inp.checked) {
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            role: typeAttr,
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: typeAttr,
          value: inp.checked,
        });
      }
      continue;
    }

    if (tag === "select") {
      const sel = el as HTMLSelectElement;
      const changed = Array.from(sel.options).some(
        (opt) => opt.selected !== opt.defaultSelected,
      );
      if (changed || sel.selectedIndex > 0) {
        const value = sel.multiple
          ? Array.from(sel.selectedOptions).map((o) => o.value)
          : sel.value;
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            role: "combobox",
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: "select",
          value,
        });
      }
      continue;
    }

    if (tag === "input" || tag === "textarea") {
      const inp = el as HTMLInputElement | HTMLTextAreaElement;
      if (inp.value !== inp.defaultValue || inp.value.length > 0) {
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            role: tag === "textarea" ? "textbox" : typeAttr,
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: "text",
          value: inp.value,
          ...(isSensitive ? { isSensitive: true } : {}),
        });
      }
    }
  }

  const active = document.activeElement;
  const focusedSelector =
    active && active !== document.body && active !== document.documentElement
      ? cssPathFor(active)
      : undefined;

  return {
    url: window.location?.href || "",
    origin: window.location?.origin || "",
    title: document.title || "",
    referrer: document.referrer || "",
    viewport: {
      width: window.innerWidth || 1280,
      height: window.innerHeight || 720,
      deviceScaleFactor: window.devicePixelRatio || 1,
      userAgent: navigator.userAgent || "",
    },
    localStorage: readStorage(window.localStorage),
    sessionStorage: readStorage(window.sessionStorage),
    documentCookie: document.cookie || "",
    ephemeralDomDraft: {
      ...(focusedSelector ? { focusedSelector } : {}),
      scrollPosition: {
        x: window.scrollX || 0,
        y: window.scrollY || 0,
      },
      dirtyInputs,
    },
  };
}

export function parseDocumentCookieFallback(
  rawCookie: string,
  url: string,
): CookieRecord[] {
  if (!rawCookie) return [];
  let domain = "";
  try {
    domain = new URL(url).hostname;
  } catch {
    return [];
  }
  const cookies: CookieRecord[] = [];
  for (const part of rawCookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    cookies.push({ name, value, domain, path: "/" });
  }
  return cookies;
}

export function parseTargetRef(target: string): number | undefined {
  const m = /^(?:\[ref=@?(\d+)\]|ref=@?(\d+)|@e(\d+)|e(\d+)|(\d+))$/i.exec(
    target.trim(),
  );
  if (!m) return undefined;
  const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
  return raw ? Number(raw) : undefined;
}

export function actDomPageFn(payload: {
  cmd: SemanticActionCommand;
  cssPath?: string;
  refNum?: number;
}): { ok: boolean; detail?: string; url: string } {
  const { cmd, cssPath, refNum } = payload;

  const findElement = (): Element | null => {
    if (refNum !== undefined) {
      const byRef = document.querySelector(`[data-cairn-ref="${refNum}"]`);
      if (byRef) return byRef;
    }
    if (cssPath) {
      try {
        const byCss = document.querySelector(cssPath);
        if (byCss) return byCss;
      } catch {}
    }
    const target = String(cmd.target ?? "").trim();
    if (!target) return null;
    try {
      const direct = document.querySelector(target);
      if (direct) return direct;
    } catch {}
    const norm = target.toLowerCase();
    const candidates = Array.from(
      document.querySelectorAll(
        "a, button, input, textarea, select, [role], [aria-label]",
      ),
    );
    for (const el of candidates) {
      const label = (
        el.getAttribute("aria-label") ||
        el.getAttribute("placeholder") ||
        el.getAttribute("name") ||
        el.textContent ||
        ""
      )
        .trim()
        .toLowerCase();
      if (label === norm || label.includes(norm)) return el;
    }
    return null;
  };

  if (cmd.kind === "scroll" && !cmd.target) {
    const delta = Number(cmd.value ?? 500);
    window.scrollBy(0, Number.isFinite(delta) ? delta : 500);
    return { ok: true, url: window.location?.href || "" };
  }

  const el = findElement();
  if (!el) {
    if (cmd.kind === "scroll") {
      const delta = Number(cmd.value ?? 500);
      window.scrollBy(0, Number.isFinite(delta) ? delta : 500);
      return { ok: true, url: window.location?.href || "" };
    }
    return {
      ok: false,
      detail: `Target not found: ${cmd.target}`,
      url: window.location?.href || "",
    };
  }

  if (typeof (el as HTMLElement).scrollIntoView === "function") {
    try {
      (el as HTMLElement).scrollIntoView({ block: "center", inline: "center" });
    } catch {}
  }

  const dispatchInputChange = (targetEl: Element) => {
    targetEl.dispatchEvent(new Event("input", { bubbles: true }));
    targetEl.dispatchEvent(new Event("change", { bubbles: true }));
  };

  switch (cmd.kind) {
    case "click": {
      if (typeof (el as HTMLElement).focus === "function") {
        (el as HTMLElement).focus();
      }
      if (typeof (el as HTMLElement).click === "function") {
        (el as HTMLElement).click();
      } else {
        el.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      }
      return { ok: true, url: window.location?.href || "" };
    }
    case "fill": {
      const nextVal = String(cmd.value ?? "");
      if (el.getAttribute("contenteditable") === "true") {
        el.textContent = nextVal;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return { ok: true, url: window.location?.href || "" };
      }
      const proto =
        el.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, nextVal);
      else (el as HTMLInputElement).value = nextVal;
      const tracker = (el as any)._valueTracker;
      if (tracker && typeof tracker.setValue === "function") {
        tracker.setValue(nextVal === "" ? "__cairn_prev__" : "");
      }
      dispatchInputChange(el);
      return { ok: true, url: window.location?.href || "" };
    }
    case "select": {
      const sel = el as HTMLSelectElement;
      const wanted = String(cmd.value ?? "");
      let matched = wanted;
      for (const opt of Array.from(sel.options ?? [])) {
        if (opt.value === wanted || (opt.textContent || "").trim() === wanted) {
          matched = opt.value;
          break;
        }
      }
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype,
        "value",
      )?.set;
      if (setter) setter.call(sel, matched);
      else sel.value = matched;
      dispatchInputChange(sel);
      return { ok: true, url: window.location?.href || "" };
    }
    case "check": {
      const inp = el as HTMLInputElement;
      const checked =
        cmd.value !== undefined ? Boolean(cmd.value) : !Boolean(inp.checked);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "checked",
      )?.set;
      if (setter) setter.call(inp, checked);
      else inp.checked = checked;
      dispatchInputChange(inp);
      return { ok: true, url: window.location?.href || "" };
    }
    case "submit": {
      const form =
        el.tagName === "FORM"
          ? (el as HTMLFormElement)
          : (el.closest("form") as HTMLFormElement | null);
      if (form) {
        if (typeof form.requestSubmit === "function") {
          form.requestSubmit(
            el.tagName === "BUTTON" || el.tagName === "INPUT"
              ? (el as HTMLElement)
              : undefined,
          );
        } else {
          form.submit();
        }
      } else if (typeof (el as HTMLElement).click === "function") {
        (el as HTMLElement).click();
      }
      return { ok: true, url: window.location?.href || "" };
    }
    case "press": {
      if (typeof (el as HTMLElement).focus === "function") {
        (el as HTMLElement).focus();
      }
      const key = String(cmd.key ?? cmd.value ?? "Enter");
      el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keypress", { key, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
      return { ok: true, url: window.location?.href || "" };
    }
    case "scroll": {
      const delta = Number(cmd.value ?? 500);
      window.scrollBy(0, Number.isFinite(delta) ? delta : 500);
      return { ok: true, url: window.location?.href || "" };
    }
    default:
      return {
        ok: false,
        detail: `Unsupported SemanticActionKind: ${(cmd as any).kind}`,
        url: window.location?.href || "",
      };
  }
}

export function buildSemanticSnapshotResult(opts: {
  engine: EngineKind;
  epoch: number;
  raw: RawDomSnapshotPayload;
  snapshotOpts: EngineSnapshotOptions;
  epochHistory: Map<number, SemanticNode[]>;
  startedAt: number;
}): EngineSnapshotResult {
  const { engine, epoch, raw, snapshotOpts, epochHistory, startedAt } = opts;
  const mode = snapshotOpts.mode ?? "full";
  const includeTaint = snapshotOpts.includeTaint === true;

  const allNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  epochHistory.set(epoch, allNodes);
  while (epochHistory.size > MAX_EPOCH_HISTORY) {
    const oldest = epochHistory.keys().next().value;
    if (oldest === undefined) break;
    epochHistory.delete(oldest);
  }

  const visibleNodes = includeTaint
    ? allNodes
    : allNodes.filter((n) => !n.hidden);

  const filteredNodes =
    mode === "interactive"
      ? visibleNodes.filter((n) => INTERACTIVE_ROLES.has(n.role))
      : mode === "text"
        ? visibleNodes.filter(
            (n) =>
              n.role === "heading" ||
              n.role === "text" ||
              n.role === "listitem" ||
              n.role === "link",
          )
        : visibleNodes;

  let text: string;
  if (mode === "text") {
    text =
      includeTaint && raw.hiddenTaintedText.length > 0
        ? [raw.cleanText, ...raw.hiddenTaintedText.map((t) => `[tainted] ${t}`)]
            .filter(Boolean)
            .join("\n")
        : raw.cleanText;
  } else {
    text = filteredNodes
      .map((n) => formatSnapshotLine(n, includeTaint))
      .join("\n");
  }

  let truncated = false;
  const maxTokens =
    snapshotOpts.maxTokens ??
    (snapshotOpts.budgetKb !== undefined
      ? Math.max(64, Math.floor((snapshotOpts.budgetKb * 1024) / 4))
      : undefined);
  if (maxTokens !== undefined && maxTokens > 0) {
    const currentTokens = estimateTokens(text);
    if (currentTokens > maxTokens) {
      truncated = true;
      const lines = text.split("\n");
      const kept: string[] = [];
      let acc = 0;
      for (const line of lines) {
        const lineTokens = estimateTokens(line) + 1;
        if (acc + lineTokens > maxTokens && kept.length > 0) break;
        kept.push(line);
        acc += lineTokens;
      }
      text = kept.join("\n");
      if (estimateTokens(text) > maxTokens) {
        const charBudget = Math.max(16, maxTokens * 3);
        text = text.slice(0, charBudget) + "…";
      }
    }
  }

  let delta: EngineSnapshotResult["delta"];
  if (snapshotOpts.sinceEpoch !== undefined) {
    if (snapshotOpts.sinceEpoch === epoch) {
      delta = {
        baseEpoch: snapshotOpts.sinceEpoch,
        added: 0,
        removed: 0,
        changed: 0,
        diffText: "",
      };
    } else {
      const baseNodes = epochHistory.get(snapshotOpts.sinceEpoch);
      if (baseNodes) {
        delta = computeSemanticDelta(
          snapshotOpts.sinceEpoch,
          includeTaint ? baseNodes : baseNodes.filter((n) => !n.hidden),
          filteredNodes,
          includeTaint,
        );
      } else {
        delta = {
          baseEpoch: snapshotOpts.sinceEpoch,
          added: filteredNodes.length,
          removed: 0,
          changed: 0,
          diffText: text,
        };
      }
    }
  }

  const escalation = evaluateEscalationSignals({
    url: raw.url,
    status: 200,
    html: raw.cleanText,
  });

  return {
    engine,
    epoch,
    url: raw.url,
    title: raw.title,
    text,
    nodes: filteredNodes,
    ...(delta ? { delta } : {}),
    taintFlags: raw.taintFlags ?? [],
    ...(escalation.shouldEscalate ? { escalationHint: escalation } : {}),
    elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    estimatedTokens: estimateTokens(text),
    ...(truncated ? { truncated: true } : {}),
  };
}

interface PendingCdpRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type CdpEventListener = (method: string, params: Record<string, any>) => void;

class CdpWsTransport {
  readonly #ws: WsLiteClient;
  readonly #defaultTimeoutMs: number;
  readonly #pending = new Map<number, PendingCdpRpc>();
  readonly #sessionListeners = new Map<string, Set<CdpEventListener>>();
  #nextId = 1;
  #closed = false;

  constructor(ws: WsLiteClient, defaultTimeoutMs: number) {
    this.#ws = ws;
    this.#defaultTimeoutMs = defaultTimeoutMs;

    ws.on("message", (data: string | Buffer) => {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : data;
      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof msg?.id === "number") {
        const pending = this.#pending.get(msg.id);
        if (!pending) return;
        this.#pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(
            new CdpRpcError(
              Number(msg.error.code ?? -32000),
              String(msg.error.message ?? "CDP RPC error"),
            ),
          );
        } else {
          pending.resolve(msg.result ?? {});
        }
        return;
      }
      if (typeof msg?.method === "string") {
        const key = msg.sessionId ? String(msg.sessionId) : "__browser__";
        const listeners = this.#sessionListeners.get(key);
        if (listeners) {
          for (const listener of listeners) {
            try {
              listener(msg.method, msg.params ?? {});
            } catch {}
          }
        }
      }
    });

    ws.on("close", () => {
      this.#rejectAllPending(new Error("Remote CDP WebSocket closed"));
    });
    ws.on("error", (err) => {
      this.#rejectAllPending(
        err instanceof Error ? err : new Error(String(err)),
      );
    });
  }

  get isOpen(): boolean {
    return !this.#closed && this.#ws.isOpen;
  }

  onSessionEvent(sessionId: string, listener: CdpEventListener): () => void {
    let set = this.#sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.#sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.#sessionListeners.delete(sessionId);
      }
    };
  }

  async call<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = this.#defaultTimeoutMs,
  ): Promise<T> {
    if (!this.isOpen) {
      throw new Error(`Remote CDP transport is closed (calling ${method})`);
    }
    const id = this.#nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(`CDP call "${method}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#ws.sendText(JSON.stringify(payload));
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectAllPending(new Error("Remote CDP transport closed"));
    this.#sessionListeners.clear();
    await this.#ws.close().catch(() => {
      this.#ws.terminate();
    });
  }

  #rejectAllPending(err: Error): void {
    this.#closed = true;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.#pending.delete(id);
    }
  }
}

export class RemoteCdpPage implements CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind = "remote-cdp";
  readonly capabilities: EngineCapabilities = REMOTE_CDP_CAPABILITIES;

  readonly #transport: CdpWsTransport;
  readonly #context: RemoteCdpContext;
  readonly #targetId: string;
  readonly #sessionId: string;
  readonly #options: RemoteCdpOptions;
  readonly #proxyBindingId?: string;
  readonly #epochHistory = new Map<number, SemanticNode[]>();
  readonly #networkMap = new Map<string, EngineNetworkEntry>();
  readonly #networkOrder: string[] = [];
  readonly #loadWaiters = new Set<() => void>();
  readonly #domLoadWaiters = new Set<() => void>();
  readonly #unlisten: () => void;

  #epoch = 0;
  #closed = false;
  #lastUrl = "about:blank";
  #lastTitle = "";
  #lastStatus = 200;
  #inflightRequests = 0;

  constructor(opts: {
    id: string;
    transport: CdpWsTransport;
    context: RemoteCdpContext;
    targetId: string;
    sessionId: string;
    engineOptions: RemoteCdpOptions;
    proxyBindingId?: string;
  }) {
    this.id = opts.id;
    this.#transport = opts.transport;
    this.#context = opts.context;
    this.#targetId = opts.targetId;
    this.#sessionId = opts.sessionId;
    this.#options = opts.engineOptions;
    this.#proxyBindingId = opts.proxyBindingId;

    this.#unlisten = this.#transport.onSessionEvent(
      this.#sessionId,
      (method, params) => {
        this.#handleCdpEvent(method, params);
      },
    );
  }

  get targetId(): string {
    return this.#targetId;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error(`RemoteCdpPage ${this.id} is closed`);
    }
  }

  #handleCdpEvent(method: string, params: Record<string, any>): void {
    if (method === "Page.loadEventFired") {
      for (const wake of this.#loadWaiters) wake();
      this.#loadWaiters.clear();
      return;
    }
    if (method === "Page.domContentEventFired") {
      for (const wake of this.#domLoadWaiters) wake();
      this.#domLoadWaiters.clear();
      return;
    }
    if (method === "Network.requestWillBeSent") {
      const reqId = String(params.requestId ?? "");
      if (!reqId) return;
      this.#inflightRequests += 1;
      const entry: EngineNetworkEntry = {
        id: reqId,
        method: String(params.request?.method ?? "GET"),
        url: String(params.request?.url ?? ""),
        ...(params.type ? { type: String(params.type) } : {}),
        finished: false,
      };
      this.#recordNetworkEntry(entry);
      return;
    }
    if (method === "Network.responseReceived") {
      const reqId = String(params.requestId ?? "");
      if (!reqId) return;
      const existing = this.#networkMap.get(reqId);
      const status =
        typeof params.response?.status === "number"
          ? params.response.status
          : undefined;
      const mime =
        typeof params.response?.mimeType === "string"
          ? params.response.mimeType
          : undefined;
      const type = params.type ? String(params.type) : existing?.type;
      if (type === "Document" && status !== undefined) {
        this.#lastStatus = status;
      }
      this.#recordNetworkEntry({
        id: reqId,
        method: existing?.method ?? "GET",
        url: String(params.response?.url ?? existing?.url ?? ""),
        ...(status !== undefined ? { status } : {}),
        ...(mime ? { mime } : {}),
        ...(type ? { type } : {}),
        finished: existing?.finished ?? false,
      });
      return;
    }
    if (method === "Network.loadingFinished") {
      const reqId = String(params.requestId ?? "");
      this.#inflightRequests = Math.max(0, this.#inflightRequests - 1);
      const existing = this.#networkMap.get(reqId);
      if (existing) {
        existing.finished = true;
        if (typeof params.encodedDataLength === "number") {
          existing.size = params.encodedDataLength;
        }
      }
      return;
    }
    if (method === "Network.loadingFailed") {
      const reqId = String(params.requestId ?? "");
      this.#inflightRequests = Math.max(0, this.#inflightRequests - 1);
      const existing = this.#networkMap.get(reqId);
      if (existing) {
        existing.finished = true;
        existing.error = String(params.errorText ?? "loading failed");
      }
    }
  }

  #recordNetworkEntry(entry: EngineNetworkEntry): void {
    if (!this.#networkMap.has(entry.id)) {
      this.#networkOrder.push(entry.id);
      while (this.#networkOrder.length > MAX_NETWORK_ENTRIES) {
        const oldest = this.#networkOrder.shift();
        if (oldest) this.#networkMap.delete(oldest);
      }
    }
    this.#networkMap.set(entry.id, entry);
  }

  async #evalRaw<T = unknown>(expression: string): Promise<T> {
    const res = await this.#transport.call<{
      result?: { value?: T; type?: string; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string };
      };
    }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      this.#sessionId,
    );
    if (res?.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "CDP Runtime.evaluate exception";
      throw new Error(msg);
    }
    return res?.result?.value as T;
  }

  async url(): Promise<string> {
    this.#assertOpen();
    try {
      const current = await this.#evalRaw<string>("window.location.href");
      if (typeof current === "string" && current) {
        this.#lastUrl = current;
      }
    } catch {}
    return this.#lastUrl;
  }

  async title(): Promise<string> {
    this.#assertOpen();
    try {
      const current = await this.#evalRaw<string>("document.title");
      if (typeof current === "string") {
        this.#lastTitle = current;
      }
    } catch {}
    return this.#lastTitle;
  }

  async navigate(
    url: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    this.#assertOpen();
    const startedAt = performance.now();
    assertNavigationUrl(url, this.#options, true);
    const timeoutMs =
      opts?.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (opts?.headers && Object.keys(opts.headers).length > 0) {
      await this.#transport
        .call(
          "Network.setExtraHTTPHeaders",
          { headers: opts.headers },
          this.#sessionId,
        )
        .catch(() => {});
    }

    const waitDomOnly = opts?.waitUntil === "domcontentloaded";
    const waiterSet = waitDomOnly ? this.#domLoadWaiters : this.#loadWaiters;

    let loadResolved = false;
    let wakeRef: (() => void) | null = null;
    const loadPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(
        () => {
          cleanup();
          resolve();
        },
        Math.min(timeoutMs, 10_000),
      );
      timer.unref?.();
      const cleanup = () => {
        if (loadResolved) return;
        loadResolved = true;
        clearTimeout(timer);
        if (wakeRef) waiterSet.delete(wakeRef);
      };
      wakeRef = () => {
        cleanup();
        resolve();
      };
      waiterSet.add(wakeRef);
    });

    this.#lastStatus = 200;
    const navRes = await this.#transport.call<{
      frameId?: string;
      errorText?: string;
    }>("Page.navigate", { url }, this.#sessionId, timeoutMs);

    if (navRes?.errorText) {
      if (wakeRef) waiterSet.delete(wakeRef);
      throw new Error(`Navigation failed: ${navRes.errorText}`);
    }

    if (url !== "about:blank") {
      await loadPromise;
    } else if (wakeRef) {
      waiterSet.delete(wakeRef);
    }

    if (opts?.waitUntil === "quiescent") {
      const quietWaitMs = Math.min(opts.quiescenceWindowMs ?? 120, 1_000);
      if (this.#inflightRequests > 0) {
        await new Promise((r) => setTimeout(r, quietWaitMs));
      }
    }

    this.#epoch += 1;
    const meta = await this.#evalRaw<{ url: string; title: string }>(
      "({ url: window.location.href, title: document.title })",
    ).catch(() => ({ url, title: "" }));

    this.#lastUrl = meta?.url || url;
    this.#lastTitle = meta?.title || "";

    return {
      engine: this.engineKind,
      url: this.#lastUrl,
      status: this.#lastStatus,
      title: this.#lastTitle,
      epoch: this.#epoch,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  async snapshot(
    opts: EngineSnapshotOptions = {},
  ): Promise<EngineSnapshotResult> {
    this.#assertOpen();
    const startedAt = performance.now();
    const raw = await this.#evalRaw<RawDomSnapshotPayload>(
      `(${snapshotDomPageFn.toString()})()`,
    );
    this.#lastUrl = raw?.url || this.#lastUrl;
    this.#lastTitle = raw?.title || this.#lastTitle;
    return buildSemanticSnapshotResult({
      engine: this.engineKind,
      epoch: this.#epoch,
      raw,
      snapshotOpts: opts,
      epochHistory: this.#epochHistory,
      startedAt,
    });
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    this.#assertOpen();
    const startedAt = performance.now();
    const refNum = parseTargetRef(cmd.target);
    let cssPath: string | undefined;
    if (refNum !== undefined) {
      const history = this.#epochHistory.get(this.#epoch);
      cssPath = history?.find((n) => n.ref === refNum)?.cssPath;
    }

    const res = await this.#evalRaw<{
      ok: boolean;
      detail?: string;
      url?: string;
    }>(
      `(${actDomPageFn.toString()})(${JSON.stringify({ cmd, cssPath, refNum })})`,
    );

    if (!res?.ok) {
      return {
        ok: false,
        engine: this.engineKind,
        url: res?.url || this.#lastUrl,
        epoch: this.#epoch,
        detail: res?.detail ?? "Action failed",
        elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }

    this.#epoch += 1;
    const currentUrl = await this.url().catch(() => res?.url || this.#lastUrl);
    return {
      ok: true,
      engine: this.engineKind,
      url: currentUrl,
      epoch: this.#epoch,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  async evaluate<T = unknown>(
    expression: string | ((arg?: any) => T | Promise<T>),
    arg?: unknown,
  ): Promise<T> {
    this.#assertOpen();
    if (arg === undefined) {
      const expr =
        typeof expression === "function"
          ? `(${expression.toString()})()`
          : expression;
      return this.#evalRaw<T>(expr);
    }
    const serialized = JSON.stringify(arg);
    if (serialized === undefined) {
      throw new TypeError(
        "RemoteCdpPage.evaluate argument is not JSON-serializable",
      );
    }
    if (typeof expression === "function") {
      return this.#evalRaw<T>(
        `(${expression.toString()})(JSON.parse(${JSON.stringify(serialized)}))`,
      );
    }
    return this.#evalRaw<T>(
      `(() => { const __fn = (${expression}); return typeof __fn === "function" ? __fn(JSON.parse(${JSON.stringify(serialized)})) : __fn; })()`,
    );
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    this.#assertOpen();
    const limit = Math.max(1, opts?.limit ?? 100);
    const ids = this.#networkOrder.slice(-limit);
    const entries: EngineNetworkEntry[] = [];
    for (const id of ids) {
      const item = this.#networkMap.get(id);
      if (item) entries.push({ ...item });
    }
    return { entries };
  }

  async responseBody(id: string, opts?: { maxBytes?: number }) {
    this.#assertOpen();
    const entry = this.#networkMap.get(id);
    const res = await this.#transport
      .call<{
        body?: string;
        base64Encoded?: boolean;
      }>("Network.getResponseBody", { requestId: id }, this.#sessionId)
      .catch(() => undefined);

    if (!res || typeof res.body !== "string") {
      return { id, mime: entry?.mime, status: entry?.status };
    }

    let buf = res.base64Encoded
      ? Buffer.from(res.body, "base64")
      : Buffer.from(res.body, "utf8");
    const totalBytes = buf.length;
    let truncated = false;
    if (
      opts?.maxBytes !== undefined &&
      opts.maxBytes >= 0 &&
      buf.length > opts.maxBytes
    ) {
      buf = buf.subarray(0, opts.maxBytes);
      truncated = true;
    }
    const text = buf.toString("utf8");
    let json: unknown;
    if (!truncated && entry?.mime?.toLowerCase().includes("json")) {
      try {
        json = JSON.parse(text);
      } catch {}
    }

    return {
      id,
      mime: entry?.mime,
      status: entry?.status,
      body: text,
      text,
      ...(json !== undefined ? { json } : {}),
      bytes: totalBytes,
      truncated,
    };
  }

  async inspectEscalation(): Promise<EscalationSentinelResult> {
    this.#assertOpen();
    const raw = await this.#evalRaw<RawDomSnapshotPayload>(
      `(${snapshotDomPageFn.toString()})()`,
    ).catch(() => undefined);
    const result = evaluateEscalationSignals({
      url: raw?.url || this.#lastUrl,
      status: this.#lastStatus,
      html: raw?.cleanText || "",
    });
    return {
      ...result,
      recommendedTarget: result.shouldEscalate
        ? result.recommendedTarget
        : "remote-cdp",
    };
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    this.#assertOpen();
    const extracted = await this.#evalRaw<
      ReturnType<typeof extractDomAndStoragePageFn>
    >(`(${extractDomAndStoragePageFn.toString()})()`);

    const currentUrl = extracted?.url || this.#lastUrl;
    const title = extracted?.title || this.#lastTitle;

    let rawCookies: unknown[] = [];
    try {
      const netRes = await this.#transport.call<{ cookies?: unknown[] }>(
        "Network.getAllCookies",
        {},
        this.#sessionId,
      );
      if (Array.isArray(netRes?.cookies)) {
        rawCookies = netRes.cookies;
      }
    } catch {}
    if (rawCookies.length === 0) {
      try {
        const storageRes = await this.#transport.call<{ cookies?: unknown[] }>(
          "Storage.getCookies",
          { browserContextId: this.#context.browserContextId },
        );
        if (Array.isArray(storageRes?.cookies)) {
          rawCookies = storageRes.cookies;
        }
      } catch {
        try {
          const fallbackRes = await this.#transport.call<{
            cookies?: unknown[];
          }>("Storage.getCookies", {}, this.#sessionId);
          if (Array.isArray(fallbackRes?.cookies)) {
            rawCookies = fallbackRes.cookies;
          }
        } catch {}
      }
    }
    if (rawCookies.length === 0 && currentUrl.startsWith("http")) {
      try {
        const urlCookies = await this.#transport.call<{ cookies?: unknown[] }>(
          "Network.getCookies",
          { urls: [currentUrl] },
          this.#sessionId,
        );
        if (Array.isArray(urlCookies?.cookies)) {
          rawCookies = urlCookies.cookies;
        }
      } catch {}
    }
    if (rawCookies.length === 0) {
      rawCookies = parseDocumentCookieFallback(
        extracted?.documentCookie || "",
        currentUrl,
      );
    }

    const { cookies } = normalizeCookieBundle(rawCookies);

    let storage: StorageState = { version: 1, origins: [] };
    if (
      extracted?.origin &&
      (extracted.origin.startsWith("http://") ||
        extracted.origin.startsWith("https://"))
    ) {
      const validated = validateStorageState({
        version: 1,
        origins: [
          {
            origin: extracted.origin,
            localStorage: extracted.localStorage ?? [],
            ...(extracted.sessionStorage?.length
              ? { sessionStorage: extracted.sessionStorage }
              : {}),
          },
        ],
      });
      if (validated.state) {
        storage = validated.state;
      }
    }

    return {
      schemaVersion: "1.0",
      sourceEngine: this.engineKind,
      timestampMs: Date.now(),
      currentUrl,
      ...(extracted?.referrer ? { referrer: extracted.referrer } : {}),
      ...(this.#proxyBindingId ? { proxyBindingId: this.#proxyBindingId } : {}),
      historyStack: [{ url: currentUrl, title }],
      viewport: extracted?.viewport ?? {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: "",
      },
      cookies,
      storage,
      ephemeralDomDraft: extracted?.ephemeralDomDraft ?? {
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [],
      },
      taintManifest: [],
    };
  }

  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    this.#assertOpen();
    if (!bundle || bundle.schemaVersion !== "1.0") {
      throw new Error(
        `Unsupported PortableSessionBundle schemaVersion: ${String((bundle as any)?.schemaVersion)}`,
      );
    }

    const parsedUrl = assertNavigationUrl(
      bundle.currentUrl,
      this.#options,
      false,
    );
    const validatedStorage = validateStorageState(bundle.storage);
    if (!validatedStorage.state) {
      throw new Error(
        `Invalid storage state in bundle: ${validatedStorage.errors.join("; ")}`,
      );
    }

    const cdpCookies = sanitizeCookiesForCdp(
      bundle.cookies ?? [],
      parsedUrl.href,
    );
    const { script } = buildStorageInjectorScript(
      validatedStorage.state,
      parsedUrl.href,
    );

    if (cdpCookies.length > 0) {
      try {
        await this.#transport.call(
          "Network.setCookies",
          { cookies: cdpCookies },
          this.#sessionId,
        );
      } catch {
        await this.#transport.call(
          "Storage.setCookies",
          { cookies: cdpCookies },
          this.#sessionId,
        );
      }
    }

    let scriptIdentifier: string | undefined;
    if (script) {
      const reg = await this.#transport.call<{ identifier?: string }>(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: script },
        this.#sessionId,
      );
      if (typeof reg?.identifier === "string" && reg.identifier.length > 0) {
        scriptIdentifier = reg.identifier;
      }
    }

    try {
      await this.navigate(parsedUrl.href, { waitUntil: "load" });
    } finally {
      if (scriptIdentifier) {
        await this.#transport
          .call(
            "Page.removeScriptToEvaluateOnNewDocument",
            { identifier: scriptIdentifier },
            this.#sessionId,
          )
          .catch(() => {});
      }
    }

    const draft = bundle.ephemeralDomDraft;
    if (
      draft &&
      (draft.dirtyInputs?.length > 0 ||
        draft.focusedSelector ||
        draft.scrollPosition?.x ||
        draft.scrollPosition?.y)
    ) {
      const boundedDraft: EphemeralDomDraft = {
        scrollPosition: draft.scrollPosition ?? { x: 0, y: 0 },
        ...(draft.focusedSelector
          ? { focusedSelector: draft.focusedSelector }
          : {}),
        dirtyInputs: (draft.dirtyInputs ?? []).slice(0, MAX_DIRTY_INPUTS),
      };
      await this.#evalRaw(
        `(${replayDomDraftScriptFn.toString()})(${JSON.stringify(boundedDraft)})`,
      );
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unlisten();
    this.#loadWaiters.clear();
    this.#domLoadWaiters.clear();
    this.#context._removePage(this.id);

    if (this.#transport.isOpen) {
      await this.#transport
        .call("Target.closeTarget", { targetId: this.#targetId })
        .catch(() => {});
      await this.#transport
        .call("Target.detachFromTarget", { sessionId: this.#sessionId })
        .catch(() => {});
    }
  }
}

export class RemoteCdpContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind = "remote-cdp";

  readonly #transport: CdpWsTransport;
  readonly #engine: RemoteCdpEngine;
  readonly #browserContextId: string;
  readonly #engineOptions: RemoteCdpOptions;
  readonly #ctxOptions?: CreateContextOptions;
  readonly #pages = new Map<string, RemoteCdpPage>();
  #pageSeq = 0;
  #closed = false;

  constructor(opts: {
    id: string;
    name: string;
    transport: CdpWsTransport;
    engine: RemoteCdpEngine;
    browserContextId: string;
    engineOptions: RemoteCdpOptions;
    ctxOptions?: CreateContextOptions;
  }) {
    this.id = opts.id;
    this.name = opts.name;
    this.#transport = opts.transport;
    this.#engine = opts.engine;
    this.#browserContextId = opts.browserContextId;
    this.#engineOptions = opts.engineOptions;
    this.#ctxOptions = opts.ctxOptions;
  }

  get browserContextId(): string {
    return this.#browserContextId;
  }

  _removePage(pageId: string): void {
    this.#pages.delete(pageId);
  }

  async newPage(url?: string): Promise<RemoteCdpPage> {
    if (this.#closed) {
      throw new Error(`RemoteCdpContext ${this.id} is closed`);
    }
    const { targetId } = await this.#transport.call<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
        browserContextId: this.#browserContextId,
      },
    );
    const { sessionId } = await this.#transport.call<{ sessionId: string }>(
      "Target.attachToTarget",
      {
        targetId,
        flatten: true,
      },
    );

    await this.#transport.call("Page.enable", {}, sessionId);
    await this.#transport.call("Runtime.enable", {}, sessionId);
    await this.#transport.call("Network.enable", {}, sessionId).catch(() => {});

    const viewport = this.#ctxOptions?.viewport ?? this.#engineOptions.viewport;
    if (viewport) {
      await this.#transport
        .call(
          "Emulation.setDeviceMetricsOverride",
          {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
            mobile: false,
          },
          sessionId,
        )
        .catch(() => {});
    }
    const userAgent =
      this.#ctxOptions?.userAgent ?? this.#engineOptions.userAgent;
    if (userAgent) {
      await this.#transport
        .call("Emulation.setUserAgentOverride", { userAgent }, sessionId)
        .catch(() => {});
    }

    this.#pageSeq += 1;
    const pageId = `${this.id}:page-${this.#pageSeq}`;
    const page = new RemoteCdpPage({
      id: pageId,
      transport: this.#transport,
      context: this,
      targetId,
      sessionId,
      engineOptions: this.#engineOptions,
      proxyBindingId: this.#ctxOptions?.proxyBindingId,
    });
    this.#pages.set(pageId, page);

    if (url) {
      try {
        await page.navigate(url);
      } catch (err) {
        await page.close().catch(() => {});
        throw err;
      }
    }
    return page;
  }

  async listPages(): Promise<CairnEnginePage[]> {
    return Array.from(this.#pages.values());
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const target = pageId
      ? this.#pages.get(pageId)
      : this.#pages.values().next().value;
    if (!target) {
      throw new Error(
        `RemoteCdpContext.exportBundle: page not found (${pageId ?? "default"})`,
      );
    }
    return target.dehydrate();
  }

  async importBundle(bundle: PortableSessionBundle): Promise<RemoteCdpPage> {
    const page = await this.newPage();
    try {
      await page.hydrate(bundle);
      return page;
    } catch (err) {
      await page.close().catch(() => {});
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const pages = Array.from(this.#pages.values());
    for (const page of pages) {
      await page.close().catch(() => {});
    }
    this.#pages.clear();
    if (this.#transport.isOpen) {
      await this.#transport
        .call("Target.disposeBrowserContext", {
          browserContextId: this.#browserContextId,
        })
        .catch(() => {});
    }
    this.#engine._removeContext(this.id);
  }
}

export class RemoteCdpEngine implements CairnEngine {
  readonly kind: EngineKind = "remote-cdp";
  readonly displayName: string;
  readonly capabilities: EngineCapabilities = REMOTE_CDP_CAPABILITIES;

  readonly #options: RemoteCdpOptions;
  readonly #contexts = new Map<string, RemoteCdpContext>();
  #transport: CdpWsTransport | null = null;
  #connectPromise: Promise<CdpWsTransport> | null = null;
  #resolvedWsEndpoint: string | null = null;
  #ctxSeq = 0;
  #disposed = false;

  constructor(options: RemoteCdpOptions) {
    if (!options?.wsEndpoint && !options?.httpEndpoint) {
      throw new TypeError(
        "RemoteCdpEngine requires either wsEndpoint or httpEndpoint",
      );
    }
    this.#options = { ...options };
    this.displayName = options.displayName ?? "Remote CDP Engine";

    if (options.wsEndpoint) {
      assertEndpointUrl(options.wsEndpoint, ["ws:", "wss:"], options);
    }
    if (options.httpEndpoint) {
      assertEndpointUrl(options.httpEndpoint, ["http:", "https:"], options);
    }
  }

  get resolvedWsEndpoint(): string | null {
    return this.#resolvedWsEndpoint;
  }

  _removeContext(id: string): void {
    this.#contexts.delete(id);
  }

  async #resolveWsEndpoint(): Promise<string> {
    if (this.#options.wsEndpoint) {
      const valid = assertEndpointUrl(
        this.#options.wsEndpoint,
        ["ws:", "wss:"],
        this.#options,
      );
      return valid.toString();
    }

    const baseHttp = assertEndpointUrl(
      this.#options.httpEndpoint!,
      ["http:", "https:"],
      this.#options,
    );
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const discoverPath = this.#options.autoDiscoverPath ?? "/json/version";
    const discoverUrl = new URL(discoverPath, baseHttp).toString();

    const extractWsUrl = (data: unknown): string | undefined => {
      if (Array.isArray(data)) {
        const first = data[0] as Record<string, unknown> | undefined;
        return typeof first?.webSocketDebuggerUrl === "string"
          ? first.webSocketDebuggerUrl
          : undefined;
      }
      if (data && typeof data === "object") {
        const rec = data as Record<string, unknown>;
        return typeof rec.webSocketDebuggerUrl === "string"
          ? rec.webSocketDebuggerUrl
          : undefined;
      }
      return undefined;
    };

    let payload = await discoverJsonEndpoint(
      discoverUrl,
      timeoutMs,
      this.#options.headers,
    );
    let wsUrl = extractWsUrl(payload);

    if (!wsUrl && discoverPath !== "/json/list") {
      const listUrl = new URL("/json/list", baseHttp).toString();
      payload = await discoverJsonEndpoint(
        listUrl,
        timeoutMs,
        this.#options.headers,
      );
      wsUrl = extractWsUrl(payload);
    }

    if (!wsUrl) {
      throw new Error(
        `Remote CDP discovery at ${discoverUrl} did not return webSocketDebuggerUrl`,
      );
    }

    const validatedWs = assertEndpointUrl(
      wsUrl,
      ["ws:", "wss:"],
      this.#options,
    );
    return validatedWs.toString();
  }

  async #ensureConnected(): Promise<CdpWsTransport> {
    if (this.#disposed) {
      throw new Error("RemoteCdpEngine has been disposed");
    }
    if (this.#transport?.isOpen) {
      return this.#transport;
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }

    this.#connectPromise = (async () => {
      try {
        const wsEndpoint = await this.#resolveWsEndpoint();
        this.#resolvedWsEndpoint = wsEndpoint;
        const ws = new WsLiteClient(wsEndpoint, {
          headers: this.#options.headers,
          connectTimeoutMs: this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        });
        await ws.connect();
        if (this.#disposed) {
          await ws.close().catch(() => ws.terminate());
          throw new Error("RemoteCdpEngine disposed while connecting");
        }
        const transport = new CdpWsTransport(
          ws,
          this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        );
        this.#transport = transport;
        return transport;
      } finally {
        this.#connectPromise = null;
      }
    })();

    return this.#connectPromise;
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<RemoteCdpContext> {
    const transport = await this.#ensureConnected();
    const res = await transport.call<{ browserContextId: string }>(
      "Target.createBrowserContext",
      {},
    );
    const browserContextId = res?.browserContextId;
    if (!browserContextId) {
      throw new Error(
        "Target.createBrowserContext did not return browserContextId",
      );
    }
    this.#ctxSeq += 1;
    const id = `remote-cdp-ctx-${this.#ctxSeq}`;
    const ctx = new RemoteCdpContext({
      id,
      name,
      transport,
      engine: this,
      browserContextId,
      engineOptions: this.#options,
      ctxOptions: opts,
    });
    this.#contexts.set(id, ctx);
    return ctx;
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail?: string;
    estimatedMemoryMb?: number;
  }> {
    if (this.#disposed) {
      return { ok: false, detail: "RemoteCdpEngine is disposed" };
    }
    try {
      const transport = await this.#ensureConnected();
      const version = await transport
        .call<{ product?: string }>("Browser.getVersion", {})
        .catch(async () => {
          await transport.call("Target.getTargets", {});
          return { product: "CDP" };
        });
      return {
        ok: true,
        detail: `Remote CDP ready (${version?.product ?? "CDP"})`,
        estimatedMemoryMb: 180,
      };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const contexts = Array.from(this.#contexts.values());
    for (const ctx of contexts) {
      await ctx.close().catch(() => {});
    }
    this.#contexts.clear();
    if (this.#transport) {
      await this.#transport.close().catch(() => {});
      this.#transport = null;
    }
  }
}
