import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { normalizeCookieBundle, type CookieRecord } from "../linux/cookies.js";
import {
  originKey,
  validateStorageState,
  type StorageOrigin,
  type StorageState,
} from "../security/storage-state.js";
import { CAIRN_VERSION } from "../version.js";
import {
  assertValidHttpUrl,
  evaluateEscalationSignals,
  extractExecutableScripts,
  parseHtmlToSemanticState,
  parseSetCookieHeader,
} from "./fast-http-engine.js";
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
  ForkOptions,
  ForkWriteBarrierReport,
  PortableSessionBundle,
  QuiescenceMetrics,
  SemanticActionCommand,
  WorkerSpaOptions,
  WriteBarrierCommitResult,
} from "./types.js";
import {
  WORKER_SPA_CAPABILITIES,
  type WorkerCommandMethod,
  type WorkerCookieMirrorItem,
  type WorkerDehydrateData,
  type WorkerForkSlotResult,
  type WorkerHostFetchRequest,
  type WorkerHostFetchResponse,
  type WorkerInitOptions,
  type WorkerNavigateResultInternal,
  type WorkerToHostMessage,
} from "./worker-spa-protocol.js";
import {
  HostWriteBarrier,
  type StoredBarrierMutation,
} from "./write-barrier.js";

export { HostWriteBarrier, WORKER_SPA_CAPABILITIES };

const DEFAULT_POOL_SIZE = 2;
const DEFAULT_MAX_WORKERS = 8;
const DEFAULT_MAX_OLD_SPACE_MB = 96;
const HARD_CAP_OLD_SPACE_MB = 256;
const DEFAULT_SCRIPT_TIMEOUT_MS = 1500;
const DEFAULT_WALL_CLOCK_TIMEOUT_MS = 8000;
const DEFAULT_QUIESCENCE_WINDOW_MS = 35;
const DEFAULT_QUIESCENCE_TIMEOUT_MS = 2500;
const DEFAULT_SHORT_TIMER_THRESHOLD_MS = 250;
const DEFAULT_MAX_SCRIPTS = 32;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_NAVIGATIONS_PER_WORKER = 100;
const DEFAULT_RECYCLE_RSS_MB = 140;
const DEFAULT_IDLE_WORKER_TTL_MS = 60_000;
const DEFAULT_USER_AGENT = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Cairn/${CAIRN_VERSION} WorkerSpa/1.0`;

// Module-level worker tracking so exit never leaks zombie workers
const activeChildren = new Set<ChildProcess>();
const activeThreads = new Set<Worker>();
let exitHookRegistered = false;

function ensureProcessExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const child of activeChildren) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    activeChildren.clear();
    for (const thread of activeThreads) {
      try {
        void thread.terminate();
      } catch {
        // ignore
      }
    }
    activeThreads.clear();
  });
}

function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    clean === "localhost" ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean.startsWith("127.")
  );
}

// ---------------------------------------------------------------------------
// Host Authoritative CookieJar & OriginStorage (HttpOnly never leaves host)
// ---------------------------------------------------------------------------

function cookieKey(c: Pick<CookieRecord, "name" | "domain" | "path">): string {
  return `${c.name}\0${c.domain.toLowerCase()}\0${c.path}`;
}

function domainMatches(requestHost: string, cookieDomain: string): boolean {
  const req = requestHost.toLowerCase();
  const dom = cookieDomain.replace(/^\./, "").toLowerCase();
  if (!dom) return false;
  if (req === dom) return true;
  return req.endsWith(`.${dom}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

class WorkerCookieJar {
  private cookies = new Map<
    string,
    { record: CookieRecord; hostOnly: boolean }
  >();

  applySetCookies(
    headers: string[],
    requestUrl: URL,
    nowMs = Date.now(),
  ): void {
    for (const raw of headers) {
      const parsed = parseSetCookieHeader(raw, requestUrl, nowMs);
      if (parsed.deleteKey) {
        this.cookies.delete(parsed.deleteKey);
      } else if (parsed.cookie) {
        this.cookies.set(cookieKey(parsed.cookie), {
          record: parsed.cookie,
          hostOnly: parsed.hostOnly ?? true,
        });
      }
    }
  }

  getHeaderForUrl(targetUrl: URL, nowMs = Date.now()): string {
    const matched = this.matchForUrl(targetUrl, nowMs, true);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  /** Never returns HttpOnly cookies; safe to mirror to Worker VM. */
  getNonHttpOnlyForUrl(
    targetUrl: URL,
    nowMs = Date.now(),
  ): WorkerCookieMirrorItem[] {
    const matched = this.matchForUrl(targetUrl, nowMs, false);
    return matched.map((c) => ({
      name: c.name,
      value: c.value,
      path: c.path,
    }));
  }

  mergeNonHttpOnlyFromWorker(
    items: WorkerCookieMirrorItem[],
    targetUrl: URL,
  ): void {
    const host = targetUrl.hostname.toLowerCase();
    for (const item of items) {
      if (!item || !item.name) continue;
      const key = cookieKey({
        name: item.name,
        domain: host,
        path: item.path || "/",
      });
      const existing = this.cookies.get(key);
      // Never let JS overwrite an HttpOnly cookie
      if (existing?.record.httpOnly) continue;
      this.cookies.set(key, {
        record: {
          name: item.name,
          value: item.value,
          domain: host,
          path: item.path || "/",
        },
        hostOnly: true,
      });
    }
  }

  private matchForUrl(
    targetUrl: URL,
    nowMs: number,
    includeHttpOnly: boolean,
  ): CookieRecord[] {
    const nowSeconds = Math.floor(nowMs / 1000);
    const host = targetUrl.hostname.toLowerCase();
    const path = targetUrl.pathname || "/";
    const isHttps = targetUrl.protocol === "https:";
    const matched: CookieRecord[] = [];

    for (const [key, entry] of this.cookies) {
      const cookie = entry.record;
      if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
        this.cookies.delete(key);
        continue;
      }
      if (!includeHttpOnly && cookie.httpOnly) continue;
      if (cookie.secure && !isHttps) continue;
      if (entry.hostOnly) {
        if (host !== cookie.domain.toLowerCase()) continue;
      } else if (!domainMatches(host, cookie.domain)) {
        continue;
      }
      if (!pathMatches(path, cookie.path)) continue;
      matched.push(cookie);
    }

    matched.sort((a, b) => b.path.length - a.path.length);
    return matched;
  }

  exportAll(nowMs = Date.now()): CookieRecord[] {
    const nowSeconds = Math.floor(nowMs / 1000);
    const result: CookieRecord[] = [];
    for (const [key, entry] of this.cookies) {
      const cookie = entry.record;
      if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
        this.cookies.delete(key);
        continue;
      }
      result.push({ ...cookie });
    }
    return result;
  }

  importCookies(records: CookieRecord[], nowMs = Date.now()): void {
    const nowSeconds = Math.floor(nowMs / 1000);
    const { cookies: normalized } = normalizeCookieBundle(
      records,
      [],
      nowSeconds,
    );
    for (const c of normalized) {
      const rawDomain = String(c.domain ?? "");
      const hostOnly = !rawDomain.startsWith(".");
      const domain = rawDomain.replace(/^\./, "").toLowerCase();
      const path = String(c.path ?? "/") || "/";
      const rec: CookieRecord = {
        name: c.name,
        value: c.value,
        domain,
        path,
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.secure ? { secure: true } : {}),
        ...(c.httpOnly ? { httpOnly: true } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        ...(c.partitionKey !== undefined
          ? { partitionKey: c.partitionKey }
          : {}),
      };
      this.cookies.set(cookieKey(rec), { record: rec, hostOnly });
    }
  }

  clone(): WorkerCookieJar {
    const copy = new WorkerCookieJar();
    for (const [key, entry] of this.cookies) {
      copy.cookies.set(key, {
        record: { ...entry.record },
        hostOnly: entry.hostOnly,
      });
    }
    return copy;
  }
}

class WorkerOriginStorage {
  private origins = new Map<
    string,
    { local: Map<string, string>; session: Map<string, string> }
  >();

  getOrigin(origin: string): StorageOrigin | undefined {
    let key: string;
    try {
      key = originKey(origin);
    } catch {
      return undefined;
    }
    const bucket = this.origins.get(key);
    if (!bucket) return undefined;
    return {
      origin: key,
      localStorage: [...bucket.local.entries()].map(([name, value]) => ({
        name,
        value,
      })),
      ...(bucket.session.size > 0
        ? {
            sessionStorage: [...bucket.session.entries()].map(
              ([name, value]) => ({ name, value }),
            ),
          }
        : {}),
    };
  }

  setOrigin(entry: StorageOrigin): void {
    let key: string;
    try {
      key = originKey(entry.origin);
    } catch {
      return;
    }
    const bucket = {
      local: new Map<string, string>(),
      session: new Map<string, string>(),
    };
    for (const item of entry.localStorage ?? []) {
      bucket.local.set(item.name, item.value);
    }
    for (const item of entry.sessionStorage ?? []) {
      bucket.session.set(item.name, item.value);
    }
    this.origins.set(key, bucket);
  }

  exportState(): StorageState {
    const origins: StorageOrigin[] = [];
    for (const [origin, entry] of this.origins) {
      const item: StorageOrigin = {
        origin,
        localStorage: [...entry.local.entries()].map(([name, value]) => ({
          name,
          value,
        })),
      };
      if (entry.session.size > 0) {
        item.sessionStorage = [...entry.session.entries()].map(
          ([name, value]) => ({ name, value }),
        );
      }
      origins.push(item);
    }
    return { version: 1, origins };
  }

  importState(rawState: unknown): void {
    const { state } = validateStorageState(rawState);
    if (!state) return;
    for (const entry of state.origins) {
      const key = originKey(entry.origin);
      let bucket = this.origins.get(key);
      if (!bucket) {
        bucket = { local: new Map(), session: new Map() };
        this.origins.set(key, bucket);
      }
      for (const item of entry.localStorage) {
        bucket.local.set(item.name, item.value);
      }
      for (const item of entry.sessionStorage ?? []) {
        bucket.session.set(item.name, item.value);
      }
    }
  }

  clone(): WorkerOriginStorage {
    const copy = new WorkerOriginStorage();
    for (const [origin, bucket] of this.origins) {
      copy.origins.set(origin, {
        local: new Map(bucket.local),
        session: new Map(bucket.session),
      });
    }
    return copy;
  }
}

// ---------------------------------------------------------------------------
// Worker Process & Pool
// ---------------------------------------------------------------------------

class WorkerTerminatedError extends Error {
  readonly code: string;
  constructor(message: string, code = "WORKER_TERMINATED") {
    super(message);
    this.name = "WorkerTerminatedError";
    this.code = code;
  }
}

interface InFlightRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onHostFetch?: (
    req: WorkerHostFetchRequest,
  ) => Promise<WorkerHostFetchResponse>;
}

interface QueuedRpc {
  id: number;
  method: WorkerCommandMethod;
  params: unknown;
  slotId?: string;
  wallClockTimeoutMs: number;
  onHostFetch?: (
    req: WorkerHostFetchRequest,
  ) => Promise<WorkerHostFetchResponse>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

type WorkerHandle =
  { mode: "process"; child: ChildProcess } | { mode: "thread"; thread: Worker };

class PooledWorker {
  readonly handle: WorkerHandle;
  readonly pid: number;
  alive = true;
  ready = false;
  navigations = 0;
  lastRssMb = 0;
  idleTimer?: ReturnType<typeof setTimeout>;
  stderrTail = "";

  private killedByHost = false;
  private nextCmdId = 1;
  private currentRpc: InFlightRpc | null = null;
  private readonly rpcQueue: QueuedRpc[] = [];
  private readonly activeSlots = new Set<string>();
  private readyResolve?: () => void;
  private readyReject?: (err: Error) => void;
  readonly readyPromise: Promise<void>;

  constructor(handle: WorkerHandle) {
    this.handle = handle;
    this.pid =
      handle.mode === "process"
        ? (handle.child.pid ?? -1)
        : handle.thread.threadId;
    if (handle.mode === "process") {
      activeChildren.add(handle.child);
    } else {
      activeThreads.add(handle.thread);
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    const stdout =
      handle.mode === "process" ? handle.child.stdout : handle.thread.stdout;
    const stderr =
      handle.mode === "process" ? handle.child.stderr : handle.thread.stderr;

    stdout?.on("data", () => {
      // Drain stdout to avoid pipe backpressure
    });
    stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    const onMessage = (raw: WorkerToHostMessage) => {
      if (!raw || typeof raw !== "object") return;
      if (raw.type === "ready") {
        this.ready = true;
        this.lastRssMb = raw.rssMb;
        this.readyResolve?.();
        return;
      }
      if (raw.type === "telemetry") {
        this.lastRssMb = raw.rssMb;
        return;
      }
      if (raw.type === "host_fetch") {
        const rpc = this.currentRpc;
        if (!rpc || !rpc.onHostFetch) {
          this.send({
            type: "host_fetch_res",
            reqId: raw.reqId,
            ok: false,
            error: "No host fetch handler active",
          });
          return;
        }
        void rpc
          .onHostFetch(raw)
          .then((res) => {
            if (this.alive) this.send(res);
          })
          .catch((err: unknown) => {
            if (this.alive) {
              this.send({
                type: "host_fetch_res",
                reqId: raw.reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
        return;
      }
      if (raw.type === "res") {
        this.lastRssMb = raw.rssMb;
        const rpc = this.currentRpc;
        if (!rpc) return;
        this.currentRpc = null;
        clearTimeout(rpc.timer);
        if (raw.ok) {
          rpc.resolve(raw.result);
        } else {
          const err = new Error(raw.error?.message ?? "Worker RPC failed");
          if (raw.error?.code) {
            (err as Error & { code?: string }).code = raw.error.code;
          }
          rpc.reject(err);
        }
        this.pumpQueue();
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      this.alive = false;
      if (handle.mode === "process") {
        activeChildren.delete(handle.child);
      } else {
        activeThreads.delete(handle.thread);
      }
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
      }
      const err = new WorkerTerminatedError(
        `Worker pid=${this.pid} exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
        signal === "SIGKILL" || this.killedByHost
          ? "WORKER_KILLED"
          : "WORKER_CRASHED",
      );
      if (!this.ready) {
        this.readyReject?.(err);
      }
      if (this.currentRpc) {
        const rpc = this.currentRpc;
        this.currentRpc = null;
        clearTimeout(rpc.timer);
        rpc.reject(err);
      }
      this.rejectQueuedRpcs(err);
    };

    const onError = (err: Error) => {
      this.alive = false;
      if (handle.mode === "process") {
        activeChildren.delete(handle.child);
      } else {
        activeThreads.delete(handle.thread);
      }
      if (!this.ready) {
        this.readyReject?.(err);
      }
      this.rejectQueuedRpcs(err);
    };

    if (handle.mode === "process") {
      handle.child.on("message", onMessage);
      handle.child.on("exit", (code, signal) => onExit(code, signal));
      handle.child.on("error", onError);
    } else {
      handle.thread.on("message", onMessage);
      handle.thread.on("exit", (code) => onExit(code, null));
      handle.thread.on("error", onError);
    }
  }

  onceExit(cb: () => void): void {
    if (this.handle.mode === "process") {
      this.handle.child.once("exit", cb);
    } else {
      this.handle.thread.once("exit", cb);
    }
  }

  retainSlot(slotId: string): void {
    this.activeSlots.add(slotId);
  }

  releaseSlot(slotId: string): number {
    this.activeSlots.delete(slotId);
    return this.activeSlots.size;
  }

  get slotCount(): number {
    return this.activeSlots.size;
  }

  private rejectQueuedRpcs(err: Error): void {
    for (const q of this.rpcQueue.splice(0, this.rpcQueue.length)) {
      q.reject(err);
    }
  }

  private startRpc(item: QueuedRpc): void {
    if (!this.alive) {
      item.reject(
        new WorkerTerminatedError(`Worker pid=${this.pid} is not alive`),
      );
      return;
    }
    const timer = setTimeout(() => {
      if (this.currentRpc?.timer === timer) {
        this.currentRpc = null;
      }
      const err = new WorkerTerminatedError(
        `Worker pid=${this.pid} timed out on "${item.method}" after ${item.wallClockTimeoutMs}ms`,
        "WORKER_WALL_CLOCK_TIMEOUT",
      );
      this.kill("SIGKILL");
      item.reject(err);
      this.rejectQueuedRpcs(err);
    }, item.wallClockTimeoutMs);
    timer.unref();

    this.currentRpc = {
      resolve: item.resolve,
      reject: item.reject,
      timer,
      onHostFetch: item.onHostFetch,
    };
    this.send({
      type: "cmd",
      id: item.id,
      ...(item.slotId ? { slotId: item.slotId } : {}),
      method: item.method,
      params: item.params,
    });
  }

  private pumpQueue(): void {
    if (this.currentRpc || !this.alive) return;
    const next = this.rpcQueue.shift();
    if (next) {
      this.startRpc(next);
    }
  }

  private send(msg: unknown): void {
    if (!this.alive) return;
    try {
      if (this.handle.mode === "process") {
        if (!this.handle.child.connected) return;
        this.handle.child.send(msg as never);
      } else {
        this.handle.thread.postMessage(msg);
      }
    } catch {
      // ignore if channel closed mid-flight
    }
  }

  rpc<T = unknown>(
    method: WorkerCommandMethod,
    params: unknown,
    wallClockTimeoutMs: number,
    onHostFetch?: (
      req: WorkerHostFetchRequest,
    ) => Promise<WorkerHostFetchResponse>,
    slotId?: string,
  ): Promise<T> {
    if (!this.alive) {
      return Promise.reject(
        new WorkerTerminatedError(`Worker pid=${this.pid} is not alive`),
      );
    }
    const id = this.nextCmdId++;
    return new Promise<T>((resolve, reject) => {
      const item: QueuedRpc = {
        id,
        method,
        params,
        slotId,
        wallClockTimeoutMs,
        onHostFetch,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (!this.currentRpc) {
        this.startRpc(item);
      } else {
        this.rpcQueue.push(item);
      }
    });
  }

  kill(signal: NodeJS.Signals = "SIGKILL"): void {
    this.alive = false;
    this.killedByHost = true;
    this.activeSlots.clear();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    try {
      if (this.handle.mode === "process") {
        this.handle.child.kill(signal);
        activeChildren.delete(this.handle.child);
      } else {
        void this.handle.thread.terminate();
        activeThreads.delete(this.handle.thread);
      }
    } catch {
      // ignore
    }
    this.rejectQueuedRpcs(
      new WorkerTerminatedError(
        `Worker pid=${this.pid} killed`,
        "WORKER_KILLED",
      ),
    );
  }
}

export interface ResolvedWorkerSpaOpts {
  isolationMode: "process" | "thread";
  poolSize: number;
  maxWorkers: number;
  maxOldSpaceMb: number;
  scriptTimeoutMs: number;
  wallClockTimeoutMs: number;
  quiescenceWindowMs: number;
  quiescenceTimeoutMs: number;
  strictQuiescenceWallClock: boolean;
  shortTimerThresholdMs: number;
  maxScripts: number;
  maxBytes: number;
  maxRedirects: number;
  allowPrivateNetwork: boolean;
  allowLoopback?: boolean;
  fetchImpl: typeof fetch;
  userAgent: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  blockOccludedClicks: boolean;
  workerScriptPath: string;
  maxNavigationsPerWorker: number;
  recycleRssMb: number;
  idleWorkerTtlMs: number;
}

export class WorkerPool {
  private readonly opts: ResolvedWorkerSpaOpts;
  private readonly allWorkers = new Set<PooledWorker>();
  private readonly idleWorkers: PooledWorker[] = [];
  private readonly warmingMap = new Map<
    Promise<PooledWorker>,
    { claimed: boolean }
  >();
  private readonly waiters: Array<{
    resolve: (w: PooledWorker) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private disposed = false;

  totalSpawned = 0;
  totalReused = 0;
  totalRecycled = 0;
  totalKilled = 0;

  constructor(opts: ResolvedWorkerSpaOpts) {
    ensureProcessExitCleanup();
    this.opts = opts;
    this.ensureWarmPool();
  }

  private getInitOptions(): WorkerInitOptions {
    return {
      scriptTimeoutMs: this.opts.scriptTimeoutMs,
      quiescenceWindowMs: this.opts.quiescenceWindowMs,
      quiescenceTimeoutMs: this.opts.quiescenceTimeoutMs,
      strictQuiescenceWallClock: this.opts.strictQuiescenceWallClock,
      shortTimerThresholdMs: this.opts.shortTimerThresholdMs,
      maxScripts: this.opts.maxScripts,
      userAgent: this.opts.userAgent,
      viewport: this.opts.viewport,
      blockOccludedClicks: this.opts.blockOccludedClicks,
    };
  }

  private spawnWorker(): Promise<PooledWorker> {
    this.totalSpawned += 1;
    let handle: WorkerHandle;
    if (this.opts.isolationMode === "thread") {
      const thread = new Worker(this.opts.workerScriptPath, {
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: this.opts.maxOldSpaceMb,
        },
        env: {
          NODE_ENV: "production",
          CAIRN_WORKER_SPA: "1",
          TZ: process.env.TZ ?? "UTC",
        },
        stdout: true,
        stderr: true,
      });
      handle = { mode: "thread", thread };
    } else {
      const child = fork(this.opts.workerScriptPath, [], {
        execArgv: [
          `--max-old-space-size=${this.opts.maxOldSpaceMb}`,
          "--no-warnings",
        ],
        env: {
          NODE_ENV: "production",
          CAIRN_WORKER_SPA: "1",
          TZ: process.env.TZ ?? "UTC",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      handle = { mode: "process", child };
    }
    const worker = new PooledWorker(handle);
    this.allWorkers.add(worker);
    worker.onceExit(() => {
      this.allWorkers.delete(worker);
      const idx = this.idleWorkers.indexOf(worker);
      if (idx >= 0) this.idleWorkers.splice(idx, 1);
    });

    const bootPromise = (async () => {
      await worker.readyPromise;
      if (this.disposed) {
        worker.kill("SIGKILL");
        throw new Error("WorkerPool disposed during worker startup");
      }
      await worker.rpc(
        "init",
        this.getInitOptions(),
        this.opts.wallClockTimeoutMs,
      );
      return worker;
    })();

    return bootPromise;
  }

  ensureWarmPool(): void {
    if (this.disposed) return;
    while (
      this.allWorkers.size < this.opts.poolSize &&
      this.allWorkers.size < this.opts.maxWorkers
    ) {
      const p = this.spawnWorker();
      const entry = { claimed: false };
      this.warmingMap.set(p, entry);
      p.then((w) => {
        this.warmingMap.delete(p);
        if (entry.claimed) return;
        if (this.disposed || !w.alive) {
          w.kill("SIGKILL");
          return;
        }
        const waiter = this.waiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(w);
          return;
        }
        this.parkIdle(w);
      }).catch(() => {
        this.warmingMap.delete(p);
      });
    }
  }

  private parkIdle(worker: PooledWorker): void {
    if (this.disposed || !worker.alive) {
      worker.kill("SIGKILL");
      return;
    }
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      const idx = this.idleWorkers.indexOf(worker);
      if (idx >= 0 && this.idleWorkers.length > this.opts.poolSize) {
        this.idleWorkers.splice(idx, 1);
        this.destroyWorker(worker);
      }
    }, this.opts.idleWorkerTtlMs);
    worker.idleTimer.unref();
    this.idleWorkers.push(worker);
  }

  async acquire(): Promise<PooledWorker> {
    if (this.disposed) throw new Error("WorkerPool is disposed");

    while (this.idleWorkers.length > 0) {
      const w = this.idleWorkers.pop()!;
      if (w.idleTimer) {
        clearTimeout(w.idleTimer);
        w.idleTimer = undefined;
      }
      if (w.alive) {
        this.totalReused += 1;
        this.ensureWarmPool();
        return w;
      }
    }

    for (const [warmPromise, entry] of this.warmingMap.entries()) {
      if (entry.claimed) continue;
      entry.claimed = true;
      this.warmingMap.delete(warmPromise);
      try {
        const w = await warmPromise;
        if (w.alive && !this.disposed) {
          this.ensureWarmPool();
          return w;
        }
      } catch {
        // fall through to direct spawn
      }
      break;
    }

    if (this.allWorkers.size < this.opts.maxWorkers) {
      const w = await this.spawnWorker();
      this.ensureWarmPool();
      return w;
    }

    return new Promise<PooledWorker>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((item) => item.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          new Error(
            `WorkerPool saturated (maxWorkers=${this.opts.maxWorkers})`,
          ),
        );
      }, this.opts.wallClockTimeoutMs);
      timer.unref();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async release(worker: PooledWorker): Promise<void> {
    if (this.disposed || !worker.alive) {
      this.destroyWorker(worker);
      this.ensureWarmPool();
      return;
    }

    const overNavs = worker.navigations >= this.opts.maxNavigationsPerWorker;
    const overRss =
      worker.lastRssMb > 0 && worker.lastRssMb > this.opts.recycleRssMb;
    if (overNavs || overRss) {
      this.totalRecycled += 1;
      this.destroyWorker(worker);
      this.ensureWarmPool();
      return;
    }

    try {
      await worker.rpc(
        "reset",
        null,
        Math.min(2000, this.opts.wallClockTimeoutMs),
      );
    } catch {
      this.destroyWorker(worker);
      this.ensureWarmPool();
      return;
    }

    if (this.disposed || !worker.alive) {
      this.destroyWorker(worker);
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(worker);
      return;
    }

    this.parkIdle(worker);
  }

  destroyWorker(worker: PooledWorker): void {
    if (worker.alive) {
      this.totalKilled += 1;
      worker.kill("SIGKILL");
    }
    this.allWorkers.delete(worker);
    const idx = this.idleWorkers.indexOf(worker);
    if (idx >= 0) this.idleWorkers.splice(idx, 1);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const w of this.waiters.splice(0, this.waiters.length)) {
      clearTimeout(w.timer);
      w.reject(new Error("WorkerPool disposed"));
    }
    const workers = [...this.allWorkers];
    this.idleWorkers.length = 0;
    await Promise.all(
      workers.map(
        (w) =>
          new Promise<void>((resolve) => {
            if (!w.alive) {
              resolve();
              return;
            }
            const timer = setTimeout(() => {
              w.kill("SIGKILL");
              resolve();
            }, 300);
            timer.unref();
            w.onceExit(() => {
              clearTimeout(timer);
              resolve();
            });
            w.kill("SIGTERM");
          }),
      ),
    );
    this.allWorkers.clear();
  }

  getStats(): {
    warmCount: number;
    totalActive: number;
    activePids: number[];
    totalSpawned: number;
    totalReused: number;
    totalRecycled: number;
    totalKilled: number;
    avgRssMb: number;
  } {
    const alive = [...this.allWorkers].filter((w) => w.alive);
    const rssSum = alive.reduce((acc, w) => acc + (w.lastRssMb || 0), 0);
    return {
      warmCount: this.idleWorkers.filter((w) => w.alive).length,
      totalActive: alive.length,
      activePids: alive.map((w) => w.pid),
      totalSpawned: this.totalSpawned,
      totalReused: this.totalReused,
      totalRecycled: this.totalRecycled,
      totalKilled: this.totalKilled,
      avgRssMb:
        alive.length > 0 ? Math.round((rssSum / alive.length) * 10) / 10 : 0,
    };
  }
}

// ---------------------------------------------------------------------------
// WorkerSpaPage / WorkerSpaContext / WorkerSpaEngine
// ---------------------------------------------------------------------------

interface StoredResponseBody {
  id: string;
  mime?: string;
  status?: number;
  body: string;
  bytes: number;
  truncated: boolean;
}

interface WorkerSpaForkInit {
  slotId: string;
  worker: PooledWorker | null;
  writeBarrier: HostWriteBarrier;
  branchId: string;
  parentPageId: string;
  currentUrl: string;
  currentTitle: string;
  referrer?: string;
  epoch: number;
  historyStack: Array<{ url: string; title: string; stateJson?: string }>;
  lastHtml: string;
  lastStatus: number;
  lastHeaders: Record<string, string>;
  lastHardEscalation?: EscalationSentinelResult;
  lastQuiescence?: QuiescenceMetrics;
}

interface WorkerNavigateMetricsResult extends WorkerNavigateResultInternal {
  renderedNodeCount?: number;
  visibleChars?: number;
  interactiveCount?: number;
  scriptErrors?: number;
}

export class WorkerSpaPage implements CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind = "worker-spa";
  readonly capabilities: EngineCapabilities = WORKER_SPA_CAPABILITIES;

  private readonly context: WorkerSpaContext;
  private readonly pool: WorkerPool;
  private readonly cookieJar: WorkerCookieJar;
  private readonly storage: WorkerOriginStorage;
  private readonly opts: ResolvedWorkerSpaOpts;
  private readonly writeBarrier?: HostWriteBarrier;
  private readonly branchId?: string;
  private readonly parentPageId?: string;

  private worker: PooledWorker | null = null;
  private slotId = "main";
  private currentUrl = "about:blank";
  private currentTitle = "";
  private referrer?: string;
  private epoch = 0;
  private historyStack: Array<{
    url: string;
    title: string;
    stateJson?: string;
  }> = [];
  private networkEntries: EngineNetworkEntry[] = [];
  private responseBodies = new Map<string, StoredResponseBody>();
  private lastHardEscalation?: EscalationSentinelResult;
  private lastPostQuiescenceEscalation?: EscalationSentinelResult;
  private lastQuiescence?: QuiescenceMetrics;
  private lastHtml = "";
  private lastStatus = 200;
  private lastHeaders: Record<string, string> = {};
  private closed = false;
  private forkDiscarded = false;

  constructor(
    context: WorkerSpaContext,
    pool: WorkerPool,
    cookieJar: WorkerCookieJar,
    storage: WorkerOriginStorage,
    opts: ResolvedWorkerSpaOpts,
    forkInit?: WorkerSpaForkInit,
  ) {
    this.id = `wspa-${randomUUID().slice(0, 8)}`;
    this.context = context;
    this.pool = pool;
    this.cookieJar = cookieJar;
    this.storage = storage;
    this.opts = opts;
    if (forkInit) {
      this.slotId = forkInit.slotId;
      this.worker = forkInit.worker;
      this.writeBarrier = forkInit.writeBarrier;
      this.branchId = forkInit.branchId;
      this.parentPageId = forkInit.parentPageId;
      this.currentUrl = forkInit.currentUrl;
      this.currentTitle = forkInit.currentTitle;
      this.referrer = forkInit.referrer;
      this.epoch = forkInit.epoch;
      this.historyStack = forkInit.historyStack.map((h) => ({ ...h }));
      this.lastHtml = forkInit.lastHtml;
      this.lastStatus = forkInit.lastStatus;
      this.lastHeaders = { ...forkInit.lastHeaders };
      this.lastHardEscalation = forkInit.lastHardEscalation;
      this.lastQuiescence = forkInit.lastQuiescence;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`WorkerSpaPage ${this.id} is closed`);
    }
    if (this.forkDiscarded) {
      throw new Error(
        `WorkerSpaPage ${this.id} (branch=${this.branchId ?? "fork"}) has been discarded`,
      );
    }
  }

  private async ensureWorker(): Promise<PooledWorker> {
    if (this.worker && this.worker.alive) return this.worker;
    if (this.worker && !this.worker.alive) {
      this.worker.releaseSlot(this.slotId);
      if (this.worker.slotCount === 0) {
        this.pool.destroyWorker(this.worker);
      }
      this.worker = null;
    }
    this.slotId = "main";
    const w = await this.pool.acquire();
    w.retainSlot(this.slotId);
    this.worker = w;
    return w;
  }

  private async releaseWorkerSlot(): Promise<void> {
    const w = this.worker;
    const sid = this.slotId;
    this.worker = null;
    if (!w) return;
    const remaining = w.releaseSlot(sid);
    if (w.alive) {
      if (remaining === 0) {
        await this.pool.release(w);
      } else {
        await w
          .rpc(
            "dropSlot",
            { slotId: sid },
            Math.min(2000, this.opts.wallClockTimeoutMs),
          )
          .catch(() => {});
      }
    } else if (remaining === 0) {
      this.pool.destroyWorker(w);
    }
  }

  async url(): Promise<string> {
    this.assertOpen();
    if (this.worker?.alive) {
      try {
        this.currentUrl = await this.worker.rpc<string>(
          "url",
          null,
          this.opts.wallClockTimeoutMs,
          undefined,
          this.slotId,
        );
      } catch {
        // fallback to host cached url
      }
    }
    return this.currentUrl;
  }

  async title(): Promise<string> {
    this.assertOpen();
    if (this.worker?.alive) {
      try {
        this.currentTitle = await this.worker.rpc<string>(
          "title",
          null,
          this.opts.wallClockTimeoutMs,
          undefined,
          this.slotId,
        );
      } catch {
        // fallback
      }
    }
    return this.currentTitle;
  }

  private async readCappedBody(
    response: Response,
    maxBytes: number,
  ): Promise<{ bodyText: string; byteLength: number; truncated: boolean }> {
    if (!response.body) {
      const txt = await response.text();
      const buf = Buffer.from(txt, "utf8");
      if (buf.byteLength <= maxBytes) {
        return { bodyText: txt, byteLength: buf.byteLength, truncated: false };
      }
      return {
        bodyText: buf.subarray(0, maxBytes).toString("utf8"),
        byteLength: maxBytes,
        truncated: true,
      };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }

    const merged = Buffer.concat(chunks, total);
    return {
      bodyText: merged.toString("utf8"),
      byteLength: total,
      truncated,
    };
  }

  private async fetchWithHostPolicy(
    rawUrl: string,
    opts: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      resourceType?: "document" | "script" | "fetch";
      documentOrigin?: string;
      bypassWriteBarrier?: boolean;
    } = {},
  ): Promise<{
    url: string;
    status: number;
    headers: Record<string, string>;
    bodyText: string;
    byteLength: number;
    truncated: boolean;
  }> {
    let initialParsed: URL;
    try {
      initialParsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid URL: ${rawUrl}`);
    }
    const initialIsLoopback = isLoopbackHost(initialParsed.hostname);
    const docIsLoopback = opts.documentOrigin
      ? isLoopbackHost(new URL(opts.documentOrigin).hostname)
      : initialIsLoopback;
    const allowLoopback =
      this.opts.allowPrivateNetwork ||
      this.opts.allowLoopback === true ||
      (this.opts.allowLoopback === undefined &&
        (initialIsLoopback || docIsLoopback));

    let current = assertValidHttpUrl(rawUrl, {
      allowPrivateNetwork: this.opts.allowPrivateNetwork,
      allowLoopback,
    });
    const initialOrigin = current.origin;
    const timeoutMs = opts.timeoutMs ?? this.opts.wallClockTimeoutMs;

    let method = (opts.method ?? "GET").toUpperCase();
    let reqBody = opts.body;
    let redirects = 0;
    let finalResponse: Response | null = null;
    const respHeaders: Record<string, string> = {};

    while (true) {
      const sameOrigin = current.origin === initialOrigin;
      const cookieHeader = this.cookieJar.getHeaderForUrl(current);
      const reqHeaders: Record<string, string> = {
        "user-agent": this.opts.userAgent,
        accept:
          opts.resourceType === "document"
            ? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
            : "*/*",
      };
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        const lower = k.toLowerCase();
        if (
          !sameOrigin &&
          (lower === "cookie" ||
            lower === "authorization" ||
            lower === "proxy-authorization")
        ) {
          continue;
        }
        reqHeaders[lower] = v;
      }
      if (cookieHeader && !reqHeaders.cookie) {
        reqHeaders.cookie = cookieHeader;
      }

      if (
        !opts.bypassWriteBarrier &&
        this.writeBarrier &&
        (this.writeBarrier.mode === "block" || redirects === 0)
      ) {
        const decision = this.writeBarrier.evaluate({
          method,
          url: current.toString(),
          headers: reqHeaders,
          body: reqBody,
        });
        if (decision.action === "block") {
          const byteLength = Buffer.byteLength(
            decision.syntheticBodyJson,
            "utf8",
          );
          const netId = `wreq-${this.networkEntries.length + 1}`;
          const mime = "application/json";
          this.networkEntries.push({
            id: netId,
            method,
            url: current.toString(),
            status: decision.syntheticStatus,
            mime,
            type: opts.resourceType ?? "fetch",
            size: byteLength,
            finished: true,
          });
          this.responseBodies.set(netId, {
            id: netId,
            mime,
            status: decision.syntheticStatus,
            body: decision.syntheticBodyJson,
            bytes: byteLength,
            truncated: false,
          });
          return {
            url: current.toString(),
            status: decision.syntheticStatus,
            headers: decision.syntheticHeaders,
            bodyText: decision.syntheticBodyJson,
            byteLength,
            truncated: false,
          };
        }
      }

      const response = await this.opts.fetchImpl(current.toString(), {
        method,
        headers: reqHeaders,
        ...(reqBody !== undefined && method !== "GET" && method !== "HEAD"
          ? { body: reqBody }
          : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      const setCookies =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : response.headers.get("set-cookie")
            ? [response.headers.get("set-cookie")!]
            : [];
      if (setCookies.length > 0) {
        this.cookieJar.applySetCookies(setCookies, current);
      }

      const location = response.headers.get("location");
      if (
        location &&
        (response.status === 301 ||
          response.status === 302 ||
          response.status === 303 ||
          response.status === 307 ||
          response.status === 308)
      ) {
        if (redirects >= this.opts.maxRedirects) {
          await response.body?.cancel().catch(() => {});
          throw new Error(
            `Exceeded maximum redirects (${this.opts.maxRedirects})`,
          );
        }
        await response.body?.cancel().catch(() => {});
        const resolved = new URL(location, current);
        current = assertValidHttpUrl(resolved.toString(), {
          allowPrivateNetwork: this.opts.allowPrivateNetwork,
          allowLoopback:
            this.opts.allowPrivateNetwork ||
            (initialIsLoopback && this.opts.allowLoopback !== false),
        });
        if (
          response.status === 301 ||
          response.status === 302 ||
          response.status === 303
        ) {
          method = "GET";
          reqBody = undefined;
        }
        redirects += 1;
        continue;
      }

      response.headers.forEach((value, key) => {
        respHeaders[key.toLowerCase()] = value;
      });
      finalResponse = response;
      break;
    }

    const { bodyText, byteLength, truncated } = await this.readCappedBody(
      finalResponse,
      this.opts.maxBytes,
    );

    const netId = `wreq-${this.networkEntries.length + 1}`;
    const mime = respHeaders["content-type"]?.split(";")[0]?.trim();
    this.networkEntries.push({
      id: netId,
      method,
      url: current.toString(),
      status: finalResponse.status,
      mime,
      type: opts.resourceType ?? "fetch",
      size: byteLength,
      finished: true,
    });
    this.responseBodies.set(netId, {
      id: netId,
      mime,
      status: finalResponse.status,
      body: bodyText,
      bytes: byteLength,
      truncated,
    });

    return {
      url: current.toString(),
      status: finalResponse.status,
      headers: respHeaders,
      bodyText,
      byteLength,
      truncated,
    };
  }

  private buildHostFetchHandler(documentOrigin: string) {
    return async (
      req: WorkerHostFetchRequest,
    ): Promise<WorkerHostFetchResponse> => {
      try {
        const fetched = await this.fetchWithHostPolicy(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          resourceType: req.isScript ? "script" : "fetch",
          documentOrigin,
        });
        const fetchedUrl = new URL(fetched.url);
        const isThirdParty = fetchedUrl.origin !== documentOrigin;
        return {
          type: "host_fetch_res",
          reqId: req.reqId,
          ok: true,
          status: fetched.status,
          url: fetched.url,
          headers: fetched.headers,
          body: fetched.bodyText,
          isThirdParty,
          truncated: fetched.truncated,
          // Only return non-HttpOnly cookies for same-origin responses
          ...(isThirdParty
            ? {}
            : {
                nonHttpOnlyCookies:
                  this.cookieJar.getNonHttpOnlyForUrl(fetchedUrl),
              }),
        };
      } catch (err: unknown) {
        return {
          type: "host_fetch_res",
          reqId: req.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
  }

  private crashToEscalation(err: unknown): EscalationSentinelResult {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      shouldEscalate: true,
      reason: "unsupported_api",
      confidence: 0.95,
      detail: `Worker SPA runtime isolated failure: ${msg}`,
      signals: ["worker:isolated_termination"],
      recommendedTarget: "chrome-cdp",
    };
  }

  getLastQuiescence(): QuiescenceMetrics | undefined {
    return this.lastQuiescence;
  }

  async navigate(
    targetUrl: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    this.assertOpen();
    const start = performance.now();
    this.lastHardEscalation = undefined;
    this.lastPostQuiescenceEscalation = undefined;
    this.lastQuiescence = undefined;

    const fetched = await this.fetchWithHostPolicy(targetUrl, {
      method: "GET",
      headers: opts?.headers,
      timeoutMs: opts?.timeoutMs,
      resourceType: "document",
    });

    if (this.currentUrl !== "about:blank") {
      this.referrer = this.currentUrl;
    }
    this.currentUrl = fetched.url;
    this.lastStatus = fetched.status;
    this.lastHeaders = fetched.headers;
    this.lastHtml = fetched.bodyText;

    // Pre-screen for hard gates (WAF / Human CAPTCHA / Rich Editor / explicit WebGL)
    const preSignal = evaluateEscalationSignals({
      url: fetched.url,
      status: fetched.status,
      headers: fetched.headers,
      html: fetched.bodyText,
    });
    const isHardGate =
      preSignal.shouldEscalate &&
      (preSignal.reason === "waf_challenge" ||
        preSignal.reason === "human_gate" ||
        preSignal.reason === "rich_editor" ||
        (preSignal.reason === "canvas_or_webgl" &&
          (preSignal.signals.includes("api:webgl_context") ||
            preSignal.signals.includes("lib:threejs") ||
            preSignal.signals.includes("app:figma"))));

    if (isHardGate) {
      const parsed = parseHtmlToSemanticState(fetched.bodyText, fetched.url);
      this.currentTitle = parsed.title;
      this.epoch += 1;
      this.lastHardEscalation = preSignal;
      this.historyStack.push({ url: fetched.url, title: parsed.title });
      const gateQuiescence: QuiescenceMetrics = {
        waitedMs: 0,
        pendingFetchesAtSettle: 0,
        mutationsSettled: true,
        softNavigated: false,
        reason: "not_applicable",
      };
      this.lastQuiescence = gateQuiescence;
      return {
        engine: "worker-spa",
        url: fetched.url,
        status: fetched.status,
        title: parsed.title,
        epoch: this.epoch,
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
        headers: fetched.headers,
        escalation: preSignal,
        quiescence: gateQuiescence,
      };
    }

    const parsedUrl = new URL(fetched.url);
    const origin = parsedUrl.origin;
    const nonHttpOnlyCookies = this.cookieJar.getNonHttpOnlyForUrl(parsedUrl);
    const originStorage = this.storage.getOrigin(origin);

    const worker = await this.ensureWorker();
    worker.navigations += 1;

    try {
      const res = await worker.rpc<WorkerNavigateMetricsResult>(
        "navigate",
        {
          url: fetched.url,
          html: fetched.bodyText,
          status: fetched.status,
          headers: fetched.headers,
          nonHttpOnlyCookies,
          ...(originStorage ? { originStorage } : {}),
          historyStack: [...this.historyStack, { url: fetched.url, title: "" }],
          referrer: this.referrer,
          opts,
        },
        this.opts.wallClockTimeoutMs,
        this.buildHostFetchHandler(origin),
        this.slotId,
      );

      this.currentUrl = res.url;
      this.currentTitle = res.title;
      this.epoch = res.epoch;
      this.lastQuiescence = res.quiescence;
      this.historyStack.push({ url: res.url, title: res.title });

      if (res.nonHttpOnlyCookieUpdates) {
        this.cookieJar.mergeNonHttpOnlyFromWorker(
          res.nonHttpOnlyCookieUpdates,
          new URL(res.url),
        );
      }
      if (res.originStorage) {
        this.storage.setOrigin(res.originStorage);
      }

      const {
        nonHttpOnlyCookieUpdates: _dropC,
        originStorage: _dropS,
        renderedNodeCount,
        visibleChars,
        interactiveCount,
        scriptErrors,
        ...cleanResult
      } = res;

      let escalation = cleanResult.escalation;
      if (escalation?.shouldEscalate) {
        if (
          escalation.reason === "empty_interactive_tree" &&
          !escalation.signals.includes("worker_spa:empty_dom_post_quiescence")
        ) {
          escalation = {
            ...escalation,
            signals: [
              ...escalation.signals,
              "worker_spa:empty_dom_post_quiescence",
            ],
          };
          this.lastPostQuiescenceEscalation = escalation;
        }
      } else if (typeof renderedNodeCount === "number") {
        const isEmptyPostQuiescence =
          renderedNodeCount === 0 ||
          ((visibleChars ?? 0) < 30 && (interactiveCount ?? 0) === 0);
        const hasScriptOrErrors =
          extractExecutableScripts(fetched.bodyText).hasExecutableScript ||
          (scriptErrors ?? 0) > 0;
        if (isEmptyPostQuiescence && hasScriptOrErrors) {
          escalation = {
            shouldEscalate: true,
            reason: "empty_interactive_tree",
            confidence: 0.92,
            detail: `Worker SPA settled with empty DOM post-quiescence (nodes=${renderedNodeCount}, visibleChars=${visibleChars ?? 0}, interactive=${interactiveCount ?? 0}, scriptErrors=${scriptErrors ?? 0})`,
            signals: ["worker_spa:empty_dom_post_quiescence"],
            recommendedTarget: "chrome-cdp",
          };
          this.lastPostQuiescenceEscalation = escalation;
        }
      }

      return {
        ...cleanResult,
        ...(escalation ? { escalation } : {}),
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
      };
    } catch (err: unknown) {
      if (err instanceof WorkerTerminatedError) {
        this.pool.destroyWorker(worker);
        this.worker = null;
        this.pool.ensureWarmPool();
        const escalation = this.crashToEscalation(err);
        this.lastHardEscalation = escalation;
        this.epoch += 1;
        const abortQuiescence: QuiescenceMetrics = {
          waitedMs: Math.round(performance.now() - start),
          pendingFetchesAtSettle: 0,
          mutationsSettled: false,
          softNavigated: false,
          reason: "aborted",
        };
        this.lastQuiescence = abortQuiescence;
        return {
          engine: "worker-spa",
          url: this.currentUrl,
          status: fetched.status,
          title: this.currentTitle,
          epoch: this.epoch,
          elapsedMs: Math.round((performance.now() - start) * 100) / 100,
          headers: fetched.headers,
          escalation,
          quiescence: abortQuiescence,
        };
      }
      throw err;
    }
  }

  async snapshot(
    opts: EngineSnapshotOptions = {},
  ): Promise<EngineSnapshotResult> {
    this.assertOpen();
    if (this.lastHardEscalation) {
      return {
        engine: "worker-spa",
        epoch: this.epoch,
        url: this.currentUrl,
        title: this.currentTitle,
        text: "",
        nodes: [],
        taintFlags: [],
        escalationHint: this.lastHardEscalation,
        elapsedMs: 0,
        estimatedTokens: 0,
      };
    }
    const worker = await this.ensureWorker();
    try {
      const snap = await worker.rpc<EngineSnapshotResult>(
        "snapshot",
        opts,
        this.opts.wallClockTimeoutMs,
        undefined,
        this.slotId,
      );
      if (!snap.escalationHint && this.lastPostQuiescenceEscalation) {
        return {
          ...snap,
          escalationHint: this.lastPostQuiescenceEscalation,
        };
      }
      return snap;
    } catch (err: unknown) {
      if (err instanceof WorkerTerminatedError) {
        this.pool.destroyWorker(worker);
        this.worker = null;
        this.pool.ensureWarmPool();
        const escalation = this.crashToEscalation(err);
        this.lastHardEscalation = escalation;
        return {
          engine: "worker-spa",
          epoch: this.epoch,
          url: this.currentUrl,
          title: this.currentTitle,
          text: "",
          nodes: [],
          taintFlags: [],
          escalationHint: escalation,
          elapsedMs: 0,
          estimatedTokens: 0,
        };
      }
      throw err;
    }
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    this.assertOpen();
    if (this.lastHardEscalation) {
      return {
        ok: false,
        engine: "worker-spa",
        url: this.currentUrl,
        epoch: this.epoch,
        requiresEscalation: this.lastHardEscalation,
        detail: this.lastHardEscalation.detail,
        elapsedMs: 0,
      };
    }

    const origin =
      this.currentUrl !== "about:blank"
        ? new URL(this.currentUrl).origin
        : "http://localhost";
    const worker = await this.ensureWorker();
    try {
      const outcome = await worker.rpc<
        EngineActionOutcome & { followUpUrl?: string }
      >(
        "act",
        cmd,
        this.opts.wallClockTimeoutMs,
        this.buildHostFetchHandler(origin),
        this.slotId,
      );

      if (outcome.followUpUrl) {
        const nav = await this.navigate(outcome.followUpUrl);
        return {
          ok: true,
          engine: "worker-spa",
          url: nav.url,
          epoch: nav.epoch,
          detail: `Followed link to ${nav.url}`,
          elapsedMs: outcome.elapsedMs + nav.elapsedMs,
          ...(nav.quiescence ? { quiescence: nav.quiescence } : {}),
          ...(nav.escalation ? { requiresEscalation: nav.escalation } : {}),
        };
      }

      this.currentUrl = outcome.url;
      this.epoch = outcome.epoch;
      if (outcome.ok) {
        this.lastPostQuiescenceEscalation = undefined;
      }
      return outcome;
    } catch (err: unknown) {
      if (err instanceof WorkerTerminatedError) {
        this.pool.destroyWorker(worker);
        this.worker = null;
        this.pool.ensureWarmPool();
        const escalation = this.crashToEscalation(err);
        this.lastHardEscalation = escalation;
        return {
          ok: false,
          engine: "worker-spa",
          url: this.currentUrl,
          epoch: this.epoch,
          requiresEscalation: escalation,
          detail: escalation.detail,
          elapsedMs: 0,
        };
      }
      throw err;
    }
  }

  async evaluate<T = unknown>(
    expression: string | ((arg: any) => T),
    arg?: unknown,
  ): Promise<T> {
    this.assertOpen();
    const worker = await this.ensureWorker();
    const serialized =
      typeof expression === "function"
        ? {
            expression:
              arg === undefined
                ? `(${expression.toString()})()`
                : `(${expression.toString()})(${JSON.stringify(arg)})`,
            arg: undefined,
          }
        : { expression, arg };
    return worker.rpc<T>(
      "evaluate",
      serialized,
      this.opts.wallClockTimeoutMs,
      undefined,
      this.slotId,
    );
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    this.assertOpen();
    const limit = opts?.limit ?? this.networkEntries.length;
    return {
      entries: this.networkEntries.slice(-limit).map((e) => ({ ...e })),
    };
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
    this.assertOpen();
    const entry = this.responseBodies.get(id);
    if (!entry) return { id };
    const maxBytes = opts?.maxBytes ?? this.opts.maxBytes;
    const rawBuf = Buffer.from(entry.body, "utf8");
    const sliced =
      rawBuf.byteLength > maxBytes
        ? rawBuf.subarray(0, maxBytes).toString("utf8")
        : entry.body;
    const truncated = entry.truncated || rawBuf.byteLength > maxBytes;
    let json: unknown;
    if (entry.mime?.includes("json")) {
      try {
        json = JSON.parse(sliced);
      } catch {
        // leave undefined
      }
    }
    return {
      id: entry.id,
      mime: entry.mime,
      status: entry.status,
      body: sliced,
      text: sliced,
      ...(json !== undefined ? { json } : {}),
      bytes: Math.min(entry.bytes, maxBytes),
      truncated,
    };
  }

  async inspectEscalation(): Promise<EscalationSentinelResult> {
    this.assertOpen();
    if (this.lastHardEscalation) return this.lastHardEscalation;
    if (this.worker?.alive) {
      try {
        const runtimeEsc = await this.worker.rpc<EscalationSentinelResult>(
          "inspectEscalation",
          null,
          this.opts.wallClockTimeoutMs,
          undefined,
          this.slotId,
        );
        if (runtimeEsc.shouldEscalate) {
          if (
            runtimeEsc.reason === "empty_interactive_tree" &&
            !runtimeEsc.signals.includes("worker_spa:empty_dom_post_quiescence")
          ) {
            return {
              ...runtimeEsc,
              signals: [
                ...runtimeEsc.signals,
                "worker_spa:empty_dom_post_quiescence",
              ],
            };
          }
          return runtimeEsc;
        }
        if (this.lastPostQuiescenceEscalation) {
          return this.lastPostQuiescenceEscalation;
        }
        return runtimeEsc;
      } catch (err: unknown) {
        if (err instanceof WorkerTerminatedError) {
          this.pool.destroyWorker(this.worker);
          this.worker = null;
          this.pool.ensureWarmPool();
          return this.crashToEscalation(err);
        }
        throw err;
      }
    }
    if (this.lastPostQuiescenceEscalation) {
      return this.lastPostQuiescenceEscalation;
    }
    return evaluateEscalationSignals({
      url: this.currentUrl,
      status: this.lastStatus,
      headers: this.lastHeaders,
      html: this.lastHtml,
    });
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    this.assertOpen();
    if (this.worker?.alive && !this.lastHardEscalation) {
      const data = await this.worker.rpc<WorkerDehydrateData>(
        "dehydrate",
        null,
        this.opts.wallClockTimeoutMs,
        undefined,
        this.slotId,
      );
      if (data.originStorage) {
        this.storage.setOrigin(data.originStorage);
      }
      if (
        data.nonHttpOnlyCookies?.length &&
        data.currentUrl !== "about:blank"
      ) {
        this.cookieJar.mergeNonHttpOnlyFromWorker(
          data.nonHttpOnlyCookies,
          new URL(data.currentUrl),
        );
      }
      this.currentUrl = data.currentUrl;
      this.currentTitle = data.title;
      if (data.historyStack?.length) {
        this.historyStack = data.historyStack;
      }
      return {
        schemaVersion: "1.0",
        sourceEngine: "worker-spa",
        timestampMs: Date.now(),
        currentUrl: data.currentUrl,
        ...((data.referrer ?? this.referrer)
          ? { referrer: data.referrer ?? this.referrer }
          : {}),
        ...(this.context.proxyBindingId
          ? { proxyBindingId: this.context.proxyBindingId }
          : {}),
        historyStack: data.historyStack,
        viewport: data.viewport,
        cookies: this.cookieJar.exportAll(),
        storage: this.storage.exportState(),
        ephemeralDomDraft: data.ephemeralDomDraft,
        taintManifest: data.taintManifest,
      };
    }

    return {
      schemaVersion: "1.0",
      sourceEngine: "worker-spa",
      timestampMs: Date.now(),
      currentUrl: this.currentUrl,
      ...(this.referrer ? { referrer: this.referrer } : {}),
      ...(this.context.proxyBindingId
        ? { proxyBindingId: this.context.proxyBindingId }
        : {}),
      historyStack: this.historyStack.map((h) => ({ ...h })),
      viewport: {
        ...this.context.viewport,
        userAgent: this.opts.userAgent,
      },
      cookies: this.cookieJar.exportAll(),
      storage: this.storage.exportState(),
      ephemeralDomDraft: {
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [],
      },
      taintManifest: [],
    };
  }

  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    this.assertOpen();
    if (bundle.schemaVersion !== "1.0") {
      throw new Error(
        `Unsupported PortableSessionBundle schemaVersion: ${String(bundle.schemaVersion)}`,
      );
    }
    if (bundle.cookies?.length) {
      this.cookieJar.importCookies(bundle.cookies);
    }
    if (bundle.storage) {
      this.storage.importState(bundle.storage);
    }
    if (bundle.historyStack?.length) {
      this.historyStack = bundle.historyStack.map((h) => ({ ...h }));
    }
    if (bundle.referrer) {
      this.referrer = bundle.referrer;
    }

    if (bundle.currentUrl && bundle.currentUrl !== "about:blank") {
      const targetUrl = new URL(bundle.currentUrl);
      const worker = await this.ensureWorker();
      await worker.rpc(
        "preHydrate",
        {
          originStorage: this.storage.getOrigin(targetUrl.origin),
          nonHttpOnlyCookies: this.cookieJar.getNonHttpOnlyForUrl(targetUrl),
          historyStack: this.historyStack,
          referrer: this.referrer,
          viewport: {
            width: bundle.viewport?.width ?? this.context.viewport.width,
            height: bundle.viewport?.height ?? this.context.viewport.height,
            deviceScaleFactor:
              bundle.viewport?.deviceScaleFactor ??
              this.context.viewport.deviceScaleFactor,
          },
        },
        this.opts.wallClockTimeoutMs,
        undefined,
        this.slotId,
      );

      await this.navigate(bundle.currentUrl, { waitUntil: "quiescent" });
    }

    if (
      (bundle.ephemeralDomDraft?.dirtyInputs?.length ||
        bundle.ephemeralDomDraft?.focusedSelector ||
        bundle.ephemeralDomDraft?.scrollPosition?.y ||
        bundle.taintManifest?.length) &&
      this.worker?.alive
    ) {
      const res = await this.worker.rpc<{ epoch: number }>(
        "replayDraft",
        {
          draft: bundle.ephemeralDomDraft,
          taintManifest: bundle.taintManifest,
        },
        this.opts.wallClockTimeoutMs,
        undefined,
        this.slotId,
      );
      if (res?.epoch) this.epoch = res.epoch;
    }
  }

  async fork(opts: ForkOptions = {}): Promise<WorkerSpaPage> {
    this.assertOpen();
    const branchId =
      opts.speculativeBranchId ?? `fork-${randomUUID().slice(0, 8)}`;
    const mode = opts.writeBarrier ?? opts.writeBarrierPolicy?.mode ?? "block";
    const writeBarrier = new HostWriteBarrier({
      branchId,
      parentPageId: this.id,
      mode,
      policy: opts.writeBarrierPolicy,
    });
    const clonedCookies = this.cookieJar.clone();
    const clonedStorage = this.storage.clone();

    let childSlotId = "main";
    let childWorker: PooledWorker | null = null;
    let childEpoch = this.epoch;

    if (this.worker && this.worker.alive) {
      childSlotId = `slot-${randomUUID().slice(0, 8)}`;
      const res = await this.worker.rpc<WorkerForkSlotResult>(
        "forkSlot",
        { fromSlotId: this.slotId, toSlotId: childSlotId },
        this.opts.wallClockTimeoutMs,
        undefined,
        this.slotId,
      );
      this.worker.retainSlot(childSlotId);
      childWorker = this.worker;
      childEpoch = res.epoch;
    }

    const childPage = new WorkerSpaPage(
      this.context,
      this.pool,
      clonedCookies,
      clonedStorage,
      { ...this.opts },
      {
        slotId: childSlotId,
        worker: childWorker,
        writeBarrier,
        branchId,
        parentPageId: this.id,
        currentUrl: this.currentUrl,
        currentTitle: this.currentTitle,
        referrer: this.referrer,
        epoch: childEpoch,
        historyStack: this.historyStack,
        lastHtml: this.lastHtml,
        lastStatus: this.lastStatus,
        lastHeaders: this.lastHeaders,
        lastHardEscalation: this.lastHardEscalation,
        lastQuiescence: this.lastQuiescence,
      },
    );
    this.context.registerPage(childPage);
    return childPage;
  }

  async inspectWriteBarrier(): Promise<ForkWriteBarrierReport> {
    if (this.closed && !this.forkDiscarded) {
      throw new Error(`WorkerSpaPage ${this.id} is closed`);
    }
    if (this.writeBarrier) {
      return this.writeBarrier.getReport();
    }
    return {
      branchId: this.id,
      policy: "allow",
      active: false,
      discarded: false,
      blockedCount: 0,
      recordedCount: 0,
      committedCount: 0,
      mutations: [],
    };
  }

  async commitWriteBarrierMutations(opts?: {
    ids?: string[];
    discardAfterCommit?: boolean;
  }): Promise<WriteBarrierCommitResult> {
    this.assertOpen();
    if (!this.writeBarrier) {
      return {
        branchId: this.id,
        committed: 0,
        failed: 0,
        outcomes: [],
      };
    }
    const candidates: StoredBarrierMutation[] =
      this.writeBarrier.getCommitCandidates(opts?.ids);
    const outcomes: WriteBarrierCommitResult["outcomes"] = [];
    let committed = 0;
    let failed = 0;

    for (const entry of candidates) {
      try {
        const fetched = await this.fetchWithHostPolicy(entry.rawUrl, {
          method: entry.record.method,
          headers: entry.replayHeaders,
          body: entry.replayBody,
          resourceType: "fetch",
          bypassWriteBarrier: true,
        });
        if (fetched.status >= 200 && fetched.status < 300) {
          this.writeBarrier.markCommitted(entry.record.id);
          committed += 1;
          outcomes.push({
            id: entry.record.id,
            method: entry.record.method,
            url: entry.record.url,
            ok: true,
            status: fetched.status,
          });
        } else {
          failed += 1;
          outcomes.push({
            id: entry.record.id,
            method: entry.record.method,
            url: entry.record.url,
            ok: false,
            status: fetched.status,
            error: `HTTP ${fetched.status}`,
          });
        }
      } catch (err: unknown) {
        failed += 1;
        outcomes.push({
          id: entry.record.id,
          method: entry.record.method,
          url: entry.record.url,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (opts?.discardAfterCommit) {
      await this.discardFork();
    }

    return {
      branchId: this.writeBarrier.branchId,
      committed,
      failed,
      outcomes,
    };
  }

  async discardFork(): Promise<ForkWriteBarrierReport> {
    if (this.closed && !this.forkDiscarded) {
      throw new Error(`WorkerSpaPage ${this.id} is closed`);
    }
    if (!this.forkDiscarded) {
      this.forkDiscarded = true;
      this.writeBarrier?.markDiscarded();
      await this.releaseWorkerSlot();
      this.context.unregisterPage(this.id);
    }
    return this.inspectWriteBarrier();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.releaseWorkerSlot();
    this.context.unregisterPage(this.id);
  }
}

export class WorkerSpaContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind = "worker-spa";
  readonly proxyBindingId?: string;
  readonly viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
  };

  private readonly pool: WorkerPool;
  private readonly opts: ResolvedWorkerSpaOpts;
  private readonly cookieJar = new WorkerCookieJar();
  private readonly storage = new WorkerOriginStorage();
  private readonly pages = new Map<string, WorkerSpaPage>();

  constructor(
    name: string,
    createOpts: CreateContextOptions | undefined,
    pool: WorkerPool,
    opts: ResolvedWorkerSpaOpts,
  ) {
    this.id = `wctx-${randomUUID().slice(0, 8)}`;
    this.name = name;
    this.proxyBindingId = createOpts?.proxyBindingId;
    this.viewport = {
      width: createOpts?.viewport?.width ?? opts.viewport.width,
      height: createOpts?.viewport?.height ?? opts.viewport.height,
      deviceScaleFactor:
        createOpts?.viewport?.deviceScaleFactor ??
        opts.viewport.deviceScaleFactor,
    };
    this.pool = pool;
    this.opts = opts;
  }

  async newPage(url?: string): Promise<WorkerSpaPage> {
    const page = new WorkerSpaPage(
      this,
      this.pool,
      this.cookieJar,
      this.storage,
      { ...this.opts, viewport: this.viewport },
    );
    this.pages.set(page.id, page);
    if (url) {
      await page.navigate(url);
    }
    return page;
  }

  registerPage(page: WorkerSpaPage): void {
    this.pages.set(page.id, page);
  }

  unregisterPage(pageId: string): void {
    this.pages.delete(pageId);
  }

  async listPages(): Promise<WorkerSpaPage[]> {
    return [...this.pages.values()];
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const page = pageId
      ? this.pages.get(pageId)
      : this.pages.values().next().value;
    if (page) {
      return page.dehydrate();
    }
    return {
      schemaVersion: "1.0",
      sourceEngine: "worker-spa",
      timestampMs: Date.now(),
      currentUrl: "about:blank",
      ...(this.proxyBindingId ? { proxyBindingId: this.proxyBindingId } : {}),
      historyStack: [],
      viewport: {
        ...this.viewport,
        userAgent: this.opts.userAgent,
      },
      cookies: this.cookieJar.exportAll(),
      storage: this.storage.exportState(),
      ephemeralDomDraft: {
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [],
      },
      taintManifest: [],
    };
  }

  async importBundle(bundle: PortableSessionBundle): Promise<WorkerSpaPage> {
    const page = await this.newPage();
    await page.hydrate(bundle);
    return page;
  }

  async close(): Promise<void> {
    for (const page of [...this.pages.values()]) {
      await page.close();
    }
    this.pages.clear();
  }
}

export class WorkerSpaEngine implements CairnEngine {
  readonly kind: EngineKind = "worker-spa";
  readonly displayName = "Cairn Worker-SPA Tier-1 Isolated Engine";
  readonly capabilities: EngineCapabilities = WORKER_SPA_CAPABILITIES;

  private readonly opts: ResolvedWorkerSpaOpts;
  readonly pool: WorkerPool;
  private readonly contexts = new Set<WorkerSpaContext>();

  constructor(options: WorkerSpaOptions = {}) {
    const maxWorkers = Math.max(1, options.maxWorkers ?? DEFAULT_MAX_WORKERS);
    const poolSize = Math.max(
      0,
      Math.min(maxWorkers, options.poolSize ?? DEFAULT_POOL_SIZE),
    );
    const maxOldSpaceMb = Math.max(
      16,
      Math.min(
        HARD_CAP_OLD_SPACE_MB,
        options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB,
      ),
    );

    const isolationMode = options.isolationMode ?? "process";
    this.opts = {
      isolationMode,
      poolSize,
      maxWorkers,
      maxOldSpaceMb,
      scriptTimeoutMs: options.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
      wallClockTimeoutMs:
        options.wallClockTimeoutMs ?? DEFAULT_WALL_CLOCK_TIMEOUT_MS,
      quiescenceWindowMs:
        options.quiescenceWindowMs ?? DEFAULT_QUIESCENCE_WINDOW_MS,
      quiescenceTimeoutMs:
        options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS,
      strictQuiescenceWallClock: options.strictQuiescenceWallClock ?? false,
      shortTimerThresholdMs:
        options.shortTimerThresholdMs ?? DEFAULT_SHORT_TIMER_THRESHOLD_MS,
      maxScripts: options.maxScripts ?? DEFAULT_MAX_SCRIPTS,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
      allowPrivateNetwork: options.allowPrivateNetwork ?? false,
      allowLoopback: options.allowLoopback,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
      viewport: {
        width: options.viewport?.width ?? 1280,
        height: options.viewport?.height ?? 720,
        deviceScaleFactor: options.viewport?.deviceScaleFactor ?? 1,
      },
      blockOccludedClicks: options.blockOccludedClicks ?? true,
      workerScriptPath:
        options.workerScriptPath ??
        fileURLToPath(new URL("./worker-spa-runtime.js", import.meta.url)),
      maxNavigationsPerWorker:
        options.maxNavigationsPerWorker ?? DEFAULT_MAX_NAVIGATIONS_PER_WORKER,
      recycleRssMb: options.recycleRssMb ?? DEFAULT_RECYCLE_RSS_MB,
      idleWorkerTtlMs: options.idleWorkerTtlMs ?? DEFAULT_IDLE_WORKER_TTL_MS,
    };

    this.capabilities =
      isolationMode === "thread"
        ? { ...WORKER_SPA_CAPABILITIES, processIsolated: false }
        : WORKER_SPA_CAPABILITIES;
    this.pool = new WorkerPool(this.opts);
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<WorkerSpaContext> {
    const ctx = new WorkerSpaContext(name, opts, this.pool, this.opts);
    this.contexts.add(ctx);
    return ctx;
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail?: string;
    estimatedMemoryMb?: number;
  }> {
    const stats = this.pool.getStats();
    const hostRssMb =
      Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    return {
      ok: true,
      detail: `worker-spa ready (mode=${this.opts.isolationMode}, contexts=${this.contexts.size}, warm=${stats.warmCount}, active=${stats.totalActive}, avgWorkerRss=${stats.avgRssMb}MB)`,
      estimatedMemoryMb: stats.avgRssMb > 0 ? stats.avgRssMb : hostRssMb,
    };
  }

  async dispose(): Promise<void> {
    for (const ctx of [...this.contexts]) {
      await ctx.close();
    }
    this.contexts.clear();
    await this.pool.dispose();
  }
}
