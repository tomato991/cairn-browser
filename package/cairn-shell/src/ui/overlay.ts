import {
  type AnchorRect, type BookmarkItem, type DownloadSummary, type HistoryItem, type OverlayKind,
  type ShellState, type SpaceStatus, type SvgNode, THEMES, WAYSTONE_SVG, el, shellApi, svg,
} from "./shared";
import { OMNIBOX_CHANNEL_NAME, type OmniboxChannelMessage, type OmniboxSuggestion } from "./omnibox-rank";

const ICONS: Record<string, readonly SvgNode[]> = {
  newTab: ["M8 3v10M3 8h10"],
  newWindow: [["rect", { x: "2.25", y: "3", width: "11.5", height: "10", rx: "2" }], "M2.25 6h11.5"],
  newSpace: [
    ["rect", { x: "2.5", y: "2.5", width: "4.5", height: "4.5", rx: "1.2" }], ["rect", { x: "9", y: "2.5", width: "4.5", height: "4.5", rx: "1.2" }],
    ["rect", { x: "2.5", y: "9", width: "4.5", height: "4.5", rx: "1.2" }], "M11.25 9.25v4M9.25 11.25h4",
  ],
  reopen: ["M3.5 7.5a4.75 4.75 0 1 1 1.4 3.4", "M3.5 4.5v3h3"],
  bookmarks: ["M8 2.2L9.75 5.65L13.6 6.2L10.8 8.95L11.45 12.8L8 10.95L4.55 12.8L5.2 8.95L2.4 6.2L6.25 5.65Z"],
  history: [["circle", { cx: "8", cy: "8", r: "5.5" }], "M8 4.75V8.25L10.5 9.75"],
  downloads: ["M8 2.5v7.75M5.25 7.75L8 10.5L10.75 7.75", "M3 13h10"],
  find: [["circle", { cx: "7", cy: "7", r: "4.25" }], "M10.25 10.25L13.5 13.5"],
  zoom: [["circle", { cx: "7", cy: "7", r: "4.5" }], "M10.5 10.5L13.5 13.5M5.25 7h3.5"],
  print: ["M4.5 5.5V2.5h7v3", ["rect", { x: "2.5", y: "5.5", width: "11", height: "5.5", rx: "1.4" }], "M4.5 9.5h7v4h-7Z"],
  deck: [
    ["rect", { x: "2.5", y: "2.5", width: "4.5", height: "4.5", rx: "1.1" }], ["rect", { x: "9", y: "2.5", width: "4.5", height: "4.5", rx: "1.1" }],
    ["rect", { x: "2.5", y: "9", width: "4.5", height: "4.5", rx: "1.1" }], ["rect", { x: "9", y: "9", width: "4.5", height: "4.5", rx: "1.1" }],
  ],
  devtools: ["M5.5 4.75L2.5 8L5.5 11.25", "M10.5 4.75L13.5 8L10.5 11.25", "M9 3.5L7 12.5"],
  chrome: ["M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3", "M9 2.5h4.5V7", "M7.5 8.5L13.5 2.5"],
  about: [["circle", { cx: "8", cy: "8", r: "5.5" }], "M8 7.25V11.25", ["circle", { cx: "8", cy: "5", r: "0.5" }]],
  up: ["M4 10l4-4 4 4"],
  down: ["M4 6l4 4 4-4"],
  close: ["M4 4l8 8M12 4l-8 8"],
};

interface MenuEntry {
  id: string; label: string; icon: keyof typeof ICONS; shortcut?: string; zoomRowAfter?: boolean;
  badge?: (s: ShellState) => string | undefined; disabled?: (s: ShellState) => boolean; onClick: (s: ShellState) => void;
}
const closeAndRun = (fn: () => Promise<unknown> | void) => { Promise.resolve(fn()).finally(() => void shellApi()?.closeOverlay()); };
const activeTabOf = (s: ShellState) => s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs.find((t) => t.active);

const MENU_SECTIONS: ReadonlyArray<ReadonlyArray<MenuEntry>> = [
  [
    { id: "menu-new-tab", label: "New Tab", shortcut: "Ctrl+T", icon: "newTab", onClick: () => closeAndRun(() => shellApi()?.newTab()) },
    { id: "menu-new-window", label: "New Window", shortcut: "Ctrl+N", icon: "newWindow", onClick: () => closeAndRun(() => shellApi()?.newWindow()) },
    { id: "menu-new-space", label: "New Isolated TaskSpace", icon: "newSpace", onClick: () => closeAndRun(() => shellApi()?.newIsolatedSpace()) },
    { id: "menu-reopen-tab", label: "Reopen Closed Tab", shortcut: "Ctrl+Shift+T", icon: "reopen", disabled: (s) => !s.canReopenClosedTab, onClick: () => closeAndRun(() => shellApi()?.reopenClosedTab()) },
  ],
  [
    { id: "menu-bookmarks", label: "Bookmarks", icon: "bookmarks", badge: (s) => (s.bookmarks.length > 0 ? String(s.bookmarks.length) : undefined), onClick: () => void shellApi()?.openOverlay("bookmarks") },
    { id: "menu-history", label: "History", shortcut: "Ctrl+H", icon: "history", onClick: () => void shellApi()?.openOverlay("history") },
    { id: "menu-downloads", label: "Downloads", shortcut: "Ctrl+J", icon: "downloads", badge: (s) => (s.downloads.length > 0 ? String(s.downloads.length) : undefined), onClick: () => void shellApi()?.openOverlay("downloads") },
    { id: "menu-find", label: "Find in Page", shortcut: "Ctrl+F", icon: "find", zoomRowAfter: true, onClick: () => void shellApi()?.openOverlay("find") },
    { id: "menu-print", label: "Print / Save PDF", shortcut: "Ctrl+P", icon: "print", onClick: () => closeAndRun(() => shellApi()?.printPage()) },
  ],
  [
    { id: "menu-command-deck", label: "Agent-OS Command Deck", icon: "deck", onClick: () => closeAndRun(() => shellApi()?.openHome("overview")) },
    { id: "menu-devtools", label: "Developer Tools", shortcut: "F12", icon: "devtools", onClick: () => closeAndRun(() => shellApi()?.openDevTools()) },
    {
      id: "menu-system-chrome",
      label: "Open in System Chrome",
      icon: "chrome",
      onClick: (s) => closeAndRun(() => {
        const tab = activeTabOf(s);
        return tab?.authHandoff
          ? shellApi()?.openInSystemChrome(tab.authHandoff.handoffUrl, { mode: "system-browser" })
          : shellApi()?.openInSystemChrome(tab?.url);
      }),
    },
    { id: "menu-about", label: "About Cairn", icon: "about", onClick: () => void shellApi()?.openOverlay("about") },
  ],
];

const STATUS_LABELS: Record<SpaceStatus, string> = { idle: "Idle", planning: "Planning", acting: "Acting", paused: "Paused", waiting_user: "Waiting", handoff: "HandOff", stopping: "Stopping", stopped: "Stopped" };
const themeLabelFor = (choice: ShellState["theme"]) => THEMES.find((t) => t.choice === choice)?.label ?? choice;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes, idx = 0;
  while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx += 1; }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}
function formatTimestamp(ms: number): string {
  if (!ms) return "";
  try { return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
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
let downloadsBadgeEl: HTMLSpanElement | null = null;
let menuZoomResetBtn: HTMLButtonElement | null = null;
let menuReopenBtn: HTMLButtonElement | null = null;
let menuThemeMetaEl: HTMLSpanElement | null = null;
let menuOrbButtons: HTMLButtonElement[] = [];
let omniboxCardEl: HTMLDivElement | null = null;
let omniboxListEl: HTMLDivElement | null = null;
let omniboxItems: OmniboxSuggestion[] = [];
let omniboxSelectedIndex = -1;
let omniboxAnchor: AnchorRect | null = null;

const omniboxChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(OMNIBOX_CHANNEL_NAME) : null;
const currentWindowId = (): number => currentState?.windowId ?? 0;

interface DownloadRowRefs {
  root: HTMLDivElement; nameEl: HTMLSpanElement; badgeEl: HTMLSpanElement; barEl: HTMLDivElement;
  fillEl: HTMLDivElement; bytesEl: HTMLSpanElement; btnGroup: HTMLDivElement; lastState: string; lastSavePath: string;
}
const downloadRows = new Map<string, DownloadRowRefs>();

function resetMountedRefs(): void {
  findCountEl = findInputEl = bookmarksListEl = historyListEl = downloadsListEl = downloadsBadgeEl = null;
  menuZoomResetBtn = menuReopenBtn = menuThemeMetaEl = null;
  omniboxCardEl = omniboxListEl = null;
  menuOrbButtons = [];
  downloadRows.clear();
}

function buildZoomRow(state: ShellState): HTMLElement {
  const row = el("div", "menu-zoom-row");
  const label = el("span", "menu-zoom-label");
  label.append(svg(ICONS.zoom, 18), el("span", undefined, "Zoom"));
  const ctrls = el("div", "zoom-controls");
  const zBtn = (id: string, text: string, aria: string, fn: () => void) => {
    const b = el("button", "zoom-ctrl-btn", text, { id, type: "button", "aria-label": aria });
    b.addEventListener("click", fn);
    return b;
  };
  menuZoomResetBtn = zBtn("menu-zoom-reset", `${Math.round((activeTabOf(state)?.zoomFactor ?? 1) * 100)}%`, "Reset zoom", () => void shellApi()?.setZoom("reset"));
  const fullBtn = zBtn("menu-fullscreen-btn", "F11", "Toggle Fullscreen", () => closeAndRun(() => shellApi()?.toggleFullscreen()));
  fullBtn.title = "Toggle Fullscreen (F11)";
  ctrls.append(zBtn("menu-zoom-out", "-", "Zoom out", () => void shellApi()?.setZoom("out")), menuZoomResetBtn, zBtn("menu-zoom-in", "+", "Zoom in", () => void shellApi()?.setZoom("in")), fullBtn);
  row.append(label, ctrls);
  return row;
}

function buildMenuPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-menu", undefined, { role: "menu", "aria-label": "Cairn Browser Menu" });
  const activeSpace = state.spaces.find((s) => s.spaceId === state.activeSpaceId) ?? state.spaces[0];

  const brandHead = el("div", "menu-brand-head");
  const brandLeft = el("div", "menu-brand-left");
  brandLeft.append(WAYSTONE_SVG(24), el("span", "menu-brand-title", "Cairn"), el("span", "badge-mono", `v${state.version || "3.1.0"}`));
  const statusChip = el("span", "status-chip");
  const statusDot = el("span", "space-dot");
  statusDot.dataset.status = activeSpace?.status || "idle";
  statusChip.append(statusDot, el("span", undefined, STATUS_LABELS[activeSpace?.status || "idle"]));
  brandHead.append(brandLeft, statusChip);
  card.appendChild(brandHead);

  const themeSec = el("div", "menu-section");
  const themeHead = el("div", "menu-head");
  menuThemeMetaEl = el("span", "menu-meta", themeLabelFor(state.theme), { id: "menu-theme-meta" });
  themeHead.append(el("span", "menu-label", "Studio Theme"), menuThemeMetaEl);
  const orbs = el("div", "theme-orbs", undefined, { role: "group", "aria-label": "Studio Theme" });
  menuOrbButtons = THEMES.map((opt) => {
    const btn = el("button", "theme-orb", undefined, {
      type: "button", "data-theme-choice": opt.choice, "aria-label": `Theme: ${opt.label}`,
      title: opt.label, "aria-pressed": state.theme === opt.choice ? "true" : "false",
    });
    btn.appendChild(el("span", `orb-dot ${opt.orbClass}`, undefined, { "aria-hidden": "true" }));
    btn.addEventListener("click", () => void shellApi()?.setTheme(opt.choice));
    orbs.appendChild(btn);
    return btn;
  });
  themeSec.append(themeHead, orbs);
  card.append(themeSec, el("div", "menu-sep"));

  for (const entries of MENU_SECTIONS) {
    const sec = el("div", "menu-section");
    for (const item of entries) {
      const btn = el("button", "menu-item", undefined, { id: item.id, type: "button", role: "menuitem" });
      if (item.disabled?.(state)) btn.disabled = true;
      const main = el("span", "menu-item-main");
      main.append(svg(ICONS[item.icon], 18), el("span", undefined, item.label));
      btn.appendChild(main);
      const badge = item.badge?.(state);
      if (badge) btn.appendChild(el("span", "menu-count-pill", badge));
      else if (item.shortcut) btn.appendChild(el("kbd", "menu-kbd", item.shortcut));
      btn.addEventListener("click", () => item.onClick(currentState ?? state));
      if (item.id === "menu-reopen-tab") menuReopenBtn = btn;
      sec.appendChild(btn);
      if (item.zoomRowAfter) sec.appendChild(buildZoomRow(state));
    }
    card.append(sec, el("div", "menu-sep"));
  }
  card.appendChild(el("div", "menu-footer", "Cairn Native Shell · Local-only"));
  return card;
}

function buildSpacesPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-spaces", undefined, { role: "dialog", "aria-label": "TaskSpaces" });
  if (state.overlayAnchor) card.style.left = `${Math.max(10, Math.min(state.overlayAnchor.x, Math.max(10, window.innerWidth - 352)))}px`;
  const head = el("div", "panel-header");
  head.append(el("h2", "panel-title", "TaskSpaces"), el("span", "badge-mono", String(state.spaces.length)));

  const list = el("div", "panel-list");
  for (const space of state.spaces) {
    const row = el("button", "space-row", undefined, { type: "button", "aria-current": space.spaceId === state.activeSpaceId ? "true" : "false" });
    const main = el("div", "space-row-main");
    const dot = el("span", "space-dot");
    dot.dataset.status = space.status;
    const textCol = el("div", "space-row-text");
    textCol.appendChild(el("span", "space-row-name truncate", space.name || space.spaceId));
    if (space.reason) textCol.appendChild(el("span", "space-row-reason truncate", space.reason));
    main.append(dot, textCol);
    const meta = el("div", "space-row-meta");
    meta.append(el("span", "iso-pill", space.isolation), el("span", "tab-count-text", `${space.tabCount}t`));
    row.append(main, meta);
    row.addEventListener("click", () => closeAndRun(() => shellApi()?.setSpace(space.spaceId)));
    list.appendChild(row);
  }
  const newBtn = el("button", "primary-btn", "+ New Isolated TaskSpace", { id: "spaces-new-btn", type: "button" });
  newBtn.addEventListener("click", () => closeAndRun(() => shellApi()?.newIsolatedSpace()));
  card.append(head, list, el("div", "menu-sep"), newBtn);
  return card;
}

const formatFindCount = (s: ShellState) =>
  !s.findState.text ? "0 / 0" : `${s.findState.matches > 0 ? s.findState.activeMatchOrdinal : 0} / ${s.findState.matches}`;

function buildFindPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-find", undefined, { role: "search", "aria-label": "Find in Page" });
  const input = el("input", "find-input", undefined, { id: "find-input", type: "text", placeholder: "Find in page...", "aria-label": "Find in page" });
  input.value = state.findState.text || "";
  findInputEl = input;
  const count = el("span", "find-count", formatFindCount(state), { id: "find-count" });
  findCountEl = count;

  const navBtn = (id: string, aria: string, title: string, icon: keyof typeof ICONS, fn: () => void) => {
    const b = el("button", "find-nav-btn", undefined, { id, type: "button", "aria-label": aria, title });
    b.appendChild(svg(ICONS[icon], 16));
    b.addEventListener("click", fn);
    return b;
  };
  const findNext = (forward: boolean) => { if (input.value) void shellApi()?.findInPage(input.value, { forward, findNext: true }); };
  input.addEventListener("input", () => void shellApi()?.findInPage(input.value, { forward: true, findNext: false }));
  input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); findNext(!ev.shiftKey); } });

  card.append(
    input, count,
    navBtn("find-prev-btn", "Previous match", "Previous match (Shift+Enter)", "up", () => findNext(false)),
    navBtn("find-next-btn", "Next match", "Next match (Enter)", "down", () => findNext(true)),
    navBtn("find-close-btn", "Close find bar", "Close (Esc)", "close", () => void shellApi()?.stopFindInPage()),
  );
  queueMicrotask(() => { input.focus(); input.select(); });
  return card;
}

function buildDrawerShell(opts: {
  title: string; listId: string; headerRight: HTMLElement;
  search?: { id: string; placeholder: string; ariaLabel: string; value: string; onInput: (v: string) => void };
}): { card: HTMLElement; listEl: HTMLDivElement } {
  const card = el("div", "overlay-card panel-drawer", undefined, { role: "dialog", "aria-label": opts.title });
  const head = el("div", "panel-header");
  head.append(el("h2", "panel-title", opts.title), opts.headerRight);
  card.appendChild(head);
  if (opts.search) {
    const s = opts.search;
    const input = el("input", "search-input", undefined, { id: s.id, type: "search", placeholder: s.placeholder, "aria-label": s.ariaLabel });
    input.value = s.value;
    input.addEventListener("input", () => s.onInput(input.value));
    card.appendChild(input);
    queueMicrotask(() => input.focus());
  }
  const listEl = el("div", "panel-list", undefined, { id: opts.listId });
  card.appendChild(listEl);
  return { card, listEl };
}

function renderLinkList(listEl: HTMLDivElement, items: Array<{ title: string; url: string }>, emptyText: string, rightNode: (i: number) => HTMLElement): void {
  if (items.length === 0) { listEl.replaceChildren(el("div", "drawer-empty", emptyText)); return; }
  const frag = document.createDocumentFragment();
  items.forEach((item, idx) => {
    const row = el("div", "drawer-item");
    const link = el("button", "drawer-item-link", undefined, { type: "button" });
    link.append(el("span", "drawer-item-title truncate", item.title || item.url), el("span", "drawer-item-sub truncate", item.url));
    link.addEventListener("click", () => closeAndRun(() => shellApi()?.navigate(item.url)));
    row.append(link, rightNode(idx));
    frag.appendChild(row);
  });
  listEl.replaceChildren(frag);
}

function renderBookmarksList(): void {
  if (!bookmarksListEl) return;
  const q = bookmarksQuery.trim().toLowerCase();
  const filtered = q ? bookmarksCache.filter((b) => (b.title || "").toLowerCase().includes(q) || b.url.toLowerCase().includes(q)) : bookmarksCache;
  renderLinkList(bookmarksListEl, filtered, "No matching bookmarks", (idx) => {
    const item = filtered[idx];
    const delBtn = el("button", "find-nav-btn", undefined, { type: "button", "aria-label": `Remove bookmark ${item.title || item.url}` });
    delBtn.appendChild(svg(ICONS.close, 15));
    delBtn.addEventListener("click", () => void shellApi()?.removeBookmark(item.url).then(() => { bookmarksCache = bookmarksCache.filter((b) => b.url !== item.url); renderBookmarksList(); }));
    return delBtn;
  });
}

function buildBookmarksPanel(state: ShellState): HTMLElement {
  const toggleBtn = el("button", "mini-btn", activeTabOf(state)?.bookmarked ? "Remove Current" : "+ Bookmark Page", { id: "bookmarks-toggle-current", type: "button" });
  toggleBtn.addEventListener("click", () => {
    const api = shellApi();
    if (api) void api.toggleBookmark().then(async () => { bookmarksCache = await api.getBookmarks(); renderBookmarksList(); });
  });
  const { card, listEl } = buildDrawerShell({
    title: "Bookmarks", listId: "bookmarks-list", headerRight: toggleBtn,
    search: { id: "bookmarks-search", placeholder: "Filter bookmarks...", ariaLabel: "Filter bookmarks", value: bookmarksQuery, onInput: (v) => { bookmarksQuery = v; renderBookmarksList(); } },
  });
  bookmarksListEl = listEl;
  bookmarksCache = state.bookmarks || [];
  renderBookmarksList();
  void shellApi()?.getBookmarks().then((items) => { if (Array.isArray(items) && mountedKind === "bookmarks") { bookmarksCache = items; renderBookmarksList(); } });
  return card;
}

function renderHistoryList(): void {
  if (historyListEl) renderLinkList(historyListEl, historyCache, "No browsing history", (idx) => el("span", "tab-count-text", formatTimestamp(historyCache[idx].visitedAt)));
}

function buildHistoryPanel(): HTMLElement {
  const clearBtn = el("button", "mini-btn", "Clear History", { id: "history-clear-btn", type: "button" });
  clearBtn.addEventListener("click", () => void shellApi()?.clearHistory().then(() => { historyCache = []; renderHistoryList(); }));
  const fetchHistory = (q: string) => void shellApi()?.getHistory(q).then((items) => {
    if (mountedKind === "history") { historyCache = Array.isArray(items) ? items : []; renderHistoryList(); }
  });
  const { card, listEl } = buildDrawerShell({
    title: "History", listId: "history-list", headerRight: clearBtn,
    search: { id: "history-search", placeholder: "Search history...", ariaLabel: "Search history", value: historyQuery, onInput: (v) => { historyQuery = v; fetchHistory(v); } },
  });
  historyListEl = listEl;
  fetchHistory(historyQuery);
  return card;
}

function syncDownloadRow(refs: DownloadRowRefs, dl: DownloadSummary): void {
  const name = dl.filename || "download";
  if (refs.nameEl.textContent !== name) refs.nameEl.textContent = name;
  if (refs.lastState !== dl.state) {
    refs.badgeEl.textContent = dl.state;
    refs.badgeEl.dataset.state = dl.state;
    refs.barEl.hidden = dl.state !== "progressing";
  }
  if (dl.state === "progressing") {
    const ratio = dl.totalBytes > 0 ? Math.max(0.02, Math.min(1, dl.receivedBytes / dl.totalBytes)) : 0.25;
    refs.fillEl.style.transform = `scaleX(${ratio})`;
  }
  const bytesText = dl.totalBytes > 0 ? `${formatBytes(dl.receivedBytes)} / ${formatBytes(dl.totalBytes)}` : formatBytes(dl.receivedBytes);
  if (refs.bytesEl.textContent !== bytesText) refs.bytesEl.textContent = bytesText;

  if (refs.lastState !== dl.state || refs.lastSavePath !== dl.savePath) {
    refs.lastState = dl.state;
    refs.lastSavePath = dl.savePath;
    const btns: HTMLElement[] = [];
    if (dl.state === "completed") {
      const b = el("button", "mini-btn", "Open", { type: "button" });
      b.addEventListener("click", () => void shellApi()?.openDownload(dl.id));
      btns.push(b);
    }
    if (dl.savePath) {
      const b = el("button", "mini-btn", "Show in Folder", { type: "button" });
      b.addEventListener("click", () => void shellApi()?.showDownloadInFolder(dl.id));
      btns.push(b);
    }
    refs.btnGroup.replaceChildren(...btns);
  }
}

function renderDownloadsList(downloads: DownloadSummary[]): void {
  if (!downloadsListEl) return;
  if (downloadsBadgeEl) downloadsBadgeEl.textContent = String(downloads.length);
  if (downloads.length === 0) { downloadRows.clear(); downloadsListEl.replaceChildren(el("div", "drawer-empty", "No downloads yet")); return; }
  if (downloadsListEl.firstElementChild?.classList.contains("drawer-empty")) downloadsListEl.replaceChildren();

  const keep = new Set(downloads.map((d) => d.id));
  for (const [id, refs] of downloadRows) if (!keep.has(id)) { refs.root.remove(); downloadRows.delete(id); }

  downloads.forEach((dl, index) => {
    let refs = downloadRows.get(dl.id);
    if (!refs) {
      const root = el("div", "dl-item");
      const head = el("div", "dl-head");
      const nameEl = el("span", "dl-name truncate");
      const badgeEl = el("span", "dl-state");
      head.append(nameEl, badgeEl);
      const barEl = el("div", "dl-bar");
      const fillEl = el("div", "dl-bar-fill");
      barEl.appendChild(fillEl);
      const actions = el("div", "dl-actions");
      const bytesEl = el("span", "dl-bytes");
      const btnGroup = el("div", "dl-btn-group");
      actions.append(bytesEl, btnGroup);
      root.append(head, barEl, actions);
      refs = { root, nameEl, badgeEl, barEl, fillEl, bytesEl, btnGroup, lastState: "", lastSavePath: "" };
      downloadRows.set(dl.id, refs);
    }
    syncDownloadRow(refs, dl);
    const cur = downloadsListEl!.children[index];
    if (cur !== refs.root) downloadsListEl!.insertBefore(refs.root, cur ?? null);
  });
}

function buildDownloadsPanel(state: ShellState): HTMLElement {
  downloadsBadgeEl = el("span", "badge-mono", String(state.downloads.length));
  const { card, listEl } = buildDrawerShell({ title: "Downloads", listId: "downloads-list", headerRight: downloadsBadgeEl });
  downloadsListEl = listEl;
  renderDownloadsList(state.downloads || []);
  void shellApi()?.getDownloads().then((items) => { if (Array.isArray(items) && mountedKind === "downloads") renderDownloadsList(items); });
  return card;
}

function positionOmniboxCard(card: HTMLDivElement, anchor?: AnchorRect | null): void {
  const winW = window.innerWidth || 1024;
  const width = anchor
    ? Math.min(Math.max(anchor.width, 360), Math.max(360, winW - 20))
    : Math.min(640, Math.max(320, winW - 20));
  const left = anchor
    ? Math.max(10, Math.min(anchor.x, Math.max(10, winW - width - 10)))
    : Math.max(10, Math.round((winW - width) / 2));
  card.style.left = `${left}px`;
  card.style.width = `${width}px`;
}

function selectOmniboxSuggestion(url: string): void {
  omniboxChannel?.postMessage({ type: "select", windowId: currentWindowId(), url } satisfies OmniboxChannelMessage);
  const api = shellApi();
  void api?.navigate(url);
  void api?.closeOverlay();
}

function updateOmniboxSelectionDom(): void {
  if (!omniboxListEl) return;
  const children = omniboxListEl.children;
  for (let i = 0; i < children.length; i += 1) {
    children[i].setAttribute("aria-selected", i === omniboxSelectedIndex ? "true" : "false");
  }
}

function renderOmniboxList(): void {
  if (!omniboxListEl) return;
  if (omniboxItems.length === 0) {
    omniboxListEl.replaceChildren(el("div", "omnibox-empty", "No matching bookmarks or history"));
    return;
  }
  const frag = document.createDocumentFragment();
  omniboxItems.forEach((item, idx) => {
    const row = el("button", "omnibox-row", undefined, {
      type: "button",
      role: "option",
      "aria-selected": idx === omniboxSelectedIndex ? "true" : "false",
    });
    const bookmarked = item.source === "bookmark" || item.source === "both";
    const icon = svg(ICONS[bookmarked ? "bookmarks" : "history"], 16, "0 0 16 16", "omnibox-row-icon");
    if (bookmarked) icon.setAttribute("data-bookmarked", "true");
    const textCol = el("div", "omnibox-row-text");
    textCol.append(
      el("span", "omnibox-row-title truncate", item.title || item.host || item.url),
      el("span", "omnibox-row-url truncate", item.url),
    );
    const meta = bookmarked
      ? el("span", "omnibox-row-badge", "Bookmark")
      : el("span", "omnibox-row-host truncate", item.host || "History");
    row.append(icon, textCol, meta);
    // mousedown prevents topbar blur from collapsing overlayView before navigation dispatches.
    row.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      selectOmniboxSuggestion(item.url);
    });
    row.addEventListener("mouseenter", () => {
      omniboxSelectedIndex = idx;
      updateOmniboxSelectionDom();
      omniboxChannel?.postMessage({ type: "hover", windowId: currentWindowId(), index: idx } satisfies OmniboxChannelMessage);
    });
    frag.appendChild(row);
  });
  omniboxListEl.replaceChildren(frag);
}

function buildOmniboxPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-omnibox", undefined, { role: "listbox", "aria-label": "Omnibox Suggestions" });
  omniboxCardEl = card;
  positionOmniboxCard(card, omniboxAnchor ?? state.overlayAnchor);
  const listEl = el("div", "omnibox-list", undefined, { id: "omnibox-list" });
  omniboxListEl = listEl;
  card.appendChild(listEl);
  renderOmniboxList();
  omniboxChannel?.postMessage({ type: "sync", windowId: currentWindowId() } satisfies OmniboxChannelMessage);
  return card;
}

omniboxChannel?.addEventListener("message", (ev) => {
  const msg = ev.data as OmniboxChannelMessage | undefined;
  if (!msg || msg.type !== "state" || (msg.windowId ?? 0) !== currentWindowId()) return;
  const sameUrls =
    omniboxItems.length === msg.items.length &&
    omniboxItems.every((item, idx) => item.url === msg.items[idx]?.url);
  omniboxAnchor = msg.anchor;
  omniboxItems = msg.items;
  omniboxSelectedIndex = msg.selectedIndex;
  if (mountedKind === "omnibox") {
    if (omniboxCardEl) positionOmniboxCard(omniboxCardEl, omniboxAnchor);
    if (sameUrls && omniboxListEl && omniboxListEl.children.length === omniboxItems.length) {
      updateOmniboxSelectionDom();
    } else {
      renderOmniboxList();
    }
  }
});

function buildAboutPanel(state: ShellState): HTMLElement {
  const card = el("div", "overlay-card panel-about", undefined, { role: "dialog", "aria-label": "About Cairn" });
  const titleRow = el("div", "about-title-row");
  titleRow.append(el("h2", "about-name", "Cairn"), el("span", "badge-mono", `v${state.version || "3.1.0"}`));
  const specs = el("dl", "about-specs");
  specs.append(
    el("dt", undefined, "Chromium Engine"), el("dd", undefined, state.chromeVersion || "Unknown"),
    el("dt", undefined, "Electron Shell"), el("dd", undefined, state.electronVersion || "Unknown"),
    el("dt", undefined, "Security Policy"), el("dd", undefined, "Local-only · Zero-Trust"),
  );
  const closeBtn = el("button", "ghost-btn", "Close", { id: "about-close-btn", type: "button" });
  closeBtn.addEventListener("click", () => void shellApi()?.closeOverlay());
  card.append(WAYSTONE_SVG(52), titleRow, el("p", "about-summary", "Zero-Trust AI-Native Desktop Browser · Local-only Command Deck & Isolated TaskSpaces"), specs, closeBtn);
  return card;
}

function updateMountedPanel(state: ShellState): void {
  if (mountedKind === "menu") {
    if (menuThemeMetaEl) menuThemeMetaEl.textContent = themeLabelFor(state.theme);
    for (const btn of menuOrbButtons) btn.setAttribute("aria-pressed", btn.dataset.themeChoice === state.theme ? "true" : "false");
    if (menuZoomResetBtn) menuZoomResetBtn.textContent = `${Math.round((activeTabOf(state)?.zoomFactor ?? 1) * 100)}%`;
    if (menuReopenBtn) menuReopenBtn.disabled = !state.canReopenClosedTab;
  } else if (mountedKind === "find") {
    if (findCountEl) findCountEl.textContent = formatFindCount(state);
    if (findInputEl && document.activeElement !== findInputEl && state.findState.text !== findInputEl.value) findInputEl.value = state.findState.text;
  } else if (mountedKind === "downloads") {
    renderDownloadsList(state.downloads || []);
  } else if (mountedKind === "bookmarks") {
    bookmarksCache = state.bookmarks || [];
    renderBookmarksList();
  } else if (mountedKind === "omnibox") {
    if (omniboxCardEl) positionOmniboxCard(omniboxCardEl, omniboxAnchor ?? state.overlayAnchor);
  }
}

function render(state: ShellState): void {
  currentState = state;
  document.documentElement.setAttribute("data-theme", state.resolvedTheme || "dark");
  const kind = state.activeOverlay || "none";
  backdrop.dataset.scrim = kind === "about" ? "true" : "false";

  if (kind === "none") {
    mountedKind = "none";
    omniboxItems = [];
    omniboxSelectedIndex = -1;
    omniboxAnchor = null;
    resetMountedRefs();
    backdrop.replaceChildren();
    return;
  }
  if (mountedKind === kind && backdrop.firstElementChild) { updateMountedPanel(state); return; }

  mountedKind = kind;
  resetMountedRefs();
function buildAgentHudPanel(state: ShellState): HTMLElement {
  const space = state.spaces.find((s) => s.spaceId === state.activeSpaceId) ?? state.spaces[0];
  const ov = space?.overlay;
  const wrap = el("div", undefined, undefined, { style: "position:fixed;inset:0;pointer-events:none" });
  const glow = el("div", "agent-glow-frame");
  const warn = ov?.state === "waiting_user" || ov?.state === "paused" || (ov?.risk && ov.risk !== "none");
  glow.dataset.warn = warn ? "true" : "false";
  const capsule = el("div", "agent-capsule", undefined, { role: "region", "aria-label": "Agent Control Capsule" });
  const info = el("div", "space-row-text");
  info.append(
    el("span", "space-row-name truncate", ov?.title || space?.name || "Task"),
    el("span", "space-row-reason truncate", ov?.caption || STATUS_LABELS[space?.status || "idle"]),
  );
  capsule.appendChild(info);
  if (ov?.risk && ov.risk !== "none") capsule.appendChild(el("span", "risk-badge", ov.risk));
  const handoffBtn = el("button", "agent-capsule-btn", "接管", { type: "button", "aria-label": "Take over control" });
  handoffBtn.addEventListener("click", () => void shellApi()?.closeOverlay());
  const orbBtn = el("button", "agent-orb-btn", String(state.spaces.length), { type: "button", "aria-label": "Open agent timeline" });
  orbBtn.addEventListener("click", () => void shellApi()?.openOverlay("orb-drawer"));
  capsule.appendChild(handoffBtn);
  wrap.append(glow, capsule, orbBtn);
  return wrap;
}

function buildOrbDrawerPanel(state: ShellState): HTMLElement {
  const space = state.spaces.find((s) => s.spaceId === state.activeSpaceId) ?? state.spaces[0];
  const entries = space?.overlay?.timeline ?? [];
  const card = el("div", "overlay-card panel-orb-drawer", undefined, { role: "dialog", "aria-label": "Agent Timeline Drawer" });
  const head = el("div", "panel-header");
  head.append(el("h2", "panel-title", "Timeline"), el("span", "badge-mono", `${entries.length}/64`));
  const list = el("div", "panel-list");
  if (!entries.length) {
    list.appendChild(el("div", "drawer-empty", "No redacted actions recorded yet."));
  } else {
    for (const item of entries.slice().reverse()) {
      const row = el("div", "timeline-row");
      row.append(el("span", undefined, `${item.kind} · ${item.targetType}`), el("span", undefined, `${item.resultCode} (${item.durationMs}ms)`));
      list.appendChild(row);
    }
  }
  // Visualization-only replay slider: never dispatches real actions or form submits.
  const replay = el("input", undefined, undefined, { type: "range", min: "0", max: String(Math.max(0, entries.length - 1)), value: String(Math.max(0, entries.length - 1)), "aria-label": "Redacted timeline replay" }) as HTMLInputElement;
  const closeBtn = el("button", "ghost-btn", "Close", { type: "button" });
  closeBtn.addEventListener("click", () => void shellApi()?.closeOverlay());
  card.append(head, list, replay, closeBtn);
  return card;
}

const builders: Partial<Record<OverlayKind, () => HTMLElement>> = {
    menu: () => buildMenuPanel(state), spaces: () => buildSpacesPanel(state), find: () => buildFindPanel(state),
    bookmarks: () => buildBookmarksPanel(state), history: () => buildHistoryPanel(),
    downloads: () => buildDownloadsPanel(state), omnibox: () => buildOmniboxPanel(state), about: () => buildAboutPanel(state),
    "agent-hud": () => buildAgentHudPanel(state), "orb-drawer": () => buildOrbDrawerPanel(state),
  };
  const panel = builders[kind]?.();
  backdrop.replaceChildren(...(panel ? [panel] : []));
}

const dismissOverlay = () => {
  if (currentState?.activeOverlay === "omnibox") {
    omniboxChannel?.postMessage({ type: "dismiss", windowId: currentWindowId() } satisfies OmniboxChannelMessage);
  }
  void (currentState?.activeOverlay === "find" ? shellApi()?.stopFindInPage() : shellApi()?.closeOverlay());
};
backdrop.addEventListener("mousedown", (ev) => { if (ev.target === backdrop) dismissOverlay(); });
window.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.preventDefault(); dismissOverlay(); } });

async function init(): Promise<void> {
  const api = shellApi();
  if (!api) return;
  try { render(await api.getState()); } catch { /* Wait for onState push if IPC races startup. */ }
  api.onState(render);
}
void init();
