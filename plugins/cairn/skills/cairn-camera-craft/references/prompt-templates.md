# Prompt Templates and Universal Slot Grammar

Replace bracketed placeholders with concrete visual specifics. Copy the Step 2 **Subject**, **Scene**, and **Style** anchor blocks verbatim across every prompt in the project.

## Universal Conditioning Slot Grammar (Engine-Agnostic)

- `<first_frame>`: Opening anchor still (`role: "first_frame"`). Omit `aspectRatio` whenever `<first_frame>` is bound; aspect ratio follows `<first_frame>`.
- `<last_frame>`: Closing anchor still (`role: "last_frame"`).
- `<ref_char_A>`, `<ref_char_B>`, ...: Full-body neutral-gray character sheets (`role: "reference_image"`).
- `<ref_scene_1>`, `<ref_scene_2>`, ...: Unpopulated wide environment plates (`role: "reference_image"`).
- **Strict Mutual Exclusion**: Never bind `<first_frame>` / `<last_frame>` and `<ref_*>` reference arrays in the same generation request. For multi-character sequences that also need a fixed opening frame, include that still as `<ref_scene_open>` inside the reference array and declare it as the opening frame in text.

---

## 1. Keyframe Still (`<first_frame>` / `<last_frame>`)

```text
USE: Video keyframe still (<first_frame>), opening composition anchor
SCENE: [Location, time of day, weather, key architectural/prop landmarks and positions]
SUBJECT: [Verbatim Step 2 Subject block; state "Unpopulated plate, zero characters" if empty]
COMPOSITION: [Camera height, shot scale, subject placement, e.g. "High-angle wide, narrow gap between two brutalist towers centered"]
LIGHTING: [Primary key light direction, rim light, atmospheric palette]
AVOID: text, typography, logo, watermark, border, frame margin
```

## 2. Character Sheet Reference (`<ref_char_A>`)

```text
USE: Character identity reference sheet (<ref_char_A>)
SUBJECT: [Age, build, hairstyle, upper garment, trousers/skirt, footwear, distinct color accents, neutral expression]
COMPOSITION: Full-body front-facing standing pose, centered, head-to-toe fully visible inside frame
BACKGROUND: Seamless neutral light-gray studio cyclorama
LIGHTING: Soft even studio photography lighting, natural skin/material shading
AVOID: text, label, logo, watermark, border, extra props
```

## 3. Empty Scene Plate (`<ref_scene_1>`)

```text
USE: Unpopulated environment reference plate (<ref_scene_1>)
SCENE: [Location, time of day, key surfaces, architectural landmarks, light sources]
COMPOSITION: Eye-level wide shot, central action zone unobstructed
AVOID: people, characters, recognizable brands, signage, text, logo, watermark
```

## 4. Single-Take Long Shot (`<first_frame>` Only, Omit `aspectRatio`)

```text
Open directly from <first_frame>. Single continuous unbroken take, zero cuts. [Perspective, e.g. "Low-altitude FPV tracking perspective"].
Subject: [Verbatim Step 2 Subject block], consistent wardrobe throughout, [holds <prop> and places it onto <location> at end / empty-handed].

[0-6s | slow_push_in] Camera: Smooth forward push-in toward subject shoulder level. Subject: [Concrete physical body mechanics]. Environment: [Secondary motion: wind, dust, neon reflections, background traffic]. Pacing: Steady unhurried glide, crisp focus on subject.
[6-12s | follow_behind] Camera: Locks one meter behind subject at matched walking speed. Subject: [Next physical beat and prop handling]. Environment: [Environmental reaction]. Pacing: Smooth inertial tracking, light peripheral motion blur.
[12-18s | pedestal_rise] Camera: Smooth vertical rise over subject shoulder to wide city vista, settling still at apex. Subject: [Clear final resting state]. Environment: [Atmospheric depth]. Pacing: Decelerates cleanly into final hold.

Style: [Verbatim Step 2 Style block], realistic lens inertia and natural motion blur.
Audio: [Ambient bed], [diegetic foley], [score mood and exact impact timestamp].
Avoid: zero text, zero subtitles, zero watermarks, zero wardrobe changes.
```

## 5. Multi-Character Sequence (`<ref_char_*>` + `<ref_scene_*>`, No `<first_frame>`)

```text
References:
- <ref_char_A>: Character A, [one-line wardrobe color summary]
- <ref_char_B>: Character B, [one-line wardrobe color summary]
- <ref_scene_1>: Scene 1, [location summary]
- <ref_scene_2>: Scene 2, [location summary]

Multi-shot sequence, total [N]s. Every character preserves exact wardrobe and hairstyle from reference sheets.

[Shot 1 | 0-5s | <ref_scene_1> | slow_push_in] Camera: ... Subject: Character A [action]. Environment: ... Dialogue: Character A: "..."
[Shot 2 | 5-10s | <ref_scene_1> | lateral_track] Camera: ... Subject: Character B [action]. Environment: ...
...

Audio: [Ambient bed], [score], no extraneous voices beyond scripted dialogue.
Avoid: zero text, zero subtitles, zero watermarks, zero unreferenced extra protagonists.
```

## 6. First-to-Last Frame Transition (`<first_frame>` + `<last_frame>`, Omit `aspectRatio`)

```text
Start anchor: <first_frame>. End anchor: <last_frame>.
Single continuous transition shot bridging <first_frame> seamlessly into <last_frame>.
Camera: [Single move, e.g. "portal_pass_through gliding straight through the open archway"].
Transition Delta: [Describe only what transforms between anchors, e.g. "Daylight fades to dusk as interior warm lamps ignite sequentially"].
Pacing: Smooth steady glide across the first two-thirds, accelerating subtly into <last_frame>.
Avoid: zero text, zero subtitles, zero watermarks.
```

_(Do not re-describe static details already fixed in `<first_frame>` and `<last_frame>`; describe only the physical and lighting transition.)_

## 7. Product Showcase (`<first_frame>` Only, Omit `aspectRatio`)

```text
Open directly from <first_frame>. Single continuous unbroken take.
Product: [Product name, colorway, surface material, exact silhouette], rigid geometry and existing markings remain undistorted throughout.
[0-5s | slow_push_in] Camera: ... Subject: ... Environment: ... Pacing: ...
[5-10s | arc_half_orbit] Camera: ... Subject: ... Environment: ... Pacing: ...
[10-15s | slow_pull_back] Camera: ... Subject: ... Environment: ... Pacing: ...
Audio: [Tactile foley], [score style].
Avoid: zero generated text, zero price overlays, zero subtitles, zero watermarks.
```

_(Add typography, callouts, and pricing in post-production via `cairn-video-studio` `video_render_hyperframes` + `video_render_edl`.)_
