import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearOverlayExpression,
  DEFAULT_OVERLAY_STATE,
  DEFAULT_OVERLAY_TEXT,
  MAX_OVERLAY_ACTION_LENGTH,
  MAX_OVERLAY_ACTIONS,
  MAX_OVERLAY_DETAIL_LENGTH,
  MAX_OVERLAY_TEXT_LENGTH,
  MAX_OVERLAY_TTL_MS,
  normalizeOverlayOptions,
  OVERLAY_BAR_ID,
  OVERLAY_HIGHLIGHT_ID,
  OVERLAY_STYLE_SELECTOR,
  overlayBarExpression,
  overlayFailure,
  overlayHighlightExpression,
} from "../dist/src/overlay.js";

test("defaults to the acting state and allows an env text override", () => {
  assert.equal(normalizeOverlayOptions({}).text, DEFAULT_OVERLAY_TEXT);
  assert.equal(normalizeOverlayOptions({}).state, DEFAULT_OVERLAY_STATE);
  assert.equal(DEFAULT_OVERLAY_STATE, "acting");
  assert.equal(
    normalizeOverlayOptions({}, { EGO_BROWSER_OVERLAY_TEXT: "  Loading  " })
      .text,
    "Loading",
  );
  assert.equal(normalizeOverlayOptions({ text: "" }).text, "");
  assert.throws(() => normalizeOverlayOptions({ text: 42 }), TypeError);
});

test("idle and done defaults use the design copy", () => {
  assert.equal(normalizeOverlayOptions({ state: "idle" }).text, "Standing by");
  const done = normalizeOverlayOptions({ state: "done" });
  assert.equal(done.state, "idle");
  assert.equal(done.text, "Done");
  assert.equal(
    normalizeOverlayOptions({ state: "done", text: "Saved" }).text,
    "Saved",
  );
  assert.equal(
    normalizeOverlayOptions(
      { state: "idle" },
      { EGO_BROWSER_OVERLAY_TEXT: "Custom" },
    ).text,
    "Custom",
  );
});

test("truncates text to 120 characters without splitting surrogate pairs", () => {
  const long = "x".repeat(200);
  const normalized = normalizeOverlayOptions({ text: long });
  assert.equal(Array.from(normalized.text).length, MAX_OVERLAY_TEXT_LENGTH);
  const emoji = "😀".repeat(130);
  assert.equal(
    Array.from(normalizeOverlayOptions({ text: emoji }).text).length,
    MAX_OVERLAY_TEXT_LENGTH,
  );
});

test("state accepts four canonical states plus legacy aliases", () => {
  for (const state of ["idle", "planning", "acting", "blocked"])
    assert.equal(normalizeOverlayOptions({ state }).state, state);
  assert.equal(normalizeOverlayOptions({ state: "working" }).state, "acting");
  assert.equal(normalizeOverlayOptions({ state: "done" }).state, "idle");
  assert.equal(normalizeOverlayOptions({ state: "error" }).state, "blocked");
  for (const bad of ["busy", "", 1, null, true])
    assert.throws(() => normalizeOverlayOptions({ state: bad }), TypeError);
});

test("detail is a string truncated to 80 characters", () => {
  assert.equal(
    normalizeOverlayOptions({ detail: "step 2/5" }).detail,
    "step 2/5",
  );
  const long = normalizeOverlayOptions({ detail: "d".repeat(120) }).detail;
  assert.equal(Array.from(long ?? "").length, MAX_OVERLAY_DETAIL_LENGTH);
  assert.equal(normalizeOverlayOptions({}).detail, undefined);
  assert.throws(() => normalizeOverlayOptions({ detail: 7 }), TypeError);
});

test("actions: string array, last three, 60 characters each", () => {
  const normalized = normalizeOverlayOptions({
    actions: ["one", "  ", "two", "three", "four"],
  });
  assert.deepEqual(normalized.actions, ["two", "three", "four"]);
  assert.equal(normalized.actions.length, MAX_OVERLAY_ACTIONS);
  const long = normalizeOverlayOptions({ actions: ["x".repeat(100)] });
  assert.equal(
    Array.from(long.actions[0] ?? "").length,
    MAX_OVERLAY_ACTION_LENGTH,
  );
  assert.equal(
    normalizeOverlayOptions({ actions: ["a\nb"] }).actions[0],
    "a b",
  );
  assert.deepEqual(normalizeOverlayOptions({}).actions, []);
  assert.throws(() => normalizeOverlayOptions({ actions: "a" }), TypeError);
  assert.throws(() => normalizeOverlayOptions({ actions: [1] }), TypeError);
});

test("progress: {current,total} is clamped, strings are compacted", () => {
  assert.deepEqual(
    normalizeOverlayOptions({ progress: { current: 3, total: 5 } }).progress,
    { current: 3, total: 5 },
  );
  assert.deepEqual(
    normalizeOverlayOptions({ progress: { current: 9, total: 5 } }).progress,
    { current: 5, total: 5 },
  );
  assert.equal(
    normalizeOverlayOptions({ progress: "  step 3 / 5  " }).progress,
    "step 3 / 5",
  );
  assert.equal(normalizeOverlayOptions({}).progress, undefined);
  for (const bad of [
    { current: -1, total: 5 },
    { current: 1, total: 0 },
    { current: 1.5, total: 3 },
    { current: 1, total: 3, extra: true },
    { current: "1", total: 3 },
    "",
    null,
    5,
  ])
    assert.throws(() => normalizeOverlayOptions({ progress: bad }), TypeError);
});

test("expanded must be a boolean", () => {
  assert.equal(normalizeOverlayOptions({ expanded: true }).expanded, true);
  assert.equal(normalizeOverlayOptions({ expanded: false }).expanded, false);
  assert.equal(normalizeOverlayOptions({}).expanded, undefined);
  for (const bad of [1, "true", null])
    assert.throws(() => normalizeOverlayOptions({ expanded: bad }), TypeError);
});

test("ref accepts @N and N but rejects other strings", () => {
  assert.equal(normalizeOverlayOptions({ ref: "@12" }).refId, "12");
  assert.equal(normalizeOverlayOptions({ ref: 7 }).refId, "7");
  assert.throws(() => normalizeOverlayOptions({ ref: "#x" }), TypeError);
  assert.throws(() => normalizeOverlayOptions({ ref: "ref=" }), TypeError);
});

test("ttlMs is bounded by 1 and 60000", () => {
  assert.equal(normalizeOverlayOptions({ ttlMs: 1 }).ttlMs, 1);
  assert.equal(
    normalizeOverlayOptions({ ttlMs: MAX_OVERLAY_TTL_MS }).ttlMs,
    MAX_OVERLAY_TTL_MS,
  );
  for (const bad of [0, -1, MAX_OVERLAY_TTL_MS + 1, 1.5, "100"])
    assert.throws(() => normalizeOverlayOptions({ ttlMs: bad }), TypeError);
});

test("bar script injects the stylesheet once and escapes user text", () => {
  const script = overlayBarExpression({
    text: `<script>alert("x")</script>`,
    state: "acting",
    detail: "<b>step</b>",
    actions: ["<i>a</i>"],
    progress: { current: 3, total: 5 },
    expanded: true,
  });
  assert.ok(script.includes("querySelector"));
  assert.ok(script.includes(JSON.stringify(OVERLAY_STYLE_SELECTOR)));
  assert.ok(script.includes('setAttribute("data-cairn-overlay-style", "")'));
  assert.equal(script.split("style.textContent =").length, 2);
  assert.ok(script.includes("innerHTML"));
  assert.ok(!script.includes("<script>alert"));
  assert.ok(script.includes("&lt;script&gt;"));
  assert.ok(script.includes("&lt;b&gt;step&lt;/b&gt;"));
  assert.ok(script.includes("&lt;i&gt;a&lt;/i&gt;"));
  assert.ok(script.includes('class=\\"cairn-overlay is-acting is-expanded\\"'));
  assert.ok(script.includes('data-state=\\"acting\\"'));
  assert.ok(script.includes('<span class=\\"cairn-progress\\">3/5</span>'));
  assert.ok(script.includes('class=\\"cairn-log\\" aria-live=\\"off\\"'));
  assert.ok(script.includes(JSON.stringify(OVERLAY_BAR_ID)));
  assert.ok(script.includes(JSON.stringify(OVERLAY_HIGHLIGHT_ID)));
  assert.ok(script.includes("position"));
});

test("bar script reflects blocked expansion and legacy aliases", () => {
  const blocked = overlayBarExpression({
    text: "CAPTCHA",
    state: "blocked",
    actions: ["Waiting"],
  });
  assert.ok(
    blocked.includes('class=\\"cairn-overlay is-blocked is-expanded\\"'),
  );
  assert.ok(blocked.includes('aria-busy=\\"false\\"'));
  assert.ok(blocked.includes("Waiting"));
  const done = overlayBarExpression({ text: "Done", state: "done" });
  assert.ok(done.includes('class=\\"cairn-overlay is-idle\\"'));
  assert.ok(done.includes('aria-label=\\"Done\\"'));
});

test("highlight script draws one marker at the ref rect with a label", () => {
  const script = overlayHighlightExpression(
    "3",
    { x: 10.4, y: 20.6, width: 30, height: 40 },
    undefined,
    "acting",
    "Clicking @3",
  );
  assert.ok(script.includes('el.style.left = "10px"'));
  assert.ok(script.includes('el.style.top = "21px"'));
  assert.ok(script.includes('el.style.width = "30px"'));
  assert.ok(script.includes('el.style.height = "40px"'));
  assert.ok(script.includes("@3"));
  assert.ok(script.includes("Clicking @3"));
  assert.ok(script.includes('data-ego-overlay-mark=\\"highlight\\"'));
  assert.ok(script.includes(JSON.stringify(OVERLAY_HIGHLIGHT_ID)));
  assert.ok(!script.includes(JSON.stringify(OVERLAY_BAR_ID)));
  assert.ok(script.includes("const isNew = !el"));
});

test("ttl schedules removal with a token guard", () => {
  const bar = overlayBarExpression({ text: "x" }, 500);
  assert.match(bar, /setTimeout\(/);
  assert.match(bar, /500\);/);
  assert.match(bar, /data-ego-overlay-token/);
  assert.ok(!overlayBarExpression({ text: "x" }).includes("setTimeout"));
  const mark = overlayHighlightExpression(
    "1",
    { x: 0, y: 0, width: 1, height: 1 },
    250,
  );
  assert.match(mark, /250\);/);
});

test("clear removes both overlay ids and failures degrade", () => {
  const script = clearOverlayExpression();
  for (const id of [OVERLAY_BAR_ID, OVERLAY_HIGHLIGHT_ID])
    assert.ok(script.includes(JSON.stringify(id)));
  assert.deepEqual(overlayFailure(new Error("boom")), {
    shown: false,
    reason: "boom",
  });
  assert.equal(overlayFailure("x".repeat(500)).reason.length, 200);
});
