# Troubleshooting and 2-Reroll Circuit Breaker

Never re-run an unchanged prompt hoping for random luck. Before rerolling any failed segment, identify the defect below, record the diagnosis, and modify **only** the offending segment or conditioning input.

**Circuit Breaker (`rerollCount <= 2`)**: Cap surgical retries at **2 rerolls per segment**. If a segment still fails after 2 targeted fixes, pause and escalate: split the beat shorter, simplify the physical action, or switch to a simpler camera move.

## Camera Motion Defects

| Symptom                                | Root Cause                                                       | Surgical Fix                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Camera ignores requested trajectory    | Multiple moves stacked inside one segment                        | Keep exactly one primary move from `camera-moves.md`; move secondary motions to the next segment                      |
| Unintended hard cut mid-take           | Missing continuous-take lock or disconnected spatial jump        | Declare "Single continuous unbroken take, zero cuts" and explicitly bridge spatial transitions (e.g. through doorway) |
| Seam jump between adjacent segments    | End camera pose of Segment `k` mismatches start of Segment `k+1` | Open Segment `k+1` explicitly from Segment `k`'s ending vantage                                                       |
| Subject warps during orbit             | Excessive orbit angle or crowded scene                           | Downgrade `orbit_360` to `arc_half_orbit`, or restrict orbits to isolated solo subjects                               |
| Ground texture flicker during FPV dive | Unrealistically high camera velocity                             | Ramp speed gradually ("accelerating smoothly from slow glide") and cap peak speed                                     |
| Excessive motion blur obscures subject | Both camera and subject moving too fast simultaneously           | Specify "subject remains crisp and sharp in focus" or reduce camera speed                                             |

## Character and Prop Defects

| Symptom                                  | Root Cause                                                    | Surgical Fix                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Face or wardrobe drifts mid-clip         | Incomplete anchor block or reworded descriptions across beats | Copy Step 2 Subject block verbatim across every prompt; lock "wardrobe unchanged throughout"       |
| Characters swap identities in multi-shot | Visually similar silhouettes or outfits                       | Assign high-contrast distinct wardrobe colors per character and name the acting character per beat |
| Legs tangle during sprint or jump        | Action too fast or camera framing too tight on legs           | Pull framing slightly wider, simplify stride mechanics, and add mild background motion blur        |
| Prop vanishes or duplicates              | Missing prop destination or conflicting reference plates      | Explicitly state where the prop is placed/holstered; remove conflicting reference images           |
| Hand interaction glitches                | One hand performs multiple simultaneous tasks                 | Limit to one simple prop held briefly with explicit release                                        |

## Image, Frame, and Audio Defects

| Symptom                                           | Root Cause                                                      | Surgical Fix                                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Random text, signage, or watermarks appear        | Missing negative guard or text baked into `<first_frame>`       | Add zero-text guard (`zero text, zero subtitles, zero watermarks`) and regenerate clean `<first_frame>`    |
| Style mismatch between `<first_frame>` and motion | Video prompt contradicts lighting/style already locked in still | Remove redundant style adjectives already visible in `<first_frame>`; describe motion only                 |
| Music hit misses visual climax                    | No explicit timing anchor for score accent                      | Specify exact beat timestamp for percussion/swell, or mute generated audio and align in `video_render_edl` |
| Phantom off-screen sound effects                  | Overly broad audio prompt                                       | Constrain audio prompt strictly to visible on-screen sound sources                                         |

## Upstream Escalation Guide

- Defect already visible in still keyframe -> Return to **Step 3** and regenerate only that still.
- Pacing, beat duration, or sequence order fails -> Return to **Step 1** and re-segment `[startSec, endSec]`.
- Character identity inconsistent across shots -> Return to **Step 2** to sharpen immutable Subject block and refresh `<ref_char_*>`.
