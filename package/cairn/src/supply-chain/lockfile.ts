import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  type IsolationMode,
  type LockEntry,
  type LockfileMismatch,
  type LockfileVerifyResult,
  type ManagementScope,
  SupplyChainError,
  type SupplyChainLockfile,
  type SupplyChainVerdict,
  type TargetKind,
  type UpdatePolicyTier,
} from "./types.js";

const VALID_POLICY_TIERS = new Set<UpdatePolicyTier>([
  "manual",
  "audit-only",
  "auto-patch-safe",
  "auto-all-verified",
]);

const VALID_KINDS = new Set<TargetKind>(["skill", "plugin", "backend"]);

const VALID_ISOLATION_MODES = new Set<IsolationMode>([
  "process-isolated-cli",
  "builtin-mit",
  "mcp-stdio",
]);

const VALID_MANAGEMENT_SCOPES = new Set<ManagementScope>([
  "user-managed",
  "externally-managed",
]);

const VALID_VERDICTS = new Set<SupplyChainVerdict>([
  "PASS",
  "WARN",
  "QUARANTINE",
  "BLOCK",
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function defaultLockfilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.CAIRN_SUPPLY_CHAIN_LOCKFILE?.trim();
  if (explicit) return resolve(explicit);
  const configDir = env.CAIRN_CONFIG_DIR?.trim();
  if (configDir)
    return join(resolve(configDir), "cairn-supply-chain.lock.json");
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig) {
    return join(resolve(xdgConfig), "cairn", "cairn-supply-chain.lock.json");
  }
  const home = env.HOME?.trim() || homedir();
  return join(
    resolve(home),
    ".config",
    "cairn",
    "cairn-supply-chain.lock.json",
  );
}

export function defaultRollbackRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.CAIRN_SUPPLY_CHAIN_ROLLBACK_ROOT?.trim();
  if (explicit) return resolve(explicit);
  const stateDir = env.CAIRN_STATE_DIR?.trim();
  if (stateDir) return join(resolve(stateDir), "supply-chain", "rollback");
  const xdgState = env.XDG_STATE_HOME?.trim();
  if (xdgState) {
    return join(resolve(xdgState), "cairn", "supply-chain", "rollback");
  }
  const home = env.HOME?.trim() || homedir();
  return join(
    resolve(home),
    ".local",
    "state",
    "cairn",
    "supply-chain",
    "rollback",
  );
}

export function createEmptyLockfile(
  updatedAt = "1970-01-01T00:00:00.000Z",
  policyTier: UpdatePolicyTier = "audit-only",
): SupplyChainLockfile {
  return {
    schemaVersion: 1,
    policyTier,
    updatedAt,
    entries: {},
  };
}

export function computeSha256Bytes(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function timingSafeEqualSha256(
  expectedHex: string,
  actualHex: string,
): boolean {
  if (!SHA256_HEX_RE.test(expectedHex) || !SHA256_HEX_RE.test(actualHex)) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "hex");
  const actualBuf = Buffer.from(actualHex.toLowerCase(), "hex");
  if (expectedBuf.length !== 32 || actualBuf.length !== 32) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export async function computeDirectorySha256(dirPath: string): Promise<string> {
  const resolved = resolve(dirPath);
  let rootStat;
  try {
    rootStat = await lstat(resolved);
  } catch (error: any) {
    throw new SupplyChainError(
      "CAIRN_TARGET_NOT_FOUND",
      `cannot stat directory ${resolved}: ${error?.message ?? error}`,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new SupplyChainError(
      "CAIRN_INVALID_TARGET",
      `expected directory at ${resolved}`,
    );
  }
  const rootReal = await realpath(resolved);
  const files: Array<{ relPath: string; fullPath: string }> = [];

  const walk = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: false });
    entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      const fullPath = join(currentDir, name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await realpath(fullPath);
        } catch {
          throw new SupplyChainError(
            "SYMLINK_ESCAPE",
            `dangling symlink rejected inside ${resolved}: ${fullPath}`,
          );
        }
        if (!isInsideRoot(rootReal, targetReal)) {
          throw new SupplyChainError(
            "SYMLINK_ESCAPE",
            `symlink escape rejected inside ${resolved}: ${fullPath} -> ${targetReal}`,
          );
        }
        // SAFETY: Do not traverse internal symlinks to avoid cycles; hash regular files only.
        continue;
      }
      if (st.isDirectory()) {
        await walk(fullPath);
      } else if (st.isFile()) {
        const relPath = relative(resolved, fullPath).split(sep).join("/");
        files.push({ relPath, fullPath });
      }
    }
  };

  await walk(resolved);
  files.sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );

  const hash = createHash("sha256");
  for (const item of files) {
    const data = await readFile(item.fullPath);
    hash.update(`F\0${item.relPath}\0${data.byteLength}\0`);
    hash.update(data);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function validateLockEntry(
  key: string,
  raw: unknown,
  lockPath: string,
): LockEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" must be an object`,
    );
  }
  const obj = raw as Record<string, unknown>;
  if (!VALID_KINDS.has(obj.kind as TargetKind)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid kind`,
    );
  }
  if (typeof obj.id !== "string" || !obj.id.trim()) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" missing valid id`,
    );
  }
  if (typeof obj.upstreamRepo !== "string") {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" missing upstreamRepo`,
    );
  }
  if (
    !Array.isArray(obj.previousRepos) ||
    !obj.previousRepos.every((r) => typeof r === "string")
  ) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid previousRepos`,
    );
  }
  if (typeof obj.version !== "string" || !obj.version.trim()) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" missing version`,
    );
  }
  if (typeof obj.sha256 !== "string" || !SHA256_HEX_RE.test(obj.sha256)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid sha256`,
    );
  }
  if (typeof obj.license !== "string" || !obj.license.trim()) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" missing license`,
    );
  }
  if (!VALID_ISOLATION_MODES.has(obj.isolationMode as IsolationMode)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid isolationMode`,
    );
  }
  if (
    obj.managementScope !== undefined &&
    !VALID_MANAGEMENT_SCOPES.has(obj.managementScope as ManagementScope)
  ) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid managementScope`,
    );
  }
  if (typeof obj.lastAuditedAt !== "string" || !obj.lastAuditedAt.trim()) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" missing lastAuditedAt`,
    );
  }
  if (!VALID_VERDICTS.has(obj.verdict as SupplyChainVerdict)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid verdict`,
    );
  }
  if (
    obj.ownerId !== undefined &&
    typeof obj.ownerId !== "string" &&
    typeof obj.ownerId !== "number"
  ) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid ownerId`,
    );
  }
  if (obj.snapshotDir !== undefined && typeof obj.snapshotDir !== "string") {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entry "${key}" has invalid snapshotDir`,
    );
  }

  const normalizedOwnerId =
    typeof obj.ownerId === "number"
      ? Number.isFinite(obj.ownerId)
        ? String(obj.ownerId)
        : undefined
      : typeof obj.ownerId === "string" && obj.ownerId.trim()
        ? obj.ownerId.trim()
        : undefined;

  return {
    kind: obj.kind as TargetKind,
    id: obj.id.trim(),
    upstreamRepo: obj.upstreamRepo,
    ...(normalizedOwnerId !== undefined ? { ownerId: normalizedOwnerId } : {}),
    previousRepos: [...(obj.previousRepos as string[])],
    version: obj.version.trim(),
    sha256: obj.sha256.toLowerCase(),
    license: obj.license.trim(),
    isolationMode: obj.isolationMode as IsolationMode,
    ...(obj.managementScope !== undefined
      ? { managementScope: obj.managementScope as ManagementScope }
      : {}),
    lastAuditedAt: obj.lastAuditedAt,
    verdict: obj.verdict as SupplyChainVerdict,
    ...(typeof obj.snapshotDir === "string"
      ? { snapshotDir: obj.snapshotDir }
      : {}),
  };
}

export function validateLockfileObject(
  parsed: unknown,
  lockPath = "<memory>",
): SupplyChainLockfile {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: root must be an object`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: unsupported schemaVersion ${String(obj.schemaVersion)}`,
    );
  }
  if (!VALID_POLICY_TIERS.has(obj.policyTier as UpdatePolicyTier)) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: invalid policyTier ${String(obj.policyTier)}`,
    );
  }
  if (typeof obj.updatedAt !== "string" || !obj.updatedAt.trim()) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: missing updatedAt`,
    );
  }
  if (
    !obj.entries ||
    typeof obj.entries !== "object" ||
    Array.isArray(obj.entries)
  ) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `corrupt lockfile ${lockPath}: entries must be an object`,
    );
  }
  const entries: Record<string, LockEntry> = {};
  for (const [key, value] of Object.entries(obj.entries)) {
    if (!key.trim()) {
      throw new SupplyChainError(
        "CAIRN_LOCKFILE_CORRUPT",
        `corrupt lockfile ${lockPath}: empty entry key`,
      );
    }
    entries[key] = validateLockEntry(key, value, lockPath);
  }
  return {
    schemaVersion: 1,
    policyTier: obj.policyTier as UpdatePolicyTier,
    updatedAt: obj.updatedAt,
    entries,
  };
}

export async function loadLockfile(
  lockfilePath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SupplyChainLockfile> {
  const targetPath = lockfilePath?.trim()
    ? resolve(lockfilePath.trim())
    : defaultLockfilePath(env);
  if (!existsSync(targetPath)) {
    return createEmptyLockfile();
  }
  let raw: string;
  try {
    raw = await readFile(targetPath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return createEmptyLockfile();
    }
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `failed reading lockfile ${targetPath}: ${error?.message ?? error}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: any) {
    throw new SupplyChainError(
      "CAIRN_LOCKFILE_CORRUPT",
      `malformed JSON in lockfile ${targetPath}: ${error?.message ?? error}`,
    );
  }
  return validateLockfileObject(parsed, targetPath);
}

const STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MAX_MS = 5_000;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function withLockfileMutex<T>(
  lockfilePath: string,
  fn: () => Promise<T>,
  options: { staleLockMs?: number; retryTimeoutMs?: number } = {},
): Promise<T> {
  const targetPath = resolve(lockfilePath);
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const mutexPath = `${targetPath}.lock`;
  const reclaimPath = `${mutexPath}.reclaim`;
  const staleLockMs = options.staleLockMs ?? STALE_LOCK_MS;
  const retryTimeoutMs = options.retryTimeoutMs ?? LOCK_RETRY_MAX_MS;
  const deadline = Date.now() + retryTimeoutMs;

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  while (!handle) {
    try {
      handle = await open(mutexPath, "wx", 0o600);
    } catch (error: any) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        const st = await stat(mutexPath);
        if (Date.now() - st.mtimeMs > staleLockMs) {
          let reclaimHandle: Awaited<ReturnType<typeof open>> | null = null;
          try {
            reclaimHandle = await open(reclaimPath, "wx", 0o600);
            const st2 = await stat(mutexPath).catch(() => null);
            if (
              st2 &&
              st2.ino === st.ino &&
              Date.now() - st2.mtimeMs > staleLockMs
            ) {
              const reclaimedTemp = `${mutexPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
              await rename(mutexPath, reclaimedTemp).catch(() => {});
              await rm(reclaimedTemp, { force: true }).catch(() => {});
            }
          } catch {
            // Another contender holds reclaimPath, or reclaimPath itself is stale.
            const reclaimSt = await stat(reclaimPath).catch(() => null);
            if (reclaimSt && Date.now() - reclaimSt.mtimeMs > staleLockMs) {
              await rm(reclaimPath, { force: true }).catch(() => {});
            }
          } finally {
            if (reclaimHandle) {
              await reclaimHandle.close().catch(() => {});
              await rm(reclaimPath, { force: true }).catch(() => {});
            }
          }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new SupplyChainError(
          "CAIRN_LOCKFILE_BUSY",
          `timed out waiting for lockfile mutex ${mutexPath}`,
        );
      }
      await sleepMs(20);
    }
  }

  try {
    await handle
      .writeFile(`${process.pid}\n${new Date().toISOString()}\n`, "utf8")
      .catch(() => {});
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await rm(mutexPath, { force: true }).catch(() => {});
  }
}

async function writeLockfileUnlocked(
  targetPath: string,
  lockfile: SupplyChainLockfile,
): Promise<void> {
  const validated = validateLockfileObject(lockfile, targetPath);
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function saveLockfile(
  lockfilePath: string,
  lockfile: SupplyChainLockfile,
): Promise<void> {
  const targetPath = resolve(lockfilePath);
  await withLockfileMutex(targetPath, async () => {
    await writeLockfileUnlocked(targetPath, lockfile);
  });
}

export async function updateLockfile(
  lockfilePath: string,
  mutator: (
    current: SupplyChainLockfile,
  ) => SupplyChainLockfile | Promise<SupplyChainLockfile>,
): Promise<SupplyChainLockfile> {
  const targetPath = resolve(lockfilePath);
  return withLockfileMutex(targetPath, async () => {
    const current = await loadLockfile(targetPath);
    const next = await mutator(current);
    await writeLockfileUnlocked(targetPath, next);
    return next;
  });
}

export async function verifyLockfile(
  lockfile: SupplyChainLockfile,
  targetRoots: Record<string, string>,
  options: { requireAllEntries?: boolean } = {},
): Promise<LockfileVerifyResult> {
  const verified: string[] = [];
  const mismatches: LockfileMismatch[] = [];
  let checked = 0;

  for (const [id, entry] of Object.entries(lockfile.entries)) {
    const hasRoot = Object.prototype.hasOwnProperty.call(targetRoots, id);
    if (!hasRoot) {
      if (options.requireAllEntries) {
        checked += 1;
        mismatches.push({
          id,
          expectedSha256: entry.sha256,
          reason: "TARGET_MISSING",
        });
      }
      continue;
    }

    checked += 1;
    const rawTarget = targetRoots[id];
    const targetPath = rawTarget ? resolve(rawTarget) : "";
    if (!targetPath || !existsSync(targetPath)) {
      mismatches.push({
        id,
        expectedSha256: entry.sha256,
        reason: "TARGET_MISSING",
      });
      continue;
    }

    if (!SHA256_HEX_RE.test(entry.sha256)) {
      mismatches.push({
        id,
        expectedSha256: entry.sha256,
        reason: "INVALID_EXPECTED_DIGEST",
      });
      continue;
    }

    try {
      const st = await lstat(targetPath);
      let actualSha256: string;
      if (st.isDirectory()) {
        actualSha256 = await computeDirectorySha256(targetPath);
      } else if (st.isFile()) {
        actualSha256 = computeSha256Bytes(await readFile(targetPath));
      } else {
        mismatches.push({
          id,
          expectedSha256: entry.sha256,
          reason: st.isSymbolicLink() ? "SYMLINK_ESCAPE" : "TARGET_MISSING",
        });
        continue;
      }

      if (timingSafeEqualSha256(entry.sha256, actualSha256)) {
        verified.push(id);
      } else {
        mismatches.push({
          id,
          expectedSha256: entry.sha256,
          actualSha256,
          reason: "DIGEST_MISMATCH",
        });
      }
    } catch (error: any) {
      mismatches.push({
        id,
        expectedSha256: entry.sha256,
        reason:
          error?.code === "SYMLINK_ESCAPE"
            ? "SYMLINK_ESCAPE"
            : "TARGET_MISSING",
      });
    }
  }

  return {
    ok: mismatches.length === 0,
    checked,
    verified,
    mismatches,
  };
}
