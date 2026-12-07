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
  bookmarks: Array<{ url: string; title: string; createdAt: number }>;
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
  closeTab(tabId: string): Promise<unknown>;
  activateTab(tabId: string): Promise<unknown>;
  toggleMute(tabId: string): Promise<unknown>;
  navigate(input: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  goForward(): Promise<unknown>;
  reload(): Promise<unknown>;
  stop(): Promise<unknown>;
  openHome(view?: string): Promise<unknown>;
  openOverlay(kind: OverlayKind, anchor?: AnchorRect): Promise<unknown>;
  closeOverlay(): Promise<unknown>;
  setTheme(theme: ThemeChoice): Promise<unknown>;
  setZoom(action: "in" | "out" | "reset"): Promise<unknown>;
  toggleHandOff(): Promise<unknown>;
  toggleBookmark(): Promise<unknown>;
  windowAction(action: "minimize" | "maximize" | "close"): Promise<unknown>;
}

function shellApi(): CairnShellAPI | undefined {
  return (window as unknown as { cairnShell?: CairnShellAPI }).cairnShell;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const THEME_CYCLE: ResolvedTheme[] = [
  "dark",
  "light",
  "aurora",
  "amber",
  "crimson",
  "paper",
];

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing topbar element #${id}`);
  return el as T;
}

function createSvg(
  viewBox: string,
  paths: Array<{ tag: "path" | "rect" | "circle" | "line"; attrs: Record<string, string> }>,
  className?: string,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const item of paths) {
    const node = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

function rectOf(el: HTMLElement): AnchorRect {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

function classifyUrl(rawUrl: string): {
  mode: "cairn" | "https" | "http" | "local";
  label: string;
  displayUrl: string;
} {
  const url = (rawUrl || "").trim();
  if (
    !url ||
    url === "about:blank" ||
    url.startsWith("cairn://") ||
    url.startsWith("cairn-ui://") ||
    url.includes("/assets/home.html")
  ) {
    return {
      mode: "cairn",
      label: "Cairn",
      displayUrl: url.startsWith("cairn://") ? url : "",
    };
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") {
      return { mode: "https", label: "HTTPS", displayUrl: url };
    }
    if (parsed.protocol === "http:") {
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        if (parsed.pathname.includes("home") || parsed.searchParams.has("theme")) {
          return { mode: "cairn", label: "Cairn", displayUrl: "" };
        }
        return { mode: "local", label: "Local", displayUrl: url };
      }
      return { mode: "http", label: "HTTP", displayUrl: url };
    }
    if (parsed.protocol === "file:") {
      return { mode: "local", label: "File", displayUrl: url };
    }
  } catch {
    // Non-URL input falls back cleanly to local/search display.
  }
  return { mode: "local", label: "Local", displayUrl: url };
}

function makeChipIcon(mode: "cairn" | "https" | "http" | "local"): SVGSVGElement {
  if (mode === "https") {
    return createSvg("0 0 16 16", [
      { tag: "rect", attrs: { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.75" } },
      { tag: "path", attrs: { d: "M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" } },
    ]);
  }
  if (mode === "http") {
    return createSvg("0 0 16 16", [
      { tag: "path", attrs: { d: "M8 2.5L13.75 12.75H2.25Z" } },
      { tag: "line", attrs: { x1: "8", y1: "6.25", x2: "8", y2: "9.25" } },
      { tag: "circle", attrs: { cx: "8", cy: "11.1", r: "0.45", fill: "currentColor" } },
    ]);
  }
  if (mode === "cairn") {
    return createSvg("0 0 16 16", [
      { tag: "path", attrs: { d: "M8 2.25L12.5 6.5L11 13.25H5L3.5 6.5Z" } },
      { tag: "line", attrs: { x1: "5.25", y1: "9.25", x2: "10.75", y2: "9.25" } },
    ]);
  }
  return createSvg("0 0 16 16", [
    { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5" } },
    { tag: "path", attrs: { d: "M2.75 8H13.25M8 2.5a8.5 8.5 0 0 1 0 11M8 2.5a8.5 8.5 0 0 0 0 11" } },
  ]);
}

function makeReloadIcon(loading: boolean): SVGSVGElement {
  if (loading) {
    return createSvg("0 0 16 16", [
      { tag: "path", attrs: { d: "M3.75 3.75L12.25 12.25M12.25 3.75L3.75 12.25" } },
    ]);
  }
  return createSvg("0 0 16 16", [
    { tag: "path", attrs: { d: "M13 8A5 5 0 1 1 11.4 4.35" } },
    { tag: "path", attrs: { d: "M13 2.75V5.5H10.25" } },
  ]);
}

function makeMaximizeIcon(maximized: boolean): SVGSVGElement {
  if (maximized) {
    return createSvg("0 0 12 12", [
      { tag: "rect", attrs: { x: "2", y: "3.75", width: "6.25", height: "6.25", rx: "1.1" } },
      { tag: "path", attrs: { d: "M4 3.75V2.6c0-.45.35-.8.8-.8h4.6c.45 0 .8.35.8.8v4.6c0 .45-.35.8-.8.8H8.25" } },
    ]);
  }
  return createSvg("0 0 12 12", [
    { tag: "rect", attrs: { x: "2.25", y: "2.25", width: "7.5", height: "7.5", rx: "1.4" } },
  ]);
}

function makeAudioIcon(muted: boolean): SVGSVGElement {
  if (muted) {
    return createSvg("0 0 16 16", [
      { tag: "path", attrs: { d: "M2.75 6.25H5.5L9 3.25V12.75L5.5 9.75H2.75Z" } },
      { tag: "path", attrs: { d: "M11.25 6L14 10M14 6L11.25 10" } },
    ]);
  }
  return createSvg("0 0 16 16", [
    { tag: "path", attrs: { d: "M2.75 6.25H5.5L9 3.25V12.75L5.5 9.75H2.75Z" } },
    { tag: "path", attrs: { d: "M11.25 5.75a3.5 3.5 0 0 1 0 4.5M12.9 4.2a5.5 5.5 0 0 1 0 7.6" } },
  ]);
}

function makeTabFallbackIcon(url: string): SVGSVGElement {
  if (classifyUrl(url).mode === "cairn") {
    return createSvg(
      "0 0 16 16",
      [
        { tag: "path", attrs: { d: "M8 2L12.5 6.5L11 13.5H5L3.5 6.5Z" } },
        { tag: "line", attrs: { x1: "5.2", y1: "9.5", x2: "10.8", y2: "9.5" } },
      ],
      "tab-fallback-svg",
    );
  }
  return createSvg(
    "0 0 16 16",
    [
      { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.5" } },
      { tag: "path", attrs: { d: "M2.75 8H13.25M8 2.5a8 8 0 0 1 0 11M8 2.5a8 8 0 0 0 0 11" } },
    ],
    "tab-fallback-svg",
  );
}

function isSafeFaviconUrl(url: string | undefined): url is string {
  if (!url) return false;
  return (
    url.startsWith("https://") ||
    url.startsWith("http://") ||
    url.startsWith("data:image/")
  );
}

const homeEmblemBtn = byId<HTMLButtonElement>("home-emblem-btn");
const spacePill = byId<HTMLButtonElement>("space-pill");
const spaceDot = byId<HTMLSpanElement>("space-dot");
const spaceNameEl = byId<HTMLSpanElement>("space-name");
const spaceIsoEl = byId<HTMLSpanElement>("space-iso");
const tabStrip = byId<HTMLDivElement>("tab-strip");
const newTabBtn = byId<HTMLButtonElement>("new-tab-btn");
const winMinBtn = byId<HTMLButtonElement>("win-min-btn");
const winMaxBtn = byId<HTMLButtonElement>("win-max-btn");
const winCloseBtn = byId<HTMLButtonElement>("win-close-btn");
const navBackBtn = byId<HTMLButtonElement>("nav-back-btn");
const navForwardBtn = byId<HTMLButtonElement>("nav-forward-btn");
const navReloadBtn = byId<HTMLButtonElement>("nav-reload-btn");
const navHomeBtn = byId<HTMLButtonElement>("nav-home-btn");
const omniboxChip = byId<HTMLSpanElement>("omnibox-chip");
const omniboxChipLabel = byId<HTMLSpanElement>("omnibox-chip-label");
const omniboxInput = byId<HTMLInputElement>("omnibox-input");
const zoomBadge = byId<HTMLButtonElement>("zoom-badge");
const bookmarkBtn = byId<HTMLButtonElement>("bookmark-btn");
const bookmarkStarPath = document.getElementById("bookmark-star-path");
const handoffPill = byId<HTMLButtonElement>("handoff-pill");
const handoffDot = byId<HTMLSpanElement>("handoff-dot");
const handoffLabel = byId<HTMLSpanElement>("handoff-label");
const downloadsBtn = byId<HTMLButtonElement>("downloads-btn");
const dlProgressRing = document.getElementById("dl-progress-ring");
const dlRingFill = document.getElementById("dl-ring-fill");
const dlBadge = byId<HTMLSpanElement>("dl-badge");
const themeOrbBtn = byId<HTMLButtonElement>("theme-orb-btn");
const themeOrbDot = byId<HTMLSpanElement>("theme-orb-dot");
const cairnMenuBtn = byId<HTMLButtonElement>("cairn-menu-btn");

let latestState: ShellState | null = null;
let lastRenderedActiveUrl = "";
let omniboxEditing = false;

interface TabNodeRefs {
  root: HTMLDivElement;
  iconSlot: HTMLSpanElement;
  titleEl: HTMLSpanElement;
  audioBtn: HTMLButtonElement;
  closeBtn: HTMLButtonElement;
  lastFavicon: string;
  lastLoading: boolean;
  lastMode: string;
}

const tabNodes = new Map<string, TabNodeRefs>();

function createTabNode(tab: TabSummary): TabNodeRefs {
  const root = document.createElement("div");
  root.className = "tab-pill";
  root.setAttribute("role", "tab");
  root.tabIndex = 0;
  root.dataset.tabId = tab.tabId;

  const iconSlot = document.createElement("span");
  iconSlot.className = "tab-icon-slot";

  const titleEl = document.createElement("span");
  titleEl.className = "tab-title";

  const audioBtn = document.createElement("button");
  audioBtn.type = "button";
  audioBtn.className = "tab-audio-btn";
  audioBtn.hidden = true;
  audioBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const id = root.dataset.tabId;
    if (id) void shellApi()?.toggleMute(id);
  });

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "tab-close-btn";
  closeBtn.setAttribute("aria-label", "Close tab");
  closeBtn.title = "Close tab (Ctrl+W)";
  closeBtn.appendChild(
    createSvg("0 0 12 12", [
      { tag: "path", attrs: { d: "M2.75 2.75L9.25 9.25M9.25 2.75L2.75 9.25" } },
    ]),
  );
  closeBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const id = root.dataset.tabId;
    if (id) void shellApi()?.closeTab(id);
  });

  root.addEventListener("click", () => {
    const id = root.dataset.tabId;
    if (id) void shellApi()?.activateTab(id);
  });

  root.addEventListener("keydown", (ev) => {
    if (ev.target !== root) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      const id = root.dataset.tabId;
      if (id) void shellApi()?.activateTab(id);
    }
  });

  root.addEventListener("auxclick", (ev) => {
    if (ev.button === 1) {
      ev.preventDefault();
      const id = root.dataset.tabId;
      if (id) void shellApi()?.closeTab(id);
    }
  });

  root.append(iconSlot, titleEl, audioBtn, closeBtn);

  return {
    root,
    iconSlot,
    titleEl,
    audioBtn,
    closeBtn,
    lastFavicon: "",
    lastLoading: false,
    lastMode: "",
  };
}

function updateTabIcon(refs: TabNodeRefs, tab: TabSummary): void {
  const mode = classifyUrl(tab.url).mode;
  const fav = isSafeFaviconUrl(tab.favicon) ? tab.favicon : "";
  if (
    refs.lastLoading === tab.loading &&
    refs.lastFavicon === fav &&
    refs.lastMode === mode &&
    refs.iconSlot.childNodes.length > 0
  ) {
    return;
  }
  refs.lastLoading = tab.loading;
  refs.lastFavicon = fav;
  refs.lastMode = mode;
  refs.iconSlot.replaceChildren();

  if (tab.loading) {
    const spinner = document.createElement("span");
    spinner.className = "tab-spinner";
    spinner.setAttribute("aria-hidden", "true");
    refs.iconSlot.appendChild(spinner);
    return;
  }

  if (fav) {
    const img = document.createElement("img");
    img.className = "tab-favicon";
    img.alt = "";
    img.src = fav;
    img.addEventListener("error", () => {
      refs.iconSlot.replaceChildren(makeTabFallbackIcon(tab.url));
    });
    refs.iconSlot.appendChild(img);
    return;
  }

  refs.iconSlot.appendChild(makeTabFallbackIcon(tab.url));
}

function renderTabs(state: ShellState): void {
  const spaceTabs = state.tabs.filter((t) => t.spaceId === state.activeSpaceId);
  const visibleTabs = spaceTabs.length > 0 ? spaceTabs : state.tabs;
  const keepIds = new Set(visibleTabs.map((t) => t.tabId));

  for (const [id, refs] of tabNodes.entries()) {
    if (!keepIds.has(id)) {
      refs.root.remove();
      tabNodes.delete(id);
    }
  }

  visibleTabs.forEach((tab, index) => {
    let refs = tabNodes.get(tab.tabId);
    if (!refs) {
      refs = createTabNode(tab);
      tabNodes.set(tab.tabId, refs);
    }

    const isSelected = tab.active || tab.tabId === state.activeTabId;
    refs.root.setAttribute("aria-selected", isSelected ? "true" : "false");
    const titleText = (tab.title || "").trim() || "New Tab";
    if (refs.titleEl.textContent !== titleText) {
      refs.titleEl.textContent = titleText;
    }
    refs.root.title = tab.url ? `${titleText} — ${tab.url}` : titleText;

    updateTabIcon(refs, tab);

    const showAudio = tab.audible || tab.muted;
    refs.audioBtn.hidden = !showAudio;
    if (showAudio) {
      const label = tab.muted ? "Unmute tab" : "Mute tab";
      if (refs.audioBtn.getAttribute("aria-label") !== label) {
        refs.audioBtn.setAttribute("aria-label", label);
        refs.audioBtn.title = label;
        refs.audioBtn.replaceChildren(makeAudioIcon(tab.muted));
      }
    }

    const currentAtIndex = tabStrip.children[index];
    if (currentAtIndex !== refs.root) {
      tabStrip.insertBefore(refs.root, currentAtIndex ?? null);
    }
  });
}

function renderDownloads(downloads: DownloadSummary[]): void {
  const total = downloads.length;
  const active = downloads.filter((d) => d.state === "progressing");
  if (total === 0) {
    dlBadge.hidden = true;
    if (dlProgressRing) dlProgressRing.hidden = true;
    return;
  }

  dlBadge.hidden = false;
  dlBadge.textContent = String(active.length > 0 ? active.length : total);

  if (dlProgressRing && dlRingFill) {
    if (active.length > 0) {
      dlProgressRing.hidden = false;
      const received = active.reduce((acc, d) => acc + d.receivedBytes, 0);
      const expected = active.reduce((acc, d) => acc + Math.max(d.totalBytes, 1), 0);
      const ratio = Math.max(0.05, Math.min(1, received / expected));
      const circumference = 50.27;
      dlRingFill.style.strokeDashoffset = String(circumference * (1 - ratio));
    } else {
      dlProgressRing.hidden = true;
    }
  }
}

function render(state: ShellState): void {
  latestState = state;
  document.documentElement.setAttribute("data-theme", state.resolvedTheme || "dark");

  const activeSpace =
    state.spaces.find((s) => s.spaceId === state.activeSpaceId) ?? state.spaces[0];
  if (activeSpace) {
    spaceDot.dataset.status = activeSpace.status;
    spaceNameEl.textContent = activeSpace.name || "Default";
    spaceIsoEl.textContent = activeSpace.isolation;
    spaceIsoEl.dataset.isolation = activeSpace.isolation;
    spacePill.title = activeSpace.reason
      ? `${activeSpace.name} (${activeSpace.isolation}) — ${activeSpace.reason}`
      : `${activeSpace.name} (${activeSpace.isolation})`;

    handoffPill.dataset.status = activeSpace.status;
    handoffDot.dataset.status = activeSpace.status;
    if (activeSpace.status === "handoff") {
      handoffLabel.textContent = "Return to AI";
    } else if (activeSpace.status === "planning" || activeSpace.status === "acting") {
      handoffLabel.textContent = "Take Over";
    } else {
      handoffLabel.textContent = "HandOff";
    }
  }

  spacePill.setAttribute(
    "aria-expanded",
    state.activeOverlay === "spaces" ? "true" : "false",
  );
  downloadsBtn.setAttribute(
    "aria-expanded",
    state.activeOverlay === "downloads" ? "true" : "false",
  );
  cairnMenuBtn.setAttribute(
    "aria-expanded",
    state.activeOverlay === "menu" ? "true" : "false",
  );

  winMaxBtn.setAttribute(
    "aria-label",
    state.windowMaximized ? "Restore window" : "Maximize window",
  );
  winMaxBtn.title = state.windowMaximized ? "Restore" : "Maximize";
  winMaxBtn.replaceChildren(makeMaximizeIcon(state.windowMaximized));

  renderTabs(state);

  const activeTab =
    state.tabs.find((t) => t.tabId === state.activeTabId) ??
    state.tabs.find((t) => t.active);

  navBackBtn.disabled = !activeTab?.canGoBack;
  navForwardBtn.disabled = !activeTab?.canGoForward;
  const isLoading = Boolean(activeTab?.loading);
  navReloadBtn.setAttribute("aria-label", isLoading ? "Stop loading" : "Reload");
  navReloadBtn.title = isLoading ? "Stop (Esc)" : "Reload (Ctrl+R)";
  navReloadBtn.replaceChildren(makeReloadIcon(isLoading));

  const urlInfo = classifyUrl(activeTab?.url || "");
  if (omniboxChip.dataset.mode !== urlInfo.mode) {
    omniboxChip.dataset.mode = urlInfo.mode;
    omniboxChipLabel.textContent = urlInfo.label;
    omniboxChip.replaceChildren(makeChipIcon(urlInfo.mode), omniboxChipLabel);
  }
  lastRenderedActiveUrl = urlInfo.displayUrl;

  if (!omniboxEditing && document.activeElement !== omniboxInput) {
    omniboxInput.value = urlInfo.displayUrl;
  }

  const zoomPct = Math.round((activeTab?.zoomFactor ?? 1) * 100);
  if (zoomPct !== 100) {
    zoomBadge.hidden = false;
    zoomBadge.textContent = `${zoomPct}%`;
  } else {
    zoomBadge.hidden = true;
  }

  const bookmarked = Boolean(activeTab?.bookmarked);
  bookmarkBtn.setAttribute("aria-pressed", bookmarked ? "true" : "false");
  bookmarkBtn.title = bookmarked ? "Remove bookmark" : "Bookmark this page";
  if (bookmarkStarPath) {
    bookmarkStarPath.setAttribute("fill", bookmarked ? "currentColor" : "none");
  }

  renderDownloads(state.downloads || []);

  themeOrbDot.className = `orb-dot orb-${state.resolvedTheme || "dark"}`;
}

function toggleOverlay(kind: OverlayKind, anchorEl: HTMLElement): void {
  const api = shellApi();
  if (!api) return;
  if (latestState?.activeOverlay === kind) {
    void api.closeOverlay();
    return;
  }
  void api.openOverlay(kind, rectOf(anchorEl));
}

homeEmblemBtn.addEventListener("click", () => {
  void shellApi()?.openHome("overview");
});

spacePill.addEventListener("click", () => {
  toggleOverlay("spaces", spacePill);
});

newTabBtn.addEventListener("click", () => {
  void shellApi()?.newTab();
});

winMinBtn.addEventListener("click", () => {
  void shellApi()?.windowAction("minimize");
});

winMaxBtn.addEventListener("click", () => {
  void shellApi()?.windowAction("maximize");
});

winCloseBtn.addEventListener("click", () => {
  void shellApi()?.windowAction("close");
});

navBackBtn.addEventListener("click", () => {
  void shellApi()?.goBack();
});

navForwardBtn.addEventListener("click", () => {
  void shellApi()?.goForward();
});

navReloadBtn.addEventListener("click", () => {
  const activeTab =
    latestState?.tabs.find((t) => t.tabId === latestState?.activeTabId) ??
    latestState?.tabs.find((t) => t.active);
  if (activeTab?.loading) {
    void shellApi()?.stop();
  } else {
    void shellApi()?.reload();
  }
});

navHomeBtn.addEventListener("click", () => {
  void shellApi()?.openHome();
});

omniboxInput.addEventListener("focus", () => {
  omniboxEditing = true;
  omniboxInput.select();
});

omniboxInput.addEventListener("input", () => {
  omniboxEditing = true;
});

omniboxInput.addEventListener("blur", () => {
  omniboxEditing = false;
  omniboxInput.value = lastRenderedActiveUrl;
});

omniboxInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    const target = omniboxInput.value.trim();
    omniboxEditing = false;
    omniboxInput.blur();
    if (target) {
      void shellApi()?.navigate(target);
    }
  } else if (ev.key === "Escape") {
    ev.preventDefault();
    omniboxEditing = false;
    omniboxInput.value = lastRenderedActiveUrl;
    omniboxInput.blur();
  }
});

zoomBadge.addEventListener("click", () => {
  void shellApi()?.setZoom("reset");
});

bookmarkBtn.addEventListener("click", () => {
  void shellApi()?.toggleBookmark();
});

handoffPill.addEventListener("click", () => {
  void shellApi()?.toggleHandOff();
});

downloadsBtn.addEventListener("click", () => {
  toggleOverlay("downloads", downloadsBtn);
});

themeOrbBtn.addEventListener("click", (ev) => {
  const api = shellApi();
  if (ev.shiftKey && api) {
    const current = latestState?.resolvedTheme ?? "dark";
    const idx = THEME_CYCLE.indexOf(current);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    void api.setTheme(next);
    return;
  }
  toggleOverlay("menu", cairnMenuBtn);
});

cairnMenuBtn.addEventListener("click", () => {
  toggleOverlay("menu", cairnMenuBtn);
});

window.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey && ev.key.toLowerCase() === "l") || (ev.altKey && ev.key.toLowerCase() === "d")) {
    ev.preventDefault();
    omniboxInput.focus();
    omniboxInput.select();
  } else if (ev.altKey && ev.key.toLowerCase() === "f") {
    ev.preventDefault();
    toggleOverlay("menu", cairnMenuBtn);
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
