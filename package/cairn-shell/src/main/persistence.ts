import { existsSync, readFileSync } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  isThemeChoice,
  type BookmarkItem,
  type HistoryItem,
  type IsolationMode,
  type ThemeChoice,
} from "./types.js";

export const HISTORY_MAX_ENTRIES = 2000;
export const CLOSED_TAB_MAX_ENTRIES = 30;

export interface ClosedTabRecord {
  url: string;
  title: string;
  spaceId: string;
  isolation: IsolationMode;
  profileId?: string;
  closedAt: number;
}

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CAIRN_STATE_DIR?.trim() || env.EGO_LINUX_STATE_DIR?.trim();
  if (explicit) return resolve(explicit);
  return resolve(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ego-lite", "linux");
}

export function resolveShellDataDir(stateDir: string): string {
  return join(resolve(stateDir), "shell");
}

export function shouldRecordHistory(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === "about:blank" ||
    lower.startsWith("about:") ||
    lower.startsWith("cairn-ui://") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("chrome-devtools://") ||
    lower.startsWith("data:") ||
    lower.startsWith("javascript:")
  ) {
    return false;
  }
  return true;
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  const handle = await open(tempPath, "w", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, filePath);
}

export function readStoredThemeChoice(stateDir: string): ThemeChoice {
  const themePath = join(resolve(stateDir), "theme.json");
  try {
    const parsed = JSON.parse(readFileSync(themePath, "utf8")) as { mode?: unknown };
    return isThemeChoice(parsed?.mode) ? parsed.mode : "system";
  } catch {
    return "system";
  }
}

export async function writeStoredThemeChoice(stateDir: string, mode: ThemeChoice): Promise<void> {
  if (!isThemeChoice(mode)) {
    throw new Error(`Invalid theme mode: ${String(mode)}`);
  }
  const themePath = join(resolve(stateDir), "theme.json");
  await atomicWriteFile(themePath, `${JSON.stringify({ mode })}\n`, 0o600);
}

export class ShellPersistence {
  readonly stateDir: string;
  readonly shellDir: string;
  readonly bookmarksPath: string;
  readonly historyPath: string;

  private bookmarks: BookmarkItem[] = [];
  private history: HistoryItem[] = [];
  private closedTabs: ClosedTabRecord[] = [];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(stateDir: string = resolveStateDir()) {
    this.stateDir = resolve(stateDir);
    this.shellDir = resolveShellDataDir(this.stateDir);
    this.bookmarksPath = join(this.shellDir, "bookmarks.json");
    this.historyPath = join(this.shellDir, "history.jsonl");
    this.loadSync();
  }

  private loadSync(): void {
    if (existsSync(this.bookmarksPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.bookmarksPath, "utf8"));
        if (Array.isArray(parsed)) {
          this.bookmarks = parsed.filter(
            (item): item is BookmarkItem =>
              Boolean(item) &&
              typeof item.url === "string" &&
              typeof item.title === "string" &&
              typeof item.createdAt === "number",
          );
        }
      } catch {
        this.bookmarks = [];
      }
    }

    if (existsSync(this.historyPath)) {
      try {
        const raw = readFileSync(this.historyPath, "utf8");
        const items: HistoryItem[] = [];
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const entry = JSON.parse(trimmed) as Partial<HistoryItem>;
            if (
              typeof entry.url === "string" &&
              typeof entry.title === "string" &&
              typeof entry.visitedAt === "number" &&
              shouldRecordHistory(entry.url)
            ) {
              items.push({
                url: entry.url,
                title: entry.title,
                visitedAt: entry.visitedAt,
              });
            }
          } catch {
            // Skip malformed JSONL lines without discarding valid history.
          }
        }
        this.history = items.slice(-HISTORY_MAX_ENTRIES);
      } catch {
        this.history = [];
      }
    }
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  getBookmarks(): BookmarkItem[] {
    return this.bookmarks.map((item) => ({ ...item }));
  }

  isBookmarked(url: string): boolean {
    const trimmed = url.trim();
    if (!trimmed) return false;
    return this.bookmarks.some((item) => item.url === trimmed);
  }

  async toggleBookmark(
    url: string,
    title: string,
  ): Promise<{ bookmarked: boolean; bookmarks: BookmarkItem[] }> {
    const cleanUrl = url.trim();
    if (!cleanUrl || !shouldRecordHistory(cleanUrl)) {
      return { bookmarked: false, bookmarks: this.getBookmarks() };
    }
    const existingIdx = this.bookmarks.findIndex((item) => item.url === cleanUrl);
    let bookmarked = false;
    if (existingIdx >= 0) {
      this.bookmarks.splice(existingIdx, 1);
      bookmarked = false;
    } else {
      this.bookmarks.unshift({
        url: cleanUrl,
        title: title.trim() || cleanUrl,
        createdAt: Date.now(),
      });
      bookmarked = true;
    }
    const snapshot = this.getBookmarks();
    await this.enqueueWrite(() =>
      atomicWriteFile(this.bookmarksPath, `${JSON.stringify(snapshot, null, 2)}\n`, 0o600),
    );
    return { bookmarked, bookmarks: snapshot };
  }

  async removeBookmark(url: string): Promise<BookmarkItem[]> {
    const cleanUrl = url.trim();
    this.bookmarks = this.bookmarks.filter((item) => item.url !== cleanUrl);
    const snapshot = this.getBookmarks();
    await this.enqueueWrite(() =>
      atomicWriteFile(this.bookmarksPath, `${JSON.stringify(snapshot, null, 2)}\n`, 0o600),
    );
    return snapshot;
  }

  async appendHistory(url: string, title: string): Promise<boolean> {
    const cleanUrl = url.trim();
    if (!shouldRecordHistory(cleanUrl)) return false;

    const cleanTitle = title.trim() || cleanUrl;
    const now = Date.now();
    const last = this.history[this.history.length - 1];
    if (last && last.url === cleanUrl && now - last.visitedAt < 2000) {
      if (cleanTitle && last.title !== cleanTitle) {
        last.title = cleanTitle;
      } else {
        return false;
      }
    } else {
      this.history.push({
        url: cleanUrl,
        title: cleanTitle,
        visitedAt: now,
      });
    }

    if (this.history.length > HISTORY_MAX_ENTRIES) {
      this.history = this.history.slice(-HISTORY_MAX_ENTRIES);
    }

    const lines = `${this.history.map((item) => JSON.stringify(item)).join("\n")}\n`;
    await this.enqueueWrite(() => atomicWriteFile(this.historyPath, lines, 0o600));
    return true;
  }

  getHistory(query?: string, limit = 200): HistoryItem[] {
    const q = query?.trim().toLowerCase() ?? "";
    const results: HistoryItem[] = [];
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const item = this.history[i];
      if (q && !item.url.toLowerCase().includes(q) && !item.title.toLowerCase().includes(q)) {
        continue;
      }
      results.push({ ...item });
      if (results.length >= limit) break;
    }
    return results;
  }

  async clearHistory(): Promise<void> {
    this.history = [];
    await this.enqueueWrite(() => atomicWriteFile(this.historyPath, "", 0o600));
  }

  pushClosedTab(entry: ClosedTabRecord): void {
    if (!shouldRecordHistory(entry.url)) return;
    this.closedTabs.push({ ...entry });
    if (this.closedTabs.length > CLOSED_TAB_MAX_ENTRIES) {
      this.closedTabs.shift();
    }
  }

  popClosedTab(): ClosedTabRecord | undefined {
    return this.closedTabs.pop();
  }

  canReopenClosedTab(): boolean {
    return this.closedTabs.length > 0;
  }
}
