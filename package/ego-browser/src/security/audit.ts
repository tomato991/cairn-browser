// Append-only JSONL audit log with redaction, rotation and an optional hash
// chain. The host is the single writer.

import { createHash } from "node:crypto";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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

export function redactPath(value: string, home = homedir()): string {
  if (!home) return value;
  return value === home || value.startsWith(`${home}/`)
    ? `~${value.slice(home.length)}`
    : value;
}

export class AuditLog {
  readonly dir: string;
  readonly file: string;
  readonly tier: string;
  readonly hashChain: boolean;
  readonly maxBytes: number;
  private seq = 0;
  private prev = "";
  private queue: Promise<void> = Promise.resolve();
  private disabled = false;

  constructor(options: {
    dir: string;
    tier: string;
    hashChain?: boolean;
    maxBytes?: number;
    onError?: (error: Error) => void;
  }) {
    this.dir = options.dir;
    this.file = join(options.dir, "audit.jsonl");
    this.tier = options.tier;
    this.hashChain = options.hashChain === true;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.onError = options.onError;
  }

  private onError?: (error: Error) => void;

  async write(
    entry: Omit<AuditEntry, "ts" | "seq" | "tier" | "prev"> &
      Partial<Pick<AuditEntry, "prev">>,
  ): Promise<void> {
    if (this.disabled) return;
    const job = this.queue.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await chmod(this.dir, 0o700).catch(() => {});
        await this.rotate();
        const record: AuditEntry = {
          ts: new Date().toISOString(),
          seq: ++this.seq,
          tier: this.tier,
          ...entry,
          ...(this.hashChain ? { prev: this.prev } : {}),
        };
        const line = JSON.stringify(record) + "\n";
        const handle = await open(this.file, "a", 0o600);
        try {
          await handle.write(line);
        } finally {
          await handle.close();
        }
        await chmod(this.file, 0o600).catch(() => {});
        if (this.hashChain)
          this.prev = createHash("sha256").update(line).digest("hex");
      } catch (error) {
        if (this.hashChain) throw error;
        this.onError?.(error as Error);
        if (process.env.EGO_BROWSER_POLICY_AUDIT === "0") this.disabled = true;
      }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  private async rotate() {
    try {
      const info = await stat(this.file);
      if (info.size < this.maxBytes) return;
    } catch {
      return;
    }
    for (let index = 5; index >= 1; index--) {
      const source = index === 1 ? this.file : `${this.file}.${index - 1}`;
      const target = `${this.file}.${index}`;
      try {
        await stat(source);
      } catch {
        continue;
      }
      if (index === 5) await unlink(target).catch(() => {});
      await rename(source, target).catch(() => {});
    }
  }
}
