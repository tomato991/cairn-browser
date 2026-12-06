import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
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
  clearCredentialKeyCache,
  credentialEnvName,
  defaultCredentialDir,
  getCredentialSource,
  listCredentialNames,
  resolveCredential,
  setCredential,
} from "../../dist/src/security/credential-store.js";

async function sandbox(fn) {
  const root = await mkdtemp(join(tmpdir(), "ego-cred-"));
  clearCredentialKeyCache();
  try {
    const emptyBin = join(root, "emptybin");
    await writeFile(join(root, "x"), "");
    const opts = (extraEnv = {}) => ({
      stateDir: join(root, "state"),
      secretToolBin: null,
      securityBin: null,
      env: { PATH: emptyBin, ...extraEnv },
    });
    await fn({ root, opts });
  } finally {
    clearCredentialKeyCache();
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

test("CAIRN_* overrides EGO_* for DIR, KEY, CRED_*, and KEYCHAIN", () =>
  sandbox(async ({ root, opts }) => {
    const cairnDir = join(root, "cairn-dir");
    const egoDir = join(root, "ego-dir");
    assert.equal(
      defaultCredentialDir({
        CAIRN_CREDENTIAL_DIR: cairnDir,
        EGO_CREDENTIAL_DIR: egoDir,
      }),
      cairnDir,
    );
    assert.equal(defaultCredentialDir({ EGO_CREDENTIAL_DIR: egoDir }), egoDir);

    // credentialEnvName keeps EGO_CRED_... for backward compatibility.
    assert.equal(credentialEnvName("github", "token"), "EGO_CRED_GITHUB_TOKEN");

    const credEnv = opts({
      CAIRN_CRED_GITHUB_TOKEN: "from-cairn",
      EGO_CRED_GITHUB_TOKEN: "from-ego",
    });
    assert.equal(
      await resolveCredential("github", "token", credEnv),
      "from-cairn",
    );
    assert.equal(
      await resolveCredential(
        "github",
        "token",
        opts({ EGO_CRED_GITHUB_TOKEN: "from-ego" }),
      ),
      "from-ego",
    );

    // CAIRN_CREDENTIAL_KEY overrides EGO_CREDENTIAL_KEY.
    const kCairn = randomBytes(32).toString("base64");
    const kEgo = randomBytes(32).toString("base64");
    const keyOpts = {
      secretToolBin: null,
      securityBin: null,
      env: {
        PATH: join(root, "emptybin"),
        CAIRN_CREDENTIAL_DIR: cairnDir,
        EGO_CREDENTIAL_DIR: egoDir,
        CAIRN_CREDENTIAL_KEY: kCairn,
        EGO_CREDENTIAL_KEY: kEgo,
      },
    };
    await setCredential("svc", "k", "v-cairn", keyOpts);
    assert.equal(await resolveCredential("svc", "k", keyOpts), "v-cairn");
    assert.equal(
      await resolveCredential("svc", "k", {
        ...keyOpts,
        stateDir: cairnDir,
        env: { CAIRN_CREDENTIAL_KEY: kCairn },
      }),
      "v-cairn",
    );
    assert.equal(
      await resolveCredential("svc", "k", {
        ...keyOpts,
        stateDir: cairnDir,
        env: { EGO_CREDENTIAL_KEY: kEgo },
      }),
      null,
    );

    // Invalid CAIRN_CREDENTIAL_KEY does not fall back to EGO_CREDENTIAL_KEY.
    assert.equal(
      await resolveCredential("svc", "k", {
        ...keyOpts,
        env: { ...keyOpts.env, CAIRN_CREDENTIAL_KEY: "bad" },
      }),
      null,
    );
    await assert.rejects(
      setCredential("svc", "k", "v2", {
        ...keyOpts,
        env: { ...keyOpts.env, CAIRN_CREDENTIAL_KEY: "bad" },
      }),
      /CAIRN_CREDENTIAL_KEY/,
    );

    // Explicit empty CAIRN_CREDENTIAL_KEY overrides EGO_CREDENTIAL_KEY cleanly without throwing.
    const emptyKeyDir = join(root, "empty-key-dir");
    const emptyOverride = opts({
      CAIRN_CREDENTIAL_KEY: "",
      EGO_CREDENTIAL_KEY: kEgo,
    });
    await setCredential("svc", "k", "via-keyfile", {
      ...emptyOverride,
      stateDir: emptyKeyDir,
    });
    assert.deepEqual((await readdir(emptyKeyDir)).sort(), [
      ".credkey",
      "credentials.enc",
    ]);

    // CAIRN_CREDENTIAL_KEYCHAIN overrides EGO_CREDENTIAL_KEYCHAIN.
    const kcDir = join(root, "kc-dir");
    await setCredential("svc", "k", "v-off", {
      stateDir: kcDir,
      secretToolBin: null,
      securityBin: null,
      env: {
        PATH: join(root, "emptybin"),
        CAIRN_CREDENTIAL_KEYCHAIN: "off",
        EGO_CREDENTIAL_KEYCHAIN: "require",
      },
    });
    assert.equal(
      await resolveCredential("svc", "k", {
        stateDir: kcDir,
        secretToolBin: null,
        securityBin: null,
        env: {
          PATH: join(root, "emptybin"),
          CAIRN_CREDENTIAL_KEYCHAIN: "off",
          EGO_CREDENTIAL_KEYCHAIN: "require",
        },
      }),
      "v-off",
    );
  }));

test("invalid opts.keychain throws TypeError; invalid env keychain fails closed", () =>
  sandbox(async ({ opts }) => {
    for (const bad of ["bogus", "", 123, null]) {
      await assert.rejects(
        resolveCredential("svc", "f", { ...opts(), keychain: bad }),
        TypeError,
      );
      await assert.rejects(
        getCredentialSource("svc", "f", { ...opts(), keychain: bad }),
        TypeError,
      );
      await assert.rejects(
        setCredential("svc", "f", "v", { ...opts(), keychain: bad }),
        TypeError,
      );
    }

    const o = opts();
    await setCredential("svc", "f", "val", o);
    const badEnv = opts({ CAIRN_CREDENTIAL_KEYCHAIN: "bogus" });
    assert.equal(await resolveCredential("svc", "f", badEnv), null);
    assert.equal(await getCredentialSource("svc", "f", badEnv), null);
    await assert.rejects(
      setCredential("svc", "f", "val2", badEnv),
      /keychain mode/,
    );
    const badEgoEnv = opts({ EGO_CREDENTIAL_KEYCHAIN: "invalid-mode" });
    assert.equal(await resolveCredential("svc", "f", badEgoEnv), null);
    await assert.rejects(
      setCredential("svc", "f", "val2", badEgoEnv),
      /keychain mode/,
    );
  }));

test("once-cached master key forks keychain once until clearCredentialKeyCache()", () =>
  sandbox(async ({ root, opts }) => {
    const key = randomBytes(32).toString("base64");
    const countFile = join(root, "count.txt");
    const stdinFile = join(root, "stdin.txt");
    const argvFile = join(root, "argv.txt");
    await writeFile(countFile, "");
    const bin = await fakeSecretTool(
      root,
      `if [ "$1" = "store" ]; then
        printf '%s\\n' "$*" > "${argvFile}"
        cat > "${stdinFile}"
        exit 0
      fi
      if [ "$1" = "lookup" ] && [ "$3" = "cairn-master" ]; then
        printf 'x\\n' >> "${countFile}"
        printf '%s\\n' "${key}"
        exit 0
      fi
      exit 1`,
    );

    // Seed encrypted file using the same master key.
    await setCredential("svc", "f", "secret-val", {
      ...opts({ CAIRN_CREDENTIAL_KEY: key }),
    });
    clearCredentialKeyCache();

    const o = {
      stateDir: join(root, "state"),
      platform: "linux",
      secretToolBin: bin,
      securityBin: null,
      env: {
        PATH: join(root, "emptybin"),
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake",
      },
    };
    for (let i = 0; i < 6; i++) {
      assert.equal(await resolveCredential("svc", "f", o), "secret-val");
    }
    const forksBeforeClear = (await readFile(countFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean).length;
    assert.equal(forksBeforeClear, 1);

    // Subsequent setCredential also hits the cached master key (0 extra forks).
    await setCredential("svc", "g", "secret-val-2", o);
    assert.equal(await resolveCredential("svc", "g", o), "secret-val-2");
    const forksAfterSet = (await readFile(countFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean).length;
    assert.equal(forksAfterSet, 1);

    clearCredentialKeyCache();
    assert.equal(await resolveCredential("svc", "f", o), "secret-val");
    const forksAfterClear = (await readFile(countFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean).length;
    assert.equal(forksAfterClear, 2);

    // Also verify secret-tool store passes master key over stdin, never argv.
    const freshDir = join(root, "fresh-state");
    const storeOpts = {
      ...o,
      stateDir: freshDir,
      secretToolBin: await fakeSecretTool(
        root,
        `if [ "$1" = "store" ]; then
          printf '%s\\n' "$*" > "${argvFile}"
          IFS= read -r val
          printf '%s\\n' "$val" > "${stdinFile}"
          exit 0
        fi
        exit 1`,
      ),
    };
    clearCredentialKeyCache();
    await setCredential("svc", "h", "stored-via-kc", storeOpts);
    const storedB64 = (await readFile(stdinFile, "utf8")).trim();
    const storeArgv = await readFile(argvFile, "utf8");
    assert.equal(Buffer.from(storedB64, "base64").length, 32);
    assert.ok(!storeArgv.includes(storedB64));
    assert.match(
      storeArgv,
      /store --label=Cairn credential master key service cairn-master field credkey/,
    );
    assert.deepEqual(await readdir(freshDir), ["credentials.enc"]);
  }));

test("linux auto skips secret-tool master lookup when DBUS_SESSION_BUS_ADDRESS is unset", () =>
  sandbox(async ({ root }) => {
    const countFile = join(root, "dbus-skip.count");
    await writeFile(countFile, "");
    await fakeSecretTool(
      root,
      `if [ "$1" = "store" ] || [ "$3" = "cairn-master" ] || [ "$3" = "ego-lite-master" ]; then
        printf 'spawned\\n' >> "${countFile}"
        exit 0
      fi
      exit 1`,
    );
    const stateDir = join(root, "state");
    const o = {
      stateDir,
      platform: "linux",
      securityBin: null,
      keychain: "auto",
      env: { PATH: root }, // DBUS_SESSION_BUS_ADDRESS intentionally absent; secretToolBin is undefined
    };
    const t0 = performance.now();
    await setCredential("svc", "f", "v-no-dbus", o);
    assert.equal(await resolveCredential("svc", "f", o), "v-no-dbus");
    const elapsedMs = performance.now() - t0;
    assert.equal(await readFile(countFile, "utf8"), "");
    assert.ok(elapsedMs < 1000);
    assert.deepEqual((await readdir(stateDir)).sort(), [
      ".credkey",
      "credentials.enc",
    ]);
  }));

test("auto falls back to .credkey when mock keychain fails, empties, or times out", () =>
  sandbox(async ({ root, opts }) => {
    for (const [label, body] of [
      ["fail", "exit 1"],
      [
        "empty",
        'if [ "$1" = "lookup" ]; then printf "\\n"; exit 0; fi; exit 1',
      ],
      ["slow", "exec sleep 5"],
    ]) {
      clearCredentialKeyCache();
      const bin = await fakeSecretTool(root, body);
      const dir = join(root, `state-${label}`);
      const o = {
        ...opts({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake" }),
        stateDir: dir,
        platform: "linux",
        secretToolBin: bin,
        secretToolTimeoutMs: 100,
        keychain: "auto",
      };
      await setCredential("svc", "f", `val-${label}`, o);
      assert.equal(await resolveCredential("svc", "f", o), `val-${label}`);
      assert.deepEqual((await readdir(dir)).sort(), [
        ".credkey",
        "credentials.enc",
      ]);
    }
  }));

test("require fails closed without creating or reading .credkey", () =>
  sandbox(async ({ root, opts }) => {
    const failBin = await fakeSecretTool(root, "exit 1");
    const dir = join(root, "req-state");
    const reqOpts = {
      ...opts({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake" }),
      stateDir: dir,
      platform: "linux",
      secretToolBin: failBin,
      keychain: "require",
    };

    await assert.rejects(
      setCredential("svc", "f", "topsecret", reqOpts),
      /keychain/i,
    );
    assert.deepEqual(await readdir(dir), []);

    // Even if .credkey + credentials.enc exist from an earlier auto run, require fails closed.
    clearCredentialKeyCache();
    await setCredential("svc", "f", "auto-secret", {
      ...reqOpts,
      keychain: "auto",
    });
    assert.deepEqual((await readdir(dir)).sort(), [
      ".credkey",
      "credentials.enc",
    ]);
    clearCredentialKeyCache();
    assert.equal(await resolveCredential("svc", "f", reqOpts), null);
    assert.equal(await getCredentialSource("svc", "f", reqOpts), null);

    // Explicit CAIRN_CREDENTIAL_KEY still works under keychain: "require".
    const k = randomBytes(32).toString("base64");
    const withEnvKey = {
      ...reqOpts,
      env: { ...reqOpts.env, CAIRN_CREDENTIAL_KEY: k },
    };
    await setCredential("svc", "envk", "ok", withEnvKey);
    assert.equal(await resolveCredential("svc", "envk", withEnvKey), "ok");
  }));

test("macOS platform darwin uses securityBin lookup, ego-lite-master fallback, store, and caching", () =>
  sandbox(async ({ root, opts }) => {
    const storeFile = join(root, "macos-kc.txt");
    const countFile = join(root, "macos-kc.count");
    const argvFile = join(root, "macos-kc.argv");
    await writeFile(countFile, "");
    const secBin = join(root, "security");
    await writeFile(
      secBin,
      `#!/bin/sh
if [ "$1" = "-i" ]; then
  printf '%s\\n' "$*" > "${argvFile}"
  IFS= read -r line
  printf '%s\\n' "\${line##*-w }" > "${storeFile}"
  exit 0
fi
if [ "$1" = "find-generic-password" ]; then
  printf 'lookup\\n' >> "${countFile}"
  if [ "$3" = "cairn-master" ] && [ -s "${storeFile}" ]; then
    IFS= read -r val < "${storeFile}"
    printf '%s\\n' "$val"
    exit 0
  fi
  if [ "$3" = "ego-lite-master" ] && [ -s "${root}/legacy-kc.txt" ]; then
    IFS= read -r val < "${root}/legacy-kc.txt"
    printf '%s\\n' "$val"
    exit 0
  fi
  exit 44
fi
exit 1
`,
    );
    await chmod(secBin, 0o755);

    const o = {
      ...opts(),
      platform: "darwin",
      securityBin: secBin,
      keychain: "auto",
    };
    await setCredential("github", "token", "mac-secret", o);
    assert.deepEqual(await readdir(o.stateDir), ["credentials.enc"]);
    assert.ok(!(await readFile(argvFile, "utf8")).includes("mac-secret"));
    const storedB64 = (await readFile(storeFile, "utf8")).trim();
    assert.equal(Buffer.from(storedB64, "base64").length, 32);
    assert.ok(!(await readFile(argvFile, "utf8")).includes(storedB64));

    // Initial cold setCredential checks cairn-master + ego-lite-master (2 lookups),
    // then caches the stored key so subsequent reads perform 0 additional lookups.
    assert.equal(await resolveCredential("github", "token", o), "mac-secret");
    assert.equal(await resolveCredential("github", "token", o), "mac-secret");
    assert.equal(await readFile(countFile, "utf8"), "lookup\nlookup\n");

    // Clear cache -> exactly 1 lookup fork across repeated resolveCredential calls.
    clearCredentialKeyCache();
    await writeFile(countFile, "");
    for (let i = 0; i < 4; i++) {
      assert.equal(await resolveCredential("github", "token", o), "mac-secret");
    }
    assert.equal(await readFile(countFile, "utf8"), "lookup\n");

    // Legacy ego-lite-master fallback works when cairn-master is absent.
    clearCredentialKeyCache();
    const legacyKey = randomBytes(32);
    await rm(storeFile, { force: true });
    await writeFile(join(root, "legacy-kc.txt"), legacyKey.toString("base64"));
    const legacyDir = join(root, "legacy-dir");
    await setCredential("svc", "old", "from-ego-kc", {
      ...opts({ CAIRN_CREDENTIAL_KEY: legacyKey.toString("base64") }),
      stateDir: legacyDir,
    });
    clearCredentialKeyCache();
    assert.equal(
      await resolveCredential("svc", "old", { ...o, stateDir: legacyDir }),
      "from-ego-kc",
    );
  }));

test("legacy v1 AES-256-GCM ciphertext decrypt compatibility", () =>
  sandbox(async ({ opts }) => {
    const key = randomBytes(32);
    const o = opts({ CAIRN_CREDENTIAL_KEY: key.toString("base64") });
    await setCredential("legacy", "seed", "init", o);

    // Manually encrypt a v1 entry with AAD = "legacy.tok".
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("legacy.tok", "utf8"));
    const enc = Buffer.concat([
      cipher.update("v1-token", "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();

    const file = join(o.stateDir, "credentials.enc");
    const store = JSON.parse(await readFile(file, "utf8"));
    store.entries["legacy.tok"] = {
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      data: enc.toString("base64"),
    };
    await writeFile(file, JSON.stringify(store));
    assert.equal(await resolveCredential("legacy", "tok", o), "v1-token");

    // Verify setCredential produces identical v1 format decryptable by standard AES-256-GCM.
    const written = JSON.parse(await readFile(file, "utf8"));
    assert.equal(written.version, 1);
    const e = written.entries["legacy.seed"];
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(e.iv, "base64"));
    d.setAAD(Buffer.from("legacy.seed", "utf8"));
    d.setAuthTag(Buffer.from(e.tag, "base64"));
    const plain = Buffer.concat([
      d.update(Buffer.from(e.data, "base64")),
      d.final(),
    ]).toString("utf8");
    assert.equal(plain, "init");
  }));

test("warm cached keychain lookup incurs zero forks and minimal key-cache overhead", () =>
  sandbox(async ({ root, opts }) => {
    const key = randomBytes(32).toString("base64");
    const countFile = join(root, "warm.count");
    await writeFile(countFile, "");
    const secBin = join(root, "security");
    await writeFile(
      secBin,
      `#!/bin/sh
if [ "$1" = "find-generic-password" ] && [ "$3" = "cairn-master" ]; then
  printf 'x\\n' >> "${countFile}"
  printf '%s\\n' "${key}"
  exit 0
fi
exit 1`,
    );
    await chmod(secBin, 0o755);
    await setCredential(
      "svc",
      "warm",
      "v-warm",
      opts({ CAIRN_CREDENTIAL_KEY: key }),
    );
    clearCredentialKeyCache();

    const kcOpts = {
      stateDir: join(root, "state"),
      platform: "darwin",
      secretToolBin: null,
      securityBin: secBin,
      env: { PATH: join(root, "emptybin") },
    };
    // Prime cache once.
    assert.equal(await resolveCredential("svc", "warm", kcOpts), "v-warm");
    assert.equal(await readFile(countFile, "utf8"), "x\n");

    const envOpts = opts({ CAIRN_CREDENTIAL_KEY: key });
    // Warm up both paths before interleaved timing to eliminate JIT/cold-cache bias.
    assert.equal(await resolveCredential("svc", "warm", envOpts), "v-warm");
    for (let i = 0; i < 20; i++) {
      await resolveCredential("svc", "warm", kcOpts);
      await resolveCredential("svc", "warm", envOpts);
    }

    const iterations = 100;
    const deltas = [];
    for (let i = 0; i < iterations; i++) {
      const a0 = performance.now();
      assert.equal(await resolveCredential("svc", "warm", kcOpts), "v-warm");
      const kcMs = performance.now() - a0;
      const b0 = performance.now();
      assert.equal(await resolveCredential("svc", "warm", envOpts), "v-warm");
      const envMs = performance.now() - b0;
      deltas.push(kcMs - envMs);
    }
    deltas.sort((a, b) => a - b);
    const medianDeltaMs = deltas[Math.floor(deltas.length / 2)];

    assert.equal(await readFile(countFile, "utf8"), "x\n");
    // Interleaved median stays immune to parallel-suite OS scheduler spikes
    // while still catching any accidental per-call subprocess fork (>= 1.5 ms).
    assert.ok(
      medianDeltaMs < 0.5,
      `expected < 0.5ms median cache overhead, got ${medianDeltaMs.toFixed(4)}ms`,
    );
  }));

test("keychain off skips secret-tool and uses .credkey", () =>
  sandbox(async ({ root, opts }) => {
    const countFile = join(root, "off.count");
    await writeFile(countFile, "");
    const bin = await fakeSecretTool(
      root,
      `printf 'called\\n' >> "${countFile}"
      printf 'from-tool\\n'`,
    );
    const o = {
      ...opts({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake" }),
      secretToolBin: bin,
      keychain: "off",
    };
    await setCredential("svc", "pw", "from-file", o);
    assert.equal(await resolveCredential("svc", "pw", o), "from-file");
    assert.equal(await getCredentialSource("svc", "pw", o), "file");
    assert.equal(await readFile(countFile, "utf8"), "");
  }));

test("transient null master-key lookup recovers on retry without clearCredentialKeyCache()", () =>
  sandbox(async ({ root, opts }) => {
    const key = randomBytes(32).toString("base64");
    const unlockedFile = join(root, "unlocked");
    const countFile = join(root, "transient.count");
    await writeFile(countFile, "");
    const bin = await fakeSecretTool(
      root,
      `if [ "$1" = "lookup" ] && [ "$3" = "cairn-master" ]; then
        printf 'x\\n' >> "${countFile}"
        if [ -f "${unlockedFile}" ]; then
          printf '%s\\n' "${key}"
          exit 0
        fi
        exit 1
      fi
      exit 1`,
    );

    await setCredential(
      "svc",
      "t",
      "recovered-val",
      opts({ CAIRN_CREDENTIAL_KEY: key }),
    );
    clearCredentialKeyCache();

    const o = {
      stateDir: join(root, "state"),
      platform: "linux",
      secretToolBin: bin,
      securityBin: null,
      keychain: "require",
      env: {
        PATH: join(root, "emptybin"),
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake",
      },
    };

    // Concurrent in-flight calls while locked share 1 lookup and fail closed with null.
    const [r1, r2] = await Promise.all([
      resolveCredential("svc", "t", o),
      resolveCredential("svc", "t", o),
    ]);
    assert.equal(r1, null);
    assert.equal(r2, null);
    assert.equal(await readFile(countFile, "utf8"), "x\n");

    // Once keychain unlocks, next call recovers cleanly without clearCredentialKeyCache().
    await writeFile(unlockedFile, "1");
    assert.equal(await resolveCredential("svc", "t", o), "recovered-val");
    assert.equal(await readFile(countFile, "utf8"), "x\nx\n");
    // Now that a valid Buffer key is cached, subsequent calls incur 0 forks.
    assert.equal(await resolveCredential("svc", "t", o), "recovered-val");
    assert.equal(await readFile(countFile, "utf8"), "x\nx\n");
  }));

test("switching DBUS_SESSION_BUS_ADDRESS uses distinct master-key cache entries", () =>
  sandbox(async ({ root, opts }) => {
    const key = randomBytes(32).toString("base64");
    const countFile = join(root, "dbus-hash.count");
    await writeFile(countFile, "");
    const bin = await fakeSecretTool(
      root,
      `if [ "$1" = "lookup" ] && [ "$3" = "cairn-master" ]; then
        printf 'x\\n' >> "${countFile}"
        printf '%s\\n' "${key}"
        exit 0
      fi
      exit 1`,
    );

    await setCredential(
      "svc",
      "d",
      "dbus-val",
      opts({ CAIRN_CREDENTIAL_KEY: key }),
    );
    clearCredentialKeyCache();

    const base = {
      stateDir: join(root, "state"),
      platform: "linux",
      secretToolBin: bin,
      securityBin: null,
      keychain: "require",
    };
    const sess1 = {
      ...base,
      env: {
        PATH: join(root, "emptybin"),
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus-1",
      },
    };
    const sess2 = {
      ...base,
      env: {
        PATH: join(root, "emptybin"),
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus-2",
      },
    };

    assert.equal(await resolveCredential("svc", "d", sess1), "dbus-val");
    assert.equal(await resolveCredential("svc", "d", sess1), "dbus-val");
    assert.equal(await readFile(countFile, "utf8"), "x\n");

    assert.equal(await resolveCredential("svc", "d", sess2), "dbus-val");
    assert.equal(await readFile(countFile, "utf8"), "x\nx\n");
  }));
