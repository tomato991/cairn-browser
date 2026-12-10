import assert from "node:assert/strict";
import { test } from "node:test";
import {
  selectTools,
  assertSafeToolSurface,
  TOOLS,
} from "../../dist/src/mcp/tools.js";
import { createMcpServer } from "../../dist/src/mcp/server.js";

function harness(options = {}) {
  const frames = [];
  const audits = [];
  const logs = [];
  const server = createMcpServer({
    deps: {
      tools: options.tools ?? selectTools({}),
      call:
        options.call ??
        (async (name) => ({ text: JSON.stringify({ ok: true, name }) })),
      audit: (entry) => audits.push(entry),
      ...(options.reconnect ? { reconnect: options.reconnect } : {}),
      log: (line) => logs.push(line),
    },
    stdout: {
      write(chunk) {
        for (const line of chunk.trim().split("\n"))
          frames.push(JSON.parse(line));
        return true;
      },
    },
    stderr: { write: () => true },
    timeouts: options.timeouts ?? {},
    serverInfo: { name: "test-server", version: "9.9.9" },
  });
  const send = (message) => server.handleLine(JSON.stringify(message));
  const initialize = async () => {
    await send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "unit", version: "1" },
      },
    });
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  };
  return { server, frames, audits, logs, send, initialize };
}

test("initialize negotiates the requested version and declares tools only", async () => {
  const { frames, send } = harness();
  await send({
    jsonrpc: "2.0",
    id: 7,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  const response = frames.find((frame) => frame.id === 7);
  assert.equal(response.result.protocolVersion, "2024-11-05");
  assert.deepEqual(response.result.capabilities, {
    tools: { listChanged: false },
  });
  assert.deepEqual(response.result.serverInfo, {
    name: "test-server",
    version: "9.9.9",
  });
  await send({
    jsonrpc: "2.0",
    id: 8,
    method: "initialize",
    params: { protocolVersion: "2099-01-01" },
  });
  assert.equal(
    frames.find((frame) => frame.id === 8).result.protocolVersion,
    "2025-06-18",
  );
});

test("tools are gated until notifications/initialized", async () => {
  const { frames, send } = harness();
  await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(frames.at(-1).error.code, -32002);
  await send({ jsonrpc: "2.0", id: 3, method: "ping" });
  assert.deepEqual(frames.at(-1).result, {});
});

test("tools/list exposes 24 annotated tools", async () => {
  const { frames, send, initialize } = harness();
  await initialize();
  await send({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const tools = frames.find((frame) => frame.id === 4).result.tools;
  assert.equal(tools.length, 24);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "browser",
      "task_space",
      "tabs",
      "navigate",
      "snapshot",
      "act",
      "fill_form",
      "wait",
      "network",
      "auth_state",
      "screenshot",
      "pdf",
      "sense",
      "extract",
      "playbook",
      "parallel",
      "diagnose",
      "threejs_devtools",
      "skills_inspect",
      "skills_policy",
      "supply_chain_audit",
      "supply_chain_check_updates",
      "supply_chain_apply_update",
      "supply_chain_doctor",
    ],
  );
  for (const tool of tools) {
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
    assert.equal(typeof tool.annotations.destructiveHint, "boolean");
  }
});

test("tool schemas stay closed and auth_state is fully specified", () => {
  assert.equal(TOOLS.length, 24);
  for (const tool of TOOLS)
    assert.equal(
      tool.inputSchema.additionalProperties,
      false,
      `${tool.name} must reject unknown arguments`,
    );
  const auth = TOOLS.find((tool) => tool.name === "auth_state");
  assert.deepEqual(auth.inputSchema.required, ["action"]);
  assert.deepEqual(auth.inputSchema.properties.action.enum, [
    "export",
    "import",
  ]);
  assert.deepEqual(auth.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
  });
  const browser = TOOLS.find((tool) => tool.name === "browser");
  for (const action of ["profile_create", "profile_delete", "profile_list"])
    assert.ok(browser.inputSchema.properties.action.enum.includes(action));
  assert.match(browser.description, /requires host support/);
});

test("the tool surface never leaks security controls", () => {
  assert.doesNotThrow(() => assertSafeToolSurface());
  const unsafe = [
    {
      ...TOOLS[0],
      description: `${TOOLS[0].description} bypass`,
    },
  ];
  assert.throws(() => assertSafeToolSurface(unsafe), /unsafe MCP tool surface/);
});

test("read-only and allow-list filters only tighten the surface", () => {
  const readonly = selectTools({ EGO_MCP_READONLY: "1" }).map(
    (tool) => tool.name,
  );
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
  const allow = selectTools({ EGO_MCP_TOOLS: "snapshot,act" }).map(
    (tool) => tool.name,
  );
  assert.deepEqual(allow, ["snapshot", "act"]);
});

test("tools/call routes success and audit metadata", async () => {
  const { frames, send, initialize, audits } = harness();
  await initialize();
  await send({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "snapshot", arguments: { mode: "text" } },
  });
  const response = frames.find((frame) => frame.id === 5);
  assert.equal(response.result.isError, undefined);
  assert.equal(response.result.content[0].type, "text");
  assert.match(response.result.content[0].text, /snapshot/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].tool, "snapshot");
  assert.equal(audits[0].kind, "call");
  assert.equal(audits[0].ok, true);
  assert.deepEqual(audits[0].clientInfo, { name: "unit", version: "1" });
});

test("unknown tools and invalid arguments are protocol errors", async () => {
  const { frames, send, initialize } = harness();
  await initialize();
  await send({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "nope", arguments: {} },
  });
  assert.equal(frames.at(-1).error.code, -32602);
  await send({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "act", arguments: { kind: "click" } },
  });
  assert.equal(frames.at(-1).error.code, -32602);
  assert.match(frames.at(-1).error.message, /target is required/);
});

test("tool failures return isError with code and hint", async () => {
  const { frames, send, initialize } = harness({
    call: async () => {
      throw Object.assign(new Error("denied by host"), {
        error_code: "EGO_POLICY_DENIED",
      });
    },
  });
  await initialize();
  await send({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "act", arguments: { kind: "click", target: "#a" } },
  });
  const result = frames.find((frame) => frame.id === 8).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^\[EGO_POLICY_DENIED\]/);
  assert.match(result.content[0].text, /hint:/);
  assert.match(result.content[0].text, /Do not retry/);
});

test("confirmation requirements map to needs_confirm text", async () => {
  const { frames, send, initialize } = harness({
    call: async () => {
      throw Object.assign(new Error("confirmation required"), {
        error_code: "EGO_CONFIRM_REQUIRED",
        details: { action: "submit", origin: "https://example.test" },
      });
    },
  });
  await initialize();
  await send({
    jsonrpc: "2.0",
    id: 90,
    method: "tools/call",
    params: { name: "act", arguments: { kind: "click", target: "#go" } },
  });
  const text = frames.find((frame) => frame.id === 90).result.content[0].text;
  assert.match(text, /needs_confirm: submit @ https:\/\/example\.test/);
  assert.match(text, /Ask the user to approve/);
});

test("tool calls time out with an actionable error", async () => {
  const { frames, send, initialize } = harness({
    call: () => new Promise(() => {}),
    timeouts: { act: 25 },
  });
  await initialize();
  await send({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "act", arguments: { kind: "click", target: "#a" } },
  });
  const result = frames.find((frame) => frame.id === 9).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /EGO_MCP_TIMEOUT/);
});

test("cancelled requests still run but their response is dropped", async () => {
  let release;
  const pending = new Promise((resolve) => (release = resolve));
  const { frames, send, initialize } = harness({ call: () => pending });
  await initialize();
  const call = send({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "snapshot", arguments: {} },
  });
  await send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 10 },
  });
  release({ text: "late" });
  await call;
  assert.equal(
    frames.some((frame) => frame.id === 10),
    false,
  );
});

test("read-only calls retry once after a host disconnect; writes do not", async () => {
  let readCalls = 0;
  let writeCalls = 0;
  let reconnects = 0;
  const { frames, send, initialize } = harness({
    call: async (name) => {
      if (name === "snapshot") {
        readCalls += 1;
        if (readCalls === 1)
          throw Object.assign(new Error("gone"), {
            error_code: "EGO_TASK_HOST_DISCONNECTED",
          });
        return { text: "recovered" };
      }
      writeCalls += 1;
      throw Object.assign(new Error("gone"), {
        error_code: "EGO_TASK_HOST_DISCONNECTED",
      });
    },
    reconnect: async () => {
      reconnects += 1;
    },
  });
  await initialize();
  await send({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "snapshot", arguments: {} },
  });
  assert.equal(
    frames.find((frame) => frame.id === 11).result.isError,
    undefined,
  );
  assert.equal(reconnects, 1);
  assert.equal(readCalls, 2);
  await send({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "act", arguments: { kind: "click", target: "#a" } },
  });
  assert.equal(frames.find((frame) => frame.id === 12).result.isError, true);
  assert.equal(writeCalls, 1);
  assert.equal(reconnects, 1);
});

test("stdout carries protocol frames only and parse failures are JSON-RPC", async () => {
  const { frames, server, logs } = harness();
  await server.handleLine("{bad");
  assert.equal(frames.at(-1).error.code, -32700);
  assert.equal(logs.length, 0);
  for (const frame of frames) {
    assert.equal(frame.jsonrpc, "2.0");
    assert.ok(Object.hasOwn(frame, "id"));
  }
});
