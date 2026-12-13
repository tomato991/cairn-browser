import assert from "node:assert/strict";
import test from "node:test";

import {
  browserCdp,
  drainBrowserEvents,
  drainPageEvents,
  invalidateSession,
  releaseRuntimeCallbacks,
} from "../dist/src/browser-runtime.js";

// Exercise the public drains through the real callback, not a copy of the queue.
async function wire(t) {
  const previous = globalThis.ego;
  const host = {
    sendCDPMessage(payload) {
      const { id } = JSON.parse(payload);
      host.onCDPMessage(JSON.stringify({ id, result: {} }));
    },
  };
  globalThis.ego = host;
  t.after(() => {
    invalidateSession();
    releaseRuntimeCallbacks(host);
    if (previous === undefined) delete globalThis.ego;
    else globalThis.ego = previous;
  });
  await browserCdp("Browser.getVersion");
  return (event) => host.onCDPMessage(JSON.stringify(event));
}

function attach(targetId, sessionId) {
  return {
    method: "Target.attachedToTarget",
    params: { sessionId, targetInfo: { type: "page", targetId } },
  };
}

function detach(sessionId) {
  return { method: "Target.detachedFromTarget", params: { sessionId } };
}

function message(seq, sessionId) {
  return {
    method: sessionId ? "Runtime.consoleAPICalled" : "Browser.downloadProgress",
    params: { seq, payload: [seq, String(seq)] },
    ...(sessionId ? { sessionId } : {}),
  };
}

const limit = 10_000;
for (const count of [0, 1, 9_999, 10_000, 10_001, 100_000]) {
  test(`FIFO suffix: ${count} pushes per queue`, async (t) => {
    const send = await wire(t);
    send(attach("page", "A"));
    drainBrowserEvents("A");
    const page = [],
      global = [];
    for (let i = 0; i < count; i++) {
      page.push(message(i, "A"));
      global.push(message(i));
      send(page.at(-1));
      send(global.at(-1));
    }
    assert.deepEqual(drainPageEvents("A"), page.slice(-limit));
    assert.deepEqual(drainBrowserEvents("A"), global.slice(-limit));
    assert.deepEqual(drainPageEvents("A"), []);
    assert.deepEqual(drainBrowserEvents("A"), []);
  });
}

test("page drains isolate siblings; browser drains global first, then only the selected page", async (t) => {
  const send = await wire(t);
  send(attach("one", "A"));
  send(attach("two", "B"));
  drainBrowserEvents("A");
  const a = message(1, "A"),
    b = message(2, "B"),
    g = message(3);
  [a, b, g].forEach(send);
  assert.deepEqual(drainPageEvents("B"), [b]);
  assert.deepEqual(drainPageEvents("B"), []);
  send(b);
  assert.deepEqual(drainBrowserEvents("A"), [g, a]);
  assert.deepEqual(drainBrowserEvents("A"), []);
  assert.deepEqual(drainPageEvents("B"), [b]);
});

test("detach discards pending events; late old-session data never enters the reattached page", async (t) => {
  const send = await wire(t);
  send(attach("one", "old"));
  send(message(1, "old"));
  send(detach("old"));
  send(attach("one", "new"));
  drainBrowserEvents("old");
  const late = message(2, "old"),
    fresh = message(3, "new");
  send(late);
  send(fresh);
  assert.deepEqual(drainPageEvents("old"), []);
  assert.deepEqual(drainPageEvents("new"), [fresh]);
  // Stale old-session page events are discarded rather than leaking into browserEvents.
  assert.deepEqual(drainBrowserEvents("new"), []);
});

test("seeded lifecycle trace matches a suffix-array model after every drain", async (t) => {
  const send = await wire(t);
  let state = 0xc41a;
  const next = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0);
  let session = "s0";
  send(attach("one", session));
  drainBrowserEvents(session);
  const global = [],
    page = [];
  const take = (array) => array.splice(0).slice(-limit);
  const push = (array, event) => {
    send(event);
    array.push(event);
  };
  for (let step = 1; step <= 128; step++) {
    const n = next() % 2_000;
    for (let i = 0; i < n; i++) {
      const seq = step * 2_000 + i;
      if (next() % 3) push(page, message(seq, session));
      else push(global, message(seq));
    }
    switch (next() >>> 29) {
      case 0:
        assert.deepEqual(drainPageEvents(session), take(page));
        break;
      case 1:
        assert.deepEqual(drainBrowserEvents(session), [
          ...take(global),
          ...take(page),
        ]);
        break;
      case 2:
        invalidateSession();
        page.length = global.length = 0;
        assert.deepEqual(drainBrowserEvents(session), []);
        session = "s" + step;
        push(global, attach("one", session));
        break;
      case 3:
        push(global, detach(session));
        page.length = 0;
        assert.deepEqual(drainPageEvents(session), []);
        session = "s" + step;
        push(global, attach("one", session));
        break;
    }
  }
  assert.deepEqual(drainBrowserEvents(session), [
    ...take(global),
    ...take(page),
  ]);
  assert.deepEqual(drainBrowserEvents(session), []);
});

test("EventRing preserves FIFO identity across wraps, clears, and invalid capacities", async () => {
  const { EventRing } = await import("../dist/src/event-ring.js");
  for (const limit of [1, 2, 7, 10_000]) {
    const ring = new EventRing(limit);
    const lengths =
      limit === 10_000
        ? [0, 1, 9_999, 10_000, 10_001, 15_000, 15_001, 19_999, 20_001]
        : [0, 1, limit - 1, limit, limit + 1, limit * 3 + 1];
    for (const n of lengths) {
      const input = Array.from({ length: n }, (_, seq) => ({ seq }));
      for (const item of input) ring.push(item);
      const expected = input.slice(-limit);
      assert.equal(ring.length, expected.length);
      const out = ring.drain();
      assert.equal(ring.length, 0);
      assert.deepEqual(ring.drain(), []);
      assert.equal(out.length, expected.length);
      expected.forEach((item, i) => assert.strictEqual(out[i], item));
      ring.push({ seq: -1 });
      ring.clear();
      assert.equal(ring.length, 0);
      assert.deepEqual(ring.drain(), []);
    }
  }
  for (const bad of [0, -1, 0.5, Infinity]) {
    assert.throws(() => new EventRing(bad), RangeError);
  }
});
