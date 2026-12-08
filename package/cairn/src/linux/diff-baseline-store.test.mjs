import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DIFF_BASELINE_SCHEMA_VERSION,
  DiffBaselineStore,
  MAX_DIFF_BASELINE_BYTES,
  MAX_DIFF_BASELINE_ENTRIES,
} from "../../dist/src/linux/diff-baseline-store.js";
import { LinuxHost } from "../../dist/src/linux/host.js";

async function tempDir() {
  return mkdtemp(join(tmpdir(), "diff-baseline-store-"));
}

function makeBaseline(seq = 1, documentKey = "frame:loader-1", extra = {}) {
  return {
    seq,
    snapshotId: `snap-${seq}`,
    optionsKey: "full|full_page|0|false|true|prune2",
    documentKey,
    spaEpoch: 0,
    truncated: false,
    nodes: [
      {
        key: `b:${documentKey}||1`,
        backendNodeId: 1,
        role: "RootWebArea",
        name: "Demo",
        fields: {},
        order: 0,
      },
      {
        key: `b:${documentKey}|F1|2`,
        backendNodeId: 2,
        frameId: "F1",
        role: "button",
        name: "Submit",
        fields: {},
        order: 1,
      },
    ],
    ...extra,
  };
}

function makeHostFixture(stateDir, options = {}) {
  const targets = options.targets ?? [
    {
      targetId: "tab-1",
      browserContextId: "ctx-1",
      type: "page",
      url: "https://example.test/",
    },
  ];
  let axTrees = options.axTrees ?? {
    "tab-1": [
      {
        nodeId: "r",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        name: { value: "Demo" },
        childIds: [...Array.from({ length: 12 }, (_, i) => `b-${i}`), "pw"],
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        nodeId: `b-${i}`,
        backendDOMNodeId: i + 2,
        role: { value: "button" },
        name: { value: `Action ${i}` },
        childIds: [],
      })),
      {
        nodeId: "pw",
        backendDOMNodeId: 99,
        role: { value: "textbox" },
        name: { value: "Password" },
        value: { value: "super-secret-hunter2" },
        properties: [{ name: "protected", value: { value: true } }],
        childIds: [],
      },
    ],
  };
  const loaderId = options.loaderId ?? "loader-1";
  let sequence = 10;
  const chrome = {
    headless: true,
    bridge: {
      async call(method, params = {}) {
        if (method === "Target.createBrowserContext")
          return { browserContextId: `ctx-${++sequence}` };
        if (method === "Target.createTarget") {
          const target = {
            targetId: options.fixedTargetId ?? `tab-${++sequence}`,
            browserContextId: params.browserContextId,
            type: "page",
          };
          targets.push(target);
          return { targetId: target.targetId };
        }
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget")
          return { sessionId: `session-${params.targetId}-${++sequence}` };
        if (method === "Target.closeTarget") {
          const idx = targets.findIndex((t) => t.targetId === params.targetId);
          if (idx >= 0) targets.splice(idx, 1);
          return { success: true };
        }
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "main-frame", loaderId } } };
        if (method === "Accessibility.getFullAXTree")
          return { nodes: axTrees["tab-1"] ?? [] };
        return {};
      },
    },
  };
  const host = new LinuxHost(chrome, stateDir, options.hostOptions);
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);
  const call = (method, spaceId = null, args = []) =>
    host.enqueue(client, { method, spaceId, args });
  return {
    host,
    chrome,
    call,
    targets,
    setAxTree(nodes) {
      axTrees["tab-1"] = nodes;
    },
  };
}

test("DiffBaselineStore writes atomically with 0600 permissions and round-trips", async () => {
  const dir = await tempDir();
  try {
    let clock = 1_000_000;
    const store = new DiffBaselineStore(dir, { now: () => clock });
    const entries = new Map([
      [
        "tab-1\u0000k",
        {
          baseline: makeBaseline(3, "doc:1"),
          lastUsedAt: clock,
          hostGeneration: 2,
        },
      ],
    ]);
    store.schedule(entries);
    await store.flush();

    const filePath = join(dir, "diff-baselines.json");
    const info = await stat(filePath);
    assert.equal(info.mode & 0o777, 0o600);

    const raw = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(raw.schemaVersion, DIFF_BASELINE_SCHEMA_VERSION);
    assert.equal(raw.entries["tab-1\u0000k"].hostGeneration, 2);

    const restarted = new DiffBaselineStore(dir, { now: () => clock + 5000 });
    const loaded = await restarted.load();
    assert.equal(loaded.size, 1);
    const entry = loaded.get("tab-1\u0000k");
    assert.equal(entry.baseline.seq, 3);
    assert.equal(entry.baseline.nodes[1].frameId, "F1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DiffBaselineStore rejects symlinks, UID mismatch, oversized, and corrupt files via quarantine", async () => {
  const dir = await tempDir();
  const outside = await tempDir();
  try {
    const filePath = join(dir, "diff-baselines.json");
    const quarantinePath = join(dir, "diff-baselines.json.quarantine");

    // 1. Symlink rejection
    const outsideFile = join(outside, "baselines.json");
    await writeFile(
      outsideFile,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: Date.now(),
        entries: {
          "t\u0000k": { baseline: makeBaseline(), lastUsedAt: Date.now() },
        },
      }),
      { mode: 0o600 },
    );
    await symlink(outsideFile, filePath);
    const store = new DiffBaselineStore(dir);
    assert.equal((await store.load()).size, 0);
    assert.ok(await stat(quarantinePath).catch(() => false));
    await rm(quarantinePath, { force: true });

    // 2. UID mismatch rejection
    await writeFile(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: Date.now(),
        entries: {
          "t\u0000k": { baseline: makeBaseline(), lastUsedAt: Date.now() },
        },
      }),
      { mode: 0o600 },
    );
    const wrongUidStore = new DiffBaselineStore(dir, {
      expectedUid: (process.getuid?.() ?? 0) + 1,
    });
    assert.equal((await wrongUidStore.load()).size, 0);
    assert.ok(await stat(quarantinePath).catch(() => false));
    await rm(quarantinePath, { force: true });

    // 3. Oversized file (> MAX_DIFF_BASELINE_BYTES) quarantined
    await writeFile(filePath, "x".repeat(MAX_DIFF_BASELINE_BYTES + 1), {
      mode: 0o600,
    });
    assert.equal((await store.load()).size, 0);
    assert.ok(await stat(quarantinePath).catch(() => false));
    await rm(quarantinePath, { force: true });

    // 4. Corrupt JSON and unsupported schemaVersion quarantined
    await writeFile(filePath, "{broken-json", { mode: 0o600 });
    assert.equal((await store.load()).size, 0);
    assert.ok(await stat(quarantinePath).catch(() => false));
    await rm(quarantinePath, { force: true });

    await writeFile(
      filePath,
      JSON.stringify({ schemaVersion: 99, savedAt: Date.now(), entries: {} }),
      { mode: 0o600 },
    );
    assert.equal((await store.load()).size, 0);
    assert.ok(await stat(quarantinePath).catch(() => false));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("DiffBaselineStore enforces TTL expiry, LRU eviction at >64 entries, and byte size cap", async () => {
  const dir = await tempDir();
  try {
    let clock = 10_000_000;
    const store = new DiffBaselineStore(dir, { now: () => clock });
    const many = new Map();
    for (let i = 0; i < 70; i++) {
      many.set(`tab-${i}\u0000k`, {
        baseline: makeBaseline(i + 1, `doc:${i}`),
        lastUsedAt: clock + i * 100,
      });
    }
    store.schedule(many);
    await store.flush();

    const loaded = await store.load();
    assert.equal(loaded.size, MAX_DIFF_BASELINE_ENTRIES);
    for (let i = 0; i < 6; i++)
      assert.equal(loaded.has(`tab-${i}\u0000k`), false);
    for (let i = 6; i < 70; i++)
      assert.equal(loaded.has(`tab-${i}\u0000k`), true);

    // TTL expiry drops stale entries cleanly.
    const expired = await store.load({
      now: clock + 24 * 60 * 60 * 1000 + 7000,
    });
    assert.equal(expired.size, 0);

    // Byte size cap drops oldest entries on write so disk file stays <= maxBytes.
    const capped = new DiffBaselineStore(dir, {
      now: () => clock,
      maxBytes: 1200,
    });
    const largeEntries = new Map();
    for (let i = 0; i < 10; i++) {
      largeEntries.set(`cap-${i}\u0000k`, {
        baseline: makeBaseline(i + 1, `doc:${i}`),
        lastUsedAt: clock + i * 10,
      });
    }
    capped.schedule(largeEntries);
    await capped.flush();
    const info = await stat(join(dir, "diff-baselines.json"));
    assert.ok(info.size <= 1200);
    const capLoaded = await capped.load();
    assert.ok(capLoaded.size > 0 && capLoaded.size < 10);
    assert.equal(capLoaded.has("cap-9\u0000k"), true);
    assert.equal(capLoaded.has("cap-0\u0000k"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CAIRN_PERSIST_DIFF_BASELINES=0 disables disk reads and writes", async () => {
  const dir = await tempDir();
  const prev = process.env.CAIRN_PERSIST_DIFF_BASELINES;
  try {
    process.env.CAIRN_PERSIST_DIFF_BASELINES = "0";
    const store = new DiffBaselineStore(dir);
    store.schedule(
      new Map([
        ["tab-1\u0000k", { baseline: makeBaseline(), lastUsedAt: Date.now() }],
      ]),
    );
    await store.flush();
    assert.equal(
      await stat(join(dir, "diff-baselines.json")).catch(() => false),
      false,
    );

    // Even if a file already exists, kill-switch prevents reading it.
    await writeFile(
      join(dir, "diff-baselines.json"),
      JSON.stringify({
        schemaVersion: 1,
        savedAt: Date.now(),
        entries: {
          "tab-1\u0000k": { baseline: makeBaseline(), lastUsedAt: Date.now() },
        },
      }),
      { mode: 0o600 },
    );
    assert.equal((await store.load()).size, 0);
  } finally {
    if (prev === undefined) delete process.env.CAIRN_PERSIST_DIFF_BASELINES;
    else process.env.CAIRN_PERSIST_DIFF_BASELINES = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test("LinuxHost persists diff baselines across simulated host restart, masks secrets, and cleans up on tab close", async () => {
  const dir = await tempDir();
  const hosts = [];
  try {
    // 1. Host 1 takes initial diff snapshot and flushes on shutdown.
    const host1 = makeHostFixture(dir, { fixedTargetId: "tab-1" });
    hosts.push(host1.host);
    const space1 = await host1.call("createTaskSpace", null, ["s1"]);
    const first = await host1.call("snapshot", space1.id, [
      { mode: "full", diff: true },
    ]);
    assert.equal(first.diff.fullFallback, true);
    assert.equal(first.diff.reason, "first");
    await host1.host.close();

    // Verify sensitive password value stayed masked on disk.
    const persistedRaw = await readFile(
      join(dir, "diff-baselines.json"),
      "utf8",
    );
    assert.equal(persistedRaw.includes("super-secret-hunter2"), false);
    assert.match(persistedRaw, /"value":"\*\*\*"/);

    // 2. Host 2 restarts against the same stateDir and gets an incremental diff!
    const host2 = makeHostFixture(dir, { fixedTargetId: "tab-1" });
    hosts.push(host2.host);
    const space2 = await host2.call("createTaskSpace", null, ["s2"]);
    const mutatedTree = JSON.parse(JSON.stringify(first));
    void mutatedTree;
    host2.setAxTree([
      {
        nodeId: "r",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        name: { value: "Demo" },
        childIds: [...Array.from({ length: 12 }, (_, i) => `b-${i}`), "pw"],
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        nodeId: `b-${i}`,
        backendDOMNodeId: i + 2,
        role: { value: "button" },
        name: { value: i === 0 ? "Action 0 Updated" : `Action ${i}` },
        childIds: [],
      })),
      {
        nodeId: "pw",
        backendDOMNodeId: 99,
        role: { value: "textbox" },
        name: { value: "Password" },
        value: { value: "super-secret-hunter2" },
        properties: [{ name: "protected", value: { value: true } }],
        childIds: [],
      },
    ]);
    const second = await host2.call("snapshot", space2.id, [
      { mode: "full", diff: true },
    ]);
    assert.equal(second.diff.fullFallback, false);
    assert.equal(second.diff.base.seq, 1);
    assert.equal(second.diff.changed.length, 1);
    assert.equal(second.diff.changed[0].name, "Action 0 Updated");

    // 3. Closing the tab deletes its persisted baseline; Host 3 falls back to "first".
    await host2.call("cdp", space2.id, [
      { method: "Target.closeTarget", params: { targetId: "tab-1" } },
    ]);
    await host2.host.close();
    const afterCloseRaw = JSON.parse(
      await readFile(join(dir, "diff-baselines.json"), "utf8"),
    );
    assert.equal(Object.keys(afterCloseRaw.entries).length, 0);

    const host3 = makeHostFixture(dir, { fixedTargetId: "tab-1" });
    hosts.push(host3.host);
    const space3 = await host3.call("createTaskSpace", null, ["s3"]);
    const afterClose = await host3.call("snapshot", space3.id, [
      { mode: "full", diff: true },
    ]);
    assert.equal(afterClose.diff.fullFallback, true);
    assert.equal(afterClose.diff.reason, "first");

    // 4. Document mismatch across restart fails closed to "navigation".
    await host3.host.close();
    const host4 = makeHostFixture(dir, {
      fixedTargetId: "tab-1",
      loaderId: "loader-2",
    });
    hosts.push(host4.host);
    const space4 = await host4.call("createTaskSpace", null, ["s4"]);
    const navigated = await host4.call("snapshot", space4.id, [
      { mode: "full", diff: true },
    ]);
    assert.equal(navigated.diff.fullFallback, true);
    assert.equal(navigated.diff.reason, "navigation");
  } finally {
    await Promise.allSettled(hosts.map((host) => host.close()));
    await rm(dir, { recursive: true, force: true });
  }
});
