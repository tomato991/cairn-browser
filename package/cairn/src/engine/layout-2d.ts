import type {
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
  source: LayoutTreeNode;
  style: Record<string, string>;
  parent: InternalNode | null;
  offsetParent: InternalNode | null;
  children: InternalNode[];
  enterOrder: number;
  exitOrder: number;
  styleMask: number;
  flags: number;
  display: string;
  position: string;
  boxSizing: string;
  fontSizePx: number;
  lineHeightPx: number;
  textIndentPx: number;
  color: RgbaColor | null;
  effectiveBg: RgbaColor;
  effectiveOpacity: number;
  zIndexForPaint: number;
  stackingContextId: string;
  translateX: number;
  translateY: number;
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
  paintIndex: number;
  metrics: LayoutNodeMetrics | undefined;
}

interface PositionedPending {
  node: InternalNode;
  container: InternalNode | null;
}

interface GridTrack {
  kind: "px" | "fr" | "auto";
  value: number;
  minPx?: number;
}

interface LayoutCtx {
  vw: number;
  vh: number;
  scrollX: number;
  scrollY: number;
  rootFontSizePx: number;
  orderCounter: number;
  allNodes: InternalNode[];
  fixedPending: InternalNode[];
  flexTop: number;
  outW: number;
  outH: number;
  gapRow: number;
  gapCol: number;
}

type SideKeys = readonly string[];

const M_PADDING = 1 << 0;
const M_MARGIN = 1 << 1;
const M_BORDER = 1 << 2;
const M_WIDTH = 1 << 3;
const M_HEIGHT = 1 << 4;
const M_MINMAX = 1 << 5;
const M_POS_OFF = 1 << 6;
const M_FLEX_ITEM = 1 << 7;
const M_BG = 1 << 8;
const M_GRID_ITEM = 1 << 9;
const M_SPECIAL_CHILD = 1 << 10;
const M_DISPLAY = 1 << 11;
const M_POS = 1 << 12;
const M_FONTSIZE = 1 << 13;
const M_COLOR = 1 << 14;
const M_RARE = 1 << 15;
const M_PAD_SIDE = 1 << 16;
const M_MAR_SIDE = 1 << 17;
const M_BORDER_SIDE = 1 << 18;

const F_VISIBLE = 1 << 0;
const F_HIDDEN = 1 << 1;
const F_PE_NONE = 1 << 2;
const F_CREATES_SC = 1 << 3;
const F_TRANSFORM_FILTER = 1 << 4;
const F_OVERFLOW_HIDDEN = 1 << 5;
const F_CLIP_RECT = 1 << 6;
const F_CLIP_PATH = 1 << 7;
const F_ANC_CLIPPED = 1 << 8;
const F_OCCLUDING = 1 << 9;
const F_INTRINSIC_TAG = 1 << 10;
const F_VIS_HIDDEN = 1 << 11;

const STYLE_MASK_MAP: Record<string, number> = Object.create(null);
for (const grp of (
  "0:padding paddingTop padding-top paddingRight padding-right paddingBottom padding-bottom paddingLeft padding-left|" +
  "1:margin marginTop margin-top marginRight margin-right marginBottom margin-bottom marginLeft margin-left|" +
  "2:border borderWidth border-width borderStyle border-style borderColor border-color borderTop border-top borderTopWidth border-top-width borderRight border-right borderRightWidth border-right-width borderBottom border-bottom borderBottomWidth border-bottom-width borderLeft border-left borderLeftWidth border-left-width|" +
  "3:width|4:height|5:minWidth min-width maxWidth max-width minHeight min-height maxHeight max-height|" +
  "6:top right bottom left inset|7:flex flexBasis flex-basis flexGrow flex-grow flexShrink flex-shrink alignSelf align-self|" +
  "8:backgroundColor background-color background backgroundImage background-image|9:gridColumn grid-column gridRow grid-row|" +
  "10:|11:display|12:position|13:fontSize font-size|14:color|" +
  "15:boxSizing box-sizing lineHeight line-height visibility pointerEvents pointer-events opacity textIndent text-indent zIndex z-index transform filter backdropFilter backdrop-filter isolation overflow overflowX overflow-x overflowY overflow-y clip clipPath clip-path"
).split("|")) {
  const colon = grp.indexOf(":");
  const m = 1 << +grp.slice(0, colon);
  const ks = grp.slice(colon + 1);
  if (ks) for (const k of ks.split(" ")) STYLE_MASK_MAP[k] = m;
}
for (const k of "paddingTop padding-top paddingRight padding-right paddingBottom padding-bottom paddingLeft padding-left".split(
  " ",
)) {
  STYLE_MASK_MAP[k] |= M_PAD_SIDE;
}
for (const k of "marginTop margin-top marginRight margin-right marginBottom margin-bottom marginLeft margin-left".split(
  " ",
)) {
  STYLE_MASK_MAP[k] |= M_MAR_SIDE;
}
for (const k of "borderTop border-top borderTopWidth border-top-width borderRight border-right borderRightWidth border-right-width borderBottom border-bottom borderBottomWidth border-bottom-width borderLeft border-left borderLeftWidth border-left-width".split(
  " ",
)) {
  STYLE_MASK_MAP[k] |= M_BORDER_SIDE;
}

const BLOCK_TAGS = new Set(
  "html body div p section header footer main article nav aside ul ol li dl dt dd h1 h2 h3 h4 h5 h6 form fieldset legend figure figcaption blockquote pre address table thead tbody tfoot tr td th dialog details summary hr".split(
    " ",
  ),
);
const INLINE_BLOCK_TAGS = new Set(
  "button input select textarea img svg canvas video audio iframe".split(" "),
);
const SOLID_CONTROL_OR_MEDIA_TAGS = new Set(
  "img svg canvas video iframe button input select textarea dialog".split(" "),
);
const INTRINSIC_TAGS = new Set(
  "input textarea select button a canvas iframe video img svg".split(" "),
);

const NAMED_COLORS: Record<string, RgbaColor> = Object.create(null);
for (const tok of "transparent,0,0,0,0|black,0,0,0,1|white,255,255,255,1|red,255,0,0,1|green,0,128,0,1|blue,0,0,255,1|yellow,255,255,0,1|cyan,0,255,255,1|aqua,0,255,255,1|magenta,255,0,255,1|fuchsia,255,0,255,1|gray,128,128,128,1|grey,128,128,128,1|silver,192,192,192,1|lightgray,211,211,211,1|lightgrey,211,211,211,1|darkgray,169,169,169,1|darkgrey,169,169,169,1|maroon,128,0,0,1|olive,128,128,0,1|lime,0,255,0,1|teal,0,128,128,1|navy,0,0,128,1|purple,128,0,128,1|orange,255,165,0,1|pink,255,192,203,1|brown,165,42,42,1|rebeccapurple,102,51,153,1".split(
  "|",
)) {
  const [name, r, g, b, a] = tok.split(",");
  NAMED_COLORS[name] = { r: +r, g: +g, b: +b, a: +a };
}

const EMPTY_REC: Record<string, string> = Object.freeze({});
const EMPTY_STRINGS: string[] = Object.freeze([]) as unknown as string[];
const EMPTY_NODES: InternalNode[] = Object.freeze(
  [],
) as unknown as InternalNode[];

const DEFAULT_CANVAS_BG: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
const DEFAULT_TEXT_COLOR: RgbaColor = { r: 0, g: 0, b: 0, a: 1 };
const ZERO_BOX_SIDES: BoxSides = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
});
const PAD_PX_CACHE: BoxSides[] = Array.from({ length: 65 }, (_, i) =>
  Object.freeze({ top: i, right: i, bottom: i, left: i }),
);
const MARGIN_SIDE_PX: MarginSides[] = Array.from(
  { length: 4 * 65 },
  (_, idx) => {
    const s = (idx / 65) | 0;
    const v = idx % 65;
    return Object.freeze({
      top: s === 0 ? v : 0,
      right: s === 1 ? v : 0,
      bottom: s === 2 ? v : 0,
      left: s === 3 ? v : 0,
      autoLeft: false,
      autoRight: false,
    });
  },
);
const BUTTON_DEFAULT_PAD: BoxSides = Object.freeze({
  top: 4,
  right: 10,
  bottom: 4,
  left: 10,
});
const INPUT_DEFAULT_PAD: BoxSides = Object.freeze({
  top: 4,
  right: 8,
  bottom: 4,
  left: 8,
});
const ZERO_MARGIN_SIDES: MarginSides = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  autoLeft: false,
  autoRight: false,
});
const NO_BORDER_INFO = Object.freeze({ sides: ZERO_BOX_SIDES, visible: false });
const NO_TRANSFORM = Object.freeze({ tx: 0, ty: 0, hasTransform: false });

const PADDING_KEYS: SideKeys = [
  "padding",
  "paddingTop",
  "padding-top",
  "paddingRight",
  "padding-right",
  "paddingBottom",
  "padding-bottom",
  "paddingLeft",
  "padding-left",
];
const MARGIN_KEYS: SideKeys = [
  "margin",
  "marginTop",
  "margin-top",
  "marginRight",
  "margin-right",
  "marginBottom",
  "margin-bottom",
  "marginLeft",
  "margin-left",
];

const RE_BG_IMAGE = /url\(|gradient\(/i;
const RE_BG_COLOR_TOKEN = /rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}|\b[a-zA-Z]+\b/g;
const RE_CALC_BINOP = /^(.+?)\s+([+-])\s+(.+)$/;
const RE_TRANSLATE_X = /translateX\(\s*([^)]+)\s*\)/i;
const RE_TRANSLATE_Y = /translateY\(\s*([^)]+)\s*\)/i;
const RE_TRANSLATE = /translate\(\s*([^,)]+)(?:\s*,\s*([^)]+))?\s*\)/i;
const RE_CLIP_RECT = /rect\(\s*([^)]+)\s*\)/i;
const RE_CLIP_INSET = /^inset\(\s*([^)]+)\s*\)/;
const RE_CLIP_CIRCLE = /^circle\(\s*0(?:px|%|em|rem)?(?:\s+at|\s*\))/;
const RE_CLIP_POLY = /^polygon\(\s*0[^,]*,\s*0[^,]*,\s*0/;
const RE_REPEAT_AUTO =
  /^repeat\(\s*auto-(?:fill|fit)\s*,\s*minmax\(\s*([^,]+)\s*,\s*([^)]+)\)\s*\)$/i;
const RE_REPEAT_TRACK = /repeat\(\s*(\d+)\s*,\s*([^)]+)\)/gi;
const RE_WHITESPACE = /\s+/;

const ASCII_WIDTH_FACTOR = new Float64Array(128).fill(0.56);
for (const ch of "iIl1.,!|:;'") ASCII_WIDTH_FACTOR[ch.charCodeAt(0)] = 0.36;
for (const ch of "MWmw@#%&") ASCII_WIDTH_FACTOR[ch.charCodeAt(0)] = 0.82;

const colorCache = new Map<string, RgbaColor | null>();
const padMultiCache = new Map<string, BoxSides>();
const marginPxCache = new Map<string, MarginSides>();
const borderShorthandCache = new Map<
  string,
  { sides: BoxSides; visible: boolean }
>();
const gridTracksCache = new Map<string, readonly GridTrack[]>();
const DEFAULT_GRID_COLS: readonly GridTrack[] = Object.freeze([
  Object.freeze({ kind: "fr", value: 1 }),
]);
const EMPTY_GRID_TRACKS: readonly GridTrack[] = Object.freeze([]);
interface GridScratch {
  colW: Float64Array;
  colOff: Float64Array;
  rowH: Float64Array;
  rowOff: Float64Array;
  pCol: Int32Array;
  pColSpan: Int32Array;
  pRow: Int32Array;
  pRowSpan: Int32Array;
}
const gridScratchPool: GridScratch[] = [];
function acquireGridScratch(
  numCols: number,
  maxRows: number,
  n: number,
): GridScratch {
  let s = gridScratchPool.pop();
  if (!s) {
    s = {
      colW: new Float64Array(Math.max(16, numCols)),
      colOff: new Float64Array(Math.max(16, numCols)),
      rowH: new Float64Array(Math.max(64, maxRows)),
      rowOff: new Float64Array(Math.max(64, maxRows)),
      pCol: new Int32Array(Math.max(64, n)),
      pColSpan: new Int32Array(Math.max(64, n)),
      pRow: new Int32Array(Math.max(64, n)),
      pRowSpan: new Int32Array(Math.max(64, n)),
    };
    return s;
  }
  if (s.colW.length < numCols) {
    const cap = Math.max(16, numCols);
    s.colW = new Float64Array(cap);
    s.colOff = new Float64Array(cap);
  }
  if (s.rowH.length < maxRows) {
    const cap = Math.max(64, maxRows + (maxRows >> 1));
    s.rowH = new Float64Array(cap);
    s.rowOff = new Float64Array(cap);
  }
  if (s.pCol.length < n) {
    const cap = Math.max(64, n + (n >> 1));
    s.pCol = new Int32Array(cap);
    s.pColSpan = new Int32Array(cap);
    s.pRow = new Int32Array(cap);
    s.pRowSpan = new Int32Array(cap);
  }
  return s;
}
const paintOrderCache = new WeakMap<
  LayoutComputationResult,
  LayoutNodeMetrics[]
>();

let bufT = 0;
let bufTCx = new Float64Array(0);
let bufTCy = new Float64Array(0);
let bufTPaint = new Int32Array(0);
let bufTEnter = new Int32Array(0);
let bufTExit = new Int32Array(0);
let bufTOccBy = new Int32Array(0);
let bufTCell = new Int32Array(0);
let bufNextInCell = new Int32Array(0);

let bufCells = 0;
let bufCellHead = new Int32Array(0);
let bufCellTail = new Int32Array(0);
let bufCellActive = new Int32Array(0);

let bufFlexCap = 0;
let fNode: InternalNode[] = [];
let fGrow = new Float64Array(0);
let fShrink = new Float64Array(0);
let fBase = new Float64Array(0);
let fCross = new Float64Array(0);
let fResMain = new Float64Array(0);
let fResCross = new Float64Array(0);
let fExpCross = new Uint8Array(0);
let fAlign: string[] = [];

function growF64(a: Float64Array, cap: number) {
  const n = new Float64Array(cap);
  if (a.length > 0) n.set(a);
  return n;
}

function ensureFlexBuffers(need: number): void {
  if (need <= bufFlexCap) return;
  const cap = Math.max(64, need + (need >> 1));
  fNode.length = cap;
  fAlign.length = cap;
  fGrow = growF64(fGrow, cap);
  fShrink = growF64(fShrink, cap);
  fBase = growF64(fBase, cap);
  fCross = growF64(fCross, cap);
  fResMain = growF64(fResMain, cap);
  fResCross = growF64(fResCross, cap);
  const eO = fExpCross;
  fExpCross = new Uint8Array(cap);
  if (eO.length > 0) fExpCross.set(eO);
  bufFlexCap = cap;
}

function ensureTargetBuffers(t: number): void {
  if (t <= bufT) return;
  const cap = Math.max(64, t + (t >> 1));
  bufT = cap;
  bufTCx = new Float64Array(cap);
  bufTCy = new Float64Array(cap);
  bufTPaint = new Int32Array(cap);
  bufTEnter = new Int32Array(cap);
  bufTExit = new Int32Array(cap);
  bufTOccBy = new Int32Array(cap);
  bufTCell = new Int32Array(cap);
  bufNextInCell = new Int32Array(cap);
}

function ensureGridBuffers(numCells: number): void {
  if (numCells <= bufCells) return;
  bufCells = Math.max(64, numCells);
  bufCellHead = new Int32Array(bufCells);
  bufCellTail = new Int32Array(bufCells);
  bufCellActive = new Int32Array(bufCells);
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x30ff) ||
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
  return (
    (cp > 0xffff && !(cp >= 0x20000 && cp <= 0x2ffff)) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2b00 && cp <= 0x2bff)
  );
}

function isAsciiSpaceOrTab(cc: number): boolean {
  return cc === 32 || cc === 9 || cc === 13 || cc === 12 || cc === 11;
}

function breakLongWord(
  raw: string,
  wordStart: number,
  wordEnd: number,
  wrapLimit: number,
  fs: number,
  curW: number,
  maxW: number,
  lines: number,
): [number, number, number] {
  for (let k = wordStart; k < wordEnd;) {
    const wc0 = raw.charCodeAt(k);
    let wcp = wc0;
    let wStep = 1;
    if (wc0 >= 0xd800 && wc0 <= 0xdbff && k + 1 < wordEnd) {
      const wc1 = raw.charCodeAt(k + 1);
      if (wc1 >= 0xdc00 && wc1 <= 0xdfff) {
        wcp = ((wc0 - 0xd800) << 10) + (wc1 - 0xdc00) + 0x10000;
        wStep = 2;
      }
    }
    k += wStep;
    if (isZeroWidthCodePoint(wcp)) continue;
    const cw = wcp < 128 ? ASCII_WIDTH_FACTOR[wcp] * fs : 0.56 * fs;
    if (curW > 0 && curW + cw > wrapLimit) {
      if (curW > maxW) maxW = curW;
      curW = cw;
      lines++;
    } else {
      curW += cw;
    }
  }
  return [curW, maxW, lines];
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
  const raw =
    typeof text === "string" ? text.trim() : String(text ?? "").trim();
  if (!raw) {
    return {
      width: 0,
      height: fs === 0 ? 0 : Math.round(fs * 1.25),
      lineCount: 1,
      cjkCount: 0,
      latinCount: 0,
    };
  }

  const len = raw.length;
  const wrapLimit =
    typeof maxWidthPx === "number" &&
    Number.isFinite(maxWidthPx) &&
    maxWidthPx > 0
      ? maxWidthPx
      : Infinity;
  const spaceW = 0.28 * fs;
  let latinCount = 0;
  let cjkCount = 0;
  let fastW = 0;
  let prevSpace = false;
  let fastOk = true;
  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c < 128) {
      if (c === 10) {
        fastOk = false;
        break;
      }
      if (isAsciiSpaceOrTab(c)) {
        if (!prevSpace) {
          fastW += spaceW;
          prevSpace = true;
        }
      } else {
        prevSpace = false;
        latinCount++;
        fastW += ASCII_WIDTH_FACTOR[c] * fs;
      }
    } else if (c >= 0x4e00 && c <= 0x9fff) {
      prevSpace = false;
      cjkCount++;
      fastW += fs;
    } else {
      fastOk = false;
      break;
    }
    if (fastW > wrapLimit) {
      fastOk = false;
      break;
    }
  }
  if (fastOk) {
    return {
      width: Math.ceil(fastW),
      height: fs === 0 ? 0 : Math.ceil(fs * 1.25),
      lineCount: 1,
      cjkCount,
      latinCount,
    };
  }

  cjkCount = 0;
  latinCount = 0;
  let curW = 0;
  let maxW = 0;
  let lines = 1;
  let pendingSpace = false;
  let wordStart = -1;
  let wordEnd = 0;
  let wordWidth = 0;

  for (let i = 0; i <= len;) {
    const c0 = i < len ? raw.charCodeAt(i) : 10;
    let isWsOrLine = i === len || c0 === 10 || isAsciiSpaceOrTab(c0);
    let cp = c0;
    let step = 1;
    let isCjk = false;
    let isSpecialBreak = false;

    if (!isWsOrLine && c0 >= 128) {
      if (c0 >= 0x4e00 && c0 <= 0x9fff) {
        isCjk = true;
        isSpecialBreak = true;
      } else {
        if (c0 >= 0xd800 && c0 <= 0xdbff && i + 1 < len) {
          const c1 = raw.charCodeAt(i + 1);
          if (c1 >= 0xdc00 && c1 <= 0xdfff) {
            cp = ((c0 - 0xd800) << 10) + (c1 - 0xdc00) + 0x10000;
            step = 2;
          }
        }
        if (isZeroWidthCodePoint(cp)) {
          i += step;
          continue;
        }
        isCjk = isCjkCodePoint(cp);
        isSpecialBreak = isCjk || isEmojiCodePoint(cp);
      }
    }

    if (isWsOrLine || isSpecialBreak) {
      if (wordStart >= 0) {
        const needed = pendingSpace && curW > 0 ? spaceW : 0;
        if (curW > 0 && curW + needed + wordWidth > wrapLimit) {
          if (curW > maxW) maxW = curW;
          curW = 0;
          lines++;
        } else if (needed > 0) curW += needed;
        pendingSpace = false;
        if (wordWidth <= wrapLimit || wrapLimit === Infinity) curW += wordWidth;
        else {
          [curW, maxW, lines] = breakLongWord(
            raw,
            wordStart,
            wordEnd,
            wrapLimit,
            fs,
            curW,
            maxW,
            lines,
          );
        }
        wordStart = -1;
        wordWidth = 0;
      }
      if (i === len) break;
      if (isSpecialBreak) {
        if (isCjk) cjkCount++;
        const charW = (isCjk ? 1.0 : 1.15) * fs;
        const needed = pendingSpace && curW > 0 ? spaceW : 0;
        if (curW > 0 && curW + needed + charW > wrapLimit) {
          if (curW > maxW) maxW = curW;
          curW = charW;
          lines++;
        } else curW += needed + charW;
        pendingSpace = false;
        i += step;
      } else if (c0 === 10) {
        if (curW > maxW) maxW = curW;
        curW = 0;
        lines++;
        pendingSpace = false;
        i++;
        while (i < len && isAsciiSpaceOrTab(raw.charCodeAt(i))) i++;
      } else {
        i++;
        while (i < len && isAsciiSpaceOrTab(raw.charCodeAt(i))) i++;
        if (i < len && raw.charCodeAt(i) !== 10) pendingSpace = true;
      }
      continue;
    }

    latinCount++;
    if (wordStart < 0) wordStart = i;
    i += step;
    wordEnd = i;
    wordWidth += (c0 < 128 ? ASCII_WIDTH_FACTOR[c0] : 0.56) * fs;
  }

  if (curW > maxW) maxW = curW;
  return {
    width: Math.ceil(maxW),
    height: fs === 0 ? 0 : Math.ceil(lines * fs * 1.25),
    lineCount: lines,
    cjkCount,
    latinCount,
  };
}

function trimFast(val: string | undefined): string | undefined {
  if (val === undefined || val === "") return undefined;
  return val.charCodeAt(0) <= 32 || val.charCodeAt(val.length - 1) <= 32
    ? val.trim() || undefined
    : val;
}

function getStyleProp(
  style: Record<string, string>,
  camel: string,
  kebab?: string,
): string | undefined {
  return trimFast(
    kebab !== undefined ? (style[camel] ?? style[kebab]) : style[camel],
  );
}

function parseInlineStyleString(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  const len = raw.length;
  while (pos < len) {
    let semi = raw.indexOf(";", pos);
    if (semi < 0) semi = len;
    const colon = raw.indexOf(":", pos);
    if (colon > pos && colon < semi) {
      const key = raw.slice(pos, colon).trim().toLowerCase();
      const val = raw.slice(colon + 1, semi).trim();
      if (key && val) out[key] = val;
    }
    pos = semi + 1;
  }
  return out;
}

function hexNibble(cc: number): number {
  if (cc >= 48 && cc <= 57) return cc - 48;
  if (cc >= 97 && cc <= 102) return cc - 87;
  if (cc >= 65 && cc <= 70) return cc - 55;
  return -1;
}

function parseRgbChannel(t: string): number {
  const trimmed = t.trim();
  return trimmed.endsWith("%")
    ? Math.round((parseFloat(trimmed) / 100) * 255)
    : Math.round(parseFloat(trimmed));
}

function parseRgbaColor(raw: string | undefined): RgbaColor | null {
  if (!raw) return null;
  const cached = colorCache.get(raw);
  if (cached !== undefined) return cached;

  const s = raw.trim().toLowerCase();
  let parsed: RgbaColor | null = null;

  if (!s || s === "inherit" || s === "initial" || s === "unset") {
    parsed = null;
  } else if (s in NAMED_COLORS) {
    parsed = NAMED_COLORS[s];
  } else if (s.charCodeAt(0) === 35) {
    const hLen = s.length - 1;
    if (hLen === 3 || hLen === 4) {
      const r = hexNibble(s.charCodeAt(1));
      const g = hexNibble(s.charCodeAt(2));
      const b = hexNibble(s.charCodeAt(3));
      const a = hLen === 4 ? hexNibble(s.charCodeAt(4)) : 15;
      if (r >= 0 && g >= 0 && b >= 0 && a >= 0) {
        parsed = { r: r * 17, g: g * 17, b: b * 17, a: (a * 17) / 255 };
      }
    } else if (hLen === 6 || hLen === 8) {
      const r0 = hexNibble(s.charCodeAt(1));
      const r1 = hexNibble(s.charCodeAt(2));
      const g0 = hexNibble(s.charCodeAt(3));
      const g1 = hexNibble(s.charCodeAt(4));
      const b0 = hexNibble(s.charCodeAt(5));
      const b1 = hexNibble(s.charCodeAt(6));
      const a0 = hLen === 8 ? hexNibble(s.charCodeAt(7)) : 15;
      const a1 = hLen === 8 ? hexNibble(s.charCodeAt(8)) : 15;
      if ((r0 | r1 | g0 | g1 | b0 | b1 | a0 | a1) >= 0) {
        parsed = {
          r: (r0 << 4) | r1,
          g: (g0 << 4) | g1,
          b: (b0 << 4) | b1,
          a: hLen === 8 ? ((a0 << 4) | a1) / 255 : 1,
        };
      }
    }
  } else if (s.startsWith("rgb")) {
    const open = s.indexOf("(");
    const close = s.lastIndexOf(")");
    if (open >= 0 && close > open) {
      const inner = s.slice(open + 1, close).trim();
      const slashIdx = inner.indexOf("/");
      const rgbPart = slashIdx >= 0 ? inner.slice(0, slashIdx).trim() : inner;
      const alphaPart =
        slashIdx >= 0 ? inner.slice(slashIdx + 1).trim() : undefined;
      const tokens = rgbPart.includes(",")
        ? rgbPart.split(",")
        : rgbPart.split(RE_WHITESPACE);
      if (tokens.length >= 3) {
        const r = parseRgbChannel(tokens[0]);
        const g = parseRgbChannel(tokens[1]);
        const b = parseRgbChannel(tokens[2]);
        if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
          let a = 1;
          const rawA = alphaPart ?? tokens[3]?.trim();
          if (rawA !== undefined) {
            a = rawA.endsWith("%") ? parseFloat(rawA) / 100 : parseFloat(rawA);
            if (Number.isNaN(a)) a = 1;
          }
          parsed = {
            r: Math.max(0, Math.min(255, r)),
            g: Math.max(0, Math.min(255, g)),
            b: Math.max(0, Math.min(255, b)),
            a: Math.max(0, Math.min(1, a)),
          };
        }
      }
    }
  }

  if (colorCache.size >= 4096) colorCache.clear();
  colorCache.set(raw, parsed);
  return parsed;
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const invA = 1 - fg.a;
  return {
    r: Math.round((fg.r * fg.a + bg.r * bg.a * invA) / a),
    g: Math.round((fg.g * fg.a + bg.g * bg.a * invA) / a),
    b: Math.round((fg.b * fg.a + bg.b * bg.a * invA) / a),
    a,
  };
}

function hasBgGradientOrUrl(raw: string | undefined): boolean {
  return (
    !!raw &&
    raw !== "none" &&
    raw !== "initial" &&
    raw.includes("(") &&
    RE_BG_IMAGE.test(raw)
  );
}

function scanBgShorthandColor(bgRaw: string): RgbaColor | null {
  const direct = parseRgbaColor(bgRaw);
  if (direct) return direct;
  const match = bgRaw.match(RE_BG_COLOR_TOKEN);
  if (match) {
    for (let i = 0; i < match.length; i++) {
      const parsed = parseRgbaColor(match[i]);
      if (parsed) return parsed;
    }
  }
  return null;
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
  let len = raw.length;
  let s = raw;
  if (s.charCodeAt(0) <= 32 || s.charCodeAt(len - 1) <= 32) {
    s = s.trim();
    len = s.length;
    if (len === 0) return undefined;
  }
  if (len === 1 && s.charCodeAt(0) === 48) return 0;

  const cLast = s.charCodeAt(len - 1);
  if (len >= 3 && (cLast === 120 || cLast === 88)) {
    const cPrev = s.charCodeAt(len - 2);
    if (cPrev === 112 || cPrev === 80) {
      if (len <= 7) {
        let v = 0;
        let ok = true;
        for (let i = 0; i < len - 2; i++) {
          const d = s.charCodeAt(i) - 48;
          if (d < 0 || d > 9) {
            ok = false;
            break;
          }
          v = v * 10 + d;
        }
        if (ok) return v;
      }
      const v = parseFloat(s);
      return Number.isFinite(v) ? v : undefined;
    }
  }
  if (cLast === 37 && len >= 2) {
    const v = parseFloat(s);
    return Number.isFinite(v) ? (v * percentBase) / 100 : undefined;
  }

  const c0 = s.charCodeAt(0);
  if ((c0 >= 97 && c0 <= 122) || (c0 >= 65 && c0 <= 90)) {
    if (cLast === 41 && len >= 7) {
      const lower = s.toLowerCase();
      if (lower.startsWith("calc(")) {
        const m = lower.slice(5, -1).trim().match(RE_CALC_BINOP);
        if (m) {
          const lhs = parseSingleLength(
            m[1],
            percentBase,
            emBase,
            remBase,
            vw,
            vh,
          );
          const rhs = parseSingleLength(
            m[3],
            percentBase,
            emBase,
            remBase,
            vw,
            vh,
          );
          if (lhs !== undefined && rhs !== undefined) {
            return m[2] === "+" ? lhs + rhs : lhs - rhs;
          }
        }
      }
    }
    return undefined;
  }

  const lower = s.toLowerCase();
  let unitMult = 1;
  let sliceEnd = 0;
  if (lower.endsWith("rem")) {
    unitMult = remBase;
    sliceEnd = -3;
  } else if (lower.endsWith("em")) {
    unitMult = emBase;
    sliceEnd = -2;
  } else if (lower.endsWith("vw")) {
    unitMult = vw / 100;
    sliceEnd = -2;
  } else if (lower.endsWith("vh")) {
    unitMult = vh / 100;
    sliceEnd = -2;
  } else if (lower.endsWith("vmin")) {
    unitMult = Math.min(vw, vh) / 100;
    sliceEnd = -4;
  } else if (lower.endsWith("vmax")) {
    unitMult = Math.max(vw, vh) / 100;
    sliceEnd = -4;
  }
  const v =
    sliceEnd !== 0 ? parseFloat(lower.slice(0, sliceEnd)) : Number(lower);
  return Number.isFinite(v) ? v * unitMult : undefined;
}

function lenCtx(
  raw: string | undefined,
  pct: number,
  em: number,
  ctx: LayoutCtx,
): number | undefined {
  return parseSingleLength(raw, pct, em, ctx.rootFontSizePx, ctx.vw, ctx.vh);
}

function splitBoxTokens(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const cc = raw.charCodeAt(i);
    const isWs =
      cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 12 || cc === 11;
    if (cc === 40) depth++;
    else if (cc === 41 && depth > 0) depth--;
    else if (depth === 0 && isWs) {
      if (start >= 0) {
        out.push(raw.slice(start, i));
        start = -1;
      }
      continue;
    }
    if (start < 0 && !isWs) start = i;
  }
  if (start >= 0) out.push(raw.slice(start));
  return out;
}

function expandFourSideLengths(
  raw: string,
  pct: number,
  em: number,
  ctx: LayoutCtx,
  clampZero: boolean,
): [number, number, number, number] {
  const clampSide = (v: number | undefined): number => {
    const n = v ?? 0;
    return clampZero && n < 0 ? 0 : n;
  };
  if (raw.indexOf(" ") < 0 && raw.indexOf("\t") < 0 && raw.indexOf("\n") < 0) {
    const v = clampSide(lenCtx(raw, pct, em, ctx));
    return [v, v, v, v];
  }
  const toks = splitBoxTokens(raw);
  const n = toks.length;
  if (n === 0) return [0, 0, 0, 0];
  const v0 = clampSide(lenCtx(toks[0], pct, em, ctx));
  if (n === 1) return [v0, v0, v0, v0];
  const v1 = clampSide(lenCtx(toks[1], pct, em, ctx));
  if (n === 2) return [v0, v1, v0, v1];
  const v2 = clampSide(lenCtx(toks[2], pct, em, ctx));
  if (n === 3) return [v0, v1, v2, v1];
  return [v0, v1, v2, clampSide(lenCtx(toks[3], pct, em, ctx))];
}

function isContextFreeLenStr(s: string): boolean {
  return (
    s.indexOf("%") < 0 &&
    s.indexOf("em") < 0 &&
    s.indexOf("v") < 0 &&
    s.indexOf("calc") < 0
  );
}

function resolveSideLen(
  raw: string,
  cur: number,
  pct: number,
  em: number,
  ctx: LayoutCtx,
  allowAuto: boolean,
): number {
  if (raw === "") return cur;
  const v = lenCtx(raw, pct, em, ctx);
  return v === undefined ? cur : allowAuto ? v : Math.max(0, v);
}

function parseSmallPxInt(s: string): number {
  const len = s.length;
  if (len < 3 || len > 4) return -1;
  if (s.charCodeAt(len - 1) !== 120 || s.charCodeAt(len - 2) !== 112) return -1;
  const d0 = s.charCodeAt(0) - 48;
  if (d0 < 0 || d0 > 9) return -1;
  if (len === 3) return d0;
  const d1 = s.charCodeAt(1) - 48;
  if (d1 < 0 || d1 > 9) return -1;
  const v = d0 * 10 + d1;
  return v <= 64 ? v : -1;
}

function parseBoxSides(
  node: InternalNode,
  pct: number,
  ctx: LayoutCtx,
  allowAuto: false,
): BoxSides;
function parseBoxSides(
  node: InternalNode,
  pct: number,
  ctx: LayoutCtx,
  allowAuto: true,
): MarginSides;
function parseBoxSides(
  node: InternalNode,
  pct: number,
  ctx: LayoutCtx,
  allowAuto: boolean,
): BoxSides | MarginSides {
  const style = node.style;
  const em = node.fontSizePx;
  const defaultSides = allowAuto
    ? ZERO_MARGIN_SIDES
    : defaultControlPadding(node.tag);
  const shorthand = allowAuto ? style.margin : style.padding;
  let sTop: string | undefined;
  let sRight: string | undefined;
  let sBottom: string | undefined;
  let sLeft: string | undefined;
  if (node.styleMask & (allowAuto ? M_MAR_SIDE : M_PAD_SIDE)) {
    const keys = allowAuto ? MARGIN_KEYS : PADDING_KEYS;
    sTop = style[keys[1]] ?? style[keys[2]];
    sRight = style[keys[3]] ?? style[keys[4]];
    sBottom = style[keys[5]] ?? style[keys[6]];
    sLeft = style[keys[7]] ?? style[keys[8]];
  }
  const noOverrides =
    sTop === undefined &&
    sRight === undefined &&
    sBottom === undefined &&
    sLeft === undefined;
  if (shorthand === undefined && noOverrides) {
    return defaultSides;
  }

  if (allowAuto && shorthand === undefined) {
    const sm =
      (sTop !== undefined ? 1 : 0) |
      (sRight !== undefined ? 2 : 0) |
      (sBottom !== undefined ? 4 : 0) |
      (sLeft !== undefined ? 8 : 0);
    if ((sm & (sm - 1)) === 0) {
      const v = parseSmallPxInt((sTop ?? sRight ?? sBottom ?? sLeft)!);
      if (v >= 0) {
        const s = sm === 1 ? 0 : sm === 2 ? 1 : sm === 4 ? 2 : 3;
        return MARGIN_SIDE_PX[s * 65 + v];
      }
    }
  }

  if (shorthand !== undefined && noOverrides) {
    if (!allowAuto) {
      const sp = parseSmallPxInt(shorthand);
      if (sp >= 0) return PAD_PX_CACHE[sp];
      if (shorthand.indexOf(" ") >= 0) {
        const cached = padMultiCache.get(shorthand);
        if (cached !== undefined) return cached;
      }
    } else {
      const cached = marginPxCache.get(shorthand);
      if (cached !== undefined) return cached;
    }
    if (isContextFreeLenStr(shorthand)) {
      if (!allowAuto) {
        if (shorthand.indexOf(" ") < 0) {
          const v = lenCtx(shorthand, pct, em, ctx);
          if (v !== undefined) {
            if (Number.isInteger(v) && v >= 0 && v <= 64)
              return PAD_PX_CACHE[v];
            const c = Math.max(0, v);
            return { top: c, right: c, bottom: c, left: c };
          }
        } else {
          const [t, r, b, l] = expandFourSideLengths(
            shorthand,
            pct,
            em,
            ctx,
            true,
          );
          const res = { top: t, right: r, bottom: b, left: l };
          if (padMultiCache.size >= 1024) padMultiCache.clear();
          padMultiCache.set(shorthand, res);
          return res;
        }
      }
    }
  }

  let top = defaultSides.top;
  let right = defaultSides.right;
  let bottom = defaultSides.bottom;
  let left = defaultSides.left;
  let autoLeft = false;
  let autoRight = false;

  if (shorthand) {
    if (!allowAuto) {
      [top, right, bottom, left] = expandFourSideLengths(
        shorthand,
        pct,
        em,
        ctx,
        true,
      );
    } else {
      const toks =
        shorthand.indexOf(" ") < 0 && shorthand.indexOf("\t") < 0
          ? [shorthand]
          : splitBoxTokens(shorthand);
      const n = Math.min(4, toks.length);
      if (n > 0) {
        const vals = [0, 0, 0, 0];
        const autos = [false, false, false, false];
        for (let i = 0; i < n; i++) {
          if (toks[i].toLowerCase() === "auto") autos[i] = true;
          else vals[i] = lenCtx(toks[i], pct, em, ctx) ?? 0;
        }
        top = vals[0];
        right = n === 1 ? vals[0] : vals[1];
        bottom = n <= 2 ? vals[0] : vals[2];
        left = n === 1 ? vals[0] : n <= 3 ? vals[1] : vals[3];
        autoRight = n === 1 ? autos[0] : autos[1];
        autoLeft = n === 1 ? autos[0] : n <= 3 ? autos[1] : autos[3];
      }
      if (noOverrides && isContextFreeLenStr(shorthand)) {
        const res = { top, right, bottom, left, autoLeft, autoRight };
        if (marginPxCache.size >= 1024) marginPxCache.clear();
        marginPxCache.set(shorthand, res);
        return res;
      }
    }
  }

  if (sTop !== undefined)
    top = resolveSideLen(sTop, top, pct, em, ctx, allowAuto);
  if (sRight !== undefined) {
    autoRight = allowAuto && sRight.trim().toLowerCase() === "auto";
    right = autoRight
      ? 0
      : resolveSideLen(sRight, right, pct, em, ctx, allowAuto);
  }
  if (sBottom !== undefined)
    bottom = resolveSideLen(sBottom, bottom, pct, em, ctx, allowAuto);
  if (sLeft !== undefined) {
    autoLeft = allowAuto && sLeft.trim().toLowerCase() === "auto";
    left = autoLeft ? 0 : resolveSideLen(sLeft, left, pct, em, ctx, allowAuto);
  }

  return allowAuto
    ? { top, right, bottom, left, autoLeft, autoRight }
    : { top, right, bottom, left };
}

const BORDER_STYLE_WORDS = new Set(
  "solid dashed dotted double groove ridge inset outset".split(" "),
);

function parseBorderShorthand(
  raw: string,
  em: number,
  ctx: LayoutCtx,
): { w: number; visible: boolean } {
  const s = raw.trim().toLowerCase();
  if (!s || s === "none" || s === "0" || s === "hidden")
    return { w: 0, visible: false };
  const toks = splitBoxTokens(s);
  let w = 1;
  let vis = true;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (tok === "none" || tok === "hidden") return { w: 0, visible: false };
    if (tok === "thin") w = 1;
    else if (tok === "medium") w = 3;
    else if (tok === "thick") w = 5;
    else if (BORDER_STYLE_WORDS.has(tok)) vis = true;
    else {
      const len = lenCtx(tok, 0, em, ctx);
      if (len !== undefined) w = Math.max(0, len);
      else {
        const col = parseRgbaColor(tok);
        if (col && col.a <= 0) vis = false;
      }
    }
  }
  return { w, visible: vis && w > 0 };
}

function parseBorderInfo(
  style: Record<string, string>,
  styleMask: number,
  em: number,
  ctx: LayoutCtx,
): { sides: BoxSides; visible: boolean } {
  const bAll = style.border;
  const bw = style.borderWidth ?? style["border-width"];
  const bs = style.borderStyle ?? style["border-style"];
  const bc = style.borderColor ?? style["border-color"];
  const hasSideBorder = (styleMask & M_BORDER_SIDE) !== 0;

  if (
    bAll !== undefined &&
    bw === undefined &&
    bs === undefined &&
    bc === undefined &&
    !hasSideBorder
  ) {
    const cached = borderShorthandCache.get(bAll);
    if (cached !== undefined) return cached;
    if (isContextFreeLenStr(bAll)) {
      const p = parseBorderShorthand(bAll, em, ctx);
      const entry = {
        sides: { top: p.w, right: p.w, bottom: p.w, left: p.w },
        visible: p.visible,
      };
      if (borderShorthandCache.size >= 1024) borderShorthandCache.clear();
      borderShorthandCache.set(bAll, entry);
      return entry;
    }
  }

  const sideRaw = hasSideBorder
    ? [
        style.borderTop ?? style["border-top"],
        style.borderTopWidth ?? style["border-top-width"],
        style.borderRight ?? style["border-right"],
        style.borderRightWidth ?? style["border-right-width"],
        style.borderBottom ?? style["border-bottom"],
        style.borderBottomWidth ?? style["border-bottom-width"],
        style.borderLeft ?? style["border-left"],
        style.borderLeftWidth ?? style["border-left-width"],
      ]
    : undefined;

  let top = 0;
  let right = 0;
  let bottom = 0;
  let left = 0;
  let hasBorderStyle = false;
  let borderColorVisible = true;

  if (bAll) {
    const parsed = parseBorderShorthand(bAll, em, ctx);
    top = right = bottom = left = parsed.w;
    hasBorderStyle = parsed.visible;
  }
  if (bw)
    [top, right, bottom, left] = expandFourSideLengths(bw, 0, em, ctx, true);
  if (bs) {
    const lower = bs.trim().toLowerCase();
    hasBorderStyle = lower !== "none" && lower !== "hidden";
  }
  if (bc) {
    const col = parseRgbaColor(bc);
    if (col && col.a <= 0) borderColorVisible = false;
  }

  if (sideRaw) {
    const outArr = [top, right, bottom, left];
    for (let i = 0; i < 4; i++) {
      const bSide = sideRaw[i * 2];
      const bWidth = sideRaw[i * 2 + 1];
      if (bSide) {
        const p = parseBorderShorthand(bSide, em, ctx);
        outArr[i] = p.w;
        if (p.visible) hasBorderStyle = true;
      }
      if (bWidth !== undefined) {
        const sideW = lenCtx(bWidth, 0, em, ctx);
        if (sideW !== undefined) outArr[i] = Math.max(0, sideW);
      }
    }
    [top, right, bottom, left] = outArr;
  }
  const hasWidth = top > 0 || right > 0 || bottom > 0 || left > 0;
  return {
    sides: { top, right, bottom, left },
    visible:
      hasWidth && borderColorVisible && (hasBorderStyle || bs === undefined),
  };
}

function parseTransformTranslate(
  raw: string | undefined,
  em: number,
  ctx: LayoutCtx,
): { tx: number; ty: number; hasTransform: boolean } {
  if (!raw || raw === "none" || raw === "initial" || raw === "unset") {
    return NO_TRANSFORM;
  }
  let tx = 0;
  let ty = 0;
  if (raw.includes("translate") || raw.includes("TRANSLATE")) {
    const txM = raw.match(RE_TRANSLATE_X);
    if (txM) tx += lenCtx(txM[1], 0, em, ctx) ?? 0;
    const tyM = raw.match(RE_TRANSLATE_Y);
    if (tyM) ty += lenCtx(tyM[1], 0, em, ctx) ?? 0;
    const tM = raw.match(RE_TRANSLATE);
    if (tM) {
      tx += lenCtx(tM[1], 0, em, ctx) ?? 0;
      if (tM[2]) ty += lenCtx(tM[2], 0, em, ctx) ?? 0;
    }
  }
  return { tx, ty, hasTransform: true };
}

function isClipRectCollapsed(raw: string | undefined): boolean {
  if (!raw || raw === "auto" || raw === "none") return false;
  const m = raw.match(RE_CLIP_RECT);
  if (!m) return false;
  const parts = m[1].includes(",")
    ? m[1].split(",")
    : m[1].trim().split(RE_WHITESPACE);
  if (parts.length !== 4) return false;
  const v0 = parseFloat(parts[0]);
  const v1 = parseFloat(parts[1]);
  const v2 = parseFloat(parts[2]);
  const v3 = parseFloat(parts[3]);
  return (
    Number.isFinite(v0) &&
    Number.isFinite(v1) &&
    Number.isFinite(v2) &&
    Number.isFinite(v3) &&
    v1 - v3 <= 1 &&
    v2 - v0 <= 1
  );
}

function isClipPathCollapsed(raw: string | undefined): boolean {
  if (!raw || raw === "none" || raw === "initial") return false;
  const s = raw.trim().toLowerCase();
  const insetMatch = s.match(RE_CLIP_INSET);
  if (insetMatch) {
    const toks = insetMatch[1].split(RE_WHITESPACE);
    const pct = (t: string): number => (t.endsWith("%") ? parseFloat(t) : 0);
    const v0 = pct(toks[0]);
    if (toks.length === 1) return v0 >= 50;
    const v1 = pct(toks[1]);
    if (toks.length === 2) return v0 >= 50 || v1 >= 50;
    const v2 = pct(toks[2]);
    if (toks.length === 3) return v0 + v2 >= 100 || v1 >= 50;
    return v0 + v2 >= 100 || v1 + pct(toks[3]) >= 100;
  }
  return RE_CLIP_CIRCLE.test(s) || RE_CLIP_POLY.test(s);
}

function defaultDisplayForTag(tag: string): string {
  if (INLINE_BLOCK_TAGS.has(tag)) return "inline-block";
  return BLOCK_TAGS.has(tag) ? "block" : "inline";
}

function clamp(v: number, minV?: number, maxV?: number): number {
  let out = v;
  if (maxV !== undefined && out > maxV) out = maxV;
  if (minV !== undefined && out < minV) out = minV;
  return Math.max(0, out);
}

function parseContainerGaps(
  ctx: LayoutCtx,
  style: Record<string, string>,
  firstPct: number,
  rowPct: number,
  colPct: number,
  em: number,
): void {
  let rowGap = 0;
  let colGap = 0;
  const gapRaw = getStyleProp(style, "gap");
  if (gapRaw) {
    const toks = splitBoxTokens(gapRaw);
    const g0 = lenCtx(toks[0], firstPct, em, ctx) ?? 0;
    const g1 = toks.length > 1 ? (lenCtx(toks[1], colPct, em, ctx) ?? g0) : g0;
    rowGap = Math.max(0, g0);
    colGap = Math.max(0, g1);
  }
  const rRaw = getStyleProp(style, "rowGap", "row-gap");
  if (rRaw !== undefined)
    rowGap = Math.max(0, lenCtx(rRaw, rowPct, em, ctx) ?? rowGap);
  const cRaw = getStyleProp(style, "columnGap", "column-gap");
  if (cRaw !== undefined)
    colGap = Math.max(0, lenCtx(cRaw, colPct, em, ctx) ?? colGap);
  ctx.gapRow = rowGap;
  ctx.gapCol = colGap;
}

function parseGridTracks(
  raw: string | undefined,
  availPx: number,
  gapPx: number,
  em: number,
  ctx: LayoutCtx,
): readonly GridTrack[] {
  if (!raw || raw === "none") return EMPTY_GRID_TRACKS;
  const cached = gridTracksCache.get(raw);
  if (cached !== undefined) return cached;
  const trimmed = raw.trim();

  const autoFillMatch = trimmed.match(RE_REPEAT_AUTO);
  if (autoFillMatch) {
    const minPx = lenCtx(autoFillMatch[1], availPx, em, ctx) ?? 100;
    const maxRaw = autoFillMatch[2].trim();
    const count = Math.max(
      1,
      Math.floor((availPx + gapPx) / Math.max(1, minPx + gapPx)),
    );
    const isFr = maxRaw.endsWith("fr");
    const frVal = isFr ? parseFloat(maxRaw) || 1 : 1;
    const maxVal = isFr ? 0 : (lenCtx(maxRaw, availPx, em, ctx) ?? minPx);
    return Array.from({ length: count }, () =>
      isFr
        ? { kind: "fr", value: frVal, minPx }
        : { kind: "px", value: maxVal },
    );
  }

  const expanded = trimmed.includes("repeat(")
    ? trimmed.replace(RE_REPEAT_TRACK, (_m, cStr, body) =>
        Array(Math.max(1, Math.min(64, parseInt(cStr, 10) || 1)))
          .fill(body.trim())
          .join(" "),
      )
    : trimmed;

  const tokens = splitBoxTokens(expanded);
  const tracks: GridTrack[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const lower = tokens[i].toLowerCase();
    if (lower.endsWith("fr")) {
      tracks.push({ kind: "fr", value: Math.max(0, parseFloat(lower) || 1) });
    } else if (lower.startsWith("minmax(") && lower.endsWith(")")) {
      const inner = lower.slice(7, -1);
      const comma = inner.indexOf(",");
      if (comma >= 0) {
        const minPx =
          lenCtx(inner.slice(0, comma).trim(), availPx, em, ctx) ?? 0;
        const maxTok = inner.slice(comma + 1).trim();
        if (maxTok.endsWith("fr")) {
          tracks.push({
            kind: "fr",
            value: Math.max(0, parseFloat(maxTok) || 1),
            minPx,
          });
        } else {
          const maxPx = lenCtx(maxTok, availPx, em, ctx);
          tracks.push(
            maxPx !== undefined
              ? { kind: "px", value: Math.max(minPx, maxPx) }
              : { kind: "auto", value: 0, minPx },
          );
        }
      } else tracks.push({ kind: "auto", value: 0 });
    } else if (lower === "auto") {
      tracks.push({ kind: "auto", value: 0 });
    } else {
      const px = lenCtx(lower, availPx, em, ctx);
      tracks.push(
        px !== undefined
          ? { kind: "px", value: Math.max(0, px) }
          : { kind: "auto", value: 0 },
      );
    }
  }
  if (
    isContextFreeLenStr(raw) &&
    trimmed.indexOf("auto-") < 0 &&
    trimmed.indexOf("AUTO-") < 0
  ) {
    if (gridTracksCache.size >= 512) gridTracksCache.clear();
    gridTracksCache.set(raw, tracks);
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
    const startNum = parseInt(s.slice(0, slash).trim(), 10);
    const right = s.slice(slash + 1).trim();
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
    return { start: Number.isFinite(startNum) ? startNum : undefined, span: 1 };
  }
  if (s.startsWith("span")) {
    const sp = parseInt(s.slice(4).trim(), 10);
    return { span: Number.isFinite(sp) && sp > 0 ? sp : 1 };
  }
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? { start: n, span: 1 } : { span: 1 };
}

function defaultControlPadding(tag: string): BoxSides {
  if (tag === "button") return BUTTON_DEFAULT_PAD;
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return INPUT_DEFAULT_PAD;
  }
  return ZERO_BOX_SIDES;
}

function shiftSubtree(node: InternalNode, dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  node.docX += dx;
  node.docY += dy;
  const chList = node.children;
  for (let i = 0; i < chList.length; i++) {
    const ch = chList[i];
    if (ch.flags & F_HIDDEN || ch.position === "fixed") continue;
    shiftSubtree(ch, dx, dy);
  }
}

function applyRareBuildProps(
  ctx: LayoutCtx,
  node: InternalNode,
  style: Record<string, string>,
  parentOpacity: number,
  isDisplayNone: boolean,
): void {
  const fs = node.fontSizePx;
  const bsLow = getStyleProp(style, "boxSizing", "box-sizing")?.toLowerCase();
  if (bsLow === "border-box" || bsLow === "content-box") node.boxSizing = bsLow;

  const rawLh = getStyleProp(style, "lineHeight", "line-height");
  if (rawLh) {
    const lhNum = Number(rawLh);
    if (Number.isFinite(lhNum) && lhNum > 0) node.lineHeightPx = lhNum * fs;
    else {
      const lhLen = lenCtx(rawLh, fs, fs, ctx);
      if (lhLen !== undefined && lhLen >= 0) node.lineHeightPx = lhLen;
    }
  }

  const visLow = trimFast(style.visibility)?.toLowerCase();
  if (visLow === "hidden" || visLow === "collapse") {
    node.flags = (node.flags | F_VIS_HIDDEN) & ~F_VISIBLE;
  } else if (visLow === "visible") {
    node.flags &= ~F_VIS_HIDDEN;
    if (!isDisplayNone) node.flags |= F_VISIBLE;
  }

  const peLow = getStyleProp(
    style,
    "pointerEvents",
    "pointer-events",
  )?.toLowerCase();
  if (peLow === "none") node.flags |= F_PE_NONE;
  else if (peLow === "auto") node.flags &= ~F_PE_NONE;

  const rawOp = trimFast(style.opacity);
  let ownOpacity = 1;
  if (rawOp !== undefined) {
    const op = parseFloat(rawOp);
    if (Number.isFinite(op)) ownOpacity = Math.max(0, Math.min(1, op));
    node.effectiveOpacity = parentOpacity * ownOpacity;
  }

  const rawTi = getStyleProp(style, "textIndent", "text-indent");
  if (rawTi !== undefined) {
    const ti = lenCtx(rawTi, ctx.vw, fs, ctx);
    if (ti !== undefined) node.textIndentPx = ti;
  }

  const rawZ = getStyleProp(style, "zIndex", "z-index");
  let hasExplicitZ = false;
  if (rawZ !== undefined) {
    const zl = rawZ.toLowerCase();
    if (zl !== "auto") {
      const zi = parseInt(zl, 10);
      if (Number.isFinite(zi)) {
        node.zIndexForPaint = zi;
        hasExplicitZ = true;
      }
    }
  }

  const trRaw = trimFast(style.transform);
  let hasTr = false;
  if (trRaw !== undefined) {
    const tr = parseTransformTranslate(trRaw, fs, ctx);
    node.translateX = tr.tx;
    node.translateY = tr.ty;
    hasTr = tr.hasTransform;
  }
  const bfRaw = getStyleProp(style, "backdropFilter", "backdrop-filter");
  const hasBackdrop =
    bfRaw !== undefined && bfRaw !== "none" && bfRaw !== "initial";
  const fRaw = trimFast(style.filter);
  const hasFilter = fRaw !== undefined && fRaw !== "none" && fRaw !== "initial";
  if (hasTr || hasFilter || hasBackdrop) {
    node.flags |= F_TRANSFORM_FILTER | F_CREATES_SC;
    node.stackingContextId = node.uid;
  }
  if (hasBackdrop) node.flags |= F_OCCLUDING;

  const p = node.parent;
  const pFlexOrGrid =
    p !== null &&
    (p.display === "flex" ||
      p.display === "inline-flex" ||
      p.display === "grid" ||
      p.display === "inline-grid");
  if (
    ownOpacity < 1 ||
    (hasExplicitZ && (node.position !== "static" || pFlexOrGrid)) ||
    trimFast(style.isolation)?.toLowerCase() === "isolate"
  ) {
    node.flags |= F_CREATES_SC;
    node.stackingContextId = node.uid;
  }

  const ov = trimFast(style.overflow)?.toLowerCase();
  const ovx = getStyleProp(style, "overflowX", "overflow-x")?.toLowerCase();
  const ovy = getStyleProp(style, "overflowY", "overflow-y")?.toLowerCase();
  if (ov === "hidden" || ov === "clip" || ovx === "hidden" || ovy === "hidden")
    node.flags |= F_OVERFLOW_HIDDEN;
  const clipRaw = trimFast(style.clip);
  if (clipRaw && isClipRectCollapsed(clipRaw))
    node.flags |= F_CLIP_RECT | F_ANC_CLIPPED;
  const clipPathRaw = getStyleProp(style, "clipPath", "clip-path");
  if (clipPathRaw && isClipPathCollapsed(clipPathRaw))
    node.flags |= F_CLIP_PATH | F_ANC_CLIPPED;
}

function buildTree(
  ctx: LayoutCtx,
  src: LayoutTreeNode,
  parent: InternalNode | null,
): InternalNode {
  const pFlags = parent ? parent.flags : 0;
  const parentFontSizePx = parent ? parent.fontSizePx : 16;
  const parentColor = parent ? parent.color : DEFAULT_TEXT_COLOR;
  const parentEffectiveBg = parent ? parent.effectiveBg : DEFAULT_CANVAS_BG;
  const parentOpacity = parent ? parent.effectiveOpacity : 1;

  const rawTag = src.tag;
  const tag = rawTag
    ? rawTag === "div" ||
      rawTag === "p" ||
      rawTag === "button" ||
      rawTag === "span" ||
      rawTag === "a" ||
      rawTag === "li" ||
      rawTag === "input"
      ? rawTag
      : rawTag.toLowerCase()
    : "div";
  const attrs = src.attrs;
  let style = src.style ?? EMPTY_REC;
  let styleMask = 0;
  let hasKeys = false;
  for (const k in style) {
    hasKeys = true;
    const v = style[k];
    if (v) {
      const m = STYLE_MASK_MAP[k];
      if (m !== undefined) styleMask |= m;
    }
  }
  if (!hasKeys && attrs?.style) {
    style = parseInlineStyleString(attrs.style);
    for (const k in style) {
      const v = style[k];
      if (v) {
        const m = STYLE_MASK_MAP[k];
        if (m !== undefined) styleMask |= m;
      }
    }
  }

  const hasHiddenAttr =
    attrs !== undefined &&
    attrs.hidden !== undefined &&
    attrs.hidden !== "false";
  const dispLow =
    styleMask & M_DISPLAY ? trimFast(style.display)?.toLowerCase() : undefined;
  const isDisplayNone =
    (pFlags & F_HIDDEN) !== 0 ||
    hasHiddenAttr ||
    dispLow === "none" ||
    (tag === "input" &&
      attrs !== undefined &&
      (attrs.type ?? "").toLowerCase() === "hidden");
  const display = isDisplayNone ? "none" : dispLow || defaultDisplayForTag(tag);
  const posLow =
    styleMask & M_POS ? trimFast(style.position)?.toLowerCase() : undefined;
  const position =
    posLow === "relative" ||
    posLow === "absolute" ||
    posLow === "fixed" ||
    posLow === "sticky"
      ? posLow
      : "static";

  let fontSizePx = parentFontSizePx;
  if (styleMask & M_FONTSIZE) {
    const fsRaw = getStyleProp(style, "fontSize", "font-size");
    if (fsRaw !== undefined) {
      const pFs = lenCtx(fsRaw, parentFontSizePx, parentFontSizePx, ctx);
      if (pFs !== undefined && pFs >= 0) fontSizePx = pFs;
    }
  }
  if (!parent) ctx.rootFontSizePx = fontSizePx > 0 ? fontSizePx : 16;

  const colorRaw = styleMask & M_COLOR ? trimFast(style.color) : undefined;
  const color = (colorRaw ? parseRgbaColor(colorRaw) : null) ?? parentColor;

  let ownBgColor: RgbaColor | null = null;
  let hasBgImageOrGradient = false;
  let effectiveBg = parentEffectiveBg;
  if (styleMask & M_BG) {
    const bgcRaw = trimFast(style.backgroundColor ?? style["background-color"]);
    if (bgcRaw) ownBgColor = parseRgbaColor(bgcRaw);
    if (
      style.background ||
      style.backgroundImage ||
      style["background-image"]
    ) {
      const bgRaw = trimFast(style.background);
      const bgImgRaw = getStyleProp(
        style,
        "backgroundImage",
        "background-image",
      );
      hasBgImageOrGradient =
        hasBgGradientOrUrl(bgImgRaw) || hasBgGradientOrUrl(bgRaw);
      if (!ownBgColor && bgRaw && bgRaw !== "none" && bgRaw !== "initial") {
        ownBgColor = scanBgShorthandColor(bgRaw);
      }
    }
    if (!isDisplayNone && ownBgColor && ownBgColor.a > 0) {
      effectiveBg =
        ownBgColor.a >= 0.99
          ? ownBgColor
          : compositeOver(ownBgColor, parentEffectiveBg);
    }
  }

  const borderInfo =
    styleMask & M_BORDER
      ? parseBorderInfo(style, styleMask, fontSizePx, ctx)
      : NO_BORDER_INFO;
  let flags = pFlags & (F_VIS_HIDDEN | F_PE_NONE | F_ANC_CLIPPED);
  if (!isDisplayNone && (pFlags & F_VIS_HIDDEN) === 0) flags |= F_VISIBLE;
  if (isDisplayNone) flags |= F_HIDDEN;
  if (parent === null) flags |= F_CREATES_SC;
  if (INTRINSIC_TAGS.has(tag)) flags |= F_INTRINSIC_TAG;

  const rawRole = src.role ?? attrs?.role;
  const role = rawRole ? rawRole.toLowerCase() : "";
  if (
    (ownBgColor !== null && ownBgColor.a > 0) ||
    hasBgImageOrGradient ||
    borderInfo.visible ||
    role === "dialog" ||
    role === "alertdialog" ||
    tag === "dialog" ||
    attrs?.["aria-modal"] === "true" ||
    SOLID_CONTROL_OR_MEDIA_TAGS.has(tag)
  ) {
    flags |= F_OCCLUDING;
  }

  const srcChildren = src.children;
  const hasChildren = srcChildren !== undefined && srcChildren.length > 0;
  const enterOrder = ++ctx.orderCounter;
  const node: InternalNode = {
    uid: src.uid,
    tag,
    source: src,
    style,
    parent,
    offsetParent: null,
    children: hasChildren
      ? new Array<InternalNode>(srcChildren.length)
      : EMPTY_NODES,
    enterOrder,
    exitOrder: enterOrder,
    styleMask,
    flags,
    display,
    position,
    boxSizing:
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      tag === "button"
        ? "border-box"
        : "content-box",
    fontSizePx,
    lineHeightPx: fontSizePx * 1.25,
    textIndentPx: parent ? parent.textIndentPx : 0,
    color,
    effectiveBg,
    effectiveOpacity: parentOpacity,
    zIndexForPaint: 0,
    stackingContextId: parent ? parent.stackingContextId : src.uid,
    translateX: 0,
    translateY: 0,
    padding: ZERO_BOX_SIDES,
    border: borderInfo.sides,
    margin: ZERO_MARGIN_SIDES,
    contentW: 0,
    contentH: 0,
    borderBoxW: 0,
    borderBoxH: 0,
    docX: 0,
    docY: 0,
    vpX: 0,
    vpY: 0,
    paintIndex: -1,
    metrics: undefined,
  };

  if (styleMask & M_RARE)
    applyRareBuildProps(ctx, node, style, parentOpacity, isDisplayNone);

  ctx.allNodes.push(node);

  if (hasChildren) {
    for (let i = 0; i < srcChildren.length; i++) {
      const child = buildTree(ctx, srcChildren[i], node);
      node.children[i] = child;
      if (
        child.flags & F_HIDDEN ||
        child.position === "fixed" ||
        child.position === "absolute"
      ) {
        node.styleMask |= M_SPECIAL_CHILD;
      }
    }
  }
  node.exitOrder = ++ctx.orderCounter;
  return node;
}

function applyIntrinsicTagSize(
  ctx: LayoutCtx,
  node: InternalNode,
  w: number,
  h: number,
  hasExpW: boolean,
  hasExpH: boolean,
  wp: number,
  hp: number,
): void {
  const tag = node.tag;
  if (tag === "input") {
    const t = (node.source.attrs?.type ?? "").toLowerCase();
    if (t === "checkbox" || t === "radio") {
      if (!hasExpW) w = Math.max(0, 16 - wp);
      if (!hasExpH) h = Math.max(0, 16 - hp);
    } else if (t !== "hidden") {
      if (!hasExpW) w = Math.max(w, 180 - wp);
      if (!hasExpH) h = Math.max(h, 32 - hp);
    }
  } else if (tag === "textarea") {
    if (!hasExpW) w = Math.max(w, 240 - wp);
    if (!hasExpH) h = Math.max(h, 80 - hp);
  } else if (tag === "select") {
    if (!hasExpW) w = Math.max(w, 160 - wp);
    if (!hasExpH) h = Math.max(h, 32 - hp);
  } else if (tag === "button") {
    if (!hasExpH) h = Math.max(h, 32 - hp);
    if (!hasExpW && w === 0) w = Math.max(w, 48 - wp);
  } else if (tag === "a") {
    if (!hasExpH && (node.source.text?.trim() || node.children.length > 0)) {
      h = Math.max(h, 32 - hp);
    }
  } else if (tag === "canvas" || tag === "iframe" || tag === "video") {
    if (!hasExpW) w = Math.max(w, 300);
    if (!hasExpH) h = Math.max(h, 150);
  } else if (tag === "img" || tag === "svg") {
    if (!hasExpW && w === 0) w = 24;
    if (!hasExpH && h === 0) h = 24;
  }
  ctx.outW = w;
  ctx.outH = h;
}

function parseLimitLen(
  node: InternalNode,
  c: string,
  k: string,
  pct: number,
  pb: number,
  ctx: LayoutCtx,
): number | undefined {
  const r = getStyleProp(node.style, c, k);
  if (r === undefined) return undefined;
  const v = lenCtx(r, pct, node.fontSizePx, ctx);
  return v === undefined
    ? undefined
    : Math.max(0, node.boxSizing === "border-box" ? v - pb : v);
}

function flushAbsQueue(ctx: LayoutCtx, queue: PositionedPending[]): void {
  for (let i = 0; i < queue.length; i++) {
    const anc = queue[i].container;
    if (anc) {
      layoutOutOfFlowNode(
        ctx,
        queue[i].node,
        anc.docX + anc.border.left,
        anc.docY + anc.border.top,
        Math.max(0, anc.borderBoxW - anc.border.left - anc.border.right),
        Math.max(0, anc.borderBoxH - anc.border.top - anc.border.bottom),
      );
    }
  }
  queue.length = 0;
}

function layoutBlockFlowChildren(
  ctx: LayoutCtx,
  flowChildren: InternalNode[],
  targetContentW: number,
  childAvailH: number,
  contentOriginX: number,
  contentOriginY: number,
  childOffsetParentNode: InternalNode | null,
  childAbsQueue: PositionedPending[],
  widthAutoShrink: boolean,
): void {
  let curX = 0;
  let curY = 0;
  let lineH = 0;
  let maxRight = 0;
  let prevBlockBottomMargin = 0;
  let hasPrevBlock = false;

  for (let i = 0; i < flowChildren.length; i++) {
    const ch = flowChildren[i];
    const cd = ch.display;
    if (
      cd === "inline" ||
      cd === "inline-block" ||
      cd === "inline-flex" ||
      cd === "inline-grid"
    ) {
      hasPrevBlock = false;
      prevBlockBottomMargin = 0;
      layoutNode(
        ctx,
        ch,
        targetContentW,
        childAvailH,
        contentOriginX + curX,
        contentOriginY + curY,
        childOffsetParentNode,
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
      const chMargin =
        ch.styleMask & M_MARGIN
          ? parseBoxSides(ch, targetContentW, ctx, true)
          : ZERO_MARGIN_SIDES;
      if (hasPrevBlock) {
        curY +=
          Math.max(prevBlockBottomMargin, chMargin.top) -
          (prevBlockBottomMargin + chMargin.top);
      }
      layoutNode(
        ctx,
        ch,
        targetContentW,
        childAvailH,
        contentOriginX,
        contentOriginY + curY,
        childOffsetParentNode,
        childAbsQueue,
        widthAutoShrink,
        undefined,
        undefined,
        chMargin,
      );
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
  if (curX > 0 || lineH > 0) curY += lineH;
  ctx.outW = maxRight;
  ctx.outH = curY;
}

function layoutNode(
  ctx: LayoutCtx,
  node: InternalNode,
  availW: number,
  availH: number,
  originDocX: number,
  originDocY: number,
  offsetParentNode: InternalNode | null,
  posAncAbsQueue: PositionedPending[],
  shrinkToFit: boolean,
  forcedBorderBoxW?: number,
  forcedBorderBoxH?: number,
  preMargin?: MarginSides,
): void {
  if (node.flags & F_HIDDEN) {
    node.docX = originDocX;
    node.docY = originDocY;
    node.contentW = node.contentH = node.borderBoxW = node.borderBoxH = 0;
    return;
  }

  const mask = node.styleMask;
  const fs = node.fontSizePx;

  const padding =
    mask & M_PADDING
      ? parseBoxSides(node, availW, ctx, false)
      : node.flags & F_INTRINSIC_TAG
        ? defaultControlPadding(node.tag)
        : ZERO_BOX_SIDES;
  const margin =
    preMargin ??
    (mask & M_MARGIN
      ? parseBoxSides(node, availW, ctx, true)
      : ZERO_MARGIN_SIDES);
  node.padding = padding;
  node.margin = margin;

  const pbX =
    padding.left + padding.right + node.border.left + node.border.right;
  const pbY =
    padding.top + padding.bottom + node.border.top + node.border.bottom;
  const isBorderBox = node.boxSizing === "border-box";

  let explicitContentW: number | undefined;
  if (forcedBorderBoxW !== undefined) {
    explicitContentW = Math.max(0, forcedBorderBoxW - pbX);
  } else if (mask & M_WIDTH) {
    const rawW = lenCtx(node.style.width, availW, fs, ctx);
    if (rawW !== undefined) {
      explicitContentW = Math.max(0, isBorderBox ? rawW - pbX : rawW);
    }
  }

  let explicitContentH: number | undefined;
  if (forcedBorderBoxH !== undefined) {
    explicitContentH = Math.max(0, forcedBorderBoxH - pbY);
  } else if (mask & M_HEIGHT) {
    const rawH = lenCtx(node.style.height, availH, fs, ctx);
    if (rawH !== undefined) {
      explicitContentH = Math.max(0, isBorderBox ? rawH - pbY : rawH);
    }
  }

  let minW: number | undefined;
  let maxW: number | undefined;
  let minH: number | undefined;
  let maxH: number | undefined;
  if (mask & M_MINMAX) {
    minW = parseLimitLen(node, "minWidth", "min-width", availW, pbX, ctx);
    maxW = parseLimitLen(node, "maxWidth", "max-width", availW, pbX, ctx);
    minH = parseLimitLen(node, "minHeight", "min-height", availH, pbY, ctx);
    maxH = parseLimitLen(node, "maxHeight", "max-height", availH, pbY, ctx);
  }

  if (
    node.flags & F_INTRINSIC_TAG &&
    (node.tag === "img" ||
      node.tag === "svg" ||
      node.tag === "canvas" ||
      node.tag === "video" ||
      node.tag === "iframe")
  ) {
    const attrs = node.source.attrs;
    if (explicitContentW === undefined && attrs?.width) {
      const attrW = parseFloat(attrs.width);
      if (Number.isFinite(attrW) && attrW >= 0) explicitContentW = attrW;
    }
    if (explicitContentH === undefined && attrs?.height) {
      const attrH = parseFloat(attrs.height);
      if (Number.isFinite(attrH) && attrH >= 0) explicitContentH = attrH;
    }
  }

  const disp = node.display;
  const isBlockLike =
    disp === "block" ||
    disp === "flex" ||
    disp === "grid" ||
    disp === "list-item" ||
    disp === "table";

  let targetContentW: number;
  let widthAutoShrink = false;
  if (explicitContentW !== undefined) {
    targetContentW = clamp(explicitContentW, minW, maxW);
  } else if (isBlockLike && !shrinkToFit) {
    targetContentW = clamp(
      Math.max(0, availW - margin.left - margin.right - pbX),
      minW,
      maxW,
    );
  } else {
    widthAutoShrink = true;
    const maxAvail = Math.max(0, availW - margin.left - margin.right - pbX);
    targetContentW = maxW !== undefined ? Math.min(maxAvail, maxW) : maxAvail;
  }

  const targetContentH =
    explicitContentH !== undefined
      ? clamp(explicitContentH, minH, maxH)
      : undefined;

  const docX = originDocX + margin.left;
  const docY = originDocY + margin.top;
  node.docX = docX;
  node.docY = docY;

  const contentOriginX = docX + node.border.left + padding.left;
  const contentOriginY = docY + node.border.top + padding.top;

  const numChildren = node.children.length;
  const establishesContainingBlock =
    node.parent === null ||
    node.position !== "static" ||
    (node.flags & F_TRANSFORM_FILTER) !== 0;
  const childAbsQueue: PositionedPending[] =
    numChildren > 0 && establishesContainingBlock ? [] : posAncAbsQueue;
  const childOffsetParentNode =
    node.position !== "static" || node.parent === null
      ? node
      : offsetParentNode;

  let measuredW = 0;
  let measuredH = 0;

  let flowChildren: InternalNode[];
  if (numChildren === 0) {
    flowChildren = EMPTY_NODES;
  } else if ((mask & M_SPECIAL_CHILD) === 0) {
    flowChildren = node.children;
  } else {
    flowChildren = [];
    for (let i = 0; i < numChildren; i++) {
      const ch = node.children[i];
      if (ch.flags & F_HIDDEN) {
        layoutNode(
          ctx,
          ch,
          targetContentW,
          targetContentH ?? availH,
          contentOriginX,
          contentOriginY,
          childOffsetParentNode,
          childAbsQueue,
          false,
        );
      } else if (ch.position === "fixed") {
        ctx.fixedPending.push(ch);
      } else if (ch.position === "absolute") {
        childAbsQueue.push({ node: ch, container: node });
      } else {
        flowChildren.push(ch);
      }
    }
  }

  if (disp === "flex" || disp === "inline-flex") {
    layoutFlexContainer(
      ctx,
      node,
      flowChildren,
      targetContentW,
      targetContentH,
      availH,
      contentOriginX,
      contentOriginY,
      childOffsetParentNode,
      childAbsQueue,
    );
    measuredW = ctx.outW;
    measuredH = ctx.outH;
  } else if (disp === "grid" || disp === "inline-grid") {
    layoutGridContainer(
      ctx,
      node,
      flowChildren,
      targetContentW,
      targetContentH,
      availH,
      contentOriginX,
      contentOriginY,
      childOffsetParentNode,
      childAbsQueue,
    );
    measuredW = ctx.outW;
    measuredH = ctx.outH;
  } else {
    if (flowChildren.length > 0) {
      layoutBlockFlowChildren(
        ctx,
        flowChildren,
        targetContentW,
        targetContentH ?? availH,
        contentOriginX,
        contentOriginY,
        childOffsetParentNode,
        childAbsQueue,
        widthAutoShrink,
      );
      measuredW = ctx.outW;
      measuredH = ctx.outH;
    }

    const ownText = node.source.text;
    if (ownText && ownText.length > 0) {
      const tm = estimateTextMetrics(
        ownText,
        fs,
        targetContentW > 0 ? targetContentW : undefined,
      );
      if (tm.width > 0 || tm.lineCount > 1) {
        if (tm.width > measuredW) measuredW = tm.width;
        measuredH +=
          node.lineHeightPx > 0 && tm.lineCount > 0
            ? Math.ceil(tm.lineCount * node.lineHeightPx)
            : tm.height;
      }
    }
  }

  const hasExpW = explicitContentW !== undefined;
  const hasExpH = targetContentH !== undefined;
  if (node.flags & F_INTRINSIC_TAG) {
    applyIntrinsicTagSize(
      ctx,
      node,
      measuredW,
      measuredH,
      hasExpW,
      hasExpH,
      pbX,
      pbY,
    );
    measuredW = ctx.outW;
    measuredH = ctx.outH;
  }

  const finalContentW =
    hasExpW || !widthAutoShrink ? targetContentW : clamp(measuredW, minW, maxW);
  const finalContentH = hasExpH ? targetContentH : clamp(measuredH, minH, maxH);

  node.contentW = finalContentW;
  node.contentH = finalContentH;
  node.borderBoxW = finalContentW + pbX;
  node.borderBoxH = finalContentH + pbY;

  if (establishesContainingBlock && childAbsQueue.length > 0) {
    flushAbsQueue(ctx, childAbsQueue);
  }

  let relDx = node.translateX;
  let relDy = node.translateY;
  if (
    (node.position === "relative" || node.position === "sticky") &&
    mask & M_POS_OFF
  ) {
    const st = node.style;
    const topOff = st.top ? lenCtx(st.top, availH, fs, ctx) : undefined;
    const bottomOff = st.bottom
      ? lenCtx(st.bottom, availH, fs, ctx)
      : undefined;
    const leftOff = st.left ? lenCtx(st.left, availW, fs, ctx) : undefined;
    const rightOff = st.right ? lenCtx(st.right, availW, fs, ctx) : undefined;
    if (leftOff !== undefined) relDx += leftOff;
    else if (rightOff !== undefined) relDx -= rightOff;
    if (topOff !== undefined) relDy += topOff;
    else if (bottomOff !== undefined) relDy -= bottomOff;
    if (node.position === "sticky" && topOff !== undefined) {
      const curVpY = node.docY + relDy - ctx.scrollY;
      if (curVpY < topOff) relDy += topOff - curVpY;
    }
  }

  if (relDx !== 0 || relDy !== 0) shiftSubtree(node, relDx, relDy);
  node.offsetParent = node.parent === null ? null : offsetParentNode;
}

function layoutFlexLine(
  ctx: LayoutCtx,
  start: number,
  count: number,
  isRow: boolean,
  isReverse: boolean,
  singleLine: boolean,
  contentW: number,
  explicitContentH: number | undefined,
  availH: number,
  originX: number,
  originY: number,
  crossCursor: number,
  mainGap: number,
  containerMainSize: number | undefined,
  justify: string,
  alignItems: string,
  offsetParentNode: InternalNode | null,
  absQueue: PositionedPending[],
): void {
  const gapsTotal = Math.max(0, count - 1) * mainGap;
  let sumBase = 0;
  for (let i = start; i < start + count; i++) sumBase += fBase[i];
  const freeSpace =
    containerMainSize !== undefined
      ? containerMainSize - sumBase - gapsTotal
      : 0;

  if (freeSpace > 0) {
    let totalGrow = 0;
    for (let i = start; i < start + count; i++) totalGrow += fGrow[i];
    if (totalGrow > 0) {
      for (let i = start; i < start + count; i++) {
        fResMain[i] = fBase[i] + (freeSpace * fGrow[i]) / totalGrow;
      }
    }
  } else if (freeSpace < 0) {
    let totalWeightedShrink = 0;
    for (let i = start; i < start + count; i++) {
      totalWeightedShrink += fShrink[i] * fBase[i];
    }
    if (totalWeightedShrink > 0) {
      for (let i = start; i < start + count; i++) {
        fResMain[i] = Math.max(
          0,
          fBase[i] -
            (-freeSpace * (fShrink[i] * fBase[i])) / totalWeightedShrink,
        );
      }
    }
  }

  let lineCross = 0;
  for (let i = start; i < start + count; i++) {
    const ch = fNode[i];
    const marginMain = isRow
      ? ch.margin.left + ch.margin.right
      : ch.margin.top + ch.margin.bottom;
    const targetBorderMain = Math.max(0, fResMain[i] - marginMain);
    if (
      Math.abs(targetBorderMain - (isRow ? ch.borderBoxW : ch.borderBoxH)) > 0.5
    ) {
      layoutNode(
        ctx,
        ch,
        isRow ? targetBorderMain : contentW,
        isRow ? (explicitContentH ?? availH) : targetBorderMain,
        originX,
        originY,
        offsetParentNode,
        absQueue,
        false,
        isRow ? targetBorderMain : undefined,
        !isRow ? targetBorderMain : undefined,
        ch.margin,
      );
    }
    const curCross = isRow
      ? ch.borderBoxH + ch.margin.top + ch.margin.bottom
      : ch.borderBoxW + ch.margin.left + ch.margin.right;
    fCross[i] = curCross;
    if (curCross > lineCross) lineCross = curCross;
  }

  if (singleLine && !isRow && contentW > 0) {
    lineCross = Math.max(lineCross, contentW);
  } else if (
    singleLine &&
    isRow &&
    explicitContentH !== undefined &&
    explicitContentH > lineCross
  ) {
    lineCross = explicitContentH;
  }

  for (let i = start; i < start + count; i++) {
    const effAlign = fAlign[i] === "auto" ? alignItems : fAlign[i];
    if (effAlign === "stretch" && fExpCross[i] === 0) {
      const ch = fNode[i];
      const marginCross = isRow
        ? ch.margin.top + ch.margin.bottom
        : ch.margin.left + ch.margin.right;
      const marginMain = isRow
        ? ch.margin.left + ch.margin.right
        : ch.margin.top + ch.margin.bottom;
      const targetCross = Math.max(0, lineCross - marginCross);
      const targetMain = Math.max(0, fResMain[i] - marginMain);
      if (
        Math.abs(targetCross - (isRow ? ch.borderBoxH : ch.borderBoxW)) > 0.5
      ) {
        layoutNode(
          ctx,
          ch,
          isRow ? targetMain : targetCross,
          isRow ? targetCross : targetMain,
          originX,
          originY,
          offsetParentNode,
          absQueue,
          false,
          isRow ? targetMain : targetCross,
          isRow ? targetCross : targetMain,
          ch.margin,
        );
      }
      fResCross[i] = lineCross;
    } else {
      fResCross[i] = fCross[i];
    }
  }

  let usedMain = 0;
  for (let i = start; i < start + count; i++) usedMain += fResMain[i];
  const remSpace =
    containerMainSize !== undefined
      ? Math.max(0, containerMainSize - usedMain - gapsTotal)
      : 0;

  let mainStart = 0;
  let extraGap = mainGap;
  if (justify === "flex-end" || justify === "end") mainStart = remSpace;
  else if (justify === "center") mainStart = remSpace / 2;
  else if (justify === "space-between" && count > 1) {
    extraGap = mainGap + remSpace / (count - 1);
  } else if (justify === "space-around" && count > 0) {
    const pad = remSpace / count;
    mainStart = pad / 2;
    extraGap = mainGap + pad;
  } else if (justify === "space-evenly" && count > 0) {
    const pad = remSpace / (count + 1);
    mainStart = pad;
    extraGap = mainGap + pad;
  }

  let mainCursor = mainStart;
  for (let step = 0; step < count; step++) {
    const idx = isReverse ? start + count - 1 - step : start + step;
    const ch = fNode[idx];
    const effAlign = fAlign[idx] === "auto" ? alignItems : fAlign[idx];
    let crossOffset = 0;
    if (effAlign === "center") crossOffset = (lineCross - fResCross[idx]) / 2;
    else if (effAlign === "flex-end" || effAlign === "end") {
      crossOffset = lineCross - fResCross[idx];
    }

    const dx =
      (isRow ? originX + mainCursor : originX + crossCursor + crossOffset) -
      (ch.docX - ch.margin.left);
    const dy =
      (isRow ? originY + crossCursor + crossOffset : originY + mainCursor) -
      (ch.docY - ch.margin.top);
    if (dx !== 0 || dy !== 0) shiftSubtree(ch, dx, dy);

    mainCursor += fResMain[idx] + (step < count - 1 ? extraGap : 0);
  }

  ctx.outW = mainCursor;
  ctx.outH = lineCross;
}

function layoutFlexContainer(
  ctx: LayoutCtx,
  container: InternalNode,
  items: InternalNode[],
  contentW: number,
  explicitContentH: number | undefined,
  availH: number,
  originX: number,
  originY: number,
  offsetParentNode: InternalNode | null,
  absQueue: PositionedPending[],
): void {
  const n = items.length;
  if (n === 0) {
    ctx.outW = 0;
    ctx.outH = explicitContentH ?? 0;
    return;
  }

  const st = container.style;
  const dir =
    getStyleProp(st, "flexDirection", "flex-direction")?.toLowerCase() ?? "row";
  const isRow = dir === "row" || dir === "row-reverse";
  const isReverse = dir === "row-reverse" || dir === "column-reverse";
  const wrapRaw =
    getStyleProp(st, "flexWrap", "flex-wrap")?.toLowerCase() ?? "nowrap";
  const isWrap = wrapRaw === "wrap" || wrapRaw === "wrap-reverse";
  const justify =
    getStyleProp(st, "justifyContent", "justify-content")?.toLowerCase() ??
    "flex-start";
  const alignItems =
    getStyleProp(st, "alignItems", "align-items")?.toLowerCase() ?? "stretch";

  parseContainerGaps(
    ctx,
    st,
    isRow ? contentW : (explicitContentH ?? availH),
    explicitContentH ?? availH,
    contentW,
    container.fontSizePx,
  );
  const mainGap = isRow ? ctx.gapCol : ctx.gapRow;
  const crossGap = isRow ? ctx.gapRow : ctx.gapCol;
  const containerMainSize = isRow ? contentW : explicitContentH;

  const base = ctx.flexTop;
  ctx.flexTop = base + n;
  ensureFlexBuffers(ctx.flexTop);

  for (let i = 0; i < n; i++) {
    const slot = base + i;
    const ch = items[i];
    let grow = 0;
    let shrink = 1;
    let basisLen: number | undefined;
    let alignSelf = "auto";

    if (ch.styleMask & M_FLEX_ITEM) {
      const cst = ch.style;
      const flexShorthand = getStyleProp(cst, "flex");
      let basisStr = getStyleProp(cst, "flexBasis", "flex-basis");
      if (flexShorthand) {
        const lower = flexShorthand.toLowerCase();
        if (lower === "none") grow = shrink = 0;
        else if (lower === "auto") grow = shrink = 1;
        else {
          const toks = splitBoxTokens(lower);
          const g = toks.length >= 1 ? Number(toks[0]) : NaN;
          if (Number.isFinite(g)) {
            grow = g;
            if (toks.length === 1) basisStr = basisStr ?? "0px";
          }
          const s = toks.length >= 2 ? Number(toks[1]) : NaN;
          if (Number.isFinite(s)) shrink = s;
          if (toks.length >= 3) basisStr = toks[2];
        }
      }
      const fgRaw = getStyleProp(cst, "flexGrow", "flex-grow");
      if (fgRaw !== undefined) {
        const g = parseFloat(fgRaw);
        if (Number.isFinite(g)) grow = Math.max(0, g);
      }
      const fsRaw = getStyleProp(cst, "flexShrink", "flex-shrink");
      if (fsRaw !== undefined) {
        const s = parseFloat(fsRaw);
        if (Number.isFinite(s)) shrink = Math.max(0, s);
      }
      if (basisStr && basisStr !== "auto") {
        basisLen = lenCtx(
          basisStr,
          containerMainSize ?? availH,
          ch.fontSizePx,
          ctx,
        );
      }
      alignSelf =
        getStyleProp(cst, "alignSelf", "align-self")?.toLowerCase() ?? "auto";
    }

    layoutNode(
      ctx,
      ch,
      contentW,
      explicitContentH ?? availH,
      originX,
      originY,
      offsetParentNode,
      absQueue,
      isRow || basisLen !== undefined,
      isRow ? basisLen : undefined,
      !isRow ? basisLen : undefined,
    );

    const baseMain = isRow
      ? (basisLen ?? ch.borderBoxW) + ch.margin.left + ch.margin.right
      : (basisLen ?? ch.borderBoxH) + ch.margin.top + ch.margin.bottom;

    const explicitCrossStr = isRow
      ? ch.styleMask & M_HEIGHT
        ? getStyleProp(ch.style, "height")
        : undefined
      : ch.styleMask & M_WIDTH
        ? getStyleProp(ch.style, "width")
        : undefined;
    const crossSize = isRow
      ? ch.borderBoxH + ch.margin.top + ch.margin.bottom
      : ch.borderBoxW + ch.margin.left + ch.margin.right;

    fNode[slot] = ch;
    fGrow[slot] = grow;
    fShrink[slot] = shrink;
    fBase[slot] = baseMain;
    fResMain[slot] = baseMain;
    fCross[slot] = crossSize;
    fResCross[slot] = crossSize;
    fExpCross[slot] =
      explicitCrossStr !== undefined && explicitCrossStr !== "auto" ? 1 : 0;
    fAlign[slot] = alignSelf;
  }

  const lineBounds: number[] = [];
  if (!isWrap || containerMainSize === undefined || containerMainSize <= 0) {
    lineBounds.push(base, n);
  } else {
    let lineStart = base;
    let accMain = 0;
    for (let i = 0; i < n; i++) {
      const slot = base + i;
      const bMain = fBase[slot];
      const needed = slot > lineStart ? mainGap + bMain : bMain;
      if (slot > lineStart && accMain + needed > containerMainSize) {
        lineBounds.push(lineStart, slot - lineStart);
        lineStart = slot;
        accMain = bMain;
      } else accMain += needed;
    }
    lineBounds.push(lineStart, base + n - lineStart);
    if (wrapRaw === "wrap-reverse") {
      for (let l = 0, r = lineBounds.length - 2; l < r; l += 2, r -= 2) {
        const s0 = lineBounds[l],
          c0 = lineBounds[l + 1];
        lineBounds[l] = lineBounds[r];
        lineBounds[l + 1] = lineBounds[r + 1];
        lineBounds[r] = s0;
        lineBounds[r + 1] = c0;
      }
    }
  }

  const lineCount = lineBounds.length >> 1;
  const singleLine = lineCount === 1;
  let crossCursor = 0;
  let maxMainUsed = 0;
  for (let l = 0; l < lineCount; l++) {
    layoutFlexLine(
      ctx,
      lineBounds[l * 2],
      lineBounds[l * 2 + 1],
      isRow,
      isReverse,
      singleLine,
      contentW,
      explicitContentH,
      availH,
      originX,
      originY,
      crossCursor,
      mainGap,
      containerMainSize,
      justify,
      alignItems,
      offsetParentNode,
      absQueue,
    );
    if (ctx.outW > maxMainUsed) maxMainUsed = ctx.outW;
    crossCursor += ctx.outH + (l < lineCount - 1 ? crossGap : 0);
  }

  ctx.flexTop = base;
  ctx.outW = isRow ? maxMainUsed : crossCursor;
  ctx.outH = isRow ? crossCursor : maxMainUsed;
}

function gridCellsFit(
  occupied: Set<number>,
  row: number,
  col: number,
  rowSpan: number,
  colSpan: number,
): boolean {
  for (let dr = 0; dr < rowSpan; dr++) {
    const rowBase = (row + dr) * 1024 + col;
    for (let dc = 0; dc < colSpan; dc++) {
      if (occupied.has(rowBase + dc)) return false;
    }
  }
  return true;
}

function placeExplicitGridItems(
  items: InternalNode[],
  numCols: number,
  pCol: Int32Array,
  pColSpan: Int32Array,
  pRow: Int32Array,
  pRowSpan: Int32Array,
): number {
  const occupied = new Set<number>();
  // All rows below a recorded hint are occupied in that column.
  // Occupancy only grows, but explicit-row items can move cursorRow back.
  const firstFreeRow: number[] = [];
  let cursorRow = 0;
  let cursorCol = 0;
  let maxRowCount = 0;

  for (let i = 0; i < items.length; i++) {
    const ch = items[i];
    let colSpan = 1;
    let rowSpan = 1;
    let placedCol = -1;
    let placedRow = -1;

    if (ch.styleMask & M_GRID_ITEM) {
      const colP = parseGridPlacement(
        ch.style.gridColumn ?? ch.style["grid-column"],
      );
      const rowP = parseGridPlacement(ch.style.gridRow ?? ch.style["grid-row"]);
      colSpan = Math.min(numCols, Math.max(1, colP.span));
      rowSpan = Math.max(1, rowP.span);
      if (colP.start !== undefined) placedCol = Math.max(0, colP.start - 1);
      if (rowP.start !== undefined) placedRow = Math.max(0, rowP.start - 1);
    }
    if (placedCol >= 0) {
      placedCol = Math.min(numCols - colSpan, placedCol);
      if (placedRow < 0) {
        if (rowSpan === 1 && colSpan === 1 && numCols <= 1024) {
          const hint = firstFreeRow[placedCol] ?? 0;
          let r = Math.max(cursorRow, hint);
          while (occupied.has(r * 1024 + placedCol)) r++;
          // The placement below fills r. Do not certify unvisited rows if
          // the cursor started beyond the known occupied prefix.
          if (cursorRow <= hint) firstFreeRow[placedCol] = r + 1;
          placedRow = r;
        } else {
          let r = cursorRow;
          while (!gridCellsFit(occupied, r, placedCol, rowSpan, colSpan)) r++;
          placedRow = r;
        }
      }
    } else {
      let r = placedRow >= 0 ? placedRow : cursorRow;
      let c = placedRow >= 0 ? 0 : cursorCol;
      for (;;) {
        if (c + colSpan > numCols) {
          r++;
          c = 0;
          continue;
        }
        if (gridCellsFit(occupied, r, c, rowSpan, colSpan)) {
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
      for (let dc = 0; dc < colSpan; dc++) occupied.add(rowBase + dc);
    }
    if (placedRow + rowSpan > maxRowCount) maxRowCount = placedRow + rowSpan;
    pCol[i] = placedCol;
    pColSpan[i] = colSpan;
    pRow[i] = placedRow;
    pRowSpan[i] = rowSpan;
  }

  return maxRowCount;
}

function layoutGridContainer(
  ctx: LayoutCtx,
  container: InternalNode,
  items: InternalNode[],
  contentW: number,
  explicitContentH: number | undefined,
  availH: number,
  originX: number,
  originY: number,
  offsetParentNode: InternalNode | null,
  absQueue: PositionedPending[],
): void {
  parseContainerGaps(
    ctx,
    container.style,
    explicitContentH ?? availH,
    explicitContentH ?? availH,
    contentW,
    container.fontSizePx,
  );
  const { gapRow: rowGap, gapCol: colGap } = ctx;

  let colTracks = parseGridTracks(
    getStyleProp(
      container.style,
      "gridTemplateColumns",
      "grid-template-columns",
    ),
    contentW,
    colGap,
    container.fontSizePx,
    ctx,
  );
  if (colTracks.length === 0) colTracks = DEFAULT_GRID_COLS;
  const numCols = colTracks.length;

  const n = items.length;
  if (n === 0) {
    ctx.outW = contentW;
    ctx.outH = explicitContentH ?? 0;
    return;
  }

  let hasExplicitPlacement = false;
  for (let i = 0; i < n; i++) {
    if (items[i].styleMask & M_GRID_ITEM) {
      hasExplicitPlacement = true;
      break;
    }
  }

  const maxRowEst = hasExplicitPlacement
    ? Math.max(n, 16)
    : Math.ceil(n / numCols);
  const scratch = acquireGridScratch(numCols, maxRowEst, n);
  try {
    const {
      colW: colWidths,
      colOff: colOffsets,
      pCol,
      pColSpan,
      pRow,
      pRowSpan,
    } = scratch;
    const totalColGap = Math.max(0, numCols - 1) * colGap;
    let fixedColWidth = 0;
    let totalFr = 0;
    for (let c = 0; c < numCols; c++) {
      const tr = colTracks[c];
      if (tr.kind === "px") fixedColWidth += tr.value;
      else if (tr.kind === "fr") totalFr += tr.value;
    }
    const remainingColW = Math.max(0, contentW - fixedColWidth - totalColGap);
    let cx = 0;
    let totalW = totalColGap;
    for (let c = 0; c < numCols; c++) {
      const tr = colTracks[c];
      let w: number;
      if (tr.kind === "px") w = tr.value;
      else if (tr.kind === "fr") {
        const rawW = totalFr > 0 ? (remainingColW * tr.value) / totalFr : 0;
        w = tr.minPx !== undefined ? Math.max(tr.minPx, rawW) : rawW;
      } else {
        w = Math.max(tr.minPx ?? 0, totalFr === 0 ? remainingColW : 0);
      }
      colWidths[c] = w;
      colOffsets[c] = cx;
      cx += w + colGap;
      totalW += w;
    }

    let maxRowCount: number;
    if (!hasExplicitPlacement) {
      for (let i = 0; i < n; i++) {
        pCol[i] = i % numCols;
        pRow[i] = (i / numCols) | 0;
        pColSpan[i] = 1;
        pRowSpan[i] = 1;
      }
      maxRowCount = Math.ceil(n / numCols);
    } else {
      maxRowCount = placeExplicitGridItems(
        items,
        numCols,
        pCol,
        pColSpan,
        pRow,
        pRowSpan,
      );
      if (scratch.rowH.length < maxRowCount) {
        const cap = Math.max(64, maxRowCount + (maxRowCount >> 1));
        scratch.rowH = new Float64Array(cap);
        scratch.rowOff = new Float64Array(cap);
      }
    }

    const rowTracks = parseGridTracks(
      getStyleProp(container.style, "gridTemplateRows", "grid-template-rows"),
      explicitContentH ?? availH,
      rowGap,
      container.fontSizePx,
      ctx,
    );
    const rowHeights = scratch.rowH;
    const rowOffsets = scratch.rowOff;
    rowHeights.fill(0, 0, maxRowCount);
    for (let r = 0; r < maxRowCount; r++) {
      if (r < rowTracks.length && rowTracks[r].kind === "px") {
        rowHeights[r] = rowTracks[r].value;
      }
    }

    for (let i = 0; i < n; i++) {
      const col = pCol[i];
      const colSpan = pColSpan[i];
      const row = pRow[i];
      const rowSpan = pRowSpan[i];
      let spanW = (colSpan - 1) * colGap;
      for (let dc = 0; dc < colSpan; dc++) spanW += colWidths[col + dc];

      const ch = items[i];
      const chMargin =
        ch.styleMask & M_MARGIN
          ? parseBoxSides(ch, spanW, ctx, true)
          : ZERO_MARGIN_SIDES;
      const cellAvailW = Math.max(0, spanW - chMargin.left - chMargin.right);
      const explicitRowH =
        rowSpan === 1 && row < rowTracks.length && rowTracks[row].kind === "px"
          ? rowTracks[row].value
          : undefined;
      layoutNode(
        ctx,
        ch,
        spanW,
        explicitRowH ?? explicitContentH ?? availH,
        originX + colOffsets[col],
        originY,
        offsetParentNode,
        absQueue,
        false,
        ch.styleMask & M_WIDTH && getStyleProp(ch.style, "width")
          ? undefined
          : cellAvailW,
        undefined,
        chMargin,
      );
      const outerH = ch.borderBoxH + ch.margin.top + ch.margin.bottom;
      if (rowSpan === 1 && outerH > rowHeights[row]) rowHeights[row] = outerH;
    }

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
          if (tr && tr.kind === "fr")
            rowHeights[r] = Math.max(
              rowHeights[r],
              (remH * tr.value) / totalRowFr,
            );
        }
      }
    }

    let ry = 0;
    for (let r = 0; r < maxRowCount; r++) {
      rowOffsets[r] = ry;
      ry += rowHeights[r] + (r < maxRowCount - 1 ? rowGap : 0);
    }
    for (let i = 0; i < n; i++) {
      const ch = items[i];
      const dx = originX + colOffsets[pCol[i]] - (ch.docX - ch.margin.left);
      const dy = originY + rowOffsets[pRow[i]] - (ch.docY - ch.margin.top);
      if (dx !== 0 || dy !== 0) shiftSubtree(ch, dx, dy);
    }
    ctx.outW = totalW;
    ctx.outH = ry;
  } finally {
    gridScratchPool.push(scratch);
  }
}

function layoutOutOfFlowNode(
  ctx: LayoutCtx,
  node: InternalNode,
  cbX: number,
  cbY: number,
  cbW: number,
  cbH: number,
): void {
  const fs = node.fontSizePx;
  const margin =
    node.styleMask & M_MARGIN
      ? parseBoxSides(node, cbW, ctx, true)
      : ZERO_MARGIN_SIDES;
  let effTop: number | undefined;
  let effRight: number | undefined;
  let effBottom: number | undefined;
  let effLeft: number | undefined;

  if (node.styleMask & M_POS_OFF) {
    const st = node.style;
    effTop = st.top ? lenCtx(st.top, cbH, fs, ctx) : undefined;
    effRight = st.right ? lenCtx(st.right, cbW, fs, ctx) : undefined;
    effBottom = st.bottom ? lenCtx(st.bottom, cbH, fs, ctx) : undefined;
    effLeft = st.left ? lenCtx(st.left, cbW, fs, ctx) : undefined;
    if (st.inset) {
      const toks = splitBoxTokens(st.inset);
      const v0 = lenCtx(toks[0], cbH, fs, ctx);
      const v1 = toks.length > 1 ? lenCtx(toks[1], cbW, fs, ctx) : v0;
      effTop = effTop ?? v0;
      effRight = effRight ?? v1;
      effBottom =
        effBottom ?? (toks.length > 2 ? lenCtx(toks[2], cbH, fs, ctx) : v0);
      effLeft =
        effLeft ?? (toks.length > 3 ? lenCtx(toks[3], cbW, fs, ctx) : v1);
    }
  }

  const rawW =
    node.styleMask & M_WIDTH
      ? lenCtx(node.style.width, cbW, fs, ctx)
      : undefined;
  const rawH =
    node.styleMask & M_HEIGHT
      ? lenCtx(node.style.height, cbH, fs, ctx)
      : undefined;
  const forcedW =
    rawW === undefined && effLeft !== undefined && effRight !== undefined
      ? Math.max(0, cbW - effLeft - effRight - margin.left - margin.right)
      : undefined;
  const forcedH =
    rawH === undefined && effTop !== undefined && effBottom !== undefined
      ? Math.max(0, cbH - effTop - effBottom - margin.top - margin.bottom)
      : undefined;

  let op: InternalNode | null = node.parent;
  while (op && op.parent !== null && op.position === "static") op = op.parent;

  layoutNode(
    ctx,
    node,
    cbW,
    cbH,
    cbX,
    cbY,
    op,
    [],
    rawW === undefined && forcedW === undefined,
    forcedW,
    forcedH,
    margin,
  );

  let finalDocX = cbX + margin.left;
  if (effLeft !== undefined) finalDocX += effLeft;
  else if (effRight !== undefined)
    finalDocX = cbX + cbW - effRight - margin.right - node.borderBoxW;

  let finalDocY = cbY + margin.top;
  if (effTop !== undefined) finalDocY += effTop;
  else if (effBottom !== undefined)
    finalDocY = cbY + cbH - effBottom - margin.bottom - node.borderBoxH;

  shiftSubtree(
    node,
    finalDocX + node.translateX - node.docX,
    finalDocY + node.translateY - node.docY,
  );
  node.offsetParent = op;
}

function gatherStackingChildren(
  parent: InternalNode,
  flowNormal: InternalNode[],
  posAutoOrZero: InternalNode[],
  negContexts: InternalNode[],
  posContexts: InternalNode[],
): void {
  const chList = parent.children;
  for (let i = 0; i < chList.length; i++) {
    const ch = chList[i];
    if (ch.flags & F_HIDDEN) continue;
    if (ch.flags & F_CREATES_SC) {
      if (ch.zIndexForPaint < 0) negContexts.push(ch);
      else if (ch.zIndexForPaint === 0) posAutoOrZero.push(ch);
      else posContexts.push(ch);
    } else {
      (ch.position !== "static" ? posAutoOrZero : flowNormal).push(ch);
      if (ch.children.length > 0) {
        gatherStackingChildren(
          ch,
          flowNormal,
          posAutoOrZero,
          negContexts,
          posContexts,
        );
      }
    }
  }
}

function collectPaintOrder(
  scRoot: InternalNode,
  paintOrder: InternalNode[],
): void {
  if (scRoot.children.length === 0) return;
  const flowNormal: InternalNode[] = [];
  const posAutoOrZero: InternalNode[] = [];
  const negContexts: InternalNode[] = [];
  const posContexts: InternalNode[] = [];
  gatherStackingChildren(
    scRoot,
    flowNormal,
    posAutoOrZero,
    negContexts,
    posContexts,
  );

  if (negContexts.length > 1)
    negContexts.sort((a, b) => a.zIndexForPaint - b.zIndexForPaint);
  for (let i = 0; i < negContexts.length; i++) {
    paintOrder.push(negContexts[i]);
    collectPaintOrder(negContexts[i], paintOrder);
  }
  for (let i = 0; i < flowNormal.length; i++) paintOrder.push(flowNormal[i]);
  for (let i = 0; i < posAutoOrZero.length; i++) {
    const node = posAutoOrZero[i];
    paintOrder.push(node);
    if (node.flags & F_CREATES_SC) collectPaintOrder(node, paintOrder);
  }
  if (posContexts.length > 1)
    posContexts.sort((a, b) => a.zIndexForPaint - b.zIndexForPaint);
  for (let i = 0; i < posContexts.length; i++) {
    paintOrder.push(posContexts[i]);
    collectPaintOrder(posContexts[i], paintOrder);
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function finalizeNodeMetrics(
  n: InternalNode,
  scrollX: number,
  scrollY: number,
  nodesMap: Map<string, LayoutNodeMetrics>,
  hiddenTaints: HiddenTextTaintHit[],
): void {
  const f = n.flags;
  const isHidden = (f & F_HIDDEN) !== 0;
  let taintReasons: string[] | null = null;

  if (!isHidden) {
    if (n.effectiveOpacity < 0.05) {
      (taintReasons ??= []).push("effective-opacity-lt-0.05");
    }
    if (n.fontSizePx < 2) (taintReasons ??= []).push("font-size-lt-2px");
    const checkBoxX = n.position === "fixed" ? n.vpX : n.docX;
    const checkBoxY = n.position === "fixed" ? n.vpY : n.docY;
    if (checkBoxX + n.borderBoxW <= -50 || checkBoxY + n.borderBoxH <= -50) {
      (taintReasons ??= []).push("offscreen-offset");
    }
    if (n.textIndentPx <= -999)
      (taintReasons ??= []).push("text-indent-offscreen");
    if (f & F_CLIP_RECT) (taintReasons ??= []).push("clip-rect-zero");
    if (f & F_CLIP_PATH) (taintReasons ??= []).push("clip-path-inset");
    const overflowCollapsed =
      (f & F_OVERFLOW_HIDDEN) !== 0 && (n.borderBoxW <= 1 || n.borderBoxH <= 1);
    if (overflowCollapsed)
      (taintReasons ??= []).push("overflow-hidden-collapsed");
    if (
      n.parent !== null &&
      ((n.parent.flags & F_ANC_CLIPPED) !== 0 ||
        ((n.parent.flags & F_OVERFLOW_HIDDEN) !== 0 &&
          (n.parent.borderBoxW <= 1 || n.parent.borderBoxH <= 1)))
    ) {
      n.flags |= F_ANC_CLIPPED;
    }
    if (
      (n.flags & F_ANC_CLIPPED) !== 0 &&
      (f & (F_CLIP_RECT | F_CLIP_PATH)) === 0 &&
      !overflowCollapsed
    ) {
      (taintReasons ??= []).push("ancestor-visually-clipped");
    }
    if (n.color !== null) {
      if (n.color.a < 0.05) {
        (taintReasons ??= []).push("transparent-text-color");
      } else if (
        n.color.a > 0.05 &&
        n.effectiveBg.a > 0.05 &&
        Math.abs(n.color.r - n.effectiveBg.r) <= 1 &&
        Math.abs(n.color.g - n.effectiveBg.g) <= 1 &&
        Math.abs(n.color.b - n.effectiveBg.b) <= 1
      ) {
        (taintReasons ??= []).push("same-color-text");
      }
    }
  }

  const opNode = n.offsetParent;
  const offOriginX = opNode ? opNode.docX : 0;
  const offOriginY = opNode ? opNode.docY : 0;
  const finalOffsetLeft = isHidden
    ? 0
    : Math.round(n.position === "fixed" ? n.vpX : n.docX - offOriginX);
  const finalOffsetTop = isHidden
    ? 0
    : Math.round(n.position === "fixed" ? n.vpY : n.docY - offOriginY);

  const vpX = round2(n.vpX);
  const vpY = round2(n.vpY);
  const docX = scrollX === 0 ? vpX : round2(n.docX);
  const docY = scrollY === 0 ? vpY : round2(n.docY);
  const roundedW = round2(n.borderBoxW);
  const roundedH = round2(n.borderBoxH);
  const offX = n.border.left + n.padding.left;
  const offY = n.border.top + n.padding.top;

  const metrics: LayoutNodeMetrics = {
    uid: n.uid,
    box: { x: vpX, y: vpY, width: roundedW, height: roundedH },
    documentBox: { x: docX, y: docY, width: roundedW, height: roundedH },
    contentBox: {
      x: offX === 0 ? vpX : round2(n.vpX + offX),
      y: offY === 0 ? vpY : round2(n.vpY + offY),
      width: n.contentW === n.borderBoxW ? roundedW : round2(n.contentW),
      height: n.contentH === n.borderBoxH ? roundedH : round2(n.contentH),
    },
    offsetWidth: Math.round(n.borderBoxW),
    offsetHeight: Math.round(n.borderBoxH),
    offsetTop: finalOffsetTop,
    offsetLeft: finalOffsetLeft,
    visible: (f & F_VISIBLE) !== 0,
    effectiveOpacity:
      n.effectiveOpacity === 1
        ? 1
        : Math.round(n.effectiveOpacity * 10000) / 10000,
    fontSizePx: n.fontSizePx,
    zIndex: n.zIndexForPaint,
    stackingContextId: n.stackingContextId,
    pointerEventsNone: (f & F_PE_NONE) !== 0,
    occluded: false,
    hiddenTaintReasons: taintReasons ?? EMPTY_STRINGS,
  };
  n.metrics = metrics;
  nodesMap.set(n.uid, metrics);

  if (taintReasons !== null) {
    const trimmedText = n.source.text?.trim() ?? "";
    if (trimmedText.length > 0) {
      hiddenTaints.push({
        uid: n.uid,
        cssPath: n.source.cssPath || `${n.tag}#${n.uid}`,
        text: trimmedText,
        reasons: taintReasons,
        taintSource: "dom-hidden",
      });
    }
  }
}

function scanTargetsLinear(
  T: number,
  occIdx: number,
  b: InternalNode,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
  decCell: boolean,
): number {
  const { paintIndex: bPaint, enterOrder: bEnter, exitOrder: bExit } = b;
  let hits = 0;
  for (let t = 0; t < T; t++) {
    if (bufTPaint[t] >= bPaint) break;
    if (bufTOccBy[t] !== -1) continue;
    const aEnter = bufTEnter[t];
    const aExit = bufTExit[t];
    if (
      (bEnter <= aEnter && aExit <= bExit) ||
      (aEnter <= bEnter && bExit <= aExit)
    )
      continue;
    const cx = bufTCx[t];
    const cy = bufTCy[t];
    if (cx >= bx0 && cx <= bx1 && cy >= by0 && cy <= by1) {
      bufTOccBy[t] = occIdx;
      if (decCell) bufCellActive[bufTCell[t]]--;
      hits++;
    }
  }
  return hits;
}

function runOcclusionGridPass(
  potentialOccluders: InternalNode[],
  T: number,
  M: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  vw: number,
  vh: number,
  contentHeight: number,
): void {
  const gMinX = Math.max(minX, -vw);
  const gMaxX = Math.min(maxX, vw * 4);
  const gMinY = Math.max(minY, -vh);
  const gMaxY = Math.min(maxY, Math.max(contentHeight, vh * 4));
  const useMinX = gMaxX > gMinX ? gMinX : minX;
  const useMaxX = gMaxX > gMinX ? gMaxX : maxX;
  const useMinY = gMaxY > gMinY ? gMinY : minY;
  const useMaxY = gMaxY > gMinY ? gMaxY : maxY;
  const dim = Math.max(4, Math.min(48, Math.ceil(Math.sqrt(T))));
  const numCells = dim * dim;
  const invW = dim / Math.max(1, useMaxX - useMinX + 1e-6);
  const invH = dim / Math.max(1, useMaxY - useMinY + 1e-6);

  ensureGridBuffers(numCells);
  bufCellHead.fill(-1, 0, numCells);
  bufCellTail.fill(-1, 0, numCells);
  bufCellActive.fill(0, 0, numCells);

  for (let t = 0; t < T; t++) {
    bufNextInCell[t] = -1;
    let col = Math.floor((bufTCx[t] - useMinX) * invW);
    if (col < 0) col = 0;
    else if (col >= dim) col = dim - 1;
    let row = Math.floor((bufTCy[t] - useMinY) * invH);
    if (row < 0) row = 0;
    else if (row >= dim) row = dim - 1;
    const cIdx = row * dim + col;
    bufTCell[t] = cIdx;
    if (bufCellHead[cIdx] === -1) bufCellHead[cIdx] = t;
    else bufNextInCell[bufCellTail[cIdx]] = t;
    bufCellTail[cIdx] = t;
    bufCellActive[cIdx]++;
  }

  let remaining = T;
  const largeThreshold = numCells >> 2;
  for (let j = M - 1; j >= 0 && remaining > 0; j--) {
    const b = potentialOccluders[j];
    const bx0 = b.vpX;
    const by0 = b.vpY;
    const bx1 = bx0 + b.borderBoxW;
    const by1 = by0 + b.borderBoxH;
    if (bx1 < minX || bx0 > maxX || by1 < minY || by0 > maxY) continue;
    let c0 = Math.floor((bx0 - useMinX) * invW);
    let c1 = Math.floor((bx1 - useMinX) * invW);
    let r0 = Math.floor((by0 - useMinY) * invH);
    let r1 = Math.floor((by1 - useMinY) * invH);
    if (c0 < 0) c0 = 0;
    if (c1 >= dim) c1 = dim - 1;
    if (r0 < 0) r0 = 0;
    if (r1 >= dim) r1 = dim - 1;
    if ((c1 - c0 + 1) * (r1 - r0 + 1) > largeThreshold) {
      remaining -= scanTargetsLinear(T, j, b, bx0, by0, bx1, by1, true);
      continue;
    }
    const bPaint = b.paintIndex;
    const bEnter = b.enterOrder;
    const bExit = b.exitOrder;
    for (let r = r0; r <= r1; r++) {
      const rowOff = r * dim;
      for (let c = c0; c <= c1; c++) {
        const cIdx = rowOff + c;
        if (bufCellActive[cIdx] === 0) continue;
        let t = bufCellHead[cIdx];
        while (t !== -1) {
          if (bufTPaint[t] >= bPaint) break;
          if (bufTOccBy[t] === -1) {
            const aEnter = bufTEnter[t];
            const aExit = bufTExit[t];
            if (
              !(bEnter <= aEnter && aExit <= bExit) &&
              !(aEnter <= bEnter && bExit <= aExit)
            ) {
              const cx = bufTCx[t];
              const cy = bufTCy[t];
              if (cx >= bx0 && cx <= bx1 && cy >= by0 && cy <= by1) {
                bufTOccBy[t] = j;
                bufCellActive[cIdx]--;
                remaining--;
              }
            }
          }
          t = bufNextInCell[t];
        }
      }
    }
  }
}

function runOcclusionPass(
  paintOrder: InternalNode[],
  vw: number,
  vh: number,
  contentHeight: number,
  occludedIds: string[],
): LayoutNodeMetrics[] {
  const paintMetrics: LayoutNodeMetrics[] = new Array(paintOrder.length);
  const potentialOccluders: InternalNode[] = [];
  const targetNodes: InternalNode[] = [];

  for (let i = 0; i < paintOrder.length; i++) {
    const node = paintOrder[i];
    paintMetrics[i] = node.metrics!;
    if (node.flags & F_VISIBLE && node.borderBoxW > 0 && node.borderBoxH > 0) {
      targetNodes.push(node);
      if (
        node.effectiveOpacity > 0 &&
        (node.flags & (F_PE_NONE | F_OCCLUDING)) === F_OCCLUDING
      ) {
        potentialOccluders.push(node);
      }
    }
  }

  const T = targetNodes.length;
  const M = potentialOccluders.length;
  if (T === 0 || M === 0) return paintMetrics;

  ensureTargetBuffers(T);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let t = 0; t < T; t++) {
    const a = targetNodes[t];
    const cx = a.vpX + a.borderBoxW * 0.5;
    const cy = a.vpY + a.borderBoxH * 0.5;
    bufTCx[t] = cx;
    bufTCy[t] = cy;
    bufTPaint[t] = a.paintIndex;
    bufTEnter[t] = a.enterOrder;
    bufTExit[t] = a.exitOrder;
    bufTOccBy[t] = -1;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }

  if (T <= 32 || M <= 8) {
    let remaining = T;
    for (let j = M - 1; j >= 0 && remaining > 0; j--) {
      const b = potentialOccluders[j];
      const bx0 = b.vpX;
      const by0 = b.vpY;
      const bx1 = bx0 + b.borderBoxW;
      const by1 = by0 + b.borderBoxH;
      if (bx1 < minX || bx0 > maxX || by1 < minY || by0 > maxY) continue;
      remaining -= scanTargetsLinear(T, j, b, bx0, by0, bx1, by1, false);
    }
  } else {
    runOcclusionGridPass(
      potentialOccluders,
      T,
      M,
      minX,
      maxX,
      minY,
      maxY,
      vw,
      vh,
      contentHeight,
    );
  }

  for (let t = 0; t < T; t++) {
    const occIdx = bufTOccBy[t];
    if (occIdx !== -1) {
      const a = targetNodes[t];
      a.metrics!.occluded = true;
      a.metrics!.occludedBy = potentialOccluders[occIdx].uid;
      occludedIds.push(a.uid);
    }
  }
  return paintMetrics;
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

  const ctx: LayoutCtx = {
    vw,
    vh,
    scrollX,
    scrollY,
    rootFontSizePx: 16,
    orderCounter: 0,
    allNodes: [],
    fixedPending: [],
    flexTop: 0,
    outW: 0,
    outH: 0,
    gapRow: 0,
    gapCol: 0,
  };

  const rootInternal = buildTree(ctx, root, null);

  const rootAbsQueue: PositionedPending[] = [];
  layoutNode(ctx, rootInternal, vw, vh, 0, 0, null, rootAbsQueue, false);
  if (rootAbsQueue.length > 0) flushAbsQueue(ctx, rootAbsQueue);
  for (let i = 0; i < ctx.fixedPending.length; i++) {
    layoutOutOfFlowNode(ctx, ctx.fixedPending[i], scrollX, scrollY, vw, vh);
  }

  const paintOrder: InternalNode[] = [];
  if ((rootInternal.flags & F_HIDDEN) === 0) {
    paintOrder.push(rootInternal);
    collectPaintOrder(rootInternal, paintOrder);
  }
  for (let i = 0; i < paintOrder.length; i++) paintOrder[i].paintIndex = i;

  let contentWidth = vw;
  let contentHeight = vh;
  const nodesMap = new Map<string, LayoutNodeMetrics>();
  const hiddenTaints: HiddenTextTaintHit[] = [];
  const allNodes = ctx.allNodes;

  for (let i = 0; i < allNodes.length; i++) {
    const n = allNodes[i];
    if (n.flags & F_HIDDEN) n.vpX = n.vpY = 0;
    else {
      n.vpX = n.docX - scrollX;
      n.vpY = n.docY - scrollY;
      if (n.position !== "fixed") {
        const rEdge = n.docX + n.borderBoxW;
        const bEdge = n.docY + n.borderBoxH;
        if (rEdge > contentWidth) contentWidth = Math.ceil(rEdge);
        if (bEdge > contentHeight) contentHeight = Math.ceil(bEdge);
      }
    }
    finalizeNodeMetrics(n, scrollX, scrollY, nodesMap, hiddenTaints);
  }

  const occludedIds: string[] = [];
  const paintMetrics = runOcclusionPass(
    paintOrder,
    vw,
    vh,
    contentHeight,
    occludedIds,
  );
  const result: LayoutComputationResult = {
    nodes: nodesMap,
    occludedIds,
    hiddenTaints,
    contentWidth,
    contentHeight,
  };
  paintOrderCache.set(result, paintMetrics);
  return result;
}

type HitGrid = Map<number, Map<number, number[]>>;
const hitGrids = new WeakMap<LayoutComputationResult, HitGrid>();

function hitCell(x: number, y: number): number {
  // Hash collisions only add candidates; the final test uses the actual box.
  return Math.imul(x, 0x9e3779b1) ^ y;
}

function addHitCell(cells: Map<number, number[]>, key: number, rank: number) {
  const bucket = cells.get(key);
  if (bucket) bucket.push(rank);
  else cells.set(key, [rank]);
}

function indexHitBoxes(ordered: LayoutNodeMetrics[]): HitGrid {
  const grid: HitGrid = new Map();
  for (let i = 0; i < ordered.length; i++) {
    const { x, y, width, height } = ordered[i].box;
    if (!(width > 0 && height > 0)) continue;

    // A box spans at most two cells per axis, even for a full-page container.
    let size = 16;
    while (width > size || height > size) size *= 4;
    let cells = grid.get(size);
    if (!cells) {
      cells = new Map();
      grid.set(size, cells);
    }
    const left = Math.floor(x / size);
    const top = Math.floor(y / size);
    const right = Math.min(left + 1, Math.floor((x + width) / size));
    const bottom = Math.min(top + 1, Math.floor((y + height) / size));
    addHitCell(cells, hitCell(left, top), i);
    if (left !== right) addHitCell(cells, hitCell(right, top), i);
    if (top !== bottom) {
      addHitCell(cells, hitCell(left, bottom), i);
      if (left !== right) addHitCell(cells, hitCell(right, bottom), i);
    }
  }
  return grid;
}

function hitsPoint(m: LayoutNodeMetrics, x: number, y: number): boolean {
  const box = m.box;
  return (
    x >= box.x &&
    x < box.x + box.width &&
    y >= box.y &&
    y < box.y + box.height &&
    m.visible &&
    m.effectiveOpacity > 0 &&
    !m.pointerEventsNone
  );
}

function hitFromGrid(
  layout: LayoutComputationResult,
  ordered: LayoutNodeMetrics[],
  x: number,
  y: number,
): LayoutNodeMetrics | undefined {
  let grid = hitGrids.get(layout);
  if (!grid) {
    grid = indexHitBoxes(ordered);
    hitGrids.set(layout, grid);
  }
  let best = -1;
  for (const [size, cells] of grid) {
    const bucket = cells.get(
      hitCell(Math.floor(x / size), Math.floor(y / size)),
    );
    if (!bucket) continue;
    for (let i = bucket.length - 1; i >= 0 && bucket[i] > best; i--) {
      const rank = bucket[i];
      if (hitsPoint(ordered[rank], x, y)) {
        best = rank;
        break;
      }
    }
  }
  return best < 0 ? undefined : ordered[best];
}

/**
 * Find the topmost hit-tested node at viewport coordinates `(x, y)`.
 * Computed geometry is a snapshot: recompute layout when boxes move.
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
  } else if (ordered.length >= 256) {
    return hitFromGrid(layout, ordered, x, y);
  }

  for (let i = ordered.length - 1; i >= 0; i--) {
    const m = ordered[i];
    if (hitsPoint(m, x, y)) return m;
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
  return entry.occludedBy
    ? { occluded: true, occludedBy: entry.occludedBy }
    : { occluded: entry.occluded };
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
