import { randomUUID } from "node:crypto";
import type { CookieRecord } from "../linux/cookies.js";
import { parseCredentialRef } from "../security/action-policy.js";
import {
  assertValidHttpUrl,
  parseSetCookieHeader,
} from "./fast-http-engine.js";
import type { CairnEnginePage } from "./spi.js";
import type {
  CausalApiTapEvent,
  CausalStepTrace,
  DistilledApiPlaybook,
  DistilledApiStep,
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationSentinelResult,
  ForkOptions,
  ForkWriteBarrierReport,
  PortableSessionBundle,
  ReplayPlaybookOutcome,
  SemanticActionCommand,
  WriteBarrierCommitResult,
} from "./types.js";

const DEFAULT_MAX_TRACES = 128;
const DEFAULT_MAX_BODY_PREVIEW_BYTES = 16 * 1024;
const DEFAULT_MAX_NETWORK_POLL_ENTRIES = 512;
const DEFAULT_REPLAY_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 5;
const MAX_IN_PAGE_TAP_BUFFER = 256;
const MAX_AUTO_EXTRACTORS_PER_STEP = 16;

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const STATIC_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".bmp",
  ".avif",
  ".css",
  ".scss",
  ".less",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".map",
  ".js",
  ".mjs",
  ".cjs",
]);

const ANALYTICS_HOST_PATTERNS = [
  /(?:^|\.)google-analytics\.com$/i,
  /(?:^|\.)analytics\.google\.com$/i,
  /(?:^|\.)googletagmanager\.com$/i,
  /(?:^|\.)doubleclick\.net$/i,
  /(?:^|\.)segment\.io$/i,
  /(?:^|\.)segment\.com$/i,
  /(?:^|\.)mixpanel\.com$/i,
  /(?:^|\.)amplitude\.com$/i,
  /(?:^|\.)sentry\.io$/i,
  /(?:^|\.)datadoghq\.com$/i,
  /(?:^|\.)hotjar\.com$/i,
  /(?:^|\.)clarity\.ms$/i,
  /(?:^|\.)plausible\.io$/i,
  /^(?:analytics|telemetry|metrics|beacon|tracking|stats)\./i,
];

const ANALYTICS_PATH_PATTERNS = [
  /\/(?:analytics|telemetry|metrics|beacon|collect|pixel|track|log-event|events\/collect)(?:\/|$)/i,
  /\/(?:gtag|gtm|ga)\.js$/i,
  /\/favicon\.ico$/i,
  /\/__webpack_hmr(?:\/|$)/i,
];

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-access-token",
  "x-secret",
  "x-secret-key",
  "api-key",
]);

const NON_SENSITIVE_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "connection",
  "content-length",
  "content-type",
  "host",
  "origin",
  "pragma",
  "referer",
  "user-agent",
  "x-requested-with",
]);

const STRIPPED_TEMPLATE_HEADERS = new Set([
  "cookie",
  "host",
  "content-length",
  "connection",
  "accept-encoding",
]);

const SENSITIVE_KEY_PATTERN =
  /^(?:password|passwd|passphrase|pwd|secret|client_?secret|api_?key|access_?token|refresh_?token|id_?token|auth_?token|csrf_?token|xsrf_?token|token|private_?key|pin|cvv|ssn|credential|credentials|bearer)$/i;

const DYNAMIC_EXTRACTOR_KEY_PATTERN =
  /^(?:token|access_?token|refresh_?token|id_?token|auth_?token|session_?id|sid|csrf_?token|xsrf_?token|id|user_?id|order_?id|cart_?id|account_?id|booking_?id|item_?id|request_?id|nonce|code|cursor|next_?cursor|.*(?:Id|_id|Token|_token))$/;

const CRED_PART_SAFE = /[^A-Za-z0-9._-]/g;

export interface CausalApiTapOptions {
  maxTraces?: number;
  maxBodyPreviewBytes?: number;
  maxNetworkPollEntries?: number;
  fetchResponseBodies?: boolean;
  captureFetchInPage?: boolean;
  serviceName?: string;
  playbookName?: string;
  extraSensitiveHeaders?: readonly string[];
  extraSensitiveJsonKeys?: readonly string[];
}

export interface DistillPlaybookOptions {
  id?: string;
  name?: string;
  origin?: string;
  serviceName?: string;
  sourceEngine?: EngineKind;
  recordedBrowserElapsedMs?: number;
  extraSensitiveHeaders?: readonly string[];
  extraSensitiveJsonKeys?: readonly string[];
}

export interface ReplayPlaybookOptions {
  credentials?: Record<string, Record<string, string> | string>;
  cookies?: CookieRecord[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRedirects?: number;
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
  headers?: Record<string, string>;
}

export interface CausalTappedPage extends CairnEnginePage {
  getTraces(): CausalStepTrace[];
  distill(opts?: DistillPlaybookOptions): DistilledApiPlaybook;
  resetTraces(): void;
  getRecorder(): CausalApiTapRecorder;
}

interface CapturedClientRequest {
  method: string;
  url: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  startedAtMs?: number;
}

interface NetworkEntryWithOptionalDetails extends EngineNetworkEntry {
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  postData?: string;
  startedAtMs?: number;
  latencyMs?: number;
}

interface TrackedInputEntry {
  paramKey: string;
  value: string;
  isSensitive: boolean;
}

interface ExtractedCandidate {
  stepId: string;
  jsonPath: string;
  fieldName: string;
  valueStr: string;
}

// ---------------------------------------------------------------------------
// Schema, URL Pattern, GraphQL, and Noise Helpers
// ---------------------------------------------------------------------------

/** Infer a lightweight structural schema from a parsed JSON response value. */
export function inferJsonSchema(
  value: unknown,
  maxDepth = 3,
): Record<string, unknown> {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { type: "array", length: 0, itemSchema: { type: "unknown" } };
    }
    const first = value[0];
    const itemSchema =
      maxDepth > 0
        ? inferJsonSchema(first, maxDepth - 1)
        : { type: typeof first };
    return {
      type: "array",
      length: value.length,
      itemType: itemSchema.type,
      items: itemSchema,
    };
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (maxDepth <= 0) {
      return { type: "object", keys };
    }
    const properties: Record<string, unknown> = {};
    for (const k of keys.slice(0, 32)) {
      properties[k] = inferJsonSchema(obj[k], maxDepth - 1);
    }
    return { type: "object", keys, properties };
  }
  return { type: typeof value };
}

/** Parameterize numeric, UUID, hex, and prefixed IDs in REST URL pathnames. */
export function normalizeRestUrlPattern(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const segments = parsed.pathname.split("/").map((seg) => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg)) return ":id";
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        seg,
      )
    ) {
      return ":uuid";
    }
    if (/^[0-9a-f]{16,64}$/i.test(seg)) return ":hex";
    if (/^[a-z]{2,8}[_-][0-9a-zA-Z]{4,}$/i.test(seg) && /\d/.test(seg)) {
      return ":id";
    }
    return seg;
  });
  const normalizedPath = segments.join("/") || "/";
  const queryKeys = Array.from(new Set(parsed.searchParams.keys())).sort();
  if (queryKeys.length === 0) {
    return `${parsed.origin}${normalizedPath}`;
  }
  return `${parsed.origin}${normalizedPath}?${queryKeys.map((k) => `${k}=`).join("&")}`;
}

/** Detect GraphQL requests and extract operation name / mutation flag. */
export function detectGraphqlOperation(
  rawUrl: string,
  requestBody?: string,
): { isGraphql: boolean; operationName?: string; isMutation?: boolean } {
  let urlLower = rawUrl.toLowerCase();
  let urlOpName: string | undefined;
  let urlQuery: string | undefined;
  try {
    const u = new URL(rawUrl);
    urlLower = u.pathname.toLowerCase();
    urlOpName = u.searchParams.get("operationName") ?? undefined;
    urlQuery = u.searchParams.get("query") ?? undefined;
  } catch {
    // ignore invalid URL
  }

  let bodyQuery: string | undefined = urlQuery;
  let bodyOpName: string | undefined = urlOpName;
  if (requestBody) {
    const trimmed = requestBody.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.query === "string") {
          bodyQuery = parsed.query;
        }
        if (
          typeof parsed.operationName === "string" &&
          parsed.operationName.trim()
        ) {
          bodyOpName = parsed.operationName.trim();
        }
      } catch {
        // not JSON
      }
    } else if (/^(?:query|mutation|subscription)\b/i.test(trimmed)) {
      bodyQuery = trimmed;
    }
  }

  const looksLikeGraphqlUrl =
    urlLower === "/graphql" ||
    urlLower.endsWith("/graphql") ||
    urlLower.includes("/graphql/");

  if (!bodyQuery && !looksLikeGraphqlUrl) {
    return { isGraphql: false };
  }

  let operationName = bodyOpName;
  let isMutation: boolean | undefined;
  if (bodyQuery) {
    const qTrim = bodyQuery.trim();
    if (/^mutation\b/i.test(qTrim)) isMutation = true;
    else if (
      /^(?:query|subscription)\b/i.test(qTrim) ||
      qTrim.startsWith("{")
    ) {
      isMutation = false;
    }
    if (!operationName) {
      const match = qTrim.match(
        /\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (match) operationName = match[1];
    }
  }

  return {
    isGraphql: true,
    ...(operationName ? { operationName } : {}),
    ...(isMutation !== undefined ? { isMutation } : {}),
  };
}

/** Determine whether a tapped network event is static/telemetry noise. */
export function isNoiseRequest(
  event: Pick<CausalApiTapEvent, "method" | "url" | "mime">,
): boolean {
  const method = (event.method || "GET").toUpperCase();
  if (method === "OPTIONS") return true;

  let parsed: URL;
  try {
    parsed = new URL(event.url);
  } catch {
    return true;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true;
  }

  const host = parsed.hostname.toLowerCase();
  if (ANALYTICS_HOST_PATTERNS.some((re) => re.test(host))) {
    return true;
  }

  const pathLower = parsed.pathname.toLowerCase();
  if (ANALYTICS_PATH_PATTERNS.some((re) => re.test(pathLower))) {
    return true;
  }

  const isRead = method === "GET" || method === "HEAD";
  if (isRead) {
    const dotIdx = pathLower.lastIndexOf(".");
    if (dotIdx >= 0) {
      const ext = pathLower.slice(dotIdx);
      if (STATIC_EXTENSIONS.has(ext)) return true;
    }
  }

  const mimeLower = (event.mime || "").toLowerCase().split(";")[0].trim();
  if (isRead && mimeLower) {
    if (
      mimeLower.startsWith("image/") ||
      mimeLower.startsWith("font/") ||
      mimeLower.startsWith("audio/") ||
      mimeLower.startsWith("video/") ||
      mimeLower === "text/css" ||
      mimeLower === "application/javascript" ||
      mimeLower === "text/javascript" ||
      mimeLower === "application/font-woff" ||
      mimeLower === "application/font-woff2"
    ) {
      return true;
    }
  }

  return false;
}

/** Evaluate a lightweight JSONPath expression (e.g. `$.data.order.id`, `$.items[0].id`). */
export function evaluateJsonPath(root: unknown, jsonPath: string): unknown {
  if (root === null || root === undefined || !jsonPath) return undefined;
  let path = jsonPath.trim();
  if (path === "$") return root;
  if (path.startsWith("$.")) path = path.slice(2);
  else if (path.startsWith("$")) path = path.slice(1);

  const tokens: Array<string | number> = [];
  let i = 0;
  while (i < path.length) {
    if (path[i] === ".") {
      i += 1;
      continue;
    }
    if (path[i] === "[") {
      const close = path.indexOf("]", i + 1);
      if (close < 0) return undefined;
      const inner = path.slice(i + 1, close).trim();
      if (
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
      ) {
        tokens.push(inner.slice(1, -1));
      } else if (/^\d+$/.test(inner)) {
        tokens.push(Number.parseInt(inner, 10));
      } else {
        tokens.push(inner);
      }
      i = close + 1;
    } else {
      let end = i;
      while (end < path.length && path[end] !== "." && path[end] !== "[") {
        end += 1;
      }
      const part = path.slice(i, end);
      if (part) tokens.push(part);
      i = end;
    }
  }

  let cur: unknown = root;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof tok === "number") {
      if (!Array.isArray(cur) || tok < 0 || tok >= cur.length) return undefined;
      cur = cur[tok];
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[tok];
    } else {
      return undefined;
    }
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Internal In-Page Fetch / XHR Tap Script
// ---------------------------------------------------------------------------

function buildInstallInPageTapExpression(): string {
  return `(() => {
    try {
      if (globalThis.__cairnCausalTap) return true;
      const MAX = ${MAX_IN_PAGE_TAP_BUFFER};
      const buf = new Array(MAX);
      let head = 0, count = 0;
      const baseHref = (typeof location === "object" && location && location.href) ? String(location.href) : "http://localhost/";
      const toAbs = (raw) => {
        try { return new URL(String(raw), baseHref).toString(); } catch { return String(raw); }
      };
      const normHeaders = (h) => {
        const out = {};
        if (!h) return out;
        try {
          if (typeof h.forEach === "function") {
            h.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
            return out;
          }
          if (Array.isArray(h)) {
            for (const pair of h) {
              if (Array.isArray(pair) && pair.length >= 2) {
                out[String(pair[0]).toLowerCase()] = String(pair[1]);
              }
            }
            return out;
          }
          if (typeof h === "object") {
            for (const k of Object.keys(h)) {
              out[String(k).toLowerCase()] = String(h[k]);
            }
          }
        } catch {}
        return out;
      };
      const pushEvt = (evt) => {
        buf[(head + count) % MAX] = evt;
        if (count < MAX) count++;
        else head = (head + 1) % MAX;
      };
      const origFetch = globalThis.fetch;
      if (typeof origFetch === "function") {
        globalThis.fetch = function(input, init) {
          try {
            const isReq = input && typeof input === "object" && typeof input.url === "string";
            const rawUrl = isReq ? input.url : String(input);
            const method = String((init && init.method) || (isReq && input.method) || "GET").toUpperCase();
            const headers = Object.assign({}, isReq ? normHeaders(input.headers) : {}, init && init.headers ? normHeaders(init.headers) : {});
            let body;
            const rawBody = init && init.body !== undefined ? init.body : (isReq ? input.body : undefined);
            if (typeof rawBody === "string") body = rawBody;
            else if (rawBody !== undefined && rawBody !== null && typeof rawBody.toString === "function") {
              const s = rawBody.toString();
              if (s !== "[object Object]") body = s;
            }
            pushEvt({
              method,
              url: toAbs(rawUrl),
              requestHeaders: headers,
              ...(body !== undefined ? { requestBody: body } : {}),
              startedAtMs: Date.now(),
            });
          } catch {}
          return origFetch.apply(this, arguments);
        };
      }
      if (typeof globalThis.XMLHttpRequest === "function") {
        const proto = globalThis.XMLHttpRequest.prototype;
        const origOpen = proto.open;
        const origSetHeader = proto.setRequestHeader;
        const origSend = proto.send;
        proto.open = function(method, url) {
          this.__cairnTap = { method: String(method || "GET").toUpperCase(), url: toAbs(url), headers: {} };
          return origOpen.apply(this, arguments);
        };
        proto.setRequestHeader = function(k, v) {
          if (this.__cairnTap) this.__cairnTap.headers[String(k).toLowerCase()] = String(v);
          return origSetHeader.apply(this, arguments);
        };
        proto.send = function(body) {
          try {
            if (this.__cairnTap) {
              pushEvt({
                method: this.__cairnTap.method,
                url: this.__cairnTap.url,
                requestHeaders: Object.assign({}, this.__cairnTap.headers),
                ...(typeof body === "string" ? { requestBody: body } : {}),
                startedAtMs: Date.now(),
              });
            }
          } catch {}
          return origSend.apply(this, arguments);
        };
      }
      globalThis.__cairnCausalTap = {
        drain() {
          const items = new Array(count);
          for (let i = 0; i < count; i++) {
            const slot = (head + i) % MAX;
            items[i] = buf[slot];
            buf[slot] = undefined;
          }
          head = count = 0;
          return items;
        }
      };
      return true;
    } catch {
      return false;
    }
  })()`;
}

function buildDrainInPageTapExpression(): string {
  return `(() => {
    try {
      return globalThis.__cairnCausalTap && typeof globalThis.__cairnCausalTap.drain === "function"
        ? globalThis.__cairnCausalTap.drain()
        : [];
    } catch {
      return [];
    }
  })()`;
}

// ---------------------------------------------------------------------------
// Input & Credential Normalization Helpers
// ---------------------------------------------------------------------------

function normalizeParamIdentifier(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function isOpaqueTargetSelector(target: string): boolean {
  const t = target.trim();
  return /^(?:@?e\d+|ref=\d+|\d+|\[ref=\d+\])$/i.test(t);
}

function deriveParamNameFromTarget(target: string, fallback: string): string {
  const t = target.trim();
  const nameAttr = t.match(/\[name\s*=\s*["']?([^"'\]]+)["']?\]/i);
  if (nameAttr) return normalizeParamIdentifier(nameAttr[1], fallback);

  const testIdAttr = t.match(/\[data-testid\s*=\s*["']?([^"'\]]+)["']?\]/i);
  if (testIdAttr) return normalizeParamIdentifier(testIdAttr[1], fallback);

  const idMatch = t.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) return normalizeParamIdentifier(idMatch[1], fallback);

  if (isOpaqueTargetSelector(t)) {
    return fallback;
  }

  return normalizeParamIdentifier(t, fallback);
}

function sanitizeCredPart(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(CRED_PART_SAFE, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function deriveServiceName(origin: string, override?: string): string {
  if (override && override.trim()) {
    return sanitizeCredPart(override.trim(), "service");
  }
  try {
    const u = new URL(origin);
    return sanitizeCredPart(u.hostname.toLowerCase(), "service");
  } catch {
    return "service";
  }
}

function buildSensitiveHeaderSet(extra?: readonly string[]): Set<string> {
  const set = new Set(SENSITIVE_HEADER_NAMES);
  if (extra) {
    for (const h of extra) {
      set.add(h.trim().toLowerCase());
    }
  }
  return set;
}

function isSensitiveHeaderName(
  headerLower: string,
  sensitiveHeaders: Set<string>,
): boolean {
  if (NON_SENSITIVE_HEADERS.has(headerLower)) return false;
  if (sensitiveHeaders.has(headerLower)) return true;
  return /(?:authorization|api[-_]?key|auth[-_]?token|csrf[-_]?token|xsrf[-_]?token|secret|password|passwd)/i.test(
    headerLower,
  );
}

function isSensitiveKeyName(
  key: string,
  extraSensitiveKeys?: Set<string>,
): boolean {
  const lower = key.toLowerCase();
  if (extraSensitiveKeys?.has(lower)) return true;
  return SENSITIVE_KEY_PATTERN.test(lower);
}

function makeCredPlaceholder(
  service: string,
  rawField: string,
  credSet: Set<string>,
): string {
  const field = sanitizeCredPart(rawField.toLowerCase(), "secret");
  const placeholder = `{{cred:${service}.${field}}}`;
  if (!parseCredentialRef(placeholder)) {
    const fallback = `{{cred:service.secret}}`;
    credSet.add(fallback);
    return fallback;
  }
  credSet.add(placeholder);
  return placeholder;
}

// ---------------------------------------------------------------------------
// Recorder & Page Wrapper
// ---------------------------------------------------------------------------

/**
 * Bounded ring-buffer recorder that captures incremental network requests,
 * response schemas, GraphQL metadata, and user input parameters per `act()` step.
 */
export class CausalApiTapRecorder {
  private readonly maxTraces: number;
  private readonly maxBodyPreviewBytes: number;
  private readonly maxNetworkPollEntries: number;
  private readonly fetchResponseBodies: boolean;
  private readonly captureFetchInPage: boolean;
  private readonly opts: CausalApiTapOptions;
  private readonly traces: CausalStepTrace[] = [];
  private traceHead = 0;
  private readonly trackedInputs = new Map<string, TrackedInputEntry>();
  private stepCounter = 0;
  private sourceEngine: EngineKind = "fast-http";

  constructor(opts: CausalApiTapOptions = {}) {
    this.opts = opts;
    const capacity = opts.maxTraces ?? DEFAULT_MAX_TRACES;
    this.maxTraces = Number.isFinite(capacity)
      ? Math.max(1, Math.floor(capacity))
      : DEFAULT_MAX_TRACES;
    this.maxBodyPreviewBytes = Math.max(
      256,
      opts.maxBodyPreviewBytes ?? DEFAULT_MAX_BODY_PREVIEW_BYTES,
    );
    this.maxNetworkPollEntries = Math.max(
      16,
      opts.maxNetworkPollEntries ?? DEFAULT_MAX_NETWORK_POLL_ENTRIES,
    );
    this.fetchResponseBodies = opts.fetchResponseBodies !== false;
    this.captureFetchInPage = opts.captureFetchInPage !== false;
  }

  /** Wrap a `CairnEnginePage` with transparent tap recording on `act()`. */
  wrapPage(page: CairnEnginePage): CausalTappedPage {
    this.sourceEngine = page.engineKind;
    const recorder = this;

    const wrapped: CausalTappedPage = {
      get id() {
        return page.id;
      },
      get engineKind() {
        return page.engineKind;
      },
      get capabilities(): EngineCapabilities {
        return page.capabilities;
      },
      url() {
        return page.url();
      },
      title() {
        return page.title();
      },
      async navigate(url, opts) {
        const res = await page.navigate(url, opts);
        await recorder.ensureInPageTap(page);
        return res;
      },
      snapshot(opts?: EngineSnapshotOptions): Promise<EngineSnapshotResult> {
        return page.snapshot(opts);
      },
      act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
        return recorder.recordAction(page, cmd, () => page.act(cmd));
      },
      dehydrate(): Promise<PortableSessionBundle> {
        return page.dehydrate();
      },
      async hydrate(bundle: PortableSessionBundle): Promise<void> {
        await page.hydrate(bundle);
        await recorder.ensureInPageTap(page);
      },
      close(): Promise<void> {
        return page.close();
      },
      getTraces(): CausalStepTrace[] {
        return recorder.getTraces();
      },
      distill(distillOpts?: DistillPlaybookOptions): DistilledApiPlaybook {
        return recorder.distill(distillOpts);
      },
      resetTraces(): void {
        recorder.resetTraces();
      },
      getRecorder(): CausalApiTapRecorder {
        return recorder;
      },
    };

    if (typeof page.evaluate === "function") {
      wrapped.evaluate = <T = unknown>(expression: string, arg?: unknown) =>
        page.evaluate!<T>(expression, arg);
    }
    if (typeof page.network === "function") {
      wrapped.network = (opts?: { limit?: number }) => page.network!(opts);
    }
    if (typeof page.responseBody === "function") {
      wrapped.responseBody = (id: string, opts?: { maxBytes?: number }) =>
        page.responseBody!(id, opts);
    }
    if (typeof page.inspectEscalation === "function") {
      wrapped.inspectEscalation = (): Promise<EscalationSentinelResult> =>
        page.inspectEscalation!();
    }
    if (typeof page.fork === "function") {
      wrapped.fork = (opts?: ForkOptions): Promise<CairnEnginePage> =>
        page.fork!(opts);
    }
    if (typeof page.inspectWriteBarrier === "function") {
      wrapped.inspectWriteBarrier = (): Promise<ForkWriteBarrierReport> =>
        page.inspectWriteBarrier!();
    }
    if (typeof page.commitWriteBarrierMutations === "function") {
      wrapped.commitWriteBarrierMutations = (opts?: {
        ids?: string[];
        discardAfterCommit?: boolean;
      }): Promise<WriteBarrierCommitResult> =>
        page.commitWriteBarrierMutations!(opts);
    }
    if (typeof page.discardFork === "function") {
      wrapped.discardFork = (): Promise<ForkWriteBarrierReport> =>
        page.discardFork!();
    }

    return wrapped;
  }

  private async ensureInPageTap(page: CairnEnginePage): Promise<void> {
    if (
      !this.captureFetchInPage ||
      !page.capabilities?.javascript ||
      typeof page.evaluate !== "function"
    ) {
      return;
    }
    try {
      await page.evaluate(buildInstallInPageTapExpression());
    } catch {
      // Ignore if context is not ready or navigated away
    }
  }

  private async drainInPageTap(
    page: CairnEnginePage,
  ): Promise<CapturedClientRequest[]> {
    if (
      !this.captureFetchInPage ||
      !page.capabilities?.javascript ||
      typeof page.evaluate !== "function"
    ) {
      return [];
    }
    try {
      const items = await page.evaluate<CapturedClientRequest[]>(
        buildDrainInPageTapExpression(),
      );
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  private async pollNetwork(
    page: CairnEnginePage,
  ): Promise<NetworkEntryWithOptionalDetails[]> {
    if (typeof page.network !== "function") return [];
    try {
      const res = await page.network({ limit: this.maxNetworkPollEntries });
      return Array.isArray(res?.entries)
        ? (res.entries as NetworkEntryWithOptionalDetails[])
        : [];
    } catch {
      return [];
    }
  }

  /** Record a single `act()` step around `execute` on `page`. */
  async recordAction(
    page: CairnEnginePage,
    cmd: SemanticActionCommand,
    execute?: () => Promise<EngineActionOutcome>,
  ): Promise<EngineActionOutcome> {
    this.sourceEngine = page.engineKind;
    const stepIndex = this.stepCounter++;
    const pageUrlBefore = await page.url().catch(() => "about:blank");

    await this.ensureInPageTap(page);
    await this.drainInPageTap(page);

    const beforeEntries = await this.pollNetwork(page);
    const beforeIds = new Set<string>();
    beforeEntries.forEach((e, idx) => {
      beforeIds.add(e.id || `${e.method}:${e.url}:${idx}`);
    });

    const startedAtMs = Date.now();
    const perfStart = performance.now();
    const outcome = await (execute ? execute() : page.act(cmd));
    const measuredElapsedMs =
      Math.round((performance.now() - perfStart) * 100) / 100;
    const elapsedMs = Math.max(
      measuredElapsedMs,
      Number.isFinite(outcome.elapsedMs) ? outcome.elapsedMs : 0,
    );
    const endedAtMs = Date.now();

    const pageUrlAfter = await page
      .url()
      .catch(() => outcome.url || pageUrlBefore);

    const clientCaptured = await this.drainInPageTap(page);
    const afterEntries = await this.pollNetwork(page);

    const newEntries = afterEntries.filter((entry, idx) => {
      const key = entry.id || `${entry.method}:${entry.url}:${idx}`;
      return !beforeIds.has(key);
    });

    let stepInputs: Record<string, string> | undefined;
    if (
      (cmd.kind === "fill" || cmd.kind === "select") &&
      cmd.value !== undefined
    ) {
      const fallbackName = `input_${stepIndex}`;
      const paramKey = deriveParamNameFromTarget(cmd.target, fallbackName);
      const valStr = String(cmd.value);
      const isSensitive = isSensitiveKeyName(
        paramKey,
        this.opts.extraSensitiveJsonKeys
          ? new Set(
              this.opts.extraSensitiveJsonKeys.map((k) => k.toLowerCase()),
            )
          : undefined,
      );
      this.trackedInputs.set(paramKey, {
        paramKey,
        value: valStr,
        isSensitive,
      });
      stepInputs = { [paramKey]: valStr };
    }

    const clientQueue = [...clientCaptured];
    const triggeredRequests: CausalApiTapEvent[] = [];

    for (let i = 0; i < newEntries.length; i++) {
      const entry = newEntries[i];
      const method = (entry.method || "GET").toUpperCase();
      const matchedClientIdx = clientQueue.findIndex(
        (c) =>
          (c.method || "GET").toUpperCase() === method && c.url === entry.url,
      );
      const matchedClient =
        matchedClientIdx >= 0
          ? clientQueue.splice(matchedClientIdx, 1)[0]
          : undefined;

      const requestHeaders =
        entry.requestHeaders ?? matchedClient?.requestHeaders;
      const requestBody =
        entry.requestBody ?? entry.postData ?? matchedClient?.requestBody;

      let responseBodyPreview: string | undefined;
      let responseSchema: Record<string, unknown> | undefined;
      let respMime = entry.mime;
      let respStatus = entry.status;

      if (
        this.fetchResponseBodies &&
        entry.id &&
        typeof page.responseBody === "function"
      ) {
        try {
          const bodyRes = await page.responseBody(entry.id, {
            maxBytes: this.maxBodyPreviewBytes,
          });
          if (bodyRes.mime && !respMime) respMime = bodyRes.mime;
          if (bodyRes.status !== undefined && respStatus === undefined) {
            respStatus = bodyRes.status;
          }
          const rawText =
            bodyRes.body ??
            bodyRes.text ??
            (bodyRes.json !== undefined
              ? JSON.stringify(bodyRes.json)
              : undefined);
          if (rawText !== undefined) {
            const buf = Buffer.from(rawText, "utf8");
            responseBodyPreview =
              buf.byteLength > this.maxBodyPreviewBytes
                ? buf.subarray(0, this.maxBodyPreviewBytes).toString("utf8")
                : rawText;
          }
          if (bodyRes.json !== undefined) {
            responseSchema = inferJsonSchema(bodyRes.json);
          } else if (
            responseBodyPreview &&
            ((respMime && respMime.toLowerCase().includes("json")) ||
              /^\s*[\[{]/.test(responseBodyPreview))
          ) {
            try {
              const parsed = JSON.parse(responseBodyPreview);
              responseSchema = inferJsonSchema(parsed);
            } catch {
              // ignore non-JSON body
            }
          }
        } catch {
          // ignore responseBody retrieval errors
        }
      }

      const gql = detectGraphqlOperation(entry.url, requestBody);
      const isMutation = gql.isGraphql
        ? (gql.isMutation ?? MUTATING_METHODS.has(method))
        : MUTATING_METHODS.has(method);

      const tapEvent: CausalApiTapEvent = {
        id: entry.id || `tap-${stepIndex}-${i}`,
        stepIndex,
        method,
        url: entry.url,
        normalizedUrlPattern: normalizeRestUrlPattern(entry.url),
        ...(respStatus !== undefined ? { status: respStatus } : {}),
        ...(respMime ? { mime: respMime } : {}),
        startedAtMs:
          entry.startedAtMs ?? matchedClient?.startedAtMs ?? startedAtMs,
        latencyMs: entry.latencyMs ?? elapsedMs,
        ...(requestHeaders && Object.keys(requestHeaders).length > 0
          ? { requestHeaders: { ...requestHeaders } }
          : {}),
        ...(requestBody !== undefined ? { requestBody } : {}),
        ...(responseBodyPreview !== undefined ? { responseBodyPreview } : {}),
        ...(responseSchema !== undefined ? { responseSchema } : {}),
        isMutation,
        ...(gql.isGraphql ? { isGraphql: true } : {}),
        ...(gql.operationName ? { graphqlOperation: gql.operationName } : {}),
      };
      triggeredRequests.push(tapEvent);
    }

    const trace: CausalStepTrace = {
      stepIndex,
      action: { ...cmd },
      pageUrlBefore,
      pageUrlAfter,
      startedAtMs,
      endedAtMs,
      elapsedMs,
      outcomeOk: outcome.ok,
      triggeredRequests,
      ...(stepInputs ? { inferredInputValues: stepInputs } : {}),
    };

    this.pushTrace(trace);
    return outcome;
  }

  /** Manually record a pre-built `CausalStepTrace` into the ring buffer. */
  recordTrace(trace: CausalStepTrace): void {
    this.stepCounter = Math.max(this.stepCounter, trace.stepIndex + 1);
    if (trace.inferredInputValues) {
      for (const [k, v] of Object.entries(trace.inferredInputValues)) {
        this.trackedInputs.set(k, {
          paramKey: k,
          value: String(v),
          isSensitive: isSensitiveKeyName(k),
        });
      }
    }
    this.pushTrace(trace);
  }

  private pushTrace(trace: CausalStepTrace): void {
    if (this.traces.length < this.maxTraces) {
      this.traces.push(trace);
      return;
    }
    this.traces[this.traceHead] = trace;
    this.traceHead = (this.traceHead + 1) % this.maxTraces;
  }

  private orderedTraces(): readonly CausalStepTrace[] {
    if (!this.traceHead) return this.traces;
    return this.traces
      .slice(this.traceHead)
      .concat(this.traces.slice(0, this.traceHead));
  }

  /** Return a shallow snapshot of all buffered step traces. */
  getTraces(): CausalStepTrace[] {
    return this.orderedTraces().map((t) => ({
      ...t,
      action: { ...t.action },
      triggeredRequests: t.triggeredRequests.map((r) => ({ ...r })),
      ...(t.inferredInputValues
        ? { inferredInputValues: { ...t.inferredInputValues } }
        : {}),
    }));
  }

  /** Clear buffered traces and tracked input state. */
  resetTraces(): void {
    this.traces.length = 0;
    this.traceHead = 0;
    this.trackedInputs.clear();
    this.stepCounter = 0;
  }

  clear(): void {
    this.resetTraces();
  }

  /** Return current tracked input parameter values. */
  getTrackedInputs(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.trackedInputs) {
      out[k] = v.value;
    }
    return out;
  }

  /** Distill recorded traces into a zero-plaintext `DistilledApiPlaybook`. */
  distill(opts: DistillPlaybookOptions = {}): DistilledApiPlaybook {
    return distillApiPlaybook(this.orderedTraces(), {
      name: this.opts.playbookName,
      serviceName: this.opts.serviceName,
      sourceEngine: this.sourceEngine,
      extraSensitiveHeaders: this.opts.extraSensitiveHeaders,
      extraSensitiveJsonKeys: this.opts.extraSensitiveJsonKeys,
      ...opts,
    });
  }
}

/**
 * Attach a causal API tap to any `CairnEnginePage`, intercepting `act()` steps
 * while transparently forwarding all `CairnEnginePage` methods.
 */
export function attachCausalApiTap(
  page: CairnEnginePage,
  opts: CausalApiTapOptions = {},
): CausalTappedPage {
  const recorder = new CausalApiTapRecorder(opts);
  return recorder.wrapPage(page);
}

// ---------------------------------------------------------------------------
// Distillation Engine
// ---------------------------------------------------------------------------

function collectJsonCandidates(
  stepId: string,
  value: unknown,
  path: string,
  keyHint: string,
  depth: number,
  out: ExtractedCandidate[],
): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === "string" || typeof value === "number") {
    const str = String(value);
    if (!str) return;
    out.push({
      stepId,
      jsonPath: path,
      fieldName: keyHint || "value",
      valueStr: str,
    });
    return;
  }
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 3);
    for (let i = 0; i < limit; i++) {
      collectJsonCandidates(
        stepId,
        value[i],
        `${path}[${i}]`,
        keyHint,
        depth + 1,
        out,
      );
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)
        ? `${path}.${k}`
        : `${path}[${JSON.stringify(k)}]`;
      collectJsonCandidates(stepId, v, nextPath, k, depth + 1, out);
    }
  }
}

function isTrivialCandidateValue(val: string, fieldName: string): boolean {
  if (val === "true" || val === "false" || val === "null") return true;
  if (val.length <= 1 && !DYNAMIC_EXTRACTOR_KEY_PATTERN.test(fieldName)) {
    return true;
  }
  if (
    (val === "0" || val === "1" || val === "ok" || val === "success") &&
    !/^(?:id|.*Id|_id|token|.*Token|sessionId|orderId|code)$/i.test(fieldName)
  ) {
    return true;
  }
  return false;
}

function ensureStepExtractor(
  step: DistilledApiStep,
  candidate: ExtractedCandidate,
): string {
  if (!step.extractors) step.extractors = [];
  const existing = step.extractors.find(
    (e) => e.jsonPath === candidate.jsonPath,
  );
  if (existing) return existing.name;

  let name = candidate.fieldName.replace(/[^A-Za-z0-9_]/g, "_") || "value";
  if (step.extractors.some((e) => e.name === name)) {
    let n = 2;
    while (step.extractors.some((e) => e.name === `${name}_${n}`)) {
      n += 1;
    }
    name = `${name}_${n}`;
  }
  step.extractors.push({ name, jsonPath: candidate.jsonPath });
  return name;
}

function findMatchingExtractorPlaceholder(
  valueStr: string,
  priorSteps: Array<{
    step: DistilledApiStep;
    candidates: ExtractedCandidate[];
  }>,
  keyHint = "",
): string | null {
  if (!valueStr) return null;
  const isShort = valueStr.length <= 2;
  const keyLooksDynamic =
    !keyHint ||
    DYNAMIC_EXTRACTOR_KEY_PATTERN.test(keyHint) ||
    /^(?:authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i.test(
      keyHint,
    );
  for (let i = priorSteps.length - 1; i >= 0; i--) {
    const entry = priorSteps[i];
    for (const cand of entry.candidates) {
      if (isTrivialCandidateValue(cand.valueStr, cand.fieldName)) continue;
      if (cand.valueStr === valueStr) {
        if (isShort && !keyLooksDynamic && cand.fieldName !== keyHint) {
          continue;
        }
        const extName = ensureStepExtractor(entry.step, cand);
        return `{{extract:${entry.step.id}.${extName}}}`;
      }
    }
  }
  return null;
}

function matchTrackedInputParam(
  valueStr: string,
  fieldHint: string,
  trackedInputs: Map<string, TrackedInputEntry>,
  inputParamsSet: Set<string>,
): string | null {
  if (!valueStr) return null;
  for (const [paramKey, entry] of trackedInputs) {
    if (entry.value !== valueStr) continue;
    if (entry.isSensitive) return null;
    let chosenParam = paramKey;
    if (
      /^input_\d+$/.test(chosenParam) &&
      fieldHint &&
      /^[A-Za-z0-9_]+$/.test(fieldHint)
    ) {
      chosenParam = fieldHint;
    }
    inputParamsSet.add(chosenParam);
    return `{{input:${chosenParam}}}`;
  }
  return null;
}

function transformJsonNode(
  node: unknown,
  keyHint: string,
  inGraphqlQueryField: boolean,
  service: string,
  extraSensitiveKeys: Set<string>,
  priorSteps: Array<{
    step: DistilledApiStep;
    candidates: ExtractedCandidate[];
  }>,
  trackedInputs: Map<string, TrackedInputEntry>,
  inputParamsSet: Set<string>,
  credSet: Set<string>,
): unknown {
  if (inGraphqlQueryField) return node;

  if (typeof node === "string" || typeof node === "number") {
    const strVal = String(node);

    // 1. Cross-step extractor match takes highest precedence
    const extracted = findMatchingExtractorPlaceholder(
      strVal,
      priorSteps,
      keyHint,
    );
    if (extracted) return extracted;

    // 2. Sensitive key redaction (zero plaintext secrets)
    if (keyHint && isSensitiveKeyName(keyHint, extraSensitiveKeys)) {
      return makeCredPlaceholder(service, keyHint, credSet);
    }

    // 3. Tracked user input match
    const inputPlaceholder = matchTrackedInputParam(
      strVal,
      keyHint,
      trackedInputs,
      inputParamsSet,
    );
    if (inputPlaceholder) return inputPlaceholder;

    return node;
  }

  if (Array.isArray(node)) {
    return node.map((item) =>
      transformJsonNode(
        item,
        keyHint,
        false,
        service,
        extraSensitiveKeys,
        priorSteps,
        trackedInputs,
        inputParamsSet,
        credSet,
      ),
    );
  }

  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = transformJsonNode(
        v,
        k,
        k === "query" && typeof v === "string",
        service,
        extraSensitiveKeys,
        priorSteps,
        trackedInputs,
        inputParamsSet,
        credSet,
      );
    }
    return out;
  }

  return node;
}

/**
 * Distill recorded causal step traces into a zero-plaintext, parameterized
 * `DistilledApiPlaybook` (`schemaVersion: "1.0"`).
 */
export function distillApiPlaybook(
  traces: readonly CausalStepTrace[],
  opts: DistillPlaybookOptions = {},
): DistilledApiPlaybook {
  let origin = opts.origin ?? "";
  let recordedElapsed = 0;

  for (const trace of traces) {
    recordedElapsed += Math.max(0, trace.elapsedMs || 0);
    if (
      !origin &&
      trace.pageUrlBefore &&
      trace.pageUrlBefore !== "about:blank"
    ) {
      try {
        origin = new URL(trace.pageUrlBefore).origin;
      } catch {
        // ignore
      }
    }
    for (const req of trace.triggeredRequests) {
      if (!origin && req.url) {
        try {
          origin = new URL(req.url).origin;
        } catch {
          // ignore
        }
      }
    }
  }
  if (!origin) origin = "http://localhost";

  const service = deriveServiceName(origin, opts.serviceName);
  const sensitiveHeaders = buildSensitiveHeaderSet(opts.extraSensitiveHeaders);
  const extraSensitiveKeys = new Set(
    (opts.extraSensitiveJsonKeys ?? []).map((k) => k.toLowerCase()),
  );

  const trackedInputs = new Map<string, TrackedInputEntry>();
  const inputParamsSet = new Set<string>();
  const credSet = new Set<string>();
  const distilledSteps: DistilledApiStep[] = [];
  const priorStepCandidates: Array<{
    step: DistilledApiStep;
    candidates: ExtractedCandidate[];
  }> = [];

  let stepSeq = 0;

  for (const trace of traces) {
    if (
      (trace.action.kind === "fill" || trace.action.kind === "select") &&
      trace.action.value !== undefined &&
      !trace.inferredInputValues
    ) {
      const paramKey = deriveParamNameFromTarget(
        trace.action.target,
        `input_${trace.stepIndex}`,
      );
      trackedInputs.set(paramKey, {
        paramKey,
        value: String(trace.action.value),
        isSensitive: isSensitiveKeyName(paramKey, extraSensitiveKeys),
      });
    }

    if (trace.inferredInputValues) {
      for (const [k, v] of Object.entries(trace.inferredInputValues)) {
        trackedInputs.set(k, {
          paramKey: k,
          value: String(v),
          isSensitive: isSensitiveKeyName(k, extraSensitiveKeys),
        });
      }
    }

    for (const req of trace.triggeredRequests) {
      if (isNoiseRequest(req)) continue;

      stepSeq += 1;
      const stepId = `step_${stepSeq}`;

      // 1. Parameterize URL path segments and query parameters
      let urlTemplate = req.url;
      try {
        const u = new URL(req.url);
        const pathParts = u.pathname.split("/").map((seg) => {
          if (!seg) return seg;
          const decodedSeg = decodeURIComponent(seg);
          const extMatch = findMatchingExtractorPlaceholder(
            decodedSeg,
            priorStepCandidates,
          );
          if (extMatch) return extMatch;
          if (decodedSeg.length >= 2) {
            const inputMatch = matchTrackedInputParam(
              decodedSeg,
              "",
              trackedInputs,
              inputParamsSet,
            );
            if (inputMatch) return inputMatch;
          }
          return seg;
        });

        const queryPairs: string[] = [];
        for (const [qk, qv] of u.searchParams.entries()) {
          const extMatch = findMatchingExtractorPlaceholder(
            qv,
            priorStepCandidates,
            qk,
          );
          if (extMatch) {
            queryPairs.push(`${encodeURIComponent(qk)}=${extMatch}`);
            continue;
          }
          if (isSensitiveKeyName(qk, extraSensitiveKeys)) {
            const cred = makeCredPlaceholder(service, qk, credSet);
            queryPairs.push(`${encodeURIComponent(qk)}=${cred}`);
            continue;
          }
          const inputMatch = matchTrackedInputParam(
            qv,
            qk,
            trackedInputs,
            inputParamsSet,
          );
          if (inputMatch) {
            queryPairs.push(`${encodeURIComponent(qk)}=${inputMatch}`);
            continue;
          }
          queryPairs.push(
            `${encodeURIComponent(qk)}=${encodeURIComponent(qv)}`,
          );
        }

        const basePath = `${u.origin}${pathParts.join("/")}`;
        urlTemplate =
          queryPairs.length > 0
            ? `${basePath}?${queryPairs.join("&")}`
            : basePath;
      } catch {
        // Keep raw url if URL parsing fails
      }

      // 2. Sanitize & template headers (strip Cookie, redact sensitive headers)
      const headersTemplate: Record<string, string> = {};
      for (const [rawK, rawV] of Object.entries(req.requestHeaders ?? {})) {
        const lowerK = rawK.toLowerCase();
        if (STRIPPED_TEMPLATE_HEADERS.has(lowerK)) continue;

        const valStr = String(rawV);

        // Check Bearer <extractedToken> or exact extracted match
        const bearerMatch = valStr.match(/^Bearer\s+(.+)$/i);
        if (bearerMatch) {
          const extToken = findMatchingExtractorPlaceholder(
            bearerMatch[1].trim(),
            priorStepCandidates,
            lowerK,
          );
          if (extToken) {
            headersTemplate[lowerK] = `Bearer ${extToken}`;
            continue;
          }
        }
        const exactExt = findMatchingExtractorPlaceholder(
          valStr,
          priorStepCandidates,
          lowerK,
        );
        if (exactExt) {
          headersTemplate[lowerK] = exactExt;
          continue;
        }

        if (isSensitiveHeaderName(lowerK, sensitiveHeaders)) {
          headersTemplate[lowerK] = makeCredPlaceholder(
            service,
            lowerK,
            credSet,
          );
          continue;
        }

        headersTemplate[lowerK] = valStr;
      }

      // 3. Parameterize & redact request body (JSON or x-www-form-urlencoded)
      let bodyTemplate: string | undefined = req.requestBody;
      if (bodyTemplate !== undefined && bodyTemplate.length > 0) {
        const trimmed = bodyTemplate.trim();
        const contentType = (
          headersTemplate["content-type"] || ""
        ).toLowerCase();
        if (
          trimmed.startsWith("{") ||
          trimmed.startsWith("[") ||
          contentType.includes("json")
        ) {
          try {
            const parsedBody = JSON.parse(trimmed);
            const transformed = transformJsonNode(
              parsedBody,
              "",
              false,
              service,
              extraSensitiveKeys,
              priorStepCandidates,
              trackedInputs,
              inputParamsSet,
              credSet,
            );
            bodyTemplate = JSON.stringify(transformed);
          } catch {
            // Leave raw body if invalid JSON
          }
        } else if (contentType.includes("application/x-www-form-urlencoded")) {
          const params = new URLSearchParams(bodyTemplate);
          const outPairs: string[] = [];
          for (const [fk, fv] of params.entries()) {
            const extMatch = findMatchingExtractorPlaceholder(
              fv,
              priorStepCandidates,
              fk,
            );
            if (extMatch) {
              outPairs.push(`${encodeURIComponent(fk)}=${extMatch}`);
              continue;
            }
            if (isSensitiveKeyName(fk, extraSensitiveKeys)) {
              const cred = makeCredPlaceholder(service, fk, credSet);
              outPairs.push(`${encodeURIComponent(fk)}=${cred}`);
              continue;
            }
            const inputMatch = matchTrackedInputParam(
              fv,
              fk,
              trackedInputs,
              inputParamsSet,
            );
            if (inputMatch) {
              outPairs.push(`${encodeURIComponent(fk)}=${inputMatch}`);
              continue;
            }
            outPairs.push(
              `${encodeURIComponent(fk)}=${encodeURIComponent(fv)}`,
            );
          }
          bodyTemplate = outPairs.join("&");
        }
      }

      const step: DistilledApiStep = {
        id: stepId,
        stepIndex: trace.stepIndex,
        sourceActionKind: trace.action.kind,
        method: (req.method || "GET").toUpperCase(),
        urlTemplate,
        headersTemplate,
        ...(bodyTemplate !== undefined ? { bodyTemplate } : {}),
        expectedStatus: req.status ?? 200,
        ...(req.responseSchema ? { responseSchema: req.responseSchema } : {}),
        usesCookieJar: true,
      };

      // 4. Collect response candidates for cross-step & terminal extraction
      const candidates: ExtractedCandidate[] = [];
      if (req.responseBodyPreview) {
        const previewTrim = req.responseBodyPreview.trim();
        if (previewTrim.startsWith("{") || previewTrim.startsWith("[")) {
          try {
            const parsedResp = JSON.parse(previewTrim);
            collectJsonCandidates(stepId, parsedResp, "$", "", 0, candidates);
          } catch {
            // ignore non-JSON response preview
          }
        }
      }

      // Pre-populate well-known dynamic extractors (tokens, IDs, session IDs)
      for (const cand of candidates) {
        if ((step.extractors?.length ?? 0) >= MAX_AUTO_EXTRACTORS_PER_STEP) {
          break;
        }
        if (
          DYNAMIC_EXTRACTOR_KEY_PATTERN.test(cand.fieldName) &&
          !isTrivialCandidateValue(cand.valueStr, cand.fieldName)
        ) {
          ensureStepExtractor(step, cand);
        }
      }

      distilledSteps.push(step);
      priorStepCandidates.push({ step, candidates });
    }
  }

  const recordedBrowserElapsedMs =
    opts.recordedBrowserElapsedMs ?? Math.round(recordedElapsed * 100) / 100;

  return {
    schemaVersion: "1.0",
    id: opts.id ?? `pbk-${randomUUID().slice(0, 8)}`,
    name: opts.name ?? `distilled-${service}`,
    origin,
    createdAtMs: Date.now(),
    sourceEngine: opts.sourceEngine ?? "fast-http",
    inputParams: Array.from(inputParamsSet).sort(),
    credentialRefs: Array.from(credSet).sort(),
    steps: distilledSteps,
    sourceTraceCount: traces.length,
    recordedBrowserElapsedMs,
  };
}

// ---------------------------------------------------------------------------
// Headless Replay Engine with CookieJar, Template Resolution & SSRF Guard
// ---------------------------------------------------------------------------

class ReplayCookieJar {
  private readonly cookies = new Map<
    string,
    { record: CookieRecord; hostOnly: boolean }
  >();

  constructor(initial?: CookieRecord[]) {
    if (initial) {
      this.importCookies(initial);
    }
  }

  private static cookieKey(
    c: Pick<CookieRecord, "name" | "domain" | "path">,
  ): string {
    return `${c.name}\0${c.domain.toLowerCase()}\0${c.path}`;
  }

  private static domainMatches(
    requestHost: string,
    cookieDomain: string,
  ): boolean {
    const req = requestHost.toLowerCase();
    const dom = cookieDomain.replace(/^\./, "").toLowerCase();
    if (!dom) return false;
    return req === dom || req.endsWith(`.${dom}`);
  }

  private static pathMatches(requestPath: string, cookiePath: string): boolean {
    if (requestPath === cookiePath) return true;
    if (!requestPath.startsWith(cookiePath)) return false;
    if (cookiePath.endsWith("/")) return true;
    return requestPath.charAt(cookiePath.length) === "/";
  }

  importCookies(records: CookieRecord[], nowMs = Date.now()): void {
    const nowSec = Math.floor(nowMs / 1000);
    for (const c of records) {
      if (!c || typeof c.name !== "string" || !c.name) continue;
      if (c.expires !== undefined && c.expires <= nowSec) continue;
      const rawDom = String(c.domain ?? "");
      const hostOnly = !rawDom.startsWith(".");
      const domain = rawDom.replace(/^\./, "").toLowerCase();
      const path = String(c.path ?? "/") || "/";
      const rec: CookieRecord = {
        name: c.name,
        value: String(c.value ?? ""),
        domain,
        path,
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.secure ? { secure: true } : {}),
        ...(c.httpOnly ? { httpOnly: true } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      };
      this.cookies.set(ReplayCookieJar.cookieKey(rec), {
        record: rec,
        hostOnly,
      });
    }
  }

  applySetCookies(
    headers: string[],
    requestUrl: URL,
    nowMs = Date.now(),
  ): void {
    for (const raw of headers) {
      const parsed = parseSetCookieHeader(raw, requestUrl, nowMs);
      if (parsed.deleteKey) {
        this.cookies.delete(parsed.deleteKey);
      } else if (parsed.cookie) {
        this.cookies.set(ReplayCookieJar.cookieKey(parsed.cookie), {
          record: parsed.cookie,
          hostOnly: parsed.hostOnly ?? true,
        });
      }
    }
  }

  getHeaderForUrl(targetUrl: URL, nowMs = Date.now()): string {
    const nowSec = Math.floor(nowMs / 1000);
    const host = targetUrl.hostname.toLowerCase();
    const path = targetUrl.pathname || "/";
    const isHttps = targetUrl.protocol === "https:";
    const matched: CookieRecord[] = [];

    for (const [key, entry] of this.cookies) {
      const c = entry.record;
      if (c.expires !== undefined && c.expires <= nowSec) {
        this.cookies.delete(key);
        continue;
      }
      if (c.secure && !isHttps) continue;
      if (entry.hostOnly) {
        if (host !== c.domain.toLowerCase()) continue;
      } else if (!ReplayCookieJar.domainMatches(host, c.domain)) {
        continue;
      }
      if (!ReplayCookieJar.pathMatches(path, c.path)) continue;
      matched.push(c);
    }

    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }
}

function lookupCredential(
  credRefStr: string,
  credentials: Record<string, Record<string, string> | string> | undefined,
): string | undefined {
  const parsed = parseCredentialRef(credRefStr);
  if (!parsed || !credentials) return undefined;

  const flatKey = `${parsed.service}.${parsed.field}`;
  const flatVal = credentials[flatKey];
  if (typeof flatVal === "string" && flatVal.length > 0) return flatVal;

  const svcEntry = credentials[parsed.service];
  if (svcEntry && typeof svcEntry === "object") {
    const exact = svcEntry[parsed.field];
    if (typeof exact === "string" && exact.length > 0) return exact;

    const normalizedTarget = parsed.field.toLowerCase().replace(/-/g, "_");
    for (const [k, v] of Object.entries(svcEntry)) {
      if (
        k.toLowerCase().replace(/-/g, "_") === normalizedTarget &&
        typeof v === "string" &&
        v.length > 0
      ) {
        return v;
      }
    }
  }
  return undefined;
}

const PLACEHOLDER_RE = /\{\{(input|cred|extract):([^{}]+)\}\}/g;

function resolveSinglePlaceholder(
  kind: string,
  expr: string,
  inputs: Record<string, string | number | boolean>,
  credentials: Record<string, Record<string, string> | string> | undefined,
  extractedValues: Record<string, unknown>,
): unknown {
  if (kind === "input") {
    if (
      !Object.prototype.hasOwnProperty.call(inputs, expr) ||
      inputs[expr] === undefined ||
      inputs[expr] === null
    ) {
      throw new Error(`Missing required input parameter "${expr}"`);
    }
    return inputs[expr];
  }
  if (kind === "cred") {
    const refStr = `{{cred:${expr}}}`;
    if (!parseCredentialRef(refStr)) {
      throw new Error(`Invalid credential reference "${refStr}"`);
    }
    const secret = lookupCredential(refStr, credentials);
    if (secret === undefined || secret === "") {
      throw new Error(`Missing required credential "${refStr}"`);
    }
    return secret;
  }
  if (kind === "extract") {
    if (
      !Object.prototype.hasOwnProperty.call(extractedValues, expr) ||
      extractedValues[expr] === undefined
    ) {
      throw new Error(`Missing extracted value "${expr}"`);
    }
    return extractedValues[expr];
  }
  throw new Error(`Unsupported template placeholder kind "${kind}"`);
}

function interpolateStringTemplate(
  template: string,
  inputs: Record<string, string | number | boolean>,
  credentials: Record<string, Record<string, string> | string> | undefined,
  extractedValues: Record<string, unknown>,
  urlEncodeValues: boolean,
): string {
  const wholeUrlRef =
    urlEncodeValues && /^\{\{(input|cred|extract):[^{}]+\}\}$/.test(template);

  return template.replace(
    PLACEHOLDER_RE,
    (_match, kind: string, expr: string) => {
      const resolved = resolveSinglePlaceholder(
        kind,
        expr,
        inputs,
        credentials,
        extractedValues,
      );
      const asStr = String(resolved);
      return urlEncodeValues && !wholeUrlRef
        ? encodeURIComponent(asStr)
        : asStr;
    },
  );
}

function interpolateJsonTemplate(
  node: unknown,
  inputs: Record<string, string | number | boolean>,
  credentials: Record<string, Record<string, string> | string> | undefined,
  extractedValues: Record<string, unknown>,
): unknown {
  if (typeof node === "string") {
    const exactMatch = node.match(/^\{\{(input|cred|extract):([^{}]+)\}\}$/);
    if (exactMatch) {
      return resolveSinglePlaceholder(
        exactMatch[1],
        exactMatch[2],
        inputs,
        credentials,
        extractedValues,
      );
    }
    return interpolateStringTemplate(
      node,
      inputs,
      credentials,
      extractedValues,
      false,
    );
  }
  if (Array.isArray(node)) {
    return node.map((item) =>
      interpolateJsonTemplate(item, inputs, credentials, extractedValues),
    );
  }
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = interpolateJsonTemplate(v, inputs, credentials, extractedValues);
    }
    return out;
  }
  return node;
}

function resolveBodyTemplate(
  bodyTemplate: string,
  contentType: string,
  inputs: Record<string, string | number | boolean>,
  credentials: Record<string, Record<string, string> | string> | undefined,
  extractedValues: Record<string, unknown>,
): string {
  const trimmed = bodyTemplate.trim();
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    contentType.toLowerCase().includes("json")
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      const interpolated = interpolateJsonTemplate(
        parsed,
        inputs,
        credentials,
        extractedValues,
      );
      return JSON.stringify(interpolated);
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.startsWith("Missing ") ||
          err.message.startsWith("Invalid ") ||
          err.message.startsWith("Unsupported "))
      ) {
        throw err;
      }
      // Fall through to string interpolation for non-JSON text
    }
  }
  return interpolateStringTemplate(
    bodyTemplate,
    inputs,
    credentials,
    extractedValues,
    contentType.toLowerCase().includes("application/x-www-form-urlencoded"),
  );
}

function isStepStatusOk(status: number, expectedStatus: number): boolean {
  if (status >= 200 && status < 300) return true;
  if (status === expectedStatus) return true;
  if (status === 304 && expectedStatus >= 200 && expectedStatus < 400) {
    return true;
  }
  return false;
}

/**
 * Execute a `DistilledApiPlaybook` directly over HTTP/HTTPS without launching
 * any browser kernel. Enforces SSRF protection (via `assertValidHttpUrl`),
 * Fail-Closed template validation, and CookieJar persistence across steps.
 */
export async function executeDistilledPlaybook(
  playbook: DistilledApiPlaybook,
  inputs: Record<string, string | number | boolean> = {},
  opts: ReplayPlaybookOptions = {},
): Promise<ReplayPlaybookOutcome> {
  const perfStart = performance.now();
  const recordedBrowserElapsedMs = Math.max(
    0,
    playbook.recordedBrowserElapsedMs || 0,
  );
  const stepResults: ReplayPlaybookOutcome["stepResults"] = [];
  const extractedValues: Record<string, unknown> = {};

  const finish = (ok: boolean, error?: string): ReplayPlaybookOutcome => {
    const elapsedMs = Math.round((performance.now() - perfStart) * 100) / 100;
    const speedupRatio =
      Math.round((recordedBrowserElapsedMs / Math.max(0.01, elapsedMs)) * 100) /
      100;
    return {
      ok,
      playbookId: playbook.id,
      elapsedMs,
      recordedBrowserElapsedMs,
      speedupRatio,
      stepsExecuted: stepResults.length,
      stepResults,
      extractedValues,
      ...(error !== undefined ? { error } : {}),
    };
  };

  if (!playbook || playbook.schemaVersion !== "1.0") {
    return finish(false, "Unsupported or invalid playbook schemaVersion");
  }
  if (!Array.isArray(playbook.steps) || playbook.steps.length === 0) {
    return finish(false, "Playbook contains no steps");
  }

  // Fail-closed pre-flight validation of declared inputParams & credentialRefs
  for (const param of playbook.inputParams ?? []) {
    if (
      !Object.prototype.hasOwnProperty.call(inputs, param) ||
      inputs[param] === undefined ||
      inputs[param] === null
    ) {
      return finish(false, `Missing required input parameter "${param}"`);
    }
  }
  for (const credRef of playbook.credentialRefs ?? []) {
    if (!parseCredentialRef(credRef)) {
      return finish(false, `Invalid credential reference "${credRef}"`);
    }
    const secret = lookupCredential(credRef, opts.credentials);
    if (secret === undefined || secret === "") {
      return finish(false, `Missing required credential "${credRef}"`);
    }
  }

  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowPrivateNetwork = opts.allowPrivateNetwork === true;
  const allowLoopback = opts.allowLoopback === true;
  const jar = new ReplayCookieJar(opts.cookies);

  for (const step of playbook.steps) {
    const stepPerfStart = performance.now();
    let method = (step.method || "GET").toUpperCase();
    let targetUrlStr = "";

    try {
      targetUrlStr = interpolateStringTemplate(
        step.urlTemplate,
        inputs,
        opts.credentials,
        extractedValues,
        true,
      );

      let currentUrl = assertValidHttpUrl(targetUrlStr, {
        allowPrivateNetwork,
        allowLoopback,
      });
      const initialOrigin = currentUrl.origin;

      const resolvedHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        const lower = k.toLowerCase();
        if (!STRIPPED_TEMPLATE_HEADERS.has(lower)) {
          resolvedHeaders[lower] = v;
        }
      }
      for (const [k, v] of Object.entries(step.headersTemplate ?? {})) {
        const lower = k.toLowerCase();
        if (STRIPPED_TEMPLATE_HEADERS.has(lower)) continue;
        resolvedHeaders[lower] = interpolateStringTemplate(
          v,
          inputs,
          opts.credentials,
          extractedValues,
          false,
        );
      }

      let bodyStr: string | undefined;
      if (
        step.bodyTemplate !== undefined &&
        method !== "GET" &&
        method !== "HEAD"
      ) {
        bodyStr = resolveBodyTemplate(
          step.bodyTemplate,
          resolvedHeaders["content-type"] || "",
          inputs,
          opts.credentials,
          extractedValues,
        );
      }

      let redirects = 0;
      let finalResponse: Response | null = null;

      while (true) {
        const sameOrigin = currentUrl.origin === initialOrigin;
        const reqHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(resolvedHeaders)) {
          const lower = k.toLowerCase();
          if (
            !sameOrigin &&
            (lower === "cookie" ||
              isSensitiveHeaderName(lower, SENSITIVE_HEADER_NAMES))
          ) {
            continue;
          }
          reqHeaders[k] = v;
        }
        if (sameOrigin && step.usesCookieJar) {
          const cookieHeader = jar.getHeaderForUrl(currentUrl);
          if (cookieHeader) {
            reqHeaders.cookie = cookieHeader;
          }
        }

        const response = await fetchFn(currentUrl.toString(), {
          method,
          headers: reqHeaders,
          ...(bodyStr !== undefined && method !== "GET" && method !== "HEAD"
            ? { body: bodyStr }
            : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });

        const setCookies =
          typeof response.headers.getSetCookie === "function"
            ? response.headers.getSetCookie()
            : response.headers.get("set-cookie")
              ? [response.headers.get("set-cookie")!]
              : [];
        if (setCookies.length > 0) {
          jar.applySetCookies(setCookies, currentUrl);
        }

        const location = response.headers.get("location");
        if (location && REDIRECT_STATUSES.has(response.status)) {
          if (redirects >= maxRedirects) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
          }
          await response.body?.cancel().catch(() => {});
          const nextResolved = new URL(location, currentUrl);
          currentUrl = assertValidHttpUrl(nextResolved.toString(), {
            allowPrivateNetwork,
            allowLoopback,
          });
          if (
            (response.status === 307 || response.status === 308) &&
            currentUrl.origin !== initialOrigin &&
            (MUTATING_METHODS.has(method) || bodyStr !== undefined)
          ) {
            throw new Error(
              `Cross-origin ${response.status} redirect refused for mutating method or body (${method})`,
            );
          }
          if (
            response.status === 301 ||
            response.status === 302 ||
            response.status === 303
          ) {
            method = "GET";
            bodyStr = undefined;
          }
          redirects += 1;
          continue;
        }

        finalResponse = response;
        targetUrlStr = currentUrl.toString();
        break;
      }

      const text = await finalResponse.text();
      const respMime = (
        finalResponse.headers.get("content-type") || ""
      ).toLowerCase();
      let parsedJson: unknown;
      if (respMime.includes("json") || /^\s*[\[{]/.test(text)) {
        try {
          parsedJson = JSON.parse(text);
        } catch {
          // leave undefined
        }
      }

      const stepExtracted: Record<string, unknown> = {};
      if (step.extractors?.length && parsedJson !== undefined) {
        for (const ext of step.extractors) {
          const val = evaluateJsonPath(parsedJson, ext.jsonPath);
          if (val !== undefined) {
            stepExtracted[ext.name] = val;
            extractedValues[`${step.id}.${ext.name}`] = val;
            extractedValues[ext.name] = val;
          }
        }
      }

      const stepOk = isStepStatusOk(finalResponse.status, step.expectedStatus);
      const stepElapsedMs =
        Math.round((performance.now() - stepPerfStart) * 100) / 100;

      stepResults.push({
        stepId: step.id,
        method,
        url: targetUrlStr,
        status: finalResponse.status,
        ok: stepOk,
        elapsedMs: stepElapsedMs,
        ...(parsedJson !== undefined ? { json: parsedJson } : {}),
        text,
        ...(Object.keys(stepExtracted).length > 0
          ? { extracted: stepExtracted }
          : {}),
        ...(!stepOk
          ? {
              error: `Unexpected HTTP status ${finalResponse.status} (expected ${step.expectedStatus})`,
            }
          : {}),
      });

      if (!stepOk) {
        return finish(
          false,
          `Step "${step.id}" failed with HTTP status ${finalResponse.status}`,
        );
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const stepElapsedMs =
        Math.round((performance.now() - stepPerfStart) * 100) / 100;
      stepResults.push({
        stepId: step.id,
        method,
        url: targetUrlStr || step.urlTemplate,
        status: 0,
        ok: false,
        elapsedMs: stepElapsedMs,
        error: message,
      });
      return finish(false, message);
    }
  }

  return finish(true);
}
