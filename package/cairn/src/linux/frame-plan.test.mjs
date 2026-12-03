import { planChildFrames } from "./frame-plan.ts";
import { test } from "node:test";

/** @type {{frame:{id:string;parentId?:string;url?:string;loaderId?:string};childFrames?:any[]}} */
let tree;

/** @type {{targetId:string;type:string;parentFrameId?:string;url?:string}[]} */
let targets;

function assertDeepEqual(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      msg ||
        `Expected ${JSON.stringify(expected)} but got ${JSON.stringify(actual)}`,
    );
  }
}

test("single same-process iframe", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [{ frame: { id: "child1", parentId: "root" } }],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  const frameIds = result.frames.map((f) => f.frameId);
  const kinds = result.frames.map((f) => f.kind);
  const depths = result.frames.map((f) => f.depth);
  const parents = result.frames.map((f) => f.parentFrameId);
  const targetIds = result.frames.map((f) => f.targetId);
  assertDeepEqual(frameIds, ["child1"]);
  assertDeepEqual(kinds, ["same-process"]);
  assertDeepEqual(depths, [1]);
  assertDeepEqual(parents, ["root"]);
  assertDeepEqual(targetIds, [undefined]);
  assertDeepEqual(result.unknownTargets, []);
  assertDeepEqual(result.cycles, []);
});

test("single OOPIF", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [{ frame: { id: "child1", parentId: "root" } }],
  };
  targets = [{ targetId: "child1", type: "iframe" }];
  const result = planChildFrames(tree, targets);
  const kinds = result.frames.map((f) => f.kind);
  const targetIds = result.frames.map((f) => f.targetId);
  assertDeepEqual(kinds, ["oopif"]);
  assertDeepEqual(targetIds, ["child1"]);
});

test("mixed same-process and OOPIF", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      { frame: { id: "child1", parentId: "root" } },
      { frame: { id: "child2", parentId: "root" } },
    ],
  };
  targets = [{ targetId: "child2", type: "iframe" }];
  const result = planChildFrames(tree, targets);
  const kinds = result.frames.map((f) => f.kind);
  assertDeepEqual(kinds, ["same-process", "oopif"]);
});

test("nested two layers", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      {
        frame: { id: "child1", parentId: "root" },
        childFrames: [{ frame: { id: "grandchild1", parentId: "child1" } }],
      },
    ],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  const depths = result.frames.map((f) => f.depth);
  assertDeepEqual(depths, [1, 2]);
});

test("deep nesting (5 layers)", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      {
        frame: { id: "child1", parentId: "root" },
        childFrames: [
          {
            frame: { id: "child2", parentId: "child1" },
            childFrames: [
              {
                frame: { id: "child3", parentId: "child2" },
                childFrames: [
                  {
                    frame: { id: "child4", parentId: "child3" },
                    childFrames: [
                      { frame: { id: "child5", parentId: "child4" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  const depths = result.frames.map((f) => f.depth);
  assertDeepEqual(depths, [1, 2, 3, 4, 5]);
});

test("unknown target", () => {
  tree = { frame: { id: "root" } };
  targets = [{ targetId: "unknown", type: "iframe" }];
  const result = planChildFrames(tree, targets);
  assertDeepEqual(result.unknownTargets, ["unknown"]);
});

test("cycle detection", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      {
        frame: { id: "child1", parentId: "root" },
        childFrames: [
          {
            frame: { id: "child2", parentId: "child1" },
            childFrames: [{ frame: { id: "child1", parentId: "child2" } }],
          },
        ],
      },
    ],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  assertDeepEqual(result.cycles.includes("child1"), true);
  const count = result.frames.filter((f) => f.frameId === "child1").length;
  assertDeepEqual(count, 1);
});

test("OOPIF target keyed by resolved frame id", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [{ frame: { id: "child1", parentId: "root" } }],
  };
  targets = [
    {
      targetId: "TARGET-A",
      frameId: "child1",
      type: "iframe",
      parentFrameId: "root",
    },
  ];
  const result = planChildFrames(tree, targets);
  assertDeepEqual(
    result.frames.map((f) => f.kind),
    ["oopif"],
  );
  assertDeepEqual(
    result.frames.map((f) => f.targetId),
    ["TARGET-A"],
  );
  assertDeepEqual(result.unknownTargets, []);
});

test("same-process frame nested inside an OOPIF subtree", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      {
        frame: { id: "oopif1", parentId: "root" },
        childFrames: [
          {
            frame: { id: "inner1", parentId: "oopif1" },
            childFrames: [{ frame: { id: "deep1", parentId: "inner1" } }],
          },
        ],
      },
    ],
  };
  targets = [{ targetId: "TARGET-A", frameId: "oopif1", type: "iframe" }];
  const result = planChildFrames(tree, targets);
  assertDeepEqual(
    result.frames.map((f) => f.frameId),
    ["oopif1", "inner1", "deep1"],
  );
  assertDeepEqual(
    result.frames.map((f) => f.kind),
    ["oopif", "same-process", "same-process"],
  );
  assertDeepEqual(
    result.frames.map((f) => f.depth),
    [1, 2, 3],
  );
  assertDeepEqual(
    result.frames.map((f) => f.parentFrameId),
    ["root", "oopif1", "inner1"],
  );
});

test("duplicate frame id in tree", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      { frame: { id: "child1", parentId: "root" } },
      { frame: { id: "child1", parentId: "root" } },
    ],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  assertDeepEqual(result.cycles.includes("child1"), true);
  const count = result.frames.filter((f) => f.frameId === "child1").length;
  assertDeepEqual(count, 1);
});

test("missing parentId handled as depth 1", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [{ frame: { id: "orphan" } }],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  const frame = result.frames.find((f) => f.frameId === "orphan");
  assertDeepEqual(frame.depth, 1);
  assertDeepEqual(frame.parentFrameId, "root");
});

test("empty tree", () => {
  tree = { frame: { id: "root" } };
  targets = [];
  const result = planChildFrames(tree, targets);
  assertDeepEqual(result.frames, []);
  assertDeepEqual(result.mainFrameId, "root");
  assertDeepEqual(result.unknownTargets, []);
  assertDeepEqual(result.cycles, []);
});

test("multiple top-level frames", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [
      { frame: { id: "child1", parentId: "root" } },
      { frame: { id: "child2", parentId: "root" } },
    ],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  const frameIds = result.frames.map((f) => f.frameId);
  assertDeepEqual(frameIds, ["child1", "child2"]);
});

test("target type non-iframe ignored", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [{ frame: { id: "child1", parentId: "root" } }],
  };
  targets = [{ targetId: "child1", type: "worker" }];
  const result = planChildFrames(tree, targets);
  const kinds = result.frames.map((f) => f.kind);
  assertDeepEqual(kinds, ["same-process"]);
});

test("parent id pointing to non-existent parent treated as depth 1", () => {
  tree = {
    frame: { id: "root" },
    childFrames: [{ frame: { id: "child1", parentId: "nonexistent" } }],
  };
  targets = [];
  const result = planChildFrames(tree, targets);
  const frame = result.frames.find((f) => f.frameId === "child1");
  assertDeepEqual(frame.depth, 1);
  assertDeepEqual(frame.parentFrameId, "root");
});
