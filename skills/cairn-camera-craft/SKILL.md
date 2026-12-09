---
name: cairn-camera-craft
description: Engine-agnostic AI camera directing, shot segmentation, 4-part prompt templates, and deterministic plan validation for single-take, multi-character, transition, and product video workflows.
metadata:
  version: "1.0.0"
  layer: "L3_domain"
  domain: "video-camera"
  triggers:
    - camera craft
    - camera move
    - shot segmentation
    - first frame
    - long take
    - storyboard prompt
    - one-take video
    - camera direction
  composes_with:
    - cairn-fight-director
    - cairn-video-studio
  defers_to:
    - cairn-fight-director
  license: "MIT"
---

# Cairn Camera Craft (`cairn-camera-craft` v1.0.0)

Engine-agnostic AI camera directing, shot segmentation, continuity anchoring, and structured 4-part prompt authoring for Cairn Browser and `cairn-video-studio`.

> **Upstream Attribution**: Decoupled from `lonely-dance-lab/ai-video-guide` (`skills/ai-camera-director`, MIT License; see [LICENSE.upstream.MIT](LICENSE.upstream.MIT)) into a vendor-neutral specification with deterministic plan validation via `cairn-video-studio` MCP.

## Core Principles

1. **Keyframe First, Motion Second**: Lock subject identity, composition, and lighting in a still `<first_frame>` (or `<ref_char_*>` / `<ref_scene_*>` plates) before generating video motion.
2. **One Primary Camera Move Per Segment**: Commit each segment to exactly one primary move from [references/camera-moves.md](references/camera-moves.md). Stacking competing moves (`push + pan + orbit`) inside one segment causes latent drift and camera confusion.
3. **Four-Part Segment Grammar (`Camera + Subject + Environment + Pacing`)**: Every segment MUST specify all four fields. Omitting any field forces the video generator to hallucinate that dimension.

## Five Operational Rules

1. **Quote Cost and Quota Before Paid Runs**: Present the target engine profile, segment durations, resolution, conditioning slots, and estimated cost/quota to the operator for explicit confirmation before dispatching any paid generation. When running in prompt-only mode, stop cleanly after Step 4.
2. **Preview Tier Before Final Resolution**: Validate motion and camera trajectory at preview tier (e.g., `480P` or draft render) before upscaling or re-rendering selected takes at `720P`, `1080P`, or `4K`.
3. **Bounded Physical Actions and Prop Continuity**: Split multi-step actions across consecutive segments, minimize hand-held props, and explicitly state where every handled prop ends up or exits frame.
4. **Diagnose Before Rerolling (Max 2 Rerolls)**: Before rerolling a failed segment, diagnose the root cause in [references/troubleshooting.md](references/troubleshooting.md) and change only the offending segment or parameter. Cap retries at 2 surgical rerolls (`rerollCount <= 2`); if still failing, re-segment, simplify motion, or switch camera moves instead of repeating identical seeds/prompts.
5. **Factual Execution Logging**: Record exact engine profile, parameters, cost/runtime, and observed timestamp defects without fabrication.

## Engine Profile Dispatch & `cairn-fight-director` Deference

Select an explicit engine profile from [references/engine-profiles.md](references/engine-profiles.md) before segmenting:

- **`minimax_h3_fl2va` (Local RTX 3080)**: For action/combat or FL2VA keyframe interpolation, `cairn-camera-craft` **defers to `cairn-fight-director` v2.0.0** (`49f-73f` / `61f` default at `24fps`, `2.04s-3.04s`, Pika 6-step LCM `cfg=1.0`, `<first_frame>` + `<last_frame>` ONLY, zero mid-frame `--pins`, dense 5-frame QA, max 2 surgical rerolls).
- **`cloud_long_take` (`2s-45s` generic long-take I2V)**: Split into `5s-8s` beats, `1` primary move per segment, `480P` preview before `720P`/`1080P` final.
- **`cloud_continuation` (`4s-30s` generic edit/extend I2V)**: Supports video extension/continuation up to `4K` with the same conditioning mutual-exclusion rules.
- **`keyframe_image`**: Generates `<first_frame>`, `<last_frame>`, `<ref_char_*>`, and `<ref_scene_*>` plates with strict zero-text/logo/watermark guards.

## Step-by-Step Directing Workflow

### Step 0: Confirm Target & Engine Profile

1. Clarify subject, setting, action, target duration, aspect ratio (default `16:9`), mood, deliverable type (master cut, opener, or model benchmark), and whether to generate or output prompts only.
2. Select one profile from [references/engine-profiles.md](references/engine-profiles.md).

### Step 1: Segment Timeline & Select Camera Moves

1. Partition the target runtime into contiguous, non-overlapping `[startSec, endSec]` segments matching the selected engine profile (`5s-8s` per beat for `cloud_long_take`; `2.04s-3.04s` atomic beats for `minimax_h3_fl2va`).
2. Assign **one** primary move per segment from the 22-move catalog in [references/camera-moves.md](references/camera-moves.md):
   - **Establish environment**: `fpv_dive`, `pedestal_rise`, `slow_pull_back`, `lateral_track`
   - **Track subject**: `follow_behind`, `lead_front_track`, `side_parallel_track`
   - **Emphasize detail/subject**: `slow_push_in`, `arc_half_orbit`
   - **Create impact/transition**: `crash_push_in`, `whip_pan`, `portal_pass_through`
   - **Resolve/outro**: `rapid_pull_back`, `pedestal_rise`
3. Verify spatial continuity between adjacent segments (`End(Segment k) === Start(Segment k+1)`) and review every move's "Avoid When" guard.

### Step 2: Lock Immutable Continuity Blocks

Draft three canonical text blocks and copy them verbatim across every prompt without rewording:

- **Subject**: Age, hairstyle, upper garment, trousers/skirt, footwear, and held props (state `empty-handed` if none). Use high-contrast wardrobe colors when multiple characters appear.
- **Scene**: Location, time of day, key landmarks/props and positions, primary light sources.
- **Style**: Photoreal/stylized medium, color palette, and rendering texture.

### Step 3: Generate Keyframes & Reference Plates

1. **Single-protagonist one-take**: Generate `<first_frame>` in the target aspect ratio.
2. **Multi-character / multi-location sequence**: Generate one neutral light-gray seamless full-body front standing sheet per character (`<ref_char_A>`, `<ref_char_B>`) and one unpopulated wide plate per scene (`<ref_scene_1>`, `<ref_scene_2>`).
3. **Frame-to-frame transition**: Generate both `<first_frame>` and `<last_frame>`.
4. Inspect every image for wardrobe accuracy, extra limbs/bystanders, and zero accidental text/logos/watermarks before video generation.

### Step 4: Author 4-Part Prompts & Validate via MCP

Use the templates in [references/prompt-templates.md](references/prompt-templates.md) with universal slot grammar (`<first_frame>`, `<last_frame>`, `<ref_char_A>`, `<ref_scene_1>`):

- **Zero conditioning mix**: Never combine `<first_frame>` / `<last_frame>` with `<ref_*>` reference arrays in the same task.
- **Aspect ratio lock**: Omit `aspectRatio` whenever `<first_frame>` is bound; output ratio follows `<first_frame>`.
- **Mandatory MCP gate**: Call `camera_craft_validate_plan` (and `camera_craft_get_playbook` if loading the contract) on `cairn-video-studio` MCP until `ok === true` and `readyForProduction === true`.

### Step 5: Preview Pass & Frame-Level QA

1. Render a preview pass (or execute `cairn-fight-director` Stage 4 for `minimax_h3_fl2va`).
2. Inspect dense frames across every segment for trajectory compliance, unintended hard cuts, wardrobe/face drift, prop continuity, and zero text/watermark leaks.

### Step 6: Troubleshoot, Reroll (Max 2), or Final Master

- On defect: consult [references/troubleshooting.md](references/troubleshooting.md), revise only the affected segment or anchor, and limit retries to 2 rerolls.
- On pass: upgrade to final resolution (`720P`/`1080P`/`4K`) or assemble speed-ramped timelines and HyperFrames title/HUD cards with `cairn-video-studio` (`video_render_hyperframes` + `video_render_edl`).

## References

- [Camera Moves Catalog (22 Moves)](references/camera-moves.md)
- [Prompt Templates & Universal Slot Grammar](references/prompt-templates.md)
- [Engine Profiles & Constraints](references/engine-profiles.md)
- [Troubleshooting & 2-Reroll Circuit Breaker](references/troubleshooting.md)
- [Upstream MIT License](LICENSE.upstream.MIT)
