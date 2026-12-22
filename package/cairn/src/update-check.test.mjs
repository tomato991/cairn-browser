import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildUpgradePlan,
  CACHE_TTL_MS,
  checkForUpdates,
  compareStableSemVer,
  defaultUpdateCachePath,
  getUpdateCheckDisableReason,
  isUpdateAvailable,
  nextBackoffMs,
  parseRetryAfterMs,
  parseStableSemVer,
  readUpdateSnapshotSync,
  recordRateLimitedNotice,
  shouldEmitRateLimitedNotice,
  STALE_AFTER_MS,
  supportsEnvProxyFetch,
} from "../dist/src/update-check.js";
import { runMain } from "../dist/src/run.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "cairn-update-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeRes(status, body, headers = {}) {
  const lower = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("strict SemVer filters prerelease/draft and refuses rollback", () => {
  assert.deepEqual(parseStableSemVer("v3.1.0"), [3, 1, 0]);
  assert.equal(parseStableSemVer("3.2.0-beta.1"), null);
  assert.equal(parseStableSemVer("chromium-159.0.8154.58"), null);
  assert.equal(compareStableSemVer("3.2.0", "3.1.0"), 1);
  assert.equal(isUpdateAvailable("3.1.0", "3.2.0"), true);
  assert.equal(isUpdateAvailable("3.1.0", "3.1.0"), false);
  assert.equal(isUpdateAvailable("3.1.0", "3.0.0"), false);
  assert.equal(isUpdateAvailable("3.1.0", "3.2.0-rc.1"), false);
});

test("env opt-outs honor CAIRN_* precedence, readonly mode, CI, and emit zero HTTP/writes", async () => {
  await withTempDir(async (dir) => {
    const cachePath = join(dir, "update-check.json");
    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls += 1;
      return makeRes(200, { tag_name: "v9.9.9" });
    };
    const disabledEnvs = [
      { CAIRN_UPDATE_CHECK: "0" },
      { EGO_UPDATE_CHECK: "0" },
      { CI: "true" },
      { DO_NOT_TRACK: "1" },
      { NO_UPDATE_NOTIFIER: "1" },
      { CAIRN_MCP_READONLY: "1" },
      { EGO_MCP_READONLY: "1" },
    ];
    for (const env of disabledEnvs) {
      const snap = await checkForUpdates({
        env,
        cachePath,
        fetchImpl,
        refresh: true,
      });
      assert.equal(snap.status, "disabled");
      assert.equal(snap.humanConfirmationRequired, true);
      assert.equal(snap.autoDownloadAllowed, false);
    }
    assert.equal(fetchCalls, 0);
    assert.equal(
      getUpdateCheckDisableReason({
        CAIRN_UPDATE_CHECK: "1",
        EGO_UPDATE_CHECK: "0",
      }),
      null,
    );
    const snap = readUpdateSnapshotSync({
      env: { CAIRN_UPDATE_CHECK: "0" },
      cachePath,
    });
    assert.equal(snap.status, "disabled");
  });
});

test("REST fetch validates 1-hop redirects, rejects off-host/2-hop, enforces 64KiB cap and backoff", async () => {
  await withTempDir(async (dir) => {
    const cachePath = join(dir, "update-check.json");
    const baseNow = 1_790_000_000_000;

    // 1-hop redirect to github.com succeeds and writes 0600 cache
    let calls = 0;
    const snapOk = await checkForUpdates({
      env: {},
      cachePath,
      nowMs: baseNow,
      currentVersion: "3.1.0",
      fetchImpl: async (url, init) => {
        calls += 1;
        assert.equal(init.redirect, "manual");
        if (calls === 1) {
          return makeRes(302, "", {
            location: "https://api.github.com/repositories/1/releases/latest",
          });
        }
        assert.equal(
          url,
          "https://api.github.com/repositories/1/releases/latest",
        );
        return makeRes(200, {
          tag_name: "v3.2.0",
          html_url:
            "https://github.com/tomato991/cairn-browser/releases/tag/v3.2.0",
          published_at: "2026-12-23T00:00:00Z",
          draft: false,
          prerelease: false,
          assets: [{ name: "cairn-3.2.0-amd64.deb" }, { name: "SHA256SUMS" }],
        });
      },
    });
    assert.equal(snapOk.status, "ok");
    assert.equal(snapOk.updateAvailable, true);
    assert.equal(snapOk.latestVersion, "3.2.0");
    assert.equal(snapOk.hasSha256Sums, true);
    assert.equal(snapOk.hasLinuxDeb, true);
    assert.equal(snapOk.hasMacosDmg, false);
    assert.equal(statSync(cachePath).mode & 0o777, 0o600);

    // Off-host redirect rejected
    const badHost = await checkForUpdates({
      env: {},
      cachePath: join(dir, "offhost.json"),
      nowMs: baseNow,
      fetchImpl: async () =>
        makeRes(302, "", { location: "https://evil.example/release" }),
    });
    assert.equal(badHost.status, "redirect_rejected");

    // 2-hop redirect rejected
    const twoHop = await checkForUpdates({
      env: {},
      cachePath: join(dir, "twohop.json"),
      nowMs: baseNow,
      fetchImpl: async () =>
        makeRes(302, "", {
          location:
            "https://api.github.com/repos/tomato991/cairn-browser/releases/latest",
        }),
    });
    assert.equal(twoHop.status, "redirect_rejected");

    // Rate limit 429 honors Retry-After and backoff schedule
    assert.equal(parseRetryAfterMs("120", baseNow), 120_000);
    assert.deepEqual(
      [1, 2, 3, 4, 5].map(nextBackoffMs),
      [900_000, 3_600_000, 21_600_000, 86_400_000, 86_400_000],
    );
    const rlCache = join(dir, "rl.json");
    const rl = await checkForUpdates({
      env: {},
      cachePath: rlCache,
      nowMs: baseNow,
      fetchImpl: async () =>
        makeRes(429, "rate limit", { "retry-after": "300" }),
    });
    assert.equal(rl.status, "rate_limited");
    const stored = JSON.parse(readFileSync(rlCache, "utf8"));
    assert.equal(stored.nextRetryAtMs, baseNow + 300_000);

    // Oversized body rejected
    const big = await checkForUpdates({
      env: {},
      cachePath: join(dir, "big.json"),
      nowMs: baseNow,
      fetchImpl: async () => makeRes(200, "x".repeat(70_000)),
    });
    assert.equal(big.status, "invalid_response");

    // Draft / prerelease filtered cleanly
    const pre = await checkForUpdates({
      env: {},
      cachePath: join(dir, "pre.json"),
      nowMs: baseNow,
      fetchImpl: async () =>
        makeRes(200, { tag_name: "v4.0.0-alpha.1", prerelease: true }),
    });
    assert.equal(pre.status, "ok");
    assert.equal(pre.updateAvailable, false);
    assert.equal(pre.latestVersion, null);
  });
});

test("cache TTL, stale flag, corrupt recovery, clock skew, single-flight, and notice rate-limit", async () => {
  await withTempDir(async (dir) => {
    const cachePath = join(dir, "cache.json");
    const now = 1_790_000_000_000;

    // Corrupt cache recovered safely
    writeFileSync(cachePath, "{not-json", "utf8");
    chmodSync(cachePath, 0o600);
    assert.equal(
      readUpdateSnapshotSync({ env: {}, cachePath }).status,
      "corrupt_cache",
    );

    // Populate cache via 20 concurrent calls -> single-flight allows 1 fetch
    let fetchCount = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        checkForUpdates({
          env: {},
          cachePath,
          nowMs: now,
          currentVersion: "3.1.0",
          fetchImpl: async () => {
            fetchCount += 1;
            await new Promise((r) => setTimeout(r, 20));
            return makeRes(200, { tag_name: "v3.2.0" });
          },
        }),
      ),
    );
    assert.equal(fetchCount, 1);
    assert.ok(results.some((r) => r.status === "ok" && !r.fromCache));

    // Notice cooldown <= 1/day/version
    assert.equal(shouldEmitRateLimitedNotice(cachePath, "3.2.0", now), true);
    recordRateLimitedNotice(cachePath, "3.2.0", now);
    assert.equal(
      shouldEmitRateLimitedNotice(cachePath, "3.2.0", now + 60_000),
      false,
    );
    assert.equal(
      shouldEmitRateLimitedNotice(cachePath, "3.2.0", now + CACHE_TTL_MS),
      true,
    );

    // >7d marks stale; future clock skew marks stale
    assert.equal(
      readUpdateSnapshotSync({
        env: {},
        cachePath,
        nowMs: now + STALE_AFTER_MS + 1000,
      }).stale,
      true,
    );
    assert.equal(
      readUpdateSnapshotSync({
        env: {},
        cachePath,
        nowMs: now - 10 * 60 * 1000,
      }).stale,
      true,
    );
  });
});

test("proxy check, separate version fields, and human-confirmed upgrade plan gate", () => {
  assert.equal(supportsEnvProxyFetch("22.20.9"), false);
  assert.equal(supportsEnvProxyFetch("22.21.0"), true);
  assert.equal(supportsEnvProxyFetch("26.15.0"), true);
  assert.equal(
    defaultUpdateCachePath({ CAIRN_UPDATE_CACHE_FILE: "/tmp/custom.json" }),
    "/tmp/custom.json",
  );

  const baseSnap = {
    status: "ok",
    checkedAtMs: 1,
    stale: false,
    fromCache: true,
    updateAvailable: true,
    currentVersion: "3.1.0",
    latestVersion: "3.2.0",
    releaseUrl:
      "https://github.com/tomato991/cairn-browser/releases/tag/v3.2.0",
    publishedAt: null,
    installChannel: "linux_deb",
    upgradePolicy: "MANUAL_CONFIRM_REQUIRED",
    hasSha256Sums: true,
    hasMacosDmg: false,
    hasLinuxDeb: true,
    humanConfirmationRequired: true,
    autoDownloadAllowed: false,
    autoInstallAllowed: false,
    autoRestartAllowed: false,
    versions: {
      cliVersion: "3.1.0",
      productVersion: "3.1.0",
      chromiumVersion: "159.0.8154.58",
      protocolVersion: "6",
      skillVersion: "3.1.0",
    },
  };
  assert.equal(buildUpgradePlan(baseSnap).reasonCode, "CONFIRMATION_REQUIRED");
  assert.equal(
    buildUpgradePlan(baseSnap, { confirmed: true, activeTaskSpaceCount: 1 })
      .reasonCode,
    "ACTIVE_TASK_SPACES",
  );
  assert.equal(
    buildUpgradePlan(
      {
        ...baseSnap,
        installChannel: "source_checkout",
        upgradePolicy: "SOURCE_CHECKOUT_NO_AUTO_PULL",
      },
      { confirmed: true },
    ).reasonCode,
    "SOURCE_CHECKOUT_NO_AUTO_PULL",
  );
  assert.equal(
    buildUpgradePlan(
      {
        ...baseSnap,
        installChannel: "macos_app",
        upgradePolicy: "NOTICE_ONLY",
      },
      { confirmed: true },
    ).reasonCode,
    "MACOS_NOTICE_ONLY",
  );
  assert.equal(
    buildUpgradePlan({ ...baseSnap, hasSha256Sums: false }, { confirmed: true })
      .reasonCode,
    "MISSING_CHECKSUMS",
  );
  const ready = buildUpgradePlan(baseSnap, {
    confirmed: true,
    activeTaskSpaceCount: 0,
  });
  assert.equal(ready.allowed, true);
  assert.equal(ready.autoExecuted, false);
});

test("CLI check-update --json outputs pure JSON with separate versions and never emits notice on stdout", async () => {
  const prev = process.env.CAIRN_UPDATE_CHECK;
  process.env.CAIRN_UPDATE_CHECK = "0";
  let out = "";
  let err = "";
  try {
    const code = await runMain({
      argv: ["check-update", "--json"],
      stdout: {
        write: (s) => {
          out += s;
        },
      },
      stderr: {
        write: (s) => {
          err += s;
        },
      },
    });
    assert.equal(code, 0);
    assert.equal(err, "");
    assert.doesNotMatch(out, /\[cairn:notice\]/);
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, "disabled");
    assert.equal(parsed.humanConfirmationRequired, true);
    assert.equal(parsed.autoDownloadAllowed, false);
    assert.equal(parsed.autoInstallAllowed, false);
    assert.equal(parsed.autoRestartAllowed, false);
    assert.equal(typeof parsed.versions.productVersion, "string");
    assert.equal(typeof parsed.versions.protocolVersion, "string");
  } finally {
    if (prev === undefined) delete process.env.CAIRN_UPDATE_CHECK;
    else process.env.CAIRN_UPDATE_CHECK = prev;
  }
});
