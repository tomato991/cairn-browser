import test from "node:test";
import assert from "node:assert/strict";

import {
  PUBLIC_API_SCHEMA,
  validatePublicApiOptions,
} from "../dist/src/public-api-schema.js";

test("the public API schema contains the v2 entry points and object methods", () => {
  const names = new Set(PUBLIC_API_SCHEMA.map((entry) => entry.name));
  for (const name of [
    "profiles",
    "listTaskSpaces",
    "taskSpace",
    "claimTaskSpace",
    "takeOverTaskSpace",
    "TaskSpace.spaceId",
    "TaskSpace.userPage",
    "TaskSpace.pages",
    "TaskSpace.tabs",
    "TaskSpace.newPage",
    "TaskSpace.finish",
    "Page.snapshot",
    "Page.prewarm",
    "Page.network",
    "Page.responseBody",
    "Page.waitForNetworkResponse",
    "Page.reload",
    "Page.targetId",
    "Page.waitForEvent",
    "Download.page",
    "Download.url",
    "Download.suggestedFilename",
    "Download.saveAs",
    "Download.path",
    "Download.failure",
    "Download.cancel",
    "Download.delete",
    "Page.waitForURL",
    "Page.waitForTimeout",
    "Page.waitForFunction",
    "Page.acceptDialog",
    "Page.dismissDialog",
    "Page.focus",
    "Page.press",
    "Page.type",
    "Page.batch",
    "Page.selectOption",
    "Page.keyboard.press",
    "Page.keyboard.paste",
    "TaskSpace.playbook",
    "TaskSpace.parallel",
    "Page.sense",
    "Page.extract",
    "Page.discoverApis",
    "Page.queryApi",
    "Page.actIntent",
    "Page.smartFill",
    "Page.dismissObstacles",
    "Page.diagnose",
    "Page.runPlaybook",
  ]) {
    assert(names.has(name), `missing public API schema entry: ${name}`);
  }
  assert.equal(names.has("showTaskState"), false);
  assert.equal(names.has("TaskSpace.listPages"), false);
  assert.equal(names.has("TaskSpace.close"), false);
  assert.equal(names.has("Page.scrollBy"), false);
});

test("Page.waitForFunction documents what it resolves to", () => {
  const { summary } = PUBLIC_API_SCHEMA.find(
    (entry) => entry.name === "Page.waitForFunction",
  );
  assert.match(summary, /resolves? to true, not (that|the predicate's) value/i);
  assert.match(summary, /page\.evaluate\(\)/);
});

test("schema-driven option validation rejects unknown and invalid fields", () => {
  validatePublicApiOptions("taskSpace", { profileId: "Profile 2" });
  validatePublicApiOptions("Page.click", {
    button: "left",
    clickCount: 2,
    delay: 0,
    force: true,
    timeout: 500,
    label: "open account settings",
  });
  validatePublicApiOptions("Page.mouse.wheel", {
    label: "scroll project board",
  });
  validatePublicApiOptions("Page.fetch", { saveAs: "/tmp/image.png" });
  validatePublicApiOptions("Page.screenshot", {
    path: "/tmp/image.png",
    scale: "css",
  });
  validatePublicApiOptions("Page.snapshot", {
    scope: "subtree",
    root: "@21",
  });
  validatePublicApiOptions("Page.snapshot", {
    mode: "interactive",
    budgetKb: 4,
    diff: true,
  });
  validatePublicApiOptions("Page.prewarm", {
    timeout: 1_000,
    mode: "interactive",
    maxTokens: 200,
  });
  validatePublicApiOptions("Page.click", { diff: true });
  validatePublicApiOptions("Page.batch", {
    stopOnError: false,
    finalSettle: true,
  });
  validatePublicApiOptions("Page.network", {
    since: "last",
    filter: { urlIncludes: "/api", status: "ok", currentDocument: true },
    maxEntries: 20,
    maxTokens: 800,
    includeQuery: false,
    detail: true,
  });
  validatePublicApiOptions("Page.responseBody", { maxBytes: 1024 });
  validatePublicApiOptions("Page.waitForNetworkResponse", {
    timeout: 5_000,
    since: "last",
    method: "POST",
    extract: false,
    maxBytes: 4096,
  });
  validatePublicApiOptions("TaskSpace.finish", { keep: [] });
  validatePublicApiOptions("TaskSpace.finish", { keep: ["p2"] });
  validatePublicApiOptions("TaskSpace.finish", { keep: "all" });
  for (const waitUntil of [
    "commit",
    "domcontentloaded",
    "load",
    "networkidle",
  ]) {
    validatePublicApiOptions("Page.goto", {
      referer: "https://example.test/source",
      waitUntil,
    });
  }

  assert.throws(
    () => validatePublicApiOptions("taskSpace", { profileId: "" }),
    /taskSpace profileId must be a non-empty string/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.click", { trial: true }),
    /unknown option: trial\. Expected: await page\.click\(selector, \{ action\?, button\?, clickCount\?, delay\?, position\?, force\?, timeout\?, label\?, settle\?, heal\?, diff\? \}\)/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.screenshot", { scale: "invalid" }),
    /scale must be one of css/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.screenshot", { scale: "device" }),
    /scale must be one of css/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.goto", { timeout: 0 }),
    /timeout must be a positive number of milliseconds/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.goto", { waitUntil: "interactive" }),
    /waitUntil must be one of commit, domcontentloaded, load, networkidle/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.snapshot", { root: 21 }),
    /root must be a non-empty string/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.snapshot", { budgetKb: 0 }),
    /budgetKb must be a positive number/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.snapshot", { budgetKb: "4" }),
    /budgetKb must be a positive number/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.batch", { stopOnError: "no" }),
    /stopOnError must be boolean/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.waitForFunction", { polling: 0 }),
    /polling must be a positive number of milliseconds/,
  );
  assert.throws(
    () => validatePublicApiOptions("Page.click", { button: "primary" }),
    /button must be one of left, middle, right/,
  );
  assert.throws(
    () => validatePublicApiOptions("TaskSpace.finish", { keep: true }),
    /keep must be "all" or an array of unique non-empty Page labels/,
  );
  assert.throws(
    () => validatePublicApiOptions("TaskSpace.finish", { keep: ["p2", "p2"] }),
    /keep must be "all" or an array of unique non-empty Page labels/,
  );

  validatePublicApiOptions("taskSpace", { persistAuth: true });
  validatePublicApiOptions("taskSpace", { persistAuth: false });
  validatePublicApiOptions("taskSpace", { persistAuth: "github-slot" });
  assert.throws(
    () => validatePublicApiOptions("taskSpace", { persistAuth: 123 }),
    /persistAuth must be booleanOrString/,
  );

  validatePublicApiOptions("TaskSpace.handOff", {});
  validatePublicApiOptions("TaskSpace.handOff", {
    reason: "Sign in",
    actionLabel: "Done",
    timeoutMs: 30_000,
  });
  assert.throws(
    () => validatePublicApiOptions("TaskSpace.handOff", { reason: "" }),
    /reason must be a non-empty string/,
  );
  assert.throws(
    () => validatePublicApiOptions("TaskSpace.handOff", { actionLabel: "" }),
    /actionLabel must be a non-empty string/,
  );
  assert.throws(
    () => validatePublicApiOptions("TaskSpace.handOff", { timeoutMs: 0 }),
    /timeoutMs must be a positive number of milliseconds/,
  );
  assert.throws(
    () => validatePublicApiOptions("TaskSpace.handOff", { extra: true }),
    /unknown option: extra/,
  );

  validatePublicApiOptions("TaskSpace.waitForControl", { timeoutMs: 5_000 });
  assert.throws(
    () =>
      validatePublicApiOptions("TaskSpace.waitForControl", { timeoutMs: 0 }),
    /timeoutMs must be a positive number of milliseconds/,
  );
});
