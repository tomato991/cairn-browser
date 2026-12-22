import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findUnsupportedTransition, renderWithFallback } from "../src/remotion-engine.mjs";

function makeFixture() {
  const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-remotion-test-"));
  const entry = path.join(exportRoot, "Signal.tsx");
  const relief = path.join(exportRoot, "Relief.tsx");
  fs.writeFileSync(entry, "export const Root = () => null;");
  fs.writeFileSync(relief, "import {blurSlide} from '@remotion/transitions/blur-slide';");
  for (const name of ["SignalEntry.tsx", "ReliefEntry.tsx"]) {
    fs.writeFileSync(path.join(exportRoot, name), "registerRoot(Root);");
  }
  return { exportRoot, entry, relief };
}

function mockCli() {
  return async (bin, args) => {
    const output = args.find((arg) => /\.(mp4|png)$/.test(arg));
    if (output) fs.writeFileSync(output, "video");
    if (bin.includes("ffprobe")) {
      return {
        stdout: JSON.stringify({
          streams: [{ codec_name: "h264", width: 640, height: 360, r_frame_rate: "30/1", nb_read_frames: 60 }],
          format: { duration: "2.000000", size: "46963" },
        }),
        stderr: "",
      };
    }
    if (args.includes("ssim")) return { stdout: "SSIM All:0.971619", stderr: "" };
    if (args.includes("framemd5")) {
      const hashFile = args.at(-1);
      fs.writeFileSync(hashFile, args.at(-1).includes("zerochrome") ? "zero" : "remotion");
    }
    return { stdout: "", stderr: "" };
  };
}

function args(entry, output = "out.mp4") {
  return {
    entry,
    comp: "Signal",
    output,
    width: 640,
    height: 360,
    fps: "30/1",
    frames: 60,
    duration: 2,
  };
}

test("balanced mode returns ZeroChrome with a fidelity warning", async () => {
  const { exportRoot, entry } = makeFixture();
  const report = await renderWithFallback(
    { ...args("Signal.tsx"), engine: "zerochrome", fidelity: "balanced" },
    { exportRoot, env: { CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK: "1" }, execFileImpl: mockCli() },
  );
  assert.equal(report.status, "success");
  assert.equal(report.engine, "zerochrome");
  assert.equal(report.visual.ssim, 0.971619);
  assert.deepEqual(report.warnings, ["VISUAL_FIDELITY_NOT_BIT_EXACT"]);
  assert.equal(report.exit_code, 0);
  assert.equal(fs.existsSync(path.join(exportRoot, "out.mp4")), true);
  fs.rmSync(exportRoot, { recursive: true, force: true });
});

test("unsupported transition falls back to Remotion with a reason", async () => {
  const { exportRoot, relief } = makeFixture();
  assert.equal(findUnsupportedTransition(relief), "blur-slide");
  const report = await renderWithFallback(
    { ...args("Relief.tsx"), engine: "zerochrome" },
    { exportRoot, env: { CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK: "1" }, execFileImpl: mockCli() },
  );
  assert.equal(report.status, "fallback");
  assert.equal(report.engine, "remotion");
  assert.equal(report.fallback_reason, "UNSUPPORTED_TRANSITION:blur-slide");
  fs.rmSync(exportRoot, { recursive: true, force: true });
});

test("exact mode rejects decoded-frame mismatch", async () => {
  const { exportRoot } = makeFixture();
  const report = await renderWithFallback(
    { ...args("Signal.tsx"), engine: "zerochrome", fidelity: "exact" },
    { exportRoot, env: { CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK: "1" }, execFileImpl: mockCli() },
  );
  assert.equal(report.status, "fallback");
  assert.equal(report.fallback_reason, "EXACT_FIDELITY_MISMATCH");
  assert.equal(report.visual.decoded_frame_hashes_equal, false);
  fs.rmSync(exportRoot, { recursive: true, force: true });
});

test("Remotion remains the default and invalid props are rejected", async () => {
  const { exportRoot } = makeFixture();
  const report = await renderWithFallback(args("Signal.tsx"), {
    exportRoot,
    execFileImpl: mockCli(),
  });
  assert.equal(report.status, "success");
  assert.equal(report.engine, "remotion");
  const invalid = await renderWithFallback({ ...args("Signal.tsx"), props: [] }, {
    exportRoot,
    execFileImpl: mockCli(),
  });
  assert.equal(invalid.status, "error");
  assert.match(invalid.error, /JSON object/);
  fs.rmSync(exportRoot, { recursive: true, force: true });
});

test("path traversal is rejected before invoking the CLI", async () => {
  const { exportRoot } = makeFixture();
  let invoked = false;
  const report = await renderWithFallback(args("../outside.tsx"), {
    exportRoot,
    execFileImpl: async () => {
      invoked = true;
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(report.status, "error");
  assert.equal(invoked, false);
  fs.rmSync(exportRoot, { recursive: true, force: true });
});

test("validation failure never reports success or publishes output", async () => {
  const { exportRoot } = makeFixture();
  const report = await renderWithFallback(args("Signal.tsx"), {
    exportRoot,
    execFileImpl: async (bin, args) => {
      if (bin.includes("ffprobe")) return { stdout: "not-json", stderr: "" };
      return mockCli()(bin, args);
    },
  });
  assert.equal(report.status, "error");
  assert.equal(report.exit_code, 1);
  assert.equal(fs.existsSync(path.join(exportRoot, "out.mp4")), false);
  fs.rmSync(exportRoot, { recursive: true, force: true });
});

test("ZeroChrome requires an explicit license acknowledgment before invoking the CLI", async () => {
  const { exportRoot } = makeFixture();
  let invoked = false;
  const report = await renderWithFallback(
    { ...args("Signal.tsx"), engine: "zerochrome" },
    {
      exportRoot,
      execFileImpl: async () => {
        invoked = true;
        return { stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(report.status, "error");
  assert.equal(report.exit_code, 1);
  assert.match(report.error, /ZEROCHROME_LICENSE_ACK_REQUIRED/);
  assert.equal(invoked, false);
  fs.rmSync(exportRoot, { recursive: true, force: true });
});
