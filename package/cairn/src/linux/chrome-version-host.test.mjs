import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinuxHost } from "../../dist/src/linux/host.js";

function makeHost(stateDir) {
  const chrome = {
    headless: true,
    binary:
      "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
    bridge: {
      async call(method) {
        if (method === "Browser.getVersion")
          return {
            product: "Chrome/158.0.8127.36",
            userAgent: "Mozilla/5.0 HeadlessChrome/158.0.8127.36",
          };
        return {};
      },
    },
  };
  const host = new LinuxHost(chrome, stateDir);
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);
  const call = (method, spaceId = null, args = []) =>
    host.enqueue(client, { method, spaceId, args });
  return { host, call };
}

async function withEnv(env, run) {
  const saved = {
    strict: process.env.EGO_CHROME_STRICT_VERSION,
    min: process.env.EGO_CHROME_MIN_VERSION,
    max: process.env.EGO_CHROME_MAX_VERSION,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, name] of [
      ["strict", "EGO_CHROME_STRICT_VERSION"],
      ["min", "EGO_CHROME_MIN_VERSION"],
      ["max", "EGO_CHROME_MAX_VERSION"],
    ]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  }
}

test("hello reports the Chrome version and support policy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrome-host-"));
  try {
    await withEnv(
      {
        EGO_CHROME_STRICT_VERSION: undefined,
        EGO_CHROME_MIN_VERSION: undefined,
        EGO_CHROME_MAX_VERSION: undefined,
      },
      async () => {
        const { host, call } = makeHost(dir);
        const info = await host.loadChromeVersionPolicy();
        assert.deepEqual(info, {
          version: "158.0.8127.36",
          supported: true,
          reason: "Chrome 158 is within the tested range 140-170",
          testedRange: "140-170",
        });
        const hello = await call("hello");
        assert.deepEqual(hello.chromeVersion, info);
        assert.equal(
          hello.chromeBinary,
          "/home/u/.cache/puppeteer/chrome/linux-152.0.7977.75/chrome-linux64/chrome",
        );
        assert.equal(hello.chromeChannel, "cft");
        const audit = await readFile(join(dir, "audit", "audit.jsonl"), "utf8");
        assert.match(audit, /"action":"chrome\.version"/);
        assert.match(audit, /"testedRange":"140-170"/);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("strict mode rejects an out-of-range Chrome version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrome-host-"));
  try {
    await withEnv(
      {
        EGO_CHROME_STRICT_VERSION: "1",
        EGO_CHROME_MAX_VERSION: "150",
      },
      async () => {
        const { host } = makeHost(dir);
        await assert.rejects(host.loadChromeVersionPolicy(), {
          error_code: "EGO_UNSUPPORTED_CHROME_VERSION",
        });
        const audit = await readFile(join(dir, "audit", "audit.jsonl"), "utf8");
        assert.match(audit, /unsupported_chrome_version/);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
