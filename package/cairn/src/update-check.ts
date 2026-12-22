import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { HOST_VERSION } from "./linux/host-version.js";
import { CAIRN_VERSION } from "./version.js";

export const DEFAULT_RELEASES_API_URL =
  "https://api.github.com/repos/tomato991/cairn-browser/releases/latest";
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const NOTICE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
export const LOCK_STALE_MS = 60 * 1000;
export const MAX_CACHE_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = 5_000;
export const BACKOFF_SCHEDULE_MS = [
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
] as const;

const ALLOWED_RELEASE_HOSTS = new Set(["api.github.com", "github.com"]);
const STABLE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

export type InstallChannel =
  "source_checkout" | "macos_app" | "linux_deb" | "npm_package" | "unknown";

export type UpgradePolicy =
  "MANUAL_CONFIRM_REQUIRED" | "NOTICE_ONLY" | "SOURCE_CHECKOUT_NO_AUTO_PULL";

export type UpdateCheckStatus =
  | "ok"
  | "disabled"
  | "cache_miss"
  | "proxy_unsupported"
  | "rate_limited"
  | "network_error"
  | "invalid_response"
  | "redirect_rejected"
  | "corrupt_cache";

export type UpdateCacheRecord = {
  schemaVersion: 1;
  checkedAtMs: number;
  lastErrorAtMs?: number;
  nextRetryAtMs?: number;
  errorCount?: number;
  lastStatus: UpdateCheckStatus;
  latestVersion: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  hasSha256Sums: boolean;
  hasMacosDmg: boolean;
  hasLinuxDeb: boolean;
  notifiedVersions: Record<string, number>;
};

export type VersionComponents = {
  cliVersion: string;
  productVersion: string;
  chromiumVersion: string | null;
  protocolVersion: string;
  skillVersion: string | null;
};

export type UpdateSnapshot = {
  status: UpdateCheckStatus;
  checkedAtMs: number | null;
  stale: boolean;
  fromCache: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  installChannel: InstallChannel;
  upgradePolicy: UpgradePolicy;
  hasSha256Sums: boolean;
  hasMacosDmg: boolean;
  hasLinuxDeb: boolean;
  humanConfirmationRequired: true;
  autoDownloadAllowed: false;
  autoInstallAllowed: false;
  autoRestartAllowed: false;
  versions: VersionComponents;
  reason?: string;
};

export type UpgradePlanResult = {
  allowed: boolean;
  reasonCode:
    | "READY_FOR_MANUAL_APPROVAL"
    | "NO_UPDATE_AVAILABLE"
    | "CONFIRMATION_REQUIRED"
    | "ACTIVE_TASK_SPACES"
    | "SOURCE_CHECKOUT_NO_AUTO_PULL"
    | "MACOS_NOTICE_ONLY"
    | "MISSING_CHECKSUMS";
  humanConfirmationRequired: true;
  autoExecuted: false;
  steps: string[];
};

export type FetchResponseLike = {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

export type FetchLike = (
  url: string,
  init: {
    method: "GET";
    redirect: "manual";
    headers: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export type UpdateCheckOptions = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  currentVersion?: string;
  chromiumVersion?: string | null;
  skillVersion?: string | null;
  cachePath?: string;
  repoRoot?: string;
  apiUrl?: string;
  nowMs?: number;
  refresh?: boolean;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
};

export type ParsedSemVer = readonly [number, number, number];

export function parseStableSemVer(raw: unknown): ParsedSemVer | null {
  if (typeof raw !== "string") return null;
  const match = STABLE_SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return [major, minor, patch];
}

export function normalizeStableSemVer(raw: unknown): string | null {
  const parsed = parseStableSemVer(raw);
  return parsed ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : null;
}

export function compareStableSemVer(a: string, b: string): number {
  const pa = parseStableSemVer(a);
  const pb = parseStableSemVer(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isUpdateAvailable(
  currentVersion: string,
  latestVersion: string | null | undefined,
): boolean {
  const cur = normalizeStableSemVer(currentVersion);
  const latest = normalizeStableSemVer(latestVersion);
  if (!cur || !latest) return false;
  return compareStableSemVer(latest, cur) > 0;
}

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const lower = raw.trim().toLowerCase();
  return lower !== "" && lower !== "0" && lower !== "false" && lower !== "no";
}

function isDisabledToggle(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const lower = raw.trim().toLowerCase();
  return (
    lower === "0" || lower === "false" || lower === "off" || lower === "no"
  );
}

export function getUpdateCheckDisableReason(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (env.CAIRN_MCP_READONLY === "1" || env.EGO_MCP_READONLY === "1") {
    return "readonly_mode";
  }
  if (env.CAIRN_UPDATE_CHECK !== undefined) {
    if (isDisabledToggle(env.CAIRN_UPDATE_CHECK)) return "CAIRN_UPDATE_CHECK=0";
  } else if (
    env.EGO_UPDATE_CHECK !== undefined &&
    isDisabledToggle(env.EGO_UPDATE_CHECK)
  ) {
    return "EGO_UPDATE_CHECK=0";
  }
  if (isTruthyFlag(env.CI)) return "CI";
  if (isTruthyFlag(env.DO_NOT_TRACK)) return "DO_NOT_TRACK";
  if (isTruthyFlag(env.NO_UPDATE_NOTIFIER)) return "NO_UPDATE_NOTIFIER";
  return null;
}

export function isUpdateCheckDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return getUpdateCheckDisableReason(env) !== null;
}

export function hasEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HTTPS_PROXY?.trim() ||
    env.https_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.ALL_PROXY?.trim() ||
    env.all_proxy?.trim(),
  );
}

export function supportsEnvProxyFetch(
  nodeVersion: string = process.versions.node,
): boolean {
  const parsed = parseStableSemVer(nodeVersion);
  if (!parsed) return false;
  if (parsed[0] !== 22) return parsed[0] > 22;
  if (parsed[1] !== 21) return parsed[1] > 21;
  return parsed[2] >= 0;
}

export function defaultUpdateCachePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit =
    env.CAIRN_UPDATE_CACHE_FILE?.trim() || env.EGO_UPDATE_CACHE_FILE?.trim();
  if (explicit) return explicit;
  const stateOverride =
    env.CAIRN_LINUX_STATE_DIR?.trim() || env.EGO_LINUX_STATE_DIR?.trim();
  if (stateOverride) return join(stateOverride, "update-check.json");
  if (platform === "darwin") {
    return join(
      env.HOME || homedir(),
      "Library",
      "Caches",
      "cairn",
      "update-check.json",
    );
  }
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA || env.APPDATA || homedir(),
      "cairn",
      "update-check.json",
    );
  }
  const base =
    env.XDG_CACHE_HOME?.trim() || join(env.HOME || homedir(), ".cache");
  return join(base, "cairn", "update-check.json");
}

function defaultRepoRoot(): string {
  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (
      existsSync(join(cursor, ".git")) ||
      existsSync(join(cursor, "skills", "cairn-browser", "SKILL.md"))
    ) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
}

export function detectInstallChannel(
  options: Pick<UpdateCheckOptions, "platform" | "repoRoot"> = {},
): InstallChannel {
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  if (existsSync(join(repoRoot, ".git"))) return "source_checkout";
  if (platform === "darwin" && existsSync("/Applications/Cairn.app")) {
    return "macos_app";
  }
  if (platform === "linux" && existsSync("/usr/bin/cairn")) {
    return "linux_deb";
  }
  if (existsSync(join(repoRoot, "package.json"))) return "npm_package";
  return "unknown";
}

export function resolveUpgradePolicy(
  channel: InstallChannel,
  hasMacosDmg: boolean,
): UpgradePolicy {
  if (channel === "source_checkout") return "SOURCE_CHECKOUT_NO_AUTO_PULL";
  if (channel === "macos_app" && !hasMacosDmg) return "NOTICE_ONLY";
  return "MANUAL_CONFIRM_REQUIRED";
}

export function readInstalledSkillVersion(
  repoRoot: string = defaultRepoRoot(),
): string | null {
  try {
    const skillPath = join(repoRoot, "skills", "cairn-browser", "SKILL.md");
    if (!existsSync(skillPath)) return null;
    const content = readFileSync(skillPath, "utf8");
    const match = /^\s*version:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(
      content.slice(0, 2048),
    );
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

export function readUpdateCacheRecord(cachePath: string): {
  record: UpdateCacheRecord | null;
  corrupt: boolean;
} {
  try {
    if (!existsSync(cachePath)) return { record: null, corrupt: false };
    const st = statSync(cachePath);
    if (!st.isFile() || st.size > MAX_CACHE_BYTES) {
      return { record: null, corrupt: true };
    }
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { record: null, corrupt: true };
    }
    const obj = raw as Record<string, unknown>;
    if (obj.schemaVersion !== 1 || typeof obj.checkedAtMs !== "number") {
      return { record: null, corrupt: true };
    }
    if (!Number.isFinite(obj.checkedAtMs) || obj.checkedAtMs < 0) {
      return { record: null, corrupt: true };
    }
    const notifiedVersions: Record<string, number> = {};
    if (
      obj.notifiedVersions &&
      typeof obj.notifiedVersions === "object" &&
      !Array.isArray(obj.notifiedVersions)
    ) {
      for (const [k, v] of Object.entries(
        obj.notifiedVersions as Record<string, unknown>,
      )) {
        if (typeof v === "number" && Number.isFinite(v)) {
          notifiedVersions[k] = v;
        }
      }
    }
    const latestVersion =
      typeof obj.latestVersion === "string"
        ? normalizeStableSemVer(obj.latestVersion)
        : null;
    const releaseUrl =
      typeof obj.releaseUrl === "string" && isAllowedReleaseUrl(obj.releaseUrl)
        ? obj.releaseUrl
        : null;
    return {
      corrupt: false,
      record: {
        schemaVersion: 1,
        checkedAtMs: obj.checkedAtMs,
        ...(typeof obj.lastErrorAtMs === "number"
          ? { lastErrorAtMs: obj.lastErrorAtMs }
          : {}),
        ...(typeof obj.nextRetryAtMs === "number"
          ? { nextRetryAtMs: obj.nextRetryAtMs }
          : {}),
        ...(typeof obj.errorCount === "number"
          ? { errorCount: Math.max(0, Math.floor(obj.errorCount)) }
          : {}),
        lastStatus:
          typeof obj.lastStatus === "string"
            ? (obj.lastStatus as UpdateCheckStatus)
            : "ok",
        latestVersion,
        releaseUrl,
        publishedAt:
          typeof obj.publishedAt === "string" ? obj.publishedAt : null,
        hasSha256Sums: obj.hasSha256Sums === true,
        hasMacosDmg: obj.hasMacosDmg === true,
        hasLinuxDeb: obj.hasLinuxDeb === true,
        notifiedVersions,
      },
    };
  } catch {
    return { record: null, corrupt: true };
  }
}

export function writeUpdateCacheRecord(
  cachePath: string,
  record: UpdateCacheRecord,
): void {
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(record, null, 2);
  if (Buffer.byteLength(payload, "utf8") > MAX_CACHE_BYTES) {
    throw new Error("Update cache payload exceeded 64 KiB cap");
  }
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, cachePath);
}

function isAllowedReleaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" && ALLOWED_RELEASE_HOSTS.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(
      24 * 60 * 60 * 1000,
      Math.max(1000, Number(trimmed) * 1000),
    );
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed) && parsed > nowMs) {
    return Math.min(24 * 60 * 60 * 1000, parsed - nowMs);
  }
  return null;
}

export function nextBackoffMs(errorCount: number): number {
  const idx = Math.max(
    0,
    Math.min(BACKOFF_SCHEDULE_MS.length - 1, Math.floor(errorCount) - 1),
  );
  return BACKOFF_SCHEDULE_MS[idx];
}

function buildSnapshot(
  opts: UpdateCheckOptions,
  record: UpdateCacheRecord | null,
  status: UpdateCheckStatus,
  fromCache: boolean,
  reason?: string,
): UpdateSnapshot {
  const nowMs = opts.nowMs ?? Date.now();
  const currentVersion = opts.currentVersion ?? CAIRN_VERSION;
  const installChannel = detectInstallChannel(opts);
  const hasMacosDmg = record?.hasMacosDmg ?? false;
  const upgradePolicy = resolveUpgradePolicy(installChannel, hasMacosDmg);
  const latestVersion = record?.latestVersion ?? null;
  const checkedAtMs = record?.checkedAtMs ?? null;
  const clockSkewed =
    checkedAtMs !== null && checkedAtMs > nowMs + CLOCK_SKEW_TOLERANCE_MS;
  const stale =
    checkedAtMs === null || clockSkewed || nowMs - checkedAtMs > STALE_AFTER_MS;
  return {
    status,
    checkedAtMs: clockSkewed ? null : checkedAtMs,
    stale,
    fromCache,
    updateAvailable: isUpdateAvailable(currentVersion, latestVersion),
    currentVersion,
    latestVersion,
    releaseUrl: record?.releaseUrl ?? null,
    publishedAt: record?.publishedAt ?? null,
    installChannel,
    upgradePolicy,
    hasSha256Sums: record?.hasSha256Sums ?? false,
    hasMacosDmg,
    hasLinuxDeb: record?.hasLinuxDeb ?? false,
    humanConfirmationRequired: true,
    autoDownloadAllowed: false,
    autoInstallAllowed: false,
    autoRestartAllowed: false,
    versions: {
      cliVersion: currentVersion,
      productVersion: currentVersion,
      chromiumVersion: opts.chromiumVersion ?? null,
      protocolVersion: HOST_VERSION,
      skillVersion: readInstalledSkillVersion(opts.repoRoot),
    },
    ...(reason ? { reason } : {}),
  };
}

export function readUpdateSnapshotSync(
  opts: UpdateCheckOptions = {},
): UpdateSnapshot {
  const env = opts.env ?? process.env;
  const disableReason = getUpdateCheckDisableReason(env);
  if (disableReason) {
    return buildSnapshot(opts, null, "disabled", true, disableReason);
  }
  const cachePath =
    opts.cachePath ?? defaultUpdateCachePath(env, opts.platform);
  const { record, corrupt } = readUpdateCacheRecord(cachePath);
  if (corrupt) {
    return buildSnapshot(opts, null, "corrupt_cache", true, "cache_corrupt");
  }
  if (!record) {
    return buildSnapshot(opts, null, "cache_miss", true, "cache_empty");
  }
  return buildSnapshot(opts, record, record.lastStatus, true);
}

export function shouldRefreshUpdateCache(
  opts: UpdateCheckOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  if (isUpdateCheckDisabled(env)) return false;
  const nowMs = opts.nowMs ?? Date.now();
  const cachePath =
    opts.cachePath ?? defaultUpdateCachePath(env, opts.platform);
  const { record, corrupt } = readUpdateCacheRecord(cachePath);
  if (corrupt || !record) return true;
  if (record.checkedAtMs > nowMs + CLOCK_SKEW_TOLERANCE_MS) return true;
  if (record.nextRetryAtMs && nowMs < record.nextRetryAtMs) return false;
  return nowMs - record.checkedAtMs >= CACHE_TTL_MS;
}

function acquireSingleFlightLock(lockPath: string, nowMs: number): boolean {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${process.pid}:${nowMs}`, "utf8");
      closeSync(fd);
      return true;
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") return false;
      try {
        const st = statSync(lockPath);
        if (nowMs - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseSingleFlightLock(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // Ignore release race.
  }
}

async function fetchReleasePayload(
  url: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
  currentVersion: string,
): Promise<{
  status: UpdateCheckStatus;
  retryAfterHeader?: string | null;
  recordPatch?: Pick<
    UpdateCacheRecord,
    | "latestVersion"
    | "releaseUrl"
    | "publishedAt"
    | "hasSha256Sums"
    | "hasMacosDmg"
    | "hasLinuxDeb"
  >;
  reason?: string;
}> {
  let targetUrl = url;
  if (!isAllowedReleaseUrl(targetUrl)) {
    return { status: "redirect_rejected", reason: "disallowed_host" };
  }
  for (let hop = 0; hop <= 1; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let res: FetchResponseLike;
    try {
      res = await fetchImpl(targetUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `cairn-browser/${currentVersion}`,
        },
        signal: controller.signal,
      });
    } catch (error) {
      return {
        status: "network_error",
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      if (hop >= 1) {
        return { status: "redirect_rejected", reason: "too_many_redirects" };
      }
      const location = res.headers.get("location");
      if (!location) {
        return { status: "redirect_rejected", reason: "missing_location" };
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, targetUrl).href;
      } catch {
        return { status: "redirect_rejected", reason: "invalid_location" };
      }
      if (!isAllowedReleaseUrl(nextUrl)) {
        return { status: "redirect_rejected", reason: "disallowed_redirect" };
      }
      targetUrl = nextUrl;
      continue;
    }

    if (res.status === 403 || res.status === 429) {
      return {
        status: "rate_limited",
        retryAfterHeader: res.headers.get("retry-after"),
        reason: `http_${res.status}`,
      };
    }
    if (res.status < 200 || res.status >= 300) {
      return { status: "network_error", reason: `http_${res.status}` };
    }

    let body: string;
    try {
      body = await res.text();
    } catch {
      return { status: "invalid_response", reason: "body_read_error" };
    }
    if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES) {
      return { status: "invalid_response", reason: "response_too_large" };
    }
    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(body) as unknown;
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return { status: "invalid_response", reason: "not_object" };
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return { status: "invalid_response", reason: "bad_json" };
    }

    if (parsed.draft === true || parsed.prerelease === true) {
      return {
        status: "ok",
        recordPatch: {
          latestVersion: null,
          releaseUrl: null,
          publishedAt: null,
          hasSha256Sums: false,
          hasMacosDmg: false,
          hasLinuxDeb: false,
        },
        reason: "filtered_non_stable",
      };
    }
    const latestVersion = normalizeStableSemVer(parsed.tag_name);
    if (!latestVersion) {
      return { status: "invalid_response", reason: "invalid_tag_name" };
    }
    const rawUrl =
      typeof parsed.html_url === "string" &&
      isAllowedReleaseUrl(parsed.html_url)
        ? parsed.html_url
        : null;
    const assets = Array.isArray(parsed.assets) ? parsed.assets : [];
    let hasSha256Sums = false;
    let hasMacosDmg = false;
    let hasLinuxDeb = false;
    for (const asset of assets) {
      const name =
        asset &&
        typeof asset === "object" &&
        typeof (asset as { name?: unknown }).name === "string"
          ? (asset as { name: string }).name
          : "";
      if (name === "SHA256SUMS" || /sha256sums/i.test(name)) {
        hasSha256Sums = true;
      }
      if (/\.dmg$/i.test(name)) hasMacosDmg = true;
      if (/\.deb$/i.test(name)) hasLinuxDeb = true;
    }
    return {
      status: "ok",
      recordPatch: {
        latestVersion,
        releaseUrl: rawUrl,
        publishedAt:
          typeof parsed.published_at === "string" ? parsed.published_at : null,
        hasSha256Sums,
        hasMacosDmg,
        hasLinuxDeb,
      },
    };
  }
  return { status: "redirect_rejected", reason: "too_many_redirects" };
}

export async function checkForUpdates(
  opts: UpdateCheckOptions = {},
): Promise<UpdateSnapshot> {
  const env = opts.env ?? process.env;
  const disableReason = getUpdateCheckDisableReason(env);
  if (disableReason) {
    return buildSnapshot(opts, null, "disabled", true, disableReason);
  }
  const nowMs = opts.nowMs ?? Date.now();
  const cachePath =
    opts.cachePath ?? defaultUpdateCachePath(env, opts.platform);
  const { record: existing } = readUpdateCacheRecord(cachePath);
  const fresh =
    existing !== null &&
    existing.checkedAtMs <= nowMs + CLOCK_SKEW_TOLERANCE_MS &&
    nowMs - existing.checkedAtMs < CACHE_TTL_MS;
  if (!opts.refresh && fresh) {
    return buildSnapshot(opts, existing, existing.lastStatus, true);
  }
  if (
    !opts.refresh &&
    existing?.nextRetryAtMs &&
    nowMs < existing.nextRetryAtMs
  ) {
    return buildSnapshot(opts, existing, existing.lastStatus, true, "backoff");
  }

  if (
    !opts.fetchImpl &&
    hasEnvProxy(env) &&
    !supportsEnvProxyFetch(opts.nodeVersion ?? process.versions.node)
  ) {
    return buildSnapshot(
      opts,
      existing,
      "proxy_unsupported",
      true,
      "PROXY_UNSUPPORTED",
    );
  }

  const lockPath = `${cachePath}.lock`;
  if (!acquireSingleFlightLock(lockPath, nowMs)) {
    return buildSnapshot(
      opts,
      existing,
      existing?.lastStatus ?? "cache_miss",
      true,
      "single_flight_busy",
    );
  }

  try {
    const fetchImpl: FetchLike =
      opts.fetchImpl ??
      ((url, init) =>
        fetch(url, init) as unknown as Promise<FetchResponseLike>);
    const outcome = await fetchReleasePayload(
      opts.apiUrl ?? DEFAULT_RELEASES_API_URL,
      fetchImpl,
      opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
      opts.currentVersion ?? CAIRN_VERSION,
    );
    if (outcome.status === "ok" && outcome.recordPatch) {
      const nextRecord: UpdateCacheRecord = {
        schemaVersion: 1,
        checkedAtMs: nowMs,
        errorCount: 0,
        lastStatus: "ok",
        latestVersion: outcome.recordPatch.latestVersion,
        releaseUrl: outcome.recordPatch.releaseUrl,
        publishedAt: outcome.recordPatch.publishedAt,
        hasSha256Sums: outcome.recordPatch.hasSha256Sums,
        hasMacosDmg: outcome.recordPatch.hasMacosDmg,
        hasLinuxDeb: outcome.recordPatch.hasLinuxDeb,
        notifiedVersions: existing?.notifiedVersions ?? {},
      };
      writeUpdateCacheRecord(cachePath, nextRecord);
      return buildSnapshot(opts, nextRecord, "ok", false, outcome.reason);
    }

    const errorCount = (existing?.errorCount ?? 0) + 1;
    const retryWait =
      outcome.status === "rate_limited"
        ? (parseRetryAfterMs(outcome.retryAfterHeader, nowMs) ??
          nextBackoffMs(errorCount))
        : nextBackoffMs(errorCount);
    const failedRecord: UpdateCacheRecord = {
      schemaVersion: 1,
      checkedAtMs: existing?.checkedAtMs ?? 0,
      lastErrorAtMs: nowMs,
      nextRetryAtMs: nowMs + retryWait,
      errorCount,
      lastStatus: outcome.status,
      latestVersion: existing?.latestVersion ?? null,
      releaseUrl: existing?.releaseUrl ?? null,
      publishedAt: existing?.publishedAt ?? null,
      hasSha256Sums: existing?.hasSha256Sums ?? false,
      hasMacosDmg: existing?.hasMacosDmg ?? false,
      hasLinuxDeb: existing?.hasLinuxDeb ?? false,
      notifiedVersions: existing?.notifiedVersions ?? {},
    };
    writeUpdateCacheRecord(cachePath, failedRecord);
    return buildSnapshot(
      opts,
      failedRecord,
      outcome.status,
      false,
      outcome.reason,
    );
  } finally {
    releaseSingleFlightLock(lockPath);
  }
}

export function shouldEmitRateLimitedNotice(
  cachePath: string,
  latestVersion: string,
  nowMs: number = Date.now(),
): boolean {
  const { record } = readUpdateCacheRecord(cachePath);
  const last = record?.notifiedVersions?.[latestVersion] ?? 0;
  return nowMs - last >= NOTICE_COOLDOWN_MS;
}

export function recordRateLimitedNotice(
  cachePath: string,
  latestVersion: string,
  nowMs: number = Date.now(),
): void {
  const { record } = readUpdateCacheRecord(cachePath);
  if (!record) return;
  const next: UpdateCacheRecord = {
    ...record,
    notifiedVersions: {
      ...record.notifiedVersions,
      [latestVersion]: nowMs,
    },
  };
  writeUpdateCacheRecord(cachePath, next);
}

/**
 * Policy gate for upgrades. Never downloads, installs, overwrites Skill, or restarts.
 */
export function buildUpgradePlan(
  snapshot: UpdateSnapshot,
  input: { confirmed?: boolean; activeTaskSpaceCount?: number } = {},
): UpgradePlanResult {
  if (!snapshot.updateAvailable || !snapshot.latestVersion) {
    return {
      allowed: false,
      reasonCode: "NO_UPDATE_AVAILABLE",
      humanConfirmationRequired: true,
      autoExecuted: false,
      steps: [],
    };
  }
  if (input.confirmed !== true) {
    return {
      allowed: false,
      reasonCode: "CONFIRMATION_REQUIRED",
      humanConfirmationRequired: true,
      autoExecuted: false,
      steps: [
        "Ask the user for explicit confirmation before downloading, installing, updating Skill, or restarting the browser.",
      ],
    };
  }
  if ((input.activeTaskSpaceCount ?? 0) > 0) {
    return {
      allowed: false,
      reasonCode: "ACTIVE_TASK_SPACES",
      humanConfirmationRequired: true,
      autoExecuted: false,
      steps: [
        "Wait for active task spaces to finish or obtain handoff before upgrading.",
      ],
    };
  }
  if (snapshot.installChannel === "source_checkout") {
    return {
      allowed: false,
      reasonCode: "SOURCE_CHECKOUT_NO_AUTO_PULL",
      humanConfirmationRequired: true,
      autoExecuted: false,
      steps: [
        "Review upstream release notes and update the git checkout manually; auto git pull is disabled.",
      ],
    };
  }
  if (snapshot.upgradePolicy === "NOTICE_ONLY") {
    return {
      allowed: false,
      reasonCode: "MACOS_NOTICE_ONLY",
      humanConfirmationRequired: true,
      autoExecuted: false,
      steps: [
        "Open the public GitHub Release page to review notes and manually install when an official macOS artifact is published.",
      ],
    };
  }
  if (!snapshot.hasSha256Sums) {
    return {
      allowed: false,
      reasonCode: "MISSING_CHECKSUMS",
      humanConfirmationRequired: true,
      autoExecuted: false,
      steps: [
        "Refusing upgrade plan: release does not publish SHA256SUMS for checksum verification.",
      ],
    };
  }
  return {
    allowed: true,
    reasonCode: "READY_FOR_MANUAL_APPROVAL",
    humanConfirmationRequired: true,
    autoExecuted: false,
    steps: [
      `Download ${snapshot.latestVersion} artifact and SHA256SUMS after explicit confirmation`,
      "Verify SHA256SUMS and independent release signature",
      "Backup current binary and skill files for rollback",
      "Atomically install new binary and sync skill files",
      "Restart browser host only after confirmation and re-run cairn doctor --json",
    ],
  };
}

export function scheduleBackgroundUpdateRefresh(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.CAIRN_UPDATE_CHECK_WORKER === "1") return false;
  if (env.NODE_ENV === "test" || env.NODE_TEST_CONTEXT) return false;
  if (!shouldRefreshUpdateCache({ env })) return false;
  try {
    const cliEntry = fileURLToPath(new URL("./index.js", import.meta.url));
    const child = spawn(
      process.execPath,
      [cliEntry, "check-update", "--quiet"],
      {
        detached: true,
        stdio: "ignore",
        env: { ...env, CAIRN_UPDATE_CHECK_WORKER: "1" },
      },
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function formatUpdateCheckText(snapshot: UpdateSnapshot): string {
  const lines = [
    `Cairn product: ${snapshot.versions.productVersion} (CLI ${snapshot.versions.cliVersion}, protocol v${snapshot.versions.protocolVersion}, Chromium ${snapshot.versions.chromiumVersion ?? "unknown"}, Skill ${snapshot.versions.skillVersion ?? "unknown"})`,
    `Channel: ${snapshot.installChannel} (${snapshot.upgradePolicy})`,
    `Check status: ${snapshot.status}${snapshot.fromCache ? " (cached)" : ""}${snapshot.stale ? " [stale]" : ""}`,
  ];
  if (snapshot.updateAvailable && snapshot.latestVersion) {
    lines.push(`Update available: ${snapshot.latestVersion}`);
    if (snapshot.releaseUrl) lines.push(`Release: ${snapshot.releaseUrl}`);
    lines.push(
      "Policy: manual human confirmation required before downloading, installing, updating Skill, or restarting the browser.",
    );
  } else if (snapshot.latestVersion) {
    lines.push(`Up to date (latest ${snapshot.latestVersion}).`);
  }
  return `${lines.join("\n")}\n`;
}
