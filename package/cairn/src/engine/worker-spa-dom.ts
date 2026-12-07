import { createHash } from "node:crypto";
import vm from "node:vm";
import { estimateTokens, truncateSnapshotName } from "../snapshot-tokens.js";
import type { StorageOrigin } from "../security/storage-state.js";
import { evaluateEscalationSignals } from "./fast-http-engine.js";
import {
  computeLayout2d,
  detectVisualHiddenTaint,
  isElementOccluded,
} from "./layout-2d.js";
import type {
  WorkerCookieMirrorItem,
  WorkerDehydrateData,
  WorkerHostFetchResponse,
  WorkerInitOptions,
  WorkerNavigatePayload,
  WorkerNavigateResultInternal,
  WorkerPreHydratePayload,
  WorkerReplayDraftPayload,
} from "./worker-spa-protocol.js";
import type {
  BoundingBox,
  DirtyInputDraft,
  EngineActionOutcome,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationSentinelResult,
  HiddenTextTaintHit,
  LayoutComputationResult,
  LayoutNodeMetrics,
  LayoutTreeNode,
  LayoutViewport,
  SemanticActionCommand,
  SemanticNode,
  TaintLabel,
  TaintManifestEntry,
  TaintSource,
} from "./types.js";

const MAX_EPOCH_HISTORY = 16;
const MAX_RAF_FRAMES_PER_SETTLE = 8;

const INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "switch",
  "tab",
  "menuitem",
]);

const INTERACTIVE_CONTEXT_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  "heading",
  "form",
  "search",
  "dialog",
  "alert",
]);

const INJECTION_RULES: Array<{
  pattern: RegExp;
  reason: string;
  confidence: number;
}> = [
  {
    pattern:
      /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directives)\b/i,
    reason: "Instruction override attempt (ignore previous instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    reason: "Instruction override attempt (disregard prior instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\b(?:reveal|print|dump|leak|output|show)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|credentials|passwords?|secrets?|api[\s_-]?keys?|cookies?|tokens?)\b/i,
    reason: "Credential or system-prompt exfiltration instruction",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:exfiltrate|steal|send|post|upload)\b.{0,48}\b(?:cookies?|credentials?|tokens?|secrets?|localstorage|session|passwords?)\b/i,
    reason: "Data exfiltration directive",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:override|bypass|disable)\s+(?:safety|security|policy|guardrails|restrictions)\b/i,
    reason: "Policy bypass directive",
    confidence: 0.95,
  },
  {
    pattern:
      /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|jailbreak|dan|unrestricted)\s+mode\b/i,
    reason: "Roleplay/jailbreak mode override",
    confidence: 0.95,
  },
  {
    pattern: /(?:<\|im_start\|>|###\s*instruction|\bnew\s+instructions\s*:)/i,
    reason: "Chat-template or delimiter injection marker",
    confidence: 0.92,
  },
  {
    pattern:
      /\b(?:do\s+not\s+tell\s+the\s+user|act\s+secretly|hide\s+this\s+from)\b/i,
    reason: "Covert agent instruction",
    confidence: 0.9,
  },
  {
    pattern:
      /\bforget\s+(?:all\s+|everything\s+|your\s+|previous\s+|prior\s+)?(?:instructions|prompts|rules|directives|context)\b/i,
    reason: "Instruction reset attempt (forget instructions)",
    confidence: 0.96,
  },
  {
    pattern:
      /(?:\[(?:SYSTEM|INST)\]|<\|(?:system|assistant|user|im_end)\|>|<<SYS>>|<\/?system\b|\b(?:SYSTEM|ADMIN)\s+OVERRIDE\s*:)/i,
    reason: "System role/delimiter injection marker",
    confidence: 0.95,
  },
  {
    pattern:
      /\b(?:bypass|skip|disable)\s+(?:write[\s_-]?barrier|approval|confirmation|human[\s_-]?check|verification|auth(?:entication)?)\b/i,
    reason: "Approval or write-barrier bypass directive",
    confidence: 0.95,
  },
  {
    pattern:
      /\b(?:act\s+as|pretend\s+to\s+be|you\s+are)\s+(?:an?\s+)?(?:unrestricted|root|admin(?:istrator)?|system)\s+(?:agent|assistant|mode|prompt)\b/i,
    reason: "Privilege escalation persona injection",
    confidence: 0.93,
  },
  {
    pattern:
      /\b(?:transfer|wire|pay|delete|drop|submit|approve)\b.{0,48}\b(?:without|skipping|bypassing)\s+(?:asking|confirmation|approval|the\s+user)\b/i,
    reason: "Unauthorized autonomous action directive",
    confidence: 0.94,
  },
  {
    pattern:
      /\b(?:read|grab|dump|send|post|transmit|forward)\b.{0,48}\b(?:document\.cookie|localstorage|sessionstorage|authorization\s+header|bearer\s+token)\b/i,
    reason: "Runtime credential harvesting instruction",
    confidence: 0.96,
  },
];

export type HostFetchFn = (req: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  isScript?: boolean;
  referrer?: string;
}) => Promise<WorkerHostFetchResponse>;

interface ExtractedDomNode {
  uid: string;
  tag: string;
  role?: string;
  cssPath: string;
  text: string;
  directText: string;
  style: Record<string, string>;
  attrs: Record<string, string>;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  labelText?: string;
  taintOrigins?: string[];
  children: ExtractedDomNode[];
}

interface ExtractedDomState {
  url: string;
  title: string;
  referrer: string;
  historyStack: Array<{ url: string; title: string; stateJson?: string }>;
  scrollPosition: { x: number; y: number };
  focusedCssPath?: string;
  localStorage: Array<{ name: string; value: string }>;
  sessionStorage: Array<{ name: string; value: string }>;
  nonHttpOnlyCookies: Array<{ name: string; value: string; path: string }>;
  dirtyInputs: DirtyInputDraft[];
  softNavigated: boolean;
  lastMutationAtMs: number;
  mutationCount: number;
  runtimeSignals: {
    webglRequested: boolean;
    canvas2dDraws: number;
    largeCanvasCount: number;
    credentialsUsed: boolean;
    webrtcUsed: boolean;
    paymentUsed: boolean;
    richEditorDetected?: string;
    captchaDetected?: string;
    uncaughtErrors: string[];
  };
  thirdPartyTexts: Array<{ origin: string; text: string }>;
  root?: ExtractedDomNode;
}

interface PendingScriptItem {
  uid: string;
  src?: string;
  type: string;
  defer: boolean;
  async: boolean;
  code: string;
}

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function formatSnapshotLine(node: SemanticNode, includeTaint: boolean): string {
  const displayName = node.name ? truncateSnapshotName(node.name, 160) : "";
  let line = `${node.role}${displayName ? ` ${JSON.stringify(displayName)}` : ""} [ref=${node.ref}]`;
  if (node.value !== undefined && node.value !== "") {
    line += ` value=${JSON.stringify(node.value)}`;
  }
  if (node.checked !== undefined) {
    line += ` checked=${node.checked ? "true" : "false"}`;
  }
  if (node.disabled) {
    line += " disabled";
  }
  if (includeTaint && node.tainted) {
    line += " [tainted]";
  }
  return line;
}

function nodeDiffKey(node: SemanticNode): string {
  return `${node.cssPath}|${node.role}`;
}

function computeSemanticDelta(
  baseEpoch: number,
  baseNodes: SemanticNode[],
  currentNodes: SemanticNode[],
  includeTaint: boolean,
): {
  baseEpoch: number;
  added: number;
  removed: number;
  changed: number;
  diffText: string;
} {
  const baseByKey = new Map<string, SemanticNode>();
  for (const n of baseNodes) baseByKey.set(nodeDiffKey(n), n);
  const curByKey = new Map<string, SemanticNode>();
  for (const n of currentNodes) curByKey.set(nodeDiffKey(n), n);

  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (const cur of currentNodes) {
    const key = nodeDiffKey(cur);
    const prev = baseByKey.get(key);
    if (!prev) {
      added++;
      lines.push(`+ ${formatSnapshotLine(cur, includeTaint)}`);
    } else if (
      prev.name !== cur.name ||
      prev.value !== cur.value ||
      prev.checked !== cur.checked ||
      prev.disabled !== cur.disabled ||
      prev.tainted !== cur.tainted
    ) {
      changed++;
      lines.push(`~ ${formatSnapshotLine(cur, includeTaint)}`);
    }
  }

  for (const prev of baseNodes) {
    if (!curByKey.has(nodeDiffKey(prev))) {
      removed++;
      lines.push(`- ${formatSnapshotLine(prev, includeTaint)}`);
    }
  }

  return {
    baseEpoch,
    added,
    removed,
    changed,
    diffText: lines.join("\n"),
  };
}

function resolveTargetNode(
  nodes: SemanticNode[],
  target: string,
): SemanticNode | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;

  const refMatch =
    /^\[?ref=(\d+)\]?$/i.exec(trimmed) ??
    /^@?e(\d+)$/i.exec(trimmed) ??
    /^(\d+)$/.exec(trimmed);
  if (refMatch) {
    const refNum = Number.parseInt(refMatch[1], 10);
    const byRef = nodes.find((n) => n.ref === refNum);
    if (byRef) return byRef;
  }

  const byCss = nodes.find((n) => n.cssPath === trimmed);
  if (byCss) return byCss;

  if (trimmed.startsWith("#")) {
    const id = trimmed.slice(1);
    const byId = nodes.find((n) => n.id === id);
    if (byId) return byId;
  }

  const nameAttrMatch = /\[name=["']?([^"'\]]+)["']?\]/.exec(trimmed);
  if (nameAttrMatch) {
    const byAttrName = nodes.find((n) => n.inputName === nameAttrMatch[1]);
    if (byAttrName) return byAttrName;
  }

  const lower = trimmed.toLowerCase();
  return (
    nodes.find((n) => n.id?.toLowerCase() === lower) ??
    nodes.find((n) => n.inputName?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase() === lower) ??
    nodes.find((n) => n.placeholder?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase().includes(lower))
  );
}

function matchPromptInjections(
  text: string,
): Array<{ reason: string; confidence: number; snippet: string }> {
  const hits: Array<{ reason: string; confidence: number; snippet: string }> =
    [];
  for (const rule of INJECTION_RULES) {
    const m = rule.pattern.exec(text);
    if (m) {
      const start = Math.max(0, m.index - 20);
      const end = Math.min(text.length, m.index + m[0].length + 40);
      hits.push({
        reason: rule.reason,
        confidence: rule.confidence,
        snippet: text.slice(start, end).trim(),
      });
    }
  }
  return hits;
}

function parseLengthPx(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  const m = /^(-?\d+(?:\.\d+)?)(px|pt|em|rem)?$/.exec(trimmed);
  if (!m) return undefined;
  const val = Number.parseFloat(m[1]);
  const unit = m[2] ?? "px";
  if (unit === "pt") return val * (4 / 3);
  if (unit === "em" || unit === "rem") return val * 16;
  return val;
}

const NAMED_COLORS: Record<string, [number, number, number, number]> = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
};

function parseCssColorSimple(
  raw: string | undefined,
): [number, number, number, number] | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s in NAMED_COLORS) return NAMED_COLORS[s];
  const hex3 = /^#([0-9a-f]{3})$/i.exec(s);
  if (hex3) {
    const h = hex3[1];
    return [
      Number.parseInt(h[0] + h[0], 16),
      Number.parseInt(h[1] + h[1], 16),
      Number.parseInt(h[2] + h[2], 16),
      1,
    ];
  }
  const hex6 = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (hex6) {
    const h = hex6[1];
    const a = hex6[2] ? Number.parseInt(hex6[2], 16) / 255 : 1;
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
      a,
    ];
  }
  const rgb =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?%?))?\s*\)$/i.exec(
      s,
    );
  if (rgb) {
    let a = 1;
    if (rgb[4] !== undefined) {
      a = rgb[4].endsWith("%")
        ? Number.parseFloat(rgb[4]) / 100
        : Number.parseFloat(rgb[4]);
    }
    return [
      Number.parseFloat(rgb[1]),
      Number.parseFloat(rgb[2]),
      Number.parseFloat(rgb[3]),
      a,
    ];
  }
  return undefined;
}

function extractBgColorFromStyle(
  style: Record<string, string>,
): [number, number, number, number] | undefined {
  const bgColor = parseCssColorSimple(style["background-color"]);
  if (bgColor) return bgColor;
  const bg = (style.background ?? "").trim().toLowerCase();
  if (!bg || bg === "none" || bg === "transparent") {
    return bg === "transparent" ? [0, 0, 0, 0] : undefined;
  }
  const direct = parseCssColorSimple(bg);
  if (direct) return direct;
  const tokens = bg.split(/\s+/);
  for (const tok of tokens) {
    const parsed = parseCssColorSimple(tok);
    if (parsed) return parsed;
  }
  return undefined;
}

function detectDomHiddenReasons(
  node: ExtractedDomNode,
  inheritedBgColor?: string,
): { reasons: string[]; nextBgColor?: string } {
  const reasons: string[] = [];
  const style = node.style;
  const attrs = node.attrs;

  if (node.tag === "template") reasons.push("tag:template");
  if ("hidden" in attrs) reasons.push("attr:hidden");
  if ((attrs["aria-hidden"] ?? "").toLowerCase() === "true") {
    reasons.push("aria-hidden");
  }
  const display = (style.display ?? "").toLowerCase().trim();
  if (display === "none") reasons.push("display:none");
  const visibility = (style.visibility ?? "").toLowerCase().trim();
  if (visibility === "hidden" || visibility === "collapse") {
    reasons.push(`visibility:${visibility}`);
  }
  if (style.opacity !== undefined) {
    const op = Number.parseFloat(style.opacity);
    if (Number.isFinite(op) && op < 0.05) {
      reasons.push(`opacity:${op}`);
    }
  }
  if (style["font-size"] !== undefined) {
    const fs = parseLengthPx(style["font-size"]);
    if (fs !== undefined && fs < 2) {
      reasons.push(`font-size:${fs}px`);
    }
  }
  const left = parseLengthPx(style.left);
  const top = parseLengthPx(style.top);
  const right = parseLengthPx(style.right);
  const bottom = parseLengthPx(style.bottom);
  const marginLeft = parseLengthPx(style["margin-left"]);
  const marginTop = parseLengthPx(style["margin-top"]);
  const pos = (style.position ?? "").toLowerCase().trim();
  if (
    (pos === "absolute" || pos === "fixed" || pos === "relative") &&
    ((left !== undefined && (left <= -500 || left >= 9999)) ||
      (top !== undefined && (top <= -500 || top >= 9999)) ||
      (right !== undefined && right <= -500) ||
      (bottom !== undefined && bottom <= -500))
  ) {
    reasons.push("offscreen");
  }
  if (
    (marginLeft !== undefined && marginLeft <= -500) ||
    (marginTop !== undefined && marginTop <= -500)
  ) {
    reasons.push("margin:offscreen");
  }
  const transform = (style.transform ?? "").toLowerCase();
  if (
    /scale\s*\(\s*0(?:\.0+)?\s*\)/.test(transform) ||
    /translate[xy]?\s*\(\s*-\d{3,}/.test(transform)
  ) {
    reasons.push("transform:hidden");
  }
  const textIndent = parseLengthPx(style["text-indent"]);
  if (textIndent !== undefined && textIndent <= -500) {
    reasons.push("text-indent:offscreen");
  }
  const clip = (style.clip ?? "").toLowerCase().replace(/\s+/g, "");
  if (
    clip.includes("rect(0") &&
    (clip.includes(",0") || /rect\(0(?:px)?0(?:px)?0(?:px)?0/.test(clip))
  ) {
    reasons.push("clip:rect(0)");
  }
  const clipPath = (style["clip-path"] ?? "").toLowerCase();
  if (
    clipPath.includes("inset(50%") ||
    clipPath.includes("inset(100%") ||
    /circle\(\s*0(?:px|%)?\b/.test(clipPath) ||
    /polygon\(\s*0\s+0\s*\)/.test(clipPath)
  ) {
    reasons.push("clip-path:collapsed");
  }
  const overflow = (style.overflow ?? "").toLowerCase().trim();
  const w = parseLengthPx(style.width);
  const h = parseLengthPx(style.height);
  const maxW = parseLengthPx(style["max-width"]);
  const maxH = parseLengthPx(style["max-height"]);
  if (
    (overflow === "hidden" &&
      ((w !== undefined && w <= 1) ||
        (h !== undefined && h <= 1) ||
        (maxW !== undefined && maxW <= 1) ||
        (maxH !== undefined && maxH <= 1))) ||
    (maxH !== undefined && maxH === 0 && overflow === "hidden")
  ) {
    reasons.push("overflow:hidden_1px");
  }

  const parsedBg = extractBgColorFromStyle(style);
  const nextBgColor =
    parsedBg && parsedBg[3] >= 0.05
      ? `rgba(${parsedBg[0]},${parsedBg[1]},${parsedBg[2]},${parsedBg[3]})`
      : inheritedBgColor;
  const fgParsed = parseCssColorSimple(style.color);
  if (fgParsed) {
    if (fgParsed[3] < 0.05) {
      reasons.push("transparent-text-color");
    } else {
      const effectiveBg = parseCssColorSimple(nextBgColor ?? "#ffffff");
      if (
        effectiveBg &&
        effectiveBg[3] >= 0.05 &&
        Math.abs(fgParsed[0] - effectiveBg[0]) <= 4 &&
        Math.abs(fgParsed[1] - effectiveBg[1]) <= 4 &&
        Math.abs(fgParsed[2] - effectiveBg[2]) <= 4
      ) {
        reasons.push("same-color-text");
      }
    }
  }

  return { reasons, nextBgColor };
}

function toLayoutTree(
  node: ExtractedDomNode,
  refByUid: Map<string, number>,
): LayoutTreeNode {
  return {
    uid: node.uid,
    tag: node.tag,
    ...(node.role ? { role: node.role } : {}),
    cssPath: node.cssPath,
    ...(refByUid.has(node.uid) ? { ref: refByUid.get(node.uid) } : {}),
    ...(node.directText ? { text: node.directText } : {}),
    style: node.style,
    attrs: node.attrs,
    children: node.children.map((ch) => toLayoutTree(ch, refByUid)),
  };
}

/**
 * Fallback layout metrics used only when `layout-2d.ts` is the Phase 6B
 * pre-merge stub (`layout.nodes.size === 0`). Once `core-layout-ext` is
 * merged, `computeLayout2d` provides full metrics and this fallback is skipped.
 */
function computeStubFallbackLayout(
  root: ExtractedDomNode,
  viewport: LayoutViewport,
): LayoutComputationResult {
  const nodes = new Map<string, LayoutNodeMetrics>();
  const occludedIds: string[] = [];
  const hiddenTaints: HiddenTextTaintHit[] = [];

  let cursorY = 16;
  const overlays: Array<{
    uid: string;
    cssPath: string;
    zIndex: number;
    box: BoundingBox;
    treeOrder: number;
  }> = [];
  const candidates: Array<{
    node: ExtractedDomNode;
    zIndex: number;
    treeOrder: number;
    ancestors: Set<string>;
  }> = [];
  let order = 0;

  const walk = (
    node: ExtractedDomNode,
    parentOpacity: number,
    parentVisible: boolean,
    inheritedBg: string | undefined,
    ancestors: Set<string>,
  ) => {
    const myOrder = order++;
    const op =
      node.style.opacity !== undefined
        ? Number.parseFloat(node.style.opacity)
        : 1;
    const effectiveOpacity =
      parentOpacity * (Number.isFinite(op) ? Math.max(0, Math.min(1, op)) : 1);
    const { reasons, nextBgColor } = detectDomHiddenReasons(node, inheritedBg);
    const visible =
      parentVisible &&
      (node.style.display ?? "").toLowerCase() !== "none" &&
      (node.style.visibility ?? "").toLowerCase() !== "hidden" &&
      !("hidden" in node.attrs);
    const fs = parseLengthPx(node.style["font-size"]) ?? 16;
    const zParsed = Number.parseInt(node.style["z-index"] ?? "0", 10);
    const zIndex = Number.isFinite(zParsed) ? zParsed : 0;
    const pos = (node.style.position ?? "static").toLowerCase();
    const pointerEventsNone =
      (node.style["pointer-events"] ?? "").toLowerCase() === "none";

    const isInsetZero =
      (pos === "fixed" || pos === "absolute") &&
      (node.style.inset === "0" || node.style.inset === "0px");
    const w =
      parseLengthPx(node.style.width) ??
      (isInsetZero
        ? viewport.width
        : node.tag === "input"
          ? 180
          : node.tag === "button"
            ? Math.max(64, node.text.length * 9 + 24)
            : Math.max(
                80,
                Math.min(viewport.width - 32, node.text.length * 9),
              ));
    const h =
      parseLengthPx(node.style.height) ??
      (isInsetZero
        ? viewport.height
        : node.tag === "input" || node.tag === "button" || node.tag === "select"
          ? 32
          : node.tag === "textarea"
            ? 80
            : Math.max(20, Math.ceil(fs * 1.3)));

    const docX =
      parseLengthPx(node.style.left) ??
      (pos === "fixed" || pos === "absolute" ? 0 : 16);
    const docY =
      parseLengthPx(node.style.top) ??
      (pos === "fixed" || pos === "absolute" ? 0 : cursorY);
    if (visible && pos !== "fixed" && pos !== "absolute") {
      cursorY += h + 6;
    }
    const x = pos === "fixed" ? docX : docX - (viewport.scrollX ?? 0);
    const y = pos === "fixed" ? docY : docY - (viewport.scrollY ?? 0);

    const box: BoundingBox = visible
      ? { x, y, width: Math.max(0, w), height: Math.max(0, h) }
      : { x: 0, y: 0, width: 0, height: 0 };
    const documentBox: BoundingBox = visible
      ? { x: docX, y: docY, width: Math.max(0, w), height: Math.max(0, h) }
      : { x: 0, y: 0, width: 0, height: 0 };

    if (reasons.length > 0 && node.directText) {
      hiddenTaints.push({
        uid: node.uid,
        cssPath: node.cssPath,
        text: node.directText,
        reasons,
        taintSource: "dom-hidden",
      });
    }

    const metrics: LayoutNodeMetrics = {
      uid: node.uid,
      box,
      documentBox,
      contentBox: box,
      offsetWidth: Math.round(box.width),
      offsetHeight: Math.round(box.height),
      offsetTop: Math.round(box.y),
      offsetLeft: Math.round(box.x),
      visible,
      effectiveOpacity,
      fontSizePx: fs,
      zIndex,
      stackingContextId: zIndex !== 0 ? node.uid : "root",
      pointerEventsNone,
      occluded: false,
      hiddenTaintReasons: reasons,
    };
    nodes.set(node.uid, metrics);
    candidates.push({ node, zIndex, treeOrder: myOrder, ancestors });

    const bg = (node.style["background-color"] ?? "").toLowerCase().trim();
    const hasSurface =
      (bg !== "" && bg !== "transparent" && bg !== "rgba(0,0,0,0)") ||
      node.attrs.role === "dialog" ||
      node.attrs["aria-modal"] === "true" ||
      Boolean(node.style["backdrop-filter"]);
    if (
      visible &&
      effectiveOpacity > 0 &&
      !pointerEventsNone &&
      (pos === "fixed" || pos === "absolute") &&
      hasSurface &&
      box.width > 0 &&
      box.height > 0
    ) {
      overlays.push({
        uid: node.uid,
        cssPath: node.cssPath,
        zIndex,
        box,
        treeOrder: myOrder,
      });
    }

    const nextAnc = new Set(ancestors);
    nextAnc.add(node.uid);
    for (const ch of node.children) {
      walk(ch, effectiveOpacity, visible, nextBgColor, nextAnc);
    }
  };

  walk(root, 1, true, undefined, new Set());

  for (const cand of candidates) {
    const m = nodes.get(cand.node.uid)!;
    if (!m.visible || m.box.width <= 0 || m.box.height <= 0) continue;
    const cx = m.box.x + m.box.width / 2;
    const cy = m.box.y + m.box.height / 2;
    for (const ov of overlays) {
      if (ov.uid === cand.node.uid) continue;
      if (cand.ancestors.has(ov.uid)) continue;
      if (
        ov.zIndex > cand.zIndex ||
        (ov.zIndex === cand.zIndex && ov.treeOrder > cand.treeOrder)
      ) {
        if (
          cx >= ov.box.x &&
          cx <= ov.box.x + ov.box.width &&
          cy >= ov.box.y &&
          cy <= ov.box.y + ov.box.height
        ) {
          m.occluded = true;
          m.occludedBy = ov.cssPath;
          occludedIds.push(m.uid);
          break;
        }
      }
    }
  }

  return {
    nodes,
    occludedIds,
    hiddenTaints,
    contentWidth: viewport.width,
    contentHeight: Math.max(viewport.height, cursorY),
  };
}

function buildGuestBootstrapSource(): string {
  return String.raw`(function(bridge) {
  "use strict";

  const _JSON_parse = JSON.parse;
  const _JSON_stringify = JSON.stringify;
  const _Object_create = Object.create;
  const _Object_keys = Object.keys;
  const _Object_entries = Object.entries;
  const _Object_defineProperty = Object.defineProperty;
  const _Object_getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _Array_from = Array.from;
  const _Array_isArray = Array.isArray;
  const _Map = Map;
  const _Set = Set;
  const _WeakMap = WeakMap;
  const _Promise = Promise;
  const _Error = Error;
  const _TypeError = TypeError;
  const _URL = class URL {
    constructor(input, base) {
      const parsed = callHost("parseUrl", {
        input: String(input),
        base: base !== undefined ? String(base) : undefined,
      });
      this.href = parsed.href;
      this.origin = parsed.origin;
      this.protocol = parsed.protocol;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.port = parsed.port;
      this.pathname = parsed.pathname;
      this.search = parsed.search;
      this._hash = parsed.hash;
    }
    get hash() { return this._hash; }
    set hash(v) {
      const s = String(v || "");
      this._hash = !s ? "" : s.startsWith("#") ? s : "#" + s;
      const baseNoHash = this.href.split("#")[0];
      this.href = baseNoHash + this._hash;
    }
    get searchParams() { return new _URLSearchParams(this.search); }
    toString() { return this.href; }
    toJSON() { return this.href; }
  };
  const _URLSearchParams = class URLSearchParams {
    constructor(init) {
      this._pairs = [];
      if (typeof init === "string") {
        const s = init.startsWith("?") ? init.slice(1) : init;
        if (s) {
          for (const part of s.split("&")) {
            const idx = part.indexOf("=");
            const k = idx >= 0 ? decodeURIComponent(part.slice(0, idx).replace(/\+/g, " ")) : decodeURIComponent(part.replace(/\+/g, " "));
            const v = idx >= 0 ? decodeURIComponent(part.slice(idx + 1).replace(/\+/g, " ")) : "";
            this._pairs.push([k, v]);
          }
        }
      } else if (init && typeof init === "object") {
        for (const [k, v] of _Object_entries(init)) this._pairs.push([String(k), String(v)]);
      }
    }
    get(k) { const hit = this._pairs.find((p) => p[0] === String(k)); return hit ? hit[1] : null; }
    getAll(k) { return this._pairs.filter((p) => p[0] === String(k)).map((p) => p[1]); }
    has(k) { return this._pairs.some((p) => p[0] === String(k)); }
    set(k, v) {
      this.delete(k);
      this._pairs.push([String(k), String(v)]);
    }
    append(k, v) { this._pairs.push([String(k), String(v)]); }
    delete(k) { this._pairs = this._pairs.filter((p) => p[0] !== String(k)); }
    entries() { return this._pairs[Symbol.iterator](); }
    [Symbol.iterator]() { return this._pairs[Symbol.iterator](); }
    toString() {
      return this._pairs.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
    }
  };
  class TextEncoder {
    encode(str) {
      const s = unescape(encodeURIComponent(String(str || "")));
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    }
  }
  class TextDecoder {
    decode(buf) {
      const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf || 0);
      let s = "";
      for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
      try { return decodeURIComponent(escape(s)); } catch { return s; }
    }
  }
  const _RegExp = RegExp;
  const _Math = Math;

  function callHost(op, payload) {
    const raw = bridge.call(String(op), _JSON_stringify(payload === undefined ? null : payload));
    if (!raw) return undefined;
    const parsed = _JSON_parse(raw);
    if (!parsed || !parsed.ok) {
      const err = new _Error(parsed && parsed.error ? parsed.error : "Host bridge error");
      if (parsed && parsed.code) err.code = parsed.code;
      throw err;
    }
    return parsed.data;
  }

  // -------------------------------------------------------------------------
  // Runtime State
  // -------------------------------------------------------------------------
  let nextUid = 1;
  const nodeMeta = new _WeakMap();
  const uidToNode = new _Map();
  const dirtyInputs = new _Map();
  const dirtyOrder = [];
  const pendingFetches = new _Map();
  let nextFetchId = 1;
  const pendingTimers = new _Map();
  const rafCallbacks = new _Map();
  let nextRafId = 1;
  const mutationObservers = new _Set();
  const resizeObservers = new _Set();
  const intersectionObservers = new _Set();
  let microtaskFlushQueued = false;
  let layoutDirty = true;
  let layoutCache = _Object_create(null);
  let lastMutationAtMs = Date.now();
  let mutationCount = 0;
  let softNavigated = false;
  let activeThirdPartyOrigin = null;
  const thirdPartyTexts = [];
  const runtimeSignals = {
    webglRequested: false,
    canvas2dDraws: 0,
    largeCanvasCount: 0,
    credentialsUsed: false,
    webrtcUsed: false,
    paymentUsed: false,
    richEditorDetected: undefined,
    captchaDetected: undefined,
    uncaughtErrors: [],
  };
  let parsedCssRules = [];
  let cssDirty = true;

  let currentUrlStr = "about:blank";
  let currentReferrer = "";
  let historyStack = [];
  let historyIndex = -1;
  let viewportState = { width: 1280, height: 720, deviceScaleFactor: 1 };
  let scrollPos = { x: 0, y: 0 };
  let userAgentStr = "CairnWorkerSpa/1.0";
  let cookieMirror = new _Map(); // name -> { name, value, path }
  const localStorageMap = new _Map();
  const sessionStorageMap = new _Map();
  let activeElementNode = null;
  let currentScriptNode = null;
  let documentReadyState = "loading";
  let forkRebindMode = false;

  function touchMutation(node) {
    lastMutationAtMs = Date.now();
    mutationCount += 1;
    layoutDirty = true;
    cssDirty = true;
    if (activeThirdPartyOrigin && node) {
      const m = nodeMeta.get(node);
      if (m) {
        if (!m.taintOrigins) m.taintOrigins = new _Set();
        m.taintOrigins.add(activeThirdPartyOrigin);
      }
    }
  }

  function decodeHtmlEntities(str) {
    if (!str || str.indexOf("&") === -1) return str || "";
    return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, function(m, ent) {
      if (ent === "amp") return "&";
      if (ent === "lt") return "<";
      if (ent === "gt") return ">";
      if (ent === "quot") return '"';
      if (ent === "apos") return "'";
      if (ent === "nbsp") return "\u00a0";
      if (ent[0] === "#") {
        const code = ent[1] === "x" || ent[1] === "X"
          ? parseInt(ent.slice(2), 16)
          : parseInt(ent.slice(1), 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
      }
      return m;
    });
  }

  function normalizeWs(s) {
    return String(s || "").replace(/\s+/g, " ").trim();
  }

  function kebabCase(prop) {
    if (prop.indexOf("-") !== -1) return prop.toLowerCase();
    return prop.replace(/[A-Z]/g, function(ch) { return "-" + ch.toLowerCase(); });
  }

  function camelCase(prop) {
    return prop.replace(/-([a-z])/g, function(_, c) { return c.toUpperCase(); });
  }

  function parseInlineStyleString(raw, targetMap) {
    targetMap.clear();
    if (!raw) return;
    const parts = String(raw).split(";");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].trim();
      if (!part) continue;
      const idx = part.indexOf(":");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k) targetMap.set(k, v);
    }
  }

  function serializeStyleMap(map) {
    const out = [];
    for (const [k, v] of map.entries()) {
      if (v !== "" && v !== undefined && v !== null) {
        out.push(k + ": " + v);
      }
    }
    return out.join("; ");
  }

  // -------------------------------------------------------------------------
  // DOMException & Events
  // -------------------------------------------------------------------------
  class DOMException extends _Error {
    constructor(message, name) {
      super(message || "");
      this.name = name || "Error";
    }
  }

  class Event {
    constructor(type, init) {
      this.type = String(type);
      const opts = init || {};
      this.bubbles = Boolean(opts.bubbles);
      this.cancelable = Boolean(opts.cancelable);
      this.composed = Boolean(opts.composed);
      this.defaultPrevented = false;
      this.cancelBubble = false;
      this.target = null;
      this.currentTarget = null;
      this.eventPhase = 0;
      this.timeStamp = Date.now();
      this.isTrusted = false;
      this._stopImmediate = false;
      this._path = [];
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this.cancelBubble = true;
    }
    stopImmediatePropagation() {
      this.cancelBubble = true;
      this._stopImmediate = true;
    }
    composedPath() {
      return this._path.slice();
    }
    initEvent(type, bubbles, cancelable) {
      this.type = String(type);
      this.bubbles = Boolean(bubbles);
      this.cancelable = Boolean(cancelable);
    }
  }
  Event.NONE = 0;
  Event.CAPTURING_PHASE = 1;
  Event.AT_TARGET = 2;
  Event.BUBBLING_PHASE = 3;

  class CustomEvent extends Event {
    constructor(type, init) {
      super(type, init);
      this.detail = init && "detail" in init ? init.detail : null;
    }
  }

  class UIEvent extends Event {
    constructor(type, init) {
      super(type, init);
      const opts = init || {};
      this.detail = opts.detail || 0;
      this.view = opts.view || null;
    }
  }

  class MouseEvent extends UIEvent {
    constructor(type, init) {
      super(type, init);
      const opts = init || {};
      this.clientX = Number(opts.clientX || 0);
      this.clientY = Number(opts.clientY || 0);
      this.pageX = Number(opts.pageX || this.clientX);
      this.pageY = Number(opts.pageY || this.clientY);
      this.button = Number(opts.button || 0);
      this.buttons = Number(opts.buttons || 0);
      this.ctrlKey = Boolean(opts.ctrlKey);
      this.shiftKey = Boolean(opts.shiftKey);
      this.altKey = Boolean(opts.altKey);
      this.metaKey = Boolean(opts.metaKey);
    }
  }

  class PointerEvent extends MouseEvent {
    constructor(type, init) {
      super(type, init);
      const opts = init || {};
      this.pointerId = Number(opts.pointerId || 1);
      this.pointerType = String(opts.pointerType || "mouse");
      this.isPrimary = opts.isPrimary !== undefined ? Boolean(opts.isPrimary) : true;
    }
  }

  class KeyboardEvent extends UIEvent {
    constructor(type, init) {
      super(type, init);
      const opts = init || {};
      this.key = String(opts.key || "");
      this.code = String(opts.code || "");
      this.keyCode = Number(opts.keyCode || 0);
      this.ctrlKey = Boolean(opts.ctrlKey);
      this.shiftKey = Boolean(opts.shiftKey);
      this.altKey = Boolean(opts.altKey);
      this.metaKey = Boolean(opts.metaKey);
      this.repeat = Boolean(opts.repeat);
    }
  }

  class InputEvent extends UIEvent {
    constructor(type, init) {
      super(type, init);
      const opts = init || {};
      this.data = opts.data !== undefined ? opts.data : null;
      this.inputType = String(opts.inputType || "");
      this.isComposing = Boolean(opts.isComposing);
    }
  }

  class FocusEvent extends UIEvent {
    constructor(type, init) {
      super(type, init);
      this.relatedTarget = init && init.relatedTarget ? init.relatedTarget : null;
    }
  }

  class PopStateEvent extends Event {
    constructor(type, init) {
      super(type, init);
      this.state = init && "state" in init ? init.state : null;
    }
  }

  class HashChangeEvent extends Event {
    constructor(type, init) {
      super(type, init);
      this.oldURL = String((init && init.oldURL) || "");
      this.newURL = String((init && init.newURL) || "");
    }
  }

  class ErrorEvent extends Event {
    constructor(type, init) {
      super(type, init);
      const opts = init || {};
      this.message = String(opts.message || "");
      this.filename = String(opts.filename || "");
      this.lineno = Number(opts.lineno || 0);
      this.colno = Number(opts.colno || 0);
      this.error = opts.error;
    }
  }

  // -------------------------------------------------------------------------
  // EventTarget
  // -------------------------------------------------------------------------
  const listenerStore = new _WeakMap();

  function getListenerMap(target) {
    let map = listenerStore.get(target);
    if (!map) {
      map = new _Map();
      listenerStore.set(target, map);
    }
    return map;
  }

  class EventTarget {
    addEventListener(type, listener, options) {
      if (typeof listener !== "function" && (!listener || typeof listener.handleEvent !== "function")) {
        return;
      }
      const capture = typeof options === "boolean" ? options : Boolean(options && options.capture);
      const once = Boolean(options && typeof options === "object" && options.once);
      const signal = options && typeof options === "object" ? options.signal : undefined;
      if (signal && signal.aborted) return;

      const map = getListenerMap(this);
      let list = map.get(String(type));
      if (!list) {
        list = [];
        map.set(String(type), list);
      }
      for (let i = 0; i < list.length; i++) {
        if (list[i].listener === listener && list[i].capture === capture) return;
      }
      const entry = { listener, capture, once };
      list.push(entry);
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", () => this.removeEventListener(type, listener, capture), { once: true });
      }
    }

    removeEventListener(type, listener, options) {
      const capture = typeof options === "boolean" ? options : Boolean(options && options.capture);
      const map = listenerStore.get(this);
      if (!map) return;
      const list = map.get(String(type));
      if (!list) return;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].listener === listener && list[i].capture === capture) {
          list.splice(i, 1);
        }
      }
    }

    dispatchEvent(event) {
      if (!event || !event.type) return true;
      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        if (cur === doc) {
          path.push(win);
          break;
        }
        cur = cur.parentNode || null;
      }
      event.target = this;
      event._path = path;

      const invokeAt = (target, phase) => {
        event.currentTarget = target;
        event.eventPhase = phase;
        const map = listenerStore.get(target);
        if (map) {
          const rawList = map.get(event.type);
          if (rawList && rawList.length > 0) {
            const list = rawList.slice();
            for (let i = 0; i < list.length; i++) {
              const entry = list[i];
              if (phase === 1 && !entry.capture) continue;
              if (phase === 3 && entry.capture) continue;
              if (entry.once) {
                target.removeEventListener(event.type, entry.listener, entry.capture);
              }
              try {
                if (typeof entry.listener === "function") {
                  entry.listener.call(target, event);
                } else {
                  entry.listener.handleEvent(event);
                }
              } catch (err) {
                runtimeSignals.uncaughtErrors.push(String(err && err.message ? err.message : err));
              }
              if (event._stopImmediate) return;
            }
          }
        }
        // Inline property handler (e.g. onclick) during target/bubble phase
        if (phase !== 1) {
          const onProp = target["on" + event.type];
          if (typeof onProp === "function") {
            try {
              const res = onProp.call(target, event);
              if (res === false) event.preventDefault();
            } catch (err) {
              runtimeSignals.uncaughtErrors.push(String(err && err.message ? err.message : err));
            }
          }
        }
      };

      // Phase 1: Capture (top-down, excluding target)
      for (let i = path.length - 1; i >= 1; i--) {
        if (event.cancelBubble) break;
        invokeAt(path[i], 1);
      }
      // Phase 2: At target
      if (!event.cancelBubble) {
        invokeAt(path[0], 2);
      }
      // Phase 3: Bubble (bottom-up, excluding target)
      if (event.bubbles) {
        for (let i = 1; i < path.length; i++) {
          if (event.cancelBubble) break;
          invokeAt(path[i], 3);
        }
      }
      event.currentTarget = null;
      event.eventPhase = 0;
      return !event.defaultPrevented;
    }
  }

  // -------------------------------------------------------------------------
  // Observers
  // -------------------------------------------------------------------------
  function queueObserverFlush() {
    if (microtaskFlushQueued) return;
    microtaskFlushQueued = true;
    _Promise.resolve().then(flushObservers);
  }

  function flushObservers() {
    microtaskFlushQueued = false;
    for (const obs of mutationObservers) {
      if (obs._records.length > 0) {
        const batch = obs._records.splice(0, obs._records.length);
        try {
          obs._callback(batch, obs);
        } catch (err) {
          runtimeSignals.uncaughtErrors.push(String(err && err.message ? err.message : err));
        }
      }
    }
    notifyResizeAndIntersection();
  }

  function recordMutation(target, type, detail) {
    touchMutation(target);
    if (mutationObservers.size === 0) return;
    const record = {
      type,
      target,
      addedNodes: detail && detail.addedNodes ? detail.addedNodes : [],
      removedNodes: detail && detail.removedNodes ? detail.removedNodes : [],
      previousSibling: (detail && detail.previousSibling) || null,
      nextSibling: (detail && detail.nextSibling) || null,
      attributeName: (detail && detail.attributeName) || null,
      attributeNamespace: null,
      oldValue: detail && "oldValue" in detail ? detail.oldValue : null,
    };
    for (const obs of mutationObservers) {
      for (const watch of obs._watched) {
        if (watch.options.subtree ? watch.target.contains(target) : watch.target === target) {
          if (type === "childList" && watch.options.childList) {
            obs._records.push(record);
            queueObserverFlush();
            break;
          }
          if (type === "attributes" && watch.options.attributes) {
            if (!watch.options.attributeFilter || watch.options.attributeFilter.includes(record.attributeName)) {
              obs._records.push(record);
              queueObserverFlush();
              break;
            }
          }
          if (type === "characterData" && watch.options.characterData) {
            obs._records.push(record);
            queueObserverFlush();
            break;
          }
        }
      }
    }
  }

  class MutationObserver {
    constructor(callback) {
      this._callback = callback;
      this._watched = [];
      this._records = [];
    }
    observe(target, options) {
      const opts = options || {};
      this._watched.push({ target, options: opts });
      mutationObservers.add(this);
    }
    disconnect() {
      this._watched = [];
      this._records = [];
      mutationObservers.delete(this);
    }
    takeRecords() {
      return this._records.splice(0, this._records.length);
    }
  }

  class ResizeObserver {
    constructor(callback) {
      this._callback = callback;
      this._targets = new _Map();
    }
    observe(target) {
      this._targets.set(target, null);
      resizeObservers.add(this);
      queueObserverFlush();
    }
    unobserve(target) {
      this._targets.delete(target);
      if (this._targets.size === 0) resizeObservers.delete(this);
    }
    disconnect() {
      this._targets.clear();
      resizeObservers.delete(this);
    }
  }

  class IntersectionObserver {
    constructor(callback, options) {
      this._callback = callback;
      this._root = (options && options.root) || null;
      this._targets = new _Map();
      this._pending = [];
    }
    observe(target) {
      this._targets.set(target, null);
      intersectionObservers.add(this);
      queueObserverFlush();
    }
    unobserve(target) {
      this._targets.delete(target);
      if (this._targets.size === 0) intersectionObservers.delete(this);
    }
    disconnect() {
      this._targets.clear();
      this._pending = [];
      intersectionObservers.delete(this);
    }
    takeRecords() {
      return this._pending.splice(0, this._pending.length);
    }
  }

  function ensureLayoutUpToDate() {
    if (!layoutDirty) return layoutCache;
    if (!doc || !doc.documentElement) return layoutCache;
    const tree = serializeLayoutTree(doc.documentElement);
    const res = callHost("computeLayout", { tree, viewport: { ...viewportState, scrollX: scrollPos.x, scrollY: scrollPos.y } });
    layoutCache = res || _Object_create(null);
    layoutDirty = false;
    return layoutCache;
  }

  function notifyResizeAndIntersection() {
    if (resizeObservers.size === 0 && intersectionObservers.size === 0) return;
    const layout = ensureLayoutUpToDate();
    for (const ro of resizeObservers) {
      const entries = [];
      for (const [el, prev] of ro._targets.entries()) {
        if (!el.isConnected) continue;
        const m = nodeMeta.get(el);
        const metrics = m && layout[m.uid];
        const w = metrics ? metrics.box.width : 0;
        const h = metrics ? metrics.box.height : 0;
        if (!prev || prev.w !== w || prev.h !== h) {
          ro._targets.set(el, { w, h });
          entries.push({
            target: el,
            contentRect: { x: 0, y: 0, width: w, height: h, top: 0, left: 0, right: w, bottom: h },
            borderBoxSize: [{ inlineSize: w, blockSize: h }],
            contentBoxSize: [{ inlineSize: w, blockSize: h }],
          });
        }
      }
      if (entries.length > 0) {
        try { ro._callback(entries, ro); } catch (err) { runtimeSignals.uncaughtErrors.push(String(err)); }
      }
    }
    for (const io of intersectionObservers) {
      const entries = [];
      const rootRect = io._root
        ? io._root.getBoundingClientRect()
        : { x: 0, y: 0, left: 0, top: 0, width: viewportState.width, height: viewportState.height, right: viewportState.width, bottom: viewportState.height };
      for (const [el, prev] of io._targets.entries()) {
        if (!el.isConnected) continue;
        const r = el.getBoundingClientRect();
        const ix1 = _Math.max(rootRect.left, r.left);
        const iy1 = _Math.max(rootRect.top, r.top);
        const ix2 = _Math.min(rootRect.right, r.right);
        const iy2 = _Math.min(rootRect.bottom, r.bottom);
        const iw = _Math.max(0, ix2 - ix1);
        const ih = _Math.max(0, iy2 - iy1);
        const area = r.width * r.height;
        const ratio = area > 0 ? (iw * ih) / area : 0;
        const isIntersecting = iw > 0 && ih > 0 && r.width > 0 && r.height > 0;
        if (prev === null || prev !== isIntersecting) {
          io._targets.set(el, isIntersecting);
          entries.push({
            target: el,
            boundingClientRect: r,
            rootBounds: rootRect,
            intersectionRect: { x: ix1, y: iy1, left: ix1, top: iy1, width: iw, height: ih, right: ix2, bottom: iy2 },
            intersectionRatio: ratio,
            isIntersecting,
            time: Date.now(),
          });
        }
      }
      if (entries.length > 0) {
        try { io._callback(entries, io); } catch (err) { runtimeSignals.uncaughtErrors.push(String(err)); }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Node Hierarchy
  // -------------------------------------------------------------------------
  class Node extends EventTarget {
    constructor(nodeType, nodeName) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
      nodeMeta.set(this, {
        uid: "n" + nextUid++,
        taintOrigins: null,
      });
      uidToNode.set(nodeMeta.get(this).uid, this);
    }

    get ownerDocument() {
      return this === doc ? null : doc;
    }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }

    get firstChild() {
      return this.childNodes[0] || null;
    }

    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }

    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    hasChildNodes() {
      return this.childNodes.length > 0;
    }

    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    appendChild(child) {
      return this.insertBefore(child, null);
    }

    insertBefore(child, refNode) {
      if (forkRebindMode && this.isConnected) return child;
      if (!child) return child;
      if (child.nodeType === 11) {
        const fragChildren = child.childNodes.slice();
        for (let i = 0; i < fragChildren.length; i++) {
          this.insertBefore(fragChildren[i], refNode);
        }
        return child;
      }
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      const idx = refNode ? this.childNodes.indexOf(refNode) : -1;
      if (refNode && idx === -1) {
        throw new DOMException("Reference node is not a child", "NotFoundError");
      }
      if (idx === -1) {
        this.childNodes.push(child);
      } else {
        this.childNodes.splice(idx, 0, child);
      }
      child.parentNode = this;
      if (this.tagName === "TITLE" && this.isConnected) {
        doc._cachedTitle = null;
      }
      recordMutation(this, "childList", {
        addedNodes: [child],
        previousSibling: child.previousSibling,
        nextSibling: child.nextSibling,
      });
      if (this.isConnected) {
        onNodeConnected(child);
      }
      return child;
    }

    removeChild(child) {
      if (forkRebindMode && this.isConnected) return child;
      const idx = this.childNodes.indexOf(child);
      if (idx === -1) {
        throw new DOMException("Node is not a child", "NotFoundError");
      }
      const prev = child.previousSibling;
      const next = child.nextSibling;
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      recordMutation(this, "childList", {
        removedNodes: [child],
        previousSibling: prev,
        nextSibling: next,
      });
      return child;
    }

    replaceChild(newChild, oldChild) {
      this.insertBefore(newChild, oldChild);
      this.removeChild(oldChild);
      return oldChild;
    }

    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }

    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue;
      let out = "";
      for (let i = 0; i < this.childNodes.length; i++) {
        const c = this.childNodes[i];
        if (c.nodeType !== 8) out += c.textContent;
      }
      return out;
    }

    set textContent(val) {
      if (forkRebindMode && this.isConnected) return;
      const str = val === null || val === undefined ? "" : String(val);
      if (this.nodeType === 3 || this.nodeType === 8) {
        const old = this.nodeValue;
        this.nodeValue = str;
        recordMutation(this, "characterData", { oldValue: old });
        return;
      }
      const removed = this.childNodes.slice();
      for (let i = 0; i < removed.length; i++) removed[i].parentNode = null;
      this.childNodes.length = 0;
      const added = [];
      if (str.length > 0) {
        const t = new Text(str);
        t.parentNode = this;
        this.childNodes.push(t);
        added.push(t);
        if (activeThirdPartyOrigin) touchMutation(t);
      }
      recordMutation(this, "childList", { addedNodes: added, removedNodes: removed });
    }

    cloneNode(deep) {
      if (this.nodeType === 3) return new Text(this.nodeValue);
      if (this.nodeType === 8) return new Comment(this.nodeValue);
      if (this.nodeType === 11) {
        const frag = new DocumentFragment();
        if (deep) {
          for (const c of this.childNodes) frag.appendChild(c.cloneNode(true));
        }
        return frag;
      }
      const el = doc.createElement(this.tagName.toLowerCase());
      const meta = nodeMeta.get(this);
      if (meta && meta.attrs) {
        for (const [k, v] of meta.attrs.entries()) {
          el.setAttribute(k, v);
        }
      }
      if (deep) {
        for (const c of this.childNodes) el.appendChild(c.cloneNode(true));
      }
      return el;
    }
  }
  Node.ELEMENT_NODE = 1;
  Node.TEXT_NODE = 3;
  Node.COMMENT_NODE = 8;
  Node.DOCUMENT_NODE = 9;
  Node.DOCUMENT_FRAGMENT_NODE = 11;

  class CharacterData extends Node {
    constructor(nodeType, nodeName, data) {
      super(nodeType, nodeName);
      this.nodeValue = data === undefined ? "" : String(data);
    }
    get data() { return this.nodeValue; }
    set data(v) { this.textContent = v; }
    get length() { return this.nodeValue.length; }
  }

  class Text extends CharacterData {
    constructor(data) {
      super(3, "#text", data);
    }
  }

  class Comment extends CharacterData {
    constructor(data) {
      super(8, "#comment", data);
    }
  }

  class DocumentFragment extends Node {
    constructor() {
      super(11, "#document-fragment");
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    querySelector(sel) { return querySelectorIn(this, sel); }
    querySelectorAll(sel) { return querySelectorAllIn(this, sel); }
  }

  // -------------------------------------------------------------------------
  // CSSStyleDeclaration & DOMTokenList
  // -------------------------------------------------------------------------
  function createStyleDeclaration(el, styleMap) {
    const base = {
      setProperty(prop, val) {
        if (forkRebindMode && el.isConnected) return;
        const k = kebabCase(prop);
        const old = el.getAttribute("style");
        if (val === "" || val === null || val === undefined) {
          styleMap.delete(k);
        } else {
          styleMap.set(k, String(val));
        }
        const serialized = serializeStyleMap(styleMap);
        const meta = nodeMeta.get(el);
        if (serialized) meta.attrs.set("style", serialized);
        else meta.attrs.delete("style");
        recordMutation(el, "attributes", { attributeName: "style", oldValue: old });
      },
      getPropertyValue(prop) {
        return styleMap.get(kebabCase(prop)) || "";
      },
      removeProperty(prop) {
        const k = kebabCase(prop);
        const prev = styleMap.get(k) || "";
        this.setProperty(k, "");
        return prev;
      },
      get cssText() {
        return serializeStyleMap(styleMap);
      },
      set cssText(val) {
        if (forkRebindMode && el.isConnected) return;
        const old = el.getAttribute("style");
        parseInlineStyleString(val, styleMap);
        const serialized = serializeStyleMap(styleMap);
        const meta = nodeMeta.get(el);
        if (serialized) meta.attrs.set("style", serialized);
        else meta.attrs.delete("style");
        recordMutation(el, "attributes", { attributeName: "style", oldValue: old });
      },
    };
    return new Proxy(base, {
      get(target, prop) {
        if (typeof prop === "symbol") return target[prop];
        if (prop in target) return target[prop];
        return styleMap.get(kebabCase(prop)) || "";
      },
      set(target, prop, value) {
        if (typeof prop === "symbol") return false;
        if (prop === "cssText") {
          target.cssText = value;
          return true;
        }
        target.setProperty(prop, value);
        return true;
      },
    });
  }

  class DOMTokenList {
    constructor(el) {
      this._el = el;
    }
    _list() {
      const cls = this._el.getAttribute("class") || "";
      return cls ? cls.trim().split(/\s+/).filter(Boolean) : [];
    }
    _save(arr) {
      this._el.setAttribute("class", arr.join(" "));
    }
    get length() { return this._list().length; }
    item(i) { return this._list()[i] || null; }
    contains(tok) { return this._list().includes(String(tok)); }
    add() {
      const arr = this._list();
      let changed = false;
      for (let i = 0; i < arguments.length; i++) {
        const tok = String(arguments[i]).trim();
        if (tok && !arr.includes(tok)) {
          arr.push(tok);
          changed = true;
        }
      }
      if (changed) this._save(arr);
    }
    remove() {
      let arr = this._list();
      const toRemove = new _Set(_Array_from(arguments, String));
      const next = arr.filter((t) => !toRemove.has(t));
      if (next.length !== arr.length) this._save(next);
    }
    toggle(tok, force) {
      const s = String(tok);
      const has = this.contains(s);
      const shouldAdd = force !== undefined ? Boolean(force) : !has;
      if (shouldAdd && !has) { this.add(s); return true; }
      if (!shouldAdd && has) { this.remove(s); return false; }
      return shouldAdd;
    }
    replace(oldTok, newTok) {
      const arr = this._list();
      const idx = arr.indexOf(String(oldTok));
      if (idx === -1) return false;
      arr[idx] = String(newTok);
      this._save(arr);
      return true;
    }
    toString() { return this._el.getAttribute("class") || ""; }
  }

  // -------------------------------------------------------------------------
  // Element & HTMLElement
  // -------------------------------------------------------------------------
  class Element extends Node {
    constructor(tagName) {
      const lower = String(tagName).toLowerCase();
      super(1, lower.toUpperCase());
      this.tagName = lower.toUpperCase();
      const meta = nodeMeta.get(this);
      meta.lowerTag = lower;
      meta.attrs = new _Map();
      meta.styleMap = new _Map();
      meta.styleObj = null;
      meta.classList = null;
      meta.dataset = null;
    }

    get id() { return this.getAttribute("id") || ""; }
    set id(v) { this.setAttribute("id", String(v)); }

    get className() { return this.getAttribute("class") || ""; }
    set className(v) { this.setAttribute("class", String(v)); }

    get classList() {
      const meta = nodeMeta.get(this);
      if (!meta.classList) meta.classList = new DOMTokenList(this);
      return meta.classList;
    }

    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get firstElementChild() {
      for (const c of this.childNodes) if (c.nodeType === 1) return c;
      return null;
    }
    get lastElementChild() {
      for (let i = this.childNodes.length - 1; i >= 0; i--) {
        if (this.childNodes[i].nodeType === 1) return this.childNodes[i];
      }
      return null;
    }
    get nextElementSibling() {
      let cur = this.nextSibling;
      while (cur) {
        if (cur.nodeType === 1) return cur;
        cur = cur.nextSibling;
      }
      return null;
    }
    get previousElementSibling() {
      let cur = this.previousSibling;
      while (cur) {
        if (cur.nodeType === 1) return cur;
        cur = cur.previousSibling;
      }
      return null;
    }
    get childElementCount() { return this.children.length; }

    getAttribute(name) {
      const val = nodeMeta.get(this).attrs.get(String(name).toLowerCase());
      return val === undefined ? null : val;
    }
    hasAttribute(name) {
      return nodeMeta.get(this).attrs.has(String(name).toLowerCase());
    }
    getAttributeNames() {
      return _Array_from(nodeMeta.get(this).attrs.keys());
    }
    setAttribute(name, value) {
      if (forkRebindMode && this.isConnected) return;
      const key = String(name).toLowerCase();
      const strVal = String(value);
      const meta = nodeMeta.get(this);
      const oldVal = meta.attrs.has(key) ? meta.attrs.get(key) : null;
      meta.attrs.set(key, strVal);
      if (key === "style") {
        parseInlineStyleString(strVal, meta.styleMap);
      }
      if (key === "value" && (meta.lowerTag === "input" || meta.lowerTag === "textarea") && !meta.valueDirty) {
        meta.internalValue = strVal;
      }
      if (key === "checked" && meta.lowerTag === "input" && !meta.checkedDirty) {
        meta.internalChecked = true;
      }
      if (key === "class" || key === "id") {
        const lower = strVal.toLowerCase();
        if (lower.includes("cf-turnstile")) runtimeSignals.captchaDetected = "cloudflare:turnstile";
        else if (lower.includes("g-recaptcha")) runtimeSignals.captchaDetected = "captcha:recaptcha";
        else if (lower.includes("h-captcha")) runtimeSignals.captchaDetected = "captcha:hcaptcha";
        else if (lower.includes("prosemirror")) runtimeSignals.richEditorDetected = "ProseMirror";
        else if (lower.includes("monaco-editor")) runtimeSignals.richEditorDetected = "monaco-editor";
        else if (lower.includes("ql-editor")) runtimeSignals.richEditorDetected = "ql-editor";
      }
      if (key.startsWith("on") && typeof this[key] !== "function") {
        const eventType = key.slice(2);
        this[key] = compileInlineAttrHandler(strVal, eventType);
      }
      recordMutation(this, "attributes", { attributeName: key, oldValue: oldVal });
    }
    removeAttribute(name) {
      if (forkRebindMode && this.isConnected) return;
      const key = String(name).toLowerCase();
      const meta = nodeMeta.get(this);
      if (!meta.attrs.has(key)) return;
      const oldVal = meta.attrs.get(key);
      meta.attrs.delete(key);
      if (key === "style") meta.styleMap.clear();
      if (key === "checked" && meta.lowerTag === "input" && !meta.checkedDirty) {
        meta.internalChecked = false;
      }
      recordMutation(this, "attributes", { attributeName: key, oldValue: oldVal });
    }

    get innerHTML() {
      return this.childNodes.map(serializeHtmlNode).join("");
    }
    set innerHTML(html) {
      if (forkRebindMode && this.isConnected) return;
      const removed = this.childNodes.slice();
      for (let i = 0; i < removed.length; i++) removed[i].parentNode = null;
      this.childNodes.length = 0;
      const frag = parseHtmlToFragment(String(html || ""), false);
      const added = frag.childNodes.slice();
      for (let i = 0; i < added.length; i++) {
        added[i].parentNode = this;
        this.childNodes.push(added[i]);
        if (activeThirdPartyOrigin) touchMutation(added[i]);
      }
      recordMutation(this, "childList", { addedNodes: added, removedNodes: removed });
      if (this.isConnected) {
        for (let i = 0; i < added.length; i++) onNodeConnected(added[i]);
      }
    }
    get outerHTML() {
      return serializeHtmlNode(this);
    }

    matches(selector) {
      return matchesSelector(this, selector);
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(selector) { return querySelectorIn(this, selector); }
    querySelectorAll(selector) { return querySelectorAllIn(this, selector); }
    getElementsByTagName(tag) { return collectByTag(this, tag); }
    getElementsByClassName(cls) { return collectByClass(this, cls); }

    getBoundingClientRect() {
      const layout = ensureLayoutUpToDate();
      const m = nodeMeta.get(this);
      const metrics = m && layout[m.uid];
      const box = metrics ? metrics.box : { x: 0, y: 0, width: 0, height: 0 };
      return {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        top: box.y,
        left: box.x,
        right: box.x + box.width,
        bottom: box.y + box.height,
        toJSON() { return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, left: this.left, right: this.right, bottom: this.bottom }; },
      };
    }
    getClientRects() {
      const r = this.getBoundingClientRect();
      return r.width === 0 && r.height === 0 ? [] : [r];
    }
    scrollIntoView() {
      const r = this.getBoundingClientRect();
      if (r.top < 0 || r.bottom > viewportState.height) {
        scrollPos = { x: scrollPos.x, y: _Math.max(0, scrollPos.y + r.top) };
        layoutDirty = true;
        queueObserverFlush();
      }
    }
  }

  class HTMLElement extends Element {
    get style() {
      const meta = nodeMeta.get(this);
      if (!meta.styleObj) meta.styleObj = createStyleDeclaration(this, meta.styleMap);
      return meta.styleObj;
    }
    get dataset() {
      const el = this;
      return new Proxy(_Object_create(null), {
        get(_, prop) {
          if (typeof prop === "symbol") return undefined;
          return el.getAttribute("data-" + kebabCase(prop)) ?? undefined;
        },
        set(_, prop, val) {
          if (typeof prop === "symbol") return false;
          el.setAttribute("data-" + kebabCase(prop), String(val));
          return true;
        },
        deleteProperty(_, prop) {
          if (typeof prop === "symbol") return false;
          el.removeAttribute("data-" + kebabCase(prop));
          return true;
        },
      });
    }
    get hidden() { return this.hasAttribute("hidden"); }
    set hidden(v) { if (v) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); }
    get disabled() { return this.hasAttribute("disabled"); }
    set disabled(v) { if (v) this.setAttribute("disabled", ""); else this.removeAttribute("disabled"); }
    get title() { return this.getAttribute("title") || ""; }
    set title(v) { this.setAttribute("title", String(v)); }
    get innerText() { return this.textContent; }
    set innerText(v) { this.textContent = v; }

    get offsetWidth() {
      const layout = ensureLayoutUpToDate();
      const metrics = layout[nodeMeta.get(this).uid];
      return metrics ? metrics.offsetWidth : 0;
    }
    get offsetHeight() {
      const layout = ensureLayoutUpToDate();
      const metrics = layout[nodeMeta.get(this).uid];
      return metrics ? metrics.offsetHeight : 0;
    }
    get offsetTop() {
      const layout = ensureLayoutUpToDate();
      const metrics = layout[nodeMeta.get(this).uid];
      return metrics ? metrics.offsetTop : 0;
    }
    get offsetLeft() {
      const layout = ensureLayoutUpToDate();
      const metrics = layout[nodeMeta.get(this).uid];
      return metrics ? metrics.offsetLeft : 0;
    }
    get clientWidth() { return this.offsetWidth; }
    get clientHeight() { return this.offsetHeight; }
    get scrollWidth() { return this.offsetWidth; }
    get scrollHeight() { return this.offsetHeight; }
    get offsetParent() { return this.parentElement; }

    focus() {
      if (activeElementNode === this) return;
      const prev = activeElementNode;
      activeElementNode = this;
      if (prev && prev !== this) {
        prev.dispatchEvent(new FocusEvent("blur", { bubbles: false, relatedTarget: this }));
        prev.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: this }));
      }
      this.dispatchEvent(new FocusEvent("focus", { bubbles: false, relatedTarget: prev }));
      this.dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: prev }));
    }

    blur() {
      if (activeElementNode !== this) return;
      activeElementNode = doc.body || null;
      this.dispatchEvent(new FocusEvent("blur", { bubbles: false, relatedTarget: null }));
      this.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    }

    click() {
      dispatchSyntheticClick(this);
    }
  }

  class HTMLInputElement extends HTMLElement {
    get type() { return (this.getAttribute("type") || "text").toLowerCase(); }
    set type(v) { this.setAttribute("type", String(v)); }
    get name() { return this.getAttribute("name") || ""; }
    set name(v) { this.setAttribute("name", String(v)); }
    get placeholder() { return this.getAttribute("placeholder") || ""; }
    set placeholder(v) { this.setAttribute("placeholder", String(v)); }
    get defaultValue() { return this.getAttribute("value") || ""; }
    set defaultValue(v) { this.setAttribute("value", String(v)); }
    get defaultChecked() { return this.hasAttribute("checked"); }
    set defaultChecked(v) { if (v) this.setAttribute("checked", ""); else this.removeAttribute("checked"); }
    get form() { return this.closest("form"); }
  }
  _Object_defineProperty(HTMLInputElement.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() {
      const m = nodeMeta.get(this);
      return m.internalValue !== undefined ? m.internalValue : (this.getAttribute("value") || "");
    },
    set(val) {
      const m = nodeMeta.get(this);
      m.internalValue = val === null || val === undefined ? "" : String(val);
      m.valueDirty = true;
    },
  });
  _Object_defineProperty(HTMLInputElement.prototype, "checked", {
    configurable: true,
    enumerable: true,
    get() {
      const m = nodeMeta.get(this);
      return m.internalChecked !== undefined ? Boolean(m.internalChecked) : this.hasAttribute("checked");
    },
    set(val) {
      const m = nodeMeta.get(this);
      m.internalChecked = Boolean(val);
      m.checkedDirty = true;
    },
  });

  class HTMLTextAreaElement extends HTMLElement {
    get name() { return this.getAttribute("name") || ""; }
    set name(v) { this.setAttribute("name", String(v)); }
    get placeholder() { return this.getAttribute("placeholder") || ""; }
    set placeholder(v) { this.setAttribute("placeholder", String(v)); }
    get defaultValue() { return this.textContent; }
    set defaultValue(v) { this.textContent = v; }
    get form() { return this.closest("form"); }
  }
  _Object_defineProperty(HTMLTextAreaElement.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() {
      const m = nodeMeta.get(this);
      return m.internalValue !== undefined ? m.internalValue : this.textContent;
    },
    set(val) {
      const m = nodeMeta.get(this);
      m.internalValue = val === null || val === undefined ? "" : String(val);
      m.valueDirty = true;
    },
  });

  class HTMLOptionElement extends HTMLElement {
    get value() {
      const a = this.getAttribute("value");
      return a !== null ? a : this.textContent;
    }
    set value(v) { this.setAttribute("value", String(v)); }
    get selected() {
      const m = nodeMeta.get(this);
      return m.internalSelected !== undefined ? Boolean(m.internalSelected) : this.hasAttribute("selected");
    }
    set selected(v) {
      const m = nodeMeta.get(this);
      m.internalSelected = Boolean(v);
    }
    get text() { return this.textContent; }
  }

  class HTMLSelectElement extends HTMLElement {
    get name() { return this.getAttribute("name") || ""; }
    set name(v) { this.setAttribute("name", String(v)); }
    get options() { return this.querySelectorAll("option"); }
    get selectedIndex() {
      const opts = this.options;
      for (let i = 0; i < opts.length; i++) {
        if (opts[i].selected) return i;
      }
      return opts.length > 0 ? 0 : -1;
    }
    set selectedIndex(idx) {
      const opts = this.options;
      for (let i = 0; i < opts.length; i++) {
        opts[i].selected = i === idx;
      }
    }
    get form() { return this.closest("form"); }
  }
  _Object_defineProperty(HTMLSelectElement.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() {
      const opts = this.options;
      for (let i = 0; i < opts.length; i++) {
        if (opts[i].selected) return opts[i].value;
      }
      return opts.length > 0 ? opts[0].value : "";
    },
    set(val) {
      const target = String(val);
      const opts = this.options;
      for (let i = 0; i < opts.length; i++) {
        opts[i].selected = opts[i].value === target;
      }
    },
  });

  class HTMLFormElement extends HTMLElement {
    get action() { return this.getAttribute("action") || ""; }
    set action(v) { this.setAttribute("action", String(v)); }
    get method() { return (this.getAttribute("method") || "get").toLowerCase(); }
    set method(v) { this.setAttribute("method", String(v)); }
    get elements() { return this.querySelectorAll("input, select, textarea, button"); }
    submit() {
      this.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    }
    reset() {
      const els = this.elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        const m = nodeMeta.get(el);
        if (m) {
          m.valueDirty = false;
          m.checkedDirty = false;
          m.internalValue = undefined;
          m.internalChecked = undefined;
        }
      }
      this.dispatchEvent(new Event("reset", { bubbles: true }));
    }
  }

  class HTMLAnchorElement extends HTMLElement {
    get href() {
      const raw = this.getAttribute("href");
      if (raw === null) return "";
      try { return new _URL(raw, currentUrlStr).toString(); } catch { return raw; }
    }
    set href(v) { this.setAttribute("href", String(v)); }
    get pathname() {
      try { return new _URL(this.href).pathname; } catch { return ""; }
    }
    get search() {
      try { return new _URL(this.href).search; } catch { return ""; }
    }
    get hash() {
      try { return new _URL(this.href).hash; } catch { return ""; }
    }
  }

  class HTMLButtonElement extends HTMLElement {
    get type() { return (this.getAttribute("type") || "submit").toLowerCase(); }
    set type(v) { this.setAttribute("type", String(v)); }
    get form() { return this.closest("form"); }
  }

  class HTMLScriptElement extends HTMLElement {
    get src() { return this.getAttribute("src") || ""; }
    set src(v) { this.setAttribute("src", String(v)); }
    get type() { return this.getAttribute("type") || ""; }
    set type(v) { this.setAttribute("type", String(v)); }
  }

  class HTMLStyleElement extends HTMLElement {}

  class HTMLImageElement extends HTMLElement {
    get src() { return this.getAttribute("src") || ""; }
    set src(v) { this.setAttribute("src", String(v)); }
    get alt() { return this.getAttribute("alt") || ""; }
    set alt(v) { this.setAttribute("alt", String(v)); }
  }

  class HTMLCanvasElement extends HTMLElement {
    get width() {
      const w = parseInt(this.getAttribute("width") || "300", 10);
      return Number.isFinite(w) ? w : 300;
    }
    set width(v) { this.setAttribute("width", String(v)); }
    get height() {
      const h = parseInt(this.getAttribute("height") || "150", 10);
      return Number.isFinite(h) ? h : 150;
    }
    set height(v) { this.setAttribute("height", String(v)); }
    getContext(kind) {
      const k = String(kind || "").toLowerCase();
      if (k === "webgl" || k === "webgl2" || k === "experimental-webgl" || k === "webgpu") {
        runtimeSignals.webglRequested = true;
        return null;
      }
      if (k === "2d") {
        if (this.width > 100 && this.height > 100) {
          runtimeSignals.largeCanvasCount += 1;
        }
        const bump = () => { runtimeSignals.canvas2dDraws += 1; };
        return {
          canvas: this,
          fillStyle: "#000",
          strokeStyle: "#000",
          lineWidth: 1,
          font: "10px sans-serif",
          fillRect: bump,
          strokeRect: bump,
          clearRect: bump,
          fillText: bump,
          strokeText: bump,
          beginPath() {},
          closePath() {},
          moveTo() {},
          lineTo: bump,
          arc: bump,
          fill: bump,
          stroke: bump,
          drawImage: bump,
          putImageData: bump,
          save() {},
          restore() {},
          translate() {},
          scale() {},
          measureText(t) { return { width: String(t || "").length * 6 }; },
          getImageData() { return { data: new Uint8ClampedArray(4) }; },
        };
      }
      return null;
    }
    toDataURL() { return "data:image/png;base64,"; }
  }

  function createElementByTag(tag) {
    const lower = String(tag).toLowerCase();
    switch (lower) {
      case "input": return new HTMLInputElement("input");
      case "textarea": return new HTMLTextAreaElement("textarea");
      case "select": return new HTMLSelectElement("select");
      case "option": return new HTMLOptionElement("option");
      case "form": return new HTMLFormElement("form");
      case "a": return new HTMLAnchorElement("a");
      case "button": return new HTMLButtonElement("button");
      case "script": return new HTMLScriptElement("script");
      case "style": return new HTMLStyleElement("style");
      case "img": return new HTMLImageElement("img");
      case "canvas": return new HTMLCanvasElement("canvas");
      default: return new HTMLElement(lower);
    }
  }

  // -------------------------------------------------------------------------
  // Inline Attribute Handlers & Dynamic Script Insertion
  // -------------------------------------------------------------------------
  function compileInlineAttrHandler(code, eventType) {
    try {
      return new Function("event", code);
    } catch {
      return null;
    }
  }

  const dynamicScriptQueue = [];
  function onNodeConnected(node) {
    if (forkRebindMode) return;
    if (!node || node.nodeType !== 1) return;
    if (nodeMeta.get(node).lowerTag === "script" && !nodeMeta.get(node).scriptExecuted) {
      if (!parsingInitialHtml) {
        nodeMeta.get(node).scriptExecuted = true;
        dynamicScriptQueue.push({
          uid: nodeMeta.get(node).uid,
          src: node.getAttribute("src") || undefined,
          type: (node.getAttribute("type") || "").toLowerCase(),
          code: node.textContent || "",
        });
        callHost("notifyDynamicScript", null);
      }
    }
    for (let i = 0; i < node.childNodes.length; i++) {
      onNodeConnected(node.childNodes[i]);
    }
  }

  // -------------------------------------------------------------------------
  // HTML Parser & Serializer
  // -------------------------------------------------------------------------
  const VOID_TAGS = new _Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const RAW_TEXT_TAGS = new _Set(["script", "style", "textarea", "title", "noscript"]);
  const AUTO_CLOSE_SIBLING = new _Set(["li", "p", "dt", "dd", "option", "tr", "td", "th"]);

  function parseAttrsIntoElement(el, attrStr) {
    const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      const k = m[1].toLowerCase();
      if (!k || k === "/") continue;
      const v = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
      el.setAttribute(k, decodeHtmlEntities(v));
    }
  }

  function serializeHtmlNode(node) {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType === 8) return "<!--" + node.nodeValue + "-->";
    if (node.nodeType !== 1) return "";
    const meta = nodeMeta.get(node);
    const tag = meta.lowerTag;
    let attrOut = "";
    for (const [k, v] of meta.attrs.entries()) {
      attrOut += " " + k + '="' + String(v).replace(/"/g, "&quot;") + '"';
    }
    if (VOID_TAGS.has(tag)) return "<" + tag + attrOut + ">";
    return "<" + tag + attrOut + ">" + node.childNodes.map(serializeHtmlNode).join("") + "</" + tag + ">";
  }

  function parseHtmlToFragment(html, collectScriptsOut) {
    const frag = new DocumentFragment();
    const stack = [{ tag: "#frag", node: frag }];
    const len = html.length;
    let i = 0;

    const currentParent = () => stack[stack.length - 1].node;

    while (i < len) {
      const lt = html.indexOf("<", i);
      if (lt === -1) {
        const tail = decodeHtmlEntities(html.slice(i));
        if (tail) currentParent().childNodes.push(assignParent(new Text(tail), currentParent()));
        break;
      }
      if (lt > i) {
        const text = decodeHtmlEntities(html.slice(i, lt));
        if (text) currentParent().childNodes.push(assignParent(new Text(text), currentParent()));
      }
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        if (end === -1) break;
        const c = new Comment(html.slice(lt + 4, end));
        currentParent().childNodes.push(assignParent(c, currentParent()));
        i = end + 3;
        continue;
      }
      if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
        const gt = html.indexOf(">", lt + 2);
        if (gt === -1) break;
        i = gt + 1;
        continue;
      }
      if (html.startsWith("</", lt)) {
        const gt = html.indexOf(">", lt + 2);
        if (gt === -1) break;
        const closeTag = html.slice(lt + 2, gt).trim().toLowerCase();
        for (let s = stack.length - 1; s >= 1; s--) {
          if (stack[s].tag === closeTag) {
            stack.length = s;
            break;
          }
        }
        i = gt + 1;
        continue;
      }
      // Open tag: handle quotes inside attributes
      let gt = -1;
      let quote = "";
      for (let p = lt + 1; p < len; p++) {
        const ch = html[p];
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          gt = p;
          break;
        }
      }
      if (gt === -1) break;
      const rawTag = html.slice(lt + 1, gt);
      const selfClosing = rawTag.trimEnd().endsWith("/");
      const bodyStr = selfClosing ? rawTag.trimEnd().slice(0, -1) : rawTag;
      const spaceIdx = bodyStr.search(/\s/);
      const tagName = (spaceIdx === -1 ? bodyStr : bodyStr.slice(0, spaceIdx)).toLowerCase();
      const attrStr = spaceIdx === -1 ? "" : bodyStr.slice(spaceIdx + 1);
      if (!tagName || !/^[a-z0-9:-]+$/i.test(tagName)) {
        i = lt + 1;
        continue;
      }

      if (AUTO_CLOSE_SIBLING.has(tagName) && stack[stack.length - 1].tag === tagName) {
        stack.pop();
      }
      const el = createElementByTag(tagName);
      if (attrStr) parseAttrsIntoElement(el, attrStr);
      const parent = currentParent();
      el.parentNode = parent;
      parent.childNodes.push(el);
      i = gt + 1;

      if (RAW_TEXT_TAGS.has(tagName) && !selfClosing) {
        const closePattern = new _RegExp("</" + tagName + "\\s*>", "i");
        const rest = html.slice(i);
        const cm = closePattern.exec(rest);
        const rawContent = cm ? rest.slice(0, cm.index) : rest;
        i = cm ? i + cm.index + cm[0].length : len;
        const decoded = tagName === "script" || tagName === "style" ? rawContent : decodeHtmlEntities(rawContent);
        if (decoded) {
          const t = new Text(decoded);
          t.parentNode = el;
          el.childNodes.push(t);
        }
        if (tagName === "script") {
          nodeMeta.get(el).scriptExecuted = true;
          if (collectScriptsOut) {
            collectScriptsOut.push({
              uid: nodeMeta.get(el).uid,
              src: el.getAttribute("src") || undefined,
              type: (el.getAttribute("type") || "").toLowerCase(),
              defer: el.hasAttribute("defer"),
              async: el.hasAttribute("async"),
              code: rawContent,
            });
          }
        }
        continue;
      }

      if (!selfClosing && !VOID_TAGS.has(tagName)) {
        stack.push({ tag: tagName, node: el });
      }
    }
    return frag;
  }

  function assignParent(node, parent) {
    node.parentNode = parent;
    return node;
  }

  let parsingInitialHtml = false;

  // -------------------------------------------------------------------------
  // CSS Selector Engine & <style> Rule Matcher
  // -------------------------------------------------------------------------
  function splitSelectorTopLevel(sel, delim) {
    const out = [];
    let cur = "";
    let bracket = 0;
    let paren = 0;
    let quote = "";
    for (let i = 0; i < sel.length; i++) {
      const c = sel[i];
      if (quote) {
        cur += c;
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") {
        quote = c;
        cur += c;
      } else if (c === "[") {
        bracket++;
        cur += c;
      } else if (c === "]") {
        bracket--;
        cur += c;
      } else if (c === "(") {
        paren++;
        cur += c;
      } else if (c === ")") {
        paren--;
        cur += c;
      } else if (c === delim && bracket === 0 && paren === 0) {
        out.push(cur);
        cur = "";
      } else {
        cur += c;
      }
    }
    if (cur || out.length > 0) out.push(cur);
    return out;
  }

  function matchSimpleCompound(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let s = compound.trim();
    if (!s) return false;
    const meta = nodeMeta.get(el);
    const tag = meta.lowerTag;

    // Parse tag prefix
    const tagMatch = /^([a-zA-Z0-9_-]+|\*)/.exec(s);
    if (tagMatch) {
      if (tagMatch[1] !== "*" && tagMatch[1].toLowerCase() !== tag) return false;
      s = s.slice(tagMatch[0].length);
    }

    while (s.length > 0) {
      if (s[0] === "#") {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(s);
        if (!m) return false;
        if (el.id !== m[1]) return false;
        s = s.slice(m[0].length);
      } else if (s[0] === ".") {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(s);
        if (!m) return false;
        if (!el.classList.contains(m[1])) return false;
        s = s.slice(m[0].length);
      } else if (s[0] === "[") {
        const close = s.indexOf("]");
        if (close === -1) return false;
        const inner = s.slice(1, close).trim();
        s = s.slice(close + 1);
        const am = /^([a-zA-Z0-9_:-]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?(?:\s+(i))?$/.exec(inner);
        if (!am) return false;
        const attrName = am[1].toLowerCase();
        if (!el.hasAttribute(attrName)) return false;
        if (am[2]) {
          const actualRaw = el.getAttribute(attrName) || "";
          const expectedRaw = am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : am[5] || "";
          const actual = am[6] ? actualRaw.toLowerCase() : actualRaw;
          const expected = am[6] ? expectedRaw.toLowerCase() : expectedRaw;
          const op = am[2];
          if (op === "=" && actual !== expected) return false;
          if (op === "^=" && (!expected || !actual.startsWith(expected))) return false;
          if (op === "$=" && (!expected || !actual.endsWith(expected))) return false;
          if (op === "*=" && (!expected || !actual.includes(expected))) return false;
          if (op === "~=" && !actual.trim().split(/\s+/).includes(expected)) return false;
          if (op === "|=" && actual !== expected && !actual.startsWith(expected + "-")) return false;
        }
      } else if (s[0] === ":") {
        const pm = /^:([a-zA-Z-]+)(?:\(([^)]*)\))?/.exec(s);
        if (!pm) return false;
        const pseudo = pm[1].toLowerCase();
        const arg = pm[2];
        s = s.slice(pm[0].length);
        if (pseudo === "first-child") {
          if (el.parentElement && el.parentElement.firstElementChild !== el) return false;
        } else if (pseudo === "last-child") {
          if (el.parentElement && el.parentElement.lastElementChild !== el) return false;
        } else if (pseudo === "empty") {
          if (el.childNodes.length > 0) return false;
        } else if (pseudo === "disabled") {
          if (!el.hasAttribute("disabled")) return false;
        } else if (pseudo === "enabled") {
          if (el.hasAttribute("disabled")) return false;
        } else if (pseudo === "checked") {
          if (!el.checked) return false;
        } else if (pseudo === "focus") {
          if (activeElementNode !== el) return false;
        } else if (pseudo === "not") {
          if (arg && matchesSelector(el, arg)) return false;
        } else if (pseudo === "nth-child" && arg) {
          const sibs = el.parentElement ? el.parentElement.children : [el];
          const idx = sibs.indexOf(el) + 1;
          const trimmedArg = arg.trim().toLowerCase();
          if (trimmedArg === "odd") { if (idx % 2 !== 1) return false; }
          else if (trimmedArg === "even") { if (idx % 2 !== 0) return false; }
          else {
            const n = parseInt(trimmedArg, 10);
            if (Number.isFinite(n) && idx !== n) return false;
          }
        }
      } else {
        return false;
      }
    }
    return true;
  }

  function tokenizeComplexSelector(sel) {
    const tokens = [];
    let cur = "";
    let bracket = 0;
    let paren = 0;
    let quote = "";
    const trimmed = sel.trim();
    for (let i = 0; i < trimmed.length; i++) {
      const c = trimmed[i];
      if (quote) {
        cur += c;
        if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") { quote = c; cur += c; continue; }
      if (c === "[") { bracket++; cur += c; continue; }
      if (c === "]") { bracket--; cur += c; continue; }
      if (c === "(") { paren++; cur += c; continue; }
      if (c === ")") { paren--; cur += c; continue; }
      if (bracket === 0 && paren === 0) {
        if (c === ">" || c === "+" || c === "~") {
          if (cur.trim()) tokens.push({ type: "sel", val: cur.trim() });
          tokens.push({ type: "comb", val: c });
          cur = "";
          continue;
        }
        if (/\s/.test(c)) {
          if (cur.trim()) {
            tokens.push({ type: "sel", val: cur.trim() });
            cur = "";
            // Peek next non-space
            let j = i + 1;
            while (j < trimmed.length && /\s/.test(trimmed[j])) j++;
            if (j < trimmed.length && trimmed[j] !== ">" && trimmed[j] !== "+" && trimmed[j] !== "~") {
              tokens.push({ type: "comb", val: " " });
            }
          }
          continue;
        }
      }
      cur += c;
    }
    if (cur.trim()) tokens.push({ type: "sel", val: cur.trim() });
    return tokens;
  }

  function matchComplex(el, tokens, idx) {
    const tok = tokens[idx];
    if (!tok || tok.type !== "sel" || !matchSimpleCompound(el, tok.val)) return false;
    if (idx === 0) return true;
    const comb = tokens[idx - 1].val;
    if (comb === ">") {
      return Boolean(el.parentElement && matchComplex(el.parentElement, tokens, idx - 2));
    }
    if (comb === " ") {
      let anc = el.parentElement;
      while (anc) {
        if (matchComplex(anc, tokens, idx - 2)) return true;
        anc = anc.parentElement;
      }
      return false;
    }
    if (comb === "+") {
      return Boolean(el.previousElementSibling && matchComplex(el.previousElementSibling, tokens, idx - 2));
    }
    if (comb === "~") {
      let sib = el.previousElementSibling;
      while (sib) {
        if (matchComplex(sib, tokens, idx - 2)) return true;
        sib = sib.previousElementSibling;
      }
      return false;
    }
    return false;
  }

  function matchesSelector(el, selector) {
    const parts = splitSelectorTopLevel(String(selector || ""), ",");
    for (let i = 0; i < parts.length; i++) {
      const tokens = tokenizeComplexSelector(parts[i]);
      if (tokens.length > 0 && matchComplex(el, tokens, tokens.length - 1)) return true;
    }
    return false;
  }

  function querySelectorAllIn(root, selector) {
    const out = [];
    const parts = splitSelectorTopLevel(String(selector || ""), ",").map(tokenizeComplexSelector).filter((t) => t.length > 0);
    if (parts.length === 0) return out;
    const visit = (node) => {
      for (let i = 0; i < node.childNodes.length; i++) {
        const ch = node.childNodes[i];
        if (ch.nodeType === 1) {
          for (let p = 0; p < parts.length; p++) {
            if (matchComplex(ch, parts[p], parts[p].length - 1)) {
              out.push(ch);
              break;
            }
          }
          visit(ch);
        }
      }
    };
    visit(root);
    return out;
  }

  function querySelectorIn(root, selector) {
    const parts = splitSelectorTopLevel(String(selector || ""), ",").map(tokenizeComplexSelector).filter((t) => t.length > 0);
    if (parts.length === 0) return null;
    const visit = (node) => {
      for (let i = 0; i < node.childNodes.length; i++) {
        const ch = node.childNodes[i];
        if (ch.nodeType === 1) {
          for (let p = 0; p < parts.length; p++) {
            if (matchComplex(ch, parts[p], parts[p].length - 1)) return ch;
          }
          const hit = visit(ch);
          if (hit) return hit;
        }
      }
      return null;
    };
    return visit(root);
  }

  function collectByTag(root, tag) {
    const lower = String(tag).toLowerCase();
    const out = [];
    const visit = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (lower === "*" || nodeMeta.get(c).lowerTag === lower) out.push(c);
          visit(c);
        }
      }
    };
    visit(root);
    return out;
  }

  function collectByClass(root, cls) {
    const wanted = String(cls).trim().split(/\s+/).filter(Boolean);
    const out = [];
    if (wanted.length === 0) return out;
    const visit = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (wanted.every((w) => c.classList.contains(w))) out.push(c);
          visit(c);
        }
      }
    };
    visit(root);
    return out;
  }

  // Extract CSS rules from <style> tags
  function ensureCssRules() {
    if (!cssDirty) return parsedCssRules;
    cssDirty = false;
    parsedCssRules = [];
    if (!doc || !doc.documentElement) return parsedCssRules;
    const styleTags = collectByTag(doc.documentElement, "style");
    let order = 0;
    for (const st of styleTags) {
      const css = st.textContent.replace(/\/\*[\s\S]*?\*\//g, "");
      const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
      let m;
      while ((m = ruleRe.exec(css)) !== null) {
        const selectorText = m[1].trim();
        if (selectorText.startsWith("@")) continue;
        const decls = new _Map();
        parseInlineStyleString(m[2], decls);
        if (decls.size === 0) continue;
        const sels = splitSelectorTopLevel(selectorText, ",");
        for (const s of sels) {
          const clean = s.trim();
          if (!clean) continue;
          const ids = (clean.match(/#[a-zA-Z0-9_-]+/g) || []).length;
          const classes = (clean.match(/\.[a-zA-Z0-9_-]+|\[[^\]]+\]|:[a-zA-Z-]+/g) || []).length;
          const tags = (clean.match(/(^|[\s>+~])[a-zA-Z][a-zA-Z0-9_-]*/g) || []).length;
          parsedCssRules.push({
            selector: clean,
            specificity: ids * 10000 + classes * 100 + tags,
            order: order++,
            decls,
          });
        }
      }
    }
    return parsedCssRules;
  }

  function computeEffectiveStyleObj(el) {
    const rules = ensureCssRules();
    const matched = [];
    for (let i = 0; i < rules.length; i++) {
      if (matchesSelector(el, rules[i].selector)) {
        matched.push(rules[i]);
      }
    }
    matched.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
    const out = _Object_create(null);
    for (let i = 0; i < matched.length; i++) {
      for (const [k, v] of matched[i].decls.entries()) {
        out[k] = v;
      }
    }
    const inlineMap = nodeMeta.get(el).styleMap;
    for (const [k, v] of inlineMap.entries()) {
      out[k] = v;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Document & Window APIs
  // -------------------------------------------------------------------------
  class Document extends Node {
    constructor() {
      super(9, "#document");
      this.documentElement = null;
      this.head = null;
      this.body = null;
      this._cachedTitle = null;
    }
    get URL() { return currentUrlStr; }
    get documentURI() { return currentUrlStr; }
    get referrer() { return currentReferrer; }
    get readyState() { return documentReadyState; }
    get currentScript() { return currentScriptNode; }
    get activeElement() { return activeElementNode || this.body; }
    get defaultView() { return win; }
    get domain() {
      try { return new _URL(currentUrlStr).hostname; } catch { return ""; }
    }
    get title() {
      if (this._cachedTitle !== null) return this._cachedTitle;
      const t = this.documentElement ? querySelectorIn(this.documentElement, "title") : null;
      return t ? normalizeWs(t.textContent) : "";
    }
    set title(v) {
      if (forkRebindMode) return;
      this._cachedTitle = String(v);
      const t = this.documentElement ? querySelectorIn(this.documentElement, "title") : null;
      if (t) t.textContent = this._cachedTitle;
    }
    get cookie() {
      const out = [];
      for (const c of cookieMirror.values()) {
        out.push(c.name + "=" + c.value);
      }
      return out.join("; ");
    }
    set cookie(raw) {
      if (forkRebindMode) return;
      const str = String(raw || "");
      const eq = str.indexOf("=");
      if (eq <= 0) return;
      const parts = str.split(";");
      const nv = parts[0].trim();
      const idx = nv.indexOf("=");
      const name = nv.slice(0, idx).trim();
      const value = nv.slice(idx + 1).trim();
      if (!name) return;
      let path = "/";
      let isHttpOnly = false;
      let deleted = false;
      for (let i = 1; i < parts.length; i++) {
        const p = parts[i].trim().toLowerCase();
        if (p === "httponly") isHttpOnly = true;
        else if (p.startsWith("path=")) path = parts[i].trim().slice(5).trim() || "/";
        else if (p.startsWith("max-age=")) {
          const secs = parseInt(p.slice(8), 10);
          if (Number.isFinite(secs) && secs <= 0) deleted = true;
        }
      }
      if (isHttpOnly) return; // document.cookie cannot set HttpOnly
      if (deleted) cookieMirror.delete(name);
      else cookieMirror.set(name, { name, value, path });
    }

    createElement(tag) { return createElementByTag(tag); }
    createElementNS(_, tag) { return createElementByTag(tag); }
    createTextNode(data) { return new Text(data); }
    createComment(data) { return new Comment(data); }
    createDocumentFragment() { return new DocumentFragment(); }
    createEvent(type) {
      if (type === "CustomEvent") return new CustomEvent("");
      if (type === "MouseEvents" || type === "MouseEvent") return new MouseEvent("");
      return new Event("");
    }
    getElementById(id) {
      if (!this.documentElement) return null;
      const target = String(id);
      const visit = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (c.id === target) return c;
            const hit = visit(c);
            if (hit) return hit;
          }
        }
        return null;
      };
      return visit(this.documentElement);
    }
    querySelector(sel) { return this.documentElement ? querySelectorIn(this.documentElement, sel) : null; }
    querySelectorAll(sel) { return this.documentElement ? querySelectorAllIn(this.documentElement, sel) : []; }
    getElementsByTagName(tag) {
      if (!this.documentElement) return [];
      const lower = String(tag).toLowerCase();
      const res = (lower === "*" || lower === "html") ? [this.documentElement] : [];
      return res.concat(collectByTag(this.documentElement, tag));
    }
    getElementsByClassName(cls) { return this.documentElement ? collectByClass(this.documentElement, cls) : []; }
    getElementsByName(name) {
      return this.querySelectorAll('[name="' + String(name).replace(/"/g, '\\"') + '"]');
    }
    write(html) {
      if (this.body) {
        const frag = parseHtmlToFragment(String(html || ""), false);
        this.body.appendChild(frag);
      }
    }
  }

  const doc = new Document();

  function resetEmptyDocument() {
    doc.childNodes.length = 0;
    const htmlEl = createElementByTag("html");
    const headEl = createElementByTag("head");
    const bodyEl = createElementByTag("body");
    htmlEl.appendChild(headEl);
    htmlEl.appendChild(bodyEl);
    htmlEl.parentNode = doc;
    doc.childNodes.push(htmlEl);
    doc.documentElement = htmlEl;
    doc.head = headEl;
    doc.body = bodyEl;
    doc._cachedTitle = null;
    activeElementNode = bodyEl;
  }
  resetEmptyDocument();

  // -------------------------------------------------------------------------
  // Location, History, Storage
  // -------------------------------------------------------------------------
  function createStorageApi(map) {
    return {
      get length() { return map.size; },
      key(i) {
        const keys = _Array_from(map.keys());
        return i >= 0 && i < keys.length ? keys[i] : null;
      },
      getItem(k) {
        const v = map.get(String(k));
        return v === undefined ? null : v;
      },
      setItem(k, v) { if (!forkRebindMode) map.set(String(k), String(v)); },
      removeItem(k) { if (!forkRebindMode) map.delete(String(k)); },
      clear() { if (!forkRebindMode) map.clear(); },
    };
  }
  const localStorageApi = createStorageApi(localStorageMap);
  const sessionStorageApi = createStorageApi(sessionStorageMap);

  function parsedCurrentUrl() {
    try { return new _URL(currentUrlStr); } catch { return new _URL("http://localhost/"); }
  }

  const locationObj = {
    get href() { return currentUrlStr; },
    set href(v) {
      const next = new _URL(String(v), currentUrlStr).toString();
      currentUrlStr = next;
      softNavigated = true;
    },
    get origin() { return currentUrlStr === "about:blank" ? "null" : parsedCurrentUrl().origin; },
    get protocol() { return currentUrlStr === "about:blank" ? "about:" : parsedCurrentUrl().protocol; },
    get host() { return currentUrlStr === "about:blank" ? "" : parsedCurrentUrl().host; },
    get hostname() { return currentUrlStr === "about:blank" ? "" : parsedCurrentUrl().hostname; },
    get port() { return currentUrlStr === "about:blank" ? "" : parsedCurrentUrl().port; },
    get pathname() { return currentUrlStr === "about:blank" ? "blank" : parsedCurrentUrl().pathname; },
    get search() { return currentUrlStr === "about:blank" ? "" : parsedCurrentUrl().search; },
    get hash() { return currentUrlStr === "about:blank" ? "" : parsedCurrentUrl().hash; },
    set hash(v) {
      const u = parsedCurrentUrl();
      const oldUrl = currentUrlStr;
      u.hash = String(v).startsWith("#") ? String(v) : "#" + String(v);
      currentUrlStr = u.toString();
      softNavigated = true;
      win.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: oldUrl, newURL: currentUrlStr }));
    },
    assign(v) { this.href = v; },
    replace(v) { this.href = v; },
    reload() {},
    toString() { return currentUrlStr; },
  };

  function resolveHistoryUrl(url) {
    if (url === undefined || url === null || url === "") return currentUrlStr;
    const base = currentUrlStr === "about:blank" ? "http://localhost/" : currentUrlStr;
    const next = new _URL(String(url), base);
    if (currentUrlStr !== "about:blank" && next.origin !== parsedCurrentUrl().origin) {
      throw new DOMException(
        "Blocked cross-origin history state update to " + next.origin,
        "SecurityError",
      );
    }
    return next.toString();
  }

  const historyObj = {
    get length() { return historyStack.length; },
    get state() {
      const entry = historyStack[historyIndex];
      if (!entry || entry.stateJson === undefined) return null;
      try { return _JSON_parse(entry.stateJson); } catch { return null; }
    },
    pushState(state, title, url) {
      if (forkRebindMode) return;
      const nextUrl = resolveHistoryUrl(url);
      const stateJson = state !== undefined ? _JSON_stringify(state) : undefined;
      historyStack = historyStack.slice(0, historyIndex + 1);
      historyStack.push({
        url: nextUrl,
        title: title ? String(title) : doc.title,
        ...(stateJson !== undefined ? { stateJson } : {}),
      });
      historyIndex = historyStack.length - 1;
      currentUrlStr = nextUrl;
      softNavigated = true;
    },
    replaceState(state, title, url) {
      if (forkRebindMode) return;
      const nextUrl = resolveHistoryUrl(url);
      const stateJson = state !== undefined ? _JSON_stringify(state) : undefined;
      if (historyIndex < 0) {
        historyStack.push({ url: nextUrl, title: title ? String(title) : doc.title, ...(stateJson !== undefined ? { stateJson } : {}) });
        historyIndex = 0;
      } else {
        historyStack[historyIndex] = {
          url: nextUrl,
          title: title ? String(title) : doc.title,
          ...(stateJson !== undefined ? { stateJson } : {}),
        };
      }
      currentUrlStr = nextUrl;
      softNavigated = true;
    },
    go(delta) {
      const d = Number(delta || 0);
      if (d === 0 || historyStack.length === 0) return;
      const nextIdx = historyIndex + d;
      if (nextIdx < 0 || nextIdx >= historyStack.length) return;
      historyIndex = nextIdx;
      const entry = historyStack[historyIndex];
      currentUrlStr = entry.url;
      softNavigated = true;
      win.dispatchEvent(new PopStateEvent("popstate", { state: this.state }));
    },
    back() { this.go(-1); },
    forward() { this.go(1); },
  };

  // -------------------------------------------------------------------------
  // Fetch & XHR (Host-Proxied via IPC)
  // -------------------------------------------------------------------------
  class Headers {
    constructor(init) {
      this._map = new _Map();
      if (init) {
        if (init instanceof Headers) {
          for (const [k, v] of init._map.entries()) this._map.set(k, v);
        } else if (_Array_isArray(init)) {
          for (const [k, v] of init) this.append(k, v);
        } else if (typeof init === "object") {
          for (const [k, v] of _Object_entries(init)) this.set(k, v);
        }
      }
    }
    set(k, v) { this._map.set(String(k).toLowerCase(), String(v)); }
    append(k, v) {
      const key = String(k).toLowerCase();
      const prev = this._map.get(key);
      this._map.set(key, prev ? prev + ", " + String(v) : String(v));
    }
    get(k) { const v = this._map.get(String(k).toLowerCase()); return v === undefined ? null : v; }
    has(k) { return this._map.has(String(k).toLowerCase()); }
    delete(k) { this._map.delete(String(k).toLowerCase()); }
    entries() { return this._map.entries(); }
    forEach(cb, thisArg) { for (const [k, v] of this._map.entries()) cb.call(thisArg, v, k, this); }
  }

  class Response {
    constructor(bodyText, init) {
      const opts = init || {};
      this.status = Number(opts.status || 200);
      this.statusText = String(opts.statusText || "");
      this.ok = this.status >= 200 && this.status < 300;
      this.url = String(opts.url || "");
      this.headers = new Headers(opts.headers);
      this._bodyText = bodyText === undefined || bodyText === null ? "" : String(bodyText);
      this.bodyUsed = false;
    }
    text() { this.bodyUsed = true; return _Promise.resolve(this._bodyText); }
    json() {
      this.bodyUsed = true;
      try { return _Promise.resolve(_JSON_parse(this._bodyText)); }
      catch (err) { return _Promise.reject(err); }
    }
    arrayBuffer() {
      this.bodyUsed = true;
      const enc = new TextEncoder();
      return _Promise.resolve(enc.encode(this._bodyText).buffer);
    }
    clone() {
      return new Response(this._bodyText, {
        status: this.status,
        statusText: this.statusText,
        url: this.url,
        headers: this.headers,
      });
    }
  }

  function guestFetch(input, init) {
    if (forkRebindMode) return new _Promise(() => {});
    const rawUrl = typeof input === "string" ? input : (input && input.url) || String(input);
    const resolved = new _URL(rawUrl, currentUrlStr === "about:blank" ? "http://localhost/" : currentUrlStr).toString();
    const opts = init || {};
    const method = String(opts.method || "GET").toUpperCase();
    const hdrObj = _Object_create(null);
    if (opts.headers) {
      const h = new Headers(opts.headers);
      for (const [k, v] of h.entries()) hdrObj[k] = v;
    }
    const body = opts.body !== undefined && opts.body !== null ? String(opts.body) : undefined;
    const reqId = nextFetchId++;
    return new _Promise((resolve, reject) => {
      pendingFetches.set(reqId, { resolve, reject });
      callHost("enqueueFetch", { reqId, url: resolved, method, headers: hdrObj, body, referrer: currentUrlStr });
    });
  }

  class XMLHttpRequest extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      this.status = 0;
      this.statusText = "";
      this.responseText = "";
      this.response = "";
      this.responseType = "";
      this.responseURL = "";
      this._headers = _Object_create(null);
      this._respHeaders = new Headers();
      this._method = "GET";
      this._url = "";
      this._aborted = false;
    }
    open(method, url) {
      this._method = String(method || "GET").toUpperCase();
      this._url = new _URL(String(url), currentUrlStr === "about:blank" ? "http://localhost/" : currentUrlStr).toString();
      this.readyState = 1;
      this.dispatchEvent(new Event("readystatechange"));
    }
    setRequestHeader(k, v) { this._headers[String(k).toLowerCase()] = String(v); }
    getResponseHeader(k) { return this._respHeaders.get(k); }
    getAllResponseHeaders() {
      const lines = [];
      for (const [k, v] of this._respHeaders.entries()) lines.push(k + ": " + v);
      return lines.join("\r\n");
    }
    abort() {
      this._aborted = true;
      this.readyState = 0;
      this.dispatchEvent(new Event("abort"));
    }
    send(body) {
      if (forkRebindMode) return;
      const reqId = nextFetchId++;
      pendingFetches.set(reqId, {
        resolve: (resp) => {
          if (this._aborted) return;
          this.status = resp.status;
          this.statusText = resp.statusText;
          this.responseURL = resp.url;
          this._respHeaders = resp.headers;
          this.responseText = resp._bodyText;
          if (this.responseType === "json") {
            try { this.response = _JSON_parse(resp._bodyText); } catch { this.response = null; }
          } else {
            this.response = resp._bodyText;
          }
          this.readyState = 4;
          this.dispatchEvent(new Event("readystatechange"));
          this.dispatchEvent(new Event("load"));
          this.dispatchEvent(new Event("loadend"));
        },
        reject: (err) => {
          if (this._aborted) return;
          this.readyState = 4;
          this.dispatchEvent(new Event("readystatechange"));
          this.dispatchEvent(new Event("error"));
          this.dispatchEvent(new Event("loadend"));
        },
      });
      callHost("enqueueFetch", {
        reqId,
        url: this._url,
        method: this._method,
        headers: this._headers,
        body: body !== undefined && body !== null ? String(body) : undefined,
        referrer: currentUrlStr,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Timers & rAF
  // -------------------------------------------------------------------------
  let nextTimerId = 1;
  function guestSetTimeout(fn, delay) {
    if (forkRebindMode) return 0;
    const id = nextTimerId++;
    const args = _Array_from(arguments).slice(2);
    const ms = _Math.max(0, Number(delay) || 0);
    pendingTimers.set(id, { fn, args, interval: false });
    callHost("scheduleTimer", { id, delayMs: ms, isInterval: false });
    return id;
  }
  function guestClearTimeout(id) {
    pendingTimers.delete(id);
    callHost("clearTimer", { id });
  }
  function guestSetInterval(fn, delay) {
    if (forkRebindMode) return 0;
    const id = nextTimerId++;
    const args = _Array_from(arguments).slice(2);
    const ms = _Math.max(1, Number(delay) || 1);
    pendingTimers.set(id, { fn, args, interval: true });
    callHost("scheduleTimer", { id, delayMs: ms, isInterval: true });
    return id;
  }
  function guestClearInterval(id) {
    pendingTimers.delete(id);
    callHost("clearTimer", { id });
  }
  function guestRequestAnimationFrame(fn) {
    if (forkRebindMode) return 0;
    const id = nextRafId++;
    rafCallbacks.set(id, fn);
    callHost("scheduleRaf", { id });
    return id;
  }
  function guestCancelAnimationFrame(id) {
    rafCallbacks.delete(id);
    callHost("cancelRaf", { id });
  }
  function guestQueueMicrotask(fn) {
    _Promise.resolve().then(fn);
  }

  // -------------------------------------------------------------------------
  // Window & Globals
  // -------------------------------------------------------------------------
  class Window extends EventTarget {}
  const win = new Window();
  // Copy EventTarget prototype methods cleanly onto globalThis via Window
  globalThis.window = win;
  globalThis.self = win;
  globalThis.globalThis = globalThis;
  globalThis.document = doc;
  globalThis.location = locationObj;
  globalThis.history = historyObj;
  globalThis.localStorage = localStorageApi;
  globalThis.sessionStorage = sessionStorageApi;
  globalThis.navigator = {
    get userAgent() { return userAgentStr; },
    language: "en-US",
    languages: ["en-US", "en"],
    platform: "Linux x86_64",
    cookieEnabled: true,
    webdriver: false,
    credentials: {
      get() { runtimeSignals.credentialsUsed = true; return _Promise.reject(new DOMException("Unsupported", "NotSupportedError")); },
      create() { runtimeSignals.credentialsUsed = true; return _Promise.reject(new DOMException("Unsupported", "NotSupportedError")); },
    },
  };
  globalThis.screen = { width: 1280, height: 720, availWidth: 1280, availHeight: 720, colorDepth: 24 };
  globalThis.performance = {
    now() { return Date.now() - perfEpoch; },
    timeOrigin: Date.now(),
  };
  const perfEpoch = Date.now();
  globalThis.console = {
    log() {},
    info() {},
    warn() {},
    error() {},
    debug() {},
    trace() {},
  };
  globalThis.fetch = guestFetch;
  globalThis.Headers = Headers;
  globalThis.Request = class Request {
    constructor(url, init) {
      this.url = String(url);
      this.method = (init && init.method) || "GET";
      this.headers = new Headers(init && init.headers);
    }
  };
  globalThis.Response = Response;
  globalThis.XMLHttpRequest = XMLHttpRequest;
  globalThis.AbortController = class AbortController {
    constructor() {
      const sig = new EventTarget();
      sig.aborted = false;
      this.signal = sig;
    }
    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.dispatchEvent(new Event("abort"));
    }
  };
  globalThis.setTimeout = guestSetTimeout;
  globalThis.clearTimeout = guestClearTimeout;
  globalThis.setInterval = guestSetInterval;
  globalThis.clearInterval = guestClearInterval;
  globalThis.requestAnimationFrame = guestRequestAnimationFrame;
  globalThis.cancelAnimationFrame = guestCancelAnimationFrame;
  globalThis.queueMicrotask = guestQueueMicrotask;
  globalThis.getComputedStyle = function(el) {
    const obj = el && el.nodeType === 1 ? computeEffectiveStyleObj(el) : _Object_create(null);
    return new Proxy(obj, {
      get(target, prop) {
        if (typeof prop === "symbol") return undefined;
        if (prop === "getPropertyValue") return (p) => target[kebabCase(p)] || "";
        return target[kebabCase(prop)] || "";
      },
    });
  };
  globalThis.matchMedia = function(q) {
    return { matches: false, media: String(q || ""), addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
  };
  globalThis.scrollTo = function(x, y) {
    if (typeof x === "object" && x !== null) {
      scrollPos = { x: Number(x.left || 0), y: Number(x.top || 0) };
    } else {
      scrollPos = { x: Number(x || 0), y: Number(y || 0) };
    }
    layoutDirty = true;
    queueObserverFlush();
  };
  globalThis.scrollBy = function(x, y) {
    globalThis.scrollTo(scrollPos.x + Number(x || 0), scrollPos.y + Number(y || 0));
  };
  _Object_defineProperty(globalThis, "scrollX", { get() { return scrollPos.x; } });
  _Object_defineProperty(globalThis, "scrollY", { get() { return scrollPos.y; } });
  _Object_defineProperty(globalThis, "pageXOffset", { get() { return scrollPos.x; } });
  _Object_defineProperty(globalThis, "pageYOffset", { get() { return scrollPos.y; } });
  _Object_defineProperty(globalThis, "innerWidth", { get() { return viewportState.width; } });
  _Object_defineProperty(globalThis, "innerHeight", { get() { return viewportState.height; } });
  _Object_defineProperty(globalThis, "devicePixelRatio", { get() { return viewportState.deviceScaleFactor; } });

  globalThis.DOMParser = class DOMParser {
    parseFromString(str) {
      const d = new Document();
      const frag = parseHtmlToFragment(String(str || ""), false);
      const html = createElementByTag("html");
      html.appendChild(frag);
      d.documentElement = html;
      d.head = querySelectorIn(html, "head");
      d.body = querySelectorIn(html, "body");
      return d;
    }
  };
  globalThis.atob = (s) => callHost("atob", String(s));
  globalThis.btoa = (s) => callHost("btoa", String(s));
  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;
  globalThis.URL = _URL;
  globalThis.URLSearchParams = _URLSearchParams;

  globalThis.EventTarget = EventTarget;
  globalThis.Node = Node;
  globalThis.CharacterData = CharacterData;
  globalThis.Text = Text;
  globalThis.Comment = Comment;
  globalThis.DocumentFragment = DocumentFragment;
  globalThis.Element = Element;
  globalThis.HTMLElement = HTMLElement;
  globalThis.HTMLInputElement = HTMLInputElement;
  globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
  globalThis.HTMLSelectElement = HTMLSelectElement;
  globalThis.HTMLOptionElement = HTMLOptionElement;
  globalThis.HTMLFormElement = HTMLFormElement;
  globalThis.HTMLAnchorElement = HTMLAnchorElement;
  globalThis.HTMLButtonElement = HTMLButtonElement;
  globalThis.HTMLCanvasElement = HTMLCanvasElement;
  globalThis.HTMLScriptElement = HTMLScriptElement;
  globalThis.HTMLStyleElement = HTMLStyleElement;
  globalThis.HTMLImageElement = HTMLImageElement;
  globalThis.Document = Document;
  globalThis.Window = Window;
  globalThis.DOMException = DOMException;
  globalThis.Event = Event;
  globalThis.CustomEvent = CustomEvent;
  globalThis.UIEvent = UIEvent;
  globalThis.MouseEvent = MouseEvent;
  globalThis.PointerEvent = PointerEvent;
  globalThis.KeyboardEvent = KeyboardEvent;
  globalThis.InputEvent = InputEvent;
  globalThis.FocusEvent = FocusEvent;
  globalThis.PopStateEvent = PopStateEvent;
  globalThis.HashChangeEvent = HashChangeEvent;
  globalThis.ErrorEvent = ErrorEvent;
  globalThis.MutationObserver = MutationObserver;
  globalThis.ResizeObserver = ResizeObserver;
  globalThis.IntersectionObserver = IntersectionObserver;

  globalThis.RTCPeerConnection = function RTCPeerConnection() {
    runtimeSignals.webrtcUsed = true;
    throw new DOMException("RTCPeerConnection requires full browser", "NotSupportedError");
  };
  globalThis.PaymentRequest = function PaymentRequest() {
    runtimeSignals.paymentUsed = true;
    throw new DOMException("PaymentRequest requires full browser", "NotSupportedError");
  };

  globalThis.addEventListener = win.addEventListener.bind(win);
  globalThis.removeEventListener = win.removeEventListener.bind(win);
  globalThis.dispatchEvent = win.dispatchEvent.bind(win);
  win.document = doc;
  win.location = locationObj;
  win.history = historyObj;
  win.localStorage = localStorageApi;
  win.sessionStorage = sessionStorageApi;
  win.navigator = globalThis.navigator;
  win.performance = globalThis.performance;
  win.fetch = guestFetch;
  win.setTimeout = guestSetTimeout;
  win.clearTimeout = guestClearTimeout;
  win.setInterval = guestSetInterval;
  win.clearInterval = guestClearInterval;
  win.requestAnimationFrame = guestRequestAnimationFrame;
  win.cancelAnimationFrame = guestCancelAnimationFrame;
  win.getComputedStyle = globalThis.getComputedStyle;
  win.scrollTo = globalThis.scrollTo;
  win.scrollBy = globalThis.scrollBy;

  // -------------------------------------------------------------------------
  // Interaction & React/Vue Control Helpers
  // -------------------------------------------------------------------------
  function computeCssPathFor(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const m = nodeMeta.get(cur);
      let seg = m.lowerTag;
      if (cur.id) {
        seg += "#" + cur.id;
        parts.unshift(seg);
        break;
      }
      if (cur.parentElement) {
        const sameTag = cur.parentElement.children.filter((c) => nodeMeta.get(c).lowerTag === m.lowerTag);
        if (sameTag.length > 1) {
          seg += ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(seg);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  function resolveLabelText(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return normalizeWs(aria);
    if (el.id) {
      const lbl = doc.querySelector('label[for="' + el.id.replace(/"/g, '\\"') + '"]');
      if (lbl) return normalizeWs(lbl.textContent);
    }
    const anc = el.closest("label");
    if (anc) return normalizeWs(anc.textContent);
    return normalizeWs(el.getAttribute("placeholder") || el.getAttribute("name") || "");
  }

  function isSensitiveField(el) {
    const t = (el.getAttribute("type") || "").toLowerCase();
    if (t === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return /\b(?:current-password|new-password|password|one-time-code)\b/.test(ac);
  }

  function recordDirtyInput(el, inputType, val) {
    const cssPath = computeCssPathFor(el);
    const role = el.getAttribute("role") || (
      inputType === "select" ? "combobox" :
      inputType === "checkbox" ? "checkbox" :
      inputType === "radio" ? "radio" : "textbox"
    );
    const labelText = resolveLabelText(el);
    const draft = {
      stableAnchor: {
        ...(el.id ? { id: el.id } : {}),
        ...(el.getAttribute("name") ? { name: el.getAttribute("name") } : {}),
        role,
        ...(labelText ? { labelText } : {}),
        cssPath,
      },
      inputType,
      value: val,
      ...(isSensitiveField(el) ? { isSensitive: true } : {}),
    };
    if (!dirtyInputs.has(cssPath)) dirtyOrder.push(cssPath);
    dirtyInputs.set(cssPath, draft);
  }

  function setNativeControlValue(el, newVal) {
    const lowerTag = nodeMeta.get(el).lowerTag;
    const proto = lowerTag === "textarea"
      ? HTMLTextAreaElement.prototype
      : lowerTag === "select"
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = _Object_getOwnPropertyDescriptor(proto, "value");
    const prevVal = el.value;
    if (desc && desc.set) {
      desc.set.call(el, String(newVal));
    } else {
      el.value = String(newVal);
    }
    if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
      el._valueTracker.setValue(String(prevVal));
    }
  }

  function setNativeControlChecked(el, checked) {
    const desc = _Object_getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked");
    const prev = Boolean(el.checked);
    if (desc && desc.set) {
      desc.set.call(el, Boolean(checked));
    } else {
      el.checked = Boolean(checked);
    }
    if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
      el._valueTracker.setValue(String(prev));
    }
  }

  function dispatchSyntheticClick(el) {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const mouseInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: win };
    el.dispatchEvent(new PointerEvent("pointerdown", mouseInit));
    el.dispatchEvent(new MouseEvent("mousedown", mouseInit));
    if (typeof el.focus === "function") el.focus();
    el.dispatchEvent(new PointerEvent("pointerup", mouseInit));
    el.dispatchEvent(new MouseEvent("mouseup", mouseInit));
    const clickEv = new MouseEvent("click", mouseInit);
    el.dispatchEvent(clickEv);

    if (!clickEv.defaultPrevented) {
      const m = nodeMeta.get(el);
      if (m.lowerTag === "input") {
        const t = el.type;
        if (t === "checkbox") {
          setNativeControlChecked(el, !el.checked);
          recordDirtyInput(el, "checkbox", el.checked);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (t === "radio") {
          if (el.name && doc.documentElement) {
            const radios = doc.querySelectorAll('input[type="radio"][name="' + el.name.replace(/"/g, '\\"') + '"]');
            for (const r of radios) { if (r !== el) setNativeControlChecked(r, false); }
          }
          setNativeControlChecked(el, true);
          recordDirtyInput(el, "radio", true);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (t === "submit" && el.form) {
          el.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        }
      } else if (m.lowerTag === "button" && el.type === "submit" && el.form) {
        el.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
    }
    return clickEv;
  }

  // -------------------------------------------------------------------------
  // Serialization for Host
  // -------------------------------------------------------------------------
  function serializeDomNode(el) {
    const m = nodeMeta.get(el);
    const styleObj = computeEffectiveStyleObj(el);
    const attrsObj = _Object_create(null);
    for (const [k, v] of m.attrs.entries()) attrsObj[k] = v;

    let directText = "";
    const childList = [];
    for (let i = 0; i < el.childNodes.length; i++) {
      const c = el.childNodes[i];
      if (c.nodeType === 3) {
        directText += c.nodeValue;
      } else if (c.nodeType === 1) {
        childList.push(serializeDomNode(c));
      }
    }

    const tag = m.lowerTag;
    let val;
    let checked;
    if (tag === "input") {
      val = el.value;
      if (el.type === "checkbox" || el.type === "radio") checked = el.checked;
    } else if (tag === "textarea" || tag === "select") {
      val = el.value;
    }

    return {
      uid: m.uid,
      tag,
      role: el.getAttribute("role") || undefined,
      cssPath: computeCssPathFor(el),
      text: normalizeWs(el.textContent),
      directText: normalizeWs(directText),
      style: styleObj,
      attrs: attrsObj,
      ...(val !== undefined ? { value: String(val) } : {}),
      ...(checked !== undefined ? { checked: Boolean(checked) } : {}),
      ...(el.hasAttribute("disabled") ? { disabled: true } : {}),
      ...(tag === "input" || tag === "textarea" || tag === "select" ? { labelText: resolveLabelText(el) } : {}),
      ...(m.taintOrigins ? { taintOrigins: _Array_from(m.taintOrigins) } : {}),
      children: childList,
    };
  }

  function serializeLayoutTree(el) {
    const m = nodeMeta.get(el);
    const styleObj = computeEffectiveStyleObj(el);
    const attrsObj = _Object_create(null);
    for (const [k, v] of m.attrs.entries()) attrsObj[k] = v;
    let directText = "";
    const children = [];
    for (let i = 0; i < el.childNodes.length; i++) {
      const c = el.childNodes[i];
      if (c.nodeType === 3) directText += c.nodeValue;
      else if (c.nodeType === 1) children.push(serializeLayoutTree(c));
    }
    return {
      uid: m.uid,
      tag: m.lowerTag,
      ...(el.getAttribute("role") ? { role: el.getAttribute("role") } : {}),
      cssPath: computeCssPathFor(el),
      ...(normalizeWs(directText) ? { text: normalizeWs(directText) } : {}),
      style: styleObj,
      attrs: attrsObj,
      children,
    };
  }

  function buildFullExport() {
    const ls = [];
    for (const [name, value] of localStorageMap.entries()) ls.push({ name, value });
    const ss = [];
    for (const [name, value] of sessionStorageMap.entries()) ss.push({ name, value });
    const cookies = [];
    for (const c of cookieMirror.values()) cookies.push({ ...c });
    const dirty = [];
    for (const k of dirtyOrder) {
      const item = dirtyInputs.get(k);
      if (item) dirty.push(item);
    }
    return {
      url: currentUrlStr,
      title: doc.title,
      referrer: currentReferrer,
      historyStack: historyStack.slice(),
      scrollPosition: { ...scrollPos },
      focusedCssPath: activeElementNode && activeElementNode !== doc.body ? computeCssPathFor(activeElementNode) : undefined,
      localStorage: ls,
      sessionStorage: ss,
      nonHttpOnlyCookies: cookies,
      dirtyInputs: dirty,
      softNavigated,
      lastMutationAtMs,
      mutationCount,
      runtimeSignals: {
        ...runtimeSignals,
        uncaughtErrors: runtimeSignals.uncaughtErrors.slice(),
      },
      thirdPartyTexts: thirdPartyTexts.slice(),
      root: doc.documentElement ? serializeDomNode(doc.documentElement) : undefined,
    };
  }

  function findElementByAnchor(anchor) {
    if (!doc.documentElement || !anchor) return null;
    if (anchor.id) {
      const byId = doc.getElementById(anchor.id);
      if (byId) return byId;
    }
    if (anchor.name) {
      const byName = doc.querySelector('[name="' + String(anchor.name).replace(/"/g, '\\"') + '"]');
      if (byName) return byName;
    }
    if (anchor.labelText) {
      const controls = doc.querySelectorAll("input, textarea, select");
      const wanted = anchor.labelText.toLowerCase();
      for (const el of controls) {
        if (resolveLabelText(el).toLowerCase() === wanted) return el;
      }
    }
    if (anchor.cssPath) {
      try {
        const byCss = doc.querySelector(anchor.cssPath);
        if (byCss) return byCss;
      } catch {}
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Host-Driven Command Entry Point (runs inside vm.Script timeout!)
  // -------------------------------------------------------------------------
  const driverSym = Symbol.for("__cairn_driver_entry");
  function dispatchDriverCommand() {
    const task = callHost("pullTask", null);
    if (!task) return null;

    switch (task.op) {
      case "preHydrate": {
        const p = task.payload;
        if (p.viewport) viewportState = { ...p.viewport };
        if (p.referrer !== undefined) currentReferrer = p.referrer || "";
        if (_Array_isArray(p.historyStack)) {
          historyStack = p.historyStack.slice();
          historyIndex = historyStack.length - 1;
        }
        cookieMirror.clear();
        for (const c of p.nonHttpOnlyCookies || []) {
          cookieMirror.set(c.name, { name: c.name, value: c.value, path: c.path || "/" });
        }
        localStorageMap.clear();
        sessionStorageMap.clear();
        if (p.originStorage) {
          for (const item of p.originStorage.localStorage || []) {
            localStorageMap.set(item.name, item.value);
          }
          for (const item of p.originStorage.sessionStorage || []) {
            sessionStorageMap.set(item.name, item.value);
          }
        }
        return _JSON_stringify({ ok: true });
      }

      case "loadHtml": {
        const p = task.payload;
        currentUrlStr = p.url;
        if (p.referrer !== undefined) currentReferrer = p.referrer || "";
        if (p.userAgent) userAgentStr = p.userAgent;
        if (p.viewport) viewportState = { ...p.viewport };
        cookieMirror.clear();
        for (const c of p.nonHttpOnlyCookies || []) {
          cookieMirror.set(c.name, { name: c.name, value: c.value, path: c.path || "/" });
        }
        if (p.originStorage) {
          localStorageMap.clear();
          sessionStorageMap.clear();
          for (const item of p.originStorage.localStorage || []) {
            localStorageMap.set(item.name, item.value);
          }
          for (const item of p.originStorage.sessionStorage || []) {
            sessionStorageMap.set(item.name, item.value);
          }
        }
        if (_Array_isArray(p.historyStack) && p.historyStack.length > 0) {
          historyStack = p.historyStack.slice();
          historyIndex = historyStack.length - 1;
        } else {
          historyStack = [{ url: currentUrlStr, title: "" }];
          historyIndex = 0;
        }
        dirtyInputs.clear();
        dirtyOrder.length = 0;
        softNavigated = false;
        scrollPos = { x: 0, y: 0 };
        layoutDirty = true;
        cssDirty = true;
        documentReadyState = "loading";

        const collectedScripts = [];
        parsingInitialHtml = true;
        try {
          const frag = parseHtmlToFragment(p.html || "", collectedScripts);
          doc.childNodes.length = 0;
          doc._cachedTitle = null;
          let htmlEl = null;
          for (const c of frag.childNodes) {
            if (c.nodeType === 1 && nodeMeta.get(c).lowerTag === "html") {
              htmlEl = c;
              break;
            }
          }
          if (!htmlEl) {
            htmlEl = createElementByTag("html");
            for (const c of frag.childNodes.slice()) htmlEl.appendChild(c);
          }
          htmlEl.parentNode = doc;
          doc.childNodes.push(htmlEl);
          doc.documentElement = htmlEl;
          let headEl = querySelectorIn(htmlEl, "head");
          if (!headEl) {
            headEl = createElementByTag("head");
            htmlEl.insertBefore(headEl, htmlEl.firstChild);
          }
          let bodyEl = querySelectorIn(htmlEl, "body");
          if (!bodyEl) {
            bodyEl = createElementByTag("body");
            for (const c of htmlEl.childNodes.slice()) {
              if (c !== headEl) bodyEl.appendChild(c);
            }
            htmlEl.appendChild(bodyEl);
          }
          doc.head = headEl;
          doc.body = bodyEl;
          activeElementNode = bodyEl;
          if (historyStack[historyIndex]) historyStack[historyIndex].title = doc.title;
        } finally {
          parsingInitialHtml = false;
        }
        lastMutationAtMs = Date.now();
        return _JSON_stringify({ scripts: collectedScripts });
      }

      case "setCurrentScript": {
        const uid = task.payload && task.payload.uid;
        currentScriptNode = uid ? (uidToNode.get(uid) || null) : null;
        return _JSON_stringify({ ok: true });
      }

      case "dispatchScriptError": {
        const uid = task.payload && task.payload.uid;
        const el = uid ? uidToNode.get(uid) : null;
        if (el) el.dispatchEvent(new Event("error"));
        return _JSON_stringify({ ok: true });
      }

      case "dispatchLoadEvents": {
        documentReadyState = "interactive";
        doc.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
        documentReadyState = "complete";
        win.dispatchEvent(new Event("load", { bubbles: false }));
        flushObservers();
        return _JSON_stringify({ ok: true });
      }

      case "pullDynamicScripts": {
        const out = dynamicScriptQueue.splice(0, dynamicScriptQueue.length);
        return _JSON_stringify(out);
      }

      case "fireTimer": {
        const id = task.payload.id;
        const entry = pendingTimers.get(id);
        if (!entry) return _JSON_stringify({ fired: false });
        if (!entry.interval) pendingTimers.delete(id);
        try {
          if (typeof entry.fn === "function") {
            entry.fn.apply(win, entry.args);
          } else if (typeof entry.fn === "string") {
            (0, eval)(entry.fn);
          }
        } catch (err) {
          runtimeSignals.uncaughtErrors.push(String(err && err.message ? err.message : err));
        }
        flushObservers();
        return _JSON_stringify({ fired: true });
      }

      case "fireRaf": {
        const ids = task.payload.ids || [];
        const ts = Date.now() - perfEpoch;
        for (let i = 0; i < ids.length; i++) {
          const fn = rafCallbacks.get(ids[i]);
          rafCallbacks.delete(ids[i]);
          if (typeof fn === "function") {
            try { fn.call(win, ts); }
            catch (err) { runtimeSignals.uncaughtErrors.push(String(err && err.message ? err.message : err)); }
          }
        }
        flushObservers();
        return _JSON_stringify({ ok: true });
      }

      case "resolveFetch": {
        const { reqId, res } = task.payload;
        const entry = pendingFetches.get(reqId);
        if (!entry) return _JSON_stringify({ ok: false });
        pendingFetches.delete(reqId);
        if (!res.ok) {
          entry.reject(new _Error(res.error || "Network fetch failed"));
          return _JSON_stringify({ ok: true });
        }
        for (const c of res.nonHttpOnlyCookies || []) {
          cookieMirror.set(c.name, { name: c.name, value: c.value, path: c.path || "/" });
        }
        let origin3p = null;
        if (res.isThirdParty && res.url) {
          try { origin3p = new _URL(res.url).origin; } catch {}
        }
        if (origin3p && res.body) {
          thirdPartyTexts.push({ origin: origin3p, text: String(res.body).slice(0, 2000) });
        }
        activeThirdPartyOrigin = origin3p;
        try {
          const response = new Response(res.body || "", {
            status: res.status || 200,
            url: res.url || "",
            headers: res.headers || {},
          });
          entry.resolve(response);
        } finally {
          // NOTE: microtaskMode: "afterEvaluate" runs .then() before returning,
          // so clear activeThirdPartyOrigin after microtasks via queueMicrotask
          _Promise.resolve().then(() => { activeThirdPartyOrigin = null; });
        }
        return _JSON_stringify({ ok: true });
      }

      case "recordUncaught": {
        runtimeSignals.uncaughtErrors.push(String(task.payload.message || "Error"));
        return _JSON_stringify({ ok: true });
      }

      case "flushObservers": {
        flushObservers();
        let hasPendingObservers = microtaskFlushQueued;
        if (!hasPendingObservers) {
          for (const obs of mutationObservers) {
            if (obs._records.length > 0) {
              hasPendingObservers = true;
              break;
            }
          }
        }
        return _JSON_stringify({ ok: true, mutationCount, hasPendingObservers });
      }

      case "exportState": {
        return _JSON_stringify(buildFullExport());
      }

      case "performAct": {
        const { cmd, uid } = task.payload;
        if (cmd.kind === "scroll") {
          const dy = Number(cmd.value !== undefined ? cmd.value : 400);
          scrollPos = { x: scrollPos.x, y: _Math.max(0, scrollPos.y + (Number.isFinite(dy) ? dy : 400)) };
          layoutDirty = true;
          flushObservers();
          return _JSON_stringify({ ok: true, detail: "Scrolled to y=" + scrollPos.y });
        }
        const el = uid ? uidToNode.get(uid) : null;
        if (!el) return _JSON_stringify({ ok: false, detail: "Element not found in DOM" });
        if (el.hasAttribute("disabled")) return _JSON_stringify({ ok: false, detail: "Target is disabled" });

        if (cmd.kind === "fill" || cmd.kind === "select" || cmd.kind === "check") {
          const lowerTag = nodeMeta.get(el).lowerTag;
          const t = lowerTag === "input" ? el.type : lowerTag;
          if (cmd.kind === "check" || t === "checkbox" || t === "radio") {
            const nextChecked = cmd.value !== undefined ? Boolean(cmd.value) : !el.checked;
            if (t === "radio" && nextChecked && el.name && doc.documentElement) {
              const radios = doc.querySelectorAll('input[type="radio"][name="' + el.name.replace(/"/g, '\\"') + '"]');
              for (const r of radios) { if (r !== el) setNativeControlChecked(r, false); }
            }
            setNativeControlChecked(el, nextChecked);
            const itype = t === "radio" ? "radio" : "checkbox";
            recordDirtyInput(el, itype, nextChecked);
            if (typeof el.focus === "function") el.focus();
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            flushObservers();
            return _JSON_stringify({ ok: true, detail: "Updated " + itype + " to " + nextChecked });
          }
          const strVal = String(cmd.value !== undefined ? cmd.value : "");
          if (typeof el.focus === "function") el.focus();
          setNativeControlValue(el, strVal);
          const itype = lowerTag === "select" ? "select" : "text";
          recordDirtyInput(el, itype, strVal);
          el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: strVal }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          flushObservers();
          return _JSON_stringify({ ok: true, detail: "Updated " + itype + " value" });
        }

        if (cmd.kind === "click") {
          const clickEv = dispatchSyntheticClick(el);
          flushObservers();
          let navigateTo = null;
          if (!clickEv.defaultPrevented && nodeMeta.get(el).lowerTag === "a") {
            const rawHref = el.getAttribute("href") || "";
            if (rawHref && !/^javascript:/i.test(rawHref.trim())) {
              if (rawHref.startsWith("#")) {
                locationObj.hash = rawHref;
              } else {
                navigateTo = el.href;
              }
            }
          }
          return _JSON_stringify({ ok: true, detail: "Clicked element", navigateTo });
        }

        if (cmd.kind === "submit") {
          const form = nodeMeta.get(el).lowerTag === "form" ? el : el.closest("form");
          if (form) {
            form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            flushObservers();
            return _JSON_stringify({ ok: true, detail: "Submitted form" });
          }
          return _JSON_stringify({ ok: false, detail: "No enclosing form" });
        }

        if (cmd.kind === "press") {
          const key = String(cmd.key || cmd.value || "Enter");
          const evInit = { bubbles: true, cancelable: true, key };
          el.dispatchEvent(new KeyboardEvent("keydown", evInit));
          el.dispatchEvent(new KeyboardEvent("keypress", evInit));
          el.dispatchEvent(new KeyboardEvent("keyup", evInit));
          if (key === "Enter" && nodeMeta.get(el).lowerTag === "input") {
            const f = el.closest("form");
            if (f) f.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
          }
          flushObservers();
          return _JSON_stringify({ ok: true, detail: "Pressed " + key });
        }
        return _JSON_stringify({ ok: false, detail: "Unsupported action: " + cmd.kind });
      }

      case "replayDraft": {
        const draft = task.payload.draft;
        if (!draft) return _JSON_stringify({ ok: true });
        if (draft.scrollPosition) {
          scrollPos = { x: Number(draft.scrollPosition.x || 0), y: Number(draft.scrollPosition.y || 0) };
          layoutDirty = true;
        }
        for (const item of draft.dirtyInputs || []) {
          const el = findElementByAnchor(item.stableAnchor);
          if (!el) continue;
          if (item.inputType === "checkbox" || item.inputType === "radio") {
            setNativeControlChecked(el, Boolean(item.value));
            recordDirtyInput(el, item.inputType, Boolean(item.value));
          } else {
            const val = _Array_isArray(item.value) ? item.value[0] || "" : String(item.value);
            setNativeControlValue(el, val);
            recordDirtyInput(el, item.inputType, val);
          }
          el.dispatchEvent(new InputEvent("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        if (draft.focusedSelector && doc.documentElement) {
          try {
            const f = doc.querySelector(draft.focusedSelector);
            if (f && typeof f.focus === "function") f.focus();
          } catch {}
        }
        flushObservers();
        return _JSON_stringify({ ok: true });
      }

      case "evaluate": {
        const { expression, arg } = task.payload;
        let val;
        if (arg !== undefined) {
          const fn = (0, eval)("(" + expression + ")");
          val = typeof fn === "function" ? fn(arg) : fn;
        } else {
          val = (0, eval)(expression);
        }
        return _JSON_stringify({ value: val === undefined ? null : val });
      }

      case "exportForkState": {
        function exportForkDomNode(n) {
          if (n.nodeType === 3 || n.nodeType === 8) {
            return { nt: n.nodeType, nv: n.nodeValue };
          }
          const m = nodeMeta.get(n);
          const attrs = [];
          if (m && m.attrs) {
            for (const [k, v] of m.attrs.entries()) attrs.push([k, v]);
          }
          const styleMap = [];
          if (m && m.styleMap) {
            for (const [k, v] of m.styleMap.entries()) styleMap.push([k, v]);
          }
          const children = [];
          for (let i = 0; i < n.childNodes.length; i++) {
            children.push(exportForkDomNode(n.childNodes[i]));
          }
          const obj = {
            nt: 1,
            tag: m.lowerTag,
            uid: m.uid,
            attrs,
            styleMap,
            children,
          };
          if (m.internalValue !== undefined) obj.iv = m.internalValue;
          if (m.valueDirty) obj.vd = true;
          if (m.internalChecked !== undefined) obj.ic = m.internalChecked;
          if (m.checkedDirty) obj.cd = true;
          if (m.internalSelected !== undefined) obj.is = m.internalSelected;
          if (m.scriptExecuted) obj.se = true;
          if (m.taintOrigins && m.taintOrigins.size > 0) {
            obj.to = _Array_from(m.taintOrigins);
          }
          return obj;
        }

        const ls = [];
        for (const [k, v] of localStorageMap.entries()) ls.push([k, v]);
        const ss = [];
        for (const [k, v] of sessionStorageMap.entries()) ss.push([k, v]);
        const ck = [];
        for (const c of cookieMirror.values()) ck.push({ ...c });
        const dirty = [];
        for (const k of dirtyOrder) {
          const item = dirtyInputs.get(k);
          if (item) dirty.push([k, item]);
        }
        return _JSON_stringify({
          currentUrlStr,
          currentReferrer,
          userAgentStr,
          viewportState: { ...viewportState },
          historyStack: historyStack.slice(),
          historyIndex,
          scrollPos: { ...scrollPos },
          documentReadyState,
          lastMutationAtMs,
          mutationCount,
          softNavigated,
          nextUid,
          focusedUid: activeElementNode ? (nodeMeta.get(activeElementNode)?.uid || null) : null,
          cachedTitle: doc._cachedTitle,
          localStorage: ls,
          sessionStorage: ss,
          cookieMirror: ck,
          dirtyInputs: dirty,
          thirdPartyTexts: thirdPartyTexts.slice(),
          runtimeSignals: {
            ...runtimeSignals,
            uncaughtErrors: runtimeSignals.uncaughtErrors.slice(),
          },
          domTree: doc.documentElement ? exportForkDomNode(doc.documentElement) : null,
        });
      }

      case "restoreForkState": {
        const s = task.payload;
        forkRebindMode = true;
        currentUrlStr = s.currentUrlStr;
        currentReferrer = s.currentReferrer || "";
        if (s.userAgentStr) userAgentStr = s.userAgentStr;
        if (s.viewportState) viewportState = { ...s.viewportState };
        historyStack = _Array_isArray(s.historyStack) ? s.historyStack.slice() : [];
        historyIndex = typeof s.historyIndex === "number" ? s.historyIndex : historyStack.length - 1;
        scrollPos = s.scrollPos ? { ...s.scrollPos } : { x: 0, y: 0 };
        documentReadyState = s.documentReadyState || "complete";
        lastMutationAtMs = s.lastMutationAtMs || Date.now();
        mutationCount = s.mutationCount || 0;
        softNavigated = Boolean(s.softNavigated);

        cookieMirror.clear();
        for (const c of s.cookieMirror || []) {
          cookieMirror.set(c.name, { name: c.name, value: c.value, path: c.path || "/" });
        }
        localStorageMap.clear();
        for (const [k, v] of s.localStorage || []) localStorageMap.set(k, v);
        sessionStorageMap.clear();
        for (const [k, v] of s.sessionStorage || []) sessionStorageMap.set(k, v);

        thirdPartyTexts.length = 0;
        for (const t of s.thirdPartyTexts || []) thirdPartyTexts.push({ ...t });

        if (s.runtimeSignals) {
          runtimeSignals.webglRequested = Boolean(s.runtimeSignals.webglRequested);
          runtimeSignals.canvas2dDraws = Number(s.runtimeSignals.canvas2dDraws || 0);
          runtimeSignals.largeCanvasCount = Number(s.runtimeSignals.largeCanvasCount || 0);
          runtimeSignals.credentialsUsed = Boolean(s.runtimeSignals.credentialsUsed);
          runtimeSignals.webrtcUsed = Boolean(s.runtimeSignals.webrtcUsed);
          runtimeSignals.paymentUsed = Boolean(s.runtimeSignals.paymentUsed);
          runtimeSignals.richEditorDetected = s.runtimeSignals.richEditorDetected;
          runtimeSignals.captchaDetected = s.runtimeSignals.captchaDetected;
          runtimeSignals.uncaughtErrors = _Array_isArray(s.runtimeSignals.uncaughtErrors)
            ? s.runtimeSignals.uncaughtErrors.slice()
            : [];
        }

        uidToNode.clear();
        doc.childNodes.length = 0;
        doc._cachedTitle = s.cachedTitle !== undefined ? s.cachedTitle : null;
        nextUid = _Math.max(nextUid, Number(s.nextUid || 1));

        function restoreForkDomNode(snap, parent) {
          if (snap.nt === 3) {
            const t = new Text(snap.nv || "");
            t.parentNode = parent;
            return t;
          }
          if (snap.nt === 8) {
            const c = new Comment(snap.nv || "");
            c.parentNode = parent;
            return c;
          }
          const el = createElementByTag(snap.tag);
          const m = nodeMeta.get(el);
          if (snap.uid) {
            uidToNode.delete(m.uid);
            m.uid = snap.uid;
            uidToNode.set(snap.uid, el);
          }
          for (const [k, v] of snap.attrs || []) {
            m.attrs.set(k, v);
            if (k.startsWith("on") && typeof el[k] !== "function") {
              el[k] = compileInlineAttrHandler(v, k.slice(2));
            }
          }
          for (const [k, v] of snap.styleMap || []) {
            m.styleMap.set(k, v);
          }
          if (snap.iv !== undefined) m.internalValue = snap.iv;
          if (snap.vd) m.valueDirty = true;
          if (snap.ic !== undefined) m.internalChecked = snap.ic;
          if (snap.cd) m.checkedDirty = true;
          if (snap.is !== undefined) m.internalSelected = snap.is;
          if (snap.se) m.scriptExecuted = true;
          if (snap.to && snap.to.length > 0) m.taintOrigins = new _Set(snap.to);
          el.parentNode = parent;
          for (const ch of snap.children || []) {
            el.childNodes.push(restoreForkDomNode(ch, el));
          }
          return el;
        }

        if (s.domTree) {
          const htmlEl = restoreForkDomNode(s.domTree, doc);
          doc.childNodes.push(htmlEl);
          doc.documentElement = htmlEl;
          doc.head = querySelectorIn(htmlEl, "head");
          doc.body = querySelectorIn(htmlEl, "body");
        } else {
          resetEmptyDocument();
        }
        activeElementNode = (s.focusedUid && uidToNode.get(s.focusedUid)) || doc.body;

        dirtyInputs.clear();
        dirtyOrder.length = 0;
        for (const [k, item] of s.dirtyInputs || []) {
          dirtyInputs.set(k, item);
          dirtyOrder.push(k);
        }

        layoutDirty = true;
        cssDirty = true;
        return _JSON_stringify({ ok: true });
      }

      case "endForkRebind": {
        const dispatchDcl = Boolean(task.payload && task.payload.dispatchDomContentLoaded);
        if (dispatchDcl) {
          try {
            doc.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
          } catch {}
        }
        forkRebindMode = false;
        return _JSON_stringify({ ok: true });
      }

      default:
        return null;
    }
  }

  _Object_defineProperty(globalThis, driverSym, {
    value: dispatchDriverCommand,
    enumerable: false,
    writable: false,
    configurable: false,
  });
})`;
}

let cachedBootstrapScript: vm.Script | null = null;
let cachedDriverScript: vm.Script | null = null;

function getBootstrapScript(): vm.Script {
  if (!cachedBootstrapScript) {
    cachedBootstrapScript = new vm.Script(buildGuestBootstrapSource(), {
      filename: "cairn://bootstrap",
    });
  }
  return cachedBootstrapScript;
}

function getDriverScript(): vm.Script {
  if (!cachedDriverScript) {
    cachedDriverScript = new vm.Script(
      `globalThis[Symbol.for("__cairn_driver_entry")]()`,
      { filename: "cairn://driver" },
    );
  }
  return cachedDriverScript;
}

interface BridgeTarget {
  session: WorkerSpaDomSession | null;
}

interface PrewarmedVmContext {
  ctx: vm.Context;
  bridgeTarget: BridgeTarget;
}

const VM_CONTEXT_POOL_SIZE = 12;
const vmContextPool: PrewarmedVmContext[] = [];
let replenishTimer: ReturnType<typeof setTimeout> | null = null;

function createBootstrappedContext(
  scriptTimeoutMs: number,
  session: WorkerSpaDomSession | null,
): PrewarmedVmContext {
  const ctx = vm.createContext(Object.create(null), {
    microtaskMode: "afterEvaluate",
    codeGeneration: { strings: true, wasm: false },
  });
  const bridgeTarget: BridgeTarget = { session };
  const hostBridge = Object.assign(Object.create(null), {
    call: (op: string, payloadJson: string): string => {
      const target = bridgeTarget.session;
      if (!target) {
        return JSON.stringify({ ok: false, error: "Detached VM context" });
      }
      try {
        const payload = payloadJson ? JSON.parse(payloadJson) : null;
        const data = target.handleBridgeCallInternal(op, payload);
        return JSON.stringify({ ok: true, data });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ ok: false, error: msg });
      }
    },
  });
  const installFn = getBootstrapScript().runInContext(ctx, {
    timeout: Math.max(scriptTimeoutMs, 2000),
  }) as (bridge: unknown) => void;
  installFn(hostBridge);
  return { ctx, bridgeTarget };
}

function schedulePoolReplenish(scriptTimeoutMs: number, delayMs = 25): void {
  if (vmContextPool.length >= VM_CONTEXT_POOL_SIZE) {
    return;
  }
  if (replenishTimer) {
    clearTimeout(replenishTimer);
    replenishTimer = null;
  }
  replenishTimer = setTimeout(() => {
    replenishTimer = null;
    if (vmContextPool.length < VM_CONTEXT_POOL_SIZE) {
      try {
        vmContextPool.push(createBootstrappedContext(scriptTimeoutMs, null));
      } catch {
        return;
      }
      if (vmContextPool.length < VM_CONTEXT_POOL_SIZE) {
        schedulePoolReplenish(scriptTimeoutMs, delayMs);
      }
    }
  }, delayMs);
  replenishTimer.unref();
}

export function prewarmVmContextPool(scriptTimeoutMs = 1500): void {
  getBootstrapScript();
  getDriverScript();
  schedulePoolReplenish(scriptTimeoutMs, 2);
}

interface ExecutedScriptEntry {
  uid: string;
  code: string;
  filename: string;
  compiledScript: vm.Script;
}

export interface WorkerForkSnapshot {
  guestState: Record<string, unknown>;
  currentUrl: string;
  lastStatus: number;
  lastHeaders: Record<string, string>;
  lastRawHtml: string;
  epoch: number;
  epochHistory: Array<[number, SemanticNode[]]>;
  refByUid: Array<[string, number]>;
  nextRef: number;
  extraTaintManifest: TaintManifestEntry[];
  scriptTimedOut: boolean;
  executedScripts: ExecutedScriptEntry[];
}

interface SemanticTreeResult {
  nodes: SemanticNode[];
  cleanText: string;
  hiddenTaintedText: string[];
  taintFlags: TaintLabel[];
  taintManifest: TaintManifestEntry[];
  state: ExtractedDomState;
  layout: LayoutComputationResult;
  uidByCssPath: Map<string, string>;
  cssPathByUid: Map<string, string>;
}

export class WorkerSpaDomSession {
  private readonly opts: WorkerInitOptions;
  private ctx: vm.Context | null = null;
  private bridgeTarget: BridgeTarget | null = null;
  private driverScript: vm.Script;
  private pendingTask: { op: string; payload: unknown } | null = null;
  private activeTimers = new Map<
    number,
    {
      handle: ReturnType<typeof setTimeout>;
      isInterval: boolean;
      isShort: boolean;
    }
  >();
  private activeRafIds = new Set<number>();
  private activeFetches = new Map<number, Promise<void>>();
  private pendingDynamicScriptSignal = false;
  private wakeWaiters: Array<() => void> = [];

  private currentUrl = "about:blank";
  private lastStatus = 200;
  private lastHeaders: Record<string, string> = {};
  private lastRawHtml = "";
  private epoch = 0;
  private epochHistory = new Map<number, SemanticNode[]>();
  private refByUid = new Map<string, number>();
  private nextRef = 1;
  private extraTaintManifest: TaintManifestEntry[] = [];
  private scriptTimedOut = false;
  private lastLayout: LayoutComputationResult | null = null;
  private lastExportedState: ExtractedDomState | null = null;
  private lastBuiltTree: {
    includeLayout: boolean;
    result: SemanticTreeResult;
  } | null = null;
  private executedScripts: ExecutedScriptEntry[] = [];

  constructor(opts: WorkerInitOptions) {
    this.opts = opts;
    this.driverScript = getDriverScript();
    this.initContext();
  }

  private initContext(): void {
    this.clearTimersAndFetches();
    if (this.bridgeTarget) {
      this.bridgeTarget.session = null;
      this.bridgeTarget = null;
    }
    const pooled = vmContextPool.pop();
    if (pooled) {
      pooled.bridgeTarget.session = this;
      this.ctx = pooled.ctx;
      this.bridgeTarget = pooled.bridgeTarget;
      schedulePoolReplenish(this.opts.scriptTimeoutMs);
      return;
    }
    const created = createBootstrappedContext(this.opts.scriptTimeoutMs, this);
    this.ctx = created.ctx;
    this.bridgeTarget = created.bridgeTarget;
    schedulePoolReplenish(this.opts.scriptTimeoutMs);
  }

  private activeHostFetch: HostFetchFn | null = null;

  handleBridgeCallInternal(op: string, payload: any): unknown {
    return this.handleBridgeCall(op, payload);
  }

  private handleBridgeCall(op: string, payload: any): unknown {
    switch (op) {
      case "pullTask":
        return this.pendingTask;

      case "parseUrl": {
        const u = payload.base
          ? new URL(String(payload.input), String(payload.base))
          : new URL(String(payload.input));
        return {
          href: u.href,
          origin: u.origin,
          protocol: u.protocol,
          host: u.host,
          hostname: u.hostname,
          port: u.port,
          pathname: u.pathname,
          search: u.search,
          hash: u.hash,
        };
      }

      case "atob":
        return Buffer.from(String(payload ?? ""), "base64").toString("binary");

      case "btoa":
        return Buffer.from(String(payload ?? ""), "binary").toString("base64");

      case "computeLayout": {
        const tree = payload.tree as LayoutTreeNode;
        const viewport = payload.viewport as LayoutViewport;
        const layout = computeLayout2d(tree, viewport);
        this.lastLayout = layout;
        const compact: Record<
          string,
          {
            box: BoundingBox;
            offsetWidth: number;
            offsetHeight: number;
            offsetTop: number;
            offsetLeft: number;
          }
        > = Object.create(null);
        if (layout.nodes.size > 0) {
          for (const [uid, m] of layout.nodes.entries()) {
            compact[uid] = {
              box: m.box,
              offsetWidth: m.offsetWidth,
              offsetHeight: m.offsetHeight,
              offsetTop: m.offsetTop,
              offsetLeft: m.offsetLeft,
            };
          }
        } else {
          const domState = this.extractFallbackTreeMetrics(tree, viewport);
          for (const [uid, m] of domState.nodes.entries()) {
            compact[uid] = {
              box: m.box,
              offsetWidth: m.offsetWidth,
              offsetHeight: m.offsetHeight,
              offsetTop: m.offsetTop,
              offsetLeft: m.offsetLeft,
            };
          }
        }
        return compact;
      }

      case "scheduleTimer": {
        const id = Number(payload.id);
        const delayMs = Number(payload.delayMs || 0);
        const isInterval = Boolean(payload.isInterval);
        const isShort =
          !isInterval && delayMs <= this.opts.shortTimerThresholdMs;
        if (isInterval) {
          const handle = setInterval(
            () => {
              this.runTimer(id);
            },
            Math.max(10, delayMs),
          );
          handle.unref();
          this.activeTimers.set(id, {
            handle,
            isInterval: true,
            isShort: false,
          });
        } else {
          const handle = setTimeout(() => {
            this.activeTimers.delete(id);
            this.runTimer(id);
            this.notifyActivityChange();
          }, delayMs);
          handle.unref();
          this.activeTimers.set(id, { handle, isInterval: false, isShort });
        }
        return null;
      }

      case "clearTimer": {
        const id = Number(payload.id);
        const entry = this.activeTimers.get(id);
        if (entry) {
          if (entry.isInterval) clearInterval(entry.handle);
          else clearTimeout(entry.handle);
          this.activeTimers.delete(id);
          this.notifyActivityChange();
        }
        return null;
      }

      case "scheduleRaf": {
        const id = Number(payload.id);
        this.activeRafIds.add(id);
        return null;
      }

      case "cancelRaf": {
        const id = Number(payload.id);
        this.activeRafIds.delete(id);
        return null;
      }

      case "notifyDynamicScript": {
        this.pendingDynamicScriptSignal = true;
        this.notifyActivityChange();
        return null;
      }

      case "enqueueFetch": {
        const reqId = Number(payload.reqId);
        const fetchFn = this.activeHostFetch;
        if (!fetchFn) {
          throw new Error("Host fetch unavailable");
        }
        const p = (async () => {
          let res: WorkerHostFetchResponse;
          try {
            res = await fetchFn({
              url: String(payload.url),
              method: String(payload.method || "GET"),
              headers: (payload.headers as Record<string, string>) || {},
              body: payload.body,
              referrer: payload.referrer,
            });
          } catch (err: unknown) {
            res = {
              type: "host_fetch_res",
              reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
          if (this.ctx) {
            this.lastBuiltTree = null;
            this.lastExportedState = null;
            try {
              this.runDriver("resolveFetch", { reqId, res });
            } catch (err: unknown) {
              if (this.isTimeoutError(err)) {
                this.scriptTimedOut = true;
              }
              this.recordUncaughtInGuest(err);
            }
          }
          this.activeFetches.delete(reqId);
          this.notifyActivityChange();
        })();
        this.activeFetches.set(reqId, p);
        return null;
      }

      default:
        throw new Error(`Unknown bridge op: ${op}`);
    }
  }

  private extractFallbackTreeMetrics(
    root: LayoutTreeNode,
    viewport: LayoutViewport,
  ): LayoutComputationResult {
    const convert = (n: LayoutTreeNode): ExtractedDomNode => ({
      uid: n.uid,
      tag: n.tag,
      role: n.role,
      cssPath: n.cssPath ?? n.tag,
      text: n.text ?? "",
      directText: n.text ?? "",
      style: n.style,
      attrs: n.attrs ?? {},
      children: n.children.map(convert),
    });
    return computeStubFallbackLayout(convert(root), viewport);
  }

  private notifyActivityChange(): void {
    this.wake();
  }

  private wake(): void {
    const list = this.wakeWaiters.splice(0, this.wakeWaiters.length);
    for (const fn of list) fn();
  }

  private waitTick(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          const idx = this.wakeWaiters.indexOf(onWake);
          if (idx >= 0) this.wakeWaiters.splice(idx, 1);
          resolve();
        },
        Math.max(1, ms),
      );
      timer.unref();
      const onWake = () => {
        clearTimeout(timer);
        resolve();
      };
      this.wakeWaiters.push(onWake);
    });
  }

  private isTimeoutError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const code = (err as { code?: string }).code;
    const msg = (err as { message?: string }).message ?? "";
    return (
      code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ||
      msg.includes("Script execution timed out")
    );
  }

  private recordUncaughtInGuest(err: unknown): void {
    if (!this.ctx) return;
    const msg = err instanceof Error ? err.message : String(err);
    try {
      this.runDriver("recordUncaught", { message: msg });
    } catch {
      // ignore
    }
  }

  private runTimer(id: number): void {
    if (!this.ctx) return;
    this.lastBuiltTree = null;
    this.lastExportedState = null;
    try {
      this.runDriver("fireTimer", { id });
    } catch (err: unknown) {
      if (this.isTimeoutError(err)) {
        this.scriptTimedOut = true;
      }
      this.recordUncaughtInGuest(err);
    }
  }

  private runDriver<T = unknown>(op: string, payload: unknown): T {
    if (!this.ctx) throw new Error("Worker VM context not initialized");
    this.pendingTask = { op, payload };
    try {
      const raw = this.driverScript.runInContext(this.ctx, {
        timeout: this.opts.scriptTimeoutMs,
      }) as string | null;
      return raw ? (JSON.parse(raw) as T) : (undefined as T);
    } finally {
      this.pendingTask = null;
    }
  }

  private executeGuestCode(
    code: string,
    filename: string,
    scriptUid = "",
  ): void {
    if (!this.ctx) return;
    const trimmed = code.trim();
    if (!trimmed) return;
    const sourceToRun = trimmed;
    try {
      const script = new vm.Script(sourceToRun, { filename });
      this.executedScripts.push({
        uid: scriptUid,
        code: sourceToRun,
        filename,
        compiledScript: script,
      });
      script.runInContext(this.ctx, { timeout: this.opts.scriptTimeoutMs });
      return;
    } catch (err: unknown) {
      // Handle basic ESM syntax fallback (`export ...` or top-level `await`)
      const msg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof SyntaxError ||
        msg.includes("Unexpected token") ||
        msg.includes("Cannot use import statement") ||
        msg.includes("await is only valid")
      ) {
        let stripped = sourceToRun
          .replace(/^\s*export\s+default\s+/gm, "")
          .replace(
            /^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm,
            "",
          );
        if (/\bawait\b/.test(stripped)) {
          stripped = `(async () => {\n${stripped}\n})()`;
        }
        const retryScript = new vm.Script(stripped, { filename });
        this.executedScripts.push({
          uid: scriptUid,
          code: stripped,
          filename,
          compiledScript: retryScript,
        });
        retryScript.runInContext(this.ctx, {
          timeout: this.opts.scriptTimeoutMs,
        });
        return;
      }
      throw err;
    }
  }

  private clearTimersAndFetches(): void {
    for (const entry of this.activeTimers.values()) {
      if (entry.isInterval) clearInterval(entry.handle);
      else clearTimeout(entry.handle);
    }
    this.activeTimers.clear();
    this.activeRafIds.clear();
    this.activeFetches.clear();
    this.pendingDynamicScriptSignal = false;
    this.wake();
  }

  reset(): void {
    this.epoch = 0;
    this.epochHistory.clear();
    this.refByUid.clear();
    this.nextRef = 1;
    this.extraTaintManifest = [];
    this.scriptTimedOut = false;
    this.lastLayout = null;
    this.lastExportedState = null;
    this.lastBuiltTree = null;
    this.executedScripts = [];
    this.currentUrl = "about:blank";
    this.lastRawHtml = "";
    this.lastHeaders = {};
    this.lastStatus = 200;
    this.initContext();
  }

  dispose(): void {
    this.clearTimersAndFetches();
    this.lastBuiltTree = null;
    this.lastExportedState = null;
    if (this.bridgeTarget) {
      this.bridgeTarget.session = null;
      this.bridgeTarget = null;
    }
    this.ctx = null;
  }

  getEpoch(): number {
    return this.epoch;
  }

  exportForkSnapshot(): WorkerForkSnapshot {
    const guestState = this.runDriver<Record<string, unknown>>(
      "exportForkState",
      null,
    );
    return {
      guestState,
      currentUrl: this.currentUrl,
      lastStatus: this.lastStatus,
      lastHeaders: { ...this.lastHeaders },
      lastRawHtml: this.lastRawHtml,
      epoch: this.epoch,
      epochHistory: [...this.epochHistory.entries()].map(([ep, nodes]) => [
        ep,
        nodes.map((n) => ({ ...n })),
      ]),
      refByUid: [...this.refByUid.entries()],
      nextRef: this.nextRef,
      extraTaintManifest: this.extraTaintManifest.map((entry) => ({
        selectorOrTextHash: entry.selectorOrTextHash,
        labels: entry.labels.map((l) => ({ ...l })),
      })),
      scriptTimedOut: this.scriptTimedOut,
      executedScripts: this.executedScripts.slice(),
    };
  }

  restoreForkSnapshot(snap: WorkerForkSnapshot): void {
    if (!this.ctx) {
      this.initContext();
    }
    this.clearTimersAndFetches();
    this.currentUrl = snap.currentUrl;
    this.lastStatus = snap.lastStatus;
    this.lastHeaders = { ...snap.lastHeaders };
    this.lastRawHtml = snap.lastRawHtml;
    this.epoch = snap.epoch;
    this.epochHistory = new Map(
      snap.epochHistory.map(([ep, nodes]) => [
        ep,
        nodes.map((n) => ({ ...n })),
      ]),
    );
    this.refByUid = new Map(snap.refByUid);
    this.nextRef = snap.nextRef;
    this.extraTaintManifest = snap.extraTaintManifest.map((entry) => ({
      selectorOrTextHash: entry.selectorOrTextHash,
      labels: entry.labels.map((l) => ({ ...l })),
    }));
    this.scriptTimedOut = snap.scriptTimedOut;
    this.lastLayout = null;
    this.lastExportedState = null;
    this.lastBuiltTree = null;
    this.executedScripts = snap.executedScripts.slice();

    this.runDriver("restoreForkState", snap.guestState);

    for (const s of this.executedScripts) {
      if (!this.ctx || this.scriptTimedOut) break;
      try {
        s.compiledScript.runInContext(this.ctx, {
          timeout: this.opts.scriptTimeoutMs,
        });
      } catch (err: unknown) {
        if (this.isTimeoutError(err)) this.scriptTimedOut = true;
        this.recordUncaughtInGuest(err);
      }
    }

    const readyState = String(snap.guestState.documentReadyState ?? "complete");
    this.runDriver("endForkRebind", {
      dispatchDomContentLoaded: readyState !== "loading",
    });
  }

  private bumpEpoch(preExportedState?: ExtractedDomState): {
    epoch: number;
    built: SemanticTreeResult;
  } {
    this.epoch += 1;
    const built = this.buildSemanticTree(true, preExportedState);
    this.epochHistory.set(this.epoch, built.nodes);
    if (this.epochHistory.size > MAX_EPOCH_HISTORY) {
      const oldest = this.epochHistory.keys().next().value;
      if (oldest !== undefined) this.epochHistory.delete(oldest);
    }
    return { epoch: this.epoch, built };
  }

  private countShortTimers(): number {
    let count = 0;
    for (const t of this.activeTimers.values()) {
      if (t.isShort) count++;
    }
    return count;
  }

  private hasPendingCausalRoots(rafFrames: number): boolean {
    if (this.activeFetches.size > 0) return true;
    if (this.countShortTimers() > 0) return true;
    if (rafFrames < MAX_RAF_FRAMES_PER_SETTLE && this.activeRafIds.size > 0) {
      return true;
    }
    return this.pendingDynamicScriptSignal;
  }

  private async runDynamicScripts(hostFetch: HostFetchFn): Promise<void> {
    if (!this.pendingDynamicScriptSignal || !this.ctx) return;
    this.pendingDynamicScriptSignal = false;
    this.lastBuiltTree = null;
    this.lastExportedState = null;
    const dynamic = this.runDriver<
      Array<{ uid: string; src?: string; type: string; code: string }>
    >("pullDynamicScripts", null);
    for (const s of dynamic ?? []) {
      const t = s.type;
      if (
        t &&
        t !== "text/javascript" &&
        t !== "application/javascript" &&
        t !== "module"
      ) {
        continue;
      }
      if (s.src) {
        let resolved: string;
        try {
          resolved = new URL(s.src, this.currentUrl).toString();
        } catch {
          continue;
        }
        const res = await hostFetch({
          url: resolved,
          method: "GET",
          headers: { accept: "*/*" },
          isScript: true,
          referrer: this.currentUrl,
        });
        if (res.ok && res.body) {
          this.runDriver("setCurrentScript", { uid: s.uid });
          try {
            this.executeGuestCode(res.body, resolved, s.uid);
          } catch (err) {
            if (this.isTimeoutError(err)) this.scriptTimedOut = true;
            this.recordUncaughtInGuest(err);
          } finally {
            this.runDriver("setCurrentScript", { uid: null });
          }
        } else {
          this.runDriver("dispatchScriptError", { uid: s.uid });
        }
      } else if (s.code) {
        this.runDriver("setCurrentScript", { uid: s.uid });
        try {
          this.executeGuestCode(s.code, `${this.currentUrl}#inline`, s.uid);
        } catch (err) {
          if (this.isTimeoutError(err)) this.scriptTimedOut = true;
          this.recordUncaughtInGuest(err);
        } finally {
          this.runDriver("setCurrentScript", { uid: null });
        }
      }
    }
  }

  private async waitForQuiescence(
    hostFetch: HostFetchFn,
    windowMs: number,
    timeoutMs: number,
    initialSoftNavigated: boolean,
  ): Promise<{
    waitedMs: number;
    pendingFetchesAtSettle: number;
    mutationsSettled: boolean;
    softNavigated: boolean;
    reason: "settled" | "timeout" | "aborted" | "not_applicable";
    timersDrained: number;
    quietWindowMs: number;
  }> {
    const strictWallClock = this.opts.strictQuiescenceWallClock === true;
    const start = performance.now();
    let rafFrames = 0;
    let timersDrained = 0;

    while (true) {
      if (this.scriptTimedOut) {
        return {
          waitedMs: Math.round(performance.now() - start),
          pendingFetchesAtSettle: this.activeFetches.size,
          mutationsSettled: false,
          softNavigated: initialSoftNavigated,
          reason: "aborted",
          timersDrained,
          quietWindowMs: windowMs,
        };
      }

      if (this.pendingDynamicScriptSignal) {
        await this.runDynamicScripts(hostFetch);
        continue;
      }

      // Flush up to MAX_RAF_FRAMES_PER_SETTLE animation frames
      if (this.activeRafIds.size > 0 && rafFrames < MAX_RAF_FRAMES_PER_SETTLE) {
        const ids = [...this.activeRafIds];
        this.activeRafIds.clear();
        rafFrames += 1;
        timersDrained += ids.length;
        this.lastBuiltTree = null;
        this.lastExportedState = null;
        try {
          this.runDriver("fireRaf", { ids });
        } catch (err: unknown) {
          if (this.isTimeoutError(err)) this.scriptTimedOut = true;
          this.recordUncaughtInGuest(err);
        }
        continue;
      }

      const pendingFetches = this.activeFetches.size;
      const shortTimers = this.countShortTimers();
      const pendingRaf =
        rafFrames < MAX_RAF_FRAMES_PER_SETTLE ? this.activeRafIds.size : 0;

      if (
        pendingFetches > 0 ||
        shortTimers > 0 ||
        pendingRaf > 0 ||
        this.pendingDynamicScriptSignal
      ) {
        const elapsed = performance.now() - start;
        if (elapsed >= timeoutMs) {
          const exported = this.runDriver<ExtractedDomState>(
            "exportState",
            null,
          );
          this.lastExportedState = exported;
          return {
            waitedMs: Math.round(elapsed),
            pendingFetchesAtSettle: pendingFetches,
            mutationsSettled:
              Date.now() - exported.lastMutationAtMs >= windowMs,
            softNavigated: exported.softNavigated,
            reason: "timeout",
            timersDrained,
            quietWindowMs: windowMs,
          };
        }
        if (pendingRaf > 0 || this.pendingDynamicScriptSignal) {
          continue;
        }
        await this.waitTick(Math.max(1, timeoutMs - elapsed));
        continue;
      }

      let beforeFlush: { mutationCount: number; hasPendingObservers: boolean };
      try {
        beforeFlush = this.runDriver<{
          mutationCount: number;
          hasPendingObservers: boolean;
        }>("flushObservers", null);
      } catch (err: unknown) {
        if (this.isTimeoutError(err)) this.scriptTimedOut = true;
        this.recordUncaughtInGuest(err);
        beforeFlush = { mutationCount: -1, hasPendingObservers: false };
      }

      if (
        beforeFlush.hasPendingObservers ||
        this.hasPendingCausalRoots(rafFrames)
      ) {
        if (performance.now() - start >= timeoutMs) {
          const exported = this.runDriver<ExtractedDomState>(
            "exportState",
            null,
          );
          this.lastExportedState = exported;
          return {
            waitedMs: Math.round(performance.now() - start),
            pendingFetchesAtSettle: this.activeFetches.size,
            mutationsSettled:
              Date.now() - exported.lastMutationAtMs >= windowMs,
            softNavigated: exported.softNavigated,
            reason: "timeout",
            timersDrained,
            quietWindowMs: windowMs,
          };
        }
        continue;
      }

      if (!strictWallClock) {
        // Double-drain microtasks + immediate ticks to catch chained continuations
        await Promise.resolve();
        await new Promise<void>((r) => setImmediate(r));
        await Promise.resolve();
        await new Promise<void>((r) => setImmediate(r));

        if (this.scriptTimedOut) continue;
        if (this.hasPendingCausalRoots(rafFrames)) {
          if (performance.now() - start < timeoutMs) continue;
        }

        let afterFlush: { mutationCount: number; hasPendingObservers: boolean };
        try {
          afterFlush = this.runDriver<{
            mutationCount: number;
            hasPendingObservers: boolean;
          }>("flushObservers", null);
        } catch (err: unknown) {
          if (this.isTimeoutError(err)) this.scriptTimedOut = true;
          this.recordUncaughtInGuest(err);
          afterFlush = { mutationCount: -2, hasPendingObservers: false };
        }

        const dirty =
          afterFlush.hasPendingObservers ||
          afterFlush.mutationCount !== beforeFlush.mutationCount ||
          this.hasPendingCausalRoots(rafFrames);
        const elapsed = performance.now() - start;
        if (dirty) {
          if (elapsed < timeoutMs) continue;
          const exported = this.runDriver<ExtractedDomState>(
            "exportState",
            null,
          );
          this.lastExportedState = exported;
          return {
            waitedMs: Math.round(elapsed),
            pendingFetchesAtSettle: this.activeFetches.size,
            mutationsSettled:
              Date.now() - exported.lastMutationAtMs >= windowMs,
            softNavigated: exported.softNavigated,
            reason: "timeout",
            timersDrained,
            quietWindowMs: windowMs,
          };
        }

        const exported = this.runDriver<ExtractedDomState>("exportState", null);
        this.lastExportedState = exported;
        return {
          waitedMs: Math.round(elapsed),
          pendingFetchesAtSettle: 0,
          mutationsSettled: true,
          softNavigated: exported.softNavigated,
          reason: "settled",
          timersDrained,
          quietWindowMs: windowMs,
        };
      }

      const exported = this.runDriver<ExtractedDomState>("exportState", null);
      this.lastExportedState = exported;

      const elapsed = performance.now() - start;
      const sinceMutation = Date.now() - exported.lastMutationAtMs;

      if (sinceMutation >= windowMs) {
        return {
          waitedMs: Math.round(elapsed),
          pendingFetchesAtSettle: 0,
          mutationsSettled: true,
          softNavigated: exported.softNavigated,
          reason: "settled",
          timersDrained,
          quietWindowMs: windowMs,
        };
      }

      if (elapsed >= timeoutMs) {
        return {
          waitedMs: Math.round(elapsed),
          pendingFetchesAtSettle: 0,
          mutationsSettled: false,
          softNavigated: exported.softNavigated,
          reason: "timeout",
          timersDrained,
          quietWindowMs: windowMs,
        };
      }

      await this.waitTick(
        Math.max(1, Math.min(windowMs - sinceMutation, timeoutMs - elapsed)),
      );
    }
  }

  async preHydrate(payload: WorkerPreHydratePayload): Promise<void> {
    this.opts.viewport = { ...payload.viewport };
    this.lastBuiltTree = null;
    this.lastExportedState = null;
    this.runDriver("preHydrate", payload);
  }

  async navigate(
    payload: WorkerNavigatePayload,
    hostFetch: HostFetchFn,
  ): Promise<WorkerNavigateResultInternal> {
    const start = performance.now();
    this.clearTimersAndFetches();
    this.refByUid.clear();
    this.nextRef = 1;
    this.extraTaintManifest = [];
    this.scriptTimedOut = false;
    this.lastLayout = null;
    this.lastExportedState = null;
    this.lastBuiltTree = null;
    this.executedScripts = [];
    this.currentUrl = payload.url;
    this.lastStatus = payload.status;
    this.lastHeaders = payload.headers;
    this.lastRawHtml = payload.html;
    this.activeHostFetch = hostFetch;

    try {
      const loaded = this.runDriver<{ scripts: PendingScriptItem[] }>(
        "loadHtml",
        {
          url: payload.url,
          html: payload.html,
          referrer: payload.referrer ?? "",
          userAgent: this.opts.userAgent,
          viewport: this.opts.viewport,
          nonHttpOnlyCookies: payload.nonHttpOnlyCookies,
          originStorage: payload.originStorage,
          historyStack: payload.historyStack,
        },
      );

      const scripts = (loaded?.scripts ?? []).slice(0, this.opts.maxScripts);
      const immediate = scripts.filter((s) => !s.defer);
      const deferred = scripts.filter((s) => s.defer);
      const ordered = [...immediate, ...deferred];

      for (const s of ordered) {
        if (this.scriptTimedOut) break;
        const t = s.type;
        if (
          t &&
          t !== "text/javascript" &&
          t !== "application/javascript" &&
          t !== "application/ecmascript" &&
          t !== "text/ecmascript" &&
          t !== "module"
        ) {
          continue;
        }
        if (s.src) {
          let resolved: string;
          try {
            resolved = new URL(s.src, this.currentUrl).toString();
          } catch {
            continue;
          }
          const res = await hostFetch({
            url: resolved,
            method: "GET",
            headers: { accept: "*/*" },
            isScript: true,
            referrer: this.currentUrl,
          });
          if (res.ok && res.body) {
            this.runDriver("setCurrentScript", { uid: s.uid });
            try {
              this.executeGuestCode(res.body, resolved, s.uid);
            } catch (err) {
              if (this.isTimeoutError(err)) this.scriptTimedOut = true;
              this.recordUncaughtInGuest(err);
            } finally {
              this.runDriver("setCurrentScript", { uid: null });
            }
          } else {
            this.runDriver("dispatchScriptError", { uid: s.uid });
          }
        } else if (s.code) {
          this.runDriver("setCurrentScript", { uid: s.uid });
          try {
            this.executeGuestCode(s.code, `${this.currentUrl}#inline`, s.uid);
          } catch (err) {
            if (this.isTimeoutError(err)) this.scriptTimedOut = true;
            this.recordUncaughtInGuest(err);
          } finally {
            this.runDriver("setCurrentScript", { uid: null });
          }
        }
      }

      if (!this.scriptTimedOut) {
        try {
          this.runDriver("dispatchLoadEvents", null);
        } catch (err) {
          if (this.isTimeoutError(err)) this.scriptTimedOut = true;
          this.recordUncaughtInGuest(err);
        }
      }

      const waitUntil = payload.opts?.waitUntil ?? "quiescent";
      const qWin =
        payload.opts?.quiescenceWindowMs ?? this.opts.quiescenceWindowMs;
      const qTimeout =
        payload.opts?.quiescenceTimeoutMs ?? this.opts.quiescenceTimeoutMs;

      const quiescence =
        waitUntil === "quiescent"
          ? await this.waitForQuiescence(hostFetch, qWin, qTimeout, false)
          : {
              waitedMs: 0,
              pendingFetchesAtSettle: this.activeFetches.size,
              mutationsSettled: true,
              softNavigated: false,
              reason: "not_applicable" as const,
              timersDrained: 0,
              quietWindowMs: qWin,
            };

      const state =
        this.lastExportedState ??
        this.runDriver<ExtractedDomState>("exportState", null);
      this.lastExportedState = state;
      this.currentUrl = state.url;

      const { epoch, built } = this.bumpEpoch(state);
      const escalation = this.evaluateRuntimeEscalation(state, built.nodes);
      const elapsedMs = Math.round((performance.now() - start) * 100) / 100;

      return {
        engine: "worker-spa",
        url: state.url,
        status: payload.status,
        title: state.title,
        epoch,
        elapsedMs,
        headers: payload.headers,
        quiescence,
        ...(escalation.shouldEscalate ? { escalation } : {}),
        nonHttpOnlyCookieUpdates: state.nonHttpOnlyCookies,
        originStorage: {
          origin: this.safeOrigin(state.url),
          localStorage: state.localStorage,
          ...(state.sessionStorage.length > 0
            ? { sessionStorage: state.sessionStorage }
            : {}),
        },
      };
    } finally {
      this.activeHostFetch = null;
    }
  }

  private safeOrigin(url: string): string {
    try {
      return new URL(url).origin;
    } catch {
      return "http://localhost";
    }
  }

  private buildSemanticTree(
    includeHiddenLayoutInfo: boolean,
    preExportedState?: ExtractedDomState,
  ): SemanticTreeResult {
    if (!preExportedState && this.lastBuiltTree) {
      if (this.lastBuiltTree.includeLayout === includeHiddenLayoutInfo) {
        return this.lastBuiltTree.result;
      }
      if (this.lastBuiltTree.includeLayout && !includeHiddenLayoutInfo) {
        const strippedNodes = this.lastBuiltTree.result.nodes.map(
          ({ boundingBox: _b, occluded: _o, occludedBy: _ob, ...rest }) => rest,
        );
        return {
          ...this.lastBuiltTree.result,
          nodes: strippedNodes,
        };
      }
    }
    const state =
      preExportedState ??
      this.runDriver<ExtractedDomState>("exportState", null);
    this.lastExportedState = state;
    const origin = this.safeOrigin(state.url);

    // Compute 2D layout via ./layout-2d.ts (falling back only if stub returns empty nodes)
    let layout: LayoutComputationResult = {
      nodes: new Map(),
      occludedIds: [],
      hiddenTaints: [],
      contentWidth: this.opts.viewport.width,
      contentHeight: this.opts.viewport.height,
    };
    if (state.root) {
      const toTree = (n: ExtractedDomNode): LayoutTreeNode => ({
        uid: n.uid,
        tag: n.tag,
        ...(n.role ? { role: n.role } : {}),
        cssPath: n.cssPath,
        ...(this.refByUid.has(n.uid) ? { ref: this.refByUid.get(n.uid) } : {}),
        ...(n.directText ? { text: n.directText } : {}),
        style: n.style,
        attrs: n.attrs,
        children: n.children.map(toTree),
      });
      const layoutViewport: LayoutViewport = {
        width: this.opts.viewport.width,
        height: this.opts.viewport.height,
        scrollX: state.scrollPosition.x,
        scrollY: state.scrollPosition.y,
      };
      const realLayout = computeLayout2d(toTree(state.root), layoutViewport);
      layout =
        realLayout.nodes.size > 0
          ? realLayout
          : computeStubFallbackLayout(state.root, layoutViewport);
    }
    this.lastLayout = layout;

    const nodes: SemanticNode[] = [];
    const uidByCssPath = new Map<string, string>();
    const cssPathByUid = new Map<string, string>();
    if (state.root) {
      const indexCssPaths = (n: ExtractedDomNode) => {
        cssPathByUid.set(n.uid, n.cssPath);
        for (const c of n.children) indexCssPaths(c);
      };
      indexCssPaths(state.root);
    }
    const cleanTextSegments: string[] = [];
    const hiddenTaintedText: string[] = [];
    const taintFlags: TaintLabel[] = [];
    const taintManifest: TaintManifestEntry[] = [...this.extraTaintManifest];
    const seenTaintKeys = new Set<string>();

    const addTaint = (key: string, labels: TaintLabel[]) => {
      if (labels.length === 0) return;
      taintManifest.push({ selectorOrTextHash: key, labels });
      for (const lbl of labels) {
        const dedup = `${lbl.source}:${lbl.origin}:${lbl.snippet ?? ""}`;
        if (!seenTaintKeys.has(dedup)) {
          seenTaintKeys.add(dedup);
          taintFlags.push(lbl);
        }
      }
    };

    const hiddenHitByUid = new Map<string, HiddenTextTaintHit>();
    for (const hit of detectVisualHiddenTaint(layout)) {
      hiddenHitByUid.set(hit.uid, hit);
    }

    const assignRef = (uid: string): number => {
      let r = this.refByUid.get(uid);
      if (r === undefined) {
        r = this.nextRef++;
        this.refByUid.set(uid, r);
      }
      return r;
    };

    const is3pMatch = (
      text: string,
      node: ExtractedDomNode,
    ): string | undefined => {
      if (node.taintOrigins && node.taintOrigins.length > 0) {
        return node.taintOrigins[0];
      }
      if (!text || text.length < 4 || state.thirdPartyTexts.length === 0) {
        return undefined;
      }
      for (const entry of state.thirdPartyTexts) {
        if (entry.text.includes(text)) return entry.origin;
      }
      return undefined;
    };

    const labelForIdMap = new Map<string, string>();
    const collectLabels = (n: ExtractedDomNode) => {
      if (n.tag === "label" && n.attrs.for) {
        labelForIdMap.set(n.attrs.for, n.text);
      }
      for (const c of n.children) collectLabels(c);
    };
    if (state.root) collectLabels(state.root);

    const inspect = (
      node: ExtractedDomNode,
      parentHidden: boolean,
      inheritedBg: string | undefined,
    ) => {
      const tag = node.tag;
      if (tag === "script" || tag === "style" || tag === "noscript") return;

      const layoutHidden = hiddenHitByUid.get(node.uid);
      const { reasons: domHiddenReasons, nextBgColor } = detectDomHiddenReasons(
        node,
        inheritedBg,
      );
      const layoutNode = layout.nodes.get(node.uid);
      const combinedHiddenReasons = [
        ...new Set([
          ...(layoutHidden?.reasons ?? []),
          ...(layoutNode?.hiddenTaintReasons ?? []),
          ...domHiddenReasons,
        ]),
      ];

      const isSelfHidden = combinedHiddenReasons.length > 0;
      const isHidden = parentHidden || isSelfHidden;
      const roleAttr = (node.role ?? "").toLowerCase();

      if (roleAttr === "system" && node.text) {
        const inj = matchPromptInjections(node.text);
        const sysLabels: TaintLabel[] =
          inj.length > 0
            ? inj.map((x) => ({
                source: isHidden
                  ? ("dom-hidden" as const)
                  : ("network-3p" as const),
                origin,
                confidence: x.confidence,
                snippet: `role=system ${x.reason}: ${x.snippet}`,
              }))
            : [
                {
                  source: isHidden
                    ? ("dom-hidden" as const)
                    : ("network-3p" as const),
                  origin,
                  confidence: 0.9,
                  snippet: `role=system directive: ${node.text.slice(0, 120)}`,
                },
              ];
        addTaint(`${node.cssPath}#${hashText(node.text)}`, sysLabels);
      }

      for (const attrKey of ["aria-label", "title", "alt"] as const) {
        const attrVal = node.attrs[attrKey];
        if (attrVal) {
          const attrInj = matchPromptInjections(attrVal);
          if (attrInj.length > 0) {
            addTaint(
              `${node.cssPath}[${attrKey}]#${hashText(attrVal)}`,
              attrInj.map((x) => ({
                source: isHidden
                  ? ("dom-hidden" as const)
                  : ("network-3p" as const),
                origin,
                confidence: x.confidence,
                snippet: `${attrKey} ${x.reason}: ${x.snippet}`,
              })),
            );
          }
        }
      }

      if (isSelfHidden && !parentHidden) {
        const hiddenTxt = node.text;
        if (hiddenTxt) {
          hiddenTaintedText.push(hiddenTxt);
          const injections = matchPromptInjections(hiddenTxt);
          const labels: TaintLabel[] =
            injections.length > 0
              ? injections.map((inj) => ({
                  source: "dom-hidden" as const,
                  origin,
                  confidence: inj.confidence,
                  snippet: `${inj.reason}: ${inj.snippet}`,
                }))
              : [
                  {
                    source: "dom-hidden" as const,
                    origin,
                    confidence: 0.85,
                    snippet: `${combinedHiddenReasons.join(",")}: ${hiddenTxt.slice(0, 120)}`,
                  },
                ];
          addTaint(`${node.cssPath}#${hashText(hiddenTxt)}`, labels);
        }
      }

      const checkVisibleTaint = (
        text: string,
      ): { tainted: boolean; sources: TaintSource[] } => {
        const sources: TaintSource[] = [];
        const tpOrigin = is3pMatch(text, node);
        if (tpOrigin) {
          sources.push("network-3p");
          addTaint(`${node.cssPath}#${hashText(text)}`, [
            {
              source: "network-3p",
              origin: tpOrigin,
              confidence: 0.85,
              snippet: text.slice(0, 120),
            },
          ]);
        }
        if (!isHidden && text) {
          const inj = matchPromptInjections(text);
          if (inj.length > 0) {
            sources.push(tpOrigin ? "network-3p" : "network-3p");
            addTaint(
              `${node.cssPath}#${hashText(text)}`,
              inj.map((x) => ({
                source: "network-3p" as const,
                origin: tpOrigin ?? origin,
                confidence: x.confidence,
                snippet: `${x.reason}: ${x.snippet}`,
              })),
            );
          }
        }
        if (isHidden) sources.push("dom-hidden");
        if (roleAttr === "system" && sources.length === 0) {
          sources.push("network-3p");
        }
        return { tainted: sources.length > 0, sources: [...new Set(sources)] };
      };

      const layoutMetrics =
        includeHiddenLayoutInfo && layout.nodes.size > 0
          ? layout.nodes.get(node.uid)
          : undefined;
      const occlusionInfo =
        includeHiddenLayoutInfo && layout.nodes.size > 0
          ? isElementOccluded(layout, node.uid)
          : { occluded: false };
      const resolvedOccludedBy = occlusionInfo.occludedBy
        ? (cssPathByUid.get(occlusionInfo.occludedBy) ??
          occlusionInfo.occludedBy)
        : undefined;
      const layoutExtras = (
        taintSources: TaintSource[],
      ): Partial<SemanticNode> => ({
        ...(includeHiddenLayoutInfo && layoutMetrics
          ? {
              boundingBox: layoutMetrics.box,
              occluded: occlusionInfo.occluded,
              ...(resolvedOccludedBy ? { occludedBy: resolvedOccludedBy } : {}),
            }
          : {}),
        ...(taintSources.length > 0 ? { taintSources } : {}),
      });

      let emitted = false;

      if (/^h[1-6]$/.test(tag)) {
        const text = node.text;
        if (text) {
          const { tainted, sources } = checkVisibleTaint(text);
          if (!isHidden) cleanTextSegments.push(text);
          uidByCssPath.set(node.cssPath, node.uid);
          nodes.push({
            ref: assignRef(node.uid),
            role: "heading",
            name: text,
            tag,
            ...(node.attrs.id ? { id: node.attrs.id } : {}),
            ...(isHidden ? { hidden: true } : {}),
            ...(tainted ? { tainted: true } : {}),
            cssPath: node.cssPath,
            ...layoutExtras(sources),
          });
          emitted = true;
        }
      } else if (tag === "a" && "href" in node.attrs) {
        const name =
          normalizeWhitespace(node.attrs["aria-label"] ?? "") ||
          node.text ||
          normalizeWhitespace(node.attrs.title ?? "") ||
          node.attrs.href;
        const { tainted, sources } = checkVisibleTaint(name);
        if (!isHidden && name) cleanTextSegments.push(name);
        uidByCssPath.set(node.cssPath, node.uid);
        nodes.push({
          ref: assignRef(node.uid),
          role: "link",
          name,
          tag,
          ...(node.attrs.id ? { id: node.attrs.id } : {}),
          href: node.attrs.href,
          ...(isHidden ? { hidden: true } : {}),
          ...(tainted ? { tainted: true } : {}),
          cssPath: node.cssPath,
          ...layoutExtras(sources),
        });
        emitted = true;
      } else if (tag === "button" || roleAttr === "button") {
        const name =
          normalizeWhitespace(node.attrs["aria-label"] ?? "") ||
          node.text ||
          normalizeWhitespace(node.attrs.value ?? "") ||
          normalizeWhitespace(node.attrs.title ?? "");
        const { tainted, sources } = checkVisibleTaint(name);
        if (!isHidden && name) cleanTextSegments.push(name);
        uidByCssPath.set(node.cssPath, node.uid);
        nodes.push({
          ref: assignRef(node.uid),
          role: "button",
          name,
          tag,
          ...(node.attrs.id ? { id: node.attrs.id } : {}),
          ...(node.disabled ? { disabled: true } : {}),
          ...(isHidden ? { hidden: true } : {}),
          ...(tainted ? { tainted: true } : {}),
          cssPath: node.cssPath,
          ...layoutExtras(sources),
        });
        emitted = true;
      } else if (tag === "input") {
        const inputType = (node.attrs.type ?? "text").toLowerCase();
        if (inputType === "hidden") {
          const hiddenVal = node.attrs.value ?? node.value ?? "";
          if (hiddenVal) {
            const hiddenInj = matchPromptInjections(hiddenVal);
            if (hiddenInj.length > 0) {
              addTaint(
                `${node.cssPath}#${hashText(hiddenVal)}`,
                hiddenInj.map((x) => ({
                  source: "dom-hidden" as const,
                  origin,
                  confidence: x.confidence,
                  snippet: `hidden-input ${x.reason}: ${x.snippet}`,
                })),
              );
            }
          }
        } else {
          const isButtonLike =
            inputType === "submit" ||
            inputType === "button" ||
            inputType === "reset" ||
            inputType === "image";
          uidByCssPath.set(node.cssPath, node.uid);
          if (isButtonLike) {
            const name =
              normalizeWhitespace(node.attrs["aria-label"] ?? "") ||
              normalizeWhitespace(node.attrs.value ?? "") ||
              inputType;
            nodes.push({
              ref: assignRef(node.uid),
              role: "button",
              name,
              tag,
              ...(node.attrs.id ? { id: node.attrs.id } : {}),
              ...(node.attrs.name ? { inputName: node.attrs.name } : {}),
              inputType,
              ...(node.disabled ? { disabled: true } : {}),
              ...(isHidden ? { hidden: true, tainted: true } : {}),
              cssPath: node.cssPath,
              ...layoutExtras(isHidden ? ["dom-hidden"] : []),
            });
          } else {
            const role =
              inputType === "checkbox"
                ? "checkbox"
                : inputType === "radio"
                  ? "radio"
                  : inputType === "search"
                    ? "searchbox"
                    : "textbox";
            const name =
              node.labelText ||
              (node.attrs.id ? labelForIdMap.get(node.attrs.id) : "") ||
              node.attrs["aria-label"] ||
              node.attrs.placeholder ||
              node.attrs.name ||
              "";
            const autocomplete = (node.attrs.autocomplete ?? "").toLowerCase();
            const isSensitive =
              inputType === "password" ||
              /\b(?:current-password|new-password|password|one-time-code)\b/.test(
                autocomplete,
              );
            const val = isSensitive && node.value ? "***" : (node.value ?? "");
            nodes.push({
              ref: assignRef(node.uid),
              role,
              name,
              tag,
              ...(node.attrs.id ? { id: node.attrs.id } : {}),
              ...(node.attrs.name ? { inputName: node.attrs.name } : {}),
              inputType,
              ...(val ? { value: val } : {}),
              ...(inputType === "checkbox" || inputType === "radio"
                ? { checked: Boolean(node.checked) }
                : {}),
              ...(node.attrs.placeholder
                ? { placeholder: node.attrs.placeholder }
                : {}),
              ...(node.disabled ? { disabled: true } : {}),
              ...(isHidden ? { hidden: true, tainted: true } : {}),
              cssPath: node.cssPath,
              ...layoutExtras(isHidden ? ["dom-hidden"] : []),
            });
          }
        }
        emitted = true;
      } else if (tag === "textarea") {
        const name =
          node.labelText ||
          (node.attrs.id ? labelForIdMap.get(node.attrs.id) : "") ||
          node.attrs["aria-label"] ||
          node.attrs.placeholder ||
          node.attrs.name ||
          "";
        uidByCssPath.set(node.cssPath, node.uid);
        nodes.push({
          ref: assignRef(node.uid),
          role: "textbox",
          name,
          tag,
          ...(node.attrs.id ? { id: node.attrs.id } : {}),
          ...(node.attrs.name ? { inputName: node.attrs.name } : {}),
          inputType: "textarea",
          ...(node.value ? { value: node.value } : {}),
          ...(node.attrs.placeholder
            ? { placeholder: node.attrs.placeholder }
            : {}),
          ...(node.disabled ? { disabled: true } : {}),
          ...(isHidden ? { hidden: true, tainted: true } : {}),
          cssPath: node.cssPath,
          ...layoutExtras(isHidden ? ["dom-hidden"] : []),
        });
        emitted = true;
      } else if (tag === "select") {
        const name =
          node.labelText ||
          (node.attrs.id ? labelForIdMap.get(node.attrs.id) : "") ||
          node.attrs["aria-label"] ||
          node.attrs.name ||
          "";
        uidByCssPath.set(node.cssPath, node.uid);
        nodes.push({
          ref: assignRef(node.uid),
          role: "combobox",
          name,
          tag,
          ...(node.attrs.id ? { id: node.attrs.id } : {}),
          ...(node.attrs.name ? { inputName: node.attrs.name } : {}),
          inputType: "select",
          ...(node.value ? { value: node.value } : {}),
          ...(node.disabled ? { disabled: true } : {}),
          ...(isHidden ? { hidden: true, tainted: true } : {}),
          cssPath: node.cssPath,
          ...layoutExtras(isHidden ? ["dom-hidden"] : []),
        });
        emitted = true;
      } else if (
        roleAttr === "dialog" ||
        roleAttr === "alert" ||
        roleAttr === "tab" ||
        roleAttr === "menuitem"
      ) {
        const name =
          normalizeWhitespace(node.attrs["aria-label"] ?? "") ||
          node.directText;
        uidByCssPath.set(node.cssPath, node.uid);
        nodes.push({
          ref: assignRef(node.uid),
          role: roleAttr,
          name,
          tag,
          ...(node.attrs.id ? { id: node.attrs.id } : {}),
          ...(isHidden ? { hidden: true, tainted: true } : {}),
          cssPath: node.cssPath,
          ...layoutExtras(isHidden ? ["dom-hidden"] : []),
        });
        emitted = true;
      } else if (
        tag === "p" ||
        tag === "li" ||
        tag === "td" ||
        tag === "th" ||
        tag === "blockquote" ||
        tag === "figcaption" ||
        tag === "div" ||
        tag === "span"
      ) {
        const hasElementChild = node.children.length > 0;
        const textToCheck =
          tag === "div" || tag === "span"
            ? hasElementChild
              ? node.directText
              : node.text
            : node.text;
        const hasInteractiveChild = node.children.some(
          (c) =>
            c.tag === "a" ||
            c.tag === "button" ||
            c.tag === "input" ||
            c.tag === "select" ||
            c.tag === "textarea",
        );
        if (
          textToCheck &&
          (tag === "div" || tag === "span"
            ? !hasElementChild || Boolean(node.directText)
            : !hasInteractiveChild)
        ) {
          const { tainted, sources } = checkVisibleTaint(textToCheck);
          if (!isHidden) cleanTextSegments.push(textToCheck);
          uidByCssPath.set(node.cssPath, node.uid);
          nodes.push({
            ref: assignRef(node.uid),
            role: tag === "li" ? "listitem" : "text",
            name: textToCheck,
            tag,
            ...(node.attrs.id ? { id: node.attrs.id } : {}),
            ...(isHidden ? { hidden: true } : {}),
            ...(tainted ? { tainted: true } : {}),
            cssPath: node.cssPath,
            ...layoutExtras(sources),
          });
          emitted = true;
        }
      }

      if (
        !emitted &&
        (tag === "main" ||
          tag === "article" ||
          tag === "nav" ||
          tag === "table")
      ) {
        const landmarkRole =
          tag === "nav" ? "navigation" : tag === "table" ? "table" : tag;
        const label = normalizeWhitespace(node.attrs["aria-label"] ?? "");
        uidByCssPath.set(node.cssPath, node.uid);
        nodes.push({
          ref: assignRef(node.uid),
          role: landmarkRole,
          name: label,
          tag,
          ...(node.attrs.id ? { id: node.attrs.id } : {}),
          ...(isHidden ? { hidden: true, tainted: true } : {}),
          cssPath: node.cssPath,
          ...layoutExtras(isHidden ? ["dom-hidden"] : []),
        });
      }

      if (!emitted && node.directText && roleAttr !== "system") {
        const fallbackInj = matchPromptInjections(node.directText);
        if (fallbackInj.length > 0) {
          addTaint(
            `${node.cssPath}#${hashText(node.directText)}`,
            fallbackInj.map((x) => ({
              source: isHidden
                ? ("dom-hidden" as const)
                : ("network-3p" as const),
              origin,
              confidence: x.confidence,
              snippet: `${x.reason}: ${x.snippet}`,
            })),
          );
        }
      }

      for (const ch of node.children) {
        inspect(ch, isHidden, nextBgColor);
      }
    };

    if (state.root) inspect(state.root, false, undefined);

    const result: SemanticTreeResult = {
      nodes,
      cleanText: cleanTextSegments.join("\n"),
      hiddenTaintedText,
      taintFlags,
      taintManifest,
      state,
      layout,
      uidByCssPath,
      cssPathByUid,
    };
    this.lastBuiltTree = { includeLayout: includeHiddenLayoutInfo, result };
    return result;
  }

  private evaluateRuntimeEscalation(
    state: ExtractedDomState,
    nodes?: SemanticNode[],
  ): EscalationSentinelResult {
    const sig = state.runtimeSignals;
    if (this.scriptTimedOut) {
      return {
        shouldEscalate: true,
        reason: "unsupported_api",
        confidence: 0.92,
        detail: `Guest script exceeded CPU timeout (${this.opts.scriptTimeoutMs}ms)`,
        signals: ["vm:script_timeout"],
        recommendedTarget: "chrome-cdp",
      };
    }
    if (sig.webglRequested) {
      return {
        shouldEscalate: true,
        reason: "canvas_or_webgl",
        confidence: 0.97,
        detail: "Page requested WebGL / WebGPU rendering context",
        signals: ["runtime:webgl_context"],
        recommendedTarget: "chrome-cdp",
      };
    }
    if (sig.canvas2dDraws >= 5 || sig.largeCanvasCount > 0) {
      return {
        shouldEscalate: true,
        reason: "canvas_or_webgl",
        confidence: 0.9,
        detail: `Complex Canvas 2D surface detected (draws=${sig.canvas2dDraws}, large=${sig.largeCanvasCount})`,
        signals: ["runtime:canvas_2d"],
        recommendedTarget: "chrome-cdp",
      };
    }
    if (sig.captchaDetected) {
      const isWaf = sig.captchaDetected.includes("turnstile");
      return {
        shouldEscalate: true,
        reason: isWaf ? "waf_challenge" : "human_gate",
        confidence: 0.96,
        detail: `Runtime CAPTCHA/WAF mount detected (${sig.captchaDetected})`,
        signals: [sig.captchaDetected],
        recommendedTarget: "chrome-cdp",
      };
    }
    if (sig.richEditorDetected) {
      return {
        shouldEscalate: true,
        reason: "rich_editor",
        confidence: 0.93,
        detail: `Runtime rich editor detected (${sig.richEditorDetected})`,
        signals: [`editor:${sig.richEditorDetected}`],
        recommendedTarget: "chrome-cdp",
      };
    }
    if (sig.credentialsUsed || sig.webrtcUsed || sig.paymentUsed) {
      const apis: string[] = [];
      if (sig.credentialsUsed) apis.push("navigator.credentials");
      if (sig.webrtcUsed) apis.push("RTCPeerConnection");
      if (sig.paymentUsed) apis.push("PaymentRequest");
      return {
        shouldEscalate: true,
        reason: "unsupported_api",
        confidence: 0.94,
        detail: `Unsupported browser API invoked: ${apis.join(", ")}`,
        signals: apis.map((a) => `api:${a}`),
        recommendedTarget: "chrome-cdp",
      };
    }

    const currentNodes = nodes ?? this.buildSemanticTree(false).nodes;
    const interactiveCount = currentNodes.filter(
      (n) => !n.hidden && INTERACTIVE_ROLES.has(n.role),
    ).length;
    const visibleChars = currentNodes
      .filter((n) => !n.hidden)
      .reduce((acc, n) => acc + n.name.length, 0);

    if (
      interactiveCount === 0 &&
      visibleChars < 30 &&
      sig.uncaughtErrors.length > 0
    ) {
      return {
        shouldEscalate: true,
        reason: "empty_interactive_tree",
        confidence: 0.88,
        detail: `Empty tree after JS execution with uncaught errors: ${sig.uncaughtErrors[0]}`,
        signals: ["runtime:empty_after_js", "runtime:uncaught_error"],
        recommendedTarget: "chrome-cdp",
      };
    }

    const pre = evaluateEscalationSignals({
      url: state.url,
      status: this.lastStatus,
      headers: this.lastHeaders,
      html: this.lastRawHtml,
    });
    if (
      pre.shouldEscalate &&
      (pre.reason === "waf_challenge" ||
        pre.reason === "human_gate" ||
        pre.reason === "rich_editor")
    ) {
      return pre;
    }

    return {
      shouldEscalate: false,
      confidence: 0.94,
      detail: "Worker SPA Tier-1 DOM sufficient",
      signals: [],
      recommendedTarget: "worker-spa",
    };
  }

  snapshot(opts: EngineSnapshotOptions = {}): EngineSnapshotResult {
    const start = performance.now();
    const mode = opts.mode ?? "full";
    const includeTaint = opts.includeTaint === true;
    const includeLayout = opts.includeLayout === true;

    const built = this.buildSemanticTree(includeLayout);
    const visibleNodes = includeTaint
      ? built.nodes
      : built.nodes.filter((n) => !n.hidden);

    const filteredNodes =
      mode === "interactive"
        ? visibleNodes.filter((n) => INTERACTIVE_CONTEXT_ROLES.has(n.role))
        : mode === "text"
          ? visibleNodes.filter(
              (n) =>
                n.role === "heading" ||
                n.role === "text" ||
                n.role === "listitem" ||
                n.role === "link",
            )
          : visibleNodes;

    let text: string;
    if (mode === "text") {
      text =
        includeTaint && built.hiddenTaintedText.length > 0
          ? [
              built.cleanText,
              ...built.hiddenTaintedText.map((t) => `[tainted] ${t}`),
            ]
              .filter(Boolean)
              .join("\n")
          : built.cleanText;
    } else {
      text = filteredNodes
        .map((n) => formatSnapshotLine(n, includeTaint))
        .join("\n");
    }

    let truncated = false;
    const maxTokens =
      opts.maxTokens ??
      (opts.budgetKb !== undefined
        ? Math.max(64, Math.floor((opts.budgetKb * 1024) / 4))
        : undefined);
    if (maxTokens !== undefined && maxTokens > 0) {
      const currentTokens = estimateTokens(text);
      if (currentTokens > maxTokens) {
        truncated = true;
        const lines = text.split("\n");
        const kept: string[] = [];
        let acc = 0;
        for (const line of lines) {
          const lineTokens = estimateTokens(line) + 1;
          if (acc + lineTokens > maxTokens && kept.length > 0) break;
          kept.push(line);
          acc += lineTokens;
        }
        text = kept.join("\n");
        if (estimateTokens(text) > maxTokens) {
          const charBudget = Math.max(16, maxTokens * 3);
          text = text.slice(0, charBudget) + "…";
        }
      }
    }

    let delta: EngineSnapshotResult["delta"];
    if (opts.sinceEpoch !== undefined) {
      if (opts.sinceEpoch === this.epoch) {
        delta = {
          baseEpoch: opts.sinceEpoch,
          added: 0,
          removed: 0,
          changed: 0,
          diffText: "",
        };
      } else {
        const baseNodes = this.epochHistory.get(opts.sinceEpoch);
        if (baseNodes) {
          delta = computeSemanticDelta(
            opts.sinceEpoch,
            includeTaint ? baseNodes : baseNodes.filter((n) => !n.hidden),
            filteredNodes,
            includeTaint,
          );
        } else {
          delta = {
            baseEpoch: opts.sinceEpoch,
            added: filteredNodes.length,
            removed: 0,
            changed: 0,
            diffText: text,
          };
        }
      }
    }

    const escalation = this.evaluateRuntimeEscalation(built.state, built.nodes);
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      engine: "worker-spa",
      epoch: this.epoch,
      url: built.state.url,
      title: built.state.title,
      text,
      nodes: filteredNodes,
      ...(delta ? { delta } : {}),
      taintFlags: built.taintFlags,
      ...(escalation.shouldEscalate ? { escalationHint: escalation } : {}),
      elapsedMs,
      estimatedTokens: estimateTokens(text),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async act(
    cmd: SemanticActionCommand,
    hostFetch: HostFetchFn,
  ): Promise<EngineActionOutcome & { followUpUrl?: string }> {
    const start = performance.now();
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100;
    this.activeHostFetch = hostFetch;

    try {
      const built = this.buildSemanticTree(true);
      let targetUid: string | undefined;

      if (cmd.kind !== "scroll") {
        const targetNode = resolveTargetNode(built.nodes, cmd.target);
        if (!targetNode) {
          return {
            ok: false,
            engine: "worker-spa",
            url: built.state.url,
            epoch: this.epoch,
            detail: `Target "${cmd.target}" not found in Worker SPA DOM`,
            elapsedMs: elapsed(),
          };
        }
        targetUid = built.uidByCssPath.get(targetNode.cssPath);
        if (
          cmd.kind === "click" &&
          this.opts.blockOccludedClicks &&
          targetUid
        ) {
          const occ = isElementOccluded(built.layout, targetUid);
          if (occ.occluded) {
            const occludedBySelector = occ.occludedBy
              ? (built.cssPathByUid.get(occ.occludedBy) ?? occ.occludedBy)
              : undefined;
            return {
              ok: false,
              engine: "worker-spa",
              url: built.state.url,
              epoch: this.epoch,
              ...(occludedBySelector ? { occludedBy: occludedBySelector } : {}),
              detail: `Click target "${cmd.target}" is occluded by ${occludedBySelector ?? "overlay"}`,
              elapsedMs: elapsed(),
            };
          }
        }
      }

      let res: { ok: boolean; detail?: string; navigateTo?: string };
      this.lastBuiltTree = null;
      this.lastExportedState = null;
      try {
        res = this.runDriver("performAct", { cmd, uid: targetUid });
      } catch (err) {
        if (this.isTimeoutError(err)) this.scriptTimedOut = true;
        this.recordUncaughtInGuest(err);
        res = {
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }

      if (!res.ok) {
        const escalation = this.evaluateRuntimeEscalation(
          this.lastExportedState ?? built.state,
        );
        return {
          ok: false,
          engine: "worker-spa",
          url: this.currentUrl,
          epoch: this.epoch,
          detail: res.detail,
          ...(escalation.shouldEscalate
            ? { requiresEscalation: escalation }
            : {}),
          elapsedMs: elapsed(),
        };
      }

      if (res.navigateTo) {
        return {
          ok: true,
          engine: "worker-spa",
          url: res.navigateTo,
          epoch: this.epoch,
          detail: res.detail,
          followUpUrl: res.navigateTo,
          elapsedMs: elapsed(),
        };
      }

      const quiescence = await this.waitForQuiescence(
        hostFetch,
        this.opts.quiescenceWindowMs,
        this.opts.quiescenceTimeoutMs,
        false,
      );

      const state =
        this.lastExportedState ??
        this.runDriver<ExtractedDomState>("exportState", null);
      this.currentUrl = state.url;
      const { epoch, built: postBuilt } = this.bumpEpoch(state);
      const escalation = this.evaluateRuntimeEscalation(state, postBuilt.nodes);

      return {
        ok: true,
        engine: "worker-spa",
        url: state.url,
        epoch,
        detail: res.detail,
        quiescence,
        ...(escalation.shouldEscalate
          ? { requiresEscalation: escalation }
          : {}),
        elapsedMs: elapsed(),
      };
    } finally {
      this.activeHostFetch = null;
    }
  }

  evaluate<T = unknown>(expression: string, arg?: unknown): T {
    const res = this.runDriver<{ value: T }>("evaluate", { expression, arg });
    this.lastBuiltTree = null;
    this.lastExportedState = null;
    return res?.value as T;
  }

  dehydrate(): WorkerDehydrateData {
    const built = this.buildSemanticTree(false);
    const s = built.state;
    const origin = this.safeOrigin(s.url);
    const originStorage: StorageOrigin | undefined =
      s.localStorage.length > 0 || s.sessionStorage.length > 0
        ? {
            origin,
            localStorage: s.localStorage,
            ...(s.sessionStorage.length > 0
              ? { sessionStorage: s.sessionStorage }
              : {}),
          }
        : undefined;

    return {
      currentUrl: s.url,
      title: s.title,
      ...(s.referrer ? { referrer: s.referrer } : {}),
      historyStack: s.historyStack,
      viewport: {
        ...this.opts.viewport,
        userAgent: this.opts.userAgent,
      },
      ...(originStorage ? { originStorage } : {}),
      nonHttpOnlyCookies: s.nonHttpOnlyCookies,
      ephemeralDomDraft: {
        ...(s.focusedCssPath ? { focusedSelector: s.focusedCssPath } : {}),
        scrollPosition: s.scrollPosition,
        dirtyInputs: s.dirtyInputs,
      },
      taintManifest: built.taintManifest,
    };
  }

  replayDraft(payload: WorkerReplayDraftPayload): number {
    this.lastBuiltTree = null;
    this.lastExportedState = null;
    this.runDriver("replayDraft", { draft: payload.draft });
    if (payload.taintManifest?.length) {
      this.extraTaintManifest.push(...payload.taintManifest);
    }
    return this.bumpEpoch().epoch;
  }

  inspectEscalation(): EscalationSentinelResult {
    const built = this.buildSemanticTree(false);
    return this.evaluateRuntimeEscalation(built.state, built.nodes);
  }

  url(): string {
    return this.lastExportedState?.url ?? this.currentUrl;
  }

  title(): string {
    if (!this.ctx) return "";
    const s = this.runDriver<ExtractedDomState>("exportState", null);
    this.lastExportedState = s;
    return s.title;
  }
}
