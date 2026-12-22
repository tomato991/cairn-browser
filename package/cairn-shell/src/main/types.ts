export type ThemeChoice = "system" | "dark" | "light" | "aurora" | "amber" | "crimson" | "paper";
export type ResolvedTheme = Exclude<ThemeChoice, "system">;
export type SpaceStatus = "idle" | "planning" | "acting" | "paused" | "waiting_user" | "handoff" | "stopping" | "stopped";
export type OverlayKind = "none" | "menu" | "spaces" | "downloads" | "bookmarks" | "history" | "find" | "about" | "omnibox" | "agent-hud" | "orb-drawer";
export type AgentOverlayRisk = "none" | "login" | "2fa" | "payment" | "captcha";
export type AgentOverlayCommand = "pause" | "resume" | "takeover" | "stop";
export type AgentOverlayActionKind = "navigate" | "click" | "type" | "scroll" | "planning" | "none";
export type AgentOverlayAuthority = "agent" | "user" | "none";

export interface OverlayTimelineEntry {
  seq: number;
  tsMs: number;
  kind: AgentOverlayActionKind;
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
  authority: AgentOverlayAuthority;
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

export interface SetAgentOverlayParams {
  spaceId: string;
  epoch: number;
  seq: number;
  state: Exclude<SpaceStatus, "handoff">;
  authority: AgentOverlayAuthority;
  ownership?: "agent" | "user" | "agentDelegatedToUser";
  risk?: AgentOverlayRisk;
  title?: string;
  caption?: string;
  reason?: string;
  pendingActionCount?: number;
  timelineEntry?: OverlayTimelineEntry;
}

export interface ShellControlTaskParams {
  spaceId: string;
  leaseEpoch: number;
  requestId: string;
  command: AgentOverlayCommand;
}

export const AGENT_OVERLAY_TOKENS = {
  glowInner: "#37B8FF",
  glowOuter: "#386DFF",
  glowInnerRimDip: 3,
  glowOuterSpreadDip: 16,
  capsuleHeightDip: 54,
  capsuleMaxWidthDip: 560,
  capsuleRadiusDip: 27,
  orbSizeDip: 34,
  maxTimelineEntries: 64,
} as const;

const SHELL_SECRET_RE = /(?:password|passwd|pwd|otp|totp|2fa|token|bearer|api[_-]?key|secret|cookie|session[_-]?id|authorization)/i;
const VALID_OVERLAY_STATES = new Set<string>(["idle", "planning", "acting", "paused", "waiting_user", "stopping", "stopped"]);
const VALID_OVERLAY_COMMANDS = new Set<string>(["pause", "resume", "takeover", "stop"]);
const VALID_OVERLAY_ACTION_KINDS = new Set<string>(["navigate", "click", "type", "scroll", "planning", "none"]);
const VALID_OVERLAY_ACTION_PHASES = new Set<string>(["dispatch", "success", "fail"]);
const VALID_OVERLAY_AUTHORITIES = new Set<string>(["agent", "user", "none"]);
const VALID_OVERLAY_RISKS = new Set<string>(["none", "login", "2fa", "payment", "captcha"]);
const VALID_OVERLAY_OWNERSHIPS = new Set<string>(["agent", "user", "agentDelegatedToUser"]);

export const isValidOverlayState = (v: unknown): v is Exclude<SpaceStatus, "handoff"> => typeof v === "string" && VALID_OVERLAY_STATES.has(v);
export const isValidOverlayCommand = (v: unknown): v is AgentOverlayCommand => typeof v === "string" && VALID_OVERLAY_COMMANDS.has(v);
export const isValidOverlayActionKind = (v: unknown): v is AgentOverlayActionKind => typeof v === "string" && VALID_OVERLAY_ACTION_KINDS.has(v);
export const isValidOverlayActionPhase = (v: unknown): v is OverlayTimelineEntry["phase"] => typeof v === "string" && VALID_OVERLAY_ACTION_PHASES.has(v);
export const isValidOverlayAuthority = (v: unknown): v is AgentOverlayAuthority => typeof v === "string" && VALID_OVERLAY_AUTHORITIES.has(v);
export const isValidOverlayRisk = (v: unknown): v is AgentOverlayRisk => typeof v === "string" && VALID_OVERLAY_RISKS.has(v);
export const isValidOverlayOwnership = (v: unknown): v is AgentOverlaySnapshot["ownership"] => typeof v === "string" && VALID_OVERLAY_OWNERSHIPS.has(v);

export function sanitizeOverlayTimelineEntry(entry: OverlayTimelineEntry): OverlayTimelineEntry {
  const safe = (v: string) => (SHELL_SECRET_RE.test(v) ? "redacted" : v.replace(/[^\w.:-]/g, "").slice(0, 24) || "unknown");
  return {
    seq: Number.isFinite(entry.seq) ? Math.max(0, Math.floor(entry.seq)) : 0,
    tsMs: Number.isFinite(entry.tsMs) ? entry.tsMs : Date.now(),
    kind: isValidOverlayActionKind(entry.kind) ? entry.kind : "none",
    phase: isValidOverlayActionPhase(entry.phase) ? entry.phase : "dispatch",
    targetType: safe(typeof entry.targetType === "string" ? entry.targetType : "element"),
    resultCode: safe(typeof entry.resultCode === "string" ? entry.resultCode : (isValidOverlayActionPhase(entry.phase) ? entry.phase : "dispatch")),
    durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : 0,
  };
}
export type IsolationMode = "shared" | "ephemeral" | "profile";
export type ZoomAction = "in" | "out" | "reset";
export type WindowAction = "minimize" | "maximize" | "close";

export interface OverlayAnchor { x: number; y: number; width: number; height: number; }
export interface FindOptions { forward?: boolean; findNext?: boolean; matchCase?: boolean; }
export interface FindState { active: boolean; text: string; activeMatchOrdinal: number; matches: number; }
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
  tabId: string; targetId?: string; spaceId: string; windowId: number; title: string; url: string; favicon?: string;
  loading: boolean; canGoBack: boolean; canGoForward: boolean; audible: boolean; muted: boolean;
  active: boolean; bookmarked: boolean; zoomFactor: number;
  authHandoff?: AuthHandoffState | null;
}
export interface SpaceSummary {
  spaceId: string; name: string; isolation: IsolationMode; status: SpaceStatus; reason?: string; tabCount: number;
  overlay?: AgentOverlaySnapshot;
}
export interface DownloadSummary {
  id: string; filename: string; url: string; savePath: string; receivedBytes: number; totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted" | "blocked"; startedAt: number;
}
export interface ShellState {
  version: string; chromeVersion: string; electronVersion: string; theme: ThemeChoice; resolvedTheme: ResolvedTheme;
  windowId?: number; activeSpaceId: string; activeTabId: string | null; activeOverlay: OverlayKind; overlayAnchor?: OverlayAnchor;
  windowMaximized: boolean; fullscreen: boolean; cockpitOpen?: boolean; canReopenClosedTab: boolean;
  trustedGoogleAutoRoute?: boolean;
  spaces: SpaceSummary[]; tabs: TabSummary[]; downloads: DownloadSummary[]; bookmarks: BookmarkItem[]; findState: FindState;
}

export type CockpitMode = "offline" | "loopback" | "blocked";
export interface CockpitStatus { mode: CockpitMode; endpoint: string | null; reason: string; }
export interface CockpitQueryRequest { prompt: string; windowId?: number; }
export interface CockpitAction { type: "setTheme"; theme: ThemeChoice; }
export interface CockpitQueryResponse { ok: boolean; mode: CockpitMode; reply: string; action?: CockpitAction; error?: string; }

export interface PingResult { ok: true; pid: number; electronVersion: string; chromeVersion: string; protocolVersion: 1; }
export interface CreateTabParams {
  url?: string; spaceId: string; spaceName?: string; isolation?: IsolationMode;
  profileId?: string; activate?: boolean; newWindow?: boolean;
}
export interface CreateTabResult { tabId: string; correlationId: string; windowId: number; partition: string; }
export interface BindTargetParams { tabId: string; targetId: string; }
export interface CloseTabParams { tabId?: string; targetId?: string; }
export interface CloseTabResult { closed: boolean; remainingTabs: number; }
export interface ActivateTabParams { tabId?: string; targetId?: string; }
export interface ActivateTabResult { activated: boolean; windowId?: number; }
export interface FocusWindowParams { windowId?: number; startupId?: string; }
export interface FocusWindowResult { focused: boolean; }
export interface NewWindowParams { url?: string; spaceId?: string; spaceName?: string; isolation?: IsolationMode; profileId?: string; }
export interface SetThemeParams { theme: ThemeChoice; resolved: ResolvedTheme; }
export interface SetThemeResult { applied: true; elapsedMs: number; }
export interface SetSpaceStateParams { spaceId: string; name?: string; status: SpaceStatus; reason?: string; }
export interface SetHandOffParams { spaceId: string; active: boolean; reason?: string; targetId?: string; }
export interface CloseSpaceParams { spaceId: string; }
export interface CloseSpaceResult { closedTabs: number; }
export interface OpenOverlayParams { kind: OverlayKind; anchor?: OverlayAnchor; }
export interface RpcRequest { id: number | string; method: string; params?: Record<string, unknown>; }
export interface RpcSuccessResponse { id: number | string | null; ok: true; result: unknown; }
export interface RpcErrorResponse { id: number | string | null; ok: false; error: { code: string; message: string }; }
export type RpcResponse = RpcSuccessResponse | RpcErrorResponse;
export interface RpcPushEvent { event: string; data: unknown; }

export const SHELL_TOPBAR_HEIGHT = 86;
export const COCKPIT_DEFAULT_WIDTH = 360;
export const CORRELATION_HASH_PREFIX = "#__cairn_corr=";
export const RESOLVED_THEMES: readonly ResolvedTheme[] = ["dark", "light", "aurora", "amber", "crimson", "paper"];
export const THEME_CHOICES: readonly ThemeChoice[] = ["system", ...RESOLVED_THEMES];
export const THEME_BG_HEX: Record<ResolvedTheme, string> = {
  dark: "#0B0D12", light: "#F2F4F8", aurora: "#070D16", amber: "#100D0B", crimson: "#110A0E", paper: "#F1ECE4",
};

export const isResolvedTheme = (v: unknown): v is ResolvedTheme =>
  typeof v === "string" && (RESOLVED_THEMES as readonly string[]).includes(v);
export const isThemeChoice = (v: unknown): v is ThemeChoice => v === "system" || isResolvedTheme(v);

export function resolveInitialThemeChoice(envTheme: string | undefined, storedTheme: ThemeChoice): ThemeChoice {
  const normalized = envTheme?.trim().toLowerCase();
  return isThemeChoice(normalized) ? normalized : storedTheme;
}

export function resolveThemeChoice(choice: ThemeChoice, shouldUseDarkColors: boolean): ResolvedTheme {
  return choice !== "system" && isResolvedTheme(choice) ? choice : shouldUseDarkColors ? "dark" : "light";
}

export function resolveThemeBackgroundHex(choice: ThemeChoice, shouldUseDarkColors: boolean): string {
  return THEME_BG_HEX[resolveThemeChoice(choice, shouldUseDarkColors)];
}

const VALID_BOOT_PROTOCOLS = new Set(["http:", "https:", "file:", "about:"]);

export function parseBootUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return VALID_BOOT_PROTOCOLS.has(parsed.protocol) ? trimmed : null;
  } catch {
    return null;
  }
}

/** Strip Electron/cairn-shell product tokens so sites see a clean Chromium UA. */
export function sanitizeUserAgent(userAgent: string, chromeVersion: string): string {
  const cleanChrome = chromeVersion.trim() || "156.0.0.0";
  const stripped = userAgent.replace(/\s*\b(?:Electron|cairn-shell|Cairn)\/\S+/gi, "").replace(/\s{2,}/g, " ").trim();
  if (!stripped) return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${cleanChrome} Safari/537.36`;
  if (/\bChrome\/\S+/i.test(stripped)) return stripped.replace(/\bChrome\/\S+/i, `Chrome/${cleanChrome}`);
  if (/\bSafari\/\S+/i.test(stripped)) return stripped.replace(/(\bSafari\/\S+)/i, `Chrome/${cleanChrome} $1`);
  return `${stripped} Chrome/${cleanChrome} Safari/537.36`;
}

/** Build a standard Accept-Language header value preserving the user's locale. */
export function resolveAcceptLanguages(locale?: string): string {
  const raw = (locale ?? "").trim().split(".", 1)[0].replace(/_/g, "-");
  if (!raw || /^(?:c|posix)$/i.test(raw)) return "en-US,en;q=0.9";
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(raw)) return "en-US,en;q=0.9";
  const parts = raw.split("-");
  const lang = parts[0].toLowerCase();
  const normalized = parts.length > 1
    ? `${lang}-${parts.slice(1).map((p) => (p.length === 2 ? p.toUpperCase() : p)).join("-")}`
    : lang;
  if (normalized === "en-US" || normalized === "en") return "en-US,en;q=0.9";
  if (parts.length > 1) {
    return lang === "en" ? `${normalized},en;q=0.9` : `${normalized},${lang};q=0.9,en-US;q=0.8,en;q=0.7`;
  }
  return `${normalized},en-US;q=0.9,en;q=0.8`;
}

export const sanitizePartitionSegment = (value: string): string =>
  value.replace(/\.{2,}/g, "_").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || "default";

export function resolvePartition(spaceId: string, isolation: IsolationMode = "shared", profileId?: string): string {
  if (isolation === "ephemeral") return `ephemeral:${sanitizePartitionSegment(spaceId)}`;
  if (isolation === "profile") return `persist:profile-${sanitizePartitionSegment(profileId || spaceId)}`;
  return "persist:cairn-default";
}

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

export function normalizeNavigationInput(rawInput: string, homeUrl: string, studioUrl?: string): string {
  const trimmed = sanitizeHttpNavigationUrl(rawInput);
  if (!trimmed || /^cairn:\/\/home\/?$/i.test(trimmed)) return homeUrl;
  if (/^cairn:\/\/3d\/?$/i.test(trimmed)) return studioUrl ?? homeUrl;
  if (/^(https?:|file:|about:|data:|blob:)/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(trimmed)) return `http://${trimmed}`;
  if (!/\s/.test(trimmed) && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(:\d+)?(\/.*)?$/.test(trimmed)) return `https://${trimmed}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}
