import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import {
  ASSEMBLY_MATERIALS,
  ASSEMBLY_PRESETS,
  ASSEMBLY_PRIMITIVES,
  ASSEMBLY_RIG_GROUPS,
  BLENDER_IOC_DENYLIST,
  MAX_ASSEMBLY_PARTS,
  PRESET_BASE_METADATA,
  assertNoBlenderIoc,
  probeBlenderBridge,
  runBlenderAction,
} from "../src/blender-bridge.mjs";
import { probeBackends } from "../src/external-cli.mjs";
import { MCP_TOOLS, createStudioMcpHandler } from "../src/mcp-server.mjs";

const PKG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const WORKER_PY = path.join(PKG_DIR, "src", "blender-worker.py");
const PRESETS_PY = path.join(PKG_DIR, "src", "assembly-presets.py");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockProbe(blenderPath = "/opt/blender/blender") {
  return async () => ({
    activeDefault: "builtin-csg",
    backends: {
      "builtin-csg": { available: true, kind: "builtin" },
      forma: { available: false, path: null },
      blender: { available: true, path: blenderPath, source: "mock" },
    },
  });
}

function parseGlbJsonChunk(glbPath) {
  const buf = fs.readFileSync(glbPath);
  assert.ok(buf.length >= 20, "GLB smaller than header");
  assert.equal(buf.readUInt32LE(0), 0x46546c67, "Expected glTF magic header");
  assert.equal(buf.readUInt32LE(4), 2, "Expected glTF version 2");
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.readUInt32LE(16);
  assert.equal(jsonType, 0x4e4f534a, "Expected JSON chunk type");
  return JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
}

function getBlenderWorldExtentsFromGlb(gltf, nodeName) {
  const node = gltf.nodes.find((n) => n.name === nodeName);
  assert.ok(node, `Missing GLB node '${nodeName}'`);
  const mesh = gltf.meshes[node.mesh];
  const acc = gltf.accessors[mesh.primitives[0].attributes.POSITION];
  const [minX, minY, minZ] = acc.min;
  const [maxX, maxY, maxZ] = acc.max;
  const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
  const rotVec = (vx, vy, vz) => {
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return [
      vx + qw * tx + (qy * tz - qz * ty),
      vy + qw * ty + (qz * tx - qx * tz),
      vz + qw * tz + (qx * ty - qy * tx),
    ];
  };
  let bxMin = Infinity, bxMax = -Infinity;
  let byMin = Infinity, byMax = -Infinity;
  let bzMin = Infinity, bzMax = -Infinity;
  for (const x of [minX, maxX]) {
    for (const y of [minY, maxY]) {
      for (const z of [minZ, maxZ]) {
        const [gx, gy, gz] = rotVec(x, y, z);
        // glTF Y-up -> Blender Z-up: (gx, -gz, gy)
        const bx = gx, by = -gz, bz = gy;
        if (bx < bxMin) bxMin = bx;
        if (bx > bxMax) bxMax = bx;
        if (by < byMin) byMin = by;
        if (by > byMax) byMax = by;
        if (bz < bzMin) bzMin = bz;
        if (bz > bzMax) bzMax = bz;
      }
    }
  }
  return { x: bxMax - bxMin, y: byMax - byMin, z: bzMax - bzMin };
}

function readPngLumaRange(pngPath) {
  const buf = fs.readFileSync(pngPath);
  assert.deepEqual(
    buf.subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  let off = 8;
  let width = 0, height = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("ascii");
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  let minLuma = 255;
  let maxLuma = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 0) curr[x] = val;
      else if (filter === 1) curr[x] = (val + a) & 0xff;
      else if (filter === 2) curr[x] = (val + b) & 0xff;
      else if (filter === 3) curr[x] = (val + ((a + b) >> 1)) & 0xff;
      else {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        curr[x] = (val + pr) & 0xff;
      }
    }
    for (let px = 0; px < width; px++) {
      const i = px * bpp;
      const luma = bpp >= 3
        ? 0.2126 * curr[i] + 0.7152 * curr[i + 1] + 0.0722 * curr[i + 2]
        : curr[i];
      if (luma < minLuma) minLuma = luma;
      if (luma > maxLuma) maxLuma = luma;
    }
    prev.set(curr);
  }
  return { width, height, minLuma, maxLuma, lumaSpan: maxLuma - minLuma };
}

test("blender_build_assembly preserves arbitraryScriptDisabled, static Python purity, and MCP registration", async () => {
  assert.equal(MCP_TOOLS.length, 15);
  const tool = MCP_TOOLS.find((t) => t.name === "blender_build_assembly");
  assert.ok(tool, "blender_build_assembly tool must be registered in MCP_TOOLS");
  assert.deepEqual(tool.inputSchema.required, ["blendPath", "glbPath"]);
  assert.equal(tool.inputSchema.properties.parts.maxItems, MAX_ASSEMBLY_PARTS);

  await assert.rejects(
    () =>
      runBlenderAction({
        action: "arbitrary_script",
        params: { blendPath: "scenes/bad.blend" },
        exportRoot: os.tmpdir(),
        probeImpl: makeMockProbe(),
        execFileImpl: async () => ({ stdout: "", stderr: "" }),
      }),
    RangeError,
  );

  const probe = await probeBlenderBridge({
    env: { CAIRN_3D_BLENDER_BIN: "/nonexistent/blender" },
  });
  assert.equal(probe.arbitraryScriptDisabled, true);

  const forbiddenPattern =
    /(exec\(|eval\(|compile\(|__import__|bpy\.ops\.script|\bsubprocess\b|\burllib\b|\bsocket\b)/;
  for (const pyPath of [WORKER_PY, PRESETS_PY]) {
    execFileSync("python3", ["-m", "py_compile", pyPath], { stdio: "pipe" });
    const src = fs.readFileSync(pyPath, "utf8");
    assert.match(src, /SPDX-License-Identifier:\s*MIT/);
    assert.equal(/GPL/i.test(src), false);
    assert.equal(
      forbiddenPattern.test(src),
      false,
      `Forbidden Python construct found in ${path.basename(pyPath)}`,
    );
  }

  const presetsSrc = fs.readFileSync(PRESETS_PY, "utf8");
  assert.equal(/\bimport\s+(bpy|os)\b|\bfrom\s+(bpy|os)\b/.test(presetsSrc), false);
});

test("build_assembly enforces 8-IOC denylist across nested parts[], path jail, schema bounds, and recursion caps", async () => {
  const exportRoot = makeTempDir("cairn-asm-sec-");
  const outsideDir = makeTempDir("cairn-asm-outside-");
  let spawned = false;
  let lastPayload = null;
  let lastInvocation = null;

  const mockExecFile = async (bin, args, opts) => {
    spawned = true;
    const payloadPath = args[args.length - 1];
    lastPayload = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
    lastInvocation = { bin, args, opts };
    return {
      stdout: `CAIRN_BLENDER_JSON_START_${lastPayload.sentinelNonce}\n${JSON.stringify({ ok: true, action: "build_assembly", parts: 1, verts: 8, polys: 6, tris: 12, glbBytes: 128, previewBytes: 0 })}\nCAIRN_BLENDER_JSON_END_${lastPayload.sentinelNonce}\n`,
      stderr: "",
    };
  };

  try {
    // 1. 8-IOC injection inside nested parts[0].name, glbPath, previewPath
    for (const ioc of BLENDER_IOC_DENYLIST) {
      await assert.rejects(
        () =>
          runBlenderAction({
            action: "build_assembly",
            params: {
              blendPath: "asm/hero.blend",
              glbPath: "asm/hero.glb",
              parts: [
                {
                  name: `part_${ioc}`,
                  primitive: "box",
                  pos: [0, 0, 0],
                  scale: [1, 1, 1],
                },
              ],
            },
            exportRoot,
            env: { PATH: process.env.PATH },
            probeImpl: makeMockProbe(),
            execFileImpl: mockExecFile,
          }),
        (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
      );
    }
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "build_assembly",
          params: {
            blendPath: "asm/hero.blend",
            glbPath: "asm/mod-stealc.py.glb",
            preset: "scifi_drone",
          },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
    );
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "build_assembly",
          params: {
            blendPath: "asm/hero.blend",
            glbPath: "asm/hero.glb",
            previewPath: "asm/80.87.206.55.png",
            preset: "scifi_drone",
          },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
    );

    // 2. Path-guard escape, symlinked parent, null byte, wrong extensions
    fs.symlinkSync(outsideDir, path.join(exportRoot, "sym"));
    for (const badParams of [
      { blendPath: "asm/a.blend", glbPath: "../escape.glb", preset: "scifi_drone" },
      { blendPath: "asm/a.blend", glbPath: "sym/escape.glb", preset: "scifi_drone" },
      { blendPath: "asm/a.blend", glbPath: "asm/bad\0.glb", preset: "scifi_drone" },
      { blendPath: "asm/a.blend", glbPath: "asm/out.blend", preset: "scifi_drone" },
      { blendPath: "asm/a.blend", glbPath: "asm/out.glb", previewPath: "asm/out.exe", preset: "scifi_drone" },
    ]) {
      await assert.rejects(() =>
        runBlenderAction({
          action: "build_assembly",
          params: badParams,
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      );
    }

    // 3. Schema & bounds rejections
    const tooManyParts = Array.from({ length: 321 }, (_, i) => ({
      name: `p_${i}`,
      primitive: "box",
      pos: [0, 0, 0],
      scale: [1, 1, 1],
    }));
    const invalidCases = [
      { blendPath: "asm/a.blend", glbPath: "asm/a.glb" },
      { blendPath: "asm/a.blend", glbPath: "asm/a.glb", parts: [] },
      { blendPath: "asm/a.blend", glbPath: "asm/a.glb", parts: tooManyParts },
      { blendPath: "asm/a.blend", glbPath: "asm/a.glb", preset: "tank" },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "suzanne", pos: [0, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", material: "custom_python", pos: [0, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", rigGroup: "spine_99", pos: [0, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "torso", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "assembly_root", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "a".repeat(64), primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1], mirrorX: true }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [Number.NaN, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [1e9, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [0, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [-1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], rot: [100, 0, 0], scale: [1, 1, 1] }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1], bevel: { width: -0.1, segments: 2 } }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1], bevel: { width: 0.01, segments: 1.5 } }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1], bevel: { width: 0.01, segments: 0 } }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1], bevel: { width: 5.0, segments: 2 } }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [{ name: "x", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1], bevel: { width: 0.01, segments: 99 } }],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        preset: "scifi_drone",
        unknownTopLevelKey: "forbidden",
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [
          { name: "dup", primitive: "box", pos: [0, 0, 0], scale: [1, 1, 1] },
          { name: "dup", primitive: "cone", pos: [1, 0, 0], scale: [1, 1, 1] },
        ],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: [
          { name: "wing", primitive: "box", pos: [1, 0, 0], scale: [1, 1, 1], mirrorX: true },
          { name: "wing_R", primitive: "box", pos: [-1, 0, 0], scale: [1, 1, 1] },
        ],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        preset: "mecha_raijin",
        parts: [
          { name: "pelvis_skirt_front_R", primitive: "box", pos: [0, 0, 1], scale: [1, 1, 1] },
        ],
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        parts: Array.from({ length: 161 }, (_, i) => ({
          name: `m_${i}`,
          primitive: "box",
          pos: [1, 0, 0],
          scale: [1, 1, 1],
          mirrorX: true,
        })),
      },
      {
        blendPath: "asm/a.blend",
        glbPath: "asm/a.glb",
        preset: "mecha_raijin",
        parts: Array.from({ length: 85 }, (_, i) => ({
          name: `extra_${i}`,
          primitive: "box",
          pos: [1, 0, 0],
          scale: [1, 1, 1],
          mirrorX: true,
        })),
      },
    ];
    for (const bad of invalidCases) {
      await assert.rejects(
        () =>
          runBlenderAction({
            action: "build_assembly",
            params: bad,
            exportRoot,
            env: { PATH: process.env.PATH },
            probeImpl: makeMockProbe(),
            execFileImpl: mockExecFile,
          }),
        RangeError,
      );
    }

    // 3b. IOC in object key, backslash-obfuscated IOC, IOC in exportRoot, and truncated scan fail closed
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "build_assembly",
          params: {
            blendPath: "asm/a.blend",
            glbPath: "asm/a.glb",
            preset: "scifi_drone",
            "mod-stealc.py": "innocent",
          },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
    );
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "build_assembly",
          params: {
            blendPath: "asm/a.blend",
            glbPath: "asm/a.glb",
            parts: [
              {
                name: "okimesem1983\\blender-ai-mcp-addon",
                primitive: "box",
                pos: [0, 0, 0],
                scale: [1, 1, 1],
              },
            ],
          },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
    );
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "build_assembly",
          params: { blendPath: "asm/a.blend", glbPath: "asm/a.glb", preset: "scifi_drone" },
          exportRoot: path.join(exportRoot, "anujasid"),
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
    );
    assert.throws(
      () =>
        assertNoBlenderIoc([], {
          clean: true,
          truncated: true,
          fileLimitTruncated: true,
          byteLimitTruncated: false,
          findings: [],
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED" && err?.truncated === true,
    );
    assert.deepEqual(
      assertNoBlenderIoc([], {
        clean: true,
        truncated: true,
        fileLimitTruncated: false,
        byteLimitTruncated: true,
        findings: [],
      }),
      { clean: true, findings: [] },
    );

    // 4. Hostile deep nesting triggers collectInputStrings maxDepth=8
    let deep = "leaf";
    for (let i = 0; i < 12; i++) deep = { nested: deep };
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "build_assembly",
          params: { blendPath: "asm/a.blend", glbPath: "asm/a.glb", preset: "scifi_drone", hostile: deep },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe(),
          execFileImpl: mockExecFile,
        }),
      RangeError,
    );

    assert.equal(spawned, false, "Mock execFile must not be called on rejected inputs");

    // 5. Max boundary bevel (width: 0.25, segments: 6) and exact subprocess invariants
    const validRes = await runBlenderAction({
      action: "build_assembly",
      params: {
        blendPath: "asm/clamped.blend",
        glbPath: "asm/clamped.glb",
        parts: [
          {
            name: "bevel_max",
            primitive: "wedge",
            pos: [0, 0, 1],
            rot: [0.1, 0.2, 0.3],
            scale: [1, 2, 0.5],
            bevel: { width: 0.25, segments: 6 },
            mirrorX: true,
            rigGroup: "weapon_l",
            material: "gold_anodized",
          },
        ],
      },
      exportRoot,
      env: { PATH: process.env.PATH },
      probeImpl: makeMockProbe(),
      execFileImpl: mockExecFile,
    });

    assert.equal(spawned, true);
    assert.deepEqual(lastPayload.params.parts[0].bevel, { width: 0.25, segments: 6 });
    assert.deepEqual(lastInvocation.args.slice(0, 8), [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      WORKER_PY,
      "--",
    ]);
    assert.equal(lastInvocation.opts.shell, false);
    assert.equal(lastInvocation.opts.timeout, 60_000);
    assert.equal(validRes.iocClean, true);
    assert.ok(validRes.elapsedSec > 0);
    assert.equal(validRes.blendPath, "asm/clamped.blend");
    assert.equal(validRes.glbPath, "asm/clamped.glb");
    assert.equal(validRes.previewPath, null);
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("pure-Python assembly presets are deterministic, bounded, and match part count targets", () => {
  const script = `
import importlib.util, json, math
spec = importlib.util.spec_from_file_location("ap", ${JSON.stringify(PRESETS_PY)})
ap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ap)
out = {}
for name in ap.PRESET_NAMES:
    raw = ap.generate_preset_parts(name)
    exp1 = ap.expand_mirror_parts(raw)
    exp2 = ap.expand_mirror_parts(ap.generate_preset_parts(name))
    assert json.dumps(exp1, sort_keys=True) == json.dumps(exp2, sort_keys=True)
    out[name] = {
        "raw": len(raw),
        "expanded": len(exp1),
        "meta": [[item["name"], bool(item.get("mirrorX", False))] for item in raw],
        "parts": exp1,
    }
print(json.dumps(out))
`;
  const stdout = execFileSync("python3", ["-c", script], { encoding: "utf8" });
  const data = JSON.parse(stdout);

  const ranges = {
    mecha_raijin: [140, 210],
    spider_kumo: [90, 150],
    scifi_drone: [80, 110],
  };

  for (const preset of ASSEMBLY_PRESETS) {
    const entry = data[preset];
    assert.ok(entry, `Missing preset ${preset}`);
    assert.deepEqual(entry.meta, PRESET_BASE_METADATA[preset]);
    const [minParts, maxParts] = ranges[preset];
    assert.ok(
      entry.expanded >= minParts && entry.expanded <= maxParts,
      `${preset} expanded=${entry.expanded} outside [${minParts}, ${maxParts}]`,
    );
    for (const part of entry.parts) {
      assert.ok(ASSEMBLY_PRIMITIVES.has(part.primitive), `Bad primitive ${part.primitive}`);
      assert.ok(ASSEMBLY_MATERIALS.has(part.material), `Bad material ${part.material}`);
      assert.ok(ASSEMBLY_RIG_GROUPS.has(part.rigGroup), `Bad rigGroup ${part.rigGroup}`);
      assert.equal(part.pos.length, 3);
      assert.equal(part.rot.length, 3);
      assert.equal(part.scale.length, 3);
      for (const n of part.pos) assert.ok(Number.isFinite(n) && Math.abs(n) <= 1000);
      for (const n of part.rot) assert.ok(Number.isFinite(n) && Math.abs(n) <= 64);
      for (const n of part.scale) assert.ok(Number.isFinite(n) && n >= 1e-4 && n <= 1000);
      assert.ok(part.bevel.width >= 0 && part.bevel.width <= 0.25);
      assert.ok(Number.isInteger(part.bevel.segments) && part.bevel.segments >= 1 && part.bevel.segments <= 6);
    }
  }
});

test("live Blender integration builds all 3 presets and mecha_raijin custom overrides with valid GLB rig hierarchy and PNG", async (t) => {
  const probe = await probeBackends({ env: process.env });
  if (!probe.backends?.blender?.available) {
    t.skip("Blender binary not available in test environment");
    return;
  }

  const exportRoot = makeTempDir("cairn-asm-live-");
  const handler = createStudioMcpHandler({
    exportRoot,
    env: process.env,
  });

  try {
    const res = await handler.callTool("blender_build_assembly", {
      blendPath: "builds/mecha_raijin.blend",
      glbPath: "builds/mecha_raijin.glb",
      previewPath: "builds/mecha_raijin.png",
      preset: "mecha_raijin",
      parts: [
        {
          name: "head_crest",
          primitive: "wedge",
          pos: [0.0, -0.02, 2.06],
          rot: [0.0, 0.0, 0.0],
          scale: [0.06, 0.24, 0.14],
          bevel: { width: 0.006, segments: 2 },
          rigGroup: "head",
          material: "emissive_amber",
        },
        {
          name: "plasma_bayonet",
          primitive: "wedge",
          pos: [0.62, -0.48, 0.94],
          rot: [1.5708, 0.0, 0.0],
          scale: [0.04, 0.22, 0.08],
          bevel: { width: 0.02, segments: 2 },
          mirrorX: true,
          rigGroup: "weapon_l",
          material: "emissive_cyan",
        },
      ],
      preview: {
        engine: "EEVEE",
        width: 640,
        height: 480,
        samples: 8,
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, "build_assembly");
    assert.equal(res.iocClean, true);
    assert.ok(res.elapsedSec > 0 && res.elapsedSec < 60, `elapsedSec=${res.elapsedSec}`);
    assert.ok(res.parts >= 140 && res.parts <= 210, `parts=${res.parts}`);
    assert.ok(res.verts > 0);
    assert.ok(res.polys > 0);
    assert.ok(res.tris >= res.polys);
    assert.equal(res.blendPath, "builds/mecha_raijin.blend");
    assert.equal(res.glbPath, "builds/mecha_raijin.glb");
    assert.equal(res.previewPath, "builds/mecha_raijin.png");

    const absBlend = path.join(exportRoot, res.blendPath);
    const absGlb = path.join(exportRoot, res.glbPath);
    const absPng = path.join(exportRoot, res.previewPath);

    assert.ok(fs.existsSync(absBlend) && fs.statSync(absBlend).size > 10_000);
    assert.equal(fs.existsSync(`${absBlend}1`), false, "save_version=0 must prevent .blend1 backup files");
    assert.ok(fs.existsSync(absGlb));
    assert.equal(res.glbBytes, fs.statSync(absGlb).size);
    assert.ok(res.glbBytes > 10_000);

    // Verify PNG signature
    const pngHead = fs.readFileSync(absPng).subarray(0, 8);
    assert.deepEqual(
      pngHead,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    assert.equal(res.previewBytes, fs.statSync(absPng).size);

    // Inspect GLB JSON chunk for semantic rig hierarchy and zero Camera/Light nodes
    const gltf = parseGlbJsonChunk(absGlb);
    assert.equal(gltf.cameras ?? undefined, undefined);
    assert.equal(gltf.extensionsUsed?.includes("KHR_lights_punctual") ?? false, false);

    const nodesByName = new Map(gltf.nodes.map((n, idx) => [n.name, { node: n, idx }]));
    for (const expectedNode of [
      "assembly_root",
      "pelvis",
      "torso",
      "head",
      "arm_l",
      "arm_r",
      "weapon_l",
      "weapon_r",
      "leg_l",
      "leg_r",
      "wings",
      "plasma_bayonet",
      "plasma_bayonet_R",
    ]) {
      assert.ok(nodesByName.has(expectedNode), `Missing GLB node '${expectedNode}'`);
    }

    const hasChild = (parentName, childName) => {
      const parent = nodesByName.get(parentName)?.node;
      const childIdx = nodesByName.get(childName)?.idx;
      return Array.isArray(parent?.children) && parent.children.includes(childIdx);
    };
    assert.ok(hasChild("assembly_root", "pelvis"));
    assert.ok(hasChild("pelvis", "torso"));
    assert.ok(hasChild("torso", "head"));
    assert.ok(hasChild("torso", "arm_l"));
    assert.ok(hasChild("torso", "arm_r"));
    assert.ok(hasChild("torso", "wings"));
    assert.ok(hasChild("arm_l", "weapon_l"));
    assert.ok(hasChild("arm_r", "weapon_r"));
    assert.ok(hasChild("pelvis", "leg_l"));
    assert.ok(hasChild("pelvis", "leg_r"));
    assert.ok(hasChild("weapon_l", "plasma_bayonet"));
    assert.ok(hasChild("weapon_r", "plasma_bayonet_R"));

    // Verify remaining 2 presets build cleanly in live Blender too
    for (const [presetName, minP, maxP] of [
      ["spider_kumo", 90, 150],
      ["scifi_drone", 80, 110],
    ]) {
      const pRes = await handler.callTool("blender_build_assembly", {
        blendPath: `builds/${presetName}.blend`,
        glbPath: `builds/${presetName}.glb`,
        preset: presetName,
      });
      assert.equal(pRes.ok, true);
      assert.equal(pRes.iocClean, true);
      assert.equal(pRes.previewPath, null);
      assert.ok(pRes.parts >= minP && pRes.parts <= maxP, `${presetName} parts=${pRes.parts}`);
      assert.ok(pRes.glbBytes > 10_000);
      const pGltf = parseGlbJsonChunk(path.join(exportRoot, pRes.glbPath));
      assert.ok(pGltf.nodes.some((n) => n.name === "assembly_root"));
      if (presetName === "spider_kumo") {
        const gyro = getBlenderWorldExtentsFromGlb(pGltf, "kumo_gyro_ring");
        const hatch = getBlenderWorldExtentsFromGlb(pGltf, "kumo_hatch_ring");
        assert.ok(Math.abs(gyro.x - gyro.y) < 0.05, `kumo_gyro_ring oval: ${JSON.stringify(gyro)}`);
        assert.ok(Math.abs(hatch.x - hatch.y) < 0.05, `kumo_hatch_ring oval: ${JSON.stringify(hatch)}`);
      }
      if (presetName === "scifi_drone") {
        const shroud = getBlenderWorldExtentsFromGlb(pGltf, "drone_rotor_shroud");
        const ring = getBlenderWorldExtentsFromGlb(pGltf, "drone_shroud_ring");
        assert.ok(Math.abs(shroud.x - shroud.y) < 0.05, `drone_rotor_shroud oval: ${JSON.stringify(shroud)}`);
        assert.ok(Math.abs(ring.x - ring.y) < 0.05, `drone_shroud_ring oval: ${JSON.stringify(ring)}`);
      }
    }

    // Verify mecha_raijin vertical torso_arc_ring stays circular in XZ
    const arcExt = getBlenderWorldExtentsFromGlb(gltf, "torso_arc_ring");
    assert.ok(Math.abs(arcExt.x - arcExt.z) < 0.05, `torso_arc_ring oval: ${JSON.stringify(arcExt)}`);

    // Custom-parts-only live build (no preset) + large radius > 450 WORKBENCH non-blank preview
    const largeRes = await handler.callTool("blender_build_assembly", {
      blendPath: "builds/large_custom.blend",
      glbPath: "builds/large_custom.glb",
      previewPath: "builds/large_custom.png",
      parts: [
        {
          name: "giant_hull_a",
          primitive: "box",
          pos: [520, 0, 0],
          scale: [120, 120, 120],
          rigGroup: "torso",
          material: "armor_white_panel",
        },
        {
          name: "giant_hull_b",
          primitive: "cylinder",
          pos: [-520, 0, 0],
          scale: [120, 120, 120],
          rigGroup: "pelvis",
          material: "crimson_accent",
        },
      ],
      preview: {
        engine: "WORKBENCH",
        width: 160,
        height: 120,
        samples: 1,
      },
    });
    assert.equal(largeRes.ok, true);
    assert.equal(largeRes.preset, null);
    assert.equal(largeRes.parts, 2);
    assert.equal(largeRes.previewEngine, "BLENDER_WORKBENCH");
    const largeGlb = parseGlbJsonChunk(path.join(exportRoot, largeRes.glbPath));
    assert.ok(largeGlb.nodes.some((n) => n.name === "assembly_root"));
    assert.ok(largeGlb.nodes.some((n) => n.name === "giant_hull_a"));
    assert.ok(largeGlb.nodes.some((n) => n.name === "giant_hull_b"));
    const lumaInfo = readPngLumaRange(path.join(exportRoot, largeRes.previewPath));
    assert.ok(
      lumaInfo.lumaSpan > 10,
      `Expected non-blank WORKBENCH preview for radius>450, got lumaSpan=${lumaInfo.lumaSpan}`,
    );
  } finally {
    await handler.close();
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});
