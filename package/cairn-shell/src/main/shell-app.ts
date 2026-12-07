import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { app, ipcMain, nativeTheme, protocol, session, shell } from "electron";
import { ControlRpcError, ControlServer } from "./control-server.js";
import { DownloadsManager } from "./downloads-bridge.js";
import {
  readStoredThemeChoice,
  resolveStateDir,
  ShellPersistence,
  writeStoredThemeChoice,
} from "./persistence.js";
import { TabViewManager } from "./tab-views.js";
import {
  isResolvedTheme,
  isThemeChoice,
  sanitizeUserAgent,
  type ActivateTabParams,
  type BindTargetParams,
  type CloseSpaceParams,
  type CloseTabParams,
  type CreateTabParams,
  type FindOptions,
  type FocusWindowParams,
  type NewWindowParams,
  type OpenOverlayParams,
  type OverlayAnchor,
  type OverlayKind,
  type ResolvedTheme,
  type SetHandOffParams,
  type SetSpaceStateParams,
  type SetThemeParams,
  type ShellState,
  type ThemeChoice,
  type WindowAction,
  type ZoomAction,
} from "./types.js";
import { UI_PARTITION, WindowManager } from "./window-manager.js";

const SHELL_VERSION = process.env.CAIRN_VERSION?.trim() || "1.8.0";
const INTERNAL_UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; object-src 'none'";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

const FALLBACK_TOPBAR_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Cairn Shell</title></head>
<body style="margin:0;height:76px;background:#0B0D12;color:#E5E7EB;font-family:sans-serif;display:flex;align-items:center;padding:0 16px;">
<span>Cairn Shell</span>
</body></html>`;

const FALLBACK_OVERLAY_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Cairn Overlay</title></head>
<body style="margin:0;background:transparent;"></body></html>`;

function resolveThemeChoice(choice: ThemeChoice): ResolvedTheme {
  if (choice !== "system" && isResolvedTheme(choice)) return choice;
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function resolveHomeUrl(appPath: string): string {
  const explicit = process.env.CAIRN_HOME_URL?.trim();
  if (explicit) return explicit;
  const candidates = [
    resolve(appPath, "..", "..", "package", "cairn", "assets", "home.html"),
    resolve(appPath, "..", "cairn", "assets", "home.html"),
    resolve(dirname(appPath), "..", "cairn", "assets", "home.html"),
    "/opt/cairn/assets/home.html",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href;
    }
  }
  return "about:blank";
}

function registerInternalUiProtocol(uiDir: string): void {
  const uiSession = session.fromPartition(UI_PARTITION);
  uiSession.protocol.handle("cairn-ui", async (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (parsed.hostname !== "shell") {
      return new Response("Not Found", { status: 404 });
    }

    const rawPath = parsed.pathname.replace(/^\/+/, "");
    if (!rawPath || rawPath.includes("..") || rawPath.includes("\\")) {
      return new Response("Forbidden", { status: 403 });
    }

    const resolvedRoot = resolve(uiDir);
    const targetFile = resolve(resolvedRoot, rawPath);
    if (!targetFile.startsWith(`${resolvedRoot}${sep}`)) {
      return new Response("Forbidden", { status: 403 });
    }

    if (existsSync(targetFile)) {
      const content = await readFile(targetFile);
      const mime = MIME_TYPES[extname(targetFile).toLowerCase()] ?? "application/octet-stream";
      return new Response(content, {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Content-Security-Policy": INTERNAL_UI_CSP,
        },
      });
    }

    // Minimal inline fallback when UI assets have not been built into dist/ui yet.
    if (rawPath === "topbar.html") {
      return new Response(FALLBACK_TOPBAR_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": INTERNAL_UI_CSP,
        },
      });
    }
    if (rawPath === "overlay.html") {
      return new Response(FALLBACK_OVERLAY_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": INTERNAL_UI_CSP,
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  });
}

function launchSystemChromeFallback(url: string): void {
  const cleanUrl = url && /^https?:/i.test(url) ? url : "about:blank";
  const cairnBin = existsSync("/usr/bin/cairn") ? "/usr/bin/cairn" : "cairn";
  try {
    const child = spawn(cairnBin, ["open", "--engine=chrome", cleanUrl], {
      env: { ...process.env, CAIRN_SHELL: "chrome" },
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      execFile("xdg-open", [cleanUrl], () => {});
    });
    child.unref();
  } catch {
    execFile("xdg-open", [cleanUrl], () => {});
  }
}

function assertInternalUiSender(event: Electron.IpcMainInvokeEvent): void {
  const url = event.senderFrame?.url ?? "";
  if (!url.startsWith("cairn-ui://shell/")) {
    throw new Error(`Unauthorized IPC sender: ${url || "<unknown>"}`);
  }
}

app.setName("Cairn");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "cairn-ui",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
    },
  },
]);

const cleanUserAgent = sanitizeUserAgent(app.userAgentFallback, process.versions.chrome);
app.userAgentFallback = cleanUserAgent;

let controlServer: ControlServer | null = null;
let persistence: ShellPersistence | null = null;

async function bootstrap(): Promise<void> {
  await app.whenReady();

  session.defaultSession.setUserAgent(cleanUserAgent);

  const appPath = app.getAppPath();
  const uiDir = join(appPath, "ui");
  const preloadPath = join(appPath, "preload-ui.cjs");
  const homeUrl = resolveHomeUrl(appPath);
  const stateDir = resolveStateDir();

  registerInternalUiProtocol(uiDir);

  persistence = new ShellPersistence(stateDir);
  const envTheme = process.env.CAIRN_THEME?.trim();
  let themeChoice: ThemeChoice = isThemeChoice(envTheme)
    ? envTheme
    : readStoredThemeChoice(stateDir);
  let resolvedTheme: ResolvedTheme = resolveThemeChoice(themeChoice);

  let windowManager!: WindowManager;
  let tabManager!: TabViewManager;

  const getShellState = (): ShellState => ({
    version: SHELL_VERSION,
    chromeVersion: process.versions.chrome,
    electronVersion: process.versions.electron,
    theme: themeChoice,
    resolvedTheme,
    activeSpaceId: tabManager.getActiveSpaceId(),
    activeTabId: tabManager.getActiveTabId(),
    activeOverlay: tabManager.getActiveOverlay(),
    overlayAnchor: tabManager.getOverlayAnchor(),
    windowMaximized: windowManager.isPrimaryMaximized(),
    fullscreen: windowManager.isPrimaryFullscreen(),
    canReopenClosedTab: persistence?.canReopenClosedTab() ?? false,
    spaces: tabManager.getSpacesSummary(),
    tabs: tabManager.getTabsSummary(),
    downloads: downloads.list(),
    bookmarks: persistence?.getBookmarks() ?? [],
    findState: tabManager.getFindState(),
  });

  const emitState = () => {
    windowManager.broadcastState(getShellState());
  };

  const emitEvent = (event: string, data: unknown) => {
    controlServer?.emitEvent(event, data);
  };

  const downloads = new DownloadsManager({
    stateDir,
    opener: {
      openPath: (targetPath) => shell.openPath(targetPath),
      showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
    },
    onChange: emitState,
  });

  windowManager = new WindowManager({
    preloadPath,
    appPath,
    getInitialTheme: () => resolvedTheme,
    getState: getShellState,
    onWindowClosed: (windowId) => tabManager.handleWindowClosed(windowId),
    onWindowStateChanged: emitState,
    onUiKeyEvent: (input, event, wc) => tabManager.handleKeyboardShortcut(input, event, wc),
  });

  tabManager = new TabViewManager({
    windowManager,
    persistence,
    downloads,
    getHomeUrl: () => homeUrl,
    getUserAgent: () => cleanUserAgent,
    emitState,
    emitEvent,
  });

  const applyTheme = async (
    nextChoice: ThemeChoice,
    nextResolved: ResolvedTheme,
    byUser: boolean,
  ): Promise<{ applied: true; elapsedMs: number }> => {
    const start = performance.now();
    themeChoice = nextChoice;
    resolvedTheme = nextResolved;
    windowManager.applyTheme(resolvedTheme);
    if (byUser) {
      await writeStoredThemeChoice(stateDir, themeChoice).catch(() => {});
      emitEvent("themeChangedByUser", { theme: themeChoice, resolved: resolvedTheme });
    }
    emitState();
    return { applied: true, elapsedMs: Math.round((performance.now() - start) * 100) / 100 };
  };

  nativeTheme.on("updated", () => {
    if (themeChoice === "system") {
      void applyTheme("system", resolveThemeChoice("system"), false);
    }
  });

  const handleUi = <T>(
    channel: string,
    fn: (args: Record<string, unknown>) => Promise<T> | T,
  ) => {
    ipcMain.handle(channel, async (event, args: Record<string, unknown> = {}) => {
      assertInternalUiSender(event);
      return await fn(args ?? {});
    });
  };

  handleUi("cairn:getState", () => getShellState());
  handleUi("cairn:newTab", (args) => {
    const tab = tabManager.newTabFromUi(
      typeof args.url === "string" ? args.url : undefined,
      typeof args.spaceId === "string" ? args.spaceId : undefined,
    );
    return { tabId: tab.tabId };
  });
  handleUi("cairn:newWindow", (args) => {
    const tab = tabManager.newWindowFromUi(typeof args.url === "string" ? args.url : undefined);
    return { tabId: tab.tabId, windowId: tab.windowId };
  });
  handleUi("cairn:newIsolatedSpace", () => {
    const space = tabManager.newIsolatedSpace();
    return { spaceId: space.spaceId };
  });
  handleUi("cairn:closeTab", (args) =>
    tabManager.closeTab({ tabId: String(args.tabId ?? "") }, true),
  );
  handleUi("cairn:activateTab", (args) =>
    tabManager.activateTab({ tabId: String(args.tabId ?? "") }, true),
  );
  handleUi("cairn:reopenClosedTab", () => tabManager.reopenClosedTab());
  handleUi("cairn:setSpace", (args) => tabManager.setSpace(String(args.spaceId ?? "")));
  handleUi("cairn:toggleMute", (args) => tabManager.toggleMute(String(args.tabId ?? "")));

  handleUi("cairn:navigate", (args) => {
    tabManager.navigate(String(args.input ?? ""));
    return true;
  });
  handleUi("cairn:goBack", () => tabManager.goBack());
  handleUi("cairn:goForward", () => tabManager.goForward());
  handleUi("cairn:reload", () => tabManager.reload());
  handleUi("cairn:stop", () => tabManager.stop());
  handleUi("cairn:openHome", (args) =>
    tabManager.openHome(typeof args.view === "string" ? args.view : undefined),
  );

  handleUi("cairn:openOverlay", (args) => {
    tabManager.openOverlay(
      (args.kind as OverlayKind) ?? "none",
      args.anchor as OverlayAnchor | undefined,
    );
    return true;
  });
  handleUi("cairn:closeOverlay", () => {
    tabManager.closeOverlay();
    return true;
  });
  handleUi("cairn:setTheme", async (args) => {
    const choice = isThemeChoice(args.theme) ? args.theme : "system";
    return await applyTheme(choice, resolveThemeChoice(choice), true);
  });
  handleUi("cairn:setZoom", (args) => tabManager.setZoom((args.action as ZoomAction) ?? "reset"));
  handleUi("cairn:toggleFullscreen", () => windowManager.toggleFullscreen());
  handleUi("cairn:findInPage", (args) => {
    tabManager.findInPage(String(args.text ?? ""), args.opts as FindOptions | undefined);
    return true;
  });
  handleUi("cairn:stopFindInPage", () => {
    tabManager.stopFindInPage();
    return true;
  });
  handleUi("cairn:printPage", () => tabManager.printPage());
  handleUi("cairn:openDevTools", () => tabManager.openDevTools());
  handleUi("cairn:toggleHandOff", () => tabManager.toggleHandOffFromUi());
  handleUi("cairn:openInSystemChrome", (args) => {
    const targetUrl =
      (typeof args.url === "string" && args.url.trim()) ||
      tabManager.getActiveTab()?.url ||
      homeUrl;
    emitEvent("openInSystemChrome", { url: targetUrl });
    if (!controlServer?.hasConnectedClients()) {
      launchSystemChromeFallback(targetUrl);
    }
    return true;
  });

  handleUi("cairn:toggleBookmark", async () => {
    const tab = tabManager.getActiveTab();
    if (!tab || !persistence) return { bookmarked: false, bookmarks: [] };
    const result = await persistence.toggleBookmark(tab.url, tab.title);
    emitState();
    return result;
  });
  handleUi("cairn:getBookmarks", () => persistence?.getBookmarks() ?? []);
  handleUi("cairn:removeBookmark", async (args) => {
    if (!persistence) return [];
    const list = await persistence.removeBookmark(String(args.url ?? ""));
    emitState();
    return list;
  });
  handleUi("cairn:getHistory", (args) =>
    persistence?.getHistory(typeof args.query === "string" ? args.query : undefined) ?? [],
  );
  handleUi("cairn:clearHistory", async () => {
    await persistence?.clearHistory();
    emitState();
    return true;
  });
  handleUi("cairn:getDownloads", () => downloads.list());
  handleUi("cairn:openDownload", (args) => downloads.openDownload(String(args.id ?? "")));
  handleUi("cairn:showDownloadInFolder", (args) =>
    downloads.showDownloadInFolder(String(args.id ?? "")),
  );
  handleUi("cairn:windowAction", (args) => {
    windowManager.windowAction((args.action as WindowAction) ?? "minimize");
    return true;
  });

  windowManager.createWindow();

  const sockPath = process.env.CAIRN_SHELL_SOCK?.trim();
  if (sockPath) {
    controlServer = new ControlServer(sockPath, {
      ping: () => ({
        ok: true,
        pid: process.pid,
        electronVersion: process.versions.electron,
        chromeVersion: process.versions.chrome,
        protocolVersion: 1,
      }),
      getState: () => getShellState(),
      createTab: (params: CreateTabParams) => tabManager.createTabFromRpc(params),
      bindTarget: (params: BindTargetParams) => {
        if (!params.tabId || !params.targetId) {
          throw new ControlRpcError("INVALID_PARAMS", "bindTarget requires tabId and targetId");
        }
        return tabManager.bindTarget(params);
      },
      closeTab: (params: CloseTabParams) => tabManager.closeTab(params, false),
      activateTab: (params: ActivateTabParams) => tabManager.activateTab(params, false),
      focusWindow: (params: FocusWindowParams) => ({
        focused: windowManager.focusWindow(params),
      }),
      newWindow: (params: NewWindowParams) => tabManager.newWindowFromRpc(params),
      setTheme: async (params: SetThemeParams) => {
        const choice = isThemeChoice(params.theme) ? params.theme : "system";
        const resolved = isResolvedTheme(params.resolved)
          ? params.resolved
          : resolveThemeChoice(choice);
        return await applyTheme(choice, resolved, false);
      },
      setSpaceState: (params: SetSpaceStateParams) => tabManager.setSpaceState(params),
      setHandOff: (params: SetHandOffParams) => tabManager.setHandOff(params),
      closeSpace: (params: CloseSpaceParams) => tabManager.closeSpace(params),
      openOverlay: (params: OpenOverlayParams) => {
        tabManager.openOverlay(params.kind ?? "none", params.anchor);
        return { ok: true };
      },
    });
    await controlServer.start();
  } else {
    // Manual standalone launch without LinuxHost: open the Cairn home tab immediately.
    tabManager.newTabFromUi(homeUrl, "default");
  }
}

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  void controlServer?.close();
  void persistence?.flush();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void controlServer?.close().finally(() => {
      app.quit();
    });
  });
}

void bootstrap().catch((err) => {
  console.error("[cairn-shell] fatal bootstrap error:", err);
  process.exitCode = 1;
  app.quit();
});
