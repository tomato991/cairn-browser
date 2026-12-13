// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
import assert from "node:assert/strict";
import { createConnection, createServer } from "node:net";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertHeadedDisplay,
  connectHost,
  hostDirectory,
  hostKey,
  LinuxClient,
} from "../../dist/src/linux/client.js";

test("headed startup requires X11/Wayland on Linux but not on macOS", () => {
  const env = { EGO_LINUX_HEADLESS: "0", DISPLAY: "", WAYLAND_DISPLAY: "" };
  assert.throws(() => assertHeadedDisplay(env, "linux"), {
    message:
      "Headed Linux Chrome requires DISPLAY or WAYLAND_DISPLAY; run from a desktop session or set EGO_LINUX_HEADLESS=1 for headless mode (without handoff)",
  });
  assert.doesNotThrow(() => assertHeadedDisplay(env, "darwin"));
  assert.doesNotThrow(() =>
    assertHeadedDisplay({ ...env, DISPLAY: ":1" }, "linux"),
  );
  assert.doesNotThrow(() =>
    assertHeadedDisplay({ ...env, WAYLAND_DISPLAY: "w" }, "linux"),
  );
});

test("macOS host keys are display-independent and isolate headless hosts", () => {
  const env = {
    EGO_LINUX_STATE_DIR: "/tmp/cairn",
    CAIRN_CHROME_BIN: "/Applications/A B",
  };
  const key = hostKey(env, "darwin");
  assert.match(key, /^[a-f0-9]{12}$/);
  assert.equal(
    hostDirectory(env, "darwin"),
    join(env.EGO_LINUX_STATE_DIR, key),
  );
  assert.equal(key, hostKey({ ...env, DISPLAY: ":1" }, "darwin"));
  assert.notEqual(key, hostKey({ ...env, CAIRN_HEADLESS: "1" }, "darwin"));
  assert.notEqual(
    key,
    hostKey({ ...env, CAIRN_CHROME_BIN: "/Applications/C" }, "darwin"),
  );
});

test("headed Linux startup without a display fails before starting a host", async () => {
  const root = await mkdtemp(join(tmpdir(), "ego-no-display-"));
  const originalEnv = process.env;
  process.env = {
    ...originalEnv,
    EGO_LINUX_STATE_DIR: root,
    EGO_LINUX_HEADLESS: "0",
    CAIRN_HEADLESS: "0",
    DISPLAY: "",
    WAYLAND_DISPLAY: "",
  };
  try {
    await assert.rejects(
      connectHost(true, process.env, "linux"),
      /DISPLAY or WAYLAND_DISPLAY.*EGO_LINUX_HEADLESS=1/,
    );
    assert.deepEqual(await readdir(hostDirectory(process.env, "linux")), []);
  } finally {
    process.env = originalEnv;
    await rm(root, { recursive: true, force: true });
  }
});

test("an unrelated host disconnect keeps its transport error", async () => {
  const root = await mkdtemp(join(tmpdir(), "ego-disconnect-"));
  const server = createServer((socket) =>
    socket.once("data", () => socket.destroy()),
  );
  let client;
  try {
    await new Promise((resolve) =>
      server.listen(join(root, "host.sock"), resolve),
    );
    client = new LinuxClient(createConnection(join(root, "host.sock")));
    await assert.rejects(client.call("hello"), {
      error_code: "EGO_TASK_HOST_DISCONNECTED",
      message: "Linux host disconnected",
    });
  } finally {
    client?.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("host key tracks binary, mode and explicit proxy but not the display", async () => {
  const base = { DISPLAY: ":1" };
  assert.equal(hostKey(base), hostKey({ DISPLAY: ":99" }));
  assert.equal(
    hostKey(base),
    hostKey({ ...base, WAYLAND_DISPLAY: "wayland-0" }),
  );
  assert.notEqual(hostKey(base, "linux"), hostKey({}, "linux"));
  assert.notEqual(hostKey(base), hostKey({ ...base, EGO_CHROME_PROXY: "off" }));
  assert.notEqual(
    hostKey(base),
    hostKey({ ...base, EGO_CHROME_BIN: "/usr/bin/google-chrome" }),
  );
  assert.notEqual(hostKey(base), hostKey({ ...base, CAIRN_SHELL: "chrome" }));
  assert.equal(hostKey(base), hostKey({ ...base, CAIRN_SHELL: "native" }));
});

test("stopAllHosts stops every host and removes a crashed socket", async () => {
  const { stopAllHosts } = await import("../../dist/src/linux/client.js");
  const root = await mkdtemp(join(tmpdir(), "ego-stopall-"));
  const stopped = new Set();
  const servers = [];
  const listenHost = async (name) => {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (text) => {
        const request = JSON.parse(text.trim());
        stopped.add(name);
        if (request.method === "stop")
          socket.end(JSON.stringify({ id: request.id, result: {} }) + "\n");
        else
          socket.write(JSON.stringify({ id: request.id, result: {} }) + "\n");
      });
    });
    await new Promise((resolve) =>
      server.listen(join(directory, "host.sock"), resolve),
    );
    servers.push(server);
  };
  try {
    await listenHost("a");
    await listenHost("b");
    // A listener that dies without cleanup leaves a socket file that refuses.
    const crashed = join(root, "c");
    await mkdir(crashed, { recursive: true, mode: 0o700 });
    const socketPath = join(crashed, "host.sock");
    const child = spawn(process.execPath, [
      "-e",
      `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`,
    ]);
    await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(await stopAllHosts({ EGO_LINUX_STATE_DIR: root }), 2);
    assert.deepEqual([...stopped].sort(), ["a", "b"]);
    await assert.rejects(lstat(socketPath));
  } finally {
    for (const server of servers)
      await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("an outdated host is stopped before a restart is attempted", async () => {
  const root = await mkdtemp(join(tmpdir(), "ego-version-"));
  const originalEnv = process.env;
  process.env = {
    ...originalEnv,
    EGO_LINUX_STATE_DIR: root,
    EGO_LINUX_HEADLESS: "",
    DISPLAY: ":1",
    WAYLAND_DISPLAY: "",
  };
  const { hostDirectory, HOST_VERSION, connectHost } =
    await import("../../dist/src/linux/client.js");
  const directory = hostDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const socketPath = join(directory, "host.sock");
  let stopRequested = false;
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (text) => {
      const request = JSON.parse(text.trim());
      if (request.method === "hello")
        socket.write(
          JSON.stringify({
            id: request.id,
            result: { instanceId: "old", hostVersion: "0" },
          }) + "\n",
        );
      else if (request.method === "stop") {
        stopRequested = true;
        socket.end(JSON.stringify({ id: request.id, result: {} }) + "\n", () =>
          server.close(() => unlink(socketPath).catch(() => {})),
        );
      }
    });
  });
  try {
    await new Promise((resolve) => server.listen(socketPath, resolve));
    await assert.rejects(connectHost(false), {
      error_code: "EGO_TASK_HOST_DISCONNECTED",
    });
    assert.equal(stopRequested, true);
    assert.notEqual(HOST_VERSION, "0");
  } finally {
    process.env = originalEnv;
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
