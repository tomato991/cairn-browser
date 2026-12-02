// Stale-ref healing: candidate matching is pure and deterministic.

export type HealEntry = { role?: string; name?: string };
export type HealRef = {
  role?: string;
  name?: string;
  backendNodeId?: number;
  refId?: string | number;
  frameProvenance?: string;
  frameId?: string;
};
export type HealMatch = {
  role: string;
  name: string;
  backendNodeId: number;
  refId: string;
  frameId?: string;
};

/** Candidates with the same role and name; order never changes the result. */
export function matchStaleCandidates(
  entry: HealEntry,
  refs: HealRef[],
): HealMatch[] {
  const unique = new Map<number, HealMatch>();
  for (const ref of refs) {
    if (ref.frameProvenance === "unknown") continue;
    if (ref.role !== entry.role || ref.name !== entry.name) continue;
    if (!Number.isSafeInteger(ref.backendNodeId)) continue;
    unique.set(ref.backendNodeId as number, {
      role: String(ref.role),
      name: String(ref.name),
      backendNodeId: ref.backendNodeId as number,
      refId: String(ref.refId ?? ref.backendNodeId),
      ...(ref.frameId ? { frameId: ref.frameId } : {}),
    });
  }
  return [...unique.values()].sort((a, b) => a.backendNodeId - b.backendNodeId);
}

export function healVerdict(
  matches: HealMatch[],
):
  | { kind: "unique"; match: HealMatch }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: HealMatch[] } {
  if (matches.length === 0) return { kind: "none" };
  if (matches.length === 1) return { kind: "unique", match: matches[0] };
  return { kind: "ambiguous", candidates: matches };
}
