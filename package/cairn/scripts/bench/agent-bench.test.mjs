import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAgentFixtures,
  buildCatalogItems,
  buildOrdersPayload,
  buildPortalRecords,
  startAgentFixtures,
} from "./agent-fixtures.mjs";
import {
  computeOverallSummary,
  computeScenarioComparison,
  measurePayloadTokens,
  parseAgentBenchArgs,
  renderAgentBenchMarkdown,
  safeRatio,
} from "./agent-bench.mjs";

test("agent-fixtures builds deterministic routes and hashes", () => {
  const first = buildAgentFixtures();
  const second = buildAgentFixtures();
  const expectedRoutes = [
    "/catalog?page=1",
    "/catalog?page=2",
    "/catalog?page=3",
    "/catalog?page=4",
    "/catalog?page=5",
    "/spa-dashboard",
    "/api/v1/orders",
    "/onboarding-form",
    "/research/doc-1",
    "/research/doc-2",
    "/research/doc-3",
    "/research/doc-4",
    "/research/doc-5",
    "/workflow-portal",
    "/traps/adversarial",
    "/traps/captcha",
  ];
  assert.deepEqual(Object.keys(first), expectedRoutes);
  for (const key of expectedRoutes) {
    assert.equal(first[key].sha256, second[key].sha256);
    assert.ok(first[key].body.length > 0);
  }
  assert.equal(buildCatalogItems().length, 60);
  assert.equal(buildOrdersPayload().items.length, 50);
  assert.equal(buildPortalRecords().length, 24);
});

test("agent-fixtures HTTP server serves all 6 scenarios with no-store headers", async () => {
  const srv = await startAgentFixtures();
  try {
    assert.equal(srv.urls.S4_research_docs.length, 5);
    const routesToCheck = [
      "/catalog?page=1",
      "/catalog?page=5",
      "/spa-dashboard",
      "/onboarding-form",
      "/research/doc-1",
      "/research/doc-5",
      "/workflow-portal",
      "/traps/adversarial",
      "/traps/captcha",
    ];
    for (const path of routesToCheck) {
      const res = await fetch(`${srv.baseUrl}${path}`);
      assert.equal(res.status, 200, `expected 200 for ${path}`);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const text = await res.text();
      assert.ok(text.includes("<!doctype html>"));
    }

    const ordersRes = await fetch(`${srv.baseUrl}/api/v1/orders`);
    assert.equal(ordersRes.status, 200);
    assert.equal(ordersRes.headers.get("cache-control"), "no-store");
    const orders = await ordersRes.json();
    assert.equal(orders.total, 50);
    assert.equal(orders.items.length, 50);

    const beaconRes = await fetch(`${srv.baseUrl}/analytics/beacon`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(beaconRes.status, 200);

    const favRes = await fetch(`${srv.baseUrl}/favicon.ico`);
    assert.equal(favRes.status, 204);

    const missingRes = await fetch(`${srv.baseUrl}/nonexistent`);
    assert.equal(missingRes.status, 404);
  } finally {
    await srv.close();
  }
});

test("agent-bench comparison and composite summary math are exact", () => {
  assert.equal(safeRatio(100, 10), 10);
  assert.equal(safeRatio(10, 0), null);

  const cmp = computeScenarioComparison(
    { turns: 10, tokens_v1: 5000, wall_ms: 1200 },
    { turns: 2, tokens_v1: 500, wall_ms: 300 },
  );
  assert.equal(cmp.turnReductionX, 5);
  assert.equal(cmp.tokenReductionX, 10);
  assert.equal(cmp.wallSpeedupX, 4);
  assert.equal(cmp.efficiencyIndex, 50);
  assert.match(cmp.efficiencyFormula, /turnReductionX \* tokenReductionX/);

  const scenarios = [
    {
      id: "S1",
      name: "Catalog",
      tiers: {
        ego_lite_legacy: {
          turns: 6,
          tokens_v1: 6000,
          tokens_b4: 6200,
          wall_ms: 800,
          quality: { itemsAccuracyPct: 100, obstacleHandled: true },
        },
        cairn_030: {
          turns: 6,
          tokens_v1: 2400,
          tokens_b4: 2500,
          wall_ms: 600,
          quality: { itemsAccuracyPct: 100, obstacleHandled: true },
        },
        cairn_040_agent_os: {
          turns: 2,
          tokens_v1: 600,
          tokens_b4: 640,
          wall_ms: 300,
          quality: { itemsAccuracyPct: 100, obstacleHandled: true },
        },
      },
    },
    {
      id: "S2",
      name: "SPA",
      tiers: {
        ego_lite_legacy: {
          turns: 4,
          tokens_v1: 4000,
          tokens_b4: 4100,
          wall_ms: 500,
          quality: { itemsAccuracyPct: 2 },
        },
        cairn_030: {
          turns: 3,
          tokens_v1: 1600,
          tokens_b4: 1650,
          wall_ms: 400,
          quality: { itemsAccuracyPct: 100 },
        },
        cairn_040_agent_os: {
          turns: 1,
          tokens_v1: 400,
          tokens_b4: 420,
          wall_ms: 150,
          quality: { itemsAccuracyPct: 100 },
        },
      },
    },
  ];

  const overall = computeOverallSummary(scenarios);
  assert.equal(overall.totals.ego_lite_legacy.turns, 10);
  assert.equal(overall.totals.ego_lite_legacy.tokens_v1, 10000);
  assert.equal(overall.totals.cairn_030.turns, 9);
  assert.equal(overall.totals.cairn_030.tokens_v1, 4000);
  assert.equal(overall.totals.cairn_040_agent_os.turns, 3);
  assert.equal(overall.totals.cairn_040_agent_os.tokens_v1, 1000);
  assert.equal(overall.totals.cairn_040_agent_os.avgItemsAccuracyPct, 100);

  // 10 / 3 = 3.33, 10000 / 1000 = 10, 3.33 * 10 = 33.3
  assert.equal(overall.vs_ego_lite_legacy.turnReductionX, 3.33);
  assert.equal(overall.vs_ego_lite_legacy.tokenReductionX, 10);
  assert.equal(overall.vs_ego_lite_legacy.efficiencyIndex, 33.3);

  const payloadStats = measurePayloadTokens({ ok: true, items: [1, 2, 3] });
  assert.ok(payloadStats.tokens_v1 > 0);
  assert.ok(payloadStats.tokens_b4 > 0);

  const md = renderAgentBenchMarkdown({
    runId: "test-run",
    versions: { host: "0.4.0", node: "v22", chrome: "Chrome 158" },
    scenarios,
    overall,
  });
  assert.match(md, /Overall Composite/);
  assert.match(md, /33\.3x/);

  const parsed = parseAgentBenchArgs(["--json", "--scenarios", "S1,S2"]);
  assert.equal(parsed.json, true);
  assert.deepEqual(parsed.scenarios, ["S1", "S2"]);
});
