import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:net";
import * as launcher from "../../dist/src/linux/launcher.js";
import {
  BUNDLED_CHROME_PATH,
  CHROME_DECLUTTER_PREFS,
  cftChromeCandidates,
  chromeArguments,
  chromeSpawnEnv,
  classifyChromeBinary,
  clearStaleSingleton,
  declutterEnabled,
  defaultProfileDirName,
  detectChromeMajorVersion,
  detectGtkFlag,
  detectLocalProxy,
  discoverTrustedSystemBrowser,
  ensureCompatibleProfileDir,
  findBundledChrome,
  findChrome,
  findNativeShell,
  forceBundledChrome,
  isBundledChromeBinary,
  launchChrome,
  launchTrustedChrome,
  loadThemeViaCdp,
  needsProxyDetection,
  openChromeAppWindow,
  preferCft,
  prepareTrustedChromeProfile,
  proxyCandidates,
  resolveBootUrl,
  resolveHeadless,
  resolveProxyArgs,
  resolveShellEngine,
  sanitizeNativeShellA11yEnv,
  seedChromePreferences,
  shouldLoadThemeViaCdp,
  trustedChromeArguments,
  trustedChromeSpawnEnv,
  useBundledChrome,
} from "../../dist/src/linux/launcher.js";

async function makeExecutable(root, relative) {
  const file = join(root, relative);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "#!/bin/sh\nexit 0\n");
  await chmod(file, 0o755);
  return file;
}

test("explicit proxy switches win over proxy variables", () => {
  const env = {
    EGO_CHROME_PROXY: "off",
    https_proxy: "http://127.0.0.1:7890",
  };
  assert.deepEqual(resolveProxyArgs(env), ["--no-proxy-server"]);
  assert.deepEqual(resolveProxyArgs({ EGO_CHROME_PROXY: "system" }), []);
  assert.deepEqual(resolveProxyArgs({}), []);
});

test("proxy variables are consulted in order and mapped to Chrome flags", () => {
  assert.deepEqual(resolveProxyArgs({ https_proxy: "http://a:1" }), [
    "--proxy-server=http://a:1",
    "--proxy-bypass-list=<-loopback>;localhost;127.0.0.1;::1;192.168.0.0/16;10.0.0.0/8;172.16.0.0/12;*.local",
  ]);
  assert.deepEqual(
    resolveProxyArgs({
      HTTPS_PROXY: "http://a:2",
      http_proxy: "http://b:1",
    })[0],
    "--proxy-server=http://a:2",
  );
  assert.deepEqual(
    resolveProxyArgs({
      http_proxy: "http://b:1",
      all_proxy: "socks5://c:1",
    })[0],
    "--proxy-server=http://b:1",
  );
  assert.equal(
    resolveProxyArgs({ ALL_PROXY: "socks5://c:1" })[0],
    "--proxy-server=socks5://c:1",
  );
});

test("socks5h is downgraded and pac+ selects a PAC URL", () => {
  assert.deepEqual(
    resolveProxyArgs({ EGO_CHROME_PROXY: "socks5h://127.0.0.1:7899" })[0],
    "--proxy-server=socks5://127.0.0.1:7899",
  );
  assert.deepEqual(
    resolveProxyArgs({
      EGO_CHROME_PROXY: "pac+http://127.0.0.1:8765/proxy.pac",
    }),
    ["--proxy-pac-url=http://127.0.0.1:8765/proxy.pac"],
  );
});

test("bypass entries merge with the loopback defaults", () => {
  assert.deepEqual(
    resolveProxyArgs({
      EGO_CHROME_PROXY: "http://127.0.0.1:7890",
      EGO_CHROME_PROXY_BYPASS: "*.example.com, 10.0.0.1,localhost",
    })[1],
    "--proxy-bypass-list=<-loopback>;localhost;127.0.0.1;::1;192.168.0.0/16;10.0.0.0/8;172.16.0.0/12;*.local;*.example.com;10.0.0.1",
  );
});

test("a configured locale also sets the browser lang", () => {
  const args = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
    EGO_BROWSER_LOCALE: "zh-CN",
  });
  assert.ok(args.includes("--lang=zh-CN"));
  assert.ok(
    !chromeArguments("/tmp/p", true, { EGO_LINUX_HEADLESS: "1" }).includes(
      "--lang=zh-CN",
    ),
  );
});

test("headless detection follows the override and the display", () => {
  assert.equal(resolveHeadless({ DISPLAY: ":1" }), false);
  assert.equal(resolveHeadless({ WAYLAND_DISPLAY: "wayland-0" }), false);
  assert.equal(resolveHeadless({}, "linux"), true);
  assert.equal(resolveHeadless({ EGO_LINUX_HEADLESS: "0" }, "linux"), false);
  assert.equal(resolveHeadless({}, "darwin"), false);
  assert.equal(resolveHeadless({ EGO_LINUX_HEADLESS: "0" }, "darwin"), false);
  for (const platform of ["darwin", "linux"]) {
    for (const key of ["CAIRN_HEADLESS", "EGO_LINUX_HEADLESS"]) {
      assert.equal(
        resolveHeadless({ [key]: "1", DISPLAY: ":1" }, platform),
        true,
      );
    }
  }
  assert.equal(
    resolveHeadless({ EGO_LINUX_HEADLESS: "0", DISPLAY: ":1" }),
    false,
  );
  assert.equal(
    resolveHeadless({ EGO_LINUX_HEADLESS: "1", DISPLAY: ":1" }),
    true,
  );
});

test("Darwin removes Linux Ozone and X11 class flags from both launch modes", () => {
  for (const headless of [true, false]) {
    const args = (platform) =>
      chromeArguments("/tmp/p", headless, {}, null, { platform });
    const linux = args("linux");
    const ozone = headless
      ? "--ozone-override-screen-size=1920,1080"
      : "--ozone-platform-hint=auto";
    assert.ok(linux.includes(ozone));
    assert.ok(linux.includes("--class=Cairn"));
    assert.deepEqual(
      args("darwin"),
      linux.filter((arg) => arg !== ozone && arg !== "--class=Cairn"),
    );
  }
});

test("chrome arguments include stability flags and a final about:blank", () => {
  const headless = chromeArguments(
    "/tmp/p",
    true,
    { EGO_LINUX_HEADLESS: "1" },
    undefined,
    { platform: "linux" },
  );
  assert.ok(headless.includes("--class=Cairn"));
  assert.ok(headless.includes("--disable-component-update"));
  assert.ok(headless.includes("--disable-domain-reliability"));
  assert.ok(!headless.includes("--disable-gpu"));
  assert.ok(headless.includes("--enable-gpu"));
  assert.equal(headless.at(-1), "about:blank");
  const headed = chromeArguments("/tmp/p", false, { DISPLAY: ":1" });
  assert.ok(!headed.includes("--disable-gpu"));
  assert.ok(!headed.includes("--headless=new"));
  assert.ok(headed.includes("--no-startup-window"));
  assert.equal(headed.at(-1), "about:blank");
});

test("anti-detection flags are on by default and opt out together", () => {
  const flags = [
    "--disable-blink-features=AutomationControlled",
    "--window-size=1920,1080",
  ];
  for (const headless of [true, false]) {
    const args = chromeArguments(
      "/tmp/p",
      headless,
      headless ? { EGO_LINUX_HEADLESS: "1" } : { DISPLAY: ":1" },
      undefined,
      { platform: "linux" },
    );
    for (const flag of flags) assert.ok(args.includes(flag), flag);
    assert.equal(
      args.includes("--ozone-override-screen-size=1920,1080"),
      headless,
    );
  }
  const off = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
    EGO_CHROME_ANTI_DETECT: "0",
  });
  for (const flag of flags) assert.ok(!off.includes(flag), flag);
  assert.ok(!off.includes("--ozone-override-screen-size=1920,1080"));
  // WebRTC protection stays enabled even when anti-detection is disabled.
  assert.ok(
    off.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"),
  );
  assert.ok(off.includes("--enforce-webrtc-ip-permission-check"));
  // GPU capability is controlled separately from fingerprint flags.
  assert.ok(off.includes("--enable-gpu"));
});

test("GPU can be disabled explicitly in headless mode", () => {
  const forced = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
    EGO_CHROME_DISABLE_GPU: "1",
  });
  assert.ok(forced.includes("--disable-gpu"));
  assert.ok(!forced.includes("--enable-gpu"));
  const headed = chromeArguments("/tmp/p", false, {
    DISPLAY: ":1",
    EGO_CHROME_DISABLE_GPU: "1",
  });
  assert.ok(!headed.includes("--disable-gpu"));
});

test("low-memory headless flag adds dev-shm and renderer limits", () => {
  const lowMem = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
    EGO_CHROME_LOW_MEM: "1",
  });
  assert.ok(lowMem.includes("--disable-dev-shm-usage"));
  assert.ok(lowMem.includes("--renderer-process-limit=2"));
});

test("stale SingletonLock from a dead pid is removed, a live one is kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "ego-lock-"));
  try {
    await symlink("somehost-2147483646", join(root, "SingletonLock"));
    assert.equal(await clearStaleSingleton(root), true);
    // lstat, not access: the symlink target never exists, so access follows it.
    await assert.rejects(lstat(join(root, "SingletonLock")));
    await symlink(`somehost-${process.pid}`, join(root, "SingletonLock"));
    assert.equal(await clearStaleSingleton(root), false);
    assert.ok(await lstat(join(root, "SingletonLock")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("candidates default to the local stack and can be overridden", () => {
  assert.deepEqual(proxyCandidates({}), [
    "127.0.0.1:7890",
    "127.0.0.1:7899",
    "192.168.0.245:7890",
  ]);
  assert.deepEqual(
    proxyCandidates({ EGO_CHROME_PROXY_CANDIDATES: " a:1 ,b:2," }),
    ["a:1", "b:2"],
  );
  assert.deepEqual(proxyCandidates({ EGO_CHROME_PROXY_CANDIDATES: "" }), []);
});

test("detection picks the first reachable candidate and caches it", async () => {
  const server = createServer(() => {});
  let connections = 0;
  server.on("connection", () => connections++);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const env = {
    EGO_CHROME_PROXY_CANDIDATES: `127.0.0.1:1,127.0.0.1:${port}`,
  };
  try {
    assert.equal(await detectLocalProxy(env), `http://127.0.0.1:${port}`);
    assert.equal(await detectLocalProxy(env), `http://127.0.0.1:${port}`);
    assert.equal(connections, 1);
    assert.equal(
      await detectLocalProxy({
        EGO_CHROME_PROXY_CANDIDATES: `127.0.0.1:${port}`,
      }),
      `http://127.0.0.1:${port}`,
    );
    assert.equal(connections, 2);
    assert.equal(
      await detectLocalProxy({
        EGO_CHROME_PROXY_CANDIDATES: "127.0.0.1:1,127.0.0.1:2",
      }),
      null,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("detection is skipped for explicit modes and proxy variables", () => {
  assert.equal(needsProxyDetection({}), true);
  assert.equal(needsProxyDetection({ EGO_CHROME_PROXY: "auto" }), true);
  assert.equal(needsProxyDetection({ EGO_CHROME_PROXY: "off" }), false);
  assert.equal(needsProxyDetection({ EGO_CHROME_PROXY: "system" }), false);
  assert.equal(needsProxyDetection({ EGO_CHROME_PROXY: "http://a:1" }), false);
  assert.equal(needsProxyDetection({ https_proxy: "http://a:1" }), false);
  assert.equal(
    needsProxyDetection({
      EGO_CHROME_PROXY: "auto",
      https_proxy: "http://a:1",
    }),
    false,
  );
});

test("a detected proxy is the last fallback before system settings", () => {
  const bypass =
    "--proxy-bypass-list=<-loopback>;localhost;127.0.0.1;::1;192.168.0.0/16;10.0.0.0/8;172.16.0.0/12;*.local";
  assert.deepEqual(resolveProxyArgs({}, "http://127.0.0.1:7890"), [
    "--proxy-server=http://127.0.0.1:7890",
    bypass,
  ]);
  assert.deepEqual(
    resolveProxyArgs({ EGO_CHROME_PROXY: "auto" }, "http://127.0.0.1:7890")[0],
    "--proxy-server=http://127.0.0.1:7890",
  );
  assert.deepEqual(resolveProxyArgs({}, null), []);
  assert.deepEqual(
    resolveProxyArgs({ EGO_CHROME_PROXY: "off" }, "http://127.0.0.1:7890"),
    ["--no-proxy-server"],
  );
  assert.deepEqual(
    resolveProxyArgs({ EGO_CHROME_PROXY: "system" }, "http://127.0.0.1:7890"),
    [],
  );
  assert.equal(
    resolveProxyArgs({ https_proxy: "http://a:1" }, "http://b:2")[0],
    "--proxy-server=http://a:1",
  );
});

test("chrome arguments accept a detected proxy", () => {
  const args = chromeArguments("/tmp/p", true, {}, "http://127.0.0.1:7890");
  assert.ok(args.includes("--proxy-server=http://127.0.0.1:7890"));
  assert.ok(args.includes("--headless=new"));
  assert.equal(args.at(-1), "about:blank");
});

// Keep the Linux cache/PATH fixtures independent of locally installed .apps.
const findLinuxChrome = (env, options) =>
  findChrome(env, { ...options, platform: "linux" });

test("Darwin discovers app bundles in order, after explicit binaries", (t) => {
  const options = {
    platform: "darwin",
    home: "/Users/test",
    bundledChrome: null,
  };
  const bundles = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Users/test/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Users/test/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ];
  const probe = t.mock.method(fs, "accessSync", (file) => {
    if (!bundles.includes(file) && file !== "/custom") throw Error("absent");
  });
  syncBuiltinESMExports();
  try {
    for (const key of ["CAIRN_CHROME_BIN", "EGO_CHROME_BIN"]) {
      assert.equal(findChrome({ [key]: "/custom" }, options), "/custom");
      assert.equal(findChrome({ [key]: "/missing" }, options), undefined);
    }
    while (bundles.length) {
      assert.equal(findChrome({ PATH: "" }, options), bundles.shift());
    }
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Chrome for Testing discovery takes the newest executable cache", async () => {
  const home = await mkdtemp(join(tmpdir(), "cft-home-"));
  try {
    await makeExecutable(
      home,
      ".cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome",
    );
    const newest = await makeExecutable(
      home,
      ".cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
    );
    const playwright = await makeExecutable(
      home,
      ".cache/ms-playwright/chromium-1140/chrome-linux/chrome",
    );
    // A newer directory whose binary is not executable must be skipped.
    await mkdir(
      join(home, ".cache/puppeteer/chrome/linux-160.0.1.1/chrome-linux64"),
      { recursive: true },
    );
    await writeFile(
      join(
        home,
        ".cache/puppeteer/chrome/linux-160.0.1.1/chrome-linux64/chrome",
      ),
      "not executable",
    );

    assert.equal(
      findLinuxChrome({ PATH: "" }, { home, bundledChrome: null }),
      newest,
    );
    assert.deepEqual(cftChromeCandidates(home), [
      join(
        home,
        ".cache/puppeteer/chrome/linux-160.0.1.1/chrome-linux64/chrome",
      ),
      newest,
      join(
        home,
        ".cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome",
      ),
      playwright,
    ]);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("an explicit CAIRN_CHROME_BIN or EGO_CHROME_BIN wins over bundledChrome and CfT", async () => {
  const home = await mkdtemp(join(tmpdir(), "cft-home-"));
  try {
    await makeExecutable(
      home,
      ".cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
    );
    const bundledChrome = await makeExecutable(home, "opt/cairn/chrome/chrome");
    const explicit = await makeExecutable(home, "custom/chrome");
    assert.equal(
      findLinuxChrome(
        { PATH: "", CAIRN_CHROME_BIN: explicit },
        { home, bundledChrome },
      ),
      explicit,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: "", EGO_CHROME_BIN: explicit },
        { home, bundledChrome },
      ),
      explicit,
    );
    // A misspelled explicit path does not silently fall back to bundledChrome or CfT.
    assert.equal(
      findLinuxChrome(
        { PATH: "", CAIRN_CHROME_BIN: join(home, "missing") },
        { home, bundledChrome },
      ),
      undefined,
    );
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("system Chrome wins over CfT by default; CAIRN_PREFER_CFT=1 promotes CfT", async () => {
  const home = await mkdtemp(join(tmpdir(), "cft-home-"));
  try {
    const cft = await makeExecutable(
      home,
      ".cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
    );
    const bin = join(home, "bin");
    const systemChrome = await makeExecutable(home, "bin/google-chrome");
    assert.equal(preferCft({}), false);
    assert.equal(preferCft({ CAIRN_PREFER_CFT: "1" }), true);
    assert.equal(preferCft({ EGO_PREFER_CFT: "1" }), true);
    assert.equal(
      findLinuxChrome({ PATH: bin }, { home, bundledChrome: null }),
      systemChrome,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: bin, CAIRN_PREFER_CFT: "1" },
        { home, bundledChrome: null },
      ),
      cft,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: bin, EGO_PREFER_CFT: "1" },
        { home, bundledChrome: null },
      ),
      cft,
    );
    assert.equal(
      findLinuxChrome({ PATH: "" }, { home, bundledChrome: null }),
      cft,
    );
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("hybrid Chrome discovery compares versions, honors force/disable flags, and keeps CfT preference", async () => {
  const home = await mkdtemp(join(tmpdir(), "bundled-home-"));
  try {
    const cft = await makeExecutable(
      home,
      ".cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
    );
    const bin = join(home, "bin");
    const systemChrome = await makeExecutable(home, "bin/google-chrome");
    const bundledChrome = await makeExecutable(home, "opt/cairn/chrome/chrome");

    assert.equal(useBundledChrome({}), true);
    assert.equal(useBundledChrome({ CAIRN_USE_BUNDLED_CHROME: "0" }), false);
    assert.equal(useBundledChrome({ EGO_USE_BUNDLED_CHROME: "0" }), false);
    assert.equal(forceBundledChrome({}), false);
    assert.equal(forceBundledChrome({ CAIRN_FORCE_BUNDLED_CHROME: "1" }), true);
    assert.equal(forceBundledChrome({ EGO_FORCE_BUNDLED_CHROME: "1" }), true);

    // Hybrid comparison: system >= bundled picks system.
    assert.equal(
      findLinuxChrome(
        { PATH: bin },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? 158 : 141),
        },
      ),
      systemChrome,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: bin },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? 141 : 141),
        },
      ),
      systemChrome,
    );

    // System older than bundled (e.g. apt chromium 85 or Chrome 120 vs 141) picks bundled.
    assert.equal(
      findLinuxChrome(
        { PATH: bin },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? 85 : 141),
        },
      ),
      bundledChrome,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: bin },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? 120 : 141),
        },
      ),
      bundledChrome,
    );

    // Unversioned system stub (null) vs versioned bundled (141) picks bundled.
    assert.equal(
      findLinuxChrome(
        { PATH: bin },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? null : 141),
        },
      ),
      bundledChrome,
    );

    // Unversioned bundled (null) falls back to system.
    assert.equal(
      findLinuxChrome(
        { PATH: bin },
        {
          home,
          bundledChrome,
          detectMajor: () => null,
        },
      ),
      systemChrome,
    );

    // No system binary picks bundled.
    assert.equal(
      findLinuxChrome({ PATH: "" }, { home, bundledChrome }),
      bundledChrome,
    );

    // CAIRN_FORCE_BUNDLED_CHROME=1 picks bundled even when system >= bundled and CAIRN_PREFER_CFT=1.
    assert.equal(
      findLinuxChrome(
        {
          PATH: bin,
          CAIRN_FORCE_BUNDLED_CHROME: "1",
          CAIRN_PREFER_CFT: "1",
        },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? 158 : 141),
        },
      ),
      bundledChrome,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: bin, EGO_FORCE_BUNDLED_CHROME: "1" },
        {
          home,
          bundledChrome,
          detectMajor: (p) => (p === systemChrome ? 158 : 141),
        },
      ),
      bundledChrome,
    );

    // Explicit CAIRN_CHROME_BIN still wins over CAIRN_FORCE_BUNDLED_CHROME=1.
    assert.equal(
      findLinuxChrome(
        {
          PATH: bin,
          CAIRN_FORCE_BUNDLED_CHROME: "1",
          CAIRN_CHROME_BIN: systemChrome,
        },
        { home, bundledChrome },
      ),
      systemChrome,
    );

    // CAIRN_PREFER_CFT=1 prefers CfT when forceBundledChrome is off.
    assert.equal(
      findLinuxChrome(
        { PATH: bin, CAIRN_PREFER_CFT: "1" },
        { home, bundledChrome },
      ),
      cft,
    );

    // CAIRN/EGO_USE_BUNDLED_CHROME=0 skips bundled.
    assert.equal(
      findLinuxChrome(
        { PATH: bin, CAIRN_USE_BUNDLED_CHROME: "0" },
        { home, bundledChrome },
      ),
      systemChrome,
    );
    assert.equal(
      findLinuxChrome(
        { PATH: bin, EGO_USE_BUNDLED_CHROME: "0" },
        { home, bundledChrome },
      ),
      systemChrome,
    );

    // End-to-end version detection via BUILD_INFO + --version without detectMajor mock.
    await writeFile(
      join(dirname(bundledChrome), "BUILD_INFO"),
      "detected_version=141.0.7390.37\n",
    );
    await writeFile(
      systemChrome,
      '#!/bin/sh\necho "Google Chrome 158.0.8127.36"\n',
    );
    assert.equal(
      findLinuxChrome({ PATH: bin }, { home, bundledChrome }),
      systemChrome,
    );

    const execRoot = join(home, "app");
    const execPath = await makeExecutable(execRoot, "node/bin/cairn-node");
    const relativeBundled = await makeExecutable(execRoot, "chrome/chrome");
    assert.equal(findBundledChrome({}, { execPath }), relativeBundled);
    assert.equal(
      findBundledChrome({}, { bundledChrome: join(home, "missing-chrome") }),
      undefined,
    );
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("chrome arguments load the bundled theme extension unless disabled", () => {
  const args = chromeArguments("/tmp/p", false, {
    DISPLAY: ":1",
    CAIRN_THEME: "dark",
  });
  const load = args.find((arg) => arg.startsWith("--load-extension="));
  assert.ok(load);
  const directory = load.slice("--load-extension=".length);
  assert.ok(directory.endsWith(join("assets", "chrome-theme")));
  assert.ok(args.includes(`--disable-extensions-except=${directory}`));
  assert.equal(args.at(-1), "about:blank");

  const disabled = chromeArguments("/tmp/p", false, {
    DISPLAY: ":1",
    CAIRN_CHROME_THEME: "0",
  });
  assert.ok(!disabled.some((arg) => arg.startsWith("--load-extension=")));
  assert.ok(
    !disabled.some((arg) => arg.startsWith("--disable-extensions-except=")),
  );
  assert.equal(disabled.at(-1), "about:blank");
});

test("chrome arguments honor an explicit theme mode over the env", () => {
  const args = chromeArguments(
    "/tmp/p",
    false,
    { DISPLAY: ":1", CAIRN_THEME: "dark" },
    undefined,
    { themeMode: "light" },
  );
  const load = args.find((arg) => arg.startsWith("--load-extension="));
  assert.ok(load);
  assert.ok(load.endsWith(join("assets", "chrome-theme-light")));
});

test("chromeArguments with cdpSocketPath uses --class=cairn-chrome and allows third-party extensions", () => {
  const args = chromeArguments(
    "/tmp/p",
    false,
    { DISPLAY: ":1", CAIRN_THEME: "paper" },
    undefined,
    { cdpSocketPath: "/tmp/cairn-cdp.sock", platform: "linux" },
  );
  assert.ok(args.includes("--class=cairn-chrome"));
  assert.equal(args.includes("--class=Cairn"), false);
  const load = args.find((arg) => arg.startsWith("--load-extension="));
  assert.ok(load?.endsWith(join("assets", "chrome-theme-paper")));
  assert.equal(
    args.some((arg) => arg.startsWith("--disable-extensions-except=")),
    false,
  );

  const legacyArgs = chromeArguments(
    "/tmp/p",
    false,
    {
      DISPLAY: ":1",
      CAIRN_THEME: "paper",
    },
    undefined,
    { platform: "linux" },
  );
  assert.ok(legacyArgs.includes("--class=Cairn"));
  assert.ok(
    legacyArgs.some((arg) => arg.startsWith("--disable-extensions-except=")),
  );
});

test("binary classification distinguishes CfT, Chromium, bundled Chromium and official Chrome", () => {
  assert.equal(classifyChromeBinary(undefined), "none");
  assert.equal(isBundledChromeBinary(undefined), false);
  assert.equal(isBundledChromeBinary(BUNDLED_CHROME_PATH), true);
  assert.equal(isBundledChromeBinary("/tmp/app/cairn/chrome/chrome"), true);
  assert.equal(
    isBundledChromeBinary("/tmp/custom/chrome", "/tmp/custom/chrome"),
    true,
  );
  assert.equal(isBundledChromeBinary("/usr/bin/google-chrome"), false);
  assert.equal(
    classifyChromeBinary(BUNDLED_CHROME_PATH, "Chromium 141.0.7390.37"),
    "chromium",
  );
  assert.equal(classifyChromeBinary(BUNDLED_CHROME_PATH), "chromium");
  assert.equal(
    classifyChromeBinary(BUNDLED_CHROME_PATH, "Google Chrome 141.0.7390.37"),
    "system",
  );
  assert.equal(
    classifyChromeBinary(
      BUNDLED_CHROME_PATH,
      "Google Chrome for Testing 141.0.7390.37",
    ),
    "cft",
  );
  assert.equal(
    classifyChromeBinary(
      "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
      "Google Chrome for Testing 152.0.7977.75",
    ),
    "cft",
  );
  assert.equal(
    classifyChromeBinary(
      "/home/u/.cache/ms-playwright/chromium-1140/chrome-linux/chrome",
      "Chromium 140.0.7339.82",
    ),
    "chromium",
  );
  assert.equal(
    classifyChromeBinary(
      "/usr/bin/google-chrome",
      "Google Chrome 158.0.8127.36",
    ),
    "system",
  );
});

test("WebRTC non-proxied UDP protection is default-on and respects CAIRN/EGO opt-out precedence", () => {
  const webrtcFlags = [
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--enforce-webrtc-ip-permission-check",
  ];
  const defaultArgs = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
  });
  for (const flag of webrtcFlags) assert.ok(defaultArgs.includes(flag), flag);

  const cairnOptOut = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
    CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP: "1",
  });
  for (const flag of webrtcFlags) assert.ok(!cairnOptOut.includes(flag), flag);

  const egoOptOut = chromeArguments("/tmp/p", false, {
    DISPLAY: ":1",
    EGO_WEBRTC_ALLOW_NON_PROXIED_UDP: "1",
  });
  for (const flag of webrtcFlags) assert.ok(!egoOptOut.includes(flag), flag);

  const cairnOverridesEgo = chromeArguments("/tmp/p", true, {
    EGO_LINUX_HEADLESS: "1",
    CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP: "0",
    EGO_WEBRTC_ALLOW_NON_PROXIED_UDP: "1",
  });
  for (const flag of webrtcFlags) {
    assert.ok(cairnOverridesEgo.includes(flag), flag);
  }
});

test("declutter flags are enabled by default and disabled by CAIRN/EGO_CHROME_DECLUTTER=0", () => {
  assert.equal(declutterEnabled({}), true);
  assert.equal(declutterEnabled({ CAIRN_CHROME_DECLUTTER: "0" }), false);
  assert.equal(declutterEnabled({ EGO_CHROME_DECLUTTER: "0" }), false);
  assert.equal(
    declutterEnabled({
      CAIRN_CHROME_DECLUTTER: "1",
      EGO_CHROME_DECLUTTER: "0",
    }),
    true,
  );

  const declutterFlags = [
    "--disable-sync",
    "--disable-session-crashed-bubble",
    "--disable-features=Translate,LensOverlay,SidePanelPinning,ChromeWhatsNewUI,PasswordManagerOnboarding",
  ];
  const headed = chromeArguments("/tmp/p", false, { DISPLAY: ":1" });
  for (const flag of declutterFlags) assert.ok(headed.includes(flag), flag);
  assert.ok(headed.includes("--no-startup-window"));
  assert.equal(headed.at(-1), "about:blank");

  for (const offEnv of [
    { DISPLAY: ":1", CAIRN_CHROME_DECLUTTER: "0" },
    { DISPLAY: ":1", EGO_CHROME_DECLUTTER: "0" },
  ]) {
    const off = chromeArguments("/tmp/p", false, offEnv);
    for (const flag of declutterFlags) assert.ok(!off.includes(flag), flag);
    assert.ok(off.includes("--no-startup-window"));
    assert.equal(off.at(-1), "about:blank");
  }
});

test("seedChromePreferences seeds fresh profiles, deep-merges safely, and tolerates malformed JSON", async () => {
  const profile = await mkdtemp(join(tmpdir(), "cairn-prefs-"));
  try {
    await seedChromePreferences(profile, {});
    const prefsPath = join(profile, "Default", "Preferences");
    const info = await stat(prefsPath);
    assert.equal(info.mode & 0o777, 0o600);
    const fresh = JSON.parse(await readFile(prefsPath, "utf8"));
    assert.deepEqual(fresh, CHROME_DECLUTTER_PREFS);

    await writeFile(
      prefsPath,
      JSON.stringify({
        extensions: { settings: { keep: { state: 1 } } },
        browser: {
          theme: { color_scheme: 2 },
          window_placement: { maximized: false, left: 40 },
          check_default_browser: true,
        },
        profile: {
          content_settings: { exceptions: { notifications: {} } },
          exit_type: "Crashed",
        },
      }),
    );
    await seedChromePreferences(profile, {});
    const merged = JSON.parse(await readFile(prefsPath, "utf8"));
    assert.deepEqual(merged.extensions, { settings: { keep: { state: 1 } } });
    assert.deepEqual(merged.browser.theme, { color_scheme: 2 });
    assert.deepEqual(merged.browser.window_placement, {
      maximized: false,
      left: 40,
    });
    assert.equal(merged.browser.has_seen_welcome_page, true);
    assert.equal(merged.browser.check_default_browser, false);
    assert.deepEqual(merged.profile.content_settings, {
      exceptions: { notifications: {} },
    });
    assert.equal(merged.profile.exit_type, "Normal");
    assert.equal(merged.profile.exited_cleanly, true);
    assert.equal(merged.bookmark_bar.show_on_all_tabs, false);

    await writeFile(prefsPath, "{not valid json");
    await seedChromePreferences(profile, {});
    const recovered = JSON.parse(await readFile(prefsPath, "utf8"));
    assert.deepEqual(recovered, CHROME_DECLUTTER_PREFS);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("openChromeAppWindow validates URLs and forwards --app launch args", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-app-win-"));
  try {
    const argsLog = join(dir, "args.txt");
    const okBin = join(dir, "chrome-ok");
    await writeFile(
      okBin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\nexit 0\n`,
    );
    await chmod(okBin, 0o755);

    for (const badUrl of [
      "-bad",
      "--app=https://evil.example",
      "javascript:alert(1)",
      "data:text/html,hi",
      "",
    ]) {
      await assert.rejects(
        openChromeAppWindow(okBin, join(dir, "prof"), badUrl),
        /invalid app window URL/i,
      );
    }

    await openChromeAppWindow(
      okBin,
      join(dir, "prof"),
      "https://example.com/path?a=1",
    );
    const recorded = (await readFile(argsLog, "utf8")).trim().split("\n");
    assert.deepEqual(recorded, [
      `--user-data-dir=${join(dir, "prof")}`,
      "--class=Cairn",
      "--app=https://example.com/path?a=1",
    ]);

    const failBin = join(dir, "chrome-fail");
    await writeFile(failBin, "#!/bin/sh\necho boom >&2\nexit 2\n");
    await chmod(failBin, 0o755);
    await assert.rejects(
      openChromeAppWindow(failBin, join(dir, "prof"), "about:blank"),
      /code=2.*boom/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectChromeMajorVersion reads BUILD_INFO, falls back to --version, and caches results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-ver-"));
  try {
    const buildDir = join(dir, "with-build-info");
    await mkdir(buildDir, { recursive: true });
    await writeFile(
      join(buildDir, "BUILD_INFO"),
      "channel=stable\ndetected_version=141.0.7390.37\n",
    );
    const buildBin = join(buildDir, "chrome");
    await writeFile(buildBin, "#!/bin/sh\nexit 1\n");
    await chmod(buildBin, 0o755);

    assert.deepEqual(detectChromeMajorVersion(buildBin), {
      major: 141,
      version: "141.0.7390.37",
    });

    const cliBin = join(dir, "chrome-cli");
    await writeFile(cliBin, '#!/bin/sh\necho "Google Chrome 152.0.6943.50"\n');
    await chmod(cliBin, 0o755);
    assert.deepEqual(detectChromeMajorVersion(cliBin), {
      major: 152,
      version: "152.0.6943.50",
    });

    const missingBin = join(dir, "missing-chrome");
    assert.deepEqual(detectChromeMajorVersion(missingBin), {
      major: null,
      version: null,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureCompatibleProfileDir initializes fresh dir and reuses matching binary and major", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-prof-reuse-"));
  try {
    const profile = join(root, "profile-headed");
    const bin = "/opt/cairn/chrome/chrome";
    const v141 = { major: 141, version: "141.0.7390.37" };

    const first = await ensureCompatibleProfileDir(profile, bin, {
      current: v141,
      now: 1000,
    });
    assert.deepEqual(first, { rotated: false });

    const metaPath = join(profile, ".cairn-chrome-profile.json");
    const metaStat = await stat(metaPath);
    assert.equal(metaStat.mode & 0o777, 0o600);
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    assert.deepEqual(meta, {
      binary: bin,
      major: 141,
      version: "141.0.7390.37",
      updatedAt: 1000,
    });

    await writeFile(join(profile, "Local State"), '{"keep":true}\n');
    const second = await ensureCompatibleProfileDir(profile, bin, {
      current: v141,
      now: 2000,
    });
    assert.deepEqual(second, { rotated: false });
    assert.equal(
      await readFile(join(profile, "Local State"), "utf8"),
      '{"keep":true}\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureCompatibleProfileDir preserves profile on same-binary major upgrade", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-prof-upgrade-"));
  try {
    const profile = join(root, "profile-headed");
    const bin = "/opt/cairn/chrome/chrome";

    await ensureCompatibleProfileDir(profile, bin, {
      current: { major: 141, version: "141.0.7390.37" },
      now: 1000,
    });
    await writeFile(join(profile, "Local State"), '{"state":1}\n');

    const upgraded = await ensureCompatibleProfileDir(profile, bin, {
      current: { major: 142, version: "142.0.1000.1" },
      now: 2000,
    });
    assert.deepEqual(upgraded, { rotated: false });
    assert.equal(
      await readFile(join(profile, "Local State"), "utf8"),
      '{"state":1}\n',
    );
    const meta = JSON.parse(
      await readFile(join(profile, ".cairn-chrome-profile.json"), "utf8"),
    );
    assert.equal(meta.major, 142);
    assert.equal(meta.version, "142.0.1000.1");
    assert.equal(meta.updatedAt, 2000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureCompatibleProfileDir rotates on major downgrade and handles backup path collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-prof-downgrade-"));
  try {
    const profile = join(root, "profile-headed");
    const bin = "/opt/cairn/chrome/chrome";

    await ensureCompatibleProfileDir(profile, bin, {
      current: { major: 152, version: "152.0.6943.50" },
      now: 1000,
    });
    await writeFile(join(profile, "Local State"), '{"cft":152}\n');

    const rotated = await ensureCompatibleProfileDir(profile, bin, {
      current: { major: 141, version: "141.0.7390.37" },
      now: 2000,
    });
    assert.deepEqual(rotated, {
      rotated: true,
      backupPath: `${profile}.bak-2000`,
      reason: "downgrade",
    });
    assert.equal(
      await readFile(join(rotated.backupPath, "Local State"), "utf8"),
      '{"cft":152}\n',
    );
    await assert.rejects(stat(join(profile, "Local State")));
    const freshMeta = JSON.parse(
      await readFile(join(profile, ".cairn-chrome-profile.json"), "utf8"),
    );
    assert.equal(freshMeta.major, 141);

    // Collision on the same timestamp appends -1 instead of failing or clobbering.
    await ensureCompatibleProfileDir(profile, bin, {
      current: { major: 152, version: "152.0.6943.50" },
      now: 2000,
    });
    const collided = await ensureCompatibleProfileDir(profile, bin, {
      current: { major: 141, version: "141.0.7390.37" },
      now: 2000,
    });
    assert.deepEqual(collided, {
      rotated: true,
      backupPath: `${profile}.bak-2000-1`,
      reason: "downgrade",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureCompatibleProfileDir migrates legacy untracked profile for bundled Chromium even if Last Version was overwritten", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-prof-legacy-"));
  try {
    const profile = join(root, "profile-headed");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "Local State"), '{"legacy":true}\n');
    await writeFile(join(profile, "Last Version"), "141.0.7390.37");

    const bin = "/opt/cairn/chrome/chrome";
    const v141 = { major: 141, version: "141.0.7390.37" };

    const first = await ensureCompatibleProfileDir(profile, bin, {
      current: v141,
      now: 3000,
    });
    assert.deepEqual(first, {
      rotated: true,
      backupPath: `${profile}.bak-3000`,
      reason: "legacy-migration",
    });
    assert.equal(
      await readFile(join(first.backupPath, "Local State"), "utf8"),
      '{"legacy":true}\n',
    );

    // Simulate Chromium writing Local State and Last Version on the fresh profile.
    await writeFile(join(profile, "Local State"), '{"chromium":141}\n');
    await writeFile(join(profile, "Last Version"), "141.0.7390.37");

    const second = await ensureCompatibleProfileDir(profile, bin, {
      current: v141,
      now: 4000,
    });
    assert.deepEqual(second, { rotated: false });
    assert.equal(
      await readFile(join(profile, "Local State"), "utf8"),
      '{"chromium":141}\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureCompatibleProfileDir rotates on binary-major-change when switching Chrome binaries across majors", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-prof-binchange-"));
  try {
    const profile = join(root, "profile-headed");
    await ensureCompatibleProfileDir(profile, "/usr/bin/google-chrome", {
      current: { major: 140, version: "140.0.0.0" },
      now: 1000,
    });
    await writeFile(join(profile, "Local State"), '{"system":140}\n');

    const rotated = await ensureCompatibleProfileDir(
      profile,
      "/opt/cairn/chrome/chrome",
      {
        current: { major: 141, version: "141.0.7390.37" },
        now: 2000,
      },
    );
    assert.deepEqual(rotated, {
      rotated: true,
      backupPath: `${profile}.bak-2000`,
      reason: "binary-major-change",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("chromeArguments emits --test-type only when antiDetect and declutter are both enabled and never ignores TLS errors", () => {
  const defaultArgs = chromeArguments("/tmp/p", false, { DISPLAY: ":1" });
  assert.ok(defaultArgs.includes("--test-type"));
  assert.ok(!defaultArgs.includes("--ignore-certificate-errors"));

  const noDeclutter = chromeArguments("/tmp/p", false, {
    DISPLAY: ":1",
    CAIRN_CHROME_DECLUTTER: "0",
  });
  assert.ok(!noDeclutter.includes("--test-type"));
  assert.ok(!noDeclutter.includes("--ignore-certificate-errors"));

  const noAntiDetect = chromeArguments("/tmp/p", false, {
    DISPLAY: ":1",
    EGO_CHROME_ANTI_DETECT: "0",
  });
  assert.ok(!noAntiDetect.includes("--test-type"));
  assert.ok(!noAntiDetect.includes("--ignore-certificate-errors"));
});

test("chromeSpawnEnv sets missing Google API key placeholders only when declutter is enabled", () => {
  const filled = chromeSpawnEnv({ PATH: "/usr/bin" });
  assert.equal(filled.PATH, "/usr/bin");
  assert.equal(filled.GOOGLE_API_KEY, "no");
  assert.equal(filled.GOOGLE_DEFAULT_CLIENT_ID, "no");
  assert.equal(filled.GOOGLE_DEFAULT_CLIENT_SECRET, "no");

  const preserved = chromeSpawnEnv({
    GOOGLE_API_KEY: "custom-key",
    GOOGLE_DEFAULT_CLIENT_ID: "",
  });
  assert.equal(preserved.GOOGLE_API_KEY, "custom-key");
  assert.equal(preserved.GOOGLE_DEFAULT_CLIENT_ID, "");
  assert.equal(preserved.GOOGLE_DEFAULT_CLIENT_SECRET, "no");

  const disabled = chromeSpawnEnv({
    PATH: "/usr/bin",
    CAIRN_CHROME_DECLUTTER: "0",
  });
  assert.equal(disabled.GOOGLE_API_KEY, undefined);
  assert.equal(disabled.GOOGLE_DEFAULT_CLIENT_ID, undefined);
  assert.equal(disabled.GOOGLE_DEFAULT_CLIENT_SECRET, undefined);
});

test("defaultProfileDirName isolates profile directories by browser channel", () => {
  assert.equal(
    defaultProfileDirName(
      false,
      "/opt/cairn/chrome/chrome",
      "Chromium 141.0.7390.37",
    ),
    "profile-headed-bundled",
  );
  assert.equal(
    defaultProfileDirName(
      true,
      "/opt/cairn/chrome/chrome",
      "Chromium 141.0.7390.37",
    ),
    "profile-headless-bundled",
  );
  assert.equal(
    defaultProfileDirName(
      false,
      "/usr/bin/google-chrome",
      "Google Chrome 158.0.8127.36",
    ),
    "profile-headed-system",
  );
  assert.equal(
    defaultProfileDirName(
      true,
      "/usr/bin/google-chrome",
      "Google Chrome 158.0.8127.36",
    ),
    "profile-headless-system",
  );
  assert.equal(
    defaultProfileDirName(
      false,
      "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
      "Google Chrome for Testing 152.0.7977.75",
    ),
    "profile-headed-cft",
  );
  assert.equal(
    defaultProfileDirName(
      true,
      "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
      "Google Chrome for Testing 152.0.7977.75",
    ),
    "profile-headless-cft",
  );
  assert.equal(
    defaultProfileDirName(false, "/usr/bin/chromium", "Chromium 141.0.7390.37"),
    "profile-headed",
  );
  assert.equal(
    defaultProfileDirName(true, "/usr/bin/chromium", "Chromium 141.0.7390.37"),
    "profile-headless",
  );
});

test("shouldLoadThemeViaCdp and loadThemeViaCdp handle branded Chrome >= 137", async () => {
  assert.equal(shouldLoadThemeViaCdp(false, "system", 158), true);
  assert.equal(shouldLoadThemeViaCdp(false, "system", 137), true);
  assert.equal(shouldLoadThemeViaCdp(false, "system", null), true);
  assert.equal(shouldLoadThemeViaCdp(false, "system", 136), false);
  assert.equal(shouldLoadThemeViaCdp(true, "system", 158), false);
  assert.equal(shouldLoadThemeViaCdp(false, "chromium", 141), false);
  assert.equal(shouldLoadThemeViaCdp(false, "cft", 152), false);
  assert.equal(shouldLoadThemeViaCdp(false, "none", null), false);

  let calledWith;
  const ok = await loadThemeViaCdp(
    {
      async call(method, params) {
        calledWith = { method, params };
        return { id: "ext-id" };
      },
    },
    "/tmp/chrome-theme",
  );
  assert.equal(ok, true);
  assert.deepEqual(calledWith, {
    method: "Extensions.loadUnpacked",
    params: { path: "/tmp/chrome-theme" },
  });

  const failed = await loadThemeViaCdp(
    {
      async call() {
        throw new Error("Extensions.loadUnpacked unsupported");
      },
    },
    "/tmp/chrome-theme",
  );
  assert.equal(failed, false);
});

test("findNativeShell, resolveShellEngine, detectGtkFlag, and native launchChrome work deterministically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-native-launcher-"));
  try {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    const pkgRoot = join(repo, "package", "cairn");
    const appDir = join(repo, "package", "cairn-shell", "dist");
    await mkdir(pkgRoot, { recursive: true });
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "main.cjs"), "// mock\n");

    const cachedBin = await makeExecutable(
      home,
      ".cache/cairn/electron-shell/v45.5.0+wvcus/electron",
    );

    // Explicit empty CAIRN_SHELL_BIN disables discovery regardless of host cache
    assert.equal(
      findNativeShell({ CAIRN_SHELL_BIN: "" }, { home, pkgRoot }),
      null,
    );

    const optShellDir = join(dir, "no-opt-shell");
    const found = findNativeShell({}, { home, pkgRoot, optShellDir });
    assert.deepEqual(found, { binary: cachedBin, appDir });

    const overrideBin = await makeExecutable(dir, "custom-electron");
    const overrideApp = join(dir, "custom-app");
    await mkdir(overrideApp, { recursive: true });
    await writeFile(join(overrideApp, "package.json"), '{"main":"main.cjs"}\n');
    assert.deepEqual(
      findNativeShell(
        { CAIRN_SHELL_BIN: overrideBin, CAIRN_SHELL_APP: overrideApp },
        { home, pkgRoot },
      ),
      { binary: overrideBin, appDir: overrideApp },
    );

    // Precedence: opts.engine > CAIRN_SHELL > headless=chrome > headed native > fallback chrome
    assert.equal(
      resolveShellEngine(
        { CAIRN_SHELL: "native", DISPLAY: ":1" },
        { engine: "chrome" },
      ),
      "chrome",
    );
    assert.equal(
      resolveShellEngine({ CAIRN_SHELL: "chrome", DISPLAY: ":1" }),
      "chrome",
    );
    assert.equal(
      resolveShellEngine(
        { CAIRN_SHELL: "native", EGO_LINUX_HEADLESS: "1" },
        { headless: true },
      ),
      "native",
    );
    assert.equal(
      resolveShellEngine(
        { CAIRN_SHELL_BIN: "", DISPLAY: ":1" },
        { headless: false },
      ),
      "chrome",
    );
    assert.equal(
      resolveShellEngine(
        {
          CAIRN_SHELL_BIN: overrideBin,
          CAIRN_SHELL_APP: overrideApp,
          DISPLAY: ":1",
        },
        { headless: false },
      ),
      "native",
    );
    assert.equal(
      resolveShellEngine(
        {
          CAIRN_SHELL_BIN: overrideBin,
          CAIRN_SHELL_APP: overrideApp,
          EGO_LINUX_HEADLESS: "1",
        },
        { headless: true },
      ),
      "chrome",
    );

    assert.equal(
      detectGtkFlag((p) => p === "/usr/lib/x86_64-linux-gnu/libgtk-4.so.1"),
      "--gtk-version=4",
    );
    assert.equal(
      detectGtkFlag(() => false),
      "--gtk-version=3",
    );
    assert.equal(
      defaultProfileDirName(false, overrideBin, null, "native"),
      "profile-headed-shell",
    );

    // Mock native electron speaking FD 3/4 pipe
    const argsLog = join(dir, "native-args.json");
    const envLog = join(dir, "native-env.json");
    const mockElectron = join(dir, "mock-electron.mjs");
    await writeFile(
      mockElectron,
      `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  CAIRN_SHELL_SOCK: process.env.CAIRN_SHELL_SOCK,
  CAIRN_STATE_DIR: process.env.CAIRN_STATE_DIR,
  CAIRN_THEME: process.env.CAIRN_THEME,
  CAIRN_VERSION: process.env.CAIRN_VERSION,
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
  GOOGLE_DEFAULT_CLIENT_ID: process.env.GOOGLE_DEFAULT_CLIENT_ID,
  GOOGLE_DEFAULT_CLIENT_SECRET: process.env.GOOGLE_DEFAULT_CLIENT_SECRET,
}));
const pipeIn = fs.createReadStream(null, { fd: 3 });
const pipeOut = fs.createWriteStream(null, { fd: 4 });
let buf = "";
pipeIn.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\0")) >= 0) {
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const req = JSON.parse(raw);
    if (req.method === "Browser.getVersion") {
      pipeOut.write(JSON.stringify({ id: req.id, result: { product: "Chrome/156.0.8078.109", userAgent: "Mozilla/5.0 Chrome/156.0.8078.109" } }) + "\\0");
    } else {
      pipeOut.write(JSON.stringify({ id: req.id, result: {} }) + "\\0");
    }
  }
});
process.on("SIGTERM", () => process.exit(0));
`,
    );
    await chmod(mockElectron, 0o755);

    const stateDir = join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const instance = await launchChrome(
      stateDir,
      {
        PATH: process.env.PATH ?? "",
        DISPLAY: ":99",
        CAIRN_SHELL: "native",
        CAIRN_SHELL_BIN: mockElectron,
        CAIRN_SHELL_APP: overrideApp,
        CAIRN_THEME: "aurora",
        EGO_CHROME_PROXY: "system",
      },
      { themeMode: "aurora" },
    );
    try {
      assert.equal(instance.ownedProcess, true);
      assert.equal(instance.shellMode, "native");
      assert.equal(instance.shellSockPath, join(stateDir, "shell-ctl.sock"));
      assert.equal(instance.profileDir, join(stateDir, "profile-headed-shell"));
      const recordedArgs = JSON.parse(await readFile(argsLog, "utf8"));
      assert.equal(recordedArgs[0], overrideApp);
      assert.ok(recordedArgs.includes("--remote-debugging-pipe"));
      assert.ok(recordedArgs.includes("--ozone-platform-hint=auto"));
      assert.ok(
        recordedArgs.includes("--gtk-version=3") ||
          recordedArgs.includes("--gtk-version=4"),
      );
      assert.ok(
        recordedArgs.includes("--disable-blink-features=AutomationControlled"),
      );
      assert.ok(
        recordedArgs.includes(
          `--user-data-dir=${join(stateDir, "profile-headed-shell")}`,
        ),
      );
      const recordedEnv = JSON.parse(await readFile(envLog, "utf8"));
      assert.equal(
        recordedEnv.CAIRN_SHELL_SOCK,
        join(stateDir, "shell-ctl.sock"),
      );
      assert.equal(recordedEnv.CAIRN_STATE_DIR, stateDir);
      assert.equal(recordedEnv.CAIRN_THEME, "aurora");
      assert.equal(recordedEnv.GOOGLE_API_KEY, "no");
      assert.equal(recordedEnv.GOOGLE_DEFAULT_CLIENT_ID, "no");
      assert.equal(recordedEnv.GOOGLE_DEFAULT_CLIENT_SECRET, "no");
      assert.equal(recordedEnv.CAIRN_BOOT_URL, undefined);
    } finally {
      await instance.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveBootUrl resolves __home__ and explicit URLs only in headed mode", () => {
  assert.equal(
    resolveBootUrl(
      { CAIRN_BOOT_URL: "__home__" },
      "aurora",
      "file:///opt/cairn/assets/home.html",
      false,
    ),
    "file:///opt/cairn/assets/home.html?theme=aurora",
  );
  assert.equal(
    resolveBootUrl({ CAIRN_BOOT_URL: "__home__" }, "dark", "", false),
    "about:blank",
  );
  assert.equal(
    resolveBootUrl(
      { CAIRN_BOOT_URL: "https://example.com/path?a=1" },
      "dark",
      "file:///opt/cairn/assets/home.html",
      false,
    ),
    "https://example.com/path?a=1",
  );
  assert.equal(
    resolveBootUrl(
      { CAIRN_BOOT_URL: "__home__" },
      "dark",
      "file:///opt/cairn/assets/home.html",
      true,
    ),
    undefined,
  );
  assert.equal(
    resolveBootUrl(
      { CAIRN_BOOT_URL: "__home__" },
      "system",
      "file:///opt/cairn/assets/home.html",
      false,
    ),
    "file:///opt/cairn/assets/home.html",
  );
  assert.equal(
    resolveBootUrl(
      { CAIRN_BOOT_URL: "javascript:alert(1)" },
      "dark",
      "file:///opt/cairn/assets/home.html",
      false,
    ),
    undefined,
  );
});

test("detectLocalProxy persists proxy-cache.json and serves warm hits without TCP probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-proxy-cache-"));
  const server = createServer(() => {});
  let connections = 0;
  server.on("connection", () => connections++);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const env = {
      EGO_CHROME_PROXY_CANDIDATES: `127.0.0.1:${port},127.0.0.1:2`,
    };
    const first = await detectLocalProxy(env, { cacheDir: dir });
    assert.equal(first, `http://127.0.0.1:${port}`);
    assert.equal(connections, 1);

    // Wait briefly for non-blocking proxy-cache.json write, then verify fresh cache hit
    // works even for a fresh candidate key without hitting TCP when cached.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const cacheRaw = JSON.parse(
      await readFile(join(dir, "proxy-cache.json"), "utf8"),
    );
    assert.equal(cacheRaw.proxy, `http://127.0.0.1:${port}`);

    await writeFile(
      join(dir, "proxy-cache.json"),
      JSON.stringify({
        key: `127.0.0.1:3,127.0.0.1:${port}`,
        proxy: `http://127.0.0.1:${port}`,
        updatedAt: Date.now(),
      }),
      "utf8",
    );
    const second = await detectLocalProxy(
      { EGO_CHROME_PROXY_CANDIDATES: `127.0.0.1:3,127.0.0.1:${port}` },
      { cacheDir: dir },
    );
    assert.equal(second, `http://127.0.0.1:${port}`);
    assert.equal(connections, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectLocalProxy creates missing cacheDir and caches HTTP_PROXY with zero TCP probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-proxy-env-"));
  const nestedCacheDir = join(dir, "nested", "cache");
  const server = createServer(() => {});
  let connections = 0;
  server.on("connection", () => connections++);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const env = {
      HTTP_PROXY: `http://127.0.0.1:${port}`,
      EGO_CHROME_PROXY_CANDIDATES: `127.0.0.1:${port}`,
    };
    const first = await detectLocalProxy(env, { cacheDir: nestedCacheDir });
    assert.equal(first, `http://127.0.0.1:${port}`);
    assert.equal(connections, 0);

    const cacheRaw = JSON.parse(
      await readFile(join(nestedCacheDir, "proxy-cache.json"), "utf8"),
    );
    assert.equal(cacheRaw.proxy, `http://127.0.0.1:${port}`);
    assert.equal(cacheRaw.key, `env:http://127.0.0.1:${port}`);

    const second = await detectLocalProxy(env, { cacheDir: nestedCacheDir });
    assert.equal(second, `http://127.0.0.1:${port}`);
    assert.equal(connections, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("native shell spawn sets NO_AT_BRIDGE=1 and strips gail/atk-bridge from GTK_MODULES unless CAIRN_ENABLE_A11Y=1", async () => {
  const stripped = sanitizeNativeShellA11yEnv({
    GTK_MODULES: "canberra-gtk-module:gail:atk-bridge:appmenu-gtk-module",
  });
  assert.equal(stripped.NO_AT_BRIDGE, "1");
  assert.equal(stripped.GTK_MODULES, "canberra-gtk-module:appmenu-gtk-module");

  const emptied = sanitizeNativeShellA11yEnv({
    GTK_MODULES: "gail:atk-bridge",
  });
  assert.equal(emptied.NO_AT_BRIDGE, "1");
  assert.equal("GTK_MODULES" in emptied, false);

  const optedIn = sanitizeNativeShellA11yEnv({
    CAIRN_ENABLE_A11Y: "1",
    GTK_MODULES: "gail:atk-bridge",
  });
  assert.equal(optedIn.NO_AT_BRIDGE, undefined);
  assert.equal(optedIn.GTK_MODULES, "gail:atk-bridge");

  const dir = await mkdtemp(join(tmpdir(), "cairn-native-a11y-"));
  try {
    const appDir = join(dir, "app");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "package.json"), '{"name":"cairn-shell"}\n');
    const envLog = join(dir, "spawn-env.json");
    const mockElectron = join(dir, "mock-electron.mjs");
    await writeFile(
      mockElectron,
      `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  NO_AT_BRIDGE: process.env.NO_AT_BRIDGE ?? null,
  GTK_MODULES: process.env.GTK_MODULES ?? null,
}));
const pipeIn = fs.createReadStream(null, { fd: 3 });
const pipeOut = fs.createWriteStream(null, { fd: 4 });
let buf = "";
pipeIn.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\0")) >= 0) {
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const req = JSON.parse(raw);
    if (req.method === "Browser.getVersion") {
      pipeOut.write(JSON.stringify({ id: req.id, result: { product: "Chrome/156.0.8078.109" } }) + "\\0");
    } else {
      pipeOut.write(JSON.stringify({ id: req.id, result: {} }) + "\\0");
    }
  }
});
process.on("SIGTERM", () => process.exit(0));
`,
    );
    await chmod(mockElectron, 0o755);

    const stateDir = join(dir, "fresh-state");
    const inst = await launchChrome(stateDir, {
      PATH: process.env.PATH ?? "",
      DISPLAY: ":99",
      CAIRN_SHELL: "native",
      CAIRN_SHELL_BIN: mockElectron,
      CAIRN_SHELL_APP: appDir,
      GTK_MODULES: "canberra-gtk-module:gail:atk-bridge",
      HTTP_PROXY: "http://127.0.0.1:7890",
    });
    try {
      const recorded = JSON.parse(await readFile(envLog, "utf8"));
      assert.equal(recorded.NO_AT_BRIDGE, "1");
      assert.equal(recorded.GTK_MODULES, "canberra-gtk-module");
      const proxyCache = JSON.parse(
        await readFile(join(stateDir, "proxy-cache.json"), "utf8"),
      );
      assert.equal(proxyCache.proxy, "http://127.0.0.1:7890");
    } finally {
      await inst.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Three-Zero clean launch contract: env, profile prefs, arguments, and discovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-trusted-launch-"));
  try {
    const cleanEnv = trustedChromeSpawnEnv({
      PATH: "/usr/bin",
      DISPLAY: ":0",
      GOOGLE_API_KEY: "no",
      GOOGLE_DEFAULT_CLIENT_ID: "no",
      GOOGLE_DEFAULT_CLIENT_SECRET: "no",
      CHROME_REMOTE_DEBUGGING_PORT: "9222",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: "--require=/tmp/bad.js",
      CAIRN_SHELL_SOCK: "/tmp/shell.sock",
      CAIRN_BOOT_URL: "https://example.com",
      CAIRN_SHELL: "native",
    });
    assert.equal(cleanEnv.PATH, "/usr/bin");
    assert.equal(cleanEnv.DISPLAY, ":0");
    for (const key of [
      "GOOGLE_API_KEY",
      "GOOGLE_DEFAULT_CLIENT_ID",
      "GOOGLE_DEFAULT_CLIENT_SECRET",
      "CHROME_REMOTE_DEBUGGING_PORT",
      "ELECTRON_RUN_AS_NODE",
      "NODE_OPTIONS",
      "CAIRN_SHELL_SOCK",
      "CAIRN_BOOT_URL",
      "CAIRN_SHELL",
    ]) {
      assert.equal(key in cleanEnv, false, `expected ${key} stripped`);
    }

    // Real user-provided GOOGLE_API_KEY (not "no") is preserved.
    assert.equal(
      trustedChromeSpawnEnv({ GOOGLE_API_KEY: "AIza-real" }).GOOGLE_API_KEY,
      "AIza-real",
    );

    // prepareTrustedChromeProfile creates First Run + minimal Preferences without signin lockout.
    const profileDir = join(dir, "trusted-profile");
    await prepareTrustedChromeProfile(profileDir);
    const firstRunStat = await stat(join(profileDir, "First Run"));
    assert.equal(firstRunStat.size, 0);
    const prefs = JSON.parse(
      await readFile(join(profileDir, "Default", "Preferences"), "utf8"),
    );
    assert.deepEqual(prefs, { browser: { has_seen_welcome_page: true } });
    assert.equal(prefs.signin, undefined);

    // Existing Preferences are never clobbered.
    await writeFile(
      join(profileDir, "Default", "Preferences"),
      JSON.stringify({ custom: true }),
    );
    await prepareTrustedChromeProfile(profileDir);
    assert.deepEqual(
      JSON.parse(
        await readFile(join(profileDir, "Default", "Preferences"), "utf8"),
      ),
      { custom: true },
    );

    // trustedChromeArguments enforces Three-Zero flags for Chromium and URL-only for Firefox.
    const chromeArgs = trustedChromeArguments(
      profileDir,
      "https://gemini.google.com/app",
      "chrome",
    );
    assert.deepEqual(chromeArgs, [
      `--user-data-dir=${profileDir}`,
      "--class=CairnTrusted",
      "https://gemini.google.com/app",
    ]);
    for (const forbidden of [
      "--remote-debugging-pipe",
      "--test-type",
      "--disable-blink-features=AutomationControlled",
      "--load-extension",
    ]) {
      assert.equal(
        chromeArgs.some((arg) => arg.includes(forbidden)),
        false,
      );
    }
    assert.deepEqual(
      trustedChromeArguments(
        profileDir,
        "https://accounts.google.com",
        "firefox",
      ),
      ["https://accounts.google.com"],
    );
    assert.throws(
      () => trustedChromeArguments(profileDir, "javascript:alert(1)", "chrome"),
      (err) => err.code === "E_INVALID_URL",
    );
    assert.throws(
      () => trustedChromeArguments(profileDir, "file:///etc/passwd", "chrome"),
      (err) => err.code === "E_INVALID_URL",
    );

    // discoverTrustedSystemBrowser skips Cairn-managed binaries and follows priority order.
    const binDir = join(dir, "bin");
    const optCairnChrome = await makeExecutable(dir, "opt/cairn/chrome/chrome");
    const cairnShellLink = join(binDir, "google-chrome-stable");
    await mkdir(binDir, { recursive: true });
    await symlink(optCairnChrome, cairnShellLink);
    const braveBin = await makeExecutable(binDir, "brave-browser");
    const firefoxBin = await makeExecutable(binDir, "firefox");
    assert.deepEqual(
      discoverTrustedSystemBrowser({
        env: { PATH: binDir },
        resolveExec: (name) => {
          if (name === "/opt/google/chrome/chrome") return undefined;
          if (name === "google-chrome-stable") return cairnShellLink;
          if (name === "brave-browser") return braveBin;
          if (name === "firefox") return firefoxBin;
          return undefined;
        },
      }),
      {
        binary: braveBin,
        kind: "brave",
      },
    );
    assert.deepEqual(
      discoverTrustedSystemBrowser({
        env: { PATH: binDir },
        resolveExec: (name) => (name === "firefox" ? firefoxBin : undefined),
      }),
      { binary: firefoxBin, kind: "firefox" },
    );
    assert.equal(
      discoverTrustedSystemBrowser({
        env: { PATH: "" },
        resolveExec: () => undefined,
      }),
      null,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("launchTrustedChrome reuses SingletonSocket cleanly and falls back to detached spawn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-trusted-exec-"));
  try {
    const profileDir = join(dir, "profile");
    const sockPath = join(dir, "singleton.sock");
    let receivedPayload = "";
    const unixServer = createServer((conn) => {
      conn.on("data", (chunk) => {
        receivedPayload += chunk.toString("utf8");
        conn.end("ACK\0");
      });
    });
    await new Promise((resolve) => unixServer.listen(sockPath, resolve));
    try {
      await mkdir(profileDir, { recursive: true });
      await symlink(sockPath, join(profileDir, "SingletonSocket"));

      const reused = await launchTrustedChrome(
        "https://gemini.google.com/app",
        {
          profileDir,
          browser: { binary: "/usr/bin/google-chrome-stable", kind: "chrome" },
          socketReuseTimeoutMs: 500,
        },
      );
      assert.equal(reused.launched, true);
      assert.equal(reused.reusedSocket, true);
      assert.equal(reused.kind, "chrome");
      const parts = receivedPayload.split("\0");
      assert.equal(parts[0], "START");
      assert.equal(parts[2], "/usr/bin/google-chrome-stable");
      assert.equal(parts[3], `--user-data-dir=${profileDir}`);
      assert.equal(parts[4], "--class=CairnTrusted");
      assert.equal(parts[5], "https://gemini.google.com/app");
    } finally {
      await new Promise((resolve) => unixServer.close(resolve));
    }

    // Without active socket, spawns detached cleanly with clean env/args.
    const argsOut = join(dir, "spawn-args.json");
    const envOut = join(dir, "spawn-env.json");
    const mockChrome = join(dir, "mock-chrome");
    await writeFile(
      mockChrome,
      `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null,
  CHROME_REMOTE_DEBUGGING_PORT: process.env.CHROME_REMOTE_DEBUGGING_PORT ?? null,
  CAIRN_SHELL: process.env.CAIRN_SHELL ?? null,
}));
`,
    );
    await chmod(mockChrome, 0o755);

    const freshProfile = join(dir, "fresh-profile");
    const spawned = await launchTrustedChrome(
      "https://accounts.google.com/ServiceLogin",
      {
        profileDir: freshProfile,
        browser: { binary: mockChrome, kind: "chrome" },
        env: {
          PATH: process.env.PATH ?? "",
          GOOGLE_API_KEY: "no",
          CHROME_REMOTE_DEBUGGING_PORT: "9222",
          CAIRN_SHELL: "native",
        },
      },
    );
    assert.equal(spawned.launched, true);
    assert.equal(spawned.reusedSocket, false);

    // Wait briefly for detached mock process to flush JSON files.
    for (let i = 0; i < 40; i++) {
      try {
        await stat(envOut);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    assert.deepEqual(JSON.parse(await readFile(argsOut, "utf8")), [
      `--user-data-dir=${freshProfile}`,
      "--class=CairnTrusted",
      "https://accounts.google.com/ServiceLogin",
    ]);
    assert.deepEqual(JSON.parse(await readFile(envOut, "utf8")), {
      GOOGLE_API_KEY: null,
      CHROME_REMOTE_DEBUGGING_PORT: null,
      CAIRN_SHELL: null,
    });

    const missing = await launchTrustedChrome("https://example.com", {
      browser: null,
    });
    assert.deepEqual(missing, {
      launched: false,
      url: "https://example.com",
      reason: "no_system_browser",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const {
  attachDockCairn,
  resolveDockCdpSocketCandidates,
  validateUnixSocketSecurity,
} = launcher;

async function dockFixture(t, reply) {
  const root = await mkdtemp(join(tmpdir(), "cda-"));
  const path = join(root, "dock.sock");
  const calls = [];
  const clients = new Set();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (data) => {
      pending += data;
      for (let i = pending.indexOf("\0"); i !== -1; i = pending.indexOf("\0")) {
        const req = JSON.parse(pending.slice(0, i));
        pending = pending.slice(i + 1);
        calls.push(req.method);
        const result = reply?.(req);
        if (result)
          socket.write(JSON.stringify({ id: req.id, ...result }) + "\0");
      }
    });
  });
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(path, resolve),
  );
  await chmod(path, 0o600);
  await writeFile(path + ".lock", "external-owner", { mode: 0o600 });
  return { root, path, server, calls };
}

test("Dock discovery orders explicit, XDG, macOS private TMPDIR, cache; never shared TMPDIR", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cda-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "dock.sock");
  const env = {
    CAIRN_CDP_SOCKET: path,
    XDG_RUNTIME_DIR: "/run/user/123",
    TMPDIR: root,
  };
  assert.deepEqual(
    resolveDockCdpSocketCandidates(env, "darwin", "/Users/test"),
    [
      path,
      "/run/user/123/cairn-cdp.sock",
      join(root, "cairn-cdp.sock"),
      "/Users/test/Library/Caches/cairn/cairn-cdp.sock",
    ],
  );
  assert.deepEqual(
    resolveDockCdpSocketCandidates({ TMPDIR: "/tmp" }, "darwin", "/Users/test"),
    ["/Users/test/Library/Caches/cairn/cairn-cdp.sock"],
  );
  assert.deepEqual(resolveDockCdpSocketCandidates(env, "linux", "/home/test"), [
    path,
    "/run/user/123/cairn-cdp.sock",
    "/home/test/.cache/cairn/cairn-cdp.sock",
  ]);
});

test("Dock socket rejects unsafe paths, parent ownership/modes, and socket ownership/modes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cda-"));
  const path = join(root, "dock.sock");
  await writeFile(path, "", { mode: 0o600 });
  await writeFile(path + ".lock", "");
  const uid = process.getuid();
  const lstatSync = fs.lstatSync;
  let socketUid = uid;
  fs.lstatSync = (name, ...args) => {
    const stat = lstatSync(name, ...args);
    if (name === path) {
      stat.isSocket = () => true;
      stat.uid = socketUid;
    }
    return stat;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    fs.lstatSync = lstatSync;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  assert.doesNotThrow(() => validateUnixSocketSecurity(path, uid));
  const link = join(root, "link.sock");
  await symlink(path, link);
  assert.throws(() => validateUnixSocketSecurity(link, uid), /symbolic link/i);
  const dirLink = join(root, "linked-dir");
  await symlink(root, dirLink);
  assert.throws(
    () => validateUnixSocketSecurity(join(dirLink, "dock.sock"), uid),
    /parent/i,
  );
  assert.throws(
    () => validateUnixSocketSecurity("/tmp/dock.sock", uid),
    /shared/i,
  );
  assert.throws(
    () => validateUnixSocketSecurity(path, uid + 1),
    /parent.*owner/i,
  );
  socketUid++;
  assert.throws(() => validateUnixSocketSecurity(path, uid), /socket.*owner/i);
  socketUid--;
  assert.throws(
    () => validateUnixSocketSecurity(path + ".lock", uid),
    /not a socket/i,
  );
  for (const mode of [0o010, 0o020, 0o040, 0o001, 0o002, 0o004, 0o644]) {
    await chmod(path, mode);
    assert.throws(() => validateUnixSocketSecurity(path, uid), /permissions/i);
  }
  await chmod(path, 0o600);
  for (const mode of [0o720, 0o702, 0o1777]) {
    await chmod(root, mode);
    assert.throws(() => validateUnixSocketSecurity(path, uid), /writable/i);
  }
  await chmod(root, 0o700);
  for (const candidate of [
    "relative.sock",
    path + "\0suffix",
    path + "x".repeat(110),
    root + "//dock.sock",
  ]) {
    assert.throws(() => validateUnixSocketSecurity(candidate, uid), /path/i);
  }
});

test("verified borrowed Dock detach leaves listener, inode and lock intact", async (t) => {
  const result = { product: "Cairn/159.0.0.0", protocolVersion: "1.3" };
  const { path, server, calls } = await dockFixture(t, () => ({ result }));
  const before = await lstat(path);
  const beforeLock = await lstat(path + ".lock");
  const remote = await attachDockCairn({ socketPath: path });
  assert.equal(remote.ownedProcess, false);
  assert.equal(remote.process, undefined);
  assert.deepEqual(remote.versionInfo, result);
  await remote.close();
  await remote.close();
  assert.equal(server.listening, true);
  assert.equal((await lstat(path)).ino, before.ino);
  assert.equal((await lstat(path + ".lock")).ino, beforeLock.ino);
  assert.equal(await readFile(path + ".lock", "utf8"), "external-owner");
  const reattached = await attachDockCairn({ socketPath: path });
  await reattached.close();
  assert.deepEqual(calls, ["Browser.getVersion", "Browser.getVersion"]);
});

test("Dock attach fails closed before navigation on missing socket or rejected handshake", async (t) => {
  const { root, path, server, calls } = await dockFixture(t, () => ({
    result: {},
  }));
  await assert.rejects(
    attachDockCairn({
      env: { CAIRN_CDP_SOCKET: join(root, "missing.sock") },
      home: root,
    }),
    /Dock Cairn.*missing/i,
  );
  await assert.rejects(
    attachDockCairn({ socketPath: path }),
    /Browser.getVersion/i,
  );
  assert.equal(server.listening, true);
  assert.equal((await lstat(path)).isSocket(), true);
  assert.equal(await readFile(path + ".lock", "utf8"), "external-owner");
  assert.deepEqual(calls, ["Browser.getVersion"]);
});

test("validateUnixSocketSecurity respects platform path cap and rejects non-sticky world-writable grandparent", async (t) => {
  const uid = process.getuid();
  const base = await mkdtemp(join(tmpdir(), "cairn-gp-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const childDir = join(base, "priv");
  await mkdir(childDir, { mode: 0o700 });
  const sockPath = join(childDir, "dock.sock");
  const server = createServer();
  t.after(() => new Promise((done) => server.close(done)));
  await new Promise((done, fail) =>
    server.once("error", fail).listen(sockPath, done),
  );
  await chmod(sockPath, 0o600);
  await chmod(base, 0o777);
  assert.throws(
    () => validateUnixSocketSecurity(sockPath, uid),
    /untrusted parent ancestor/i,
  );
  await chmod(base, 0o700);
  assert.ok(validateUnixSocketSecurity(sockPath, uid, process.platform));
  const len105 = "/" + "a".repeat(104);
  assert.throws(
    () => validateUnixSocketSecurity(len105, uid, "darwin"),
    /Invalid Dock Cairn/i,
  );
});

test("Darwin canonical profile is isolated by backend, lifetime and overrides", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const state = join(root, "runtime");
  await mkdir(state);
  const executable = join(root, "chromium");
  const env = { CAIRN_BACKEND: "chromium" };
  const canonical = join(
    home,
    "Library",
    "Application Support",
    "Cairn",
    "Chromium",
  );
  assert.equal(launcher.resolveDarwinCanonicalProfileDir(home), canonical);
  const prepare = (options = {}) =>
    launcher.prepareChromeProfile(
      state,
      executable,
      options.headless ?? false,
      options.ephemeral ?? false,
      "Chromium 159.0.0.0",
      options.explicit,
      { ...env, ...options.env },
      { platform: options.platform ?? "darwin", home },
    );
  assert.equal(await prepare(), canonical);
  const preference = join(canonical, "Default", "Preferences");
  const singleton = join(canonical, "SingletonLock");
  await mkdir(dirname(preference));
  await writeFile(preference, '{"preserve":true}');
  await symlink("dock-999999999", singleton);
  const sentinel = await lstat(singleton);
  assert.equal(await prepare({ env: { CAIRN_DECLUTTER: "1" } }), canonical);
  assert.equal(await readFile(preference, "utf8"), '{"preserve":true}');
  assert.equal((await lstat(singleton)).ino, sentinel.ino);
  const lastVersion = join(canonical, "Last Version");
  await writeFile(lastVersion, "160.0.0.0");
  await assert.rejects(
    prepare(),
    /Cannot safely open the canonical Cairn profile/,
  );
  assert.equal(await readFile(lastVersion, "utf8"), "160.0.0.0");
  assert.equal((await lstat(singleton)).ino, sentinel.ino);

  for (const options of [
    { platform: "linux" },
    { headless: true },
    { env: { EGO_LINUX_STATE_DIR: "isolated" } },
    { env: { CAIRN_LINUX_STATE_DIR: "isolated" } },
    { env: { CAIRN_BACKEND: "electron" } },
  ]) {
    const dirname = launcher.defaultProfileDirName(
      options.headless ?? false,
      executable,
      "Chromium 159",
      "chrome",
    );
    assert.equal(await prepare(options), join(state, dirname));
  }
  const ephemeral = await prepare({ ephemeral: true });
  assert.equal(dirname(ephemeral), state);
  assert.match(ephemeral.slice(state.length + 1), /^profile-[A-Za-z0-9]+$/);
  const explicit = join(root, "explicit");
  const envProfile = join(root, "profile-env");
  const withEnv = { CAIRN_PROFILE_DIR: ` ${envProfile} ` };
  assert.equal(await prepare({ explicit, env: withEnv }), explicit);
  assert.equal(await prepare({ env: withEnv }), envProfile);
});

test("Darwin default Dock selection honors opt-outs and never falls back on rejection", async (t) => {
  const { openHostChrome } = await import("../../dist/src/linux/host.js");
  const root = await mkdtemp(join(tmpdir(), "cairn-dock-mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Fixture only marks a candidate as present; injected attach owns validation.
  const path = join(root, "cairn-cdp.sock");
  await writeFile(path, "");
  const env = { CAIRN_BACKEND: "chromium", CAIRN_CDP_SOCKET: path };
  const failures = [];
  const attach = async ({ platform }) => `attached:${platform}`;
  const launch = async () => "launched";
  const open = (overrides = {}, platform = "darwin", extra = {}) =>
    openHostChrome(
      root,
      { ...env, ...overrides },
      { attach, launch, platform, ...extra },
    );

  for (const value of [undefined, "", " "]) {
    assert.equal(await open({ CAIRN_DOCK_ATTACH: value }), "attached:darwin");
  }
  for (const [overrides, platform] of [
    [{ CAIRN_DOCK_ATTACH: "0" }, "darwin"],
    [{ CAIRN_HEADLESS: "1" }, "darwin"],
    [{ EGO_LINUX_HEADLESS: "1" }, "darwin"],
    [{ EGO_CHROME_EPHEMERAL: "1" }, "darwin"],
    [{ EGO_LINUX_STATE_DIR: root }, "darwin"],
    [{ CAIRN_LINUX_STATE_DIR: root }, "darwin"],
    [{ CAIRN_PROFILE_DIR: root }, "darwin"],
    [{ CAIRN_BACKEND: "electron" }, "darwin"],
    [{ CAIRN_BACKEND: "", CAIRN_SHELL: "native" }, "darwin"],
    [{}, "linux"],
  ]) {
    assert.equal(await open(overrides, platform), "launched");
  }
  assert.equal(
    await open({ CAIRN_CDP_SOCKET: join(root, "missing") }),
    "launched",
  );
  assert.equal(
    await open({ CAIRN_DOCK_ATTACH: "auto" }, "linux"),
    "attached:linux",
  );
  assert.equal(
    await open({ CAIRN_DOCK_ATTACH: "1", CAIRN_HEADLESS: "1" }),
    "attached:darwin",
  );
  for (const mode of [undefined, "auto", "1"]) {
    await assert.rejects(
      open({ CAIRN_DOCK_ATTACH: mode }, "darwin", {
        attach: async () => {
          throw new Error("unsafe Dock endpoint");
        },
        launch: async () => {
          failures.push(mode);
        },
      }),
      /unsafe Dock endpoint/,
    );
  }
  assert.deepEqual(failures, []);
});
