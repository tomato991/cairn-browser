import { randomUUID } from "node:crypto";
import { session, WebContentsView, type WebContents } from "electron";
import { attachPageContextMenu } from "./context-menu.js";
import type { DownloadsManager } from "./downloads-bridge.js";
import type { ShellPersistence } from "./persistence.js";
import {
  CORRELATION_HASH_PREFIX,
  normalizeNavigationInput,
  resolvePartition,
  type ActivateTabParams,
  type ActivateTabResult,
  type BindTargetParams,
  type CloseSpaceParams,
  type CloseSpaceResult,
  type CloseTabParams,
  type CloseTabResult,
  type CreateTabParams,
  type CreateTabResult,
  type FindOptions,
  type FindState,
  type IsolationMode,
  type NewWindowParams,
  type OverlayAnchor,
  type OverlayKind,
  type SetHandOffParams,
  type SetSpaceStateParams,
  type SpaceStatus,
  type SpaceSummary,
  type TabSummary,
  type ZoomAction,
} from "./types.js";
import type { WindowManager } from "./window-manager.js";

export interface SpaceRecord {
  spaceId: string;
  name: string;
  isolation: IsolationMode;
  profileId?: string;
  status: SpaceStatus;
  reason?: string;
}

export interface TabRecord {
  tabId: string;
  correlationId: string;
  targetId?: string;
  spaceId: string;
  windowId: number;
  partition: string;
  view: WebContentsView;
  title: string;
  url: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  audible: boolean;
  muted: boolean;
  zoomFactor: number;
}

export interface TabManagerOptions {
  windowManager: WindowManager;
  persistence: ShellPersistence;
  downloads: DownloadsManager;
  getHomeUrl: () => string;
  getUserAgent: () => string;
  emitState: () => void;
  emitEvent: (event: string, data: unknown) => void;
}

export class TabViewManager {
  private readonly opts: TabManagerOptions;
  private readonly spaces = new Map<string, SpaceRecord>();
  private readonly tabs = new Map<string, TabRecord>();
  private readonly tabOrder: string[] = [];
  private readonly webContentsToTabId = new Map<number, string>();
  private readonly activeTabByWindow = new Map<number, string>();

  private activeSpaceId = "default";
  private activeTabId: string | null = null;
  private activeOverlay: OverlayKind = "none";
  private overlayAnchor: OverlayAnchor | undefined;
  private findState: FindState = {
    active: false,
    text: "",
    activeMatchOrdinal: 0,
    matches: 0,
  };

  constructor(opts: TabManagerOptions) {
    this.opts = opts;
    this.spaces.set("default", {
      spaceId: "default",
      name: "Default",
      isolation: "shared",
      status: "idle",
    });
  }

  getActiveSpaceId(): string {
    return this.activeSpaceId;
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  getActiveOverlay(): OverlayKind {
    return this.activeOverlay;
  }

  getOverlayAnchor(): OverlayAnchor | undefined {
    return this.overlayAnchor;
  }

  getFindState(): FindState {
    return { ...this.findState };
  }

  getSpacesSummary(): SpaceSummary[] {
    const counts = new Map<string, number>();
    for (const tab of this.tabs.values()) {
      counts.set(tab.spaceId, (counts.get(tab.spaceId) ?? 0) + 1);
    }
    return Array.from(this.spaces.values()).map((space) => ({
      spaceId: space.spaceId,
      name: space.name,
      isolation: space.isolation,
      status: space.status,
      reason: space.reason,
      tabCount: counts.get(space.spaceId) ?? 0,
    }));
  }

  getTabsSummary(): TabSummary[] {
    const out: TabSummary[] = [];
    for (const tabId of this.tabOrder) {
      const tab = this.tabs.get(tabId);
      if (!tab) continue;
      out.push({
        tabId: tab.tabId,
        targetId: tab.targetId,
        spaceId: tab.spaceId,
        title: tab.title || "New Tab",
        url: tab.url,
        favicon: tab.favicon,
        loading: tab.loading,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward,
        audible: tab.audible,
        muted: tab.muted,
        active: tab.tabId === this.activeTabId,
        bookmarked: this.opts.persistence.isBookmarked(tab.url),
        zoomFactor: tab.zoomFactor,
      });
    }
    return out;
  }

  getActiveTab(): TabRecord | undefined {
    return this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
  }

  ensureSpace(
    spaceId: string,
    opts?: { name?: string; isolation?: IsolationMode; profileId?: string },
  ): SpaceRecord {
    const existing = this.spaces.get(spaceId);
    if (existing) {
      if (opts?.name) existing.name = opts.name;
      if (opts?.isolation) existing.isolation = opts.isolation;
      if (opts?.profileId !== undefined) existing.profileId = opts.profileId;
      return existing;
    }
    const created: SpaceRecord = {
      spaceId,
      name: opts?.name?.trim() || (spaceId === "default" ? "Default" : spaceId),
      isolation: opts?.isolation ?? "shared",
      profileId: opts?.profileId,
      status: "idle",
    };
    this.spaces.set(spaceId, created);
    return created;
  }

  createTabFromRpc(params: CreateTabParams): CreateTabResult {
    const spaceId = params.spaceId?.trim() || "default";
    const space = this.ensureSpace(spaceId, {
      name: params.spaceName,
      isolation: params.isolation,
      profileId: params.profileId,
    });
    const managedWin = params.newWindow
      ? this.opts.windowManager.createWindow()
      : this.opts.windowManager.ensureActiveWindow();

    const record = this.spawnTabView({
      windowId: managedWin.windowId,
      spaceId: space.spaceId,
      isolation: params.isolation ?? space.isolation,
      profileId: params.profileId ?? space.profileId,
      activate: params.activate !== false,
      correlationOnly: true,
      initialUrl: params.url,
    });

    return {
      tabId: record.tabId,
      correlationId: record.correlationId,
      windowId: record.windowId,
      partition: record.partition,
    };
  }

  newWindowFromRpc(params: NewWindowParams): CreateTabResult {
    return this.createTabFromRpc({
      url: params.url,
      spaceId: params.spaceId?.trim() || this.activeSpaceId || "default",
      spaceName: params.spaceName,
      isolation: params.isolation,
      profileId: params.profileId,
      activate: true,
      newWindow: true,
    });
  }

  newTabFromUi(url?: string, spaceId?: string): TabRecord {
    const targetSpaceId = spaceId?.trim() || this.activeSpaceId || "default";
    const space = this.ensureSpace(targetSpaceId);
    const managedWin = this.opts.windowManager.ensureActiveWindow();
    const targetUrl = url
      ? normalizeNavigationInput(url, this.opts.getHomeUrl())
      : this.opts.getHomeUrl();

    const record = this.spawnTabView({
      windowId: managedWin.windowId,
      spaceId: space.spaceId,
      isolation: space.isolation,
      profileId: space.profileId,
      activate: true,
      correlationOnly: false,
      initialUrl: targetUrl,
    });
    return record;
  }

  newWindowFromUi(url?: string): TabRecord {
    const space = this.ensureSpace(this.activeSpaceId || "default");
    const managedWin = this.opts.windowManager.createWindow();
    const targetUrl = url
      ? normalizeNavigationInput(url, this.opts.getHomeUrl())
      : this.opts.getHomeUrl();

    return this.spawnTabView({
      windowId: managedWin.windowId,
      spaceId: space.spaceId,
      isolation: space.isolation,
      profileId: space.profileId,
      activate: true,
      correlationOnly: false,
      initialUrl: targetUrl,
    });
  }

  newIsolatedSpace(): SpaceRecord {
    const suffix = randomUUID().slice(0, 6);
    const spaceId = `space-${suffix}`;
    const count = this.spaces.size + 1;
    const space = this.ensureSpace(spaceId, {
      name: `Isolated ${count}`,
      isolation: "ephemeral",
    });
    this.activeSpaceId = space.spaceId;
    this.newTabFromUi(this.opts.getHomeUrl(), space.spaceId);
    return space;
  }

  bindTarget(params: BindTargetParams): { ok: true } {
    const tab = this.tabs.get(params.tabId);
    if (tab) {
      tab.targetId = params.targetId;
      this.opts.emitState();
    }
    return { ok: true };
  }

  closeTab(params: CloseTabParams, byUser = false): CloseTabResult {
    const tab = this.findTab(params.tabId, params.targetId);
    if (!tab) {
      return { closed: false, remainingTabs: this.tabs.size };
    }

    const space = this.spaces.get(tab.spaceId);
    this.opts.persistence.pushClosedTab({
      url: tab.url,
      title: tab.title,
      spaceId: tab.spaceId,
      isolation: space?.isolation ?? "shared",
      profileId: space?.profileId,
      closedAt: Date.now(),
    });

    const idx = this.tabOrder.indexOf(tab.tabId);
    if (idx >= 0) this.tabOrder.splice(idx, 1);
    this.tabs.delete(tab.tabId);
    this.webContentsToTabId.delete(tab.view.webContents.id);

    const closedWindowId = tab.windowId;
    const wasActiveInWindow = this.activeTabByWindow.get(closedWindowId) === tab.tabId;
    const wasGlobalActive = this.activeTabId === tab.tabId;

    if (wasActiveInWindow) {
      const replacement =
        this.findNeighborTab(closedWindowId, tab.spaceId, idx) ??
        this.findNeighborTab(closedWindowId, undefined, idx);
      if (replacement) {
        this.activateTabInternal(replacement.tabId, false);
      } else {
        this.activeTabByWindow.delete(closedWindowId);
        this.opts.windowManager.mountTabView(closedWindowId, null);
        if (wasGlobalActive) this.activeTabId = null;
      }
    } else if (wasGlobalActive) {
      const fallbackId = this.tabOrder[this.tabOrder.length - 1] ?? null;
      this.activeTabId = fallbackId;
    }

    this.destroyTabView(tab.view);

    if (byUser) {
      this.opts.emitEvent("tabClosedByUser", {
        tabId: tab.tabId,
        targetId: tab.targetId,
        spaceId: tab.spaceId,
      });
      if (this.tabs.size === 0) {
        this.newTabFromUi(this.opts.getHomeUrl(), this.activeSpaceId);
      }
    }

    this.opts.emitState();
    return { closed: true, remainingTabs: this.tabs.size };
  }

  activateTab(params: ActivateTabParams, byUser = false): ActivateTabResult {
    const tab = this.findTab(params.tabId, params.targetId);
    if (!tab) return { activated: false };
    this.activateTabInternal(tab.tabId, byUser);
    return { activated: true };
  }

  reopenClosedTab(): boolean {
    const closed = this.opts.persistence.popClosedTab();
    if (!closed) return false;
    this.ensureSpace(closed.spaceId, {
      isolation: closed.isolation,
      profileId: closed.profileId,
    });
    this.newTabFromUi(closed.url, closed.spaceId);
    this.opts.emitState();
    return true;
  }

  setSpace(spaceId: string): boolean {
    const space = this.spaces.get(spaceId);
    if (!space) return false;
    this.activeSpaceId = space.spaceId;
    const spaceTab = this.tabOrder
      .map((id) => this.tabs.get(id))
      .find((t) => t && t.spaceId === spaceId);
    if (spaceTab) {
      this.activateTabInternal(spaceTab.tabId, true);
    } else {
      this.newTabFromUi(this.opts.getHomeUrl(), spaceId);
    }
    return true;
  }

  setSpaceState(params: SetSpaceStateParams): { ok: true } {
    const space = this.ensureSpace(params.spaceId, { name: params.name });
    space.status = params.status;
    space.reason = params.reason;
    this.opts.emitState();
    return { ok: true };
  }

  setHandOff(params: SetHandOffParams): { ok: true } {
    const space = this.ensureSpace(params.spaceId);
    space.status = params.active ? "handoff" : "idle";
    space.reason = params.active ? params.reason : undefined;
    if (params.active && params.targetId) {
      this.activateTab({ targetId: params.targetId }, false);
    }
    this.opts.emitState();
    return { ok: true };
  }

  toggleHandOffFromUi(): void {
    const space = this.spaces.get(this.activeSpaceId);
    if (!space) return;
    const activeTab = this.getActiveTab();
    this.opts.emitEvent("handOffToggleByUser", {
      spaceId: space.spaceId,
      targetId: activeTab?.targetId,
    });
    if (space.status === "handoff") {
      space.status = "idle";
      space.reason = undefined;
    } else {
      space.status = "handoff";
    }
    this.opts.emitState();
  }

  async closeSpace(params: CloseSpaceParams): Promise<CloseSpaceResult> {
    const space = this.spaces.get(params.spaceId);
    const targetIds = this.tabOrder.filter(
      (id) => this.tabs.get(id)?.spaceId === params.spaceId,
    );
    let closedTabs = 0;
    for (const tabId of targetIds) {
      const res = this.closeTab({ tabId }, false);
      if (res.closed) closedTabs += 1;
    }
    if (space?.isolation === "ephemeral" && params.spaceId !== "default") {
      const partition = resolvePartition(
        params.spaceId,
        "ephemeral",
        space.profileId,
      );
      const sess = session.fromPartition(partition);
      await sess.clearStorageData().catch(() => {});
      await sess.clearCache?.().catch(() => {});
    }
    if (params.spaceId !== "default") {
      this.spaces.delete(params.spaceId);
      if (this.activeSpaceId === params.spaceId) {
        this.activeSpaceId = "default";
      }
    }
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
    if (/^cairn:\/\/bookmarks\/?$/i.test(trimmed)) {
      this.openOverlay("bookmarks");
      return;
    }
    if (/^cairn:\/\/history\/?$/i.test(trimmed)) {
      this.openOverlay("history");
      return;
    }
    if (/^cairn:\/\/downloads\/?$/i.test(trimmed)) {
      this.openOverlay("downloads");
      return;
    }

    const url = normalizeNavigationInput(trimmed, this.opts.getHomeUrl());
    const tab = this.getActiveTab();
    if (!tab) {
      this.newTabFromUi(url, this.activeSpaceId);
      return;
    }
    tab.url = url;
    this.opts.emitState();
    void tab.view.webContents.loadURL(url).catch(() => {});
  }

  openHome(view?: string): void {
    if (view === "bookmarks" || view === "history" || view === "downloads") {
      this.openOverlay(view);
      return;
    }
    const home = this.opts.getHomeUrl();
    const targetUrl = view ? `${home}#${encodeURIComponent(view)}` : home;
    const tab = this.getActiveTab();
    if (!tab) {
      this.newTabFromUi(targetUrl, this.activeSpaceId);
      return;
    }
    void tab.view.webContents.loadURL(targetUrl).catch(() => {});
  }

  goBack(): void {
    const wc = this.getActiveTab()?.view.webContents;
    if (wc && wc.navigationHistory?.canGoBack?.()) {
      wc.navigationHistory.goBack();
    }
  }

  goForward(): void {
    const wc = this.getActiveTab()?.view.webContents;
    if (wc && wc.navigationHistory?.canGoForward?.()) {
      wc.navigationHistory.goForward();
    }
  }

  reload(): void {
    const wc = this.getActiveTab()?.view.webContents;
    if (wc) wc.reload();
  }

  stop(): void {
    const wc = this.getActiveTab()?.view.webContents;
    if (wc) wc.stop();
  }

  setZoom(action: ZoomAction): number {
    const tab = this.getActiveTab();
    if (!tab) return 1;
    const current = tab.zoomFactor || 1;
    let next = 1;
    if (action === "in") next = Math.min(3, Math.round((current + 0.1) * 100) / 100);
    else if (action === "out") next = Math.max(0.25, Math.round((current - 0.1) * 100) / 100);
    tab.zoomFactor = next;
    tab.view.webContents.setZoomFactor(next);
    this.opts.emitState();
    return next;
  }

  findInPage(text: string, opts?: FindOptions): void {
    const tab = this.getActiveTab();
    if (!tab) return;
    const query = text;
    if (!query) {
      this.stopFindInPage();
      return;
    }
    this.findState = {
      ...this.findState,
      active: true,
      text: query,
    };
    tab.view.webContents.findInPage(query, {
      forward: opts?.forward ?? true,
      findNext: opts?.findNext ?? false,
      matchCase: opts?.matchCase ?? false,
    });
    this.opts.emitState();
  }

  stopFindInPage(): void {
    const tab = this.getActiveTab();
    if (tab && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.stopFindInPage("clearSelection");
    }
    this.findState = { active: false, text: "", activeMatchOrdinal: 0, matches: 0 };
    if (this.activeOverlay === "find") {
      this.closeOverlay();
    } else {
      this.opts.emitState();
    }
  }

  printPage(): void {
    const wc = this.getActiveTab()?.view.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.print();
    }
  }

  openDevTools(): void {
    const wc = this.getActiveTab()?.view.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.openDevTools({ mode: "detach" });
    }
  }

  openOverlay(kind: OverlayKind, anchor?: OverlayAnchor): void {
    this.activeOverlay = kind;
    this.overlayAnchor = anchor;
    if (kind === "find") {
      this.findState = { ...this.findState, active: true };
    }
    this.opts.windowManager.setOverlayState(kind, anchor);
    this.opts.emitState();
  }

  closeOverlay(): void {
    if (this.activeOverlay === "none") return;
    if (this.activeOverlay === "find") {
      const tab = this.getActiveTab();
      if (tab && !tab.view.webContents.isDestroyed()) {
        tab.view.webContents.stopFindInPage("clearSelection");
      }
      this.findState = { active: false, text: "", activeMatchOrdinal: 0, matches: 0 };
    }
    this.activeOverlay = "none";
    this.overlayAnchor = undefined;
    this.opts.windowManager.setOverlayState("none", undefined);
    this.opts.emitState();
  }

  handleWindowClosed(windowId: number): void {
    const toRemove = this.tabOrder.filter((id) => this.tabs.get(id)?.windowId === windowId);
    for (const tabId of toRemove) {
      const tab = this.tabs.get(tabId);
      if (!tab) continue;
      this.webContentsToTabId.delete(tab.view.webContents.id);
      this.tabs.delete(tabId);
      const idx = this.tabOrder.indexOf(tabId);
      if (idx >= 0) this.tabOrder.splice(idx, 1);
      this.destroyTabView(tab.view);
    }
    this.activeTabByWindow.delete(windowId);
    if (this.activeTabId && !this.tabs.has(this.activeTabId)) {
      this.activeTabId = this.tabOrder[this.tabOrder.length - 1] ?? null;
      if (this.activeTabId) {
        this.activateTabInternal(this.activeTabId, false);
      }
    }
    this.opts.emitState();
  }

  handleKeyboardShortcut(
    input: Electron.Input,
    event: Electron.Event,
    sourceWebContents: WebContents,
  ): void {
    if (input.type !== "keyDown") return;
    const key = input.key;
    const lower = key.toLowerCase();
    const ctrl = input.control && !input.alt && !input.meta;

    if (ctrl) {
      if (lower === "t") {
        event.preventDefault();
        if (input.shift) this.reopenClosedTab();
        else this.newTabFromUi(undefined, this.activeSpaceId);
        return;
      }
      if (lower === "w") {
        event.preventDefault();
        if (this.activeTabId) this.closeTab({ tabId: this.activeTabId }, true);
        return;
      }
      if (lower === "n") {
        event.preventDefault();
        this.newWindowFromUi();
        return;
      }
      if (lower === "l") {
        event.preventDefault();
        this.opts.windowManager.focusOmnibox();
        return;
      }
      if (lower === "f") {
        event.preventDefault();
        this.openOverlay("find");
        return;
      }
      if (lower === "r") {
        event.preventDefault();
        this.reload();
        return;
      }
      if (lower === "h") {
        event.preventDefault();
        this.openOverlay("history");
        return;
      }
      if (lower === "j") {
        event.preventDefault();
        this.openOverlay("downloads");
        return;
      }
      if (lower === "p") {
        event.preventDefault();
        this.printPage();
        return;
      }
      if (key === "=" || key === "+") {
        event.preventDefault();
        this.setZoom("in");
        return;
      }
      if (key === "-" || key === "_") {
        event.preventDefault();
        this.setZoom("out");
        return;
      }
      if (key === "0") {
        event.preventDefault();
        this.setZoom("reset");
        return;
      }
    }

    if (input.alt && !input.control && !input.meta) {
      if (key === "ArrowLeft") {
        event.preventDefault();
        this.goBack();
        return;
      }
      if (key === "ArrowRight") {
        event.preventDefault();
        this.goForward();
        return;
      }
      if (lower === "f") {
        event.preventDefault();
        this.openOverlay(this.activeOverlay === "menu" ? "none" : "menu");
        return;
      }
    }

    if (!input.control && !input.alt && !input.meta) {
      if (key === "F5") {
        event.preventDefault();
        this.reload();
        return;
      }
      if (key === "F11") {
        event.preventDefault();
        this.opts.windowManager.toggleFullscreen();
        return;
      }
      if (key === "F12") {
        event.preventDefault();
        this.openDevTools();
        return;
      }
      if (key === "Escape") {
        if (this.activeOverlay !== "none") {
          event.preventDefault();
          this.closeOverlay();
          return;
        }
        const active = this.getActiveTab();
        if (active && active.loading) {
          event.preventDefault();
          this.stop();
          return;
        }
        if (this.opts.windowManager.isPrimaryFullscreen()) {
          event.preventDefault();
          this.opts.windowManager.toggleFullscreen();
          return;
        }
        // Only swallow Escape when shell handled an overlay/load/fullscreen; otherwise let page handle it.
        void sourceWebContents;
      }
    }
  }

  private spawnTabView(opts: {
    windowId: number;
    spaceId: string;
    isolation: IsolationMode;
    profileId?: string;
    activate: boolean;
    correlationOnly: boolean;
    initialUrl?: string;
  }): TabRecord {
    const tabId = randomUUID();
    const correlationId = randomUUID();
    const partition = resolvePartition(opts.spaceId, opts.isolation, opts.profileId);

    const sess = session.fromPartition(partition);
    sess.setUserAgent(this.opts.getUserAgent());
    this.opts.downloads.attachToSession(sess, (wcId) => {
      const ownerId = this.webContentsToTabId.get(wcId);
      const owner = ownerId ? this.tabs.get(ownerId) : undefined;
      return owner?.spaceId ?? this.activeSpaceId ?? "default";
    });

    const view = new WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });

    const startUrl = opts.correlationOnly
      ? `about:blank${CORRELATION_HASH_PREFIX}${correlationId}`
      : opts.initialUrl || this.opts.getHomeUrl();

    const record: TabRecord = {
      tabId,
      correlationId,
      spaceId: opts.spaceId,
      windowId: opts.windowId,
      partition,
      view,
      title: "New Tab",
      url: startUrl,
      loading: true,
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      zoomFactor: 1,
    };

    this.tabs.set(tabId, record);
    this.tabOrder.push(tabId);
    this.webContentsToTabId.set(view.webContents.id, tabId);

    this.wireWebContents(record);

    if (opts.activate) {
      this.activateTabInternal(tabId, false);
    } else {
      this.opts.emitState();
    }

    void view.webContents.loadURL(startUrl).catch(() => {});
    return record;
  }

  private wireWebContents(record: TabRecord): void {
    const wc = record.view.webContents;

    attachPageContextMenu(wc, {
      openLinkInNewTab: (linkUrl) => {
        this.newTabFromUi(linkUrl, record.spaceId);
      },
    });

    wc.setWindowOpenHandler(({ url }) => {
      const trimmed = url.trim();
      if (trimmed && !/^cairn-ui:/i.test(trimmed) && !/^javascript:/i.test(trimmed)) {
        this.newTabFromUi(trimmed, record.spaceId);
      }
      return { action: "deny" };
    });

    const syncNavFlags = () => {
      record.canGoBack = wc.navigationHistory?.canGoBack?.() ?? false;
      record.canGoForward = wc.navigationHistory?.canGoForward?.() ?? false;
      record.url = wc.getURL() || record.url;
      record.title = wc.getTitle() || record.title;
      record.zoomFactor = wc.getZoomFactor();
    };

    wc.on("page-title-updated", (_e, title) => {
      record.title = title || record.title;
      this.opts.emitState();
    });

    wc.on("page-favicon-updated", (_e, favicons) => {
      if (favicons.length > 0) {
        record.favicon = favicons[0];
        this.opts.emitState();
      }
    });

    wc.on("did-start-loading", () => {
      record.loading = true;
      this.opts.emitState();
    });

    wc.on("did-stop-loading", () => {
      record.loading = false;
      syncNavFlags();
      void this.opts.persistence.appendHistory(record.url, record.title);
      this.opts.emitState();
    });

    wc.on("did-navigate", (_e, url) => {
      record.url = url;
      syncNavFlags();
      void this.opts.persistence.appendHistory(url, record.title);
      this.opts.emitState();
    });

    wc.on("did-navigate-in-page", (_e, url) => {
      record.url = url;
      syncNavFlags();
      this.opts.emitState();
    });

    wc.on("audio-state-changed", (event) => {
      record.audible = event.audible;
      this.opts.emitState();
    });

    wc.on("found-in-page", (_e, result) => {
      this.findState = {
        ...this.findState,
        active: true,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
      };
      this.opts.emitState();
    });

    wc.on("enter-html-full-screen", () => {
      this.opts.windowManager.setHtmlFullscreen(record.windowId, true);
    });

    wc.on("leave-html-full-screen", () => {
      this.opts.windowManager.setHtmlFullscreen(record.windowId, false);
    });

    wc.on("before-input-event", (event, input) => {
      this.handleKeyboardShortcut(input, event, wc);
    });
  }

  private activateTabInternal(tabId: string, byUser: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.activeTabId = tab.tabId;
    this.activeSpaceId = tab.spaceId;
    this.activeTabByWindow.set(tab.windowId, tab.tabId);
    this.opts.windowManager.mountTabView(tab.windowId, tab.view);
    if (byUser) {
      this.opts.emitEvent("tabActivatedByUser", {
        tabId: tab.tabId,
        targetId: tab.targetId,
        spaceId: tab.spaceId,
      });
    }
    this.opts.emitState();
  }

  private findTab(tabId?: string, targetId?: string): TabRecord | undefined {
    if (tabId) {
      const direct = this.tabs.get(tabId);
      if (direct) return direct;
    }
    if (targetId) {
      for (const tab of this.tabs.values()) {
        if (tab.targetId === targetId) return tab;
      }
    }
    return undefined;
  }

  private findNeighborTab(
    windowId: number,
    spaceId: string | undefined,
    closedOrderIdx: number,
  ): TabRecord | undefined {
    const candidates = this.tabOrder
      .map((id) => this.tabs.get(id))
      .filter(
        (t): t is TabRecord =>
          Boolean(t) &&
          t.windowId === windowId &&
          (spaceId === undefined || t.spaceId === spaceId),
      );
    if (candidates.length === 0) return undefined;
    const after = candidates.find((t) => this.tabOrder.indexOf(t.tabId) >= closedOrderIdx);
    return after ?? candidates[candidates.length - 1];
  }

  private destroyTabView(view: WebContentsView): void {
    try {
      const wc = view.webContents as WebContents & { close?: () => void };
      if (!wc.isDestroyed()) {
        wc.close?.();
      }
    } catch {
      // Ignore teardown errors on already closed WebContents.
    }
  }
}
