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
  | "worker-spa"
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
  layout2d?: boolean;
  quiescence?: boolean;
  processIsolated?: boolean;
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
  "network-3p" | "url-param" | "cross-origin-msg" | "user-input" | "dom-hidden";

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

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type QuiescenceReason =
  "settled" | "timeout" | "aborted" | "not_applicable";

export interface QuiescenceMetrics {
  waitedMs: number;
  pendingFetchesAtSettle: number;
  mutationsSettled: boolean;
  softNavigated: boolean;
  reason: QuiescenceReason;
  timersDrained?: number;
  quietWindowMs?: number;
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
  boundingBox?: BoundingBox;
  occluded?: boolean;
  occludedBy?: string;
  taintSources?: TaintSource[];
}

export interface EngineSnapshotOptions {
  mode?: "full" | "interactive" | "text";
  maxTokens?: number;
  budgetKb?: number;
  sinceEpoch?: number;
  includeTaint?: boolean;
  includeLayout?: boolean;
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
  "click" | "fill" | "select" | "check" | "submit" | "press" | "scroll";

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
  quiescence?: QuiescenceMetrics;
  occludedBy?: string;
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
  quiescence?: QuiescenceMetrics;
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

export interface LayoutTreeNode {
  uid: string;
  tag: string;
  role?: string;
  cssPath?: string;
  ref?: number;
  text?: string;
  style: Record<string, string>;
  attrs?: Record<string, string>;
  children: LayoutTreeNode[];
}

export interface LayoutViewport {
  width: number;
  height: number;
  scrollX?: number;
  scrollY?: number;
}

export interface LayoutNodeMetrics {
  uid: string;
  box: BoundingBox;
  documentBox: BoundingBox;
  contentBox: BoundingBox;
  offsetWidth: number;
  offsetHeight: number;
  offsetTop: number;
  offsetLeft: number;
  visible: boolean;
  effectiveOpacity: number;
  fontSizePx: number;
  zIndex: number;
  stackingContextId: string;
  pointerEventsNone: boolean;
  occluded: boolean;
  occludedBy?: string;
  hiddenTaintReasons: string[];
}

export interface HiddenTextTaintHit {
  uid: string;
  cssPath: string;
  text: string;
  reasons: string[];
  taintSource: "dom-hidden";
}

export interface LayoutComputationResult {
  nodes: Map<string, LayoutNodeMetrics>;
  occludedIds: string[];
  hiddenTaints: HiddenTextTaintHit[];
  contentWidth: number;
  contentHeight: number;
}

export interface WorkerSpaOptions {
  isolationMode?: "process" | "thread";
  poolSize?: number;
  maxWorkers?: number;
  maxOldSpaceMb?: number;
  scriptTimeoutMs?: number;
  wallClockTimeoutMs?: number;
  quiescenceWindowMs?: number;
  quiescenceTimeoutMs?: number;
  strictQuiescenceWallClock?: boolean;
  shortTimerThresholdMs?: number;
  maxScripts?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  userAgent?: string;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  blockOccludedClicks?: boolean;
  workerScriptPath?: string;
  maxNavigationsPerWorker?: number;
  recycleRssMb?: number;
  idleWorkerTtlMs?: number;
}

export type ExternalProcTransport =
  | {
      mode: "stdio";
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    }
  | {
      mode: "unix";
      socketPath: string;
      command?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    };

export interface ExternalProcOptions {
  displayName?: string;
  transport: ExternalProcTransport;
  rpcTimeoutMs?: number;
  startupTimeoutMs?: number;
  maxLineBytes?: number;
  maxRestarts?: number;
  capabilities?: Partial<EngineCapabilities>;
}

export type WriteBarrierMode = "block" | "record" | "allow";

export interface WriteBarrierPolicy {
  mode: WriteBarrierMode;
  mutatingMethods?: readonly string[];
  allowUrlPatterns?: readonly (string | RegExp)[];
  syntheticStatus?: number;
  syntheticBody?: Record<string, unknown>;
  maxStoredBodyBytes?: number;
  maxLedgerEntries?: number;
}

export interface ForkOptions {
  writeBarrier?: WriteBarrierMode;
  writeBarrierPolicy?: Partial<WriteBarrierPolicy>;
  speculativeBranchId?: string;
}

export interface BlockedMutationRecord {
  id: string;
  method: string;
  url: string;
  timestampMs: number;
  reason: string;
  bodyBytes: number;
  headers?: Record<string, string>;
  status: "blocked" | "recorded" | "committed" | "discarded";
  syntheticStatus?: number;
  branchId?: string;
}

export type InterceptedMutation = BlockedMutationRecord;

export interface ForkWriteBarrierReport {
  branchId: string;
  parentPageId?: string;
  policy: WriteBarrierMode;
  active: boolean;
  discarded: boolean;
  blockedCount: number;
  recordedCount: number;
  committedCount: number;
  mutations: BlockedMutationRecord[];
}

export interface WriteBarrierCommitResult {
  branchId: string;
  committed: number;
  failed: number;
  outcomes: Array<{
    id: string;
    method: string;
    url: string;
    ok: boolean;
    status?: number;
    error?: string;
  }>;
}

export interface CausalApiTapEvent {
  id: string;
  stepIndex: number;
  method: string;
  url: string;
  normalizedUrlPattern: string;
  status?: number;
  mime?: string;
  startedAtMs: number;
  latencyMs: number;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  responseBodyPreview?: string;
  responseSchema?: Record<string, unknown>;
  isMutation: boolean;
  isGraphql?: boolean;
  graphqlOperation?: string;
}

export interface CausalStepTrace {
  stepIndex: number;
  action: SemanticActionCommand;
  pageUrlBefore: string;
  pageUrlAfter: string;
  startedAtMs: number;
  endedAtMs: number;
  elapsedMs: number;
  outcomeOk: boolean;
  triggeredRequests: CausalApiTapEvent[];
  inferredInputValues?: Record<string, string>;
}

export interface DistilledApiStep {
  id: string;
  stepIndex: number;
  sourceActionKind: SemanticActionKind;
  method: string;
  urlTemplate: string;
  headersTemplate: Record<string, string>;
  bodyTemplate?: string;
  expectedStatus: number;
  responseSchema?: Record<string, unknown>;
  extractors?: Array<{ name: string; jsonPath: string }>;
  usesCookieJar: boolean;
}

export interface DistilledApiPlaybook {
  schemaVersion: "1.0";
  id: string;
  name: string;
  origin: string;
  createdAtMs: number;
  sourceEngine: EngineKind;
  inputParams: string[];
  credentialRefs: string[];
  steps: DistilledApiStep[];
  sourceTraceCount: number;
  recordedBrowserElapsedMs: number;
}

export interface SchemaDriftViolation {
  stepId: string;
  path: string;
  expectedType: string;
  actualType: string;
  message: string;
}

export type HealTriggerReason =
  | "cache_miss"
  | "http_auth_401"
  | "http_forbidden_403"
  | "http_gone_410"
  | "http_status_mismatch"
  | "schema_drift"
  | "missing_extractor"
  | "replay_error";

export interface CausalPlaybookStats {
  runs: number;
  fastHits: number;
  heals: number;
  failures: number;
  lastSpeedupRatio?: number;
}

export interface CausalPlaybookRecordV2 {
  schemaVersion: "2.0";
  id: string;
  name: string;
  origin: string;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
  healCount: number;
  lastHealedAtMs?: number;
  lastRunAtMs?: number;
  lastStatus?: "ok" | "healed" | "failed";
  stats: CausalPlaybookStats;
  playbook: DistilledApiPlaybook;
}

export interface CausalPlaybookSummaryV2 {
  id: string;
  name: string;
  origin: string;
  version: number;
  stepCount: number;
  healCount: number;
  updatedAtMs: number;
  lastRunAtMs?: number;
  lastStatus?: "ok" | "healed" | "failed";
  inputParams: string[];
  credentialRefs: string[];
}

export interface CausalPlaybookStoreV2Like {
  readonly baseDir: string;
  list(filter?: { origin?: string }): Promise<CausalPlaybookSummaryV2[]>;
  get(id: string): Promise<CausalPlaybookRecordV2 | undefined>;
  save(
    playbook: DistilledApiPlaybook,
    opts?: { id?: string; healed?: boolean },
  ): Promise<CausalPlaybookRecordV2>;
  delete(id: string): Promise<boolean>;
}

export interface RunDistilledOrHealOptions {
  store: CausalPlaybookStoreV2Like;
  playbookId: string;
  inputs?: Record<string, unknown>;
  replayOpts?: {
    cookies?: CookieRecord[];
    credentials?: Record<string, unknown>;
    fetchImpl?: typeof fetch;
    allowLoopback?: boolean;
    allowPrivateNetwork?: boolean;
    timeoutMs?: number;
  };
  autoHeal?: boolean;
  healStatuses?: readonly number[];
  validateResponseSchema?: boolean;
  reRecord?: (ctx: {
    playbookId: string;
    reason: HealTriggerReason;
    previousRecord?: CausalPlaybookRecordV2;
  }) => Promise<
    | {
        traces: CausalStepTrace[];
        distillOpts?: { id?: string; name?: string; origin?: string };
      }
    | DistilledApiPlaybook
  >;
}

export interface RunDistilledOrHealOutcome {
  ok: boolean;
  mode: "fast_replay" | "healed_replay" | "recorded_fresh" | "failed";
  playbookId: string;
  playbookVersion: number;
  healed: boolean;
  healReason?: HealTriggerReason;
  schemaDrift?: SchemaDriftViolation[];
  elapsedMs: number;
  recordedBrowserElapsedMs: number;
  speedupRatio: number;
  replay?: ReplayPlaybookOutcome;
  healedPlaybook?: CausalPlaybookRecordV2;
  error?: string;
}

export interface ReplayPlaybookOutcome {
  ok: boolean;
  playbookId: string;
  elapsedMs: number;
  recordedBrowserElapsedMs: number;
  speedupRatio: number;
  stepsExecuted: number;
  stepResults: Array<{
    stepId: string;
    method: string;
    url: string;
    status: number;
    ok: boolean;
    elapsedMs: number;
    json?: unknown;
    text?: string;
    extracted?: Record<string, unknown>;
    error?: string;
  }>;
  extractedValues: Record<string, unknown>;
  schemaDrift?: SchemaDriftViolation[];
  error?: string;
}

export interface RemoteCdpOptions {
  wsEndpoint?: string;
  httpEndpoint?: string;
  autoDiscoverPath?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  userAgent?: string;
  displayName?: string;
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
}

export interface FirefoxBiDiOptions {
  wsEndpoint?: string;
  command?: string;
  binaryPath?: string;
  args?: string[];
  headless?: boolean;
  timeoutMs?: number;
  proxyBindingId?: string;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  userAgent?: string;
  displayName?: string;
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
}
