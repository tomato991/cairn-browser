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

Exposed MCP tools (7):

1. `studio_create_primitive` — Create `box`, `sphere`, `cylinder`, `cone`, `torus`, or `extrude` node.
2. `studio_boolean` — Run `union`, `subtract`, or `intersect` between two nodes.
3. `studio_set_material` — Update `baseColorFactor`, `metallicFactor`, `roughnessFactor`, `emissiveFactor`.
4. `studio_inspect_scene` — Inspect nodes, triangle counts, AABB, signed volume, manifold stats, and preview state (supports `loadDemo: true`).
5. `studio_export_model` — Export `.glb`, `.stl`, or `.obj` inside the canonical `exportRoot`.
6. `studio_preview_control` — `start`, `stop`, `status`, or `load_demo` on the loopback preview server.
7. `studio_probe_backends` — Probe optional Forma / Blender CLIs with automatic `builtin-csg` fallback.

### 3. Optional External Backends & Local Three.js

- `CAIRN_3D_FORMA_BIN` / `CAIRN_3D_BLENDER_BIN`: Optional external CLI paths invoked strictly via `execFile` (`shell: false`), minimal allowlisted env (`PATH`, `HOME`, `TMPDIR`), `30s` timeout, and automatic fallback to `builtin-csg`.
- `CAIRN_3D_THREE_DIR` / `--three-dir`: Optional local directory serving `/vendor/three.module.js` with strict canonical containment (zero external CDN).

## Security Guarantees

- **Export Path Jail (`src/path-guard.mjs`):** Rejects absolute paths, `..`, null bytes, symlink escapes outside `exportRoot`, and extensions outside `{.glb, .stl, .obj}`.
- **Loopback & Zero-CDN CSP:** Preview server binds strictly to `127.0.0.1` (or loopback) with `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'`.
- **Zero Lingering Handles:** Every open TCP socket and SSE response is tracked and destroyed on `close()`, `SIGINT`, `SIGTERM`, or MCP `stdin` EOF.

## Testing

```bash
cd plugins/cairn-3d-studio && npm test
```
