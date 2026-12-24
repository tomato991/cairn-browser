// Safe browser bookmarks importer (dry-run by default; never touches Cookies/Login Data).

import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { hostDirectory } from "./linux/client.js";

export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
export const MAX_STORE_BYTES = 16 * 1024 * 1024;
export const MAX_IMPORT_ENTRIES = 5_000;
export const MAX_FOLDER_DEPTH = 16;

export type ImportedBookmark = {
  title: string;
  url: string;
  createdAt: number;
  folder?: string[];
};

export type BookmarkImportFormat = "chromium-json" | "netscape-html";

export type BookmarkImportResult =
  | {
      ok: true;
      mode: "dry-run" | "apply";
      format: BookmarkImportFormat;
      sourceDigest: string;
      targetPath: string;
      accepted: number;
      duplicates: number;
      rejected: number;
      rejectReasons: Record<string, number>;
      bytesWritten: number;
    }
  | {
      ok: false;
      code: string;
      detail?: string;
    };

const FORBIDDEN_BASENAME_RE =
  /^(cookies|login data|local state|web data|history|preferences|secure preferences|network persistent state|trust tokens|visited links)(\.|$|-journal|-wal|-shm)/i;

const CREDENTIAL_PARAM_RE =
  /^(token|access_token|id_token|refresh_token|session|sessionid|sid|auth|api_?key|key|secret|password|passwd|pwd|code|cookie|sig|signature|jwt|bearer)$/i;

const HTML_ENTITY_MAP: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
};

function decodeHtmlEntities(raw: string): string {
  return raw.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|amp|lt|gt|quot|#39|#x27);/g,
    (match, hex, dec) => {
      if (hex !== undefined || dec !== undefined) {
        const cp = Number.parseInt(hex ?? dec, hex !== undefined ? 16 : 10);
        if (
          !Number.isSafeInteger(cp) ||
          cp <= 0 ||
          cp > 0x10ffff ||
          (cp >= 0xd800 && cp <= 0xdfff)
        ) {
          return "";
        }
        return String.fromCodePoint(cp);
      }
      return HTML_ENTITY_MAP[match] ?? match;
    },
  );
}

function decodeHtmlText(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function safeDecodeParamKey(raw: string): string | null {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " ")).trim();
  } catch {
    return null;
  }
}

function containsCredentialKey(segment: string): "ok" | "cred" | "malformed" {
  const cleaned = segment.replace(/^[?#]/, "");
  if (!cleaned) return "ok";
  for (const part of cleaned.split(/[&;?]/)) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const decoded = safeDecodeParamKey(rawKey);
    if (decoded === null) return "malformed";
    if (CREDENTIAL_PARAM_RE.test(decoded)) return "cred";
    // Catch single-pass double-encoded keys like %2574oken.
    const twice = safeDecodeParamKey(decoded);
    if (
      twice !== null &&
      twice !== decoded &&
      CREDENTIAL_PARAM_RE.test(twice)
    ) {
      return "cred";
    }
  }
  return "ok";
}

function validateBookmarkUrl(
  rawUrl: unknown,
  allowQuery: boolean,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof rawUrl !== "string")
    return { ok: false, reason: "non_string_url" };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, reason: "invalid_url_length" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "malformed_url" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "disallowed_scheme" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "userinfo_forbidden" };
  }
  if (parsed.search || parsed.hash) {
    const queryCheck = containsCredentialKey(parsed.search);
    if (queryCheck === "cred") {
      return { ok: false, reason: "credential_query_param" };
    }
    if (queryCheck === "malformed") {
      return { ok: false, reason: "malformed_query_encoding" };
    }
    const hashCheck = containsCredentialKey(parsed.hash);
    if (hashCheck === "cred") {
      return { ok: false, reason: "credential_fragment_param" };
    }
    if (hashCheck === "malformed") {
      return { ok: false, reason: "malformed_fragment_encoding" };
    }
    for (const [k] of parsed.searchParams) {
      if (CREDENTIAL_PARAM_RE.test(k)) {
        return { ok: false, reason: "credential_query_param" };
      }
    }
    if (!allowQuery) {
      return { ok: false, reason: "query_or_fragment_blocked" };
    }
  }
  return { ok: true, url: parsed.toString() };
}

function parseChromiumBookmarks(
  text: string,
  allowQuery: boolean,
):
  | {
      ok: true;
      bookmarks: ImportedBookmark[];
      rejected: number;
      rejectReasons: Record<string, number>;
    }
  | { ok: false; code: string } {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { ok: false, code: "IMPORT_INVALID_JSON" };
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return { ok: false, code: "IMPORT_INVALID_BOOKMARKS_ROOT" };
  }
  const rootsObj = (root as Record<string, unknown>).roots;
  if (!rootsObj || typeof rootsObj !== "object" || Array.isArray(rootsObj)) {
    return { ok: false, code: "IMPORT_MISSING_CHROMIUM_ROOTS" };
  }

  const bookmarks: ImportedBookmark[] = [];
  const rejectReasons: Record<string, number> = {};
  let rejected = 0;

  const visit = (node: unknown, folder: string[], depth: number): void => {
    if (depth > MAX_FOLDER_DEPTH) {
      rejected += 1;
      recordReject(rejectReasons, "max_depth_exceeded");
      return;
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    const type = obj.type;
    if (type === "url") {
      if (bookmarks.length >= MAX_IMPORT_ENTRIES) {
        rejected += 1;
        recordReject(rejectReasons, "max_entries_exceeded");
        return;
      }
      const checked = validateBookmarkUrl(obj.url, allowQuery);
      if (!checked.ok) {
        rejected += 1;
        recordReject(
          rejectReasons,
          (checked as { ok: false; reason: string }).reason,
        );
        return;
      }
      const title =
        typeof obj.name === "string"
          ? obj.name.replace(/\s+/g, " ").trim().slice(0, 240)
          : "";
      bookmarks.push({
        title,
        url: checked.url,
        createdAt: 0,
        folder: [...folder],
      });
      return;
    }
    if (type === "folder" && Array.isArray(obj.children)) {
      const folderName =
        typeof obj.name === "string"
          ? obj.name.replace(/\s+/g, " ").trim().slice(0, 80)
          : "";
      const nextFolder = folderName ? [...folder, folderName] : [...folder];
      for (const child of obj.children) {
        visit(child, nextFolder, depth + 1);
      }
    }
  };

  for (const key of Object.keys(rootsObj as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    visit((rootsObj as Record<string, unknown>)[key], [], 0);
  }
  return { ok: true, bookmarks, rejected, rejectReasons };
}

function parseNetscapeBookmarks(
  text: string,
  allowQuery: boolean,
):
  | {
      ok: true;
      bookmarks: ImportedBookmark[];
      rejected: number;
      rejectReasons: Record<string, number>;
    }
  | { ok: false; code: string } {
  if (!/<!doctype\s+netscape-bookmark-file-1\b|<dl\b/i.test(text)) {
    return { ok: false, code: "IMPORT_INVALID_NETSCAPE_HTML" };
  }
  const bookmarks: ImportedBookmark[] = [];
  const rejectReasons: Record<string, number> = {};
  let rejected = 0;
  const folderStack: string[] = [];

  const tokenRe =
    /<h3[^>]*>([\s\S]*?)<\/h3>|<\/dl>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match[1] !== undefined) {
      const name = decodeHtmlText(match[1]).slice(0, 80);
      if (folderStack.length < MAX_FOLDER_DEPTH) {
        folderStack.push(name);
      } else {
        rejected += 1;
        recordReject(rejectReasons, "max_depth_exceeded");
      }
      continue;
    }
    if (match[0].toLowerCase().startsWith("</dl")) {
      if (folderStack.length > 0) folderStack.pop();
      continue;
    }
    const attrs = match[2] ?? "";
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
      attrs,
    );
    const rawHref = hrefMatch
      ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "")
      : "";
    const unescapedHref = decodeHtmlEntities(rawHref);
    if (bookmarks.length >= MAX_IMPORT_ENTRIES) {
      rejected += 1;
      recordReject(rejectReasons, "max_entries_exceeded");
      continue;
    }
    const checked = validateBookmarkUrl(unescapedHref, allowQuery);
    if (!checked.ok) {
      rejected += 1;
      recordReject(
        rejectReasons,
        (checked as { ok: false; reason: string }).reason,
      );
      continue;
    }
    bookmarks.push({
      title: decodeHtmlText(match[3] ?? ""),
      url: checked.url,
      createdAt: 0,
      folder: [...folderStack],
    });
  }
  return { ok: true, bookmarks, rejected, rejectReasons };
}

async function readRegularFileSafely(
  filePath: string,
  maxBytes: number = MAX_IMPORT_BYTES,
  allowSensitiveName = false,
): Promise<{ ok: true; data: Buffer } | { ok: false; code: string }> {
  const base = basename(filePath);
  if (!allowSensitiveName && FORBIDDEN_BASENAME_RE.test(base)) {
    return { ok: false, code: "IMPORT_FORBIDDEN_SENSITIVE_FILE" };
  }
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let handle: FileHandle | null = null;
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink()) {
      return { ok: false, code: "IMPORT_SYMLINK_FORBIDDEN" };
    }
    if (!lst.isFile()) {
      return { ok: false, code: "IMPORT_NOT_REGULAR_FILE" };
    }
    handle = await open(filePath, flags);
    const st = await handle.stat();
    if (!st.isFile()) {
      return { ok: false, code: "IMPORT_NOT_REGULAR_FILE" };
    }
    if (st.dev !== lst.dev || st.ino !== lst.ino) {
      return { ok: false, code: "IMPORT_FILE_CHANGED_DURING_OPEN" };
    }
    if (st.size > maxBytes) {
      return { ok: false, code: "IMPORT_FILE_TOO_LARGE" };
    }
    const buf = Buffer.alloc(Math.min(st.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(
        buf,
        offset,
        buf.length - offset,
        null,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maxBytes) {
        return { ok: false, code: "IMPORT_FILE_TOO_LARGE" };
      }
    }
    return { ok: true, data: buf.subarray(0, offset) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      return { ok: false, code: "IMPORT_SYMLINK_FORBIDDEN" };
    }
    if (code === "ENOENT") {
      return { ok: false, code: "IMPORT_FILE_NOT_FOUND" };
    }
    return { ok: false, code: "IMPORT_READ_FAILED" };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function readExistingBookmarks(
  targetPath: string,
): Promise<
  { ok: true; bookmarks: ImportedBookmark[] } | { ok: false; code: string }
> {
  const res = await readRegularFileSafely(targetPath, MAX_STORE_BYTES, true);
  if (!res.ok) {
    const code = (res as { ok: false; code: string }).code;
    if (code === "IMPORT_FILE_NOT_FOUND") {
      return { ok: true, bookmarks: [] };
    }
    if (code === "IMPORT_FILE_TOO_LARGE") {
      return { ok: false, code: "IMPORT_STORE_TOO_LARGE" };
    }
    if (code === "IMPORT_SYMLINK_FORBIDDEN") {
      return { ok: false, code: "IMPORT_STORE_SYMLINK_FORBIDDEN" };
    }
    return { ok: false, code: "IMPORT_STORE_READ_FAILED" };
  }
  try {
    const parsed = JSON.parse(res.data.toString("utf8"));
    if (!Array.isArray(parsed)) {
      return { ok: false, code: "IMPORT_STORE_CORRUPT" };
    }
    const bookmarks: ImportedBookmark[] = [];
    for (const item of parsed) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof (item as Record<string, unknown>).url !== "string" ||
        typeof (item as Record<string, unknown>).title !== "string" ||
        typeof (item as Record<string, unknown>).createdAt !== "number"
      ) {
        return { ok: false, code: "IMPORT_STORE_CORRUPT" };
      }
      const entry = item as ImportedBookmark;
      bookmarks.push({
        url: entry.url,
        title: entry.title,
        createdAt: entry.createdAt,
        ...(Array.isArray(entry.folder)
          ? { folder: entry.folder.map((f) => String(f)) }
          : {}),
      });
    }
    return { ok: true, bookmarks };
  } catch {
    return { ok: false, code: "IMPORT_STORE_CORRUPT" };
  }
}

async function writeAtomicPrivateJson(
  targetPath: string,
  payload: string,
): Promise<number> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.bookmarks.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  let handle: FileHandle | null = null;
  try {
    handle = await open(tmpPath, flags, 0o600);
    const bytes = Buffer.from(payload, "utf8");
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmpPath, targetPath);
    await fsyncParentDir(dir);
    return bytes.byteLength;
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function fsyncParentDir(dir: string): Promise<void> {
  let dirHandle: FileHandle | null = null;
  try {
    dirHandle = await open(dir, fsConstants.O_RDONLY);
    await dirHandle.sync();
  } catch {
    // Best effort on filesystems that disallow directory fsync.
  } finally {
    if (dirHandle) await dirHandle.close().catch(() => {});
  }
}

function recordReject(reasons: Record<string, number>, code: string): void {
  reasons[code] = (reasons[code] ?? 0) + 1;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function defaultImportedBookmarksPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  // Match launcher.ts (CAIRN_STATE_DIR = hostDirectory(env, platform)) and
  // cairn-shell's ShellPersistence layout (<stateDir>/shell/bookmarks.json).
  const explicit = env.CAIRN_STATE_DIR?.trim();
  const stateDir = explicit
    ? resolve(explicit)
    : resolve(hostDirectory(env, platform));
  return join(stateDir, "shell", "bookmarks.json");
}

async function normalizeSockCandidate(path: string): Promise<string> {
  const abs = resolve(path);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

async function collectShellSocketCandidates(
  stateDir: string,
  targetPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const raw: string[] = [
    join(stateDir, "shell-ctl.sock"),
    join(stateDir, "host.sock"),
  ];
  const targetDir = dirname(targetPath);
  const targetBaseDir =
    basename(targetDir) === "shell" && basename(targetPath) === "bookmarks.json"
      ? dirname(targetDir)
      : targetDir;
  raw.push(join(targetBaseDir, "shell-ctl.sock"));
  raw.push(join(targetBaseDir, "host.sock"));
  const explicitSock = env.CAIRN_SHELL_SOCK?.trim();
  if (explicitSock) raw.push(explicitSock);

  // Deduplicate by canonical path while keeping the shorter caller path to dial
  // so symlinks (e.g., /var -> /private/var) do not inflate sun_path.
  const byCanonical = new Map<string, string>();
  for (const candidate of raw) {
    const abs = resolve(candidate);
    const canonical = await normalizeSockCandidate(abs);
    const existing = byCanonical.get(canonical);
    if (!existing || abs.length < existing.length) {
      byCanonical.set(canonical, abs);
    }
  }
  return [...byCanonical.values()];
}

async function probeSingleSocket(
  sockPath: string,
  timeoutMs: number = 300,
): Promise<"active" | "inactive" | "unknown"> {
  // Check existence before dialing so absent sockets under long state dirs
  // (> sun_path limit) do not fail with ENAMETOOLONG / EINVAL as unknown.
  try {
    const st = await stat(sockPath);
    if (!st.isSocket()) return "unknown";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "inactive";
    return "unknown";
  }
  return new Promise((done) => {
    let settled = false;
    const finish = (state: "active" | "inactive" | "unknown") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done(state);
    };
    const socket = createConnection(sockPath);
    const timer = setTimeout(() => finish("unknown"), timeoutMs);
    socket.once("connect", () => finish("active"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err?.code === "ENOENT" || err?.code === "ECONNREFUSED") {
        finish("inactive");
        return;
      }
      finish("unknown");
    });
  });
}

async function checkActiveShellSockets(
  stateDir: string,
  targetPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; code: string }> {
  const sockets = await collectShellSocketCandidates(stateDir, targetPath, env);
  for (const sockPath of sockets) {
    const state = await probeSingleSocket(sockPath);
    if (state === "active") {
      return { ok: false, code: "IMPORT_SHELL_RUNNING" };
    }
    if (state === "unknown") {
      return { ok: false, code: "IMPORT_SHELL_STATE_UNKNOWN" };
    }
  }
  return { ok: true };
}

/**
 * Import bookmarks safely (dry-run by default).
 * Residual risk: a standalone shell started without CAIRN_SHELL_SOCK or a
 * host socket cannot be detected; stop any standalone shell before --apply.
 */
export async function importBookmarksFile(options: {
  bookmarksFile: string;
  format?: BookmarkImportFormat;
  apply?: boolean;
  expectDigest?: string;
  allowQuery?: boolean;
  allowRunning?: boolean;
  targetPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<BookmarkImportResult> {
  if (!options.bookmarksFile || typeof options.bookmarksFile !== "string") {
    return { ok: false, code: "IMPORT_MISSING_PATH" };
  }
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const sourcePath = resolve(options.bookmarksFile);
  const readRes = await readRegularFileSafely(sourcePath);
  if (!readRes.ok) {
    return { ok: false, code: (readRes as { ok: false; code: string }).code };
  }

  const allowQuery = options.allowQuery === true;
  const rawSha256 = sha256Hex(readRes.data);
  const text = readRes.data.toString("utf8");
  const detectedFormat: BookmarkImportFormat =
    options.format ??
    (text.trimStart().startsWith("{") ? "chromium-json" : "netscape-html");

  const parsed =
    detectedFormat === "chromium-json"
      ? parseChromiumBookmarks(text, allowQuery)
      : parseNetscapeBookmarks(text, allowQuery);
  if (!parsed.ok) {
    return { ok: false, code: (parsed as { ok: false; code: string }).code };
  }

  // Bind digest to the normalized filtered import plan plus effective options.
  const sourceDigest = sha256Hex(
    JSON.stringify({
      schemaVersion: 1,
      format: detectedFormat,
      allowQuery,
      rawSha256,
      bookmarks: parsed.bookmarks,
    }),
  );

  const managedTargetPath = defaultImportedBookmarksPath(env, platform);
  const targetPath = options.targetPath
    ? resolve(options.targetPath)
    : managedTargetPath;
  const stateDir = dirname(dirname(managedTargetPath));
  const isManagedTarget = targetPath === managedTargetPath;
  const enforceRunningGuard =
    options.apply === true &&
    (isManagedTarget || options.allowRunning !== true);

  if (enforceRunningGuard) {
    const preGuard = await checkActiveShellSockets(stateDir, targetPath, env);
    if (!preGuard.ok) {
      return {
        ok: false,
        code: (preGuard as { ok: false; code: string }).code,
      };
    }
  }

  const existingRes = await readExistingBookmarks(targetPath);
  if (!existingRes.ok) {
    return {
      ok: false,
      code: (existingRes as { ok: false; code: string }).code,
    };
  }
  const existing = existingRes.bookmarks;
  const seenUrls = new Set(existing.map((b) => b.url));
  const now = Date.now();
  const toAdd: ImportedBookmark[] = [];
  let duplicates = 0;
  for (const bm of parsed.bookmarks) {
    if (seenUrls.has(bm.url)) {
      duplicates += 1;
      continue;
    }
    seenUrls.add(bm.url);
    toAdd.push({ ...bm, createdAt: now });
  }

  if (options.apply !== true) {
    return {
      ok: true,
      mode: "dry-run",
      format: detectedFormat,
      sourceDigest,
      targetPath,
      accepted: toAdd.length,
      duplicates,
      rejected: parsed.rejected,
      rejectReasons: parsed.rejectReasons,
      bytesWritten: 0,
    };
  }

  if (
    !options.expectDigest ||
    options.expectDigest.toLowerCase() !== sourceDigest
  ) {
    return { ok: false, code: "IMPORT_DIGEST_MISMATCH" };
  }

  // Persist bare BookmarkItem[] array expected by cairn-shell ShellPersistence.
  const merged = [...existing, ...toAdd];
  const payload = JSON.stringify(merged, null, 2);
  if (Buffer.byteLength(payload, "utf8") > MAX_STORE_BYTES) {
    return { ok: false, code: "IMPORT_STORE_TOO_LARGE" };
  }
  // Re-probe right before atomic rename to narrow the TOCTOU window.
  if (enforceRunningGuard) {
    const finalGuard = await checkActiveShellSockets(stateDir, targetPath, env);
    if (!finalGuard.ok) {
      return {
        ok: false,
        code: (finalGuard as { ok: false; code: string }).code,
      };
    }
  }
  const bytesWritten = await writeAtomicPrivateJson(targetPath, payload);
  return {
    ok: true,
    mode: "apply",
    format: detectedFormat,
    sourceDigest,
    targetPath,
    accepted: toAdd.length,
    duplicates,
    rejected: parsed.rejected,
    rejectReasons: parsed.rejectReasons,
    bytesWritten,
  };
}

export async function runImportCli(ctx: {
  argv: string[];
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  env: NodeJS.ProcessEnv;
}): Promise<number> {
  let bookmarksFile = "";
  let apply = false;
  let expectDigest: string | undefined;
  let allowQuery = false;
  let format: BookmarkImportFormat | undefined;

  for (let i = 0; i < ctx.argv.length; i += 1) {
    const arg = ctx.argv[i];
    if (arg === "--bookmarks-file" && ctx.argv[i + 1]) {
      bookmarksFile = ctx.argv[++i];
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--expect-digest" && ctx.argv[i + 1]) {
      expectDigest = ctx.argv[++i];
    } else if (
      arg === "--format" &&
      (ctx.argv[i + 1] === "chromium-json" ||
        ctx.argv[i + 1] === "netscape-html")
    ) {
      format = ctx.argv[++i] as BookmarkImportFormat;
    } else if (arg === "--allow-query") {
      allowQuery = true;
    } else if (arg === "-h" || arg === "--help") {
      ctx.stdout.write(
        "Usage: cairn import --bookmarks-file <path> [--format chromium-json|netscape-html] [--allow-query] [--apply --expect-digest <sha256>]\nNote: stop any running Cairn shell/host before --apply (standalone shells without CAIRN_SHELL_SOCK cannot be detected).\n",
      );
      return 0;
    } else {
      ctx.stderr.write(`Unknown or incomplete option: ${arg}\n`);
      return 2;
    }
  }

  const res = await importBookmarksFile({
    bookmarksFile,
    ...(format ? { format } : {}),
    apply,
    ...(expectDigest ? { expectDigest } : {}),
    allowQuery,
    env: ctx.env,
  });
  ctx.stdout.write(JSON.stringify(res, null, 2) + "\n");
  return res.ok ? 0 : 1;
}
