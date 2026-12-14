// MCP tool runtime: lazy browser/host connection, current space/page state,
// per-space serialization and the tool action handlers.

import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import {
  claimTaskSpace,
  listTaskSpaces,
  taskSpace,
  takeOverTaskSpace,
} from "../helpers.js";
import { runtimeStateDir } from "../env.js";
import { redactEntry } from "../security/audit.js";
import { auditMcpCall } from "../browser-runtime.js";
import {
  closeLinuxClient,
  installEgoLinux,
  isLinuxEgoInstalled,
  linuxHostStatus,
  openLinuxWindow,
  stopLinuxHost,
} from "../linux/index.js";
import { connectHost } from "../linux/client.js";
import {
  compilePlaybook,
  getActionHistory,
  getDefaultPlaybookStore,
  toPlaybookSummary,
} from "../agent-os/index.js";
import {
  getDefaultCausalPlaybookStore,
  runDistilledOrHeal,
  type CausalPlaybookStoreV2Like,
  type EnginePreference,
  type ForkOptions,
  type WriteBarrierMode,
} from "../engine/index.js";
import type { McpCallContext, McpToolCallResult } from "./server.js";
import { handleSkillsMcp } from "../skill-governor/mcp.js";
import { handleSupplyChainMcp } from "../supply-chain/mcp.js";
import { handleThreejsDevtools } from "./threejs-devtools.js";
import { isMcpReadOnly } from "./tools.js";

const APPROVAL_TIMEOUT_MS = 120_000;
const INLINE_SCREENSHOT_LIMIT = 1024 * 1024;

function text(value: unknown): McpToolCallResult {
  return { text: JSON.stringify(value, null, 2) };
}
function untrusted(label: string, value: string): McpToolCallResult {
  return { text: `[untrusted page content]\n${label}\n${value}` };
}
function failure(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): McpToolCallResult {
  return { text: `[${code}] ${message}`, isError: true, ...extra };
}
function asErrorMessage(error: any): string {
  return String(error?.message ?? error).slice(0, 400);
}
function unsupported(action: string, method: string): McpToolCallResult {
  return failure(
    "EGO_UNSUPPORTED",
    `${action} requires host support (ego.${method})\nhint: this host does not implement ${method}; manage profiles outside Cairn or use a host that supports it.`,
  );
}

const BROWSER_ACTIONS = new Set([
  "open",
  "status",
  "close",
  "profile_create",
  "profile_delete",
  "profile_list",
]);
const TASK_SPACE_ACTIONS = new Set([
  "list",
  "use",
  "finish",
  "handoff",
  "claim",
  "takeover",
  "wait_control",
]);
const TAB_ACTIONS = new Set([
  "list",
  "new",
  "close",
  "select",
  "fork",
  "fork_inspect",
  "fork_commit",
  "fork_discard",
]);
const ENGINE_PREFERENCES = new Set<EnginePreference>([
  "auto",
  "fast-http",
  "worker-spa",
  "chrome-cdp",
  "firefox-bidi",
  "remote-cdp",
  "external-proc",
]);
const WRITE_BARRIER_MODES = new Set<WriteBarrierMode>([
  "block",
  "record",
  "allow",
]);
const ISOLATION_TIERS = new Set(["shared", "ephemeral", "profile"]);

export type IsolationTier = "shared" | "ephemeral" | "profile";

export interface TaskSpaceCreationOptions {
  profileId?: string;
  isolation?: IsolationTier;
  cookieBundleId?: string;
  bundleId?: string;
  quota?: Record<string, number>;
  enginePreference?: EnginePreference;
}

const QUOTA_KEY_MAP: ReadonlyArray<readonly [string, string]> = [
  ["maxTabs", "tabs"],
  ["tabs", "tabs"],
  ["maxMemoryBytes", "memoryBytes"],
  ["memoryBytes", "memoryBytes"],
  ["maxDownloadBytes", "downloadBytes"],
  ["downloadBytes", "downloadBytes"],
  ["maxDurationMs", "taskMs"],
  ["taskMs", "taskMs"],
  ["idleMs", "idleMs"],
];

function normalizeQuotaArgs(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const normalized: Record<string, number> = {};
  for (const [sourceKey, targetKey] of QUOTA_KEY_MAP) {
    const value = input[sourceKey];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      normalized[targetKey] = value;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Build taskSpace() creation options from MCP arguments. */
export function creationOptions(
  args: Record<string, unknown>,
): TaskSpaceCreationOptions {
  const options: TaskSpaceCreationOptions = {};
  if (typeof args.profileId === "string" && args.profileId.trim())
    options.profileId = args.profileId;
  if (typeof args.isolation === "string" && ISOLATION_TIERS.has(args.isolation))
    options.isolation = args.isolation as IsolationTier;
  if (typeof args.cookieBundleId === "string" && args.cookieBundleId.trim()) {
    options.cookieBundleId = args.cookieBundleId;
    options.bundleId = args.cookieBundleId;
  }
  const quota = normalizeQuotaArgs(args.quota);
  if (quota) options.quota = quota;
  if (
    typeof args.enginePreference === "string" &&
    ENGINE_PREFERENCES.has(args.enginePreference as EnginePreference)
  )
    options.enginePreference = args.enginePreference as EnginePreference;
  return options;
}

const PRESET_PREDICATES: Record<string, string> = {
  "document-ready": "() => document.readyState !== 'loading'",
  "title-nonempty": "() => document.title.trim().length > 0",
  "body-nonempty":
    "() => Boolean(document.body && document.body.innerText.trim())",
  "url-http":
    "() => location.protocol === 'http:' || location.protocol === 'https:'",
};

function presetPredicate(name: string): (() => boolean) | undefined {
  const source = PRESET_PREDICATES[name];
  return source
    ? (Function(`return (${source})`)() as () => boolean)
    : undefined;
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          const error: any = new Error(`${ms}ms`);
          error.code = "EGO_MCP_NEEDS_CONFIRM";
          error.needsConfirm = "用户未批准";
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pngSize(buffer: Buffer) {
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG")
    return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export interface McpRuntimeCredentialContext {
  playbookId: string;
  origin: string;
  credentialRefs: string[];
}

export type McpCredentialProvider = (
  ctx: McpRuntimeCredentialContext,
) =>
  | Promise<Record<string, unknown> | undefined>
  | Record<string, unknown>
  | undefined;

export interface McpRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  stderr?: { write(chunk: string): unknown };
  causalPlaybookStore?: CausalPlaybookStoreV2Like;
  causalHealRunner?: typeof runDistilledOrHeal;
  credentialProvider?: McpCredentialProvider;
}

interface ForkedPageEntry {
  spaceId: string | number;
  label: string;
  page: any;
  branchId?: string;
  parentLabel?: string;
}

export class McpRuntime {
  private readonly env: NodeJS.ProcessEnv;
  private readonly stderr?: { write(chunk: string): unknown };
  private causalPlaybookStore?: CausalPlaybookStoreV2Like;
  private readonly causalHealRunner: typeof runDistilledOrHeal;
  private readonly credentialProvider?: McpCredentialProvider;
  private ready = false;
  private hostClient: any;
  private space: any;
  private pageLabel?: string;
  private lastOrigin?: string;
  private forkSeq = 0;
  private readonly queues = new Map<string, Promise<unknown>>();
  private supplyChainQueue: Promise<unknown> = Promise.resolve();
  private readonly forkedPages = new Map<string, ForkedPageEntry>();
  private readonly spaceEnginePreferences = new Map<
    string | number,
    EnginePreference
  >();

  constructor(options: McpRuntimeOptions) {
    this.env = options.env ?? process.env;
    this.stderr = options.stderr;
    this.causalPlaybookStore = options.causalPlaybookStore;
    this.causalHealRunner = options.causalHealRunner ?? runDistilledOrHeal;
    this.credentialProvider = options.credentialProvider;
  }

  private getCausalStore(): CausalPlaybookStoreV2Like {
    this.causalPlaybookStore ??= getDefaultCausalPlaybookStore({
      env: this.env,
    });
    return this.causalPlaybookStore;
  }

  private forkKey(spaceId: unknown, label: string): string {
    return `${String(spaceId ?? "default")}:${label}`;
  }

  private async cleanupForkedPages(spaceId?: unknown): Promise<void> {
    const targets = Array.from(this.forkedPages.entries()).filter(
      ([, entry]) =>
        spaceId === undefined || String(entry.spaceId) === String(spaceId),
    );
    for (const [key, entry] of targets) {
      this.forkedPages.delete(key);
      if (this.pageLabel === entry.label) {
        this.pageLabel = entry.parentLabel;
      }
      try {
        if (typeof entry.page?.discardFork === "function") {
          await entry.page.discardFork();
        }
      } catch {}
      try {
        if (typeof entry.page?.close === "function") {
          await entry.page.close();
        }
      } catch {}
    }
  }

  private async detachBorrowedBrowser(): Promise<boolean> {
    const handle = this.hostClient;
    this.hostClient = undefined;
    this.space = undefined;
    this.pageLabel = undefined;
    this.lastOrigin = undefined;
    this.ready = false;
    this.forkedPages.clear();
    this.spaceEnginePreferences.clear();
    try {
      await handle.close();
      return true;
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    if (this.hostClient?.ownedProcess === false) {
      await this.detachBorrowedBrowser();
      return;
    }
    await this.cleanupForkedPages();
    this.spaceEnginePreferences.clear();
    try {
      await this.hostClient?.close?.();
    } catch {}
    try {
      await closeLinuxClient();
    } catch {}
  }

  async reconnect(): Promise<void> {
    this.ready = false;
    await this.ensureReady();
  }

  async audit(entry: {
    tool: string;
    kind: string;
    ok: boolean;
    clientInfo?: Record<string, unknown>;
    params: Record<string, unknown>;
  }): Promise<void> {
    let origin = this.lastOrigin;
    try {
      if (this.space && this.pageLabel)
        origin = await this.space.page(this.pageLabel).url();
    } catch {}
    const spaceId = this.space?.spaceId;
    await auditMcpCall({
      tool: entry.tool,
      kind: entry.kind,
      ok: entry.ok,
      ...(spaceId ? { taskSpace: spaceId } : {}),
      ...(origin ? { origin } : {}),
      ...(entry.clientInfo ? { clientInfo: entry.clientInfo } : {}),
      params: redactEntry(entry.params ?? {}),
    });
  }

  private async ensureReady(): Promise<void> {
    if (this.ready) return;
    await installEgoLinux().catch(() => {});
    if (
      process.platform === "linux" ||
      (process.platform === "darwin" && isLinuxEgoInstalled())
    ) {
      try {
        this.hostClient = await connectHost(true);
      } catch (error) {
        if (!(globalThis as any).ego)
          throw Object.assign(
            new Error(`browser host unavailable: ${asErrorMessage(error)}`),
            { code: "EGO_TASK_HOST_DISCONNECTED" },
          );
      }
    }
    if (!(globalThis as any).ego)
      throw Object.assign(new Error("browser runtime is not available"), {
        code: "EGO_BROWSER_UNAVAILABLE",
      });
    this.ready = true;
  }

  private async withSpace<T>(
    key: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(action);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }

  private async findSpace(locator: unknown): Promise<any> {
    const spaces = await listTaskSpaces();
    const wanted = String(locator);
    const found = spaces.find(
      (item: any) =>
        String(item.spaceId ?? item.id) === wanted || item.name === wanted,
    );
    if (!found)
      throw Object.assign(
        new Error(`task space not found: ${String(locator)}`),
        { code: "EGO_TASK_SPACE_NOT_FOUND" },
      );
    return found;
  }

  private async useSpace(
    locator: unknown,
    options: TaskSpaceCreationOptions = {},
  ): Promise<any> {
    const target = locator ?? this.space;
    if (target === undefined)
      throw Object.assign(
        new Error("no task space selected; call task_space use first"),
        { code: "EGO_TASK_SPACE_NOT_SELECTED" },
      );
    const {
      enginePreference,
      bundleId: _bundleId,
      ...taskSpaceOptions
    } = options;
    const task =
      typeof target === "object" && target?.spaceId
        ? target
        : await taskSpace(
            typeof target === "number" ? target : String(target),
            taskSpaceOptions,
          );
    if (enginePreference) {
      if (task?.spaceId !== undefined) {
        this.spaceEnginePreferences.set(task.spaceId, enginePreference);
      }
      if (typeof task?.setEnginePreference === "function") {
        await task.setEnginePreference(enginePreference);
      }
    }
    this.space = task;
    try {
      const pages = await task.pages();
      this.pageLabel = pages[0]?.label;
    } catch {
      this.pageLabel = undefined;
    }
    return task;
  }

  private async resolveTask(args: Record<string, unknown>): Promise<any> {
    if (args.space !== undefined) return this.useSpace(args.space);
    if (!this.space)
      throw Object.assign(
        new Error("no task space selected; call task_space use first"),
        { code: "EGO_TASK_SPACE_NOT_SELECTED" },
      );
    return this.space;
  }

  private async resolvePage(
    args: Record<string, unknown>,
  ): Promise<{ task: any; page: any; label?: string }> {
    const task = await this.resolveTask(args);
    let label =
      typeof args.page === "string"
        ? args.page
        : task === this.space
          ? this.pageLabel
          : undefined;
    if (!label) {
      const pages = await task.pages();
      label = pages[0]?.label;
    }
    if (!label)
      throw Object.assign(
        new Error("no managed Page in this space; create one with tabs new"),
        { code: "EGO_MCP_NO_PAGE" },
      );
    const forked = this.forkedPages.get(this.forkKey(task.spaceId, label));
    if (forked) {
      this.pageLabel = label;
      return { task, page: forked.page, label };
    }
    const page = task.page(label);
    this.pageLabel = label;
    return { task, page, label };
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    _context: McpCallContext,
  ): Promise<McpToolCallResult> {
    // Offline skill governance & supply-chain tools run directly on local files without a browser host.
    if (name === "skills_inspect") {
      return handleSkillsMcp(name, args, this.env);
    }
    if (name === "skills_policy") {
      return this.withSupplyChainLock(() =>
        handleSkillsMcp(name, args, this.env),
      );
    }
    if (
      name === "supply_chain_audit" ||
      name === "supply_chain_check_updates" ||
      name === "supply_chain_doctor"
    ) {
      return handleSupplyChainMcp(name, args, this.env);
    }
    if (name === "supply_chain_apply_update") {
      return this.withSupplyChainLock(() =>
        handleSupplyChainMcp(name, args, this.env),
      );
    }
    await this.ensureReady();
    if (name === "browser") return this.browser(args);
    if (name === "task_space") return this.taskSpace(args);
    if (name === "tabs") return this.tabs(args);
    if (name === "playbook")
      return this.withSpace(this.queueKey(args), () => this.playbook(args));
    if (name === "parallel")
      return this.withSpace(this.queueKey(args), () => this.parallel(args));
    if (name === "screenshot" || name === "pdf")
      return this.withSpace(this.queueKey(args), () => this.media(name, args));
    const key = this.queueKey(args);
    return this.withSpace(key, () => this.pageTool(name, args));
  }

  private withSupplyChainLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.supplyChainQueue.then(fn, fn);
    this.supplyChainQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private queueKey(args: Record<string, unknown>): string {
    const space =
      args.space ??
      (this.space ? (this.space.spaceId ?? this.space.id) : undefined);
    return space === undefined ? "browser" : `space:${String(space)}`;
  }

  private async browser(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const action = String(args.action);
    if (!BROWSER_ACTIONS.has(action))
      return failure(
        "EGO_INVALID_ARGUMENT",
        `unknown browser action: ${action}`,
      );
    if (action === "status") {
      const status = await linuxHostStatus();
      return text({
        running: status.running,
        instanceId: status.instanceId,
        space: this.space
          ? { id: this.space.spaceId, name: this.space.name }
          : null,
        page: this.pageLabel ?? null,
      });
    }
    if (action === "close") {
      if (this.hostClient?.ownedProcess === false) {
        const detached = await this.detachBorrowedBrowser();
        return {
          ...text({ stopped: false, detached }),
          ...(!detached ? { isError: true } : {}),
        };
      }
      await this.cleanupForkedPages();
      this.spaceEnginePreferences.clear();
      await stopLinuxHost();
      this.space = undefined;
      this.pageLabel = undefined;
      this.hostClient = undefined;
      this.ready = false;
      return text({ stopped: true });
    }
    if (action === "profile_create") {
      const ego = (globalThis as any).ego;
      if (!ego || typeof ego.profileCreate !== "function")
        return unsupported(action, "profileCreate");
      const name = typeof args.name === "string" ? args.name : "";
      const result = await ego.profileCreate(name);
      if (result?.error)
        return failure(
          String(result.error_code ?? "EGO_MCP_FAILED"),
          String(result.error),
        );
      return text({ created: true, name, profileId: result?.id ?? null });
    }
    if (action === "profile_delete") {
      const ego = (globalThis as any).ego;
      if (!ego || typeof ego.profileDelete !== "function")
        return unsupported(action, "profileDelete");
      const profileId = String(args.profileId ?? "");
      if (!profileId)
        return failure(
          "EGO_INVALID_ARGUMENT",
          "profile_delete requires profileId",
        );
      const result = await ego.profileDelete(profileId);
      if (result?.error)
        return failure(
          String(result.error_code ?? "EGO_MCP_FAILED"),
          String(result.error),
        );
      return text({ deleted: true, profileId });
    }
    if (action === "profile_list") {
      const ego = (globalThis as any).ego;
      if (!ego || typeof ego.listProfiles !== "function")
        return unsupported(action, "listProfiles");
      const result = await ego.listProfiles();
      const profiles = Array.isArray(result?.profiles) ? result.profiles : [];
      return text(
        profiles.map((p: any) => ({
          id: p.id,
          name: p.name,
          inUse: Boolean(p.inUse),
          running: Boolean(p.running),
        })),
      );
    }
    const opened = await openLinuxWindow(
      typeof args.url === "string" ? args.url : undefined,
    );
    return text({ url: opened.url, headless: opened.headless });
  }

  private async taskSpace(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const action = String(args.action);
    if (!TASK_SPACE_ACTIONS.has(action))
      return failure(
        "EGO_INVALID_ARGUMENT",
        `unknown task_space action: ${action}`,
      );
    if (action === "list") {
      const spaces = await listTaskSpaces();
      return text(
        spaces.map((item: any) => ({
          id: item.spaceId ?? item.id,
          name: item.name,
          ownership: item.ownership,
          current: (item.spaceId ?? item.id) === this.space?.spaceId,
        })),
      );
    }
    if (action === "use") {
      if (
        args.isolation !== undefined &&
        (typeof args.isolation !== "string" ||
          !ISOLATION_TIERS.has(args.isolation))
      ) {
        return failure(
          "EGO_INVALID_ARGUMENT",
          `unknown isolation: ${String(args.isolation)}`,
        );
      }
      if (
        args.enginePreference !== undefined &&
        (typeof args.enginePreference !== "string" ||
          !ENGINE_PREFERENCES.has(args.enginePreference as EnginePreference))
      ) {
        return failure(
          "EGO_INVALID_ARGUMENT",
          `unknown enginePreference: ${String(args.enginePreference)}`,
        );
      }
      const locator = args.space ?? args.name;
      const opts = creationOptions(args);
      const task = await this.useSpace(locator, opts);
      return text({
        space: { id: task.spaceId, name: task.name },
        page: this.pageLabel ?? null,
        ...(opts.enginePreference !== undefined
          ? { enginePreference: opts.enginePreference }
          : {}),
      });
    }
    const task = await this.resolveTask(args);
    const key = `space:${task.spaceId}`;
    return this.withSpace(key, async () => {
      if (action === "finish") {
        await this.cleanupForkedPages(task.spaceId);
        this.spaceEnginePreferences.delete(task.spaceId);
        const receipt = await task.finish({ keep: [] });
        if (this.space === task) {
          this.space = undefined;
          this.pageLabel = undefined;
        }
        return text(receipt);
      }
      if (action === "handoff") {
        await task.handOff();
        return text({ handedOff: true, space: task.spaceId });
      }
      if (action === "wait_control") {
        const outcome = await task.waitForControl({
          timeout: APPROVAL_TIMEOUT_MS,
        });
        const resumed = outcome ? Boolean(outcome.resumed) : true;
        return text({
          available: resumed,
          ...(outcome && typeof outcome === "object" ? outcome : {}),
          space: task.spaceId,
        });
      }
      const locator = args.space ?? args.name ?? task.spaceId;
      const transition =
        action === "claim" ? claimTaskSpace : takeOverTaskSpace;
      try {
        const next = await settleWithin(
          transition(locator),
          APPROVAL_TIMEOUT_MS,
        );
        await this.useSpace(next.spaceId);
        return text({
          ...(action === "claim" ? { claimed: true } : { takenOver: true }),
          space: next.spaceId,
        });
      } catch (error: any) {
        if (error?.code === "EGO_MCP_NEEDS_CONFIRM" || error?.needsConfirm) {
          error.needsConfirm = `用户未批准 ${action}`;
          error.message = `user did not approve ${action}`;
        }
        throw error;
      }
    });
  }

  private async tabs(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const action = String(args.action);
    if (!TAB_ACTIONS.has(action))
      return failure("EGO_INVALID_ARGUMENT", `unknown tabs action: ${action}`);
    const task = await this.resolveTask(args);
    return this.withSpace(`space:${task.spaceId}`, async () => {
      if (action === "list") {
        const tabs = await task.tabs();
        const items = tabs.map((item: any) => ({
          label: item.label,
          title: item.title,
          url: item.url,
          active: item.active,
          managed: Boolean(item.page),
          targetId: item.targetId,
        }));
        const seen = new Set(items.map((item: any) => item.label));
        for (const entry of this.forkedPages.values()) {
          if (String(entry.spaceId) !== String(task.spaceId)) continue;
          if (seen.has(entry.label)) continue;
          const url =
            typeof entry.page?.url === "function"
              ? await entry.page.url().catch(() => "")
              : "";
          const title =
            typeof entry.page?.title === "function"
              ? await entry.page.title().catch(() => "")
              : "";
          items.push({
            label: entry.label,
            title,
            url,
            active: entry.label === this.pageLabel,
            managed: true,
            forked: true,
            branchId: entry.branchId,
          });
        }
        return text(items);
      }
      if (action === "new") {
        const page = await task.newPage();
        if (typeof args.url === "string" && args.url)
          await page.goto(args.url, { timeout: 30_000 });
        this.space = task;
        this.pageLabel = page.label;
        return text({
          page: page.label,
          url: await page.url().catch(() => ""),
        });
      }
      const { page, label } = await this.resolvePage(args);
      const currentLabel = label ?? "p1";
      const forkEntry = this.forkedPages.get(
        this.forkKey(task.spaceId, currentLabel),
      );
      if (action === "fork") {
        if (typeof page.fork !== "function") {
          return failure(
            "EGO_UNSUPPORTED",
            "this Page does not support fork\nhint: fork requires a kernel supporting speculative branching.",
          );
        }
        if (
          args.writeBarrier !== undefined &&
          (typeof args.writeBarrier !== "string" ||
            !WRITE_BARRIER_MODES.has(args.writeBarrier as WriteBarrierMode))
        ) {
          return failure(
            "EGO_INVALID_ARGUMENT",
            `unknown writeBarrier mode: ${String(args.writeBarrier)}`,
          );
        }
        const forkOpts: ForkOptions = {};
        if (typeof args.writeBarrier === "string") {
          forkOpts.writeBarrier = args.writeBarrier as WriteBarrierMode;
        }
        if (
          typeof args.speculativeBranchId === "string" &&
          args.speculativeBranchId
        ) {
          forkOpts.speculativeBranchId = args.speculativeBranchId;
        }
        const forked = await page.fork(forkOpts);
        let forkLabel =
          (typeof forked?.label === "string" && forked.label) ||
          (typeof forked?.id === "string" && forked.id) ||
          (forkOpts.speculativeBranchId
            ? `fork:${forkOpts.speculativeBranchId}`
            : `fork-${++this.forkSeq}`);
        if (this.forkedPages.has(this.forkKey(task.spaceId, forkLabel))) {
          forkLabel = `${forkLabel}-${++this.forkSeq}`;
        }
        const branchId =
          forkOpts.speculativeBranchId ?? forked?.branchId ?? forkLabel;
        this.forkedPages.set(this.forkKey(task.spaceId, forkLabel), {
          spaceId: task.spaceId,
          label: forkLabel,
          page: forked,
          branchId,
          parentLabel: currentLabel,
        });
        this.space = task;
        this.pageLabel = forkLabel;
        const url =
          typeof forked?.url === "function"
            ? await forked.url().catch(() => "")
            : "";
        return text({
          page: forkLabel,
          parentPage: currentLabel,
          branchId,
          writeBarrier: forkOpts.writeBarrier ?? "block",
          url,
        });
      }
      if (action === "fork_inspect") {
        if (typeof page.inspectWriteBarrier !== "function") {
          return failure(
            "EGO_UNSUPPORTED",
            "this Page does not support inspectWriteBarrier",
          );
        }
        const report = await page.inspectWriteBarrier();
        return text({ page: currentLabel, ...report });
      }
      if (action === "fork_commit") {
        if (typeof page.commitWriteBarrierMutations !== "function") {
          return failure(
            "EGO_UNSUPPORTED",
            "this Page does not support commitWriteBarrierMutations",
          );
        }
        if (
          args.mutationIds !== undefined &&
          !Array.isArray(args.mutationIds)
        ) {
          return failure(
            "EGO_INVALID_ARGUMENT",
            "fork_commit mutationIds must be an array of strings",
          );
        }
        const discardAfterCommit =
          args.discardAfterCommit !== undefined
            ? Boolean(args.discardAfterCommit)
            : undefined;
        const result = await page.commitWriteBarrierMutations({
          ...(Array.isArray(args.mutationIds)
            ? { ids: args.mutationIds.map(String) }
            : {}),
          ...(discardAfterCommit !== undefined ? { discardAfterCommit } : {}),
        });
        if (discardAfterCommit) {
          this.forkedPages.delete(this.forkKey(task.spaceId, currentLabel));
          if (this.pageLabel === currentLabel) {
            this.pageLabel = forkEntry?.parentLabel;
          }
        }
        return text({ page: currentLabel, ...result });
      }
      if (action === "fork_discard") {
        if (typeof page.discardFork !== "function") {
          return failure(
            "EGO_UNSUPPORTED",
            "this Page does not support discardFork",
          );
        }
        const report = await page.discardFork();
        this.forkedPages.delete(this.forkKey(task.spaceId, currentLabel));
        if (this.pageLabel === currentLabel) {
          this.pageLabel = forkEntry?.parentLabel;
        }
        return text({ page: currentLabel, discarded: true, ...report });
      }
      if (action === "close") {
        await page.close();
        if (forkEntry) {
          this.forkedPages.delete(this.forkKey(task.spaceId, currentLabel));
        }
        if (this.pageLabel === currentLabel) {
          this.pageLabel = forkEntry?.parentLabel;
        }
        return text({ closed: currentLabel });
      }
      const tabs = await task.tabs();
      const exists =
        Boolean(forkEntry) ||
        tabs.some((item: any) => item.label === currentLabel);
      if (!exists)
        throw Object.assign(new Error(`Page not found: ${currentLabel}`), {
          code: "EGO_MCP_NO_PAGE",
        });
      this.space = task;
      this.pageLabel = currentLabel;
      return text({ selected: currentLabel });
    });
  }

  private async pageTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const { page } = await this.resolvePage(args);
    if (name === "navigate") {
      if (
        args.enginePreference !== undefined &&
        (typeof args.enginePreference !== "string" ||
          !ENGINE_PREFERENCES.has(args.enginePreference as EnginePreference))
      ) {
        return failure(
          "EGO_INVALID_ARGUMENT",
          `unknown enginePreference: ${String(args.enginePreference)}`,
        );
      }
      const pref =
        typeof args.enginePreference === "string"
          ? (args.enginePreference as EnginePreference)
          : undefined;
      if (pref && typeof page.setEnginePreference === "function") {
        await page.setEnginePreference(pref);
      }
      const timeout = Number(args.timeout ?? 30_000);
      const options: any = {
        ...(args.waitUntil ? { waitUntil: args.waitUntil } : {}),
        ...(args.settle !== undefined ? { settle: args.settle } : {}),
        timeout,
      };
      if (args.action === "reload") await page.reload(options);
      else await page.goto(String(args.url ?? ""), options);
      this.lastOrigin = await page.url().catch(() => this.lastOrigin);
      return text({
        url: this.lastOrigin ?? "",
        page: this.pageLabel,
        ...(pref !== undefined ? { enginePreference: pref } : {}),
      });
    }
    if (name === "snapshot") {
      const options: any = {
        mode: args.mode ?? "interactive",
        ...(args.scope ? { scope: args.scope } : {}),
        ...(args.root ? { root: args.root } : {}),
        ...(args.diff !== undefined ? { diff: args.diff } : {}),
      };
      if (args.budgetKb !== undefined) options.budgetKb = args.budgetKb;
      if (args.maxTokens !== undefined) options.maxTokens = args.maxTokens;
      else if (args.budgetKb === undefined) options.maxTokens = 4000;
      const value = await page.snapshot(options);
      return untrusted("snapshot:", String(value));
    }
    if (name === "act") return this.act(page, args);
    if (name === "fill_form") return this.fillForm(page, args);
    if (name === "wait") return this.wait(page, args);
    if (name === "network") return this.network(page, args);
    if (name === "auth_state") return this.authState(page, args);
    if (name === "sense") return this.sense(page, args);
    if (name === "extract") return this.extract(page, args);
    if (name === "diagnose") return this.diagnose(page, args);
    if (name === "threejs_devtools") {
      return handleThreejsDevtools(
        {
          page,
          pageLabel: this.pageLabel,
          readOnly: isMcpReadOnly(this.env),
          untrusted,
          failure,
          pngSize,
        },
        args,
      );
    }
    return failure("EGO_MCP_FAILED", `unknown tool: ${name}`);
  }

  private async authState(page: any, args: Record<string, unknown>) {
    const action = String(args.action);
    if (action !== "export" && action !== "import") {
      return failure(
        "EGO_INVALID_ARGUMENT",
        `unknown auth_state action: ${action}`,
      );
    }
    let origins: string[] | undefined;
    if (args.origins !== undefined) {
      if (
        !Array.isArray(args.origins) ||
        !args.origins.every(
          (origin) => typeof origin === "string" && origin.trim().length > 0,
        )
      ) {
        return failure(
          "EGO_INVALID_ARGUMENT",
          "auth_state origins must be an array of non-empty origin strings",
        );
      }
      origins = args.origins.map((origin) => origin.trim());
    }
    if (action === "export") {
      if (typeof page.exportStorageState !== "function") {
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support exportStorageState",
        );
      }
      const result = await page.exportStorageState(origins ? { origins } : {});
      return text({
        bundleId: result?.bundleId,
        origins: result?.origins ?? 0,
        keys: result?.keys ?? 0,
        bytes: result?.bytes ?? 0,
      });
    }
    if (typeof page.importStorageState !== "function") {
      return failure(
        "EGO_UNSUPPORTED",
        "this Page does not support importStorageState",
      );
    }
    const bundleId =
      typeof args.bundleId === "string" ? args.bundleId.trim() : "";
    if (!bundleId)
      return failure(
        "EGO_INVALID_ARGUMENT",
        "auth_state import requires bundleId",
      );
    if (args.merge !== undefined && typeof args.merge !== "boolean") {
      return failure(
        "EGO_INVALID_ARGUMENT",
        "auth_state merge must be a boolean",
      );
    }
    const options: { origins?: string[]; merge?: boolean } = {};
    if (origins) options.origins = origins;
    if (typeof args.merge === "boolean") options.merge = args.merge;
    const result = await page.importStorageState(bundleId, options);
    return text({
      origins: result?.origins ?? 0,
      cookies: result?.cookies ?? 0,
      keys: result?.keys ?? 0,
      skipped: Array.isArray(result?.skipped) ? result.skipped : [],
    });
  }

  private async act(page: any, args: Record<string, unknown>) {
    if (Array.isArray(args.steps)) {
      if (typeof page.batch !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support batch actions",
        );
      const result = await page.batch(args.steps, {
        ...(args.stopOnError !== undefined
          ? { stopOnError: args.stopOnError }
          : {}),
        ...(args.finalSettle !== undefined
          ? { finalSettle: args.finalSettle }
          : {}),
      });
      return {
        ...text(result),
        ...(result?.error ? { isError: true } : {}),
      };
    }
    if (
      args.intent !== undefined ||
      args.autoDismiss !== undefined ||
      args.verify !== undefined
    ) {
      if (typeof page.actIntent !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support intent actions",
        );
      const result = await page.actIntent({
        kind: String(args.kind),
        ...(args.target !== undefined ? { target: String(args.target) } : {}),
        ...(args.intent !== undefined ? { intent: args.intent } : {}),
        ...(args.value !== undefined ? { value: String(args.value) } : {}),
        ...(typeof args.key === "string" ? { key: args.key } : {}),
        ...(args.button ? { button: args.button } : {}),
        ...(args.action === "submit" ? { action: "submit" } : {}),
        ...(args.autoDismiss !== undefined
          ? { autoDismiss: Boolean(args.autoDismiss) }
          : {}),
        ...(args.heal !== undefined ? { heal: Boolean(args.heal) } : {}),
        ...(args.settle !== undefined ? { settle: Boolean(args.settle) } : {}),
        ...(args.verify ? { verify: args.verify } : {}),
      });
      return {
        ...text(result),
        ...(result?.ok === false ? { isError: true } : {}),
      };
    }
    const kind = String(args.kind);
    const target = String(args.target ?? "");
    const value = args.value;
    const common: any = {
      ...(args.button ? { button: args.button } : {}),
      ...(args.action === "submit" ? { action: "submit" } : {}),
      ...(args.heal !== undefined ? { heal: args.heal } : {}),
      ...(args.settle !== undefined ? { settle: args.settle } : {}),
      ...(args.diff !== undefined ? { diff: args.diff } : {}),
    };
    let receipt: any = {};
    if (kind === "click") receipt = await page.click(target, common);
    else if (kind === "dblclick") receipt = await page.dblclick(target, common);
    else if (kind === "hover")
      receipt = await page.hover(target, {
        ...(args.diff !== undefined ? { diff: args.diff } : {}),
      });
    else if (kind === "fill")
      receipt = await page.fill(target, String(value ?? ""), common);
    else if (kind === "select")
      receipt = await page.selectOption(target, value as any, {
        ...(args.heal !== undefined ? { heal: args.heal } : {}),
        ...(args.settle !== undefined ? { settle: args.settle } : {}),
        ...(args.diff !== undefined ? { diff: args.diff } : {}),
      });
    else if (kind === "press")
      receipt = await page.press(target, String(args.key ?? value ?? "Enter"), {
        ...(args.heal !== undefined ? { heal: args.heal } : {}),
        ...(args.settle !== undefined ? { settle: args.settle } : {}),
        ...(args.diff !== undefined ? { diff: args.diff } : {}),
      });
    else if (kind === "focus") receipt = await page.focus(target);
    else if (kind === "type") {
      if (typeof page.type === "function")
        receipt = await page.type(target, String(value ?? ""), {
          ...(args.heal !== undefined ? { heal: args.heal } : {}),
          ...(args.settle !== undefined ? { settle: args.settle } : {}),
          ...(args.diff !== undefined ? { diff: args.diff } : {}),
        });
      else {
        await page.focus(target);
        await page.keyboard.type(String(value ?? ""));
        receipt = { typed: true };
      }
    } else if (kind === "scroll") {
      await page.hover(target);
      await page.mouse.wheel(0, Number(value ?? 500));
      receipt = { scrolled: Number(value ?? 500) };
    } else if (kind === "drag")
      receipt = await page.dragAndDrop(target, String(value ?? ""));
    else return failure("EGO_MCP_BAD_KIND", `unsupported act kind: ${kind}`);
    return text(receipt);
  }

  private async fillForm(page: any, args: Record<string, unknown>) {
    if (args.smartData !== undefined) {
      if (typeof page.smartFill !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support smartFill",
        );
      let submit: boolean | string | undefined;
      if (typeof args.submit === "boolean") {
        submit = args.submit;
      } else if (args.submit !== undefined) {
        const target =
          args.submit && typeof args.submit === "object"
            ? (args.submit as Record<string, unknown>).target
            : args.submit;
        if (typeof target !== "string" || !target.trim()) {
          return failure(
            "EGO_INVALID_ARGUMENT",
            "smartData submit target must be a boolean or non-empty selector",
          );
        }
        submit = target.trim();
      }
      const result = await page.smartFill({
        data: args.smartData,
        ...(submit !== undefined ? { submit } : {}),
        ...(args.autoDismiss !== undefined
          ? { autoDismiss: Boolean(args.autoDismiss) }
          : {}),
        ...(args.verify ? { verify: args.verify } : {}),
      });
      return {
        ...text(result),
        ...(result?.ok === false ? { isError: true } : {}),
      };
    }
    const fields = Array.isArray(args.fields) ? args.fields : [];
    let submitTarget: string | undefined;
    if (args.submit !== undefined && args.submit !== false) {
      const target =
        args.submit && typeof args.submit === "object"
          ? (args.submit as Record<string, unknown>).target
          : args.submit;
      if (typeof target !== "string" || !target.trim())
        return failure(
          "EGO_INVALID_ARGUMENT",
          "explicit fields require a non-empty submit selector",
        );
      submitTarget = target.trim();
    }
    let completed = 0;
    try {
      for (const raw of fields) {
        const field = raw as Record<string, unknown>;
        if (field.kind === "select")
          await page.selectOption(String(field.target), field.value as any);
        else await page.fill(String(field.target), String(field.value ?? ""));
        completed += 1;
      }
    } catch (error) {
      return {
        text: `已完成 ${completed}/${fields.length}\n${asErrorMessage(error)}`,
        isError: true,
      };
    }
    if (submitTarget) await page.click(submitTarget, { action: "submit" });
    return text({
      completed,
      total: fields.length,
      submitted: submitTarget !== undefined,
    });
  }

  private async wait(page: any, args: Record<string, unknown>) {
    const timeout = Math.min(Number(args.timeout ?? 30_000), 30_000);
    const kind = String(args.for);
    const value = args.value === undefined ? "" : String(args.value);
    if (kind === "settle") return text(await page.settle({ maxMs: timeout }));
    if (kind === "url") {
      await page.waitForURL(value, { timeout });
      return text({ matched: value });
    }
    if (kind === "selector") {
      await page.waitForSelector(value, { timeout });
      return text({ matched: value });
    }
    if (kind === "load") {
      await page.waitForLoadState("load", { timeout });
      return text({ loaded: true });
    }
    if (kind === "network") {
      let result: any;
      try {
        result = await page.waitForNetworkResponse(value, {
          timeout,
          ...(args.since !== undefined ? { since: args.since } : {}),
          ...(args.extract !== undefined
            ? { extract: Boolean(args.extract) }
            : {}),
        });
      } catch (error: any) {
        const code = error?.error_code ?? error?.code;
        if (code === "EGO_NETWORK_TIMEOUT")
          return failure(code, error?.message ?? String(error));
        throw error;
      }
      const meta = `\n[mime=${result?.entry?.mime ?? "-"} status=${result?.entry?.status ?? 0} id=${result?.entry?.id ?? "-"}]`;
      const json =
        result?.json === undefined
          ? ""
          : `\njson: ${JSON.stringify(result.json)}`;
      return { text: `${result?.text ?? ""}${meta}${json}` };
    }
    if (kind === "timeout") {
      const ms = Math.min(Number(value || args.timeout || 1000), 30_000);
      await page.waitForTimeout(ms);
      return text({ waitedMs: ms });
    }
    const predicate = presetPredicate(value);
    if (!predicate)
      return failure(
        "EGO_MCP_BAD_PREDICATE",
        `unknown preset predicate: ${value}; use ${Object.keys(PRESET_PREDICATES).join(", ")}`,
      );
    await page.waitForFunction(predicate, undefined, { timeout });
    return text({ matched: value });
  }

  private async network(page: any, args: Record<string, unknown>) {
    if (args.op === "discover") {
      if (typeof page.discoverApis !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support API discovery",
        );
      const filter =
        args.filter && typeof args.filter === "object"
          ? (args.filter as Record<string, unknown>)
          : undefined;
      const result = await page.discoverApis({
        ...(args.since !== undefined ? { since: args.since } : {}),
        ...(args.maxEndpoints !== undefined
          ? { maxEndpoints: Number(args.maxEndpoints) }
          : {}),
        ...(args.minScore !== undefined
          ? { minScore: Number(args.minScore) }
          : {}),
        ...(typeof filter?.includeNoise === "boolean"
          ? { includeNoise: filter.includeNoise }
          : {}),
      });
      return text(result);
    }
    if (args.op === "query") {
      if (typeof page.queryApi !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support API querying",
        );
      const result = await page.queryApi({
        ...(typeof args.id === "string" && args.id
          ? { requestId: args.id }
          : {}),
        ...(typeof args.pattern === "string" && args.pattern
          ? { pattern: args.pattern }
          : {}),
        ...(typeof args.arrayPath === "string" && args.arrayPath
          ? { arrayPath: args.arrayPath }
          : {}),
        ...(Array.isArray(args.pick) ? { pick: args.pick.map(String) } : {}),
        ...(args.where &&
        typeof args.where === "object" &&
        !Array.isArray(args.where)
          ? { where: args.where }
          : {}),
        ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
        ...(args.offset !== undefined ? { offset: Number(args.offset) } : {}),
        ...(args.maxBytes !== undefined
          ? { maxBytes: Number(args.maxBytes) }
          : {}),
      });
      return {
        ...text(result),
        ...(result?.ok === false ? { isError: true } : {}),
      };
    }
    if (args.op === "body") {
      const id = typeof args.id === "string" ? args.id : "";
      if (!id) return failure("EGO_MCP_BAD_ARGS", "network body requires id");
      const body = await page.responseBody(id, {
        ...(Number.isFinite(args.maxBytes)
          ? { maxBytes: Number(args.maxBytes) }
          : {}),
      });
      const meta = `\n[mime=${body.mime} bytes=${body.bytes} truncated=${body.truncated}]`;
      const json =
        body.json === undefined ? "" : `\njson: ${JSON.stringify(body.json)}`;
      return { text: `${body.text}${meta}${json}` };
    }
    const result = await page.network({
      ...(args.since !== undefined ? { since: args.since } : {}),
      ...(args.filter ? { filter: args.filter } : {}),
      ...(args.maxEntries !== undefined ? { maxEntries: args.maxEntries } : {}),
    });
    const textResult = JSON.stringify({
      entries: result.entries,
      ids: result.entries.map((entry: any) => entry.id),
      nextSince: result.nextSince,
      dropped: result.dropped,
      ...(result.truncated !== undefined
        ? { truncated: result.truncated }
        : {}),
      ...(result.note ? { note: result.note } : {}),
    });
    return untrusted("network:", textResult);
  }

  private async sense(page: any, args: Record<string, unknown>) {
    if (typeof page.sense !== "function")
      return failure("EGO_UNSUPPORTED", "this Page does not support sense");
    const readOnly = isMcpReadOnly(this.env);
    if (readOnly && args.autoDismiss === true)
      return failure(
        "EGO_POLICY_DENIED",
        "autoDismiss is unavailable when readonly mode is active",
      );
    const result = await page.sense({
      ...(args.profile ? { profile: args.profile } : {}),
      autoDismiss: readOnly ? false : Boolean(args.autoDismiss),
      ...(args.maxTokens !== undefined
        ? { maxTokens: Number(args.maxTokens) }
        : {}),
      ...(args.includeApis !== undefined
        ? { includeApis: Boolean(args.includeApis) }
        : {}),
      ...(args.includeForms !== undefined
        ? { includeForms: Boolean(args.includeForms) }
        : {}),
      ...(args.includePlaybooks !== undefined
        ? { includePlaybooks: Boolean(args.includePlaybooks) }
        : {}),
    });
    return text(result);
  }

  private async extract(page: any, args: Record<string, unknown>) {
    if (typeof page.extract !== "function")
      return failure("EGO_UNSUPPORTED", "this Page does not support extract");
    const readOnly = isMcpReadOnly(this.env);
    const paginate =
      args.paginate && typeof args.paginate === "object"
        ? (args.paginate as Record<string, unknown>)
        : undefined;
    if (
      readOnly &&
      paginate &&
      (paginate.nextTarget ||
        Boolean(paginate.scroll) ||
        Number(paginate.maxPages ?? 1) > 1)
    )
      return failure(
        "EGO_POLICY_DENIED",
        "multi-page pagination is unavailable when readonly mode is active",
      );
    const result = await page.extract({
      ...(args.mode ? { mode: args.mode } : {}),
      ...(Array.isArray(args.fields)
        ? { fields: args.fields.map(String) }
        : {}),
      ...(typeof args.query === "string" ? { query: args.query } : {}),
      ...(args.maxItems !== undefined
        ? { maxItems: Number(args.maxItems) }
        : {}),
      ...(args.maxTokens !== undefined
        ? { maxTokens: Number(args.maxTokens) }
        : {}),
      ...(paginate ? { paginate } : {}),
      ...(typeof args.dedupeBy === "string" && args.dedupeBy
        ? { dedupeBy: args.dedupeBy }
        : {}),
      ...(args.includeUrls !== undefined
        ? { includeUrls: Boolean(args.includeUrls) }
        : {}),
    });
    return text(result);
  }

  private async diagnose(page: any, args: Record<string, unknown>) {
    const action = String(args.action ?? "inspect");
    if (action === "clear_obstacles") {
      if (isMcpReadOnly(this.env))
        return failure(
          "EGO_POLICY_DENIED",
          "clear_obstacles is unavailable when readonly mode is active",
        );
      if (typeof page.dismissObstacles !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support dismissObstacles",
        );
      return text(
        await page.dismissObstacles({
          ...(args.maxDismiss !== undefined
            ? { maxDismiss: Number(args.maxDismiss) }
            : {}),
        }),
      );
    }
    if (action === "reset_history") {
      const spaceKey = `${page.spaceId ?? this.space?.spaceId ?? "default"}:${page.label ?? this.pageLabel ?? "p1"}`;
      getActionHistory().clear(spaceKey);
      return text({ cleared: true, spaceKey });
    }
    if (action === "inspect") {
      if (typeof page.diagnose !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support diagnose",
        );
      return text(await page.diagnose());
    }
    return failure(
      "EGO_INVALID_ARGUMENT",
      `unknown diagnose action: ${action}`,
    );
  }

  private async playbook(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const action = String(args.action ?? "");
    if (
      action === "api_list" ||
      action === "api_inspect" ||
      action === "api_delete" ||
      action === "api_run"
    ) {
      const causalStore = this.getCausalStore();
      if (action === "api_list") {
        const origin =
          typeof args.origin === "string" && args.origin
            ? args.origin
            : undefined;
        const playbooks = await causalStore.list(
          origin ? { origin } : undefined,
        );
        return text({ playbooks });
      }
      const id = typeof args.id === "string" ? args.id : "";
      if (!id)
        return failure(
          "EGO_INVALID_ARGUMENT",
          `playbook ${action} requires id`,
        );
      if (action === "api_inspect") {
        const record = await causalStore.get(id);
        if (!record)
          return failure(
            "EGO_INVALID_ARGUMENT",
            `API playbook not found: ${id}`,
          );
        return text(record);
      }
      if (action === "api_delete") {
        const deleted = await causalStore.delete(id);
        return text({ deleted, id });
      }
      const existing = await causalStore.get(id);
      const inputs =
        args.runParams &&
        typeof args.runParams === "object" &&
        !Array.isArray(args.runParams)
          ? (args.runParams as Record<string, unknown>)
          : undefined;
      let credentials: Record<string, unknown> | undefined;
      if (this.credentialProvider) {
        credentials = await this.credentialProvider({
          playbookId: id,
          origin:
            existing?.origin ??
            (typeof args.origin === "string" ? args.origin : ""),
          credentialRefs: existing?.playbook?.credentialRefs ?? [],
        });
      }
      const outcome = await this.causalHealRunner({
        store: causalStore,
        playbookId: id,
        ...(inputs ? { inputs } : {}),
        ...(args.autoHeal !== undefined
          ? { autoHeal: Boolean(args.autoHeal) }
          : {}),
        replayOpts: {
          allowLoopback: false,
          allowPrivateNetwork: false,
          ...(credentials ? { credentials } : {}),
        },
      });
      return {
        ...text(outcome),
        ...(outcome?.ok === false ? { isError: true } : {}),
      };
    }

    const store = getDefaultPlaybookStore(this.env);
    if (action === "list") {
      return text({ playbooks: store.list().map(toPlaybookSummary) });
    }
    if (action === "inspect") {
      const id = typeof args.id === "string" ? args.id : "";
      if (!id)
        return failure("EGO_INVALID_ARGUMENT", "playbook inspect requires id");
      const pb = store.get(id);
      if (!pb)
        return failure("EGO_INVALID_ARGUMENT", `playbook not found: ${id}`);
      return text(pb);
    }
    if (action === "delete") {
      const id = typeof args.id === "string" ? args.id : "";
      if (!id)
        return failure("EGO_INVALID_ARGUMENT", "playbook delete requires id");
      return text({ deleted: store.delete(id), id });
    }
    if (action === "compile") {
      const name = typeof args.name === "string" ? args.name : "";
      const domainPattern =
        typeof args.domainPattern === "string" ? args.domainPattern : "";
      const steps = Array.isArray(args.steps) ? args.steps : undefined;
      if (!name || !domainPattern || !steps)
        return failure(
          "EGO_INVALID_ARGUMENT",
          "playbook compile requires name, domainPattern, and steps",
        );
      const compiled = compilePlaybook({
        ...(typeof args.id === "string" && args.id ? { id: args.id } : {}),
        name,
        ...(typeof args.description === "string"
          ? { description: args.description }
          : {}),
        domainPattern,
        ...(Array.isArray(args.params)
          ? { params: args.params.map(String) }
          : {}),
        steps: steps as any,
      });
      return text(store.save(compiled));
    }
    if (action === "run") {
      const id = typeof args.id === "string" ? args.id : "";
      if (!id)
        return failure("EGO_INVALID_ARGUMENT", "playbook run requires id");
      const { page } = await this.resolvePage(args);
      if (typeof page.runPlaybook !== "function")
        return failure(
          "EGO_UNSUPPORTED",
          "this Page does not support runPlaybook",
        );
      const result = await page.runPlaybook({
        id,
        ...(args.runParams &&
        typeof args.runParams === "object" &&
        !Array.isArray(args.runParams)
          ? { params: args.runParams }
          : {}),
        ...(args.stopOnError !== undefined
          ? { stopOnError: Boolean(args.stopOnError) }
          : {}),
        ...(args.autoHeal !== undefined
          ? { autoHeal: Boolean(args.autoHeal) }
          : {}),
      });
      return {
        ...text(result),
        ...(result?.ok === false ? { isError: true } : {}),
      };
    }
    return failure(
      "EGO_INVALID_ARGUMENT",
      `unknown playbook action: ${action}`,
    );
  }

  private async parallel(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const task = await this.resolveTask(args);
    if (typeof task.parallel !== "function")
      return failure(
        "EGO_UNSUPPORTED",
        "this TaskSpace does not support parallel execution",
      );
    const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
    const extractOpts: Record<string, unknown> = {
      ...(args.extractMode ? { mode: args.extractMode } : {}),
      ...(Array.isArray(args.fields)
        ? { fields: args.fields.map(String) }
        : {}),
      ...(args.maxItems !== undefined
        ? { maxItems: Number(args.maxItems) }
        : {}),
    };
    const senseOpts: Record<string, unknown> = {
      ...(args.profile ? { profile: args.profile } : {}),
      autoDismiss: false,
    };
    const result = await task.parallel({
      urls,
      ...(args.mode ? { mode: args.mode } : {}),
      ...(Object.keys(extractOpts).length > 0 ? { extract: extractOpts } : {}),
      ...(args.profile ? { sense: senseOpts } : {}),
      ...(args.maxConcurrency !== undefined
        ? { maxConcurrency: Number(args.maxConcurrency) }
        : {}),
      ...(args.maxTokens !== undefined
        ? { maxTokens: Number(args.maxTokens) }
        : {}),
      ...(args.timeoutMs !== undefined
        ? { timeoutMs: Number(args.timeoutMs) }
        : {}),
    });
    return {
      ...text(result),
      ...(result?.ok === false ? { isError: true } : {}),
    };
  }

  private async media(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const { page } = await this.resolvePage(args);
    const state = runtimeStateDir();
    if (name === "screenshot") {
      const directory = join(state, "mcp", "shots");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(
        directory,
        `${Date.now()}-${String(this.pageLabel ?? "page").replace(/[^\w.-]/g, "_")}.png`,
      );
      await page.screenshot({
        path,
        ...(args.fullPage !== undefined ? { fullPage: args.fullPage } : {}),
        ...(args.clip ? { clip: args.clip } : {}),
      });
      const size = (await stat(path)).size;
      const handle = await open(path, "r");
      const header = Buffer.alloc(24);
      try {
        await handle.read(header, 0, 24, 0);
      } finally {
        await handle.close();
      }
      const dimensions = pngSize(header);
      const result: any = {
        path,
        bytes: size,
        ...(dimensions ? dimensions : {}),
      };
      let image: McpToolCallResult["image"];
      if (args.inline === true && size <= INLINE_SCREENSHOT_LIMIT)
        image = {
          mimeType: "image/png",
          data: (await readFile(path)).toString("base64"),
        };
      else if (args.inline === true)
        result.note = "image larger than 1MB; path only";
      return {
        text: JSON.stringify(result, null, 2),
        ...(image ? { image } : {}),
      };
    }
    const pdfPath =
      typeof args.path === "string" && args.path
        ? isAbsolute(args.path)
          ? args.path
          : resolve(state, args.path)
        : join(
            state,
            "mcp",
            "pdf",
            `${Date.now()}-${basename(this.pageLabel ?? "page")}.pdf`,
          );
    await mkdir(dirname(pdfPath), { recursive: true, mode: 0o700 });
    const result: any = await page.cdp("Page.printToPDF", {
      landscape: args.landscape === true,
      printBackground: true,
    });
    const data = result?.data;
    if (typeof data !== "string" || !data)
      return failure("EGO_MCP_PDF_FAILED", "Page.printToPDF returned no data");
    const buffer = Buffer.from(data, "base64");
    await writeFile(pdfPath, buffer, { mode: 0o600 });
    return text({ path: pdfPath, bytes: buffer.length });
  }
}

export function createRuntime(options: McpRuntimeOptions = {}): McpRuntime {
  return new McpRuntime(options);
}
