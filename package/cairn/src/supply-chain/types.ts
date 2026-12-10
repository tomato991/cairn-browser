export type SupplyChainVerdict = "PASS" | "WARN" | "QUARANTINE" | "BLOCK";

export type UpdatePolicyTier =
  "manual" | "audit-only" | "auto-patch-safe" | "auto-all-verified";

export type IsolationMode =
  "process-isolated-cli" | "builtin-mit" | "mcp-stdio";

export type ManagementScope = "user-managed" | "externally-managed";

export type TargetKind = "skill" | "plugin" | "backend";

export interface BackendEntry {
  id?: string;
  displayName?: string;
  upstreamRepo: string;
  ownerId?: string | number;
  previousRepos?: string[];
  aliases?: string[];
  envVar?: string;
  legacyEnvVars?: string[];
  license: string;
  isolationMode: IsolationMode;
  managementScope: ManagementScope;
  version?: string;
  resolvedPath?: string;
  aliasOf?: string;
  packageManagerHint?: string;
}

export interface BackendRegistry {
  schemaVersion: number;
  backends: Record<string, BackendEntry>;
}

export interface SecurityFinding {
  code: string;
  verdict: SupplyChainVerdict;
  targetKind: TargetKind;
  targetId: string;
  message: string;
  filePath?: string;
  line?: number;
  evidence?: Record<string, unknown>;
  recommendation?: string;
}

export interface AuditTargetReport {
  targetKind: TargetKind;
  targetId: string;
  targetPath?: string;
  verdict: SupplyChainVerdict;
  sha256?: string;
  license?: string;
  isolationMode?: IsolationMode;
  findings: SecurityFinding[];
}

export interface SupplyChainAuditSummary {
  totalTargets: number;
  passed: number;
  warned: number;
  quarantined: number;
  blocked: number;
  totalFindings: number;
  byCode: Record<string, number>;
}

export interface SupplyChainAuditReport {
  schemaVersion: 1;
  verdict: SupplyChainVerdict;
  summary: SupplyChainAuditSummary;
  targets: AuditTargetReport[];
  findings: SecurityFinding[];
  auditedAt: string;
}

export interface LockEntry {
  kind: TargetKind;
  id: string;
  upstreamRepo: string;
  ownerId?: string | number;
  previousRepos: string[];
  version: string;
  sha256: string;
  license: string;
  isolationMode: IsolationMode;
  managementScope?: ManagementScope;
  lastAuditedAt: string;
  verdict: SupplyChainVerdict;
  snapshotDir?: string;
}

export interface SupplyChainLockfile {
  schemaVersion: 1;
  policyTier: UpdatePolicyTier;
  updatedAt: string;
  entries: Record<string, LockEntry>;
}

export interface LockfileMismatch {
  id: string;
  expectedSha256: string;
  actualSha256?: string;
  reason:
    | "TARGET_MISSING"
    | "DIGEST_MISMATCH"
    | "INVALID_EXPECTED_DIGEST"
    | "SYMLINK_ESCAPE";
}

export interface LockfileVerifyResult {
  ok: boolean;
  checked: number;
  verified: string[];
  mismatches: LockfileMismatch[];
}

export type UpstreamCheckStatus =
  | "UP_TO_DATE"
  | "UPDATE_AVAILABLE"
  | "RENAMED_UPSTREAM"
  | "EXTERNALLY_MANAGED"
  | "ERROR";

export interface UpstreamCheckItem {
  id: string;
  kind: TargetKind;
  status: UpstreamCheckStatus;
  upstreamRepo: string;
  currentVersion?: string;
  latestVersion?: string;
  expectedSha256?: string;
  ownerId?: string | number;
  observedOwnerId?: string;
  ownerIdMatch?: boolean;
  oldRepo?: string;
  newRepo?: string;
  license?: string;
  isolationMode?: IsolationMode;
  managementScope?: ManagementScope;
  artifactUrl?: string;
  upgradeHint?: string;
  message?: string;
}

export type StagedUpdateStatus =
  | "APPLIED"
  | "CHECK_ONLY"
  | "AUDITED_ONLY"
  | "UP_TO_DATE"
  | "EXTERNALLY_MANAGED"
  | "PENDING_RENAME_APPROVAL"
  | "HELD_BY_POLICY"
  | "ABORTED_SYSTEM_PATH"
  | "ABORTED_SECURITY"
  | "ABORTED_DIGEST_MISMATCH"
  | "ABORTED_ERROR";

export interface StagedUpdateResult {
  ok: boolean;
  id: string;
  kind: TargetKind;
  status: StagedUpdateStatus;
  policyTier: UpdatePolicyTier;
  previousVersion?: string;
  nextVersion?: string;
  targetDir: string;
  snapshotDir?: string;
  auditReport?: AuditTargetReport;
  actualSha256?: string;
  expectedSha256?: string;
  lockfilePath?: string;
  message: string;
}

export interface RollbackResult {
  ok: boolean;
  id: string;
  targetDir: string;
  restoredVersion?: string;
  snapshotDir?: string;
  lockfilePath?: string;
  message: string;
}

export interface DoctorReport {
  schemaVersion: 1;
  ok: boolean;
  verdict: SupplyChainVerdict;
  lockfilePath: string;
  lockfileExists: boolean;
  lockfileValid: boolean;
  lockfileError?: string;
  rollbackRoot: string;
  cleanedStagingDirs: string[];
  lockVerification?: LockfileVerifyResult;
  auditReport?: SupplyChainAuditReport;
  issues: string[];
  checkedAt: string;
}

export class SupplyChainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SupplyChainError";
    this.code = code;
  }
}
