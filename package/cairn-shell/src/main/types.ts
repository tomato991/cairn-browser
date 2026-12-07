export type ThemeChoice =
  | "system"
  | "dark"
  | "light"
  | "aurora"
  | "amber"
  | "crimson"
  | "paper";

export type ResolvedTheme = Exclude<ThemeChoice, "system">;

export type SpaceStatus = "idle" | "planning" | "acting" | "handoff";

export type OverlayKind =
  | "none"
  | "menu"
  | "spaces"
  | "downloads"
  | "bookmarks"
  | "history"
  | "find"
  | "about";

export type IsolationMode = "shared" | "ephemeral" | "profile";

export type ZoomAction = "in" | "out" | "reset";

export type WindowAction = "minimize" | "maximize" | "close";

export interface OverlayAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FindOptions {
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
}

export interface FindState {
  active: boolean;
  text: string;
  activeMatchOrdinal: number;
  matches: number;
}

export interface TabSummary {
  tabId: string;
  targetId?: string;
  spaceId: string;
  title: string;
  url: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  audible: boolean;
  muted: boolean;
  active: boolean;
  bookmarked: boolean;
  zoomFactor: number;
}

export interface SpaceSummary {
  spaceId: string;
  name: string;
  isolation: IsolationMode;
  status: SpaceStatus;
  reason?: string;
  tabCount: number;
}

export interface DownloadSummary {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted" | "blocked";
  startedAt: number;
}

export interface BookmarkItem {
  url: string;
  title: string;
  createdAt: number;
}

export interface HistoryItem {
  url: string;
  title: string;
  visitedAt: number;
}

export interface ShellState {
  version: string;
  chromeVersion: string;
  electronVersion: string;
  theme: ThemeChoice;
  resolvedTheme: ResolvedTheme;
  activeSpaceId: string;
  activeTabId: string | null;
  activeOverlay: OverlayKind;
  overlayAnchor?: OverlayAnchor;
  windowMaximized: boolean;
  fullscreen: boolean;
  canReopenClosedTab: boolean;
  spaces: SpaceSummary[];
  tabs: TabSummary[];
  downloads: DownloadSummary[];
  bookmarks: BookmarkItem[];
  findState: FindState;
}

export interface PingResult {
  ok: true;
  pid: number;
  electronVersion: string;
  chromeVersion: string;
  protocolVersion: 1;
}

export interface CreateTabParams {
  url?: string;
  spaceId: string;
  spaceName?: string;
  isolation?: IsolationMode;
  profileId?: string;
  activate?: boolean;
  newWindow?: boolean;
}

export interface CreateTabResult {
  tabId: string;
  correlationId: string;
  windowId: number;
  partition: string;
}

export interface BindTargetParams {
  tabId: string;
  targetId: string;
}

export interface CloseTabParams {
  tabId?: string;
  targetId?: string;
}

export interface CloseTabResult {
  closed: boolean;
  remainingTabs: number;
}

export interface ActivateTabParams {
  tabId?: string;
  targetId?: string;
}

export interface ActivateTabResult {
  activated: boolean;
}

export interface FocusWindowParams {
  windowId?: number;
  startupId?: string;
}

export interface FocusWindowResult {
  focused: boolean;
}

export interface NewWindowParams {
  url?: string;
  spaceId?: string;
  spaceName?: string;
  isolation?: IsolationMode;
  profileId?: string;
}

export interface SetThemeParams {
  theme: ThemeChoice;
  resolved: ResolvedTheme;
}

export interface SetThemeResult {
  applied: true;
  elapsedMs: number;
}

export interface SetSpaceStateParams {
  spaceId: string;
  name?: string;
  status: SpaceStatus;
  reason?: string;
}

export interface SetHandOffParams {
  spaceId: string;
  active: boolean;
  reason?: string;
  targetId?: string;
}

export interface CloseSpaceParams {
  spaceId: string;
}

export interface CloseSpaceResult {
  closedTabs: number;
}

export interface OpenOverlayParams {
  kind: OverlayKind;
  anchor?: OverlayAnchor;
}

export interface RpcRequest {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcSuccessResponse {
  id: number | string | null;
  ok: true;
  result: unknown;
}

export interface RpcErrorResponse {
  id: number | string | null;
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type RpcResponse = RpcSuccessResponse | RpcErrorResponse;

export interface RpcPushEvent {
  event: string;
  data: unknown;
}

export const SHELL_TOPBAR_HEIGHT = 76;
export const CORRELATION_HASH_PREFIX = "#__cairn_corr=";

export const RESOLVED_THEMES: readonly ResolvedTheme[] = [
  "dark",
  "light",
  "aurora",
  "amber",
  "crimson",
  "paper",
];

export const THEME_CHOICES: readonly ThemeChoice[] = ["system", ...RESOLVED_THEMES];

export const THEME_BG_HEX: Record<ResolvedTheme, string> = {
  dark: "#0B0D12",
  light: "#F2F4F8",
  aurora: "#070D16",
  amber: "#100D0B",
  crimson: "#110A0E",
  paper: "#F1ECE4",
};

export function isResolvedTheme(value: unknown): value is ResolvedTheme {
  return typeof value === "string" && (RESOLVED_THEMES as readonly string[]).includes(value);
}

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return value === "system" || isResolvedTheme(value);
}

/**
 * Strip Electron/cairn-shell product tokens from the User-Agent string so
 * sites and Sec-CH-UA see a clean Chromium user agent with 0 Electron tokens.
 */
export function sanitizeUserAgent(userAgent: string, chromeVersion: string): string {
  const cleanChrome = chromeVersion.trim() || "156.0.0.0";
  const stripped = userAgent
    .replace(/\s*\bElectron\/\S+/gi, "")
    .replace(/\s*\bcairn-shell\/\S+/gi, "")
    .replace(/\s*\bCairn\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!stripped) {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${cleanChrome} Safari/537.36`;
  }
  if (/\bChrome\/\S+/i.test(stripped)) {
    return stripped.replace(/\bChrome\/\S+/i, `Chrome/${cleanChrome}`);
  }
  if (/\bSafari\/\S+/i.test(stripped)) {
    return stripped.replace(/(\bSafari\/\S+)/i, `Chrome/${cleanChrome} $1`);
  }
  return `${stripped} Chrome/${cleanChrome} Safari/537.36`;
}

export function sanitizePartitionSegment(value: string): string {
  const clean = value
    .replace(/\.{2,}/g, "_")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  return clean || "default";
}

export function resolvePartition(
  spaceId: string,
  isolation: IsolationMode = "shared",
  profileId?: string,
): string {
  if (isolation === "ephemeral") {
    return `ephemeral:${sanitizePartitionSegment(spaceId)}`;
  }
  if (isolation === "profile") {
    return `persist:profile-${sanitizePartitionSegment(profileId || spaceId)}`;
  }
  return "persist:cairn-default";
}

export function normalizeNavigationInput(rawInput: string, homeUrl: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return homeUrl;

  if (/^cairn:\/\/home\/?$/i.test(trimmed)) {
    return homeUrl;
  }
  if (/^(https?:|file:|about:|data:|blob:)/i.test(trimmed)) {
    return trimmed;
  }
  if (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed) || /^127\.0\.0\.1(:\d+)?(\/.*)?$/.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (!/\s/.test(trimmed) && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(:\d+)?(\/.*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}
