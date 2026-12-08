// Durable Linux-host task-space state for crash recovery. Writes are atomic
// (tmp + fsync + rename), debounced, and validated on load. No cookies, form
// state, response bodies or logs are stored.

import { randomBytes } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { homeUrl } from "./assets.js";

export const STATE_VERSION = 1;
export const MAX_STATE_BYTES = 1024 * 1024;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEBOUNCE_MS = 300;
const MAX_DEBOUNCE_MS = 2000;
let nextTmpSeq = 0;

export type PersistedTab = {
  ordinal: number;
  targetId: string;
  url: string;
  title: string;
  openerOrdinal?: number;
};

export type PersistedSpace = {
  id: number;
  name: string;
  ownership: "agent" | "user" | "agentDelegatedToUser";
  createdBy: string;
  profileId: string;
  profileName: string;
  createdAt: number;
  isolation?: "ephemeral" | "shared" | "profile";
  instanceId?: string;
  bundleId?: string;
  chromeId?: string;
  persistAuth?: string;
  quota?: {
    tabs: number;
    memoryBytes: number;
    downloadBytes: number;
    taskMs: number;
    idleMs: number;
  };
  lockIds?: string[];
  epoch: number;
  activeOrdinal?: number;
  tabs: PersistedTab[];
  degraded?: { reason: string; failedOrdinals: number[] };
};

export type PersistedState = {
  version: number;
  hostInstanceId: string;
  generation: number;
  tier: string;
  nextId: number;
  savedAt: number;
  counters: Record<string, number>;
  restartTimestamps?: number[];
  spaces: PersistedSpace[];
};

function safeUrl(value: unknown, home?: string): string {
  const text = String(value ?? "").slice(0, 2048);
  if (text === "about:blank" || /^https?:\/\//i.test(text)) return text;
  // The bundled home page is the only file: URL worth restoring; its query
  // carries the telemetry and the resolved theme across a host restart.
  if (home) {
    try {
      const target = new URL(text);
      const base = new URL(home);
      if (
        target.protocol === "file:" &&
        target.host === base.host &&
        target.pathname === base.pathname &&
        base.pathname.endsWith("/home.html")
      ) {
        target.hash = "";
        return target.href;
      }
    } catch {}
  }
  return "about:blank";
}

function validSpace(value: any): value is PersistedSpace {
  if (!value || typeof value !== "object") return false;
  if (!Number.isInteger(value.id) || value.id <= 0) return false;
  if (typeof value.name !== "string" || !value.name) return false;
  if (!["agent", "user", "agentDelegatedToUser"].includes(value.ownership))
    return false;
  if (
    value.persistAuth !== undefined &&
    (typeof value.persistAuth !== "string" || !value.persistAuth)
  )
    return false;
  if (!Number.isInteger(value.epoch) || value.epoch < 0) return false;
  if (!Array.isArray(value.tabs)) return false;
  return value.tabs.every(
    (tab: any) =>
      Number.isInteger(tab?.ordinal) &&
      tab.ordinal > 0 &&
      typeof tab?.targetId === "string" &&
      typeof tab?.url === "string",
  );
}

export function validateState(
  value: unknown,
  now = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  home = homeUrl(),
): PersistedState {
  const state = value as PersistedState;
  if (!state || typeof state !== "object")
    throw new Error("state is not an object");
  if (state.version !== STATE_VERSION)
    throw new Error(`unsupported state version: ${String(state.version)}`);
  if (typeof state.hostInstanceId !== "string" || !state.hostInstanceId)
    throw new Error("state hostInstanceId is invalid");
  if (!Number.isInteger(state.generation) || state.generation < 0)
    throw new Error("state generation is invalid");
  if (!Number.isInteger(state.nextId) || state.nextId <= 0)
    throw new Error("state nextId is invalid");
  if (!Number.isFinite(state.savedAt) || now - state.savedAt > ttlMs)
    throw new Error("state is expired");
  if (!Array.isArray(state.spaces) || state.spaces.length > 8)
    throw new Error("state spaces are invalid");
  for (const space of state.spaces) {
    if (!validSpace(space)) throw new Error("state contains an invalid space");
    if (space.tabs.length > 20) throw new Error("state contains too many tabs");
    for (const tab of space.tabs) tab.url = safeUrl(tab.url, home);
  }
  return state;
}

export class SpaceStore {
  readonly directory: string;
  readonly file: string;
  readonly quarantineFile: string;
  private timer?: NodeJS.Timeout;
  private firstTimer?: NodeJS.Timeout;
  private pending?: PersistedState;
  private writePromise?: Promise<void>;
  private closed = false;
  private lastWrite = 0;

  constructor(directory: string) {
    this.directory = directory;
    this.file = join(directory, "spaces.json");
    this.quarantineFile = join(directory, "spaces.json.quarantine");
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = undefined;
    this.firstTimer = undefined;
  }

  /** Load and validate; invalid/expired files are quarantined. */
  async load(
    options: { now?: number; ttlMs?: number } = {},
  ): Promise<PersistedState | undefined> {
    let info;
    try {
      info = await lstat(this.file);
    } catch {
      return undefined;
    }
    try {
      if (!info.isFile() || info.isSymbolicLink())
        throw new Error("state file is not a regular file");
      if (info.uid !== process.getuid())
        throw new Error("state file owner mismatch");
      if (info.size > MAX_STATE_BYTES)
        throw new Error("state file is too large");
      const raw = await readFile(this.file, "utf8");
      return validateState(
        JSON.parse(raw),
        options.now ?? Date.now(),
        options.ttlMs ?? DEFAULT_TTL_MS,
      );
    } catch (error) {
      await this.quarantine(error as Error);
      return undefined;
    }
  }

  /** Debounced save: coalesce 300ms, force a write after 2s of churn. */
  schedule(state: PersistedState): void {
    if (this.closed) return;
    this.pending = state;
    if (!this.firstTimer) {
      this.firstTimer = setTimeout(
        () => void this.flush().catch(() => {}),
        MAX_DEBOUNCE_MS,
      );
      this.firstTimer.unref?.();
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.flush().catch(() => {}),
      DEBOUNCE_MS,
    );
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    this.clearTimers();
    if (this.closed) {
      this.pending = undefined;
      if (this.writePromise) await this.writePromise.catch(() => {});
      return;
    }
    while (this.pending || this.writePromise) {
      if (this.writePromise) {
        await this.writePromise;
        continue;
      }
      const state = this.pending;
      this.pending = undefined;
      if (!state) break;
      this.writePromise = this.write(state)
        .then(() => {
          this.lastWrite = Date.now();
        })
        .finally(() => {
          this.writePromise = undefined;
        });
      await this.writePromise;
    }
  }

  private async write(state: PersistedState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.${++nextTmpSeq}.${randomBytes(4).toString("hex")}.tmp`;
    const payload = `${JSON.stringify({ ...state, savedAt: Date.now() })}\n`;
    if (Buffer.byteLength(payload, "utf8") > MAX_STATE_BYTES)
      throw new Error("state too large to persist");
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

  async quarantine(error?: Error): Promise<void> {
    try {
      await rename(this.file, this.quarantineFile);
    } catch {}
    if (error)
      await appendFile(
        join(this.directory, "supervisor.log"),
        `${JSON.stringify({
          ts: new Date().toISOString(),
          event: "quarantine",
          reason: error.message,
        })}\n`,
      ).catch(() => {});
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

  get idleMs(): number {
    return Date.now() - this.lastWrite;
  }
}
