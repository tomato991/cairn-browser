import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CookieBundleStore,
  StorageStateBundleStore,
  loadOrCreateKey,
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

test("storage bundles encrypt, bind origins in AAD and stay opaque", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-bundle-"));
  try {
    const store = new StorageStateBundleStore(dir);
    const payload = {
      storage: {
        version: 1,
        origins: [
          {
            origin: "https://a.test",
            localStorage: [{ name: "token", value: "SECRET-LOCAL" }],
          },
        ],
      },
      cookies: [
        { name: "sid", value: "SECRET-COOKIE", domain: "a.test", path: "/" },
      ],
    };
    const saved = await store.save("bundle-a", payload, ["https://a.test"]);
    assert.ok(saved.bytes > 0);
    assert.match(saved.sha256, /^[0-9a-f]{64}$/);
    const loaded = await store.load("bundle-a");
    assert.deepEqual(loaded.storage, payload.storage);
    assert.equal(loaded.cookies[0].value, "SECRET-COOKIE");
    assert.deepEqual(loaded.origins, ["https://a.test"]);
    assert.equal(loaded.sha256, saved.sha256);

    const { readFile, writeFile, stat, chmod } =
      await import("node:fs/promises");
    const path = store.file("bundle-a");
    const raw = await readFile(path, "utf8");
    assert.ok(!raw.includes("SECRET-LOCAL"));
    assert.ok(!raw.includes("SECRET-COOKIE"));
    const fileMode = (await stat(path)).mode & 0o777;
    const dirMode = (await stat(store.directory)).mode & 0o777;
    assert.equal(fileMode, 0o600);
    assert.equal(dirMode, 0o700);

    // The origin list participates in the AAD, so editing it breaks decryption.
    const envelope = JSON.parse(raw);
    envelope.origins = ["https://evil.test"];
    await writeFile(path, JSON.stringify(envelope));
    await chmod(path, 0o600);
    await assert.rejects(() => store.load("bundle-a"));

    await assert.rejects(() => store.load("../escape"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadOrCreateKey creates 0o600 key, honors EGO_COOKIE_KEY and refuses symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cookie-key-"));
  const savedEnv = process.env.EGO_COOKIE_KEY;
  delete process.env.EGO_COOKIE_KEY;
  try {
    const keyFile = join(dir, "nested", ".key");
    const first = await loadOrCreateKey(keyFile);
    assert.equal(first.length, 32);
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    const second = await loadOrCreateKey(keyFile);
    assert.deepEqual(second, first);

    const b64Key = Buffer.alloc(32, 7).toString("base64");
    process.env.EGO_COOKIE_KEY = b64Key;
    assert.deepEqual(await loadOrCreateKey(keyFile), Buffer.alloc(32, 7));

    const hexKey = Buffer.alloc(32, 9).toString("hex");
    process.env.EGO_COOKIE_KEY = hexKey;
    assert.deepEqual(await loadOrCreateKey(keyFile), Buffer.alloc(32, 9));

    delete process.env.EGO_COOKIE_KEY;
    const target = join(dir, "real-key");
    await writeFile(target, Buffer.alloc(32, 1));
    const linkKey = join(dir, "link.key");
    await symlink(target, linkKey);
    await assert.rejects(() => loadOrCreateKey(linkKey), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  } finally {
    if (savedEnv === undefined) delete process.env.EGO_COOKIE_KEY;
    else process.env.EGO_COOKIE_KEY = savedEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test("StorageStateBundleStore supports custom subdir/extension/AAD, atomic writes and symlink refusal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-opts-"));
  try {
    const store = new StorageStateBundleStore(dir, {
      subdir: "custom-spaces",
      extension: ".state.enc",
      aadPrefix: "prefix:",
    });
    const path = store.file("slot-1");
    assert.equal(path, join(dir, "custom-spaces", "slot-1.state.enc"));
    await store.save(
      "slot-1",
      {
        storage: { version: 1, origins: [] },
        cookies: [],
      },
      ["https://a.test"],
      "extra-context",
    );
    const entries = await readdir(store.directory);
    assert.deepEqual(entries, ["slot-1.state.enc"]);

    const loaded = await store.load("slot-1", "extra-context");
    assert.deepEqual(loaded.origins, ["https://a.test"]);
    await assert.rejects(() => store.load("slot-1", "wrong-context"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });

    const decoy = join(dir, "decoy.txt");
    await writeFile(decoy, "decoy");
    const symPath = store.file("sym-slot");
    await symlink(decoy, symPath);
    await assert.rejects(() => store.load("sym-slot"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
    await assert.rejects(
      () =>
        store.save(
          "sym-slot",
          { storage: { version: 1, origins: [] }, cookies: [] },
          [],
        ),
      { error_code: "EGO_INVALID_ARGUMENT" },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
