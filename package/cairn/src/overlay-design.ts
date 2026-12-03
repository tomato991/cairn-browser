// src/overlay-design.ts —— agent overlay 纯函数 UI 设计系统（无 DOM 依赖）

export type OverlayState = "idle" | "working" | "done" | "error";

const OVERLAY_STATES: readonly OverlayState[] = [
  "idle",
  "working",
  "done",
  "error",
];

const STATE_LABELS: Record<OverlayState, string> = {
  idle: "Idle",
  working: "Working",
  done: "Completed",
  error: "Error",
};

function normalizeState(state: string | undefined): OverlayState {
  return OVERLAY_STATES.includes(state as OverlayState)
    ? (state as OverlayState)
    : "working";
}

function truncateText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : text;
}

// Custom properties are scoped to the overlay nodes so injecting the sheet into
// a host page cannot rewrite its `:root` variables.
export const OVERLAY_STYLE = `.cairn-overlay,.cairn-highlight{--cairn-card:#1B2336;--cairn-border:#475569;--cairn-fg:#F8FAFC;--cairn-muted:#94A3B8;--cairn-accent:#22C55E;--cairn-destructive:#EF4444}
@media (prefers-color-scheme:light){.cairn-overlay,.cairn-highlight{--cairn-card:#FFFFFF;--cairn-border:#CBD5E1;--cairn-fg:#0F172A;--cairn-muted:#64748B}}
.cairn-overlay{position:fixed;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));max-width:min(420px,calc(100vw - 32px));z-index:2147483647;display:flex;flex-direction:column;gap:8px;padding:16px;background:var(--cairn-card);border:1px solid var(--cairn-border);border-radius:12px;box-shadow:0 10px 15px rgba(0,0,0,.25);backdrop-filter:blur(6px);box-sizing:border-box;animation:cairn-fade-in 200ms ease}
@keyframes cairn-fade-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
@keyframes cairn-breathe{0%{width:4%}50%{width:24%}100%{width:4%}}
@keyframes cairn-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.25)}}
.cairn-progress{position:relative;width:100%;height:3px;background:var(--cairn-border);border-radius:999px;overflow:hidden}
.cairn-progress-bar{position:absolute;left:0;top:0;bottom:0;background:var(--cairn-accent);border-radius:999px;animation:cairn-breathe 1.2s linear infinite}
.cairn-text{font-family:system-ui,"IBM Plex Sans",sans-serif;font-size:14px;color:var(--cairn-fg);line-height:1.4;overflow-wrap:anywhere}
.cairn-detail{font-family:ui-monospace,"JetBrains Mono","IBM Plex Mono",monospace;font-size:12px;color:var(--cairn-muted);line-height:1.4;overflow-wrap:anywhere}
.cairn-status-bar{display:flex;align-items:center;gap:8px}
.cairn-dot{width:8px;height:8px;border-radius:50%;background:var(--cairn-accent);animation:cairn-pulse 2s ease-in-out infinite}
.is-idle .cairn-dot{background:var(--cairn-muted)}
.is-error .cairn-dot{background:var(--cairn-destructive)}
.is-done .cairn-dot{background:var(--cairn-accent)}
@media (prefers-reduced-motion:reduce){.cairn-overlay,.cairn-progress-bar,.cairn-dot{animation:none}.cairn-progress-bar{width:4%}}
.cairn-highlight{position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;border:2px solid var(--cairn-accent);border-radius:10px;box-shadow:0 0 0 2px rgba(34,197,94,.2)}
.cairn-highlight.is-error{border-color:var(--cairn-destructive);box-shadow:0 0 0 2px rgba(239,68,68,.2)}
.cairn-ref{position:absolute;top:-12px;right:-12px;background:var(--cairn-accent);color:#0F172A;font-size:11px;font-weight:700;padding:2px 6px;border-radius:999px;box-shadow:0 4px 6px rgba(0,0,0,.3);font-family:ui-monospace,"JetBrains Mono","IBM Plex Mono",monospace;line-height:1.2}
.cairn-highlight.is-error .cairn-ref{background:var(--cairn-destructive);color:#000}
@media (prefers-reduced-motion:reduce){.cairn-highlight{animation:none}}`;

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
  state?: OverlayState;
  detail?: string;
}): string {
  const { text, detail } = opts;
  const state = normalizeState(opts.state);
  const statusLabel = STATE_LABELS[state];
  const ariaBusy = state === "working" ? "true" : "false";
  const progress =
    state === "working"
      ? '<div class="cairn-progress"><div class="cairn-progress-bar"></div></div>'
      : "";
  const detailHtml =
    detail && detail.length > 0
      ? `<div class="cairn-detail">${escapeText(truncateText(detail, 80))}</div>`
      : "";
  return (
    `<div class="cairn-overlay is-${state}" data-ego-overlay="status" role="status" aria-live="polite" aria-atomic="true" aria-busy="${ariaBusy}" aria-label="${escapeText(statusLabel)}">` +
    progress +
    `<div class="cairn-text">${escapeText(truncateText(text, 120))}</div>` +
    detailHtml +
    '<div class="cairn-status-bar"><div class="cairn-dot"></div></div>' +
    "</div>"
  );
}

export function highlightHtml(opts: {
  ref: string;
  state?: OverlayState;
}): string {
  const ref = opts.ref || "";
  if (!/^@?\d+$/.test(ref)) throw new Error("Invalid ref: must be @N or N");
  const cleanRef = ref.startsWith("@") ? ref : "@" + ref;
  const errorClass = opts.state === "error" ? " is-error" : "";
  return `<div class="cairn-highlight${errorClass}" data-ego-overlay-mark="highlight" data-ref="${cleanRef}"><span class="cairn-ref">${cleanRef}</span></div>`;
}
