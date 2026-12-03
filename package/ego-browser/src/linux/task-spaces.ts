// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { randomUUID } from "node:crypto";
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
      ...(options?.bundleId ? { bundleId: String(options.bundleId) } : {}),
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
}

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
  const pick = (key: keyof typeof caps) => {
    const value = positiveNumber(input?.[key]);
    return value === undefined ? caps[key] : Math.min(value, caps[key]);
  };
  return {
    tabs: Math.max(1, Math.floor(pick("tabs"))),
    memoryBytes: pick("memoryBytes"),
    downloadBytes: pick("downloadBytes"),
    taskMs: pick("taskMs"),
    idleMs: pick("idleMs"),
  };
}
