import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PolicyError,
  assertUploadAllowed,
  cdpBlocked,
  dialogDecision,
  downloadDecision,
  evalDenied,
  isExecutableDownload,
  resolveSecurityPolicy,
  sanitizeDownloadName,
} from "../../dist/src/security/policy.js";

test("tiers default to balanced and honor per-feature rollback", () => {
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
    "balanced",
  );
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_POLICY_DOWNLOAD: "0" }).download
      .allowExecutable,
    true,
  );
  assert.equal(
    resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "strict" }).eval.mode,
    "require-opt-in",
  );
  assert.equal(
    resolveSecurityPolicy({
      EGO_BROWSER_SECURITY: "strict",
      EGO_BROWSER_ALLOW_EVAL: "1",
    }).eval.optIn,
    true,
  );
});

test("download names are sanitized and executables detected", () => {
  assert.equal(sanitizeDownloadName("../../x.sh"), "x.sh");
  assert.equal(sanitizeDownloadName("a\u0000b\\c/d.txt"), "d.txt");
  const long = "x".repeat(200) + ".txt";
  assert.ok(Buffer.byteLength(sanitizeDownloadName(long)) <= 128);
  for (const name of ["a.exe", "a.sh", "a.dmg", "a.deb", "a.sh.txt"])
    assert.equal(isExecutableDownload(name), true);
  assert.equal(isExecutableDownload("a.txt"), false);
  assert.equal(isExecutableDownload("a.bin", "application/x-msdownload"), true);
  const policy = resolveSecurityPolicy({});
  assert.deepEqual(downloadDecision(policy, { name: "a.sh" }), {
    blocked: "download_executable",
  });
  assert.deepEqual(
    downloadDecision(policy, { name: "a.txt", totalBytes: 600 * 1024 * 1024 }),
    { blocked: "download_too_large" },
  );
});

test("uploads enforce roots, secrets, symlinks, traversal and size", async () => {
  const root = await mkdtemp(join(tmpdir(), "policy-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_rsa"), "secret");
  await mkdir(workspace);
  await writeFile(join(workspace, "ok.txt"), "hello");
  await symlink(join(home, ".ssh", "id_rsa"), join(workspace, "link.txt"));
  const env = { HOME: home };
  try {
    const result = await assertUploadAllowed({
      files: [join(workspace, "ok.txt")],
      env,
      agentWorkspace: workspace,
    });
    assert.equal(result.count, 1);
    assert.equal(result.files[0].name, "ok.txt");
    assert.match(result.files[0].sha256, /^[0-9a-f]{64}$/);
    for (const file of [
      join(home, ".ssh", "id_rsa"),
      join(workspace, "link.txt"),
      join(workspace, "..", "home", ".ssh", "id_rsa"),
      workspace,
    ]) {
      await assert.rejects(
        assertUploadAllowed({ files: [file], env, agentWorkspace: workspace }),
        (error) => error.error_code === "EGO_POLICY_DENIED",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cdp blacklist, eval gating and dialog decisions", () => {
  const balanced = resolveSecurityPolicy({});
  assert.equal(cdpBlocked(balanced, "Network.getCookies"), true);
  assert.equal(cdpBlocked(balanced, "Page.navigate"), false);
  assert.equal(
    cdpBlocked(
      resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "open" }),
      "Network.getCookies",
    ),
    false,
  );
  assert.equal(evalDenied(balanced, "1+1").denied, false);
  assert.equal(
    evalDenied(resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "strict" }), "1")
      .denied,
    true,
  );
  assert.deepEqual(dialogDecision(balanced, "alert"), {
    accept: false,
    promptText: null,
    hold: true,
  });
  assert.deepEqual(
    dialogDecision(
      resolveSecurityPolicy({ EGO_BROWSER_SECURITY: "strict" }),
      "confirm",
    ),
    {
      accept: false,
      promptText: null,
      hold: false,
    },
  );
  assert.equal(new PolicyError("x").error_code, "EGO_POLICY_DENIED");
});
