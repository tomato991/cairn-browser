// Standalone zero-dependency stdio JSON-RPC 2.0 MCP server for @cairn/3d-studio.

import fs from "node:fs";
import path from "node:path";

import { probeBackends } from "./external-cli.mjs";
import { exportGlb, exportObj, exportStl } from "./exporters.mjs";
import { resolveSafeExportPath } from "./path-guard.mjs";
import { createPreviewServer } from "./preview-server.mjs";
import { loadDemoScene, StudioScene } from "./scene.mjs";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL = "2025-06-18";
const SERVER_INFO = { name: "cairn-3d-studio", version: "0.1.0" };
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const MCP_TOOLS = [
  {
    name: "studio_create_primitive",
    description:
      "Create or replace a named parametric 3D primitive (box, sphere, cylinder, cone, torus, extrude) in the studio scene.",
    inputSchema: {
      type: "object",
      required: ["id", "type"],
      properties: {
        id: { type: "string", minLength: 1 },
        type: {
          type: "string",
          enum: ["box", "sphere", "cylinder", "cone", "torus", "extrude"],
        },
        params: { type: "object" },
        transform: {
          type: "object",
          properties: {
            position: { type: "array", items: { type: "number" } },
            rotation: { type: "array", items: { type: "number" } },
            rotationDeg: { type: "array", items: { type: "number" } },
            scale: { type: "array", items: { type: "number" } },
          },
        },
        material: {
          type: "object",
          properties: {
            name: { type: "string" },
            baseColorFactor: { type: "array", items: { type: "number" } },
            metallicFactor: { type: "number" },
            roughnessFactor: { type: "number" },
            emissiveFactor: { type: "array", items: { type: "number" } },
          },
        },
      },
    },
  },
  {
    name: "studio_boolean",
    description:
      "Run a pure-JS BSP Boolean CSG operation (union, subtract, intersect) between two scene nodes.",
    inputSchema: {
      type: "object",
      required: ["id", "op", "targetId", "toolId"],
      properties: {
        id: { type: "string", minLength: 1 },
        op: { type: "string", enum: ["union", "subtract", "intersect"] },
        targetId: { type: "string", minLength: 1 },
        toolId: { type: "string", minLength: 1 },
        material: { type: "object" },
        removeInputs: { type: "boolean" },
      },
    },
  },
  {
    name: "studio_set_material",
    description:
      "Update glTF PBR material properties on an existing scene node.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1 },
        name: { type: "string" },
        baseColorFactor: { type: "array", items: { type: "number" } },
        metallicFactor: { type: "number" },
        roughnessFactor: { type: "number" },
        emissiveFactor: { type: "array", items: { type: "number" } },
      },
    },
  },
  {
    name: "studio_inspect_scene",
    description:
      "Inspect current scene nodes, triangle/vertex counts, AABB, signed volumes, manifold stats, and preview server status.",
    inputSchema: {
      type: "object",
      properties: {
        loadDemo: { type: "boolean" },
      },
    },
  },
  {
    name: "studio_export_model",
    description:
      "Export the scene (or a specific node) to .glb, .stl, or .obj inside the canonical export root.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1 },
        format: { type: "string", enum: ["glb", "stl", "obj"] },
        nodeId: { type: "string" },
      },
    },
  },
  {
    name: "studio_preview_control",
    description:
      "Start, stop, inspect, or load the demo assembly in the loopback-only WebGL2 preview studio server.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["start", "stop", "status", "load_demo"],
        },
        threeDir: { type: "string" },
      },
    },
  },
  {
    name: "studio_probe_backends",
    description:
      "Probe optional external Forma and Blender CLI binaries and builtin-csg fallback status.",
    inputSchema: {
      type: "object",
      properties: {
        verifyVersion: { type: "boolean" },
      },
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message, data = undefined) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

/**
 * Create a stateful MCP tool handler bound to a StudioScene and export root.
 */
export function createStudioMcpHandler({
  scene = new StudioScene(),
  exportRoot = process.cwd(),
  threeDir = undefined,
  env = process.env,
} = {}) {
  let preview = null;

  function previewState() {
    if (!preview) {
      return {
        running: false,
        url: null,
        port: null,
        revision: scene.revision,
        sseEndpoint: null,
        threeAdapterAvailable: false,
      };
    }
    return {
      running: true,
      url: preview.url,
      port: preview.port,
      revision: scene.revision,
      sseEndpoint: `${preview.url}/events`,
      threeAdapterAvailable: preview.threeAdapterAvailable,
    };
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case "studio_create_primitive": {
        const node = scene.addPrimitive(
          args.id,
          args.type,
          args.params ?? {},
          args.transform ?? {},
          args.material,
        );
        return {
          ok: true,
          id: node.id,
          kind: node.kind,
          revision: scene.revision,
        };
      }
      case "studio_boolean": {
        const node = scene.booleanOp({
          id: args.id,
          op: args.op,
          targetId: args.targetId,
          toolId: args.toolId,
          material: args.material,
          removeInputs: args.removeInputs ?? true,
        });
        const inspection = scene.inspect().nodes.find((n) => n.id === node.id);
        return {
          ok: true,
          id: node.id,
          op: args.op,
          revision: scene.revision,
          triangleCount: inspection?.triangleCount ?? 0,
          signedVolume: inspection?.signedVolume ?? 0,
          manifold: inspection?.manifold,
        };
      }
      case "studio_set_material": {
        const { id, ...patch } = args;
        const node = scene.setMaterial(id, patch);
        return {
          ok: true,
          id: node.id,
          material: node.material,
          revision: scene.revision,
        };
      }
      case "studio_inspect_scene": {
        if (args.loadDemo) {
          loadDemoScene(scene);
        }
        return {
          ...scene.inspect(),
          preview: previewState(),
        };
      }
      case "studio_export_model": {
        fs.mkdirSync(exportRoot, { recursive: true });
        const safePath = resolveSafeExportPath(exportRoot, args.path);
        const ext = path.extname(safePath).slice(1).toLowerCase();
        const format = (args.format ?? ext).toLowerCase();
        if (format !== ext) {
          throw new RangeError(
            `Requested format '${format}' does not match extension '.${ext}'`,
          );
        }

        const target = args.nodeId
          ? {
              toLocalNodes: () => scene.toLocalNodes(args.nodeId),
              toWorldMeshes: () => scene.toWorldMeshes(args.nodeId),
            }
          : scene;

        let payload;
        if (format === "glb") {
          payload = exportGlb(target);
        } else if (format === "stl") {
          payload = exportStl(target);
        } else if (format === "obj") {
          payload = Buffer.from(exportObj(target), "utf8");
        } else {
          throw new RangeError(`Unsupported export format: ${format}`);
        }

        fs.mkdirSync(path.dirname(safePath), { recursive: true });
        fs.writeFileSync(safePath, payload);
        return {
          ok: true,
          path: safePath,
          relativePath: path.relative(fs.realpathSync(exportRoot), safePath),
          format,
          bytes: payload.byteLength,
        };
      }
      case "studio_preview_control": {
        const action = args.action;
        if (action === "load_demo") {
          loadDemoScene(scene);
          return {
            ok: true,
            action,
            ...previewState(),
            nodeCount: scene.nodes.size,
          };
        }
        if (action === "start") {
          if (!preview) {
            preview = await createPreviewServer({
              scene,
              threeDir: args.threeDir ?? threeDir,
            });
          }
          return { ok: true, action, ...previewState() };
        }
        if (action === "stop") {
          if (preview) {
            await preview.close();
            preview = null;
          }
          return { ok: true, action, ...previewState() };
        }
        if (action === "status") {
          return { ok: true, action, ...previewState() };
        }
        throw new RangeError(`Unsupported preview action: ${action}`);
      }
      case "studio_probe_backends": {
        return probeBackends({
          env,
          verifyVersion: Boolean(args.verifyVersion),
        });
      }
      default:
        throw new RangeError(`Unknown tool: ${name}`);
    }
  }

  async function close() {
    if (preview) {
      await preview.close();
      preview = null;
    }
  }

  return {
    scene,
    callTool,
    close,
    get preview() {
      return preview;
    },
  };
}

/**
 * Start the newline-delimited JSON-RPC 2.0 MCP server over stdio.
 * Writes strictly JSON-RPC frames to stdout and diagnostics to stderr.
 */
export function startMcpStdioServer({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  scene = new StudioScene(),
  exportRoot = process.cwd(),
  threeDir = undefined,
  env = process.env,
  registerSignals = true,
  onShutdown = undefined,
} = {}) {
  const handler = createStudioMcpHandler({ scene, exportRoot, threeDir, env });
  let buffer = "";
  let queue = Promise.resolve();
  let closing = false;

  const writeFrame = (msg) => {
    if (!stdout.writableEnded && !stdout.destroyed) {
      stdout.write(`${JSON.stringify(msg)}\n`);
    }
  };

  const logErr = (msg) => {
    if (stderr && !stderr.writableEnded && !stderr.destroyed) {
      stderr.write(`[cairn-3d-studio] ${msg}\n`);
    }
  };

  async function handleMessage(msg) {
    if (
      !msg ||
      typeof msg !== "object" ||
      Array.isArray(msg) ||
      msg.jsonrpc !== "2.0"
    ) {
      writeFrame(rpcError(null, -32600, "Invalid Request"));
      return;
    }
    const hasId = Object.hasOwn(msg, "id");
    const id = msg.id;
    const method = msg.method;
    const params = msg.params ?? {};

    if (!hasId) {
      // Notifications (e.g. notifications/initialized) require no reply.
      return;
    }

    try {
      if (method === "initialize") {
        const reqVer = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(reqVer)
          ? reqVer
          : LATEST_PROTOCOL;
        writeFrame(
          rpcResult(id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          }),
        );
        return;
      }
      if (method === "ping") {
        writeFrame(rpcResult(id, {}));
        return;
      }
      if (method === "tools/list") {
        writeFrame(rpcResult(id, { tools: MCP_TOOLS }));
        return;
      }
      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (
          typeof toolName !== "string" ||
          !MCP_TOOLS.some((t) => t.name === toolName)
        ) {
          writeFrame(rpcError(id, -32602, `Unknown tool: ${toolName}`));
          return;
        }
        try {
          const result = await handler.callTool(toolName, toolArgs);
          writeFrame(
            rpcResult(id, {
              content: [
                { type: "text", text: JSON.stringify(result, null, 2) },
              ],
              isError: false,
            }),
          );
        } catch (err) {
          writeFrame(
            rpcResult(id, {
              content: [{ type: "text", text: err?.message ?? String(err) }],
              isError: true,
            }),
          );
        }
        return;
      }
      writeFrame(rpcError(id, -32601, `Method not found: ${method}`));
    } catch (err) {
      logErr(`Internal error on ${method}: ${err?.message ?? err}`);
      writeFrame(rpcError(id, -32603, err?.message ?? "Internal error"));
    }
  }

  function enqueueLine(line) {
    queue = queue.then(async () => {
      if (closing) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeFrame(rpcError(null, -32700, "Parse error: invalid JSON"));
        return;
      }
      await handleMessage(parsed);
    });
  }

  async function shutdown() {
    if (closing) return;
    closing = true;
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    try {
      await queue;
    } catch {
      // Ignore pending line errors on shutdown.
    }
    await handler.close();
    if (typeof onShutdown === "function") {
      onShutdown();
    }
  }

  const onSignal = () => {
    shutdown().catch((err) => logErr(err?.message ?? String(err)));
  };

  if (registerSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  stdin.setEncoding("utf8");
  stdin.on("data", (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) {
      logErr("Frame exceeded max bytes; resetting buffer");
      buffer = "";
      writeFrame(rpcError(null, -32600, "Frame exceeds maximum size"));
      return;
    }
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "").trim();
      if (line) enqueueLine(line);
    }
  });

  const onEnd = () => {
    const tail = buffer.replace(/\r$/, "").trim();
    buffer = "";
    if (tail) enqueueLine(tail);
    shutdown().catch((err) => logErr(err?.message ?? String(err)));
  };
  stdin.once("end", onEnd);
  stdin.once("close", onEnd);

  return {
    handler,
    shutdown,
  };
}
