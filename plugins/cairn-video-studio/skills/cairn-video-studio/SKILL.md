---
name: cairn-video-studio
description: "Zero-shell broadcast video assembly for Cairn Browser + DeepSeek/Neon AI Agents combining raw_uncut_x11.mkv, phase_events.json, MiniMax-H3 FL2VA MP4, Apache-2.0 HyperFrames (hyperframes@0.10.25) overlays, and deterministic FFmpeg speed-ramp EDL."
---

# Cairn Video Studio

Use this Skill whenever you inspect recordings, render HTML/CSS/JS intro/outro cards or transparent alpha overlays with HyperFrames (`hyperframes@0.10.25`), or assemble multi-speed broadcast deliverables inside Cairn Browser (`plugins/cairn-video-studio`). Use the 4 typed stdio MCP tools instead of writing custom shell commands or raw `ffmpeg` scripts.

Start the standalone MCP server (zero runtime dependencies, `exportRoot` jail):

```bash
node plugins/cairn-video-studio/bin/cairn-video-studio.mjs --export-root ./exports
```

## 1. Zero-Shell 4-Tool MCP Workflow

Execute these 4 MCP tools in order:

1. **`video_doctor`**:
   - Preflight local `ffmpeg`, `ffprobe`, and `hyperframes@0.10.25` (`hyperframes doctor`).
   - Optional AI generators (`whisper`, `kokoro`, `musicgen`) are informational only and never fail readiness. If `hyperframes` is missing, install locally with `npm install -g hyperframes@0.10.25` (no automatic `npx` downloads).
2. **`video_inspect`**:
   - Inspect media duration, resolution, codec, frame rate, audio streams (via `ffprobe`), and Cairn `phase_events.json` (`{"events": [{"name": "...", "sec": 0}, ...]}`).
3. **`video_render_hyperframes`**:
   - Scaffold (`blank`, `title-card`, `lower-third`, `broadcast-hud`, or custom `files: { html, css, js }`), validate (`hyperframes check`), and render local HTML/CSS/JS compositions (`hyperframes render -c <comp.html> -o <out> --fps <fps> --quality <low|medium|high> --format <mp4|webm|mov|gif|png-sequence> --workers <n>`).
   - Use `--format webm` (VP9/alpha) or `--format mov` (ProRes 4444/alpha) for transparent lower-thirds and HUD overlays; use `--format mp4` for opaque intro/outro title cards.
   - Optional flags: `--no-browser-gpu`, `--frames-cache-dir`, `--variables <json>`.
4. **`video_render_edl`**:
   - Compile `phase_events.json` or explicit `segments: [{ startSec, endSec, speed, label, mute }]` (`speed` in `[0.25, 200]`) into a deterministic FFmpeg filtergraph.
   - Combine Cairn's real `raw_uncut_x11.mkv` capture + `MiniMax-H3 FL2VA` MP4 clips + HyperFrames intro/outro cards and alpha overlays (`overlays: [{ path, startSec, durationSec, x, y, alpha }]`).
   - Emit `.ass` HUD subtitles automatically (live wall-clock, multiplier badge such as `105x` / `55x` / `1.0x`, and phase label) without raw `drawtext` escaping hazards.
   - Route audio via `audio.mode`: `"sync"` (chains `atempo` in `[0.5, 2.0]` up to `maxAtempoSpeed`, muting faster timelapse segments), `"mute"`, `"replace"`, or `"align-external"` (`externalAudioPath` + `externalAudioOffsetSec`).
   - Pass `dryRun: true` first to verify the compiled EDL plan, FFmpeg `argv`, and `.ass` subtitle script before encoding.

## 2. Broadcast Speed-Ramp Recipe (X11 + MiniMax-H3 + HyperFrames)

Follow this deterministic assembly pattern for long GPU/3D runs:

1. **Inspect inputs**: Run `video_inspect` on `raw_uncut_x11.mkv`, `phase_events.json`, and the `MiniMax-H3 FL2VA` `.mp4` cut.
2. **Render cards & alpha overlays**: Call `video_render_hyperframes` for an opaque `title-card` (`mp4`) and a transparent `broadcast-hud` / `lower-third` (`webm` or `mov`).
3. **Assemble speed-ramped EDL**: Call `video_render_edl` with `dryRun: true`, then `dryRun: false`:
   - Compress long idle/render phases at `105x` or `55x` with live wall-clock & multiplier `.ass` HUD.
   - Drop to `1.0x` real-time for key UI/3D reveals and MiniMax-H3 FL2VA neural cinema cuts (`overlays` or concatenated segments).
   - Align native 32kHz H3 stereo audio or narration with `audio.mode: "align-external"` or `"sync"`.

## 3. Strict Local-Only Security Contract

- **Zero shell execution**: Invokes `ffmpeg`, `ffprobe`, and `hyperframes` strictly via `execFile(..., { shell: false })` using `CAIRN_VIDEO_FFMPEG_BIN`, `CAIRN_VIDEO_FFPROBE_BIN`, `CAIRN_VIDEO_HYPERFRAMES_BIN`, or `PATH` lookup. Never calls `exec`, `execSync`, `spawnSync`, or `sh -c`.
- **No daemon or network egress**: `preview` daemons and `cloud`, `share`, or `publish` commands are explicitly blocked.
- **Clean child environment**: Passes only allowlisted env vars and pins `HYPERFRAMES_SKIP_SKILLS=1` and `HYPERFRAMES_TELEMETRY_DISABLED=1` so global skill installs and telemetry stay disabled.
- **Export path jail**: Every path is `realpath`-contained inside `CAIRN_VIDEO_EXPORT_ROOT` (`--export-root` / `cwd`), rejecting `..` traversal, symlink escapes, NUL bytes, leading `-` filenames, and extensions outside `.mp4`, `.mkv`, `.mov`, `.webm`, `.wav`, `.aac`, `.m4a`, `.json`, `.html`, `.css`, `.js`, `.png`, `.ass`.
