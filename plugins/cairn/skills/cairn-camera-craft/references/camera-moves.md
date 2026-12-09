# Camera Moves Catalog (22 Moves)

Select **exactly one** primary move per segment. Each entry lists its canonical ID (`CAMERA_MOVES_CATALOG`), best use cases, prompt phrasing, and when to avoid it.

## 1. Basic Camera Moves (`basic`, 10 Moves)

| ID                | Move             | Best For                                                      | Prompt Phrasing                                                                               | Avoid When                                                                                      |
| ----------------- | ---------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `static_lock`     | Static Lock      | Moving subjects, expressions, product details, ambient plates | Locked-off tripod camera, rock-steady framing with zero drift while only the subject moves    | Subject is completely motionless (reads like a frozen still)                                    |
| `slow_push_in`    | Slow Push-In     | Detail reveal, emotional tension build                        | Smooth, slow forward dolly push-in locking focus onto the target subject                      | First-frame resolution is low or tight close-up causes pixelation                               |
| `crash_push_in`   | Crash Push-In    | High-impact opener, sudden shock reveal                       | Rapid forward crash push-in to a tight detail framing, settling abruptly at rest              | Calm, lyrical, or healing scenes where abrupt speed feels jarring                               |
| `slow_pull_back`  | Slow Pull-Back   | Context reveal, gentle closing beat                           | Smooth uniform backward pull-back from close framing to gradually reveal the full environment | Cluttered frame edges introduce distracting background artifacts                                |
| `rapid_pull_back` | Rapid Pull-Back  | Final freeze-out, dramatic scale contrast                     | Fast backward pull-back with slight elevation, exposing the entire surrounding landscape      | Starting on an extreme facial close-up (causes facial distortion)                               |
| `lateral_track`   | Lateral Track    | Scanning stalls, product lineups, tabletops                   | Level slider lateral track left-to-right at constant height and smooth speed                  | Foreground pillars/obstacles occlude subject (causes tearing); excessive speed in 9:16 portrait |
| `tilt_up_down`    | Tilt Up / Down   | Tall architecture, sky-to-subject reveal                      | Stationary camera position tilting smoothly upward (or downward) onto a clear visual anchor   | Tilt ends without a concrete focal anchor (tail feels empty)                                    |
| `pan_left_right`  | Pan Left / Right | Shifting sightline from Object A to Object B                  | Stationary camera rotating smoothly left (or right) to bridge gaze from A to B                | Rotation exceeds 90 degrees (models hallucinate inconsistent background)                        |
| `pedestal_rise`   | Pedestal Rise    | Grand reveal from subject to wide vista                       | Level horizon vertical pedestal rise exposing background depth behind the subject             | Low-ceiling interiors where vertical clearance is cramped                                       |
| `pedestal_drop`   | Pedestal Drop    | Descending from height onto the subject                       | Smooth vertical pedestal descent from elevated vantage onto the subject                       | Subject sits near top edge of frame and risks being cropped                                     |

## 2. Orbit and Follow Moves (`orbit_follow`, 6 Moves)

| ID                    | Move                  | Best For                                              | Prompt Phrasing                                                                                 | Avoid When                                                                          |
| --------------------- | --------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `arc_half_orbit`      | 180-Degree Half Orbit | Single character or hero product profile shift        | Smooth 180-degree curved arc around the subject from front to side profile with stable geometry | Product front label/typography must remain legible throughout                       |
| `orbit_360`           | 360-Degree Orbit      | Isolated statue, hero product, stationary solo figure | Steady 360-degree circular orbit centered on the subject at constant radius                     | Crowd or multi-person scenes (backside geometry collapses)                          |
| `follow_behind`       | Follow Behind         | Immersive walking or running pursuit                  | Camera tracks steadily one meter directly behind the subject at matched pace                    | Facial expressions need to be clearly read                                          |
| `lead_front_track`    | Lead Front Track      | Frontal expression, forward sprint momentum           | Camera retreats backward directly ahead of the advancing subject, holding constant screen size  | Fast sprinting causes leg tangling (add subtle motion blur and pull slightly wider) |
| `side_parallel_track` | Side Parallel Track   | Speed sensation for vehicles, runners, cyclists       | Parallel lateral tracking matched to subject speed with directional background motion blur      | Static subject turns the move into an ordinary lateral slide                        |
| `handheld_follow`     | Handheld Follow       | Documentary realism, street scenes, vlog energy       | Subtle organic handheld micro-motion following naturally close to the subject                   | Commercial product showcases where instability reads as amateur                     |

## 3. Impact and Transition Moves (`impact_transition`, 6 Moves)

| ID                    | Move                 | Best For                                         | Prompt Phrasing                                                                                              | Avoid When                                                                             |
| --------------------- | -------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `fpv_dive`            | FPV Dive             | Grand openers, cityscapes, terrain drops         | First-person FPV drone dive plunging from high altitude past structures, accelerating smoothly               | Excessive top speed causes ground texture flicker; strict geographic accuracy required |
| `fpv_low_skim`        | FPV Low Skim         | Skimming over ground, rooftops, or vehicles      | Low-altitude FPV skim parallel to ground or vehicle roof with rapid peripheral parallax                      | Dense crowds or cluttered narrow corridors (causes clipping)                           |
| `portal_pass_through` | Portal Pass-Through  | Seamless outdoor-to-indoor one-take bridge       | Camera glides forward straight through an open doorway or window from exterior to interior                   | Doorway or window aperture is too narrow or dark (camera stalls)                       |
| `whip_pan`            | Whip Pan             | Hard transition between consecutive beats        | Camera holds steady for one beat, then whips rapidly sideways with strong horizontal motion blur             | Placed mid-segment (interrupts action; reserve for segment tail)                       |
| `dolly_zoom`          | Dolly Zoom (Vertigo) | Psychological shock, sudden dread or realization | Camera pushes physically forward while focal field widens so subject size stays constant as background warps | Casual upbeat scenes where suspense tone clashes                                       |
| `bullet_time_freeze`  | Bullet-Time Arc      | Peak action climax freeze                        | Action freezes momentarily as camera arcs rapidly halfway around the subject before resuming normal speed    | Complex entangled multi-limb motion (prefer post-production speed ramping via EDL)     |

## Long-Take Composition Sequence

For continuous single-take sequences, arrange moves across four narrative phases (one move per segment):

| Narrative Phase    | Recommended Moves                                                         |
| ------------------ | ------------------------------------------------------------------------- |
| Opening Establish  | `fpv_dive`, `pedestal_drop`, `slow_push_in`                               |
| Subject Follow     | `follow_behind`, `side_parallel_track`, `fpv_low_skim`                    |
| Climax Accent      | `lead_front_track`, `crash_push_in`, `arc_half_orbit` (solo subject only) |
| Closing Resolution | `rapid_pull_back`, `pedestal_rise`                                        |

**Adjacent Segment Handoff Rule**: End position and gaze direction of Segment `k` MUST match the starting camera position of Segment `k+1` (e.g., if Segment 1 ends behind the subject, Segment 2 begins behind the subject or transitions via an explicit orbit).
