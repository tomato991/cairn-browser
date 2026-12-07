// NDJSON control-plane client for Cairn Native Shell (`shell-ctl.sock`) and
// CDP target quarantine predicate for internal shell UI surfaces.

import { createConnection, type Socket } from "node:net";
import type { ResolvedTheme, ThemeMode } from "./theme.js";

export type ThemeChoice = ThemeMode;
export type SpaceStatus = "idle" | "planning" | "acting" | "handoff";
export type OverlayKind =
  | "none"
  | "menu"
  | "spaces"
  | "downloads"
  | "bookmarks"
  | "history"
  | "find"
  | "about";

export interface ShellPingResult {
  ok: true;
  pid: number;
  electronVersion: string;
  chromeVersion: string;
  protocolVersion: 1;
}

export interface ShellTabSummary {
  tabId: string;
  targetId?: string;
  spaceId: string;
  title: string;
  url: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  audible: boolean;
  muted: boolean;
  active: boolean;
  bookmarked: boolean;
  zoomFactor: number;
}

export interface ShellSpaceSummary {
  spaceId: string;
  name: string;
  isolation: "shared" | "ephemeral" | "profile";
  status: SpaceStatus;
  reason?: string;
  tabCount: number;
}

export interface ShellState {
  version: string;
  chromeVersion: string;
  electronVersion: string;
  theme: ThemeChoice;
  resolvedTheme: ResolvedTheme;
  activeSpaceId: string;
  activeTabId: string | null;
  activeOverlay: OverlayKind;
  overlayAnchor?: { x: number; y: number; width: number; height: number };
  windowMaximized: boolean;
  fullscreen: boolean;
  canReopenClosedTab: boolean;
  spaces: ShellSpaceSummary[];
  tabs: ShellTabSummary[];
  downloads: unknown[];
  bookmarks: unknown[];
  findState: {
    active: boolean;
    text: string;
    activeMatchOrdinal: number;
    matches: number;
  };
}

export interface CreateShellTabParams {
  url?: string;
  spaceId: string;
  spaceName?: string;
  isolation?: "shared" | "ephemeral" | "profile";
  profileId?: string;
  activate?: boolean;
  newWindow?: boolean;
}

export interface CreateShellTabResult {
  tabId: string;
  correlationId: string;
  windowId: number;
  partition: string;
}

export interface BindTargetParams {
  tabId: string;
  targetId: string;
}

export interface CloseTabParams {
  tabId?: string;
  targetId?: string;
}

export interface ActivateTabParams {
  tabId?: string;
  targetId?: string;
}

export interface FocusWindowParams {
  windowId?: number;
  startupId?: string;
}

export interface NewWindowParams {
  url?: string;
  spaceId: string;
  spaceName?: string;
  isolation?: "shared" | "ephemeral" | "profile";
  profileId?: string;
}

export interface SetThemeParams {
  theme: ThemeChoice;
  resolved: ResolvedTheme;
}

export interface SetSpaceStateParams {
  spaceId: string;
  name?: string;
  status: SpaceStatus;
  reason?: string;
}

export interface SetHandOffParams {
  spaceId: string;
  active: boolean;
  reason?: string;
  targetId?: string;
}

export interface CloseSpaceParams {
  spaceId: string;
}

export interface OpenOverlayParams {
  kind: OverlayKind;
  anchor?: { x: number; y: number; width: number; height: number };
}

export type ShellEventHandler = (event: string, data: any) => void;

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * Quarantine internal Cairn Shell UI and DevTools targets from agent-facing CDP
 * discovery and attachment.
 */
export function isQuarantinedShellTarget(
  url?: string,
  _type?: string,
): boolean {
  if (typeof url !== "string") return false;
  const normalized = url.trim().toLowerCase();
  return (
    normalized.startsWith("cairn-ui://") || normalized.startsWith("devtools://")
  );
}

/**
 * NDJSON Unix domain socket client for `shell-ctl.sock`.
 */
export class ShellControlBridge {
  private socket?: Socket;
  private connected = false;
  private buffer = "";
  private nextId = 0;
  private pending = new Map<number, PendingRequest>();
  private eventHandlers = new Set<ShellEventHandler>();
  private readonly defaultRequestTimeoutMs: number;

  constructor(
    private readonly sockPath: string,
    options: { requestTimeoutMs?: number } = {},
  ) {
    this.defaultRequestTimeoutMs =
      typeof options.requestTimeoutMs === "number" &&
      options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : 5000;
  }

  isConnected(): boolean {
    return (
      this.connected &&
      Boolean(this.socket) &&
      !this.socket!.destroyed &&
      this.socket!.writable
    );
  }

  onEvent(handler: ShellEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  async connect(timeoutMs = 5000): Promise<void> {
    if (this.isConnected()) return;
    if (this.socket) {
      this.close();
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = createConnection(this.sockPath);
      socket.setEncoding("utf8");
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(
          new Error(
            `Timed out connecting to Cairn shell socket (${this.sockPath})`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      const cleanupBeforeConnect = () => {
        clearTimeout(timer);
      };

      socket.once("connect", () => {
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        cleanupBeforeConnect();
        this.socket = socket;
        this.connected = true;
        this.buffer = "";
        this.attachSocketListeners(socket);
        resolve();
      });

      socket.once("error", (error) => {
        if (settled) return;
        settled = true;
        cleanupBeforeConnect();
        socket.destroy();
        reject(error);
      });
    });
  }

  private attachSocketListeners(socket: Socket): void {
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newlineIdx: number;
      while ((newlineIdx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg?.event === "string" && msg.id === undefined) {
          for (const handler of [...this.eventHandlers]) {
            try {
              handler(msg.event, msg.data ?? {});
            } catch {
              // Keep listener isolation so one handler error never drops events.
            }
          }
          continue;
        }
        if (typeof msg?.id === "number") {
          const req = this.pending.get(msg.id);
          if (!req) continue;
          clearTimeout(req.timer);
          this.pending.delete(msg.id);
          if (msg.ok === false) {
            const err = Object.assign(
              new Error(String(msg.error?.message ?? "Cairn shell RPC failed")),
              msg.error?.code ? { code: String(msg.error.code) } : {},
            );
            req.reject(err);
          } else {
            req.resolve(msg.result);
          }
        }
      }
    });

    const handleDisconnect = (reason?: Error) => {
      if (this.socket === socket) {
        this.connected = false;
        this.socket = undefined;
      }
      const err = reason ?? new Error("Cairn shell socket disconnected");
      for (const [id, req] of this.pending) {
        clearTimeout(req.timer);
        this.pending.delete(id);
        req.reject(err);
      }
    };

    socket.on("error", (err) => handleDisconnect(err));
    socket.on("close", () => handleDisconnect());
  }

  close(): void {
    const socket = this.socket;
    this.connected = false;
    this.socket = undefined;
    this.buffer = "";
    const err = new Error("Cairn shell bridge closed");
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      this.pending.delete(id);
      req.reject(err);
    }
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
  }

  private request<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultRequestTimeoutMs,
  ): Promise<T> {
    if (!this.isConnected() || !this.socket) {
      return Promise.reject(new Error("Cairn shell bridge is not connected"));
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Cairn shell RPC ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket!.write(JSON.stringify({ id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  ping(): Promise<ShellPingResult> {
    return this.request("ping", {});
  }

  getState(): Promise<ShellState> {
    return this.request("getState", {});
  }

  createTab(params: CreateShellTabParams): Promise<CreateShellTabResult> {
    return this.request("createTab", { ...params });
  }

  bindTarget(params: BindTargetParams): Promise<{ ok: true }> {
    return this.request("bindTarget", { ...params });
  }

  closeTab(
    params: CloseTabParams,
  ): Promise<{ closed: boolean; remainingTabs: number }> {
    return this.request("closeTab", { ...params });
  }

  activateTab(params: ActivateTabParams): Promise<{ activated: boolean }> {
    return this.request("activateTab", { ...params });
  }

  focusWindow(params: FocusWindowParams = {}): Promise<{ focused: boolean }> {
    return this.request("focusWindow", { ...params });
  }

  newWindow(params: NewWindowParams): Promise<CreateShellTabResult> {
    return this.request("newWindow", { ...params });
  }

  setTheme(
    params: SetThemeParams,
  ): Promise<{ applied: true; elapsedMs: number }> {
    return this.request("setTheme", { ...params });
  }

  setSpaceState(params: SetSpaceStateParams): Promise<{ ok: true }> {
    return this.request("setSpaceState", { ...params });
  }

  setHandOff(params: SetHandOffParams): Promise<{ ok: true }> {
    return this.request("setHandOff", { ...params });
  }

  closeSpace(params: CloseSpaceParams): Promise<{ closedTabs: number }> {
    return this.request("closeSpace", { ...params });
  }

  openOverlay(params: OpenOverlayParams): Promise<{ ok: true }> {
    return this.request("openOverlay", { ...params });
  }
}

/**
 * Connect to `shell-ctl.sock` with brief retries while the Electron main process
 * finishes binding the Unix socket at startup.
 */
export async function connectShellBridgeWithRetry(
  sockPath: string,
  timeoutMs = 5000,
): Promise<ShellControlBridge> {
  const bridge = new ShellControlBridge(sockPath);
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (true) {
    const remaining = Math.max(100, deadline - Date.now());
    try {
      await bridge.connect(remaining);
      return bridge;
    } catch (error: any) {
      lastError = error;
      const code = error?.code;
      const retryable = code === "ENOENT" || code === "ECONNREFUSED";
      if (!retryable || Date.now() >= deadline) {
        bridge.close();
        throw lastError instanceof Error
          ? lastError
          : new Error(String(lastError));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
