// Opt-in Remotion/ZeroChrome rendering with validated fallback and real-engine reporting.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { runExternalCli } from "./external-cli.mjs";
import { resolveSafeExportPath } from "./path-guard.mjs";

export const MISSING_TRANSITIONS = Object.freeze([
  "blur-slide",
  "book-flip",
  "cross-zoom",
  "crosswarp",
  "dissolve",
  "dreamy-zoom",
  "film-burn",
  "linear-blur",
  "ripple",
  "swap",
  "zoom-blur",
  "zoom-in-out",
]);

function sha256(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function run(tool, args, { env, execFileImpl, cwd, timeoutMs }) {
  return runExternalCli(tool, args, { env, execFileImpl, cwd, timeoutMs });
}

function zeroRoot(exportRoot, env) {
  return env.CAIRN_VIDEO_ZEROCHROME_ROOT ?? path.join(exportRoot, "zerochrome");
}

function remotionEntry(entry, exportRoot) {
  if (fs.readFileSync(entry, "utf8").includes("registerRoot")) return entry;
  const candidate = path.join(
    path.dirname(entry),
    `${path.basename(entry, ".tsx")}Entry.tsx`,
  );
  return resolveSafeExportPath(
    exportRoot,
    path.relative(fs.realpathSync(exportRoot), candidate),
    {
      allowedExtensions: new Set([".tsx"]),
    },
  );
}

function renderZero(entry, comp, output, args, context) {
  const cliArgs = ["preview", entry, output, "--comp", comp];
  if (args.frame !== undefined) cliArgs.push("--frame", String(args.frame));
  if (args.props !== undefined)
    cliArgs.push("--props", JSON.stringify(args.props));
  return run("zerochrome", cliArgs, {
    ...context,
    cwd: zeroRoot(context.exportRoot, context.env),
  });
}

function renderRemotion(entry, comp, output, args, context) {
  const cliArgs = [
    output.endsWith(".png") ? "still" : "render",
    remotionEntry(entry, context.exportRoot),
    comp,
    output,
  ];
  if (!output.endsWith(".png")) cliArgs.push("--codec", args.codec ?? "h264");
  if (args.frame !== undefined) cliArgs.push("--frame", String(args.frame));
  if (args.props !== undefined)
    cliArgs.push("--props", JSON.stringify(args.props));
  return run("remotion", cliArgs, {
    ...context,
    cwd: zeroRoot(context.exportRoot, context.env),
  });
}

async function ffprobe(output, context) {
  const result = await run(
    "ffprobe",
    [
      "-v",
      "error",
      "-count_frames",
      "-show_entries",
      "format=duration,size:stream=codec_name,width,height,nb_frames,nb_read_frames,r_frame_rate",
      "-of",
      "json",
      output,
    ],
    { ...context, timeoutMs: 30_000 },
  );
  return JSON.parse(result.stdout);
}

async function decodeCheck(output, context) {
  await run("ffmpeg", ["-v", "error", "-i", output, "-f", "null", "-"], {
    ...context,
    timeoutMs: 120_000,
  });
}

async function frameHash(output, tempDir, context) {
  const hashFile = path.join(tempDir, `${path.basename(output)}.framemd5`);
  await run(
    "ffmpeg",
    ["-v", "error", "-i", output, "-f", "framemd5", hashFile],
    {
      ...context,
      timeoutMs: 120_000,
    },
  );
  return sha256(hashFile);
}

async function ssim(zeroOutput, remotionOutput, context) {
  const result = await run(
    "ffmpeg",
    [
      "-v",
      "info",
      "-i",
      zeroOutput,
      "-i",
      remotionOutput,
      "-lavfi",
      "ssim",
      "-f",
      "null",
      "-",
    ],
    { ...context, timeoutMs: 120_000 },
  );
  const match = /All:([0-9.]+)/.exec(result.stdout + result.stderr);
  if (!match) throw new Error("Unable to parse SSIM output");
  return Number(match[1]);
}

async function validateOutput(output, args, context) {
  const metadata = await ffprobe(output, context);
  await decodeCheck(output, context);
  const stream = metadata.streams[0];
  if (args.width !== undefined && stream.width !== args.width) {
    throw new Error(`Width mismatch: ${stream.width} != ${args.width}`);
  }
  if (args.height !== undefined && stream.height !== args.height) {
    throw new Error(`Height mismatch: ${stream.height} != ${args.height}`);
  }
  if (args.fps !== undefined && stream.r_frame_rate !== args.fps) {
    throw new Error(`FPS mismatch: ${stream.r_frame_rate} != ${args.fps}`);
  }
  if (args.frames !== undefined && !output.endsWith(".png")) {
    const count = Number(stream.nb_read_frames ?? stream.nb_frames);
    if (count !== args.frames)
      throw new Error(`Frame count mismatch: ${count} != ${args.frames}`);
  }
  if (args.duration !== undefined && !output.endsWith(".png")) {
    if (Math.abs(Number(metadata.format.duration) - args.duration) > 0.001) {
      throw new Error(`Duration mismatch: ${metadata.format.duration}`);
    }
  }
  return metadata;
}

export function findUnsupportedTransition(entry) {
  const text = fs.readFileSync(entry, "utf8");
  return (
    MISSING_TRANSITIONS.find((name) =>
      text.includes(`@remotion/transitions/${name}`),
    ) ?? null
  );
}

export async function renderWithFallback(
  args,
  { exportRoot, env = process.env, execFileImpl } = {},
) {
  const started = performance.now();
  const report = {
    status: "error",
    engine: args.engine ?? "remotion",
    engine_version: args.engine === "zerochrome" ? "main" : "4.0.551",
    fidelity: args.fidelity ?? "balanced",
    fallback_reason: null,
    warnings: [],
    elapsed_ms: 0,
    exit_code: 1,
    input_sha256: null,
    output_sha256: null,
    ffprobe: null,
    visual: null,
  };
  const context = { exportRoot, env, execFileImpl };
  let tempDir = null;
  try {
    if (!["remotion", "zerochrome"].includes(report.engine))
      throw new RangeError("Engine must be remotion or zerochrome");
    if (!["balanced", "exact"].includes(report.fidelity))
      throw new RangeError("Fidelity must be balanced or exact");
    if (
      report.engine === "zerochrome" &&
      env.CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK !== "1"
    ) {
      throw new Error(
        "ZEROCHROME_LICENSE_ACK_REQUIRED: ZeroChrome has a custom No-Anthropic / No-Claude license. Review the license and set CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK=1 only when your use is permitted.",
      );
    }
    const entry = resolveSafeExportPath(exportRoot, args.entry, {
      allowedExtensions: new Set([".tsx"]),
    });
    const output = resolveSafeExportPath(exportRoot, args.output);
    if (
      args.props !== undefined &&
      (args.props === null ||
        typeof args.props !== "object" ||
        Array.isArray(args.props))
    ) {
      throw new TypeError("Props must be a JSON object");
    }
    const timeoutMs = args.timeoutMs ?? 120_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 900_000) {
      throw new RangeError("timeoutMs must be between 1 and 900000");
    }
    context.timeoutMs = timeoutMs;
    report.input_sha256 = sha256(entry);
    report.fonts = Array.isArray(args.fonts) ? [...args.fonts] : [];
    for (const font of report.fonts) {
      if (font.startsWith("/") && !fs.existsSync(font))
        report.warnings.push(`FONT_FILE_MISSING:${font}`);
    }

    if (report.engine === "zerochrome") {
      const missing = findUnsupportedTransition(entry);
      if (missing) report.fallback_reason = `UNSUPPORTED_TRANSITION:${missing}`;
    }
    tempDir = fs.mkdtempSync(path.join(exportRoot, ".render-tmp-"));
    const zeroOutput = path.join(tempDir, `zerochrome${path.extname(output)}`);
    const remotionOutput = path.join(
      tempDir,
      `remotion${path.extname(output)}`,
    );
    let actualEngine = report.engine;

    if (actualEngine === "remotion") {
      await renderRemotion(entry, args.comp, remotionOutput, args, context);
    } else if (!report.fallback_reason) {
      await renderZero(entry, args.comp, zeroOutput, args, context);
      await renderRemotion(entry, args.comp, remotionOutput, args, context);
      if (report.fidelity === "exact") {
        const [zeroHash, remotionHash] = await Promise.all([
          frameHash(zeroOutput, tempDir, context),
          frameHash(remotionOutput, tempDir, context),
        ]);
        report.visual = {
          decoded_frame_hashes_equal: zeroHash === remotionHash,
        };
        if (zeroHash !== remotionHash)
          report.fallback_reason = "EXACT_FIDELITY_MISMATCH";
      } else if (output.endsWith(".mp4")) {
        const score = await ssim(zeroOutput, remotionOutput, context);
        report.visual = { ssim: score };
        if (score < 0.97)
          report.fallback_reason = "BALANCED_VISUAL_GATE_FAILED";
        else if (score < 1)
          report.warnings.push("VISUAL_FIDELITY_NOT_BIT_EXACT");
      }
    }

    if (report.fallback_reason) {
      actualEngine = "remotion";
      await renderRemotion(entry, args.comp, remotionOutput, args, context);
      report.status = "fallback";
    } else {
      report.status = "success";
    }
    const actualOutput =
      actualEngine === "zerochrome" ? zeroOutput : remotionOutput;
    report.engine = actualEngine;
    report.engine_version = actualEngine === "zerochrome" ? "main" : "4.0.551";
    report.ffprobe = await validateOutput(actualOutput, args, context);
    report.output_sha256 = sha256(actualOutput);
    fs.renameSync(actualOutput, output);
    report.exit_code = 0;
  } catch (error) {
    report.status = "error";
    report.error = error?.message ?? String(error);
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    report.elapsed_ms = Number((performance.now() - started).toFixed(3));
  }
  return report;
}
