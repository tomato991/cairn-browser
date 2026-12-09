---
name: cairn-fight-director
description: Zero-blooper mecha and action combat video directing skill (v2.0.0) bundled natively inside Cairn Browser (Three.js + Blender + MiniMax-H3 Image/FL2VA + HyperFrames). AI agents inside Cairn invoke fight_director_get_playbook and fight_director_validate_manifest directly over cairn-video-studio MCP with zero human intervention.
---

# Cairn Fight Director Skill (`cairn-fight-director` v2.0.0)

Zero-blooper combat choreography, strict decoupled From-Zero 3D production, and empirically proven RTX 3080 MiniMax-H3 FL2VA action directing integrated natively into Cairn Browser.

## 0. Autonomous AI Agent Invocation Inside Cairn (Zero Human Intervention)
1. Call `fight_director_get_playbook` on `cairn-video-studio` MCP to load the complete v2.0.0 decoupled From-Zero pipeline contract, `recommendedRenderProfile`, and anti-blooper laws.
2. Execute the decoupled 3D build -> unified assembly -> storyboard capture -> manifest authoring autonomously.
3. Call `fight_director_validate_manifest` on `cairn-video-studio` MCP before spending any GPU render time; repair any reported violation until `readyForGpu === true` and address any v2.0.0 duration/pin advisories before launching GPU renders.

## 1. Strict Decoupled From-Zero 3D Pipeline (Mandatory Order)
1. **Parallel Build (From Zero, Independent Clocks)**:
   - **Left Pane (Three.js From Zero)**: Starts from an empty grid and procedurally constructs **ONLY the static battle arena** in pure matte sculptural clay (**ZERO fighters/mechs inside**).
   - **Right Pane (Blender From Zero)**: Starts from an empty scene (`use_empty=True`) and procedurally builds **all articulated combat fighters** (Hero + Rival) from primitives, exporting named-pivot `.glb` files.
2. **Unified Assembly & Static Storyboard Shoot (ONLY After Both Finish)**:
   - Load the Three.js static arena + import all freshly exported Blender `.glb` fighters into ONE unified assembly scene.
   - Pose articulated limbs per combat beat (with automatic floor clamping `y >= 0`) and capture pure-clay static storyboard frames (`1280x704`).
   - **Mandatory Pre-GPU Visual QA Gate**: Verify unobstructed sightlines, zero shadow-acne striping, uncropped silhouettes, strict 180-degree axis lock, and zero clipping before GPU rendering.
3. **H3 Lookdev -> Atomic FL2VA Motion + 32kHz Audio -> Dense 5-Frame QA & Surgical Auto-Reroll -> Cairn 1x Playback -> HyperFrames Broadcast Cut**.

## 2. Anti-Blooper Combat Architecture (v2.0.0 Empirically Proven 9.5+ / 10 Laws)
- **Zero-Text Brutalist Arena**: Zero billboards, neon kanji, storefront signs, or HUD text anywhere in scene or prompts.
- **High-Contrast Hard-Surface Silhouettes**: Pair distinct chassis geometries and emissive color codes (e.g., Agile White-Titanium Ice-Cyan Hero vs. Broad-Shouldered Obsidian Crimson-Optic Siege Rival). Avoid organic tentacle monsters or tangled close-up hand-to-hand grappling.
- **Strict 180-Degree Battle Axis**: Lock Hero to Screen-Left facing Screen-Right, Rival to Screen-Right facing Screen-Left across ALL wide/medium shots. Never cross the 180-degree line.
- **Chained Anchor Continuity**: Enforce `End(Shot k) === Start(Shot k+1)` for continuous wide action shots; isolate macro helmet/visor close-ups as intentional cutaways that return cleanly to the exact prior wide anchor.
- **Atomic Action Shot Duration (`61f` = `2.54s` to `73f` = `3.04s` @ 24fps; NEVER `125f / 5.17s` for fast combat)**:
  - Keep every fast combat FL2VA shot within `49f-73f` (default `61f` = `2.54s` @ 24fps, upper ceiling `73f` = `3.04s`).
  - Never stretch high-energy combat cuts to `125f / 5.17s`: long single-shot spans induce mid-clip latent hallucination drift. Atomic `61f` pacing raised the hardest missile-salvo shot from blooper-prone 5s cuts to `9.5/10` across all 5 dense motion frames.

## 3. Optimal MiniMax-H3 FL2VA Render Profile (RTX 3080 3-Way Ablation Law)
- **Recommended Production Profile (Candidate A — Proven `9.5/10`)**:
  - Checkpoint: `minimax-h3-fl2va-int4.safetensors` (`w4a8`/`int8` quantized on 10GB RTX 3080)
  - Sampler & LoRA: `Pika 6-Step LCM` (`sampler: "lcm"`, `lora: "pika_h3_flex_fl2va_v1_bf16.safetensors:1.0:branch"`)
  - Guidance & Conditioning: `cfg=1.0`, **first+last frame ONLY** (`useMidPins: false`), `61f` @ `24fps` (`2.54s`)
  - Empirical Benchmark (10GB RTX 3080): Candidate A scored **`9.5/10`** in **`136.6s`** (`7657 MiB` VRAM).
- **Explicit Anti-Pattern Warning (Do NOT Stack `--pins` + High-CFG Multi-Step Euler)**:
  - Do NOT stack mid-shot keyframe `--pins` with high-CFG multi-step Euler (`cfg=3.5`, 16 steps) on FL2VA.
  - Empirically verified regressions on the exact same shot:
    - **Candidate B** (`+refmod +pin30`): dropped to **`8.9/10`** due to mid-shot motion dampening.
    - **Candidate C** (`16-step cfg=3.5 +neg +refmod +pin30`): dropped to **`8.0/10`** with a jarring late morph snap at `f45->f58` while costing **`4.9x` GPU time** (`665.6s`).
- **Identity Lock (`tela refmod`)**:
  - Optional for lookdev or cross-shot character identity consistency, but **never** paired with forced mid-frame `--pins` that stall natural latent transitions.

## 4. Dense 5-Frame Per-Shot QA & Surgical Auto-Reroll Gate
1. **Per-Shot Isolated Rendering**: Render each combat beat as an independent `.mp4` (`shot_1.mp4..shot_N.mp4`) before timeline assembly.
2. **Dense 5-Frame Extraction & Visual Audit**: Extract 5 dense motion frames per shot (`f0`, `f25%`, `f50%`, `f75%`, `fend-2`) and visually inspect EVERY frame for limb geometry integrity, weapon continuity, explosion physics, and 180-degree axis lock.
3. **Surgical Auto-Reroll Gate (`minPassScore: 9.5`, `maxRerollRounds: 2`)**:
   - If ANY shot scores `< 9.5/10`, surgically re-roll **ONLY that single shot** (`~2.2 min/shot`, fresh seed, max 2 rounds) without re-rendering passing shots.
   - Escalate to prompt/anchor tightening only if a shot remains `< 9.5/10` after 2 reroll rounds.

## 5. Fight Prompt Directing Rules (MiniMax-H3 FL2VA Native)
1. **Rule of Observable Verbs (Zero Adjectives)**: Ban vague fluff ("epic, intense, fierce"). Write concrete physical mechanics ("plants rear right foot into ankle-deep water, angles heavy left tower shield 35 degrees forward, shoulder pistons compress under impact").
2. **4-Beat Causal Choreography Loop**: Every combat shot MUST execute `Setup (Wind-up) -> Impact (Contact) -> Environmental Reaction (water shockwaves, sparks, steam, concrete spall) -> Recovery (recoil / stagger / smoking barrel)`.
3. **Three-Detail Shot Audit & Atomic Audio Timecodes**: Specify (a) Environmental Pressure (horizontal driving rain, flooded mirror concrete, storm spray), (b) Physical Micro-Action (hydraulic steam vents, rain shattering off armor, visor flare), and (c) Timecoded 32kHz Sound Anchor aligned to atomic shot pacing (`0.0-0.8s`, `0.8-1.7s`, `1.7-2.5s` for `61f`, or `0.0-1.0s`, `1.0-2.0s`, `2.0-3.0s` for `73f`) plus optional `<d>[Language] ...</d>` dialogue.
4. **One Primary Camera Move & Explicit Focal Length**: Commit to ONE motivated camera move per shot (e.g., `28mm anamorphic steady push-in`, `100mm macro slow push-in`). Never stack pan + zoom + orbit simultaneously.
5. **Weight-at-Start & Deliberate Final Image**: Front-load spatial lock (`Screen-left: ...; Screen-right: ...`) and end every shot with a concrete visual resting/climax state matching `last_frame`.
