// Semantic compression of text-only tables and lists. Pure and deterministic.
// Never drops, reorders or invents a node that carries a refId. O(n) over the
// whole tree (iterative, so very deep trees cannot overflow the stack).

export type TreeNode = {
  role: string;
  name?: string;
  refId?: number | string;
  children: TreeNode[];
  meta?: Record<string, unknown>;
};

export type SemanticOptions = {
  /** Max characters per cell / list-item text. Default 80. */
  maxCellWidth?: number;
  /** Max cells shown per collapsed row. Default 50. */
  maxCells?: number;
};

/** Structural shape of snapshot-ax's PNode (`id` is the backendNodeId ref). */
export type SourceNode = {
  role: string;
  name?: string;
  id?: number | string;
  children: SourceNode[];
};

export const DEFAULT_MAX_CELL_WIDTH = 80;
export const DEFAULT_MAX_CELLS = 50;
export const SYNTHETIC_ROOT_ROLE = "__semantic_root__";

const TABLE_ROLES = new Set(["table", "grid", "treegrid"]);
const LIST_ROLES = new Set(["list", "listbox", "menu"]);
const ITEM_ROLES = new Set(["listitem", "option"]);
const DEFLIST_ROLES = new Set(["definitionlist", "descriptionlist"]);
const TERM_ROLES = new Set(["term", "descriptionlistterm"]);
const DEF_ROLES = new Set(["definition", "descriptionlistdetail"]);
const STRUCT_ROLES = new Set([...TABLE_ROLES, ...LIST_ROLES, ...DEFLIST_ROLES]);
// Decorative text that should not leak into merged names.
const SKIP_TEXT_ROLES = new Set(["listmarker"]);

const lower = (role: string) => String(role ?? "").toLowerCase();
const hasRefId = (n: { refId?: unknown }) =>
  n.refId !== undefined && n.refId !== null;

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

// Cut without splitting a surrogate pair.
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

function clean(s: unknown): string {
  if (typeof s !== "string" || !s) return "";
  return cut(s, 8192).replace(/\s+/g, " ").trim();
}

export function applySemanticCompression(
  root: TreeNode,
  opts: SemanticOptions = {},
): TreeNode {
  const maxCellWidth = positiveInt(opts?.maxCellWidth, DEFAULT_MAX_CELL_WIDTH);
  const maxCells = positiveInt(opts?.maxCells, DEFAULT_MAX_CELLS);
  const cap = maxCellWidth + 1; // one extra char tells us the text overflowed
  const trunc = (s: string) =>
    s.length > maxCellWidth ? `${cut(s, maxCellWidth)}…` : s;

  // Pass 1: pre-order flattening with parent links.
  const nodes: TreeNode[] = [];
  const parent: number[] = [];
  const childIds: number[][] = [];
  {
    const stack: Array<[TreeNode, number]> = [[root, -1]];
    while (stack.length) {
      const [node, p] = stack.pop() as [TreeNode, number];
      const id = nodes.length;
      nodes.push(node);
      parent.push(p);
      childIds.push([]);
      if (p >= 0) childIds[p].push(id);
      const kids = node.children ?? [];
      // Reverse push so children pop in document order.
      for (let k = kids.length - 1; k >= 0; k--) stack.push([kids[k], id]);
    }
  }
  const n = nodes.length;
  const roles = nodes.map((node) => lower(node.role));

  // Top-down flags (pre-order guarantees parent before child).
  const inTable = new Uint8Array(n);
  const inList = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    const p = parent[i];
    inTable[i] = TABLE_ROLES.has(roles[p]) || inTable[p] ? 1 : 0;
    inList[i] = LIST_ROLES.has(roles[p]) ? 1 : 0;
  }

  // Bottom-up facts: hasRef (self or descendant), hasStruct (descendant
  // table/list), text (only for ref-free subtrees).
  const hasRef = new Uint8Array(n);
  const hasStruct = new Uint8Array(n);
  const text: string[] = new Array(n).fill("");
  for (let i = n - 1; i >= 0; i--) {
    const kids = childIds[i];
    let ref = hasRefId(nodes[i]) ? 1 : 0;
    let struct = 0;
    for (const c of kids) {
      if (hasRef[c]) ref = 1;
      if (hasStruct[c] || STRUCT_ROLES.has(roles[c])) struct = 1;
    }
    hasRef[i] = ref;
    hasStruct[i] = struct;
    if (ref || SKIP_TEXT_ROLES.has(roles[i])) continue;
    const own = clean(nodes[i].name);
    if (own) {
      text[i] = cut(own, cap);
    } else if (kids.length) {
      const parts: string[] = [];
      for (const c of kids) if (text[c]) parts.push(text[c]);
      text[i] = cut(parts.join(" "), cap);
    }
  }

  // Pass 2: rebuild bottom-up into fresh nodes.
  const built: TreeNode[] = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const src = nodes[i];
    const ids = childIds[i];
    let kids: TreeNode[] = ids.map((c) => built[c]);
    let name = src.name;
    let meta = src.meta ? { ...src.meta } : undefined;
    const role = roles[i];

    if (role === "row" && inTable[i]) {
      const cells: string[] = [];
      let total = 0;
      for (const c of ids) {
        if (hasRef[c] || hasStruct[c] || !text[c]) continue;
        total++;
        if (cells.length < maxCells) cells.push(trunc(text[c]));
      }
      const joined = (() => {
        if (!cells.length) return "";
        const more = total - cells.length;
        return cells.join(" | ") + (more > 0 ? ` | …(+${more})` : "");
      })();
      if (!hasRef[i] && !hasStruct[i]) {
        if (joined) {
          name = joined;
          kids = [];
          meta = { ...(meta ?? {}), semantic: "row" };
        }
      } else if (joined && !clean(name)) {
        // Row keeps its structure (ref or nested table); only gain a summary.
        name = joined;
        meta = { ...(meta ?? {}), semantic: "row-summary" };
      }
    } else if (
      ITEM_ROLES.has(role) &&
      inList[i] &&
      !hasRef[i] &&
      !hasStruct[i] &&
      ids.length > 0 &&
      text[i]
    ) {
      name = trunc(text[i]);
      kids = [];
      meta = { ...(meta ?? {}), semantic: "item" };
    } else if (DEFLIST_ROLES.has(role)) {
      kids = mergeDefinitions(ids, kids);
    }

    const out: TreeNode = { role: src.role, children: kids };
    if (name !== undefined) out.name = name;
    if (src.refId !== undefined) out.refId = src.refId;
    if (meta) out.meta = meta;
    built[i] = out;
  }

  function mergeDefinitions(ids: number[], kids: TreeNode[]): TreeNode[] {
    const out: TreeNode[] = [];
    const plain = (j: number, set: Set<string>) =>
      set.has(roles[ids[j]]) &&
      !hasRef[ids[j]] &&
      !hasStruct[ids[j]] &&
      Boolean(text[ids[j]]);
    let j = 0;
    while (j < ids.length) {
      let t = j;
      while (t < ids.length && plain(t, TERM_ROLES)) t++;
      let d = t;
      while (t > j && d < ids.length && plain(d, DEF_ROLES)) d++;
      if (t > j && d > t) {
        const terms = [];
        for (let k = j; k < t; k++) terms.push(trunc(text[ids[k]]));
        const defs = [];
        for (let k = t; k < d; k++) defs.push(trunc(text[ids[k]]));
        const first = kids[j];
        const merged: TreeNode = {
          role: "definition",
          name: `${terms.join(", ")}: ${defs.join("; ")}`,
          children: [],
          meta: { ...(first.meta ?? {}), semantic: "definition" },
        };
        out.push(merged);
        j = d;
      } else {
        out.push(kids[j]);
        j++;
      }
    }
    return out;
  }

  return built[0];
}

/** Adapt snapshot-ax PNode[] (or any SourceNode[]) to a TreeNode under a synthetic root. */
export function toSemanticTree<T extends SourceNode>(roots: T[]): TreeNode {
  type Frame = { src: T; out: TreeNode };
  const toNode = (src: T): TreeNode => {
    const out: TreeNode = {
      role: src.role,
      children: [],
      meta: { source: src },
    };
    if (src.name !== undefined) out.name = src.name;
    if (src.id !== undefined) out.refId = src.id;
    return out;
  };
  const root: TreeNode = {
    role: SYNTHETIC_ROOT_ROLE,
    children: [],
    meta: { synthetic: true },
  };
  const stack: Frame[] = [];
  for (const r of roots) {
    const out = toNode(r);
    root.children.push(out);
    stack.push({ src: r, out });
  }
  while (stack.length) {
    const { src, out } = stack.pop() as Frame;
    for (const child of (src.children ?? []) as T[]) {
      const c = toNode(child);
      out.children.push(c);
      stack.push({ src: child, out: c });
    }
  }
  return root;
}

/** Inverse of toSemanticTree: rebuild source-shaped nodes, keeping all extra fields. */
export function fromSemanticTree<T extends SourceNode = SourceNode>(
  tree: TreeNode,
): T[] {
  const convert = (node: TreeNode): T => {
    const source = (node.meta?.source ?? {}) as Partial<T>;
    const out: any = { ...source, role: node.role, children: [] };
    if (node.name !== undefined) out.name = node.name;
    else delete out.name;
    if (node.refId !== undefined) out.id = node.refId;
    return out as T;
  };
  const wrap = (node: TreeNode) => ({ node, out: convert(node) });
  const synthetic = tree.meta?.synthetic === true;
  const top = synthetic ? tree.children : [tree];
  const result: T[] = [];
  const stack: Array<{ node: TreeNode; out: T }> = [];
  for (const t of top) {
    const w = wrap(t);
    result.push(w.out);
    stack.push(w);
  }
  while (stack.length) {
    const { node, out } = stack.pop() as { node: TreeNode; out: T };
    for (const child of node.children) {
      const w = wrap(child);
      out.children.push(w.out);
      stack.push(w);
    }
  }
  return result;
}

/** Convenience: compress snapshot-ax PNode[] in place of the render input. */
export function compressNodes<T extends SourceNode>(
  nodes: T[],
  opts?: SemanticOptions,
): T[] {
  return fromSemanticTree<T>(
    applySemanticCompression(toSemanticTree(nodes), opts),
  );
}
