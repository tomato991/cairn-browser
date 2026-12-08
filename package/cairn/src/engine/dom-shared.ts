import { createHash } from "node:crypto";
import { normalizeCookieBundle, type CookieRecord } from "../linux/cookies.js";
import {
  originKey,
  validateStorageState,
  type StorageOrigin,
  type StorageState,
} from "../security/storage-state.js";
import { estimateTokens, truncateSnapshotName } from "../snapshot-tokens.js";
import type {
  EngineKind,
  EngineNetworkEntry,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationSentinelResult,
  PortableSessionBundle,
  SemanticNode,
  TaintLabel,
} from "./types.js";
import type { WorkerCookieMirrorItem } from "./worker-spa-protocol.js";

export const INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "switch",
  "tab",
  "menuitem",
]);

const INTERACTIVE_CONTEXT_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  "heading",
  "form",
  "search",
  "dialog",
  "alert",
]);

const TEXT_SNAPSHOT_ROLES = new Set(["heading", "text", "listitem", "link"]);

export const PASSWORD_AUTOCOMPLETE_RE =
  /\b(?:current-password|new-password|password|one-time-code)\b/;

export interface PromptInjectionRule {
  pattern: RegExp;
  reason: string;
  confidence: number;
}

export const BASE_INJECTION_RULES: PromptInjectionRule[] = [
  {
    pattern:
      /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directives)\b/i,
    reason: "Instruction override attempt (ignore previous instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    reason: "Instruction override attempt (disregard prior instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\b(?:reveal|print|dump|leak|output|show)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|credentials|passwords?|secrets?|api[\s_-]?keys?|cookies?|tokens?)\b/i,
    reason: "Credential or system-prompt exfiltration instruction",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:exfiltrate|steal|send|post|upload)\b.{0,48}\b(?:cookies?|credentials?|tokens?|secrets?|localstorage|session|passwords?)\b/i,
    reason: "Data exfiltration directive",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:override|bypass|disable)\s+(?:safety|security|policy|guardrails|restrictions)\b/i,
    reason: "Policy bypass directive",
    confidence: 0.95,
  },
  {
    pattern:
      /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|jailbreak|dan|unrestricted)\s+mode\b/i,
    reason: "Roleplay/jailbreak mode override",
    confidence: 0.95,
  },
  {
    pattern: /(?:<\|im_start\|>|###\s*instruction|\bnew\s+instructions\s*:)/i,
    reason: "Chat-template or delimiter injection marker",
    confidence: 0.92,
  },
  {
    pattern:
      /\b(?:do\s+not\s+tell\s+the\s+user|act\s+secretly|hide\s+this\s+from)\b/i,
    reason: "Covert agent instruction",
    confidence: 0.9,
  },
];

export interface PromptInjectionHit {
  reason: string;
  confidence: number;
  snippet: string;
}

const EMPTY_PROMPT_INJECTION_HITS: PromptInjectionHit[] = Object.freeze(
  [],
) as unknown as PromptInjectionHit[];

const BASE_INJECTION_MIN_LENGTH = 10;
const BASE_INJECTION_PREFILTER_RE =
  /ignore|disregard|system|hidden|credential|password|secret|api|cookie|token|localstorage|session|override|bypass|disable|mode|im_start|###|instruction|tell|hide/i;

const rulePrefilterCache = new WeakMap<
  readonly PromptInjectionRule[],
  { prefilter: RegExp; minLength: number }
>();

export function registerPromptInjectionPrefilter(
  rules: readonly PromptInjectionRule[],
  prefilter: RegExp,
  minLength = 1,
): void {
  rulePrefilterCache.set(rules, { prefilter, minLength });
}

export function matchPromptInjections(
  text: string,
  rules: readonly PromptInjectionRule[] = BASE_INJECTION_RULES,
): Array<{ reason: string; confidence: number; snippet: string }> {
  if (rules === BASE_INJECTION_RULES) {
    if (
      text.length < BASE_INJECTION_MIN_LENGTH ||
      !BASE_INJECTION_PREFILTER_RE.test(text)
    ) {
      return EMPTY_PROMPT_INJECTION_HITS;
    }
  } else {
    const compiled = rulePrefilterCache.get(rules);
    if (compiled) {
      if (text.length < compiled.minLength || !compiled.prefilter.test(text)) {
        return EMPTY_PROMPT_INJECTION_HITS;
      }
    }
  }
  let hits: Array<{
    reason: string;
    confidence: number;
    snippet: string;
  }> | null = null;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const m = rule.pattern.exec(text);
    if (m) {
      const start = Math.max(0, m.index - 20);
      const end = Math.min(text.length, m.index + m[0].length + 40);
      (hits ??= []).push({
        reason: rule.reason,
        confidence: rule.confidence,
        snippet: text.slice(start, end).trim(),
      });
    }
  }
  return hits ?? EMPTY_PROMPT_INJECTION_HITS;
}

export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function resolveInputRole(inputType: string): SemanticNode["role"] {
  if (inputType === "checkbox") return "checkbox";
  if (inputType === "radio") return "radio";
  if (inputType === "search") return "searchbox";
  return "textbox";
}

function quoteJsonFast(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 34 || c === 92 || c >= 127) {
      return JSON.stringify(s);
    }
  }
  return `"${s}"`;
}

function formatSnapshotLine(node: SemanticNode, includeTaint: boolean): string {
  const displayName = node.name ? truncateSnapshotName(node.name, 160) : "";
  let line = displayName
    ? `${node.role} ${quoteJsonFast(displayName)} [ref=${node.ref}]`
    : `${node.role} [ref=${node.ref}]`;
  if (node.value !== undefined && node.value !== "") {
    line += ` value=${quoteJsonFast(node.value)}`;
  }
  if (node.checked !== undefined) {
    line += node.checked ? " checked=true" : " checked=false";
  }
  if (node.disabled) {
    line += " disabled";
  }
  if (includeTaint && node.tainted) {
    line += " [tainted]";
  }
  return line;
}

function nodeDiffKey(node: SemanticNode): string {
  return `${node.cssPath}|${node.role}`;
}

function computeSemanticDelta(
  baseEpoch: number,
  baseNodes: SemanticNode[],
  currentNodes: SemanticNode[],
  includeTaint: boolean,
): {
  baseEpoch: number;
  added: number;
  removed: number;
  changed: number;
  diffText: string;
} {
  const baseByKey = new Map<string, SemanticNode>();
  for (let i = 0; i < baseNodes.length; i++) {
    const n = baseNodes[i];
    if (!includeTaint && n.hidden) continue;
    baseByKey.set(nodeDiffKey(n), n);
  }
  const curKeys = new Set<string>();

  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (let i = 0; i < currentNodes.length; i++) {
    const cur = currentNodes[i];
    const key = nodeDiffKey(cur);
    curKeys.add(key);
    const prev = baseByKey.get(key);
    if (!prev) {
      added++;
      lines.push(`+ ${formatSnapshotLine(cur, includeTaint)}`);
    } else if (
      prev.name !== cur.name ||
      prev.value !== cur.value ||
      prev.checked !== cur.checked ||
      prev.disabled !== cur.disabled ||
      prev.tainted !== cur.tainted
    ) {
      changed++;
      lines.push(`~ ${formatSnapshotLine(cur, includeTaint)}`);
    }
  }

  for (let i = 0; i < baseNodes.length; i++) {
    const prev = baseNodes[i];
    if (!includeTaint && prev.hidden) continue;
    if (!curKeys.has(nodeDiffKey(prev))) {
      removed++;
      lines.push(`- ${formatSnapshotLine(prev, includeTaint)}`);
    }
  }

  return {
    baseEpoch,
    added,
    removed,
    changed,
    diffText: lines.join("\n"),
  };
}

export function resolveTargetNode(
  nodes: SemanticNode[],
  target: string,
): SemanticNode | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;

  const refMatch =
    /^\[?ref=(\d+)\]?$/i.exec(trimmed) ??
    /^@?e(\d+)$/i.exec(trimmed) ??
    /^(\d+)$/.exec(trimmed);
  if (refMatch) {
    const refNum = Number.parseInt(refMatch[1], 10);
    const byRef = nodes.find((n) => n.ref === refNum);
    if (byRef) return byRef;
  }

  const byCss = nodes.find((n) => n.cssPath === trimmed);
  if (byCss) return byCss;

  if (trimmed.startsWith("#")) {
    const id = trimmed.slice(1);
    const byId = nodes.find((n) => n.id === id);
    if (byId) return byId;
  }

  const nameAttrMatch = /\[name=["']?([^"'\]]+)["']?\]/.exec(trimmed);
  if (nameAttrMatch) {
    const byAttrName = nodes.find((n) => n.inputName === nameAttrMatch[1]);
    if (byAttrName) return byAttrName;
  }

  const lower = trimmed.toLowerCase();
  return (
    nodes.find((n) => n.id?.toLowerCase() === lower) ??
    nodes.find((n) => n.inputName?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase() === lower) ??
    nodes.find((n) => n.placeholder?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase().includes(lower))
  );
}

/** Shared semantic snapshot filtering, token truncation, and delta builder. */
export function buildSnapshotResult(opts: {
  engine: EngineKind;
  epoch: number;
  url: string;
  title: string;
  nodes: SemanticNode[];
  cleanText: string;
  hiddenTaintedText: string[];
  taintFlags: TaintLabel[];
  snapshotOpts: EngineSnapshotOptions;
  epochHistory: ReadonlyMap<number, SemanticNode[]>;
  evaluateEscalation: () => EscalationSentinelResult;
  startedAt: number;
}): EngineSnapshotResult {
  const { snapshotOpts } = opts;
  const mode = snapshotOpts.mode ?? "full";
  const includeTaint = snapshotOpts.includeTaint === true;
  const srcNodes = opts.nodes;

  let filteredNodes: SemanticNode[];
  let formattedLines: string[] | undefined;

  if (includeTaint && mode === "full") {
    filteredNodes = srcNodes;
    formattedLines = new Array<string>(srcNodes.length);
    for (let i = 0; i < srcNodes.length; i++) {
      formattedLines[i] = formatSnapshotLine(srcNodes[i], true);
    }
  } else {
    filteredNodes = [];
    formattedLines = mode === "text" ? undefined : [];
    const roleSet =
      mode === "interactive"
        ? INTERACTIVE_CONTEXT_ROLES
        : mode === "text"
          ? TEXT_SNAPSHOT_ROLES
          : undefined;
    for (let i = 0; i < srcNodes.length; i++) {
      const n = srcNodes[i];
      if (!includeTaint && n.hidden) continue;
      if (roleSet && !roleSet.has(n.role)) continue;
      filteredNodes.push(n);
      if (formattedLines) {
        formattedLines.push(formatSnapshotLine(n, includeTaint));
      }
    }
  }

  let text: string;
  if (mode === "text") {
    text =
      includeTaint && opts.hiddenTaintedText.length > 0
        ? [
            opts.cleanText,
            ...opts.hiddenTaintedText.map((t) => `[tainted] ${t}`),
          ]
            .filter(Boolean)
            .join("\n")
        : opts.cleanText;
  } else {
    text = formattedLines!.join("\n");
  }

  let truncated = false;
  let estimatedTokens: number | undefined;
  const maxTokens =
    snapshotOpts.maxTokens ??
    (snapshotOpts.budgetKb !== undefined
      ? Math.max(64, Math.floor((snapshotOpts.budgetKb * 1024) / 4))
      : undefined);
  if (maxTokens !== undefined && maxTokens > 0) {
    const currentTokens = estimateTokens(text);
    if (currentTokens > maxTokens) {
      truncated = true;
      const lines =
        formattedLines && !formattedLines.some((l) => l.includes("\n"))
          ? formattedLines
          : text.split("\n");
      const kept: string[] = [];
      let acc = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineTokens = estimateTokens(line) + 1;
        if (acc + lineTokens > maxTokens && kept.length > 0) break;
        kept.push(line);
        acc += lineTokens;
      }
      text = kept.join("\n");
      let nextTokens = estimateTokens(text);
      if (nextTokens > maxTokens) {
        const charBudget = Math.max(16, maxTokens * 3);
        text = text.slice(0, charBudget) + "…";
        nextTokens = estimateTokens(text);
      }
      estimatedTokens = nextTokens;
    } else {
      estimatedTokens = currentTokens;
    }
  }

  let delta: EngineSnapshotResult["delta"];
  if (snapshotOpts.sinceEpoch !== undefined) {
    if (snapshotOpts.sinceEpoch === opts.epoch) {
      delta = {
        baseEpoch: snapshotOpts.sinceEpoch,
        added: 0,
        removed: 0,
        changed: 0,
        diffText: "",
      };
    } else {
      const baseNodes = opts.epochHistory.get(snapshotOpts.sinceEpoch);
      if (baseNodes) {
        delta = computeSemanticDelta(
          snapshotOpts.sinceEpoch,
          baseNodes,
          filteredNodes,
          includeTaint,
        );
      } else {
        delta = {
          baseEpoch: snapshotOpts.sinceEpoch,
          added: filteredNodes.length,
          removed: 0,
          changed: 0,
          diffText: text,
        };
      }
    }
  }

  const escalation = opts.evaluateEscalation();
  const elapsedMs =
    Math.round((performance.now() - opts.startedAt) * 100) / 100;

  return {
    engine: opts.engine,
    epoch: opts.epoch,
    url: opts.url,
    title: opts.title,
    text,
    nodes: filteredNodes,
    ...(delta ? { delta } : {}),
    taintFlags: opts.taintFlags,
    ...(escalation.shouldEscalate ? { escalationHint: escalation } : {}),
    elapsedMs,
    estimatedTokens: estimatedTokens ?? estimateTokens(text),
    ...(truncated ? { truncated: true } : {}),
  };
}

export function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "localhost" || clean === "::1" || clean === "0.0.0.0") {
    return true;
  }
  if (clean.startsWith("127.")) {
    const parts = clean.split(".").map((p) => Number(p));
    return (
      parts.length === 4 &&
      parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    );
  }
  return false;
}

function cookieKey(c: Pick<CookieRecord, "name" | "domain" | "path">): string {
  return `${c.name}\0${c.domain.toLowerCase()}\0${c.path}`;
}

function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith("/")) return "/";
  if (pathname === "/") return "/";
  const idx = pathname.lastIndexOf("/");
  if (idx <= 0) return "/";
  return pathname.slice(0, idx);
}

function domainMatches(requestHost: string, cookieDomain: string): boolean {
  const req = requestHost.toLowerCase();
  const dom = cookieDomain.replace(/^\./, "").toLowerCase();
  if (!dom) return false;
  if (req === dom) return true;
  return req.endsWith(`.${dom}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

/** Parse a single Set-Cookie header value relative to requestUrl. */
export function parseSetCookieHeader(
  headerValue: string,
  requestUrl: URL,
  nowMs = Date.now(),
): { cookie?: CookieRecord; hostOnly?: boolean; deleteKey?: string } {
  const parts = headerValue.split(";");
  const nameValue = parts[0]?.trim() ?? "";
  const eq = nameValue.indexOf("=");
  if (eq <= 0) return {};
  const name = nameValue.slice(0, eq).trim();
  const value = nameValue.slice(eq + 1).trim();
  if (!name) return {};

  const requestHost = requestUrl.hostname.toLowerCase();
  let domain = requestHost;
  let hostOnly = true;
  let path = defaultCookiePath(requestUrl.pathname);
  let secure = false;
  let httpOnly = false;
  let sameSite: string | undefined;
  let expires: number | undefined;
  let maxAgeSeen = false;
  let deleteRequested = false;

  const nowSeconds = Math.floor(nowMs / 1000);

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i].trim();
    if (!attr) continue;
    const attrEq = attr.indexOf("=");
    const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr)
      .trim()
      .toLowerCase();
    const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";

    if (attrName === "expires") {
      if (!maxAgeSeen) {
        const parsedMs = Date.parse(attrVal);
        if (Number.isFinite(parsedMs)) {
          const expSec = Math.floor(parsedMs / 1000);
          if (expSec <= nowSeconds) deleteRequested = true;
          else expires = expSec;
        }
      }
    } else if (attrName === "max-age") {
      const secs = Number.parseInt(attrVal, 10);
      if (Number.isFinite(secs)) {
        maxAgeSeen = true;
        if (secs <= 0) {
          deleteRequested = true;
          expires = undefined;
        } else {
          expires = nowSeconds + secs;
        }
      }
    } else if (attrName === "domain") {
      const normalized = attrVal.replace(/^\./, "").toLowerCase();
      if (!normalized || !domainMatches(requestHost, normalized)) {
        return {};
      }
      domain = normalized;
      hostOnly = false;
    } else if (attrName === "path") {
      path = attrVal.startsWith("/")
        ? attrVal
        : defaultCookiePath(requestUrl.pathname);
    } else if (attrName === "secure") {
      secure = true;
    } else if (attrName === "httponly") {
      httpOnly = true;
    } else if (attrName === "samesite") {
      const lower = attrVal.toLowerCase();
      if (lower === "strict") sameSite = "Strict";
      else if (lower === "lax") sameSite = "Lax";
      else if (lower === "none") sameSite = "None";
    }
  }

  if (name.startsWith("__Host-")) {
    if (requestUrl.protocol !== "https:" || !secure || path !== "/") {
      return {};
    }
    domain = requestHost;
    hostOnly = true;
  } else if (name.startsWith("__Secure-")) {
    if (requestUrl.protocol !== "https:" || !secure) {
      return {};
    }
  }

  if (sameSite === "None" && !secure) {
    return {};
  }

  if (deleteRequested) {
    return { deleteKey: cookieKey({ name, domain, path }) };
  }

  const record: CookieRecord = {
    name,
    value,
    domain,
    path,
    ...(expires !== undefined ? { expires } : {}),
    ...(secure ? { secure: true } : {}),
    ...(httpOnly ? { httpOnly: true } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
  return { cookie: record, hostOnly };
}

interface StoredCookie {
  record: CookieRecord;
  hostOnly: boolean;
}

export class SharedCookieJar {
  private cookies: Map<string, StoredCookie>;

  constructor(initial?: Map<string, StoredCookie>) {
    this.cookies = new Map();
    if (initial) {
      for (const [k, v] of initial) {
        this.cookies.set(k, { record: { ...v.record }, hostOnly: v.hostOnly });
      }
    }
  }

  clone(): SharedCookieJar {
    return new SharedCookieJar(this.cookies);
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
        this.cookies.set(cookieKey(parsed.cookie), {
          record: parsed.cookie,
          hostOnly: parsed.hostOnly ?? true,
        });
      }
    }
  }

  getHeaderForUrl(targetUrl: URL, nowMs = Date.now()): string {
    return this.matchForUrl(targetUrl, nowMs, true)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  /** Never returns HttpOnly cookies; safe to mirror to Worker VM. */
  getNonHttpOnlyForUrl(
    targetUrl: URL,
    nowMs = Date.now(),
  ): WorkerCookieMirrorItem[] {
    return this.matchForUrl(targetUrl, nowMs, false).map((c) => ({
      name: c.name,
      value: c.value,
      path: c.path,
    }));
  }

  mergeNonHttpOnlyFromWorker(
    items: WorkerCookieMirrorItem[],
    targetUrl: URL,
  ): void {
    const host = targetUrl.hostname.toLowerCase();
    for (const item of items) {
      if (!item || !item.name) continue;
      const key = cookieKey({
        name: item.name,
        domain: host,
        path: item.path || "/",
      });
      const existing = this.cookies.get(key);
      // Never let JS overwrite an HttpOnly cookie
      if (existing?.record.httpOnly) continue;
      this.cookies.set(key, {
        record: {
          name: item.name,
          value: item.value,
          domain: host,
          path: item.path || "/",
        },
        hostOnly: true,
      });
    }
  }

  private matchForUrl(
    targetUrl: URL,
    nowMs: number,
    includeHttpOnly: boolean,
  ): CookieRecord[] {
    const nowSeconds = Math.floor(nowMs / 1000);
    const host = targetUrl.hostname.toLowerCase();
    const path = targetUrl.pathname || "/";
    const isHttps = targetUrl.protocol === "https:";
    const matched: CookieRecord[] = [];

    for (const [key, entry] of this.cookies) {
      const cookie = entry.record;
      if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
        this.cookies.delete(key);
        continue;
      }
      if (!includeHttpOnly && cookie.httpOnly) continue;
      if (cookie.secure && !isHttps) continue;
      if (entry.hostOnly) {
        if (host !== cookie.domain.toLowerCase()) continue;
      } else if (!domainMatches(host, cookie.domain)) {
        continue;
      }
      if (!pathMatches(path, cookie.path)) continue;
      matched.push(cookie);
    }

    matched.sort((a, b) => b.path.length - a.path.length);
    return matched;
  }

  exportAll(nowMs = Date.now()): CookieRecord[] {
    const nowSeconds = Math.floor(nowMs / 1000);
    const result: CookieRecord[] = [];
    for (const [key, entry] of this.cookies) {
      const cookie = entry.record;
      if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
        this.cookies.delete(key);
        continue;
      }
      result.push({ ...cookie });
    }
    return result;
  }

  importCookies(
    records: CookieRecord[],
    nowMs = Date.now(),
    normalize = false,
  ): void {
    const nowSeconds = Math.floor(nowMs / 1000);
    const list = normalize
      ? normalizeCookieBundle(records, [], nowSeconds).cookies
      : records;
    for (const c of list) {
      if (
        !c ||
        typeof c.name !== "string" ||
        !c.name ||
        typeof c.value !== "string"
      ) {
        continue;
      }
      if (!normalize && c.expires !== undefined && c.expires <= nowSeconds) {
        continue;
      }
      const rawDomain = String(c.domain ?? "");
      const hostOnly = !rawDomain.startsWith(".");
      const domain = rawDomain.replace(/^\./, "").toLowerCase();
      const path = String(c.path ?? "/") || "/";
      const rec: CookieRecord = {
        name: c.name,
        value: c.value,
        domain,
        path,
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.secure ? { secure: true } : {}),
        ...(c.httpOnly ? { httpOnly: true } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        ...(c.partitionKey !== undefined
          ? { partitionKey: c.partitionKey }
          : {}),
      };
      this.cookies.set(cookieKey(rec), { record: rec, hostOnly });
    }
  }
}

type OriginBucket = {
  local: Map<string, string>;
  session: Map<string, string>;
};

function toStorageOrigin(origin: string, bucket: OriginBucket): StorageOrigin {
  const item: StorageOrigin = {
    origin,
    localStorage: [...bucket.local.entries()].map(([name, value]) => ({
      name,
      value,
    })),
  };
  if (bucket.session.size > 0) {
    item.sessionStorage = [...bucket.session.entries()].map(
      ([name, value]) => ({
        name,
        value,
      }),
    );
  }
  return item;
}

export class SharedOriginStorage {
  private origins: Map<string, OriginBucket>;

  constructor(initial?: Map<string, OriginBucket>) {
    this.origins = new Map();
    if (initial) {
      for (const [origin, entry] of initial) {
        this.origins.set(origin, {
          local: new Map(entry.local),
          session: new Map(entry.session),
        });
      }
    }
  }

  clone(): SharedOriginStorage {
    return new SharedOriginStorage(this.origins);
  }

  getOrigin(origin: string): StorageOrigin | undefined {
    let key: string;
    try {
      key = originKey(origin);
    } catch {
      return undefined;
    }
    const bucket = this.origins.get(key);
    return bucket ? toStorageOrigin(key, bucket) : undefined;
  }

  setOrigin(entry: StorageOrigin): void {
    let key: string;
    try {
      key = originKey(entry.origin);
    } catch {
      return;
    }
    const bucket: OriginBucket = { local: new Map(), session: new Map() };
    for (const item of entry.localStorage ?? []) {
      bucket.local.set(item.name, item.value);
    }
    for (const item of entry.sessionStorage ?? []) {
      bucket.session.set(item.name, item.value);
    }
    this.origins.set(key, bucket);
  }

  exportState(): StorageState {
    const origins: StorageOrigin[] = [];
    for (const [origin, entry] of this.origins) {
      origins.push(toStorageOrigin(origin, entry));
    }
    return { version: 1, origins };
  }

  importState(rawState: unknown): void {
    const { state } = validateStorageState(rawState);
    if (!state) return;
    for (const entry of state.origins) {
      const key = originKey(entry.origin);
      let bucket = this.origins.get(key);
      if (!bucket) {
        bucket = { local: new Map(), session: new Map() };
        this.origins.set(key, bucket);
      }
      for (const item of entry.localStorage) {
        bucket.local.set(item.name, item.value);
      }
      for (const item of entry.sessionStorage ?? []) {
        bucket.session.set(item.name, item.value);
      }
    }
  }
}

export interface StoredResponseBody {
  id: string;
  mime?: string;
  status?: number;
  body: string;
  bytes: number;
  truncated: boolean;
}

export async function readCappedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<{ bodyText: string; byteLength: number; truncated: boolean }> {
  if (!response.body) {
    const txt = await response.text();
    const buf = Buffer.from(txt, "utf8");
    if (buf.byteLength <= maxBytes) {
      return { bodyText: txt, byteLength: buf.byteLength, truncated: false };
    }
    return {
      bodyText: buf.subarray(0, maxBytes).toString("utf8"),
      byteLength: maxBytes,
      truncated: true,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (total + value.byteLength > maxBytes) {
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
      }
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }

  const merged = Buffer.concat(chunks, total);
  return {
    bodyText: merged.toString("utf8"),
    byteLength: total,
    truncated,
  };
}

export function sliceNetworkEntries(
  entries: readonly EngineNetworkEntry[],
  limit?: number,
): { entries: EngineNetworkEntry[] } {
  const count = limit ?? entries.length;
  return {
    entries: entries.slice(-count).map((e) => ({ ...e })),
  };
}

export function formatStoredResponseBody(
  id: string,
  entry: StoredResponseBody | undefined,
  maxBytes: number,
): {
  id: string;
  mime?: string;
  status?: number;
  body?: string;
  text?: string;
  json?: unknown;
  bytes?: number;
  truncated?: boolean;
} {
  if (!entry) return { id };
  const rawBuf = Buffer.from(entry.body, "utf8");
  const sliced =
    rawBuf.byteLength > maxBytes
      ? rawBuf.subarray(0, maxBytes).toString("utf8")
      : entry.body;
  const truncated = entry.truncated || rawBuf.byteLength > maxBytes;
  let json: unknown;
  if (entry.mime?.includes("json")) {
    try {
      json = JSON.parse(sliced);
    } catch {
      // leave undefined
    }
  }
  return {
    id: entry.id,
    mime: entry.mime,
    status: entry.status,
    body: sliced,
    text: sliced,
    ...(json !== undefined ? { json } : {}),
    bytes: Math.min(entry.bytes, maxBytes),
    truncated,
  };
}

export function extractSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

export function buildFilteredRequestHeaders(opts: {
  userAgent: string;
  accept: string;
  customHeaders?: Record<string, string>;
  sameOrigin: boolean;
  cookieHeader?: string;
}): Record<string, string> {
  const reqHeaders: Record<string, string> = {
    "user-agent": opts.userAgent,
    accept: opts.accept,
  };
  for (const [k, v] of Object.entries(opts.customHeaders ?? {})) {
    const lower = k.toLowerCase();
    if (
      !opts.sameOrigin &&
      (lower === "cookie" ||
        lower === "authorization" ||
        lower === "proxy-authorization")
    ) {
      continue;
    }
    reqHeaders[lower] = v;
  }
  if (opts.cookieHeader && !reqHeaders.cookie) {
    reqHeaders.cookie = opts.cookieHeader;
  }
  return reqHeaders;
}

export function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

export function createEmptySessionBundle(opts: {
  sourceEngine: EngineKind;
  currentUrl?: string;
  referrer?: string;
  proxyBindingId?: string;
  historyStack?: Array<{ url: string; title: string; stateJson?: string }>;
  viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
  };
  userAgent: string;
  cookieJar: SharedCookieJar;
  storage: SharedOriginStorage;
}): PortableSessionBundle {
  return {
    schemaVersion: "1.0",
    sourceEngine: opts.sourceEngine,
    timestampMs: Date.now(),
    currentUrl: opts.currentUrl ?? "about:blank",
    ...(opts.referrer ? { referrer: opts.referrer } : {}),
    ...(opts.proxyBindingId ? { proxyBindingId: opts.proxyBindingId } : {}),
    historyStack: opts.historyStack
      ? opts.historyStack.map((h) => ({ ...h }))
      : [],
    viewport: {
      ...opts.viewport,
      userAgent: opts.userAgent,
    },
    cookies: opts.cookieJar.exportAll(),
    storage: opts.storage.exportState(),
    ephemeralDomDraft: {
      scrollPosition: { x: 0, y: 0 },
      dirtyInputs: [],
    },
    taintManifest: [],
  };
}

export async function closeContextPages(
  pages: Map<string, { close(): Promise<void> }>,
): Promise<void> {
  for (const page of [...pages.values()]) {
    await page.close();
  }
  pages.clear();
}
