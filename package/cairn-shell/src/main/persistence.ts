import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isThemeChoice, type BookmarkItem, type HistoryItem, type IsolationMode, type ThemeChoice } from "./types.js";

export const HISTORY_MAX_ENTRIES = 2000;
export const CLOSED_TAB_MAX_ENTRIES = 30;
const HISTORY_COMPACT_THRESHOLD = HISTORY_MAX_ENTRIES * 1.25;
const INTERNAL_URL_RE = /^(about:|cairn-ui:\/\/|devtools:\/\/|chrome-devtools:\/\/|data:|javascript:)/i;

export interface ClosedTabRecord { url: string; title: string; spaceId: string; isolation: IsolationMode; profileId?: string; closedAt: number; }

export const resolveStateDir = (env: NodeJS.ProcessEnv = process.env): string => {
  const explicit = env.CAIRN_STATE_DIR?.trim() || env.EGO_LINUX_STATE_DIR?.trim();
  return explicit ? resolve(explicit) : resolve(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ego-lite", "linux");
};
export const resolveShellDataDir = (stateDir: string): string => join(resolve(stateDir), "shell");
export const shouldRecordHistory = (url: string): boolean => { const t = url.trim(); return Boolean(t) && !INTERNAL_URL_RE.test(t); };

export async function atomicWriteFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const handle = await open(tempPath, "w", mode);
  try { await handle.writeFile(content, "utf8"); await handle.sync(); } finally { await handle.close(); }
  await rename(tempPath, filePath);
}

export function readStoredThemeChoice(stateDir: string): ThemeChoice {
  try {
    const parsed = JSON.parse(readFileSync(join(resolve(stateDir), "theme.json"), "utf8")) as { mode?: unknown };
    return isThemeChoice(parsed?.mode) ? parsed.mode : "system";
  } catch { return "system"; }
}

export async function writeStoredThemeChoice(stateDir: string, mode: ThemeChoice): Promise<void> {
  if (!isThemeChoice(mode)) throw new Error(`Invalid theme mode: ${String(mode)}`);
  await atomicWriteFile(join(resolve(stateDir), "theme.json"), `${JSON.stringify({ mode })}\n`, 0o600);
}

export class ShellPersistence {
  readonly stateDir: string; readonly shellDir: string; readonly bookmarksPath: string; readonly historyPath: string;
  private bookmarks: BookmarkItem[] = [];
  private bookmarkUrls = new Set<string>();
  private bookmarksSnapshot: BookmarkItem[] | null = null;
  private bookmarkDirty = false;
  private bookmarkFlush: Promise<void> | null = null;
  private history: HistoryItem[] = [];
  private historyLineCount = 0;
  private needsLeadingNewline = false;
  private dirReady = false;
  private historyQueue: Promise<void> = Promise.resolve();
  private closedTabs: ClosedTabRecord[] = [];

  constructor(stateDir: string = resolveStateDir()) {
    this.stateDir = resolve(stateDir);
    this.shellDir = resolveShellDataDir(this.stateDir);
    this.bookmarksPath = join(this.shellDir, "bookmarks.json");
    this.historyPath = join(this.shellDir, "history.jsonl");
    this.loadSync();
  }

  private loadSync(): void {
    try {
      const parsed = existsSync(this.bookmarksPath) ? JSON.parse(readFileSync(this.bookmarksPath, "utf8")) : null;
      if (Array.isArray(parsed)) {
        this.bookmarks = parsed.filter((x): x is BookmarkItem => Boolean(x) && typeof x.url === "string" && typeof x.title === "string" && typeof x.createdAt === "number");
        for (const b of this.bookmarks) this.bookmarkUrls.add(b.url);
      }
    } catch { this.bookmarks = []; }
    try {
      if (!existsSync(this.historyPath)) return;
      const raw = readFileSync(this.historyPath, "utf8");
      this.needsLeadingNewline = raw.length > 0 && !raw.endsWith("\n");
      const items: HistoryItem[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.historyLineCount += 1;
        try {
          const e = JSON.parse(trimmed) as Partial<HistoryItem>;
          if (typeof e.url === "string" && typeof e.title === "string" && typeof e.visitedAt === "number" && shouldRecordHistory(e.url)) {
            const prev = items[items.length - 1];
            if (prev && prev.url === e.url && prev.visitedAt === e.visitedAt) prev.title = e.title;
            else items.push({ url: e.url, title: e.title, visitedAt: e.visitedAt });
          }
        } catch { /* Skip malformed/truncated JSONL line. */ }
      }
      this.history = items.slice(-HISTORY_MAX_ENTRIES);
    } catch { this.history = []; }
  }

  private enqueueHistory(task: () => Promise<void>): Promise<void> {
    const next = this.historyQueue.then(task, task);
    this.historyQueue = next.catch(() => {});
    return next;
  }

  private persistBookmarks(): Promise<void> {
    this.bookmarkDirty = true;
    if (!this.bookmarkFlush) {
      this.bookmarkFlush = (async () => {
        await Promise.resolve();
        while (this.bookmarkDirty) {
          this.bookmarkDirty = false;
          await atomicWriteFile(this.bookmarksPath, `${JSON.stringify(this.getBookmarks(), null, 2)}\n`, 0o600);
        }
      })().finally(() => { this.bookmarkFlush = null; });
    }
    return this.bookmarkFlush;
  }

  async flush(): Promise<void> { await Promise.all([this.bookmarkFlush ?? Promise.resolve(), this.historyQueue]); }

  getBookmarks(): BookmarkItem[] {
    return (this.bookmarksSnapshot ??= Object.freeze(this.bookmarks.map((x) => Object.freeze({ ...x }))) as BookmarkItem[]);
  }
  isBookmarked(url: string): boolean { const t = url.trim(); return Boolean(t) && this.bookmarkUrls.has(t); }

  async toggleBookmark(url: string, title: string): Promise<{ bookmarked: boolean; bookmarks: BookmarkItem[] }> {
    const cleanUrl = url.trim();
    if (!cleanUrl || !shouldRecordHistory(cleanUrl)) return { bookmarked: false, bookmarks: this.getBookmarks() };
    const bookmarked = !this.bookmarkUrls.has(cleanUrl);
    if (bookmarked) {
      this.bookmarkUrls.add(cleanUrl);
      this.bookmarks.unshift({ url: cleanUrl, title: title.trim() || cleanUrl, createdAt: Date.now() });
    } else {
      this.bookmarkUrls.delete(cleanUrl);
      this.bookmarks = this.bookmarks.filter((item) => item.url !== cleanUrl);
    }
    this.bookmarksSnapshot = null;
    const bookmarks = this.getBookmarks();
    await this.persistBookmarks();
    return { bookmarked, bookmarks };
  }

  async removeBookmark(url: string): Promise<BookmarkItem[]> {
    const cleanUrl = url.trim();
    if (!this.bookmarkUrls.delete(cleanUrl)) return this.getBookmarks();
    this.bookmarks = this.bookmarks.filter((item) => item.url !== cleanUrl);
    this.bookmarksSnapshot = null;
    const bookmarks = this.getBookmarks();
    await this.persistBookmarks();
    return bookmarks;
  }

  async appendHistory(url: string, title: string): Promise<boolean> {
    const cleanUrl = url.trim();
    if (!shouldRecordHistory(cleanUrl)) return false;
    const cleanTitle = title.trim() || cleanUrl;
    const now = Date.now();
    const last = this.history[this.history.length - 1];
    let entry: HistoryItem;
    if (last && last.url === cleanUrl && now - last.visitedAt < 2000) {
      if (last.title === cleanTitle) return false;
      last.title = cleanTitle; entry = { ...last };
    } else {
      entry = { url: cleanUrl, title: cleanTitle, visitedAt: now };
      this.history.push(entry);
      if (this.history.length > HISTORY_MAX_ENTRIES) this.history = this.history.slice(-HISTORY_MAX_ENTRIES);
    }
    this.historyLineCount += 1;
    if (this.historyLineCount > HISTORY_COMPACT_THRESHOLD) {
      const snapshot = this.history.slice(-HISTORY_MAX_ENTRIES);
      this.historyLineCount = snapshot.length; this.needsLeadingNewline = false;
      const content = snapshot.length > 0 ? `${snapshot.map((x) => JSON.stringify(x)).join("\n")}\n` : "";
      await this.enqueueHistory(() => atomicWriteFile(this.historyPath, content, 0o600));
      return true;
    }
    const line = `${this.needsLeadingNewline ? "\n" : ""}${JSON.stringify(entry)}\n`;
    this.needsLeadingNewline = false;
    await this.enqueueHistory(async () => {
      if (!this.dirReady) { await mkdir(this.shellDir, { recursive: true, mode: 0o700 }); this.dirReady = true; }
      await appendFile(this.historyPath, line, { mode: 0o600 });
    });
    return true;
  }

  getHistory(query?: string, limit = 200): HistoryItem[] {
    const q = query?.trim().toLowerCase() ?? "";
    const results: HistoryItem[] = [];
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const item = this.history[i];
      if (q && !item.url.toLowerCase().includes(q) && !item.title.toLowerCase().includes(q)) continue;
      results.push({ ...item });
      if (results.length >= limit) break;
    }
    return results;
  }

  async clearHistory(): Promise<void> {
    this.history = []; this.historyLineCount = 0; this.needsLeadingNewline = false;
    await this.enqueueHistory(() => atomicWriteFile(this.historyPath, "", 0o600));
  }
  pushClosedTab(entry: ClosedTabRecord): void {
    if (!shouldRecordHistory(entry.url)) return;
    this.closedTabs.push({ ...entry });
    if (this.closedTabs.length > CLOSED_TAB_MAX_ENTRIES) this.closedTabs.shift();
  }
  popClosedTab(): ClosedTabRecord | undefined { return this.closedTabs.pop(); }
  canReopenClosedTab(): boolean { return this.closedTabs.length > 0; }
}
