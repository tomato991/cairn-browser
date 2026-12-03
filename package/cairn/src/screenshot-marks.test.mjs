import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_SCREENSHOT_MARKS,
  injectMarks,
  markOverlayExpression,
  removeMarks,
  removeMarksExpression,
  selectMarkRefs,
} from "../dist/src/screenshot-marks.js";

test("mark refs keep public ids, de-duplicate and cap at 200", () => {
  const ids = Array.from({ length: 300 }, (_, index) => String(index + 1));
  const all = selectMarkRefs(undefined, ids);
  assert.equal(all.refs.length, MAX_SCREENSHOT_MARKS);
  assert.equal(all.truncated, true);
  assert.deepEqual(selectMarkRefs(["@2", 2, "3", "missing"], ids), {
    refs: ["2", "3"],
    truncated: false,
  });
});

test("overlay scripts contain only the ref label and inline styles", () => {
  const script = markOverlayExpression("__ego_mark_1", "12", 10.4, 20.6);
  assert.match(script, /@12/);
  assert.match(script, /position:fixed/);
  assert.match(script, /z-index:2147483647/);
  const cleanup = removeMarksExpression(["__ego_mark_1", "__ego_mark_2"]);
  assert.match(cleanup, /__ego_mark_1/);
});

test("injection and cleanup call evaluate in deterministic order", async () => {
  const calls = [];
  const evaluate = async (sessionId, expression) => {
    calls.push([sessionId, expression]);
    return true;
  };
  const injected = await injectMarks(
    [
      { refId: "1", x: 10, y: 10, sessionId: "s1" },
      { refId: "2", x: 20, y: 20, sessionId: "s1" },
      { refId: "3", x: 30, y: 30, sessionId: "s2" },
    ],
    evaluate,
  );
  assert.deepEqual(
    [...injected],
    [
      ["s1", ["__ego_mark_1", "__ego_mark_2"]],
      ["s2", ["__ego_mark_3"]],
    ],
  );
  const before = calls.length;
  await removeMarks(injected, evaluate);
  assert.equal(calls.length, before + 2);
  assert.match(calls[before][1], /__ego_mark_1/);
  assert.match(calls[before + 1][1], /__ego_mark_3/);
});

test("cleanup still runs when a later injection fails", async () => {
  const removed = [];
  const injected = new Map();
  try {
    await injectMarks(
      [
        { refId: "1", x: 1, y: 1, sessionId: "s1" },
        { refId: "2", x: 2, y: 2, sessionId: "s1" },
      ],
      async (sessionId, expression) => {
        if (expression.includes("__ego_mark_2")) throw new Error("boom");
        (
          injected.get(sessionId) ?? injected.set(sessionId, []).get(sessionId)
        ).push("__ego_mark_1");
      },
    );
  } catch {
  } finally {
    await removeMarks(injected, async (_session, expression) => {
      removed.push(expression);
    });
  }
  assert.equal(removed.length, 1);
});
