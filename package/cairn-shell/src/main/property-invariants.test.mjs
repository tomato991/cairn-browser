import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadEsbuild } from "../../scripts/build.mjs";
import {
  readResponseUtf8Capped,
  sanitizeTabOrigin,
  validateLoopbackEndpoint,
} from "../../dist/lib/cockpit-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.dirname(path.dirname(__dirname));

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

async function loadOmniboxRank() {
  const esbuild = await loadEsbuild();
  const res = await esbuild.build({
    entryPoints: [path.join(pkgRoot, "src", "ui", "omnibox-rank.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  const encoded = Buffer.from(res.outputFiles[0].text, "utf8").toString("base64");
  return await import(`data:text/javascript;base64,${encoded}`);
}

// Independent naive reference oracle matching original unindexed semantics.
function referenceRankOmniboxSuggestions(query, bookmarks, history, opts) {
  const DEFAULT_LIMIT = 8;
  const DAY_MS = 86_400_000;
  const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
  if (limit === 0) return [];
  const now = opts?.now ?? Date.now();
  const cleanQuery = query.trim().toLowerCase();
  const tokens = cleanQuery ? cleanQuery.split(/\s+/).filter(Boolean) : [];

  const isInternal = (lower) => {
    if (!lower) return true;
    if (
      lower === "about:blank" ||
      lower.startsWith("about:") ||
      lower.startsWith("cairn://") ||
      lower.startsWith("cairn-ui://") ||
      lower.startsWith("chrome://") ||
      lower.startsWith("devtools://") ||
      lower.startsWith("data:") ||
      lower.startsWith("blob:")
    ) {
      return true;
    }
    if (lower.includes("/assets/home.html")) return true;
    if (lower.startsWith("http://127.0.0.1") || lower.startsWith("http://localhost")) {
      const schemeEnd = lower.indexOf("://") + 3;
      const pathIdx = lower.indexOf("/", schemeEnd);
      const rest = pathIdx >= 0 ? lower.slice(pathIdx) : "";
      if (rest.includes("home") || rest.includes("theme=")) return true;
    }
    return false;
  };

  const extractHost = (lowerUrl) => {
    const schemeIdx = lowerUrl.indexOf("://");
    if (schemeIdx < 0) return "";
    const start = schemeIdx + 3;
    let end = lowerUrl.length;
    for (let i = start; i < lowerUrl.length; i += 1) {
      const ch = lowerUrl.charCodeAt(i);
      if (ch === 47 || ch === 63 || ch === 35) {
        end = i;
        break;
      }
    }
    const authority = lowerUrl.slice(start, end);
    const atIdx = authority.lastIndexOf("@");
    const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
    if (hostPort.startsWith("[")) {
      const closeBracket = hostPort.indexOf("]");
      return closeBracket >= 0 ? hostPort.slice(0, closeBracket + 1) : hostPort;
    }
    const colonIdx = hostPort.indexOf(":");
    return colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
  };

  const normKey = (trimmedUrl, lowerUrl) => {
    const schemeIdx = lowerUrl.indexOf("://");
    if (schemeIdx < 0) return trimmedUrl;
    const hostStart = schemeIdx + 3;
    const pathStart = lowerUrl.indexOf("/", hostStart);
    if (pathStart < 0) return lowerUrl;
    if (pathStart === lowerUrl.length - 1) return lowerUrl.slice(0, pathStart);
    return `${lowerUrl.slice(0, pathStart)}${trimmedUrl.slice(pathStart)}`;
  };

  const isBoundary = (text, idx) => {
    if (idx <= 0) return true;
    const code = text.charCodeAt(idx - 1);
    return (
      code === 32 ||
      code === 47 ||
      code === 46 ||
      code === 45 ||
      code === 95 ||
      code === 63 ||
      code === 38 ||
      code === 61 ||
      code === 58
    );
  };

  const scoreTok = (token, lowerUrl, lowerHost, bareHost, lowerTitle) => {
    const urlIdx = lowerUrl.indexOf(token);
    const titleIdx = lowerTitle.indexOf(token);
    if (urlIdx < 0 && titleIdx < 0) return -1;
    if ((lowerHost && lowerHost.startsWith(token)) || (bareHost && bareHost.startsWith(token))) return 400;
    if (lowerTitle.startsWith(token)) return 260;
    if (titleIdx >= 0 && isBoundary(lowerTitle, titleIdx)) return 180;
    if (urlIdx >= 0 && isBoundary(lowerUrl, urlIdx)) return 160;
    return 70;
  };

  const byKey = new Map();
  for (const b of bookmarks) {
    if (!b || !b.url) continue;
    const url = b.url.trim();
    const lowerUrl = url.toLowerCase();
    if (isInternal(lowerUrl)) continue;
    const key = normKey(url, lowerUrl);
    const title = (b.title || "").trim();
    const ts = Number.isFinite(b.createdAt) ? b.createdAt : 0;
    const ex = byKey.get(key);
    if (!ex) {
      byKey.set(key, {
        url,
        lowerUrl,
        title,
        lowerTitle: title.toLowerCase(),
        host: extractHost(lowerUrl),
        isBookmark: true,
        hasHistory: false,
        visits: 0,
        visitedAt: ts,
      });
    } else {
      ex.isBookmark = true;
      if (!ex.title && title) {
        ex.title = title;
        ex.lowerTitle = title.toLowerCase();
      }
      if (ts > ex.visitedAt) ex.visitedAt = ts;
    }
  }

  for (const h of history) {
    if (!h || !h.url) continue;
    const url = h.url.trim();
    const lowerUrl = url.toLowerCase();
    if (isInternal(lowerUrl)) continue;
    const key = normKey(url, lowerUrl);
    const title = (h.title || "").trim();
    const ts = Number.isFinite(h.visitedAt) ? h.visitedAt : 0;
    const ex = byKey.get(key);
    if (!ex) {
      byKey.set(key, {
        url,
        lowerUrl,
        title,
        lowerTitle: title.toLowerCase(),
        host: extractHost(lowerUrl),
        isBookmark: false,
        hasHistory: true,
        visits: 1,
        visitedAt: ts,
      });
    } else {
      ex.hasHistory = true;
      ex.visits += 1;
      if (ts >= ex.visitedAt) {
        ex.visitedAt = ts;
        if (title) {
          ex.title = title;
          ex.lowerTitle = title.toLowerCase();
        }
      } else if (!ex.title && title) {
        ex.title = title;
        ex.lowerTitle = title.toLowerCase();
      }
    }
  }

  const all = [];
  for (const c of byKey.values()) {
    let matchScore = 0;
    if (tokens.length > 0) {
      const bareHost = c.host.startsWith("www.") ? c.host.slice(4) : c.host;
      let ok = true;
      for (const tok of tokens) {
        const s = scoreTok(tok, c.lowerUrl, c.host, bareHost, c.lowerTitle);
        if (s < 0) {
          ok = false;
          break;
        }
        matchScore += s;
      }
      if (!ok) continue;
      if (tokens.length > 1) matchScore = Math.round(matchScore / tokens.length);
      if ((c.host && c.host.startsWith(cleanQuery)) || (bareHost && bareHost.startsWith(cleanQuery))) {
        matchScore += 150;
      } else if (c.lowerTitle.startsWith(cleanQuery)) {
        matchScore += 80;
      }
    }
    const bookmarkBonus = c.isBookmark ? 180 : 0;
    const ageDays = now > c.visitedAt ? (now - c.visitedAt) / DAY_MS : 0;
    const recencyScore = ageDays === 0 ? 120 : ageDays > 120 ? 0 : Math.round(120 * Math.exp(-ageDays / 14));
    const freqScore = c.visits === 0 ? 0 : c.visits === 1 ? 20 : Math.min(80, Math.round(Math.log2(1 + c.visits) * 20));
    all.push({
      url: c.url,
      title: c.title || c.host || c.url,
      host: c.host,
      source: c.isBookmark && c.hasHistory ? "both" : c.isBookmark ? "bookmark" : "history",
      score: matchScore + bookmarkBonus + recencyScore + freqScore,
      visitedAt: c.visitedAt,
    });
  }

  all.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.visitedAt !== a.visitedAt) return b.visitedAt - a.visitedAt;
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });
  return all.slice(0, limit);
}

test("Property (200 seeds): rankOmniboxSuggestions matches naive reference oracle bit-for-bit across UTF-8, LRU, and in-place mutations", async () => {
  const { rankOmniboxSuggestions } = await loadOmniboxRank();
  const hostPool = [
    "docs.cairn.dev",
    "www.github.com",
    "api.example.org",
    "notes.local.test",
    "localhost:3000",
    "127.0.0.1:8080",
    "xn--fsq.example",
  ];
  const pathPool = [
    "",
    "/",
    "/guide",
    "/Repo/Issues",
    "/search?q=caf%C3%A9",
    "/docs/v2",
    "/中文/路径",
    "/assets/home.html",
  ];
  const titlePool = [
    "",
    "   ",
    "Cairn Guide",
    "GitHub Native Shell",
    "中文文档 \u{1F680}",
    "Café Notes & Docs",
    "API Reference v2",
    "Alpha-Beta_Gamma",
  ];
  const internalPool = [
    "about:blank",
    "cairn://home",
    "cairn-ui://shell/topbar.html",
    "chrome://settings",
    "http://127.0.0.1:4000/home.html?theme=dark",
  ];
  const queryPool = [
    "",
    "   ",
    "g",
    "d",
    "docs",
    "DOCS",
    "github shell",
    "  cairn   guide  ",
    "中文",
    "café",
    "docs docs",
    "nomatch_xyz",
    "alpha beta",
    "v2",
  ];

  const BASE_NOW = 1_760_000_000_000;

  for (let seed = 1; seed <= 200; seed += 1) {
    const rng = makeRng(seed * 7919 + 41);
    const bookmarks = [];
    const history = [];

    const bCount = Math.floor(rng() * 35);
    for (let i = 0; i < bCount; i += 1) {
      if (rng() < 0.12) {
        bookmarks.push({ url: pick(rng, internalPool), title: pick(rng, titlePool), createdAt: BASE_NOW - Math.floor(rng() * 1e9) });
      } else {
        const scheme = rng() < 0.85 ? "https" : "HTTP";
        const url = `${scheme}://${pick(rng, hostPool)}${pick(rng, pathPool)}`;
        const createdAt = rng() < 0.1 ? Number.NaN : BASE_NOW - Math.floor(rng() * 200 * 86_400_000);
        bookmarks.push({ url, title: pick(rng, titlePool), createdAt });
      }
    }

    const hCount = Math.floor(rng() * 75);
    for (let i = 0; i < hCount; i += 1) {
      if (rng() < 0.12) {
        history.push({ url: pick(rng, internalPool), title: pick(rng, titlePool), visitedAt: BASE_NOW });
      } else {
        const scheme = rng() < 0.85 ? "https" : "http";
        const url = `${scheme}://${pick(rng, hostPool)}${pick(rng, pathPool)}`;
        const visitedAt = rng() < 0.1 ? Number.NaN : BASE_NOW - Math.floor(rng() * 200 * 86_400_000);
        history.push({ url, title: pick(rng, titlePool), visitedAt });
      }
    }

    // Run multiple queries (including repeats to exercise LRU and varied limits/timestamps)
    for (let qIdx = 0; qIdx < 6; qIdx += 1) {
      const q = pick(rng, queryPool);
      const limit = pick(rng, [0, 1, 5, 8, 25]);
      const now = BASE_NOW + Math.floor(rng() * 1000);
      const expected = referenceRankOmniboxSuggestions(q, bookmarks, history, { limit, now });
      const actual = rankOmniboxSuggestions(q, bookmarks, history, { limit, now });
      assert.deepStrictEqual(actual, expected, `seed=${seed} qIdx=${qIdx} q=${JSON.stringify(q)}`);
      // Repeat exact call to verify LRU returns identical output
      const cached = rankOmniboxSuggestions(q, bookmarks, history, { limit, now });
      assert.deepStrictEqual(cached, expected, `seed=${seed} LRU repeat mismatch`);
    }

    // In-place array mutations on the exact same array references must invalidate cache cleanly
    if (bookmarks.length > 0) {
      const targetIdx = pick(rng, [0, bookmarks.length >> 1, bookmarks.length - 1]);
      bookmarks[targetIdx].title = `Mutated-${seed}-中文`;
      bookmarks[targetIdx].createdAt = BASE_NOW;
    } else {
      bookmarks.push({ url: `https://mutated-${seed}.example/new`, title: "Mutated New", createdAt: BASE_NOW });
    }
    if (history.length > 0 && rng() < 0.5) {
      history.pop();
    } else {
      history.push({ url: `https://hist-mut-${seed}.example/item`, title: "Hist Mutated", visitedAt: BASE_NOW });
    }

    for (const q of ["mutated", "hist", ""]) {
      const expectedAfter = referenceRankOmniboxSuggestions(q, bookmarks, history, { limit: 8, now: BASE_NOW });
      const actualAfter = rankOmniboxSuggestions(q, bookmarks, history, { limit: 8, now: BASE_NOW });
      assert.deepStrictEqual(actualAfter, expectedAfter, `seed=${seed} post-mutation mismatch for ${q}`);
    }
  }
});

test("Property (200 seeds): validateLoopbackEndpoint enforces strict loopback & rejects slash/@/control/SSRF vectors", () => {
  const validSchemes = ["http", "https", "HTTP", "Https"];
  const validHosts = ["127.0.0.1", "localhost", "[::1]", "[0:0:0:0:0:0:0:1]"];
  const ssrfHosts = [
    "0.0.0.0",
    "127.0.0.2",
    "127.1.2.3",
    "169.254.169.254",
    "10.0.0.1",
    "192.168.1.10",
    "172.16.0.1",
    "[::ffff:127.0.0.1]",
    "localhost.evil.com",
    "127.0.0.1.nip.io",
    "example.com",
  ];
  const badSchemes = ["file://", "ws://", "wss://", "ftp://", "javascript:", "data:"];
  const ctrlChars = ["\r", "\n", "\0", "\t", "\x07", "\x1f", "\x7f"];

  for (let seed = 1; seed <= 200; seed += 1) {
    const rng = makeRng(seed * 6151 + 17);

    // Valid loopback generation
    const port = 1024 + Math.floor(rng() * 60000);
    const pad = rng() < 0.3 ? "  " : "";
    const validInput = `${pad}${pick(rng, validSchemes)}://${pick(rng, validHosts)}:${port}/v1/chat?k=${seed}#h${pad}`;
    const ok = validateLoopbackEndpoint(validInput);
    assert.equal(ok.valid, true, `seed=${seed} rejected valid loopback ${validInput}: ${ok.reason}`);
    assert.ok(ok.endpoint);
    const parsed = new URL(ok.endpoint);
    assert.equal(parsed.username, "");
    assert.equal(parsed.password, "");

    // Adversarial invalid vectors
    const slashPrefix = pick(rng, ["///", "/\\", "\\\\", "////", "//"]);
    const userPart = pick(rng, ["@", "user@", "user:pass@", "a:b@"]);
    const host = pick(rng, validHosts);
    const malformedCred = `http:${slashPrefix}${userPart}${host}:${port}/api`;
    assert.equal(validateLoopbackEndpoint(malformedCred).valid, false, `seed=${seed} must reject ${malformedCred}`);

    const ssrfUrl = `${pick(rng, validSchemes)}://${pick(rng, ssrfHosts)}:${port}/api`;
    assert.equal(validateLoopbackEndpoint(ssrfUrl).valid, false, `seed=${seed} must reject SSRF ${ssrfUrl}`);

    const badSchemeUrl = `${pick(rng, badSchemes)}${host}:${port}/x`;
    assert.equal(validateLoopbackEndpoint(badSchemeUrl).valid, false, `seed=${seed} must reject scheme ${badSchemeUrl}`);

    const ctrlUrl = `http://${host}:${port}/a${pick(rng, ctrlChars)}b`;
    assert.equal(validateLoopbackEndpoint(ctrlUrl).valid, false, `seed=${seed} must reject control char`);

    if (seed % 4 === 0) {
      assert.equal(validateLoopbackEndpoint(pick(rng, [undefined, null, 123, {}])).valid, false);
    }
  }
});

test("Property (200 seeds): sanitizeTabOrigin strips credentials/queries/control chars and falls back cleanly to origin", () => {
  const ctrlChars = ["\x00", "\x07", "\t", "\r", "\n", "\x1f", "\x7f"];

  for (let seed = 1; seed <= 200; seed += 1) {
    const rng = makeRng(seed * 4999 + 73);
    const port = 1000 + Math.floor(rng() * 50000);
    const cleanOrigin = `https://host-${seed}.example:${port}`;
    const dirtyOriginUrl = `https://user-${seed}:secret-${seed}@host-${seed}.example:${port}/path?token=topsecret-${seed}#frag`;

    // Whitespace/control-only url must fall back to origin
    const blankUrl = ` ${pick(rng, ctrlChars)}  ${pick(rng, ctrlChars)} `;
    const fallbackOut = sanitizeTabOrigin({ url: blankUrl, origin: dirtyOriginUrl });
    assert.equal(fallbackOut, cleanOrigin, `seed=${seed} failed origin fallback`);

    // Control-only url and control-only origin -> "<none>"
    assert.equal(sanitizeTabOrigin({ url: blankUrl, origin: blankUrl }), "<none>");

    // Internal schemes
    const internalScheme = pick(rng, ["cairn://", "CAIRN://", "cairn-ui://", "Cairn-UI://"]);
    assert.equal(sanitizeTabOrigin({ url: `${internalScheme}shell/page?x=${seed}` }), "cairn://internal");

    // about: scheme with control chars & cap <= 64
    const aboutOut = sanitizeTabOrigin({ url: `ABOUT:${"a".repeat(20 + Math.floor(rng() * 80))}${pick(rng, ctrlChars)}?q=1` });
    assert.equal(aboutOut.startsWith("about:"), true);
    assert.equal(aboutOut.length <= 64, true);
    assert.equal(/[\x00-\x1f\x7f]/.test(aboutOut), false);

    // Invalid/non-origin URLs
    const invalidUrl = pick(rng, ["file:///etc/passwd", "not-a-url", "javascript:alert(1)", "data:text/plain,hi"]);
    assert.equal(sanitizeTabOrigin({ url: invalidUrl }), "<invalid-url>");

    // Credentials/query invariant
    const res = sanitizeTabOrigin({ url: dirtyOriginUrl });
    assert.equal(res, cleanOrigin);
    assert.equal(res.includes("secret"), false);
    assert.equal(res.includes("user-"), false);
    assert.equal(res.includes("topsecret"), false);
  }
});

test("Property (100 seeds): readResponseUtf8Capped preserves multi-byte UTF-8 across arbitrary chunk splits and enforces byte cap", async () => {
  const alphabet = ["a", "Z", "0", " ", "é", "ñ", "中", "文", "\u{1F680}", "\u{1F9EA}", "\u{1F389}", "\n"];
  const encoder = new TextEncoder();

  for (let seed = 1; seed <= 100; seed += 1) {
    const rng = makeRng(seed * 3571 + 19);
    const len = 10 + Math.floor(rng() * 140);
    let text = "";
    for (let i = 0; i < len; i += 1) text += pick(rng, alphabet);
    const bytes = encoder.encode(text);

    // Random small chunks (including 0-byte chunks and 1..4-byte splits mid-codepoint)
    const chunks = [];
    let pos = 0;
    while (pos < bytes.length) {
      const step = rng() < 0.15 ? 0 : 1 + Math.floor(rng() * 4);
      chunks.push(bytes.subarray(pos, pos + step));
      pos += step;
    }

    // 1. Exact cap succeeds and decodes identically
    const okStream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });
    const okResp = new Response(okStream, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    const decoded = await readResponseUtf8Capped(okResp, bytes.byteLength);
    assert.equal(decoded, text, `seed=${seed} UTF-8 split corruption`);

    if (bytes.byteLength > 0) {
      // 2. Streaming cap overflow rejects and cancels stream
      const smallerCap = Math.floor(rng() * bytes.byteLength);
      let cancelledStream = false;
      let chunkIdx = 0;
      const overStream = new ReadableStream({
        pull(controller) {
          if (chunkIdx < chunks.length) {
            controller.enqueue(chunks[chunkIdx]);
            chunkIdx += 1;
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelledStream = true;
        },
      });
      const overResp = new Response(overStream, { status: 200 });
      await assert.rejects(() => readResponseUtf8Capped(overResp, smallerCap), /RESPONSE_TOO_LARGE:/);
      assert.equal(cancelledStream, true, `seed=${seed} stream cap overflow must cancel reader`);

      // 3. Declared Content-Length overflow rejects early and cancels body
      let cancelledHeader = false;
      const clStream = new ReadableStream({
        cancel() {
          cancelledHeader = true;
        },
      });
      const clResp = new Response(clStream, {
        status: 200,
        headers: { "content-length": String(bytes.byteLength + 1) },
      });
      await assert.rejects(() => readResponseUtf8Capped(clResp, bytes.byteLength), /RESPONSE_TOO_LARGE:/);
      assert.equal(cancelledHeader, true, `seed=${seed} Content-Length overflow must cancel body`);
    }
  }
});
