import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type {
  ActivateTabParams,
  ActivateTabResult,
  BindTargetParams,
  CloseSpaceParams,
  CloseSpaceResult,
  CloseTabParams,
  CloseTabResult,
  CreateTabParams,
  CreateTabResult,
  FocusWindowParams,
  FocusWindowResult,
  NewWindowParams,
  OpenOverlayParams,
  PingResult,
  RpcErrorResponse,
  RpcPushEvent,
  RpcRequest,
  RpcResponse,
  SetHandOffParams,
  SetSpaceStateParams,
  SetThemeParams,
  SetThemeResult,
  ShellState,
} from "./types.js";

const MAX_LINE_BYTES = 4 * 1024 * 1024;

export class ControlRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ControlRpcError";
    this.code = code;
  }
}

export interface ControlHandlers {
  ping: () => Promise<PingResult> | PingResult;
  getState: () => Promise<ShellState> | ShellState;
  createTab: (params: CreateTabParams) => Promise<CreateTabResult> | CreateTabResult;
  bindTarget: (params: BindTargetParams) => Promise<{ ok: true }> | { ok: true };
  closeTab: (params: CloseTabParams) => Promise<CloseTabResult> | CloseTabResult;
  activateTab: (params: ActivateTabParams) => Promise<ActivateTabResult> | ActivateTabResult;
  focusWindow: (params: FocusWindowParams) => Promise<FocusWindowResult> | FocusWindowResult;
  newWindow: (params: NewWindowParams) => Promise<CreateTabResult> | CreateTabResult;
  setTheme: (params: SetThemeParams) => Promise<SetThemeResult> | SetThemeResult;
  setSpaceState: (params: SetSpaceStateParams) => Promise<{ ok: true }> | { ok: true };
  setHandOff: (params: SetHandOffParams) => Promise<{ ok: true }> | { ok: true };
  closeSpace: (params: CloseSpaceParams) => Promise<CloseSpaceResult> | CloseSpaceResult;
  openOverlay: (params: OpenOverlayParams) => Promise<{ ok: true }> | { ok: true };
}

export class ControlServer {
  readonly sockPath: string;
  private readonly handlers: ControlHandlers;
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();

  constructor(sockPath: string, handlers: ControlHandlers) {
    this.sockPath = sockPath;
    this.handlers = handlers;
  }

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.sockPath), { recursive: true, mode: 0o700 });
    if (existsSync(this.sockPath)) {
      try {
        unlinkSync(this.sockPath);
      } catch {
        // Ignore if another unlink raced.
      }
    }

    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        try {
          chmodSync(this.sockPath, 0o600);
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.sockPath);
    });
  }

  hasConnectedClients(): boolean {
    for (const sock of this.clients) {
      if (!sock.destroyed && sock.writable) return true;
    }
    return false;
  }

  emitEvent(event: string, data: unknown): void {
    const payload: RpcPushEvent = { event, data };
    const line = `${JSON.stringify(payload)}\n`;
    for (const sock of this.clients) {
      if (!sock.destroyed && sock.writable) {
        try {
          sock.write(line);
        } catch {
          // Ignore broken client pipes; close handler cleans up.
        }
      }
    }
  }

  async close(): Promise<void> {
    for (const sock of this.clients) {
      try {
        sock.destroy();
      } catch {
        // Ignore socket destroy errors.
      }
    }
    this.clients.clear();

    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    if (existsSync(this.sockPath)) {
      try {
        unlinkSync(this.sockPath);
      } catch {
        // Ignore cleanup race.
      }
    }
  }

  private handleConnection(socket: Socket): void {
    this.clients.add(socket);
    let buffer = "";

    socket.setEncoding("utf8");
    socket.on("close", () => {
      this.clients.delete(socket);
    });
    socket.on("error", () => {
      this.clients.delete(socket);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BYTES) {
        this.writeResponse(socket, {
          id: null,
          ok: false,
          error: { code: "FRAME_TOO_LARGE", message: "NDJSON line exceeded 4 MiB limit" },
        });
        socket.destroy();
        return;
      }

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (rawLine.length > 0) {
          void this.dispatchLine(socket, rawLine);
        }
        newlineIdx = buffer.indexOf("\n");
      }
    });
  }

  private async dispatchLine(socket: Socket, rawLine: string): Promise<void> {
    let parsed: Partial<RpcRequest>;
    try {
      parsed = JSON.parse(rawLine) as Partial<RpcRequest>;
    } catch {
      this.writeResponse(socket, {
        id: null,
        ok: false,
        error: { code: "PARSE_ERROR", message: "Invalid JSON frame" },
      });
      return;
    }

    const id =
      typeof parsed?.id === "number" || typeof parsed?.id === "string" ? parsed.id : null;
    const method = typeof parsed?.method === "string" ? parsed.method : "";
    const params =
      parsed?.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
        ? parsed.params
        : {};

    if (!method || !(method in this.handlers)) {
      this.writeResponse(socket, {
        id,
        ok: false,
        error: {
          code: "METHOD_NOT_FOUND",
          message: `Unknown RPC method: ${method || "<empty>"}`,
        },
      });
      return;
    }

    try {
      const fn = this.handlers[method as keyof ControlHandlers] as (
        p: Record<string, unknown>,
      ) => Promise<unknown> | unknown;
      const result = await fn(params);
      this.writeResponse(socket, { id, ok: true, result });
    } catch (err) {
      const code =
        err instanceof ControlRpcError
          ? err.code
          : typeof (err as { code?: unknown })?.code === "string"
            ? (err as { code: string }).code
            : "INTERNAL_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      const errResp: RpcErrorResponse = { id, ok: false, error: { code, message } };
      this.writeResponse(socket, errResp);
    }
  }

  private writeResponse(socket: Socket, response: RpcResponse): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(`${JSON.stringify(response)}\n`);
    } catch {
      // Ignore write after close.
    }
  }
}
