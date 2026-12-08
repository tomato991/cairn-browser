// Append-only JSONL audit log with redaction, rotation and an optional hash
// chain. Writes are serialized with a lock file so multiple host processes can
// share one directory without breaking the chain.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactCredentialRefs, redactSecretValues } from "./action-policy.js";

export type AuditDecision = "allow" | "deny" | "hold";
export type AuditEntry = {
  ts: string;
  seq: number;
  tier: string;
  taskSpace?: number;
  action: string;
  origin?: string;
  decision: AuditDecision;
  reason?: string;
  result?: Record<string, unknown>;
  sha256?: string;
  prev?: string;
};

const SENSITIVE_KEY =
  /pass|token|cookie|secret|auth|source|expression|content|prompt/i;
const RESULT_KEYS = new Set([
  "ok",
  "bytes",
  "applied",
  "errors",
  "context",
  "count",
  "totalBytes",
  "files",
  "name",
  "size",
  "sha256",
  "accepted",
  "blocked",
  "mode",
  "disabled",
  "ignored",
  "requestId",
  "tool",
  "kind",
  "clientInfo",
  "params",
  "by",
  "action",
  "op",
  "bundleId",
  "origins",
  "keys",
  "version",
  "supported",
  "testedRange",
]);
const MAX_FIELD_CHARS = 256;
const MAX_ARRAY_ITEMS = 20;
const GENESIS_HASH = createHash("sha256")
  .update("ego-browser-audit-genesis")
  .digest("hex");
const LOCK_NAME = ".audit.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 2_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const TAIL_READ_BYTES = 4096;

async function readSlice(
  handle: Awaited<ReturnType<typeof open>>,
  length: number,
  position: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      length - offset,
      position + offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

export function redactPath(value: string, home = homedir()): string {
  if (!home) return String(value);
  const root = home.endsWith("/") ? home.slice(0, -1) : home;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match the home prefix at any position, but never inside a longer name
  // such as /home/user2.
  return String(value).replace(new RegExp(`${escaped}(?![\\w.-])`, "g"), "~");
}

function redactString(
  value: string,
  home: string,
  activeSecrets?: readonly string[],
): string {
  let text = redactCredentialRefs(String(value));
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      text = url.toString();
    } catch {
      // Keep the raw value; the generic path/truncation rules still apply.
    }
  }
  text = redactPath(text, home);
  text = redactCredentialRefs(text);
  if (activeSecrets && activeSecrets.length > 0) {
    text = redactSecretValues(text, activeSecrets);
  }
  const chars = [...text];
  return chars.length > MAX_FIELD_CHARS
    ? chars.slice(0, MAX_FIELD_CHARS).join("")
    : text;
}

function redactValue(
  value: unknown,
  key: string,
  home: string,
  activeSecrets?: readonly string[],
  depth = 0,
) {
  if (SENSITIVE_KEY.test(key)) return "[redacted]";
  if (typeof value === "string")
    return redactString(value, home, activeSecrets);
  if (Array.isArray(value))
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => redactValue(item, key, home, activeSecrets, depth + 1));
  if (value && typeof value === "object" && depth < 4) {
    const output: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value)) {
      if (child === undefined) continue;
      output[childKey] = redactValue(
        child,
        childKey,
        home,
        activeSecrets,
        depth + 1,
      );
    }
    return output;
  }
  return value;
}

function redactResult(
  value: unknown,
  home: string,
  activeSecrets?: readonly string[],
) {
  if (typeof value === "string")
    return redactString(value, home, activeSecrets);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    if (!RESULT_KEYS.has(key)) continue;
    output[key] = redactValue(child, key, home, activeSecrets);
  }
  return output;
}

export function redactEntry(
  entry: Record<string, unknown>,
  home = homedir(),
  activeSecrets?: readonly string[],
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value === undefined) continue;
    if (key === "result") {
      output.result = redactResult(value, home, activeSecrets);
      continue;
    }
    output[key] = redactValue(value, key, home, activeSecrets);
  }
  return output;
}

export class AuditLog {
  readonly dir: string;
  readonly file: string;
  readonly tier: string;
  readonly hashChain: boolean;
  readonly maxBytes: number;
  private seq = 0;
  private prev = "";
  private genesis = true;
  private rotated = false;
  private lastSize = 0;
  private ready = false;
  private queue: Promise<void> = Promise.resolve();
  private disabled = false;

  constructor(options: {
    dir: string;
    tier: string;
    hashChain?: boolean;
    maxBytes?: number;
    onError?: (error: Error) => void;
    getActiveSecrets?: () => readonly string[];
  }) {
    this.dir = options.dir;
    this.file = join(options.dir, "audit.jsonl");
    this.tier = options.tier;
    this.hashChain = options.hashChain === true;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.onError =
      options.onError ??
      ((error) =>
        process.stderr.write(
          `[ego-browser] audit write failed: ${error.message}\n`,
        ));
    this.getActiveSecrets = options.getActiveSecrets;
  }

  private onError: (error: Error) => void;
  private getActiveSecrets?: () => readonly string[];

  async write(
    entry: Omit<AuditEntry, "ts" | "seq" | "tier" | "prev"> &
      Partial<Pick<AuditEntry, "prev">>,
  ): Promise<void> {
    if (this.disabled) return;
    const job = this.queue.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await chmod(this.dir, 0o700).catch(() => {});
        const release = await this.acquireLock();
        try {
          await this.rotate();
          await this.refreshState();
          const home = homedir();
          let activeSecrets: readonly string[] | undefined;
          if (this.getActiveSecrets) {
            try {
              activeSecrets = this.getActiveSecrets();
            } catch {
              activeSecrets = undefined;
            }
          }
          const payload = redactEntry(
            entry as Record<string, unknown>,
            home,
            activeSecrets,
          );
          const seq = this.seq + 1;
          const record: Record<string, unknown> = {
            ...payload,
            ts: new Date().toISOString(),
            seq,
            tier: this.tier,
            ...(this.hashChain
              ? { prev: this.genesis ? GENESIS_HASH : this.prev }
              : {}),
            ...(this.genesis ? { genesis: true } : {}),
            ...(this.rotated ? { rotated: true } : {}),
          };
          const line =
            JSON.stringify(record)
              .replace(/\u2028/g, "\\u2028")
              .replace(/\u2029/g, "\\u2029") + "\n";
          const handle = await open(
            this.file,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_APPEND |
              constants.O_NOFOLLOW,
            0o600,
          );
          try {
            await handle.write(line);
          } finally {
            await handle.close();
          }
          await chmod(this.file, 0o600).catch(() => {});
          this.seq = seq;
          if (this.hashChain)
            this.prev = createHash("sha256").update(line).digest("hex");
          this.genesis = false;
          this.rotated = false;
          this.lastSize += Buffer.byteLength(line, "utf8");
        } finally {
          await release();
        }
      } catch (error) {
        if (this.hashChain) throw error;
        this.onError?.(error as Error);
        if (process.env.EGO_BROWSER_POLICY_AUDIT === "0") this.disabled = true;
      }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  async flush(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.queue;
      await current;
    } while (this.queue !== current);
  }

  async close(): Promise<void> {
    this.disabled = true;
    await this.queue;
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const lock = join(this.dir, LOCK_NAME);
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await open(lock, "wx", 0o600);
        await handle.write(String(process.pid)).catch(() => {});
        await handle.close();
        return async () => {
          await unlink(lock).catch(() => {});
        };
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        const info = await stat(lock).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lock).catch(() => {});
          continue;
        }
        if (Date.now() >= deadline) throw new Error("audit lock timeout");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  private async refreshState() {
    const size = await stat(this.file)
      .then((info) => info.size)
      .catch(() => -1);
    if (this.ready && size === this.lastSize) return;
    if (size > 0) {
      const tail = await this.readTail(this.file);
      if (tail) {
        this.seq = tail.seq;
        this.prev = tail.hash;
        this.genesis = false;
      } else {
        this.seq = 0;
        this.prev = "";
        this.genesis = true;
      }
      this.lastSize = size;
      this.ready = true;
      return;
    }
    // The active file is missing (fresh start or a rotation completed by
    // another process); recover the chain from the newest rotated file.
    for (let index = 1; index <= 5; index++) {
      const tail = await this.readTail(`${this.file}.${index}`);
      if (tail) {
        this.seq = tail.seq;
        this.prev = tail.hash;
        this.genesis = false;
        this.lastSize = 0;
        this.ready = true;
        return;
      }
    }
    this.seq = 0;
    this.prev = "";
    this.genesis = true;
    this.lastSize = 0;
    this.ready = true;
  }

  private async readTail(
    path: string,
  ): Promise<{ seq: number; hash: string } | null> {
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0) return null;
      const tailLen = Math.min(info.size, TAIL_READ_BYTES);
      let text = (
        await readSlice(handle, tailLen, info.size - tailLen)
      ).toString("utf8");
      let endsWithNewline = text.endsWith("\n");
      let trimmed = endsWithNewline ? text.slice(0, -1) : text;
      let newlineAt = trimmed.lastIndexOf("\n");
      if (newlineAt === -1 && tailLen < info.size) {
        // Fall back to a full read only when the last record exceeds the 4 KiB tail window.
        text = (await readSlice(handle, info.size, 0)).toString("utf8");
        endsWithNewline = text.endsWith("\n");
        trimmed = endsWithNewline ? text.slice(0, -1) : text;
        newlineAt = trimmed.lastIndexOf("\n");
      }
      const last = newlineAt === -1 ? trimmed : trimmed.slice(newlineAt + 1);
      if (!last) return null;
      let record;
      try {
        record = JSON.parse(last);
      } catch {
        throw new Error(`audit log tail is not valid JSON: ${path}`);
      }
      if (!Number.isInteger(record?.seq) || record.seq < 0) return null;
      const hash = createHash("sha256")
        .update(endsWithNewline ? `${last}\n` : last)
        .digest("hex");
      return { seq: record.seq, hash };
    } finally {
      await handle.close();
    }
  }

  private async rotate() {
    const info = await stat(this.file).catch(() => undefined);
    if (!info || info.size < this.maxBytes) return;
    for (let index = 5; index >= 1; index--) {
      const source = index === 1 ? this.file : `${this.file}.${index - 1}`;
      const target = `${this.file}.${index}`;
      if (index === 5) await unlink(target).catch(() => {});
      const exists = await stat(source)
        .then(() => true)
        .catch(() => false);
      if (!exists) continue;
      // Rotation failures must reach the caller: a silent failure would leave
      // the active file unbounded.
      await rename(source, target);
    }
    this.rotated = true;
    this.lastSize = 0;
    this.ready = false;
  }
}
