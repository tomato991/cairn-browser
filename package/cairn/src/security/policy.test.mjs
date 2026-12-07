import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  PolicyError,
  assertUploadAllowed,
  cdpBlocked,
  createUploadContext,
  dialogDecision,
  downloadDecision,
  evalDenied,
  isExecutableDownload,
  resolveSecurityPolicy,
  sanitizeDownloadName,
} from "../../dist/src/security/policy.js";

test("tiers fail closed and strict ignores rollback flags", () => {
  assert.equal(resolveSecurityPolicy({}).tier, "balanced");
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "strict" }).tier,
    "strict",
  );
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "open" }).tier,
    "open",
  );
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "nope" }).tier,
    "strict",
  );
  const rolledBack = resolveSecurityPolicy({
    EGO_BROWSER_POLICY_DOWNLOAD: "0",
  }).download;
  assert.equal(rolledBack.allowExecutable, true);
  assert.equal(rolledBack.maxBytes, Infinity);
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_DIALOG_TTL_MS: "nope" }).dialog.ttlMs,
    60_000,
  );
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_DIALOG_TTL_MS: "1234" }).dialog.ttlMs,
    1234,
  );
  const strict = resolveSecurityPolicy({
    EGO_BROWSER_SECURITY: "strict",
    EGO_BROWSER_POLICY_DOWNLOAD: "0",
    EGO_BROWSER_POLICY_UPLOAD: "0",
    EGO_BROWSER_POLICY_PERM: "0",
    EGO_BROWSER_POLICY_EVAL: "0",
    EGO_BROWSER_POLICY_AUDIT: "0",
    EGO_BROWSER_ALLOW_EXEC_DOWNLOAD: "1",
    EGO_BROWSER_ALLOW_EVAL: "1",
  });
  assert.equal(strict.download.allowExecutable, false);
  assert.equal(strict.download.maxBytes, 100 * 1024 * 1024);
  assert.equal(strict.upload.maxFiles, 20);
  assert.equal(strict.permissions.enforce, true);
  assert.equal(strict.eval.mode, "require-opt-in");
  assert.equal(strict.eval.optIn, false);
  assert.equal(strict.audit.enabled, true);
  assert.equal(strict.audit.hashChain, true);
  assert.deepEqual(strict.dialog, { mode: "immediate", ttlMs: 0 });
});

test("download names resist ADS, trailing dots, long names and every segment", () => {
  assert.equal(sanitizeDownloadName("../../x.sh"), "x.sh");
  assert.equal(sanitizeDownloadName("a\u0000b\\c/d.txt"), "d.txt");
  assert.equal(sanitizeDownloadName("a.exe."), "a.exe");
  assert.equal(sanitizeDownloadName("a.exe:x"), "a.exe");
  assert.equal(sanitizeDownloadName("a.exe::$DATA"), "a.exe");
  const long = "x".repeat(200) + ".txt";
  const sanitized = sanitizeDownloadName(long);
  assert.ok(Buffer.byteLength(sanitized) <= 128);
  assert.ok(sanitized.endsWith(".txt"));
  for (const name of [
    "a.exe",
    "a.sh",
    "a.dmg",
    "a.deb",
    "a.sh.txt",
    "a.exe.",
    "a.exe:x",
    "a.exe::$DATA",
    "a.exe.b.txt",
    "a.py",
    "a.jse",
    "a.lnk",
    "a.so",
    "a.desktop",
    "a.msix",
  ])
    assert.equal(isExecutableDownload(name), true, name);
  assert.equal(isExecutableDownload("a.txt"), false);
  const longExe = "a".repeat(300) + ".exe";
  assert.equal(isExecutableDownload(longExe), true);
  assert.ok(sanitizeDownloadName(longExe).endsWith(".exe"));
  assert.equal(isExecutableDownload("a.txt", "application/x-msdownload"), true);
  assert.equal(
    isExecutableDownload("a.txt", "application/x-shockwave-flash"),
    false,
  );
  assert.equal(isExecutableDownload("a.txt", "application/x-sh"), true);
  assert.equal(
    isExecutableDownload(
      "a.txt",
      "application/vnd.microsoft.portable-executable",
    ),
    true,
  );
  assert.equal(
    isExecutableDownload("a.txt", "application/vnd.android.package-archive"),
    true,
  );
  assert.equal(isExecutableDownload("a.txt", "application/x-rpm"), true);
  const policy = resolveSecurityPolicy({});
  assert.deepEqual(downloadDecision(policy, { name: "a.exe." }), {
    blocked: "download_executable",
  });
  assert.deepEqual(downloadDecision(policy, { name: longExe }), {
    blocked: "download_executable",
  });
  assert.deepEqual(
    downloadDecision(policy, { name: "a.txt", totalBytes: 600 * 1024 * 1024 }),
    { blocked: "download_too_large" },
  );
  const started = Date.now();
  for (let index = 0; index < 200; index++)
    sanitizeDownloadName("x".repeat(5000) + ".txt");
  assert.ok(Date.now() - started < 2000);
});

test("uploads enforce secret names, roots, links, sizes and traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "policy-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const sibling = join(root, "workspace-evil");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await mkdir(join(home, ".aws"), { recursive: true });
  await mkdir(join(home, ".mozilla"), { recursive: true });
  await mkdir(workspace);
  await mkdir(sibling);
  await writeFile(join(home, ".ssh", "id_rsa"), "secret");
  await writeFile(join(home, ".aws", "credentials"), "secret");
  await writeFile(join(home, ".mozilla", "logins.json"), "secret");
  await writeFile(join(home, ".bash_history"), "secret");
  await writeFile(join(home, ".env"), "secret");
  await writeFile(join(home, "notes.txt"), "plain");
  await writeFile(join(workspace, "ok.txt"), "hello");
  await writeFile(join(workspace, ".env"), "secret");
  await writeFile(join(workspace, ".env.local"), "secret");
  await writeFile(join(workspace, "cert.pem"), "secret");
  await writeFile(join(workspace, "id_ed25519"), "secret");
  await mkdir(join(workspace, "..x"));
  await writeFile(join(workspace, "..x", "inside.txt"), "hello");
  await writeFile(join(sibling, "evil.txt"), "hello");
  await writeFile(join(workspace, "hard.txt"), "hello");
  await link(join(workspace, "hard.txt"), join(workspace, "hard-link.txt"));
  await symlink(join(home, ".ssh", "id_rsa"), join(workspace, "link.txt"));
  const env = { HOME: home };
  const context = createUploadContext({
    env,
    agentWorkspace: workspace,
    tempDir: join(root, "tmp"),
  });
  try {
    const result = await assertUploadAllowed(
      [join(workspace, "ok.txt")],
      context,
    );
    assert.equal(result.count, 1);
    assert.equal(result.files[0].name, "ok.txt");
    assert.match(result.files[0].sha256, /^[0-9a-f]{64}$/);
    for (const file of [
      join(home, ".ssh", "id_rsa"),
      join(home, ".aws", "credentials"),
      join(home, ".mozilla", "logins.json"),
      join(home, ".bash_history"),
      join(home, ".env"),
      join(workspace, "link.txt"),
      join(workspace, ".env"),
      join(workspace, ".env.local"),
      join(workspace, "cert.pem"),
      join(workspace, "id_ed25519"),
      join(workspace, "..", "home", ".ssh", "id_rsa"),
      join(workspace, "hard.txt"),
      join(workspace, "hard-link.txt"),
      workspace,
    ]) {
      await assert.rejects(
        assertUploadAllowed([file], context),
        (error) => error.error_code === "EGO_POLICY_DENIED",
        file,
      );
    }
    await assert.rejects(
      assertUploadAllowed([join(sibling, "evil.txt")], context),
      { reason: "upload_outside_roots" },
    );
    await assert.rejects(
      assertUploadAllowed([join(home, "notes.txt")], context),
      { reason: "upload_outside_roots" },
    );
    assert.equal(
      (
        await assertUploadAllowed(
          [join(workspace, "..x", "inside.txt")],
          context,
        )
      ).count,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("upload context rejects home, its ancestors and / as roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "policy-roots-"));
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "notes.txt"), "plain");
  try {
    const context = createUploadContext({
      env: { HOME: home },
      uploadRoots: ["/", home, dirname(home)],
      tempDir: join(root, "tmp"),
    });
    assert.ok(!context.roots.includes("/"));
    assert.ok(!context.roots.includes(home));
    assert.ok(!context.roots.includes(dirname(home)));
    await assert.rejects(
      assertUploadAllowed([join(home, "notes.txt")], context),
      { reason: "upload_outside_roots" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("request-shaped extras cannot relax a host upload context", async () => {
  const root = await mkdtemp(join(tmpdir(), "policy-forged-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const sibling = join(root, "sibling");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(sibling, { recursive: true });
  await writeFile(join(sibling, "evil.txt"), "hello");
  await writeFile(join(workspace, "ok.txt"), "hello");
  try {
    const context = createUploadContext({
      env: { HOME: home },
      agentWorkspace: workspace,
      tempDir: join(root, "tmp"),
    });
    const forged = {
      ...context,
      env: { EGO_BROWSER_SECURITY: "open" },
      uploadRoots: [sibling],
      cwd: sibling,
    };
    assert.equal(forged.policy.tier, "balanced");
    await assert.rejects(
      assertUploadAllowed([join(sibling, "evil.txt")], forged),
      { reason: "upload_outside_roots" },
    );
    assert.equal(
      (await assertUploadAllowed([join(workspace, "ok.txt")], forged)).count,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cdp blacklist, strict allowlist, eval gating and dialog decisions", () => {
  const balanced = resolveSecurityPolicy({});
  for (const method of [
    "Network.getCookies",
    "Network.setCookie",
    "Network.setCookies",
    "Network.deleteCookies",
    "Storage.setCookies",
    "Page.setDownloadBehavior",
    "Page.setInterceptFileChooserDialog",
    "Page.setBypassCSP",
    "Fetch.enable",
    "Security.setIgnoreCertificateErrors",
  ])
    assert.equal(cdpBlocked(balanced, method), true, method);
  assert.equal(cdpBlocked(balanced, "Page.navigate"), false);
  const strict = resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "strict" });
  assert.equal(cdpBlocked(strict, "Page.navigate"), false);
  assert.equal(cdpBlocked(strict, "Runtime.evaluate"), false);
  assert.equal(cdpBlocked(strict, "Network.enable"), true);
  assert.equal(cdpBlocked(strict, "Fetch.enable"), true);
  assert.equal(cdpBlocked(strict, "Page.setDownloadBehavior"), true);
  assert.equal(
    cdpBlocked(strict, "Page.addScriptToEvaluateOnNewDocument"),
    true,
  );
  assert.equal(cdpBlocked(strict, "Runtime.compileScript"), true);
  assert.equal(cdpBlocked(strict, "Runtime.runScript"), true);
  assert.equal(cdpBlocked(balanced, "Runtime.addBinding"), true);
  assert.equal(cdpBlocked(balanced, "Runtime.removeBinding"), true);
  assert.equal(cdpBlocked(strict, "Runtime.addBinding"), true);
  assert.equal(cdpBlocked(strict, "Runtime.removeBinding"), true);
  assert.equal(
    cdpBlocked(
      resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "open" }),
      "Network.getCookies",
    ),
    false,
  );
  assert.equal(evalDenied(balanced, "1+1").denied, false);
  assert.equal(evalDenied(strict, "1").denied, true);
  assert.equal(
    evalDenied(
      resolveSecurityPolicy({
        EGO_BROWSER_SECURITY: "strict",
        EGO_BROWSER_ALLOW_EVAL: "1",
      }),
      "1",
    ).denied,
    true,
  );
  assert.deepEqual(dialogDecision(balanced, "alert"), {
    accept: false,
    promptText: null,
    hold: true,
  });
  assert.deepEqual(dialogDecision(strict, "confirm"), {
    accept: false,
    promptText: null,
    hold: false,
  });
  assert.equal(new PolicyError("x").error_code, "EGO_POLICY_DENIED");
});
