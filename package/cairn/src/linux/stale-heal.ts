// Stale-ref healing: candidate matching is pure and deterministic.

import {
  MAX_AMBIGUOUS_CANDIDATES,
  matchFingerprint,
  type FingerprintCandidate,
  type RefFingerprint,
} from "./ref-fingerprint.js";

export type HealEntry = {
  role?: string;
  name?: string;
  frameId?: string;
  fingerprint?: RefFingerprint;
};
export type HealRef = {
  role?: string;
  name?: string;
  backendNodeId?: number;
  refId?: string | number;
  frameProvenance?: string;
  frameId?: string;
  fingerprint?: RefFingerprint;
};
export type HealMatch = {
  role: string;
  name: string;
  backendNodeId: number;
  refId: string;
  frameId?: string;
};

export type HealVerdict =
  | { kind: "unique"; match: HealMatch }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: HealMatch[] };

function entryFrameId(entry: HealEntry): string | undefined {
  return entry.frameId ?? entry.fingerprint?.frameId;
}

function refFrameId(ref: HealRef): string | undefined {
  return ref.frameId ?? ref.fingerprint?.frameId;
}

/** Candidates with the same role, name and frame; order never changes the result. */
export function matchStaleCandidates(
  entry: HealEntry,
  refs: HealRef[],
): HealMatch[] {
  const targetFrame = entryFrameId(entry);
  const unique = new Map<string, HealMatch>();
  for (const ref of refs) {
    if (ref.frameProvenance === "unknown") continue;
    const frameId = refFrameId(ref);
    if ((frameId ?? "") !== (targetFrame ?? "")) continue;
    if (ref.role !== entry.role || ref.name !== entry.name) continue;
    if (!Number.isSafeInteger(ref.backendNodeId)) continue;
    const dedupeKey = `${frameId ?? ""}\u0000${ref.backendNodeId}`;
    unique.set(dedupeKey, {
      role: String(ref.role),
      name: String(ref.name),
      backendNodeId: ref.backendNodeId as number,
      refId: String(ref.refId ?? ref.backendNodeId),
      ...(frameId ? { frameId } : {}),
    });
  }
  return [...unique.values()].sort((a, b) => a.backendNodeId - b.backendNodeId);
}

export function healVerdict(matches: HealMatch[]): HealVerdict {
  if (matches.length === 0) return { kind: "none" };
  if (matches.length === 1) return { kind: "unique", match: matches[0] };
  return { kind: "ambiguous", candidates: matches };
}

function healMatch(ref: HealRef): HealMatch {
  const frameId = refFrameId(ref);
  return {
    role: String(ref.role ?? ref.fingerprint?.role ?? ""),
    name: String(
      ref.name ??
        ref.fingerprint?.name ??
        ref.fingerprint?.normalizedName ??
        "",
    ),
    backendNodeId: ref.backendNodeId as number,
    refId: String(ref.refId ?? ref.backendNodeId),
    ...(frameId ? { frameId } : {}),
  };
}

/**
 * Match a stale entry against a fresh snapshot. Entries captured with a
 * fingerprint use structured matching (id > testid > attrName > name path >
 * name, with capture-time uniqueness required); older entries without one keep
 * the original role + name rule.
 */
export function matchHealCandidates(
  entry: HealEntry,
  refs: HealRef[],
): HealVerdict {
  if (!entry.fingerprint) return healVerdict(matchStaleCandidates(entry, refs));

  const targetFrame = entryFrameId(entry);
  const candidates: FingerprintCandidate[] = [];
  const byRefId = new Map<string, HealMatch>();
  for (const ref of refs) {
    if (ref.frameProvenance === "unknown") continue;
    const frameId = refFrameId(ref);
    if ((frameId ?? "") !== (targetFrame ?? "")) continue;
    if (!Number.isSafeInteger(ref.backendNodeId)) continue;
    if (!ref.fingerprint) continue;
    const match = healMatch(ref);
    candidates.push({
      ...ref.fingerprint,
      ...(frameId !== undefined ? { frameId } : {}),
      refId: match.refId,
    });
    byRefId.set(match.refId, match);
  }
  // A snapshot without fingerprints cannot use the structured rule; the old
  // role + name behavior is the only safe fallback and still refuses to guess.
  if (candidates.length === 0)
    return healVerdict(matchStaleCandidates(entry, refs));

  const target =
    targetFrame !== undefined && entry.fingerprint.frameId === undefined
      ? { ...entry.fingerprint, frameId: targetFrame }
      : entry.fingerprint;
  const result = matchFingerprint(target, candidates);
  if (result.status === "none") return { kind: "none" };
  if (result.status === "matched") {
    const match = result.refId ? byRefId.get(result.refId) : undefined;
    return match ? { kind: "unique", match } : { kind: "none" };
  }
  const seen = new Set<string>();
  const ambiguous: HealMatch[] = [];
  for (const candidate of result.candidates ?? []) {
    if (seen.has(candidate.refId)) continue;
    seen.add(candidate.refId);
    const match = byRefId.get(candidate.refId);
    if (match) ambiguous.push(match);
    if (ambiguous.length >= MAX_AMBIGUOUS_CANDIDATES) break;
  }
  return ambiguous.length
    ? { kind: "ambiguous", candidates: ambiguous }
    : { kind: "none" };
}
