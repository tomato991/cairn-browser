import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { smartFill } from "../../dist/src/agent-os/intent-act.js";
import { formatToolError } from "../../dist/src/mcp/server.js";
import {
  decideAction,
  escalateForTaint,
} from "../../dist/src/security/action-policy.js";
import { McpRuntime, creationOptions } from "../../dist/src/mcp/runtime.js";
import {
  TOOLS,
  assertSafeToolSurface,
  selectTools,
} from "../../dist/src/mcp/tools.js";

const previousStateDir = process.env.EGO_BROWSER_STATE_DIR;
const mcpTestStateDir = await mkdtemp(
  join(tmpdir(), "cairn-mcp-runtime-test-"),
);
process.env.EGO_BROWSER_STATE_DIR = mcpTestStateDir;

test.after(async () => {
  if (previousStateDir === undefined) {
    delete process.env.EGO_BROWSER_STATE_DIR;
  } else {
    process.env.EGO_BROWSER_STATE_DIR = previousStateDir;
  }
  await rm(mcpTestStateDir, { recursive: true, force: true });
});

async function withMockEgo(ego, run) {
  const previous = globalThis.ego;
  globalThis.ego = ego;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
}

function fakePage(calls) {
  return {
    async exportStorageState(options) {
      calls.push(["export", options]);
      return {
        bundleId: "bundle-1",
        origins: 2,
        keys: 3,
        bytes: 4096,
        sha256: "abc",
        cookies: 4,
      };
    },
    async importStorageState(bundleId, options) {
      calls.push(["import", bundleId, options]);
      return {
        origins: 1,
        cookies: 2,
        keys: 3,
        skipped: ["https://skipped.test"],
      };
    },
    async click(target, options) {
      calls.push(["click", target, options]);
      return { diff: { added: [{ role: "alert", name: "Invalid" }] } };
    },
    async type(target, text, options) {
      calls.push(["type", target, text, options]);
      return {};
    },
    async batch(actions, options) {
      calls.push(["batch", actions, options]);
      return {
        total: actions.length,
        completed: actions.length,
        results: actions.map(() => ({})),
      };
    },
    async snapshot(options) {
      calls.push(["snapshot", options]);
      return "snapshot:text";
    },
  };
}

function runtimeWithPage() {
  const calls = [];
  const page = fakePage(calls);
  const task = {
    spaceId: 1,
    name: "alpha",
    page(label) {
      assert.equal(label, "p1");
      return page;
    },
    pages: async () => [{ label: "p1" }],
  };
  const runtime = new McpRuntime({});
  runtime.ready = true;
  runtime.space = task;
  runtime.pageLabel = "p1";
  return { runtime, calls };
}

test("auth_state export routes through the Page with origins", async () => {
  const { runtime, calls } = runtimeWithPage();
  const result = await runtime.call(
    "auth_state",
    { action: "export", origins: ["https://a.test"] },
    {},
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.text), {
    bundleId: "bundle-1",
    origins: 2,
    keys: 3,
    bytes: 4096,
  });
  assert.deepEqual(calls, [["export", { origins: ["https://a.test"] }]]);
});

test("auth_state import validates bundleId and forwards options", async () => {
  const { runtime, calls } = runtimeWithPage();
  const result = await runtime.call(
    "auth_state",
    {
      action: "import",
      bundleId: "bundle-1",
      origins: ["https://a.test"],
      merge: true,
    },
    {},
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.text), {
    origins: 1,
    cookies: 2,
    keys: 3,
    skipped: ["https://skipped.test"],
  });
  assert.deepEqual(calls, [
    ["import", "bundle-1", { origins: ["https://a.test"], merge: true }],
  ]);

  const missing = await runtime.call("auth_state", { action: "import" }, {});
  assert.equal(missing.isError, true);
  assert.match(missing.text, /^\[EGO_INVALID_ARGUMENT\].*bundleId/);
  assert.equal(calls.length, 1);
});

test("auth_state rejects unknown actions without touching the Page", async () => {
  const { runtime, calls } = runtimeWithPage();
  const result = await runtime.call("auth_state", { action: "wipe" }, {});
  assert.equal(result.isError, true);
  assert.match(result.text, /^\[EGO_INVALID_ARGUMENT\]/);
  assert.deepEqual(calls, []);
});

test("profile actions report EGO_UNSUPPORTED instead of opening a window", async () => {
  const { runtime, calls } = runtimeWithPage();
  const previous = globalThis.ego;
  globalThis.ego = {};
  try {
    for (const [action, args] of [
      ["profile_create", { name: "work" }],
      ["profile_delete", { profileId: "work" }],
      ["profile_list", {}],
    ]) {
      const result = await runtime.browser({ action, ...args });
      assert.equal(result.isError, true, action);
      assert.match(result.text, /^\[EGO_UNSUPPORTED\]/, action);
      assert.match(result.text, /hint:/, action);
      assert.doesNotMatch(result.text, /headless/, action);
    }
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
  assert.deepEqual(calls, []);
});

test("profile_list maps listProfiles results when the host supports it", async () => {
  const { runtime } = runtimeWithPage();
  const previous = globalThis.ego;
  globalThis.ego = {
    listProfiles: async () => ({
      profiles: [{ id: "Default", name: "Default", inUse: true, running: 1 }],
    }),
  };
  try {
    const result = await runtime.browser({ action: "profile_list" });
    assert.deepEqual(JSON.parse(result.text), [
      { id: "Default", name: "Default", inUse: true, running: true },
    ]);
  } finally {
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  }
});

test("unknown browser, task_space and tabs actions fail instead of guessing", async () => {
  const { runtime } = runtimeWithPage();
  const browser = await runtime.browser({ action: "spawn" });
  assert.equal(browser.isError, true);
  assert.match(browser.text, /^\[EGO_INVALID_ARGUMENT\].*browser/);
  const space = await runtime.taskSpace({ action: "spawn" });
  assert.equal(space.isError, true);
  assert.match(space.text, /^\[EGO_INVALID_ARGUMENT\].*task_space/);
  const tabs = await runtime.tabs({ action: "spawn" });
  assert.equal(tabs.isError, true);
  assert.match(tabs.text, /^\[EGO_INVALID_ARGUMENT\].*tabs/);
});

test("task_space use forwards isolation, cookieBundleId, quota and profileId", async () => {
  const { runtime } = runtimeWithPage();
  let captured;
  runtime.useSpace = async (locator, options) => {
    captured = { locator, options };
    return { spaceId: 2, name: "beta" };
  };
  const result = await runtime.taskSpace({
    action: "use",
    name: "beta",
    profileId: "work",
    isolation: "ephemeral",
    cookieBundleId: "bundle-1",
    quota: { maxTabs: 2, maxMemoryBytes: 1024 },
  });
  assert.deepEqual(captured, {
    locator: "beta",
    options: {
      profileId: "work",
      isolation: "ephemeral",
      cookieBundleId: "bundle-1",
      bundleId: "bundle-1",
      quota: { tabs: 2, memoryBytes: 1024 },
    },
  });
  assert.deepEqual(JSON.parse(result.text), {
    space: { id: 2, name: "beta" },
    page: "p1",
  });
});

test("creationOptions normalizes isolation, cookieBundleId -> bundleId/cookieBundleId, and quota keys", () => {
  for (const tier of ["shared", "ephemeral", "profile"]) {
    assert.deepEqual(creationOptions({ isolation: tier }), {
      isolation: tier,
    });
  }
  assert.deepEqual(creationOptions({ isolation: "bogus" }), {});

  assert.deepEqual(
    creationOptions({
      cookieBundleId: "bundle-abc",
      quota: {
        maxTabs: 4,
        maxMemoryBytes: 512_000,
        maxDownloadBytes: 1_048_576,
        maxDurationMs: 120_000,
      },
    }),
    {
      cookieBundleId: "bundle-abc",
      bundleId: "bundle-abc",
      quota: {
        tabs: 4,
        memoryBytes: 512_000,
        downloadBytes: 1_048_576,
        taskMs: 120_000,
      },
    },
  );

  // Preserves canonical quota keys and ignores 0 / negative / non-finite / unknown values
  assert.deepEqual(
    creationOptions({
      quota: {
        tabs: 3,
        memoryBytes: 2048,
        downloadBytes: 4096,
        taskMs: 30_000,
        idleMs: 10_000,
      },
    }),
    {
      quota: {
        tabs: 3,
        memoryBytes: 2048,
        downloadBytes: 4096,
        taskMs: 30_000,
        idleMs: 10_000,
      },
    },
  );
  assert.deepEqual(
    creationOptions({
      cookieBundleId: "   ",
      quota: {
        maxTabs: 2,
        maxMemoryBytes: 0,
        maxDownloadBytes: -1,
        maxDurationMs: Number.NaN,
        unknownKey: 99,
      },
    }),
    { quota: { tabs: 2 } },
  );
  assert.deepEqual(creationOptions({ quota: { maxMemoryBytes: 0 } }), {});
});

test("creationOptions ignores empty and malformed values", () => {
  assert.deepEqual(creationOptions({}), {});
  assert.deepEqual(
    creationOptions({
      profileId: "",
      isolation: 0,
      cookieBundleId: null,
      quota: ["not", "an", "object"],
    }),
    {},
  );
});

test("task_space use with isolation profile, cookieBundleId, and quota flows end-to-end to host", async () => {
  const egoCalls = [];
  await withMockEgo(
    {
      async listTaskSpaces() {
        egoCalls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async createTaskSpace(name, profileId, extra) {
        egoCalls.push(["createTaskSpace", name, profileId, extra]);
        return {
          id: 42,
          taskId: name,
          name,
          ownership: "agent",
          profileId: profileId ?? "Default",
        };
      },
      async useTaskSpace(id) {
        egoCalls.push(["useTaskSpace", id]);
        return id;
      },
      async listTabs() {
        egoCalls.push(["listTabs"]);
        return {
          tabs: [{ targetId: "tab-1", url: "about:blank", title: "" }],
        };
      },
    },
    async () => {
      const runtime = new McpRuntime({});
      runtime.ready = true;

      const badIsolation = await runtime.call(
        "task_space",
        { action: "use", name: "bad-tier", isolation: "invalid-tier" },
        {},
      );
      assert.equal(badIsolation.isError, true);
      assert.match(badIsolation.text, /^\[EGO_INVALID_ARGUMENT\]/);
      assert.equal(egoCalls.length, 0);

      const res = await runtime.call(
        "task_space",
        {
          action: "use",
          name: "profile-space",
          profileId: "work",
          isolation: "profile",
          cookieBundleId: "bundle-42",
          quota: {
            maxTabs: 3,
            maxMemoryBytes: 64_000_000,
            maxDownloadBytes: 10_000_000,
            maxDurationMs: 90_000,
          },
        },
        {},
      );
      assert.equal(res.isError, undefined);
      assert.deepEqual(JSON.parse(res.text), {
        space: { id: 42, name: "profile-space" },
        page: "p1",
      });
      assert.deepEqual(egoCalls, [
        ["listTaskSpaces"],
        [
          "createTaskSpace",
          "profile-space",
          "work",
          {
            isolation: "profile",
            cookieBundleId: "bundle-42",
            quota: {
              tabs: 3,
              memoryBytes: 64_000_000,
              downloadBytes: 10_000_000,
              taskMs: 90_000,
            },
          },
        ],
        ["useTaskSpace", 42],
        ["listTabs"],
        ["useTaskSpace", 42],
        ["listTabs"],
      ]);
    },
  );
});

test("auth_state export and import delegate end-to-end without leaking secrets and validate invalid args", async () => {
  const secretToken = "SUPER-SECRET-TOKEN-DO-NOT-LEAK";
  const secretCookie = "SESSION-COOKIE-SECRET-XYZ";
  const storageCalls = [];

  await withMockEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [] };
      },
      async createTaskSpace(name) {
        return { id: 77, taskId: name, name, ownership: "agent" };
      },
      async useTaskSpace(id) {
        return id;
      },
      async listTabs() {
        return {
          tabs: [{ targetId: "tab-auth", url: "https://a.test", title: "A" }],
        };
      },
      async storageStateExport(options) {
        storageCalls.push(["storageStateExport", options]);
        return {
          bundleId: "bundle-enc-77",
          origins: 1,
          keys: 2,
          bytes: 512,
          // Extra secret fields that must never leak into MCP output
          cookies: [{ name: "sid", value: secretCookie }],
          localStorage: { authToken: secretToken },
        };
      },
      async storageStateImport(bundleId, options) {
        storageCalls.push(["storageStateImport", bundleId, options]);
        return {
          origins: 1,
          cookies: 1,
          keys: 2,
          skipped: ["https://other.test"],
          secret: secretToken,
        };
      },
    },
    async () => {
      const runtime = new McpRuntime({});
      runtime.ready = true;
      await runtime.call(
        "task_space",
        { action: "use", name: "auth-e2e", isolation: "shared" },
        {},
      );

      const exported = await runtime.call(
        "auth_state",
        { action: "export", origins: [" https://a.test "] },
        {},
      );
      assert.equal(exported.isError, undefined);
      assert.equal(exported.text.includes(secretToken), false);
      assert.equal(exported.text.includes(secretCookie), false);
      assert.deepEqual(JSON.parse(exported.text), {
        bundleId: "bundle-enc-77",
        origins: 1,
        keys: 2,
        bytes: 512,
      });

      const imported = await runtime.call(
        "auth_state",
        {
          action: "import",
          bundleId: "bundle-enc-77",
          origins: ["https://a.test"],
          merge: true,
        },
        {},
      );
      assert.equal(imported.isError, undefined);
      assert.equal(imported.text.includes(secretToken), false);
      assert.equal(imported.text.includes(secretCookie), false);
      assert.deepEqual(JSON.parse(imported.text), {
        origins: 1,
        cookies: 1,
        keys: 2,
        skipped: ["https://other.test"],
      });

      assert.deepEqual(storageCalls, [
        ["storageStateExport", { origins: ["https://a.test"] }],
        [
          "storageStateImport",
          "bundle-enc-77",
          { origins: ["https://a.test"], merge: true },
        ],
      ]);

      // Invalid-argument error paths must not touch host storage APIs
      const beforeInvalid = storageCalls.length;
      for (const badArgs of [
        { action: "import", bundleId: "   " },
        { action: "import", bundleId: 123 },
        { action: "import", bundleId: "b1", merge: "true" },
        { action: "export", origins: "https://a.test" },
        { action: "export", origins: [""] },
        { action: "import", bundleId: "b1", origins: [42] },
      ]) {
        const res = await runtime.call("auth_state", badArgs, {});
        assert.equal(res.isError, true, JSON.stringify(badArgs));
        assert.match(res.text, /^\[EGO_INVALID_ARGUMENT\]/);
      }
      assert.equal(storageCalls.length, beforeInvalid);
    },
  );

  // Page without exportStorageState / importStorageState returns EGO_UNSUPPORTED
  const runtime = new McpRuntime({});
  runtime.ready = true;
  runtime.space = {
    spaceId: 88,
    name: "plain",
    page: () => ({}),
    pages: async () => [{ label: "p1" }],
  };
  runtime.pageLabel = "p1";
  const noExport = await runtime.call("auth_state", { action: "export" }, {});
  assert.equal(noExport.isError, true);
  assert.match(noExport.text, /^\[EGO_UNSUPPORTED\]/);
  const noImport = await runtime.call(
    "auth_state",
    { action: "import", bundleId: "b1" },
    {},
  );
  assert.equal(noImport.isError, true);
  assert.match(noImport.text, /^\[EGO_UNSUPPORTED\]/);
});

test("act forwards diff to a single action receipt", async () => {
  const { runtime, calls } = runtimeWithPage();
  const result = await runtime.call(
    "act",
    { kind: "click", target: "#go", diff: true },
    {},
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.text).diff.added[0].role, "alert");
  assert.deepEqual(calls, [["click", "#go", { diff: true }]]);
});

test("act routes a steps array through Page.batch", async () => {
  const { runtime, calls } = runtimeWithPage();
  const steps = [
    { kind: "fill", target: "#name", value: "Ada" },
    { kind: "click", target: "#go" },
  ];
  const result = await runtime.call(
    "act",
    { steps, stopOnError: false, finalSettle: true },
    {},
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.text), {
    total: 2,
    completed: 2,
    results: [{}, {}],
  });
  assert.deepEqual(calls, [
    ["batch", steps, { stopOnError: false, finalSettle: true }],
  ]);
});

test("snapshot budgetKb replaces the default maxTokens", async () => {
  const { runtime, calls } = runtimeWithPage();
  const result = await runtime.call(
    "snapshot",
    { mode: "interactive", budgetKb: 4 },
    {},
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [["snapshot", { mode: "interactive", budgetKb: 4 }]]);
});

test("snapshot explicit maxTokens wins over budgetKb", async () => {
  const { runtime, calls } = runtimeWithPage();
  await runtime.call(
    "snapshot",
    { mode: "interactive", budgetKb: 4, maxTokens: 777 },
    {},
  );
  assert.deepEqual(calls, [
    ["snapshot", { mode: "interactive", budgetKb: 4, maxTokens: 777 }],
  ]);
});

test("assertSafeToolSurface preserves 24 tools, readonly subset, and closed schemas", () => {
  assert.equal(TOOLS.length, 24);
  assert.doesNotThrow(() => assertSafeToolSurface());
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
  const readonly = selectTools({ EGO_MCP_READONLY: "1" }).map((t) => t.name);
  assert.equal(readonly.length, 13);
  assert.deepEqual(readonly, [
    "snapshot",
    "wait",
    "network",
    "screenshot",
    "sense",
    "extract",
    "parallel",
    "diagnose",
    "threejs_devtools",
    "skills_inspect",
    "supply_chain_audit",
    "supply_chain_check_updates",
    "supply_chain_doctor",
  ]);
  const playbookTool = TOOLS.find((t) => t.name === "playbook");
  assert.ok(playbookTool);
  for (const secretKey of [
    "credentials",
    "password",
    "secret",
    "token",
    "apiKey",
  ]) {
    assert.equal(
      secretKey in playbookTool.inputSchema.properties,
      false,
      `playbook must not accept ${secretKey}`,
    );
  }
});

test("enginePreference flows through creationOptions, task_space use, and navigate only when supplied", async () => {
  assert.deepEqual(creationOptions({ enginePreference: "firefox-bidi" }), {
    enginePreference: "firefox-bidi",
  });
  assert.deepEqual(creationOptions({ enginePreference: "bogus" }), {});

  const gotoCalls = [];
  const prefCalls = [];
  const page = {
    async setEnginePreference(pref) {
      prefCalls.push(pref);
    },
    async goto(url, options) {
      gotoCalls.push([url, options]);
      return {};
    },
    async url() {
      return "https://example.test/page";
    },
  };
  const task = {
    spaceId: 7,
    name: "pref-space",
    page: () => page,
    pages: async () => [{ label: "p1" }],
  };
  const runtime = new McpRuntime({});
  runtime.ready = true;
  runtime.useSpace = async (_locator, opts) => {
    assert.equal(opts.enginePreference, "worker-spa");
    return task;
  };
  runtime.space = task;
  runtime.pageLabel = "p1";

  const useRes = await runtime.call(
    "task_space",
    { action: "use", name: "pref-space", enginePreference: "worker-spa" },
    {},
  );
  assert.equal(useRes.isError, undefined);
  assert.deepEqual(JSON.parse(useRes.text), {
    space: { id: 7, name: "pref-space" },
    page: "p1",
    enginePreference: "worker-spa",
  });

  const navWithPref = await runtime.call(
    "navigate",
    { url: "https://example.test/page", enginePreference: "firefox-bidi" },
    {},
  );
  assert.equal(navWithPref.isError, undefined);
  assert.deepEqual(prefCalls, ["firefox-bidi"]);
  assert.equal(gotoCalls[0][1].enginePreference, undefined);
  assert.deepEqual(JSON.parse(navWithPref.text), {
    url: "https://example.test/page",
    page: "p1",
    enginePreference: "firefox-bidi",
  });

  const navPlain = await runtime.call(
    "navigate",
    { url: "https://example.test/page" },
    {},
  );
  assert.equal("enginePreference" in JSON.parse(navPlain.text), false);

  const badNav = await runtime.call(
    "navigate",
    { url: "https://example.test/page", enginePreference: "unknown-kernel" },
    {},
  );
  assert.equal(badNav.isError, true);
  assert.match(badNav.text, /^\[EGO_INVALID_ARGUMENT\]/);
});

test("tabs fork lifecycle tracks forkedPages, resolves page, cleans up on dispose, and reports EGO_UNSUPPORTED", async () => {
  // 1) Page without fork -> EGO_UNSUPPORTED
  const { runtime: basicRuntime } = runtimeWithPage();
  for (const action of [
    "fork",
    "fork_inspect",
    "fork_commit",
    "fork_discard",
  ]) {
    const unsupported = await basicRuntime.call("tabs", { action }, {});
    assert.equal(unsupported.isError, true, action);
    assert.match(unsupported.text, /^\[EGO_UNSUPPORTED\]/, action);
  }

  // 2) Page with full fork + write-barrier lifecycle
  const events = [];
  const makeForkedPage = (branchId) => ({
    id: `fork-${branchId}`,
    branchId,
    async url() {
      return "https://fork.test/cart";
    },
    async title() {
      return "Forked Cart";
    },
    async snapshot(opts) {
      events.push(["fork_snapshot", branchId, opts]);
      return `fork-snap:${branchId}`;
    },
    async inspectWriteBarrier() {
      events.push(["fork_inspect", branchId]);
      return {
        branchId,
        policy: "block",
        active: true,
        discarded: false,
        blockedCount: 1,
        recordedCount: 1,
        committedCount: 0,
        mutations: [
          { id: "mut-1", method: "POST", url: "https://fork.test/buy" },
        ],
      };
    },
    async commitWriteBarrierMutations(opts) {
      events.push(["fork_commit", branchId, opts]);
      return {
        branchId,
        committed: 1,
        failed: 0,
        outcomes: [
          {
            id: "mut-1",
            method: "POST",
            url: "https://fork.test/buy",
            ok: true,
            status: 200,
          },
        ],
      };
    },
    async discardFork() {
      events.push(["fork_discard", branchId]);
      return {
        branchId,
        policy: "block",
        active: false,
        discarded: true,
        blockedCount: 1,
        recordedCount: 0,
        committedCount: 1,
        mutations: [],
      };
    },
    async close() {
      events.push(["fork_close", branchId]);
    },
  });

  const mainPage = {
    async fork(opts) {
      events.push(["fork", opts]);
      return makeForkedPage(opts.speculativeBranchId ?? "br-1");
    },
    async snapshot() {
      return "main-snap";
    },
  };
  const task = {
    spaceId: 9,
    name: "fork-space",
    page(label) {
      assert.equal(label, "p1");
      return mainPage;
    },
    pages: async () => [{ label: "p1" }],
    tabs: async () => [
      {
        label: "p1",
        title: "Main",
        url: "https://fork.test",
        active: true,
        page: mainPage,
      },
    ],
  };

  const runtime = new McpRuntime({});
  runtime.ready = true;
  runtime.space = task;
  runtime.pageLabel = "p1";

  const forkRes = await runtime.call(
    "tabs",
    { action: "fork", writeBarrier: "record", speculativeBranchId: "br-alpha" },
    {},
  );
  assert.equal(forkRes.isError, undefined);
  const forkInfo = JSON.parse(forkRes.text);
  assert.equal(forkInfo.branchId, "br-alpha");
  assert.equal(forkInfo.parentPage, "p1");

  // Active page now resolves to the forked page
  const snapRes = await runtime.call("snapshot", { mode: "text" }, {});
  assert.match(snapRes.text, /fork-snap:br-alpha/);

  const listRes = await runtime.call("tabs", { action: "list" }, {});
  const listed = JSON.parse(listRes.text);
  assert.equal(listed.length, 2);
  assert.equal(listed[1].forked, true);

  const inspectRes = await runtime.call("tabs", { action: "fork_inspect" }, {});
  assert.equal(JSON.parse(inspectRes.text).blockedCount, 1);

  const commitRes = await runtime.call(
    "tabs",
    { action: "fork_commit", mutationIds: ["mut-1"], discardAfterCommit: true },
    {},
  );
  assert.equal(JSON.parse(commitRes.text).committed, 1);

  // Fork another branch and verify dispose() cleans it up
  await runtime.call(
    "tabs",
    { action: "fork", writeBarrier: "block", speculativeBranchId: "br-beta" },
    {},
  );
  await runtime.dispose();
  assert.ok(events.some((e) => e[0] === "fork_discard" && e[1] === "br-beta"));
  assert.ok(events.some((e) => e[0] === "fork_close" && e[1] === "br-beta"));
});

test("playbook api_* actions support list, inspect, delete, and api_run with credentialProvider and SSRF defaults", async () => {
  const sampleRecord = {
    schemaVersion: "2.0",
    id: "pb-api-1",
    name: "Fetch Orders",
    origin: "https://api.example.test",
    version: 1,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    healCount: 0,
    stats: { runs: 0, fastHits: 0, heals: 0, failures: 0 },
    playbook: {
      schemaVersion: "1.0",
      id: "pb-api-1",
      name: "Fetch Orders",
      origin: "https://api.example.test",
      createdAtMs: 1000,
      sourceEngine: "fast-http",
      inputParams: ["orderId"],
      credentialRefs: ["cred:bearer:orders"],
      steps: [],
      sourceTraceCount: 1,
      recordedBrowserElapsedMs: 1200,
    },
  };
  const deletedIds = [];
  const healCalls = [];
  const credContexts = [];
  const fakeStore = {
    baseDir: "/tmp/unused",
    async list(filter) {
      if (filter?.origin && filter.origin !== sampleRecord.origin) return [];
      return [
        {
          id: sampleRecord.id,
          name: sampleRecord.name,
          origin: sampleRecord.origin,
          version: 1,
          stepCount: 0,
          healCount: 0,
          updatedAtMs: 1000,
          inputParams: ["orderId"],
          credentialRefs: ["cred:bearer:orders"],
        },
      ];
    },
    async get(id) {
      return id === sampleRecord.id ? sampleRecord : undefined;
    },
    async save() {
      return sampleRecord;
    },
    async delete(id) {
      deletedIds.push(id);
      return id === sampleRecord.id;
    },
  };
  const fakeHealRunner = async (opts) => {
    healCalls.push(opts);
    return {
      ok: true,
      mode: "fast_replay",
      playbookId: opts.playbookId,
      playbookVersion: 1,
      healed: false,
      elapsedMs: 12,
      recordedBrowserElapsedMs: 1200,
      speedupRatio: 100,
    };
  };

  const runtime = new McpRuntime({
    causalPlaybookStore: fakeStore,
    causalHealRunner: fakeHealRunner,
    credentialProvider: async (ctx) => {
      credContexts.push(ctx);
      return { "cred:bearer:orders": "host-injected-secret" };
    },
  });
  runtime.ready = true;

  const listAll = JSON.parse(
    (await runtime.call("playbook", { action: "api_list" }, {})).text,
  );
  assert.equal(listAll.playbooks.length, 1);

  const listFiltered = JSON.parse(
    (
      await runtime.call(
        "playbook",
        { action: "api_list", origin: "https://other.test" },
        {},
      )
    ).text,
  );
  assert.equal(listFiltered.playbooks.length, 0);

  const inspected = JSON.parse(
    (
      await runtime.call(
        "playbook",
        { action: "api_inspect", id: "pb-api-1" },
        {},
      )
    ).text,
  );
  assert.equal(inspected.id, "pb-api-1");

  const runRes = await runtime.call(
    "playbook",
    {
      action: "api_run",
      id: "pb-api-1",
      runParams: { orderId: "ord-42" },
      autoHeal: true,
    },
    {},
  );
  assert.equal(runRes.isError, undefined);
  assert.equal(JSON.parse(runRes.text).mode, "fast_replay");
  assert.equal(credContexts.length, 1);
  assert.deepEqual(credContexts[0].credentialRefs, ["cred:bearer:orders"]);
  assert.equal(healCalls[0].replayOpts.allowLoopback, false);
  assert.equal(healCalls[0].replayOpts.allowPrivateNetwork, false);
  assert.deepEqual(healCalls[0].replayOpts.credentials, {
    "cred:bearer:orders": "host-injected-secret",
  });
  assert.deepEqual(healCalls[0].inputs, { orderId: "ord-42" });
  assert.equal(healCalls[0].autoHeal, true);

  const delRes = JSON.parse(
    (
      await runtime.call(
        "playbook",
        { action: "api_delete", id: "pb-api-1" },
        {},
      )
    ).text,
  );
  assert.equal(delRes.deleted, true);
  assert.deepEqual(deletedIds, ["pb-api-1"]);

  const missingId = await runtime.call(
    "playbook",
    { action: "api_inspect" },
    {},
  );
  assert.equal(missingId.isError, true);
  assert.match(missingId.text, /^\[EGO_INVALID_ARGUMENT\]/);
});

test("skills_inspect and skills_policy dispatch offline before ensureReady()", async () => {
  const runtime = new McpRuntime({ env: {} });
  // Ensure runtime.ready stays false and ensureReady() is never invoked.
  runtime.ensureReady = async () => {
    throw new Error("ensureReady must not be called for offline skill tools");
  };
  const res = await runtime.call(
    "skills_inspect",
    { action: "list", roots: [] },
    {},
  );
  assert.equal(res.isError, undefined);
  const parsed = JSON.parse(res.text);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(Array.isArray(parsed.skills), true);
});

const submitCases = [
  ["balanced", false, [], "EGO_CONFIRM_REQUIRED"],
  ["strict", false, [], "EGO_POLICY_DENIED"],
  ["open", false, [], undefined],
  ["balanced", false, [{ action: "submit", decision: "allow" }], undefined],
  [
    "balanced",
    true,
    [{ action: "submit", decision: "allow" }],
    "EGO_CONFIRM_REQUIRED",
  ],
];
for (const [tier, tainted, rules, code] of submitCases) {
  test(`explicit and smart submit share ${tier}, tainted=${tainted}, rules=${rules.length}`, async () => {
    const { runtime } = runtimeWithPage();
    const origin = "https://form.test";
    const actions = [];
    let submitted = 0;
    const page = {
      url: async () => origin,
      evaluate: async () => ({ fields: [] }),
      fill: async () => {},
      async click(_target, options) {
        const action = options?.action ?? "interact";
        actions.push(action);
        const base = decideAction({ origin, action, tier, rules });
        const escalation = escalateForTaint({
          action,
          fromOrigin: "https://taint.test",
          toOrigin: origin,
          tainted,
          tier,
        });
        const decision = base.decision === "allow" ? escalation : base.decision;
        if (decision !== "allow") {
          throw Object.assign(new Error(decision), {
            error_code:
              decision === "deny"
                ? "EGO_POLICY_DENIED"
                : "EGO_CONFIRM_REQUIRED",
            details: { action, origin },
          });
        }
        submitted++;
      },
    };
    page.smartFill = (options) => smartFill(page, options);
    runtime.space.page = () => page;
    for (const args of [
      { smartData: {}, submit: "#send", autoDismiss: false },
      {
        fields: [{ target: "#name", value: "Ada" }],
        submit: { target: "#send" },
      },
      { fields: [], submit: "#send" },
    ]) {
      const action = runtime.call("fill_form", args, {});
      if (code) {
        await assert.rejects(action, (error) => {
          assert.equal(error.error_code, code);
          const message = formatToolError("fill_form", error);
          assert.match(message, new RegExp(code));
          if (code === "EGO_CONFIRM_REQUIRED")
            assert.match(
              message,
              /needs_confirm: submit @ https:\/\/form.test/,
            );
          return true;
        });
      } else {
        const result = await action;
        assert.equal(result.isError, undefined);
        assert.equal(JSON.parse(result.text).submitted, true);
      }
    }
    assert.deepEqual(actions, ["submit", "submit", "submit"]);
    assert.equal(submitted, code ? 0 : 3);
  });
}

test("explicit fill without a submit target never claims submission", async () => {
  const { runtime, calls } = runtimeWithPage();
  const noSubmit = await runtime.call(
    "fill_form",
    { fields: [], submit: false },
    {},
  );
  assert.deepEqual(JSON.parse(noSubmit.text), {
    completed: 0,
    total: 0,
    submitted: false,
  });
  for (const submit of [true, "", { target: " " }]) {
    const invalid = await runtime.call("fill_form", { fields: [], submit }, {});
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /EGO_INVALID_ARGUMENT/);
  }
  assert.deepEqual(calls, []);
});

test("claim and takeover report the host transition, not a human approval", async () => {
  const { runtime } = runtimeWithPage();
  const descriptor = { id: 1, name: "alpha", ownership: "agent" };
  const transitions = [];
  await withMockEgo(
    {
      listTaskSpaces: async () => ({ taskSpaces: [descriptor] }),
      useTaskSpace: async () => ({}),
      listTabs: async () => ({ tabs: [] }),
      async claimTaskSpace() {
        transitions.push("claim");
        return descriptor;
      },
      async takeOverTaskSpace() {
        transitions.push("takeover");
        return {};
      },
    },
    async () => {
      for (const [action, key] of [
        ["claim", "claimed"],
        ["takeover", "takenOver"],
      ]) {
        const result = await runtime.call("task_space", { action }, {});
        assert.deepEqual(JSON.parse(result.text), { [key]: true, space: 1 });
      }
    },
  );
  assert.deepEqual(transitions, ["claim", "takeover"]);
  const tool = TOOLS.find(({ name }) => name === "task_space");
  assert.doesNotMatch(tool.description, /wait for user approval/);
});

for (const method of ["close", "dispose"]) {
  test(`borrowed browser ${method} detaches once and drops local state`, async () => {
    const { runtime } = runtimeWithPage();
    let closeCount = 0;
    runtime.hostClient = {
      ownedProcess: false,
      async close() {
        await Promise.resolve();
        closeCount++;
      },
    };
    runtime.cleanupForkedPages = async () =>
      assert.fail("not a borrowed-host RPC");
    if (method === "close") {
      const result = await runtime.call("browser", { action: "close" }, {});
      assert.deepEqual(JSON.parse(result.text), {
        stopped: false,
        detached: true,
      });
    } else {
      await runtime.dispose();
    }
    assert.equal(closeCount, 1);
    assert.equal(runtime.hostClient, undefined);
    assert.equal(runtime.space, undefined);
    assert.equal(runtime.pageLabel, undefined);
    assert.equal(runtime.ready, false);
  });
}
