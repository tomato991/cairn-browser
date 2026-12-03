import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixtures, startFixtures } from "./fixtures.mjs";

test("fixture pages are deterministic across builds", () => {
  const first = buildFixtures();
  const second = buildFixtures();
  assert.deepEqual(Object.keys(first), [
    "list",
    "form",
    "table",
    "spa",
    "iframe",
    "oopif",
    "long",
    "noise",
    "spa-items",
    "longpoll",
    "cookie-banner",
    "sticky-header",
    "stale-removed",
    "dup-buttons",
  ]);
  for (const name of Object.keys(first))
    assert.equal(first[name].sha256, second[name].sha256);
});

test("fixture servers serve every page without caching", async () => {
  const first = await startFixtures();
  const second = await startFixtures();
  try {
    assert.deepEqual(first.fixtures, second.fixtures);
    assert.equal(Object.keys(first.urls).length, 14);
    for (const url of Object.values(first.urls)) {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const html = await response.text();
      assert.match(html, /id="bench-action"/);
    }
    const favicon = await fetch(new URL("/favicon.ico", first.urls.list));
    assert.equal(favicon.status, 204);
    const items = await (
      await fetch(new URL("/api/items", first.urls.list))
    ).json();
    assert.equal(items.items.length, 5);
    const redirect = await fetch(
      new URL("/cross-origin-frame", first.urls.list),
      {
        redirect: "manual",
      },
    );
    assert.equal(redirect.status, 302);
    assert.match(
      redirect.headers.get("location"),
      /^http:\/\/localhost:\d+\/iframe-child$/,
    );
    const frame = await (await fetch(first.crossOriginFrameUrl)).text();
    assert.match(frame, /id="frame-action"/);
  } finally {
    await first.close();
    await second.close();
  }
});
