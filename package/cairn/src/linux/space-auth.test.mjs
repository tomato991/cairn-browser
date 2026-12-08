import assert from "node:assert/strict";
import {
  chmod,
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import {
  SpaceAuthStore,
  buildOriginHydrationScript,
  captureSpaceCookies,
  mergeStorageState,
  prepareCookiesForRestore,
  resolvePersistAuthKey,
  safeSpaceAuthName,
} from "../../dist/src/linux/space-auth.js";

function memoryWebStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test("resolvePersistAuthKey and safeSpaceAuthName handle valid, Unicode, and invalid slots", () => {
  assert.equal(resolvePersistAuthKey("work", undefined), undefined);
  assert.equal(resolvePersistAuthKey("work", false), undefined);

  assert.deepEqual(resolvePersistAuthKey("github_1-a", true), {
    authKey: "github_1-a",
    safeName: "github_1-a",
  });

  const unicodeTrue = resolvePersistAuthKey("我的/工作空间", true);
  assert.ok(unicodeTrue);
  assert.equal(unicodeTrue.authKey, "我的/工作空间");
  assert.match(unicodeTrue.safeName, /^space-[0-9a-f]{16}$/);

  const unicodeOther = resolvePersistAuthKey("另一个/工作空间", true);
  assert.ok(unicodeOther);
  assert.notEqual(unicodeOther.safeName, unicodeTrue.safeName);

  const explicitDotted = resolvePersistAuthKey("space", "user.name@acme.test");
  assert.ok(explicitDotted);
  assert.equal(explicitDotted.authKey, "user.name@acme.test");
  assert.match(explicitDotted.safeName, /^user-name-acme-test-[0-9a-f]{16}$/);

  const longKey = "x".repeat(120);
  const longSafe = safeSpaceAuthName(longKey);
  assert.ok(longSafe.length <= 64);
  assert.match(longSafe, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);

  for (const bad of [
    "",
    "   ",
    "\t\n",
    "a".repeat(257),
    "bad\0slot",
    "a/b",
    "a\\b",
    "..",
    "../escape",
    "foo..bar",
    ".",
    123,
    null,
    {},
  ]) {
    assert.throws(() => resolvePersistAuthKey("space", bad), TypeError);
  }
});

test("SpaceAuthStore save/load roundtrip enforces 0o600/0o700 permissions and zero plaintext leak", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-auth-"));
  try {
    const store = new SpaceAuthStore(dir);
    assert.equal(store.directory, join(dir, "spaces"));
    const resolved = resolvePersistAuthKey("github", true);
    assert.ok(resolved);

    const storage = {
      version: 1,
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [{ name: "auth_token", value: "SECRET-LOCAL-TOKEN" }],
          sessionStorage: [{ name: "csrf", value: "SECRET-SESSION-TOKEN" }],
        },
      ],
    };
    const cookies = captureSpaceCookies([
      {
        name: "__Host-sid",
        value: "SECRET-HOST-COOKIE",
        domain: "app.example.test",
        path: "/",
        secure: true,
        httpOnly: true,
      },
      {
        name: "prefs",
        value: "SECRET-DOMAIN-COOKIE",
        domain: ".example.test",
        path: "/",
      },
    ]);

    const saved = await store.save(resolved, storage, cookies);
    assert.ok(saved.bytes > 0);
    assert.match(saved.sha256, /^[0-9a-f]{64}$/);

    const filePath = store.file(resolved.safeName);
    assert.equal(
      filePath,
      join(dir, "spaces", `${resolved.safeName}.state.enc`),
    );
    assert.equal((await stat(store.directory)).mode & 0o777, 0o700);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(store.directory), [
      `${resolved.safeName}.state.enc`,
    ]);

    const diskText = await readFile(filePath, "utf8");
    assert.ok(!diskText.includes("SECRET-LOCAL-TOKEN"));
    assert.ok(!diskText.includes("SECRET-SESSION-TOKEN"));
    assert.ok(!diskText.includes("SECRET-HOST-COOKIE"));
    assert.ok(!diskText.includes("SECRET-DOMAIN-COOKIE"));

    const loaded = await store.load(resolved);
    assert.ok(loaded);
    assert.equal(loaded.authKey, "github");
    assert.equal(loaded.safeName, "github");
    assert.equal(loaded.sha256, saved.sha256);
    assert.deepEqual(loaded.origins, ["https://app.example.test"]);
    assert.deepEqual(loaded.storage, storage);
    assert.equal(loaded.cookies.length, 2);
    assert.equal(loaded.cookies[0].name, "__Host-sid");
    assert.equal(loaded.cookies[0].sourceHost, "app.example.test");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SpaceAuthStore fails closed on missing, swapped AAD, corrupt files, wrong key, symlinks and traversal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-auth-sec-"));
  const savedKey = process.env.EGO_COOKIE_KEY;
  delete process.env.EGO_COOKIE_KEY;
  try {
    const store = new SpaceAuthStore(dir);
    const alpha = resolvePersistAuthKey("alpha", true);
    const beta = resolvePersistAuthKey("beta", true);
    assert.ok(alpha && beta);

    // Missing slot returns null.
    assert.equal(await store.load(alpha), null);

    await store.save(
      alpha,
      {
        version: 1,
        origins: [
          {
            origin: "https://alpha.test",
            localStorage: [{ name: "k", value: "v" }],
          },
        ],
      },
      [],
    );

    // Copy alpha.state.enc -> beta.state.enc: GCM AAD binds slot/key, so load(beta) fails closed.
    const alphaFile = store.file(alpha.safeName);
    const betaFile = store.file(beta.safeName);
    await copyFile(alphaFile, betaFile);
    await chmod(betaFile, 0o600);
    await assert.rejects(() => store.load(beta), {
      error_code: "EGO_INVALID_ARGUMENT",
    });

    // Tampering with envelope origins fails AAD check.
    const rawEnvelope = JSON.parse(await readFile(alphaFile, "utf8"));
    rawEnvelope.origins = ["https://evil.test"];
    await writeFile(alphaFile, JSON.stringify(rawEnvelope));
    await assert.rejects(() => store.load(alpha), {
      error_code: "EGO_INVALID_ARGUMENT",
    });

    // Corrupt non-JSON file fails closed.
    await writeFile(alphaFile, "not-json-at-all");
    await assert.rejects(() => store.load(alpha), {
      error_code: "EGO_INVALID_ARGUMENT",
    });

    // Wrong EGO_COOKIE_KEY fails closed; matching key succeeds.
    process.env.EGO_COOKIE_KEY = Buffer.alloc(32, 0x11).toString("hex");
    await store.save(alpha, { version: 1, origins: [] }, [
      { name: "s", value: "1", domain: "alpha.test", path: "/" },
    ]);
    process.env.EGO_COOKIE_KEY = Buffer.alloc(32, 0x22).toString("hex");
    await assert.rejects(() => store.load(alpha), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
    process.env.EGO_COOKIE_KEY = Buffer.alloc(32, 0x11).toString("hex");
    const reloaded = await store.load(alpha);
    assert.ok(reloaded);
    assert.equal(reloaded.cookies[0].value, "1");

    // Symlink target refused on load and save.
    const symSlot = resolvePersistAuthKey("sym-slot", true);
    assert.ok(symSlot);
    await symlink(alphaFile, store.file(symSlot.safeName));
    await assert.rejects(() => store.load(symSlot), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
    await assert.rejects(
      () => store.save(symSlot, { version: 1, origins: [] }, []),
      { error_code: "EGO_INVALID_ARGUMENT" },
    );

    // Path traversal rejected.
    for (const bad of ["../escape", "a/b", "", "-bad"]) {
      assert.throws(() => store.file(bad), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
      await assert.rejects(() => store.delete(bad), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    }

    // Delete removes valid file and is idempotent.
    await store.delete(alpha.safeName);
    assert.equal(await store.load(alpha), null);
    await store.delete(alpha.safeName);
  } finally {
    if (savedKey === undefined) delete process.env.EGO_COOKIE_KEY;
    else process.env.EGO_COOKIE_KEY = savedKey;
    await rm(dir, { recursive: true, force: true });
  }
});

test("captureSpaceCookies and prepareCookiesForRestore preserve __Host- sourceHost and IPv6 URLs", () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const captured = captureSpaceCookies([
    {
      name: "__Host-session",
      value: "host-val",
      domain: "auth.example.test",
      path: "/sub",
      secure: false,
      httpOnly: true,
      expires: future,
    },
    {
      name: "__Host-via-url",
      value: "url-val",
      domain: "",
      url: "https://[::1]/login",
      path: "/",
    },
    {
      name: "__Host-no-host",
      value: "drop-me",
      domain: "",
      path: "/",
    },
    {
      name: "expired",
      value: "old",
      domain: "example.test",
      path: "/",
      expires: 10,
    },
    {
      name: "regular",
      value: "ok",
      domain: ".example.test",
      path: "/app",
      sameSite: "Lax",
    },
  ]);

  assert.equal(captured.length, 3);
  assert.equal(captured[0].domain, "");
  assert.equal(captured[0].path, "/");
  assert.equal(captured[0].secure, true);
  assert.equal(captured[0].sourceHost, "auth.example.test");
  assert.equal(captured[1].sourceHost, "[::1]");
  assert.equal(captured[2].domain, ".example.test");

  const restored = prepareCookiesForRestore(captured);
  assert.deepEqual(restored, [
    {
      name: "__Host-session",
      value: "host-val",
      path: "/",
      expires: future,
      secure: true,
      httpOnly: true,
      url: "https://auth.example.test/",
    },
    {
      name: "__Host-via-url",
      value: "url-val",
      path: "/",
      secure: true,
      url: "https://[::1]/",
    },
    {
      name: "regular",
      value: "ok",
      path: "/app",
      sameSite: "Lax",
      domain: ".example.test",
    },
  ]);
});

test("buildOriginHydrationScript hydrates only matching top-frame origin and mergeStorageState preserves unhydrated origins", () => {
  const script = buildOriginHydrationScript({
    origin: "HTTPS://App.Example.Test:443",
    localStorage: [{ name: "token", value: "LS-SECRET" }],
    sessionStorage: [{ name: "tab", value: "SS-SECRET" }],
  });

  // Matching top-frame origin hydrates both storages.
  const localMatch = memoryWebStorage();
  const sessionMatch = memoryWebStorage();
  const winMatch = {
    location: { origin: "https://app.example.test" },
    localStorage: localMatch,
    sessionStorage: sessionMatch,
  };
  winMatch.top = winMatch;
  vm.runInNewContext(script, { window: winMatch });
  assert.deepEqual(localMatch.dump(), { token: "LS-SECRET" });
  assert.deepEqual(sessionMatch.dump(), { tab: "SS-SECRET" });

  // Subframe does not hydrate even on matching origin.
  const localFrame = memoryWebStorage();
  const sessionFrame = memoryWebStorage();
  const winFrame = {
    top: {},
    location: { origin: "https://app.example.test" },
    localStorage: localFrame,
    sessionStorage: sessionFrame,
  };
  vm.runInNewContext(script, { window: winFrame });
  assert.deepEqual(localFrame.dump(), {});
  assert.deepEqual(sessionFrame.dump(), {});

  // Cross-origin top-frame does not hydrate.
  const localOther = memoryWebStorage();
  const winOther = {
    location: { origin: "https://evil.test" },
    localStorage: localOther,
    sessionStorage: memoryWebStorage(),
  };
  winOther.top = winOther;
  vm.runInNewContext(script, { window: winOther });
  assert.deepEqual(localOther.dump(), {});

  // Opaque origin throwing on localStorage access fails safely without throwing.
  const winOpaque = {
    location: { origin: "https://app.example.test" },
    get localStorage() {
      throw new Error("SecurityError");
    },
  };
  winOpaque.top = winOpaque;
  assert.doesNotThrow(() => vm.runInNewContext(script, { window: winOpaque }));

  assert.throws(
    () =>
      buildOriginHydrationScript({
        origin: "javascript:alert(1)",
        localStorage: [],
      }),
    TypeError,
  );

  // Merging unhydrated saved origins underneath live tab state preserves unvisited origins.
  const merged = mergeStorageState(
    {
      version: 1,
      origins: [
        {
          origin: "https://sso.test",
          localStorage: [{ name: "sso", value: "keep-me" }],
        },
        {
          origin: "https://app.test",
          localStorage: [{ name: "token", value: "old" }],
        },
      ],
    },
    {
      version: 1,
      origins: [
        {
          origin: "https://app.test",
          localStorage: [{ name: "token", value: "fresh" }],
        },
      ],
    },
  );
  assert.deepEqual(merged.origins, [
    {
      origin: "https://sso.test",
      localStorage: [{ name: "sso", value: "keep-me" }],
    },
    {
      origin: "https://app.test",
      localStorage: [{ name: "token", value: "fresh" }],
    },
  ]);
});
