import { normalizeCookieBundle, type CookieRecord } from "../linux/cookies.js";
import {
  validateStorageState,
  type StorageItem,
  type StorageState,
} from "../security/storage-state.js";
import { evaluateEscalationSignals } from "./fast-http-engine.js";
import type { CairnEngineContext, CairnEnginePage } from "./spi.js";
import type {
  DirtyInputDraft,
  EngineActionOutcome,
  EngineKind,
  EngineNetworkEntry,
  EphemeralDomDraft,
  EscalationSentinelResult,
  PortableSessionBundle,
  SemanticNode,
} from "./types.js";
import type { WsLiteClient } from "./ws-lite.js";

export const MAX_DIRTY_INPUTS = 200;
export const MAX_NETWORK_ENTRIES = 500;

export interface ExtractedDomAndStorage {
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
}

/**
 * Self-contained browser-side `PortableSessionBundle` state extractor shared
 * across Chrome CDP, Remote CDP, and Firefox BiDi engines.
 */
export function extractDomAndStoragePageFn(): ExtractedDomAndStorage {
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

    const pushDraft = (
      inputType: DirtyInputDraft["inputType"],
      value: DirtyInputDraft["value"],
      role: string | undefined,
      sensitive = false,
    ): void => {
      const label = labelFor(el);
      dirtyInputs.push({
        stableAnchor: {
          ...(el.id ? { id: el.id } : {}),
          ...(nameAttr ? { name: nameAttr } : {}),
          ...(role ? { role } : {}),
          ...(label ? { labelText: label } : {}),
          cssPath: cssPathFor(el),
        },
        inputType,
        value,
        ...(sensitive ? { isSensitive: true } : {}),
      });
    };

    if (el.getAttribute("contenteditable") === "true") {
      const text = el.textContent || "";
      if (text.length > 0) {
        pushDraft(
          "contenteditable",
          text,
          el.getAttribute("role") || undefined,
          isSensitive,
        );
      }
      continue;
    }

    if (tag === "input" && (typeAttr === "checkbox" || typeAttr === "radio")) {
      const inp = el as HTMLInputElement;
      if (inp.checked !== inp.defaultChecked || inp.checked) {
        pushDraft(typeAttr, inp.checked, typeAttr);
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
        pushDraft("select", value, "combobox");
      }
      continue;
    }

    if (tag === "input" || tag === "textarea") {
      const inp = el as HTMLInputElement | HTMLTextAreaElement;
      if (inp.value !== inp.defaultValue || inp.value.length > 0) {
        pushDraft(
          "text",
          inp.value,
          tag === "textarea" ? "textbox" : typeAttr,
          isSensitive,
        );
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

/**
 * Parse a `document.cookie` string into minimal `CookieRecord[]` fallback
 * entries scoped to `url`'s hostname.
 */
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

/**
 * Parse a Cairn semantic target ref (`[ref=@12]`, `ref=12`, `@e12`, `e12`, `12`).
 */
export function parseTargetRef(target: string): number | undefined {
  const m = /^(?:\[ref=@?(\d+)\]|ref=@?(\d+)|@e(\d+)|e(\d+)|(\d+))$/i.exec(
    target.trim(),
  );
  if (!m) return undefined;
  const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
  return raw ? Number(raw) : undefined;
}

export function resolveTargetCssPath(
  target: string,
  epoch: number,
  epochHistory: ReadonlyMap<number, SemanticNode[]>,
): { refNum: number | undefined; cssPath: string | undefined } {
  const refNum = parseTargetRef(target);
  const cssPath =
    refNum !== undefined
      ? epochHistory.get(epoch)?.find((n) => n.ref === refNum)?.cssPath
      : undefined;
  return { refNum, cssPath };
}

export function buildActionOutcome(
  engine: EngineKind,
  ok: boolean,
  url: string,
  epoch: number,
  startedAt: number,
  detail?: string,
): EngineActionOutcome {
  return {
    ok,
    engine,
    url,
    epoch,
    ...(detail !== undefined ? { detail } : {}),
    elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}

export function buildEscalationOutcome(
  url: string,
  status: number,
  cleanText: string,
  fallbackTarget: EngineKind,
): EscalationSentinelResult {
  const result = evaluateEscalationSignals({ url, status, html: cleanText });
  return {
    ...result,
    recommendedTarget: result.shouldEscalate
      ? result.recommendedTarget
      : fallbackTarget,
  };
}

export async function readFirstNonEmptyCookies(
  attempts: readonly (() => Promise<unknown[] | undefined>)[],
): Promise<unknown[]> {
  for (const attempt of attempts) {
    try {
      const cookies = await attempt();
      if (Array.isArray(cookies) && cookies.length > 0) {
        return cookies;
      }
    } catch {}
  }
  return [];
}

export function assemblePortableSessionBundle(opts: {
  sourceEngine: EngineKind;
  currentUrl: string;
  title: string;
  rawCookies: unknown[];
  extracted?: Partial<ExtractedDomAndStorage>;
  proxyBindingId?: string;
}): PortableSessionBundle {
  const {
    sourceEngine,
    currentUrl,
    title,
    rawCookies,
    extracted,
    proxyBindingId,
  } = opts;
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
    sourceEngine,
    timestampMs: Date.now(),
    currentUrl,
    ...(extracted?.referrer ? { referrer: extracted.referrer } : {}),
    ...(proxyBindingId ? { proxyBindingId } : {}),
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

export function validateHydrationBundle(
  bundle: PortableSessionBundle,
  validateUrl: (rawUrl: string) => URL,
): { parsedUrl: URL; storageState: StorageState } {
  if (!bundle || bundle.schemaVersion !== "1.0") {
    throw new Error(
      `Unsupported PortableSessionBundle schemaVersion: ${String((bundle as any)?.schemaVersion)}`,
    );
  }
  const parsedUrl = validateUrl(bundle.currentUrl);
  const validatedStorage = validateStorageState(bundle.storage);
  if (!validatedStorage.state) {
    throw new Error(
      `Invalid storage state in bundle: ${validatedStorage.errors.join("; ")}`,
    );
  }
  return { parsedUrl, storageState: validatedStorage.state };
}

export function toBoundedDomDraft(
  draft: EphemeralDomDraft | undefined,
): EphemeralDomDraft | undefined {
  if (
    !draft ||
    !(
      draft.dirtyInputs?.length > 0 ||
      draft.focusedSelector ||
      draft.scrollPosition?.x ||
      draft.scrollPosition?.y
    )
  ) {
    return undefined;
  }
  return {
    scrollPosition: draft.scrollPosition ?? { x: 0, y: 0 },
    ...(draft.focusedSelector
      ? { focusedSelector: draft.focusedSelector }
      : {}),
    dirtyInputs: (draft.dirtyInputs ?? []).slice(0, MAX_DIRTY_INPUTS),
  };
}

export async function injectCdpCookiesAndPreJs(opts: {
  cdpCall: (method: string, params: Record<string, unknown>) => Promise<any>;
  cdpCookies: readonly Record<string, unknown>[];
  preJsScript: string;
  navigateFn: () => Promise<unknown>;
}): Promise<void> {
  const { cdpCall, cdpCookies, preJsScript, navigateFn } = opts;
  if (cdpCookies.length > 0) {
    try {
      await cdpCall("Network.setCookies", { cookies: cdpCookies });
    } catch {
      await cdpCall("Storage.setCookies", { cookies: cdpCookies });
    }
  }
  let scriptIdentifier: string | undefined;
  if (preJsScript) {
    const reg = await cdpCall("Page.addScriptToEvaluateOnNewDocument", {
      source: preJsScript,
    });
    if (typeof reg?.identifier === "string" && reg.identifier.length > 0) {
      scriptIdentifier = reg.identifier;
    }
  }
  try {
    await navigateFn();
  } finally {
    if (scriptIdentifier) {
      await cdpCall("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: scriptIdentifier,
      }).catch(() => {});
    }
  }
}

export class BoundedNetworkLog {
  readonly #map = new Map<string, EngineNetworkEntry>();
  readonly #order: string[] = [];
  readonly #maxEntries: number;

  constructor(maxEntries = MAX_NETWORK_ENTRIES) {
    this.#maxEntries = maxEntries;
  }

  get(id: string): EngineNetworkEntry | undefined {
    return this.#map.get(id);
  }

  record(entry: EngineNetworkEntry): void {
    if (!this.#map.has(entry.id)) {
      this.#order.push(entry.id);
      while (this.#order.length > this.#maxEntries) {
        const oldest = this.#order.shift();
        if (oldest) this.#map.delete(oldest);
      }
    }
    this.#map.set(entry.id, entry);
  }

  list(limit = 100): { entries: EngineNetworkEntry[] } {
    const safeLimit = Math.max(1, limit);
    const ids = this.#order.slice(-safeLimit);
    const entries: EngineNetworkEntry[] = [];
    for (const id of ids) {
      const item = this.#map.get(id);
      if (item) entries.push({ ...item });
    }
    return { entries };
  }
}

export function formatResponseBodyResult(
  id: string,
  rawValue: string,
  isBase64: boolean,
  entry: EngineNetworkEntry | undefined,
  maxBytes?: number,
): {
  id: string;
  mime?: string;
  status?: number;
  body: string;
  text: string;
  json?: unknown;
  bytes: number;
  truncated: boolean;
} {
  let buf = isBase64
    ? Buffer.from(rawValue, "base64")
    : Buffer.from(rawValue, "utf8");
  const totalBytes = buf.length;
  let truncated = false;
  if (maxBytes !== undefined && maxBytes >= 0 && buf.length > maxBytes) {
    buf = buf.subarray(0, maxBytes);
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

export async function exportContextBundle<T extends CairnEnginePage>(
  pages: ReadonlyMap<string, T>,
  contextLabel: string,
  pageId?: string,
): Promise<PortableSessionBundle> {
  const target = pageId ? pages.get(pageId) : pages.values().next().value;
  if (!target) {
    throw new Error(
      `${contextLabel}.exportBundle: page not found (${pageId ?? "default"})`,
    );
  }
  return target.dehydrate();
}

export async function importContextBundle<T extends CairnEnginePage>(
  context: Pick<CairnEngineContext, "newPage">,
  bundle: PortableSessionBundle,
): Promise<T> {
  const page = (await context.newPage()) as T;
  try {
    await page.hydrate(bundle);
    return page;
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }
}

export async function navigateNewPageOrClose(
  page: CairnEnginePage,
  url: string | undefined,
): Promise<void> {
  if (!url) return;
  try {
    await page.navigate(url);
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type RpcEventListener = (
  method: string,
  params: Record<string, any>,
) => void;

export interface JsonRpcWsTransportConfig {
  label: string;
  callLabel: string;
  parseError: (msg: Record<string, any>) => Error | null;
  extractEventKey?: (msg: Record<string, any>) => string | null;
}

export class JsonRpcWsTransport {
  readonly #ws: WsLiteClient;
  readonly #defaultTimeoutMs: number;
  readonly #config: JsonRpcWsTransportConfig;
  readonly #pending = new Map<number, PendingRpc>();
  readonly #listeners = new Map<string, Set<RpcEventListener>>();
  #nextId = 1;
  #closed = false;

  constructor(
    ws: WsLiteClient,
    defaultTimeoutMs: number,
    config: JsonRpcWsTransportConfig,
  ) {
    this.#ws = ws;
    this.#defaultTimeoutMs = defaultTimeoutMs;
    this.#config = config;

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
        const rpcError = this.#config.parseError(msg);
        if (rpcError) {
          pending.reject(rpcError);
        } else {
          pending.resolve(msg.result ?? {});
        }
        return;
      }
      const eventKey = this.#config.extractEventKey?.(msg);
      if (eventKey) {
        const listeners = this.#listeners.get(eventKey);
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
      this.#rejectAllPending(
        new Error(`${this.#config.label} WebSocket closed`),
      );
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

  onKeyedEvent(key: string, listener: RpcEventListener): () => void {
    let set = this.#listeners.get(key);
    if (!set) {
      set = new Set();
      this.#listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.#listeners.delete(key);
      }
    };
  }

  async request<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.#defaultTimeoutMs,
    extraFields?: Record<string, unknown>,
  ): Promise<T> {
    if (!this.isOpen) {
      throw new Error(
        `${this.#config.label} transport is closed (calling ${method})`,
      );
    }
    const id = this.#nextId++;
    const payload: Record<string, unknown> = {
      id,
      method,
      params,
      ...extraFields,
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(
            `${this.#config.callLabel} call "${method}" timed out after ${timeoutMs}ms`,
          ),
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
    this.#rejectAllPending(new Error(`${this.#config.label} transport closed`));
    this.#listeners.clear();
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

export async function disposeEngineContexts<
  TTransport extends { close(): Promise<void> },
>(
  contexts: Map<string, CairnEngineContext>,
  transport: TTransport | null,
  beforeTransportClose?: (t: TTransport) => Promise<void>,
): Promise<void> {
  const list = Array.from(contexts.values());
  for (const ctx of list) {
    await ctx.close().catch(() => {});
  }
  contexts.clear();
  if (transport) {
    if (beforeTransportClose) {
      await beforeTransportClose(transport).catch(() => {});
    }
    await transport.close().catch(() => {});
  }
}
