# `@cairn/3d-studio`

Standalone, zero-dependency pure-JS 3D modeling kernel, BSP Boolean CSG engine, spec-compliant `.glb` / `.stl` / `.obj` exporter, loopback-only WebGL2 PBR preview studio, and stdio MCP server for Cairn.

> 独立零依赖纯 JS 3D 建模与预览插件：支持参数化水密几何体、BSP 布尔 CSG（并/差/交）、`.glb` / `.stl` / `.obj` 导出、仅限回环地址的离线 WebGL2 PBR 实时预览工作室（SSE 热重载）以及标准 stdio MCP 服务器；移除本目录对 Cairn 核心零影响。

## Features

- **Zero Runtime Dependencies (`"dependencies": {}`):** Pure Node.js `>=22` ESM (`Float64` math, BSP CSG, binary GLB/STL/OBJ serializers, HTTP/SSE preview server, stdio JSON-RPC 2.0 MCP server).
- **Watertight Manifold Primitives (`src/primitives.mjs`):** `box`, `sphere`, `cylinder`, `cone`, `torus`, `extrude` (2D ear-clipping triangulation) with `MAX_RADIAL_SEGMENTS = 32` cap and glTF PBR material records.
- **Pure-JS BSP Boolean CSG (`src/csg.mjs`):** `union`, `subtract`, `intersect` with triangle-fan tessellation, T-junction welding, outward normals, AABB, signed volume, edge-manifold stats, and `MAX_POLYGONS = 40000` runaway protection.
- **Spec-Compliant Exporters (`src/exporters.mjs`):**
  - `.glb`: glTF 2.0 binary (`0x46546C67` v2, 4-byte aligned `JSON` + `BIN` chunks, `POSITION` exact `min`/`max`, `NORMAL`, `UNSIGNED_INT` `INDICES`, `pbrMetallicRoughness`).
  - `.stl`: Binary STL (`84 + 50 * triCount` bytes).
  - `.obj`: UTF-8 Wavefront OBJ (`o`, `v`, `vn`, `f`).
- **Offline WebGL2 Studio (`src/preview-server.mjs` + `src/viewer/`):** Loopback-only (`127.0.0.1:0`), strict zero-CDN CSP, SSE live reload (`/events`), orbital camera + wireframe + grid + PBR lighting, and optional local-only Three.js adapter (`/vendor/three.module.js` via `--three-dir` / `CAIRN_3D_THREE_DIR`).

## Usage

### 1. Standalone Preview Server

```bash
node plugins/cairn-3d-studio/bin/cairn-3d-studio.mjs preview --demo
```

Open the printed `http://127.0.0.1:<port>` URL directly in Cairn (`cairn open <preview_url>`) or any WebGL2-capable browser.

### 2. Stdio MCP Server

```bash
node plugins/cairn-3d-studio/bin/cairn-3d-studio.mjs mcp --export-root ./exports
```

Exposed MCP tools (17):

1. `studio_create_primitive` — Create `box`, `sphere`, `cylinder`, `cone`, `torus`, or `extrude` node.
2. `studio_boolean` — Run `union`, `subtract`, or `intersect` between two nodes.
3. `studio_set_material` — Update `baseColorFactor`, `metallicFactor`, `roughnessFactor`, `emissiveFactor`.
4. `studio_inspect_scene` — Inspect nodes, triangle counts, AABB, signed volume, manifold stats, and preview state (supports `loadDemo: true`).
5. `studio_export_model` — Export `.glb`, `.stl`, or `.obj` inside the canonical `exportRoot`.
6. `studio_preview_control` — `start`, `stop`, `status`, or `load_demo` on the loopback preview server.
7. `studio_probe_backends` — Probe optional external backends from [`plugins/backends.json`](../backends.json) (Sculta/Forma, Blender, Tela, HyperFrames, FFmpeg) with automatic `builtin-csg` fallback.
8. `blender_probe` — Probe local Blender availability, `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT` kill switch status, and local 8-IOC addon scan.
9. `blender_scene_info` — Inspect objects, materials, cameras, lights, and render engine in an isolated `.blend` file.
10. `blender_create_primitive` — Create a parametric primitive in a `.blend` file (creating it if absent) inside `exportRoot`.
11. `blender_transform` — Set or offset location, Euler rotation, and scale of a named object in a `.blend` file.
12. `blender_assign_pbr` — Assign or update a Principled BSDF PBR material on a mesh object in a `.blend` file.
13. `blender_export_glb` — Export a `.blend` scene or selected objects to binary `.glb` inside `exportRoot`.
14. `blender_render_preview` — Render a bounded PNG preview image (`[64..1920]x[64..1080]`, `[1..64]` samples) from a `.blend` file inside `exportRoot`.
15. `blender_build_assembly` — Build a named multi-part parametric assembly preset inside a `.blend` file within `exportRoot`.
16. `h3_doctor` — Probe local MiniMax-H3 / `sfumato tela` binary, model checkpoints, and GPU availability.
17. `h3_render_storyboard` — Render a storyboard still or batch via the hardened local H3 bridge inside `exportRoot`.

### 3. Optional External Backends & Local Three.js

- **Declarative Backend Registry ([`plugins/backends.json`](../backends.json)):** Single source of truth for external CLIs (`sculta`, `blender`, `tela`, `hyperframes`, `ffmpeg`) with SPDX license metadata and fail-closed copyleft isolation (`CAIRN_LICENSE_ISOLATION_VIOLATION` if a copyleft backend specifies `builtin-mit`).
- `CAIRN_3D_SCULTA_BIN` (with legacy `CAIRN_3D_FORMA_BIN` alias) / `CAIRN_3D_BLENDER_BIN`: Optional external CLI paths invoked strictly via `execFile` (`shell: false`), minimal allowlisted env (`PATH`, `HOME`, `TMPDIR`), `30s` timeout, and automatic fallback to `builtin-csg`. Calling `probeBackends()` or `runExternalBackend({ backend: "forma" })` transparently resolves to `sculta` (`resolvedBackend: "sculta"`).
- `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT`: Defaults to `"1"` (fail-closed). Blocks raw `--python-expr`, `-P`, and `--python` flags in `runExternalBackend` unless explicitly opted into `"0"` or authorized via `INTERNAL_BLENDER_BRIDGE_TOKEN`.
- **Hardened MIT Blender Bridge (`src/blender-bridge.mjs` + `src/blender-worker.py`):** Clean-room MIT process-isolated worker invoked with `--background --factory-startup --disable-autoexec --python-exit-code 1` and `0o600` JSON payload files, plus a bounded non-symlink-following 8-IOC supply-chain guard (`CAIRN_BLENDER_IOC_BLOCKED`).
- `CAIRN_3D_THREE_DIR` / `--three-dir`: Optional local directory serving `/vendor/three.module.js` with strict canonical containment (zero external CDN).

## Security Guarantees

- **Export Path Jail (`src/path-guard.mjs`):** Rejects absolute paths, `..`, null bytes, symlink escapes outside `exportRoot`, and disallowed extensions (`{.glb, .stl, .obj}` by default, or `{.blend, .glb, .png}` per Blender bridge action).
- **Loopback & Zero-CDN CSP:** Preview server binds strictly to `127.0.0.1` (or loopback) with `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'`.
- **Zero Lingering Handles:** Every open TCP socket and SSE response is tracked and destroyed on `close()`, `SIGINT`, `SIGTERM`, or MCP `stdin` EOF.

## Featured Marketplace

`cairn-3d-studio` is published in the official Cairn Featured Marketplace catalog ([`plugins/marketplace.json`](../marketplace.json), collection `cairn-cinema-studio-trio`) as an opt-in featured studio plugin (`distribution: "marketplace_featured"`, `bundledInDeb: false`). Core `cairn` ships pre-installed inside the Cairn Browser `.deb` (`distribution: "default_preinstalled"`, `bundledInDeb: true`), while `cairn-3d-studio` and `cairn-video-studio` remain decoupled marketplace plugins that install on demand.

## Testing

```bash
cd plugins/cairn-3d-studio && npm test
```
