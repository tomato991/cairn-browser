// src/overlay-design.ts —— agent overlay 纯函数 UI 设计系统（无 DOM 依赖）
//
// Neon telemetry design: an instrument, not a colleague. The pill is peripheral
// telemetry (state dot + intent + progress); the DOM highlight grounds the
// current intent on the exact element. Nothing here is interactive.

export type OverlayState = "idle" | "planning" | "acting" | "blocked";
export type OverlayStateInput = OverlayState | "working" | "done" | "error";
export type OverlayProgress = { current: number; total: number } | string;

export const OVERLAY_STATES: readonly OverlayState[] = [
  "idle",
  "planning",
  "acting",
  "blocked",
];

// Legacy names map onto the current four-state model. `done` keeps the idle
// visual state but may show the completion copy.
const LEGACY_STATE_MAP: Record<string, OverlayState> = {
  working: "acting",
  done: "idle",
  error: "blocked",
};

const STATE_LABELS: Record<OverlayState, string> = {
  idle: "Standing by",
  planning: "Planning",
  acting: "Acting",
  blocked: "Blocked",
};

export const MAX_INTENT_CHARS = 120;
export const MAX_ACTION_CHARS = 60;
export const MAX_ACTIONS = 3;
export const MAX_DETAIL_CHARS = 80;
export const MAX_PROGRESS_TEXT_CHARS = 12;
export const MAX_PROGRESS_TOTAL = 9999;
export const MAX_LABEL_CHARS = 24;

export function normalizeOverlayState(state?: string): OverlayState {
  if (state && OVERLAY_STATES.includes(state as OverlayState))
    return state as OverlayState;
  if (state && LEGACY_STATE_MAP[state]) return LEGACY_STATE_MAP[state];
  return "acting";
}

function truncateChars(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : text;
}

/** Format a progress fraction or short label for the monospace counter. */
export function formatProgress(progress?: OverlayProgress): string | undefined {
  if (progress === undefined) return undefined;
  if (typeof progress === "string") {
    const compact = progress.replace(/\s+/g, " ").trim();
    return compact
      ? truncateChars(compact, MAX_PROGRESS_TEXT_CHARS)
      : undefined;
  }
  if (!progress || typeof progress !== "object") return undefined;
  const total = Math.floor(Number(progress.total));
  const current = Math.floor(Number(progress.current));
  if (!Number.isFinite(total) || !Number.isFinite(current) || total < 1)
    return undefined;
  const boundedTotal = Math.min(total, MAX_PROGRESS_TOTAL);
  const boundedCurrent = Math.min(Math.max(current, 0), boundedTotal);
  return `${boundedCurrent}/${boundedTotal}`;
}

/** Keep the most recent three non-empty action lines, 60 characters each. */
export function normalizeActions(actions?: readonly string[]): string[] {
  if (!Array.isArray(actions)) return [];
  const cleaned: string[] = [];
  for (const action of actions) {
    if (typeof action !== "string") continue;
    const compact = action.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    cleaned.push(truncateChars(compact, MAX_ACTION_CHARS));
  }
  return cleaned.slice(-MAX_ACTIONS);
}

// Custom properties are scoped to the overlay nodes so injecting the sheet into
// a host page cannot rewrite its `:root` variables. Obsidian frosted glass is
// the default; light mode inverts cleanly to frosted porcelain glass.
export const OVERLAY_STYLE = `.cairn-overlay,.cairn-highlight{--cairn-surface:rgba(13,16,23,0.84);--cairn-chip:rgba(19,22,30,0.92);--cairn-fg:#F4F6FA;--cairn-secondary:#94A3B8;--cairn-border:rgba(255,255,255,0.14);--cairn-divider:rgba(255,255,255,0.09);--cairn-accent:#64D2FF;--cairn-emerald:#34D399;--cairn-amber:#F5B041;--cairn-shadow:0 12px 32px rgba(0,0,0,0.48),0 2px 8px rgba(0,0,0,0.28),inset 0 1px 0 rgba(255,255,255,0.08);--cairn-motion:cubic-bezier(0.22,1,0.36,1)}
@media (prefers-color-scheme:light){.cairn-overlay,.cairn-highlight{--cairn-surface:rgba(255,255,255,0.86);--cairn-chip:rgba(242,244,248,0.94);--cairn-fg:#0F172A;--cairn-secondary:#475569;--cairn-border:rgba(15,23,42,0.14);--cairn-divider:rgba(15,23,42,0.09);--cairn-accent:#0284C7;--cairn-emerald:#059669;--cairn-amber:#D97706;--cairn-shadow:0 12px 32px rgba(15,23,42,0.14),0 2px 8px rgba(15,23,42,0.08),inset 0 1px 0 rgba(255,255,255,0.8)}}
.cairn-overlay{position:fixed;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));z-index:2147483647;display:flex;flex-direction:column;gap:5px;max-width:min(336px,calc(100vw - 32px));padding:9px 13px;background:var(--cairn-surface);-webkit-backdrop-filter:blur(14px) saturate(140%);backdrop-filter:blur(14px) saturate(140%);color:var(--cairn-fg);border:1px solid var(--cairn-border);border-radius:10px;box-shadow:var(--cairn-shadow);font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px;line-height:17px;box-sizing:border-box;pointer-events:none;user-select:none;transition:opacity 180ms var(--cairn-motion),border-color 180ms var(--cairn-motion),box-shadow 180ms var(--cairn-motion)}
.cairn-pill{display:flex;align-items:center;gap:8px;min-height:17px}
.cairn-dot{flex:none;width:7px;height:7px;border-radius:999px;background:var(--cairn-fg)}
.cairn-text{font-weight:500;letter-spacing:.01em;overflow-wrap:anywhere}
.cairn-progress{margin-left:auto;flex:none;font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:11px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--cairn-secondary)}
.cairn-log{display:flex;flex-direction:column;gap:4px;padding-top:5px;border-top:1px solid var(--cairn-divider)}
.cairn-action{font-size:11px;font-weight:400;line-height:14px;color:var(--cairn-secondary);overflow-wrap:anywhere}
.cairn-detail{font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:11px;line-height:14px;color:var(--cairn-secondary);overflow-wrap:anywhere}
.cairn-overlay.is-idle{opacity:.45}
.cairn-overlay.is-idle .cairn-dot{background:var(--cairn-secondary)}
.cairn-overlay.is-planning{border-color:rgba(100,210,255,0.34);animation:cairn-planning-pulse 1.6s var(--cairn-motion) infinite}
.cairn-overlay.is-planning .cairn-dot{background:#64D2FF;box-shadow:0 0 8px rgba(100,210,255,0.72);animation:cairn-dot-pulse 1.2s var(--cairn-motion) infinite}
.cairn-overlay.is-acting{opacity:1;border-color:rgba(52,211,153,0.42);box-shadow:0 0 0 1px rgba(52,211,153,0.22),var(--cairn-shadow)}
.cairn-overlay.is-acting .cairn-dot{background:#34D399;box-shadow:0 0 9px rgba(52,211,153,0.78)}
.cairn-overlay.is-blocked{opacity:1;border-color:rgba(245,176,65,0.56);animation:cairn-blocked-pulse 1.1s var(--cairn-motion) infinite}
.cairn-overlay.is-blocked .cairn-dot{background:#F5B041;box-shadow:0 0 9px rgba(245,176,65,0.82)}
@keyframes cairn-planning-pulse{0%,100%{border-color:rgba(100,210,255,0.24)}50%{border-color:rgba(100,210,255,0.62)}}
@keyframes cairn-dot-pulse{0%,100%{opacity:.4}50%{opacity:1}}
@keyframes cairn-blocked-pulse{0%,100%{box-shadow:0 0 0 1px rgba(245,176,65,0.18),var(--cairn-shadow)}50%{box-shadow:0 0 0 3px rgba(245,176,65,0.36),var(--cairn-shadow)}}
.cairn-highlight{position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;border:2px solid var(--cairn-accent);border-radius:4px;box-shadow:0 0 0 1px rgba(100,210,255,0.22),0 0 14px rgba(100,210,255,0.18);transition:left 140ms var(--cairn-motion),top 140ms var(--cairn-motion),width 140ms var(--cairn-motion),height 140ms var(--cairn-motion)}
.cairn-highlight.is-planning{border-color:var(--cairn-accent)}
.cairn-highlight.is-blocked{border-color:var(--cairn-amber);box-shadow:0 0 0 1px rgba(245,176,65,0.28),0 0 14px rgba(245,176,65,0.22);animation:cairn-highlight-pulse 1.1s var(--cairn-motion) infinite}
@keyframes cairn-highlight-pulse{0%,100%{opacity:1}50%{opacity:.55}}
.cairn-ref,.cairn-label{position:absolute;padding:2px 6px;background:var(--cairn-chip);-webkit-backdrop-filter:blur(10px) saturate(130%);backdrop-filter:blur(10px) saturate(130%);border:1px solid var(--cairn-border);border-radius:4px;font-size:11px;line-height:14px;white-space:nowrap;font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;color:var(--cairn-fg);box-shadow:0 4px 12px rgba(0,0,0,0.28)}
.cairn-ref{top:-24px;right:-2px}
.cairn-label{bottom:-24px;left:-2px;color:var(--cairn-secondary)}
@media (prefers-reduced-motion:reduce){.cairn-overlay,.cairn-overlay.is-planning,.cairn-overlay.is-planning .cairn-dot,.cairn-overlay.is-blocked,.cairn-dot,.cairn-highlight,.cairn-highlight.is-blocked{animation:none!important;transition:none!important}}`;

export function escapeText(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#x27;",
      })[c]!,
  );
}

export function overlayHtml(opts: {
  text: string;
  state?: OverlayStateInput;
  detail?: string;
  actions?: readonly string[];
  progress?: OverlayProgress;
  expanded?: boolean;
}): string {
  const legacyDone = opts.state === "done";
  const state = normalizeOverlayState(opts.state);
  const rawText = typeof opts.text === "string" ? opts.text.trim() : "";
  const fallback = legacyDone ? "Done" : state === "idle" ? "Standing by" : "";
  const text = escapeText(truncateChars(rawText || fallback, MAX_INTENT_CHARS));
  const progress = formatProgress(opts.progress);
  const actions = normalizeActions(opts.actions);
  const expanded = opts.expanded === true || state === "blocked";
  const ariaBusy =
    state === "planning" || state === "acting" ? "true" : "false";
  const statusLabel = legacyDone ? "Done" : STATE_LABELS[state];
  const classes = `cairn-overlay is-${state}${expanded ? " is-expanded" : ""}`;
  const progressHtml =
    progress === undefined
      ? ""
      : `<span class="cairn-progress">${escapeText(progress)}</span>`;
  const logHtml =
    expanded && actions.length > 0
      ? `<div class="cairn-log" aria-live="off">${actions
          .map(
            (action) => `<div class="cairn-action">${escapeText(action)}</div>`,
          )
          .join("")}</div>`
      : "";
  const detailHtml =
    typeof opts.detail === "string" && opts.detail.length > 0
      ? `<div class="cairn-detail">${escapeText(
          truncateChars(opts.detail, MAX_DETAIL_CHARS),
        )}</div>`
      : "";
  return (
    `<div class="${classes}" data-ego-overlay="status" data-state="${state}" role="status" aria-live="polite" aria-atomic="true" aria-busy="${ariaBusy}" aria-label="${escapeText(statusLabel)}">` +
    '<div class="cairn-pill"><span class="cairn-dot" aria-hidden="true"></span>' +
    `<span class="cairn-text">${text}</span>${progressHtml}</div>` +
    logHtml +
    detailHtml +
    "</div>"
  );
}

export function highlightHtml(opts: {
  ref: string;
  state?: OverlayStateInput;
  label?: string;
}): string {
  const ref = opts.ref || "";
  if (!/^@?\d+$/.test(ref)) throw new Error("Invalid ref: must be @N or N");
  const cleanRef = ref.startsWith("@") ? ref : "@" + ref;
  const state = normalizeOverlayState(opts.state);
  const stateClass =
    state === "blocked"
      ? " is-blocked"
      : state === "planning"
        ? " is-planning"
        : "";
  const label =
    typeof opts.label === "string"
      ? truncateChars(opts.label.replace(/\s+/g, " ").trim(), MAX_LABEL_CHARS)
      : "";
  const labelHtml = label
    ? `<span class="cairn-label">${escapeText(label)}</span>`
    : "";
  return `<div class="cairn-highlight${stateClass}" data-ego-overlay-mark="highlight" data-ref="${cleanRef}" data-state="${state}"><span class="cairn-ref">${cleanRef}</span>${labelHtml}</div>`;
}
