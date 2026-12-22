# `@cairn/video-studio`

Zero-dependency stdio MCP plugin combining Apache-2.0 **HyperFrames** HTML/CSS/JS composition rendering with deterministic **FFmpeg** edit-decision-list (EDL) assembly for Cairn Browser.

## Requirements

- **Node.js `>=20`** (`"dependencies": {}`, pure Node ESM).
- **`ffmpeg` and `ffprobe`** available on `PATH` or configured via `CAIRN_VIDEO_FFMPEG_BIN` / `CAIRN_VIDEO_FFPROBE_BIN`.
- **HyperFrames CLI (`hyperframes@0.10.25`)** available on `PATH` or configured via `CAIRN_VIDEO_HYPERFRAMES_BIN` (install with `npm install -g hyperframes@0.10.25`; optional `whisper`, `kokoro`, and `musicgen` packages are never required).

## Usage

```bash
node plugins/cairn-video-studio/bin/cairn-video-studio.mjs --export-root ./exports
```

Flags:

- `--export-root <dir>`: Fallback export jail root when `CAIRN_VIDEO_EXPORT_ROOT` is unset (defaults to `process.cwd()`).
- `--version`, `-v`: Print package version (`0.1.0`).
- `--help`, `-h`: Print CLI usage.

## MCP Tools (9)

1. **`video_doctor`** — Probe `ffmpeg`, `ffprobe`, and `hyperframes` (`hyperframes doctor`), returning availability, versions, required check status (never failing on missing optional `whisper`/`kokoro`/`musicgen`), and actionable install hints.
2. **`video_inspect`** — Inspect a media file (`.mp4`, `.mkv`, `.mov`, `.webm`, `.wav`, `.aac`, `.m4a`) via `ffprobe` JSON output or parse Cairn `phase_events.json` (`{"events": [{"name": "...", "sec": 0}]}`) inside `exportRoot`.
3. **`video_render_edl`** — Compile Cairn `phase_events.json` or explicit `segments` (`speed` in `[0.25, 200]`) into deterministic FFmpeg filtergraphs with `.ass` live wall-clock/multiplier/phase HUD overlays, optional HyperFrames alpha overlay compositing, `audio.mode` (`sync` | `mute` | `replace` | `align-external`) with `[0.5, 2.0]` `atempo` chaining, and `dryRun` plan generation.
4. **`video_render_hyperframes`** — Scaffold (`blank`, `title-card`, `lower-third`, `broadcast-hud` or custom `files`), validate (`hyperframes check` / `lint`), and locally render (`hyperframes render -c ... -o ... --fps ... --quality ... --format ... --workers ...`) inside `exportRoot`.

5. **`video_render_remotion`** — Render TSX with Remotion by default or explicitly opt into ZeroChrome (`engine=zerochrome`) with `balanced`/`exact` fidelity modes, unsupported-transition fallback, output SHA-256, ffprobe/decode validation, and real-engine reporting.
6. **`fight_director_get_playbook`** — Return the bundled `cairn-fight-director` v2.0.0 SKILL playbook, decoupled From-Zero 3D pipeline contract, and empirically proven RTX 3080 `recommendedRenderProfile` (`61f-73f` atomic shots, Pika 6-step LCM `cfg=1.0`, first+last frame ONLY).
7. **`fight_director_validate_manifest`** — Deterministically validate an AI agent's H3-Image + H3 FL2VA combat manifest against zero-blooper hard rules and v2.0.0 non-breaking advisories (`frames > 73` / `durationSec > 3.1`, mid-frame `pins` / high-CFG Euler anti-patterns).
8. **`camera_craft_get_playbook`** — Return the bundled `cairn-camera-craft` v1.0.0 SKILL playbook, 22-move catalog (`basic`, `orbit_follow`, `impact_transition`), universal slot grammar (`<first_frame>`, `<last_frame>`, `<ref_char_*>`, `<ref_scene_*>`), and engine profile contracts.
9. **`camera_craft_validate_plan`** — Deterministically validate an engine-agnostic camera plan against contiguous non-overlapping `[startSec, endSec]` segments, 1 primary move per segment, 4-part fields (`camera`, `subject`, `environment`, `pacing`), `firstFrame`/`lastFrame` vs `referenceImages` mutual exclusion, `aspectRatio` lock, and engine limits.

## Environment Variables

- `CAIRN_VIDEO_EXPORT_ROOT`: Canonical export jail directory (highest precedence over `--export-root` and `process.cwd()`).
- `CAIRN_VIDEO_FFMPEG_BIN`: Optional path or command name for `ffmpeg`.
- `CAIRN_VIDEO_FFPROBE_BIN`: Optional path or command name for `ffprobe`.
- `CAIRN_VIDEO_HYPERFRAMES_BIN`: Optional path or command name for `hyperframes`.
- `CAIRN_VIDEO_REMOTION_BIN`: Optional executable used for the default Remotion renderer and fallbacks.
- `CAIRN_VIDEO_ZEROCHROME_BIN`: Optional executable used only for explicit `engine=zerochrome` renders.
- `CAIRN_VIDEO_ZEROCHROME_ROOT`: Optional ZeroChrome checkout root (defaults to `<exportRoot>/zerochrome`).
- `CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK`: Required value `1` before any `engine=zerochrome` render. This is an explicit user acknowledgment of ZeroChrome's custom No-Anthropic / No-Claude license; it is never set automatically.

## Zero-Shell Security Contract

- **No Shell Execution:** Subprocesses are spawned strictly via `node:child_process` `execFile` with `shell: false`. No `exec`, `execSync`, `spawnSync`, `sh -c`, or `npx` auto-fetch is ever used.
- **Minimal Child Environment:** Subprocesses receive only allowlisted keys (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `DISPLAY`, `XAUTHORITY`, `XDG_RUNTIME_DIR`) plus forced `HYPERFRAMES_SKIP_SKILLS=1` and `HYPERFRAMES_TELEMETRY_DISABLED=1`.
- **Canonical Realpath Jail (`src/path-guard.mjs`):** All input/output paths must stay inside `exportRoot` after symlink resolution; NUL bytes, `..` traversal, absolute paths, leading `-` filenames, symlink escapes, and disallowed extensions are rejected.
- **Local-Only HyperFrames Guard:** `preview`, `cloud`, `share`, and `publish` subcommands/actions are explicitly blocked.
- **Bounded Execution:** Subprocesses run with timeouts, `SIGKILL`, bounded `maxBuffer`, and atomic temporary-file rename on success.

## Featured Marketplace

`cairn-video-studio` is published in the official Cairn Featured Marketplace catalog ([`plugins/marketplace.json`](../marketplace.json), collection `cairn-cinema-studio-trio`) as an opt-in featured studio plugin (`distribution: "marketplace_featured"`, `bundledInDeb: false`). Core `cairn` ships pre-installed inside the Cairn Browser `.deb` (`distribution: "default_preinstalled"`, `bundledInDeb: true`), while `cairn-3d-studio` and `cairn-video-studio` remain decoupled marketplace plugins that add Blender/CSG 3D, MiniMax-H3 FL2VA directing, and HyperFrames/FFmpeg video MCP servers on demand.

## License and distribution boundary

`video_render_remotion` defaults to `engine=remotion` and requires explicit `engine=zerochrome` opt-in plus `CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK=1`. ZeroChrome is never bundled in this plugin. Remotion's organization-size eligibility and ZeroChrome's custom No-Anthropic / No-Claude license must be reviewed before any production distribution. See [the independent compliance review](../../docs/remotion-render-compliance.md).

## Testing

```bash
cd plugins/cairn-video-studio && npm test
```
