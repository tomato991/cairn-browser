import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

async function loadEsbuild() {
  const candidates = [
    path.resolve(__dirname, "../../../cairn/node_modules/esbuild/lib/main.js"),
    path.resolve(__dirname, "../../node_modules/esbuild/lib/main.js"),
  ];
  try {
    const gitCommon = execFileSync("git", ["-C", __dirname, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
    if (gitCommon) {
      candidates.push(path.join(path.resolve(__dirname, gitCommon, ".."), "package/cairn/node_modules/esbuild/lib/main.js"));
    }
  } catch {
    // Ignore git discovery outside worktrees.
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const mod = await import(pathToFileURL(c).href);
      return mod.default ?? mod;
    }
  }
  const mod = await import(pathToFileURL(require.resolve("esbuild")).href);
  return mod.default ?? mod;
}

async function loadOmniboxRank() {
  const esbuild = await loadEsbuild();
  const res = await esbuild.build({
    entryPoints: [path.join(__dirname, "omnibox-rank.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const encoded = Buffer.from(res.outputFiles[0].text, "utf8").toString("base64");
  return await import(`data:text/javascript;base64,${encoded}`);
}

describe("omnibox-rank deterministic scoring", async () => {
  const { rankOmniboxSuggestions, isInternalOmniboxUrl, selectHistoryQueryToken } = await loadOmniboxRank();
  const NOW = 1_760_000_000_000;

  it("filters internal and non-navigable URLs", () => {
    for (const bad of [
      "",
      "about:blank",
      "about:version",
      "cairn://home",
      "cairn-ui://shell/topbar.html",
      "chrome://settings",
      "devtools://devtools/bundled/inspector.html",
      "data:text/html,hi",
      "blob:https://example.com/1",
      "file:///opt/cairn/lib/out/assets/home.html",
      "http://127.0.0.1:4123/home.html?theme=dark",
    ]) {
      assert.equal(isInternalOmniboxUrl(bad), true, `Expected internal URL filtered: ${bad}`);
    }
    assert.equal(isInternalOmniboxUrl("https://github.com/cairn"), false);
    assert.equal(isInternalOmniboxUrl("http://localhost:3000/api"), false);
  });

  it("ranks host-prefix above substring and boosts bookmarks over stale history", () => {
    const bookmarks = [
      { url: "https://docs.cairn.dev/guide", title: "Cairn Guide", createdAt: NOW - 30 * 86_400_000 },
    ];
    const history = [
      { url: "https://example.com/blog/about-cairn-docs", title: "Random post", visitedAt: NOW - 20 * 86_400_000 },
      { url: "https://github.com/issues", title: "GitHub Issues", visitedAt: NOW - 10_000 },
      { url: "https://my-git-mirror.org/page", title: "Mirror git", visitedAt: NOW - 5_000 },
    ];

    const gitHits = rankOmniboxSuggestions("git", bookmarks, history, { now: NOW });
    assert.equal(gitHits[0].url, "https://github.com/issues");

    const cairnHits = rankOmniboxSuggestions("cairn", bookmarks, history, { now: NOW });
    assert.equal(cairnHits[0].url, "https://docs.cairn.dev/guide");
    assert.equal(cairnHits[0].source, "bookmark");
  });

  it("deduplicates normalized URLs and merges bookmark + history metadata", () => {
    const bookmarks = [{ url: "https://example.com/", title: "Example Home", createdAt: NOW - 10_000 }];
    const history = [
      { url: "https://example.com", title: "", visitedAt: NOW - 5_000 },
      { url: "https://example.com/", title: "Example Home Updated", visitedAt: NOW - 1_000 },
      { url: "cairn-ui://shell/overlay.html", title: "Overlay", visitedAt: NOW - 500 },
    ];

    const hits = rankOmniboxSuggestions("example", bookmarks, history, { now: NOW });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].source, "both");
    assert.equal(hits[0].title, "Example Home Updated");
    assert.equal(hits[0].visitedAt, NOW - 1_000);
  });

  it("enforces multi-token AND match across URL + title and picks longest query token", () => {
    const bookmarks = [];
    const history = [
      { url: "https://github.com/cairn/shell", title: "Native Shell Repo", visitedAt: NOW - 1_000 },
      { url: "https://github.com/other/repo", title: "Other Repo", visitedAt: NOW - 500 },
      { url: "https://notes.dev/shell", title: "Shell Notes", visitedAt: NOW - 500 },
    ];

    const hits = rankOmniboxSuggestions("github shell", bookmarks, history, { now: NOW });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].url, "https://github.com/cairn/shell");
    assert.equal(selectHistoryQueryToken("gh electron"), "electron");
  });

  it("caps results to top 8 deterministically and finishes under 5ms median over 2500 entries", () => {
    // Materialize arrays in the same realm as rankOmniboxSuggestions (as in browser runtime).
    const bookmarks = [];
    for (let i = 0; i < 500; i += 1) {
      bookmarks.push({ url: `https://bm-${i}.example.com/docs`, title: `Bookmark Docs ${i}`, createdAt: NOW - i * 1_000 });
    }
    const history = [];
    for (let i = 0; i < 2000; i += 1) {
      history.push({ url: `https://hist-${i}.example.org/docs/page`, title: `History Docs ${i}`, visitedAt: NOW - i * 1_000 });
    }

    // Warm JIT once, then measure median across 15 runs.
    const first = rankOmniboxSuggestions("docs", bookmarks, history, { now: NOW });
    assert.equal(first.length, 8);
    assert.equal(first[0].source, "bookmark");

    const samples = [];
    for (let run = 0; run < 15; run += 1) {
      const t0 = performance.now();
      const out = rankOmniboxSuggestions("docs", bookmarks, history, { now: NOW });
      const elapsed = performance.now() - t0;
      samples.push(elapsed);
      assert.deepEqual(out.map((x) => x.url), first.map((x) => x.url));
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    assert.ok(medianMs < 5, `Expected median < 5ms for 2500 entries, got ${medianMs.toFixed(2)}ms`);
  });
});
