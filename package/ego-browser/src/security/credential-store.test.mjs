import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getCredentialSource,
  listCredentialNames,
  resolveCredential,
  setCredential,
} from "../../dist/src/security/credential-store.js";

async function sandbox(fn) {
  const root = await mkdtemp(join(tmpdir(), "ego-cred-"));
  try {
    const emptyBin = join(root, "emptybin");
    await writeFile(join(root, "x"), "");
    const opts = (extraEnv = {}) => ({
      stateDir: join(root, "state"),
      secretToolBin: null,
      env: { PATH: emptyBin, ...extraEnv },
    });
    await fn({ root, opts });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function fakeSecretTool(root, body) {
  const p = join(root, "secret-tool");
  await writeFile(p, `#!/bin/sh\n${body}\n`);
  await chmod(p, 0o755);
  return p;
}

test("env hit and miss", () =>
  sandbox(async ({ opts }) => {
    const o = opts({ EGO_CRED_GITHUB_PASSWORD: "s3cret" });
    assert.equal(await resolveCredential("github", "password", o), "s3cret");
    assert.equal(await getCredentialSource("github", "password", o), "env");
    assert.equal(await resolveCredential("github", "token", o), null);
    assert.equal(await getCredentialSource("github", "token", o), null);
  }));

test("env name uppercases and maps symbols to underscore", () =>
  sandbox(async ({ opts }) => {
    const o = opts({ EGO_CRED_MY_SVC_V2_API_KEY: "k1" });
    assert.equal(await resolveCredential("my-svc.v2", "api_key", o), "k1");
    assert.equal(await resolveCredential("My-Svc.V2", "API-key", o), "k1");
  }));

test("empty env value is a miss", () =>
  sandbox(async ({ opts }) => {
    assert.equal(
      await resolveCredential("a", "b", opts({ EGO_CRED_A_B: "" })),
      null,
    );
  }));

test("secret-tool skipped when absent from PATH", () =>
  sandbox(async ({ root }) => {
    const o = { stateDir: join(root, "s"), env: { PATH: join(root, "nope") } };
    assert.equal(await resolveCredential("svc", "f", o), null);
    assert.equal(await getCredentialSource("svc", "f", o), null);
  }));

test("secret-tool found via PATH, args passed, trailing newline stripped", () =>
  sandbox(async ({ root, opts }) => {
    await fakeSecretTool(root, 'echo "$*" > "$0.args"; printf "tool-pass\\n"');
    const o = { ...opts(), secretToolBin: undefined, env: { PATH: root } };
    assert.equal(await resolveCredential("svc", "pw", o), "tool-pass");
    assert.equal(await getCredentialSource("svc", "pw", o), "secret-tool");
    assert.equal(
      (await readFile(join(root, "secret-tool.args"), "utf8")).trim(),
      "lookup service svc field pw",
    );
  }));

test("env wins over secret-tool; secret-tool wins over file", () =>
  sandbox(async ({ root, opts }) => {
    const bin = await fakeSecretTool(root, "printf from-tool");
    const key = randomBytes(32).toString("base64");
    const base = { ...opts({ EGO_CREDENTIAL_KEY: key }), secretToolBin: bin };
    await setCredential("svc", "pw", "from-file", base);
    assert.equal(await resolveCredential("svc", "pw", base), "from-tool");
    const withEnv = {
      ...base,
      env: { ...base.env, EGO_CRED_SVC_PW: "from-env" },
    };
    assert.equal(await resolveCredential("svc", "pw", withEnv), "from-env");
    assert.equal(
      await getCredentialSource("svc", "pw", { ...base, secretToolBin: null }),
      "file",
    );
  }));

test("secret-tool failure, empty output and timeout all return null", () =>
  sandbox(async ({ root, opts }) => {
    const fail = await fakeSecretTool(root, "exit 1");
    assert.equal(
      await resolveCredential("a", "b", { ...opts(), secretToolBin: fail }),
      null,
    );
    const empty = await fakeSecretTool(root, 'printf "\\n"');
    assert.equal(
      await resolveCredential("a", "b", { ...opts(), secretToolBin: empty }),
      null,
    );
    const slow = await fakeSecretTool(root, "exec sleep 5");
    const t0 = Date.now();
    const r = await resolveCredential("a", "b", {
      ...opts(),
      secretToolBin: slow,
      secretToolTimeoutMs: 150,
    });
    assert.equal(r, null);
    assert.ok(Date.now() - t0 < 3000);
  }));

test("file roundtrip with auto-generated key file", () =>
  sandbox(async ({ opts }) => {
    const o = opts();
    await setCredential("github", "password", "p@ss wörd ✓", o);
    assert.equal(
      await resolveCredential("github", "password", o),
      "p@ss wörd ✓",
    );
    assert.equal(await getCredentialSource("github", "password", o), "file");
    await setCredential("github", "password", "replaced", o);
    await setCredential("other", "token", "t", o);
    assert.equal(await resolveCredential("github", "password", o), "replaced");
    assert.equal(await resolveCredential("other", "token", o), "t");
  }));

test("file roundtrip with EGO_CREDENTIAL_KEY and no key file written", () =>
  sandbox(async ({ opts }) => {
    const o = opts({ EGO_CREDENTIAL_KEY: randomBytes(32).toString("base64") });
    await setCredential("svc", "f", "v1", o);
    assert.equal(await resolveCredential("svc", "f", o), "v1");
    assert.deepEqual((await readdir(o.stateDir)).sort(), ["credentials.enc"]);
  }));

test("wrong key returns null; plaintext never stored", () =>
  sandbox(async ({ opts }) => {
    const k1 = randomBytes(32).toString("base64");
    const k2 = randomBytes(32).toString("base64");
    await setCredential(
      "svc",
      "f",
      "TOPSECRET-VALUE",
      opts({ EGO_CREDENTIAL_KEY: k1 }),
    );
    const o2 = opts({ EGO_CREDENTIAL_KEY: k2 });
    assert.equal(await resolveCredential("svc", "f", o2), null);
    assert.equal(
      await resolveCredential("svc", "f", opts({ EGO_CREDENTIAL_KEY: "bad" })),
      null,
    );
    assert.equal(await resolveCredential("svc", "f", opts()), null); // no key at all
    const raw = await readFile(join(o2.stateDir, "credentials.enc"), "utf8");
    assert.ok(!raw.includes("TOPSECRET-VALUE"));
  }));

test("corrupt, truncated and tampered files return null; set refuses to clobber", () =>
  sandbox(async ({ opts }) => {
    const o = opts();
    await setCredential("svc", "f", "v", o);
    const file = join(o.stateDir, "credentials.enc");
    const good = await readFile(file, "utf8");

    await writeFile(file, good.slice(0, 20));
    assert.equal(await resolveCredential("svc", "f", o), null);
    assert.deepEqual(await listCredentialNames(o), []);
    await assert.rejects(setCredential("x", "y", "z", o), /corrupt/);
    assert.equal(await readFile(file, "utf8"), good.slice(0, 20));

    const j = JSON.parse(good);
    const data = Buffer.from(j.entries["svc.f"].data, "base64");
    data[0] ^= 1;
    j.entries["svc.f"].data = data.toString("base64");
    await writeFile(file, JSON.stringify(j));
    assert.equal(await resolveCredential("svc", "f", o), null);

    await writeFile(file, JSON.stringify({ version: 2, entries: {} }));
    assert.equal(await resolveCredential("svc", "f", o), null);
  }));

test("entry ciphertext is bound to its name (swap fails)", () =>
  sandbox(async ({ opts }) => {
    const o = opts();
    await setCredential("a", "one", "v-one", o);
    await setCredential("a", "two", "v-two", o);
    const file = join(o.stateDir, "credentials.enc");
    const j = JSON.parse(await readFile(file, "utf8"));
    j.entries["a.two"] = j.entries["a.one"];
    await writeFile(file, JSON.stringify(j));
    assert.equal(await resolveCredential("a", "two", o), null);
    assert.equal(await resolveCredential("a", "one", o), "v-one");
  }));

test("missing entry and missing file return null", () =>
  sandbox(async ({ opts }) => {
    const o = opts();
    assert.equal(await resolveCredential("svc", "f", o), null);
    await setCredential("svc", "f", "v", o);
    assert.equal(await resolveCredential("svc", "other", o), null);
    assert.equal(await resolveCredential("nosvc", "f", o), null);
  }));

test("invalid service/field/value throw TypeError without leaking value", () =>
  sandbox(async ({ opts }) => {
    const o = opts();
    const bad = ["", "a b", "a/b", "../x", "a".repeat(65), "é", null, 5];
    for (const b of bad) {
      await assert.rejects(setCredential(b, "f", "v", o), TypeError);
      await assert.rejects(setCredential("s", b, "v", o), TypeError);
      await assert.rejects(resolveCredential(b, "f", o), TypeError);
      await assert.rejects(getCredentialSource("s", b, o), TypeError);
    }
    await assert.rejects(setCredential("s", "a.b", "v", o), TypeError); // dot in field
    const secret = "X".repeat(8193);
    await assert.rejects(setCredential("s", "f", secret, o), (e) => {
      assert.ok(e instanceof TypeError);
      assert.ok(!e.message.includes("XXXX"));
      return true;
    });
    await assert.rejects(setCredential("s", "f", "", o), TypeError);
    await assert.rejects(setCredential("s", "f", 42, o), TypeError);
    await setCredential("s".repeat(64), "f".repeat(64), "X".repeat(8192), o); // limits ok
    assert.equal(
      (await resolveCredential("s".repeat(64), "f".repeat(64), o)).length,
      8192,
    );
  }));

test("listCredentialNames returns names only, never values or env/secret-tool", () =>
  sandbox(async ({ opts }) => {
    const o = opts({ EGO_CRED_ENVONLY_X: "env-secret" });
    await setCredential("b.svc", "pw", "VAL-1", o);
    await setCredential("a", "token", "VAL-2", o);
    const names = await listCredentialNames(o);
    assert.deepEqual(names, [
      { service: "a", field: "token" },
      { service: "b.svc", field: "pw" },
    ]);
    const dump = JSON.stringify(names);
    assert.ok(!dump.includes("VAL-") && !dump.includes("env-secret"));
    for (const n of names)
      assert.deepEqual(Object.keys(n).sort(), ["field", "service"]);
    // works without any key available
    assert.equal(
      (await listCredentialNames({ ...o, env: { PATH: "" } })).length,
      2,
    );
    assert.deepEqual(
      await listCredentialNames({ ...o, stateDir: join(o.stateDir, "none") }),
      [],
    );
  }));

test("files are 0600, directory 0700, no temp files left", () =>
  sandbox(async ({ opts }) => {
    const o = opts();
    await setCredential("svc", "f", "v", o);
    await setCredential("svc", "g", "v", o);
    assert.equal((await stat(o.stateDir)).mode & 0o777, 0o700);
    assert.equal(
      (await stat(join(o.stateDir, "credentials.enc"))).mode & 0o777,
      0o600,
    );
    assert.equal(
      (await stat(join(o.stateDir, ".credkey"))).mode & 0o777,
      0o600,
    );
    assert.deepEqual((await readdir(o.stateDir)).sort(), [
      ".credkey",
      "credentials.enc",
    ]);
    const key = Buffer.from(
      await readFile(join(o.stateDir, ".credkey"), "utf8"),
      "base64",
    );
    assert.equal(key.length, 32);
  }));

test("invalid EGO_CREDENTIAL_KEY makes set fail without writing", () =>
  sandbox(async ({ opts }) => {
    const o = opts({ EGO_CREDENTIAL_KEY: "short" });
    await assert.rejects(setCredential("svc", "f", "VALUE-123", o), (e) => {
      assert.ok(!e.message.includes("VALUE-123"));
      return true;
    });
    assert.deepEqual(await readdir(o.stateDir), []);
  }));
