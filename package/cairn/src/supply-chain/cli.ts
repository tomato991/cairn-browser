import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";

import {
  loadBackendsRegistrySafe,
  probeRegistryBackends,
} from "../skill-governor/backends.js";
import { parseSkillDocument } from "../skill-governor/frontmatter.js";
import { discoverDefaultRoots } from "../skill-governor/scanner.js";
import { auditSupplyChain } from "./auditor.js";
import {
  defaultLockfilePath,
  defaultRollbackRoot,
  loadLockfile,
  updateLockfile,
  verifyLockfile,
} from "./lockfile.js";
import type {
  BackendRegistry,
  LockEntry,
  RollbackResult,
  StagedUpdateResult,
  SupplyChainAuditReport,
  SupplyChainLockfile,
  UpdatePolicyTier,
  UpstreamCheckItem,
} from "./types.js";
import {
  applyStagedUpdate,
  checkUpstreamUpdates,
  rollback,
  runSupplyChainDoctor,
  type FetchArtifactImpl,
  type FetchLike,
  type ManagedTargetDescriptor,
} from "./updater.js";

type WritableLike = {
  write(chunk: string): unknown;
};

export interface SupplyChainCliOptions {
  argv?: string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetchImpl?: FetchLike;
  fetchArtifactImpl?: FetchArtifactImpl;
}

const VALID_POLICY_TIERS = new Set<UpdatePolicyTier>([
  "manual",
  "audit-only",
  "auto-patch-safe",
  "auto-all-verified",
]);

export const SUPPLY_CHAIN_USAGE = `Usage:
  cairn supply-chain audit [--plugins-dir <dir>]... [--skills-dir <dir>]... [--backends <path>] [--lockfile <path>] [--write-lockfile] [--fail-on-warn] [--json]
  cairn supply-chain check-updates [--lockfile <path>] [--backends <path>] [--offline] [--json]
  cairn supply-chain update (--id <id> | --all) [--policy <manual|audit-only|auto-patch-safe|auto-all-verified>] [--approve-rename] [--dry-run] [--target-dir <dir>] [--lockfile <path>] [--rollback-root <dir>] [--backends <path>] [--offline] [--json]
  cairn supply-chain rollback --id <id> [--target-dir <dir>] [--lockfile <path>] [--rollback-root <dir>] [--json]
  cairn supply-chain doctor [--plugins-dir <dir>]... [--skills-dir <dir>]... [--backends <path>] [--lockfile <path>] [--rollback-root <dir>] [--json]
  cairn supply-chain lock [--plugins-dir <dir>]... [--skills-dir <dir>]... [--backends <path>] [--lockfile <path>] [--verify] [--json]
`;

interface ParsedArgs {
  multi: Map<string, string[]>;
  single: Map<string, string>;
  booleans: Set<string>;
  positionals: string[];
}

function parseFlags(
  args: string[],
  valueFlags: Set<string>,
  multiFlags: Set<string>,
  boolFlags: Set<string>,
): { ok: true; parsed: ParsedArgs } | { ok: false; error: string } {
  const multi = new Map<string, string[]>();
  const single = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "-h") {
      booleans.add("--help");
      continue;
    }
    const eqIdx = token.indexOf("=");
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);

    if (boolFlags.has(flag)) {
      if (eqIdx !== -1) {
        return { ok: false, error: `${flag} does not take a value` };
      }
      booleans.add(flag);
      continue;
    }

    if (multiFlags.has(flag) || valueFlags.has(flag)) {
      const val = eqIdx === -1 ? args[++i] : token.slice(eqIdx + 1);
      if (val === undefined || val === "") {
        return { ok: false, error: `${flag} requires a value` };
      }
      if (multiFlags.has(flag)) {
        const list = multi.get(flag) ?? [];
        list.push(val);
        multi.set(flag, list);
      } else {
        single.set(flag, val);
      }
      continue;
    }

    return { ok: false, error: `unknown flag: ${flag}` };
  }

  return { ok: true, parsed: { multi, single, booleans, positionals } };
}

function write(stream: WritableLike, text: string): void {
  stream.write(text);
}

function splitMulti(values: string[] | undefined): string[] {
  if (!values) return [];
  const out: string[] = [];
  for (const v of values) {
    for (const part of v.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function resolveXdgConfigHome(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return resolve(xdg);
  const home = env.HOME?.trim() || homedir();
  return join(resolve(home), ".config");
}

function resolveXdgDataHome(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return resolve(xdg);
  const home = env.HOME?.trim() || homedir();
  return join(resolve(home), ".local", "share");
}

function sanitizeSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+/, "") || "target";
}

export function defaultOverlayTargetDir(
  kind: "skill" | "plugin" | "backend",
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const safeId = sanitizeSegment(id);
  if (kind === "skill") {
    return join(resolveXdgConfigHome(env), "cairn", "skills", safeId);
  }
  if (kind === "plugin") {
    return join(resolveXdgConfigHome(env), "cairn", "plugins", safeId);
  }
  return join(resolveXdgDataHome(env), "cairn", "bin", safeId);
}

async function discoverPluginDirsFromParent(
  parentDir: string,
): Promise<string[]> {
  if (!existsSync(parentDir)) return [];
  const out: string[] = [];
  try {
    const entries = await readdir(parentDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(parentDir, entry.name);
      if (
        existsSync(join(full, "package.json")) ||
        existsSync(join(full, "src"))
      ) {
        out.push(full);
      }
    }
  } catch {
    // Ignore unreadable plugins root.
  }
  return out;
}

export async function resolveDiscoveryInputs(options: {
  pluginsDirs?: string[];
  skillsDirs?: string[];
  backendsPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  pluginDirs: string[];
  skillRoots: string[];
  backendsPath?: string;
  backendsRegistry?: BackendRegistry;
}> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const { registryPath, registry } = loadBackendsRegistrySafe({
    backendsPath: options.backendsPath,
    cwd,
    env,
  });

  const pluginDirs: string[] = [];
  const seenPlugins = new Set<string>();
  const explicitPlugins = options.pluginsDirs ?? [];
  if (explicitPlugins.length > 0) {
    for (const raw of explicitPlugins) {
      const abs = resolve(cwd, raw);
      if (!existsSync(abs)) {
        if (!seenPlugins.has(abs)) {
          seenPlugins.add(abs);
          pluginDirs.push(abs);
        }
        continue;
      }
      if (
        existsSync(join(abs, "package.json")) ||
        existsSync(join(abs, "src"))
      ) {
        if (!seenPlugins.has(abs)) {
          seenPlugins.add(abs);
          pluginDirs.push(abs);
        }
      } else {
        const subdirs = await discoverPluginDirsFromParent(abs);
        for (const sub of subdirs) {
          if (!seenPlugins.has(sub)) {
            seenPlugins.add(sub);
            pluginDirs.push(sub);
          }
        }
      }
    }
  } else {
    const repoPluginsParent = registryPath
      ? dirname(registryPath)
      : join(resolve(cwd), "plugins");
    const candidates = [
      repoPluginsParent,
      join(resolveXdgConfigHome(env), "cairn", "plugins"),
    ];
    for (const parent of candidates) {
      const subdirs = await discoverPluginDirsFromParent(parent);
      for (const sub of subdirs) {
        if (!seenPlugins.has(sub)) {
          seenPlugins.add(sub);
          pluginDirs.push(sub);
        }
      }
    }
  }

  let skillRoots: string[];
  if (options.skillsDirs && options.skillsDirs.length > 0) {
    skillRoots = options.skillsDirs.map((p) => resolve(cwd, p));
  } else {
    const roots = await discoverDefaultRoots(cwd, env);
    skillRoots = roots.map((r) => r.path);
  }

  let enrichedRegistry = registry;
  if (registry) {
    const probed = probeRegistryBackends({
      backendsPath: registryPath,
      cwd,
      env,
    });
    const nextBackends: BackendRegistry["backends"] = {};
    for (const [id, entry] of Object.entries(registry.backends)) {
      const probeEntry = probed.backends[id];
      const probePath =
        probeEntry && typeof probeEntry.path === "string"
          ? probeEntry.path
          : undefined;
      nextBackends[id] = {
        ...entry,
        ...(probePath && !entry.resolvedPath
          ? { resolvedPath: probePath }
          : {}),
      };
    }
    enrichedRegistry = {
      schemaVersion: registry.schemaVersion,
      backends: nextBackends,
    };
  }

  return {
    pluginDirs,
    skillRoots,
    backendsPath: registryPath ?? options.backendsPath,
    backendsRegistry: enrichedRegistry,
  };
}

async function readTargetMetadataForLock(
  target: SupplyChainAuditReport["targets"][number],
  registry?: BackendRegistry,
  existingEntry?: LockEntry,
): Promise<{
  version: string;
  upstreamRepo: string;
  previousRepos: string[];
  license: string;
  isolationMode: LockEntry["isolationMode"];
  managementScope?: LockEntry["managementScope"];
  ownerId?: string | number;
}> {
  if (target.targetKind === "backend") {
    const entry = registry?.backends?.[target.targetId];
    return {
      version: entry?.version ?? existingEntry?.version ?? "0.1.0",
      upstreamRepo:
        entry?.upstreamRepo ?? existingEntry?.upstreamRepo ?? target.targetId,
      previousRepos: entry?.previousRepos ?? existingEntry?.previousRepos ?? [],
      license: target.license ?? entry?.license ?? "MIT",
      isolationMode:
        target.isolationMode ?? entry?.isolationMode ?? "process-isolated-cli",
      managementScope: entry?.managementScope ?? existingEntry?.managementScope,
      ...(entry?.ownerId !== undefined
        ? { ownerId: entry.ownerId }
        : existingEntry?.ownerId !== undefined
          ? { ownerId: existingEntry.ownerId }
          : {}),
    };
  }

  if (target.targetKind === "plugin" && target.targetPath) {
    let version = existingEntry?.version ?? "0.1.0";
    let upstreamRepo = existingEntry?.upstreamRepo ?? target.targetId;
    const pkgPath = join(target.targetPath, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as Record<
          string,
          unknown
        >;
        if (typeof pkg.version === "string" && pkg.version.trim()) {
          version = pkg.version.trim();
        }
        if (typeof pkg.name === "string" && pkg.name.trim()) {
          upstreamRepo = existingEntry?.upstreamRepo ?? pkg.name.trim();
        }
      } catch {
        // Use fallback version if package.json is unreadable.
      }
    }
    return {
      version,
      upstreamRepo,
      previousRepos: existingEntry?.previousRepos ?? [],
      license: target.license ?? existingEntry?.license ?? "MIT",
      isolationMode:
        target.isolationMode ?? existingEntry?.isolationMode ?? "builtin-mit",
      managementScope: existingEntry?.managementScope ?? "user-managed",
      ...(existingEntry?.ownerId !== undefined
        ? { ownerId: existingEntry.ownerId }
        : {}),
    };
  }

  let version = existingEntry?.version ?? "0.0.0";
  let license = target.license ?? existingEntry?.license ?? "MIT";
  if (target.targetPath) {
    const skillMd = join(target.targetPath, "SKILL.md");
    if (existsSync(skillMd)) {
      try {
        const parsed = parseSkillDocument(await readFile(skillMd, "utf8"));
        const nested =
          parsed.data.metadata &&
          typeof parsed.data.metadata === "object" &&
          !Array.isArray(parsed.data.metadata)
            ? (parsed.data.metadata as Record<string, unknown>)
            : {};
        const rawVer = parsed.data.version ?? nested.version;
        if (typeof rawVer === "string" && rawVer.trim()) {
          version = rawVer.trim();
        }
        const rawLic = parsed.data.license ?? nested.license;
        if (typeof rawLic === "string" && rawLic.trim()) {
          license = rawLic.trim();
        }
      } catch {
        // Keep fallback metadata.
      }
    }
  }
  return {
    version,
    upstreamRepo: existingEntry?.upstreamRepo ?? target.targetId,
    previousRepos: existingEntry?.previousRepos ?? [],
    license,
    isolationMode:
      target.isolationMode ?? existingEntry?.isolationMode ?? "builtin-mit",
    managementScope: existingEntry?.managementScope ?? "user-managed",
    ...(existingEntry?.ownerId !== undefined
      ? { ownerId: existingEntry.ownerId }
      : {}),
  };
}

export async function writeLockfileFromAudit(
  lockfilePath: string,
  report: SupplyChainAuditReport,
  registry?: BackendRegistry,
  now: string = new Date().toISOString(),
): Promise<{ lockfile: SupplyChainLockfile; updatedEntries: string[] }> {
  const updatedEntries: string[] = [];
  const lockfile = await updateLockfile(lockfilePath, async (current) => {
    const nextEntries: Record<string, LockEntry> = { ...current.entries };
    for (const target of report.targets) {
      if (target.verdict === "BLOCK" || target.verdict === "QUARANTINE") {
        continue;
      }
      if (!target.sha256 || !/^[0-9a-f]{64}$/i.test(target.sha256)) {
        continue;
      }
      const existing = current.entries[target.targetId];
      const meta = await readTargetMetadataForLock(target, registry, existing);
      nextEntries[target.targetId] = {
        kind: target.targetKind,
        id: target.targetId,
        upstreamRepo: meta.upstreamRepo,
        ...(meta.ownerId !== undefined ? { ownerId: meta.ownerId } : {}),
        previousRepos: meta.previousRepos,
        version: meta.version,
        sha256: target.sha256.toLowerCase(),
        license: meta.license,
        isolationMode: meta.isolationMode,
        ...(meta.managementScope
          ? { managementScope: meta.managementScope }
          : {}),
        lastAuditedAt: now,
        verdict: target.verdict,
        ...(existing?.snapshotDir ? { snapshotDir: existing.snapshotDir } : {}),
      };
      updatedEntries.push(target.targetId);
    }
    return {
      ...current,
      updatedAt: now,
      entries: nextEntries,
    };
  });
  return { lockfile, updatedEntries };
}

export interface CheckUpdatesOutputItem extends Omit<
  UpstreamCheckItem,
  "status"
> {
  status:
    UpstreamCheckItem["status"] | "PENDING_RENAME_APPROVAL" | "OFFLINE_SKIPPED";
  renameApprovalRequired?: boolean;
}

export async function runCheckUpdatesQuery(options: {
  lockfilePath?: string;
  backendsPath?: string;
  offline?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: string;
}): Promise<{
  schemaVersion: 1;
  offline: boolean;
  lockfilePath: string;
  policyTier: UpdatePolicyTier;
  items: CheckUpdatesOutputItem[];
  checkedAt: string;
}> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? new Date().toISOString();
  const effectiveLockfilePath = options.lockfilePath?.trim()
    ? resolve(cwd, options.lockfilePath.trim())
    : defaultLockfilePath(env);
  const lockfile = await loadLockfile(effectiveLockfilePath, env);
  const { registry } = loadBackendsRegistrySafe({
    backendsPath: options.backendsPath,
    cwd,
    env,
  });

  const backendIds = new Set(Object.keys(registry?.backends ?? {}));
  const extraPlugins: ManagedTargetDescriptor[] = [];
  const extraSkills: ManagedTargetDescriptor[] = [];
  for (const entry of Object.values(lockfile.entries)) {
    if (entry.kind === "backend" && backendIds.has(entry.id)) continue;
    const descriptor: ManagedTargetDescriptor = {
      id: entry.id,
      kind: entry.kind,
      upstreamRepo: entry.upstreamRepo,
      previousRepos: entry.previousRepos,
      ownerId: entry.ownerId,
      version: entry.version,
      license: entry.license,
      isolationMode: entry.isolationMode,
      managementScope: entry.managementScope,
    };
    if (entry.kind === "plugin") extraPlugins.push(descriptor);
    else if (entry.kind === "skill") extraSkills.push(descriptor);
  }

  const offline = Boolean(options.offline);
  const rawItems = await checkUpstreamUpdates({
    lockfile,
    backends: registry,
    plugins: extraPlugins,
    skills: extraSkills,
    fetchImpl: options.fetchImpl,
    allowLiveNetwork: !offline && !options.fetchImpl,
    now,
  });

  const items: CheckUpdatesOutputItem[] = rawItems.map((item) => {
    const lockEntry = lockfile.entries[item.id];
    const backendEntry = registry?.backends?.[item.id];
    const hasLocalRename =
      Boolean(lockEntry?.upstreamRepo) &&
      Boolean(backendEntry?.upstreamRepo) &&
      lockEntry!.upstreamRepo.toLowerCase() !==
        backendEntry!.upstreamRepo.toLowerCase() &&
      (backendEntry!.previousRepos ?? [])
        .map((r) => r.toLowerCase())
        .includes(lockEntry!.upstreamRepo.toLowerCase());

    if (hasLocalRename && item.status !== "EXTERNALLY_MANAGED") {
      const requiresApproval =
        lockfile.policyTier !== "auto-all-verified" || !item.ownerIdMatch;
      return {
        ...item,
        status: requiresApproval
          ? "PENDING_RENAME_APPROVAL"
          : "RENAMED_UPSTREAM",
        oldRepo: lockEntry!.upstreamRepo,
        newRepo: backendEntry!.upstreamRepo,
        renameApprovalRequired: requiresApproval,
        message: `Upstream repository renamed ${lockEntry!.upstreamRepo} -> ${backendEntry!.upstreamRepo}`,
      };
    }

    if (item.status === "RENAMED_UPSTREAM") {
      const requiresApproval =
        lockfile.policyTier !== "auto-all-verified" || !item.ownerIdMatch;
      return {
        ...item,
        status: requiresApproval
          ? "PENDING_RENAME_APPROVAL"
          : "RENAMED_UPSTREAM",
        renameApprovalRequired: requiresApproval,
      };
    }

    if (item.status === "ERROR") {
      if (
        offline ||
        item.message?.startsWith("Offline mode:") ||
        item.message?.includes("fetch failed")
      ) {
        return {
          ...item,
          status: "OFFLINE_SKIPPED",
          message: offline
            ? "Skipped upstream check in offline mode."
            : item.message,
        };
      }
    }

    return item;
  });

  return {
    schemaVersion: 1,
    offline,
    lockfilePath: effectiveLockfilePath,
    policyTier: lockfile.policyTier,
    items,
    checkedAt: now,
  };
}

export async function runSupplyChainCli(
  options: SupplyChainCliOptions = {},
): Promise<number> {
  const argv = options.argv ?? [];
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    write(stdout, SUPPLY_CHAIN_USAGE);
    return 0;
  }

  const rest = argv.slice(1);

  if (sub === "audit") {
    const res = parseFlags(
      rest,
      new Set(["--backends", "--lockfile"]),
      new Set(["--plugins-dir", "--skills-dir", "--root"]),
      new Set(["--write-lockfile", "--fail-on-warn", "--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn supply-chain audit: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { multi, single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SUPPLY_CHAIN_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn supply-chain audit: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }

    const pluginsDirs = splitMulti(multi.get("--plugins-dir"));
    const skillsDirs = [
      ...splitMulti(multi.get("--skills-dir")),
      ...splitMulti(multi.get("--root")),
    ];
    const lockfileArg = single.get("--lockfile");
    const effectiveLockfilePath = lockfileArg
      ? resolve(cwd, lockfileArg)
      : defaultLockfilePath(env);

    try {
      const discovery = await resolveDiscoveryInputs({
        pluginsDirs: pluginsDirs.length > 0 ? pluginsDirs : undefined,
        skillsDirs: skillsDirs.length > 0 ? skillsDirs : undefined,
        backendsPath: single.get("--backends"),
        cwd,
        env,
      });

      const report = await auditSupplyChain({
        pluginDirs: discovery.pluginDirs,
        skillRoots: discovery.skillRoots,
        backendsRegistry: discovery.backendsRegistry,
        lockfilePath: existsSync(effectiveLockfilePath)
          ? effectiveLockfilePath
          : undefined,
        env,
      });

      const writeLock = booleans.has("--write-lockfile");
      let lockWritten: string[] | undefined;
      if (
        writeLock &&
        report.verdict !== "BLOCK" &&
        report.verdict !== "QUARANTINE"
      ) {
        const lockRes = await writeLockfileFromAudit(
          effectiveLockfilePath,
          report,
          discovery.backendsRegistry,
          report.auditedAt,
        );
        lockWritten = lockRes.updatedEntries;
      }

      const payload = writeLock
        ? {
            ...report,
            lockfilePath: effectiveLockfilePath,
            lockfileUpdated: Boolean(lockWritten),
            ...(lockWritten ? { updatedEntries: lockWritten } : {}),
          }
        : report;

      if (booleans.has("--json")) {
        write(stdout, `${JSON.stringify(payload, null, 2)}\n`);
      } else {
        write(
          stdout,
          `Supply-chain audit: verdict=${report.verdict} targets=${report.summary.totalTargets} passed=${report.summary.passed} warned=${report.summary.warned} quarantined=${report.summary.quarantined} blocked=${report.summary.blocked}\n`,
        );
        for (const f of report.findings) {
          write(
            stdout,
            `  [${f.verdict}] ${f.code} (${f.targetKind}:${f.targetId}): ${f.message}\n`,
          );
        }
      }

      if (report.verdict === "BLOCK" || report.verdict === "QUARANTINE") {
        return 2;
      }
      if (booleans.has("--fail-on-warn") && report.verdict === "WARN") {
        return 1;
      }
      return 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (booleans.has("--json")) {
        write(
          stdout,
          `${JSON.stringify({ schemaVersion: 1, ok: false, verdict: "BLOCK", error: msg }, null, 2)}\n`,
        );
      } else {
        write(stderr, `cairn supply-chain audit: ${msg}\n`);
      }
      return 2;
    }
  }

  if (sub === "check-updates") {
    const res = parseFlags(
      rest,
      new Set(["--lockfile", "--backends"]),
      new Set(),
      new Set(["--offline", "--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn supply-chain check-updates: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SUPPLY_CHAIN_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn supply-chain check-updates: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }

    try {
      const report = await runCheckUpdatesQuery({
        lockfilePath: single.get("--lockfile"),
        backendsPath: single.get("--backends"),
        offline: booleans.has("--offline"),
        cwd,
        env,
        fetchImpl: options.fetchImpl,
      });

      if (booleans.has("--json")) {
        write(stdout, `${JSON.stringify(report, null, 2)}\n`);
      } else {
        write(
          stdout,
          `Supply-chain update check (policy=${report.policyTier}, offline=${report.offline}): ${report.items.length} targets\n`,
        );
        for (const item of report.items) {
          write(
            stdout,
            `  ${item.id} [${item.kind}] ${item.status} (${item.upstreamRepo})${item.message ? `: ${item.message}` : ""}\n`,
          );
        }
      }
      return 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      write(stderr, `cairn supply-chain check-updates: ${msg}\n`);
      return 2;
    }
  }

  if (sub === "update") {
    const res = parseFlags(
      rest,
      new Set([
        "--id",
        "--policy",
        "--lockfile",
        "--backends",
        "--target-dir",
        "--rollback-root",
      ]),
      new Set(),
      new Set([
        "--all",
        "--approve-rename",
        "--dry-run",
        "--offline",
        "--json",
        "--help",
      ]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn supply-chain update: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SUPPLY_CHAIN_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn supply-chain update: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }

    const targetId = single.get("--id");
    const updateAll = booleans.has("--all");
    if (!targetId && !updateAll) {
      write(stderr, "cairn supply-chain update: requires --id <id> or --all\n");
      return 2;
    }

    const rawPolicy = single.get("--policy") as UpdatePolicyTier | undefined;
    if (rawPolicy && !VALID_POLICY_TIERS.has(rawPolicy)) {
      write(
        stderr,
        `cairn supply-chain update: invalid --policy "${rawPolicy}"\n`,
      );
      return 2;
    }

    const dryRun = booleans.has("--dry-run");
    const approveRename = booleans.has("--approve-rename");
    const offline = booleans.has("--offline") || !options.fetchImpl;
    const lockfileArg = single.get("--lockfile");
    const effectiveLockfilePath = lockfileArg
      ? resolve(cwd, lockfileArg)
      : defaultLockfilePath(env);
    const rollbackRoot = single.get("--rollback-root")
      ? resolve(cwd, single.get("--rollback-root")!)
      : defaultRollbackRoot(env);

    try {
      const check = await runCheckUpdatesQuery({
        lockfilePath: effectiveLockfilePath,
        backendsPath: single.get("--backends"),
        offline: booleans.has("--offline"),
        cwd,
        env,
        fetchImpl: options.fetchImpl,
      });

      const effectivePolicy: UpdatePolicyTier = rawPolicy ?? check.policyTier;
      const selectedItems = targetId
        ? check.items.filter((item) => item.id === targetId)
        : check.items;

      if (selectedItems.length === 0) {
        const msg = `No matching supply-chain target found for id "${targetId}"`;
        if (booleans.has("--json")) {
          write(
            stdout,
            `${JSON.stringify({ schemaVersion: 1, ok: false, error: msg }, null, 2)}\n`,
          );
        } else {
          write(stderr, `cairn supply-chain update: ${msg}\n`);
        }
        return 2;
      }

      const results: Array<Record<string, unknown>> = [];
      let hasFailure = false;

      for (const item of selectedItems) {
        const targetDir = single.get("--target-dir")
          ? resolve(cwd, single.get("--target-dir")!)
          : defaultOverlayTargetDir(item.kind, item.id, env);

        if (dryRun) {
          const isRename =
            item.status === "RENAMED_UPSTREAM" ||
            item.status === "PENDING_RENAME_APPROVAL";
          const dryStatus =
            item.status === "EXTERNALLY_MANAGED"
              ? "EXTERNALLY_MANAGED"
              : isRename &&
                  !approveRename &&
                  effectivePolicy !== "auto-all-verified"
                ? "PENDING_RENAME_APPROVAL"
                : item.status === "OFFLINE_SKIPPED"
                  ? "OFFLINE_SKIPPED"
                  : effectivePolicy === "manual"
                    ? "CHECK_ONLY"
                    : "DRY_RUN_READY";
          results.push({
            ok: dryStatus !== "PENDING_RENAME_APPROVAL",
            dryRun: true,
            id: item.id,
            kind: item.kind,
            status: dryStatus,
            policyTier: effectivePolicy,
            targetDir,
            approveRename,
            message: `Dry-run (${dryStatus}) for ${item.id} under policy ${effectivePolicy}.`,
          });
          continue;
        }

        if (item.status === "OFFLINE_SKIPPED" && !options.fetchArtifactImpl) {
          results.push({
            ok: true,
            id: item.id,
            kind: item.kind,
            status: "OFFLINE_SKIPPED",
            policyTier: effectivePolicy,
            targetDir,
            message: item.message ?? "Skipped update in offline mode.",
          });
          continue;
        }

        const isRename =
          item.status === "RENAMED_UPSTREAM" ||
          item.status === "PENDING_RENAME_APPROVAL";
        if (
          isRename &&
          !approveRename &&
          effectivePolicy !== "auto-all-verified"
        ) {
          hasFailure = true;
          results.push({
            ok: false,
            id: item.id,
            kind: item.kind,
            status: "PENDING_RENAME_APPROVAL",
            policyTier: effectivePolicy,
            targetDir,
            oldRepo: item.oldRepo ?? item.upstreamRepo,
            newRepo: item.newRepo,
            message: `Upstream rename for "${item.id}" requires --approve-rename or auto-all-verified policy.`,
          });
          continue;
        }

        const normalizedStatus: UpstreamCheckItem["status"] =
          item.status === "RENAMED_UPSTREAM" ||
          item.status === "PENDING_RENAME_APPROVAL"
            ? "RENAMED_UPSTREAM"
            : item.status === "OFFLINE_SKIPPED"
              ? "UPDATE_AVAILABLE"
              : item.status;

        const normalizedItem: UpstreamCheckItem = {
          ...item,
          status: normalizedStatus,
          ...(isRename && approveRename ? { ownerIdMatch: true } : {}),
        };

        const staged: StagedUpdateResult = await applyStagedUpdate({
          item: normalizedItem,
          targetDir,
          targetKind: item.kind,
          lockfilePath: effectiveLockfilePath,
          rollbackRoot,
          policyTier:
            isRename && approveRename ? "auto-all-verified" : effectivePolicy,
          apply: true,
          fetchArtifactImpl: options.fetchArtifactImpl,
          env,
        });
        if (!staged.ok && staged.status !== "EXTERNALLY_MANAGED") {
          hasFailure = true;
        }
        results.push(staged as unknown as Record<string, unknown>);
      }

      const summaryPayload = {
        schemaVersion: 1,
        ok: !hasFailure,
        dryRun,
        offline,
        policyTier: effectivePolicy,
        lockfilePath: effectiveLockfilePath,
        results,
      };

      if (booleans.has("--json")) {
        write(stdout, `${JSON.stringify(summaryPayload, null, 2)}\n`);
      } else {
        for (const r of results) {
          write(
            stdout,
            `${String(r.id)} [${String(r.status)}]: ${String(r.message ?? "")}\n`,
          );
        }
      }
      return hasFailure ? 1 : 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      write(stderr, `cairn supply-chain update: ${msg}\n`);
      return 2;
    }
  }

  if (sub === "rollback") {
    const res = parseFlags(
      rest,
      new Set(["--id", "--target-dir", "--lockfile", "--rollback-root"]),
      new Set(),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn supply-chain rollback: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SUPPLY_CHAIN_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn supply-chain rollback: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }
    const id = single.get("--id");
    if (!id) {
      write(stderr, "cairn supply-chain rollback: --id <id> is required\n");
      return 2;
    }

    const effectiveLockfilePath = single.get("--lockfile")
      ? resolve(cwd, single.get("--lockfile")!)
      : defaultLockfilePath(env);
    const rollbackRoot = single.get("--rollback-root")
      ? resolve(cwd, single.get("--rollback-root")!)
      : defaultRollbackRoot(env);

    try {
      const lockfile = await loadLockfile(effectiveLockfilePath, env);
      const entry = lockfile.entries[id];
      const targetDir = single.get("--target-dir")
        ? resolve(cwd, single.get("--target-dir")!)
        : defaultOverlayTargetDir(entry?.kind ?? "plugin", id, env);

      const result: RollbackResult = await rollback(id, {
        targetDir,
        lockfilePath: effectiveLockfilePath,
        rollbackRoot,
        env,
      });

      if (booleans.has("--json")) {
        write(stdout, `${JSON.stringify(result, null, 2)}\n`);
      } else {
        write(stdout, `${result.message}\n`);
      }
      return result.ok ? 0 : 1;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      write(stderr, `cairn supply-chain rollback: ${msg}\n`);
      return 2;
    }
  }

  if (sub === "doctor") {
    const res = parseFlags(
      rest,
      new Set(["--backends", "--lockfile", "--rollback-root"]),
      new Set(["--plugins-dir", "--skills-dir", "--root"]),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn supply-chain doctor: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { multi, single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SUPPLY_CHAIN_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn supply-chain doctor: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }

    const pluginsDirs = splitMulti(multi.get("--plugins-dir"));
    const skillsDirs = [
      ...splitMulti(multi.get("--skills-dir")),
      ...splitMulti(multi.get("--root")),
    ];
    const lockfilePath = single.get("--lockfile")
      ? resolve(cwd, single.get("--lockfile")!)
      : defaultLockfilePath(env);
    const rollbackRoot = single.get("--rollback-root")
      ? resolve(cwd, single.get("--rollback-root")!)
      : defaultRollbackRoot(env);

    const discovery = await resolveDiscoveryInputs({
      pluginsDirs: pluginsDirs.length > 0 ? pluginsDirs : undefined,
      skillsDirs: skillsDirs.length > 0 ? skillsDirs : undefined,
      backendsPath: single.get("--backends"),
      cwd,
      env,
    });

    const doctorReport = await runSupplyChainDoctor({
      backendsPath: discovery.backendsPath,
      lockfilePath,
      skillRoots: discovery.skillRoots,
      pluginDirs: discovery.pluginDirs,
      rollbackRoot,
      env,
    });

    const probed = probeRegistryBackends({
      backendsPath: discovery.backendsPath,
      cwd,
      env,
    });

    const unified = {
      ...doctorReport,
      backendsRegistryPath: probed.registryPath ?? null,
      backends: probed.backends,
    };

    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(unified, null, 2)}\n`);
    } else {
      write(
        stdout,
        `Supply-chain doctor: ok=${unified.ok} verdict=${unified.verdict} lockfile=${unified.lockfilePath} (exists=${unified.lockfileExists}, valid=${unified.lockfileValid})\n`,
      );
      for (const [id, b] of Object.entries(unified.backends)) {
        write(
          stdout,
          `  backend ${id}: available=${String(b.available)}${b.aliasOf ? ` aliasOf=${String(b.aliasOf)}` : ""}${b.path ? ` path=${String(b.path)}` : ""}\n`,
        );
      }
      for (const issue of unified.issues) {
        write(stdout, `  [ISSUE] ${issue}\n`);
      }
    }

    return doctorReport.verdict === "BLOCK" ||
      doctorReport.verdict === "QUARANTINE"
      ? 2
      : 0;
  }

  if (sub === "lock") {
    const res = parseFlags(
      rest,
      new Set(["--backends", "--lockfile"]),
      new Set(["--plugins-dir", "--skills-dir", "--root"]),
      new Set(["--verify", "--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn supply-chain lock: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { multi, single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SUPPLY_CHAIN_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn supply-chain lock: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }

    const pluginsDirs = splitMulti(multi.get("--plugins-dir"));
    const skillsDirs = [
      ...splitMulti(multi.get("--skills-dir")),
      ...splitMulti(multi.get("--root")),
    ];
    const effectiveLockfilePath = single.get("--lockfile")
      ? resolve(cwd, single.get("--lockfile")!)
      : defaultLockfilePath(env);

    try {
      const discovery = await resolveDiscoveryInputs({
        pluginsDirs: pluginsDirs.length > 0 ? pluginsDirs : undefined,
        skillsDirs: skillsDirs.length > 0 ? skillsDirs : undefined,
        backendsPath: single.get("--backends"),
        cwd,
        env,
      });

      if (booleans.has("--verify")) {
        const lockfile = await loadLockfile(effectiveLockfilePath, env);
        const auditReport = await auditSupplyChain({
          pluginDirs: discovery.pluginDirs,
          skillRoots: discovery.skillRoots,
          backendsRegistry: discovery.backendsRegistry,
          lockfile,
          env,
        });
        const targetRoots: Record<string, string> = {};
        for (const t of auditReport.targets) {
          if (t.targetPath) targetRoots[t.targetId] = t.targetPath;
        }
        const verifyRes = await verifyLockfile(lockfile, targetRoots);
        const payload = {
          schemaVersion: 1,
          verifiedOnly: true,
          lockfilePath: effectiveLockfilePath,
          ...verifyRes,
        };
        if (booleans.has("--json")) {
          write(stdout, `${JSON.stringify(payload, null, 2)}\n`);
        } else {
          write(
            stdout,
            `Lockfile verification: ok=${verifyRes.ok} checked=${verifyRes.checked} verified=${verifyRes.verified.length} mismatches=${verifyRes.mismatches.length}\n`,
          );
        }
        return verifyRes.ok ? 0 : 2;
      }

      const report = await auditSupplyChain({
        pluginDirs: discovery.pluginDirs,
        skillRoots: discovery.skillRoots,
        backendsRegistry: discovery.backendsRegistry,
        env,
      });

      if (report.verdict === "BLOCK" || report.verdict === "QUARANTINE") {
        const payload = {
          schemaVersion: 1,
          ok: false,
          verdict: report.verdict,
          lockfilePath: effectiveLockfilePath,
          findings: report.findings,
          message: `Refusing to write lockfile because audit verdict is ${report.verdict}.`,
        };
        if (booleans.has("--json")) {
          write(stdout, `${JSON.stringify(payload, null, 2)}\n`);
        } else {
          write(stderr, `cairn supply-chain lock: ${payload.message}\n`);
        }
        return 2;
      }

      const { lockfile, updatedEntries } = await writeLockfileFromAudit(
        effectiveLockfilePath,
        report,
        discovery.backendsRegistry,
        report.auditedAt,
      );

      const payload = {
        schemaVersion: 1,
        ok: true,
        verdict: report.verdict,
        lockfilePath: effectiveLockfilePath,
        updatedEntries,
        totalEntries: Object.keys(lockfile.entries).length,
        lockfile,
      };
      if (booleans.has("--json")) {
        write(stdout, `${JSON.stringify(payload, null, 2)}\n`);
      } else {
        write(
          stdout,
          `Locked ${updatedEntries.length} verified artifacts in ${effectiveLockfilePath}\n`,
        );
      }
      return 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      write(stderr, `cairn supply-chain lock: ${msg}\n`);
      return 2;
    }
  }

  write(
    stderr,
    `cairn supply-chain: unknown subcommand "${sub}"\n${SUPPLY_CHAIN_USAGE}`,
  );
  return 2;
}
