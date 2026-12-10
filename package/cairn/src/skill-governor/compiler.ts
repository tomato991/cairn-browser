import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { checkRequiredBackends } from "./backends.js";
import { auditSkills, resolveRecordSecurity } from "./detector.js";
import { estimateTokens, parseSkillDocument } from "./frontmatter.js";
import { compareRecordsByPrecedence, LAYER_RANK } from "./taxonomy.js";
import type {
  AuditFinding,
  BlockedBySecurityItem,
  DisclosureTier,
  DroppedSkillItem,
  MissingBackendWarning,
  OmittedSkillItem,
  ResolveBundle,
  ResolveRequest,
  ResolvedSkillItem,
  SkillRecord,
  SkillsPolicy,
} from "./types.js";

const TIER_ORDER: Record<DisclosureTier, number> = {
  T0_index: 0,
  T1_contract: 1,
  T2_full: 2,
};

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function firstSentence(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "(no description)";
  const match = /^(.+?[.!?])(?:\s|$)/.exec(cleaned);
  return match ? match[1] : cleaned.slice(0, 160);
}

function domainMatches(
  skillDomain: string,
  requestedDomains: string[],
): boolean {
  if (requestedDomains.length === 0) return true;
  const skillTokens = new Set(
    skillDomain
      .toLowerCase()
      .split(/[-_/\s]+/)
      .filter(Boolean),
  );
  for (const raw of requestedDomains) {
    const req = raw.trim().toLowerCase();
    if (!req) continue;
    if (skillDomain.toLowerCase() === req) return true;
    const reqTokens = req.split(/[-_/\s]+/).filter(Boolean);
    if (reqTokens.some((tok) => skillTokens.has(tok))) return true;
  }
  return false;
}

function scoreCandidate(
  record: SkillRecord,
  request: ResolveRequest,
  queryTokens: string[],
  explicitSkills: Set<string>,
  requestedDomains: string[],
): { matched: boolean; score: number } {
  if (explicitSkills.size > 0) {
    if (!explicitSkills.has(record.name)) {
      return { matched: false, score: 0 };
    }
    return {
      matched: true,
      score: 1000 + LAYER_RANK[record.meta.layer] + record.meta.priority,
    };
  }

  if (
    requestedDomains.length > 0 &&
    !domainMatches(record.meta.domain, requestedDomains)
  ) {
    return { matched: false, score: 0 };
  }

  if (queryTokens.length === 0) {
    return {
      matched: true,
      score: LAYER_RANK[record.meta.layer] + record.meta.priority,
    };
  }

  const nameLower = record.name.toLowerCase();
  const descLower = record.description.toLowerCase();
  const domainLower = record.meta.domain.toLowerCase();
  const headingsLower = record.headings.join(" ").toLowerCase();
  const triggersJoined = record.meta.triggers.join(" ").toLowerCase();

  let hits = 0;
  let score = 0;
  for (const tok of queryTokens) {
    let tokMatched = false;
    if (nameLower.includes(tok)) {
      score += 40;
      tokMatched = true;
    }
    if (triggersJoined.includes(tok)) {
      score += 35;
      tokMatched = true;
    }
    if (domainLower.includes(tok)) {
      score += 25;
      tokMatched = true;
    }
    if (headingsLower.includes(tok)) {
      score += 15;
      tokMatched = true;
    }
    if (descLower.includes(tok)) {
      score += 10;
      tokMatched = true;
    }
    if (tokMatched) hits++;
  }

  if (hits === 0) {
    return { matched: false, score: 0 };
  }
  return {
    matched: true,
    score: score + LAYER_RANK[record.meta.layer] / 100,
  };
}

function buildT0Content(record: SkillRecord): string {
  return `- ${record.name} [${record.meta.layer}] v${record.meta.version} (${record.meta.domain}): ${firstSentence(record.description)}`;
}

function buildT1Content(record: SkillRecord): string {
  const lines: string[] = [
    `## ${record.name}`,
    `- layer: ${record.meta.layer} | version: ${record.meta.version} | domain: ${record.meta.domain} | origin: ${record.origin}`,
  ];
  if (record.meta.triggers.length > 0) {
    lines.push(`- triggers: ${record.meta.triggers.join(", ")}`);
  }
  if (record.meta.defersTo.length > 0) {
    lines.push(`- defers_to: ${record.meta.defersTo.join(", ")}`);
  }
  if (record.meta.composesWith.length > 0) {
    lines.push(`- composes_with: ${record.meta.composesWith.join(", ")}`);
  }
  lines.push("", record.description || "(no description)");
  if (record.headings.length > 0) {
    lines.push("", "### Outline", ...record.headings.map((h) => `- ${h}`));
  }
  if (record.references.length > 0) {
    lines.push(
      "",
      "### References",
      ...record.references.map((r) => `- ${r.relPath}`),
    );
  }
  return lines.join("\n");
}

export interface CompileResolveOptions {
  overlapThreshold?: number;
  backendsPath?: string;
  env?: NodeJS.ProcessEnv;
}

export async function compileSkillBundle(
  records: SkillRecord[],
  policy: SkillsPolicy,
  request: ResolveRequest = {},
  options: CompileResolveOptions = {},
): Promise<ResolveBundle> {
  const maxTokens =
    typeof request.maxTokens === "number" && Number.isFinite(request.maxTokens)
      ? Math.max(0, Math.floor(request.maxTokens))
      : 4000;
  const maxTier: DisclosureTier =
    request.maxTier && request.maxTier in TIER_ORDER
      ? request.maxTier
      : "T2_full";
  const backendsPath = options.backendsPath ?? request.backendsPath;
  const env = options.env ?? request.env ?? process.env;

  const { report, precedence } = await auditSkills(records, policy, {
    overlapThreshold: options.overlapThreshold,
    backendsPath,
    env,
  });

  const omitted: OmittedSkillItem[] = [];
  const blockedBySecurity: BlockedBySecurityItem[] = [];
  const dropped: DroppedSkillItem[] = [];
  const missingBackends: MissingBackendWarning[] = [];

  for (const item of precedence.disabled) {
    omitted.push({
      name: item.record.name,
      layer: item.record.meta.layer,
      reason: "disabled",
    });
  }
  for (const item of precedence.superseded) {
    omitted.push({
      name: item.record.name,
      layer: item.record.meta.layer,
      reason: "superseded",
    });
  }

  // Pre-injection security gate: evaluate security BEFORE computing hardConflicts so a poisoned
  // skill can NEVER evict a clean skill via conflicts_with / exclusive_group ordering.
  const activeOrdered = [...precedence.active].sort(compareRecordsByPrecedence);
  const securityCleanActive: SkillRecord[] = [];
  for (const rec of activeOrdered) {
    const sec = await resolveRecordSecurity(rec);
    if (sec.blocked) {
      const reason = `security-gate:${sec.verdict}`;
      const findingsSummary = sec.findings.map(
        (f) => `${f.code}: ${f.message}`,
      );
      omitted.push({
        name: rec.name,
        layer: rec.meta.layer,
        reason:
          sec.verdict === "QUARANTINE"
            ? "supply_chain_quarantined"
            : "supply_chain_blocked",
        detail: reason,
        findingsSummary,
      });
      blockedBySecurity.push({
        name: rec.name,
        layer: rec.meta.layer,
        verdict: sec.verdict,
        reason,
        findingsSummary,
        findings: sec.findings,
      });
      dropped.push({
        name: rec.name,
        layer: rec.meta.layer,
        reason,
        findingsSummary,
      });
      continue;
    }
    securityCleanActive.push(rec);
  }

  // Exclude lower-precedence member of hard conflict pairs ONLY among security-clean skills.
  const cleanNames = new Set(securityCleanActive.map((rec) => rec.name));
  const rankIndex = new Map<string, number>();
  securityCleanActive.forEach((rec, idx) => rankIndex.set(rec.name, idx));

  const conflictExcluded = new Set<string>();
  const hardConflicts = report.findings.filter(
    (f) =>
      (f.code === "DECLARED_CONFLICT" ||
        f.code === "EXCLUSIVE_GROUP_COLLISION") &&
      f.skills.length >= 2 &&
      f.skills.every((skillName) => cleanNames.has(skillName)),
  );
  for (const finding of hardConflicts) {
    const [s1, s2] = finding.skills;
    if (conflictExcluded.has(s1) || conflictExcluded.has(s2)) continue;
    const r1 = rankIndex.get(s1) ?? Number.MAX_SAFE_INTEGER;
    const r2 = rankIndex.get(s2) ?? Number.MAX_SAFE_INTEGER;
    const loser = r1 <= r2 ? s2 : s1;
    conflictExcluded.add(loser);
  }

  const remainingActive: SkillRecord[] = [];
  for (const rec of securityCleanActive) {
    if (conflictExcluded.has(rec.name)) {
      omitted.push({
        name: rec.name,
        layer: rec.meta.layer,
        reason: "conflict_excluded",
      });
    } else {
      remainingActive.push(rec);
    }
  }

  const explicitSkills = new Set(
    [...(request.skills ?? []), ...(request.includeSkills ?? [])]
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const requestedDomains = (request.domains ?? [])
    .map((d) => d.trim())
    .filter(Boolean);
  const queryTokens = tokenizeQuery(request.query ?? "");

  const matchedCandidates: Array<{ record: SkillRecord; score: number }> = [];
  for (const rec of remainingActive) {
    const scored = scoreCandidate(
      rec,
      request,
      queryTokens,
      explicitSkills,
      requestedDomains,
    );
    if (!scored.matched) {
      omitted.push({
        name: rec.name,
        layer: rec.meta.layer,
        reason: "unmatched",
      });
    } else {
      matchedCandidates.push({ record: rec, score: scored.score });
    }
  }

  matchedCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareRecordsByPrecedence(a.record, b.record);
  });

  // Pass 1: Allocate T0_index breadth-first in priority order under hard maxTokens ceiling.
  let usedTokens = 0;
  let budgetInsufficient = false;

  interface MutableSlot {
    record: SkillRecord;
    score: number;
    tier: DisclosureTier;
    content: string;
    estTokens: number;
    includedReferences: string[];
  }
  const slots: MutableSlot[] = [];

  for (const cand of matchedCandidates) {
    const t0Content = buildT0Content(cand.record);
    const t0Tokens = estimateTokens(t0Content);
    if (usedTokens + t0Tokens <= maxTokens) {
      usedTokens += t0Tokens;
      slots.push({
        record: cand.record,
        score: cand.score,
        tier: "T0_index",
        content: t0Content,
        estTokens: t0Tokens,
        includedReferences: [],
      });
    } else {
      budgetInsufficient = true;
      omitted.push({
        name: cand.record.name,
        layer: cand.record.meta.layer,
        reason: "token_budget_exceeded",
      });
    }
  }

  // Pass 2: Progressively upgrade selected slots T0_index -> T1_contract -> T2_full within remaining budget.
  if (TIER_ORDER[maxTier] >= TIER_ORDER.T1_contract) {
    for (const slot of slots) {
      const t1Content = buildT1Content(slot.record);
      const t1Tokens = estimateTokens(t1Content);
      const delta = t1Tokens - slot.estTokens;
      if (delta <= 0 || usedTokens + delta <= maxTokens) {
        usedTokens += delta;
        slot.tier = "T1_contract";
        slot.content = t1Content;
        slot.estTokens = t1Tokens;
      } else {
        budgetInsufficient = true;
      }
    }
  }

  if (TIER_ORDER[maxTier] >= TIER_ORDER.T2_full) {
    for (const slot of slots) {
      let fullSkillContent: string;
      try {
        const raw = await readFile(slot.record.skillFilePath, "utf8");
        const parsed = parseSkillDocument(raw);
        fullSkillContent = parsed.body.trim()
          ? `# ${slot.record.name}\n\n${parsed.body.trim()}`
          : raw.trim();
      } catch {
        continue;
      }

      const t2BaseTokens = estimateTokens(fullSkillContent);
      const delta = t2BaseTokens - slot.estTokens;
      if (delta <= 0 || usedTokens + delta <= maxTokens) {
        usedTokens += delta;
        slot.tier = "T2_full";
        slot.content = fullSkillContent;
        slot.estTokens = t2BaseTokens;
      } else {
        budgetInsufficient = true;
        continue;
      }

      // Append references/*.md while budget permits.
      for (const ref of slot.record.references) {
        try {
          const refRaw = await readFile(
            join(slot.record.dirPath, ref.relPath),
            "utf8",
          );
          const candidateContent = `${slot.content}\n\n### Reference: ${ref.relPath}\n\n${refRaw.trim()}`;
          const candidateTokens = estimateTokens(candidateContent);
          const refDelta = candidateTokens - slot.estTokens;
          if (refDelta <= 0 || usedTokens + refDelta <= maxTokens) {
            usedTokens += refDelta;
            slot.content = candidateContent;
            slot.estTokens = candidateTokens;
            slot.includedReferences.push(ref.relPath);
          } else {
            budgetInsufficient = true;
          }
        } catch {
          // Skip unreadable reference file.
        }
      }
    }
  }

  const selected: ResolvedSkillItem[] = slots.map((slot) => {
    const reqBackends =
      slot.record.requiresBackends ?? slot.record.meta.requiresBackends ?? [];
    const statuses =
      reqBackends.length > 0
        ? checkRequiredBackends(reqBackends, { backendsPath, env })
        : [];
    const resolvedBackends = statuses.map((s) => s.resolvedBackend);
    const missingForSkill = statuses
      .filter((s) => !s.available)
      .map((s) => s.resolvedBackend);
    for (const st of statuses) {
      if (!st.available) {
        missingBackends.push({
          skill: slot.record.name,
          requested: st.requested,
          resolvedBackend: st.resolvedBackend,
          available: false,
          ...(st.reason ? { reason: st.reason } : {}),
        });
      }
    }
    return {
      name: slot.record.name,
      layer: slot.record.meta.layer,
      version: slot.record.meta.version,
      sha256: slot.record.sha256,
      tier: slot.tier,
      score: Number(slot.score.toFixed(2)),
      estTokens: slot.estTokens,
      includedReferences: slot.includedReferences,
      content: slot.content,
      ...(slot.record.securityVerdict
        ? { securityVerdict: slot.record.securityVerdict }
        : {}),
      ...(reqBackends.length > 0
        ? { requiresBackends: reqBackends, resolvedBackends }
        : {}),
      ...(missingForSkill.length > 0
        ? { missingBackends: missingForSkill }
        : {}),
    };
  });

  const selectedNames = new Set(selected.map((s) => s.name));
  const activeConflicts: AuditFinding[] = report.findings.filter(
    (f) =>
      f.severity !== "info" &&
      f.skills.some((skillName) => selectedNames.has(skillName)),
  );

  // Sort omitted deterministically by name, then reason.
  omitted.sort((a, b) => {
    const nameDiff = a.name.localeCompare(b.name);
    return nameDiff !== 0 ? nameDiff : a.reason.localeCompare(b.reason);
  });

  const canonicalPayload = JSON.stringify({
    schemaVersion: 1,
    maxTokens,
    usedTokens,
    maxTier,
    selected: selected.map((s) => ({
      name: s.name,
      layer: s.layer,
      version: s.version,
      sha256: s.sha256,
      tier: s.tier,
      estTokens: s.estTokens,
      includedReferences: s.includedReferences,
    })),
    omitted,
    blockedBySecurity: blockedBySecurity.map((b) => ({
      name: b.name,
      layer: b.layer,
      verdict: b.verdict,
      reason: b.reason,
    })),
    missingBackends: missingBackends.map((m) => ({
      skill: m.skill,
      requested: m.requested,
      resolvedBackend: m.resolvedBackend,
      available: m.available,
    })),
    activeConflicts: activeConflicts.map((c) => ({
      code: c.code,
      severity: c.severity,
      skills: c.skills,
    })),
  });
  const bundleSha256 = createHash("sha256")
    .update(canonicalPayload)
    .digest("hex");

  return {
    schemaVersion: 1,
    budget: {
      maxTokens,
      usedTokens,
      remainingTokens: maxTokens - usedTokens,
      budgetInsufficient,
    },
    selected,
    omitted,
    blockedBySecurity,
    dropped,
    missingBackends,
    activeConflicts,
    bundleSha256,
  };
}
