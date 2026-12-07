import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { BaseWindow, nativeImage, WebContentsView, type Rectangle, type WebContents } from "electron";
import { SHELL_TOPBAR_HEIGHT, THEME_BG_HEX, type OverlayAnchor, type OverlayKind, type ResolvedTheme, type ShellState, type WindowAction } from "./types.js";

export const UI_PARTITION = "cairn-internal-ui";
export const TOPBAR_URL = "cairn-ui://shell/topbar.html";
export const OVERLAY_URL = "cairn-ui://shell/overlay.html";

export interface ManagedWindow {
  windowId: number; win: BaseWindow; topBarView: WebContentsView; overlayView: WebContentsView;
  mountedTabView: WebContentsView | null; fullscreen: boolean; startupId?: string;
}

export function resolveWindowIconPath(appPath: string): string | undefined {
  return [
    process.env.CAIRN_ICON_PATH?.trim(), "/usr/share/icons/hicolor/256x256/apps/cairn.png",
    resolve(appPath, "..", "..", "package", "cairn", "assets", "cairn-256.png"),
    resolve(appPath, "..", "cairn", "assets", "cairn-256.png"), resolve(dirname(appPath), "..", "cairn", "assets", "cairn-256.png"),
  ].find((p): p is string => Boolean(p && existsSync(p)));
}

export interface WindowManagerOptions {
  preloadPath: string; appPath: string; getInitialTheme: () => ResolvedTheme; getState: () => ShellState;
  onWindowClosed: (windowId: number) => void; onWindowStateChanged: () => void;
  onUiKeyEvent?: (input: Electron.Input, event: Electron.Event, webContents: WebContents) => void;
}

export class WindowManager {
  private readonly opts: WindowManagerOptions;
  private readonly windows = new Map<number, ManagedWindow>();
  private readonly boundsCache = new WeakMap<WebContentsView, Rectangle>();
  private activeWindowId: number | null = null;
  private activeOverlay: OverlayKind = "none";
  private lastBroadcastOverlay: OverlayKind = "none";
  private overlayAnchor: OverlayAnchor | undefined;

  constructor(opts: WindowManagerOptions) { this.opts = opts; }

  createWindow(startupId?: string): ManagedWindow {
    const bgColor = THEME_BG_HEX[this.opts.getInitialTheme()];
    const iconPath = resolveWindowIconPath(this.opts.appPath);
    const icon = iconPath ? nativeImage.createFromPath(iconPath) : undefined;
    const win = new BaseWindow({
      width: 1440, height: 900, minWidth: 720, minHeight: 500, frame: false,
      backgroundColor: bgColor, title: "Cairn", icon: icon && !icon.isEmpty() ? icon : undefined, show: true,
    });
    const uiPrefs: Electron.WebPreferences = { partition: UI_PARTITION, preload: this.opts.preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false };
    const topBarView = new WebContentsView({ webPreferences: uiPrefs });
    topBarView.setBackgroundColor(bgColor);
    const overlayView = new WebContentsView({ webPreferences: uiPrefs });
    overlayView.setBackgroundColor("#00000000");
    win.contentView.addChildView(topBarView);
    win.contentView.addChildView(overlayView);

    const windowId = win.id;
    const managed: ManagedWindow = { windowId, win, topBarView, overlayView, mountedTabView: null, fullscreen: false, startupId };
    this.windows.set(windowId, managed);
    this.activeWindowId = windowId;

    for (const view of [topBarView, overlayView]) {
      const wc = view.webContents;
      if (this.opts.onUiKeyEvent) {
        const handler = this.opts.onUiKeyEvent;
        wc.on("before-input-event", (ev, input) => handler(input, ev, wc));
      }
      wc.on("did-finish-load", () => { if (!wc.isDestroyed()) wc.send("cairn:state", this.opts.getState()); });
    }
    void topBarView.webContents.loadURL(TOPBAR_URL);
    void overlayView.webContents.loadURL(OVERLAY_URL);

    let resizePending = false;
    win.on("resize", () => {
      if (resizePending) return;
      resizePending = true;
      setImmediate(() => { resizePending = false; this.layoutWindow(windowId); });
    });
    for (const ev of ["maximize", "unmaximize"] as const) win.on(ev, () => { this.layoutWindow(windowId); this.opts.onWindowStateChanged(); });
    win.on("focus", () => { this.activeWindowId = windowId; });
    win.on("closed", () => {
      this.windows.delete(windowId);
      if (this.activeWindowId === windowId) this.activeWindowId = this.windows.keys().next().value ?? null;
      this.opts.onWindowClosed(windowId);
    });
    this.layoutWindow(windowId);
    return managed;
  }

  getWindow(windowId: number): ManagedWindow | undefined { return this.windows.get(windowId); }
  getActiveWindow(): ManagedWindow | undefined { return (this.activeWindowId !== null ? this.windows.get(this.activeWindowId) : undefined) ?? this.windows.values().next().value; }
  ensureActiveWindow(): ManagedWindow { return this.getActiveWindow() ?? this.createWindow(); }
  getAllWindows(): ManagedWindow[] { return Array.from(this.windows.values()); }
  isPrimaryMaximized(): boolean { return this.getActiveWindow()?.win.isMaximized() ?? false; }
  isPrimaryFullscreen(): boolean { return this.getActiveWindow()?.fullscreen ?? false; }
  getOverlayAnchor(): OverlayAnchor | undefined { return this.overlayAnchor; }

  mountTabView(windowId: number, tabView: WebContentsView | null): void {
    const m = this.windows.get(windowId);
    if (!m || m.win.isDestroyed()) return;
    if (m.mountedTabView && m.mountedTabView !== tabView) {
      try { m.win.contentView.removeChildView(m.mountedTabView); } catch { /* Detached on teardown. */ }
      m.mountedTabView = null;
    }
    if (tabView) { m.win.contentView.addChildView(tabView); m.mountedTabView = tabView; }
    // Keep overlayView topmost after mounting any tab view.
    m.win.contentView.addChildView(m.overlayView);
    this.layoutWindow(windowId);
  }

  setOverlayState(kind: OverlayKind, anchor?: OverlayAnchor): void {
    const prev = this.activeOverlay;
    this.activeOverlay = kind;
    this.overlayAnchor = anchor;
    for (const m of this.windows.values()) if (!m.win.isDestroyed()) { m.win.contentView.addChildView(m.overlayView); this.layoutWindow(m.windowId); }
    const active = this.getActiveWindow();
    if (!active) return;
    if (kind !== "none" && !active.overlayView.webContents.isDestroyed()) active.overlayView.webContents.focus();
    else if (prev !== "none" && kind === "none" && active.mountedTabView && !active.mountedTabView.webContents.isDestroyed()) active.mountedTabView.webContents.focus();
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
    if (m.mountedTabView) this.setBoundsIfChanged(m.mountedTabView, { x: 0, y: topOffset, width: winW, height: bodyH });
    const boxW = Math.min(460, winW);
    const overlayBounds: Rectangle = this.activeOverlay === "find"
      ? { x: Math.max(0, winW - boxW), y: topOffset, width: boxW, height: Math.min(96, bodyH) }
      : this.activeOverlay !== "none" ? { x: 0, y: topOffset, width: winW, height: bodyH } : { x: 0, y: 0, width: 0, height: 0 };
    this.setBoundsIfChanged(m.overlayView, overlayBounds);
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
    for (const m of this.windows.values()) if (!m.win.isDestroyed()) { m.win.setBackgroundColor(bgHex); m.topBarView.setBackgroundColor(bgHex); }
  }

  focusWindow(params: { windowId?: number; startupId?: string } = {}): boolean {
    let target = params.windowId !== undefined ? this.windows.get(params.windowId) : undefined;
    if (!target && params.startupId) for (const m of this.windows.values()) if (m.startupId === params.startupId) { target = m; break; }
    target = target ?? this.getActiveWindow();
    if (!target || target.win.isDestroyed()) return false;
    if (target.win.isMinimized()) target.win.restore();
    target.win.show();
    target.win.focus();
    this.activeWindowId = target.windowId;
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

  broadcastState(state: ShellState): void {
    const sendOverlay = state.activeOverlay !== "none" || this.lastBroadcastOverlay !== "none";
    this.lastBroadcastOverlay = state.activeOverlay;
    for (const m of this.windows.values()) {
      if (m.win.isDestroyed()) continue;
      if (!m.topBarView.webContents.isDestroyed()) m.topBarView.webContents.send("cairn:state", state);
      if (sendOverlay && !m.overlayView.webContents.isDestroyed()) m.overlayView.webContents.send("cairn:state", state);
    }
  }
}
