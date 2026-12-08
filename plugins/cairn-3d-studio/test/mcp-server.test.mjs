import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const BIN_PATH = path.join(PKG_DIR, "bin", "cairn-3d-studio.mjs");

class RpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrChunks = [];

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => this.stderrChunks.push(c));
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout on ${method}`));
      }, 5_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
    );
  }

  async callTool(name, args = {}) {
    const resp = await this.request("tools/call", { name, arguments: args });
    assert.equal(
      resp.error,
      undefined,
      `Unexpected RPC error: ${JSON.stringify(resp.error)}`,
    );
    const text = resp.result.content[0].text;
    return {
      isError: Boolean(resp.result.isError),
      text,
      data: resp.result.isError ? null : JSON.parse(text),
    };
  }
}

test("CLI --version prints 0.1.0", async () => {
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, "--version"]);
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.on("error", reject);
    child.on("exit", (code) => {
      assert.equal(code, 0);
      resolve(stdout.trim());
    });
  });
  assert.equal(out, "0.1.0");
});

test("spawned stdio MCP server exposes all 17 tools, tests blender_probe, and exits cleanly on stdin EOF", async () => {
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-3d-mcp-"));
  const child = spawn(
    process.execPath,
    [BIN_PATH, "mcp", "--export-root", exportRoot],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CAIRN_3D_BLENDER_BIN: "/nonexistent/cairn-test-blender",
      },
    },
  );
  const rpc = new RpcClient(child);

  try {
    const init = await rpc.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "cairn-3d-studio");

    rpc.notify("notifications/initialized", {});
    const ping = await rpc.request("ping", {});
    assert.deepEqual(ping.result, {});

    const list = await rpc.request("tools/list", {});
    const toolNames = list.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 17);
    assert.deepEqual(toolNames, [
      "studio_create_primitive",
      "studio_boolean",
      "studio_set_material",
      "studio_inspect_scene",
      "studio_export_model",
      "studio_preview_control",
      "studio_probe_backends",
      "blender_probe",
      "blender_scene_info",
      "blender_create_primitive",
      "blender_transform",
      "blender_assign_pbr",
      "blender_export_glb",
      "blender_render_preview",
      "blender_build_assembly",
      "h3_doctor",
      "h3_render_storyboard",
    ]);

    // 1. studio_probe_backends
    const probe = await rpc.callTool("studio_probe_backends", {});
    assert.equal(probe.isError, false);
    assert.equal(probe.data.activeDefault, "builtin-csg");

    // 1b. blender_probe over MCP JSON-RPC
    const blenderProbe = await rpc.callTool("blender_probe", {});
    assert.equal(blenderProbe.isError, false);
    assert.equal(blenderProbe.data.available, false);
    assert.equal(blenderProbe.data.arbitraryScriptDisabled, true);
    assert.equal(blenderProbe.data.iocGuard.denylistCount, 8);
    assert.equal(blenderProbe.data.iocGuard.clean, true);

    // 2. studio_create_primitive
    const block = await rpc.callTool("studio_create_primitive", {
      id: "block",
      type: "box",
      params: { width: 2, height: 2, depth: 2 },
    });
    assert.equal(block.data.ok, true);

    const bore = await rpc.callTool("studio_create_primitive", {
      id: "bore",
      type: "cylinder",
      params: { radius: 0.4, height: 3, radialSegments: 16 },
    });
    assert.equal(bore.data.ok, true);

    // 3. studio_boolean
    const csg = await rpc.callTool("studio_boolean", {
      id: "drilled_block",
      op: "subtract",
      targetId: "block",
      toolId: "bore",
    });
    assert.equal(csg.data.ok, true);
    assert.equal(csg.data.manifold.isWatertight, true);

    // 4. studio_set_material
    const mat = await rpc.callTool("studio_set_material", {
      id: "drilled_block",
      name: "emerald_metal",
      baseColorFactor: [0.13, 0.77, 0.37, 1],
      metallicFactor: 0.9,
      roughnessFactor: 0.2,
    });
    assert.equal(mat.data.material.name, "emerald_metal");
    assert.equal(mat.data.material.metallicFactor, 0.9);

    // 5. studio_inspect_scene
    const inspect = await rpc.callTool("studio_inspect_scene", {});
    assert.equal(inspect.data.nodeCount, 1);
    assert.equal(inspect.data.nodes[0].id, "drilled_block");

    // 6. studio_export_model (glb, stl, obj + traversal rejection)
    const glbExport = await rpc.callTool("studio_export_model", {
      path: "parts/block.glb",
    });
    assert.equal(glbExport.data.format, "glb");
    assert.ok(fs.existsSync(glbExport.data.path));
    assert.equal(
      fs.readFileSync(glbExport.data.path).readUInt32LE(0),
      0x46546c67,
    );

    const stlExport = await rpc.callTool("studio_export_model", {
      path: "parts/block.stl",
    });
    assert.equal(stlExport.data.format, "stl");
    assert.equal(stlExport.data.bytes, 84 + 50 * inspect.data.totalTriangles);

    const objExport = await rpc.callTool("studio_export_model", {
      path: "parts/block.obj",
    });
    assert.equal(objExport.data.format, "obj");
    assert.ok(
      fs.readFileSync(objExport.data.path, "utf8").includes("o drilled_block"),
    );

    const badExport = await rpc.callTool("studio_export_model", {
      path: "../escape.glb",
    });
    assert.equal(badExport.isError, true);

    // 7. studio_preview_control (start, live fetch, load_demo, status, stop)
    const started = await rpc.callTool("studio_preview_control", {
      action: "start",
    });
    assert.equal(started.data.running, true);
    assert.match(started.data.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const glbResp = await fetch(`${started.data.url}/scene.glb`);
    assert.equal(glbResp.status, 200);
    const liveGlb = Buffer.from(await glbResp.arrayBuffer());
    assert.equal(liveGlb.readUInt32LE(0), 0x46546c67);

    const demoLoaded = await rpc.callTool("studio_preview_control", {
      action: "load_demo",
    });
    assert.equal(demoLoaded.data.nodeCount, 4);

    const status = await rpc.callTool("studio_preview_control", {
      action: "status",
    });
    assert.equal(status.data.running, true);

    const stopped = await rpc.callTool("studio_preview_control", {
      action: "stop",
    });
    assert.equal(stopped.data.running, false);

    // Re-start preview right before stdin EOF to verify clean teardown leaves 0 lingering servers
    const restarted = await rpc.callTool("studio_preview_control", {
      action: "start",
    });
    assert.equal(restarted.data.running, true);

    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("MCP server hung on stdin EOF")),
        1500,
      );
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    child.stdin.end();
    const { code, signal } = await exitPromise;
    assert.equal(code, 0);
    assert.equal(signal, null);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});

test("stdio JSON-RPC tools/call dispatches blender_build_assembly and surfaces validation errors", async () => {
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-3d-mcp-asm-"));
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-3d-stub-"));
  const stubBin = path.join(stubDir, "blender-stub.mjs");
  const argsLogPath = path.join(stubDir, "invoked-args.json");

  fs.writeFileSync(
    stubBin,
    `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("Blender 4.2.0\\n");
  process.exit(0);
}
const sepIdx = args.indexOf("--");
const payloadPath = args[sepIdx + 1];
const payload = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify({ args, action: payload.action, preset: payload.params.preset ?? null }));
const out = {
  ok: true,
  action: payload.action,
  preset: payload.params.preset ?? null,
  parts: 87,
  verts: 100,
  polys: 50,
  tris: 100,
  glbBytes: 512,
  previewBytes: 0,
  previewEngine: null,
};
process.stdout.write(\`\\nCAIRN_BLENDER_JSON_START_\${payload.sentinelNonce}\\n\${JSON.stringify(out)}\\nCAIRN_BLENDER_JSON_END_\${payload.sentinelNonce}\\n\`);
`,
    { mode: 0o755 },
  );

  const child = spawn(
    process.execPath,
    [BIN_PATH, "mcp", "--export-root", exportRoot],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CAIRN_3D_BLENDER_BIN: stubBin,
      },
    },
  );
  const rpc = new RpcClient(child);

  try {
    await rpc.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0" },
    });
    rpc.notify("notifications/initialized", {});

    // 1. Validation errors over real stdio JSON-RPC tools/call
    const badPreset = await rpc.callTool("blender_build_assembly", {
      blendPath: "asm/bad.blend",
      glbPath: "asm/bad.glb",
      preset: "nonexistent_preset",
    });
    assert.equal(badPreset.isError, true);
    assert.match(badPreset.text, /Unsupported assembly preset/);

    const reservedPart = await rpc.callTool("blender_build_assembly", {
      blendPath: "asm/bad.blend",
      glbPath: "asm/bad.glb",
      parts: [
        {
          name: "torso",
          primitive: "box",
          pos: [0, 0, 0],
          scale: [1, 1, 1],
        },
      ],
    });
    assert.equal(reservedPart.isError, true);
    assert.match(reservedPart.text, /reserved/);

    const longMirrorPart = await rpc.callTool("blender_build_assembly", {
      blendPath: "asm/bad.blend",
      glbPath: "asm/bad.glb",
      parts: [
        {
          name: "x".repeat(60),
          primitive: "box",
          pos: [0, 0, 0],
          scale: [1, 1, 1],
          mirrorX: true,
        },
      ],
    });
    assert.equal(longMirrorPart.isError, true);
    assert.match(longMirrorPart.text, /must match/);

    // 2. Valid blender_build_assembly dispatch over stdio JSON-RPC tools/call
    const valid = await rpc.callTool("blender_build_assembly", {
      blendPath: "asm/drone.blend",
      glbPath: "asm/drone.glb",
      preset: "scifi_drone",
    });
    assert.equal(valid.isError, false);
    assert.equal(valid.data.ok, true);
    assert.equal(valid.data.action, "build_assembly");
    assert.equal(valid.data.preset, "scifi_drone");
    assert.equal(valid.data.iocClean, true);
    assert.equal(valid.data.blendPath, "asm/drone.blend");
    assert.equal(valid.data.glbPath, "asm/drone.glb");

    const invoked = JSON.parse(fs.readFileSync(argsLogPath, "utf8"));
    assert.equal(invoked.action, "build_assembly");
    assert.equal(invoked.preset, "scifi_drone");
    assert.deepEqual(invoked.args.slice(0, 6), [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
    ]);

    child.stdin.end();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("MCP server hung on stdin EOF")),
        1500,
      );
      child.once("exit", (code) => {
        clearTimeout(timer);
        assert.equal(code, 0);
        resolve();
      });
    });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(exportRoot, { recursive: true, force: true });
    fs.rmSync(stubDir, { recursive: true, force: true });
  }
});
