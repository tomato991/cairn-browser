import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { CockpitQueryResponse, CockpitStatus, FindOptions, OverlayAnchor, OverlayKind, ShellControlTaskParams, ShellState, ThemeChoice, WindowAction, ZoomAction } from "./types.js";

const on = (ch: string, cb: (...args: unknown[]) => void): (() => void) => {
  const fn = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...args);
  ipcRenderer.on(ch, fn);
  return () => ipcRenderer.removeListener(ch, fn);
};
const inv = (ch: string, args?: Record<string, unknown>) => ipcRenderer.invoke(ch, args);

contextBridge.exposeInMainWorld(
  "cairnShell",
  Object.freeze({
    getState: (): Promise<ShellState> => inv("cairn:getState"),
    onState: (cb: (state: ShellState) => void) => on("cairn:state", (s) => cb(s as ShellState)),
    onFocusOmnibox: (cb: () => void) => on("cairn:focusOmnibox", () => cb()),
    newTab: (url?: string, spaceId?: string) => inv("cairn:newTab", { url, spaceId }),
    newWindow: (url?: string) => inv("cairn:newWindow", { url }),
    newIsolatedSpace: () => inv("cairn:newIsolatedSpace"),
    closeTab: (tabId: string) => inv("cairn:closeTab", { tabId }),
    activateTab: (tabId: string) => inv("cairn:activateTab", { tabId }),
    reopenClosedTab: () => inv("cairn:reopenClosedTab"),
    setSpace: (spaceId: string) => inv("cairn:setSpace", { spaceId }),
    toggleMute: (tabId: string) => inv("cairn:toggleMute", { tabId }),
    navigate: (input: string) => inv("cairn:navigate", { input }),
    goBack: () => inv("cairn:goBack"), goForward: () => inv("cairn:goForward"), reload: () => inv("cairn:reload"), stop: () => inv("cairn:stop"),
    openHome: (view?: string) => inv("cairn:openHome", { view }),
    openOverlay: (kind: OverlayKind, anchor?: OverlayAnchor) => inv("cairn:openOverlay", { kind, anchor }),
    closeOverlay: () => inv("cairn:closeOverlay"),
    setTheme: (theme: ThemeChoice) => inv("cairn:setTheme", { theme }),
    setZoom: (action: ZoomAction) => inv("cairn:setZoom", { action }),
    toggleFullscreen: () => inv("cairn:toggleFullscreen"),
    findInPage: (text: string, opts?: FindOptions) => inv("cairn:findInPage", { text, opts }),
    stopFindInPage: () => inv("cairn:stopFindInPage"),
    printPage: () => inv("cairn:printPage"),
    openDevTools: () => inv("cairn:openDevTools"),
    toggleHandOff: () => inv("cairn:toggleHandOff"),
    controlTask: (params: ShellControlTaskParams) => inv("cairn:controlTask", { ...params }),
    dismissAuthHandoff: () => inv("cairn:dismissAuthHandoff"),
    openAuthHandoff: (url?: string) => inv("cairn:auth-handoff-open", { url }),
    setTrustedGoogleAutoRoute: (enabled: boolean) => inv("cairn:set-trusted-google-auto-route", { enabled }),
    openInSystemChrome: (url?: string, opts?: { mode?: "system-browser" | "cairn-chrome" }) =>
      inv("cairn:openInSystemChrome", opts?.mode ? { url, mode: opts.mode } : { url }),
    toggleBookmark: () => inv("cairn:toggleBookmark"),
    getBookmarks: () => inv("cairn:getBookmarks"),
    removeBookmark: (url: string) => inv("cairn:removeBookmark", { url }),
    getHistory: (query?: string) => inv("cairn:getHistory", { query }),
    clearHistory: () => inv("cairn:clearHistory"),
    getDownloads: () => inv("cairn:getDownloads"),
    openDownload: (id: string) => inv("cairn:openDownload", { id }),
    showDownloadInFolder: (id: string) => inv("cairn:showDownloadInFolder", { id }),
    windowAction: (action: WindowAction) => inv("cairn:windowAction", { action }),
    toggleCockpit: (open?: boolean): Promise<boolean> => inv("cairn:toggleCockpit", open !== undefined ? { open } : undefined),
    cockpitStatus: (): Promise<CockpitStatus> => inv("cairn:cockpitStatus"),
    cockpitQuery: (prompt: string): Promise<CockpitQueryResponse> => inv("cairn:cockpitQuery", { prompt }),
  }),
);
