import assert from "node:assert/strict";
import { lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:net";
import {
  chromeArguments,
  clearStaleSingleton,
  detectLocalProxy,
  needsProxyDetection,
  proxyCandidates,
  resolveHeadless,
  resolveProxyArgs,
} from "../../dist/src/linux/launcher.js";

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
  assert.equal(resolveHeadless({}), true);
  assert.equal(
    resolveHeadless({ EGO_LINUX_HEADLESS: "0", DISPLAY: ":1" }),
    false,
  );
  assert.equal(
    resolveHeadless({ EGO_LINUX_HEADLESS: "1", DISPLAY: ":1" }),
    true,
  );
});

test("chrome arguments include stability flags and a final about:blank", () => {
  const headless = chromeArguments("/tmp/p", true, { EGO_LINUX_HEADLESS: "1" });
  assert.ok(headless.includes("--class=EgoBrowser"));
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
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--window-size=1920,1080",
  ];
  for (const headless of [true, false]) {
    const args = chromeArguments(
      "/tmp/p",
      headless,
      headless ? { EGO_LINUX_HEADLESS: "1" } : { DISPLAY: ":1" },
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
