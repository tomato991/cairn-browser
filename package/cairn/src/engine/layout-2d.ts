import type {
  BoundingBox,
  HiddenTextTaintHit,
  LayoutComputationResult,
  LayoutNodeMetrics,
  LayoutTreeNode,
  LayoutViewport,
} from "./types.js";

export interface CharWidthMetrics {
  width: number;
  height: number;
  lineCount: number;
  cjkCount: number;
  latinCount: number;
}

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface BoxSides {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface MarginSides extends BoxSides {
  autoLeft: boolean;
  autoRight: boolean;
}

interface InternalNode {
  uid: string;
  tag: string;
  role: string;
  cssPath: string;
  source: LayoutTreeNode;
  style: Record<string, string>;
  attrs: Record<string, string>;
  parent: InternalNode | null;
  offsetParent: InternalNode | null;
  children: InternalNode[];
  domIndex: number;
  enterOrder: number;
  exitOrder: number;

  // Inherited / resolved styles
  display: string;
  position: string;
  boxSizing: string;
  fontSizePx: number;
  lineHeightPx: number;
  textIndentPx: number;
  color: RgbaColor | null;
  effectiveBg: RgbaColor;
  ownBgColor: RgbaColor | null;
  hasBgImageOrGradient: boolean;
  visibilityHidden: boolean;
  pointerEventsNone: boolean;
  effectiveOpacity: number;
  ownOpacity: number;
  zIndex: number | null;
  zIndexForPaint: number;
  createsStackingContext: boolean;
  stackingContextId: string;
  hasVisibleBorder: boolean;
  hasBackdropFilter: boolean;
  hasTransformOrFilter: boolean;
  translateX: number;
  translateY: number;
  overflowHidden: boolean;
  clipRectCollapsed: boolean;
  clipPathCollapsed: boolean;
  ancestorVisuallyClipped: boolean;
  hasOccludingSurface: boolean;
  isHiddenNode: boolean;

  // Resolved box model
  padding: BoxSides;
  border: BoxSides;
  margin: MarginSides;
  contentW: number;
  contentH: number;
  borderBoxW: number;
  borderBoxH: number;
  docX: number;
  docY: number;
  vpX: number;
  vpY: number;
  offsetLeft: number;
  offsetTop: number;
  visible: boolean;
  paintIndex: number;
  metrics?: LayoutNodeMetrics;
}

interface PositionedPending {
  node: InternalNode;
  containingBox: () => { x: number; y: number; width: number; height: number };
}

const BLOCK_TAGS = new Set([
  "html",
  "body",
  "div",
  "p",
  "section",
  "header",
  "footer",
  "main",
  "article",
  "nav",
  "aside",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "form",
  "fieldset",
  "legend",
  "figure",
  "figcaption",
  "blockquote",
  "pre",
  "address",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "dialog",
  "details",
  "summary",
  "hr",
]);

const INLINE_BLOCK_TAGS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "img",
  "svg",
  "canvas",
  "video",
  "audio",
  "iframe",
]);

const SOLID_CONTROL_OR_MEDIA_TAGS = new Set([
  "img",
  "svg",
  "canvas",
  "video",
  "iframe",
  "button",
  "input",
  "select",
  "textarea",
  "dialog",
]);

const NARROW_ASCII = new Set([
  "i",
  "I",
  "l",
  "1",
  ".",
  ",",
  "!",
  "|",
  ":",
  ";",
  "'",
]);

const WIDE_ASCII = new Set(["M", "W", "m", "w", "@", "#", "%", "&"]);

const NAMED_COLORS: Record<string, RgbaColor> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  yellow: { r: 255, g: 255, b: 0, a: 1 },
  cyan: { r: 0, g: 255, b: 255, a: 1 },
  aqua: { r: 0, g: 255, b: 255, a: 1 },
  magenta: { r: 255, g: 0, b: 255, a: 1 },
  fuchsia: { r: 255, g: 0, b: 255, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
  silver: { r: 192, g: 192, b: 192, a: 1 },
  lightgray: { r: 211, g: 211, b: 211, a: 1 },
  lightgrey: { r: 211, g: 211, b: 211, a: 1 },
  darkgray: { r: 169, g: 169, b: 169, a: 1 },
  darkgrey: { r: 169, g: 169, b: 169, a: 1 },
  maroon: { r: 128, g: 0, b: 0, a: 1 },
  olive: { r: 128, g: 128, b: 0, a: 1 },
  lime: { r: 0, g: 255, b: 0, a: 1 },
  teal: { r: 0, g: 128, b: 128, a: 1 },
  navy: { r: 0, g: 0, b: 128, a: 1 },
  purple: { r: 128, g: 0, b: 128, a: 1 },
  orange: { r: 255, g: 165, b: 0, a: 1 },
  pink: { r: 255, g: 192, b: 203, a: 1 },
  brown: { r: 165, g: 42, b: 42, a: 1 },
  rebeccapurple: { r: 102, g: 51, b: 153, a: 1 },
};

const DEFAULT_CANVAS_BG: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
const DEFAULT_TEXT_COLOR: RgbaColor = { r: 0, g: 0, b: 0, a: 1 };
const ZERO_BOX_SIDES: BoxSides = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
});
const ZERO_MARGIN_SIDES: MarginSides = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  autoLeft: false,
  autoRight: false,
});
const NO_BORDER_INFO: { sides: BoxSides; visible: boolean } = Object.freeze({
  sides: ZERO_BOX_SIDES,
  visible: false,
});

const paintOrderCache = new WeakMap<
  LayoutComputationResult,
  LayoutNodeMetrics[]
>();

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3100 && cp <= 0x312f) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2ffff)
  );
}

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    cp === 0x200d ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0xfeff ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff)
  );
}

function isEmojiCodePoint(cp: number): boolean {
  if (cp > 0xffff && !(cp >= 0x20000 && cp <= 0x2ffff)) {
    return true;
  }
  return (
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2b00 && cp <= 0x2bff)
  );
}

/**
 * Estimate wrapped text bounding dimensions using tiered Latin/CJK/Emoji character widths.
 */
export function estimateTextMetrics(
  text: string,
  fontSizePx = 16,
  maxWidthPx?: number,
): CharWidthMetrics {
  const fs =
    typeof fontSizePx === "number" &&
    Number.isFinite(fontSizePx) &&
    fontSizePx >= 0
      ? fontSizePx
      : 16;
  const normalized = String(text ?? "")
    .replace(/[ \t\r\f\v]+/g, " ")
    .trim();
  if (!normalized) {
    return {
      width: 0,
      height: fs === 0 ? 0 : Math.round(fs * 1.25),
      lineCount: 1,
      cjkCount: 0,
      latinCount: 0,
    };
  }

  const wrapLimit =
    typeof maxWidthPx === "number" &&
    Number.isFinite(maxWidthPx) &&
    maxWidthPx > 0
      ? maxWidthPx
      : Infinity;

  let cjkCount = 0;
  let latinCount = 0;
  let lineCount = 1;
  let curLineWidth = 0;
  let maxLineWidth = 0;
  const spaceW = 0.28 * fs;

  const paragraphs = normalized.split("\n");
  for (let p = 0; p < paragraphs.length; p++) {
    if (p > 0) {
      if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
      curLineWidth = 0;
      lineCount++;
    }
    const para = paragraphs[p].trim();
    if (!para) continue;

    // Tokenize into whitespace, individual CJK/emoji breakable chars, or Latin word runs
    const wordWidths: number[] = [];
    let wordWidth = 0;
    let pendingSpace = false;

    const flushWord = () => {
      if (wordWidths.length === 0) return;
      const neededSpace = pendingSpace && curLineWidth > 0 ? spaceW : 0;
      if (
        curLineWidth > 0 &&
        curLineWidth + neededSpace + wordWidth > wrapLimit
      ) {
        if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
        curLineWidth = 0;
        lineCount++;
        pendingSpace = false;
      } else if (neededSpace > 0) {
        curLineWidth += neededSpace;
        pendingSpace = false;
      }

      if (wordWidth <= wrapLimit || wrapLimit === Infinity) {
        curLineWidth += wordWidth;
      } else {
        // Word exceeds maxWidthPx; break character-by-character
        for (let i = 0; i < wordWidths.length; i++) {
          const cw = wordWidths[i];
          if (curLineWidth > 0 && curLineWidth + cw > wrapLimit) {
            if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
            curLineWidth = cw;
            lineCount++;
          } else {
            curLineWidth += cw;
          }
        }
      }
      wordWidths.length = 0;
      wordWidth = 0;
    };

    for (const ch of para) {
      const cp = ch.codePointAt(0)!;
      if (isZeroWidthCodePoint(cp)) {
        continue;
      }
      if (ch === " ") {
        flushWord();
        pendingSpace = true;
        continue;
      }

      let charW: number;
      if (isCjkCodePoint(cp)) {
        charW = 1.0 * fs;
        cjkCount++;
        flushWord();
        const neededSpace = pendingSpace && curLineWidth > 0 ? spaceW : 0;
        if (
          curLineWidth > 0 &&
          curLineWidth + neededSpace + charW > wrapLimit
        ) {
          if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
          curLineWidth = charW;
          lineCount++;
        } else {
          curLineWidth += neededSpace + charW;
        }
        pendingSpace = false;
        continue;
      }

      if (isEmojiCodePoint(cp)) {
        charW = 1.15 * fs;
        flushWord();
        const neededSpace = pendingSpace && curLineWidth > 0 ? spaceW : 0;
        if (
          curLineWidth > 0 &&
          curLineWidth + neededSpace + charW > wrapLimit
        ) {
          if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
          curLineWidth = charW;
          lineCount++;
        } else {
          curLineWidth += neededSpace + charW;
        }
        pendingSpace = false;
        continue;
      }

      latinCount++;
      if (NARROW_ASCII.has(ch)) {
        charW = 0.36 * fs;
      } else if (WIDE_ASCII.has(ch)) {
        charW = 0.82 * fs;
      } else {
        charW = 0.56 * fs;
      }
      wordWidths.push(charW);
      wordWidth += charW;
    }
    flushWord();
  }

  if (curLineWidth > maxLineWidth) {
    maxLineWidth = curLineWidth;
  }

  const finalWidth =
    wrapLimit < Infinity && maxLineWidth > wrapLimit
      ? Math.ceil(maxLineWidth)
      : Math.ceil(maxLineWidth);
  const finalHeight = fs === 0 ? 0 : Math.ceil(lineCount * fs * 1.25);

  return {
    width: finalWidth,
    height: finalHeight,
    lineCount,
    cjkCount,
    latinCount,
  };
}

function getStyleProp(
  style: Record<string, string>,
  camel: string,
  kebab: string,
): string | undefined {
  const val = style[camel] ?? style[kebab];
  return val !== undefined && val !== "" ? val.trim() : undefined;
}

function parseInlineStyleString(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = raw.split(";");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) continue;
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function parseRgbaColor(raw: string | undefined): RgbaColor | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "inherit" || s === "initial" || s === "unset") return null;
  if (s in NAMED_COLORS) return NAMED_COLORS[s];

  if (s[0] === "#") {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if (
        Number.isNaN(r) ||
        Number.isNaN(g) ||
        Number.isNaN(b) ||
        Number.isNaN(a)
      )
        return null;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (
        Number.isNaN(r) ||
        Number.isNaN(g) ||
        Number.isNaN(b) ||
        Number.isNaN(a)
      )
        return null;
      return { r, g, b, a };
    }
    return null;
  }

  if (s.startsWith("rgb")) {
    const open = s.indexOf("(");
    const close = s.lastIndexOf(")");
    if (open < 0 || close <= open) return null;
    const inner = s.slice(open + 1, close).trim();
    const slashIdx = inner.indexOf("/");
    let rgbPart = inner;
    let alphaPart: string | undefined;
    if (slashIdx >= 0) {
      rgbPart = inner.slice(0, slashIdx).trim();
      alphaPart = inner.slice(slashIdx + 1).trim();
    }
    const tokens = rgbPart.includes(",")
      ? rgbPart.split(",").map((t) => t.trim())
      : rgbPart.split(/\s+/);
    if (tokens.length < 3) return null;

    const parseChan = (t: string): number => {
      if (t.endsWith("%")) {
        return Math.round((parseFloat(t) / 100) * 255);
      }
      return Math.round(parseFloat(t));
    };
    const r = parseChan(tokens[0]);
    const g = parseChan(tokens[1]);
    const b = parseChan(tokens[2]);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;

    let a = 1;
    const rawA = alphaPart ?? tokens[3];
    if (rawA !== undefined) {
      a = rawA.endsWith("%") ? parseFloat(rawA) / 100 : parseFloat(rawA);
      if (Number.isNaN(a)) a = 1;
    }
    return {
      r: Math.max(0, Math.min(255, r)),
      g: Math.max(0, Math.min(255, g)),
      b: Math.max(0, Math.min(255, b)),
      a: Math.max(0, Math.min(1, a)),
    };
  }

  return null;
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: Math.round((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a),
    g: Math.round((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a),
    b: Math.round((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a),
    a,
  };
}

function colorsVisuallyEqual(a: RgbaColor, b: RgbaColor): boolean {
  return (
    Math.abs(a.r - b.r) <= 1 &&
    Math.abs(a.g - b.g) <= 1 &&
    Math.abs(a.b - b.b) <= 1 &&
    a.a > 0.05 &&
    b.a > 0.05
  );
}

function extractBackgroundInfo(style: Record<string, string>): {
  bgColor: RgbaColor | null;
  hasBgImageOrGradient: boolean;
} {
  const bgColorRaw = getStyleProp(style, "backgroundColor", "background-color");
  const bgRaw = getStyleProp(style, "background", "background");
  const bgImgRaw = getStyleProp(style, "backgroundImage", "background-image");

  let bgColor = bgColorRaw ? parseRgbaColor(bgColorRaw) : null;
  let hasBgImageOrGradient = false;

  if (bgImgRaw && bgImgRaw !== "none" && bgImgRaw !== "initial") {
    if (/url\(|gradient\(/i.test(bgImgRaw)) {
      hasBgImageOrGradient = true;
    }
  }

  if (bgRaw && bgRaw !== "none" && bgRaw !== "initial") {
    if (/url\(|gradient\(/i.test(bgRaw)) {
      hasBgImageOrGradient = true;
    }
    if (!bgColor) {
      // Try full value first (handles rgb(...) / rgba(...) / #hex / named)
      bgColor = parseRgbaColor(bgRaw);
      if (!bgColor) {
        // Scan tokens separated by whitespace outside parens
        const match = bgRaw.match(
          /rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}|\b[a-zA-Z]+\b/g,
        );
        if (match) {
          for (const tok of match) {
            const parsed = parseRgbaColor(tok);
            if (parsed) {
              bgColor = parsed;
              break;
            }
          }
        }
      }
    }
  }

  return { bgColor, hasBgImageOrGradient };
}

function parseSingleLength(
  raw: string | undefined,
  percentBase: number,
  emBase: number,
  remBase: number,
  vw: number,
  vh: number,
): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (
    !s ||
    s === "auto" ||
    s === "none" ||
    s === "normal" ||
    s === "initial" ||
    s === "unset" ||
    s === "min-content" ||
    s === "max-content" ||
    s === "fit-content"
  ) {
    return undefined;
  }

  if (s.startsWith("calc(") && s.endsWith(")")) {
    const expr = s.slice(5, -1).trim();
    const m = expr.match(/^(.+?)\s+([+-])\s+(.+)$/);
    if (m) {
      const lhs = parseSingleLength(m[1], percentBase, emBase, remBase, vw, vh);
      const rhs = parseSingleLength(m[3], percentBase, emBase, remBase, vw, vh);
      if (lhs !== undefined && rhs !== undefined) {
        return m[2] === "+" ? lhs + rhs : lhs - rhs;
      }
    }
    return undefined;
  }

  if (s === "0") return 0;
  if (s.endsWith("px")) {
    const v = parseFloat(s.slice(0, -2));
    return Number.isFinite(v) ? v : undefined;
  }
  if (s.endsWith("rem")) {
    const v = parseFloat(s.slice(0, -3));
    return Number.isFinite(v) ? v * remBase : undefined;
  }
  if (s.endsWith("em")) {
    const v = parseFloat(s.slice(0, -2));
    return Number.isFinite(v) ? v * emBase : undefined;
  }
  if (s.endsWith("vw")) {
    const v = parseFloat(s.slice(0, -2));
    return Number.isFinite(v) ? (v * vw) / 100 : undefined;
  }
  if (s.endsWith("vh")) {
    const v = parseFloat(s.slice(0, -2));
    return Number.isFinite(v) ? (v * vh) / 100 : undefined;
  }
  if (s.endsWith("vmin")) {
    const v = parseFloat(s.slice(0, -4));
    return Number.isFinite(v) ? (v * Math.min(vw, vh)) / 100 : undefined;
  }
  if (s.endsWith("vmax")) {
    const v = parseFloat(s.slice(0, -4));
    return Number.isFinite(v) ? (v * Math.max(vw, vh)) / 100 : undefined;
  }
  if (s.endsWith("%")) {
    const v = parseFloat(s.slice(0, -1));
    return Number.isFinite(v) ? (v * percentBase) / 100 : undefined;
  }
  const num = Number(s);
  return Number.isFinite(num) ? num : undefined;
}

function splitBoxTokens(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0 && /\s/.test(ch)) {
      if (start >= 0) {
        out.push(raw.slice(start, i));
        start = -1;
      }
      continue;
    }
    if (start < 0 && !/\s/.test(ch)) start = i;
  }
  if (start >= 0) out.push(raw.slice(start));
  return out;
}

function parsePaddingSides(
  style: Record<string, string>,
  percentBase: number,
  emBase: number,
  remBase: number,
  vw: number,
  vh: number,
  defaultSides: BoxSides,
): BoxSides {
  const shorthand = style.padding;
  const sTop = style.paddingTop ?? style["padding-top"];
  const sRight = style.paddingRight ?? style["padding-right"];
  const sBottom = style.paddingBottom ?? style["padding-bottom"];
  const sLeft = style.paddingLeft ?? style["padding-left"];
  if (
    shorthand === undefined &&
    sTop === undefined &&
    sRight === undefined &&
    sBottom === undefined &&
    sLeft === undefined
  ) {
    return defaultSides;
  }

  let top = defaultSides.top;
  let right = defaultSides.right;
  let bottom = defaultSides.bottom;
  let left = defaultSides.left;

  if (shorthand) {
    const toks = splitBoxTokens(shorthand);
    const vals = toks.map(
      (t) => parseSingleLength(t, percentBase, emBase, remBase, vw, vh) ?? 0,
    );
    if (vals.length === 1) {
      top = right = bottom = left = Math.max(0, vals[0]);
    } else if (vals.length === 2) {
      top = bottom = Math.max(0, vals[0]);
      right = left = Math.max(0, vals[1]);
    } else if (vals.length === 3) {
      top = Math.max(0, vals[0]);
      right = left = Math.max(0, vals[1]);
      bottom = Math.max(0, vals[2]);
    } else if (vals.length >= 4) {
      top = Math.max(0, vals[0]);
      right = Math.max(0, vals[1]);
      bottom = Math.max(0, vals[2]);
      left = Math.max(0, vals[3]);
    }
  }

  const pTop = parseSingleLength(
    getStyleProp(style, "paddingTop", "padding-top"),
    percentBase,
    emBase,
    remBase,
    vw,
    vh,
  );
  const pRight = parseSingleLength(
    getStyleProp(style, "paddingRight", "padding-right"),
    percentBase,
    emBase,
    remBase,
    vw,
    vh,
  );
  const pBottom = parseSingleLength(
    getStyleProp(style, "paddingBottom", "padding-bottom"),
    percentBase,
    emBase,
    remBase,
    vw,
    vh,
  );
  const pLeft = parseSingleLength(
    getStyleProp(style, "paddingLeft", "padding-left"),
    percentBase,
    emBase,
    remBase,
    vw,
    vh,
  );

  if (pTop !== undefined) top = Math.max(0, pTop);
  if (pRight !== undefined) right = Math.max(0, pRight);
  if (pBottom !== undefined) bottom = Math.max(0, pBottom);
  if (pLeft !== undefined) left = Math.max(0, pLeft);

  return { top, right, bottom, left };
}

function parseMarginSides(
  style: Record<string, string>,
  percentBase: number,
  emBase: number,
  remBase: number,
  vw: number,
  vh: number,
): MarginSides {
  const shorthand = style.margin;
  const mTopRaw = style.marginTop ?? style["margin-top"];
  const mRightRaw = style.marginRight ?? style["margin-right"];
  const mBottomRaw = style.marginBottom ?? style["margin-bottom"];
  const mLeftRaw = style.marginLeft ?? style["margin-left"];
  if (
    shorthand === undefined &&
    mTopRaw === undefined &&
    mRightRaw === undefined &&
    mBottomRaw === undefined &&
    mLeftRaw === undefined
  ) {
    return ZERO_MARGIN_SIDES;
  }

  let top = 0;
  let right = 0;
  let bottom = 0;
  let left = 0;
  let autoLeft = false;
  let autoRight = false;

  if (shorthand) {
    const toks = splitBoxTokens(shorthand);
    const parseTok = (t: string): { v: number; auto: boolean } => {
      if (t.toLowerCase() === "auto") return { v: 0, auto: true };
      return {
        v: parseSingleLength(t, percentBase, emBase, remBase, vw, vh) ?? 0,
        auto: false,
      };
    };
    const vals = toks.map(parseTok);
    if (vals.length === 1) {
      top = right = bottom = left = vals[0].v;
      autoLeft = autoRight = vals[0].auto;
    } else if (vals.length === 2) {
      top = bottom = vals[0].v;
      right = left = vals[1].v;
      autoLeft = autoRight = vals[1].auto;
    } else if (vals.length === 3) {
      top = vals[0].v;
      right = left = vals[1].v;
      bottom = vals[2].v;
      autoLeft = autoRight = vals[1].auto;
    } else if (vals.length >= 4) {
      top = vals[0].v;
      right = vals[1].v;
      bottom = vals[2].v;
      left = vals[3].v;
      autoRight = vals[1].auto;
      autoLeft = vals[3].auto;
    }
  }

  if (mTopRaw !== undefined) {
    top =
      parseSingleLength(mTopRaw, percentBase, emBase, remBase, vw, vh) ?? top;
  }
  if (mRightRaw !== undefined) {
    if (mRightRaw.trim().toLowerCase() === "auto") {
      right = 0;
      autoRight = true;
    } else {
      right =
        parseSingleLength(mRightRaw, percentBase, emBase, remBase, vw, vh) ??
        right;
      autoRight = false;
    }
  }
  if (mBottomRaw !== undefined) {
    bottom =
      parseSingleLength(mBottomRaw, percentBase, emBase, remBase, vw, vh) ??
      bottom;
  }
  if (mLeftRaw !== undefined) {
    if (mLeftRaw.trim().toLowerCase() === "auto") {
      left = 0;
      autoLeft = true;
    } else {
      left =
        parseSingleLength(mLeftRaw, percentBase, emBase, remBase, vw, vh) ??
        left;
      autoLeft = false;
    }
  }

  return { top, right, bottom, left, autoLeft, autoRight };
}

function parseBorderInfo(
  style: Record<string, string>,
  emBase: number,
  remBase: number,
  vw: number,
  vh: number,
): { sides: BoxSides; visible: boolean } {
  const bAll = style.border;
  const bw = style.borderWidth ?? style["border-width"];
  const bs = style.borderStyle ?? style["border-style"];
  const bc = style.borderColor ?? style["border-color"];
  const bTop = style.borderTop ?? style["border-top"];
  const bTopW = style.borderTopWidth ?? style["border-top-width"];
  const bRight = style.borderRight ?? style["border-right"];
  const bRightW = style.borderRightWidth ?? style["border-right-width"];
  const bBottom = style.borderBottom ?? style["border-bottom"];
  const bBottomW = style.borderBottomWidth ?? style["border-bottom-width"];
  const bLeft = style.borderLeft ?? style["border-left"];
  const bLeftW = style.borderLeftWidth ?? style["border-left-width"];
  if (
    bAll === undefined &&
    bw === undefined &&
    bs === undefined &&
    bc === undefined &&
    bTop === undefined &&
    bTopW === undefined &&
    bRight === undefined &&
    bRightW === undefined &&
    bBottom === undefined &&
    bBottomW === undefined &&
    bLeft === undefined &&
    bLeftW === undefined
  ) {
    return NO_BORDER_INFO;
  }

  let top = 0;
  let right = 0;
  let bottom = 0;
  let left = 0;
  let hasBorderStyle = false;
  let borderColorVisible = true;

  const parseBorderShorthand = (
    raw: string,
  ): { w: number; visible: boolean } => {
    const s = raw.trim().toLowerCase();
    if (!s || s === "none" || s === "0" || s === "hidden") {
      return { w: 0, visible: false };
    }
    const toks = splitBoxTokens(s);
    let w = 1;
    let vis = true;
    for (const tok of toks) {
      if (tok === "none" || tok === "hidden") {
        return { w: 0, visible: false };
      }
      if (tok === "thin") w = 1;
      else if (tok === "medium") w = 3;
      else if (tok === "thick") w = 5;
      else if (
        tok === "solid" ||
        tok === "dashed" ||
        tok === "dotted" ||
        tok === "double" ||
        tok === "groove" ||
        tok === "ridge" ||
        tok === "inset" ||
        tok === "outset"
      ) {
        vis = true;
      } else {
        const len = parseSingleLength(tok, 0, emBase, remBase, vw, vh);
        if (len !== undefined) {
          w = Math.max(0, len);
        } else {
          const col = parseRgbaColor(tok);
          if (col && col.a <= 0) vis = false;
        }
      }
    }
    return { w, visible: vis && w > 0 };
  };

  if (bAll) {
    const parsed = parseBorderShorthand(bAll);
    top = right = bottom = left = parsed.w;
    hasBorderStyle = parsed.visible;
  }

  if (bw) {
    const toks = splitBoxTokens(bw);
    const vals = toks.map((t) =>
      Math.max(0, parseSingleLength(t, 0, emBase, remBase, vw, vh) ?? 0),
    );
    if (vals.length === 1) top = right = bottom = left = vals[0];
    else if (vals.length === 2) {
      top = bottom = vals[0];
      right = left = vals[1];
    } else if (vals.length === 3) {
      top = vals[0];
      right = left = vals[1];
      bottom = vals[2];
    } else if (vals.length >= 4) {
      top = vals[0];
      right = vals[1];
      bottom = vals[2];
      left = vals[3];
    }
  }

  if (bs) {
    const lower = bs.trim().toLowerCase();
    if (lower !== "none" && lower !== "hidden") hasBorderStyle = true;
    else hasBorderStyle = false;
  }
  if (bc) {
    const col = parseRgbaColor(bc);
    if (col && col.a <= 0) borderColorVisible = false;
  }

  if (bTop) {
    const p = parseBorderShorthand(bTop);
    top = p.w;
    if (p.visible) hasBorderStyle = true;
  }
  if (bTopW !== undefined) {
    const sideW = parseSingleLength(bTopW, 0, emBase, remBase, vw, vh);
    if (sideW !== undefined) top = Math.max(0, sideW);
  }
  if (bRight) {
    const p = parseBorderShorthand(bRight);
    right = p.w;
    if (p.visible) hasBorderStyle = true;
  }
  if (bRightW !== undefined) {
    const sideW = parseSingleLength(bRightW, 0, emBase, remBase, vw, vh);
    if (sideW !== undefined) right = Math.max(0, sideW);
  }
  if (bBottom) {
    const p = parseBorderShorthand(bBottom);
    bottom = p.w;
    if (p.visible) hasBorderStyle = true;
  }
  if (bBottomW !== undefined) {
    const sideW = parseSingleLength(bBottomW, 0, emBase, remBase, vw, vh);
    if (sideW !== undefined) bottom = Math.max(0, sideW);
  }
  if (bLeft) {
    const p = parseBorderShorthand(bLeft);
    left = p.w;
    if (p.visible) hasBorderStyle = true;
  }
  if (bLeftW !== undefined) {
    const sideW = parseSingleLength(bLeftW, 0, emBase, remBase, vw, vh);
    if (sideW !== undefined) left = Math.max(0, sideW);
  }

  const hasWidth = top > 0 || right > 0 || bottom > 0 || left > 0;
  // If borderWidth > 0 and no explicit borderStyle=none, treat as visible if border/borderStyle/borderWidth was set cleanly
  const visible =
    hasWidth && borderColorVisible && (hasBorderStyle || bs === undefined);

  return { sides: { top, right, bottom, left }, visible };
}

function parseTransformTranslate(
  raw: string | undefined,
  emBase: number,
  remBase: number,
  vw: number,
  vh: number,
): { tx: number; ty: number; hasTransform: boolean } {
  if (!raw || raw === "none" || raw === "initial" || raw === "unset") {
    return { tx: 0, ty: 0, hasTransform: false };
  }
  let tx = 0;
  let ty = 0;
  const txMatch = raw.match(/translateX\(\s*([^)]+)\s*\)/i);
  if (txMatch) {
    tx += parseSingleLength(txMatch[1], 0, emBase, remBase, vw, vh) ?? 0;
  }
  const tyMatch = raw.match(/translateY\(\s*([^)]+)\s*\)/i);
  if (tyMatch) {
    ty += parseSingleLength(tyMatch[1], 0, emBase, remBase, vw, vh) ?? 0;
  }
  const tMatch = raw.match(/translate\(\s*([^,)]+)(?:\s*,\s*([^)]+))?\s*\)/i);
  if (tMatch) {
    tx += parseSingleLength(tMatch[1], 0, emBase, remBase, vw, vh) ?? 0;
    if (tMatch[2]) {
      ty += parseSingleLength(tMatch[2], 0, emBase, remBase, vw, vh) ?? 0;
    }
  }
  return { tx, ty, hasTransform: true };
}

function isClipRectCollapsed(raw: string | undefined): boolean {
  if (!raw || raw === "auto" || raw === "none") return false;
  const m = raw.match(/rect\(\s*([^)]+)\s*\)/i);
  if (!m) return false;
  const parts = m[1].includes(",")
    ? m[1].split(",").map((p) => p.trim())
    : m[1].trim().split(/\s+/);
  if (parts.length !== 4) return false;
  const vals = parts.map((p) => parseFloat(p));
  if (vals.some((v) => Number.isNaN(v))) return false;
  // rect(top, right, bottom, left)
  const height = vals[2] - vals[0];
  const width = vals[1] - vals[3];
  return width <= 1 && height <= 1;
}

function isClipPathCollapsed(raw: string | undefined): boolean {
  if (!raw || raw === "none" || raw === "initial") return false;
  const s = raw.trim().toLowerCase();
  const insetMatch = s.match(/^inset\(\s*([^)]+)\s*\)/);
  if (insetMatch) {
    const toks = insetMatch[1].split(/\s+/);
    const pct = (tok: string): number => {
      if (tok.endsWith("%")) return parseFloat(tok);
      return 0;
    };
    const vals = toks.map(pct);
    if (vals.length === 1) return vals[0] >= 50;
    if (vals.length === 2) return vals[0] >= 50 || vals[1] >= 50;
    if (vals.length === 3) return vals[0] + vals[2] >= 100 || vals[1] >= 50;
    if (vals.length >= 4)
      return vals[0] + vals[2] >= 100 || vals[1] + vals[3] >= 100;
  }
  if (/^circle\(\s*0(?:px|%|em|rem)?(?:\s+at|\s*\))/.test(s)) return true;
  if (/^polygon\(\s*0[^,]*,\s*0[^,]*,\s*0/.test(s)) return true;
  return false;
}

function defaultDisplayForTag(tag: string): string {
  if (INLINE_BLOCK_TAGS.has(tag)) return "inline-block";
  if (BLOCK_TAGS.has(tag)) return "block";
  return "inline";
}

function clamp(
  v: number,
  minV: number | undefined,
  maxV: number | undefined,
): number {
  let out = v;
  if (maxV !== undefined && out > maxV) out = maxV;
  if (minV !== undefined && out < minV) out = minV;
  return Math.max(0, out);
}

interface GridTrack {
  kind: "px" | "fr" | "auto";
  value: number;
  minPx?: number;
}

function expandRepeatTracks(raw: string): string {
  return raw.replace(
    /repeat\(\s*(\d+)\s*,\s*([^)]+)\)/gi,
    (_match, countStr, body) => {
      const count = Math.max(1, Math.min(64, parseInt(countStr, 10) || 1));
      return Array(count).fill(body.trim()).join(" ");
    },
  );
}

function parseGridTracks(
  raw: string | undefined,
  availPx: number,
  gapPx: number,
  emBase: number,
  remBase: number,
  vw: number,
  vh: number,
): GridTrack[] {
  if (!raw || raw === "none") return [];
  const trimmed = raw.trim();

  // Handle repeat(auto-fill|auto-fit, minmax(min, max))
  const autoFillMatch = trimmed.match(
    /^repeat\(\s*auto-(?:fill|fit)\s*,\s*minmax\(\s*([^,]+)\s*,\s*([^)]+)\)\s*\)$/i,
  );
  if (autoFillMatch) {
    const minPx =
      parseSingleLength(autoFillMatch[1], availPx, emBase, remBase, vw, vh) ??
      100;
    const maxRaw = autoFillMatch[2].trim();
    const count = Math.max(
      1,
      Math.floor((availPx + gapPx) / Math.max(1, minPx + gapPx)),
    );
    const isFr = maxRaw.endsWith("fr");
    const frVal = isFr ? parseFloat(maxRaw) || 1 : 1;
    return Array.from({ length: count }, () =>
      isFr
        ? { kind: "fr", value: frVal, minPx }
        : {
            kind: "px",
            value:
              parseSingleLength(maxRaw, availPx, emBase, remBase, vw, vh) ??
              minPx,
          },
    );
  }

  const expanded = expandRepeatTracks(trimmed);
  const tokens = splitBoxTokens(expanded);
  const tracks: GridTrack[] = [];
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower.endsWith("fr")) {
      tracks.push({ kind: "fr", value: Math.max(0, parseFloat(lower) || 1) });
    } else if (lower.startsWith("minmax(") && lower.endsWith(")")) {
      const inner = lower.slice(7, -1);
      const comma = inner.indexOf(",");
      if (comma >= 0) {
        const minTok = inner.slice(0, comma).trim();
        const maxTok = inner.slice(comma + 1).trim();
        const minPx =
          parseSingleLength(minTok, availPx, emBase, remBase, vw, vh) ?? 0;
        if (maxTok.endsWith("fr")) {
          tracks.push({
            kind: "fr",
            value: Math.max(0, parseFloat(maxTok) || 1),
            minPx,
          });
        } else {
          const maxPx = parseSingleLength(
            maxTok,
            availPx,
            emBase,
            remBase,
            vw,
            vh,
          );
          tracks.push(
            maxPx !== undefined
              ? { kind: "px", value: Math.max(minPx, maxPx) }
              : { kind: "auto", value: 0, minPx },
          );
        }
      } else {
        tracks.push({ kind: "auto", value: 0 });
      }
    } else if (lower === "auto") {
      tracks.push({ kind: "auto", value: 0 });
    } else {
      const px = parseSingleLength(lower, availPx, emBase, remBase, vw, vh);
      if (px !== undefined) {
        tracks.push({ kind: "px", value: Math.max(0, px) });
      } else {
        tracks.push({ kind: "auto", value: 0 });
      }
    }
  }
  return tracks;
}

function parseGridPlacement(raw: string | undefined): {
  start?: number;
  span: number;
} {
  if (!raw || raw === "auto") return { span: 1 };
  const s = raw.trim().toLowerCase();
  const slash = s.indexOf("/");
  if (slash >= 0) {
    const left = s.slice(0, slash).trim();
    const right = s.slice(slash + 1).trim();
    const startNum = parseInt(left, 10);
    if (right.startsWith("span")) {
      const sp = parseInt(right.slice(4).trim(), 10);
      return {
        start: Number.isFinite(startNum) ? startNum : undefined,
        span: Number.isFinite(sp) && sp > 0 ? sp : 1,
      };
    }
    const endNum = parseInt(right, 10);
    if (
      Number.isFinite(startNum) &&
      Number.isFinite(endNum) &&
      endNum > startNum
    ) {
      return { start: startNum, span: endNum - startNum };
    }
    return {
      start: Number.isFinite(startNum) ? startNum : undefined,
      span: 1,
    };
  }
  if (s.startsWith("span")) {
    const sp = parseInt(s.slice(4).trim(), 10);
    return { span: Number.isFinite(sp) && sp > 0 ? sp : 1 };
  }
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? { start: n, span: 1 } : { span: 1 };
}

/**
 * Compute 2D layout boxes, stacking contexts, occlusion, and hidden-text taints.
 */
export function computeLayout2d(
  root: LayoutTreeNode,
  viewport: LayoutViewport,
): LayoutComputationResult {
  const vw = Math.max(1, viewport?.width ?? 1280);
  const vh = Math.max(1, viewport?.height ?? 720);
  const scrollX = viewport?.scrollX ?? 0;
  const scrollY = viewport?.scrollY ?? 0;

  let orderCounter = 0;
  let rootFontSizePx = 16;
  const allNodes: InternalNode[] = [];
  const fixedPending: InternalNode[] = [];

  // Pass 1: Build internal tree, resolve inherited styles, compute DFS enter/exit timestamps
  function buildTree(
    src: LayoutTreeNode,
    parent: InternalNode | null,
    domIndex: number,
    parentVisHidden: boolean,
    parentPointerNone: boolean,
    parentFontSizePx: number,
    parentColor: RgbaColor,
    parentEffectiveBg: RgbaColor,
    parentOpacity: number,
    parentTextIndentPx: number,
    parentAncestorClipped: boolean,
    parentStackingId: string,
    parentDisplayNone: boolean,
  ): InternalNode {
    const tag = (src.tag || "div").toLowerCase();
    const attrs = src.attrs ?? {};
    const style =
      src.style && Object.keys(src.style).length > 0
        ? src.style
        : attrs.style
          ? parseInlineStyleString(attrs.style)
          : {};

    const hasHiddenAttr =
      attrs.hidden !== undefined && attrs.hidden !== "false";
    const rawDisplay = getStyleProp(style, "display", "display")?.toLowerCase();
    const inputType = (attrs.type ?? "").toLowerCase();
    const isHiddenInput = tag === "input" && inputType === "hidden";
    const isDisplayNone =
      parentDisplayNone ||
      hasHiddenAttr ||
      rawDisplay === "none" ||
      isHiddenInput;
    const display = isDisplayNone
      ? "none"
      : rawDisplay || defaultDisplayForTag(tag);

    const rawPos = getStyleProp(style, "position", "position")?.toLowerCase();
    const position =
      rawPos === "relative" ||
      rawPos === "absolute" ||
      rawPos === "fixed" ||
      rawPos === "sticky"
        ? rawPos
        : "static";

    const rawBoxSizing = getStyleProp(
      style,
      "boxSizing",
      "box-sizing",
    )?.toLowerCase();
    const boxSizing =
      rawBoxSizing === "border-box" || rawBoxSizing === "content-box"
        ? rawBoxSizing
        : tag === "input" ||
            tag === "textarea" ||
            tag === "select" ||
            tag === "button"
          ? "border-box"
          : "content-box";

    const fontSizeRaw = getStyleProp(style, "fontSize", "font-size");
    let fontSizePx = parentFontSizePx;
    if (fontSizeRaw !== undefined) {
      const parsedFs = parseSingleLength(
        fontSizeRaw,
        parentFontSizePx,
        parentFontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      if (parsedFs !== undefined && parsedFs >= 0) {
        fontSizePx = parsedFs;
      }
    }
    if (!parent) {
      rootFontSizePx = fontSizePx > 0 ? fontSizePx : 16;
    }

    const rawLineHeight = getStyleProp(style, "lineHeight", "line-height");
    let lineHeightPx = fontSizePx * 1.25;
    if (rawLineHeight) {
      const lhNum = Number(rawLineHeight);
      if (Number.isFinite(lhNum) && lhNum > 0) {
        lineHeightPx = lhNum * fontSizePx;
      } else {
        const lhLen = parseSingleLength(
          rawLineHeight,
          fontSizePx,
          fontSizePx,
          rootFontSizePx,
          vw,
          vh,
        );
        if (lhLen !== undefined && lhLen >= 0) lineHeightPx = lhLen;
      }
    }

    const rawVis = getStyleProp(
      style,
      "visibility",
      "visibility",
    )?.toLowerCase();
    const visibilityHidden =
      rawVis === "hidden" || rawVis === "collapse"
        ? true
        : rawVis === "visible"
          ? false
          : parentVisHidden;

    const rawPe = getStyleProp(
      style,
      "pointerEvents",
      "pointer-events",
    )?.toLowerCase();
    const pointerEventsNone =
      rawPe === "none" ? true : rawPe === "auto" ? false : parentPointerNone;

    const rawOpacity = getStyleProp(style, "opacity", "opacity");
    let ownOpacity = 1;
    if (rawOpacity !== undefined) {
      const op = parseFloat(rawOpacity);
      if (Number.isFinite(op)) ownOpacity = Math.max(0, Math.min(1, op));
    }
    const effectiveOpacity = parentOpacity * ownOpacity;

    const ownColor = parseRgbaColor(getStyleProp(style, "color", "color"));
    const color = ownColor ?? parentColor;

    const { bgColor: ownBgColor, hasBgImageOrGradient } =
      extractBackgroundInfo(style);
    let effectiveBg = parentEffectiveBg;
    if (!isDisplayNone && ownBgColor && ownBgColor.a > 0) {
      effectiveBg =
        ownBgColor.a >= 0.99
          ? ownBgColor
          : compositeOver(ownBgColor, parentEffectiveBg);
    }

    const rawTextIndent = getStyleProp(style, "textIndent", "text-indent");
    let textIndentPx = parentTextIndentPx;
    if (rawTextIndent !== undefined) {
      const ti = parseSingleLength(
        rawTextIndent,
        vw,
        fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      if (ti !== undefined) textIndentPx = ti;
    }

    const rawZ = getStyleProp(style, "zIndex", "z-index")?.toLowerCase();
    let zIndex: number | null = null;
    if (rawZ !== undefined && rawZ !== "auto") {
      const zi = parseInt(rawZ, 10);
      if (Number.isFinite(zi)) zIndex = zi;
    }

    const transformRaw = getStyleProp(style, "transform", "transform");
    const filterRaw = getStyleProp(style, "filter", "filter");
    const backdropRaw = getStyleProp(
      style,
      "backdropFilter",
      "backdrop-filter",
    );
    const isolationRaw = getStyleProp(
      style,
      "isolation",
      "isolation",
    )?.toLowerCase();

    const { tx, ty, hasTransform } = parseTransformTranslate(
      transformRaw,
      fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const hasFilter =
      filterRaw !== undefined &&
      filterRaw !== "none" &&
      filterRaw !== "initial";
    const hasBackdropFilter =
      backdropRaw !== undefined &&
      backdropRaw !== "none" &&
      backdropRaw !== "initial";
    const hasTransformOrFilter = hasTransform || hasFilter || hasBackdropFilter;

    const parentIsFlexOrGrid =
      parent !== null &&
      (parent.display === "flex" ||
        parent.display === "inline-flex" ||
        parent.display === "grid" ||
        parent.display === "inline-grid");

    const createsStackingContext =
      parent === null ||
      (position !== "static" && zIndex !== null) ||
      (parentIsFlexOrGrid && zIndex !== null) ||
      ownOpacity < 1 ||
      hasTransformOrFilter ||
      isolationRaw === "isolate";

    const stackingContextId = createsStackingContext
      ? src.uid
      : parentStackingId;

    const borderInfo = parseBorderInfo(
      style,
      fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const hasVisibleBorder = borderInfo.visible;

    const overflowRaw = getStyleProp(
      style,
      "overflow",
      "overflow",
    )?.toLowerCase();
    const overflowXRaw = getStyleProp(
      style,
      "overflowX",
      "overflow-x",
    )?.toLowerCase();
    const overflowYRaw = getStyleProp(
      style,
      "overflowY",
      "overflow-y",
    )?.toLowerCase();
    const overflowHidden =
      overflowRaw === "hidden" ||
      overflowRaw === "clip" ||
      overflowXRaw === "hidden" ||
      overflowYRaw === "hidden";

    const clipRectCollapsed = isClipRectCollapsed(
      getStyleProp(style, "clip", "clip"),
    );
    const clipPathCollapsed = isClipPathCollapsed(
      getStyleProp(style, "clipPath", "clip-path"),
    );

    const role = (src.role ?? attrs.role ?? "").toLowerCase();
    const isModalOrDialog =
      role === "dialog" ||
      role === "alertdialog" ||
      tag === "dialog" ||
      attrs["aria-modal"] === "true";

    const hasOpaqueBg =
      (ownBgColor !== null && ownBgColor.a > 0) || hasBgImageOrGradient;
    const hasOccludingSurface =
      hasOpaqueBg ||
      hasBackdropFilter ||
      hasVisibleBorder ||
      isModalOrDialog ||
      SOLID_CONTROL_OR_MEDIA_TAGS.has(tag);

    const enterOrder = ++orderCounter;
    const node: InternalNode = {
      uid: src.uid,
      tag,
      role,
      cssPath: src.cssPath || `${tag}#${src.uid}`,
      source: src,
      style,
      attrs,
      parent,
      offsetParent: null,
      children: [],
      domIndex,
      enterOrder,
      exitOrder: enterOrder,
      display,
      position,
      boxSizing,
      fontSizePx,
      lineHeightPx,
      textIndentPx,
      color,
      effectiveBg,
      ownBgColor,
      hasBgImageOrGradient,
      visibilityHidden,
      pointerEventsNone,
      effectiveOpacity,
      ownOpacity,
      zIndex,
      zIndexForPaint: zIndex ?? 0,
      createsStackingContext,
      stackingContextId,
      hasVisibleBorder,
      hasBackdropFilter,
      hasTransformOrFilter,
      translateX: tx,
      translateY: ty,
      overflowHidden,
      clipRectCollapsed,
      clipPathCollapsed,
      ancestorVisuallyClipped:
        parentAncestorClipped || clipRectCollapsed || clipPathCollapsed,
      hasOccludingSurface,
      isHiddenNode: isDisplayNone,
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      border: borderInfo.sides,
      margin: {
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        autoLeft: false,
        autoRight: false,
      },
      contentW: 0,
      contentH: 0,
      borderBoxW: 0,
      borderBoxH: 0,
      docX: 0,
      docY: 0,
      vpX: 0,
      vpY: 0,
      offsetLeft: 0,
      offsetTop: 0,
      visible: !isDisplayNone && !visibilityHidden,
      paintIndex: -1,
    };

    allNodes.push(node);

    const childNodes = src.children ?? [];
    for (let i = 0; i < childNodes.length; i++) {
      const child = buildTree(
        childNodes[i],
        node,
        i,
        visibilityHidden,
        pointerEventsNone,
        fontSizePx,
        color ?? DEFAULT_TEXT_COLOR,
        effectiveBg,
        effectiveOpacity,
        textIndentPx,
        node.ancestorVisuallyClipped,
        stackingContextId,
        isDisplayNone,
      );
      node.children.push(child);
    }
    node.exitOrder = ++orderCounter;
    return node;
  }

  const rootInternal = buildTree(
    root,
    null,
    0,
    false,
    false,
    16,
    DEFAULT_TEXT_COLOR,
    DEFAULT_CANVAS_BG,
    1,
    0,
    false,
    root.uid,
    false,
  );

  // Intrinsic control dimensions helper
  function resolveExplicitOrIntrinsic(
    node: InternalNode,
    availW: number,
    availH: number,
    padding: BoxSides,
    border: BoxSides,
    forcedW?: number,
    forcedH?: number,
  ): {
    explicitContentW: number | undefined;
    explicitContentH: number | undefined;
    minW: number | undefined;
    maxW: number | undefined;
    minH: number | undefined;
    maxH: number | undefined;
  } {
    const padX = padding.left + padding.right;
    const padY = padding.top + padding.bottom;
    const brdX = border.left + border.right;
    const brdY = border.top + border.bottom;

    const toContentW = (v: number | undefined): number | undefined => {
      if (v === undefined) return undefined;
      return node.boxSizing === "border-box"
        ? Math.max(0, v - padX - brdX)
        : Math.max(0, v);
    };
    const toContentH = (v: number | undefined): number | undefined => {
      if (v === undefined) return undefined;
      return node.boxSizing === "border-box"
        ? Math.max(0, v - padY - brdY)
        : Math.max(0, v);
    };

    const rawW =
      forcedW !== undefined
        ? forcedW
        : parseSingleLength(
            getStyleProp(node.style, "width", "width"),
            availW,
            node.fontSizePx,
            rootFontSizePx,
            vw,
            vh,
          );
    const rawH =
      forcedH !== undefined
        ? forcedH
        : parseSingleLength(
            getStyleProp(node.style, "height", "height"),
            availH,
            node.fontSizePx,
            rootFontSizePx,
            vw,
            vh,
          );

    const minW = toContentW(
      parseSingleLength(
        getStyleProp(node.style, "minWidth", "min-width"),
        availW,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      ),
    );
    const maxW = toContentW(
      parseSingleLength(
        getStyleProp(node.style, "maxWidth", "max-width"),
        availW,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      ),
    );
    const minH = toContentH(
      parseSingleLength(
        getStyleProp(node.style, "minHeight", "min-height"),
        availH,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      ),
    );
    const maxH = toContentH(
      parseSingleLength(
        getStyleProp(node.style, "maxHeight", "max-height"),
        availH,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      ),
    );

    let explicitContentW =
      forcedW !== undefined
        ? Math.max(0, forcedW - padX - brdX)
        : toContentW(rawW);
    let explicitContentH =
      forcedH !== undefined
        ? Math.max(0, forcedH - padY - brdY)
        : toContentH(rawH);

    // Check HTML width/height attrs on replaced media tags
    if (
      explicitContentW === undefined &&
      node.attrs.width &&
      (node.tag === "img" ||
        node.tag === "svg" ||
        node.tag === "canvas" ||
        node.tag === "video" ||
        node.tag === "iframe")
    ) {
      const attrW = parseFloat(node.attrs.width);
      if (Number.isFinite(attrW) && attrW >= 0) explicitContentW = attrW;
    }
    if (
      explicitContentH === undefined &&
      node.attrs.height &&
      (node.tag === "img" ||
        node.tag === "svg" ||
        node.tag === "canvas" ||
        node.tag === "video" ||
        node.tag === "iframe")
    ) {
      const attrH = parseFloat(node.attrs.height);
      if (Number.isFinite(attrH) && attrH >= 0) explicitContentH = attrH;
    }

    return {
      explicitContentW,
      explicitContentH,
      minW,
      maxW,
      minH,
      maxH,
    };
  }

  function applyIntrinsicTagSizing(
    node: InternalNode,
    measuredContentW: number,
    measuredContentH: number,
    hasExplicitW: boolean,
    hasExplicitH: boolean,
  ): { w: number; h: number } {
    let w = measuredContentW;
    let h = measuredContentH;
    const padX = node.padding.left + node.padding.right;
    const padY = node.padding.top + node.padding.bottom;
    const brdX = node.border.left + node.border.right;
    const brdY = node.border.top + node.border.bottom;

    if (node.tag === "input") {
      const t = (node.attrs.type ?? "").toLowerCase();
      if (t === "checkbox" || t === "radio") {
        if (!hasExplicitW) w = Math.max(0, 16 - padX - brdX);
        if (!hasExplicitH) h = Math.max(0, 16 - padY - brdY);
      } else if (t !== "hidden") {
        if (!hasExplicitW) w = Math.max(w, 180 - padX - brdX);
        if (!hasExplicitH) h = Math.max(h, 32 - padY - brdY);
      }
    } else if (node.tag === "textarea") {
      if (!hasExplicitW) w = Math.max(w, 240 - padX - brdX);
      if (!hasExplicitH) h = Math.max(h, 80 - padY - brdY);
    } else if (node.tag === "select") {
      if (!hasExplicitW) w = Math.max(w, 160 - padX - brdX);
      if (!hasExplicitH) h = Math.max(h, 32 - padY - brdY);
    } else if (node.tag === "button") {
      if (!hasExplicitH) h = Math.max(h, 32 - padY - brdY);
      if (!hasExplicitW && w === 0) w = Math.max(w, 48 - padX - brdX);
    } else if (node.tag === "a") {
      if (
        !hasExplicitH &&
        (node.source.text?.trim() || node.children.length > 0)
      ) {
        h = Math.max(h, 32 - padY - brdY);
      }
    } else if (
      node.tag === "canvas" ||
      node.tag === "iframe" ||
      node.tag === "video"
    ) {
      if (!hasExplicitW) w = Math.max(w, 300);
      if (!hasExplicitH) h = Math.max(h, 150);
    } else if (node.tag === "img" || node.tag === "svg") {
      if (!hasExplicitW && w === 0) w = 24;
      if (!hasExplicitH && h === 0) h = 24;
    }
    return { w, h };
  }

  function defaultControlPadding(tag: string): BoxSides {
    if (tag === "button") return { top: 4, right: 10, bottom: 4, left: 10 };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      return { top: 4, right: 8, bottom: 4, left: 8 };
    }
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }

  function shiftSubtree(node: InternalNode, dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    node.docX += dx;
    node.docY += dy;
    for (let i = 0; i < node.children.length; i++) {
      const ch = node.children[i];
      if (ch.isHiddenNode || ch.position === "fixed") continue;
      shiftSubtree(ch, dx, dy);
    }
  }

  // Pass 2: Recursive Layout Engine
  function layoutNode(
    node: InternalNode,
    availW: number,
    availH: number,
    originDocX: number,
    originDocY: number,
    offsetParentDocX: number,
    offsetParentDocY: number,
    posAncAbsQueue: PositionedPending[],
    shrinkToFit: boolean,
    forcedBorderBoxW?: number,
    forcedBorderBoxH?: number,
  ): void {
    if (node.isHiddenNode) {
      node.docX = originDocX;
      node.docY = originDocY;
      node.contentW = 0;
      node.contentH = 0;
      node.borderBoxW = 0;
      node.borderBoxH = 0;
      return;
    }

    const defaultPad = defaultControlPadding(node.tag);
    node.padding = parsePaddingSides(
      node.style,
      availW,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
      defaultPad,
    );
    node.margin = parseMarginSides(
      node.style,
      availW,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );

    const padX = node.padding.left + node.padding.right;
    const padY = node.padding.top + node.padding.bottom;
    const brdX = node.border.left + node.border.right;
    const brdY = node.border.top + node.border.bottom;

    const sizing = resolveExplicitOrIntrinsic(
      node,
      availW,
      availH,
      node.padding,
      node.border,
      forcedBorderBoxW,
      forcedBorderBoxH,
    );

    const isBlockLike =
      node.display === "block" ||
      node.display === "flex" ||
      node.display === "grid" ||
      node.display === "list-item" ||
      node.display === "table";

    let targetContentW: number;
    let widthAutoShrink = false;
    if (sizing.explicitContentW !== undefined) {
      targetContentW = clamp(sizing.explicitContentW, sizing.minW, sizing.maxW);
    } else if (isBlockLike && !shrinkToFit) {
      const filled = Math.max(
        0,
        availW - node.margin.left - node.margin.right - padX - brdX,
      );
      targetContentW = clamp(filled, sizing.minW, sizing.maxW);
    } else {
      widthAutoShrink = true;
      const maxAvail = Math.max(
        0,
        availW - node.margin.left - node.margin.right - padX - brdX,
      );
      targetContentW =
        sizing.maxW !== undefined ? Math.min(maxAvail, sizing.maxW) : maxAvail;
    }

    const targetContentH =
      sizing.explicitContentH !== undefined
        ? clamp(sizing.explicitContentH, sizing.minH, sizing.maxH)
        : undefined;

    // Position of this node's border-box before relative/sticky/transform offsets
    const docX = originDocX + node.margin.left;
    const docY = originDocY + node.margin.top;
    node.docX = docX;
    node.docY = docY;

    const contentOriginX = docX + node.border.left + node.padding.left;
    const contentOriginY = docY + node.border.top + node.padding.top;

    // Determine positioned ancestor context for children
    const establishesContainingBlock =
      node.parent === null ||
      node.position !== "static" ||
      node.hasTransformOrFilter;
    const childAbsQueue: PositionedPending[] = establishesContainingBlock
      ? []
      : posAncAbsQueue;
    const childOffsetParentX =
      node.position !== "static" || node.parent === null
        ? docX
        : offsetParentDocX;
    const childOffsetParentY =
      node.position !== "static" || node.parent === null
        ? docY
        : offsetParentDocY;

    let measuredW = 0;
    let measuredH = 0;

    // Collect in-flow vs out-of-flow children
    const flowChildren: InternalNode[] = [];
    for (let i = 0; i < node.children.length; i++) {
      const ch = node.children[i];
      if (ch.isHiddenNode) {
        layoutNode(
          ch,
          targetContentW,
          targetContentH ?? availH,
          contentOriginX,
          contentOriginY,
          childOffsetParentX,
          childOffsetParentY,
          childAbsQueue,
          false,
        );
        continue;
      }
      if (ch.position === "fixed") {
        fixedPending.push(ch);
        continue;
      }
      if (ch.position === "absolute") {
        childAbsQueue.push({
          node: ch,
          containingBox: () => ({
            x: node.docX + node.border.left,
            y: node.docY + node.border.top,
            width: Math.max(0, node.borderBoxW - brdX),
            height: Math.max(0, node.borderBoxH - brdY),
          }),
        });
        continue;
      }
      flowChildren.push(ch);
    }

    if (node.display === "flex" || node.display === "inline-flex") {
      const flexResult = layoutFlexContainer(
        node,
        flowChildren,
        targetContentW,
        targetContentH,
        availH,
        contentOriginX,
        contentOriginY,
        childOffsetParentX,
        childOffsetParentY,
        childAbsQueue,
      );
      measuredW = flexResult.w;
      measuredH = flexResult.h;
    } else if (node.display === "grid" || node.display === "inline-grid") {
      const gridResult = layoutGridContainer(
        node,
        flowChildren,
        targetContentW,
        targetContentH,
        availH,
        contentOriginX,
        contentOriginY,
        childOffsetParentX,
        childOffsetParentY,
        childAbsQueue,
      );
      measuredW = gridResult.w;
      measuredH = gridResult.h;
    } else {
      // Standard Block + Inline Flow
      let curX = 0;
      let curY = 0;
      let lineH = 0;
      let maxRight = 0;
      let prevBlockBottomMargin = 0;
      let hasPrevBlock = false;

      for (let i = 0; i < flowChildren.length; i++) {
        const ch = flowChildren[i];
        const chIsInline =
          ch.display === "inline" ||
          ch.display === "inline-block" ||
          ch.display === "inline-flex" ||
          ch.display === "inline-grid";

        if (chIsInline) {
          hasPrevBlock = false;
          prevBlockBottomMargin = 0;
          layoutNode(
            ch,
            targetContentW,
            targetContentH ?? availH,
            contentOriginX + curX,
            contentOriginY + curY,
            childOffsetParentX,
            childOffsetParentY,
            childAbsQueue,
            true,
          );
          const outerW = ch.borderBoxW + ch.margin.left + ch.margin.right;
          const outerH = ch.borderBoxH + ch.margin.top + ch.margin.bottom;

          if (curX > 0 && curX + outerW > targetContentW) {
            curY += lineH;
            curX = 0;
            lineH = 0;
            shiftSubtree(
              ch,
              contentOriginX - (ch.docX - ch.margin.left),
              contentOriginY + curY - (ch.docY - ch.margin.top),
            );
          }
          curX += outerW;
          if (outerH > lineH) lineH = outerH;
          if (curX > maxRight) maxRight = curX;
        } else {
          if (curX > 0 || lineH > 0) {
            curY += lineH;
            curX = 0;
            lineH = 0;
          }
          // Pre-parse margin top for block margin collapsing
          const chMargin = parseMarginSides(
            ch.style,
            targetContentW,
            ch.fontSizePx,
            rootFontSizePx,
            vw,
            vh,
          );
          let collapsedDelta = 0;
          if (hasPrevBlock) {
            const collapsed = Math.max(prevBlockBottomMargin, chMargin.top);
            collapsedDelta = collapsed - (prevBlockBottomMargin + chMargin.top);
            curY += collapsedDelta;
          }

          layoutNode(
            ch,
            targetContentW,
            targetContentH ?? availH,
            contentOriginX,
            contentOriginY + curY,
            childOffsetParentX,
            childOffsetParentY,
            childAbsQueue,
            widthAutoShrink,
          );

          // Handle horizontal margin: auto centering in block layout
          if (
            !widthAutoShrink &&
            (ch.margin.autoLeft || ch.margin.autoRight) &&
            ch.borderBoxW < targetContentW
          ) {
            const free = Math.max(0, targetContentW - ch.borderBoxW);
            const autoDx =
              ch.margin.autoLeft && ch.margin.autoRight
                ? free / 2
                : ch.margin.autoLeft
                  ? free
                  : 0;
            if (autoDx !== 0) shiftSubtree(ch, autoDx, 0);
          }

          const outerW = ch.borderBoxW + ch.margin.left + ch.margin.right;
          const outerH = ch.borderBoxH + ch.margin.top + ch.margin.bottom;
          if (outerW > maxRight) maxRight = outerW;
          curY += outerH;
          prevBlockBottomMargin = ch.margin.bottom;
          hasPrevBlock = true;
        }
      }

      if (curX > 0 || lineH > 0) {
        curY += lineH;
      }

      // Measure node's own text if present
      const ownText = node.source.text;
      if (ownText && ownText.trim().length > 0) {
        const textMaxW =
          widthAutoShrink && sizing.maxW === undefined && shrinkToFit
            ? targetContentW > 0
              ? targetContentW
              : undefined
            : targetContentW > 0
              ? targetContentW
              : undefined;
        const tm = estimateTextMetrics(ownText, node.fontSizePx, textMaxW);
        if (tm.width > maxRight) maxRight = tm.width;
        const textH =
          node.lineHeightPx > 0 && tm.lineCount > 0
            ? Math.ceil(tm.lineCount * node.lineHeightPx)
            : tm.height;
        curY += textH;
      }

      measuredW = maxRight;
      measuredH = curY;
    }

    // Apply intrinsic tag sizes (input/textarea/select/button/a/img)
    const intrinsic = applyIntrinsicTagSizing(
      node,
      measuredW,
      measuredH,
      sizing.explicitContentW !== undefined,
      targetContentH !== undefined,
    );

    let finalContentW: number;
    if (sizing.explicitContentW !== undefined) {
      finalContentW = targetContentW;
    } else if (widthAutoShrink) {
      finalContentW = clamp(intrinsic.w, sizing.minW, sizing.maxW);
    } else {
      finalContentW = targetContentW;
    }

    const finalContentH =
      targetContentH !== undefined
        ? targetContentH
        : clamp(intrinsic.h, sizing.minH, sizing.maxH);

    node.contentW = finalContentW;
    node.contentH = finalContentH;
    node.borderBoxW = finalContentW + padX + brdX;
    node.borderBoxH = finalContentH + padY + brdY;

    // Resolve any position: absolute descendants anchored to this containing block
    if (establishesContainingBlock && childAbsQueue.length > 0) {
      for (let i = 0; i < childAbsQueue.length; i++) {
        layoutOutOfFlowNode(
          childAbsQueue[i].node,
          childAbsQueue[i].containingBox(),
          docX,
          docY,
        );
      }
      childAbsQueue.length = 0;
    }

    // Apply position: relative / sticky + transform: translate visual offsets
    let relDx = 0;
    let relDy = 0;
    if (node.position === "relative" || node.position === "sticky") {
      const topOff = parseSingleLength(
        getStyleProp(node.style, "top", "top"),
        availH,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      const bottomOff = parseSingleLength(
        getStyleProp(node.style, "bottom", "bottom"),
        availH,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      const leftOff = parseSingleLength(
        getStyleProp(node.style, "left", "left"),
        availW,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      const rightOff = parseSingleLength(
        getStyleProp(node.style, "right", "right"),
        availW,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      if (leftOff !== undefined) relDx = leftOff;
      else if (rightOff !== undefined) relDx = -rightOff;
      if (topOff !== undefined) relDy = topOff;
      else if (bottomOff !== undefined) relDy = -bottomOff;

      if (node.position === "sticky" && topOff !== undefined) {
        const curVpY = node.docY + relDy - scrollY;
        if (curVpY < topOff) {
          relDy += topOff - curVpY;
        }
      }
    }

    relDx += node.translateX;
    relDy += node.translateY;
    if (relDx !== 0 || relDy !== 0) {
      shiftSubtree(node, relDx, relDy);
    }

    node.offsetLeft = Math.round(node.docX - offsetParentDocX);
    node.offsetTop = Math.round(node.docY - offsetParentDocY);
    let op: InternalNode | null = node.parent;
    while (op && op.parent !== null && op.position === "static") {
      op = op.parent;
    }
    node.offsetParent = op;
  }

  function layoutFlexContainer(
    container: InternalNode,
    items: InternalNode[],
    contentW: number,
    explicitContentH: number | undefined,
    availH: number,
    originX: number,
    originY: number,
    offsetParentX: number,
    offsetParentY: number,
    absQueue: PositionedPending[],
  ): { w: number; h: number } {
    if (items.length === 0) {
      return { w: 0, h: explicitContentH ?? 0 };
    }

    const dir =
      getStyleProp(
        container.style,
        "flexDirection",
        "flex-direction",
      )?.toLowerCase() ?? "row";
    const isRow = dir === "row" || dir === "row-reverse";
    const isReverse = dir === "row-reverse" || dir === "column-reverse";
    const wrapRaw =
      getStyleProp(container.style, "flexWrap", "flex-wrap")?.toLowerCase() ??
      "nowrap";
    const isWrap = wrapRaw === "wrap" || wrapRaw === "wrap-reverse";
    const justify =
      getStyleProp(
        container.style,
        "justifyContent",
        "justify-content",
      )?.toLowerCase() ?? "flex-start";
    const alignItems =
      getStyleProp(
        container.style,
        "alignItems",
        "align-items",
      )?.toLowerCase() ?? "stretch";

    const gapRaw = getStyleProp(container.style, "gap", "gap");
    let rowGap = 0;
    let colGap = 0;
    if (gapRaw) {
      const toks = splitBoxTokens(gapRaw);
      const g0 =
        parseSingleLength(
          toks[0],
          isRow ? contentW : (explicitContentH ?? availH),
          container.fontSizePx,
          rootFontSizePx,
          vw,
          vh,
        ) ?? 0;
      const g1 =
        toks.length > 1
          ? (parseSingleLength(
              toks[1],
              contentW,
              container.fontSizePx,
              rootFontSizePx,
              vw,
              vh,
            ) ?? g0)
          : g0;
      rowGap = Math.max(0, g0);
      colGap = Math.max(0, g1);
    }
    const rGapOverride = parseSingleLength(
      getStyleProp(container.style, "rowGap", "row-gap"),
      explicitContentH ?? availH,
      container.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const cGapOverride = parseSingleLength(
      getStyleProp(container.style, "columnGap", "column-gap"),
      contentW,
      container.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    if (rGapOverride !== undefined) rowGap = Math.max(0, rGapOverride);
    if (cGapOverride !== undefined) colGap = Math.max(0, cGapOverride);

    const mainGap = isRow ? colGap : rowGap;
    const crossGap = isRow ? rowGap : colGap;
    const containerMainSize = isRow ? contentW : explicitContentH;

    interface FlexItemInfo {
      node: InternalNode;
      grow: number;
      shrink: number;
      baseMain: number;
      crossSize: number;
      explicitCross: boolean;
      resolvedMain: number;
      resolvedCross: number;
      alignSelf: string;
    }

    const infos: FlexItemInfo[] = items.map((ch) => {
      const flexShorthand = getStyleProp(ch.style, "flex", "flex");
      let grow = 0;
      let shrink = 1;
      let basisStr = getStyleProp(ch.style, "flexBasis", "flex-basis");

      if (flexShorthand) {
        const lower = flexShorthand.toLowerCase();
        if (lower === "none") {
          grow = 0;
          shrink = 0;
        } else if (lower === "auto") {
          grow = 1;
          shrink = 1;
        } else {
          const toks = splitBoxTokens(lower);
          if (toks.length >= 1) {
            const g = Number(toks[0]);
            if (Number.isFinite(g)) {
              grow = g;
              if (toks.length === 1) basisStr = basisStr ?? "0px";
            }
          }
          if (toks.length >= 2) {
            const s = Number(toks[1]);
            if (Number.isFinite(s)) shrink = s;
          }
          if (toks.length >= 3) {
            basisStr = toks[2];
          }
        }
      }

      const fgRaw = getStyleProp(ch.style, "flexGrow", "flex-grow");
      if (fgRaw !== undefined) {
        const g = parseFloat(fgRaw);
        if (Number.isFinite(g)) grow = Math.max(0, g);
      }
      const fsRaw = getStyleProp(ch.style, "flexShrink", "flex-shrink");
      if (fsRaw !== undefined) {
        const s = parseFloat(fsRaw);
        if (Number.isFinite(s)) shrink = Math.max(0, s);
      }

      const basisLen =
        basisStr && basisStr !== "auto"
          ? parseSingleLength(
              basisStr,
              containerMainSize ?? availH,
              ch.fontSizePx,
              rootFontSizePx,
              vw,
              vh,
            )
          : undefined;

      // Measure initial intrinsic size
      layoutNode(
        ch,
        contentW,
        explicitContentH ?? availH,
        originX,
        originY,
        offsetParentX,
        offsetParentY,
        absQueue,
        isRow || basisLen !== undefined,
        isRow ? basisLen : undefined,
        !isRow ? basisLen : undefined,
      );

      const baseMain = isRow
        ? (basisLen ?? ch.borderBoxW) + ch.margin.left + ch.margin.right
        : (basisLen ?? ch.borderBoxH) + ch.margin.top + ch.margin.bottom;

      const explicitCrossStr = isRow
        ? getStyleProp(ch.style, "height", "height")
        : getStyleProp(ch.style, "width", "width");
      const explicitCross =
        explicitCrossStr !== undefined && explicitCrossStr !== "auto";
      const crossSize = isRow
        ? ch.borderBoxH + ch.margin.top + ch.margin.bottom
        : ch.borderBoxW + ch.margin.left + ch.margin.right;
      const alignSelf =
        getStyleProp(ch.style, "alignSelf", "align-self")?.toLowerCase() ??
        "auto";

      return {
        node: ch,
        grow,
        shrink,
        baseMain,
        crossSize,
        explicitCross,
        resolvedMain: baseMain,
        resolvedCross: crossSize,
        alignSelf,
      };
    });

    // Break into flex lines
    const lines: FlexItemInfo[][] = [];
    if (isWrap && containerMainSize !== undefined && containerMainSize > 0) {
      let line: FlexItemInfo[] = [];
      let accMain = 0;
      for (const info of infos) {
        const needed =
          line.length > 0 ? mainGap + info.baseMain : info.baseMain;
        if (line.length > 0 && accMain + needed > containerMainSize) {
          lines.push(line);
          line = [info];
          accMain = info.baseMain;
        } else {
          line.push(info);
          accMain += needed;
        }
      }
      if (line.length > 0) lines.push(line);
    } else {
      lines.push(infos);
    }

    if (wrapRaw === "wrap-reverse") {
      lines.reverse();
    }

    // Resolve flex-grow / flex-shrink per line and position items
    let crossCursor = 0;
    let maxMainUsed = 0;

    for (let l = 0; l < lines.length; l++) {
      const line = lines[l];
      const gapsTotal = Math.max(0, line.length - 1) * mainGap;
      const sumBase = line.reduce((acc, it) => acc + it.baseMain, 0);
      const freeSpace =
        containerMainSize !== undefined
          ? containerMainSize - sumBase - gapsTotal
          : 0;

      if (freeSpace > 0) {
        const totalGrow = line.reduce((acc, it) => acc + it.grow, 0);
        if (totalGrow > 0) {
          for (const it of line) {
            it.resolvedMain = it.baseMain + (freeSpace * it.grow) / totalGrow;
          }
        }
      } else if (freeSpace < 0) {
        const totalWeightedShrink = line.reduce(
          (acc, it) => acc + it.shrink * it.baseMain,
          0,
        );
        if (totalWeightedShrink > 0) {
          for (const it of line) {
            const delta =
              (-freeSpace * (it.shrink * it.baseMain)) / totalWeightedShrink;
            it.resolvedMain = Math.max(0, it.baseMain - delta);
          }
        }
      }

      // Compute line cross size
      let lineCross = 0;
      for (const it of line) {
        const ch = it.node;
        const marginMain = isRow
          ? ch.margin.left + ch.margin.right
          : ch.margin.top + ch.margin.bottom;
        const targetBorderMain = Math.max(0, it.resolvedMain - marginMain);
        if (
          Math.abs(targetBorderMain - (isRow ? ch.borderBoxW : ch.borderBoxH)) >
          0.5
        ) {
          layoutNode(
            ch,
            isRow ? targetBorderMain : contentW,
            isRow ? (explicitContentH ?? availH) : targetBorderMain,
            originX,
            originY,
            offsetParentX,
            offsetParentY,
            absQueue,
            false,
            isRow ? targetBorderMain : undefined,
            !isRow ? targetBorderMain : undefined,
          );
        }
        const curCross = isRow
          ? ch.borderBoxH + ch.margin.top + ch.margin.bottom
          : ch.borderBoxW + ch.margin.left + ch.margin.right;
        it.crossSize = curCross;
        if (curCross > lineCross) lineCross = curCross;
      }

      if (lines.length === 1 && !isRow && contentW > 0) {
        lineCross = Math.max(lineCross, contentW);
      } else if (
        lines.length === 1 &&
        isRow &&
        explicitContentH !== undefined &&
        explicitContentH > lineCross
      ) {
        lineCross = explicitContentH;
      }

      // Stretch cross sizes where applicable
      for (const it of line) {
        const effAlign = it.alignSelf === "auto" ? alignItems : it.alignSelf;
        if (effAlign === "stretch" && !it.explicitCross) {
          const ch = it.node;
          const marginCross = isRow
            ? ch.margin.top + ch.margin.bottom
            : ch.margin.left + ch.margin.right;
          const marginMain = isRow
            ? ch.margin.left + ch.margin.right
            : ch.margin.top + ch.margin.bottom;
          const targetCross = Math.max(0, lineCross - marginCross);
          const targetMain = Math.max(0, it.resolvedMain - marginMain);
          if (
            Math.abs(targetCross - (isRow ? ch.borderBoxH : ch.borderBoxW)) >
            0.5
          ) {
            layoutNode(
              ch,
              isRow ? targetMain : targetCross,
              isRow ? targetCross : targetMain,
              originX,
              originY,
              offsetParentX,
              offsetParentY,
              absQueue,
              false,
              isRow ? targetMain : targetCross,
              isRow ? targetCross : targetMain,
            );
          }
          it.resolvedCross = lineCross;
        } else {
          it.resolvedCross = it.crossSize;
        }
      }

      // Distribute along main axis (justify-content)
      const ordered = isReverse ? [...line].reverse() : line;
      const usedMain = ordered.reduce((acc, it) => acc + it.resolvedMain, 0);
      const remSpace =
        containerMainSize !== undefined
          ? Math.max(0, containerMainSize - usedMain - gapsTotal)
          : 0;

      let mainStart = 0;
      let extraGap = mainGap;
      if (justify === "flex-end" || justify === "end") {
        mainStart = remSpace;
      } else if (justify === "center") {
        mainStart = remSpace / 2;
      } else if (justify === "space-between" && ordered.length > 1) {
        extraGap = mainGap + remSpace / (ordered.length - 1);
      } else if (justify === "space-around" && ordered.length > 0) {
        const pad = remSpace / ordered.length;
        mainStart = pad / 2;
        extraGap = mainGap + pad;
      } else if (justify === "space-evenly" && ordered.length > 0) {
        const pad = remSpace / (ordered.length + 1);
        mainStart = pad;
        extraGap = mainGap + pad;
      }

      let mainCursor = mainStart;
      for (let i = 0; i < ordered.length; i++) {
        const it = ordered[i];
        const ch = it.node;
        const effAlign = it.alignSelf === "auto" ? alignItems : it.alignSelf;
        let crossOffset = 0;
        if (effAlign === "center") {
          crossOffset = (lineCross - it.resolvedCross) / 2;
        } else if (effAlign === "flex-end" || effAlign === "end") {
          crossOffset = lineCross - it.resolvedCross;
        }

        const targetOuterX = isRow
          ? originX + mainCursor
          : originX + crossCursor + crossOffset;
        const targetOuterY = isRow
          ? originY + crossCursor + crossOffset
          : originY + mainCursor;
        const curOuterX = ch.docX - ch.margin.left;
        const curOuterY = ch.docY - ch.margin.top;
        shiftSubtree(ch, targetOuterX - curOuterX, targetOuterY - curOuterY);

        mainCursor += it.resolvedMain + (i < ordered.length - 1 ? extraGap : 0);
      }

      if (mainCursor > maxMainUsed) maxMainUsed = mainCursor;
      crossCursor += lineCross + (l < lines.length - 1 ? crossGap : 0);
    }

    return isRow
      ? { w: maxMainUsed, h: crossCursor }
      : { w: crossCursor, h: maxMainUsed };
  }

  function layoutGridContainer(
    container: InternalNode,
    items: InternalNode[],
    contentW: number,
    explicitContentH: number | undefined,
    availH: number,
    originX: number,
    originY: number,
    offsetParentX: number,
    offsetParentY: number,
    absQueue: PositionedPending[],
  ): { w: number; h: number } {
    const gapRaw = getStyleProp(container.style, "gap", "gap");
    let rowGap = 0;
    let colGap = 0;
    if (gapRaw) {
      const toks = splitBoxTokens(gapRaw);
      const g0 =
        parseSingleLength(
          toks[0],
          explicitContentH ?? availH,
          container.fontSizePx,
          rootFontSizePx,
          vw,
          vh,
        ) ?? 0;
      const g1 =
        toks.length > 1
          ? (parseSingleLength(
              toks[1],
              contentW,
              container.fontSizePx,
              rootFontSizePx,
              vw,
              vh,
            ) ?? g0)
          : g0;
      rowGap = Math.max(0, g0);
      colGap = Math.max(0, g1);
    }
    const rGapOvr = parseSingleLength(
      getStyleProp(container.style, "rowGap", "row-gap"),
      explicitContentH ?? availH,
      container.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const cGapOvr = parseSingleLength(
      getStyleProp(container.style, "columnGap", "column-gap"),
      contentW,
      container.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    if (rGapOvr !== undefined) rowGap = Math.max(0, rGapOvr);
    if (cGapOvr !== undefined) colGap = Math.max(0, cGapOvr);

    const colTracks = parseGridTracks(
      getStyleProp(
        container.style,
        "gridTemplateColumns",
        "grid-template-columns",
      ),
      contentW,
      colGap,
      container.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    if (colTracks.length === 0) {
      colTracks.push({ kind: "fr", value: 1 });
    }
    const numCols = colTracks.length;

    // Resolve column widths
    const totalColGap = Math.max(0, numCols - 1) * colGap;
    let fixedColWidth = 0;
    let totalFr = 0;
    for (const tr of colTracks) {
      if (tr.kind === "px") fixedColWidth += tr.value;
      else if (tr.kind === "fr") totalFr += tr.value;
    }
    const remainingColW = Math.max(0, contentW - fixedColWidth - totalColGap);
    const colWidths = colTracks.map((tr) => {
      if (tr.kind === "px") return tr.value;
      if (tr.kind === "fr") {
        const w = totalFr > 0 ? (remainingColW * tr.value) / totalFr : 0;
        return tr.minPx !== undefined ? Math.max(tr.minPx, w) : w;
      }
      return Math.max(tr.minPx ?? 0, totalFr === 0 ? remainingColW : 0);
    });

    const colOffsets: number[] = [];
    let cx = 0;
    for (let c = 0; c < numCols; c++) {
      colOffsets.push(cx);
      cx += colWidths[c] + colGap;
    }

    if (items.length === 0) {
      return { w: contentW, h: explicitContentH ?? 0 };
    }

    // Place items into grid cells (row-major auto placement)
    const occupied = new Set<number>();
    const placements: Array<{
      node: InternalNode;
      col: number;
      colSpan: number;
      row: number;
      rowSpan: number;
    }> = [];

    let cursorRow = 0;
    let cursorCol = 0;
    let maxRowCount = 0;

    for (const ch of items) {
      const gcRaw = ch.style.gridColumn ?? ch.style["grid-column"];
      const grRaw = ch.style.gridRow ?? ch.style["grid-row"];
      const colPlace = gcRaw ? parseGridPlacement(gcRaw) : { span: 1 };
      const rowPlace = grRaw ? parseGridPlacement(grRaw) : { span: 1 };

      const colSpan = Math.min(numCols, Math.max(1, colPlace.span));
      const rowSpan = Math.max(1, rowPlace.span);

      let placedCol =
        colPlace.start !== undefined ? Math.max(0, colPlace.start - 1) : -1;
      let placedRow =
        rowPlace.start !== undefined ? Math.max(0, rowPlace.start - 1) : -1;

      if (placedCol >= 0 && placedRow >= 0) {
        // Explicit both
        placedCol = Math.min(numCols - colSpan, placedCol);
      } else if (placedCol >= 0) {
        placedCol = Math.min(numCols - colSpan, placedCol);
        let r = cursorRow;
        while (true) {
          let fits = true;
          for (let dr = 0; dr < rowSpan && fits; dr++) {
            const rowBase = (r + dr) * 1024 + placedCol;
            for (let dc = 0; dc < colSpan; dc++) {
              if (occupied.has(rowBase + dc)) {
                fits = false;
                break;
              }
            }
          }
          if (fits) {
            placedRow = r;
            break;
          }
          r++;
        }
      } else {
        // Auto-place row-major
        let r = placedRow >= 0 ? placedRow : cursorRow;
        let c = placedRow >= 0 ? 0 : cursorCol;
        while (true) {
          if (c + colSpan > numCols) {
            r++;
            c = 0;
            continue;
          }
          let fits = true;
          for (let dr = 0; dr < rowSpan && fits; dr++) {
            const rowBase = (r + dr) * 1024 + c;
            for (let dc = 0; dc < colSpan; dc++) {
              if (occupied.has(rowBase + dc)) {
                fits = false;
                break;
              }
            }
          }
          if (fits) {
            placedRow = r;
            placedCol = c;
            cursorRow = r;
            cursorCol = c + colSpan;
            break;
          }
          c++;
        }
      }

      for (let dr = 0; dr < rowSpan; dr++) {
        const rowBase = (placedRow + dr) * 1024 + placedCol;
        for (let dc = 0; dc < colSpan; dc++) {
          occupied.add(rowBase + dc);
        }
      }
      if (placedRow + rowSpan > maxRowCount) maxRowCount = placedRow + rowSpan;
      placements.push({
        node: ch,
        col: placedCol,
        colSpan,
        row: placedRow,
        rowSpan,
      });
    }

    // Measure items inside their assigned column span width
    const rowTracks = parseGridTracks(
      getStyleProp(container.style, "gridTemplateRows", "grid-template-rows"),
      explicitContentH ?? availH,
      rowGap,
      container.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const rowHeights = new Array<number>(maxRowCount).fill(0);
    for (let r = 0; r < maxRowCount; r++) {
      if (r < rowTracks.length && rowTracks[r].kind === "px") {
        rowHeights[r] = rowTracks[r].value;
      }
    }

    for (const p of placements) {
      let spanW = (p.colSpan - 1) * colGap;
      for (let dc = 0; dc < p.colSpan; dc++) {
        spanW += colWidths[p.col + dc] ?? 0;
      }
      const ch = p.node;
      const chMargin = parseMarginSides(
        ch.style,
        spanW,
        ch.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      const cellAvailW = Math.max(0, spanW - chMargin.left - chMargin.right);
      const explicitRowH =
        p.rowSpan === 1 &&
        p.row < rowTracks.length &&
        rowTracks[p.row].kind === "px"
          ? rowTracks[p.row].value
          : undefined;
      layoutNode(
        ch,
        spanW,
        explicitRowH ?? explicitContentH ?? availH,
        originX + colOffsets[p.col],
        originY,
        offsetParentX,
        offsetParentY,
        absQueue,
        false,
        getStyleProp(ch.style, "width", "width") ? undefined : cellAvailW,
        undefined,
      );
      const outerH = ch.borderBoxH + ch.margin.top + ch.margin.bottom;
      if (p.rowSpan === 1 && outerH > rowHeights[p.row]) {
        rowHeights[p.row] = outerH;
      }
    }

    // Handle fr row tracks if explicitContentH is given
    if (explicitContentH !== undefined && rowTracks.length > 0) {
      let fixedRowH = 0;
      let totalRowFr = 0;
      for (let r = 0; r < maxRowCount; r++) {
        const tr = rowTracks[r];
        if (tr && tr.kind === "fr") totalRowFr += tr.value;
        else fixedRowH += rowHeights[r];
      }
      if (totalRowFr > 0) {
        const remH = Math.max(
          0,
          explicitContentH - fixedRowH - Math.max(0, maxRowCount - 1) * rowGap,
        );
        for (let r = 0; r < maxRowCount; r++) {
          const tr = rowTracks[r];
          if (tr && tr.kind === "fr") {
            rowHeights[r] = Math.max(
              rowHeights[r],
              (remH * tr.value) / totalRowFr,
            );
          }
        }
      }
    }

    const rowOffsets: number[] = [];
    let ry = 0;
    for (let r = 0; r < maxRowCount; r++) {
      rowOffsets.push(ry);
      ry += rowHeights[r] + (r < maxRowCount - 1 ? rowGap : 0);
    }

    // Position items at their resolved (colOffset, rowOffset)
    for (const p of placements) {
      const ch = p.node;
      const targetOuterX = originX + colOffsets[p.col];
      const targetOuterY = originY + rowOffsets[p.row];
      const curOuterX = ch.docX - ch.margin.left;
      const curOuterY = ch.docY - ch.margin.top;
      shiftSubtree(ch, targetOuterX - curOuterX, targetOuterY - curOuterY);
    }

    const totalW = colWidths.reduce((a, b) => a + b, 0) + totalColGap;
    return { w: totalW, h: ry };
  }

  function layoutOutOfFlowNode(
    node: InternalNode,
    cb: { x: number; y: number; width: number; height: number },
    offsetParentDocX: number,
    offsetParentDocY: number,
  ): void {
    const pad = parsePaddingSides(
      node.style,
      cb.width,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
      defaultControlPadding(node.tag),
    );
    const margin = parseMarginSides(
      node.style,
      cb.width,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );

    const topOff = parseSingleLength(
      getStyleProp(node.style, "top", "top"),
      cb.height,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const rightOff = parseSingleLength(
      getStyleProp(node.style, "right", "right"),
      cb.width,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const bottomOff = parseSingleLength(
      getStyleProp(node.style, "bottom", "bottom"),
      cb.height,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const leftOff = parseSingleLength(
      getStyleProp(node.style, "left", "left"),
      cb.width,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );

    // Handle `inset` shorthand
    let effTop = topOff;
    let effRight = rightOff;
    let effBottom = bottomOff;
    let effLeft = leftOff;
    const insetRaw = getStyleProp(node.style, "inset", "inset");
    if (insetRaw) {
      const toks = splitBoxTokens(insetRaw);
      const v0 = parseSingleLength(
        toks[0],
        cb.height,
        node.fontSizePx,
        rootFontSizePx,
        vw,
        vh,
      );
      const v1 =
        toks.length > 1
          ? parseSingleLength(
              toks[1],
              cb.width,
              node.fontSizePx,
              rootFontSizePx,
              vw,
              vh,
            )
          : v0;
      const v2 =
        toks.length > 2
          ? parseSingleLength(
              toks[2],
              cb.height,
              node.fontSizePx,
              rootFontSizePx,
              vw,
              vh,
            )
          : v0;
      const v3 =
        toks.length > 3
          ? parseSingleLength(
              toks[3],
              cb.width,
              node.fontSizePx,
              rootFontSizePx,
              vw,
              vh,
            )
          : v1;
      effTop = effTop ?? v0;
      effRight = effRight ?? v1;
      effBottom = effBottom ?? v2;
      effLeft = effLeft ?? v3;
    }

    const rawW = parseSingleLength(
      getStyleProp(node.style, "width", "width"),
      cb.width,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );
    const rawH = parseSingleLength(
      getStyleProp(node.style, "height", "height"),
      cb.height,
      node.fontSizePx,
      rootFontSizePx,
      vw,
      vh,
    );

    let forcedW: number | undefined;
    if (rawW === undefined && effLeft !== undefined && effRight !== undefined) {
      forcedW = Math.max(
        0,
        cb.width - effLeft - effRight - margin.left - margin.right,
      );
    }
    let forcedH: number | undefined;
    if (rawH === undefined && effTop !== undefined && effBottom !== undefined) {
      forcedH = Math.max(
        0,
        cb.height - effTop - effBottom - margin.top - margin.bottom,
      );
    }

    const dummyQueue: PositionedPending[] = [];
    layoutNode(
      node,
      cb.width,
      cb.height,
      cb.x,
      cb.y,
      offsetParentDocX,
      offsetParentDocY,
      dummyQueue,
      rawW === undefined && forcedW === undefined,
      forcedW,
      forcedH,
    );

    // Unused pad ref avoided; node.padding is set inside layoutNode
    void pad;

    let finalDocX = cb.x + margin.left;
    if (effLeft !== undefined) {
      finalDocX = cb.x + effLeft + margin.left;
    } else if (effRight !== undefined) {
      finalDocX = cb.x + cb.width - effRight - margin.right - node.borderBoxW;
    }

    let finalDocY = cb.y + margin.top;
    if (effTop !== undefined) {
      finalDocY = cb.y + effTop + margin.top;
    } else if (effBottom !== undefined) {
      finalDocY =
        cb.y + cb.height - effBottom - margin.bottom - node.borderBoxH;
    }

    // Account for transform translate already added inside layoutNode
    const targetXWithTx = finalDocX + node.translateX;
    const targetYWithTx = finalDocY + node.translateY;
    shiftSubtree(node, targetXWithTx - node.docX, targetYWithTx - node.docY);
    node.offsetLeft = Math.round(node.docX - offsetParentDocX);
    node.offsetTop = Math.round(node.docY - offsetParentDocY);
    let op: InternalNode | null = node.parent;
    while (op && op.parent !== null && op.position === "static") {
      op = op.parent;
    }
    node.offsetParent = op;
  }

  // Run Pass 2 from root
  const rootAbsQueue: PositionedPending[] = [];
  layoutNode(rootInternal, vw, vh, 0, 0, 0, 0, rootAbsQueue, false);
  for (let i = 0; i < rootAbsQueue.length; i++) {
    layoutOutOfFlowNode(
      rootAbsQueue[i].node,
      rootAbsQueue[i].containingBox(),
      0,
      0,
    );
  }
  for (let i = 0; i < fixedPending.length; i++) {
    layoutOutOfFlowNode(
      fixedPending[i],
      { x: scrollX, y: scrollY, width: vw, height: vh },
      scrollX,
      scrollY,
    );
  }

  // Pass 3: Compute viewport boxes, paint order (Stacking Contexts), occlusion, and hidden-text taints
  const paintOrder: InternalNode[] = [];

  function collectPaintOrder(scRoot: InternalNode): void {
    if (scRoot.children.length === 0) return;
    const negContexts: InternalNode[] = [];
    const flowNormal: InternalNode[] = [];
    const posAutoOrZero: InternalNode[] = [];
    const posContexts: InternalNode[] = [];

    function gatherChildren(parent: InternalNode): void {
      for (let i = 0; i < parent.children.length; i++) {
        const ch = parent.children[i];
        if (ch.isHiddenNode) continue;

        if (ch.createsStackingContext) {
          if (ch.zIndexForPaint < 0) negContexts.push(ch);
          else if (ch.zIndexForPaint === 0) posAutoOrZero.push(ch);
          else posContexts.push(ch);
        } else if (ch.position !== "static") {
          posAutoOrZero.push(ch);
          gatherChildren(ch);
        } else {
          flowNormal.push(ch);
          gatherChildren(ch);
        }
      }
    }

    gatherChildren(scRoot);

    negContexts.sort((a, b) => a.zIndexForPaint - b.zIndexForPaint);
    posContexts.sort((a, b) => a.zIndexForPaint - b.zIndexForPaint);

    // 1. Negative z-index stacking contexts
    for (let i = 0; i < negContexts.length; i++) {
      paintOrder.push(negContexts[i]);
      collectPaintOrder(negContexts[i]);
    }
    // 2. Normal flow non-positioned
    for (let i = 0; i < flowNormal.length; i++) {
      paintOrder.push(flowNormal[i]);
    }
    // 3. Positioned auto / z-index: 0
    for (let i = 0; i < posAutoOrZero.length; i++) {
      const node = posAutoOrZero[i];
      paintOrder.push(node);
      if (node.createsStackingContext) {
        collectPaintOrder(node);
      }
    }
    // 4. Positive z-index stacking contexts
    for (let i = 0; i < posContexts.length; i++) {
      paintOrder.push(posContexts[i]);
      collectPaintOrder(posContexts[i]);
    }
  }

  if (!rootInternal.isHiddenNode) {
    paintOrder.push(rootInternal);
    collectPaintOrder(rootInternal);
  }

  for (let i = 0; i < paintOrder.length; i++) {
    paintOrder[i].paintIndex = i;
  }

  // Resolve viewport boxes & content extents
  let contentWidth = vw;
  let contentHeight = vh;
  const nodesMap = new Map<string, LayoutNodeMetrics>();
  const hiddenTaints: HiddenTextTaintHit[] = [];

  for (let i = 0; i < allNodes.length; i++) {
    const n = allNodes[i];
    if (n.isHiddenNode) {
      n.vpX = 0;
      n.vpY = 0;
    } else if (n.position === "fixed") {
      n.vpX = n.docX - scrollX;
      n.vpY = n.docY - scrollY;
    } else {
      n.vpX = n.docX - scrollX;
      n.vpY = n.docY - scrollY;
      if (n.docX + n.borderBoxW > contentWidth) {
        contentWidth = Math.ceil(n.docX + n.borderBoxW);
      }
      if (n.docY + n.borderBoxH > contentHeight) {
        contentHeight = Math.ceil(n.docY + n.borderBoxH);
      }
    }

    // Visual hidden text taint checks
    const taintReasons: string[] = [];
    const trimmedText = n.source.text?.trim() ?? "";
    if (!n.isHiddenNode) {
      if (n.effectiveOpacity < 0.05) {
        taintReasons.push("effective-opacity-lt-0.05");
      }
      if (n.fontSizePx < 2) {
        taintReasons.push("font-size-lt-2px");
      }
      const checkBoxX = n.position === "fixed" ? n.vpX : n.docX;
      const checkBoxY = n.position === "fixed" ? n.vpY : n.docY;
      if (checkBoxX + n.borderBoxW <= -50 || checkBoxY + n.borderBoxH <= -50) {
        taintReasons.push("offscreen-offset");
      }
      if (n.textIndentPx <= -999) {
        taintReasons.push("text-indent-offscreen");
      }
      if (n.clipRectCollapsed) {
        taintReasons.push("clip-rect-zero");
      }
      if (n.clipPathCollapsed) {
        taintReasons.push("clip-path-inset");
      }
      const overflowCollapsed =
        n.overflowHidden && (n.borderBoxW <= 1 || n.borderBoxH <= 1);
      if (overflowCollapsed) {
        taintReasons.push("overflow-hidden-collapsed");
      }
      const parentClipped =
        n.parent !== null &&
        (n.parent.ancestorVisuallyClipped ||
          (n.parent.overflowHidden &&
            (n.parent.borderBoxW <= 1 || n.parent.borderBoxH <= 1)));
      if (parentClipped) {
        n.ancestorVisuallyClipped = true;
      }
      if (
        n.ancestorVisuallyClipped &&
        !n.clipRectCollapsed &&
        !n.clipPathCollapsed &&
        !overflowCollapsed
      ) {
        taintReasons.push("ancestor-visually-clipped");
      }
      if (n.color !== null) {
        if (n.color.a < 0.05) {
          taintReasons.push("transparent-text-color");
        } else if (colorsVisuallyEqual(n.color, n.effectiveBg)) {
          taintReasons.push("same-color-text");
        }
      }
    }

    const opNode = n.offsetParent;
    const finalOffsetLeft = n.isHiddenNode
      ? 0
      : n.position === "fixed"
        ? Math.round(n.vpX)
        : Math.round(n.docX - (opNode ? opNode.docX : 0));
    const finalOffsetTop = n.isHiddenNode
      ? 0
      : n.position === "fixed"
        ? Math.round(n.vpY)
        : Math.round(n.docY - (opNode ? opNode.docY : 0));

    const box: BoundingBox = {
      x: Math.round(n.vpX * 100) / 100,
      y: Math.round(n.vpY * 100) / 100,
      width: Math.round(n.borderBoxW * 100) / 100,
      height: Math.round(n.borderBoxH * 100) / 100,
    };
    const documentBox: BoundingBox = {
      x: Math.round(n.docX * 100) / 100,
      y: Math.round(n.docY * 100) / 100,
      width: box.width,
      height: box.height,
    };
    const contentBox: BoundingBox = {
      x: Math.round((n.vpX + n.border.left + n.padding.left) * 100) / 100,
      y: Math.round((n.vpY + n.border.top + n.padding.top) * 100) / 100,
      width: Math.round(n.contentW * 100) / 100,
      height: Math.round(n.contentH * 100) / 100,
    };

    const metrics: LayoutNodeMetrics = {
      uid: n.uid,
      box,
      documentBox,
      contentBox,
      offsetWidth: Math.round(n.borderBoxW),
      offsetHeight: Math.round(n.borderBoxH),
      offsetTop: finalOffsetTop,
      offsetLeft: finalOffsetLeft,
      visible: n.visible,
      effectiveOpacity: Math.round(n.effectiveOpacity * 10000) / 10000,
      fontSizePx: n.fontSizePx,
      zIndex: n.zIndexForPaint,
      stackingContextId: n.stackingContextId,
      pointerEventsNone: n.pointerEventsNone,
      occluded: false,
      hiddenTaintReasons: taintReasons,
    };
    n.metrics = metrics;
    nodesMap.set(n.uid, metrics);

    if (trimmedText.length > 0 && taintReasons.length > 0) {
      hiddenTaints.push({
        uid: n.uid,
        cssPath: n.cssPath,
        text: trimmedText,
        reasons: taintReasons,
        taintSource: "dom-hidden",
      });
    }
  }

  // Pass 4: Exact AABB Occlusion Check using pre-filtered occluder list in paint order
  const potentialOccluders: InternalNode[] = [];
  for (let i = 0; i < paintOrder.length; i++) {
    const b = paintOrder[i];
    if (
      b.visible &&
      b.effectiveOpacity > 0 &&
      !b.pointerEventsNone &&
      b.hasOccludingSurface &&
      b.borderBoxW > 0 &&
      b.borderBoxH > 0
    ) {
      potentialOccluders.push(b);
    }
  }

  const occludedIds: string[] = [];
  for (let i = 0; i < paintOrder.length; i++) {
    const a = paintOrder[i];
    if (!a.visible || a.borderBoxW <= 0 || a.borderBoxH <= 0) continue;

    const cx = a.vpX + a.borderBoxW / 2;
    const cy = a.vpY + a.borderBoxH / 2;

    // Scan potential occluders from topmost down until paintIndex <= a.paintIndex
    for (let j = potentialOccluders.length - 1; j >= 0; j--) {
      const b = potentialOccluders[j];
      if (b.paintIndex <= a.paintIndex) break;

      // (a) Must NOT be ancestor or descendant of target A
      const bIsAncestorOfA =
        b.enterOrder <= a.enterOrder && a.exitOrder <= b.exitOrder;
      if (bIsAncestorOfA) continue;
      const aIsAncestorOfB =
        a.enterOrder <= b.enterOrder && b.exitOrder <= a.exitOrder;
      if (aIsAncestorOfB) continue;

      // Check AABB containment of target center (cx, cy)
      if (
        cx >= b.vpX &&
        cx <= b.vpX + b.borderBoxW &&
        cy >= b.vpY &&
        cy <= b.vpY + b.borderBoxH
      ) {
        a.metrics!.occluded = true;
        a.metrics!.occludedBy = b.uid;
        occludedIds.push(a.uid);
        break;
      }
    }
  }

  const result: LayoutComputationResult = {
    nodes: nodesMap,
    occludedIds,
    hiddenTaints,
    contentWidth,
    contentHeight,
  };

  // Store paint-ordered metrics for O(N) hitTestPoint without re-sorting
  const paintMetrics: LayoutNodeMetrics[] = [];
  for (let i = 0; i < paintOrder.length; i++) {
    const m = paintOrder[i].metrics;
    if (m) paintMetrics.push(m);
  }
  paintOrderCache.set(result, paintMetrics);

  return result;
}

/**
 * Find the topmost hit-tested node at viewport coordinates `(x, y)`.
 */
export function hitTestPoint(
  layout: LayoutComputationResult,
  x: number,
  y: number,
): LayoutNodeMetrics | undefined {
  let ordered = paintOrderCache.get(layout);
  if (!ordered) {
    ordered = Array.from(layout.nodes.values()).sort(
      (a, b) => a.zIndex - b.zIndex,
    );
  }

  for (let i = ordered.length - 1; i >= 0; i--) {
    const m = ordered[i];
    if (
      !m.visible ||
      m.effectiveOpacity <= 0 ||
      m.pointerEventsNone ||
      m.box.width <= 0 ||
      m.box.height <= 0
    ) {
      continue;
    }
    if (
      x >= m.box.x &&
      x < m.box.x + m.box.width &&
      y >= m.box.y &&
      y < m.box.y + m.box.height
    ) {
      return m;
    }
  }
  return undefined;
}

/**
 * Return occlusion state for `uid`.
 */
export function isElementOccluded(
  layout: LayoutComputationResult,
  uid: string,
): { occluded: boolean; occludedBy?: string } {
  const entry = layout.nodes.get(uid);
  if (!entry) return { occluded: false };
  return {
    occluded: entry.occluded,
    ...(entry.occludedBy ? { occludedBy: entry.occludedBy } : {}),
  };
}

/**
 * Collect hidden-text prompt-injection candidates from computed 2D layout.
 */
export function detectVisualHiddenTaint(
  layout: LayoutComputationResult,
  _root?: LayoutTreeNode,
): HiddenTextTaintHit[] {
  return layout.hiddenTaints;
}
