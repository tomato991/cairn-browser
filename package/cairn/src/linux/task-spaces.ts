// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { CdpCall } from "./bridge.js";

export function egoError(
  error_code: string,
  message: string,
): Error & { error_code: string } {
  return Object.assign(new Error(message), { error_code });
}
export function invalid(message: string): never {
  throw Object.assign(new TypeError(message), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
}
export type TaskSpace = {
  id: number;
  taskId: string;
  name: string;
  ownership: "agent" | "user" | "agentDelegatedToUser";
  createdBy: string;
  browserContextId: string;
  profileId: string;
  profileName: string;
  createdAt: number;
  isolation: "ephemeral" | "shared" | "profile";
  instanceId: string;
  bundleId?: string;
  chromeId?: string;
  quota: {
    tabs: number;
    memoryBytes: number;
    downloadBytes: number;
    taskMs: number;
    idleMs: number;
  };
  lockIds: string[];
};

/** Owned by the host process, so CLI rounds share both contexts and ownership. */
export class LinuxTaskSpaces {
  private nextId = Date.now() * 1000;
  private spaces = new Map<number, TaskSpace>();
  constructor(private cdp: CdpCall) {}
  setCdp(cdp: CdpCall): void {
    this.cdp = cdp;
  }

  listProfiles() {
    return {
      profiles: [
        { id: "Default", name: "Isolated Linux sessions", isDefault: true },
      ],
    };
  }
  async listTaskSpaces() {
    return { taskSpaces: this.snapshot() };
  }
  snapshot(): TaskSpace[] {
    return [...this.spaces.values()].map((s) => ({ ...s }));
  }
  restore(spaces: TaskSpace[], nextId: number): void {
    this.spaces.clear();
    for (const space of spaces) this.spaces.set(space.id, { ...space });
    this.nextId = Math.max(
      Number.isFinite(nextId) ? nextId : 0,
      Date.now() * 1000,
    );
  }
  setNextId(nextId: number): void {
    this.nextId = Math.max(
      Number.isFinite(nextId) ? nextId : 0,
      Date.now() * 1000,
    );
  }
  setContext(id: number, browserContextId: string): void {
    const space = this.require(id, false);
    space.browserContextId = browserContextId;
  }
  currentNextId(): number {
    return this.nextId;
  }
  findByContext(browserContextId: string): TaskSpace | undefined {
    for (const space of this.spaces.values())
      if (space.browserContextId === browserContextId) return space;
    return undefined;
  }
  require(id: number | null, agent = true): TaskSpace {
    if (id == null)
      throw egoError("EGO_TASK_SPACE_NOT_SELECTED", "Task space not selected");
    const space = this.spaces.get(id);
    if (!space)
      throw egoError("EGO_TASK_SPACE_NOT_FOUND", `Task space not found: ${id}`);
    if (agent && space.ownership !== "agent")
      throw egoError("EGO_TASK_SPACE_USER_IN_CONTROL", "manual_takeover");
    return space;
  }
  async createTaskSpace(name: string, profileId?: string, options: any = {}) {
    if (
      typeof name !== "string" ||
      !name.trim() ||
      (profileId !== undefined && typeof profileId !== "string")
    )
      invalid("Expected a non-empty name and optional profile id");
    if (
      profileId &&
      !["default", "Default"].includes(profileId) &&
      options?.isolation !== "profile"
    )
      throw egoError(
        "EGO_PROFILE_NOT_FOUND",
        `Profile not found: ${profileId}`,
      );
    const isolation =
      options?.isolation === "shared" || options?.isolation === "profile"
        ? options.isolation
        : "ephemeral";
    let browserContextId = "";
    if (isolation === "ephemeral") {
      const created = await this.cdp("Target.createBrowserContext", {
        disposeOnDetach: false,
      });
      browserContextId = created.browserContextId;
      if (!browserContextId)
        throw egoError(
          "EGO_BROWSER_UNAVAILABLE",
          "Browser did not create an isolated context",
        );
    }
    const quota = normalizeQuota(options?.quota);
    const bundleId = options?.bundleId || options?.cookieBundleId;
    const space: TaskSpace = {
      id: ++this.nextId,
      taskId: name,
      name,
      ownership: "agent",
      createdBy: "agent",
      browserContextId,
      profileId: String(options?.profileId || "Default"),
      profileName: String(options?.profileName || "Isolated Linux sessions"),
      createdAt: Date.now(),
      isolation,
      instanceId: randomUUID(),
      ...(bundleId ? { bundleId: String(bundleId) } : {}),
      ...(options?.chromeId ? { chromeId: String(options.chromeId) } : {}),
      quota,
      lockIds: [],
    };
    this.spaces.set(space.id, space);
    return { ...space };
  }
  async closeTaskSpace(id: number) {
    const space = this.require(id);
    if (space.isolation === "ephemeral")
      await this.cdp("Target.disposeBrowserContext", {
        browserContextId: space.browserContextId,
      });
    this.spaces.delete(id);
    return `${id} task space closed.`;
  }
  async completeTaskSpace(id: number) {
    const space = this.require(id);
    space.ownership = "user";
    return `${id} task space completed.`;
  }
  claimTaskSpace(id: number, name?: string) {
    const space = this.require(id, false);
    if (name !== undefined) {
      if (typeof name !== "string" || !name.trim())
        invalid("Expected a non-empty name");
      space.name = space.taskId = name;
    }
    space.ownership = "agent";
    return { ...space };
  }
  handOffTaskSpace(id: number) {
    this.require(id).ownership = "agentDelegatedToUser";
    return `${id} handed off to user.`;
  }
  takeOverTaskSpace(id: number) {
    const space = this.require(id, false);
    if (space.ownership === "user")
      throw egoError(
        "EGO_TASK_SPACE_USER_IN_CONTROL",
        "Completed tasks must be explicitly claimed before reuse",
      );
    space.ownership = "agent";
    return `${id} taken over by agent.`;
  }
  async reclaimIdleBackgroundTabs(
    spaceId: number,
    opts: ReclaimSpaceTabsOptions = {},
  ): Promise<ReclaimTabsResult> {
    const space = this.require(spaceId, false);
    const memoryQuotaBytes = space.quota.memoryBytes;
    const pssBytes = opts.pids
      ? await readProcessTreePssBytes(opts.pids, opts.readProcFile)
      : null;
    const source: "pss" | "declared" = pssBytes !== null ? "pss" : "declared";
    const declared = Number.isFinite(opts.declaredMemoryBytes)
      ? (opts.declaredMemoryBytes as number)
      : Number.isFinite(opts.memoryUsageBytes)
        ? (opts.memoryUsageBytes as number)
        : 0;
    const memoryUsageBytes =
      pssBytes !== null ? pssBytes : Math.max(0, declared);
    const ratio =
      memoryQuotaBytes > 0 ? memoryUsageBytes / memoryQuotaBytes : 0;
    const nowMs = Number.isFinite(opts.nowMs)
      ? (opts.nowMs as number)
      : Date.now();
    const selected = selectReclaimableBackgroundTabs(
      opts.tabs ?? [],
      memoryUsageBytes,
      memoryQuotaBytes,
      nowMs,
      {
        memoryRatio: opts.memoryRatio,
        idleMs: opts.idleMs,
        minTabs: opts.minTabs,
      },
    );
    const reclaimedTabIds: string[] = [];
    if (opts.closeTab) {
      for (const tabId of selected) {
        try {
          await opts.closeTab(tabId);
          reclaimedTabIds.push(tabId);
        } catch {
          // Ignore individual close failures so remaining idle tabs still reclaim.
        }
      }
    } else {
      reclaimedTabIds.push(...selected);
    }
    return {
      reclaimedTabIds,
      memoryUsageBytes,
      memoryQuotaBytes,
      ratio,
      source,
    };
  }
}

export type ProcFileReader = (path: string) => Promise<string>;

export type ReclaimableTab = {
  tabId?: string;
  id?: string;
  active?: boolean;
  lastUsedAt: number;
};

export type ReclaimTabOptions = {
  memoryRatio?: number;
  idleMs?: number;
  minTabs?: number;
};

export type ReclaimSpaceTabsOptions = ReclaimTabOptions & {
  tabs?: readonly ReclaimableTab[];
  pids?: Iterable<number>;
  declaredMemoryBytes?: number;
  memoryUsageBytes?: number;
  readProcFile?: ProcFileReader;
  nowMs?: number;
  closeTab?: (tabId: string) => Promise<unknown> | unknown;
};

export type ReclaimTabsResult = {
  reclaimedTabIds: string[];
  memoryUsageBytes: number;
  memoryQuotaBytes: number;
  ratio: number;
  source: "pss" | "declared";
};

function positiveNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

/** Host caps are authoritative; callers may only lower them. */
export function normalizeQuota(input: any = {}) {
  const caps = {
    tabs: 8,
    memoryBytes: 1024 * 1024 * 1024,
    downloadBytes: 500 * 1024 * 1024,
    taskMs: 30 * 60_000,
    idleMs: 10 * 60_000,
  };
  const pick = (key: keyof typeof caps, alias?: string) => {
    const primary = positiveNumber(input?.[key]);
    const fallback = alias ? positiveNumber(input?.[alias]) : undefined;
    const value = primary ?? fallback;
    return value === undefined ? caps[key] : Math.min(value, caps[key]);
  };
  return {
    tabs: Math.max(1, Math.floor(pick("tabs", "maxTabs"))),
    memoryBytes: pick("memoryBytes", "maxMemoryBytes"),
    downloadBytes: pick("downloadBytes", "maxDownloadBytes"),
    taskMs: pick("taskMs", "maxDurationMs"),
    idleMs: pick("idleMs"),
  };
}

/** Read real Linux PSS memory (bytes) from `/proc/<pid>/smaps_rollup`; returns null on non-Linux or read error. */
export async function readProcessPssBytes(
  pid: number,
  readProcFile?: ProcFileReader,
): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!readProcFile && process.platform !== "linux") return null;
  const reader = readProcFile ?? ((path: string) => readFile(path, "utf8"));
  try {
    const content = await reader(`/proc/${pid}/smaps_rollup`);
    if (typeof content !== "string") return null;
    const match = /^Pss:\s+(\d+)\s+kB\b/m.exec(content);
    if (!match) return null;
    const kb = Number(match[1]);
    return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

/** Sum PSS across unique valid PIDs; returns null if no PID yields a valid PSS reading. */
export async function readProcessTreePssBytes(
  pids: Iterable<number>,
  readProcFile?: ProcFileReader,
): Promise<number | null> {
  const uniquePids = new Set<number>();
  for (const pid of pids ?? []) {
    if (Number.isInteger(pid) && pid > 0) uniquePids.add(pid);
  }
  if (uniquePids.size === 0) return null;
  const readings = await Promise.all(
    [...uniquePids].map((pid) => readProcessPssBytes(pid, readProcFile)),
  );
  let total = 0;
  let count = 0;
  for (const bytes of readings) {
    if (bytes !== null) {
      total += bytes;
      count += 1;
    }
  }
  return count > 0 ? total : null;
}

/** Select oldest idle background tab IDs when memory usage reaches the reclaim threshold (default 120% / 60s). */
export function selectReclaimableBackgroundTabs(
  tabs: readonly ReclaimableTab[],
  memoryUsageBytes: number,
  memoryQuotaBytes: number,
  nowMs: number,
  opts: ReclaimTabOptions = {},
): string[] {
  if (!Array.isArray(tabs) || tabs.length === 0) return [];
  if (!Number.isFinite(memoryQuotaBytes) || memoryQuotaBytes <= 0) return [];
  if (!Number.isFinite(memoryUsageBytes)) return [];
  const memoryRatio =
    Number.isFinite(opts.memoryRatio) && (opts.memoryRatio as number) > 0
      ? (opts.memoryRatio as number)
      : 1.2;
  if (memoryUsageBytes < memoryQuotaBytes * memoryRatio) return [];
  const idleMs =
    Number.isFinite(opts.idleMs) && (opts.idleMs as number) >= 0
      ? (opts.idleMs as number)
      : 60_000;
  const minTabs =
    Number.isFinite(opts.minTabs) && (opts.minTabs as number) >= 0
      ? Math.floor(opts.minTabs as number)
      : 1;
  const maxReclaim = Math.max(0, tabs.length - minTabs);
  if (maxReclaim === 0) return [];
  const candidates: Array<{ tabId: string; lastUsedAt: number }> = [];
  for (const tab of tabs) {
    if (!tab || tab.active) continue;
    const tabId =
      typeof tab.tabId === "string" && tab.tabId
        ? tab.tabId
        : typeof tab.id === "string" && tab.id
          ? tab.id
          : "";
    if (!tabId) continue;
    if (!Number.isFinite(tab.lastUsedAt)) continue;
    if (nowMs - tab.lastUsedAt < idleMs) continue;
    candidates.push({ tabId, lastUsedAt: tab.lastUsedAt });
  }
  candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  return candidates.slice(0, maxReclaim).map((c) => c.tabId);
}
