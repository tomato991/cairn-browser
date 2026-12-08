import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { promisify } from "node:util";

import { runtimeStateDir } from "../env.js";

const execFileAsync = promisify(execFile);

export const THREEJS_DEVTOOLS_ACTIONS = [
  "detect",
  "inspect",
  "material_patch",
  "light_tune",
  "camera_pose",
  "perf_stats",
  "capture_frame",
  "qa_audit",
  "record_video",
  "studio_action",
] as const;

export type ThreejsDevtoolsAction = (typeof THREEJS_DEVTOOLS_ACTIONS)[number];

const MUTATING_ACTIONS = new Set<string>([
  "material_patch",
  "light_tune",
  "camera_pose",
  "record_video",
  "studio_action",
]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_MAX_NODES = 200;
const MIN_MAX_NODES = 1;
const MAX_MAX_NODES = 500;
const DEFAULT_MAX_DEPTH = 12;
const MIN_MAX_DEPTH = 1;
const MAX_MAX_DEPTH = 24;
const MAX_STRING_LEN = 256;
const MAX_INSPECT_BYTES = 128 * 1024;
const PERF_RAF_TIMEOUT_MS = 500;
const INLINE_SCREENSHOT_LIMIT = 1024 * 1024;
const MAX_GLB_BYTES = 32 * 1024 * 1024;
const MAX_GLB_BASE64_LEN = Math.ceil(MAX_GLB_BYTES / 3) * 4 + 16;
const MAX_RECORD_VIDEO_BYTES = 64 * 1024 * 1024;
const MAX_RECORD_VIDEO_BASE64_LEN =
  Math.ceil(MAX_RECORD_VIDEO_BYTES / 3) * 4 + 16;
const DEFAULT_RECORD_DURATION_MS = 4000;
const MIN_RECORD_DURATION_MS = 250;
const MAX_RECORD_DURATION_MS = 30000;
const DEFAULT_RECORD_FPS = 30;
const MIN_RECORD_FPS = 10;
const MAX_RECORD_FPS = 60;
const FFMPEG_TIMEOUT_MS = 25000;
const STUDIO_OPS = new Set([
  "set_layout",
  "set_hud",
  "load_scene_preset",
  "load_glb_base64",
  "load_glb_path",
  "deploy_battle",
  "seek_timeline",
  "set_timers",
  "get_status",
]);
const STUDIO_LAYOUTS = new Set(["single", "split-arena"]);
const STUDIO_PRESETS = new Set(["default", "urban-cyberpunk"]);
const RECORD_MODES = new Set(["start", "stop", "record_timeline"]);

export interface ThreejsToolCallResult {
  text: string;
  isError?: boolean;
  image?: { mimeType: string; data: string };
}

export interface ThreejsDevtoolsContext {
  page: any;
  pageLabel?: string;
  readOnly: boolean;
  untrusted: (label: string, value: string) => ThreejsToolCallResult;
  failure: (
    code: string,
    message: string,
    extra?: Record<string, unknown>,
  ) => ThreejsToolCallResult;
  pngSize: (buffer: Buffer) => { width: number; height: number } | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteTuple3(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    typeof value[1] === "number" &&
    Number.isFinite(value[1]) &&
    typeof value[2] === "number" &&
    Number.isFinite(value[2])
  );
}

function clampString(value: string): string {
  return value.length > MAX_STRING_LEN ? value.slice(0, MAX_STRING_LEN) : value;
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeJsonValue(value: unknown, seen = new WeakSet<object>()): any {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    return clampString(value);
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    return value.map((item) => sanitizeJsonValue(item, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return null;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || typeof v === "function" || typeof v === "symbol") {
        continue;
      }
      const safeKey = clampString(k);
      if (DANGEROUS_KEYS.has(safeKey)) {
        continue;
      }
      Object.defineProperty(out, safeKey, {
        value: sanitizeJsonValue(v, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return null;
}

export function enforceInspectBudget(
  rawPayload: unknown,
): Record<string, unknown> {
  const sanitized = isPlainObject(rawPayload)
    ? (sanitizeJsonValue(rawPayload) as Record<string, unknown>)
    : {};
  const payload: Record<string, unknown> = {
    truncated: Boolean(sanitized.truncated),
    totalVisited:
      typeof sanitized.totalVisited === "number" ? sanitized.totalVisited : 0,
    nodes: Array.isArray(sanitized.nodes) ? [...sanitized.nodes] : [],
    lights: Array.isArray(sanitized.lights) ? [...sanitized.lights] : [],
    cameras: Array.isArray(sanitized.cameras) ? [...sanitized.cameras] : [],
  };
  if (typeof sanitized.adapter === "string") {
    payload.adapter = sanitized.adapter;
  }
  if (typeof sanitized.error === "string") {
    payload.error = sanitized.error;
  }

  const serializedLen = (obj: unknown): number =>
    Buffer.byteLength(JSON.stringify(obj, null, 2), "utf8");

  if (serializedLen(payload) <= MAX_INSPECT_BYTES) {
    return payload;
  }

  payload.truncated = true;
  const nodes = payload.nodes as unknown[];
  const lights = payload.lights as unknown[];
  const cameras = payload.cameras as unknown[];

  // Binary search the largest prefix of nodes that fits within MAX_INSPECT_BYTES.
  let lo = 0;
  let hi = nodes.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = { ...payload, nodes: nodes.slice(0, mid) };
    if (serializedLen(candidate) <= MAX_INSPECT_BYTES) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  payload.nodes = nodes.slice(0, lo);

  while (serializedLen(payload) > MAX_INSPECT_BYTES && lights.length > 0) {
    lights.pop();
  }
  while (serializedLen(payload) > MAX_INSPECT_BYTES && cameras.length > 0) {
    cameras.pop();
  }
  return payload;
}

const PAGE_PRELUDE = String.raw`
  function safeNum(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  }
  function safeStr(v) {
    if (v === null || v === undefined) return "";
    var s = String(v);
    return s.length > 256 ? s.slice(0, 256) : s;
  }
  function safeVec3(v) {
    if (!v) return [null, null, null];
    if (Array.isArray(v)) {
      return [safeNum(v[0]), safeNum(v[1]), safeNum(v[2])];
    }
    return [safeNum(v.x), safeNum(v.y), safeNum(v.z)];
  }
  function colorToHex(c) {
    if (!c) return null;
    if (typeof c === "string") return safeStr(c);
    if (typeof c.getHexString === "function") {
      try { return "#" + c.getHexString(); } catch (_e) { return null; }
    }
    if (typeof c.r === "number" && typeof c.g === "number" && typeof c.b === "number") {
      var r = Math.max(0, Math.min(255, Math.round(c.r * 255)));
      var g = Math.max(0, Math.min(255, Math.round(c.g * 255)));
      var b = Math.max(0, Math.min(255, Math.round(c.b * 255)));
      return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
    }
    return null;
  }
  function applyHexColor(target, hex) {
    if (!target || typeof hex !== "string") return false;
    if (typeof target.set === "function") {
      target.set(hex);
      return true;
    }
    if (typeof target.setHex === "function") {
      target.setHex(parseInt(hex.slice(1), 16));
      return true;
    }
    return false;
  }
  function firstFromCollection(col) {
    if (!col) return null;
    if (Array.isArray(col)) return col.length > 0 ? col[0] : null;
    if (typeof col.values === "function") {
      var it = col.values();
      var step = it.next();
      return step.done ? null : step.value;
    }
    return null;
  }
  function probeCanvasContext(canvas) {
    if (!canvas || typeof canvas.getContext !== "function") return null;
    try {
      if (canvas.getContext("webgl2")) return "webgl2";
    } catch (_e) {}
    try {
      if (canvas.getContext("webgl") || canvas.getContext("experimental-webgl")) return "webgl1";
    } catch (_e) {}
    try {
      if (canvas.getContext("webgpu")) return "webgpu";
    } catch (_e) {}
    return null;
  }
  function findTargetCanvas(selector) {
    if (typeof document === "undefined") return null;
    if (selector) {
      var matched = null;
      try { matched = document.querySelector(selector); } catch (_e) { return null; }
      if (!matched) return null;
      if (matched.tagName && matched.tagName.toLowerCase() === "canvas") return matched;
      return matched.querySelector ? matched.querySelector("canvas") : null;
    }
    var canvases = document.querySelectorAll ? document.querySelectorAll("canvas") : [];
    var best = null;
    var bestArea = -1;
    for (var i = 0; i < canvases.length; i++) {
      var c = canvases[i];
      if (c && c.__r3f && c.__r3f.store && typeof c.__r3f.store.getState === "function") {
        return c;
      }
      var rect = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : null;
      var area = rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
      if (area > bestArea || best === null) {
        best = c;
        bestArea = area;
      }
    }
    return best;
  }
  function resolveContext(selector) {
    var dt = typeof window !== "undefined" ? window.__cairnThreeDevTools : null;
    if (dt && typeof dt.detect === "function") {
      return { tier: "cairn-studio", dt: dt, canvas: findTargetCanvas(selector) };
    }
    var canvases = [];
    if (typeof document !== "undefined" && document.querySelectorAll) {
      if (selector) {
        var selCanvas = findTargetCanvas(selector);
        if (selCanvas) canvases = [selCanvas];
      } else {
        canvases = Array.prototype.slice.call(document.querySelectorAll("canvas"));
      }
    }
    for (var i = 0; i < canvases.length; i++) {
      var c = canvases[i];
      try {
        var r3fState = c && c.__r3f && c.__r3f.store && typeof c.__r3f.store.getState === "function"
          ? c.__r3f.store.getState()
          : null;
        if (r3fState && (r3fState.scene || r3fState.gl || r3fState.camera)) {
          return {
            tier: "r3f",
            scene: r3fState.scene || null,
            renderer: r3fState.gl || null,
            camera: r3fState.camera || null,
            invalidate: typeof r3fState.invalidate === "function" ? r3fState.invalidate : null,
            canvas: c,
            threeRevision: typeof window !== "undefined" && window.THREE && window.THREE.REVISION ? String(window.THREE.REVISION) : null
          };
        }
      } catch (_e) {}
    }
    var threeDevTools = typeof window !== "undefined" ? window.__THREE_DEVTOOLS__ : null;
    var threeGlobal = typeof window !== "undefined" ? window.THREE : null;
    var dtScene = threeDevTools
      ? (threeDevTools.scene || firstFromCollection(threeDevTools.scenes))
      : null;
    var dtRenderer = threeDevTools
      ? (threeDevTools.renderer || firstFromCollection(threeDevTools.renderers))
      : null;
    var dtCamera = threeDevTools ? (threeDevTools.camera || null) : null;
    var winScene = typeof window !== "undefined"
      ? (dtScene || window.__THREE_SCENE__ || (window.scene && window.scene.isScene ? window.scene : null))
      : dtScene;
    var winRenderer = typeof window !== "undefined"
      ? (dtRenderer || (window.renderer && typeof window.renderer.render === "function" ? window.renderer : null))
      : dtRenderer;
    var winCamera = typeof window !== "undefined"
      ? (dtCamera || (window.camera && window.camera.isCamera ? window.camera : null))
      : dtCamera;
    var canvas = findTargetCanvas(selector);
    var rendererType = null;
    if (winRenderer && typeof winRenderer.getContext === "function") {
      try {
        var glCtx = winRenderer.getContext();
        if (typeof WebGL2RenderingContext !== "undefined" && glCtx instanceof WebGL2RenderingContext) {
          rendererType = "webgl2";
        } else if (glCtx) {
          rendererType = "webgl1";
        }
      } catch (_e) {}
    }
    if (!rendererType && canvas) {
      rendererType = probeCanvasContext(canvas);
    }
    if (threeDevTools || threeGlobal || winScene || winRenderer || rendererType) {
      return {
        tier: threeDevTools ? "three-devtools" : (threeGlobal || winScene || winRenderer ? "three-global" : "webgl-canvas"),
        scene: winScene || null,
        renderer: winRenderer || null,
        camera: winCamera || null,
        invalidate: null,
        canvas: canvas,
        rendererType: rendererType,
        threeRevision: threeGlobal && threeGlobal.REVISION ? String(threeGlobal.REVISION) : null
      };
    }
    return { tier: "none" };
  }
  function triggerRender(ctx) {
    if (!ctx) return;
    if (ctx.dt && typeof ctx.dt.requestRender === "function") {
      ctx.dt.requestRender();
      return;
    }
    if (typeof ctx.invalidate === "function") {
      ctx.invalidate();
      return;
    }
    if (ctx.renderer && ctx.scene && ctx.camera && typeof ctx.renderer.render === "function") {
      try { ctx.renderer.render(ctx.scene, ctx.camera); } catch (_e) {}
    }
  }
  function findObjectInScene(scene, targetUuid, targetName, predicate) {
    if (!scene) return null;
    var queue = [scene];
    var visited = new WeakSet();
    var head = 0;
    var fallback = null;
    while (head < queue.length) {
      var obj = queue[head++];
      if (!obj || typeof obj !== "object" || visited.has(obj)) continue;
      visited.add(obj);
      if (!predicate || predicate(obj)) {
        if (targetUuid && obj.uuid === targetUuid) return obj;
        if (!targetUuid && targetName && obj.name === targetName) return obj;
        if (!targetUuid && !targetName && !fallback) fallback = obj;
      }
      if (Array.isArray(obj.children)) {
        for (var i = 0; i < obj.children.length; i++) {
          queue.push(obj.children[i]);
        }
      }
    }
    return (!targetUuid && !targetName) ? fallback : null;
  }
`;

function buildPageExpression(
  action: Exclude<ThreejsDevtoolsAction, "capture_frame">,
  sanitizedArgs: Record<string, unknown>,
): string {
  const payloadLiteral = JSON.stringify(sanitizedArgs);
  if (action === "detect") {
    return `(function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier === "cairn-studio") {
        return ctx.dt.detect();
      }
      if (ctx.tier === "none") {
        return {
          detected: false,
          adapter: "none",
          threeRevision: null,
          renderer: null,
          hasScene: false,
          hasRenderer: false,
          hasCamera: false,
          capabilities: []
        };
      }
      var rType = ctx.rendererType || probeCanvasContext(ctx.canvas) || (ctx.renderer ? "webgl2" : null);
      var caps = [];
      if (ctx.scene) caps.push("inspect", "material_patch", "light_tune");
      if (ctx.camera) caps.push("camera_pose");
      if (ctx.renderer) caps.push("perf_stats");
      if (ctx.canvas) caps.push("capture_frame", "qa_audit");
      return {
        detected: true,
        adapter: ctx.tier,
        threeRevision: ctx.threeRevision || null,
        renderer: rType,
        hasScene: Boolean(ctx.scene),
        hasRenderer: Boolean(ctx.renderer),
        hasCamera: Boolean(ctx.camera),
        capabilities: caps
      };
    })(${payloadLiteral})`;
  }

  if (action === "inspect") {
    return `(function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier === "cairn-studio" && typeof ctx.dt.inspect === "function") {
        return ctx.dt.inspect({ maxNodes: args.maxNodes, maxDepth: args.maxDepth });
      }
      if (!ctx.scene) {
        return {
          adapter: ctx.tier,
          truncated: false,
          totalVisited: 0,
          nodes: [],
          lights: [],
          cameras: [],
          error: ctx.tier === "none" ? "No Three.js or WebGL scene detected" : "Scene graph unavailable on detected adapter"
        };
      }
      var maxNodes = args.maxNodes;
      var maxDepth = args.maxDepth;
      var nodes = [];
      var lights = [];
      var cameras = [];
      var visited = new WeakSet();
      var queue = [{ obj: ctx.scene, depth: 0, parentUuid: null }];
      var head = 0;
      var truncated = false;
      var totalVisited = 0;
      while (head < queue.length) {
        var item = queue[head++];
        var obj = item.obj;
        if (!obj || typeof obj !== "object" || visited.has(obj)) continue;
        visited.add(obj);
        if (nodes.length >= maxNodes) {
          truncated = true;
          break;
        }
        totalVisited += 1;
        var uuid = safeStr(obj.uuid || ("obj_" + totalVisited));
        var name = safeStr(obj.name || "");
        var type = safeStr(obj.type || "Object3D");
        var entry = {
          uuid: uuid,
          name: name,
          type: type,
          depth: item.depth,
          parentUuid: item.parentUuid,
          visible: obj.visible !== false,
          position: safeVec3(obj.position),
          rotation: safeVec3(obj.rotation),
          scale: safeVec3(obj.scale)
        };
        var rawMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        if (rawMat && typeof rawMat === "object") {
          entry.material = {
            uuid: safeStr(rawMat.uuid || ""),
            name: safeStr(rawMat.name || ""),
            type: safeStr(rawMat.type || "Material"),
            color: colorToHex(rawMat.color),
            emissive: colorToHex(rawMat.emissive),
            metalness: safeNum(rawMat.metalness),
            roughness: safeNum(rawMat.roughness),
            opacity: safeNum(rawMat.opacity),
            transparent: Boolean(rawMat.transparent),
            wireframe: Boolean(rawMat.wireframe)
          };
        }
        if (obj.geometry && typeof obj.geometry === "object") {
          var posAttr = obj.geometry.attributes && obj.geometry.attributes.position;
          var vCount = posAttr && typeof posAttr.count === "number" ? posAttr.count : 0;
          var idxAttr = obj.geometry.index;
          var tCount = idxAttr && typeof idxAttr.count === "number"
            ? Math.floor(idxAttr.count / 3)
            : Math.floor(vCount / 3);
          entry.geometry = {
            type: safeStr(obj.geometry.type || "BufferGeometry"),
            vertices: safeNum(vCount) || 0,
            triangles: safeNum(tCount) || 0
          };
        }
        nodes.push(entry);
        if (obj.isLight) {
          lights.push({
            uuid: uuid,
            name: name,
            type: type,
            color: colorToHex(obj.color) || "#ffffff",
            intensity: safeNum(obj.intensity),
            position: safeVec3(obj.position),
            castShadow: Boolean(obj.castShadow)
          });
        }
        if (obj.isCamera) {
          cameras.push({
            uuid: uuid,
            name: name,
            type: type,
            position: safeVec3(obj.position),
            lookAt: [0, 0, 0],
            fov: safeNum(obj.fov),
            near: safeNum(obj.near),
            far: safeNum(obj.far)
          });
        }
        if (Array.isArray(obj.children) && obj.children.length > 0) {
          if (item.depth < maxDepth) {
            for (var cIdx = 0; cIdx < obj.children.length; cIdx++) {
              queue.push({ obj: obj.children[cIdx], depth: item.depth + 1, parentUuid: uuid });
            }
          } else {
            truncated = true;
          }
        }
      }
      if (ctx.camera && typeof ctx.camera === "object" && !visited.has(ctx.camera)) {
        cameras.push({
          uuid: safeStr(ctx.camera.uuid || "active-camera"),
          name: safeStr(ctx.camera.name || "activeCamera"),
          type: safeStr(ctx.camera.type || "PerspectiveCamera"),
          position: safeVec3(ctx.camera.position),
          lookAt: [0, 0, 0],
          fov: safeNum(ctx.camera.fov),
          near: safeNum(ctx.camera.near),
          far: safeNum(ctx.camera.far)
        });
      }
      return {
        adapter: ctx.tier,
        truncated: truncated,
        totalVisited: totalVisited,
        nodes: nodes,
        lights: lights,
        cameras: cameras
      };
    })(${payloadLiteral})`;
  }

  if (action === "material_patch") {
    return `(function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier === "cairn-studio" && typeof ctx.dt.patchMaterial === "function") {
        var res = ctx.dt.patchMaterial({
          targetUuid: args.targetUuid,
          targetName: args.targetName,
          material: args.material
        });
        if (res && res.ok !== false) triggerRender(ctx);
        return res;
      }
      if (!ctx.scene) {
        return { ok: false, targetUuid: "", targetName: "", before: {}, after: {}, error: "No Three.js scene detected" };
      }
      var obj = findObjectInScene(ctx.scene, args.targetUuid, args.targetName, function(node) {
        return Boolean(node.material);
      });
      if (!obj || !obj.material) {
        return { ok: false, targetUuid: args.targetUuid || "", targetName: args.targetName || "", before: {}, after: {}, error: "Target mesh/material not found" };
      }
      var mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      var snap = function(m) {
        return {
          color: colorToHex(m.color),
          emissive: colorToHex(m.emissive),
          metalness: safeNum(m.metalness),
          roughness: safeNum(m.roughness),
          opacity: safeNum(m.opacity),
          transparent: Boolean(m.transparent),
          wireframe: Boolean(m.wireframe)
        };
      };
      var before = snap(mat);
      var patch = args.material;
      if (patch.color !== undefined) applyHexColor(mat.color, patch.color);
      if (patch.emissive !== undefined) applyHexColor(mat.emissive, patch.emissive);
      if (patch.metalness !== undefined && "metalness" in mat) mat.metalness = patch.metalness;
      if (patch.roughness !== undefined && "roughness" in mat) mat.roughness = patch.roughness;
      if (patch.opacity !== undefined && "opacity" in mat) mat.opacity = patch.opacity;
      if (patch.transparent !== undefined) mat.transparent = patch.transparent;
      if (patch.wireframe !== undefined) mat.wireframe = patch.wireframe;
      mat.needsUpdate = true;
      triggerRender(ctx);
      return {
        ok: true,
        targetUuid: safeStr(obj.uuid || ""),
        targetName: safeStr(obj.name || ""),
        before: before,
        after: snap(mat)
      };
    })(${payloadLiteral})`;
  }

  if (action === "light_tune") {
    return `(function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier === "cairn-studio" && typeof ctx.dt.tuneLight === "function") {
        var res = ctx.dt.tuneLight({
          targetUuid: args.targetUuid,
          targetName: args.targetName,
          light: args.light
        });
        if (res && res.ok !== false) triggerRender(ctx);
        return res;
      }
      if (!ctx.scene) {
        return { ok: false, targetUuid: "", targetName: "", before: {}, after: {}, error: "No Three.js scene detected" };
      }
      var lightObj = findObjectInScene(ctx.scene, args.targetUuid, args.targetName, function(node) {
        return Boolean(node.isLight);
      });
      if (!lightObj) {
        return { ok: false, targetUuid: args.targetUuid || "", targetName: args.targetName || "", before: {}, after: {}, error: "Target light not found" };
      }
      var snap = function(l) {
        return {
          color: colorToHex(l.color),
          intensity: safeNum(l.intensity),
          position: safeVec3(l.position),
          castShadow: Boolean(l.castShadow)
        };
      };
      var before = snap(lightObj);
      var patch = args.light;
      if (patch.color !== undefined) applyHexColor(lightObj.color, patch.color);
      if (patch.intensity !== undefined) lightObj.intensity = patch.intensity;
      if (patch.position !== undefined && lightObj.position) {
        if (typeof lightObj.position.set === "function") {
          lightObj.position.set(patch.position[0], patch.position[1], patch.position[2]);
        } else {
          lightObj.position.x = patch.position[0];
          lightObj.position.y = patch.position[1];
          lightObj.position.z = patch.position[2];
        }
      }
      if (patch.castShadow !== undefined) lightObj.castShadow = patch.castShadow;
      if (typeof lightObj.updateMatrixWorld === "function") lightObj.updateMatrixWorld(true);
      triggerRender(ctx);
      return {
        ok: true,
        targetUuid: safeStr(lightObj.uuid || ""),
        targetName: safeStr(lightObj.name || ""),
        before: before,
        after: snap(lightObj)
      };
    })(${payloadLiteral})`;
  }

  if (action === "camera_pose") {
    return `(function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier === "cairn-studio" && typeof ctx.dt.setCameraPose === "function") {
        var res = ctx.dt.setCameraPose(args.camera);
        if (res && res.ok !== false) triggerRender(ctx);
        return res;
      }
      var cam = ctx.camera || findObjectInScene(ctx.scene, null, null, function(node) {
        return Boolean(node.isCamera);
      });
      if (!cam) {
        return { ok: false, error: "No Three.js camera detected" };
      }
      var pose = args.camera;
      var nextNear = pose.near !== undefined ? pose.near : safeNum(cam.near);
      var nextFar = pose.far !== undefined ? pose.far : safeNum(cam.far);
      if (nextNear !== null && !(nextNear > 0)) {
        return { ok: false, error: "Camera near must be > 0" };
      }
      if (nextNear !== null && nextFar !== null && !(nextFar > nextNear)) {
        return { ok: false, error: "Camera far must be > near" };
      }
      if (pose.position && cam.position) {
        if (typeof cam.position.set === "function") {
          cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
        } else {
          cam.position.x = pose.position[0];
          cam.position.y = pose.position[1];
          cam.position.z = pose.position[2];
        }
      }
      if (pose.fov !== undefined && "fov" in cam) cam.fov = pose.fov;
      if (pose.near !== undefined && "near" in cam) cam.near = pose.near;
      if (pose.far !== undefined && "far" in cam) cam.far = pose.far;
      if (pose.lookAt && typeof cam.lookAt === "function") {
        cam.lookAt(pose.lookAt[0], pose.lookAt[1], pose.lookAt[2]);
      }
      if (typeof cam.updateProjectionMatrix === "function") cam.updateProjectionMatrix();
      if (typeof cam.updateMatrixWorld === "function") cam.updateMatrixWorld(true);
      triggerRender(ctx);
      var mw = cam.matrixWorld && cam.matrixWorld.elements ? Array.prototype.slice.call(cam.matrixWorld.elements, 0, 16).map(safeNum) : [];
      var pm = cam.projectionMatrix && cam.projectionMatrix.elements ? Array.prototype.slice.call(cam.projectionMatrix.elements, 0, 16).map(safeNum) : [];
      return {
        ok: true,
        position: safeVec3(cam.position),
        lookAt: pose.lookAt || [0, 0, 0],
        fov: safeNum(cam.fov),
        near: safeNum(cam.near),
        far: safeNum(cam.far),
        matrixWorld: mw,
        projectionMatrix: pm
      };
    })(${payloadLiteral})`;
  }

  if (action === "qa_audit") {
    return `(function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier === "cairn-studio" && typeof ctx.dt.qaAudit === "function") {
        return ctx.dt.qaAudit({ canvasSelector: args.canvasSelector });
      }
      if (ctx.tier === "none") {
        return { ok: false, error: "No Three.js or WebGL context detected" };
      }
      var canvas = ctx.canvas || (ctx.renderer && ctx.renderer.domElement) || null;
      var gl = null;
      if (ctx.renderer && typeof ctx.renderer.getContext === "function") {
        try { gl = ctx.renderer.getContext(); } catch (_e) {}
      }
      if (!gl && canvas && typeof canvas.getContext === "function") {
        try { gl = canvas.getContext("webgl2") || canvas.getContext("webgl") || canvas.getContext("experimental-webgl"); } catch (_e) {}
      }
      var gpuRenderer = "unknown";
      if (gl && typeof gl.getParameter === "function") {
        try {
          var dbg = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_debug_renderer_info") : null;
          var rawRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
          if (rawRenderer) gpuRenderer = safeStr(rawRenderer);
        } catch (_e) {}
      }
      var isSoftwareRenderer = /swiftshader|llvmpipe|softpipe|software/i.test(gpuRenderer);
      var cw = canvas && typeof canvas.width === "number" ? canvas.width : 0;
      var ch = canvas && typeof canvas.height === "number" ? canvas.height : 0;
      var luminance = { meanLuma: 0, p95: 0, pctClippedGt245: 0, isBlank: false, leftRightBalance: 0 };
      var pixelReadOk = false;
      if (canvas && cw > 0 && ch > 0 && typeof document !== "undefined" && typeof document.createElement === "function") {
        try {
          var scale = Math.min(1, 256 / Math.max(cw, ch));
          var sw = Math.max(1, Math.round(cw * scale));
          var sh = Math.max(1, Math.round(ch * scale));
          var off = document.createElement("canvas");
          off.width = sw;
          off.height = sh;
          var octx = off.getContext("2d");
          if (octx && typeof octx.drawImage === "function" && typeof octx.getImageData === "function") {
            octx.drawImage(canvas, 0, 0, sw, sh);
            var img = octx.getImageData(0, 0, sw, sh);
            var px = img && img.data ? img.data : null;
            if (px && px.length >= 4) {
              var totalPx = Math.floor(px.length / 4);
              var sumLuma = 0;
              var clipped = 0;
              var leftSum = 0;
              var leftCnt = 0;
              var rightSum = 0;
              var rightCnt = 0;
              var hist = new Array(256).fill(0);
              var halfW = sw / 2;
              for (var i = 0; i < totalPx; i++) {
                var idx = i * 4;
                var lum = 0.2126 * px[idx] + 0.7152 * px[idx + 1] + 0.0722 * px[idx + 2];
                sumLuma += lum;
                if (lum > 245) clipped++;
                var bucket = Math.max(0, Math.min(255, Math.round(lum)));
                hist[bucket]++;
                var xCoord = i % sw;
                if (xCoord < halfW) { leftSum += lum; leftCnt++; }
                else { rightSum += lum; rightCnt++; }
              }
              var meanLuma = sumLuma / totalPx;
              var target95 = Math.ceil(totalPx * 0.95);
              var cum = 0;
              var p95 = 0;
              for (var b = 0; b < 256; b++) {
                cum += hist[b];
                if (cum >= target95) { p95 = b; break; }
              }
              var meanLeft = leftCnt > 0 ? leftSum / leftCnt : meanLuma;
              var meanRight = rightCnt > 0 ? rightSum / rightCnt : meanLuma;
              luminance = {
                meanLuma: Number(meanLuma.toFixed(2)),
                p95: p95,
                pctClippedGt245: Number(((clipped / totalPx) * 100).toFixed(2)),
                isBlank: meanLuma < 2 && p95 < 5,
                leftRightBalance: Number(((meanRight - meanLeft) / Math.max(meanRight + meanLeft, 1)).toFixed(3))
              };
              pixelReadOk = true;
            }
          }
        } catch (_e) {}
      }
      function m4Mul(a, b) {
        var out = new Array(16);
        for (var col = 0; col < 4; col++) {
          for (var row = 0; row < 4; row++) {
            out[col * 4 + row] =
              a[0 * 4 + row] * b[col * 4 + 0] +
              a[1 * 4 + row] * b[col * 4 + 1] +
              a[2 * 4 + row] * b[col * 4 + 2] +
              a[3 * 4 + row] * b[col * 4 + 3];
          }
        }
        return out;
      }
      function txPoint(m, x, y, z) {
        var w = m[3] * x + m[7] * y + m[11] * z + m[15];
        return [
          m[0] * x + m[4] * y + m[8] * z + m[12],
          m[1] * x + m[5] * y + m[9] * z + m[13],
          m[2] * x + m[6] * y + m[10] * z + m[14],
          w
        ];
      }
      var cam = ctx.camera || (ctx.scene ? findObjectInScene(ctx.scene, null, null, function(n) { return Boolean(n.isCamera); }) : null);
      var vp = null;
      if (cam && cam.projectionMatrix && cam.projectionMatrix.elements && cam.matrixWorldInverse && cam.matrixWorldInverse.elements) {
        vp = m4Mul(cam.projectionMatrix.elements, cam.matrixWorldInverse.elements);
      }
      var nodes = [];
      var issues = [];
      if (luminance.isBlank) {
        issues.push({
          code: "BLANK_FRAME",
          severity: "error",
          targetName: "canvas",
          message: "Rendered frame luminance is near zero (blank frame)",
          suggestedPatch: { action: "camera_pose", lookAt: [0, 0.8, 0], fov: 45 }
        });
      } else if (pixelReadOk && luminance.meanLuma < 20) {
        issues.push({
          code: "LOW_EXPOSURE",
          severity: "warn",
          targetName: "scene",
          message: "Mean canvas luminance is low (< 20)",
          suggestedPatch: { action: "light_tune", light: { intensity: 2.5 } }
        });
      }
      if (pixelReadOk && luminance.pctClippedGt245 >= 10) {
        issues.push({
          code: "HIGHLIGHT_CLIP",
          severity: "warn",
          targetName: "scene",
          message: "Over 10% of pixels exceed luminance 245",
          suggestedPatch: { action: "light_tune", light: { intensity: 1.0 } }
        });
      }
      if (ctx.scene) {
        var visited = new WeakSet();
        var queue = [ctx.scene];
        var head = 0;
        while (head < queue.length && nodes.length < 200) {
          var obj = queue[head++];
          if (!obj || typeof obj !== "object" || visited.has(obj)) continue;
          visited.add(obj);
          if (Array.isArray(obj.children)) {
            for (var c = 0; c < obj.children.length; c++) queue.push(obj.children[c]);
          }
          if (obj.visible === false) continue;
          if (!obj.isMesh && !obj.geometry) continue;
          var nameStr = safeStr(obj.name || "");
          var isEnv = /(grid|floor|ground|plinth|pedestal|backdrop|sky|plane)/i.test(nameStr);
          var geo = obj.geometry;
          if (geo && !geo.boundingBox && typeof geo.computeBoundingBox === "function") {
            try { geo.computeBoundingBox(); } catch (_e) {}
          }
          var bMin = geo && geo.boundingBox && geo.boundingBox.min ? geo.boundingBox.min : { x: -0.5, y: -0.5, z: -0.5 };
          var bMax = geo && geo.boundingBox && geo.boundingBox.max ? geo.boundingBox.max : { x: 0.5, y: 0.5, z: 0.5 };
          var mw = obj.matrixWorld && obj.matrixWorld.elements ? obj.matrixWorld.elements : null;
          if (!mw) {
            var px = obj.position ? (safeNum(obj.position.x) || 0) : 0;
            var py = obj.position ? (safeNum(obj.position.y) || 0) : 0;
            var pz = obj.position ? (safeNum(obj.position.z) || 0) : 0;
            var sx = obj.scale ? (safeNum(obj.scale.x) || 1) : 1;
            var sy = obj.scale ? (safeNum(obj.scale.y) || 1) : 1;
            var sz = obj.scale ? (safeNum(obj.scale.z) || 1) : 1;
            mw = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, px, py, pz, 1];
          }
          var minWorldY = Infinity;
          var ndcMinX = Infinity;
          var ndcMinY = Infinity;
          var ndcMaxX = -Infinity;
          var ndcMaxY = -Infinity;
          var xs = [bMin.x, bMax.x];
          var ys = [bMin.y, bMax.y];
          var zs = [bMin.z, bMax.z];
          for (var ix = 0; ix < 2; ix++) {
            for (var iy = 0; iy < 2; iy++) {
              for (var iz = 0; iz < 2; iz++) {
                var wp = txPoint(mw, xs[ix], ys[iy], zs[iz]);
                if (wp[1] < minWorldY) minWorldY = wp[1];
                if (vp) {
                  var cp = txPoint(vp, wp[0], wp[1], wp[2]);
                  var invW = Math.abs(cp[3]) > 1e-6 ? 1 / cp[3] : 1;
                  var nx = cp[0] * invW;
                  var ny = cp[1] * invW;
                  if (nx < ndcMinX) ndcMinX = nx;
                  if (ny < ndcMinY) ndcMinY = ny;
                  if (nx > ndcMaxX) ndcMaxX = nx;
                  if (ny > ndcMaxY) ndcMaxY = ny;
                }
              }
            }
          }
          if (!Number.isFinite(minWorldY)) minWorldY = 0;
          if (!vp || !Number.isFinite(ndcMinX)) {
            ndcMinX = 0; ndcMinY = 0; ndcMaxX = 0; ndcMaxY = 0;
          }
          var edgeClipped = !isEnv && vp !== null && (ndcMinX < -0.92 || ndcMaxX > 0.92 || ndcMinY < -0.92 || ndcMaxY > 0.92);
          var hudOverlap = !isEnv && vp !== null && (ndcMaxY > 0.84 || ndcMinY < -0.84);
          var groundClipped = !isEnv && minWorldY < -0.05;
          nodes.push({
            uuid: safeStr(obj.uuid || ""),
            name: nameStr,
            ndcMin: [Number(ndcMinX.toFixed(3)), Number(ndcMinY.toFixed(3))],
            ndcMax: [Number(ndcMaxX.toFixed(3)), Number(ndcMaxY.toFixed(3))],
            minWorldY: Number(minWorldY.toFixed(3)),
            edgeClipped: edgeClipped,
            hudOverlap: hudOverlap,
            groundClipped: groundClipped
          });
          if (groundClipped) {
            issues.push({
              code: "GROUND_CLIP",
              severity: "error",
              targetName: nameStr,
              message: "Mesh penetrates ground plane (minWorldY=" + minWorldY.toFixed(3) + ")",
              suggestedPatch: { targetName: nameStr, deltaY: Number((-minWorldY).toFixed(3)) }
            });
          }
          if (edgeClipped) {
            issues.push({
              code: "FRUSTUM_EDGE_CLIP",
              severity: "error",
              targetName: nameStr,
              message: "Mesh extends outside safe frustum margin (|ndc| > 0.92)",
              suggestedPatch: { action: "camera_pose", fov: 55 }
            });
          }
          if (hudOverlap) {
            issues.push({
              code: "HUD_OVERLAP",
              severity: "warn",
              targetName: nameStr,
              message: "Mesh overlaps viewport HUD band (|ndcY| > 0.84)",
              suggestedPatch: { action: "camera_pose", lookAt: [0, 0.9, 0] }
            });
          }
        }
      }
      var passed = issues.every(function(it) { return it.severity !== "error"; });
      return {
        ok: true,
        gpuRenderer: gpuRenderer,
        isSoftwareRenderer: isSoftwareRenderer,
        canvasSize: [cw, ch],
        luminance: luminance,
        nodes: nodes,
        issues: issues,
        passed: passed
      };
    })(${payloadLiteral})`;
  }

  if (action === "studio_action") {
    return `(async function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      if (ctx.tier !== "cairn-studio" || !ctx.dt || typeof ctx.dt.studioAction !== "function") {
        return { ok: false, error: "studio_action requires cairn://3d studio adapter with studioAction support" };
      }
      return await ctx.dt.studioAction(args.studioArgs);
    })(${payloadLiteral})`;
  }

  if (action === "record_video") {
    return `(async function(args){${PAGE_PRELUDE}
      var ctx = resolveContext(args.canvasSelector);
      var rec = (ctx.dt && ctx.dt.recorder) || (typeof window !== "undefined" ? window.__cairnVideoRecorder : null);
      if (!rec && ctx.canvas && typeof ctx.canvas.captureStream === "function" && typeof MediaRecorder !== "undefined") {
        var active = null;
        rec = {
          start: async function(opts) {
            if (active) return { ok: false, mimeType: active.mimeType, hasAudioTrack: active.hasAudioTrack, error: "Recorder already running" };
            var fps = opts && typeof opts.fps === "number" ? opts.fps : 30;
            var maxMs = opts && typeof opts.maxDurationMs === "number" ? opts.maxDurationMs : 4000;
            var stream = ctx.canvas.captureStream(fps);
            var hasAudioTrack = false;
            var audioCtx = null;
            if ((!opts || opts.includeAudio !== false) && typeof AudioContext !== "undefined") {
              try {
                audioCtx = new AudioContext();
                if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") await audioCtx.resume();
                var dest = audioCtx.createMediaStreamDestination();
                var osc = audioCtx.createOscillator();
                var gain = audioCtx.createGain();
                gain.gain.value = 0.001;
                osc.connect(gain);
                gain.connect(dest);
                osc.start();
                dest.stream.getAudioTracks().forEach(function(t) { stream.addTrack(t); hasAudioTrack = true; });
              } catch (_e) {}
            }
            var mimes = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
            var mime = mimes.find(function(m) { return typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(m); }) || "video/webm";
            var chunks = [];
            var recErr = null;
            var mr = new MediaRecorder(stream, { mimeType: mime });
            mr.ondataavailable = function(ev) { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
            mr.onerror = function(ev) {
              recErr = ev && ev.error && ev.error.message ? String(ev.error.message) : "MediaRecorder error";
            };
            var startedAt = Date.now();
            var timer = setTimeout(function() { if (mr.state === "recording") mr.stop(); }, maxMs);
            mr.start(100);
            active = {
              mr: mr,
              stream: stream,
              audioCtx: audioCtx,
              chunks: chunks,
              mimeType: mime,
              hasAudioTrack: hasAudioTrack,
              startedAt: startedAt,
              timer: timer,
              getError: function() { return recErr; }
            };
            return { ok: true, mimeType: mime, hasAudioTrack: hasAudioTrack };
          },
          stop: async function() {
            if (!active) return { ok: false, mimeType: "video/webm", durationMs: 0, bytes: 0, hasAudioTrack: false, error: "Recorder not active" };
            var cur = active;
            active = null;
            clearTimeout(cur.timer);
            await new Promise(function(resolve) {
              if (cur.mr.state === "inactive") { resolve(); return; }
              cur.mr.onstop = function() { resolve(); };
              cur.mr.stop();
            });
            cur.stream.getTracks().forEach(function(t) { try { t.stop(); } catch (_e) {} });
            if (cur.audioCtx && typeof cur.audioCtx.close === "function") { try { await cur.audioCtx.close(); } catch (_e) {} }
            var errMsg = cur.getError();
            if (errMsg) {
              return { ok: false, mimeType: cur.mimeType, durationMs: 0, bytes: 0, hasAudioTrack: cur.hasAudioTrack, error: errMsg };
            }
            var blob = new Blob(cur.chunks, { type: cur.mimeType });
            var ab = await blob.arrayBuffer();
            var u8 = new Uint8Array(ab);
            var parts = [];
            for (var i = 0; i < u8.length; i += 0x8000) {
              parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)));
            }
            return {
              ok: true,
              mimeType: cur.mimeType,
              durationMs: Math.max(0, Date.now() - cur.startedAt),
              bytes: u8.byteLength,
              hasAudioTrack: cur.hasAudioTrack,
              dataBase64: btoa(parts.join(""))
            };
          },
          recordTimeline: async function(opts) {
            var s = await rec.start({ fps: opts && opts.fps, maxDurationMs: opts && opts.durationMs, includeAudio: opts && opts.includeAudio });
            if (!s.ok) return s;
            var dur = opts && typeof opts.durationMs === "number" ? opts.durationMs : 4000;
            await new Promise(function(resolve) { setTimeout(resolve, dur); });
            return await rec.stop();
          }
        };
        if (typeof window !== "undefined") window.__cairnVideoRecorder = rec;
      }
      if (!rec) {
        return { ok: false, mimeType: "video/webm", durationMs: 0, bytes: 0, hasAudioTrack: false, error: "Studio recorder unavailable" };
      }
      if (args.recordMode === "start") {
        return await rec.start({ fps: args.fps, maxDurationMs: args.durationMs, includeAudio: args.includeAudio });
      }
      if (args.recordMode === "stop") {
        return await rec.stop();
      }
      return await rec.recordTimeline({ durationMs: args.durationMs, fps: args.fps, includeAudio: args.includeAudio });
    })(${payloadLiteral})`;
  }

  // perf_stats
  return `(async function(args){${PAGE_PRELUDE}
    var ctx = resolveContext(args.canvasSelector);
    function readStats() {
      if (ctx.tier === "cairn-studio" && typeof ctx.dt.getPerfStats === "function") {
        return ctx.dt.getPerfStats();
      }
      var info = ctx.renderer && ctx.renderer.info ? ctx.renderer.info : {};
      var r = info.render || {};
      var m = info.memory || {};
      var canvas = ctx.canvas || (ctx.renderer && ctx.renderer.domElement) || null;
      var rect = canvas && typeof canvas.getBoundingClientRect === "function"
        ? canvas.getBoundingClientRect()
        : { width: 0, height: 0 };
      var dpr = typeof window !== "undefined" && typeof window.devicePixelRatio === "number"
        ? window.devicePixelRatio
        : 1;
      return {
        calls: safeNum(r.calls) || 0,
        triangles: safeNum(r.triangles) || 0,
        points: safeNum(r.points) || 0,
        lines: safeNum(r.lines) || 0,
        geometries: safeNum(m.geometries) || 0,
        textures: safeNum(m.textures) || 0,
        programs: Array.isArray(info.programs) ? info.programs.length : 0,
        drawCountTotal: safeNum(r.frame) !== null ? safeNum(r.frame) : (safeNum(r.calls) || 0),
        viewport: {
          width: safeNum(rect.width) || 0,
          height: safeNum(rect.height) || 0,
          dpr: safeNum(dpr) || 1
        }
      };
    }
    if (ctx.tier === "none") {
      return { ok: false, error: "No Three.js or WebGL context detected" };
    }
    var before = readStats();
    if (!args.sampleIdleFrames) {
      return before;
    }
    await new Promise(function(resolve) {
      var done = false;
      var finish = function() {
        if (done) return;
        done = true;
        resolve();
      };
      var timer = setTimeout(finish, ${PERF_RAF_TIMEOUT_MS});
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(function() {
          requestAnimationFrame(function() {
            clearTimeout(timer);
            finish();
          });
        });
      } else {
        clearTimeout(timer);
        finish();
      }
    });
    var after = readStats();
    var beforeTotal = safeNum(before && before.drawCountTotal);
    var afterTotal = safeNum(after && after.drawCountTotal);
    var idleDrawDelta = beforeTotal !== null && afterTotal !== null
      ? afterTotal - beforeTotal
      : null;
    var out = Object.assign({}, after, {
      sampledIdleFrames: true,
      idleDrawDelta: idleDrawDelta
    });
    return out;
  })(${payloadLiteral})`;
}

function buildCanvasRectExpression(canvasSelector?: string): string {
  const payloadLiteral = JSON.stringify({
    ...(canvasSelector ? { canvasSelector } : {}),
  });
  return `(function(args){${PAGE_PRELUDE}
    var canvas = findTargetCanvas(args.canvasSelector);
    if (!canvas || typeof canvas.getBoundingClientRect !== "function") {
      return { found: false };
    }
    var rect = canvas.getBoundingClientRect();
    var x = safeNum(rect.left);
    var y = safeNum(rect.top);
    var w = safeNum(rect.width);
    var h = safeNum(rect.height);
    if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) {
      return { found: true, positiveArea: false };
    }
    var left = Math.max(0, x);
    var top = Math.max(0, y);
    var right = x + w;
    var bottom = y + h;
    var visW = right - left;
    var visH = bottom - top;
    if (visW <= 0 || visH <= 0) {
      return { found: true, positiveArea: false };
    }
    return {
      found: true,
      positiveArea: true,
      clip: { x: left, y: top, width: visW, height: visH }
    };
  })(${payloadLiteral})`;
}

async function evalCdpJson(
  page: any,
  expression: string,
  awaitPromise: boolean,
  failure: ThreejsDevtoolsContext["failure"],
): Promise<{ value?: unknown; error?: ThreejsToolCallResult }> {
  if (typeof page?.cdp !== "function") {
    return {
      error: failure("EGO_UNSUPPORTED", "this Page does not support CDP"),
    };
  }
  const response = await page.cdp("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (response?.exceptionDetails) {
    const msg =
      response.exceptionDetails?.exception?.description ??
      response.exceptionDetails?.text ??
      "Runtime.evaluate failed";
    return {
      error: failure("EGO_MCP_FAILED", String(msg).slice(0, 400)),
    };
  }
  return { value: response?.result?.value };
}

function validateCanvasSelector(
  args: Record<string, unknown>,
  failure: ThreejsDevtoolsContext["failure"],
): { canvasSelector?: string; error?: ThreejsToolCallResult } {
  if (args.canvasSelector === undefined) {
    return {};
  }
  if (
    typeof args.canvasSelector !== "string" ||
    args.canvasSelector.length > 512
  ) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "canvasSelector must be a string <= 512 characters",
      ),
    };
  }
  return { canvasSelector: args.canvasSelector };
}

function validateMaterialPatch(
  raw: unknown,
  failure: ThreejsDevtoolsContext["failure"],
): { material?: Record<string, unknown>; error?: ThreejsToolCallResult } {
  if (!isPlainObject(raw)) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "material_patch requires a material object",
      ),
    };
  }
  const allowed = new Set([
    "color",
    "emissive",
    "metalness",
    "roughness",
    "opacity",
    "transparent",
    "wireframe",
  ]);
  const material: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!allowed.has(key)) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          `unsupported material key: ${key}`,
        ),
      };
    }
    if (key === "color" || key === "emissive") {
      if (typeof val !== "string" || !HEX_COLOR_RE.test(val)) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            `material.${key} must match #RRGGBB`,
          ),
        };
      }
      material[key] = val;
    } else if (
      key === "metalness" ||
      key === "roughness" ||
      key === "opacity"
    ) {
      if (
        typeof val !== "number" ||
        !Number.isFinite(val) ||
        val < 0 ||
        val > 1
      ) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            `material.${key} must be in [0, 1]`,
          ),
        };
      }
      material[key] = val;
    } else {
      if (typeof val !== "boolean") {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            `material.${key} must be a boolean`,
          ),
        };
      }
      material[key] = val;
    }
  }
  if (Object.keys(material).length === 0) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "material_patch requires at least one material field",
      ),
    };
  }
  return { material };
}

function validateLightTune(
  raw: unknown,
  failure: ThreejsDevtoolsContext["failure"],
): { light?: Record<string, unknown>; error?: ThreejsToolCallResult } {
  if (!isPlainObject(raw)) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "light_tune requires a light object",
      ),
    };
  }
  const allowed = new Set(["color", "intensity", "position", "castShadow"]);
  const light: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!allowed.has(key)) {
      return {
        error: failure("EGO_INVALID_ARGUMENT", `unsupported light key: ${key}`),
      };
    }
    if (key === "color") {
      if (typeof val !== "string" || !HEX_COLOR_RE.test(val)) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            "light.color must match #RRGGBB",
          ),
        };
      }
      light.color = val;
    } else if (key === "intensity") {
      if (
        typeof val !== "number" ||
        !Number.isFinite(val) ||
        val < 0 ||
        val > 100
      ) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            "light.intensity must be in [0, 100]",
          ),
        };
      }
      light.intensity = val;
    } else if (key === "position") {
      if (!isFiniteTuple3(val)) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            "light.position must be a finite [x, y, z] tuple",
          ),
        };
      }
      light.position = [...val];
    } else {
      if (typeof val !== "boolean") {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            "light.castShadow must be a boolean",
          ),
        };
      }
      light.castShadow = val;
    }
  }
  if (Object.keys(light).length === 0) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "light_tune requires at least one light field",
      ),
    };
  }
  return { light };
}

function validateCameraPose(
  args: Record<string, unknown>,
  failure: ThreejsDevtoolsContext["failure"],
): { camera?: Record<string, unknown>; error?: ThreejsToolCallResult } {
  if (args.camera !== undefined && !isPlainObject(args.camera)) {
    return {
      error: failure("EGO_INVALID_ARGUMENT", "camera must be an object"),
    };
  }
  const merged: Record<string, unknown> = {
    ...(args.position !== undefined ? { position: args.position } : {}),
    ...(args.lookAt !== undefined ? { lookAt: args.lookAt } : {}),
    ...(args.fov !== undefined ? { fov: args.fov } : {}),
    ...(args.near !== undefined ? { near: args.near } : {}),
    ...(args.far !== undefined ? { far: args.far } : {}),
    ...(isPlainObject(args.camera) ? args.camera : {}),
  };
  const allowed = new Set(["position", "lookAt", "fov", "near", "far"]);
  const camera: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(merged)) {
    if (!allowed.has(key)) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          `unsupported camera key: ${key}`,
        ),
      };
    }
    if (key === "position" || key === "lookAt") {
      if (!isFiniteTuple3(val)) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            `camera.${key} must be a finite [x, y, z] tuple`,
          ),
        };
      }
      camera[key] = [...val];
    } else if (key === "fov") {
      if (
        typeof val !== "number" ||
        !Number.isFinite(val) ||
        val < 10 ||
        val > 120
      ) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            "camera.fov must be in [10, 120]",
          ),
        };
      }
      camera.fov = val;
    } else if (key === "near") {
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        return {
          error: failure("EGO_INVALID_ARGUMENT", "camera.near must be > 0"),
        };
      }
      camera.near = val;
    } else if (key === "far") {
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        return {
          error: failure("EGO_INVALID_ARGUMENT", "camera.far must be > 0"),
        };
      }
      camera.far = val;
    }
  }
  if (
    typeof camera.near === "number" &&
    typeof camera.far === "number" &&
    !(camera.far > camera.near)
  ) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "camera.far must be > camera.near",
      ),
    };
  }
  if (Object.keys(camera).length === 0) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "camera_pose requires at least one pose field",
      ),
    };
  }
  return { camera };
}

async function resolveSafeJailedPath(
  rawPath: unknown,
  allowedRoots: string[],
  allowedExts: string[],
  mustExist: boolean,
  failure: ThreejsDevtoolsContext["failure"],
): Promise<{ path?: string; error?: ThreejsToolCallResult }> {
  if (
    typeof rawPath !== "string" ||
    rawPath.length === 0 ||
    rawPath.length > 1024
  ) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "path must be a non-empty string <= 1024 characters",
      ),
    };
  }
  if (rawPath.includes("\0")) {
    return {
      error: failure("EGO_INVALID_ARGUMENT", "path contains null byte"),
    };
  }
  const rawSegments = rawPath.split(/[\\/]/);
  if (rawSegments.includes("..")) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "path traversal (..) is not allowed",
      ),
    };
  }
  const ext = extname(rawPath).toLowerCase();
  if (!allowedExts.includes(ext)) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        `file extension must be one of: ${allowedExts.join(", ")}`,
      ),
    };
  }

  let matchedNotFound = false;
  for (const root of allowedRoots) {
    if (!root) continue;
    const absRoot = resolve(root);
    let realRoot: string;
    try {
      if (!mustExist) {
        await mkdir(absRoot, { recursive: true, mode: 0o700 });
      }
      realRoot = await realpath(absRoot);
    } catch {
      continue;
    }

    const candidate = isAbsolute(rawPath)
      ? resolve(rawPath)
      : resolve(realRoot, rawPath);
    const relFromAbs = relative(absRoot, candidate);
    const relFromReal = relative(realRoot, candidate);
    let rel: string | null = null;
    if (
      relFromReal &&
      !relFromReal.startsWith("..") &&
      !isAbsolute(relFromReal)
    ) {
      rel = relFromReal;
    } else if (
      relFromAbs &&
      !relFromAbs.startsWith("..") &&
      !isAbsolute(relFromAbs)
    ) {
      rel = relFromAbs;
    }
    if (!rel) continue;

    let cur = realRoot;
    const parts = rel.split(/[\\/]/).filter(Boolean);
    let symlinkBlocked = false;
    let missing = false;
    let lastStat: Awaited<ReturnType<typeof lstat>> | null = null;
    for (let i = 0; i < parts.length; i++) {
      cur = join(cur, parts[i]);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) {
          symlinkBlocked = true;
          break;
        }
        lastStat = st;
      } catch (err: any) {
        if (err?.code === "ENOENT") {
          missing = true;
          break;
        }
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            `cannot inspect path: ${err?.message ?? err}`,
          ),
        };
      }
    }

    if (symlinkBlocked) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "symbolic links are not permitted in jailed path",
        ),
      };
    }
    if (mustExist) {
      if (missing || !lastStat || !lastStat.isFile()) {
        matchedNotFound = true;
        continue;
      }
      const realFile = await realpath(cur);
      const finalRel = relative(realRoot, realFile);
      if (!finalRel || finalRel.startsWith("..") || isAbsolute(finalRel)) {
        return {
          error: failure(
            "EGO_INVALID_ARGUMENT",
            "resolved file escapes allowed root",
          ),
        };
      }
      return { path: realFile };
    }

    if (!missing && lastStat && lastStat.isDirectory()) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "outputPath must be a file path, not a directory",
        ),
      };
    }
    return { path: join(realRoot, ...parts) };
  }

  return {
    error: failure(
      "EGO_INVALID_ARGUMENT",
      matchedNotFound
        ? "jailed file does not exist or is not a regular file"
        : "path must reside inside the allowed runtime root",
    ),
  };
}

async function validateStudioAction(
  args: Record<string, unknown>,
  failure: ThreejsDevtoolsContext["failure"],
): Promise<{
  studioArgs?: Record<string, unknown>;
  error?: ThreejsToolCallResult;
}> {
  const studioOp = args.studioOp;
  if (typeof studioOp !== "string" || !STUDIO_OPS.has(studioOp)) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        `studioOp must be one of: ${[...STUDIO_OPS].join(", ")}`,
      ),
    };
  }

  if (studioOp === "set_layout") {
    if (typeof args.layout !== "string" || !STUDIO_LAYOUTS.has(args.layout)) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "studio_action set_layout requires layout: single | split-arena",
        ),
      };
    }
    return { studioArgs: { studioOp, layout: args.layout } };
  }

  if (studioOp === "set_hud") {
    if (args.visible !== undefined && typeof args.visible !== "boolean") {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "studio_action set_hud requires boolean visible",
        ),
      };
    }
    return {
      studioArgs: {
        studioOp,
        visible: args.visible === undefined ? false : args.visible,
      },
    };
  }

  if (studioOp === "load_scene_preset") {
    if (typeof args.preset !== "string" || !STUDIO_PRESETS.has(args.preset)) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "studio_action load_scene_preset requires preset: default | urban-cyberpunk",
        ),
      };
    }
    return { studioArgs: { studioOp, preset: args.preset } };
  }

  if (studioOp === "load_glb_base64") {
    if (
      typeof args.glbBase64 !== "string" ||
      args.glbBase64.length === 0 ||
      args.glbBase64.length > MAX_GLB_BASE64_LEN
    ) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "studio_action load_glb_base64 requires non-empty glbBase64 within 32 MiB limit",
        ),
      };
    }
    if (args.label !== undefined && typeof args.label !== "string") {
      return {
        error: failure("EGO_INVALID_ARGUMENT", "label must be a string"),
      };
    }
    if (
      args.elapsedSec !== undefined &&
      (typeof args.elapsedSec !== "number" ||
        !Number.isFinite(args.elapsedSec) ||
        args.elapsedSec < 0)
    ) {
      return {
        error: failure("EGO_INVALID_ARGUMENT", "elapsedSec must be >= 0"),
      };
    }
    return {
      studioArgs: {
        studioOp,
        glbBase64: args.glbBase64,
        ...(typeof args.label === "string"
          ? { label: clampString(args.label) }
          : {}),
        ...(typeof args.elapsedSec === "number"
          ? { elapsedSec: args.elapsedSec }
          : {}),
      },
    };
  }

  if (studioOp === "load_glb_path") {
    if (args.label !== undefined && typeof args.label !== "string") {
      return {
        error: failure("EGO_INVALID_ARGUMENT", "label must be a string"),
      };
    }
    if (
      args.elapsedSec !== undefined &&
      (typeof args.elapsedSec !== "number" ||
        !Number.isFinite(args.elapsedSec) ||
        args.elapsedSec < 0)
    ) {
      return {
        error: failure("EGO_INVALID_ARGUMENT", "elapsedSec must be >= 0"),
      };
    }
    const allowedRoots = [runtimeStateDir()];
    if (process.env.CAIRN_3D_EXPORT_ROOT) {
      allowedRoots.push(process.env.CAIRN_3D_EXPORT_ROOT);
    }
    const pathRes = await resolveSafeJailedPath(
      args.glbPath,
      allowedRoots,
      [".glb"],
      true,
      failure,
    );
    if (pathRes.error || !pathRes.path) {
      return { error: pathRes.error };
    }
    const fileStat = await stat(pathRes.path);
    if (fileStat.size <= 0 || fileStat.size > MAX_GLB_BYTES) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          `GLB file size must be in (0, ${MAX_GLB_BYTES}] bytes`,
        ),
      };
    }
    const buf = await readFile(pathRes.path);
    if (buf.byteLength <= 0 || buf.byteLength > MAX_GLB_BYTES) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          `GLB file size must be in (0, ${MAX_GLB_BYTES}] bytes`,
        ),
      };
    }
    return {
      studioArgs: {
        studioOp: "load_glb_base64",
        glbBase64: buf.toString("base64"),
        label: clampString(
          typeof args.label === "string" ? args.label : basename(pathRes.path),
        ),
        ...(typeof args.elapsedSec === "number"
          ? { elapsedSec: args.elapsedSec }
          : {}),
      },
    };
  }

  if (studioOp === "seek_timeline") {
    if (
      typeof args.timeSec !== "number" ||
      !Number.isFinite(args.timeSec) ||
      args.timeSec < 0
    ) {
      return {
        error: failure(
          "EGO_INVALID_ARGUMENT",
          "studio_action seek_timeline requires finite timeSec >= 0",
        ),
      };
    }
    return { studioArgs: { studioOp, timeSec: args.timeSec } };
  }

  if (studioOp === "set_timers") {
    const out: Record<string, unknown> = { studioOp };
    if (args.leftSec !== undefined) {
      if (
        typeof args.leftSec !== "number" ||
        !Number.isFinite(args.leftSec) ||
        args.leftSec < 0
      ) {
        return {
          error: failure("EGO_INVALID_ARGUMENT", "leftSec must be >= 0"),
        };
      }
      out.leftSec = args.leftSec;
    }
    if (args.rightSec !== undefined) {
      if (
        typeof args.rightSec !== "number" ||
        !Number.isFinite(args.rightSec) ||
        args.rightSec < 0
      ) {
        return {
          error: failure("EGO_INVALID_ARGUMENT", "rightSec must be >= 0"),
        };
      }
      out.rightSec = args.rightSec;
    }
    if (args.leftLabel !== undefined) {
      if (typeof args.leftLabel !== "string") {
        return {
          error: failure("EGO_INVALID_ARGUMENT", "leftLabel must be a string"),
        };
      }
      out.leftLabel = clampString(args.leftLabel);
    }
    if (args.rightLabel !== undefined) {
      if (typeof args.rightLabel !== "string") {
        return {
          error: failure("EGO_INVALID_ARGUMENT", "rightLabel must be a string"),
        };
      }
      out.rightLabel = clampString(args.rightLabel);
    }
    return { studioArgs: out };
  }

  return { studioArgs: { studioOp } };
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error("symbolic links are not permitted at target path");
    }
    if (st.isDirectory()) {
      throw new Error("target path is a directory");
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

async function writeFileNoFollowAtomic(
  targetPath: string,
  data: Buffer,
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNotSymlinkIfExists(targetPath);
  const tmpPath = join(
    dir,
    `.cairn_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(tmpPath, flags, 0o600);
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
  try {
    await assertNotSymlinkIfExists(targetPath);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function validateRecordVideo(
  args: Record<string, unknown>,
  failure: ThreejsDevtoolsContext["failure"],
): Promise<{
  recordArgs?: {
    recordMode: "start" | "stop" | "record_timeline";
    durationMs: number;
    fps: number;
    includeAudio: boolean;
    remuxMp4: boolean;
    webmPath: string;
    mp4Path?: string;
  };
  error?: ThreejsToolCallResult;
}> {
  const recordMode = args.recordMode;
  if (typeof recordMode !== "string" || !RECORD_MODES.has(recordMode)) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        "recordMode must be one of: start, stop, record_timeline",
      ),
    };
  }
  const durationMs = args.durationMs ?? DEFAULT_RECORD_DURATION_MS;
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < MIN_RECORD_DURATION_MS ||
    durationMs > MAX_RECORD_DURATION_MS
  ) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        `durationMs must be in [${MIN_RECORD_DURATION_MS}, ${MAX_RECORD_DURATION_MS}]`,
      ),
    };
  }
  const fps = args.fps ?? DEFAULT_RECORD_FPS;
  if (
    typeof fps !== "number" ||
    !Number.isFinite(fps) ||
    fps < MIN_RECORD_FPS ||
    fps > MAX_RECORD_FPS
  ) {
    return {
      error: failure(
        "EGO_INVALID_ARGUMENT",
        `fps must be in [${MIN_RECORD_FPS}, ${MAX_RECORD_FPS}]`,
      ),
    };
  }
  if (
    args.includeAudio !== undefined &&
    typeof args.includeAudio !== "boolean"
  ) {
    return {
      error: failure("EGO_INVALID_ARGUMENT", "includeAudio must be a boolean"),
    };
  }
  if (args.remuxMp4 !== undefined && typeof args.remuxMp4 !== "boolean") {
    return {
      error: failure("EGO_INVALID_ARGUMENT", "remuxMp4 must be a boolean"),
    };
  }

  let webmPath: string;
  if (args.outputPath !== undefined) {
    const pathRes = await resolveSafeJailedPath(
      args.outputPath,
      [runtimeStateDir()],
      [".webm"],
      false,
      failure,
    );
    if (pathRes.error || !pathRes.path) {
      return { error: pathRes.error };
    }
    webmPath = pathRes.path;
  } else {
    const stateRoot = runtimeStateDir();
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    const realStateRoot = await realpath(stateRoot);
    webmPath = join(
      realStateRoot,
      "mcp",
      "videos",
      `cairn-studio-${Date.now()}.webm`,
    );
  }

  const remuxMp4 = args.remuxMp4 === true;
  let mp4Path: string | undefined;
  if (remuxMp4) {
    const rawMp4 = webmPath.replace(/\.webm$/i, ".mp4");
    const mp4Res = await resolveSafeJailedPath(
      rawMp4,
      [runtimeStateDir()],
      [".mp4"],
      false,
      failure,
    );
    if (mp4Res.error || !mp4Res.path) {
      return { error: mp4Res.error };
    }
    mp4Path = mp4Res.path;
  }

  return {
    recordArgs: {
      recordMode: recordMode as "start" | "stop" | "record_timeline",
      durationMs,
      fps,
      includeAudio: args.includeAudio !== false,
      remuxMp4,
      webmPath,
      ...(mp4Path ? { mp4Path } : {}),
    },
  };
}

async function remuxWebmToMp4(
  webmPath: string,
  mp4Path: string,
): Promise<{
  remuxed: boolean;
  mp4Path?: string;
  mp4Bytes?: number;
  remuxNote?: string;
}> {
  const tmpMp4 = join(
    dirname(mp4Path),
    `.cairn_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.mp4`,
  );
  try {
    await assertNotSymlinkIfExists(mp4Path);
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        webmPath,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        tmpMp4,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
    const st = await stat(tmpMp4);
    if (st.size > 0) {
      await assertNotSymlinkIfExists(mp4Path);
      await rename(tmpMp4, mp4Path);
      return { remuxed: true, mp4Path, mp4Bytes: st.size };
    }
    return { remuxed: false, remuxNote: "ffmpeg produced an empty mp4 file" };
  } catch (err: any) {
    const msg =
      err?.code === "ENOENT"
        ? "ffmpeg not found on PATH; kept .webm output"
        : String(err?.message ?? err).slice(0, 200);
    return { remuxed: false, remuxNote: msg };
  } finally {
    await rm(tmpMp4, { force: true }).catch(() => {});
  }
}

export async function handleThreejsDevtools(
  ctx: ThreejsDevtoolsContext,
  args: Record<string, unknown>,
): Promise<ThreejsToolCallResult> {
  const action = String(args.action ?? "");
  if (!(THREEJS_DEVTOOLS_ACTIONS as readonly string[]).includes(action)) {
    return ctx.failure(
      "EGO_INVALID_ARGUMENT",
      `unknown threejs_devtools action: ${action}`,
    );
  }

  if (ctx.readOnly && MUTATING_ACTIONS.has(action)) {
    return ctx.failure(
      "EGO_POLICY_DENIED",
      `${action} is unavailable when EGO_MCP_READONLY=1`,
    );
  }

  const selectorRes = validateCanvasSelector(args, ctx.failure);
  if (selectorRes.error) return selectorRes.error;
  const canvasSelector = selectorRes.canvasSelector;

  if (action === "capture_frame") {
    if (typeof ctx.page?.screenshot !== "function") {
      return ctx.failure(
        "EGO_UNSUPPORTED",
        "this Page does not support screenshot",
      );
    }
    let clip:
      { x: number; y: number; width: number; height: number } | undefined;
    let canvasFound = false;
    if (typeof ctx.page?.cdp === "function") {
      const rectEval = await evalCdpJson(
        ctx.page,
        buildCanvasRectExpression(canvasSelector),
        false,
        ctx.failure,
      );
      if (rectEval.error) return rectEval.error;
      const rectObj = isPlainObject(rectEval.value) ? rectEval.value : {};
      canvasFound = Boolean(rectObj.found);
      if (rectObj.positiveArea && isPlainObject(rectObj.clip)) {
        const c = rectObj.clip;
        if (
          typeof c.x === "number" &&
          typeof c.y === "number" &&
          typeof c.width === "number" &&
          typeof c.height === "number" &&
          c.width > 0 &&
          c.height > 0
        ) {
          clip = { x: c.x, y: c.y, width: c.width, height: c.height };
        }
      }
    }

    const directory = join(runtimeStateDir(), "mcp", "shots");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(
      directory,
      `${Date.now()}-${String(ctx.pageLabel ?? "page").replace(/[^\w.-]/g, "_")}-3d.png`,
    );
    await ctx.page.screenshot({
      path,
      ...(clip ? { clip } : {}),
    });
    const size = (await stat(path)).size;
    const handle = await open(path, "r");
    const header = Buffer.alloc(24);
    try {
      await handle.read(header, 0, 24, 0);
    } finally {
      await handle.close();
    }
    const dimensions = ctx.pngSize(header);
    const result: Record<string, unknown> = {
      path,
      bytes: size,
      canvasFound,
      ...(clip ? { clip } : {}),
      ...(dimensions ?? {}),
    };
    let image: ThreejsToolCallResult["image"];
    if (args.inline === true && size <= INLINE_SCREENSHOT_LIMIT) {
      image = {
        mimeType: "image/png",
        data: (await readFile(path)).toString("base64"),
      };
    } else if (args.inline === true) {
      result.note = "image larger than 1MB; path only";
    }
    return {
      text: JSON.stringify(result, null, 2),
      ...(image ? { image } : {}),
    };
  }

  let sanitizedArgs: Record<string, unknown> = {
    ...(canvasSelector ? { canvasSelector } : {}),
  };
  let awaitPromise = false;

  let recordVideoOpts:
    | {
        recordMode: "start" | "stop" | "record_timeline";
        durationMs: number;
        fps: number;
        includeAudio: boolean;
        remuxMp4: boolean;
        webmPath: string;
        mp4Path?: string;
      }
    | undefined;

  if (action === "inspect") {
    const maxNodes = args.maxNodes ?? DEFAULT_MAX_NODES;
    const maxDepth = args.maxDepth ?? DEFAULT_MAX_DEPTH;
    if (
      typeof maxNodes !== "number" ||
      !Number.isInteger(maxNodes) ||
      maxNodes < MIN_MAX_NODES ||
      maxNodes > MAX_MAX_NODES
    ) {
      return ctx.failure(
        "EGO_INVALID_ARGUMENT",
        `maxNodes must be an integer in [${MIN_MAX_NODES}, ${MAX_MAX_NODES}]`,
      );
    }
    if (
      typeof maxDepth !== "number" ||
      !Number.isInteger(maxDepth) ||
      maxDepth < MIN_MAX_DEPTH ||
      maxDepth > MAX_MAX_DEPTH
    ) {
      return ctx.failure(
        "EGO_INVALID_ARGUMENT",
        `maxDepth must be an integer in [${MIN_MAX_DEPTH}, ${MAX_MAX_DEPTH}]`,
      );
    }
    sanitizedArgs = { ...sanitizedArgs, maxNodes, maxDepth };
  } else if (action === "material_patch") {
    if (args.targetUuid !== undefined && typeof args.targetUuid !== "string") {
      return ctx.failure("EGO_INVALID_ARGUMENT", "targetUuid must be a string");
    }
    if (args.targetName !== undefined && typeof args.targetName !== "string") {
      return ctx.failure("EGO_INVALID_ARGUMENT", "targetName must be a string");
    }
    const matRes = validateMaterialPatch(args.material, ctx.failure);
    if (matRes.error) return matRes.error;
    sanitizedArgs = {
      ...sanitizedArgs,
      ...(typeof args.targetUuid === "string"
        ? { targetUuid: clampString(args.targetUuid) }
        : {}),
      ...(typeof args.targetName === "string"
        ? { targetName: clampString(args.targetName) }
        : {}),
      material: matRes.material,
    };
  } else if (action === "light_tune") {
    if (args.targetUuid !== undefined && typeof args.targetUuid !== "string") {
      return ctx.failure("EGO_INVALID_ARGUMENT", "targetUuid must be a string");
    }
    if (args.targetName !== undefined && typeof args.targetName !== "string") {
      return ctx.failure("EGO_INVALID_ARGUMENT", "targetName must be a string");
    }
    const lightRes = validateLightTune(args.light, ctx.failure);
    if (lightRes.error) return lightRes.error;
    sanitizedArgs = {
      ...sanitizedArgs,
      ...(typeof args.targetUuid === "string"
        ? { targetUuid: clampString(args.targetUuid) }
        : {}),
      ...(typeof args.targetName === "string"
        ? { targetName: clampString(args.targetName) }
        : {}),
      light: lightRes.light,
    };
  } else if (action === "camera_pose") {
    const camRes = validateCameraPose(args, ctx.failure);
    if (camRes.error) return camRes.error;
    sanitizedArgs = { ...sanitizedArgs, camera: camRes.camera };
  } else if (action === "perf_stats") {
    const sampleIdleFrames = args.sampleIdleFrames === true;
    awaitPromise = sampleIdleFrames;
    sanitizedArgs = { ...sanitizedArgs, sampleIdleFrames };
  } else if (action === "qa_audit") {
    awaitPromise = true;
  } else if (action === "studio_action") {
    const studioRes = await validateStudioAction(args, ctx.failure);
    if (studioRes.error) return studioRes.error;
    awaitPromise = true;
    sanitizedArgs = { ...sanitizedArgs, studioArgs: studioRes.studioArgs };
  } else if (action === "record_video") {
    const recRes = await validateRecordVideo(args, ctx.failure);
    if (recRes.error || !recRes.recordArgs) return recRes.error!;
    recordVideoOpts = recRes.recordArgs;
    awaitPromise = true;
    sanitizedArgs = {
      ...sanitizedArgs,
      recordMode: recordVideoOpts.recordMode,
      durationMs: recordVideoOpts.durationMs,
      fps: recordVideoOpts.fps,
      includeAudio: recordVideoOpts.includeAudio,
    };
  }

  const expression = buildPageExpression(
    action as Exclude<ThreejsDevtoolsAction, "capture_frame">,
    sanitizedArgs,
  );
  const evalRes = await evalCdpJson(
    ctx.page,
    expression,
    awaitPromise,
    ctx.failure,
  );
  if (evalRes.error) return evalRes.error;

  if (action === "record_video" && recordVideoOpts) {
    const raw = isPlainObject(evalRes.value)
      ? evalRes.value
      : { ok: false, error: "Recorder returned invalid payload" };
    if (raw.ok === false) {
      return {
        ...ctx.untrusted(
          "threejs_devtools:",
          JSON.stringify(sanitizeJsonValue(raw), null, 2),
        ),
        isError: true,
      };
    }
    if (recordVideoOpts.recordMode === "start") {
      const startPayload = sanitizeJsonValue({
        ok: true,
        recordMode: "start",
        mimeType:
          typeof raw.mimeType === "string" ? raw.mimeType : "video/webm",
        hasAudioTrack: Boolean(raw.hasAudioTrack),
      });
      return ctx.untrusted(
        "threejs_devtools:",
        JSON.stringify(startPayload, null, 2),
      );
    }
    const rawBase64 = typeof raw.dataBase64 === "string" ? raw.dataBase64 : "";
    if (!rawBase64) {
      return {
        ...ctx.untrusted(
          "threejs_devtools:",
          JSON.stringify(
            sanitizeJsonValue({
              ok: false,
              error:
                typeof raw.error === "string"
                  ? raw.error
                  : "Recorder returned empty video payload",
            }),
            null,
            2,
          ),
        ),
        isError: true,
      };
    }
    if (rawBase64.length > MAX_RECORD_VIDEO_BASE64_LEN) {
      return ctx.failure(
        "EGO_INVALID_ARGUMENT",
        `recorded video base64 exceeds ${MAX_RECORD_VIDEO_BYTES} byte limit`,
      );
    }
    const webmBuf = Buffer.from(rawBase64, "base64");
    if (webmBuf.byteLength > MAX_RECORD_VIDEO_BYTES) {
      return ctx.failure(
        "EGO_INVALID_ARGUMENT",
        `recorded video exceeds ${MAX_RECORD_VIDEO_BYTES} byte limit`,
      );
    }
    await writeFileNoFollowAtomic(recordVideoOpts.webmPath, webmBuf);
    const pageMeta = sanitizeJsonValue({
      ok: true,
      recordMode: recordVideoOpts.recordMode,
      mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "video/webm",
      durationMs: typeof raw.durationMs === "number" ? raw.durationMs : null,
      hasAudioTrack: Boolean(raw.hasAudioTrack),
    }) as Record<string, unknown>;
    pageMeta.path = recordVideoOpts.webmPath;
    pageMeta.webmPath = recordVideoOpts.webmPath;
    pageMeta.bytes = webmBuf.byteLength;
    if (recordVideoOpts.remuxMp4 && recordVideoOpts.mp4Path) {
      const remuxRes = await remuxWebmToMp4(
        recordVideoOpts.webmPath,
        recordVideoOpts.mp4Path,
      );
      Object.assign(pageMeta, remuxRes);
    }
    return ctx.untrusted(
      "threejs_devtools:",
      JSON.stringify(pageMeta, null, 2),
    );
  }

  let payload: unknown;

  if (action === "inspect") {
    payload = enforceInspectBudget(evalRes.value);
  } else {
    payload = sanitizeJsonValue(evalRes.value);
  }

  const isErr = isPlainObject(payload) && payload.ok === false;
  return {
    ...ctx.untrusted("threejs_devtools:", JSON.stringify(payload, null, 2)),
    ...(isErr ? { isError: true } : {}),
  };
}
