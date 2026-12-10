import { existsSync } from "node:fs";
import { readFile, readlink } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import type { CdpCall } from "./bridge.js";

export type TrustedChromiumKind = "chrome" | "brave" | "edge" | "chromium";

export type TrustedChromeMode = "dedicated" | "system";

export interface DevToolsActivePortInfo {
  port: number;
  wsPath: string;
  wsUrl: string;
  pid: number;
  hostname: string;
}

export interface ProcIdentity {
  cmdline?: string;
  comm?: string;
}

export interface ProbeDevToolsOptions {
  hostname?: string;
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: 0) => void;
  readProc?: (pid: number) => Promise<ProcIdentity | null>;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface TrustedChromeBridgeOptions extends ProbeDevToolsOptions {
  profileDir?: string;
  mode?: TrustedChromeMode;
  browserKind?: TrustedChromiumKind;
  wsUrl?: string;
  timeoutMs?: number;
  handshakeTimeoutMs?: number;
  scopeTargetsToManaged?: boolean;
  allowCookieAccess?: boolean;
  WebSocketImpl?: WebSocketConstructor;
}

const WS_OPEN = 1;

const BLOCKED_COOKIE_CDP_METHODS = new Set([
  "Network.getCookies",
  "Network.getAllCookies",
  "Storage.getCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Storage.setCookies",
  "Network.clearBrowserCookies",
  "Network.deleteCookies",
  "Storage.clearDataForOrigin",
  "DOMStorage.getDOMStorageItems",
]);

const BLOCKED_SCOPE_CDP_METHODS = new Set([
  "Target.attachToBrowserTarget",
  "Browser.close",
]);

const EXTRA_INFO_COOKIE_EVENTS = new Set([
  "Network.requestWillBeSentExtraInfo",
  "Network.responseReceivedExtraInfo",
]);

const CHROMIUM_PROCESS_RE =
  /(?:google-chrome|chrome|chromium|brave|msedge|microsoft-edge)/i;

function codedError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function systemBrowserDirs(
  homeDir: string,
): Record<TrustedChromiumKind, string> {
  return {
    chrome: join(homeDir, ".config", "google-chrome"),
    brave: join(homeDir, ".config", "BraveSoftware", "Brave-Browser"),
    edge: join(homeDir, ".config", "microsoft-edge"),
    chromium: join(homeDir, ".config", "chromium"),
  };
}

/**
 * Resolve the Chrome user-data-dir for Mode 1 (dedicated Cairn Trusted Chrome
 * space) or Mode 2 (user's existing system browser profile).
 */
export function resolveTrustedChromeProfileDir(
  mode: TrustedChromeMode,
  browserKind?: TrustedChromiumKind,
  homeDir: string = homedir(),
): string {
  if (mode === "dedicated") {
    return join(homeDir, ".local", "share", "cairn", "trusted-chrome");
  }
  const dirs = systemBrowserDirs(homeDir);
  if (browserKind) {
    return dirs[browserKind];
  }
  const order: TrustedChromiumKind[] = ["chrome", "brave", "edge", "chromium"];
  for (const kind of order) {
    if (existsSync(join(dirs[kind], "DevToolsActivePort"))) {
      return dirs[kind];
    }
  }
  for (const kind of order) {
    if (existsSync(dirs[kind])) {
      return dirs[kind];
    }
  }
  return dirs.chrome;
}

async function readLinuxProcIdentity(
  pid: number,
): Promise<ProcIdentity | null> {
  let cmdline: string | undefined;
  let comm: string | undefined;
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
    const cleaned = raw.replace(/\0+/g, " ").trim();
    if (cleaned) cmdline = cleaned;
  } catch {
    // /proc/<pid>/cmdline may be unreadable under restricted procfs mounts.
  }
  try {
    const raw = await readFile(`/proc/${pid}/comm`, "utf8");
    const cleaned = raw.trim();
    if (cleaned) comm = cleaned;
  } catch {
    // /proc/<pid>/comm may be unreadable under restricted procfs mounts.
  }
  if (!cmdline && !comm) return null;
  return { cmdline, comm };
}

function isChromiumProc(identity: ProcIdentity): boolean {
  const fields = [identity.cmdline, identity.comm].filter(
    (value): value is string => Boolean(value),
  );
  if (fields.length === 0) return true;
  return fields.some((field) => CHROMIUM_PROCESS_RE.test(field));
}

async function readSingletonLockValue(profileDir: string): Promise<string> {
  const lockPath = join(profileDir, "SingletonLock");
  try {
    return (await readlink(lockPath)).trim();
  } catch (error: any) {
    if (error?.code === "EINVAL") {
      try {
        return (await readFile(lockPath, "utf8")).trim();
      } catch {
        throw codedError(
          `SingletonLock is unreadable in ${profileDir}`,
          "E_SINGLETON_STALE",
        );
      }
    }
    throw codedError(
      `SingletonLock is missing in ${profileDir}`,
      "E_SINGLETON_STALE",
    );
  }
}

/**
 * Parse `<profileDir>/DevToolsActivePort` and validate `<profileDir>/SingletonLock`
 * hostname, PID liveness, and Chromium process identity before connecting.
 */
export async function probeDevToolsActivePort(
  profileDir: string,
  options: ProbeDevToolsOptions = {},
): Promise<DevToolsActivePortInfo> {
  const portFile = join(profileDir, "DevToolsActivePort");
  let rawPortFile: string;
  try {
    rawPortFile = await readFile(portFile, "utf8");
  } catch {
    throw codedError(
      `DevToolsActivePort is missing in ${profileDir}`,
      "E_DEVTOOLS_PORT_MISSING",
    );
  }

  const lines = rawPortFile
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw codedError(
      `DevToolsActivePort in ${profileDir} is malformed`,
      "E_DEVTOOLS_PORT_MISSING",
    );
  }

  const [portText, wsPath] = lines;
  if (!/^\d+$/.test(portText)) {
    throw codedError(
      `DevToolsActivePort port is invalid: ${portText}`,
      "E_DEVTOOLS_PORT_MISSING",
    );
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw codedError(
      `DevToolsActivePort port out of range: ${portText}`,
      "E_DEVTOOLS_PORT_MISSING",
    );
  }
  if (!wsPath.startsWith("/devtools/browser/") || /\s/.test(wsPath)) {
    throw codedError(
      `DevToolsActivePort WebSocket path is invalid: ${wsPath}`,
      "E_DEVTOOLS_PORT_MISSING",
    );
  }

  const lockValue = await readSingletonLockValue(profileDir);
  const dashIdx = lockValue.lastIndexOf("-");
  if (dashIdx <= 0) {
    throw codedError(
      `SingletonLock has invalid format: ${lockValue}`,
      "E_SINGLETON_STALE",
    );
  }
  const lockHostname = lockValue.slice(0, dashIdx);
  const pidText = lockValue.slice(dashIdx + 1);
  if (!/^\d+$/.test(pidText)) {
    throw codedError(
      `SingletonLock PID is invalid: ${lockValue}`,
      "E_SINGLETON_STALE",
    );
  }
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw codedError(
      `SingletonLock PID must be positive: ${pidText}`,
      "E_SINGLETON_STALE",
    );
  }

  const expectedHost = options.hostname ?? osHostname();
  if (lockHostname !== expectedHost) {
    throw codedError(
      `SingletonLock hostname mismatch (expected ${expectedHost}, got ${lockHostname})`,
      "E_SINGLETON_HOST_MISMATCH",
    );
  }

  const killFn = options.kill ?? ((p: number, sig: 0) => process.kill(p, sig));
  try {
    killFn(pid, 0);
  } catch (error: any) {
    if (error?.code === "EPERM") {
      throw codedError(
        `SingletonLock PID ${pid} belongs to another user (EPERM cross-UID)`,
        "E_SINGLETON_STALE",
      );
    }
    throw codedError(
      `SingletonLock PID ${pid} is not alive (${error?.code ?? "ESRCH"})`,
      "E_SINGLETON_STALE",
    );
  }

  const platform = options.platform ?? process.platform;
  if (platform === "linux" || options.readProc) {
    const procIdentity = await (options.readProc ?? readLinuxProcIdentity)(pid);
    if (procIdentity && !isChromiumProc(procIdentity)) {
      throw codedError(
        `SingletonLock PID ${pid} does not match a Chromium-family browser process`,
        "E_SINGLETON_STALE",
      );
    }
  }

  return {
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
    pid,
    hostname: lockHostname,
  };
}

function scrubExtraInfoEvent(message: any): any {
  const params = message?.params;
  if (!params || typeof params !== "object") return message;

  const nextParams: Record<string, unknown> = { ...params };
  if (
    params.headers &&
    typeof params.headers === "object" &&
    !Array.isArray(params.headers)
  ) {
    const cleanHeaders: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params.headers)) {
      const lower = key.toLowerCase();
      if (lower === "cookie" || lower === "set-cookie") continue;
      cleanHeaders[key] = value;
    }
    nextParams.headers = cleanHeaders;
  }
  if (typeof params.headersText === "string") {
    nextParams.headersText = params.headersText
      .split(/\r?\n/)
      .filter((line: string) => !/^(?:cookie|set-cookie)\s*:/i.test(line))
      .join("\r\n");
  }
  return { ...message, params: nextParams };
}

function decodeMessageData(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8",
    );
  }
  return String(data ?? "");
}

/**
 * Persistent WebSocket CDP bridge for a user's Trusted Chrome profile using
 * Chrome's official `DevToolsActivePort` opt-in endpoint, guarded by a
 * dual-lock target allowlist and credential/cookie firewall.
 */
export class TrustedChromeBridge {
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private ws?: WebSocketLike;
  private connectingPromise?: Promise<Record<string, unknown>>;
  private connected = false;
  private closed = false;
  private versionInfo?: Record<string, unknown>;
  private readonly cairnManagedTargetIds = new Set<string>();
  private readonly sessionToTargetId = new Map<string, string>();
  private readonly timeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly scopeTargetsToManaged: boolean;
  private readonly allowCookieAccess: boolean;

  onEvent: (event: any) => void = () => {};
  onClose?: (error?: Error) => void;

  constructor(private readonly options: TrustedChromeBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 1_500;
    this.scopeTargetsToManaged = options.scopeTargetsToManaged ?? true;
    this.allowCookieAccess = options.allowCookieAccess ?? false;
  }

  authorizeTarget(targetId: string): void {
    if (typeof targetId === "string" && targetId.length > 0) {
      this.cairnManagedTargetIds.add(targetId);
    }
  }

  getManagedTargetIds(): string[] {
    return Array.from(this.cairnManagedTargetIds);
  }

  probeDevToolsActivePort(
    profileDir: string = this.options.profileDir ??
      resolveTrustedChromeProfileDir(
        this.options.mode ?? "dedicated",
        this.options.browserKind,
      ),
  ): Promise<DevToolsActivePortInfo> {
    return probeDevToolsActivePort(profileDir, {
      hostname: this.options.hostname,
      platform: this.options.platform,
      kill: this.options.kill,
      readProc: this.options.readProc,
    });
  }

  connect(): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error("TrustedChromeBridge is closed"));
    }
    if (this.connected && this.ws && this.ws.readyState === WS_OPEN) {
      return Promise.resolve(this.versionInfo ?? {});
    }
    // Single-flight lock guarantees concurrent connect()/call() calls share
    // one WebSocket and trigger at most one Chrome remote-debugging prompt.
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = this.establishConnection().finally(() => {
      this.connectingPromise = undefined;
    });
    return this.connectingPromise;
  }

  private async establishConnection(): Promise<Record<string, unknown>> {
    const wsUrl =
      this.options.wsUrl ?? (await this.probeDevToolsActivePort()).wsUrl;
    const WebSocketCtor =
      this.options.WebSocketImpl ?? (globalThis as any).WebSocket;
    if (typeof WebSocketCtor !== "function") {
      throw new Error(
        "WebSocket implementation unavailable; Node.js >= 22 or WebSocketImpl option is required",
      );
    }

    const deadline = Date.now() + Math.max(1, this.handshakeTimeoutMs);
    const socket: WebSocketLike = new WebSocketCtor(wsUrl);
    this.ws = socket;

    try {
      await this.waitForSocketOpen(socket, Math.max(1, deadline - Date.now()));
      this.attachActiveListeners(socket);
      const remaining = Math.max(1, deadline - Date.now());
      const version = await this.sendRawRequest(
        socket,
        "Browser.getVersion",
        {},
        undefined,
        remaining,
      );
      if (this.closed) {
        throw new Error("TrustedChromeBridge closed during handshake");
      }
      this.versionInfo = version;
      this.connected = true;
      return version;
    } catch (error) {
      this.connected = false;
      this.rejectPending(
        error instanceof Error ? error : new Error(String(error)),
      );
      if (this.ws === socket) {
        this.ws = undefined;
      }
      try {
        socket.close();
      } catch {
        // Ignore socket teardown errors after failed handshake.
      }
      throw error;
    }
  }

  private waitForSocketOpen(
    socket: WebSocketLike,
    timeoutMs: number,
  ): Promise<void> {
    if (socket.readyState === WS_OPEN) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener?.("open", onOpen);
        socket.removeEventListener?.("error", onError);
        socket.removeEventListener?.("close", onClose);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (event: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason =
          event?.error?.message ??
          event?.message ??
          "WebSocket connection failed";
        reject(new Error(reason));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("WebSocket closed before opening"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `TrustedChromeBridge handshake timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);
    });
  }

  private attachActiveListeners(socket: WebSocketLike): void {
    socket.addEventListener("message", (event: any) => {
      if (this.ws !== socket || this.closed) return;
      this.handleRawMessage(decodeMessageData(event?.data ?? event));
    });
    socket.addEventListener("error", (event: any) => {
      if (this.ws !== socket) return;
      const reason =
        event?.error instanceof Error
          ? event.error
          : new Error(event?.message ?? "TrustedChromeBridge WebSocket error");
      this.close(reason);
    });
    socket.addEventListener("close", () => {
      if (this.ws !== socket) return;
      this.close(new Error("TrustedChromeBridge WebSocket closed"));
    });
  }

  private handleRawMessage(raw: string): void {
    if (!raw) return;
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      this.close(new Error("Invalid CDP response"));
      return;
    }

    if (typeof message?.id === "number") {
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        request.reject(
          Object.assign(new Error(message.error.message ?? "CDP error"), {
            code: message.error.code,
          }),
        );
      } else {
        request.resolve(message.result ?? {});
      }
      return;
    }

    this.processEvent(message);
  }

  private processEvent(message: any): void {
    const method = message?.method;
    const params = message?.params;

    if (method === "Target.targetCreated") {
      const targetInfo = params?.targetInfo;
      if (
        typeof targetInfo?.targetId === "string" &&
        typeof targetInfo?.openerId === "string" &&
        this.cairnManagedTargetIds.has(targetInfo.openerId)
      ) {
        this.cairnManagedTargetIds.add(targetInfo.targetId);
      }
    } else if (method === "Target.targetDestroyed") {
      if (typeof params?.targetId === "string") {
        this.pruneTarget(params.targetId);
      }
    } else if (method === "Target.attachedToTarget") {
      if (
        typeof params?.sessionId === "string" &&
        typeof params?.targetInfo?.targetId === "string" &&
        this.cairnManagedTargetIds.has(params.targetInfo.targetId)
      ) {
        this.sessionToTargetId.set(
          params.sessionId,
          params.targetInfo.targetId,
        );
      }
    } else if (method === "Target.detachedFromTarget") {
      if (typeof params?.sessionId === "string") {
        this.sessionToTargetId.delete(params.sessionId);
      }
    }

    const outgoing =
      !this.allowCookieAccess && EXTRA_INFO_COOKIE_EVENTS.has(method)
        ? scrubExtraInfoEvent(message)
        : message;
    this.onEvent(outgoing);
  }

  private pruneTarget(targetId: string): void {
    this.cairnManagedTargetIds.delete(targetId);
    for (const [sessionId, mappedTargetId] of this.sessionToTargetId) {
      if (mappedTargetId === targetId) {
        this.sessionToTargetId.delete(sessionId);
      }
    }
  }

  private sendRawRequest(
    socket: WebSocketLike,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<any> {
    if (this.closed || socket.readyState !== WS_OPEN) {
      return Promise.reject(
        new Error("TrustedChromeBridge WebSocket is closed"),
      );
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(
          JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }),
        );
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private validateOutgoingCall(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    if (!this.allowCookieAccess && BLOCKED_COOKIE_CDP_METHODS.has(method)) {
      throw codedError(
        `CDP method ${method} is blocked by TrustedChromeBridge credential policy`,
        "E_CDP_METHOD_BLOCKED",
      );
    }
    if (!this.scopeTargetsToManaged) return;

    if (BLOCKED_SCOPE_CDP_METHODS.has(method)) {
      throw codedError(
        `CDP method ${method} is blocked when target scoping is enabled`,
        "E_CDP_METHOD_BLOCKED",
      );
    }

    if (sessionId !== undefined && sessionId !== "") {
      const targetId = this.sessionToTargetId.get(sessionId);
      if (!targetId || !this.cairnManagedTargetIds.has(targetId)) {
        throw codedError(
          `Session ${sessionId} is not bound to a Cairn-managed target`,
          "E_TARGET_OUT_OF_SCOPE",
        );
      }
    }

    if (
      method === "Target.attachToTarget" ||
      method === "Target.closeTarget" ||
      method === "Target.activateTarget"
    ) {
      const targetId =
        typeof params.targetId === "string" ? params.targetId : "";
      if (!targetId || !this.cairnManagedTargetIds.has(targetId)) {
        throw codedError(
          `Target ${targetId || "(missing)"} is outside Cairn-managed scope`,
          "E_TARGET_OUT_OF_SCOPE",
        );
      }
    }

    if (method === "Target.detachFromTarget") {
      if (
        typeof params.sessionId === "string" &&
        !this.sessionToTargetId.has(params.sessionId)
      ) {
        throw codedError(
          `Session ${params.sessionId} is outside Cairn-managed scope`,
          "E_TARGET_OUT_OF_SCOPE",
        );
      }
      if (
        typeof params.targetId === "string" &&
        !this.cairnManagedTargetIds.has(params.targetId)
      ) {
        throw codedError(
          `Target ${params.targetId} is outside Cairn-managed scope`,
          "E_TARGET_OUT_OF_SCOPE",
        );
      }
    }
  }

  call: CdpCall = async (
    method,
    params = {},
    sessionId,
    timeoutMs = this.timeoutMs,
  ) => {
    if (this.closed) {
      throw new Error("TrustedChromeBridge is closed");
    }
    this.validateOutgoingCall(method, params, sessionId);

    await this.connect();
    if (this.closed || !this.ws) {
      throw new Error("TrustedChromeBridge is closed");
    }
    // Re-check after connect() in case target state changed while awaiting connection.
    this.validateOutgoingCall(method, params, sessionId);

    const result = await this.sendRawRequest(
      this.ws,
      method,
      params,
      sessionId,
      timeoutMs,
    );

    if (
      method === "Target.createTarget" &&
      typeof result?.targetId === "string"
    ) {
      this.cairnManagedTargetIds.add(result.targetId);
    } else if (
      method === "Target.attachToTarget" &&
      typeof result?.sessionId === "string" &&
      typeof params.targetId === "string"
    ) {
      this.sessionToTargetId.set(result.sessionId, params.targetId);
    } else if (
      method === "Target.closeTarget" &&
      typeof params.targetId === "string" &&
      result?.success !== false
    ) {
      this.pruneTarget(params.targetId);
    } else if (
      method === "Target.detachFromTarget" &&
      typeof params.sessionId === "string"
    ) {
      this.sessionToTargetId.delete(params.sessionId);
    } else if (
      method === "Target.getTargets" &&
      this.scopeTargetsToManaged &&
      Array.isArray(result?.targetInfos)
    ) {
      return {
        ...result,
        targetInfos: result.targetInfos.filter(
          (info: any) =>
            typeof info?.targetId === "string" &&
            this.cairnManagedTargetIds.has(info.targetId),
        ),
      };
    }

    return result;
  };

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  close(error: Error = new Error("TrustedChromeBridge closed")): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    const socket = this.ws;
    this.ws = undefined;
    try {
      this.onClose?.(error);
    } catch {
      // Caller onClose errors must not block pending request rejection.
    }
    this.rejectPending(error);
    try {
      socket?.close();
    } catch {
      // Ignore socket close errors on shutdown.
    }
  }
}
