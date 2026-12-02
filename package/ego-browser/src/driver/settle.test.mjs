import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideSettle,
  resolveSettleSettings,
  settleRelevantRequest,
} from "../../dist/src/driver/settle.js";

const settings = { quietMs: 200, maxMs: 5000 };
const base = {
  now: 0,
  startedAt: 0,
  inflight: 0,
  networkActiveSinceStart: false,
  navigationChanged: false,
  domMutations: 0,
  domQuietMs: 1000,
  domNoise: false,
  domUnavailable: false,
  dialog: false,
};

test("settle settings are off by default and clamp the quiet window", () => {
  assert.equal(resolveSettleSettings(undefined, {}), null);
  assert.deepEqual(resolveSettleSettings(true, {}), {
    quietMs: 200,
    maxMs: 5000,
  });
  assert.deepEqual(resolveSettleSettings({ quietMs: 10, maxMs: 100 }, {}), {
    quietMs: 150,
    maxMs: 100,
  });
  assert.equal(
    resolveSettleSettings(undefined, { EGO_BROWSER_SETTLE: "0" }),
    null,
  );
  assert.deepEqual(
    resolveSettleSettings(undefined, { EGO_BROWSER_SETTLE: "1" }),
    { quietMs: 200, maxMs: 5000 },
  );
});

test("network filtering excludes long polls, sockets, media, analytics and data URLs", () => {
  const now = 10_000;
  assert.equal(
    settleRelevantRequest(
      { requestId: "1", url: "https://a/x", type: "XHR", startedAt: now - 100 },
      now,
    ),
    true,
  );
  assert.equal(
    settleRelevantRequest(
      { requestId: "2", url: "https://a/collect", startedAt: now - 100 },
      now,
    ),
    false,
  );
  assert.equal(
    settleRelevantRequest(
      { requestId: "3", url: "https://a/x", type: "WebSocket", startedAt: now },
      now,
    ),
    false,
  );
  assert.equal(
    settleRelevantRequest(
      { requestId: "4", url: "data:text/plain,x", startedAt: now },
      now,
    ),
    false,
  );
  assert.equal(
    settleRelevantRequest(
      { requestId: "5", url: "https://a/x", startedAt: now - 2000 },
      now,
    ),
    false,
  );
  assert.equal(
    settleRelevantRequest(
      { requestId: "6", url: "https://a/sentry/ingest", startedAt: now },
      now,
    ),
    false,
  );
});

test("the settle state machine reaches each documented reason", () => {
  assert.deepEqual(decideSettle({ ...base, now: 50 }, settings), null);
  assert.deepEqual(decideSettle({ ...base, now: 120 }, settings), {
    settled: true,
    reason: "no-activity",
  });
  assert.deepEqual(
    decideSettle(
      { ...base, now: 400, domMutations: 1, domQuietMs: 250 },
      settings,
    ),
    { settled: true, reason: "quiet" },
  );
  assert.deepEqual(
    decideSettle(
      { ...base, now: 400, domQuietMs: 250, navigationChanged: true },
      settings,
    ),
    { settled: true, reason: "navigation" },
  );
  assert.deepEqual(
    decideSettle({ ...base, now: 400, dialog: true }, settings),
    { settled: true, reason: "dialog" },
  );
  assert.deepEqual(
    decideSettle({ ...base, now: 5000, inflight: 2 }, settings),
    { settled: false, reason: "timeout-network" },
  );
  assert.deepEqual(
    decideSettle(
      { ...base, now: 5000, inflight: 0, domMutations: 2, domQuietMs: 0 },
      settings,
    ),
    { settled: false, reason: "timeout-dom" },
  );
});

test("settled results always have no relevant inflight requests and terminate", () => {
  for (let seed = 1; seed < 200; seed++) {
    const inflight = seed % 7 === 0 ? 0 : seed % 3;
    const observation = {
      ...base,
      now: seed * 37,
      inflight,
      networkActiveSinceStart: inflight > 0,
      domQuietMs: (seed * 53) % 500,
      navigationChanged: seed % 11 === 0,
    };
    const decision = decideSettle(observation, settings);
    if (decision?.settled) assert.equal(inflight, 0);
    const timeout = decideSettle(
      { ...observation, now: settings.maxMs, domQuietMs: 0 },
      settings,
    );
    assert.ok(timeout);
    if (inflight > 0) assert.equal(timeout.settled, false);
  }
});
