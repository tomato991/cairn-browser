// XHR/fetch observation: a per-page ring buffer of request metadata, safe URL
// formatting and response-body helpers. Pure logic so the browser runtime only
// forwards events and the Page layer only applies policy.

import { estimateTokens } from "./snapshot-tokens.js";

const SENSITIVE_QUERY =
  /token|access_token|auth|key|secret|sig|signature|password|session|jwt|code/i;
const ANALYTICS_HOSTS = [
  "google-analytics.com",
  "googletagmanager.com",
  "doubleclick.net",
  "segment.io",
  "segment.com",
  "mixpanel.com",
  "clarity.ms",
  "hotjar.com",
  "sentry.io",
  "sentry-cdn.com",
  "facebook.net",
  "bat.bing.com",
];
const NOISE_TYPES = new Set([
  "WebSocket",
  "EventSource",
  "Ping",
  "Beacon",
  "Preflight",
]);
const DEFAULT_MAX_ENTRIES = 500;
const MAX_URL_CHARS = 2048;
const MAX_QUERY_VALUE_CHARS = 256;
const DEFAULT_MAX_TOKENS = 800;
const BODY_MIME_EXACT = new Set([
  "application/json",
  "application/javascript",
  "application/x-ndjson",
]);
const SENSITIVE_JSON_KEYS = new Set([
  "access_token",
  "id_token",
  "refresh_token",
  "password",
]);

export type StoredUrl = {
  origin: string;
  pathname: string;
  query: Array<[string, string]>;
  fragment?: string;
  /** Sanitized full key used by urlIncludes filters. */
  key: string;
};

export type NetworkEntry = {
  id: string;
  requestId: string;
  seq: number;
  method: string;
  type: string;
  status: number;
  mime: string;
  size: number;
  url: StoredUrl;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  failed?: { errorText: string };
  fromCache?: boolean;
  frameId?: string;
  navEpoch: number;
  ownerTargetId: string;
  finished: boolean;
};

export type NetworkEventContext = {
  targetId: string;
  navEpoch: number;
  now: number;
};

export type NetworkFilter = {
  urlIncludes?: string;
  method?: string;
  type?: string;
  status?: "ok" | "error" | number;
  mime?: string;
  id?: string;
  includeNoise?: boolean;
  currentDocument?: boolean;
};

export type NetworkQueryOptions = {
  since?: number | "last";
  filter?: NetworkFilter;
  maxEntries?: number;
  maxTokens?: number;
  includeQuery?: boolean;
  detail?: boolean;
};

export type NetworkListEntry = {
  id: string;
  method: string;
  url: string;
  status: number;
  mime: string;
  size: number;
  type?: string;
  durationMs?: number;
  startedAt?: number;
  failed?: { errorText: string };
  fromCache?: boolean;
  frameId?: string;
  seq?: number;
  toJSON?(): string;
};

export type NetworkQueryResult = {
  entries: NetworkListEntry[];
  nextSince: number;
  dropped: number;
  truncated?: number;
  note?: string;
};

function clean(value: unknown, max = MAX_QUERY_VALUE_CHARS): string {
  const text = String(value ?? "").replace(
    /[\u0000-\u001f\u007f\u2028\u2029]/g,
    "",
  );
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join("") : text;
}

function parseQuery(search: string): Array<[string, string]> {
  if (!search) return [];
  const pairs: Array<[string, string]> = [];
  for (const part of search.replace(/^\?/, "").split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const name = decodePart(eq >= 0 ? part.slice(0, eq) : part);
    const value = eq >= 0 ? decodePart(part.slice(eq + 1)) : "";
    pairs.push([
      clean(name, 128),
      SENSITIVE_QUERY.test(name) ? "***" : clean(value),
    ]);
  }
  return pairs;
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function sanitizeFragment(fragment: string): string | undefined {
  const value = clean(fragment, 512).replace(/^#/, "");
  if (!value) return undefined;
  if (!value.includes("=")) return value;
  const pairs = parseQuery(value);
  return pairs.map(([name, item]) => `${name}=${item}`).join("&");
}

/** Parse a URL, strip credentials and redact sensitive query/fragment values. */
export function sanitizeUrl(raw: unknown): StoredUrl {
  const source = clean(raw, MAX_URL_CHARS).replace(/\\/g, "/");
  try {
    const url = new URL(source);
    url.username = "";
    url.password = "";
    const query = parseQuery(url.search);
    const fragment = sanitizeFragment(url.hash);
    const key = `${url.pathname}${query.length ? `?${query.map(([name, value]) => `${name}=${value}`).join("&")}` : ""}${fragment ? `#${fragment}` : ""}`;
    return {
      origin: url.origin,
      pathname: url.pathname || "/",
      query,
      ...(fragment ? { fragment } : {}),
      key,
    };
  } catch {
    const path = source.split(/[?#]/)[0] || source;
    return { origin: "", pathname: path, query: [], key: path };
  }
}

/** The URL shown to the agent; query values are omitted unless requested. */
export function displayUrl(url: StoredUrl, includeQuery = false): string {
  if (!includeQuery) return `${url.pathname}${url.query.length ? "?…" : ""}`;
  const query = url.query.length
    ? `?${url.query.map(([name, value]) => `${name}=${value}`).join("&")}`
    : "";
  return `${url.pathname}${query}${url.fragment ? `#${url.fragment}` : ""}`;
}

function hostname(url: StoredUrl): string {
  try {
    return new URL(`${url.origin}${url.pathname}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isNoiseEntry(
  entry: NetworkEntry,
  hosts: Map<string, boolean>,
): boolean {
  if (entry.type && NOISE_TYPES.has(entry.type)) return true;
  if (entry.url.pathname.endsWith("/favicon.ico")) return true;
  // For hierarchical URLs the pathname cannot affect the hostname.
  const { origin, pathname } = entry.url;
  const cacheable = pathname.startsWith("/");
  if (cacheable && !origin) return false;
  const cached = cacheable ? hosts.get(origin) : undefined;
  if (cached !== undefined) return cached;
  const host = hostname(entry.url);
  const noise = ANALYTICS_HOSTS.some(
    (item) => host === item || host.endsWith(`.${item}`),
  );
  if (cacheable) hosts.set(origin, noise);
  return noise;
}

function defaultTypeIncluded(entry: NetworkEntry): boolean {
  return entry.type === "XHR" || entry.type === "Fetch";
}

function shortMime(mime: string): string {
  const type = String(mime ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!type) return "-";
  if (type === "application/json" || type.endsWith("+json")) return "json";
  if (type === "application/x-ndjson") return "ndjson";
  if (type === "text/html") return "html";
  if (type === "text/css") return "css";
  if (type === "text/plain") return "text";
  if (type === "application/javascript" || type === "text/javascript")
    return "js";
  if (type === "application/xml" || type.endsWith("+xml")) return "xml";
  if (type.startsWith("image/")) return type.slice(6);
  if (type.startsWith("font/")) return "font";
  return type.replace(/^application\//, "");
}

function humanSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0B";
  if (size < 1024) return `${Math.round(size)}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

export function formatNetworkEntry(
  entry: NetworkEntry,
  options: { includeQuery?: boolean; detail?: boolean } = {},
): string {
  const status = entry.failed ? "ERR" : String(entry.status || 0);
  let line = `#${entry.seq} ${entry.method} ${status} ${shortMime(entry.mime)} ${humanSize(entry.size)} ${displayUrl(entry.url, options.includeQuery)}`;
  if (options.detail) {
    line += ` ${entry.type || "Other"}`;
    if (entry.durationMs !== undefined)
      line += ` ${Math.round(entry.durationMs)}ms`;
    if (entry.fromCache) line += " cache";
    if (entry.frameId) line += ` frame=${entry.frameId.slice(0, 8)}`;
    if (entry.failed?.errorText) line += ` ${entry.failed.errorText}`;
  }
  return line;
}

function matchesFilter(entry: NetworkEntry, filter: NetworkFilter): boolean {
  if (filter.id && entry.id !== filter.id && entry.requestId !== filter.id)
    return false;
  if (filter.urlIncludes && !entry.url.key.includes(filter.urlIncludes))
    return false;
  if (
    filter.method &&
    entry.method.toUpperCase() !== filter.method.toUpperCase()
  )
    return false;
  if (filter.type && entry.type.toLowerCase() !== filter.type.toLowerCase())
    return false;
  if (
    filter.mime &&
    !entry.mime.toLowerCase().includes(filter.mime.toLowerCase())
  )
    return false;
  if (filter.status !== undefined) {
    if (filter.status === "ok" && !(entry.status >= 200 && entry.status < 300))
      return false;
    if (filter.status === "error" && !(entry.failed || entry.status >= 400))
      return false;
    if (typeof filter.status === "number" && entry.status !== filter.status)
      return false;
  }
  return true;
}

function entryView(
  entry: NetworkEntry,
  options: { includeQuery?: boolean; detail?: boolean },
): NetworkListEntry {
  const view: NetworkListEntry = {
    id: entry.id,
    method: entry.method,
    url: displayUrl(entry.url, options.includeQuery),
    status: entry.status,
    mime: entry.mime,
    size: entry.size,
  };
  if (options.detail) {
    view.type = entry.type;
    view.durationMs = entry.durationMs;
    view.startedAt = entry.startedAt;
    view.seq = entry.seq;
    if (entry.failed) view.failed = entry.failed;
    if (entry.fromCache) view.fromCache = true;
    if (entry.frameId) view.frameId = entry.frameId;
  }
  // Serialized output uses the compact text form, keeping the list cheap for
  // agents that print the result while keeping fields available in code.
  Object.defineProperty(view, "toJSON", {
    value: () =>
      formatNetworkEntry(entry, {
        includeQuery: options.includeQuery,
        detail: options.detail,
      }),
    enumerable: false,
  });
  return view;
}

export class NetworkLog {
  readonly maxEntries: number;
  private slots: NetworkEntry[] = [];
  private head = 0;
  get entries(): NetworkEntry[] {
    return this.filterEntries(() => true);
  }

  filterEntries(matches: (entry: NetworkEntry) => boolean): NetworkEntry[] {
    const result: NetworkEntry[] = [];
    for (let i = 0; i < this.slots.length; i++) {
      const entry = this.slots[(this.head + i) % this.maxEntries];
      if (matches(entry)) result.push(entry);
    }
    return result;
  }

  dropped = 0;
  navEpoch = 0;
  cursor = 0;
  private seq = 0;
  get lastSeq(): number {
    return this.seq;
  }
  private hops = new Map<
    string,
    { hop: number; refs: number; first: NetworkEntry }
  >();
  // Generated IDs live separately: a literal requestId may itself end in "#2".
  private byId = new Map<string, NetworkEntry>();
  private byRequest = new Map<string, NetworkEntry>();

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries =
      Number.isInteger(maxEntries) && maxEntries > 0
        ? maxEntries
        : DEFAULT_MAX_ENTRIES;
  }

  record(event: any, context: NetworkEventContext): void {
    const method = event?.method;
    const params = event?.params ?? {};
    const requestId = params.requestId;
    if (typeof requestId !== "string" || !requestId) return;
    const now = context.now;
    const key = `${context.targetId}\u0000${requestId}`;
    if (method === "Network.requestWillBeSent") {
      if (params.redirectResponse && this.byRequest.has(key))
        this.settleRedirect(
          this.byRequest.get(key)!,
          params.redirectResponse,
          now,
        );
      const url = sanitizeUrl(params.request?.url);
      if (
        /^(?:data|blob):/i.test(String(params.request?.url ?? "")) ||
        url.pathname.endsWith("/favicon.ico")
      )
        return;
      const chain = this.hops.get(requestId);
      const hop = (chain?.hop ?? 0) + 1;
      const entry: NetworkEntry = {
        id: hop === 1 ? requestId : `${requestId}#${hop}`,
        requestId,
        seq: ++this.seq,
        method: String(params.request?.method ?? "GET").toUpperCase(),
        type: String(params.type ?? "Other"),
        status: 0,
        mime: "",
        size: 0,
        url,
        startedAt: now,
        navEpoch: context.navEpoch,
        ownerTargetId: context.targetId,
        finished: false,
      };
      // Index before eviction so even a one-slot log retains a live redirect.
      if (chain) {
        chain.hop = hop;
        chain.refs++;
        this.byId.set(entry.id, entry);
      } else this.hops.set(requestId, { hop, refs: 1, first: entry });
      this.byRequest.set(key, entry);
      this.append(entry);
      return;
    }
    if (method === "Network.responseReceived") {
      const entry = this.byRequest.get(key);
      if (!entry) return;
      const response = params.response ?? {};
      entry.status = Number(response.status) || entry.status;
      entry.mime = String(response.mimeType ?? entry.mime ?? "");
      if (params.type) entry.type = String(params.type);
      if (
        response.fromDiskCache === true ||
        response.fromServiceWorker === true ||
        response.fromPrefetchCache === true
      )
        entry.fromCache = true;
      return;
    }
    if (method === "Network.requestServedFromCache") {
      const entry = this.byRequest.get(key);
      if (entry) entry.fromCache = true;
      return;
    }
    if (method === "Network.loadingFinished") {
      const entry = this.byRequest.get(key);
      if (!entry) return;
      const length = Number(params.encodedDataLength);
      if (Number.isFinite(length) && length >= 0) entry.size = length;
      this.settleEntry(entry, now);
      return;
    }
    if (method === "Network.loadingFailed") {
      const entry = this.byRequest.get(key);
      if (!entry) return;
      entry.failed = {
        errorText: clean(
          params.errorText ?? params.blockedReason ?? "loading failed",
          200,
        ),
      };
      this.settleEntry(entry, now);
    }
  }

  private settleRedirect(
    entry: NetworkEntry,
    response: any,
    now: number,
  ): void {
    entry.status = Number(response?.status) || entry.status;
    entry.mime = String(response?.mimeType ?? entry.mime ?? "");
    if (response?.fromDiskCache === true) entry.fromCache = true;
    const length = Number(response?.encodedDataLength);
    if (Number.isFinite(length) && length >= 0) entry.size = length;
    this.settleEntry(entry, now);
  }

  private settleEntry(entry: NetworkEntry, now: number): void {
    entry.finished = true;
    entry.finishedAt = now;
    entry.durationMs = Math.max(0, now - entry.startedAt);
  }

  private append(entry: NetworkEntry): void {
    if (this.slots.length < this.maxEntries) {
      this.slots.push(entry);
      return;
    }
    const old = this.slots[this.head];
    this.slots[this.head] = entry;
    this.head = (this.head + 1) % this.maxEntries;
    this.dropped++;
    const key = `${old.ownerTargetId}\u0000${old.requestId}`;
    if (this.byRequest.get(key) === old) this.byRequest.delete(key);
    if (old.id !== old.requestId) this.byId.delete(old.id);
    const chain = this.hops.get(old.requestId)!;
    // FIFO leaves a contiguous suffix of hops; a fully evicted ID starts over.
    if (--chain.refs === 0) this.hops.delete(old.requestId);
    else
      chain.first = this.byId.get(
        `${old.requestId}#${chain.hop - chain.refs + 1}`,
      )!;
  }

  clear(): void {
    this.slots = [];
    this.head = 0;
    this.byId.clear();
    this.byRequest.clear();
    this.hops.clear();
    this.dropped = 0;
    this.cursor = 0;
  }

  find(id: string): NetworkEntry | undefined {
    const first = this.hops.get(id)?.first;
    const generated = this.byId.get(id);
    if (generated && (first?.id !== id || generated.seq < first.seq))
      return generated;
    return first;
  }
}

export function queryNetworkLog(
  log: NetworkLog,
  options: NetworkQueryOptions = {},
): NetworkQueryResult {
  const since =
    options.since === "last"
      ? log.cursor
      : Math.max(0, Number(options.since) || 0);
  const filter = options.filter ?? {};
  const hosts = new Map<string, boolean>();
  let hiddenByFilter = 0;
  const candidates = log.filterEntries((entry) => {
    if (entry.seq <= since) return false;
    if (filter.currentDocument && entry.navEpoch !== log.navEpoch) return false;
    if (!filter.includeNoise) {
      if (!defaultTypeIncluded(entry)) return false;
      if (isNoiseEntry(entry, hosts)) return false;
    } else if (isNoiseEntry(entry, hosts)) {
      // Analytics/favicons stay hidden even when noise types are requested.
      hiddenByFilter += 1;
      return false;
    }
    if (!matchesFilter(entry, filter)) return false;
    return true;
  });
  const requested = Number(options.maxEntries);
  const maxEntries =
    Number.isInteger(requested) && requested > 0
      ? Math.min(requested, log.maxEntries)
      : Math.min(50, log.maxEntries);
  const requestedTokens = Number(options.maxTokens);
  const budget =
    Number.isFinite(requestedTokens) && requestedTokens > 0
      ? requestedTokens
      : DEFAULT_MAX_TOKENS;
  // Each compact JSON string costs at least two quotes plus a separator.
  // Search whole serialized suffixes to preserve escaping and fractional CJK rounding.
  const kept = candidates.slice(-Math.min(maxEntries, Math.ceil(budget / 3)));
  const display = {
    includeQuery: options.includeQuery,
    detail: options.detail,
  };
  const lines = kept.map((entry) => formatNetworkEntry(entry, display));
  let start = 0;
  const fits = (suffix: string[]) => {
    const json = JSON.stringify(suffix);
    // The heuristic charges at most two tokens per UTF-16 code unit.
    return json.length * 2 <= budget || estimateTokens(json) <= budget;
  };
  if (lines.length && !fits(lines)) {
    start = 1;
    let end = lines.length;
    while (start < end) {
      const mid = Math.floor((start + end) / 2);
      if (!fits(lines.slice(mid))) start = mid + 1;
      else end = mid;
    }
  }
  const views = kept.slice(start).map((entry) => entryView(entry, display));
  const truncated = candidates.length - views.length;
  const nextSince = candidates.length
    ? candidates[candidates.length - 1].seq
    : since;
  log.cursor = Math.max(log.cursor, log.lastSeq);
  return {
    entries: views,
    nextSince,
    dropped: log.dropped,
    ...(truncated || hiddenByFilter
      ? {
          truncated: truncated + hiddenByFilter,
          note: `${truncated + hiddenByFilter} more, use since=${nextSince}`,
        }
      : {}),
  };
}

/** MIME types whose bodies may be read as text. */
export function bodyMimeAllowed(mime: unknown): boolean {
  const type = String(mime ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!type || type === "text/event-stream") return false;
  if (BODY_MIME_EXACT.has(type)) return true;
  if (type.startsWith("text/")) return true;
  if (type.endsWith("+json") || type.endsWith("+xml")) return true;
  return type === "application/xml";
}

export function redactJsonTokens(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJsonTokens);
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      output[key] = SENSITIVE_JSON_KEYS.has(key.toLowerCase())
        ? "[redacted]"
        : redactJsonTokens(child);
    }
    return output;
  }
  return value;
}

export const UNTRUSTED_BODY_PREFIX = "[untrusted response body]\n";
