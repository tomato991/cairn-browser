import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applySemanticCompression,
  compressNodes,
  fromSemanticTree,
  toSemanticTree,
} from "../../dist/src/linux/snapshot-semantic.js";

const T = (role, name, children = [], refId) => ({
  role,
  ...(name === undefined ? {} : { name }),
  ...(refId === undefined ? {} : { refId }),
  children,
});
const text = (s) => T("StaticText", s);
const cell = (s, role = "cell") => T(role, "", [text(s)]);
const row = (cells, refId) => T("row", "", cells, refId);

function render(node, depth = 0, lines = []) {
  lines.push(
    `${"  ".repeat(depth)}${node.role}${node.name ? ` ${JSON.stringify(node.name)}` : ""}${node.refId !== undefined ? ` [ref=${node.refId}]` : ""}`,
  );
  for (const c of node.children) render(c, depth + 1, lines);
  return lines;
}
function refs(node, out = []) {
  if (node.refId !== undefined) out.push(node.refId);
  for (const c of node.children) refs(c, out);
  return out;
}
function count(node) {
  let n = 1;
  for (const c of node.children) n += count(c);
  return n;
}
const find = (node, role) =>
  node.role === role
    ? node
    : node.children.map((c) => find(c, role)).find(Boolean);

test("100-row text table collapses to one node per row", () => {
  const rows = Array.from({ length: 100 }, (_, i) =>
    row([cell(`id${i}`), cell(`name ${i}`), cell("active")]),
  );
  const tree = T("RootWebArea", "p", [T("table", "Users", rows)]);
  const out = applySemanticCompression(tree);
  const table = find(out, "table");
  assert.equal(table.children.length, 100);
  assert.equal(table.children[3].name, "id3 | name 3 | active");
  assert.deepEqual(table.children[3].children, []);
  assert.equal(table.children[3].role, "row");
  assert.ok(count(out) * 4 < count(tree));
  assert.ok(render(out).join("\n").length * 2 < render(tree).join("\n").length);
});

test("row with a button keeps its structure and every ref", () => {
  const r = row(
    [
      cell("Alice"),
      cell("a@x.io"),
      T("cell", "", [T("button", "Edit", [], 7)]),
    ],
    undefined,
  );
  const out = applySemanticCompression(T("table", "", [r]));
  const outRow = out.children[0];
  assert.equal(outRow.children.length, 3);
  assert.deepEqual(refs(out), [7]);
  assert.equal(outRow.name, "Alice | a@x.io");
  assert.equal(outRow.children[2].children[0].refId, 7);
});

test("existing row name is kept when the row has refs", () => {
  const r = T("row", "Alice row", [
    cell("Alice"),
    T("cell", "", [T("link", "x", [], 1)]),
  ]);
  const out = applySemanticCompression(T("grid", "", [r]));
  assert.equal(out.children[0].name, "Alice row");
  assert.equal(out.children[0].children.length, 2);
});

test("colspan-style rows, header cells and rowgroups are handled", () => {
  const head = T("rowgroup", "", [
    row([cell("Region", "columnheader"), cell("Total", "columnheader")]),
  ]);
  const body = T("rowgroup", "", [
    row([cell("EMEA"), cell("10")]),
    row([T("cell", "", [text("Grand total spanning 2 cols")])]),
  ]);
  const out = applySemanticCompression(T("table", "", [head, body]));
  assert.equal(out.children[0].children[0].name, "Region | Total");
  assert.equal(out.children[1].children[0].name, "EMEA | 10");
  assert.equal(out.children[1].children[1].name, "Grand total spanning 2 cols");
});

test("nested table: inner rows compress, outer row with nested table keeps structure", () => {
  const inner = T("table", "inner", [row([cell("a"), cell("b")])]);
  const outerRow = row([cell("label"), T("cell", "", [inner])]);
  const out = applySemanticCompression(T("table", "", [outerRow]));
  const r = out.children[0];
  assert.equal(r.children.length, 2);
  assert.equal(r.name, "label");
  const innerOut = find(r, "table");
  assert.equal(innerOut.children[0].name, "a | b");
  assert.deepEqual(innerOut.children[0].children, []);
});

test("empty table, empty rows and empty cells are left alone or skipped", () => {
  const empty = applySemanticCompression(T("table", "", []));
  assert.deepEqual(empty, T("table", "", []));
  const out = applySemanticCompression(
    T("table", "", [row([cell(""), cell("x"), T("cell", "", [])]), row([])]),
  );
  assert.equal(out.children[0].name, "x");
  assert.equal(out.children[1].children.length, 0);
  assert.equal(out.children[1].name, "");
});

test("long cell text is truncated at maxCellWidth", () => {
  const out = applySemanticCompression(
    T("table", "", [row([cell("x".repeat(500)), cell("short")])]),
    { maxCellWidth: 10 },
  );
  assert.equal(out.children[0].name, `${"x".repeat(10)}… | short`);
});

test("more cells than maxCells adds a …(+N) marker", () => {
  const cells = Array.from({ length: 8 }, (_, i) => cell(`c${i}`));
  const out = applySemanticCompression(T("table", "", [row(cells)]), {
    maxCells: 3,
  });
  assert.equal(out.children[0].name, "c0 | c1 | c2 | …(+5)");
});

test("text-only list items merge into one node", () => {
  const li = T("listitem", "", [
    T("ListMarker", "• "),
    text("Apples"),
    text("(3)"),
  ]);
  const out = applySemanticCompression(
    T("list", "", [li, T("listitem", "Plain", [])]),
  );
  assert.equal(out.children[0].name, "Apples (3)");
  assert.deepEqual(out.children[0].children, []);
  assert.deepEqual(out.children[1], T("listitem", "Plain", []));
  const lb = applySemanticCompression(
    T("listbox", "", [T("option", "", [text("One")])]),
  );
  assert.equal(lb.children[0].name, "One");
});

test("list items with a ref are not merged", () => {
  const li = T("listitem", "", [T("link", "Docs", [], 4), text("tail")]);
  const out = applySemanticCompression(T("menu", "", [li]));
  assert.equal(out.children[0].children.length, 2);
  assert.deepEqual(refs(out), [4]);
});

test("definition list pairs term and definition", () => {
  const dl = T("DescriptionList", "", [
    T("DescriptionListTerm", "", [text("Name")]),
    T("DescriptionListDetail", "", [text("Ego")]),
    T("DescriptionListTerm", "", [text("Link")]),
    T("DescriptionListDetail", "", [T("link", "home", [], 2)]),
    T("term", "Solo"),
  ]);
  const out = applySemanticCompression(dl);
  assert.equal(out.children.length, 4);
  assert.equal(out.children[0].role, "definition");
  assert.equal(out.children[0].name, "Name: Ego");
  assert.equal(out.children[1].role, "DescriptionListTerm");
  assert.deepEqual(refs(out), [2]);
});

test("non-table, non-list trees are unchanged (and input is not mutated)", () => {
  const tree = T("main", "m", [
    T("heading", "Hi"),
    T("row", "stray", [cell("x")]),
    T("listitem", "", [text("loose")]),
    T("paragraph", "", [text("p")]),
  ]);
  const snapshot = JSON.stringify(tree);
  const out = applySemanticCompression(tree);
  assert.deepEqual(out, tree);
  assert.notEqual(out, tree);
  assert.notEqual(out.children[0], tree.children[0]);
  assert.equal(JSON.stringify(tree), snapshot);
});

test("deterministic: same input gives equal output", () => {
  const make = () =>
    T("table", "", [
      row([cell("a"), cell("b")]),
      row([cell("c"), T("cell", "", [T("button", "Go", [], 1)])]),
    ]);
  const a = applySemanticCompression(make());
  const b = applySemanticCompression(make());
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("ref-free non-row nodes are preserved and ref order is stable", () => {
  const tree = T("main", "", [
    T("button", "A", [], 1),
    T("table", "", [
      row([cell("x")]),
      row([T("cell", "", [T("button", "B", [], 2)])]),
      row([cell("y")]),
      row([T("cell", "", [T("link", "C", [], "r3")])]),
    ]),
    T("img", "logo"),
    T("button", "D", [], 4),
  ]);
  const out = applySemanticCompression(tree);
  assert.deepEqual(refs(out), [1, 2, "r3", 4]);
  assert.deepEqual(refs(out), refs(tree));
  assert.equal(find(out, "img").name, "logo");
});

test("10k nodes (wide and 10k-deep) compress in under 200ms", () => {
  const rows = Array.from({ length: 2500 }, (_, i) =>
    row([cell(`a${i}`), cell(`b${i}`)], i % 100 === 0 ? i : undefined),
  );
  const wide = T("table", "", rows);
  let deep = text("leaf");
  for (let i = 0; i < 10000; i++) deep = T("generic", "", [deep]);
  const t0 = performance.now();
  const out = applySemanticCompression(wide);
  const deepOut = applySemanticCompression(deep);
  const ms = performance.now() - t0;
  assert.ok(count(out) <= count(wide));
  assert.ok(deepOut);
  assert.ok(ms < 200, `took ${ms}ms`);
});

test("adapter round-trips snapshot-ax style nodes and keeps extra fields", () => {
  const p = (role, name, children = [], id) => ({
    role,
    name,
    ...(id === undefined ? {} : { id }),
    nodeId: `n-${role}-${name}`,
    order: 1,
    children,
    tier: 0,
  });
  const nodes = [
    p("table", "t", [
      p("row", "", [p("cell", "", [p("StaticText", "a")]), p("cell", "b")]),
      p("row", "", [p("cell", "", [p("button", "Go", [], 9)])]),
    ]),
  ];
  const out = compressNodes(nodes);
  assert.equal(out[0].children[0].name, "a | b");
  assert.equal(out[0].children[0].nodeId, "n-row-");
  assert.equal(out[0].children[1].children[0].children[0].id, 9);
  assert.equal(nodes[0].children[0].children.length, 2);
  const tree = toSemanticTree(nodes);
  assert.equal(fromSemanticTree(tree).length, 1);
});
