import assert from "node:assert/strict";
import { test } from "node:test";
import { LinuxSnapshot } from "../../dist/src/linux/snapshot-ax.js";
const nodes = [
  {
    nodeId: "root",
    backendDOMNodeId: 1,
    role: { value: "RootWebArea" },
    childIds: ["button", "text"],
  },
  {
    nodeId: "button",
    backendDOMNodeId: 2,
    role: { value: "button" },
    name: { value: "Continue" },
  },
  {
    nodeId: "text",
    backendDOMNodeId: 3,
    role: { value: "StaticText" },
    name: { value: "offscreen" },
  },
];
function fixture() {
  let id;
  return new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes };
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "main" } } };
    if (method === "DOM.resolveNode") {
      id = params.backendNodeId;
      return { object: { objectId: String(id) } };
    }
    if (method === "Runtime.callFunctionOn")
      return { result: { value: { visible: id !== 3, loc: "css:#continue" } } };
    return {};
  });
}
test("snapshot emits parseable refs and zero means unlimited", async () => {
  const result = await fixture().snapshot({ maxResultLength: 0 });
  assert.match(result.content, /button "Continue" \[ref=2\]/);
  assert.equal(result.refs.length, 3);
  assert.equal(result.refs[1].frameId, undefined);
  assert.equal(result.refs[1].frameProvenance, "page");
});
test("viewport, interactive and subtree filters affect output", async () => {
  assert.doesNotMatch(
    (await fixture().snapshot({ scope: "only_within_viewport" })).content,
    /offscreen/,
  );
  assert.equal(
    (await fixture().snapshot({ interactiveOnly: true })).refs.length,
    1,
  );
  assert.equal(
    (await fixture().snapshot({ scope: "subtree", root: 2 })).refs[0]
      .backendNodeId,
    2,
  );
  await assert.rejects(fixture().snapshot({ scope: "subtree", root: 99 }), {
    error_code: "EGO_SNAPSHOT_FAILED",
  });
});
test("truncation does not emit refs absent from content", async () => {
  const result = await fixture().snapshot({ maxResultLength: 25 });
  assert.ok(result.content.length <= 25);
  for (const ref of result.refs)
    assert.ok(result.content.includes(`[ref=${ref.backendNodeId}]`));
});
test("snapshot failures reject with a stable code", async () => {
  await assert.rejects(
    new LinuxSnapshot(async () => {
      throw new Error("CDP broke");
    }).snapshot(),
    { error_code: "EGO_SNAPSHOT_FAILED" },
  );
});

test("refs carry structured fingerprints with interactive attributes only", async () => {
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["save", "email", "text"],
    },
    {
      nodeId: "save",
      backendDOMNodeId: 2,
      role: { value: "button" },
      name: { value: "Save" },
    },
    {
      nodeId: "email",
      backendDOMNodeId: 3,
      role: { value: "textbox" },
      name: { value: "Email" },
    },
    {
      nodeId: "text",
      backendDOMNodeId: 4,
      role: { value: "StaticText" },
      name: { value: "Label" },
    },
  ];
  const attrCalls = [];
  const make = () =>
    new LinuxSnapshot(async (method, params) => {
      if (method === "Accessibility.getFullAXTree") return { nodes: tree };
      if (method === "DOM.pushNodesByBackendIdsToFrontend")
        return { nodeIds: params.backendNodeIds };
      if (method === "DOM.getAttributes") {
        attrCalls.push(params.nodeId);
        if (params.nodeId === 3) throw new Error("detached");
        return {
          attributes: [
            "id",
            "save",
            "data-testid",
            "t-save",
            "name",
            "save",
            "class",
            "primary",
          ],
        };
      }
      return {};
    });

  const pruned = await make().snapshot({ mode: "interactive" });
  const byId = new Map(pruned.refs.map((ref) => [ref.backendNodeId, ref]));
  assert.deepEqual(
    { ...byId.get(2).fingerprint, landmarkPath: undefined },
    {
      role: "button",
      normalizedName: "save",
      landmarkPath: undefined,
      id: "save",
      testid: "t-save",
      attrName: "save",
      index: 0,
      uniqueAtCapture: true,
      name: "Save",
    },
  );
  // A failed attribute read leaves the fingerprint in place without attrs.
  assert.equal(byId.get(3).fingerprint.id, undefined);
  assert.equal(byId.get(1).fingerprint.role, "RootWebArea");
  // Attributes are read only for interactive refs.
  assert.deepEqual(new Set(attrCalls), new Set([2, 3]));
  assert.doesNotMatch(pruned.content, /fingerprint/);

  attrCalls.length = 0;
  const legacy = await make().snapshot({});
  assert.equal(
    legacy.refs.find((ref) => ref.backendNodeId === 2).fingerprint.id,
    "save",
  );
  assert.equal(
    legacy.refs.find((ref) => ref.backendNodeId === 4).fingerprint.role,
    "StaticText",
  );
  assert.deepEqual(new Set(attrCalls), new Set([2, 3]));
});

test("nodes without a backend id inherit an invisible ancestor", async () => {
  const tree = [
    {
      nodeId: "a",
      backendDOMNodeId: 1,
      role: { value: "generic" },
      childIds: ["b"],
    },
    {
      nodeId: "b",
      role: { value: "generic" },
      childIds: ["c"],
    },
    { nodeId: "c", role: { value: "StaticText" }, name: { value: "Hidden" } },
  ];
  const snapshot = new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    if (method === "DOM.resolveNode")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: { visible: false } } };
    return {};
  });
  const result = await snapshot.snapshot({ scope: "only_within_viewport" });
  assert.equal(result.content, "");
  assert.equal(result.refs.length, 0);
});

test("geometry probes are batched with bounded concurrency and keep order", async () => {
  const count = 50;
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "generic" },
      childIds: Array.from({ length: count }, (_, index) => `n${index}`),
    },
    ...Array.from({ length: count }, (_, index) => ({
      nodeId: `n${index}`,
      backendDOMNodeId: index + 2,
      role: { value: "button" },
      name: { value: `B${index}` },
    })),
  ];
  let inFlight = 0;
  let peak = 0;
  const snapshot = new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    if (method === "DOM.resolveNode")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn") {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return { result: { value: { visible: true, loc: "css:#x" } } };
    }
    return {};
  });
  const result = await snapshot.snapshot({
    scope: "only_within_viewport",
    includeStableLocator: true,
  });
  assert.ok(peak <= 16, `peak ${peak}`);
  assert.ok(peak > 1, `peak ${peak}`);
  assert.equal(result.refs.length, count + 1);
  const order = result.refs.map((ref) => ref.name).slice(1);
  assert.deepEqual(
    order,
    Array.from({ length: count }, (_, index) => `B${index}`),
  );
  assert.equal(result.refs[1].loc, "css:#x");
});

// --- pruning modes -------------------------------------------------------

function pruningNodes() {
  return [
    {
      nodeId: "n0",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: [
        "n1",
        "n2",
        "n4",
        "n5",
        "n6",
        "n7",
        "n8",
        "n9",
        "n10",
        "n12",
        "n13",
        "n15",
      ],
    },
    {
      nodeId: "n1",
      backendDOMNodeId: 2,
      role: { value: "generic" },
      name: { value: "" },
      childIds: ["n3"],
    },
    {
      nodeId: "n3",
      backendDOMNodeId: 4,
      role: { value: "button" },
      name: { value: "Save" },
      childIds: [],
    },
    {
      nodeId: "n2",
      backendDOMNodeId: 3,
      role: { value: "StaticText" },
      name: { value: "Hello" },
      childIds: [],
    },
    {
      nodeId: "n4",
      backendDOMNodeId: 5,
      role: { value: "StaticText" },
      name: { value: "  " },
      childIds: [],
    },
    { nodeId: "n5", role: { value: "img" }, name: { value: "" }, childIds: [] },
    {
      nodeId: "n6",
      backendDOMNodeId: 6,
      role: { value: "img" },
      name: { value: "Logo" },
      childIds: [],
    },
    {
      nodeId: "n7",
      role: { value: "generic" },
      name: { value: "" },
      childIds: [],
    },
    {
      nodeId: "n8",
      backendDOMNodeId: 8,
      role: { value: "link" },
      name: { value: "Home" },
      childIds: [],
    },
    {
      nodeId: "n9",
      backendDOMNodeId: 9,
      role: { value: "link" },
      name: { value: "Home" },
      childIds: [],
    },
    {
      nodeId: "n10",
      backendDOMNodeId: 10,
      role: { value: "heading" },
      name: { value: "Welcome" },
      childIds: ["n11"],
    },
    {
      nodeId: "n11",
      backendDOMNodeId: 11,
      role: { value: "StaticText" },
      name: { value: "Welcome" },
      childIds: [],
    },
    {
      nodeId: "n12",
      backendDOMNodeId: 12,
      role: { value: "paragraph" },
      name: { value: "Body text" },
      childIds: [],
    },
    {
      nodeId: "n13",
      backendDOMNodeId: 13,
      role: { value: "navigation" },
      name: { value: "Menu" },
      childIds: ["n14"],
    },
    {
      nodeId: "n14",
      backendDOMNodeId: 14,
      role: { value: "link" },
      name: { value: "Docs" },
      childIds: [],
    },
    {
      nodeId: "n15",
      backendDOMNodeId: 15,
      role: { value: "generic" },
      name: { value: "Ignored" },
      ignored: true,
      childIds: ["n16"],
    },
    {
      nodeId: "n16",
      backendDOMNodeId: 16,
      role: { value: "button" },
      name: { value: "Ghost" },
      childIds: [],
    },
  ];
}

function pruningFixture(nodes = pruningNodes(), extra = () => ({})) {
  return new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes };
    if (method === "DOM.resolveNode")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: extra(params.objectId) } };
    return {};
  });
}

test("omitting mode keeps the legacy output byte for byte", async () => {
  const expected = [
    'RootWebArea "Demo" [ref=1]',
    "  generic [ref=2]",
    '    button "Save" [ref=4]',
    '  StaticText "Hello" [ref=3]',
    '  StaticText "  " [ref=5]',
    "  img",
    '  img "Logo" [ref=6]',
    "  generic",
    '  link "Home" [ref=8]',
    '  link "Home" [ref=9]',
    '  heading "Welcome" [ref=10]',
    '    StaticText "Welcome" [ref=11]',
    '  paragraph "Body text" [ref=12]',
    '  navigation "Menu" [ref=13]',
    '    link "Docs" [ref=14]',
    '  button "Ghost" [ref=16]',
  ].join("\n");
  const legacy = await pruningFixture().snapshot({});
  assert.equal(legacy.content, expected);
  const explicit = await pruningFixture().snapshot({ mode: "legacy" });
  assert.equal(explicit.content, expected);
  const saved = process.env.EGO_SNAPSHOT_PRUNE;
  process.env.EGO_SNAPSHOT_PRUNE = "0";
  try {
    assert.equal(
      (await pruningFixture().snapshot({ mode: "full" })).content,
      expected,
    );
  } finally {
    if (saved === undefined) delete process.env.EGO_SNAPSHOT_PRUNE;
    else process.env.EGO_SNAPSHOT_PRUNE = saved;
  }
});

test("full mode prunes empty containers, decoration and duplicate text", async () => {
  const result = await pruningFixture().snapshot({ mode: "full" });
  assert.equal(
    result.content,
    [
      'RootWebArea "Demo" [ref=1]',
      '  button "Save" [ref=4]',
      '  StaticText "Hello" [ref=3]',
      '  img "Logo" [ref=6]',
      '  link "Home" [ref=8]',
      '  link "Home" [ref=9]',
      '  heading "Welcome" [ref=10]',
      '  paragraph "Body text" [ref=12]',
      '  navigation "Menu" [ref=13]',
      '    link "Docs" [ref=14]',
      '  button "Ghost" [ref=16]',
    ].join("\n"),
  );
  assert.equal(result.pruned.mode, "full");
});

test("interactive mode keeps targets and context and never dedupes refs", async () => {
  const full = await pruningFixture().snapshot({ mode: "full" });
  const interactive = await pruningFixture().snapshot({ mode: "interactive" });
  assert.equal(
    interactive.content,
    [
      'RootWebArea "Demo" [ref=1]',
      '  button "Save" [ref=4]',
      '  link "Home" [ref=8]',
      '  link "Home" [ref=9]',
      '  heading "Welcome" [ref=10]',
      '  navigation "Menu" [ref=13]',
      '    link "Docs" [ref=14]',
      '  button "Ghost" [ref=16]',
    ].join("\n"),
  );
  const interactiveIds = new Set(
    interactive.refs.map((ref) => ref.backendNodeId),
  );
  const fullInteractive = full.refs
    .filter((ref) =>
      [
        "button",
        "link",
        "textbox",
        "searchbox",
        "checkbox",
        "radio",
        "combobox",
        "listbox",
        "option",
        "slider",
        "spinbutton",
        "switch",
        "tab",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "treeitem",
      ].includes(ref.role),
    )
    .map((ref) => ref.backendNodeId);
  for (const id of fullInteractive)
    assert.ok(interactiveIds.has(id), `missing ${id}`);
});

test("text mode drops navigation subtrees with a note", async () => {
  const result = await pruningFixture().snapshot({ mode: "text" });
  assert.equal(
    result.content,
    [
      'RootWebArea "Demo" [ref=1]',
      '  button "Save" [ref=4]',
      '  StaticText "Hello" [ref=3]',
      '  link "Home" [ref=8]',
      '  heading "Welcome" [ref=10]',
      '  paragraph "Body text" [ref=12]',
      '  note "omitted navigation: 2 nodes"',
      '  button "Ghost" [ref=16]',
    ].join("\n"),
  );
});

test("long names are truncated in content but kept whole in refs", async () => {
  const longName = "x".repeat(260);
  const nodes = [
    {
      nodeId: "a",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["b"],
    },
    {
      nodeId: "b",
      backendDOMNodeId: 2,
      role: { value: "button" },
      name: { value: longName },
      childIds: [],
    },
  ];
  const full = await pruningFixture(nodes).snapshot({ mode: "full" });
  assert.match(full.content, /…\(\+60\)/);
  const ref = full.refs.find((item) => item.backendNodeId === 2);
  assert.equal(ref.name, longName);
});

test("maxTokens keeps the estimate under budget and reports drops", async () => {
  const result = await pruningFixture().snapshot({
    mode: "full",
    maxTokens: 80,
  });
  assert.ok(result.pruned.estTokens <= 80, String(result.pruned.estTokens));
  assert.match(
    result.content,
    /note "truncated: -\d+ text, -\d+ interactive after @\d+; use scope:subtree root:@\d+"/,
  );
  assert.ok(
    result.pruned.droppedByTier &&
      Object.values(result.pruned.droppedByTier).some((count) => count > 0),
  );
  const lines = result.content.split("\n");
  let previous = 0;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    assert.equal(indent % 2, 0);
    assert.ok(indent <= previous + 2);
    previous = indent;
  }
});

test("mode validation rejects incompatible options", async () => {
  await assert.rejects(pruningFixture().snapshot({ mode: "nope" }), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
  await assert.rejects(pruningFixture().snapshot({ maxTokens: 10 }), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
  await assert.rejects(
    pruningFixture().snapshot({ mode: "full", maxTokens: 0 }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    pruningFixture().snapshot({ mode: "full", interactiveOnly: true }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
});

test("viewport mode reports offscreen buckets and stays deterministic", async () => {
  const geometry = (objectId) => {
    const id = Number(objectId);
    if (id === 8) return { visible: false, above: true, below: false };
    if (id === 10 || id === 12)
      return { visible: false, above: false, below: true };
    return { visible: true, above: false, below: false };
  };
  const snapshot = pruningFixture(undefined, geometry);
  const first = await snapshot.snapshot({
    mode: "full",
    scope: "only_within_viewport",
  });
  const second = await snapshot.snapshot({
    mode: "full",
    scope: "only_within_viewport",
  });
  assert.equal(first.content, second.content);
  assert.doesNotMatch(first.content, /link "Home" \[ref=8\]/);
  assert.equal(first.offscreen.above.nodes, 1);
  assert.equal(first.offscreen.above.interactive, 1);
  assert.ok(first.offscreen.below.nodes >= 2);
  assert.ok(first.offscreen.below.headings.includes("Welcome"));
});

test("diff snapshots fall back first and then report changes", async () => {
  const makeTree = (rename) => {
    const children = [];
    const nodes = [
      {
        nodeId: "r",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        name: { value: "Demo" },
        childIds: [],
      },
    ];
    for (let index = 0; index < 20; index++) {
      const id = index + 2;
      const name = rename && index === 1 ? "Run now" : `Run ${index}`;
      children.push(`b${index}`);
      nodes.push({
        nodeId: `b${index}`,
        backendDOMNodeId: id,
        role: { value: "button" },
        name: { value: name },
        childIds: [],
      });
    }
    nodes[0].childIds = children;
    return nodes;
  };
  const make = (nodes) =>
    new LinuxSnapshot(async (method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      return {};
    });
  const input = {
    hasOtherOptionsBaseline: false,
    optionsKey: "k",
    documentKey: "frame:loader",
    spaEpoch: 0,
  };
  const first = await make(makeTree(false)).snapshot({ diff: true }, input);
  assert.equal(first.diff.fullFallback, true);
  assert.equal(first.diff.reason, "first");
  assert.equal(first.diffText, first.content);
  assert.ok(first.diffNodes.length >= 20);
  assert.ok(first.diffNodes.every((item) => item.key.includes("frame:loader")));
  const baseline = {
    seq: 1,
    snapshotId: "snap-1",
    optionsKey: "k",
    documentKey: "frame:loader",
    spaEpoch: 0,
    truncated: false,
    nodes: first.diffNodes,
  };
  const second = await make(makeTree(true)).snapshot(
    { diff: true },
    { ...input, baseline },
  );
  assert.equal(second.diff.fullFallback, false);
  assert.equal(second.diff.changed.length, 1);
  assert.equal(second.diff.changed[0].role, "button");
  assert.match(second.diffText, /Run now/);
  const navigation = await make(makeTree(true)).snapshot(
    { diff: true },
    { ...input, baseline, documentKey: "frame:other" },
  );
  assert.equal(navigation.diff.reason, "navigation");
  assert.equal(navigation.diff.fullFallback, true);
});

test("diff falls back on ref churn and on a too-large diff", async () => {
  const buttons = (count) => {
    const nodes = [
      {
        nodeId: "r",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        name: { value: "Demo" },
        childIds: [],
      },
    ];
    for (let index = 0; index < count; index++) {
      nodes[0].childIds.push(`b${index}`);
      nodes.push({
        nodeId: `b${index}`,
        backendDOMNodeId: index + 2,
        role: { value: "button" },
        name: { value: `Run ${index}` },
        childIds: [],
      });
    }
    return nodes;
  };
  const make = (nodes) =>
    new LinuxSnapshot(async (method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      return {};
    });
  const input = {
    hasOtherOptionsBaseline: false,
    optionsKey: "k",
    documentKey: "d",
    spaEpoch: 0,
  };
  const first = await make(buttons(20)).snapshot({ diff: true }, input);
  const baseline = {
    seq: 1,
    snapshotId: "s",
    optionsKey: "k",
    documentKey: "d",
    spaEpoch: 0,
    truncated: false,
    nodes: first.diffNodes,
  };
  const churn = await make(buttons(4)).snapshot(
    { diff: true },
    { ...input, baseline },
  );
  assert.equal(churn.diff.fullFallback, true);
  assert.equal(churn.diff.reason, "ref-churn");

  const tinyFirst = await make(buttons(1)).snapshot({ diff: true }, input);
  const tinyBaseline = {
    ...baseline,
    nodes: tinyFirst.diffNodes,
  };
  const tinyNext = buttons(1);
  tinyNext[1].name = { value: "Completely different label" };
  const tooLarge = await make(tinyNext).snapshot(
    { diff: true },
    { ...input, baseline: tinyBaseline },
  );
  assert.equal(tooLarge.diff.fullFallback, true);
  assert.equal(tooLarge.diff.reason, "too-large");
});
