import assert from "node:assert/strict";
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
        theme: "dark",
        sessions: 3,
        uptime: "00:01:05",
      },
    ),
  );
  assert.equal(url.searchParams.get("chrome"), "158.0.8127.36");
  assert.equal(url.searchParams.get("theme"), "dark");
  assert.equal(url.searchParams.get("sessions"), "3");
  assert.equal(url.searchParams.get("uptime"), "00:01:05");
  assert.equal(
    new URL(openTargetUrl(undefined, {}, { theme: "dark" })).search,
    "?theme=dark",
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
  assert.equal(home.searchParams.get("theme"), "dark");
  assert.equal(home.searchParams.get("sessions"), "2");
  assert.match(home.searchParams.get("uptime"), /^\d{2}:\d{2}:\d{2}$/);
  assert.deepEqual(calls[1].args, ["Cairn"]);
  assert.deepEqual(calls[4].args, [
    { method: "Target.closeTarget", params: { targetId: "tab-0" } },
  ]);
});

test("open keeps existing tabs when the space is reused", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent" },
  ]);
  await openLinuxWindow("about:blank", connect);
  assert.ok(!calls.some((call) => call.method === "listTabs"));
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
