import type { AnchorRect, BookmarkItem, HistoryItem } from "./shared";

export const OMNIBOX_CHANNEL_NAME = "cairn-omnibox";

export type OmniboxChannelMessage =
  | {
      type: "state";
      windowId: number;
      anchor: AnchorRect;
      query: string;
      items: OmniboxSuggestion[];
      selectedIndex: number;
    }
  | { type: "sync"; windowId: number }
  | { type: "hover"; windowId: number; index: number }
  | { type: "select"; windowId: number; url: string }
  | { type: "dismiss"; windowId: number };

export interface OmniboxSuggestion {
  url: string;
  title: string;
  host: string;
  source: "bookmark" | "history" | "both";
  score: number;
  visitedAt: number;
}

export interface OmniboxRankOptions {
  limit?: number;
  now?: number;
}

const DEFAULT_LIMIT = 8;
const DAY_MS = 86_400_000;
const MAX_QUERY_CACHE = 32;
const SCRATCH_CAP = 64;
const scratchTopIdx = new Int32Array(SCRATCH_CAP);
const scratchTopScore = new Float64Array(SCRATCH_CAP);

function isInternalLowerUrl(lower: string): boolean {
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
}

export function isInternalOmniboxUrl(rawUrl: string): boolean {
  return isInternalLowerUrl((rawUrl || "").trim().toLowerCase());
}

function extractHostFromLower(lowerUrl: string): string {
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
}

function normalizeUrlKey(trimmedUrl: string, lowerUrl: string): string {
  const schemeIdx = lowerUrl.indexOf("://");
  if (schemeIdx < 0) return trimmedUrl;
  const hostStart = schemeIdx + 3;
  const pathStart = lowerUrl.indexOf("/", hostStart);
  if (pathStart < 0) return lowerUrl;
  if (pathStart === lowerUrl.length - 1) return lowerUrl.slice(0, pathStart);
  return `${lowerUrl.slice(0, pathStart)}${trimmedUrl.slice(pathStart)}`;
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  const code = text.charCodeAt(idx - 1);
  return code === 32 || code === 47 || code === 46 || code === 45 || code === 95 || code === 63 || code === 38 || code === 61 || code === 58;
}

function scoreToken(
  token: string,
  lowerUrl: string,
  lowerHost: string,
  bareHost: string,
  lowerTitle: string,
): number {
  const urlIdx = lowerUrl.indexOf(token);
  const titleIdx = lowerTitle.indexOf(token);
  if (urlIdx < 0 && titleIdx < 0) return -1;

  if ((lowerHost && lowerHost.startsWith(token)) || (bareHost && bareHost.startsWith(token))) return 400;
  if (lowerTitle.startsWith(token)) return 260;

  if (titleIdx >= 0 && isWordBoundary(lowerTitle, titleIdx)) return 180;
  if (urlIdx >= 0 && isWordBoundary(lowerUrl, urlIdx)) return 160;
  return 70;
}

function compareSuggestions(a: OmniboxSuggestion, b: OmniboxSuggestion): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.visitedAt !== a.visitedAt) return b.visitedAt - a.visitedAt;
  return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
}

interface Candidate {
  url: string;
  lowerUrl: string;
  title: string;
  lowerTitle: string;
  host: string;
  isBookmark: boolean;
  hasHistory: boolean;
  visits: number;
  visitedAt: number;
}

interface CompiledEntry {
  url: string;
  lowerUrl: string;
  title: string;
  lowerTitle: string;
  host: string;
  bareHost: string;
  source: "bookmark" | "history" | "both";
  visitedAt: number;
  staticBonus: number;
}

interface ArrayFingerprint {
  len: number;
  firstUrl: unknown;
  firstTitle: unknown;
  firstTs: unknown;
  firstVisits: unknown;
  midUrl: unknown;
  midTitle: unknown;
  midTs: unknown;
  midVisits: unknown;
  lastUrl: unknown;
  lastTitle: unknown;
  lastTs: unknown;
  lastVisits: unknown;
}

interface CompiledIndex {
  bFp: ArrayFingerprint;
  hFp: ArrayFingerprint;
  entries: CompiledEntry[];
  posting1: Map<number, Uint32Array>;
  posting2: Map<number, Uint32Array>;
  lru: Map<string, OmniboxSuggestion[]>;
  lastKey: string | null;
  lastTrimmedQuery: string | null;
  lastLimit: number;
  lastNow: number;
  lastResult: OmniboxSuggestion[] | null;
}

const indexCache = new WeakMap<readonly BookmarkItem[], WeakMap<readonly HistoryItem[], CompiledIndex>>();

function captureFingerprint(
  arr: readonly (BookmarkItem | HistoryItem)[],
  isHistory: boolean,
): ArrayFingerprint {
  const len = arr.length;
  const f = len > 0 ? (arr[0] as unknown as Record<string, unknown> | undefined) : undefined;
  const m = len > 0 ? (arr[len >> 1] as unknown as Record<string, unknown> | undefined) : undefined;
  const l = len > 0 ? (arr[len - 1] as unknown as Record<string, unknown> | undefined) : undefined;
  const tsKey = isHistory ? "visitedAt" : "createdAt";
  return {
    len,
    firstUrl: f?.url,
    firstTitle: f?.title,
    firstTs: f ? (f[tsKey] ?? f.lastVisitedAt) : undefined,
    firstVisits: f?.visitCount,
    midUrl: m?.url,
    midTitle: m?.title,
    midTs: m ? (m[tsKey] ?? m.lastVisitedAt) : undefined,
    midVisits: m?.visitCount,
    lastUrl: l?.url,
    lastTitle: l?.title,
    lastTs: l ? (l[tsKey] ?? l.lastVisitedAt) : undefined,
    lastVisits: l?.visitCount,
  };
}

function fingerprintMatches(
  fp: ArrayFingerprint,
  arr: readonly (BookmarkItem | HistoryItem)[],
  isHistory: boolean,
): boolean {
  const len = arr.length;
  if (fp.len !== len) return false;
  if (len === 0) return true;
  const f = arr[0] as unknown as Record<string, unknown> | undefined;
  const m = arr[len >> 1] as unknown as Record<string, unknown> | undefined;
  const l = arr[len - 1] as unknown as Record<string, unknown> | undefined;
  const tsKey = isHistory ? "visitedAt" : "createdAt";
  return (
    fp.firstUrl === f?.url &&
    fp.firstTitle === f?.title &&
    fp.firstTs === (f ? (f[tsKey] ?? f.lastVisitedAt) : undefined) &&
    fp.firstVisits === f?.visitCount &&
    fp.midUrl === m?.url &&
    fp.midTitle === m?.title &&
    fp.midTs === (m ? (m[tsKey] ?? m.lastVisitedAt) : undefined) &&
    fp.midVisits === m?.visitCount &&
    fp.lastUrl === l?.url &&
    fp.lastTitle === l?.title &&
    fp.lastTs === (l ? (l[tsKey] ?? l.lastVisitedAt) : undefined) &&
    fp.lastVisits === l?.visitCount
  );
}

function indexStringPostings(
  str: string,
  entryIdx: number,
  rawPosting1: Map<number, number[]>,
  rawPosting2: Map<number, number[]>,
): void {
  const len = str.length;
  for (let i = 0; i < len; i += 1) {
    const c0 = str.charCodeAt(i);
    let p1 = rawPosting1.get(c0);
    if (!p1) {
      p1 = [entryIdx];
      rawPosting1.set(c0, p1);
    } else if (p1[p1.length - 1] !== entryIdx) {
      p1.push(entryIdx);
    }
    if (i + 1 < len) {
      const k2 = c0 * 65536 + str.charCodeAt(i + 1);
      let p2 = rawPosting2.get(k2);
      if (!p2) {
        p2 = [entryIdx];
        rawPosting2.set(k2, p2);
      } else if (p2[p2.length - 1] !== entryIdx) {
        p2.push(entryIdx);
      }
    }
  }
}

function compileIndex(
  bookmarks: readonly BookmarkItem[],
  history: readonly HistoryItem[],
): CompiledIndex {
  const byKey = new Map<string, Candidate>();

  for (let i = 0; i < bookmarks.length; i += 1) {
    const b = bookmarks[i];
    if (!b || !b.url) continue;
    const url = b.url.trim();
    const lowerUrl = url.toLowerCase();
    if (isInternalLowerUrl(lowerUrl)) continue;
    const key = normalizeUrlKey(url, lowerUrl);
    const existing = byKey.get(key);
    const title = (b.title || "").trim();
    const ts = Number.isFinite(b.createdAt) ? b.createdAt : 0;
    if (!existing) {
      byKey.set(key, {
        url,
        lowerUrl,
        title,
        lowerTitle: title.toLowerCase(),
        host: extractHostFromLower(lowerUrl),
        isBookmark: true,
        hasHistory: false,
        visits: 0,
        visitedAt: ts,
      });
    } else {
      existing.isBookmark = true;
      if (!existing.title && title) {
        existing.title = title;
        existing.lowerTitle = title.toLowerCase();
      }
      if (ts > existing.visitedAt) existing.visitedAt = ts;
    }
  }

  for (let i = 0; i < history.length; i += 1) {
    const h = history[i];
    if (!h || !h.url) continue;
    const url = h.url.trim();
    const lowerUrl = url.toLowerCase();
    if (isInternalLowerUrl(lowerUrl)) continue;
    const key = normalizeUrlKey(url, lowerUrl);
    const title = (h.title || "").trim();
    const ts = Number.isFinite(h.visitedAt) ? h.visitedAt : 0;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        url,
        lowerUrl,
        title,
        lowerTitle: title.toLowerCase(),
        host: extractHostFromLower(lowerUrl),
        isBookmark: false,
        hasHistory: true,
        visits: 1,
        visitedAt: ts,
      });
    } else {
      existing.hasHistory = true;
      existing.visits += 1;
      if (ts >= existing.visitedAt) {
        existing.visitedAt = ts;
        if (title) {
          existing.title = title;
          existing.lowerTitle = title.toLowerCase();
        }
      } else if (!existing.title && title) {
        existing.title = title;
        existing.lowerTitle = title.toLowerCase();
      }
    }
  }

  const entries: CompiledEntry[] = new Array(byKey.size);
  const rawPosting1 = new Map<number, number[]>();
  const rawPosting2 = new Map<number, number[]>();
  let idx = 0;

  for (const c of byKey.values()) {
    const host = c.host;
    const bareHost = host.startsWith("www.") ? host.slice(4) : host;
    const bookmarkBonus = c.isBookmark ? 180 : 0;
    const freqScore = c.visits === 0 ? 0 : c.visits === 1 ? 20 : Math.min(80, Math.round(Math.log2(1 + c.visits) * 20));
    entries[idx] = {
      url: c.url,
      lowerUrl: c.lowerUrl,
      title: c.title || host || c.url,
      lowerTitle: c.lowerTitle,
      host,
      bareHost,
      source: c.isBookmark && c.hasHistory ? "both" : c.isBookmark ? "bookmark" : "history",
      visitedAt: c.visitedAt,
      staticBonus: bookmarkBonus + freqScore,
    };
    indexStringPostings(c.lowerUrl, idx, rawPosting1, rawPosting2);
    if (c.lowerTitle) indexStringPostings(c.lowerTitle, idx, rawPosting1, rawPosting2);
    idx += 1;
  }

  const posting1 = new Map<number, Uint32Array>();
  for (const [k, arr] of rawPosting1) posting1.set(k, Uint32Array.from(arr));
  const posting2 = new Map<number, Uint32Array>();
  for (const [k, arr] of rawPosting2) posting2.set(k, Uint32Array.from(arr));

  return {
    bFp: captureFingerprint(bookmarks, false),
    hFp: captureFingerprint(history, true),
    entries,
    posting1,
    posting2,
    lru: new Map(),
    lastKey: null,
    lastTrimmedQuery: null,
    lastLimit: -1,
    lastNow: Number.NaN,
    lastResult: null,
  };
}

function getCompiledIndex(
  bookmarks: readonly BookmarkItem[],
  history: readonly HistoryItem[],
): CompiledIndex {
  let byHist = indexCache.get(bookmarks);
  if (byHist) {
    const existing = byHist.get(history);
    if (
      existing &&
      fingerprintMatches(existing.bFp, bookmarks, false) &&
      fingerprintMatches(existing.hFp, history, true)
    ) {
      return existing;
    }
  } else {
    byHist = new WeakMap();
    indexCache.set(bookmarks, byHist);
  }
  const compiled = compileIndex(bookmarks, history);
  byHist.set(history, compiled);
  return compiled;
}

function storeLru(
  compiled: CompiledIndex,
  key: string,
  trimmedQuery: string,
  limit: number,
  now: number,
  value: OmniboxSuggestion[],
): OmniboxSuggestion[] {
  if (compiled.lru.size >= MAX_QUERY_CACHE) {
    const oldestKey = compiled.lru.keys().next().value;
    if (oldestKey !== undefined) compiled.lru.delete(oldestKey);
  }
  compiled.lru.set(key, value);
  compiled.lastKey = key;
  compiled.lastTrimmedQuery = trimmedQuery;
  compiled.lastLimit = limit;
  compiled.lastNow = now;
  compiled.lastResult = value;
  return value;
}

export function rankOmniboxSuggestions(
  query: string,
  bookmarks: readonly BookmarkItem[],
  history: readonly HistoryItem[],
  opts?: OmniboxRankOptions,
): OmniboxSuggestion[] {
  const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
  if (!(limit > 0)) return [];
  const now = opts?.now ?? Date.now();
  const trimmedQuery = query.trim();
  const compiled = getCompiledIndex(bookmarks, history);
  if (
    compiled.lastResult !== null &&
    compiled.lastLimit === limit &&
    compiled.lastNow === now &&
    compiled.lastTrimmedQuery === trimmedQuery
  ) {
    return compiled.lastResult;
  }
  const cacheKey = `${limit}:${now}:${trimmedQuery}`;
  if (compiled.lastKey === cacheKey && compiled.lastResult !== null) {
    return compiled.lastResult;
  }
  const cached = compiled.lru.get(cacheKey);
  if (cached !== undefined) {
    compiled.lru.delete(cacheKey);
    compiled.lru.set(cacheKey, cached);
    compiled.lastKey = cacheKey;
    compiled.lastTrimmedQuery = trimmedQuery;
    compiled.lastLimit = limit;
    compiled.lastNow = now;
    compiled.lastResult = cached;
    return cached;
  }

  const entries = compiled.entries;
  const entryCount = entries.length;
  if (entryCount === 0) return storeLru(compiled, cacheKey, trimmedQuery, limit, now, []);

  const cleanQuery = trimmedQuery.toLowerCase();
  const tokens = cleanQuery ? cleanQuery.split(/\s+/).filter(Boolean) : [];
  let list0: Uint32Array | null = null;
  let list1: Uint32Array | null = null;

  if (tokens.length > 0) {
    const p1 = compiled.posting1;
    const p2 = compiled.posting2;
    for (let ti = 0; ti < tokens.length; ti += 1) {
      const tok = tokens[ti];
      if (tok.length === 1) {
        const list = p1.get(tok.charCodeAt(0));
        if (!list) return storeLru(compiled, cacheKey, trimmedQuery, limit, now, []);
        if (!list0 || list.length < list0.length) {
          list1 = list0;
          list0 = list;
        } else if (list !== list0 && (!list1 || list.length < list1.length)) {
          list1 = list;
        }
      } else {
        for (let j = 0; j < tok.length - 1; j += 1) {
          const list = p2.get(tok.charCodeAt(j) * 65536 + tok.charCodeAt(j + 1));
          if (!list) return storeLru(compiled, cacheKey, trimmedQuery, limit, now, []);
          if (!list0 || list.length < list0.length) {
            list1 = list0;
            list0 = list;
          } else if (list !== list0 && (!list1 || list.length < list1.length)) {
            list1 = list;
          }
        }
      }
    }
  }

  const cap = Math.min(limit, entryCount);
  const topIdx = cap <= SCRATCH_CAP ? scratchTopIdx : new Int32Array(cap);
  const topScore = cap <= SCRATCH_CAP ? scratchTopScore : new Float64Array(cap);
  let topCount = 0;

  const considerEntry = (idx: number): void => {
    const e = entries[idx];
    let matchScore = 0;
    if (tokens.length > 0) {
      const lowerUrl = e.lowerUrl;
      const lowerTitle = e.lowerTitle;
      const lowerHost = e.host;
      const bareHost = e.bareHost;
      for (let i = 0; i < tokens.length; i += 1) {
        const s = scoreToken(tokens[i], lowerUrl, lowerHost, bareHost, lowerTitle);
        if (s < 0) return;
        matchScore += s;
      }
      if (tokens.length > 1) {
        matchScore = Math.round(matchScore / tokens.length);
      }
      if ((lowerHost && lowerHost.startsWith(cleanQuery)) || (bareHost && bareHost.startsWith(cleanQuery))) {
        matchScore += 150;
      } else if (lowerTitle.startsWith(cleanQuery)) {
        matchScore += 80;
      }
    }

    if (topCount === cap && matchScore + e.staticBonus + 120 < topScore[cap - 1]) {
      return;
    }

    const ageDays = now > e.visitedAt ? (now - e.visitedAt) / DAY_MS : 0;
    const recencyScore = ageDays === 0 ? 120 : ageDays > 120 ? 0 : Math.round(120 * Math.exp(-ageDays / 14));
    const totalScore = matchScore + e.staticBonus + recencyScore;

    if (topCount < cap) {
      let pos = topCount;
      while (pos > 0) {
        const prevIdx = topIdx[pos - 1];
        const prevScore = topScore[pos - 1];
        const prevEntry = entries[prevIdx];
        if (
          totalScore > prevScore ||
          (totalScore === prevScore &&
            (e.visitedAt > prevEntry.visitedAt || (e.visitedAt === prevEntry.visitedAt && e.url < prevEntry.url)))
        ) {
          topIdx[pos] = prevIdx;
          topScore[pos] = prevScore;
          pos -= 1;
        } else {
          break;
        }
      }
      topIdx[pos] = idx;
      topScore[pos] = totalScore;
      topCount += 1;
    } else {
      const last = cap - 1;
      const worstScore = topScore[last];
      if (totalScore < worstScore) return;
      const worstEntry = entries[topIdx[last]];
      if (
        totalScore === worstScore &&
        (e.visitedAt < worstEntry.visitedAt || (e.visitedAt === worstEntry.visitedAt && e.url >= worstEntry.url))
      ) {
        return;
      }
      let pos = last;
      while (pos > 0) {
        const prevIdx = topIdx[pos - 1];
        const prevScore = topScore[pos - 1];
        const prevEntry = entries[prevIdx];
        if (
          totalScore > prevScore ||
          (totalScore === prevScore &&
            (e.visitedAt > prevEntry.visitedAt || (e.visitedAt === prevEntry.visitedAt && e.url < prevEntry.url)))
        ) {
          topIdx[pos] = prevIdx;
          topScore[pos] = prevScore;
          pos -= 1;
        } else {
          break;
        }
      }
      topIdx[pos] = idx;
      topScore[pos] = totalScore;
    }
  };

  if (list0 === null) {
    for (let idx = 0; idx < entryCount; idx += 1) considerEntry(idx);
  } else if (list1 !== null && list1.length < entryCount) {
    let i = 0;
    let j = 0;
    const len0 = list0.length;
    const len1 = list1.length;
    while (i < len0 && j < len1) {
      const a = list0[i];
      const b = list1[j];
      if (a < b) i += 1;
      else if (b < a) j += 1;
      else {
        considerEntry(a);
        i += 1;
        j += 1;
      }
    }
  } else {
    for (let i = 0; i < list0.length; i += 1) considerEntry(list0[i]);
  }

  const out: OmniboxSuggestion[] = new Array(topCount);
  for (let i = 0; i < topCount; i += 1) {
    const e = entries[topIdx[i]];
    out[i] = {
      url: e.url,
      title: e.title,
      host: e.host,
      source: e.source,
      score: topScore[i],
      visitedAt: e.visitedAt,
    };
  }
  return storeLru(compiled, cacheKey, trimmedQuery, limit, now, out);
}

export function selectHistoryQueryToken(rawQuery: string): string {
  const tokens = rawQuery.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return tokens[0] ?? "";
  let longest = tokens[0];
  for (let i = 1; i < tokens.length; i += 1) {
    if (tokens[i].length > longest.length) longest = tokens[i];
  }
  return longest;
}
