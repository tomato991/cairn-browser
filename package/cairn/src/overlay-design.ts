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
// a host page cannot rewrite its `:root` variables. Dark is the default; the
// light theme inverts contrast while keeping the stone-grey temperature.
export const OVERLAY_STYLE = `.cairn-overlay,.cairn-highlight{--cairn-surface:#111315;--cairn-fg:#E8E6E1;--cairn-secondary:#D6D2C9;--cairn-border:#C2BCAF;--cairn-motion:cubic-bezier(0.2,0,0,1)}
@media (prefers-color-scheme:light){.cairn-overlay,.cairn-highlight{--cairn-surface:#E8E6E1;--cairn-fg:#111315;--cairn-secondary:#4B5563;--cairn-border:#C2BCAF}}
.cairn-overlay{position:fixed;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));z-index:2147483647;display:flex;flex-direction:column;gap:4px;max-width:min(320px,calc(100vw - 32px));padding:8px 12px;background:var(--cairn-surface);color:var(--cairn-fg);border:1px solid var(--cairn-border);border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.28);font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px;line-height:16px;box-sizing:border-box;pointer-events:none;user-select:none;transition:opacity 120ms var(--cairn-motion),border-color 120ms var(--cairn-motion)}
.cairn-pill{display:flex;align-items:center;gap:8px;min-height:16px}
.cairn-dot{flex:none;width:6px;height:6px;border-radius:2px;background:var(--cairn-fg)}
.cairn-text{font-weight:500;letter-spacing:.01em;overflow-wrap:anywhere}
.cairn-progress{margin-left:auto;flex:none;font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:11px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--cairn-secondary)}
.cairn-log{display:flex;flex-direction:column;gap:4px;padding-top:4px;border-top:1px solid var(--cairn-border)}
.cairn-action{font-size:11px;font-weight:400;line-height:14px;color:var(--cairn-secondary);overflow-wrap:anywhere}
.cairn-detail{font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;font-size:11px;line-height:14px;color:var(--cairn-secondary);overflow-wrap:anywhere}
.cairn-overlay.is-idle{opacity:.3}
.cairn-overlay.is-idle .cairn-dot{background:var(--cairn-secondary)}
.cairn-overlay.is-planning{animation:cairn-planning-pulse 1.6s var(--cairn-motion) infinite}
.cairn-overlay.is-planning .cairn-dot{animation:cairn-dot-pulse 1.2s var(--cairn-motion) infinite}
.cairn-overlay.is-acting{opacity:1;border-color:var(--cairn-fg);box-shadow:0 0 0 1px var(--cairn-fg),0 8px 24px rgba(0,0,0,.28)}
.cairn-overlay.is-blocked{opacity:1;border-color:var(--cairn-fg);animation:cairn-blocked-pulse 1s var(--cairn-motion) infinite}
@keyframes cairn-planning-pulse{0%,100%{border-color:var(--cairn-border)}50%{border-color:var(--cairn-fg)}}
@keyframes cairn-dot-pulse{0%,100%{opacity:.35}50%{opacity:1}}
@keyframes cairn-blocked-pulse{0%,100%{box-shadow:0 0 0 1px transparent,0 8px 24px rgba(0,0,0,.28)}50%{box-shadow:0 0 0 3px var(--cairn-border),0 8px 24px rgba(0,0,0,.28)}}
.cairn-highlight{position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;border:2px solid var(--cairn-fg);border-radius:2px;transition:left 120ms var(--cairn-motion),top 120ms var(--cairn-motion),width 120ms var(--cairn-motion),height 120ms var(--cairn-motion)}
.cairn-highlight.is-planning{border-color:var(--cairn-border)}
.cairn-highlight.is-blocked{border-color:var(--cairn-border);animation:cairn-highlight-pulse 1s var(--cairn-motion) infinite}
@keyframes cairn-highlight-pulse{0%,100%{opacity:1}50%{opacity:.55}}
.cairn-ref,.cairn-label{position:absolute;padding:2px 4px;background:var(--cairn-surface);border:1px solid var(--cairn-border);border-radius:2px;font-size:11px;line-height:14px;white-space:nowrap;font-family:"JetBrains Mono","SF Mono",ui-monospace,monospace;color:var(--cairn-fg)}
.cairn-ref{top:-22px;right:-2px}
.cairn-label{bottom:-22px;left:-2px;color:var(--cairn-secondary)}
@media (prefers-reduced-motion:reduce){.cairn-overlay,.cairn-dot,.cairn-highlight{animation:none;transition:none}}`;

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
