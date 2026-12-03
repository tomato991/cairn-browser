// Minimal read-only agent overlay: one status bar plus an optional ref
// highlight. Scripts only write text and numbers; nothing is read back and no
// event listeners are installed.

import { parseRef } from "./ref-map.js";

export const DEFAULT_OVERLAY_TEXT = "Agent is working…";
export const MAX_OVERLAY_TEXT_LENGTH = 120;
export const MAX_OVERLAY_TTL_MS = 60_000;
export const OVERLAY_BAR_ID = "__ego_overlay_bar";
export const OVERLAY_BOX_ID = "__ego_overlay_box";
export const OVERLAY_TAG_ID = "__ego_overlay_tag";
export const OVERLAY_MARK_IDS = [
  OVERLAY_BAR_ID,
  OVERLAY_BOX_ID,
  OVERLAY_TAG_ID,
] as const;

export type OverlayRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};
export type NormalizedOverlay = {
  text: string;
  refId?: string;
  ttlMs?: number;
};

export function defaultOverlayText(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.EGO_BROWSER_OVERLAY_TEXT;
  const text = typeof configured === "string" ? configured.trim() : "";
  return text ? truncateOverlayText(text) : DEFAULT_OVERLAY_TEXT;
}

export function truncateOverlayText(text: string): string {
  return Array.from(text).slice(0, MAX_OVERLAY_TEXT_LENGTH).join("");
}

/** Validate public overlay options; invalid values raise TypeError. */
export function normalizeOverlayOptions(
  options: unknown,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedOverlay {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("page.overlay options must be an object");
  const raw = options as { text?: unknown; ref?: unknown; ttlMs?: unknown };
  let text: string;
  if (raw.text === undefined) text = defaultOverlayText(env);
  else if (typeof raw.text === "string") text = raw.text;
  else throw new TypeError("page.overlay text must be a string");
  text = truncateOverlayText(text);
  let refId: string | undefined;
  if (raw.ref !== undefined) {
    const parsed = parseRef(raw.ref);
    if (!parsed)
      throw new TypeError(
        "page.overlay ref must be a snapshot ref such as @12",
      );
    refId = parsed;
  }
  let ttlMs: number | undefined;
  if (raw.ttlMs !== undefined) {
    if (
      !Number.isInteger(raw.ttlMs) ||
      (raw.ttlMs as number) <= 0 ||
      (raw.ttlMs as number) > MAX_OVERLAY_TTL_MS
    )
      throw new TypeError(
        `page.overlay ttlMs must be an integer between 1 and ${MAX_OVERLAY_TTL_MS}`,
      );
    ttlMs = raw.ttlMs as number;
  }
  return { text, ...(refId ? { refId } : {}), ...(ttlMs ? { ttlMs } : {}) };
}

export function overlayFailure(reason: unknown): {
  shown: false;
  reason: string;
} {
  return {
    shown: false,
    reason: String((reason as Error)?.message ?? reason).slice(0, 200),
  };
}

function removeIdsExpression(
  ids: readonly string[] = OVERLAY_MARK_IDS,
): string {
  return `for (const id of ${JSON.stringify(ids)}) document.getElementById(id)?.remove();`;
}

function scheduleRemoval(ids: string[], token: string, ttlMs: number): string {
  return `setTimeout(() => {
    for (const id of ${JSON.stringify(ids)}) {
      const el = document.getElementById(id);
      if (el && el.getAttribute("data-ego-overlay-token") === ${JSON.stringify(token)}) el.remove();
    }
  }, ${ttlMs});`;
}

/** Status bar in the page's bottom-right corner. */
export function overlayBarExpression(text: string, ttlMs?: number): string {
  const token = `bar-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `(() => {
  ${removeIdsExpression()}
  const el = document.createElement("div");
  el.id = ${JSON.stringify(OVERLAY_BAR_ID)};
  el.setAttribute("data-ego-overlay", "bar");
  el.setAttribute("data-ego-overlay-token", ${JSON.stringify(token)});
  el.textContent = ${JSON.stringify(text)};
  el.style.cssText = "position:fixed;right:16px;bottom:16px;pointer-events:none;z-index:2147483647;background:rgba(17,17,17,0.88);color:#fff;font:600 12px/18px system-ui,sans-serif;padding:6px 10px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,0.35);max-width:60vw;white-space:pre-wrap;word-break:break-word";
  (document.documentElement || document.body).appendChild(el);
  ${ttlMs === undefined ? "" : scheduleRemoval([OVERLAY_BAR_ID], token, ttlMs)}
  return el.id;
})()`;
}

/** Highlight box and @ref label around one element. */
export function overlayHighlightExpression(
  refId: string,
  rect: OverlayRect,
  ttlMs?: number,
): string {
  const token = `mark-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const width = Math.max(0, Math.round(rect.width));
  const height = Math.max(0, Math.round(rect.height));
  return `(() => {
  ${removeIdsExpression([OVERLAY_BOX_ID, OVERLAY_TAG_ID])}
  const box = document.createElement("div");
  box.id = ${JSON.stringify(OVERLAY_BOX_ID)};
  box.setAttribute("data-ego-overlay-mark", "box");
  box.setAttribute("data-ego-overlay-token", ${JSON.stringify(token)});
  box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;left:${x}px;top:${y}px;width:${width}px;height:${height}px;border:2px solid #ff2d55;border-radius:3px;box-shadow:0 0 0 2px rgba(255,45,85,0.25)";
  const tag = document.createElement("div");
  tag.id = ${JSON.stringify(OVERLAY_TAG_ID)};
  tag.setAttribute("data-ego-overlay-mark", "tag");
  tag.setAttribute("data-ego-overlay-token", ${JSON.stringify(token)});
  tag.textContent = ${JSON.stringify(`@${refId}`)};
  tag.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;left:${x}px;top:${Math.max(0, y - 20)}px;background:#ff2d55;color:#fff;font:600 12px/16px monospace;padding:1px 4px;border-radius:3px;box-shadow:0 0 0 2px #fff";
  const root = document.documentElement || document.body;
  root.appendChild(box);
  root.appendChild(tag);
  ${ttlMs === undefined ? "" : scheduleRemoval([OVERLAY_BOX_ID, OVERLAY_TAG_ID], token, ttlMs)}
  return [box.id, tag.id];
})()`;
}

/** Remove bar, highlight box and label. */
export function clearOverlayExpression(): string {
  return `(() => {
  ${removeIdsExpression()}
  return ${OVERLAY_MARK_IDS.length};
})()`;
}
