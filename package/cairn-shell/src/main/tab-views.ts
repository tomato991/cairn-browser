import { randomUUID } from "node:crypto";
import { session, WebContentsView, type WebContents } from "electron";
import {
  classifyTrustedChromeSpawnError,
  detectAuthHandoffRequirement,
  GOOGLE_SIGNIN_FALLBACK_URL,
  isTrustedGoogleRouteUrl,
  launchTrustedChromeSpace,
  resolveExternalAuthUrl,
  TRUSTED_CHROME_NO_BROWSER_HINT,
  type LaunchSystemBrowserOptions,
  type LaunchSystemBrowserResult,
} from "./auth-handoff.js";
import { attachPageContextMenu } from "./context-menu.js";
import type { DownloadsManager } from "./downloads-bridge.js";
import {
  isPersistableIsolation,
  sanitizeSessionSnapshot,
  sanitizeSessionUrl,
  type SessionSnapshot,
  type SessionTabRecord,
  type SessionWindowRecord,
  type ShellPersistence,
} from "./persistence.js";
import { installSessionSecurity } from "./security.js";
import * as T from "./types.js";
import type { WindowManager } from "./window-manager.js";

export interface SpaceRecord { spaceId: string; name: string; isolation: T.IsolationMode; profileId?: string; status: T.SpaceStatus; reason?: string; overlay?: T.AgentOverlaySnapshot; }
interface AuthAttempt { launch?: LaunchSystemBrowserResult; }
export interface TabRecord {
  tabId: string; correlationId: string; targetId?: string; spaceId: string; windowId: number; partition: string;
  view: WebContentsView | null; discarded: boolean; pendingUrl?: string; title: string; url: string; favicon?: string; loading: boolean;
  canGoBack: boolean; canGoForward: boolean; audible: boolean; muted: boolean; zoomFactor: number;
  authHandoff?: T.AuthHandoffState | null;
  authAttempt?: AuthAttempt;
  preserveHandoffOnInitialUrl?: string;
}
export interface OpenTabOptions {
  url?: string; spaceId?: string; spaceName?: string; isolation?: T.IsolationMode; profileId?: string;
  activate?: boolean; newWindow?: boolean; correlationOnly?: boolean; windowId?: number;
}
export interface TabManagerOptions {
  windowManager: WindowManager; persistence: ShellPersistence; downloads: DownloadsManager;
  getHomeUrl: () => string; getStudioUrl?: () => string; getUserAgent: () => string; getAcceptLanguages?: () => string; emitState: () => void; emitEvent: (event: string, data: unknown) => void;
  sessionPersistenceEnabled?: boolean;
  launchTrustedChrome?: (url: string, opts?: LaunchSystemBrowserOptions) => LaunchSystemBrowserResult;
}

const OVERLAY_ROUTES: Record<string, T.OverlayKind> = { bookmarks: "bookmarks", history: "history", downloads: "downloads" };
const EMPTY_FIND: T.FindState = { active: false, text: "", activeMatchOrdinal: 0, matches: 0 };
const SESSION_SAVE_DEBOUNCE_MS = 750;

export class TabViewManager {
  private readonly opts: TabManagerOptions;
  private readonly spaces = new Map<string, SpaceRecord>();
  private readonly tabs = new Map<string, TabRecord>();
  private readonly tabOrder: string[] = [];
  private readonly webContentsToTabId = new Map<number, string>();
  private readonly targetIdToTabId = new Map<string, string>();
  private readonly activeTabByWindow = new Map<number, string>();
  private readonly activeSpaceByWindow = new Map<number, string>();
  private readonly overlayByWindow = new Map<number, { kind: T.OverlayKind; anchor?: T.OverlayAnchor }>();
  private readonly findStateByWindow = new Map<number, T.FindState>();
  private readonly controlTaskCache = new Map<string, Array<{ requestId: string; result: { ok: boolean; status: string; releaseClaim?: boolean; closeTargetsAllowed?: boolean; state: T.AgentOverlaySnapshot } }>>();
  private readonly configuredSessions = new WeakSet<Electron.Session>();
  private readonly sessionPersistenceEnabled: boolean;
  private quitting = false;
  private quitSavePromise: Promise<void> | null = null;
  private pendingSessionSavePromise: Promise<void> | null = null;
  private restoringSession = false;
  private sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSpaceId = "default";
  private activeTabId: string | null = null;

  private readonly ctrlKeys: Record<string, (shift: boolean, winId?: number) => void> = {
    t: (s, winId) => (s ? this.reopenClosedTab(winId) : this.newTabFromUi(undefined, this.getActiveSpaceId(winId), winId)),
    w: (_s, winId) => { const id = this.getActiveTabId(winId); if (id) this.closeTab({ tabId: id }, true); },
    n: () => this.newWindowFromUi(), l: (_s, winId) => this.opts.windowManager.focusOmnibox(winId),
    f: (_s, winId) => this.openOverlay("find", undefined, winId),
    r: (_s, winId) => this.reload(winId), h: (_s, winId) => this.openOverlay("history", undefined, winId),
    j: (_s, winId) => this.openOverlay("downloads", undefined, winId), p: (_s, winId) => this.printPage(winId),
    "=": (_s, winId) => this.setZoom("in", winId), "+": (_s, winId) => this.setZoom("in", winId),
    "-": (_s, winId) => this.setZoom("out", winId), _: (_s, winId) => this.setZoom("out", winId),
    "0": (_s, winId) => this.setZoom("reset", winId),
  };
  private readonly altKeys: Record<string, (winId?: number) => void> = {
    arrowleft: (winId) => this.goBack(winId), arrowright: (winId) => this.goForward(winId),
    f: (winId) => this.openOverlay(this.getActiveOverlay(winId) === "menu" ? "none" : "menu", undefined, winId),
  };
  private readonly bareKeys: Record<string, (winId?: number) => void> = {
    f5: (winId) => this.reload(winId),
    f11: (winId) => this.opts.windowManager.toggleFullscreen(winId),
    f12: (winId) => this.openDevTools(winId),
  };

  constructor(opts: TabManagerOptions) {
    this.opts = opts;
    this.sessionPersistenceEnabled = opts.sessionPersistenceEnabled ?? true;
    this.spaces.set("default", { spaceId: "default", name: "Default", isolation: "shared", status: "idle" });
  }

  private resolveWindowId(windowId?: number): number | undefined {
    return windowId ?? this.opts.windowManager.getActiveWindowId() ?? undefined;
  }

  getWindowIdForWebContents(wc?: WebContents): number | undefined {
    if (!wc) return undefined;
    const tabId = this.webContentsToTabId.get(wc.id);
    if (tabId) return this.tabs.get(tabId)?.windowId;
    return this.opts.windowManager.getWindowIdForWebContents(wc);
  }

  handleWindowFocused(windowId: number): void {
    const winTabId = this.activeTabByWindow.get(windowId) ?? null;
    if (winTabId && this.tabs.has(winTabId)) {
      this.activeTabId = winTabId;
      this.activeSpaceId = this.tabs.get(winTabId)!.spaceId;
    } else {
      this.activeTabId = null;
      const winSpace = this.activeSpaceByWindow.get(windowId);
      if (winSpace && this.spaces.has(winSpace)) this.activeSpaceId = winSpace;
    }
    this.opts.emitState();
  }

  getActiveSpaceId(windowId?: number): string {
    const winId = this.resolveWindowId(windowId);
    if (winId !== undefined) {
      const winSpace = this.activeSpaceByWindow.get(winId);
      if (winSpace && this.spaces.has(winSpace)) return winSpace;
      const winTabId = this.activeTabByWindow.get(winId);
      const winTab = winTabId ? this.tabs.get(winTabId) : undefined;
      if (winTab) return winTab.spaceId;
    }
    return this.activeSpaceId;
  }

  getActiveTabId(windowId?: number): string | null {
    const winId = this.resolveWindowId(windowId);
    if (winId !== undefined) return this.activeTabByWindow.get(winId) ?? null;
    return this.activeTabId;
  }

  getActiveOverlay(windowId?: number): T.OverlayKind {
    const winId = this.resolveWindowId(windowId);
    return (winId !== undefined ? this.overlayByWindow.get(winId)?.kind : undefined) ?? "none";
  }

  getOverlayAnchor(windowId?: number): T.OverlayAnchor | undefined {
    const winId = this.resolveWindowId(windowId);
    return winId !== undefined ? this.overlayByWindow.get(winId)?.anchor : undefined;
  }

  getFindState(windowId?: number): T.FindState {
    const winId = this.resolveWindowId(windowId);
    const state = winId !== undefined ? this.findStateByWindow.get(winId) : undefined;
    return state ? { ...state } : { ...EMPTY_FIND };
  }

  getActiveTab(windowId?: number): TabRecord | undefined {
    const tabId = this.getActiveTabId(windowId);
    return tabId ? this.tabs.get(tabId) : undefined;
  }

  getSpacesSummary(): T.SpaceSummary[] {
    const counts = new Map<string, number>();
    for (const tab of this.tabs.values()) counts.set(tab.spaceId, (counts.get(tab.spaceId) ?? 0) + 1);
    return Array.from(this.spaces.values(), (s) => ({ ...s, tabCount: counts.get(s.spaceId) ?? 0 }));
  }

  getTabsSummary(windowId?: number): T.TabSummary[] {
    const activeForWin = windowId !== undefined ? this.getActiveTabId(windowId) : this.activeTabId;
    const out: T.TabSummary[] = [];
    for (const id of this.tabOrder) {
      const t = this.tabs.get(id);
      if (t) out.push({
        tabId: t.tabId, targetId: t.targetId, spaceId: t.spaceId, windowId: t.windowId, title: t.title || "New Tab", url: t.url,
        favicon: t.favicon, loading: t.loading, canGoBack: t.canGoBack, canGoForward: t.canGoForward,
        audible: t.audible, muted: t.muted, active: t.tabId === activeForWin,
        bookmarked: this.opts.persistence.isBookmarked(t.url), zoomFactor: t.zoomFactor,
        authHandoff: t.authHandoff ? { ...t.authHandoff } : null,
      });
    }
    return out;
  }

  ensureSpace(spaceId: string, opts?: { name?: string; isolation?: T.IsolationMode; profileId?: string }): SpaceRecord {
    const existing = this.spaces.get(spaceId);
    if (existing) {
      if (opts?.name) existing.name = opts.name;
      if (opts?.isolation) existing.isolation = opts.isolation;
      if (opts?.profileId !== undefined) existing.profileId = opts.profileId;
      return existing;
    }
    const created: SpaceRecord = {
      spaceId, name: opts?.name?.trim() || (spaceId === "default" ? "Default" : spaceId),
      isolation: opts?.isolation ?? "shared", profileId: opts?.profileId, status: "idle",
    };
    this.spaces.set(spaceId, created);
    return created;
  }

  private hasTabsInWindow(windowId: number): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.windowId === windowId) return true;
    }
    return false;
  }

  private findEmptyWindow(): ReturnType<WindowManager["createWindow"]> | undefined {
    for (const win of this.opts.windowManager.getAllWindows()) {
      if (!this.hasTabsInWindow(win.windowId)) return win;
    }
    return undefined;
  }

  private ensureConfiguredSession(partition: string): Electron.Session {
    const sess = session.fromPartition(partition);
    if (!this.configuredSessions.has(sess)) {
      this.configuredSessions.add(sess);
      installSessionSecurity(sess);
      sess.setUserAgent(this.opts.getUserAgent(), this.opts.getAcceptLanguages?.() ?? T.resolveAcceptLanguages());
      this.opts.downloads.attachToSession(sess, (wcId) => {
        const ownerId = this.webContentsToTabId.get(wcId);
        return (ownerId ? this.tabs.get(ownerId)?.spaceId : undefined) ?? this.activeSpaceId ?? "default";
      });
    }
    return sess;
  }

  private ensureTabView(record: TabRecord, overrideUrl?: string): WebContentsView {
    if (record.view) {
      if (overrideUrl !== undefined) {
        record.url = overrideUrl;
        record.loading = true;
        void record.view.webContents.loadURL(overrideUrl).catch(() => {});
      }
      return record.view;
    }
    this.ensureConfiguredSession(record.partition);
    const view = new WebContentsView({ webPreferences: { partition: record.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true } });
    const targetUrl = overrideUrl ?? record.pendingUrl ?? record.url;
    record.view = view;
    record.discarded = false;
    record.pendingUrl = undefined;
    record.url = targetUrl;
    record.loading = true;
    this.webContentsToTabId.set(view.webContents.id, record.tabId);
    this.wireWebContents(record, view);
    if (record.muted) view.webContents.setAudioMuted(true);
    if (record.zoomFactor !== 1) view.webContents.setZoomFactor(record.zoomFactor);
    void view.webContents.loadURL(targetUrl).catch(() => {});
    return view;
  }

  openTab(urlOrOpts: string | OpenTabOptions, extra?: Omit<OpenTabOptions, "url">): TabRecord {
    const opts: OpenTabOptions = typeof urlOrOpts === "string" ? { ...extra, url: urlOrOpts } : urlOrOpts;
    const space = this.ensureSpace(opts.spaceId?.trim() || this.getActiveSpaceId(opts.windowId) || "default", { name: opts.spaceName, isolation: opts.isolation, profileId: opts.profileId });
    const canAdoptEmpty = Boolean(opts.correlationOnly) || (this.tabs.size === 0 && this.opts.windowManager.getWindowCount() <= 1);
    const managedWin = opts.windowId !== undefined
      ? (this.opts.windowManager.getWindow(opts.windowId) ?? this.opts.windowManager.ensureActiveWindow())
      : opts.newWindow
        ? ((canAdoptEmpty ? this.findEmptyWindow() : undefined) ?? this.opts.windowManager.createWindow())
        : this.opts.windowManager.ensureActiveWindow();
    const tabId = randomUUID();
    const correlationId = randomUUID();
    const partition = T.resolvePartition(space.spaceId, opts.isolation ?? space.isolation, opts.profileId ?? space.profileId);

    this.ensureConfiguredSession(partition);

    const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true } });
    const rawStartUrl = opts.correlationOnly
      ? `about:blank${T.CORRELATION_HASH_PREFIX}${correlationId}`
      : opts.url ? this.resolveNavigationTarget(opts.url) : this.opts.getHomeUrl();
    const shouldAutoRoute =
      !opts.correlationOnly &&
      this.isAutoRouteEnabled() &&
      (isTrustedGoogleRouteUrl(rawStartUrl) || detectAuthHandoffRequirement(rawStartUrl) !== null);
    const home = shouldAutoRoute ? this.opts.getHomeUrl() : undefined;
    const startUrl = shouldAutoRoute
      ? home && !isTrustedGoogleRouteUrl(home) && !detectAuthHandoffRequirement(home) ? home : "about:blank"
      : rawStartUrl;
    const record: TabRecord = {
      tabId, correlationId, spaceId: space.spaceId, windowId: managedWin.windowId, partition, view, discarded: false,
      title: "New Tab", url: startUrl, loading: !shouldAutoRoute, canGoBack: false, canGoForward: false, audible: false, muted: false, zoomFactor: 1,
      preserveHandoffOnInitialUrl: shouldAutoRoute ? startUrl : undefined,
    };
    this.tabs.set(tabId, record);
    this.tabOrder.push(tabId);
    this.webContentsToTabId.set(view.webContents.id, tabId);
    this.wireWebContents(record, view);
    if (opts.activate !== false) this.activateTabInternal(tabId, false);
    else this.opts.emitState();
    void view.webContents.loadURL(startUrl).catch(() => {});
    if (shouldAutoRoute) {
      this.maybeAutoRouteGoogleUrl(record, rawStartUrl);
    }
    this.scheduleSessionSave();
    return record;
  }

  createTabFromRpc(params: T.CreateTabParams): T.CreateTabResult {
    const r = this.openTab({ ...params, spaceId: params.spaceId?.trim() || "default", correlationOnly: true });
    return { tabId: r.tabId, correlationId: r.correlationId, windowId: r.windowId, partition: r.partition };
  }
  newWindowFromRpc(params: T.NewWindowParams): T.CreateTabResult {
    return this.createTabFromRpc({ ...params, spaceId: params.spaceId?.trim() || this.activeSpaceId || "default", activate: true, newWindow: true });
  }
  newTabFromUi(url?: string, spaceId?: string, windowId?: number, activate = true): TabRecord {
    return this.openTab({ url, spaceId: spaceId ?? this.getActiveSpaceId(windowId), windowId, activate });
  }
  newWindowFromUi(url?: string, spaceId?: string): TabRecord {
    return this.openTab({ url, spaceId, activate: true, newWindow: true });
  }

  newIsolatedSpace(windowId?: number): SpaceRecord {
    const winId = this.resolveWindowId(windowId);
    const space = this.ensureSpace(`space-${randomUUID().slice(0, 6)}`, { name: `Isolated ${this.spaces.size + 1}`, isolation: "ephemeral" });
    if (winId !== undefined) this.activeSpaceByWindow.set(winId, space.spaceId);
    if (winId === undefined || winId === this.opts.windowManager.getActiveWindowId()) this.activeSpaceId = space.spaceId;
    this.newTabFromUi(this.opts.getHomeUrl(), space.spaceId, winId);
    return space;
  }

  bindTarget(params: T.BindTargetParams): { ok: true } {
    const tab = this.tabs.get(params.tabId);
    if (tab) {
      if (tab.targetId && tab.targetId !== params.targetId) this.targetIdToTabId.delete(tab.targetId);
      tab.targetId = params.targetId;
      this.targetIdToTabId.set(params.targetId, tab.tabId);
      this.opts.emitState();
    }
    return { ok: true };
  }

  closeTab(params: T.CloseTabParams, byUser = false): T.CloseTabResult {
    const tab = this.findTab(params.tabId, params.targetId);
    if (!tab) return { closed: false, remainingTabs: this.tabs.size };
    const space = this.spaces.get(tab.spaceId);
    this.opts.persistence.pushClosedTab({ url: tab.url, title: tab.title, spaceId: tab.spaceId, isolation: space?.isolation ?? "shared", profileId: space?.profileId, closedAt: Date.now() });
    const idx = this.tabOrder.indexOf(tab.tabId);
    if (idx >= 0) this.tabOrder.splice(idx, 1);
    this.deleteTabMaps(tab);

    const closedWin = tab.windowId;
    if (this.activeTabByWindow.get(closedWin) === tab.tabId) {
      const next = this.findNeighborTab(closedWin, tab.spaceId, idx) ?? this.findNeighborTab(closedWin, undefined, idx);
      if (next) this.activateTabInternal(next.tabId, false);
      else { this.activeTabByWindow.delete(closedWin); this.opts.windowManager.mountTabView(closedWin, null); if (this.activeTabId === tab.tabId) this.activeTabId = null; }
    } else if (this.activeTabId === tab.tabId) {
      const activeWin = this.opts.windowManager.getActiveWindowId();
      this.activeTabId = (activeWin !== null ? this.activeTabByWindow.get(activeWin) : undefined) ?? this.tabOrder[this.tabOrder.length - 1] ?? null;
    }

    if (tab.view) this.destroyTabView(tab.view);
    if (byUser) {
      this.opts.emitEvent("tabClosedByUser", { tabId: tab.tabId, targetId: tab.targetId, spaceId: tab.spaceId });
      if (!this.hasTabsInWindow(closedWin)) {
        if (this.opts.windowManager.getWindowCount() > 1) this.opts.windowManager.closeWindow(closedWin);
        else if (this.tabs.size === 0) this.newTabFromUi(this.opts.getHomeUrl(), this.getActiveSpaceId(closedWin), closedWin);
      }
    }
    this.scheduleSessionSave();
    this.opts.emitState();
    return { closed: true, remainingTabs: this.tabs.size };
  }

  activateTab(params: T.ActivateTabParams, byUser = false): T.ActivateTabResult {
    const tab = this.findTab(params.tabId, params.targetId);
    if (!tab) return { activated: false };
    this.activateTabInternal(tab.tabId, byUser);
    return { activated: true, windowId: tab.windowId };
  }

  reopenClosedTab(windowId?: number): boolean {
    const closed = this.opts.persistence.popClosedTab();
    if (!closed) return false;
    this.ensureSpace(closed.spaceId, { isolation: closed.isolation, profileId: closed.profileId });
    this.newTabFromUi(closed.url, closed.spaceId, windowId);
    this.opts.emitState();
    return true;
  }

  setSpace(spaceId: string, windowId?: number): boolean {
    const space = this.spaces.get(spaceId);
    if (!space) return false;
    const winId = this.resolveWindowId(windowId);
    if (winId !== undefined) this.activeSpaceByWindow.set(winId, space.spaceId);
    if (winId === undefined || winId === this.opts.windowManager.getActiveWindowId()) this.activeSpaceId = space.spaceId;
    for (const id of this.tabOrder) {
      const t = this.tabs.get(id);
      if (t && t.spaceId === spaceId && (winId === undefined || t.windowId === winId)) {
        this.activateTabInternal(t.tabId, true);
        return true;
      }
    }
    this.newTabFromUi(this.opts.getHomeUrl(), spaceId, winId);
    return true;
  }

  setSpaceState(params: T.SetSpaceStateParams): { ok: true } {
    const space = this.ensureSpace(params.spaceId, { name: params.name });
    space.status = params.status; space.reason = params.reason;
    this.opts.emitState();
    return { ok: true };
  }

  setHandOff(params: T.SetHandOffParams): { ok: true } {
    const space = this.ensureSpace(params.spaceId);
    space.status = params.active ? "handoff" : "idle";
    space.reason = params.active ? params.reason : undefined;
    if (params.active && params.targetId) this.activateTab({ targetId: params.targetId }, false);
    this.opts.emitState();
    return { ok: true };
  }

  getOverlayCapabilities() {
    return {
      overlayProtocol: 1 as const,
      backend: "electron_shell" as const,
      modeLabel: "ELECTRON_SHELL" as const,
      capabilities: ["window_glow", "trusted_controls", "clean_capture", "orb_timeline"],
    };
  }

  private computeShellControls(state: T.AgentOverlaySnapshot["state"], authority: T.AgentOverlayAuthority): T.AgentOverlayCommand[] {
    if (state === "idle" || state === "stopped" || state === "stopping") return [];
    if (state === "waiting_user" || authority === "user") return ["resume", "stop"];
    if (state === "paused") return ["resume", "takeover", "stop"];
    return ["pause", "takeover", "stop"];
  }

  private defaultOverlaySnapshot(spaceId: string, name: string): T.AgentOverlaySnapshot {
    return {
      overlayProtocol: 1 as const, backend: "electron_shell" as const, spaceId,
      epoch: 1, seq: 0, state: "idle" as const, authority: "none" as const, ownership: "agent" as const,
      risk: "none" as const, title: name, caption: "", reason: "", controls: [], pendingActionCount: 0,
      timeline: [], updatedAt: Date.now(),
    };
  }

  setAgentOverlay(params: T.SetAgentOverlayParams): { ok: boolean; reason?: string; state: T.AgentOverlaySnapshot } {
    if (
      !params || typeof params !== "object" ||
      typeof params.spaceId !== "string" || !params.spaceId.trim() ||
      !Number.isInteger(params.epoch) || params.epoch < 0 ||
      !Number.isInteger(params.seq) || params.seq < 0 ||
      !T.isValidOverlayState(params.state) ||
      !T.isValidOverlayAuthority(params.authority) ||
      (params.ownership !== undefined && !T.isValidOverlayOwnership(params.ownership)) ||
      (params.risk !== undefined && !T.isValidOverlayRisk(params.risk)) ||
      (params.pendingActionCount !== undefined && (!Number.isFinite(params.pendingActionCount) || params.pendingActionCount < 0))
    ) {
      const spaceId = typeof params?.spaceId === "string" && params.spaceId.trim() ? params.spaceId : "invalid";
      const existing = this.spaces.get(spaceId);
      return { ok: false, reason: "invalid_params", state: existing?.overlay ?? this.defaultOverlaySnapshot(spaceId, existing?.name ?? spaceId) };
    }
    const existing = this.spaces.get(params.spaceId);
    const prev = existing?.overlay;
    if (prev && (params.epoch < prev.epoch || (params.epoch === prev.epoch && params.seq <= prev.seq))) {
      return { ok: false, reason: params.epoch < prev.epoch ? "stale_epoch" : "out_of_order_seq", state: prev };
    }
    const space = existing ?? this.ensureSpace(params.spaceId, { name: typeof params.title === "string" ? params.title : undefined });
    const timeline = prev ? [...prev.timeline] : [];
    if (params.timelineEntry && typeof params.timelineEntry === "object") {
      timeline.push(T.sanitizeOverlayTimelineEntry(params.timelineEntry));
      if (timeline.length > T.AGENT_OVERLAY_TOKENS.maxTimelineEntries) {
        timeline.splice(0, timeline.length - T.AGENT_OVERLAY_TOKENS.maxTimelineEntries);
      }
    }
    const next: T.AgentOverlaySnapshot = {
      overlayProtocol: 1,
      backend: "electron_shell",
      spaceId: params.spaceId,
      epoch: params.epoch,
      seq: params.seq,
      state: params.state,
      authority: params.authority,
      ownership: params.ownership ?? prev?.ownership ?? "agent",
      risk: params.risk ?? prev?.risk ?? "none",
      title: (typeof params.title === "string" ? params.title : prev?.title ?? space.name).slice(0, 80),
      caption: (typeof params.caption === "string" ? params.caption : prev?.caption ?? "").slice(0, 24),
      reason: typeof params.reason === "string" ? params.reason : "",
      controls: this.computeShellControls(params.state, params.authority),
      pendingActionCount: Math.max(0, Math.floor(params.pendingActionCount ?? prev?.pendingActionCount ?? 0)),
      timeline,
      updatedAt: Date.now(),
    };
    space.overlay = next;
    space.status = next.state === "waiting_user" ? "handoff" : next.state;
    space.reason = next.reason || undefined;
    this.opts.emitState();
    return { ok: true, state: next };
  }

  controlTask(params: T.ShellControlTaskParams): { ok: boolean; status: string; releaseClaim?: boolean; closeTargetsAllowed?: boolean; state: T.AgentOverlaySnapshot } {
    if (
      !params || typeof params !== "object" ||
      typeof params.spaceId !== "string" || !params.spaceId.trim() ||
      !Number.isInteger(params.leaseEpoch) || params.leaseEpoch < 0 ||
      typeof params.requestId !== "string" || !params.requestId.trim() ||
      !T.isValidOverlayCommand(params.command)
    ) {
      const spaceId = typeof params?.spaceId === "string" && params.spaceId.trim() ? params.spaceId : "invalid";
      const existing = this.spaces.get(spaceId);
      const status = params && !T.isValidOverlayCommand(params.command) ? "rejected_invalid_command" : "rejected_invalid_params";
      return { ok: false, status, state: existing?.overlay ?? this.defaultOverlaySnapshot(spaceId, existing?.name ?? spaceId) };
    }
    const existingCache = this.controlTaskCache.get(params.spaceId);
    const cached = existingCache?.find((entry) => entry.requestId === params.requestId);
    if (cached) return { ...cached.result };
    const existing = this.spaces.get(params.spaceId);
    const cur = existing?.overlay ?? this.defaultOverlaySnapshot(params.spaceId, existing?.name ?? params.spaceId);
    if (params.leaseEpoch !== cur.epoch) {
      return { ok: false, status: "rejected_stale_epoch", state: cur };
    }
    const space = existing ?? this.ensureSpace(params.spaceId);
    const isBorrowedUser = cur.ownership === "user";
    let state = cur.state;
    let authority = cur.authority;
    let epoch = cur.epoch;
    let risk = cur.risk;
    let reason = cur.reason;
    let pendingActionCount = cur.pendingActionCount;
    let releaseClaim = false;
    let closeTargetsAllowed = false;
    if (params.command === "pause") {
      if (state !== "planning" && state !== "acting") return { ok: false, status: "rejected_invalid_transition", state: cur };
      state = "paused"; reason = "paused_by_user";
    } else if (params.command === "resume") {
      if (state !== "paused" && state !== "waiting_user") return { ok: false, status: "rejected_invalid_transition", state: cur };
      epoch += 1; state = "planning"; authority = "agent"; risk = "none"; reason = "resumed_by_user";
    } else if (params.command === "takeover") {
      epoch += 1; state = "waiting_user"; authority = "user"; risk = "none"; reason = "manual_takeover";
    } else {
      epoch += 1; authority = "none";
      releaseClaim = isBorrowedUser; closeTargetsAllowed = !isBorrowedUser;
      state = pendingActionCount > 0 ? "stopping" : "stopped";
      if (state === "stopped") pendingActionCount = 0;
      reason = state === "stopping" ? "stopping_inflight_actions" : isBorrowedUser ? "released_user_window" : "stopped_by_user";
    }
    const next: T.AgentOverlaySnapshot = {
      ...cur, epoch, seq: cur.seq + 1, state, authority, risk, reason, pendingActionCount,
      controls: this.computeShellControls(state, authority), updatedAt: Date.now(),
    };
    space.overlay = next;
    space.status = next.state === "waiting_user" ? "handoff" : next.state;
    space.reason = next.reason || undefined;
    const result = { ok: true, status: "accepted", releaseClaim, closeTargetsAllowed, state: next };
    const cache = existingCache ?? [];
    cache.push({ requestId: params.requestId, result });
    if (cache.length > 64) cache.splice(0, cache.length - 64);
    this.controlTaskCache.set(params.spaceId, cache);
    this.opts.emitState();
    return result;
  }

  toggleHandOffFromUi(windowId?: number): void {
    const space = this.spaces.get(this.getActiveSpaceId(windowId));
    if (!space) return;
    this.opts.emitEvent("handOffToggleByUser", { spaceId: space.spaceId, targetId: this.getActiveTab(windowId)?.targetId });
    space.status = space.status === "handoff" ? "idle" : "handoff";
    if (space.status === "idle") space.reason = undefined;
    this.opts.emitState();
  }

  dismissAuthHandoff(windowId?: number): boolean {
    const tab = this.getActiveTab(windowId);
    if (!tab?.authHandoff) return false;
    if (!tab.authHandoff.dismissed) {
      tab.authAttempt = undefined;
      tab.authHandoff = { ...tab.authHandoff, dismissed: true };
      this.opts.emitState();
    }
    return true;
  }

  private isAutoRouteEnabled(): boolean {
    return Boolean(this.opts.persistence.getTrustedGoogleAutoRoute?.());
  }

  private applyTrustedChromeOutcome(
    record: TabRecord,
    targetUrl: string,
    res: LaunchSystemBrowserResult,
    forceSyncOmnibox = true,
    attempt: AuthAttempt = {},
  ): void {
    record.authAttempt = undefined;
    if (res.launched) {
      attempt.launch = res;
      record.authAttempt = attempt;
      record.authHandoff = {
        reason: "trusted_chrome_routed",
        provider: "Google",
        blockedUrl: targetUrl,
        handoffUrl: res.url,
        dismissed: false,
        mode: "routed",
        browserName: res.browserName,
        forceSyncOmnibox,
      };
      this.opts.emitEvent("authHandoffRouted", {
        tabId: record.tabId,
        windowId: record.windowId,
        url: res.url,
        browserName: res.browserName,
      });
    } else if (res.reason === "no_system_browser") {
      record.authHandoff = {
        reason: "no_system_browser",
        provider: "Google",
        blockedUrl: targetUrl,
        handoffUrl: res.url,
        dismissed: false,
        mode: "no_browser",
        installHint: res.installHint ?? TRUSTED_CHROME_NO_BROWSER_HINT,
        forceSyncOmnibox,
      };
    } else {
      record.authHandoff = {
        reason: res.reason,
        provider: "Google",
        blockedUrl: targetUrl,
        handoffUrl: res.url,
        dismissed: false,
        mode: "rejected",
        ...(res.installHint ? { installHint: res.installHint } : {}),
        forceSyncOmnibox,
      };
    }
  }

  private maybeAutoRouteGoogleUrl(
    record: TabRecord,
    targetUrl: string,
    opts?: { forceSyncOmnibox?: boolean; force?: boolean; fallbackHandoffUrl?: string },
  ): boolean {
    if (
      !this.isAutoRouteEnabled() ||
      (!isTrustedGoogleRouteUrl(targetUrl) && detectAuthHandoffRequirement(targetUrl) === null)
    ) {
      return false;
    }
    const rawClean = resolveExternalAuthUrl(targetUrl);
    const cleanTarget =
      rawClean === GOOGLE_SIGNIN_FALLBACK_URL && opts?.fallbackHandoffUrl
        ? resolveExternalAuthUrl(opts.fallbackHandoffUrl)
        : rawClean;
    if (
      !opts?.force &&
      record.authHandoff?.mode === "routed" &&
      record.authHandoff.handoffUrl === cleanTarget
    ) {
      return true;
    }
    const launcher = this.opts.launchTrustedChrome ?? launchTrustedChromeSpace;
    const targetTabId = record.tabId;
    const forceSyncOmnibox = opts?.forceSyncOmnibox ?? true;
    const attempt: AuthAttempt = {};
    record.authAttempt = attempt;
    const res = launcher(cleanTarget, {
      sourceUrl: targetUrl,
      onError: (err: Error) => {
        if (this.tabs.get(targetTabId)?.authAttempt !== attempt) return;
        this.setAuthHandoffOutcomeForTab(
          targetTabId,
          cleanTarget,
          classifyTrustedChromeSpawnError(cleanTarget, err),
          forceSyncOmnibox,
        );
      },
    });
    if (record.authAttempt !== attempt) return true;
    this.applyTrustedChromeOutcome(record, cleanTarget, res, forceSyncOmnibox, attempt);
    if (forceSyncOmnibox) record.loading = false;
    this.opts.emitState();
    return true;
  }

  setAuthHandoffOutcomeForTab(
    tabId: string | undefined,
    targetUrl: string,
    res: LaunchSystemBrowserResult,
    forceSyncOmnibox = true,
  ): boolean {
    const tab = tabId ? this.tabs.get(tabId) : undefined;
    if (!tab) return false;
    if (!res.launched && res.failedLaunch && tab.authAttempt?.launch !== res.failedLaunch) return false;
    this.applyTrustedChromeOutcome(tab, targetUrl, res, forceSyncOmnibox);
    this.opts.emitState();
    return true;
  }

  setAuthHandoffOutcome(windowId: number | undefined, targetUrl: string, res: LaunchSystemBrowserResult): boolean {
    return this.setAuthHandoffOutcomeForTab(this.getActiveTab(windowId)?.tabId, targetUrl, res);
  }

  markAuthHandoffRoutedByHostForTab(tabId: string | undefined, targetUrl: string): boolean {
    const tab = tabId ? this.tabs.get(tabId) : undefined;
    if (!tab) return false;
    this.applyTrustedChromeOutcome(tab, targetUrl, {
      launched: true,
      binary: "",
      url: targetUrl,
      browserName: "Trusted Chrome",
    });
    this.opts.emitState();
    return true;
  }

  markAuthHandoffRoutedByHost(windowId: number | undefined, targetUrl: string): boolean {
    return this.markAuthHandoffRoutedByHostForTab(this.getActiveTab(windowId)?.tabId, targetUrl);
  }

  async closeSpace(params: T.CloseSpaceParams): Promise<T.CloseSpaceResult> {
    const space = this.spaces.get(params.spaceId);
    let closedTabs = 0;
    for (const tabId of this.tabOrder.filter((id) => this.tabs.get(id)?.spaceId === params.spaceId)) {
      if (this.closeTab({ tabId }, false).closed) closedTabs += 1;
    }
    if (space?.isolation === "ephemeral" && params.spaceId !== "default") {
      const sess = session.fromPartition(T.resolvePartition(params.spaceId, "ephemeral", space.profileId));
      await sess.clearStorageData().catch(() => {});
      await sess.clearCache?.().catch(() => {});
    }
    if (params.spaceId !== "default") {
      this.spaces.delete(params.spaceId);
      if (this.activeSpaceId === params.spaceId) this.activeSpaceId = "default";
      for (const [winId, spId] of this.activeSpaceByWindow) {
        if (spId === params.spaceId) this.activeSpaceByWindow.set(winId, "default");
      }
    }
    this.opts.emitState();
    return { closedTabs };
  }

  toggleMute(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    tab.muted = !tab.muted;
    if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.setAudioMuted(tab.muted);
    this.opts.emitState();
    return tab.muted;
  }

  private resolveNavigationTarget(input: string): string {
    return T.normalizeNavigationInput(input, this.opts.getHomeUrl(), this.opts.getStudioUrl?.());
  }

  navigate(input: string, windowId?: number): void {
    const trimmed = input.trim();
    const route = trimmed.match(/^cairn:\/\/(bookmarks|history|downloads)\/?$/i)?.[1]?.toLowerCase();
    if (route && Object.hasOwn(OVERLAY_ROUTES, route)) { this.openOverlay(OVERLAY_ROUTES[route], undefined, windowId); return; }
    const url = this.resolveNavigationTarget(trimmed);
    const tab = this.getActiveTab(windowId);
    if (!tab) {
      this.newTabFromUi(url, this.getActiveSpaceId(windowId), windowId);
      return;
    }
    if (this.maybeAutoRouteGoogleUrl(tab, url)) return;
    tab.authAttempt = undefined;
    tab.authHandoff = null;
    tab.preserveHandoffOnInitialUrl = undefined;
    tab.url = url; this.opts.emitState();
    this.ensureTabView(tab, url);
    this.scheduleSessionSave();
  }

  openHome(view?: string, windowId?: number): void {
    if (view && Object.hasOwn(OVERLAY_ROUTES, view)) { this.openOverlay(OVERLAY_ROUTES[view], undefined, windowId); return; }
    const home = this.opts.getHomeUrl();
    const targetUrl = view ? `${home}#${encodeURIComponent(view)}` : home;
    const tab = this.getActiveTab(windowId);
    if (!tab) this.newTabFromUi(targetUrl, this.getActiveSpaceId(windowId), windowId);
    else {
      if (this.maybeAutoRouteGoogleUrl(tab, targetUrl)) return;
      tab.authAttempt = undefined;
      tab.authHandoff = null;
      tab.preserveHandoffOnInitialUrl = undefined;
      tab.url = targetUrl;
      this.opts.emitState();
      this.ensureTabView(tab, targetUrl);
      this.scheduleSessionSave();
    }
  }

  private getWc(windowId?: number): WebContents | undefined {
    const wc = this.getActiveTab(windowId)?.view?.webContents;
    return wc && !wc.isDestroyed() ? wc : undefined;
  }
  goBack(windowId?: number): void { const nh = this.getWc(windowId)?.navigationHistory; if (nh?.canGoBack?.()) nh.goBack(); }
  goForward(windowId?: number): void { const nh = this.getWc(windowId)?.navigationHistory; if (nh?.canGoForward?.()) nh.goForward(); }
  reload(windowId?: number): void {
    const tab = this.getActiveTab(windowId);
    const syncedHandoffUrl =
      tab?.authHandoff?.forceSyncOmnibox &&
      (tab.authHandoff.handoffUrl !== GOOGLE_SIGNIN_FALLBACK_URL || !detectAuthHandoffRequirement(tab.url))
        ? tab.authHandoff.handoffUrl
        : undefined;
    const routeCandidate = syncedHandoffUrl ?? tab?.url ?? "";
    if (
      tab &&
      this.isAutoRouteEnabled() &&
      (isTrustedGoogleRouteUrl(routeCandidate) ||
        detectAuthHandoffRequirement(routeCandidate) !== null ||
        detectAuthHandoffRequirement(tab.url) !== null)
    ) {
      const targetUrl =
        isTrustedGoogleRouteUrl(routeCandidate) ||
        detectAuthHandoffRequirement(routeCandidate) !== null
          ? routeCandidate
          : tab.url;
      this.maybeAutoRouteGoogleUrl(tab, targetUrl, {
        force: true,
        fallbackHandoffUrl: syncedHandoffUrl,
      });
      return;
    }
    this.getWc(windowId)?.reload();
  }
  stop(windowId?: number): void { this.getWc(windowId)?.stop(); }
  printPage(windowId?: number): void { this.getWc(windowId)?.print(); }
  openDevTools(windowId?: number): void { this.getWc(windowId)?.openDevTools({ mode: "detach" }); }

  setZoom(action: T.ZoomAction, windowId?: number): number {
    const tab = this.getActiveTab(windowId);
    if (!tab) return 1;
    const cur = tab.zoomFactor || 1;
    const next = action === "in" ? Math.min(3, Math.round((cur + 0.1) * 100) / 100) : action === "out" ? Math.max(0.25, Math.round((cur - 0.1) * 100) / 100) : 1;
    tab.zoomFactor = next;
    if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.setZoomFactor(next);
    this.scheduleSessionSave();
    this.opts.emitState();
    return next;
  }

  findInPage(text: string, opts?: T.FindOptions, windowId?: number): void {
    const winId = this.resolveWindowId(windowId);
    const tab = this.getActiveTab(winId);
    if (!tab || !tab.view || winId === undefined) return;
    if (!text) { this.stopFindInPage(winId); return; }
    const cur = this.findStateByWindow.get(winId) ?? { ...EMPTY_FIND };
    this.findStateByWindow.set(winId, { ...cur, active: true, text });
    tab.view.webContents.findInPage(text, { forward: opts?.forward ?? true, findNext: opts?.findNext ?? false, matchCase: opts?.matchCase ?? false });
    this.opts.emitState();
  }

  stopFindInPage(windowId?: number): void {
    const winId = this.resolveWindowId(windowId);
    this.getWc(winId)?.stopFindInPage("clearSelection");
    if (winId !== undefined) this.findStateByWindow.set(winId, { ...EMPTY_FIND });
    if (this.getActiveOverlay(winId) === "find") this.closeOverlay(winId); else this.opts.emitState();
  }

  openOverlay(kind: T.OverlayKind, anchor?: T.OverlayAnchor, windowId?: number): void {
    const winId = this.resolveWindowId(windowId);
    if (winId === undefined) return;
    if (kind === "none") { this.closeOverlay(winId); return; }
    this.overlayByWindow.set(winId, { kind, anchor });
    if (kind === "find") {
      const cur = this.findStateByWindow.get(winId) ?? { ...EMPTY_FIND };
      this.findStateByWindow.set(winId, { ...cur, active: true });
    }
    this.opts.windowManager.setOverlayState(kind, anchor, winId);
    this.opts.emitState();
  }

  closeOverlay(windowId?: number): void {
    const winId = this.resolveWindowId(windowId);
    if (winId === undefined) return;
    const current = this.getActiveOverlay(winId);
    if (current === "none") return;
    if (current === "find") {
      this.getWc(winId)?.stopFindInPage("clearSelection");
      this.findStateByWindow.set(winId, { ...EMPTY_FIND });
    }
    this.overlayByWindow.set(winId, { kind: "none", anchor: undefined });
    this.opts.windowManager.setOverlayState("none", undefined, winId);
    this.opts.emitState();
  }

  handleWindowClosed(windowId: number): void {
    const notifyHost = this.opts.windowManager.getWindowCount() > 0;
    for (let i = this.tabOrder.length - 1; i >= 0; i -= 1) {
      const tab = this.tabs.get(this.tabOrder[i]);
      if (!tab || tab.windowId !== windowId) continue;
      this.tabOrder.splice(i, 1);
      this.deleteTabMaps(tab);
      if (tab.view) this.destroyTabView(tab.view);
      if (notifyHost) this.opts.emitEvent("tabClosedByUser", { tabId: tab.tabId, targetId: tab.targetId, spaceId: tab.spaceId });
    }
    this.activeTabByWindow.delete(windowId);
    this.activeSpaceByWindow.delete(windowId);
    this.overlayByWindow.delete(windowId);
    this.findStateByWindow.delete(windowId);
    const nextActiveWin = this.opts.windowManager.getActiveWindowId();
    if (nextActiveWin !== null) {
      const nextActiveTabId = this.activeTabByWindow.get(nextActiveWin) ?? null;
      if (nextActiveTabId && this.tabs.has(nextActiveTabId)) {
        this.activeTabId = nextActiveTabId;
        this.activeSpaceId = this.tabs.get(nextActiveTabId)!.spaceId;
      } else if (this.activeTabId && !this.tabs.has(this.activeTabId)) {
        this.activeTabId = null;
      }
    } else if (this.activeTabId && !this.tabs.has(this.activeTabId)) {
      this.activeTabId = null;
    }
    if (!this.quitting && this.opts.windowManager.getWindowCount() > 0) this.scheduleSessionSave();
    else if (this.opts.windowManager.getWindowCount() === 0) this.clearSessionSaveTimer();
    this.opts.emitState();
  }

  handleKeyboardShortcut(input: Electron.Input, event: Electron.Event, sourceWebContents: WebContents): void {
    if (input.type !== "keyDown") return;
    const winId = this.getWindowIdForWebContents(sourceWebContents);
    const lower = input.key.toLowerCase();
    if (input.control && !input.alt && !input.meta) {
      if (lower === "a" && input.shift) {
        event.preventDefault();
        if (!input.isAutoRepeat) this.opts.windowManager.toggleCockpit(winId);
        return;
      }
      if (Object.hasOwn(this.ctrlKeys, lower)) { event.preventDefault(); this.ctrlKeys[lower](Boolean(input.shift), winId); return; }
    }
    if (input.alt && !input.control && !input.meta && Object.hasOwn(this.altKeys, lower)) { event.preventDefault(); this.altKeys[lower](winId); return; }
    if (!input.control && !input.alt && !input.meta) {
      if (Object.hasOwn(this.bareKeys, lower)) { event.preventDefault(); this.bareKeys[lower](winId); return; }
      if (lower === "escape") {
        if (this.getActiveOverlay(winId) !== "none") { event.preventDefault(); this.closeOverlay(winId); }
        else if (this.getActiveTab(winId)?.loading) { event.preventDefault(); this.stop(winId); }
        else if (this.opts.windowManager.isWindowFullscreen(winId)) { event.preventDefault(); this.opts.windowManager.toggleFullscreen(winId); }
      }
    }
  }

  private wireWebContents(record: TabRecord, view: WebContentsView): void {
    const wc = view.webContents;
    let lastHistUrl = ""; let lastHistTitle = "";
    const urlBase = (url: string) => url.split(/[?#]/, 1)[0];
    attachPageContextMenu(wc, {
      openLinkInNewTab: (linkUrl) => this.newTabFromUi(linkUrl, record.spaceId, record.windowId),
      openLinkInNewWindow: (linkUrl) => this.newWindowFromUi(linkUrl, record.spaceId),
    });
    wc.setWindowOpenHandler(({ url, disposition, features }) => {
      const trimmed = url.trim();
      if (!trimmed || /^(cairn-ui|javascript):/i.test(trimmed)) return { action: "deny" };
      if (this.maybeAutoRouteGoogleUrl(record, trimmed, { forceSyncOmnibox: false })) return { action: "deny" };
      const wantsNewWindow = disposition === "new-window" || /(?:^|,)\s*(?:popup|width|height)\b/i.test(features ?? "");
      if (wantsNewWindow) {
        const homeBase = urlBase(this.opts.getHomeUrl());
        const recordBase = urlBase(record.url);
        if (trimmed === "about:blank" && homeBase && recordBase === homeBase) {
          this.newWindowFromUi(undefined, record.spaceId);
        } else {
          this.newWindowFromUi(trimmed, record.spaceId);
        }
      } else {
        this.newTabFromUi(trimmed, record.spaceId, record.windowId, disposition !== "background-tab");
      }
      return { action: "deny" };
    });
    const sync = (recordHist: boolean) => {
      record.canGoBack = wc.navigationHistory?.canGoBack?.() ?? false;
      record.canGoForward = wc.navigationHistory?.canGoForward?.() ?? false;
      record.url = wc.getURL() || record.url;
      record.title = wc.getTitle() || record.title;
      record.zoomFactor = wc.getZoomFactor();
      if (recordHist && (record.url !== lastHistUrl || record.title !== lastHistTitle)) {
        lastHistUrl = record.url; lastHistTitle = record.title;
        const homeBase = urlBase(this.opts.getHomeUrl());
        if (!homeBase || urlBase(record.url) !== homeBase) {
          void this.opts.persistence.appendHistory(record.url, record.title);
        }
      }
      this.scheduleSessionSave();
      this.opts.emitState();
    };
    const updateAuthHandoff = (navUrl: string, isInPage: boolean) => {
      const prev = record.authHandoff;
      if (
        isInPage &&
        (prev?.mode === "routed" || prev?.mode === "no_browser" || prev?.reason === "spawn_failed")
      ) {
        return;
      }
      const hint = detectAuthHandoffRequirement(navUrl);
      if (hint) {
        const isSameReason = prev?.reason === hint.reason;
        const isStrippedInPage =
          isInPage &&
          isSameReason &&
          hint.handoffUrl === GOOGLE_SIGNIN_FALLBACK_URL &&
          prev.handoffUrl !== GOOGLE_SIGNIN_FALLBACK_URL;
        const effectiveHandoffUrl = isStrippedInPage ? prev.handoffUrl : hint.handoffUrl;
        const effectiveBlockedUrl = isStrippedInPage ? prev.blockedUrl : hint.blockedUrl;
        if (this.isAutoRouteEnabled()) {
          this.maybeAutoRouteGoogleUrl(record, navUrl, {
            fallbackHandoffUrl: isStrippedInPage ? effectiveHandoffUrl : undefined,
          });
          return;
        }
        const isSameIncident =
          isSameReason && (prev.blockedUrl === hint.blockedUrl || isStrippedInPage);
        if (isSameIncident && prev.dismissed) {
          return;
        }
        record.authAttempt = undefined;
        record.authHandoff = {
          reason: hint.reason,
          provider: hint.provider,
          blockedUrl: effectiveBlockedUrl,
          handoffUrl: effectiveHandoffUrl,
          dismissed: false,
          mode: "rejected",
          forceSyncOmnibox: true,
        };
        if (!isSameIncident) {
          this.opts.emitEvent("authHandoffRequired", {
            tabId: record.tabId,
            windowId: record.windowId,
            ...hint,
            handoffUrl: effectiveHandoffUrl,
          });
        }
      } else if (record.authHandoff) {
        record.authAttempt = undefined;
        record.authHandoff = null;
      }
    };
    const on = wc.on.bind(wc);
    const isTopLevelFrame = (ev: unknown, isMainFrameArg?: boolean): boolean => {
      if (typeof isMainFrameArg === "boolean") return isMainFrameArg;
      const evObj = ev as { isMainFrame?: unknown; frame?: unknown } | null | undefined;
      if (typeof evObj?.isMainFrame === "boolean") return evObj.isMainFrame;
      const mainFrame = (wc as unknown as { mainFrame?: unknown }).mainFrame;
      if (evObj?.frame && mainFrame) return evObj.frame === mainFrame;
      return true;
    };
    const handlePreNavigation = (
      ev: { preventDefault?: () => void; url?: string; isSameDocument?: boolean },
      urlArg?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => {
      if (ev?.isSameDocument || isInPlace === true) return;
      if (!isTopLevelFrame(ev, isMainFrame)) return;
      const targetUrl = typeof urlArg === "string" ? urlArg : (ev?.url ?? "");
      if (targetUrl && this.maybeAutoRouteGoogleUrl(record, targetUrl)) {
        ev.preventDefault?.();
      } else if (targetUrl) {
        record.authAttempt = undefined;
      }
    };
    on("will-navigate", handlePreNavigation);
    on("will-redirect", handlePreNavigation);
    on("page-title-updated", (_e, title) => { record.title = title || record.title; this.scheduleSessionSave(); this.opts.emitState(); });
    on("page-favicon-updated", (_e, favicons) => { if (favicons.length > 0) { record.favicon = favicons[0]; this.opts.emitState(); } });
    on("did-start-loading", () => { record.loading = true; this.opts.emitState(); });
    on("did-stop-loading", () => { record.loading = false; sync(true); });
    on("did-navigate", (_e, url) => {
      record.url = url;
      if (record.preserveHandoffOnInitialUrl !== undefined) {
        const expectedInitial = record.preserveHandoffOnInitialUrl;
        record.preserveHandoffOnInitialUrl = undefined;
        if (url === expectedInitial) {
          sync(true);
          return;
        }
      }
      updateAuthHandoff(url, false);
      sync(true);
    });
    on("did-navigate-in-page", (_e, url, isMainFrame) => {
      if (isMainFrame === false) return;
      if (record.url !== url) record.authAttempt = undefined;
      record.url = url;
      updateAuthHandoff(url, true);
      sync(false);
    });
    on("audio-state-changed", (e) => { record.audible = e.audible; this.opts.emitState(); });
    on("found-in-page", (_e, res) => {
      const cur = this.findStateByWindow.get(record.windowId) ?? { ...EMPTY_FIND };
      this.findStateByWindow.set(record.windowId, { ...cur, active: true, activeMatchOrdinal: res.activeMatchOrdinal, matches: res.matches });
      this.opts.emitState();
    });
    on("enter-html-full-screen", () => this.opts.windowManager.setHtmlFullscreen(record.windowId, true));
    on("leave-html-full-screen", () => this.opts.windowManager.setHtmlFullscreen(record.windowId, false));
    on("before-input-event", (event, input) => this.handleKeyboardShortcut(input, event, wc));
  }

  private activateTabInternal(tabId: string, byUser: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    const view = this.ensureTabView(tab);
    this.activeTabByWindow.set(tab.windowId, tab.tabId);
    this.activeSpaceByWindow.set(tab.windowId, tab.spaceId);
    if (tab.windowId === this.opts.windowManager.getActiveWindowId() || byUser || this.activeTabId === null) {
      this.activeTabId = tab.tabId;
      this.activeSpaceId = tab.spaceId;
    }
    this.opts.windowManager.mountTabView(tab.windowId, view);
    if (byUser) this.opts.emitEvent("tabActivatedByUser", { tabId: tab.tabId, targetId: tab.targetId, spaceId: tab.spaceId });
    this.scheduleSessionSave();
    this.opts.emitState();
  }

  private clearSessionSaveTimer(): void {
    if (this.sessionSaveTimer) {
      clearTimeout(this.sessionSaveTimer);
      this.sessionSaveTimer = null;
    }
  }

  scheduleSessionSave(): void {
    if (!this.sessionPersistenceEnabled || this.quitting || this.restoringSession) return;
    this.clearSessionSaveTimer();
    this.sessionSaveTimer = setTimeout(() => {
      this.sessionSaveTimer = null;
      void this.saveSessionNow();
    }, SESSION_SAVE_DEBOUNCE_MS);
    this.sessionSaveTimer.unref?.();
  }

  buildSessionSnapshot(): SessionSnapshot {
    const allWindows = this.opts.windowManager.getAllWindows();
    const activeWinId = this.opts.windowManager.getActiveWindowId();
    const windows: SessionWindowRecord[] = [];
    let activeWindowIndex = 0;

    for (const managedWin of allWindows) {
      const winActiveTabId = this.activeTabByWindow.get(managedWin.windowId);
      const keptTabs: SessionTabRecord[] = [];
      let activeTabIndex = 0;
      for (const tabId of this.tabOrder) {
        const t = this.tabs.get(tabId);
        if (!t || t.windowId !== managedWin.windowId) continue;
        const space = this.spaces.get(t.spaceId);
        if (!space || !isPersistableIsolation(space.isolation)) continue;
        const cleanUrl = sanitizeSessionUrl(t.url);
        if (!cleanUrl) continue;
        if (t.tabId === winActiveTabId) activeTabIndex = keptTabs.length;
        keptTabs.push({
          url: cleanUrl,
          title: t.title || "New Tab",
          spaceId: space.spaceId,
          spaceName: space.name,
          isolation: space.isolation,
          ...(space.profileId ? { profileId: space.profileId } : {}),
          ...(t.zoomFactor !== 1 ? { zoomFactor: t.zoomFactor } : {}),
        });
      }
      if (keptTabs.length === 0) continue;
      if (activeTabIndex >= keptTabs.length) activeTabIndex = 0;
      const rawActiveSpace = this.getActiveSpaceId(managedWin.windowId);
      const activeSpaceId = keptTabs.some((t) => t.spaceId === rawActiveSpace) ? rawActiveSpace : keptTabs[activeTabIndex].spaceId;
      const { bounds, maximized } = this.opts.windowManager.getWindowBoundsSnapshot(managedWin.windowId);
      if (managedWin.windowId === activeWinId) activeWindowIndex = windows.length;
      windows.push({
        ...(bounds ? { bounds } : {}),
        maximized,
        activeSpaceId,
        activeTabIndex,
        tabs: keptTabs,
      });
    }
    return { version: 1, savedAt: Date.now(), activeWindowIndex, windows };
  }

  restoreSession(snapshot: SessionSnapshot): boolean {
    const clean = sanitizeSessionSnapshot(snapshot);
    if (!clean || clean.windows.length === 0) return false;
    this.restoringSession = true;
    let activeRestoredWindowId: number | undefined;
    try {
      for (let wi = 0; wi < clean.windows.length; wi += 1) {
        const winData = clean.windows[wi];
        const managedWin = this.opts.windowManager.createWindow({
          bounds: winData.bounds,
          maximized: winData.maximized,
        });
        if (wi === clean.activeWindowIndex) activeRestoredWindowId = managedWin.windowId;
        let firstRestoredTabId: string | null = null;
        let activeRestoredInWin = false;
        for (let ti = 0; ti < winData.tabs.length; ti += 1) {
          const tabData = winData.tabs[ti];
          if (!isPersistableIsolation(tabData.isolation)) continue;
          const cleanUrl = sanitizeSessionUrl(tabData.url);
          if (!cleanUrl) continue;
          const space = this.ensureSpace(tabData.spaceId, {
            name: tabData.spaceName,
            isolation: tabData.isolation,
            profileId: tabData.profileId,
          });
          const partition = T.resolvePartition(space.spaceId, tabData.isolation, tabData.profileId ?? space.profileId);
          if (partition.startsWith("ephemeral:")) continue;
          const tabId = randomUUID();
          const correlationId = randomUUID();
          const record: TabRecord = {
            tabId, correlationId, spaceId: space.spaceId, windowId: managedWin.windowId, partition,
            view: null, discarded: true, pendingUrl: cleanUrl,
            title: tabData.title || "New Tab", url: cleanUrl, loading: false,
            canGoBack: false, canGoForward: false, audible: false, muted: false,
            zoomFactor: tabData.zoomFactor ?? 1,
          };
          this.tabs.set(tabId, record);
          this.tabOrder.push(tabId);
          if (!firstRestoredTabId) firstRestoredTabId = tabId;
          // Only materialize the active tab per window at startup; inactive tabs stay lazy.
          if (ti === winData.activeTabIndex) {
            this.activateTabInternal(tabId, false);
            activeRestoredInWin = true;
          }
        }
        if (!activeRestoredInWin && firstRestoredTabId) {
          this.activateTabInternal(firstRestoredTabId, false);
        }
        if (this.spaces.has(winData.activeSpaceId)) {
          this.activeSpaceByWindow.set(managedWin.windowId, winData.activeSpaceId);
        }
      }
      if (activeRestoredWindowId !== undefined) {
        const activeTabId = this.activeTabByWindow.get(activeRestoredWindowId) ?? null;
        if (activeTabId) this.activeTabId = activeTabId;
        this.activeSpaceId = this.activeSpaceByWindow.get(activeRestoredWindowId) ?? this.activeSpaceId;
        this.opts.windowManager.focusWindow({ windowId: activeRestoredWindowId });
      }
    } finally {
      this.restoringSession = false;
    }
    this.opts.emitState();
    return true;
  }

  saveSessionNow(): Promise<void> {
    this.clearSessionSaveTimer();
    if (this.quitting || this.restoringSession || !this.sessionPersistenceEnabled || this.opts.windowManager.getWindowCount() === 0) {
      return this.pendingSessionSavePromise ?? Promise.resolve();
    }
    const snapshot = this.buildSessionSnapshot();
    const prev = this.pendingSessionSavePromise ?? Promise.resolve();
    const next = prev.then(() => this.opts.persistence.saveSession(snapshot)).catch(() => {});
    this.pendingSessionSavePromise = next;
    void next.finally(() => {
      if (this.pendingSessionSavePromise === next) this.pendingSessionSavePromise = null;
    });
    return next;
  }

  beginQuitAndSaveSession(): Promise<void> {
    if (this.quitSavePromise) return this.quitSavePromise;
    this.quitting = true;
    this.clearSessionSaveTimer();
    if (!this.sessionPersistenceEnabled || this.opts.windowManager.getWindowCount() === 0) {
      this.quitSavePromise = this.pendingSessionSavePromise ?? Promise.resolve();
      return this.quitSavePromise;
    }
    const snapshot = this.buildSessionSnapshot();
    const prev = this.pendingSessionSavePromise ?? Promise.resolve();
    this.quitSavePromise = prev.then(() => this.opts.persistence.saveSession(snapshot)).catch(() => {});
    return this.quitSavePromise;
  }

  private findTab(tabId?: string, targetId?: string): TabRecord | undefined {
    return (tabId ? this.tabs.get(tabId) : undefined) ?? (targetId && this.targetIdToTabId.get(targetId) ? this.tabs.get(this.targetIdToTabId.get(targetId)!) : undefined);
  }
  private deleteTabMaps(tab: TabRecord): void {
    this.tabs.delete(tab.tabId);
    if (tab.view) this.webContentsToTabId.delete(tab.view.webContents.id);
    if (tab.targetId) this.targetIdToTabId.delete(tab.targetId);
  }
  private findNeighborTab(windowId: number, spaceId: string | undefined, closedOrderIdx: number): TabRecord | undefined {
    let before: TabRecord | undefined;
    for (let i = 0; i < this.tabOrder.length; i += 1) {
      const t = this.tabs.get(this.tabOrder[i]);
      if (!t || t.windowId !== windowId || (spaceId !== undefined && t.spaceId !== spaceId)) continue;
      if (i >= closedOrderIdx) return t;
      before = t;
    }
    return before;
  }
  private destroyTabView(view: WebContentsView): void {
    try { const wc = view.webContents as WebContents & { close?: () => void }; if (!wc.isDestroyed()) wc.close?.(); } catch { /* Already closed. */ }
  }
}
