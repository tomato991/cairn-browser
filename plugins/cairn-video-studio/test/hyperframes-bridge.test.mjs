import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertAllowedHyperframesAction,
  probeHyperframes,
  renderHyperframesComposition,
  scaffoldHyperframesComposition,
  validateHyperframesComposition,
} from "../src/hyperframes-bridge.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("probeHyperframes parses version & required checks and never fails on missing optional whisper/kokoro/musicgen", async () => {
  const okWithOptionalMissing = await probeHyperframes({
    env: { CAIRN_VIDEO_HYPERFRAMES_BIN: "/mock/hyperframes" },
    execFileImpl: async (_bin, argv) => {
      assert.deepEqual(argv, ["doctor"]);
      const err = new Error("optional tools missing");
      err.code = 1;
      err.stdout = [
        "hyperframes v0.10.25",
        "[ok] node v21.1.0",
        "[ok] ffmpeg 4.2.7",
        "[ok] chromium ready",
        "[warn] whisper missing (optional)",
        "[warn] kokoro missing (optional)",
        "[warn] musicgen missing (optional)",
      ].join("\n");
      err.stderr = "";
      throw err;
    },
  });

  assert.equal(okWithOptionalMissing.available, true);
  assert.equal(okWithOptionalMissing.ok, true);
  assert.equal(okWithOptionalMissing.version, "0.10.25");
  assert.equal(okWithOptionalMissing.requiredChecks.ffmpeg, "ok");
  assert.equal(okWithOptionalMissing.requiredChecks.chromium, "ok");
  assert.equal(okWithOptionalMissing.optionalChecks.whisper, "missing-optional");
  assert.equal(okWithOptionalMissing.optionalChecks.kokoro, "missing-optional");
  assert.equal(okWithOptionalMissing.optionalChecks.musicgen, "missing-optional");

  const missingRequired = await probeHyperframes({
    env: { CAIRN_VIDEO_HYPERFRAMES_BIN: "/mock/hyperframes" },
    execFileImpl: async () => ({
      stdout: "hyperframes v0.10.25\n[ok] node\n[fail] ffmpeg missing\n",
      stderr: "",
    }),
  });
  assert.equal(missingRequired.available, true);
  assert.equal(missingRequired.ok, false);
  assert.equal(missingRequired.requiredChecks.ffmpeg, "fail");

  const missingBin = await probeHyperframes({
    env: { PATH: makeTempDir("cairn-hf-empty-") },
  });
  assert.equal(missingBin.available, false);
  assert.equal(missingBin.ok, false);
  assert.match(missingBin.installHint, /npm install -g hyperframes@0\.10\.25/);
});

test("scaffoldHyperframesComposition creates templates inside exportRoot and blocks CDN/escapes", async () => {
  const root = makeTempDir("cairn-hf-scaffold-");
  try {
    for (const template of [
      "blank",
      "title-card",
      "lower-third",
      "broadcast-hud",
    ]) {
      const res = await scaffoldHyperframesComposition(
        {
          compositionDir: `comps/${template}`,
          template,
          title: "Stage 3 <Assembly>",
          subtitle: "105x GPU Run",
          durationSec: 6,
        },
        { exportRoot: root },
      );
      assert.equal(res.ok, true);
      assert.equal(res.template, template);
      const html = fs.readFileSync(path.join(root, res.entryHtml), "utf8");
      assert.match(html, /data-duration="6"/);
      assert.equal(html.includes("https://"), false);
      if (template !== "blank") {
        assert.match(html, /Stage 3 &lt;Assembly&gt;/);
      }
    }

    const custom = await scaffoldHyperframesComposition(
      {
        compositionDir: "comps/custom",
        files: {
          html: "<html><body>Custom</body></html>",
          css: "body { color: #fff; }",
          js: "console.log('ready');",
        },
      },
      { exportRoot: root },
    );
    assert.equal(
      fs.readFileSync(path.join(root, custom.entryHtml), "utf8"),
      "<html><body>Custom</body></html>",
    );

    await assert.rejects(
      () =>
        scaffoldHyperframesComposition(
          { compositionDir: "../outside" },
          { exportRoot: root },
        ),
      /traversal/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("validateHyperframesComposition and renderHyperframesComposition enforce flags, local-only policy, and atomic rename", async () => {
  const root = makeTempDir("cairn-hf-render-");
  try {
    await scaffoldHyperframesComposition(
      {
        compositionDir: "cards/intro",
        template: "title-card",
      },
      { exportRoot: root },
    );

    const calls = [];
    const mockExec = async (bin, argv, opts) => {
      calls.push({ bin, argv, opts });
      if (argv[0] === "render") {
        const out = argv[argv.indexOf("-o") + 1];
        if (argv.includes("png-sequence")) {
          fs.writeFileSync(path.join(out, "0001.png"), "PNG1");
        } else {
          fs.writeFileSync(out, "RENDERED_HF_VIDEO");
        }
      }
      return { stdout: "ok", stderr: "" };
    };

    const validated = await validateHyperframesComposition(
      { compositionPath: "cards/intro", mode: "check" },
      {
        exportRoot: root,
        env: { CAIRN_VIDEO_HYPERFRAMES_BIN: "/mock/hyperframes" },
        execFileImpl: mockExec,
      },
    );
    assert.equal(validated.ok, true);
    assert.equal(calls[0].argv[0], "check");

    const rendered = await renderHyperframesComposition(
      {
        compositionPath: "cards/intro/index.html",
        outputPath: "out/intro.webm",
        fps: 60,
        quality: "high",
        format: "webm",
        workers: 4,
        noBrowserGpu: true,
        framesCacheDir: "cache/hf",
        variables: { phase: "reveal", multiplier: 1 },
      },
      {
        exportRoot: root,
        env: { CAIRN_VIDEO_HYPERFRAMES_BIN: "/mock/hyperframes" },
        execFileImpl: mockExec,
      },
    );

    assert.equal(rendered.ok, true);
    assert.equal(rendered.outputPath, "out/intro.webm");
    assert.equal(rendered.bytes, 17);
    const renderArgv = calls[1].argv;
    assert.equal(renderArgv[0], "render");
    assert.ok(renderArgv.includes("--fps"));
    assert.equal(renderArgv[renderArgv.indexOf("--fps") + 1], "60");
    assert.equal(renderArgv[renderArgv.indexOf("--quality") + 1], "high");
    assert.equal(renderArgv[renderArgv.indexOf("--format") + 1], "webm");
    assert.equal(renderArgv[renderArgv.indexOf("--workers") + 1], "4");
    assert.ok(renderArgv.includes("--no-browser-gpu"));
    assert.ok(renderArgv.includes("--frames-cache-dir"));
    assert.equal(
      renderArgv[renderArgv.indexOf("--variables") + 1],
      '{"phase":"reveal","multiplier":1}',
    );
    assert.equal(calls[1].opts.env.HYPERFRAMES_SKIP_SKILLS, "1");
    assert.equal(calls[1].opts.env.HYPERFRAMES_TELEMETRY_DISABLED, "1");

    const seq = await renderHyperframesComposition(
      {
        compositionPath: "cards/intro",
        outputPath: "out/frames",
        format: "png-sequence",
      },
      {
        exportRoot: root,
        env: { CAIRN_VIDEO_HYPERFRAMES_BIN: "/mock/hyperframes" },
        execFileImpl: mockExec,
      },
    );
    assert.equal(seq.frameCount, 1);

    for (const blocked of ["preview", "cloud", "share", "publish"]) {
      assert.throws(
        () => assertAllowedHyperframesAction(blocked),
        (err) => err.code === "CAIRN_HYPERFRAMES_BLOCKED",
      );
      await assert.rejects(
        () =>
          renderHyperframesComposition(
            {
              action: blocked,
              compositionPath: "cards/intro",
              outputPath: "out/blocked.mp4",
            },
            { exportRoot: root },
          ),
        (err) => err.code === "CAIRN_HYPERFRAMES_BLOCKED",
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
