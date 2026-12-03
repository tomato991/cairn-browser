// Set-of-marks overlay helpers: ref selection, injection/cleanup scripts and
// orchestration over already-resolved element centers.

import { parseRef } from "./ref-map.js";

export const MAX_SCREENSHOT_MARKS = 200;

export function selectMarkRefs(
  requested: unknown,
  availableIds: Iterable<string>,
): { refs: string[]; truncated: boolean } {
  const available = new Set(availableIds);
  const wanted = Array.isArray(requested) ? requested : null;
  const ids = wanted
    ? wanted
        .map((item) => parseRef(item))
        .filter((id): id is string => Boolean(id && available.has(id)))
    : [...available];
  const unique = [...new Set(ids)];
  return {
    refs: unique.slice(0, MAX_SCREENSHOT_MARKS),
    truncated: unique.length > MAX_SCREENSHOT_MARKS,
  };
}

export function markOverlayExpression(
  markId: string,
  refId: string,
  x: number,
  y: number,
): string {
  const id = JSON.stringify(markId);
  const label = JSON.stringify(`@${refId}`);
  return `(() => {
  const existing = document.getElementById(${id});
  if (existing) existing.remove();
  const el = document.createElement("div");
  el.id = ${id};
  el.textContent = ${label};
  el.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;left:${Math.round(x)}px;top:${Math.round(y)}px;transform:translate(-50%,-50%);background:#ff2d55;color:#fff;font:600 12px/16px monospace;padding:1px 4px;border-radius:3px;box-shadow:0 0 0 2px #fff";
  (document.documentElement || document.body).appendChild(el);
  return el.id;
})()`;
}

export function removeMarksExpression(ids: string[]): string {
  return `(() => {
  for (const id of ${JSON.stringify(ids)}) document.getElementById(id)?.remove();
  return ${ids.length};
})()`;
}

export type MarkCenter = {
  refId: string;
  x: number;
  y: number;
  sessionId: string;
};

export async function injectMarks(
  centers: MarkCenter[],
  evaluate: (sessionId: string, expression: string) => Promise<unknown>,
  idPrefix = "__ego_mark_",
): Promise<Map<string, string[]>> {
  const bySession = new Map<string, string[]>();
  try {
    for (let index = 0; index < centers.length; index++) {
      const center = centers[index];
      const markId = `${idPrefix}${index + 1}`;
      await evaluate(
        center.sessionId,
        markOverlayExpression(markId, center.refId, center.x, center.y),
      );
      const list = bySession.get(center.sessionId) ?? [];
      list.push(markId);
      bySession.set(center.sessionId, list);
    }
  } catch (error) {
    await removeMarks(bySession, evaluate);
    throw error;
  }
  return bySession;
}

export async function removeMarks(
  marks: Map<string, string[]>,
  evaluate: (sessionId: string, expression: string) => Promise<unknown>,
): Promise<void> {
  for (const [sessionId, ids] of marks) {
    await evaluate(sessionId, removeMarksExpression(ids)).catch(() => {});
  }
}
