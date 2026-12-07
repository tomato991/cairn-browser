import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  FindOptions,
  OverlayAnchor,
  OverlayKind,
  ShellState,
  ThemeChoice,
  WindowAction,
  ZoomAction,
} from "./types.js";

const cairnShellApi = Object.freeze({
  getState: (): Promise<ShellState> => ipcRenderer.invoke("cairn:getState"),
  onState: (cb: (state: ShellState) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, state: ShellState) => cb(state);
    ipcRenderer.on("cairn:state", listener);
    return () => ipcRenderer.removeListener("cairn:state", listener);
  },

  newTab: (url?: string, spaceId?: string) =>
    ipcRenderer.invoke("cairn:newTab", { url, spaceId }),
  newWindow: (url?: string) => ipcRenderer.invoke("cairn:newWindow", { url }),
  newIsolatedSpace: () => ipcRenderer.invoke("cairn:newIsolatedSpace"),
  closeTab: (tabId: string) => ipcRenderer.invoke("cairn:closeTab", { tabId }),
  activateTab: (tabId: string) => ipcRenderer.invoke("cairn:activateTab", { tabId }),
  reopenClosedTab: () => ipcRenderer.invoke("cairn:reopenClosedTab"),
  setSpace: (spaceId: string) => ipcRenderer.invoke("cairn:setSpace", { spaceId }),
  toggleMute: (tabId: string) => ipcRenderer.invoke("cairn:toggleMute", { tabId }),

  navigate: (input: string) => ipcRenderer.invoke("cairn:navigate", { input }),
  goBack: () => ipcRenderer.invoke("cairn:goBack"),
  goForward: () => ipcRenderer.invoke("cairn:goForward"),
  reload: () => ipcRenderer.invoke("cairn:reload"),
  stop: () => ipcRenderer.invoke("cairn:stop"),
  openHome: (view?: string) => ipcRenderer.invoke("cairn:openHome", { view }),

  openOverlay: (kind: OverlayKind, anchor?: OverlayAnchor) =>
    ipcRenderer.invoke("cairn:openOverlay", { kind, anchor }),
  closeOverlay: () => ipcRenderer.invoke("cairn:closeOverlay"),
  setTheme: (theme: ThemeChoice) => ipcRenderer.invoke("cairn:setTheme", { theme }),
  setZoom: (action: ZoomAction) => ipcRenderer.invoke("cairn:setZoom", { action }),
  toggleFullscreen: () => ipcRenderer.invoke("cairn:toggleFullscreen"),
  findInPage: (text: string, opts?: FindOptions) =>
    ipcRenderer.invoke("cairn:findInPage", { text, opts }),
  stopFindInPage: () => ipcRenderer.invoke("cairn:stopFindInPage"),
  printPage: () => ipcRenderer.invoke("cairn:printPage"),
  openDevTools: () => ipcRenderer.invoke("cairn:openDevTools"),
  toggleHandOff: () => ipcRenderer.invoke("cairn:toggleHandOff"),
  openInSystemChrome: (url?: string) => ipcRenderer.invoke("cairn:openInSystemChrome", { url }),

  toggleBookmark: () => ipcRenderer.invoke("cairn:toggleBookmark"),
  getBookmarks: () => ipcRenderer.invoke("cairn:getBookmarks"),
  removeBookmark: (url: string) => ipcRenderer.invoke("cairn:removeBookmark", { url }),
  getHistory: (query?: string) => ipcRenderer.invoke("cairn:getHistory", { query }),
  clearHistory: () => ipcRenderer.invoke("cairn:clearHistory"),
  getDownloads: () => ipcRenderer.invoke("cairn:getDownloads"),
  openDownload: (id: string) => ipcRenderer.invoke("cairn:openDownload", { id }),
  showDownloadInFolder: (id: string) => ipcRenderer.invoke("cairn:showDownloadInFolder", { id }),

  windowAction: (action: WindowAction) => ipcRenderer.invoke("cairn:windowAction", { action }),
});

contextBridge.exposeInMainWorld("cairnShell", cairnShellApi);
