export type SkillLayer =
  | "L0_runtime"
  | "L1_platform"
  | "L2_orchestration"
  | "L3_domain"
  | "L4_project";

export type SkillOrigin = "workspace" | "user" | "repo" | "plugin" | "bundled";

export type DisclosureTier = "T0_index" | "T1_contract" | "T2_full";

export interface SkillGovernanceMeta {
  version: string;
  layer: SkillLayer;
  layerInferred: boolean;
  domain: string;
  priority: number;
  triggers: string[];
  conflictsWith: string[];
  supersedes: string[];
  defersTo: string[];
  composesWith: string[];
  exclusiveGroup?: string;
  license?: string;
}

export interface SkillReferenceEntry {
  relPath: string;
  bytes: number;
  estTokens: number;
}

export interface SkillRecord {
  id: string;
  name: string;
  description: string;
  origin: SkillOrigin;
  rootPath: string;
  dirPath: string;
  skillFilePath: string;
  sha256: string;
  meta: SkillGovernanceMeta;
  references: SkillReferenceEntry[];
  headings: string[];
  bodyBytes: number;
  estTokens: number;
  parseErrors: string[];
  brokenReferences: string[];
}

export interface PolicyPinEntry {
  version?: string;
  sha256?: string;
  source?: string;
  reason?: string;
  pinnedAt: string;
}

export interface PolicyDisabledEntry {
  reason?: string;
  disabledAt: string;
}

export interface SkillsPolicy {
  schemaVersion: 1;
  updatedAt: string;
  pins: Record<string, PolicyPinEntry>;
  disabled: Record<string, PolicyDisabledEntry>;
}

export type AuditCode =
  | "SYNCED_MIRROR"
  | "DIVERGENT_DUPLICATE"
  | "DECLARED_CONFLICT"
  | "EXCLUSIVE_GROUP_COLLISION"
  | "TRIGGER_OVERLAP"
  | "DIRECTIVE_CONTRADICTION"
  | "PIN_DRIFT"
  | "ORPHAN_POLICY_ENTRY"
  | "SCHEMA_INVALID"
  | "BROKEN_REFERENCE";

export type AuditSeverity = "error" | "warn" | "info";

export interface AuditFinding {
  code: AuditCode;
  severity: AuditSeverity;
  skills: string[];
  message: string;
  evidence: Record<string, unknown>;
  recommendation: string;
}

export interface AuditReport {
  schemaVersion: 1;
  ok: boolean;
  scannedRoots: string[];
  totalDiscovered: number;
  activeSkills: number;
  disabledSkills: number;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    byCode: Record<string, number>;
  };
  findings: AuditFinding[];
}

export interface ResolveRequest {
  query?: string;
  domains?: string[];
  skills?: string[];
  maxTokens?: number;
  maxTier?: DisclosureTier;
}

export interface ResolvedSkillItem {
  name: string;
  layer: SkillLayer;
  version: string;
  sha256: string;
  tier: DisclosureTier;
  score: number;
  estTokens: number;
  includedReferences: string[];
  content: string;
}

export type OmittedReason =
  | "token_budget_exceeded"
  | "disabled"
  | "superseded"
  | "conflict_excluded"
  | "unmatched";

export interface OmittedSkillItem {
  name: string;
  layer: SkillLayer;
  reason: OmittedReason;
}

export interface ResolveBundle {
  schemaVersion: 1;
  budget: {
    maxTokens: number;
    usedTokens: number;
    remainingTokens: number;
    budgetInsufficient: boolean;
  };
  selected: ResolvedSkillItem[];
  omitted: OmittedSkillItem[];
  activeConflicts: AuditFinding[];
  bundleSha256: string;
}

export interface SkillRootSpec {
  path: string;
  origin: SkillOrigin;
}

export interface ScanSkillsOptions {
  roots?: Array<string | SkillRootSpec>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PrecedenceOutcome {
  active: SkillRecord[];
  superseded: Array<{
    record: SkillRecord;
    winner: SkillRecord;
    reason: "same_name" | "supersedes";
  }>;
  disabled: Array<{
    record: SkillRecord;
    reason?: string;
  }>;
  pinDrifts: Array<{
    name: string;
    pin: PolicyPinEntry;
    candidateCount: number;
  }>;
  duplicateGroups: Array<{
    name: string;
    records: SkillRecord[];
    syncedMirror: boolean;
  }>;
}
