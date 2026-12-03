// Minimal read-only agent overlay: a Neon telemetry pill plus an optional DOM
// highlight. Scripts only write text, states and numbers; nothing is read back
// and no event listeners are installed.

import {
  MAX_ACTION_CHARS,
  MAX_ACTIONS,
  OVERLAY_STYLE,
  highlightHtml,
  normalizeOverlayState,
  overlayHtml,
  type OverlayProgress,
  type OverlayState,
  type OverlayStateInput,
} from "./overlay-design.js";
import { parseRef } from "./ref-map.js";

export type { OverlayProgress, OverlayState, OverlayStateInput };
export { OVERLAY_STATES } from "./overlay-design.js";

export const DEFAULT_OVERLAY_TEXT = "Agent is working…";
export const DEFAULT_OVERLAY_STATE: OverlayState = "acting";
export const MAX_OVERLAY_TEXT_LENGTH = 120;
export const MAX_OVERLAY_DETAIL_LENGTH = 80;
export const MAX_OVERLAY_ACTION_LENGTH = MAX_ACTION_CHARS;
export const MAX_OVERLAY_ACTIONS = MAX_ACTIONS;
export const MAX_OVERLAY_PROGRESS_TEXT_LENGTH = 12;
export const MAX_OVERLAY_TTL_MS = 60_000;
export const OVERLAY_STYLE_SELECTOR = "style[data-cairn-overlay-style]";
export const OVERLAY_BAR_ID = "__ego_overlay_bar";
export const OVERLAY_HIGHLIGHT_ID = "__ego_overlay_highlight";
export const OVERLAY_MARK_IDS = [OVERLAY_BAR_ID, OVERLAY_HIGHLIGHT_ID] as const;

const OVERLAY_STATE_INPUTS: readonly OverlayStateInput[] = [
  "idle",
  "planning",
  "acting",
  "blocked",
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
  actions: string[];
  detail?: string;
  progress?: OverlayProgress;
  expanded?: boolean;
  refId?: string;
  ttlMs?: number;
};

function configuredOverlayText(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.EGO_BROWSER_OVERLAY_TEXT;
  const text = typeof configured === "string" ? configured.trim() : "";
  return text || undefined;
}

export function defaultOverlayText(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return truncateOverlayText(
    configuredOverlayText(env) ?? DEFAULT_OVERLAY_TEXT,
  );
}

export function truncateOverlayText(text: string): string {
  return Array.from(text).slice(0, MAX_OVERLAY_TEXT_LENGTH).join("");
}

export function truncateOverlayDetail(text: string): string {
  return Array.from(text).slice(0, MAX_OVERLAY_DETAIL_LENGTH).join("");
}

function normalizeOverlayProgress(value: unknown): OverlayProgress {
  if (typeof value === "string") {
    const compact = value.replace(/\s+/g, " ").trim();
    if (!compact)
      throw new TypeError("page.overlay progress string must not be empty");
    return compact;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(
      "page.overlay progress must be { current, total } or a string",
    );
  const raw = value as { current?: unknown; total?: unknown };
  for (const key of Object.keys(value))
    if (key !== "current" && key !== "total")
      throw new TypeError(
        "page.overlay progress accepts only current and total",
      );
  if (
    !Number.isInteger(raw.current) ||
    (raw.current as number) < 0 ||
    !Number.isInteger(raw.total) ||
    (raw.total as number) < 1
  )
    throw new TypeError(
      "page.overlay progress must use integer current and total with total >= 1",
    );
  const total = Math.min(raw.total as number, 9999);
  return { current: Math.min(raw.current as number, total), total };
}

function normalizeOverlayActions(value: unknown): string[] {
  if (!Array.isArray(value))
    throw new TypeError("page.overlay actions must be an array of strings");
  const actions: string[] = [];
  for (const item of value) {
    if (typeof item !== "string")
      throw new TypeError("page.overlay actions must be an array of strings");
    const compact = item.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    actions.push(
      Array.from(compact).slice(0, MAX_OVERLAY_ACTION_LENGTH).join(""),
    );
  }
  return actions.slice(-MAX_OVERLAY_ACTIONS);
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
    actions?: unknown;
    progress?: unknown;
    expanded?: unknown;
  };
  let state: OverlayState = DEFAULT_OVERLAY_STATE;
  if (raw.state !== undefined) {
    if (
      typeof raw.state !== "string" ||
      !OVERLAY_STATE_INPUTS.includes(raw.state as OverlayStateInput)
    )
      throw new TypeError(
        `page.overlay state must be one of ${OVERLAY_STATE_INPUTS.join(", ")}`,
      );
    state = normalizeOverlayState(raw.state);
  }
  let text: string;
  if (raw.text === undefined)
    text = truncateOverlayText(
      configuredOverlayText(env) ??
        (raw.state === "done"
          ? "Done"
          : state === "idle"
            ? "Standing by"
            : DEFAULT_OVERLAY_TEXT),
    );
  else if (typeof raw.text === "string") text = truncateOverlayText(raw.text);
  else throw new TypeError("page.overlay text must be a string");
  let detail: string | undefined;
  if (raw.detail !== undefined) {
    if (typeof raw.detail !== "string")
      throw new TypeError("page.overlay detail must be a string");
    detail = truncateOverlayDetail(raw.detail);
  }
  let actions: string[] = [];
  if (raw.actions !== undefined) actions = normalizeOverlayActions(raw.actions);
  let progress: OverlayProgress | undefined;
  if (raw.progress !== undefined)
    progress = normalizeOverlayProgress(raw.progress);
  let expanded: boolean | undefined;
  if (raw.expanded !== undefined) {
    if (typeof raw.expanded !== "boolean")
      throw new TypeError("page.overlay expanded must be a boolean");
    expanded = raw.expanded;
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
    actions,
    ...(detail !== undefined ? { detail } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(expanded !== undefined ? { expanded } : {}),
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

export type OverlayBarView = {
  text: string;
  state?: OverlayStateInput;
  detail?: string;
  actions?: readonly string[];
  progress?: OverlayProgress;
  expanded?: boolean;
};

/** Telemetry pill anchored to the bottom-right corner. */
export function overlayBarExpression(
  view: OverlayBarView,
  ttlMs?: number,
): string {
  const token = `bar-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const markup = overlayHtml(view);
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

/** Highlight outline, @ref label and optional micro-action label. */
export function overlayHighlightExpression(
  refId: string,
  rect: OverlayRect,
  ttlMs?: number,
  state: OverlayStateInput = DEFAULT_OVERLAY_STATE,
  label?: string,
): string {
  const token = `mark-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const markup = highlightHtml({ ref: `@${refId}`, state, label });
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const width = Math.max(0, Math.round(rect.width));
  const height = Math.max(0, Math.round(rect.height));
  return `(() => {
  ${styleInjectionExpression()}
  const host = document.createElement("div");
  host.innerHTML = ${JSON.stringify(markup)};
  const fresh = host.firstElementChild;
  if (!fresh) return null;
  let el = document.getElementById(${JSON.stringify(OVERLAY_HIGHLIGHT_ID)});
  const isNew = !el;
  if (isNew) {
    el = fresh;
    el.id = ${JSON.stringify(OVERLAY_HIGHLIGHT_ID)};
  } else {
    el.className = fresh.className;
    el.innerHTML = fresh.innerHTML;
    el.setAttribute("data-ref", fresh.getAttribute("data-ref"));
    el.setAttribute("data-state", fresh.getAttribute("data-state"));
  }
  el.setAttribute("data-ego-overlay-token", ${JSON.stringify(token)});
  el.style.left = "${x}px";
  el.style.top = "${y}px";
  el.style.width = "${width}px";
  el.style.height = "${height}px";
  if (isNew) (document.documentElement || document.body).appendChild(el);
  ${ttlMs === undefined ? "" : scheduleRemoval([OVERLAY_HIGHLIGHT_ID], token, ttlMs)}
  return el.id;
})()`;
}

/** Remove the telemetry pill and the ref highlight. */
export function clearOverlayExpression(): string {
  return `(() => {
  ${removeIdsExpression()}
  return ${OVERLAY_MARK_IDS.length};
})()`;
}
