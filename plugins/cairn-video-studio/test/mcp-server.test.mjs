import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MCP_TOOLS, createVideoMcpHandler } from "../src/mcp-server.mjs";

const PKG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const BIN_PATH = path.join(PKG_DIR, "bin", "cairn-video-studio.mjs");

class RpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";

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

test("CLI --version and --help exit cleanly", async () => {
  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, ...args]);
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => (stdout += c));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout: stdout.trim() }));
    });

  const ver = await runCli(["--version"]);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout, "0.1.0");

  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--export-root/);
});

test("spawned stdio MCP server exposes exact 9 tools, handles errors, and exits cleanly on EOF", async () => {
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-video-mcp-"));
  const child = spawn(
    process.execPath,
    [BIN_PATH, "--export-root", exportRoot],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CAIRN_VIDEO_HYPERFRAMES_BIN: "/nonexistent/hyperframes",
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
    assert.equal(init.result.serverInfo.name, "cairn-video-studio");

    rpc.notify("notifications/initialized", {});
    const ping = await rpc.request("ping", {});
    assert.deepEqual(ping.result, {});

    const list = await rpc.request("tools/list", {});
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      [
        "video_doctor",
        "video_inspect",
        "video_render_edl",
        "video_render_hyperframes",
        "video_render_remotion",
        "fight_director_get_playbook",
        "fight_director_validate_manifest",
        "camera_craft_get_playbook",
        "camera_craft_validate_plan",
      ],
    );

    const pb = await rpc.callTool("fight_director_get_playbook", {});
    assert.equal(pb.isError, false);
    assert.equal(pb.data.ok, true);
    assert.equal(pb.data.skillName, "cairn-fight-director");

    const ccPb = await rpc.callTool("camera_craft_get_playbook", {});
    assert.equal(ccPb.isError, false);
    assert.equal(ccPb.data.ok, true);
    assert.equal(ccPb.data.skillName, "cairn-camera-craft");
    assert.equal(ccPb.data.contract.movesCount, 22);

    const ccVal = await rpc.callTool("camera_craft_validate_plan", {
      engineProfile: "cloud_long_take",
      firstFrame: "<first_frame>",
      negativePrompt: "zero text, zero watermarks",
      segments: [
        {
          id: "seg_1",
          startSec: 0,
          endSec: 6,
          move: "slow_push_in",
          camera: "Smooth forward push-in toward courier shoulder",
          subject: "Courier adjusts satchel strap and looks down alley",
          environment: "Rain droplets glint on wet cobblestones",
          pacing: "Steady glide settling crisply at 6s",
        },
      ],
    });
    assert.equal(ccVal.isError, false);
    assert.equal(ccVal.data.ok, true);
    assert.equal(ccVal.data.readyForProduction, true);

    const doc = await rpc.callTool("video_doctor", {});
    assert.equal(doc.isError, false);
    assert.equal(doc.data.ok, false);
    assert.equal(doc.data.hyperframes.available, false);
    assert.equal(doc.data.security.zeroShell, true);

    fs.writeFileSync(
      path.join(exportRoot, "phase_events.json"),
      JSON.stringify({
        events: [
          { name: "start", sec: 0 },
          { name: "bake", sec: 12 },
        ],
      }),
    );
    const inspected = await rpc.callTool("video_inspect", {
      path: "phase_events.json",
    });
    assert.equal(inspected.isError, false);
    assert.equal(inspected.data.kind, "phase_events");
    assert.equal(inspected.data.eventCount, 2);

    const unknownTool = await rpc.request("tools/call", {
      name: "nonexistent_tool",
      arguments: {},
    });
    assert.equal(unknownTool.error.code, -32602);

    const unknownMethod = await rpc.request("tools/unknown", {});
    assert.equal(unknownMethod.error.code, -32601);

    const blockedPreview = await rpc.callTool("video_render_hyperframes", {
      action: "preview",
      compositionPath: "missing",
      outputPath: "out.mp4",
    });
    assert.equal(blockedPreview.isError, true);
    assert.match(blockedPreview.text, /blocked/i);

    child.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("MCP server hung on EOF")),
        1500,
      );
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    assert.equal(code, 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});

test("createVideoMcpHandler dispatches all 9 MCP tools with mocked external CLIs", async () => {
  assert.equal(MCP_TOOLS.length, 9);
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-video-hdl-"));
  try {
    fs.writeFileSync(path.join(exportRoot, "raw.mkv"), "RAW");
    fs.writeFileSync(
      path.join(exportRoot, "events.json"),
      JSON.stringify({
        events: [
          { name: "phase_a", sec: 0 },
          { name: "phase_b", sec: 200 },
        ],
      }),
    );

    const handler = createVideoMcpHandler({
      exportRoot,
      env: {
        CAIRN_VIDEO_FFMPEG_BIN: "/mock/ffmpeg",
        CAIRN_VIDEO_FFPROBE_BIN: "/mock/ffprobe",
        CAIRN_VIDEO_HYPERFRAMES_BIN: "/mock/hyperframes",
      },
      execFileImpl: async (bin, argv) => {
        if (bin.endsWith("ffmpeg") && argv[0] === "-version") {
          return { stdout: "ffmpeg version 6.1.1\n", stderr: "" };
        }
        if (bin.endsWith("ffprobe") && argv[0] === "-version") {
          return { stdout: "ffprobe version 6.1.1\n", stderr: "" };
        }
        if (bin.endsWith("ffprobe")) {
          return {
            stdout: JSON.stringify({
              format: { format_name: "matroska", duration: "205.0" },
              streams: [
                {
                  codec_type: "video",
                  codec_name: "h264",
                  width: 1920,
                  height: 1080,
                  avg_frame_rate: "30/1",
                },
                { codec_type: "audio", codec_name: "aac" },
              ],
            }),
            stderr: "",
          };
        }
        if (bin.endsWith("hyperframes") && argv[0] === "doctor") {
          return {
            stdout:
              "hyperframes 0.10.25\n[ok] node\n[ok] ffmpeg\n[ok] chromium\n",
            stderr: "",
          };
        }
        if (bin.endsWith("hyperframes") && argv[0] === "check") {
          return { stdout: "check passed", stderr: "" };
        }
        if (bin.endsWith("hyperframes") && argv[0] === "render") {
          const out = argv[argv.indexOf("-o") + 1];
          fs.writeFileSync(out, "HF_OUT_BYTES");
          return { stdout: "rendered", stderr: "" };
        }
        if (bin.endsWith("ffmpeg")) {
          const out = argv[argv.length - 1];
          fs.writeFileSync(out, "EDL_OUT_BYTES");
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected CLI call: ${bin} ${argv.join(" ")}`);
      },
    });

    const doc = await handler.callTool("video_doctor", {});
    assert.equal(doc.ok, true);
    assert.equal(doc.hyperframes.version, "0.10.25");

    const media = await handler.callTool("video_inspect", { path: "raw.mkv" });
    assert.equal(media.kind, "media");
    assert.equal(media.durationSec, 205);

    const hf = await handler.callTool("video_render_hyperframes", {
      action: "scaffold_and_render",
      compositionDir: "hf/card",
      template: "broadcast-hud",
      outputPath: "hf/card.webm",
      format: "webm",
      validate: true,
    });
    assert.equal(hf.ok, true);
    assert.equal(hf.outputPath, "hf/card.webm");
    assert.equal(hf.validation.ok, true);

    const edl = await handler.callTool("video_render_edl", {
      inputPath: "raw.mkv",
      outputPath: "final/demo.mp4",
      phaseEventsPath: "events.json",
      phaseSpeeds: { phase_a: 100, phase_b: 1 },
      overlays: [{ path: "hf/card.webm", startSec: 0, durationSec: 2 }],
    });
    assert.equal(edl.ok, true);
    assert.equal(edl.outputPath, "final/demo.mp4");
    assert.equal(edl.totalSourceSec, 205);
    assert.equal(edl.totalOutputSec, 7);
    assert.equal(
      fs.readFileSync(path.join(exportRoot, "final/demo.mp4"), "utf8"),
      "EDL_OUT_BYTES",
    );
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});
