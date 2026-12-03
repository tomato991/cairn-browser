import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearOverlayExpression,
  DEFAULT_OVERLAY_TEXT,
  MAX_OVERLAY_TEXT_LENGTH,
  MAX_OVERLAY_TTL_MS,
  normalizeOverlayOptions,
  OVERLAY_BAR_ID,
  OVERLAY_BOX_ID,
  OVERLAY_TAG_ID,
  overlayBarExpression,
  overlayFailure,
  overlayHighlightExpression,
} from "../dist/src/overlay.js";

test("defaults to the working text and allows an env override", () => {
  assert.equal(normalizeOverlayOptions({}).text, DEFAULT_OVERLAY_TEXT);
  assert.equal(
    normalizeOverlayOptions({}, { EGO_BROWSER_OVERLAY_TEXT: "  Loading  " })
      .text,
    "Loading",
  );
  assert.equal(normalizeOverlayOptions({ text: "" }).text, "");
  assert.throws(() => normalizeOverlayOptions({ text: 42 }), TypeError);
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
  assert.throws(() => normalizeOverlayOptions({ text: 42 }), TypeError);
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

test("bar script writes textContent and escapes HTML-like input", () => {
  const text = `<script>alert("x")</script>`;
  const script = overlayBarExpression(text);
  assert.match(script, /textContent =/);
  assert.ok(script.includes(JSON.stringify(text)));
  assert.ok(!script.includes("innerHTML"));
  assert.match(script, /position:fixed/);
  assert.match(script, /pointer-events:none/);
  assert.match(script, /z-index:2147483647/);
  assert.match(script, /right:16px/);
  assert.match(script, /bottom:16px/);
  assert.ok(script.includes(JSON.stringify(OVERLAY_BAR_ID)));
  assert.ok(script.includes('"data-ego-overlay", "bar"'));
  // A repeated call removes the earlier singleton first.
  assert.ok(script.includes(JSON.stringify(OVERLAY_BOX_ID)));
  assert.ok(script.includes(JSON.stringify(OVERLAY_TAG_ID)));
});

test("highlight script draws the box and @ref tag without touching the bar", () => {
  const script = overlayHighlightExpression("3", {
    x: 10.4,
    y: 20.6,
    width: 30,
    height: 40,
  });
  assert.ok(script.includes("left:10px"));
  assert.ok(script.includes("top:21px"));
  assert.ok(script.includes("width:30px"));
  assert.ok(script.includes("height:40px"));
  assert.ok(script.includes(`@3`));
  assert.ok(script.includes(JSON.stringify(OVERLAY_BOX_ID)));
  assert.ok(script.includes(JSON.stringify(OVERLAY_TAG_ID)));
  assert.ok(!script.includes(JSON.stringify(OVERLAY_BAR_ID) + "])"));
  assert.ok(!script.includes("innerHTML"));
  assert.ok(script.includes('"data-ego-overlay-mark", "box"'));
});

test("ttl schedules removal with a token guard", () => {
  const bar = overlayBarExpression("x", 500);
  assert.match(bar, /setTimeout\(/);
  assert.match(bar, /500\);/);
  assert.match(bar, /data-ego-overlay-token/);
  assert.ok(!overlayBarExpression("x").includes("setTimeout"));
  const mark = overlayHighlightExpression(
    "1",
    { x: 0, y: 0, width: 1, height: 1 },
    250,
  );
  assert.match(mark, /250\);/);
});

test("clear removes all overlay ids and failures degrade", () => {
  const script = clearOverlayExpression();
  for (const id of [OVERLAY_BAR_ID, OVERLAY_BOX_ID, OVERLAY_TAG_ID])
    assert.ok(script.includes(JSON.stringify(id)));
  assert.deepEqual(overlayFailure(new Error("boom")), {
    shown: false,
    reason: "boom",
  });
  assert.equal(overlayFailure("x".repeat(500)).reason.length, 200);
});
