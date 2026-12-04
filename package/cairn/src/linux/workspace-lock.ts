// Cross-process workspace locks keyed by an arbitrary name (file set, profile,
// build directory). Unlike AccountLocks this is not bound to an origin: any
// name maps to one lock file under <stateDir>/locks/ws-<sha256>.json.
//
// O_EXCL creation keeps the lock durable across host restarts; a stale lock
// (expired TTL or a holder pid that no longer exists) is reclaimed. Fences are
// monotonic per name so a recovered holder can be distinguished from the old one.

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_TTL_MS = 120_000;
const MAX_TTL_MS = 30 * 60_000;

export type WorkspaceLockOptions = {
  ttlMs?: number;
  waitMs?: number;
};

export type WorkspaceLockRecord = {
  lockId: string;
  pid: number;
  hostInstanceId: string;
  expiresAt: number;
  fence: number;
  createdAt: number;
};

export type WorkspaceLockHandle = WorkspaceLockRecord & { name?: string };

type PersistedLock = WorkspaceLockRecord;

export function workspaceLockKey(name: string): string {
  return createHash("sha256").update(String(name).trim()).digest("hex");
}

function assertName(op: string, name: unknown): string {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError(`${op} expects a non-empty workspace name`);
  }
  return name.trim();
}

function assertLockId(op: string, lockId: unknown): string {
  if (typeof lockId !== "string" || lockId.trim() === "") {
    throw new TypeError(`${op} expects a non-empty lock id`);
  }
  return lockId.trim();
}

function clampTtl(ttlMs: unknown): number {
  const value =
    typeof ttlMs === "number" && Number.isFinite(ttlMs)
      ? ttlMs
      : DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(1, Math.floor(value)));
}

function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
    return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === "EPERM";
  }
}

function workspaceLockedError(
  name: string,
  holder: PersistedLock,
  retryAfter: number,
): Error & { error_code: string; details: Record<string, unknown> } {
  return Object.assign(
    new Error(
      `workspace ${JSON.stringify(name)} is locked by ${holder.lockId}`,
    ),
    {
      error_code: "EGO_WORKSPACE_LOCKED",
      details: {
        name,
        holder: holder.lockId,
        retryAfter,
        pid: holder.pid,
        hostInstanceId: holder.hostInstanceId,
      },
    },
  );
}

export class WorkspaceLocks {
  readonly directory: string;
  readonly #hostInstanceId: string;

  constructor(stateDir: string, hostInstanceId = "unknown") {
    this.directory = join(stateDir, "locks");
    this.#hostInstanceId = hostInstanceId;
  }

  #path(key: string): string {
    return join(this.directory, `ws-${key}.json`);
  }

  #fencePath(key: string): string {
    return join(this.directory, `ws-${key}.fence`);
  }

  async #read(
    key: string,
  ): Promise<{ record: PersistedLock; raw: string } | undefined> {
    try {
      const raw = await readFile(this.#path(key), "utf8");
      const record = JSON.parse(raw) as PersistedLock;
      if (
        !record ||
        typeof record.lockId !== "string" ||
        typeof record.expiresAt !== "number"
      )
        return undefined;
      return { record, raw };
    } catch {
      return undefined;
    }
  }

  async #removeIfUnchanged(
    key: string,
    expectedLockId: string,
  ): Promise<boolean> {
    const current = await this.#read(key);
    if (!current || current.record.lockId !== expectedLockId) return false;
    // Preserve the last fence so reclaimed locks keep advancing monotonically.
    const previous = await this.#readFence(key);
    if (current.record.fence > previous)
      await this.#writeFence(key, current.record.fence);
    await unlink(this.#path(key)).catch(() => {});
    return true;
  }

  async #writeAtomicIfOwned(
    key: string,
    record: PersistedLock,
  ): Promise<boolean> {
    const current = await this.#read(key);
    if (current?.record.lockId !== record.lockId) return false;
    const target = this.#path(key);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await rename(temporary, target);
    return true;
  }

  async #readFence(key: string): Promise<number> {
    try {
      const value = Number.parseInt(
        await readFile(this.#fencePath(key), "utf8"),
        10,
      );
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  async #writeFence(key: string, value: number): Promise<void> {
    const path = this.#fencePath(key);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, String(value), { mode: 0o600 });
    await rename(temporary, path);
  }

  async #nextFence(key: string): Promise<number> {
    const next = (await this.#readFence(key)) + 1;
    await this.#writeFence(key, next);
    return next;
  }

  async acquire(
    name: string,
    options: WorkspaceLockOptions = {},
  ): Promise<WorkspaceLockHandle> {
    const workspace = assertName("workspaceLock", name);
    const key = workspaceLockKey(workspace);
    const ttlMs = clampTtl(options.ttlMs);
    const waitMs =
      typeof options.waitMs === "number" && Number.isFinite(options.waitMs)
        ? Math.max(0, options.waitMs)
        : 0;
    const deadline = Date.now() + waitMs;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });

    for (;;) {
      const current = await this.#read(key);
      if (current) {
        const holder = current.record;
        const stale =
          holder.expiresAt <= Date.now() || !isProcessAlive(holder.pid);
        if (!stale) {
          const retryAfter = Math.max(1, holder.expiresAt - Date.now());
          if (Date.now() >= deadline)
            throw workspaceLockedError(workspace, holder, retryAfter);
          const remaining = deadline - Date.now();
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              Math.max(1, Math.min(250, retryAfter, remaining)),
            ),
          );
          continue;
        }
        if (await this.#removeIfUnchanged(key, holder.lockId)) continue;
        // Another process replaced the lock between the read and the unlink.
        continue;
      }

      const fence = await this.#nextFence(key);
      const now = Date.now();
      const record: PersistedLock = {
        lockId: randomUUID(),
        pid: process.pid,
        hostInstanceId: this.#hostInstanceId,
        expiresAt: now + ttlMs,
        fence,
        createdAt: now,
      };
      try {
        await writeFile(this.#path(key), JSON.stringify(record), {
          flag: "wx",
          mode: 0o600,
        });
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        // Lost the creation race; retry the read/cleanup path.
        continue;
      }
      return { ...record, name: workspace };
    }
  }

  async renew(
    lockId: string,
    ttlMs: number = DEFAULT_TTL_MS,
  ): Promise<WorkspaceLockHandle> {
    const id = assertLockId("workspaceRenew", lockId);
    const ttl = clampTtl(ttlMs);
    const found = await this.#find(id);
    if (!found) throw lockLostError(id);
    const { key, record } = found;
    if (record.expiresAt <= Date.now()) {
      await this.#removeIfUnchanged(key, id);
      throw lockLostError(id);
    }
    const renewed: PersistedLock = { ...record, expiresAt: Date.now() + ttl };
    if (!(await this.#writeAtomicIfOwned(key, renewed)))
      throw lockLostError(id);
    return renewed;
  }

  async release(lockId: string): Promise<{ released: boolean }> {
    const id = assertLockId("workspaceUnlock", lockId);
    const found = await this.#find(id);
    if (!found) return { released: false };
    const released = await this.#removeIfUnchanged(found.key, id);
    return { released };
  }

  async list(): Promise<WorkspaceLockRecord[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.directory);
    } catch {
      return [];
    }
    const locks: WorkspaceLockRecord[] = [];
    for (const entry of entries) {
      const match = /^ws-([a-f0-9]{64})\.json$/.exec(entry);
      if (!match) continue;
      const key = match[1];
      const current = await this.#read(key);
      if (!current) continue;
      const holder = current.record;
      if (holder.expiresAt <= Date.now() || !isProcessAlive(holder.pid)) {
        await this.#removeIfUnchanged(key, holder.lockId);
        continue;
      }
      locks.push(holder);
    }
    return locks.sort((left, right) => left.createdAt - right.createdAt);
  }

  async #find(
    lockId: string,
  ): Promise<{ key: string; record: PersistedLock } | undefined> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.directory);
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const match = /^ws-([a-f0-9]{64})\.json$/.exec(entry);
      if (!match) continue;
      const key = match[1];
      const current = await this.#read(key);
      if (current?.record.lockId !== lockId) continue;
      return { key, record: current.record };
    }
    return undefined;
  }
}

function lockLostError(lockId: string): Error & { error_code: string } {
  return Object.assign(
    new Error(`workspace lock ${lockId} expired or was released`),
    { error_code: "EGO_LOCK_LOST" },
  );
}
