import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog, redactPath } from "../../dist/src/security/audit.js";

test("audit entries are sequential, private and redacted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-"));
  try {
    const log = new AuditLog({ dir, tier: "strict", hashChain: true });
    await log.write({
      action: "upload",
      decision: "deny",
      reason: "upload_sensitive_path",
    });
    await log.write({ action: "dialog.alert", decision: "allow" });
    const lines = (await readFile(join(dir, "audit.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].seq, 1);
    assert.equal(lines[1].seq, 2);
    assert.equal(lines[0].tier, "strict");
    assert.equal(lines[0].decision, "deny");
    assert.equal(lines[1].prev.length, 64);
    assert.ok(lines[0].ts);
    const mode = (await stat(join(dir, "audit.jsonl"))).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(redactPath("/home/someone/x", "/home/someone"), "~/x");
    assert.equal(redactPath("/tmp/x", "/home/someone"), "/tmp/x");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit rotates at the configured size", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-rot-"));
  try {
    const log = new AuditLog({ dir, tier: "balanced", maxBytes: 200 });
    for (let index = 0; index < 20; index++)
      await log.write({
        action: "eval",
        decision: "allow",
        result: { ok: true },
      });
    const rotated = await stat(join(dir, "audit.jsonl.1"))
      .then(() => true)
      .catch(() => false);
    assert.equal(rotated, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("balanced audit write failures warn instead of failing; strict rejects", async () => {
  const errors = [];
  const balanced = new AuditLog({
    dir: "/root/ego-audit-unwritable",
    tier: "balanced",
    onError: (error) => errors.push(error.message),
  });
  await balanced.write({ action: "eval", decision: "allow" });
  assert.equal(errors.length, 1);
  const strict = new AuditLog({
    dir: "/root/ego-audit-unwritable",
    tier: "strict",
    hashChain: true,
  });
  await assert.rejects(strict.write({ action: "upload", decision: "deny" }));
});
