import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CookieBundleStore,
  normalizeCookieBundle,
} from "../../dist/src/linux/cookies.js";

test("cookie normalization applies prefixes, expiry and domain rules", () => {
  const now = 1000;
  const result = normalizeCookieBundle(
    [
      { name: "__Host-sid", value: "1", domain: "evil.test", path: "/x" },
      { name: "__Secure-sid", value: "2", domain: "example.test", path: "/" },
      {
        name: "none",
        value: "3",
        domain: "example.test",
        path: "/",
        sameSite: "None",
      },
      {
        name: "old",
        value: "4",
        domain: "example.test",
        path: "/",
        expires: 10,
      },
      { name: "out", value: "5", domain: "other.test", path: "/" },
      {
        name: "part",
        value: "6",
        domain: "example.test",
        path: "/",
        partitionKey: { topLevelSite: "https://a.test" },
      },
    ],
    ["example.test"],
    now,
  );
  assert.equal(result.dropped, 3);
  assert.deepEqual(
    result.cookies.map((cookie) => [
      cookie.name,
      cookie.domain,
      cookie.path,
      cookie.secure,
    ]),
    [
      ["__Host-sid", "", "/", true],
      ["__Secure-sid", "example.test", "/", true],
      ["part", "example.test", "/", undefined],
    ],
  );
  assert.deepEqual(result.cookies[2].partitionKey, {
    topLevelSite: "https://a.test",
  });
});

test("cookie bundles encrypt, decrypt and reject tampering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cookies-"));
  try {
    const store = new CookieBundleStore(dir);
    await store.save(
      "bundle-a",
      [{ name: "sid", value: "secret", domain: "example.test", path: "/" }],
      {
        domains: ["example.test"],
        account: "alice",
        origin: "https://example.test",
      },
    );
    const loaded = await store.load("bundle-a");
    assert.equal(loaded.cookies[0].value, "secret");
    assert.equal(loaded.account, "alice");
    const { readFile, writeFile } = await import("node:fs/promises");
    const path = store.file("bundle-a");
    const envelope = JSON.parse(await readFile(path, "utf8"));
    envelope.data = Buffer.from("tampered").toString("base64");
    await writeFile(path, JSON.stringify(envelope));
    await assert.rejects(() => store.load("bundle-a"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
