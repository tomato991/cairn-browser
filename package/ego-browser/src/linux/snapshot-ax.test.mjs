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
