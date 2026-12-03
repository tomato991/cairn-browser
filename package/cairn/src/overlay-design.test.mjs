// src/overlay-design.test.mjs —— 纯函数 UI 设计系统用例
import { test } from "node:test";
import { strictEqual, ok, throws } from "node:assert/strict";
import {
  OVERLAY_STYLE,
  escapeText,
  highlightHtml,
  overlayHtml,
} from "./overlay-design.ts";

test("escapeText 转义 HTML 特殊字符", () => {
  strictEqual(
    escapeText("<script>alert('x')</script>"),
    "&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;",
  );
  strictEqual(escapeText('a & b "c"'), "a &amp; b &quot;c&quot;");
});

test("overlayHtml 渲染全部状态类", () => {
  for (const state of ["idle", "working", "done", "error"])
    ok(
      overlayHtml({ text: "test", state }).includes(
        `class="cairn-overlay is-${state}"`,
      ),
      `${state} class missing`,
    );
  strictEqual(overlayHtml({ text: "test" }).includes("is-working"), true);
});

test("overlayHtml 的 aria 属性与 busy 语义", () => {
  const working = overlayHtml({ text: "test", state: "working" });
  strictEqual(working.includes('role="status"'), true);
  strictEqual(working.includes('aria-live="polite"'), true);
  strictEqual(working.includes('aria-atomic="true"'), true);
  strictEqual(working.includes('aria-busy="true"'), true);
  strictEqual(working.includes('data-ego-overlay="status"'), true);
  strictEqual(working.includes("cairn-progress-bar"), true);
  const done = overlayHtml({ text: "test", state: "done" });
  strictEqual(done.includes('aria-busy="false"'), true);
  strictEqual(done.includes("cairn-progress"), false);
});

test("overlayHtml 空文本仍生成文本节点", () => {
  strictEqual(
    overlayHtml({ text: "" }).includes('<div class="cairn-text"></div>'),
    true,
  );
});

test("overlayHtml 超长文本按码点截断", () => {
  const long = "x".repeat(150);
  const html = overlayHtml({ text: long });
  ok(html.includes("…"));
  ok(html.includes("x".repeat(120)));
  const emoji = overlayHtml({ text: "😀".repeat(130) });
  ok(emoji.includes("😀".repeat(120) + "…"));
});

test("overlayHtml detail 转义并截断", () => {
  const html = overlayHtml({ text: "t", detail: "<b>x</b>" });
  ok(!html.includes("<b>"));
  ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
  const long = overlayHtml({ text: "t", detail: "y".repeat(90) });
  ok(long.includes("y".repeat(80) + "…"));
  strictEqual(overlayHtml({ text: "t" }).includes("cairn-detail"), false);
});

test("highlightHtml 拒绝非法 ref", () => {
  throws(() => highlightHtml({ ref: "abc" }), /Invalid ref/);
  throws(() => highlightHtml({ ref: "#5" }), /Invalid ref/);
});

test("highlightHtml 统一 @N 格式并带单一标记", () => {
  const marked = highlightHtml({ ref: "@5" });
  ok(marked.includes('<span class="cairn-ref">@5</span>'));
  ok(marked.includes('data-ego-overlay-mark="highlight"'));
  ok(!marked.includes("data-ego-overlay="));
  ok(highlightHtml({ ref: "5" }).includes(">@5<"));
  ok(highlightHtml({ ref: "@5", state: "error" }).includes("is-error"));
});

test("CSS 含 reduced-motion 与 light 覆盖且不污染 :root", () => {
  ok(OVERLAY_STYLE.includes("@media (prefers-reduced-motion:reduce)"));
  ok(OVERLAY_STYLE.includes("@media (prefers-color-scheme:light)"));
  ok(OVERLAY_STYLE.includes(".cairn-overlay,.cairn-highlight{--cairn-card:"));
  ok(!OVERLAY_STYLE.includes(":root{"));
  ok(!OVERLAY_STYLE.includes(".caairn-"));
});

test("overlayHtml 输出确定且不含未转义用户文本", () => {
  const html = overlayHtml({ text: "<script>alert(1)</script>" });
  strictEqual(html, overlayHtml({ text: "<script>alert(1)</script>" }));
  ok(!html.includes("<script>"));
});
