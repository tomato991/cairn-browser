import test from "node:test";
import assert from "node:assert/strict";

import {
  discoverApis,
  inferFields,
  inferJsonShape,
  normalizeUrlPattern,
  projectRecords,
  queryApi,
  scoreApiEndpoint,
} from "../../dist/src/agent-os/api-discover.js";

function createNetworkBridge({ entries = [], bodies = {} } = {}) {
  const networkCalls = [];
  const bodyCalls = [];
  return {
    networkCalls,
    bodyCalls,
    async url() {
      return "https://shop.test/catalog";
    },
    async title() {
      return "Catalog";
    },
    async evaluate() {
      return {};
    },
    async goto() {},
    async snapshot() {
      return "";
    },
    async click() {},
    async fill() {},
    async network(opts) {
      networkCalls.push(opts);
      return { entries };
    },
    async responseBody(id, opts) {
      bodyCalls.push({ id, opts });
      const b = bodies[id];
      if (!b) throw new Error(`Missing body for ${id}`);
      return { id, ...b };
    },
  };
}

test("normalizeUrlPattern parameterizes numeric, UUID, and hex IDs", () => {
  assert.equal(
    normalizeUrlPattern("https://api.shop.test/v1/users/42/orders?page=2"),
    "https://api.shop.test/v1/users/:id/orders",
  );
  assert.equal(
    normalizeUrlPattern(
      "https://api.shop.test/items/550e8400-e29b-41d4-a716-446655440000/reviews",
    ),
    "https://api.shop.test/items/:id/reviews",
  );
  assert.equal(
    normalizeUrlPattern("https://api.shop.test/docs/65f1a2b3c4d5e6f7a8b9c0d1"),
    "https://api.shop.test/docs/:id",
  );
});

test("inferJsonShape detects array_of_objects, paginated_list, graphql, and detail_record", () => {
  const arrShape = inferJsonShape([
    { id: 1, name: "A" },
    { id: 2, name: "B" },
  ]);
  assert.equal(arrShape.shape, "array_of_objects");
  assert.equal(arrShape.itemCount, 2);

  const pagedShape = inferJsonShape({
    total: 42,
    page: 1,
    data: {
      items: [
        { sku: "X1", price: 10 },
        { sku: "X2", price: 20 },
      ],
    },
  });
  assert.equal(pagedShape.shape, "paginated_list");
  assert.equal(pagedShape.arrayPath, "data.items");
  assert.equal(pagedShape.itemCount, 2);

  const gqlShape = inferJsonShape({
    data: {
      products: {
        edges: [{ node: { id: "p1", title: "Book" } }],
      },
    },
  });
  assert.equal(gqlShape.shape, "graphql");
  assert.equal(gqlShape.arrayPath, "data.products.edges");
  assert.equal(gqlShape.itemCount, 1);

  const detailShape = inferJsonShape({
    id: "u1",
    email: "a@b.test",
    role: "admin",
  });
  assert.equal(detailShape.shape, "detail_record");
  assert.equal(detailShape.itemCount, 1);
});

test("inferFields summarizes types and excludes sensitive keys", () => {
  const fields = inferFields([
    {
      id: 1,
      title: "Item",
      active: true,
      price: 9.99,
      password: "secret",
      apiKey: "k",
    },
    { id: 2, title: "Item 2", active: false, price: "10.00" },
  ]);
  const byName = Object.fromEntries(fields.map((f) => [f.name, f.type]));
  assert.equal(byName.id, "number");
  assert.equal(byName.title, "string");
  assert.equal(byName.active, "boolean");
  assert.equal(byName.price, "mixed");
  assert.equal(byName.password, undefined);
  assert.equal(byName.apiKey, undefined);
});

test("discoverApis filters analytics noise, respects 12-candidate cap, and ranks rich APIs higher", async () => {
  const entries = [
    {
      id: "ga",
      method: "POST",
      url: "https://www.google-analytics.com/g/collect",
      status: 200,
      type: "Fetch",
      finished: true,
    },
    {
      id: "seg",
      method: "POST",
      url: "https://api.segment.io/v1/t",
      status: 200,
      type: "XHR",
      finished: true,
    },
    {
      id: "sentry",
      method: "POST",
      url: "https://sentry.io/api/1/envelope/",
      status: 200,
      type: "XHR",
      finished: true,
    },
    {
      id: "beacon",
      method: "POST",
      url: "https://shop.test/beacon",
      status: 200,
      type: "Beacon",
      finished: true,
    },
    {
      id: "metrics",
      method: "GET",
      url: "https://shop.test/metrics",
      status: 200,
      type: "XHR",
      finished: true,
    },
    {
      id: "pixel",
      method: "GET",
      url: "https://shop.test/pixel?id=1",
      status: 200,
      type: "XHR",
      finished: true,
    },
    {
      id: "err500",
      method: "GET",
      url: "https://shop.test/api/broken",
      status: 500,
      type: "XHR",
      finished: true,
    },
    {
      id: "unfinished",
      method: "GET",
      url: "https://shop.test/api/pending",
      status: 200,
      type: "XHR",
      finished: false,
    },
  ];
  const bodies = {};
  for (let i = 1; i <= 14; i += 1) {
    const id = `api_${i}`;
    entries.push({
      id,
      method: "GET",
      url: `https://shop.test/api/v1/catalog/${i}`,
      status: 200,
      mime: "application/json",
      type: "XHR",
      size: 500 + i,
      finished: true,
    });
    bodies[id] = {
      status: 200,
      mime: "application/json",
      json: {
        total: 100,
        results: Array.from({ length: i >= 12 ? 10 : 2 }, (_, idx) => ({
          id: idx + 1,
          name: `Product ${idx + 1}`,
          price: 19.99,
          category: "books",
        })),
      },
    };
  }

  const bridge = createNetworkBridge({ entries, bodies });
  const result = await discoverApis(bridge, { maxEndpoints: 5 });

  assert.equal(result.skippedNoise, 6);
  assert.equal(result.scanned, entries.length);
  assert.equal(bridge.bodyCalls.length, 12);
  assert.ok(bridge.bodyCalls.every((c) => c.opts.maxBytes === 262144));
  assert.equal(result.endpoints.length, 5);
  assert.equal(result.endpoints[0].shape, "paginated_list");
  assert.equal(result.endpoints[0].arrayPath, "results");
  assert.ok(result.endpoints[0].score >= 0.85);
});

test("queryApi filters, slices, projects, and defensively strips sensitive fields", async () => {
  const entries = [
    {
      id: "req_users",
      method: "GET",
      url: "https://app.test/api/users?page=1",
      status: 200,
      mime: "application/json",
      type: "Fetch",
      finished: true,
    },
  ];
  const bodies = {
    req_users: {
      status: 200,
      mime: "application/json",
      json: {
        meta: { total: 4 },
        data: {
          records: [
            {
              id: 1,
              name: "Alice",
              role: "admin",
              password: "p1",
              token: "t1",
              secret: "s1",
              authorization: "Bearer x",
              cookie: "c=1",
              apiKey: "ak1",
              nested: { accessToken: "at1", city: "NYC" },
            },
            { id: 2, name: "Bob", role: "member", password: "p2" },
            { id: 3, name: "Carol", role: "admin", password: "p3" },
            { id: 4, name: "Dan", role: "admin", password: "p4" },
          ],
        },
      },
    },
  };

  const bridge = createNetworkBridge({ entries, bodies });
  const res = await queryApi(bridge, {
    pattern: "/api/users",
    where: { role: "admin" },
    pick: ["id", "name", "password", "token", "apiKey", "nested"],
    offset: 1,
    limit: 2,
  });

  assert.equal(res.ok, true);
  assert.equal(res.totalItems, 3);
  assert.equal(res.returnedItems, 2);
  assert.deepEqual(res.data, [
    { id: 3, name: "Carol" },
    { id: 4, name: "Dan" },
  ]);

  // Also check full record query strips all sensitive keys recursively
  const fullRes = await queryApi(bridge, {
    requestId: "req_users",
    arrayPath: "data.records",
    where: { id: 1 },
  });
  assert.equal(fullRes.ok, true);
  const first = fullRes.data[0];
  assert.equal(first.password, undefined);
  assert.equal(first.token, undefined);
  assert.equal(first.secret, undefined);
  assert.equal(first.authorization, undefined);
  assert.equal(first.cookie, undefined);
  assert.equal(first.apiKey, undefined);
  assert.deepEqual(first.nested, { city: "NYC" });
});

test("projectRecords and scoreApiEndpoint pure helpers behave deterministically", () => {
  const projected = projectRecords(
    [
      { id: 1, author: "Jane", api_key: "secret", active: true },
      { id: 2, author: "John", api_key: "secret2", active: false },
    ],
    { where: { active: true } },
  );
  assert.equal(projected.totalItems, 1);
  // "author" must NOT be falsely stripped as "authorization"
  assert.deepEqual(projected.items, [{ id: 1, author: "Jane", active: true }]);

  const high = scoreApiEndpoint({
    url: "https://x.test/api/items",
    method: "GET",
    status: 200,
    shape: "paginated_list",
    itemCount: 12,
    fieldCount: 5,
  });
  const low = scoreApiEndpoint({
    url: "https://x.test/other",
    status: 404,
    shape: "json_other",
    itemCount: 0,
    fieldCount: 0,
  });
  assert.ok(high > low);
});
