import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareChromeVersion,
  DEFAULT_CHROME_MAX_VERSION,
  DEFAULT_CHROME_MIN_VERSION,
  describeChromeSupport,
  isSupportedChromeVersion,
  parseChromeVersion,
} from "../../dist/src/linux/chrome-version.js";

const v = (major, minor = 0, build = 0, patch = 0) => ({
  major,
  minor,
  build,
  patch,
});

test("parses Chrome, Chromium and HeadlessChrome version text", () => {
  assert.deepEqual(parseChromeVersion("Google Chrome 158.0.8127.36"), {
    major: 158,
    minor: 0,
    build: 8127,
    patch: 36,
  });
  assert.deepEqual(parseChromeVersion("Chromium 159.0.1.2"), v(159, 0, 1, 2));
  assert.deepEqual(
    parseChromeVersion("/usr/bin/HeadlessChrome/158.0.8127.36"),
    v(158, 0, 8127, 36),
  );
  assert.equal(parseChromeVersion("Google Chrome 158"), null);
  assert.equal(parseChromeVersion("Chrome version: unknown"), null);
  assert.equal(parseChromeVersion(""), null);
  assert.equal(parseChromeVersion(undefined), null);
  assert.equal(parseChromeVersion(42), null);
  assert.equal(parseChromeVersion("1.2.3.4.5"), null);
});

test("compares versions lexicographically", () => {
  assert.equal(
    compareChromeVersion(v(158, 0, 8127, 36), v(158, 0, 8127, 36)),
    0,
  );
  assert.equal(compareChromeVersion(v(157), v(158)), -1);
  assert.equal(compareChromeVersion(v(159), v(158, 0, 8127, 36)), 1);
  assert.equal(compareChromeVersion(v(158, 1), v(158, 0, 9999)), 1);
});

test("supports the default 140-170 major range", () => {
  assert.equal(DEFAULT_CHROME_MIN_VERSION, 140);
  assert.equal(DEFAULT_CHROME_MAX_VERSION, 170);
  const env = {};
  assert.equal(isSupportedChromeVersion(v(139), {}, env), false);
  assert.equal(isSupportedChromeVersion(v(140), {}, env), true);
  assert.equal(isSupportedChromeVersion(v(170), {}, env), true);
  assert.equal(isSupportedChromeVersion(v(171), {}, env), false);
  assert.equal(isSupportedChromeVersion(null, {}, env), false);
});

test("environment overrides the range and ignores invalid values", () => {
  assert.equal(isSupportedChromeVersion(v(149), { min: 150 }, {}), false);
  assert.equal(isSupportedChromeVersion(v(150), { min: 150 }, {}), true);
  assert.equal(
    isSupportedChromeVersion(v(158), {}, { EGO_CHROME_MAX_VERSION: "150" }),
    false,
  );
  assert.equal(
    isSupportedChromeVersion(v(158), {}, { EGO_CHROME_MAX_VERSION: "170" }),
    true,
  );
  assert.equal(
    isSupportedChromeVersion(v(158), {}, { EGO_CHROME_MAX_VERSION: "nope" }),
    true,
  );
  assert.equal(
    isSupportedChromeVersion(v(158), {}, { EGO_CHROME_MIN_VERSION: "170" }),
    false,
  );
});

test("describeChromeSupport explains old, new, unknown and supported", () => {
  const env = {};
  assert.deepEqual(describeChromeSupport(v(158), {}, env), {
    supported: true,
    reason: "Chrome 158 is within the tested range 140-170",
    testedRange: "140-170",
  });
  assert.match(describeChromeSupport(v(120), {}, env).reason, /older/);
  assert.match(describeChromeSupport(v(171), {}, env).reason, /newer/);
  assert.match(
    describeChromeSupport(null, {}, env).reason,
    /could not be parsed/,
  );
  assert.equal(
    describeChromeSupport(v(158), {}, { EGO_CHROME_MAX_VERSION: "150" })
      .testedRange,
    "140-150",
  );
});
