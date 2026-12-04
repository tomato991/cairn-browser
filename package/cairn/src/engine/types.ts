import type { CookieRecord } from "../linux/cookies.js";
import type { StorageState } from "../security/storage-state.js";

/**
 * Pluggable browser kernel identifier.
 *
 * - `fast-http`: Tier-0 built-in zero-Chrome HTTP/2 + streaming HTML/DOM engine.
 * - `chrome-cdp`: Tier-1 local Chrome / Chrome for Testing over CDP pipe.
 * - `firefox-bidi`: Optional out-of-process WebDriver BiDi adapter.
 * - `remote-cdp`: Optional out-of-process remote browser / human VNC pool.
 * - `external-proc`: Out-of-process third-party engine over IPC (license firewall).
 */
export type EngineKind =
  | "fast-http"
  | "chrome-cdp"
  | "firefox-bidi"
  | "remote-cdp"
  | "external-proc";

export type EnginePreference = "auto" | EngineKind;

export interface EngineCapabilities {
  javascript: boolean;
  screenshots: boolean;
  webgl: boolean;
  authInteractive: boolean;
  softNavigation: boolean;
  cowFork: boolean;
  nativeTaint: boolean;
  zeroCopyDelta: boolean;
}

export type EscalationReason =
  | "waf_challenge"
  | "canvas_or_webgl"
  | "js_hydration_required"
  | "empty_interactive_tree"
  | "rich_editor"
  | "human_gate"
  | "unsupported_api"
  | "policy_override"
  | "explicit";

export type TaintSource =
  | "network-3p"
  | "url-param"
  | "cross-origin-msg"
  | "user-input"
  | "dom-hidden";

export interface TaintLabel {
  source: TaintSource;
  origin: string;
  confidence: number;
  snippet?: string;
}

export interface DirtyInputDraft {
  stableAnchor: {
    id?: string;
    name?: string;
    role?: string;
    labelText?: string;
    cssPath: string;
  };
  inputType: "text" | "checkbox" | "radio" | "select" | "contenteditable";
  value: string | boolean | string[];
  isSensitive?: boolean;
}

export interface EphemeralDomDraft {
  focusedSelector?: string;
  scrollPosition: { x: number; y: number };
  dirtyInputs: DirtyInputDraft[];
}

export interface TaintManifestEntry {
  selectorOrTextHash: string;
  labels: TaintLabel[];
}

/**
 * Engine-agnostic portable state packet used for stateful handoff / escalation
 * between a lightweight Tier-0 kernel and a full Chrome/BiDi engine.
 */
export interface PortableSessionBundle {
  schemaVersion: "1.0";
  sourceEngine: EngineKind;
  timestampMs: number;
  currentUrl: string;
  referrer?: string;
  proxyBindingId?: string;
  historyStack: Array<{ url: string; title: string; stateJson?: string }>;
  viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    userAgent: string;
  };
  cookies: CookieRecord[];
  storage: StorageState;
  ephemeralDomDraft: EphemeralDomDraft;
  taintManifest: TaintManifestEntry[];
}

export interface EscalationSentinelResult {
  shouldEscalate: boolean;
  reason?: EscalationReason;
  confidence: number;
  detail: string;
  signals: string[];
  recommendedTarget: EngineKind;
}

export interface EngineRouteDecision {
  selected: EngineKind;
  reason: string;
  preFlight: boolean;
}

export interface SemanticNode {
  ref: number;
  role: string;
  name: string;
  tag: string;
  id?: string;
  inputName?: string;
  inputType?: string;
  value?: string;
  checked?: boolean;
  href?: string;
  placeholder?: string;
  disabled?: boolean;
  hidden?: boolean;
  tainted?: boolean;
  cssPath: string;
}

export interface EngineSnapshotOptions {
  mode?: "full" | "interactive" | "text";
  maxTokens?: number;
  budgetKb?: number;
  sinceEpoch?: number;
  includeTaint?: boolean;
}

export interface EngineSnapshotResult {
  engine: EngineKind;
  epoch: number;
  url: string;
  title: string;
  text: string;
  nodes: SemanticNode[];
  delta?: {
    baseEpoch: number;
    added: number;
    removed: number;
    changed: number;
    diffText: string;
  };
  taintFlags: TaintLabel[];
  escalationHint?: EscalationSentinelResult;
  elapsedMs: number;
  estimatedTokens: number;
  truncated?: boolean;
}

export type SemanticActionKind =
  | "click"
  | "fill"
  | "select"
  | "check"
  | "submit"
  | "press"
  | "scroll";

export interface SemanticActionCommand {
  kind: SemanticActionKind;
  target: string;
  value?: string | boolean;
  key?: string;
}

export interface EngineActionOutcome {
  ok: boolean;
  engine: EngineKind;
  url: string;
  epoch: number;
  requiresEscalation?: EscalationSentinelResult;
  detail?: string;
  elapsedMs: number;
}

export interface EngineNavigateResult {
  engine: EngineKind;
  url: string;
  status: number;
  title: string;
  epoch: number;
  elapsedMs: number;
  headers?: Record<string, string>;
  escalation?: EscalationSentinelResult;
}

export interface EngineNetworkEntry {
  id: string;
  method: string;
  url: string;
  status?: number;
  mime?: string;
  type?: string;
  size?: number;
  finished?: boolean;
  error?: string;
}
