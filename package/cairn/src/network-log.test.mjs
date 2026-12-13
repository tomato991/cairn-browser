import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens } from "../dist/src/snapshot-tokens.js";
import {
  NetworkLog,
  bodyMimeAllowed,
  displayUrl,
  formatNetworkEntry,
  queryNetworkLog,
  redactJsonTokens,
  sanitizeUrl,
} from "../dist/src/network-log.js";

const ctx = (now, targetId = "root", navEpoch = 0) => ({
  targetId,
  navEpoch,
  now,
});
const request = (requestId, url, extra = {}) => ({
  method: "Network.requestWillBeSent",
  params: {
    requestId,
    type: "XHR",
    request: { url, method: "GET" },
    ...extra,
  },
});

test("the ring drops the oldest entries and counts them", () => {
  const log = new NetworkLog(2);
  for (let index = 1; index <= 3; index++)
    log.record(request(`r${index}`, `/api/${index}`), ctx(index));
  assert.equal(log.entries.length, 2);
  assert.equal(log.dropped, 1);
  assert.deepEqual(
    log.entries.map((entry) => entry.seq),
    [2, 3],
  );
});

test("redirects settle the previous hop and start a new entry", () => {
  const log = new NetworkLog();
  log.record(request("r", "/start"), ctx(10));
  log.record(
    {
      method: "Network.responseReceived",
      params: {
        requestId: "r",
        type: "XHR",
        response: { status: 302, mimeType: "text/plain" },
      },
    },
    ctx(20),
  );
  log.record(
    request("r", "/next", {
      redirectResponse: { status: 302, mimeType: "text/plain" },
    }),
    ctx(30),
  );
  log.record(
    {
      method: "Network.responseReceived",
      params: {
        requestId: "r",
        type: "XHR",
        response: { status: 200, mimeType: "application/json" },
      },
    },
    ctx(40),
  );
  log.record(
    {
      method: "Network.loadingFinished",
      params: { requestId: "r", encodedDataLength: 12 },
    },
    ctx(50),
  );
  assert.equal(log.entries.length, 2);
  assert.equal(log.entries[0].status, 302);
  assert.equal(log.entries[0].finished, true);
  assert.equal(log.entries[1].id, "r#2");
  assert.equal(log.entries[1].status, 200);
  assert.equal(log.entries[1].mime, "application/json");
  assert.equal(log.entries[1].size, 12);
  assert.equal(log.entries[1].durationMs, 20);
});

test("loadingFailed marks the entry failed and formats ERR", () => {
  const log = new NetworkLog();
  log.record(request("r", "/api/fail"), ctx(1));
  log.record(
    {
      method: "Network.loadingFailed",
      params: { requestId: "r", errorText: "net::ERR_FAILED" },
    },
    ctx(5),
  );
  const result = queryNetworkLog(log, { detail: true });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].status, 0);
  assert.equal(result.entries[0].failed.errorText, "net::ERR_FAILED");
  assert.match(formatNetworkEntry(log.entries[0]), /#1 GET ERR/);
});

test("OOPIF entries merge into the page log and keep the nav epoch", () => {
  const log = new NetworkLog();
  log.record(request("a", "/api/host"), ctx(1, "root", 0));
  log.record(request("b", "/api/frame"), ctx(2, "child", 0));
  log.record(request("c", "/api/next"), ctx(3, "root", 1));
  log.navEpoch = 1;
  assert.equal(queryNetworkLog(log, { since: 0 }).entries.length, 3);
  assert.equal(
    queryNetworkLog(log, { filter: { currentDocument: true } }).entries.length,
    1,
  );
  assert.equal(log.entries[1].ownerTargetId, "child");
});

test("query filters, paging, truncation and token budget", () => {
  const log = new NetworkLog();
  for (let index = 0; index < 6; index++)
    log.record(request(`r${index}`, `/api/items/${index}`), ctx(index));
  const last = queryNetworkLog(log, { since: "last" });
  assert.equal(last.entries.length, 6);
  assert.equal(queryNetworkLog(log, { since: "last" }).entries.length, 0);
  assert.equal(queryNetworkLog(log, { maxEntries: 2 }).entries.length, 2);
  const first = queryNetworkLog(log, { maxEntries: 2 });
  assert.equal(first.truncated, 4);
  log.record(request("r9", "/api/items/9"), ctx(10));
  assert.equal(queryNetworkLog(log, { since: "last" }).entries.length, 1);
  const onlyOk = queryNetworkLog(log, { filter: { status: "error" } });
  assert.equal(onlyOk.entries.length, 0);
  const filtered = queryNetworkLog(log, {
    filter: { urlIncludes: "/api/items/3", method: "GET", mime: "json" },
  });
  assert.equal(filtered.entries.length, 0);
  log.record(
    {
      method: "Network.responseReceived",
      params: {
        requestId: "r9",
        response: { status: 200, mimeType: "application/json" },
      },
    },
    ctx(11),
  );
  const matched = queryNetworkLog(log, {
    filter: {
      urlIncludes: "/api/items/9",
      method: "GET",
      mime: "json",
      status: 200,
    },
  });
  assert.equal(matched.entries.length, 1);
  assert.equal(matched.entries[0].status, 200);
});

test("Token budget keeps the newest entries and reports the rest", () => {
  const log = new NetworkLog();
  for (let index = 0; index < 20; index++)
    log.record(
      request(`r${index}`, `/api/items/with-a-longer-path-${index}`),
      ctx(index),
    );
  const result = queryNetworkLog(log, { maxTokens: 60 });
  assert.ok(result.entries.length < 20);
  assert.ok(result.truncated > 0);
  assert.match(result.note, /use since=/);
});

test("clearing on Network.disable empties the buffer", () => {
  const log = new NetworkLog();
  log.record(request("a", "/api/a"), ctx(1));
  log.record(request("b", "/api/b"), ctx(2));
  log.clear();
  assert.equal(log.entries.length, 0);
  assert.equal(log.find("a"), undefined);
  assert.equal(queryNetworkLog(log).entries.length, 0);
  log.record(request("c", "/api/c"), ctx(3));
  assert.equal(queryNetworkLog(log).entries.length, 1);
});

test("URLs redact sensitive query and fragment values and credentials", () => {
  const url = sanitizeUrl(
    "https://user:pass@example.test/api/items?access_token=abc&page=2&sig=zzz#access_token=top",
  );
  assert.equal(url.origin, "https://example.test");
  assert.equal(url.query[0][1], "***");
  assert.equal(url.query[1][1], "2");
  assert.equal(url.query[2][1], "***");
  assert.equal(url.fragment, "access_token=***");
  assert.equal(displayUrl(url), "/api/items?…");
  assert.equal(
    displayUrl(url, true),
    "/api/items?access_token=***&page=2&sig=***#access_token=***",
  );
  assert.ok(!JSON.stringify(url).includes("abc"));
  assert.ok(!JSON.stringify(url).includes("user:pass"));
});

test("response-body MIME policy and JSON token redaction", () => {
  assert.equal(bodyMimeAllowed("application/json; charset=utf-8"), true);
  assert.equal(bodyMimeAllowed("application/vnd.api+json"), true);
  assert.equal(bodyMimeAllowed("text/plain"), true);
  assert.equal(bodyMimeAllowed("application/xml"), true);
  assert.equal(bodyMimeAllowed("application/xhtml+xml"), true);
  assert.equal(bodyMimeAllowed("application/x-ndjson"), true);
  assert.equal(bodyMimeAllowed("text/event-stream"), false);
  assert.equal(bodyMimeAllowed("image/png"), false);
  assert.equal(bodyMimeAllowed("font/woff2"), false);
  assert.deepEqual(
    redactJsonTokens({
      access_token: "a",
      nested: [{ id_token: "b", password: "c", ok: 1 }],
    }),
    {
      access_token: "[redacted]",
      nested: [{ id_token: "[redacted]", password: "[redacted]", ok: 1 }],
    },
  );
});

test("50k writes never shift the FIFO or retain evicted hops", () => {
  const log = new NetworkLog(2000);
  const shift = Array.prototype.shift;
  const stringify = JSON.stringify;
  let serializedRows = 0;
  let moves = 0;
  try {
    Array.prototype.shift = function () {
      moves++;
      return shift.call(this);
    };
    for (let i = 0; i < 50000; i++)
      log.record(request(String(i), "https://a.test/"), ctx(i));
    JSON.stringify = (value, ...args) => {
      if (Array.isArray(value)) serializedRows += value.length;
      return stringify(value, ...args);
    };
    const page = queryNetworkLog(log, { maxEntries: 2000, maxTokens: 100 });
    assert.equal(page.entries.length + page.truncated, 2000);
    assert.equal(page.entries.at(-1).id, "49999");
  } finally {
    JSON.stringify = stringify;
    Array.prototype.shift = shift;
  }
  assert.equal(moves, 0);
  assert.ok(serializedRows <= 2000 * 13, "no quadratic reserialization");
  assert.equal(log.dropped, 48000);
  assert.equal(log.hops.size, 2000);
  assert.equal(log.find("47999"), undefined);
  assert.equal(log.entries[0].requestId, "48000");

  const chain = new NetworkLog(3);
  for (const id of ["r", "r", "r#2", "r"])
    chain.record(request(id, "/"), ctx(1));
  assert.equal(chain.find("r#2").seq, 2);
  assert.equal(chain.find("r").seq, 2);
  chain.record(request("tail", "/"), ctx(2));
  assert.equal(chain.find("r#2").seq, 3);
  assert.equal(chain.find("r").id, "r#3");
});

test("seeded NetworkLog state machine matches an array and full JSON budgeting", () => {
  const log = new NetworkLog(9);
  const rows = [];
  let seed = 0xcafe25,
    seq = 0,
    cursor = 0,
    dropped = 0;
  const pick = (n) =>
    ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8) % n;
  for (let i = 1; i <= 1024; i++) {
    const op = pick(50);
    const requestId = ["r", "r#2", "s", "t", "u"][pick(5)];
    const host = pick(2) ? "root" : "child";
    const same = (e) => e.requestId === requestId;
    const prev = rows.findLast((e) => same(e) && e.ownerTargetId === host);
    if (op < 32) {
      if (prev && ((op >= 10 && op < 20) || op >= 24))
        Object.assign(prev, {
          finished: true,
          finishedAt: i,
          durationMs: i - prev.startedAt,
        });
      if (op < 20) {
        const domain = i % 7 ? "a.test" : "x.google-analytics.com";
        const url = `https://${domain}/x/${i}?q=%22猫%22`;
        const extra = op < 10 ? {} : { redirectResponse: { status: 302 } };
        log.record(request(requestId, url, extra), ctx(i, host));
        if (prev && op >= 10) prev.status = 302;
        const last = rows.findLast(same);
        const hop = last
          ? 1 + Number(last.id.slice(requestId.length + 1) || 1)
          : 1;
        rows.push({
          id: hop === 1 ? requestId : requestId + "#" + hop,
          requestId,
          seq: ++seq,
          method: "GET",
          type: "XHR",
          status: 0,
          mime: "",
          size: 0,
          url: sanitizeUrl(url),
          startedAt: i,
          navEpoch: 0,
          ownerTargetId: host,
          finished: false,
        });
        if (rows.length > log.maxEntries) {
          rows.shift();
          dropped++;
        }
      } else {
        const events = ["responseReceived", "loadingFinished", "loadingFailed"];
        const name = events[Math.floor((op - 20) / 4)];
        const params = {
          requestId,
          response: { status: 200 },
          encodedDataLength: i,
          errorText: "err",
        };
        log.record({ method: "Network." + name, params }, ctx(i, host));
        if (prev) {
          if (op < 24) prev.status = 200;
          else if (op < 28) prev.size = i;
          else prev.failed = { errorText: "err" };
        }
      }
    } else if (op < 38) {
      const id = pick(2) ? requestId : requestId + "#2";
      const first =
        rows.find((e) => e.id === id) ?? rows.find((e) => e.requestId === id);
      assert.deepEqual(log.find(id), first);
    } else if (op < 49) {
      const since = pick(3) ? pick(seq + 1) : "last";
      const cutoff = since === "last" ? cursor : since;
      const maxEntries = 1 + pick(10);
      const budget = 1 + pick(180);
      const opts = {
        since,
        maxEntries,
        maxTokens: budget,
        includeQuery: true,
        detail: !!pick(2),
        filter: { includeNoise: i % 2 === 0 },
      };
      const page = rows.filter((e) => e.seq > cutoff);
      const all = page.filter((e) => e.url.origin === "https://a.test");
      const hidden = opts.filter.includeNoise ? page.length - all.length : 0;
      const kept = all.slice(-maxEntries);
      const lines = kept.map((e) => formatNetworkEntry(e, opts));
      while (lines.length && estimateTokens(JSON.stringify(lines)) > budget) {
        lines.shift();
        kept.shift();
      }
      const entries = kept.map((e) => {
        const { id, method, status, mime, size } = e;
        const url = displayUrl(e.url, true);
        const view = { id, method, status, mime, size, url };
        if (opts.detail) {
          for (const k of ["type", "startedAt", "durationMs", "seq"])
            view[k] = e[k];
          if (e.failed) view.failed = e.failed;
        }
        return view;
      });
      const nextSince = all.at(-1)?.seq ?? cutoff;
      const truncated = all.length - entries.length + hidden;
      const note = truncated + " more, use since=" + nextSince;
      const result = queryNetworkLog(log, opts);
      assert.deepEqual(result, {
        entries,
        nextSince,
        dropped,
        ...(truncated && { truncated, note }),
      });
      assert.equal(JSON.stringify(result.entries), JSON.stringify(lines));
      cursor = seq;
    } else {
      log.clear();
      rows.length = cursor = dropped = 0;
    }
    assert.deepEqual(log.entries, rows);
    assert.equal(log.cursor, cursor);
    assert.equal(log.dropped, dropped);
    assert.equal(log.hops.size, new Set(rows.map((e) => e.requestId)).size);
  }
});
