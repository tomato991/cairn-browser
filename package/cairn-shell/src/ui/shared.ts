export type ThemeChoice = "system" | "dark" | "light" | "aurora" | "amber" | "crimson" | "paper";
export type ResolvedTheme = Exclude<ThemeChoice, "system">;
export type SpaceStatus = "idle" | "planning" | "acting" | "paused" | "waiting_user" | "handoff" | "stopping" | "stopped";
export type OverlayKind = "none" | "menu" | "spaces" | "downloads" | "bookmarks" | "history" | "find" | "omnibox" | "about" | "agent-hud" | "orb-drawer";
export type AgentOverlayCommand = "pause" | "resume" | "takeover" | "stop";
export type AgentOverlayRisk = "none" | "login" | "2fa" | "payment" | "captcha";
export interface OverlayTimelineEntry {
  seq: number;
  tsMs: number;
  kind: "navigate" | "click" | "type" | "scroll" | "planning" | "none";
  phase: "dispatch" | "success" | "fail";
  targetType: string;
  resultCode: string;
  durationMs: number;
}
export interface AgentOverlaySnapshot {
  overlayProtocol: 1;
  backend: "electron_shell";
  spaceId: string;
  epoch: number;
  seq: number;
  state: Exclude<SpaceStatus, "handoff">;
  authority: "agent" | "user" | "none";
  ownership: "agent" | "user" | "agentDelegatedToUser";
  risk: AgentOverlayRisk;
  title: string;
  caption: string;
  reason: string;
  controls: AgentOverlayCommand[];
  pendingActionCount: number;
  timeline: OverlayTimelineEntry[];
  updatedAt: number;
}
export interface AnchorRect { x: number; y: number; width: number; height: number; }
export interface BookmarkItem { url: string; title: string; createdAt: number; }
export interface HistoryItem { url: string; title: string; visitedAt: number; }

export type AuthHandoffMode = "rejected" | "routed" | "no_browser";

export interface AuthHandoffState {
  reason: string;
  provider: string;
  blockedUrl: string;
  handoffUrl: string;
  dismissed: boolean;
  mode?: AuthHandoffMode;
  browserName?: string;
  installHint?: string;
  forceSyncOmnibox?: boolean;
}

export interface TabSummary {
  tabId: string; targetId?: string; spaceId: string; windowId?: number; title: string; url: string; favicon?: string;
  loading: boolean; canGoBack: boolean; canGoForward: boolean; audible: boolean; muted: boolean;
  active: boolean; bookmarked: boolean; zoomFactor: number;
  authHandoff?: AuthHandoffState | null;
}
export interface SpaceSummary {
  spaceId: string; name: string; isolation: "shared" | "ephemeral" | "profile";
  status: SpaceStatus; reason?: string; tabCount: number;
  overlay?: AgentOverlaySnapshot;
}
export interface DownloadSummary {
  id: string; filename: string; url: string; savePath: string;
  receivedBytes: number; totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted" | "blocked"; startedAt: number;
}
export interface ShellState {
  version: string; chromeVersion: string; electronVersion: string;
  theme: ThemeChoice; resolvedTheme: ResolvedTheme; windowId?: number;
  activeSpaceId: string; activeTabId: string | null; activeOverlay: OverlayKind; overlayAnchor?: AnchorRect;
  windowMaximized: boolean; fullscreen: boolean; canReopenClosedTab: boolean;
  trustedGoogleAutoRoute?: boolean;
  spaces: SpaceSummary[]; tabs: TabSummary[]; downloads: DownloadSummary[]; bookmarks: BookmarkItem[];
  findState: { active: boolean; text: string; activeMatchOrdinal: number; matches: number };
}
export interface CairnShellAPI {
  getState(): Promise<ShellState>;
  onState(cb: (state: ShellState) => void): () => void;
  onFocusOmnibox?: (cb: () => void) => () => void;
  newTab(url?: string, spaceId?: string): Promise<unknown>;
  newWindow(url?: string): Promise<unknown>;
  newIsolatedSpace(): Promise<unknown>;
  closeTab(tabId: string): Promise<unknown>;
  activateTab(tabId: string): Promise<unknown>;
  reopenClosedTab(): Promise<unknown>;
  setSpace(spaceId: string): Promise<unknown>;
  toggleMute(tabId: string): Promise<unknown>;
  navigate(input: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  goForward(): Promise<unknown>;
  reload(): Promise<unknown>;
  stop(): Promise<unknown>;
  openHome(view?: string): Promise<unknown>;
  openOverlay(kind: OverlayKind, anchor?: AnchorRect): Promise<unknown>;
  closeOverlay(): Promise<unknown>;
  setTheme(theme: ThemeChoice): Promise<unknown>;
  setZoom(action: "in" | "out" | "reset"): Promise<unknown>;
  toggleFullscreen(): Promise<unknown>;
  findInPage(text: string, opts?: { forward?: boolean; findNext?: boolean }): Promise<unknown>;
  stopFindInPage(): Promise<unknown>;
  printPage(): Promise<unknown>;
  openDevTools(): Promise<unknown>;
  toggleHandOff(): Promise<unknown>;
  controlTask?(params: { spaceId: string; leaseEpoch: number; requestId: string; command: AgentOverlayCommand }): Promise<unknown>;
  dismissAuthHandoff?(): Promise<unknown>;
  openAuthHandoff?(url?: string): Promise<unknown>;
  setTrustedGoogleAutoRoute?(enabled: boolean): Promise<unknown>;
  openInSystemChrome(url?: string, opts?: { mode?: "system-browser" | "cairn-chrome" }): Promise<unknown>;
  toggleBookmark(): Promise<unknown>;
  getBookmarks(): Promise<BookmarkItem[]>;
  removeBookmark(url: string): Promise<unknown>;
  getHistory(query?: string): Promise<HistoryItem[]>;
  clearHistory(): Promise<unknown>;
  getDownloads(): Promise<DownloadSummary[]>;
  openDownload(id: string): Promise<unknown>;
  showDownloadInFolder(id: string): Promise<unknown>;
  windowAction(action: "minimize" | "maximize" | "close"): Promise<unknown>;
}

export const THEMES: ReadonlyArray<{ choice: ThemeChoice; label: string; orbClass: string }> = [
  { choice: "system", label: "System Auto", orbClass: "orb-system" },
  { choice: "dark", label: "Obsidian", orbClass: "orb-dark" },
  { choice: "light", label: "Alabaster", orbClass: "orb-light" },
  { choice: "aurora", label: "Aurora", orbClass: "orb-aurora" },
  { choice: "amber", label: "Noir Gold", orbClass: "orb-amber" },
  { choice: "crimson", label: "Velvet Rose", orbClass: "orb-crimson" },
  { choice: "paper", label: "Sandstone", orbClass: "orb-paper" },
];
export const THEME_CYCLE: readonly ResolvedTheme[] = ["dark", "light", "aurora", "amber", "crimson", "paper"];
export const shellApi = (): CairnShellAPI | undefined => (window as unknown as { cairnShell?: CairnShellAPI }).cairnShell;

export function sanitizeHttpNavigationUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  const cleaned = trimmed
    .replace(/[ \t]*[\r\n]+[ \t]*/g, "")
    .replace(/[ \t]{2,}/g, "");
  const schemeEnd = cleaned.indexOf("://") + 3;
  let authEnd = cleaned.length;
  for (let i = schemeEnd; i < cleaned.length; i += 1) {
    const ch = cleaned.charCodeAt(i);
    if (ch === 47 || ch === 63 || ch === 35) {
      authEnd = i;
      break;
    }
  }
  const authority = cleaned.slice(schemeEnd, authEnd).replace(/[ \t]+/g, "");
  return `${cleaned.slice(0, schemeEnd)}${authority}${cleaned.slice(authEnd)}`;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, text?: string, attrs?: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
export type SvgNode = string | [tag: "path" | "rect" | "circle" | "line", attrs: Record<string, string>];
const svgEl = (tag: string, attrs: Record<string, string>) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};

export function svg(paths: readonly SvgNode[], size = 18, viewBox = "0 0 16 16", className?: string): SVGSVGElement {
  const root = svgEl("svg", {
    viewBox, width: String(size), height: String(size), "aria-hidden": "true",
    fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round",
    ...(className ? { class: className } : {}),
  }) as SVGSVGElement;
  for (const item of paths) root.appendChild(typeof item === "string" ? svgEl("path", { d: item }) : svgEl(item[0], item[1]));
  return root;
}

export function WAYSTONE_SVG(size = 28): SVGSVGElement {
  const root = svgEl("svg", { viewBox: "0 0 24 24", width: String(size), height: String(size), "aria-hidden": "true" }) as SVGSVGElement;
  root.append(
    svgEl("rect", { x: "1.5", y: "1.5", width: "21", height: "21", rx: "6", fill: "var(--shell-surface)", stroke: "var(--shell-border)", "stroke-width": "1.5" }),
    svgEl("circle", { cx: "12", cy: "5.8", r: "2.4", fill: "var(--shell-accent)", opacity: "0.28" }),
    svgEl("path", { d: "M12 3.8L13.6 5.8L12 7.8L10.4 5.8Z", fill: "var(--shell-accent)" }),
    svgEl("path", { d: "M12 8.2L8.6 11.8L9.1 13.1H14.9L15.4 11.8Z", fill: "var(--shell-text)" }),
    svgEl("line", { x1: "6.8", y1: "14.8", x2: "17.2", y2: "14.8", stroke: "var(--shell-accent)", "stroke-width": "2", "stroke-linecap": "round" }),
    svgEl("path", { d: "M7.2 16.7H16.8L17.8 20.1H6.2Z", fill: "var(--shell-muted)", opacity: "0.9" }),
  );
  return root;
}
