import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyIsolationErrno,
  probeIsolationBudget,
  terminateProcessGroup,
} from "../../dist/src/linux/isolation-budget.js";

test("probeIsolationBudget reports OS capabilities honestly", () => {
  const linuxDefault = probeIsolationBudget({}, "linux");
  assert.equal(linuxDefault.status, "ENFORCED");
  assert.equal(linuxDefault.capabilities.processGroupKill, true);
  assert.equal(linuxDefault.capabilities.posixRlimitMemory, false);
  assert.equal(linuxDefault.capabilities.osNetworkSandbox, false);
  assert.equal(linuxDefault.capabilities.osFilesystemSandbox, false);

  const linuxWrapper = probeIsolationBudget(
    { hasRlimitWrapper: true, requireMemoryRlimit: true },
    "linux",
  );
  assert.equal(linuxWrapper.status, "ENFORCED");
  assert.equal(linuxWrapper.capabilities.posixRlimitMemory, true);

  const linuxNoRlimit = probeIsolationBudget(
    { requireMemoryRlimit: true },
    "linux",
  );
  assert.equal(linuxNoRlimit.status, "UNSUPPORTED");
  assert.ok(linuxNoRlimit.reasons.includes("posix_rlimit_wrapper_unavailable"));

  const deniedNet = probeIsolationBudget(
    { requireNetworkIsolation: true },
    "linux",
  );
  assert.equal(deniedNet.status, "DENIED");
  assert.ok(deniedNet.reasons.includes("os_network_sandbox_unavailable"));

  const deniedFs = probeIsolationBudget(
    { requireFilesystemIsolation: true },
    "darwin",
  );
  assert.equal(deniedFs.status, "DENIED");
  assert.ok(deniedFs.reasons.includes("os_filesystem_sandbox_unavailable"));

  const win = probeIsolationBudget({}, "win32");
  assert.equal(win.status, "UNSUPPORTED");
  assert.equal(win.capabilities.processGroupKill, false);
});

test("classifyIsolationErrno distinguishes UNSUPPORTED from DENIED", () => {
  assert.equal(classifyIsolationErrno({ code: "ENOSYS" }), "UNSUPPORTED");
  assert.equal(classifyIsolationErrno({ code: "EINVAL" }), "UNSUPPORTED");
  assert.equal(classifyIsolationErrno({ code: "ENOTSUP" }), "UNSUPPORTED");
  assert.equal(classifyIsolationErrno({ code: "EPERM" }), "DENIED");
  assert.equal(classifyIsolationErrno({ code: "EACCES" }), "DENIED");
  assert.equal(classifyIsolationErrno(null), "DENIED");
});

test("terminateProcessGroup signals negative PID on POSIX and rejects unsafe PIDs", () => {
  const calls = [];
  const killFn = (pid, sig) => {
    calls.push([pid, sig]);
    return true;
  };
  assert.equal(terminateProcessGroup(4242, "SIGTERM", killFn, "linux"), true);
  assert.deepEqual(calls, [[-4242, "SIGTERM"]]);

  assert.equal(terminateProcessGroup(1, "SIGTERM", killFn, "linux"), false);
  assert.equal(terminateProcessGroup(0, "SIGTERM", killFn, "linux"), false);
  assert.equal(terminateProcessGroup(-5, "SIGTERM", killFn, "linux"), false);
  assert.equal(terminateProcessGroup(4242, "SIGTERM", killFn, "win32"), false);

  const esrchKill = () => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  };
  assert.equal(
    terminateProcessGroup(9999, "SIGKILL", esrchKill, "darwin"),
    true,
  );

  const epermKill = () => {
    throw Object.assign(new Error("nope"), { code: "EPERM" });
  };
  assert.equal(
    terminateProcessGroup(9999, "SIGKILL", epermKill, "darwin"),
    false,
  );
});
