import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { basename, parse, resolve, sep } from "node:path";
import { sanitizePartitionSegment, type DownloadSummary } from "./types.js";

export const BLOCKED_EXECUTABLE_EXTENSIONS = new Set(
  "sh bash zsh bin run appimage deb rpm apk exe msi bat cmd scr ps1 vbs js mjs cjs py jar dmg pkg com pif cpl hta gadget wsf vbe jse reg".split(" "),
);
export const BLOCKED_EXECUTABLE_MIMES = new Set(
  "application/x-executable application/x-sh application/x-shellscript application/x-msdownload application/x-dosexec application/vnd.microsoft.portable-executable application/x-deb application/vnd.debian.binary-package application/x-rpm application/x-msi application/java-archive".split(" "),
);

export function sanitizeDownloadFilename(rawFilename: string): string {
  let base = basename(rawFilename.replace(/\\/g, "/").replace(/\0/g, ""))
    .replace(/[\x00-\x1f\x7f]/g, "").replace(/\.{2,}/g, ".").replace(/^\.+/, "").trim();
  if (!base || base === "." || base === "..") base = "download";
  if (base.length <= 200) return base;
  const parsed = parse(base);
  const ext = parsed.ext.slice(0, 32);
  return `${parsed.name.slice(0, Math.max(1, 200 - ext.length))}${ext}`;
}

export function isBlockedExecutable(filename: string, mimeType = ""): boolean {
  const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleanMime && BLOCKED_EXECUTABLE_MIMES.has(cleanMime)) return true;
  const segments = sanitizeDownloadFilename(filename).toLowerCase().split(".").filter(Boolean);
  for (let i = 1; i < segments.length; i += 1) {
    if (BLOCKED_EXECUTABLE_EXTENSIONS.has(segments[i])) return true;
  }
  return false;
}

export function resolveDownloadTargetPath(stateDir: string, spaceId: string, rawFilename: string): { dir: string; targetPath: string; filename: string } {
  const tasksRoot = resolve(stateDir, "downloads", "tasks");
  const spaceDir = resolve(tasksRoot, sanitizePartitionSegment(spaceId));
  if (spaceDir !== tasksRoot && !spaceDir.startsWith(`${tasksRoot}${sep}`)) throw new Error(`Invalid download space path: ${spaceId}`);
  const safeName = sanitizeDownloadFilename(rawFilename);
  const parsed = parse(safeName);
  let candidateName = safeName;
  let targetPath = resolve(spaceDir, candidateName);
  for (let counter = 1; existsSync(targetPath); counter += 1) {
    candidateName = `${parsed.name} (${counter})${parsed.ext}`;
    targetPath = resolve(spaceDir, candidateName);
  }
  if (!targetPath.startsWith(`${spaceDir}${sep}`)) throw new Error(`Resolved download path escapes space directory: ${targetPath}`);
  return { dir: spaceDir, targetPath, filename: candidateName };
}

export interface ShellDownloadOpener { openPath: (targetPath: string) => Promise<string>; showItemInFolder: (targetPath: string) => void; }

export class DownloadsManager {
  readonly stateDir: string;
  private readonly downloads = new Map<string, DownloadSummary>();
  private readonly orderedIds: string[] = [];
  private readonly attachedSessions = new WeakSet<object>();
  private readonly createdDirs = new Set<string>();
  private readonly opener?: ShellDownloadOpener;
  private readonly onChange?: () => void;
  private snapshotCache: DownloadSummary[] | null = null;

  constructor(opts: { stateDir: string; opener?: ShellDownloadOpener; onChange?: () => void }) {
    this.stateDir = resolve(opts.stateDir);
    this.opener = opts.opener;
    this.onChange = opts.onChange;
  }

  list(): DownloadSummary[] {
    if (!this.snapshotCache) {
      const out: DownloadSummary[] = [];
      for (let i = this.orderedIds.length - 1; i >= 0; i -= 1) {
        const entry = this.downloads.get(this.orderedIds[i]);
        if (entry) out.push(Object.freeze({ ...entry }));
      }
      this.snapshotCache = Object.freeze(out) as DownloadSummary[];
    }
    return this.snapshotCache;
  }

  get(id: string): DownloadSummary | undefined { const e = this.downloads.get(id); return e ? { ...e } : undefined; }

  attachToSession(sess: Electron.Session, resolveSpaceId: (webContentsId: number) => string): void {
    if (this.attachedSessions.has(sess)) return;
    this.attachedSessions.add(sess);
    sess.on("will-download", (event, item, webContents) => {
      const spaceId = resolveSpaceId(webContents?.id ?? -1);
      const rawName = item.getFilename() || "download";
      const url = item.getURL() || "";
      const id = randomUUID();
      if (isBlockedExecutable(rawName, item.getMimeType?.() ?? "")) {
        event.preventDefault();
        try { item.cancel(); } catch { /* Already cancelled. */ }
        this.record({ id, filename: sanitizeDownloadFilename(rawName), url, savePath: "", receivedBytes: 0, totalBytes: item.getTotalBytes(), state: "blocked", startedAt: Date.now() });
        return;
      }
      const { dir, targetPath, filename } = resolveDownloadTargetPath(this.stateDir, spaceId, rawName);
      try {
        if (!this.createdDirs.has(dir)) { mkdirSync(dir, { recursive: true, mode: 0o700 }); this.createdDirs.add(dir); }
        item.setSavePath(targetPath);
      } catch { item.cancel(); return; }

      this.record({ id, filename, url, savePath: targetPath, receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes(), state: "progressing", startedAt: Date.now() });
      let lastNotifyAt = 0;
      const sync = (nextState: DownloadSummary["state"], notify: boolean) => {
        const cur = this.downloads.get(id);
        if (!cur) return;
        cur.receivedBytes = item.getReceivedBytes();
        cur.totalBytes = item.getTotalBytes();
        cur.state = nextState;
        this.snapshotCache = null;
        if (notify) this.onChange?.();
      };
      item.on("updated", (_e, state) => {
        const now = Date.now();
        const notify = state === "interrupted" || now - lastNotifyAt >= 100;
        if (notify) lastNotifyAt = now;
        sync(state === "interrupted" ? "interrupted" : "progressing", notify);
      });
      item.once("done", (_e, state) => {
        if (state === "completed") void chmod(targetPath, 0o600).catch(() => {});
        sync(state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted", true);
      });
    });
  }

  private resolveOpenablePath(id: string, requireCompleted: boolean): string | null {
    const entry = this.downloads.get(id);
    if (!entry || !entry.savePath || !this.opener) return null;
    if (requireCompleted ? entry.state !== "completed" : entry.state === "blocked") return null;
    return existsSync(entry.savePath) ? entry.savePath : null;
  }

  async openDownload(id: string): Promise<boolean> {
    const target = this.resolveOpenablePath(id, true);
    return target && this.opener ? (await this.opener.openPath(target)) === "" : false;
  }

  showDownloadInFolder(id: string): boolean {
    const target = this.resolveOpenablePath(id, false);
    if (!target || !this.opener) return false;
    this.opener.showItemInFolder(target);
    return true;
  }

  private record(summary: DownloadSummary): void {
    this.downloads.set(summary.id, summary);
    this.orderedIds.push(summary.id);
    if (this.orderedIds.length > 200) { const old = this.orderedIds.shift(); if (old) this.downloads.delete(old); }
    this.snapshotCache = null;
    this.onChange?.();
  }
}
