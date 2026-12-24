// Semantic Ref v2: unique-only structural rebinding without DOM mutation.

import { normalizeRefOrigin } from "../page-ref-registry.js";

export type SemanticRefV2 = {
  version: 2;
  frameId: string;
  origin: string;
  documentId: string;
  role: string;
  name: string;
  states: Readonly<Record<string, boolean>>;
  interactive: boolean;
  ancestorFingerprint: string;
  contextFingerprint: string;
  highImpact?: boolean;
};

export type SemanticCandidateV2 = {
  candidateId: string;
  frameId: string;
  frameProvenance?: string;
  origin: string;
  documentId: string;
  role: string;
  name: string;
  states: Readonly<Record<string, boolean>>;
  interactive: boolean;
  visible?: boolean;
  disabled?: boolean;
  ancestorFingerprint: string;
  contextFingerprint: string;
};

export type SemanticMatchResult =
  | { status: "unique"; candidateId: string; version: 2 }
  | { status: "ambiguous"; candidateIds: string[]; version: 2 }
  | {
      status: "none" | "stale" | "denied";
      reason:
        | "invalid_target"
        | "high_impact_requires_confirmation"
        | "unknown_frame"
        | "origin_changed"
        | "document_changed"
        | "no_match";
      version: 2;
    };

export const HIGH_IMPACT_NAME_RE =
  /\b(pay|purchase|checkout|buy now|delete|remove account|transfer|send money|publish|submit payment)\b|支付|付款|购买|删除|注销|转账|发布/i;

function normalizeRole(role: string | undefined): string {
  return typeof role === "string" ? role.trim().toLowerCase() : "";
}

function normalizeText(value: string | undefined): string {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().toLowerCase()
    : "";
}

function normalizeStrictOrigin(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return undefined;
  const normalized = normalizeRefOrigin(trimmed);
  if (!normalized || normalized.toLowerCase() === "null") return undefined;
  return normalized;
}

function statesMatch(
  expected: Readonly<Record<string, boolean>>,
  actual: Readonly<Record<string, boolean>>,
): boolean {
  const keys = Object.keys(expected).filter(
    (k) => k !== "__proto__" && k !== "constructor" && k !== "prototype",
  );
  for (const key of keys) {
    const actualVal = Object.prototype.hasOwnProperty.call(actual, key)
      ? Boolean(actual[key])
      : false;
    if (actualVal !== Boolean(expected[key])) return false;
  }
  return true;
}

function isValidTarget(ref: SemanticRefV2): boolean {
  if (!ref || ref.version !== 2) return false;
  if (!normalizeStrictOrigin(ref.origin)) return false;
  if (typeof ref.documentId !== "string" || !ref.documentId.trim()) {
    return false;
  }
  if (typeof ref.frameId !== "string") return false;
  if (!normalizeRole(ref.role)) return false;
  if (typeof ref.name !== "string") return false;
  if (!ref.states || typeof ref.states !== "object") return false;
  if (typeof ref.interactive !== "boolean") return false;
  if (
    typeof ref.ancestorFingerprint !== "string" ||
    !ref.ancestorFingerprint.trim()
  ) {
    return false;
  }
  if (
    typeof ref.contextFingerprint !== "string" ||
    !ref.contextFingerprint.trim()
  ) {
    return false;
  }
  return true;
}

export function isHighImpactSemanticTarget(ref: SemanticRefV2): boolean {
  if (ref.highImpact === true) return true;
  const role = normalizeRole(ref.role);
  if (role === "button" || role === "link" || role === "menuitem") {
    return HIGH_IMPACT_NAME_RE.test(ref.name);
  }
  return false;
}

/**
 * Pure, deterministic Semantic Ref v2 matcher.
 * Never falls back to probability scoring or legacy v1 name-only matching.
 */
export function matchSemanticRefV2(
  target: SemanticRefV2,
  candidates: readonly SemanticCandidateV2[],
): SemanticMatchResult {
  if (!isValidTarget(target)) {
    return { status: "denied", reason: "invalid_target", version: 2 };
  }
  if (isHighImpactSemanticTarget(target)) {
    return {
      status: "denied",
      reason: "high_impact_requires_confirmation",
      version: 2,
    };
  }

  const targetOrigin = normalizeStrictOrigin(target.origin)!;
  const targetRole = normalizeRole(target.role);
  const targetName = normalizeText(target.name);
  const targetFrame = target.frameId.trim();
  const targetDoc = target.documentId.trim();
  const targetAncestor = target.ancestorFingerprint.trim();
  const targetContext = target.contextFingerprint.trim();

  let sawOriginMismatch = false;
  let sawDocMismatch = false;
  let sawUnknownFrame = false;
  const matchedIds = new Set<string>();

  for (const cand of candidates) {
    if (!cand || typeof cand.candidateId !== "string" || !cand.candidateId) {
      continue;
    }
    if (cand.frameProvenance === "unknown") {
      sawUnknownFrame = true;
      continue;
    }
    if ((cand.frameId ?? "").trim() !== targetFrame) continue;

    const candOrigin = normalizeStrictOrigin(cand.origin);
    if (!candOrigin || candOrigin !== targetOrigin) {
      sawOriginMismatch = true;
      continue;
    }
    if ((cand.documentId ?? "").trim() !== targetDoc) {
      sawDocMismatch = true;
      continue;
    }
    if (cand.visible === false || cand.disabled === true) continue;
    if (target.interactive && cand.interactive !== true) continue;
    if (normalizeRole(cand.role) !== targetRole) continue;
    if (normalizeText(cand.name) !== targetName) continue;
    if (!statesMatch(target.states, cand.states ?? {})) continue;
    if ((cand.ancestorFingerprint ?? "").trim() !== targetAncestor) continue;
    if ((cand.contextFingerprint ?? "").trim() !== targetContext) continue;

    matchedIds.add(cand.candidateId);
  }

  const ids = [...matchedIds].sort();
  if (ids.length === 1) {
    return { status: "unique", candidateId: ids[0], version: 2 };
  }
  if (ids.length > 1) {
    return { status: "ambiguous", candidateIds: ids, version: 2 };
  }
  if (sawOriginMismatch) {
    return { status: "stale", reason: "origin_changed", version: 2 };
  }
  if (sawDocMismatch) {
    return { status: "stale", reason: "document_changed", version: 2 };
  }
  if (sawUnknownFrame) {
    return { status: "denied", reason: "unknown_frame", version: 2 };
  }
  return { status: "none", reason: "no_match", version: 2 };
}

/**
 * Re-verify a matched candidate immediately before dispatch so swaps between
 * snapshot and click cannot route input to a different document or node.
 */
export function verifySemanticMatchBeforeAction(
  target: SemanticRefV2,
  matchedCandidateId: string,
  freshCandidates: readonly SemanticCandidateV2[],
): boolean {
  const fresh = matchSemanticRefV2(target, freshCandidates);
  return fresh.status === "unique" && fresh.candidateId === matchedCandidateId;
}
