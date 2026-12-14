import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const cairn = join(import.meta.dirname, "../package/cairn");
const ts = createRequire(join(cairn, "package.json"))("typescript");
const entries = ["index", "host", "worker-spa-runtime"].map(
  (name) => "out/" + name + ".js",
);

// These file URL loads are runtime inputs, not Node builtins.
const indexLoaders = new Set([
  "runNodeSiteTool",
  "loadAgentHelpers",
  "runMain",
]);
const fileLoaders = new Map([
  [
    "runNodeSiteTool",
    [
      "src/learning/index.js",
      "`${pathToFileURL(toolPath).href}?t=${Date.now()}`",
    ],
  ],
  [
    "loadAgentHelpers",
    ["src/helpers.js", "`${pathToFileURL(path).href}?t=${Date.now()}`"],
  ],
  ["runMain", ["src/run.js", "pathToFileURL(externalSdk.targetReal).href"]],
  [
    "validateLearning",
    [
      "src/learning/validate-learning-format.js",
      "`${pathToFileURL(toolPath).href}?validate=${Date.now()}`",
    ],
  ],
]);

function runtimeFile(call, file, checker) {
  const fn = ts.findAncestor(call, ts.isFunctionLike);
  if (!fn || !ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent))
    return;
  const owner = fn.name?.text;
  if (!fileLoaders.has(owner)) return;
  const [module, expression] = fileLoaders.get(owner);
  if (file !== module && !(file === "out/index.js" && indexLoaders.has(owner)))
    return;
  const [arg] = call.arguments;
  if (call.arguments.length !== 1 || arg.getText() !== expression) return;
  const href = ts.isTemplateExpression(arg)
    ? arg.templateSpans[0].expression
    : arg;
  const decl = checker.getSymbolAtLocation(href.expression.expression)
    ?.declarations?.[0];
  if (
    decl &&
    ts.isImportSpecifier(decl) &&
    !decl.propertyName &&
    ts.findAncestor(decl, ts.isImportDeclaration)?.moduleSpecifier.text ===
      "node:url"
  )
    return owner;
}

function isRequire(callee) {
  if (ts.isIdentifier(callee)) return callee.text === "require";
  if (
    !ts.isPropertyAccessExpression(callee) &&
    !ts.isElementAccessExpression(callee)
  )
    return false;
  const base = ts.skipParentheses(callee.expression);
  const key = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : callee.argumentExpression.text;
  return (
    ts.isIdentifier(base) &&
    ((base.text === "require" && key === "resolve") ||
      (base.text === "module" && key === "require"))
  );
}

function imports(source, file, checker) {
  const found = new Set();
  const runtimeFiles = new Set();
  const literals = new Map(
    ts
      .preProcessFile(source.text, true, true)
      .importedFiles.map((ref) => [ref.pos, ref.fileName]),
  );
  function visit(node) {
    let spec;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      spec = node.moduleSpecifier;
    } else if (ts.isCallExpression(node)) {
      const callee = ts.skipParentheses(node.expression);
      const dynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      if (dynamic || isRequire(callee)) {
        spec = node.arguments[0] && ts.skipParentheses(node.arguments[0]);
        if (!spec || !ts.isStringLiteralLike(spec)) {
          const loader = dynamic && runtimeFile(node, file, checker);
          if (!loader || runtimeFiles.has(loader))
            throw new Error(
              file + ": unverified computed import: " + node.getText(source),
            );
          runtimeFiles.add(loader);
          spec = undefined;
        }
      }
    }
    if (spec) found.add(literals.get(spec.getStart(source)) ?? spec.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { found, runtimeFiles: [...runtimeFiles] };
}

function assertAcyclic(graph) {
  const done = new Set(),
    path = new Set();
  function walk(node) {
    if (done.has(node)) return;
    if (path.has(node))
      throw new Error("cycle: " + [...path, node].join(" -> "));
    path.add(node);
    for (const child of graph.get(node)) walk(child);
    path.delete(node);
    done.add(node);
  }
  for (const node of graph.keys()) walk(node);
}

export function verifyBuildGraph(pkgDir, { strict = false } = {}) {
  const dist = resolve(pkgDir, "dist");
  const modules = readdirSync(join(dist, "src"), { recursive: true })
    .filter((p) => p.endsWith(".js"))
    .sort()
    .map((p) => "src/" + p.replaceAll("\\", "/"));
  if (!modules.length) throw new Error("empty dist/src");
  const files = [...entries, ...modules];
  const program = ts.createProgram(
    files.map((f) => join(dist, f)),
    { allowJs: true, noResolve: true, noLib: true, types: [] },
  );
  const checker = program.getTypeChecker();
  const graph = new Map(modules.map((m) => [m, new Set()]));
  const bundles = [];
  let edges = 0;
  for (const file of files) {
    const path = join(dist, file);
    const source = program.getSourceFile(path);
    const bundle = entries.includes(file);
    if (!source || (bundle && !source.statements.length))
      throw new Error("missing or empty: " + file);
    if (bundle)
      execFileSync(process.execPath, ["--check", path], { stdio: "pipe" });
    if (program.getSyntacticDiagnostics(source).length)
      throw new Error("invalid JS: " + file);
    const { found, runtimeFiles } = imports(source, file, checker);
    if (bundle) {
      for (const spec of found)
        if (!isBuiltin(spec))
          throw new Error(file + ": non-builtin dependency: " + spec);
      bundles.push({ file, builtins: found.size, runtimeFiles });
      continue;
    }
    for (const spec of found) {
      if (
        ![".", ".."].includes(spec) &&
        !spec.startsWith("./") &&
        !spec.startsWith("../")
      )
        continue;
      const target = fileURLToPath(new URL(spec, pathToFileURL(path)));
      const id = relative(dist, target).replaceAll("\\", "/");
      if (!graph.has(id)) throw new Error(file + ": unresolved: " + spec);
      graph.get(file).add(id);
    }
    edges += graph.get(file).size;
  }
  assertAcyclic(graph);
  const loaders = bundles.flatMap((b) => b.runtimeFiles);
  if (strict && loaders.length)
    throw new Error(
      "non-builtin runtime files (" +
        loaders.length +
        "): " +
        loaders.join(", "),
    );
  return { bundles, modules: graph.size, edges, unresolved: 0, cycles: 0 };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(
    JSON.stringify(
      verifyBuildGraph(cairn, { strict: process.argv.includes("--strict") }),
    ),
  );
}
