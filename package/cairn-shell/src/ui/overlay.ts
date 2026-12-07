export type ThemeChoice =
  | "system"
  | "dark"
  | "light"
  | "aurora"
  | "amber"
  | "crimson"
  | "paper";
export type ResolvedTheme = Exclude<ThemeChoice, "system">;
export type SpaceStatus = "idle" | "planning" | "acting" | "handoff";
export type OverlayKind =
  | "none"
  | "menu"
  | "spaces"
  | "downloads"
  | "bookmarks"
  | "history"
  | "find"
  | "about";

export interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TabSummary {
  tabId: string;
  targetId?: string;
  spaceId: string;
  title: string;
  url: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  audible: boolean;
  muted: boolean;
  active: boolean;
  bookmarked: boolean;
  zoomFactor: number;
}

export interface SpaceSummary {
  spaceId: string;
  name: string;
  isolation: "shared" | "ephemeral" | "profile";
  status: SpaceStatus;
  reason?: string;
  tabCount: number;
}

export interface DownloadSummary {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted" | "blocked";
  startedAt: number;
}

export interface BookmarkItem {
  url: string;
  title: string;
  createdAt: number;
}

export interface HistoryItem {
  url: string;
  title: string;
  visitedAt: number;
}

export interface ShellState {
  version: string;
  chromeVersion: string;
  electronVersion: string;
  theme: ThemeChoice;
  resolvedTheme: ResolvedTheme;
  activeSpaceId: string;
  activeTabId: string | null;
  activeOverlay: OverlayKind;
  overlayAnchor?: AnchorRect;
  windowMaximized: boolean;
  fullscreen: boolean;
  canReopenClosedTab: boolean;
  spaces: SpaceSummary[];
  tabs: TabSummary[];
  downloads: DownloadSummary[];
  bookmarks: BookmarkItem[];
  findState: {
    active: boolean;
    text: string;
    activeMatchOrdinal: number;
    matches: number;
  };
}

interface CairnShellAPI {
  getState(): Promise<ShellState>;
  onState(cb: (state: ShellState) => void): () => void;
  newTab(url?: string, spaceId?: string): Promise<unknown>;
  newWindow(url?: string): Promise<unknown>;
  newIsolatedSpace(): Promise<unknown>;
  reopenClosedTab(): Promise<unknown>;
  setSpace(spaceId: string): Promise<unknown>;
  navigate(input: string): Promise<unknown>;
  openHome(view?: string): Promise<unknown>;
  openOverlay(kind: OverlayKind, anchor?: AnchorRect): Promise<unknown>;
  closeOverlay(): Promise<unknown>;
  setTheme(theme: ThemeChoice): Promise<unknown>;
  setZoom(action: "in" | "out" | "reset"): Promise<unknown>;
  toggleFullscreen(): Promise<unknown>;
  findInPage(
    text: string,
    opts?: { forward?: boolean; findNext?: boolean },
  ): Promise<unknown>;
  stopFindInPage(): Promise<unknown>;
  printPage(): Promise<unknown>;
  openDevTools(): Promise<unknown>;
  openInSystemChrome(url?: string): Promise<unknown>;
  toggleBookmark(): Promise<unknown>;
  getBookmarks(): Promise<BookmarkItem[]>;
  removeBookmark(url: string): Promise<unknown>;
  getHistory(query?: string): Promise<HistoryItem[]>;
  clearHistory(): Promise<unknown>;
  getDownloads(): Promise<DownloadSummary[]>;
  openDownload(id: string): Promise<unknown>;
  showDownloadInFolder(id: string): Promise<unknown>;
}

function shellApi(): CairnShellAPI | undefined {
  return (window as unknown as { cairnShell?: CairnShellAPI }).cairnShell;
}

const SVG_NS = "http://www.w3.org/2000/svg";

const THEME_OPTIONS: Array<{
  choice: ThemeChoice;
  label: string;
  orbClass: string;
}> = [
  { choice: "system", label: "System Auto", orbClass: "orb-system" },
  { choice: "dark", label: "Obsidian", orbClass: "orb-dark" },
  { choice: "light", label: "Alabaster", orbClass: "orb-light" },
  { choice: "aurora", label: "Aurora", orbClass: "orb-aurora" },
  { choice: "amber", label: "Noir Gold", orbClass: "orb-amber" },
  { choice: "crimson", label: "Velvet Rose", orbClass: "orb-crimson" },
  { choice: "paper", label: "Sandstone", orbClass: "orb-paper" },
];

type SvgSpec = Array<{
  tag: "path" | "rect" | "circle" | "line";
  attrs: Record<string, string>;
}>;

function createSvg(viewBox: string, specs: SvgSpec, size = 15): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const item of specs) {
    const el = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

function makeWaystoneLogo(size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  const rect = document.createElementNS(SVG_NS, "rect");
  rect.setAttribute("x", "1.5");
  rect.setAttribute("y", "1.5");
  rect.setAttribute("width", "21");
  rect.setAttribute("height", "21");
  rect.setAttribute("rx", "6");
  rect.setAttribute("fill", "var(--shell-surface)");
  rect.setAttribute("stroke", "var(--shell-border)");
  rect.setAttribute("stroke-width", "1.25");

  const beacon = document.createElementNS(SVG_NS, "path");
  beacon.setAttribute("d", "M12 4.5L13.2 6L12 7.5L10.8 6Z");
  beacon.setAttribute("fill", "var(--shell-accent)");

  const mid = document.createElementNS(SVG_NS, "path");
  mid.setAttribute("d", "M12 8.2L9.2 11.4L9.6 12.6L14.4 12.6L14.8 11.4Z");
  mid.setAttribute("fill", "var(--shell-text)");
  mid.setAttribute("opacity", "0.92");

  const seam = document.createElementNS(SVG_NS, "line");
  seam.setAttribute("x1", "7.2");
  seam.setAttribute("y1", "14.3");
  seam.setAttribute("x2", "16.8");
  seam.setAttribute("y2", "14.3");
  seam.setAttribute("stroke", "var(--shell-accent)");
  seam.setAttribute("stroke-width", "1.75");
  seam.setAttribute("stroke-linecap", "round");

  const base = document.createElementNS(SVG_NS, "path");
  base.setAttribute("d", "M7.6 16.1L16.4 16.1L17.2 19.3L6.8 19.3Z");
  base.setAttribute("fill", "var(--shell-muted)");
  base.setAttribute("opacity", "0.85");

  svg.append(rect, beacon, mid, seam, base);
  return svg;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

function formatTimestamp(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function themeLabelFor(choice: ThemeChoice): string {
  return THEME_OPTIONS.find((t) => t.choice === choice)?.label ?? choice;
}

function spaceStatusLabel(status: SpaceStatus): string {
  if (status === "planning") return "Planning";
  if (status === "acting") return "Acting";
  if (status === "handoff") return "HandOff";
  return "Idle";
}

const backdrop = document.getElementById("overlay-backdrop") as HTMLDivElement;

let currentState: ShellState | null = null;
let mountedKind: OverlayKind = "none";
let findCountEl: HTMLSpanElement | null = null;
let findInputEl: HTMLInputElement | null = null;
let bookmarksListEl: HTMLDivElement | null = null;
let bookmarksQuery = "";
let bookmarksCache: BookmarkItem[] = [];
let historyListEl: HTMLDivElement | null = null;
let historyQuery = "";
let historyCache: HistoryItem[] = [];
let downloadsListEl: HTMLDivElement | null = null;
let menuZoomResetBtn: HTMLButtonElement | null = null;
let menuReopenBtn: HTMLButtonElement | null = null;
let menuThemeMetaEl: HTMLSpanElement | null = null;
let menuOrbButtons: HTMLButtonElement[] = [];

function closeAndRun(fn: () => Promise<unknown> | void): void {
  Promise.resolve(fn()).finally(() => {
    void shellApi()?.closeOverlay();
  });
}

function makeMenuItem(opts: {
  id?: string;
  label: string;
  shortcut?: string;
  badge?: string;
  disabled?: boolean;
  icon: SvgSpec;
  onClick: () => void;
}): HTMLButtonElement {
  const btn = el("button", "menu-item");
  btn.type = "button";
  btn.setAttribute("role", "menuitem");
  if (opts.id) btn.id = opts.id;
  if (opts.disabled) btn.disabled = true;

  const main = el("span", "menu-item-main");
  main.append(createSvg("0 0 16 16", opts.icon), el("span", undefined, opts.label));
  btn.appendChild(main);

  if (opts.badge) {
    btn.appendChild(el("span", "menu-count-pill", opts.badge));
  } else if (opts.shortcut) {
    btn.appendChild(el("kbd", "menu-kbd", opts.shortcut));
  }

  btn.addEventListener("click", opts.onClick);
  return btn;
}

function buildMenuPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-menu");
  card.setAttribute("role", "menu");
  card.setAttribute("aria-label", "Cairn Browser Menu");

  const activeSpace =
    state.spaces.find((s) => s.spaceId === state.activeSpaceId) ?? state.spaces[0];
  const activeTab =
    state.tabs.find((t) => t.tabId === state.activeTabId) ??
    state.tabs.find((t) => t.active);

  const brandHead = el("div", "menu-brand-head");
  const brandLeft = el("div", "menu-brand-left");
  brandLeft.append(
    makeWaystoneLogo(20),
    el("span", "menu-brand-title", "Cairn"),
    el("span", "version-badge", `v${state.version || "1.8.0"}`),
  );

  const statusChip = el("span", "status-chip");
  const statusDot = el("span", "space-dot");
  statusDot.dataset.status = activeSpace?.status || "idle";
  statusChip.append(
    statusDot,
    el("span", undefined, spaceStatusLabel(activeSpace?.status || "idle")),
  );
  brandHead.append(brandLeft, statusChip);
  card.appendChild(brandHead);

  // 7-Orb Studio Theme Strip
  const themeSection = el("div", "menu-section");
  const themeHead = el("div", "menu-head");
  menuThemeMetaEl = el("span", "menu-meta", themeLabelFor(state.theme));
  menuThemeMetaEl.id = "menu-theme-meta";
  themeHead.append(el("span", "menu-label", "Studio Theme"), menuThemeMetaEl);
  themeSection.appendChild(themeHead);

  const orbs = el("div", "theme-orbs");
  orbs.setAttribute("role", "group");
  orbs.setAttribute("aria-label", "Studio Theme");
  menuOrbButtons = [];

  for (const opt of THEME_OPTIONS) {
    const orbBtn = el("button", "theme-orb");
    orbBtn.type = "button";
    orbBtn.dataset.themeChoice = opt.choice;
    orbBtn.setAttribute("aria-label", `Theme: ${opt.label}`);
    orbBtn.title = opt.label;
    orbBtn.setAttribute("aria-pressed", state.theme === opt.choice ? "true" : "false");
    const dot = el("span", `orb-dot ${opt.orbClass}`);
    dot.setAttribute("aria-hidden", "true");
    orbBtn.appendChild(dot);
    orbBtn.addEventListener("click", () => {
      void shellApi()?.setTheme(opt.choice);
    });
    orbs.appendChild(orbBtn);
    menuOrbButtons.push(orbBtn);
  }
  themeSection.appendChild(orbs);
  card.appendChild(themeSection);
  card.appendChild(el("div", "menu-sep"));

  // Section 1: Tabs & Spaces
  const s1 = el("div", "menu-section");
  s1.appendChild(
    makeMenuItem({
      id: "menu-new-tab",
      label: "New Tab",
      shortcut: "Ctrl+T",
      icon: [{ tag: "path", attrs: { d: "M8 3v10M3 8h10" } }],
      onClick: () => closeAndRun(() => shellApi()?.newTab()),
    }),
  );
  s1.appendChild(
    makeMenuItem({
      id: "menu-new-window",
      label: "New Window",
      shortcut: "Ctrl+N",
      icon: [
        { tag: "rect", attrs: { x: "2.25", y: "3", width: "11.5", height: "10", rx: "2" } },
        { tag: "path", attrs: { d: "M2.25 6h11.5" } },
      ],
      onClick: () => closeAndRun(() => shellApi()?.newWindow()),
    }),
  );
  s1.appendChild(
    makeMenuItem({
      id: "menu-new-space",
      label: "New Isolated TaskSpace",
      icon: [
        { tag: "rect", attrs: { x: "2.5", y: "2.5", width: "4.5", height: "4.5", rx: "1.2" } },
        { tag: "rect", attrs: { x: "9", y: "2.5", width: "4.5", height: "4.5", rx: "1.2" } },
        { tag: "rect", attrs: { x: "2.5", y: "9", width: "4.5", height: "4.5", rx: "1.2" } },
        { tag: "path", attrs: { d: "M11.25 9.25v4M9.25 11.25h4" } },
      ],
      onClick: () => closeAndRun(() => shellApi()?.newIsolatedSpace()),
    }),
  );
  menuReopenBtn = makeMenuItem({
    id: "menu-reopen-tab",
    label: "Reopen Closed Tab",
    shortcut: "Ctrl+Shift+T",
    disabled: !state.canReopenClosedTab,
    icon: [
      { tag: "path", attrs: { d: "M3.5 7.5a4.75 4.75 0 1 1 1.4 3.4" } },
      { tag: "path", attrs: { d: "M3.5 4.5v3h3" } },
    ],
    onClick: () => closeAndRun(() => shellApi()?.reopenClosedTab()),
  });
  s1.appendChild(menuReopenBtn);
  card.appendChild(s1);
  card.appendChild(el("div", "menu-sep"));

  // Section 2: Browser Essentials
  const s2 = el("div", "menu-section");
  s2.appendChild(
    makeMenuItem({
      id: "menu-bookmarks",
      label: "Bookmarks",
      badge: state.bookmarks.length > 0 ? String(state.bookmarks.length) : undefined,
      icon: [
        {
          tag: "path",
          attrs: {
            d: "M8 2.2L9.75 5.65L13.6 6.2L10.8 8.95L11.45 12.8L8 10.95L4.55 12.8L5.2 8.95L2.4 6.2L6.25 5.65Z",
          },
        },
      ],
      onClick: () => void shellApi()?.openOverlay("bookmarks"),
    }),
  );
  s2.appendChild(
    makeMenuItem({
      id: "menu-history",
      label: "History",
      shortcut: "Ctrl+H",
      icon: [
        { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5" } },
        { tag: "path", attrs: { d: "M8 4.75V8.25L10.5 9.75" } },
      ],
      onClick: () => void shellApi()?.openOverlay("history"),
    }),
  );
  s2.appendChild(
    makeMenuItem({
      id: "menu-downloads",
      label: "Downloads",
      shortcut: "Ctrl+J",
      badge: state.downloads.length > 0 ? String(state.downloads.length) : undefined,
      icon: [
        { tag: "path", attrs: { d: "M8 2.5v7.75M5.25 7.75L8 10.5L10.75 7.75" } },
        { tag: "path", attrs: { d: "M3 13h10" } },
      ],
      onClick: () => void shellApi()?.openOverlay("downloads"),
    }),
  );
  s2.appendChild(
    makeMenuItem({
      id: "menu-find",
      label: "Find in Page",
      shortcut: "Ctrl+F",
      icon: [
        { tag: "circle", attrs: { cx: "7", cy: "7", r: "4.25" } },
        { tag: "path", attrs: { d: "M10.25 10.25L13.5 13.5" } },
      ],
      onClick: () => void shellApi()?.openOverlay("find"),
    }),
  );

  // Inline Zoom Row
  const zoomRow = el("div", "menu-zoom-row");
  const zoomLabel = el("span", "menu-zoom-label");
  zoomLabel.append(
    createSvg("0 0 16 16", [
      { tag: "circle", attrs: { cx: "7", cy: "7", r: "4.5" } },
      { tag: "path", attrs: { d: "M10.5 10.5L13.5 13.5M5.25 7h3.5" } },
    ]),
    el("span", undefined, "Zoom"),
  );
  const zoomCtrls = el("div", "zoom-controls");
  const zoomOutBtn = el("button", "zoom-ctrl-btn", "-");
  zoomOutBtn.id = "menu-zoom-out";
  zoomOutBtn.type = "button";
  zoomOutBtn.setAttribute("aria-label", "Zoom out");
  zoomOutBtn.addEventListener("click", () => void shellApi()?.setZoom("out"));

  const zoomPct = Math.round((activeTab?.zoomFactor ?? 1) * 100);
  menuZoomResetBtn = el("button", "zoom-ctrl-btn", `${zoomPct}%`);
  menuZoomResetBtn.id = "menu-zoom-reset";
  menuZoomResetBtn.type = "button";
  menuZoomResetBtn.setAttribute("aria-label", "Reset zoom");
  menuZoomResetBtn.addEventListener("click", () => void shellApi()?.setZoom("reset"));

  const zoomInBtn = el("button", "zoom-ctrl-btn", "+");
  zoomInBtn.id = "menu-zoom-in";
  zoomInBtn.type = "button";
  zoomInBtn.setAttribute("aria-label", "Zoom in");
  zoomInBtn.addEventListener("click", () => void shellApi()?.setZoom("in"));

  const fullBtn = el("button", "zoom-ctrl-btn", "F11");
  fullBtn.id = "menu-fullscreen-btn";
  fullBtn.type = "button";
  fullBtn.title = "Toggle Fullscreen (F11)";
  fullBtn.setAttribute("aria-label", "Toggle Fullscreen");
  fullBtn.addEventListener("click", () =>
    closeAndRun(() => shellApi()?.toggleFullscreen()),
  );

  zoomCtrls.append(zoomOutBtn, menuZoomResetBtn, zoomInBtn, fullBtn);
  zoomRow.append(zoomLabel, zoomCtrls);
  s2.appendChild(zoomRow);

  s2.appendChild(
    makeMenuItem({
      id: "menu-print",
      label: "Print / Save PDF",
      shortcut: "Ctrl+P",
      icon: [
        { tag: "path", attrs: { d: "M4.5 5.5V2.5h7v3" } },
        { tag: "rect", attrs: { x: "2.5", y: "5.5", width: "11", height: "5.5", rx: "1.4" } },
        { tag: "path", attrs: { d: "M4.5 9.5h7v4h-7Z" } },
      ],
      onClick: () => closeAndRun(() => shellApi()?.printPage()),
    }),
  );
  card.appendChild(s2);
  card.appendChild(el("div", "menu-sep"));

  // Section 3: Cairn & Engine
  const s3 = el("div", "menu-section");
  s3.appendChild(
    makeMenuItem({
      id: "menu-command-deck",
      label: "Agent-OS Command Deck",
      icon: [
        { tag: "rect", attrs: { x: "2.5", y: "2.5", width: "4.5", height: "4.5", rx: "1.1" } },
        { tag: "rect", attrs: { x: "9", y: "2.5", width: "4.5", height: "4.5", rx: "1.1" } },
        { tag: "rect", attrs: { x: "2.5", y: "9", width: "4.5", height: "4.5", rx: "1.1" } },
        { tag: "rect", attrs: { x: "9", y: "9", width: "4.5", height: "4.5", rx: "1.1" } },
      ],
      onClick: () => closeAndRun(() => shellApi()?.openHome("overview")),
    }),
  );
  s3.appendChild(
    makeMenuItem({
      id: "menu-devtools",
      label: "Developer Tools",
      shortcut: "F12",
      icon: [
        { tag: "path", attrs: { d: "M5.5 4.75L2.5 8L5.5 11.25" } },
        { tag: "path", attrs: { d: "M10.5 4.75L13.5 8L10.5 11.25" } },
        { tag: "path", attrs: { d: "M9 3.5L7 12.5" } },
      ],
      onClick: () => closeAndRun(() => shellApi()?.openDevTools()),
    }),
  );
  s3.appendChild(
    makeMenuItem({
      id: "menu-system-chrome",
      label: "Open in System Chrome",
      icon: [
        { tag: "path", attrs: { d: "M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" } },
        { tag: "path", attrs: { d: "M9 2.5h4.5V7" } },
        { tag: "path", attrs: { d: "M7.5 8.5L13.5 2.5" } },
      ],
      onClick: () =>
        closeAndRun(() => shellApi()?.openInSystemChrome(activeTab?.url)),
    }),
  );
  s3.appendChild(
    makeMenuItem({
      id: "menu-about",
      label: "About Cairn",
      icon: [
        { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5" } },
        { tag: "path", attrs: { d: "M8 7.25V11.25" } },
        { tag: "circle", attrs: { cx: "8", cy: "5", r: "0.5" } },
      ],
      onClick: () => void shellApi()?.openOverlay("about"),
    }),
  );
  card.appendChild(s3);
  card.appendChild(el("div", "menu-sep"));
  card.appendChild(el("div", "menu-footer", "Cairn Native Shell · Local-only"));

  return card;
}

function buildSpacesPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-spaces");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "TaskSpaces");

  if (state.overlayAnchor) {
    const left = Math.max(
      10,
      Math.min(state.overlayAnchor.x, Math.max(10, window.innerWidth - 332)),
    );
    card.style.left = `${left}px`;
  }

  const head = el("div", "panel-header");
  head.append(
    el("h2", "panel-title", "TaskSpaces"),
    el("span", "version-badge", `${state.spaces.length}`),
  );
  card.appendChild(head);

  const list = el("div", "panel-list");
  for (const space of state.spaces) {
    const row = el("button", "space-row");
    row.type = "button";
    row.setAttribute(
      "aria-current",
      space.spaceId === state.activeSpaceId ? "true" : "false",
    );

    const main = el("div", "space-row-main");
    const dot = el("span", "space-dot");
    dot.dataset.status = space.status;

    const textCol = el("div", "space-row-text");
    textCol.appendChild(el("span", "space-row-name", space.name || space.spaceId));
    if (space.reason) {
      textCol.appendChild(el("span", "space-row-reason", space.reason));
    }
    main.append(dot, textCol);

    const meta = el("div", "space-row-meta");
    meta.append(
      el("span", "iso-pill", space.isolation),
      el("span", "tab-count-text", `${space.tabCount}t`),
    );

    row.append(main, meta);
    row.addEventListener("click", () => {
      closeAndRun(() => shellApi()?.setSpace(space.spaceId));
    });
    list.appendChild(row);
  }
  card.appendChild(list);

  const sep = el("div", "menu-sep");
  card.appendChild(sep);

  const newBtn = el("button", "primary-btn", "+ New Isolated TaskSpace");
  newBtn.id = "spaces-new-btn";
  newBtn.type = "button";
  newBtn.addEventListener("click", () => {
    closeAndRun(() => shellApi()?.newIsolatedSpace());
  });
  card.appendChild(newBtn);

  return card;
}

function formatFindCount(state: ShellState): string {
  const { text, activeMatchOrdinal, matches } = state.findState;
  if (!text) return "0 / 0";
  return `${matches > 0 ? activeMatchOrdinal : 0} / ${matches}`;
}

function buildFindPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-find");
  card.setAttribute("role", "search");
  card.setAttribute("aria-label", "Find in Page");

  const input = el("input", "find-input");
  input.id = "find-input";
  input.type = "text";
  input.placeholder = "Find in page...";
  input.setAttribute("aria-label", "Find in page");
  input.value = state.findState.text || "";
  findInputEl = input;

  const count = el("span", "find-count", formatFindCount(state));
  count.id = "find-count";
  findCountEl = count;

  const prevBtn = el("button", "find-nav-btn");
  prevBtn.id = "find-prev-btn";
  prevBtn.type = "button";
  prevBtn.setAttribute("aria-label", "Previous match");
  prevBtn.title = "Previous match (Shift+Enter)";
  prevBtn.appendChild(
    createSvg("0 0 16 16", [{ tag: "path", attrs: { d: "M4 10l4-4 4 4" } }], 14),
  );

  const nextBtn = el("button", "find-nav-btn");
  nextBtn.id = "find-next-btn";
  nextBtn.type = "button";
  nextBtn.setAttribute("aria-label", "Next match");
  nextBtn.title = "Next match (Enter)";
  nextBtn.appendChild(
    createSvg("0 0 16 16", [{ tag: "path", attrs: { d: "M4 6l4 4 4-4" } }], 14),
  );

  const closeBtn = el("button", "find-nav-btn");
  closeBtn.id = "find-close-btn";
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close find bar");
  closeBtn.title = "Close (Esc)";
  closeBtn.appendChild(
    createSvg(
      "0 0 16 16",
      [{ tag: "path", attrs: { d: "M4 4l8 8M12 4l-8 8" } }],
      14,
    ),
  );

  input.addEventListener("input", () => {
    void shellApi()?.findInPage(input.value, {
      forward: true,
      findNext: false,
    });
  });

  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      if (!input.value) return;
      void shellApi()?.findInPage(input.value, {
        forward: !ev.shiftKey,
        findNext: true,
      });
    }
  });

  prevBtn.addEventListener("click", () => {
    if (!input.value) return;
    void shellApi()?.findInPage(input.value, {
      forward: false,
      findNext: true,
    });
  });

  nextBtn.addEventListener("click", () => {
    if (!input.value) return;
    void shellApi()?.findInPage(input.value, {
      forward: true,
      findNext: true,
    });
  });

  closeBtn.addEventListener("click", () => {
    void shellApi()?.stopFindInPage();
  });

  card.append(input, count, prevBtn, nextBtn, closeBtn);
  queueMicrotask(() => {
    input.focus();
    input.select();
  });
  return card;
}

function renderBookmarksList(): void {
  if (!bookmarksListEl) return;
  const q = bookmarksQuery.trim().toLowerCase();
  const filtered = q
    ? bookmarksCache.filter(
        (b) =>
          (b.title || "").toLowerCase().includes(q) ||
          b.url.toLowerCase().includes(q),
      )
    : bookmarksCache;

  bookmarksListEl.replaceChildren();
  if (filtered.length === 0) {
    bookmarksListEl.appendChild(el("div", "drawer-empty", "No matching bookmarks"));
    return;
  }

  for (const item of filtered) {
    const row = el("div", "drawer-item");
    const link = el("button", "drawer-item-link");
    link.type = "button";
    link.append(
      el("span", "drawer-item-title", item.title || item.url),
      el("span", "drawer-item-sub", item.url),
    );
    link.addEventListener("click", () => {
      closeAndRun(() => shellApi()?.navigate(item.url));
    });

    const delBtn = el("button", "find-nav-btn");
    delBtn.type = "button";
    delBtn.setAttribute("aria-label", `Remove bookmark ${item.title || item.url}`);
    delBtn.appendChild(
      createSvg(
        "0 0 16 16",
        [{ tag: "path", attrs: { d: "M4 4l8 8M12 4l-8 8" } }],
        13,
      ),
    );
    delBtn.addEventListener("click", () => {
      void shellApi()?.removeBookmark(item.url).then(() => {
        bookmarksCache = bookmarksCache.filter((b) => b.url !== item.url);
        renderBookmarksList();
      });
    });

    row.append(link, delBtn);
    bookmarksListEl.appendChild(row);
  }
}

function buildBookmarksPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-drawer");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Bookmarks");

  const activeTab =
    state.tabs.find((t) => t.tabId === state.activeTabId) ??
    state.tabs.find((t) => t.active);

  const head = el("div", "panel-header");
  head.appendChild(el("h2", "panel-title", "Bookmarks"));

  const toggleBtn = el(
    "button",
    "mini-btn",
    activeTab?.bookmarked ? "Remove Current" : "+ Bookmark Page",
  );
  toggleBtn.id = "bookmarks-toggle-current";
  toggleBtn.type = "button";
  toggleBtn.addEventListener("click", () => {
    const api = shellApi();
    if (!api) return;
    void api.toggleBookmark().then(async () => {
      if (api.getBookmarks) {
        bookmarksCache = await api.getBookmarks();
        renderBookmarksList();
      }
    });
  });
  head.appendChild(toggleBtn);
  card.appendChild(head);

  const search = el("input", "search-input");
  search.id = "bookmarks-search";
  search.type = "search";
  search.placeholder = "Filter bookmarks...";
  search.setAttribute("aria-label", "Filter bookmarks");
  search.value = bookmarksQuery;
  search.addEventListener("input", () => {
    bookmarksQuery = search.value;
    renderBookmarksList();
  });
  card.appendChild(search);

  bookmarksListEl = el("div", "panel-list");
  bookmarksListEl.id = "bookmarks-list";
  card.appendChild(bookmarksListEl);

  bookmarksCache = state.bookmarks || [];
  renderBookmarksList();

  void shellApi()?.getBookmarks?.().then((items) => {
    if (Array.isArray(items) && mountedKind === "bookmarks") {
      bookmarksCache = items;
      renderBookmarksList();
    }
  });

  queueMicrotask(() => search.focus());
  return card;
}

function renderHistoryList(): void {
  if (!historyListEl) return;
  historyListEl.replaceChildren();
  if (historyCache.length === 0) {
    historyListEl.appendChild(el("div", "drawer-empty", "No browsing history"));
    return;
  }

  for (const item of historyCache) {
    const row = el("div", "drawer-item");
    const link = el("button", "drawer-item-link");
    link.type = "button";
    link.append(
      el("span", "drawer-item-title", item.title || item.url),
      el("span", "drawer-item-sub", item.url),
    );
    link.addEventListener("click", () => {
      closeAndRun(() => shellApi()?.navigate(item.url));
    });

    const time = el("span", "tab-count-text", formatTimestamp(item.visitedAt));
    row.append(link, time);
    historyListEl.appendChild(row);
  }
}

function buildHistoryPanel(): HTMLElement {
  const card = el("div", "overlay-card panel-drawer");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "History");

  const head = el("div", "panel-header");
  head.appendChild(el("h2", "panel-title", "History"));

  const clearBtn = el("button", "mini-btn", "Clear History");
  clearBtn.id = "history-clear-btn";
  clearBtn.type = "button";
  clearBtn.addEventListener("click", () => {
    void shellApi()?.clearHistory().then(() => {
      historyCache = [];
      renderHistoryList();
    });
  });
  head.appendChild(clearBtn);
  card.appendChild(head);

  const search = el("input", "search-input");
  search.id = "history-search";
  search.type = "search";
  search.placeholder = "Search history...";
  search.setAttribute("aria-label", "Search history");
  search.value = historyQuery;
  search.addEventListener("input", () => {
    historyQuery = search.value;
    void shellApi()?.getHistory(historyQuery).then((items) => {
      if (mountedKind === "history") {
        historyCache = Array.isArray(items) ? items : [];
        renderHistoryList();
      }
    });
  });
  card.appendChild(search);

  historyListEl = el("div", "panel-list");
  historyListEl.id = "history-list";
  card.appendChild(historyListEl);

  void shellApi()?.getHistory(historyQuery).then((items) => {
    if (mountedKind === "history") {
      historyCache = Array.isArray(items) ? items : [];
      renderHistoryList();
    }
  });

  queueMicrotask(() => search.focus());
  return card;
}

function renderDownloadsList(downloads: DownloadSummary[]): void {
  if (!downloadsListEl) return;
  downloadsListEl.replaceChildren();
  if (downloads.length === 0) {
    downloadsListEl.appendChild(el("div", "drawer-empty", "No downloads yet"));
    return;
  }

  for (const dl of downloads) {
    const card = el("div", "dl-item");
    const head = el("div", "dl-head");
    head.appendChild(el("span", "dl-name", dl.filename || "download"));
    const badge = el("span", "dl-state", dl.state);
    badge.dataset.state = dl.state;
    head.appendChild(badge);
    card.appendChild(head);

    if (dl.state === "progressing") {
      const bar = el("div", "dl-bar");
      const fill = el("div", "dl-bar-fill");
      const pct =
        dl.totalBytes > 0
          ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100))
          : 25;
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      card.appendChild(bar);
    }

    const actions = el("div", "dl-actions");
    const bytesText =
      dl.totalBytes > 0
        ? `${formatBytes(dl.receivedBytes)} / ${formatBytes(dl.totalBytes)}`
        : formatBytes(dl.receivedBytes);
    actions.appendChild(el("span", "dl-bytes", bytesText));

    const btnGroup = el("div", "dl-btn-group");
    if (dl.state === "completed") {
      const openBtn = el("button", "mini-btn", "Open");
      openBtn.type = "button";
      openBtn.addEventListener("click", () => {
        void shellApi()?.openDownload(dl.id);
      });
      btnGroup.appendChild(openBtn);
    }
    if (dl.savePath) {
      const folderBtn = el("button", "mini-btn", "Show in Folder");
      folderBtn.type = "button";
      folderBtn.addEventListener("click", () => {
        void shellApi()?.showDownloadInFolder(dl.id);
      });
      btnGroup.appendChild(folderBtn);
    }
    actions.appendChild(btnGroup);
    card.appendChild(actions);
    downloadsListEl.appendChild(card);
  }
}

function buildDownloadsPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-drawer");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Downloads");

  const head = el("div", "panel-header");
  head.append(
    el("h2", "panel-title", "Downloads"),
    el("span", "version-badge", String(state.downloads.length)),
  );
  card.appendChild(head);

  downloadsListEl = el("div", "panel-list");
  downloadsListEl.id = "downloads-list";
  card.appendChild(downloadsListEl);
  renderDownloadsList(state.downloads || []);

  void shellApi()?.getDownloads?.().then((items) => {
    if (Array.isArray(items) && mountedKind === "downloads") {
      renderDownloadsList(items);
    }
  });

  return card;
}

function buildAboutPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-about");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "About Cairn");

  card.appendChild(makeWaystoneLogo(48));

  const titleRow = el("div", "about-title-row");
  titleRow.append(
    el("h2", "about-name", "Cairn"),
    el("span", "version-badge", `v${state.version || "1.8.0"}`),
  );
  card.appendChild(titleRow);

  card.appendChild(
    el(
      "p",
      "about-summary",
      "Zero-Trust AI-Native Desktop Browser · Local-only Command Deck & Isolated TaskSpaces",
    ),
  );

  const specs = el("dl", "about-specs");
  specs.append(
    el("dt", undefined, "Chromium Engine"),
    el("dd", undefined, state.chromeVersion || "Unknown"),
    el("dt", undefined, "Electron Shell"),
    el("dd", undefined, state.electronVersion || "Unknown"),
    el("dt", undefined, "Security Policy"),
    el("dd", undefined, "Local-only · Zero-Trust"),
  );
  card.appendChild(specs);

  const closeBtn = el("button", "ghost-btn", "Close");
  closeBtn.id = "about-close-btn";
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => {
    void shellApi()?.closeOverlay();
  });
  card.appendChild(closeBtn);

  return card;
}

function updateMountedPanel(state: ShellState): void {
  if (mountedKind === "menu") {
    if (menuThemeMetaEl) {
      menuThemeMetaEl.textContent = themeLabelFor(state.theme);
    }
    for (const btn of menuOrbButtons) {
      btn.setAttribute(
        "aria-pressed",
        btn.dataset.themeChoice === state.theme ? "true" : "false",
      );
    }
    const activeTab =
      state.tabs.find((t) => t.tabId === state.activeTabId) ??
      state.tabs.find((t) => t.active);
    if (menuZoomResetBtn) {
      menuZoomResetBtn.textContent = `${Math.round((activeTab?.zoomFactor ?? 1) * 100)}%`;
    }
    if (menuReopenBtn) {
      menuReopenBtn.disabled = !state.canReopenClosedTab;
    }
    return;
  }

  if (mountedKind === "find") {
    if (findCountEl) {
      findCountEl.textContent = formatFindCount(state);
    }
    if (
      findInputEl &&
      document.activeElement !== findInputEl &&
      state.findState.text !== findInputEl.value
    ) {
      findInputEl.value = state.findState.text;
    }
    return;
  }

  if (mountedKind === "downloads") {
    renderDownloadsList(state.downloads || []);
    return;
  }

  if (mountedKind === "bookmarks") {
    bookmarksCache = state.bookmarks || [];
    renderBookmarksList();
  }
}

function render(state: ShellState): void {
  currentState = state;
  document.documentElement.setAttribute("data-theme", state.resolvedTheme || "dark");

  const kind = state.activeOverlay || "none";
  backdrop.dataset.scrim = kind === "about" ? "true" : "false";

  if (kind === "none") {
    mountedKind = "none";
    findCountEl = null;
    findInputEl = null;
    bookmarksListEl = null;
    historyListEl = null;
    downloadsListEl = null;
    backdrop.replaceChildren();
    return;
  }

  if (mountedKind === kind && backdrop.firstElementChild) {
    updateMountedPanel(state);
    return;
  }

  mountedKind = kind;
  findCountEl = null;
  findInputEl = null;
  bookmarksListEl = null;
  historyListEl = null;
  downloadsListEl = null;
  menuZoomResetBtn = null;
  menuReopenBtn = null;
  menuThemeMetaEl = null;
  menuOrbButtons = [];

  let panel: HTMLElement;
  switch (kind) {
    case "menu":
      panel = buildMenuPanel(state);
      break;
    case "spaces":
      panel = buildSpacesPanel(state);
      break;
    case "find":
      panel = buildFindPanel(state);
      break;
    case "bookmarks":
      panel = buildBookmarksPanel(state);
      break;
    case "history":
      panel = buildHistoryPanel();
      break;
    case "downloads":
      panel = buildDownloadsPanel(state);
      break;
    case "about":
      panel = buildAboutPanel(state);
      break;
    default:
      backdrop.replaceChildren();
      return;
  }

  backdrop.replaceChildren(panel);
}

backdrop.addEventListener("mousedown", (ev) => {
  if (ev.target === backdrop) {
    if (currentState?.activeOverlay === "find") {
      void shellApi()?.stopFindInPage();
    } else {
      void shellApi()?.closeOverlay();
    }
  }
});

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    ev.preventDefault();
    if (currentState?.activeOverlay === "find") {
      void shellApi()?.stopFindInPage();
    } else {
      void shellApi()?.closeOverlay();
    }
  }
});

async function init(): Promise<void> {
  const api = shellApi();
  if (!api) return;
  try {
    const initial = await api.getState();
    render(initial);
  } catch {
    // Wait for first onState push if initial IPC races startup.
  }
  api.onState(render);
}

void init();
