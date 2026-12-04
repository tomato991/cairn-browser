import assert from "node:assert/strict";
import { test } from "node:test";
import { McpRuntime, creationOptions } from "../../dist/src/mcp/runtime.js";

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
      quota: { maxTabs: 2, maxMemoryBytes: 1024 },
    },
  });
  assert.deepEqual(JSON.parse(result.text), {
    space: { id: 2, name: "beta" },
    page: "p1",
  });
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
