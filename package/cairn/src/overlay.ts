// Minimal read-only agent overlay: one status card plus an optional ref
// highlight. Scripts only write text and numbers; nothing is read back and no
// event listeners are installed.

import {
  OVERLAY_STYLE,
  highlightHtml,
  overlayHtml,
  type OverlayState,
} from "./overlay-design.js";
import { parseRef } from "./ref-map.js";

export type { OverlayState } from "./overlay-design.js";

export const DEFAULT_OVERLAY_TEXT = "Agent is working…";
export const DEFAULT_OVERLAY_STATE: OverlayState = "working";
export const MAX_OVERLAY_TEXT_LENGTH = 120;
export const MAX_OVERLAY_DETAIL_LENGTH = 80;
export const MAX_OVERLAY_TTL_MS = 60_000;
export const OVERLAY_STYLE_SELECTOR = "style[data-cairn-overlay-style]";
export const OVERLAY_BAR_ID = "__ego_overlay_bar";
export const OVERLAY_HIGHLIGHT_ID = "__ego_overlay_highlight";
export const OVERLAY_MARK_IDS = [OVERLAY_BAR_ID, OVERLAY_HIGHLIGHT_ID] as const;

const OVERLAY_STATES: readonly OverlayState[] = [
  "idle",
  "working",
  "done",
  "error",
];

export type OverlayRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};
export type NormalizedOverlay = {
  text: string;
  state: OverlayState;
  detail?: string;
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

export function truncateOverlayDetail(text: string): string {
  return Array.from(text).slice(0, MAX_OVERLAY_DETAIL_LENGTH).join("");
}

/** Validate public overlay options; invalid values raise TypeError. */
export function normalizeOverlayOptions(
  options: unknown,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedOverlay {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("page.overlay options must be an object");
  const raw = options as {
    text?: unknown;
    ref?: unknown;
    ttlMs?: unknown;
    state?: unknown;
    detail?: unknown;
  };
  let text: string;
  if (raw.text === undefined) text = defaultOverlayText(env);
  else if (typeof raw.text === "string") text = raw.text;
  else throw new TypeError("page.overlay text must be a string");
  text = truncateOverlayText(text);
  let state: OverlayState = DEFAULT_OVERLAY_STATE;
  if (raw.state !== undefined) {
    if (
      typeof raw.state !== "string" ||
      !OVERLAY_STATES.includes(raw.state as OverlayState)
    )
      throw new TypeError(
        `page.overlay state must be one of ${OVERLAY_STATES.join(", ")}`,
      );
    state = raw.state as OverlayState;
  }
  let detail: string | undefined;
  if (raw.detail !== undefined) {
    if (typeof raw.detail !== "string")
      throw new TypeError("page.overlay detail must be a string");
    detail = truncateOverlayDetail(raw.detail);
  }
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
  return {
    text,
    state,
    ...(detail !== undefined ? { detail } : {}),
    ...(refId ? { refId } : {}),
    ...(ttlMs ? { ttlMs } : {}),
  };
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

/**
 * Inject the design-system stylesheet into the current document exactly once.
 * `clearOverlay` leaves the inert sheet in place so later overlays do not
 * re-inject it.
 */
function styleInjectionExpression(): string {
  return `if (!document.querySelector(${JSON.stringify(OVERLAY_STYLE_SELECTOR)})) {
  const style = document.createElement("style");
  style.setAttribute("data-cairn-overlay-style", "");
  style.textContent = ${JSON.stringify(OVERLAY_STYLE)};
  (document.head || document.documentElement).appendChild(style);
}`;
}

function scheduleRemoval(ids: string[], token: string, ttlMs: number): string {
  return `setTimeout(() => {
    for (const id of ${JSON.stringify(ids)}) {
      const el = document.getElementById(id);
      if (el && el.getAttribute("data-ego-overlay-token") === ${JSON.stringify(token)}) el.remove();
    }
  }, ${ttlMs});`;
}

/** Status card in the page's bottom-right corner. */
export function overlayBarExpression(
  text: string,
  ttlMs?: number,
  state: OverlayState = DEFAULT_OVERLAY_STATE,
  detail?: string,
): string {
  const token = `bar-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const markup = overlayHtml({ text, state, detail });
  return `(() => {
  ${styleInjectionExpression()}
  ${removeIdsExpression()}
  const host = document.createElement("div");
  host.innerHTML = ${JSON.stringify(markup)};
  const el = host.firstElementChild;
  if (!el) return null;
  el.id = ${JSON.stringify(OVERLAY_BAR_ID)};
  el.setAttribute("data-ego-overlay-token", ${JSON.stringify(token)});
  (document.documentElement || document.body).appendChild(el);
  ${ttlMs === undefined ? "" : scheduleRemoval([OVERLAY_BAR_ID], token, ttlMs)}
  return el.id;
})()`;
}

/** Highlight outline and @ref label around one element. */
export function overlayHighlightExpression(
  refId: string,
  rect: OverlayRect,
  ttlMs?: number,
  state: OverlayState = DEFAULT_OVERLAY_STATE,
): string {
  const token = `mark-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const markup = highlightHtml({ ref: `@${refId}`, state });
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const width = Math.max(0, Math.round(rect.width));
  const height = Math.max(0, Math.round(rect.height));
  return `(() => {
  ${styleInjectionExpression()}
  ${removeIdsExpression([OVERLAY_HIGHLIGHT_ID])}
  const host = document.createElement("div");
  host.innerHTML = ${JSON.stringify(markup)};
  const el = host.firstElementChild;
  if (!el) return null;
  el.id = ${JSON.stringify(OVERLAY_HIGHLIGHT_ID)};
  el.setAttribute("data-ego-overlay-token", ${JSON.stringify(token)});
  el.style.left = "${x}px";
  el.style.top = "${y}px";
  el.style.width = "${width}px";
  el.style.height = "${height}px";
  (document.documentElement || document.body).appendChild(el);
  ${ttlMs === undefined ? "" : scheduleRemoval([OVERLAY_HIGHLIGHT_ID], token, ttlMs)}
  return el.id;
})()`;
}

/** Remove the status card and the ref highlight. */
export function clearOverlayExpression(): string {
  return `(() => {
  ${removeIdsExpression()}
  return ${OVERLAY_MARK_IDS.length};
})()`;
}
