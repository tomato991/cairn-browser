import { randomBytes, timingSafeEqual } from "node:crypto";

export const OVERLAY_PROTOCOL_VERSION = 1 as const;
export const OVERLAY_NONCE_BYTES = 24;
export const OVERLAY_NONCE_MAX_TTL_MS = 30_000;
export const OVERLAY_CURSOR_MIN_INTERVAL_MS = 33; // ~30Hz max telemetry
export const OVERLAY_MAX_TIMELINE_ENTRIES = 64;
export const OVERLAY_MUTATION_THROTTLE_MS = 80;

export const AGENT_OVERLAY_TOKENS = {
  glow: {
    innerColor: "#37B8FF",
    outerColor: "#386DFF",
    warnColor: "#F5B041",
    dangerColor: "#FB7185",
    innerRimDip: 3,
    innerAlpha: 0.55,
    outerSpreadDip: 16,
    outerAlpha: 0.16,
    softSpreadDip: 32,
    softAlpha: 0.34,
  },
  capsule: {
    heightDip: 54,
    maxWidthDip: 560,
    bottomOffsetDip: 20,
    radiusDip: 27,
    bgRgba: "rgba(17, 27, 42, 0.92)",
    borderRgba: "rgba(255, 255, 255, 0.12)",
    blurDip: 12,
    minTouchDip: 44,
    minContrastRatio: 4.5,
  },
  cursor: {
    sizeDip: 22,
    transitionMs: 120,
    easing: "ease-out",
    rippleMs: 150,
    maxTelemetryHz: 30,
    minIntervalMs: OVERLAY_CURSOR_MIN_INTERVAL_MS,
  },
  actionPill: {
    heightDip: 28,
    offsetDip: 12,
  },
  orb: {
    sizeDip: 34,
    rightOffsetDip: 16,
    maxTimelineEntries: OVERLAY_MAX_TIMELINE_ENTRIES,
  },
} as const;

export type AgentOverlayGlowStyle = "crisp" | "soft";
export type AgentOverlayBackend =
  "native_views" | "page_fallback" | "electron_shell";
export type AgentOverlayState =
  | "idle"
  | "planning"
  | "acting"
  | "paused"
  | "waiting_user"
  | "stopping"
  | "stopped";
export type AgentOverlayAuthority = "agent" | "user" | "none";
export type AgentOverlayOwnership = "agent" | "user" | "agentDelegatedToUser";
export type AgentOverlayRisk = "none" | "login" | "2fa" | "payment" | "captcha";
export type AgentOverlayActionKind =
  "navigate" | "click" | "type" | "scroll" | "planning" | "none";
export type AgentOverlayActionPhase = "dispatch" | "success" | "fail";
export type AgentOverlayCommand = "pause" | "resume" | "takeover" | "stop";
export type AgentOverlayPointSpace = "root_viewport_css" | "dip";

export const ACTION_CAPTION_MAP: Record<AgentOverlayActionKind, string> = {
  navigate: "正在浏览",
  click: "点击控件",
  type: "填写表单",
  scroll: "滚动页面",
  planning: "正在分析",
  none: "",
};

const VALID_STATES = new Set<AgentOverlayState>([
  "idle",
  "planning",
  "acting",
  "paused",
  "waiting_user",
  "stopping",
  "stopped",
]);
const VALID_RISKS = new Set<AgentOverlayRisk>([
  "none",
  "login",
  "2fa",
  "payment",
  "captcha",
]);
const VALID_ACTION_KINDS = new Set<AgentOverlayActionKind>([
  "navigate",
  "click",
  "type",
  "scroll",
  "planning",
  "none",
]);
const VALID_COMMANDS = new Set<AgentOverlayCommand>([
  "pause",
  "resume",
  "takeover",
  "stop",
]);
const NONCE_REGEX = /^[A-Za-z0-9_-]{32}$/;
const SECRET_PATTERN =
  /(?:password|passwd|pwd|otp|totp|2fa|token|bearer|api[_-]?key|secret|cookie|session[_-]?id|authorization)/i;

export interface OverlayPoint {
  space: AgentOverlayPointSpace;
  x: number;
  y: number;
}

export interface AgentOverlayHintParams {
  spaceId: number;
  targetId?: string;
  leaseEpoch: number;
  seq: number;
  stateHint?: "planning" | "acting";
  action?: {
    kind: AgentOverlayActionKind;
    phase: AgentOverlayActionPhase;
    point?: OverlayPoint;
    navigationEpoch?: number;
    targetType?: string;
    resultCode?: string;
    durationMs?: number;
  };
  tsMonotonicMs?: number;
}

export interface OverlayTimelineEntry {
  seq: number;
  tsMs: number;
  kind: AgentOverlayActionKind;
  phase: AgentOverlayActionPhase;
  targetType: string;
  resultCode: string;
  durationMs: number;
}

export interface AgentOverlayCursor {
  x: number;
  y: number;
  visible: boolean;
  space: AgentOverlayPointSpace;
  navigationEpoch: number;
  ripple: boolean;
}

export interface AgentOverlaySnapshot {
  overlayProtocol: typeof OVERLAY_PROTOCOL_VERSION;
  backend: AgentOverlayBackend;
  spaceId: number;
  epoch: number;
  seq: number;
  navigationEpoch: number;
  state: AgentOverlayState;
  authority: AgentOverlayAuthority;
  ownership: AgentOverlayOwnership;
  reason: string;
  risk: AgentOverlayRisk;
  title: string;
  caption: string;
  glowStyle: AgentOverlayGlowStyle;
  controls: AgentOverlayCommand[];
  pendingActionCount: number;
  cursor: AgentOverlayCursor;
  timeline: OverlayTimelineEntry[];
  updatedAt: number;
}

export interface OverlayCapabilities {
  overlayProtocol: typeof OVERLAY_PROTOCOL_VERSION;
  backend: AgentOverlayBackend;
  capabilities: string[];
  modeLabel: "NATIVE_WINDOW" | "PAGE_ONLY_FALLBACK" | "ELECTRON_SHELL";
}

export interface ControlTaskParams {
  spaceId: number;
  leaseEpoch: number;
  requestId: string;
  command: AgentOverlayCommand;
  capabilityNonce?: string;
}

export interface ControlTaskResult {
  ok: boolean;
  status:
    | "accepted"
    | "rejected_stale_epoch"
    | "rejected_invalid_nonce"
    | "rejected_expired_nonce"
    | "rejected_replayed_nonce"
    | "rejected_invalid_command"
    | "rejected_invalid_transition";
  state: AgentOverlaySnapshot;
  releaseClaim?: boolean;
  cancelQueue?: boolean;
  revokeLease?: boolean;
  closeTargetsAllowed?: boolean;
}

interface NonceRecord {
  nonce: string;
  spaceId: number;
  leaseEpoch: number;
  command?: AgentOverlayCommand;
  expiresAt: number;
  consumed: boolean;
}

interface SpaceOverlayRecord {
  snapshot: AgentOverlaySnapshot;
  lastHintSeq: number;
  lastControlRequestIds: Set<string>;
}

/** Map free-form labels/hints to a safe finite caption enum without leaking secrets. */
export function inferActionKind(
  raw: string | undefined,
): AgentOverlayActionKind {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value || SECRET_PATTERN.test(value)) return "planning";
  if (/click|press|tap|button|submit|点击/.test(value)) return "click";
  if (/type|fill|input|enter|key|输入|填写/.test(value)) return "type";
  if (/scroll|wheel|滚动/.test(value)) return "scroll";
  if (/nav|goto|open|load|browse|浏览|打开/.test(value)) return "navigate";
  if (/plan|wait|think|analyz|分析|思考/.test(value)) return "planning";
  return "planning";
}

export function sanitizeOverlayCaption(
  kind: AgentOverlayActionKind,
  fallback?: string,
): string {
  const mapped = ACTION_CAPTION_MAP[kind];
  if (mapped) return mapped;
  const text = String(fallback ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || SECRET_PATTERN.test(text)) return "";
  return text.slice(0, 24);
}

export function redactTokenText(raw: string | undefined, maxLen = 32): string {
  const text = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (SECRET_PATTERN.test(text)) return "redacted";
  return text.replace(/[^\w.:-]/g, "").slice(0, maxLen) || "unknown";
}

/** Resolve CSS viewport coordinate through frame offsets and zoom exactly once. */
export function mapFramePointToRootCss(input: {
  x: number;
  y: number;
  frameOffsetX?: number;
  frameOffsetY?: number;
  childZoom?: number;
  rootZoom?: number;
  viewportWidth?: number;
  viewportHeight?: number;
}): { x: number; y: number } {
  const ox = Number.isFinite(input.frameOffsetX)
    ? Number(input.frameOffsetX)
    : 0;
  const oy = Number.isFinite(input.frameOffsetY)
    ? Number(input.frameOffsetY)
    : 0;
  const childZoom =
    Number.isFinite(input.childZoom) && Number(input.childZoom) > 0
      ? Number(input.childZoom)
      : 1;
  const rootZoom =
    Number.isFinite(input.rootZoom) && Number(input.rootZoom) > 0
      ? Number(input.rootZoom)
      : 1;
  const scale = childZoom / rootZoom;
  let rx = ox + input.x * scale;
  let ry = oy + input.y * scale;
  if (Number.isFinite(input.viewportWidth) && Number(input.viewportWidth) > 0) {
    rx = Math.min(Math.max(0, rx), Number(input.viewportWidth));
  }
  if (
    Number.isFinite(input.viewportHeight) &&
    Number(input.viewportHeight) > 0
  ) {
    ry = Math.min(Math.max(0, ry), Number(input.viewportHeight));
  }
  return { x: rx, y: ry };
}

export function computeControlsForState(
  state: AgentOverlayState,
  authority: AgentOverlayAuthority,
): AgentOverlayCommand[] {
  if (state === "stopped" || state === "idle") return [];
  if (state === "stopping") return [];
  if (state === "waiting_user" || authority === "user") {
    return ["resume", "stop"];
  }
  if (state === "paused") return ["resume", "takeover", "stop"];
  return ["pause", "takeover", "stop"];
}

export function glowStyleFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AgentOverlayGlowStyle {
  const raw = (env.CAIRN_OVERLAY_GLOW ?? env.EGO_OVERLAY_GLOW ?? "")
    .trim()
    .toLowerCase();
  return raw === "soft" ? "soft" : "crisp";
}

export function overlayFallbackEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.CAIRN_AGENT_OVERLAY ?? env.EGO_AGENT_OVERLAY ?? "")
    .trim()
    .toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/** Generate a 192-bit base64url single-use control capability nonce. */
export function generateOverlayNonce(): string {
  return randomBytes(OVERLAY_NONCE_BYTES).toString("base64url");
}

function safeEqualNonce(actual: string, expected: string): boolean {
  if (!NONCE_REGEX.test(actual) || !NONCE_REGEX.test(expected)) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Bounded per-space latest-wins coalescer (<=30Hz telemetry, non-blocking). */
export class CursorCoalescer {
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private pending = new Map<number, AgentOverlayHintParams>();
  private lastSentAt = new Map<number, number>();

  constructor(
    private send: (hint: AgentOverlayHintParams) => void,
    private minIntervalMs = OVERLAY_CURSOR_MIN_INTERVAL_MS,
    private now: () => number = Date.now,
  ) {}

  push(hint: AgentOverlayHintParams): void {
    const spaceId = hint.spaceId;
    const nowMs = this.now();
    const last = this.lastSentAt.get(spaceId) ?? -Infinity;
    if (nowMs - last >= this.minIntervalMs && !this.timers.has(spaceId)) {
      this.lastSentAt.set(spaceId, nowMs);
      this.send(hint);
      return;
    }
    // Latest-wins overwrite prevents unbounded memory growth and pointer flood.
    this.pending.set(spaceId, hint);
    if (this.timers.has(spaceId)) return;
    const delay = Math.max(1, this.minIntervalMs - Math.max(0, nowMs - last));
    const timer = setTimeout(() => {
      this.timers.delete(spaceId);
      const next = this.pending.get(spaceId);
      this.pending.delete(spaceId);
      if (next) {
        this.lastSentAt.set(spaceId, this.now());
        this.send(next);
      }
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(spaceId, timer);
  }

  flush(spaceId?: number): void {
    const keys = spaceId === undefined ? [...this.pending.keys()] : [spaceId];
    for (const key of keys) {
      const timer = this.timers.get(key);
      if (timer) clearTimeout(timer);
      this.timers.delete(key);
      const next = this.pending.get(key);
      this.pending.delete(key);
      if (next) {
        this.lastSentAt.set(key, this.now());
        this.send(next);
      }
    }
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
  }
}

export interface AgentOverlayMachineOptions {
  backend?: AgentOverlayBackend;
  glowStyle?: AgentOverlayGlowStyle;
  now?: () => number;
}

/**
 * Authoritative host state machine for agent overlay, lease epochs,
 * capability nonces, redacted timeline, and Borrowed Dock safety rules.
 */
export class AgentOverlayStateMachine {
  private readonly now: () => number;
  private backend: AgentOverlayBackend;
  private glowStyle: AgentOverlayGlowStyle;
  private spaces = new Map<number, SpaceOverlayRecord>();
  private nonces = new Map<string, NonceRecord>();
  private listeners = new Set<(snapshot: AgentOverlaySnapshot) => void>();

  constructor(options: AgentOverlayMachineOptions = {}) {
    this.backend = options.backend ?? "page_fallback";
    this.glowStyle = options.glowStyle ?? "crisp";
    this.now = options.now ?? Date.now;
  }

  getCapabilities(): OverlayCapabilities {
    if (this.backend === "native_views") {
      return {
        overlayProtocol: OVERLAY_PROTOCOL_VERSION,
        backend: "native_views",
        modeLabel: "NATIVE_WINDOW",
        capabilities: [
          "window_glow",
          "trusted_controls",
          "clean_capture",
          "native_cursor",
          "orb_timeline",
        ],
      };
    }
    if (this.backend === "electron_shell") {
      return {
        overlayProtocol: OVERLAY_PROTOCOL_VERSION,
        backend: "electron_shell",
        modeLabel: "ELECTRON_SHELL",
        capabilities: [
          "window_glow",
          "trusted_controls",
          "clean_capture",
          "orb_timeline",
        ],
      };
    }
    return {
      overlayProtocol: OVERLAY_PROTOCOL_VERSION,
      backend: "page_fallback",
      modeLabel: "PAGE_ONLY_FALLBACK",
      capabilities: [
        "page_glow_display",
        "virtual_cursor",
        "clean_capture_mutex",
      ],
    };
  }

  setBackend(backend: AgentOverlayBackend): void {
    this.backend = backend;
  }

  onChange(listener: (snapshot: AgentOverlaySnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(snapshot: AgentOverlaySnapshot): void {
    const copy = this.cloneSnapshot(snapshot);
    for (const listener of this.listeners) {
      try {
        listener(copy);
      } catch {
        // Display observers must never abort authoritative state transitions.
      }
    }
  }

  private cloneSnapshot(snap: AgentOverlaySnapshot): AgentOverlaySnapshot {
    return {
      ...snap,
      controls: [...snap.controls],
      cursor: { ...snap.cursor },
      timeline: snap.timeline.map((entry) => ({ ...entry })),
    };
  }

  private ensureRecord(
    spaceId: number,
    defaults?: { title?: string; ownership?: AgentOverlayOwnership },
  ): SpaceOverlayRecord {
    let rec = this.spaces.get(spaceId);
    if (!rec) {
      const nowMs = this.now();
      const snapshot: AgentOverlaySnapshot = {
        overlayProtocol: OVERLAY_PROTOCOL_VERSION,
        backend: this.backend,
        spaceId,
        epoch: 0,
        seq: 0,
        navigationEpoch: 0,
        state: "idle",
        authority: "none",
        ownership: defaults?.ownership ?? "agent",
        reason: "",
        risk: "none",
        title: defaults?.title ?? `Task ${spaceId}`,
        caption: "",
        glowStyle: this.glowStyle,
        controls: [],
        pendingActionCount: 0,
        cursor: {
          x: 0,
          y: 0,
          visible: false,
          space: "root_viewport_css",
          navigationEpoch: 0,
          ripple: false,
        },
        timeline: [],
        updatedAt: nowMs,
      };
      rec = {
        snapshot,
        lastHintSeq: 0,
        lastControlRequestIds: new Set(),
      };
      this.spaces.set(spaceId, rec);
    } else {
      rec.snapshot.backend = this.backend;
      if (defaults?.title) rec.snapshot.title = defaults.title.slice(0, 80);
      if (defaults?.ownership) rec.snapshot.ownership = defaults.ownership;
    }
    return rec;
  }

  getState(spaceId: number): AgentOverlaySnapshot {
    return this.cloneSnapshot(this.ensureRecord(spaceId).snapshot);
  }

  listStates(): AgentOverlaySnapshot[] {
    return [...this.spaces.values()].map((r) => this.cloneSnapshot(r.snapshot));
  }

  /** Activate or advance an agent lease explicitly (e.g. create/claim/fresh approval). */
  grantLease(
    spaceId: number,
    opts: {
      title?: string;
      ownership?: AgentOverlayOwnership;
      state?: "planning" | "acting";
      reason?: string;
      isReconnect?: boolean;
    } = {},
  ): { granted: boolean; snapshot: AgentOverlaySnapshot } {
    const rec = this.ensureRecord(spaceId, {
      title: opts.title,
      ownership: opts.ownership,
    });
    const snap = rec.snapshot;
    // Hard invariant: reconnect must never steal a lease held by the user.
    if (
      opts.isReconnect &&
      (snap.authority === "user" ||
        snap.state === "waiting_user" ||
        snap.state === "paused" ||
        snap.state === "stopping" ||
        snap.state === "stopped")
    ) {
      return { granted: false, snapshot: this.cloneSnapshot(snap) };
    }
    snap.epoch += 1;
    snap.seq += 1;
    rec.lastHintSeq = 0;
    snap.state = opts.state ?? "planning";
    snap.authority = "agent";
    snap.ownership = opts.ownership ?? snap.ownership;
    snap.risk = "none";
    snap.reason = opts.reason ?? "";
    snap.caption = ACTION_CAPTION_MAP.planning;
    snap.controls = computeControlsForState(snap.state, snap.authority);
    snap.updatedAt = this.now();
    this.emit(snap);
    return { granted: true, snapshot: this.cloneSnapshot(snap) };
  }

  setNavigationEpoch(spaceId: number, navigationEpoch: number): void {
    const rec = this.ensureRecord(spaceId);
    if (
      !Number.isSafeInteger(navigationEpoch) ||
      navigationEpoch <= rec.snapshot.navigationEpoch
    ) {
      return;
    }
    rec.snapshot.navigationEpoch = navigationEpoch;
    rec.snapshot.cursor.visible = false;
    rec.snapshot.cursor.ripple = false;
    rec.snapshot.seq += 1;
    rec.snapshot.updatedAt = this.now();
    this.emit(rec.snapshot);
  }

  setRiskState(
    spaceId: number,
    risk: AgentOverlayRisk,
    reason = "",
  ): AgentOverlaySnapshot {
    if (!VALID_RISKS.has(risk)) risk = "none";
    const rec = this.ensureRecord(spaceId);
    const snap = rec.snapshot;
    snap.risk = risk;
    if (risk !== "none") {
      snap.state = "waiting_user";
      snap.authority = "user";
      snap.reason = reason || `${risk}_verification_required`;
      snap.cursor.visible = false;
      snap.cursor.ripple = false;
    } else if (reason) {
      snap.reason = reason;
    }
    snap.seq += 1;
    snap.controls = computeControlsForState(snap.state, snap.authority);
    snap.updatedAt = this.now();
    this.emit(snap);
    return this.cloneSnapshot(snap);
  }

  setPendingActionCount(spaceId: number, count: number): AgentOverlaySnapshot {
    const rec = this.ensureRecord(spaceId);
    const next = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    rec.snapshot.pendingActionCount = next;
    if (rec.snapshot.state === "stopping" && next === 0) {
      rec.snapshot.state = "stopped";
      rec.snapshot.authority = "none";
      rec.snapshot.reason = "stopped";
      rec.snapshot.caption = "";
      rec.snapshot.cursor.visible = false;
      rec.snapshot.cursor.ripple = false;
      rec.snapshot.controls = [];
    }
    rec.snapshot.seq += 1;
    rec.snapshot.updatedAt = this.now();
    this.emit(rec.snapshot);
    return this.cloneSnapshot(rec.snapshot);
  }

  /** Gate agent mutation inputs: paused, waiting_user, stopping, stopped deny new dispatch. */
  canDispatchAgentInput(spaceId: number): boolean {
    const rec = this.spaces.get(spaceId);
    if (!rec) return true; // spaces without explicit overlay lease stay allowed unless revoked
    const { state, authority } = rec.snapshot;
    if (
      state === "paused" ||
      state === "waiting_user" ||
      state === "stopping" ||
      state === "stopped"
    ) {
      return false;
    }
    return authority !== "user";
  }

  /** Low-privilege telemetry hint: never creates a lease or mutates trusted risk/ownership. */
  applyHint(hint: AgentOverlayHintParams): {
    accepted: boolean;
    reason?: string;
    snapshot: AgentOverlaySnapshot;
  } {
    const rec = this.ensureRecord(hint.spaceId);
    const snap = rec.snapshot;

    if (
      !Number.isSafeInteger(hint.leaseEpoch) ||
      hint.leaseEpoch !== snap.epoch
    ) {
      return {
        accepted: false,
        reason: "stale_epoch",
        snapshot: this.cloneSnapshot(snap),
      };
    }
    if (!Number.isSafeInteger(hint.seq) || hint.seq <= rec.lastHintSeq) {
      return {
        accepted: false,
        reason: "out_of_order_seq",
        snapshot: this.cloneSnapshot(snap),
      };
    }
    if (
      snap.authority !== "agent" ||
      !this.canDispatchAgentInput(hint.spaceId)
    ) {
      return {
        accepted: false,
        reason: "agent_not_in_control",
        snapshot: this.cloneSnapshot(snap),
      };
    }

    const action = hint.action;
    if (action) {
      if (!VALID_ACTION_KINDS.has(action.kind)) {
        return {
          accepted: false,
          reason: "invalid_action_kind",
          snapshot: this.cloneSnapshot(snap),
        };
      }
      if (
        action.navigationEpoch !== undefined &&
        (!Number.isSafeInteger(action.navigationEpoch) ||
          action.navigationEpoch < snap.navigationEpoch)
      ) {
        return {
          accepted: false,
          reason: "stale_navigation_epoch",
          snapshot: this.cloneSnapshot(snap),
        };
      }
      if (action.point) {
        if (
          !Number.isFinite(action.point.x) ||
          !Number.isFinite(action.point.y) ||
          action.point.x < 0 ||
          action.point.y < 0
        ) {
          return {
            accepted: false,
            reason: "invalid_point",
            snapshot: this.cloneSnapshot(snap),
          };
        }
        snap.cursor = {
          x: action.point.x,
          y: action.point.y,
          visible: true,
          space: action.point.space,
          navigationEpoch: action.navigationEpoch ?? snap.navigationEpoch,
          ripple: action.phase === "success" && action.kind === "click",
        };
      }
      snap.caption = sanitizeOverlayCaption(action.kind);
      if (
        action.phase === "dispatch" ||
        action.phase === "success" ||
        action.phase === "fail"
      ) {
        snap.timeline.push({
          seq: hint.seq,
          tsMs: this.now(),
          kind: action.kind,
          phase: action.phase,
          targetType: redactTokenText(action.targetType || "element", 24),
          resultCode: redactTokenText(
            action.resultCode ||
              (action.phase === "dispatch" ? "pending" : action.phase),
            24,
          ),
          durationMs: Number.isFinite(action.durationMs)
            ? Math.max(0, Math.round(Number(action.durationMs)))
            : 0,
        });
        if (snap.timeline.length > OVERLAY_MAX_TIMELINE_ENTRIES) {
          snap.timeline.splice(
            0,
            snap.timeline.length - OVERLAY_MAX_TIMELINE_ENTRIES,
          );
        }
      }
    }

    if (
      hint.stateHint &&
      (hint.stateHint === "planning" || hint.stateHint === "acting")
    ) {
      snap.state = hint.stateHint;
      if (hint.stateHint === "planning" && !action) {
        snap.caption = ACTION_CAPTION_MAP.planning;
      }
    }
    rec.lastHintSeq = hint.seq;
    snap.seq += 1;
    snap.controls = computeControlsForState(snap.state, snap.authority);
    snap.updatedAt = this.now();
    this.emit(snap);
    return { accepted: true, snapshot: this.cloneSnapshot(snap) };
  }

  issueControlNonce(
    spaceId: number,
    opts: { command?: AgentOverlayCommand; ttlMs?: number } = {},
  ): { nonce: string; leaseEpoch: number; expiresAt: number } {
    const rec = this.ensureRecord(spaceId);
    const ttl = Math.min(
      Math.max(100, Math.floor(opts.ttlMs ?? OVERLAY_NONCE_MAX_TTL_MS)),
      OVERLAY_NONCE_MAX_TTL_MS,
    );
    const nonce = generateOverlayNonce();
    const expiresAt = this.now() + ttl;
    this.nonces.set(nonce, {
      nonce,
      spaceId,
      leaseEpoch: rec.snapshot.epoch,
      command: opts.command,
      expiresAt,
      consumed: false,
    });
    return { nonce, leaseEpoch: rec.snapshot.epoch, expiresAt };
  }

  /** Verify & consume a single-use capability nonce. */
  private verifyNonce(params: ControlTaskParams): ControlTaskResult["status"] {
    const raw = params.capabilityNonce;
    if (typeof raw !== "string" || !NONCE_REGEX.test(raw)) {
      return "rejected_invalid_nonce";
    }
    let matched: NonceRecord | undefined;
    for (const entry of this.nonces.values()) {
      if (safeEqualNonce(raw, entry.nonce)) {
        matched = entry;
        break;
      }
    }
    if (!matched) return "rejected_invalid_nonce";
    if (matched.consumed) return "rejected_replayed_nonce";
    if (this.now() > matched.expiresAt) {
      matched.consumed = true;
      return "rejected_expired_nonce";
    }
    if (matched.spaceId !== params.spaceId) return "rejected_invalid_nonce";
    if (matched.leaseEpoch !== params.leaseEpoch) return "rejected_stale_epoch";
    if (matched.command && matched.command !== params.command) {
      return "rejected_invalid_nonce";
    }
    matched.consumed = true;
    return "accepted";
  }

  /**
   * Authoritative control action handler (`pause`, `resume`, `takeover`, `stop`).
   * Trusted Chrome / Host CLI callers pass `trustedDirect: true` (no DOM nonce required).
   */
  controlTask(
    params: ControlTaskParams,
    opts: { trustedDirect?: boolean } = {},
  ): ControlTaskResult {
    const rec = this.ensureRecord(params.spaceId);
    const snap = rec.snapshot;

    if (!VALID_COMMANDS.has(params.command)) {
      return {
        ok: false,
        status: "rejected_invalid_command",
        state: this.cloneSnapshot(snap),
      };
    }
    if (
      !Number.isSafeInteger(params.leaseEpoch) ||
      params.leaseEpoch !== snap.epoch
    ) {
      return {
        ok: false,
        status: "rejected_stale_epoch",
        state: this.cloneSnapshot(snap),
      };
    }
    if (params.requestId && rec.lastControlRequestIds.has(params.requestId)) {
      return {
        ok: false,
        status: "rejected_replayed_nonce",
        state: this.cloneSnapshot(snap),
      };
    }
    if (!opts.trustedDirect) {
      const nonceStatus = this.verifyNonce(params);
      if (nonceStatus !== "accepted") {
        return {
          ok: false,
          status: nonceStatus,
          state: this.cloneSnapshot(snap),
        };
      }
    }
    if (params.requestId) {
      rec.lastControlRequestIds.add(params.requestId);
      if (rec.lastControlRequestIds.size > 256) {
        const first = rec.lastControlRequestIds.values().next().value;
        if (first !== undefined) rec.lastControlRequestIds.delete(first);
      }
    }

    const isBorrowedUser = snap.ownership === "user";
    let releaseClaim = false;
    let cancelQueue = false;
    let revokeLease = false;
    let closeTargetsAllowed = false;

    if (params.command === "pause") {
      if (snap.state !== "planning" && snap.state !== "acting") {
        return {
          ok: false,
          status: "rejected_invalid_transition",
          state: this.cloneSnapshot(snap),
        };
      }
      snap.state = "paused";
      snap.reason = "paused_by_user";
      snap.cursor.ripple = false;
    } else if (params.command === "resume") {
      if (snap.state !== "paused" && snap.state !== "waiting_user") {
        return {
          ok: false,
          status: "rejected_invalid_transition",
          state: this.cloneSnapshot(snap),
        };
      }
      snap.epoch += 1;
      rec.lastHintSeq = 0;
      snap.state = "planning";
      snap.authority = "agent";
      snap.risk = "none";
      snap.reason = "resumed_by_user";
      snap.caption = ACTION_CAPTION_MAP.planning;
    } else if (params.command === "takeover") {
      snap.epoch += 1;
      rec.lastHintSeq = 0;
      snap.state = "waiting_user";
      snap.authority = "user";
      snap.reason = "manual_takeover";
      snap.caption = "";
      snap.cursor.visible = false;
      snap.cursor.ripple = false;
      revokeLease = true;
    } else if (params.command === "stop") {
      snap.epoch += 1;
      rec.lastHintSeq = 0;
      snap.cursor.visible = false;
      snap.cursor.ripple = false;
      cancelQueue = true;
      revokeLease = true;
      if (isBorrowedUser) {
        releaseClaim = true;
        closeTargetsAllowed = false;
      } else {
        closeTargetsAllowed = true;
      }
      if (snap.pendingActionCount > 0) {
        snap.state = "stopping";
        snap.authority = "none";
        snap.reason = "stopping_inflight_actions";
        snap.caption = "";
      } else {
        snap.state = "stopped";
        snap.authority = "none";
        snap.reason = isBorrowedUser
          ? "released_user_window"
          : "stopped_by_user";
        snap.caption = "";
      }
    }

    snap.seq += 1;
    snap.controls = computeControlsForState(snap.state, snap.authority);
    snap.updatedAt = this.now();
    this.emit(snap);
    return {
      ok: true,
      status: "accepted",
      state: this.cloneSnapshot(snap),
      releaseClaim,
      cancelQueue,
      revokeLease,
      closeTargetsAllowed,
    };
  }

  deleteSpace(spaceId: number): void {
    this.spaces.delete(spaceId);
    for (const [key, entry] of this.nonces) {
      if (entry.spaceId === spaceId) this.nonces.delete(key);
    }
  }
}

export function isValidOverlayState(
  value: unknown,
): value is AgentOverlayState {
  return (
    typeof value === "string" && VALID_STATES.has(value as AgentOverlayState)
  );
}

/**
 * Pure display-only Shadow DOM script for PAGE_ONLY_FALLBACK mode.
 * Never mounts interactive auth/stop buttons inside the webpage DOM.
 */
export function buildAgentOverlayFallbackScript(
  snapshot: AgentOverlaySnapshot,
): string {
  const safeJson = JSON.stringify({
    state: snapshot.state,
    risk: snapshot.risk,
    title: snapshot.title.slice(0, 64),
    caption: snapshot.caption.slice(0, 24),
    pending: snapshot.pendingActionCount,
    glowStyle: snapshot.glowStyle,
    cursor: snapshot.cursor,
    modeLabel: "PAGE_ONLY_FALLBACK",
  })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const t = AGENT_OVERLAY_TOKENS;
  const css = [
    `:host{all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;display:block;font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif}`,
    `.c-glow{position:fixed;inset:0;pointer-events:none;box-sizing:border-box}`,
    `.c-capsule{position:fixed;left:50%;bottom:${t.capsule.bottomOffsetDip}px;transform:translateX(-50%);display:flex;align-items:center;gap:12px;height:${t.capsule.heightDip}px;max-width:min(${t.capsule.maxWidthDip}px,calc(100vw - 24px));padding:0 18px;border-radius:${t.capsule.radiusDip}px;background:${t.capsule.bgRgba};border:1px solid ${t.capsule.borderRgba};color:#F4F6FA;-webkit-backdrop-filter:blur(${t.capsule.blurDip}px);backdrop-filter:blur(${t.capsule.blurDip}px);box-shadow:0 12px 32px rgba(0,0,0,0.42);pointer-events:none;box-sizing:border-box;white-space:nowrap}`,
    `.c-dot{width:8px;height:8px;border-radius:999px;flex:none;animation:c-pulse 1.6s ease-in-out infinite}`,
    `.c-meta{display:flex;flex-direction:column;min-width:0;line-height:1.2}`,
    `.c-title{font-size:13px;font-weight:600;max-width:260px;overflow:hidden;text-overflow:ellipsis}`,
    `.c-sub{font-size:11px;color:#93C5FD;font-weight:500}`,
    `.c-tag{padding:2px 8px;border-radius:999px;font-size:10px;font-weight:600;letter-spacing:0.04em;background:rgba(255,255,255,0.08);color:#CBD5E1;border:1px solid rgba(255,255,255,0.14)}`,
    `.c-cursor{position:fixed;left:0;top:0;width:${t.cursor.sizeDip}px;height:${t.cursor.sizeDip}px;pointer-events:none;transform-origin:top left;transition:transform ${t.cursor.transitionMs}ms ${t.cursor.easing},opacity 120ms ease;will-change:transform}`,
    `.c-pill{position:fixed;left:0;top:0;height:${t.actionPill.heightDip}px;line-height:${t.actionPill.heightDip}px;padding:0 10px;border-radius:999px;background:rgba(255,255,255,0.94);color:#0F172A;font-size:12px;font-weight:600;box-shadow:0 6px 16px rgba(15,23,42,0.2);pointer-events:none;white-space:nowrap;transition:transform ${t.cursor.transitionMs}ms ${t.cursor.easing},opacity 120ms ease}`,
    `.c-ripple{position:fixed;left:0;top:0;width:28px;height:28px;margin:-14px 0 0 -14px;border-radius:999px;border:2px solid #37B8FF;pointer-events:none;opacity:0;animation:c-ripple ${t.cursor.rippleMs}ms ease-out forwards}`,
    `@keyframes c-pulse{0%,100%{opacity:.55}50%{opacity:1}}`,
    `@keyframes c-ripple{from{opacity:.85;transform:scale(.4)}to{opacity:0;transform:scale(1.6)}}`,
    `@media (prefers-reduced-motion:reduce){.c-dot,.c-cursor,.c-pill,.c-ripple{animation:none!important;transition:none!important}}`,
  ].join("");

  return `(() => {
  const data = ${safeJson};
  const scope = typeof window !== "undefined" ? window : globalThis;
  const doc = scope.document;
  if (!doc || !doc.documentElement || scope.self !== scope.top) return false;
  const HOST_KEY = "__cairnAgentOverlayHost";
  const HIDDEN_ATTR = "data-cairn-hidden";
  let host = scope[HOST_KEY];
  if (!host || !host.isConnected) {
    host = doc.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const root = host.attachShadow({ mode: "closed" });
    const style = doc.createElement("style");
    style.textContent = ${JSON.stringify(css)};
    const glow = doc.createElement("div");
    glow.className = "c-glow";
    const capsule = doc.createElement("div");
    capsule.className = "c-capsule";
    const dot = doc.createElement("span");
    dot.className = "c-dot";
    const meta = doc.createElement("div");
    meta.className = "c-meta";
    const title = doc.createElement("span");
    title.className = "c-title";
    const sub = doc.createElement("span");
    sub.className = "c-sub";
    meta.append(title, sub);
    const tag = doc.createElement("span");
    tag.className = "c-tag";
    capsule.append(dot, meta, tag);
    const cursor = doc.createElement("div");
    cursor.className = "c-cursor";
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "${t.cursor.sizeDip}");
    svg.setAttribute("height", "${t.cursor.sizeDip}");
    const path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M4 2L20 12L12.5 13.5L9.5 21L4 2Z");
    path.setAttribute("fill", "#0F172A");
    path.setAttribute("stroke", "#E0F2FE");
    path.setAttribute("stroke-width", "1.6");
    svg.appendChild(path);
    cursor.appendChild(svg);
    const pill = doc.createElement("div");
    pill.className = "c-pill";
    root.append(style, glow, capsule, cursor, pill);
    host.__cairnRefs = { root, glow, dot, title, sub, tag, cursor, pill };
    doc.documentElement.appendChild(host);
    scope[HOST_KEY] = host;
  }
  if (host.getAttribute(HIDDEN_ATTR) === "1") return true;
  if (data.state === "idle" || data.state === "stopped") {
    host.style.display = "none";
    return true;
  }
  host.style.display = "block";
  const r = host.__cairnRefs;
  const warn = data.state === "waiting_user" || data.state === "paused" || data.risk !== "none";
  const color = warn ? "${t.glow.warnColor}" : data.state === "stopping" ? "${t.glow.dangerColor}" : "${t.glow.innerColor}";
  const spread = data.glowStyle === "soft" ? ${t.glow.softSpreadDip} : ${t.glow.outerSpreadDip};
  const alpha = data.glowStyle === "soft" ? ${t.glow.softAlpha} : ${t.glow.outerAlpha};
  r.glow.style.boxShadow = warn
    ? "inset 0 0 0 ${t.glow.innerRimDip}px rgba(245,176,65,0.55), inset 0 0 " + spread + "px rgba(245,176,65," + alpha + ")"
    : "inset 0 0 0 ${t.glow.innerRimDip}px rgba(55,184,255,0.55), inset 0 0 " + spread + "px rgba(56,109,255," + alpha + ")";
  r.dot.style.background = color;
  r.title.textContent = data.title;
  const statusMap = {
    planning: "正在分析",
    acting: data.caption || "Agent 正在控制",
    paused: "已暂停 · 保留任务",
    waiting_user: data.risk !== "none" ? "等待人工处理 (" + data.risk + ")" : "等待人工接管",
    stopping: "正在停止 (" + data.pending + " 项在途)"
  };
  r.sub.textContent = statusMap[data.state] || "Agent 正在控制";
  r.sub.style.color = warn ? "#FDE68A" : data.state === "stopping" ? "#FDA4AF" : "#93C5FD";
  r.tag.textContent = data.risk !== "none" ? data.risk.toUpperCase() : data.modeLabel;
  const cur = data.cursor;
  if (cur && cur.visible) {
    const vw = scope.innerWidth || 1280;
    const vh = scope.innerHeight || 720;
    const cx = Math.min(Math.max(0, cur.x), vw - ${t.cursor.sizeDip});
    const cy = Math.min(Math.max(0, cur.y), vh - ${t.cursor.sizeDip});
    r.cursor.style.opacity = "1";
    r.cursor.style.transform = "translate3d(" + cx + "px," + cy + "px,0)";
    if (data.caption) {
      const px = Math.min(Math.max(8, cx + ${t.actionPill.offsetDip + 10}), Math.max(8, vw - 140));
      const py = Math.min(Math.max(8, cy + ${t.actionPill.offsetDip + 6}), Math.max(8, vh - 40));
      r.pill.style.opacity = "1";
      r.pill.textContent = data.caption;
      r.pill.style.transform = "translate3d(" + px + "px," + py + "px,0)";
    } else {
      r.pill.style.opacity = "0";
    }
    if (cur.ripple) {
      const ring = doc.createElement("div");
      ring.className = "c-ripple";
      ring.style.transform = "translate3d(" + cx + "px," + cy + "px,0)";
      r.root.appendChild(ring);
      setTimeout(() => { try { ring.remove(); } catch {} }, ${t.cursor.rippleMs + 40});
    }
  } else {
    r.cursor.style.opacity = "0";
    r.pill.style.opacity = "0";
  }
  const obsKey = "__cairnAgentOverlayObs";
  if (!scope[obsKey] && typeof MutationObserver === "function") {
    let lastHeal = 0;
    let healing = false;
    const obs = new MutationObserver(() => {
      if (healing || !host || host.isConnected) return;
      const now = Date.now();
      if (now - lastHeal < ${OVERLAY_MUTATION_THROTTLE_MS}) return;
      healing = true;
      lastHeal = now;
      try {
        if (doc.documentElement && host.getAttribute(HIDDEN_ATTR) !== "1") {
          doc.documentElement.appendChild(host);
        }
      } catch {} finally {
        healing = false;
      }
    });
    obs.observe(doc.documentElement, { childList: true });
    scope[obsKey] = obs;
  }
  return true;
})();`;
}

export function buildAgentOverlaySetHiddenScript(hidden: boolean): string {
  const flag = hidden ? "1" : "0";
  return `(() => {
  const scope = typeof window !== "undefined" ? window : globalThis;
  const host = scope.__cairnAgentOverlayHost;
  if (!host) return { present: false, hidden: true };
  host.setAttribute("data-cairn-hidden", "${flag}");
  host.style.display = ${hidden ? '"none"' : '"block"'};
  if (typeof host.getBoundingClientRect === "function") host.getBoundingClientRect();
  return {
    present: true,
    hidden: host.style.display === "none" && host.getAttribute("data-cairn-hidden") === "1"
  };
})();`;
}

export function buildAgentOverlayTeardownScript(): string {
  return `(() => {
  const scope = typeof window !== "undefined" ? window : globalThis;
  const host = scope.__cairnAgentOverlayHost;
  if (host) {
    try { host.remove(); } catch {}
    try { delete scope.__cairnAgentOverlayHost; } catch {}
  }
  const obs = scope.__cairnAgentOverlayObs;
  if (obs) {
    try { obs.disconnect(); } catch {}
    try { delete scope.__cairnAgentOverlayObs; } catch {}
  }
  return true;
})();`;
}

/**
 * Capture mutex guaranteeing fallback overlay is hidden and verified before
 * Page.captureScreenshot executes. Never trusts bare rAF as sole proof.
 */
export async function runWithCleanOverlayCapture<T>(opts: {
  overlayActive: boolean;
  hideAndVerify: () => Promise<{ verified: boolean }>;
  restore: () => Promise<void>;
  capture: () => Promise<T>;
}): Promise<T> {
  if (!opts.overlayActive) return opts.capture();
  let hidden = false;
  try {
    const check = await opts.hideAndVerify();
    if (!check?.verified) {
      throw Object.assign(
        new Error(
          "Fallback overlay could not be verified hidden before capture",
        ),
        { error_code: "CAPTURE_OVERLAY_UNVERIFIED" },
      );
    }
    hidden = true;
    return await opts.capture();
  } finally {
    if (hidden) {
      await opts.restore().catch(() => {});
    }
  }
}
