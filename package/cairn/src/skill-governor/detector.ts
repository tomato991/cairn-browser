import { readFile } from "node:fs/promises";

import { auditSkillDirectory } from "../supply-chain/auditor.js";
import type {
  SecurityFinding,
  SupplyChainVerdict,
} from "../supply-chain/types.js";
import { checkRequiredBackends } from "./backends.js";
import { parseSkillDocument } from "./frontmatter.js";
import { resolvePrecedence } from "./taxonomy.js";
import type {
  AuditFinding,
  AuditReport,
  PrecedenceOutcome,
  SkillRecord,
  SkillsPolicy,
} from "./types.js";

const TARGET_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "any",
  "all",
  "use",
  "using",
  "with",
  "for",
  "of",
  "to",
  "in",
  "on",
  "or",
  "and",
  "before",
  "after",
  "when",
  "during",
  "by",
  "from",
  "is",
  "are",
  "be",
  "that",
  "this",
  "only",
  "human",
  "intervention",
  "error",
  "errors",
  "warning",
  "warnings",
  "time",
  "mode",
  "it",
  "its",
  "exist",
  "exists",
  "work",
  "works",
  "need",
  "needs",
  "have",
  "has",
  "had",
  "make",
  "makes",
  "get",
  "gets",
  "set",
  "sets",
  "run",
  "runs",
  "longer",
  "more",
  "less",
  "still",
  "already",
  "line",
  "lines",
  "true",
  "false",
  "off",
]);

interface DirectiveStatement {
  polarity: "forbid" | "require";
  excerpt: string;
  tokens: string[];
}

function stripMarkdownFences(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const match = /^(```+|~~~+)/.exec(trimmed);
    if (match) {
      const marker = match[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (!fence) kept.push(line);
  }
  return kept.join("\n");
}

function normalizeTargetTokens(phrase: string): string[] {
  const cleaned = phrase
    .toLowerCase()
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[^a-z0-9_-]+/g, " ")
    .trim();
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of cleaned.split(/\s+/)) {
    const tok = raw.replace(/^[-_]+|[-_]+$/g, "");
    if (!tok || tok.length < 2 || TARGET_STOP_WORDS.has(tok)) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }
  return tokens;
}

export function extractDirectives(body: string): DirectiveStatement[] {
  const plain = stripMarkdownFences(body);
  const statements: DirectiveStatement[] = [];
  const lines = plain.split("\n");

  const forbidRegex =
    /\b(?:never|forbid|forbidden|prohibit|prohibited|do\s+not|don't|must\s+not|cannot|zero)\s+([^.,;:!\n—]+)/gi;
  const requireRegex =
    /\b(?:always\s+(?:use|include|pass|bind|set|call|run|keep|preserve|verify|check|require|defer|omit|enable|disable|prefer)|require|required|must\s+use|must\s+include|mandatory|enforce)\s+([^.,;:!\n—]+)/gi;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    for (const [regex, polarity] of [
      [forbidRegex, "forbid"],
      [requireRegex, "require"],
    ] as const) {
      regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = regex.exec(trimmed)) !== null) {
        // Trim trailing conditional/prepositional clauses so target focuses on the governed noun phrase.
        const headClause = m[1]
          .split(/\b(?:when|if|unless|because|since|while|where|so)\b/i)[0]
          .trim();
        const tokens = normalizeTargetTokens(headClause);
        if (tokens.length === 0) continue;
        statements.push({
          polarity,
          excerpt: m[0].trim().slice(0, 140),
          tokens,
        });
      }
    }
  }
  return statements;
}

function domainTokens(domain: string): string[] {
  return domain
    .toLowerCase()
    .split(/[-_/\s]+/)
    .map((t) => t.trim())
    .filter((t) => t && t !== "general");
}

function domainsOverlap(a: SkillRecord, b: SkillRecord): boolean {
  const ta = domainTokens(a.meta.domain);
  const tb = new Set(domainTokens(b.meta.domain));
  if (ta.some((tok) => tb.has(tok))) return true;
  if (a.meta.triggers.length > 0 && b.meta.triggers.length > 0) {
    const trigB = new Set(b.meta.triggers);
    if (a.meta.triggers.some((t) => trigB.has(t))) return true;
  }
  return false;
}

function hasScopeRelation(a: SkillRecord, b: SkillRecord): boolean {
  return (
    a.meta.defersTo.includes(b.name) ||
    b.meta.defersTo.includes(a.name) ||
    a.meta.supersedes.includes(b.name) ||
    b.meta.supersedes.includes(a.name)
  );
}

function jaccard(
  a: Iterable<string>,
  b: Iterable<string>,
): {
  score: number;
  shared: string[];
} {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 || setB.size === 0) return { score: 0, shared: [] };
  const shared: string[] = [];
  for (const item of setA) {
    if (setB.has(item)) shared.push(item);
  }
  const unionSize = setA.size + setB.size - shared.length;
  return {
    score: unionSize === 0 ? 0 : shared.length / unionSize,
    shared: shared.sort(),
  };
}

function directiveTargetMatches(
  tokensA: string[],
  tokensB: string[],
): string[] {
  const { score, shared } = jaccard(tokensA, tokensB);
  if (shared.length === 0) return [];
  const minLen = Math.min(tokensA.length, tokensB.length);
  if (score >= 0.5 || shared.length >= minLen) {
    return shared;
  }
  return [];
}

export interface AuditOptions {
  scannedRoots?: string[];
  overlapThreshold?: number;
  backendsPath?: string;
  env?: NodeJS.ProcessEnv;
}

export async function resolveRecordSecurity(rec: SkillRecord): Promise<{
  verdict: SupplyChainVerdict;
  findings: SecurityFinding[];
  blocked: boolean;
}> {
  if (rec.securityVerdict) {
    const blocked = Boolean(
      rec.securityBlocked ||
      rec.securityVerdict === "BLOCK" ||
      rec.securityVerdict === "QUARANTINE",
    );
    return {
      verdict: rec.securityVerdict,
      findings: rec.securityFindings ?? [],
      blocked,
    };
  }
  try {
    const res = await auditSkillDirectory(rec.dirPath, rec.name);
    const blocked = res.verdict === "BLOCK" || res.verdict === "QUARANTINE";
    rec.securityVerdict = res.verdict;
    rec.securityFindings = res.findings;
    rec.securityBlocked = blocked;
    return { verdict: res.verdict, findings: res.findings, blocked };
  } catch (error: unknown) {
    const findings: SecurityFinding[] = [
      {
        code: "SECURITY_AUDIT_ERROR",
        verdict: "BLOCK",
        targetKind: "skill",
        targetId: rec.name,
        filePath: rec.dirPath,
        message: error instanceof Error ? error.message : String(error),
      },
    ];
    rec.securityVerdict = "BLOCK";
    rec.securityFindings = findings;
    rec.securityBlocked = true;
    return { verdict: "BLOCK", findings, blocked: true };
  }
}

export async function auditSkills(
  records: SkillRecord[],
  policy: SkillsPolicy,
  options: AuditOptions = {},
): Promise<{ report: AuditReport; precedence: PrecedenceOutcome }> {
  const threshold = options.overlapThreshold ?? 0.55;
  const precedence = resolvePrecedence(records, policy);
  const findings: AuditFinding[] = [];

  // 1. Schema, broken reference, supply-chain security, and backend requirement checks.
  for (const rec of records) {
    const sec = await resolveRecordSecurity(rec);
    if (sec.verdict === "BLOCK" || sec.verdict === "QUARANTINE") {
      findings.push({
        code:
          sec.verdict === "QUARANTINE"
            ? "SUPPLY_CHAIN_QUARANTINED"
            : "SUPPLY_CHAIN_BLOCKED",
        severity: "error",
        skills: [rec.name],
        message: `Skill "${rec.name}" blocked by supply-chain security gate (${sec.verdict}): ${sec.findings.map((f) => f.code).join(", ") || sec.verdict}`,
        evidence: {
          skillFilePath: rec.skillFilePath,
          verdict: sec.verdict,
          findings: sec.findings,
        },
        recommendation:
          "Remediate or remove the flagged security issue before enabling or injecting this skill.",
      });
    }

    const reqBackends = rec.requiresBackends ?? rec.meta.requiresBackends ?? [];
    if (reqBackends.length > 0) {
      const statuses = checkRequiredBackends(reqBackends, {
        backendsPath: options.backendsPath,
        env: options.env,
      });
      for (const st of statuses) {
        if (!st.available) {
          findings.push({
            code: "MISSING_REQUIRED_BACKEND",
            severity: "warn",
            skills: [rec.name],
            message: `Skill "${rec.name}" requires backend "${st.requested}" (resolved "${st.resolvedBackend}"), which is currently unavailable.`,
            evidence: {
              requested: st.requested,
              resolvedBackend: st.resolvedBackend,
              reason: st.reason ?? "binary not found",
            },
            recommendation: `Install or configure "${st.resolvedBackend}" (or set its binary env var) to use this skill's external backend capabilities.`,
          });
        }
      }
    }

    if (rec.parseErrors.length > 0) {
      findings.push({
        code: "SCHEMA_INVALID",
        severity: "error",
        skills: [rec.name],
        message: `Skill "${rec.name}" has invalid SKILL.md frontmatter: ${rec.parseErrors.join("; ")}`,
        evidence: {
          skillFilePath: rec.skillFilePath,
          parseErrors: rec.parseErrors,
        },
        recommendation:
          "Fix the YAML frontmatter so name and description are valid.",
      });
    }
    if (rec.brokenReferences.length > 0) {
      findings.push({
        code: "BROKEN_REFERENCE",
        severity: "warn",
        skills: [rec.name],
        message: `Skill "${rec.name}" references missing files: ${rec.brokenReferences.join(", ")}`,
        evidence: {
          skillFilePath: rec.skillFilePath,
          brokenReferences: rec.brokenReferences,
        },
        recommendation:
          "Restore the missing references/*.md file or update the link in SKILL.md.",
      });
    }
  }

  // 2. Same-name duplicates: SYNCED_MIRROR vs DIVERGENT_DUPLICATE.
  for (const dup of precedence.duplicateGroups) {
    const locations = dup.records.map((r) => ({
      origin: r.origin,
      dirPath: r.dirPath,
      sha256: r.sha256,
    }));
    if (dup.syncedMirror) {
      findings.push({
        code: "SYNCED_MIRROR",
        severity: "info",
        skills: [dup.name],
        message: `Skill "${dup.name}" has ${dup.records.length} byte-identical copies across scanned roots.`,
        evidence: {
          sha256: dup.records[0].sha256,
          locations,
        },
        recommendation:
          "No action needed; mirrors are synchronized with identical SHA-256.",
      });
    } else {
      findings.push({
        code: "DIVERGENT_DUPLICATE",
        severity: "warn",
        skills: [dup.name],
        message: `Skill "${dup.name}" has ${dup.records.length} divergent copies with different content hashes.`,
        evidence: { locations },
        recommendation:
          "Run plugin sync or pin the intended version/SHA-256 in skills-policy.json.",
      });
    }
  }

  // 3. Policy integrity: PIN_DRIFT and ORPHAN_POLICY_ENTRY.
  for (const drift of precedence.pinDrifts) {
    findings.push({
      code: "PIN_DRIFT",
      severity: "error",
      skills: [drift.name],
      message: `Pinned skill "${drift.name}" does not match any discovered candidate.`,
      evidence: {
        pin: drift.pin,
        candidateCount: drift.candidateCount,
      },
      recommendation:
        "Update or unpin the entry via `cairn skills pin` / `cairn skills unpin`.",
    });
  }

  const discoveredNames = new Set(records.map((r) => r.name));
  for (const [disabledName, disabledEntry] of Object.entries(policy.disabled)) {
    if (!discoveredNames.has(disabledName)) {
      findings.push({
        code: "ORPHAN_POLICY_ENTRY",
        severity: "warn",
        skills: [disabledName],
        message: `Disabled policy entry "${disabledName}" matches no discovered skill.`,
        evidence: { entry: disabledEntry },
        recommendation:
          "Re-enable or clean up stale policy entry via `cairn skills enable`.",
      });
    }
  }

  // 4. Pairwise checks across active skills.
  const activeSorted = [...precedence.active].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  const directiveCache = new Map<string, DirectiveStatement[]>();
  for (const rec of activeSorted) {
    try {
      const raw = await readFile(rec.skillFilePath, "utf8");
      const parsed = parseSkillDocument(raw);
      directiveCache.set(rec.id, extractDirectives(parsed.body));
    } catch {
      directiveCache.set(rec.id, []);
    }
  }

  for (let i = 0; i < activeSorted.length; i++) {
    const a = activeSorted[i];
    for (let j = i + 1; j < activeSorted.length; j++) {
      const b = activeSorted[j];
      const pair = [a.name, b.name];

      if (
        a.meta.conflictsWith.includes(b.name) ||
        b.meta.conflictsWith.includes(a.name)
      ) {
        findings.push({
          code: "DECLARED_CONFLICT",
          severity: "error",
          skills: pair,
          message: `Active skills "${a.name}" and "${b.name}" declare an explicit conflict.`,
          evidence: {
            aConflictsWith: a.meta.conflictsWith,
            bConflictsWith: b.meta.conflictsWith,
          },
          recommendation:
            "Disable one skill or resolve the conflict via precedence/supersedes.",
        });
      }

      if (
        a.meta.exclusiveGroup &&
        b.meta.exclusiveGroup &&
        a.meta.exclusiveGroup === b.meta.exclusiveGroup &&
        !hasScopeRelation(a, b)
      ) {
        findings.push({
          code: "EXCLUSIVE_GROUP_COLLISION",
          severity: "error",
          skills: pair,
          message: `Active skills "${a.name}" and "${b.name}" collide in exclusive_group "${a.meta.exclusiveGroup}".`,
          evidence: {
            exclusiveGroup: a.meta.exclusiveGroup,
          },
          recommendation:
            "Add supersedes/defers_to or disable one skill in the exclusive group.",
        });
      }

      const composes =
        a.meta.composesWith.includes(b.name) ||
        b.meta.composesWith.includes(a.name);

      if (
        !composes &&
        !hasScopeRelation(a, b) &&
        a.meta.triggers.length > 0 &&
        b.meta.triggers.length > 0
      ) {
        const trigOverlap = jaccard(a.meta.triggers, b.meta.triggers);
        if (trigOverlap.score >= threshold) {
          findings.push({
            code: "TRIGGER_OVERLAP",
            severity: "warn",
            skills: pair,
            message: `Skills "${a.name}" and "${b.name}" have trigger overlap Jaccard ${trigOverlap.score.toFixed(2)} >= ${threshold.toFixed(2)}.`,
            evidence: {
              jaccard: Number(trigOverlap.score.toFixed(4)),
              threshold,
              sharedTriggers: trigOverlap.shared,
            },
            recommendation:
              "Narrow skill triggers or declare composes_with / defers_to.",
          });
        }
      }

      if (!hasScopeRelation(a, b) && domainsOverlap(a, b)) {
        const dirsA = directiveCache.get(a.id) ?? [];
        const dirsB = directiveCache.get(b.id) ?? [];
        let emitted = false;
        for (const da of dirsA) {
          if (emitted) break;
          for (const db of dirsB) {
            if (da.polarity === db.polarity) continue;
            const sharedTokens = directiveTargetMatches(da.tokens, db.tokens);
            if (sharedTokens.length > 0) {
              findings.push({
                code: "DIRECTIVE_CONTRADICTION",
                severity: "error",
                skills: pair,
                message: `Skills "${a.name}" and "${b.name}" contain opposing directives on [${sharedTokens.join(", ")}] in overlapping domain "${a.meta.domain}" / "${b.meta.domain}".`,
                evidence: {
                  sharedTargetTokens: sharedTokens,
                  [a.name]: { polarity: da.polarity, excerpt: da.excerpt },
                  [b.name]: { polarity: db.polarity, excerpt: db.excerpt },
                },
                recommendation:
                  "Declare defers_to on the narrower skill or align the directives.",
              });
              emitted = true;
              break;
            }
          }
        }
      }
    }
  }

  let errors = 0;
  let warnings = 0;
  let infos = 0;
  const byCode: Record<string, number> = {};
  for (const finding of findings) {
    byCode[finding.code] = (byCode[finding.code] ?? 0) + 1;
    if (finding.severity === "error") errors++;
    else if (finding.severity === "warn") warnings++;
    else infos++;
  }

  const report: AuditReport = {
    schemaVersion: 1,
    ok: errors === 0,
    scannedRoots: options.scannedRoots ?? [],
    totalDiscovered: records.length,
    activeSkills: precedence.active.length,
    disabledSkills: precedence.disabled.length,
    summary: { errors, warnings, infos, byCode },
    findings,
  };

  return { report, precedence };
}
