import type {
  AgentPageBridge,
  ApiDiscoverOptions,
  ApiDiscoverResult,
  ApiFieldSummary,
  ApiQueryOptions,
  ApiQueryResult,
  DiscoveredApiEndpoint,
} from "./types.js";

const DEFAULT_MAX_BYTES = 262_144;
const MAX_CANDIDATE_BODIES = 12;
const DEFAULT_MAX_ENDPOINTS = 10;
const DEFAULT_MAX_FIELDS = 24;

const ANALYTICS_HOST_OR_PATH_PATTERN =
  /(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|segment\.io|segment\.com|mixpanel\.com|clarity\.ms|hotjar\.com|sentry\.io|sentry-cdn\.com|datadoghq\.|newrelic\.|amplitude\.com|heap\.io|fullstory\.com|logrocket\.|facebook\.net|bat\.bing\.com)/i;

const NOISE_PATH_PATTERN =
  /(?:^|\/)(?:telemetry|metrics|beacon|pixel|collect|analytics|track|tracking|log-event|events?\/batch|__webpack_hmr|sockjs-node)(?:\/|\?|$)|\.hot-update\.json$/i;

const NOISE_RESOURCE_TYPES = new Set([
  "Beacon",
  "Ping",
  "Preflight",
  "WebSocket",
  "EventSource",
  "Image",
  "Stylesheet",
  "Font",
  "Media",
  "Script",
]);

const PAGINATION_HINT_KEYS = new Set([
  "total",
  "totalcount",
  "total_count",
  "totalelements",
  "totalitems",
  "total_items",
  "totalpages",
  "total_pages",
  "page",
  "pagesize",
  "page_size",
  "perpage",
  "per_page",
  "limit",
  "offset",
  "cursor",
  "next",
  "nextpage",
  "next_page",
  "nextcursor",
  "next_cursor",
  "hasmore",
  "has_more",
  "hasnext",
  "has_next",
  "pageinfo",
  "pagination",
  "meta",
  "links",
]);

const PREFERRED_ARRAY_KEYS = [
  "items",
  "results",
  "records",
  "rows",
  "list",
  "entries",
  "edges",
  "nodes",
  "hits",
  "docs",
  "data",
  "products",
  "users",
  "posts",
  "orders",
  "articles",
];

const SENSITIVE_KEY_WORDS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authorization",
  "cookie",
  "cookies",
  "setcookie",
  "apikey",
  "privatekey",
  "clientsecret",
  "sessionid",
  "jwt",
  "bearer",
  "cvv",
  "cvc",
]);

type RawNetworkEntry = NonNullable<
  Awaited<ReturnType<NonNullable<AgentPageBridge["network"]>>>
>["entries"][number];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check whether a property key is sensitive and must be stripped from API output.
 */
export function isSensitiveApiKey(key: string): boolean {
  const normalized = key.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  if (!normalized) return false;
  if (SENSITIVE_KEY_WORDS.has(normalized)) return true;
  if (
    normalized.endsWith("password") ||
    normalized.endsWith("passwd") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("token") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("authorization") ||
    normalized.endsWith("cookie") ||
    normalized.endsWith("cookies")
  ) {
    return true;
  }
  return false;
}

/**
 * Recursively redact/strip sensitive keys from objects and arrays.
 */
export function stripSensitiveFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveFields(item)) as T;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveApiKey(k)) continue;
    clean[k] = stripSensitiveFields(v);
  }
  return clean as T;
}

/**
 * Normalize a concrete request URL into a parameterized endpoint pattern by
 * replacing numeric IDs, UUIDs, and long hex/hash segments with `:id`.
 */
export function normalizeUrlPattern(rawUrl: string): string {
  const text = String(rawUrl ?? "").trim();
  if (!text) return "";

  const normalizePathname = (pathname: string): string =>
    pathname
      .split("/")
      .map((seg) => {
        if (!seg) return seg;
        if (/^\d+$/.test(seg)) return ":id";
        if (
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            seg,
          )
        ) {
          return ":id";
        }
        if (/^[0-9a-f]{16,}$/i.test(seg)) return ":id";
        if (/^(?=.*\d)[A-Za-z0-9_-]{20,}$/.test(seg)) return ":id";
        return seg;
      })
      .join("/");

  try {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text);
    const parsed = new URL(text, "http://localhost");
    const normPath = normalizePathname(parsed.pathname);
    return hasScheme ? `${parsed.origin}${normPath}` : normPath;
  } catch {
    const noQuery = text.split(/[?#]/)[0] ?? text;
    return normalizePathname(noQuery);
  }
}

function isNoiseEntry(entry: RawNetworkEntry): boolean {
  if (entry.type && NOISE_RESOURCE_TYPES.has(entry.type)) {
    return true;
  }
  const url = entry.url || "";
  if (ANALYTICS_HOST_OR_PATH_PATTERN.test(url)) return true;
  try {
    const parsed = new URL(url, "http://localhost");
    if (NOISE_PATH_PATTERN.test(parsed.pathname)) return true;
  } catch {
    if (NOISE_PATH_PATTERN.test(url)) return true;
  }
  return false;
}

function isJsonOrApiCandidate(entry: RawNetworkEntry): boolean {
  if (entry.finished === false || entry.error) return false;
  if (
    entry.status !== undefined &&
    (entry.status < 200 || entry.status >= 400 || entry.status === 204)
  ) {
    return false;
  }
  const mime = (entry.mime || "").toLowerCase();
  const url = (entry.url || "").toLowerCase();
  const type = (entry.type || "").toLowerCase();
  if (mime.includes("json") || mime.includes("graphql")) return true;
  if (type === "xhr" || type === "fetch") return true;
  if (/\.json(?:$|\?)|\/graphql(?:$|\?|\/)|\/api\//i.test(url)) return true;
  return false;
}

function unwrapRelayEdges(items: unknown[]): unknown[] {
  if (
    items.length > 0 &&
    items.every(
      (item) =>
        isPlainObject(item) && isPlainObject((item as { node?: unknown }).node),
    )
  ) {
    return items.map(
      (item) => (item as { node: Record<string, unknown> }).node,
    );
  }
  return items;
}

function isObjectRecordArray(
  value: unknown,
): value is Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const objCount = value.filter((item) => isPlainObject(item)).length;
  return objCount >= Math.ceil(value.length * 0.6);
}

function findBestArrayPath(
  root: unknown,
  prefix = "",
  depth = 0,
): { path: string; items: unknown[] } | undefined {
  if (depth > 4) return undefined;
  if (Array.isArray(root)) {
    if (isObjectRecordArray(root)) {
      return { path: prefix, items: root };
    }
    return undefined;
  }
  if (!isPlainObject(root)) return undefined;

  const entries = Object.entries(root);
  // Check preferred collection keys first in deterministic order.
  const orderedKeys = [
    ...PREFERRED_ARRAY_KEYS.filter((k) => k in root),
    ...entries.map(([k]) => k).filter((k) => !PREFERRED_ARRAY_KEYS.includes(k)),
  ];

  let best: { path: string; items: unknown[]; rank: number } | undefined;

  for (const key of orderedKeys) {
    const val = root[key];
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(val) && isObjectRecordArray(val)) {
      const prefBoost = PREFERRED_ARRAY_KEYS.includes(key.toLowerCase())
        ? 100
        : 0;
      const rank = prefBoost + val.length;
      if (!best || rank > best.rank) {
        best = { path: nextPath, items: val, rank };
      }
    } else if (isPlainObject(val)) {
      const nested = findBestArrayPath(val, nextPath, depth + 1);
      if (nested) {
        const rank = nested.items.length;
        if (!best || rank > best.rank) {
          best = { ...nested, rank };
        }
      }
    }
  }

  return best ? { path: best.path, items: best.items } : undefined;
}

function hasPaginationMetadata(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (PAGINATION_HINT_KEYS.has(key.toLowerCase())) return true;
  }
  for (const metaKey of ["meta", "pagination", "pageInfo", "links"]) {
    if (isPlainObject(obj[metaKey])) return true;
  }
  return false;
}

/**
 * Infer structural shape, array path, and primary record list of a parsed JSON payload.
 */
export function inferJsonShape(
  data: unknown,
  hint?: { url?: string; mime?: string },
): {
  shape: DiscoveredApiEndpoint["shape"];
  arrayPath?: string;
  itemCount?: number;
  primaryArray?: unknown[];
} {
  if (Array.isArray(data)) {
    if (data.length === 0 || isObjectRecordArray(data)) {
      const unwrapped = unwrapRelayEdges(data);
      return {
        shape: "array_of_objects",
        itemCount: unwrapped.length,
        primaryArray: unwrapped,
      };
    }
    return {
      shape: "json_other",
      itemCount: data.length,
    };
  }

  if (!isPlainObject(data)) {
    return { shape: "json_other" };
  }

  const found = findBestArrayPath(data);
  const topKeys = Object.keys(data);
  const onlyGraphqlTopKeys =
    topKeys.length > 0 &&
    topKeys.every((k) => k === "data" || k === "errors" || k === "extensions");
  const hintIsGraphql =
    Boolean(hint?.url && /graphql/i.test(hint.url)) ||
    Boolean(hint?.mime && /graphql/i.test(hint.mime));
  const looksGraphql =
    isPlainObject(data.data) &&
    (hintIsGraphql ||
      "errors" in data ||
      "extensions" in data ||
      (onlyGraphqlTopKeys &&
        Boolean(
          found?.path &&
          (found.path.endsWith(".edges") || found.path.endsWith(".nodes")),
        )));

  if (looksGraphql) {
    if (found) {
      const unwrapped = unwrapRelayEdges(found.items);
      return {
        shape: "graphql",
        arrayPath: found.path,
        itemCount: unwrapped.length,
        primaryArray: unwrapped,
      };
    }
    return { shape: "graphql" };
  }

  if (found) {
    const unwrapped = unwrapRelayEdges(found.items);
    const paginated = hasPaginationMetadata(data);
    return {
      shape: paginated ? "paginated_list" : "array_of_objects",
      arrayPath: found.path,
      itemCount: unwrapped.length,
      primaryArray: unwrapped,
    };
  }

  if (topKeys.length >= 2) {
    return { shape: "detail_record", itemCount: 1 };
  }

  return { shape: "json_other" };
}

function inferValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Infer compact `{ name, type }` field summaries from an array of records.
 */
export function inferFields(
  records: unknown[],
  maxFields = DEFAULT_MAX_FIELDS,
): ApiFieldSummary[] {
  const typeMap = new Map<string, Set<string>>();
  const sample = records.slice(0, 20);
  for (const record of sample) {
    if (!isPlainObject(record)) continue;
    for (const [key, val] of Object.entries(record)) {
      if (isSensitiveApiKey(key)) continue;
      let set = typeMap.get(key);
      if (!set) {
        set = new Set<string>();
        typeMap.set(key, set);
      }
      set.add(inferValueType(val));
    }
  }

  const fields: ApiFieldSummary[] = [];
  for (const [name, types] of typeMap.entries()) {
    if (fields.length >= maxFields) break;
    const nonNull = [...types].filter((t) => t !== "null");
    let type = "unknown";
    if (nonNull.length === 1) type = nonNull[0];
    else if (nonNull.length > 1) type = "mixed";
    else if (types.has("null")) type = "null";
    fields.push({ name, type });
  }
  return fields;
}

/**
 * Score a discovered JSON API endpoint in [0, 1] by structural richness and utility.
 */
export function scoreApiEndpoint(meta: {
  url: string;
  method?: string;
  status?: number;
  mime?: string;
  shape: DiscoveredApiEndpoint["shape"];
  itemCount?: number;
  fieldCount?: number;
  bytes?: number;
}): number {
  let score = 0;
  switch (meta.shape) {
    case "paginated_list":
    case "array_of_objects":
      score += 0.55;
      break;
    case "graphql":
      score += 0.5;
      break;
    case "detail_record":
      score += 0.3;
      break;
    default:
      score += 0.1;
      break;
  }

  const count = meta.itemCount ?? 0;
  if (count >= 10) score += 0.25;
  else if (count >= 3) score += 0.18;
  else if (count >= 1) score += 0.1;
  else if (meta.shape !== "detail_record") score -= 0.15;

  const fields = meta.fieldCount ?? 0;
  if (fields >= 4) score += 0.1;
  else if (fields >= 2) score += 0.05;

  const method = (meta.method || "GET").toUpperCase();
  if (method === "GET") score += 0.05;
  if (/\/api\/|\/v\d+\/|\/graphql/i.test(meta.url)) score += 0.05;
  if (meta.status !== undefined && meta.status >= 400) score -= 0.4;

  const clamped = Math.max(0, Math.min(1, score));
  return Math.round(clamped * 1000) / 1000;
}

function getByDotPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)];
    } else if (isPlainObject(cur)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/**
 * Filter, slice (offset/limit), project (`pick`), and sanitize API records.
 */
export function projectRecords(
  records: unknown[],
  options?: {
    where?: Record<string, string | number | boolean>;
    pick?: string[];
    offset?: number;
    limit?: number;
  },
): { totalItems: number; items: Record<string, unknown>[] } {
  const objectRecords = records.filter((r): r is Record<string, unknown> =>
    isPlainObject(r),
  );

  let filtered = objectRecords;
  if (options?.where && Object.keys(options.where).length > 0) {
    const entries = Object.entries(options.where);
    filtered = objectRecords.filter((rec) =>
      entries.every(([k, expected]) => {
        const val = k.includes(".") ? getByDotPath(rec, k) : rec[k];
        return val === expected;
      }),
    );
  }

  const totalItems = filtered.length;
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const limit =
    options?.limit !== undefined
      ? Math.max(0, Math.floor(options.limit))
      : filtered.length;

  const sliced = filtered.slice(offset, offset + limit);
  const pick = options?.pick?.filter(Boolean);

  const items = sliced.map((rec) => {
    const sanitized = stripSensitiveFields(rec);
    if (!pick || pick.length === 0) {
      return sanitized;
    }
    const projected: Record<string, unknown> = {};
    for (const key of pick) {
      if (isSensitiveApiKey(key)) continue;
      const val = key.includes(".")
        ? getByDotPath(sanitized, key)
        : sanitized[key];
      if (val !== undefined) {
        projected[key] = val;
      }
    }
    return projected;
  });

  return { totalItems, items };
}

function parseJsonBody(bodyRes: {
  json?: unknown;
  body?: string;
  text?: string;
  bytes?: number;
}): { parsed: unknown; bytes: number } | undefined {
  if (bodyRes.json !== undefined) {
    const bytes =
      bodyRes.bytes ?? Buffer.byteLength(JSON.stringify(bodyRes.json), "utf8");
    return { parsed: bodyRes.json, bytes };
  }
  const raw = bodyRes.body ?? bodyRes.text;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed);
    const bytes = bodyRes.bytes ?? Buffer.byteLength(raw, "utf8");
    return { parsed, bytes };
  } catch {
    return undefined;
  }
}

function preScoreEntry(entry: RawNetworkEntry): number {
  let score = 0;
  const mime = (entry.mime || "").toLowerCase();
  const url = (entry.url || "").toLowerCase();
  if (mime.includes("json")) score += 40;
  if (mime.includes("graphql") || url.includes("graphql")) score += 35;
  if (/\/api\/|\/v\d+\//i.test(url)) score += 20;
  if ((entry.method || "GET").toUpperCase() === "GET") score += 10;
  if ((entry.size ?? 0) > 100) score += 10;
  return score;
}

/**
 * Inspect observed network traffic on the current page and surface structured
 * JSON/GraphQL endpoints with inferred shapes and field schemas.
 */
export async function discoverApis(
  bridge: AgentPageBridge,
  options: ApiDiscoverOptions = {},
): Promise<ApiDiscoverResult> {
  if (typeof bridge.network !== "function") {
    return { endpoints: [], scanned: 0, skippedNoise: 0 };
  }

  const includeNoise = options.includeNoise ?? false;
  const maxEndpoints = Math.max(
    1,
    options.maxEndpoints ?? DEFAULT_MAX_ENDPOINTS,
  );
  const minScore = options.minScore ?? 0;

  const net = await bridge.network({
    includeNoise,
    ...(options.since !== undefined ? { since: options.since } : {}),
  });
  const entries = net?.entries ?? [];
  let skippedNoise = 0;
  const candidates: RawNetworkEntry[] = [];

  for (const entry of entries) {
    if (!includeNoise && isNoiseEntry(entry)) {
      skippedNoise += 1;
      continue;
    }
    if (isJsonOrApiCandidate(entry)) {
      candidates.push(entry);
    }
  }

  candidates.sort((a, b) => preScoreEntry(b) - preScoreEntry(a));
  const boundedCandidates = candidates.slice(0, MAX_CANDIDATE_BODIES);

  const endpoints: DiscoveredApiEndpoint[] = [];
  if (typeof bridge.responseBody !== "function") {
    return { endpoints, scanned: entries.length, skippedNoise };
  }

  for (let i = 0; i < boundedCandidates.length; i += 1) {
    const entry = boundedCandidates[i];
    let bodyRes;
    try {
      bodyRes = await bridge.responseBody(entry.id, {
        maxBytes: DEFAULT_MAX_BYTES,
      });
    } catch {
      continue;
    }
    if (!bodyRes) continue;
    const decoded = parseJsonBody(bodyRes);
    if (!decoded) continue;

    const { parsed, bytes } = decoded;
    const status = entry.status ?? bodyRes.status ?? 200;
    const mime = entry.mime ?? bodyRes.mime ?? "application/json";
    const shapeInfo = inferJsonShape(parsed, { url: entry.url, mime });
    const fields =
      shapeInfo.shape === "detail_record" && isPlainObject(parsed)
        ? inferFields([parsed])
        : shapeInfo.primaryArray
          ? inferFields(shapeInfo.primaryArray)
          : [];

    const score = scoreApiEndpoint({
      url: entry.url,
      method: entry.method,
      status,
      mime,
      shape: shapeInfo.shape,
      itemCount: shapeInfo.itemCount,
      fieldCount: fields.length,
      bytes,
    });

    if (score < minScore) continue;

    endpoints.push({
      id: `api_${i + 1}`,
      requestId: entry.id,
      method: (entry.method || "GET").toUpperCase(),
      url: entry.url,
      pattern: normalizeUrlPattern(entry.url),
      status,
      mime,
      shape: shapeInfo.shape,
      ...(shapeInfo.itemCount !== undefined
        ? { itemCount: shapeInfo.itemCount }
        : {}),
      ...(shapeInfo.arrayPath ? { arrayPath: shapeInfo.arrayPath } : {}),
      fields,
      score,
      bytes,
    });
  }

  endpoints.sort((a, b) => b.score - a.score);
  return {
    endpoints: endpoints.slice(0, maxEndpoints),
    scanned: entries.length,
    skippedNoise,
  };
}

function matchesPattern(
  endpoint: Pick<DiscoveredApiEndpoint, "url" | "pattern">,
  pattern: string,
): boolean {
  const needle = pattern.trim();
  if (!needle) return true;
  if (needle.includes("*")) {
    const escaped = needle
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    const regex = new RegExp(escaped, "i");
    return regex.test(endpoint.pattern) || regex.test(endpoint.url);
  }
  const lower = needle.toLowerCase();
  return (
    endpoint.pattern.toLowerCase().includes(lower) ||
    endpoint.url.toLowerCase().includes(lower)
  );
}

function enforceMaxBytes(
  items: Record<string, unknown>[],
  maxBytes: number,
): { items: Record<string, unknown>[]; truncated: boolean } {
  const serializedAll = Buffer.byteLength(JSON.stringify(items), "utf8");
  if (serializedAll <= maxBytes) {
    return { items, truncated: false };
  }
  const kept: Record<string, unknown>[] = [];
  let runningBytes = 2; // "[]"
  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (kept.length > 0 && runningBytes + itemBytes > maxBytes) {
      return { items: kept, truncated: true };
    }
    if (kept.length === 0 && itemBytes > maxBytes) {
      return { items: [], truncated: true };
    }
    kept.push(item);
    runningBytes += itemBytes;
  }
  return { items: kept, truncated: items.length > kept.length };
}

/**
 * Query a discovered JSON/GraphQL response with path traversal, `where`
 * equality filters, `pick` projection, pagination slicing, and sensitive field stripping.
 */
export async function queryApi(
  bridge: AgentPageBridge,
  options: ApiQueryOptions,
): Promise<ApiQueryResult> {
  if (typeof bridge.responseBody !== "function") {
    return {
      ok: false,
      totalItems: 0,
      returnedItems: 0,
      data: [],
      truncated: false,
      error: "Bridge does not support responseBody()",
    };
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let targetRequestId = options.requestId;
  let targetUrl: string | undefined;
  let detectedArrayPath = options.arrayPath;
  let detectedShape: DiscoveredApiEndpoint["shape"] | undefined;

  if (!targetRequestId) {
    const discovered = await discoverApis(bridge, {
      includeNoise: false,
      maxEndpoints: MAX_CANDIDATE_BODIES,
    });
    const matched = options.pattern
      ? discovered.endpoints.find((ep) => matchesPattern(ep, options.pattern!))
      : discovered.endpoints[0];

    if (!matched) {
      return {
        ok: false,
        totalItems: 0,
        returnedItems: 0,
        data: [],
        truncated: false,
        error: options.pattern
          ? `No discovered API endpoint matched pattern: ${options.pattern}`
          : "No JSON API endpoints discovered on current page",
      };
    }
    targetRequestId = matched.requestId;
    targetUrl = matched.url;
    detectedShape = matched.shape;
    if (!detectedArrayPath) detectedArrayPath = matched.arrayPath;
  }

  let bodyRes;
  try {
    bodyRes = await bridge.responseBody(targetRequestId, { maxBytes });
  } catch (err) {
    return {
      ok: false,
      requestId: targetRequestId,
      url: targetUrl,
      totalItems: 0,
      returnedItems: 0,
      data: [],
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const decoded = bodyRes ? parseJsonBody(bodyRes) : undefined;
  if (!decoded) {
    return {
      ok: false,
      requestId: targetRequestId,
      url: targetUrl,
      totalItems: 0,
      returnedItems: 0,
      data: [],
      truncated: false,
      error: "Target response body is empty or not valid JSON",
    };
  }

  const { parsed } = decoded;
  const shapeInfo = inferJsonShape(parsed, {
    url: targetUrl,
    mime: bodyRes.mime,
  });
  const shape = detectedShape ?? shapeInfo.shape;
  const effectivePath =
    options.arrayPath !== undefined
      ? options.arrayPath
      : (detectedArrayPath ?? shapeInfo.arrayPath);

  let rawCollection: unknown[] | undefined;
  if (effectivePath) {
    const traversed = getByDotPath(parsed, effectivePath);
    if (Array.isArray(traversed)) {
      rawCollection = unwrapRelayEdges(traversed);
    }
  } else if (Array.isArray(parsed)) {
    rawCollection = unwrapRelayEdges(parsed);
  } else if (shapeInfo.primaryArray) {
    rawCollection = shapeInfo.primaryArray;
  }

  if (!rawCollection) {
    if (isPlainObject(parsed)) {
      const sanitized = stripSensitiveFields(parsed);
      let outObj: Record<string, unknown> = sanitized;
      if (options.pick && options.pick.length > 0) {
        outObj = {};
        for (const k of options.pick) {
          if (isSensitiveApiKey(k)) continue;
          const v = k.includes(".") ? getByDotPath(sanitized, k) : sanitized[k];
          if (v !== undefined) outObj[k] = v;
        }
      }
      const bytes = Buffer.byteLength(JSON.stringify(outObj), "utf8");
      const truncated = Boolean(bodyRes.truncated) || bytes > maxBytes;
      return {
        ok: true,
        requestId: targetRequestId,
        ...(targetUrl ? { url: targetUrl } : {}),
        shape,
        totalItems: 1,
        returnedItems: 1,
        data: outObj,
        truncated,
      };
    }
    return {
      ok: false,
      requestId: targetRequestId,
      ...(targetUrl ? { url: targetUrl } : {}),
      shape,
      totalItems: 0,
      returnedItems: 0,
      data: [],
      truncated: Boolean(bodyRes.truncated),
      error: effectivePath
        ? `Array path "${effectivePath}" did not resolve to an array`
        : "Response JSON does not contain a queryable record collection",
    };
  }

  const projected = projectRecords(rawCollection, {
    where: options.where,
    pick: options.pick,
    offset: options.offset,
    limit: options.limit,
  });

  const bounded = enforceMaxBytes(projected.items, maxBytes);
  return {
    ok: true,
    requestId: targetRequestId,
    ...(targetUrl ? { url: targetUrl } : {}),
    shape,
    totalItems: projected.totalItems,
    returnedItems: bounded.items.length,
    data: bounded.items,
    truncated: Boolean(bodyRes.truncated) || bounded.truncated,
  };
}
