import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildAtempoFilters,
  generateHudAss,
  parsePhaseEvents,
  probeMediaFile,
  renderEdl,
} from "../src/edl-engine.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("buildAtempoFilters chains factors strictly within [0.5, 2.0]", () => {
  assert.deepEqual(buildAtempoFilters(1.0), []);
  assert.deepEqual(buildAtempoFilters(1.5), ["atempo=1.5"]);
  assert.deepEqual(buildAtempoFilters(6.0), [
    "atempo=2.0",
    "atempo=2.0",
    "atempo=1.5",
  ]);
  assert.deepEqual(buildAtempoFilters(0.25), ["atempo=0.5", "atempo=0.5"]);
});

test("parsePhaseEvents converts Cairn phase_events.json with 105x/55x speeds and terminal end marker", () => {
  const parsed = parsePhaseEvents(
    JSON.stringify({
      events: [
        { name: "setup", sec: 0 },
        { name: "mesh_pass", sec: 10 },
        { name: "hero_reveal", sec: 2210 },
        { name: "end", sec: 2225 },
      ],
    }),
    {
      phaseSpeeds: {
        setup: 1.0,
        mesh_pass: { speed: 105, label: "Mesh Bake {raw}" },
        hero_reveal: 55,
      },
      totalDurationSec: 2225,
    },
  );

  assert.equal(parsed.segments.length, 3);
  assert.deepEqual(parsed.segments[0], {
    startSec: 0,
    endSec: 10,
    speed: 1,
    label: "setup",
    mute: false,
  });
  assert.deepEqual(parsed.segments[1], {
    startSec: 10,
    endSec: 2210,
    speed: 105,
    label: "Mesh Bake raw",
    mute: false,
  });
  assert.deepEqual(parsed.segments[2], {
    startSec: 2210,
    endSec: 2225,
    speed: 55,
    label: "hero_reveal",
    mute: false,
  });
});

test("renderEdl dryRun compiles phase_events.json with 105x/55x/1x ramps, .ass HUD, overlays, and audio modes", async () => {
  const root = makeTempDir("cairn-edl-dry-");
  try {
    fs.writeFileSync(path.join(root, "raw_uncut_x11.mkv"), "MKV");
    fs.writeFileSync(
      path.join(root, "phase_events.json"),
      JSON.stringify({
        events: [
          { name: "boot", sec: 0 },
          { name: "gpu_sim", sec: 4 },
          { name: "reveal", sec: 214 },
        ],
      }),
    );
    fs.writeFileSync(path.join(root, "hud_overlay.webm"), "WEBM");
    fs.writeFileSync(path.join(root, "soundtrack.wav"), "WAV");

    let calledExec = false;
    const plan = await renderEdl(
      {
        inputPath: "raw_uncut_x11.mkv",
        outputPath: "final/showcase.mp4",
        phaseEventsPath: "phase_events.json",
        totalDurationSec: 220,
        phaseSpeeds: {
          boot: 2,
          gpu_sim: 105,
          reveal: 1,
        },
        overlays: [
          {
            path: "hud_overlay.webm",
            startSec: 1.5,
            durationSec: 4,
            x: 40,
            y: 24,
            alpha: 0.85,
          },
        ],
        audio: {
          mode: "sync",
          maxAtempoSpeed: 8,
        },
        dryRun: true,
      },
      {
        exportRoot: root,
        execFileImpl: async () => {
          calledExec = true;
          return { stdout: "", stderr: "" };
        },
      },
    );

    assert.equal(calledExec, false);
    assert.equal(plan.ok, true);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.segmentCount, 3);
    assert.equal(plan.totalSourceSec, 220);
    // 4/2 + 210/105 + 6/1 = 2 + 2 + 6 = 10s
    assert.equal(plan.totalOutputSec, 10);
    assert.equal(plan.hasOutputAudio, true);

    // Filtergraph uses .ass HUD (never drawtext), atempo=2.0 for 2x, anullsrc for 105x (>8x), and overlay alpha
    assert.equal(plan.filterComplex.includes("drawtext"), false);
    assert.match(plan.filterComplex, /ass='/);
    assert.match(plan.filterComplex, /setpts=\(PTS-STARTPTS\)\/105\[v1\]/);
    assert.match(plan.filterComplex, /atempo=2(?:\.0)?\[a0\]/);
    assert.match(plan.filterComplex, /anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=2\[a1\]/);
    assert.match(plan.filterComplex, /colorchannelmixer=aa=0\.85/);
    assert.match(plan.filterComplex, /overlay=x=40:y=24:enable='between\(t,1\.5,5\.5\)'/);

    assert.ok(plan.assContent);
    assert.match(plan.assContent, /\[Script Info\]/);
    assert.match(plan.assContent, /\[2x\]  \|  boot  \|  00:00:00/);
    assert.match(plan.assContent, /\[105x\]  \|  gpu_sim  \|  00:00:04/);
    assert.match(plan.assContent, /\[1x\]  \|  reveal  \|  00:03:34/);

    // Replace / align-external audio modes
    const aligned = await renderEdl(
      {
        inputPath: "raw_uncut_x11.mkv",
        outputPath: "final/aligned.mp4",
        segments: [{ startSec: 0, endSec: 110, speed: 55, label: "fast" }],
        audio: {
          mode: "align-external",
          externalAudioPath: "soundtrack.wav",
          externalAudioOffsetSec: -1.25,
        },
        dryRun: true,
      },
      { exportRoot: root },
    );
    assert.match(aligned.filterComplex, /adelay=1250\|1250/);
    assert.match(aligned.filterComplex, /atrim=duration=2\[aout\]/);

    const muted = await renderEdl(
      {
        inputPath: "raw_uncut_x11.mkv",
        outputPath: "final/muted.mp4",
        segments: [{ startSec: 0, endSec: 5, speed: 0.25, label: "slow" }],
        audio: { mode: "mute" },
        dryRun: true,
      },
      { exportRoot: root },
    );
    assert.equal(muted.hasOutputAudio, false);
    assert.ok(muted.ffmpegArgs.includes("-an"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("renderEdl executes ffmpeg with shell:false and performs atomic temp rename", async () => {
  const root = makeTempDir("cairn-edl-run-");
  try {
    fs.writeFileSync(path.join(root, "source.mp4"), "MP4IN");

    let seenAssExistsDuringRun = false;
    let seenTmpOut = null;
    let seenOpts = null;

    const result = await renderEdl(
      {
        inputPath: "source.mp4",
        outputPath: "exports/out.mp4",
        segments: [{ startSec: 0, endSec: 4, speed: 2, label: "intro" }],
        hasInputAudio: true,
      },
      {
        exportRoot: root,
        env: { CAIRN_VIDEO_FFMPEG_BIN: "/mock/ffmpeg", SECRET_KEY: "no-leak" },
        execFileImpl: async (_bin, argv, opts) => {
          seenOpts = opts;
          const fc = argv[argv.indexOf("-filter_complex") + 1];
          const assMatch = fc.match(/ass='([^']+)'/);
          assert.ok(assMatch);
          seenAssExistsDuringRun = fs.existsSync(assMatch[1]);
          seenTmpOut = argv[argv.length - 1];
          assert.match(seenTmpOut, /\.tmp\.mp4$/);
          fs.writeFileSync(seenTmpOut, "RENDERED_EDL_MP4");
          return { stdout: "", stderr: "" };
        },
      },
    );

    assert.equal(seenAssExistsDuringRun, true);
    assert.equal(seenOpts.shell, false);
    assert.equal("SECRET_KEY" in seenOpts.env, false);
    assert.equal(fs.existsSync(seenTmpOut), false);
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, false);
    assert.equal(result.outputPath, "exports/out.mp4");
    assert.equal(result.bytes, 16);
    assert.equal(
      fs.readFileSync(path.join(root, "exports/out.mp4"), "utf8"),
      "RENDERED_EDL_MP4",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("probeMediaFile parses ffprobe JSON streams and rejects escaping paths", async () => {
  const root = makeTempDir("cairn-edl-probe-");
  try {
    fs.writeFileSync(path.join(root, "clip.mkv"), "MKV");
    const info = await probeMediaFile("clip.mkv", {
      exportRoot: root,
      env: { CAIRN_VIDEO_FFPROBE_BIN: "/mock/ffprobe" },
      execFileImpl: async (_bin, argv) => {
        assert.ok(argv.includes("-show_streams"));
        return {
          stdout: JSON.stringify({
            format: { format_name: "matroska,webm", duration: "12.5" },
            streams: [
              {
                codec_type: "video",
                codec_name: "h264",
                width: 1920,
                height: 1080,
                avg_frame_rate: "60/1",
              },
              { codec_type: "audio", codec_name: "aac" },
            ],
          }),
          stderr: "",
        };
      },
    });
    assert.equal(info.kind, "media");
    assert.equal(info.durationSec, 12.5);
    assert.equal(info.width, 1920);
    assert.equal(info.height, 1080);
    assert.equal(info.fps, 60);
    assert.equal(info.hasVideo, true);
    assert.equal(info.hasAudio, true);

    await assert.rejects(
      () => probeMediaFile("../outside.mkv", { exportRoot: root }),
      /traversal/i,
    );

    // generateHudAss returns null when disabled
    assert.equal(generateHudAss([], false), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
