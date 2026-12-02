import assert from "node:assert/strict";
import { lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  chromeArguments,
  clearStaleSingleton,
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
    "--proxy-bypass-list=localhost;127.0.0.1;::1;<-loopback>",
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
    "--proxy-bypass-list=localhost;127.0.0.1;::1;<-loopback>;*.example.com;10.0.0.1",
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
  assert.ok(headless.includes("--disable-component-update"));
  assert.ok(headless.includes("--disable-domain-reliability"));
  assert.ok(headless.includes("--disable-gpu"));
  assert.equal(headless.at(-1), "about:blank");
  const headed = chromeArguments("/tmp/p", false, { DISPLAY: ":1" });
  assert.ok(!headed.includes("--disable-gpu"));
  assert.ok(!headed.includes("--headless=new"));
  assert.equal(headed.at(-1), "about:blank");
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
