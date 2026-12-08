import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { endianness, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { hostDirectory } from "../../dist/src/linux/client.js";
import {
  openLinuxWindow,
  openTargetUrl,
  resolveOpenMode,
} from "../../dist/src/linux/index.js";
import { HOST_VERSION } from "../../dist/src/linux/host-version.js";
import { runMain } from "../../dist/src/run.js";

const execFileAsync = promisify(execFile);
const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const fastOpenBin = join(pkgRoot, "dist", "out", "bin", "cairn-fast-open");
const x11HelperBin = join(pkgRoot, "dist", "out", "bin", "cairn-x11-helper");
const argbIconPath = join(pkgRoot, "dist", "out", "assets", "cairn-128.argb");

function fixture(spaces = [], options = {}) {
  const calls = [];
  const client = {
    headless: options.headless ?? true,
    chromeVersion: "158.0.8127.36",
    startedAt: Date.now() - 65_000,
    async call(method, spaceId, args) {
      if (method === "openWindow") {
        if (options.openWindow !== undefined) {
          calls.push({ method, spaceId, args });
          return typeof options.openWindow === "function"
            ? options.openWindow(args)
            : options.openWindow;
        }
        if (options.recordOpenWindow) {
          calls.push({ method, spaceId, args });
        }
        const error = new Error("unknown method: openWindow");
        error.error_code = "EGO_UNKNOWN_METHOD";
        throw error;
      }
      calls.push({ method, spaceId, args });
      if (method === "setTheme")
        return {
          mode: args[0],
          resolved: options.resolvedTheme ?? args[0],
          restarted: false,
        };
      if (method === "listTaskSpaces") return { taskSpaces: spaces };
      if (method === "createTaskSpace") {
        const isolation = args[1]?.isolation ?? "ephemeral";
        if (options.denyShared && isolation === "shared") {
          const error = new Error("shared isolation is disabled");
          error.error_code = "EGO_POLICY_DENIED";
          throw error;
        }
        return { id: 42, name: "Cairn", ownership: "agent", isolation };
      }
      if (method === "closeTaskSpace") return `${spaceId} task space closed.`;
      if (method === "openAppWindow") {
        if (options.openAppWindowError) throw options.openAppWindowError;
        return { targetId: "app-1", mode: "app" };
      }
      if (method === "createTab") return { targetId: "tab-1" };
      if (method === "listTabs") {
        if (options.tabsBySpace && spaceId in options.tabsBySpace)
          return { tabs: options.tabsBySpace[spaceId] };
        return {
          tabs: [
            { targetId: "tab-0", url: "about:blank" },
            { targetId: "tab-1", url: "about:blank", active: true },
          ],
        };
      }
      if (method === "cdp") return {};
      throw new Error(`unexpected ${method}`);
    },
    close() {
      calls.push({ method: "close" });
    },
  };
  return { calls, connect: async () => client };
}

test("open targets default to the Cairn home page and bare hosts get https", () => {
  assert.match(openTargetUrl(), /^file:\/\/.*\/assets\/home\.html$/);
  assert.match(openTargetUrl("  "), /^file:\/\/.*\/assets\/home\.html$/);
  assert.equal(openTargetUrl(undefined, { CAIRN_HOME: "0" }), "about:blank");
  assert.equal(openTargetUrl("  ", { CAIRN_HOME: "0" }), "about:blank");
  assert.equal(openTargetUrl("example.com"), "https://example.com");
  assert.equal(openTargetUrl("file:///tmp/x.html"), "file:///tmp/x.html");
  assert.equal(openTargetUrl("about:blank"), "about:blank");
});

test("home telemetry travels as query parameters", () => {
  const url = new URL(
    openTargetUrl(
      undefined,
      {},
      {
        chrome: "158.0.8127.36",
        sessions: 3,
        uptime: "00:01:05",
      },
    ),
  );
  assert.equal(url.searchParams.get("chrome"), "158.0.8127.36");
  assert.equal(url.searchParams.has("theme"), false);
  assert.equal(url.searchParams.get("sessions"), "3");
  assert.equal(url.searchParams.get("uptime"), "00:01:05");
  assert.equal(
    new URL(openTargetUrl(undefined, {}, { sessions: 1 })).search,
    "?sessions=1",
  );
  assert.equal(
    openTargetUrl(undefined, { CAIRN_HOME: "0" }, { sessions: 1 }),
    "about:blank",
  );
  assert.equal(
    openTargetUrl("example.com", {}, { sessions: 1 }),
    "https://example.com",
  );
});

test("open reuses the Cairn space and leaves the host running", async () => {
  const space = {
    id: 7,
    name: "Cairn",
    ownership: "agent",
    isolation: "shared",
  };
  const { calls, connect } = fixture([space]);
  const result = await openLinuxWindow("example.com", connect);
  assert.deepEqual(result, { url: "https://example.com", headless: true });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["listTaskSpaces", "createTab", "close"],
  );
  assert.deepEqual(calls[1], {
    method: "createTab",
    spaceId: 7,
    args: ["https://example.com"],
  });
});

test("open creates the task space and closes its placeholder tab", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-open-state-"));
  try {
    const { calls, connect } = fixture([
      { id: 9, name: "Cairn", ownership: "user" },
    ]);
    await openLinuxWindow(undefined, connect, {
      EGO_LINUX_STATE_DIR: directory,
    });
    assert.deepEqual(
      calls.map((call) => call.method),
      [
        "listTaskSpaces",
        "createTaskSpace",
        "createTab",
        "listTabs",
        "cdp",
        "close",
      ],
    );
    assert.match(calls[2].args[0], /^file:\/\/.*\/assets\/home\.html\?/);
    const home = new URL(calls[2].args[0]);
    assert.equal(home.searchParams.get("chrome"), "158.0.8127.36");
    assert.match(home.searchParams.get("theme"), /^(light|dark)$/);
    assert.equal(home.searchParams.get("sessions"), "2");
    assert.match(home.searchParams.get("uptime"), /^\d{2}:\d{2}:\d{2}$/);
    assert.deepEqual(calls[1].args, [
      "Cairn",
      { isolation: "shared", deferInitialTab: true },
    ]);
    assert.deepEqual(calls[4].args, [
      { method: "Target.closeTarget", params: { targetId: "tab-0" } },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("open applies CAIRN_THEME to an already-running host", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow("example.com", connect, { CAIRN_THEME: "light" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["setTheme", "listTaskSpaces", "createTab", "close"],
  );
  assert.deepEqual(calls[0].args, ["light"]);
});

test("CAIRN_THEME also seeds the home page so both shells agree", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow(undefined, connect, { CAIRN_THEME: "dark" });
  assert.deepEqual(calls[0], {
    method: "setTheme",
    spaceId: null,
    args: ["dark"],
  });
  const home = new URL(calls[2].args[0]);
  assert.equal(home.searchParams.get("theme"), "dark");
  assert.equal(home.hash, "");
});

test("CAIRN_THEME supports curated themes like aurora end-to-end", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow(undefined, connect, { CAIRN_THEME: "aurora" });
  assert.deepEqual(calls[0], {
    method: "setTheme",
    spaceId: null,
    args: ["aurora"],
  });
  const home = new URL(calls[2].args[0]);
  assert.equal(home.searchParams.get("theme"), "aurora");
  assert.equal(home.hash, "");
});

test("open propagates aurora/amber resolved theme from setTheme into the home URL", async () => {
  for (const resolvedTheme of ["aurora", "amber"]) {
    const { calls, connect } = fixture(
      [{ id: 7, name: "Cairn", ownership: "agent", isolation: "shared" }],
      { resolvedTheme },
    );
    await openLinuxWindow(undefined, connect, { CAIRN_THEME: "system" });
    assert.deepEqual(calls[0], {
      method: "setTheme",
      spaceId: null,
      args: ["system"],
    });
    const home = new URL(calls[2].args[0]);
    assert.equal(home.searchParams.get("theme"), resolvedTheme);
  }
});

test("open seeds the resolved theme even without CAIRN_THEME", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-open-state-"));
  try {
    const { calls, connect } = fixture([
      { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
    ]);
    await openLinuxWindow(undefined, connect, {
      EGO_LINUX_STATE_DIR: directory,
    });
    const home = new URL(calls[1].args[0]);
    assert.match(home.searchParams.get("theme"), /^(light|dark)$/);
    assert.equal(home.hash, "");
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("open keeps existing tabs when the space is reused", async () => {
  const { calls, connect } = fixture([
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ]);
  await openLinuxWindow("about:blank", connect);
  assert.ok(!calls.some((call) => call.method === "listTabs"));
});

test("open falls back cleanly to ephemeral when EGO_POLICY_DENIED is returned", async () => {
  const { calls, connect } = fixture([], { denyShared: true });
  await openLinuxWindow("example.com", connect);
  assert.deepEqual(
    calls.map((call) => call.method),
    [
      "listTaskSpaces",
      "createTaskSpace",
      "createTaskSpace",
      "createTab",
      "listTabs",
      "cdp",
      "close",
    ],
  );
  assert.deepEqual(calls[1].args, [
    "Cairn",
    { isolation: "shared", deferInitialTab: true },
  ]);
  assert.deepEqual(calls[2].args, ["Cairn"]);
  assert.equal(calls[3].spaceId, 42);

  const legacy = {
    id: 5,
    name: "Cairn",
    ownership: "agent",
    isolation: "ephemeral",
  };
  const reused = fixture([legacy], { denyShared: true });
  await openLinuxWindow("example.com", reused.connect);
  assert.deepEqual(
    reused.calls.map((call) => call.method),
    ["listTaskSpaces", "createTaskSpace", "createTab", "close"],
  );
  assert.equal(reused.calls[2].spaceId, 5);
});

test("open migrates a legacy ephemeral Cairn space to shared when empty", async () => {
  const legacy = {
    id: 5,
    name: "Cairn",
    ownership: "agent",
    isolation: "ephemeral",
  };
  const { calls, connect } = fixture([legacy], {
    tabsBySpace: {
      5: [{ targetId: "legacy-0", url: "about:blank" }],
    },
  });
  await openLinuxWindow(undefined, connect);
  assert.deepEqual(
    calls.map((call) => call.method),
    [
      "listTaskSpaces",
      "createTaskSpace",
      "listTabs",
      "closeTaskSpace",
      "createTab",
      "listTabs",
      "cdp",
      "close",
    ],
  );
  assert.deepEqual(calls[1].args, [
    "Cairn",
    { isolation: "shared", deferInitialTab: true },
  ]);
  assert.equal(calls[2].spaceId, 5);
  assert.equal(calls[3].spaceId, 5);
  assert.equal(calls[4].spaceId, 42);
  const home = new URL(calls[4].args[0]);
  assert.equal(home.searchParams.get("sessions"), "1");
});

test("open keeps a legacy ephemeral Cairn space if it still has user tabs", async () => {
  const legacy = {
    id: 5,
    name: "Cairn",
    ownership: "agent",
    isolation: "ephemeral",
  };
  const { calls, connect } = fixture([legacy], {
    tabsBySpace: {
      5: [{ targetId: "legacy-1", url: "https://example.com" }],
    },
  });
  await openLinuxWindow(undefined, connect);
  assert.ok(!calls.some((call) => call.method === "closeTaskSpace"));
  const createTabCall = calls.find((call) => call.method === "createTab");
  assert.equal(createTabCall.spaceId, 42);
  const home = new URL(createTabCall.args[0]);
  assert.equal(home.searchParams.get("sessions"), "2");
});

test("theme prints the stored mode and rejects unknown modes", async () => {
  const previous = process.env.EGO_LINUX_STATE_DIR;
  const directory = await mkdtemp(join(tmpdir(), "cairn-theme-cli-"));
  process.env.EGO_LINUX_STATE_DIR = directory;
  try {
    let stdout = "";
    let stderr = "";
    const sink = {
      stdout: {
        write(chunk) {
          stdout += chunk;
        },
      },
      stderr: {
        write(chunk) {
          stderr += chunk;
        },
      },
    };
    assert.equal(await runMain({ argv: ["theme"], ...sink, stdinText: "" }), 0);
    assert.match(stdout, /^theme: system \(resolved (light|dark)\)\n$/);

    assert.equal(
      await runMain({ argv: ["theme", "aurora"], ...sink, stdinText: "" }),
      0,
    );
    assert.match(stdout, /theme: aurora \(resolved aurora\)/);

    assert.equal(
      await runMain({ argv: ["theme", "sepia"], ...sink, stdinText: "" }),
      2,
    );
    assert.match(
      stderr,
      /theme must be one of system, dark, light, aurora, amber, crimson, paper/,
    );
  } finally {
    if (previous === undefined) delete process.env.EGO_LINUX_STATE_DIR;
    else process.env.EGO_LINUX_STATE_DIR = previous;
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("open rejects extra arguments before starting a host", async () => {
  let stderr = "";
  const code = await runMain({
    argv: ["open", "a", "b"],
    stdout: { write() {} },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    stdinText: "",
  });
  assert.equal(code, 2);
  assert.match(stderr, /cairn open \[URL\]/);
});

test("resolveOpenMode honors CAIRN_OPEN_MODE > EGO_OPEN_MODE > auto", () => {
  assert.equal(resolveOpenMode({}), "auto");
  assert.equal(resolveOpenMode({ EGO_OPEN_MODE: "app" }), "app");
  assert.equal(
    resolveOpenMode({ CAIRN_OPEN_MODE: "browser", EGO_OPEN_MODE: "app" }),
    "browser",
  );
  assert.equal(resolveOpenMode({ CAIRN_OPEN_MODE: "invalid" }), "auto");
});

test("headed open defaults to browser window and routes explicit app mode to openAppWindow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-open-headed-"));
  const shared = [
    { id: 7, name: "Cairn", ownership: "agent", isolation: "shared" },
  ];
  try {
    const homeAuto = fixture(shared, { headless: false });
    await openLinuxWindow(undefined, homeAuto.connect, {
      EGO_LINUX_STATE_DIR: directory,
    });
    const autoTabCall = homeAuto.calls.find((c) => c.method === "createTab");
    assert.ok(autoTabCall);
    assert.equal(new URL(autoTabCall.args[0]).searchParams.has("shell"), false);
    assert.ok(!homeAuto.calls.some((c) => c.method === "openAppWindow"));

    const homeBrowser = fixture(shared, { headless: false });
    await openLinuxWindow(undefined, homeBrowser.connect, {
      EGO_LINUX_STATE_DIR: directory,
      CAIRN_OPEN_MODE: "browser",
    });
    const tabCall = homeBrowser.calls.find((c) => c.method === "createTab");
    assert.ok(tabCall);
    assert.equal(new URL(tabCall.args[0]).searchParams.has("shell"), false);
    assert.ok(!homeBrowser.calls.some((c) => c.method === "openAppWindow"));

    const homeApp = fixture(shared, { headless: false });
    await openLinuxWindow(undefined, homeApp.connect, {
      EGO_LINUX_STATE_DIR: directory,
      CAIRN_OPEN_MODE: "app",
    });
    const appCall = homeApp.calls.find((c) => c.method === "openAppWindow");
    assert.ok(appCall);
    assert.equal(new URL(appCall.args[0]).searchParams.get("shell"), "app");

    const extAuto = fixture(shared, { headless: false });
    await openLinuxWindow("example.com", extAuto.connect, {
      EGO_LINUX_STATE_DIR: directory,
    });
    assert.deepEqual(
      extAuto.calls.filter((c) => c.method === "createTab").map((c) => c.args),
      [["https://example.com"]],
    );

    const extApp = fixture(shared, { headless: false });
    await openLinuxWindow("example.com", extApp.connect, {
      EGO_LINUX_STATE_DIR: directory,
      CAIRN_OPEN_MODE: "app",
    });
    assert.deepEqual(
      extApp.calls
        .filter((c) => c.method === "openAppWindow")
        .map((c) => c.args),
      [["https://example.com"]],
    );

    const oldHostErr = Object.assign(new Error("unknown method"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
    const fallback = fixture(shared, {
      headless: false,
      openAppWindowError: oldHostErr,
    });
    await openLinuxWindow(undefined, fallback.connect, {
      EGO_LINUX_STATE_DIR: directory,
      CAIRN_OPEN_MODE: "app",
    });
    assert.deepEqual(
      fallback.calls.map((c) => c.method),
      ["listTaskSpaces", "openAppWindow", "createTab", "close"],
    );
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("openLinuxWindow uses openWindow RPC fast path and falls back on EGO_UNKNOWN_METHOD", async () => {
  const fast = fixture([], {
    headless: false,
    openWindow: (args) => ({
      url: args[0].url ?? "file:///home.html",
      headless: false,
      mode: "app",
    }),
  });
  const res = await openLinuxWindow(
    "example.com",
    fast.connect,
    {
      CAIRN_OPEN_MODE: "app",
      CAIRN_HOME: "0",
      CAIRN_WINDOW_ICON: "0",
      DISPLAY: ":99",
      DESKTOP_STARTUP_ID: "cairn-1_TIME1234",
      CAIRN_THEME: "aurora",
    },
    { newWindow: true },
  );
  assert.deepEqual(res, { url: "example.com", headless: false });
  assert.deepEqual(
    fast.calls.map((c) => c.method),
    ["openWindow", "close"],
  );
  assert.deepEqual(fast.calls[0].args, [
    {
      url: "example.com",
      newWindow: true,
      mode: "app",
      homeDisabled: true,
      iconDisabled: true,
      display: ":99",
      startupId: "cairn-1_TIME1234",
      themeRequested: "aurora",
      theme: "aurora",
    },
  ]);

  const compat = fixture(
    [{ id: 7, name: "Cairn", ownership: "agent", isolation: "shared" }],
    { recordOpenWindow: true },
  );
  const compatRes = await openLinuxWindow("example.com", compat.connect);
  assert.deepEqual(compatRes, { url: "https://example.com", headless: true });
  assert.deepEqual(
    compat.calls.map((c) => c.method),
    ["openWindow", "listTaskSpaces", "createTab", "close"],
  );
});

test("cairn open rejects --browser + --app conflict even with --new-window", async () => {
  let stderr = "";
  const code = await runMain({
    argv: ["open", "--new-window", "--browser", "--app"],
    stdout: { write() {} },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    stdinText: "",
  });
  assert.equal(code, 2);
  assert.match(
    stderr,
    /cairn open \[URL\] \[--browser\|--app\] \[--new-window\]/,
  );
});

test("native binaries and baked cairn-128.argb icon are built cleanly", async () => {
  const fastStat = await stat(fastOpenBin);
  assert.ok(fastStat.isFile());
  assert.ok(fastStat.size < 20480, `expected <20KB, got ${fastStat.size}`);
  assert.ok((fastStat.mode & 0o111) !== 0);

  const helperStat = await stat(x11HelperBin);
  assert.ok(helperStat.isFile());
  assert.ok((helperStat.mode & 0o111) !== 0);

  const argb = await readFile(argbIconPath);
  assert.equal(argb.length, (2 + 128 * 128) * 4);
  const readU32 =
    endianness() === "BE"
      ? (off) => argb.readUInt32BE(off)
      : (off) => argb.readUInt32LE(off);
  assert.equal(readU32(0), 128);
  assert.equal(readU32(4), 128);
});

test("cairn-fast-open falls back cleanly on missing socket and succeeds against mock host.sock", async () => {
  const work = await mkdtemp(join(tmpdir(), "cairn-fast-open-"));
  const fallbackScript = join(work, "fallback.mjs");
  await writeFile(
    fallbackScript,
    'process.stdout.write("FB:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n',
    "utf8",
  );

  try {
    const missingEnv = {
      PATH: process.env.PATH ?? "",
      DISPLAY: ":99",
      CAIRN_LINUX_STATE_DIR: join(work, "missing-state"),
      CAIRN_NODE_BIN: process.execPath,
      CAIRN_CLI_JS: fallbackScript,
    };
    const fbMissing = await execFileAsync(
      fastOpenBin,
      ["open", "--new-window", "--app", "example.com"],
      { env: missingEnv },
    );
    assert.equal(fbMissing.stderr, "");
    assert.equal(
      fbMissing.stdout,
      'FB:["open","--new-window","--app","example.com"]\n',
    );

    const hostDir = join(work, "state", "7a07dcbada7a");
    await mkdir(hostDir, { recursive: true, mode: 0o700 });
    await chmod(hostDir, 0o700);
    const sockPath = join(hostDir, "host.sock");

    const received = [];
    let headlessReply = false;
    const server = createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          received.push(msg);
          if (msg.method === "hello") {
            conn.write(
              JSON.stringify({
                id: msg.id,
                result: {
                  instanceId: "mock-1",
                  hostVersion: HOST_VERSION,
                  headless: headlessReply,
                },
              }) + "\n",
            );
          } else if (msg.method === "openWindow") {
            conn.write(
              JSON.stringify({
                id: msg.id,
                result: {
                  url: 'https://example.com/?q="a"\\b',
                  headless: false,
                  mode: msg.args[0].mode,
                },
              }) + "\n",
            );
          }
        }
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));

    try {
      const okEnv = {
        PATH: process.env.PATH ?? "",
        DISPLAY: ":99",
        DESKTOP_STARTUP_ID: "cairn-desktop_TIME4242",
        CAIRN_HOME: "0",
        CAIRN_WINDOW_ICON: "0",
        CAIRN_LINUX_STATE_DIR: join(work, "state"),
        CAIRN_NODE_BIN: process.execPath,
        CAIRN_CLI_JS: fallbackScript,
      };
      const okRes = await execFileAsync(
        fastOpenBin,
        ["open", "--new-window", "--app", "example.com"],
        { env: okEnv },
      );
      assert.equal(okRes.stderr, "");
      assert.equal(okRes.stdout, 'Opened https://example.com/?q="a"\\b\n');
      assert.equal(received.length, 2);
      assert.equal(received[0].method, "hello");
      assert.equal(received[1].method, "openWindow");
      assert.deepEqual(received[1].args, [
        {
          url: "example.com",
          newWindow: true,
          mode: "app",
          homeDisabled: true,
          iconDisabled: true,
          display: ":99",
          startupId: "cairn-desktop_TIME4242",
        },
      ]);

      received.length = 0;
      const noUrlRes = await execFileAsync(fastOpenBin, ["open"], {
        env: okEnv,
      });
      assert.equal(noUrlRes.stderr, "");
      assert.equal(received[1].method, "openWindow");
      assert.equal(received[1].args[0].url, undefined);
      assert.equal(received[1].args[0].newWindow, true);

      received.length = 0;
      const focusRes = await execFileAsync(fastOpenBin, ["open", "--focus"], {
        env: okEnv,
      });
      assert.equal(focusRes.stderr, "");
      assert.equal(received[1].method, "openWindow");
      assert.equal(received[1].args[0].url, undefined);
      assert.equal(received[1].args[0].newWindow, false);

      const conflictRes = await execFileAsync(
        fastOpenBin,
        ["open", "--new-window", "--focus"],
        { env: okEnv },
      );
      assert.equal(
        conflictRes.stdout,
        'FB:["open","--new-window","--focus"]\n',
      );

      // Falls back cleanly when host reports headless=true or CAIRN_THEME is set.
      headlessReply = true;
      const fbHeadless = await execFileAsync(fastOpenBin, ["open"], {
        env: okEnv,
      });
      assert.equal(fbHeadless.stdout, 'FB:["open"]\n');

      headlessReply = false;
      const fbTheme = await execFileAsync(fastOpenBin, ["open"], {
        env: { ...okEnv, CAIRN_THEME: "light" },
      });
      assert.equal(fbTheme.stdout, 'FB:["open"]\n');

      const fbEngineArg = await execFileAsync(
        fastOpenBin,
        ["open", "--engine=chrome", "example.com"],
        { env: okEnv },
      );
      assert.equal(
        fbEngineArg.stdout,
        'FB:["open","--engine=chrome","example.com"]\n',
      );

      const fbShellEnv = await execFileAsync(fastOpenBin, ["open"], {
        env: { ...okEnv, CAIRN_SHELL: "chrome" },
      });
      assert.equal(fbShellEnv.stdout, 'FB:["open"]\n');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
});

test("cairn open validates --engine flag values", async () => {
  let stderr = "";
  const code = await runMain({
    argv: ["open", "--engine=bogus"],
    stdout: { write() {} },
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    stdinText: "",
  });
  assert.equal(code, 2);
  assert.match(stderr, /\[--engine=native\|chrome\]/);
});

test("cairn-fast-open cold-starts host.js directly with CAIRN_BOOT_URL and --engine=native", async () => {
  const work = await mkdtemp(join(tmpdir(), "cairn-fast-cold-"));
  const indexScript = join(work, "index.js");
  const hostScript = join(work, "host.js");
  const envLog = join(work, "host-env.json");
  await writeFile(join(work, "package.json"), '{"type":"module"}\n', "utf8");
  await writeFile(
    indexScript,
    'process.stdout.write("FB:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n',
    "utf8",
  );
  await writeFile(
    hostScript,
    `import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  bootUrl: process.env.CAIRN_BOOT_URL ?? null,
  shell: process.env.CAIRN_SHELL ?? null,
  dir,
}));
const server = createServer((conn) => {
  let buf = "";
  conn.setEncoding("utf8");
  conn.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      if (msg.method === "hello") {
        conn.write(JSON.stringify({ id: msg.id, result: { instanceId: "cold-1", hostVersion: ${JSON.stringify(HOST_VERSION)}, headless: false } }) + "\\n");
      } else if (msg.method === "openWindow") {
        conn.write(JSON.stringify({ id: msg.id, result: { url: msg.args[0]?.url || "file:///home.html", headless: false, mode: "browser" } }) + "\\n");
        setTimeout(() => process.exit(0), 20);
      }
    }
  });
});
server.listen(join(dir, "host.sock"));
`,
    "utf8",
  );

  try {
    const state1 = join(work, "state-home");
    const res1 = await execFileAsync(fastOpenBin, ["open", "--engine=native"], {
      env: {
        PATH: process.env.PATH ?? "",
        DISPLAY: ":99",
        CAIRN_LINUX_STATE_DIR: state1,
        CAIRN_NODE_BIN: process.execPath,
        CAIRN_CLI_JS: indexScript,
      },
    });
    assert.equal(res1.stderr, "");
    assert.equal(res1.stdout, "Opened file:///home.html\n");
    const recorded1 = JSON.parse(await readFile(envLog, "utf8"));
    assert.equal(recorded1.bootUrl, "__home__");
    assert.equal(recorded1.shell, "native");
    assert.equal(recorded1.dir, join(state1, "7a07dcbada7a"));

    const state2 = join(work, "state-url");
    const res2 = await execFileAsync(
      fastOpenBin,
      ["open", "https://example.com/boot"],
      {
        env: {
          PATH: process.env.PATH ?? "",
          DISPLAY: ":99",
          CAIRN_LINUX_STATE_DIR: state2,
          CAIRN_NODE_BIN: process.execPath,
          CAIRN_CLI_JS: indexScript,
        },
      },
    );
    assert.equal(res2.stderr, "");
    assert.equal(res2.stdout, "Opened https://example.com/boot\n");
    const recorded2 = JSON.parse(await readFile(envLog, "utf8"));
    assert.equal(recorded2.bootUrl, "https://example.com/boot");
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
});

test("cairn open defaults no-URL to newWindow, supports --focus, keeps URL in tab, and rejects --new-window --focus", async () => {
  for (const argv of [
    ["open", "--new-window", "--focus"],
    ["open", "--focus", "--new-window"],
  ]) {
    let stderr = "";
    const code = await runMain({
      argv,
      stdout: { write() {} },
      stderr: {
        write(chunk) {
          stderr += chunk;
        },
      },
      stdinText: "",
    });
    assert.equal(code, 2);
    assert.match(
      stderr,
      /cairn open \[URL\] \[--browser\|--app\] \[--new-window\] \[--focus\]/,
    );
  }

  const work = await mkdtemp(join(tmpdir(), "cairn-open-cli-flags-"));
  const prevCairnState = process.env.CAIRN_LINUX_STATE_DIR;
  const prevEgoState = process.env.EGO_LINUX_STATE_DIR;
  process.env.CAIRN_LINUX_STATE_DIR = join(work, "state");
  process.env.EGO_LINUX_STATE_DIR = join(work, "state");
  const hostDir = hostDirectory(process.env);
  await mkdir(hostDir, { recursive: true, mode: 0o700 });
  const sockPath = join(hostDir, "host.sock");

  const openCalls = [];
  const server = createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        if (msg.method === "hello") {
          conn.write(
            JSON.stringify({
              id: msg.id,
              result: {
                instanceId: "mock-cli",
                hostVersion: HOST_VERSION,
                headless: false,
              },
            }) + "\n",
          );
        } else if (msg.method === "openWindow") {
          openCalls.push(msg.args[0]);
          conn.write(
            JSON.stringify({
              id: msg.id,
              result: {
                url: msg.args[0]?.url ?? "file:///home.html",
                headless: false,
                mode: "browser",
              },
            }) + "\n",
          );
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));

  try {
    let stdout = "";
    const sink = {
      stdout: {
        write(chunk) {
          stdout += chunk;
        },
      },
      stderr: { write() {} },
      stdinText: "",
    };

    assert.equal(await runMain({ argv: ["open"], ...sink }), 0);
    assert.equal(await runMain({ argv: ["open", "--focus"], ...sink }), 0);
    assert.equal(
      await runMain({ argv: ["open", "https://example.com"], ...sink }),
      0,
    );

    assert.equal(openCalls.length, 3);
    assert.equal(openCalls[0].url, undefined);
    assert.equal(openCalls[0].newWindow, true);
    assert.equal(openCalls[1].url, undefined);
    assert.equal(openCalls[1].newWindow, false);
    assert.equal(openCalls[2].url, "https://example.com");
    assert.equal(openCalls[2].newWindow, false);
    assert.match(stdout, /Opened file:\/\/\/home\.html/);
    assert.match(stdout, /Opened https:\/\/example\.com/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevCairnState === undefined) delete process.env.CAIRN_LINUX_STATE_DIR;
    else process.env.CAIRN_LINUX_STATE_DIR = prevCairnState;
    if (prevEgoState === undefined) delete process.env.EGO_LINUX_STATE_DIR;
    else process.env.EGO_LINUX_STATE_DIR = prevEgoState;
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
});
