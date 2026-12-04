import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openLinuxWindow, openTargetUrl } from "../../dist/src/linux/index.js";
import { runMain } from "../../dist/src/run.js";

function fixture(spaces = []) {
  const calls = [];
  const client = {
    headless: true,
    chromeVersion: "158.0.8127.36",
    startedAt: Date.now() - 65_000,
    async call(method, spaceId, args) {
      calls.push({ method, spaceId, args });
      if (method === "setTheme")
        return { mode: args[0], resolved: args[0], restarted: false };
      if (method === "listTaskSpaces") return { taskSpaces: spaces };
      if (method === "createTaskSpace")
        return { id: 42, name: "Cairn", ownership: "agent" };
      if (method === "createTab") return { targetId: "tab-1" };
      if (method === "listTabs")
        return {
          tabs: [
            { targetId: "tab-0", url: "about:blank" },
            { targetId: "tab-1", url: "about:blank", active: true },
          ],
        };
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
  const space = { id: 7, name: "Cairn", ownership: "agent" };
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
  const { calls, connect } = fixture([
    { id: 9, name: "Cairn", ownership: "user" },
  ]);
  await openLinuxWindow(undefined, connect);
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
  assert.deepEqual(calls[1].args, ["Cairn"]);
  assert.deepEqual(calls[4].args, [
    { method: "Target.closeTarget", params: { targetId: "tab-0" } },
  ]);
});

test("open applies CAIRN_THEME to an already-running host", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent" },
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
    { id: 7, name: "Cairn", ownership: "agent" },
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
    { id: 7, name: "Cairn", ownership: "agent" },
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

test("open seeds the resolved theme even without CAIRN_THEME", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent" },
  ]);
  await openLinuxWindow(undefined, connect, {});
  const home = new URL(calls[1].args[0]);
  assert.match(home.searchParams.get("theme"), /^(light|dark)$/);
  assert.equal(home.hash, "");
});

test("open keeps existing tabs when the space is reused", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent" },
  ]);
  await openLinuxWindow("about:blank", connect);
  assert.ok(!calls.some((call) => call.method === "listTabs"));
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
