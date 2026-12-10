import { stderr as processStderr, stdout as processStdout } from "node:process";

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

type WritableLike = {
  write(chunk: string): unknown;
};

export interface SkillsCliOptions {
  argv?: string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

const VALID_TIERS = new Set<DisclosureTier>([
  "T0_index",
  "T1_contract",
  "T2_full",
]);

export const SKILLS_USAGE = `Usage:
  cairn skills list [--root <dir>]... [--policy <path>] [--layer <L0_runtime|L1_platform|L2_orchestration|L3_domain|L4_project>] [--include-inactive] [--json]
  cairn skills audit [--root <dir>]... [--policy <path>] [--backends <path>] [--overlap-threshold <0.1..1.0>] [--fail-on-warn] [--json]
  cairn skills resolve [--root <dir>]... [--policy <path>] [--backends <path>] [--query <text>] [--domain <d>]... [--skill <name>]... [--max-tokens <n>] [--max-tier <T0_index|T1_contract|T2_full>] [--json]
  cairn skills pin <name> [--version <v>] [--sha256 <hash>] [--source <originOrPath>] [--reason <text>] [--policy <path>] [--json]
  cairn skills unpin <name> [--policy <path>] [--json]
  cairn skills disable <name> [--reason <text>] [--policy <path>] [--json]
  cairn skills enable <name> [--policy <path>] [--json]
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

export async function runSkillsCli(
  options: SkillsCliOptions = {},
): Promise<number> {
  const argv = options.argv ?? [];
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    write(stdout, SKILLS_USAGE);
    return 0;
  }

  const rest = argv.slice(1);

  if (sub === "list") {
    const res = parseFlags(
      rest,
      new Set(["--policy", "--policy-path", "--layer"]),
      new Set(["--root"]),
      new Set(["--include-inactive", "--json", "--help"]),
    );
    if (!res.ok) {
      write(stderr, `cairn skills list: ${(res as { error: string }).error}\n`);
      return 2;
    }
    const { multi, single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn skills list: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }
    const layer = single.get("--layer") as SkillLayer | undefined;
    if (layer && !VALID_SKILL_LAYERS.has(layer)) {
      write(stderr, `cairn skills list: invalid layer "${layer}"\n`);
      return 2;
    }

    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const roots = multi.get("--root");
    const { scannedRoots, records } = await scanSkills({ roots, cwd, env });
    const { policy } = await loadPolicy(policyPath, env);
    const precedence = resolvePrecedence(records, policy);
    const includeInactive = booleans.has("--include-inactive");

    const activeIds = new Set(precedence.active.map((r) => r.id));
    const disabledNames = new Set(
      precedence.disabled.map((d) => d.record.name),
    );
    const items = (includeInactive ? records : precedence.active)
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
        ...(r.requiresBackends ? { requiresBackends: r.requiresBackends } : {}),
      }));

    if (booleans.has("--json")) {
      write(
        stdout,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            scannedRoots,
            totalDiscovered: records.length,
            activeSkills: precedence.active.length,
            skills: items,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      for (const item of items) {
        const secLabel = item.securityBlocked
          ? `, security=${item.securityVerdict}`
          : "";
        write(
          stdout,
          `${item.name} [${item.layer}] v${item.version} (${item.origin}, ${item.status}${secLabel}, ~${item.estTokens} tok)\n`,
        );
      }
      if (items.length === 0) {
        write(stdout, "No matching skills found.\n");
      }
    }
    return 0;
  }

  if (sub === "audit") {
    const res = parseFlags(
      rest,
      new Set([
        "--policy",
        "--policy-path",
        "--backends",
        "--backends-path",
        "--overlap-threshold",
      ]),
      new Set(["--root"]),
      new Set(["--fail-on-warn", "--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn skills audit: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { multi, single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn skills audit: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }
    let overlapThreshold: number | undefined;
    const rawThresh = single.get("--overlap-threshold");
    if (rawThresh !== undefined) {
      const parsedThresh = Number(rawThresh);
      if (
        !Number.isFinite(parsedThresh) ||
        parsedThresh < 0.1 ||
        parsedThresh > 1
      ) {
        write(
          stderr,
          `cairn skills audit: --overlap-threshold must be between 0.1 and 1.0\n`,
        );
        return 2;
      }
      overlapThreshold = parsedThresh;
    }

    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const backendsPath =
      single.get("--backends") ?? single.get("--backends-path");
    const roots = multi.get("--root");
    const { scannedRoots, records } = await scanSkills({ roots, cwd, env });
    const { policy } = await loadPolicy(policyPath, env);
    const { report } = await auditSkills(records, policy, {
      scannedRoots,
      overlapThreshold,
      backendsPath,
      env,
    });

    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(report, null, 2)}\n`);
    } else {
      write(
        stdout,
        `Audit: ok=${report.ok} discovered=${report.totalDiscovered} active=${report.activeSkills} disabled=${report.disabledSkills} errors=${report.summary.errors} warnings=${report.summary.warnings} infos=${report.summary.infos}\n`,
      );
      for (const f of report.findings) {
        write(
          stdout,
          `  [${f.severity.toUpperCase()}] ${f.code} (${f.skills.join(", ")}): ${f.message}\n`,
        );
      }
    }

    const failOnWarn = booleans.has("--fail-on-warn");
    if (!report.ok || (failOnWarn && report.summary.warnings > 0)) {
      return 1;
    }
    return 0;
  }

  if (sub === "resolve") {
    const res = parseFlags(
      rest,
      new Set([
        "--policy",
        "--policy-path",
        "--backends",
        "--backends-path",
        "--query",
        "--max-tokens",
        "--max-tier",
        "--overlap-threshold",
      ]),
      new Set(["--root", "--domain", "--skill"]),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn skills resolve: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { multi, single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      write(
        stderr,
        `cairn skills resolve: unexpected argument: ${positionals[0]}\n`,
      );
      return 2;
    }

    let maxTokens: number | undefined;
    const rawMaxTokens = single.get("--max-tokens");
    if (rawMaxTokens !== undefined) {
      const parsedTokens = Number.parseInt(rawMaxTokens, 10);
      if (!Number.isFinite(parsedTokens) || parsedTokens < 1) {
        write(stderr, `cairn skills resolve: --max-tokens must be >= 1\n`);
        return 2;
      }
      maxTokens = parsedTokens;
    }

    const maxTier = single.get("--max-tier") as DisclosureTier | undefined;
    if (maxTier && !VALID_TIERS.has(maxTier)) {
      write(
        stderr,
        `cairn skills resolve: --max-tier must be T0_index, T1_contract, or T2_full\n`,
      );
      return 2;
    }

    let overlapThreshold: number | undefined;
    const rawThresh = single.get("--overlap-threshold");
    if (rawThresh !== undefined) {
      const parsedThresh = Number(rawThresh);
      if (
        !Number.isFinite(parsedThresh) ||
        parsedThresh < 0.1 ||
        parsedThresh > 1
      ) {
        write(
          stderr,
          `cairn skills resolve: --overlap-threshold must be between 0.1 and 1.0\n`,
        );
        return 2;
      }
      overlapThreshold = parsedThresh;
    }

    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const backendsPath =
      single.get("--backends") ?? single.get("--backends-path");
    const roots = multi.get("--root");
    const { records } = await scanSkills({ roots, cwd, env });
    const { policy } = await loadPolicy(policyPath, env);
    const bundle = await compileSkillBundle(
      records,
      policy,
      {
        query: single.get("--query"),
        domains: splitMulti(multi.get("--domain")),
        skills: splitMulti(multi.get("--skill")),
        maxTokens,
        maxTier,
        backendsPath,
        env,
      },
      { overlapThreshold, backendsPath, env },
    );

    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(bundle, null, 2)}\n`);
    } else {
      write(
        stdout,
        `Resolved ${bundle.selected.length} skills (${bundle.budget.usedTokens}/${bundle.budget.maxTokens} tokens, sha=${bundle.bundleSha256.slice(0, 12)})\n`,
      );
      for (const blocked of bundle.blockedBySecurity) {
        write(
          stderr,
          `[SECURITY GATE] Blocked "${blocked.name}" (${blocked.reason}): ${blocked.findingsSummary.join("; ")}\n`,
        );
      }
      for (const warn of bundle.missingBackends) {
        write(
          stderr,
          `[BACKEND WARNING] Skill "${warn.skill}" requires "${warn.requested}" -> "${warn.resolvedBackend}" (unavailable)\n`,
        );
      }
      for (const item of bundle.selected) {
        write(
          stdout,
          `\n[${item.tier}] ${item.name} (${item.estTokens} tok)\n${item.content}\n`,
        );
      }
    }
    return 0;
  }

  if (sub === "pin") {
    const res = parseFlags(
      rest,
      new Set([
        "--version",
        "--sha256",
        "--source",
        "--reason",
        "--policy",
        "--policy-path",
      ]),
      new Set(),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(stderr, `cairn skills pin: ${(res as { error: string }).error}\n`);
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length !== 1) {
      write(stderr, "cairn skills pin: requires exactly one <name> argument\n");
      return 2;
    }
    const name = positionals[0];
    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const result = await pinSkill({
      name,
      version: single.get("--version"),
      sha256: single.get("--sha256"),
      source: single.get("--source"),
      reason: single.get("--reason"),
      policyPath,
      env,
    });
    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(result, null, 2)}\n`);
    } else {
      write(stdout, `Pinned skill "${result.name}" in ${result.policyPath}\n`);
    }
    return 0;
  }

  if (sub === "unpin") {
    const res = parseFlags(
      rest,
      new Set(["--policy", "--policy-path"]),
      new Set(),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn skills unpin: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length !== 1) {
      write(
        stderr,
        "cairn skills unpin: requires exactly one <name> argument\n",
      );
      return 2;
    }
    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const result = await unpinSkill({
      name: positionals[0],
      policyPath,
      env,
    });
    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(result, null, 2)}\n`);
    } else {
      write(
        stdout,
        result.changed
          ? `Unpinned skill "${result.name}" in ${result.policyPath}\n`
          : `Skill "${result.name}" was not pinned in ${result.policyPath}\n`,
      );
    }
    return 0;
  }

  if (sub === "disable") {
    const res = parseFlags(
      rest,
      new Set(["--reason", "--policy", "--policy-path"]),
      new Set(),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn skills disable: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length !== 1) {
      write(
        stderr,
        "cairn skills disable: requires exactly one <name> argument\n",
      );
      return 2;
    }
    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const result = await disableSkill({
      name: positionals[0],
      reason: single.get("--reason"),
      policyPath,
      env,
    });
    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(result, null, 2)}\n`);
    } else {
      write(
        stdout,
        `Disabled skill "${result.name}" in ${result.policyPath}\n`,
      );
    }
    return 0;
  }

  if (sub === "enable") {
    const res = parseFlags(
      rest,
      new Set(["--policy", "--policy-path"]),
      new Set(),
      new Set(["--json", "--help"]),
    );
    if (!res.ok) {
      write(
        stderr,
        `cairn skills enable: ${(res as { error: string }).error}\n`,
      );
      return 2;
    }
    const { single, booleans, positionals } = res.parsed;
    if (booleans.has("--help")) {
      write(stdout, SKILLS_USAGE);
      return 0;
    }
    if (positionals.length !== 1) {
      write(
        stderr,
        "cairn skills enable: requires exactly one <name> argument\n",
      );
      return 2;
    }
    const policyPath = single.get("--policy") ?? single.get("--policy-path");
    const result = await enableSkill({
      name: positionals[0],
      policyPath,
      env,
    });
    if (booleans.has("--json")) {
      write(stdout, `${JSON.stringify(result, null, 2)}\n`);
    } else {
      write(
        stdout,
        result.changed
          ? `Enabled skill "${result.name}" in ${result.policyPath}\n`
          : `Skill "${result.name}" was not disabled in ${result.policyPath}\n`,
      );
    }
    return 0;
  }

  write(stderr, `cairn skills: unknown subcommand "${sub}"\n${SKILLS_USAGE}`);
  return 2;
}
