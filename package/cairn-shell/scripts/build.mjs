import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(scriptDir);
const distDir = join(pkgRoot, "dist");
const distUiDir = join(distDir, "ui");
const distStudioDir = join(distDir, "studio");
const srcMainDir = join(pkgRoot, "src", "main");
const srcUiDir = join(pkgRoot, "src", "ui");
const srcStudioDir = join(pkgRoot, "src", "studio");

export async function loadEsbuild() {
  const candidates = [];
  if (process.env.CAIRN_ESBUILD_PATH?.trim()) {
    candidates.push(resolve(process.env.CAIRN_ESBUILD_PATH.trim()));
  }
  candidates.push(
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  );

  // Support git worktrees whose shared node_modules lives in the main checkout.
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: pkgRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonDir) {
      const commonRepoRoot = dirname(resolve(pkgRoot, commonDir));
      candidates.push(
        resolve(commonRepoRoot, "package", "cairn", "node_modules", "esbuild", "lib", "main.js"),
      );
    }
  } catch {
    // Ignore git discovery errors outside a git checkout.
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  return await import("esbuild");
}

export async function buildShell() {
  const esbuild = await loadEsbuild();
  await mkdir(distDir, { recursive: true });
  await mkdir(distUiDir, { recursive: true });
  await mkdir(distStudioDir, { recursive: true });

  await Promise.all([
    esbuild.build({
      entryPoints: [join(srcMainDir, "shell-app.ts")],
      outfile: join(distDir, "main.cjs"),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["electron"],
      sourcemap: false,
      logLevel: "silent",
    }),
    esbuild.build({
      entryPoints: [join(srcMainDir, "preload-ui.ts")],
      outfile: join(distDir, "preload-ui.cjs"),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["electron"],
      sourcemap: false,
      logLevel: "silent",
    }),
  ]);

  const pureModules = ["types.ts", "persistence.ts", "downloads-bridge.ts", "control-server.ts", "tray.ts", "cockpit-bridge.ts", "security.ts", "auth-handoff.ts"];
  const distLibDir = join(distDir, "lib");
  await mkdir(distLibDir, { recursive: true });
  await Promise.all(
    pureModules.map((file) =>
      esbuild.build({
        entryPoints: [join(srcMainDir, file)],
        outfile: join(distLibDir, file.replace(/\.ts$/, ".mjs")),
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        external: ["electron"],
        sourcemap: false,
        logLevel: "silent",
      }),
    ),
  );

  const uiEntries = ["topbar.ts", "overlay.ts", "cockpit.ts"];
  for (const file of uiEntries) {
    const srcPath = join(srcUiDir, file);
    if (!existsSync(srcPath)) {
      throw new Error(`Missing declared UI entry file: ${srcPath}`);
    }
    const outName = file.replace(/\.ts$/, ".js");
    await esbuild.build({
      entryPoints: [srcPath],
      outfile: join(distUiDir, outName),
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "chrome120",
      sourcemap: false,
      logLevel: "silent",
    });
  }

  const staticUiFiles = ["topbar.html", "overlay.html", "cockpit.html", "themes.css", "shared.css"];
  for (const file of staticUiFiles) {
    const srcPath = join(srcUiDir, file);
    if (!existsSync(srcPath)) {
      throw new Error(`Missing declared static UI file: ${srcPath}`);
    }
    await copyFile(srcPath, join(distUiDir, file));
  }

  const studioEntry = join(srcStudioDir, "3d-studio.ts");
  if (!existsSync(studioEntry)) {
    throw new Error(`Missing declared studio entry file: ${studioEntry}`);
  }
  await esbuild.build({
    entryPoints: [studioEntry],
    outfile: join(distStudioDir, "3d-studio.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "chrome120",
    sourcemap: false,
    logLevel: "silent",
  });

  const staticStudioFiles = ["3d-studio.html", "3d-studio.css"];
  for (const file of staticStudioFiles) {
    const srcPath = join(srcStudioDir, file);
    if (!existsSync(srcPath)) {
      throw new Error(`Missing declared static studio file: ${srcPath}`);
    }
    await copyFile(srcPath, join(distStudioDir, file));
  }

  const shellPkg = JSON.parse(await readFile(join(pkgRoot, "package.json"), "utf8"));
  const distPkg = {
    name: "cairn-shell",
    version: typeof shellPkg?.version === "string" && shellPkg.version.trim() ? shellPkg.version.trim() : "2.5.0",
    main: "main.cjs",
  };
  await writeFile(join(distDir, "package.json"), `${JSON.stringify(distPkg, null, 2)}\n`, "utf8");
}

const isCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCli) {
  await buildShell();
}
