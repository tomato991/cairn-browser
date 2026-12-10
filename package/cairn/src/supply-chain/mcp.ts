import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { isMcpReadOnly } from "../mcp/tools.js";
import { probeRegistryBackends } from "../skill-governor/backends.js";
import { auditSupplyChain } from "./auditor.js";
import {
  defaultOverlayTargetDir,
  resolveDiscoveryInputs,
  runCheckUpdatesQuery,
} from "./cli.js";
import {
  defaultLockfilePath,
  defaultRollbackRoot,
  loadLockfile,
} from "./lockfile.js";
import type {
  StagedUpdateResult,
  UpdatePolicyTier,
  UpstreamCheckItem,
} from "./types.js";
import {
  applyStagedUpdate,
  rollback,
  runSupplyChainDoctor,
  type FetchArtifactImpl,
  type FetchLike,
} from "./updater.js";

export interface SupplyChainMcpResult {
  text: string;
  isError?: boolean;
}

export type SupplyChainMcpToolName =
  | "supply_chain_audit"
  | "supply_chain_check_updates"
  | "supply_chain_apply_update"
  | "supply_chain_doctor";

export interface SupplyChainMcpHooks {
  fetchImpl?: FetchLike;
  fetchArtifactImpl?: FetchArtifactImpl;
}

const VALID_POLICY_TIERS = new Set<UpdatePolicyTier>([
  "manual",
  "audit-only",
  "auto-patch-safe",
  "auto-all-verified",
]);

function okJson(payload: unknown): SupplyChainMcpResult {
  return { text: JSON.stringify(payload, null, 2) };
}

function errResult(code: string, message: string): SupplyChainMcpResult {
  return { text: `[${code}] ${message}`, isError: true };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => String(item).trim()).filter(Boolean);
}

export async function handleSupplyChainMcp(
  toolName: SupplyChainMcpToolName,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  hooks: SupplyChainMcpHooks = {},
): Promise<SupplyChainMcpResult> {
  const cwd = process.cwd();
  const readonly = isMcpReadOnly(env);

  if (toolName === "supply_chain_audit") {
    const pluginsDirs = asStringArray(args.pluginsDirs);
    const skillsDirs = asStringArray(args.skillsDirs);
    const backendsPath =
      typeof args.backendsPath === "string" ? args.backendsPath : undefined;
    const lockfilePathArg =
      typeof args.lockfilePath === "string" ? args.lockfilePath : undefined;
    const effectiveLockfilePath = lockfilePathArg?.trim()
      ? resolve(cwd, lockfilePathArg.trim())
      : defaultLockfilePath(env);

    try {
      const discovery = await resolveDiscoveryInputs({
        pluginsDirs: pluginsDirs?.length ? pluginsDirs : undefined,
        skillsDirs: skillsDirs?.length ? skillsDirs : undefined,
        backendsPath,
        cwd,
        env,
      });
      // Read-only audit: NEVER writes or mutates cairn-supply-chain.lock.json.
      const report = await auditSupplyChain({
        pluginDirs: discovery.pluginDirs,
        skillRoots: discovery.skillRoots,
        backendsRegistry: discovery.backendsRegistry,
        lockfilePath: existsSync(effectiveLockfilePath)
          ? effectiveLockfilePath
          : undefined,
        env,
      });
      return okJson({
        ...report,
        readonly,
        lockfilePath: effectiveLockfilePath,
      });
    } catch (error: unknown) {
      return errResult(
        "EGO_MCP_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (toolName === "supply_chain_check_updates") {
    const lockfilePath =
      typeof args.lockfilePath === "string" ? args.lockfilePath : undefined;
    const backendsPath =
      typeof args.backendsPath === "string" ? args.backendsPath : undefined;
    const offline = args.offline === true;

    try {
      const result = await runCheckUpdatesQuery({
        lockfilePath,
        backendsPath,
        offline,
        cwd,
        env,
        fetchImpl: hooks.fetchImpl,
      });
      return okJson(result);
    } catch (error: unknown) {
      return errResult(
        "EGO_MCP_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (toolName === "supply_chain_doctor") {
    const pluginsDirs = asStringArray(args.pluginsDirs);
    const skillsDirs = asStringArray(args.skillsDirs);
    const backendsPath =
      typeof args.backendsPath === "string" ? args.backendsPath : undefined;
    const lockfilePath =
      typeof args.lockfilePath === "string" && args.lockfilePath.trim()
        ? resolve(cwd, args.lockfilePath.trim())
        : defaultLockfilePath(env);
    const rollbackRoot =
      typeof args.rollbackRoot === "string" && args.rollbackRoot.trim()
        ? resolve(cwd, args.rollbackRoot.trim())
        : defaultRollbackRoot(env);

    try {
      const discovery = await resolveDiscoveryInputs({
        pluginsDirs: pluginsDirs?.length ? pluginsDirs : undefined,
        skillsDirs: skillsDirs?.length ? skillsDirs : undefined,
        backendsPath,
        cwd,
        env,
      });
      // Doctor reads lockfile and runs static audit without mutating lockfile.
      const report = await runSupplyChainDoctor({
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
      return okJson({
        ...report,
        readonly,
        backendsRegistryPath: probed.registryPath ?? null,
        backends: probed.backends,
      });
    } catch (error: unknown) {
      return errResult(
        "EGO_MCP_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // Mutating tool: supply_chain_apply_update
  if (readonly) {
    return errResult(
      "EGO_POLICY_DENIED",
      "supply_chain_apply_update is unavailable when readonly mode is active (CAIRN_MCP_READONLY=1 / EGO_MCP_READONLY=1)",
    );
  }

  const action = String(args.action ?? "");
  if (action !== "update" && action !== "rollback") {
    return errResult(
      "EGO_INVALID_ARGUMENT",
      `unknown supply_chain_apply_update action: ${action}`,
    );
  }

  const lockfilePath =
    typeof args.lockfilePath === "string" && args.lockfilePath.trim()
      ? resolve(cwd, args.lockfilePath.trim())
      : defaultLockfilePath(env);
  const rollbackRoot =
    typeof args.rollbackRoot === "string" && args.rollbackRoot.trim()
      ? resolve(cwd, args.rollbackRoot.trim())
      : defaultRollbackRoot(env);

  if (action === "rollback") {
    if (typeof args.id !== "string" || !args.id.trim()) {
      return errResult(
        "EGO_INVALID_ARGUMENT",
        "supply_chain_apply_update action=rollback requires a non-empty id",
      );
    }
    const id = args.id.trim();
    try {
      const lockfile = await loadLockfile(lockfilePath, env);
      const entry = lockfile.entries[id];
      const targetDir =
        typeof args.targetDir === "string" && args.targetDir.trim()
          ? resolve(cwd, args.targetDir.trim())
          : defaultOverlayTargetDir(entry?.kind ?? "plugin", id, env);
      const result = await rollback(id, {
        targetDir,
        lockfilePath,
        rollbackRoot,
        env,
      });
      return okJson(result);
    } catch (error: unknown) {
      return errResult(
        "EGO_MCP_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // action === "update"
  if (
    args.id !== undefined &&
    (typeof args.id !== "string" || !args.id.trim())
  ) {
    return errResult(
      "EGO_INVALID_ARGUMENT",
      "supply_chain_apply_update action=update requires a non-empty string id when id is provided",
    );
  }
  const id = typeof args.id === "string" ? args.id.trim() : undefined;
  const updateAll = args.all === true;
  if (!id && !updateAll) {
    return errResult(
      "EGO_INVALID_ARGUMENT",
      "supply_chain_apply_update action=update requires id or all=true",
    );
  }

  const rawPolicy =
    typeof args.policy === "string"
      ? (args.policy as UpdatePolicyTier)
      : undefined;
  if (rawPolicy && !VALID_POLICY_TIERS.has(rawPolicy)) {
    return errResult(
      "EGO_INVALID_ARGUMENT",
      `invalid policy tier: ${String(args.policy)}`,
    );
  }

  const approveRename = args.approveRename === true;
  const dryRun = args.dryRun === true;
  const offline = args.offline === true;
  const backendsPath =
    typeof args.backendsPath === "string" ? args.backendsPath : undefined;

  try {
    const check = await runCheckUpdatesQuery({
      lockfilePath,
      backendsPath,
      offline,
      cwd,
      env,
      fetchImpl: hooks.fetchImpl,
    });
    const effectivePolicy: UpdatePolicyTier = rawPolicy ?? check.policyTier;
    const selectedItems = id
      ? check.items.filter((item) => item.id === id)
      : check.items;

    if (selectedItems.length === 0) {
      return errResult(
        "EGO_INVALID_ARGUMENT",
        `no matching supply-chain target found for id "${id}"`,
      );
    }

    const results: Array<Record<string, unknown>> = [];
    for (const item of selectedItems) {
      const targetDir =
        typeof args.targetDir === "string" && args.targetDir.trim()
          ? resolve(cwd, args.targetDir.trim())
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

      if (item.status === "OFFLINE_SKIPPED" && !hooks.fetchArtifactImpl) {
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
        results.push({
          ok: false,
          id: item.id,
          kind: item.kind,
          status: "PENDING_RENAME_APPROVAL",
          policyTier: effectivePolicy,
          targetDir,
          oldRepo: item.oldRepo ?? item.upstreamRepo,
          newRepo: item.newRepo,
          message: `Upstream rename for "${item.id}" requires approveRename=true or auto-all-verified policy.`,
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
        lockfilePath,
        rollbackRoot,
        policyTier:
          isRename && approveRename ? "auto-all-verified" : effectivePolicy,
        apply: true,
        fetchArtifactImpl: hooks.fetchArtifactImpl,
        env,
      });
      results.push(staged as unknown as Record<string, unknown>);
    }

    return okJson({
      schemaVersion: 1,
      dryRun,
      policyTier: effectivePolicy,
      lockfilePath,
      results,
    });
  } catch (error: unknown) {
    return errResult(
      "EGO_MCP_FAILED",
      error instanceof Error ? error.message : String(error),
    );
  }
}
