// Structured fingerprints for stale-ref self-healing. Pure functions: no I/O,
// no Date/random. All whole-snapshot work is O(n) (stack-based ancestry).

export type SnapshotNode = {
  refId?: string;
  backendNodeId?: number;
  role: string;
  name?: string;
  frameId?: string;
  depth: number;
  attrs?: {
    id?: string;
    testid?: string;
    name?: string;
    type?: string;
    href?: string;
  };
  parentKey?: string;
};

export type RefFingerprint = {
  role: string;
  normalizedName: string;
  landmarkPath: string[];
  id?: string;
  testid?: string;
  attrName?: string;
  index: number;
  uniqueAtCapture: boolean;
  frameId?: string;
  /** Original (truncated, un-normalized) name, kept for display. */
  name?: string;
};

export type FingerprintCandidate = RefFingerprint & { refId: string };

export type MatchResult = {
  status: "matched" | "ambiguous" | "none";
  refId?: string;
  candidates?: Array<{
    refId: string;
    role: string;
    name: string;
    landmarkPath: string[];
  }>;
};

export const MAX_NAME_LENGTH = 512;
export const MAX_LANDMARK_DEPTH = 3;
export const MAX_AMBIGUOUS_CANDIDATES = 20;

const LANDMARK_ROLES = new Set([
  "landmark",
  "dialog",
  "form",
  "table",
  "navigation",
  "main",
  "banner",
  "contentinfo",
]);

const ZERO_WIDTH = /[\u200B-\u200F\u2060\uFEFF\u00AD]/g;

export function normalizeName(s: string | undefined | null): string {
  if (s === undefined || s === null) return "";
  return String(s)
    .slice(0, MAX_NAME_LENGTH)
    .normalize("NFC")
    .replace(ZERO_WIDTH, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, MAX_NAME_LENGTH);
}

function isLandmark(role: string): boolean {
  return LANDMARK_ROLES.has(String(role ?? "").toLowerCase());
}

type Structure = {
  parent: Int32Array;
  /** Nearest strict ancestor that is a landmark-like role, or -1. */
  landmarkAncestor: Int32Array;
  siblingIndex: Int32Array;
};

// One pass over nodes[0..end). Ancestry comes from depth via a stack.
function analyze(nodes: SnapshotNode[], end: number): Structure {
  const parent = new Int32Array(end).fill(-1);
  const landmarkAncestor = new Int32Array(end).fill(-1);
  const siblingIndex = new Int32Array(end);
  const stack: number[] = [];
  const counters = new Map<string, number>();
  for (let i = 0; i < end; i++) {
    const depth = nodes[i].depth;
    while (stack.length && nodes[stack[stack.length - 1]].depth >= depth) {
      stack.pop();
    }
    const p = stack.length ? stack[stack.length - 1] : -1;
    parent[i] = p;
    landmarkAncestor[i] =
      p < 0 ? -1 : isLandmark(nodes[p].role) ? p : landmarkAncestor[p];
    const key = `${p}\u0000${nodes[i].role}`;
    const n = counters.get(key) ?? 0;
    siblingIndex[i] = n;
    counters.set(key, n + 1);
    stack.push(i);
  }
  return { parent, landmarkAncestor, siblingIndex };
}

function landmarkEntry(node: SnapshotNode): string {
  const name = normalizeName(node.name);
  return name ? `${node.role}:${name}` : node.role;
}

function pathFrom(
  nodes: SnapshotNode[],
  s: Structure,
  index: number,
  cache?: Map<number, string>,
): string[] {
  const out: string[] = [];
  let a = s.landmarkAncestor[index];
  while (a >= 0 && out.length < MAX_LANDMARK_DEPTH) {
    let entry = cache?.get(a);
    if (entry === undefined) {
      entry = landmarkEntry(nodes[a]);
      cache?.set(a, entry);
    }
    out.push(entry);
    a = s.landmarkAncestor[a];
  }
  return out;
}

/** Nearest ≤3 landmark-like ancestors as `role:name`, nearest first (self excluded). */
export function landmarkPath(nodes: SnapshotNode[], index: number): string[] {
  if (!Number.isInteger(index) || index < 0 || index >= nodes.length) return [];
  return pathFrom(nodes, analyze(nodes, index + 1), index);
}

/** 0-based position among same-role siblings (same parent, by depth). -1 if out of range. */
export function indexAmongSiblings(
  nodes: SnapshotNode[],
  index: number,
): number {
  if (!Number.isInteger(index) || index < 0 || index >= nodes.length) return -1;
  return analyze(nodes, index + 1).siblingIndex[index];
}

const SEP = "\u0001";

function groupKey(
  frameId: string | undefined,
  role: string,
  normalizedName: string,
  path: string[],
): string {
  return [frameId ?? "", role, normalizedName, path.join(SEP)].join("\u0000");
}

/** Map<backendNodeId, fingerprint>. Nodes without backendNodeId still count toward uniqueness. */
export function buildFingerprints(
  nodes: SnapshotNode[],
): Map<number, RefFingerprint> {
  const n = nodes.length;
  const s = analyze(nodes, n);
  const cache = new Map<number, string>();
  const keys: string[] = new Array(n);
  const counts = new Map<string, number>();
  const paths: string[][] = new Array(n);
  const names: string[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    names[i] = normalizeName(node.name);
    paths[i] = pathFrom(nodes, s, i, cache);
    const key = groupKey(node.frameId, node.role, names[i], paths[i]);
    keys[i] = key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out = new Map<number, RefFingerprint>();
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    if (typeof node.backendNodeId !== "number") continue;
    const fp: RefFingerprint = {
      role: node.role,
      normalizedName: names[i],
      landmarkPath: paths[i],
      index: s.siblingIndex[i],
      uniqueAtCapture: counts.get(keys[i]) === 1,
    };
    if (node.attrs?.id) fp.id = node.attrs.id;
    if (node.attrs?.testid) fp.testid = node.attrs.testid;
    if (node.attrs?.name) fp.attrName = node.attrs.name;
    if (node.frameId !== undefined) fp.frameId = node.frameId;
    if (node.name !== undefined)
      fp.name = String(node.name).slice(0, MAX_NAME_LENGTH);
    out.set(node.backendNodeId, fp);
  }
  return out;
}

function samePath(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Priority tiers: id > testid > attrName > name+landmarkPath > name.
 * First tier with any hit decides; >1 hit in that tier is ambiguous.
 * A target that was not unique at capture never yields "matched".
 */
export function matchFingerprint(
  target: RefFingerprint,
  candidates: FingerprintCandidate[],
): MatchResult {
  const tiers: FingerprintCandidate[][] = [[], [], [], [], []];
  const tName = target.normalizedName ?? "";
  const tPath = target.landmarkPath ?? [];
  const tFrame = target.frameId ?? "";
  for (const c of candidates) {
    if (c.role !== target.role) continue;
    if ((c.frameId ?? "") !== tFrame) continue;
    if (target.id && c.id === target.id) tiers[0].push(c);
    else if (target.testid && c.testid === target.testid) tiers[1].push(c);
    else if (target.attrName && c.attrName === target.attrName)
      tiers[2].push(c);
    // Name tiers: a candidate may qualify for both; tier 4 is a subset of 5.
    if (c.normalizedName === tName) {
      if (samePath(c.landmarkPath ?? [], tPath)) tiers[3].push(c);
      tiers[4].push(c);
    }
  }
  const hits = tiers.find((t) => t.length > 0);
  if (!hits) return { status: "none" };
  if (hits.length === 1 && target.uniqueAtCapture !== false) {
    return { status: "matched", refId: hits[0].refId };
  }
  return {
    status: "ambiguous",
    candidates: hits.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((c) => ({
      refId: c.refId,
      role: c.role,
      name: c.name ?? c.normalizedName,
      landmarkPath: c.landmarkPath ?? [],
    })),
  };
}
