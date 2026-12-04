import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const DEFAULT_DISCOVER_MAX_BYTES = 4 * 1024 * 1024;
const CLOSE_GRACE_MS = 1_000;

export type WsLiteState = "CONNECTING" | "OPEN" | "CLOSING" | "CLOSED";

export interface WsLiteOptions {
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
  maxPayloadBytes?: number;
  onMessage?: (data: string | Buffer, isBinary: boolean) => void;
}

export interface WsCloseInfo {
  code: number;
  reason: string;
}

function buildMaskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) {
    headerLen = 4;
  } else if (len > 65535) {
    headerLen = 10;
  }

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = randomBytes(4);
  mask.copy(frame, headerLen);
  const dataOffset = headerLen + 4;
  for (let i = 0; i < len; i += 1) {
    frame[dataOffset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

function normalizeWsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError(`Invalid WebSocket URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(
      `Unsupported WebSocket protocol "${parsed.protocol}" (expected ws: or wss:)`,
    );
  }
  return parsed;
}

/**
 * Zero-dependency RFC 6455 WebSocket client built on `node:http`/`node:https`
 * and `node:crypto`, supporting custom upgrade headers, masked client frames,
 * fragmented messages, ping/pong, close handshake, and connect timeouts.
 */
export class WsLiteClient extends EventEmitter {
  readonly url: string;
  readonly #parsedUrl: URL;
  readonly #headers: Record<string, string>;
  readonly #connectTimeoutMs: number;
  readonly #maxPayloadBytes: number;

  #state: WsLiteState = "CONNECTING";
  #socket: Duplex | null = null;
  #req: http.ClientRequest | null = null;
  #rxBuffer: Buffer = Buffer.alloc(0);
  #fragOpcode: number | null = null;
  #fragChunks: Buffer[] = [];
  #fragBytes = 0;
  #closeSent = false;
  #closeEmitted = false;
  #closeInfo: WsCloseInfo = { code: 1005, reason: "" };
  #closeWaiters: Array<() => void> = [];
  #closeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string, opts: WsLiteOptions = {}) {
    super();
    this.#parsedUrl = normalizeWsUrl(url);
    this.url = this.#parsedUrl.toString();
    this.#headers = { ...(opts.headers ?? {}) };
    this.#connectTimeoutMs =
      opts.connectTimeoutMs && opts.connectTimeoutMs > 0
        ? opts.connectTimeoutMs
        : DEFAULT_CONNECT_TIMEOUT_MS;
    this.#maxPayloadBytes =
      opts.maxPayloadBytes && opts.maxPayloadBytes > 0
        ? opts.maxPayloadBytes
        : DEFAULT_MAX_PAYLOAD_BYTES;

    if (opts.onMessage) {
      this.on("message", opts.onMessage);
    }
  }

  get state(): WsLiteState {
    return this.#state;
  }

  get isOpen(): boolean {
    return this.#state === "OPEN";
  }

  async connect(): Promise<void> {
    if (this.#state === "OPEN") return;
    if (this.#state !== "CONNECTING") {
      throw new Error(`Cannot connect WebSocket in state ${this.#state}`);
    }

    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(`${wsKey}${WS_MAGIC_GUID}`)
      .digest("base64");

    const isSecure = this.#parsedUrl.protocol === "wss:";
    const transport = isSecure ? https : http;
    const defaultPort = isSecure ? 443 : 80;
    const port = this.#parsedUrl.port
      ? Number(this.#parsedUrl.port)
      : defaultPort;
    const path = `${this.#parsedUrl.pathname || "/"}${this.#parsedUrl.search}`;

    const mergedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.#headers)) {
      if (v !== undefined && v !== null) {
        mergedHeaders[k] = String(v);
      }
    }
    const hasHeader = (name: string): boolean =>
      Object.keys(mergedHeaders).some(
        (k) => k.toLowerCase() === name.toLowerCase(),
      );

    if (!hasHeader("host")) {
      mergedHeaders.Host = this.#parsedUrl.host;
    }
    mergedHeaders.Connection = "Upgrade";
    mergedHeaders.Upgrade = "websocket";
    mergedHeaders["Sec-WebSocket-Version"] = "13";
    mergedHeaders["Sec-WebSocket-Key"] = wsKey;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#state = "CLOSED";
        try {
          req.destroy();
        } catch {}
        try {
          this.#socket?.destroy();
        } catch {}
        this.#req = null;
        this.#socket = null;
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(
          new Error(
            `WebSocket connection timed out after ${this.#connectTimeoutMs}ms (${this.url})`,
          ),
        );
      }, this.#connectTimeoutMs);
      timer.unref?.();

      const req = transport.request({
        hostname: this.#parsedUrl.hostname.replace(/^\[|\]$/g, ""),
        port,
        path,
        method: "GET",
        headers: mergedHeaders,
      });
      this.#req = req;

      req.on("error", (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });

      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        fail(
          new Error(
            `WebSocket upgrade rejected with HTTP ${status} (${this.url})`,
          ),
        );
      });

      req.on("upgrade", (res, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        const upgradeHeader = String(res.headers.upgrade ?? "").toLowerCase();
        const acceptHeader = String(res.headers["sec-websocket-accept"] ?? "");
        if (upgradeHeader !== "websocket") {
          socket.destroy();
          fail(
            new Error(
              `Invalid WebSocket upgrade header "${upgradeHeader}" (${this.url})`,
            ),
          );
          return;
        }
        if (acceptHeader !== expectedAccept) {
          socket.destroy();
          fail(
            new Error(
              `Invalid Sec-WebSocket-Accept handshake digest (${this.url})`,
            ),
          );
          return;
        }

        settled = true;
        clearTimeout(timer);
        this.#req = null;
        this.#socket = socket;
        this.#state = "OPEN";

        socket.on("data", (chunk: Buffer) => {
          this.#onData(chunk);
        });
        socket.on("error", (err) => {
          if (this.listenerCount("error") > 0) {
            this.emit("error", err);
          }
          this.#finalizeClose(1006, err.message);
        });
        socket.on("close", () => {
          this.#finalizeClose(this.#closeInfo.code, this.#closeInfo.reason);
        });

        resolve();
        if (head && head.length > 0) {
          queueMicrotask(() => {
            if (this.#state === "OPEN" || this.#state === "CLOSING") {
              this.#onData(head);
            }
          });
        }
      });

      req.end();
    });
  }

  sendText(text: string): void {
    this.send(text, false);
  }

  send(data: string | Buffer, isBinary?: boolean): void {
    if (this.#state !== "OPEN" || !this.#socket) {
      throw new Error(`Cannot send on WebSocket in state ${this.#state}`);
    }
    const binary = isBinary ?? Buffer.isBuffer(data);
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const opcode = binary ? 0x2 : 0x1;
    this.#socket.write(buildMaskedFrame(opcode, payload, true));
  }

  async ping(
    data: string | Buffer = Buffer.alloc(0),
    timeoutMs = 5_000,
  ): Promise<void> {
    if (this.#state !== "OPEN" || !this.#socket) {
      throw new Error(`Cannot ping WebSocket in state ${this.#state}`);
    }
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    if (payload.length > 125) {
      throw new RangeError("WebSocket ping payload must be <= 125 bytes");
    }

    await new Promise<void>((resolve, reject) => {
      const onPong = (pongBuf: Buffer) => {
        if (pongBuf.equals(payload)) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        reject(new Error("WebSocket closed before pong arrived"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`WebSocket ping timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        this.off("pong", onPong);
        this.off("close", onClose);
      };

      this.on("pong", onPong);
      this.once("close", onClose);
      this.#socket!.write(buildMaskedFrame(0x9, payload, true));
    });
  }

  async close(code = 1000, reason = ""): Promise<void> {
    if (this.#state === "CLOSED") return;
    if (this.#state === "CONNECTING") {
      this.terminate();
      return;
    }

    this.#state = "CLOSING";
    this.#sendCloseFrame(code, reason);

    await new Promise<void>((resolve) => {
      if (this.#state === "CLOSED") {
        resolve();
        return;
      }
      this.#closeWaiters.push(resolve);
      if (!this.#closeTimer) {
        this.#closeTimer = setTimeout(() => {
          this.terminate();
        }, CLOSE_GRACE_MS);
        this.#closeTimer.unref?.();
      }
    });
  }

  terminate(): void {
    if (this.#closeTimer) {
      clearTimeout(this.#closeTimer);
      this.#closeTimer = null;
    }
    try {
      this.#req?.destroy();
    } catch {}
    this.#req = null;
    try {
      this.#socket?.destroy();
    } catch {}
    this.#finalizeClose(1006, "terminated");
  }

  #sendCloseFrame(code: number, reason: string): void {
    if (this.#closeSent || !this.#socket || this.#socket.destroyed) return;
    this.#closeSent = true;
    const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.#socket.write(buildMaskedFrame(0x8, payload, true));
    } catch {
      // Socket may already be half-closed.
    }
  }

  #protocolError(code: number, message: string): void {
    this.#closeInfo = { code, reason: message };
    this.#sendCloseFrame(code, message);
    if (this.listenerCount("error") > 0) {
      this.emit("error", new Error(message));
    }
    try {
      this.#socket?.destroy();
    } catch {}
    this.#finalizeClose(code, message);
  }

  #finalizeClose(code: number, reason: string): void {
    if (this.#closeTimer) {
      clearTimeout(this.#closeTimer);
      this.#closeTimer = null;
    }
    this.#state = "CLOSED";
    this.#socket = null;
    this.#rxBuffer = Buffer.alloc(0);
    this.#fragChunks = [];
    this.#fragOpcode = null;
    this.#fragBytes = 0;

    if (!this.#closeEmitted) {
      this.#closeEmitted = true;
      this.emit("close", code, reason);
    }
    const waiters = this.#closeWaiters.splice(0);
    for (const wake of waiters) {
      wake();
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#state === "CLOSED") return;
    this.#rxBuffer =
      this.#rxBuffer.length === 0
        ? chunk
        : Buffer.concat([this.#rxBuffer, chunk]);

    while (this.#rxBuffer.length >= 2) {
      const b0 = this.#rxBuffer[0]!;
      const b1 = this.#rxBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.#protocolError(1002, "Unexpected RSV bits in WebSocket frame");
        return;
      }

      if (payloadLen === 126) {
        if (this.#rxBuffer.length < 4) return;
        payloadLen = this.#rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.#rxBuffer.length < 10) return;
        const bigLen = this.#rxBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.#maxPayloadBytes)) {
          this.#protocolError(1009, "WebSocket frame exceeds maxPayloadBytes");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.#maxPayloadBytes) {
        this.#protocolError(1009, "WebSocket frame exceeds maxPayloadBytes");
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.#rxBuffer.length < offset + maskLen + payloadLen) {
        return;
      }

      let payload = this.#rxBuffer.subarray(
        offset + maskLen,
        offset + maskLen + payloadLen,
      );
      if (masked) {
        const maskKey = this.#rxBuffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.#rxBuffer = this.#rxBuffer.subarray(offset + maskLen + payloadLen);

      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          this.#protocolError(1002, "Invalid WebSocket control frame");
          return;
        }
        if (opcode === 0x8) {
          const closeCode =
            payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const closeReason =
            payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
          this.#closeInfo = { code: closeCode, reason: closeReason };
          this.#sendCloseFrame(closeCode, closeReason);
          try {
            this.#socket?.end();
          } catch {}
          this.#finalizeClose(closeCode, closeReason);
          return;
        }
        if (opcode === 0x9) {
          if (this.#state === "OPEN" && this.#socket) {
            this.#socket.write(buildMaskedFrame(0xa, payload, true));
          }
          this.emit("ping", payload);
          continue;
        }
        if (opcode === 0xa) {
          this.emit("pong", payload);
          continue;
        }
        this.#protocolError(1002, `Unknown WebSocket control opcode ${opcode}`);
        return;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.#fragOpcode !== null) {
          this.#protocolError(
            1002,
            "Received new data frame before previous fragmented message finished",
          );
          return;
        }
        if (fin) {
          const isBinary = opcode === 0x2;
          this.emit(
            "message",
            isBinary ? payload : payload.toString("utf8"),
            isBinary,
          );
        } else {
          this.#fragOpcode = opcode;
          this.#fragChunks = [payload];
          this.#fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (this.#fragOpcode === null) {
          this.#protocolError(1002, "Unexpected WebSocket continuation frame");
          return;
        }
        this.#fragBytes += payload.length;
        if (this.#fragBytes > this.#maxPayloadBytes) {
          this.#protocolError(
            1009,
            "Fragmented WebSocket message exceeds maxPayloadBytes",
          );
          return;
        }
        this.#fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.#fragChunks);
          const isBinary = this.#fragOpcode === 0x2;
          this.#fragOpcode = null;
          this.#fragChunks = [];
          this.#fragBytes = 0;
          this.emit(
            "message",
            isBinary ? full : full.toString("utf8"),
            isBinary,
          );
        }
        continue;
      }

      this.#protocolError(1002, `Unsupported WebSocket opcode ${opcode}`);
      return;
    }
  }
}

export async function connectWebSocket(
  url: string,
  opts: WsLiteOptions = {},
): Promise<WsLiteClient> {
  const client = new WsLiteClient(url, opts);
  await client.connect();
  return client;
}

/**
 * Fetch and parse JSON from an HTTP/HTTPS endpoint (e.g. CDP `/json/version`
 * or `/json/list`) with strict timeout and byte limits.
 */
export async function discoverJsonEndpoint<T = unknown>(
  rawUrl: string,
  timeoutMs = 5_000,
  headers: Record<string, string> = {},
): Promise<T> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError(`Invalid discovery URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported discovery URL protocol "${parsed.protocol}" (expected http: or https:)`,
    );
  }

  const isSecure = parsed.protocol === "https:";
  const transport = isSecure ? https : http;
  const port = parsed.port ? Number(parsed.port) : isSecure ? 443 : 80;
  const effectiveTimeout = timeoutMs > 0 ? timeoutMs : 5_000;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        req.destroy();
      } catch {}
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(
        new Error(
          `Endpoint discovery timed out after ${effectiveTimeout}ms (${parsed.href})`,
        ),
      );
    }, effectiveTimeout);
    timer.unref?.();

    const req = transport.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port,
        path: `${parsed.pathname || "/"}${parsed.search}`,
        method: "GET",
        headers: {
          Accept: "application/json",
          ...headers,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          fail(
            new Error(
              `Endpoint discovery failed with HTTP ${status} (${parsed.href})`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > DEFAULT_DISCOVER_MAX_BYTES) {
            fail(
              new Error(
                `Discovery response exceeded byte limit (${parsed.href})`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => {
          fail(err instanceof Error ? err : new Error(String(err)));
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve(JSON.parse(text) as T);
          } catch (err) {
            reject(
              new Error(
                `Invalid JSON from ${parsed.href}: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      },
    );

    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
    req.end();
  });
}
