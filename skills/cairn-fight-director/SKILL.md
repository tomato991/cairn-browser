---
name: cairn-fight-director
description: Zero-blooper mecha and action combat video directing skill bundled natively inside Cairn Browser (Three.js + Blender + MiniMax-H3 Image/FL2VA + HyperFrames). AI agents inside Cairn invoke fight_director_get_playbook and fight_director_validate_manifest directly over cairn-video-studio MCP with zero human intervention.
---

# Cairn Fight Director Skill (`cairn-fight-director`)

Zero-blooper combat choreography, strict decoupled From-Zero 3D production, and MiniMax-H3 FL2VA action directing integrated natively into Cairn Browser.

## 0. Autonomous AI Agent Invocation Inside Cairn (Zero Human Intervention)
1. Call `fight_director_get_playbook` on `cairn-video-studio` MCP to load the complete decoupled From-Zero pipeline contract and anti-blooper rules.
2. Execute the decoupled 3D build -> unified assembly -> storyboard capture -> manifest authoring autonomously.
3. Call `fight_director_validate_manifest` on `cairn-video-studio` MCP before spending any GPU render time; repair any reported violation until `readyForGpu === true`.

## 1. Strict Decoupled From-Zero 3D Pipeline (Mandatory Order)
1. **Parallel Build (From Zero, Independent Clocks)**:
   - **Left Pane (Three.js From Zero)**: Starts from an empty grid and procedurally constructs **ONLY the static battle arena** in pure matte sculptural clay (**ZERO fighters/mechs inside**).
   - **Right Pane (Blender From Zero)**: Starts from an empty scene (`use_empty=True`) and procedurally builds **all articulated combat fighters** (Hero + Rival) from primitives, exporting named-pivot `.glb` files.
2. **Unified Assembly & Static Storyboard Shoot (ONLY After Both Finish)**:
   - Load the Three.js static arena + import all freshly exported Blender `.glb` fighters into ONE unified assembly scene.
   - Pose articulated limbs per combat beat (with automatic floor clamping `y >= 0`) and capture pure-clay static storyboard frames (`1280x704`).
   - **Mandatory Pre-GPU Visual QA Gate**: Verify unobstructed sightlines, zero shadow-acne striping, uncropped silhouettes, strict 180-degree axis lock, and zero clipping before GPU rendering.
3. **H3 Lookdev -> FL2VA Motion + 32kHz Audio -> Cairn 1x Playback -> HyperFrames Broadcast Cut**.

## 2. Anti-Blooper Combat Architecture (Proven 9.5+ / 10 Laws)
- **Zero-Text Brutalist Arena**: Zero billboards, neon kanji, storefront signs, or HUD text anywhere in scene or prompts.
- **High-Contrast Hard-Surface Silhouettes**: Pair distinct chassis geometries and emissive color codes (e.g., Agile White-Titanium Ice-Cyan Hero vs. Broad-Shouldered Obsidian Crimson-Optic Siege Rival). Avoid organic tentacle monsters or tangled close-up hand-to-hand grappling.
- **Strict 180-Degree Battle Axis**: Lock Hero to Screen-Left facing Screen-Right, Rival to Screen-Right facing Screen-Left across ALL wide/medium shots. Never cross the 180-degree line.
- **Chained Anchor Continuity**: Enforce `End(Shot k) === Start(Shot k+1)` for continuous wide action shots; isolate macro helmet/visor close-ups as intentional cutaways that return cleanly to the exact prior wide anchor.

## 3. Fight Prompt Directing Rules (MiniMax-H3 FL2VA Native)
1. **Rule of Observable Verbs (Zero Adjectives)**: Ban vague fluff ("epic, intense, fierce"). Write concrete physical mechanics ("plants rear right foot into ankle-deep water, angles heavy left tower shield 35 degrees forward, shoulder pistons compress under impact").
2. **4-Beat Causal Choreography Loop**: Every combat shot MUST execute `Setup (Wind-up) -> Impact (Contact) -> Environmental Reaction (water shockwaves, sparks, steam, concrete spall) -> Recovery (recoil / stagger / smoking barrel)`.
3. **Three-Detail Shot Audit**: Specify (a) Environmental Pressure (horizontal driving rain, flooded mirror concrete, storm spray), (b) Physical Micro-Action (hydraulic steam vents, rain shattering off armor, visor flare), and (c) Timecoded 32kHz Sound Anchor (`0.0-1.6s`, `1.6-3.4s`, `3.4-5.1s`) plus optional `<d>[Language] ...</d>` dialogue.
4. **One Primary Camera Move & Explicit Focal Length**: Commit to ONE motivated camera move per shot (e.g., `28mm anamorphic steady push-in`, `100mm macro slow push-in`). Never stack pan + zoom + orbit simultaneously.
5. **Weight-at-Start & Deliberate Final Image**: Front-load spatial lock (`Screen-left: ...; Screen-right: ...`) and end every shot with a concrete visual resting/climax state matching `last_frame`.
