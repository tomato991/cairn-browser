import type {
  CausalPlaybookRecordV2,
  CausalPlaybookStoreV2Like,
  CausalPlaybookSummaryV2,
  DistilledApiPlaybook,
  RunDistilledOrHealOptions,
  RunDistilledOrHealOutcome,
  SchemaDriftViolation,
} from "./types.js";

export const CAUSAL_PLAYBOOK_SCHEMA_VERSION = "2.0" as const;

export function resolveCausalPlaybookDir(
  _env: Record<string, string | undefined> = process.env,
): string {
  throw new Error("CausalPlaybookStoreV2 not initialized (Stage 2.5 stub)");
}

export function assertZeroPlaintextPlaybook(
  _playbook: DistilledApiPlaybook,
): void {
  throw new Error("CausalPlaybookStoreV2 not initialized (Stage 2.5 stub)");
}

export function validateResponseAgainstSchema(
  _stepId: string,
  _expectedSchema: Record<string, unknown>,
  _actualValue: unknown,
): SchemaDriftViolation[] {
  return [];
}

export class CausalPlaybookStoreV2 implements CausalPlaybookStoreV2Like {
  readonly baseDir: string;

  constructor(
    opts: { baseDir?: string; env?: Record<string, string | undefined> } = {},
  ) {
    this.baseDir = opts.baseDir ?? "";
  }

  async list(_filter?: {
    origin?: string;
  }): Promise<CausalPlaybookSummaryV2[]> {
    return [];
  }

  async get(_id: string): Promise<CausalPlaybookRecordV2 | undefined> {
    return undefined;
  }

  async save(
    _playbook: DistilledApiPlaybook,
    _opts?: { id?: string; healed?: boolean },
  ): Promise<CausalPlaybookRecordV2> {
    throw new Error("CausalPlaybookStoreV2 not initialized (Stage 2.5 stub)");
  }

  async delete(_id: string): Promise<boolean> {
    return false;
  }
}

export function getDefaultCausalPlaybookStore(opts?: {
  baseDir?: string;
  env?: Record<string, string | undefined>;
}): CausalPlaybookStoreV2 {
  return new CausalPlaybookStoreV2(opts);
}

export async function runDistilledOrHeal(
  _options: RunDistilledOrHealOptions,
): Promise<RunDistilledOrHealOutcome> {
  throw new Error("runDistilledOrHeal not initialized (Stage 2.5 stub)");
}
