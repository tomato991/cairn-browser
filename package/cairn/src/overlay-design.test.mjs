// src/overlay-design.test.mjs —— Neon overlay 纯函数 UI 设计系统用例
import { test } from "node:test";
import { strictEqual, ok, throws, deepEqual } from "node:assert/strict";
import {
  MAX_ACTION_CHARS,
  OVERLAY_STYLE,
  OVERLAY_STATES,
  escapeText,
  formatProgress,
  highlightHtml,
  normalizeActions,
  normalizeOverlayState,
  overlayHtml,
} from "./overlay-design.ts";

test("escapeText 转义 HTML 特殊字符", () => {
  strictEqual(
    escapeText("<script>alert('x')</script>"),
    "&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;",
  );
  strictEqual(escapeText('a & b "c"'), "a &amp; b &quot;c&quot;");
});

test("状态映射：canonical 四态与旧别名", () => {
  deepEqual(OVERLAY_STATES, ["idle", "planning", "acting", "blocked"]);
  for (const state of OVERLAY_STATES)
    strictEqual(normalizeOverlayState(state), state);
  strictEqual(normalizeOverlayState("working"), "acting");
  strictEqual(normalizeOverlayState("done"), "idle");
  strictEqual(normalizeOverlayState("error"), "blocked");
  strictEqual(normalizeOverlayState("bogus"), "acting");
  for (const state of OVERLAY_STATES)
    ok(
      overlayHtml({ text: "test", state }).includes(`is-${state}`),
      `${state} class missing`,
    );
});

test("overlayHtml 的 aria 语义：pill polite、日志 off", () => {
  const acting = overlayHtml({
    text: "Extracting pricing table",
    state: "acting",
    actions: ["Clicking @12"],
    expanded: true,
  });
  ok(acting.includes('role="status"'));
  ok(acting.includes('aria-live="polite"'));
  ok(acting.includes('aria-atomic="true"'));
  ok(acting.includes('aria-busy="true"'));
  ok(acting.includes('data-ego-overlay="status"'));
  ok(acting.includes('class="cairn-log" aria-live="off"'));
  ok(acting.includes("cairn-dot"));
  const planning = overlayHtml({ text: "t", state: "planning" });
  ok(planning.includes('aria-busy="true"'));
  for (const state of ["idle", "blocked"]) {
    const html = overlayHtml({ text: "t", state });
    ok(html.includes('aria-busy="false"'), `${state} busy`);
  }
});

test("idle/done 的空文本回退到 Standing by / Done", () => {
  const idle = overlayHtml({ text: "", state: "idle" });
  ok(idle.includes('<span class="cairn-text">Standing by</span>'));
  ok(idle.includes('aria-label="Standing by"'));
  const done = overlayHtml({ text: "  ", state: "done" });
  ok(done.includes('class="cairn-overlay is-idle"'));
  ok(done.includes('<span class="cairn-text">Done</span>'));
  ok(done.includes('aria-label="Done"'));
  const error = overlayHtml({ text: "boom", state: "error" });
  ok(error.includes('class="cairn-overlay is-blocked is-expanded"'));
  ok(error.includes('data-state="blocked"'));
});

test("intent 按码点截断到 120 并转义", () => {
  const long = overlayHtml({ text: "x".repeat(150) });
  ok(long.includes("x".repeat(120) + "…"));
  const emoji = overlayHtml({ text: "😀".repeat(130) });
  ok(emoji.includes("😀".repeat(120) + "…"));
  const escaped = overlayHtml({ text: "<script>alert(1)</script>" });
  ok(!escaped.includes("<script>"));
  ok(escaped.includes("&lt;script&gt;"));
});

test("actions：折叠态不渲染，展开态只保留最近三条且截断/转义", () => {
  const collapsed = overlayHtml({
    text: "t",
    state: "acting",
    actions: ["one", "two", "three"],
  });
  strictEqual(collapsed.includes("cairn-log"), false);

  const long = "y".repeat(90);
  const expanded = overlayHtml({
    text: "t",
    state: "acting",
    expanded: true,
    actions: ["a", "b", "c", "d", long, "  ", "<b>x</b>"],
  });
  ok(expanded.includes("cairn-log"));
  ok(expanded.includes(">d<"));
  ok(expanded.includes(">" + "y".repeat(MAX_ACTION_CHARS) + "…<"));
  ok(!expanded.includes("<b>x</b>"));
  ok(expanded.includes("&lt;b&gt;x&lt;/b&gt;"));
  strictEqual(expanded.split('class="cairn-action"').length - 1, 3);
  deepEqual(normalizeActions(["a", "b", "c", "d"]), ["b", "c", "d"]);
});

test("blocked 强制展开，即使 expanded 为 false", () => {
  const html = overlayHtml({
    text: "CAPTCHA detected",
    state: "blocked",
    expanded: false,
    actions: ["Opening challenge"],
  });
  ok(html.includes("is-blocked is-expanded"));
  ok(html.includes("cairn-log"));
  ok(html.includes("Opening challenge"));
});

test("progress：对象归一化与字符串截断", () => {
  strictEqual(formatProgress({ current: 3, total: 5 }), "3/5");
  strictEqual(formatProgress({ current: 9, total: 5 }), "5/5");
  strictEqual(formatProgress({ current: -2, total: 5 }), "0/5");
  strictEqual(formatProgress({ current: 1.9, total: 5.2 }), "1/5");
  strictEqual(formatProgress({ current: 0, total: 0 }), undefined);
  strictEqual(formatProgress("  step 3 / 5  "), "step 3 / 5");
  strictEqual(formatProgress("  "), undefined);
  strictEqual(formatProgress("1234567890123456"), "123456789012…");
  const html = overlayHtml({
    text: "Extracting pricing table",
    state: "acting",
    progress: { current: 3, total: 5 },
  });
  ok(html.includes('<span class="cairn-progress">3/5</span>'));
  strictEqual(
    overlayHtml({ text: "t", state: "acting" }).includes("cairn-progress"),
    false,
  );
});

test("detail 转义并截断", () => {
  const html = overlayHtml({ text: "t", detail: "<b>x</b>" });
  ok(!html.includes("<b>"));
  ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
  const long = overlayHtml({ text: "t", detail: "y".repeat(90) });
  ok(long.includes("y".repeat(80) + "…"));
  strictEqual(overlayHtml({ text: "t" }).includes("cairn-detail"), false);
});

test("highlightHtml：2px 标记、@N 标签与微动作 label", () => {
  throws(() => highlightHtml({ ref: "abc" }), /Invalid ref/);
  throws(() => highlightHtml({ ref: "#5" }), /Invalid ref/);
  const marked = highlightHtml({ ref: "5", label: "Clicking" });
  ok(marked.includes('class="cairn-highlight"'));
  ok(marked.includes('<span class="cairn-ref">@5</span>'));
  ok(marked.includes('<span class="cairn-label">Clicking</span>'));
  ok(marked.includes('data-ego-overlay-mark="highlight"'));
  ok(!marked.includes("cairn-overlay"));
  const blocked = highlightHtml({ ref: "@7", state: "error" });
  ok(blocked.includes("is-blocked"));
  ok(blocked.includes('data-state="blocked"'));
  strictEqual(highlightHtml({ ref: "@5" }).includes("cairn-label"), false);
  const escaped = highlightHtml({ ref: "@5", label: "<b>x</b>" });
  ok(!escaped.includes("<b>"));
  ok(escaped.includes("&lt;b&gt;x&lt;/b&gt;"));
  const long = highlightHtml({ ref: "@5", label: "z".repeat(40) });
  ok(long.includes("z".repeat(24) + "…"));
});

test("CSS 含 Obsidian 磨砂玻璃 tokens、浅色反色、语义状态点、reduced-motion 且不污染 :root", () => {
  ok(OVERLAY_STYLE.includes("--cairn-surface:rgba(13,16,23,0.84)"));
  ok(OVERLAY_STYLE.includes("--cairn-fg:#F4F6FA"));
  ok(OVERLAY_STYLE.includes("--cairn-secondary:#94A3B8"));
  ok(OVERLAY_STYLE.includes("--cairn-border:rgba(255,255,255,0.14)"));
  ok(OVERLAY_STYLE.includes("backdrop-filter:blur(14px) saturate(140%)"));
  ok(OVERLAY_STYLE.includes("#64D2FF"));
  ok(OVERLAY_STYLE.includes("#34D399"));
  ok(OVERLAY_STYLE.includes("#F5B041"));
  ok(
    OVERLAY_STYLE.includes(
      "@media (prefers-color-scheme:light){.cairn-overlay,.cairn-highlight{--cairn-surface:rgba(255,255,255,0.86);",
    ),
  );
  ok(OVERLAY_STYLE.includes("@media (prefers-reduced-motion:reduce)"));
  ok(OVERLAY_STYLE.includes("cubic-bezier(0.22,1,0.36,1)"));
  ok(OVERLAY_STYLE.includes("pointer-events:none"));
  ok(OVERLAY_STYLE.includes("border:2px solid var(--cairn-accent)"));
  ok(OVERLAY_STYLE.includes("border-radius:10px"));
  ok(OVERLAY_STYLE.includes("border-radius:4px"));
  ok(OVERLAY_STYLE.includes("font-family:Inter"));
  ok(OVERLAY_STYLE.includes("JetBrains Mono"));
  ok(!OVERLAY_STYLE.includes(":root{"));
  ok(!OVERLAY_STYLE.includes("@import"));
  ok(!OVERLAY_STYLE.includes("http"));
});

test("overlayHtml 输出确定", () => {
  const html = overlayHtml({
    text: "<script>alert(1)</script>",
    state: "planning",
    actions: ["a", "b"],
    progress: { current: 1, total: 2 },
    expanded: true,
  });
  strictEqual(
    html,
    overlayHtml({
      text: "<script>alert(1)</script>",
      state: "planning",
      actions: ["a", "b"],
      progress: { current: 1, total: 2 },
      expanded: true,
    }),
  );
});
