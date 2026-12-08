// Durable bounded store for snapshot diff baselines across host restarts.
// Mirrors SpaceStore atomic persistence without inflating spaces.json.

import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DiffBaseline, DiffNode } from "./snapshot-diff.js";

export const DIFF_BASELINE_SCHEMA_VERSION = 1;
export const MAX_DIFF_BASELINE_BYTES = 2 * 1024 * 1024;
export const MAX_DIFF_BASELINE_ENTRIES = 64;
export const DEFAULT_DIFF_BASELINE_TTL_MS = 24 * 60 * 60 * 1000;
const DEBOUNCE_MS = 300;
const MAX_DEBOUNCE_MS = 2000;

export type PersistedDiffBaselineEntry = {
  baseline: DiffBaseline;
  lastUsedAt: number;
  hostGeneration?: number;
};

export type PersistedDiffBaselines = {
  schemaVersion: number;
  savedAt: number;
  entries: Record<string, PersistedDiffBaselineEntry>;
};

export type DiffBaselineStoreOptions = {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  expectedUid?: number;
};

export function isDiffBaselinePersistenceEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CAIRN_PERSIST_DIFF_BASELINES !== "0";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validDiffNode(value: unknown): value is DiffNode {
  if (!isPlainObject(value)) return false;
  if (typeof value.key !== "string" || !value.key) return false;
  if (typeof value.role !== "string") return false;
  if (typeof value.name !== "string") return false;
  if (!Number.isInteger(value.order) || (value.order as number) < 0)
    return false;
  if (
    value.backendNodeId !== undefined &&
    !Number.isSafeInteger(value.backendNodeId)
  )
    return false;
  if (value.frameId !== undefined && typeof value.frameId !== "string")
    return false;
  if (value.parentKey !== undefined && typeof value.parentKey !== "string")
    return false;
  return true;
}

function validDiffBaseline(value: unknown): value is DiffBaseline {
  if (!isPlainObject(value)) return false;
  if (!Number.isInteger(value.seq) || (value.seq as number) < 0) return false;
  if (typeof value.snapshotId !== "string" || !value.snapshotId) return false;
  if (typeof value.optionsKey !== "string") return false;
  if (typeof value.documentKey !== "string") return false;
  if (!Number.isInteger(value.spaEpoch) || (value.spaEpoch as number) < 0)
    return false;
  if (typeof value.truncated !== "boolean") return false;
  if (!Array.isArray(value.nodes)) return false;
  return value.nodes.every(validDiffNode);
}

function validEntry(value: unknown): value is PersistedDiffBaselineEntry {
  if (!isPlainObject(value)) return false;
  if (!Number.isFinite(value.lastUsedAt)) return false;
  if (
    value.hostGeneration !== undefined &&
    (!Number.isInteger(value.hostGeneration) ||
      (value.hostGeneration as number) < 0)
  )
    return false;
  return validDiffBaseline(value.baseline);
}

export function pruneAndEvictDiffBaselines(
  entries: Iterable<[string, PersistedDiffBaselineEntry]>,
  options: { now?: number; ttlMs?: number; maxEntries?: number } = {},
): Map<string, PersistedDiffBaselineEntry> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_DIFF_BASELINE_TTL_MS;
  const maxEntries = options.maxEntries ?? MAX_DIFF_BASELINE_ENTRIES;
  const fresh: Array<[string, PersistedDiffBaselineEntry]> = [];
  for (const [key, entry] of entries) {
    if (!key || !validEntry(entry)) continue;
    if (now - entry.lastUsedAt > ttlMs) continue;
    fresh.push([key, entry]);
  }
  if (fresh.length > maxEntries) {
    fresh.sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt);
    fresh.length = Math.max(0, maxEntries);
  }
  return new Map(fresh);
}

export function validateDiffBaselines(
  value: unknown,
  options: { now?: number; ttlMs?: number; maxEntries?: number } = {},
): Map<string, PersistedDiffBaselineEntry> {
  if (!isPlainObject(value))
    throw new Error("diff baselines payload is not an object");
  if (value.schemaVersion !== DIFF_BASELINE_SCHEMA_VERSION)
    throw new Error(
      `unsupported diff baselines schemaVersion: ${String(value.schemaVersion)}`,
    );
  if (!Number.isFinite(value.savedAt))
    throw new Error("diff baselines savedAt is invalid");
  if (!isPlainObject(value.entries))
    throw new Error("diff baselines entries is not an object");

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_DIFF_BASELINE_TTL_MS;
  const parsed: Array<[string, PersistedDiffBaselineEntry]> = [];
  for (const [key, entry] of Object.entries(value.entries)) {
    if (!key || !validEntry(entry))
      throw new Error(`diff baselines entry is invalid: ${key}`);
    parsed.push([key, entry]);
  }
  if (now - (value.savedAt as number) > ttlMs) return new Map();
  return pruneAndEvictDiffBaselines(parsed, {
    now,
    ttlMs,
    maxEntries: options.maxEntries,
  });
}

export class DiffBaselineStore {
  readonly directory: string;
  readonly file: string;
  readonly quarantineFile: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly expectedUid: number;
  private timer?: NodeJS.Timeout;
  private firstTimer?: NodeJS.Timeout;
  private pending?: Map<string, PersistedDiffBaselineEntry>;
  private writePromise?: Promise<void>;
  private closed = false;

  constructor(directory: string, options: DiffBaselineStoreOptions = {}) {
    this.directory = directory;
    this.file = join(directory, "diff-baselines.json");
    this.quarantineFile = join(directory, "diff-baselines.json.quarantine");
    this.maxEntries = options.maxEntries ?? MAX_DIFF_BASELINE_ENTRIES;
    this.maxBytes = options.maxBytes ?? MAX_DIFF_BASELINE_BYTES;
    this.ttlMs = options.ttlMs ?? DEFAULT_DIFF_BASELINE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
    this.expectedUid = options.expectedUid ?? process.getuid?.() ?? 0;
  }

  private isEnabled(): boolean {
    return isDiffBaselinePersistenceEnabled(this.env);
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = undefined;
    this.firstTimer = undefined;
  }

  /** Load and validate; corrupt, oversized, symlinked, or foreign files quarantine to empty. */
  async load(
    options: { now?: number; ttlMs?: number } = {},
  ): Promise<Map<string, PersistedDiffBaselineEntry>> {
    if (!this.isEnabled()) return new Map();
    let info;
    try {
      info = await lstat(this.file);
    } catch {
      return new Map();
    }
    try {
      if (!info.isFile() || info.isSymbolicLink())
        throw new Error("diff baselines file is not a regular file");
      if (info.uid !== this.expectedUid)
        throw new Error("diff baselines file owner mismatch");
      if (info.size > this.maxBytes)
        throw new Error("diff baselines file is too large");
      const raw = await readFile(this.file, "utf8");
      return validateDiffBaselines(JSON.parse(raw), {
        now: options.now ?? this.now(),
        ttlMs: options.ttlMs ?? this.ttlMs,
        maxEntries: this.maxEntries,
      });
    } catch {
      await this.quarantine();
      return new Map();
    }
  }

  /** Debounced save: coalesce 300ms, force write after 2s of churn. */
  schedule(
    entries:
      | Map<string, PersistedDiffBaselineEntry>
      | Record<string, PersistedDiffBaselineEntry>,
  ): void {
    if (this.closed || !this.isEnabled()) {
      this.clearTimers();
      this.pending = undefined;
      return;
    }
    const iterable =
      entries instanceof Map ? entries.entries() : Object.entries(entries);
    this.pending = pruneAndEvictDiffBaselines(iterable, {
      now: this.now(),
      ttlMs: this.ttlMs,
      maxEntries: this.maxEntries,
    });
    if (!this.firstTimer) {
      this.firstTimer = setTimeout(() => void this.flush(), MAX_DEBOUNCE_MS);
      this.firstTimer.unref?.();
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), DEBOUNCE_MS);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    this.clearTimers();
    if (this.closed || !this.isEnabled()) {
      this.pending = undefined;
      if (this.writePromise) await this.writePromise.catch(() => {});
      return;
    }
    while (this.pending || this.writePromise) {
      if (this.writePromise) {
        await this.writePromise;
        continue;
      }
      const next = this.pending;
      this.pending = undefined;
      if (!next) break;
      this.writePromise = this.write(next).finally(() => {
        this.writePromise = undefined;
      });
      await this.writePromise;
    }
  }

  private serializeBounded(
    entries: Map<string, PersistedDiffBaselineEntry>,
  ): string {
    const ordered = [...entries.entries()].sort(
      (a, b) => b[1].lastUsedAt - a[1].lastUsedAt,
    );
    const savedAt = this.now();
    // Drop oldest LRU entries until the serialized JSON fits within maxBytes.
    while (ordered.length > 0) {
      const payload = `${JSON.stringify({
        schemaVersion: DIFF_BASELINE_SCHEMA_VERSION,
        savedAt,
        entries: Object.fromEntries(ordered),
      })}\n`;
      if (Buffer.byteLength(payload, "utf8") <= this.maxBytes) return payload;
      ordered.pop();
    }
    const emptyPayload = `${JSON.stringify({
      schemaVersion: DIFF_BASELINE_SCHEMA_VERSION,
      savedAt,
      entries: {},
    })}\n`;
    if (Buffer.byteLength(emptyPayload, "utf8") > this.maxBytes)
      throw new Error("diff baselines maxBytes too small for empty envelope");
    return emptyPayload;
  }

  private async write(
    entries: Map<string, PersistedDiffBaselineEntry>,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const payload = this.serializeBounded(entries);
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(tmp, 0o600);
      await rename(tmp, this.file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    try {
      const directory = await open(dirname(this.file), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch {
      // Directory fsync is best effort on filesystems that reject it.
    }
  }

  async quarantine(): Promise<void> {
    await rename(this.file, this.quarantineFile).catch(() => {});
  }

  async delete(): Promise<void> {
    this.clearTimers();
    this.pending = undefined;
    if (this.writePromise) await this.writePromise.catch(() => {});
    await unlink(this.file).catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearTimers();
    this.pending = undefined;
    if (this.writePromise) await this.writePromise.catch(() => {});
  }
}
