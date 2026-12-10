import {
  type AnchorRect, type BookmarkItem, type DownloadSummary, type OverlayKind, type ShellState,
  type SvgNode, type TabSummary, THEME_CYCLE, el, sanitizeHttpNavigationUrl, shellApi, svg,
} from "./shared";
import {
  OMNIBOX_CHANNEL_NAME, type OmniboxChannelMessage, type OmniboxSuggestion,
  rankOmniboxSuggestions, selectHistoryQueryToken,
} from "./omnibox-rank";

const ICONS: Record<string, readonly SvgNode[]> = {
  cairn: ["M8 2.25L12.5 6.5L11 13.25H5L3.5 6.5Z", ["line", { x1: "5.25", y1: "9.25", x2: "10.75", y2: "9.25" }]],
  https: [["rect", { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.75" }], "M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7"],
  http: ["M8 2.5L13.75 12.75H2.25Z", ["line", { x1: "8", y1: "6.25", x2: "8", y2: "9.25" }], ["circle", { cx: "8", cy: "11.1", r: "0.45", fill: "currentColor" }]],
  local: [["circle", { cx: "8", cy: "8", r: "5.5" }], "M2.75 8H13.25M8 2.5a8.5 8.5 0 0 1 0 11M8 2.5a8.5 8.5 0 0 0 0 11"],
  reload: ["M13 8A5 5 0 1 1 11.4 4.35", "M13 2.75V5.5H10.25"],
  stop: ["M3.75 3.75L12.25 12.25M12.25 3.75L3.75 12.25"],
  max: [["rect", { x: "3.25", y: "3.25", width: "9.5", height: "9.5", rx: "1.6" }]],
  restore: [["rect", { x: "2.75", y: "5", width: "8", height: "8", rx: "1.3" }], "M5.25 5V3.5c0-.55.45-1 1-1h6c.55 0 1 .45 1 1v6c0 .55-.45 1-1 1H10.75"],
  audioOn: ["M2.75 6.25H5.5L9 3.25V12.75L5.5 9.75H2.75Z", "M11.25 5.75a3.5 3.5 0 0 1 0 4.5M12.9 4.2a5.5 5.5 0 0 1 0 7.6"],
  audioMuted: ["M2.75 6.25H5.5L9 3.25V12.75L5.5 9.75H2.75Z", "M11.25 6L14 10M14 6L11.25 10"],
  close: ["M2.75 2.75L9.25 9.25M9.25 2.75L2.75 9.25"],
};

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing topbar element #${id}`);
  return node as T;
};

const rectOf = (node: HTMLElement): AnchorRect => {
  const r = node.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
};

function classifyUrl(rawUrl: string): { mode: "cairn" | "https" | "http" | "local"; label: string; displayUrl: string } {
  const url = (rawUrl || "").trim();
  if (!url || url === "about:blank" || url.startsWith("cairn://") || url.startsWith("cairn-ui://") || url.includes("/assets/home.html")) {
    return { mode: "cairn", label: "Cairn", displayUrl: url.startsWith("cairn://") ? url : "" };
  }
  try {
    const p = new URL(url);
    if (p.protocol === "https:") return { mode: "https", label: "HTTPS", displayUrl: url };
    if (p.protocol === "http:") {
      if (p.hostname === "127.0.0.1" || p.hostname === "localhost") {
        return p.pathname.includes("home") || p.searchParams.has("theme")
          ? { mode: "cairn", label: "Cairn", displayUrl: "" }
          : { mode: "local", label: "Local", displayUrl: url };
      }
      return { mode: "http", label: "HTTP", displayUrl: url };
    }
    if (p.protocol === "file:") return { mode: "local", label: "File", displayUrl: url };
  } catch { /* Non-URL input falls back to local/search display. */ }
  return { mode: "local", label: "Local", displayUrl: url };
}

const isSafeFaviconUrl = (url: string | undefined): url is string =>
  Boolean(url && (url.startsWith("https://") || url.startsWith("http://") || url.startsWith("data:image/")));

const isGoogleSigninRejectedUrl = (rawUrl: string): boolean =>
  /^https?:\/\/accounts\.google\.com\/(?:v\d+\/)?signin\/rejected(?:[/?#]|$)/i.test(rawUrl.trim());

const shellTopbar = document.getElementById("shell-topbar") as HTMLElement | null;
const spacePill = byId<HTMLButtonElement>("space-pill");
const spaceDot = byId<HTMLSpanElement>("space-dot");
const spaceNameEl = byId<HTMLSpanElement>("space-name");
const spaceIsoEl = byId<HTMLSpanElement>("space-iso");
const tabStrip = byId<HTMLDivElement>("tab-strip");
const winMaxBtn = byId<HTMLButtonElement>("win-max-btn");
const navBackBtn = byId<HTMLButtonElement>("nav-back-btn");
const navForwardBtn = byId<HTMLButtonElement>("nav-forward-btn");
const navReloadBtn = byId<HTMLButtonElement>("nav-reload-btn");
const omniboxChip = byId<HTMLSpanElement>("omnibox-chip");
const omniboxChipLabel = byId<HTMLSpanElement>("omnibox-chip-label");
const omniboxInput = byId<HTMLInputElement>("omnibox-input");
const authHandoffBar = (document.getElementById("auth-handoff-bar") ?? document.getElementById("auth-handoff-chip")) as HTMLDivElement | null;
const authHandoffMessage = document.getElementById("auth-handoff-message") as HTMLSpanElement | null;
const authHandoffAutoRoute = document.getElementById("auth-handoff-auto-route") as HTMLInputElement | null;
const authHandoffBtn = document.getElementById("auth-handoff-btn") as HTMLButtonElement | null;
const authHandoffDismiss = document.getElementById("auth-handoff-dismiss") as HTMLButtonElement | null;
const zoomBadge = byId<HTMLButtonElement>("zoom-badge");
const bookmarkBtn = byId<HTMLButtonElement>("bookmark-btn");
const bookmarkStarPath = document.getElementById("bookmark-star-path");
const handoffPill = byId<HTMLButtonElement>("handoff-pill");
const handoffDot = byId<HTMLSpanElement>("handoff-dot");
const handoffLabel = byId<HTMLSpanElement>("handoff-label");
const cockpitToggleBtn = byId<HTMLButtonElement>("cockpit-toggle");
const downloadsBtn = byId<HTMLButtonElement>("downloads-btn");
const dlProgressRing = document.getElementById("dl-progress-ring");
const dlRingFill = document.getElementById("dl-ring-fill");
const dlBadge = byId<HTMLSpanElement>("dl-badge");
const themeOrbDot = byId<HTMLSpanElement>("theme-orb-dot");
const cairnMenuBtn = byId<HTMLButtonElement>("cairn-menu-btn");

let latestState: ShellState | null = null;
let lastRenderedActiveUrl = "";
let lastSyncedTabId = "";
let lastSyncedTabUrl = "";
let lastSyncedHandoffKey = "";
let omniboxEditing = false;
let omniboxOpen = false;
let omniboxQuery = "";
let omniboxItems: OmniboxSuggestion[] = [];
let omniboxSelectedIndex = -1;
let omniboxBookmarks: BookmarkItem[] = [];
let omniboxSeq = 0;
let omniboxDebounceTimer: ReturnType<typeof setTimeout> | undefined;
let omniboxBlurTimer: ReturnType<typeof setTimeout> | undefined;
let omniboxSelectedRecently = false;

const omniboxChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(OMNIBOX_CHANNEL_NAME) : null;
const currentWindowId = (): number => latestState?.windowId ?? 0;
const omniboxAnchorEl = (): HTMLElement =>
  (omniboxInput as HTMLElement & { parentElement?: HTMLElement | null }).parentElement ?? omniboxInput;

function postOmniboxMessage(msg: OmniboxChannelMessage): void {
  omniboxChannel?.postMessage(msg);
}

function postOmniboxState(): void {
  if (!omniboxOpen) return;
  postOmniboxMessage({
    type: "state",
    windowId: currentWindowId(),
    anchor: rectOf(omniboxAnchorEl()),
    query: omniboxQuery,
    items: omniboxItems,
    selectedIndex: omniboxSelectedIndex,
  });
}

function closeOmniboxDropdown(notifyMain: boolean): void {
  const wasOpen = omniboxOpen || latestState?.activeOverlay === "omnibox";
  omniboxOpen = false;
  omniboxItems = [];
  omniboxSelectedIndex = -1;
  if (notifyMain && wasOpen) void shellApi()?.closeOverlay?.();
}

async function refreshOmniboxSuggestions(rawQuery: string, forceOpen = false): Promise<void> {
  const seq = ++omniboxSeq;
  const api = shellApi();
  const bookmarks = omniboxBookmarks.length > 0 ? omniboxBookmarks : (latestState?.bookmarks ?? []);
  let history: Awaited<ReturnType<NonNullable<typeof api>["getHistory"]>> = [];
  try {
    const res = await api?.getHistory?.(selectHistoryQueryToken(rawQuery));
    if (Array.isArray(res)) history = res;
  } catch {
    history = [];
  }
  if (seq !== omniboxSeq || !omniboxEditing) return;

  const items = rankOmniboxSuggestions(rawQuery, bookmarks, history, { limit: 8 });
  omniboxQuery = rawQuery;
  omniboxItems = items;
  omniboxSelectedIndex = -1;

  if (items.length === 0 && !forceOpen) {
    closeOmniboxDropdown(true);
    return;
  }
  omniboxOpen = true;
  const anchor = rectOf(omniboxAnchorEl());
  postOmniboxMessage({
    type: "state",
    windowId: currentWindowId(),
    anchor,
    query: omniboxQuery,
    items: omniboxItems,
    selectedIndex: omniboxSelectedIndex,
  });
  if (latestState?.activeOverlay !== "omnibox") {
    void api?.openOverlay?.("omnibox", anchor);
  }
}

omniboxChannel?.addEventListener("message", (ev) => {
  const msg = ev.data as OmniboxChannelMessage | undefined;
  if (!msg || (msg.windowId ?? 0) !== currentWindowId()) return;
  if (msg.type === "sync") {
    postOmniboxState();
  } else if (msg.type === "hover") {
    if (omniboxOpen && msg.index >= -1 && msg.index < omniboxItems.length) {
      omniboxSelectedIndex = msg.index;
    }
  } else if (msg.type === "select") {
    clearTimeout(omniboxBlurTimer);
    clearTimeout(omniboxDebounceTimer);
    omniboxSeq += 1;
    omniboxSelectedRecently = true;
    omniboxEditing = false;
    omniboxOpen = false;
    omniboxItems = [];
    omniboxSelectedIndex = -1;
    omniboxInput.value = msg.url || lastRenderedActiveUrl;
    omniboxInput.blur();
  } else if (msg.type === "dismiss") {
    clearTimeout(omniboxBlurTimer);
    clearTimeout(omniboxDebounceTimer);
    omniboxSeq += 1;
    omniboxEditing = false;
    omniboxOpen = false;
    omniboxItems = [];
    omniboxSelectedIndex = -1;
    omniboxInput.value = lastRenderedActiveUrl;
    omniboxInput.blur();
  }
});

// Dirty-state cache prevents redundant DOM/SVG swaps on high-frequency state pushes.
const prev = {
  theme: "", maximized: null as boolean | null, loading: null as boolean | null,
  spaceKey: "", handoffKey: "", authHandoffKey: "", orbTheme: "", overlay: "", zoomPct: 100, bookmarked: null as boolean | null,
  cockpitOpen: null as boolean | null,
};

interface TabNodeRefs {
  root: HTMLDivElement;
  iconSlot: HTMLSpanElement;
  titleEl: HTMLSpanElement;
  audioBtn: HTMLButtonElement;
  lastKey: string;
  sel: string;
  title: string;
  full: string;
  showAudio: boolean;
  audioLabel: string;
  stamp: number;
}
const tabNodes = new Map<string, TabNodeRefs>();
let tabRenderStamp = 0;

function createTabNode(tab: TabSummary): TabNodeRefs {
  const root = el("div", "tab-pill", undefined, { role: "tab", tabindex: "0" });
  root.dataset.tabId = tab.tabId;
  const iconSlot = el("span", "tab-icon-slot");
  const titleEl = el("span", "tab-title truncate");
  const audioBtn = el("button", "tab-audio-btn", undefined, { type: "button" });
  audioBtn.hidden = true;
  audioBtn.addEventListener("click", (ev) => { ev.stopPropagation(); if (root.dataset.tabId) void shellApi()?.toggleMute(root.dataset.tabId); });

  const closeBtn = el("button", "tab-close-btn", undefined, { type: "button", "aria-label": "Close tab", title: "Close tab (Ctrl+W)" });
  closeBtn.appendChild(svg(ICONS.close, 13, "0 0 12 12"));
  closeBtn.addEventListener("click", (ev) => { ev.stopPropagation(); if (root.dataset.tabId) void shellApi()?.closeTab(root.dataset.tabId); });

  root.addEventListener("click", () => { if (root.dataset.tabId) void shellApi()?.activateTab(root.dataset.tabId); });
  root.addEventListener("keydown", (ev) => {
    if (ev.target === root && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); if (root.dataset.tabId) void shellApi()?.activateTab(root.dataset.tabId); }
  });
  root.addEventListener("auxclick", (ev) => { if (ev.button === 1 && root.dataset.tabId) { ev.preventDefault(); void shellApi()?.closeTab(root.dataset.tabId); } });
  root.append(iconSlot, titleEl, audioBtn, closeBtn);
  return { root, iconSlot, titleEl, audioBtn, lastKey: "", sel: "", title: "", full: "", showAudio: false, audioLabel: "", stamp: 0 };
}

function updateTabIcon(refs: TabNodeRefs, tab: TabSummary): void {
  const mode = classifyUrl(tab.url).mode;
  const fav = isSafeFaviconUrl(tab.favicon) ? tab.favicon : "";
  const key = `${tab.loading ? 1 : 0}|${fav}|${mode}`;
  if (refs.lastKey === key && refs.iconSlot.childNodes.length > 0) return;
  refs.lastKey = key;
  if (tab.loading) { refs.iconSlot.replaceChildren(el("span", "tab-spinner", undefined, { "aria-hidden": "true" })); return; }
  const fallback = () => svg(mode === "cairn" ? ICONS.cairn : ICONS.local, 16, "0 0 16 16", "tab-fallback-svg");
  if (fav) {
    const img = el("img", "tab-favicon", undefined, { alt: "", src: fav });
    img.addEventListener("error", () => refs.iconSlot.replaceChildren(fallback()));
    refs.iconSlot.replaceChildren(img);
    return;
  }
  refs.iconSlot.replaceChildren(fallback());
}

function windowTabs(state: ShellState): TabSummary[] {
  return typeof state.windowId === "number"
    ? state.tabs.filter((t) => t.windowId === state.windowId)
    : state.tabs;
}

function findActiveTab(state: ShellState): TabSummary | undefined {
  const winTabs = windowTabs(state);
  return winTabs.find((t) => t.tabId === state.activeTabId) ?? winTabs.find((t) => t.active);
}

function renderTabs(state: ShellState): void {
  const winTabs = windowTabs(state);
  const spaceTabs = winTabs.filter((t) => t.spaceId === state.activeSpaceId);
  const visible = spaceTabs.length > 0 ? spaceTabs : winTabs;
  const stamp = ++tabRenderStamp;

  for (let index = 0; index < visible.length; index += 1) {
    const tab = visible[index];
    let refs = tabNodes.get(tab.tabId);
    if (!refs) {
      refs = createTabNode(tab);
      tabNodes.set(tab.tabId, refs);
    }
    refs.stamp = stamp;

    const sel = tab.active || tab.tabId === state.activeTabId ? "true" : "false";
    if (refs.sel !== sel) {
      refs.sel = sel;
      if (refs.root.getAttribute("aria-selected") !== sel) refs.root.setAttribute("aria-selected", sel);
    }
    const title = (tab.title || "").trim() || "New Tab";
    if (refs.title !== title) {
      refs.title = title;
      if (refs.titleEl.textContent !== title) refs.titleEl.textContent = title;
    }
    const full = tab.url ? `${title} — ${tab.url}` : title;
    if (refs.full !== full) {
      refs.full = full;
      if (refs.root.title !== full) refs.root.title = full;
    }
    updateTabIcon(refs, tab);

    const showAudio = tab.audible || tab.muted;
    if (refs.showAudio !== showAudio) {
      refs.showAudio = showAudio;
      refs.audioBtn.hidden = !showAudio;
    }
    if (showAudio) {
      const label = tab.muted ? "Unmute tab" : "Mute tab";
      if (refs.audioLabel !== label) {
        refs.audioLabel = label;
        if (refs.audioBtn.getAttribute("aria-label") !== label) {
          refs.audioBtn.setAttribute("aria-label", label);
          refs.audioBtn.title = label;
          refs.audioBtn.replaceChildren(svg(tab.muted ? ICONS.audioMuted : ICONS.audioOn, 13));
        }
      }
    }
    if (tabStrip.children[index] !== refs.root) tabStrip.insertBefore(refs.root, tabStrip.children[index] ?? null);
  }

  if (tabNodes.size > visible.length) {
    for (const [id, refs] of tabNodes) {
      if (refs.stamp !== stamp) {
        refs.root.remove();
        tabNodes.delete(id);
      }
    }
  }
}

function renderDownloads(downloads: DownloadSummary[]): void {
  const active = downloads.filter((d) => d.state === "progressing");
  const isEmpty = downloads.length === 0;
  if (dlBadge.hidden !== isEmpty) dlBadge.hidden = isEmpty;
  if (isEmpty) {
    if (dlProgressRing && !dlProgressRing.hidden) dlProgressRing.hidden = true;
    return;
  }
  const badgeText = String(active.length > 0 ? active.length : downloads.length);
  if (dlBadge.textContent !== badgeText) dlBadge.textContent = badgeText;
  if (dlProgressRing && dlRingFill) {
    const hideRing = active.length === 0;
    if (dlProgressRing.hidden !== hideRing) dlProgressRing.hidden = hideRing;
    if (active.length > 0) {
      const received = active.reduce((acc, d) => acc + d.receivedBytes, 0);
      const expected = active.reduce((acc, d) => acc + Math.max(d.totalBytes, 1), 0);
      const offset = String(50.27 * (1 - Math.max(0.05, Math.min(1, received / expected))));
      if (dlRingFill.style.strokeDashoffset !== offset) dlRingFill.style.strokeDashoffset = offset;
    }
  }
}

function render(state: ShellState): void {
  latestState = state;
  const resolved = state.resolvedTheme || "dark";
  if (prev.theme !== resolved) { prev.theme = resolved; document.documentElement.setAttribute("data-theme", resolved); }
  if (prev.orbTheme !== resolved) { prev.orbTheme = resolved; themeOrbDot.className = `orb-dot orb-${resolved}`; }

  const activeSpace = state.spaces.find((s) => s.spaceId === state.activeSpaceId) ?? state.spaces[0];
  if (activeSpace) {
    const spaceKey = `${activeSpace.status}|${activeSpace.name}|${activeSpace.isolation}|${activeSpace.reason || ""}`;
    if (prev.spaceKey !== spaceKey) {
      prev.spaceKey = spaceKey;
      spaceDot.dataset.status = activeSpace.status;
      spaceNameEl.textContent = activeSpace.name || "Default";
      spaceIsoEl.textContent = activeSpace.isolation;
      spaceIsoEl.dataset.isolation = activeSpace.isolation;
      spacePill.title = activeSpace.reason ? `${activeSpace.name} (${activeSpace.isolation}) — ${activeSpace.reason}` : `${activeSpace.name} (${activeSpace.isolation})`;
    }
    const label = activeSpace.status === "handoff" ? "Return to AI" : activeSpace.status === "planning" || activeSpace.status === "acting" ? "Take Over" : "HandOff";
    const hKey = `${activeSpace.status}|${label}`;
    if (prev.handoffKey !== hKey) {
      prev.handoffKey = hKey;
      handoffPill.dataset.status = activeSpace.status;
      handoffDot.dataset.status = activeSpace.status;
      handoffLabel.textContent = label;
    }
  }

  if (prev.overlay !== state.activeOverlay) {
    prev.overlay = state.activeOverlay;
    spacePill.setAttribute("aria-expanded", state.activeOverlay === "spaces" ? "true" : "false");
    downloadsBtn.setAttribute("aria-expanded", state.activeOverlay === "downloads" ? "true" : "false");
    cairnMenuBtn.setAttribute("aria-expanded", state.activeOverlay === "menu" ? "true" : "false");
    if (state.activeOverlay !== "omnibox" && omniboxOpen) {
      omniboxOpen = false;
      omniboxSelectedIndex = -1;
    }
  }
  if (prev.maximized !== state.windowMaximized) {
    prev.maximized = state.windowMaximized;
    winMaxBtn.setAttribute("aria-label", state.windowMaximized ? "Restore window" : "Maximize window");
    winMaxBtn.title = state.windowMaximized ? "Restore" : "Maximize";
    winMaxBtn.replaceChildren(svg(state.windowMaximized ? ICONS.restore : ICONS.max, 18));
  }

  renderTabs(state);

  const activeTab = findActiveTab(state);
  const disableBack = !activeTab?.canGoBack;
  if (navBackBtn.disabled !== disableBack) navBackBtn.disabled = disableBack;
  const disableForward = !activeTab?.canGoForward;
  if (navForwardBtn.disabled !== disableForward) navForwardBtn.disabled = disableForward;
  const isLoading = Boolean(activeTab?.loading);
  if (prev.loading !== isLoading) {
    prev.loading = isLoading;
    navReloadBtn.setAttribute("aria-label", isLoading ? "Stop loading" : "Reload");
    navReloadBtn.title = isLoading ? "Stop (Esc)" : "Reload (Ctrl+R)";
    navReloadBtn.replaceChildren(svg(isLoading ? ICONS.stop : ICONS.reload, 18));
  }

  const urlInfo = classifyUrl(activeTab?.url || "");
  if (omniboxChip.dataset.mode !== urlInfo.mode) {
    omniboxChip.dataset.mode = urlInfo.mode;
    omniboxChipLabel.textContent = urlInfo.label;
    omniboxChip.replaceChildren(svg(ICONS[urlInfo.mode], 14), omniboxChipLabel);
  }
  lastRenderedActiveUrl = urlInfo.displayUrl;
  const activeUrl = activeTab?.url || "";
  const activeTabKey = activeTab?.tabId ?? "";
  const handoff = activeTab?.authHandoff && !activeTab.authHandoff.dismissed ? activeTab.authHandoff : null;
  const handoffSyncKey = handoff
    ? `${handoff.mode ?? "rejected"}|${handoff.blockedUrl}|${handoff.handoffUrl}`
    : "";
  const urlTransitioned = activeTabKey !== lastSyncedTabId || activeUrl !== lastSyncedTabUrl;
  const handoffTransitioned = handoffSyncKey !== lastSyncedHandoffKey;
  const forceOmniboxSync =
    (urlTransitioned || handoffTransitioned) &&
    (Boolean(activeTab?.authHandoff?.forceSyncOmnibox) || isGoogleSigninRejectedUrl(activeUrl));

  lastSyncedTabId = activeTabKey;
  lastSyncedTabUrl = activeUrl;
  lastSyncedHandoffKey = handoffSyncKey;

  if (forceOmniboxSync) {
    omniboxEditing = false;
    if (omniboxOpen) closeOmniboxDropdown(true);
    if (omniboxInput.value !== urlInfo.displayUrl) omniboxInput.value = urlInfo.displayUrl;
    if (document.activeElement === omniboxInput) omniboxInput.blur();
  } else if (!omniboxEditing && document.activeElement !== omniboxInput && omniboxInput.value !== urlInfo.displayUrl) {
    omniboxInput.value = urlInfo.displayUrl;
  }

  const zoomPct = Math.round((activeTab?.zoomFactor ?? 1) * 100);
  if (prev.zoomPct !== zoomPct) { prev.zoomPct = zoomPct; zoomBadge.hidden = zoomPct === 100; if (zoomPct !== 100) zoomBadge.textContent = `${zoomPct}%`; }

  const autoRoute = Boolean(state.trustedGoogleAutoRoute);
  const handoffMode = handoff?.mode ?? (handoff ? "rejected" : "");
  const authHandoffKey = handoff
    ? `${handoffMode}|${handoff.provider}|${handoff.handoffUrl}|${handoff.browserName ?? ""}|${handoff.installHint ?? ""}|${autoRoute ? 1 : 0}`
    : "";
  if (prev.authHandoffKey !== authHandoffKey) {
    prev.authHandoffKey = authHandoffKey;
    if (shellTopbar) {
      if (handoff) shellTopbar.dataset.handoff = "true";
      else delete shellTopbar.dataset.handoff;
    }
    if (authHandoffBar) {
      authHandoffBar.hidden = !handoff;
      if (handoff) authHandoffBar.dataset.mode = handoffMode;
    }
    if (handoff) {
      const msg = handoffMode === "routed"
        ? (handoff.browserName && !handoff.browserName.toLowerCase().includes("chrome")
          ? `Opened in ${handoff.browserName}.`
          : "Opened in Trusted Chrome.")
        : handoffMode === "no_browser"
          ? (handoff.installHint || "No supported system browser found. Install Chrome, Brave, or Firefox to sign in with Google.")
          : (handoff.reason === "spawn_failed" && handoff.installHint)
            ? handoff.installHint
            : "Google blocks sign-in in embedded views. Open in Trusted Chrome to sign in safely.";
      if (authHandoffMessage) {
        authHandoffMessage.textContent = msg;
        authHandoffMessage.title = msg;
      }
      if (authHandoffBtn) {
        const noBrowser = handoffMode === "no_browser";
        authHandoffBtn.hidden = noBrowser;
        authHandoffBtn.disabled = noBrowser;
        authHandoffBtn.textContent = "Open in Trusted Chrome";
        authHandoffBtn.title = `Sign-In Blocked (${handoff.provider}) — Open in Trusted Chrome`;
      }
      if (authHandoffAutoRoute) {
        authHandoffAutoRoute.checked = autoRoute;
      }
    }
  }

  const bookmarked = Boolean(activeTab?.bookmarked);
  if (prev.bookmarked !== bookmarked) {
    prev.bookmarked = bookmarked;
    bookmarkBtn.setAttribute("aria-pressed", bookmarked ? "true" : "false");
    bookmarkBtn.title = bookmarked ? "Remove bookmark" : "Bookmark this page";
    bookmarkStarPath?.setAttribute("fill", bookmarked ? "currentColor" : "none");
  }
  const cockpitOpen = Boolean((state as ShellState & { cockpitOpen?: boolean }).cockpitOpen);
  if (prev.cockpitOpen !== cockpitOpen) {
    prev.cockpitOpen = cockpitOpen;
    cockpitToggleBtn.setAttribute("aria-pressed", cockpitOpen ? "true" : "false");
  }
  renderDownloads(state.downloads || []);
}

const toggleOverlay = (kind: OverlayKind, anchorEl: HTMLElement) => {
  const api = shellApi();
  if (!api) return;
  if (latestState?.activeOverlay === kind) void api.closeOverlay();
  else void api.openOverlay(kind, rectOf(anchorEl));
};

const CLICK_MAP: Record<string, (ev: MouseEvent) => void> = {
  "home-emblem-btn": () => void shellApi()?.openHome("overview"),
  "space-pill": () => toggleOverlay("spaces", spacePill),
  "new-tab-btn": () => void shellApi()?.newTab(),
  "win-min-btn": () => void shellApi()?.windowAction("minimize"),
  "win-max-btn": () => void shellApi()?.windowAction("maximize"),
  "win-close-btn": () => void shellApi()?.windowAction("close"),
  "nav-back-btn": () => void shellApi()?.goBack(),
  "nav-forward-btn": () => void shellApi()?.goForward(),
  "nav-reload-btn": () => {
    const t = latestState ? findActiveTab(latestState) : undefined;
    void (t?.loading ? shellApi()?.stop() : shellApi()?.reload());
  },
  "nav-home-btn": () => void shellApi()?.openHome(),
  "zoom-badge": () => void shellApi()?.setZoom("reset"),
  "bookmark-btn": () => void shellApi()?.toggleBookmark(),
  "handoff-pill": () => void shellApi()?.toggleHandOff(),
  "cockpit-toggle": () => void (shellApi() as (ReturnType<typeof shellApi> & { toggleCockpit?: () => Promise<unknown> }) | undefined)?.toggleCockpit?.(),
  "downloads-btn": () => toggleOverlay("downloads", downloadsBtn),
  "theme-orb-btn": (ev) => {
    const api = shellApi();
    if (ev.shiftKey && api) {
      const idx = THEME_CYCLE.indexOf(latestState?.resolvedTheme ?? "dark");
      void api.setTheme(THEME_CYCLE[(idx + 1) % THEME_CYCLE.length]);
      return;
    }
    toggleOverlay("menu", cairnMenuBtn);
  },
  "cairn-menu-btn": () => toggleOverlay("menu", cairnMenuBtn),
};
for (const [id, handler] of Object.entries(CLICK_MAP)) byId(id).addEventListener("click", handler);

authHandoffBtn?.addEventListener("click", () => {
  const activeTab = latestState ? findActiveTab(latestState) : undefined;
  const handoff = activeTab?.authHandoff;
  if (!handoff) return;
  const api = shellApi();
  if (api?.openAuthHandoff) {
    void api.openAuthHandoff(handoff.handoffUrl);
    return;
  }
  if (shellTopbar) delete shellTopbar.dataset.handoff;
  if (authHandoffBar) authHandoffBar.hidden = true;
  prev.authHandoffKey = "";
  void api?.openInSystemChrome(handoff.handoffUrl, { mode: "system-browser" });
  void api?.dismissAuthHandoff?.();
});

authHandoffAutoRoute?.addEventListener("change", () => {
  void shellApi()?.setTrustedGoogleAutoRoute?.(authHandoffAutoRoute.checked);
});

authHandoffDismiss?.addEventListener("click", () => {
  if (shellTopbar) delete shellTopbar.dataset.handoff;
  if (authHandoffBar) authHandoffBar.hidden = true;
  prev.authHandoffKey = "";
  void shellApi()?.dismissAuthHandoff?.();
});

function scheduleOmniboxSuggestions(): void {
  omniboxEditing = true;
  clearTimeout(omniboxDebounceTimer);
  const val = omniboxInput.value;
  omniboxDebounceTimer = setTimeout(() => { void refreshOmniboxSuggestions(val); }, 80);
}

omniboxInput.addEventListener("focus", () => {
  clearTimeout(omniboxBlurTimer);
  omniboxBlurTimer = undefined;
  omniboxSelectedRecently = false;
  omniboxEditing = true;
  omniboxInput.select();
  void shellApi()?.getBookmarks?.().then((items) => {
    if (Array.isArray(items)) omniboxBookmarks = items;
  }).catch(() => {});
});
omniboxInput.addEventListener("input", scheduleOmniboxSuggestions);
omniboxInput.addEventListener("paste", (ev) => {
  const raw = ev.clipboardData?.getData("text/plain");
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  const sanitized = sanitizeHttpNavigationUrl(raw);
  if (sanitized === trimmed && !/[\r\n]/.test(raw)) return;
  ev.preventDefault();
  const start = typeof omniboxInput.selectionStart === "number" ? omniboxInput.selectionStart : null;
  const end = typeof omniboxInput.selectionEnd === "number" ? omniboxInput.selectionEnd : null;
  if (start !== null && end !== null) {
    omniboxInput.value = `${omniboxInput.value.slice(0, start)}${sanitized}${omniboxInput.value.slice(end)}`;
    const caret = start + sanitized.length;
    omniboxInput.setSelectionRange?.(caret, caret);
  } else {
    omniboxInput.value = sanitized;
  }
  scheduleOmniboxSuggestions();
});
omniboxInput.addEventListener("blur", () => {
  omniboxEditing = false;
  clearTimeout(omniboxDebounceTimer);
  clearTimeout(omniboxBlurTimer);
  omniboxBlurTimer = setTimeout(() => {
    omniboxBlurTimer = undefined;
    if (omniboxEditing) return;
    if (!omniboxSelectedRecently) omniboxInput.value = lastRenderedActiveUrl;
    omniboxSelectedRecently = false;
    closeOmniboxDropdown(true);
  }, 120);
});
omniboxInput.addEventListener("keydown", (ev) => {
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    if (!omniboxOpen) {
      clearTimeout(omniboxDebounceTimer);
      void refreshOmniboxSuggestions(omniboxInput.value, true);
    } else if (omniboxItems.length > 0) {
      omniboxSelectedIndex = omniboxSelectedIndex + 1 >= omniboxItems.length ? -1 : omniboxSelectedIndex + 1;
      postOmniboxState();
    }
  } else if (ev.key === "ArrowUp") {
    if (omniboxOpen && omniboxItems.length > 0) {
      ev.preventDefault();
      omniboxSelectedIndex = omniboxSelectedIndex <= -1
        ? omniboxItems.length - 1
        : omniboxSelectedIndex - 1;
      postOmniboxState();
    }
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    clearTimeout(omniboxDebounceTimer);
    omniboxSeq += 1;
    const selected = omniboxOpen && omniboxSelectedIndex >= 0 ? omniboxItems[omniboxSelectedIndex] : undefined;
    const target = (selected?.url ?? omniboxInput.value).trim();
    omniboxSelectedRecently = Boolean(selected);
    closeOmniboxDropdown(true);
    omniboxEditing = false;
    omniboxInput.blur();
    if (target) void shellApi()?.navigate(target);
  } else if (ev.key === "Escape") {
    ev.preventDefault();
    clearTimeout(omniboxDebounceTimer);
    omniboxSeq += 1;
    closeOmniboxDropdown(true);
    omniboxEditing = false;
    omniboxInput.value = lastRenderedActiveUrl;
    omniboxInput.blur();
  }
});

window.addEventListener("keydown", (ev) => {
  const k = ev.key.toLowerCase();
  if ((ev.ctrlKey && k === "l") || (ev.altKey && k === "d")) { ev.preventDefault(); omniboxInput.focus(); omniboxInput.select(); }
  else if (ev.altKey && k === "f") { ev.preventDefault(); toggleOverlay("menu", cairnMenuBtn); }
});

async function init(): Promise<void> {
  const api = shellApi();
  if (!api) return;
  try { render(await api.getState()); } catch { /* Wait for onState push if IPC races startup. */ }
  api.onState(render);
  api.onFocusOmnibox?.(() => { omniboxInput.focus(); omniboxInput.select(); });
}
void init();
