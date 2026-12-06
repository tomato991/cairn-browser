import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  computeCommitHash,
  createJobBarrier,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_MAX_STEPS,
  DEFAULT_TIMEOUT_MS,
  MAX_ALLOWED_STEPS,
  MAX_ALLOWED_TIMEOUT_MS,
  MAX_EVERY_MS,
  MAX_SCHEDULE_JOBS,
  MAX_SCHEDULE_STORE_BYTES,
  MIN_EVERY_MS,
  nextRunAt,
  parseScheduleArgs,
  parseScheduleExpr,
  resolveScheduleStateDir,
  runDueJobs,
  runScheduleCli,
  runScheduledJob,
  SCHEDULE_SCHEMA_VERSION,
  ScheduleStore,
  signCommitHash,
  validateScheduleStoreState,
} from "../dist/src/scheduler.js";
import { AuditLog } from "../dist/src/security/audit.js";

function makeRng(seed = 0x5eed1701) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function makeCapture() {
  let out = "";
  return {
    stream: {
      write(chunk) {
        out += String(chunk);
      },
    },
    text: () => out,
  };
}

function cronMatchesUtc(parsed, ms) {
  const d = new Date(ms);
  const minute = d.getUTCMinutes();
  const hour = d.getUTCHours();
  const dom = d.getUTCDate();
  const month = d.getUTCMonth() + 1;
  const dow = d.getUTCDay();
  if (!parsed.minutes.includes(minute)) return false;
  if (!parsed.hours.includes(hour)) return false;
  if (!parsed.months.includes(month)) return false;
  const domMatch = parsed.doms.includes(dom);
  const dowMatch = parsed.dows.includes(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

async function tempDir(prefix = "cairn-sched-") {
  return mkdtemp(join(tmpdir(), prefix));
}

test("cron parser rejects invalid syntax, out-of-range fields, and impossible static dates", () => {
  const invalidExprs = [
    "",
    "   ",
    "* * * *",
    "* * * * * *",
    "*/0 * * * *",
    "1-5/0 * * * *",
    "5-2 * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 0 *",
    "* * * 13 *",
    "* * * * 8",
    "1,,2 * * * *",
    "0 0 31 2 *",
    "0 0 30 2 *",
    "0 0 31 4 *",
    "0 0 31 6,9,11 *",
    "@every 0s",
    "@every 500ms",
    "@every -5m",
    "@every 99999d",
    "@every 1.5h",
    "@unknown",
  ];
  for (const expr of invalidExprs) {
    assert.throws(
      () => parseScheduleExpr(expr),
      (err) => err?.error_code === "SCHEDULE_INVALID_EXPR",
      `expected SCHEDULE_INVALID_EXPR for ${JSON.stringify(expr)}`,
    );
  }
});

test("cron handles century non-leap year 2100, Vixie DOM OR DOW union, dow=7, macros, and 8-year cap", () => {
  const feb29 = parseScheduleExpr("0 0 29 2 *");
  const t0 = Date.parse("2096-03-01T00:00:00Z");
  const start = performance.now();
  const nextLeap = nextRunAt(feb29, t0);
  const elapsed = performance.now() - start;
  assert.equal(nextLeap, Date.parse("2104-02-29T00:00:00Z"));
  assert.ok(elapsed < 50, `expected fast jump-ahead, took ${elapsed}ms`);

  // Synthetic unsatisfiable cron object hitting the 8-year Gregorian cap directly.
  const impossibleParsed = {
    kind: "cron",
    raw: "0 0 30 2 *",
    minutes: [0],
    hours: [0],
    doms: [30],
    months: [2],
    dows: [0, 1, 2, 3, 4, 5, 6],
    domWildcard: false,
    dowWildcard: true,
  };
  assert.throws(
    () => nextRunAt(impossibleParsed, Date.parse("2026-01-01T00:00:00Z")),
    (err) => err?.error_code === "ERR_CRON_UNSATISFIABLE_DATE",
  );

  // Vixie DOM OR DOW union: 2026-05-01 is Friday; 2026-05-04 is Monday (DOW=1), 2026-05-15 is Friday (DOM=15).
  const dual = parseScheduleExpr("0 0 15 * 1");
  assert.equal(dual.domWildcard, false);
  assert.equal(dual.dowWildcard, false);
  const hitMon = nextRunAt(dual, Date.parse("2026-05-01T00:00:00Z"));
  assert.equal(hitMon, Date.parse("2026-05-04T00:00:00Z"));
  const hit15 = nextRunAt(dual, Date.parse("2026-05-11T00:00:00Z"));
  assert.equal(hit15, Date.parse("2026-05-15T00:00:00Z"));

  // dow=7 normalizes to 0 (Sunday); 6-7 yields [0, 6].
  const sun = parseScheduleExpr("15 3 * * 7");
  assert.deepEqual(sun.dows, [0]);
  const weekend = parseScheduleExpr("0 0 * * 6-7");
  assert.deepEqual(weekend.dows, [0, 6]);

  // Macros and @every.
  assert.equal(
    nextRunAt("@daily", Date.parse("2026-05-01T00:00:00Z")),
    Date.parse("2026-05-02T00:00:00Z"),
  );
  assert.equal(
    nextRunAt("@hourly", Date.parse("2026-05-01T00:30:00Z")),
    Date.parse("2026-05-01T01:00:00Z"),
  );
  assert.equal(nextRunAt("@every 5s", 10_000), 15_000);
});

test("property-based: strict cron monotonicity, UTC field match, and brute-force minimality", () => {
  const rng = makeRng(0x20261206);
  const minuteOpts = ["*", "0", "15,45", "*/10", "5-20/5", "59"];
  const hourOpts = ["*", "0", "6,18", "*/6", "9-17/4", "23"];
  const domOpts = ["*", "1", "15", "28", "1-10/3", "10,20"];
  const monthOpts = ["*", "1", "2", "1,6,12", "*/4"];
  const dowOpts = ["*", "0", "1", "1-5", "6-7", "0,3,6"];

  for (let i = 0; i < 120; i += 1) {
    const exprStr = [
      minuteOpts[randInt(rng, 0, minuteOpts.length - 1)],
      hourOpts[randInt(rng, 0, hourOpts.length - 1)],
      domOpts[randInt(rng, 0, domOpts.length - 1)],
      monthOpts[randInt(rng, 0, monthOpts.length - 1)],
      dowOpts[randInt(rng, 0, dowOpts.length - 1)],
    ].join(" ");
    const parsed = parseScheduleExpr(exprStr);

    let cursor = Date.UTC(
      randInt(rng, 2024, 2102),
      randInt(rng, 0, 11),
      randInt(rng, 1, 28),
      randInt(rng, 0, 23),
      randInt(rng, 0, 59),
      randInt(rng, 0, 59),
      randInt(rng, 0, 999),
    );

    for (let step = 0; step < 3; step += 1) {
      const next = nextRunAt(parsed, cursor);
      assert.ok(next > cursor, `non-monotonic for ${exprStr}`);
      assert.equal(next % 60_000, 0, `not minute-aligned for ${exprStr}`);
      assert.equal(
        cronMatchesUtc(parsed, next),
        true,
        `nextRunAt mismatch for ${exprStr} at ${new Date(next).toISOString()}`,
      );

      // Verify no earlier minute in (cursor, next) matches when window <= 48 hours.
      const firstCandidate = Math.floor(cursor / 60_000) * 60_000 + 60_000;
      if (next - firstCandidate <= 48 * 60 * 60_000) {
        for (let m = firstCandidate; m < next; m += 60_000) {
          assert.equal(
            cronMatchesUtc(parsed, m),
            false,
            `skipped earlier match ${new Date(m).toISOString()} for ${exprStr}`,
          );
        }
      }
      cursor = next;
    }
  }
});

test("ScheduleStore persists atomically with 0o700/0o600, rejects invalid inputs, and quarantines corrupt files", async () => {
  const dir = await tempDir();
  const outside = await tempDir("cairn-sched-out-");
  try {
    const storeDir = join(dir, "nested-store");
    const store = new ScheduleStore(storeDir);

    const added = await store.add(
      {
        id: "job-alpha",
        name: "Alpha Sync",
        expr: "*/5 * * * *",
        spaceId: "space-a",
        targetUrl: "https://example.com/dashboard",
      },
      1_700_000_000_000,
    );
    assert.equal(added.policy, "read-only");
    assert.equal(added.state, "active");
    assert.deepEqual(added.circuitBreaker, {
      maxSteps: DEFAULT_MAX_STEPS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
    });

    const dirStat = await stat(storeDir);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const fileStat = await stat(store.file);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const entries = await readdir(storeDir);
    assert.equal(
      entries.some((e) => e.endsWith(".tmp")),
      false,
    );

    // Invalid policy and unsafe targetUrl fail closed.
    await assert.rejects(
      () =>
        store.add({
          name: "Bad Policy",
          expr: "@hourly",
          spaceId: "space-a",
          policy: "allow",
        }),
      (err) => err?.error_code === "SCHEDULE_INVALID_POLICY",
    );
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "http://example.com/insecure",
      "https://user:pass@example.com/auth",
    ]) {
      await assert.rejects(
        () =>
          store.add({
            name: "Bad URL",
            expr: "@hourly",
            spaceId: "space-a",
            targetUrl: badUrl,
          }),
        (err) => err?.error_code === "SCHEDULE_INVALID_ARGUMENT",
      );
    }

    // Loopback http:// is allowed.
    const localJob = await store.add(
      {
        id: "job-local",
        name: "Local Hook",
        expr: "@every 30s",
        spaceId: "space-b",
        targetUrl: "http://127.0.0.1:8080/health",
      },
      1_700_000_000_000,
    );
    assert.equal(localJob.targetUrl, "http://127.0.0.1:8080/health");

    // Corrupt JSON -> quarantined.
    await writeFile(store.file, "{not-valid-json", { mode: 0o600 });
    const loadedCorrupt = await store.load();
    assert.equal(loadedCorrupt.quarantined, true);
    assert.equal(loadedCorrupt.state.jobs.length, 0);
    assert.ok(await stat(store.quarantineFile));

    // Wrong version -> quarantined.
    await writeFile(
      store.file,
      JSON.stringify({ version: 99, savedAtMs: 1, jobs: [] }),
      { mode: 0o600 },
    );
    const loadedVersion = await store.load();
    assert.equal(loadedVersion.quarantined, true);

    // Oversized file -> quarantined.
    await writeFile(store.file, "x".repeat(MAX_SCHEDULE_STORE_BYTES + 1), {
      mode: 0o600,
    });
    const loadedBig = await store.load();
    assert.equal(loadedBig.quarantined, true);

    // Symlink -> quarantined, not followed.
    const outsideFile = join(outside, "secret.json");
    await writeFile(
      outsideFile,
      JSON.stringify({
        version: SCHEDULE_SCHEMA_VERSION,
        savedAtMs: 1,
        jobs: [],
      }),
      { mode: 0o600 },
    );
    await symlink(outsideFile, store.file);
    const loadedSymlink = await store.load();
    assert.equal(loadedSymlink.quarantined, true);
    assert.ok(await stat(store.quarantineFile));
    await chmod(outsideFile, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("read-only vs headless barrier-commit policy enforcement and explicit signed commit opt-in", async () => {
  const dir = await tempDir();
  try {
    const store = new ScheduleStore(dir);
    const audit = new AuditLog({ dir, tier: "balanced" });

    const roJob = await store.add(
      {
        id: "ro-job",
        name: "Read Only",
        expr: "@every 60s",
        spaceId: "space-ro",
        policy: "read-only",
      },
      1_700_000_000_000,
    );
    const roBarrier = createJobBarrier(roJob);
    assert.equal(roBarrier.mode, "block");
    assert.equal(roBarrier.branchId, "sched-space-ro-ro-job");

    let seenBarrier;
    const roOutcome = await runScheduledJob(
      store,
      roJob.id,
      async (ctx) => {
        seenBarrier = ctx.barrier;
        ctx.recordStep();
        const decision = ctx.barrier.evaluate({
          method: "POST",
          url: "https://api.example.com/v1/items",
          body: '{"x":1}',
        });
        assert.equal(decision.action, "block");
      },
      { nowMs: 1_700_000_060_000, audit },
    );
    assert.equal(roOutcome.status, "ok");
    assert.equal(roOutcome.blockedMutations, 1);
    assert.equal(roOutcome.pendingCommitCount, 0);
    assert.equal(seenBarrier.isDiscarded(), true);

    const bcJob = await store.add(
      {
        id: "bc-job",
        name: "Barrier Commit",
        expr: "@every 60s",
        spaceId: "space-bc",
        policy: "barrier-commit",
      },
      1_700_000_000_000,
    );

    // Headless execution attempting mutation fails closed with BARRIER_COMMIT_BLOCKED.
    const blockedOutcome = await runScheduledJob(
      store,
      bcJob.id,
      async (ctx) => {
        ctx.recordStep();
        ctx.barrier.evaluate({
          method: "DELETE",
          url: "https://api.example.com/v1/items/42",
        });
      },
      { nowMs: 1_700_000_060_000, audit },
    );
    assert.equal(blockedOutcome.status, "policy_denied");
    assert.match(blockedOutcome.error ?? "", /BARRIER_COMMIT_BLOCKED/);
    assert.equal(blockedOutcome.blockedMutations, 1);
    assert.equal(blockedOutcome.pendingCommitCount, 1);
    assert.ok(blockedOutcome.commitHash);
    assert.ok(blockedOutcome.pendingCommitToken?.startsWith("wb-pending-"));

    // Wrong signature still fails closed.
    const badSigOutcome = await runScheduledJob(
      store,
      bcJob.id,
      async (ctx) => {
        ctx.recordStep();
        ctx.barrier.evaluate({
          method: "DELETE",
          url: "https://api.example.com/v1/items/42",
        });
      },
      {
        nowMs: 1_700_000_120_000,
        commitApproval: {
          commitHash: blockedOutcome.commitHash,
          signature: "0".repeat(64),
          signingKey: "operator-secret-key",
        },
      },
    );
    assert.equal(badSigOutcome.status, "policy_denied");
    assert.match(badSigOutcome.error ?? "", /BARRIER_COMMIT_BLOCKED/);

    // Explicit valid signed commit hash approves commit.
    const signingKey = "operator-secret-key";
    const expectedHash = computeCommitHash([
      {
        record: {
          id: "m1",
          method: "DELETE",
          url: "https://api.example.com/v1/items/42",
          timestampMs: 0,
          reason: "write_barrier_blocked",
          bodyBytes: 0,
          status: "blocked",
          branchId: "sched-space-bc-bc-job",
        },
        rawUrl: "https://api.example.com/v1/items/42",
        replayHeaders: {},
        bodyTruncated: false,
      },
    ]);
    assert.equal(expectedHash, blockedOutcome.commitHash);
    const validSig = signCommitHash(
      expectedHash,
      signingKey,
      bcJob.id,
      bcJob.spaceId,
    );

    let bcBarrier;
    const approvedOutcome = await runScheduledJob(
      store,
      bcJob.id,
      async (ctx) => {
        bcBarrier = ctx.barrier;
        ctx.recordStep();
        ctx.barrier.evaluate({
          method: "DELETE",
          url: "https://api.example.com/v1/items/42",
        });
      },
      {
        nowMs: 1_700_000_180_000,
        audit,
        commitApproval: {
          commitHash: expectedHash,
          signature: validSig,
          signingKey,
        },
      },
    );
    assert.equal(approvedOutcome.status, "ok");
    assert.equal(approvedOutcome.pendingCommitCount, 0);
    assert.equal(bcBarrier.getReport().committedCount, 1);

    const auditLines = (await readFile(audit.file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(auditLines.length, 3);
    assert.equal(auditLines[1].decision, "hold");
    assert.equal(auditLines[1].reason, "BARRIER_COMMIT_BLOCKED");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("property-based: circuit breaker bounds (maxSteps, timeoutMs, maxConsecutiveFailures) and space isolation", async () => {
  const rng = makeRng(0xc1a5c017);
  const dir = await tempDir();
  try {
    const store = new ScheduleStore(dir);
    for (let trial = 0; trial < 12; trial += 1) {
      const maxSteps = randInt(rng, 1, 10);
      const maxFailures = randInt(rng, 1, 3);
      const spaceId = `space-${trial % 3}`;
      const job = await store.add(
        {
          id: `cb-job-${trial}`,
          name: `CB ${trial}`,
          expr: "@every 10s",
          spaceId,
          circuitBreaker: {
            maxSteps,
            timeoutMs: 25,
            maxConsecutiveFailures: maxFailures,
          },
        },
        1_700_000_000_000,
      );

      let opened = false;
      for (let f = 0; f < maxFailures; f += 1) {
        const outcome = await runScheduledJob(
          store,
          job.id,
          async (ctx) => {
            assert.equal(ctx.barrier.branchId, `sched-${spaceId}-${job.id}`);
            for (let s = 0; s <= maxSteps + 2; s += 1) {
              ctx.recordStep();
            }
          },
          { nowMs: 1_700_000_010_000 + f * 10_000 },
        );
        assert.equal(outcome.status, "max_steps");
        assert.ok(outcome.stepsUsed <= maxSteps);
        if (f + 1 === maxFailures) {
          assert.equal(outcome.circuitOpened, true);
          opened = true;
        }
      }
      assert.equal(opened, true);
    }

    // Timeout trips circuit breaker and aborts signal.
    const slowJob = await store.add(
      {
        id: "slow-job",
        name: "Slow Job",
        expr: "@every 10s",
        spaceId: "space-slow",
        circuitBreaker: {
          maxSteps: 10,
          timeoutMs: 15,
          maxConsecutiveFailures: 1,
        },
      },
      1_700_000_000_000,
    );
    let signalAborted = false;
    const timeoutOutcome = await runScheduledJob(
      store,
      slowJob.id,
      async (ctx) => {
        ctx.signal.addEventListener("abort", () => {
          signalAborted = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 60));
      },
      { nowMs: 1_700_000_015_000 },
    );
    assert.equal(timeoutOutcome.status, "timeout");
    assert.equal(timeoutOutcome.circuitOpened, true);
    assert.equal(signalAborted, true);

    // Due-job runner skips paused_circuit_open jobs until resumed.
    const skipped = await runDueJobs(store, async () => {}, {
      nowMs: 1_700_000_999_000,
    });
    assert.equal(skipped.length, 0);

    const resumed = await store.setState(
      slowJob.id,
      "active",
      1_700_000_999_000,
    );
    assert.equal(resumed.state, "active");
    assert.equal(resumed.consecutiveFailures, 0);

    const ranAfterResume = await runDueJobs(
      store,
      async (ctx) => {
        ctx.recordStep();
      },
      { nowMs: 1_700_000_999_000 },
    );
    assert.equal(ranAfterResume.length, 1);
    assert.equal(ranAfterResume[0].jobId, slowJob.id);
    assert.equal(ranAfterResume[0].status, "ok");

    // Space filter isolation.
    const space0Jobs = await store.list({ spaceId: "space-0" });
    assert.equal(space0Jobs.length, 4);
    assert.ok(space0Jobs.every((j) => j.spaceId === "space-0"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runScheduleCli handles CRUD, next, tick, --dry-run, JSON outputs, error codes, and CAIRN_LINUX_STATE_DIR", async () => {
  const dir = await tempDir();
  try {
    // Env bridge check.
    const resolvedDir = resolveScheduleStateDir(undefined, {
      CAIRN_LINUX_STATE_DIR: dir,
    });
    assert.ok(resolvedDir.startsWith(dir));

    // Help exit 0.
    const helpOut = makeCapture();
    const helpErr = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["--help"],
        stdout: helpOut.stream,
        stderr: helpErr.stream,
      }),
      0,
    );
    assert.match(helpOut.text(), /cairn schedule <action>/);

    // Invalid arg / invalid policy -> exit 2.
    assert.equal(parseScheduleArgs(["add"]).kind, "error");
    const badPolicyOut = makeCapture();
    const badPolicyErr = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: [
          "add",
          "--name",
          "Bad",
          "--expr",
          "@hourly",
          "--space",
          "sp-1",
          "--policy",
          "allow",
          "--state-dir",
          dir,
          "--json",
        ],
        stdout: badPolicyOut.stream,
        stderr: badPolicyErr.stream,
      }),
      2,
    );
    assert.equal(
      JSON.parse(badPolicyErr.text()).error_code,
      "SCHEDULE_INVALID_POLICY",
    );

    // Add job.
    let fakeNow = 1_700_000_000_000;
    const addOut = makeCapture();
    const addErr = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: [
          "add",
          "--id",
          "cli-job",
          "--name",
          "CLI Job",
          "--expr",
          "@every 30s",
          "--space",
          "sp-cli",
          "--playbook",
          "pb-1",
          "--max-steps",
          "10",
          "--timeout-ms",
          "5000",
          "--max-failures",
          "2",
          "--state-dir",
          dir,
          "--json",
        ],
        stdout: addOut.stream,
        stderr: addErr.stream,
        nowMs: () => fakeNow,
      }),
      0,
    );
    const added = JSON.parse(addOut.text());
    assert.equal(added.ok, true);
    assert.equal(added.job.id, "cli-job");
    assert.equal(added.job.nextRunAtMs, 1_700_000_030_000);

    // Duplicate ID -> exit 2.
    const dupErr = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: [
          "add",
          "--id",
          "cli-job",
          "--name",
          "Dup",
          "--expr",
          "@every 30s",
          "--space",
          "sp-cli",
          "--state-dir",
          dir,
          "--json",
        ],
        stdout: makeCapture().stream,
        stderr: dupErr.stream,
      }),
      2,
    );
    assert.equal(JSON.parse(dupErr.text()).error_code, "SCHEDULE_DUPLICATE_ID");

    // Get, list, pause, resume.
    const listOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["list", "--space", "sp-cli", "--state-dir", dir, "--json"],
        stdout: listOut.stream,
        stderr: makeCapture().stream,
      }),
      0,
    );
    assert.equal(JSON.parse(listOut.text()).jobs.length, 1);

    const pauseOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["pause", "--id", "cli-job", "--state-dir", dir, "--json"],
        stdout: pauseOut.stream,
        stderr: makeCapture().stream,
        nowMs: () => fakeNow,
      }),
      0,
    );
    assert.equal(JSON.parse(pauseOut.text()).job.state, "paused");

    const resumeOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["resume", "--id", "cli-job", "--state-dir", dir, "--json"],
        stdout: resumeOut.stream,
        stderr: makeCapture().stream,
        nowMs: () => fakeNow,
      }),
      0,
    );
    assert.equal(JSON.parse(resumeOut.text()).job.state, "active");

    // Next calculation.
    const nextOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: [
          "next",
          "--expr",
          "0 12 * * *",
          "--count",
          "2",
          "--from",
          "2026-05-01T00:00:00Z",
          "--json",
        ],
        stdout: nextOut.stream,
        stderr: makeCapture().stream,
      }),
      0,
    );
    const nextPayload = JSON.parse(nextOut.text());
    assert.deepEqual(nextPayload.isoTimestamps, [
      "2026-05-01T12:00:00.000Z",
      "2026-05-02T12:00:00.000Z",
    ]);

    // Tick dry-run, missing executor (exit 1), and real tick.
    fakeNow = 1_700_000_030_000;
    const dryOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["tick", "--dry-run", "--state-dir", dir, "--json"],
        stdout: dryOut.stream,
        stderr: makeCapture().stream,
        nowMs: () => fakeNow,
      }),
      0,
    );
    assert.equal(JSON.parse(dryOut.text()).dueJobs.length, 1);

    const noExecErr = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["tick", "--state-dir", dir, "--json"],
        stdout: makeCapture().stream,
        stderr: noExecErr.stream,
        nowMs: () => fakeNow,
      }),
      1,
    );
    assert.equal(
      JSON.parse(noExecErr.text()).error_code,
      "SCHEDULE_NO_EXECUTOR",
    );

    const tickOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["tick", "--state-dir", dir, "--json"],
        stdout: tickOut.stream,
        stderr: makeCapture().stream,
        nowMs: () => fakeNow,
        executor: async (ctx) => {
          ctx.recordStep();
          return { ok: true };
        },
      }),
      0,
    );
    const tickPayload = JSON.parse(tickOut.text());
    assert.equal(tickPayload.outcomes.length, 1);
    assert.equal(tickPayload.outcomes[0].status, "ok");

    // Remove and verify not-found -> exit 1.
    const rmOut = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["remove", "--id", "cli-job", "--state-dir", dir, "--json"],
        stdout: rmOut.stream,
        stderr: makeCapture().stream,
      }),
      0,
    );
    assert.equal(JSON.parse(rmOut.text()).ok, true);

    const getMissingErr = makeCapture();
    assert.equal(
      await runScheduleCli({
        argv: ["get", "--id", "cli-job", "--state-dir", dir, "--json"],
        stdout: makeCapture().stream,
        stderr: getMissingErr.stream,
      }),
      1,
    );
    assert.equal(
      JSON.parse(getMissingErr.text()).error_code,
      "SCHEDULE_NOT_FOUND",
    );

    // Exported bounds sanity check.
    assert.ok(MIN_EVERY_MS < MAX_EVERY_MS);
    assert.ok(DEFAULT_MAX_STEPS <= MAX_ALLOWED_STEPS);
    assert.ok(DEFAULT_TIMEOUT_MS <= MAX_ALLOWED_TIMEOUT_MS);
    assert.ok(MAX_SCHEDULE_JOBS === 128);
    assert.throws(() => validateScheduleStoreState(null));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
