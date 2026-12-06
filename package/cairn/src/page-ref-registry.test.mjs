import test from "node:test";
import assert from "node:assert/strict";

import {
  PageRefRegistry,
  normalizeRefOrigin,
  parseEpochRef,
  validatePageRefState,
  verifyRefEpochAndOrigin,
} from "../dist/src/page-ref-registry.js";
import { matchHealCandidates } from "../dist/src/linux/stale-heal.js";

test("equal backend ids in different frames retain distinct public refs", () => {
  const registry = new PageRefRegistry();
  registry.replace("page", [
    { refId: 1, backendNodeId: 42, frameId: "first" },
    { refId: 2, backendNodeId: 42, frameId: "second" },
  ]);
  const subtree = [
    { refId: 1, backendNodeId: 42, frameId: "second", name: "Renamed" },
  ];
  registry.merge("page", subtree);
  assert.equal(subtree[0].refId, 2);
  assert.equal(registry.forTarget("page").get("1").frameId, "first");
  assert.equal(registry.forTarget("page").get("2").name, "Renamed");
});

test("full snapshots expire omitted refs and never recycle them after restoring state", () => {
  const registry = new PageRefRegistry();
  registry.replace("page", [{ refId: 1, backendNodeId: 42 }]);
  registry.replace("page", []);
  const restored = new PageRefRegistry();
  restored.restore("page", registry.exportState("page"));
  const replacement = [{ refId: 1, backendNodeId: 43 }];
  restored.merge("page", replacement);
  assert.equal(restored.isInvalidated("page", "1"), true);
  assert.equal(replacement[0].refId, 2);
});

test("persisted refs reject duplicate ids and counters that would reuse a published id", () => {
  const ref = { refId: "1", backendNodeId: 42, active: true };
  for (const state of [
    { nextRef: 1, refs: [ref] },
    { nextRef: 2, refs: [ref, { ...ref, backendNodeId: 43 }] },
    { nextRef: 2, refs: [{ ...ref, backendNodeId: 0 }] },
  ])
    assert.throws(
      () => validatePageRefState(state),
      /Invalid persisted Page refs/,
    );
});

test("partial snapshots allocate a new public ref when native ids collide", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 1, backendNodeId: 35, role: "iframe" },
    { refId: 2, backendNodeId: 36, role: "iframe" },
  ]);
  const subtree = [
    { refId: 1, backendNodeId: 35, role: "iframe" },
    { refId: 2, backendNodeId: 43, role: "button", frameId: "first-frame" },
  ];

  registry.merge("page-target", subtree);

  assert.equal(registry.forTarget("page-target").get("2").backendNodeId, 36);
  assert.notEqual(String(subtree[1].refId), "2");
  assert.equal(
    registry.forTarget("page-target").get(String(subtree[1].refId))
      .backendNodeId,
    43,
  );
});

test("the same node keeps its public ref when native snapshot numbering changes", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 1, backendNodeId: 35, role: "iframe" },
    { refId: 2, backendNodeId: 36, role: "iframe" },
  ]);
  const subtree = [{ refId: 1, backendNodeId: 36, role: "iframe" }];

  registry.merge("page-target", subtree);

  assert.equal(String(subtree[0].refId), "2");
  assert.equal(registry.forTarget("page-target").get("1").backendNodeId, 35);
});

test("Page refs preserve native frame provenance and an explicit ref id", () => {
  const refs = new PageRefRegistry().replace("page-target", [
    {
      refId: 901,
      backendNodeId: 21,
      frameId: "frame-target",
      frameProvenance: "frame",
      role: "button",
      name: "Run iframe action",
    },
  ]);

  assert.deepEqual(refs.get("901"), {
    backendNodeId: 21,
    role: "button",
    name: "Run iframe action",
    nth: undefined,
    frameId: "frame-target",
    frameProvenance: "frame",
  });
  assert.equal(
    refs.get("21"),
    undefined,
    "a renderer-local backend node id must not replace the printed ref id",
  );
});

test("an explicit snapshot gives a replacement node a new ref and keeps old refs stale", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 21, backendNodeId: 21, role: "button", name: "Old action" },
    { refId: 22, backendNodeId: 22, role: "button", name: "Removed action" },
  ]);

  registry.invalidate("page-target");

  assert.equal(registry.forTarget("page-target").get("21"), undefined);
  assert.equal(registry.isInvalidated("page-target", "21"), true);

  registry.replace("page-target", [
    { refId: 21, backendNodeId: 42, role: "button", name: "New action" },
  ]);

  assert.equal(registry.isInvalidated("page-target", "21"), true);
  assert.equal(
    registry.isInvalidated("page-target", "22"),
    true,
    "an explicit snapshot only revives refs that it advertises",
  );
  assert.equal(registry.forTarget("page-target").get("21"), undefined);
  assert.equal(registry.forTarget("page-target").get("23").backendNodeId, 42);
});

test("partial snapshots merge refs without invalidating omitted targets", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 21, backendNodeId: 21, role: "button", name: "First" },
    { refId: 22, backendNodeId: 22, role: "button", name: "Second" },
  ]);

  registry.merge("page-target", [
    { refId: 21, backendNodeId: 42, role: "button", name: "Updated" },
  ]);

  assert.equal(registry.forTarget("page-target").get("21").backendNodeId, 21);
  assert.equal(registry.forTarget("page-target").get("23").backendNodeId, 42);
  assert.equal(registry.forTarget("page-target").get("22").backendNodeId, 22);
  assert.equal(registry.isInvalidated("page-target", "22"), false);
});

test("partial snapshots revive only the invalidated refs they advertise", () => {
  const registry = new PageRefRegistry();
  registry.replace("page-target", [
    { refId: 21, backendNodeId: 21, role: "button", name: "First" },
    { refId: 22, backendNodeId: 22, role: "button", name: "Second" },
  ]);
  registry.invalidate("page-target");

  registry.merge("page-target", [
    { refId: 99, backendNodeId: 21, role: "button", name: "Updated" },
  ]);

  assert.equal(registry.forTarget("page-target").get("21").backendNodeId, 21);
  assert.equal(registry.isInvalidated("page-target", "21"), false);
  assert.equal(registry.forTarget("page-target").get("22"), undefined);
  assert.equal(registry.isInvalidated("page-target", "22"), true);
});

test("stale ref tombstones stay bounded for long-lived pages", () => {
  const registry = new PageRefRegistry();
  registry.replace(
    "page-target",
    Array.from({ length: 10_001 }, (_, index) => ({
      refId: index + 1,
      backendNodeId: index + 1,
      role: "button",
      name: `Action ${index + 1}`,
    })),
  );

  registry.invalidate("page-target");

  assert.equal(registry.isInvalidated("page-target", "1"), false);
  assert.equal(registry.isInvalidated("page-target", "10001"), true);
});

test("invalidateBackends marks only the removed backend nodes stale", () => {
  const registry = new PageRefRegistry();
  registry.merge("page", [
    { backendNodeId: 11, frameProvenance: "page" },
    { backendNodeId: 12, frameProvenance: "page" },
  ]);
  registry.invalidateBackends("page", [12]);
  assert.equal(registry.isInvalidated("page", "11"), false);
  assert.equal(registry.isInvalidated("page", "12"), true);
  assert.equal(registry.forTarget("page").get("12"), undefined);
});

test("fingerprints survive registration, export and restore", () => {
  const fingerprint = {
    role: "button",
    normalizedName: "save",
    landmarkPath: ["main"],
    id: "save",
    index: 0,
    uniqueAtCapture: true,
    frameId: "frame-1",
    name: "Save",
  };
  const registry = new PageRefRegistry();
  registry.replace("page", [
    {
      refId: 1,
      backendNodeId: 42,
      frameId: "frame-1",
      frameProvenance: "frame",
      documentId: "doc-1",
      role: "button",
      name: "Save",
      fingerprint,
    },
  ]);
  assert.deepEqual(registry.getRef("page", "1").fingerprint, fingerprint);

  const restored = new PageRefRegistry();
  restored.restore("page", registry.exportState("page"));
  assert.deepEqual(restored.getRef("page", "1").fingerprint, fingerprint);

  // A merge without a fingerprint keeps the stored one for the same document.
  restored.merge("page", [
    {
      refId: 1,
      backendNodeId: 42,
      frameId: "frame-1",
      frameProvenance: "frame",
      documentId: "doc-1",
      role: "button",
      name: "Save",
    },
  ]);
  assert.deepEqual(restored.getRef("page", "1").fingerprint, fingerprint);
});

test("persisted refs reject malformed fingerprints", () => {
  const base = {
    refId: "1",
    backendNodeId: 42,
    active: true,
  };
  for (const fingerprint of [
    null,
    "fingerprint",
    { role: "button", normalizedName: "x" },
    {
      role: "button",
      normalizedName: "x",
      landmarkPath: "main",
      index: 0,
      uniqueAtCapture: true,
    },
  ])
    assert.throws(
      () =>
        validatePageRefState({
          nextRef: 2,
          refs: [{ ...base, fingerprint }],
        }),
      /Invalid persisted Page refs/,
    );
});

test("monotonic snapshotEpoch and normalized origin stamp refs without altering RefMap.get shape", () => {
  const registry = new PageRefRegistry();
  assert.equal(registry.currentEpoch("page"), 0);

  const refs1 = registry.replace("page", [
    {
      refId: 11,
      backendNodeId: 101,
      role: "button",
      name: "Submit",
      frameId: "main",
      frameProvenance: "page",
      origin: "HTTPS://Example.COM:443/checkout",
    },
  ]);
  assert.equal(registry.currentEpoch("page"), 1);
  assert.deepEqual(refs1.get("11"), {
    backendNodeId: 101,
    role: "button",
    name: "Submit",
    nth: undefined,
    frameId: "main",
    frameProvenance: "page",
  });
  assert.deepEqual(registry.getRefMeta("page", "11"), {
    refId: "11",
    snapshotEpoch: 1,
    origin: "https://example.com",
    active: true,
  });

  registry.merge("page", [
    {
      refId: 12,
      backendNodeId: 102,
      role: "link",
      name: "Help",
      frameId: "main",
      frameProvenance: "page",
      origin: "http://LocalHost:8080/docs",
    },
  ]);
  assert.equal(registry.currentEpoch("page"), 2);
  assert.equal(registry.getRefMeta("page", "11").snapshotEpoch, 1);
  assert.equal(registry.getRefMeta("page", "12").snapshotEpoch, 2);
  assert.equal(
    registry.getRefMeta("page", "12").origin,
    "http://localhost:8080",
  );

  registry.replace("page", [
    {
      refId: 11,
      backendNodeId: 101,
      role: "button",
      name: "Submit",
      frameId: "main",
      frameProvenance: "page",
      origin: "https://example.com",
    },
  ]);
  assert.equal(registry.currentEpoch("page"), 3);
  assert.equal(registry.getRefMeta("page", "11").snapshotEpoch, 3);
  assert.equal(registry.getRefMeta("page", "12").active, false);

  const restored = new PageRefRegistry();
  restored.restore("page", registry.exportState("page"));
  assert.equal(restored.currentEpoch("page"), 3);
  assert.equal(restored.getRefMeta("page", "11").origin, "https://example.com");
  assert.equal(restored.getRefMeta("page", "999"), null);
});

test("validatePageRefState preserves legacy states and rejects invalid epoch or origin", () => {
  const legacy = validatePageRefState({
    nextRef: 2,
    refs: [{ refId: "1", backendNodeId: 42, active: true }],
  });
  assert.equal(legacy.snapshotEpoch, undefined);

  const validEpochState = validatePageRefState({
    nextRef: 2,
    snapshotEpoch: 4,
    refs: [
      {
        refId: "1",
        backendNodeId: 42,
        active: false,
        snapshotEpoch: 4,
        origin: "https://example.com",
        staleReason: "origin_changed",
      },
    ],
  });
  assert.equal(validEpochState.snapshotEpoch, 4);
  assert.equal(validEpochState.refs[0].staleReason, "origin_changed");

  for (const invalid of [
    { nextRef: 2, snapshotEpoch: -1, refs: [] },
    { nextRef: 2, snapshotEpoch: 1.5, refs: [] },
    { nextRef: 2, snapshotEpoch: "1", refs: [] },
    {
      nextRef: 2,
      refs: [
        { refId: "1", backendNodeId: 42, active: true, snapshotEpoch: -1 },
      ],
    },
    {
      nextRef: 2,
      refs: [
        { refId: "1", backendNodeId: 42, active: true, snapshotEpoch: 1.2 },
      ],
    },
    {
      nextRef: 2,
      refs: [{ refId: "1", backendNodeId: 42, active: true, origin: 123 }],
    },
    {
      nextRef: 2,
      refs: [
        {
          refId: "1",
          backendNodeId: 42,
          active: false,
          staleReason: "navigated",
        },
      ],
    },
  ]) {
    assert.throws(
      () => validatePageRefState(invalid),
      /Invalid persisted Page refs/,
    );
  }
});

test("normalizeRefOrigin canonicalizes http/https and rejects opaque origins", () => {
  assert.equal(
    normalizeRefOrigin("HTTPS://Sub.Example.COM:443/path?a=1"),
    "https://sub.example.com",
  );
  assert.equal(
    normalizeRefOrigin("http://Example.COM:80/login"),
    "http://example.com",
  );
  assert.equal(
    normalizeRefOrigin("https://Example.COM:8443/api"),
    "https://example.com:8443",
  );
  assert.equal(normalizeRefOrigin("about:blank"), undefined);
  assert.equal(normalizeRefOrigin("null"), undefined);
  assert.equal(normalizeRefOrigin("data:text/html,hi"), undefined);
  assert.equal(normalizeRefOrigin("   "), undefined);
  assert.equal(normalizeRefOrigin(undefined), undefined);
});

test("invalidateChangedOrigins isolates frames and preserves same-origin refs", () => {
  const registry = new PageRefRegistry();
  registry.replace("page", [
    {
      refId: 1,
      backendNodeId: 11,
      role: "button",
      name: "Main",
      frameProvenance: "page",
      origin: "https://App.Example.com/home",
    },
    {
      refId: 2,
      backendNodeId: 22,
      role: "button",
      name: "Widget",
      frameId: "iframe-1",
      frameProvenance: "frame",
      origin: "https://widget.example.com",
    },
    {
      refId: 3,
      backendNodeId: 33,
      role: "button",
      name: "Legacy",
      frameProvenance: "page",
    },
  ]);

  assert.equal(
    registry.invalidateChangedOrigins(
      "page",
      new Map([
        ["", "https://app.example.com:443"],
        ["iframe-1", "https://widget.example.com"],
      ]),
    ),
    false,
  );
  assert.equal(registry.forTarget("page").get("1").backendNodeId, 11);
  assert.equal(registry.forTarget("page").get("2").backendNodeId, 22);

  assert.equal(
    registry.invalidateChangedOrigins(
      "page",
      new Map([
        ["", "https://app.example.com"],
        ["iframe-1", "https://evil.example.net"],
      ]),
    ),
    true,
  );
  assert.equal(registry.getRefMeta("page", "1").active, true);
  assert.equal(registry.getRefMeta("page", "2").active, false);
  assert.equal(registry.getRefMeta("page", "2").staleReason, "origin_changed");
  assert.equal(registry.forTarget("page").get("2"), undefined);
  assert.equal(registry.getRefMeta("page", "3").active, true);
});

test("parseEpochRef accepts epoch-qualified and legacy refs while rejecting malformed forms", () => {
  assert.deepEqual(parseEpochRef("@e3:21"), { refId: "21", expectedEpoch: 3 });
  assert.deepEqual(parseEpochRef("e3:21"), { refId: "21", expectedEpoch: 3 });
  assert.deepEqual(parseEpochRef(" @e12:901 "), {
    refId: "901",
    expectedEpoch: 12,
  });
  assert.deepEqual(parseEpochRef("@21"), { refId: "21" });
  assert.deepEqual(parseEpochRef("ref=21"), { refId: "21" });
  assert.deepEqual(parseEpochRef("21"), { refId: "21" });

  for (const bad of [
    "e0:21",
    "@e0:21",
    "@e-1:21",
    "@e3:0",
    "[ref=21]",
    "@e3:",
    "e:21",
    "ref=e3:21",
    "0",
    "",
    "button",
  ]) {
    assert.equal(parseEpochRef(bad), null);
  }
});

test("verifyRefEpochAndOrigin enforces missing, inactive, epoch_mismatch, and origin_changed", () => {
  assert.deepEqual(verifyRefEpochAndOrigin(null, { currentEpoch: 1 }), {
    ok: false,
    reason: "missing",
  });

  const registry = new PageRefRegistry();
  registry.replace("page", [
    {
      refId: 21,
      backendNodeId: 21,
      role: "button",
      name: "Pay",
      origin: "https://bank.example.com",
    },
  ]);
  // Partial merge creates epoch 2 for another ref while ref 21 stays at epoch 1.
  registry.merge("page", [
    {
      refId: 22,
      backendNodeId: 22,
      role: "button",
      name: "Help",
      origin: "https://bank.example.com",
    },
  ]);

  const meta21 = registry.getRefMeta("page", "21");
  assert.deepEqual(
    verifyRefEpochAndOrigin(meta21, {
      currentEpoch: registry.currentEpoch("page"),
      currentOrigin: "https://BANK.example.com:443",
      expectedEpoch: 1,
    }),
    { ok: true },
  );
  assert.deepEqual(
    verifyRefEpochAndOrigin(meta21, {
      currentEpoch: registry.currentEpoch("page"),
      currentOrigin: "https://bank.example.com",
      expectedEpoch: 2,
    }),
    { ok: false, reason: "epoch_mismatch" },
  );
  assert.deepEqual(
    verifyRefEpochAndOrigin(meta21, {
      currentEpoch: registry.currentEpoch("page"),
      currentOrigin: "https://phish.example.com",
      expectedEpoch: 1,
    }),
    { ok: false, reason: "origin_changed" },
  );

  // Legacy ref without snapshotEpoch uses currentEpoch when expectedEpoch is supplied.
  assert.deepEqual(
    verifyRefEpochAndOrigin(
      { refId: "5", active: true },
      { currentEpoch: 2, expectedEpoch: 1 },
    ),
    { ok: false, reason: "epoch_mismatch" },
  );

  registry.invalidate("page");
  assert.deepEqual(
    verifyRefEpochAndOrigin(registry.getRefMeta("page", "21"), {
      currentEpoch: registry.currentEpoch("page"),
      currentOrigin: "https://bank.example.com",
    }),
    { ok: false, reason: "inactive" },
  );

  registry.replace("page", [
    {
      refId: 30,
      backendNodeId: 30,
      role: "button",
      name: "Continue",
      origin: "https://app.example.com",
    },
  ]);
  registry.invalidateChangedOrigins(
    "page",
    new Map([["", "https://other.example.com"]]),
  );
  assert.deepEqual(
    verifyRefEpochAndOrigin(registry.getRefMeta("page", "30"), {
      currentEpoch: registry.currentEpoch("page"),
    }),
    { ok: false, reason: "origin_changed" },
  );
});

test("matchHealCandidates never heals across origins and allows same-origin healing", () => {
  const fp = {
    role: "button",
    normalizedName: "pay now",
    landmarkPath: ["main"],
    index: 0,
    uniqueAtCapture: true,
  };
  const target = {
    role: "button",
    name: "Pay now",
    origin: "https://pay.example.com",
    fingerprint: fp,
  };

  assert.deepEqual(
    matchHealCandidates(target, [
      {
        role: "button",
        name: "Pay now",
        backendNodeId: 91,
        refId: 9,
        frameProvenance: "page",
        origin: "https://evil.example.net",
        fingerprint: fp,
      },
    ]),
    { kind: "none", reason: "origin_changed" },
  );

  // Legacy role+name fallback without fingerprints also refuses cross-origin heal.
  assert.deepEqual(
    matchHealCandidates(
      { role: "button", name: "Pay now", origin: "https://pay.example.com" },
      [
        {
          role: "button",
          name: "Pay now",
          backendNodeId: 91,
          refId: 9,
          frameProvenance: "page",
          origin: "https://evil.example.net",
        },
      ],
    ),
    { kind: "none", reason: "origin_changed" },
  );

  const sameOrigin = matchHealCandidates(target, [
    {
      role: "button",
      name: "Pay now",
      backendNodeId: 91,
      refId: 9,
      frameProvenance: "page",
      origin: "https://evil.example.net",
      fingerprint: fp,
    },
    {
      role: "button",
      name: "Pay now",
      backendNodeId: 92,
      refId: 10,
      frameProvenance: "page",
      origin: "HTTPS://PAY.example.com:443",
      fingerprint: fp,
    },
  ]);
  assert.equal(sameOrigin.kind, "unique");
  assert.equal(sameOrigin.match.backendNodeId, 92);
});
