// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { CdpCall } from "./bridge.js";
import { listProfileDirs } from "./profiles.js";
import { resolvePersistAuthKey } from "./space-auth.js";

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
  persistAuth?: string;
  shellPartitionBacked?: boolean;
  quota: {
    tabs: number;
    memoryBytes: number;
    downloadBytes: number;
    taskMs: number;
    idleMs: number;
  };
  lockIds: string[];
};

export type LinuxTaskSpacesOptions = {
  useShellPartitions?: () => boolean;
};

/** Owned by the host process, so CLI rounds share both contexts and ownership. */
export class LinuxTaskSpaces {
  private nextId = Date.now() * 1000;
  private spaces = new Map<number, TaskSpace>();
  private useShellPartitions?: () => boolean;
  constructor(
    private cdp: CdpCall,
    options: LinuxTaskSpacesOptions = {},
  ) {
    this.useShellPartitions = options.useShellPartitions;
  }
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
  /** Re-key a shell-partition-backed ephemeral space to Electron's real BrowserContext GUID. */
  bindBrowserContextId(spaceId: number, realContextId: string): boolean {
    const next = typeof realContextId === "string" ? realContextId.trim() : "";
    if (!next) return false;
    const space = this.spaces.get(spaceId);
    if (!space || space.isolation !== "ephemeral") return false;
    if (space.browserContextId === next) return false;
    const existing = this.findByContext(next);
    if (existing && existing.id !== spaceId) return false;
    space.browserContextId = next;
    return true;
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
    const id = ++this.nextId;
    const shellPartitionBacked =
      isolation === "ephemeral" && Boolean(this.useShellPartitions?.());
    let browserContextId = "";
    if (isolation === "ephemeral") {
      if (shellPartitionBacked) {
        browserContextId = `cairn-shell-ephemeral-${id}`;
      } else {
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
    }
    const quota = normalizeQuota(options?.quota);
    const bundleId = options?.bundleId || options?.cookieBundleId;
    const resolvedAuth = resolvePersistAuthKey(name, options?.persistAuth);
    const space: TaskSpace = {
      id,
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
      ...(shellPartitionBacked ? { shellPartitionBacked: true } : {}),
      ...(bundleId ? { bundleId: String(bundleId) } : {}),
      ...(options?.chromeId ? { chromeId: String(options.chromeId) } : {}),
      ...(resolvedAuth ? { persistAuth: resolvedAuth.authKey } : {}),
      quota,
      lockIds: [],
    };
    this.spaces.set(space.id, space);
    return { ...space };
  }
  async closeTaskSpace(id: number) {
    const space = this.require(id);
    const shellBacked =
      space.shellPartitionBacked === true ||
      Boolean(this.useShellPartitions?.());
    if (space.isolation === "ephemeral" && !shellBacked)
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
  setOwnership(id: number, ownership: TaskSpace["ownership"]): TaskSpace {
    const space = this.require(id, false);
    space.ownership = ownership;
    return { ...space };
  }
  upsertUserSpace(space: TaskSpace): TaskSpace {
    const existing = this.spaces.get(space.id);
    if (existing) return { ...existing };
    this.spaces.set(space.id, { ...space });
    return { ...space };
  }
  deleteSpace(id: number): boolean {
    return this.spaces.delete(id);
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

export const DEFAULT_SPACE_IDLE_TTL_MS = 30 * 60_000;

export type ReclaimableTab = {
  tabId?: string;
  id?: string;
  active?: boolean;
  lastUsedAt: number;
  ownership?: "agent" | "user" | "agentDelegatedToUser";
  activeLease?: boolean;
  unsavedDraft?: boolean;
  activeDownload?: boolean;
  disposable?: boolean;
  editState?: "clean" | "dirty" | "unknown";
};

export type IdleSpaceCandidate = {
  id: number;
  ownership: "agent" | "user" | "agentDelegatedToUser";
  lastActivityAt: number;
  activeLease?: boolean;
  unsavedDraft?: boolean;
  activeDownload?: boolean;
  disposable?: boolean;
  editState?: "clean" | "dirty" | "unknown";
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

export const ELASTIC_MAX_TABS_CEILING = 24;
export const DEFAULT_MATRIX_MAX_SPACES = 32;
export const MAX_MATRIX_SPACES_CEILING = 64;

export type NormalizeQuotaOptions = {
  maxTabsCap?: number;
};

export type ElasticTabDecision = {
  effectiveMaxTabs: number;
  baseMaxTabs: number;
  memoryRatio: number | null;
  band: "healthy" | "warm" | "pressure";
  shouldSpillover: boolean;
  shouldReclaim: boolean;
};

export type DiscoveredProfile = {
  id: string;
  name: string;
  isDefault: boolean;
  kind: "default" | "profile";
  createdAt?: number;
};

export type ProfileSpaceMatrixSlot = {
  profileId: string;
  spaceName: string;
  slotIndex: number;
  isolation: "shared" | "profile";
  quota: ReturnType<typeof normalizeQuota>;
};

export type ProfileSpaceMatrixPlan = {
  slots: ProfileSpaceMatrixSlot[];
  totalSpaces: number;
  truncated: boolean;
};

export type SpilloverSpaceCandidate = {
  id: number;
  profileId: string;
  tabCount: number;
  effectiveMaxTabs: number;
};

export type TabSpilloverPlan = {
  action: "reuse" | "spillover_existing" | "spillover_new";
  spaceId?: number;
  reason: string;
};

function positiveNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

/** Host caps are authoritative; callers may only lower them. */
export function normalizeQuota(input: any = {}, opts?: NormalizeQuotaOptions) {
  const requestedCap = positiveNumber(opts?.maxTabsCap);
  const tabsCap =
    requestedCap !== undefined
      ? Math.min(
          ELASTIC_MAX_TABS_CEILING,
          Math.max(1, Math.floor(requestedCap)),
        )
      : 8;
  const caps = {
    tabs: tabsCap,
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

/** Compute effective per-space tab limit from PSS memory ratio without breaching base quota. */
export function resolveElasticTabLimit(
  quota: { tabs: number; memoryBytes: number },
  memoryUsageBytes: number | null,
  opts?: { elasticMaxTabs?: number; currentTabs?: number },
): ElasticTabDecision {
  const rawBase = positiveNumber(quota?.tabs);
  const baseMaxTabs = Math.min(
    ELASTIC_MAX_TABS_CEILING,
    Math.max(1, Math.floor(rawBase ?? 8)),
  );
  const rawElastic = positiveNumber(opts?.elasticMaxTabs);
  const elasticMaxTabs = rawElastic !== undefined ? Math.floor(rawElastic) : 16;
  const elasticCap = Math.min(
    ELASTIC_MAX_TABS_CEILING,
    Math.max(baseMaxTabs, elasticMaxTabs),
  );

  const memoryRatio =
    memoryUsageBytes !== null &&
    Number.isFinite(memoryUsageBytes) &&
    memoryUsageBytes >= 0 &&
    Number.isFinite(quota?.memoryBytes) &&
    quota.memoryBytes > 0
      ? memoryUsageBytes / quota.memoryBytes
      : null;

  let band: ElasticTabDecision["band"];
  let effectiveMaxTabs: number;
  let shouldReclaim = false;

  if (memoryRatio === null || memoryRatio < 0.65) {
    band = "healthy";
    effectiveMaxTabs = elasticCap;
  } else if (memoryRatio < 0.85) {
    band = "warm";
    effectiveMaxTabs = Math.max(baseMaxTabs, Math.min(elasticCap, 12));
  } else {
    band = "pressure";
    effectiveMaxTabs = baseMaxTabs;
    shouldReclaim = true;
  }

  const currentTabs =
    Number.isFinite(opts?.currentTabs) && (opts?.currentTabs as number) >= 0
      ? Math.floor(opts!.currentTabs as number)
      : 0;
  const shouldSpillover =
    currentTabs >= effectiveMaxTabs ||
    (band === "pressure" && currentTabs >= baseMaxTabs);

  return {
    effectiveMaxTabs,
    baseMaxTabs,
    memoryRatio,
    band,
    shouldSpillover,
    shouldReclaim,
  };
}

/** List Default at index 0 plus sorted on-disk profiles; never throws on missing root. */
export async function discoverProfiles(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ profiles: DiscoveredProfile[] }> {
  const defaultProfile: DiscoveredProfile = {
    id: "Default",
    name: "Isolated Linux sessions",
    isDefault: true,
    kind: "default",
  };
  let diskProfiles: Awaited<ReturnType<typeof listProfileDirs>> = [];
  try {
    diskProfiles = await listProfileDirs(env);
  } catch {
    diskProfiles = [];
  }
  const extra: DiscoveredProfile[] = diskProfiles
    .filter((profile) => profile.id.toLowerCase() !== "default")
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((profile) => ({
      id: profile.id,
      name: profile.name,
      isDefault: false,
      kind: "profile" as const,
      createdAt: profile.createdAt,
    }));
  return {
    profiles: [defaultProfile, ...extra],
  };
}

/** Build a deterministic profile-by-space allocation matrix capped at maxTotalSpaces. */
export function planProfileSpaceMatrix(input: {
  profiles: readonly string[];
  spacesPerProfile: number;
  maxTotalSpaces?: number;
  tabsPerSpace?: number;
}): ProfileSpaceMatrixPlan {
  if (!input || !Array.isArray(input.profiles)) {
    invalid("Expected profiles array");
  }
  if (!Number.isInteger(input.spacesPerProfile) || input.spacesPerProfile < 1) {
    invalid("Expected spacesPerProfile to be an integer >= 1");
  }

  let maxTotalSpaces = DEFAULT_MATRIX_MAX_SPACES;
  if (input.maxTotalSpaces !== undefined) {
    if (
      !Number.isFinite(input.maxTotalSpaces) ||
      Math.floor(input.maxTotalSpaces) < 1
    ) {
      invalid("Expected maxTotalSpaces to be >= 1");
    }
    maxTotalSpaces = Math.min(
      MAX_MATRIX_SPACES_CEILING,
      Math.floor(input.maxTotalSpaces),
    );
  }

  const seen = new Set<string>();
  const uniqueProfiles: string[] = [];
  for (const raw of input.profiles) {
    if (typeof raw !== "string") {
      invalid("Expected profile ids to be strings");
    }
    const id = raw.trim();
    if (!id) {
      invalid("Expected non-empty profile ids");
    }
    if (seen.has(id)) continue;
    seen.add(id);
    uniqueProfiles.push(id);
  }

  const validTabsPerSpace = positiveNumber(input.tabsPerSpace);
  const quota =
    validTabsPerSpace !== undefined
      ? normalizeQuota(
          { tabs: validTabsPerSpace },
          { maxTabsCap: ELASTIC_MAX_TABS_CEILING },
        )
      : normalizeQuota();

  const demand = uniqueProfiles.length * input.spacesPerProfile;
  const slots: ProfileSpaceMatrixSlot[] = [];

  for (const profileId of uniqueProfiles) {
    const isolation = profileId === "Default" ? "shared" : "profile";
    for (
      let slotIndex = 0;
      slotIndex < input.spacesPerProfile;
      slotIndex += 1
    ) {
      if (slots.length >= maxTotalSpaces) break;
      slots.push({
        profileId,
        spaceName: `${profileId}-space-${slotIndex + 1}`,
        slotIndex,
        isolation,
        quota: { ...quota },
      });
    }
    if (slots.length >= maxTotalSpaces) break;
  }

  return {
    slots,
    totalSpaces: slots.length,
    truncated: demand > maxTotalSpaces,
  };
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Reuse target space when under effectiveMaxTabs, else spill over to least-loaded same-profile sibling or request a new space. */
export function planTabSpillover(
  spaces: readonly SpilloverSpaceCandidate[],
  targetSpaceId: number,
): TabSpilloverPlan {
  if (!Array.isArray(spaces) || !Number.isFinite(targetSpaceId)) {
    return {
      action: "spillover_new",
      reason: "target_space_not_found",
    };
  }
  const target = spaces.find((space) => space && space.id === targetSpaceId);
  if (!target) {
    return {
      action: "spillover_new",
      reason: "target_space_not_found",
    };
  }
  if (finiteOrZero(target.tabCount) < finiteOrZero(target.effectiveMaxTabs)) {
    return {
      action: "reuse",
      spaceId: target.id,
      reason: "target_has_headroom",
    };
  }

  const siblings = spaces
    .filter(
      (space) =>
        space &&
        space.id !== target.id &&
        space.profileId === target.profileId &&
        finiteOrZero(space.tabCount) < finiteOrZero(space.effectiveMaxTabs),
    )
    .sort((a, b) => {
      const countA = finiteOrZero(a.tabCount);
      const countB = finiteOrZero(b.tabCount);
      if (countA !== countB) return countA - countB;
      const headroomA = finiteOrZero(a.effectiveMaxTabs) - countA;
      const headroomB = finiteOrZero(b.effectiveMaxTabs) - countB;
      if (headroomA !== headroomB) return headroomB - headroomA;
      return a.id - b.id;
    });

  if (siblings.length > 0) {
    return {
      action: "spillover_existing",
      spaceId: siblings[0].id,
      reason: "same_profile_sibling_has_headroom",
    };
  }

  return {
    action: "spillover_new",
    reason: "no_same_profile_headroom",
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

function isProtectedFromReclaim(item: {
  ownership?: "agent" | "user" | "agentDelegatedToUser";
  activeLease?: boolean;
  unsavedDraft?: boolean;
  activeDownload?: boolean;
  disposable?: boolean;
  editState?: "clean" | "dirty" | "unknown";
}): boolean {
  try {
    if (!item || typeof item !== "object") return true;
    if (
      item.ownership === "user" ||
      item.ownership === "agentDelegatedToUser"
    ) {
      return true;
    }
    if (item.activeLease === true) return true;
    if (item.unsavedDraft === true) return true;
    if (item.activeDownload === true) return true;
    if (item.disposable === false) return true;
    if (item.editState === "dirty" || item.editState === "unknown") return true;
    return false;
  } catch {
    // Fail-closed: if inspecting protection flags throws, preserve the item.
    return true;
  }
}

/**
 * Select explicitly disposable agent-owned spaces whose monotonic idle duration
 * exceeds the configured TTL (default 30 min). User-owned, leased, draft,
 * downloading, non-disposable, or unknown-edit-state spaces are always preserved.
 * After a daemon restart, callers must withhold reclaiming until fresh activity
 * establishes a new monotonic baseline.
 */
export function selectIdleReclaimableSpaces(
  spaces: readonly IdleSpaceCandidate[],
  nowMs: number,
  idleTtlMs: number = DEFAULT_SPACE_IDLE_TTL_MS,
): number[] {
  if (!Array.isArray(spaces) || spaces.length === 0) return [];
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(idleTtlMs) ||
    idleTtlMs <= 0
  ) {
    return [];
  }
  const seenIds = new Set<number>();
  const eligible: Array<{ id: number; lastActivityAt: number }> = [];
  for (const space of spaces) {
    if (!space || typeof space !== "object") continue;
    if (!Number.isSafeInteger(space.id) || space.id <= 0) continue;
    if (seenIds.has(space.id)) continue;
    if (isProtectedFromReclaim(space)) continue;
    if (space.ownership !== "agent") continue;
    if (space.disposable !== true) continue;
    if (!Number.isFinite(space.lastActivityAt)) continue;
    // Reject clock rollback rather than miscomputing elapsed idle time.
    const elapsed = nowMs - space.lastActivityAt;
    if (elapsed < 0 || elapsed < idleTtlMs) continue;
    seenIds.add(space.id);
    eligible.push({ id: space.id, lastActivityAt: space.lastActivityAt });
  }
  eligible.sort((a, b) => a.lastActivityAt - b.lastActivityAt || a.id - b.id);
  return eligible.map((s) => s.id);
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
    if (isProtectedFromReclaim(tab)) continue;
    const tabId =
      typeof tab.tabId === "string" && tab.tabId
        ? tab.tabId
        : typeof tab.id === "string" && tab.id
          ? tab.id
          : "";
    if (!tabId) continue;
    if (!Number.isFinite(tab.lastUsedAt)) continue;
    const elapsed = nowMs - tab.lastUsedAt;
    if (elapsed < 0 || elapsed < idleMs) continue;
    candidates.push({ tabId, lastUsedAt: tab.lastUsedAt });
  }
  candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  return candidates.slice(0, maxReclaim).map((c) => c.tabId);
}
