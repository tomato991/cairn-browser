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

/**
 * Estimate wrapped text bounding dimensions using Latin/CJK monospace width heuristics.
 * Full implementation provided by `core-layout-ext`.
 */
export function estimateTextMetrics(
  text: string,
  fontSizePx = 16,
  maxWidthPx?: number,
): CharWidthMetrics {
  const clean = text.trim();
  if (!clean) {
    return {
      width: 0,
      height: Math.round(fontSizePx * 1.25),
      lineCount: 1,
      cjkCount: 0,
      latinCount: 0,
    };
  }
  const width = Math.ceil(clean.length * fontSizePx * 0.56);
  const lineCount =
    maxWidthPx && maxWidthPx > 0
      ? Math.max(1, Math.ceil(width / maxWidthPx))
      : 1;
  return {
    width: maxWidthPx && maxWidthPx > 0 ? Math.min(width, maxWidthPx) : width,
    height: Math.ceil(lineCount * fontSizePx * 1.25),
    lineCount,
    cjkCount: 0,
    latinCount: clean.length,
  };
}

/**
 * Compute 2D layout boxes, stacking contexts, occlusion, and hidden-text taints.
 * Full implementation provided by `core-layout-ext`.
 */
export function computeLayout2d(
  _root: LayoutTreeNode,
  viewport: LayoutViewport,
): LayoutComputationResult {
  return {
    nodes: new Map<string, LayoutNodeMetrics>(),
    occludedIds: [],
    hiddenTaints: [],
    contentWidth: viewport.width,
    contentHeight: viewport.height,
  };
}

/**
 * Find the topmost hit-tested node at viewport coordinates `(x, y)`.
 */
export function hitTestPoint(
  _layout: LayoutComputationResult,
  _x: number,
  _y: number,
): LayoutNodeMetrics | undefined {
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
