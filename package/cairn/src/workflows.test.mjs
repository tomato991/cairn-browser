import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function workflow(name) {
  return readFileSync(
    new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
    "utf8",
  );
}

function releaseGuards(github) {
  const source = workflow("ci");
  const expressions = [
    source.match(/SHOULD_RELEASE: \$\{\{\s*(.*?)\s*\}\}/)?.[1],
    source.match(/^  release:\n    if: (.+)$/m)?.[1],
  ];
  return expressions.map((expression) => {
    assert.ok(expression, "release guard must be present");
    // These workflow guards use the shared JS/GitHub expression subset.
    return new Function("github", "startsWith", `return (${expression});`)(
      github,
      (value, prefix) => value.toLowerCase().startsWith(prefix.toLowerCase()),
    );
  });
}

test("branch pushes and pull requests do not package or publish releases", () => {
  for (const branch of ["dev", "main", "2.0.0-beta-dev"]) {
    assert.deepEqual(
      releaseGuards({
        event_name: "push",
        ref: `refs/heads/${branch}`,
        ref_name: branch,
      }),
      [false, false],
      branch,
    );
  }
  assert.deepEqual(
    releaseGuards({
      event_name: "pull_request",
      ref: "refs/pull/1/merge",
      ref_name: "1/merge",
    }),
    [false, false],
  );
});

test("beta and stable tag pushes retain both release guards", () => {
  for (const tag of ["v2.0.0-beta.9", "v2.0.0"]) {
    assert.deepEqual(
      releaseGuards({
        event_name: "push",
        ref: `refs/tags/${tag}`,
        ref_name: tag,
      }),
      [true, true],
      tag,
    );
  }
});
