import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { round, summarize } from "./stats.mjs";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LIVE_WEB_RTT_MIN_MS = 156;
const LIVE_WEB_RTT_MAX_MS = 1065;

export function parseArgs(argv) {
  const opts = { outPath: null, iterations: null, quick: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quick") opts.quick = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--out") {
      opts.outPath = argv[++i] ?? null;
      if (!opts.outPath) throw new Error("--out requires a file path");
    } else if (arg === "--iterations") {
      const raw = Number(argv[++i]);
      if (!Number.isInteger(raw) || raw < 1 || raw > 200) {
        throw new Error("--iterations must be an integer between 1 and 200");
      }
      opts.iterations = raw;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  opts.iterations ??= opts.quick ? 3 : 10;
  return opts;
}

export function detectCCompiler(env = process.env) {
  for (const compiler of ["gcc", "clang", "cc"]) {
    const res = spawnSync(compiler, ["--version"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.status === 0) {
      const version = String(res.stdout || res.stderr || "")
        .split("\n")[0]
        .trim();
      return { compiler, version };
    }
  }
  return null;
}

function compileC99(compiler, sourcePath, outPath, env = process.env) {
  const base = ["-std=c99", "-O3", "-Wall", "-Wextra"];
  for (const extra of [["-march=native"], []]) {
    const res = spawnSync(
      compiler,
      [...base, ...extra, sourcePath, "-o", outPath],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (res.status === 0)
      return { usedMarchNative: extra.length > 0, flags: [...base, ...extra] };
    if (extra.length === 0)
      throw new Error(
        `Compile failed (${sourcePath}): ${res.stderr || res.stdout}`,
      );
  }
  throw new Error(`Compile failed (${sourcePath})`);
}

function spawnTimed(cmd, args, env = process.env) {
  return new Promise((resolveRun, rejectRun) => {
    const t0 = performance.now();
    const child = spawn(cmd, args, {
      cwd: pkgDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (c) => {
      stdout += String(c);
    });
    child.stderr.on("data", (c) => {
      stderr += String(c);
    });
    child.on("error", rejectRun);
    child.on("close", (code) => {
      const elapsedMs = performance.now() - t0;
      if (code !== 0) rejectRun(new Error(`${cmd} exited ${code}: ${stderr}`));
      else resolveRun({ stdout: stdout.trim(), elapsedMs });
    });
  });
}

function computeStats(samples) {
  const s = summarize(samples);
  const mean = samples.length
    ? samples.reduce((a, b) => a + b, 0) / samples.length
    : 0;
  return {
    n: s.n ?? 0,
    p50Ms: s.median ?? 0,
    p95Ms: s.p95 ?? 0,
    meanMs: round(mean),
    minMs: s.min ?? 0,
  };
}

function comparePair(jsSamples, cSamples, { bytes = null, extra = {} } = {}) {
  const js = computeStats(jsSamples);
  const c99 = computeStats(cSamples);
  if (bytes !== null) {
    const mb = bytes / (1024 * 1024);
    js.throughputMbSec = js.p50Ms > 0 ? round(mb / (js.p50Ms / 1000), 2) : 0;
    c99.throughputMbSec = c99.p50Ms > 0 ? round(mb / (c99.p50Ms / 1000), 2) : 0;
  }
  const speedupX = c99.p50Ms > 0 ? round(js.p50Ms / c99.p50Ms, 2) : 0;
  return { js, c99, speedupX, ...extra };
}

async function sampleSpawnPair(label, iterations, runJs, runC, expected) {
  await runJs();
  await runC();
  const jsSamples = [],
    cSamples = [];
  for (let i = 0; i < iterations; i++) {
    const jr = await runJs();
    const cr = await runC();
    if (jr.stdout !== expected || cr.stdout !== expected) {
      throw new Error(
        `${label} mismatch: js="${jr.stdout}" c="${cr.stdout}" expected="${expected}"`,
      );
    }
    jsSamples.push(jr.elapsedMs);
    cSamples.push(cr.elapsedMs);
  }
  return comparePair(jsSamples, cSamples, {
    extra: { expectedOutput: expected, verifiedEqual: true },
  });
}

async function sampleInProcessPair({
  label,
  iterations,
  reps,
  runJs,
  binPath,
  binArgs,
  env,
  bytes = null,
  checkC,
}) {
  const jsExpected = runJs();
  const jsSamples = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    for (let r = 0; r < reps; r++) runJs();
    jsSamples.push((performance.now() - t0) / reps);
  }
  const cOut = await spawnTimed(
    binPath,
    [...binArgs, "1", String(iterations), String(reps)],
    env,
  );
  const [countsLine, timesLine] = cOut.stdout.split("\n");
  const extra = checkC(jsExpected, countsLine.trim());
  if (!extra) throw new Error(`${label} checksum mismatch: c="${countsLine}"`);
  const cSamples = timesLine.trim().split(/\s+/).map(Number);
  return comparePair(jsSamples, cSamples, {
    bytes,
    extra: { ...extra, verifiedEqual: true },
  });
}

function buildSyntheticHtml(targetBytes) {
  const blocks = [
    '<div class="card" data-id="101" role="article"><h2 class="title">Cairn &amp; Node 22</h2><p>Latency &lt; 5ms &nbsp; &#39;fast&#39; &quot;path&quot;</p><a href="/items?a=1&amp;b=2" data-track="nav">Open &rarr;</a></div>',
    '<section id="feed" aria-live="polite"><img src="/img/hero.png" alt="Preview &amp; Demo" width="320" height="180"/><span class="badge">v1.7 &copy;</span><!-- stable block --></section>',
    '<ul class="nav-list"><li data-idx="1"><button type="button" disabled>Skip &laquo;</button></li><li data-idx="2"><input type="text" value="alpha &amp; beta" readonly/></li></ul>',
  ];
  const chunks = [];
  for (let len = 0, i = 0; len < targetBytes; i++) {
    const b = blocks[i % blocks.length];
    chunks.push(b);
    len += b.length;
  }
  const joined = chunks.join("");
  return joined.length >= targetBytes
    ? joined.slice(0, targetBytes)
    : joined.padEnd(targetBytes, " ");
}

const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isEnt = (c) => isAlpha(c) || (c >= 48 && c <= 57) || c === 35;

function scanHtmlJs(html) {
  const n = html.length;
  let tagCount = 0,
    attrCount = 0,
    entityCount = 0,
    inTag = false,
    quote = 0;
  for (let i = 0; i < n; i++) {
    const c = html.charCodeAt(i);
    if (!inTag) {
      if (c === 60) {
        const next = i + 1 < n ? html.charCodeAt(i + 1) : 0;
        if (
          isAlpha(next) ||
          (next === 47 && i + 2 < n && isAlpha(html.charCodeAt(i + 2)))
        ) {
          tagCount++;
          inTag = true;
          quote = 0;
        }
      } else if (c === 38) {
        const lim = Math.min(n, i + 13);
        let j = i + 1;
        while (j < lim && isEnt(html.charCodeAt(j))) j++;
        if (j > i + 2 && j < lim && html.charCodeAt(j) === 59) entityCount++;
      }
    } else if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) quote = c;
    else if (c === 61) attrCount++;
    else if (c === 62) inTag = false;
  }
  return { tagCount, attrCount, entityCount };
}

function generateAabbBoxes(count) {
  const x0 = new Float64Array(count),
    y0 = new Float64Array(count);
  const x1 = new Float64Array(count),
    y1 = new Float64Array(count);
  let s = 0x12345678;
  const next = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < count; i++) {
    const ov = i % 13 === 0;
    const w = ov ? 400 + ((next() >>> 16) % 800) : 16 + ((next() >>> 16) % 164);
    const h = ov ? 300 + ((next() >>> 16) % 500) : 12 + ((next() >>> 16) % 68);
    x0[i] = (next() >>> 16) % (1920 - w);
    y0[i] = (next() >>> 16) % (1080 - h);
    x1[i] = x0[i] + w;
    y1[i] = y0[i] + h;
  }
  return { x0, y0, x1, y1 };
}

function countOccludedJs({ x0, y0, x1, y1 }, n) {
  let occluded = 0;
  for (let i = 0; i < n; i++) {
    const ax0 = x0[i],
      ay0 = y0[i],
      ax1 = x1[i],
      ay1 = y1[i];
    for (let j = i + 1; j < n; j++) {
      if (x0[j] <= ax0 && y0[j] <= ay0 && x1[j] >= ax1 && y1[j] >= ay1) {
        occluded++;
        break;
      }
    }
  }
  return occluded;
}

const C_VERSION_SRC = (v) =>
  `#include <stdio.h>\nint main(void){puts("cairn ${v}");return 0;}\n`;

const C_UDS_CLIENT_SRC = `#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return 1;
  struct sockaddr_un addr = {0};
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", argv[1]);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) { close(fd); return 1; }
  if (write(fd, "PING\\n", 5) != 5) { close(fd); return 1; }
  char buf[128]; size_t tot = 0;
  while (tot < sizeof(buf) - 1) {
    ssize_t n = read(fd, buf + tot, sizeof(buf) - 1 - tot);
    if (n <= 0) break;
    tot += (size_t)n;
    if (memchr(buf, '\\n', tot)) break;
  }
  close(fd);
  while (tot > 0 && (buf[tot - 1] == '\\n' || buf[tot - 1] == '\\r')) tot--;
  buf[tot] = '\\0';
  puts(buf);
  return 0;
}
`;

const C_HTML_SCANNER_SRC = `#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
static inline int is_alpha(uint8_t c){return (unsigned)(c-'A')<26u||(unsigned)(c-'a')<26u;}
static inline int is_ent(uint8_t c){return is_alpha(c)||(unsigned)(c-'0')<10u||c=='#';}
static void scan_html(const uint8_t *b, size_t n, uint64_t *t, uint64_t *a, uint64_t *e) {
  uint64_t tc=0, ac=0, ec=0; int in_tag=0; uint8_t q=0; size_t i=0;
  while (i < n) {
    if (!in_tag) {
      const uint8_t *lt = memchr(b + i, '<', n - i);
      size_t end = lt ? (size_t)(lt - b) : n, j = i;
      while (j < end) {
        const uint8_t *amp = memchr(b + j, '&', end - j);
        if (!amp) break;
        size_t k = (size_t)(amp - b) + 1, lim = k + 12 < n ? k + 12 : n, p = k;
        while (p < lim && is_ent(b[p])) p++;
        if (p > k + 1 && p < lim && b[p] == ';') ec++;
        j = k;
      }
      i = end;
      if (i < n) {
        if ((i+1<n && is_alpha(b[i+1])) || (i+2<n && b[i+1]=='/' && is_alpha(b[i+2]))) { tc++; in_tag=1; q=0; }
        i++;
      }
    } else {
      uint8_t c = b[i++];
      if (q) { if (c == q) q = 0; }
      else if (c=='"' || c=='\\'') q = c;
      else if (c=='=') ac++;
      else if (c=='>') in_tag = 0;
    }
  }
  *t=tc; *a=ac; *e=ec;
}
int main(int argc, char **argv) {
  if (argc < 5) return 2;
  FILE *f = fopen(argv[1], "rb"); if (!f) return 1;
  fseek(f, 0, SEEK_END); long sz = ftell(f); fseek(f, 0, SEEK_SET);
  uint8_t *buf = malloc((size_t)sz);
  if (!buf || fread(buf, 1, (size_t)sz, f) != (size_t)sz) return 1;
  fclose(f);
  int w = atoi(argv[2]), iters = atoi(argv[3]), reps = atoi(argv[4]);
  volatile uint64_t sink = 0; uint64_t tc=0, ac=0, ec=0;
  for (int i=0; i<w; i++) { scan_html(buf, (size_t)sz, &tc, &ac, &ec); sink ^= tc; }
  printf("%llu %llu %llu\\n", (unsigned long long)tc, (unsigned long long)ac, (unsigned long long)ec);
  for (int it=0; it<iters; it++) {
    struct timespec t0, t1; clock_gettime(CLOCK_MONOTONIC, &t0);
    for (int r=0; r<reps; r++) { scan_html(buf, (size_t)sz, &tc, &ac, &ec); sink ^= tc+ac+ec; }
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double ms = ((double)(t1.tv_sec-t0.tv_sec)*1e3 + (double)(t1.tv_nsec-t0.tv_nsec)/1e6)/(double)reps;
    printf("%.6f%c", ms, it+1==iters ? '\\n' : ' ');
  }
  free(buf); return sink == 0xffffffffffffffffULL ? 1 : 0;
}
`;

const C_AABB_SRC = `#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
static uint64_t count_occ(const double *x0, const double *y0, const double *x1, const double *y1, size_t n) {
  uint64_t occ = 0;
  for (size_t i = 0; i < n; i++) {
    double ax0 = x0[i], ay0 = y0[i], ax1 = x1[i], ay1 = y1[i];
    for (size_t j = i + 1; j < n; j++) {
      if (x0[j] <= ax0 && y0[j] <= ay0 && x1[j] >= ax1 && y1[j] >= ay1) { occ++; break; }
    }
  }
  return occ;
}
int main(int argc, char **argv) {
  if (argc < 5) return 2;
  size_t n = (size_t)atol(argv[1]);
  int w = atoi(argv[2]), iters = atoi(argv[3]), reps = atoi(argv[4]);
  double *x0=malloc(n*8), *y0=malloc(n*8), *x1=malloc(n*8), *y1=malloc(n*8);
  uint32_t s = 0x12345678u;
  for (size_t i = 0; i < n; i++) {
    int ov = (i % 13 == 0);
    s = s*1664525u + 1013904223u; uint32_t bw = ov ? 400u+((s>>16)%800u) : 16u+((s>>16)%164u);
    s = s*1664525u + 1013904223u; uint32_t bh = ov ? 300u+((s>>16)%500u) : 12u+((s>>16)%68u);
    s = s*1664525u + 1013904223u; double px = (double)((s>>16)%(1920u-bw));
    s = s*1664525u + 1013904223u; double py = (double)((s>>16)%(1080u-bh));
    x0[i]=px; y0[i]=py; x1[i]=px+(double)bw; y1[i]=py+(double)bh;
  }
  volatile uint64_t sink = 0; uint64_t occ = 0;
  for (int i=0; i<w; i++) { occ = count_occ(x0,y0,x1,y1,n); sink ^= occ; }
  printf("%llu\\n", (unsigned long long)occ);
  for (int it=0; it<iters; it++) {
    struct timespec t0, t1; clock_gettime(CLOCK_MONOTONIC, &t0);
    for (int r=0; r<reps; r++) { occ = count_occ(x0,y0,x1,y1,n); sink ^= occ; }
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double ms = ((double)(t1.tv_sec-t0.tv_sec)*1e3 + (double)(t1.tv_nsec-t0.tv_nsec)/1e6)/(double)reps;
    printf("%.6f%c", ms, it+1==iters ? '\\n' : ' ');
  }
  free(x0); free(y0); free(x1); free(y1); return sink == 0xffffffffffffffffULL ? 1 : 0;
}
`;

function buildRecommendations(e) {
  const c1m = e.expC_htmlScanner.sizes["1mb"];
  const d5k = e.expD_aabbOcclusion.sizes["5000"];
  const saved = (p) => round(p.js.p50Ms - p.c99.p50Ms);
  return [
    {
      experiment: "expA_coldCliVersion",
      candidate: "Thin native CLI launcher (--version / fast dispatch)",
      classification:
        saved(e.expA_coldCliVersion) >= 20 &&
        e.expA_coldCliVersion.speedupX >= 5
          ? "HIGH_ROI_NATIVE"
          : "MEDIUM_ROI_OPTIONAL",
      p50JsMs: e.expA_coldCliVersion.js.p50Ms,
      p50NativeMs: e.expA_coldCliVersion.c99.p50Ms,
      speedupX: e.expA_coldCliVersion.speedupX,
      savedMsPerCall: saved(e.expA_coldCliVersion),
      rationale: `Saves ${saved(e.expA_coldCliVersion)} ms/call (${e.expA_coldCliVersion.speedupX}x) bypassing Node ESM startup.`,
    },
    {
      experiment: "expB_coldUdsPing",
      candidate: "Thin native C UDS client for persistent Node daemon RPC",
      classification:
        saved(e.expB_coldUdsPing) >= 15 && e.expB_coldUdsPing.speedupX >= 5
          ? "HIGH_ROI_NATIVE"
          : "MEDIUM_ROI_OPTIONAL",
      p50JsMs: e.expB_coldUdsPing.js.p50Ms,
      p50NativeMs: e.expB_coldUdsPing.c99.p50Ms,
      speedupX: e.expB_coldUdsPing.speedupX,
      savedMsPerCall: saved(e.expB_coldUdsPing),
      rationale: `Saves ${saved(e.expB_coldUdsPing)} ms/call (${e.expB_coldUdsPing.speedupX}x) for local daemon RPC commands.`,
    },
    {
      experiment: "expC_htmlScanner",
      candidate: "Native C99 HTML tag/attribute/entity scanner (128KB-1MB)",
      classification:
        c1m.js.p50Ms >= 10 && c1m.speedupX >= 3
          ? "HIGH_ROI_NATIVE"
          : c1m.speedupX >= 2
            ? "MEDIUM_ROI_OPTIONAL"
            : "KEEP_IN_JS",
      p50JsMs: c1m.js.p50Ms,
      p50NativeMs: c1m.c99.p50Ms,
      speedupX: c1m.speedupX,
      savedMsPerCall: saved(c1m),
      rationale: `1MB scan ${c1m.js.p50Ms}ms (${c1m.js.throughputMbSec} MB/s) -> ${c1m.c99.p50Ms}ms (${c1m.c99.throughputMbSec} MB/s); optional unless parsing multi-MB corpora.`,
    },
    {
      experiment: "expD_aabbOcclusion",
      candidate: "Native C99 SoA AABB occlusion filter (500-5000 boxes)",
      classification:
        saved(d5k) >= 25 && d5k.speedupX >= 5
          ? "MEDIUM_ROI_OPTIONAL"
          : "KEEP_IN_JS",
      p50JsMs: d5k.js.p50Ms,
      p50NativeMs: d5k.c99.p50Ms,
      speedupX: d5k.speedupX,
      savedMsPerCall: saved(d5k),
      rationale: `Amdahl's Law: saving ${saved(d5k)} ms gives ${d5k.amdahlEndToEndGainPctRange} end-to-end gain vs ${LIVE_WEB_RTT_MIN_MS}-${LIVE_WEB_RTT_MAX_MS} ms RTT.`,
    },
  ];
}

export async function runNativeAccelBench(opts, { env = process.env } = {}) {
  const compilerInfo = detectCCompiler(env);
  if (!compilerInfo) {
    return {
      status: "skipped",
      reason: "no_c_compiler",
      nodeVersion: process.version,
      iterations: opts.iterations,
      quick: opts.quick,
    };
  }
  const pkgJson = JSON.parse(
    await readFile(join(pkgDir, "package.json"), "utf8"),
  );
  const expectedVersion = `cairn ${pkgJson.version}`;
  const distCliPath = join(pkgDir, "dist/out/index.js");
  if (!existsSync(distCliPath)) {
    const b = spawnSync(process.execPath, [join(pkgDir, "scripts/build.mjs")], {
      cwd: pkgDir,
      env,
      encoding: "utf8",
    });
    if (b.status !== 0) throw new Error(`Build failed: ${b.stderr}`);
  }
  const tempDir = await mkdtemp(join(tmpdir(), "cairn-native-bench-"));
  let udsServer = null;
  try {
    const bins = {};
    for (const [k, src] of [
      ["ver", C_VERSION_SRC(pkgJson.version)],
      ["uds", C_UDS_CLIENT_SRC],
      ["html", C_HTML_SCANNER_SRC],
      ["aabb", C_AABB_SRC],
    ]) {
      const sp = join(tempDir, `${k}.c`),
        bp = join(tempDir, `${k}_bin`);
      await writeFile(sp, src);
      bins[k] = {
        path: bp,
        info: compileC99(compilerInfo.compiler, sp, bp, env),
      };
    }
    const expA = await sampleSpawnPair(
      "Exp A",
      opts.iterations,
      () => spawnTimed(process.execPath, [distCliPath, "--version"], env),
      () => spawnTimed(bins.ver.path, ["--version"], env),
      expectedVersion,
    );
    const sockPath = join(tempDir, "ping.sock"),
      udsJsPath = join(tempDir, "uds_client.mjs");
    const expectedPong = "PONG cairn-daemon 1";
    await writeFile(
      udsJsPath,
      `import{createConnection}from"node:net";const s=createConnection(process.argv[2]);let b="";s.on("connect",()=>s.write("PING\\n"));s.on("data",d=>{b+=d;if(b.includes("\\n")){process.stdout.write(b.trim()+"\\n");s.end();}});\n`,
    );
    udsServer = createServer((sock) => {
      let req = "";
      sock.on("data", (d) => {
        req += d;
        if (req.includes("\n")) sock.end(`${expectedPong}\n`);
      });
    });
    await new Promise((res, rej) => {
      udsServer.once("error", rej);
      udsServer.listen(sockPath, res);
    });
    const expB = await sampleSpawnPair(
      "Exp B",
      opts.iterations,
      () => spawnTimed(process.execPath, [udsJsPath, sockPath], env),
      () => spawnTimed(bins.uds.path, [sockPath], env),
      expectedPong,
    );
    const htmlSizes = {};
    for (const [label, bytes, reps] of [
      ["128kb", 128 * 1024, opts.quick ? 5 : 20],
      ["1mb", 1024 * 1024, opts.quick ? 2 : 5],
    ]) {
      const html = buildSyntheticHtml(bytes);
      const htmlPath = join(tempDir, `${label}.html`);
      await writeFile(htmlPath, html, "ascii");
      htmlSizes[label] = await sampleInProcessPair({
        label: `Exp C (${label})`,
        iterations: opts.iterations,
        reps,
        runJs: () => scanHtmlJs(html),
        binPath: bins.html.path,
        binArgs: [htmlPath],
        env,
        bytes,
        checkC: (jsCounts, line) => {
          const [t, a, e] = line.split(/\s+/).map(Number);
          return t === jsCounts.tagCount &&
            a === jsCounts.attrCount &&
            e === jsCounts.entityCount
            ? { bytes, ...jsCounts }
            : null;
        },
      });
    }
    const aabbSizes = {};
    for (const [label, boxCount, reps] of [
      ["500", 500, opts.quick ? 5 : 20],
      ["5000", 5000, opts.quick ? 1 : 2],
    ]) {
      const boxes = generateAabbBoxes(boxCount);
      const pair = await sampleInProcessPair({
        label: `Exp D (${label})`,
        iterations: opts.iterations,
        reps,
        runJs: () => countOccludedJs(boxes, boxCount),
        binPath: bins.aabb.path,
        binArgs: [String(boxCount)],
        env,
        checkC: (jsOcc, line) =>
          Number(line) === jsOcc ? { boxCount, occludedCount: jsOcc } : null,
      });
      const savedMs = Math.max(0, pair.js.p50Ms - pair.c99.p50Ms);
      const minPct = round(
        (savedMs / (LIVE_WEB_RTT_MAX_MS + pair.js.p50Ms)) * 100,
        2,
      );
      const maxPct = round(
        (savedMs / (LIVE_WEB_RTT_MIN_MS + pair.js.p50Ms)) * 100,
        2,
      );
      pair.amdahlEndToEndGainPctRange = `${minPct}%-${maxPct}%`;
      aabbSizes[label] = pair;
    }
    const experiments = {
      expA_coldCliVersion: expA,
      expB_coldUdsPing: expB,
      expC_htmlScanner: { sizes: htmlSizes },
      expD_aabbOcclusion: {
        sizes: aabbSizes,
        amdahlNote: `Live-web RTT (${LIVE_WEB_RTT_MIN_MS}-${LIVE_WEB_RTT_MAX_MS} ms) bounds end-to-end gain to ${aabbSizes["5000"].amdahlEndToEndGainPctRange} for 5,000 boxes.`,
      },
    };
    return {
      status: "ok",
      nodeVersion: process.version,
      compiler: compilerInfo.compiler,
      compilerVersion: compilerInfo.version,
      compileFlags: bins.ver.info.flags,
      usedMarchNative: bins.ver.info.usedMarchNative,
      iterations: opts.iterations,
      quick: opts.quick,
      experiments,
      recommendation: buildRecommendations(experiments),
    };
  } finally {
    if (udsServer) await new Promise((res) => udsServer.close(() => res()));
    await rm(tempDir, { recursive: true, force: true });
  }
}

function formatSummaryTable(r) {
  if (r.status === "skipped")
    return `native-accel-bench: skipped (${r.reason})`;
  const e = r.experiments;
  const rows = [
    ["Exp A: Cold CLI --version", e.expA_coldCliVersion, "-"],
    ["Exp B: Cold UDS daemon ping", e.expB_coldUdsPing, "-"],
    [
      "Exp C: HTML scan 128KB",
      e.expC_htmlScanner.sizes["128kb"],
      `${e.expC_htmlScanner.sizes["128kb"].js.throughputMbSec} -> ${e.expC_htmlScanner.sizes["128kb"].c99.throughputMbSec} MB/s`,
    ],
    [
      "Exp C: HTML scan 1MB",
      e.expC_htmlScanner.sizes["1mb"],
      `${e.expC_htmlScanner.sizes["1mb"].js.throughputMbSec} -> ${e.expC_htmlScanner.sizes["1mb"].c99.throughputMbSec} MB/s`,
    ],
    ["Exp D: AABB 500 boxes", e.expD_aabbOcclusion.sizes["500"], "-"],
    ["Exp D: AABB 5,000 boxes", e.expD_aabbOcclusion.sizes["5000"], "-"],
  ];
  return [
    `Compiler: ${r.compiler} (${r.compileFlags.join(" ")}) | Node: ${r.nodeVersion} | Iterations: ${r.iterations}`,
    ...rows.map(
      ([n, p, tp]) =>
        `- ${n}: JS p50=${p.js.p50Ms}ms | C99 p50=${p.c99.p50Ms}ms | ${p.speedupX}x | throughput=${tp}`,
    ),
    ...r.recommendation.map(
      (rec) => `  [${rec.classification}] ${rec.candidate}: ${rec.rationale}`,
    ),
  ].join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runNativeAccelBench(opts);
  const serialized = JSON.stringify(report, null, 2);
  if (opts.outPath) {
    const absOut = resolve(opts.outPath);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, `${serialized}\n`, "utf8");
  }
  process.stdout.write(
    `${opts.json ? serialized : formatSummaryTable(report)}\n`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
