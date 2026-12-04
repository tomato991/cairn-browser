// Advisory account locks keyed by origin|account. File-per-key with O_EXCL
// keeps the lock durable across host restarts; fences reject stale holders.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_TTL_MS = 120_000;
const MAX_TTL_MS = 30 * 60_000;

export function accountKey(origin: string, account: string): string {
  return createHash("sha256")
    .update(`${String(origin).trim()}|${String(account).trim()}`)
    .digest("hex");
}

type Lock = {
  key: string;
  lockId: string;
  fence: number;
  spaceId?: number;
  expiresAt: number;
  firstAt: number;
  pid: number;
};

export class AccountLocks {
  private locks = new Map<string, Lock>();
  private byId = new Map<string, Lock>();
  readonly directory: string;

  constructor(stateDir: string) {
    this.directory = join(stateDir, "locks");
  }

  async load(): Promise<void> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const value = JSON.parse(
          await readFile(join(this.directory, entry), "utf8"),
        ) as Lock;
        if (value.expiresAt > Date.now()) {
          this.locks.set(value.key, value);
          this.byId.set(value.lockId, value);
        } else {
          await unlink(join(this.directory, entry)).catch(() => {});
        }
      } catch {}
    }
  }

  private async persist(lock: Lock): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, `${lock.key}.json`);
    try {
      await writeFile(path, JSON.stringify(lock), {
        mode: 0o600,
        flag: "wx",
      });
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      await writeFile(path, JSON.stringify(lock), { mode: 0o600 });
    }
  }

  private async remove(lock: Lock): Promise<void> {
    await unlink(join(this.directory, `${lock.key}.json`)).catch(() => {});
  }

  async acquire(
    origin: string,
    account: string,
    options: { spaceId?: number; ttlMs?: number; waitMs?: number } = {},
  ): Promise<{ lockId: string; expiresAt: number; fence: number }> {
    const key = accountKey(origin, account);
    const deadline = Date.now() + Math.max(0, options.waitMs ?? 0);
    for (;;) {
      const current = this.locks.get(key);
      if (!current || current.expiresAt <= Date.now()) {
        const now = Date.now();
        const lock: Lock = {
          key,
          lockId: randomUUID(),
          fence: (current?.fence ?? 0) + 1,
          ...(options.spaceId !== undefined
            ? { spaceId: options.spaceId }
            : {}),
          expiresAt:
            now + Math.min(options.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS),
          firstAt: current?.firstAt ?? now,
          pid: process.pid,
        };
        this.locks.set(key, lock);
        this.byId.set(lock.lockId, lock);
        await this.persist(lock);
        return {
          lockId: lock.lockId,
          expiresAt: lock.expiresAt,
          fence: lock.fence,
        };
      }
      if (Date.now() >= deadline) {
        throw Object.assign(
          new Error(`account is locked by ${current.lockId}`),
          {
            error_code: "EGO_ACCOUNT_LOCKED",
            details: {
              holder: current.lockId,
              retryAfter: Math.max(1, current.expiresAt - Date.now()),
            },
          },
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, current.expiresAt - Date.now())),
      );
    }
  }

  bind(lockId: string, spaceId: number): void {
    const lock = this.byId.get(lockId);
    if (lock) lock.spaceId = spaceId;
  }

  async setSpaceTtl(spaceId: number, ttlMs: number): Promise<void> {
    for (const lock of this.byId.values()) {
      if (lock.spaceId !== spaceId) continue;
      lock.expiresAt = Math.min(
        Date.now() + Math.min(ttlMs, MAX_TTL_MS),
        lock.firstAt + MAX_TTL_MS,
      );
      await this.persist(lock);
    }
  }

  async renew(lockId: string, ttlMs = DEFAULT_TTL_MS): Promise<Lock> {
    const lock = this.byId.get(lockId);
    if (!lock || lock.expiresAt <= Date.now()) {
      throw Object.assign(new Error("account lock was lost"), {
        error_code: "EGO_LOCK_LOST",
      });
    }
    const cap = lock.firstAt + MAX_TTL_MS;
    lock.expiresAt = Math.min(Date.now() + Math.min(ttlMs, MAX_TTL_MS), cap);
    await this.persist(lock);
    return { ...lock };
  }

  async release(lockId: string): Promise<{ released: boolean }> {
    const lock = this.byId.get(lockId);
    if (!lock) return { released: false };
    this.byId.delete(lockId);
    if (this.locks.get(lock.key)?.lockId === lockId)
      this.locks.delete(lock.key);
    await this.remove(lock);
    return { released: true };
  }

  async verify(spaceId: number, lockIds: string[] = []): Promise<void> {
    for (const lockId of lockIds) {
      const lock = this.byId.get(lockId);
      if (!lock || lock.expiresAt <= Date.now()) {
        throw Object.assign(
          new Error("account lock was lost to another holder"),
          {
            error_code: "EGO_LOCK_LOST",
          },
        );
      }
    }
    for (const lock of this.byId.values()) {
      if (lock.spaceId !== spaceId) continue;
      if (lock.expiresAt <= Date.now()) {
        throw Object.assign(new Error("account lock expired"), {
          error_code: "EGO_LOCK_LOST",
        });
      }
    }
  }

  async touchSpace(spaceId: number, ttlMs = DEFAULT_TTL_MS): Promise<void> {
    for (const lock of this.byId.values()) {
      if (lock.spaceId !== spaceId) continue;
      if (lock.expiresAt > Date.now())
        lock.expiresAt = Math.min(
          Date.now() + Math.min(ttlMs, MAX_TTL_MS),
          lock.firstAt + MAX_TTL_MS,
        );
    }
  }

  async releaseSpace(spaceId: number): Promise<void> {
    for (const lock of [...this.byId.values()]) {
      if (lock.spaceId === spaceId) await this.release(lock.lockId);
    }
  }

  hashFor(lockId: string): string | undefined {
    return this.byId.get(lockId)?.key;
  }
}

export type QueuePriority = "interactive" | "normal" | "bulk";

export interface AcquireOptions {
  priority?: QueuePriority;
  tenantId?: string;
  agingMs?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SemaphoreOptions {
  permits?: number;
  agingMs?: number;
  now?: () => number;
}

export interface SemaphoreStats {
  active: number;
  queued: number;
  byPriority: Record<QueuePriority, number>;
  agedPromotions: number;
}

const DEFAULT_AGING_MS = 5_000;
const MAX_PRIORITY_RANK = 2;

const PRIORITY_RANK: Record<QueuePriority, number> = {
  bulk: 0,
  normal: 1,
  interactive: 2,
};

const RANK_TO_PRIORITY: readonly QueuePriority[] = [
  "bulk",
  "normal",
  "interactive",
];

function normalizePriority(priority?: QueuePriority): QueuePriority {
  if (priority === "interactive" || priority === "bulk") return priority;
  return "normal";
}

function normalizeAgingMs(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && !Number.isNaN(value) && value > 0) {
    return value;
  }
  return fallback;
}

function normalizeTenantKey(tenantId?: string): string {
  if (tenantId !== undefined && tenantId !== "") return `t:${tenantId}`;
  return "d:";
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : "semaphore acquire aborted";
  return Object.assign(new Error(message), {
    name: "AbortError",
    error_code: "EGO_CANCELLED",
    ...(reason !== undefined ? { cause: reason } : {}),
  });
}

function createTimeoutError(timeoutMs: number): Error {
  return Object.assign(
    new Error(`semaphore acquire timed out after ${timeoutMs}ms`),
    {
      name: "TimeoutError",
      error_code: "EGO_TIMEOUT",
    },
  );
}

type SemaphoreWaiter = {
  baseRank: number;
  tenantKey: string;
  enqueuedAt: number;
  agingMs: number;
  countedPromotions: number;
  settled: boolean;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

/**
 * Priority-aware counting semaphore with per-tenant Round-Robin fairness and
 * aging anti-starvation (`interactive > normal > bulk`).
 */
export class Semaphore {
  readonly permits: number;
  private active = 0;
  private queue: SemaphoreWaiter[] = [];
  private tenantRing: string[] = [];
  private cursor = -1;
  private agedPromotions = 0;
  private readonly defaultAgingMs: number;
  private readonly now: () => number;

  constructor(
    permitsOrOptions: number | SemaphoreOptions = 1,
    options: Omit<SemaphoreOptions, "permits"> = {},
  ) {
    const opts: SemaphoreOptions =
      typeof permitsOrOptions === "object" && permitsOrOptions !== null
        ? permitsOrOptions
        : options;
    const permits =
      typeof permitsOrOptions === "number"
        ? permitsOrOptions
        : (opts.permits ?? 1);
    if (!Number.isInteger(permits) || permits < 1) {
      throw new RangeError(
        `Semaphore permits must be an integer >= 1, got ${permits}`,
      );
    }
    this.permits = permits;
    this.defaultAgingMs = normalizeAgingMs(opts.agingMs, DEFAULT_AGING_MS);
    this.now = opts.now ?? Date.now;
  }

  get available(): number {
    return Math.max(0, this.permits - this.active);
  }

  stats(): SemaphoreStats {
    const nowMs = this.now();
    this.refreshAging(nowMs);
    const byPriority: Record<QueuePriority, number> = {
      interactive: 0,
      normal: 0,
      bulk: 0,
    };
    for (const waiter of this.queue) {
      const rank = this.effectiveRank(waiter, nowMs);
      byPriority[RANK_TO_PRIORITY[rank]] += 1;
    }
    return {
      active: this.active,
      queued: this.queue.length,
      byPriority,
      agedPromotions: this.agedPromotions,
    };
  }

  acquire(options: AcquireOptions = {}): Promise<() => void> {
    if (options.signal?.aborted) {
      return Promise.reject(createAbortError(options.signal));
    }
    if (this.active < this.permits && this.queue.length === 0) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }
    const timeoutMs = options.timeoutMs;
    if (
      typeof timeoutMs === "number" &&
      Number.isFinite(timeoutMs) &&
      timeoutMs <= 0
    ) {
      return Promise.reject(createTimeoutError(timeoutMs));
    }

    return new Promise<() => void>((resolve, reject) => {
      const priority = normalizePriority(options.priority);
      const waiter: SemaphoreWaiter = {
        baseRank: PRIORITY_RANK[priority],
        tenantKey: normalizeTenantKey(options.tenantId),
        enqueuedAt: this.now(),
        agingMs: normalizeAgingMs(options.agingMs, this.defaultAgingMs),
        countedPromotions: 0,
        settled: false,
        resolve,
        reject,
        cleanup: () => {},
      };

      const signal = options.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (!signal) return;
        this.cancelWaiter(waiter, createAbortError(signal));
      };

      waiter.cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (
        typeof timeoutMs === "number" &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0
      ) {
        timer = setTimeout(() => {
          this.cancelWaiter(waiter, createTimeoutError(timeoutMs));
        }, timeoutMs);
      }

      this.queue.push(waiter);
      if (!this.tenantRing.includes(waiter.tenantKey)) {
        this.tenantRing.push(waiter.tenantKey);
      }
      this.pump();
    });
  }

  release(): void {
    if (this.active <= 0) return;
    this.active -= 1;
    this.pump();
  }

  async run<T>(
    fn: () => Promise<T> | T,
    options: AcquireOptions = {},
  ): Promise<T> {
    const release = await this.acquire(options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  private effectiveRank(waiter: SemaphoreWaiter, nowMs: number): number {
    const waited = Math.max(0, nowMs - waiter.enqueuedAt);
    const boost = Math.floor(waited / waiter.agingMs);
    return Math.min(MAX_PRIORITY_RANK, waiter.baseRank + boost);
  }

  private refreshAging(nowMs: number): void {
    for (const waiter of this.queue) {
      const effective = this.effectiveRank(waiter, nowMs);
      const promotions = effective - waiter.baseRank;
      if (promotions > waiter.countedPromotions) {
        this.agedPromotions += promotions - waiter.countedPromotions;
        waiter.countedPromotions = promotions;
      }
    }
  }

  private highestEffectiveRank(nowMs: number): number {
    let best = -1;
    for (const waiter of this.queue) {
      const rank = this.effectiveRank(waiter, nowMs);
      if (rank > best) best = rank;
    }
    return best;
  }

  private pickRoundRobinWaiter(
    targetRank: number,
    nowMs: number,
  ): { waiter: SemaphoreWaiter; tenantIndex: number } | undefined {
    const n = this.tenantRing.length;
    if (n === 0 || targetRank < 0) return undefined;
    for (let offset = 1; offset <= n; offset += 1) {
      const tenantIndex = (this.cursor + offset) % n;
      const tenantKey = this.tenantRing[tenantIndex];
      const waiter = this.queue.find(
        (candidate) =>
          candidate.tenantKey === tenantKey &&
          this.effectiveRank(candidate, nowMs) === targetRank,
      );
      if (waiter) {
        return { waiter, tenantIndex };
      }
    }
    return undefined;
  }

  private removeWaiter(waiter: SemaphoreWaiter): void {
    const qIdx = this.queue.indexOf(waiter);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
    }
    const stillHasTenant = this.queue.some(
      (candidate) => candidate.tenantKey === waiter.tenantKey,
    );
    if (!stillHasTenant) {
      const tIdx = this.tenantRing.indexOf(waiter.tenantKey);
      if (tIdx >= 0) {
        this.tenantRing.splice(tIdx, 1);
        if (this.tenantRing.length === 0) {
          this.cursor = -1;
        } else if (tIdx <= this.cursor) {
          this.cursor -= 1;
        }
      }
    }
  }

  private cancelWaiter(waiter: SemaphoreWaiter, error: Error): void {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.cleanup();
    this.removeWaiter(waiter);
    waiter.reject(error);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.permits && this.queue.length > 0) {
      const nowMs = this.now();
      this.refreshAging(nowMs);
      const bestTier = this.highestEffectiveRank(nowMs);
      const picked = this.pickRoundRobinWaiter(bestTier, nowMs);
      if (!picked) break;
      const { waiter, tenantIndex } = picked;
      this.cursor = tenantIndex;
      waiter.settled = true;
      waiter.cleanup();
      this.removeWaiter(waiter);
      this.active += 1;
      waiter.resolve(this.createRelease());
    }
  }
}

export { Semaphore as PriorityAgedSemaphore };
