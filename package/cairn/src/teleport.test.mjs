import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  StorageStateBundleStore,
  normalizeCookieBundle,
} from "../dist/src/linux/cookies.js";
import {
  canonicalTeleportOrigins,
  filterCookiesForOrigins,
  parseTeleportArgs,
  runTeleportCli,
  teleportExport,
} from "../dist/src/teleport.js";

function createSink() {
  let buffer = "";
  return {
    write(chunk) {
      buffer += String(chunk);
    },
    read() {
      return buffer;
    },
  };
}

test("canonicalTeleportOrigins allows https and loopback http and rejects unsafe origins", () => {
  assert.deepEqual(
    canonicalTeleportOrigins([
      "https://APP.EXAMPLE:443",
      "http://localhost:3000",
      "http://127.0.0.1:8080",
      "http://[::1]:5173",
      "https://app.example",
    ]),
    [
      "https://app.example",
      "http://localhost:3000",
      "http://127.0.0.1:8080",
      "http://[::1]:5173",
    ],
  );

  const invalidCases = [
    [],
    ["http://app.example"],
    ["http://remote.example:8080"],
    ["https://*.app.example"],
    ["https://app.example/path"],
    ["https://app.example?q=1"],
    ["https://user:pass@app.example"],
    ["javascript:alert(1)"],
    ["file:///etc/passwd"],
    ["data:text/html,hi"],
    ["chrome-extension://abcdef"],
    [""],
  ];
  for (const raw of invalidCases) {
    assert.throws(
      () => canonicalTeleportOrigins(raw),
      (err) => err?.error_code === "TELEPORT_INVALID_ORIGIN",
      `expected TELEPORT_INVALID_ORIGIN for ${JSON.stringify(raw)}`,
    );
  }
});

test("normalizeCookieBundle strictHostPrefix closes __Host- cross-origin gap while keeping default compat", () => {
  const now = 1000;
  const input = [
    { name: "__Host-evil", value: "bad", domain: "evil.test", path: "/x" },
    {
      name: "__Host-evil-url",
      value: "bad2",
      url: "https://evil.test/login",
      path: "/",
    },
    {
      name: "__Host-evil-origin",
      value: "bad3",
      origin: "https://evil.test",
      path: "/",
    },
    { name: "__Host-anon", value: "bad4", path: "/" },
    { name: "__Host-good", value: "ok1", domain: "app.example", path: "/sub" },
    {
      name: "__Host-good-origin",
      value: "ok2",
      origin: "https://app.example",
      path: "/sub",
    },
    { name: "hostless", value: "bad5", domain: "", path: "/" },
  ];

  const strict = normalizeCookieBundle(input, ["app.example"], now, {
    strictHostPrefix: true,
  });
  assert.equal(strict.dropped, 5);
  assert.deepEqual(
    strict.cookies.map((c) => [c.name, c.domain, c.path, c.secure]),
    [
      ["__Host-good", "", "/", true],
      ["__Host-good-origin", "", "/", true],
    ],
  );

  // Default mode keeps upstream cookies.test.mjs behavior.
  const compat = normalizeCookieBundle(
    [{ name: "__Host-sid", value: "1", domain: "evil.test", path: "/x" }],
    ["app.example"],
    now,
  );
  assert.equal(compat.dropped, 0);
  assert.equal(compat.cookies[0].domain, "");
});

test("filterCookiesForOrigins enforces strict host match and rejects __Host- cross-origin leaks", () => {
  const now = 1000;
  const cookies = [
    { name: "__Host-evil", value: "SECRET-EVIL", domain: "evil.example" },
    {
      name: "__Host-evil-origin",
      value: "SECRET-EVIL-2",
      origin: "https://evil.example",
    },
    {
      name: "__Host-evil-url",
      value: "SECRET-EVIL-3",
      url: "https://evil.example/app",
    },
    {
      name: "__Host-mixed",
      value: "SECRET-MIXED",
      domain: "app.example",
      origin: "https://evil.example",
    },
    { name: "__Host-anon", value: "SECRET-ANON", path: "/" },
    {
      name: "__Host-sub",
      value: "SECRET-SUB",
      origin: "https://sub.app.example",
    },
    {
      name: "sub-regular",
      value: "SECRET-SUB-2",
      domain: "sub.app.example",
      path: "/",
    },
    {
      name: "wrong-port",
      value: "SECRET-PORT",
      domain: "app.example",
      url: "https://app.example:8443/",
    },
    {
      name: "__Host-app",
      value: "SECRET-APP-HOST",
      origin: "https://app.example",
      path: "/nested",
    },
    {
      name: "sid",
      value: "SECRET-APP-SID",
      domain: "app.example",
      path: "/home",
      secure: true,
    },
  ];

  const filtered = filterCookiesForOrigins(
    cookies,
    ["https://app.example"],
    now,
  );
  assert.deepEqual(
    filtered.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
    })),
    [
      {
        name: "__Host-app",
        value: "SECRET-APP-HOST",
        domain: "",
        path: "/",
        secure: true,
      },
      {
        name: "sid",
        value: "SECRET-APP-SID",
        domain: "app.example",
        path: "/home",
        secure: true,
      },
    ],
  );
});

test("teleport CLI fails closed without --yes or confirm, and succeeds with confirm or --yes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teleport-gate-"));
  try {
    const stateDir = join(dir, "state");
    const inputPath = join(dir, "session.json");
    await writeFile(
      inputPath,
      JSON.stringify({
        cookies: [
          {
            name: "sid",
            value: "GATE-SECRET",
            domain: "app.example",
            path: "/",
            secure: true,
          },
        ],
        origins: [
          {
            origin: "https://app.example",
            localStorage: [{ name: "auth", value: "GATE-LOCAL" }],
          },
        ],
      }),
    );

    const out1 = createSink();
    const err1 = createSink();
    const code1 = await runTeleportCli({
      argv: [
        "export",
        "--origin",
        "https://app.example",
        "--from-json",
        inputPath,
        "--bundle",
        "gate-no-confirm",
        "--state-dir",
        stateDir,
        "--json",
      ],
      stdout: out1,
      stderr: err1,
    });
    assert.equal(code1, 2);
    assert.equal(out1.read(), "");
    const errPayload1 = JSON.parse(err1.read());
    assert.equal(errPayload1.error_code, "TELEPORT_CONFIRMATION_REQUIRED");
    assert.ok(!err1.read().includes("GATE-SECRET"));
    assert.ok(!err1.read().includes("GATE-LOCAL"));
    await assert.rejects(() => readdir(stateDir));

    const outDeny = createSink();
    const errDeny = createSink();
    const codeDeny = await runTeleportCli({
      argv: [
        "export",
        "--origin",
        "https://app.example",
        "--from-json",
        inputPath,
        "--bundle",
        "gate-deny",
        "--state-dir",
        stateDir,
      ],
      stdout: outDeny,
      stderr: errDeny,
      confirm: () => false,
    });
    assert.equal(codeDeny, 2);
    await assert.rejects(() => readdir(stateDir));

    let promptCount = 0;
    const outConfirm = createSink();
    const errConfirm = createSink();
    const codeConfirm = await runTeleportCli({
      argv: [
        "export",
        "--origin",
        "https://app.example",
        "--from-json",
        inputPath,
        "--bundle",
        "gate-confirm",
        "--state-dir",
        stateDir,
        "--json",
      ],
      stdout: outConfirm,
      stderr: errConfirm,
      confirm: async (info) => {
        promptCount += 1;
        assert.equal(info.action, "export");
        assert.equal(info.bundleId, "gate-confirm");
        return true;
      },
    });
    assert.equal(codeConfirm, 0);
    assert.equal(promptCount, 1);
    assert.equal(errConfirm.read(), "");

    const importDeniedCode = await runTeleportCli({
      argv: ["import", "--bundle", "gate-confirm", "--state-dir", stateDir],
      stdout: createSink(),
      stderr: createSink(),
    });
    assert.equal(importDeniedCode, 2);

    const revokeDeniedCode = await runTeleportCli({
      argv: ["revoke", "--bundle", "gate-confirm", "--state-dir", stateDir],
      stdout: createSink(),
      stderr: createSink(),
    });
    assert.equal(revokeDeniedCode, 2);

    const outYes = createSink();
    const codeYes = await runTeleportCli({
      argv: [
        "export",
        "--origin",
        "https://app.example",
        "--from-json",
        inputPath,
        "--bundle",
        "gate-yes",
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: outYes,
      stderr: createSink(),
    });
    assert.equal(codeYes, 0);
    assert.equal(JSON.parse(outYes.read()).bundleId, "gate-yes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("teleport end-to-end export -> inspect -> import -> revoke round-trip keeps zero plaintext leakage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teleport-e2e-"));
  const secrets = [
    "SECRET-HOST-APP-COOKIE",
    "SECRET-REGULAR-APP-COOKIE",
    "SECRET-OTHER-HOST-COOKIE",
    "SECRET-EVIL-HOST-COOKIE",
    "SECRET-APP-LOCALSTORAGE",
    "SECRET-APP-SESSIONSTORAGE",
    "SECRET-OTHER-LOCALSTORAGE",
    "SECRET-EVIL-LOCALSTORAGE",
  ];
  const assertNoSecrets = (text, label) => {
    for (const secret of secrets) {
      assert.ok(
        !text.includes(secret),
        `${label} must not leak secret ${secret}`,
      );
    }
  };

  try {
    const stateDir = join(dir, "state");
    const inputPath = join(dir, "chrome-export.json");
    const outJsonPath = join(dir, "imported.json");
    await writeFile(
      inputPath,
      JSON.stringify({
        cookies: [
          {
            name: "__Host-session",
            value: "SECRET-HOST-APP-COOKIE",
            origin: "https://app.example",
            path: "/admin",
          },
          {
            name: "prefs",
            value: "SECRET-REGULAR-APP-COOKIE",
            domain: "app.example",
            path: "/",
            secure: true,
          },
          {
            name: "__Host-other",
            value: "SECRET-OTHER-HOST-COOKIE",
            domain: "other.example",
            path: "/",
          },
          {
            name: "__Host-evil",
            value: "SECRET-EVIL-HOST-COOKIE",
            domain: "evil.example",
            path: "/",
          },
        ],
        origins: [
          {
            origin: "https://app.example",
            localStorage: [{ name: "jwt", value: "SECRET-APP-LOCALSTORAGE" }],
            sessionStorage: [
              { name: "csrf", value: "SECRET-APP-SESSIONSTORAGE" },
            ],
          },
          {
            origin: "https://other.example",
            localStorage: [
              { name: "token", value: "SECRET-OTHER-LOCALSTORAGE" },
            ],
          },
          {
            origin: "https://evil.example",
            localStorage: [
              { name: "steal", value: "SECRET-EVIL-LOCALSTORAGE" },
            ],
          },
        ],
      }),
    );

    // Export two allowed origins; evil.example must be dropped.
    const expOut = createSink();
    const expErr = createSink();
    const expCode = await runTeleportCli({
      argv: [
        "export",
        "--origin",
        "https://app.example",
        "--origin",
        "https://other.example",
        "--from-json",
        inputPath,
        "--bundle",
        "work-session",
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: expOut,
      stderr: expErr,
    });
    assert.equal(expCode, 0);
    assert.equal(expErr.read(), "");
    assertNoSecrets(expOut.read(), "export stdout");

    const expReceipt = JSON.parse(expOut.read());
    assert.deepEqual(expReceipt, {
      ok: true,
      action: "export",
      bundleId: "work-session",
      origins: ["https://app.example", "https://other.example"],
      cookieCount: 3,
      storageKeyCount: 3,
      bytes: expReceipt.bytes,
      sha256: expReceipt.sha256,
    });
    assert.ok(expReceipt.bytes > 0);
    assert.match(expReceipt.sha256, /^[0-9a-f]{64}$/);

    // Verify encrypted ciphertext on disk is 0o600 and contains zero plaintext secrets.
    const store = new StorageStateBundleStore(stateDir);
    const bundlePath = store.file("work-session");
    const diskText = await readFile(bundlePath, "utf8");
    assertNoSecrets(diskText, "encrypted bundle on disk");
    assert.equal((await stat(bundlePath)).mode & 0o777, 0o600);

    // Inspect without --yes: decrypts metadata only, zero secrets in stdout/stderr.
    const insOut = createSink();
    const insErr = createSink();
    const insCode = await runTeleportCli({
      argv: [
        "inspect",
        "--bundle",
        "work-session",
        "--state-dir",
        stateDir,
        "--json",
      ],
      stdout: insOut,
      stderr: insErr,
    });
    assert.equal(insCode, 0);
    assert.equal(insErr.read(), "");
    assertNoSecrets(insOut.read(), "inspect stdout");
    assert.deepEqual(JSON.parse(insOut.read()), {
      ok: true,
      action: "inspect",
      bundleId: "work-session",
      origins: ["https://app.example", "https://other.example"],
      cookieCount: 3,
      storageKeyCount: 3,
      bytes: expReceipt.bytes,
      sha256: expReceipt.sha256,
    });

    // Subset import for https://app.example only via hostBridge + --out-json.
    const bridged = [];
    const impOut = createSink();
    const impErr = createSink();
    const impCode = await runTeleportCli({
      argv: [
        "import",
        "--bundle",
        "work-session",
        "--origin",
        "https://app.example",
        "--out-json",
        outJsonPath,
        "--merge",
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: impOut,
      stderr: impErr,
      hostBridge: {
        importBundle(payload) {
          bridged.push(payload);
        },
      },
    });
    assert.equal(impCode, 0);
    assert.equal(impErr.read(), "");
    assertNoSecrets(impOut.read(), "import stdout");

    const impReceipt = JSON.parse(impOut.read());
    assert.equal(impReceipt.ok, true);
    assert.equal(impReceipt.action, "import");
    assert.equal(impReceipt.cookieCount, 2);
    assert.equal(impReceipt.storageKeyCount, 2);
    assert.equal(impReceipt.merge, true);

    assert.equal(bridged.length, 1);
    assert.deepEqual(bridged[0].origins, ["https://app.example"]);
    assert.equal(bridged[0].merge, true);
    assert.deepEqual(
      bridged[0].cookies.map((c) => [c.name, c.value, c.domain]),
      [
        ["__Host-session", "SECRET-HOST-APP-COOKIE", ""],
        ["prefs", "SECRET-REGULAR-APP-COOKIE", "app.example"],
      ],
    );
    assert.equal(bridged[0].storage.origins.length, 1);
    assert.equal(bridged[0].storage.origins[0].origin, "https://app.example");

    assert.equal((await stat(outJsonPath)).mode & 0o777, 0o600);
    const outJson = JSON.parse(await readFile(outJsonPath, "utf8"));
    assert.equal(outJson.origins.length, 1);
    assert.equal(outJson.cookies.length, 2);

    // Revoke deletes the bundle cleanly.
    const revOut = createSink();
    const revErr = createSink();
    const revCode = await runTeleportCli({
      argv: [
        "revoke",
        "--bundle",
        "work-session",
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: revOut,
      stderr: revErr,
    });
    assert.equal(revCode, 0);
    assert.equal(revErr.read(), "");
    assert.equal(JSON.parse(revOut.read()).action, "revoke");
    await assert.rejects(() => stat(bundlePath));

    const postRevokeInspect = await runTeleportCli({
      argv: ["inspect", "--bundle", "work-session", "--state-dir", stateDir],
      stdout: createSink(),
      stderr: createSink(),
    });
    assert.equal(postRevokeInspect, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("teleport export enforces 8 MiB file cap and parseTeleportArgs validates flags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teleport-cap-"));
  try {
    const bigPath = join(dir, "oversize.json");
    await writeFile(bigPath, Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
    await assert.rejects(
      () =>
        teleportExport({
          origins: ["https://app.example"],
          fromJson: bigPath,
          stateDir: join(dir, "state"),
          yes: true,
        }),
      (err) => err?.error_code === "TELEPORT_PAYLOAD_TOO_LARGE",
    );

    const parsed = parseTeleportArgs([
      "teleport",
      "export",
      "--origin=https://app.example",
      "--from-json",
      bigPath,
      "--yes",
    ]);
    assert.equal(parsed.kind, "command");
    if (parsed.kind === "command") {
      assert.equal(parsed.action, "export");
      assert.deepEqual(parsed.origins, ["https://app.example"]);
      assert.equal(parsed.yes, true);
    }

    const badParsed = parseTeleportArgs(["unknown-cmd"]);
    assert.equal(badParsed.kind, "error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
