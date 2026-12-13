import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const packages = [
  "package/cairn",
  "package/cairn-shell",
  "plugins/cairn",
  "plugins/cairn-3d-studio",
  "plugins/cairn-video-studio",
];
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const required = [...packages, "."];
function command(dir) {
  if (dir === ".") return "node --test scripts/package-contract.test.mjs";
  if (dir === "package/cairn-shell")
    return "npm run test && node --test src/ui/ui.test.mjs";
  return "npm test";
}

function packageErrors(dir, pkg, lock) {
  const errors = [];
  const script = pkg.scripts?.test;
  if (
    typeof script !== "string" ||
    !script.trim() ||
    /no\s+test\s+specified/i.test(script)
  ) {
    errors.push(dir + ": missing or placeholder scripts.test");
  }

  const dependencies = dependencyFields.filter((field) => {
    if (!(field in pkg)) return false;
    const value = pkg[field];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(dir + ": invalid " + field);
      return false;
    }
    return Object.keys(value).length > 0;
  });
  if (dependencies.length) {
    if (dir !== "package/cairn") {
      errors.push(
        dir + ": zero-dependency package declares " + dependencies.join(", "),
      );
    }
    if (!Number.isInteger(lock?.lockfileVersion) || lock.lockfileVersion < 3) {
      errors.push(
        dir + ": requires package-lock.json with lockfileVersion >= 3",
      );
    }
  }
  return errors;
}

// Only recognize the workflow's two-space, block-style mappings and literal
// commands. Never credit a test in another job, a comment or a shell fragment.
function section(lines, key) {
  const start = lines.indexOf(key + ":");
  if (start < 0) return [];
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  ")) break;
    body.push(line.slice(2));
  }
  return body;
}

function ciErrors(yaml) {
  const lines = yaml
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.trimStart().startsWith("#"));
  const job = section(section(lines, "jobs"), "test");
  if (job.some((line) => /^["']?(if|continue-on-error)["']?\s*:/.test(line))) {
    return ["jobs.test must be unconditional and blocking"];
  }
  const defaults = section(section(job, "defaults"), "run");
  const main = defaults.includes("working-directory: package/cairn");
  const steps = section(job, "steps").join("\n").split(/^- /m).slice(1);
  const missing = new Set(required);
  for (const step of steps) {
    const fields = ("  " + step)
      .trimEnd()
      .split("\n")
      .map((line) => line.match(/^  (name|working-directory|run): (.+)$/));
    if (fields.some((match) => !match)) continue;
    const values = new Map(fields.map(([, key, value]) => [key, value]));
    if (values.size !== fields.length) continue;
    const dir =
      values.get("working-directory") ?? (main ? "package/cairn" : null);
    if (values.get("run") === command(dir)) missing.delete(dir);
  }
  return [...missing].map(
    (dir) => "jobs.test missing required step for " + dir,
  );
}

test("all packages are registered and comply with script and lock policy", () => {
  const found = ["package", "plugins"].flatMap((parent) =>
    readdirSync(join(root, parent))
      .map((name) => parent + "/" + name)
      .filter((dir) => existsSync(join(root, dir, "package.json"))),
  );
  assert.deepEqual(found.sort(), packages);
  for (const dir of found) {
    const read = (file) =>
      JSON.parse(readFileSync(join(root, dir, file), "utf8"));
    const lock = existsSync(join(root, dir, "package-lock.json"))
      ? read("package-lock.json")
      : null;
    assert.deepEqual(packageErrors(dir, read("package.json"), lock), []);
  }
});

test("jobs.test covers every package and the repository contract", () => {
  const yaml = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  assert.deepEqual(ciErrors(yaml), []);
});

test("dependency declarations cannot bypass the lock or zero-dependency policy", () => {
  for (const field of dependencyFields) {
    const pkg = { scripts: { test: "node --test" }, [field]: { foo: "1" } };
    for (const lockfileVersion of [undefined, 2, "3"]) {
      const errors = packageErrors("package/cairn", pkg, { lockfileVersion });
      assert.match(errors.join(), /package-lock\.json/);
    }
    assert.match(
      packageErrors("plugins/cairn", pkg, null).join(),
      /package-lock\.json/,
    );
    assert.match(
      packageErrors("plugins/cairn", pkg, { lockfileVersion: 3 }).join(),
      /zero-dependency/,
    );
  }
  for (const script of [" ", "echo 'Error: no test specified'"]) {
    assert.match(
      packageErrors("plugins/cairn", { scripts: { test: script } }).join(),
      /scripts\.test/,
    );
  }
});

test("omitted or disabled steps cannot borrow coverage from another job", () => {
  const rows = required.map(
    (dir) =>
      "      - working-directory: " + dir + "\n        run: " + command(dir),
  );
  const workflow = (steps) =>
    "jobs:\n  test:\n    steps:\n" +
    steps.join("\n") +
    "\n  other:\n    steps:\n" +
    rows.join("\n");
  assert.deepEqual(ciErrors(workflow(rows)), []);
  for (const [index, dir] of required.entries()) {
    const errors = ciErrors(workflow(rows.filter((_, i) => i !== index)));
    assert.deepEqual(errors, ["jobs.test missing required step for " + dir]);
  }
  const label =
    "      - working-directory: package/cairn\n        name: |\n          run: npm test";
  assert.equal(ciErrors(workflow([label, ...rows.slice(1)])).length, 1);
  for (const suffix of [
    " || true",
    "\n        if: false",
    "\n        continue-on-error: true",
  ]) {
    assert.equal(
      ciErrors(workflow([rows[0] + suffix, ...rows.slice(1)])).length,
      1,
    );
  }
});
