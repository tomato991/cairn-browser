import assert from "node:assert/strict";
import { test } from "node:test";
import { InstanceSupervisor } from "../../dist/src/linux/instance-supervisor.js";

test("instance supervisor marks down after its restart budget", () => {
  const supervisor = new InstanceSupervisor({ maxRestarts: 1 });
  const first = supervisor.noteCrash();
  assert.equal("delayMs" in first, true);
  assert.equal(supervisor.state, "up");
  const second = supervisor.noteCrash();
  assert.equal("reason" in second, true);
  assert.equal(supervisor.state, "down");
  supervisor.markUp();
  assert.equal(supervisor.state, "up");
});
