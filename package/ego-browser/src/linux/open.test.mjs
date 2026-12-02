import assert from "node:assert/strict";
import { test } from "node:test";
import { openLinuxWindow, openTargetUrl } from "../../dist/src/linux/index.js";
import { runMain } from "../../dist/src/run.js";

function fixture(spaces = []) {
  const calls = [];
  const client = {
    headless: true,
    async call(method, spaceId, args) {
      calls.push({ method, spaceId, args });
      if (method === "listTaskSpaces") return { taskSpaces: spaces };
      if (method === "createTaskSpace")
        return { id: 42, name: "Ego Browser", ownership: "agent" };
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

test("open targets default to about:blank and bare hosts get https", () => {
  assert.equal(openTargetUrl(), "about:blank");
  assert.equal(openTargetUrl("  "), "about:blank");
  assert.equal(openTargetUrl("example.com"), "https://example.com");
  assert.equal(openTargetUrl("file:///tmp/x.html"), "file:///tmp/x.html");
  assert.equal(openTargetUrl("about:blank"), "about:blank");
});

test("open reuses the Ego Browser space and leaves the host running", async () => {
  const space = { id: 7, name: "Ego Browser", ownership: "agent" };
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
    { id: 9, name: "Ego Browser", ownership: "user" },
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
  assert.deepEqual(calls[2].args, ["about:blank"]);
  assert.deepEqual(calls[1].args, ["Ego Browser"]);
  assert.deepEqual(calls[4].args, [
    { method: "Target.closeTarget", params: { targetId: "tab-0" } },
  ]);
});

test("open keeps existing tabs when the space is reused", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Ego Browser", ownership: "agent" },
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
  assert.match(stderr, /ego-browser open \[URL\]/);
});
