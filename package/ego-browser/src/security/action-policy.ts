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

/** Accepts exactly `{{cred:service.field}}`; the field is the part after the last dot. */
export function parseCredentialRef(value: unknown): CredentialRef | null {
  if (typeof value !== "string") return null;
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

/** Replaces valid credential refs with `{{cred:***}}`; everything else is untouched. */
export function redactCredentialRefs(text: string): string {
  if (typeof text !== "string") return text;
  return text.replace(/\{\{cred:[A-Za-z0-9._-]{1,129}\}\}/g, (m) =>
    parseCredentialRef(m) ? "{{cred:***}}" : m,
  );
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
    const rule: PolicyRule = { decision: r.decision };
    if (r.action !== undefined) rule.action = r.action as ActionClass;
    if (r.reason !== undefined)
      rule.reason = (r.reason as string).slice(0, 500);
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

/** Cross-origin navigate/submit/upload with tainted content needs confirmation. */
export function escalateForTaint(input: {
  action: ActionClass;
  fromOrigin: string;
  toOrigin: string;
  tainted: boolean;
}): Decision {
  const { action, fromOrigin, toOrigin, tainted } = input;
  if (tainted !== true) return "allow";
  if (action !== "navigate" && action !== "submit" && action !== "upload") {
    return "allow";
  }
  return truncateOrigin(fromOrigin) !== truncateOrigin(toOrigin)
    ? "confirm"
    : "allow";
}
