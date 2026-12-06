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
  PUBLIC_SUFFIX_BLOCKLIST,
  canonicalTeleportDomains,
  canonicalTeleportOrigins,
  filterCookiesForOrigins,
  filterTeleportScope,
  hostMatchesTeleportDomain,
  isPublicSuffix,
  parseTeleportArgs,
  parseTeleportDomainRule,
  runTeleportCli,
  teleportExport,
  teleportImport,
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

function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

test("parseTeleportDomainRule and isPublicSuffix fail closed on PSL, PaaS, IPs, and malformed patterns", () => {
  const blockedPatterns = [
    "",
    "   ",
    "*",
    "*.*",
    "com",
    "cn",
    "*.com",
    "*.uk",
    "*.co.uk",
    "co.uk",
    "CO.UK.",
    "*.CO.UK.",
    "*.com.cn",
    "*.com.au",
    "*.org.uk",
    "*.co.jp",
    "*.github.io",
    "github.io",
    "*.GITHUB.IO.",
    "*.pages.dev",
    "*.vercel.app",
    "*.herokuapp.com",
    "*.netlify.app",
    "*.appspot.com",
    "*.s3.amazonaws.com",
    "*.azurewebsites.net",
    "*.fly.dev",
    "*.trycloudflare.com",
    "localhost",
    "*.localhost",
    "home.arpa",
    "*.home.arpa",
    "*.*.feishu.cn",
    "a.*.feishu.cn",
    "foo*.feishu.cn",
    ".feishu.cn",
    "feishu.cn..",
    "*.feishu.cn..",
    "https://*.feishu.cn",
    "https://feishu.cn",
    "feishu.cn:443",
    "feishu.cn/path",
    "127.0.0.1",
    "[::1]",
    "::1",
    "*.127.0.0.1",
    "2130706433",
  ];

  for (const pattern of blockedPatterns) {
    assert.throws(
      () => parseTeleportDomainRule(pattern),
      (err) => err?.error_code === "TELEPORT_INVALID_DOMAIN",
      `expected TELEPORT_INVALID_DOMAIN for ${JSON.stringify(pattern)}`,
    );
  }

  for (const suffix of PUBLIC_SUFFIX_BLOCKLIST) {
    assert.equal(isPublicSuffix(suffix), true, `expected PSL true: ${suffix}`);
    assert.equal(
      isPublicSuffix(`${suffix.toUpperCase()}.`),
      true,
      `expected uppercase trailing-dot PSL true: ${suffix}`,
    );
    assert.throws(
      () => parseTeleportDomainRule(suffix),
      (err) => err?.error_code === "TELEPORT_INVALID_DOMAIN",
    );
    assert.throws(
      () => parseTeleportDomainRule(`*.${suffix}`),
      (err) => err?.error_code === "TELEPORT_INVALID_DOMAIN",
    );
  }

  const rules = canonicalTeleportDomains([
    "FEISHU.CN.",
    "feishu.cn",
    "*.FEISHU.CN.",
    "*.例え.jp.",
    "*.xn--r8jz45g.jp",
    "myorg.github.io",
  ]);
  assert.deepEqual(
    rules.map((r) => [r.kind, r.canonical, r.baseDomain]),
    [
      ["exact", "feishu.cn", "feishu.cn"],
      ["wildcard", "*.feishu.cn", "feishu.cn"],
      ["wildcard", "*.xn--r8jz45g.jp", "xn--r8jz45g.jp"],
      ["exact", "myorg.github.io", "myorg.github.io"],
    ],
  );

  const wildcardRule = parseTeleportDomainRule("*.feishu.cn");
  assert.equal(hostMatchesTeleportDomain("open.feishu.cn", wildcardRule), true);
  assert.equal(hostMatchesTeleportDomain("A.B.FEISHU.CN.", wildcardRule), true);
  assert.equal(hostMatchesTeleportDomain("feishu.cn", wildcardRule), false);
  assert.equal(hostMatchesTeleportDomain("evilfeishu.cn", wildcardRule), false);
  assert.equal(
    hostMatchesTeleportDomain("feishu.cn.evil.com", wildcardRule),
    false,
  );
  assert.equal(hostMatchesTeleportDomain("127.0.0.1", wildcardRule), false);
});

test("filterTeleportScope enforces wildcard __Host- drop, exact __Host- non-downgrade, https-only storage, and Punycode/trailing-dot normalization", () => {
  const now = 1000;
  const storage = {
    version: 1,
    origins: [
      {
        origin: "https://docs.feishu.cn",
        localStorage: [{ name: "docToken", value: "SECRET-DOC" }],
      },
      {
        origin: "http://docs.feishu.cn",
        localStorage: [{ name: "plain", value: "SECRET-HTTP" }],
      },
      {
        origin: "https://feishu.cn",
        localStorage: [{ name: "apex", value: "SECRET-APEX" }],
      },
      {
        origin: "https://evilfeishu.cn",
        localStorage: [{ name: "spoof", value: "SECRET-SPOOF" }],
      },
      {
        origin: "https://feishu.cn.evil.com",
        localStorage: [{ name: "spoof2", value: "SECRET-SPOOF2" }],
      },
      {
        origin: "https://例え.jp",
        localStorage: [{ name: "idn", value: "SECRET-IDN" }],
      },
    ],
  };
  const cookies = [
    {
      name: "__Host-wild",
      value: "DROP-WILDCARD-HOST",
      domain: "docs.feishu.cn",
      path: "/",
      secure: true,
    },
    {
      name: "__Host-exact-ok",
      value: "KEEP-EXACT-HOST",
      domain: "OPEN.FEISHU.CN.",
      path: "/nested",
      secure: true,
    },
    {
      name: "__Host-downgrade-secure",
      value: "DROP-INSECURE-HOST",
      domain: "open.feishu.cn",
      path: "/",
      secure: false,
    },
    {
      name: "__Host-downgrade-dot",
      value: "DROP-DOT-HOST",
      domain: ".open.feishu.cn",
      path: "/",
      secure: true,
    },
    {
      name: "__Host-conflict",
      value: "DROP-CONFLICT-HOST",
      origin: "https://open.feishu.cn",
      url: "https://docs.feishu.cn/a",
      secure: true,
    },
    {
      name: "sid",
      value: "KEEP-DOCS-SID",
      domain: "DOCS.FEISHU.CN.",
      path: "/",
      secure: true,
    },
    {
      name: "http-url-cookie",
      value: "DROP-HTTP-URL",
      domain: "docs.feishu.cn",
      url: "http://docs.feishu.cn/login",
      path: "/",
    },
    {
      name: "apex-cookie",
      value: "DROP-APEX",
      domain: ".feishu.cn",
      path: "/",
      secure: true,
    },
    {
      name: "idn-cookie",
      value: "KEEP-IDN",
      domain: "sub.例え.jp.",
      path: "/",
      secure: true,
    },
    {
      name: "spoof-cookie",
      value: "DROP-SPOOF",
      domain: "evilfeishu.cn",
      path: "/",
      secure: true,
    },
    {
      name: "expired",
      value: "DROP-EXPIRED",
      domain: "docs.feishu.cn",
      path: "/",
      expires: 500,
    },
  ];

  const scoped = filterTeleportScope({
    storage,
    cookies,
    domains: ["*.FEISHU.CN.", "open.feishu.cn", "*.xn--r8jz45g.jp"],
    nowSeconds: now,
  });

  assert.deepEqual(
    scoped.cookies.map((c) => [c.name, c.domain, c.path, c.secure]),
    [
      ["__Host-exact-ok", "", "/", true],
      ["sid", "docs.feishu.cn", "/", true],
      ["idn-cookie", "sub.xn--r8jz45g.jp", "/", true],
    ],
  );
  assert.deepEqual(
    scoped.storage.origins.map((o) => o.origin),
    ["https://docs.feishu.cn"],
  );
  assert.deepEqual(scoped.origins, [
    "https://docs.feishu.cn",
    "https://open.feishu.cn",
    "https://sub.xn--r8jz45g.jp",
  ]);
  assert.deepEqual(scoped.audit, {
    cookiesInput: 11,
    cookiesRetained: 3,
    cookiesDropped: 8,
    cookiesDroppedOutOfScope: 3,
    cookiesDroppedHostPrefix: 4,
    cookiesDroppedInvalid: 1,
    storageOriginsInput: 6,
    storageOriginsRetained: 1,
    storageOriginsDropped: 5,
    storageKeysInput: 6,
    storageKeysRetained: 1,
    storageKeysDropped: 5,
  });
});

test("teleport --domain end-to-end export/inspect/import preserves concrete AAD origins, enforces __Host- wildcard drop on import, and supports empty matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teleport-domain-e2e-"));
  const secrets = [
    "SECRET-EXACT-HOST",
    "SECRET-DOCS-COOKIE",
    "SECRET-DOCS-STORAGE",
    "SECRET-WILDCARD-HOST-DROP",
    "SECRET-EVIL-DROP",
  ];
  const assertNoSecrets = (text, label) => {
    for (const secret of secrets) {
      assert.ok(!text.includes(secret), `${label} leaked ${secret}`);
    }
  };

  try {
    const stateDir = join(dir, "state");
    const inputPath = join(dir, "input.json");
    const outWildcardPath = join(dir, "out-wildcard.json");
    const outExactPath = join(dir, "out-exact.json");
    await writeFile(
      inputPath,
      JSON.stringify({
        cookies: [
          {
            name: "__Host-open",
            value: "SECRET-EXACT-HOST",
            origin: "https://open.feishu.cn",
            path: "/admin",
            secure: true,
          },
          {
            name: "__Host-docs",
            value: "SECRET-WILDCARD-HOST-DROP",
            origin: "https://docs.feishu.cn",
            path: "/",
            secure: true,
          },
          {
            name: "docs-sid",
            value: "SECRET-DOCS-COOKIE",
            domain: "docs.feishu.cn",
            path: "/",
            secure: true,
          },
          {
            name: "evil-sid",
            value: "SECRET-EVIL-DROP",
            domain: "evilfeishu.cn",
            path: "/",
            secure: true,
          },
        ],
        origins: [
          {
            origin: "https://docs.feishu.cn",
            localStorage: [{ name: "k", value: "SECRET-DOCS-STORAGE" }],
          },
          {
            origin: "https://evilfeishu.cn",
            localStorage: [{ name: "k", value: "SECRET-EVIL-DROP" }],
          },
        ],
      }),
    );

    const expOut = createSink();
    const expErr = createSink();
    const expCode = await runTeleportCli({
      argv: [
        "export",
        "--domain",
        "*.feishu.cn",
        "--domain=open.feishu.cn",
        "--from-json",
        inputPath,
        "--bundle",
        "feishu-scoped",
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: expOut,
      stderr: expErr,
    });
    assert.equal(expCode, 0, expErr.read());
    assertNoSecrets(expOut.read(), "export stdout");
    const expReceipt = JSON.parse(expOut.read());
    assert.deepEqual(expReceipt.domains, ["*.feishu.cn", "open.feishu.cn"]);
    assert.deepEqual(expReceipt.origins, [
      "https://docs.feishu.cn",
      "https://open.feishu.cn",
    ]);
    assert.equal(expReceipt.cookieCount, 2);
    assert.equal(expReceipt.storageKeyCount, 1);
    assert.equal(expReceipt.audit.cookiesDroppedHostPrefix, 1);
    assert.equal(expReceipt.audit.cookiesDroppedOutOfScope, 1);

    // Bundle AAD on disk must contain only concrete origins, never *.feishu.cn.
    const store = new StorageStateBundleStore(stateDir);
    const rawEnvelope = JSON.parse(
      await readFile(store.file("feishu-scoped"), "utf8"),
    );
    assert.deepEqual(rawEnvelope.origins, [
      "https://docs.feishu.cn",
      "https://open.feishu.cn",
    ]);

    // Wildcard-only subset import drops __Host-open while keeping docs-sid.
    const impWildOut = createSink();
    const impWildCode = await runTeleportCli({
      argv: [
        "import",
        "--bundle",
        "feishu-scoped",
        "--domain",
        "*.feishu.cn",
        "--out-json",
        outWildcardPath,
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: impWildOut,
      stderr: createSink(),
    });
    assert.equal(impWildCode, 0);
    assertNoSecrets(impWildOut.read(), "wildcard import stdout");
    const impWildReceipt = JSON.parse(impWildOut.read());
    assert.equal(impWildReceipt.cookieCount, 1);
    assert.equal(impWildReceipt.audit.cookiesDroppedHostPrefix, 1);
    const wildJson = JSON.parse(await readFile(outWildcardPath, "utf8"));
    assert.deepEqual(
      wildJson.cookies.map((c) => c.name),
      ["docs-sid"],
    );

    // Exact-domain subset import keeps __Host-open cleanly.
    const exactReceipt = await teleportImport({
      bundleId: "feishu-scoped",
      domains: ["open.feishu.cn"],
      outJson: outExactPath,
      stateDir,
      yes: true,
    });
    assert.equal(exactReceipt.cookieCount, 1);
    const exactJson = JSON.parse(await readFile(outExactPath, "utf8"));
    assert.deepEqual(
      exactJson.cookies.map((c) => [c.name, c.domain, c.path, c.secure]),
      [["__Host-open", "", "/", true]],
    );

    // Zero-match domain export -> inspect -> import cleanly handles origins: [].
    const emptyExp = await teleportExport({
      domains: ["unmatched.example"],
      fromJson: inputPath,
      bundleId: "empty-domain",
      stateDir,
      yes: true,
    });
    assert.deepEqual(emptyExp.origins, []);
    assert.equal(emptyExp.cookieCount, 0);
    const emptyImp = await teleportImport({
      bundleId: "empty-domain",
      stateDir,
      yes: true,
    });
    assert.deepEqual(emptyImp.origins, []);
    assert.equal(emptyImp.cookieCount, 0);
    assert.equal(emptyImp.storageKeyCount, 0);

    // CLI rejects PSL --domain with exit code 2 and rejects --domain on inspect/revoke.
    const pslErr = createSink();
    const pslCode = await runTeleportCli({
      argv: [
        "export",
        "--domain",
        "*.co.uk",
        "--from-json",
        inputPath,
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: createSink(),
      stderr: pslErr,
    });
    assert.equal(pslCode, 2);
    assert.equal(
      JSON.parse(pslErr.read()).error_code,
      "TELEPORT_INVALID_DOMAIN",
    );

    const inspectErr = createSink();
    const inspectCode = await runTeleportCli({
      argv: ["inspect", "--bundle", "feishu-scoped", "--domain", "feishu.cn"],
      stdout: createSink(),
      stderr: inspectErr,
    });
    assert.equal(inspectCode, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("seeded property-based tests: PSL fail-closed, zero cross-domain leakage, __Host- non-downgrade, and audit conservation", () => {
  const rng = createMulberry32(0x5eed1701);
  const pslList = Array.from(PUBLIC_SUFFIX_BLOCKLIST);
  const baseTenants = ["feishu.cn", "acme.co.uk", "例え.jp", "app.example"];
  const subLabels = ["open", "docs", "api", "a.b", "sub-1"];
  const spoofHosts = [
    "evilfeishu.cn",
    "feishu.cn.evil.com",
    "not-acme.co.uk",
    "acme.co.uk.attacker.net",
    "xn--evil.org",
    "other.example",
  ];

  // Property 1: Every randomized PSL variant (case, trailing dot, wildcard) throws TELEPORT_INVALID_DOMAIN.
  for (let trial = 0; trial < 80; trial += 1) {
    const suffix = pick(rng, pslList);
    const cased = suffix
      .split("")
      .map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch))
      .join("");
    const withDot = rng() < 0.5 ? `${cased}.` : cased;
    const pattern = rng() < 0.5 ? `*.${withDot}` : withDot;
    assert.throws(
      () => parseTeleportDomainRule(pattern),
      (err) => err?.error_code === "TELEPORT_INVALID_DOMAIN",
      `trial ${trial} failed for PSL pattern ${pattern}`,
    );
  }

  // Property 2: Wildcard-only scoping retains zero __Host- cookies, leaks zero cross-domain items, and conserves audit counts.
  for (let trial = 0; trial < 80; trial += 1) {
    const tenant = pick(rng, baseTenants);
    const normalizedTenant = new URL(`https://${tenant}`).hostname;
    const wildcardPattern =
      (rng() < 0.5 ? "*." : "*.") +
      (rng() < 0.5 ? tenant.toUpperCase() : tenant) +
      (rng() < 0.5 ? "." : "");
    const rule = parseTeleportDomainRule(wildcardPattern);

    const cookies = [];
    const storageOrigins = [];
    let expectedInScopeHostPrefix = 0;

    const itemCount = 12 + Math.floor(rng() * 10);
    for (let i = 0; i < itemCount; i += 1) {
      const sub = pick(rng, subLabels);
      const inScopeHost = `${sub}.${tenant}`;
      const isSpoof = rng() < 0.45;
      const host = isSpoof ? pick(rng, spoofHosts) : inScopeHost;
      const hostWithVariants =
        (rng() < 0.5 ? host.toUpperCase() : host) + (rng() < 0.4 ? "." : "");

      const kind = Math.floor(rng() * 6);
      if (kind === 0) {
        // In-scope or spoof __Host- cookie -> MUST NEVER be retained under wildcard-only.
        const name = `__Host-tok-${i}`;
        const secure = rng() < 0.2 ? false : true;
        const domain = rng() < 0.25 ? `.${hostWithVariants}` : hostWithVariants;
        cookies.push({ name, value: `v-${i}`, domain, path: "/", secure });
        if (!isSpoof) expectedInScopeHostPrefix += 1;
      } else if (kind === 1) {
        // Regular cookie with optional http:// url poison.
        const poisonedHttpUrl = rng() < 0.35;
        cookies.push({
          name: `sid-${i}`,
          value: `v-${i}`,
          domain: hostWithVariants,
          path: "/",
          secure: true,
          ...(poisonedHttpUrl ? { url: `http://${hostWithVariants}/cb` } : {}),
        });
      } else if (kind === 2) {
        // Apex cookie must NOT match *.tenant.
        cookies.push({
          name: rng() < 0.5 ? `__Host-apex-${i}` : `apex-${i}`,
          value: `v-${i}`,
          domain: tenant,
          path: "/",
          secure: true,
        });
      } else if (kind === 3) {
        // Conflicting origin vs url on __Host- or regular cookie.
        cookies.push({
          name: `__Host-mix-${i}`,
          value: `v-${i}`,
          origin: `https://${sub}.${normalizedTenant}`,
          url: `https://other.${normalizedTenant}/x`,
          secure: true,
        });
        expectedInScopeHostPrefix += 1;
      } else if (kind === 4) {
        // Expired or invalid cookie.
        cookies.push({
          name: `bad-${i}`,
          value: `v-${i}`,
          domain: hostWithVariants,
          expires: 100,
        });
      } else {
        // Storage origin (https or plaintext http).
        const scheme = rng() < 0.3 ? "http" : "https";
        storageOrigins.push({
          origin: `${scheme}://${inScopeHost}`,
          localStorage: [{ name: `k-${i}`, value: `val-${i}` }],
        });
        storageOrigins.push({
          origin: `https://${pick(rng, spoofHosts)}`,
          localStorage: [{ name: `bad-${i}`, value: `val-${i}` }],
        });
      }
    }

    const res = filterTeleportScope({
      storage: { version: 1, origins: storageOrigins },
      cookies,
      domains: [wildcardPattern],
      nowSeconds: 1000,
    });

    // Conservation laws.
    assert.equal(
      res.audit.cookiesRetained + res.audit.cookiesDropped,
      res.audit.cookiesInput,
    );
    assert.equal(
      res.audit.cookiesDropped,
      res.audit.cookiesDroppedOutOfScope +
        res.audit.cookiesDroppedHostPrefix +
        res.audit.cookiesDroppedInvalid,
    );
    assert.equal(
      res.audit.storageOriginsRetained + res.audit.storageOriginsDropped,
      res.audit.storageOriginsInput,
    );
    assert.equal(
      res.audit.storageKeysRetained + res.audit.storageKeysDropped,
      res.audit.storageKeysInput,
    );

    // Wildcard-only retains zero __Host- cookies and accounts for all in-scope __Host- drops.
    assert.equal(
      res.cookies.filter((c) => c.name.startsWith("__Host-")).length,
      0,
    );
    assert.equal(res.audit.cookiesDroppedHostPrefix, expectedInScopeHostPrefix);

    // Zero cross-registrable-domain leakage and https-only storage.
    for (const c of res.cookies) {
      assert.equal(hostMatchesTeleportDomain(c.domain, rule), true);
    }
    for (const o of res.storage.origins) {
      const parsed = new URL(o.origin);
      assert.equal(parsed.protocol, "https:");
      assert.equal(hostMatchesTeleportDomain(parsed.hostname, rule), true);
    }
  }

  // Property 3: Exact --domain retains valid __Host- with non-downgrade and drops downgraded __Host-.
  for (let trial = 0; trial < 40; trial += 1) {
    const tenant = pick(rng, baseTenants);
    const sub = pick(rng, subLabels);
    const exactHost = `${sub}.${tenant}`;
    const casedExact =
      (rng() < 0.5 ? exactHost.toUpperCase() : exactHost) +
      (rng() < 0.5 ? "." : "");
    const res = filterTeleportScope({
      storage: { version: 1, origins: [] },
      cookies: [
        {
          name: "__Host-valid",
          value: "ok",
          domain: casedExact,
          path: "/sub",
          secure: true,
        },
        {
          name: "__Host-bad-secure",
          value: "no",
          domain: casedExact,
          path: "/",
          secure: false,
        },
        {
          name: "__Host-bad-dot",
          value: "no",
          domain: `.${casedExact}`,
          path: "/",
          secure: true,
        },
        {
          name: "__Host-bad-sub",
          value: "no",
          domain: `deep.${exactHost}`,
          path: "/",
          secure: true,
        },
      ],
      domains: [casedExact],
      nowSeconds: 1000,
    });
    assert.deepEqual(
      res.cookies.map((c) => [c.name, c.domain, c.path, c.secure]),
      [["__Host-valid", "", "/", true]],
    );
    assert.equal(res.audit.cookiesDroppedHostPrefix, 2);
    assert.equal(res.audit.cookiesDroppedOutOfScope, 1);
  }
});
