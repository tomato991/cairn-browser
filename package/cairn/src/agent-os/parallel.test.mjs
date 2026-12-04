import test from "node:test";
import assert from "node:assert/strict";

import { runParallelPages } from "../../dist/src/agent-os/parallel.js";

function createFakeBridge(url, title = "Page") {
  return {
    async url() {
      return url;
    },
    async title() {
      return title;
    },
    async evaluate() {
      return `Text of ${url}`;
    },
    async goto() {},
    async snapshot() {
      return "";
    },
    async click() {
      return { ok: true };
    },
    async fill() {
      return { ok: true };
    },
  };
}

test("runParallelPages rejects disallowed schemes and out-of-range URL counts", async () => {
  const deps = {
    openPage: async (url) => ({
      bridge: createFakeBridge(url),
      close: async () => {},
    }),
    runExtract: async (bridge) => ({
      ok: true,
      source: "article",
      url: await bridge.url(),
      title: "t",
      pagesProcessed: 1,
      totalItems: 0,
      dedupedCount: 0,
      truncated: false,
      estimatedTokens: 10,
    }),
    runSense: async () => ({}),
  };

  await assert.rejects(
    () => runParallelPages({ urls: [] }, deps),
    /between 1 and 20/,
  );

  await assert.rejects(
    () =>
      runParallelPages(
        {
          urls: Array.from(
            { length: 21 },
            (_, i) => `https://example.com/${i}`,
          ),
        },
        deps,
      ),
    /between 1 and 20/,
  );

  await assert.rejects(
    () =>
      runParallelPages(
        { urls: ["https://example.com", "file:///etc/passwd"] },
        deps,
      ),
    /disallowed URL scheme "file:"/i,
  );

  await assert.rejects(
    () => runParallelPages({ urls: ["javascript:alert(1)"] }, deps),
    /disallowed URL scheme "javascript:"/i,
  );
});

test("runParallelPages caps concurrency, preserves URL order, and guarantees close() on errors and timeouts", async () => {
  let active = 0;
  let peak = 0;
  let openedCount = 0;
  let closedCount = 0;

  const urls = [
    "https://example.com/slow-1",
    "https://example.com/fast-2",
    "https://example.com/fail-3",
    "https://example.com/timeout-4",
    "https://example.com/ok-5",
  ];

  const res = await runParallelPages(
    {
      urls,
      mode: "extract",
      maxConcurrency: 2,
      timeoutMs: 80,
    },
    {
      openPage: async (url) => {
        openedCount += 1;
        active += 1;
        peak = Math.max(peak, active);
        return {
          bridge: createFakeBridge(url, `Title for ${url}`),
          close: async () => {
            closedCount += 1;
            active -= 1;
          },
        };
      },
      runExtract: async (bridge) => {
        const u = await bridge.url();
        if (u.includes("slow-1")) {
          await new Promise((r) => setTimeout(r, 35));
        } else if (u.includes("fail-3")) {
          throw new Error("Boom extract");
        } else if (u.includes("timeout-4")) {
          await new Promise((r) => setTimeout(r, 250));
        }
        return {
          ok: true,
          source: "article",
          url: u,
          title: u,
          pagesProcessed: 1,
          totalItems: 1,
          dedupedCount: 1,
          items: [{ url: u }],
          truncated: false,
          estimatedTokens: 20,
        };
      },
      runSense: async () => ({}),
    },
  );

  assert.ok(peak <= 2, `Expected peak concurrency <= 2, got ${peak}`);
  assert.equal(openedCount, 5);
  assert.equal(closedCount, 5);
  assert.equal(active, 0);

  assert.equal(res.totalUrls, 5);
  assert.equal(res.succeeded, 3);
  assert.equal(res.failed, 2);
  assert.deepEqual(
    res.items.map((i) => i.url),
    urls,
  );
  assert.equal(res.items[0].ok, true);
  assert.equal(res.items[1].ok, true);
  assert.equal(res.items[2].ok, false);
  assert.match(res.items[2].error || "", /Boom extract/);
  assert.equal(res.items[3].ok, false);
  assert.match(res.items[3].error || "", /timed out/i);
  assert.equal(res.items[4].ok, true);
});

test("runParallelPages enforces maxTokens budget fairly across items and marks truncated", async () => {
  const bigMarkdown = "x".repeat(4000);
  const res = await runParallelPages(
    {
      urls: ["https://example.com/a", "https://example.com/b"],
      mode: "extract",
      maxTokens: 300,
    },
    {
      openPage: async (url) => ({
        bridge: createFakeBridge(url),
        close: async () => {},
      }),
      runExtract: async (bridge) => ({
        ok: true,
        source: "article",
        url: await bridge.url(),
        title: "Big",
        pagesProcessed: 1,
        totalItems: 1,
        dedupedCount: 1,
        article: {
          title: "Big",
          markdown: bigMarkdown,
          wordCount: 500,
        },
        truncated: false,
        estimatedTokens: 1000,
      }),
      runSense: async () => ({}),
    },
  );

  assert.equal(res.truncated, true);
  assert.ok(
    res.estimatedTokens <= 300,
    `Expected estimatedTokens <= 300, got ${res.estimatedTokens}`,
  );
});
