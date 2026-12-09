// Deterministic FFmpeg EDL compiler, ASS HUD generator, and video renderer.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_RENDER_TIMEOUT_MS,
  MAX_RENDER_TIMEOUT_MS,
  runExternalCli,
} from "./external-cli.mjs";
import { resolveExportRoot, resolveSafeExportPath } from "./path-guard.mjs";

export const MIN_SPEED = 0.25;
export const MAX_SPEED = 200;
export const DEFAULT_MAX_ATEMPO_SPEED = 8.0;
export const DEFAULT_HUD_INTERVAL_SEC = 1.0;
export const MAX_HUD_EVENTS = 3600;

export const INPUT_VIDEO_EXTENSIONS = Object.freeze(
  new Set([".mp4", ".mkv", ".mov", ".webm"]),
);
export const OUTPUT_VIDEO_EXTENSIONS = Object.freeze(
  new Set([".mp4", ".mkv", ".mov", ".webm"]),
);
export const OVERLAY_EXTENSIONS = Object.freeze(
  new Set([".mp4", ".mkv", ".mov", ".webm", ".png"]),
);
export const AUDIO_EXTENSIONS = Object.freeze(
  new Set([".wav", ".aac", ".m4a", ".mp4", ".mkv", ".mov", ".webm"]),
);
export const JSON_EXTENSIONS = Object.freeze(new Set([".json"]));
export const AUDIO_MODES = Object.freeze(
  new Set(["sync", "mute", "replace", "align-external"]),
);
export const HUD_POSITIONS = Object.freeze(
  new Set(["top-left", "top-right", "bottom-left", "bottom-right"]),
);

function createEdlError(code, message, cause = undefined) {
  const err = new Error(message);
  err.code = code;
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `${label} must be a finite number`,
    );
  }
  return value;
}

function sanitizeAssText(text) {
  return String(text ?? "")
    .replace(/[\r\n\0]+/g, " ")
    .replace(/\\/g, "/")
    .replace(/[{}]/g, "")
    .trim();
}

function formatNumber(n) {
  return Number(n.toFixed(6)).toString();
}

function formatWallClock(totalSeconds) {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatAssTimestamp(totalSeconds) {
  const clampedMs = Math.max(0, Math.round(totalSeconds * 100) * 10);
  const cs = Math.floor((clampedMs % 1000) / 10);
  const totalSec = Math.floor(clampedMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function formatMultiplier(speed) {
  const rounded = Number(speed.toFixed(2));
  return `${rounded}x`;
}

function escapeAssFilterPath(filePath) {
  return filePath
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

/**
 * Decompose an arbitrary positive speed multiplier into chained FFmpeg `atempo`
 * stages where every stage stays strictly inside `[0.5, 2.0]`.
 */
export function buildAtempoFilters(speed) {
  assertFiniteNumber(speed, "speed");
  if (speed <= 0) {
    throw createEdlError("CAIRN_EDL_INVALID_ARGS", "speed must be > 0");
  }
  const filters = [];
  let remaining = speed;
  while (remaining > 2.0 + 1e-9) {
    filters.push("atempo=2.0");
    remaining /= 2.0;
  }
  while (remaining < 0.5 - 1e-9) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
  }
  if (Math.abs(remaining - 1.0) > 1e-6) {
    filters.push(`atempo=${formatNumber(remaining)}`);
  }
  return filters;
}

/**
 * Parse Cairn `phase_events.json` (`{"events": [{"name": "...", "sec": 0}, ...]}`)
 * into validated events and optional segment proposals.
 */
export function parsePhaseEvents(
  rawOrObj,
  {
    phaseSpeeds = undefined,
    defaultSpeed = 1.0,
    totalDurationSec = undefined,
    allowOpenTail = false,
  } = {},
) {
  let parsed = rawOrObj;
  if (typeof rawOrObj === "string") {
    try {
      parsed = JSON.parse(rawOrObj);
    } catch (err) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `Invalid phase_events JSON: ${err.message}`,
        err,
      );
    }
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.events)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "phase_events.json must be an object with an 'events' array",
    );
  }
  if (parsed.events.length === 0) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "phase_events.events must contain at least one event",
    );
  }

  if (totalDurationSec !== undefined) {
    assertFiniteNumber(totalDurationSec, "totalDurationSec");
    if (totalDurationSec <= 0) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        "totalDurationSec must be > 0",
      );
    }
  }
  assertFiniteNumber(defaultSpeed, "defaultSpeed");
  if (defaultSpeed < MIN_SPEED || defaultSpeed > MAX_SPEED) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `defaultSpeed must be in [${MIN_SPEED}, ${MAX_SPEED}]`,
    );
  }

  const events = parsed.events.map((ev, index) => {
    if (!isPlainObject(ev)) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `events[${index}] must be an object`,
      );
    }
    const name =
      typeof ev.name === "string" && ev.name.trim()
        ? ev.name.trim()
        : typeof ev.label === "string" && ev.label.trim()
          ? ev.label.trim()
          : "";
    if (!name || name.includes("\0")) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `events[${index}].name must be a non-empty string`,
      );
    }
    const sec = assertFiniteNumber(ev.sec, `events[${index}].sec`);
    if (sec < 0) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `events[${index}].sec must be >= 0`,
      );
    }
    let endSec;
    if (ev.endSec !== undefined) {
      endSec = assertFiniteNumber(ev.endSec, `events[${index}].endSec`);
      if (endSec <= sec) {
        throw createEdlError(
          "CAIRN_EDL_INVALID_ARGS",
          `events[${index}].endSec must be > sec`,
        );
      }
    }
    let speed;
    if (ev.speed !== undefined) {
      speed = assertFiniteNumber(ev.speed, `events[${index}].speed`);
    }
    const mute = ev.mute === undefined ? undefined : Boolean(ev.mute);
    const label =
      typeof ev.label === "string" && ev.label.trim() ? ev.label.trim() : name;
    return { name, label, sec, endSec, speed, mute };
  });

  for (let i = 1; i < events.length; i++) {
    if (events[i].sec < events[i - 1].sec) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `events[${i}].sec (${events[i].sec}) must not precede events[${i - 1}].sec (${events[i - 1].sec})`,
      );
    }
  }

  const segments = [];
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const next = events[i + 1];
    const isTerminalEndMarker =
      !next &&
      cur.endSec === undefined &&
      totalDurationSec !== undefined &&
      events.length > 1 &&
      Math.abs(cur.sec - totalDurationSec) < 1e-6;
    if (isTerminalEndMarker) {
      continue;
    }

    let endSec = cur.endSec ?? (next ? next.sec : totalDurationSec);
    if (endSec === undefined) {
      if (allowOpenTail) {
        endSec = null;
      } else {
        throw createEdlError(
          "CAIRN_EDL_INVALID_ARGS",
          `Cannot determine endSec for final event '${cur.name}' at ${cur.sec}s; provide totalDurationSec or event.endSec`,
        );
      }
    }
    if (endSec !== null && endSec <= cur.sec) {
      if (next && Math.abs(endSec - cur.sec) < 1e-9) {
        continue;
      }
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `Segment '${cur.name}' has endSec (${endSec}) <= startSec (${cur.sec})`,
      );
    }

    const rule =
      phaseSpeeds && Object.hasOwn(phaseSpeeds, cur.name)
        ? phaseSpeeds[cur.name]
        : undefined;
    const ruleSpeed =
      typeof rule === "number"
        ? rule
        : isPlainObject(rule) && rule.speed !== undefined
          ? rule.speed
          : undefined;
    const ruleMute = isPlainObject(rule) ? rule.mute : undefined;
    const ruleLabel =
      isPlainObject(rule) && typeof rule.label === "string"
        ? rule.label
        : undefined;

    const speed = cur.speed ?? ruleSpeed ?? defaultSpeed;
    assertFiniteNumber(speed, `segment[${i}].speed`);
    if (speed < MIN_SPEED || speed > MAX_SPEED) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `Segment '${cur.name}' speed ${speed} out of range [${MIN_SPEED}, ${MAX_SPEED}]`,
      );
    }

    segments.push({
      startSec: cur.sec,
      endSec,
      speed,
      label: sanitizeAssText(ruleLabel ?? cur.label),
      mute: Boolean(cur.mute ?? ruleMute ?? false),
    });
  }

  if (segments.length === 0) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "phase_events produced zero non-empty segments",
    );
  }

  return { events, segments };
}

/**
 * Validate explicit EDL segments and compute source + output timeline bounds.
 */
export function normalizeEdlSegments(rawSegments) {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "segments must be a non-empty array",
    );
  }

  let outCursor = 0;
  return rawSegments.map((seg, index) => {
    if (!isPlainObject(seg)) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `segments[${index}] must be an object`,
      );
    }
    const startSec = assertFiniteNumber(
      seg.startSec,
      `segments[${index}].startSec`,
    );
    const endSec = assertFiniteNumber(seg.endSec, `segments[${index}].endSec`);
    if (startSec < 0 || endSec <= startSec) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `segments[${index}] must satisfy 0 <= startSec < endSec`,
      );
    }

    const speed =
      seg.speed === undefined
        ? 1.0
        : assertFiniteNumber(seg.speed, `segments[${index}].speed`);
    if (speed < MIN_SPEED || speed > MAX_SPEED) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `segments[${index}].speed (${speed}) must be within [${MIN_SPEED}, ${MAX_SPEED}]`,
      );
    }

    const sourceDurationSec = endSec - startSec;
    const outputDurationSec = sourceDurationSec / speed;
    const outStartSec = outCursor;
    const outEndSec = outCursor + outputDurationSec;
    outCursor = outEndSec;

    return {
      index,
      startSec,
      endSec,
      speed,
      label: sanitizeAssText(seg.label ?? ""),
      mute: Boolean(seg.mute),
      sourceDurationSec,
      outputDurationSec,
      outStartSec,
      outEndSec,
    };
  });
}

/**
 * Generate a deterministic SubStation Alpha (`.ass`) HUD overlay displaying
 * live recording wall-clock, speed multiplier badge, and phase label.
 */
export function generateHudAss(segments, hud = {}) {
  if (hud === false || (isPlainObject(hud) && hud.enabled === false)) {
    return null;
  }
  const opts = isPlainObject(hud) ? hud : {};
  const position = opts.position ?? "top-left";
  if (!HUD_POSITIONS.has(position)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `hud.position must be one of: ${[...HUD_POSITIONS].join(", ")}`,
    );
  }

  const playResX = opts.playResX ?? 1920;
  const playResY = opts.playResY ?? 1080;
  const fontSize = opts.fontSize ?? 34;
  const showWallClock = opts.showWallClock ?? true;
  const showMultiplier = opts.showMultiplier ?? true;
  const showLabel = opts.showLabel ?? true;
  const requestedInterval =
    opts.intervalSec === undefined
      ? DEFAULT_HUD_INTERVAL_SEC
      : opts.intervalSec;
  assertFiniteNumber(requestedInterval, "hud.intervalSec");
  if (requestedInterval <= 0) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "hud.intervalSec must be > 0",
    );
  }

  const alignmentMap = {
    "bottom-left": 1,
    "bottom-right": 3,
    "top-left": 7,
    "top-right": 9,
  };
  const alignment = alignmentMap[position];
  const totalOutputSec = segments.reduce(
    (sum, s) => sum + s.outputDurationSec,
    0,
  );
  const stepSec = Math.max(requestedInterval, totalOutputSec / MAX_HUD_EVENTS);

  const lines = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: CairnHud,DejaVu Sans Mono,${fontSize},&H00F8FAFC,&H000000FF,&H000F172A,&HA00F172A,-1,0,0,0,100,100,0,0,3,6,0,${alignment},36,36,28,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  for (const seg of segments) {
    let cursor = seg.outStartSec;
    while (cursor < seg.outEndSec - 1e-4) {
      const next = Math.min(seg.outEndSec, cursor + stepSec);
      const dtOut = cursor - seg.outStartSec;
      const wallSec = seg.startSec + dtOut * seg.speed;
      const parts = [];
      if (showMultiplier) parts.push(`[${formatMultiplier(seg.speed)}]`);
      if (showLabel && seg.label) parts.push(seg.label);
      if (showWallClock) parts.push(formatWallClock(wallSec));
      const text = parts.join("  |  ") || formatMultiplier(seg.speed);
      lines.push(
        `Dialogue: 0,${formatAssTimestamp(cursor)},${formatAssTimestamp(next)},CairnHud,,0,0,0,,${text}`,
      );
      cursor = next;
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Probe a media file inside `exportRoot` via `ffprobe` (`shell: false`).
 */
export async function probeMediaFile(
  mediaRelPath,
  {
    exportRoot = undefined,
    env = process.env,
    execFileImpl = undefined,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  } = {},
) {
  const root = resolveExportRoot({ exportRoot, env });
  fs.mkdirSync(root, { recursive: true });
  const safePath = resolveSafeExportPath(root, mediaRelPath, {
    allowedExtensions: AUDIO_EXTENSIONS,
  });
  if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `Media file does not exist inside exportRoot: ${mediaRelPath}`,
    );
  }

  const res = await runExternalCli(
    "ffprobe",
    [
      "-v",
      "quiet",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      safePath,
    ],
    { env, execFileImpl, timeoutMs },
  );

  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    throw createEdlError(
      "CAIRN_EDL_PROBE_FAILED",
      `Invalid JSON returned by ffprobe: ${err.message}`,
      err,
    );
  }

  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video") ?? null;
  const audioStream = streams.find((s) => s.codec_type === "audio") ?? null;
  const rawDuration =
    parsed?.format?.duration ??
    videoStream?.duration ??
    audioStream?.duration ??
    null;
  const durationSec =
    rawDuration !== null && Number.isFinite(Number(rawDuration))
      ? Number(rawDuration)
      : null;

  let fps = null;
  const rateRaw = videoStream?.avg_frame_rate || videoStream?.r_frame_rate;
  if (typeof rateRaw === "string" && rateRaw.includes("/")) {
    const [num, den] = rateRaw.split("/").map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      fps = Number((num / den).toFixed(4));
    }
  }

  return {
    kind: "media",
    path: path.relative(fs.realpathSync(root), safePath),
    formatName: parsed?.format?.format_name ?? null,
    durationSec,
    sizeBytes: fs.statSync(safePath).size,
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    width: videoStream?.width ?? null,
    height: videoStream?.height ?? null,
    fps,
    videoCodec: videoStream?.codec_name ?? null,
    audioCodec: audioStream?.codec_name ?? null,
    streamCount: streams.length,
  };
}

function validateOverlays(overlays, realRoot) {
  if (overlays === undefined) return [];
  if (!Array.isArray(overlays)) {
    throw createEdlError("CAIRN_EDL_INVALID_ARGS", "overlays must be an array");
  }
  return overlays.map((ov, index) => {
    if (!isPlainObject(ov)) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `overlays[${index}] must be an object`,
      );
    }
    const safePath = resolveSafeExportPath(realRoot, ov.path, {
      allowedExtensions: OVERLAY_EXTENSIONS,
    });
    if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `overlays[${index}].path does not exist inside exportRoot: ${ov.path}`,
      );
    }
    const startSec =
      ov.startSec === undefined
        ? 0
        : assertFiniteNumber(ov.startSec, `overlays[${index}].startSec`);
    if (startSec < 0) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `overlays[${index}].startSec must be >= 0`,
      );
    }
    let durationSec = null;
    if (ov.durationSec !== undefined && ov.durationSec !== null) {
      durationSec = assertFiniteNumber(
        ov.durationSec,
        `overlays[${index}].durationSec`,
      );
      if (durationSec <= 0) {
        throw createEdlError(
          "CAIRN_EDL_INVALID_ARGS",
          `overlays[${index}].durationSec must be > 0`,
        );
      }
    }
    const x =
      ov.x === undefined ? 0 : assertFiniteNumber(ov.x, `overlays[${index}].x`);
    const y =
      ov.y === undefined ? 0 : assertFiniteNumber(ov.y, `overlays[${index}].y`);
    const alpha =
      ov.alpha === undefined
        ? 1
        : assertFiniteNumber(ov.alpha, `overlays[${index}].alpha`);
    if (alpha <= 0 || alpha > 1) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `overlays[${index}].alpha must be in (0, 1]`,
      );
    }
    return {
      safePath,
      ext: path.extname(safePath).toLowerCase(),
      startSec,
      durationSec,
      x: Math.round(x),
      y: Math.round(y),
      alpha,
    };
  });
}

function validateAudioConfig(audio, realRoot) {
  if (audio === undefined) {
    return {
      mode: "sync",
      externalAudioPath: null,
      externalAudioOffsetSec: 0,
      maxAtempoSpeed: DEFAULT_MAX_ATEMPO_SPEED,
    };
  }
  if (!isPlainObject(audio)) {
    throw createEdlError("CAIRN_EDL_INVALID_ARGS", "audio must be an object");
  }
  const mode = audio.mode ?? "sync";
  if (typeof mode !== "string" || !AUDIO_MODES.has(mode)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `audio.mode must be one of: ${[...AUDIO_MODES].join(", ")}`,
    );
  }
  const maxAtempoSpeed =
    audio.maxAtempoSpeed === undefined
      ? DEFAULT_MAX_ATEMPO_SPEED
      : assertFiniteNumber(audio.maxAtempoSpeed, "audio.maxAtempoSpeed");
  if (maxAtempoSpeed < 1.0 || maxAtempoSpeed > MAX_SPEED) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `audio.maxAtempoSpeed must be in [1, ${MAX_SPEED}]`,
    );
  }

  let externalAudioPath = null;
  let externalAudioOffsetSec = 0;
  if (mode === "replace" || mode === "align-external") {
    if (
      typeof audio.externalAudioPath !== "string" ||
      !audio.externalAudioPath.trim()
    ) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `audio.externalAudioPath is required when audio.mode is '${mode}'`,
      );
    }
    externalAudioPath = resolveSafeExportPath(
      realRoot,
      audio.externalAudioPath,
      {
        allowedExtensions: AUDIO_EXTENSIONS,
      },
    );
    if (
      !fs.existsSync(externalAudioPath) ||
      !fs.statSync(externalAudioPath).isFile()
    ) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `audio.externalAudioPath does not exist inside exportRoot: ${audio.externalAudioPath}`,
      );
    }
    if (audio.externalAudioOffsetSec !== undefined) {
      externalAudioOffsetSec = assertFiniteNumber(
        audio.externalAudioOffsetSec,
        "audio.externalAudioOffsetSec",
      );
    }
  }

  return {
    mode,
    externalAudioPath,
    externalAudioOffsetSec,
    maxAtempoSpeed,
  };
}

function buildFfmpegCompilation({
  safeInputPath,
  renderTargetPath,
  assPath,
  assContent,
  segments,
  overlays,
  audioConfig,
  hasInputAudio,
  fps,
  videoCodec,
  crf,
  preset,
}) {
  const inputArgs = ["-y", "-i", safeInputPath];
  const overlayInputIndices = [];
  for (const ov of overlays) {
    const idx = 1 + overlayInputIndices.length;
    overlayInputIndices.push(idx);
    if (ov.ext === ".png") {
      inputArgs.push("-loop", "1");
      if (ov.durationSec !== null) {
        inputArgs.push("-t", formatNumber(ov.durationSec));
      }
    }
    inputArgs.push("-i", ov.safePath);
  }

  let externalAudioIdx = null;
  if (audioConfig.externalAudioPath) {
    externalAudioIdx = 1 + overlayInputIndices.length;
    inputArgs.push("-i", audioConfig.externalAudioPath);
  }

  const filterParts = [];
  const vLabels = [];
  for (const seg of segments) {
    const label = `v${seg.index}`;
    filterParts.push(
      `[0:v]trim=start=${formatNumber(seg.startSec)}:end=${formatNumber(seg.endSec)},setpts=(PTS-STARTPTS)/${formatNumber(seg.speed)}[${label}]`,
    );
    vLabels.push(`[${label}]`);
  }

  let currentVideo = "vcat";
  filterParts.push(
    `${vLabels.join("")}concat=n=${segments.length}:v=1:a=0[${currentVideo}]`,
  );

  if (fps !== undefined) {
    filterParts.push(`[${currentVideo}]fps=${formatNumber(fps)}[vfps]`);
    currentVideo = "vfps";
  }

  if (assContent && assPath) {
    filterParts.push(
      `[${currentVideo}]ass='${escapeAssFilterPath(assPath)}'[vhud]`,
    );
    currentVideo = "vhud";
  }

  for (let i = 0; i < overlays.length; i++) {
    const ov = overlays[i];
    const inIdx = overlayInputIndices[i];
    const ovChain = [`[${inIdx}:v]`];
    const ops = [];
    if (ov.durationSec !== null && ov.ext !== ".png") {
      ops.push(`trim=duration=${formatNumber(ov.durationSec)}`);
    }
    ops.push(`setpts=PTS-STARTPTS+${formatNumber(ov.startSec)}/TB`);
    if (ov.alpha < 1) {
      ops.push(
        `format=yuva420p,colorchannelmixer=aa=${formatNumber(ov.alpha)}`,
      );
    }
    const ovLabel = `ov${i}`;
    filterParts.push(`${ovChain[0]}${ops.join(",")}[${ovLabel}]`);

    const nextVideo = `vov${i}`;
    const enableExpr =
      ov.durationSec !== null
        ? `:enable='between(t,${formatNumber(ov.startSec)},${formatNumber(ov.startSec + ov.durationSec)})'`
        : `:enable='gte(t,${formatNumber(ov.startSec)})'`;
    filterParts.push(
      `[${currentVideo}][${ovLabel}]overlay=x=${ov.x}:y=${ov.y}${enableExpr}:eof_action=pass[${nextVideo}]`,
    );
    currentVideo = nextVideo;
  }

  const totalOutputSec = segments.reduce(
    (sum, s) => sum + s.outputDurationSec,
    0,
  );
  let hasOutputAudio = false;

  if (audioConfig.mode === "sync" && hasInputAudio) {
    const aLabels = [];
    for (const seg of segments) {
      const aLabel = `a${seg.index}`;
      if (seg.mute || seg.speed > audioConfig.maxAtempoSpeed) {
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${formatNumber(seg.outputDurationSec)}[${aLabel}]`,
        );
      } else {
        const atempo = buildAtempoFilters(seg.speed);
        const chain = [
          `[0:a]atrim=start=${formatNumber(seg.startSec)}:end=${formatNumber(seg.endSec)}`,
          "asetpts=PTS-STARTPTS",
          "aformat=sample_rates=48000:channel_layouts=stereo",
          ...atempo,
        ];
        filterParts.push(`${chain.join(",")}[${aLabel}]`);
      }
      aLabels.push(`[${aLabel}]`);
    }
    filterParts.push(
      `${aLabels.join("")}concat=n=${segments.length}:v=0:a=1[aout]`,
    );
    hasOutputAudio = true;
  } else if (
    (audioConfig.mode === "replace" || audioConfig.mode === "align-external") &&
    externalAudioIdx !== null
  ) {
    const ops = [];
    if (audioConfig.externalAudioOffsetSec > 0) {
      ops.push(
        `atrim=start=${formatNumber(audioConfig.externalAudioOffsetSec)}`,
      );
      ops.push("asetpts=PTS-STARTPTS");
    } else if (audioConfig.externalAudioOffsetSec < 0) {
      const delayMs = Math.round(
        Math.abs(audioConfig.externalAudioOffsetSec) * 1000,
      );
      ops.push(`adelay=${delayMs}|${delayMs}`);
    }
    ops.push("aformat=sample_rates=48000:channel_layouts=stereo");
    ops.push("apad");
    ops.push(`atrim=duration=${formatNumber(totalOutputSec)}`);
    filterParts.push(`[${externalAudioIdx}:a]${ops.join(",")}[aout]`);
    hasOutputAudio = true;
  }

  const filterComplex = filterParts.join(";");
  const outExt = path.extname(renderTargetPath).toLowerCase();
  const codecArgs = [
    "-c:v",
    videoCodec,
    "-pix_fmt",
    "yuv420p",
    ...(videoCodec === "libx264" || videoCodec === "libx265"
      ? ["-crf", String(crf), "-preset", preset]
      : []),
  ];

  const mapArgs = ["-map", `[${currentVideo}]`];
  if (hasOutputAudio) {
    mapArgs.push("-map", "[aout]", "-c:a", "aac", "-b:a", "192k");
  } else {
    mapArgs.push("-an");
  }

  const containerArgs =
    outExt === ".mp4" || outExt === ".mov" ? ["-movflags", "+faststart"] : [];

  const ffmpegArgs = [
    ...inputArgs,
    "-filter_complex",
    filterComplex,
    ...mapArgs,
    ...codecArgs,
    ...containerArgs,
    renderTargetPath,
  ];

  return { ffmpegArgs, filterComplex, hasOutputAudio, totalOutputSec };
}

/**
 * Compile and optionally execute an FFmpeg EDL pipeline from `phase_events.json`
 * or explicit `segments`, generating `.ass` HUD and optional alpha overlays.
 */
export async function renderEdl(
  args,
  { exportRoot = undefined, env = process.env, execFileImpl = undefined } = {},
) {
  if (!isPlainObject(args)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "renderEdl arguments must be an object",
    );
  }

  const root = resolveExportRoot({ exportRoot, env });
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);

  const safeInputPath = resolveSafeExportPath(realRoot, args.inputPath, {
    allowedExtensions: INPUT_VIDEO_EXTENSIONS,
  });
  if (!fs.existsSync(safeInputPath) || !fs.statSync(safeInputPath).isFile()) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `inputPath does not exist inside exportRoot: ${args.inputPath}`,
    );
  }

  const safeOutputPath = resolveSafeExportPath(realRoot, args.outputPath, {
    allowedExtensions: OUTPUT_VIDEO_EXTENSIONS,
  });

  const dryRun = Boolean(args.dryRun);
  const overlays = validateOverlays(args.overlays, realRoot);
  const audioConfig = validateAudioConfig(args.audio, realRoot);

  let hasInputAudio =
    args.hasInputAudio === undefined ? undefined : Boolean(args.hasInputAudio);
  let totalDurationSec = args.totalDurationSec;

  const needsProbeForDuration =
    !args.segments &&
    args.totalDurationSec === undefined &&
    (args.phaseEventsPath !== undefined || args.phaseEvents !== undefined);
  const needsProbeForAudio =
    !dryRun && audioConfig.mode === "sync" && hasInputAudio === undefined;

  if (!dryRun && (needsProbeForDuration || needsProbeForAudio)) {
    try {
      const probed = await probeMediaFile(
        path.relative(realRoot, safeInputPath),
        { exportRoot: realRoot, env, execFileImpl },
      );
      if (totalDurationSec === undefined && probed.durationSec !== null) {
        totalDurationSec = probed.durationSec;
      }
      if (hasInputAudio === undefined) {
        hasInputAudio = probed.hasAudio;
      }
    } catch (err) {
      if (needsProbeForDuration) {
        throw err;
      }
      // If duration is already known and ffprobe is absent in tests, preserve sync graph.
      hasInputAudio = true;
    }
  }
  if (hasInputAudio === undefined) {
    hasInputAudio = true;
  }

  let rawSegments;
  if (args.segments !== undefined) {
    rawSegments = args.segments;
  } else if (args.phaseEventsPath !== undefined) {
    const safeEventsPath = resolveSafeExportPath(
      realRoot,
      args.phaseEventsPath,
      { allowedExtensions: JSON_EXTENSIONS },
    );
    if (!fs.existsSync(safeEventsPath)) {
      throw createEdlError(
        "CAIRN_EDL_INVALID_ARGS",
        `phaseEventsPath does not exist inside exportRoot: ${args.phaseEventsPath}`,
      );
    }
    const rawJson = fs.readFileSync(safeEventsPath, "utf8");
    rawSegments = parsePhaseEvents(rawJson, {
      phaseSpeeds: args.phaseSpeeds,
      defaultSpeed: args.defaultSpeed ?? 1.0,
      totalDurationSec,
    }).segments;
  } else if (args.phaseEvents !== undefined) {
    rawSegments = parsePhaseEvents(args.phaseEvents, {
      phaseSpeeds: args.phaseSpeeds,
      defaultSpeed: args.defaultSpeed ?? 1.0,
      totalDurationSec,
    }).segments;
  } else {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "Provide either segments, phaseEventsPath, or phaseEvents",
    );
  }

  const segments = normalizeEdlSegments(rawSegments);
  const assContent = generateHudAss(segments, args.hud);

  const fps =
    args.fps === undefined ? undefined : assertFiniteNumber(args.fps, "fps");
  if (fps !== undefined && (fps <= 0 || fps > 120)) {
    throw createEdlError("CAIRN_EDL_INVALID_ARGS", "fps must be in (0, 120]");
  }
  const videoCodec =
    typeof args.videoCodec === "string" && args.videoCodec.trim()
      ? args.videoCodec.trim()
      : "libx264";
  if (!/^[a-z0-9_]+$/i.test(videoCodec)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `Unsupported videoCodec: ${videoCodec}`,
    );
  }
  const crf = args.crf === undefined ? 18 : assertFiniteNumber(args.crf, "crf");
  if (!Number.isInteger(crf) || crf < 0 || crf > 51) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      "crf must be an integer in [0, 51]",
    );
  }
  const preset =
    typeof args.preset === "string" && args.preset.trim()
      ? args.preset.trim()
      : "medium";
  if (!/^[a-z0-9_]+$/i.test(preset)) {
    throw createEdlError(
      "CAIRN_EDL_INVALID_ARGS",
      `Unsupported preset: ${preset}`,
    );
  }

  const timeoutMs =
    args.timeoutMs === undefined
      ? DEFAULT_RENDER_TIMEOUT_MS
      : Math.min(
          assertFiniteNumber(args.timeoutMs, "timeoutMs"),
          MAX_RENDER_TIMEOUT_MS,
        );
  if (timeoutMs <= 0) {
    throw createEdlError("CAIRN_EDL_INVALID_ARGS", "timeoutMs must be > 0");
  }

  const outDir = path.dirname(safeOutputPath);
  const outExt = path.extname(safeOutputPath).toLowerCase();
  const outBase = path.basename(safeOutputPath, outExt);

  if (dryRun) {
    const previewAssPath = assContent ? "/tmp/cairn-edl-dryrun/hud.ass" : null;
    const compiled = buildFfmpegCompilation({
      safeInputPath,
      renderTargetPath: safeOutputPath,
      assPath: previewAssPath,
      assContent,
      segments,
      overlays,
      audioConfig,
      hasInputAudio,
      fps,
      videoCodec,
      crf,
      preset,
    });
    return {
      ok: true,
      dryRun: true,
      outputPath: path.relative(realRoot, safeOutputPath),
      segmentCount: segments.length,
      segments,
      totalSourceSec: segments.reduce((s, x) => s + x.sourceDurationSec, 0),
      totalOutputSec: compiled.totalOutputSec,
      audioMode: audioConfig.mode,
      hasOutputAudio: compiled.hasOutputAudio,
      assContent,
      filterComplex: compiled.filterComplex,
      ffmpegArgs: compiled.ffmpegArgs,
    };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cairn-edl-"));
  const assPath = assContent ? path.join(tmpDir, "hud.ass") : null;
  const tmpOut = path.join(
    outDir,
    `.${outBase}.${process.pid}.${randomBytes(6).toString("hex")}.tmp${outExt}`,
  );

  try {
    if (assContent && assPath) {
      fs.writeFileSync(assPath, assContent, { encoding: "utf8", mode: 0o600 });
    }

    const compiled = buildFfmpegCompilation({
      safeInputPath,
      renderTargetPath: tmpOut,
      assPath,
      assContent,
      segments,
      overlays,
      audioConfig,
      hasInputAudio,
      fps,
      videoCodec,
      crf,
      preset,
    });

    const startedAt = performance.now();
    await runExternalCli("ffmpeg", compiled.ffmpegArgs, {
      env,
      execFileImpl,
      timeoutMs,
    });

    let stat;
    try {
      stat = fs.statSync(tmpOut);
    } catch {
      throw createEdlError(
        "CAIRN_EDL_RENDER_FAILED",
        "ffmpeg exited without producing output video",
      );
    }
    if (!stat.isFile()) {
      throw createEdlError(
        "CAIRN_EDL_RENDER_FAILED",
        "ffmpeg render output is not a regular file",
      );
    }

    fs.renameSync(tmpOut, safeOutputPath);
    const bytes = fs.statSync(safeOutputPath).size;
    const elapsedSec = Math.max(
      1e-6,
      Number(((performance.now() - startedAt) / 1000).toFixed(6)),
    );

    return {
      ok: true,
      dryRun: false,
      outputPath: path.relative(realRoot, safeOutputPath),
      bytes,
      segmentCount: segments.length,
      totalSourceSec: segments.reduce((s, x) => s + x.sourceDurationSec, 0),
      totalOutputSec: compiled.totalOutputSec,
      audioMode: audioConfig.mode,
      hasOutputAudio: compiled.hasOutputAudio,
      elapsedSec,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(tmpOut)) {
      fs.rmSync(tmpOut, { force: true });
    }
  }
}
