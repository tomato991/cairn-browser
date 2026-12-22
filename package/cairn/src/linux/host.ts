// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { createServer, type Socket } from "node:net";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join as joinPath,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  decideAction,
  escalateForTaint,
  parsePolicyFile,
  type PolicyRule,
} from "../security/action-policy.js";
import { join } from "node:path";
import { assetsDirectory, homeUrl } from "./assets.js";
import {
  environmentTheme,
  isResolvedTheme,
  isThemeMode,
  preferredThemeMode,
  resolveTheme,
  type ResolvedTheme,
  themeModeFromUrl,
  themeRestartNeeded,
  themeSwitchEnabled,
  themeUrlWithResolved,
  writeThemePreference,
  type ThemeApplyResult,
  type ThemeMode,
} from "./theme.js";
import {
  attachDockCairn,
  classifyChromeBinary,
  clearStaleSingleton,
  isSafeWindowUrl,
  launchChrome,
  openChromeAppSocket,
  openChromeAppWindow,
  resolveDockCdpSocketCandidates,
  resolveShellEngine,
  usesDarwinCanonicalProfile,
  type ChromeInstance,
  type DockCairnInstance,
} from "./launcher.js";
import {
  ShellControlBridge,
  connectShellBridgeWithRetry,
  isQuarantinedShellTarget,
} from "./shell-bridge.js";
import { BrowserWatchdog, RestartPolicy, SupervisorLog } from "./supervisor.js";
import {
  AccountLocks,
  Semaphore,
  accountKey,
  type AcquireOptions,
  type SemaphoreStats,
} from "./locks.js";
import {
  PRIORITY_RANK,
  classifySpaceRequest,
  normalizeSpacePriority,
  resolveRequestPriority,
  resolveSpaceReadConcurrency,
  type SpacePriority,
  type SpaceRequestKind,
} from "./space-policy.js";
import { SpaceWaitQueue } from "./space-wait-queue.js";
import { WorkspaceLocks } from "./workspace-lock.js";
import { InstanceSupervisor } from "./instance-supervisor.js";
import {
  DEFAULT_PROFILE,
  createProfile,
  listProfileDirs,
  markProfileDeleting,
  profileDir,
  profileExists,
  removeProfileDir,
  sweepDeletingProfiles,
} from "./profiles.js";
import {
  CookieBundleStore,
  StorageStateBundleStore,
  normalizeCookieBundle,
} from "./cookies.js";
import {
  SpaceStore,
  type PersistedSpace,
  type PersistedState,
  type PersistedTab,
} from "./space-store.js";
import {
  LinuxTaskSpaces,
  egoError,
  invalid,
  normalizeQuota,
  readProcessPssBytes,
  resolveElasticTabLimit,
  selectReclaimableBackgroundTabs,
  type ProcFileReader,
} from "./task-spaces.js";
import { handleCookieBundleRpc } from "./cookie-bundle-rpc.js";
import {
  handleStorageStateExport,
  handleStorageStateImport,
} from "./storage-state-rpc.js";
import {
  handleSessionStateHydrate,
  handleSessionStateCleanup,
  handleSessionStateReadCookies,
  type SessionStateRpcContext,
} from "./session-state-rpc.js";
import {
  originKey,
  redactStorageStateForAudit,
  validateStorageState,
  type StorageItem,
  type StorageOrigin,
  type StorageState,
} from "../security/storage-state.js";
import {
  buildHandoffOverlayScript,
  buildHandoffTeardownScript,
  generateHandoffNonce,
  normalizeHandOffOptions,
  verifyHandoffBindingPayload,
  type HandoffAction,
} from "./handoff-overlay.js";
import {
  SpaceAuthStore,
  buildOriginHydrationScript,
  captureSpaceCookies,
  mergeStorageState,
  prepareCookiesForRestore,
  resolvePersistAuthKey,
} from "./space-auth.js";
import { LinuxSnapshot, type SnapshotFrame } from "./snapshot-ax.js";
import { planChildFrames } from "./frame-plan.js";
import { describeChromeSupport, parseChromeVersion } from "./chrome-version.js";
import { HOST_VERSION } from "./host-version.js";
import {
  AgentOverlayStateMachine,
  OVERLAY_PROTOCOL_VERSION,
  buildAgentOverlayFallbackScript,
  buildAgentOverlaySetHiddenScript,
  buildAgentOverlayTeardownScript,
  glowStyleFromEnv,
  overlayFallbackEnabled,
  runWithCleanOverlayCapture,
  type AgentOverlayCommand,
  type AgentOverlayHintParams,
  type ControlTaskParams,
} from "./agent-overlay.js";

const BORROWED_USER_SPACE_ID = 1;
const BORROWED_USER_SPACE_NAME = "Cairn Dock (user)";
import {
  DEFAULT_DIFF_BASELINE_TTL_MS,
  DiffBaselineStore,
  MAX_DIFF_BASELINE_ENTRIES,
  pruneAndEvictDiffBaselines,
  type PersistedDiffBaselineEntry,
} from "./diff-baseline-store.js";
import { captureBaseline, type DiffBaseline } from "./snapshot-diff.js";
import {
  PolicyError,
  assertUploadAllowed,
  cdpBlocked,
  createUploadContext,
  dialogDecision,
  dialogKind,
  downloadDecision,
  evalDenied,
  resolveSecurityPolicy,
  sanitizeDownloadName,
  type SecurityPolicy,
  type UploadContext,
} from "../security/policy.js";
import { AuditLog, redactPath } from "../security/audit.js";
import { runtimeStateDir } from "../env.js";

export function isBundledHomeUrl(
  url: unknown,
  home: string | undefined,
): boolean {
  if (typeof url !== "string" || !url || !home) return false;
  try {
    const target = new URL(url);
    const base = new URL(home);
    return (
      target.protocol === base.protocol &&
      target.host === base.host &&
      target.pathname === base.pathname
    );
  } catch {
    return false;
  }
}

function isHomeOrBlankUrl(url: unknown, home: string | undefined): boolean {
  if (typeof url !== "string" || !url || url === "about:blank") return true;
  return isBundledHomeUrl(url, home);
}

function formatUptime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function sanitizeStartupId(startupId: unknown): string {
  if (typeof startupId !== "string") return "-";
  const cleaned = startupId.replace(/[\r\n]+/g, "").trim();
  return cleaned || "-";
}

function sanitizeLogUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().slice(0, 160);
  } catch {
    return raw.split(/[?#]/, 1)[0].slice(0, 160);
  }
}

function normalizeWindowUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    invalid("Window URL must use http://, https://, file://, or about:blank");
  }
  const candidate =
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("/")
      ? trimmed
      : `https://${trimmed}`;
  if (!isSafeWindowUrl(candidate)) {
    invalid("Window URL must use http://, https://, file://, or about:blank");
  }
  return candidate;
}

function resolveOpenModeValue(
  mode: unknown,
  env: NodeJS.ProcessEnv = process.env,
): "auto" | "app" | "browser" {
  if (mode === "app" || mode === "browser" || mode === "auto") return mode;
  const raw = (
    env.CAIRN_OPEN_MODE?.trim() ||
    env.EGO_OPEN_MODE?.trim() ||
    "auto"
  ).toLowerCase();
  if (raw === "app" || raw === "browser") return raw;
  return "auto";
}

export {
  classifySpaceRequest,
  normalizeSpacePriority,
  resolveRequestPriority,
  resolveSpaceReadConcurrency,
  type SpacePriority,
  type SpaceRequestKind,
};

type SpaceWaiter = {
  kind: SpaceRequestKind;
  basePriority: number;
  enqueuedAt: number;
  seq: number;
  cancelled: boolean;
  grant: () => void;
  reject: (error: Error) => void;
};

type SpaceLaneState = {
  activeReaders: number;
  activeWriter: boolean;
  queue: SpaceWaitQueue<SpaceWaiter>;
};

export interface SpaceSchedulerOptions {
  readConcurrency?: number;
  agingIntervalMs?: number;
  now?: () => number;
}

export interface SpaceScheduleOptions {
  kind: SpaceRequestKind;
  priority?: SpacePriority;
  onStart?: () => void;
  onCancelHook?: (cancelFn: (error?: Error) => void) => void;
}

/**
 * Per-space read-write priority scheduler.
 *
 * Multiple read requests execute concurrently up to `readConcurrency` (default
 * 6 via `EGO_SPACE_READ_CONCURRENCY`). Writes wait for active readers to drain,
 * execute exclusively, and block newer lower-or-equal priority readers to prevent
 * writer starvation. Queued items age by +1 priority tier every `agingIntervalMs`
 * (default 10_000ms) so bulk tasks never starve.
 */
export class SpaceScheduler {
  private lanes = new Map<string, SpaceLaneState>();
  private seq = 0;
  private readonly fixedReadConcurrency?: number;
  private readonly agingIntervalMs: number;
  private readonly now: () => number;

  constructor(options: SpaceSchedulerOptions = {}) {
    this.fixedReadConcurrency =
      typeof options.readConcurrency === "number" &&
      Number.isInteger(options.readConcurrency) &&
      options.readConcurrency >= 1
        ? options.readConcurrency
        : undefined;
    this.agingIntervalMs =
      typeof options.agingIntervalMs === "number" && options.agingIntervalMs > 0
        ? options.agingIntervalMs
        : 10_000;
    this.now = options.now ?? Date.now;
  }

  stats(laneKey: string) {
    const lane = this.lanes.get(laneKey);
    return {
      activeReaders: lane?.activeReaders ?? 0,
      activeWriter: lane?.activeWriter ?? false,
      queued: lane?.queue.length ?? 0,
    };
  }

  async schedule<T>(
    laneKey: string,
    options: SpaceScheduleOptions,
    task: () => Promise<T>,
  ): Promise<T> {
    let lane = this.lanes.get(laneKey);
    if (!lane) {
      lane = {
        activeReaders: 0,
        activeWriter: false,
        queue: new SpaceWaitQueue<SpaceWaiter>((waiter, nowMs) =>
          this.effectivePriority(waiter, nowMs),
        ),
      };
      this.lanes.set(laneKey, lane);
    }
    const waiter: SpaceWaiter = {
      kind: options.kind,
      basePriority: PRIORITY_RANK[normalizeSpacePriority(options.priority)],
      enqueuedAt: this.now(),
      seq: ++this.seq,
      cancelled: false,
      grant: () => {},
      reject: () => {},
    };
    const acquired = new Promise<void>((resolve, reject) => {
      waiter.grant = resolve;
      waiter.reject = reject;
    });
    options.onCancelHook?.((error?: Error) => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      const currentLane = this.lanes.get(laneKey);
      if (!currentLane) return;
      if (currentLane.queue.cancel(waiter)) {
        waiter.reject(
          error ??
            Object.assign(new Error("request cancelled while queued"), {
              error_code: "EGO_CANCELLED",
            }),
        );
        this.pump(laneKey);
      }
    });
    lane.queue.enqueue(waiter);
    this.pump(laneKey);
    await acquired;
    try {
      options.onStart?.();
      return await task();
    } finally {
      this.release(laneKey, options.kind);
    }
  }

  private readCap(): number {
    return this.fixedReadConcurrency ?? resolveSpaceReadConcurrency();
  }

  private effectivePriority(waiter: SpaceWaiter, nowMs: number): number {
    const waited = Math.max(0, nowMs - waiter.enqueuedAt);
    const boost = Math.floor(waited / this.agingIntervalMs);
    return waiter.basePriority + boost;
  }

  private release(laneKey: string, kind: SpaceRequestKind) {
    const lane = this.lanes.get(laneKey);
    if (!lane) return;
    if (kind === "read") {
      lane.activeReaders = Math.max(0, lane.activeReaders - 1);
    } else {
      lane.activeWriter = false;
    }
    this.pump(laneKey);
  }

  private pump(laneKey: string) {
    const lane = this.lanes.get(laneKey);
    if (!lane) return;
    const cap = this.readCap();
    while (!lane.activeWriter && lane.queue.length > 0) {
      const next = lane.queue.peek(this.now())!;
      if (next.kind === "write") {
        if (lane.activeReaders > 0) break;
        lane.queue.take(next);
        lane.activeWriter = true;
        next.grant();
        break;
      }
      if (lane.activeReaders >= cap) break;
      lane.queue.take(next);
      lane.activeReaders += 1;
      next.grant();
    }
    if (
      lane.activeReaders === 0 &&
      !lane.activeWriter &&
      lane.queue.length === 0
    ) {
      this.lanes.delete(laneKey);
    }
  }
}

type Session = {
  spaceId: number;
  targetId: string;
  chromeId?: string;
  parent?: string;
  internal?: boolean;
};
type Client = {
  socket: Socket;
  sessions: Map<string, Session>;
  discovery: Set<number>;
};
const sessionDomains = new Set([
  "Accessibility",
  "Animation",
  "Audits",
  "CSS",
  "Debugger",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "Emulation",
  "Fetch",
  "Input",
  "Inspector",
  "Log",
  "Media",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "Profiler",
  "Runtime",
  "WebAudio",
  "WebAuthn",
]);

const policyControlFlags = [
  "DOWNLOAD",
  "UPLOAD",
  "DIALOG",
  "PERM",
  "EVAL",
  "AUDIT",
];
function policyControls(env: NodeJS.ProcessEnv): Array<[string, boolean]> {
  return policyControlFlags.map((name) => [
    name,
    env[`EGO_BROWSER_POLICY_${name}`] === "0",
  ]);
}

function pathUnder(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

export interface AutoRecoverChromeOptions {
  headless: boolean;
  env?: NodeJS.ProcessEnv;
  userClosed?: boolean;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  reason?: "pipe" | "exit" | string;
}

export function shouldAutoRecoverChrome(
  opts: AutoRecoverChromeOptions,
): boolean {
  if (opts.userClosed === true) return false;
  const env = opts.env ?? process.env;
  const raw = (
    env.CAIRN_AUTO_RESTART?.trim() ||
    env.EGO_AUTO_RESTART?.trim() ||
    ""
  ).toLowerCase();
  const cleanExit = opts.exitCode === 0 && !opts.signal;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") {
    return false;
  }
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") {
    return !cleanExit;
  }
  if (!opts.headless) return false;
  if (cleanExit) return false;
  return (
    opts.reason === "pipe" ||
    opts.reason === "corrupt" ||
    opts.exitCode !== 0 ||
    opts.signal != null
  );
}

export interface LinuxHostOptions {
  heavyConcurrency?: number;
  heavyAgingMs?: number;
  readProcFile?: ProcFileReader;
  now?: () => number;
  shellBridge?: ShellControlBridge;
  locks?: AccountLocks;
}

type HandoffWaitResult =
  | {
      resumed: true;
      resolution: "user_handed_back";
      url?: string;
      elapsedMs: number;
    }
  | {
      resumed: false;
      resolution: "user_cancelled" | "timeout";
      url?: string;
      elapsedMs: number;
    };

type HandoffSessionEntry = {
  sessionId: string;
  targetId: string;
  worldName: string;
  scriptId?: string;
};

type HandoffWaiter = {
  resolve: (result: HandoffWaitResult) => void;
  timer?: NodeJS.Timeout;
  heartbeat?: NodeJS.Timeout;
  cleanupDisconnect?: () => void;
  startedAt: number;
};

type ActiveHandoff = {
  spaceId: number;
  spaceName: string;
  reason: string;
  actionLabel: string;
  startedAt: number;
  expiresAt?: number;
  worldName: string;
  bindingName: string;
  nonce: string;
  mountedKey: string;
  teardownKey: string;
  consumed: boolean;
  sessions: Map<string, HandoffSessionEntry>;
  targetSessions: Map<string, string>;
  waiters: Set<HandoffWaiter>;
};

const AUTH_HYDRATE_WORLD = "cairn_auth_hydrate";
const DEFAULT_HANDOFF_WAIT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const HANDOFF_TEARDOWN_CAP_MS = 500;

function buildMissingKeysHydrationScript(originState: StorageOrigin): string {
  const origin = originKey(originState.origin);
  const localPairs = (originState.localStorage ?? []).map((item) => [
    String(item.name),
    String(item.value),
  ]);
  const sessionPairs = (originState.sessionStorage ?? []).map((item) => [
    String(item.name),
    String(item.value),
  ]);
  return `(() => {
  try {
    if (window !== window.top) return;
    if (window.location.origin !== ${JSON.stringify(origin)}) return;
    const localItems = ${JSON.stringify(localPairs)};
    for (const [key, value] of localItems) {
      if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, value);
    }
    const sessionItems = ${JSON.stringify(sessionPairs)};
    for (const [key, value] of sessionItems) {
      if (window.sessionStorage.getItem(key) === null) window.sessionStorage.setItem(key, value);
    }
  } catch {}
})();`;
}

const CORRELATION_MARKER = "#__cairn_corr=";
function extractCorrelationId(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const idx = url.indexOf(CORRELATION_MARKER);
  if (idx < 0) return undefined;
  const rest = url.slice(idx + CORRELATION_MARKER.length);
  const end = rest.search(/[&#]/);
  const id = end >= 0 ? rest.slice(0, end) : rest;
  return id || undefined;
}

type HostChrome = ChromeInstance | DockCairnInstance;

export class LinuxHost {
  readonly spaces: LinuxTaskSpaces;
  readonly directory: string;
  readonly recoveryKey: string;
  private store?: SpaceStore;
  private diffStore?: DiffBaselineStore;
  private cookieStore?: CookieBundleStore;
  private storageBundles?: StorageStateBundleStore;
  private spaceAuthStore?: SpaceAuthStore;
  private pendingStorageHydration = new Map<
    number,
    Map<string, StorageOrigin>
  >();
  private hydrationScripts = new Map<
    number,
    Map<string, Map<string, string>>
  >();
  private hydrationSessions = new Map<string, string>();
  private hydrationTargets = new Map<
    string,
    { targetId: string; spaceId: number }
  >();
  private handoffVisitedOrigins = new Map<number, Map<string, StorageOrigin>>();
  private activeHandoffs = new Map<number, ActiveHandoff>();
  private handoffSessionToSpace = new Map<string, number>();
  private handoffAttaching = new Set<string>();
  private lastHandoffOutcome = new Map<number, HandoffWaitResult>();
  private chromeVersion?: {
    version: string;
    supported: boolean;
    reason: string;
    testedRange: string;
  };
  private locks?: AccountLocks;
  private workspaceLocks?: WorkspaceLocks;
  private generation = 0;
  private recovering?: Promise<void>;
  private recoveryDone?: () => void;
  private lastRestartAt = 0;
  private restartTimestamps: number[] = [];
  private recoveredFrom: Record<string, string> = {};
  private crashedTargets = new Set<string>();
  private degradedSpaces = new Map<
    number,
    { reason: string; failedOrdinals: number[] }
  >();
  private spaceTabs = new Map<
    number,
    Map<
      string,
      { ordinal: number; url: string; title: string; openerOrdinal?: number }
    >
  >();
  private clients = new Set<Client>();
  private targets = new Map<string, any>();
  private tabOwner = new Map<string, number>();
  private borrowedUserTargetIds = new Set<string>();
  private readonly overlayMachine = new AgentOverlayStateMachine({
    backend: "page_fallback",
    glowStyle: glowStyleFromEnv(),
  });
  private overlayMountedTargets = new Set<string>();
  private captureMutexes = new Map<string, Promise<unknown>>();
  private epochs = new Map<number, number>();
  private active = new Map<number, string>();
  private axSessions = new Map<string, string>();
  private axAttaching = new Map<string, Promise<string>>();
  private axTargets = new Map<string, string>();
  private diffBaselines = new Map<string, DiffBaseline>();
  private diffBaselineMeta = new Map<
    string,
    { lastUsedAt: number; hostGeneration?: number }
  >();
  private diffBaselineLoad: Promise<void> = Promise.resolve();
  private diffBaselinesLoaded = false;
  private diffDeletedTargetsBeforeLoad = new Set<string>();
  private closed = false;
  private closingPromise?: Promise<void>;
  private diffSeq = new Map<string, number>();
  private spaEpoch = new Map<string, number>();
  private pageEnabled = new Set<string>();
  private overridden = new Set<string>();
  readonly policy: SecurityPolicy = resolveSecurityPolicy();
  private readonly upload: UploadContext;
  private audit?: AuditLog;
  private downloadRoot = "";
  private downloads = new Map<
    string,
    { spaceId: number; name: string; rawName?: string; blocked?: string }
  >();
  private downloadInfo = new Map<number, any>();
  private dialogHistory: any[] = [];
  private dialogTimers = new Map<string, NodeJS.Timeout>();
  private permissionsUnenforced = false;
  private downloadBehaviorUnavailableChromes = new WeakSet<object>();
  private downloadTotal = 0;
  private downloadDenied = 0;
  private identity: Promise<{ ua: string; version: string } | null> | undefined;
  private prewarm = process.env.EGO_AX_PREWARM !== "0";
  private themeHandler?: (mode: ThemeMode) => Promise<ThemeApplyResult>;
  private appliedTheme?: ResolvedTheme;
  private x11Helper?: ChildProcess;
  private shellBridge?: ShellControlBridge;
  private shellBridgeConnectPromise?: Promise<ShellControlBridge | undefined>;
  private shellBridgeGen = 0;
  private userClosed = false;
  private quarantinedTargets = new Set<string>();
  private tabIdByTargetId = new Map<string, string>();
  private targetIdByTabId = new Map<string, string>();
  private targetWaiters = new Set<(info: any) => void>();
  private correlationWaiters = new Map<string, (info: any) => void>();
  private pendingCorrelatedTargets = new Map<string, any>();
  private lanes = new Map<string, Promise<unknown>>();
  private controlTail: Promise<unknown> = Promise.resolve();
  private spaceScheduler = new SpaceScheduler();
  private inflight = new Map<
    Client,
    Map<
      number,
      {
        cancelled: boolean;
        started: boolean;
        abort?: () => void;
        reject?: (error: any) => void;
        cancelQueued?: (error?: Error) => void;
        method: string;
        spaceId: number | null;
      }
    >
  >();
  private readonly heavySemaphore: Semaphore;
  private readonly readProcFile?: ProcFileReader;
  private readonly now: () => number;
  private actionRules: PolicyRule[] = [];
  private actionRuleErrors: string[] = [];
  private taintedOrigins = new Map<number, Set<string>>();
  private memoryBytes = new Map<number, number>();
  private memorySource = new Map<number, "pss" | "cdp">();
  private memorySampledAt = new Map<number, number>();
  private tabLastUsed = new Map<string, number>();
  private downloadBytes = new Map<number, number>();
  private quotaWarned = new Set<string>();
  private quotaState = new Map<number, string>();
  readonly instanceId = randomUUID();
  readonly startedAt = Date.now();
  private defaultChrome: HostChrome;
  private readonly chromeContext = new AsyncLocalStorage<{
    chrome: HostChrome;
    chromeId: string;
  }>();
  private chromes = new Map<
    string,
    {
      chrome: HostChrome;
      profileId: string;
      profileName: string;
      state: "up" | "down";
      closing?: boolean;
      lastUsed: number;
      policy: RestartPolicy;
      watchdog?: BrowserWatchdog;
    }
  >();
  private targetChrome = new Map<string, string>();
  private profileChrome = new Map<string, string>();
  private instanceStarting = new Map<string, Promise<any>>();
  private instanceRestarting = new Map<string, Promise<void>>();
  private get profileIsolation(): boolean {
    return (
      this.defaultChrome.ownedProcess !== false &&
      (process.env.CAIRN_PROFILE_ISOLATION ||
        process.env.EGO_PROFILE_ISOLATION) === "1"
    );
  }

  get chrome(): HostChrome {
    return this.chromeContext.getStore()?.chrome ?? this.defaultChrome;
  }
  set chrome(next: HostChrome) {
    this.defaultChrome = next;
  }
  get currentChromeId(): string {
    return this.chromeContext.getStore()?.chromeId ?? DEFAULT_PROFILE;
  }

  constructor(
    initialChrome: HostChrome,
    stateDir = "",
    options: LinuxHostOptions = {},
  ) {
    this.defaultChrome = initialChrome;
    const chrome = initialChrome;
    this.directory = stateDir;
    this.now = options.now ?? Date.now;
    this.readProcFile = options.readProcFile;
    const heavyPermits =
      typeof options.heavyConcurrency === "number" &&
      Number.isInteger(options.heavyConcurrency) &&
      options.heavyConcurrency >= 1
        ? options.heavyConcurrency
        : 2;
    this.heavySemaphore = new Semaphore({
      permits: heavyPermits,
      ...(typeof options.heavyAgingMs === "number" && options.heavyAgingMs > 0
        ? { agingMs: options.heavyAgingMs }
        : {}),
      now: this.now,
    });
    this.recoveryKey = createHash("sha256")
      .update(stateDir || "no-directory")
      .digest("hex")
      .slice(0, 16);
    this.spaces = new LinuxTaskSpaces(chrome.bridge.call, {
      useShellPartitions: () => this.usesShellPartitions(),
    });
    this.chromes.set(DEFAULT_PROFILE, {
      chrome,
      profileId: DEFAULT_PROFILE,
      profileName: "Default",
      state: "up",
      lastUsed: Date.now(),
      policy: new RestartPolicy(),
    });
    chrome.bridge.onEvent = (event) => this.onEvent(event);
    if (options.shellBridge) {
      this.shellBridge = options.shellBridge;
      this.wireShellBridgeEvents(options.shellBridge);
    } else if (chrome.shellMode === "native" && chrome.shellSockPath) {
      void this.connectShellBridge(chrome.shellSockPath);
    }
    this.upload = createUploadContext({
      env: process.env,
      stateDir: stateDir || undefined,
      agentWorkspace: process.env.EGO_BROWSER_AGENT_WORKSPACE,
    });
    if (stateDir) {
      if (chrome.ownedProcess !== false) this.store = new SpaceStore(stateDir);
      this.diffStore = new DiffBaselineStore(stateDir, { now: this.now });
      this.diffBaselineLoad = this.loadDiffBaselines();
      this.cookieStore = new CookieBundleStore(stateDir);
      this.storageBundles = new StorageStateBundleStore(stateDir);
      this.spaceAuthStore = new SpaceAuthStore(stateDir);
      this.locks = options.locks ?? new AccountLocks(stateDir);
      this.workspaceLocks = new WorkspaceLocks(stateDir, this.instanceId);
      this.downloadRoot = joinPath(stateDir, "downloads");
      if (this.policy.audit.enabled)
        this.audit = new AuditLog({
          dir: joinPath(stateDir, "audit"),
          tier: this.policy.tier,
          hashChain: this.policy.audit.hashChain,
          onError: (error) =>
            process.stderr.write(
              `[ego-browser] audit write failed: ${error.message}\n`,
            ),
        });
      this.loadActionRules();
      void this.audit
        ?.write({
          action: "policy.init",
          decision: "allow",
          result: {
            ok: true,
            mode: this.policy.tier,
            disabled:
              this.policy.tier === "strict"
                ? []
                : policyControls(process.env)
                    .filter(([, disabled]) => disabled)
                    .map(([name]) => name),
            ignored:
              this.policy.tier === "strict"
                ? policyControls(process.env)
                    .filter(([, disabled]) => disabled)
                    .map(([name]) => name)
                : [],
          },
        })
        .catch(() => {});
    }
  }
  private auditWrite(entry: any) {
    if (this.closed) return Promise.resolve();
    return this.audit?.write(entry).catch(() => {}) ?? Promise.resolve();
  }

  async supervisorAudit(action: string, origin?: string) {
    await this.auditWrite({
      action: `supervisor.${action}`,
      ...(origin ? { origin } : {}),
      decision: "allow",
      result: { ok: true, generation: this.generation },
    });
  }

  get hostGeneration(): number {
    return this.generation;
  }
  get recoveredTargets(): Record<string, string> {
    return { ...this.recoveredFrom };
  }
  get isRecovering(): boolean {
    return Boolean(this.recovering);
  }
  /** Installed by runLinuxHost; owns the controlled Chrome restart. */
  setThemeHandler(handler: (mode: ThemeMode) => Promise<ThemeApplyResult>) {
    this.themeHandler = handler;
  }

  /**
   * Write the resolved shell into every home tab URL before a theme restart.
   * A restored tab then loads `?theme=<resolved>` directly, so a fast restart
   * cannot fall back to a localStorage write that never reached disk.
   */
  stageHomeTheme(resolved: ResolvedTheme): void {
    const home = homeUrl();
    if (!home) return;
    let changed = false;
    for (const tabs of this.spaceTabs.values()) {
      for (const tab of tabs.values()) {
        const next = themeUrlWithResolved(tab.url, resolved, home);
        if (next && next !== tab.url) {
          tab.url = next;
          changed = true;
        }
      }
    }
    if (changed) this.persistSoon();
  }

  /** Persist a theme mode and restart Chrome (or update Native Shell) into the matching shell. */
  async applyTheme(mode: ThemeMode): Promise<ThemeApplyResult> {
    if (this.defaultChrome.ownedProcess === false)
      throw egoError(
        "EGO_POLICY_DENIED",
        "Theme changes are unavailable for borrowed Dock Cairn",
      );
    const bridge = await this.getShellBridge();
    if (this.chrome.shellMode === "native" && bridge?.isConnected()) {
      await this.persistShellThemePreference(mode);
      const resolved = resolveTheme(mode);
      this.stageHomeTheme(resolved);
      await bridge.setTheme({ theme: mode, resolved });
      this.appliedTheme = resolved;
      void this.refreshOpenHomeTabs(resolved);
      return { mode, resolved, restarted: false };
    }
    if (this.chrome.shellMode === "chrome" && this.chrome.cdpSocketPath) {
      await this.persistShellThemePreference(mode);
      const resolved = resolveTheme(mode);
      this.stageHomeTheme(resolved);
      await this.writeProfileThemeSignal(mode, resolved);
      this.appliedTheme = resolved;
      void this.refreshOpenHomeTabs(resolved);
      return { mode, resolved, restarted: false };
    }
    if (!this.themeHandler)
      throw egoError(
        "EGO_OPERATION_FAILED",
        "theme switching is unavailable in this host",
      );
    const result = await this.themeHandler(mode);
    this.appliedTheme = result.resolved;
    return result;
  }

  private isQuarantinedTargetInfo(info: any): boolean {
    if (!info) return false;
    const targetId = typeof info.targetId === "string" ? info.targetId : "";
    if (isQuarantinedShellTarget(info.url, info.type)) {
      if (targetId) {
        this.quarantinedTargets.add(targetId);
        this.targets.delete(targetId);
        this.tabOwner.delete(targetId);
      }
      return true;
    }
    if (targetId && this.quarantinedTargets.has(targetId)) {
      return true;
    }
    return false;
  }

  private assertTargetNotQuarantined(targetId: unknown): void {
    if (typeof targetId === "string" && this.quarantinedTargets.has(targetId)) {
      throw egoError(
        "EGO_POLICY_DENIED",
        "Access to internal Cairn shell UI target is denied",
      );
    }
  }

  private async writeProfileThemeSignal(
    mode: ThemeMode,
    resolved: ResolvedTheme,
  ): Promise<void> {
    const profileDir = this.chrome.profileDir;
    if (!profileDir) return;
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const target = join(profileDir, "cairn_theme.json");
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(
      temporary,
      `${JSON.stringify({ mode, theme: resolved, resolved })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(temporary, target);
  }

  private async persistShellThemePreference(mode: ThemeMode): Promise<void> {
    const hasExplicitDir = Boolean(
      process.env.CAIRN_LINUX_STATE_DIR?.trim() ||
      process.env.EGO_LINUX_STATE_DIR?.trim(),
    );
    if (hasExplicitDir || !process.env.NODE_TEST_CONTEXT) {
      await writeThemePreference(mode, process.env);
      return;
    }
    if (this.directory) {
      await writeThemePreference(mode, {
        ...process.env,
        EGO_LINUX_STATE_DIR: this.directory,
      });
    }
  }

  private async refreshOpenHomeTabs(resolved: ResolvedTheme): Promise<void> {
    const home = homeUrl();
    if (!home) return;
    for (const [targetId, info] of [...this.targets]) {
      if (info?.type !== "page" || !isBundledHomeUrl(info.url, home)) continue;
      const nextUrl = themeUrlWithResolved(info.url, resolved, home);
      if (!nextUrl) continue;
      try {
        const sessionId = await this.attachAx(targetId);
        const quoted = JSON.stringify(nextUrl);
        await this.chrome.bridge
          .call(
            "Runtime.evaluate",
            {
              expression: `history.replaceState(null, "", ${quoted}); window.dispatchEvent(new CustomEvent("cairn-refresh-telemetry", { detail: { url: ${quoted} } }));`,
            },
            sessionId,
          )
          .catch(() => {});
      } catch {}
    }
  }

  private usesShellPartitions(): boolean {
    return (
      this.chrome.shellMode === "native" ||
      Boolean(this.shellBridge?.isConnected())
    );
  }

  private connectShellBridge(
    sockPath: string,
  ): Promise<ShellControlBridge | undefined> {
    const gen = this.shellBridgeGen;
    this.shellBridgeConnectPromise = connectShellBridgeWithRetry(sockPath, 5000)
      .then((bridge) => {
        if (gen !== this.shellBridgeGen) {
          bridge.close();
          return undefined;
        }
        this.shellBridge = bridge;
        this.wireShellBridgeEvents(bridge);
        return bridge;
      })
      .catch(() => undefined);
    return this.shellBridgeConnectPromise;
  }

  private async getShellBridge(): Promise<ShellControlBridge | undefined> {
    if (this.shellBridge?.isConnected()) return this.shellBridge;
    if (this.shellBridgeConnectPromise) {
      const connected = await this.shellBridgeConnectPromise;
      if (connected?.isConnected()) return connected;
    }
    if (this.chrome.shellMode === "native" && this.chrome.shellSockPath) {
      const connected = await this.connectShellBridge(
        this.chrome.shellSockPath,
      );
      if (connected?.isConnected()) return connected;
    }
    return undefined;
  }

  private async activateAndFocusShellWindow(
    shellBridge: ShellControlBridge,
    targetId: string,
    tabId: string | undefined,
    sid: string,
  ): Promise<void> {
    const activated = await shellBridge
      .activateTab({ targetId, ...(tabId ? { tabId } : {}) })
      .catch(() => undefined);
    await shellBridge
      .focusWindow({
        ...(sid !== "-" ? { startupId: sid } : {}),
        ...(typeof activated?.windowId === "number"
          ? { windowId: activated.windowId }
          : {}),
      })
      .catch(() => {});
  }

  isUserClosed(): boolean {
    return this.userClosed;
  }

  closeShellBridge(): void {
    this.shellBridgeGen += 1;
    const bridge = this.shellBridge;
    this.shellBridge = undefined;
    this.shellBridgeConnectPromise = undefined;
    this.tabIdByTargetId.clear();
    this.targetIdByTabId.clear();
    bridge?.close();
  }

  async close(
    options: { deleteState?: boolean; flush?: boolean } = {},
  ): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      this.closed = true;
      this.closeShellBridge();
      this.closeX11Helper();
      for (const timer of this.dialogTimers.values()) clearTimeout(timer);
      this.dialogTimers.clear();
      await this.diffBaselineLoad.catch(() => {});
      if (options.deleteState) {
        await this.store?.delete().catch(() => {});
      } else if (options.flush !== false) {
        await this.store?.flush().catch(() => {});
      }
      await this.store?.close().catch(() => {});
      if (options.flush !== false) {
        await this.diffStore?.flush().catch(() => {});
      }
      await this.diffStore?.close().catch(() => {});
      await this.audit?.close().catch(() => {});
      await this.closeProfileInstances().catch(() => {});
      this.endRecovery();
    })();
    return this.closingPromise;
  }

  async shutdownCleanup(deleteState = true): Promise<void> {
    await this.close({ deleteState, flush: true });
  }

  private wireShellBridgeEvents(bridge: ShellControlBridge): void {
    bridge.onEvent((event, data) => {
      void this.handleShellBridgeEvent(event, data);
    });
  }

  private async handleShellBridgeEvent(
    event: string,
    data: any,
  ): Promise<void> {
    if (event === "shellClosingByUser") {
      this.userClosed = true;
      return;
    }

    if (event === "themeChangedByUser") {
      const requested = isThemeMode(data?.theme)
        ? data.theme
        : isResolvedTheme(data?.resolved)
          ? data.resolved
          : undefined;
      if (!requested) return;
      const resolved = isResolvedTheme(data?.resolved)
        ? data.resolved
        : resolveTheme(requested);
      await this.persistShellThemePreference(requested).catch(() => {});
      this.appliedTheme = resolved;
      this.stageHomeTheme(resolved);
      void this.refreshOpenHomeTabs(resolved);
      return;
    }

    if (event === "handOffToggleByUser") {
      const spaceId = Number(data?.spaceId);
      if (!Number.isSafeInteger(spaceId)) return;
      let space;
      try {
        space = this.spaces.require(spaceId, false);
      } catch {
        return;
      }
      if (
        this.activeHandoffs.has(spaceId) ||
        space.ownership === "agentDelegatedToUser"
      ) {
        await this.dismissHandoffOnTakeover(spaceId);
        try {
          if (this.spaces.require(spaceId, false).ownership !== "agent") {
            this.spaces.takeOverTaskSpace(spaceId);
          }
        } catch {}
        if (this.shellBridge?.isConnected()) {
          void this.shellBridge
            .setHandOff({ spaceId: String(spaceId), active: false })
            .catch(() => {});
          void this.shellBridge
            .setSpaceState({
              spaceId: String(spaceId),
              name: space.name,
              status: "idle",
            })
            .catch(() => {});
        }
        return;
      }
      if (space.ownership === "agent") {
        await this.beginSpaceHandOff(
          spaceId,
          {},
          typeof data?.targetId === "string" ? data.targetId : undefined,
        ).catch(() => {});
      }
      return;
    }

    if (event === "tabClosedByUser") {
      const tabId = typeof data?.tabId === "string" ? data.tabId : "";
      const targetId =
        typeof data?.targetId === "string" && data.targetId
          ? data.targetId
          : tabId
            ? this.targetIdByTabId.get(tabId)
            : undefined;
      if (tabId) this.targetIdByTabId.delete(tabId);
      if (targetId) {
        const mappedTabId = this.tabIdByTargetId.get(targetId);
        this.tabIdByTargetId.delete(targetId);
        if (mappedTabId) this.targetIdByTabId.delete(mappedTabId);
        this.targets.delete(targetId);
        this.targetChrome.delete(targetId);
        this.axSessions.delete(targetId);
        this.forgetTarget(targetId);
        void this.handleHandoffTargetDestroyed(targetId);
      }
      return;
    }

    if (event === "tabActivatedByUser") {
      const tabId = typeof data?.tabId === "string" ? data.tabId : "";
      const targetId =
        typeof data?.targetId === "string" && data.targetId
          ? data.targetId
          : tabId
            ? this.targetIdByTabId.get(tabId)
            : undefined;
      if (!targetId) return;
      const parsedSpaceId = Number(data?.spaceId);
      const spaceId = Number.isSafeInteger(parsedSpaceId)
        ? parsedSpaceId
        : this.tabOwner.get(targetId);
      if (spaceId !== undefined) {
        this.active.set(spaceId, targetId);
        this.touchTab(targetId);
        this.persistSoon();
      }
      return;
    }

    if (event === "openInSystemChrome") {
      const rawUrl = typeof data?.url === "string" ? data.url.trim() : "";
      const safeUrl =
        rawUrl && !rawUrl.startsWith("-") && isSafeWindowUrl(rawUrl)
          ? rawUrl
          : undefined;
      const requestedMode =
        data?.mode === "system-browser" || data?.mode === "cairn-chrome"
          ? data.mode
          : undefined;
      const isAuthHandoff =
        requestedMode === "system-browser" ||
        (safeUrl !== undefined && isGoogleAuthRejectionUrl(safeUrl));
      const targetUrl = isAuthHandoff
        ? resolveExternalAuthUrlForHost(rawUrl)
        : safeUrl;
      if (isAuthHandoff && targetUrl) {
        const systemBrowser = findUninstrumentedSystemBrowserForHost(
          process.env,
        );
        if (systemBrowser) {
          try {
            const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
            delete cleanEnv.ELECTRON_RUN_AS_NODE;
            delete cleanEnv.NODE_OPTIONS;
            delete cleanEnv.CHROME_REMOTE_DEBUGGING_PORT;
            delete cleanEnv.CAIRN_SHELL_SOCK;
            delete cleanEnv.CAIRN_BOOT_URL;
            delete cleanEnv.CAIRN_SHELL;
            if (cleanEnv.GOOGLE_API_KEY === "no")
              delete cleanEnv.GOOGLE_API_KEY;
            if (cleanEnv.GOOGLE_DEFAULT_CLIENT_ID === "no") {
              delete cleanEnv.GOOGLE_DEFAULT_CLIENT_ID;
            }
            if (cleanEnv.GOOGLE_DEFAULT_CLIENT_SECRET === "no") {
              delete cleanEnv.GOOGLE_DEFAULT_CLIENT_SECRET;
            }
            const child = spawn(systemBrowser, [targetUrl], {
              env: cleanEnv,
              detached: true,
              stdio: "ignore",
            });
            child.on("error", () => {});
            child.unref();
            return;
          } catch {}
        }
      }
      const args = [
        "open",
        "--engine=chrome",
        ...(targetUrl ? [targetUrl] : []),
      ];
      const spawnOpts = {
        env: { ...process.env, CAIRN_SHELL: "chrome" },
        detached: true,
        stdio: "ignore" as const,
      };
      try {
        if (existsSync("/usr/bin/cairn")) {
          const child = spawn("/usr/bin/cairn", args, spawnOpts);
          child.on("error", () => {});
          child.unref();
          return;
        }
        const hostDir = dirname(fileURLToPath(import.meta.url));
        const cliCandidates = [
          joinPath(hostDir, "index.js"),
          joinPath(hostDir, "..", "index.js"),
          joinPath(hostDir, "..", "..", "out", "index.js"),
        ];
        const cliEntry = cliCandidates.find((candidate) =>
          existsSync(candidate),
        );
        if (!cliEntry) return;
        const child = spawn(process.execPath, [cliEntry, ...args], spawnOpts);
        child.on("error", () => {});
        child.unref();
      } catch {}
    }
  }

  beginRecovery(): void {
    if (this.recovering) return;
    this.recovering = new Promise<void>((resolve) => {
      this.recoveryDone = resolve;
    });
  }
  endRecovery(): void {
    this.recoveryDone?.();
    this.recoveryDone = undefined;
    this.recovering = undefined;
  }
  get restartHistory(): number[] {
    return [...this.restartTimestamps];
  }
  set restartHistory(values: number[]) {
    this.restartTimestamps = values.filter((value) => Number.isFinite(value));
  }
  noteRestartTimestamp(at: number): void {
    this.restartTimestamps = [...this.restartTimestamps, at].slice(-20);
  }

  private persistSoon(): void {
    if (this.closed || !this.store) return;
    try {
      this.store.schedule(this.stateSnapshot());
    } catch {}
  }

  private async loadDiffBaselines(): Promise<void> {
    if (!this.diffStore) {
      this.diffBaselinesLoaded = true;
      return;
    }
    try {
      const loaded = await this.diffStore.load({ now: this.now() });
      let prunedBeforeLoad = false;
      for (const [key, entry] of loaded) {
        const sep = key.indexOf("\u0000");
        const targetId = sep >= 0 ? key.slice(0, sep) : key;
        if (this.diffDeletedTargetsBeforeLoad.has(targetId)) {
          prunedBeforeLoad = true;
          continue;
        }
        if (this.diffBaselines.has(key)) continue;
        this.diffBaselines.set(key, entry.baseline);
        this.diffBaselineMeta.set(key, {
          lastUsedAt: entry.lastUsedAt,
          ...(entry.hostGeneration !== undefined
            ? { hostGeneration: entry.hostGeneration }
            : {}),
        });
        this.diffSeq.set(
          key,
          Math.max(this.diffSeq.get(key) ?? 0, entry.baseline.seq),
        );
      }
      this.diffDeletedTargetsBeforeLoad.clear();
      this.diffBaselinesLoaded = true;
      if (prunedBeforeLoad && !this.closed) this.persistDiffBaselinesSoon();
    } catch {
      this.diffBaselinesLoaded = true;
    }
  }

  private persistDiffBaselinesSoon(): void {
    if (this.closed || !this.diffStore) return;
    const now = this.now();
    const combined = new Map<string, PersistedDiffBaselineEntry>();
    for (const [key, baseline] of this.diffBaselines) {
      const meta = this.diffBaselineMeta.get(key);
      combined.set(key, {
        baseline,
        lastUsedAt: meta?.lastUsedAt ?? now,
        ...(meta?.hostGeneration !== undefined
          ? { hostGeneration: meta.hostGeneration }
          : {}),
      });
    }
    const bounded = pruneAndEvictDiffBaselines(combined, {
      now,
      ttlMs: DEFAULT_DIFF_BASELINE_TTL_MS,
      maxEntries: MAX_DIFF_BASELINE_ENTRIES,
    });
    for (const key of [...this.diffBaselines.keys()]) {
      if (bounded.has(key)) continue;
      this.diffBaselines.delete(key);
      this.diffBaselineMeta.delete(key);
      this.diffSeq.delete(key);
    }
    if (!this.diffStore) return;
    try {
      this.diffStore.schedule(bounded);
    } catch {}
  }

  private deleteDiffBaselinesForTarget(targetId: string): void {
    if (!this.diffBaselinesLoaded)
      this.diffDeletedTargetsBeforeLoad.add(targetId);
    const prefix = `${targetId}\u0000`;
    let deleted = false;
    for (const key of [...this.diffBaselines.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.diffBaselines.delete(key);
      this.diffBaselineMeta.delete(key);
      this.diffSeq.delete(key);
      deleted = true;
    }
    if (deleted && this.diffBaselinesLoaded) this.persistDiffBaselinesSoon();
  }

  async flushDiffBaselines(): Promise<void> {
    await this.diffBaselineLoad;
    await this.diffStore?.flush();
  }

  private stateSnapshot(): PersistedState {
    const spaces = this.spaces.snapshot().map((space) => {
      const tabs = [...(this.spaceTabs.get(space.id)?.entries() ?? [])]
        .map(([targetId, tab]) => ({ targetId, ...tab }))
        .sort((a, b) => a.ordinal - b.ordinal)
        .slice(0, 20);
      return {
        id: space.id,
        name: space.name,
        ownership: space.ownership,
        createdBy: space.createdBy,
        profileId: space.profileId,
        profileName: space.profileName,
        createdAt: space.createdAt,
        isolation: space.isolation,
        instanceId: space.instanceId,
        ...(space.bundleId ? { bundleId: space.bundleId } : {}),
        ...(space.chromeId ? { chromeId: space.chromeId } : {}),
        ...(space.persistAuth ? { persistAuth: space.persistAuth } : {}),
        quota: space.quota,
        lockIds: [...space.lockIds],
        epoch: this.epochs.get(space.id) ?? 0,
        activeOrdinal: tabs.find(
          (tab) => tab.targetId === this.active.get(space.id),
        )?.ordinal,
        tabs,
        ...(this.degradedSpaces.has(space.id)
          ? { degraded: this.degradedSpaces.get(space.id) }
          : {}),
      };
    });
    return {
      version: 1,
      hostInstanceId: this.instanceId,
      generation: this.generation,
      tier: this.policy.tier,
      nextId: this.spaces.currentNextId(),
      savedAt: Date.now(),
      counters: {
        downloadTotal: this.downloadTotal,
        downloadDenied: this.downloadDenied,
      },
      restartTimestamps: [...this.restartTimestamps],
      spaces,
    };
  }

  /** Capture a tab as soon as Chrome reports it. */
  private noteTarget(info: any): void {
    if (!info?.targetId || info.type !== "page") return;
    let space = info.browserContextId
      ? this.spaces.findByContext(info.browserContextId)
      : undefined;
    const spaceExisted = Boolean(space);
    if (!space) {
      const owner =
        this.tabOwner.get(info.targetId) ??
        (info.openerId ? this.tabOwner.get(info.openerId) : undefined);
      if (owner !== undefined) {
        try {
          space = this.spaces.require(owner, false);
        } catch {
          space = undefined;
        }
      }
    }
    if (!space && this.currentChromeId !== DEFAULT_PROFILE)
      space = this.spaces
        .snapshot()
        .find(
          (item) =>
            item.isolation === "profile" &&
            item.chromeId === this.currentChromeId,
        );
    if (!space) return;
    if (space.isolation === "shared" && !this.tabOwner.has(info.targetId))
      this.tabOwner.set(info.targetId, space.id);
    let tabs = this.spaceTabs.get(space.id);
    if (!tabs) {
      tabs = new Map();
      this.spaceTabs.set(space.id, tabs);
    }
    const known = tabs.get(info.targetId);
    const nextUrl = String(info.url ?? "about:blank");
    if (
      !known ||
      known.url !== nextUrl ||
      !this.tabLastUsed.has(info.targetId)
    ) {
      this.touchTab(info.targetId);
    }
    const ordinal =
      known?.ordinal ??
      Math.max(0, ...[...tabs.values()].map((tab) => tab.ordinal)) + 1;
    tabs.set(info.targetId, {
      ordinal: Math.min(ordinal, 20),
      url: nextUrl,
      title: String(info.title ?? ""),
      ...(known?.openerOrdinal ? { openerOrdinal: known.openerOrdinal } : {}),
    });
    this.persistSoon();
  }

  private touchTab(targetId: string | undefined, at = this.now()): void {
    if (!targetId) return;
    this.tabLastUsed.set(targetId, at);
  }

  private forgetTarget(targetId: unknown): void {
    if (typeof targetId !== "string") return;
    this.tabOwner.delete(targetId);
    this.tabLastUsed.delete(targetId);
    this.deleteDiffBaselinesForTarget(targetId);
    for (const [spaceId, tabs] of this.spaceTabs) {
      if (!tabs.delete(targetId)) continue;
      if (this.active.get(spaceId) === targetId) this.active.delete(spaceId);
      this.persistSoon();
    }
  }

  /** Reload one crashed renderer once; other tabs and spaces are untouched. */
  private async reloadCrashedTarget(targetId: string): Promise<void> {
    if (this.chrome.ownedProcess === false) return;
    if (this.crashedTargets.has(targetId)) return;
    this.crashedTargets.add(targetId);
    const info = this.targets.get(targetId);
    const space = info?.browserContextId
      ? this.spaces.findByContext(info.browserContextId)
      : undefined;
    try {
      const { sessionId } = await this.chrome.bridge.call(
        "Target.attachToTarget",
        { targetId, flatten: true },
      );
      await this.chrome.bridge.call(
        "Page.reload",
        { ignoreCache: true },
        sessionId,
        10_000,
      );
      await this.supervisorAudit("crash", info?.url);
    } catch {
      if (space)
        this.degradedSpaces.set(space.id, {
          reason: "renderer_crashed",
          failedOrdinals: [],
        });
      this.persistSoon();
    }
  }

  /** Load persisted spaces and recreate contexts/targets after a host restart. */
  async bootstrap(state?: PersistedState): Promise<void> {
    await this.diffBaselineLoad;
    this.spaces.setNextId(state?.nextId ?? 0);
    if (!state || this.defaultChrome.ownedProcess === false) {
      this.persistSoon();
      return;
    }
    this.generation = state.generation;
    if (process.env.EGO_RECOVERY === "0") {
      await this.supervisorAudit("recover");
      this.persistSoon();
      return;
    }
    if (this.policy.tier === "open") {
      await this.supervisorAudit("recover");
      this.generation = state.generation + 1;
      this.persistSoon();
      return;
    }
    const result = await this.recreateSpaces(state.spaces);
    this.recoveredFrom = result.mapping;
    this.generation = state.generation + 1;
    await this.supervisorAudit("recover");
    this.persistSoon();
  }

  private async createBrowserTabTarget(
    space: {
      id: number;
      name?: string;
      isolation?: string;
      profileId?: string;
      browserContextId: string;
    },
    url: string,
    options: { newWindow?: boolean } = {},
  ): Promise<{ targetId: string }> {
    const pending = this.pendingStorageHydration.get(space.id);
    let urlOrigin: string | undefined;
    if (pending?.size && url && url !== "about:blank") {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          urlOrigin = originKey(parsed.origin);
        }
      } catch {}
    }
    const deferNavigateForHydration = Boolean(
      pending?.size &&
      url &&
      url !== "about:blank" &&
      (!urlOrigin || pending.has(urlOrigin)),
    );

    const shellBridge =
      this.chrome.shellMode === "native"
        ? await this.getShellBridge()
        : undefined;
    if (shellBridge?.isConnected()) {
      let expectedCorr = "";
      try {
        const created = await shellBridge.createTab({
          url: deferNavigateForHydration ? "about:blank" : url,
          spaceId: String(space.id),
          ...(space.name ? { spaceName: space.name } : {}),
          ...(space.isolation === "shared" ||
          space.isolation === "ephemeral" ||
          space.isolation === "profile"
            ? { isolation: space.isolation }
            : {}),
          ...(space.profileId ? { profileId: space.profileId } : {}),
          activate: true,
          newWindow: Boolean(options.newWindow),
        });
        expectedCorr = created.correlationId;
        const matchesCorrelation = (info: any) =>
          Boolean(
            expectedCorr &&
            info?.targetId &&
            !this.isQuarantinedTargetInfo(info) &&
            extractCorrelationId(info?.url) === expectedCorr,
          );
        const preSeen = this.pendingCorrelatedTargets.get(expectedCorr);
        if (preSeen) this.pendingCorrelatedTargets.delete(expectedCorr);
        let matchedInfo =
          (preSeen && matchesCorrelation(preSeen) ? preSeen : undefined) ??
          [...this.targets.values()].find(matchesCorrelation);
        if (!matchedInfo) {
          let resolveMatch!: (info: any) => void;
          const waitPromise = new Promise<any>((resolve) => {
            resolveMatch = resolve;
          });
          this.correlationWaiters.set(expectedCorr, resolveMatch);
          const pollOnce = async () => {
            const res = await this.chrome.bridge
              .call("Target.getTargets", {})
              .catch(() => undefined);
            for (const info of res?.targetInfos ?? []) {
              if (this.isQuarantinedTargetInfo(info)) continue;
              if (info?.targetId) {
                this.targets.set(info.targetId, info);
                this.targetChrome.set(info.targetId, this.currentChromeId);
              }
              if (matchesCorrelation(info)) return info;
            }
            return undefined;
          };
          const waitUpTo = (ms: number) => {
            let timer: NodeJS.Timeout | undefined;
            return Promise.race([
              waitPromise,
              new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), ms);
                timer.unref?.();
              }),
            ]).finally(() => {
              if (timer) clearTimeout(timer);
            });
          };
          matchedInfo = await waitUpTo(120);
          if (!matchedInfo) matchedInfo = await pollOnce();
          if (!matchedInfo) {
            matchedInfo = await waitUpTo(7880);
            if (!matchedInfo) matchedInfo = await pollOnce();
          }
        }
        if (!matchedInfo?.targetId) {
          throw egoError(
            "EGO_OPERATION_FAILED",
            "Timed out waiting for Cairn Native Shell tab correlation",
          );
        }
        const targetId = String(matchedInfo.targetId);
        const realContextId =
          typeof matchedInfo.browserContextId === "string"
            ? matchedInfo.browserContextId.trim()
            : "";
        if (
          space.isolation === "ephemeral" &&
          realContextId &&
          realContextId !== space.browserContextId &&
          this.spaces.bindBrowserContextId(space.id, realContextId)
        ) {
          space.browserContextId = realContextId;
          this.noteTarget(matchedInfo);
          await this.applySpacePolicy(space).catch(() => {});
        }
        if (space.isolation === "shared" || space.isolation === "ephemeral") {
          this.tabOwner.set(targetId, space.id);
        }
        this.active.set(space.id, targetId);
        this.touchTab(targetId);
        this.tabIdByTargetId.set(targetId, created.tabId);
        this.targetIdByTabId.set(created.tabId, targetId);
        await shellBridge.bindTarget({ tabId: created.tabId, targetId });
        let navSessionId: string | undefined;
        if (pending?.size) {
          navSessionId = await this.installPendingHydrationOnTarget(
            space.id,
            targetId,
          ).catch(() => undefined);
        }
        if (!navSessionId) {
          navSessionId = await this.attachAx(targetId).catch(() => undefined);
        }
        if (navSessionId && url) {
          await this.chrome.bridge
            .call("Page.navigate", { url }, navSessionId)
            .catch(() => {});
        }
        this.persistSoon();
        return { targetId };
      } finally {
        if (expectedCorr) {
          this.correlationWaiters.delete(expectedCorr);
          this.pendingCorrelatedTargets.delete(expectedCorr);
        }
      }
    }

    const result = await this.chrome.bridge.call("Target.createTarget", {
      url: deferNavigateForHydration ? "about:blank" : url,
      ...(space.isolation === "shared"
        ? {}
        : { browserContextId: space.browserContextId }),
      ...(options.newWindow && !this.chrome.headless
        ? { newWindow: true }
        : {}),
    });
    if (space.isolation === "shared")
      this.tabOwner.set(result.targetId, space.id);
    this.active.set(space.id, result.targetId);
    this.touchTab(result.targetId);
    if (pending?.size && result.targetId) {
      const sessionId = await this.installPendingHydrationOnTarget(
        space.id,
        result.targetId,
      ).catch(() => undefined);
      if (deferNavigateForHydration && sessionId) {
        await this.chrome.bridge
          .call("Page.navigate", { url }, sessionId)
          .catch(() => {});
      }
    }
    this.persistSoon();
    return result;
  }

  private async openSharedAppTarget(
    url: string,
  ): Promise<{ targetId: string; info: any } | undefined> {
    if (!this.chrome.profileDir || !this.chrome.binary) return undefined;
    const knownIds = new Set<string>();
    for (const [id, info] of this.targets) {
      if (info?.type === "page") knownIds.add(id);
    }
    const before = await this.chrome.bridge
      .call("Target.getTargets", {})
      .catch(() => undefined);
    for (const info of before?.targetInfos ?? []) {
      if (this.isQuarantinedTargetInfo(info)) continue;
      if (info?.type === "page" && info.targetId) knownIds.add(info.targetId);
    }
    const home = homeUrl();
    const pickNewTarget = (candidates: Iterable<any>) => {
      let fallback: any;
      for (const info of candidates) {
        if (
          info?.type !== "page" ||
          !info.targetId ||
          knownIds.has(info.targetId)
        )
          continue;
        if (info.url === url || isBundledHomeUrl(info.url, home)) return info;
        fallback ??= info;
      }
      return fallback;
    };

    let matched: { targetId: string; info: any } | undefined;
    let resolveWaiter:
      ((target: { targetId: string; info: any }) => void) | undefined;
    const waiterPromise = new Promise<{ targetId: string; info: any }>(
      (resolve) => {
        resolveWaiter = resolve;
      },
    );
    const onTarget = (info: any) => {
      if (
        info?.type !== "page" ||
        !info.targetId ||
        knownIds.has(info.targetId)
      ) {
        return;
      }
      this.targetWaiters.delete(onTarget);
      matched = { targetId: info.targetId, info };
      resolveWaiter?.(matched);
    };
    this.targetWaiters.add(onTarget);

    try {
      const usedSocket = await openChromeAppSocket(
        this.chrome.profileDir,
        this.chrome.binary,
        url,
      );
      if (!usedSocket) {
        console.error(
          `[cairn-host] openSharedAppTarget fallback=openChromeAppWindow url=${sanitizeLogUrl(url)}`,
        );
        try {
          await openChromeAppWindow(
            this.chrome.binary,
            this.chrome.profileDir,
            url,
          );
        } catch (err: any) {
          console.error(
            `[cairn-host] openSharedAppTarget fallback_failed error=${String(err?.message ?? err).slice(0, 160)}`,
          );
          return undefined;
        }
      }
      if (matched) return matched;
      const immediate = pickNewTarget(this.targets.values());
      if (immediate) return { targetId: immediate.targetId, info: immediate };

      const pollTargets = async (): Promise<
        { targetId: string; info: any } | undefined
      > => {
        const res = await this.chrome.bridge
          .call("Target.getTargets", {})
          .catch(() => undefined);
        const list = res?.targetInfos ?? [];
        for (const info of list) {
          if (this.isQuarantinedTargetInfo(info)) continue;
          if (info?.targetId) {
            this.targets.set(info.targetId, info);
            this.targetChrome.set(info.targetId, this.currentChromeId);
          }
        }
        const found = pickNewTarget(
          list.filter((info: any) => !this.isQuarantinedTargetInfo(info)),
        );
        return found ? { targetId: found.targetId, info: found } : undefined;
      };

      if (!usedSocket) {
        const polled = await pollTargets();
        if (polled) return polled;
      }

      const deadline = Date.now() + 2500;
      while (Date.now() <= deadline) {
        const stepMs = Math.min(50, Math.max(1, deadline - Date.now()));
        let timer: NodeJS.Timeout | undefined;
        const fromEvent = await Promise.race([
          waiterPromise,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), stepMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (fromEvent) return fromEvent;
        const polled = await pollTargets();
        if (polled) return polled;
      }
      return undefined;
    } finally {
      this.targetWaiters.delete(onTarget);
    }
  }

  private sendX11HelperCommand(line: string): void {
    if (
      this.chrome.headless ||
      (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    ) {
      return;
    }
    const existing = this.x11Helper;
    if (
      existing &&
      (existing.exitCode !== null ||
        existing.signalCode !== null ||
        !existing.stdin ||
        existing.stdin.destroyed ||
        !existing.stdin.writable)
    ) {
      this.x11Helper = undefined;
    }
    if (!this.x11Helper) {
      const hostDir = dirname(fileURLToPath(import.meta.url));
      const helperBin = join(hostDir, "bin", "cairn-x11-helper");
      const argbPath = join(
        assetsDirectory() ?? join(hostDir, "assets"),
        "cairn-128.argb",
      );
      if (!existsSync(helperBin) || !existsSync(argbPath)) return;
      try {
        const child = spawn(helperBin, ["--argb", argbPath], {
          detached: false,
          stdio: ["pipe", "ignore", "ignore"],
        });
        this.x11Helper = child;
        child.once("exit", (code, signal) => {
          const expected = this.x11Helper !== child;
          if (this.x11Helper === child) this.x11Helper = undefined;
          if (!expected) {
            console.error(
              `[cairn-host] x11-helper exited unexpectedly code=${code ?? "null"} signal=${signal ?? "none"}`,
            );
          }
        });
        child.once("error", (err) => {
          const expected = this.x11Helper !== child;
          if (this.x11Helper === child) this.x11Helper = undefined;
          if (!expected) {
            console.error(
              `[cairn-host] x11-helper error=${String(err?.message ?? err).slice(0, 160)}`,
            );
          }
        });
        child.stdin?.on("error", () => {
          if (this.x11Helper === child) this.x11Helper = undefined;
        });
      } catch (err: any) {
        console.error(
          `[cairn-host] x11-helper spawn_failed error=${String(err?.message ?? err).slice(0, 160)}`,
        );
        return;
      }
    }
    try {
      this.x11Helper?.stdin?.write(line);
    } catch {}
  }

  closeX11Helper(): void {
    const child = this.x11Helper;
    this.x11Helper = undefined;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {}
  }

  private async openWindow(rawPayload: unknown): Promise<{
    url: string;
    headless: boolean;
    targetId: string;
    mode: "focus" | "app" | "browser";
    focused?: boolean;
  }> {
    const startedMs = Date.now();
    const payload =
      rawPayload && typeof rawPayload === "object"
        ? (rawPayload as Record<string, any>)
        : {};

    let appliedTheme: ThemeApplyResult | undefined;
    if (isThemeMode(payload.themeRequested)) {
      appliedTheme = await this.applyTheme(payload.themeRequested);
    }
    const nativeShellBridge =
      this.chrome.shellMode === "native"
        ? await this.getShellBridge()
        : undefined;
    let cachedShellState:
      Awaited<ReturnType<ShellControlBridge["getState"]>> | undefined;
    const getNativeShellState = async () => {
      if (cachedShellState !== undefined) return cachedShellState;
      if (!nativeShellBridge?.isConnected()) return undefined;
      cachedShellState = await nativeShellBridge
        .getState?.()
        .catch(() => undefined);
      return cachedShellState;
    };
    let resolvedTheme: ResolvedTheme;
    if (isResolvedTheme(payload.theme)) {
      resolvedTheme = payload.theme;
    } else if (isResolvedTheme(appliedTheme?.resolved)) {
      resolvedTheme = appliedTheme.resolved;
    } else if (this.appliedTheme) {
      resolvedTheme = this.appliedTheme;
    } else {
      const pref = preferredThemeMode(process.env);
      if (pref !== "system") {
        resolvedTheme = resolveTheme(pref, process.env);
      } else if (this.chrome.shellMode === "native") {
        const state = await getNativeShellState();
        resolvedTheme = isResolvedTheme(state?.resolvedTheme)
          ? state.resolvedTheme
          : resolveTheme(pref, process.env);
      } else {
        resolvedTheme = resolveTheme(pref, process.env);
      }
      this.appliedTheme = resolvedTheme;
    }

    if (payload.url !== undefined && typeof payload.url !== "string") {
      invalid("Window URL must be a string");
    }
    const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
    const normalizedUrl = rawUrl ? normalizeWindowUrl(rawUrl) : undefined;

    const allSpaces = this.spaces.snapshot();
    let space = allSpaces.find(
      (item) =>
        item.name === "Cairn" &&
        item.ownership === "agent" &&
        item.isolation === "shared",
    );
    const legacy = !space
      ? allSpaces.find(
          (item) =>
            item.name === "Cairn" &&
            item.ownership === "agent" &&
            item.isolation !== "shared",
        )
      : undefined;
    const spaceExisted = Boolean(space);
    if (!space) {
      const sharedAllowed =
        this.chrome.ownedProcess !== false &&
        process.env.EGO_ISOLATION_SHARED !== "0" &&
        this.policy.tier !== "strict";
      if (sharedAllowed) {
        space = await this.spaces.createTaskSpace("Cairn", undefined, {
          isolation: "shared",
          deferInitialTab: true,
        });
        try {
          await this.applySpacePolicy(space);
        } catch (error) {
          await this.spaces.closeTaskSpace(space.id).catch(() => {});
          throw error;
        }
        if (legacy) {
          const home = homeUrl();
          const legacyTabs = (
            await this.targetsFor(legacy.id).catch(() => [])
          ).filter((t: any) => t.type === "page");
          if (legacyTabs.every((t: any) => isHomeOrBlankUrl(t.url, home))) {
            await this.closeSpace(legacy.id).catch(() => {});
          }
        }
      } else if (legacy) {
        space = legacy;
      } else {
        space = await this.spaces.createTaskSpace("Cairn", undefined, {
          isolation: "ephemeral",
        });
        try {
          await this.applySpacePolicy(space);
        } catch (error) {
          await this.spaces.closeTaskSpace(space.id).catch(() => {});
          throw error;
        }
      }
    }

    const mode = resolveOpenModeValue(payload.mode, process.env);
    const homeDisabled =
      Boolean(payload.homeDisabled) ||
      process.env.CAIRN_HOME === "0" ||
      process.env.EGO_HOME === "0";
    const bundledHome = homeDisabled ? undefined : homeUrl();
    const useAppShell =
      this.chrome.shellMode !== "native" &&
      !this.chrome.headless &&
      mode === "app";

    let target: string;
    if (normalizedUrl) {
      target = normalizedUrl;
    } else if (bundledHome) {
      const params = new URLSearchParams();
      params.set("theme", resolvedTheme);
      const chromeVer = this.chromeVersion?.version?.trim();
      params.set(
        "chrome",
        chromeVer && chromeVer !== "unknown" ? chromeVer : "Chrome/CDP",
      );
      params.set("sessions", String(this.spaces.snapshot().length));
      params.set("uptime", formatUptime(Date.now() - this.startedAt));
      if (useAppShell) params.set("shell", "app");
      target = `${bundledHome}?${params.toString()}`;
    } else {
      target = "about:blank";
    }

    const livePages = (await this.targetsFor(space.id)).filter(
      (t: any) => t.type === "page",
    );
    const attachablePages = livePages.filter(
      (t: any) => t.attached !== false && this.targets.has(t.targetId),
    );
    const homeBase = bundledHome ?? homeUrl();
    const isAppShellPage = (t: any) =>
      isBundledHomeUrl(t.url, homeBase) && String(t.url).includes("shell=app");
    const sid = sanitizeStartupId(payload.startupId);
    const iconDisabled =
      Boolean(payload.iconDisabled) || process.env.CAIRN_WINDOW_ICON === "0";

    if (!normalizedUrl && !payload.newWindow && attachablePages.length > 0) {
      const browserPages = attachablePages.filter(
        (t: any) => !isAppShellPage(t),
      );
      const focusPool =
        mode === "browser"
          ? browserPages
          : mode === "app"
            ? attachablePages.filter((t: any) => isAppShellPage(t))
            : browserPages.length > 0
              ? browserPages
              : attachablePages;
      if (focusPool.length > 0) {
        const activeId = this.active.get(space.id);
        const activePage =
          (activeId
            ? focusPool.find((t: any) => t.targetId === activeId)
            : undefined) ?? focusPool[0];
        const targetId = activePage.targetId as string;
        let focusTarget = target;
        if (
          focusTarget !== "about:blank" &&
          isAppShellPage(activePage) &&
          !useAppShell
        ) {
          const focusUrl = new URL(focusTarget);
          focusUrl.searchParams.set("shell", "app");
          focusTarget = focusUrl.toString();
        }
        const sessionId = await this.attachAx(targetId);
        if (
          (activePage.url === "about:blank" || !activePage.url) &&
          focusTarget !== "about:blank"
        ) {
          await this.chrome.bridge.call(
            "Page.navigate",
            { url: focusTarget },
            sessionId,
          );
        } else if (isBundledHomeUrl(activePage.url, homeBase)) {
          const quoted = JSON.stringify(focusTarget);
          await this.chrome.bridge
            .call(
              "Runtime.evaluate",
              {
                expression: `history.replaceState(null, "", ${quoted}); window.dispatchEvent(new CustomEvent("cairn-refresh-telemetry", { detail: { url: ${quoted} } }));`,
              },
              sessionId,
            )
            .catch(() => {});
        }
        const shellBridge =
          this.chrome.shellMode === "native"
            ? await this.getShellBridge()
            : undefined;
        if (shellBridge?.isConnected()) {
          await this.activateAndFocusShellWindow(
            shellBridge,
            targetId,
            this.tabIdByTargetId.get(targetId),
            sid,
          );
        } else {
          this.sendX11HelperCommand(`ACTIVATE ${sid}\n`);
          await this.chrome.bridge
            .call("Page.bringToFront", {}, sessionId)
            .catch(() => {});
        }
        this.active.set(space.id, targetId);
        this.touchTab(targetId);
        this.persistSoon();
        console.error(
          `[cairn-host] openWindow resolution=focus mode=focus elapsedMs=${Date.now() - startedMs} url=${sanitizeLogUrl(focusTarget)}`,
        );
        return {
          url: focusTarget,
          headless: this.chrome.headless,
          targetId,
          mode: "focus",
          focused: true,
        };
      }
    }

    await this.enforceQuota(space.id, "tabs");
    if (
      this.chrome.shellMode === "native" &&
      space.isolation === "shared" &&
      attachablePages.length === 0
    ) {
      const shellBridge = nativeShellBridge;
      const shellState = await getNativeShellState();
      if (shellBridge?.isConnected() && shellState?.tabs?.length === 1) {
        const bootTab = shellState.tabs[0];
        const matchesBootUrl = (candidate: unknown): boolean => {
          if (typeof candidate !== "string" || !candidate) return false;
          if (!normalizedUrl) {
            return bundledHome
              ? isBundledHomeUrl(candidate, homeBase)
              : candidate === "about:blank";
          }
          if (candidate === normalizedUrl) return true;
          try {
            return new URL(candidate).href === new URL(normalizedUrl).href;
          } catch {
            return false;
          }
        };
        if (
          bootTab?.tabId &&
          !this.targetIdByTabId.has(bootTab.tabId) &&
          matchesBootUrl(bootTab.url)
        ) {
          const findCandidate = () => {
            const unowned = [...this.targets.values()].filter(
              (info: any) =>
                info?.type === "page" &&
                info?.targetId &&
                !this.isQuarantinedTargetInfo(info) &&
                !this.tabOwner.has(info.targetId),
            );
            return (
              (bootTab.targetId
                ? unowned.find(
                    (info: any) => info.targetId === bootTab.targetId,
                  )
                : undefined) ??
              unowned.find((info: any) => matchesBootUrl(info.url)) ??
              (unowned.length === 1 ? unowned[0] : undefined)
            );
          };
          let matchedInfo = findCandidate();
          if (!matchedInfo) {
            const refreshed = await this.chrome.bridge
              .call("Target.getTargets", {})
              .catch(() => undefined);
            for (const info of refreshed?.targetInfos ?? []) {
              if (this.isQuarantinedTargetInfo(info)) continue;
              if (info?.targetId) {
                this.targets.set(info.targetId, info);
                this.targetChrome.set(info.targetId, this.currentChromeId);
              }
            }
            matchedInfo = findCandidate();
          }
          if (matchedInfo?.targetId) {
            const targetId = String(matchedInfo.targetId);
            this.tabOwner.set(targetId, space.id);
            this.active.set(space.id, targetId);
            this.touchTab(targetId);
            this.noteTarget(matchedInfo);
            this.tabIdByTargetId.set(targetId, bootTab.tabId);
            this.targetIdByTabId.set(bootTab.tabId, targetId);
            await shellBridge.bindTarget({ tabId: bootTab.tabId, targetId });
            const sessionId = await this.attachAx(targetId).catch(
              () => undefined,
            );
            if (!normalizedUrl && bundledHome && sessionId) {
              const quoted = JSON.stringify(target);
              await this.chrome.bridge
                .call(
                  "Runtime.evaluate",
                  {
                    expression: `history.replaceState(null, "", ${quoted}); window.dispatchEvent(new CustomEvent("cairn-refresh-telemetry", { detail: { url: ${quoted} } }));`,
                  },
                  sessionId,
                )
                .catch(() => {});
            }
            await this.activateAndFocusShellWindow(
              shellBridge,
              targetId,
              bootTab.tabId,
              sid,
            );
            this.persistSoon();
            console.error(
              `[cairn-host] openWindow resolution=adopt mode=browser elapsedMs=${Date.now() - startedMs} url=${sanitizeLogUrl(target)}`,
            );
            return {
              url: target,
              headless: this.chrome.headless,
              targetId,
              mode: "browser",
            };
          }
        }
      }
    }
    if (useAppShell && space.isolation === "shared" && this.chrome.profileDir) {
      const appTarget = await this.openSharedAppTarget(target);
      if (appTarget) {
        this.tabOwner.set(appTarget.targetId, space.id);
        this.active.set(space.id, appTarget.targetId);
        this.touchTab(appTarget.targetId);
        this.noteTarget(appTarget.info);
        void this.attachAx(appTarget.targetId).catch(() => {});
        this.persistSoon();
        if (!iconDisabled) {
          this.sendX11HelperCommand(`APPLY ${sid}\n`);
        }
        const resolution =
          !normalizedUrl && !payload.newWindow && spaceExisted
            ? "reopen"
            : "new";
        console.error(
          `[cairn-host] openWindow resolution=${resolution} mode=app elapsedMs=${Date.now() - startedMs} url=${sanitizeLogUrl(target)}`,
        );
        return {
          url: target,
          headless: this.chrome.headless,
          targetId: appTarget.targetId,
          mode: "app",
        };
      }
    }

    const needNewWindow =
      !this.chrome.headless &&
      (Boolean(payload.newWindow) ||
        (this.chrome.shellMode !== "native" &&
          (!attachablePages.length || attachablePages.every(isAppShellPage))));
    const result = await this.createBrowserTabTarget(space, target, {
      newWindow: needNewWindow,
    });
    if (!iconDisabled && this.chrome.shellMode !== "native") {
      this.sendX11HelperCommand(`APPLY ${sid}\n`);
    }
    const resolution =
      !normalizedUrl && !payload.newWindow && spaceExisted ? "reopen" : "new";
    console.error(
      `[cairn-host] openWindow resolution=${resolution} mode=browser elapsedMs=${Date.now() - startedMs} url=${sanitizeLogUrl(target)}`,
    );
    return {
      url: target,
      headless: this.chrome.headless,
      targetId: result.targetId,
      mode: "browser",
    };
  }

  private async recreateSpaces(spaces: PersistedSpace[]): Promise<{
    mapping: Record<string, string>;
  }> {
    const mapping: Record<string, string> = {};
    const restored: any[] = [];
    const queue = spaces.slice(0, 8);
    const worker = async () => {
      for (;;) {
        const saved = queue.shift();
        if (!saved) return;
        try {
          const profileInstance =
            saved.isolation === "profile" &&
            this.profileIsolation &&
            saved.profileId &&
            saved.profileId !== "Default"
              ? await this.ensureProfileInstance(
                  saved.profileId,
                  saved.profileName || saved.profileId,
                )
              : undefined;
          const useShellPartitions = this.usesShellPartitions();
          const shellBridge = useShellPartitions
            ? await this.getShellBridge()
            : undefined;
          const shellPartitionBacked =
            useShellPartitions &&
            saved.isolation !== "shared" &&
            saved.isolation !== "profile";
          const browserContextId =
            saved.isolation === "shared" || saved.isolation === "profile"
              ? ""
              : shellPartitionBacked
                ? `cairn-shell-ephemeral-${saved.id}`
                : (
                    await this.chrome.bridge.call(
                      "Target.createBrowserContext",
                      {
                        disposeOnDetach: false,
                      },
                    )
                  ).browserContextId;
          const space = {
            id: saved.id,
            taskId: saved.name,
            name: saved.name,
            ownership: saved.ownership,
            createdBy: saved.createdBy,
            browserContextId,
            profileId: saved.profileId || "Default",
            profileName: saved.profileName || "Isolated Linux sessions",
            createdAt: Number.isFinite(saved.createdAt)
              ? saved.createdAt
              : Date.now(),
            isolation: saved.isolation ?? "ephemeral",
            instanceId: saved.instanceId || randomUUID(),
            ...(shellPartitionBacked ? { shellPartitionBacked: true } : {}),
            ...(saved.bundleId ? { bundleId: saved.bundleId } : {}),
            ...(saved.chromeId ? { chromeId: saved.chromeId } : {}),
            ...(saved.persistAuth ? { persistAuth: saved.persistAuth } : {}),
            quota: saved.quota ?? {
              tabs: 8,
              memoryBytes: 1024 * 1024 * 1024,
              downloadBytes: 500 * 1024 * 1024,
              taskMs: 30 * 60_000,
              idleMs: 10 * 60_000,
            },
            lockIds: [...(saved.lockIds ?? [])],
          };
          if (profileInstance)
            await this.chromeContext.run(
              { chrome: profileInstance.chrome, chromeId: saved.profileId! },
              () => this.applySpacePolicy(space).catch(() => {}),
            );
          else await this.applySpacePolicy(space).catch(() => {});
          const tabs = new Map<
            string,
            { ordinal: number; url: string; title: string }
          >();
          const failedOrdinals: number[] = [];
          let activeTarget: string | undefined;
          for (const tab of [...saved.tabs]
            .sort((a, b) => a.ordinal - b.ordinal)
            .slice(0, 20)) {
            try {
              const tabUrl = tab.url || "about:blank";
              const restoreAsAppShell =
                !this.chrome.headless &&
                Boolean(this.chrome.profileDir) &&
                saved.isolation === "shared" &&
                isBundledHomeUrl(tabUrl, homeUrl()) &&
                (() => {
                  try {
                    return new URL(tabUrl).searchParams.get("shell") === "app";
                  } catch {
                    return false;
                  }
                })();
              const appTarget = restoreAsAppShell
                ? await this.openSharedAppTarget(tabUrl)
                : undefined;
              const createTarget = () =>
                this.chrome.bridge.call(
                  "Target.createTarget",
                  {
                    url: tabUrl,
                    ...(browserContextId ? { browserContextId } : {}),
                  },
                  undefined,
                  10_000,
                );
              const created = appTarget
                ? { targetId: appTarget.targetId }
                : shellBridge?.isConnected()
                  ? await this.createBrowserTabTarget(space, tabUrl)
                  : profileInstance
                    ? await this.chromeContext.run(
                        {
                          chrome: profileInstance.chrome,
                          chromeId: saved.profileId!,
                        },
                        createTarget,
                      )
                    : await createTarget();
              if (created?.targetId) {
                const restoredCtx = this.targets.get(
                  created.targetId,
                )?.browserContextId;
                if (
                  space.isolation === "ephemeral" &&
                  typeof restoredCtx === "string" &&
                  restoredCtx.trim()
                ) {
                  space.browserContextId = restoredCtx.trim();
                }
                mapping[tab.targetId] = created.targetId;
                if (profileInstance)
                  this.targetChrome.set(created.targetId, saved.profileId!);
                if (saved.isolation === "shared")
                  this.tabOwner.set(created.targetId, saved.id);
                if (appTarget)
                  void this.attachAx(created.targetId).catch(() => {});
                tabs.set(created.targetId, {
                  ordinal: tab.ordinal,
                  url: tabUrl,
                  title: tab.title || "",
                });
                this.touchTab(created.targetId);
                if (tab.ordinal === saved.activeOrdinal)
                  activeTarget = created.targetId;
              }
            } catch {
              failedOrdinals.push(tab.ordinal);
            }
          }
          const skipEmptySharedCairnTab =
            saved.isolation === "shared" &&
            saved.name === "Cairn" &&
            saved.tabs.length === 0;
          if (!tabs.size && !skipEmptySharedCairnTab) {
            try {
              const createTarget = () =>
                this.chrome.bridge.call(
                  "Target.createTarget",
                  {
                    url: "about:blank",
                    ...(browserContextId ? { browserContextId } : {}),
                  },
                  undefined,
                  10_000,
                );
              const created = shellBridge?.isConnected()
                ? await this.createBrowserTabTarget(space, "about:blank")
                : profileInstance
                  ? await this.chromeContext.run(
                      {
                        chrome: profileInstance.chrome,
                        chromeId: saved.profileId!,
                      },
                      createTarget,
                    )
                  : await createTarget();
              if (created?.targetId) {
                const restoredCtx = this.targets.get(
                  created.targetId,
                )?.browserContextId;
                if (
                  space.isolation === "ephemeral" &&
                  typeof restoredCtx === "string" &&
                  restoredCtx.trim()
                ) {
                  space.browserContextId = restoredCtx.trim();
                }
                tabs.set(created.targetId, {
                  ordinal: 1,
                  url: "about:blank",
                  title: "",
                });
                this.touchTab(created.targetId);
                activeTarget = created.targetId;
              }
            } catch {
              failedOrdinals.push(1);
            }
          }
          if (!activeTarget && tabs.size)
            activeTarget = tabs.keys().next().value as string;
          if (activeTarget) {
            this.active.set(saved.id, activeTarget);
            const activate = () =>
              this.chrome.bridge
                .call("Target.activateTarget", { targetId: activeTarget })
                .catch(() => {});
            if (profileInstance)
              await this.chromeContext.run(
                { chrome: profileInstance.chrome, chromeId: saved.profileId! },
                activate,
              );
            else await activate();
          }
          this.spaceTabs.set(saved.id, tabs);
          if (failedOrdinals.length)
            this.degradedSpaces.set(saved.id, {
              reason: tabs.size ? "tabs_failed" : "space_failed",
              failedOrdinals,
            });
          this.epochs.set(saved.id, (saved.epoch || 0) + 1);
          if (saved.bundleId) {
            try {
              await this.injectCookieBundle(space, saved.bundleId);
            } catch {
              failedOrdinals.push(0);
            }
          }
          if (saved.persistAuth) {
            await this.restoreSpaceAuth(space, activeTarget).catch(() => {});
          }
          restored.push({
            ...space,
            degraded:
              failedOrdinals.length && tabs.size
                ? {
                    reason: "tabs_failed",
                    failedOrdinals,
                  }
                : failedOrdinals.length
                  ? { reason: "space_failed", failedOrdinals }
                  : undefined,
          });
        } catch {
          restored.push({
            id: saved.id,
            taskId: saved.name,
            name: saved.name,
            ownership: saved.ownership,
            createdBy: saved.createdBy,
            browserContextId: "",
            profileId: saved.profileId || "Default",
            profileName: saved.profileName || "Isolated Linux sessions",
            createdAt: saved.createdAt || Date.now(),
            degraded: { reason: "context_failed", failedOrdinals: [] },
          });
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    this.spaces.restore(
      restored.map(({ degraded: _degraded, ...space }) => space),
      this.spaces.currentNextId(),
    );
    this.remapDiffBaselines(mapping);
    return { mapping };
  }

  private remapDiffBaselines(mapping: Record<string, string>): void {
    const entries = Object.entries(mapping);
    if (!entries.length || !this.diffBaselines.size) return;
    let changed = false;
    for (const [oldTargetId, newTargetId] of entries) {
      if (!oldTargetId || !newTargetId || oldTargetId === newTargetId) continue;
      const oldPrefix = `${oldTargetId}\u0000`;
      const newPrefix = `${newTargetId}\u0000`;
      for (const key of [...this.diffBaselines.keys()]) {
        if (!key.startsWith(oldPrefix)) continue;
        const nextKey = `${newPrefix}${key.slice(oldPrefix.length)}`;
        const baseline = this.diffBaselines.get(key);
        const meta = this.diffBaselineMeta.get(key);
        const seq = this.diffSeq.get(key);
        this.diffBaselines.delete(key);
        this.diffBaselineMeta.delete(key);
        this.diffSeq.delete(key);
        if (baseline && !this.diffBaselines.has(nextKey)) {
          this.diffBaselines.set(nextKey, baseline);
          if (meta) this.diffBaselineMeta.set(nextKey, meta);
          if (seq !== undefined) this.diffSeq.set(nextKey, seq);
        }
        changed = true;
      }
    }
    if (changed) this.persistDiffBaselinesSoon();
  }

  /** Close one task space without touching other spaces sharing the context. */
  private async closeSpace(spaceId: number): Promise<string> {
    const space = this.spaces.require(spaceId, false);
    const pendingHandoff = this.activeHandoffs.get(spaceId);
    if (pendingHandoff && !pendingHandoff.consumed) {
      pendingHandoff.consumed = true;
      this.activeHandoffs.delete(spaceId);
      await this.resolveHandoff(pendingHandoff, "cancel");
    }
    this.lastHandoffOutcome.delete(spaceId);
    this.handoffVisitedOrigins.delete(spaceId);
    this.pendingStorageHydration.delete(spaceId);
    this.hydrationScripts.delete(spaceId);
    await this.cleanupHydrationSessionsForSpace(spaceId);
    for (const targetId of this.spaceTabs.get(spaceId)?.keys() ?? []) {
      this.deleteDiffBaselinesForTarget(targetId);
      const tabId = this.tabIdByTargetId.get(targetId);
      if (tabId) {
        this.tabIdByTargetId.delete(targetId);
        this.targetIdByTabId.delete(tabId);
      }
    }
    if (
      spaceId === BORROWED_USER_SPACE_ID &&
      this.defaultChrome.ownedProcess === false
    ) {
      for (const [targetId, ownerId] of this.tabOwner) {
        if (ownerId === spaceId) this.tabOwner.delete(targetId);
      }
      this.spaceTabs.delete(spaceId);
      this.active.delete(spaceId);
      this.epochs.delete(spaceId);
      this.spaces.setOwnership(spaceId, "user");
      return `${spaceId} borrowed user space released.`;
    }
    for (const [targetId, ownerId] of this.tabOwner) {
      if (ownerId === spaceId) this.tabOwner.delete(targetId);
    }
    if (space?.isolation === "shared" || space?.isolation === "profile") {
      for (const target of await this.targetsFor(spaceId, false).catch(
        () => [],
      )) {
        this.tabOwner.delete(target.targetId);
        this.targetChrome.delete(target.targetId);
        this.deleteDiffBaselinesForTarget(target.targetId);
        await this.chrome.bridge
          .call("Target.closeTarget", { targetId: target.targetId })
          .catch(() => {});
      }
    }
    this.spaceTabs.delete(spaceId);
    this.active.delete(spaceId);
    this.epochs.delete(spaceId);
    const shellBridge =
      this.chrome.shellMode === "native"
        ? await this.getShellBridge()
        : this.shellBridge;
    if (shellBridge?.isConnected()) {
      if (space.isolation === "ephemeral" || space.shellPartitionBacked) {
        await shellBridge
          .closeSpace({ spaceId: String(spaceId) })
          .catch(() => {});
      } else {
        void shellBridge
          .closeSpace({ spaceId: String(spaceId) })
          .catch(() => {});
      }
    }
    return this.spaces.closeTaskSpace(spaceId);
  }

  /** Restart Chrome in place and recreate every space without dropping clients. */
  async restartChrome(next: ChromeInstance, reason: string): Promise<void> {
    if (this.defaultChrome.ownedProcess === false)
      throw egoError("EGO_POLICY_DENIED", "Cannot restart borrowed Dock Cairn");
    const saved = this.stateSnapshot();
    this.lastRestartAt = Date.now();
    await this.performRestart(next, saved, reason);
  }

  private clearCrashState(): void {
    this.targets.clear();
    this.quarantinedTargets.clear();
    this.tabIdByTargetId.clear();
    this.targetIdByTabId.clear();
    this.active.clear();
    this.axSessions.clear();
    this.axAttaching.clear();
    this.axTargets.clear();
    this.diffBaselines.clear();
    this.diffBaselineMeta.clear();
    this.diffSeq.clear();
    this.persistDiffBaselinesSoon();
    this.spaEpoch.clear();
    this.pageEnabled.clear();
    this.overridden.clear();
    this.downloads.clear();
    this.downloadInfo.clear();
    this.permissionOrigins.clear();
    this.permissionsUnenforced = false;
    this.identity = undefined;
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.spaceTabs.clear();
    this.tabLastUsed.clear();
    this.degradedSpaces.clear();
    this.crashedTargets.clear();
    for (const space of this.spaces.snapshot())
      this.epochs.set(space.id, (this.epochs.get(space.id) ?? 0) + 1);
    for (const client of this.clients) {
      client.sessions.clear();
      client.discovery.clear();
    }
  }

  private async performRestart(
    next: ChromeInstance,
    saved: PersistedState,
    reason: string,
  ): Promise<void> {
    const previous = this.chrome;
    this.userClosed = false;
    this.closeShellBridge();
    this.clearCrashState();
    await previous.close().catch(() => {});
    this.chrome = next;
    if (next.shellMode === "native" && next.shellSockPath) {
      void this.connectShellBridge(next.shellSockPath);
    }
    this.spaces.setCdp(next.bridge.call);
    this.chrome.bridge.onEvent = (event) => this.onEvent(event);
    this.identity = undefined;
    await this.chrome.bridge.call("Target.setDiscoverTargets", {
      discover: true,
    });
    const result = await this.recreateSpaces(saved.spaces);
    this.recoveredFrom = result.mapping;
    this.generation = saved.generation + 1;
    await this.supervisorAudit("restart");
    this.notifyHostRestarted();
    this.persistSoon();
    void this.store?.flush().catch(() => {});
    void reason;
  }

  private notifyHostRestarted(): void {
    for (const space of this.spaces.snapshot()) {
      const event = {
        method: "Ego.hostRestarted",
        params: {
          features: [
            "isolation",
            "quota",
            "locks",
            ...(this.profileIsolation ? ["profiles"] : []),
          ],
          profileInstances: this.instanceList(),
          generation: this.generation,
          hostInstanceId: this.instanceId,
          recoveredFrom: this.recoveredFrom,
          spaceId: space.id,
        },
      };
      for (const client of this.clients)
        this.send(client, { event, spaceId: space.id });
    }
  }

  recoveryErrorCode(error: any): string | undefined {
    if (!this.lastRestartAt) return undefined;
    if (Date.now() - this.lastRestartAt > 60_000) return undefined;
    const message = String(error?.message ?? "");
    if (
      /Chrome exited|pipe|closed|Invalid CDP|disconnected|Session with given id not found/i.test(
        message,
      )
    )
      return "EGO_BROWSER_RESTARTED";
    return undefined;
  }

  private async waitForRecovery(timeoutMs = 20_000): Promise<void> {
    if (!this.recovering) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.recovering,
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => {
            const error: any = new Error(
              "Chrome is still recovering; retry shortly",
            );
            error.error_code = "EGO_BROWSER_RECOVERING";
            error.retryAfterMs = 1000;
            reject(error);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /**
   * Attach the host's own AX session to a page and keep it for the page's
   * lifetime. It is not a client session: its events are never forwarded and
   * snapshots reuse it, so the first snapshot does not pay attach costs.
   */
  /** Browser UA and version, or null when the bridge cannot answer. */
  private browserIdentity() {
    if (this.identity) return this.identity;
    if (this.chrome.versionInfo) {
      const value = this.chrome.versionInfo;
      const product = String(value?.product ?? "");
      return (this.identity = Promise.resolve({
        ua: String(value?.userAgent ?? ""),
        version: product.includes("/") ? product.split("/")[1] : "",
      }));
    }
    return (this.identity = this.chrome.bridge
      .call("Browser.getVersion")
      .then((value: any) => {
        const product = String(value?.product ?? "");
        return {
          ua: String(value?.userAgent ?? ""),
          version: product.includes("/") ? product.split("/")[1] : "",
        };
      })
      .catch(() => null));
  }
  /**
   * Per-page emulation overrides: a headless UA without "HeadlessChrome",
   * plus opt-in timezone and locale. Runs on the host's own AX session; the
   * override belongs to the page, so client sessions inherit it.
   */
  private async applyOverrides(sessionId: string, targetId: string) {
    if (this.overridden.has(targetId)) return;
    const env = process.env;
    const identity = await this.browserIdentity();
    if (
      identity?.ua.includes("HeadlessChrome/") &&
      env.EGO_BROWSER_UA_OVERRIDE !== "0"
    ) {
      const version = identity.version;
      const major = version.split(".")[0] || "0";
      const language =
        env.EGO_BROWSER_LANG?.trim() ||
        env.EGO_BROWSER_LOCALE?.trim() ||
        "en-US";
      const brands = [
        { brand: "Chromium", version: major },
        { brand: "Google Chrome", version: major },
        { brand: "Not;A=Brand", version: "99" },
      ];
      await this.chrome.bridge
        .call(
          "Emulation.setUserAgentOverride",
          {
            userAgent: identity.ua.replace(/HeadlessChrome\//g, "Chrome/"),
            acceptLanguage: language,
            platform: "Linux x86_64",
            userAgentMetadata: {
              brands,
              fullVersionList: brands.map((item) =>
                item.version === "99"
                  ? { brand: item.brand, version: "99.0.0.0" }
                  : { brand: item.brand, version },
              ),
              fullVersion: version,
              platform: "Linux",
              platformVersion: "",
              architecture: "x86",
              model: "",
              mobile: false,
              bitness: "64",
              wow64: false,
            },
          },
          sessionId,
        )
        .catch(() => {});
    }
    const timezone = env.EGO_BROWSER_TIMEZONE?.trim();
    if (timezone)
      await this.chrome.bridge
        .call(
          "Emulation.setTimezoneOverride",
          { timezoneId: timezone },
          sessionId,
        )
        .catch(() => {});
    const locale = env.EGO_BROWSER_LOCALE?.trim();
    if (locale)
      await this.chrome.bridge
        .call("Emulation.setLocaleOverride", { locale }, sessionId)
        .catch(() => {});
    this.overridden.add(targetId);
  }
  /**
   * Collect every iframe subtree below a Page for snapshot recursion. The
   * Page's frame tree supplies same-process frames; OOPIF targets get one
   * ephemeral session each and their frame trees are spliced into the merged
   * tree, so frames of both kinds nest in one depth-first plan. Each frame's
   * owner node is resolved in the session that owns its parent document.
   * Attached OOPIF sessions are detached by the returned cleanup;
   * same-process frames reuse the Page session and need no extra attach.
   */
  private async collectSnapshotFrames(
    pageTargetId: string,
    pageSessionId: string,
    check: () => void,
  ): Promise<{ frames: SnapshotFrame[]; detach: () => Promise<void> }> {
    const sessions: string[] = [];
    const detach = async () => {
      for (const sessionId of sessions)
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
      sessions.length = 0;
    };
    const oopifEnabled = process.env.EGO_OOPIF_SNAPSHOT !== "0";
    const sameProcessEnabled = process.env.EGO_SAME_PROCESS_IFRAME !== "0";
    if (!oopifEnabled && !sameProcessEnabled) return { frames: [], detach };
    const call = (method: string, params: any = {}, sessionId?: string) => {
      check();
      return this.chrome.bridge.call(method, params, sessionId);
    };
    try {
      const [{ frameTree }, targetsResult] = await Promise.all([
        call("Page.getFrameTree", {}, pageSessionId),
        oopifEnabled
          ? this.chrome.bridge.call("Target.getTargets")
          : Promise.resolve({ targetInfos: [] }),
      ]);
      const pageRootFrameId = frameTree?.frame?.id;
      if (typeof pageRootFrameId !== "string") return { frames: [], detach };
      const frameSession = new Map<string, string>();
      const nodes = new Map<string, any>();
      let malformedTree = false;
      const visit = (
        node: any,
        sessionId: string,
        publish?: (id: string) => void,
      ) => {
        const frameId = node?.frame?.id;
        if (typeof frameId !== "string") {
          malformedTree = true;
          return;
        }
        if (frameSession.has(frameId)) nodes.delete(frameId);
        else nodes.set(frameId, node);
        frameSession.set(frameId, sessionId);
        publish?.(frameId);
        for (const child of node.childFrames ?? [])
          visit(child, sessionId, publish);
      };
      visit(frameTree, pageSessionId);
      // Repeated IDs use the first DFS node but the last document session.
      const findNode = (node: any, frameId: string): any => {
        if (node?.frame?.id === frameId) return node;
        for (const child of node.childFrames ?? []) {
          const found = findNode(child, frameId);
          if (found) return found;
        }
        return undefined;
      };

      type FrameRecord = {
        targetId: string;
        sessionId: string;
        frameId: string;
        parentFrameId: string;
        tree: any;
      };
      const records: FrameRecord[] = [];
      const knownParents = new Set<string>(frameSession.keys());
      const byTargetId = new Map<string, string>();
      if (oopifEnabled) {
        const { targetInfos = [] } = targetsResult;
        const pageInfo = this.targets.get(pageTargetId);
        const context = pageInfo?.browserContextId;
        const chromeId =
          this.targetChrome.get(pageTargetId) ?? this.currentChromeId;
        const candidates = new Map<
          string,
          { info: any; parentFrameId: string }
        >();
        for (const info of targetInfos) {
          if (this.isQuarantinedTargetInfo(info)) continue;
          if (info?.type !== "iframe") continue;
          if (
            context !== undefined &&
            info.browserContextId !== undefined &&
            info.browserContextId !== context
          )
            continue;
          if ((this.targetChrome.get(info.targetId) ?? chromeId) !== chromeId)
            continue;
          const parentFrameId = info.parentFrameId ?? info.parentId;
          if (typeof parentFrameId !== "string") continue;
          candidates.set(info.targetId, { info, parentFrameId });
        }

        const attach = async (info: any): Promise<FrameRecord | undefined> => {
          let sessionId: string;
          try {
            ({ sessionId } = await this.chrome.bridge.call(
              "Target.attachToTarget",
              { targetId: info.targetId, flatten: true },
            ));
          } catch {
            return undefined;
          }
          sessions.push(sessionId);
          try {
            const child = await call("Page.getFrameTree", {}, sessionId);
            const frameId = child?.frameTree?.frame?.id;
            if (typeof frameId !== "string") return undefined;
            return {
              targetId: info.targetId,
              sessionId,
              frameId,
              parentFrameId: info.parentFrameId ?? info.parentId,
              tree: child.frameTree,
            };
          } catch {
            return undefined;
          }
        };
        const ordered = Array.from(candidates.values());
        const pending = new Map<string, number[]>();
        const ready: number[] = [];
        const n = ordered.length;
        let ordinal = 0,
          sweep = 0;

        // The old scan resumed at the next ordinal. Earlier siblings must wait
        // a sweep; later ones compete directly with already-ready siblings.
        const publish = (id: string) => {
          knownParents.add(id);
          const bucket = pending.get(id);
          if (!bucket) return;
          pending.delete(id);
          for (const index of bucket) {
            const rank = sweep + index + (index < ordinal ? n : 0);
            let k = ready.length;
            while (k > 0) {
              const parent = (k - 1) >>> 1;
              if (ready[parent] < rank) break;
              ready[k] = ready[parent];
              k = parent;
            }
            ready[k] = rank;
          }
        };
        const nextRank = () => {
          const rank = ready[0];
          const last = ready.pop()!;
          if (ready.length) {
            let k = 0;
            while (2 * k + 1 < ready.length) {
              let child = 2 * k + 1;
              if (child + 1 < ready.length && ready[child + 1] < ready[child])
                child++;
              if (ready[child] >= last) break;
              ready[k] = ready[child];
              k = child;
            }
            ready[k] = last;
          }
          return rank;
        };

        let scanned = 0;
        while (scanned < n || ready.length) {
          if (scanned < n) {
            ordinal = scanned++;
            const parentId = ordered[ordinal].parentFrameId;
            if (!knownParents.has(parentId)) {
              const bucket = pending.get(parentId);
              if (bucket) bucket.push(ordinal);
              else pending.set(parentId, [ordinal]);
              continue;
            }
          } else {
            const rank = nextRank();
            ordinal = rank % n;
            sweep = rank - ordinal;
          }
          const record = await attach(ordered[ordinal].info);
          if (!record) continue;
          const parentFrameId =
            byTargetId.get(record.parentFrameId) ?? record.parentFrameId;
          if (!frameSession.has(record.frameId)) {
            const parentNode =
              !malformedTree && nodes.has(parentFrameId)
                ? nodes.get(parentFrameId)
                : findNode(frameTree, parentFrameId);
            if (parentNode) {
              parentNode.childFrames ??= [];
              parentNode.childFrames.push(record.tree);
              visit(record.tree, record.sessionId, publish);
            } else publish(record.frameId);
          }
          records.push(record);
          byTargetId.set(record.targetId, record.frameId);
          publish(record.targetId);
        }
      }

      const planned = planChildFrames(
        frameTree,
        records.map((record) => ({
          targetId: record.targetId,
          type: "iframe",
          frameId: record.frameId,
          parentFrameId: record.parentFrameId,
        })),
      );
      const frames: SnapshotFrame[] = [];
      for (const frame of planned.frames) {
        if (frame.kind === "oopif" && !oopifEnabled) continue;
        if (frame.kind === "same-process" && !sameProcessEnabled) continue;
        const sessionId = frameSession.get(frame.frameId) ?? pageSessionId;
        const parentSession = frame.parentFrameId
          ? (frameSession.get(frame.parentFrameId) ?? pageSessionId)
          : pageSessionId;
        let ownerBackendNodeId: number | undefined;
        try {
          const owner = await call(
            "DOM.getFrameOwner",
            { frameId: frame.frameId },
            parentSession,
          );
          if (Number.isSafeInteger(owner?.backendNodeId))
            ownerBackendNodeId = owner.backendNodeId;
        } catch {}
        frames.push({
          frameId: frame.frameId,
          parentFrameId: frame.parentFrameId,
          ...(ownerBackendNodeId === undefined ? {} : { ownerBackendNodeId }),
          cdp: (method, params) =>
            frame.kind === "same-process" &&
            method === "Accessibility.getFullAXTree" &&
            params?.frameId === undefined
              ? call(
                  method,
                  { ...(params ?? {}), frameId: frame.frameId },
                  sessionId,
                )
              : call(method, params, sessionId),
        });
      }
      return { frames, detach };
    } catch {
      await detach();
      return { frames: [], detach };
    }
  }
  /**
   * Record the running Chrome version and apply the version policy. Outside
   * the tested range the host still starts (an audit entry explains why);
   * EGO_CHROME_STRICT_VERSION=1 turns that into a startup failure.
   */
  async loadChromeVersionPolicy() {
    const identity = await this.browserIdentity();
    const raw = identity?.version ?? "";
    const parsed =
      parseChromeVersion(raw) ?? parseChromeVersion(identity?.ua ?? "");
    const support = describeChromeSupport(parsed);
    const info = {
      version: raw || "unknown",
      ...support,
    };
    this.chromeVersion = info;
    await this.auditWrite({
      action: "chrome.version",
      decision: "allow",
      ...(support.supported ? {} : { reason: "unsupported_chrome_version" }),
      result: {
        version: info.version,
        supported: support.supported,
        testedRange: support.testedRange,
      },
    });
    if (!support.supported && process.env.EGO_CHROME_STRICT_VERSION === "1")
      throw egoError("EGO_UNSUPPORTED_CHROME_VERSION", support.reason);
    return info;
  }
  private attachAx(targetId: string): Promise<string> {
    this.assertTargetNotQuarantined(targetId);
    const known = this.axSessions.get(targetId);
    if (known) return Promise.resolve(known);
    let pending = this.axAttaching.get(targetId);
    if (pending) return pending;
    pending = (async () => {
      try {
        const { sessionId } = await this.chrome.bridge.call(
          "Target.attachToTarget",
          { targetId, flatten: true },
        );
        this.axSessions.set(targetId, sessionId);
        this.axTargets.set(sessionId, targetId);
        await this.applyOverrides(sessionId, targetId);
        await this.chrome.bridge
          .call("Accessibility.enable", {}, sessionId)
          .catch(() => {});
        // Page events carry the theme fragment from the bundled home page.
        // The session is host-owned, so these events stay internal.
        if (!this.pageEnabled.has(sessionId)) {
          await this.chrome.bridge
            .call("Page.enable", {}, sessionId)
            .catch(() => {});
          this.pageEnabled.add(sessionId);
        }
        const ownerSpace = this.spaceForTargetId(targetId);
        if (
          ownerSpace &&
          this.pendingStorageHydration.get(ownerSpace.id)?.size
        ) {
          await this.installPendingHydrationOnSession(
            ownerSpace.id,
            sessionId,
          ).catch(() => {});
        }
        return sessionId;
      } finally {
        this.axAttaching.delete(targetId);
      }
    })();
    this.axAttaching.set(targetId, pending);
    return pending;
  }
  add(socket: Socket): Client {
    const client: Client = {
      socket,
      sessions: new Map(),
      discovery: new Set(),
    };
    this.clients.add(client);
    socket.on("close", () => {
      this.clients.delete(client);
      for (const sessionId of client.sessions.keys())
        void this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
    });
    return client;
  }
  private send(client: Client, message: unknown) {
    if (!client.socket.destroyed)
      client.socket.write(JSON.stringify(message) + "\n");
  }
  private onEvent(event: any) {
    const info = event.params?.targetInfo;
    if (info?.targetId) {
      if (this.isQuarantinedTargetInfo(info)) {
        this.forgetTarget(info.targetId);
        return;
      }
      this.targets.set(info.targetId, info);
      this.targetChrome.set(info.targetId, this.currentChromeId);
      if (
        event.method === "Target.targetCreated" ||
        event.method === "Target.targetInfoChanged"
      ) {
        this.noteTarget(info);
        const corrId = extractCorrelationId(info.url);
        if (corrId) {
          const waiter = this.correlationWaiters.get(corrId);
          if (waiter) {
            this.correlationWaiters.delete(corrId);
            waiter(info);
          } else {
            this.pendingCorrelatedTargets.set(corrId, info);
            if (this.pendingCorrelatedTargets.size > 64) {
              const oldest = this.pendingCorrelatedTargets.keys().next().value;
              if (oldest !== undefined)
                this.pendingCorrelatedTargets.delete(oldest);
            }
          }
        }
        for (const waiter of [...this.targetWaiters]) waiter(info);
      }
    }
    if (event.method === "Target.targetDestroyed") {
      const destroyedId = event.params?.targetId;
      if (
        typeof destroyedId === "string" &&
        this.quarantinedTargets.has(destroyedId)
      ) {
        this.quarantinedTargets.delete(destroyedId);
        return;
      }
      this.forgetTarget(destroyedId);
    }
    void this.handleBrowserEvents(event);
    if (
      (event.method === "Target.targetCrashed" ||
        event.method === "Inspector.targetCrashed") &&
      typeof event.params?.targetId === "string"
    )
      void this.reloadCrashedTarget(event.params.targetId);
    for (const client of this.clients) {
      if (event.sessionId) {
        const session = client.sessions.get(event.sessionId);
        if (!session || session.internal) continue;
        try {
          this.spaces.require(session.spaceId);
        } catch {
          continue;
        }
        if (event.method === "Target.attachedToTarget") {
          client.sessions.set(event.params.sessionId, {
            spaceId: session.spaceId,
            targetId: info.targetId,
            chromeId: this.currentChromeId,
            parent: event.sessionId,
          });
        }
        this.send(client, { event, spaceId: session.spaceId });
        if (event.method === "Target.detachedFromTarget")
          this.forgetSession(client, event.params.sessionId);
      } else if (event.method === "Target.detachedFromTarget") {
        const session = client.sessions.get(event.params.sessionId);
        if (!session) continue;
        try {
          this.spaces.require(session.spaceId);
          if (!session.internal)
            this.send(client, { event, spaceId: session.spaceId });
        } catch {}
        this.forgetSession(client, event.params.sessionId);
      } else if (
        [
          "Target.targetCreated",
          "Target.targetInfoChanged",
          "Target.targetDestroyed",
        ].includes(event.method)
      ) {
        const target = info ?? this.targets.get(event.params.targetId);
        if (!target) continue;
        for (const id of client.discovery) {
          try {
            if (
              this.spaces.require(id).browserContextId ===
              target.browserContextId
            )
              this.send(client, { event, spaceId: id });
          } catch {}
        }
      }
    }
    if (
      event.method === "Target.targetCreated" ||
      event.method === "Target.targetInfoChanged"
    ) {
      if (info?.type === "page") {
        const targetSpace = this.spaceForTargetInfo(info);
        const activeHandoff = targetSpace
          ? this.activeHandoffs.get(targetSpace.id)
          : undefined;
        if (activeHandoff && !activeHandoff.consumed) {
          if (
            !activeHandoff.targetSessions.has(info.targetId) &&
            !this.handoffAttaching.has(info.targetId)
          ) {
            void this.attachHandoffOverlay(activeHandoff, info.targetId).catch(
              () => {},
            );
          }
        } else if (!this.axSessions.has(info.targetId)) {
          const shouldAttach =
            (event.method === "Target.targetCreated" &&
              Boolean(this.spaces.findByContext(info.browserContextId)) &&
              this.prewarm) ||
            (this.chrome.ownedProcess !== false &&
              isBundledHomeUrl(info.url, homeUrl()));
          if (shouldAttach) void this.attachAx(info.targetId).catch(() => {});
        }
      }
    } else if (event.method === "Target.detachedFromTarget") {
      const detachedSessionId = event.params?.sessionId;
      for (const [targetId, sessionId] of this.axSessions)
        if (sessionId === detachedSessionId) {
          this.axSessions.delete(targetId);
          this.axTargets.delete(sessionId);
          this.pageEnabled.delete(sessionId);
        }
      if (detachedSessionId) {
        const hyd = this.hydrationTargets.get(detachedSessionId);
        if (hyd) {
          this.hydrationTargets.delete(detachedSessionId);
          if (this.hydrationSessions.get(hyd.targetId) === detachedSessionId) {
            this.hydrationSessions.delete(hyd.targetId);
          }
          this.pageEnabled.delete(detachedSessionId);
        }
        const handoffSpaceId =
          this.handoffSessionToSpace.get(detachedSessionId);
        if (handoffSpaceId !== undefined) {
          this.handoffSessionToSpace.delete(detachedSessionId);
          const handoff = this.activeHandoffs.get(handoffSpaceId);
          const entry = handoff?.sessions.get(detachedSessionId);
          if (entry) {
            handoff?.sessions.delete(detachedSessionId);
            if (
              handoff?.targetSessions.get(entry.targetId) === detachedSessionId
            )
              handoff.targetSessions.delete(entry.targetId);
          }
        }
        this.forgetHydrationScriptSession(detachedSessionId);
      }
    }
    if (event.method === "Runtime.bindingCalled" && event.sessionId) {
      this.handleHandoffBindingCalled(event);
    }
    if (
      event.method === "Page.frameNavigated" &&
      event.sessionId &&
      !event.params?.frame?.parentId &&
      typeof event.params?.frame?.url === "string"
    ) {
      const resolved = this.resolveSessionSpaceAndTarget(event.sessionId);
      if (resolved) {
        void this.handleHydratedNavigation(
          resolved.spaceId,
          event.sessionId,
          event.params.frame.url,
        );
      }
    }
    if (event.method === "Page.loadEventFired" && event.sessionId) {
      const handoffSpaceId = this.handoffSessionToSpace.get(event.sessionId);
      if (handoffSpaceId !== undefined) {
        void this.captureHandoffSessionOrigin(handoffSpaceId, event.sessionId);
      }
    }
    if (event.method === "Page.navigatedWithinDocument" && event.sessionId) {
      const targetId = this.axTargets.get(event.sessionId);
      if (targetId)
        this.spaEpoch.set(targetId, (this.spaEpoch.get(targetId) ?? 0) + 1);
      if (themeSwitchEnabled()) {
        const mode = themeModeFromUrl(
          String(event.params?.url ?? ""),
          homeUrl(),
        );
        if (mode) void this.applyTheme(mode).catch(() => {});
      }
    }
    if (event.method === "Target.targetDestroyed") {
      const destroyedTargetId = event.params?.targetId;
      this.targets.delete(destroyedTargetId);
      this.borrowedUserTargetIds.delete(destroyedTargetId);
      this.overlayMountedTargets.delete(destroyedTargetId);
      this.targetChrome.delete(destroyedTargetId);
      this.axSessions.delete(destroyedTargetId);
      const hydSessionId = this.hydrationSessions.get(destroyedTargetId);
      if (hydSessionId) {
        this.hydrationSessions.delete(destroyedTargetId);
        this.hydrationTargets.delete(hydSessionId);
        this.pageEnabled.delete(hydSessionId);
        this.forgetHydrationScriptSession(hydSessionId);
      }
      this.overridden.delete(destroyedTargetId);
      this.spaEpoch.delete(destroyedTargetId);
      this.deleteDiffBaselinesForTarget(destroyedTargetId);
      for (const [id, targetId] of this.active)
        if (targetId === destroyedTargetId) this.active.delete(id);
      for (const client of this.clients)
        for (const [id, session] of client.sessions)
          if (session.targetId === destroyedTargetId)
            this.forgetSession(client, id);
      if (typeof destroyedTargetId === "string") {
        const tabId = this.tabIdByTargetId.get(destroyedTargetId);
        this.tabIdByTargetId.delete(destroyedTargetId);
        if (tabId) this.targetIdByTabId.delete(tabId);
        for (const [tid, mappedTargetId] of this.targetIdByTabId) {
          if (mappedTargetId === destroyedTargetId) {
            this.targetIdByTabId.delete(tid);
          }
        }
        void this.handleHandoffTargetDestroyed(destroyedTargetId);
      }
    }
  }
  private async handleBrowserEvents(event: any) {
    if (event.method === "Browser.downloadWillBegin") {
      const params = event.params ?? {};
      const downloadSpace = params.browserContextId
        ? this.spaces.findByContext(params.browserContextId)
        : undefined;
      if (
        this.chrome.ownedProcess === false &&
        downloadSpace?.ownership !== "agent"
      )
        return;
      const decision = downloadDecision(this.policy, {
        name: params.suggestedFilename ?? "download",
        totalBytes: 0,
      });
      this.downloadTotal += 1;
      if (decision.blocked) this.downloadDenied += 1;
      if (downloadSpace) {
        try {
          await this.requireAction(
            downloadSpace.id,
            "download",
            typeof params.url === "string" ? params.url : undefined,
          );
        } catch (error: any) {
          this.downloadDenied += 1;
          this.downloads.set(params.guid, {
            spaceId: downloadSpace.id,
            name: sanitizeDownloadName(params.suggestedFilename),
            blocked: error?.error_code ?? "download_denied",
          });
          await this.chrome.bridge
            .call("Browser.cancelDownload", { guid: params.guid })
            .catch(() => {});
          return;
        }
      }
      this.downloads.set(params.guid, {
        spaceId: downloadSpace?.id ?? 0,
        name: sanitizeDownloadName(params.suggestedFilename),
        rawName: String(params.suggestedFilename ?? "download"),
        ...(decision.blocked ? { blocked: decision.blocked } : {}),
      });
      if (decision.blocked) {
        await this.chrome.bridge
          .call("Browser.cancelDownload", { guid: params.guid })
          .catch(() => {});
        await this.auditWrite({
          action: "download",
          decision: "deny",
          reason: decision.blocked,
          result: { ok: false },
        });
      }
      return;
    }
    if (event.method === "Browser.downloadProgress") {
      const params = event.params ?? {};
      if (
        this.chrome.ownedProcess === false &&
        !this.downloads.has(params.guid)
      )
        return;
      if (params.state === "inProgress") {
        const total = Number(params.totalBytes ?? 0);
        const received = Number(params.receivedBytes ?? 0);
        const known = this.downloads.get(params.guid);
        if (known?.spaceId) {
          const space = this.spaces.require(known.spaceId, false);
          const used =
            (this.downloadBytes.get(known.spaceId) ?? 0) +
            Math.max(total, received);
          if (space && used > space.quota.downloadBytes) {
            this.quotaState.set(known.spaceId, "exceeded");
            await this.chrome.bridge
              .call("Browser.cancelDownload", { guid: params.guid })
              .catch(() => {});
            this.downloadDenied += 1;
            await this.auditWrite({
              taskSpace: known.spaceId,
              action: "download",
              decision: "deny",
              reason: "quota_download",
              result: {
                ok: false,
                bytes: received,
                quotaKind: "download",
                limit: space.quota.downloadBytes,
                used,
              },
            });
            return;
          }
        }
        if (
          Math.max(total, received) > this.policy.download.maxBytes &&
          !this.downloads.get(params.guid)?.blocked
        ) {
          this.downloads.set(params.guid, {
            spaceId: 0,
            name: "download",
            blocked: "download_too_large",
          });
          await this.chrome.bridge
            .call("Browser.cancelDownload", { guid: params.guid })
            .catch(() => {});
          await this.auditWrite({
            action: "download",
            decision: "deny",
            reason: "download_too_large",
            result: { ok: false, bytes: received },
          });
        }
        return;
      }
      if (params.state !== "completed" || !this.downloadRoot) return;
      let spaceDir: string | undefined;
      let source: string | undefined;
      for (const entry of await readdir(this.downloadRoot).catch(() => [])) {
        if (entry === "tasks") continue;
        const candidate = joinPath(this.downloadRoot, entry, params.guid);
        if (
          await stat(candidate)
            .then((s) => s.isFile())
            .catch(() => false)
        ) {
          spaceDir = entry;
          source = candidate;
          break;
        }
      }
      if (!source || !spaceDir) return;
      const quotaSpaceId = Number(spaceDir);
      const sourceInfo = await stat(source).catch(() => undefined);
      const quotaSpace = this.spaces.require(quotaSpaceId, false);
      if (
        quotaSpace &&
        (this.downloadBytes.get(quotaSpaceId) ?? 0) + (sourceInfo?.size ?? 0) >
          quotaSpace.quota.downloadBytes
      ) {
        await unlink(source).catch(() => {});
        this.quotaState.set(quotaSpaceId, "exceeded");
        this.downloadBytes.set(
          quotaSpaceId,
          (this.downloadBytes.get(quotaSpaceId) ?? 0) + (sourceInfo?.size ?? 0),
        );
        this.downloadDenied += 1;
        await this.auditWrite({
          taskSpace: quotaSpaceId,
          action: "download",
          decision: "deny",
          reason: "quota_download",
          result: {
            ok: false,
            bytes: sourceInfo?.size ?? 0,
            quotaKind: "download",
            limit: quotaSpace.quota.downloadBytes,
            used:
              (this.downloadBytes.get(quotaSpaceId) ?? 0) +
              (sourceInfo?.size ?? 0),
          },
        });
        return;
      }
      const known = this.downloads.get(params.guid);
      if (known?.blocked) {
        await unlink(source).catch(() => {});
        await this.auditWrite({
          taskSpace: Number(spaceDir),
          action: "download",
          decision: "deny",
          reason: known.blocked,
        });
        return;
      }
      const rawName = known?.rawName ?? known?.name ?? "download";
      const decision = downloadDecision(this.policy, { name: rawName });
      const name = sanitizeDownloadName(rawName);
      const tasks = joinPath(this.downloadRoot, "tasks", spaceDir);
      await mkdir(tasks, { recursive: true, mode: 0o700 }).catch(() => {});
      const target = joinPath(
        tasks,
        `${Date.now()}-${params.guid.slice(0, 8)}-${name}`,
      );
      if (decision.blocked) {
        await unlink(source).catch(() => {});
        await this.auditWrite({
          taskSpace: Number(spaceDir),
          action: "download",
          decision: "deny",
          reason: decision.blocked,
        });
        return;
      }
      await rename(source, target).catch(() => {});
      await chmod(target, 0o600).catch(() => {});
      const info = await stat(target).catch(() => undefined);
      this.downloadBytes.set(
        Number(spaceDir),
        (this.downloadBytes.get(Number(spaceDir)) ?? 0) + (info?.size ?? 0),
      );
      this.downloadInfo.set(Number(spaceDir), {
        path: redactPath(target),
        rawPath: target,
        size: info?.size ?? 0,
        suggestedFilename: name,
        blocked: false,
      });
      await this.auditWrite({
        taskSpace: Number(spaceDir),
        action: "download",
        decision: "allow",
        result: { ok: true, bytes: info?.size ?? 0 },
      });
      return;
    }
    if (
      event.method === "Page.javascriptDialogOpening" ||
      event.method === "Page.javascriptDialogClosed"
    ) {
      await this.handleDialogEvent(event);
    }
  }

  private async handleDialogEvent(event: any) {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.method === "Page.javascriptDialogClosed") {
      const timer = this.dialogTimers.get(sessionId);
      if (timer) clearTimeout(timer);
      this.dialogTimers.delete(sessionId);
      return;
    }
    const params = event.params ?? {};
    const kind = dialogKind(params.type);
    let spaceId = 0;
    for (const client of this.clients)
      for (const [id, session] of client.sessions)
        if (id === sessionId) spaceId = session.spaceId;
    const messageHash = createHash("sha256")
      .update(String(params.message ?? ""))
      .digest("hex");
    const decision = dialogDecision(this.policy, kind);
    this.dialogHistory.push({
      kind,
      messageHash,
      decision: decision.hold ? "hold" : "auto",
      by: decision.hold ? "policy-hold" : "policy",
    });
    if (this.dialogHistory.length > 40) this.dialogHistory.shift();
    await this.auditWrite({
      taskSpace: spaceId || undefined,
      action: `dialog.${kind}`,
      decision: decision.hold ? "hold" : "allow",
      result: { ok: true },
    });
    const handle = () =>
      this.chrome.bridge
        .call(
          "Page.handleJavaScriptDialog",
          { accept: decision.accept, promptText: decision.promptText },
          sessionId,
        )
        .catch(() => {});
    if (!decision.hold) {
      await handle();
      return;
    }
    if (this.policy.dialog.ttlMs > 0) {
      const timer = setTimeout(() => {
        this.dialogTimers.delete(sessionId);
        void handle();
        void this.auditWrite({
          taskSpace: spaceId || undefined,
          action: `dialog.${kind}`,
          decision: "deny",
          reason: "dialog_ttl",
        });
      }, this.policy.dialog.ttlMs);
      timer.unref?.();
      this.dialogTimers.set(sessionId, timer);
    }
  }

  private forgetSession(client: Client, id: string) {
    for (const [child, value] of client.sessions)
      if (value.parent === id) this.forgetSession(client, child);
    client.sessions.delete(id);
  }
  private async targetsFor(spaceId: number, requireAgent = true) {
    const space = this.spaces.require(spaceId, requireAgent);
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    const safeTargets: any[] = [];
    for (const target of targetInfos ?? []) {
      if (this.isQuarantinedTargetInfo(target)) continue;
      this.targets.set(target.targetId, target);
      safeTargets.push(target);
    }
    if (space.isolation === "profile")
      return safeTargets.filter(
        (target: any) =>
          this.targetChrome.get(target.targetId) === space.chromeId &&
          target.type === "page",
      );
    if (space.isolation === "shared")
      return safeTargets.filter(
        (target: any) => this.tabOwner.get(target.targetId) === space.id,
      );
    return safeTargets.filter(
      (target: any) =>
        target.browserContextId === space.browserContextId ||
        (this.chrome.shellMode === "native" &&
          this.tabOwner.get(target.targetId) === space.id),
    );
  }
  private async target(spaceId: number, targetId: string) {
    this.assertTargetNotQuarantined(targetId);
    const target = (await this.targetsFor(spaceId)).find(
      (target: any) => target.targetId === targetId,
    );
    if (!target) {
      this.assertTargetNotQuarantined(targetId);
      const owner = this.tabOwner.get(targetId);
      if (owner !== undefined && owner !== spaceId)
        throw egoError(
          "EGO_TAB_OWNED_BY_OTHER",
          "This tab belongs to another task space",
        );
      if (this.degradedSpaces.has(spaceId))
        throw egoError(
          "EGO_SPACE_DEGRADED",
          "This task space lost tabs during recovery; open a new tab",
        );
      throw egoError(
        "EGO_WEB_CONTENTS_UNAVAILABLE",
        "Target does not belong to the selected task space",
      );
    }
    return target;
  }
  private async captureFocusedTarget(spaceId: number) {
    const space = this.spaces.require(spaceId, false);
    if (this.chrome.headless) return;
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    for (const target of (targetInfos ?? []).filter(
      (t: any) =>
        !this.isQuarantinedTargetInfo(t) &&
        t.type === "page" &&
        (space.isolation === "shared"
          ? this.tabOwner.get(t.targetId) === space.id
          : t.browserContextId === space.browserContextId),
    )) {
      const { sessionId } = await this.chrome.bridge.call(
        "Target.attachToTarget",
        { targetId: target.targetId, flatten: true },
      );
      try {
        const { result } = await this.chrome.bridge.call(
          "Runtime.evaluate",
          {
            expression: "document.hasFocus()",
            returnByValue: true,
            timeout: 500,
          },
          sessionId,
          750,
        );
        if (result?.value === true) {
          this.active.set(spaceId, target.targetId);
          return;
        }
      } catch {
        // A modal dialog can prevent a focus probe; keep the last known tab.
      } finally {
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
      }
    }
  }
  private async revoke(spaceId: number) {
    this.epochs.set(spaceId, (this.epochs.get(spaceId) ?? 0) + 1);
    const space = this.spaces.require(spaceId, false);
    for (const [targetId, sessionId] of this.axSessions) {
      if (
        this.targets.get(targetId)?.browserContextId !== space.browserContextId
      )
        continue;
      this.axSessions.delete(targetId);
      await this.chrome.bridge
        .call("Target.detachFromTarget", { sessionId })
        .catch(() => {});
    }
    for (const client of this.clients) {
      for (const [sessionId, session] of client.sessions) {
        if (session.spaceId !== spaceId) continue;
        // Detaching releases paused auto-attached children before user control.
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
        this.forgetSession(client, sessionId);
      }
      client.discovery.delete(spaceId);
    }
  }
  private async applySpacePolicy(space: any) {
    const policy = this.policy;
    if (policy.permissions.enforce) {
      let unenforced = false;
      for (const name of policy.permissions.denied) {
        try {
          await this.chrome.bridge.call("Browser.setPermission", {
            permission: { name },
            setting: "denied",
            browserContextId: space.browserContextId,
          });
        } catch (error: any) {
          if (error?.code === -32601) {
            unenforced = true;
            break;
          }
        }
      }
      this.permissionsUnenforced = unenforced;
    }
    if (
      this.downloadRoot &&
      policy.tier !== "open" &&
      this.chrome.shellMode !== "native" &&
      !this.downloadBehaviorUnavailableChromes.has(this.chrome)
    ) {
      const downloadPath = joinPath(this.downloadRoot, String(space.id));
      await mkdir(downloadPath, { recursive: true, mode: 0o700 }).catch(
        () => {},
      );
      try {
        await this.chrome.bridge.call("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          browserContextId: space.browserContextId,
          downloadPath,
          eventsEnabled: true,
        });
      } catch (error: any) {
        if (error?.code === -32601) {
          this.downloadBehaviorUnavailableChromes.add(this.chrome);
        }
        await this.auditWrite({
          taskSpace: space.id,
          action: "download.behavior",
          decision: "deny",
          reason: "download_behavior_unavailable",
          result: { ok: false },
        });
      }
    }
  }

  private permissionOrigins = new Set<string>();

  private async applyPermissionsForOrigin(spaceId: number, url: unknown) {
    if (!this.policy.permissions.enforce || typeof url !== "string") return;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return;
    }
    if (!origin || origin === "null") return;
    const key = `${spaceId}|${origin}`;
    if (this.permissionOrigins.has(key)) return;
    const space = this.spaces.require(spaceId, false);
    let unenforced = false;
    const errors: string[] = [];
    let applied = 0;
    for (const name of this.policy.permissions.denied) {
      try {
        await this.chrome.bridge.call("Browser.setPermission", {
          permission: { name },
          setting: "denied",
          origin,
          browserContextId: space.browserContextId,
        });
        applied += 1;
      } catch (error: any) {
        if (error?.code === -32601) {
          unenforced = true;
          break;
        } else
          errors.push(
            `${name}:${String(error?.message ?? error).slice(0, 60)}`,
          );
      }
    }
    this.permissionsUnenforced = unenforced;
    if (!unenforced) this.permissionOrigins.add(key);
    await this.auditWrite({
      taskSpace: spaceId,
      action: "permissions",
      origin,
      decision: unenforced ? "hold" : "allow",
      reason: unenforced ? "permissions_unenforced" : undefined,
      result: {
        ok: errors.length === 0,
        applied,
        errors: errors.length ? errors : undefined,
        context: space.browserContextId,
      },
    });
  }

  private async enforceCdpPolicy(spaceId: number, method: string, params: any) {
    const policy = this.policy;
    if (policy.tier === "open") return;
    if (method === "Page.navigate")
      await this.applyPermissionsForOrigin(spaceId, params?.url);
    if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
      const source =
        method === "Runtime.evaluate"
          ? params?.expression
          : (params?.functionDeclaration ?? params?.expression);
      const verdict = evalDenied(policy, source);
      await this.auditWrite({
        taskSpace: spaceId,
        action: "eval",
        decision: verdict.denied ? "deny" : "allow",
        reason: verdict.denied ? "eval_requires_opt_in" : undefined,
        sha256: verdict.sha256,
        result: { ok: !verdict.denied, bytes: verdict.length },
      });
      if (verdict.denied) throw new PolicyError("eval_requires_opt_in");
      return;
    }
    if (method === "DOM.setFileInputFiles") {
      const result = await assertUploadAllowed(
        Array.isArray(params?.files) ? params.files : [],
        this.upload,
      ).catch(async (error) => {
        await this.auditWrite({
          taskSpace: spaceId,
          action: "upload",
          decision: "deny",
          reason: error?.reason ?? "upload_denied",
        });
        throw error;
      });
      await this.requireAction(spaceId, "upload");
      await this.auditWrite({
        taskSpace: spaceId,
        action: "upload",
        decision: "allow",
        result: { ok: true, bytes: result.totalBytes },
        sha256: result.files
          .map((file: any) => file.sha256)
          .filter(Boolean)
          .join(","),
      });
      return;
    }
    // The harness itself arms downloads and file-chooser interception through
    // these two methods. Allow only the shapes it uses: a download directory
    // rooted at the host's own download root, and boolean chooser toggles.
    // Uploads still pass through DOM.setFileInputFiles above.
    if (method === "Page.setDownloadBehavior") {
      const behavior = params?.behavior;
      const downloadRoots = [
        this.downloadRoot,
        joinPath(runtimeStateDir(), "downloads"),
      ].filter(Boolean);
      const safe =
        behavior === "default" ||
        (behavior === "allowAndName" &&
          typeof params?.downloadPath === "string" &&
          downloadRoots.some((root) =>
            pathUnder(resolve(root), resolve(params.downloadPath)),
          ));
      if (safe) return;
    }
    if (
      method === "Page.setInterceptFileChooserDialog" &&
      typeof params?.enabled === "boolean"
    )
      return;
    // Target./Browser.* are routed by the host itself, but explicit policy
    // denials still apply before that routing.
    const hosted =
      method.startsWith("Target.") || method.startsWith("Browser.");
    const blocked = hosted
      ? policy.cdp.blacklist.some(
          (entry) =>
            entry === method ||
            (entry.endsWith(".*") && method.startsWith(entry.slice(0, -1))),
        )
      : cdpBlocked(policy, method);
    if (blocked) {
      await this.auditWrite({
        taskSpace: spaceId,
        action: `cdp.${method}`,
        decision: "deny",
        reason: "cdp_blocked",
      });
      throw new PolicyError("cdp_blocked");
    }
  }

  async cdp(client: Client, spaceId: number, message: any) {
    const space = this.spaces.require(spaceId);
    const epoch = this.epochs.get(spaceId) ?? 0;
    const check = () => {
      this.spaces.require(spaceId);
      if ((this.epochs.get(spaceId) ?? 0) !== epoch)
        throw egoError(
          "EGO_TASK_SPACE_INACTIVE",
          "Task control changed during the command",
        );
      if (client.socket.destroyed)
        throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
    };
    const { method, sessionId } = message;
    const params = { ...(message.params ?? {}) };
    if (method === "Runtime.evaluate" && "readOnly" in params) {
      delete params.readOnly;
    }
    if (typeof method !== "string") invalid("CDP method required");
    this.assertTargetNotQuarantined(params.targetId);
    await this.enforceCdpPolicy(spaceId, method, params);
    let session: Session | undefined;
    if (sessionId) {
      session = client.sessions.get(sessionId);
      if (!session || session.spaceId !== spaceId)
        throw egoError(
          "EGO_CDP_SEND_FAILED",
          "Session does not belong to the selected task space",
        );
      this.assertTargetNotQuarantined(session.targetId);
      if ((session.chromeId ?? DEFAULT_PROFILE) !== this.currentChromeId)
        throw egoError(
          "EGO_TAB_OWNED_BY_OTHER",
          "Session belongs to another Chrome instance",
        );
    }
    if (method.startsWith("Target.") || method.startsWith("Browser.")) {
      if (method === "Browser.getVersion")
        return this.chrome.bridge.call(method);
      if (method === "Target.getTargets")
        return { targetInfos: await this.targetsFor(spaceId) };
      if (method === "Target.setDiscoverTargets") {
        if (params.discover) client.discovery.add(spaceId);
        else client.discovery.delete(spaceId);
        return {};
      }
      if (method === "Target.setAutoAttach" && session) {
        if (params.flatten !== true)
          invalid("Only flat sessions are supported");
        // Do not suspend pages in another CLI's background task. The runtime
        // supports waitingForDebugger=false and still initializes child sessions.
        return this.chrome.bridge.call(
          method,
          { ...params, waitForDebuggerOnStart: false },
          sessionId,
        );
      }
      if (method === "Target.detachFromTarget") {
        const owned = client.sessions.get(params.sessionId as string);
        if (!owned || owned.spaceId !== spaceId)
          throw egoError("EGO_CDP_SEND_FAILED", "Unknown task session");
        const result = await this.chrome.bridge.call(method, {
          sessionId: params.sessionId,
        });
        this.forgetSession(client, params.sessionId as string);
        return result;
      }
      if (method === "Browser.cancelDownload")
        return this.chrome.bridge.call(method, {
          guid: params.guid,
          browserContextId: space.browserContextId,
        });
      if (method === "Target.createTarget") {
        await this.enforceQuota(spaceId, "tabs");
        const requestedUrl = String(params.url ?? "about:blank");
        if (this.chrome.shellMode === "native") {
          const bridge = await this.getShellBridge();
          if (bridge?.isConnected()) {
            const result = await this.createBrowserTabTarget(
              space,
              requestedUrl,
            );
            check();
            return result;
          }
        }
        const pending = this.pendingStorageHydration.get(spaceId);
        let urlOrigin: string | undefined;
        if (pending?.size && requestedUrl !== "about:blank") {
          try {
            const parsed = new URL(requestedUrl);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
              urlOrigin = originKey(parsed.origin);
            }
          } catch {}
        }
        const deferNavigateForHydration = Boolean(
          pending?.size &&
          requestedUrl !== "about:blank" &&
          (!urlOrigin || pending.has(urlOrigin)),
        );
        const result = await this.chrome.bridge.call(method, {
          url: deferNavigateForHydration ? "about:blank" : requestedUrl,
          ...(space.isolation === "shared"
            ? {}
            : { browserContextId: space.browserContextId }),
        });
        if (space.isolation === "shared")
          this.tabOwner.set(result.targetId, spaceId);
        check();
        this.active.set(spaceId, result.targetId);
        this.touchTab(result.targetId);
        if (pending?.size && result.targetId) {
          const hydSession = await this.installPendingHydrationOnTarget(
            spaceId,
            result.targetId,
          ).catch(() => undefined);
          if (deferNavigateForHydration && hydSession) {
            await this.chrome.bridge
              .call("Page.navigate", { url: requestedUrl }, hydSession)
              .catch(() => {});
          }
        }
        this.persistSoon();
        return result;
      }
      if (
        [
          "Target.getTargetInfo",
          "Target.attachToTarget",
          "Target.activateTarget",
          "Target.closeTarget",
        ].includes(method)
      ) {
        const targetId = (params.targetId ?? session?.targetId) as string;
        if (
          this.chrome.headless &&
          method === "Target.activateTarget" &&
          this.active.get(spaceId) === targetId &&
          this.targets.has(targetId) &&
          !this.degradedSpaces.has(spaceId) &&
          (this.tabOwner.get(targetId) === undefined ||
            this.tabOwner.get(targetId) === spaceId)
        ) {
          this.touchTab(targetId);
          return {};
        }
        await this.target(spaceId, targetId);
        this.touchTab(targetId);
        check();
        const result = await this.chrome.bridge.call(method, {
          targetId,
          ...(method === "Target.attachToTarget" ? { flatten: true } : {}),
        });
        if (method === "Target.attachToTarget") {
          await this.chrome.bridge
            .call(
              "Emulation.setFocusEmulationEnabled",
              { enabled: true },
              result.sessionId,
            )
            .catch(() => {});
          try {
            check();
          } catch (error) {
            await this.chrome.bridge
              .call("Target.detachFromTarget", { sessionId: result.sessionId })
              .catch(() => {});
            throw error;
          }
          client.sessions.set(result.sessionId, {
            spaceId,
            targetId,
            chromeId: this.currentChromeId,
          });
          this.touchTab(targetId);
        }
        if (method === "Target.activateTarget") {
          this.active.set(spaceId, targetId);
          this.touchTab(targetId);
          if (this.shellBridge?.isConnected()) {
            const tabId = this.tabIdByTargetId.get(targetId);
            void this.shellBridge
              .activateTab({ targetId, ...(tabId ? { tabId } : {}) })
              .catch(() => {});
          }
        }
        if (method === "Target.closeTarget") {
          if (this.shellBridge?.isConnected()) {
            const tabId = this.tabIdByTargetId.get(targetId);
            this.tabIdByTargetId.delete(targetId);
            if (tabId) this.targetIdByTabId.delete(tabId);
            void this.shellBridge
              .closeTab({ targetId, ...(tabId ? { tabId } : {}) })
              .catch(() => {});
          }
          this.tabOwner.delete(targetId);
          this.targetChrome.delete(targetId);
          this.forgetTarget(targetId);
        }
        return result;
      }
      throw egoError(
        "EGO_CDP_SEND_FAILED",
        `Unsupported task-scoped CDP method: ${method}`,
      );
    }
    if (!session || !sessionDomains.has(method.split(".")[0]))
      throw egoError(
        "EGO_CDP_SEND_FAILED",
        `Unsupported task-scoped CDP method: ${method}`,
      );
    this.touchTab(session.targetId);
    return this.chrome.bridge.call(method, params, sessionId);
  }
  private quotaStateFor(space: any) {
    const tabs = this.spaceTabs.get(space.id)?.size ?? 0;
    const memory = this.memoryBytes.get(space.id) ?? 0;
    const download = this.downloadBytes.get(space.id) ?? 0;
    const limits = space.quota;
    const ratios = [
      tabs / limits.tabs,
      memory / limits.memoryBytes,
      download / limits.downloadBytes,
    ];
    const used = Math.max(...ratios);
    return {
      used,
      state: used >= 1 ? "exceeded" : used >= 0.8 ? "warning" : "ok",
      kind: used >= 1 ? "mixed" : used >= 0.8 ? "mixed" : "ok",
    };
  }

  private quotaError(kind: string, limit: number, used: number) {
    return Object.assign(
      new Error(`quota exceeded: ${kind} (${used}/${limit})`),
      {
        error_code: "EGO_QUOTA_EXCEEDED",
        details: { kind, limit, used },
      },
    );
  }

  private chromePid(chrome: HostChrome = this.chrome): number | undefined {
    if (chrome.ownedProcess === false) return undefined;
    const candidate = chrome as ChromeInstance & {
      pid?: number;
      child?: { pid?: number };
    };
    const pid =
      candidate?.process?.pid ?? candidate?.pid ?? candidate?.child?.pid;
    return Number.isInteger(pid) && (pid as number) > 0 ? pid : undefined;
  }

  private async reclaimIdleTabsForSpace(
    space: any,
    targetChrome: HostChrome,
    memoryUsageBytes: number,
    memoryQuotaBytes: number,
    source: "pss" | "cdp",
  ): Promise<string[]> {
    if (space?.ownership && space.ownership !== "agent") return [];
    const pageTargets = (
      await this.targetsFor(space.id).catch(() => [])
    ).filter(
      (target: any) =>
        target?.type === "page" && typeof target.targetId === "string",
    );
    const tabIds =
      pageTargets.length > 0
        ? pageTargets.map((target: any) => String(target.targetId))
        : [...(this.spaceTabs.get(space.id)?.keys() ?? [])];
    if (tabIds.length <= 1) return [];
    const activeTargetId = this.active.get(space.id) ?? tabIds[0];
    const nowMs = this.now();
    const fallbackUsedAt = Number.isFinite(space?.createdAt)
      ? Number(space.createdAt)
      : nowMs;
    const candidates = tabIds.map((tabId) => ({
      tabId,
      active: tabId === activeTargetId,
      lastUsedAt: this.tabLastUsed.get(tabId) ?? fallbackUsedAt,
    }));
    const selected = selectReclaimableBackgroundTabs(
      candidates,
      memoryUsageBytes,
      memoryQuotaBytes,
      nowMs,
      { idleMs: 60_000, memoryRatio: 1.2, minTabs: 1 },
    );
    if (selected.length === 0) return [];
    const reclaimedTabIds: string[] = [];
    let remainingCount = tabIds.length;
    for (const tabId of selected) {
      if (tabId === activeTargetId || remainingCount <= 1) continue;
      try {
        await targetChrome.bridge.call("Target.closeTarget", {
          targetId: tabId,
        });
        if (this.shellBridge?.isConnected()) {
          const mappedTabId = this.tabIdByTargetId.get(tabId);
          this.tabIdByTargetId.delete(tabId);
          if (mappedTabId) this.targetIdByTabId.delete(mappedTabId);
          void this.shellBridge
            .closeTab({
              targetId: tabId,
              ...(mappedTabId ? { tabId: mappedTabId } : {}),
            })
            .catch(() => {});
        }
        remainingCount -= 1;
        reclaimedTabIds.push(tabId);
        this.tabOwner.delete(tabId);
        this.targetChrome.delete(tabId);
        this.targets.delete(tabId);
        this.axSessions.delete(tabId);
        this.overridden.delete(tabId);
        this.spaEpoch.delete(tabId);
        this.forgetTarget(tabId);
      } catch {
        // Ignore individual close failures so remaining idle tabs still reclaim.
      }
    }
    if (reclaimedTabIds.length > 0) {
      await this.auditWrite({
        taskSpace: space.id,
        action: "quota.reclaim",
        decision: "allow",
        reason: "memory_pressure",
        result: {
          ok: true,
          kind: source,
          bytes: memoryUsageBytes,
          totalBytes: memoryQuotaBytes,
          count: reclaimedTabIds.length,
        },
      });
    }
    return reclaimedTabIds;
  }

  private async sampleMemory(space: any, allowReclaim = true): Promise<number> {
    const targetChrome = space?.chromeId
      ? (this.chromes.get(space.chromeId)?.chrome ?? this.chrome)
      : this.chrome;
    const pid = this.chromePid(targetChrome);
    let sampled: number | null = null;
    let source: "pss" | "cdp" = "cdp";
    if (pid !== undefined) {
      sampled = await readProcessPssBytes(pid, this.readProcFile);
      if (sampled !== null) source = "pss";
    }
    if (sampled === null) {
      let heap = 0;
      try {
        const metrics = await targetChrome.bridge.call(
          "Performance.getMetrics",
        );
        const rows = Array.isArray(metrics?.metrics) ? metrics.metrics : [];
        heap = Number(
          rows.find((row: any) => row.name === "JSHeapUsedSize")?.value ?? 0,
        );
      } catch {}
      let counters: any = {};
      try {
        counters = await targetChrome.bridge.call("Memory.getDOMCounters");
      } catch {}
      sampled =
        heap +
          Number(counters?.nodes ?? 0) * 1024 +
          Number(counters?.jsEventListeners ?? 0) * 256 ||
        ((this.spaceTabs.get(space.id)?.size ?? 1) + 1) * 1024 * 1024;
    }
    this.memoryBytes.set(space.id, sampled);
    this.memorySource.set(space.id, source);
    this.memorySampledAt.set(space.id, this.now());

    const memoryQuotaBytes = Number(space?.quota?.memoryBytes ?? 0);
    if (
      allowReclaim &&
      memoryQuotaBytes > 0 &&
      sampled >= memoryQuotaBytes * 1.2
    ) {
      const reclaimed = await this.reclaimIdleTabsForSpace(
        space,
        targetChrome,
        sampled,
        memoryQuotaBytes,
        source,
      );
      if (reclaimed.length > 0 && source === "pss" && pid !== undefined) {
        const refreshed = await readProcessPssBytes(pid, this.readProcFile);
        if (refreshed !== null) {
          sampled = refreshed;
          this.memoryBytes.set(space.id, sampled);
          this.memorySampledAt.set(space.id, this.now());
        }
      }
    }

    this.maybeWarnQuota(space);
    return sampled;
  }

  private maybeWarnQuota(space: any) {
    const state = this.quotaStateFor(space);
    const previous = this.quotaState.get(space.id) ?? "ok";
    this.quotaState.set(space.id, state.state);
    if (state.state === "ok" || previous === state.state) return;
    const key = `${space.id}:${state.state}`;
    if (this.quotaWarned.has(key)) return;
    this.quotaWarned.add(key);
    for (const client of this.clients)
      this.send(client, {
        event: {
          method: "Ego.quotaWarning",
          params: {
            spaceId: space.id,
            kind: state.kind,
            used: state.used,
            quota: space.quota,
          },
        },
        spaceId: space.id,
      });
  }

  private async enforceQuota(
    spaceId: number,
    kind: "tabs" | "memory" | "download" | "heavy",
  ): Promise<void> {
    if (process.env.EGO_QUOTA === "off") return;
    const nowMs = this.now();
    if (process.env.EGO_QUOTA === "warn") {
      const space = this.spaces.require(spaceId, false);
      const last = this.memorySampledAt.get(spaceId);
      if (space && (last === undefined || nowMs - last > 10_000))
        await this.sampleMemory(space);
      return;
    }
    const space = this.spaces.require(spaceId, false);
    const limits = space.quota;
    if (kind === "tabs") {
      const tabs = (await this.targetsFor(space.id).catch(() => [])).filter(
        (target: any) => target.type === "page",
      ).length;
      let effectiveTabLimit = limits.tabs;
      const elasticEnabled =
        (process.env.CAIRN_ELASTIC_TABS || process.env.EGO_ELASTIC_TABS) ===
        "1";
      if (elasticEnabled) {
        const lastSampled = this.memorySampledAt.get(space.id);
        const sampledBytes =
          lastSampled === undefined || nowMs - lastSampled > 10_000
            ? await this.sampleMemory(space)
            : (this.memoryBytes.get(space.id) ?? null);
        const rawMax = Number(
          process.env.CAIRN_ELASTIC_MAX_TABS ||
            process.env.EGO_ELASTIC_MAX_TABS,
        );
        const decision = resolveElasticTabLimit(limits, sampledBytes, {
          currentTabs: tabs,
          ...(Number.isFinite(rawMax) && rawMax > 0
            ? { elasticMaxTabs: rawMax }
            : {}),
        });
        effectiveTabLimit = decision.effectiveMaxTabs;
      }
      if (tabs + 1 > effectiveTabLimit)
        throw this.quotaError("tabs", effectiveTabLimit, tabs + 1);
    }
    const last = this.memorySampledAt.get(space.id);
    if (kind === "heavy" || last === undefined || nowMs - last > 10_000) {
      const memory = await this.sampleMemory(space);
      if (memory > limits.memoryBytes)
        throw this.quotaError("memory", limits.memoryBytes, memory);
    }
    const download = this.downloadBytes.get(space.id) ?? 0;
    if (download > limits.downloadBytes)
      throw this.quotaError("download", limits.downloadBytes, download);
    this.maybeWarnQuota(space);
  }

  async loadLocks(): Promise<void> {
    await this.locks?.load();
  }

  private async cookieMetadata(bundleId: string) {
    if (!this.cookieStore)
      throw egoError(
        "EGO_COOKIE_INJECT_FAILED",
        "cookie bundles are unavailable",
      );
    return this.cookieStore.load(bundleId);
  }

  private async injectCookieBundle(space: any, bundleId: string) {
    if (process.env.EGO_COOKIE_BUNDLE === "0") return;
    const bundle = await this.cookieMetadata(bundleId);
    const { cookies, dropped } = normalizeCookieBundle(
      bundle.cookies,
      bundle.domains,
    );
    try {
      await this.chrome.bridge.call("Storage.setCookies", {
        cookies,
        ...(space.isolation === "ephemeral"
          ? { browserContextId: space.browserContextId }
          : {}),
      });
      await this.auditWrite({
        taskSpace: space.id,
        action: "cookie.inject",
        decision: "allow",
        result: {
          ok: true,
          bundleId,
          cookieCount: cookies.length,
          dropped,
        },
      });
    } catch (error: any) {
      await this.auditWrite({
        taskSpace: space.id,
        action: "cookie.inject",
        decision: "deny",
        reason: String(error?.message ?? error),
        result: { ok: false, bundleId, cookieCount: cookies.length, dropped },
      });
      throw Object.assign(
        new Error(`cookie injection failed: ${error?.message ?? error}`),
        {
          error_code: "EGO_COOKIE_INJECT_FAILED",
          details: { dropped, reason: String(error?.message ?? error) },
        },
      );
    }
  }

  private loadActionRules(): void {
    const configured = process.env.EGO_BROWSER_POLICY_FILE;
    const path = configured
      ? configured
      : this.directory
        ? joinPath(this.directory, "policy.json")
        : "";
    if (!path) return;
    try {
      const raw = readFileSync(path, "utf8");
      const parsed = parsePolicyFile(raw);
      this.actionRuleErrors = parsed.errors;
      this.actionRules = parsed.rules.filter((rule) => {
        if (this.policy.tier === "open") return true;
        if (rule.decision === "allow") return false;
        if (
          rule.decision === "confirm" &&
          (rule.action === "payment" || rule.action === "credential")
        )
          return false;
        return true;
      });
    } catch (error: any) {
      if (error?.code !== "ENOENT")
        this.actionRuleErrors = [`read failed: ${error?.message ?? error}`];
    }
    if (this.actionRuleErrors.length)
      void this.auditWrite({
        action: "policy.rules",
        decision: "hold",
        result: { ok: false, errors: this.actionRuleErrors.slice(0, 20) },
      });
  }

  private markTaint(spaceId: number): void {
    if (process.env.EGO_TAINT_TRACKING === "0") return;
    const origin = this.spaceOrigin(spaceId);
    if (!origin) return;
    let set = this.taintedOrigins.get(spaceId);
    if (!set) {
      set = new Set();
      this.taintedOrigins.set(spaceId, set);
    }
    set.add(origin);
  }

  private spaceOrigin(spaceId: number): string {
    const targetId = this.active.get(spaceId);
    const info = targetId ? this.targets.get(targetId) : undefined;
    const raw = String(info?.url ?? "");
    try {
      return new URL(raw).origin;
    } catch {
      return "";
    }
  }

  private taintedFrom(spaceId: number, toOrigin: string): string[] {
    if (process.env.EGO_TAINT_TRACKING === "0") return [];
    const set = this.taintedOrigins.get(spaceId);
    if (!set?.size) return [];
    return [...set].filter((origin) => origin !== toOrigin);
  }

  private async confirmDecision(input: {
    spaceId: number;
    action: string;
    origin: string;
    reason: string;
  }): Promise<void> {
    const by = async (decision: string, how: string) => {
      await this.auditWrite({
        taskSpace: input.spaceId,
        action: "policy.action",
        ...(input.origin ? { origin: input.origin } : {}),
        decision,
        reason: input.reason,
        result: { ok: decision === "allow", action: input.action, by: how },
      });
    };
    if (process.env.EGO_CONFIRM_ALLOW === "1") {
      await by("allow", "env-allow");
      return;
    }
    const command = process.env.EGO_CONFIRM_CMD;
    if (command) {
      const approved = await new Promise<boolean>((resolve) => {
        const child = execFile(
          "/bin/sh",
          ["-c", command],
          {
            timeout: 120_000,
            killSignal: "SIGKILL",
            maxBuffer: 64 * 1024,
          },
          (error) => resolve(!error),
        );
        child.stdin?.end(
          JSON.stringify({
            action: input.action,
            origin: input.origin,
            reason: input.reason,
          }),
        );
      });
      if (approved) {
        await by("allow", "confirm-cmd");
        return;
      }
      await by("deny", "confirm-cmd");
      throw Object.assign(new Error("user declined the action"), {
        error_code: "EGO_POLICY_DENIED",
        details: { reason: "user_declined", action: input.action },
      });
    }
    await by("hold", "confirm-required");
    throw Object.assign(
      new Error(
        `confirmation required for ${input.action} at ${input.origin || "unknown origin"}`,
      ),
      {
        error_code: "EGO_CONFIRM_REQUIRED",
        details: {
          action: input.action,
          origin: input.origin,
          reason: input.reason,
        },
      },
    );
  }

  private async requireAction(
    spaceId: number,
    action: any,
    toOriginInput?: string,
  ): Promise<void> {
    if (
      (process.env.CAIRN_ACTION_POLICY ?? process.env.EGO_ACTION_POLICY) === "0"
    )
      return;
    const space = this.spaces.require(spaceId, false);
    if (!space) return;
    let toOrigin = this.spaceOrigin(spaceId);
    if (toOriginInput) {
      try {
        toOrigin = new URL(toOriginInput).origin;
      } catch {}
    }
    const decision = decideAction({
      origin: toOrigin,
      action,
      tier: this.policy.tier as any,
      rules: this.actionRules,
    });
    const cross = this.taintedFrom(spaceId, toOrigin);
    if (decision.decision === "allow" && cross.length) {
      const taintDecision = escalateForTaint({
        action,
        fromOrigin: cross[0],
        toOrigin,
        tainted: true,
        tier: this.policy.tier as any,
      });
      if (taintDecision === "confirm") {
        await this.confirmDecision({
          spaceId,
          action,
          origin: toOrigin,
          reason: `tainted ${cross[0]} -> ${toOrigin}`,
        });
        return;
      }
      if (taintDecision === "deny") {
        const reason = `tainted ${cross[0]} -> ${toOrigin}`;
        await this.auditWrite({
          taskSpace: spaceId,
          action: "policy.action",
          ...(toOrigin ? { origin: toOrigin } : {}),
          decision: "deny",
          reason,
          result: { ok: false, action, by: "taint" },
        });
        throw Object.assign(new Error(`action denied: ${reason}`), {
          error_code: "EGO_POLICY_DENIED",
          details: { reason: "taint", action },
        });
      }
    }
    if (decision.decision === "allow") {
      await this.auditWrite({
        taskSpace: spaceId,
        action: "policy.action",
        ...(toOrigin ? { origin: toOrigin } : {}),
        decision: "allow",
        reason: decision.reason,
        result: { ok: true, action, by: "default" },
      });
      return;
    }
    if (decision.decision === "deny") {
      await this.auditWrite({
        taskSpace: spaceId,
        action: "policy.action",
        ...(toOrigin ? { origin: toOrigin } : {}),
        decision: "deny",
        reason: decision.reason,
        result: { ok: false, action, by: "default" },
      });
      throw Object.assign(new Error(`action denied: ${decision.reason}`), {
        error_code: "EGO_POLICY_DENIED",
        details: { reason: "policy", action },
      });
    }
    const crossOrigin = cross;
    const reason = crossOrigin.length
      ? `${decision.reason}; tainted ${crossOrigin[0]} -> ${toOrigin}`
      : decision.reason;
    await this.confirmDecision({ spaceId, action, origin: toOrigin, reason });
  }

  private instanceLimit(): number {
    const configured = Number(process.env.EGO_MAX_PROFILE_INSTANCES);
    return Number.isInteger(configured) && configured > 0
      ? Math.min(configured, 8)
      : 3;
  }

  async closeProfileInstances(): Promise<void> {
    for (const id of [...this.profileChrome.keys()])
      await this.stopProfileInstance(id).catch(() => {});
  }

  private instanceFor(id: string): any {
    const chromeId = this.profileChrome.get(id) ?? id;
    return this.chromes.get(chromeId);
  }

  private async stopProfileInstance(id: string): Promise<void> {
    const chromeId = this.profileChrome.get(id) ?? id;
    const instance = this.chromes.get(chromeId);
    if (!instance) {
      this.profileChrome.delete(id);
      return;
    }
    instance.closing = true;
    instance.watchdog?.stop();
    if (instance.chrome.ownedProcess !== false) {
      await instance.chrome.bridge
        .call("Browser.close", {}, undefined, 2_000)
        .catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      const exited = await new Promise<boolean>((resolve) => {
        if (
          !instance.chrome.process?.pid ||
          instance.chrome.process.exitCode !== null ||
          instance.chrome.process.signalCode !== null
        )
          return resolve(true);
        const timer = setTimeout(() => resolve(false), 3_000);
        instance.chrome.process.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!exited) {
        try {
          instance.chrome.process?.kill("SIGKILL");
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    await instance.chrome.close().catch(() => {});
    this.chromes.delete(chromeId);
    this.profileChrome.delete(id);
    for (const [targetId, owner] of [...this.targetChrome])
      if (owner === chromeId) this.targetChrome.delete(targetId);
  }

  private instanceList() {
    return [...this.chromes.entries()]
      .filter(([id]) => id !== DEFAULT_PROFILE)
      .map(([id, instance]) => {
        this.checkInstanceLiveness(id, instance);
        return {
          id,
          profileId: instance.profileId,
          state: instance.state,
          lastUsed: instance.lastUsed,
        };
      });
  }

  private checkInstanceLiveness(id: string, instance: any): void {
    if (
      instance.state === "up" &&
      !instance.closing &&
      (instance.chrome.process.exitCode !== null ||
        instance.chrome.process.signalCode !== null)
    )
      void this.restartProfileInstance(id).catch(() => {});
  }

  private watchProfileInstance(id: string, instance: any): void {
    const crash = () => {
      if (instance.closing) return;
      void this.restartProfileInstance(id).catch(() => {});
    };
    instance.chrome.bridge.onClose = crash;
    instance.chrome.process.once("exit", crash);
    instance.watchdog = new BrowserWatchdog(
      () =>
        instance.chrome.bridge
          .call("Browser.getVersion", {}, undefined, 5_000)
          .catch((error: any) => {
            throw error;
          }),
      () => {
        if (instance.chrome.ownedProcess !== false) {
          try {
            instance.chrome.process?.kill("SIGKILL");
          } catch {}
        }
      },
      { intervalMs: 10_000, timeoutMs: 5_000, failures: 3 },
    );
    instance.watchdog.start();
  }

  private async launchProfileInstance(
    id: string,
    profileName: string,
  ): Promise<any> {
    const dir = profileDir(id);
    const chrome = await launchChrome(this.directory, process.env, {
      id,
      profileDir: joinPath(dir, "data"),
    });
    chrome.bridge.onEvent = (event) =>
      this.chromeContext.run({ chrome, chromeId: id }, () =>
        this.onEvent(event),
      );
    await chrome.bridge.call("Target.setDiscoverTargets", { discover: true });
    const configuredMax = Number(process.env.EGO_SUPERVISOR_MAX_RESTARTS);
    const instance = {
      chrome,
      profileId: id,
      profileName,
      state: "up" as const,
      lastUsed: Date.now(),
      supervisor: new InstanceSupervisor({
        ...(Number.isInteger(configuredMax) && configuredMax > 0
          ? { maxRestarts: configuredMax }
          : {}),
      }),
      policy: new RestartPolicy({
        ...(Number.isInteger(configuredMax) && configuredMax > 0
          ? { maxRestarts: configuredMax }
          : {}),
      }),
      watchdog: undefined as BrowserWatchdog | undefined,
    };
    this.chromes.set(id, instance);
    this.profileChrome.set(id, id);
    this.watchProfileInstance(id, instance);
    return instance;
  }

  async ensureProfileInstance(id: string, profileName = id): Promise<any> {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    const existing = this.chromes.get(id);
    if (existing?.state === "up") return existing;
    const starting = this.instanceStarting.get(id);
    if (starting) return starting;
    const promise = (async () => {
      if (!(await listProfileDirs()).some((profile) => profile.id === id))
        throw egoError("EGO_PROFILE_NOT_FOUND", `profile not found: ${id}`);
      if (existing?.state === "down")
        throw egoError("EGO_INSTANCE_DOWN", `profile instance is down: ${id}`);
      if (this.instanceList().length >= this.instanceLimit())
        throw egoError(
          "EGO_QUOTA_EXCEEDED",
          `profile instance limit reached (${this.instanceLimit()})`,
        );
      const instance = await this.launchProfileInstance(id, profileName);
      await this.supervisorAudit("restart", `profile:${id}`);
      return instance;
    })();
    this.instanceStarting.set(id, promise);
    try {
      return await promise;
    } finally {
      this.instanceStarting.delete(id);
    }
  }

  private async restartProfileInstance(id: string): Promise<void> {
    const active = this.instanceRestarting.get(id);
    if (active) return active;
    const instance = this.chromes.get(id);
    if (!instance || instance.state === "down") return;
    const job = this.restartProfileInstanceOnce(id, instance);
    this.instanceRestarting.set(id, job);
    try {
      await job;
    } finally {
      this.instanceRestarting.delete(id);
    }
  }

  private async restartProfileInstanceOnce(
    id: string,
    instance: any,
  ): Promise<void> {
    const decision = instance.supervisor.noteCrash();
    await new SupervisorLog(this.directory).append({
      event: "crash",
      reason: "profile_instance",
      chromeId: id,
      attempt: decision.attempt,
    });
    if ("reason" in decision) {
      instance.state = "down";
      instance.supervisor.markDown();
      instance.watchdog?.stop();
      for (const space of this.spaces.snapshot())
        if (space.chromeId === id)
          this.degradedSpaces.set(space.id, {
            reason: "instance_down",
            failedOrdinals: [],
          });
      this.persistSoon();
      await this.supervisorAudit("crash", `profile:${id}`);
      return;
    }
    try {
      if (decision.delayMs)
        await new Promise((resolve) => setTimeout(resolve, decision.delayMs));
      const previousTabs = new Map<
        number,
        Map<string, { ordinal: number; url: string; title: string }>
      >();
      for (const space of this.spaces.snapshot()) {
        if (space.chromeId !== id) continue;
        previousTabs.set(space.id, new Map(this.spaceTabs.get(space.id) ?? []));
        this.spaceTabs.delete(space.id);
      }
      for (const [targetId, chromeId] of [...this.targetChrome])
        if (chromeId === id) this.targetChrome.delete(targetId);
      instance.closing = true;
      await instance.chrome.bridge
        .call("Browser.close", {}, undefined, 1_000)
        .catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
      await instance.chrome.close().catch(() => {});
      instance.watchdog?.stop();
      const next = await this.launchProfileInstance(id, instance.profileName);
      next.closing = false;
      next.policy = instance.policy;
      next.supervisor = instance.supervisor;
      next.supervisor.markUp();
      const recoveredFrom: Record<string, string> = {};
      // Recreate this instance's spaces from their known tabs.
      for (const [targetId, chromeId] of [...this.targetChrome])
        if (chromeId === id) this.targetChrome.delete(targetId);
      for (const space of this.spaces.snapshot()) {
        if (space.chromeId !== id) continue;
        this.spaceTabs.delete(space.id);
        const oldTabs = previousTabs.get(space.id) ?? new Map();
        const newTabs = new Map<
          string,
          { ordinal: number; url: string; title: string }
        >();
        let active: string | undefined;
        for (const [oldTarget, tab] of oldTabs) {
          this.targetChrome.delete(oldTarget);
          try {
            const created = await next.chrome.bridge.call(
              "Target.createTarget",
              { url: tab.url || "about:blank" },
              undefined,
              10_000,
            );
            if (created?.targetId) {
              this.targetChrome.set(created.targetId, id);
              recoveredFrom[oldTarget] = created.targetId;
              newTabs.set(created.targetId, tab);
              if (this.active.get(space.id) === oldTarget)
                active = created.targetId;
            }
          } catch {}
        }
        if (newTabs.size) this.spaceTabs.set(space.id, newTabs);
        for (const spaceItem of this.spaces.snapshot()) {
          if (spaceItem.chromeId !== id) continue;
          const event = {
            method: "Ego.hostRestarted",
            params: {
              generation: this.generation,
              hostInstanceId: this.instanceId,
              recoveredFrom,
              chromeId: id,
              spaceId: spaceItem.id,
            },
          };
          for (const client of this.clients)
            this.send(client, { event, spaceId: spaceItem.id });
        }
        if (active) {
          this.active.set(space.id, active);
          await next.chrome.bridge
            .call("Target.activateTarget", { targetId: active })
            .catch(() => {});
        }
        this.epochs.set(space.id, (this.epochs.get(space.id) ?? 0) + 1);
      }
      await this.supervisorAudit("restart", `profile:${id}`);
      this.persistSoon();
    } catch (error) {
      instance.state = "down";
      await new SupervisorLog(this.directory).append({
        event: "giveup",
        reason: "profile_restart_failed",
        chromeId: id,
        error: String((error as Error)?.message ?? error).slice(0, 300),
      });
      this.persistSoon();
    }
  }

  private async profileCreate(name: string) {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    return createProfile(name);
  }

  private async profileDelete(id: string) {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    if (id === DEFAULT_PROFILE || id === "Default")
      throw egoError("EGO_POLICY_DENIED", "default profile cannot be deleted");
    const chromeId = this.profileChrome.get(id) ?? id;
    const instance = this.chromes.get(chromeId) ?? this.instanceFor(id);
    for (const space of this.spaces.snapshot()) {
      if (space.profileId !== id) continue;
      await this.locks?.releaseSpace(space.id);
      if (instance)
        await this.chromeContext.run(
          { chrome: instance.chrome, chromeId },
          () => this.closeSpace(space.id),
        );
      else await this.closeSpace(space.id);
    }
    await this.stopProfileInstance(id);
    const dataDir = joinPath(profileDir(id), "data");
    const lockCleared = await clearStaleSingleton(dataDir).catch(() => false);
    if (!lockCleared) {
      const lock = await lstat(joinPath(dataDir, "SingletonLock")).catch(
        () => undefined,
      );
      if (lock)
        throw egoError(
          "EGO_PROFILE_IN_USE",
          `profile ${id} is still locked by a live Chrome process`,
        );
    }
    const moved = await markProfileDeleting(id);
    await clearStaleSingleton(joinPath(moved.movedTo, "data")).catch(
      () => false,
    );
    await removeProfileDir(moved.movedTo);
    this.persistSoon();
    return { deleted: id };
  }

  async profileRestart(id: string): Promise<{ restarted: boolean }> {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    await this.restartProfileInstance(id);
    return { restarted: this.chromes.get(id)?.state === "up" };
  }

  quotaReport(spaceId: number) {
    const space = this.spaces.require(spaceId, false);
    const memorySource = this.memorySource.get(spaceId);
    return {
      tabs: this.spaceTabs.get(spaceId)?.size ?? 0,
      memoryBytes: this.memoryBytes.get(spaceId) ?? 0,
      ...(memorySource ? { memorySource } : {}),
      downloadBytes: this.downloadBytes.get(spaceId) ?? 0,
      limits: space.quota,
      state: this.quotaStateFor(space),
    };
  }

  queueStats(): { heavy: SemaphoreStats } {
    return {
      heavy: this.heavySemaphore.stats(),
    };
  }

  enqueue(client: Client, request: any) {
    if (request.method === "cancel") return this.cancelRequest(client, request);
    const spaceId =
      typeof request.spaceId === "number" ? request.spaceId : null;
    // A workspace lock waiting on `waitMs` must not stall the control lane:
    // the peer's release/renew would queue behind the wait and never unblock it.
    // Acquires for one lock name share a lane; release and renew stay on control.
    const lockLane =
      request.method === "workspaceLockAcquire"
        ? `workspace-lock:${String(request.args?.[0] ?? "")}`
        : null;
    const globalMode = process.env.EGO_QUEUE_MODE === "global";
    const cdpMethod =
      request.method === "cdp" ? String(request.args?.[0]?.method ?? "") : "";
    const cdpDomain = cdpMethod.includes(".") ? cdpMethod.split(".")[0] : "";
    const isUrgentDialog =
      request.method === "cdp" && cdpMethod === "Page.handleJavaScriptDialog";
    const isUnsupportedCdpDomain =
      request.method === "cdp" &&
      Boolean(cdpMethod) &&
      !cdpMethod.startsWith("Target.") &&
      !cdpMethod.startsWith("Browser.") &&
      !sessionDomains.has(cdpDomain);
    const isWaitForHandoff = request.method === "waitForHandoff";
    const isSpaceControl = [
      "handOffTaskSpace",
      "completeTaskSpace",
      "closeTaskSpace",
    ].includes(request.method);
    const control =
      !isWaitForHandoff &&
      (globalMode ||
        (spaceId === null && !lockLane) ||
        isSpaceControl ||
        [
          "hello",
          "stop",
          "listTaskSpaces",
          "createTaskSpace",
          "getOverlayCapabilities",
          "getOverlayState",
          "agentOverlayHint",
          "issueControlNonce",
          "controlTask",
        ].includes(request.method));
    const record = this.trackRequest(client, request, spaceId);
    const queuedAt = Date.now();
    const progress = setInterval(() => {
      if (record.started || record.cancelled) return;
      this.send(client, {
        progress: request.id,
        spaceId,
        waitMs: Date.now() - queuedAt,
      });
    }, 5_000);
    progress.unref?.();
    let cancelReject: ((error: any) => void) | undefined;
    const cancelled = new Promise((_, reject) => {
      cancelReject = reject;
    });
    record.reject = (error) => cancelReject?.(error);
    cancelled.catch(() => {});

    const runDispatched = async () => {
      clearInterval(progress);
      if (record.cancelled)
        throw Object.assign(new Error("request cancelled while queued"), {
          error_code: "EGO_CANCELLED",
        });
      record.started = true;
      const timeoutMs = this.requestTimeout(request);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          record.abort?.();
          reject(
            Object.assign(new Error(`request timed out after ${timeoutMs}ms`), {
              error_code: "EGO_OPERATION_FAILED",
            }),
          );
        }, timeoutMs);
      });
      try {
        return await Promise.race([
          this.dispatch(client, request),
          cancelled,
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        this.untrackRequest(client, request.id);
      }
    };

    // Per-space RWLock + priority scheduling for all normal space-scoped calls
    // (including `snapshot` and `cdp`, except urgent dialog dismissal and
    // fast-fail unsupported CDP domains so modal alerts never deadlock).
    if (
      !globalMode &&
      spaceId !== null &&
      !lockLane &&
      !control &&
      !isUrgentDialog &&
      !isUnsupportedCdpDomain &&
      !isWaitForHandoff
    ) {
      const kind = classifySpaceRequest(request);
      const priority = resolveRequestPriority(request, request.args?.[0]);
      return this.spaceScheduler
        .schedule(
          `space:${spaceId}`,
          {
            kind,
            priority,
            onCancelHook: (cancelFn) => {
              record.cancelQueued = cancelFn;
            },
          },
          runDispatched,
        )
        .finally(() => {
          clearInterval(progress);
          this.untrackRequest(client, request.id);
          this.persistSoon();
        });
    }

    if (
      isWaitForHandoff ||
      (!globalMode && (isUrgentDialog || isUnsupportedCdpDomain))
    ) {
      return runDispatched().finally(() => {
        clearInterval(progress);
        this.untrackRequest(client, request.id);
        this.persistSoon();
      });
    }

    const laneKey = control ? "control" : (lockLane ?? `space:${spaceId}`);
    const tail = control
      ? this.controlTail
      : (this.lanes.get(laneKey) ?? Promise.resolve());
    const job = tail
      .catch(() => {})
      .then(runDispatched)
      .finally(() => {
        clearInterval(progress);
        this.untrackRequest(client, request.id);
        this.persistSoon();
      });
    if (!["cdp", "snapshot"].includes(request.method)) {
      const settled = job.catch(() => {});
      if (control) this.controlTail = settled;
      else this.lanes.set(laneKey, settled);
    }
    return job;
  }

  private requestTimeout(request: any): number {
    if (request.method === "waitForHandoff") {
      const payload =
        request.args?.[0] && typeof request.args[0] === "object"
          ? request.args[0]
          : undefined;
      const targetSpaceId =
        typeof payload?.spaceId === "number"
          ? payload.spaceId
          : typeof request.spaceId === "number"
            ? request.spaceId
            : null;
      const effectiveTimeoutMs = this.resolveWaitForHandoffTimeoutMs(
        targetSpaceId,
        payload,
      );
      return Math.min(MAX_TIMEOUT_MS, effectiveTimeoutMs + 10_000);
    }
    const params = request.args?.[0];
    if (
      request.method === "cdp" &&
      ["Page.captureScreenshot", "Page.printToPDF"].includes(params?.method)
    )
      return 60_000;
    return 29_000;
  }

  private trackRequest(client: Client, request: any, spaceId: number | null) {
    let map = this.inflight.get(client);
    if (!map) {
      map = new Map();
      this.inflight.set(client, map);
    }
    const record: {
      cancelled: boolean;
      started: boolean;
      abort?: () => void;
      reject?: (error: any) => void;
      cancelQueued?: (error?: Error) => void;
      method: string;
      spaceId: number | null;
    } = {
      cancelled: false,
      started: false,
      method: request.method,
      spaceId,
    };
    map.set(request.id, record);
    if (
      request.method === "cdp" &&
      request.args?.[0]?.method === "Page.navigate"
    ) {
      const params = request.args[0];
      record.abort = () => {
        if (params.sessionId)
          void this.chrome.bridge
            .call("Page.stopLoading", {}, params.sessionId)
            .catch(() => {});
      };
    }
    return record;
  }
  private untrackRequest(client: Client, id: number) {
    this.inflight.get(client)?.delete(id);
  }
  private cancelRequest(client: Client, request: any) {
    const id = Number(request.args?.[0]);
    const record = this.inflight.get(client)?.get(id);
    if (!record) return { cancelled: false };
    record.cancelled = true;
    record.abort?.();
    if (record.started) {
      record.reject?.(
        Object.assign(new Error("request cancelled"), {
          error_code: "EGO_CANCELLED",
        }),
      );
    } else {
      record.cancelQueued?.(
        Object.assign(new Error("request cancelled while queued"), {
          error_code: "EGO_CANCELLED",
        }),
      );
    }
    return { cancelled: true };
  }
  /** Storage-state bundles obey the rollback flag and the strict policy. */
  private storageStateStore(): StorageStateBundleStore {
    if (process.env.EGO_STORAGE_STATE === "0")
      throw egoError("EGO_UNSUPPORTED", "storage state bundles are disabled");
    if (this.policy.tier === "strict")
      throw egoError(
        "EGO_POLICY_DENIED",
        "storage state export/import is denied by the security policy",
      );
    if (!this.storageBundles)
      throw egoError(
        "EGO_UNSUPPORTED",
        "storage state bundles are unavailable",
      );
    return this.storageBundles;
  }

  private canonicalOrigins(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string"))
      invalid("origins must be an array of origin strings");
    const origins: string[] = [];
    for (const item of raw as string[]) {
      try {
        origins.push(originKey(item));
      } catch {
        invalid(`invalid storage-state origin: ${item}`);
      }
    }
    return [...new Set(origins)];
  }

  private async evaluateValue(sessionId: string, expression: string) {
    const response = await this.chrome.bridge.call(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    return response?.result?.value;
  }

  /** Page tabs of this space grouped by their current document origin. */
  private async pageOriginSessions(
    spaceId: number,
  ): Promise<Map<string, string[]>> {
    const byOrigin = new Map<string, string[]>();
    const tabs = (await this.targetsFor(spaceId)).filter(
      (target: any) => target.type === "page",
    );
    for (const tab of tabs) {
      try {
        const sessionId = await this.attachAx(tab.targetId);
        const origin = await this.evaluateValue(sessionId, "location.origin");
        if (typeof origin !== "string") continue;
        const key = originKey(origin);
        const sessions = byOrigin.get(key) ?? [];
        sessions.push(sessionId);
        byOrigin.set(key, sessions);
      } catch {
        // A tab that is closing or has an opaque origin has nothing to copy.
      }
    }
    return byOrigin;
  }

  private async readOriginStorage(
    sessionId: string,
  ): Promise<{ localStorage: StorageItem[]; sessionStorage: StorageItem[] }> {
    const read = async (kind: "localStorage" | "sessionStorage") => {
      const value = await this.evaluateValue(
        sessionId,
        `(() => { try { return Object.entries(window.${kind}); } catch { return []; } })()`,
      );
      if (!Array.isArray(value)) return [];
      return value.flatMap((pair: unknown) =>
        Array.isArray(pair) &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string"
          ? [{ name: pair[0] as string, value: pair[1] as string }]
          : [],
      );
    };
    return {
      localStorage: await read("localStorage"),
      sessionStorage: await read("sessionStorage"),
    };
  }

  private async writeOriginStorage(
    sessionId: string,
    kind: "localStorage" | "sessionStorage",
    items: StorageItem[],
    merge: boolean,
  ): Promise<void> {
    const pairs = JSON.stringify(items.map((item) => [item.name, item.value]));
    await this.chrome.bridge.call(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const storage = window.${kind};
          ${merge ? "" : "storage.clear();"}
          const data = ${pairs};
          for (const [key, value] of data) storage.setItem(key, value);
          return data.length;
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
  }

  private withHeavySlot<T>(
    options: AcquireOptions,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.heavySemaphore.run(fn, options);
  }
  private async dispatch(client: Client, request: any): Promise<any> {
    const space =
      typeof request.spaceId === "number"
        ? (() => {
            try {
              return this.spaces.require(request.spaceId, false);
            } catch {
              // Space-scoped handlers in dispatchInner() enforce spaces.require();
              // global methods like listTaskSpaces must still succeed after closeTaskSpace().
              return undefined;
            }
          })()
        : undefined;
    if (space?.isolation === "profile") {
      const instance = this.chromes.get(space.chromeId ?? "");
      this.checkInstanceLiveness(space.chromeId ?? "", instance);
      if (!instance || instance.state !== "up")
        throw egoError(
          "EGO_INSTANCE_DOWN",
          `Chrome profile instance is unavailable: ${space.chromeId ?? "unknown"}`,
        );
      if (
        instance.chrome.process.exitCode !== null ||
        instance.chrome.process.signalCode !== null
      ) {
        void this.restartProfileInstance(space.chromeId!).catch(() => {});
        throw egoError(
          "EGO_INSTANCE_DOWN",
          `Chrome profile instance is restarting: ${space.chromeId}`,
        );
      }
      instance.lastUsed = Date.now();
      return this.chromeContext.run(
        { chrome: instance.chrome, chromeId: space.chromeId! },
        () => this.dispatchInner(client, request, space),
      );
    }
    return this.dispatchInner(client, request, space);
  }

  private async dispatchInner(
    client: Client,
    request: any,
    space?: any,
  ): Promise<any> {
    if (
      this.recovering &&
      !["hello", "stop"].includes(request.method) &&
      !(request.method === "listTaskSpaces")
    )
      await this.waitForRecovery();
    if (
      typeof request.spaceId === "number" &&
      this.locks &&
      space?.bundleId &&
      process.env.EGO_ACCOUNT_LOCK !== "off" &&
      ![
        "releaseAccountLock",
        "closeTaskSpace",
        "completeTaskSpace",
        "waitForHandoff",
        "listTaskSpaces",
      ].includes(request.method)
    ) {
      await this.locks.verify(request.spaceId, space.lockIds ?? []);
      await this.locks.touchSpace(request.spaceId);
    }
    if (client.socket.destroyed)
      throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
    const { method, spaceId, args = [] } = request;
    switch (method) {
      case "hello":
        return {
          instanceId: this.instanceId,
          hostVersion: HOST_VERSION,
          startedAt: this.startedAt,
          headless: this.chrome.headless,
          ownedProcess: this.defaultChrome.ownedProcess !== false,
          overlayProtocol: OVERLAY_PROTOCOL_VERSION,
          overlayBackend: this.overlayMachine.getCapabilities().backend,
          generation: this.generation,
          recovering: Boolean(this.recovering),
          recoveryKey: this.recoveryKey,
          recoveredFrom: this.recoveredFrom,
          chromeBinary: this.chrome.binary,
          chromeChannel: classifyChromeBinary(
            this.chrome.binary,
            this.chromeVersion?.version,
          ),
          queues: this.queueStats(),
          ...(this.chromeVersion ? { chromeVersion: this.chromeVersion } : {}),
        };
      case "queueStats":
        return this.queueStats();
      case "setTheme": {
        const mode = args[0];
        if (!isThemeMode(mode)) invalid("Theme must be system, light or dark");
        return await this.applyTheme(mode);
      }
      case "dialogs":
        return { dialogs: this.dialogHistory.slice(-20) };
      case "downloadStats":
        return {
          total: this.downloadTotal,
          denied: this.downloadDenied,
        };
      case "mcpAudit": {
        const payload = args[0] ?? {};
        const tool = String(payload.tool ?? "");
        const kind = String(payload.kind ?? "call");
        if (!/^[a-z_]+$/.test(tool) || tool.length > 64)
          invalid("mcpAudit requires a valid tool name");
        if (!/^[\w.-]+$/.test(kind) || kind.length > 64)
          invalid("mcpAudit requires a valid kind");
        const params =
          payload.params && typeof payload.params === "object"
            ? payload.params
            : {};
        if (Buffer.byteLength(JSON.stringify(params), "utf8") > 16 * 1024)
          invalid("mcpAudit params are too large");
        const clientInfo =
          payload.clientInfo && typeof payload.clientInfo === "object"
            ? payload.clientInfo
            : undefined;
        await this.auditWrite({
          taskSpace: Number.isInteger(payload.taskSpace)
            ? payload.taskSpace
            : spaceId,
          action: `mcp:${tool}.${kind}`,
          ...(typeof payload.origin === "string"
            ? { origin: payload.origin }
            : {}),
          decision: payload.ok === false ? "deny" : "allow",
          result: {
            ok: payload.ok !== false,
            tool,
            kind,
            ...(clientInfo ? { clientInfo } : {}),
            params,
          },
        });
        return { ok: true };
      }
      case "profileCreate":
        return this.profileCreate(String(args[0] ?? ""));
      case "profileDelete":
        return this.profileDelete(String(args[0] ?? ""));
      case "profileRestart":
        return this.profileRestart(String(args[0] ?? ""));
      case "cookieBundleImport":
      case "cookieBundleExport":
      case "cookieBundleDelete":
        return handleCookieBundleRpc(
          {
            store: this.cookieStore,
            space: (id) => this.spaces.require(id ?? spaceId, false),
            cdpCall: (name, params) => this.chrome.bridge.call(name, params),
          },
          method,
          args,
        );
      case "storageStateExport":
      case "storageStateImport": {
        const handle =
          method === "storageStateExport"
            ? handleStorageStateExport
            : handleStorageStateImport;
        return handle(
          {
            store: this.storageStateStore(),
            space: () => this.spaces.require(spaceId),
            cdpCall: (name, params) => this.chrome.bridge.call(name, params),
            canonicalOrigins: (raw) => this.canonicalOrigins(raw),
            pageOriginSessions: () => this.pageOriginSessions(spaceId),
            readOriginStorage: (id) => this.readOriginStorage(id),
            writeOriginStorage: (...args) => this.writeOriginStorage(...args),
            auditWrite: (entry) => this.auditWrite(entry),
          },
          args,
        );
      }
      case "sessionStateHydrate":
      case "sessionStateCleanup":
      case "sessionStateReadCookies": {
        const ctx: SessionStateRpcContext = {
          policyTier: this.policy.tier,
          space: () => this.spaces.require(spaceId),
          cdpCall: (...args) => this.chrome.bridge.call(...args),
          targets: () => this.targetsFor(spaceId),
          touchTab: (id) => this.touchTab(id),
          attachAx: (id) => this.attachAx(id),
          auditWrite: (entry) => this.auditWrite(entry),
        };
        if (method === "sessionStateHydrate")
          return handleSessionStateHydrate(ctx, args);
        if (method === "sessionStateCleanup")
          return handleSessionStateCleanup(ctx, args);
        return handleSessionStateReadCookies(ctx);
      }
      case "acquireAccountLock": {
        if (!this.locks)
          throw egoError("EGO_OPERATION_FAILED", "locks unavailable");
        const payload = args[0] ?? {};
        const lock = await this.locks.acquire(
          String(payload.origin ?? ""),
          String(payload.account ?? ""),
          {
            ...(typeof payload.spaceId === "number"
              ? { spaceId: payload.spaceId }
              : {}),
            ...(payload.ttlMs ? { ttlMs: Number(payload.ttlMs) } : {}),
            ...(payload.waitMs ? { waitMs: Number(payload.waitMs) } : {}),
          },
        );
        return {
          ...lock,
          accountHash: accountKey(payload.origin ?? "", payload.account ?? ""),
        };
      }
      case "renewAccountLock":
        if (!this.locks)
          throw egoError("EGO_OPERATION_FAILED", "locks unavailable");
        return this.locks.renew(String(args[0] ?? ""));
      case "releaseAccountLock":
        return (
          this.locks?.release(String(args[0] ?? "")) ?? { released: false }
        );
      case "workspaceLockAcquire": {
        if (!this.workspaceLocks)
          throw egoError("EGO_OPERATION_FAILED", "workspace locks unavailable");
        const payload = args[1] ?? {};
        return this.workspaceLocks.acquire(String(args[0] ?? ""), {
          ...(typeof payload.ttlMs === "number"
            ? { ttlMs: Number(payload.ttlMs) }
            : {}),
          ...(typeof payload.waitMs === "number"
            ? { waitMs: Number(payload.waitMs) }
            : {}),
        });
      }
      case "workspaceLockRenew":
        if (!this.workspaceLocks)
          throw egoError("EGO_OPERATION_FAILED", "workspace locks unavailable");
        return this.workspaceLocks.renew(
          String(args[0] ?? ""),
          typeof args[1] === "number" ? args[1] : undefined,
        );
      case "workspaceLockRelease":
        return (
          this.workspaceLocks?.release(String(args[0] ?? "")) ?? {
            released: false,
          }
        );
      case "workspaceLockList":
        return { locks: (await this.workspaceLocks?.list()) ?? [] };
      case "actionGate": {
        const action = String(args[0] ?? "");
        await this.requireAction(
          spaceId,
          action,
          typeof args[1] === "string" ? args[1] : undefined,
        );
        return { decision: "allow", action };
      }
      case "markTaint": {
        this.markTaint(spaceId);
        return { tainted: true };
      }
      case "quota": {
        const id = typeof args[0] === "number" ? args[0] : spaceId;
        if (typeof id !== "number") invalid("quota requires a space id");
        return this.quotaReport(id);
      }
      case "cancel":
        return this.cancelRequest(client, request);
      case "networkBodyAudit": {
        const payload = args[0] ?? {};
        const requestId = String(payload.requestId ?? "");
        if (!requestId || requestId.length > 200)
          invalid("networkBodyAudit requires a requestId");
        const size = Number(payload.size);
        const sha256 = String(payload.sha256 ?? "");
        if (!Number.isFinite(size) || size < 0 || size > 1024 * 1024)
          invalid("networkBodyAudit size is invalid");
        if (!/^[0-9a-f]{64}$/.test(sha256))
          invalid("networkBodyAudit sha256 is invalid");
        await this.auditWrite({
          taskSpace: spaceId,
          action: "network.body",
          op: "network.body",
          ...(typeof payload.origin === "string"
            ? { origin: payload.origin }
            : {}),
          sha256,
          decision: "allow",
          result: { ok: true, size, requestId },
        });
        return { ok: true };
      }
      case "downloadInfo":
        return this.downloadInfo.get(spaceId) ?? null;
      case "listProfiles": {
        const profiles = [
          {
            id: "Default",
            name: "Isolated Linux sessions",
            isDefault: true,
            kind: "default",
            inUse: true,
            running: true,
          },
        ];
        if (this.profileIsolation) {
          const used = new Set(
            this.spaces
              .snapshot()
              .filter((space) => space.isolation === "profile")
              .map((space) => space.profileId),
          );
          for (const profile of await listProfileDirs()) {
            profiles.push({
              id: profile.id,
              name: profile.name,
              isDefault: false,
              kind: "profile",
              inUse: used.has(profile.id),
              running: this.chromes.get(profile.id)?.state === "up",
            } as any);
          }
        }
        return { profiles };
      }
      case "listTaskSpaces": {
        await this.syncBorrowedUserSpace();
        const result = await this.spaces.listTaskSpaces();
        return {
          ...result,
          quotas: Object.fromEntries(
            result.taskSpaces.map((space: any) => [
              space.id,
              this.quotaReport(space.id),
            ]),
          ),
          generation: this.generation,
          recoveryKey: this.recoveryKey,
          recoveredFrom: this.recoveredFrom,
          recovering: Boolean(this.recovering),
          degraded: Object.fromEntries(this.degradedSpaces),
        };
      }
      case "createTaskSpace": {
        let profileId = args[1];
        let options = args[2] ?? {};
        if (profileId && typeof profileId === "object") {
          options = profileId;
          profileId = undefined;
        }
        if (
          options?.persistAuth !== undefined &&
          options?.persistAuth !== false
        ) {
          resolvePersistAuthKey(args[0], options.persistAuth);
          this.requireSpaceAuthStore();
        }
        let isolation = options?.isolation ?? "ephemeral";
        if (
          this.defaultChrome.ownedProcess === false &&
          isolation !== "ephemeral"
        )
          throw egoError(
            "EGO_POLICY_DENIED",
            "Borrowed Dock Cairn requires an isolated task space",
          );
        let autoLock;
        if (
          options?.cookieBundleId &&
          this.cookieStore &&
          this.locks &&
          process.env.EGO_ACCOUNT_LOCK !== "off" &&
          process.env.EGO_COOKIE_BUNDLE !== "0"
        ) {
          const meta = await this.cookieStore.load(
            String(options.cookieBundleId),
          );
          if (meta.account) {
            autoLock = await this.locks.acquire(
              meta.origin ?? "",
              meta.account,
              { ttlMs: 120_000 },
            );
          }
        }
        if (
          isolation !== "ephemeral" &&
          isolation !== "shared" &&
          isolation !== "profile"
        )
          invalid("isolation must be ephemeral, shared or profile");
        if (isolation !== "ephemeral" && this.policy.tier === "strict") {
          await this.auditWrite({
            action: "isolation",
            decision: "deny",
            reason: "strict_tier",
            result: { ok: false, isolation: String(isolation) },
          });
          throw egoError(
            "EGO_POLICY_DENIED",
            "shared/profile isolation is not available in strict mode",
          );
        }
        const profileRequested = isolation === "profile";
        if (profileRequested && !this.profileIsolation) isolation = "shared";
        if (profileRequested && this.profileIsolation) {
          const targetProfile = String(
            options?.profileId ||
              (typeof profileId === "string" ? profileId : ""),
          );
          if (!targetProfile || targetProfile === "Default")
            invalid("profile isolation requires a profileId");
          if (
            this.spaces
              .snapshot()
              .some(
                (space) =>
                  space.isolation === "profile" &&
                  space.profileId === targetProfile,
              )
          )
            throw egoError(
              "EGO_PROFILE_IN_USE",
              `profile is already used by another task space: ${targetProfile}`,
            );
          const instance = await this.ensureProfileInstance(
            targetProfile,
            targetProfile,
          );
          const space = await this.spaces.createTaskSpace(
            args[0],
            targetProfile,
            {
              ...options,
              isolation: "profile",
              chromeId: targetProfile,
              profileId: targetProfile,
              profileName: targetProfile,
            },
          );
          try {
            await this.chromeContext.run(
              { chrome: instance.chrome, chromeId: targetProfile },
              async () => {
                await this.applySpacePolicy(space).catch(() => {});
                const created = await this.chrome.bridge.call(
                  "Target.createTarget",
                  { url: "about:blank" },
                );
                if (created?.targetId) {
                  this.targetChrome.set(created.targetId, targetProfile);
                  this.touchTab(created.targetId);
                }
                if (options?.cookieBundleId)
                  await this.injectCookieBundle(
                    space,
                    String(options.cookieBundleId),
                  );
                if (space.persistAuth)
                  await this.restoreSpaceAuth(space, created?.targetId);
              },
            );
          } catch (error) {
            await this.spaces.closeTaskSpace(space.id).catch(() => {});
            if (
              !this.spaces
                .snapshot()
                .some((item) => item.chromeId === targetProfile)
            ) {
              instance.watchdog?.stop();
              await instance.chrome.close().catch(() => {});
              this.chromes.delete(targetProfile);
            }
            throw error;
          }
          return space;
        }
        if (
          isolation === "shared" &&
          (process.env.EGO_ISOLATION_SHARED === "0" ||
            this.policy.tier === "strict")
        )
          throw egoError("EGO_POLICY_DENIED", "shared isolation is disabled");
        const space = await this.spaces.createTaskSpace(
          args[0],
          typeof profileId === "string" ? profileId : undefined,
          { ...options, isolation },
        );
        if (autoLock) {
          this.locks?.bind(autoLock.lockId, space.id);
          space.lockIds.push(autoLock.lockId);
        }
        let nativeBridge: ShellControlBridge | undefined;
        try {
          await this.applySpacePolicy(space);
          const deferInitialTab =
            space.isolation === "shared" && options?.deferInitialTab === true;
          let initialTargetId: string | undefined;
          nativeBridge =
            this.chrome.shellMode === "native"
              ? await this.getShellBridge()
              : undefined;
          if (!deferInitialTab) {
            if (nativeBridge?.isConnected()) {
              const created = await this.createBrowserTabTarget(
                space,
                "about:blank",
              );
              initialTargetId = created.targetId;
            } else {
              const created = await this.chrome.bridge.call(
                "Target.createTarget",
                {
                  url: "about:blank",
                  ...(space.isolation === "shared"
                    ? {}
                    : { browserContextId: space.browserContextId }),
                },
              );
              initialTargetId = created?.targetId;
              if (space.isolation === "shared" && created?.targetId)
                this.tabOwner.set(created.targetId, space.id);
              this.touchTab(created?.targetId);
            }
          }
          if (nativeBridge?.isConnected()) {
            void nativeBridge
              .setSpaceState({
                spaceId: String(space.id),
                name: space.name,
                status: "idle",
              })
              .catch(() => {});
          }
          if (options?.cookieBundleId)
            await this.injectCookieBundle(
              space,
              String(options.cookieBundleId),
            );
          if (space.persistAuth)
            await this.restoreSpaceAuth(space, initialTargetId);
        } catch (error) {
          if (autoLock)
            await this.locks?.release(autoLock.lockId).catch(() => {});
          if (nativeBridge?.isConnected()) {
            await nativeBridge
              .closeSpace({ spaceId: String(space.id) })
              .catch(() => {});
          }
          await this.spaces.closeTaskSpace(space.id).catch(() => {});
          throw error;
        }
        this.overlayMachine.grantLease(space.id, {
          title: space.name,
          ownership: "agent",
          state: "planning",
        });
        return space;
      }
      case "claimTaskSpace": {
        if (
          args[0] === BORROWED_USER_SPACE_ID &&
          this.defaultChrome.ownedProcess === false
        ) {
          if (this.policy.tier === "strict") {
            await this.auditWrite({
              action: "isolation",
              decision: "deny",
              reason: "strict_tier",
              result: {
                ok: false,
                isolation: "shared",
                target: "borrowed-user",
              },
            });
            throw egoError(
              "EGO_POLICY_DENIED",
              "claiming borrowed Dock user tabs is not available in strict mode",
            );
          }
          const userTargets = await this.syncBorrowedUserSpace();
          for (const target of userTargets) {
            this.targets.set(target.targetId, target);
            this.tabOwner.set(target.targetId, BORROWED_USER_SPACE_ID);
            this.borrowedUserTargetIds.add(target.targetId);
          }
        }
        await this.dismissHandoffOnTakeover(args[0]);
        await this.captureFocusedTarget(args[0]);
        await this.locks?.setSpaceTtl(args[0], 120_000);
        const claimed = this.spaces.claimTaskSpace(args[0], args[1]);
        this.overlayMachine.grantLease(claimed.id, {
          title: claimed.name,
          ownership: claimed.id === BORROWED_USER_SPACE_ID ? "user" : "agent",
          state: "planning",
        });
        return claimed;
      }
      case "takeOverTaskSpace": {
        const existingSpace = this.spaces.require(spaceId, false);
        if (existingSpace.ownership !== "user") {
          await this.dismissHandoffOnTakeover(spaceId);
        }
        await this.captureFocusedTarget(spaceId);
        const takeoverMsg = this.spaces.takeOverTaskSpace(spaceId);
        if (this.shellBridge?.isConnected()) {
          void this.shellBridge
            .setHandOff({ spaceId: String(spaceId), active: false })
            .catch(() => {});
          void this.shellBridge
            .setSpaceState({
              spaceId: String(spaceId),
              name: existingSpace.name,
              status: "idle",
            })
            .catch(() => {});
        }
        return takeoverMsg;
      }
      case "checkTaskSpaceCompletion": {
        this.spaces.require(spaceId);
        if (this.chrome.headless)
          throw egoError(
            "EGO_OPERATION_FAILED",
            "User handoff requires a headed Linux host",
          );
        return {};
      }
      case "listTabs": {
        const tabs = (await this.targetsFor(spaceId)).filter(
          (target: any) => target.type === "page",
        );
        return {
          tabs: tabs.map((t: any, index: number) => ({
            ...t,
            index,
            active:
              t.targetId === (this.active.get(spaceId) ?? tabs[0]?.targetId),
          })),
        };
      }
      case "createTab": {
        const space = this.spaces.require(spaceId);
        if (typeof args[0] !== "string") invalid("Tab URL must be a string");
        await this.enforceQuota(spaceId, "tabs");
        return this.createBrowserTabTarget(space, args[0]);
      }
      case "openAppWindow": {
        const space = this.spaces.require(spaceId);
        if (typeof args[0] !== "string" || !isSafeWindowUrl(args[0])) {
          invalid(
            "App window URL must use http://, https://, file://, or about:blank",
          );
        }
        const url = args[0];
        await this.enforceQuota(spaceId, "tabs");
        if (
          !this.chrome.headless &&
          this.chrome.profileDir &&
          space.isolation === "shared"
        ) {
          const appTarget = await this.openSharedAppTarget(url);
          if (appTarget) {
            this.tabOwner.set(appTarget.targetId, spaceId);
            this.active.set(spaceId, appTarget.targetId);
            this.touchTab(appTarget.targetId);
            this.noteTarget(appTarget.info);
            void this.attachAx(appTarget.targetId).catch(() => {});
            this.persistSoon();
            return { targetId: appTarget.targetId, mode: "app" };
          }
        }
        const result = await this.createBrowserTabTarget(space, url);
        return { targetId: result.targetId, mode: "browser" };
      }
      case "getOverlayCapabilities":
        return this.overlayMachine.getCapabilities();
      case "getOverlayState": {
        const targetSpaceId = typeof args[0] === "number" ? args[0] : spaceId;
        if (typeof targetSpaceId !== "number") {
          invalid("getOverlayState requires a spaceId");
        }
        return this.overlayMachine.getState(targetSpaceId);
      }
      case "agentOverlayHint": {
        const hint = args[0] as AgentOverlayHintParams;
        if (!hint || typeof hint !== "object") {
          invalid("agentOverlayHint requires an object");
        }
        const hintSpaceId =
          typeof hint.spaceId === "number" ? hint.spaceId : spaceId;
        if (typeof hintSpaceId !== "number") {
          invalid("agentOverlayHint requires a spaceId");
        }
        const res = this.overlayMachine.applyHint({
          ...hint,
          spaceId: hintSpaceId,
        });
        if (res.accepted && overlayFallbackEnabled()) {
          void this.pushFallbackOverlay(hintSpaceId, hint.targetId).catch(
            () => {},
          );
        }
        return {
          accepted: res.accepted,
          reason: res.reason,
          state: res.snapshot,
        };
      }
      case "issueControlNonce": {
        const targetSpaceId = typeof args[0] === "number" ? args[0] : spaceId;
        if (typeof targetSpaceId !== "number") {
          invalid("issueControlNonce requires a spaceId");
        }
        const opts = (args[1] ?? {}) as {
          command?: AgentOverlayCommand;
          ttlMs?: number;
        };
        return this.overlayMachine.issueControlNonce(targetSpaceId, opts);
      }
      case "controlTask": {
        const raw = args[0] as ControlTaskParams;
        if (!raw || typeof raw !== "object") {
          invalid("controlTask requires a params object");
        }
        const targetSpaceId =
          typeof raw.spaceId === "number" ? raw.spaceId : spaceId;
        if (typeof targetSpaceId !== "number") {
          invalid("controlTask requires a spaceId");
        }
        const hasNonceField =
          Object.hasOwn(raw, "capabilityNonce") &&
          raw.capabilityNonce !== undefined;
        const trustedDirect = !hasNonceField;
        const result = this.overlayMachine.controlTask(
          { ...raw, spaceId: targetSpaceId },
          { trustedDirect },
        );
        if (result.ok) {
          if (raw.command === "takeover" || raw.command === "stop") {
            this.epochs.set(
              targetSpaceId,
              (this.epochs.get(targetSpaceId) ?? 0) + 1,
            );
          }
          if (raw.command === "takeover") {
            try {
              this.spaces.handOffTaskSpace(targetSpaceId);
            } catch {}
            void this.pushFallbackOverlay(targetSpaceId).catch(() => {});
          } else if (raw.command === "pause") {
            void this.pushFallbackOverlay(targetSpaceId).catch(() => {});
          } else if (raw.command === "resume") {
            try {
              this.spaces.setOwnership(targetSpaceId, "agent");
            } catch {}
            void this.pushFallbackOverlay(targetSpaceId).catch(() => {});
          } else if (raw.command === "stop") {
            void this.teardownFallbackOverlay(targetSpaceId).catch(() => {});
            if (result.releaseClaim) {
              for (const [tid, ownerId] of this.tabOwner) {
                if (ownerId === targetSpaceId) this.tabOwner.delete(tid);
              }
              this.spaceTabs.delete(targetSpaceId);
              this.active.delete(targetSpaceId);
              try {
                this.spaces.setOwnership(targetSpaceId, "user");
              } catch {}
            }
          }
        }
        return result;
      }
      case "cdp": {
        const epoch = this.epochs.get(spaceId) ?? 0;
        const cdpMethod = String(args[0]?.method ?? "");
        if (cdpMethod.startsWith("Cairn.")) {
          throw egoError(
            "EGO_POLICY_DENIED",
            "Private Cairn.* methods cannot be forwarded to renderer CDP",
          );
        }
        this.assertTargetNotQuarantined(args[0]?.params?.targetId);
        if (
          typeof spaceId === "number" &&
          !this.overlayMachine.canDispatchAgentInput(spaceId) &&
          (cdpMethod.startsWith("Input.") ||
            cdpMethod === "Page.navigate" ||
            cdpMethod === "DOM.focus")
        ) {
          throw egoError(
            "EGO_TASK_SPACE_USER_IN_CONTROL",
            "Agent control is paused, waiting for user, or stopped",
          );
        }
        if (cdpMethod === "Page.navigate")
          await this.requireAction(spaceId, "navigate", args[0]?.params?.url);
        const heavy = ["Page.captureScreenshot", "Page.printToPDF"].includes(
          cdpMethod,
        );
        const isMutatingInput =
          cdpMethod.startsWith("Input.") ||
          cdpMethod === "Page.navigate" ||
          cdpMethod === "DOM.focus";
        const sessionTargetId =
          typeof args[0]?.sessionId === "string"
            ? client.sessions.get(args[0].sessionId)?.targetId
            : undefined;
        const captureTargetId =
          sessionTargetId ??
          (typeof spaceId === "number" ? this.active.get(spaceId) : undefined);
        const runCdpRaw = async () => {
          if (
            typeof spaceId === "number" &&
            isMutatingInput &&
            !this.overlayMachine.canDispatchAgentInput(spaceId)
          ) {
            throw egoError(
              "EGO_TASK_SPACE_USER_IN_CONTROL",
              "Agent control is paused, waiting for user, or stopped",
            );
          }
          const result = await this.cdp(client, spaceId, args[0]);
          if (cdpMethod === "Network.getResponseBody") this.markTaint(spaceId);
          return result;
        };
        const runCdp =
          heavy &&
          captureTargetId &&
          this.overlayMountedTargets.has(captureTargetId)
            ? () =>
                this.withCaptureMutex(captureTargetId, () =>
                  runWithCleanOverlayCapture({
                    overlayActive: true,
                    hideAndVerify: () =>
                      this.setFallbackOverlayHidden(captureTargetId, true),
                    restore: async () => {
                      await this.setFallbackOverlayHidden(
                        captureTargetId,
                        false,
                      );
                    },
                    capture: runCdpRaw,
                  }),
                )
            : runCdpRaw;
        let result;
        if (heavy) {
          await this.enforceQuota(spaceId, "heavy");
          const priority = resolveRequestPriority(request, args[0]);
          const tenantId =
            typeof spaceId === "number" ? String(spaceId) : undefined;
          result = await this.withHeavySlot({ priority, tenantId }, runCdp);
        } else {
          result = await runCdp();
        }
        this.spaces.require(spaceId);
        if ((this.epochs.get(spaceId) ?? 0) !== epoch)
          throw egoError(
            "EGO_TASK_SPACE_INACTIVE",
            "Task control changed during the command",
          );
        return result;
      }
      case "snapshot": {
        await this.enforceQuota(spaceId, "heavy");
        this.markTaint(spaceId);
        const epoch = this.epochs.get(spaceId) ?? 0;
        const check = () => {
          this.spaces.require(spaceId);
          if ((this.epochs.get(spaceId) ?? 0) !== epoch)
            throw egoError(
              "EGO_TASK_SPACE_INACTIVE",
              "Task control changed during snapshot",
            );
          if (client.socket.destroyed)
            throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
        };
        const tabs = (await this.targetsFor(spaceId)).filter(
          (target: any) => target.type === "page",
        );
        const targetId = this.active.get(spaceId) ?? tabs[0]?.targetId;
        if (!targetId)
          throw egoError(
            "EGO_WEB_CONTENTS_UNAVAILABLE",
            "No page in task space",
          );
        if (!tabs.some((target: any) => target.targetId === targetId)) {
          await this.target(spaceId, targetId);
        }
        this.touchTab(targetId);
        check();
        const options = args[0] ?? {};
        const wantsDiff =
          options.diff === true && process.env.EGO_SNAPSHOT_DIFF !== "0";
        const snapshotWith = (
          sessionId: string,
          frames: SnapshotFrame[],
          diffInput?: any,
        ) =>
          new LinuxSnapshot(
            (method, params) => {
              check();
              return this.chrome.bridge.call(method, params, sessionId);
            },
            { axEnabled: true },
          ).snapshot(options, diffInput, frames);
        let sessionId = await this.attachAx(targetId);
        let diffInput: any;
        let diffKey: string | undefined;
        let startSeq = 0;
        if (wantsDiff) {
          await this.diffBaselineLoad;
          if (!this.pageEnabled.has(sessionId)) {
            await this.chrome.bridge
              .call("Page.enable", {}, sessionId)
              .catch(() => {});
            this.pageEnabled.add(sessionId);
          }
          const optionsKey = diffOptionsKey(options);
          diffKey = `${targetId}\u0000${optionsKey}`;
          startSeq = this.diffSeq.get(diffKey) ?? 0;
          let baseline = this.diffBaselines.get(diffKey);
          const meta = this.diffBaselineMeta.get(diffKey);
          if (
            baseline &&
            meta &&
            this.now() - meta.lastUsedAt > DEFAULT_DIFF_BASELINE_TTL_MS
          ) {
            this.diffBaselines.delete(diffKey);
            this.diffBaselineMeta.delete(diffKey);
            this.diffSeq.delete(diffKey);
            baseline = undefined;
            this.persistDiffBaselinesSoon();
          } else if (baseline && meta) {
            meta.lastUsedAt = this.now();
          }
          let documentKey = "";
          try {
            const { frameTree } = await this.chrome.bridge.call(
              "Page.getFrameTree",
              {},
              sessionId,
            );
            const frame = frameTree?.frame;
            if (frame) documentKey = `${frame.id}:${frame.loaderId ?? ""}`;
          } catch {}
          const hasOtherOptionsBaseline = [...this.diffBaselines.keys()].some(
            (key) => key.startsWith(`${targetId}\u0000`) && key !== diffKey,
          );
          diffInput = {
            baseline,
            hasOtherOptionsBaseline,
            optionsKey,
            documentKey,
            spaEpoch: this.spaEpoch.get(targetId) ?? 0,
          };
        }
        let result;
        const wantsFrames =
          options.mode !== undefined &&
          options.mode !== "legacy" &&
          options.scope !== "subtree" &&
          process.env.EGO_SNAPSHOT_PRUNE !== "0";
        let frameState: {
          frames: SnapshotFrame[];
          detach: () => Promise<void>;
        } = { frames: [], detach: async () => {} };
        if (wantsFrames) {
          frameState = await this.collectSnapshotFrames(
            targetId,
            sessionId,
            check,
          );
        }
        try {
          try {
            result = await snapshotWith(
              sessionId,
              frameState.frames,
              diffInput,
            );
          } catch (error) {
            if (!/session.*not found/i.test(error?.message ?? "")) throw error;
            await frameState.detach();
            this.axSessions.delete(targetId);
            this.axTargets.delete(sessionId);
            this.pageEnabled.delete(sessionId);
            check();
            sessionId = await this.attachAx(targetId);
            frameState = wantsFrames
              ? await this.collectSnapshotFrames(targetId, sessionId, check)
              : { frames: [], detach: async () => {} };
            result = await snapshotWith(
              sessionId,
              frameState.frames,
              diffInput,
            );
          }
        } finally {
          await frameState.detach();
        }
        check();
        if (wantsDiff && diffInput && diffKey) {
          // Seq CAS: a concurrent snapshot that committed first wins.
          if ((this.diffSeq.get(diffKey) ?? 0) === startSeq) {
            this.diffBaselines.set(
              diffKey,
              captureBaseline({
                seq: startSeq + 1,
                snapshotId: randomUUID(),
                optionsKey: diffInput.optionsKey,
                documentKey: diffInput.documentKey,
                spaEpoch: diffInput.spaEpoch,
                truncated: result.diffTruncated === true,
                nodes: result.diffNodes ?? [],
              }),
            );
            this.diffSeq.set(diffKey, startSeq + 1);
            this.diffBaselineMeta.set(diffKey, {
              lastUsedAt: this.now(),
              hostGeneration: this.generation,
            });
            this.persistDiffBaselinesSoon();
          }
          delete result.diffNodes;
          delete result.diffTruncated;
        }
        return result;
      }

      case "handOffTaskSpace": {
        const res = await this.beginSpaceHandOff(spaceId, args[0]);
        this.overlayMachine.setRiskState(spaceId, "none", "handoff_requested");
        const snap = this.overlayMachine.getState(spaceId);
        if (snap.authority !== "user") {
          this.overlayMachine.controlTask(
            {
              spaceId,
              leaseEpoch: snap.epoch,
              requestId: `handoff-${snap.epoch}-${snap.seq}`,
              command: "takeover",
            },
            { trustedDirect: true },
          );
        }
        return res;
      }
      case "waitForHandoff":
        return this.handleWaitForHandoff(client, request, spaceId, args[0]);
      case "spaceAuthSave":
        return this.saveSpaceAuth(spaceId);
      case "completeTaskSpace": {
        this.spaces.require(spaceId);
        if (this.chrome.headless)
          throw egoError(
            "EGO_OPERATION_FAILED",
            "User handoff requires a headed Linux host; start with EGO_LINUX_HEADLESS=0 and a display",
          );
        const completeOpts = args[0] ?? {};
        if (
          completeOpts !== undefined &&
          (!completeOpts ||
            typeof completeOpts !== "object" ||
            Array.isArray(completeOpts))
        ) {
          invalid("completeTaskSpace options must be an object");
        }
        if (completeOpts?.skipAuthSave !== true) {
          try {
            await this.saveSpaceAuth(spaceId);
          } catch (error: any) {
            await this.auditWrite({
              taskSpace: spaceId,
              action: "spaceAuth.save",
              decision: "deny",
              reason: String(error?.message ?? error),
              result: { ok: false, trigger: "completeTaskSpace" },
            });
          }
        }
        const tabs = await this.targetsFor(spaceId);
        const targetId =
          this.active.get(spaceId) ??
          tabs.find((t: any) => t.type === "page")?.targetId;
        if (targetId) {
          this.touchTab(targetId);
          await this.chrome.bridge.call("Target.activateTarget", { targetId });
        }
        await this.revoke(spaceId);
        const completed = await this.spaces.completeTaskSpace(spaceId);
        if (
          spaceId === BORROWED_USER_SPACE_ID &&
          this.defaultChrome.ownedProcess === false
        ) {
          for (const [targetId, ownerId] of this.tabOwner) {
            if (ownerId === spaceId) this.tabOwner.delete(targetId);
          }
        }
        return completed;
      }
      case "closeTaskSpace": {
        this.spaces.require(spaceId);
        const closeOpts = args[0] ?? {};
        if (
          closeOpts !== undefined &&
          (!closeOpts ||
            typeof closeOpts !== "object" ||
            Array.isArray(closeOpts))
        ) {
          invalid("closeTaskSpace options must be an object");
        }
        if (closeOpts?.skipAuthSave !== true) {
          try {
            await this.saveSpaceAuth(spaceId);
          } catch (error: any) {
            await this.auditWrite({
              taskSpace: spaceId,
              action: "spaceAuth.save",
              decision: "deny",
              reason: String(error?.message ?? error),
              result: { ok: false, trigger: "closeTaskSpace" },
            });
          }
        }
        await this.locks?.releaseSpace(spaceId);
        await this.revoke(spaceId);
        return this.closeSpace(spaceId);
      }
      case "openWindow":
        return this.openWindow(args[0]);
      default:
        invalid(`Unsupported Linux host operation: ${method}`);
    }
  }

  private requireSpaceAuthStore(): SpaceAuthStore {
    if (process.env.EGO_STORAGE_STATE === "0") {
      throw egoError("EGO_UNSUPPORTED", "storage state bundles are disabled");
    }
    if (this.policy.tier === "strict") {
      throw egoError(
        "EGO_POLICY_DENIED",
        "persistent space auth is denied by the security policy",
      );
    }
    if (!this.spaceAuthStore) {
      throw egoError("EGO_UNSUPPORTED", "persistent space auth is unavailable");
    }
    return this.spaceAuthStore;
  }

  private async withCaptureMutex<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.captureMutexes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.captureMutexes.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.captureMutexes.get(key) === chain) {
        this.captureMutexes.delete(key);
      }
    }
  }

  private async evaluateOnTargetSession(
    targetId: string,
    expression: string,
  ): Promise<any> {
    const { sessionId } = await this.chrome.bridge.call(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    try {
      const res = await this.chrome.bridge.call(
        "Runtime.evaluate",
        { expression, returnByValue: true, timeout: 500 },
        sessionId,
        750,
      );
      return res?.result?.value;
    } finally {
      await this.chrome.bridge
        .call("Target.detachFromTarget", { sessionId })
        .catch(() => {});
    }
  }

  private async setFallbackOverlayHidden(
    targetId: string,
    hidden: boolean,
  ): Promise<{ verified: boolean }> {
    try {
      const value = await this.evaluateOnTargetSession(
        targetId,
        buildAgentOverlaySetHiddenScript(hidden),
      );
      const verified =
        value && typeof value === "object"
          ? hidden
            ? value.hidden === true
            : true
          : false;
      return { verified };
    } catch {
      return { verified: false };
    }
  }

  private async pushFallbackOverlay(
    spaceId: number,
    explicitTargetId?: string,
  ): Promise<void> {
    if (this.chrome.headless || !overlayFallbackEnabled()) return;
    const space = this.spaces.snapshot().find((s) => s.id === spaceId);
    if (!space) return;
    if (
      this.defaultChrome.ownedProcess === false &&
      space.id === BORROWED_USER_SPACE_ID &&
      space.ownership !== "agent"
    ) {
      return;
    }
    const targetId =
      explicitTargetId ??
      this.active.get(spaceId) ??
      (await this.targetsFor(spaceId, false).catch(() => []))[0]?.targetId;
    if (!targetId || this.isQuarantinedTargetInfo({ targetId })) return;
    const snap = this.overlayMachine.getState(spaceId);
    await this.evaluateOnTargetSession(
      targetId,
      buildAgentOverlayFallbackScript(snap),
    );
    const latest = this.overlayMachine.getState(spaceId);
    if (
      !this.targets.has(targetId) ||
      this.isQuarantinedTargetInfo({ targetId }) ||
      latest.state === "idle" ||
      latest.state === "stopped"
    ) {
      this.overlayMountedTargets.delete(targetId);
    } else {
      this.overlayMountedTargets.add(targetId);
    }
  }

  private async teardownFallbackOverlay(spaceId: number): Promise<void> {
    const targets = await this.targetsFor(spaceId, false).catch(() => []);
    for (const target of targets) {
      if (!this.overlayMountedTargets.has(target.targetId)) continue;
      await this.evaluateOnTargetSession(
        target.targetId,
        buildAgentOverlayTeardownScript(),
      ).catch(() => {});
      this.overlayMountedTargets.delete(target.targetId);
    }
  }

  private async listBorrowedUserTargets(): Promise<any[]> {
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    const ephemeralContexts = new Set(
      this.spaces
        .snapshot()
        .filter((s) => s.isolation === "ephemeral" && s.browserContextId)
        .map((s) => s.browserContextId),
    );
    return (targetInfos ?? []).filter((target: any) => {
      if (this.isQuarantinedTargetInfo(target)) return false;
      if (target?.type !== "page" || !target?.targetId) return false;
      if (
        target.browserContextId &&
        ephemeralContexts.has(target.browserContextId)
      )
        return false;
      const owner = this.tabOwner.get(target.targetId);
      return owner === undefined || owner === BORROWED_USER_SPACE_ID;
    });
  }

  private async syncBorrowedUserSpace(): Promise<any[]> {
    if (this.defaultChrome.ownedProcess !== false) return [];
    const userTargets = await this.listBorrowedUserTargets();
    const existing = this.spaces
      .snapshot()
      .find((s) => s.id === BORROWED_USER_SPACE_ID);
    if (userTargets.length === 0) {
      if (existing && existing.ownership === "user") {
        this.spaces.deleteSpace(BORROWED_USER_SPACE_ID);
        this.borrowedUserTargetIds.clear();
      }
      return [];
    }
    if (!existing) {
      this.spaces.upsertUserSpace({
        id: BORROWED_USER_SPACE_ID,
        taskId: "user-window",
        name: BORROWED_USER_SPACE_NAME,
        ownership: "user",
        createdBy: "user",
        browserContextId: "",
        profileId: DEFAULT_PROFILE,
        profileName: BORROWED_USER_SPACE_NAME,
        createdAt: this.now(),
        isolation: "shared",
        instanceId: `dock-user-${this.instanceId}`,
        quota: normalizeQuota(),
        lockIds: [],
      });
    }
    return userTargets;
  }

  private spaceForTargetInfo(info: any) {
    if (!info?.targetId) return undefined;
    let space = info.browserContextId
      ? this.spaces.findByContext(info.browserContextId)
      : undefined;
    if (!space) {
      const owner =
        this.tabOwner.get(info.targetId) ??
        (info.openerId ? this.tabOwner.get(info.openerId) : undefined);
      if (owner !== undefined) {
        try {
          space = this.spaces.require(owner, false);
        } catch {
          space = undefined;
        }
      }
    }
    if (!space && this.currentChromeId !== DEFAULT_PROFILE) {
      space = this.spaces
        .snapshot()
        .find(
          (item) =>
            item.isolation === "profile" &&
            item.chromeId === this.currentChromeId,
        );
    }
    return space;
  }

  private spaceForTargetId(targetId: string) {
    const info = this.targets.get(targetId);
    if (info) return this.spaceForTargetInfo(info);
    const owner = this.tabOwner.get(targetId);
    if (owner !== undefined) {
      try {
        return this.spaces.require(owner, false);
      } catch {
        return undefined;
      }
    }
    for (const [spaceId, tabs] of this.spaceTabs) {
      if (tabs.has(targetId)) {
        try {
          return this.spaces.require(spaceId, false);
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  private resolveSessionSpaceAndTarget(
    sessionId: string,
  ): { spaceId: number; targetId: string } | undefined {
    const hyd = this.hydrationTargets.get(sessionId);
    if (hyd) return hyd;
    const handoffSpaceId = this.handoffSessionToSpace.get(sessionId);
    if (handoffSpaceId !== undefined) {
      const entry = this.activeHandoffs
        .get(handoffSpaceId)
        ?.sessions.get(sessionId);
      if (entry) return { spaceId: handoffSpaceId, targetId: entry.targetId };
    }
    const axTarget = this.axTargets.get(sessionId);
    if (axTarget) {
      const space = this.spaceForTargetId(axTarget);
      if (space) return { spaceId: space.id, targetId: axTarget };
    }
    for (const client of this.clients) {
      const session = client.sessions.get(sessionId);
      if (session) {
        return { spaceId: session.spaceId, targetId: session.targetId };
      }
    }
    return undefined;
  }

  private forgetHydrationScriptSession(sessionId: string): void {
    for (const [spaceId, byOrigin] of this.hydrationScripts) {
      for (const [origin, bySession] of byOrigin) {
        bySession.delete(sessionId);
        if (bySession.size === 0) byOrigin.delete(origin);
      }
      if (byOrigin.size === 0) this.hydrationScripts.delete(spaceId);
    }
  }

  private async cleanupHydrationSessionsForSpace(
    spaceId: number,
  ): Promise<void> {
    for (const [sessionId, info] of [...this.hydrationTargets.entries()]) {
      if (info.spaceId !== spaceId) continue;
      this.hydrationTargets.delete(sessionId);
      if (this.hydrationSessions.get(info.targetId) === sessionId) {
        this.hydrationSessions.delete(info.targetId);
      }
      this.pageEnabled.delete(sessionId);
      this.forgetHydrationScriptSession(sessionId);
      await this.chrome.bridge
        .call("Target.detachFromTarget", { sessionId })
        .catch(() => {});
    }
  }

  private async installPendingHydrationOnSession(
    spaceId: number,
    sessionId: string,
  ): Promise<void> {
    const pending = this.pendingStorageHydration.get(spaceId);
    if (!pending || pending.size === 0) return;
    let spaceScripts = this.hydrationScripts.get(spaceId);
    if (!spaceScripts) {
      spaceScripts = new Map();
      this.hydrationScripts.set(spaceId, spaceScripts);
    }
    for (const [origin, originState] of pending) {
      let bySession = spaceScripts.get(origin);
      if (!bySession) {
        bySession = new Map();
        spaceScripts.set(origin, bySession);
      }
      if (bySession.has(sessionId)) continue;
      const added = await this.chrome.bridge
        .call(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: buildOriginHydrationScript(originState),
            worldName: AUTH_HYDRATE_WORLD,
          },
          sessionId,
        )
        .catch(() => undefined);
      if (typeof added?.identifier === "string" && added.identifier) {
        bySession.set(sessionId, added.identifier);
      }
    }
  }

  private async installPendingHydrationOnTarget(
    spaceId: number,
    targetId: string,
  ): Promise<string | undefined> {
    const pending = this.pendingStorageHydration.get(spaceId);
    if (!pending || pending.size === 0) return undefined;
    let sessionId =
      this.hydrationSessions.get(targetId) ?? this.axSessions.get(targetId);
    if (!sessionId) {
      const attached = await this.chrome.bridge.call("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      sessionId = attached?.sessionId;
      if (!sessionId) return undefined;
      this.hydrationSessions.set(targetId, sessionId);
      this.hydrationTargets.set(sessionId, { targetId, spaceId });
      if (!this.pageEnabled.has(sessionId)) {
        await this.chrome.bridge
          .call("Page.enable", {}, sessionId)
          .catch(() => {});
        this.pageEnabled.add(sessionId);
      }
    }
    await this.installPendingHydrationOnSession(spaceId, sessionId);
    return sessionId;
  }

  private async installPendingHydrationForSpace(
    spaceId: number,
  ): Promise<void> {
    const pending = this.pendingStorageHydration.get(spaceId);
    if (!pending || pending.size === 0) return;
    const tabs = (await this.targetsFor(spaceId, false).catch(() => [])).filter(
      (t: any) => t.type === "page",
    );
    await Promise.all(
      tabs.map((t: any) =>
        this.installPendingHydrationOnTarget(spaceId, t.targetId).catch(
          () => {},
        ),
      ),
    );
  }

  private async handleHydratedNavigation(
    spaceId: number,
    sessionId: string,
    frameUrl: string,
  ): Promise<void> {
    let origin: string;
    try {
      const parsed = new URL(frameUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      origin = originKey(parsed.origin);
    } catch {
      return;
    }
    const pending = this.pendingStorageHydration.get(spaceId);
    const originState = pending?.get(origin);
    if (!originState || !pending) return;
    pending.delete(origin);
    if (pending.size === 0) this.pendingStorageHydration.delete(spaceId);

    await this.chrome.bridge
      .call(
        "Runtime.evaluate",
        { expression: buildMissingKeysHydrationScript(originState) },
        sessionId,
        1000,
      )
      .catch(() => {});

    const bySession = this.hydrationScripts.get(spaceId)?.get(origin);
    if (bySession) {
      this.hydrationScripts.get(spaceId)?.delete(origin);
      if (this.hydrationScripts.get(spaceId)?.size === 0) {
        this.hydrationScripts.delete(spaceId);
      }
      for (const [sid, identifier] of bySession) {
        await this.chrome.bridge
          .call("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sid)
          .catch(() => {});
      }
    }
    if (!this.pendingStorageHydration.has(spaceId)) {
      await this.cleanupHydrationSessionsForSpace(spaceId);
    }
  }

  private async restoreSpaceAuth(
    space: {
      id: number;
      name: string;
      isolation?: string;
      browserContextId: string;
      persistAuth?: string;
    },
    initialTargetId?: string,
  ): Promise<void> {
    const resolved = resolvePersistAuthKey(space.name, space.persistAuth);
    if (!resolved) return;
    const store = this.requireSpaceAuthStore();
    const loaded = await store.load(resolved);
    if (!loaded) {
      await this.auditWrite({
        taskSpace: space.id,
        action: "spaceAuth.restore",
        decision: "allow",
        result: {
          ok: true,
          found: false,
          safeName: resolved.safeName,
          origins: 0,
          cookies: 0,
        },
      });
      return;
    }
    const cookies = prepareCookiesForRestore(loaded.cookies);
    if (cookies.length > 0) {
      await this.chrome.bridge.call("Storage.setCookies", {
        cookies,
        ...(space.isolation === "ephemeral"
          ? { browserContextId: space.browserContextId }
          : {}),
      });
    }
    if (loaded.storage.origins.length > 0) {
      const pending = new Map<string, StorageOrigin>();
      for (const originState of loaded.storage.origins) {
        pending.set(originKey(originState.origin), originState);
      }
      this.pendingStorageHydration.set(space.id, pending);
      if (initialTargetId) {
        await this.installPendingHydrationOnTarget(space.id, initialTargetId);
      } else {
        await this.installPendingHydrationForSpace(space.id);
      }
    }
    await this.auditWrite({
      taskSpace: space.id,
      action: "spaceAuth.restore",
      decision: "allow",
      result: {
        ok: true,
        found: true,
        safeName: resolved.safeName,
        origins: loaded.origins.length,
        cookies: cookies.length,
        bytes: loaded.bytes,
        sha256: loaded.sha256,
      },
    });
  }

  private async saveSpaceAuth(spaceId: number): Promise<
    | { saved: false }
    | {
        saved: true;
        safeName: string;
        origins: number;
        cookies: number;
        bytes: number;
        sha256: string;
      }
  > {
    const space = this.spaces.require(spaceId);
    const resolved = resolvePersistAuthKey(space.name, space.persistAuth);
    if (!resolved) return { saved: false };
    const store = this.requireSpaceAuthStore();
    const cookiesResponse = await this.chrome.bridge.call(
      "Storage.getCookies",
      space.isolation === "ephemeral"
        ? { browserContextId: space.browserContextId }
        : {},
    );
    const cookies = captureSpaceCookies(cookiesResponse?.cookies ?? []);

    const byOrigin = await this.pageOriginSessions(spaceId);
    let liveState: StorageState = { version: 1, origins: [] };
    for (const [origin, sessions] of byOrigin) {
      for (const sid of sessions) {
        const storage = await this.readOriginStorage(sid).catch(() => ({
          localStorage: [],
          sessionStorage: [],
        }));
        liveState = mergeStorageState(liveState, {
          version: 1,
          origins: [
            {
              origin,
              localStorage: storage.localStorage,
              ...(storage.sessionStorage.length
                ? { sessionStorage: storage.sessionStorage }
                : {}),
            },
          ],
        });
      }
    }
    const pendingState: StorageState = {
      version: 1,
      origins: [...(this.pendingStorageHydration.get(spaceId)?.values() ?? [])],
    };
    const visitedState: StorageState = {
      version: 1,
      origins: [...(this.handoffVisitedOrigins.get(spaceId)?.values() ?? [])],
    };
    const merged = mergeStorageState(
      mergeStorageState(pendingState, visitedState),
      liveState,
    );
    const validated = validateStorageState(merged);
    const storageToSave = validated.state ?? { version: 1, origins: [] };
    const saved = await store.save(resolved, storageToSave, cookies);
    const counts = redactStorageStateForAudit(storageToSave);
    await this.auditWrite({
      taskSpace: spaceId,
      action: "spaceAuth.save",
      decision: "allow",
      result: {
        ok: true,
        safeName: resolved.safeName,
        origins: storageToSave.origins.length,
        keys: counts.keys,
        cookies: cookies.length,
        bytes: saved.bytes,
        sha256: saved.sha256,
      },
    });
    return {
      saved: true,
      safeName: resolved.safeName,
      origins: storageToSave.origins.length,
      cookies: cookies.length,
      bytes: saved.bytes,
      sha256: saved.sha256,
    };
  }

  private async captureHandoffSessionOrigin(
    spaceId: number,
    sessionId: string,
  ): Promise<void> {
    if (!this.activeHandoffs.has(spaceId)) return;
    try {
      const originRes = await this.chrome.bridge.call(
        "Runtime.evaluate",
        {
          expression: "window.location.origin",
          returnByValue: true,
          timeout: 500,
        },
        sessionId,
        750,
      );
      const rawOrigin = originRes?.result?.value;
      if (typeof rawOrigin !== "string" || !rawOrigin || rawOrigin === "null") {
        return;
      }
      const key = originKey(rawOrigin);
      const storage = await this.readOriginStorage(sessionId);
      let visited = this.handoffVisitedOrigins.get(spaceId);
      if (!visited) {
        visited = new Map();
        this.handoffVisitedOrigins.set(spaceId, visited);
      }
      visited.set(key, {
        origin: key,
        localStorage: storage.localStorage,
        ...(storage.sessionStorage.length
          ? { sessionStorage: storage.sessionStorage }
          : {}),
      });
    } catch {
      // Best effort: opaque origin or closed tab.
    }
  }

  private async attachHandoffOverlay(
    handoff: ActiveHandoff,
    targetId: string,
  ): Promise<void> {
    if (
      handoff.consumed ||
      this.activeHandoffs.get(handoff.spaceId) !== handoff ||
      handoff.targetSessions.has(targetId) ||
      this.handoffAttaching.has(targetId)
    ) {
      return;
    }
    this.handoffAttaching.add(targetId);
    try {
      const attached = await this.chrome.bridge.call("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const sessionId = attached?.sessionId;
      if (!sessionId) return;
      if (
        handoff.consumed ||
        this.activeHandoffs.get(handoff.spaceId) !== handoff
      ) {
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
        return;
      }
      const entry: HandoffSessionEntry = {
        sessionId,
        targetId,
        worldName: handoff.worldName,
      };
      handoff.sessions.set(sessionId, entry);
      handoff.targetSessions.set(targetId, sessionId);
      this.handoffSessionToSpace.set(sessionId, handoff.spaceId);

      const overlayScript = buildHandoffOverlayScript({
        spaceId: handoff.spaceId,
        spaceName: handoff.spaceName,
        reason: handoff.reason,
        actionLabel: handoff.actionLabel,
        bindingName: handoff.bindingName,
        nonce: handoff.nonce,
        mountedKey: handoff.mountedKey,
        teardownKey: handoff.teardownKey,
        ...(handoff.expiresAt !== undefined
          ? { expiresAt: handoff.expiresAt }
          : {}),
      });

      await this.chrome.bridge
        .call("Page.enable", {}, sessionId)
        .catch(() => {});
      await this.chrome.bridge
        .call("Runtime.enable", {}, sessionId)
        .catch(() => {});
      await this.chrome.bridge
        .call(
          "Runtime.addBinding",
          {
            name: handoff.bindingName,
            executionContextName: handoff.worldName,
          },
          sessionId,
        )
        .catch(() => {});
      const added = await this.chrome.bridge
        .call(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: overlayScript,
            worldName: handoff.worldName,
          },
          sessionId,
        )
        .catch(() => undefined);
      if (typeof added?.identifier === "string" && added.identifier) {
        entry.scriptId = added.identifier;
      }
      await this.installPendingHydrationOnSession(
        handoff.spaceId,
        sessionId,
      ).catch(() => {});
      const tree = await this.chrome.bridge
        .call("Page.getFrameTree", {}, sessionId, 750)
        .catch(() => undefined);
      const frameId = tree?.frameTree?.frame?.id;
      if (typeof frameId === "string" && frameId) {
        const world = await this.chrome.bridge
          .call(
            "Page.createIsolatedWorld",
            { frameId, worldName: handoff.worldName },
            sessionId,
            750,
          )
          .catch(() => undefined);
        if (typeof world?.executionContextId === "number") {
          await this.chrome.bridge
            .call(
              "Runtime.evaluate",
              {
                expression: overlayScript,
                contextId: world.executionContextId,
              },
              sessionId,
              750,
            )
            .catch(() => {});
        }
      }
    } finally {
      this.handoffAttaching.delete(targetId);
    }
  }

  private async teardownHandoffSession(
    entry: HandoffSessionEntry,
    bindingName: string,
    teardownScript: string,
  ): Promise<void> {
    this.handoffSessionToSpace.delete(entry.sessionId);
    this.forgetHydrationScriptSession(entry.sessionId);
    const run = async () => {
      const tree = await this.chrome.bridge
        .call("Page.getFrameTree", {}, entry.sessionId, 300)
        .catch(() => undefined);
      const frameId = tree?.frameTree?.frame?.id;
      if (typeof frameId === "string" && frameId) {
        const world = await this.chrome.bridge
          .call(
            "Page.createIsolatedWorld",
            { frameId, worldName: entry.worldName },
            entry.sessionId,
            300,
          )
          .catch(() => undefined);
        if (typeof world?.executionContextId === "number") {
          await this.chrome.bridge
            .call(
              "Runtime.evaluate",
              {
                expression: teardownScript,
                contextId: world.executionContextId,
              },
              entry.sessionId,
              300,
            )
            .catch(() => {});
        }
      }
      if (entry.scriptId) {
        await this.chrome.bridge
          .call(
            "Page.removeScriptToEvaluateOnNewDocument",
            { identifier: entry.scriptId },
            entry.sessionId,
            300,
          )
          .catch(() => {});
      }
      await this.chrome.bridge
        .call(
          "Runtime.removeBinding",
          { name: bindingName },
          entry.sessionId,
          300,
        )
        .catch(() => {});
      await this.chrome.bridge
        .call("Runtime.disable", {}, entry.sessionId, 300)
        .catch(() => {});
      await this.chrome.bridge
        .call(
          "Target.detachFromTarget",
          { sessionId: entry.sessionId },
          undefined,
          300,
        )
        .catch(() => {});
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        run(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, HANDOFF_TEARDOWN_CAP_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async beginSpaceHandOff(
    spaceId: number,
    rawOptions: unknown,
    preferredTargetId?: string,
  ): Promise<string> {
    this.spaces.require(spaceId);
    if (this.chrome.headless)
      throw egoError(
        "EGO_OPERATION_FAILED",
        "User handoff requires a headed Linux host; start with EGO_LINUX_HEADLESS=0 and a display",
      );
    const handoffOpts = normalizeHandOffOptions(rawOptions);
    const tabs = await this.targetsFor(spaceId);
    const targetId =
      preferredTargetId ??
      this.active.get(spaceId) ??
      tabs.find((t: any) => t.type === "page")?.targetId;
    if (targetId) {
      this.touchTab(targetId);
      if (this.shellBridge?.isConnected()) {
        const tabId = this.tabIdByTargetId.get(targetId);
        await this.shellBridge
          .activateTab({ targetId, ...(tabId ? { tabId } : {}) })
          .catch(() => {});
        await this.chrome.bridge
          .call("Target.activateTarget", { targetId })
          .catch(() => {});
      } else {
        await this.chrome.bridge.call("Target.activateTarget", { targetId });
      }
    }
    await this.locks?.setSpaceTtl(spaceId, 15 * 60_000);
    await this.revoke(spaceId);
    this.lastHandoffOutcome.delete(spaceId);
    this.handoffVisitedOrigins.delete(spaceId);
    const handoffMsg = this.spaces.handOffTaskSpace(spaceId);
    const space = this.spaces.require(spaceId, false);
    const startedAt = this.now();
    const activeHandoff: ActiveHandoff = {
      spaceId,
      spaceName: space.name,
      reason: handoffOpts.reason,
      actionLabel: handoffOpts.actionLabel,
      startedAt,
      ...(handoffOpts.timeoutMs !== undefined
        ? { expiresAt: startedAt + handoffOpts.timeoutMs }
        : {}),
      worldName: `cairn_handoff_${randomBytes(8).toString("hex")}`,
      bindingName: `__cairn_ho_${randomBytes(8).toString("hex")}`,
      nonce: generateHandoffNonce(),
      mountedKey: `__cairn_ho_m_${randomBytes(8).toString("hex")}`,
      teardownKey: `__cairn_ho_t_${randomBytes(8).toString("hex")}`,
      consumed: false,
      sessions: new Map(),
      targetSessions: new Map(),
      waiters: new Set(),
    };
    this.activeHandoffs.set(spaceId, activeHandoff);
    const pageTargets = tabs.filter((t: any) => t.type === "page");
    await Promise.all(
      pageTargets.map((t: any) =>
        this.attachHandoffOverlay(activeHandoff, t.targetId).catch(() => {}),
      ),
    );
    if (this.shellBridge?.isConnected()) {
      void this.shellBridge
        .setHandOff({
          spaceId: String(spaceId),
          active: true,
          ...(handoffOpts.reason ? { reason: handoffOpts.reason } : {}),
          ...(targetId ? { targetId } : {}),
        })
        .catch(() => {});
      void this.shellBridge
        .setSpaceState({
          spaceId: String(spaceId),
          name: space.name,
          status: "handoff",
          ...(handoffOpts.reason ? { reason: handoffOpts.reason } : {}),
        })
        .catch(() => {});
    }
    return handoffMsg;
  }

  private handleHandoffBindingCalled(event: any): void {
    const sessionId = event.sessionId;
    if (typeof sessionId !== "string") return;
    const spaceId = this.handoffSessionToSpace.get(sessionId);
    if (spaceId === undefined) return;
    const handoff = this.activeHandoffs.get(spaceId);
    if (!handoff || handoff.consumed) return;
    const entry = handoff.sessions.get(sessionId);
    if (!entry) return;
    if (event.params?.name !== handoff.bindingName) return;
    const verified = verifyHandoffBindingPayload(event.params?.payload, {
      spaceId,
      nonce: handoff.nonce,
    });
    if (!verified) return;
    handoff.consumed = true;
    this.activeHandoffs.delete(spaceId);
    void this.resolveHandoff(handoff, verified.action, entry.targetId);
  }

  private async handleHandoffTargetDestroyed(targetId: string): Promise<void> {
    for (const [spaceId, handoff] of [...this.activeHandoffs.entries()]) {
      const sid = handoff.targetSessions.get(targetId);
      if (sid) {
        handoff.targetSessions.delete(targetId);
        handoff.sessions.delete(sid);
        this.handoffSessionToSpace.delete(sid);
      }
      if (handoff.consumed) continue;
      const space = (() => {
        try {
          return this.spaces.require(spaceId, false);
        } catch {
          return undefined;
        }
      })();
      if (!space) continue;
      const remaining = (
        await this.targetsFor(spaceId, false).catch(() => [])
      ).filter((t: any) => t.type === "page" && t.targetId !== targetId);
      if (remaining.length === 0 && !handoff.consumed) {
        handoff.consumed = true;
        this.activeHandoffs.delete(spaceId);
        await this.resolveHandoff(handoff, "cancel");
      }
    }
  }

  private spaceActiveUrl(
    spaceId: number,
    preferredTargetId?: string,
  ): string | undefined {
    const targetId = preferredTargetId ?? this.active.get(spaceId);
    const preferred = targetId ? this.targets.get(targetId)?.url : undefined;
    if (typeof preferred === "string" && preferred) return preferred;
    const tabEntries = this.spaceTabs.get(spaceId);
    if (tabEntries) {
      for (const tab of tabEntries.values()) {
        if (typeof tab.url === "string" && tab.url) return tab.url;
      }
    }
    return undefined;
  }

  private broadcastSpaceEvent(spaceId: number, event: unknown): void {
    for (const client of this.clients) {
      this.send(client, { event, spaceId });
    }
  }

  private async resolveHandoff(
    handoff: ActiveHandoff,
    action: HandoffAction | "takeover",
    clickedTargetId?: string,
  ): Promise<void> {
    const teardownScript = buildHandoffTeardownScript(handoff.teardownKey);
    const entries = [...handoff.sessions.values()];
    handoff.sessions.clear();
    handoff.targetSessions.clear();
    await Promise.all(
      entries.map((entry) =>
        this.teardownHandoffSession(entry, handoff.bindingName, teardownScript),
      ),
    );

    const elapsedMs = Math.max(0, this.now() - handoff.startedAt);
    let spaceExists = true;
    try {
      this.spaces.require(handoff.spaceId, false);
    } catch {
      spaceExists = false;
    }

    let outcome: HandoffWaitResult;
    if (action === "handback" || action === "takeover") {
      if (spaceExists) {
        if (clickedTargetId && this.targets.has(clickedTargetId)) {
          this.active.set(handoff.spaceId, clickedTargetId);
          this.touchTab(clickedTargetId);
        }
        this.spaces.setOwnership(handoff.spaceId, "agent");
        this.epochs.set(
          handoff.spaceId,
          (this.epochs.get(handoff.spaceId) ?? 0) + 1,
        );
        this.persistSoon();
        if (action === "handback") {
          try {
            await this.saveSpaceAuth(handoff.spaceId);
          } catch (error: any) {
            await this.auditWrite({
              taskSpace: handoff.spaceId,
              action: "spaceAuth.save",
              decision: "deny",
              reason: String(error?.message ?? error),
              result: { ok: false, trigger: "handback" },
            });
          }
        }
      }
      const url = this.spaceActiveUrl(handoff.spaceId, clickedTargetId);
      outcome = {
        resumed: true,
        resolution: "user_handed_back",
        ...(url !== undefined ? { url } : {}),
        elapsedMs,
      };
    } else {
      if (spaceExists) {
        this.spaces.setOwnership(handoff.spaceId, "user");
        this.epochs.set(
          handoff.spaceId,
          (this.epochs.get(handoff.spaceId) ?? 0) + 1,
        );
        this.handoffVisitedOrigins.delete(handoff.spaceId);
        this.persistSoon();
      }
      const url = this.spaceActiveUrl(handoff.spaceId, clickedTargetId);
      outcome = {
        resumed: false,
        resolution: "user_cancelled",
        ...(url !== undefined ? { url } : {}),
        elapsedMs,
      };
    }

    if (action !== "takeover") {
      this.lastHandoffOutcome.set(handoff.spaceId, outcome);
    } else {
      this.lastHandoffOutcome.delete(handoff.spaceId);
    }

    for (const waiter of [...handoff.waiters]) {
      handoff.waiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.heartbeat) clearInterval(waiter.heartbeat);
      waiter.cleanupDisconnect?.();
      waiter.resolve(outcome);
    }

    if (this.shellBridge?.isConnected()) {
      void this.shellBridge
        .setHandOff({
          spaceId: String(handoff.spaceId),
          active: false,
        })
        .catch(() => {});
      if (spaceExists) {
        let spaceName: string | undefined;
        try {
          spaceName = this.spaces.require(handoff.spaceId, false).name;
        } catch {}
        void this.shellBridge
          .setSpaceState({
            spaceId: String(handoff.spaceId),
            ...(spaceName ? { name: spaceName } : {}),
            status: "idle",
          })
          .catch(() => {});
      }
    }

    this.broadcastSpaceEvent(handoff.spaceId, {
      method: "Ego.handoffResolved",
      params: {
        spaceId: handoff.spaceId,
        ...outcome,
      },
    });
  }

  private async dismissHandoffOnTakeover(spaceId: number): Promise<void> {
    this.lastHandoffOutcome.delete(spaceId);
    const handoff = this.activeHandoffs.get(spaceId);
    if (!handoff || handoff.consumed) return;
    handoff.consumed = true;
    this.activeHandoffs.delete(spaceId);
    await this.resolveHandoff(handoff, "takeover");
  }

  private resolveWaitForHandoffTimeoutMs(
    spaceId: number | null,
    rawOpts: any,
  ): number {
    if (
      rawOpts &&
      typeof rawOpts.timeoutMs === "number" &&
      Number.isFinite(rawOpts.timeoutMs) &&
      rawOpts.timeoutMs > 0
    ) {
      return Math.min(
        MAX_TIMEOUT_MS,
        Math.max(1, Math.floor(rawOpts.timeoutMs)),
      );
    }
    const active =
      spaceId !== null ? this.activeHandoffs.get(spaceId) : undefined;
    if (active?.expiresAt !== undefined) {
      return Math.min(
        MAX_TIMEOUT_MS,
        Math.max(1, active.expiresAt - this.now()),
      );
    }
    return DEFAULT_HANDOFF_WAIT_TIMEOUT_MS;
  }

  private async handleWaitForHandoff(
    client: Client,
    request: any,
    spaceId: number | null,
    rawOpts: unknown,
  ): Promise<HandoffWaitResult> {
    if (rawOpts !== undefined) {
      if (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts)) {
        invalid("waitForHandoff options must be a plain object");
      }
      const opts = rawOpts as Record<string, unknown>;
      for (const key of Object.keys(opts)) {
        if (key !== "spaceId" && key !== "timeoutMs") {
          invalid(`waitForHandoff does not accept option: ${key}`);
        }
      }
      if (
        opts.spaceId !== undefined &&
        (typeof opts.spaceId !== "number" ||
          !Number.isSafeInteger(opts.spaceId) ||
          opts.spaceId < 0)
      ) {
        invalid("waitForHandoff spaceId must be a non-negative integer");
      }
      if (
        opts.timeoutMs !== undefined &&
        (typeof opts.timeoutMs !== "number" ||
          !Number.isFinite(opts.timeoutMs) ||
          opts.timeoutMs <= 0)
      ) {
        invalid("waitForHandoff timeoutMs must be a positive finite number");
      }
    }
    const opts = (rawOpts ?? {}) as { spaceId?: number; timeoutMs?: number };
    const resolvedSpaceId = opts.spaceId !== undefined ? opts.spaceId : spaceId;
    const space = this.spaces.require(resolvedSpaceId, false);
    const active = this.activeHandoffs.get(space.id);
    if (active && !active.consumed) {
      const startedAt = this.now();
      const timeoutMs = this.resolveWaitForHandoffTimeoutMs(space.id, opts);
      return new Promise<HandoffWaitResult>((resolve) => {
        const waiter: HandoffWaiter = {
          resolve,
          startedAt,
        };
        const cleanup = () => {
          active.waiters.delete(waiter);
          if (waiter.timer) clearTimeout(waiter.timer);
          if (waiter.heartbeat) clearInterval(waiter.heartbeat);
          waiter.cleanupDisconnect?.();
        };
        const onSocketClose = () => {
          cleanup();
          const url = this.spaceActiveUrl(space.id);
          resolve({
            resumed: false,
            resolution: "timeout",
            ...(url !== undefined ? { url } : {}),
            elapsedMs: Math.max(0, this.now() - startedAt),
          });
        };
        client.socket.once("close", onSocketClose);
        waiter.cleanupDisconnect = () => {
          client.socket.off?.("close", onSocketClose);
          client.socket.removeListener?.("close", onSocketClose);
        };
        waiter.heartbeat = setInterval(() => {
          if (client.socket.destroyed) return;
          this.send(client, {
            progress: request.id,
            spaceId: space.id,
            waitMs: Math.max(0, this.now() - startedAt),
          });
        }, 10_000);
        waiter.heartbeat.unref?.();
        waiter.timer = setTimeout(() => {
          cleanup();
          const url = this.spaceActiveUrl(space.id);
          resolve({
            resumed: false,
            resolution: "timeout",
            ...(url !== undefined ? { url } : {}),
            elapsedMs: Math.max(0, this.now() - startedAt),
          });
        }, timeoutMs);
        waiter.timer.unref?.();
        active.waiters.add(waiter);
      });
    }

    const lastOutcome = this.lastHandoffOutcome.get(space.id);
    if (lastOutcome) {
      return { ...lastOutcome };
    }
    const url = this.spaceActiveUrl(space.id);
    if (space.ownership === "agent") {
      return {
        resumed: true,
        resolution: "user_handed_back",
        ...(url !== undefined ? { url } : {}),
        elapsedMs: 0,
      };
    }
    if (space.ownership === "user") {
      return {
        resumed: false,
        resolution: "user_cancelled",
        ...(url !== undefined ? { url } : {}),
        elapsedMs: 0,
      };
    }
    // Space is agentDelegatedToUser without an activeHandoff (e.g., post-crash recovery):
    // wait until ownership changes or timeout expires without mutating ownership.
    const startedAt = this.now();
    const timeoutMs = this.resolveWaitForHandoffTimeoutMs(space.id, opts);
    return new Promise<HandoffWaitResult>((resolve) => {
      const poll = setInterval(() => {
        try {
          const current = this.spaces.require(space.id, false);
          if (current.ownership === "agent") {
            clearInterval(poll);
            clearTimeout(timer);
            clearInterval(heartbeat);
            const curUrl = this.spaceActiveUrl(space.id);
            resolve({
              resumed: true,
              resolution: "user_handed_back",
              ...(curUrl !== undefined ? { url: curUrl } : {}),
              elapsedMs: Math.max(0, this.now() - startedAt),
            });
          } else if (current.ownership === "user") {
            clearInterval(poll);
            clearTimeout(timer);
            clearInterval(heartbeat);
            const curUrl = this.spaceActiveUrl(space.id);
            resolve({
              resumed: false,
              resolution: "user_cancelled",
              ...(curUrl !== undefined ? { url: curUrl } : {}),
              elapsedMs: Math.max(0, this.now() - startedAt),
            });
          }
        } catch {
          clearInterval(poll);
          clearTimeout(timer);
          clearInterval(heartbeat);
          resolve({
            resumed: false,
            resolution: "user_cancelled",
            elapsedMs: Math.max(0, this.now() - startedAt),
          });
        }
      }, 250);
      poll.unref?.();
      const heartbeat = setInterval(() => {
        if (client.socket.destroyed) return;
        this.send(client, {
          progress: request.id,
          spaceId: space.id,
          waitMs: Math.max(0, this.now() - startedAt),
        });
      }, 10_000);
      heartbeat.unref?.();
      const timer = setTimeout(() => {
        clearInterval(poll);
        clearInterval(heartbeat);
        const curUrl = this.spaceActiveUrl(space.id);
        resolve({
          resumed: false,
          resolution: "timeout",
          ...(curUrl !== undefined ? { url: curUrl } : {}),
          elapsedMs: Math.max(0, this.now() - startedAt),
        });
      }, timeoutMs);
      timer.unref?.();
    });
  }
}

function diffOptionsKey(options: any): string {
  return [
    options.mode ?? "legacy",
    options.scope ?? "full_page",
    options.root ?? 0,
    options.includeStableLocator === true,
    options.includeActionMarks !== false,
    "prune2",
  ].join("|");
}

export async function openHostChrome(
  directory: string,
  env = process.env,
  {
    attach = attachDockCairn,
    launch = launchChrome,
    platform = process.platform,
  } = {},
): Promise<HostChrome> {
  const mode = env.CAIRN_DOCK_ATTACH?.trim();
  if (mode === "0") return launch(directory, env);
  if (mode === "1") return attach({ env, platform });
  if (mode === "auto" || (!mode && usesDarwinCanonicalProfile(env, platform))) {
    const explicit = env.CAIRN_CDP_SOCKET?.trim();
    const candidates = resolveDockCdpSocketCandidates(env, platform);
    if (
      (explicit && !candidates.includes(explicit)) ||
      (explicit ? [explicit] : candidates).some(
        (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
      )
    )
      return attach({ env, platform });
  }
  return launch(directory, env);
}

export async function runLinuxHost(
  directory: string,
  {
    openChrome = openHostChrome,
    makeServer = createServer,
    Watchdog = BrowserWatchdog,
  } = {},
) {
  // `CAIRN_THEME` is a one-launch override: persist it, then drop it so later
  // restarts in this host follow the stored preference instead of the value
  // the process happened to inherit.
  const requestedTheme = environmentTheme(process.env);
  if (requestedTheme) {
    await writeThemePreference(requestedTheme);
    delete process.env.CAIRN_THEME;
    delete process.env.EGO_THEME;
  }
  // The shell the running Chrome was launched with. In native shell mode
  // Electron resolves `system` via nativeTheme without spawning gsettings.
  let currentShell: ResolvedTheme | undefined =
    resolveShellEngine(process.env) === "native"
      ? undefined
      : resolveTheme(preferredThemeMode(process.env));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error(
      "Linux host directory must be owned by this user with mode 0700",
    );
  const socketPath = join(directory, "host.sock");
  const store = new SpaceStore(directory);
  const supervisorLog = new SupervisorLog(directory);
  const configuredMax = Number(process.env.EGO_SUPERVISOR_MAX_RESTARTS);
  const policy = new RestartPolicy({
    ...(Number.isInteger(configuredMax) && configuredMax > 0
      ? { maxRestarts: configuredMax }
      : {}),
  });
  const ttlMs =
    Number(process.env.EGO_RECOVERY_TTL_MS) > 0
      ? Number(process.env.EGO_RECOVERY_TTL_MS)
      : undefined;
  let chrome: HostChrome | undefined;
  let host: LinuxHost;
  let lastActivity = Date.now();
  let stopping = false;
  let stoppingOnBrowserClose = false;
  let recovering = false;
  let crashTimer: NodeJS.Timeout | undefined;
  let watchdog: BrowserWatchdog | undefined;
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const sockets = new Set<Socket>();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  const server = makeServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let client: Client;
    const clientReady = ready.then(() => (client = host.add(socket)));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 8 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let request: any;
        try {
          request = JSON.parse(line);
        } catch {
          socket.destroy();
          return;
        }
        lastActivity = Date.now();
        void clientReady
          .then(async () => {
            if (request.method === "stop") {
              stopping = true;
              host?.closeShellBridge();
              host?.closeX11Helper();
              if (chrome?.ownedProcess !== false) {
                await store.delete().catch(() => {});
                await host?.flushDiffBaselines().catch(() => {});
                await chrome?.close().catch(() => {});
              }
              socket.end(
                JSON.stringify({ id: request.id, result: {} }) + "\n",
                () => void close(),
              );
              return;
            }
            const result = await host.enqueue(client, request);
            if (!socket.destroyed)
              socket.write(JSON.stringify({ id: request.id, result }) + "\n");
          })
          .catch((error) => {
            if (!socket.destroyed) {
              const mapped = host?.recoveryErrorCode(error);
              if (mapped) error.error_code = mapped;
              socket.write(
                JSON.stringify({
                  id: request.id,
                  error: {
                    message: error.message,
                    code: error.code,
                    error_code:
                      error.error_code ??
                      (request.method === "cdp"
                        ? undefined
                        : "EGO_OPERATION_FAILED"),
                    ...(error.details || error.retryAfterMs
                      ? {
                          data: {
                            ...(error.details ?? {}),
                            ...(error.retryAfterMs
                              ? { retryAfterMs: error.retryAfterMs }
                              : {}),
                          },
                        }
                      : {}),
                  },
                }) + "\n",
              );
            }
          });
      }
    });
  });
  process.umask(0o077);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  let closing: Promise<void> | undefined;
  const close = (deleteState = true) =>
    (closing ??= (async () => {
      stopping = true;
      watchdog?.stop();
      if (crashTimer) {
        clearTimeout(crashTimer);
        crashTimer = undefined;
      }
      clearInterval(idle);
      process.off("SIGTERM", signal);
      process.off("SIGINT", signal);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (deleteState && chrome?.ownedProcess !== false)
        await store.delete().catch(() => {});
      await store.flush().catch(() => {});
      await store.close().catch(() => {});
      if (host) await host.shutdownCleanup(deleteState).catch(() => {});
      await chrome?.close().catch(() => {});
      await unlink(socketPath).catch(() => {});
      resolveReady();
    })());
  const idle = setInterval(() => {
    if (!sockets.size && Date.now() - lastActivity > 30 * 60_000) void close();
  }, 60_000);
  idle.unref?.();
  const signal = () => void close();
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);

  const shutdownOnBrowserClose = () => {
    if (stopping || stoppingOnBrowserClose || recovering) return;
    stoppingOnBrowserClose = true;
    if (crashTimer) {
      clearTimeout(crashTimer);
      crashTimer = undefined;
    }
    void close(true);
  };

  const watchChrome = (instance: HostChrome) => {
    if (instance.ownedProcess === false) {
      instance.bridge.onClose = () => {
        if (instance === chrome) shutdownOnBrowserClose();
      };
      return;
    }
    // A deliberate theme restart replaces `chrome` before the old process
    // exits; ignore late close/exit events from a superseded instance so they
    // never count as a crash.
    const current = () => instance === chrome;
    const handleDisconnect = (
      reason: string,
      error: Error | undefined,
      exitCode: number | null | undefined,
      signal: NodeJS.Signals | null | undefined,
    ) => {
      if (!current() || stopping || stoppingOnBrowserClose || recovering)
        return;
      if (
        !shouldAutoRecoverChrome({
          headless: instance.headless,
          env: process.env,
          userClosed: host?.isUserClosed(),
          exitCode,
          signal,
          reason,
        })
      ) {
        shutdownOnBrowserClose();
        return;
      }
      onCrash(reason, error);
    };
    instance.bridge.onClose = (error) => {
      const reason = /Invalid CDP/i.test(String(error?.message ?? ""))
        ? "corrupt"
        : "pipe";
      handleDisconnect(
        reason,
        error ?? new Error("Chrome pipe closed"),
        instance.process.exitCode,
        instance.process.signalCode,
      );
    };
    instance.process.once("exit", (code, exitSignal) => {
      handleDisconnect(
        "exit",
        new Error(
          `Chrome exited (code=${code ?? "null"}, signal=${exitSignal ?? "null"})`,
        ),
        code,
        exitSignal,
      );
    });
  };
  const onCrash = (reason: string, error?: Error) => {
    if (stopping || stoppingOnBrowserClose || recovering || crashTimer) return;
    console.error(
      `[cairn-host] chrome closed unexpectedly reason=${reason} error=${String(error?.message ?? "").slice(0, 160)}`,
    );
    host?.beginRecovery();
    crashTimer = setTimeout(() => {
      crashTimer = undefined;
      void recoverChrome(reason, error);
    }, 500);
  };
  const recoverChrome = async (reason: string, error?: Error) => {
    if (stopping || stoppingOnBrowserClose || recovering) return;
    if (chrome?.ownedProcess === false) {
      shutdownOnBrowserClose();
      return;
    }
    const decision = policy.noteRestart();
    host?.noteRestartTimestamp(Date.now());
    await supervisorLog.append({
      event: "crash",
      reason,
      error: String(error?.message ?? "").slice(0, 300),
      attempt: decision.attempt,
    });
    await host?.supervisorAudit?.("crash").catch(() => {});
    if ("reason" in decision) {
      if (decision.reason === "circuit")
        await store.quarantine(new Error("restart circuit breaker"));
      await supervisorLog.append({ event: "giveup", reason: decision.reason });
      await store.flush().catch(() => {});
      host?.closeShellBridge();
      host?.closeX11Helper();
      await host?.flushDiffBaselines().catch(() => {});
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 10).unref?.();
      return;
    }
    recovering = true;
    host?.beginRecovery();
    try {
      if (decision.delayMs) await sleep(decision.delayMs);
      const next = await launchChrome(directory);
      currentShell =
        next.shellMode === "native"
          ? undefined
          : resolveTheme(preferredThemeMode(process.env));
      watchChrome(next);
      const previousChrome = chrome;
      chrome = next;
      if (!host) {
        host = new LinuxHost(next, directory);
        host.setThemeHandler(applyTheme);
        await next.bridge.call("Target.setDiscoverTargets", { discover: true });
        await host.loadChromeVersionPolicy();
        await host.bootstrap(undefined);
      } else {
        void previousChrome;
        await host.restartChrome(next, reason);
        await host.loadChromeVersionPolicy();
      }
      await supervisorLog.append({
        event: "restart",
        generation: host.hostGeneration,
        reason,
      });
    } catch (restartError: any) {
      await supervisorLog.append({
        event: "giveup",
        reason: "restart_failed",
        error: String(restartError?.message ?? restartError).slice(0, 400),
      });
      await store.flush().catch(() => {});
      host?.closeShellBridge();
      host?.closeX11Helper();
      await host?.flushDiffBaselines().catch(() => {});
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 10).unref?.();
    } finally {
      recovering = false;
      host?.endRecovery();
    }
  };

  // A theme restart must load the shell that was just resolved, not one parsed
  // back out of this process's environment. The clone drops the one-launch
  // overrides so the child Chrome env cannot pin a later restart either.
  const themeRestartEnv = () => {
    const env = { ...process.env };
    delete env.CAIRN_THEME;
    delete env.EGO_THEME;
    delete env.CAIRN_BOOT_URL;
    return env;
  };
  /**
   * Write the preference, then restart Chrome only when the resolved shell
   * actually changes. The restart reuses the recovery path (host stays up and
   * spaces are recreated) but never touches the crash counter or circuit
   * breaker.
   */
  const applyTheme = async (mode: ThemeMode): Promise<ThemeApplyResult> => {
    if (chrome?.ownedProcess === false)
      throw egoError("EGO_POLICY_DENIED", "Cannot restart borrowed Dock Cairn");
    if (
      (chrome?.shellMode === "native" || Boolean(chrome?.cdpSocketPath)) &&
      host
    ) {
      const result = await host.applyTheme(mode);
      currentShell = result.resolved;
      return result;
    }
    const before =
      currentShell ??
      (currentShell = resolveTheme(preferredThemeMode(process.env)));
    await writeThemePreference(mode);
    const resolved = resolveTheme(mode);
    // Stage before the restart snapshot so restored home tabs carry the
    // resolved theme in their URL rather than relying on localStorage.
    host?.stageHomeTheme(resolved);
    if (!themeRestartNeeded(before, mode))
      return { mode, resolved, restarted: false };
    if (stopping || recovering || crashTimer)
      return { mode, resolved, restarted: false, deferred: true };
    recovering = true;
    host?.beginRecovery();
    try {
      await supervisorLog.append({
        event: "restart",
        reason: "theme",
        previous: before,
        next: resolved,
      });
      await chrome?.close().catch(() => {});
      const next = await launchChrome(directory, themeRestartEnv(), {
        themeMode: resolved,
      });
      watchChrome(next);
      chrome = next;
      if (!host) {
        host = new LinuxHost(next, directory);
        host.setThemeHandler(applyTheme);
        await next.bridge.call("Target.setDiscoverTargets", { discover: true });
        await host.loadChromeVersionPolicy();
        await host.bootstrap(undefined);
      } else {
        await host.restartChrome(next, "theme");
        await host.loadChromeVersionPolicy();
      }
      currentShell = resolved;
      await supervisorLog.append({
        event: "restart",
        generation: host.hostGeneration,
        reason: "theme",
        mode,
      });
      return { mode, resolved, restarted: true };
    } catch (restartError: any) {
      await supervisorLog.append({
        event: "giveup",
        reason: "theme_restart_failed",
        error: String(restartError?.message ?? restartError).slice(0, 400),
      });
      throw restartError;
    } finally {
      recovering = false;
      host?.endRecovery();
    }
  };

  void (async () => {
    try {
      const preloadedLocks = new AccountLocks(directory);
      const launched = await openChrome(directory);
      if (stopping) {
        await launched.close().catch(() => {});
        return;
      }
      chrome = launched;
      const [saved] = await Promise.all([
        chrome.ownedProcess
          ? store.load({ ...(ttlMs ? { ttlMs } : {}) })
          : undefined,
        preloadedLocks.load(),
        sweepDeletingProfiles().catch(() => {}),
      ]);
      if (stopping) return;
      delete process.env.CAIRN_BOOT_URL;
      if (saved?.restartTimestamps?.length) {
        policy.restore(saved.restartTimestamps);
      }
      watchChrome(chrome);
      host = new LinuxHost(chrome, directory, { locks: preloadedLocks });
      host.setThemeHandler(applyTheme);
      await Promise.all([
        host.loadChromeVersionPolicy(),
        chrome.bridge.call("Target.setDiscoverTargets", { discover: true }),
      ]);
      await host.bootstrap(saved);
      if (stopping) return;
      let probed: HostChrome | undefined;
      watchdog = new Watchdog(
        () =>
          (probed = chrome!).bridge.call(
            "Browser.getVersion",
            {},
            undefined,
            5_000,
          ),
        (afterFails) => {
          if (stopping || recovering || chrome !== probed) return;
          void supervisorLog.append({ event: "hung", afterFails });
          if (chrome?.ownedProcess === false) {
            shutdownOnBrowserClose();
            return;
          }
          try {
            chrome?.process.kill("SIGKILL");
          } catch {}
        },
        { intervalMs: 10_000, timeoutMs: 5_000, failures: 3 },
      );
      watchdog.start();
      resolveReady();
    } catch (startupError) {
      rejectReady(startupError as Error);
    }
  })();
  try {
    await ready;
  } catch (error) {
    await close(false);
    throw error;
  }
  void store.flush().catch(() => {});
}

const GOOGLE_SIGNIN_FALLBACK_URL = "https://accounts.google.com/ServiceLogin";
const GOOGLE_REJECTED_PATH_RE = /^\/(?:v\d+\/)?signin\/rejected(?:\/|$)/i;
const CAIRN_MANAGED_BIN_RE = /^(?:cairn(?:-.*)?|electron)$/i;
const CAIRN_MANAGED_PATH_RE = /(?:^|\/)opt\/cairn(?:\/|$)/i;
const LOOPBACK_AUTH_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const HOST_SYSTEM_BROWSER_PATHS = [
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/brave-browser",
  "/usr/bin/firefox",
];
const HOST_SYSTEM_BROWSER_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "brave-browser",
  "firefox",
];

function isGoogleAuthRejectionUrl(rawUrl: string): boolean {
  if (!rawUrl || /[\r\n\0]/.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.hostname !== "accounts.google.com") return false;
    return (
      GOOGLE_REJECTED_PATH_RE.test(parsed.pathname) ||
      parsed.searchParams.get("error") === "disallowed_useragent"
    );
  } catch {
    return false;
  }
}

function resolveExternalAuthUrlForHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed) || trimmed.startsWith("-")) {
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }
  if (
    parsed.hostname === "accounts.google.com" &&
    GOOGLE_REJECTED_PATH_RE.test(parsed.pathname)
  ) {
    const cont = parsed.searchParams.get("continue")?.trim() ?? "";
    if (cont && !/[\r\n\0]/.test(cont) && !cont.startsWith("-")) {
      try {
        const contUrl = new URL(cont);
        const isRejected =
          contUrl.hostname === "accounts.google.com" &&
          GOOGLE_REJECTED_PATH_RE.test(contUrl.pathname);
        if (
          !isRejected &&
          (contUrl.protocol === "https:" ||
            (contUrl.protocol === "http:" &&
              LOOPBACK_AUTH_HOSTS.has(contUrl.hostname.toLowerCase())))
        ) {
          return contUrl.href;
        }
      } catch {}
    }
    return GOOGLE_SIGNIN_FALLBACK_URL;
  }
  return trimmed;
}

function isHostExecutable(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isCairnManagedPathForHost(filePath: string): boolean {
  const check = (value: string): boolean => {
    const normalized = value.replace(/\\/g, "/");
    return (
      CAIRN_MANAGED_BIN_RE.test(basename(normalized)) ||
      CAIRN_MANAGED_PATH_RE.test(normalized)
    );
  };
  if (check(filePath)) return true;
  try {
    return check(realpathSync(filePath));
  } catch {
    return false;
  }
}

function resolveHostBrowserCandidate(
  candidate: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || trimmed.includes("/")) {
    return isHostExecutable(trimmed) && !isCairnManagedPathForHost(trimmed)
      ? trimmed
      : undefined;
  }
  for (const dir of (env.PATH ?? "").split(":").filter(Boolean)) {
    const full = joinPath(dir, trimmed);
    if (isHostExecutable(full) && !isCairnManagedPathForHost(full)) {
      return full;
    }
  }
  return undefined;
}

function findUninstrumentedSystemBrowserForHost(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const override = env.CAIRN_SYSTEM_BROWSER_BIN?.trim();
  if (override) {
    const hit = resolveHostBrowserCandidate(override, env);
    if (hit) return hit;
  }
  for (const fixedPath of HOST_SYSTEM_BROWSER_PATHS) {
    if (isHostExecutable(fixedPath) && !isCairnManagedPathForHost(fixedPath)) {
      return fixedPath;
    }
  }
  for (const name of HOST_SYSTEM_BROWSER_NAMES) {
    const hit = resolveHostBrowserCandidate(name, env);
    if (hit) return hit;
  }
  return undefined;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  runLinuxHost(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
