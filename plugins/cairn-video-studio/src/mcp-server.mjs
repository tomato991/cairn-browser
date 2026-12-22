// Standalone zero-dependency stdio JSON-RPC 2.0 MCP server for @cairn/video-studio.

import fs from "node:fs";
import path from "node:path";

import {
  AUDIO_MODES,
  HUD_POSITIONS,
  JSON_EXTENSIONS,
  MAX_SPEED,
  MIN_SPEED,
  parsePhaseEvents,
  probeMediaFile,
  renderEdl,
} from "./edl-engine.mjs";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  MAX_RENDER_TIMEOUT_MS,
  TOOL_SPECS,
  resolveToolBinary,
  runExternalCli,
} from "./external-cli.mjs";
import { getCameraCraftPlaybook, validateCameraPlan } from "./camera-craft.mjs";
import {
  getFightDirectorPlaybook,
  validateFightManifest,
} from "./fight-director.mjs";
import {
  BLOCKED_HYPERFRAMES_SUBCOMMANDS,
  HYPERFRAMES_FORMATS,
  HYPERFRAMES_QUALITIES,
  HYPERFRAMES_TEMPLATES,
  HYPERFRAMES_VALIDATE_MODES,
  assertAllowedHyperframesAction,
  probeHyperframes,
  renderHyperframesComposition,
  scaffoldHyperframesComposition,
  validateHyperframesComposition,
} from "./hyperframes-bridge.mjs";
import { renderWithFallback } from "./remotion-engine.mjs";
import { resolveExportRoot, resolveSafeExportPath } from "./path-guard.mjs";

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL = "2025-06-18";
const SERVER_INFO = { name: "cairn-video-studio", version: "0.1.0" };
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const MCP_TOOLS = [
  {
    name: "video_doctor",
    description:
      "Probe ffmpeg, ffprobe, and HyperFrames (hyperframes doctor) availability, versions, required check status, and exportRoot security config.",
    inputSchema: {
      type: "object",
      properties: {
        verifyVersion: { type: "boolean" },
      },
    },
  },
  {
    name: "video_inspect",
    description:
      "Inspect a media file (.mp4/.mkv/.mov/.webm/.wav/.aac/.m4a) via ffprobe or parse a Cairn phase_events.json timeline inside exportRoot.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1 },
        totalDurationSec: { type: "number", exclusiveMinimum: 0 },
        defaultSpeed: {
          type: "number",
          minimum: MIN_SPEED,
          maximum: MAX_SPEED,
        },
        phaseSpeeds: { type: "object" },
      },
    },
  },
  {
    name: "video_render_edl",
    description:
      "Compile Cairn phase_events.json or explicit EDL segments (speed 0.25..200x) into deterministic FFmpeg filtergraphs with .ass HUD overlay, optional HyperFrames alpha overlay compositing, and sync/mute/replace/align-external audio.",
    inputSchema: {
      type: "object",
      required: ["inputPath", "outputPath"],
      properties: {
        inputPath: { type: "string", minLength: 1 },
        outputPath: { type: "string", minLength: 1 },
        phaseEventsPath: { type: "string", minLength: 1 },
        phaseEvents: { type: "object" },
        phaseSpeeds: { type: "object" },
        defaultSpeed: {
          type: "number",
          minimum: MIN_SPEED,
          maximum: MAX_SPEED,
        },
        totalDurationSec: { type: "number", exclusiveMinimum: 0 },
        segments: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["startSec", "endSec"],
            properties: {
              startSec: { type: "number", minimum: 0 },
              endSec: { type: "number", exclusiveMinimum: 0 },
              speed: {
                type: "number",
                minimum: MIN_SPEED,
                maximum: MAX_SPEED,
              },
              label: { type: "string" },
              mute: { type: "boolean" },
            },
          },
        },
        hud: {
          type: ["object", "boolean"],
          properties: {
            enabled: { type: "boolean" },
            position: { type: "string", enum: [...HUD_POSITIONS] },
            fontSize: { type: "integer", minimum: 12, maximum: 120 },
            intervalSec: { type: "number", exclusiveMinimum: 0 },
            showWallClock: { type: "boolean" },
            showMultiplier: { type: "boolean" },
            showLabel: { type: "boolean" },
            playResX: { type: "integer", minimum: 320, maximum: 7680 },
            playResY: { type: "integer", minimum: 240, maximum: 4320 },
          },
        },
        overlays: {
          type: "array",
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string", minLength: 1 },
              startSec: { type: "number", minimum: 0 },
              durationSec: { type: "number", exclusiveMinimum: 0 },
              x: { type: "number" },
              y: { type: "number" },
              alpha: { type: "number", exclusiveMinimum: 0, maximum: 1 },
            },
          },
        },
        audio: {
          type: "object",
          properties: {
            mode: { type: "string", enum: [...AUDIO_MODES] },
            externalAudioPath: { type: "string", minLength: 1 },
            externalAudioOffsetSec: { type: "number" },
            maxAtempoSpeed: { type: "number", minimum: 1, maximum: MAX_SPEED },
          },
        },
        fps: { type: "number", exclusiveMinimum: 0, maximum: 120 },
        videoCodec: { type: "string", minLength: 1 },
        crf: { type: "integer", minimum: 0, maximum: 51 },
        preset: { type: "string", minLength: 1 },
        dryRun: { type: "boolean" },
        hasInputAudio: { type: "boolean" },
        timeoutMs: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: MAX_RENDER_TIMEOUT_MS,
        },
      },
    },
  },
  {
    name: "video_render_hyperframes",
    description:
      "Scaffold (blank, title-card, lower-third, broadcast-hud), validate (check/lint), and locally render Apache-2.0 HyperFrames HTML/CSS/JS compositions inside exportRoot.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["render", "scaffold", "validate", "scaffold_and_render"],
          default: "render",
        },
        compositionPath: { type: "string", minLength: 1 },
        compositionDir: { type: "string", minLength: 1 },
        outputPath: { type: "string", minLength: 1 },
        template: { type: "string", enum: [...HYPERFRAMES_TEMPLATES] },
        title: { type: "string" },
        subtitle: { type: "string" },
        badge: { type: "string" },
        durationSec: { type: "number", exclusiveMinimum: 0 },
        width: { type: "integer", minimum: 64, maximum: 7680 },
        height: { type: "integer", minimum: 64, maximum: 4320 },
        files: {
          type: "object",
          properties: {
            html: { type: "string" },
            css: { type: "string" },
            js: { type: "string" },
          },
        },
        useCliInit: { type: "boolean" },
        mode: { type: "string", enum: [...HYPERFRAMES_VALIDATE_MODES] },
        validate: { type: "boolean" },
        fps: { type: "number", minimum: 1, maximum: 120 },
        quality: { type: "string", enum: [...HYPERFRAMES_QUALITIES] },
        format: { type: "string", enum: [...HYPERFRAMES_FORMATS] },
        workers: { type: "integer", minimum: 1, maximum: 32 },
        noBrowserGpu: { type: "boolean" },
        framesCacheDir: { type: "string", minLength: 1 },
        variables: { type: "object" },
        dryRun: { type: "boolean" },
        timeoutMs: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: MAX_RENDER_TIMEOUT_MS,
        },
      },
    },
  },
  {
    name: "video_render_remotion",
    description:
      "Render TSX with Remotion by default or explicitly opt into ZeroChrome with balanced/exact fidelity checks and real-engine fallback reporting.",
    inputSchema: {
      type: "object",
      required: ["entry", "comp", "output"],
      properties: {
        entry: { type: "string", minLength: 1 },
        comp: { type: "string", minLength: 1 },
        output: { type: "string", minLength: 1 },
        engine: {
          type: "string",
          enum: ["remotion", "zerochrome"],
          default: "remotion",
        },
        fidelity: {
          type: "string",
          enum: ["balanced", "exact"],
          default: "balanced",
        },
        codec: { type: "string", minLength: 1 },
        props: { type: "object" },
        frame: { type: "integer", minimum: 0 },
        fonts: { type: "array", items: { type: "string" } },
        width: { type: "integer", minimum: 64, maximum: 7680 },
        height: { type: "integer", minimum: 64, maximum: 4320 },
        fps: { type: "string", minLength: 1 },
        frames: { type: "integer", minimum: 1 },
        duration: { type: "number", exclusiveMinimum: 0 },
        timeoutMs: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: MAX_RENDER_TIMEOUT_MS,
        },
      },
    },
  },
  {
    name: "fight_director_get_playbook",
    description:
      "Return the bundled cairn-fight-director SKILL playbook and decoupled From-Zero 3D + MiniMax-H3 combat contract for autonomous AI agents inside Cairn Browser.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "fight_director_validate_manifest",
    description:
      "Deterministically validate an AI agent's authored 7-still H3-Image + 5-shot H3 FL2VA combat manifest against cairn-fight-director zero-blooper laws before GPU rendering.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        manifest: { type: "object" },
        imax_stills: { type: "array" },
        fl2va_shots: { type: "array" },
      },
    },
  },
  {
    name: "camera_craft_get_playbook",
    description:
      "Return the bundled cairn-camera-craft SKILL playbook, 22-move catalog, universal slot grammar, and engine profile contracts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "camera_craft_validate_plan",
    description:
      "Deterministically validate an engine-agnostic camera plan (contiguous segments, 1 primary move per segment, 4-part fields, firstFrame/referenceImages mutual exclusion, aspectRatio binding, and engine limits).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        plan: { type: "object" },
        engineProfile: {
          type: "string",
          enum: [
            "minimax_h3_fl2va",
            "cloud_long_take",
            "cloud_continuation",
            "keyframe_image",
          ],
        },
        segments: { type: "array" },
        firstFrame: { type: "string" },
        lastFrame: { type: "string" },
        referenceImages: { type: "array" },
        aspectRatio: { type: "string" },
        rerollCount: { type: "integer", minimum: 0 },
        negativePrompt: { type: "string" },
        avoid: { type: "array" },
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

async function probeFfmpegBinary(tool, { env, execFileImpl, verifyVersion }) {
  const allowVirtualMock = typeof execFileImpl === "function";
  const resolved = resolveToolBinary(tool, { env, allowVirtualMock });
  if (!resolved.available || !resolved.path) {
    return {
      available: false,
      path: null,
      source: resolved.source,
      version: null,
      reason: resolved.reason ?? `${tool} binary unavailable`,
      installHint: resolved.installHint ?? TOOL_SPECS[tool].installHint,
    };
  }
  if (!verifyVersion) {
    return {
      available: true,
      path: resolved.path,
      source: resolved.source,
      version: null,
      reason: null,
    };
  }
  try {
    const res = await runExternalCli(tool, ["-version"], {
      env,
      execFileImpl,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    });
    const firstLine =
      res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) ?? "unknown";
    return {
      available: true,
      path: resolved.path,
      source: resolved.source,
      version: firstLine,
      reason: null,
    };
  } catch (err) {
    return {
      available: false,
      path: resolved.path,
      source: resolved.source,
      version: null,
      reason: err?.message ?? `${tool} version probe failed`,
      installHint: TOOL_SPECS[tool].installHint,
    };
  }
}

/**
 * Create a stateful MCP tool handler bound to `exportRoot` and optional `execFileImpl`.
 */
export function createVideoMcpHandler({
  exportRoot = undefined,
  env = process.env,
  execFileImpl = undefined,
} = {}) {
  const resolvedExportRoot = resolveExportRoot({ exportRoot, env });

  async function callTool(name, args = {}) {
    switch (name) {
      case "video_doctor": {
        const verifyVersion =
          args?.verifyVersion === undefined
            ? true
            : Boolean(args.verifyVersion);
        const [ffmpeg, ffprobe, hyperframes] = await Promise.all([
          probeFfmpegBinary("ffmpeg", { env, execFileImpl, verifyVersion }),
          probeFfmpegBinary("ffprobe", { env, execFileImpl, verifyVersion }),
          probeHyperframes({ env, execFileImpl }),
        ]);
        return {
          ok: ffmpeg.available && ffprobe.available && hyperframes.ok,
          exportRoot: resolvedExportRoot,
          ffmpeg,
          ffprobe,
          hyperframes,
          security: {
            zeroShell: true,
            blockedHyperframesSubcommands: [...BLOCKED_HYPERFRAMES_SUBCOMMANDS],
            hyperframesSkipSkills: true,
            hyperframesTelemetryDisabled: true,
          },
        };
      }
      case "video_inspect": {
        const targetPath = args?.path ?? args?.inputPath;
        if (typeof targetPath !== "string" || !targetPath.trim()) {
          throw new RangeError("path must be a non-empty relative path");
        }
        if (targetPath.trim().toLowerCase().endsWith(".json")) {
          fs.mkdirSync(resolvedExportRoot, { recursive: true });
          const realRoot = fs.realpathSync(resolvedExportRoot);
          const safeJson = resolveSafeExportPath(realRoot, targetPath, {
            allowedExtensions: JSON_EXTENSIONS,
          });
          if (!fs.existsSync(safeJson) || !fs.statSync(safeJson).isFile()) {
            throw new Error(
              `JSON timeline file does not exist inside exportRoot: ${targetPath}`,
            );
          }
          const parsed = parsePhaseEvents(fs.readFileSync(safeJson, "utf8"), {
            allowOpenTail: true,
            phaseSpeeds: args?.phaseSpeeds,
            defaultSpeed: args?.defaultSpeed ?? 1.0,
            totalDurationSec: args?.totalDurationSec,
          });
          return {
            kind: "phase_events",
            path: path.relative(realRoot, safeJson),
            eventCount: parsed.events.length,
            events: parsed.events,
            segments: parsed.segments,
          };
        }
        return probeMediaFile(targetPath, {
          exportRoot: resolvedExportRoot,
          env,
          execFileImpl,
        });
      }
      case "video_render_edl": {
        return renderEdl(args, {
          exportRoot: resolvedExportRoot,
          env,
          execFileImpl,
        });
      }
      case "video_render_hyperframes": {
        if (args?.subcommand !== undefined) {
          assertAllowedHyperframesAction(args.subcommand);
        }
        const action = args?.action ?? "render";
        assertAllowedHyperframesAction(action);

        if (action === "scaffold") {
          return scaffoldHyperframesComposition(args, {
            exportRoot: resolvedExportRoot,
            env,
            execFileImpl,
          });
        }
        if (action === "validate") {
          return validateHyperframesComposition(args, {
            exportRoot: resolvedExportRoot,
            env,
            execFileImpl,
          });
        }
        if (action === "scaffold_and_render") {
          const scaffolded = await scaffoldHyperframesComposition(args, {
            exportRoot: resolvedExportRoot,
            env,
            execFileImpl,
          });
          let validation = null;
          if (args?.validate) {
            validation = await validateHyperframesComposition(
              {
                compositionPath: scaffolded.compositionDir,
                mode: args.mode ?? "check",
              },
              { exportRoot: resolvedExportRoot, env, execFileImpl },
            );
          }
          const rendered = await renderHyperframesComposition(
            { ...args, compositionPath: scaffolded.entryHtml },
            { exportRoot: resolvedExportRoot, env, execFileImpl },
          );
          return {
            ...rendered,
            scaffold: scaffolded,
            ...(validation ? { validation } : {}),
          };
        }
        if (action === "render") {
          return renderHyperframesComposition(args, {
            exportRoot: resolvedExportRoot,
            env,
            execFileImpl,
          });
        }
        throw new RangeError(`Unsupported hyperframes action: ${action}`);
      }
      case "video_render_remotion": {
        return renderWithFallback(args, {
          exportRoot: resolvedExportRoot,
          env,
          execFileImpl,
        });
      }
      case "fight_director_get_playbook": {
        return getFightDirectorPlaybook();
      }
      case "fight_director_validate_manifest": {
        return validateFightManifest(args);
      }
      case "camera_craft_get_playbook": {
        return getCameraCraftPlaybook();
      }
      case "camera_craft_validate_plan": {
        return validateCameraPlan(args);
      }
      default: {
        throw new RangeError(`Unknown tool: ${name}`);
      }
    }
  }

  return {
    exportRoot: resolvedExportRoot,
    callTool,
    async close() {},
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
  exportRoot = undefined,
  env = process.env,
  execFileImpl = undefined,
  registerSignals = true,
  onShutdown = undefined,
} = {}) {
  const handler = createVideoMcpHandler({
    exportRoot,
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
      stderr.write(`[cairn-video-studio] ${msg}\n`);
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
