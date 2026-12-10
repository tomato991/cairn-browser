import { isMcpReadOnly } from "../mcp/tools.js";
import { compileSkillBundle } from "./compiler.js";
import { auditSkills } from "./detector.js";
import { VALID_SKILL_LAYERS } from "./frontmatter.js";
import {
  disableSkill,
  enableSkill,
  loadPolicy,
  pinSkill,
  unpinSkill,
} from "./policy.js";
import { scanSkills } from "./scanner.js";
import { resolvePrecedence } from "./taxonomy.js";
import type { DisclosureTier, SkillLayer } from "./types.js";

export interface SkillsMcpResult {
  text: string;
  isError?: boolean;
}

function okJson(payload: unknown): SkillsMcpResult {
  return { text: JSON.stringify(payload, null, 2) };
}

function errResult(code: string, message: string): SkillsMcpResult {
  return { text: `[${code}] ${message}`, isError: true };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => String(item).trim()).filter(Boolean);
}

export async function handleSkillsMcp(
  toolName: "skills_inspect" | "skills_policy",
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SkillsMcpResult> {
  const action = String(args.action ?? "");
  const policyPath =
    typeof args.policyPath === "string" ? args.policyPath : undefined;

  if (toolName === "skills_inspect") {
    const roots = asStringArray(args.roots);
    const { scannedRoots, records } = await scanSkills({ roots, env });
    const { policy } = await loadPolicy(policyPath, env);

    if (action === "list") {
      const layer =
        typeof args.layer === "string" &&
        VALID_SKILL_LAYERS.has(args.layer as SkillLayer)
          ? (args.layer as SkillLayer)
          : undefined;
      if (args.layer !== undefined && !layer) {
        return errResult(
          "EGO_INVALID_ARGUMENT",
          `unknown layer: ${String(args.layer)}`,
        );
      }
      const includeInactive = args.includeInactive === true;
      const precedence = resolvePrecedence(records, policy);
      const activeIds = new Set(precedence.active.map((r) => r.id));
      const disabledNames = new Set(
        precedence.disabled.map((d) => d.record.name),
      );
      const skills = (includeInactive ? records : precedence.active)
        .filter((r) => !layer || r.meta.layer === layer)
        .map((r) => ({
          id: r.id,
          name: r.name,
          version: r.meta.version,
          layer: r.meta.layer,
          layerInferred: r.meta.layerInferred,
          domain: r.meta.domain,
          origin: r.origin,
          status: activeIds.has(r.id)
            ? "active"
            : disabledNames.has(r.name)
              ? "disabled"
              : "superseded",
          sha256: r.sha256,
          estTokens: r.estTokens,
          dirPath: r.dirPath,
          securityVerdict: r.securityVerdict ?? "PASS",
          securityBlocked: Boolean(r.securityBlocked),
          securityFindingsCount: r.securityFindings?.length ?? 0,
          ...(r.requiresBackends
            ? { requiresBackends: r.requiresBackends }
            : {}),
        }));
      return okJson({
        schemaVersion: 1,
        scannedRoots,
        totalDiscovered: records.length,
        activeSkills: precedence.active.length,
        skills,
      });
    }

    const overlapThreshold =
      typeof args.overlapThreshold === "number" &&
      Number.isFinite(args.overlapThreshold)
        ? args.overlapThreshold
        : undefined;
    const backendsPath =
      typeof args.backendsPath === "string" ? args.backendsPath : undefined;

    if (action === "audit") {
      const { report } = await auditSkills(records, policy, {
        scannedRoots,
        overlapThreshold,
        backendsPath,
        env,
      });
      return okJson(report);
    }

    if (action === "resolve") {
      const maxTokens =
        typeof args.maxTokens === "number" && Number.isFinite(args.maxTokens)
          ? args.maxTokens
          : undefined;
      const maxTier =
        typeof args.maxTier === "string"
          ? (args.maxTier as DisclosureTier)
          : undefined;
      const bundle = await compileSkillBundle(
        records,
        policy,
        {
          query: typeof args.query === "string" ? args.query : undefined,
          domains: asStringArray(args.domains),
          skills: asStringArray(args.skills),
          includeSkills: asStringArray(args.includeSkills),
          maxTokens,
          maxTier,
          backendsPath,
          env,
        },
        { overlapThreshold, backendsPath, env },
      );
      return okJson(bundle);
    }

    return errResult(
      "EGO_INVALID_ARGUMENT",
      `unknown skills_inspect action: ${action}`,
    );
  }

  if (isMcpReadOnly(env)) {
    return errResult(
      "EGO_POLICY_DENIED",
      "skills_policy is unavailable when readonly mode is active (CAIRN_MCP_READONLY=1 / EGO_MCP_READONLY=1)",
    );
  }

  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    return errResult(
      "EGO_INVALID_ARGUMENT",
      "skills_policy requires a non-empty skill name",
    );
  }
  const reason = typeof args.reason === "string" ? args.reason : undefined;

  if (action === "pin") {
    const result = await pinSkill({
      name,
      version: typeof args.version === "string" ? args.version : undefined,
      sha256: typeof args.sha256 === "string" ? args.sha256 : undefined,
      source: typeof args.source === "string" ? args.source : undefined,
      reason,
      policyPath,
      env,
    });
    return okJson(result);
  }
  if (action === "unpin") {
    return okJson(await unpinSkill({ name, policyPath, env }));
  }
  if (action === "disable") {
    return okJson(await disableSkill({ name, reason, policyPath, env }));
  }
  if (action === "enable") {
    return okJson(await enableSkill({ name, policyPath, env }));
  }

  return errResult(
    "EGO_INVALID_ARGUMENT",
    `unknown skills_policy action: ${action}`,
  );
}
