// Honest OS isolation budget probe (never mislabels Node flags as an OS sandbox).

export type IsolationStatus = "ENFORCED" | "UNSUPPORTED" | "DENIED";

export type IsolationBudgetRequest = {
  maxMemoryMb?: number;
  maxTimeoutMs?: number;
  requireMemoryRlimit?: boolean;
  requireNetworkIsolation?: boolean;
  requireFilesystemIsolation?: boolean;
  requireProcessGroupKill?: boolean;
  hasRlimitWrapper?: boolean;
};

export type IsolationBudgetReceipt = {
  platform: NodeJS.Platform;
  status: IsolationStatus;
  capabilities: {
    processGroupKill: boolean;
    posixRlimitMemory: boolean;
    osNetworkSandbox: boolean;
    osFilesystemSandbox: boolean;
  };
  effective: {
    maxMemoryMb: number;
    maxTimeoutMs: number;
  };
  reasons: readonly string[];
};

const DEFAULT_MAX_MEMORY_MB = 512;
const DEFAULT_MAX_TIMEOUT_MS = 30_000;

/** Map kernel/syscall errnos honestly without treating unsupported as enforced. */
export function classifyIsolationErrno(err: unknown): IsolationStatus {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  if (
    code === "ENOSYS" ||
    code === "EINVAL" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP"
  ) {
    return "UNSUPPORTED";
  }
  return "DENIED";
}

export function probeIsolationBudget(
  req: IsolationBudgetRequest = {},
  platform: NodeJS.Platform = process.platform,
): IsolationBudgetReceipt {
  const maxMemoryMb =
    typeof req.maxMemoryMb === "number" &&
    Number.isFinite(req.maxMemoryMb) &&
    req.maxMemoryMb > 0
      ? Math.floor(req.maxMemoryMb)
      : DEFAULT_MAX_MEMORY_MB;
  const maxTimeoutMs =
    typeof req.maxTimeoutMs === "number" &&
    Number.isFinite(req.maxTimeoutMs) &&
    req.maxTimeoutMs > 0
      ? Math.floor(req.maxTimeoutMs)
      : DEFAULT_MAX_TIMEOUT_MS;

  const isPosix = platform === "linux" || platform === "darwin";
  const capabilities = {
    processGroupKill: isPosix,
    // Pure Node does not set RLIMIT_AS by itself unless launched via an OS wrapper.
    posixRlimitMemory: platform === "linux" && req.hasRlimitWrapper === true,
    // Pure Node processes cannot assert kernel network/FS sandboxing on their own.
    osNetworkSandbox: false,
    osFilesystemSandbox: false,
  };

  const reasons: string[] = [];
  if (req.requireNetworkIsolation && !capabilities.osNetworkSandbox) {
    reasons.push("os_network_sandbox_unavailable");
  }
  if (req.requireFilesystemIsolation && !capabilities.osFilesystemSandbox) {
    reasons.push("os_filesystem_sandbox_unavailable");
  }
  if (req.requireMemoryRlimit && !capabilities.posixRlimitMemory) {
    reasons.push("posix_rlimit_wrapper_unavailable");
  }
  if (req.requireProcessGroupKill && !capabilities.processGroupKill) {
    reasons.push("process_group_kill_unavailable");
  }

  let status: IsolationStatus;
  if (reasons.length > 0) {
    status =
      req.requireNetworkIsolation || req.requireFilesystemIsolation
        ? "DENIED"
        : "UNSUPPORTED";
  } else if (isPosix) {
    status = "ENFORCED";
  } else {
    status = "UNSUPPORTED";
    reasons.push("non_posix_platform");
  }

  return Object.freeze({
    platform,
    status,
    capabilities: Object.freeze(capabilities),
    effective: Object.freeze({ maxMemoryMb, maxTimeoutMs }),
    reasons: Object.freeze(reasons),
  });
}

/**
 * Terminate a detached POSIX child process group safely.
 * Returns false on non-POSIX or invalid PIDs without throwing.
 */
export function terminateProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGTERM",
  killFn: (
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => boolean = process.kill,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "linux" && platform !== "darwin") {
    return false;
  }
  if (!Number.isSafeInteger(pid) || (pid as number) <= 1) {
    return false;
  }
  try {
    killFn(-(pid as number), signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ESRCH";
  }
}
