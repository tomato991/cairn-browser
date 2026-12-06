import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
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
import { dirname, join, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";
import {
  HostWriteBarrier,
  type StoredBarrierMutation,
} from "./engine/write-barrier.js";
import { hostDirectory } from "./linux/client.js";
import { egoError } from "./linux/task-spaces.js";
import {
  normalizeHttpOrigin,
  redactCredentialRefs,
} from "./security/action-policy.js";
import type { AuditLog } from "./security/audit.js";

export const SCHEDULE_SCHEMA_VERSION = 1;
export const MAX_SCHEDULE_STORE_BYTES = 1024 * 1024;
export const MAX_SCHEDULE_JOBS = 128;
export const MIN_EVERY_MS = 1000;
export const MAX_EVERY_MS = 365 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_STEPS = 25;
export const MAX_ALLOWED_STEPS = 500;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_ALLOWED_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const MAX_CRON_SEARCH_YEARS = 8;

const MAX_CONSECUTIVE_FAILURES_CAP = 100;
const MAX_NEXT_COUNT = 100;
const MS_PER_MINUTE = 60_000;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};
const CRON_MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};
const VALIDATION_ERROR_CODES = new Set([
  "SCHEDULE_INVALID_EXPR",
  "ERR_CRON_UNSATISFIABLE_DATE",
  "SCHEDULE_INVALID_ARGUMENT",
  "SCHEDULE_INVALID_POLICY",
  "SCHEDULE_DUPLICATE_ID",
  "SCHEDULE_LIMIT_EXCEEDED",
]);

export const SCHEDULE_USAGE = `cairn schedule <action> [options]

Actions:
  add      --name <n> --expr "<cron|@every>" --space <id>
           [--policy read-only|barrier-commit] [--playbook <id>]
           [--url <https://...>] [--id <id>] [--max-steps <n>]
           [--timeout-ms <ms>] [--max-failures <n>] [--state-dir <dir>] [--json]
  list     [--space <id>] [--state active|paused|paused_circuit_open]
           [--state-dir <dir>] [--json]
  get      --id <id> [--state-dir <dir>] [--json]
  pause    --id <id> [--state-dir <dir>] [--json]
  resume   --id <id> [--state-dir <dir>] [--json]
  remove   --id <id> [--state-dir <dir>] [--json]
  next     --expr "<cron|@every>" [--count <n>] [--from <iso|epochMs>] [--json]
  tick     [--dry-run] [--limit <n>] [--state-dir <dir>] [--json]
`;

export type WritableLike = {
  write(chunk: string): unknown;
};

export type SchedulePolicy = "read-only" | "barrier-commit";
export type ScheduleJobState = "active" | "paused" | "paused_circuit_open";

export type ParsedCronExpr = {
  kind: "cron";
  raw: string;
  minutes: readonly number[];
  hours: readonly number[];
  doms: readonly number[];
  months: readonly number[];
  dows: readonly number[];
  domWildcard: boolean;
  dowWildcard: boolean;
};

export type ParsedEveryExpr = {
  kind: "every";
  raw: string;
  intervalMs: number;
};

export type ParsedScheduleExpr = ParsedCronExpr | ParsedEveryExpr;

export type CircuitBreakerConfig = {
  maxSteps: number;
  timeoutMs: number;
  maxConsecutiveFailures: number;
};

export type ScheduledJob = {
  id: string;
  name: string;
  expr: string;
  spaceId: string;
  policy: SchedulePolicy;
  playbookId?: string;
  targetUrl?: string;
  circuitBreaker: CircuitBreakerConfig;
  state: ScheduleJobState;
  createdAtMs: number;
  updatedAtMs: number;
  nextRunAtMs: number;
  lastRunAtMs?: number;
  lastStatus?: "ok" | "error" | "timeout" | "max_steps" | "policy_denied";
  lastError?: string;
  runCount: number;
  consecutiveFailures: number;
};

export type ScheduleStoreState = {
  version: 1;
  savedAtMs: number;
  jobs: ScheduledJob[];
};

export type ScheduleRunContext = {
  job: ScheduledJob;
  signal: AbortSignal;
  barrier: HostWriteBarrier;
  recordStep: () => number;
  stepsUsed: () => number;
};

export type ScheduleExecutor = (
  ctx: ScheduleRunContext,
) => Promise<{ ok?: boolean; summary?: string } | void>;

export type ScheduleCommitApproval = {
  commitHash: string;
  signature: string;
  signingKey: string;
};

export type ScheduleRunOutcome = {
  jobId: string;
  status: NonNullable<ScheduledJob["lastStatus"]>;
  startedAtMs: number;
  endedAtMs: number;
  elapsedMs: number;
  stepsUsed: number;
  blockedMutations: number;
  pendingCommitCount: number;
  circuitOpened: boolean;
  nextRunAtMs: number;
  error?: string;
  commitHash?: string;
  pendingCommitToken?: string;
};

export type ScheduleAction =
  "add" | "list" | "get" | "pause" | "resume" | "remove" | "next" | "tick";

export type AddScheduledJobInput = {
  id?: string;
  name: string;
  expr: string;
  spaceId: string;
  policy?: SchedulePolicy;
  playbookId?: string;
  targetUrl?: string;
  circuitBreaker?: Partial<CircuitBreakerConfig>;
};

export type ParsedScheduleCommand = {
  kind: "command";
  action: ScheduleAction;
  id?: string;
  name?: string;
  expr?: string;
  spaceId?: string;
  policy?: string;
  playbookId?: string;
  targetUrl?: string;
  maxSteps?: number;
  timeoutMs?: number;
  maxFailures?: number;
  stateFilter?: string;
  count?: number;
  fromMs?: number;
  limit?: number;
  dryRun: boolean;
  stateDir?: string;
  json: boolean;
};

export type ParsedScheduleArgs =
  | { kind: "help" }
  | { kind: "error"; message: string; json: boolean }
  | ParsedScheduleCommand;

export type RunScheduleCliOptions = {
  argv: readonly string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  executor?: ScheduleExecutor;
  nowMs?: () => number;
};

type CompiledCronMasks = {
  minuteMask: bigint;
  hourMask: number;
  domMask: number;
  monthMask: number;
  dowMask: number;
  firstMinute: number;
  firstHour: number;
  firstMonth: number;
};

const COMPILED_CRON_CACHE = new WeakMap<ParsedCronExpr, CompiledCronMasks>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateSafeId(
  value: unknown,
  label: string,
  pattern = SAFE_ID_RE,
): string {
  if (typeof value !== "string") {
    throw egoError("SCHEDULE_INVALID_ARGUMENT", `${label} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed) || !pattern.test(trimmed)) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      `${label} contains invalid characters`,
    );
  }
  return trimmed;
}

function validateJobName(value: unknown): string {
  if (typeof value !== "string") {
    throw egoError("SCHEDULE_INVALID_ARGUMENT", "job name must be a string");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "job name must be 1..128 printable characters",
    );
  }
  return trimmed;
}

function validateSchedulePolicy(value: unknown): SchedulePolicy {
  if (value === undefined) return "read-only";
  if (value === "read-only" || value === "barrier-commit") {
    return value;
  }
  throw egoError(
    "SCHEDULE_INVALID_POLICY",
    `invalid schedule policy: ${String(value)} (expected read-only or barrier-commit)`,
  );
}

function validateTargetUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw egoError("SCHEDULE_INVALID_ARGUMENT", "targetUrl must be a string");
  }
  const origin = normalizeHttpOrigin(value);
  if (!origin) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "targetUrl must be an https:// or loopback http:// URL",
    );
  }
  const parsed = new URL(value.trim());
  if (parsed.username || parsed.password) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "targetUrl must not embed userinfo credentials",
    );
  }
  if (
    parsed.protocol === "http:" &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "non-loopback http:// targetUrl is forbidden; use https://",
    );
  }
  return parsed.toString();
}

function validateCircuitBreaker(raw: unknown): CircuitBreakerConfig {
  if (raw !== undefined && !isPlainRecord(raw)) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "circuitBreaker must be an object",
    );
  }
  const input = (raw ?? {}) as Record<string, unknown>;
  const maxSteps =
    input.maxSteps === undefined ? DEFAULT_MAX_STEPS : input.maxSteps;
  const timeoutMs =
    input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
  const maxConsecutiveFailures =
    input.maxConsecutiveFailures === undefined
      ? DEFAULT_MAX_CONSECUTIVE_FAILURES
      : input.maxConsecutiveFailures;

  if (
    typeof maxSteps !== "number" ||
    !Number.isInteger(maxSteps) ||
    maxSteps < 1 ||
    maxSteps > MAX_ALLOWED_STEPS
  ) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      `maxSteps must be an integer between 1 and ${MAX_ALLOWED_STEPS}`,
    );
  }
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_ALLOWED_TIMEOUT_MS
  ) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      `timeoutMs must be an integer between 1 and ${MAX_ALLOWED_TIMEOUT_MS}`,
    );
  }
  if (
    typeof maxConsecutiveFailures !== "number" ||
    !Number.isInteger(maxConsecutiveFailures) ||
    maxConsecutiveFailures < 1 ||
    maxConsecutiveFailures > MAX_CONSECUTIVE_FAILURES_CAP
  ) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      `maxConsecutiveFailures must be an integer between 1 and ${MAX_CONSECUTIVE_FAILURES_CAP}`,
    );
  }

  return { maxSteps, timeoutMs, maxConsecutiveFailures };
}

function parseCronToken(
  token: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
): number {
  const lower = token.toLowerCase();
  if (aliases && Object.hasOwn(aliases, lower)) {
    return aliases[lower];
  }
  if (!/^\d+$/.test(token)) {
    throw egoError("SCHEDULE_INVALID_EXPR", `invalid cron token: ${token}`);
  }
  const num = Number(token);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw egoError(
      "SCHEDULE_INVALID_EXPR",
      `cron value ${token} out of range [${min}, ${max}]`,
    );
  }
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeValue?: (value: number) => number,
): number[] {
  if (!field) {
    throw egoError("SCHEDULE_INVALID_EXPR", "empty cron field");
  }
  const values = new Set<number>();
  const parts = field.split(",");
  for (const part of parts) {
    if (!part) {
      throw egoError(
        "SCHEDULE_INVALID_EXPR",
        `empty cron list item in ${field}`,
      );
    }
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw egoError(
        "SCHEDULE_INVALID_EXPR",
        `invalid cron step syntax: ${part}`,
      );
    }
    const base = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1];
      if (!/^\d+$/.test(stepStr)) {
        throw egoError("SCHEDULE_INVALID_EXPR", `invalid cron step: ${part}`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step < 1) {
        throw egoError(
          "SCHEDULE_INVALID_EXPR",
          `cron step must be >= 1: ${part}`,
        );
      }
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === "*") {
      rangeStart = min;
      rangeEnd = max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw egoError("SCHEDULE_INVALID_EXPR", `invalid cron range: ${part}`);
      }
      rangeStart = parseCronToken(bounds[0], min, max, aliases);
      rangeEnd = parseCronToken(bounds[1], min, max, aliases);
      if (rangeStart > rangeEnd) {
        throw egoError(
          "SCHEDULE_INVALID_EXPR",
          `cron range start > end: ${part}`,
        );
      }
    } else {
      const single = parseCronToken(base, min, max, aliases);
      rangeStart = single;
      rangeEnd = slashParts.length === 2 ? max : single;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v);
    }
  }

  if (values.size === 0) {
    throw egoError("SCHEDULE_INVALID_EXPR", `empty cron field: ${field}`);
  }
  return [...values].sort((a, b) => a - b);
}

function compileCronMasks(expr: ParsedCronExpr): CompiledCronMasks {
  const cached = COMPILED_CRON_CACHE.get(expr);
  if (cached) return cached;

  let minuteMask = 0n;
  for (const m of expr.minutes) {
    if (Number.isInteger(m) && m >= 0 && m <= 59) {
      minuteMask |= 1n << BigInt(m);
    }
  }
  let hourMask = 0;
  for (const h of expr.hours) {
    if (Number.isInteger(h) && h >= 0 && h <= 23) {
      hourMask |= 1 << h;
    }
  }
  let domMask = 0;
  for (const d of expr.doms) {
    if (Number.isInteger(d) && d >= 1 && d <= 31) {
      domMask |= 1 << d;
    }
  }
  let monthMask = 0;
  for (const mo of expr.months) {
    if (Number.isInteger(mo) && mo >= 1 && mo <= 12) {
      monthMask |= 1 << mo;
    }
  }
  let dowMask = 0;
  for (const dw of expr.dows) {
    const norm = dw === 7 ? 0 : dw;
    if (Number.isInteger(norm) && norm >= 0 && norm <= 6) {
      dowMask |= 1 << norm;
    }
  }

  const compiled: CompiledCronMasks = {
    minuteMask,
    hourMask,
    domMask,
    monthMask,
    dowMask,
    firstMinute: nextSetBigIntBit(minuteMask, 0, 59),
    firstHour: nextSetBit(hourMask, 0, 23),
    firstMonth: nextSetBit(monthMask, 1, 12),
  };
  COMPILED_CRON_CACHE.set(expr, compiled);
  return compiled;
}

function nextSetBit(mask: number, from: number, max: number): number {
  for (let bit = from; bit <= max; bit += 1) {
    if ((mask & (1 << bit)) !== 0) return bit;
  }
  return -1;
}

function nextSetBigIntBit(mask: bigint, from: number, max: number): number {
  for (let bit = from; bit <= max; bit += 1) {
    if ((mask & (1n << BigInt(bit))) !== 0n) return bit;
  }
  return -1;
}

function isUtcLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) return isUtcLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/** Parses a 5-field UTC cron expression, cron macro, or `@every <n><s|m|h|d>` interval. */
export function parseScheduleExpr(expr: string): ParsedScheduleExpr {
  if (typeof expr !== "string") {
    throw egoError(
      "SCHEDULE_INVALID_EXPR",
      "schedule expression must be a string",
    );
  }
  const trimmed = expr.trim();
  if (!trimmed || trimmed.length > 256) {
    throw egoError(
      "SCHEDULE_INVALID_EXPR",
      "schedule expression is empty or too long",
    );
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("@every")) {
    const match = /^@every\s+(\d+)(s|m|h|d)$/i.exec(trimmed);
    if (!match) {
      throw egoError(
        "SCHEDULE_INVALID_EXPR",
        `invalid @every expression: ${trimmed}`,
      );
    }
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const unitMs =
      unit === "s"
        ? 1000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
    const intervalMs = amount * unitMs;
    if (
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < MIN_EVERY_MS ||
      intervalMs > MAX_EVERY_MS
    ) {
      throw egoError(
        "SCHEDULE_INVALID_EXPR",
        `@every interval must be between ${MIN_EVERY_MS}ms and ${MAX_EVERY_MS}ms`,
      );
    }
    return { kind: "every", raw: trimmed, intervalMs };
  }

  const expanded = Object.hasOwn(CRON_MACROS, lower)
    ? CRON_MACROS[lower]
    : trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw egoError(
      "SCHEDULE_INVALID_EXPR",
      `cron expression must have 5 fields: ${trimmed}`,
    );
  }

  const [minField, hourField, domField, monthField, dowField] = fields;
  const minutes = parseCronField(minField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const doms = parseCronField(domField, 1, 31);
  const months = parseCronField(monthField, 1, 12, MONTH_ALIASES);
  const dows = parseCronField(dowField, 0, 7, DOW_ALIASES, (v) =>
    v === 7 ? 0 : v,
  );
  const domWildcard = domField === "*";
  const dowWildcard = dowField === "*";

  if (dowWildcard) {
    let anyPossibleDate = false;
    for (const month of months) {
      const maxDays = MAX_DAYS_IN_MONTH[month];
      for (const dom of doms) {
        if (dom <= maxDays) {
          anyPossibleDate = true;
          break;
        }
      }
      if (anyPossibleDate) break;
    }
    if (!anyPossibleDate) {
      throw egoError(
        "SCHEDULE_INVALID_EXPR",
        `ERR_CRON_UNSATISFIABLE_DATE: no calendar date matches ${trimmed}`,
      );
    }
  }

  const parsed: ParsedCronExpr = {
    kind: "cron",
    raw: trimmed,
    minutes,
    hours,
    doms,
    months,
    dows,
    domWildcard,
    dowWildcard,
  };
  compileCronMasks(parsed);
  return parsed;
}

function cronDayMatches(
  parsed: ParsedCronExpr,
  masks: CompiledCronMasks,
  year: number,
  month: number,
  dom: number,
): boolean {
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  const domMatch = (masks.domMask & (1 << dom)) !== 0;
  if (parsed.dowWildcard) return domMatch;
  const dow = new Date(Date.UTC(year, month - 1, dom)).getUTCDay();
  const dowMatch = (masks.dowMask & (1 << dow)) !== 0;
  if (parsed.domWildcard) return dowMatch;
  // INVARIANT: Vixie cron uses DOM OR DOW union when both fields are restricted.
  return domMatch || dowMatch;
}

/** Computes the earliest run timestamp strictly greater than `afterMs` in UTC. */
export function nextRunAt(
  expr: string | ParsedScheduleExpr,
  afterMs: number,
): number {
  if (typeof afterMs !== "number" || !Number.isFinite(afterMs)) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "afterMs must be a finite number",
    );
  }
  const parsed = typeof expr === "string" ? parseScheduleExpr(expr) : expr;
  if (parsed.kind === "every") {
    if (
      !Number.isSafeInteger(parsed.intervalMs) ||
      parsed.intervalMs < MIN_EVERY_MS ||
      parsed.intervalMs > MAX_EVERY_MS
    ) {
      throw egoError("SCHEDULE_INVALID_EXPR", "invalid @every intervalMs");
    }
    return Math.floor(afterMs) + parsed.intervalMs;
  }

  const masks = compileCronMasks(parsed);
  if (
    masks.firstMinute < 0 ||
    masks.firstHour < 0 ||
    masks.firstMonth < 0 ||
    masks.domMask === 0 ||
    masks.dowMask === 0
  ) {
    throw egoError(
      "ERR_CRON_UNSATISFIABLE_DATE",
      "ERR_CRON_UNSATISFIABLE_DATE: cron expression has an empty field mask",
    );
  }

  const startMs =
    Math.floor(afterMs / MS_PER_MINUTE) * MS_PER_MINUTE + MS_PER_MINUTE;
  const startDate = new Date(startMs);
  let year = startDate.getUTCFullYear();
  let month = startDate.getUTCMonth() + 1;
  let dom = startDate.getUTCDate();
  let hour = startDate.getUTCHours();
  let minute = startDate.getUTCMinutes();
  const maxYear = year + MAX_CRON_SEARCH_YEARS;

  while (year <= maxYear) {
    const nextMonth = nextSetBit(masks.monthMask, month, 12);
    if (nextMonth === -1) {
      year += 1;
      month = masks.firstMonth;
      dom = 1;
      hour = masks.firstHour;
      minute = masks.firstMinute;
      continue;
    }
    if (nextMonth !== month) {
      month = nextMonth;
      dom = 1;
      hour = masks.firstHour;
      minute = masks.firstMinute;
    }

    const daysInMonth = daysInUtcMonth(year, month);
    if (dom > daysInMonth) {
      month += 1;
      if (month > 12) {
        year += 1;
        month = masks.firstMonth;
      }
      dom = 1;
      hour = masks.firstHour;
      minute = masks.firstMinute;
      continue;
    }

    if (parsed.dowWildcard) {
      const nextDom = nextSetBit(masks.domMask, dom, daysInMonth);
      if (nextDom === -1) {
        month += 1;
        if (month > 12) {
          year += 1;
          month = masks.firstMonth;
        }
        dom = 1;
        hour = masks.firstHour;
        minute = masks.firstMinute;
        continue;
      }
      if (nextDom !== dom) {
        dom = nextDom;
        hour = masks.firstHour;
        minute = masks.firstMinute;
      }
    } else if (!cronDayMatches(parsed, masks, year, month, dom)) {
      dom += 1;
      hour = masks.firstHour;
      minute = masks.firstMinute;
      continue;
    }

    const nextHour = nextSetBit(masks.hourMask, hour, 23);
    if (nextHour === -1) {
      dom += 1;
      hour = masks.firstHour;
      minute = masks.firstMinute;
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = masks.firstMinute;
    }

    const nextMinute = nextSetBigIntBit(masks.minuteMask, minute, 59);
    if (nextMinute === -1) {
      hour += 1;
      minute = masks.firstMinute;
      continue;
    }
    minute = nextMinute;

    return Date.UTC(year, month - 1, dom, hour, minute, 0, 0);
  }

  throw egoError(
    "ERR_CRON_UNSATISFIABLE_DATE",
    `ERR_CRON_UNSATISFIABLE_DATE: no UTC date matched within ${MAX_CRON_SEARCH_YEARS} years`,
  );
}

/** Creates a fail-closed HostWriteBarrier scoped to a job and its task space. */
export function createJobBarrier(
  job: Pick<ScheduledJob, "id" | "spaceId" | "policy">,
): HostWriteBarrier {
  // INVARIANT: Scheduled jobs always run with mode "block"; headless runs never start in "allow".
  return new HostWriteBarrier({
    branchId: `sched-${job.spaceId}-${job.id}`,
    mode: "block",
  });
}

/** Computes a deterministic SHA-256 digest over pending write-barrier commit candidates. */
export function computeCommitHash(
  candidates: readonly StoredBarrierMutation[],
): string {
  const canonical = candidates.map((entry) => ({
    method: entry.record.method,
    url: entry.rawUrl,
    bodySha256:
      entry.replayBody !== undefined
        ? createHash("sha256").update(entry.replayBody, "utf8").digest("hex")
        : null,
  }));
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

/** Produces an HMAC-SHA256 signature authorizing replay of a pending commit hash. */
export function signCommitHash(
  commitHash: string,
  signingKey: string,
  jobId = "",
  spaceId = "",
): string {
  return createHmac("sha256", signingKey)
    .update(`${jobId}:${spaceId}:${commitHash}`, "utf8")
    .digest("hex");
}

function buildPendingCommitToken(
  jobId: string,
  spaceId: string,
  commitHash: string,
): string {
  const tag = createHash("sha256")
    .update(`${jobId}:${spaceId}:${commitHash}`, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `wb-pending-${tag}`;
}

function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function verifyCommitApproval(
  approval: ScheduleCommitApproval | undefined,
  commitHash: string,
  jobId: string,
  spaceId: string,
): boolean {
  if (!approval) return false;
  if (
    typeof approval.signingKey !== "string" ||
    approval.signingKey.length === 0
  ) {
    return false;
  }
  if (!safeEqualHex(approval.commitHash, commitHash)) {
    return false;
  }
  const expectedSig = signCommitHash(
    commitHash,
    approval.signingKey,
    jobId,
    spaceId,
  );
  return safeEqualHex(approval.signature, expectedSig);
}

function validatePersistedJob(raw: unknown): ScheduledJob {
  if (!isPlainRecord(raw)) {
    throw new Error("schedule job entry must be an object");
  }
  const id = validateSafeId(raw.id, "job.id");
  const name = validateJobName(raw.name);
  if (typeof raw.expr !== "string") {
    throw new Error("job.expr must be a string");
  }
  parseScheduleExpr(raw.expr);
  const expr = raw.expr.trim();
  const spaceId = validateSafeId(raw.spaceId, "job.spaceId", SAFE_SPACE_ID_RE);
  const policy = validateSchedulePolicy(raw.policy);

  let playbookId: string | undefined;
  if (raw.playbookId !== undefined) {
    playbookId = validateSafeId(raw.playbookId, "job.playbookId");
  }
  let targetUrl: string | undefined;
  if (raw.targetUrl !== undefined) {
    targetUrl = validateTargetUrl(raw.targetUrl);
  }
  const circuitBreaker = validateCircuitBreaker(raw.circuitBreaker);

  if (
    raw.state !== "active" &&
    raw.state !== "paused" &&
    raw.state !== "paused_circuit_open"
  ) {
    throw new Error(`invalid job.state: ${String(raw.state)}`);
  }

  for (const field of ["createdAtMs", "updatedAtMs", "nextRunAtMs"] as const) {
    const v = raw[field];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`invalid job.${field}`);
    }
  }
  if (
    raw.lastRunAtMs !== undefined &&
    (typeof raw.lastRunAtMs !== "number" || !Number.isFinite(raw.lastRunAtMs))
  ) {
    throw new Error("invalid job.lastRunAtMs");
  }
  if (
    raw.lastStatus !== undefined &&
    raw.lastStatus !== "ok" &&
    raw.lastStatus !== "error" &&
    raw.lastStatus !== "timeout" &&
    raw.lastStatus !== "max_steps" &&
    raw.lastStatus !== "policy_denied"
  ) {
    throw new Error(`invalid job.lastStatus: ${String(raw.lastStatus)}`);
  }
  if (raw.lastError !== undefined && typeof raw.lastError !== "string") {
    throw new Error("invalid job.lastError");
  }
  if (
    typeof raw.runCount !== "number" ||
    !Number.isInteger(raw.runCount) ||
    raw.runCount < 0
  ) {
    throw new Error("invalid job.runCount");
  }
  if (
    typeof raw.consecutiveFailures !== "number" ||
    !Number.isInteger(raw.consecutiveFailures) ||
    raw.consecutiveFailures < 0
  ) {
    throw new Error("invalid job.consecutiveFailures");
  }

  return {
    id,
    name,
    expr,
    spaceId,
    policy,
    ...(playbookId !== undefined ? { playbookId } : {}),
    ...(targetUrl !== undefined ? { targetUrl } : {}),
    circuitBreaker,
    state: raw.state,
    createdAtMs: raw.createdAtMs as number,
    updatedAtMs: raw.updatedAtMs as number,
    nextRunAtMs: raw.nextRunAtMs as number,
    ...(raw.lastRunAtMs !== undefined
      ? { lastRunAtMs: raw.lastRunAtMs as number }
      : {}),
    ...(raw.lastStatus !== undefined
      ? { lastStatus: raw.lastStatus as ScheduledJob["lastStatus"] }
      : {}),
    ...(raw.lastError !== undefined
      ? { lastError: raw.lastError as string }
      : {}),
    runCount: raw.runCount,
    consecutiveFailures: raw.consecutiveFailures,
  };
}

/** Validates and clones a ScheduleStoreState payload, rejecting corrupt or oversized data. */
export function validateScheduleStoreState(value: unknown): ScheduleStoreState {
  if (!isPlainRecord(value)) {
    throw new Error("schedule state must be an object");
  }
  if (value.version !== SCHEDULE_SCHEMA_VERSION) {
    throw new Error(
      `unsupported schedule store version: ${String(value.version)}`,
    );
  }
  if (
    typeof value.savedAtMs !== "number" ||
    !Number.isFinite(value.savedAtMs) ||
    value.savedAtMs < 0
  ) {
    throw new Error("schedule store savedAtMs is invalid");
  }
  if (!Array.isArray(value.jobs)) {
    throw new Error("schedule store jobs must be an array");
  }
  if (value.jobs.length > MAX_SCHEDULE_JOBS) {
    throw egoError(
      "SCHEDULE_LIMIT_EXCEEDED",
      `schedule job count exceeds limit (${MAX_SCHEDULE_JOBS})`,
    );
  }

  const seenIds = new Set<string>();
  const jobs: ScheduledJob[] = [];
  for (const rawJob of value.jobs) {
    const job = validatePersistedJob(rawJob);
    if (seenIds.has(job.id)) {
      throw egoError("SCHEDULE_DUPLICATE_ID", `duplicate job id: ${job.id}`);
    }
    seenIds.add(job.id);
    jobs.push(job);
  }

  return {
    version: SCHEDULE_SCHEMA_VERSION,
    savedAtMs: value.savedAtMs,
    jobs,
  };
}

function emptyStoreState(nowMs = Date.now()): ScheduleStoreState {
  return {
    version: SCHEDULE_SCHEMA_VERSION,
    savedAtMs: nowMs,
    jobs: [],
  };
}

function cloneJob(job: ScheduledJob): ScheduledJob {
  return {
    ...job,
    circuitBreaker: { ...job.circuitBreaker },
  };
}

export function resolveScheduleStateDir(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (stateDir) return resolve(stateDir);
  const effectiveEnv = env.CAIRN_LINUX_STATE_DIR
    ? { ...env, EGO_LINUX_STATE_DIR: env.CAIRN_LINUX_STATE_DIR }
    : env;
  return hostDirectory(effectiveEnv);
}

/** Atomic, private-mode (`0o700`/`0o600`) durable persistence for scheduled jobs. */
export class ScheduleStore {
  readonly directory: string;
  readonly file: string;
  readonly quarantineFile: string;

  constructor(directory: string) {
    this.directory = resolve(directory);
    this.file = join(this.directory, "schedules.json");
    this.quarantineFile = join(this.directory, "schedules.json.quarantine");
  }

  async load(): Promise<{ state: ScheduleStoreState; quarantined: boolean }> {
    let info;
    try {
      info = await lstat(this.file);
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return { state: emptyStoreState(), quarantined: false };
      }
      await this.quarantine(error?.message ?? "lstat failed");
      return { state: emptyStoreState(), quarantined: true };
    }

    try {
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error("schedule state file is not a regular file");
      }
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        throw new Error("schedule state file owner mismatch");
      }
      if (info.size > MAX_SCHEDULE_STORE_BYTES) {
        throw new Error("schedule state file exceeds max size");
      }
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw);
      return { state: validateScheduleStoreState(parsed), quarantined: false };
    } catch (error: any) {
      await this.quarantine(error?.message ?? "corrupt schedule store");
      return { state: emptyStoreState(), quarantined: true };
    }
  }

  async save(state: ScheduleStoreState): Promise<void> {
    const validated = validateScheduleStoreState(state);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await chmod(dirname(this.file), 0o700).catch(() => {});

    const payload = `${JSON.stringify(validated)}\n`;
    if (Buffer.byteLength(payload, "utf8") > MAX_SCHEDULE_STORE_BYTES) {
      throw egoError(
        "SCHEDULE_LIMIT_EXCEEDED",
        `serialized schedule store exceeds ${MAX_SCHEDULE_STORE_BYTES} bytes`,
      );
    }

    const tmp = `${this.file}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
    let handle;
    try {
      handle = await open(tmp, "wx", 0o600);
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
      const dirHandle = await open(dirname(this.file), "r");
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // Directory fsync is best effort on filesystems that reject it.
    }
  }

  async quarantine(reason?: string): Promise<void> {
    try {
      await rename(this.file, this.quarantineFile);
    } catch {
      // Ignore missing source when quarantining.
    }
    if (reason) {
      await appendFile(
        join(this.directory, "schedule.log"),
        `${JSON.stringify({
          ts: new Date().toISOString(),
          event: "quarantine",
          reason: redactCredentialRefs(reason),
        })}\n`,
        { mode: 0o600 },
      ).catch(() => {});
    }
  }

  async list(filter?: {
    spaceId?: string;
    state?: ScheduleJobState;
  }): Promise<ScheduledJob[]> {
    const { state } = await this.load();
    return state.jobs
      .filter((job) => {
        if (filter?.spaceId !== undefined && job.spaceId !== filter.spaceId) {
          return false;
        }
        if (filter?.state !== undefined && job.state !== filter.state) {
          return false;
        }
        return true;
      })
      .map(cloneJob);
  }

  async get(id: string): Promise<ScheduledJob | undefined> {
    const safeId = validateSafeId(id, "id");
    const { state } = await this.load();
    const found = state.jobs.find((job) => job.id === safeId);
    return found ? cloneJob(found) : undefined;
  }

  async add(
    input: AddScheduledJobInput,
    nowMs = Date.now(),
  ): Promise<ScheduledJob> {
    if (!Number.isFinite(nowMs)) {
      throw egoError("SCHEDULE_INVALID_ARGUMENT", "nowMs must be finite");
    }
    const id =
      input.id !== undefined
        ? validateSafeId(input.id, "id")
        : `sched-${randomUUID().slice(0, 12)}`;
    const name = validateJobName(input.name);
    const parsedExpr = parseScheduleExpr(input.expr);
    const spaceId = validateSafeId(input.spaceId, "spaceId", SAFE_SPACE_ID_RE);
    const policy = validateSchedulePolicy(input.policy);
    const playbookId =
      input.playbookId !== undefined
        ? validateSafeId(input.playbookId, "playbookId")
        : undefined;
    const targetUrl =
      input.targetUrl !== undefined
        ? validateTargetUrl(input.targetUrl)
        : undefined;
    const circuitBreaker = validateCircuitBreaker(input.circuitBreaker);

    const { state } = await this.load();
    if (state.jobs.length >= MAX_SCHEDULE_JOBS) {
      throw egoError(
        "SCHEDULE_LIMIT_EXCEEDED",
        `cannot add more than ${MAX_SCHEDULE_JOBS} scheduled jobs`,
      );
    }
    if (state.jobs.some((job) => job.id === id)) {
      throw egoError("SCHEDULE_DUPLICATE_ID", `job id already exists: ${id}`);
    }

    const nextRunAtMs = nextRunAt(parsedExpr, nowMs);
    const job: ScheduledJob = {
      id,
      name,
      expr: parsedExpr.raw,
      spaceId,
      policy,
      ...(playbookId !== undefined ? { playbookId } : {}),
      ...(targetUrl !== undefined ? { targetUrl } : {}),
      circuitBreaker,
      state: "active",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      nextRunAtMs,
      runCount: 0,
      consecutiveFailures: 0,
    };

    state.jobs.push(job);
    state.savedAtMs = nowMs;
    await this.save(state);
    return cloneJob(job);
  }

  async setState(
    id: string,
    nextState: "active" | "paused",
    nowMs = Date.now(),
  ): Promise<ScheduledJob> {
    if (nextState !== "active" && nextState !== "paused") {
      throw egoError(
        "SCHEDULE_INVALID_ARGUMENT",
        `invalid target state: ${String(nextState)}`,
      );
    }
    const safeId = validateSafeId(id, "id");
    const { state } = await this.load();
    const job = state.jobs.find((entry) => entry.id === safeId);
    if (!job) {
      throw egoError(
        "SCHEDULE_NOT_FOUND",
        `scheduled job not found: ${safeId}`,
      );
    }
    job.state = nextState;
    job.updatedAtMs = nowMs;
    if (nextState === "active") {
      job.consecutiveFailures = 0;
    }
    state.savedAtMs = nowMs;
    await this.save(state);
    return cloneJob(job);
  }

  async remove(id: string): Promise<boolean> {
    const safeId = validateSafeId(id, "id");
    const { state } = await this.load();
    const idx = state.jobs.findIndex((entry) => entry.id === safeId);
    if (idx === -1) return false;
    state.jobs.splice(idx, 1);
    state.savedAtMs = Date.now();
    await this.save(state);
    return true;
  }
}

/** Runs a single scheduled job inside its isolated space barrier and circuit breaker. */
export async function runScheduledJob(
  store: ScheduleStore,
  jobId: string,
  executor: ScheduleExecutor,
  opts?: {
    nowMs?: number;
    audit?: AuditLog;
    commitApproval?: ScheduleCommitApproval;
  },
): Promise<ScheduleRunOutcome> {
  if (typeof executor !== "function") {
    throw egoError("SCHEDULE_NO_EXECUTOR", "schedule executor is required");
  }
  const safeId = validateSafeId(jobId, "jobId");
  const loaded = await store.load();
  const jobIndex = loaded.state.jobs.findIndex((j) => j.id === safeId);
  if (jobIndex === -1) {
    throw egoError("SCHEDULE_NOT_FOUND", `scheduled job not found: ${safeId}`);
  }
  const job = loaded.state.jobs[jobIndex];
  const wallStart = Date.now();
  const startedAtMs = opts?.nowMs ?? wallStart;
  if (!Number.isFinite(startedAtMs)) {
    throw egoError("SCHEDULE_INVALID_ARGUMENT", "nowMs must be finite");
  }

  const barrier = createJobBarrier(job);
  const controller = new AbortController();
  let steps = 0;
  let timedOut = false;
  let maxStepsExceeded = false;

  const recordStep = (): number => {
    if (timedOut) {
      throw egoError(
        "SCHEDULE_TIMEOUT",
        `job ${job.id} exceeded timeoutMs (${job.circuitBreaker.timeoutMs}ms)`,
      );
    }
    if (steps >= job.circuitBreaker.maxSteps) {
      maxStepsExceeded = true;
      const err = egoError(
        "SCHEDULE_MAX_STEPS_EXCEEDED",
        `job ${job.id} exceeded maxSteps (${job.circuitBreaker.maxSteps})`,
      );
      controller.abort(err);
      throw err;
    }
    steps += 1;
    return steps;
  };

  const ctx: ScheduleRunContext = {
    job: cloneJob(job),
    signal: controller.signal,
    barrier,
    recordStep,
    stepsUsed: () => steps,
  };

  let execError: unknown;
  let execResult: { ok?: boolean; summary?: string } | void;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = egoError(
          "SCHEDULE_TIMEOUT",
          `job ${job.id} exceeded timeoutMs (${job.circuitBreaker.timeoutMs}ms)`,
        );
        controller.abort(err);
        reject(err);
      }, job.circuitBreaker.timeoutMs);
    });
    execResult = await Promise.race([
      Promise.resolve().then(() => executor(ctx)),
      timeoutPromise,
    ]);
  } catch (err) {
    execError = err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const wallElapsed = Math.max(0, Date.now() - wallStart);
  const endedAtMs =
    opts?.nowMs !== undefined ? startedAtMs + wallElapsed : Date.now();
  const elapsedMs = Math.max(0, endedAtMs - startedAtMs);

  const report = barrier.getReport();
  const blockedMutations = report.blockedCount;

  let status: NonNullable<ScheduledJob["lastStatus"]> = "ok";
  let errorMsg: string | undefined;
  let pendingCommitCount = 0;
  let commitHash: string | undefined;
  let pendingCommitToken: string | undefined;
  let circuitOpened = false;

  const execResultObj =
    execResult && typeof execResult === "object"
      ? (execResult as { ok?: boolean; summary?: string })
      : undefined;
  const returnedFailure = execResultObj?.ok === false;

  if (execError !== undefined || returnedFailure) {
    barrier.markDiscarded();
    pendingCommitCount = 0;
    const errObj = execError as any;
    const errCode =
      typeof errObj?.error_code === "string" ? errObj.error_code : "";
    if (timedOut || errCode === "SCHEDULE_TIMEOUT") {
      status = "timeout";
    } else if (maxStepsExceeded || errCode === "SCHEDULE_MAX_STEPS_EXCEEDED") {
      status = "max_steps";
    } else {
      status = "error";
    }
    const rawMsg =
      typeof errObj?.message === "string"
        ? errObj.message
        : returnedFailure && typeof execResultObj?.summary === "string"
          ? execResultObj.summary
          : "scheduled execution failed";
    errorMsg = redactCredentialRefs(rawMsg);
    job.consecutiveFailures += 1;
    if (job.consecutiveFailures >= job.circuitBreaker.maxConsecutiveFailures) {
      job.state = "paused_circuit_open";
      circuitOpened = true;
    }
  } else if (job.policy === "read-only") {
    barrier.markDiscarded();
    pendingCommitCount = 0;
    status = "ok";
    job.consecutiveFailures = 0;
  } else {
    const candidates = barrier.getCommitCandidates();
    if (candidates.length === 0) {
      pendingCommitCount = 0;
      status = "ok";
      job.consecutiveFailures = 0;
    } else {
      commitHash = computeCommitHash(candidates);
      pendingCommitToken = buildPendingCommitToken(
        job.id,
        job.spaceId,
        commitHash,
      );
      if (
        verifyCommitApproval(
          opts?.commitApproval,
          commitHash,
          job.id,
          job.spaceId,
        )
      ) {
        for (const candidate of candidates) {
          barrier.markCommitted(candidate.record.id);
        }
        pendingCommitCount = 0;
        status = "ok";
        job.consecutiveFailures = 0;
      } else {
        // INVARIANT: Headless barrier-commit fails closed unless given an explicit signed commit hash.
        pendingCommitCount = candidates.length;
        status = "policy_denied";
        errorMsg =
          "BARRIER_COMMIT_BLOCKED: headless barrier-commit cannot auto-commit pending mutations without explicit signed commit hash";
      }
    }
  }

  const nextRunAtMs = nextRunAt(job.expr, endedAtMs);
  job.updatedAtMs = endedAtMs;
  job.lastRunAtMs = startedAtMs;
  job.lastStatus = status;
  if (errorMsg !== undefined) {
    job.lastError = errorMsg;
  } else {
    delete job.lastError;
  }
  job.runCount += 1;
  job.nextRunAtMs = nextRunAtMs;

  loaded.state.savedAtMs = endedAtMs;
  await store.save(loaded.state);

  if (opts?.audit) {
    await opts.audit.write({
      action: "schedule.run",
      decision:
        status === "ok"
          ? "allow"
          : status === "policy_denied"
            ? "hold"
            : "deny",
      reason:
        status === "policy_denied"
          ? "BARRIER_COMMIT_BLOCKED"
          : (errorMsg ?? "ok"),
      ...(job.targetUrl
        ? { origin: normalizeHttpOrigin(job.targetUrl) ?? undefined }
        : {}),
      result: {
        ok: status === "ok",
        name: job.name,
        count: steps,
        blocked: blockedMutations,
        mode: job.policy,
      },
    });
  }

  return {
    jobId: job.id,
    status,
    startedAtMs,
    endedAtMs,
    elapsedMs,
    stepsUsed: steps,
    blockedMutations,
    pendingCommitCount,
    circuitOpened,
    nextRunAtMs,
    ...(errorMsg !== undefined ? { error: errorMsg } : {}),
    ...(commitHash !== undefined ? { commitHash } : {}),
    ...(pendingCommitToken !== undefined ? { pendingCommitToken } : {}),
  };
}

/** Executes all active due jobs in deterministic order up to `opts.limit`. */
export async function runDueJobs(
  store: ScheduleStore,
  executor: ScheduleExecutor,
  opts?: {
    nowMs?: number;
    limit?: number;
    audit?: AuditLog;
    commitApproval?: ScheduleCommitApproval;
  },
): Promise<ScheduleRunOutcome[]> {
  if (typeof executor !== "function") {
    throw egoError("SCHEDULE_NO_EXECUTOR", "schedule executor is required");
  }
  const nowMs = opts?.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw egoError("SCHEDULE_INVALID_ARGUMENT", "nowMs must be finite");
  }
  const limit = opts?.limit ?? MAX_SCHEDULE_JOBS;
  if (!Number.isInteger(limit) || limit < 1) {
    throw egoError(
      "SCHEDULE_INVALID_ARGUMENT",
      "limit must be a positive integer",
    );
  }

  const jobs = await store.list({ state: "active" });
  const due = jobs
    .filter((job) => job.nextRunAtMs <= nowMs)
    .sort((a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id))
    .slice(0, limit);

  const outcomes: ScheduleRunOutcome[] = [];
  for (const job of due) {
    const outcome = await runScheduledJob(store, job.id, executor, {
      nowMs,
      ...(opts?.audit ? { audit: opts.audit } : {}),
      ...(opts?.commitApproval ? { commitApproval: opts.commitApproval } : {}),
    });
    outcomes.push(outcome);
  }
  return outcomes;
}

function parseIntArg(flag: string, raw: string): number | { error: string } {
  if (!/^-?\d+$/.test(raw)) {
    return { error: `${flag} must be an integer` };
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    return { error: `${flag} is out of safe integer range` };
  }
  return parsed;
}

function parseFromTime(raw: string): number | { error: string } {
  if (/^-?\d+$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      return { error: "--from epochMs is not finite" };
    }
    return n;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    return { error: `--from is not a valid ISO timestamp or epochMs: ${raw}` };
  }
  return parsed;
}

/** Parses CLI arguments for `cairn schedule <action>`. */
export function parseScheduleArgs(argv: readonly string[]): ParsedScheduleArgs {
  const jsonRequested = argv.includes("--json");
  if (
    argv.length === 0 ||
    argv[0] === "-h" ||
    argv[0] === "--help" ||
    argv[0] === "help"
  ) {
    return { kind: "help" };
  }

  const sub = argv[0];
  if (
    sub !== "add" &&
    sub !== "list" &&
    sub !== "get" &&
    sub !== "pause" &&
    sub !== "resume" &&
    sub !== "remove" &&
    sub !== "next" &&
    sub !== "tick"
  ) {
    return {
      kind: "error",
      message: `unknown schedule action: ${sub}`,
      json: jsonRequested,
    };
  }

  let id: string | undefined;
  let name: string | undefined;
  let expr: string | undefined;
  let spaceId: string | undefined;
  let policy: string | undefined;
  let playbookId: string | undefined;
  let targetUrl: string | undefined;
  let maxSteps: number | undefined;
  let timeoutMs: number | undefined;
  let maxFailures: number | undefined;
  let stateFilter: string | undefined;
  let count: number | undefined;
  let fromMs: number | undefined;
  let limit: number | undefined;
  let dryRun = false;
  let stateDir: string | undefined;
  let json = false;

  const takeValue = (
    flag: string,
    inline: string | undefined,
    index: number,
  ): { value: string; nextIndex: number } | { error: string } => {
    if (inline !== undefined) {
      if (!inline) return { error: `${flag} requires a value` };
      return { value: inline, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined) {
      return { error: `${flag} requires a value` };
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--dry-run") {
      if (sub !== "tick") {
        return {
          kind: "error",
          message: `--dry-run is only valid with tick`,
          json: jsonRequested,
        };
      }
      dryRun = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inline = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    const valueFlags = new Set([
      "--id",
      "--name",
      "--expr",
      "--space",
      "--policy",
      "--playbook",
      "--url",
      "--max-steps",
      "--timeout-ms",
      "--max-failures",
      "--state",
      "--count",
      "--from",
      "--limit",
      "--state-dir",
    ]);
    if (!valueFlags.has(flag)) {
      return {
        kind: "error",
        message: `unknown or unexpected argument: ${arg}`,
        json: jsonRequested,
      };
    }

    const res = takeValue(flag, inline, i);
    if ("error" in res) {
      return { kind: "error", message: res.error, json: jsonRequested };
    }
    i = res.nextIndex;
    const val = res.value;

    switch (flag) {
      case "--id":
        id = val;
        break;
      case "--name":
        name = val;
        break;
      case "--expr":
        expr = val;
        break;
      case "--space":
        spaceId = val;
        break;
      case "--policy":
        policy = val;
        break;
      case "--playbook":
        playbookId = val;
        break;
      case "--url":
        targetUrl = val;
        break;
      case "--state":
        stateFilter = val;
        break;
      case "--state-dir":
        stateDir = val;
        break;
      case "--max-steps": {
        const parsed = parseIntArg(flag, val);
        if (typeof parsed !== "number") {
          return { kind: "error", message: parsed.error, json: jsonRequested };
        }
        maxSteps = parsed;
        break;
      }
      case "--timeout-ms": {
        const parsed = parseIntArg(flag, val);
        if (typeof parsed !== "number") {
          return { kind: "error", message: parsed.error, json: jsonRequested };
        }
        timeoutMs = parsed;
        break;
      }
      case "--max-failures": {
        const parsed = parseIntArg(flag, val);
        if (typeof parsed !== "number") {
          return { kind: "error", message: parsed.error, json: jsonRequested };
        }
        maxFailures = parsed;
        break;
      }
      case "--count": {
        const parsed = parseIntArg(flag, val);
        if (typeof parsed !== "number") {
          return { kind: "error", message: parsed.error, json: jsonRequested };
        }
        count = parsed;
        break;
      }
      case "--limit": {
        const parsed = parseIntArg(flag, val);
        if (typeof parsed !== "number") {
          return { kind: "error", message: parsed.error, json: jsonRequested };
        }
        limit = parsed;
        break;
      }
      case "--from": {
        const parsed = parseFromTime(val);
        if (typeof parsed !== "number") {
          return { kind: "error", message: parsed.error, json: jsonRequested };
        }
        fromMs = parsed;
        break;
      }
    }
  }

  if (sub === "add") {
    if (!name || !expr || !spaceId) {
      return {
        kind: "error",
        message: "schedule add requires --name, --expr, and --space",
        json: jsonRequested,
      };
    }
  } else if (
    (sub === "get" ||
      sub === "pause" ||
      sub === "resume" ||
      sub === "remove") &&
    !id
  ) {
    return {
      kind: "error",
      message: `schedule ${sub} requires --id <id>`,
      json: jsonRequested,
    };
  } else if (sub === "next" && !expr) {
    return {
      kind: "error",
      message: "schedule next requires --expr <cron|@every>",
      json: jsonRequested,
    };
  }

  return {
    kind: "command",
    action: sub,
    id,
    name,
    expr,
    spaceId,
    policy,
    playbookId,
    targetUrl,
    maxSteps,
    timeoutMs,
    maxFailures,
    stateFilter,
    count,
    fromMs,
    limit,
    dryRun,
    stateDir,
    json,
  };
}

function formatTextOutput(payload: Record<string, unknown>): string {
  const action = String(payload.action);
  if (action === "list") {
    const jobs = payload.jobs as ScheduledJob[];
    if (jobs.length === 0) return "cairn schedule list: 0 jobs\n";
    return `${jobs
      .map(
        (j) =>
          `${j.id}\t${j.state}\t${j.policy}\t${j.spaceId}\t${j.expr}\tnext=${new Date(j.nextRunAtMs).toISOString()}`,
      )
      .join("\n")}\n`;
  }
  if (action === "next") {
    const iso = payload.isoTimestamps as string[];
    return `${iso.join("\n")}\n`;
  }
  if (action === "tick") {
    if (payload.dryRun) {
      const dueJobs = payload.dueJobs as ScheduledJob[];
      return `cairn schedule tick (dry-run): due=${dueJobs.length}\n`;
    }
    const outcomes = payload.outcomes as ScheduleRunOutcome[];
    return `cairn schedule tick: ran=${outcomes.length}\n`;
  }
  if (action === "remove") {
    return `cairn schedule remove: id=${String(payload.id)} removed=true\n`;
  }
  const job = payload.job as ScheduledJob;
  return `cairn schedule ${action}: id=${job.id} state=${job.state} policy=${job.policy} next=${new Date(job.nextRunAtMs).toISOString()}\n`;
}

/** CLI entrypoint for `cairn schedule`. */
export async function runScheduleCli(
  options: RunScheduleCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const now = () => (options.nowMs ? options.nowMs() : Date.now());
  const parsed = parseScheduleArgs(options.argv);

  if (parsed.kind === "help") {
    stdout.write(SCHEDULE_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({
          ok: false,
          error_code: "SCHEDULE_INVALID_ARGUMENT",
          error: parsed.message,
        })}\n`,
      );
    } else {
      stderr.write(`cairn schedule: ${parsed.message}\n`);
    }
    return 2;
  }

  try {
    const store = new ScheduleStore(
      resolveScheduleStateDir(parsed.stateDir, env),
    );
    let payload: Record<string, unknown>;

    if (parsed.action === "add") {
      const cb: Partial<CircuitBreakerConfig> = {};
      if (parsed.maxSteps !== undefined) cb.maxSteps = parsed.maxSteps;
      if (parsed.timeoutMs !== undefined) cb.timeoutMs = parsed.timeoutMs;
      if (parsed.maxFailures !== undefined) {
        cb.maxConsecutiveFailures = parsed.maxFailures;
      }
      const job = await store.add(
        {
          ...(parsed.id !== undefined ? { id: parsed.id } : {}),
          name: parsed.name!,
          expr: parsed.expr!,
          spaceId: parsed.spaceId!,
          ...(parsed.policy !== undefined
            ? { policy: validateSchedulePolicy(parsed.policy) }
            : {}),
          ...(parsed.playbookId !== undefined
            ? { playbookId: parsed.playbookId }
            : {}),
          ...(parsed.targetUrl !== undefined
            ? { targetUrl: parsed.targetUrl }
            : {}),
          circuitBreaker: cb,
        },
        now(),
      );
      payload = { ok: true, action: "add", job };
    } else if (parsed.action === "list") {
      let stateFilter: ScheduleJobState | undefined;
      if (parsed.stateFilter !== undefined) {
        if (
          parsed.stateFilter !== "active" &&
          parsed.stateFilter !== "paused" &&
          parsed.stateFilter !== "paused_circuit_open"
        ) {
          throw egoError(
            "SCHEDULE_INVALID_ARGUMENT",
            `invalid --state filter: ${parsed.stateFilter}`,
          );
        }
        stateFilter = parsed.stateFilter;
      }
      const jobs = await store.list({
        ...(parsed.spaceId !== undefined ? { spaceId: parsed.spaceId } : {}),
        ...(stateFilter !== undefined ? { state: stateFilter } : {}),
      });
      payload = { ok: true, action: "list", jobs };
    } else if (parsed.action === "get") {
      const job = await store.get(parsed.id!);
      if (!job) {
        throw egoError(
          "SCHEDULE_NOT_FOUND",
          `scheduled job not found: ${parsed.id}`,
        );
      }
      payload = { ok: true, action: "get", job };
    } else if (parsed.action === "pause" || parsed.action === "resume") {
      const job = await store.setState(
        parsed.id!,
        parsed.action === "pause" ? "paused" : "active",
        now(),
      );
      payload = { ok: true, action: parsed.action, job };
    } else if (parsed.action === "remove") {
      const removed = await store.remove(parsed.id!);
      if (!removed) {
        throw egoError(
          "SCHEDULE_NOT_FOUND",
          `scheduled job not found: ${parsed.id}`,
        );
      }
      payload = { ok: true, action: "remove", id: parsed.id };
    } else if (parsed.action === "next") {
      const count = parsed.count ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > MAX_NEXT_COUNT) {
        throw egoError(
          "SCHEDULE_INVALID_ARGUMENT",
          `--count must be an integer between 1 and ${MAX_NEXT_COUNT}`,
        );
      }
      const expr = parseScheduleExpr(parsed.expr!);
      const fromMs = parsed.fromMs ?? now();
      const timestamps: number[] = [];
      let cursor = fromMs;
      for (let idx = 0; idx < count; idx += 1) {
        cursor = nextRunAt(expr, cursor);
        timestamps.push(cursor);
      }
      payload = {
        ok: true,
        action: "next",
        expr: expr.raw,
        fromMs,
        timestamps,
        isoTimestamps: timestamps.map((t) => new Date(t).toISOString()),
      };
    } else {
      const currentMs = now();
      if (
        parsed.limit !== undefined &&
        (!Number.isInteger(parsed.limit) || parsed.limit < 1)
      ) {
        throw egoError(
          "SCHEDULE_INVALID_ARGUMENT",
          "--limit must be a positive integer",
        );
      }
      if (parsed.dryRun) {
        const activeJobs = await store.list({ state: "active" });
        const dueJobs = activeJobs
          .filter((j) => j.nextRunAtMs <= currentMs)
          .sort(
            (a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id),
          )
          .slice(0, parsed.limit ?? MAX_SCHEDULE_JOBS);
        payload = {
          ok: true,
          action: "tick",
          dryRun: true,
          nowMs: currentMs,
          dueJobs,
          outcomes: [],
        };
      } else {
        if (!options.executor) {
          throw egoError(
            "SCHEDULE_NO_EXECUTOR",
            "tick requires a ScheduleExecutor when --dry-run is not set",
          );
        }
        const outcomes = await runDueJobs(store, options.executor, {
          nowMs: currentMs,
          ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        });
        payload = {
          ok: true,
          action: "tick",
          dryRun: false,
          nowMs: currentMs,
          outcomes,
        };
      }
    }

    stdout.write(
      parsed.json ? `${JSON.stringify(payload)}\n` : formatTextOutput(payload),
    );
    return 0;
  } catch (error: any) {
    const errorCode =
      typeof error?.error_code === "string"
        ? error.error_code
        : "SCHEDULE_FAILED";
    const safeMessage = redactCredentialRefs(
      typeof error?.message === "string"
        ? error.message
        : "schedule operation failed",
    );
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: errorCode, error: safeMessage })}\n`,
      );
    } else {
      stderr.write(`cairn schedule (${errorCode}): ${safeMessage}\n`);
    }
    return VALIDATION_ERROR_CODES.has(errorCode) ? 2 : 1;
  }
}
