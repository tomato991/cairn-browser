import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";
import { hostDirectory } from "./linux/client.js";
import {
  normalizeCookieBundle,
  StorageStateBundleStore,
  type CookieRecord,
} from "./linux/cookies.js";
import {
  filterStorageState,
  originKey,
  redactStorageStateForAudit,
  validateStorageState,
  type StorageState,
} from "./security/storage-state.js";

export const MAX_TELEPORT_JSON_BYTES = 8 * 1024 * 1024;

export type TeleportAction = "export" | "import" | "inspect" | "revoke";

export type TeleportDomainRule = {
  raw: string;
  canonical: string;
  kind: "exact" | "wildcard";
  baseDomain: string;
};

export type TeleportScopeAudit = {
  cookiesInput: number;
  cookiesRetained: number;
  cookiesDropped: number;
  cookiesDroppedOutOfScope: number;
  cookiesDroppedHostPrefix: number;
  cookiesDroppedInvalid: number;
  storageOriginsInput: number;
  storageOriginsRetained: number;
  storageOriginsDropped: number;
  storageKeysInput: number;
  storageKeysRetained: number;
  storageKeysDropped: number;
};

export type TeleportConfirmInfo = {
  action: "export" | "import" | "revoke";
  bundleId?: string;
  origins?: string[];
  domains?: string[];
};

export type TeleportConfirm = (
  info: TeleportConfirmInfo,
) => boolean | Promise<boolean>;

export type TeleportHostBridge = {
  importBundle: (payload: {
    bundleId: string;
    origins: string[];
    cookies: CookieRecord[];
    storage: StorageState;
    merge: boolean;
  }) => unknown | Promise<unknown>;
};

export type TeleportExportReceipt = {
  ok: true;
  action: "export";
  bundleId: string;
  origins: string[];
  domains?: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
  audit?: TeleportScopeAudit;
};

export type TeleportImportReceipt = {
  ok: true;
  action: "import";
  bundleId: string;
  origins: string[];
  domains?: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
  merge?: boolean;
  outJson?: string;
  audit?: TeleportScopeAudit;
};

export type TeleportInspectReceipt = {
  ok: true;
  action: "inspect";
  bundleId: string;
  origins: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
};

export type TeleportRevokeReceipt = {
  ok: true;
  action: "revoke";
  bundleId: string;
  origins: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
};

export type TeleportReceipt =
  | TeleportExportReceipt
  | TeleportImportReceipt
  | TeleportInspectReceipt
  | TeleportRevokeReceipt;

export type TeleportExportOptions = {
  origins?: readonly string[];
  domains?: readonly string[];
  fromJson?: string;
  data?: unknown;
  bundleId?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  confirm?: TeleportConfirm;
  nowSeconds?: number;
};

export type TeleportImportOptions = {
  bundleId: string;
  origins?: readonly string[];
  domains?: readonly string[];
  outJson?: string;
  merge?: boolean;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  confirm?: TeleportConfirm;
  hostBridge?: TeleportHostBridge;
  nowSeconds?: number;
};

export type TeleportInspectOptions = {
  bundleId: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
};

export type TeleportRevokeOptions = {
  bundleId: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  confirm?: TeleportConfirm;
};

export type ParsedTeleportCommand = {
  kind: "command";
  action: TeleportAction;
  origins: string[];
  domains: string[];
  fromJson?: string;
  outJson?: string;
  bundleId?: string;
  stateDir?: string;
  merge: boolean;
  yes: boolean;
  json: boolean;
};

export type ParsedTeleportArgs =
  | { kind: "help" }
  | { kind: "error"; message: string; json: boolean }
  | ParsedTeleportCommand;

type WritableLike = {
  write(chunk: string): unknown;
};

export type RunTeleportCliOptions = {
  argv: readonly string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  confirm?: TeleportConfirm;
  hostBridge?: TeleportHostBridge;
};

export const TELEPORT_USAGE = `Usage:
  cairn teleport export [--origin <url> ...] [--domain <pattern> ...] --from-json <path> [--bundle <id>] [--state-dir <dir>] [--yes] [--json]
  cairn teleport import --bundle <id> [--origin <url> ...] [--domain <pattern> ...] [--out-json <path>] [--merge] [--state-dir <dir>] [--yes] [--json]
  cairn teleport inspect --bundle <id> [--state-dir <dir>] [--json]
  cairn teleport revoke --bundle <id> [--state-dir <dir>] [--yes] [--json]
`;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const VALIDATION_ERROR_CODES = new Set([
  "TELEPORT_CONFIRMATION_REQUIRED",
  "TELEPORT_INVALID_ORIGIN",
  "TELEPORT_INVALID_DOMAIN",
  "TELEPORT_INVALID_ARGUMENT",
  "TELEPORT_PAYLOAD_TOO_LARGE",
  "EGO_INVALID_ARGUMENT",
]);

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DISALLOWED_HOST_CHARS_RE = /[\s/?#@\\%:*[\]]/;

export const PUBLIC_SUFFIX_BLOCKLIST: ReadonlySet<string> = new Set([
  // ICANN multi-label ccTLD / gTLD suffixes
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "me.uk",
  "net.uk",
  "ltd.uk",
  "plc.uk",
  "sch.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "ac.cn",
  "mil.cn",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "go.jp",
  "ac.jp",
  "ed.jp",
  "gr.jp",
  "com.hk",
  "org.hk",
  "edu.hk",
  "gov.hk",
  "net.hk",
  "com.tw",
  "org.tw",
  "edu.tw",
  "gov.tw",
  "net.tw",
  "idv.tw",
  "com.sg",
  "org.sg",
  "edu.sg",
  "gov.sg",
  "net.sg",
  "co.kr",
  "or.kr",
  "ne.kr",
  "go.kr",
  "ac.kr",
  "re.kr",
  "com.br",
  "org.br",
  "net.br",
  "gov.br",
  "edu.br",
  "co.in",
  "net.in",
  "org.in",
  "gov.in",
  "ac.in",
  "co.nz",
  "org.nz",
  "net.nz",
  "govt.nz",
  "ac.nz",
  "co.za",
  "org.za",
  "gov.za",
  "ac.za",
  "com.mx",
  "org.mx",
  "gob.mx",
  "edu.mx",
  "com.tr",
  "org.tr",
  "gov.tr",
  "edu.tr",
  "com.ar",
  "org.ar",
  "gov.ar",
  "com.ua",
  "org.ua",
  "gov.ua",
  "com.vn",
  "org.vn",
  "gov.vn",
  "edu.vn",
  "com.my",
  "org.my",
  "gov.my",
  "edu.my",
  "com.ph",
  "org.ph",
  "gov.ph",
  "co.th",
  "in.th",
  "ac.th",
  "go.th",
  "co.id",
  "or.id",
  "go.id",
  "ac.id",
  "web.id",
  "com.pl",
  "org.pl",
  "gov.pl",
  "com.ru",
  "org.ru",
  "net.ru",
  "co.il",
  "org.il",
  "ac.il",
  "gov.il",
  "eu.org",
  // Private multi-tenant PaaS / hosting suffixes
  "github.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "appspot.com",
  "firebaseapp.com",
  "web.app",
  "cloudfront.net",
  "amazonaws.com",
  "s3.amazonaws.com",
  "azurewebsites.net",
  "blob.core.windows.net",
  "googleapis.com",
  "googleusercontent.com",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "ngrok.io",
  "ngrok-free.app",
  "trycloudflare.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "notion.site",
  // Reserved / local suffixes
  "localhost",
  "local",
  "internal",
  "arpa",
  "home.arpa",
]);

function teleportError(
  error_code: string,
  message: string,
): Error & { error_code: string } {
  return Object.assign(new Error(message), { error_code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripSingleTrailingDot(value: string): string | null {
  const stripped = value.endsWith(".") ? value.slice(0, -1) : value;
  if (!stripped || stripped.endsWith(".") || stripped.includes("..")) {
    return null;
  }
  return stripped;
}

/**
 * Normalize a DNS hostname via single-trailing-dot removal and UTS #46
 * Punycode/lowercase conversion (`URL.hostname`). Rejects IP literals and
 * non-DNS characters.
 */
function normalizeAsciiDnsHost(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith(".") ||
    DISALLOWED_HOST_CHARS_RE.test(trimmed)
  ) {
    return null;
  }
  const withoutTrailingDot = stripSingleTrailingDot(trimmed);
  if (!withoutTrailingDot) return null;
  let hostname: string;
  try {
    const parsed = new URL(`https://${withoutTrailingDot}`);
    if (
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    hostname = parsed.hostname;
  } catch {
    return null;
  }
  if (
    !hostname ||
    hostname.length > 253 ||
    hostname.includes("%") ||
    isIP(hostname) !== 0
  ) {
    return null;
  }
  const labels = hostname.split(".");
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  return hostname;
}

/**
 * Normalize a host for origin/cookie matching. Supports IPv4/IPv6 literals as
 * well as UTS #46 DNS names with optional single trailing dot.
 */
function normalizeScopeHost(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith(".") || /[\s/?#@\\%*]/.test(trimmed)) {
    return null;
  }
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  if (isIP(unbracketed) !== 0) {
    return unbracketed.toLowerCase();
  }
  if (trimmed.includes("[") || trimmed.includes("]") || trimmed.includes(":")) {
    return null;
  }
  return normalizeAsciiDnsHost(trimmed);
}

/**
 * Check whether a normalized or raw domain is a single-label TLD or appears in
 * the static `O(k)` Public Suffix / multi-tenant PaaS blocklist.
 */
export function isPublicSuffix(domain: string): boolean {
  const normalized = normalizeAsciiDnsHost(domain);
  if (!normalized) return false;
  if (!normalized.includes(".")) return true;
  return PUBLIC_SUFFIX_BLOCKLIST.has(normalized);
}

/**
 * Parse and validate a `--domain` pattern (`feishu.cn` or `*.feishu.cn`).
 * Rejects public suffixes, multi-tenant PaaS suffixes, single-label domains,
 * IP literals, schemes, ports, paths, and malformed wildcards.
 */
export function parseTeleportDomainRule(raw: string): TeleportDomainRule {
  if (typeof raw !== "string") {
    throw teleportError("TELEPORT_INVALID_DOMAIN", "domain must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw teleportError("TELEPORT_INVALID_DOMAIN", "domain must not be empty");
  }
  const isWildcard = trimmed.startsWith("*.");
  const candidate = isWildcard ? trimmed.slice(2) : trimmed;
  if (!candidate || candidate.includes("*")) {
    throw teleportError(
      "TELEPORT_INVALID_DOMAIN",
      `invalid domain pattern: ${trimmed}`,
    );
  }
  const baseDomain = normalizeAsciiDnsHost(candidate);
  if (!baseDomain || !baseDomain.includes(".")) {
    throw teleportError(
      "TELEPORT_INVALID_DOMAIN",
      `domain must be a valid multi-label DNS name: ${trimmed}`,
    );
  }
  if (isPublicSuffix(baseDomain)) {
    throw teleportError(
      "TELEPORT_INVALID_DOMAIN",
      `refusing public suffix or multi-tenant domain scope: ${trimmed}`,
    );
  }
  return {
    raw: trimmed,
    canonical: isWildcard ? `*.${baseDomain}` : baseDomain,
    kind: isWildcard ? "wildcard" : "exact",
    baseDomain,
  };
}

/** Validate and deduplicate `--domain` patterns. */
export function canonicalTeleportDomains(
  rawDomains: readonly string[],
): TeleportDomainRule[] {
  if (!Array.isArray(rawDomains) || rawDomains.length === 0) {
    throw teleportError(
      "TELEPORT_INVALID_DOMAIN",
      "at least one domain is required",
    );
  }
  const seen = new Map<string, TeleportDomainRule>();
  for (const raw of rawDomains) {
    const rule = parseTeleportDomainRule(raw);
    if (!seen.has(rule.canonical)) {
      seen.set(rule.canonical, rule);
    }
  }
  return Array.from(seen.values());
}

/** Match a hostname against a single parsed `TeleportDomainRule`. */
export function hostMatchesTeleportDomain(
  host: string,
  rule: TeleportDomainRule,
): boolean {
  const normalized = normalizeAsciiDnsHost(host);
  if (!normalized) return false;
  if (rule.kind === "exact") {
    return normalized === rule.baseDomain;
  }
  return (
    normalized.length > rule.baseDomain.length + 1 &&
    normalized.endsWith(`.${rule.baseDomain}`)
  );
}

function hostMatchesWildcardSet(
  host: string,
  wildcardSuffixes: ReadonlySet<string>,
): boolean {
  if (wildcardSuffixes.size === 0 || !host.includes(".")) return false;
  // Walk strictly shorter parent suffixes so apex never matches *.apex.
  let idx = host.indexOf(".");
  while (idx !== -1) {
    const suffix = host.slice(idx + 1);
    if (wildcardSuffixes.has(suffix)) return true;
    idx = host.indexOf(".", idx + 1);
  }
  return false;
}

function parseCookieOriginOrUrl(
  raw: string,
  requireRootOrigin: boolean,
): {
  origin: string;
  normalizedOrigin: string;
  host: string;
  protocol: "http:" | "https:";
} | null {
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    if (
      requireRootOrigin &&
      (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "")
    ) {
      return null;
    }
    if (parsed.hostname.includes("*") || parsed.hostname.includes("%")) {
      return null;
    }
    const host = normalizeScopeHost(parsed.hostname);
    if (!host) return null;
    const rawOrigin = `${parsed.protocol}//${parsed.host}`;
    const portSuffix = parsed.port ? `:${parsed.port}` : "";
    const formattedHost = isIP(host) === 6 ? `[${host}]` : host;
    const normalizedOrigin = `${parsed.protocol}//${formattedHost}${portSuffix}`;
    return {
      origin: rawOrigin,
      normalizedOrigin,
      host,
      protocol: parsed.protocol,
    };
  } catch {
    return null;
  }
}

/**
 * Validate and deduplicate teleport origins. Allows https:// and loopback
 * http://localhost, http://127.0.0.1, http://[::1] only.
 */
export function canonicalTeleportOrigins(
  rawOrigins: readonly string[],
): string[] {
  if (!Array.isArray(rawOrigins) || rawOrigins.length === 0) {
    throw teleportError(
      "TELEPORT_INVALID_ORIGIN",
      "at least one origin is required",
    );
  }
  const seen = new Set<string>();
  for (const raw of rawOrigins) {
    if (typeof raw !== "string" || raw.length === 0 || raw.includes("*")) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        "origin must be a valid non-wildcard https:// or loopback http:// origin",
      );
    }
    let key: string;
    try {
      key = originKey(raw);
    } catch (error: any) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        error?.message ?? "invalid origin",
      );
    }
    const parsed = new URL(key);
    if (parsed.hostname.includes("*") || parsed.hostname.includes("%")) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        "origin host contains disallowed characters",
      );
    }
    const isLoopbackHttp =
      parsed.protocol === "http:" &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (parsed.protocol !== "https:" && !isLoopbackHttp) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        "only https:// or loopback http:// origins are allowed for teleport",
      );
    }
    seen.add(key);
  }
  return Array.from(seen);
}

type StoredCookieRecord = CookieRecord & { origin?: string };

/**
 * Filter storage state and cookies against optional explicit `--origin` values
 * and/or `--domain` rules, returning matched concrete `https://` / loopback
 * origins, filtered storage/cookies, and exact conservation audit counts.
 */
export function filterTeleportScope(input: {
  storage: StorageState;
  cookies: unknown;
  origins?: readonly string[];
  domains?: readonly string[];
  nowSeconds?: number;
}): {
  origins: string[];
  storage: StorageState;
  cookies: CookieRecord[];
  storedCookies: StoredCookieRecord[];
  audit: TeleportScopeAudit;
} {
  const hasOrigins = Array.isArray(input.origins) && input.origins.length > 0;
  const hasDomains = Array.isArray(input.domains) && input.domains.length > 0;
  if (!hasOrigins && !hasDomains) {
    throw teleportError(
      "TELEPORT_INVALID_ORIGIN",
      "at least one origin or domain is required",
    );
  }

  const canonicalOrigins = hasOrigins
    ? canonicalTeleportOrigins(input.origins!)
    : [];
  const domainRules = hasDomains
    ? canonicalTeleportDomains(input.domains!)
    : [];
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  const allowedOriginSet = new Set(canonicalOrigins);
  const originsByHost = new Map<string, string[]>();
  const explicitHosts = new Set<string>();
  for (const origin of canonicalOrigins) {
    const host = normalizeScopeHost(new URL(origin).hostname);
    if (!host) continue;
    explicitHosts.add(host);
    const list = originsByHost.get(host) ?? [];
    list.push(origin);
    originsByHost.set(host, list);
  }

  const exactDomainHosts = new Set<string>();
  const wildcardSuffixes = new Set<string>();
  for (const rule of domainRules) {
    if (rule.kind === "exact") {
      exactDomainHosts.add(rule.baseDomain);
    } else {
      wildcardSuffixes.add(rule.baseDomain);
    }
  }

  const matchesDomainRules = (host: string): boolean =>
    exactDomainHosts.has(host) ||
    hostMatchesWildcardSet(host, wildcardSuffixes);

  // 1. Filter StorageState against explicit origins and https:// domain rules.
  const inputStorageCounts = redactStorageStateForAudit(input.storage);
  const matchedStorageOrigins: string[] = [];
  const concreteOrigins = new Set<string>(canonicalOrigins);
  const storageOriginsList = Array.isArray(input.storage?.origins)
    ? input.storage.origins
    : [];
  for (const entry of storageOriginsList) {
    if (!isRecord(entry) || typeof entry.origin !== "string") continue;
    let key: string;
    try {
      key = originKey(entry.origin);
    } catch {
      continue;
    }
    if (allowedOriginSet.has(key)) {
      matchedStorageOrigins.push(key);
      concreteOrigins.add(key);
      continue;
    }
    if (domainRules.length > 0) {
      const parsed = new URL(key);
      if (parsed.protocol === "https:") {
        const dnsHost = normalizeAsciiDnsHost(parsed.hostname);
        if (dnsHost && matchesDomainRules(dnsHost)) {
          matchedStorageOrigins.push(key);
          concreteOrigins.add(key);
        }
      }
    }
  }
  const filteredStorage = filterStorageState(
    input.storage,
    matchedStorageOrigins,
  );
  const retainedStorageCounts = redactStorageStateForAudit(filteredStorage);

  // 2. Filter cookies with strict __Host- non-downgrade and provenance audit.
  const rawCookieList = Array.isArray(input.cookies) ? input.cookies : [];
  const cleanCookies: CookieRecord[] = [];
  const storedCookies: StoredCookieRecord[] = [];

  let cookiesRetained = 0;
  let cookiesDroppedOutOfScope = 0;
  let cookiesDroppedHostPrefix = 0;
  let cookiesDroppedInvalid = 0;

  for (const raw of rawCookieList) {
    if (
      !isRecord(raw) ||
      typeof raw.name !== "string" ||
      !raw.name ||
      typeof raw.value !== "string"
    ) {
      cookiesDroppedInvalid += 1;
      continue;
    }
    const expires = Number(raw.expires);
    if (Number.isFinite(expires) && expires > 0 && expires < nowSeconds) {
      cookiesDroppedInvalid += 1;
      continue;
    }
    if (
      raw.sameSite &&
      String(raw.sameSite).toLowerCase() === "none" &&
      raw.secure !== true
    ) {
      cookiesDroppedInvalid += 1;
      continue;
    }

    const isHostPrefix = raw.name.startsWith("__Host-");
    const rawDomain = typeof raw.domain === "string" ? raw.domain.trim() : "";
    const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
    const rawOrigin = typeof raw.origin === "string" ? raw.origin.trim() : "";

    let parsedOriginInfo: ReturnType<typeof parseCookieOriginOrUrl> | undefined;
    if (rawOrigin) {
      const parsed = parseCookieOriginOrUrl(rawOrigin, true);
      if (!parsed) {
        cookiesDroppedInvalid += 1;
        continue;
      }
      parsedOriginInfo = parsed;
    }

    let parsedUrlInfo: ReturnType<typeof parseCookieOriginOrUrl> | undefined;
    if (rawUrl) {
      const parsed = parseCookieOriginOrUrl(rawUrl, false);
      if (!parsed) {
        cookiesDroppedInvalid += 1;
        continue;
      }
      parsedUrlInfo = parsed;
    }

    if (
      parsedOriginInfo &&
      parsedUrlInfo &&
      parsedOriginInfo.normalizedOrigin !== parsedUrlInfo.normalizedOrigin
    ) {
      if (isHostPrefix) cookiesDroppedHostPrefix += 1;
      else cookiesDroppedInvalid += 1;
      continue;
    }

    const explicitInfo = parsedUrlInfo ?? parsedOriginInfo;

    let domainHost: string | undefined;
    let normalizedDomainField: string | undefined;
    const hasLeadingDot = rawDomain.startsWith(".");
    if (rawDomain) {
      if (
        rawDomain.includes("*") ||
        rawDomain.includes("/") ||
        rawDomain.includes("\\") ||
        /\s/.test(rawDomain)
      ) {
        cookiesDroppedInvalid += 1;
        continue;
      }
      const withoutLeadingDot = hasLeadingDot ? rawDomain.slice(1) : rawDomain;
      if (withoutLeadingDot.startsWith(".")) {
        cookiesDroppedInvalid += 1;
        continue;
      }
      const normalized = normalizeScopeHost(withoutLeadingDot);
      if (!normalized) {
        cookiesDroppedInvalid += 1;
        continue;
      }
      domainHost = normalized;
      const formattedHost =
        isIP(normalized) === 6 ? `[${normalized}]` : normalized;
      normalizedDomainField = hasLeadingDot
        ? `.${formattedHost}`
        : formattedHost;
    } else if (!explicitInfo) {
      cookiesDroppedInvalid += 1;
      continue;
    }

    if (explicitInfo && domainHost && explicitInfo.host !== domainHost) {
      if (isHostPrefix) cookiesDroppedHostPrefix += 1;
      else cookiesDroppedInvalid += 1;
      continue;
    }

    const targetHost = domainHost ?? explicitInfo!.host;
    let matchedByExactOrigin = false;
    let matchedOrigin: string | undefined;

    if (explicitInfo) {
      const matchedExplicit = allowedOriginSet.has(explicitInfo.origin)
        ? explicitInfo.origin
        : allowedOriginSet.has(explicitInfo.normalizedOrigin)
          ? explicitInfo.normalizedOrigin
          : undefined;
      if (matchedExplicit) {
        matchedByExactOrigin = true;
        matchedOrigin = matchedExplicit;
      }
    } else if (domainHost) {
      const hostOrigins = originsByHost.get(domainHost);
      if (hostOrigins && hostOrigins.length > 0) {
        matchedByExactOrigin = true;
        matchedOrigin =
          raw.secure === true
            ? (hostOrigins.find((item) => item.startsWith("https://")) ??
              hostOrigins[0])
            : hostOrigins[0];
      }
    }

    const isHttpsOrNoExplicitScheme =
      !explicitInfo || explicitInfo.protocol === "https:";
    const isDnsHost = isIP(targetHost) === 0 && targetHost.includes(".");
    const matchedByExactDomain =
      isHttpsOrNoExplicitScheme &&
      isDnsHost &&
      exactDomainHosts.has(targetHost);
    const matchedByWildcardDomain =
      isHttpsOrNoExplicitScheme &&
      isDnsHost &&
      hostMatchesWildcardSet(targetHost, wildcardSuffixes);

    if (
      !matchedByExactOrigin &&
      !matchedByExactDomain &&
      !matchedByWildcardDomain
    ) {
      cookiesDroppedOutOfScope += 1;
      continue;
    }

    // INVARIANT: Wildcard-only --domain must drop all __Host- cookies; exact
    // --origin or exact --domain still enforces secure !== false & no leading dot.
    if (isHostPrefix) {
      if (!matchedByExactOrigin && !matchedByExactDomain) {
        cookiesDroppedHostPrefix += 1;
        continue;
      }
      if (raw.secure === false || hasLeadingDot) {
        cookiesDroppedHostPrefix += 1;
        continue;
      }
    }

    if (!matchedOrigin) {
      matchedOrigin = explicitInfo
        ? explicitInfo.normalizedOrigin
        : `https://${targetHost}`;
    }

    const normalizedRaw: Record<string, unknown> = {
      ...raw,
      ...(normalizedDomainField !== undefined
        ? { domain: normalizedDomainField }
        : {}),
      ...(parsedOriginInfo
        ? { origin: parsedOriginInfo.normalizedOrigin }
        : {}),
      ...(parsedUrlInfo
        ? {
            url: `${parsedUrlInfo.normalizedOrigin}/`,
          }
        : {}),
    };

    const normalized = normalizeCookieBundle(
      [normalizedRaw],
      [targetHost],
      nowSeconds,
      { strictHostPrefix: true },
    );
    if (normalized.cookies.length !== 1) {
      if (isHostPrefix) cookiesDroppedHostPrefix += 1;
      else cookiesDroppedInvalid += 1;
      continue;
    }

    const clean = normalized.cookies[0];
    cleanCookies.push(clean);
    cookiesRetained += 1;
    concreteOrigins.add(matchedOrigin);
    // Preserve origin attribution on host-cleared __Host- cookies inside the
    // encrypted bundle so subset-origin/domain imports enforce strict match.
    if (clean.domain === "" && matchedOrigin) {
      storedCookies.push({ ...clean, origin: matchedOrigin });
    } else {
      storedCookies.push(clean);
    }
  }

  const cookiesDropped =
    cookiesDroppedOutOfScope + cookiesDroppedHostPrefix + cookiesDroppedInvalid;
  const resolvedOrigins = hasDomains
    ? Array.from(concreteOrigins).sort()
    : canonicalOrigins;

  return {
    origins: resolvedOrigins,
    storage: filteredStorage,
    cookies: cleanCookies,
    storedCookies,
    audit: {
      cookiesInput: rawCookieList.length,
      cookiesRetained,
      cookiesDropped,
      cookiesDroppedOutOfScope,
      cookiesDroppedHostPrefix,
      cookiesDroppedInvalid,
      storageOriginsInput: inputStorageCounts.origins,
      storageOriginsRetained: retainedStorageCounts.origins,
      storageOriginsDropped: Math.max(
        0,
        inputStorageCounts.origins - retainedStorageCounts.origins,
      ),
      storageKeysInput: inputStorageCounts.keys,
      storageKeysRetained: retainedStorageCounts.keys,
      storageKeysDropped: Math.max(
        0,
        inputStorageCounts.keys - retainedStorageCounts.keys,
      ),
    },
  };
}

/**
 * Filter cookies strictly to the validated origins, rejecting cross-origin
 * cookies including __Host- cookies via origin/url/domain.
 */
export function filterCookiesForOrigins(
  cookies: unknown,
  origins: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000),
): CookieRecord[] {
  return filterTeleportScope({
    storage: { version: 1, origins: [] },
    cookies,
    origins,
    nowSeconds,
  }).cookies;
}

function resolveStateDir(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (stateDir) return resolve(stateDir);
  const effectiveEnv = env.CAIRN_LINUX_STATE_DIR
    ? { ...env, EGO_LINUX_STATE_DIR: env.CAIRN_LINUX_STATE_DIR }
    : env;
  return hostDirectory(effectiveEnv);
}

async function requireConfirmation(
  info: TeleportConfirmInfo,
  yes: boolean | undefined,
  confirm: TeleportConfirm | undefined,
): Promise<void> {
  if (yes === true) return;
  if (typeof confirm === "function") {
    const approved = await confirm(info);
    if (approved === true) return;
  }
  throw teleportError(
    "TELEPORT_CONFIRMATION_REQUIRED",
    `teleport ${info.action} requires --yes or explicit confirmation`,
  );
}

async function readBoundedJsonFile(filePath: string): Promise<unknown> {
  const resolved = resolve(filePath);
  const fileStat = await stat(resolved);
  if (!fileStat.isFile()) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "input JSON path is not a file",
    );
  }
  if (fileStat.size > MAX_TELEPORT_JSON_BYTES) {
    throw teleportError(
      "TELEPORT_PAYLOAD_TOO_LARGE",
      "input JSON exceeds 8 MiB limit",
    );
  }
  const raw = await readFile(resolved);
  if (raw.length > MAX_TELEPORT_JSON_BYTES) {
    throw teleportError(
      "TELEPORT_PAYLOAD_TOO_LARGE",
      "input JSON exceeds 8 MiB limit",
    );
  }
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "input file is not valid JSON",
    );
  }
}

function extractInputStorageAndCookies(input: unknown): {
  storage: unknown;
  cookies: unknown;
} {
  if (!isRecord(input)) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport input must be a JSON object",
    );
  }
  const cookies = input.cookies ?? [];
  if (input.cookies !== undefined && !Array.isArray(input.cookies)) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport input cookies must be an array",
    );
  }
  if (input.storage !== undefined) {
    if (!isRecord(input.storage)) {
      throw teleportError(
        "TELEPORT_INVALID_ARGUMENT",
        "teleport input storage must be an object",
      );
    }
    const rawStorage =
      input.storage.version === undefined &&
      Array.isArray(input.storage.origins)
        ? { version: 1, origins: input.storage.origins }
        : input.storage;
    return { storage: rawStorage, cookies };
  }
  if (input.origins !== undefined) {
    return {
      storage: { version: input.version ?? 1, origins: input.origins },
      cookies,
    };
  }
  return {
    storage: { version: 1, origins: [] },
    cookies,
  };
}

export async function teleportExport(
  options: TeleportExportOptions,
): Promise<TeleportExportReceipt> {
  const hasOrigins =
    Array.isArray(options.origins) && options.origins.length > 0;
  const hasDomains =
    Array.isArray(options.domains) && options.domains.length > 0;
  if (!hasOrigins && !hasDomains) {
    throw teleportError(
      "TELEPORT_INVALID_ORIGIN",
      "at least one origin or domain is required",
    );
  }
  const canonicalOrigins = hasOrigins
    ? canonicalTeleportOrigins(options.origins!)
    : [];
  const canonicalDomains = hasDomains
    ? canonicalTeleportDomains(options.domains!).map((rule) => rule.canonical)
    : [];
  const bundleId = options.bundleId ?? randomUUID();
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  // Validate bundleId format before confirmation or disk writes.
  store.file(bundleId);

  if (options.fromJson === undefined && options.data === undefined) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport export requires --from-json <path>",
    );
  }

  await requireConfirmation(
    {
      action: "export",
      bundleId,
      ...(canonicalOrigins.length > 0 ? { origins: canonicalOrigins } : {}),
      ...(canonicalDomains.length > 0 ? { domains: canonicalDomains } : {}),
    },
    options.yes,
    options.confirm,
  );

  const rawInput =
    options.fromJson !== undefined
      ? await readBoundedJsonFile(options.fromJson)
      : options.data;
  const { storage: rawStorage, cookies: rawCookies } =
    extractInputStorageAndCookies(rawInput);

  const validated = validateStorageState(rawStorage);
  if (!validated.state) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport input storage state is invalid",
    );
  }
  const scoped = filterTeleportScope({
    storage: validated.state,
    cookies: rawCookies,
    origins: canonicalOrigins,
    domains: canonicalDomains,
    nowSeconds: options.nowSeconds,
  });
  const counts = redactStorageStateForAudit(scoped.storage);
  const saved = await store.save(
    bundleId,
    { storage: scoped.storage, cookies: scoped.storedCookies },
    scoped.origins,
  );

  return {
    ok: true,
    action: "export",
    bundleId,
    origins: scoped.origins,
    ...(canonicalDomains.length > 0 ? { domains: canonicalDomains } : {}),
    cookieCount: scoped.cookies.length,
    storageKeyCount: counts.keys,
    bytes: saved.bytes,
    sha256: saved.sha256,
    ...(canonicalDomains.length > 0 ? { audit: scoped.audit } : {}),
  };
}

export async function teleportImport(
  options: TeleportImportOptions,
): Promise<TeleportImportReceipt> {
  if (!options.bundleId) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport import requires --bundle <id>",
    );
  }
  const requestedOrigins =
    options.origins && options.origins.length > 0
      ? canonicalTeleportOrigins(options.origins)
      : undefined;
  const requestedDomains =
    options.domains && options.domains.length > 0
      ? canonicalTeleportDomains(options.domains).map((rule) => rule.canonical)
      : undefined;
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  store.file(options.bundleId);

  await requireConfirmation(
    {
      action: "import",
      bundleId: options.bundleId,
      ...(requestedOrigins ? { origins: requestedOrigins } : {}),
      ...(requestedDomains ? { domains: requestedDomains } : {}),
    },
    options.yes,
    options.confirm,
  );

  const loaded = await store.load(options.bundleId);
  const validated = validateStorageState(loaded.storage);
  if (!validated.state) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "stored bundle contains invalid storage state",
    );
  }

  let targetOrigins: string[];
  let filteredStorage: StorageState;
  let filteredCookies: CookieRecord[];
  let audit: TeleportScopeAudit | undefined;

  if (requestedDomains) {
    const scoped = filterTeleportScope({
      storage: validated.state,
      cookies: loaded.cookies,
      origins: requestedOrigins,
      domains: requestedDomains,
      nowSeconds: options.nowSeconds,
    });
    targetOrigins = scoped.origins;
    filteredStorage = scoped.storage;
    filteredCookies = scoped.cookies;
    audit = scoped.audit;
  } else if (requestedOrigins) {
    targetOrigins = requestedOrigins;
    filteredStorage = filterStorageState(validated.state, targetOrigins);
    filteredCookies = filterCookiesForOrigins(
      loaded.cookies,
      targetOrigins,
      options.nowSeconds,
    );
  } else if (loaded.origins.length === 0) {
    targetOrigins = [];
    filteredStorage = { version: 1, origins: [] };
    filteredCookies = [];
  } else {
    targetOrigins = canonicalTeleportOrigins(loaded.origins);
    filteredStorage = filterStorageState(validated.state, targetOrigins);
    filteredCookies = filterCookiesForOrigins(
      loaded.cookies,
      targetOrigins,
      options.nowSeconds,
    );
  }

  const counts = redactStorageStateForAudit(filteredStorage);
  const merge = options.merge === true;

  let outJsonPath: string | undefined;
  if (options.outJson) {
    outJsonPath = resolve(options.outJson);
    await mkdir(dirname(outJsonPath), { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify(
      {
        version: 1,
        origins: filteredStorage.origins,
        cookies: filteredCookies,
      },
      null,
      2,
    );
    await writeFile(outJsonPath, `${serialized}\n`, { mode: 0o600 });
    await chmod(outJsonPath, 0o600).catch(() => {});
  }

  if (options.hostBridge) {
    await options.hostBridge.importBundle({
      bundleId: options.bundleId,
      origins: targetOrigins,
      cookies: filteredCookies,
      storage: filteredStorage,
      merge,
    });
  }

  return {
    ok: true,
    action: "import",
    bundleId: options.bundleId,
    origins: targetOrigins,
    ...(requestedDomains ? { domains: requestedDomains } : {}),
    cookieCount: filteredCookies.length,
    storageKeyCount: counts.keys,
    bytes: loaded.bytes,
    sha256: loaded.sha256,
    ...(merge ? { merge: true } : {}),
    ...(outJsonPath ? { outJson: outJsonPath } : {}),
    ...(audit ? { audit } : {}),
  };
}

export async function teleportInspect(
  options: TeleportInspectOptions,
): Promise<TeleportInspectReceipt> {
  if (!options.bundleId) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport inspect requires --bundle <id>",
    );
  }
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  const loaded = await store.load(options.bundleId);
  const validated = validateStorageState(loaded.storage);
  if (!validated.state) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "stored bundle contains invalid storage state",
    );
  }
  const counts = redactStorageStateForAudit(validated.state);
  return {
    ok: true,
    action: "inspect",
    bundleId: options.bundleId,
    origins: loaded.origins,
    cookieCount: Array.isArray(loaded.cookies) ? loaded.cookies.length : 0,
    storageKeyCount: counts.keys,
    bytes: loaded.bytes,
    sha256: loaded.sha256,
  };
}

export async function teleportRevoke(
  options: TeleportRevokeOptions,
): Promise<TeleportRevokeReceipt> {
  if (!options.bundleId) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport revoke requires --bundle <id>",
    );
  }
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  store.file(options.bundleId);

  await requireConfirmation(
    { action: "revoke", bundleId: options.bundleId },
    options.yes,
    options.confirm,
  );

  await store.delete(options.bundleId);
  return {
    ok: true,
    action: "revoke",
    bundleId: options.bundleId,
    origins: [],
    cookieCount: 0,
    storageKeyCount: 0,
    bytes: 0,
    sha256: "",
  };
}

export function parseTeleportArgs(argv: readonly string[]): ParsedTeleportArgs {
  const args = argv[0] === "teleport" ? argv.slice(1) : argv;
  const jsonRequested = args.includes("--json");
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    return { kind: "help" };
  }
  const sub = args[0];
  if (
    sub !== "export" &&
    sub !== "import" &&
    sub !== "inspect" &&
    sub !== "revoke"
  ) {
    return {
      kind: "error",
      message: `unknown teleport subcommand: ${sub}`,
      json: jsonRequested,
    };
  }

  const origins: string[] = [];
  const domains: string[] = [];
  let fromJson: string | undefined;
  let outJson: string | undefined;
  let bundleId: string | undefined;
  let stateDir: string | undefined;
  let merge = false;
  let yes = false;
  let json = false;

  const takeValue = (
    flag: string,
    inline: string | undefined,
    index: number,
  ): { value: string; nextIndex: number } | { error: string } => {
    const value = inline !== undefined ? inline : args[index + 1];
    if (value === undefined || value.length === 0) {
      return { error: `${flag} requires a value` };
    }
    return {
      value,
      nextIndex: inline !== undefined ? index : index + 1,
    };
  };

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      if (sub === "inspect") {
        return {
          kind: "error",
          message: `${arg} is not supported for inspect`,
          json: jsonRequested,
        };
      }
      yes = true;
      continue;
    }
    if (arg === "--merge") {
      if (sub !== "import") {
        return {
          kind: "error",
          message: "--merge is only valid for teleport import",
          json: jsonRequested,
        };
      }
      merge = true;
      continue;
    }
    if (arg === "--origin" || arg.startsWith("--origin=")) {
      if (sub !== "export" && sub !== "import") {
        return {
          kind: "error",
          message: `--origin is not valid for teleport ${sub}`,
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--origin=")
        ? arg.slice("--origin=".length)
        : undefined;
      const res = takeValue("--origin", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      origins.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (arg === "--domain" || arg.startsWith("--domain=")) {
      if (sub !== "export" && sub !== "import") {
        return {
          kind: "error",
          message: `--domain is not valid for teleport ${sub}`,
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--domain=")
        ? arg.slice("--domain=".length)
        : undefined;
      const res = takeValue("--domain", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      domains.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (arg === "--from-json" || arg.startsWith("--from-json=")) {
      if (sub !== "export") {
        return {
          kind: "error",
          message: "--from-json is only valid for teleport export",
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--from-json=")
        ? arg.slice("--from-json=".length)
        : undefined;
      const res = takeValue("--from-json", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      fromJson = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--out-json" || arg.startsWith("--out-json=")) {
      if (sub !== "import") {
        return {
          kind: "error",
          message: "--out-json is only valid for teleport import",
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--out-json=")
        ? arg.slice("--out-json=".length)
        : undefined;
      const res = takeValue("--out-json", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      outJson = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--bundle" || arg.startsWith("--bundle=")) {
      const inline = arg.startsWith("--bundle=")
        ? arg.slice("--bundle=".length)
        : undefined;
      const res = takeValue("--bundle", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      bundleId = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--state-dir" || arg.startsWith("--state-dir=")) {
      const inline = arg.startsWith("--state-dir=")
        ? arg.slice("--state-dir=".length)
        : undefined;
      const res = takeValue("--state-dir", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      stateDir = res.value;
      i = res.nextIndex;
      continue;
    }
    return {
      kind: "error",
      message: `unknown or unexpected argument: ${arg}`,
      json: jsonRequested,
    };
  }

  if (sub !== "export" && !bundleId) {
    return {
      kind: "error",
      message: `teleport ${sub} requires --bundle <id>`,
      json: jsonRequested,
    };
  }
  if (sub === "export" && !fromJson) {
    return {
      kind: "error",
      message: "teleport export requires --from-json <path>",
      json: jsonRequested,
    };
  }

  return {
    kind: "command",
    action: sub,
    origins,
    domains,
    fromJson,
    outJson,
    bundleId,
    stateDir,
    merge,
    yes,
    json,
  };
}

function formatReceiptText(receipt: TeleportReceipt): string {
  if (receipt.action === "revoke") {
    return `cairn teleport revoke: bundle=${receipt.bundleId} revoked=true\n`;
  }
  const domainsPart =
    "domains" in receipt && receipt.domains && receipt.domains.length > 0
      ? ` domains=${receipt.domains.join(",")}`
      : "";
  return `cairn teleport ${receipt.action}: bundle=${receipt.bundleId} origins=${receipt.origins.join(",")}${domainsPart} cookies=${receipt.cookieCount} storageKeys=${receipt.storageKeyCount} bytes=${receipt.bytes} sha256=${receipt.sha256}\n`;
}

export async function runTeleportCli(
  options: RunTeleportCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const parsed = parseTeleportArgs(options.argv);

  if (parsed.kind === "help") {
    stdout.write(TELEPORT_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: "TELEPORT_INVALID_ARGUMENT", error: parsed.message })}\n`,
      );
    } else {
      stderr.write(`cairn teleport: ${parsed.message}\n`);
    }
    return 2;
  }

  try {
    let receipt: TeleportReceipt;
    if (parsed.action === "export") {
      receipt = await teleportExport({
        origins: parsed.origins,
        ...(parsed.domains.length > 0 ? { domains: parsed.domains } : {}),
        fromJson: parsed.fromJson,
        bundleId: parsed.bundleId,
        stateDir: parsed.stateDir,
        env,
        yes: parsed.yes,
        confirm: options.confirm,
      });
    } else if (parsed.action === "import") {
      receipt = await teleportImport({
        bundleId: parsed.bundleId!,
        ...(parsed.origins.length > 0 ? { origins: parsed.origins } : {}),
        ...(parsed.domains.length > 0 ? { domains: parsed.domains } : {}),
        outJson: parsed.outJson,
        merge: parsed.merge,
        stateDir: parsed.stateDir,
        env,
        yes: parsed.yes,
        confirm: options.confirm,
        hostBridge: options.hostBridge,
      });
    } else if (parsed.action === "inspect") {
      receipt = await teleportInspect({
        bundleId: parsed.bundleId!,
        stateDir: parsed.stateDir,
        env,
      });
    } else {
      receipt = await teleportRevoke({
        bundleId: parsed.bundleId!,
        stateDir: parsed.stateDir,
        env,
        yes: parsed.yes,
        confirm: options.confirm,
      });
    }

    stdout.write(
      parsed.json ? `${JSON.stringify(receipt)}\n` : formatReceiptText(receipt),
    );
    return 0;
  } catch (error: any) {
    const errorCode =
      typeof error?.error_code === "string"
        ? error.error_code
        : "TELEPORT_FAILED";
    const safeMessage =
      typeof error?.message === "string"
        ? error.message
        : "teleport operation failed";
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: errorCode, error: safeMessage })}\n`,
      );
    } else {
      stderr.write(`cairn teleport (${errorCode}): ${safeMessage}\n`);
    }
    return VALIDATION_ERROR_CODES.has(errorCode) ? 2 : 1;
  }
}
