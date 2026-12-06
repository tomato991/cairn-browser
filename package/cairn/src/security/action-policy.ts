// Action policy: per-origin/per-action decisions, credential reference
// parsing and taint escalation. Pure functions: no I/O, no clock, no random.

export type ActionClass =
  | "read"
  | "navigate"
  | "interact"
  | "submit"
  | "download"
  | "upload"
  | "payment"
  | "credential";

export type Decision = "allow" | "deny" | "confirm";

export type PolicyRule = {
  origin?: string | RegExp;
  action?: ActionClass;
  decision: Decision;
  reason?: string;
  allowTaintedEgress?: boolean;
};

export type PolicyTier = "strict" | "balanced" | "open";

export type ActionDecision = {
  decision: Decision;
  reason: string;
  ruleIndex?: number;
};

export const ACTION_CLASSES: readonly ActionClass[] = [
  "read",
  "navigate",
  "interact",
  "submit",
  "download",
  "upload",
  "payment",
  "credential",
];
export const DECISIONS: readonly Decision[] = ["allow", "deny", "confirm"];

const MAX_ORIGIN_LEN = 512; // origins longer than this are truncated before matching
const MAX_REGEX_LEN = 256;
const MAX_POLICY_BYTES = 1_000_000;
const MAX_RULES = 1000;
const MAX_CRED_PART = 64;
const REGEX_PREFIX = "regex:";

const isAction = (v: unknown): v is ActionClass =>
  typeof v === "string" && (ACTION_CLASSES as readonly string[]).includes(v);
const isDecision = (v: unknown): v is Decision =>
  typeof v === "string" && (DECISIONS as readonly string[]).includes(v);

function truncateOrigin(origin: unknown): string {
  return typeof origin === "string" ? origin.slice(0, MAX_ORIGIN_LEN) : "";
}

/**
 * Heuristic ReDoS screen: rejects a quantified group that itself contains an
 * unbounded quantifier (e.g. `(a+)+`, `(.*)*`, `(a|b*){2,}`) and backreferences.
 * Not a proof of safety, so patterns are also length-capped and only ever run
 * against truncated origins.
 */
function regexLooksUnsafe(source: string): boolean {
  if (/\\[1-9]|\\k</.test(source)) return true;
  return /\((?:[^()\\]|\\.)*(?:[+*]|\{\d*,\d*\})(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d*,\d*\})/.test(
    source,
  );
}

function compileSafeRegex(source: string, flags = ""): RegExp | null {
  if (source.length === 0 || source.length > MAX_REGEX_LEN) return null;
  if (regexLooksUnsafe(source)) return null;
  const safeFlags = flags.replace(/[gy]/g, ""); // stateless matching
  try {
    return new RegExp(source, safeFlags);
  } catch {
    return null;
  }
}

function originMatches(
  ruleOrigin: string | RegExp | undefined,
  origin: string,
): boolean {
  if (ruleOrigin === undefined) return true;
  const o = truncateOrigin(origin);
  if (typeof ruleOrigin === "string") {
    return ruleOrigin.slice(0, MAX_ORIGIN_LEN) === o;
  }
  const re = compileSafeRegex(ruleOrigin.source, ruleOrigin.flags);
  return re ? re.test(o) : false; // unsafe/invalid regex never matches
}

function defaultDecision(
  tier: PolicyTier,
  action: ActionClass,
): { decision: Decision; reason: string } {
  if (tier === "open") return { decision: "allow", reason: "tier open" };
  const basic =
    action === "read" || action === "navigate" || action === "interact";
  if (basic) return { decision: "allow", reason: `default ${tier}: ${action}` };
  if (tier === "strict") {
    return { decision: "deny", reason: `default strict: ${action} denied` };
  }
  if (action === "payment" || action === "credential") {
    return { decision: "deny", reason: `default balanced: ${action} denied` };
  }
  return {
    decision: "confirm",
    reason: `default balanced: ${action} needs confirmation`,
  };
}

/**
 * First matching rule wins; otherwise the tier default applies. Unknown tier
 * or action fails closed (deny). When `tainted` is true, a default `allow` for
 * navigate/interact is raised to `confirm` (not in open tier, and never over
 * an explicit rule).
 */
export function decideAction(input: {
  origin: string;
  action: ActionClass;
  tier?: PolicyTier;
  rules?: readonly PolicyRule[];
  tainted?: boolean;
}): ActionDecision {
  const { origin, action, rules = [], tainted = false } = input;
  const tier: PolicyTier = input.tier ?? "balanced";
  if (!isAction(action)) {
    return { decision: "deny", reason: "unknown action class" };
  }
  if (tier !== "strict" && tier !== "balanced" && tier !== "open") {
    return { decision: "deny", reason: "unknown tier" };
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || !isDecision(rule.decision)) continue;
    if (rule.action !== undefined && rule.action !== action) continue;
    if (!originMatches(rule.origin, origin)) continue;
    return {
      decision: rule.decision,
      reason: rule.reason ?? `rule ${i}`,
      ruleIndex: i,
    };
  }
  const def = defaultDecision(tier, action);
  if (
    tainted &&
    tier !== "open" &&
    def.decision === "allow" &&
    (action === "navigate" || action === "interact")
  ) {
    return { decision: "confirm", reason: `${def.reason}; tainted context` };
  }
  return def;
}

export type CredentialRef = { service: string; field: string };

const CRED_PART = /^[A-Za-z0-9._-]+$/;
const CRED_SCHEME = "cred://";
const MAX_URL_LEN = 2048;

/**
 * Accepts `{{cred:service.field}}`, `cred://service.field`, or single-segment
 * `cred://alias` (normalized to field `"default"`).
 */
export function parseCredentialRef(value: unknown): CredentialRef | null {
  if (typeof value !== "string") return null;
  if (value.startsWith(CRED_SCHEME)) {
    if (value.length > CRED_SCHEME.length + MAX_CRED_PART * 2 + 1) return null;
    const body = value.slice(CRED_SCHEME.length);
    if (
      body.length === 0 ||
      body.startsWith(".") ||
      body.endsWith(".") ||
      body.includes("..")
    ) {
      return null;
    }
    if (!CRED_PART.test(body)) return null;
    const dot = body.lastIndexOf(".");
    if (dot === -1) {
      return body.length <= MAX_CRED_PART
        ? { service: body, field: "default" }
        : null;
    }
    const service = body.slice(0, dot);
    const field = body.slice(dot + 1);
    if (
      service.length === 0 ||
      field.length === 0 ||
      service.length > MAX_CRED_PART ||
      field.length > MAX_CRED_PART
    ) {
      return null;
    }
    return { service, field };
  }
  if (value.length > MAX_CRED_PART * 2 + 1 + "{{cred:}}".length) return null;
  if (!value.startsWith("{{cred:") || !value.endsWith("}}")) return null;
  const body = value.slice("{{cred:".length, -2);
  const dot = body.lastIndexOf(".");
  if (dot <= 0 || dot === body.length - 1) return null;
  const service = body.slice(0, dot);
  const field = body.slice(dot + 1);
  if (service.length > MAX_CRED_PART || field.length > MAX_CRED_PART) {
    return null;
  }
  if (!CRED_PART.test(service) || !CRED_PART.test(field)) return null;
  return { service, field };
}

/** Replaces credential refs with `{{cred:***}}` / `cred://***`; everything else is untouched. */
export function redactCredentialRefs(text: string): string {
  if (typeof text !== "string") return text;
  return text
    .replace(/\{\{cred:[A-Za-z0-9._-]{1,129}\}\}/g, (m) =>
      parseCredentialRef(m) ? "{{cred:***}}" : m,
    )
    .replace(/cred:\/\/[A-Za-z0-9._-]+/g, "cred://***");
}

export type FormOriginInput = {
  pageUrl: string;
  frameUrl?: string;
  baseUrl?: string;
  formAction?: string;
  submitterFormAction?: string;
  allowedOrigins?: readonly string[];
};

export type FormOriginDecision = {
  allowed: boolean;
  pageOrigin: string | null;
  targetOrigin: string | null;
  reason: string;
};

/** Canonicalizes an `http:` or `https:` URL to its origin; fails closed otherwise. */
export function normalizeHttpOrigin(input: unknown): string | null {
  if (typeof input !== "string") return null;
  if (input.length === 0 || input.length > MAX_URL_LEN) return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.origin === "null") return null;
  return url.origin;
}

/** Enforces same-origin form submission across page, frame, `<form action>`, and `<button formaction>`. */
export function validateFormSubmitOrigin(
  input: FormOriginInput,
): FormOriginDecision {
  const pageOrigin = normalizeHttpOrigin(input?.pageUrl);
  if (!pageOrigin) {
    return {
      allowed: false,
      pageOrigin: null,
      targetOrigin: null,
      reason: "invalid_page_origin",
    };
  }
  if (input.frameUrl !== undefined) {
    const frameOrigin = normalizeHttpOrigin(input.frameUrl);
    if (!frameOrigin || frameOrigin !== pageOrigin) {
      return {
        allowed: false,
        pageOrigin,
        targetOrigin: null,
        reason: "cross_frame_origin_mismatch",
      };
    }
  }
  let effectiveBase = input.pageUrl.trim();
  if (input.baseUrl !== undefined) {
    if (typeof input.baseUrl !== "string") {
      return {
        allowed: false,
        pageOrigin,
        targetOrigin: null,
        reason: "invalid_base_url",
      };
    }
    const baseTrimmed = input.baseUrl.trim();
    if (baseTrimmed.length > MAX_URL_LEN) {
      return {
        allowed: false,
        pageOrigin,
        targetOrigin: null,
        reason: "invalid_base_url",
      };
    }
    if (baseTrimmed.length > 0) {
      let baseOrigin: string | null = null;
      try {
        const resolvedBase = new URL(baseTrimmed, effectiveBase);
        baseOrigin = normalizeHttpOrigin(resolvedBase.href);
        if (baseOrigin) effectiveBase = resolvedBase.href;
      } catch {
        baseOrigin = null;
      }
      if (!baseOrigin) {
        return {
          allowed: false,
          pageOrigin,
          targetOrigin: null,
          reason: "invalid_base_url",
        };
      }
    }
  }
  const sub =
    typeof input.submitterFormAction === "string"
      ? input.submitterFormAction.trim()
      : "";
  const act =
    typeof input.formAction === "string" ? input.formAction.trim() : "";
  const rawAction = sub.length > 0 ? sub : act.length > 0 ? act : input.pageUrl;
  if (typeof rawAction !== "string" || rawAction.length > MAX_URL_LEN) {
    return {
      allowed: false,
      pageOrigin,
      targetOrigin: null,
      reason: "invalid_form_action",
    };
  }
  let targetOrigin: string | null = null;
  try {
    const resolved = new URL(rawAction, effectiveBase);
    targetOrigin = normalizeHttpOrigin(resolved.href);
  } catch {
    targetOrigin = null;
  }
  if (!targetOrigin) {
    return {
      allowed: false,
      pageOrigin,
      targetOrigin: null,
      reason: "invalid_form_action",
    };
  }
  if (targetOrigin !== pageOrigin) {
    return {
      allowed: false,
      pageOrigin,
      targetOrigin,
      reason: "form_action_origin_mismatch",
    };
  }
  if (input.allowedOrigins !== undefined) {
    const allowed = new Set<string>();
    for (const entry of input.allowedOrigins) {
      const norm = normalizeHttpOrigin(entry);
      if (norm) allowed.add(norm);
    }
    if (
      allowed.size === 0 ||
      !allowed.has(pageOrigin) ||
      !allowed.has(targetOrigin)
    ) {
      return {
        allowed: false,
        pageOrigin,
        targetOrigin,
        reason: "origin_not_allowlisted",
      };
    }
  }
  return {
    allowed: true,
    pageOrigin,
    targetOrigin,
    reason: "same_origin",
  };
}

export type EgressEncoding =
  | "raw"
  | "url"
  | "double-url"
  | "base64"
  | "base64url"
  | "hex";

export const MIN_SECRET_REDACT_BYTES = 8;

type PreparedSecret = {
  raw: string;
  b64Variants: string[];
  b64UrlVariants: string[];
  hexLower: string;
};

type DecodedWithMap = {
  decoded: string;
  starts: number[];
  ends: number[];
};

function prepareSecrets(secrets: readonly string[]): PreparedSecret[] {
  const seen = new Set<string>();
  const out: PreparedSecret[] = [];
  for (const s of secrets) {
    if (typeof s !== "string" || seen.has(s)) continue;
    const buf = Buffer.from(s, "utf8");
    if (buf.byteLength < MIN_SECRET_REDACT_BYTES) continue;
    seen.add(s);
    const b64Padded = buf.toString("base64");
    const b64Unpadded = b64Padded.replace(/=+$/, "");
    const b64Prefix0 = b64Padded.slice(0, Math.floor((buf.byteLength * 8) / 6));
    const b64Set = new Set<string>();
    for (const v of [b64Padded, b64Unpadded, b64Prefix0]) {
      if (v.length >= MIN_SECRET_REDACT_BYTES) b64Set.add(v);
    }
    // Include byte-offset alignment shifts (k = 1, 2) so secrets embedded at
    // non-multiple-of-3 boundaries in Base64 payloads are still caught.
    for (const k of [1, 2] as const) {
      const shifted = Buffer.concat([Buffer.alloc(k), buf]).toString("base64");
      const inner = shifted.slice(
        k + 1,
        Math.floor(((k + buf.byteLength) * 8) / 6),
      );
      if (inner.length >= MIN_SECRET_REDACT_BYTES) b64Set.add(inner);
    }
    const b64Variants = [...b64Set];
    const b64UrlSet = new Set<string>(
      b64Variants.map((v) => v.replace(/\+/g, "-").replace(/\//g, "_")),
    );
    out.push({
      raw: s,
      b64Variants,
      b64UrlVariants: [...b64UrlSet],
      hexLower: buf.toString("hex"),
    });
  }
  return out;
}

function isHexCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isHexPair(input: string, index: number): boolean {
  return (
    index + 1 < input.length &&
    isHexCharCode(input.charCodeAt(index)) &&
    isHexCharCode(input.charCodeAt(index + 1))
  );
}

// Byte-wise percent decoder that preserves original UTF-16 spans and keeps
// malformed `%XX` sequences literal so partial garbage never blocks decoding.
function safeDecodePercentWithMap(
  input: string,
  plusAsSpace: boolean,
): DecodedWithMap {
  let decoded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  while (i < input.length) {
    if (plusAsSpace && input[i] === "+") {
      decoded += " ";
      starts.push(i);
      ends.push(i + 1);
      i += 1;
      continue;
    }
    if (input[i] === "%" && isHexPair(input, i + 1)) {
      const bytes: number[] = [];
      const bStarts: number[] = [];
      const bEnds: number[] = [];
      while (
        i + 2 < input.length &&
        input[i] === "%" &&
        isHexPair(input, i + 1)
      ) {
        bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
        bStarts.push(i);
        bEnds.push(i + 3);
        i += 3;
      }
      let k = 0;
      while (k < bytes.length) {
        const b = bytes[k];
        if (b < 0x80) {
          decoded += String.fromCharCode(b);
          starts.push(bStarts[k]);
          ends.push(bEnds[k]);
          k += 1;
          continue;
        }
        const seqLen =
          (b & 0xe0) === 0xc0
            ? 2
            : (b & 0xf0) === 0xe0
              ? 3
              : (b & 0xf8) === 0xf0
                ? 4
                : 0;
        let validSeq = seqLen >= 2 && k + seqLen <= bytes.length;
        if (validSeq) {
          for (let m = 1; m < seqLen; m++) {
            if ((bytes[k + m] & 0xc0) !== 0x80) {
              validSeq = false;
              break;
            }
          }
        }
        if (validSeq) {
          const ch = Buffer.from(bytes.slice(k, k + seqLen)).toString("utf8");
          if (ch !== "\uFFFD") {
            const origStart = bStarts[k];
            const origEnd = bEnds[k + seqLen - 1];
            decoded += ch;
            for (let u = 0; u < ch.length; u++) {
              starts.push(origStart);
              ends.push(origEnd);
            }
            k += seqLen;
            continue;
          }
        }
        decoded += "\uFFFD";
        starts.push(bStarts[k]);
        ends.push(bEnds[k]);
        k += 1;
      }
      continue;
    }
    decoded += input[i];
    starts.push(i);
    ends.push(i + 1);
    i += 1;
  }
  return { decoded, starts, ends };
}

function asciiHexLower(text: string): string {
  return text.replace(/[A-F]/g, (c) => c.toLowerCase());
}

/** Detects whether any secret (>= 8 UTF-8 bytes) appears in raw or encoded form. */
export function findEncodedSecret(
  text: string,
  secrets: readonly string[],
): { encoding: EgressEncoding } | null {
  if (typeof text !== "string" || text.length === 0 || !secrets?.length) {
    return null;
  }
  const prepared = prepareSecrets(secrets);
  if (prepared.length === 0) return null;

  for (const s of prepared) {
    if (text.includes(s.raw)) return { encoding: "raw" };
  }

  const d1NoPlus = safeDecodePercentWithMap(text, false).decoded;
  const d1WithPlus = text.includes("+")
    ? safeDecodePercentWithMap(text, true).decoded
    : d1NoPlus;
  for (const s of prepared) {
    if (d1NoPlus.includes(s.raw) || d1WithPlus.includes(s.raw)) {
      return { encoding: "url" };
    }
  }

  const d2NoPlus = safeDecodePercentWithMap(d1NoPlus, false).decoded;
  const d2WithPlus =
    d1WithPlus.includes("+") || d1NoPlus.includes("+")
      ? safeDecodePercentWithMap(d1WithPlus, true).decoded
      : d2NoPlus;
  for (const s of prepared) {
    if (d2NoPlus.includes(s.raw) || d2WithPlus.includes(s.raw)) {
      return { encoding: "double-url" };
    }
  }

  for (const s of prepared) {
    if (
      s.b64Variants.some(
        (v) => text.includes(v) || d1NoPlus.includes(v) || d2NoPlus.includes(v),
      )
    ) {
      return { encoding: "base64" };
    }
  }

  for (const s of prepared) {
    if (
      s.b64UrlVariants.some(
        (v) => text.includes(v) || d1NoPlus.includes(v) || d2NoPlus.includes(v),
      )
    ) {
      return { encoding: "base64url" };
    }
  }

  const lower = asciiHexLower(text);
  const d1Lower = asciiHexLower(d1NoPlus);
  const d2Lower = asciiHexLower(d2NoPlus);
  for (const s of prepared) {
    if (
      lower.includes(s.hexLower) ||
      d1Lower.includes(s.hexLower) ||
      d2Lower.includes(s.hexLower)
    ) {
      return { encoding: "hex" };
    }
  }

  return null;
}

function collectSubstringSpans(
  haystack: string,
  needle: string,
  out: Array<[number, number]>,
): void {
  if (!needle) return;
  let idx = 0;
  for (;;) {
    const hit = haystack.indexOf(needle, idx);
    if (hit === -1) break;
    out.push([hit, hit + needle.length]);
    idx = hit + needle.length;
  }
}

function collectMappedSpans(
  decoded: DecodedWithMap,
  needle: string,
  out: Array<[number, number]>,
): void {
  if (!needle) return;
  let idx = 0;
  for (;;) {
    const hit = decoded.decoded.indexOf(needle, idx);
    if (hit === -1) break;
    const start = decoded.starts[hit];
    const end = decoded.ends[hit + needle.length - 1];
    if (start !== undefined && end !== undefined && end > start) {
      out.push([start, end]);
    }
    idx = hit + needle.length;
  }
}

function composeDecodedMap(
  outer: DecodedWithMap,
  inner: DecodedWithMap,
): DecodedWithMap {
  const starts = new Array<number>(inner.starts.length);
  const ends = new Array<number>(inner.ends.length);
  for (let i = 0; i < inner.starts.length; i++) {
    starts[i] = outer.starts[inner.starts[i]];
    ends[i] = outer.ends[inner.ends[i] - 1];
  }
  return { decoded: inner.decoded, starts, ends };
}

/** Replaces raw and encoded occurrences of secrets (>= 8 UTF-8 bytes) with `replacement`. */
export function redactSecretValues(
  text: string,
  secrets: readonly string[],
  replacement = "[redacted]",
): string {
  if (typeof text !== "string" || text.length === 0 || !secrets?.length) {
    return text;
  }
  const prepared = prepareSecrets(secrets);
  if (prepared.length === 0) return text;

  const spans: Array<[number, number]> = [];
  const lower = asciiHexLower(text);
  const d1NoPlus = safeDecodePercentWithMap(text, false);
  const d1WithPlus = text.includes("+")
    ? safeDecodePercentWithMap(text, true)
    : d1NoPlus;
  const d2NoPlus = composeDecodedMap(
    d1NoPlus,
    safeDecodePercentWithMap(d1NoPlus.decoded, false),
  );
  const d2WithPlus =
    d1WithPlus.decoded.includes("+") || d1NoPlus.decoded.includes("+")
      ? composeDecodedMap(
          d1WithPlus,
          safeDecodePercentWithMap(d1WithPlus.decoded, true),
        )
      : d2NoPlus;

  const d1Lower: DecodedWithMap = {
    decoded: asciiHexLower(d1NoPlus.decoded),
    starts: d1NoPlus.starts,
    ends: d1NoPlus.ends,
  };
  const d2Lower: DecodedWithMap = {
    decoded: asciiHexLower(d2NoPlus.decoded),
    starts: d2NoPlus.starts,
    ends: d2NoPlus.ends,
  };

  for (const s of prepared) {
    collectSubstringSpans(text, s.raw, spans);
    collectMappedSpans(d1NoPlus, s.raw, spans);
    if (d1WithPlus !== d1NoPlus) collectMappedSpans(d1WithPlus, s.raw, spans);
    collectMappedSpans(d2NoPlus, s.raw, spans);
    if (d2WithPlus !== d2NoPlus) collectMappedSpans(d2WithPlus, s.raw, spans);
    for (const v of s.b64Variants) {
      collectSubstringSpans(text, v, spans);
      collectMappedSpans(d1NoPlus, v, spans);
      collectMappedSpans(d2NoPlus, v, spans);
    }
    for (const v of s.b64UrlVariants) {
      collectSubstringSpans(text, v, spans);
      collectMappedSpans(d1NoPlus, v, spans);
      collectMappedSpans(d2NoPlus, v, spans);
    }
    collectSubstringSpans(lower, s.hexLower, spans);
    collectMappedSpans(d1Lower, s.hexLower, spans);
    collectMappedSpans(d2Lower, s.hexLower, spans);
  }

  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span[0] < prev[1]) {
      if (span[1] > prev[1]) prev[1] = span[1];
    } else {
      merged.push([span[0], span[1]]);
    }
  }

  let out = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return out + text.slice(cursor);
}

export type EgressInspectInput = {
  url: string;
  method?: string;
  headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  body?: string;
  secrets?: readonly string[];
  canaries?: readonly string[];
};

export type EgressDecision = {
  decision: Decision;
  reason: string;
  matchedEncoding?: EgressEncoding;
  matchedLocation?: "url" | "header" | "body";
};

/** L1 egress payload inspector: blocks outbound URL/headers/body carrying raw or encoded secrets/canaries. */
export function inspectEgressPayload(
  input: EgressInspectInput,
): EgressDecision {
  const combined = [...(input.secrets ?? []), ...(input.canaries ?? [])];
  if (combined.length === 0) {
    return { decision: "allow", reason: "egress_clean" };
  }
  if (typeof input.url === "string" && input.url.length > 0) {
    const match = findEncodedSecret(input.url, combined);
    if (match) {
      return {
        decision: "deny",
        reason: "egress_secret_leak",
        matchedEncoding: match.encoding,
        matchedLocation: "url",
      };
    }
  }
  if (input.headers) {
    for (const value of Object.values(input.headers)) {
      if (typeof value === "string") {
        const match = findEncodedSecret(value, combined);
        if (match) {
          return {
            decision: "deny",
            reason: "egress_secret_leak",
            matchedEncoding: match.encoding,
            matchedLocation: "header",
          };
        }
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item !== "string") continue;
          const match = findEncodedSecret(item, combined);
          if (match) {
            return {
              decision: "deny",
              reason: "egress_secret_leak",
              matchedEncoding: match.encoding,
              matchedLocation: "header",
            };
          }
        }
      }
    }
  }
  if (typeof input.body === "string" && input.body.length > 0) {
    const match = findEncodedSecret(input.body, combined);
    if (match) {
      return {
        decision: "deny",
        reason: "egress_secret_leak",
        matchedEncoding: match.encoding,
        matchedLocation: "body",
      };
    }
  }
  return { decision: "allow", reason: "egress_clean" };
}

/**
 * Validates a policy file (JSON string, `{rules: [...]}` or a bare array).
 * Invalid entries are skipped and reported in `errors`.
 */
export function parsePolicyFile(json: unknown): {
  rules: PolicyRule[];
  errors: string[];
} {
  const rules: PolicyRule[] = [];
  const errors: string[] = [];
  let data: unknown = json;
  if (typeof json === "string") {
    if (json.length > MAX_POLICY_BYTES) {
      return { rules, errors: ["policy file too large"] };
    }
    try {
      data = JSON.parse(json);
    } catch {
      return { rules, errors: ["invalid JSON"] };
    }
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as any).rules)
      ? (data as any).rules
      : null;
  if (!list) return { rules, errors: ["rules must be an array"] };
  if (list.length > MAX_RULES) {
    errors.push(`too many rules; only first ${MAX_RULES} considered`);
  }
  list.slice(0, MAX_RULES).forEach((raw: unknown, i: number) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`rules[${i}]: not an object`);
      return;
    }
    const r = raw as Record<string, unknown>;
    if (!isDecision(r.decision)) {
      errors.push(`rules[${i}]: invalid decision`);
      return;
    }
    if (r.action !== undefined && !isAction(r.action)) {
      errors.push(`rules[${i}]: invalid action`);
      return;
    }
    if (r.reason !== undefined && typeof r.reason !== "string") {
      errors.push(`rules[${i}]: invalid reason`);
      return;
    }
    if (
      r.allowTaintedEgress !== undefined &&
      typeof r.allowTaintedEgress !== "boolean"
    ) {
      errors.push(`rules[${i}]: invalid allowTaintedEgress`);
      return;
    }
    const rule: PolicyRule = { decision: r.decision };
    if (r.action !== undefined) rule.action = r.action as ActionClass;
    if (r.reason !== undefined)
      rule.reason = (r.reason as string).slice(0, 500);
    if (typeof r.allowTaintedEgress === "boolean") {
      rule.allowTaintedEgress = r.allowTaintedEgress;
    }
    if (r.origin !== undefined) {
      if (typeof r.origin !== "string" || r.origin.length === 0) {
        errors.push(`rules[${i}]: invalid origin`);
        return;
      }
      if (r.origin.startsWith(REGEX_PREFIX)) {
        const re = compileSafeRegex(r.origin.slice(REGEX_PREFIX.length));
        if (!re) {
          errors.push(`rules[${i}]: invalid or unsafe regex`);
          return;
        }
        rule.origin = re;
      } else {
        rule.origin = r.origin.slice(0, MAX_ORIGIN_LEN);
      }
    }
    rules.push(rule);
  });
  return { rules, errors };
}

function isGraphQLNameStart(code: number): boolean {
  return (
    code === 95 || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
  );
}

function isGraphQLNameContinue(code: number): boolean {
  return isGraphQLNameStart(code) || (code >= 48 && code <= 57);
}

function isGraphQLIgnored(ch: string): boolean {
  return ch === "," || ch === "\uFEFF" || /\s/.test(ch);
}

// Linear-time top-level GraphQL scanner: ignores `#` comments, `,`, whitespace,
// and string/block-string literals, and detects top-level `mutation` operations
// at definition boundaries (depth 0) even after leading fragments/queries.
function isGraphQLMutationDocument(doc: unknown): boolean {
  if (typeof doc !== "string" || doc.length === 0) return false;
  let i = 0;
  let depth = 0;
  let atDefinitionStart = true;
  while (i < doc.length) {
    const ch = doc[i];
    if (isGraphQLIgnored(ch)) {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < doc.length && doc[i] !== "\n" && doc[i] !== "\r") i += 1;
      continue;
    }
    if (ch === '"') {
      if (doc.startsWith('"""', i)) {
        i += 3;
        while (i < doc.length) {
          if (doc[i] === "\\" && doc.startsWith('\\"""', i)) {
            i += 4;
            continue;
          }
          if (doc.startsWith('"""', i)) {
            i += 3;
            break;
          }
          i += 1;
        }
      } else {
        i += 1;
        while (i < doc.length) {
          if (doc[i] === "\\") {
            i += 2;
            continue;
          }
          if (doc[i] === '"' || doc[i] === "\n" || doc[i] === "\r") {
            i += 1;
            break;
          }
          i += 1;
        }
      }
      if (depth === 0) atDefinitionStart = false;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      atDefinitionStart = false;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      if (depth === 0) atDefinitionStart = true;
      i += 1;
      continue;
    }
    const code = doc.charCodeAt(i);
    if (isGraphQLNameStart(code)) {
      const start = i;
      i += 1;
      while (i < doc.length && isGraphQLNameContinue(doc.charCodeAt(i))) {
        i += 1;
      }
      if (depth === 0 && atDefinitionStart) {
        if (doc.slice(start, i) === "mutation") return true;
        atDefinitionStart = false;
      }
      continue;
    }
    if (depth === 0) atDefinitionStart = false;
    i += 1;
  }
  return false;
}

/** Detects GraphQL `mutation` operations in JSON, batch arrays, raw GraphQL, form-urlencoded, or `GET ?query=`. */
export function isGraphQLMutation(input: {
  method?: string;
  url?: string;
  body?: string;
}): boolean {
  if (typeof input.url === "string" && input.url.length > 0) {
    try {
      const parsed = new URL(input.url, "https://localhost");
      for (const query of parsed.searchParams.getAll("query")) {
        if (isGraphQLMutationDocument(query)) return true;
      }
    } catch {
      // Ignore malformed URLs here; body check still runs below.
    }
  }
  if (typeof input.body === "string" && input.body.length > 0) {
    const trimmed = input.body.replace(/^\uFEFF/, "").trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          if (
            parsed.some(
              (item) =>
                item &&
                typeof item === "object" &&
                isGraphQLMutationDocument(
                  (item as Record<string, unknown>).query,
                ),
            )
          ) {
            return true;
          }
        } else if (parsed && typeof parsed === "object") {
          if (
            isGraphQLMutationDocument((parsed as Record<string, unknown>).query)
          ) {
            return true;
          }
        }
      } catch {
        // Not valid JSON; fall through to raw GraphQL check.
      }
    } else if (/(?:^|&)query=/.test(trimmed)) {
      const params = new URLSearchParams(trimmed);
      for (const query of params.getAll("query")) {
        if (isGraphQLMutationDocument(query)) return true;
      }
    }
    if (isGraphQLMutationDocument(trimmed)) return true;
  }
  return false;
}

const MUTATING_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Cross-origin, off-allowlist, and mutating writeback escalation under taint. */
export function escalateForTaint(input: {
  action: ActionClass;
  fromOrigin: string;
  toOrigin: string;
  tainted: boolean;
  tier?: PolicyTier;
  method?: string;
  url?: string;
  body?: string;
  hasPayload?: boolean;
  allowlistOrigins?: readonly string[];
  allowTaintedEgress?: boolean;
}): Decision {
  const { action, fromOrigin, toOrigin, tainted } = input;
  if (tainted !== true) return "allow";
  if (input.allowTaintedEgress === true) return "allow";
  if (input.tier === "open") return "allow";

  const escalated: Decision = input.tier === "strict" ? "deny" : "confirm";
  const normFrom =
    normalizeHttpOrigin(fromOrigin) ?? truncateOrigin(fromOrigin);
  const normTo = normalizeHttpOrigin(toOrigin) ?? truncateOrigin(toOrigin);

  const crossOriginAction =
    input.tier === "strict"
      ? action !== "read"
      : action === "navigate" || action === "submit" || action === "upload";
  if (crossOriginAction && normFrom !== normTo) {
    return escalated;
  }

  if (input.allowlistOrigins !== undefined) {
    const allowed = new Set<string>();
    for (const origin of input.allowlistOrigins) {
      const norm = normalizeHttpOrigin(origin);
      if (norm) allowed.add(norm);
    }
    const hasTo = typeof toOrigin === "string" && toOrigin.trim().length > 0;
    const toNorm = hasTo ? normalizeHttpOrigin(toOrigin) : null;
    const hasUrl = typeof input.url === "string" && input.url.trim().length > 0;
    let urlNorm: string | null = null;
    if (hasUrl) {
      try {
        const resolved = toNorm
          ? new URL(input.url!.trim(), toNorm)
          : new URL(input.url!.trim());
        urlNorm = normalizeHttpOrigin(resolved.href);
      } catch {
        urlNorm = null;
      }
    }
    const toAllowed = !hasTo || (toNorm !== null && allowed.has(toNorm));
    const urlAllowed = !hasUrl || (urlNorm !== null && allowed.has(urlNorm));
    const inAllowlist = (hasTo || hasUrl) && toAllowed && urlAllowed;
    if (!inAllowlist) {
      return escalated;
    }
  }

  const method =
    typeof input.method === "string" ? input.method.trim().toUpperCase() : "";
  if (
    MUTATING_HTTP_METHODS.has(method) ||
    isGraphQLMutation({
      method: input.method,
      url: input.url,
      body: input.body,
    })
  ) {
    return escalated;
  }

  return "allow";
}
