# Engine Profiles and Constraints

Always bind an explicit `engineProfile` before authoring prompts or calling `camera_craft_validate_plan`.

## Profile Matrix

| Profile ID           | Target Runtime                                       | Duration / Beat Window                             | Conditioning Rules                                                                                                     | Quality & QA Gate                                                                                     |
| -------------------- | ---------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `minimax_h3_fl2va`   | Cairn local RTX 3080 (`cairn-fight-director` v2.0.0) | `49f-73f` (`61f` default @ `24fps`, `2.04s-3.04s`) | `<first_frame>` + `<last_frame>` ONLY; zero mid-frame `--pins`; Pika 6-step LCM `cfg=1.0`                              | Dense 5-frame QA (`minPassScore: 9.5`, max 2 surgical rerolls). **Defers to `cairn-fight-director`**. |
| `cloud_long_take`    | Generic long-take I2V (`2s-45s`)                     | `5s-8s` per beat, max `45s` total                  | `<first_frame>` / `<last_frame>` mutually exclusive with `<ref_*>`; omit `aspectRatio` when `<first_frame>` bound      | `480P` preview pass before `720P`/`1080P`; explicit cost/quota confirmation before paid dispatch.     |
| `cloud_continuation` | Generic edit/extend I2V (`4s-30s`)                   | `4s-30s` total, up to `4K`                         | `<first_frame>` / `<last_frame>` mutually exclusive with `<ref_*>`; supports forward/backward clip extension           | Inspect seam frame at extension boundary; max 2 surgical rerolls.                                     |
| `keyframe_image`     | Still keyframe & reference plate generator           | Single still (`1K` / `2K` / `4K`)                  | Neutral light-gray full-body front standing character sheet (`<ref_char_*>`); unpopulated wide plate (`<ref_scene_*>`) | Inspect every still for wardrobe fidelity and zero text/logo/watermark artifacts before video stage.  |

## Harmonization With `cairn-fight-director` v2.0.0

When `engineProfile === "minimax_h3_fl2va"`:

1. **Scope Precedence**: `cairn-camera-craft` governs camera move vocabulary, 4-part prompt structure, and continuity hygiene; `cairn-fight-director` governs combat choreography, decoupled Three.js + Blender clay workflow, `49f-73f` atomic timing, and `fight_director_validate_manifest`.
2. **Forbidden Anti-Pattern**: Never combine mid-shot keyframe `--pins` with high-CFG multi-step Euler (`cfg=3.5`) on FL2VA; use `<first_frame>` + `<last_frame>` only with Pika 6-step LCM `cfg=1.0`.
3. **Atomic Shot Ceiling**: Shots exceeding `73f` (`3.04s` @ `24fps`) risk mid-clip latent hallucination drift and should be split into consecutive `61f-73f` beats.

## Conditioning & Prompt Hygiene Rules

1. **Slot Mutual Exclusion**: Never pass both `firstFrame`/`lastFrame` and `referenceImages` in the same generation payload.
2. **Aspect Ratio Binding**: Whenever `firstFrame` is supplied, omit `aspectRatio` so geometry inherits cleanly from the keyframe image.
3. **Reference Consistency**: Every `<ref_char_*>` sheet for the same character must depict identical wardrobe and held props; delete conflicting reference plates rather than letting the generator duplicate props.
4. **Prop Exit Continuity**: Any prop picked up or held by a subject must specify where it is placed, holstered, or exits frame so it does not vanish mid-take.
5. **Clean Content Policy**: Keep characters, locations, and props original (avoid real-person likenesses, trademarked IP, graphic violence, or restricted signage).
