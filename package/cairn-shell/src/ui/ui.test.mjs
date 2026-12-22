import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const THEMES = ["dark", "light", "aurora", "amber", "crimson", "paper"];
const REQUIRED_TOKENS = [
  "--shell-bg",
  "--shell-surface",
  "--shell-elevated",
  "--shell-border",
  "--shell-text",
  "--shell-muted",
  "--shell-accent",
  "--shell-accent-soft",
  "--shell-danger",
  "--shell-success",
  "--shell-warn",
  "--shell-shadow",
];

function readUiFile(name) {
  return fs.readFileSync(path.join(__dirname, name), "utf8");
}

function parseHexColor(hex) {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((ch) => {
    const s = ch / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(parseHexColor(hexA));
  const l2 = relativeLuminance(parseHexColor(hexB));
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

function extractThemeBlocks(css) {
  const blocks = new Map();
  const re = /html\[data-theme="([a-z]+)"\]\s*\{([^}]*)\}/g;
  let match;
  while ((match = re.exec(css)) !== null) {
    blocks.set(match[1], match[2]);
  }
  return blocks;
}

function extractCssVar(block, name) {
  const m = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(block);
  return m ? m[1].trim() : null;
}

async function loadEsbuild() {
  const candidates = [
    path.resolve(__dirname, "../../../cairn/node_modules/esbuild/lib/main.js"),
    path.resolve(__dirname, "../../node_modules/esbuild/lib/main.js"),
  ];

  try {
    const gitCommon = execFileSync(
      "git",
      ["-C", __dirname, "rev-parse", "--git-common-dir"],
      { encoding: "utf8" },
    ).trim();
    if (gitCommon) {
      const commonRoot = path.resolve(__dirname, gitCommon, "..");
      candidates.push(
        path.join(commonRoot, "package/cairn/node_modules/esbuild/lib/main.js"),
      );
    }
  } catch {
    // Not in a git worktree or git unavailable; continue with remaining candidates.
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      return mod.default ?? mod;
    }
  }

  const resolved = require.resolve("esbuild");
  const mod = await import(pathToFileURL(resolved).href);
  return mod.default ?? mod;
}

describe("cairn-shell UI themes & design hygiene", () => {
  it("defines all 6 Cairn themes with required CSS tokens and WCAG AA contrast >= 4.5:1", () => {
    const css = readUiFile("themes.css");
    const blocks = extractThemeBlocks(css);

    for (const theme of THEMES) {
      const block = blocks.get(theme);
      assert.ok(block, `Missing CSS block for data-theme="${theme}"`);
      for (const token of REQUIRED_TOKENS) {
        const val = extractCssVar(block, token);
        assert.ok(val, `Theme "${theme}" missing token ${token}`);
      }

      const bg = extractCssVar(block, "--shell-bg");
      const surface = extractCssVar(block, "--shell-surface");
      const text = extractCssVar(block, "--shell-text");
      const muted = extractCssVar(block, "--shell-muted");
      assert.ok(
        contrastRatio(text, bg) >= 4.5,
        `Theme "${theme}" text/bg contrast below 4.5:1`,
      );
      assert.ok(
        contrastRatio(text, surface) >= 4.5,
        `Theme "${theme}" text/surface contrast below 4.5:1`,
      );
      assert.ok(
        contrastRatio(muted, surface) >= 4.5,
        `Theme "${theme}" muted/surface contrast below 4.5:1`,
      );
    }

    assert.match(css, /prefers-reduced-motion:\s*reduce/);
  });

  it("contains zero external CDN links, zero emojis, zero inline scripts, and zero Google Chrome branding", () => {
    const files = ["themes.css", "shared.css", "shared.ts", "omnibox-rank.ts", "topbar.html", "topbar.ts", "overlay.html", "overlay.ts", "cockpit.html", "cockpit.ts"];
    const forbiddenExternal = [
      /https:\/\/fonts\./i,
      /cdn\.jsdelivr/i,
      /unpkg\.com/i,
      /cdnjs\.cloudflare/i,
    ];
    const forbiddenBranding = [/Google Chrome/i, /About Chrome/i];
    const emojiRe = /\p{Extended_Pictographic}/u;

    for (const file of files) {
      const content = readUiFile(file);
      for (const pattern of forbiddenExternal) {
        assert.equal(
          pattern.test(content),
          false,
          `${file} must not reference external CDN (${pattern})`,
        );
      }
      for (const pattern of forbiddenBranding) {
        assert.equal(
          pattern.test(content),
          false,
          `${file} must not contain Chrome branding (${pattern})`,
        );
      }
      assert.equal(
        emojiRe.test(content),
        false,
        `${file} must contain zero emojis`,
      );
    }

    for (const htmlFile of ["topbar.html", "overlay.html", "cockpit.html"]) {
      const html = readUiFile(htmlFile);
      assert.match(html, /href=["']\.\/themes\.css["']/, `${htmlFile} must link themes.css`);
      assert.match(html, /href=["']\.\/shared\.css["']/, `${htmlFile} must link shared.css`);
      const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
      assert.ok(scriptTags.length >= 1, `${htmlFile} should include its compiled script`);
      for (const tag of scriptTags) {
        assert.match(tag[1], /\bsrc=["']\.\/(topbar|overlay|cockpit)\.js["']/);
        assert.equal(tag[2].trim(), "", `${htmlFile} must not use inline script bodies`);
      }
    }
    const cockpitTs = readUiFile("cockpit.ts");
    assert.equal(/\binnerHTML\b/.test(cockpitTs), false, "cockpit.ts must never use innerHTML");
    for (const uiScript of ["topbar.ts", "overlay.ts", "cockpit.ts"]) {
      const src = readUiFile(uiScript);
      assert.equal(/\b(fetch|XMLHttpRequest|WebSocket)\b/.test(src), false, `${uiScript} must not perform network calls under connect-src 'none'`);
    }
  });

  it("exposes all required accessible topbar controls and overlay menu items", () => {
    const topbarHtml = readUiFile("topbar.html");
    const overlayHtml = readUiFile("overlay.html");
    const sharedCss = readUiFile("shared.css");
    const sharedTs = readUiFile("shared.ts");
    const overlayTs = readUiFile("overlay.ts");

    for (const requiredId of [
      "id=\"omnibox-input\"",
      "id=\"cairn-menu-btn\"",
      "id=\"new-tab-btn\"",
      "id=\"space-pill\"",
      "id=\"handoff-pill\"",
      "id=\"cockpit-toggle\"",
      "id=\"downloads-btn\"",
      "id=\"theme-orb-btn\"",
      "id=\"bookmark-btn\"",
      "id=\"zoom-badge\"",
      "id=\"win-min-btn\"",
      "id=\"win-max-btn\"",
      "id=\"win-close-btn\"",
      "id=\"auth-handoff-bar\"",
      "id=\"auth-handoff-message\"",
      "id=\"auth-handoff-auto-route\"",
      "id=\"auth-handoff-btn\"",
      "id=\"auth-handoff-dismiss\"",
    ]) {
      assert.ok(topbarHtml.includes(requiredId), `topbar.html missing ${requiredId}`);
    }

    assert.match(topbarHtml, /height:\s*86px/);
    assert.match(topbarHtml, /height:\s*42px/);
    assert.match(topbarHtml, /height:\s*44px/);
    assert.match(topbarHtml, /-webkit-app-region:\s*drag/);

    const emblemSvgMatch = /id="home-emblem-btn"[\s\S]*?<svg[^>]*width="(\d+)"[^>]*height="(\d+)"/i.exec(topbarHtml);
    assert.ok(emblemSvgMatch, "topbar.html missing #home-emblem-btn SVG dimensions");
    assert.ok(Number(emblemSvgMatch[1]) >= 26 && Number(emblemSvgMatch[2]) >= 26, "emblem SVG must be >= 26px");

    assert.equal(overlayHtml.includes("backdrop-filter"), false, "overlay.html must have 0 backdrop-filter occurrences");
    for (const uiAsset of ["themes.css", "shared.css", "topbar.html", "overlay.html", "cockpit.html"]) {
      assert.equal(readUiFile(uiAsset).includes("backdrop-filter"), false, `${uiAsset} must have 0 backdrop-filter occurrences`);
    }
    assert.match(overlayHtml, /contain:\s*layout style paint/);
    assert.match(topbarHtml, /contain:\s*layout style paint/);

    for (const [name, content] of [["topbar.html", topbarHtml], ["overlay.html", overlayHtml], ["cockpit.html", readUiFile("cockpit.html")], ["shared.css", sharedCss]]) {
      for (const m of content.matchAll(/(?:font-size:|font:\s*\d+\s+)(\d+(?:\.\d+)?)px/g)) {
        assert.ok(Number(m[1]) >= 11.5, `${name} contains sub-11.5px font-size: ${m[0]}`);
      }
    }

    for (const themeChoice of ["system", ...THEMES]) {
      assert.ok(
        sharedTs.includes(`choice: "${themeChoice}"`),
        `shared.ts missing theme choice "${themeChoice}"`,
      );
    }

    for (const menuLabel of [
      "New Tab",
      "New Window",
      "New Isolated TaskSpace",
      "Reopen Closed Tab",
      "Bookmarks",
      "History",
      "Downloads",
      "Find in Page",
      "Print / Save PDF",
      "Agent-OS Command Deck",
      "Developer Tools",
      "Open in System Chrome",
      "About Cairn",
      "Cairn Native Shell · Local-only",
    ]) {
      assert.ok(
        overlayTs.includes(`"${menuLabel}"`),
        `overlay.ts missing menu item "${menuLabel}"`,
      );
    }
  });

  it("bundles topbar.ts, overlay.ts, and cockpit.ts cleanly with esbuild without errors", async () => {
    const esbuild = await loadEsbuild();
    for (const entry of ["topbar.ts", "overlay.ts", "cockpit.ts"]) {
      const result = await esbuild.build({
        entryPoints: [path.join(__dirname, entry)],
        bundle: true,
        platform: "browser",
        format: "iife",
        write: false,
      });
      assert.equal(result.errors.length, 0, `${entry} esbuild errors`);
      assert.ok(result.outputFiles[0].text.length > 500, `${entry} bundle unexpectedly small`);
    }
  });

  it("filters rendered tab strip and activeTab fallback strictly to state.windowId", async () => {
    const esbuild = await loadEsbuild();
    const bundled = await esbuild.build({
      entryPoints: [path.join(__dirname, "topbar.ts")],
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
    });

    const elements = new Map();
    const makeNode = (tag = "div") => {
      const node = {
        tagName: tag.toUpperCase(),
        className: "",
        dataset: {},
        attrs: {},
        children: [],
        style: {},
        textContent: "",
        title: "",
        value: "",
        hidden: false,
        disabled: false,
        parentNode: null,
        get childNodes() { return this.children; },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
        addEventListener() {},
        focus() {},
        select() {},
        blur() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 32 }),
        appendChild(item) { return this.insertBefore(item, null); },
        append(...items) { for (const x of items) this.insertBefore(x, null); },
        replaceChildren(...items) {
          for (const c of this.children) c.parentNode = null;
          this.children = [];
          this.append(...items);
        },
        insertBefore(item, ref) {
          if (item.parentNode) {
            item.parentNode.children = item.parentNode.children.filter((c) => c !== item);
          }
          item.parentNode = this;
          if (!ref) { this.children.push(item); return item; }
          const idx = this.children.indexOf(ref);
          if (idx >= 0) this.children.splice(idx, 0, item);
          else this.children.push(item);
          return item;
        },
        remove() {
          if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
          this.parentNode = null;
        },
      };
      return node;
    };

    for (const id of [
      "space-pill", "space-dot", "space-name", "space-iso", "tab-strip", "win-max-btn",
      "nav-back-btn", "nav-forward-btn", "nav-reload-btn", "omnibox-chip", "omnibox-chip-label",
      "omnibox-input", "zoom-badge", "bookmark-btn", "bookmark-star-path", "handoff-pill",
      "handoff-dot", "handoff-label", "cockpit-toggle", "downloads-btn", "dl-progress-ring", "dl-ring-fill",
      "dl-badge", "theme-orb-dot", "theme-orb-btn", "cairn-menu-btn", "home-emblem-btn", "new-tab-btn",
      "win-min-btn", "win-close-btn", "nav-home-btn",
    ]) {
      elements.set(id, makeNode());
    }

    let stateListener = null;
    const baseState = {
      version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      windowId: 1, activeSpaceId: "default", activeTabId: "t1", activeOverlay: "none",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      spaces: [{ spaceId: "default", name: "Default", isolation: "shared", status: "idle", tabCount: 2 }],
      tabs: [
        { tabId: "t1", spaceId: "default", windowId: 1, title: "Win1", url: "https://win1.example/", loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false, active: true, bookmarked: false, zoomFactor: 1 },
        { tabId: "t2", spaceId: "default", windowId: 2, title: "Win2", url: "https://win2.example/", loading: false, canGoBack: true, canGoForward: false, audible: false, muted: false, active: false, bookmarked: false, zoomFactor: 1 },
      ],
      downloads: [], bookmarks: [], findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    };

    const sandbox = {
      document: {
        documentElement: makeNode("html"),
        activeElement: null,
        getElementById: (id) => elements.get(id) ?? null,
        createElement: (tag) => makeNode(tag),
        createElementNS: (_ns, tag) => makeNode(tag),
      },
      window: {
        cairnShell: {
          getState: async () => baseState,
          onState: (cb) => { stateListener = cb; },
          onFocusOmnibox: () => {},
        },
        addEventListener() {},
      },
    };
    vm.runInNewContext(bundled.outputFiles[0].text, sandbox);
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof stateListener, "function");

    const tabStrip = elements.get("tab-strip");
    assert.deepEqual(tabStrip.children.map((n) => n.dataset.tabId), ["t1"]);
    assert.equal(elements.get("omnibox-input").value, "https://win1.example/");
    assert.equal(elements.get("nav-back-btn").disabled, true);

    // Even when activeTabId is null and Window #2 has an active tab in the same space, Window #1 must not pick it up
    stateListener({
      ...baseState,
      activeTabId: null,
      tabs: [
        { ...baseState.tabs[0], active: false },
        { ...baseState.tabs[1], active: true },
      ],
    });
    assert.deepEqual(tabStrip.children.map((n) => n.dataset.tabId), ["t1"]);
    assert.equal(elements.get("omnibox-input").value, "");
    assert.equal(elements.get("nav-back-btn").disabled, true);
  });

  it("wires topbar #omnibox-input and overlay omnibox dropdown via BroadcastChannel with keyboard & mousedown race guard", async () => {
    const esbuild = await loadEsbuild();
    const [topbarBundle, overlayBundle] = await Promise.all(
      ["topbar.ts", "overlay.ts"].map((entry) =>
        esbuild.build({
          entryPoints: [path.join(__dirname, entry)],
          bundle: true,
          platform: "browser",
          format: "iife",
          write: false,
        }),
      ),
    );

    const overlayHtml = readUiFile("overlay.html");
    assert.match(overlayHtml, /\.panel-omnibox\b/);
    assert.match(overlayHtml, /\.omnibox-row\[aria-selected="true"\]/);

    // Shared in-memory BroadcastChannel bus across topbar and overlay sandboxes.
    const channels = new Set();
    class FakeBroadcastChannel {
      constructor(name) {
        this.name = name;
        this.listeners = [];
        channels.add(this);
      }
      addEventListener(type, fn) {
        if (type === "message") this.listeners.push(fn);
      }
      postMessage(data) {
        const cloned = structuredClone(data);
        for (const ch of channels) {
          if (ch !== this && ch.name === this.name) {
            for (const fn of ch.listeners) fn({ data: cloned });
          }
        }
      }
    }

    const makeDomNode = (tag = "div") => ({
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      attrs: {},
      children: [],
      listeners: {},
      style: {},
      textContent: "",
      title: "",
      value: "",
      hidden: false,
      disabled: false,
      parentNode: null,
      get childNodes() { return this.children; },
      get firstElementChild() { return this.children[0] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      emit(type, ev = {}) {
        for (const fn of this.listeners[type] ?? []) fn(ev);
      },
      focus() { if (this._doc) this._doc.activeElement = this; },
      select() {},
      blur() { if (this._doc && this._doc.activeElement === this) { this._doc.activeElement = null; this.emit("blur"); } },
      getBoundingClientRect: () => ({ left: 120, top: 44, width: 600, height: 36 }),
      appendChild(item) { return this.insertBefore(item, null); },
      append(...items) { for (const x of items) this.insertBefore(x, null); },
      replaceChildren(...items) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this.append(...items);
      },
      insertBefore(item, ref) {
        if (item.tagName === "FRAGMENT") {
          const kids = [...item.children];
          for (const k of kids) this.insertBefore(k, ref);
          return item;
        }
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter((c) => c !== item);
        item.parentNode = this;
        if (!ref) { this.children.push(item); return item; }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, item);
        else this.children.push(item);
        return item;
      },
      remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      },
    });

    const topbarEls = new Map();
    const topbarDoc = {
      documentElement: makeDomNode("html"),
      activeElement: null,
      getElementById: (id) => topbarEls.get(id) ?? null,
      createElement: (tag) => makeDomNode(tag),
      createElementNS: (_ns, tag) => makeDomNode(tag),
    };
    for (const id of [
      "space-pill", "space-dot", "space-name", "space-iso", "tab-strip", "win-max-btn",
      "nav-back-btn", "nav-forward-btn", "nav-reload-btn", "omnibox-chip", "omnibox-chip-label",
      "omnibox-input", "auth-handoff-chip", "auth-handoff-btn", "auth-handoff-dismiss",
      "zoom-badge", "bookmark-btn", "bookmark-star-path", "handoff-pill",
      "handoff-dot", "handoff-label", "cockpit-toggle", "downloads-btn", "dl-progress-ring", "dl-ring-fill",
      "dl-badge", "theme-orb-dot", "theme-orb-btn", "cairn-menu-btn", "home-emblem-btn", "new-tab-btn",
      "win-min-btn", "win-close-btn", "nav-home-btn",
    ]) {
      const node = makeDomNode();
      node._doc = topbarDoc;
      topbarEls.set(id, node);
    }

    const overlayBackdrop = makeDomNode("div");
    const overlayDoc = {
      documentElement: makeDomNode("html"),
      activeElement: null,
      getElementById: (id) => (id === "overlay-backdrop" ? overlayBackdrop : null),
      createElement: (tag) => makeDomNode(tag),
      createElementNS: (_ns, tag) => makeDomNode(tag),
      createDocumentFragment: () => makeDomNode("fragment"),
    };

    const navigations = [];
    const stateListeners = [];
    let currentState = {
      version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      windowId: 1, activeSpaceId: "default", activeTabId: "t1", activeOverlay: "none",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      spaces: [{ spaceId: "default", name: "Default", isolation: "shared", status: "idle", tabCount: 1 }],
      tabs: [
        { tabId: "t1", spaceId: "default", windowId: 1, title: "Home", url: "https://start.example/", loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false, active: true, bookmarked: false, zoomFactor: 1 },
      ],
      downloads: [],
      bookmarks: [{ url: "https://docs.cairn.dev/api", title: "Cairn API", createdAt: Date.now() }],
      findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    };

    const pushOverlay = (kind, anchor) => {
      currentState = { ...currentState, activeOverlay: kind, overlayAnchor: anchor };
      for (const fn of stateListeners) fn(currentState);
    };

    const sharedApi = {
      getState: async () => currentState,
      onState: (cb) => { stateListeners.push(cb); },
      onFocusOmnibox: () => {},
      getBookmarks: async () => currentState.bookmarks,
      getHistory: async () => [
        { url: "https://github.com/cairn-org/cairn", title: "Cairn GitHub", visitedAt: Date.now() },
      ],
      openOverlay: async (kind, anchor) => { pushOverlay(kind, anchor); },
      closeOverlay: async () => { pushOverlay("none", undefined); },
      navigate: async (url) => { navigations.push(url); },
    };

    vm.runInNewContext(topbarBundle.outputFiles[0].text, {
      document: topbarDoc,
      BroadcastChannel: FakeBroadcastChannel,
      setTimeout,
      clearTimeout,
      window: { cairnShell: sharedApi, addEventListener() {} },
    });
    vm.runInNewContext(overlayBundle.outputFiles[0].text, {
      document: overlayDoc,
      BroadcastChannel: FakeBroadcastChannel,
      queueMicrotask,
      window: { cairnShell: sharedApi, innerWidth: 1280, addEventListener() {} },
    });
    await new Promise((r) => setImmediate(r));

    const input = topbarEls.get("omnibox-input");
    input.focus();
    input.emit("focus");
    input.value = "cairn";
    input.emit("input");

    // Wait past 80ms debounce.
    await new Promise((r) => setTimeout(r, 110));

    assert.equal(currentState.activeOverlay, "omnibox");
    assert.equal(topbarDoc.activeElement, input, "omniboxInput must keep focus while omnibox overlay is open");
    const panel = overlayBackdrop.children[0];
    assert.ok(panel, "overlay should mount .panel-omnibox");
    const listEl = panel.children[0];
    assert.equal(listEl.children.length, 2);

    // ArrowDown highlights first item, Enter navigates and closes overlay.
    input.emit("keydown", { key: "ArrowDown", preventDefault() {} });
    assert.equal(listEl.children[0].getAttribute("aria-selected"), "true");
    input.emit("keydown", { key: "Enter", preventDefault() {} });
    assert.equal(navigations[0], "https://docs.cairn.dev/api");
    assert.equal(currentState.activeOverlay, "none");

    // Reopen, test mousedown click race guard (blur before 120ms must not lose click).
    input.focus();
    input.emit("focus");
    input.value = "github";
    input.emit("input");
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(currentState.activeOverlay, "omnibox");
    const row = overlayBackdrop.children[0].children[0].children[0];
    input.blur();
    row.emit("mousedown", { preventDefault() {} });
    assert.equal(navigations[1], "https://github.com/cairn-org/cairn");
    assert.equal(currentState.activeOverlay, "none");

    // Reopen, test Escape restores active URL and closes overlay.
    input.focus();
    input.emit("focus");
    input.value = "cairn";
    input.emit("input");
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(currentState.activeOverlay, "omnibox");
    input.emit("keydown", { key: "Escape", preventDefault() {} });
    assert.equal(input.value, "https://start.example/");
    assert.equal(currentState.activeOverlay, "none");

    // Test paste handler unwraps multi-line wrapped OAuth URLs and leaves normal text untouched.
    let prevented = false;
    let caretRange = null;
    input.focus();
    input.emit("focus");
    input.value = "old";
    input.selectionStart = 0;
    input.selectionEnd = 3;
    input.setSelectionRange = (s, e) => { caretRange = [s, e]; };

    const wrapped5 =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=764086051850.apps.googleu\n     sercontent.com&scope=openid";
    input.emit("paste", {
      clipboardData: { getData: () => wrapped5 },
      preventDefault() { prevented = true; },
    });
    const unwrapped5 =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=764086051850.apps.googleusercontent.com&scope=openid";
    assert.equal(prevented, true);
    assert.equal(input.value, unwrapped5);
    assert.deepEqual(caretRange, [unwrapped5.length, unwrapped5.length]);

    // Also test 1-space continuation indent without selectionRange (stub DOM fallback).
    prevented = false;
    delete input.selectionStart;
    delete input.selectionEnd;
    delete input.setSelectionRange;
    const wrapped1 = "https://accounts.google.com/o/oauth2?client_id=abc.apps.googleu\n sercontent.com";
    input.emit("paste", {
      clipboardData: { getData: () => wrapped1 },
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(input.value, "https://accounts.google.com/o/oauth2?client_id=abc.apps.googleusercontent.com");

    // Normal non-URL text paste must not be prevented.
    prevented = false;
    input.value = "";
    input.emit("paste", {
      clipboardData: { getData: () => "cairn\n  native shell" },
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, false);
    assert.equal(input.value, "");
  });

  it("syncs #cockpit-toggle aria-pressed, invokes toggleCockpit(), and renders cockpit.ts safely via textContent across all 6 themes", async () => {
    const esbuild = await loadEsbuild();
    const [topbarBundle, cockpitBundle] = await Promise.all(
      ["topbar.ts", "cockpit.ts"].map((entry) =>
        esbuild.build({
          entryPoints: [path.join(__dirname, entry)],
          bundle: true,
          platform: "browser",
          format: "iife",
          write: false,
        }),
      ),
    );

    const makeDomNode = (tag = "div") => ({
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      attrs: {},
      children: [],
      listeners: {},
      style: {},
      textContent: "",
      title: "",
      value: "",
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 100,
      parentNode: null,
      get childNodes() { return this.children; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      emit(type, ev = {}) {
        for (const fn of this.listeners[type] ?? []) fn(ev);
      },
      focus() {},
      select() {},
      blur() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 32 }),
      appendChild(item) { return this.insertBefore(item, null); },
      append(...items) { for (const x of items) this.insertBefore(x, null); },
      replaceChildren(...items) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this.append(...items);
      },
      insertBefore(item, ref) {
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter((c) => c !== item);
        item.parentNode = this;
        if (!ref) { this.children.push(item); return item; }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, item);
        else this.children.push(item);
        return item;
      },
      remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      },
    });

    const topbarEls = new Map();
    for (const id of [
      "space-pill", "space-dot", "space-name", "space-iso", "tab-strip", "win-max-btn",
      "nav-back-btn", "nav-forward-btn", "nav-reload-btn", "omnibox-chip", "omnibox-chip-label",
      "omnibox-input", "auth-handoff-chip", "auth-handoff-btn", "auth-handoff-dismiss",
      "zoom-badge", "bookmark-btn", "bookmark-star-path", "handoff-pill",
      "handoff-dot", "handoff-label", "cockpit-toggle", "downloads-btn", "dl-progress-ring", "dl-ring-fill",
      "dl-badge", "theme-orb-dot", "theme-orb-btn", "cairn-menu-btn", "home-emblem-btn", "new-tab-btn",
      "win-min-btn", "win-close-btn", "nav-home-btn",
    ]) {
      topbarEls.set(id, makeDomNode());
    }

    const cockpitEls = new Map();
    for (const id of [
      "cockpit-mode-badge", "cockpit-close-btn", "open-3d-studio", "cockpit-origin-chip", "cockpit-tab-meta",
      "cockpit-transcript", "cockpit-form", "cockpit-input", "cockpit-send-btn",
      "cmd-status", "cmd-tabs", "cmd-spaces", "cmd-help",
    ]) {
      cockpitEls.set(id, makeDomNode());
    }
    cockpitEls.get("cmd-status").setAttribute("data-cmd", "/status");

    const toggleCalls = [];
    const newTabCalls = [];
    const stateListeners = [];
    let currentState = {
      version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      windowId: 1, activeSpaceId: "default", activeTabId: "t1", activeOverlay: "none",
      windowMaximized: false, fullscreen: false, cockpitOpen: false, canReopenClosedTab: false,
      spaces: [{ spaceId: "default", name: "Default", isolation: "shared", status: "idle", tabCount: 1 }],
      tabs: [
        { tabId: "t1", spaceId: "default", windowId: 1, title: "Docs", url: "https://user:pw@app.example.com:8443/p?token=xyz", loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false, active: true, bookmarked: false, zoomFactor: 1 },
      ],
      downloads: [], bookmarks: [], findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    };

    const sharedApi = {
      getState: async () => currentState,
      onState: (cb) => { stateListeners.push(cb); },
      onFocusOmnibox: () => {},
      newTab: async (url, spaceId) => {
        newTabCalls.push({ url, spaceId });
        return { tabId: "studio-tab-1" };
      },
      toggleCockpit: async (open) => {
        toggleCalls.push(open);
        const next = typeof open === "boolean" ? open : !currentState.cockpitOpen;
        currentState = { ...currentState, cockpitOpen: next };
        for (const fn of stateListeners) fn(currentState);
        return next;
      },
      cockpitStatus: async () => ({ mode: "offline", endpoint: null, reason: "Offline local mode" }),
      cockpitQuery: async (prompt) => ({
        ok: true,
        mode: "offline",
        reply: `Echo: ${prompt} <img src=x onerror=alert(1)>`,
      }),
    };

    const topbarDoc = {
      documentElement: makeDomNode("html"),
      activeElement: null,
      getElementById: (id) => topbarEls.get(id) ?? null,
      createElement: (tag) => makeDomNode(tag),
      createElementNS: (_ns, tag) => makeDomNode(tag),
    };
    const cockpitDoc = {
      documentElement: makeDomNode("html"),
      activeElement: null,
      getElementById: (id) => cockpitEls.get(id) ?? null,
      createElement: (tag) => makeDomNode(tag),
      createElementNS: (_ns, tag) => makeDomNode(tag),
    };

    vm.runInNewContext(topbarBundle.outputFiles[0].text, {
      document: topbarDoc,
      setTimeout,
      clearTimeout,
      window: { cairnShell: sharedApi, addEventListener() {} },
    });
    vm.runInNewContext(cockpitBundle.outputFiles[0].text, {
      document: cockpitDoc,
      URL,
      setTimeout,
      clearTimeout,
      window: { cairnShell: sharedApi, addEventListener() {} },
    });
    await new Promise((r) => setImmediate(r));

    const toggleBtn = topbarEls.get("cockpit-toggle");
    assert.equal(toggleBtn.getAttribute("aria-pressed"), "false");
    toggleBtn.emit("click");
    await new Promise((r) => setImmediate(r));
    assert.equal(toggleCalls.length, 1);
    assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");

    // Verify all 6 themes propagate to cockpit html[data-theme]
    for (const theme of THEMES) {
      currentState = { ...currentState, resolvedTheme: theme };
      for (const fn of stateListeners) fn(currentState);
      assert.equal(cockpitDoc.documentElement.getAttribute("data-theme"), theme);
    }

    // Verify origin chip strips query parameters and credentials
    assert.equal(cockpitEls.get("cockpit-origin-chip").textContent, "https://app.example.com:8443");

    // Verify XSS payload is rendered strictly as literal textContent (zero innerHTML)
    const xssPayload = "<script>alert(1)</script>";
    const cockpitInput = cockpitEls.get("cockpit-input");
    cockpitInput.value = xssPayload;
    cockpitEls.get("cockpit-form").emit("submit", { preventDefault() {} });
    await new Promise((r) => setImmediate(r));

    const transcript = cockpitEls.get("cockpit-transcript");
    const lastTwo = transcript.children.slice(-2);
    assert.equal(lastTwo.length, 2);
    assert.equal(lastTwo[0].getAttribute("data-role"), "user");
    assert.equal(lastTwo[0].children[1].tagName, "P");
    assert.equal(lastTwo[0].children[1].textContent, xssPayload);
    assert.equal(lastTwo[0].children[1].innerHTML, undefined);
    assert.equal(lastTwo[1].getAttribute("data-role"), "assistant");
    assert.equal(lastTwo[1].children[1].textContent, `Echo: ${xssPayload} <img src=x onerror=alert(1)>`);

    // Verify #open-3d-studio button opens a cairn://3d tab via newTab("cairn://3d")
    const cockpitHtml = readUiFile("cockpit.html");
    assert.ok(cockpitHtml.includes('id="open-3d-studio"'), "cockpit.html must expose #open-3d-studio launcher button");
    cockpitEls.get("open-3d-studio").emit("click");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(newTabCalls, [{ url: "cairn://3d", spaceId: undefined }]);

    // Verify Escape closes cockpit
    cockpitInput.emit("keydown", { key: "Escape", preventDefault() {} });
    await new Promise((r) => setImmediate(r));
    assert.equal(toggleCalls.at(-1), false);
    assert.equal(toggleBtn.getAttribute("aria-pressed"), "false");
  });

  it("enforces cockpit.ts requestSeq gating, 200-message ring cap, and topbar.ts 0-mutation renderTabs cache", async () => {
    const esbuild = await loadEsbuild();
    const [topbarBundle, cockpitBundle] = await Promise.all(
      ["topbar.ts", "cockpit.ts"].map((entry) =>
        esbuild.build({
          entryPoints: [path.join(__dirname, entry)],
          bundle: true,
          platform: "browser",
          format: "iife",
          target: "chrome120",
          write: false,
        }),
      ),
    );

    const makeCounters = () => ({ attrWrites: 0, textWrites: 0 });
    const topbarCounters = makeCounters();
    const cockpitCounters = makeCounters();
    const makeDomNode = (tagName = "div", counters = topbarCounters) => ({
      tagName: tagName.toUpperCase(),
      className: "",
      dataset: {},
      attrs: {},
      children: [],
      listeners: {},
      style: {},
      _text: "",
      _hidden: false,
      title: "",
      value: "",
      disabled: false,
      scrollTop: 0,
      scrollHeight: 100,
      parentNode: null,
      get childNodes() { return this.children; },
      get firstElementChild() { return this.children[0] ?? null; },
      get textContent() { return this._text; },
      set textContent(v) { counters.textWrites += 1; this._text = String(v); },
      get hidden() { return this._hidden; },
      set hidden(v) { this._hidden = Boolean(v); },
      setAttribute(k, v) { counters.attrWrites += 1; this.attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
      removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      emit(type, ev = {}) {
        for (const fn of this.listeners[type] ?? []) fn(ev);
      },
      focus() {},
      select() {},
      blur() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 32 }),
      appendChild(item) { return this.insertBefore(item, null); },
      append(...items) { for (const x of items) this.insertBefore(x, null); },
      replaceChildren(...items) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this.append(...items);
      },
      insertBefore(item, ref) {
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter((c) => c !== item);
        item.parentNode = this;
        if (!ref) { this.children.push(item); return item; }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, item);
        else this.children.push(item);
        return item;
      },
      remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      },
    });

    const topbarEls = new Map();
    for (const id of [
      "space-pill", "space-dot", "space-name", "space-iso", "tab-strip", "win-max-btn",
      "nav-back-btn", "nav-forward-btn", "nav-reload-btn", "omnibox-chip", "omnibox-chip-label",
      "omnibox-input", "auth-handoff-chip", "auth-handoff-btn", "auth-handoff-dismiss",
      "zoom-badge", "bookmark-btn", "bookmark-star-path", "handoff-pill",
      "handoff-dot", "handoff-label", "cockpit-toggle", "downloads-btn", "dl-progress-ring", "dl-ring-fill",
      "dl-badge", "theme-orb-dot", "theme-orb-btn", "cairn-menu-btn", "home-emblem-btn", "new-tab-btn",
      "win-min-btn", "win-close-btn", "nav-home-btn",
    ]) {
      topbarEls.set(id, makeDomNode("div", topbarCounters));
    }

    const cockpitEls = new Map();
    for (const id of [
      "cockpit-mode-badge", "cockpit-close-btn", "open-3d-studio", "cockpit-origin-chip", "cockpit-tab-meta",
      "cockpit-transcript", "cockpit-form", "cockpit-input", "cockpit-send-btn",
      "cmd-status", "cmd-tabs", "cmd-spaces", "cmd-help",
    ]) {
      cockpitEls.set(id, makeDomNode("div", cockpitCounters));
    }

    const pendingQueries = [];
    const stateListeners = [];
    const state = {
      version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      windowId: 1, activeSpaceId: "default", activeTabId: "t1", activeOverlay: "none",
      windowMaximized: false, fullscreen: false, cockpitOpen: true, canReopenClosedTab: false,
      spaces: [{ spaceId: "default", name: "Default", isolation: "shared", status: "idle", tabCount: 1 }],
      tabs: [
        { tabId: "t1", spaceId: "default", windowId: 1, title: "Docs", url: "https://docs.example.com", loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false, active: true, bookmarked: false, zoomFactor: 1 },
        { tabId: "t2", spaceId: "default", windowId: 1, title: "Home", url: "https://home.example.com", loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false, active: false, bookmarked: false, zoomFactor: 1 },
      ],
      downloads: [], bookmarks: [], findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    };

    const sharedApi = {
      getState: async () => state,
      onState: (cb) => { stateListeners.push(cb); },
      onFocusOmnibox: () => {},
      cockpitStatus: async () => ({ mode: "loopback", endpoint: "http://127.0.0.1:11434", reason: "ok" }),
      cockpitQuery: (prompt) => new Promise((resolve) => { pendingQueries.push({ prompt, resolve }); }),
    };

    vm.runInNewContext(topbarBundle.outputFiles[0].text, {
      document: {
        documentElement: makeDomNode("html", topbarCounters),
        activeElement: null,
        getElementById: (id) => topbarEls.get(id) ?? null,
        createElement: (tag) => makeDomNode(tag, topbarCounters),
        createElementNS: (_ns, tag) => makeDomNode(tag, topbarCounters),
      },
      setTimeout,
      clearTimeout,
      window: { cairnShell: sharedApi, addEventListener() {} },
    });
    vm.runInNewContext(cockpitBundle.outputFiles[0].text, {
      document: {
        documentElement: makeDomNode("html", cockpitCounters),
        activeElement: null,
        getElementById: (id) => cockpitEls.get(id) ?? null,
        createElement: (tag) => makeDomNode(tag, cockpitCounters),
        createElementNS: (_ns, tag) => makeDomNode(tag, cockpitCounters),
      },
      URL,
      setTimeout,
      clearTimeout,
      window: { cairnShell: sharedApi, addEventListener() {} },
    });
    await new Promise((r) => setImmediate(r));

    // Topbar: pushing identical state again must cause 0 DOM attribute/text writes
    const attrBefore = topbarCounters.attrWrites;
    const textBefore = topbarCounters.textWrites;
    for (const cb of stateListeners) cb({ ...state, tabs: state.tabs.map((t) => ({ ...t })) });
    assert.equal(topbarCounters.attrWrites, attrBefore);
    assert.equal(topbarCounters.textWrites, textBefore);

    // Cockpit: supersede req1 with req2; late req1 must NOT clear sendBtn.disabled or append stale reply
    const cockpitInput = cockpitEls.get("cockpit-input");
    const cockpitForm = cockpitEls.get("cockpit-form");
    const sendBtn = cockpitEls.get("cockpit-send-btn");
    const transcript = cockpitEls.get("cockpit-transcript");

    cockpitInput.value = "first";
    cockpitForm.emit("submit", { preventDefault() {} });
    assert.equal(sendBtn.disabled, true);

    cockpitInput.value = "second";
    cockpitForm.emit("submit", { preventDefault() {} });
    assert.equal(pendingQueries.length, 2);

    pendingQueries[0].resolve({ ok: true, mode: "loopback", reply: "STALE_REPLY_1" });
    await new Promise((r) => setImmediate(r));
    assert.equal(sendBtn.disabled, true, "stale req1 completion must not clear active loading state for req2");
    assert.equal(transcript.children.some((c) => c.children[1]?.textContent === "STALE_REPLY_1"), false);

    pendingQueries[1].resolve({ ok: true, mode: "loopback", reply: "FRESH_REPLY_2" });
    await new Promise((r) => setImmediate(r));
    assert.equal(sendBtn.disabled, false);
    assert.equal(transcript.children.at(-1)?.children[1]?.textContent, "FRESH_REPLY_2");

    // Cockpit: transcript ring buffer caps at MAX_TRANSCRIPT_MESSAGES = 200
    for (let i = 0; i < 210; i += 1) {
      cockpitInput.value = `msg-${i}`;
      cockpitForm.emit("submit", { preventDefault() {} });
      pendingQueries.at(-1).resolve({ ok: true, mode: "loopback", reply: `reply-${i}` });
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(transcript.children.length, 200);
  });

  it("shows Trusted Chrome Handoff Bar, syncs focused stale omnibox URL, toggles opt-in, and handles no_browser", async () => {
    const esbuild = await loadEsbuild();
    const topbarBundle = await esbuild.build({
      entryPoints: [path.join(__dirname, "topbar.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      target: "chrome120",
    });

    const makeNode = (tag = "div") => ({
      tagName: tag.toUpperCase(),
      className: "",
      _text: "",
      _hidden: false,
      checked: false,
      value: "",
      title: "",
      disabled: false,
      attrs: {},
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      listeners: {},
      get childNodes() { return this.children; },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v); },
      get hidden() { return this._hidden; },
      set hidden(v) { this._hidden = Boolean(v); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      emit(type, ev = {}) {
        for (const fn of this.listeners[type] ?? []) fn(ev);
      },
      focus() { if (this._doc) this._doc.activeElement = this; },
      select() {},
      blur() { if (this._doc && this._doc.activeElement === this) this._doc.activeElement = null; },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 32 }),
      appendChild(item) { return this.insertBefore(item, null); },
      append(...items) { for (const x of items) this.insertBefore(x, null); },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      insertBefore(item, ref) {
        item.parentNode = this;
        if (!ref) { this.children.push(item); return item; }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, item);
        else this.children.push(item);
        return item;
      },
      remove() {},
    });

    const topbarEls = new Map();
    const topbarDoc = {
      documentElement: makeNode("html"),
      activeElement: null,
      getElementById: (id) => topbarEls.get(id) ?? null,
      createElement: (tag) => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
    };
    for (const id of [
      "shell-topbar", "space-pill", "space-dot", "space-name", "space-iso", "tab-strip", "win-max-btn",
      "nav-back-btn", "nav-forward-btn", "nav-reload-btn", "omnibox-chip", "omnibox-chip-label",
      "omnibox-input", "auth-handoff-bar", "auth-handoff-message", "auth-handoff-auto-route",
      "auth-handoff-btn", "auth-handoff-dismiss",
      "zoom-badge", "bookmark-btn", "bookmark-star-path", "handoff-pill",
      "handoff-dot", "handoff-label", "cockpit-toggle", "downloads-btn", "dl-progress-ring", "dl-ring-fill",
      "dl-badge", "theme-orb-dot", "theme-orb-btn", "cairn-menu-btn", "home-emblem-btn", "new-tab-btn",
      "win-min-btn", "win-close-btn", "nav-home-btn",
    ]) {
      const n = makeNode();
      n._doc = topbarDoc;
      topbarEls.set(id, n);
    }
    topbarEls.get("auth-handoff-bar").hidden = true;

    const handoffOpenCalls = [];
    const autoRouteCalls = [];
    let dismissCalls = 0;
    const stateListeners = [];
    const baseState = {
      version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      windowId: 1, activeSpaceId: "default", activeTabId: "t1", activeOverlay: "none",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      trustedGoogleAutoRoute: false,
      spaces: [{ spaceId: "default", name: "Default", isolation: "shared", status: "idle", tabCount: 1 }],
      tabs: [
        {
          tabId: "t1", spaceId: "default", windowId: 1, title: "Gemini",
          url: "https://gemini.google.com/app",
          loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false,
          active: true, bookmarked: false, zoomFactor: 1,
          authHandoff: null,
        },
      ],
      downloads: [], bookmarks: [], findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    };

    vm.runInNewContext(topbarBundle.outputFiles[0].text, {
      document: topbarDoc,
      setTimeout,
      clearTimeout,
      window: {
        cairnShell: {
          getState: async () => baseState,
          onState: (cb) => { stateListeners.push(cb); },
          onFocusOmnibox: () => {},
          openAuthHandoff: (url) => {
            handoffOpenCalls.push(url);
            return Promise.resolve({ launched: true, url });
          },
          setTrustedGoogleAutoRoute: (enabled) => {
            autoRouteCalls.push(enabled);
            return Promise.resolve({ trustedGoogleAutoRoute: enabled });
          },
          dismissAuthHandoff: () => { dismissCalls += 1; return Promise.resolve(true); },
        },
        addEventListener() {},
      },
    });
    await new Promise((r) => setImmediate(r));

    const headerEl = topbarEls.get("shell-topbar");
    const omniboxInput = topbarEls.get("omnibox-input");
    const bar = topbarEls.get("auth-handoff-bar");
    const msgEl = topbarEls.get("auth-handoff-message");
    const autoRouteBox = topbarEls.get("auth-handoff-auto-route");
    const handoffBtn = topbarEls.get("auth-handoff-btn");
    const dismissBtn = topbarEls.get("auth-handoff-dismiss");
    assert.equal(bar.hidden, true);
    assert.equal(omniboxInput.value, "https://gemini.google.com/app");

    // Simulate user still holding focus in omnibox when Google redirects to /v3/signin/rejected
    omniboxInput.focus();
    omniboxInput.emit("focus");
    assert.equal(topbarDoc.activeElement, omniboxInput);

    const rejectedUrl = "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fgemini.google.com%2Fapp";
    const rejectedState = {
      ...baseState,
      tabs: [
        {
          ...baseState.tabs[0],
          url: rejectedUrl,
          authHandoff: {
            reason: "google_embedded_signin_rejected",
            provider: "Google",
            blockedUrl: rejectedUrl,
            handoffUrl: "https://gemini.google.com/app",
            dismissed: false,
            mode: "rejected",
            forceSyncOmnibox: true,
          },
        },
      ],
    };
    for (const cb of stateListeners) cb(rejectedState);

    assert.equal(omniboxInput.value, rejectedUrl, "Focused stale omnibox URL must be overwritten on /signin/rejected");
    assert.equal(topbarDoc.activeElement, null, "Focused omnibox must blur on forced auth rejection sync");
    assert.equal(bar.hidden, false);
    assert.equal(headerEl.dataset.handoff, "true");
    assert.equal(bar.dataset.mode, "rejected");
    assert.match(msgEl.textContent, /Google blocks sign-in in embedded views/);
    assert.equal(handoffBtn.hidden, false);
    assert.equal(handoffBtn.textContent, "Open in Trusted Chrome");

    // Clicking primary CTA invokes openAuthHandoff
    handoffBtn.emit("click");
    assert.deepEqual(handoffOpenCalls, ["https://gemini.google.com/app"]);

    // Routed confirmation state
    const routedState = {
      ...baseState,
      trustedGoogleAutoRoute: true,
      tabs: [
        {
          ...baseState.tabs[0],
          authHandoff: {
            reason: "trusted_chrome_routed",
            provider: "Google",
            blockedUrl: "https://gemini.google.com/app",
            handoffUrl: "https://gemini.google.com/app",
            dismissed: false,
            mode: "routed",
            browserName: "Chrome",
            forceSyncOmnibox: true,
          },
        },
      ],
    };
    for (const cb of stateListeners) cb(routedState);
    assert.equal(bar.hidden, false);
    assert.equal(bar.dataset.mode, "routed");
    assert.equal(msgEl.textContent, "Opened in Trusted Chrome.");
    assert.equal(autoRouteBox.checked, true);

    // Toggling opt-in checkbox persists via setTrustedGoogleAutoRoute
    autoRouteBox.checked = false;
    autoRouteBox.emit("change");
    assert.deepEqual(autoRouteCalls, [false]);

    // Missing browser guidance hides CTA and shows install hint
    const noBrowserState = {
      ...baseState,
      tabs: [
        {
          ...baseState.tabs[0],
          authHandoff: {
            reason: "no_system_browser",
            provider: "Google",
            blockedUrl: "https://gemini.google.com/app",
            handoffUrl: "https://gemini.google.com/app",
            dismissed: false,
            mode: "no_browser",
            installHint: "Install Chrome, Brave, or Firefox to sign in with Google.",
            forceSyncOmnibox: true,
          },
        },
      ],
    };
    for (const cb of stateListeners) cb(noBrowserState);
    assert.equal(bar.dataset.mode, "no_browser");
    assert.equal(handoffBtn.hidden, true);
    assert.equal(handoffBtn.disabled, true);
    assert.match(msgEl.textContent, /Install Chrome, Brave, or Firefox/);

    // Dismissing ("Stay here") hides bar and clears data-handoff
    dismissBtn.emit("click");
    assert.equal(dismissCalls, 1);
    assert.equal(bar.hidden, true);
    assert.equal(headerEl.dataset.handoff, undefined);

    // Popup/window.open handoff with forceSyncOmnibox: false must NOT clobber/blur focused omnibox draft on opener tab
    omniboxInput.focus();
    omniboxInput.emit("focus");
    omniboxInput.value = "draft-search";
    omniboxInput.emit("input");
    const popupRoutedState = {
      ...baseState,
      tabs: [
        {
          ...baseState.tabs[0],
          url: "https://example.com",
          authHandoff: {
            reason: "trusted_chrome_routed",
            provider: "Google",
            blockedUrl: "https://gemini.google.com/app",
            handoffUrl: "https://gemini.google.com/app",
            dismissed: false,
            mode: "routed",
            browserName: "Chrome",
            forceSyncOmnibox: false,
          },
        },
      ],
    };
    for (const cb of stateListeners) cb(popupRoutedState);
    assert.equal(bar.hidden, false);
    assert.equal(bar.dataset.mode, "routed");
    assert.equal(topbarDoc.activeElement, omniboxInput);
    assert.equal(omniboxInput.value, "draft-search");
  });

  it("agent-hud updates live, dispatches controlTask, syncs tokens, and orb-drawer replays ascending timeline", async () => {
    const esbuild = await loadEsbuild();
    const overlayBundle = await esbuild.build({
      entryPoints: [path.join(__dirname, "overlay.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      target: "chrome120",
    });
    const makeDomNode = (tag = "div") => ({
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      attrs: {},
      children: [],
      listeners: {},
      style: {},
      textContent: "",
      title: "",
      value: "",
      hidden: false,
      disabled: false,
      parentNode: null,
      get childNodes() { return this.children; },
      get firstElementChild() { return this.children[0] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      emit(type, ev = {}) { for (const fn of this.listeners[type] ?? []) fn(ev); },
      appendChild(item) { return this.insertBefore(item, null); },
      append(...items) { for (const x of items) this.insertBefore(x, null); },
      replaceChildren(...items) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this.append(...items);
      },
      insertBefore(item, ref) {
        if (item.tagName === "FRAGMENT") {
          for (const k of [...item.children]) this.insertBefore(k, ref);
          return item;
        }
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter((c) => c !== item);
        item.parentNode = this;
        if (!ref) { this.children.push(item); return item; }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, item);
        else this.children.push(item);
        return item;
      },
      remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      },
    });
    class FakeBroadcastChannel {
      constructor() {}
      addEventListener() {}
      postMessage() {}
    }
    const overlayBackdrop = makeDomNode("div");
    const docRoot = makeDomNode("html");
    const cssVars = new Map();
    docRoot.style = { setProperty: (k, v) => cssVars.set(k, v) };
    const overlayDoc = {
      documentElement: docRoot,
      activeElement: null,
      getElementById: (id) => (id === "overlay-backdrop" ? overlayBackdrop : null),
      createElement: (tag) => makeDomNode(tag),
      createElementNS: (_ns, tag) => makeDomNode(tag),
      createDocumentFragment: () => makeDomNode("fragment"),
    };
    const commands = [];
    const listeners = [];
    let state = {
      version: "3.1.0", chromeVersion: "159", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      windowId: 1, activeSpaceId: "s1", activeTabId: "t1", activeOverlay: "agent-hud",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      spaces: [{
        spaceId: "s1", name: "Dock", isolation: "shared", status: "acting", tabCount: 1,
        overlay: {
          overlayProtocol: 1, backend: "electron_shell", spaceId: "s1", epoch: 4, seq: 1,
          state: "acting", authority: "agent", ownership: "user", risk: "none",
          title: "Dock Task", caption: "正在分析", reason: "", controls: ["pause", "takeover", "stop"],
          pendingActionCount: 0,
          timeline: [
            { seq: 2, tsMs: 2000, kind: "click", phase: "success", targetType: "button", resultCode: "ok", durationMs: 18 },
            { seq: 1, tsMs: 1000, kind: "navigate", phase: "success", targetType: "page", resultCode: "ok", durationMs: 42 },
          ],
          updatedAt: 2000,
        },
      }],
      tabs: [], downloads: [], bookmarks: [],
      findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    };
    const api = {
      getState: async () => state,
      onState: (cb) => { listeners.push(cb); },
      openOverlay: async (kind) => { state = { ...state, activeOverlay: kind }; for (const cb of listeners) cb(state); },
      closeOverlay: async () => { state = { ...state, activeOverlay: "none" }; for (const cb of listeners) cb(state); },
      controlTask: async (params) => { commands.push(params); },
    };
    vm.runInNewContext(overlayBundle.outputFiles[0].text, {
      document: overlayDoc,
      BroadcastChannel: FakeBroadcastChannel,
      queueMicrotask,
      Date,
      window: { cairnShell: api, innerWidth: 1280, addEventListener() {} },
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(cssVars.get("--cairn-capsule-height"), "54px");
    assert.equal(cssVars.get("--cairn-orb-size"), "34px");

    const wrap = overlayBackdrop.children[0];
    const glow = wrap.children[0];
    const capsule = wrap.children[1];
    assert.equal(glow.dataset.warn, "false");
    const controlsEl = capsule.children[2];
    assert.equal(controlsEl.children.length, 3);
    controlsEl.children[1].emit("click");
    assert.equal(commands.length, 1);
    assert.equal(commands[0].command, "takeover");
    assert.equal(commands[0].leaseEpoch, 4);

    // Live update while mounted must update glow, risk, caption, and controls
    state = {
      ...state,
      spaces: [{
        ...state.spaces[0],
        status: "handoff",
        overlay: {
          ...state.spaces[0].overlay,
          epoch: 5, seq: 2, state: "waiting_user", authority: "user", risk: "login",
          caption: "等待用户", controls: ["resume", "stop"],
        },
      }],
    };
    for (const cb of listeners) cb(state);
    assert.equal(glow.dataset.warn, "true");
    assert.equal(capsule.children[1].textContent, "login");
    assert.equal(controlsEl.children.length, 2);
    assert.equal(controlsEl.children[0].getAttribute("data-kind"), "resume");

    // Open orb-drawer, verify ascending seq ordering and interactive replay slider
    wrap.children[2].emit("click");
    const card = overlayBackdrop.children[0];
    const listEl = card.children[1];
    const previewEl = card.children[2];
    const replayEl = card.children[3];
    assert.equal(listEl.children.length, 2);
    assert.match(listEl.children[0].children[0].textContent, /^#1 /);
    assert.match(listEl.children[1].children[0].textContent, /^#2 /);
    replayEl.value = "0";
    replayEl.emit("input");
    assert.equal(listEl.children[0].dataset.active, "true");
    assert.equal(listEl.children[1].dataset.active, "false");
    assert.match(previewEl.textContent, /^Preview #1:/);
  });
});
