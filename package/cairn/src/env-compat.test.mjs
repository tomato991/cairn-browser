import test from "node:test";
import assert from "node:assert/strict";

import { applyCairnEnvAliases } from "../dist/src/env-compat.js";

test("CAIRN_* overrides an existing EGO_* value", () => {
  const env = { CAIRN_CHROME_BIN: "/from/cairn", EGO_CHROME_BIN: "/from/ego" };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.equal(env.EGO_CHROME_BIN, "/from/cairn");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /CAIRN_CHROME_BIN overrides EGO_CHROME_BIN/);
});

test("an EGO-only value still works and warns once as deprecated", () => {
  const env = { EGO_BROWSER_SECURITY: "open" };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.equal(env.EGO_BROWSER_SECURITY, "open");
  assert.equal(env.CAIRN_BROWSER_SECURITY, undefined);
  assert.equal(warnings.length, 1);
  assert.equal(
    warnings[0],
    "EGO_BROWSER_SECURITY is deprecated for user-facing config; use CAIRN_BROWSER_SECURITY",
  );
});

test("CAIRN_* fills a missing EGO_* without a deprecation warning", () => {
  const env = { CAIRN_LINUX_HEADLESS: "1" };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.equal(env.EGO_LINUX_HEADLESS, "1");
  assert.deepEqual(warnings, []);
});

test("an environment without CAIRN_* or EGO_* stays silent", () => {
  const env = { PATH: "/usr/bin", HOME: "/home/user" };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/user" });
  assert.deepEqual(warnings, []);
});

test("repeat passes are idempotent and do not warn again", () => {
  const env = {
    CAIRN_CHROME_BIN: "/from/cairn",
    EGO_CHROME_BIN: "/from/ego",
    EGO_BROWSER_SECURITY: "open",
  };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));
  const afterFirst = { ...env };
  applyCairnEnvAliases(env, (line) => warnings.push(line));
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.deepEqual(env, afterFirst);
  assert.equal(warnings.length, 2);
  assert.equal(warnings.filter((line) => line.includes("overrides")).length, 1);
  assert.equal(
    warnings.filter((line) => line.includes("deprecated")).length,
    1,
  );
});

test("CAIRN_* with undefined value suppresses EGO_* deprecation warning", () => {
  const env = {
    CAIRN_BROWSER_SECURITY: undefined,
    EGO_BROWSER_SECURITY: "open",
  };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.equal(env.EGO_BROWSER_SECURITY, "open");
  assert.equal(warnings.length, 0);
});

test("CAIRN_* overrides even if EGO_* was set after first pass", () => {
  const env = { EGO_CHROME_BIN: "/from/ego" };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));
  env.CAIRN_CHROME_BIN = "/from/cairn";
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.equal(env.EGO_CHROME_BIN, "/from/cairn");
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /CAIRN_CHROME_BIN overrides EGO_CHROME_BIN/);
});

test("a CAIRN_* echoed to an equal EGO_* stays silent on later passes", () => {
  const env = { CAIRN_BIN: "/opt/cairn" };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.equal(env.EGO_BIN, "/opt/cairn");
  assert.deepEqual(warnings, []);
});

test("an internally mirrored default does not warn as a conflict", () => {
  const env = {
    EGO_BROWSER_STATE_DIR: "/home/user/.ego-browser/page-state",
    CAIRN_BROWSER_STATE_DIR: "/home/user/.ego-browser/page-state",
  };
  const warnings = [];
  applyCairnEnvAliases(env, (line) => warnings.push(line));

  assert.deepEqual(warnings, []);
});
