import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AuditLog,
  redactEntry,
  redactPath,
} from "../../dist/src/security/audit.js";

const fileAt = (dir) => join(dir, "audit.jsonl");
const parse = async (path) =>
  (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const hashLine = (line) =>
  createHash("sha256").update(`${line}\n`).digest("hex");

test("audit entries are sequential, private and redacted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-"));
  const home = homedir();
  try {
    const log = new AuditLog({ dir, tier: "strict", hashChain: true });
    await log.write({
      action: "upload",
      decision: "deny",
      reason: `upload from ${home}/secret.txt`,
    });
    await log.write({
      action: "dialog.alert",
      decision: "allow",
      reason: "line\u2028separator",
      origin: "https://user:pass@example.com/path?token=abc#frag",
      expression: "steal()",
      result: {
        ok: true,
        bytes: 5,
        output: "sensitive output",
        nested: { cookie: "session=1" },
      },
    });
    const path = fileAt(dir);
    const lines = await parse(path);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].seq, 1);
    assert.equal(lines[1].seq, 2);
    assert.equal(lines[0].genesis, true);
    assert.equal(lines[0].tier, "strict");
    assert.equal(lines[0].reason, "upload from ~/secret.txt");
    assert.equal(lines[1].origin, "https://example.com/path");
    assert.equal(lines[1].expression, "[redacted]");
    assert.equal(lines[1].result.output, undefined);
    assert.equal(lines[1].result.bytes, 5);
    assert.equal(lines[1].prev.length, 64);
    const raw = await readFile(path, "utf8");
    assert.ok(!raw.includes("token=abc"));
    assert.ok(!raw.includes("sensitive output"));
    assert.ok(!raw.includes(home));
    assert.ok(raw.includes("\\u2028"));
    assert.ok(!raw.includes("\u2028"));
    const mode = (await stat(path)).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(redactPath("/home/someone/x", "/home/someone"), "~/x");
    assert.equal(redactPath("/tmp/x", "/home/someone"), "/tmp/x");
    assert.equal(
      redactPath("/home/someone/x /home/someone2/y", "/home/someone"),
      "~/x /home/someone2/y",
    );
    assert.equal(
      redactEntry({
        action: "eval",
        prompt: "secret",
        result: { ok: true, content: "secret", mode: "x", extra: "drop" },
      }).result.mode,
      "x",
    );
    assert.equal(
      redactEntry({ action: "eval", result: { content: "secret" } }).result
        .content,
      undefined,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit restores the hash chain after a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-restart-"));
  try {
    const first = new AuditLog({ dir, tier: "strict", hashChain: true });
    await first.write({ action: "eval", decision: "allow" });
    await first.write({ action: "eval", decision: "allow" });
    const before = await parse(fileAt(dir));
    const second = new AuditLog({ dir, tier: "strict", hashChain: true });
    await second.write({ action: "upload", decision: "deny" });
    const lines = await parse(fileAt(dir));
    assert.equal(lines[2].seq, 3);
    assert.equal(lines[2].prev, hashLine(JSON.stringify(before[1])));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent audit writers share one chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-concurrent-"));
  try {
    const writers = [
      new AuditLog({ dir, tier: "strict", hashChain: true }),
      new AuditLog({ dir, tier: "strict", hashChain: true }),
    ];
    await Promise.all(
      writers.flatMap((log) =>
        Array.from({ length: 10 }, () =>
          log.write({ action: "eval", decision: "allow" }),
        ),
      ),
    );
    const lines = await parse(fileAt(dir));
    assert.equal(lines.length, 20);
    assert.deepEqual(
      lines.map((line) => line.seq),
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    for (let index = 1; index < lines.length; index++)
      assert.equal(
        lines[index].prev,
        hashLine(JSON.stringify(lines[index - 1])),
      );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit rotates at the configured size and marks the next record", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-rot-"));
  try {
    const log = new AuditLog({ dir, tier: "balanced", maxBytes: 200 });
    for (let index = 0; index < 20; index++)
      await log.write({
        action: "eval",
        decision: "allow",
        result: { ok: true },
      });
    const rotated = await stat(`${fileAt(dir)}.1`)
      .then(() => true)
      .catch(() => false);
    assert.equal(rotated, true);
    const lines = await parse(fileAt(dir));
    assert.ok(lines.some((line) => line.rotated === true));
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

test("a corrupt audit tail fails closed instead of restarting the chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-corrupt-"));
  try {
    const path = fileAt(dir);
    await writeFile(path, "{not-json}\n");
    const errors = [];
    const balanced = new AuditLog({
      dir,
      tier: "balanced",
      onError: (error) => errors.push(error.message),
    });
    await balanced.write({ action: "eval", decision: "allow" });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /not valid JSON/);
    const strict = new AuditLog({ dir, tier: "strict", hashChain: true });
    await assert.rejects(
      strict.write({ action: "eval", decision: "allow" }),
      /not valid JSON/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit redacts cred:// handles, {{cred:...}} refs, and encoded active secrets before truncation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-secrets-"));
  const secret = "SuperSecretValue!@#42";
  const urlSecret = encodeURIComponent(secret);
  const b64Secret = Buffer.from(secret, "utf8").toString("base64");
  const straddling = "x".repeat(250) + secret + "tail";
  try {
    const redacted = redactEntry(
      {
        action: "submit",
        origin: `https://app.example/{{cred:gh.pass}}`,
        reason: `used cred://gh.token and cred://alias with ${urlSecret}`,
        long: straddling,
      },
      homedir(),
      [secret],
    );
    assert.ok(!String(redacted.origin).includes("gh.pass"));
    assert.equal(
      redacted.reason,
      "used cred://*** and cred://*** with [redacted]",
    );
    assert.ok(!String(redacted.long).includes("SuperSecret"));

    const log = new AuditLog({
      dir,
      tier: "strict",
      hashChain: true,
      getActiveSecrets: () => [secret],
    });
    await log.write({
      action: "egress",
      decision: "deny",
      origin: `https://evil.example/path/${b64Secret}`,
      reason: `leaked cred://corp.api_key ${urlSecret}`,
      result: {
        ok: false,
        context: straddling,
      },
    });
    const raw = await readFile(fileAt(dir), "utf8");
    assert.ok(!raw.includes(secret));
    assert.ok(!raw.includes(urlSecret));
    assert.ok(!raw.includes(b64Secret));
    assert.ok(!raw.includes("SuperSecret"));
    assert.ok(!raw.includes("corp.api_key"));
    assert.ok(raw.includes("cred://***"));
    assert.ok(raw.includes("[redacted]"));

    const pctB64 = encodeURIComponent(b64Secret);
    const pctRedacted = redactEntry(
      {
        action: "egress",
        reason: `pct=${pctB64}`,
      },
      homedir(),
      [secret],
    );
    assert.equal(pctRedacted.reason, "pct=[redacted]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit defaults maxBytes to 2 MiB and resumes seq from >4 KiB logs via O(1) tail or fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-tail-"));
  try {
    const defaultLog = new AuditLog({ dir, tier: "balanced" });
    assert.equal(defaultLog.maxBytes, 2 * 1024 * 1024);

    // Build a file > 8 KiB so the 4096-byte tail only sees the end of the file.
    const lines = [];
    for (let i = 1; i <= 80; i++) {
      lines.push(
        JSON.stringify({
          ts: "2026-01-01T00:00:00.000Z",
          seq: i,
          tier: "balanced",
          action: "eval",
          decision: "allow",
          reason: "x".repeat(120),
        }),
      );
    }
    await writeFile(fileAt(dir), lines.join("\n") + "\n", "utf8");

    const resumed = new AuditLog({ dir, tier: "balanced" });
    await resumed.write({ action: "upload", decision: "allow" });
    const parsed = await parse(fileAt(dir));
    assert.equal(parsed[parsed.length - 1].seq, 81);

    // Fallback when the final line itself exceeds the 4096-byte tail window.
    const longDir = await mkdtemp(join(tmpdir(), "audit-tail-long-"));
    try {
      const longLines = [
        JSON.stringify({
          ts: "2026-01-01T00:00:00.000Z",
          seq: 10,
          tier: "balanced",
          action: "eval",
          decision: "allow",
        }),
        JSON.stringify({
          ts: "2026-01-01T00:00:01.000Z",
          seq: 11,
          tier: "balanced",
          action: "eval",
          decision: "allow",
          reason: "y".repeat(5000),
        }),
      ];
      await writeFile(fileAt(longDir), longLines.join("\n") + "\n", "utf8");
      const resumedLong = new AuditLog({ dir: longDir, tier: "balanced" });
      await resumedLong.write({ action: "upload", decision: "allow" });
      const parsedLong = await parse(fileAt(longDir));
      assert.equal(parsedLong[parsedLong.length - 1].seq, 12);
    } finally {
      await rm(longDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
