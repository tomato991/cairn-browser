/**
 * Shared frozen contracts for Cairn 0.4.0 Agent-OS modules.
 *
 * Every Agent-OS capability (sense, api-discover, extract, intent-act,
 * playbooks, diagnose, parallel) codes against these pure interfaces so that
 * modules remain independently testable and cleanly composable with the
 * Page/TaskSpace runtime and MCP surface.
 */

export type AgentProfile = "lite" | "balanced" | "pro";

export type PageArchetype =
  | "article"
  | "search_results"
  | "table_listing"
  | "form"
  | "login_wall"
  | "checkout"
  | "dashboard"
  | "captcha_gate"
  | "error_page"
  | "home"
  | "unknown";

export type ObstacleKind =
  | "cookie_banner"
  | "newsletter_modal"
  | "promo_modal"
  | "backdrop_overlay"
  | "sticky_blocker";

export interface ObstacleInfo {
  id: string;
  kind: ObstacleKind;
  label: string;
  dismissTarget?: string;
  dismissLabel?: string;
  safeToAutoDismiss: boolean;
  confidence: number;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface PromptInjectionWarning {
  severity: "low" | "medium" | "high";
  reason: string;
  snippet: string;
  hidden: boolean;
}

export interface FormFieldSchema {
  name: string;
  label: string;
  type: string;
  required: boolean;
  value?: string;
  placeholder?: string;
  options?: string[];
  target: string;
  error?: string;
  autocomplete?: string;
  sensitive?: boolean;
}

export interface FormSchema {
  id: string;
  title?: string;
  action?: string;
  submitTarget?: string;
  submitLabel?: string;
  fields: FormFieldSchema[];
  validationErrors: string[];
}

export type AffordanceKind =
  | "search_input"
  | "primary_cta"
  | "pagination_next"
  | "pagination_prev"
  | "login_submit"
  | "close_modal"
  | "filter_control"
  | "nav_link"
  | "form_input"
  | "action_button";

export interface SemanticAffordance {
  id: string;
  kind: AffordanceKind;
  role: string;
  label: string;
  target: string;
  confidence: number;
  hint?: string;
}

export interface ApiFieldSummary {
  name: string;
  type: string;
}

export interface DiscoveredApiEndpoint {
  id: string;
  requestId: string;
  method: string;
  url: string;
  pattern: string;
  status: number;
  mime: string;
  shape:
    | "array_of_objects"
    | "paginated_list"
    | "detail_record"
    | "graphql"
    | "json_other";
  itemCount?: number;
  arrayPath?: string;
  fields: ApiFieldSummary[];
  score: number;
  bytes: number;
}

export interface ApiDiscoverOptions {
  since?: number | "last";
  maxEndpoints?: number;
  includeNoise?: boolean;
  minScore?: number;
}

export interface ApiDiscoverResult {
  endpoints: DiscoveredApiEndpoint[];
  scanned: number;
  skippedNoise: number;
}

export interface ApiQueryOptions {
  requestId?: string;
  pattern?: string;
  arrayPath?: string;
  pick?: string[];
  where?: Record<string, string | number | boolean>;
  limit?: number;
  offset?: number;
  maxBytes?: number;
}

export interface ApiQueryResult {
  ok: boolean;
  requestId?: string;
  url?: string;
  shape?: DiscoveredApiEndpoint["shape"];
  totalItems: number;
  returnedItems: number;
  data: unknown;
  truncated: boolean;
  error?: string;
}

export interface PageSenseOptions {
  profile?: AgentProfile;
  autoDismiss?: boolean;
  maxTokens?: number;
  includeApis?: boolean;
  includeForms?: boolean;
  includePlaybooks?: boolean;
}

export interface PageSenseResult {
  url: string;
  title: string;
  profile: AgentProfile;
  archetype: PageArchetype;
  archetypeConfidence: number;
  summary: string;
  obstacles: ObstacleInfo[];
  dismissedObstacles: string[];
  humanGate?: HumanGateInfo;
  promptInjections: PromptInjectionWarning[];
  affordances: SemanticAffordance[];
  forms: FormSchema[];
  apis: DiscoveredApiEndpoint[];
  availablePlaybooks: PlaybookSummary[];
  stats: {
    interactiveCount: number;
    tableCount: number;
    cardGroupCount: number;
    wordCount: number;
    estimatedTokens: number;
  };
  digest: string;
  truncated: boolean;
}

export type ExtractMode =
  | "auto"
  | "api_json"
  | "table"
  | "cards"
  | "article"
  | "links"
  | "forms";

export interface ExtractPaginationOptions {
  maxPages?: number;
  maxItems?: number;
  nextTarget?: string;
  scroll?: boolean;
  settleMs?: number;
}

export interface ExtractOptions {
  mode?: ExtractMode;
  fields?: string[];
  query?: string;
  maxItems?: number;
  maxTokens?: number;
  paginate?: ExtractPaginationOptions;
  dedupeBy?: string;
  includeUrls?: boolean;
}

export interface ExtractResult {
  ok: boolean;
  source:
    | "api_json"
    | "json_ld"
    | "table"
    | "cards"
    | "article"
    | "links"
    | "forms"
    | "none";
  url: string;
  title: string;
  pagesProcessed: number;
  totalItems: number;
  dedupedCount: number;
  items?: Array<Record<string, unknown>>;
  article?: {
    title: string;
    byline?: string;
    excerpt?: string;
    markdown: string;
    wordCount: number;
  };
  forms?: FormSchema[];
  meta?: Record<string, unknown>;
  truncated: boolean;
  estimatedTokens: number;
  fallbackReason?: string;
}

export interface IntentTarget {
  intent: string;
  role?: string;
  near?: string;
  index?: number;
}

export interface IntentCandidate {
  target: string;
  role: string;
  label: string;
  score: number;
  context?: string;
}

export interface IntentResolveResult {
  resolved: boolean;
  target?: string;
  confidence: number;
  ambiguous: boolean;
  candidates: IntentCandidate[];
  reason?: string;
}

export interface VerifyPredicate {
  urlIncludes?: string;
  urlChanged?: boolean;
  textAppears?: string;
  textGone?: string;
  elementGone?: string;
  networkMatches?: string;
  domChanged?: boolean;
  timeoutMs?: number;
}

export interface VerifyResult {
  passed: boolean;
  checks: Array<{
    kind: string;
    expected: unknown;
    actual?: unknown;
    passed: boolean;
  }>;
}

export interface DismissObstaclesOptions {
  maxDismiss?: number;
  settleMs?: number;
}

export interface DismissObstaclesResult {
  detected: ObstacleInfo[];
  dismissed: string[];
  skipped: Array<{ label: string; reason: string }>;
}

export interface SmartFillOptions {
  data: Record<string, string | boolean | number>;
  submit?: boolean | string;
  autoDismiss?: boolean;
  verify?: VerifyPredicate;
  settle?: boolean;
}

export interface SmartFillFieldResult {
  key: string;
  matchedLabel?: string;
  target?: string;
  kind?: string;
  ok: boolean;
  redacted?: boolean;
  error?: string;
}

export interface SmartFillResult {
  ok: boolean;
  filled: SmartFillFieldResult[];
  unmatchedKeys: string[];
  submitted: boolean;
  validationErrors: string[];
  verify?: VerifyResult;
  url: string;
}

export interface IntentActOptions {
  kind:
    | "click"
    | "dblclick"
    | "hover"
    | "fill"
    | "select"
    | "press"
    | "focus"
    | "type"
    | "scroll";
  target?: string;
  intent?: string | IntentTarget;
  value?: string;
  key?: string;
  button?: "left" | "middle" | "right";
  action?: "submit";
  autoDismiss?: boolean;
  heal?: boolean;
  settle?: boolean;
  verify?: VerifyPredicate;
}

export interface IntentActResult {
  ok: boolean;
  kind: string;
  resolvedTarget?: string;
  resolution?: IntentResolveResult;
  dismissedObstacles?: string[];
  receipt?: unknown;
  verify?: VerifyResult;
  error?: string;
  errorCode?: string;
  candidates?: IntentCandidate[];
}

export type PlaybookStep =
  | {
      op: "goto";
      url: string;
      waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle";
    }
  | { op: "dismissObstacles"; maxDismiss?: number }
  | {
      op: "act";
      kind: IntentActOptions["kind"];
      target?: string;
      intent?: string;
      value?: string;
      key?: string;
      action?: "submit";
      verify?: VerifyPredicate;
    }
  | {
      op: "smartFill";
      data: Record<string, string | boolean | number>;
      submit?: boolean | string;
      verify?: VerifyPredicate;
    }
  | {
      op: "wait";
      for: "settle" | "url" | "selector" | "network" | "timeout";
      value?: string | number;
      timeout?: number;
    }
  | {
      op: "extract";
      mode?: ExtractMode;
      fields?: string[];
      maxItems?: number;
      paginate?: ExtractPaginationOptions;
      saveAs?: string;
    }
  | { op: "assert"; verify: VerifyPredicate };

export interface PlaybookDefinition {
  id: string;
  name: string;
  description: string;
  domainPattern: string;
  version: number;
  params: string[];
  steps: PlaybookStep[];
  createdAt: string;
  updatedAt: string;
  builtin?: boolean;
  stats?: {
    runs: number;
    successes: number;
    avgDurationMs: number;
  };
}

export interface PlaybookSummary {
  id: string;
  name: string;
  description: string;
  domainPattern: string;
  params: string[];
  stepCount: number;
  builtin?: boolean;
}

export interface PlaybookCompileInput {
  id?: string;
  name: string;
  description?: string;
  domainPattern: string;
  params?: string[];
  steps: PlaybookStep[];
}

export interface PlaybookRunOptions {
  id: string;
  params?: Record<string, string | number | boolean>;
  stopOnError?: boolean;
  autoHeal?: boolean;
}

export interface PlaybookStepReceipt {
  index: number;
  op: PlaybookStep["op"];
  ok: boolean;
  durationMs: number;
  summary?: string;
  error?: string;
}

export interface PlaybookRunResult {
  ok: boolean;
  playbookId: string;
  stepsRun: number;
  totalSteps: number;
  durationMs: number;
  receipts: PlaybookStepReceipt[];
  outputs: Record<string, unknown>;
  failedStep?: number;
  error?: string;
  recoveryHint?: string;
}

export interface StepRecord {
  ts: number;
  action: string;
  target?: string;
  url: string;
  ok: boolean;
  errorCode?: string;
  error?: string;
  durationMs: number;
}

export interface HumanGateInfo {
  detected: boolean;
  kind: "captcha" | "mfa" | "oauth_consent" | "payment" | "login_required";
  reason: string;
  recommendedAction: "handoff";
}

export interface RecommendedCall {
  tool: string;
  arguments: Record<string, unknown>;
  reason: string;
}

export interface DiagnoseResult {
  status: "healthy" | "degraded" | "stuck" | "human_gate" | "blocked";
  url: string;
  title: string;
  loopDetected: boolean;
  loopSummary?: string;
  humanGate?: HumanGateInfo;
  obstacles: ObstacleInfo[];
  validationErrors: string[];
  networkErrors: Array<{ url: string; status: number; method: string }>;
  recentFailures: StepRecord[];
  rootCause: string;
  recommendedNextCalls: RecommendedCall[];
}

export interface ParallelOptions {
  urls: string[];
  mode?: "extract" | "sense" | "text";
  extract?: ExtractOptions;
  sense?: PageSenseOptions;
  maxConcurrency?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface ParallelItemResult {
  url: string;
  ok: boolean;
  title?: string;
  durationMs: number;
  data?: unknown;
  error?: string;
}

export interface ParallelResult {
  ok: boolean;
  totalUrls: number;
  succeeded: number;
  failed: number;
  wallClockMs: number;
  items: ParallelItemResult[];
  truncated: boolean;
  estimatedTokens: number;
}

/**
 * Minimal runtime bridge passed into Agent-OS modules so every module is
 * decoupled from concrete Page/TaskSpace internals and trivially unit-testable.
 */
export interface AgentPageBridge {
  url(): Promise<string>;
  title(): Promise<string>;
  evaluate<T = unknown>(expression: string, arg?: unknown): Promise<T>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  snapshot(options?: Record<string, unknown>): Promise<unknown>;
  click(target: string, options?: Record<string, unknown>): Promise<unknown>;
  dblclick?(
    target: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  hover?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  fill(
    target: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  selectOption?(
    target: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  press?(
    target: string,
    key: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  focus?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  type?(
    target: string,
    text: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  scroll?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForSettle?(options?: Record<string, unknown>): Promise<unknown>;
  waitForURL?(
    pattern: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  waitForSelector?(
    selector: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  waitForNetworkResponse?(
    pattern: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  network?(options?: Record<string, unknown>): Promise<{
    entries: Array<{
      id: string;
      method: string;
      url: string;
      status?: number;
      mime?: string;
      type?: string;
      size?: number;
      finished?: boolean;
      error?: string;
    }>;
  }>;
  responseBody?(
    id: string,
    options?: { maxBytes?: number },
  ): Promise<{
    id: string;
    mime?: string;
    status?: number;
    body?: string;
    text?: string;
    json?: unknown;
    bytes?: number;
    truncated?: boolean;
  }>;
}
