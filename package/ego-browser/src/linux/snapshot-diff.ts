// Snapshot diffing: node records, identity alignment, fallback rules and the
// compact text handed back to the model.

import { estimateTokens } from "../snapshot-tokens.js";

export type DiffFieldValue = string | number | boolean | null;
export type DiffNode = {
  key: string;
  backendNodeId?: number;
  role: string;
  name: string;
  fields?: Record<string, DiffFieldValue>;
  order: number;
  parentKey?: string;
  ancestors?: Array<{ role: string; name: string }>;
};
export type DiffBaseline = {
  seq: number;
  snapshotId: string;
  optionsKey: string;
  documentKey: string;
  spaEpoch: number;
  truncated: boolean;
  nodes: DiffNode[];
};
export type ChangedField = { from: DiffFieldValue; to: DiffFieldValue };
export type DiffEntry = {
  ref: string | null;
  backendNodeId?: number;
  role: string;
  name: string;
};
export type SnapshotDiff = {
  base: { seq: number; snapshotId: string } | null;
  fullFallback: boolean;
  reason?: string;
  added: DiffEntry[];
  removed: DiffEntry[];
  changed: Array<DiffEntry & { fields: Record<string, ChangedField> }>;
  unchangedCount: number;
};

export type FallbackReason =
  | "first"
  | "navigation"
  | "spa"
  | "options"
  | "truncated"
  | "ref-churn"
  | "too-large";

export const diffFieldNames = [
  "value",
  "checked",
  "disabled",
  "expanded",
  "selected",
] as const;

/** Fields captured from an AX node; only present values are recorded. */
export function axNodeFields(node: any): Record<string, DiffFieldValue> {
  const fields: Record<string, DiffFieldValue> = {};
  const value = node?.value?.value;
  if (value !== undefined && value !== null) fields.value = value;
  for (const property of node?.properties ?? []) {
    const name = property?.name;
    if (!diffFieldNames.includes(name)) continue;
    const fieldValue = property?.value?.value;
    if (fieldValue !== undefined) fields[name] = fieldValue;
  }
  return fields;
}

export function weakNodeKey(
  parentKey: string | undefined,
  role: string,
  index: number,
  name: string,
): string {
  return `w:${parentKey ?? ""}|${role}|${index}|${name}`;
}

export function nodeRef(node: DiffNode): string | null {
  return node.backendNodeId === undefined ? null : `@${node.backendNodeId}`;
}

function entry(node: DiffNode): DiffEntry {
  return {
    ref: nodeRef(node),
    ...(node.backendNodeId === undefined
      ? {}
      : { backendNodeId: node.backendNodeId }),
    role: node.role,
    name: node.name,
  };
}

function mapsByKey(nodes: DiffNode[]) {
  const map = new Map<string, DiffNode>();
  const duplicates = new Set<string>();
  for (const node of nodes) {
    if (map.has(node.key)) duplicates.add(node.key);
    else map.set(node.key, node);
  }
  for (const key of duplicates) map.delete(key);
  return { map, duplicates };
}

function changedFields(a: DiffNode, b: DiffNode) {
  const fields: Record<string, ChangedField> = {};
  if (a.name !== b.name) fields.name = { from: a.name, to: b.name };
  for (const name of diffFieldNames) {
    const before = a.fields?.[name];
    const after = b.fields?.[name];
    if (before === undefined && after === undefined) continue;
    if (JSON.stringify(before) !== JSON.stringify(after))
      fields[name] = { from: before ?? null, to: after ?? null };
  }
  return fields;
}

function ancestorKeys(
  node: DiffNode | undefined,
  map: Map<string, DiffNode>,
): string[] {
  const out: string[] = [];
  let current = node?.parentKey;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    out.push(current);
    current = map.get(current)?.parentKey;
  }
  return out;
}

export function fallbackReason(input: {
  baseline?: DiffBaseline;
  hasOtherOptionsBaseline?: boolean;
  documentKey: string;
  spaEpoch: number;
  optionsKey: string;
  truncated: boolean;
}): FallbackReason | null {
  if (!input.baseline)
    return input.hasOtherOptionsBaseline ? "options" : "first";
  if (
    input.baseline.documentKey &&
    input.documentKey &&
    input.baseline.documentKey !== input.documentKey
  )
    return "navigation";
  if (input.baseline.spaEpoch !== input.spaEpoch) return "spa";
  if (input.baseline.optionsKey !== input.optionsKey) return "options";
  if (input.baseline.truncated || input.truncated) return "truncated";
  return null;
}

type RenderItem = {
  kind: "added" | "removed" | "changed";
  node: DiffNode;
  fields?: Record<string, ChangedField>;
};

function formatValue(value: DiffFieldValue | undefined) {
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

function renderLines(items: RenderItem[], contextLevels: number): string[] {
  const lines: string[] = [];
  const printedChains = new Set<string>();
  for (const item of items) {
    const ancestors = (item.node.ancestors ?? []).slice(0, contextLevels);
    if (ancestors.length) {
      const chain = ancestors
        .slice()
        .reverse()
        .map((ancestor) =>
          ancestor.name
            ? `${ancestor.role} ${JSON.stringify(ancestor.name)}`
            : ancestor.role,
        )
        .join(" > ");
      if (!printedChains.has(chain)) {
        printedChains.add(chain);
        lines.push(`  in ${chain}`);
      }
    }
    const ref = nodeRef(item.node);
    const suffix = ref ? ` ${ref}` : "";
    const label = item.node.name
      ? `${item.node.role} ${JSON.stringify(item.node.name)}`
      : item.node.role;
    if (item.kind === "removed") lines.push(`- ${label}${suffix}`);
    else if (item.kind === "added") lines.push(`+ ${label}${suffix}`);
    else {
      const fields = Object.entries(item.fields ?? {})
        .map(
          ([name, change]) =>
            `${name} ${formatValue(change.from)} -> ${formatValue(change.to)}`,
        )
        .join("; ");
      lines.push(`~ ${label}${suffix} ${fields}`);
    }
  }
  return lines;
}

/**
 * Compare two node sets. Baseline identities are aligned by key; role changes
 * become removed + added. A changed ancestor with a changed descendant is
 * suppressed so only the deepest change is reported.
 */
export function computeSnapshotDiff(
  baseline: DiffBaseline,
  current: DiffNode[],
  fullTokens: number,
) {
  const base = mapsByKey(baseline.nodes);
  const next = mapsByKey(current);
  const removed: DiffNode[] = [];
  const added: DiffNode[] = [];
  const changed: Array<{
    node: DiffNode;
    fields: Record<string, ChangedField>;
  }> = [];
  let unchangedCount = 0;

  for (const [key, node] of base.map) {
    const other = next.map.get(key);
    if (!other) {
      removed.push(node);
      continue;
    }
    if (node.role !== other.role) {
      removed.push(node);
      added.push(other);
      continue;
    }
    const fields = changedFields(node, other);
    if (Object.keys(fields).length) changed.push({ node: other, fields });
    else unchangedCount += 1;
  }
  for (const [key, node] of next.map) if (!base.map.has(key)) added.push(node);
  // Duplicate weak keys cannot be aligned; treat them as churn.
  for (const key of base.duplicates)
    removed.push(...baseline.nodes.filter((node) => node.key === key));
  for (const key of next.duplicates)
    added.push(...current.filter((node) => node.key === key));

  const candidates = new Set<string>([
    ...removed.map((node) => node.key),
    ...added.map((node) => node.key),
    ...changed.map((item) => item.node.key),
  ]);
  const suppressed = new Set<string>();
  for (const item of changed) {
    const ancestors = [
      ...ancestorKeys(item.node, next.map),
      ...ancestorKeys(base.map.get(item.node.key), base.map),
    ];
    if (ancestors.some((key) => candidates.has(key) && key !== item.node.key))
      suppressed.add(item.node.key);
  }
  const visibleChanged = changed.filter(
    (item) => !suppressed.has(item.node.key),
  );

  removed.sort((a, b) => a.order - b.order);
  added.sort((a, b) => a.order - b.order);
  visibleChanged.sort((a, b) => a.node.order - b.node.order);

  const missing = [...base.map.keys()].filter((key) => !next.map.has(key));
  const baselineMissingRatio = base.map.size
    ? missing.length / base.map.size
    : 0;

  const diff: SnapshotDiff = {
    base: { seq: baseline.seq, snapshotId: baseline.snapshotId },
    fullFallback: false,
    added: added.map(entry),
    removed: removed.map(entry),
    changed: visibleChanged.map((item) => ({
      ...entry(item.node),
      fields: item.fields,
    })),
    unchangedCount,
  };

  const items: RenderItem[] = [
    ...removed.map((node) => ({ kind: "removed" as const, node })),
    ...added.map((node) => ({ kind: "added" as const, node })),
    ...visibleChanged.map((item) => ({
      kind: "changed" as const,
      node: item.node,
      fields: item.fields,
    })),
  ];
  const contextBudget = Math.max(0, (fullTokens * 0.3) / 3);
  let diffText = renderLines(items, 2).join("\n");
  let contextTokens = estimateTokens(
    diffText
      .split("\n")
      .filter((line) => line.startsWith("  in "))
      .join("\n"),
  );
  if (contextTokens > contextBudget) {
    diffText = renderLines(items, 1).join("\n");
    contextTokens = estimateTokens(
      diffText
        .split("\n")
        .filter((line) => line.startsWith("  in "))
        .join("\n"),
    );
    if (contextTokens > contextBudget)
      diffText = renderLines(items, 0).join("\n");
  }

  return { diff, diffText, baselineMissingRatio };
}

/** Full-fallback shape: the caller substitutes the full content as diffText. */
export function fallbackDiff(
  baseline: DiffBaseline | undefined,
  reason: FallbackReason,
): SnapshotDiff {
  return {
    base: baseline
      ? { seq: baseline.seq, snapshotId: baseline.snapshotId }
      : null,
    fullFallback: true,
    reason,
    added: [],
    removed: [],
    changed: [],
    unchangedCount: 0,
  };
}
