// Standalone zero-dependency stdio JSON-RPC 2.0 MCP server for @cairn/3d-studio.

import fs from "node:fs";
import path from "node:path";

import {
  ASSEMBLY_MATERIALS,
  ASSEMBLY_PRESETS,
  ASSEMBLY_PRIMITIVES,
  ASSEMBLY_RIG_GROUPS,
  MAX_ASSEMBLY_PARTS,
  probeBlenderBridge,
  runBlenderAction,
} from "./blender-bridge.mjs";
import { probeBackends } from "./external-cli.mjs";
import { exportGlb, exportObj, exportStl } from "./exporters.mjs";
import {
  DEFAULT_H3_AUDIO_MODE,
  DEFAULT_H3_PRESET,
  H3_PRESET_ARGS,
  MAX_H3_FRAMES,
  MAX_H3_HEIGHT,
  MAX_H3_SHOTS,
  MAX_H3_WIDTH,
  MAX_H3_RENDER_TIMEOUT_MS,
  MIN_H3_DIM,
  MIN_H3_FRAMES,
  probeH3Engine,
  renderH3Storyboard,
} from "./h3-cinema.mjs";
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
  {
    name: "blender_probe",
    description:
      "Probe local Blender availability, arbitrary-script kill switch status, and 8-IOC supply-chain addon scan.",
    inputSchema: {
      type: "object",
      properties: {
        verifyVersion: { type: "boolean" },
      },
    },
  },
  {
    name: "blender_scene_info",
    description:
      "Inspect objects, materials, cameras, lights, and render engine in an isolated .blend file.",
    inputSchema: {
      type: "object",
      required: ["blendPath"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "blender_create_primitive",
    description:
      "Create a parametric primitive in a .blend file (creating the file if absent) inside exportRoot.",
    inputSchema: {
      type: "object",
      required: ["blendPath", "primitive"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
        primitive: {
          type: "string",
          enum: [
            "cube",
            "uv_sphere",
            "ico_sphere",
            "cylinder",
            "cone",
            "torus",
            "plane",
          ],
        },
        name: { type: "string", minLength: 1 },
        location: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        rotationEuler: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        scale: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        size: { type: "number", exclusiveMinimum: 0 },
        radius: { type: "number", exclusiveMinimum: 0 },
        depth: { type: "number", exclusiveMinimum: 0 },
        minorRadius: { type: "number", exclusiveMinimum: 0 },
        segments: { type: "integer", minimum: 3, maximum: 128 },
        rings: { type: "integer", minimum: 3, maximum: 128 },
        subdivisions: { type: "integer", minimum: 1, maximum: 5 },
      },
    },
  },
  {
    name: "blender_transform",
    description:
      "Set or offset location, Euler rotation, and scale of a named object in a .blend file.",
    inputSchema: {
      type: "object",
      required: ["blendPath", "objectName"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
        objectName: { type: "string", minLength: 1 },
        location: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        rotationEuler: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        scale: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        delta: { type: "boolean" },
      },
    },
  },
  {
    name: "blender_assign_pbr",
    description:
      "Assign or update a Principled BSDF PBR material on a mesh object in a .blend file.",
    inputSchema: {
      type: "object",
      required: ["blendPath", "objectName"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
        objectName: { type: "string", minLength: 1 },
        materialName: { type: "string", minLength: 1 },
        baseColor: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 4,
        },
        metallic: { type: "number", minimum: 0, maximum: 1 },
        roughness: { type: "number", minimum: 0, maximum: 1 },
        emissiveColor: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        emissiveStrength: { type: "number", minimum: 0, maximum: 100 },
      },
    },
  },
  {
    name: "blender_export_glb",
    description:
      "Export a .blend scene or selected objects to binary .glb inside exportRoot.",
    inputSchema: {
      type: "object",
      required: ["blendPath", "outputPath"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
        outputPath: { type: "string", minLength: 1 },
        selectedOnly: { type: "boolean" },
        objectNames: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        applyModifiers: { type: "boolean" },
      },
    },
  },
  {
    name: "blender_render_preview",
    description:
      "Render a bounded PNG preview image from a .blend file inside exportRoot.",
    inputSchema: {
      type: "object",
      required: ["blendPath", "outputPath"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
        outputPath: { type: "string", minLength: 1 },
        engine: {
          type: "string",
          enum: ["EEVEE", "WORKBENCH", "CYCLES"],
        },
        width: { type: "integer", minimum: 64, maximum: 1920 },
        height: { type: "integer", minimum: 64, maximum: 1080 },
        samples: { type: "integer", minimum: 1, maximum: 64 },
        cameraLocation: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        cameraTarget: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
      },
    },
  },
  {
    name: "blender_build_assembly",
    description:
      "Build a deterministic hard-surface PBR assembly in Blender from a built-in preset (mecha_raijin, spider_kumo, scifi_drone) and/or declarative parts with bevel, mirrorX, and semantic rigGroup hierarchy, exporting .blend, .glb, and optional auto-framed PNG preview.",
    inputSchema: {
      type: "object",
      required: ["blendPath", "glbPath"],
      properties: {
        blendPath: { type: "string", minLength: 1 },
        glbPath: { type: "string", minLength: 1 },
        previewPath: { type: "string", minLength: 1 },
        preset: {
          type: "string",
          enum: [...ASSEMBLY_PRESETS],
        },
        parts: {
          type: "array",
          maxItems: MAX_ASSEMBLY_PARTS,
          items: {
            type: "object",
            required: ["name", "primitive", "pos", "scale"],
            properties: {
              name: { type: "string", minLength: 1, maxLength: 56 },
              primitive: {
                type: "string",
                enum: [...ASSEMBLY_PRIMITIVES],
              },
              pos: {
                type: "array",
                items: { type: "number" },
                minItems: 3,
                maxItems: 3,
              },
              rot: {
                type: "array",
                items: { type: "number" },
                minItems: 3,
                maxItems: 3,
              },
              scale: {
                type: "array",
                items: { type: "number" },
                minItems: 3,
                maxItems: 3,
              },
              bevel: {
                type: "object",
                properties: {
                  width: { type: "number", minimum: 0, maximum: 0.25 },
                  segments: { type: "integer", minimum: 1, maximum: 6 },
                },
              },
              mirrorX: { type: "boolean" },
              rigGroup: {
                type: "string",
                enum: [...ASSEMBLY_RIG_GROUPS],
              },
              material: {
                type: "string",
                enum: [...ASSEMBLY_MATERIALS],
              },
            },
          },
        },
        preview: {
          type: "object",
          properties: {
            engine: {
              type: "string",
              enum: ["EEVEE", "WORKBENCH", "CYCLES"],
            },
            width: { type: "integer", minimum: 64, maximum: 1920 },
            height: { type: "integer", minimum: 64, maximum: 1080 },
            samples: { type: "integer", minimum: 1, maximum: 64 },
            cameraLocation: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
            },
            cameraTarget: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
            },
          },
        },
      },
    },
  },
  {
    name: "h3_doctor",
    description:
      "Probe MiniMax H3 (sfumato-ai/tela) neural cinema engine availability, version, GPU, and installed model checkpoints via tela doctor --json.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "h3_render_storyboard",
    description:
      "Render a 1-8 shot 3D storyboard (with optional FL2VA PNG/JPG/WEBP keyframes inside exportRoot) into an MP4 video with native 32kHz stereo audio via MiniMax H3 (tela).",
    inputSchema: {
      type: "object",
      required: ["shots", "outputPath"],
      properties: {
        shots: {
          type: "array",
          minItems: 1,
          maxItems: MAX_H3_SHOTS,
          items: {
            type: "object",
            required: ["prompt"],
            properties: {
              name: { type: "string", minLength: 1 },
              prompt: { type: "string", minLength: 1 },
              firstFrame: { type: "string", minLength: 1 },
              lastFrame: { type: "string", minLength: 1 },
              frames: {
                type: "integer",
                minimum: MIN_H3_FRAMES,
                maximum: MAX_H3_FRAMES,
              },
              seed: { type: "integer" },
            },
          },
        },
        outputPath: { type: "string", minLength: 1 },
        width: {
          type: "integer",
          minimum: MIN_H3_DIM,
          maximum: MAX_H3_WIDTH,
        },
        height: {
          type: "integer",
          minimum: MIN_H3_DIM,
          maximum: MAX_H3_HEIGHT,
        },
        audioMode: {
          type: "string",
          enum: ["generate", "none"],
          default: DEFAULT_H3_AUDIO_MODE,
        },
        preset: {
          type: "string",
          enum: Object.keys(H3_PRESET_ARGS),
          default: DEFAULT_H3_PRESET,
        },
        vramBudget: {
          type: "string",
          pattern: "^[0-9]+([mM][bB]|[gG][bB])$",
        },
        ramBudget: {
          type: "string",
          pattern: "^[0-9]+([mM][bB]|[gG][bB])$",
        },
        spillDir: { type: "string", minLength: 1 },
        timeoutMs: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: MAX_H3_RENDER_TIMEOUT_MS,
        },
      },
    },
  },
];

const BLENDER_TOOL_ACTION_MAP = Object.freeze({
  blender_scene_info: "scene_info",
  blender_create_primitive: "create_primitive",
  blender_transform: "transform",
  blender_assign_pbr: "assign_pbr",
  blender_export_glb: "export_glb",
  blender_render_preview: "render_preview",
  blender_build_assembly: "build_assembly",
});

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
  exportRoot = undefined,
  threeDir = undefined,
  env = process.env,
  execFileImpl = undefined,
  probeImpl = undefined,
  extraScanDirs = [],
} = {}) {
  const resolvedExportRoot =
    exportRoot || env?.CAIRN_3D_EXPORT_ROOT?.trim() || process.cwd();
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
        fs.mkdirSync(resolvedExportRoot, { recursive: true });
        const safePath = resolveSafeExportPath(resolvedExportRoot, args.path);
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
          relativePath: path.relative(
            fs.realpathSync(resolvedExportRoot),
            safePath,
          ),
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
      case "blender_probe": {
        return probeBlenderBridge({
          env,
          verifyVersion: Boolean(args.verifyVersion),
          extraScanDirs,
          probeImpl,
        });
      }
      case "h3_doctor": {
        return probeH3Engine({ env, execFileImpl });
      }
      case "h3_render_storyboard": {
        return renderH3Storyboard(args, {
          exportRoot: resolvedExportRoot,
          env,
          execFileImpl,
        });
      }
      default: {
        const blenderAction = BLENDER_TOOL_ACTION_MAP[name];
        if (blenderAction) {
          return runBlenderAction({
            action: blenderAction,
            params: args,
            exportRoot: resolvedExportRoot,
            env,
            execFileImpl,
            probeImpl,
            extraScanDirs,
          });
        }
        throw new RangeError(`Unknown tool: ${name}`);
      }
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
  exportRoot = undefined,
  threeDir = undefined,
  env = process.env,
  execFileImpl = undefined,
  registerSignals = true,
  onShutdown = undefined,
} = {}) {
  const handler = createStudioMcpHandler({
    scene,
    exportRoot,
    threeDir,
    env,
    execFileImpl,
  });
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
