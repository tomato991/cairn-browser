import { randomUUID } from "node:crypto";
import { session, WebContentsView, type WebContents } from "electron";
import { attachPageContextMenu } from "./context-menu.js";
import type { DownloadsManager } from "./downloads-bridge.js";
import type { ShellPersistence } from "./persistence.js";
import * as T from "./types.js";
import type { WindowManager } from "./window-manager.js";

export interface SpaceRecord { spaceId: string; name: string; isolation: T.IsolationMode; profileId?: string; status: T.SpaceStatus; reason?: string; }
export interface TabRecord {
  tabId: string; correlationId: string; targetId?: string; spaceId: string; windowId: number; partition: string;
  view: WebContentsView; title: string; url: string; favicon?: string; loading: boolean;
  canGoBack: boolean; canGoForward: boolean; audible: boolean; muted: boolean; zoomFactor: number;
}
export interface OpenTabOptions {
  url?: string; spaceId?: string; spaceName?: string; isolation?: T.IsolationMode; profileId?: string;
  activate?: boolean; newWindow?: boolean; correlationOnly?: boolean; windowId?: number;
}
export interface TabManagerOptions {
  windowManager: WindowManager; persistence: ShellPersistence; downloads: DownloadsManager;
  getHomeUrl: () => string; getUserAgent: () => string; emitState: () => void; emitEvent: (event: string, data: unknown) => void;
}

const OVERLAY_ROUTES: Record<string, T.OverlayKind> = { bookmarks: "bookmarks", history: "history", downloads: "downloads" };
const EMPTY_FIND: T.FindState = { active: false, text: "", activeMatchOrdinal: 0, matches: 0 };

export class TabViewManager {
  private readonly opts: TabManagerOptions;
  private readonly spaces = new Map<string, SpaceRecord>();
  private readonly tabs = new Map<string, TabRecord>();
  private readonly tabOrder: string[] = [];
  private readonly webContentsToTabId = new Map<number, string>();
  private readonly targetIdToTabId = new Map<string, string>();
  private readonly activeTabByWindow = new Map<number, string>();
  private readonly configuredSessions = new WeakSet<Electron.Session>();
  private activeSpaceId = "default";
  private activeTabId: string | null = null;
  private activeOverlay: T.OverlayKind = "none";
  private overlayAnchor: T.OverlayAnchor | undefined;
  private findState: T.FindState = { ...EMPTY_FIND };

  private readonly ctrlKeys: Record<string, (shift: boolean) => void> = {
    t: (s) => (s ? this.reopenClosedTab() : this.newTabFromUi(undefined, this.activeSpaceId)),
    w: () => this.activeTabId && this.closeTab({ tabId: this.activeTabId }, true),
    n: () => this.newWindowFromUi(), l: () => this.opts.windowManager.focusOmnibox(), f: () => this.openOverlay("find"),
    r: () => this.reload(), h: () => this.openOverlay("history"), j: () => this.openOverlay("downloads"), p: () => this.printPage(),
    "=": () => this.setZoom("in"), "+": () => this.setZoom("in"), "-": () => this.setZoom("out"), _: () => this.setZoom("out"), "0": () => this.setZoom("reset"),
  };
  private readonly altKeys: Record<string, () => void> = {
    arrowleft: () => this.goBack(), arrowright: () => this.goForward(), f: () => this.openOverlay(this.activeOverlay === "menu" ? "none" : "menu"),
  };
  private readonly bareKeys: Record<string, () => void> = { f5: () => this.reload(), f11: () => this.opts.windowManager.toggleFullscreen(), f12: () => this.openDevTools() };

  constructor(opts: TabManagerOptions) {
    this.opts = opts;
    this.spaces.set("default", { spaceId: "default", name: "Default", isolation: "shared", status: "idle" });
  }

  getActiveSpaceId(): string { return this.activeSpaceId; }
  getActiveTabId(): string | null { return this.activeTabId; }
  getActiveOverlay(): T.OverlayKind { return this.activeOverlay; }
  getOverlayAnchor(): T.OverlayAnchor | undefined { return this.overlayAnchor; }
  getFindState(): T.FindState { return { ...this.findState }; }
  getActiveTab(): TabRecord | undefined { return this.activeTabId ? this.tabs.get(this.activeTabId) : undefined; }

  getSpacesSummary(): T.SpaceSummary[] {
    const counts = new Map<string, number>();
    for (const tab of this.tabs.values()) counts.set(tab.spaceId, (counts.get(tab.spaceId) ?? 0) + 1);
    return Array.from(this.spaces.values(), (s) => ({ ...s, tabCount: counts.get(s.spaceId) ?? 0 }));
  }

  getTabsSummary(): T.TabSummary[] {
    const out: T.TabSummary[] = [];
    for (const id of this.tabOrder) {
      const t = this.tabs.get(id);
      if (t) out.push({
        tabId: t.tabId, targetId: t.targetId, spaceId: t.spaceId, title: t.title || "New Tab", url: t.url,
        favicon: t.favicon, loading: t.loading, canGoBack: t.canGoBack, canGoForward: t.canGoForward,
        audible: t.audible, muted: t.muted, active: t.tabId === this.activeTabId,
        bookmarked: this.opts.persistence.isBookmarked(t.url), zoomFactor: t.zoomFactor,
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

  private findEmptyWindow(): ReturnType<WindowManager["createWindow"]> | undefined {
    for (const win of this.opts.windowManager.getAllWindows()) {
      let hasTab = false;
      for (const tab of this.tabs.values()) {
        if (tab.windowId === win.windowId) { hasTab = true; break; }
      }
      if (!hasTab) return win;
    }
    return undefined;
  }

  openTab(urlOrOpts: string | OpenTabOptions, extra?: Omit<OpenTabOptions, "url">): TabRecord {
    const opts: OpenTabOptions = typeof urlOrOpts === "string" ? { ...extra, url: urlOrOpts } : urlOrOpts;
    const space = this.ensureSpace(opts.spaceId?.trim() || this.activeSpaceId || "default", { name: opts.spaceName, isolation: opts.isolation, profileId: opts.profileId });
    const managedWin = opts.windowId !== undefined
      ? (this.opts.windowManager.getWindow(opts.windowId) ?? this.opts.windowManager.ensureActiveWindow())
      : opts.newWindow
        ? (this.findEmptyWindow() ?? this.opts.windowManager.createWindow())
        : this.opts.windowManager.ensureActiveWindow();
    const tabId = randomUUID();
    const correlationId = randomUUID();
    const partition = T.resolvePartition(space.spaceId, opts.isolation ?? space.isolation, opts.profileId ?? space.profileId);

    const sess = session.fromPartition(partition);
    if (!this.configuredSessions.has(sess)) {
      this.configuredSessions.add(sess);
      sess.setUserAgent(this.opts.getUserAgent());
      this.opts.downloads.attachToSession(sess, (wcId) => {
        const ownerId = this.webContentsToTabId.get(wcId);
        return (ownerId ? this.tabs.get(ownerId)?.spaceId : undefined) ?? this.activeSpaceId ?? "default";
      });
    }

    const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true } });
    const startUrl = opts.correlationOnly
      ? `about:blank${T.CORRELATION_HASH_PREFIX}${correlationId}`
      : opts.url ? T.normalizeNavigationInput(opts.url, this.opts.getHomeUrl()) : this.opts.getHomeUrl();
    const record: TabRecord = {
      tabId, correlationId, spaceId: space.spaceId, windowId: managedWin.windowId, partition, view,
      title: "New Tab", url: startUrl, loading: true, canGoBack: false, canGoForward: false, audible: false, muted: false, zoomFactor: 1,
    };
    this.tabs.set(tabId, record);
    this.tabOrder.push(tabId);
    this.webContentsToTabId.set(view.webContents.id, tabId);
    this.wireWebContents(record);
    if (opts.activate !== false) this.activateTabInternal(tabId, false);
    else this.opts.emitState();
    void view.webContents.loadURL(startUrl).catch(() => {});
    return record;
  }

  createTabFromRpc(params: T.CreateTabParams): T.CreateTabResult {
    const r = this.openTab({ ...params, spaceId: params.spaceId?.trim() || "default", correlationOnly: true });
    return { tabId: r.tabId, correlationId: r.correlationId, windowId: r.windowId, partition: r.partition };
  }
  newWindowFromRpc(params: T.NewWindowParams): T.CreateTabResult {
    return this.createTabFromRpc({ ...params, spaceId: params.spaceId?.trim() || this.activeSpaceId || "default", activate: true, newWindow: true });
  }
  newTabFromUi(url?: string, spaceId?: string): TabRecord { return this.openTab({ url, spaceId, activate: true }); }
  newWindowFromUi(url?: string): TabRecord { return this.openTab({ url, activate: true, newWindow: true }); }

  newIsolatedSpace(): SpaceRecord {
    const space = this.ensureSpace(`space-${randomUUID().slice(0, 6)}`, { name: `Isolated ${this.spaces.size + 1}`, isolation: "ephemeral" });
    this.activeSpaceId = space.spaceId;
    this.newTabFromUi(this.opts.getHomeUrl(), space.spaceId);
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
    } else if (this.activeTabId === tab.tabId) this.activeTabId = this.tabOrder[this.tabOrder.length - 1] ?? null;

    this.destroyTabView(tab.view);
    if (byUser) {
      this.opts.emitEvent("tabClosedByUser", { tabId: tab.tabId, targetId: tab.targetId, spaceId: tab.spaceId });
      if (this.tabs.size === 0) this.newTabFromUi(this.opts.getHomeUrl(), this.activeSpaceId);
    }
    this.opts.emitState();
    return { closed: true, remainingTabs: this.tabs.size };
  }

  activateTab(params: T.ActivateTabParams, byUser = false): T.ActivateTabResult {
    const tab = this.findTab(params.tabId, params.targetId);
    if (!tab) return { activated: false };
    this.activateTabInternal(tab.tabId, byUser);
    return { activated: true };
  }

  reopenClosedTab(): boolean {
    const closed = this.opts.persistence.popClosedTab();
    if (!closed) return false;
    this.ensureSpace(closed.spaceId, { isolation: closed.isolation, profileId: closed.profileId });
    this.newTabFromUi(closed.url, closed.spaceId);
    this.opts.emitState();
    return true;
  }

  setSpace(spaceId: string): boolean {
    const space = this.spaces.get(spaceId);
    if (!space) return false;
    this.activeSpaceId = space.spaceId;
    for (const id of this.tabOrder) { const t = this.tabs.get(id); if (t && t.spaceId === spaceId) { this.activateTabInternal(t.tabId, true); return true; } }
    this.newTabFromUi(this.opts.getHomeUrl(), spaceId);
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

  toggleHandOffFromUi(): void {
    const space = this.spaces.get(this.activeSpaceId);
    if (!space) return;
    this.opts.emitEvent("handOffToggleByUser", { spaceId: space.spaceId, targetId: this.getActiveTab()?.targetId });
    space.status = space.status === "handoff" ? "idle" : "handoff";
    if (space.status === "idle") space.reason = undefined;
    this.opts.emitState();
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
    if (params.spaceId !== "default") { this.spaces.delete(params.spaceId); if (this.activeSpaceId === params.spaceId) this.activeSpaceId = "default"; }
    this.opts.emitState();
    return { closedTabs };
  }

  toggleMute(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    tab.muted = !tab.muted;
    tab.view.webContents.setAudioMuted(tab.muted);
    this.opts.emitState();
    return tab.muted;
  }

  navigate(input: string): void {
    const trimmed = input.trim();
    const route = trimmed.match(/^cairn:\/\/(bookmarks|history|downloads)\/?$/i)?.[1]?.toLowerCase();
    if (route && Object.hasOwn(OVERLAY_ROUTES, route)) { this.openOverlay(OVERLAY_ROUTES[route]); return; }
    const url = T.normalizeNavigationInput(trimmed, this.opts.getHomeUrl());
    const tab = this.getActiveTab();
    if (!tab) { this.newTabFromUi(url, this.activeSpaceId); return; }
    tab.url = url; this.opts.emitState();
    void tab.view.webContents.loadURL(url).catch(() => {});
  }

  openHome(view?: string): void {
    if (view && Object.hasOwn(OVERLAY_ROUTES, view)) { this.openOverlay(OVERLAY_ROUTES[view]); return; }
    const home = this.opts.getHomeUrl();
    const targetUrl = view ? `${home}#${encodeURIComponent(view)}` : home;
    const tab = this.getActiveTab();
    if (!tab) this.newTabFromUi(targetUrl, this.activeSpaceId);
    else void tab.view.webContents.loadURL(targetUrl).catch(() => {});
  }

  private getWc(): WebContents | undefined { const wc = this.getActiveTab()?.view.webContents; return wc && !wc.isDestroyed() ? wc : undefined; }
  goBack(): void { const nh = this.getWc()?.navigationHistory; if (nh?.canGoBack?.()) nh.goBack(); }
  goForward(): void { const nh = this.getWc()?.navigationHistory; if (nh?.canGoForward?.()) nh.goForward(); }
  reload(): void { this.getWc()?.reload(); }
  stop(): void { this.getWc()?.stop(); }
  printPage(): void { this.getWc()?.print(); }
  openDevTools(): void { this.getWc()?.openDevTools({ mode: "detach" }); }

  setZoom(action: T.ZoomAction): number {
    const tab = this.getActiveTab();
    if (!tab) return 1;
    const cur = tab.zoomFactor || 1;
    const next = action === "in" ? Math.min(3, Math.round((cur + 0.1) * 100) / 100) : action === "out" ? Math.max(0.25, Math.round((cur - 0.1) * 100) / 100) : 1;
    tab.zoomFactor = next;
    tab.view.webContents.setZoomFactor(next);
    this.opts.emitState();
    return next;
  }

  findInPage(text: string, opts?: T.FindOptions): void {
    const tab = this.getActiveTab();
    if (!tab) return;
    if (!text) { this.stopFindInPage(); return; }
    this.findState = { ...this.findState, active: true, text };
    tab.view.webContents.findInPage(text, { forward: opts?.forward ?? true, findNext: opts?.findNext ?? false, matchCase: opts?.matchCase ?? false });
    this.opts.emitState();
  }

  stopFindInPage(): void {
    this.getWc()?.stopFindInPage("clearSelection");
    this.findState = { ...EMPTY_FIND };
    if (this.activeOverlay === "find") this.closeOverlay(); else this.opts.emitState();
  }

  openOverlay(kind: T.OverlayKind, anchor?: T.OverlayAnchor): void {
    this.activeOverlay = kind; this.overlayAnchor = anchor;
    if (kind === "find") this.findState = { ...this.findState, active: true };
    this.opts.windowManager.setOverlayState(kind, anchor);
    this.opts.emitState();
  }

  closeOverlay(): void {
    if (this.activeOverlay === "none") return;
    if (this.activeOverlay === "find") { this.getWc()?.stopFindInPage("clearSelection"); this.findState = { ...EMPTY_FIND }; }
    this.activeOverlay = "none"; this.overlayAnchor = undefined;
    this.opts.windowManager.setOverlayState("none", undefined);
    this.opts.emitState();
  }

  handleWindowClosed(windowId: number): void {
    for (let i = this.tabOrder.length - 1; i >= 0; i -= 1) {
      const tab = this.tabs.get(this.tabOrder[i]);
      if (!tab || tab.windowId !== windowId) continue;
      this.tabOrder.splice(i, 1); this.deleteTabMaps(tab); this.destroyTabView(tab.view);
    }
    this.activeTabByWindow.delete(windowId);
    if (this.activeTabId && !this.tabs.has(this.activeTabId)) {
      this.activeTabId = this.tabOrder[this.tabOrder.length - 1] ?? null;
      if (this.activeTabId) this.activateTabInternal(this.activeTabId, false);
    }
    this.opts.emitState();
  }

  handleKeyboardShortcut(input: Electron.Input, event: Electron.Event, _sourceWebContents: WebContents): void {
    if (input.type !== "keyDown") return;
    const lower = input.key.toLowerCase();
    if (input.control && !input.alt && !input.meta && Object.hasOwn(this.ctrlKeys, lower)) { event.preventDefault(); this.ctrlKeys[lower](Boolean(input.shift)); return; }
    if (input.alt && !input.control && !input.meta && Object.hasOwn(this.altKeys, lower)) { event.preventDefault(); this.altKeys[lower](); return; }
    if (!input.control && !input.alt && !input.meta) {
      if (Object.hasOwn(this.bareKeys, lower)) { event.preventDefault(); this.bareKeys[lower](); return; }
      if (lower === "escape") {
        if (this.activeOverlay !== "none") { event.preventDefault(); this.closeOverlay(); }
        else if (this.getActiveTab()?.loading) { event.preventDefault(); this.stop(); }
        else if (this.opts.windowManager.isPrimaryFullscreen()) { event.preventDefault(); this.opts.windowManager.toggleFullscreen(); }
      }
    }
  }

  private wireWebContents(record: TabRecord): void {
    const wc = record.view.webContents;
    let lastHistUrl = ""; let lastHistTitle = "";
    attachPageContextMenu(wc, { openLinkInNewTab: (linkUrl) => this.newTabFromUi(linkUrl, record.spaceId) });
    wc.setWindowOpenHandler(({ url }) => {
      const trimmed = url.trim();
      if (trimmed && !/^(cairn-ui|javascript):/i.test(trimmed)) this.newTabFromUi(trimmed, record.spaceId);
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
        void this.opts.persistence.appendHistory(record.url, record.title);
      }
      this.opts.emitState();
    };
    const on = wc.on.bind(wc);
    on("page-title-updated", (_e, title) => { record.title = title || record.title; this.opts.emitState(); });
    on("page-favicon-updated", (_e, favicons) => { if (favicons.length > 0) { record.favicon = favicons[0]; this.opts.emitState(); } });
    on("did-start-loading", () => { record.loading = true; this.opts.emitState(); });
    on("did-stop-loading", () => { record.loading = false; sync(true); });
    on("did-navigate", (_e, url) => { record.url = url; sync(true); });
    on("did-navigate-in-page", (_e, url) => { record.url = url; sync(false); });
    on("audio-state-changed", (e) => { record.audible = e.audible; this.opts.emitState(); });
    on("found-in-page", (_e, res) => { this.findState = { ...this.findState, active: true, activeMatchOrdinal: res.activeMatchOrdinal, matches: res.matches }; this.opts.emitState(); });
    on("enter-html-full-screen", () => this.opts.windowManager.setHtmlFullscreen(record.windowId, true));
    on("leave-html-full-screen", () => this.opts.windowManager.setHtmlFullscreen(record.windowId, false));
    on("before-input-event", (event, input) => this.handleKeyboardShortcut(input, event, wc));
  }

  private activateTabInternal(tabId: string, byUser: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.activeTabId = tab.tabId; this.activeSpaceId = tab.spaceId;
    this.activeTabByWindow.set(tab.windowId, tab.tabId);
    this.opts.windowManager.mountTabView(tab.windowId, tab.view);
    if (byUser) this.opts.emitEvent("tabActivatedByUser", { tabId: tab.tabId, targetId: tab.targetId, spaceId: tab.spaceId });
    this.opts.emitState();
  }

  private findTab(tabId?: string, targetId?: string): TabRecord | undefined {
    return (tabId ? this.tabs.get(tabId) : undefined) ?? (targetId && this.targetIdToTabId.get(targetId) ? this.tabs.get(this.targetIdToTabId.get(targetId)!) : undefined);
  }
  private deleteTabMaps(tab: TabRecord): void {
    this.tabs.delete(tab.tabId); this.webContentsToTabId.delete(tab.view.webContents.id);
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
