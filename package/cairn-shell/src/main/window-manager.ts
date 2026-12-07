import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BaseWindow, nativeImage, WebContentsView, type WebContents } from "electron";
import {
  SHELL_TOPBAR_HEIGHT,
  THEME_BG_HEX,
  type OverlayAnchor,
  type OverlayKind,
  type ResolvedTheme,
  type ShellState,
  type WindowAction,
} from "./types.js";

export const UI_PARTITION = "cairn-internal-ui";
export const TOPBAR_URL = "cairn-ui://shell/topbar.html";
export const OVERLAY_URL = "cairn-ui://shell/overlay.html";

export interface ManagedWindow {
  windowId: number;
  win: BaseWindow;
  topBarView: WebContentsView;
  overlayView: WebContentsView;
  mountedTabView: WebContentsView | null;
  fullscreen: boolean;
  startupId?: string;
}

export function resolveWindowIconPath(appPath: string): string | undefined {
  const candidates = [
    process.env.CAIRN_ICON_PATH?.trim(),
    "/usr/share/icons/hicolor/256x256/apps/cairn.png",
    resolve(appPath, "..", "..", "package", "cairn", "assets", "cairn-256.png"),
    resolve(appPath, "..", "cairn", "assets", "cairn-256.png"),
    resolve(dirname(appPath), "..", "cairn", "assets", "cairn-256.png"),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export interface WindowManagerOptions {
  preloadPath: string;
  appPath: string;
  getInitialTheme: () => ResolvedTheme;
  getState: () => ShellState;
  onWindowClosed: (windowId: number) => void;
  onWindowStateChanged: () => void;
  onUiKeyEvent?: (input: Electron.Input, event: Electron.Event, webContents: WebContents) => void;
}

export class WindowManager {
  private readonly opts: WindowManagerOptions;
  private readonly windows = new Map<number, ManagedWindow>();
  private activeWindowId: number | null = null;
  private activeOverlay: OverlayKind = "none";
  private overlayAnchor: OverlayAnchor | undefined;

  constructor(opts: WindowManagerOptions) {
    this.opts = opts;
  }

  createWindow(startupId?: string): ManagedWindow {
    const theme = this.opts.getInitialTheme();
    const bgColor = THEME_BG_HEX[theme];
    const iconPath = resolveWindowIconPath(this.opts.appPath);
    const icon = iconPath ? nativeImage.createFromPath(iconPath) : undefined;

    const win = new BaseWindow({
      width: 1440,
      height: 900,
      minWidth: 720,
      minHeight: 500,
      frame: false,
      backgroundColor: bgColor,
      title: "Cairn",
      icon: icon && !icon.isEmpty() ? icon : undefined,
      show: true,
    });

    const uiPrefs: Electron.WebPreferences = {
      partition: UI_PARTITION,
      preload: this.opts.preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    };

    const topBarView = new WebContentsView({ webPreferences: uiPrefs });
    topBarView.setBackgroundColor(bgColor);

    const overlayView = new WebContentsView({ webPreferences: uiPrefs });
    overlayView.setBackgroundColor("#00000000");

    win.contentView.addChildView(topBarView);
    win.contentView.addChildView(overlayView);

    const windowId = win.id;
    const managed: ManagedWindow = {
      windowId,
      win,
      topBarView,
      overlayView,
      mountedTabView: null,
      fullscreen: false,
      startupId,
    };
    this.windows.set(windowId, managed);
    this.activeWindowId = windowId;

    if (this.opts.onUiKeyEvent) {
      const handler = this.opts.onUiKeyEvent;
      topBarView.webContents.on("before-input-event", (event, input) => {
        handler(input, event, topBarView.webContents);
      });
      overlayView.webContents.on("before-input-event", (event, input) => {
        handler(input, event, overlayView.webContents);
      });
    }

    const pushStateToView = (wc: WebContents) => {
      if (!wc.isDestroyed()) {
        wc.send("cairn:state", this.opts.getState());
      }
    };
    topBarView.webContents.on("did-finish-load", () => pushStateToView(topBarView.webContents));
    overlayView.webContents.on("did-finish-load", () => pushStateToView(overlayView.webContents));

    void topBarView.webContents.loadURL(TOPBAR_URL);
    void overlayView.webContents.loadURL(OVERLAY_URL);

    win.on("resize", () => this.layoutWindow(windowId));
    win.on("maximize", () => {
      this.layoutWindow(windowId);
      this.opts.onWindowStateChanged();
    });
    win.on("unmaximize", () => {
      this.layoutWindow(windowId);
      this.opts.onWindowStateChanged();
    });
    win.on("focus", () => {
      this.activeWindowId = windowId;
    });
    win.on("closed", () => {
      this.windows.delete(windowId);
      if (this.activeWindowId === windowId) {
        this.activeWindowId = this.windows.keys().next().value ?? null;
      }
      this.opts.onWindowClosed(windowId);
    });

    this.layoutWindow(windowId);
    return managed;
  }

  getWindow(windowId: number): ManagedWindow | undefined {
    return this.windows.get(windowId);
  }

  getActiveWindow(): ManagedWindow | undefined {
    if (this.activeWindowId !== null) {
      const active = this.windows.get(this.activeWindowId);
      if (active) return active;
    }
    return this.windows.values().next().value;
  }

  ensureActiveWindow(): ManagedWindow {
    return this.getActiveWindow() ?? this.createWindow();
  }

  getAllWindows(): ManagedWindow[] {
    return Array.from(this.windows.values());
  }

  isPrimaryMaximized(): boolean {
    const active = this.getActiveWindow();
    return active ? active.win.isMaximized() : false;
  }

  isPrimaryFullscreen(): boolean {
    const active = this.getActiveWindow();
    return active ? active.fullscreen : false;
  }

  mountTabView(windowId: number, tabView: WebContentsView | null): void {
    const managed = this.windows.get(windowId);
    if (!managed || managed.win.isDestroyed()) return;

    if (managed.mountedTabView && managed.mountedTabView !== tabView) {
      try {
        managed.win.contentView.removeChildView(managed.mountedTabView);
      } catch {
        // View may already be detached during window teardown.
      }
      managed.mountedTabView = null;
    }

    if (tabView) {
      managed.win.contentView.addChildView(tabView);
      managed.mountedTabView = tabView;
    }

    // Re-stack overlayView topmost after adding/showing any tab view (Phase 0 gotcha #3).
    managed.win.contentView.addChildView(managed.overlayView);
    this.layoutWindow(windowId);
  }

  setOverlayState(kind: OverlayKind, anchor?: OverlayAnchor): void {
    this.activeOverlay = kind;
    this.overlayAnchor = anchor;
    for (const managed of this.windows.values()) {
      if (!managed.win.isDestroyed()) {
        managed.win.contentView.addChildView(managed.overlayView);
        this.layoutWindow(managed.windowId);
      }
    }
    if (kind !== "none") {
      const active = this.getActiveWindow();
      if (active && !active.overlayView.webContents.isDestroyed()) {
        active.overlayView.webContents.focus();
      }
    }
  }

  layoutWindow(windowId: number): void {
    const managed = this.windows.get(windowId);
    if (!managed || managed.win.isDestroyed()) return;

    const [winW, winH] = managed.win.getContentSize();
    const topOffset = managed.fullscreen ? 0 : SHELL_TOPBAR_HEIGHT;

    if (managed.fullscreen) {
      managed.topBarView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    } else {
      managed.topBarView.setBounds({ x: 0, y: 0, width: winW, height: SHELL_TOPBAR_HEIGHT });
    }

    if (managed.mountedTabView) {
      managed.mountedTabView.setBounds({
        x: 0,
        y: topOffset,
        width: winW,
        height: Math.max(0, winH - topOffset),
      });
    }

    if (this.activeOverlay === "none") {
      managed.overlayView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    } else if (this.activeOverlay === "find") {
      const boxW = Math.min(460, winW);
      const boxH = Math.min(84, Math.max(0, winH - topOffset));
      managed.overlayView.setBounds({
        x: Math.max(0, winW - boxW),
        y: topOffset,
        width: boxW,
        height: boxH,
      });
    } else {
      managed.overlayView.setBounds({
        x: 0,
        y: topOffset,
        width: winW,
        height: Math.max(0, winH - topOffset),
      });
    }
  }

  setHtmlFullscreen(windowId: number, active: boolean): void {
    const managed = this.windows.get(windowId);
    if (!managed || managed.win.isDestroyed()) return;
    managed.fullscreen = active;
    if (managed.win.isFullScreen() !== active) {
      managed.win.setFullScreen(active);
    }
    this.layoutWindow(windowId);
    this.opts.onWindowStateChanged();
  }

  toggleFullscreen(windowId?: number): boolean {
    const managed = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!managed || managed.win.isDestroyed()) return false;
    const next = !managed.fullscreen;
    managed.fullscreen = next;
    managed.win.setFullScreen(next);
    this.layoutWindow(managed.windowId);
    this.opts.onWindowStateChanged();
    return next;
  }

  applyTheme(resolvedTheme: ResolvedTheme): void {
    const bgHex = THEME_BG_HEX[resolvedTheme];
    for (const managed of this.windows.values()) {
      if (!managed.win.isDestroyed()) {
        managed.win.setBackgroundColor(bgHex);
        managed.topBarView.setBackgroundColor(bgHex);
      }
    }
  }

  focusWindow(params: { windowId?: number; startupId?: string } = {}): boolean {
    let target: ManagedWindow | undefined;
    if (params.windowId !== undefined) {
      target = this.windows.get(params.windowId);
    } else if (params.startupId) {
      for (const managed of this.windows.values()) {
        if (managed.startupId === params.startupId) {
          target = managed;
          break;
        }
      }
    }
    target = target ?? this.getActiveWindow();
    if (!target || target.win.isDestroyed()) return false;

    if (target.win.isMinimized()) target.win.restore();
    target.win.show();
    target.win.focus();
    this.activeWindowId = target.windowId;
    return true;
  }

  windowAction(action: WindowAction, windowId?: number): void {
    const managed = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!managed || managed.win.isDestroyed()) return;
    if (action === "minimize") {
      managed.win.minimize();
    } else if (action === "maximize") {
      if (managed.win.isMaximized()) managed.win.unmaximize();
      else managed.win.maximize();
    } else if (action === "close") {
      managed.win.close();
    }
  }

  focusOmnibox(windowId?: number): void {
    const managed = windowId !== undefined ? this.windows.get(windowId) : this.getActiveWindow();
    if (!managed || managed.win.isDestroyed()) return;
    if (managed.fullscreen) {
      managed.fullscreen = false;
      managed.win.setFullScreen(false);
      this.layoutWindow(managed.windowId);
    }
    const wc = managed.topBarView.webContents;
    if (wc.isDestroyed()) return;
    wc.focus();
    void wc
      .executeJavaScript(
        "(() => { const el = document.getElementById('omnibox-input'); if (el) { el.focus(); el.select(); } })()",
        true,
      )
      .catch(() => {});
  }

  broadcastState(state: ShellState): void {
    for (const managed of this.windows.values()) {
      if (managed.win.isDestroyed()) continue;
      if (!managed.topBarView.webContents.isDestroyed()) {
        managed.topBarView.webContents.send("cairn:state", state);
      }
      if (!managed.overlayView.webContents.isDestroyed()) {
        managed.overlayView.webContents.send("cairn:state", state);
      }
    }
  }

  getOverlayAnchor(): OverlayAnchor | undefined {
    return this.overlayAnchor;
  }
}
