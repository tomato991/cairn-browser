import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FrameReader,
  negotiateProtocolVersion,
  parseFrame,
  validateSchema,
} from "../../dist/src/mcp/protocol.js";
import { TOOLS } from "../../dist/src/mcp/tools.js";

test("frame reader handles partial, multiple and CRLF frames", () => {
  const reader = new FrameReader();
  assert.deepEqual(reader.push('{"a":1}\n{"b"'), ['{"a":1}']);
  assert.deepEqual(reader.push(":2}\n"), ['{"b":2}']);
  assert.deepEqual(reader.push('{"c":3}\r\n'), ['{"c":3}']);
  assert.equal(reader.end(), undefined);
  assert.deepEqual(reader.push("tail"), []);
  assert.equal(reader.end(), "tail");
});

test("parseFrame rejects malformed JSON-RPC", () => {
  assert.equal(parseFrame("{").response.error.code, -32700);
  assert.equal(parseFrame("[]").response.error.code, -32600);
  assert.equal(parseFrame('"x"').response.error.code, -32600);
  assert.equal(
    parseFrame('{"jsonrpc":"1.0","method":"x"}').response.error.code,
    -32600,
  );
  assert.equal(
    parseFrame('{"jsonrpc":"2.0","id":{},"method":"x"}').response.error.code,
    -32600,
  );
  assert.equal(
    parseFrame('{"jsonrpc":"2.0","id":1}').response.error.code,
    -32600,
  );
  const ok = parseFrame('{"jsonrpc":"2.0","id":1,"method":"m","params":{}}');
  assert.equal(ok.ok, true);
  assert.equal(ok.message.method, "m");
  const notification = parseFrame(
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
  );
  assert.equal(notification.ok, true);
});

test("protocol version negotiation echoes supported values only", () => {
  for (const version of ["2025-06-18", "2025-03-26", "2024-11-05"])
    assert.equal(negotiateProtocolVersion(version), version);
  assert.equal(negotiateProtocolVersion("2099-01-01"), "2025-06-18");
  assert.equal(negotiateProtocolVersion(undefined), "2025-06-18");
});

test("schema validation covers required, enum, ranges and arrays", () => {
  const schema = {
    type: "object",
    properties: {
      action: { type: "string", enum: ["a", "b"] },
      count: { type: "integer", minimum: 1, maximum: 3 },
      fields: { type: "array", maxItems: 2, items: { type: "string" } },
    },
    required: ["action"],
    additionalProperties: false,
  };
  assert.equal(validateSchema(schema, { action: "a", count: 2 }), null);
  assert.match(validateSchema(schema, { count: 2 }), /action is required/);
  assert.match(validateSchema(schema, { action: "z" }), /must be one of/);
  assert.match(validateSchema(schema, { action: "a", count: 4 }), /<= 3/);
  assert.match(
    validateSchema(schema, { action: "a", extra: 1 }),
    /not allowed/,
  );
  assert.match(
    validateSchema(schema, { action: "a", fields: ["a", "b", "c"] }),
    /at most 2/,
  );
});

test("threejs_devtools schema validates actions, numeric bounds, and closed objects", () => {
  const tool = TOOLS.find((t) => t.name === "threejs_devtools");
  assert.ok(tool);
  assert.equal(validateSchema(tool.inputSchema, { action: "detect" }), null);
  assert.equal(
    validateSchema(tool.inputSchema, {
      action: "inspect",
      maxNodes: 200,
      maxDepth: 12,
    }),
    null,
  );
  assert.equal(
    validateSchema(tool.inputSchema, {
      action: "material_patch",
      targetName: "HeroCube",
      material: { color: "#ff8800", roughness: 0.4, metalness: 0.9 },
    }),
    null,
  );
  assert.equal(
    validateSchema(tool.inputSchema, {
      action: "camera_pose",
      position: [1, 2, 3],
      lookAt: [0, 0, 0],
      fov: 45,
    }),
    null,
  );
  assert.equal(
    validateSchema(tool.inputSchema, {
      action: "studio_action",
      studioOp: "set_hud",
      visible: false,
    }),
    null,
  );
  assert.match(
    validateSchema(tool.inputSchema, { action: "invalid_action" }),
    /must be one of/,
  );
  assert.match(
    validateSchema(tool.inputSchema, { action: "inspect", maxNodes: 501 }),
    /<= 500/,
  );
  assert.match(
    validateSchema(tool.inputSchema, { action: "detect", unknownField: 1 }),
    /not allowed/,
  );
});
