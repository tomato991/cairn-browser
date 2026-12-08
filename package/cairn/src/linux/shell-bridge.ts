// NDJSON control-plane client for Cairn Native Shell (`shell-ctl.sock`) and
// CDP target quarantine predicate for internal shell UI surfaces.
import { createConnection, type Socket } from "node:net";
import type { ResolvedTheme, ThemeMode } from "./theme.js";

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
const RETRY_MS = [2, 4, 8, 12];

type S<K extends string> = Record<K, string>;
type B<K extends string> = Record<K, boolean>;
type N<K extends string> = Record<K, number>;
type Opt<K extends string> = Partial<S<K>>;
type Iso = "shared" | "ephemeral" | "profile";
type Rect = N<"x" | "y" | "width" | "height">;
type Ok = { ok: true };
type TabRef = Opt<"tabId" | "targetId">;
type SpId = S<"spaceId">;
type SpaceTab = SpId &
  Opt<"url" | "spaceName" | "profileId"> & { isolation?: Iso };
type Ov1 = "none" | "menu" | "spaces" | "downloads";
type Ov2 = "bookmarks" | "history" | "find" | "about";
type Tb1 = "loading" | "canGoBack" | "canGoForward" | "audible";
type Tb2 = "muted" | "active" | "bookmarked";
type Req = [(v: any) => void, (e: Error) => void, NodeJS.Timeout];

export type ThemeChoice = ThemeMode;
export type SpaceStatus = "idle" | "planning" | "acting" | "handoff";
export type OverlayKind = Ov1 | Ov2;
export type ShellPingResult = S<"electronVersion" | "chromeVersion"> &
  Ok & { pid: number; protocolVersion: 1 };
export type ShellTabSummary = S<"tabId" | "spaceId" | "title" | "url"> &
  B<Tb1 | Tb2> &
  Opt<"targetId" | "favicon"> &
  N<"zoomFactor"> & { windowId?: number };
export type ShellSpaceSummary = S<"spaceId" | "name"> &
  Opt<"reason"> & { isolation: Iso; status: SpaceStatus; tabCount: number };
export type ShellState = S<
  "version" | "chromeVersion" | "electronVersion" | "activeSpaceId"
> &
  B<"windowMaximized" | "fullscreen" | "canReopenClosedTab"> &
  Record<"downloads" | "bookmarks", unknown[]> & {
    theme: ThemeChoice;
    resolvedTheme: ResolvedTheme;
    activeTabId: string | null;
    activeOverlay: OverlayKind;
    overlayAnchor?: Rect;
    windowId?: number;
    spaces: ShellSpaceSummary[];
    tabs: ShellTabSummary[];
    findState: B<"active"> & S<"text"> & N<"activeMatchOrdinal" | "matches">;
  };
export type CreateShellTabParams = SpaceTab &
  Partial<B<"activate" | "newWindow">>;
export type CreateShellTabResult = S<"tabId" | "correlationId" | "partition"> &
  N<"windowId">;
export type BindTargetParams = S<"tabId" | "targetId">;
export type CloseTabParams = TabRef;
export type ActivateTabParams = TabRef;
export type ActivateTabResult = B<"activated"> & { windowId?: number };
export type FocusWindowParams = { windowId?: number; startupId?: string };
export type NewWindowParams = SpaceTab;
export type SetThemeParams = { theme: ThemeChoice; resolved: ResolvedTheme };
export type SetSpaceStateParams = SpId &
  Opt<"name" | "reason"> & { status: SpaceStatus };
export type SetHandOffParams = SpId & Opt<"reason" | "targetId"> & B<"active">;
export type CloseSpaceParams = SpId;
export type OpenOverlayParams = { kind: OverlayKind; anchor?: Rect };
export type ShellEventHandler = (event: string, data: any) => void;

type TabRes = CreateShellTabResult;
const toErr = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

export function isQuarantinedShellTarget(url?: string, _t?: string): boolean {
  const n = typeof url === "string" ? url.trim().toLowerCase() : "";
  return n.startsWith("cairn-ui://") || n.startsWith("devtools://");
}

export class ShellControlBridge {
  private socket?: Socket;
  private connected = false;
  private rxBuf: Buffer = Buffer.alloc(0);
  private nextId = 0;
  private pending = new Map<number, Req>();
  private eventHandlers = new Set<ShellEventHandler>();
  private readonly ms: number;

  constructor(
    private sockPath: string,
    o?: { requestTimeoutMs?: number },
  ) {
    const t = o?.requestTimeoutMs;
    this.ms = typeof t === "number" && t > 0 ? t : 5000;
  }

  isConnected = () =>
    Boolean(this.connected && this.socket?.writable && !this.socket.destroyed);
  onEvent = (h: ShellEventHandler) => (
    this.eventHandlers.add(h),
    () => this.eventHandlers.delete(h)
  );

  private reset(s?: Socket) {
    this.socket = s;
    this.connected = Boolean(s);
    this.rxBuf = Buffer.alloc(0);
  }

  async connect(timeoutMs = 5000): Promise<void> {
    if (this.isConnected()) return;
    if (this.socket) this.close();
    await new Promise<void>((resolve, reject) => {
      const s = createConnection(this.sockPath);
      let done = false;
      const end = (err?: Error) => {
        if (done) return s.destroy();
        done = true;
        clearTimeout(t);
        if (err) return (s.destroy(), reject(err));
        this.reset(s);
        this.attach(s);
        resolve();
      };
      const t = setTimeout(() => end(new Error("Connect timeout")), timeoutMs);
      t.unref?.();
      s.once("connect", () => end()).once("error", end);
    });
  }

  private dispatchLine(line: string): void {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof m?.event === "string" && m.id === undefined) {
      for (const h of [...this.eventHandlers])
        try {
          h(m.event, m.data ?? {});
        } catch {}
      return;
    }
    const req = typeof m?.id === "number" ? this.pending.get(m.id) : undefined;
    if (!req) return;
    clearTimeout(req[2]);
    this.pending.delete(m.id);
    if (m.ok !== false) return req[0](m.result);
    const e: any = new Error(
      String(m.error?.message ?? "Cairn shell RPC failed"),
    );
    if (m.error?.code) e.code = String(m.error.code);
    req[1](e);
  }

  private fail(sock: Socket | undefined, msg: string | Error, destroy = false) {
    if (!sock || this.socket === sock) this.reset();
    const err = typeof msg === "string" ? new Error(msg) : msg;
    for (const [id, r] of this.pending) {
      clearTimeout(r[2]);
      this.pending.delete(id);
      r[1](err);
    }
    if (destroy && sock && !sock.destroyed) sock.destroy();
  }

  private attach(sock: Socket): void {
    const over = `Line > ${MAX_LINE_BYTES}B`;
    const drop = (m: string | Error, kill = false) => this.fail(sock, m, kill);
    sock.on("data", (chunk: Buffer) => {
      const b = this.rxBuf.length ? Buffer.concat([this.rxBuf, chunk]) : chunk;
      let off = 0;
      for (let nl: number; (nl = b.indexOf(0x0a, off)) >= 0; off = nl + 1) {
        if (nl - off > MAX_LINE_BYTES) return drop(over, true);
        const line = b.subarray(off, nl).toString("utf8").trim();
        if (line) this.dispatchLine(line);
      }
      if (b.length - off > MAX_LINE_BYTES) return drop(over, true);
      this.rxBuf = off ? Buffer.from(b.subarray(off)) : b;
    });
    sock.on("error", drop).on("close", () => drop("Cairn shell disconnected"));
  }

  close = () => this.fail(this.socket, "Cairn shell bridge closed", true);

  private request<T = any>(m: string, p: object = {}, ms = this.ms) {
    if (!this.isConnected())
      return Promise.reject(new Error("Cairn shell bridge is not connected"));
    const id = ++this.nextId;
    return new Promise<T>((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`RPC ${m} timed out`));
      }, ms);
      t.unref?.();
      this.pending.set(id, [res, rej, t]);
      try {
        this.socket!.write(JSON.stringify({ id, method: m, params: p }) + "\n");
      } catch (e) {
        clearTimeout(t);
        this.pending.delete(id);
        rej(toErr(e));
      }
    });
  }

  ping = () => this.request<ShellPingResult>("ping");
  getState = () => this.request<ShellState>("getState");
  createTab = (p: CreateShellTabParams) => this.request<TabRes>("createTab", p);
  bindTarget = (p: BindTargetParams) => this.request<Ok>("bindTarget", p);
  closeTab = (p: CloseTabParams) =>
    this.request<B<"closed"> & N<"remainingTabs">>("closeTab", p);
  activateTab = (p: ActivateTabParams) =>
    this.request<ActivateTabResult>("activateTab", p);
  focusWindow = (p: FocusWindowParams = {}) =>
    this.request<B<"focused">>("focusWindow", p);
  newWindow = (p: NewWindowParams) => this.request<TabRes>("newWindow", p);
  setTheme = (p: SetThemeParams) =>
    this.request<{ applied: true; elapsedMs: number }>("setTheme", p);
  setSpaceState = (p: SetSpaceStateParams) =>
    this.request<Ok>("setSpaceState", p);
  setHandOff = (p: SetHandOffParams) => this.request<Ok>("setHandOff", p);
  closeSpace = (p: CloseSpaceParams) =>
    this.request<N<"closedTabs">>("closeSpace", p);
  openOverlay = (p: OpenOverlayParams) => this.request<Ok>("openOverlay", p);
}

export async function connectShellBridgeWithRetry(sock: string, ms = 5000) {
  const bridge = new ShellControlBridge(sock),
    end = Date.now() + ms;
  for (let i = 0; ; i++) {
    const left = Math.max(1, end - Date.now());
    try {
      return (await bridge.connect(Math.max(100, left)), bridge);
    } catch (e: any) {
      const ok = e?.code === "ENOENT" || e?.code === "ECONNREFUSED";
      if (!ok || Date.now() >= end) throw (bridge.close(), toErr(e));
      const ms = Math.min(RETRY_MS[Math.min(i, RETRY_MS.length - 1)], left);
      await new Promise((r) => setTimeout(r, ms));
    }
  }
}
