import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  auditBackendEntry,
  auditPluginDirectory,
  auditSkillDirectory,
  auditSupplyChain,
  isCopyleftSpdx,
  maxVerdict,
} from "./auditor.js";
import {
  computeDirectorySha256,
  defaultLockfilePath,
  defaultRollbackRoot,
  loadLockfile,
  timingSafeEqualSha256,
  updateLockfile,
  verifyLockfile,
} from "./lockfile.js";
import type {
  AuditTargetReport,
  BackendEntry,
  BackendRegistry,
  DoctorReport,
  IsolationMode,
  LockEntry,
  ManagementScope,
  RollbackResult,
  StagedUpdateResult,
  SupplyChainLockfile,
  SupplyChainVerdict,
  TargetKind,
  UpdatePolicyTier,
  UpstreamCheckItem,
} from "./types.js";

const SYSTEM_ROOT_PREFIXES = [
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/lib",
  "/lib64",
  "/boot",
  "/sys",
  "/proc",
  "/dev",
  "/opt",
  "/System",
];

const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

export interface FetchResponseLike {
  ok?: boolean;
  status: number;
  url?: string;
  redirected?: boolean;
  headers?:
    | { get(name: string): string | null | undefined }
    | Record<string, string | undefined>;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: Record<string, unknown>,
) => Promise<FetchResponseLike>;

export interface ManagedTargetDescriptor {
  id: string;
  kind: TargetKind;
  upstreamRepo: string;
  previousRepos?: string[];
  ownerId?: string | number;
  version?: string;
  license?: string;
  isolationMode?: IsolationMode;
  managementScope?: ManagementScope;
  packageManagerHint?: string;
  resolvedPath?: string;
}

export interface CheckUpstreamUpdatesOptions {
  lockfile?: SupplyChainLockfile;
  backends?:
    BackendRegistry | Record<string, BackendEntry> | ManagedTargetDescriptor[];
  plugins?: ManagedTargetDescriptor[];
  skills?: ManagedTargetDescriptor[];
  fetchImpl?: FetchLike;
  allowLiveNetwork?: boolean;
  now?: string;
}

export interface FetchArtifactContext {
  item: UpstreamCheckItem;
  stagingDir: string;
}

export type FetchArtifactImpl = (ctx: FetchArtifactContext) => Promise<void | {
  files?: Record<string, string | Uint8Array>;
  sha256?: string;
}>;

export interface ApplyStagedUpdateOptions {
  item: UpstreamCheckItem;
  targetDir: string;
  targetKind?: TargetKind;
  lockfilePath?: string;
  rollbackRoot?: string;
  policyTier?: UpdatePolicyTier;
  apply?: boolean;
  fetchArtifactImpl?: FetchArtifactImpl;
  env?: NodeJS.ProcessEnv;
  now?: string;
}

export interface RollbackUpdateOptions {
  id: string;
  targetDir: string;
  lockfilePath?: string;
  rollbackRoot?: string;
  env?: NodeJS.ProcessEnv;
  now?: string;
}

export interface RunSupplyChainDoctorOptions {
  backendsPath?: string;
  lockfilePath?: string;
  skillRoots?: string[];
  pluginDirs?: string[];
  rollbackRoot?: string;
  staleStagingAgeMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: string;
}

interface SnapshotMetadata {
  id: string;
  kind: TargetKind;
  version: string;
  upstreamRepo: string;
  ownerId?: string;
  license: string;
  isolationMode: IsolationMode;
  managementScope?: ManagementScope;
  sha256?: string;
  capturedAt: string;
}

export function normalizeOwnerId(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

function resolveRealOrNearestParent(targetPath: string): string {
  const resolved = resolve(targetPath);
  let cursor = resolved;
  const tail: string[] = [];
  while (cursor && !existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
    return tail.length > 0 ? join(realBase, ...tail) : realBase;
  } catch {
    return resolved;
  }
}

function matchesSystemRoot(candidate: string): boolean {
  if (candidate === "/") return true;
  if (/^[A-Za-z]:[\\/]Windows(?:[\\/]|$)/i.test(candidate)) return true;
  for (const prefix of SYSTEM_ROOT_PREFIXES) {
    if (candidate === prefix || candidate.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function isSystemProtectedPath(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (matchesSystemRoot(trimmed)) return true;
  const resolved = resolve(trimmed);
  if (matchesSystemRoot(resolved)) return true;
  const realResolved = resolveRealOrNearestParent(resolved);
  return matchesSystemRoot(realResolved);
}

function sanitizePathSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+/, "") || "target";
}

function parseSemver(
  raw: string | undefined,
): { major: number; minor: number; patch: number; pre: string } | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^v(?=\d)/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(
    cleaned,
  );
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ?? "",
  };
}

function compareSemver(aRaw?: string, bRaw?: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    if (!aRaw || !bRaw) return 0;
    return aRaw === bRaw ? 0 : aRaw > bRaw ? 1 : -1;
  }
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.pre === b.pre) return 0;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  return a.pre > b.pre ? 1 : -1;
}

function isStrictPatchBump(
  prevVersion?: string,
  nextVersion?: string,
): boolean {
  const prev = parseSemver(prevVersion);
  const next = parseSemver(nextVersion);
  if (!prev || !next) return false;
  if (prev.pre || next.pre) return false;
  return (
    next.major === prev.major &&
    next.minor === prev.minor &&
    next.patch > prev.patch
  );
}

function readHeader(
  headers: FetchResponseLike["headers"],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get(n: string): string | null | undefined }).get(
      name,
    );
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  }
  const targetLower = name.toLowerCase();
  for (const [k, v] of Object.entries(
    headers as Record<string, string | undefined>,
  )) {
    if (k.toLowerCase() === targetLower && typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

function extractRepoFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const apiMatch =
    /\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:[/?#]|$)/.exec(rawUrl);
  if (apiMatch) return apiMatch[1];
  const webMatch =
    /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/.exec(
      rawUrl,
    );
  if (webMatch) return webMatch[1];
  return undefined;
}

function normalizeBackendsList(
  backends: CheckUpstreamUpdatesOptions["backends"],
): ManagedTargetDescriptor[] {
  if (!backends) return [];
  if (Array.isArray(backends)) return backends;
  const record =
    "backends" in backends &&
    backends.backends &&
    typeof backends.backends === "object"
      ? (backends.backends as Record<string, BackendEntry>)
      : (backends as Record<string, BackendEntry>);
  const out: ManagedTargetDescriptor[] = [];
  for (const [id, entry] of Object.entries(record)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.aliasOf) continue;
    out.push({
      id,
      kind: "backend",
      upstreamRepo: entry.upstreamRepo,
      previousRepos: entry.previousRepos,
      ownerId: entry.ownerId,
      version: entry.version,
      license: entry.license,
      isolationMode: entry.isolationMode,
      managementScope: entry.managementScope,
      packageManagerHint: entry.packageManagerHint,
      resolvedPath: entry.resolvedPath,
    });
  }
  return out;
}

function defaultUpgradeHint(id: string): string {
  if (id === "blender") {
    return "Upgrade Blender via your OS package manager (apt, brew, winget) or official blender.org release; Cairn never overwrites system binaries.";
  }
  if (id === "ffmpeg") {
    return "Upgrade FFmpeg via your OS package manager (apt, brew, winget); Cairn never overwrites system binaries.";
  }
  return `Upgrade ${id} via your OS package manager; externally-managed tools are never overwritten by Cairn.`;
}

async function readResponseJsonSafe(
  res: FetchResponseLike,
): Promise<Record<string, unknown> | null> {
  if (typeof res.json === "function") {
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  if (typeof res.text === "function") {
    try {
      const txt = await res.text();
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function checkUpstreamUpdates(
  options: CheckUpstreamUpdatesOptions = {},
): Promise<UpstreamCheckItem[]> {
  const targets: ManagedTargetDescriptor[] = [
    ...normalizeBackendsList(options.backends),
    ...(options.plugins ?? []),
    ...(options.skills ?? []),
  ];

  const transport: FetchLike | null =
    options.fetchImpl ??
    (options.allowLiveNetwork && typeof globalThis.fetch === "function"
      ? (url, init) =>
          globalThis.fetch(
            url,
            init as RequestInit,
          ) as Promise<FetchResponseLike>
      : null);

  const items: UpstreamCheckItem[] = [];

  for (const target of targets) {
    const lockEntry = options.lockfile?.entries[target.id];
    const currentVersion = target.version ?? lockEntry?.version;
    const pinnedOwnerId = normalizeOwnerId(
      target.ownerId ?? lockEntry?.ownerId,
    );

    if (target.managementScope === "externally-managed") {
      items.push({
        id: target.id,
        kind: target.kind,
        status: "EXTERNALLY_MANAGED",
        upstreamRepo: target.upstreamRepo,
        currentVersion,
        ownerId: pinnedOwnerId,
        license: target.license ?? lockEntry?.license,
        isolationMode: target.isolationMode ?? lockEntry?.isolationMode,
        managementScope: "externally-managed",
        upgradeHint: target.packageManagerHint ?? defaultUpgradeHint(target.id),
      });
      continue;
    }

    if (!transport) {
      items.push({
        id: target.id,
        kind: target.kind,
        status: "ERROR",
        upstreamRepo: target.upstreamRepo,
        currentVersion,
        ownerId: pinnedOwnerId,
        license: target.license ?? lockEntry?.license,
        isolationMode: target.isolationMode ?? lockEntry?.isolationMode,
        managementScope: target.managementScope ?? "user-managed",
        message:
          "Offline mode: network checks disabled unless fetchImpl or allowLiveNetwork: true is supplied.",
      });
      continue;
    }

    const requestUrl = `https://api.github.com/repos/${target.upstreamRepo}`;
    try {
      let response = await transport(requestUrl, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/vnd.github+json" },
      });

      let redirectRepo: string | undefined;
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = readHeader(response.headers, "location");
        redirectRepo = extractRepoFromUrl(location);
        if (location) {
          try {
            const followed = await transport(location, {
              method: "GET",
              redirect: "manual",
              headers: { accept: "application/vnd.github+json" },
            });
            if (followed && (followed.status < 400 || followed.ok)) {
              response = followed;
            }
          } catch {
            // Keep original redirect response metadata if follow-up fails.
          }
        }
      } else if (response.redirected && response.url) {
        redirectRepo = extractRepoFromUrl(response.url);
      }

      if (response.status >= 400 && !REDIRECT_STATUSES.has(response.status)) {
        items.push({
          id: target.id,
          kind: target.kind,
          status: "ERROR",
          upstreamRepo: target.upstreamRepo,
          currentVersion,
          ownerId: pinnedOwnerId,
          message: `Upstream metadata request returned HTTP ${response.status}`,
        });
        continue;
      }

      const data = await readResponseJsonSafe(response);
      const jsonFullName =
        typeof data?.full_name === "string"
          ? data.full_name.trim()
          : typeof data?.fullName === "string"
            ? data.fullName.trim()
            : undefined;
      const observedRepo = jsonFullName ?? redirectRepo;

      const ownerObj =
        data?.owner && typeof data.owner === "object"
          ? (data.owner as Record<string, unknown>)
          : undefined;
      const observedOwnerId = normalizeOwnerId(ownerObj?.id ?? data?.ownerId);

      const rawVersion =
        typeof data?.latestVersion === "string"
          ? data.latestVersion
          : typeof data?.latest_version === "string"
            ? data.latest_version
            : typeof data?.tag_name === "string"
              ? data.tag_name
              : typeof data?.version === "string"
                ? data.version
                : undefined;
      const latestVersion = rawVersion
        ? rawVersion.trim().replace(/^v(?=\d)/i, "")
        : undefined;

      const expectedSha256 =
        typeof data?.expectedSha256 === "string"
          ? data.expectedSha256.trim().toLowerCase()
          : typeof data?.sha256 === "string"
            ? data.sha256.trim().toLowerCase()
            : undefined;

      const artifactUrl =
        typeof data?.artifactUrl === "string"
          ? data.artifactUrl
          : typeof data?.artifact_url === "string"
            ? data.artifact_url
            : typeof data?.tarball_url === "string"
              ? data.tarball_url
              : undefined;

      const licenseObj =
        data?.license && typeof data.license === "object"
          ? (data.license as Record<string, unknown>)
          : undefined;
      const resolvedLicense =
        typeof licenseObj?.spdx_id === "string"
          ? licenseObj.spdx_id
          : typeof data?.license === "string"
            ? data.license
            : (target.license ?? lockEntry?.license);

      const resolvedIsolation =
        data?.isolationMode === "process-isolated-cli" ||
        data?.isolationMode === "builtin-mit" ||
        data?.isolationMode === "mcp-stdio"
          ? data.isolationMode
          : (target.isolationMode ?? lockEntry?.isolationMode);

      const isRenamed =
        Boolean(observedRepo) &&
        observedRepo!.toLowerCase() !== target.upstreamRepo.toLowerCase();

      const ownerIdMatch = pinnedOwnerId
        ? Boolean(observedOwnerId) && pinnedOwnerId === observedOwnerId
        : observedOwnerId
          ? true
          : undefined;

      if (isRenamed) {
        items.push({
          id: target.id,
          kind: target.kind,
          status: "RENAMED_UPSTREAM",
          upstreamRepo: target.upstreamRepo,
          oldRepo: target.upstreamRepo,
          newRepo: observedRepo,
          currentVersion,
          latestVersion: latestVersion ?? currentVersion,
          expectedSha256,
          ownerId: pinnedOwnerId,
          observedOwnerId,
          ownerIdMatch: ownerIdMatch ?? false,
          license: resolvedLicense,
          isolationMode: resolvedIsolation,
          managementScope: target.managementScope ?? "user-managed",
          artifactUrl,
          message: ownerIdMatch
            ? `Upstream repository renamed ${target.upstreamRepo} -> ${observedRepo} with verified ownerId ${observedOwnerId}`
            : `Upstream repository renamed ${target.upstreamRepo} -> ${observedRepo} (ownerId unverified/mismatched)`,
        });
        continue;
      }

      const versionHigher =
        Boolean(latestVersion) &&
        (!currentVersion || compareSemver(latestVersion, currentVersion) > 0);
      const digestChanged =
        Boolean(expectedSha256) &&
        Boolean(lockEntry?.sha256) &&
        expectedSha256 !== lockEntry!.sha256.toLowerCase();

      items.push({
        id: target.id,
        kind: target.kind,
        status:
          versionHigher || digestChanged ? "UPDATE_AVAILABLE" : "UP_TO_DATE",
        upstreamRepo: target.upstreamRepo,
        currentVersion,
        latestVersion: latestVersion ?? currentVersion,
        expectedSha256,
        ownerId: pinnedOwnerId,
        observedOwnerId,
        ...(ownerIdMatch !== undefined ? { ownerIdMatch } : {}),
        license: resolvedLicense,
        isolationMode: resolvedIsolation,
        managementScope: target.managementScope ?? "user-managed",
        artifactUrl,
        ...(ownerIdMatch === false
          ? {
              message: observedOwnerId
                ? `Upstream ownerId mismatch (expected ${pinnedOwnerId}, observed ${observedOwnerId})`
                : `Pinned ownerId ${pinnedOwnerId} missing in upstream metadata`,
            }
          : {}),
      });
    } catch (error: any) {
      items.push({
        id: target.id,
        kind: target.kind,
        status: "ERROR",
        upstreamRepo: target.upstreamRepo,
        currentVersion,
        ownerId: pinnedOwnerId,
        message: error?.message ?? String(error),
      });
    }
  }

  return items;
}

async function auditBackendStagingDirectory(
  stagingDir: string,
  item: UpstreamCheckItem,
): Promise<AuditTargetReport> {
  // Reuse skill/dir walker via auditSkillDirectory-free check + auditBackendEntry
  const dirReport = await auditSkillDirectory(stagingDir, item.id);
  const license = item.license ?? "MIT";
  const isolationMode: IsolationMode =
    item.isolationMode ?? "process-isolated-cli";
  const backendReport = await auditBackendEntry(item.id, {
    upstreamRepo: item.newRepo ?? item.upstreamRepo,
    license,
    isolationMode,
    managementScope: item.managementScope ?? "user-managed",
  });
  const findings = [
    ...dirReport.findings.map((f) => ({
      ...f,
      targetKind: "backend" as const,
    })),
    ...backendReport.findings,
  ];
  return {
    targetKind: "backend",
    targetId: item.id,
    targetPath: stagingDir,
    verdict: maxVerdict(dirReport.verdict, backendReport.verdict),
    sha256: dirReport.sha256,
    license,
    isolationMode,
    findings,
  };
}

async function copyDirectorySnapshot(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  await cp(src, dest, { recursive: true, verbatimSymlinks: true, force: true });
}

async function swapDirectoriesAtomically(
  stagingDir: string,
  targetDir: string,
): Promise<void> {
  const backupTempDir = `${targetDir}.prev.${process.pid}.${Date.now()}`;
  const targetExists = existsSync(targetDir);

  if (targetExists) {
    await rename(targetDir, backupTempDir);
  }
  try {
    await rename(stagingDir, targetDir);
  } catch (error) {
    if (targetExists && existsSync(backupTempDir)) {
      await rename(backupTempDir, targetDir).catch(() => {});
    }
    throw error;
  }
  if (targetExists && existsSync(backupTempDir)) {
    await rm(backupTempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function applyStagedUpdate(
  options: ApplyStagedUpdateOptions,
): Promise<StagedUpdateResult> {
  const { item } = options;
  const targetKind: TargetKind = options.targetKind ?? item.kind;
  const resolvedTargetDir = resolve(options.targetDir);
  const effectiveLockfilePath = options.lockfilePath?.trim()
    ? resolve(options.lockfilePath.trim())
    : defaultLockfilePath(options.env);
  const effectiveRollbackRoot = options.rollbackRoot?.trim()
    ? resolve(options.rollbackRoot.trim())
    : defaultRollbackRoot(options.env);
  const now = options.now ?? new Date().toISOString();

  if (isSystemProtectedPath(resolvedTargetDir)) {
    return {
      ok: false,
      id: item.id,
      kind: targetKind,
      status: "ABORTED_SYSTEM_PATH",
      policyTier: options.policyTier ?? "audit-only",
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message: `Refusing to mutate system-protected path: ${resolvedTargetDir}`,
    };
  }

  if (
    item.managementScope === "externally-managed" ||
    item.status === "EXTERNALLY_MANAGED"
  ) {
    return {
      ok: false,
      id: item.id,
      kind: targetKind,
      status: "EXTERNALLY_MANAGED",
      policyTier: options.policyTier ?? "audit-only",
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message: item.upgradeHint ?? defaultUpgradeHint(item.id),
    };
  }

  const lockfile = await loadLockfile(effectiveLockfilePath, options.env);
  const effectivePolicyTier: UpdatePolicyTier =
    options.policyTier ?? lockfile.policyTier;
  const lockEntry = lockfile.entries[item.id];
  const prevVersion = item.currentVersion ?? lockEntry?.version ?? "0.0.0";
  const nextVersion = item.latestVersion ?? prevVersion;

  // Fail-closed ownerId verification even when repository slug is unchanged (prevents repo-jacking).
  const pinnedOwnerId = normalizeOwnerId(item.ownerId ?? lockEntry?.ownerId);
  const observedOwnerId = normalizeOwnerId(item.observedOwnerId);
  const descriptorOwnerMismatch =
    Boolean(lockEntry?.ownerId) &&
    Boolean(item.ownerId) &&
    normalizeOwnerId(lockEntry?.ownerId) !== normalizeOwnerId(item.ownerId);
  const observedOwnerMismatch =
    Boolean(pinnedOwnerId) &&
    Boolean(observedOwnerId) &&
    pinnedOwnerId !== observedOwnerId;
  if (
    item.ownerIdMatch === false ||
    descriptorOwnerMismatch ||
    observedOwnerMismatch
  ) {
    return {
      ok: false,
      id: item.id,
      kind: targetKind,
      status: "PENDING_RENAME_APPROVAL",
      policyTier: effectivePolicyTier,
      previousVersion: prevVersion,
      nextVersion,
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message: `Owner verification failed for "${item.id}" (pinned=${pinnedOwnerId ?? "<none>"}, observed=${observedOwnerId ?? "<missing>"}); update blocked.`,
    };
  }

  if (effectivePolicyTier === "manual") {
    return {
      ok: true,
      id: item.id,
      kind: targetKind,
      status: "CHECK_ONLY",
      policyTier: effectivePolicyTier,
      previousVersion: prevVersion,
      nextVersion,
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message:
        "Manual policy tier: check completed without staging or applying update.",
    };
  }

  const isRename =
    item.status === "RENAMED_UPSTREAM" ||
    (Boolean(item.newRepo) &&
      item.newRepo!.toLowerCase() !== item.upstreamRepo.toLowerCase());

  if (effectivePolicyTier === "auto-patch-safe") {
    if (isRename) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "PENDING_RENAME_APPROVAL",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        lockfilePath: effectiveLockfilePath,
        message: `Upstream rename ${item.oldRepo ?? item.upstreamRepo} -> ${item.newRepo ?? "<unknown>"} held at PENDING_RENAME_APPROVAL under auto-patch-safe.`,
      };
    }

    if (
      lockEntry &&
      ((item.license && item.license !== lockEntry.license) ||
        (item.isolationMode && item.isolationMode !== lockEntry.isolationMode))
    ) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "HELD_BY_POLICY",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        lockfilePath: effectiveLockfilePath,
        message: "License or isolationMode change held under auto-patch-safe.",
      };
    }

    if (!isStrictPatchBump(prevVersion, nextVersion)) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "HELD_BY_POLICY",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        lockfilePath: effectiveLockfilePath,
        message: `Version transition ${prevVersion} -> ${nextVersion} is not a strict patch bump; held under auto-patch-safe.`,
      };
    }
  }

  if (effectivePolicyTier === "auto-all-verified" && isRename) {
    const pinnedOwnerId = normalizeOwnerId(item.ownerId ?? lockEntry?.ownerId);
    const observedOwnerId = normalizeOwnerId(item.observedOwnerId);
    const verifiedOwnerMatch =
      Boolean(pinnedOwnerId) &&
      Boolean(observedOwnerId) &&
      pinnedOwnerId === observedOwnerId;
    if (!verifiedOwnerMatch) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "PENDING_RENAME_APPROVAL",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        lockfilePath: effectiveLockfilePath,
        message: `Upstream rename ${item.oldRepo ?? item.upstreamRepo} -> ${item.newRepo ?? "<unknown>"} held at PENDING_RENAME_APPROVAL due to missing or mismatched ownerId.`,
      };
    }
  }

  if (!options.fetchArtifactImpl) {
    return {
      ok: false,
      id: item.id,
      kind: targetKind,
      status: "ABORTED_ERROR",
      policyTier: effectivePolicyTier,
      previousVersion: prevVersion,
      nextVersion,
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message: "No fetchArtifactImpl provided; refusing live network download.",
    };
  }

  const targetParent = dirname(resolvedTargetDir);
  await mkdir(targetParent, { recursive: true });
  const safeId = sanitizePathSegment(item.id);
  const stagingDir = await mkdtemp(join(targetParent, `.${safeId}.staging.`));
  await chmod(stagingDir, 0o700);

  try {
    const fetched = await options.fetchArtifactImpl({ item, stagingDir });
    if (fetched && typeof fetched === "object" && fetched.files) {
      for (const [relPath, content] of Object.entries(fetched.files)) {
        const dest = resolve(stagingDir, relPath);
        if (!dest.startsWith(`${stagingDir}/`) && dest !== stagingDir) {
          return {
            ok: false,
            id: item.id,
            kind: targetKind,
            status: "ABORTED_SECURITY",
            policyTier: effectivePolicyTier,
            previousVersion: prevVersion,
            nextVersion,
            targetDir: resolvedTargetDir,
            lockfilePath: effectiveLockfilePath,
            message: `Artifact path traversal attempt blocked: ${relPath}`,
          };
        }
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content);
      }
    }

    let auditReport: AuditTargetReport;
    if (targetKind === "skill") {
      auditReport = await auditSkillDirectory(stagingDir, item.id);
    } else if (targetKind === "plugin") {
      auditReport = await auditPluginDirectory(stagingDir, { id: item.id });
    } else {
      auditReport = await auditBackendStagingDirectory(stagingDir, item);
    }

    if (
      auditReport.verdict === "BLOCK" ||
      auditReport.verdict === "QUARANTINE" ||
      ((effectivePolicyTier === "auto-patch-safe" ||
        effectivePolicyTier === "auto-all-verified") &&
        auditReport.verdict !== "PASS")
    ) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "ABORTED_SECURITY",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        auditReport,
        lockfilePath: effectiveLockfilePath,
        message: `Staged artifact failed security audit with verdict ${auditReport.verdict}: ${auditReport.findings.map((f) => f.code).join(", ")}`,
      };
    }

    let actualSha256: string;
    try {
      actualSha256 = await computeDirectorySha256(stagingDir);
    } catch (error: any) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "ABORTED_SECURITY",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        auditReport,
        lockfilePath: effectiveLockfilePath,
        message: `Failed computing staged directory digest: ${error?.message ?? error}`,
      };
    }

    const expectedSha256 = item.expectedSha256?.trim().toLowerCase();
    if (
      !expectedSha256 ||
      !timingSafeEqualSha256(expectedSha256, actualSha256)
    ) {
      return {
        ok: false,
        id: item.id,
        kind: targetKind,
        status: "ABORTED_DIGEST_MISMATCH",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        auditReport,
        actualSha256,
        expectedSha256,
        lockfilePath: effectiveLockfilePath,
        message: `SHA-256 mismatch in staging: expected ${expectedSha256 ?? "<missing>"}, got ${actualSha256}`,
      };
    }

    if (effectivePolicyTier === "audit-only" && !options.apply) {
      return {
        ok: true,
        id: item.id,
        kind: targetKind,
        status: "AUDITED_ONLY",
        policyTier: effectivePolicyTier,
        previousVersion: prevVersion,
        nextVersion,
        targetDir: resolvedTargetDir,
        auditReport,
        actualSha256,
        expectedSha256,
        lockfilePath: effectiveLockfilePath,
        message:
          "Audit-only policy tier: staged artifact audited and SHA-256 verified without applying swap.",
      };
    }

    const tsSlug = now.replace(/[:.]/g, "-");
    let snapshotDir: string | undefined;
    let prevSha256: string | undefined;

    if (existsSync(resolvedTargetDir)) {
      snapshotDir = join(
        effectiveRollbackRoot,
        safeId,
        `${sanitizePathSegment(prevVersion)}-${tsSlug}`,
      );
      try {
        prevSha256 = await computeDirectorySha256(resolvedTargetDir);
      } catch {
        prevSha256 = lockEntry?.sha256;
      }
      await copyDirectorySnapshot(resolvedTargetDir, snapshotDir);
      const snapshotMeta: SnapshotMetadata = {
        id: item.id,
        kind: targetKind,
        version: prevVersion,
        upstreamRepo: lockEntry?.upstreamRepo ?? item.upstreamRepo,
        ownerId: normalizeOwnerId(lockEntry?.ownerId ?? item.ownerId),
        license: lockEntry?.license ?? item.license ?? "MIT",
        isolationMode:
          lockEntry?.isolationMode ??
          item.isolationMode ??
          "process-isolated-cli",
        managementScope:
          lockEntry?.managementScope ?? item.managementScope ?? "user-managed",
        sha256: prevSha256,
        capturedAt: now,
      };
      await writeFile(
        `${snapshotDir}.meta.json`,
        `${JSON.stringify(snapshotMeta, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    }

    await swapDirectoriesAtomically(stagingDir, resolvedTargetDir);

    const nextRepo = item.newRepo ?? item.upstreamRepo;
    const prevRepos = new Set<string>(lockEntry?.previousRepos ?? []);
    if (isRename) {
      prevRepos.add(item.oldRepo ?? item.upstreamRepo);
    }
    const nextLicense =
      auditReport.license ?? item.license ?? lockEntry?.license ?? "MIT";
    const nextIsolation: IsolationMode =
      auditReport.isolationMode ??
      item.isolationMode ??
      lockEntry?.isolationMode ??
      (isCopyleftSpdx(nextLicense) ? "process-isolated-cli" : "builtin-mit");

    const nextEntry: LockEntry = {
      kind: targetKind,
      id: item.id,
      upstreamRepo: nextRepo,
      ...(normalizeOwnerId(
        item.observedOwnerId ?? item.ownerId ?? lockEntry?.ownerId,
      )
        ? {
            ownerId: normalizeOwnerId(
              item.observedOwnerId ?? item.ownerId ?? lockEntry?.ownerId,
            ),
          }
        : {}),
      previousRepos: [...prevRepos],
      version: nextVersion,
      sha256: actualSha256,
      license: nextLicense,
      isolationMode: nextIsolation,
      managementScope:
        item.managementScope ?? lockEntry?.managementScope ?? "user-managed",
      lastAuditedAt: now,
      verdict: auditReport.verdict,
      ...(snapshotDir ? { snapshotDir } : {}),
    };

    try {
      await updateLockfile(effectiveLockfilePath, (current) => ({
        ...current,
        updatedAt: now,
        entries: {
          ...current.entries,
          [item.id]: nextEntry,
        },
      }));
    } catch (error) {
      if (snapshotDir && existsSync(snapshotDir)) {
        const restoreTmp = await mkdtemp(
          join(targetParent, `.${safeId}.staging.`),
        );
        await copyDirectorySnapshot(snapshotDir, restoreTmp);
        await swapDirectoriesAtomically(restoreTmp, resolvedTargetDir).catch(
          () => {},
        );
      }
      throw error;
    }

    return {
      ok: true,
      id: item.id,
      kind: targetKind,
      status: "APPLIED",
      policyTier: effectivePolicyTier,
      previousVersion: prevVersion,
      nextVersion,
      targetDir: resolvedTargetDir,
      snapshotDir,
      auditReport,
      actualSha256,
      expectedSha256,
      lockfilePath: effectiveLockfilePath,
      message: `Applied verified update ${item.id} (${prevVersion} -> ${nextVersion}).`,
    };
  } finally {
    if (existsSync(stagingDir)) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function resolveLatestSnapshot(
  id: string,
  rollbackRoot: string,
  lockEntry?: LockEntry,
): Promise<{ snapshotDir: string; meta?: SnapshotMetadata } | null> {
  const safeId = sanitizePathSegment(id);
  const candidates: Array<{ dir: string; mtimeMs: number }> = [];

  if (lockEntry?.snapshotDir && existsSync(lockEntry.snapshotDir)) {
    const st = await stat(lockEntry.snapshotDir).catch(() => null);
    if (st?.isDirectory()) {
      candidates.push({ dir: lockEntry.snapshotDir, mtimeMs: st.mtimeMs });
    }
  }

  const itemRoot = join(rollbackRoot, safeId);
  if (existsSync(itemRoot)) {
    const names = await readdir(itemRoot).catch(() => []);
    for (const name of names) {
      if (name.endsWith(".meta.json")) continue;
      const full = join(itemRoot, name);
      const st = await lstat(full).catch(() => null);
      if (st?.isDirectory()) {
        if (!candidates.some((c) => resolve(c.dir) === resolve(full))) {
          candidates.push({ dir: full, mtimeMs: st.mtimeMs });
        }
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.dir.localeCompare(a.dir);
  });

  const chosen = candidates[0].dir;
  let meta: SnapshotMetadata | undefined;
  const metaPath = `${chosen}.meta.json`;
  if (existsSync(metaPath)) {
    try {
      meta = JSON.parse(await readFile(metaPath, "utf8")) as SnapshotMetadata;
    } catch {
      meta = undefined;
    }
  }
  return { snapshotDir: chosen, meta };
}

export async function rollbackUpdate(
  options: RollbackUpdateOptions,
): Promise<RollbackResult> {
  const resolvedTargetDir = resolve(options.targetDir);
  const effectiveLockfilePath = options.lockfilePath?.trim()
    ? resolve(options.lockfilePath.trim())
    : defaultLockfilePath(options.env);
  const effectiveRollbackRoot = options.rollbackRoot?.trim()
    ? resolve(options.rollbackRoot.trim())
    : defaultRollbackRoot(options.env);
  const now = options.now ?? new Date().toISOString();

  if (isSystemProtectedPath(resolvedTargetDir)) {
    return {
      ok: false,
      id: options.id,
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message: `Refusing to roll back system-protected path: ${resolvedTargetDir}`,
    };
  }

  const lockfile = await loadLockfile(effectiveLockfilePath, options.env);
  const lockEntry = lockfile.entries[options.id];
  const latest = await resolveLatestSnapshot(
    options.id,
    effectiveRollbackRoot,
    lockEntry,
  );
  if (!latest) {
    return {
      ok: false,
      id: options.id,
      targetDir: resolvedTargetDir,
      lockfilePath: effectiveLockfilePath,
      message: `No rollback snapshot found for "${options.id}" under ${effectiveRollbackRoot}`,
    };
  }

  const targetParent = dirname(resolvedTargetDir);
  await mkdir(targetParent, { recursive: true });
  const safeId = sanitizePathSegment(options.id);
  const stagingDir = await mkdtemp(join(targetParent, `.${safeId}.staging.`));
  await chmod(stagingDir, 0o700);

  try {
    await copyDirectorySnapshot(latest.snapshotDir, stagingDir);
    const restoredSha256 = await computeDirectorySha256(stagingDir);
    if (
      latest.meta?.sha256 &&
      !timingSafeEqualSha256(latest.meta.sha256, restoredSha256)
    ) {
      return {
        ok: false,
        id: options.id,
        targetDir: resolvedTargetDir,
        snapshotDir: latest.snapshotDir,
        lockfilePath: effectiveLockfilePath,
        message: `Rollback snapshot digest mismatch for "${options.id}"`,
      };
    }

    await swapDirectoriesAtomically(stagingDir, resolvedTargetDir);

    // Retire the consumed snapshot so sequential rollbacks walk backward to earlier snapshots.
    await rm(latest.snapshotDir, { recursive: true, force: true }).catch(
      () => {},
    );
    await rm(`${latest.snapshotDir}.meta.json`, { force: true }).catch(
      () => {},
    );

    const remainingSnapshot = await resolveLatestSnapshot(
      options.id,
      effectiveRollbackRoot,
    );

    const restoredVersion =
      latest.meta?.version ??
      basename(latest.snapshotDir).split("-")[0] ??
      lockEntry?.version ??
      "0.0.0";

    await updateLockfile(effectiveLockfilePath, (current) => {
      const existing = current.entries[options.id];
      const nextEntry: LockEntry = {
        kind: latest.meta?.kind ?? existing?.kind ?? "plugin",
        id: options.id,
        upstreamRepo:
          latest.meta?.upstreamRepo ?? existing?.upstreamRepo ?? options.id,
        ...((latest.meta?.ownerId ?? existing?.ownerId)
          ? { ownerId: latest.meta?.ownerId ?? existing?.ownerId }
          : {}),
        previousRepos: existing?.previousRepos ?? [],
        version: restoredVersion,
        sha256: restoredSha256,
        license: latest.meta?.license ?? existing?.license ?? "MIT",
        isolationMode:
          latest.meta?.isolationMode ??
          existing?.isolationMode ??
          "process-isolated-cli",
        managementScope:
          latest.meta?.managementScope ??
          existing?.managementScope ??
          "user-managed",
        lastAuditedAt: now,
        verdict: "PASS",
        ...(remainingSnapshot
          ? { snapshotDir: remainingSnapshot.snapshotDir }
          : {}),
      };
      return {
        ...current,
        updatedAt: now,
        entries: {
          ...current.entries,
          [options.id]: nextEntry,
        },
      };
    });

    return {
      ok: true,
      id: options.id,
      targetDir: resolvedTargetDir,
      restoredVersion,
      snapshotDir: latest.snapshotDir,
      lockfilePath: effectiveLockfilePath,
      message: `Rolled back "${options.id}" to version ${restoredVersion}.`,
    };
  } finally {
    if (existsSync(stagingDir)) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function rollback(
  entryId: string,
  options: Omit<RollbackUpdateOptions, "id">,
): Promise<RollbackResult> {
  return rollbackUpdate({ ...options, id: entryId });
}

const DEFAULT_STALE_STAGING_AGE_MS = 10 * 60_000;

async function cleanStaleStagingDirs(
  searchRoots: string[],
  staleAgeMs: number = DEFAULT_STALE_STAGING_AGE_MS,
): Promise<string[]> {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  const nowMs = Date.now();
  for (const rawRoot of searchRoots) {
    if (!rawRoot?.trim()) continue;
    const root = resolve(rawRoot);
    if (seen.has(root) || !existsSync(root)) continue;
    seen.add(root);
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.includes(".staging.")) continue;
      const full = join(root, name);
      try {
        const st = await lstat(full);
        if (st.isDirectory() && nowMs - st.mtimeMs >= staleAgeMs) {
          await rm(full, { recursive: true, force: true });
          cleaned.push(full);
        }
      } catch {
        // Ignore cleanup failure for transient dirs.
      }
    }
  }
  return cleaned;
}

export async function runSupplyChainDoctor(
  options: RunSupplyChainDoctorOptions = {},
): Promise<DoctorReport> {
  const effectiveLockfilePath = options.lockfilePath?.trim()
    ? resolve(options.lockfilePath.trim())
    : defaultLockfilePath(options.env);
  const effectiveRollbackRoot = options.rollbackRoot?.trim()
    ? resolve(options.rollbackRoot.trim())
    : defaultRollbackRoot(options.env);
  const now = options.now ?? new Date().toISOString();

  const stagingParents = [
    ...(options.skillRoots ?? []),
    ...(options.pluginDirs ?? []).map((p) => dirname(resolve(p))),
    ...(options.pluginDirs ?? []),
    effectiveRollbackRoot,
    dirname(effectiveLockfilePath),
  ];
  const cleanedStagingDirs = await cleanStaleStagingDirs(
    stagingParents,
    options.staleStagingAgeMs ?? DEFAULT_STALE_STAGING_AGE_MS,
  );

  const lockfileExists = existsSync(effectiveLockfilePath);
  let lockfile: SupplyChainLockfile | undefined;
  let lockfileValid = true;
  let lockfileError: string | undefined;
  const issues: string[] = [];
  let verdict: SupplyChainVerdict = "PASS";

  try {
    lockfile = await loadLockfile(effectiveLockfilePath, options.env);
  } catch (error: any) {
    lockfileValid = false;
    lockfileError = error?.message ?? String(error);
    verdict = "BLOCK";
    issues.push(`Lockfile validation failed: ${lockfileError}`);
  }

  let auditReport;
  try {
    auditReport = await auditSupplyChain({
      backendsPath: options.backendsPath,
      skillRoots: options.skillRoots,
      pluginDirs: options.pluginDirs,
      lockfile,
      env: options.env,
      now,
    });
    verdict = maxVerdict(verdict, auditReport.verdict);
    if (auditReport.verdict !== "PASS") {
      issues.push(
        `Security audit verdict ${auditReport.verdict} (${auditReport.findings.length} findings)`,
      );
    }
  } catch (error: any) {
    verdict = "BLOCK";
    issues.push(`Audit failed: ${error?.message ?? error}`);
  }

  let lockVerification;
  if (lockfile && auditReport) {
    const targetRoots: Record<string, string> = {};
    for (const target of auditReport.targets) {
      if (target.targetPath) {
        targetRoots[target.targetId] = target.targetPath;
      }
    }
    lockVerification = await verifyLockfile(lockfile, targetRoots, {
      requireAllEntries: true,
    });
    if (!lockVerification.ok) {
      verdict = maxVerdict(verdict, "BLOCK");
      issues.push(
        `Lockfile verification failed for: ${lockVerification.mismatches.map((m) => `${m.id} (${m.reason})`).join(", ")}`,
      );
    }
  }

  return {
    schemaVersion: 1,
    ok: lockfileValid && verdict === "PASS",
    verdict,
    lockfilePath: effectiveLockfilePath,
    lockfileExists,
    lockfileValid,
    ...(lockfileError ? { lockfileError } : {}),
    rollbackRoot: effectiveRollbackRoot,
    cleanedStagingDirs,
    ...(lockVerification ? { lockVerification } : {}),
    ...(auditReport ? { auditReport } : {}),
    issues,
    checkedAt: now,
  };
}
