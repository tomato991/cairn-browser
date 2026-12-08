import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as electron from "electron";
import { BaseWindow, nativeImage, WebContentsView, type Rectangle, type WebContents } from "electron";
import { isInternalUiNavigationAllowed } from "./security.js";
import { COCKPIT_DEFAULT_WIDTH, SHELL_TOPBAR_HEIGHT, THEME_BG_HEX, type OverlayAnchor, type OverlayKind, type ResolvedTheme, type ShellState, type WindowAction } from "./types.js";

export const UI_PARTITION = "cairn-internal-ui";
export const TOPBAR_URL = "cairn-ui://shell/topbar.html";
export const OVERLAY_URL = "cairn-ui://shell/overlay.html";
export const COCKPIT_URL = "cairn-ui://shell/cockpit.html";
export const INITIAL_REVEAL_TAB_WAIT_MS = 180;
export const INITIAL_REVEAL_ABS_CAP_MS = 350;
export const WARM_REVEAL_CAP_MS = 100;
const FRAME_PAINT_DELAY_MS = 16;
const COMPOSITOR_FRAME_CAP_MS = 25;

interface RevealState {
  isInitialWindow: boolean;
  revealed: boolean;
  topBarReady: boolean;
  initialTabWatched: boolean;
  initialTabReady: boolean;
  absTimer?: ReturnType<typeof setTimeout>;
  frameTimer?: ReturnType<typeof setTimeout>;
  tabFrameTimer?: ReturnType<typeof setTimeout>;
  tabWaitTimer?: ReturnType<typeof setTimeout>;
}

function listenOnce(target: WebContents, event: string, fn: () => void): void {
  const emitter = target as unknown as { once?: (e: string, cb: () => void) => void; on?: (e: string, cb: () => void) => void };
  if (typeof emitter.once === "function") emitter.once(event, fn);
  else if (typeof emitter.on === "function") emitter.on(event, fn);
}

export interface ManagedWindow {
  windowId: number; win: BaseWindow; topBarView: WebContentsView; overlayView: WebContentsView | null;
  cockpitView: WebContentsView | null; cockpitOpen: boolean; cockpitWidth: number; lastBroadcastCockpitOpen: boolean;
  mountedTabView: WebContentsView | null; fullscreen: boolean; startupId?: string;
  activeOverlay: OverlayKind; lastBroadcastOverlay: OverlayKind; overlayAnchor?: OverlayAnchor;
  lastBroadcastFingerprint: string;
  pendingMaximize?: boolean; lastNormalBounds?: Rectangle;
}

export interface CreateWindowOptions {
  startupId?: string;
  bounds?: Rectangle;
  maximized?: boolean;
}

export function resolveWindowIconPath(appPath: string): string | undefined {
  return [
    process.env.CAIRN_ICON_PATH?.trim(), "/usr/share/icons/hicolor/256x256/apps/cairn.png",
    resolve(appPath, "..", "..", "package", "cairn", "assets", "cairn-256.png"),
    resolve(appPath, "..", "cairn", "assets", "cairn-256.png"), resolve(dirname(appPath), "..", "cairn", "assets", "cairn-256.png"),
  ].find((p): p is string => Boolean(p && existsSync(p)));
}

export interface WindowManagerOptions {
  preloadPath: string; appPath: string; getInitialTheme: () => ResolvedTheme; getState: (windowId?: number) => ShellState;
  onWindowClosed: (windowId: number) => void; onWindowStateChanged: () => void;
  onWindowClosing?: (windowId: number, remainingBeforeClose: number) => void;
  onWindowBoundsChanged?: () => void;
  onWindowFocused?: (windowId: number) => void;
  onUiKeyEvent?: (input: Electron.Input, event: Electron.Event, webContents: WebContents) => void;
}

export class WindowManager {
  private readonly opts: WindowManagerOptions;
  private readonly windows = new Map<number, ManagedWindow>();
  private readonly uiWebContentsToWindowId = new Map<number, number>();
  private readonly revealStates = new Map<number, RevealState>();
  private readonly boundsCache = new WeakMap<WebContentsView, Rectangle>();
  private activeWindowId: number | null = null;
  private hasCreatedInitialWindow = false;
  private cachedIcon: Electron.NativeImage | null | undefined = undefined;

  constructor(opts: WindowManagerOptions) { this.opts = opts; }

  private getWindowIcon(): Electron.NativeImage | undefined {
    if (this.cachedIcon === undefined) {
      const iconPath = resolveWindowIconPath(this.opts.appPath);
      const icon = iconPath ? nativeImage.createFromPath(iconPath) : undefined;
      this.cachedIcon = icon && !icon.isEmpty() ? icon : null;
    }
    return this.cachedIcon ?? undefined;
  }

  private clearRevealTimers(state: RevealState): void {
    if (state.absTimer) { clearTimeout(state.absTimer); state.absTimer = undefined; }
    if (state.frameTimer) { clearTimeout(state.frameTimer); state.frameTimer = undefined; }
    if (state.tabFrameTimer) { clearTimeout(state.tabFrameTimer); state.tabFrameTimer = undefined; }
    if (state.tabWaitTimer) { clearTimeout(state.tabWaitTimer); state.tabWaitTimer = undefined; }
  }

  private uiPrefs(): Electron.WebPreferences {
    return { partition: UI_PARTITION, preload: this.opts.preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false };
  }

  getWindowIdForWebContents(wc: WebContents): number | undefined {
    return this.uiWebContentsToWindowId.get(wc.id);
  }

  private wireUiWebContents(wc: WebContents, windowId: number): void {
    this.uiWebContentsToWindowId.set(wc.id, windowId);
    wc.on("destroyed", () => { this.uiWebContentsToWindowId.delete(wc.id); });
    const guardedWc = wc as WebContents & { setWindowOpenHandler?: (fn: () => { action: "deny" }) => void };
    guardedWc.setWindowOpenHandler?.(() => ({ action: "deny" }));
    wc.on("will-navigate", (ev, url) => {
      if (!isInternalUiNavigationAllowed(url)) ev.preventDefault();
    });
    if (this.opts.onUiKeyEvent) {
      const handler = this.opts.onUiKeyEvent;
      wc.on("before-input-event", (ev, input) => handler(input, ev, wc));
    }
    wc.on("did-finish-load", () => { if (!wc.isDestroyed()) wc.send("cairn:state", this.opts.getState(windowId)); });
  }

  private ensureOverlayView(m: ManagedWindow): WebContentsView {
    if (m.overlayView) return m.overlayView;
    const overlayView = new WebContentsView({ webPreferences: this.uiPrefs() });
    overlayView.setBackgroundColor("#00000000");
    this.wireUiWebContents(overlayView.webContents, m.windowId);
    m.overlayView = overlayView;
    m.win.contentView.addChildView(overlayView);
    void overlayView.webContents.loadURL(OVERLAY_URL);
    return overlayView;
  }

  private ensureCockpitView(m: ManagedWindow): WebContentsView {
    if (m.cockpitView) return m.cockpitView;
    const bgColor = THEME_BG_HEX[this.opts.getInitialTheme()];
    const cockpitView = new WebContentsView({ webPreferences: this.uiPrefs() });
    cockpitView.setBackgroundColor(bgColor);
    this.wireUiWebContents(cockpitView.webContents, m.windowId);
    m.cockpitView = cockpitView;
    m.win.contentView.addChildView(cockpitView);
    if (m.overlayView) m.win.contentView.addChildView(m.overlayView);
    void cockpitView.webContents.loadURL(COCKPIT_URL);
    return cockpitView;
  }

  revealWindow(windowId: number): boolean {
    const m = this.windows.get(windowId);
    const state = this.revealStates.get(windowId);
    if (!m || m.win.isDestroyed()) {
      if (state) this.clearRevealTimers(state);
      return false;
    }
    if (state) {
      if (state.revealed) return false;
      state.revealed = true;
      this.clearRevealTimers(state);
    }
    m.win.show();
    if (m.pendingMaximize) {
      m.pendingMaximize = false;
      m.win.maximize();
    }
    m.win.focus();
    return true;
  }

  private onTopBarReady(windowId: number): void {
    const state = this.revealStates.get(windowId);
    if (!state || state.revealed) return;
    state.topBarReady = true;
    if (!state.isInitialWindow || !state.initialTabWatched || state.initialTabReady) {
      this.revealWindow(windowId);
      return;
    }
    if (!state.tabWaitTimer) {
      state.tabWaitTimer = setTimeout(() => this.revealWindow(windowId), INITIAL_REVEAL_TAB_WAIT_MS);
      state.tabWaitTimer.unref?.();
    }
  }

  private pickCascadeReference(): ManagedWindow | undefined {
    const active = this.activeWindowId !== null ? this.windows.get(this.activeWindowId) : undefined;
    if (active && !active.win.isDestroyed()) return active;
    let last: ManagedWindow | undefined;
    for (const candidate of this.windows.values()) {
      if (!candidate.win.isDestroyed()) last = candidate;
    }
    return last;
  }

  private clampBoundsToWorkArea(bounds: Rectangle): Rectangle {
    let width = Math.max(720, Math.round(bounds.width));
    let height = Math.max(500, Math.round(bounds.height));
    let x = Math.round(bounds.x);
    let y = Math.round(bounds.y);
    const electronScreen = (electron as unknown as { screen?: Electron.Screen }).screen;
    const area = electronScreen?.getDisplayMatching?.({ x, y, width, height })?.workArea
      ?? electronScreen?.getPrimaryDisplay?.()?.workArea;
    if (area) {
      width = Math.min(width, area.width);
      height = Math.min(height, area.height);
      if (area.width >= 720) width = Math.max(720, width);
      if (area.height >= 500) height = Math.max(500, height);
      x = Math.min(Math.max(x, area.x), area.x + Math.max(0, area.width - width));
      y = Math.min(Math.max(y, area.y), area.y + Math.max(0, area.height - height));
    }
    return { x, y, width, height };
  }

  createWindow(startupIdOrOpts?: string | CreateWindowOptions): ManagedWindow {
    const opts: CreateWindowOptions = typeof startupIdOrOpts === "string"
      ? { startupId: startupIdOrOpts }
      : (startupIdOrOpts ?? {});
    const isInitialWindow = !this.hasCreatedInitialWindow;
    this.hasCreatedInitialWindow = true;
    const bgColor = THEME_BG_HEX[this.opts.getInitialTheme()];
    const restoredBounds = opts.bounds ? this.clampBoundsToWorkArea(opts.bounds) : undefined;
    let posOpts: { x?: number; y?: number; width: number; height: number } = restoredBounds
      ? restoredBounds
      : { width: 1440, height: 900 };
    if (!restoredBounds && this.windows.size > 0) {
      const ref = this.pickCascadeReference();
      const getBounds = (ref?.win as unknown as { getBounds?: () => Rectangle } | undefined)?.getBounds;
      if (ref && !ref.win.isMaximized() && typeof getBounds === "function") {
        const refBounds = getBounds.call(ref.win);
        const offset = this.windows.size % 7 === 0 ? -32 * 6 : 32;
        posOpts = { ...posOpts, x: refBounds.x + offset, y: refBounds.y + offset };
      }
    }
    const win = new BaseWindow({
      ...posOpts, minWidth: 720, minHeight: 500, frame: false,
      backgroundColor: bgColor, title: "Cairn", icon: this.getWindowIcon(), show: false,
    });
    const topBarView = new WebContentsView({ webPreferences: this.uiPrefs() });
    topBarView.setBackgroundColor(bgColor);
    win.contentView.addChildView(topBarView);

    const windowId = win.id;
    const managed: ManagedWindow = {
      windowId, win, topBarView, overlayView: null,
      cockpitView: null, cockpitOpen: false, cockpitWidth: COCKPIT_DEFAULT_WIDTH, lastBroadcastCockpitOpen: false,
      mountedTabView: null, fullscreen: false, startupId: opts.startupId,
      activeOverlay: "none", lastBroadcastOverlay: "none",
      lastBroadcastFingerprint: "",
      pendingMaximize: Boolean(opts.maximized),
      lastNormalBounds: restoredBounds,
    };
    this.windows.set(windowId, managed);
    this.activeWindowId = windowId;

    const revealState: RevealState = {
      isInitialWindow, revealed: false, topBarReady: false, initialTabWatched: false, initialTabReady: false,
    };
    revealState.absTimer = setTimeout(
      () => this.revealWindow(windowId),
      isInitialWindow ? INITIAL_REVEAL_ABS_CAP_MS : WARM_REVEAL_CAP_MS,
    );
    revealState.absTimer.unref?.();
    this.revealStates.set(windowId, revealState);

    this.wireUiWebContents(topBarView.webContents, windowId);
    const scheduleTopBarReady = () => {
      if (revealState.revealed || revealState.topBarReady || revealState.frameTimer) return;
      revealState.frameTimer = setTimeout(() => {
        revealState.frameTimer = undefined;
        this.onTopBarReady(windowId);
      }, FRAME_PAINT_DELAY_MS);
      revealState.frameTimer.unref?.();
    };
    listenOnce(topBarView.webContents, "did-finish-load", scheduleTopBarReady);
    listenOnce(topBarView.webContents, "did-fail-load", scheduleTopBarReady);

    void topBarView.webContents.loadURL(TOPBAR_URL);

    const recordNormalBounds = () => {
      if (win.isDestroyed() || win.isMaximized() || managed.fullscreen) return;
      const getBounds = (win as unknown as { getBounds?: () => Rectangle }).getBounds;
      if (typeof getBounds === "function") managed.lastNormalBounds = getBounds.call(win);
      this.opts.onWindowBoundsChanged?.();
    };
    let resizePending = false;
    win.on("resize", () => {
      if (resizePending) return;
      resizePending = true;
      setImmediate(() => { resizePending = false; this.layoutWindow(windowId); recordNormalBounds(); });
    });
    win.on("move", () => { recordNormalBounds(); });
    for (const ev of ["maximize", "unmaximize"] as const) {
      win.on(ev, () => {
        if (ev === "maximize") managed.pendingMaximize = false;
        this.layoutWindow(windowId);
        this.opts.onWindowStateChanged();
        this.opts.onWindowBoundsChanged?.();
      });
    }
    win.on("focus", () => { this.activeWindowId = windowId; this.opts.onWindowFocused?.(windowId); });
    win.on("close", () => { this.opts.onWindowClosing?.(windowId, this.windows.size); });
    win.on("closed", () => {
      const closedWin = this.windows.get(windowId);
      if (closedWin) {
        this.uiWebContentsToWindowId.delete(closedWin.topBarView.webContents.id);
        if (closedWin.overlayView) this.uiWebContentsToWindowId.delete(closedWin.overlayView.webContents.id);
        if (closedWin.cockpitView) this.uiWebContentsToWindowId.delete(closedWin.cockpitView.webContents.id);
      }
      const st = this.revealStates.get(windowId);
      if (st) { this.clearRevealTimers(st); this.revealStates.delete(windowId); }
      this.windows.delete(windowId);
      if (this.activeWindowId === windowId) this.activeWindowId = this.windows.keys().next().value ?? null;
      this.opts.onWindowClosed(windowId);
    });
    this.layoutWindow(windowId);
    return managed;
  }

  getWindow(windowId: number): ManagedWindow | undefined { return this.windows.get(windowId); }
  getActiveWindow(): ManagedWindow | undefined { return (this.activeWindowId !== null ? this.windows.get(this.activeWindowId) : undefined) ?? this.windows.values().next().value; }
  getActiveWindowId(): number | null { return this.getActiveWindow()?.windowId ?? null; }
  getWindowCount(): number { return this.windows.size; }
  ensureActiveWindow(): ManagedWindow { return this.getActiveWindow() ?? this.createWindow(); }
  getAllWindows(): ManagedWindow[] { return Array.from(this.windows.values()); }
  closeWindow(windowId: number): void { const m = this.windows.get(windowId); if (m && !m.win.isDestroyed()) m.win.close(); }
  isWindowMaximized(windowId?: number): boolean {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    return Boolean(m?.pendingMaximize || m?.win.isMaximized());
  }
  getWindowBoundsSnapshot(windowId: number): { bounds?: Rectangle; maximized: boolean } {
    const m = this.windows.get(windowId);
    if (!m || m.win.isDestroyed()) return { maximized: false };
    const maximized = Boolean(m.pendingMaximize || m.win.isMaximized());
    const winWithBounds = m.win as unknown as { getNormalBounds?: () => Rectangle; getBounds?: () => Rectangle };
    const bounds = winWithBounds.getNormalBounds?.() ?? (!maximized ? winWithBounds.getBounds?.() : undefined) ?? m.lastNormalBounds;
    return { bounds, maximized };
  }
  isWindowFullscreen(windowId?: number): boolean {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    return m?.fullscreen ?? false;
  }
  isPrimaryMaximized(): boolean { return this.isWindowMaximized(); }
  isPrimaryFullscreen(): boolean { return this.isWindowFullscreen(); }
  getOverlayAnchor(windowId?: number): OverlayAnchor | undefined {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    return m?.overlayAnchor;
  }
  getOverlayView(windowId?: number): WebContentsView | null {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    return m?.overlayView ?? null;
  }

  mountTabView(windowId: number, tabView: WebContentsView | null): void {
    const m = this.windows.get(windowId);
    if (!m || m.win.isDestroyed()) return;
    if (m.mountedTabView && m.mountedTabView !== tabView) {
      try { m.win.contentView.removeChildView(m.mountedTabView); } catch { /* Detached on teardown. */ }
      m.mountedTabView = null;
    }
    if (tabView) {
      m.win.contentView.addChildView(tabView);
      m.mountedTabView = tabView;
      const revealState = this.revealStates.get(windowId);
      if (revealState && revealState.isInitialWindow && !revealState.revealed && !revealState.initialTabWatched) {
        revealState.initialTabWatched = true;
        const markTabReady = () => {
          if (revealState.revealed || revealState.initialTabReady) return;
          revealState.initialTabReady = true;
          if (revealState.topBarReady) this.revealWindow(windowId);
        };
        const onTabLoaded = () => {
          if (revealState.revealed || revealState.initialTabReady || revealState.tabFrameTimer) return;
          const cap = setTimeout(() => { revealState.tabFrameTimer = undefined; markTabReady(); }, COMPOSITOR_FRAME_CAP_MS);
          cap.unref?.();
          revealState.tabFrameTimer = cap;
          const wc = tabView.webContents as unknown as { executeJavaScript?: (code: string) => Promise<unknown>; isDestroyed?: () => boolean };
          if (typeof wc.executeJavaScript === "function" && !wc.isDestroyed?.()) {
            void Promise.resolve(wc.executeJavaScript("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))"))
              .then(markTabReady, markTabReady);
          }
        };
        listenOnce(tabView.webContents, "did-finish-load", onTabLoaded);
        listenOnce(tabView.webContents, "did-fail-load", markTabReady);
        listenOnce(tabView.webContents, "destroyed", markTabReady);
      }
    }
    // Keep overlayView topmost after mounting any tab view when initialized.
    if (m.cockpitView) m.win.contentView.addChildView(m.cockpitView);
    if (m.overlayView) m.win.contentView.addChildView(m.overlayView);
    this.layoutWindow(windowId);
  }

  setOverlayState(kind: OverlayKind, anchor?: OverlayAnchor, windowId?: number): void {
    const targetId = windowId ?? this.activeWindowId;
    const m = (targetId !== null ? this.windows.get(targetId) : undefined) ?? this.getActiveWindow();
    if (!m || m.win.isDestroyed()) return;
    const prev = m.activeOverlay;
    m.activeOverlay = kind;
    m.overlayAnchor = anchor;
    if (kind !== "none") {
      const overlayView = this.ensureOverlayView(m);
      m.win.contentView.addChildView(overlayView);
      this.layoutWindow(m.windowId);
      // INVARIANT: "omnibox" keeps keyboard focus in the topbar address input.
      if (kind !== "omnibox" && !overlayView.webContents.isDestroyed()) overlayView.webContents.focus();
    } else {
      if (m.overlayView) this.layoutWindow(m.windowId);
      if (prev !== "none" && prev !== "omnibox" && m.mountedTabView && !m.mountedTabView.webContents.isDestroyed()) {
        m.mountedTabView.webContents.focus();
      }
    }
  }

  private setBoundsIfChanged(view: WebContentsView, next: Rectangle): void {
    const prev = this.boundsCache.get(view);
    if (prev && prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height) return;
    this.boundsCache.set(view, next);
    view.setBounds(next);
  }

  layoutWindow(windowId: number): void {
    const m = this.windows.get(windowId);
    if (!m || m.win.isDestroyed()) return;
    const [winW, winH] = m.win.getContentSize();
    const topOffset = m.fullscreen ? 0 : SHELL_TOPBAR_HEIGHT;
    const bodyH = Math.max(0, winH - topOffset);
    this.setBoundsIfChanged(m.topBarView, m.fullscreen ? { x: 0, y: 0, width: 0, height: 0 } : { x: 0, y: 0, width: winW, height: SHELL_TOPBAR_HEIGHT });

    const showCockpit = m.cockpitOpen && !m.fullscreen;
    const cockpitW = showCockpit ? Math.min(m.cockpitWidth, Math.floor(winW * 0.45)) : 0;
    const tabW = Math.max(0, winW - cockpitW);

    if (m.mountedTabView) this.setBoundsIfChanged(m.mountedTabView, { x: 0, y: topOffset, width: tabW, height: bodyH });
    if (m.cockpitView) {
      this.setBoundsIfChanged(
        m.cockpitView,
        showCockpit
          ? { x: Math.max(0, winW - cockpitW), y: topOffset, width: cockpitW, height: bodyH }
          : { x: 0, y: 0, width: 0, height: 0 },
      );
    }
    if (m.overlayView) {
      const boxW = Math.min(460, winW);
      const overlayBounds: Rectangle = m.activeOverlay === "find"
        ? { x: Math.max(0, winW - boxW), y: topOffset, width: boxW, height: Math.min(96, bodyH) }
        : m.activeOverlay !== "none" ? { x: 0, y: topOffset, width: winW, height: bodyH } : { x: 0, y: 0, width: 0, height: 0 };
      this.setBoundsIfChanged(m.overlayView, overlayBounds);
    }
  }

  isCockpitOpen(windowId?: number): boolean {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    return m?.cockpitOpen ?? false;
  }

  toggleCockpit(windowId?: number, forceOpen?: boolean): boolean {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!m || m.win.isDestroyed()) return false;
    const nextOpen = typeof forceOpen === "boolean" ? forceOpen : !m.cockpitOpen;
    if (nextOpen === m.cockpitOpen) return m.cockpitOpen;
    m.cockpitOpen = nextOpen;
    if (nextOpen) {
      const cockpitView = this.ensureCockpitView(m);
      this.layoutWindow(m.windowId);
      if (m.activeOverlay === "none" && !cockpitView.webContents.isDestroyed()) {
        cockpitView.webContents.focus();
      }
    } else {
      this.layoutWindow(m.windowId);
      if (m.activeOverlay === "none" && m.mountedTabView && !m.mountedTabView.webContents.isDestroyed()) {
        m.mountedTabView.webContents.focus();
      }
    }
    this.opts.onWindowStateChanged();
    return m.cockpitOpen;
  }

  private applyFullscreen(m: ManagedWindow, active: boolean): void {
    m.fullscreen = active;
    if (m.win.isFullScreen() !== active) m.win.setFullScreen(active);
    this.layoutWindow(m.windowId);
    this.opts.onWindowStateChanged();
  }

  setHtmlFullscreen(windowId: number, active: boolean): void {
    const m = this.windows.get(windowId);
    if (m && !m.win.isDestroyed()) this.applyFullscreen(m, active);
  }

  toggleFullscreen(windowId?: number): boolean {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!m || m.win.isDestroyed()) return false;
    this.applyFullscreen(m, !m.fullscreen);
    return m.fullscreen;
  }

  applyTheme(resolvedTheme: ResolvedTheme): void {
    const bgHex = THEME_BG_HEX[resolvedTheme];
    for (const m of this.windows.values()) {
      if (!m.win.isDestroyed()) {
        m.win.setBackgroundColor(bgHex);
        m.topBarView.setBackgroundColor(bgHex);
        m.cockpitView?.setBackgroundColor(bgHex);
      }
    }
  }

  focusWindow(params: { windowId?: number; startupId?: string } = {}): boolean {
    let target = params.windowId !== undefined ? this.windows.get(params.windowId) : undefined;
    if (!target && params.startupId) for (const m of this.windows.values()) if (m.startupId === params.startupId) { target = m; break; }
    target = target ?? this.getActiveWindow();
    if (!target || target.win.isDestroyed()) return false;
    this.activeWindowId = target.windowId;
    const revealState = this.revealStates.get(target.windowId);
    if (revealState && !revealState.revealed) return true;
    if (target.win.isMinimized()) target.win.restore();
    target.win.show();
    target.win.focus();
    return true;
  }

  windowAction(action: WindowAction, windowId?: number): void {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!m || m.win.isDestroyed()) return;
    if (action === "minimize") m.win.minimize();
    else if (action === "maximize") m.win.isMaximized() ? m.win.unmaximize() : m.win.maximize();
    else if (action === "close") m.win.close();
  }

  focusOmnibox(windowId?: number): void {
    const m = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!m || m.win.isDestroyed()) return;
    if (m.fullscreen) this.applyFullscreen(m, false);
    const wc = m.topBarView.webContents;
    if (wc.isDestroyed()) return;
    wc.focus();
    wc.send("cairn:focusOmnibox");
  }

  broadcastState(stateOrFn: ShellState | ((windowId: number) => ShellState)): void {
    const sharedState = typeof stateOrFn === "function" ? null : stateOrFn;
    const sharedFingerprint = sharedState ? JSON.stringify(sharedState) : null;
    for (const m of this.windows.values()) {
      if (m.win.isDestroyed()) continue;
      const state = sharedState ?? (stateOrFn as (windowId: number) => ShellState)(m.windowId);
      const fingerprint = sharedFingerprint ?? JSON.stringify(state);
      if (m.lastBroadcastFingerprint === fingerprint) continue;
      m.lastBroadcastFingerprint = fingerprint;

      const sendOverlay = state.activeOverlay !== "none" || m.lastBroadcastOverlay !== "none";
      m.lastBroadcastOverlay = state.activeOverlay;
      const cockpitOpen = Boolean(state.cockpitOpen);
      const sendCockpit = cockpitOpen || m.lastBroadcastCockpitOpen;
      m.lastBroadcastCockpitOpen = cockpitOpen;
      if (!m.topBarView.webContents.isDestroyed()) m.topBarView.webContents.send("cairn:state", state);
      if (sendOverlay && m.overlayView && !m.overlayView.webContents.isDestroyed()) m.overlayView.webContents.send("cairn:state", state);
      if (sendCockpit && m.cockpitView && !m.cockpitView.webContents.isDestroyed()) m.cockpitView.webContents.send("cairn:state", state);
    }
  }
}
