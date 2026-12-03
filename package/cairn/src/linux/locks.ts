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
