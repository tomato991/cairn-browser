import { unlinkSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { LinuxBridge, type CdpCall, type CdpTransport } from "./bridge.js";

const RETRY_DELAYS_MS = [2, 4, 8, 12, 20, 50];

export interface UnixCdpTransportOptions {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  delimiter?: "\0" | "\n";
  unlinkOnClose?: boolean;
  signal?: AbortSignal;
  verifySocket?: () => void;
}

/**
 * CDP transport over an AF_UNIX SOCK_STREAM connection, delegating framing,
 * request correlation, timeouts, and EGO_BROWSER_RESTARTED tagging to LinuxBridge.
 */
export class UnixCdpTransport implements CdpTransport {
  private readonly bridge: LinuxBridge;
  private readonly socketPath?: string;
  private readonly unlinkOnClose: boolean;
  private cleanedUp = false;

  constructor(
    private readonly socket: Socket,
    options: UnixCdpTransportOptions & { socketPath?: string } = {},
  ) {
    this.socketPath = options.socketPath;
    this.unlinkOnClose = options.unlinkOnClose === true;
    this.bridge = new LinuxBridge(
      socket,
      socket,
      options.requestTimeoutMs,
      options.delimiter ?? "\0",
    );
    // Ensure abrupt socket teardown without a prior FIN/error still closes the bridge.
    socket.once("close", () => this.close());
  }

  get onEvent(): (event: any) => void {
    return this.bridge.onEvent;
  }

  set onEvent(handler: (event: any) => void) {
    this.bridge.onEvent = handler;
  }

  get onClose(): ((error?: Error) => void) | undefined {
    return this.bridge.onClose;
  }

  set onClose(handler: ((error?: Error) => void) | undefined) {
    this.bridge.onClose = handler;
  }

  call: CdpCall = (method, params, sessionId, timeoutMs) =>
    this.bridge.call(method, params, sessionId, timeoutMs);

  close(error?: Error): void {
    this.bridge.close(error);
    if (!this.socket.destroyed) this.socket.destroy();
    this.cleanupSocketFiles();
  }

  private cleanupSocketFiles(): void {
    if (this.cleanedUp || !this.unlinkOnClose || !this.socketPath) return;
    this.cleanedUp = true;
    for (const candidate of [this.socketPath, `${this.socketPath}.lock`]) {
      try {
        unlinkSync(candidate);
      } catch {
        // Best-effort cleanup; ignore missing or already-unlinked files.
      }
    }
  }
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason ? reason : "Unix CDP connect aborted",
  );
  err.name = "AbortError";
  return err;
}

function connectOnce(
  socketPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("error", onError);
      socket.removeListener("connect", onConnect);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      const err = new Error(
        `Timed out connecting to Unix CDP socket ${socketPath} after ${timeoutMs}ms`,
      );
      (err as NodeJS.ErrnoException).code = "ETIMEDOUT";
      fail(err);
    }, timeoutMs);
    timer.unref?.();

    const onError = (err: Error) => fail(err);
    const onAbort = () => fail(abortError(signal!));
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    socket.once("error", onError);
    socket.once("connect", onConnect);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Connect to a Unix-domain CDP socket with short exponential backoff while the
 * browser process binds and listens on `--cairn-cdp-socket`.
 */
export async function connectUnixCdpTransport(
  socketPath: string,
  options: UnixCdpTransportOptions = {},
): Promise<UnixCdpTransport> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const deadline = Date.now() + connectTimeoutMs;
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) throw abortError(options.signal);
    options.verifySocket?.();
    const remaining = Math.max(1, deadline - Date.now());
    try {
      const socket = await connectOnce(socketPath, remaining, options.signal);
      return new UnixCdpTransport(socket, { ...options, socketPath });
    } catch (error: any) {
      const retryable =
        error?.code === "ENOENT" || error?.code === "ECONNREFUSED";
      if (!retryable || Date.now() >= deadline || options.signal?.aborted) {
        throw error;
      }
      const backoff =
        RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
      const waitMs = Math.min(backoff, Math.max(1, deadline - Date.now()));
      await delayWithSignal(waitMs, options.signal);
    }
  }
}
