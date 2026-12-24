import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import * as electron from "electron";
import { app, ipcMain, nativeTheme, protocol, session, shell } from "electron";
import {
  classifyTrustedChromeSpawnError,
  detectAuthHandoffRequirement,
  GOOGLE_SIGNIN_FALLBACK_URL,
  isTrustedGoogleRouteUrl,
  launchTrustedChromeSpace,
  resolveExternalAuthUrl,
  type LaunchSystemBrowserResult,
} from "./auth-handoff.js";
import { CockpitBridge } from "./cockpit-bridge.js";
import { ControlRpcError, ControlServer } from "./control-server.js";
import { DownloadsManager } from "./downloads-bridge.js";
import { readStoredThemeChoice, resolveStateDir, ShellPersistence, writeStoredThemeChoice } from "./persistence.js";
import { installSessionSecurity, isInternalUiNavigationAllowed, sanitizeOriginForLog, shouldEnableProcessPerSite } from "./security.js";
import { TabViewManager } from "./tab-views.js";
import { KeepAliveStateMachine, resolveKeepAlivePolicy, ShellTrayController, type NativeImageLike, type TrayLike, type TrayMenuItemTemplate } from "./tray.js";
import * as T from "./types.js";
import * as windowManagerModule from "./window-manager.js";
import { UI_PARTITION, WindowManager } from "./window-manager.js";

const SHELL_VERSION = process.env.CAIRN_VERSION?.trim() || "3.2.0";
const QUIT_FLUSH_CAP_MS = 500;
const COCKPIT_FRAME_URL = "cairn-ui://shell/cockpit.html";
const INTERNAL_UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json; charset=utf-8",
};
const FALLBACK_HTML: Record<string, string> = {
  "topbar.html": `<!doctype html><html><head><meta charset="utf-8"><title>Cairn Shell</title></head><body style="margin:0;height:86px;background:#0B0D12;color:#E5E7EB;font-family:sans-serif;display:flex;align-items:center;padding:0 16px;"><span>Cairn Shell</span></body></html>`,
  "overlay.html": `<!doctype html><html><head><meta charset="utf-8"><title>Cairn Overlay</title></head><body style="margin:0;background:transparent;"></body></html>`,
  "cockpit.html": `<!doctype html><html><head><meta charset="utf-8"><title>Cairn AI Cockpit</title></head><body style="margin:0;background:#0B0D12;color:#E5E7EB;font-family:sans-serif;padding:16px;"><span>AI Cockpit</span></body></html>`,
};

const resolveThemeChoice = (c: T.ThemeChoice): T.ResolvedTheme =>
  T.resolveThemeChoice(c, nativeTheme.shouldUseDarkColors);

function resolveHomeUrl(appPath: string): string {
  const explicit = process.env.CAIRN_HOME_URL?.trim();
  if (explicit) return explicit;
  const hit = [
    resolve(appPath, "..", "..", "package", "cairn", "assets", "home.html"),
    resolve(appPath, "..", "cairn", "assets", "home.html"),
    resolve(dirname(appPath), "..", "cairn", "assets", "home.html"),
    "/opt/cairn/lib/out/assets/home.html",
  ].find((p) => existsSync(p));
  return hit ? pathToFileURL(hit).href : "about:blank";
}

export function resolveStudioUrl(appPath: string): string {
  const explicit = process.env.CAIRN_STUDIO_URL?.trim();
  if (explicit) return explicit;
  const hit = [
    resolve(appPath, "studio", "3d-studio.html"),
    resolve(appPath, "dist", "studio", "3d-studio.html"),
    resolve(appPath, "..", "cairn-shell", "dist", "studio", "3d-studio.html"),
    "/opt/cairn/shell/app/studio/3d-studio.html",
  ].find((p) => existsSync(p));
  return hit ? pathToFileURL(hit).href : "about:blank";
}

function registerInternalUiProtocol(uiDir: string): void {
  const resolvedRoot = resolve(uiDir);
  let realRoot: string | null = null;
  const getRealRoot = () => {
    if (realRoot !== null) return realRoot;
    if (!existsSync(resolvedRoot)) return null;
    try {
      realRoot = realpathSync(resolvedRoot);
    } catch {
      return null;
    }
    return realRoot;
  };
  const cache = new Map<string, { buf: Uint8Array; mime: string }>();
  const hdr = (mime: string) => ({ "Content-Type": mime, "Content-Security-Policy": INTERNAL_UI_CSP });
  session.fromPartition(UI_PARTITION).protocol.handle("cairn-ui", async (request) => {
    let parsed: URL;
    try { parsed = new URL(request.url); } catch { return new Response("Bad Request", { status: 400 }); }
    if (parsed.protocol !== "cairn-ui:" || parsed.hostname !== "shell") return new Response("Not Found", { status: 404 });
    const rawPath = parsed.pathname.replace(/^\/+/, "");
    if (!rawPath || rawPath.includes("..") || rawPath.includes("\\") || rawPath.includes("/") || !isInternalUiNavigationAllowed(parsed.href)) {
      return new Response("Forbidden", { status: 403 });
    }
    const targetFile = resolve(resolvedRoot, rawPath);
    if (!targetFile.startsWith(`${resolvedRoot}${sep}`)) return new Response("Forbidden", { status: 403 });
    const cached = cache.get(rawPath);
    if (cached) return new Response(cached.buf as BodyInit, { status: 200, headers: hdr(cached.mime) });
    if (existsSync(targetFile)) {
      const rootReal = getRealRoot();
      let isFile = false;
      let realTarget = targetFile;
      try {
        isFile = statSync(targetFile).isFile();
        realTarget = realpathSync(targetFile);
      } catch {
        isFile = false;
      }
      if (!isFile || !rootReal || !realTarget.startsWith(`${rootReal}${sep}`)) {
        return new Response("Forbidden", { status: 403 });
      }
      let buf: Uint8Array;
      try {
        buf = new Uint8Array(await readFile(realTarget));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return code === "EACCES" || code === "EPERM"
          ? new Response("Forbidden", { status: 403 })
          : new Response("Not found", { status: 404 });
      }
      const mime = MIME_TYPES[extname(realTarget).toLowerCase()] ?? "application/octet-stream";
      cache.set(rawPath, { buf, mime });
      return new Response(buf as BodyInit, { status: 200, headers: hdr(mime) });
    }
    if (Object.hasOwn(FALLBACK_HTML, rawPath)) return new Response(FALLBACK_HTML[rawPath], { status: 200, headers: hdr("text/html; charset=utf-8") });
    return new Response("Not Found", { status: 404 });
  });
}

function launchSystemChromeFallback(url: string, allowXdgOpen = true): void {
  const cleanUrl = /^https?:/i.test(url) ? url : "about:blank";
  const cairnBin = existsSync("/usr/bin/cairn") ? "/usr/bin/cairn" : "cairn";
  const fallbackOpener = process.platform === "darwin" ? "open" : "xdg-open";
  const fallbackXdg = () => {
    if (allowXdgOpen) execFile(fallbackOpener, [cleanUrl], () => {});
  };
  try {
    const child = spawn(cairnBin, ["open", "--engine=chrome", cleanUrl], { env: { ...process.env, CAIRN_SHELL: "chrome" }, detached: true, stdio: "ignore" });
    child.on("error", fallbackXdg);
    child.unref();
  } catch { fallbackXdg(); }
}

app.setName("Cairn");
if (shouldEnableProcessPerSite(process.env)) app.commandLine?.appendSwitch?.("process-per-site");
protocol.registerSchemesAsPrivileged([{ scheme: "cairn-ui", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false } }]);
const cleanUserAgent = T.sanitizeUserAgent(app.userAgentFallback, process.versions.chrome ?? "");
const resolveCleanAcceptLanguages = (): string => {
  const appWithLocale = app as { getLocale?: () => string };
  const locale = typeof appWithLocale.getLocale === "function" ? appWithLocale.getLocale() : "";
  return T.resolveAcceptLanguages(locale || process.env.LANG);
};
app.userAgentFallback = cleanUserAgent;

let controlServer: ControlServer | null = null;
let persistence: ShellPersistence | null = null;
let activeTabManager: TabViewManager | null = null;
let activeCockpitBridge: CockpitBridge | null = null;
let trayController: ShellTrayController | null = null;
let keepAliveState: KeepAliveStateMachine | null = null;
let pendingThemeWrite: Promise<void> = Promise.resolve();
let isQuitting = false;
let closingNotified = false;
let signalShutdown = false;
let pendingCloseFlush: Promise<void> | null = null;

function notifyHostUserClosing(reason: string): void {
  if (closingNotified || signalShutdown || !controlServer?.hasConnectedClients()) return;
  closingNotified = true;
  pendingCloseFlush = controlServer.emitEventAndFlush("shellClosingByUser", { reason }, 4);
}

async function bootstrap(): Promise<void> {
  await app.whenReady();
  app.on("certificate-error", (event, _wc, url, error, _cert, callback) => {
    event.preventDefault();
    console.error("[cairn-shell] rejected TLS certificate:", error, sanitizeOriginForLog(url));
    callback(false);
  });
  const cleanAcceptLanguages = resolveCleanAcceptLanguages();
  if (session.defaultSession) {
    session.defaultSession.setUserAgent(cleanUserAgent, cleanAcceptLanguages);
    installSessionSecurity(session.defaultSession);
  }
  installSessionSecurity(session.fromPartition(UI_PARTITION), { isInternalUi: true });
  const uiSession = session.fromPartition(UI_PARTITION);
  const appPath = app.getAppPath();
  const homeUrl = resolveHomeUrl(appPath);
  const studioUrl = resolveStudioUrl(appPath);
  const stateDir = resolveStateDir();
  registerInternalUiProtocol(join(appPath, "ui"));

  const store = new ShellPersistence(stateDir);
  persistence = store;
  const cockpitBridge = new CockpitBridge({ env: process.env });
  activeCockpitBridge = cockpitBridge;
  let themeChoice: T.ThemeChoice = T.resolveInitialThemeChoice(process.env.CAIRN_THEME, readStoredThemeChoice(stateDir));
  let resolvedTheme: T.ResolvedTheme = resolveThemeChoice(themeChoice);
  let windowManager!: WindowManager;
  let tabManager!: TabViewManager;

  const getShellState = (windowId?: number): T.ShellState => {
    const winId = windowId ?? windowManager.getActiveWindowId() ?? undefined;
    return {
      version: SHELL_VERSION, chromeVersion: process.versions.chrome ?? "", electronVersion: process.versions.electron ?? "",
      theme: themeChoice, resolvedTheme, windowId: winId,
      activeSpaceId: tabManager.getActiveSpaceId(winId), activeTabId: tabManager.getActiveTabId(winId),
      activeOverlay: tabManager.getActiveOverlay(winId), overlayAnchor: tabManager.getOverlayAnchor(winId),
      windowMaximized: windowManager.isWindowMaximized(winId), fullscreen: windowManager.isWindowFullscreen(winId),
      cockpitOpen: windowManager.isCockpitOpen(winId),
      canReopenClosedTab: store.canReopenClosedTab(),
      trustedGoogleAutoRoute: Boolean(store.getTrustedGoogleAutoRoute?.()),
      spaces: tabManager.getSpacesSummary(), tabs: tabManager.getTabsSummary(winId),
      downloads: downloads.list(), bookmarks: store.getBookmarks(), findState: tabManager.getFindState(winId),
    };
  };

  let stateDirty = false;
  const emitState = () => { if (!stateDirty) { stateDirty = true; queueMicrotask(() => { stateDirty = false; windowManager.broadcastState((winId) => getShellState(winId)); }); } };
  const emitEvent = (event: string, data: unknown) => controlServer?.emitEvent(event, data);
  const downloads = new DownloadsManager({ stateDir, opener: { openPath: (p) => shell.openPath(p), showItemInFolder: (p) => shell.showItemInFolder(p) }, onChange: emitState });

  const sockPath = process.env.CAIRN_SHELL_SOCK?.trim();
  const bootUrl = T.parseBootUrl(process.env.CAIRN_BOOT_URL);
  const sessionRestoreEnabled = process.env.CAIRN_SESSION_RESTORE !== "0" && !sockPath && !bootUrl;
  const keepAlivePolicy = resolveKeepAlivePolicy(process.env, { hasControlSocket: Boolean(sockPath) });
  const keepAlive = new KeepAliveStateMachine(keepAlivePolicy.enabled);
  keepAliveState = keepAlive;

  windowManager = new WindowManager({
    preloadPath: join(appPath, "preload-ui.cjs"), appPath, getInitialTheme: () => resolvedTheme, getState: getShellState,
    onWindowClosed: (id) => {
      cockpitBridge.abortWindow(id);
      tabManager.handleWindowClosed(id);
    },
    onWindowClosing: (_id, remainingBeforeClose) => {
      if (remainingBeforeClose <= 1) {
        const savePromise = keepAlive.isKeepingAlive()
          ? tabManager.saveSessionNow()
          : tabManager.beginQuitAndSaveSession();
        void savePromise.catch(() => {});
      }
    },
    onWindowStateChanged: emitState,
    onWindowBoundsChanged: () => tabManager.scheduleSessionSave(),
    onWindowFocused: (id) => {
      keepAlive.onWindowOpened();
      tabManager.handleWindowFocused(id);
    },
    onUiKeyEvent: (input, ev, wc) => tabManager.handleKeyboardShortcut(input, ev, wc),
  });
  tabManager = new TabViewManager({
    windowManager, persistence: store, downloads, getHomeUrl: () => homeUrl, getStudioUrl: () => studioUrl,
    getUserAgent: () => cleanUserAgent, getAcceptLanguages: () => cleanAcceptLanguages,
    emitState, emitEvent, sessionPersistenceEnabled: sessionRestoreEnabled,
  });
  activeTabManager = tabManager;

  const showOrReopenWindow = () => {
    if (windowManager.getWindowCount() > 0) {
      windowManager.focusWindow();
    } else {
      tabManager.newWindowFromUi();
    }
    keepAlive.onWindowOpened();
  };
  const openNewWindowFromTray = () => {
    tabManager.newWindowFromUi();
    keepAlive.onWindowOpened();
  };
  const hasDockReopen = process.platform === "darwin";
  if (keepAlivePolicy.enabled) {
    const electronMod = electron as unknown as {
      Tray?: new (image: NativeImageLike) => TrayLike;
      Menu?: { buildFromTemplate: (t: TrayMenuItemTemplate[]) => unknown };
      nativeImage?: { createFromPath: (p: string) => NativeImageLike };
    };
    const resolveIcon = (windowManagerModule as { resolveWindowIconPath?: (p: string) => string | undefined }).resolveWindowIconPath;
    const iconPath = resolveIcon?.(appPath);
    if (electronMod.Tray && electronMod.Menu && electronMod.nativeImage) {
      try {
        trayController = new ShellTrayController({
          Tray: electronMod.Tray,
          Menu: electronMod.Menu,
          nativeImage: electronMod.nativeImage,
          iconPath,
          stateMachine: keepAlive,
          hasDockReopen,
          onShowOrReopen: showOrReopenWindow,
          onNewWindow: openNewWindowFromTray,
          onQuit: () => app.quit(),
        });
        if (!trayController.isActive()) trayController = null;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(`[cairn-shell] tray disabled: failed to initialize tray (${detail})`);
        trayController = null;
      }
    }
    // Only the Dock can reopen a hidden shell when no tray is available.
    if (!trayController && !hasDockReopen) keepAlive.disable();
  }

  const applyTheme = (nextChoice: T.ThemeChoice, nextResolved: T.ResolvedTheme, byUser: boolean) => {
    const start = performance.now();
    themeChoice = nextChoice; resolvedTheme = nextResolved;
    windowManager.applyTheme(resolvedTheme);
    emitState();
    if (byUser) {
      emitEvent("themeChangedByUser", { theme: themeChoice, resolved: resolvedTheme });
      pendingThemeWrite = writeStoredThemeChoice(stateDir, themeChoice).catch(() => {});
    }
    return { applied: true as const, elapsedMs: Math.round((performance.now() - start) * 100) / 100 };
  };
  nativeTheme.on("updated", () => { if (themeChoice === "system") applyTheme("system", resolveThemeChoice("system"), false); });

  const isSenderWindowAlive = (sender: Electron.WebContents | undefined, winId: number | undefined): boolean => {
    if (sender && typeof sender.isDestroyed === "function" && sender.isDestroyed()) return false;
    if (winId === undefined) return false;
    const wmAny = windowManager as unknown as { getWindow?: (id: number) => unknown };
    if (typeof wmAny.getWindow === "function" && !wmAny.getWindow(winId)) return false;
    if (sender && windowManager.getWindowIdForWebContents(sender) !== winId) return false;
    return true;
  };

  const performTrustedChromeHandoff = (
    rawTargetUrl: string,
    tabId: string | undefined,
  ): LaunchSystemBrowserResult => {
    const cleanTarget = resolveExternalAuthUrl(rawTargetUrl);
    const res = launchTrustedChromeSpace(cleanTarget, {
      onError: (err) => {
        if (tabId) {
          tabManager.setAuthHandoffOutcomeForTab(
            tabId,
            cleanTarget,
            classifyTrustedChromeSpawnError(cleanTarget, err),
          );
        }
      },
    });
    if (tabId) tabManager.setAuthHandoffOutcomeForTab(tabId, cleanTarget, res);
    return res;
  };

  const strOpt = (v: unknown) => (typeof v === "string" ? v : undefined);
  const UI_IPC: Record<string, (args: Record<string, unknown>, senderWindowId?: number, sender?: Electron.WebContents) => unknown> = {
    "cairn:getState": (_a, winId) => getShellState(winId),
    "cairn:newTab": (a, winId) => ({ tabId: tabManager.newTabFromUi(strOpt(a.url), strOpt(a.spaceId), winId).tabId }),
    "cairn:newWindow": (a) => {
      const t = tabManager.newWindowFromUi(strOpt(a.url));
      keepAlive.onWindowOpened();
      return { tabId: t.tabId, windowId: t.windowId };
    },
    "cairn:newIsolatedSpace": (_a, winId) => ({ spaceId: tabManager.newIsolatedSpace(winId).spaceId }),
    "cairn:closeTab": (a) => tabManager.closeTab({ tabId: String(a.tabId ?? "") }, true),
    "cairn:activateTab": (a) => tabManager.activateTab({ tabId: String(a.tabId ?? "") }, true),
    "cairn:reopenClosedTab": (_a, winId) => tabManager.reopenClosedTab(winId),
    "cairn:setSpace": (a, winId) => tabManager.setSpace(String(a.spaceId ?? ""), winId),
    "cairn:toggleMute": (a) => tabManager.toggleMute(String(a.tabId ?? "")),
    "cairn:navigate": (a, winId) => { tabManager.navigate(String(a.input ?? ""), winId); return true; },
    "cairn:goBack": (_a, winId) => tabManager.goBack(winId), "cairn:goForward": (_a, winId) => tabManager.goForward(winId),
    "cairn:reload": (_a, winId) => tabManager.reload(winId), "cairn:stop": (_a, winId) => tabManager.stop(winId),
    "cairn:openHome": (a, winId) => tabManager.openHome(strOpt(a.view), winId),
    "cairn:openOverlay": (a, winId) => { tabManager.openOverlay((a.kind as T.OverlayKind) ?? "none", a.anchor as T.OverlayAnchor | undefined, winId); return true; },
    "cairn:closeOverlay": (_a, winId) => { tabManager.closeOverlay(winId); return true; },
    "cairn:setTheme": (a, winId, sender) => {
      if (!isSenderWindowAlive(sender, winId)) {
        return { applied: false as const, elapsedMs: 0 };
      }
      const c = T.isThemeChoice(a.theme) ? a.theme : "system";
      return applyTheme(c, resolveThemeChoice(c), true);
    },
    "cairn:setZoom": (a, winId) => tabManager.setZoom((a.action as T.ZoomAction) ?? "reset", winId),
    "cairn:toggleFullscreen": (_a, winId) => windowManager.toggleFullscreen(winId),
    "cairn:findInPage": (a, winId) => { tabManager.findInPage(String(a.text ?? ""), a.opts as T.FindOptions | undefined, winId); return true; },
    "cairn:stopFindInPage": (_a, winId) => { tabManager.stopFindInPage(winId); return true; },
    "cairn:printPage": (_a, winId) => tabManager.printPage(winId), "cairn:openDevTools": (_a, winId) => tabManager.openDevTools(winId),
    "cairn:toggleHandOff": (_a, winId) => tabManager.toggleHandOffFromUi(winId),
    "cairn:controlTask": (a) => tabManager.controlTask(a as unknown as T.ShellControlTaskParams),
    "cairn:dismissAuthHandoff": (_a, winId) => tabManager.dismissAuthHandoff(winId),
    "cairn:set-trusted-google-auto-route": async (a, winId) => {
      const current = Boolean(store.getTrustedGoogleAutoRoute?.());
      const next = typeof a.enabled === "boolean" ? a.enabled : !current;
      await store.setTrustedGoogleAutoRoute?.(next);
      if (next && store.getTrustedGoogleAutoRoute?.()) {
        const activeTab = tabManager.getActiveTab(winId);
        if (
          activeTab?.url &&
          activeTab.authHandoff?.mode !== "routed" &&
          (detectAuthHandoffRequirement(activeTab.url) !== null ||
            isTrustedGoogleRouteUrl(activeTab.url))
        ) {
          const targetUrl =
            activeTab.authHandoff?.handoffUrl &&
            activeTab.authHandoff.handoffUrl !== GOOGLE_SIGNIN_FALLBACK_URL &&
            detectAuthHandoffRequirement(activeTab.url) !== null
              ? activeTab.authHandoff.handoffUrl
              : activeTab.url;
          performTrustedChromeHandoff(targetUrl, activeTab.tabId);
        }
      }
      emitState();
      return { trustedGoogleAutoRoute: next };
    },
    "cairn:auth-handoff-open": (a, winId) => {
      const activeTab = tabManager.getActiveTab(winId);
      const rawUrl = (typeof a.url === "string" && a.url.trim())
        || activeTab?.authHandoff?.handoffUrl
        || activeTab?.url
        || homeUrl;
      return performTrustedChromeHandoff(rawUrl, activeTab?.tabId);
    },
    "cairn:openInSystemChrome": (a, winId) => {
      const activeTab = tabManager.getActiveTab(winId);
      const rawUrl = (typeof a.url === "string" && a.url.trim()) || activeTab?.url || homeUrl;
      const requestedMode = a.mode === "system-browser" || a.mode === "cairn-chrome" ? a.mode : undefined;
      const detectedHint = detectAuthHandoffRequirement(rawUrl);
      const isSystemBrowserHandoff =
        requestedMode === "system-browser" ||
        detectedHint !== null ||
        isTrustedGoogleRouteUrl(rawUrl.trim());
      if (isSystemBrowserHandoff) {
        const explicitTabId = typeof a.tabId === "string" && a.tabId.trim() ? a.tabId.trim() : undefined;
        const matchesActiveTab = Boolean(
          activeTab &&
            (rawUrl === activeTab.url ||
              rawUrl === activeTab.authHandoff?.blockedUrl ||
              rawUrl === activeTab.authHandoff?.handoffUrl),
        );
        const targetTabId = explicitTabId ?? (matchesActiveTab ? activeTab?.tabId : undefined);
        return performTrustedChromeHandoff(rawUrl, targetTabId).launched;
      }
      emitEvent("openInSystemChrome", { url: rawUrl });
      if (!controlServer?.hasConnectedClients()) launchSystemChromeFallback(rawUrl);
      return true;
    },
    "cairn:toggleBookmark": async (_a, winId) => {
      const tab = tabManager.getActiveTab(winId);
      if (!tab) return { bookmarked: false, bookmarks: [] };
      const res = await store.toggleBookmark(tab.url, tab.title);
      emitState();
      return res;
    },
    "cairn:getBookmarks": () => store.getBookmarks(),
    "cairn:removeBookmark": async (a) => { const list = await store.removeBookmark(String(a.url ?? "")); emitState(); return list; },
    "cairn:getHistory": (a) => store.getHistory(strOpt(a.query)),
    "cairn:clearHistory": async () => { await store.clearHistory(); emitState(); return true; },
    "cairn:getDownloads": () => downloads.list(),
    "cairn:openDownload": (a) => downloads.openDownload(String(a.id ?? "")),
    "cairn:showDownloadInFolder": (a) => downloads.showDownloadInFolder(String(a.id ?? "")),
    "cairn:windowAction": (a, winId) => { windowManager.windowAction((a.action as T.WindowAction) ?? "minimize", winId); return true; },
    "cairn:toggleCockpit": (a, winId) => windowManager.toggleCockpit(winId, typeof a.open === "boolean" ? a.open : undefined),
    "cairn:cockpitStatus": () => cockpitBridge.getStatus(),
    "cairn:cockpitQuery": async (a, winId, sender) => {
      if (!isSenderWindowAlive(sender, winId)) {
        return { ok: false, mode: cockpitBridge.getStatus().mode, reply: "Window closed.", error: "ABORTED" };
      }
      const activeTab = tabManager.getActiveTab(winId);
      const tabs = tabManager.getTabsSummary(winId).filter((t) => t.windowId === winId);
      const spaces = tabManager.getSpacesSummary();
      const activeSpace = spaces.find((s) => s.spaceId === tabManager.getActiveSpaceId(winId)) ?? spaces[0];
      const res = await cockpitBridge.query(
        { prompt: typeof a.prompt === "string" ? a.prompt : "", windowId: winId },
        {
          windowId: winId,
          title: activeTab?.title ?? "",
          url: activeTab?.url ?? "",
          tabCount: tabs.length,
          spaceCount: spaces.length,
          activeSpaceName: activeSpace?.name,
          activeSpaceStatus: activeSpace?.status,
          resolvedTheme,
          tabs: tabs.map((t) => ({ title: t.title, url: t.url, active: t.active })),
          spaces: spaces.map((s) => ({ name: s.name, isolation: s.isolation, status: s.status, tabCount: s.tabCount })),
        },
      );
      if (res.ok && res.action?.type === "setTheme" && T.isThemeChoice(res.action.theme) && isSenderWindowAlive(sender, winId)) {
        applyTheme(res.action.theme, resolveThemeChoice(res.action.theme), true);
      }
      return res;
    },
  };
  for (const [ch, fn] of Object.entries(UI_IPC)) {
    ipcMain.handle(ch, async (event, args: Record<string, unknown> = {}) => {
      const url = event.senderFrame?.url ?? "";
      const frameAllowed = !event.senderFrame || event.senderFrame === event.sender?.mainFrame;
      const senderSession = (event.sender as { session?: unknown } | undefined)?.session;
      const sessionAllowed = senderSession === undefined || senderSession === uiSession;
      if (!frameAllowed || !sessionAllowed || !isInternalUiNavigationAllowed(url)) {
        throw new Error(`Unauthorized IPC sender: ${url || "<unknown>"}`);
      }
      if (ch === "cairn:cockpitQuery" && url !== COCKPIT_FRAME_URL) {
        throw new Error(`Unauthorized IPC sender for ${ch}: ${url || "<unknown>"}`);
      }
      const senderWindowId = windowManager.getWindowIdForWebContents(event.sender);
      return await fn(args ?? {}, senderWindowId, event.sender);
    });
  }

  if (sockPath) {
    controlServer = new ControlServer(sockPath, {
      ping: () => ({ ok: true, pid: process.pid, electronVersion: process.versions.electron ?? "", chromeVersion: process.versions.chrome ?? "", protocolVersion: 1 }),
      getState: () => getShellState(), createTab: (p) => tabManager.createTabFromRpc(p),
      bindTarget: (p) => { if (!p.tabId || !p.targetId) throw new ControlRpcError("INVALID_PARAMS", "bindTarget requires tabId and targetId"); return tabManager.bindTarget(p); },
      closeTab: (p) => tabManager.closeTab(p, false), activateTab: (p) => tabManager.activateTab(p, false),
      focusWindow: (p) => ({ focused: windowManager.focusWindow(p) }), newWindow: (p) => tabManager.newWindowFromRpc(p),
      setTheme: (p) => { const c = T.isThemeChoice(p.theme) ? p.theme : "system"; return applyTheme(c, T.isResolvedTheme(p.resolved) ? p.resolved : resolveThemeChoice(c), false); },
      setSpaceState: (p) => tabManager.setSpaceState(p), setHandOff: (p) => tabManager.setHandOff(p),
      closeSpace: (p) => tabManager.closeSpace(p), openOverlay: (p) => { tabManager.openOverlay(p.kind ?? "none", p.anchor); return { ok: true }; },
      getOverlayCapabilities: () => tabManager.getOverlayCapabilities(),
      setAgentOverlay: (p) => tabManager.setAgentOverlay(p),
      controlTask: (p) => tabManager.controlTask(p),
    });
    await controlServer.start();
  }

  if (bootUrl) {
    const mainWin = windowManager.ensureActiveWindow();
    tabManager.openTab(bootUrl, { windowId: mainWin.windowId });
  } else if (sockPath) {
    windowManager.ensureActiveWindow();
  } else {
    const savedSession = sessionRestoreEnabled ? store.loadSessionSync() : null;
    if (!savedSession || !tabManager.restoreSession(savedSession)) {
      const mainWin = windowManager.ensureActiveWindow();
      tabManager.newTabFromUi(homeUrl, "default", mainWin.windowId);
    }
  }
  keepAlive.onWindowOpened();
  if (hasDockReopen) {
    app.on("activate", () => {
      if (isQuitting || signalShutdown || controlServer || !keepAlive.isKeepingAlive()) return;
      showOrReopenWindow();
    });
  }
}

app.on("window-all-closed", () => {
  if (keepAliveState?.shouldKeepAliveOnAllWindowsClosed()) return;
  notifyHostUserClosing("window-all-closed");
  app.quit();
});
app.on("before-quit", (event) => {
  if (isQuitting) return;
  event.preventDefault(); isQuitting = true;
  keepAliveState?.requestQuit();
  activeCockpitBridge?.abortAll();
  trayController?.destroy();
  trayController = null;
  const sessionFlush = (activeTabManager?.beginQuitAndSaveSession() ?? Promise.resolve()).catch(() => {});
  if (!signalShutdown) notifyHostUserClosing("window-all-closed");
  const flush = (pendingCloseFlush ?? Promise.resolve()).catch(() => {});
  const waitAll = flush.then(() => Promise.allSettled([
    controlServer?.close(),
    sessionFlush.then(() => persistence?.flush()),
    pendingThemeWrite,
  ]));
  const cap = new Promise<void>((resolveCap) => {
    const t = setTimeout(resolveCap, QUIT_FLUSH_CAP_MS);
    t.unref?.();
  });
  void Promise.race([waitAll, cap]).finally(() => {
    const exitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
    app.exit(exitCode);
  });
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    signalShutdown = true;
    keepAliveState?.requestQuit();
    trayController?.destroy();
    trayController = null;
    app.quit();
  });
}
void bootstrap().catch((err) => { console.error("[cairn-shell] fatal bootstrap error:", err); signalShutdown = true; process.exitCode = 1; app.quit(); });
