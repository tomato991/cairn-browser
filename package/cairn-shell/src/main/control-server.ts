import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type * as T from "./types.js";

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_BACKLOG = 16 * 1024 * 1024;

export class ControlRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "ControlRpcError"; this.code = code; }
}

export interface ControlHandlers {
  ping: () => Promise<T.PingResult> | T.PingResult;
  getState: () => Promise<T.ShellState> | T.ShellState;
  createTab: (p: T.CreateTabParams) => Promise<T.CreateTabResult> | T.CreateTabResult;
  bindTarget: (p: T.BindTargetParams) => Promise<{ ok: true }> | { ok: true };
  closeTab: (p: T.CloseTabParams) => Promise<T.CloseTabResult> | T.CloseTabResult;
  activateTab: (p: T.ActivateTabParams) => Promise<T.ActivateTabResult> | T.ActivateTabResult;
  focusWindow: (p: T.FocusWindowParams) => Promise<T.FocusWindowResult> | T.FocusWindowResult;
  newWindow: (p: T.NewWindowParams) => Promise<T.CreateTabResult> | T.CreateTabResult;
  setTheme: (p: T.SetThemeParams) => Promise<T.SetThemeResult> | T.SetThemeResult;
  setSpaceState: (p: T.SetSpaceStateParams) => Promise<{ ok: true }> | { ok: true };
  setHandOff: (p: T.SetHandOffParams) => Promise<{ ok: true }> | { ok: true };
  closeSpace: (p: T.CloseSpaceParams) => Promise<T.CloseSpaceResult> | T.CloseSpaceResult;
  openOverlay: (p: T.OpenOverlayParams) => Promise<{ ok: true }> | { ok: true };
  getOverlayCapabilities?: () => { overlayProtocol: 1; backend: "electron_shell"; modeLabel: "ELECTRON_SHELL"; capabilities: string[] };
  setAgentOverlay?: (p: T.SetAgentOverlayParams) => { ok: boolean; reason?: string; state: T.AgentOverlaySnapshot };
  controlTask?: (p: T.ShellControlTaskParams) => { ok: boolean; status: string; releaseClaim?: boolean; closeTargetsAllowed?: boolean; state: T.AgentOverlaySnapshot };
}

export class ControlServer {
  readonly sockPath: string;
  private readonly handlers: ControlHandlers;
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();

  constructor(sockPath: string, handlers: ControlHandlers) { this.sockPath = sockPath; this.handlers = handlers; }

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.sockPath), { recursive: true, mode: 0o700 });
    try { if (existsSync(this.sockPath)) unlinkSync(this.sockPath); } catch { /* Unlink race. */ }
    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => { server.off("listening", onListening); reject(err); };
      const onListening = () => {
        server.off("error", onError);
        try { chmodSync(this.sockPath, 0o600); resolve(); } catch (err) { reject(err); }
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.sockPath);
    });
  }

  hasConnectedClients(): boolean {
    for (const sock of this.clients) if (!sock.destroyed && sock.writable) return true;
    return false;
  }

  emitEvent(event: string, data: unknown): void {
    const line = `${JSON.stringify({ event, data })}\n`;
    for (const sock of this.clients) {
      if (!sock.destroyed && sock.writable && sock.writableLength <= MAX_WRITE_BACKLOG) {
        try { sock.write(line); } catch { /* Cleaned on close event. */ }
      }
    }
  }

  emitEventAndFlush(event: string, data: unknown, maxWaitMs = 4): Promise<void> {
    const line = `${JSON.stringify({ event, data })}\n`;
    const pendingWrites: Promise<void>[] = [];
    for (const sock of this.clients) {
      if (!sock.destroyed && sock.writable && sock.writableLength <= MAX_WRITE_BACKLOG) {
        pendingWrites.push(new Promise<void>((resolve) => {
          try {
            sock.write(line, () => resolve());
          } catch {
            resolve();
          }
        }));
      }
    }
    if (pendingWrites.length === 0) return Promise.resolve();
    const allFlushed = Promise.all(pendingWrites).then(() => new Promise<void>((resolve) => setImmediate(resolve)));
    const capMs = Math.max(0, maxWaitMs);
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, capMs);
      timer.unref?.();
      void allFlushed.then(done);
    });
  }

  async close(): Promise<void> {
    for (const sock of this.clients) { try { sock.destroy(); } catch { /* Ignore destroy errors. */ } }
    this.clients.clear();
    const srv = this.server;
    this.server = null;
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
    try { if (existsSync(this.sockPath)) unlinkSync(this.sockPath); } catch { /* Cleanup race. */ }
  }

  private handleConnection(socket: Socket): void {
    this.clients.add(socket);
    let chunks: Buffer[] = [];
    let totalBytes = 0;
    let closed = false;

    const failOversized = () => {
      closed = true; chunks = []; totalBytes = 0;
      const errLine = `${JSON.stringify({ id: null, ok: false, error: { code: "FRAME_TOO_LARGE", message: "NDJSON line exceeded 4 MiB limit" } })}\n`;
      try {
        if (!socket.destroyed && socket.writable) socket.end(errLine, () => socket.destroy());
        else socket.destroy();
      } catch { socket.destroy(); }
    };

    const drop = () => this.clients.delete(socket);
    socket.on("close", drop);
    socket.on("error", drop);
    socket.on("data", (chunk: Buffer) => {
      if (closed || chunk.length === 0) return;
      if (!chunk.includes(0x0a)) {
        chunks.push(chunk); totalBytes += chunk.length;
        if (totalBytes > MAX_LINE_BYTES) failOversized();
        return;
      }
      const buf = chunks.length > 0 ? Buffer.concat([...chunks, chunk], totalBytes + chunk.length) : chunk;
      chunks = []; totalBytes = 0;
      let offset = 0;
      while (offset < buf.length) {
        const nl = buf.indexOf(0x0a, offset);
        if (nl === -1) {
          const rem = buf.subarray(offset);
          if (rem.length > MAX_LINE_BYTES) { failOversized(); return; }
          chunks = [rem]; totalBytes = rem.length;
          return;
        }
        const end = nl > offset && buf[nl - 1] === 0x0d ? nl - 1 : nl;
        if (end - offset > MAX_LINE_BYTES) { failOversized(); return; }
        const line = buf.toString("utf8", offset, end).trim();
        offset = nl + 1;
        if (line.length > 0) this.dispatchLine(socket, line);
      }
    });
  }

  private dispatchLine(socket: Socket, rawLine: string): void {
    let parsed: Partial<T.RpcRequest>;
    try { parsed = JSON.parse(rawLine) as Partial<T.RpcRequest>; }
    catch { this.writeResponse(socket, { id: null, ok: false, error: { code: "PARSE_ERROR", message: "Invalid JSON frame" } }); return; }

    const id = typeof parsed?.id === "number" || typeof parsed?.id === "string" ? parsed.id : null;
    const method = typeof parsed?.method === "string" ? parsed.method : "";
    const params = parsed?.params && typeof parsed.params === "object" && !Array.isArray(parsed.params) ? parsed.params : {};
    if (!method || !Object.hasOwn(this.handlers, method)) {
      this.writeResponse(socket, { id, ok: false, error: { code: "METHOD_NOT_FOUND", message: `Unknown RPC method: ${method || "<empty>"}` } });
      return;
    }
    const sendErr = (err: unknown) => {
      const code = err instanceof ControlRpcError ? err.code : typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "INTERNAL_ERROR";
      this.writeResponse(socket, { id, ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } });
    };
    try {
      const out = (this.handlers[method as keyof ControlHandlers] as (p: Record<string, unknown>) => Promise<unknown> | unknown)(params);
      if (out && typeof (out as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(out).then((result) => this.writeResponse(socket, { id, ok: true, result }), sendErr);
      } else {
        this.writeResponse(socket, { id, ok: true, result: out });
      }
    } catch (err) { sendErr(err); }
  }

  private writeResponse(socket: Socket, response: T.RpcResponse): void {
    if (socket.destroyed || !socket.writable) return;
    try { socket.write(`${JSON.stringify(response)}\n`); } catch { /* Write after close. */ }
  }
}
