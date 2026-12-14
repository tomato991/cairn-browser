import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinuxHost } from "../../dist/src/linux/host.js";
import {
  handleSessionStateCleanup as cleanup,
  handleSessionStateHydrate as hydrate,
  handleSessionStateReadCookies as readCookies,
} from "../../dist/src/linux/session-state-rpc.js";
import {
  handleStorageStateExport as exportState,
  handleStorageStateImport as importState,
} from "../../dist/src/linux/storage-state-rpc.js";

function fixture(stateDir, cookies = [], headless = true) {
  const calls = [];
  const targets = [];
  const docs = new Map();
  const sessions = new Map();
  let sequence = 0;
  const chrome = {
    headless,
    bridge: {
      async call(method, params = {}, sessionId) {
        calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
        if (method === "Target.createBrowserContext")
          return { browserContextId: `ctx-${++sequence}` };
        if (method === "Target.createTarget") {
          const target = {
            targetId: `tab-${++sequence}`,
            browserContextId: params.browserContextId,
            type: "page",
          };
          targets.push(target);
          docs.set(target.targetId, {
            origin: "about:blank",
            local: new Map(),
            session: new Map(),
          });
          return { targetId: target.targetId };
        }
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget") {
          const session = `session-${++sequence}`;
          sessions.set(session, params.targetId);
          return { sessionId: session };
        }
        if (method === "Browser.getVersion")
          return {
            product: "Chrome/158.0.0.0",
            userAgent: "Mozilla/5.0 HeadlessChrome/158.0.0.0",
          };
        if (method === "Runtime.evaluate") {
          const doc = docs.get(sessions.get(sessionId));
          const expression = String(params.expression ?? "");
          if (!doc) return { result: { value: null } };
          if (expression === "location.origin")
            return { result: { value: doc.origin } };
          if (expression.includes("Object.entries(window.localStorage)"))
            return { result: { value: [...doc.local.entries()] } };
          if (expression.includes("Object.entries(window.sessionStorage)"))
            return { result: { value: [...doc.session.entries()] } };
          const kind = expression.includes("window.sessionStorage")
            ? doc.session
            : expression.includes("window.localStorage")
              ? doc.local
              : undefined;
          if (kind) {
            const match = expression.match(/const data = (\[[\s\S]*?\]);/);
            const pairs = match ? JSON.parse(match[1]) : [];
            if (expression.includes("storage.clear()")) kind.clear();
            for (const [key, value] of pairs) kind.set(key, value);
            return { result: { value: pairs.length } };
          }
          return { result: { value: null } };
        }
        if (method === "Storage.getCookies") return { cookies };
        return {};
      },
    },
  };
  const host = new LinuxHost(chrome, stateDir);
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);
  const call = (method, spaceId = null, args = []) =>
    host.enqueue(client, { method, spaceId, args });
  return { calls, docs, targets, host, call };
}

async function withEnv(env, run) {
  const saved = {
    security: process.env.EGO_BROWSER_SECURITY,
    storage: process.env.EGO_STORAGE_STATE,
    cookie: process.env.EGO_COOKIE_BUNDLE,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    if (saved.security === undefined) delete process.env.EGO_BROWSER_SECURITY;
    else process.env.EGO_BROWSER_SECURITY = saved.security;
    if (saved.storage === undefined) delete process.env.EGO_STORAGE_STATE;
    else process.env.EGO_STORAGE_STATE = saved.storage;
    if (saved.cookie === undefined) delete process.env.EGO_COOKIE_BUNDLE;
    else process.env.EGO_COOKIE_BUNDLE = saved.cookie;
  }
}

async function createSpace(f, name, doc = {}) {
  const space = await f.call("createTaskSpace", null, [name]);
  const tab = f.targets[f.targets.length - 1].targetId;
  f.docs.set(tab, {
    origin: doc.origin ?? "about:blank",
    local: new Map(doc.local ?? []),
    session: new Map(doc.session ?? []),
  });
  return { id: space.id, tab };
}

const SECRETS = ["SECRET-LOCAL", "SECRET-SESSION", "SECRET-COOKIE"];
const cookieList = [
  { name: "sid", value: "SECRET-COOKIE", domain: "a.test", path: "/" },
  { name: "other", value: "x", domain: "b.test", path: "/" },
];

test("session RPCs enforce strict policy and validate hydration inputs", async () => {
  const strict = { policyTier: "strict" };
  await assert.rejects(hydrate(strict, []), {
    error_code: "EGO_POLICY_DENIED",
    message: "session state hydration is denied by strict security policy",
  });
  await assert.rejects(readCookies(strict), {
    error_code: "EGO_POLICY_DENIED",
    message: "cookie read is denied by strict security policy",
  });
  const ctx = { space: () => ({}) };
  const invalid = { error_code: "EGO_INVALID_ARGUMENT" };
  for (const data of [[], { url: "??" }, { url: "file:///x" }])
    await assert.rejects(hydrate(ctx, [data]), invalid);
  const preJsSource = " ".repeat(256 * 1024 + 1);
  await assert.rejects(hydrate(ctx, [{ url: "https://a.test", preJsSource }]), {
    ...invalid,
    message: "preJsSource exceeds 256 KiB limit",
  });
});

test("session RPCs scope calls and filter secure cookies by protocol", async () => {
  const host = { name: "theme", value: "dark", path: "/ui" };
  const flags = { secure: true, httpOnly: true, sameSite: "Lax" };
  const secure = { ...flags, ...host, expires: 4102444800 };
  const domain = { ...secure, name: "lang", domain: ".a.test" };
  const cookies = [{ ...host, domain: "a.test", expires: -1 }, domain];
  const scope = { browserContextId: "ctx" };
  const calls = [];
  const ctx = {
    space: () => ({ isolation: "ephemeral", ...scope }),
    auditWrite: () => {},
    cdpCall: (...args) => calls.push(args),
  };
  for (const scheme of ["http", "https"]) {
    const url = scheme + "://a.test";
    const expected = [{ ...host, url: url + host.path }];
    if (scheme === "https") expected.push(domain);
    const result = await hydrate(ctx, [{ url, cookies }]);
    assert.equal(result.cookiesSet, expected.length);
    const params = { cookies: expected, ...scope };
    assert.deepEqual(calls.pop(), ["Storage.setCookies", params]);
  }
  await readCookies(ctx);
  assert.deepEqual(calls, [["Storage.getCookies", scope]]);
});

test("session RPCs choose a page, audit and clean up the preload", async () => {
  const url = "https://a.test";
  const identifier = "fixture";
  const calls = [];
  const ctx = {
    space: () => ({}),
    targets: () => ["a", "b"].map((targetId) => ({ type: "page", targetId })),
    touchTab: (id) => calls.push(id),
    attachAx: (id) => "ax-" + id,
    auditWrite: (entry) => calls.push(entry.result),
    cdpCall(...args) {
      calls.push(args);
      return { identifier };
    },
  };
  for (const targetId of ["b", "missing"]) {
    const id = targetId === "b" ? "b" : "a";
    const source = "/* fixture */";
    const result = await hydrate(ctx, [{ url, targetId, preJsSource: source }]);
    assert.equal(result.preJsIdentifier, identifier);
    assert.equal(result.targetId, id);
    assert.deepEqual(calls.splice(0), [
      id,
      ["Page.addScriptToEvaluateOnNewDocument", { source }, "ax-" + id],
      { origin: url, cookies: 0, preJsInjected: true },
    ]);
  }
  const args = [{ identifier, targetId: "b" }];
  assert.deepEqual(await cleanup(ctx, []), { cleaned: false });
  assert.deepEqual(await cleanup(ctx, args), { cleaned: true });
  const remove = "Page.removeScriptToEvaluateOnNewDocument";
  assert.deepEqual(calls, [[remove, { identifier }, "ax-b"]]);
  ctx.cdpCall = () => Promise.reject(new Error("gone"));
  assert.deepEqual(await cleanup(ctx, args), { cleaned: false });
});

test("direct handlers validate arguments and preserve coded store errors", async () => {
  const error_code = "EGO_INVALID_ARGUMENT";
  const message = "storage state options must be an object";
  await assert.rejects(exportState({}, [[]]), { error_code, message });
  await assert.rejects(importState({}, ["id", 1]), { error_code, message });
  await assert.rejects(importState({}, [""]), {
    error_code,
    message: "bundleId must be a non-empty string",
  });
  const coded = { error_code: "DENIED" };
  const load = (err) => {
    const store = { load: () => Promise.reject(err) };
    return importState({ store, canonicalOrigins: () => {} }, ["id"]);
  };
  await assert.rejects(load(coded), (err) => err === coded);
  await assert.rejects(load(new Error("internal")), {
    error_code,
    message: "storage state bundle could not be read",
  });
});

test("direct handlers scope cookie calls and honor empty origins", async () => {
  const bundle = { storage: { version: 1, origins: [] }, cookies: cookieList };
  for (const isolation of ["ephemeral", "shared"]) {
    const calls = [];
    const ctx = {
      space: () => ({ isolation, browserContextId: "ctx" }),
      store: { load: () => bundle, save: () => bundle },
      canonicalOrigins: (raw) => raw,
      pageOriginSessions: () => new Map(),
      auditWrite: () => {},
      cdpCall(method, params) {
        calls.push([method, params]);
        return { cookies: cookieList };
      },
    };
    const scope = isolation === "ephemeral" ? { browserContextId: "ctx" } : {};
    const none = { origins: [] };
    assert.equal((await exportState(ctx, [none])).cookies, 0);
    assert.equal((await importState(ctx, ["id", none])).cookies, 0);
    assert.deepEqual(calls, [["Storage.getCookies", scope]]);
    assert.equal((await importState(ctx, ["id"])).cookies, 2);
    const [method, { cookies, ...opts }] = calls[1];
    assert.equal(method, "Storage.setCookies");
    assert.equal(cookies.length, 2);
    assert.deepEqual(opts, scope);
  }
});

test("export bundles cookies and web storage without leaking values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "balanced", EGO_STORAGE_STATE: undefined },
      async () => {
        const f = fixture(join(dir, "host"), cookieList);
        const space = await createSpace(f, "one", {
          origin: "http://a.test",
          local: [["token", "SECRET-LOCAL"]],
          session: [["sid", "SECRET-SESSION"]],
        });
        const result = await f.call("storageStateExport", space.id, [{}]);
        assert.match(result.bundleId, /^[0-9a-f-]{36}$/);
        assert.equal(result.origins, 1);
        assert.equal(result.keys, 2);
        assert.equal(result.cookies, 2);
        assert.ok(result.bytes > 0);
        assert.match(result.sha256, /^[0-9a-f]{64}$/);

        const path = join(dir, "host", "storage", `${result.bundleId}.bin`);
        const raw = await readFile(path, "utf8");
        for (const secret of SECRETS) assert.ok(!raw.includes(secret));
        assert.equal((await stat(path)).mode & 0o777, 0o600);
        assert.equal(
          (await stat(join(dir, "host", "storage"))).mode & 0o777,
          0o700,
        );

        const audit = await readFile(
          join(dir, "host", "audit", "audit.jsonl"),
          "utf8",
        );
        assert.match(audit, /"action":"storageState\.export"/);
        assert.match(audit, new RegExp(`"sha256":"${result.sha256}"`));
        for (const secret of SECRETS) assert.ok(!audit.includes(secret));
      },
    );
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

test("origin filters and missing tabs are reported", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "balanced", EGO_STORAGE_STATE: undefined },
      async () => {
        const f = fixture(join(dir, "host"), cookieList);
        const space = await createSpace(f, "one", {
          origin: "http://a.test",
          local: [["token", "SECRET-LOCAL"]],
        });
        const onlyA = await f.call("storageStateExport", space.id, [
          { origins: ["HTTP://A.TEST:80"] },
        ]);
        assert.equal(onlyA.origins, 1);
        assert.equal(onlyA.cookies, 1);

        const onlyB = await f.call("storageStateExport", space.id, [
          { origins: ["http://b.test"] },
        ]);
        assert.equal(onlyB.origins, 0);
        assert.equal(onlyB.cookies, 1);
        assert.deepEqual(onlyB.warnings, ["no open tab for http://b.test"]);

        const none = await f.call("storageStateExport", space.id, [
          { origins: [] },
        ]);
        assert.equal(none.origins, 0);
        assert.equal(none.cookies, 0);

        await assert.rejects(
          f.call("storageStateExport", space.id, [
            { origins: ["https://a.test/path"] },
          ]),
          { error_code: "EGO_INVALID_ARGUMENT" },
        );
      },
    );
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

test("import restores cookies and storage into an existing origin tab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "balanced", EGO_STORAGE_STATE: undefined },
      async () => {
        const f = fixture(join(dir, "host"), cookieList);
        const first = await createSpace(f, "one", {
          origin: "http://a.test",
          local: [["token", "SECRET-LOCAL"]],
          session: [["sid", "SECRET-SESSION"]],
        });
        const { bundleId } = await f.call("storageStateExport", first.id, [{}]);

        f.calls.length = 0;
        const second = await createSpace(f, "two", { origin: "http://a.test" });
        const contextId = f.calls.find(
          (item) => item.method === "Target.createTarget",
        ).params.browserContextId;
        f.calls.length = 0;
        const result = await f.call("storageStateImport", second.id, [
          bundleId,
        ]);
        assert.equal(result.origins, 1);
        assert.equal(result.cookies, 2);
        assert.equal(result.keys, 2);
        assert.deepEqual(result.skipped, []);
        const doc = f.docs.get(second.tab);
        assert.equal(doc.local.get("token"), "SECRET-LOCAL");
        assert.equal(doc.session.get("sid"), "SECRET-SESSION");
        const setCookies = f.calls.find(
          (item) => item.method === "Storage.setCookies",
        );
        assert.ok(setCookies);
        assert.equal(setCookies.params.cookies[0].value, "SECRET-COOKIE");
        assert.equal(setCookies.params.browserContextId, contextId);

        const audit = await readFile(
          join(dir, "host", "audit", "audit.jsonl"),
          "utf8",
        );
        assert.match(audit, /"action":"storageState\.import"/);
        for (const secret of SECRETS) assert.ok(!audit.includes(secret));
      },
    );
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

test("merge keeps existing keys while the default replaces them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "balanced", EGO_STORAGE_STATE: undefined },
      async () => {
        const f = fixture(join(dir, "host"));
        const first = await createSpace(f, "one", {
          origin: "http://a.test",
          local: [["token", "SECRET-LOCAL"]],
        });
        const { bundleId } = await f.call("storageStateExport", first.id, [{}]);

        const merged = await createSpace(f, "merged", {
          origin: "http://a.test",
          local: [["keep", "old"]],
        });
        await f.call("storageStateImport", merged.id, [
          bundleId,
          { merge: true },
        ]);
        const mergedDoc = f.docs.get(merged.tab);
        assert.equal(mergedDoc.local.get("keep"), "old");
        assert.equal(mergedDoc.local.get("token"), "SECRET-LOCAL");

        const replaced = await createSpace(f, "replaced", {
          origin: "http://a.test",
          local: [["keep", "old"]],
        });
        await f.call("storageStateImport", replaced.id, [bundleId]);
        const replacedDoc = f.docs.get(replaced.tab);
        assert.equal(replacedDoc.local.get("keep"), undefined);
        assert.equal(replacedDoc.local.get("token"), "SECRET-LOCAL");
      },
    );
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

test("origin-filtered import skips origins without a tab and rejects traversal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "balanced", EGO_STORAGE_STATE: undefined },
      async () => {
        const f = fixture(join(dir, "host"));
        const first = await createSpace(f, "one", {
          origin: "http://a.test",
          local: [["token", "SECRET-LOCAL"]],
        });
        const { bundleId } = await f.call("storageStateExport", first.id, [{}]);
        const other = await createSpace(f, "other");
        const result = await f.call("storageStateImport", other.id, [
          bundleId,
          { origins: ["http://a.test"] },
        ]);
        assert.deepEqual(result.skipped, ["http://a.test"]);

        for (const bad of ["../evil", "a/b", "", "x".repeat(65)]) {
          await assert.rejects(f.call("storageStateImport", other.id, [bad]), {
            error_code: "EGO_INVALID_ARGUMENT",
          });
        }
      },
    );
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

test("strict policy denies and the rollback flag disables storage state", async () => {
  const strictDir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "strict", EGO_STORAGE_STATE: undefined },
      async () => {
        const f = fixture(join(strictDir, "host"));
        const space = await createSpace(f, "one");
        await assert.rejects(f.call("storageStateExport", space.id, [{}]), {
          error_code: "EGO_POLICY_DENIED",
        });
        await assert.rejects(f.call("storageStateImport", space.id, ["x"]), {
          error_code: "EGO_POLICY_DENIED",
        });
      },
    );
  } finally {
    await rm(strictDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }

  const offDir = await mkdtemp(join(tmpdir(), "storage-rpc-"));
  try {
    await withEnv(
      { EGO_BROWSER_SECURITY: "balanced", EGO_STORAGE_STATE: "0" },
      async () => {
        const f = fixture(join(offDir, "host"));
        const space = await createSpace(f, "one");
        await assert.rejects(f.call("storageStateExport", space.id, [{}]), {
          error_code: "EGO_UNSUPPORTED",
        });
        await assert.rejects(f.call("storageStateImport", space.id, ["x"]), {
          error_code: "EGO_UNSUPPORTED",
        });
      },
    );
  } finally {
    await rm(offDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

test("cookie RPC denials precede cookie reads and persistence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cookie-rpc-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const disabled = { EGO_BROWSER_SECURITY: "strict", EGO_COOKIE_BUNDLE: "0" };
  await withEnv(disabled, async () => {
    const f = fixture(dir, cookieList);
    const payload = { bundleId: "blocked", cookies: cookieList };
    for (const host of [f, fixture("")])
      await assert.rejects(host.call("cookieBundleImport", null, [payload]), {
        error_code: "EGO_POLICY_DENIED",
        message: "cookie bundles are disabled",
      });
    await assert.rejects(
      f.call("createTaskSpace", null, ["s", { isolation: "shared" }]),
      {
        error_code: "EGO_POLICY_DENIED",
      },
    );
    await assert.rejects(f.call("cookieBundleExport"), {
      error_code: "EGO_TASK_SPACE_NOT_SELECTED",
      message: "Task space not selected",
    });
    const space = await createSpace(f, "one");
    await assert.rejects(
      f.call("cookieBundleExport", space.id, [{ spaceId: -1 }]),
      {
        error_code: "EGO_TASK_SPACE_NOT_FOUND",
        message: "Task space not found: -1",
      },
    );
    assert.equal(
      f.calls.some(({ method }) => method.startsWith("Storage.")),
      false,
    );
    for (const name of [".key", "cookies"])
      await assert.rejects(stat(join(dir, name)), { code: "ENOENT" });
  });
  await withEnv({ EGO_COOKIE_BUNDLE: undefined }, async () => {
    const f = fixture("");
    for (const method of ["cookieBundleImport", "cookieBundleExport"])
      await assert.rejects(f.call(method), {
        error_code: "EGO_COOKIE_INJECT_FAILED",
        message: "cookie bundles are unavailable",
      });
    assert.deepEqual(await f.call("cookieBundleDelete"), { deleted: true });
    assert.deepEqual(f.calls, []);
  });
});

test("cookie RPCs preserve bundle bytes on rejection, scope and redacted audit order", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cookie-rpc-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const env = {
    EGO_BROWSER_SECURITY: "balanced",
    EGO_COOKIE_BUNDLE: undefined,
    EGO_STORAGE_STATE: undefined,
  };
  await withEnv(env, async () => {
    const f = fixture(dir, cookieList, false);
    const payload = {
      cookies: [...cookieList, null],
      domains: ["a.test"],
      bundleId: "one",
      origin: "https://a.test",
      account: "member",
    };
    const result = await f.call("cookieBundleImport", null, [payload]);
    assert.equal(
      JSON.stringify(result),
      '{"bundleId":"one","count":1,"dropped":2,"accountHash":"e0be3b39b9b51754a4037021c6fa0ccbe33ce1d940ef7ef71aabea2cc5b19b95"}',
    );
    const file = join(dir, "cookies", "one.bin");
    const original = await readFile(file);
    assert.ok(!original.includes(SECRETS[2]));
    for (const method of ["cookieBundleImport", "cookieBundleDelete"]) {
      const id = "../one";
      const arg =
        method === "cookieBundleImport" ? { ...payload, bundleId: id } : id;
      await assert.rejects(f.call(method, null, [arg]), {
        error_code: "EGO_INVALID_ARGUMENT",
        message: "invalid bundle id",
      });
    }
    assert.deepEqual(await readFile(file), original);
    const isolated = await f.call("createTaskSpace", null, [
      "one",
      { cookieBundleId: "one" },
    ]);
    const shared = await f.call("createTaskSpace", null, [
      "two",
      { isolation: "shared" },
    ]);
    for (const [bundleId, opts] of [
      ["isolated", {}],
      ["shared", { spaceId: shared.id }],
    ]) {
      const reply = await f.call("cookieBundleExport", isolated.id, [
        { bundleId, ...opts },
      ]);
      assert.equal(
        JSON.stringify(reply),
        JSON.stringify({ bundleId, count: 2, dropped: 0 }),
      );
      const raw = await readFile(join(dir, "cookies", bundleId + ".bin"));
      assert.ok(!raw.includes(SECRETS[2]));
    }
    await f.call("completeTaskSpace", shared.id, [{ skipAuthSave: true }]);
    await assert.rejects(f.call("storageStateExport", shared.id), {
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    });
    const scope = { browserContextId: isolated.browserContextId };
    assert.deepEqual(
      f.calls.filter(({ method }) => method.startsWith("Storage.")),
      [
        {
          method: "Storage.setCookies",
          params: { cookies: [cookieList[0]], ...scope },
        },
        { method: "Storage.getCookies", params: scope },
        { method: "Storage.getCookies", params: {} },
      ],
    );
    for (let i = 0; i < 2; i++)
      assert.equal(
        JSON.stringify(await f.call("cookieBundleDelete", null, ["one"])),
        '{"deleted":true}',
      );
    await assert.rejects(stat(file), { code: "ENOENT" });
    const log = await readFile(join(dir, "audit", "audit.jsonl"), "utf8");
    assert.ok(!log.includes(SECRETS[2]));
    const rows = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      rows.map((row) => row.action),
      ["policy.init", "cookie.inject"],
    );
    assert.deepEqual(rows[1].result, { ok: true, bundleId: "one" });
  });
});
