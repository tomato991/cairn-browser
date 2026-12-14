import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyBuildGraph } from "./cairn-build-graph.mjs";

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
const graphCheck = "node scripts/cairn-build-graph.mjs";
const required = [...packages, "."];
function command(dir) {
  if (dir === ".") return "node --test scripts/package-contract.test.mjs";
  if (dir === "package/cairn-shell")
    return "npm run test && node --test src/ui/ui.test.mjs";
  return "npm test";
}

const PROJECT_LICENSE = "Apache-2.0";
const PLUGIN_MANIFESTS = [
  "plugins/cairn/plugin.json",
  "plugins/cairn/.claude-plugin/plugin.json",
  "plugins/cairn/.codebuddy-plugin/plugin.json",
  "plugins/cairn/.codex-plugin/plugin.json",
  "plugins/cairn/.cursor-plugin/plugin.json",
  "plugins/cairn/.qoder-plugin/plugin.json",
  "plugins/cairn-video-studio/plugin.json",
];
// Permissive/weak-copyleft dependency allowlist aligned with Obscura's deny.toml.
const ALLOWED_DEP_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "0BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Zlib",
  "Unicode-3.0",
  "MPL-2.0",
  "BSL-1.0",
  "CDLA-Permissive-2.0",
]);
const ALLOWED_REGISTRY_PREFIX = "https://registry.npmjs.org/";

function isAllowedDepLicense(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const trimmed = value.trim().replace(/^\((.+)\)$/, "$1");
  if (ALLOWED_DEP_LICENSES.has(trimmed)) return true;
  if (/\bOR\b/.test(trimmed) && !/\bAND\b/.test(trimmed)) {
    return trimmed
      .split(/\s+OR\s+/)
      .some((part) => ALLOWED_DEP_LICENSES.has(part.trim()));
  }
  return false;
}

function lockLicenseAndSourceErrors(lock) {
  const errors = [];
  const pkgs = lock?.packages;
  if (!pkgs || typeof pkgs !== "object") {
    return ["package-lock.json: missing packages table"];
  }
  if (pkgs[""]?.license !== PROJECT_LICENSE) {
    errors.push(`package-lock.json root license must be ${PROJECT_LICENSE}`);
  }
  for (const [name, meta] of Object.entries(pkgs)) {
    if (!name) continue;
    if (!isAllowedDepLicense(meta?.license)) {
      errors.push(
        `${name}: disallowed or missing license ${JSON.stringify(meta?.license)}`,
      );
    }
    if (
      typeof meta?.resolved === "string" &&
      !meta.resolved.startsWith(ALLOWED_REGISTRY_PREFIX)
    ) {
      errors.push(`${name}: disallowed registry URL ${meta.resolved}`);
    }
  }
  return errors;
}

function packageErrors(dir, pkg, lock) {
  const errors = [];
  if (pkg.license !== PROJECT_LICENSE) {
    errors.push(`${dir}: package.json license must be ${PROJECT_LICENSE}`);
  }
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
  let checkedAfterBuild = false;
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
    if (
      dir === "." &&
      values.get("run") === graphCheck &&
      !missing.has("package/cairn")
    )
      checkedAfterBuild = true;
  }
  if (!missing.has("package/cairn") && !checkedAfterBuild)
    missing.add(graphCheck);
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
    const pkg = {
      license: PROJECT_LICENSE,
      scripts: { test: "node --test" },
      [field]: { foo: "1" },
    };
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
      packageErrors("plugins/cairn", {
        license: PROJECT_LICENSE,
        scripts: { test: script },
      }).join(),
      /scripts\.test/,
    );
  }
});

test("root LICENSE, NOTICE, plugin manifests, and lockfile comply with Apache-2.0 and allowlist", () => {
  const licenseText = readFileSync(join(root, "LICENSE"), "utf8");
  assert.match(licenseText, /Apache License\s+Version 2\.0, January 2004/);
  const noticeText = readFileSync(join(root, "NOTICE"), "utf8");
  assert.match(noticeText, /Apache License, Version 2\.0/);
  assert.match(noticeText, /Copyright \(c\) 2026 CitroLabs/);
  assert.match(noticeText, /Permission is hereby granted, free of charge/);

  for (const rel of PLUGIN_MANIFESTS) {
    const manifest = JSON.parse(readFileSync(join(root, rel), "utf8"));
    assert.equal(manifest.license, PROJECT_LICENSE, `${rel} license mismatch`);
  }

  const lock = JSON.parse(
    readFileSync(join(root, "package/cairn/package-lock.json"), "utf8"),
  );
  assert.deepEqual(lockLicenseAndSourceErrors(lock), []);

  // Negative contract checks: GPL/AGPL, missing licenses, and non-npm registries fail closed.
  const badLock = {
    packages: {
      "": { license: "MIT" },
      "node_modules/gpl-pkg": {
        license: "GPL-3.0",
        resolved: "https://registry.npmjs.org/gpl-pkg/-/gpl-pkg-1.0.0.tgz",
      },
      "node_modules/agpl-pkg": {
        license: "AGPL-3.0-only",
        resolved: "https://registry.npmjs.org/agpl-pkg/-/agpl-pkg-1.0.0.tgz",
      },
      "node_modules/unlicensed": {
        resolved:
          "https://registry.npmjs.org/unlicensed/-/unlicensed-1.0.0.tgz",
      },
      "node_modules/rogue-git": {
        license: "MIT",
        resolved: "git+https://evil.example/rogue.git",
      },
    },
  };
  const errs = lockLicenseAndSourceErrors(badLock).join("\n");
  assert.match(errs, /root license must be Apache-2\.0/);
  assert.match(errs, /gpl-pkg: disallowed or missing license/);
  assert.match(errs, /agpl-pkg: disallowed or missing license/);
  assert.match(errs, /unlicensed: disallowed or missing license/);
  assert.match(errs, /rogue-git: disallowed registry URL/);
});

test("omitted or disabled steps cannot borrow coverage from another job", () => {
  const rows = required.map(
    (dir) =>
      "      - working-directory: " + dir + "\n        run: " + command(dir),
  );
  rows.push("      - working-directory: .\n        run: " + graphCheck);
  const workflow = (steps) =>
    "jobs:\n  test:\n    steps:\n" +
    steps.join("\n") +
    "\n  other:\n    steps:\n" +
    rows.join("\n");
  assert.deepEqual(ciErrors(workflow(rows)), []);
  for (const [index, dir] of [...required, graphCheck].entries()) {
    const errors = ciErrors(workflow(rows.filter((_, i) => i !== index)));
    assert.deepEqual(errors, ["jobs.test missing required step for " + dir]);
  }
  const label =
    "      - working-directory: package/cairn\n        name: |\n          run: npm test";
  assert.equal(ciErrors(workflow([label, ...rows.slice(1)])).length, 1);
  assert.equal(
    ciErrors(workflow([rows.at(-1), ...rows.slice(0, -1)])).length,
    1,
  );
  for (const suffix of [
    " || true",
    "\n        if: false",
    "\n        continue-on-error: true",
  ]) {
    for (const index of [0, rows.length - 1]) {
      assert.equal(
        ciErrors(workflow(rows.with(index, rows[index] + suffix))).length,
        1,
      );
    }
  }
});

test("built Cairn passes bundle dependency and acyclic graph checks", () => {
  const result = verifyBuildGraph(join(root, "package/cairn"));
  assert.equal(result.bundles.length, 3);
  assert.ok(result.modules > 0);
  assert.equal(result.unresolved, 0);
  assert.equal(result.cycles, 0);
});

function graphFixture(t) {
  const pkg = mkdtempSync(join(tmpdir(), "cairn-graph-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}');
  for (const dir of ["out", "src/sub"])
    mkdirSync(join(pkg, "dist", dir), { recursive: true });
  const put = (file, text) => writeFileSync(join(pkg, "dist", file), text);
  for (const name of ["index", "host", "worker-spa-runtime"])
    put("out/" + name + ".js", 'import "node:fs"; export * from "path";');
  put("src/a.js", 'import "./sub/b.js";');
  put("src/sub/b.js", "export {};");
  return { pkg, put };
}

test("reject non-builtin bundle dependencies and unverified dynamic targets", (t) => {
  const { pkg, put } = graphFixture(t);
  for (const code of [
    'import "external";',
    'export * from "node:not-real";',
    'import(("external"));',
    'import("path"+"-external");',
    'require . resolve("external");',
    'require("external");',
    "import(specifier);",
    'import {pathToFileURL} from "node:url";function runMain(){import(pathToFileURL(externalSdk.targetReal).href)}',
  ]) {
    put("out/host.js", code);
    assert.throws(() => verifyBuildGraph(pkg), /non-builtin|computed import/);
  }
});

test("runtime loaders are reported, strict rejects them and shadowing fails", (t) => {
  const { pkg, put } = graphFixture(t);
  const site = "import(pathToFileURL(externalSdk.targetReal).href);";
  const url = 'import {pathToFileURL} from "node:url";';
  const load = `function runMain(){${site}}`;
  put("out/index.js", url + load);
  assert.deepEqual(verifyBuildGraph(pkg).bundles[0].runtimeFiles, ["runMain"]);
  assert.throws(
    () => verifyBuildGraph(pkg, { strict: true }),
    /non-builtin runtime/,
  );
  put("out/index.js", url + `function runMain(){${site}${site}}`);
  assert.throws(() => verifyBuildGraph(pkg), /computed import/);
  put("out/index.js", "const pathToFileURL=String;" + load);
  assert.throws(() => verifyBuildGraph(pkg), /computed import/);
});

test("reject dangling relative imports in nested modules", (t) => {
  const { pkg, put } = graphFixture(t);
  put("src/sub/b.js", 'import("./absent.js");');
  assert.throws(() => verifyBuildGraph(pkg), /unresolved.*absent/);
});

test("reject cycles across imported and re-exported modules", (t) => {
  const { pkg, put } = graphFixture(t);
  put("src/sub/b.js", 'export * from "../a.js";');
  assert.throws(() => verifyBuildGraph(pkg), /cycle.*a.js.*b.js.*a.js/);
});
