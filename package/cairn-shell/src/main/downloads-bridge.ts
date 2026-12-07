import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { basename, join, parse, resolve, sep } from "node:path";
import { sanitizePartitionSegment, type DownloadSummary } from "./types.js";

export const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  "sh",
  "bash",
  "zsh",
  "bin",
  "run",
  "appimage",
  "deb",
  "rpm",
  "apk",
  "exe",
  "msi",
  "bat",
  "cmd",
  "scr",
  "ps1",
  "vbs",
  "js",
  "mjs",
  "cjs",
  "py",
  "jar",
  "dmg",
  "pkg",
  "com",
  "pif",
  "cpl",
  "hta",
  "gadget",
  "wsf",
  "vbe",
  "jse",
  "reg",
]);

export const BLOCKED_EXECUTABLE_MIMES = new Set([
  "application/x-executable",
  "application/x-sh",
  "application/x-shellscript",
  "application/x-msdownload",
  "application/x-dosexec",
  "application/vnd.microsoft.portable-executable",
  "application/x-deb",
  "application/vnd.debian.binary-package",
  "application/x-rpm",
  "application/x-msi",
  "application/java-archive",
]);

export function sanitizeDownloadFilename(rawFilename: string): string {
  const normalized = rawFilename.replace(/\\/g, "/").replace(/\0/g, "");
  let base = basename(normalized)
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+/, "")
    .trim();

  if (!base || base === "." || base === "..") {
    base = "download";
  }

  if (base.length > 200) {
    const parsed = parse(base);
    const ext = parsed.ext.slice(0, 32);
    const stem = parsed.name.slice(0, Math.max(1, 200 - ext.length));
    base = `${stem}${ext}`;
  }
  return base;
}

export function isBlockedExecutable(filename: string, mimeType = ""): boolean {
  const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleanMime && BLOCKED_EXECUTABLE_MIMES.has(cleanMime)) {
    return true;
  }

  const safeName = sanitizeDownloadFilename(filename);
  const segments = safeName.toLowerCase().split(".").filter(Boolean);
  if (segments.length <= 1) return false;

  // Check every extension segment after the stem so double extensions like payload.sh.txt are caught.
  for (let i = 1; i < segments.length; i += 1) {
    if (BLOCKED_EXECUTABLE_EXTENSIONS.has(segments[i])) {
      return true;
    }
  }
  return false;
}

export function resolveDownloadTargetPath(
  stateDir: string,
  spaceId: string,
  rawFilename: string,
): { dir: string; targetPath: string; filename: string } {
  const safeSpace = sanitizePartitionSegment(spaceId);
  const tasksRoot = resolve(stateDir, "downloads", "tasks");
  const spaceDir = resolve(tasksRoot, safeSpace);

  if (spaceDir !== tasksRoot && !spaceDir.startsWith(`${tasksRoot}${sep}`)) {
    throw new Error(`Invalid download space path: ${spaceId}`);
  }

  const safeName = sanitizeDownloadFilename(rawFilename);
  const parsed = parse(safeName);
  let candidateName = safeName;
  let targetPath = resolve(spaceDir, candidateName);
  let counter = 1;

  while (existsSync(targetPath)) {
    candidateName = `${parsed.name} (${counter})${parsed.ext}`;
    targetPath = resolve(spaceDir, candidateName);
    counter += 1;
  }

  if (!targetPath.startsWith(`${spaceDir}${sep}`)) {
    throw new Error(`Resolved download path escapes space directory: ${targetPath}`);
  }

  return { dir: spaceDir, targetPath, filename: candidateName };
}

export interface ShellDownloadOpener {
  openPath: (targetPath: string) => Promise<string>;
  showItemInFolder: (targetPath: string) => void;
}

export class DownloadsManager {
  readonly stateDir: string;
  private readonly downloads = new Map<string, DownloadSummary>();
  private readonly orderedIds: string[] = [];
  private readonly attachedSessions = new WeakSet<object>();
  private readonly opener?: ShellDownloadOpener;
  private readonly onChange?: () => void;

  constructor(opts: {
    stateDir: string;
    opener?: ShellDownloadOpener;
    onChange?: () => void;
  }) {
    this.stateDir = resolve(opts.stateDir);
    this.opener = opts.opener;
    this.onChange = opts.onChange;
  }

  list(): DownloadSummary[] {
    const out: DownloadSummary[] = [];
    for (let i = this.orderedIds.length - 1; i >= 0; i -= 1) {
      const entry = this.downloads.get(this.orderedIds[i]);
      if (entry) out.push({ ...entry });
    }
    return out;
  }

  get(id: string): DownloadSummary | undefined {
    const entry = this.downloads.get(id);
    return entry ? { ...entry } : undefined;
  }

  attachToSession(
    sess: Electron.Session,
    resolveSpaceId: (webContentsId: number) => string,
  ): void {
    if (this.attachedSessions.has(sess)) return;
    this.attachedSessions.add(sess);

    sess.on("will-download", (event, item, webContents) => {
      const spaceId = resolveSpaceId(webContents?.id ?? -1);
      const rawName = item.getFilename() || "download";
      const mimeType = item.getMimeType?.() ?? "";
      const url = item.getURL() || "";
      const id = randomUUID();

      if (isBlockedExecutable(rawName, mimeType)) {
        event.preventDefault();
        try {
          item.cancel();
        } catch {
          // Item may already be cancelled when default action is prevented.
        }
        const safeName = sanitizeDownloadFilename(rawName);
        this.record({
          id,
          filename: safeName,
          url,
          savePath: "",
          receivedBytes: 0,
          totalBytes: item.getTotalBytes(),
          state: "blocked",
          startedAt: Date.now(),
        });
        return;
      }

      const { dir, targetPath, filename } = resolveDownloadTargetPath(
        this.stateDir,
        spaceId,
        rawName,
      );

      try {
        // Create the destination directory synchronously before Electron opens the stream.
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        item.setSavePath(targetPath);
      } catch {
        item.cancel();
        return;
      }

      const summary: DownloadSummary = {
        id,
        filename,
        url,
        savePath: targetPath,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        state: "progressing",
        startedAt: Date.now(),
      };
      this.record(summary);

      item.on("updated", (_updateEvent, state) => {
        const current = this.downloads.get(id);
        if (!current) return;
        current.receivedBytes = item.getReceivedBytes();
        current.totalBytes = item.getTotalBytes();
        current.state = state === "interrupted" ? "interrupted" : "progressing";
        this.onChange?.();
      });

      item.once("done", (_doneEvent, state) => {
        const current = this.downloads.get(id);
        if (!current) return;
        current.receivedBytes = item.getReceivedBytes();
        current.totalBytes = item.getTotalBytes();
        if (state === "completed") {
          current.state = "completed";
          void chmod(targetPath, 0o600).catch(() => {});
        } else if (state === "cancelled") {
          current.state = "cancelled";
        } else {
          current.state = "interrupted";
        }
        this.onChange?.();
      });
    });
  }

  async openDownload(id: string): Promise<boolean> {
    const entry = this.downloads.get(id);
    if (!entry || entry.state !== "completed" || !entry.savePath || !this.opener) {
      return false;
    }
    if (!existsSync(entry.savePath)) return false;
    const err = await this.opener.openPath(entry.savePath);
    return err === "";
  }

  showDownloadInFolder(id: string): boolean {
    const entry = this.downloads.get(id);
    if (!entry || !entry.savePath || entry.state === "blocked" || !this.opener) {
      return false;
    }
    if (!existsSync(entry.savePath)) return false;
    this.opener.showItemInFolder(entry.savePath);
    return true;
  }

  private record(summary: DownloadSummary): void {
    this.downloads.set(summary.id, summary);
    this.orderedIds.push(summary.id);
    if (this.orderedIds.length > 200) {
      const oldest = this.orderedIds.shift();
      if (oldest) this.downloads.delete(oldest);
    }
    this.onChange?.();
  }
}
