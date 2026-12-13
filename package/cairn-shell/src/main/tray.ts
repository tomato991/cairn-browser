export interface KeepAlivePolicy {
  enabled: boolean;
  reason: string;
}

export type KeepAliveState = "DISABLED" | "ACTIVE_VISIBLE" | "ACTIVE_HIDDEN" | "QUITTING";

export interface TrayLike {
  setToolTip(tooltip: string): void;
  setContextMenu(menu: unknown): void;
  on(event: string, listener: () => void): unknown;
  destroy(): void;
  isDestroyed?(): boolean;
}

export interface NativeImageLike {
  isEmpty(): boolean;
}

export interface TrayMenuItemTemplate {
  label?: string;
  type?: "normal" | "separator" | "submenu" | "checkbox" | "radio";
  click?: () => void;
}

export interface ShellTrayDeps {
  Tray: new (image: NativeImageLike) => TrayLike;
  Menu: { buildFromTemplate(template: TrayMenuItemTemplate[]): unknown };
  nativeImage: { createFromPath(path: string): NativeImageLike };
  iconPath?: string;
  stateMachine: KeepAliveStateMachine;
  hasDockReopen?: boolean;
  onShowOrReopen: () => void;
  onNewWindow: () => void;
  onQuit: () => void;
  logError?: (message: string) => void;
}

export function resolveKeepAlivePolicy(
  env: Record<string, string | undefined>,
  opts: { hasControlSocket: boolean; platform?: NodeJS.Platform },
): KeepAlivePolicy {
  if ((env.CAIRN_KEEP_ALIVE ?? "").trim() !== "1") {
    return { enabled: false, reason: "disabled-by-env" };
  }
  if (opts.hasControlSocket) {
    return { enabled: false, reason: "disabled-control-socket" };
  }
  const hasDisplay = Boolean((env.DISPLAY ?? "").trim() || (env.WAYLAND_DISPLAY ?? "").trim());
  if ((opts.platform ?? process.platform) !== "darwin" && !hasDisplay) {
    return { enabled: false, reason: "disabled-headless" };
  }
  return { enabled: true, reason: "keep-alive-enabled" };
}

export class KeepAliveStateMachine {
  private state: KeepAliveState;

  constructor(enabled: boolean) {
    this.state = enabled ? "ACTIVE_VISIBLE" : "DISABLED";
  }

  getState(): KeepAliveState {
    return this.state;
  }

  isKeepingAlive(): boolean {
    return this.state === "ACTIVE_VISIBLE" || this.state === "ACTIVE_HIDDEN";
  }

  shouldKeepAliveOnAllWindowsClosed(): boolean {
    if (this.state !== "ACTIVE_VISIBLE") return false;
    this.state = "ACTIVE_HIDDEN";
    return true;
  }

  onWindowOpened(): void {
    if (this.state === "ACTIVE_HIDDEN") {
      this.state = "ACTIVE_VISIBLE";
    }
  }

  requestQuit(): void {
    this.state = "QUITTING";
  }

  disable(): void {
    this.state = "DISABLED";
  }
}

export class ShellTrayController {
  private tray: TrayLike | null = null;

  constructor(deps: ShellTrayDeps) {
    if (!deps.stateMachine.isKeepingAlive()) return;
    const log = deps.logError ?? ((msg: string) => { console.error(msg); });
    const icon = deps.iconPath ? deps.nativeImage.createFromPath(deps.iconPath) : null;
    if (!icon || icon.isEmpty()) {
      if (!deps.hasDockReopen) deps.stateMachine.disable();
      log("[cairn-shell] tray disabled: missing or empty tray icon");
      return;
    }

    let createdTray: TrayLike | null = null;
    try {
      createdTray = new deps.Tray(icon);
      createdTray.setToolTip("Cairn");
      const menu = deps.Menu.buildFromTemplate([
        { label: "Show Cairn", click: () => deps.onShowOrReopen() },
        { label: "New Window", click: () => deps.onNewWindow() },
        { type: "separator" },
        {
          label: "Quit Cairn",
          click: () => {
            deps.stateMachine.requestQuit();
            deps.onQuit();
          },
        },
      ]);
      createdTray.setContextMenu(menu);
      createdTray.on("click", () => deps.onShowOrReopen());
      this.tray = createdTray;
    } catch (err) {
      if (createdTray) {
        try {
          if (!createdTray.isDestroyed?.()) createdTray.destroy();
        } catch {
          // Ignore partial tray teardown failure.
        }
      }
      this.tray = null;
      if (!deps.hasDockReopen) deps.stateMachine.disable();
      const detail = err instanceof Error ? err.message : String(err);
      log(`[cairn-shell] tray disabled: failed to initialize system tray (${detail})`);
    }
  }

  isActive(): boolean {
    return this.tray !== null;
  }

  destroy(): void {
    if (!this.tray) return;
    const tray = this.tray;
    this.tray = null;
    try {
      if (!tray.isDestroyed?.()) tray.destroy();
    } catch {
      // Ignore teardown errors on exiting tray handle.
    }
  }
}
