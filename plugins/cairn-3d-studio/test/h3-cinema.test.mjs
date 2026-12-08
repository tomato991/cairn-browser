import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildMinimalEnv, buildTelaMinimalEnv } from "../src/external-cli.mjs";
import { probeH3Engine, renderH3Storyboard } from "../src/h3-cinema.mjs";
import { MCP_TOOLS, createStudioMcpHandler } from "../src/mcp-server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("buildMinimalEnv forwards X11 env keys and buildTelaMinimalEnv isolates TELA_* keys", () => {
  const fullEnv = {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    TMPDIR: "/tmp",
    DISPLAY: ":99",
    XAUTHORITY: "/tmp/.Xauthority",
    XDG_RUNTIME_DIR: "/run/user/1000",
    TELA_MODELS: "/models/default",
    TELA_OVERWRITE: "1",
    TELA_CACHE: "/var/cache/tela",
    CAIRN_H3_MODELS_DIR: "/models/custom-h3",
    SECRET_TOKEN: "must-not-leak",
  };

  const baseEnv = buildMinimalEnv(fullEnv);
  assert.deepEqual(baseEnv, {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    TMPDIR: "/tmp",
    DISPLAY: ":99",
    XAUTHORITY: "/tmp/.Xauthority",
    XDG_RUNTIME_DIR: "/run/user/1000",
  });
  assert.equal("SECRET_TOKEN" in baseEnv, false);
  assert.equal("TELA_MODELS" in baseEnv, false);

  const telaEnv = buildTelaMinimalEnv(fullEnv);
  assert.deepEqual(telaEnv, {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    TMPDIR: "/tmp",
    TELA_MODELS: "/models/custom-h3",
    TELA_OVERWRITE: "1",
    TELA_CACHE: "/var/cache/tela",
  });
  assert.equal("SECRET_TOKEN" in telaEnv, false);
  assert.equal("DISPLAY" in telaEnv, false);
});

test("probeH3Engine succeeds with valid tela doctor --json output and fails closed when missing or invalid JSON", async () => {
  const calls = [];
  const okRes = await probeH3Engine({
    env: {
      PATH: "/usr/bin",
      HOME: "/tmp/h3-home",
      CAIRN_H3_TELA_BIN: "/opt/tela/bin/tela",
      CAIRN_H3_MODELS_DIR: "/srv/models/h3",
      SECRET_TOKEN: "leak-guard",
    },
    execFileImpl: async (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return {
        stdout: JSON.stringify({
          ok: true,
          version: "0.4.2",
          gpu: { name: "RTX 4090", vramMb: 24576 },
          models: ["minimax-h3-fl2va-int4.safetensors"],
        }),
        stderr: "",
      };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "/opt/tela/bin/tela");
  assert.deepEqual(calls[0].args, ["doctor", "--json"]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.timeout, 10_000);
  assert.equal(calls[0].opts.env.TELA_MODELS, "/srv/models/h3");
  assert.equal("SECRET_TOKEN" in calls[0].opts.env, false);

  assert.deepEqual(okRes, {
    available: true,
    ok: true,
    version: "0.4.2",
    gpu: { name: "RTX 4090", vramMb: 24576 },
    models: ["minimax-h3-fl2va-int4.safetensors"],
    reason: null,
  });

  // Missing binary fails closed without throwing
  const missingRes = await probeH3Engine({
    env: { CAIRN_H3_TELA_BIN: "/nonexistent/cairn-test-tela" },
  });
  assert.equal(missingRes.available, false);
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.version, null);
  assert.equal(missingRes.gpu, null);
  assert.equal(missingRes.models, null);
  assert.match(missingRes.reason, /unavailable|ENOENT/i);

  // Invalid JSON fails closed
  const badJsonRes = await probeH3Engine({
    execFileImpl: async () => ({ stdout: "not valid json {", stderr: "" }),
  });
  assert.equal(badJsonRes.available, false);
  assert.equal(badJsonRes.ok, false);
  assert.match(badJsonRes.reason, /Invalid JSON/i);
});

test("renderH3Storyboard invokes exact fl2va-pika-6step CLI argv, sets chain:false, renames atomically, and cleans temp JSON", async () => {
  const exportRoot = makeTempDir("cairn-h3-root-");
  try {
    const framesDir = path.join(exportRoot, "frames");
    fs.mkdirSync(framesDir, { recursive: true });
    const kf1 = path.join(framesDir, "shot1_start.png");
    const kf2 = path.join(framesDir, "shot1_end.webp");
    fs.writeFileSync(kf1, "PNGDATA");
    fs.writeFileSync(kf2, "WEBPDATA");

    const invocations = [];
    const seenStoryboards = [];
    let observedStoryboardPath = null;
    let observedTmpOut = null;

    const result = await renderH3Storyboard(
      {
        shots: [
          {
            name: "intro_pan",
            prompt: "Slow crane push over neon mecha hangar",
            firstFrame: "frames/shot1_start.png",
            lastFrame: "frames/shot1_end.webp",
            frames: 96,
            seed: 42,
          },
          {
            prompt: "Close-up visor ignition with stereo hum",
          },
        ],
        outputPath: "videos/hangar.mp4",
      },
      {
        env: {
          PATH: "/usr/bin",
          CAIRN_3D_EXPORT_ROOT: exportRoot,
          CAIRN_H3_TELA_BIN: "/usr/local/bin/tela",
          CAIRN_H3_MODELS_DIR: "/models/h3",
          SECRET_TOKEN: "must-strip",
        },
        execFileImpl: async (bin, argv, opts) => {
          invocations.push({ bin, argv, opts });
          const shotsFlagIdx = argv.indexOf("--shots");
          assert.notEqual(shotsFlagIdx, -1);
          const atPath = argv[shotsFlagIdx + 1];
          assert.ok(atPath.startsWith("@"));
          observedStoryboardPath = atPath.slice(1);
          assert.ok(
            observedStoryboardPath.startsWith(fs.realpathSync(os.tmpdir())) ||
              observedStoryboardPath.startsWith(os.tmpdir()),
          );
          seenStoryboards.push(
            JSON.parse(fs.readFileSync(observedStoryboardPath, "utf8")),
          );

          const outIdx = argv.indexOf("-o");
          observedTmpOut = argv[outIdx + 1];
          assert.ok(observedTmpOut.endsWith(".tmp.mp4"));
          fs.writeFileSync(observedTmpOut, Buffer.from("FAKE_MP4_PAYLOAD_1234"));
          return { stdout: "rendered ok", stderr: "" };
        },
      },
    );

    assert.equal(invocations.length, 1);
    const { bin, argv, opts } = invocations[0];
    assert.equal(bin, "/usr/local/bin/tela");
    assert.equal(opts.shell, false);
    assert.equal(opts.timeout, 900_000);
    assert.equal(opts.env.TELA_MODELS, "/models/h3");
    assert.equal("SECRET_TOKEN" in opts.env, false);

    assert.deepEqual(argv, [
      "render",
      "--checkpoint",
      "minimax-h3-fl2va-int4.safetensors",
      "--quant",
      "dit=w4a8",
      "--quant",
      "text=w4a8",
      "--quant",
      "attn=int8",
      "--quant",
      "vae-video-dec=int8",
      "--spark",
      "on",
      "--lora",
      "none",
      "--lora",
      "pika_h3_flex_fl2va_v1_bf16.safetensors:1.0:branch",
      "--sampler",
      "lcm",
      "--cfg",
      "1.0",
      "--shift",
      "12/3",
      "--knots",
      "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0",
      "--vram-budget",
      "8gb",
      "--ram-budget",
      "25gb",
      "--spill-dir",
      "/var/tmp/tela-spill",
      "--size",
      "1280x704",
      "--audio",
      "generate",
      "--preview",
      "off",
      "--shots",
      `@${observedStoryboardPath}`,
      "-o",
      observedTmpOut,
    ]);

    assert.deepEqual(seenStoryboards[0], {
      shots: [
        {
          name: "intro_pan",
          prompt: "Slow crane push over neon mecha hangar",
          frames: 96,
          seed: 42,
          first_frame: fs.realpathSync(kf1),
          chain: false,
          last_frame: fs.realpathSync(kf2),
        },
        {
          prompt: "Close-up visor ignition with stereo hum",
          frames: 124,
        },
      ],
    });

    // Temp storyboard JSON and .tmp.mp4 are cleaned up; final MP4 exists
    assert.equal(fs.existsSync(observedStoryboardPath), false);
    assert.equal(fs.existsSync(observedTmpOut), false);
    const finalMp4 = path.join(exportRoot, "videos/hangar.mp4");
    assert.equal(fs.existsSync(finalMp4), true);
    assert.equal(fs.readFileSync(finalMp4, "utf8"), "FAKE_MP4_PAYLOAD_1234");

    assert.equal(result.ok, true);
    assert.equal(result.outputPath, "videos/hangar.mp4");
    assert.equal(result.bytes, 21);
    assert.equal(result.width, 1280);
    assert.equal(result.height, 704);
    assert.equal(result.shotCount, 2);
    assert.equal(result.totalFrames, 220);
    assert.equal(result.preset, "fl2va-pika-6step");
    assert.equal(result.audioMode, "generate");
    assert.equal(typeof result.elapsedSec, "number");
    assert.ok(result.elapsedSec > 0);
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});

test("renderH3Storyboard supports fl2va-turbo-8step and fl2va-base-25step presets and cleans up on error", async () => {
  const exportRoot = makeTempDir("cairn-h3-presets-");
  try {
    const captured = [];
    const mockExec = async (_bin, argv) => {
      captured.push(argv);
      const outPath = argv[argv.indexOf("-o") + 1];
      fs.writeFileSync(outPath, "MP4");
      return { stdout: "", stderr: "" };
    };

    await renderH3Storyboard(
      {
        shots: [{ prompt: "Turbo drone flythrough" }],
        outputPath: "turbo.mp4",
        preset: "fl2va-turbo-8step",
        audioMode: "none",
        width: 1024,
        height: 576,
        vramBudget: "12gb",
        ramBudget: "32gb",
        spillDir: "/tmp/custom-spill",
        timeoutMs: 2_500_000,
      },
      { exportRoot, execFileImpl: mockExec },
    );

    assert.ok(
      captured[0].includes(
        "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors:1.0:branch",
      ),
    );
    assert.ok(captured[0].includes("1.0,0.976744,0.947368,0.909091,0.857143,0.782609,0.666667,0.461538,0.0"));
    assert.equal(captured[0][captured[0].indexOf("--sampler") + 1], "euler");
    assert.equal(captured[0][captured[0].indexOf("--shift") + 1], "6/3");
    assert.equal(captured[0][captured[0].indexOf("--audio") + 1], "none");
    assert.equal(captured[0][captured[0].indexOf("--size") + 1], "1024x576");

    await renderH3Storyboard(
      {
        shots: [{ prompt: "Base 25 step cinematic" }],
        outputPath: "base.mp4",
        preset: "fl2va-base-25step",
      },
      { exportRoot, execFileImpl: mockExec },
    );
    assert.equal(captured[1][captured[1].indexOf("--steps") + 1], "25");
    assert.equal(captured[1][captured[1].indexOf("--sampler") + 1], "euler");
    assert.equal(captured[1].includes("--knots"), false);

    // Temp storyboard JSON and partial .tmp.mp4 are removed if tela fails
    let failedStoryboardPath = null;
    let failedTmpOut = null;
    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Failing render" }],
            outputPath: "failed.mp4",
          },
          {
            exportRoot,
            execFileImpl: async (_bin, argv) => {
              failedStoryboardPath = argv[argv.indexOf("--shots") + 1].slice(1);
              failedTmpOut = argv[argv.indexOf("-o") + 1];
              fs.writeFileSync(failedTmpOut, "PARTIAL");
              throw new Error("CUDA OOM");
            },
          },
        ),
      (err) => err.code === "CAIRN_H3_EXEC_FAILED",
    );
    assert.equal(fs.existsSync(failedStoryboardPath), false);
    assert.equal(fs.existsSync(failedTmpOut), false);
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});

test("renderH3Storyboard rejects <Picture 1> on FL2VA keyframes, path-jail escapes, and invalid dimensions", async () => {
  const exportRoot = makeTempDir("cairn-h3-guard-");
  const outside = makeTempDir("cairn-h3-outside-");
  try {
    const validFrame = path.join(exportRoot, "frame.png");
    fs.writeFileSync(validFrame, "PNG");
    const outsideFrame = path.join(outside, "evil.png");
    fs.writeFileSync(outsideFrame, "PNG");
    fs.symlinkSync(outsideFrame, path.join(exportRoot, "sym_frame.png"));

    let invoked = false;
    const neverExec = async () => {
      invoked = true;
      return { stdout: "", stderr: "" };
    };

    // <Picture 1> with firstFrame rejected
    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [
              {
                prompt: "<Picture 1> stands in the rain",
                firstFrame: "frame.png",
              },
            ],
            outputPath: "out.mp4",
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) =>
        err.code === "CAIRN_H3_INVALID_ARGS" &&
        /<Picture 1>/i.test(err.message),
    );

    // Path traversal & symlink escapes rejected
    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Test" }],
            outputPath: "../escape.mp4",
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS" && /traversal/i.test(err.message),
    );

    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Test", firstFrame: "sym_frame.png" }],
            outputPath: "out.mp4",
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS" && /Symlink/i.test(err.message),
    );

    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Test", firstFrame: "missing.png" }],
            outputPath: "out.mp4",
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS" && /exist/i.test(err.message),
    );

    // Non-multiple-of-32 and out-of-range dimensions rejected
    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Test" }],
            outputPath: "out.mp4",
            width: 1281,
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS" && /multiple of 32/i.test(err.message),
    );

    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Test" }],
            outputPath: "out.mp4",
            height: 700,
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS" && /multiple of 32/i.test(err.message),
    );

    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [{ prompt: "Test", frames: 20 }],
            outputPath: "out.mp4",
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS" && /frames/i.test(err.message),
    );

    await assert.rejects(
      () =>
        renderH3Storyboard(
          {
            shots: [],
            outputPath: "out.mp4",
          },
          { exportRoot, execFileImpl: neverExec },
        ),
      (err) => err.code === "CAIRN_H3_INVALID_ARGS",
    );

    assert.equal(invoked, false);
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("MCP_TOOLS exposes 17 tools including h3_doctor and h3_render_storyboard and dispatches both", async () => {
  assert.equal(MCP_TOOLS.length, 17);
  const doctorTool = MCP_TOOLS.find((t) => t.name === "h3_doctor");
  const renderTool = MCP_TOOLS.find((t) => t.name === "h3_render_storyboard");
  assert.ok(doctorTool);
  assert.ok(renderTool);
  assert.deepEqual(renderTool.inputSchema.required, ["shots", "outputPath"]);

  const exportRoot = makeTempDir("cairn-h3-mcp-");
  try {
    fs.writeFileSync(path.join(exportRoot, "kf.jpg"), "JPG");
    const handler = createStudioMcpHandler({
      exportRoot,
      env: { CAIRN_H3_TELA_BIN: "/mock/tela" },
      execFileImpl: async (_bin, args) => {
        if (args[0] === "doctor") {
          return {
            stdout: JSON.stringify({
              ok: true,
              version: "0.5.0",
              gpu: "RTX 5090",
              models: ["minimax-h3-fl2va-int4.safetensors"],
            }),
            stderr: "",
          };
        }
        const outPath = args[args.indexOf("-o") + 1];
        fs.writeFileSync(outPath, "VIDEO_BYTES");
        return { stdout: "", stderr: "" };
      },
    });

    const doc = await handler.callTool("h3_doctor", {});
    assert.equal(doc.available, true);
    assert.equal(doc.ok, true);
    assert.equal(doc.version, "0.5.0");

    const rendered = await handler.callTool("h3_render_storyboard", {
      shots: [{ prompt: "Orbital camera reveal", firstFrame: "kf.jpg" }],
      outputPath: "clips/reveal.mp4",
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.outputPath, "clips/reveal.mp4");
    assert.equal(rendered.bytes, 11);
    assert.equal(fs.existsSync(path.join(exportRoot, "clips/reveal.mp4")), true);
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});
