import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";

const root = realpathSync(join(import.meta.dirname, ".."));
const bytes = readFileSync(join(root, "AGENTS.md"));
const guide = bytes.toString("utf8");
const scripts = new Map();
for (const dir of [
  "package/cairn",
  "package/cairn-shell",
  "plugins/cairn",
  "plugins/cairn-video-studio",
  "plugins/cairn-3d-studio",
]) {
  const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
  scripts.set(dir, new Set(Object.keys(pkg.scripts)));
}

const required = [
  "Keep `AGENTS.md` at or below 4096 bytes.",
  "Node 22+",
  "ESM only",
  "v2 API time parameters are milliseconds",
  "`@N` refs are short-lived",
  "prefer stable `loc=`",
  "`CAIRN_*` takes precedence over `EGO_*`",
  "Never store plaintext secrets",
  "Preserve read-only mode (`CAIRN_MCP_READONLY=1`)",
  "npm run style:check",
  "npm run build",
  "npm run validate:site-skills",
  "npm run e2e",
  "`EGO_BROWSER_REAL_E2E_FORCE=1`",
  "unique temporary task space",
  "Do not link another runtime, reuse a prior E2E space, or manually take control while the suite is running.",
  "node --test package/cairn-shell/src/ui/ui.test.mjs",
  "node --test scripts/package-contract.test.mjs",
  "node --test scripts/guide-contract.test.mjs",
  "docs/refactor/obscura-alignment.md",
  "skills/cairn-browser/SKILL.md",
  "docs/mcp.md",
];

function pathRefs(text) {
  // Bare references, command arguments, code spans and Markdown link targets.
  const paths =
    /(?:^|[\s("`'\[])([\p{L}\p{N}_@+./-]*\/[\p{L}\p{N}_@+./*-]*|[\w.-]+\.(?:md|m?js|ts|json|ya?ml|sh))(?=$|[\s)`'",:;\].])/gimu;
  return Array.from(text.matchAll(paths), (m) => m[1].replace(/\.$/, ""));
}

function inRepo(ref) {
  if (isAbsolute(ref) || ref.split("/").includes("..")) return false;
  const path = join(root, ref);
  if (!existsSync(path)) return false;
  const rel = relative(root, realpathSync(path));
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

// Snapshot repository facts once; guideErrors performs no file or process I/O.
const knownPaths = new Set(pathRefs(guide).filter(inRepo));
function guideErrors(text, paths = knownPaths, packages = scripts) {
  const errors = [];
  if (Buffer.byteLength(text) > 4096)
    errors.push("AGENTS.md exceeds 4096 bytes");
  if (text.includes("skills/ego-browser/"))
    errors.push("stale skills/ego-browser/");
  for (const ref of pathRefs(text)) {
    if (!paths.has(ref)) errors.push("missing or external path: " + ref);
  }
  for (const rule of required) {
    if (!text.includes(rule)) errors.push("missing rule: " + rule);
  }
  // Commands are scoped to their package bullet, never to a union of scripts.
  const tested = new Set();
  for (const line of text.split("\n")) {
    const dir = /^- `([^`]+)`:/.exec(line)?.[1];
    const commands = /\bnpm\s+(?:run\s+([^\s`"',;)&|]+)|test\b)/g;
    for (const [, name = "test"] of line.matchAll(commands)) {
      if (!packages.get(dir)?.has(name)) {
        errors.push(`${dir ?? "unscoped"}: unknown npm script: ${name}`);
      } else if (name === "test") tested.add(dir);
    }
  }
  for (const dir of packages.keys()) {
    if (!tested.has(dir)) errors.push("missing npm test: " + dir);
  }
  return errors;
}

test("guide fits the byte budget and matches the checkout", () => {
  assert.ok(Buffer.byteLength(bytes) <= 4096);
  assert.deepEqual(guideErrors(guide), []);
});

test("reject oversized UTF-8, dead paths and stale skills", () => {
  const large = "界".repeat(1400);
  assert.ok(guideErrors(large).includes("AGENTS.md exceeds 4096 bytes"));
  for (const path of [
    "docs/dead-guide.md",
    "../outside",
    "docs/不存在.md",
    "skills/ego-browser/",
  ]) {
    const errors = guideErrors(guide + "\n`" + path + "`");
    assert.ok(errors.includes("missing or external path: " + path));
  }
});

test("reject nonexistent and wrong-package npm scripts", () => {
  for (const name of ["missing-script", "style:check"]) {
    const mutant = guide + "\n- `plugins/cairn`: `npm run " + name + "`";
    assert.ok(
      guideErrors(mutant).includes(
        "plugins/cairn: unknown npm script: " + name,
      ),
    );
  }
});

test("reject deleted test commands and safety rules", () => {
  for (const rule of required) {
    const errors = guideErrors(guide.replaceAll(rule, ""));
    assert.ok(errors.includes("missing rule: " + rule));
  }
  const noTests = guideErrors(guide.replaceAll("npm test", ""));
  for (const dir of scripts.keys()) {
    assert.ok(noTests.includes("missing npm test: " + dir));
  }
});
