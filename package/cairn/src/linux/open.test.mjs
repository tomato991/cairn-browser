import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openLinuxWindow, openTargetUrl } from "../../dist/src/linux/index.js";
import { runMain } from "../../dist/src/run.js";

function fixture(spaces = [], options = {}) {
  const calls = [];
  const client = {
    headless: true,
    chromeVersion: "158.0.8127.36",
    startedAt: Date.now() - 65_000,
    async call(method, spaceId, args) {
      calls.push({ method, spaceId, args });
      if (method === "setTheme")
        return {
          mode: args[0],
          resolved: options.resolvedTheme ?? args[0],
          restarted: false,
        };
      if (method === "listTaskSpaces") return { taskSpaces: spaces };
      if (method === "createTaskSpace") {
        const isolation = args[1]?.isolation ?? "ephemeral";
        if (options.denyShared && isolation === "shared") {
          const error = new Error("shared isolation is disabled");
          error.error_code = "EGO_POLICY_DENIED";
          throw error;
        }
        return { id: 42, name: "Cairn", ownership: "agent", isolation };
      }
      if (method === "closeTaskSpace") return `${spaceId} task space closed.`;
      if (method === "createTab") return { targetId: "tab-1" };
      if (method === "listTabs") {
        if (options.tabsBySpace && spaceId in options.tabsBySpace)
          return { tabs: options.tabsBySpace[spaceId] };
        return {
          tabs: [
            { targetId: "tab-0", url: "about:blank" },
            { targetId: "tab-1", url: "about:blank", active: true },
          ],
        };
      }
      if (method === "cdp") return {};
      throw new Error(`unexpected ${method}`);
    },
    close() {
      calls.push({ method: "close" });
    },
  };
  return { calls, connect: async () => client };
}

test("open targets default to the Cairn home page and bare hosts get https", () => {
  assert.match(openTargetUrl(), /^file:\/\/.*\/assets\/home\.html$/);
  assert.match(openTargetUrl("  "), /^file:\/\/.*\/assets\/home\.html$/);
  assert.equal(openTargetUrl(undefined, { CAIRN_HOME: "0" }), "about:blank");
  assert.equal(openTargetUrl("  ", { CAIRN_HOME: "0" }), "about:blank");
  assert.equal(openTargetUrl("example.com"), "https://example.com");
  assert.equal(openTargetUrl("file:///tmp/x.html"), "file:///tmp/x.html");
  assert.equal(openTargetUrl("about:blank"), "about:blank");
});

test("home telemetry travels as query parameters", () => {
  const url = new URL(
    openTargetUrl(
      undefined,
      {},
      {
        chrome: "158.0.8127.36",
        sessions: 3,
        uptime: "00:01:05",
      },
    ),
  );
  assert.equal(url.searchParams.get("chrome"), "158.0.8127.36");
  assert.equal(url.searchParams.has("theme"), false);
  assert.equal(url.searchParams.get("sessions"), "3");
  assert.equal(url.searchParams.get("uptime"), "00:01:05");
  assert.equal(
    new URL(openTargetUrl(undefined, {}, { sessions: 1 })).search,
    "?sessions=1",
  );
  assert.equal(
    openTargetUrl(undefined, { CAIRN_HOME: "0" }, { sessions: 1 }),
    "about:blank",
  );
  assert.equal(
    openTargetUrl("example.com", {}, { sessions: 1 }),
    "https://example.com",
  );
});

test("open reuses the Cairn space and leaves the host running", async () => {
  const space = {
    id: 7,
    name: "Cairn",
    ownership: "agent",
    isolation: "shared",
  };
  const { calls, connect } = fixture([space]);
  const result = await openLinuxWindow("example.com", connect);
  assert.deepEqual(result, { url: "https://example.com", headless: true });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["listTaskSpaces", "createTab", "close"],
  );
  assert.deepEqual(calls[1], {
    method: "createTab",
    spaceId: 7,
    args: ["https://example.com"],
  });
});

test("open creates the task space and closes its placeholder tab", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-open-state-"));
  try {
    const { calls, connect } = fixture([
      { id: 9, name: "Cairn", ownership: "user" },
    ]);
    await openLinuxWindow(undefined, connect, {
      EGO_LINUX_STATE_DIR: directory,
    });
    assert.deepEqual(
      calls.map((call) => call.method),
      [
        "listTaskSpaces",
        "createTaskSpace",
        "createTab",
        "listTabs",
        "cdp",
        "close",
      ],
    );
    assert.match(calls[2].args[0], /^file:\/\/.*\/assets\/home\.html\?/);
    const home = new URL(calls[2].args[0]);
    assert.equal(home.searchParams.get("chrome"), "158.0.8127.36");
    assert.match(home.searchParams.get("theme"), /^(light|dark)$/);
    assert.equal(home.searchParams.get("sessions"), "2");
    assert.match(home.searchParams.get("uptime"), /^\d{2}:\d{2}:\d{2}$/);
    assert.deepEqual(calls[1].args, ["Cairn", { isolation: "shared" }]);
    assert.deepEqual(calls[4].args, [
      { method: "Target.closeTarget", params: { targetId: "tab-0" } },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("open applies CAIRN_THEME to an already-running host", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow("example.com", connect, { CAIRN_THEME: "light" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["setTheme", "listTaskSpaces", "createTab", "close"],
  );
  assert.deepEqual(calls[0].args, ["light"]);
});

test("CAIRN_THEME also seeds the home page so both shells agree", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow(undefined, connect, { CAIRN_THEME: "dark" });
  assert.deepEqual(calls[0], {
    method: "setTheme",
    spaceId: null,
    args: ["dark"],
  });
  const home = new URL(calls[2].args[0]);
  assert.equal(home.searchParams.get("theme"), "dark");
  assert.equal(home.hash, "");
});

test("CAIRN_THEME supports curated themes like aurora end-to-end", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow(undefined, connect, { CAIRN_THEME: "aurora" });
  assert.deepEqual(calls[0], {
    method: "setTheme",
    spaceId: null,
    args: ["aurora"],
  });
  const home = new URL(calls[2].args[0]);
  assert.equal(home.searchParams.get("theme"), "aurora");
  assert.equal(home.hash, "");
});

test("open propagates aurora/amber resolved theme from setTheme into the home URL", async () => {
  for (const resolvedTheme of ["aurora", "amber"]) {
    const { calls, connect } = fixture(
      [{ id: 7, name: "Cairn", ownership: "agent", isolation: "shared" }],
      { resolvedTheme },
    );
    await openLinuxWindow(undefined, connect, { CAIRN_THEME: "system" });
    assert.deepEqual(calls[0], {
      method: "setTheme",
      spaceId: null,
      args: ["system"],
    });
    const home = new URL(calls[2].args[0]);
    assert.equal(home.searchParams.get("theme"), resolvedTheme);
  }
});

test("open seeds the resolved theme even without CAIRN_THEME", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-open-state-"));
  try {
    const { calls, connect } = fixture([
      { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
    ]);
    await openLinuxWindow(undefined, connect, {
      EGO_LINUX_STATE_DIR: directory,
    });
    const home = new URL(calls[1].args[0]);
    assert.match(home.searchParams.get("theme"), /^(light|dark)$/);
    assert.equal(home.hash, "");
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("open keeps existing tabs when the space is reused", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow("about:blank", connect);
  assert.ok(!calls.some((call) => call.method === "listTabs"));
});

test("open falls back cleanly to ephemeral when EGO_POLICY_DENIED is returned", async () => {
  const { calls, connect } = fixture([], { denyShared: true });
  await openLinuxWindow("example.com", connect);
  assert.deepEqual(
    calls.map((call) => call.method),
    [
      "listTaskSpaces",
      "createTaskSpace",
      "createTaskSpace",
      "createTab",
      "listTabs",
      "cdp",
      "close",
    ],
  );
  assert.deepEqual(calls[1].args, ["Cairn", { isolation: "shared" }]);
  assert.deepEqual(calls[2].args, ["Cairn"]);
  assert.equal(calls[3].spaceId, 42);

  const legacy = {
    id: 5,
    name: "Cairn",
    ownership: "agent",
    isolation: "ephemeral",
  };
  const reused = fixture([legacy], { denyShared: true });
  await openLinuxWindow("example.com", reused.connect);
  assert.deepEqual(
    reused.calls.map((call) => call.method),
    ["listTaskSpaces", "createTaskSpace", "createTab", "close"],
  );
  assert.equal(reused.calls[2].spaceId, 5);
});

test("open migrates a legacy ephemeral Cairn space to shared when empty", async () => {
  const legacy = {
    id: 5,
    name: "Cairn",
    ownership: "agent",
    isolation: "ephemeral",
  };
  const { calls, connect } = fixture([legacy], {
    tabsBySpace: {
      5: [{ targetId: "legacy-0", url: "about:blank" }],
    },
  });
  await openLinuxWindow(undefined, connect);
  assert.deepEqual(
    calls.map((call) => call.method),
    [
      "listTaskSpaces",
      "createTaskSpace",
      "listTabs",
      "closeTaskSpace",
      "createTab",
      "listTabs",
      "cdp",
      "close",
    ],
  );
  assert.deepEqual(calls[1].args, ["Cairn", { isolation: "shared" }]);
  assert.equal(calls[2].spaceId, 5);
  assert.equal(calls[3].spaceId, 5);
  assert.equal(calls[4].spaceId, 42);
  const home = new URL(calls[4].args[0]);
  assert.equal(home.searchParams.get("sessions"), "1");
});

test("open keeps a legacy ephemeral Cairn space if it still has user tabs", async () => {
  const legacy = {
    id: 5,
    name: "Cairn",
    ownership: "agent",
    isolation: "ephemeral",
  };
  const { calls, connect } = fixture([legacy], {
    tabsBySpace: {
      5: [{ targetId: "legacy-1", url: "https://example.com" }],
    },
  });
  await openLinuxWindow(undefined, connect);
  assert.ok(!calls.some((call) => call.method === "closeTaskSpace"));
  const createTabCall = calls.find((call) => call.method === "createTab");
  assert.equal(createTabCall.spaceId, 42);
  const home = new URL(createTabCall.args[0]);
  assert.equal(home.searchParams.get("sessions"), "2");
});

test("theme prints the stored mode and rejects unknown modes", async () => {
  const previous = process.env.EGO_LINUX_STATE_DIR;
  const directory = await mkdtemp(join(tmpdir(), "cairn-theme-cli-"));
  process.env.EGO_LINUX_STATE_DIR = directory;
  try {
    let stdout = "";
    let stderr = "";
    const sink = {
      stdout: {
        write(chunk) {
          stdout += chunk;
        },
      },
      stderr: {
        write(chunk) {
          stderr += chunk;
        },
      },
    };
    assert.equal(await runMain({ argv: ["theme"], ...sink, stdinText: "" }), 0);
    assert.match(stdout, /^theme: system \(resolved (light|dark)\)\n$/);

    assert.equal(
      await runMain({ argv: ["theme", "aurora"], ...sink, stdinText: "" }),
      0,
    );
    assert.match(stdout, /theme: aurora \(resolved aurora\)/);

    assert.equal(
      await runMain({ argv: ["theme", "sepia"], ...sink, stdinText: "" }),
      2,
    );
    assert.match(
      stderr,
      /theme must be one of system, dark, light, aurora, amber, crimson, paper/,
    );
  } finally {
    if (previous === undefined) delete process.env.EGO_LINUX_STATE_DIR;
    else process.env.EGO_LINUX_STATE_DIR = previous;
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("open rejects extra arguments before starting a host", async () => {
  let stderr = "";
  const code = await runMain({
    argv: ["open", "a", "b"],
    stdout: { write() {} },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    stdinText: "",
  });
  assert.equal(code, 2);
  assert.match(stderr, /cairn open \[URL\]/);
});
