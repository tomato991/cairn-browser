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

export function rankOmniboxSuggestions(
  query: string,
  bookmarks: readonly BookmarkItem[],
  history: readonly HistoryItem[],
  opts?: OmniboxRankOptions,
): OmniboxSuggestion[] {
  const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
  if (limit === 0) return [];
  const now = opts?.now ?? Date.now();
  const cleanQuery = query.trim().toLowerCase();
  const tokens = cleanQuery ? cleanQuery.split(/\s+/).filter(Boolean) : [];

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

  const top: OmniboxSuggestion[] = [];

  for (const c of byKey.values()) {
    let matchScore = 0;
    if (tokens.length > 0) {
      const lowerUrl = c.lowerUrl;
      const lowerTitle = c.lowerTitle;
      const lowerHost = c.host;
      const bareHost = lowerHost.startsWith("www.") ? lowerHost.slice(4) : lowerHost;

      let matchedAll = true;
      for (let i = 0; i < tokens.length; i += 1) {
        const s = scoreToken(tokens[i], lowerUrl, lowerHost, bareHost, lowerTitle);
        if (s < 0) {
          matchedAll = false;
          break;
        }
        matchScore += s;
      }
      if (!matchedAll) continue;

      if (tokens.length > 1) {
        matchScore = Math.round(matchScore / tokens.length);
      }
      if ((lowerHost && lowerHost.startsWith(cleanQuery)) || (bareHost && bareHost.startsWith(cleanQuery))) {
        matchScore += 150;
      } else if (lowerTitle.startsWith(cleanQuery)) {
        matchScore += 80;
      }
    }

    const bookmarkBonus = c.isBookmark ? 180 : 0;
    const ageDays = now > c.visitedAt ? (now - c.visitedAt) / DAY_MS : 0;
    const recencyScore = ageDays === 0 ? 120 : ageDays > 120 ? 0 : Math.round(120 * Math.exp(-ageDays / 14));
    const freqScore = c.visits === 0 ? 0 : c.visits === 1 ? 20 : Math.min(80, Math.round(Math.log2(1 + c.visits) * 20));

    const item: OmniboxSuggestion = {
      url: c.url,
      title: c.title || c.host || c.url,
      host: c.host,
      source: c.isBookmark && c.hasHistory ? "both" : c.isBookmark ? "bookmark" : "history",
      score: matchScore + bookmarkBonus + recencyScore + freqScore,
      visitedAt: c.visitedAt,
    };

    if (top.length < limit) {
      top.push(item);
      if (top.length === limit) top.sort(compareSuggestions);
    } else if (compareSuggestions(item, top[limit - 1]) < 0) {
      let pos = limit - 1;
      while (pos > 0 && compareSuggestions(item, top[pos - 1]) < 0) {
        top[pos] = top[pos - 1];
        pos -= 1;
      }
      top[pos] = item;
    }
  }

  if (top.length < limit) top.sort(compareSuggestions);
  return top;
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
