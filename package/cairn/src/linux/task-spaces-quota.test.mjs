import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ELASTIC_MAX_TABS_CEILING,
  LinuxTaskSpaces,
  normalizeQuota,
  readProcessPssBytes,
  readProcessTreePssBytes,
  resolveElasticTabLimit,
  selectReclaimableBackgroundTabs,
} from "../../dist/src/linux/task-spaces.js";

test("quota values only lower host caps", () => {
  const defaults = normalizeQuota();
  assert.deepEqual(defaults, {
    tabs: 8,
    memoryBytes: 1024 * 1024 * 1024,
    downloadBytes: 500 * 1024 * 1024,
    taskMs: 30 * 60_000,
    idleMs: 10 * 60_000,
  });
  assert.deepEqual(normalizeQuota({ tabs: 3, memoryBytes: 10 }), {
    ...defaults,
    tabs: 3,
    memoryBytes: 10,
  });
  assert.equal(normalizeQuota({ tabs: 99 }).tabs, 8);
  assert.equal(normalizeQuota({ tabs: 0 }).tabs, 8);
});

test("normalizeQuota accepts MCP schema aliases and enforces host caps", () => {
  const defaults = normalizeQuota();
  assert.deepEqual(
    normalizeQuota({
      maxTabs: 3,
      maxMemoryBytes: 512 * 1024,
      maxDownloadBytes: 256 * 1024,
      maxDurationMs: 45_000,
    }),
    {
      tabs: 3,
      memoryBytes: 512 * 1024,
      downloadBytes: 256 * 1024,
      taskMs: 45_000,
      idleMs: defaults.idleMs,
    },
  );
  assert.deepEqual(
    normalizeQuota({
      maxTabs: 64,
      maxMemoryBytes: defaults.memoryBytes * 4,
      maxDownloadBytes: defaults.downloadBytes * 4,
      maxDurationMs: defaults.taskMs * 4,
    }),
    defaults,
  );
  assert.equal(normalizeQuota({ tabs: 2, maxTabs: 5 }).tabs, 2);
  assert.equal(normalizeQuota({ maxTabs: 0, maxMemoryBytes: -10 }).tabs, 8);
});

test("createTaskSpace accepts cookieBundleId fallback alias and MCP quota", async () => {
  const spaces = new LinuxTaskSpaces(async (method) => {
    if (method === "Target.createBrowserContext") {
      return { browserContextId: "ctx-1" };
    }
    return {};
  });
  const withCookieAlias = await spaces.createTaskSpace(
    "alias-space",
    undefined,
    {
      cookieBundleId: "bundle-mcp-1",
      quota: { maxTabs: 4, maxMemoryBytes: 128 * 1024 * 1024 },
    },
  );
  assert.equal(withCookieAlias.bundleId, "bundle-mcp-1");
  assert.equal(withCookieAlias.quota.tabs, 4);
  assert.equal(withCookieAlias.quota.memoryBytes, 128 * 1024 * 1024);

  const explicitBundle = await spaces.createTaskSpace(
    "explicit-space",
    undefined,
    {
      bundleId: "bundle-primary",
      cookieBundleId: "bundle-fallback",
    },
  );
  assert.equal(explicitBundle.bundleId, "bundle-primary");
});

test("readProcessPssBytes and readProcessTreePssBytes parse smaps_rollup and fail safe", async () => {
  const procFiles = new Map([
    [
      "/proc/101/smaps_rollup",
      [
        "555555554000-7ffd00000000 ---p 00000000 00:00 0 [rollup]",
        "Rss:                4096 kB",
        "Pss:                2048 kB",
        "Pss_Dirty:           512 kB",
        "SwapPss:               0 kB",
      ].join("\n"),
    ],
    [
      "/proc/202/smaps_rollup",
      "Rss: 2048 kB\nPss:   1024 kB\nSwapPss: 128 kB\n",
    ],
    ["/proc/303/smaps_rollup", "Rss: 1000 kB\n"],
  ]);
  const mockReader = async (path) => {
    if (path === "/proc/404/smaps_rollup") {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    if (path === "/proc/403/smaps_rollup") {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    const content = procFiles.get(path);
    if (content === undefined) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return content;
  };

  assert.equal(await readProcessPssBytes(101, mockReader), 2048 * 1024);
  assert.equal(await readProcessPssBytes(202, mockReader), 1024 * 1024);
  assert.equal(await readProcessPssBytes(303, mockReader), null);
  assert.equal(await readProcessPssBytes(404, mockReader), null);
  assert.equal(await readProcessPssBytes(403, mockReader), null);
  assert.equal(await readProcessPssBytes(0, mockReader), null);
  assert.equal(await readProcessPssBytes(-7, mockReader), null);
  assert.equal(await readProcessPssBytes(1.5, mockReader), null);

  // Deduplicates repeated PIDs and ignores invalid PIDs
  assert.equal(
    await readProcessTreePssBytes([101, 101, 202, 0, -2, 404], mockReader),
    (2048 + 1024) * 1024,
  );
  // Returns null when no PID yields a valid PSS reading
  assert.equal(await readProcessTreePssBytes([404, 403, 0], mockReader), null);
  assert.equal(await readProcessTreePssBytes([], mockReader), null);

  if (process.platform === "linux") {
    const selfPss = await readProcessPssBytes(process.pid);
    assert.ok(selfPss === null || (Number.isInteger(selfPss) && selfPss > 0));
  }
});

test("selectReclaimableBackgroundTabs enforces 120% threshold, 60s idle, active and minTabs guards", () => {
  const now = 1_000_000;
  const quota = 100 * 1024 * 1024;
  const tabs = [
    { tabId: "active-old", active: true, lastUsedAt: now - 300_000 },
    { tabId: "bg-fresh", active: false, lastUsedAt: now - 59_999 },
    { tabId: "bg-idle-newer", active: false, lastUsedAt: now - 60_000 },
    { tabId: "bg-idle-oldest", active: false, lastUsedAt: now - 180_000 },
  ];

  // Below 120% threshold -> no-op
  assert.deepEqual(
    selectReclaimableBackgroundTabs(tabs, quota * 1.199, quota, now),
    [],
  );

  // At 120% threshold -> evict oldest idle background tabs, keep active & <60s idle
  assert.deepEqual(
    selectReclaimableBackgroundTabs(tabs, quota * 1.2, quota, now),
    ["bg-idle-oldest", "bg-idle-newer"],
  );

  // minTabs guard prevents evicting below minimum tab count
  const twoInactiveTabs = [
    { id: "bg-1", active: false, lastUsedAt: now - 120_000 },
    { id: "bg-2", active: false, lastUsedAt: now - 90_000 },
  ];
  assert.deepEqual(
    selectReclaimableBackgroundTabs(twoInactiveTabs, quota * 1.5, quota, now, {
      minTabs: 1,
    }),
    ["bg-1"],
  );
  assert.deepEqual(
    selectReclaimableBackgroundTabs(twoInactiveTabs, quota * 1.5, quota, now, {
      minTabs: 2,
    }),
    [],
  );
});

test("LinuxTaskSpaces.reclaimIdleBackgroundTabs uses real PSS and falls back to declared on proc errors", async () => {
  const spaces = new LinuxTaskSpaces(async () => ({
    browserContextId: "ctx-r",
  }));
  const quotaBytes = 100 * 1024 * 1024;
  const space = await spaces.createTaskSpace("reclaim-space", undefined, {
    quota: { maxMemoryBytes: quotaBytes },
  });
  const now = 5_000_000;
  const tabs = [
    { tabId: "t-active", active: true, lastUsedAt: now - 500_000 },
    { tabId: "t-recent", active: false, lastUsedAt: now - 30_000 },
    { tabId: "t-old-2", active: false, lastUsedAt: now - 70_000 },
    { tabId: "t-old-1", active: false, lastUsedAt: now - 120_000 },
  ];

  const closed = [];
  const pssResult = await spaces.reclaimIdleBackgroundTabs(space.id, {
    tabs,
    pids: [501],
    declaredMemoryBytes: 50 * 1024 * 1024,
    nowMs: now,
    readProcFile: async () => "Pss: 131072 kB\n", // 128 MiB -> 1.28x quota
    closeTab: async (tabId) => {
      closed.push(tabId);
    },
  });
  assert.equal(pssResult.source, "pss");
  assert.equal(pssResult.memoryUsageBytes, 131072 * 1024);
  assert.equal(pssResult.memoryQuotaBytes, quotaBytes);
  assert.equal(pssResult.ratio, (131072 * 1024) / quotaBytes);
  assert.deepEqual(pssResult.reclaimedTabIds, ["t-old-1", "t-old-2"]);
  assert.deepEqual(closed, ["t-old-1", "t-old-2"]);

  // On /proc error (EACCES), fall back cleanly to declared memory budget
  const declaredLowResult = await spaces.reclaimIdleBackgroundTabs(space.id, {
    tabs,
    pids: [501],
    declaredMemoryBytes: 90 * 1024 * 1024,
    nowMs: now,
    readProcFile: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
  });
  assert.equal(declaredLowResult.source, "declared");
  assert.equal(declaredLowResult.memoryUsageBytes, 90 * 1024 * 1024);
  assert.deepEqual(declaredLowResult.reclaimedTabIds, []);

  const declaredHighResult = await spaces.reclaimIdleBackgroundTabs(space.id, {
    tabs,
    pids: [501],
    declaredMemoryBytes: 125 * 1024 * 1024,
    nowMs: now,
    readProcFile: async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal(declaredHighResult.source, "declared");
  assert.deepEqual(declaredHighResult.reclaimedTabIds, ["t-old-1", "t-old-2"]);
});

test("normalizeQuota supports optional host maxTabsCap clamped to [1, ELASTIC_MAX_TABS_CEILING]", () => {
  assert.equal(ELASTIC_MAX_TABS_CEILING, 24);
  assert.equal(normalizeQuota({ tabs: 99 }).tabs, 8);
  assert.equal(normalizeQuota({ maxTabs: 64 }).tabs, 8);

  assert.equal(normalizeQuota({ tabs: 14 }, { maxTabsCap: 16 }).tabs, 14);
  assert.equal(normalizeQuota({ tabs: 20 }, { maxTabsCap: 16 }).tabs, 16);
  assert.equal(normalizeQuota(undefined, { maxTabsCap: 16 }).tabs, 16);
  assert.equal(normalizeQuota({ tabs: 99 }, { maxTabsCap: 99 }).tabs, 24);
  assert.equal(normalizeQuota({ tabs: 6 }, { maxTabsCap: 4 }).tabs, 4);
  assert.equal(normalizeQuota({ tabs: 6 }, { maxTabsCap: 0.5 }).tabs, 1);

  assert.equal(normalizeQuota({ tabs: 12 }, { maxTabsCap: 0 }).tabs, 8);
  assert.equal(normalizeQuota({ tabs: 12 }, { maxTabsCap: -4 }).tabs, 8);
  assert.equal(normalizeQuota({ tabs: 12 }, { maxTabsCap: NaN }).tabs, 8);
  assert.equal(normalizeQuota({ tabs: 12 }, { maxTabsCap: Infinity }).tabs, 8);
});

test("resolveElasticTabLimit enforces healthy, warm, pressure, and null PSS bands", () => {
  const quota = { tabs: 8, memoryBytes: 1_000_000 };

  const nullReading = resolveElasticTabLimit(quota, null);
  assert.deepEqual(nullReading, {
    effectiveMaxTabs: 16,
    baseMaxTabs: 8,
    memoryRatio: null,
    band: "healthy",
    shouldSpillover: false,
    shouldReclaim: false,
  });

  const healthy = resolveElasticTabLimit(quota, 400_000, { currentTabs: 15 });
  assert.equal(healthy.band, "healthy");
  assert.equal(healthy.memoryRatio, 0.4);
  assert.equal(healthy.effectiveMaxTabs, 16);
  assert.equal(healthy.shouldReclaim, false);
  assert.equal(healthy.shouldSpillover, false);
  assert.equal(
    resolveElasticTabLimit(quota, 400_000, { currentTabs: 16 }).shouldSpillover,
    true,
  );

  const warm = resolveElasticTabLimit(quota, 700_000, {
    elasticMaxTabs: 24,
    currentTabs: 11,
  });
  assert.equal(warm.band, "warm");
  assert.equal(warm.memoryRatio, 0.7);
  assert.equal(warm.effectiveMaxTabs, 12);
  assert.equal(warm.shouldReclaim, false);
  assert.equal(warm.shouldSpillover, false);
  assert.equal(
    resolveElasticTabLimit(quota, 650_000, {
      elasticMaxTabs: 24,
      currentTabs: 12,
    }).shouldSpillover,
    true,
  );
  assert.equal(
    resolveElasticTabLimit({ tabs: 14, memoryBytes: 1_000_000 }, 700_000, {
      elasticMaxTabs: 20,
    }).effectiveMaxTabs,
    14,
  );

  const pressure = resolveElasticTabLimit(quota, 900_000, {
    elasticMaxTabs: 24,
    currentTabs: 7,
  });
  assert.equal(pressure.band, "pressure");
  assert.equal(pressure.memoryRatio, 0.9);
  assert.equal(pressure.effectiveMaxTabs, 8);
  assert.equal(pressure.shouldReclaim, true);
  assert.equal(pressure.shouldSpillover, false);
  assert.equal(
    resolveElasticTabLimit(quota, 850_000, { currentTabs: 8 }).shouldSpillover,
    true,
  );

  assert.equal(
    resolveElasticTabLimit(quota, null, { elasticMaxTabs: 99 })
      .effectiveMaxTabs,
    24,
  );
  assert.equal(
    resolveElasticTabLimit(quota, null, { elasticMaxTabs: 4 }).effectiveMaxTabs,
    8,
  );
  assert.equal(
    resolveElasticTabLimit(quota, null, { elasticMaxTabs: -5 })
      .effectiveMaxTabs,
    16,
  );
  assert.equal(
    resolveElasticTabLimit(quota, null, { elasticMaxTabs: NaN })
      .effectiveMaxTabs,
    16,
  );
  assert.equal(resolveElasticTabLimit(quota, -100).memoryRatio, null);
});
