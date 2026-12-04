import { spawn, type ChildProcess } from "node:child_process";
import { unlink } from "node:fs/promises";
import net from "node:net";
import type { Readable, Writable } from "node:stream";
import { CAIRN_VERSION } from "../version.js";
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
  EscalationSentinelResult,
  ExternalProcOptions,
  ExternalProcTransport,
  PortableSessionBundle,
  SemanticActionCommand,
} from "./types.js";

export const EXTERNAL_PROC_PROTOCOL = "cairn-ext-v1";
export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESTARTS = 2;

export const EXTERNAL_PROC_CAPABILITIES: EngineCapabilities = Object.freeze({
  javascript: true,
  screenshots: true,
  webgl: false,
  authInteractive: true,
  softNavigation: true,
  cowFork: false,
  nativeTaint: false,
  zeroCopyDelta: false,
  layout2d: false,
  quiescence: true,
  processIsolated: true,
});

const MAX_STDERR_TAIL_BYTES = 4096;

/**
 * Module-level PID tracker so spawned external-engine child processes are
 * guaranteed to be cleaned up on host `exit` even if `dispose()` was skipped.
 */
const trackedChildren = new Set<ChildProcess>();
let exitHookRegistered = false;

function registerExitCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const child of trackedChildren) {
      try {
        if (child.pid && !child.killed) {
          child.kill("SIGKILL");
        }
      } catch {
        // Best-effort cleanup on host exit.
      }
    }
    trackedChildren.clear();
  });
}

function trackChild(child: ChildProcess): void {
  registerExitCleanupHook();
  trackedChildren.add(child);
  const cleanup = () => {
    trackedChildren.delete(child);
  };
  child.once("exit", cleanup);
  child.once("close", cleanup);
}

function buildIsolatedEnv(
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",
    NODE_ENV: process.env.NODE_ENV ?? "production",
    CAIRN_EXT_PROTOCOL: EXTERNAL_PROC_PROTOCOL,
  };
  if (process.env.TMPDIR) {
    env.TMPDIR = process.env.TMPDIR;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }
  }
  return env;
}

export class ExternalProcRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ExternalProcRpcError";
    this.code = code;
  }
}

function isMethodNotFoundError(error: unknown): boolean {
  if (error instanceof ExternalProcRpcError) {
    return error.code === "METHOD_NOT_FOUND" || error.code === "-32601";
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    return code === "METHOD_NOT_FOUND" || code === "-32601";
  }
  return false;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface NdjsonResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

/**
 * Single live NDJSON v1 (`cairn-ext-v1`) transport session over either
 * child-process `stdio` or a `unix` domain socket.
 */
class NdjsonTransportSession {
  readonly child?: ChildProcess;
  readonly socket?: net.Socket;
  readonly readable: Readable;
  readonly writable: Writable;
  readonly maxLineBytes: number;
  readonly defaultRpcTimeoutMs: number;
  readonly onUnexpectedClose: (reason: string) => void;

  #nextId = 1;
  #pending = new Map<number, PendingRpc>();
  #chunks: Buffer[] = [];
  #bufferedBytes = 0;
  #stderrTail = "";
  #closed = false;
  #intentionalClose = false;

  constructor(opts: {
    child?: ChildProcess;
    socket?: net.Socket;
    readable: Readable;
    writable: Writable;
    maxLineBytes: number;
    defaultRpcTimeoutMs: number;
    onUnexpectedClose: (reason: string) => void;
  }) {
    this.child = opts.child;
    this.socket = opts.socket;
    this.readable = opts.readable;
    this.writable = opts.writable;
    this.maxLineBytes = opts.maxLineBytes;
    this.defaultRpcTimeoutMs = opts.defaultRpcTimeoutMs;
    this.onUnexpectedClose = opts.onUnexpectedClose;

    if (this.child?.stderr) {
      this.child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        this.#stderrTail += text;
        if (this.#stderrTail.length > MAX_STDERR_TAIL_BYTES) {
          this.#stderrTail = this.#stderrTail.slice(-MAX_STDERR_TAIL_BYTES);
        }
      });
    }

    this.readable.on("data", (chunk: Buffer) => {
      this.#onData(chunk);
    });

    this.readable.on("error", (err) => {
      this.#handleDisconnect("TRANSPORT_ERROR", err.message);
    });

    this.readable.on("close", () => {
      this.#handleDisconnect(
        "TRANSPORT_CLOSED",
        "External engine stream closed",
      );
    });

    this.writable.on("error", (err) => {
      this.#handleDisconnect("TRANSPORT_ERROR", err.message);
    });

    if (this.socket) {
      this.socket.on("error", (err) => {
        this.#handleDisconnect("SOCKET_ERROR", err.message);
      });
      this.socket.on("close", () => {
        this.#handleDisconnect(
          "TRANSPORT_CLOSED",
          "External engine socket closed",
        );
      });
    }

    if (this.child) {
      this.child.on("error", (err) => {
        this.#handleDisconnect("PROCESS_ERROR", err.message);
      });
      this.child.on("exit", (code, signal) => {
        const detail =
          signal !== null
            ? `External engine exited with signal ${signal}`
            : `External engine exited with code ${code ?? "unknown"}`;
        this.#handleDisconnect("PROCESS_EXITED", detail);
      });
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  get stderrTail(): string {
    return this.#stderrTail.trim();
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultRpcTimeoutMs,
  ): Promise<T> {
    if (this.#closed) {
      throw new ExternalProcRpcError(
        "TRANSPORT_CLOSED",
        "External engine transport is closed",
      );
    }

    const id = this.#nextId++;
    const line = `${JSON.stringify({ id, method, params })}\n`;
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen > this.maxLineBytes) {
      throw new ExternalProcRpcError(
        "LINE_TOO_LARGE",
        `Outbound RPC line (${byteLen} bytes) exceeds maxLineBytes (${this.maxLineBytes})`,
      );
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new ExternalProcRpcError(
            "RPC_TIMEOUT",
            `External engine RPC '${method}' timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      this.#pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        const ok = this.writable.write(line, "utf8", (err) => {
          if (err) {
            const pending = this.#pending.get(id);
            if (pending) {
              clearTimeout(pending.timer);
              this.#pending.delete(id);
              pending.reject(
                new ExternalProcRpcError("WRITE_FAILED", err.message),
              );
            }
          }
        });
        void ok;
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(
          new ExternalProcRpcError(
            "WRITE_FAILED",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
    });
  }

  async closeGracefully(): Promise<void> {
    this.#intentionalClose = true;
    this.#rejectAllPending(
      "ENGINE_DISPOSED",
      "ExternalProcEngine disposed while RPC was in flight",
    );
    this.#closed = true;

    try {
      this.writable.end();
    } catch {
      // ignore
    }
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    await terminateChildProcess(this.child);
  }

  #onData(chunk: Buffer): void {
    if (this.#closed || chunk.length === 0) return;

    let offset = 0;
    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const tail = chunk.subarray(offset);
        if (this.#bufferedBytes + tail.length > this.maxLineBytes) {
          this.#abortLineTooLarge();
          return;
        }
        this.#chunks.push(tail);
        this.#bufferedBytes += tail.length;
        break;
      }

      const segment = chunk.subarray(offset, nlIdx);
      const totalLen = this.#bufferedBytes + segment.length;
      if (totalLen > this.maxLineBytes) {
        this.#abortLineTooLarge();
        return;
      }

      let lineStr: string;
      if (this.#chunks.length === 0) {
        lineStr = segment.toString("utf8");
      } else {
        this.#chunks.push(segment);
        lineStr = Buffer.concat(this.#chunks, totalLen).toString("utf8");
        this.#chunks = [];
        this.#bufferedBytes = 0;
      }

      offset = nlIdx + 1;
      const trimmed = lineStr.replace(/\r$/, "").trim();
      if (!trimmed) continue;
      this.#handleLine(trimmed);
    }
  }

  #abortLineTooLarge(): void {
    const errMsg = `Inbound NDJSON line exceeded maxLineBytes (${this.maxLineBytes})`;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#handleDisconnect("LINE_TOO_LARGE", errMsg);
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    try {
      if (this.child && !this.child.killed) {
        this.child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }

  #handleLine(line: string): void {
    let parsed: NdjsonResponse;
    try {
      parsed = JSON.parse(line) as NdjsonResponse;
    } catch {
      // Malformed JSON line on protocol stream
      this.#handleDisconnect(
        "PROTOCOL_ERROR",
        `Invalid NDJSON response from external engine: ${line.slice(0, 120)}`,
      );
      return;
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.id !== "number"
    ) {
      return;
    }

    const pending = this.#pending.get(parsed.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.#pending.delete(parsed.id);

    if (parsed.ok) {
      pending.resolve(parsed.result);
    } else {
      const code = parsed.error?.code ? String(parsed.error.code) : "RPC_ERROR";
      const message = parsed.error?.message
        ? String(parsed.error.message)
        : "External process returned error";
      pending.reject(new ExternalProcRpcError(code, message));
    }
  }

  #rejectAllPending(code: string, message: string): void {
    const suffix = this.#stderrTail
      ? ` (stderr: ${this.#stderrTail.trim()})`
      : "";
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new ExternalProcRpcError(code, `${message}${suffix}`));
      this.#pending.delete(id);
    }
  }

  #handleDisconnect(code: string, message: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectAllPending(code, message);
    if (!this.#intentionalClose) {
      this.onUnexpectedClose(`${code}: ${message}`);
    }
  }
}

async function terminateChildProcess(child?: ChildProcess): Promise<void> {
  if (!child) return;
  trackedChildren.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };

    child.once("exit", finish);
    child.once("close", finish);

    const killTimer = setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
      finish();
    }, 350);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

async function waitForUnixSocket(
  socketPath: string,
  timeoutMs: number,
  child?: ChildProcess,
): Promise<net.Socket> {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new ExternalProcRpcError(
        "PROCESS_EXITED",
        `External engine daemon exited before opening socket ${socketPath} (code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"})`,
      );
    }

    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.createConnection({ path: socketPath });
        const onError = (err: Error) => {
          sock.removeListener("connect", onConnect);
          sock.destroy();
          reject(err);
        };
        const onConnect = () => {
          sock.removeListener("error", onError);
          resolve(sock);
        };
        sock.once("error", onError);
        sock.once("connect", onConnect);
      });
      return socket;
    } catch (err) {
      if (Date.now() >= deadline) {
        throw new ExternalProcRpcError(
          "STARTUP_TIMEOUT",
          `Timed out connecting to unix socket ${socketPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

/**
 * Out-of-process browser page proxy communicating with an external kernel over NDJSON v1.
 */
export class ExternalProcPage implements CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind = "external-proc";
  readonly capabilities: EngineCapabilities;

  readonly #engine: ExternalProcEngine;
  readonly #context: ExternalProcContext;
  #cachedUrl: string;
  #cachedTitle: string;
  #closed = false;

  constructor(opts: {
    id: string;
    engine: ExternalProcEngine;
    context: ExternalProcContext;
    capabilities: EngineCapabilities;
    initialUrl?: string;
    initialTitle?: string;
  }) {
    this.id = opts.id;
    this.#engine = opts.engine;
    this.#context = opts.context;
    this.capabilities = opts.capabilities;
    this.#cachedUrl = opts.initialUrl ?? "about:blank";
    this.#cachedTitle = opts.initialTitle ?? "";
  }

  async url(): Promise<string> {
    const res = await this.#engine._callOptional<string | { url?: string }>(
      "url",
      { contextId: this.#context.id, pageId: this.id },
    );
    if (!res.supported) {
      return this.#cachedUrl;
    }
    const val =
      typeof res.result === "string"
        ? res.result
        : typeof res.result?.url === "string"
          ? res.result.url
          : this.#cachedUrl;
    this.#cachedUrl = val;
    return val;
  }

  async title(): Promise<string> {
    const res = await this.#engine._callOptional<string | { title?: string }>(
      "title",
      { contextId: this.#context.id, pageId: this.id },
    );
    if (!res.supported) {
      return this.#cachedTitle;
    }
    const val =
      typeof res.result === "string"
        ? res.result
        : typeof res.result?.title === "string"
          ? res.result.title
          : this.#cachedTitle;
    this.#cachedTitle = val;
    return val;
  }

  async navigate(
    url: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    const res = await this.#engine._call<EngineNavigateResult>("navigate", {
      contextId: this.#context.id,
      pageId: this.id,
      url,
      ...(opts ? { opts } : {}),
    });
    if (typeof res?.url === "string") this.#cachedUrl = res.url;
    if (typeof res?.title === "string") this.#cachedTitle = res.title;
    return {
      ...res,
      engine: "external-proc",
    };
  }

  async snapshot(opts?: EngineSnapshotOptions): Promise<EngineSnapshotResult> {
    const res = await this.#engine._call<EngineSnapshotResult>("snapshot", {
      contextId: this.#context.id,
      pageId: this.id,
      ...(opts ? { opts } : {}),
    });
    if (typeof res?.url === "string") this.#cachedUrl = res.url;
    if (typeof res?.title === "string") this.#cachedTitle = res.title;
    return {
      ...res,
      engine: "external-proc",
    };
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    const res = await this.#engine._call<EngineActionOutcome>("act", {
      contextId: this.#context.id,
      pageId: this.id,
      cmd,
    });
    if (typeof res?.url === "string") this.#cachedUrl = res.url;
    return {
      ...res,
      engine: "external-proc",
    };
  }

  async evaluate<T = unknown>(expression: string, arg?: unknown): Promise<T> {
    const res = await this.#engine._callOptional<T | { value?: T }>(
      "evaluate",
      {
        contextId: this.#context.id,
        pageId: this.id,
        expression,
        ...(arg !== undefined ? { arg } : {}),
      },
    );
    if (!res.supported) {
      return undefined as T;
    }
    if (
      res.result &&
      typeof res.result === "object" &&
      "value" in res.result &&
      Object.keys(res.result as Record<string, unknown>).length === 1
    ) {
      return (res.result as { value: T }).value;
    }
    return res.result as T;
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    const res = await this.#engine._callOptional<{
      entries?: EngineNetworkEntry[];
    }>("network", {
      contextId: this.#context.id,
      pageId: this.id,
      ...(opts ? { opts } : {}),
    });
    if (!res.supported) {
      return { entries: [] };
    }
    return { entries: res.result?.entries ?? [] };
  }

  async responseBody(
    id: string,
    opts?: { maxBytes?: number },
  ): Promise<{
    id: string;
    mime?: string;
    status?: number;
    body?: string;
    text?: string;
    json?: unknown;
    bytes?: number;
    truncated?: boolean;
  }> {
    const res = await this.#engine._callOptional<{
      id: string;
      mime?: string;
      status?: number;
      body?: string;
      text?: string;
      json?: unknown;
      bytes?: number;
      truncated?: boolean;
    }>("responseBody", {
      contextId: this.#context.id,
      pageId: this.id,
      id,
      ...(opts ? { opts } : {}),
    });
    if (!res.supported) {
      return { id, bytes: 0, truncated: false };
    }
    return { id, ...res.result };
  }

  async inspectEscalation(): Promise<EscalationSentinelResult> {
    const res = await this.#engine._callOptional<EscalationSentinelResult>(
      "inspectEscalation",
      { contextId: this.#context.id, pageId: this.id },
    );
    if (!res.supported) {
      return {
        shouldEscalate: false,
        confidence: 0,
        detail: "inspectEscalation not supported by external process",
        signals: [],
        recommendedTarget: "chrome-cdp",
      };
    }
    return res.result;
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    const bundle = await this.#engine._call<PortableSessionBundle>(
      "dehydrate",
      { contextId: this.#context.id, pageId: this.id },
    );
    if (typeof bundle?.currentUrl === "string") {
      this.#cachedUrl = bundle.currentUrl;
    }
    return {
      schemaVersion: "1.0",
      sourceEngine: "external-proc",
      timestampMs: bundle?.timestampMs ?? Date.now(),
      currentUrl: bundle?.currentUrl ?? this.#cachedUrl,
      ...(bundle?.referrer ? { referrer: bundle.referrer } : {}),
      ...(bundle?.proxyBindingId
        ? { proxyBindingId: bundle.proxyBindingId }
        : {}),
      historyStack: bundle?.historyStack ?? [],
      viewport: bundle?.viewport ?? {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: `Cairn/${CAIRN_VERSION} ExternalProc`,
      },
      cookies: bundle?.cookies ?? [],
      storage: bundle?.storage ?? { version: 1, origins: [] },
      ephemeralDomDraft: bundle?.ephemeralDomDraft ?? {
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [],
      },
      taintManifest: bundle?.taintManifest ?? [],
    };
  }

  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    await this.#engine._call("hydrate", {
      contextId: this.#context.id,
      pageId: this.id,
      bundle,
    });
    if (typeof bundle?.currentUrl === "string") {
      this.#cachedUrl = bundle.currentUrl;
    }
  }

  async fork(): Promise<CairnEnginePage> {
    const res = await this.#engine._callOptional<{
      pageId: string;
      url?: string;
      title?: string;
    }>("fork", { contextId: this.#context.id, pageId: this.id });
    if (!res.supported) {
      const bundle = await this.dehydrate();
      return this.#context.importBundle(bundle);
    }
    return this.#context._registerPage(
      res.result.pageId,
      res.result.url ?? this.#cachedUrl,
      res.result.title ?? this.#cachedTitle,
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context._removePage(this.id);
    await this.#engine._call("closePage", {
      contextId: this.#context.id,
      pageId: this.id,
    });
  }
}

/**
 * Isolated execution context managed by an out-of-process external engine.
 */
export class ExternalProcContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind = "external-proc";

  readonly #engine: ExternalProcEngine;
  readonly #capabilities: EngineCapabilities;
  readonly #pages = new Map<string, ExternalProcPage>();
  #closed = false;

  constructor(opts: {
    id: string;
    name: string;
    engine: ExternalProcEngine;
    capabilities: EngineCapabilities;
  }) {
    this.id = opts.id;
    this.name = opts.name;
    this.#engine = opts.engine;
    this.#capabilities = opts.capabilities;
  }

  _registerPage(
    pageId: string,
    initialUrl?: string,
    initialTitle?: string,
  ): ExternalProcPage {
    const page = new ExternalProcPage({
      id: pageId,
      engine: this.#engine,
      context: this,
      capabilities: this.#capabilities,
      initialUrl,
      initialTitle,
    });
    this.#pages.set(pageId, page);
    return page;
  }

  _removePage(pageId: string): void {
    this.#pages.delete(pageId);
  }

  async newPage(url?: string): Promise<CairnEnginePage> {
    const res = await this.#engine._call<{
      pageId: string;
      url?: string;
      title?: string;
    }>("newPage", {
      contextId: this.id,
      ...(url ? { url } : {}),
    });
    return this._registerPage(res.pageId, res.url ?? url, res.title);
  }

  async listPages(): Promise<CairnEnginePage[]> {
    return Array.from(this.#pages.values());
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const target = pageId
      ? this.#pages.get(pageId)
      : this.#pages.values().next().value;
    if (!target) {
      throw new ExternalProcRpcError(
        "PAGE_NOT_FOUND",
        `ExternalProcContext.exportBundle: page not found (${pageId ?? "default"})`,
      );
    }
    return target.dehydrate();
  }

  async importBundle(bundle: PortableSessionBundle): Promise<CairnEnginePage> {
    const page = await this.newPage();
    try {
      await page.hydrate(bundle);
      return page;
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#pages.clear();
    this.#engine._removeContext(this.id);
    await this.#engine._call("closeContext", { contextId: this.id });
  }
}

/**
 * Pluggable MIT/AGPL license-firewall adapter communicating with an external
 * browser kernel over NDJSON v1 (`cairn-ext-v1`) via `stdio` or `unix` socket.
 */
export class ExternalProcEngine implements CairnEngine {
  readonly kind: EngineKind = "external-proc";
  readonly displayName: string;
  readonly capabilities: EngineCapabilities;

  readonly #transport: ExternalProcTransport;
  readonly #rpcTimeoutMs: number;
  readonly #startupTimeoutMs: number;
  readonly #maxLineBytes: number;
  readonly #maxRestarts: number;
  readonly #contexts = new Map<string, ExternalProcContext>();

  #session: NdjsonTransportSession | null = null;
  #connectPromise: Promise<NdjsonTransportSession> | null = null;
  #hasConnectedOnce = false;
  #restartCount = 0;
  #spawnedOwnedSocket = false;
  #disposed = false;

  constructor(options: ExternalProcOptions) {
    if (!options || !options.transport) {
      throw new TypeError(
        "ExternalProcEngine requires a transport configuration",
      );
    }
    this.#transport = options.transport;
    this.displayName = options.displayName ?? "External Process Engine";
    this.capabilities = Object.freeze({
      ...EXTERNAL_PROC_CAPABILITIES,
      ...(options.capabilities ?? {}),
      processIsolated: true,
    });
    this.#rpcTimeoutMs =
      typeof options.rpcTimeoutMs === "number" && options.rpcTimeoutMs > 0
        ? options.rpcTimeoutMs
        : DEFAULT_RPC_TIMEOUT_MS;
    this.#startupTimeoutMs =
      typeof options.startupTimeoutMs === "number" &&
      options.startupTimeoutMs > 0
        ? options.startupTimeoutMs
        : DEFAULT_STARTUP_TIMEOUT_MS;
    this.#maxLineBytes =
      typeof options.maxLineBytes === "number" && options.maxLineBytes > 0
        ? options.maxLineBytes
        : DEFAULT_MAX_LINE_BYTES;
    this.#maxRestarts =
      typeof options.maxRestarts === "number" && options.maxRestarts >= 0
        ? options.maxRestarts
        : DEFAULT_MAX_RESTARTS;
  }

  get restartCount(): number {
    return this.#restartCount;
  }

  _removeContext(contextId: string): void {
    this.#contexts.delete(contextId);
  }

  async _call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const session = await this.#ensureSession();
    return session.call<T>(method, params, this.#rpcTimeoutMs);
  }

  async _callOptional<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ supported: true; result: T } | { supported: false }> {
    try {
      const result = await this._call<T>(method, params);
      return { supported: true, result };
    } catch (error) {
      if (isMethodNotFoundError(error)) {
        return { supported: false };
      }
      throw error;
    }
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<CairnEngineContext> {
    const res = await this._call<{ contextId: string }>("createContext", {
      name,
      ...(opts ? { options: opts } : {}),
    });
    const ctx = new ExternalProcContext({
      id: res.contextId,
      name,
      engine: this,
      capabilities: this.capabilities,
    });
    this.#contexts.set(ctx.id, ctx);
    return ctx;
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail?: string;
    estimatedMemoryMb?: number;
  }> {
    if (this.#disposed) {
      return { ok: false, detail: "ExternalProcEngine disposed" };
    }
    try {
      const res = await this._call<{
        ok: boolean;
        detail?: string;
        estimatedMemoryMb?: number;
      }>("healthCheck", {});
      return {
        ok: Boolean(res?.ok),
        ...(res?.detail !== undefined ? { detail: res.detail } : {}),
        ...(res?.estimatedMemoryMb !== undefined
          ? { estimatedMemoryMb: res.estimatedMemoryMb }
          : {}),
      };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;

    const session = this.#session;
    const inflightConnect = this.#connectPromise;
    this.#session = null;
    this.#contexts.clear();

    if (inflightConnect) {
      await inflightConnect.catch(() => {});
    }

    if (session && !session.closed) {
      try {
        await session.call("dispose", {}, Math.min(1000, this.#rpcTimeoutMs));
      } catch (error) {
        if (!isMethodNotFoundError(error)) {
          // Best-effort graceful dispose before terminating child/socket
        }
      }
      await session.closeGracefully();
    }
  }

  async #ensureSession(): Promise<NdjsonTransportSession> {
    if (this.#disposed) {
      throw new ExternalProcRpcError(
        "ENGINE_DISPOSED",
        "ExternalProcEngine has been disposed",
      );
    }
    if (this.#session && !this.#session.closed) {
      return this.#session;
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }

    this.#connectPromise = this.#connectAndHandshake().finally(() => {
      this.#connectPromise = null;
    });
    return this.#connectPromise;
  }

  async #connectAndHandshake(): Promise<NdjsonTransportSession> {
    if (this.#disposed) {
      throw new ExternalProcRpcError(
        "ENGINE_DISPOSED",
        "ExternalProcEngine has been disposed",
      );
    }

    if (this.#hasConnectedOnce) {
      this.#restartCount++;
      if (this.#restartCount > this.#maxRestarts) {
        throw new ExternalProcRpcError(
          "MAX_RESTARTS_EXCEEDED",
          `External engine exceeded maxRestarts (${this.#maxRestarts})`,
        );
      }
    }

    let child: ChildProcess | undefined;
    let socket: net.Socket | undefined;

    try {
      const transport = this.#transport;
      if (transport.mode === "stdio") {
        child = spawn(transport.command, transport.args ?? [], {
          cwd: transport.cwd,
          env: buildIsolatedEnv(transport.env),
          stdio: ["pipe", "pipe", "pipe"],
        });
        trackChild(child);

        if (!child.stdin || !child.stdout) {
          throw new ExternalProcRpcError(
            "TRANSPORT_ERROR",
            "Failed to open stdio pipes for external engine process",
          );
        }

        const session = new NdjsonTransportSession({
          child,
          readable: child.stdout,
          writable: child.stdin,
          maxLineBytes: this.#maxLineBytes,
          defaultRpcTimeoutMs: this.#rpcTimeoutMs,
          onUnexpectedClose: () => {
            if (this.#session === session) {
              this.#session = null;
            }
          },
        });

        await this.#performHello(session);
        if (this.#disposed) {
          await session.closeGracefully();
          throw new ExternalProcRpcError(
            "ENGINE_DISPOSED",
            "ExternalProcEngine disposed during handshake",
          );
        }
        this.#hasConnectedOnce = true;
        this.#session = session;
        return session;
      }

      // Unix domain socket mode
      if (transport.command) {
        if (this.#spawnedOwnedSocket) {
          await unlink(transport.socketPath).catch(() => {});
        }
        child = spawn(transport.command, transport.args ?? [], {
          cwd: transport.cwd,
          env: buildIsolatedEnv(transport.env),
          stdio: ["ignore", "pipe", "pipe"],
        });
        trackChild(child);
        this.#spawnedOwnedSocket = true;
      }

      socket = await waitForUnixSocket(
        transport.socketPath,
        this.#startupTimeoutMs,
        child,
      );

      const session = new NdjsonTransportSession({
        child,
        socket,
        readable: socket,
        writable: socket,
        maxLineBytes: this.#maxLineBytes,
        defaultRpcTimeoutMs: this.#rpcTimeoutMs,
        onUnexpectedClose: () => {
          if (this.#session === session) {
            this.#session = null;
          }
        },
      });

      await this.#performHello(session);
      if (this.#disposed) {
        await session.closeGracefully();
        throw new ExternalProcRpcError(
          "ENGINE_DISPOSED",
          "ExternalProcEngine disposed during handshake",
        );
      }
      this.#hasConnectedOnce = true;
      this.#session = session;
      return session;
    } catch (error) {
      try {
        socket?.destroy();
      } catch {
        // ignore
      }
      await terminateChildProcess(child);
      throw error;
    }
  }

  async #performHello(session: NdjsonTransportSession): Promise<void> {
    const helloRes = await session.call<{ protocol?: string }>(
      "hello",
      {
        protocol: EXTERNAL_PROC_PROTOCOL,
        client: "cairn",
      },
      this.#startupTimeoutMs,
    );
    if (
      helloRes &&
      typeof helloRes.protocol === "string" &&
      helloRes.protocol !== EXTERNAL_PROC_PROTOCOL
    ) {
      throw new ExternalProcRpcError(
        "PROTOCOL_MISMATCH",
        `Expected protocol ${EXTERNAL_PROC_PROTOCOL}, got ${helloRes.protocol}`,
      );
    }
  }
}
