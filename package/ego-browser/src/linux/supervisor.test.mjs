import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BrowserWatchdog,
  RestartPolicy,
  SupervisorLog,
} from "../../dist/src/linux/supervisor.js";

test("restart policy backs off 0/1/2/4/8s and blocks the sixth restart", () => {
  const policy = new RestartPolicy();
  const now = 1_000_000;
  assert.deepEqual(
    [0, 1, 2, 3, 4].map(() => policy.noteRestart(now).delayMs),
    [0, 1_000, 2_000, 4_000, 8_000],
  );
  const blocked = policy.noteRestart(now);
  assert.equal("reason" in blocked, true);
  assert.equal(blocked.reason, "window");
});

test("restart policy trips a circuit and restores timestamps", () => {
  const policy = new RestartPolicy({ circuitLimit: 3, maxRestarts: 10 });
  const now = 2_000_000;
  for (let index = 0; index < 3; index++)
    assert.equal(policy.noteRestart(now).allowed, true);
  const blocked = policy.noteRestart(now);
  assert.equal(blocked.reason, "circuit");

  const restored = new RestartPolicy({ circuitLimit: 3, maxRestarts: 10 });
  restored.restore([now - 1000, now - 2000, now - 3000]);
  assert.equal("reason" in restored.noteRestart(now), true);
});

test("watchdog kills after three consecutive failed probes and resets", async () => {
  let probe = false;
  let kills = 0;
  const watchdog = new BrowserWatchdog(
    async () => {
      if (!probe) throw new Error("no answer");
      return {};
    },
    (after) => {
      kills += 1;
      assert.equal(after, 3);
    },
    { failures: 3, timeoutMs: 20 },
  );
  await watchdog.check();
  await watchdog.check();
  assert.equal(kills, 0);
  await watchdog.check();
  assert.equal(kills, 1);
  probe = true;
  await watchdog.check();
  probe = false;
  await watchdog.check();
  await watchdog.check();
  assert.equal(kills, 1);
  await watchdog.check();
  assert.equal(kills, 2);
});

test("watchdog treats a hanging probe as a failure", async () => {
  let kills = 0;
  const watchdog = new BrowserWatchdog(
    () => new Promise(() => {}),
    () => (kills += 1),
    { failures: 1, timeoutMs: 10 },
  );
  await watchdog.check();
  assert.equal(kills, 1);
});

test("supervisor log rotates at its size limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supervisor-log-"));
  try {
    const log = new SupervisorLog(dir, 200);
    for (let index = 0; index < 10; index++)
      await log.append({ event: "crash", index });
    const files = await readdir(dir);
    assert.ok(files.includes("supervisor.log"));
    assert.ok(files.includes("supervisor.log.1"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
