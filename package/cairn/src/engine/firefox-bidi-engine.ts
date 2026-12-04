import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { normalizeCookieBundle, type CookieRecord } from "../linux/cookies.js";
import {
  validateStorageState,
  type StorageState,
} from "../security/storage-state.js";
import {
  buildStorageInjectorScript,
  replayDomDraftScriptFn,
} from "./chrome-cdp-engine.js";
import { evaluateEscalationSignals } from "./fast-http-engine.js";
import {
  actDomPageFn,
  assertEndpointUrl,
  assertNavigationUrl,
  buildSemanticSnapshotResult,
  extractDomAndStoragePageFn,
  parseDocumentCookieFallback,
  parseTargetRef,
  snapshotDomPageFn,
  type RawDomSnapshotPayload,
} from "./remote-cdp-engine.js";
import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  CreateContextOptions,
  EngineNavigateOpts,
} from "./spi.js";
import type {
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EphemeralDomDraft,
  EscalationSentinelResult,
  FirefoxBiDiOptions,
  PortableSessionBundle,
  SemanticActionCommand,
  SemanticNode,
} from "./types.js";
import { WsLiteClient } from "./ws-lite.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_DIRTY_INPUTS = 200;
const MAX_NETWORK_ENTRIES = 500;
const MAX_STDERR_TAIL_BYTES = 4096;

export const FIREFOX_BIDI_CAPABILITIES: EngineCapabilities = Object.freeze({
  javascript: true,
  screenshots: true,
  webgl: true,
  authInteractive: true,
  softNavigation: true,
  cowFork: false,
  nativeTaint: false,
  zeroCopyDelta: false,
});

/**
 * Module-level process tracker so spawned Firefox / GeckoDriver BiDi processes
 * are guaranteed to be terminated on host `exit` even if `dispose()` is skipped.
 */
const trackedProcesses = new Set<ChildProcess>();
let exitHookRegistered = false;

function registerExitCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const child of trackedProcesses) {
      try {
        if (child.pid && !child.killed) {
          child.kill("SIGKILL");
        }
      } catch {}
    }
    trackedProcesses.clear();
  });
}

function trackProcess(child: ChildProcess): void {
  registerExitCleanupHook();
  trackedProcesses.add(child);
  const cleanup = () => {
    trackedProcesses.delete(child);
  };
  child.once("exit", cleanup);
  child.once("close", cleanup);
}

export function getTrackedBiDiProcessCount(): number {
  return trackedProcesses.size;
}

export class BiDiRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BiDiRpcError";
    this.code = code;
  }
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Decode a W3C WebDriver BiDi `RemoteValue` into a plain JavaScript value.
 */
export function unwrapBiDiRemoteValue(rv: unknown): unknown {
  if (rv === null || rv === undefined) return rv;
  if (typeof rv !== "object") return rv;

  const node = rv as Record<string, unknown>;
  if (typeof node.type !== "string") {
    return rv;
  }

  switch (node.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "string":
    case "boolean":
      return node.value;
    case "number": {
      const v = node.value;
      if (typeof v === "number") return v;
      if (v === "NaN") return Number.NaN;
      if (v === "-0") return -0;
      if (v === "Infinity") return Number.POSITIVE_INFINITY;
      if (v === "-Infinity") return Number.NEGATIVE_INFINITY;
      return Number(v);
    }
    case "bigint":
      return BigInt(String(node.value ?? "0"));
    case "array":
    case "set": {
      const items = Array.isArray(node.value) ? node.value : [];
      return items.map((item) => unwrapBiDiRemoteValue(item));
    }
    case "object":
    case "map": {
      const entries = Array.isArray(node.value) ? node.value : [];
      const out: Record<string, unknown> = {};
      for (const pair of entries) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const rawKey = pair[0];
        const key =
          typeof rawKey === "string"
            ? rawKey
            : String(unwrapBiDiRemoteValue(rawKey) ?? "");
        if (FORBIDDEN_KEYS.has(key)) continue;
        out[key] = unwrapBiDiRemoteValue(pair[1]);
      }
      return out;
    }
    case "date":
      return typeof node.value === "string" ? node.value : String(node.value);
    case "regexp": {
      const rx = (node.value ?? {}) as { pattern?: string; flags?: string };
      return new RegExp(rx.pattern ?? "", rx.flags ?? "");
    }
    case "node":
      return {
        ...(node.sharedId ? { sharedId: node.sharedId } : {}),
        ...(node.value && typeof node.value === "object"
          ? (node.value as Record<string, unknown>)
          : {}),
      };
    default:
      return "value" in node ? node.value : node;
  }
}

/**
 * Encode a plain JSON-serializable JavaScript value into a W3C WebDriver BiDi
 * `LocalValue` argument for `script.callFunction`.
 */
export function wrapBiDiLocalValue(value: unknown): Record<string, unknown> {
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { type: "number", value: "NaN" };
    if (Object.is(value, -0)) return { type: "number", value: "-0" };
    if (value === Number.POSITIVE_INFINITY)
      return { type: "number", value: "Infinity" };
    if (value === Number.NEGATIVE_INFINITY)
      return { type: "number", value: "-Infinity" };
    return { type: "number", value };
  }
  if (typeof value === "bigint") {
    return { type: "bigint", value: value.toString() };
  }
  if (Array.isArray(value)) {
    return {
      type: "array",
      value: value.map((item) => wrapBiDiLocalValue(item)),
    };
  }
  if (typeof value === "object") {
    const entries: Array<[string, Record<string, unknown>]> = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
      entries.push([k, wrapBiDiLocalValue(v)]);
    }
    return { type: "object", value: entries };
  }
  return { type: "string", value: String(value) };
}

const KEY_CODE_MAP: Record<string, string> = {
  Enter: "\uE007",
  Return: "\uE006",
  Tab: "\uE004",
  Escape: "\uE00C",
  Backspace: "\uE003",
  Delete: "\uE017",
  Space: " ",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Home: "\uE011",
  End: "\uE010",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
};

function mapBiDiKeyValue(key: string): string {
  return KEY_CODE_MAP[key] ?? key;
}

function mapBiDiSameSite(raw?: string): "strict" | "lax" | "none" | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "strict" || lower === "lax" || lower === "none") {
    return lower;
  }
  return undefined;
}

function normalizeCookieSameSiteFromBiDi(
  raw?: string,
): "Strict" | "Lax" | "None" | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none") return "None";
  return undefined;
}

interface PendingBiDiRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type BiDiEventListener = (method: string, params: Record<string, any>) => void;

class BiDiWsTransport {
  readonly #ws: WsLiteClient;
  readonly #defaultTimeoutMs: number;
  readonly #pending = new Map<number, PendingBiDiRpc>();
  readonly #listeners = new Set<BiDiEventListener>();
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

        if (msg.type === "error" || msg.error) {
          const errCode = String(
            msg.error?.code ?? msg.error ?? "unknown_error",
          );
          const errMsg = String(
            msg.message ?? msg.error?.message ?? "WebDriver BiDi RPC error",
          );
          pending.reject(new BiDiRpcError(errCode, errMsg));
        } else {
          pending.resolve(msg.result ?? {});
        }
        return;
      }

      if (
        (msg?.type === "event" || msg?.method) &&
        typeof msg?.method === "string"
      ) {
        for (const listener of this.#listeners) {
          try {
            listener(msg.method, msg.params ?? {});
          } catch {}
        }
      }
    });

    ws.on("close", () => {
      this.#rejectAllPending(new Error("Firefox BiDi WebSocket closed"));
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

  onEvent(listener: BiDiEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async call<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.#defaultTimeoutMs,
  ): Promise<T> {
    if (!this.isOpen) {
      throw new Error(`Firefox BiDi transport is closed (calling ${method})`);
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(`BiDi call "${method}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#ws.sendText(JSON.stringify({ id, method, params }));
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
    this.#rejectAllPending(new Error("Firefox BiDi transport closed"));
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

async function createGeckodriverBiDiSession(
  httpBaseUrl: string,
  timeoutMs: number,
): Promise<string> {
  const url = new URL("/session", httpBaseUrl);
  const body = JSON.stringify({
    capabilities: {
      alwaysMatch: {
        webSocketUrl: true,
      },
    },
  });

  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`GeckoDriver /session timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const wsUrl = parsed?.value?.capabilities?.webSocketUrl;
            if (typeof wsUrl === "string" && wsUrl) {
              resolve(wsUrl);
            } else {
              reject(
                new Error(
                  "GeckoDriver /session response did not include webSocketUrl",
                ),
              );
            }
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
    );
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    req.write(body);
    req.end();
  });
}

export class FirefoxBiDiPage implements CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind = "firefox-bidi";
  readonly capabilities: EngineCapabilities = FIREFOX_BIDI_CAPABILITIES;

  readonly #transport: BiDiWsTransport;
  readonly #context: FirefoxBiDiContext;
  readonly #browsingContextId: string;
  readonly #userContextId: string;
  readonly #options: FirefoxBiDiOptions;
  readonly #proxyBindingId?: string;
  readonly #epochHistory = new Map<number, SemanticNode[]>();
  readonly #networkMap = new Map<string, EngineNetworkEntry>();
  readonly #networkOrder: string[] = [];
  readonly #unlisten: () => void;

  #epoch = 0;
  #closed = false;
  #lastUrl = "about:blank";
  #lastTitle = "";
  #lastStatus = 200;

  constructor(opts: {
    id: string;
    transport: BiDiWsTransport;
    context: FirefoxBiDiContext;
    browsingContextId: string;
    userContextId: string;
    engineOptions: FirefoxBiDiOptions;
    proxyBindingId?: string;
  }) {
    this.id = opts.id;
    this.#transport = opts.transport;
    this.#context = opts.context;
    this.#browsingContextId = opts.browsingContextId;
    this.#userContextId = opts.userContextId;
    this.#options = opts.engineOptions;
    this.#proxyBindingId = opts.proxyBindingId;

    this.#unlisten = this.#transport.onEvent((method, params) => {
      this.#handleBiDiEvent(method, params);
    });
  }

  get browsingContextId(): string {
    return this.#browsingContextId;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error(`FirefoxBiDiPage ${this.id} is closed`);
    }
  }

  #handleBiDiEvent(method: string, params: Record<string, any>): void {
    if (params.context && params.context !== this.#browsingContextId) {
      return;
    }

    if (method === "network.beforeRequestSent") {
      const req = params.request ?? {};
      const reqId = String(req.request ?? params.requestId ?? "");
      if (!reqId) return;
      this.#recordNetworkEntry({
        id: reqId,
        method: String(req.method ?? "GET"),
        url: String(req.url ?? ""),
        ...(params.initiator?.type
          ? { type: String(params.initiator.type) }
          : {}),
        finished: false,
      });
      return;
    }

    if (method === "network.responseCompleted") {
      const req = params.request ?? {};
      const res = params.response ?? {};
      const reqId = String(req.request ?? params.requestId ?? "");
      if (!reqId) return;
      const existing = this.#networkMap.get(reqId);
      const status = typeof res.status === "number" ? res.status : undefined;
      const mime =
        typeof res.mimeType === "string" ? res.mimeType : existing?.mime;
      if (params.navigation && status !== undefined) {
        this.#lastStatus = status;
      } else if (
        status !== undefined &&
        String(res.url ?? req.url ?? "") === this.#lastUrl
      ) {
        this.#lastStatus = status;
      }
      this.#recordNetworkEntry({
        id: reqId,
        method: String(req.method ?? existing?.method ?? "GET"),
        url: String(res.url ?? req.url ?? existing?.url ?? ""),
        ...(status !== undefined ? { status } : {}),
        ...(mime ? { mime } : {}),
        ...(typeof res.bytesReceived === "number"
          ? { size: res.bytesReceived }
          : existing?.size !== undefined
            ? { size: existing.size }
            : {}),
        finished: true,
      });
      return;
    }

    if (method === "network.fetchError") {
      const req = params.request ?? {};
      const reqId = String(req.request ?? params.requestId ?? "");
      if (!reqId) return;
      const existing = this.#networkMap.get(reqId);
      this.#recordNetworkEntry({
        id: reqId,
        method: String(req.method ?? existing?.method ?? "GET"),
        url: String(req.url ?? existing?.url ?? ""),
        finished: true,
        error: String(params.errorText ?? "network fetch error"),
      });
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

  async #evalScript<T = unknown>(expression: string): Promise<T> {
    const res = await this.#transport.call<{
      type?: string;
      result?: unknown;
      exceptionDetails?: { text?: string };
    }>("script.evaluate", {
      expression,
      target: { context: this.#browsingContextId },
      awaitPromise: true,
      resultOwnership: "none",
    });
    if (res?.type === "exception") {
      throw new Error(
        res.exceptionDetails?.text || "BiDi script.evaluate exception",
      );
    }
    return unwrapBiDiRemoteValue(res?.result ?? res) as T;
  }

  async #callFunction<T = unknown>(
    fnDeclaration: string,
    args: unknown[] = [],
  ): Promise<T> {
    const res = await this.#transport.call<{
      type?: string;
      result?: unknown;
      exceptionDetails?: { text?: string };
    }>("script.callFunction", {
      functionDeclaration: fnDeclaration,
      arguments: args.map((a) => wrapBiDiLocalValue(a)),
      target: { context: this.#browsingContextId },
      awaitPromise: true,
      resultOwnership: "none",
    });
    if (res?.type === "exception") {
      throw new Error(
        res.exceptionDetails?.text || "BiDi script.callFunction exception",
      );
    }
    return unwrapBiDiRemoteValue(res?.result ?? res) as T;
  }

  async url(): Promise<string> {
    this.#assertOpen();
    try {
      const current = await this.#evalScript<string>("window.location.href");
      if (typeof current === "string" && current) {
        this.#lastUrl = current;
      }
    } catch {}
    return this.#lastUrl;
  }

  async title(): Promise<string> {
    this.#assertOpen();
    try {
      const current = await this.#evalScript<string>("document.title");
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
    const wait =
      opts?.waitUntil === "domcontentloaded" ? "interactive" : "complete";

    this.#lastStatus = 200;
    const navRes = await this.#transport.call<{ url?: string }>(
      "browsingContext.navigate",
      {
        context: this.#browsingContextId,
        url,
        wait,
      },
      timeoutMs,
    );

    this.#epoch += 1;
    const meta = await this.#evalScript<{ url: string; title: string }>(
      "({ url: window.location.href, title: document.title })",
    ).catch(() => ({ url: navRes?.url ?? url, title: "" }));

    this.#lastUrl = meta?.url || navRes?.url || url;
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
    const raw = await this.#callFunction<RawDomSnapshotPayload>(
      snapshotDomPageFn.toString(),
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

    if (cmd.kind === "click") {
      const located = await this.#callFunction<{
        found: boolean;
        x: number;
        y: number;
        url: string;
        detail?: string;
      }>(
        `function(payload) {
          var target = String(payload.cmd.target || "").trim();
          var el = null;
          if (payload.refNum !== undefined && payload.refNum !== null) {
            el = document.querySelector('[data-cairn-ref="' + payload.refNum + '"]');
          }
          if (!el && payload.cssPath) {
            try { el = document.querySelector(payload.cssPath); } catch (_) {}
          }
          if (!el && target) {
            try { el = document.querySelector(target); } catch (_) {}
          }
          if (!el && target) {
            var norm = target.toLowerCase();
            var list = Array.from(document.querySelectorAll("a, button, input, textarea, select, [role]"));
            for (var i = 0; i < list.length; i++) {
              var label = (list[i].getAttribute("aria-label") || list[i].textContent || "").trim().toLowerCase();
              if (label === norm || label.includes(norm)) { el = list[i]; break; }
            }
          }
          if (!el) return { found: false, x: 0, y: 0, url: window.location.href, detail: "Target not found: " + target };
          if (typeof el.scrollIntoView === "function") {
            try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
          }
          var r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { left: 10, top: 10, width: 20, height: 20 };
          return {
            found: true,
            x: Math.round((r.left || 0) + (r.width || 0) / 2),
            y: Math.round((r.top || 0) + (r.height || 0) / 2),
            url: window.location.href
          };
        }`,
        [{ cmd, cssPath, refNum }],
      );

      if (!located?.found) {
        return {
          ok: false,
          engine: this.engineKind,
          url: located?.url || this.#lastUrl,
          epoch: this.#epoch,
          detail: located?.detail ?? `Target not found: ${cmd.target}`,
          elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
      }

      await this.#transport.call("input.performActions", {
        context: this.#browsingContextId,
        actions: [
          {
            type: "pointer",
            id: "mouse",
            parameters: { pointerType: "mouse" },
            actions: [
              { type: "pointerMove", x: located.x, y: located.y },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
          },
        ],
      });

      this.#epoch += 1;
      const currentUrl = await this.url().catch(
        () => located.url || this.#lastUrl,
      );
      return {
        ok: true,
        engine: this.engineKind,
        url: currentUrl,
        epoch: this.#epoch,
        elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }

    if (cmd.kind === "press") {
      const keyStr = String(cmd.key ?? cmd.value ?? "Enter");
      const bidiKey = mapBiDiKeyValue(keyStr);
      await this.#callFunction(actDomPageFn.toString(), [
        { cmd: { ...cmd, kind: "press", key: keyStr }, cssPath, refNum },
      ]).catch(() => {});

      await this.#transport.call("input.performActions", {
        context: this.#browsingContextId,
        actions: [
          {
            type: "key",
            id: "keyboard",
            actions: [
              { type: "keyDown", value: bidiKey },
              { type: "keyUp", value: bidiKey },
            ],
          },
        ],
      });

      this.#epoch += 1;
      const currentUrl = await this.url().catch(() => this.#lastUrl);
      return {
        ok: true,
        engine: this.engineKind,
        url: currentUrl,
        epoch: this.#epoch,
        elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }

    const res = await this.#callFunction<{
      ok: boolean;
      detail?: string;
      url?: string;
    }>(actDomPageFn.toString(), [{ cmd, cssPath, refNum }]);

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
    if (typeof expression === "function") {
      return this.#callFunction<T>(
        expression.toString(),
        arg === undefined ? [] : [arg],
      );
    }
    if (arg === undefined) {
      return this.#evalScript<T>(expression);
    }
    return this.#callFunction<T>(`(${expression})`, [arg]);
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
    const dataRes = await this.#transport
      .call<{ bytes?: { type?: string; value?: string } }>("network.getData", {
        request: id,
        dataType: "response",
      })
      .catch(() => undefined);

    const rawBytes = dataRes?.bytes;
    if (!rawBytes || typeof rawBytes.value !== "string") {
      return {
        id,
        mime: entry?.mime,
        status: entry?.status,
        bytes: 0,
        truncated: false,
      };
    }

    let buf =
      rawBytes.type === "base64"
        ? Buffer.from(rawBytes.value, "base64")
        : Buffer.from(rawBytes.value, "utf8");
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
    const raw = await this.#callFunction<RawDomSnapshotPayload>(
      snapshotDomPageFn.toString(),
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
        : "firefox-bidi",
    };
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    this.#assertOpen();
    const extracted = await this.#callFunction<
      ReturnType<typeof extractDomAndStoragePageFn>
    >(extractDomAndStoragePageFn.toString());

    const currentUrl = extracted?.url || this.#lastUrl;
    const title = extracted?.title || this.#lastTitle;

    let rawCookies: CookieRecord[] = [];
    try {
      const res = await this.#transport
        .call<{ cookies?: any[] }>("storage.getCookies", {
          partition: { type: "context", context: this.#browsingContextId },
        })
        .catch(() =>
          this.#transport.call<{ cookies?: any[] }>("storage.getCookies", {
            partition: {
              type: "storageKey",
              userContext: this.#userContextId,
            },
          }),
        );

      if (Array.isArray(res?.cookies)) {
        rawCookies = res.cookies.map((c) => {
          const valObj = c?.value;
          const val =
            typeof valObj === "string"
              ? valObj
              : valObj?.type === "base64"
                ? Buffer.from(String(valObj.value ?? ""), "base64").toString(
                    "utf8",
                  )
                : String(valObj?.value ?? "");
          const expiry =
            typeof c?.expiry === "number"
              ? c.expiry
              : typeof c?.expires === "number"
                ? c.expires
                : undefined;
          const isSecure = c?.secure === true;
          const rawSameSite = normalizeCookieSameSiteFromBiDi(c?.sameSite);
          const sameSite =
            rawSameSite === "None" && !isSecure ? undefined : rawSameSite;
          return {
            name: String(c?.name ?? ""),
            value: val,
            domain: String(c?.domain ?? ""),
            path: String(c?.path ?? "/"),
            ...(isSecure ? { secure: true } : {}),
            ...(c?.httpOnly === true ? { httpOnly: true } : {}),
            ...(sameSite ? { sameSite } : {}),
            ...(expiry !== undefined && expiry > 0 ? { expires: expiry } : {}),
          };
        });
      }
    } catch {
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

    const { cookies: normalizedCookies } = normalizeCookieBundle(
      bundle.cookies ?? [],
    );
    const isHttpsTarget = parsedUrl.protocol === "https:";
    for (const cookie of normalizedCookies) {
      if (cookie.secure === true && !isHttpsTarget) continue;
      const sameSite = mapBiDiSameSite(cookie.sameSite);
      const bidiCookie: Record<string, unknown> = {
        name: cookie.name,
        value: { type: "string", value: cookie.value },
        domain: cookie.domain.trim() || parsedUrl.hostname,
        path: cookie.path || "/",
        ...(cookie.secure === true ? { secure: true } : {}),
        ...(cookie.httpOnly === true ? { httpOnly: true } : {}),
        ...(sameSite ? { sameSite } : {}),
        ...(typeof cookie.expires === "number" &&
        Number.isFinite(cookie.expires) &&
        cookie.expires > 0
          ? { expiry: Math.floor(cookie.expires) }
          : {}),
      };
      try {
        await this.#transport.call("storage.setCookie", {
          cookie: bidiCookie,
          partition: {
            type: "storageKey",
            userContext: this.#userContextId,
          },
        });
      } catch {
        try {
          await this.#transport.call("storage.setCookie", {
            cookie: bidiCookie,
            partition: { type: "context", context: this.#browsingContextId },
          });
        } catch {
          await this.#transport.call("storage.setCookie", {
            cookie: bidiCookie,
            partition: {
              type: "storageKey",
              userContext: this.#userContextId,
              ...(parsedUrl.origin && parsedUrl.origin !== "null"
                ? { sourceOrigin: parsedUrl.origin }
                : {}),
            },
          });
        }
      }
    }

    const { script } = buildStorageInjectorScript(
      validatedStorage.state,
      parsedUrl.href,
    );

    let preloadScriptId: string | undefined;
    if (script) {
      const reg = await this.#transport.call<{ script?: string }>(
        "script.addPreloadScript",
        {
          functionDeclaration: `() => {\n${script}\n}`,
          contexts: [this.#browsingContextId],
        },
      );
      if (typeof reg?.script === "string" && reg.script.length > 0) {
        preloadScriptId = reg.script;
      }
    }

    try {
      await this.navigate(parsedUrl.href, { waitUntil: "load" });
    } finally {
      if (preloadScriptId) {
        await this.#transport
          .call("script.removePreloadScript", { script: preloadScriptId })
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
      await this.#callFunction(replayDomDraftScriptFn.toString(), [
        boundedDraft,
      ]);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unlisten();
    this.#context._removePage(this.id);
    if (this.#transport.isOpen) {
      await this.#transport
        .call("browsingContext.close", { context: this.#browsingContextId })
        .catch(() => {});
    }
  }
}

export class FirefoxBiDiContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind = "firefox-bidi";

  readonly #transport: BiDiWsTransport;
  readonly #engine: FirefoxBiDiEngine;
  readonly #userContextId: string;
  readonly #engineOptions: FirefoxBiDiOptions;
  readonly #ctxOptions?: CreateContextOptions;
  readonly #pages = new Map<string, FirefoxBiDiPage>();
  #pageSeq = 0;
  #closed = false;

  constructor(opts: {
    id: string;
    name: string;
    transport: BiDiWsTransport;
    engine: FirefoxBiDiEngine;
    userContextId: string;
    engineOptions: FirefoxBiDiOptions;
    ctxOptions?: CreateContextOptions;
  }) {
    this.id = opts.id;
    this.name = opts.name;
    this.#transport = opts.transport;
    this.#engine = opts.engine;
    this.#userContextId = opts.userContextId;
    this.#engineOptions = opts.engineOptions;
    this.#ctxOptions = opts.ctxOptions;
  }

  get userContextId(): string {
    return this.#userContextId;
  }

  _removePage(pageId: string): void {
    this.#pages.delete(pageId);
  }

  async newPage(url?: string): Promise<FirefoxBiDiPage> {
    if (this.#closed) {
      throw new Error(`FirefoxBiDiContext ${this.id} is closed`);
    }

    const res = await this.#transport.call<{ context: string }>(
      "browsingContext.create",
      {
        type: "tab",
        userContext: this.#userContextId,
      },
    );
    const browsingContextId = res?.context;
    if (!browsingContextId) {
      throw new Error("browsingContext.create did not return context id");
    }

    const viewport = this.#ctxOptions?.viewport ?? this.#engineOptions.viewport;
    if (viewport) {
      await this.#transport
        .call("browsingContext.setViewport", {
          context: browsingContextId,
          viewport: {
            width: viewport.width,
            height: viewport.height,
          },
          ...(viewport.deviceScaleFactor !== undefined
            ? { devicePixelRatio: viewport.deviceScaleFactor }
            : {}),
        })
        .catch(() => {});
    }

    this.#pageSeq += 1;
    const pageId = `${this.id}:page-${this.#pageSeq}`;
    const page = new FirefoxBiDiPage({
      id: pageId,
      transport: this.#transport,
      context: this,
      browsingContextId,
      userContextId: this.#userContextId,
      engineOptions: this.#engineOptions,
      proxyBindingId:
        this.#ctxOptions?.proxyBindingId ?? this.#engineOptions.proxyBindingId,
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
        `FirefoxBiDiContext.exportBundle: page not found (${pageId ?? "default"})`,
      );
    }
    return target.dehydrate();
  }

  async importBundle(bundle: PortableSessionBundle): Promise<FirefoxBiDiPage> {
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
        .call("browser.removeUserContext", {
          userContext: this.#userContextId,
        })
        .catch(() => {});
    }
    this.#engine._removeContext(this.id);
  }
}

export class FirefoxBiDiEngine implements CairnEngine {
  readonly kind: EngineKind = "firefox-bidi";
  readonly displayName: string;
  readonly capabilities: EngineCapabilities = FIREFOX_BIDI_CAPABILITIES;

  readonly #options: FirefoxBiDiOptions;
  readonly #contexts = new Map<string, FirefoxBiDiContext>();
  #transport: BiDiWsTransport | null = null;
  #connectPromise: Promise<BiDiWsTransport> | null = null;
  #spawnedChild: ChildProcess | null = null;
  #tempProfileDir: string | null = null;
  #resolvedWsEndpoint: string | null = null;
  #ctxSeq = 0;
  #disposed = false;

  constructor(options: FirefoxBiDiOptions) {
    if (!options?.wsEndpoint && !options?.command && !options?.binaryPath) {
      throw new TypeError(
        "FirefoxBiDiEngine requires wsEndpoint, command, or binaryPath",
      );
    }
    this.#options = { ...options };
    this.displayName = options.displayName ?? "Firefox WebDriver BiDi Engine";

    if (options.wsEndpoint) {
      assertEndpointUrl(options.wsEndpoint, ["ws:", "wss:"], options);
    }
  }

  get resolvedWsEndpoint(): string | null {
    return this.#resolvedWsEndpoint;
  }

  get spawnedPid(): number | undefined {
    return this.#spawnedChild?.pid;
  }

  _removeContext(id: string): void {
    this.#contexts.delete(id);
  }

  async #spawnBiDiProcess(): Promise<string> {
    const cmd = this.#options.command ?? this.#options.binaryPath!;
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const baseName = basename(cmd).toLowerCase();
    let args = [...(this.#options.args ?? [])];

    if (!this.#options.command && baseName.includes("firefox")) {
      const hasHeadless = args.some(
        (a) => a === "--headless" || a === "-headless",
      );
      const hasRemoteDebugPort = args.some((a) =>
        a.startsWith("--remote-debugging-port"),
      );
      const hasNoRemote = args.some(
        (a) => a === "--no-remote" || a === "-no-remote",
      );
      const hasProfile = args.some(
        (a) => a === "-profile" || a === "--profile",
      );
      const prefixArgs: string[] = [];
      if (this.#options.headless !== false && !hasHeadless) {
        prefixArgs.push("--headless");
      }
      if (!hasRemoteDebugPort) {
        prefixArgs.push("--remote-debugging-port=0");
      }
      if (!hasNoRemote) {
        prefixArgs.push("--no-remote");
      }
      if (!hasProfile) {
        this.#tempProfileDir = await mkdtemp(
          join(tmpdir(), "cairn-bidi-profile-"),
        );
        prefixArgs.push("-profile", this.#tempProfileDir);
      }
      args = [...prefixArgs, ...args];
    } else if (
      !this.#options.command &&
      baseName.includes("geckodriver") &&
      args.length === 0
    ) {
      args = ["--port", "0"];
    }

    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    this.#spawnedChild = child;
    trackProcess(child);

    let stderrTail = "";
    let outputBuf = "";
    const appendOutput = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString("utf8");
      outputBuf += text;
      if (isStderr) {
        stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL_BYTES);
      }
    };

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const onStdout = (chunk: Buffer) => {
        appendOutput(chunk, false);
        checkOutput();
      };
      const onStderr = (chunk: Buffer) => {
        appendOutput(chunk, true);
        checkOutput();
      };
      const onError = (err: Error) => {
        void fail(err instanceof Error ? err : new Error(String(err)));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        void fail(
          new Error(
            `Firefox BiDi process exited before ready (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
          ),
        );
      };
      const detachListeners = () => {
        child.stdout?.off("data", onStdout);
        child.stderr?.off("data", onStderr);
        child.off("error", onError);
        child.off("exit", onExit);
        outputBuf = "";
      };

      const fail = async (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachListeners();
        await this.#killSpawnedProcess().catch(() => {});
        reject(err);
      };

      const timer = setTimeout(() => {
        void fail(
          new Error(
            `Firefox BiDi process startup timed out after ${timeoutMs}ms${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      const checkOutput = () => {
        if (settled) return;
        const wsMatch = /(?:ws|wss):\/\/[^\s"'<>]+/i.exec(outputBuf);
        if (wsMatch) {
          settled = true;
          clearTimeout(timer);
          let matchedUrl = wsMatch[0];
          try {
            const parsed = new URL(matchedUrl);
            if (
              (parsed.pathname === "" || parsed.pathname === "/") &&
              /WebDriver BiDi listening on/i.test(outputBuf)
            ) {
              parsed.pathname = "/session";
              matchedUrl = parsed.toString();
            }
          } catch {}
          detachListeners();
          resolve(matchedUrl);
          return;
        }
        const geckoMatch = /Listening on\s+(?:https?:\/\/)?([^\s:]+:\d+)/i.exec(
          outputBuf,
        );
        if (geckoMatch) {
          settled = true;
          clearTimeout(timer);
          const hostPort = geckoMatch[1];
          detachListeners();
          createGeckodriverBiDiSession(`http://${hostPort}`, timeoutMs)
            .then(resolve)
            .catch((err) => {
              void this.#killSpawnedProcess().catch(() => {});
              reject(err);
            });
        }
      };

      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);
      child.once("error", onError);
      child.once("exit", onExit);
    });
  }

  async #killSpawnedProcess(): Promise<void> {
    const child = this.#spawnedChild;
    this.#spawnedChild = null;
    if (child) {
      trackedProcesses.delete(child);
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(killTimer);
            resolve();
          };
          child.once("exit", finish);
          try {
            child.kill("SIGTERM");
          } catch {
            finish();
            return;
          }
          const killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
              }
            } catch {}
            finish();
          }, 1500);
          killTimer.unref?.();
        });
      }
    }
    if (this.#tempProfileDir) {
      const dir = this.#tempProfileDir;
      this.#tempProfileDir = null;
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 100,
      }).catch(() => {});
    }
  }

  async #ensureConnected(): Promise<BiDiWsTransport> {
    if (this.#disposed) {
      throw new Error("FirefoxBiDiEngine has been disposed");
    }
    if (this.#transport?.isOpen) {
      return this.#transport;
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }

    this.#connectPromise = (async () => {
      try {
        const wsEndpoint = this.#options.wsEndpoint
          ? assertEndpointUrl(
              this.#options.wsEndpoint,
              ["ws:", "wss:"],
              this.#options,
            ).toString()
          : await this.#spawnBiDiProcess();

        assertEndpointUrl(wsEndpoint, ["ws:", "wss:"], this.#options);
        this.#resolvedWsEndpoint = wsEndpoint;

        const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const ws = new WsLiteClient(wsEndpoint, {
          connectTimeoutMs: timeoutMs,
        });
        await ws.connect();
        if (this.#disposed) {
          await ws.close().catch(() => ws.terminate());
          throw new Error("FirefoxBiDiEngine disposed while connecting");
        }

        const transport = new BiDiWsTransport(ws, timeoutMs);
        await transport
          .call("session.new", { capabilities: {} })
          .catch((err) => {
            if (
              err instanceof BiDiRpcError &&
              err.code.toLowerCase().includes("session")
            ) {
              return {};
            }
            throw err;
          });

        await transport
          .call("session.subscribe", {
            events: [
              "network.beforeRequestSent",
              "network.responseCompleted",
              "network.fetchError",
              "browsingContext.load",
              "browsingContext.domContentLoaded",
            ],
          })
          .catch(() => {});

        await transport
          .call("network.addDataCollector", {
            dataTypes: ["response"],
            maxEncodedDataSize: 4 * 1024 * 1024,
          })
          .catch(() => {});

        this.#transport = transport;
        return transport;
      } catch (err) {
        await this.#killSpawnedProcess().catch(() => {});
        throw err;
      } finally {
        this.#connectPromise = null;
      }
    })();

    return this.#connectPromise;
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<FirefoxBiDiContext> {
    const transport = await this.#ensureConnected();
    const res = await transport.call<{ userContext?: string }>(
      "browser.createUserContext",
      {},
    );
    const userContextId = res?.userContext;
    if (!userContextId) {
      throw new Error(
        "browser.createUserContext did not return userContext id",
      );
    }
    this.#ctxSeq += 1;
    const id = `firefox-bidi-ctx-${this.#ctxSeq}`;
    const ctx = new FirefoxBiDiContext({
      id,
      name,
      transport,
      engine: this,
      userContextId,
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
      return { ok: false, detail: "FirefoxBiDiEngine is disposed" };
    }
    try {
      const transport = await this.#ensureConnected();
      const status = await transport
        .call<{ ready?: boolean; message?: string }>("session.status", {})
        .catch(() => ({ ready: true, message: "BiDi session active" }));
      return {
        ok: transport.isOpen,
        detail: status?.message ?? "Firefox BiDi session ready",
        estimatedMemoryMb: 210,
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
      if (this.#transport.isOpen) {
        await this.#transport.call("session.end", {}, 1_500).catch(() => {});
      }
      await this.#transport.close().catch(() => {});
      this.#transport = null;
    }
    await this.#killSpawnedProcess();
  }
}
