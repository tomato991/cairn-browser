import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { builtinModules } from "node:module";
import { endianness } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { build } from "esbuild";
import { rollup } from "rollup";
import resolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

import { guidePlatforms, renderGuide } from "./render-guide.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(root));
const distDir = join(root, "dist");
const outDir = join(distDir, "out");
const bundledCliDir = outDir;
const bundledCli = join(bundledCliDir, "index.js");
// The usage guide printed by `cairn skill`, versioned with this SDK.
const guideSource = join(root, "skill-body", "SKILL.md");
const bundledGuideDir = join(outDir, "cairn-browser");
// The entry Skill the browser installs into ~/.agents/skills/cairn-browser. It
// carries the site learnings, which the runtime also reads from this copy.
const entrySkillSourceDir = existsSync(
  join(repoRoot, "skills", "cairn-browser"),
)
  ? join(repoRoot, "skills", "cairn-browser")
  : join(repoRoot, "skills", "ego-browser");
const bundledEntrySkillDir = join(outDir, "agent-skills", "cairn-browser");
// Icon, branded home page and the theme extension, resolved next to the CLI.
const assetsSourceDir = join(root, "assets");
const bundledAssetsDir = join(outDir, "assets");
const entrySkillEntries = [
  "SKILL.md",
  "references",
  "scripts",
  "agents",
  "assets",
  "learnings",
];
const buildLock = join(root, ".build.lock");

// The pre-commit hooks build once and then run several checks that each start
// with `npm run build`. They set this flag so those checks reuse that output.
if (
  isTruthy(process.env.CAIRN_BROWSER_REUSE_BUILD) ||
  isTruthy(process.env.EGO_BROWSER_REUSE_BUILD)
) {
  if (await exists(bundledCli)) {
    console.log(
      `reusing the existing build at ${bundledCli} (CAIRN_BROWSER_REUSE_BUILD)`,
    );
    process.exit(0);
  }
  console.log("CAIRN_BROWSER_REUSE_BUILD is set but no build exists; building");
}

let lock;
try {
  lock = await open(buildLock, "wx");
} catch (error) {
  if (error?.code === "EEXIST") {
    throw new Error("another cairn build is already running");
  }
  throw error;
}

try {
  await rm(distDir, { recursive: true, force: true });
  await rm(join(root, "artifacts"), { recursive: true, force: true });
  await rm(join(root, "bin"), { recursive: true, force: true });
  await mkdir(bundledCliDir, { recursive: true });

  const common = {
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "info",
  };

  await build({
    ...common,
    entryPoints: await tsEntryPoints(["scripts", "src"]),
    outdir: "dist",
    outbase: ".",
    bundle: false,
    sourcemap: false,
    absWorkingDir: root,
  });

  const rollupConfig = {
    input: join(root, "src/index.ts"),
    external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
    plugins: [
      resolve(),
      typescript({
        tsconfig: join(root, "tsconfig.json"),
        compilerOptions: {
          noEmit: false,
          declaration: false,
          removeComments: false,
        },
      }),
    ],
  };
  const bundle = await rollup(rollupConfig);
  await bundle.write({
    file: bundledCli,
    format: "esm",
    sourcemap: false,
    inlineDynamicImports: true,
  });
  await bundle.close();

  await build({
    ...common,
    entryPoints: ["src/linux/host.ts"],
    outfile: "dist/out/host.js",
    bundle: true,
    absWorkingDir: root,
  });

  await build({
    ...common,
    entryPoints: ["src/engine/worker-spa-runtime.ts"],
    outfile: "dist/out/worker-spa-runtime.js",
    bundle: true,
    absWorkingDir: root,
  });

  // `SKILL.md` keeps every platform's passages, for launchers that do not
  // pick a platform guide; `SKILL.<platform>.md` drops the others'.
  await mkdir(bundledGuideDir, { recursive: true });
  const guideMarkdown = await readFile(guideSource, "utf8");
  await writeFile(
    join(bundledGuideDir, "SKILL.md"),
    renderGuide(guideMarkdown, { name: guideSource }),
  );
  for (const platform of guidePlatforms) {
    await writeFile(
      join(bundledGuideDir, `SKILL.${platform}.md`),
      renderGuide(guideMarkdown, { platform, name: guideSource }),
    );
  }
  for (const entry of entrySkillEntries) {
    await cp(
      join(entrySkillSourceDir, entry),
      join(bundledEntrySkillDir, entry),
      { recursive: true },
    );
  }
  await cp(assetsSourceDir, bundledAssetsDir, { recursive: true });
  await bakeArgbIcon(
    join(assetsSourceDir, "cairn-128.png"),
    join(bundledAssetsDir, "cairn-128.argb"),
  );
  await compileNativeBinaries();
  await chmod(bundledCli, 0o755);
} finally {
  await lock.close();
  await rm(buildLock, { force: true });
}

async function readHostVersion() {
  const source = await readFile(
    join(root, "src/linux/host-version.ts"),
    "utf8",
  );
  const match = source.match(/HOST_VERSION\s*=\s*["']([^"']+)["']/);
  if (!match) {
    throw new Error("Could not determine HOST_VERSION from host-version.ts");
  }
  return match[1];
}

function findCCompiler() {
  if (process.platform !== "linux") return null;
  for (const candidate of ["gcc", "cc"]) {
    const res = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (res.status === 0) return candidate;
  }
  return null;
}

async function compileNativeBinaries() {
  const compiler = findCCompiler();
  if (!compiler) {
    console.log("no C compiler found; skipping native Linux helper binaries");
    return;
  }
  const hostVersion = await readHostVersion();
  const binDir = join(outDir, "bin");
  await mkdir(binDir, { recursive: true });
  const fastOpenOut = join(binDir, "cairn-fast-open");
  const x11HelperOut = join(binDir, "cairn-x11-helper");

  execFileSync(
    compiler,
    [
      "-std=c11",
      "-O2",
      "-s",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wl,-z,noseparate-code",
      `-DCAIRN_HOST_VERSION="${hostVersion}"`,
      "-o",
      fastOpenOut,
      join(root, "src/linux/native/cairn-fast-open.c"),
    ],
    { stdio: "inherit" },
  );
  await chmod(fastOpenOut, 0o755);

  execFileSync(
    compiler,
    [
      "-std=c11",
      "-O2",
      "-s",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-o",
      x11HelperOut,
      join(root, "src/linux/native/cairn-x11-helper.c"),
      "-ldl",
    ],
    { stdio: "inherit" },
  );
  await chmod(x11HelperOut, 0o755);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

async function bakeArgbIcon(pngPath, argbPath) {
  const png = await readFile(pngPath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (png.length < 33 || !png.subarray(0, 8).equals(sig)) {
    throw new Error(`Invalid PNG signature in ${pngPath}`);
  }
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  let offset = 8;
  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) break;
    if (type === "IHDR") {
      width = png.readUInt32BE(dataStart);
      height = png.readUInt32BE(dataStart + 4);
      const bitDepth = png[dataStart + 8];
      colorType = png[dataStart + 9];
      const interlace = png[dataStart + 12];
      if (
        bitDepth !== 8 ||
        (colorType !== 6 && colorType !== 2) ||
        interlace !== 0
      ) {
        throw new Error(`Unsupported PNG format in ${pngPath}`);
      }
    } else if (type === "IDAT") {
      idat.push(png.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!width || !height || !idat.length) {
    throw new Error(`Incomplete PNG data in ${pngPath}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < height * (stride + 1)) {
    throw new Error(`Truncated PNG image data in ${pngPath}`);
  }

  const pixels = Buffer.allocUnsafe(height * stride);
  const out = Buffer.allocUnsafe((2 + width * height) * 4);
  const writeU32 =
    endianness() === "BE"
      ? (buf, val, idx) => buf.writeUInt32BE(val, idx)
      : (buf, val, idx) => buf.writeUInt32LE(val, idx);
  writeU32(out, width, 0);
  writeU32(out, height, 4);

  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1);
    const filter = raw[rowIn];
    const rowOut = y * stride;
    const prevRow = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowIn + 1 + i];
      const a = i >= bpp ? pixels[rowOut + i - bpp] : 0;
      const b = y > 0 ? pixels[prevRow + i] : 0;
      const c = y > 0 && i >= bpp ? pixels[prevRow + i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = x + a;
      else if (filter === 2) val = x + b;
      else if (filter === 3) val = x + ((a + b) >> 1);
      else if (filter === 4) val = x + paethPredictor(a, b, c);
      else throw new Error(`Unsupported PNG filter ${filter}`);
      pixels[rowOut + i] = val & 0xff;
    }
  }

  let wordIdx = 2;
  for (let i = 0; i < width * height; i++) {
    const p = i * bpp;
    const r = pixels[p];
    const g = pixels[p + 1];
    const b = pixels[p + 2];
    const a = bpp === 4 ? pixels[p + 3] : 255;
    const argb = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
    writeU32(out, argb, wordIdx * 4);
    wordIdx++;
  }
  await writeFile(argbPath, out);
}

async function tsEntryPoints(dirs) {
  const files = [];
  for (const dir of dirs) {
    files.push(...(await collectTsFiles(join(root, dir), dir)));
  }
  return files.sort();
}

async function collectTsFiles(absDir, relativeDir) {
  const entries = await readdir(absDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = `${relativeDir}/${entry.name}`;
    const absPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(absPath, relativePath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(relativePath);
    }
  }
  return files;
}

function isTruthy(value) {
  return value === "1" || value === "true";
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
