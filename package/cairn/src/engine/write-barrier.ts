import { randomUUID } from "node:crypto";
import type {
  BlockedMutationRecord,
  ForkWriteBarrierReport,
  WriteBarrierMode,
  WriteBarrierPolicy,
} from "./types.js";

const REDACTED = "[REDACTED]";
const DEFAULT_MUTATING_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const DEFAULT_SYNTHETIC_STATUS = 202;
const DEFAULT_MAX_STORED_BODY_BYTES = 64 * 1024;
const DEFAULT_MAX_LEDGER_ENTRIES = 256;

const SENSITIVE_HEADER_RE =
  /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|.*(?:token|secret|password|credential|session|api[-_]?key|auth).*)$/i;

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:token|access_token|refresh_token|id_token|api_key|apikey|secret|password|passwd|auth|session|session_id|credential|jwt)$/i;

export interface HostWriteBarrierOptions {
  branchId?: string;
  parentPageId?: string;
  mode?: WriteBarrierMode;
  policy?: Partial<WriteBarrierPolicy>;
}

export interface WriteBarrierEvalRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface StoredBarrierMutation {
  record: BlockedMutationRecord;
  rawUrl: string;
  replayHeaders: Record<string, string>;
  replayBody?: string;
  bodyTruncated: boolean;
}

export type WriteBarrierDecision =
  | { action: "pass" }
  | { action: "record"; record: BlockedMutationRecord }
  | {
      action: "block";
      record: BlockedMutationRecord;
      syntheticStatus: number;
      syntheticHeaders: Record<string, string>;
      syntheticBodyJson: string;
    };

export function sanitizeBarrierHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  let hasKeys = false;
  for (const [k, v] of Object.entries(headers)) {
    hasKeys = true;
    const lower = k.toLowerCase();
    out[lower] = SENSITIVE_HEADER_RE.test(lower) ? REDACTED : String(v);
  }
  return hasKeys ? out : undefined;
}

export function sanitizeBarrierUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    for (const [k] of parsed.searchParams) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        parsed.searchParams.set(k, REDACTED);
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

function matchesAllowPattern(url: string, pattern: string | RegExp): boolean {
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(url);
  }
  if (pattern.includes("*")) {
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(url);
  }
  return url.includes(pattern);
}

function clampBoundedBody(
  body: string | undefined,
  maxBytes: number,
): { storedBody?: string; byteLength: number; truncated: boolean } {
  if (body === undefined) {
    return { storedBody: undefined, byteLength: 0, truncated: false };
  }
  const buf = Buffer.from(body, "utf8");
  const byteLength = buf.byteLength;
  if (maxBytes <= 0) {
    return { storedBody: undefined, byteLength, truncated: byteLength > 0 };
  }
  if (byteLength <= maxBytes) {
    return { storedBody: body, byteLength, truncated: false };
  }
  return {
    storedBody: buf.subarray(0, maxBytes).toString("utf8"),
    byteLength,
    truncated: true,
  };
}

/**
 * Host-side Write-Barrier enforcing speculative safety on forked Cairn pages.
 * Intercepts non-idempotent requests before they hit the network, records a
 * redacted ledger, and supports explicit commit replay or rollback discard.
 */
export class HostWriteBarrier {
  readonly branchId: string;
  readonly parentPageId?: string;
  readonly mode: WriteBarrierMode;
  readonly mutatingMethods: Set<string>;
  readonly allowUrlPatterns: readonly (string | RegExp)[];
  readonly syntheticStatus: number;
  readonly syntheticBody?: Record<string, unknown>;
  readonly maxStoredBodyBytes: number;
  readonly maxLedgerEntries: number;

  private active = true;
  private discarded = false;
  private seq = 0;
  private entries: StoredBarrierMutation[] = [];
  private head = 0;

  private append(entry: StoredBarrierMutation): void {
    if (this.entries.length >= this.maxLedgerEntries) {
      this.entries[this.head] = entry;
      this.head = (this.head + 1) % this.entries.length;
    } else {
      this.entries.push(entry);
    }
  }

  private *orderedEntries() {
    const n = this.entries.length;
    for (let i = 0; i < n; i++) yield this.entries[(this.head + i) % n];
  }

  constructor(options: HostWriteBarrierOptions = {}) {
    const policy = options.policy ?? {};
    this.branchId = options.branchId ?? `fork-${randomUUID().slice(0, 8)}`;
    this.parentPageId = options.parentPageId;
    this.mode = options.mode ?? policy.mode ?? "block";
    const methods = policy.mutatingMethods ?? DEFAULT_MUTATING_METHODS;
    this.mutatingMethods = new Set(methods.map((m) => m.toUpperCase()));
    this.allowUrlPatterns = policy.allowUrlPatterns
      ? [...policy.allowUrlPatterns]
      : [];
    this.syntheticStatus = policy.syntheticStatus ?? DEFAULT_SYNTHETIC_STATUS;
    this.syntheticBody = policy.syntheticBody
      ? { ...policy.syntheticBody }
      : undefined;
    this.maxStoredBodyBytes = Math.max(
      0,
      policy.maxStoredBodyBytes ?? DEFAULT_MAX_STORED_BODY_BYTES,
    );
    this.maxLedgerEntries = Math.max(
      1,
      policy.maxLedgerEntries ?? DEFAULT_MAX_LEDGER_ENTRIES,
    );
  }

  isActive(): boolean {
    return this.active;
  }

  isDiscarded(): boolean {
    return this.discarded;
  }

  evaluate(req: WriteBarrierEvalRequest): WriteBarrierDecision {
    if (this.discarded) {
      throw new Error(
        `Fork branch ${this.branchId} has been discarded; mutations are disallowed`,
      );
    }
    if (!this.active || this.mode === "allow") {
      return { action: "pass" };
    }

    const method = (req.method || "GET").toUpperCase();
    if (!this.mutatingMethods.has(method)) {
      return { action: "pass" };
    }

    for (const pattern of this.allowUrlPatterns) {
      if (matchesAllowPattern(req.url, pattern)) {
        return { action: "pass" };
      }
    }

    const { storedBody, byteLength, truncated } = clampBoundedBody(
      req.body,
      this.maxStoredBodyBytes,
    );
    const sanitizedHeaders = sanitizeBarrierHeaders(req.headers);
    const sanitizedUrl = sanitizeBarrierUrl(req.url);
    const id = `wb-${++this.seq}-${randomUUID().slice(0, 6)}`;

    const replayHeaders: Record<string, string> = {};
    if (req.headers) {
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        // Never persist stale Cookie/Host headers for replay; host CookieJar re-authorizes at commit.
        if (
          lower === "cookie" ||
          lower === "host" ||
          lower === "content-length"
        ) {
          continue;
        }
        replayHeaders[lower] = v;
      }
    }

    if (this.mode === "record") {
      const record: BlockedMutationRecord = {
        id,
        method,
        url: sanitizedUrl,
        timestampMs: Date.now(),
        reason: "write_barrier_recorded",
        bodyBytes: byteLength,
        ...(sanitizedHeaders ? { headers: sanitizedHeaders } : {}),
        status: "recorded",
        branchId: this.branchId,
      };
      this.append({
        record,
        rawUrl: req.url,
        replayHeaders,
        ...(storedBody !== undefined ? { replayBody: storedBody } : {}),
        bodyTruncated: truncated,
      });
      return { action: "record", record: { ...record } };
    }

    const record: BlockedMutationRecord = {
      id,
      method,
      url: sanitizedUrl,
      timestampMs: Date.now(),
      reason: "write_barrier_blocked",
      bodyBytes: byteLength,
      ...(sanitizedHeaders ? { headers: sanitizedHeaders } : {}),
      status: "blocked",
      syntheticStatus: this.syntheticStatus,
      branchId: this.branchId,
    };
    this.append({
      record,
      rawUrl: req.url,
      replayHeaders,
      ...(storedBody !== undefined ? { replayBody: storedBody } : {}),
      bodyTruncated: truncated,
    });

    const bodyPayload = {
      ok: true,
      synthetic: true,
      writeBarrierIntercepted: true,
      intercepted: true,
      mutationId: id,
      branchId: this.branchId,
      method,
      url: sanitizedUrl,
      ...(this.syntheticBody ?? {}),
    };

    return {
      action: "block",
      record: { ...record },
      syntheticStatus: this.syntheticStatus,
      syntheticHeaders: {
        "content-type": "application/json; charset=utf-8",
        "x-cairn-write-barrier": "blocked",
        "x-cairn-branch-id": this.branchId,
      },
      syntheticBodyJson: JSON.stringify(bodyPayload),
    };
  }

  getCommitCandidates(ids?: readonly string[]): StoredBarrierMutation[] {
    if (this.discarded) {
      throw new Error(`Fork branch ${this.branchId} has been discarded`);
    }
    const idFilter = ids ? new Set(ids) : null;
    const candidates: StoredBarrierMutation[] = [];
    for (const entry of this.orderedEntries()) {
      if (
        entry.record.status === "blocked" &&
        (!idFilter || idFilter.has(entry.record.id))
      )
        candidates.push(entry);
    }
    return candidates;
  }

  markCommitted(id: string): void {
    const entry = this.entries.find((e) => e.record.id === id);
    if (entry && entry.record.status === "blocked") {
      entry.record.status = "committed";
    }
  }

  markDiscarded(): void {
    this.discarded = true;
    this.active = false;
    for (const entry of this.entries) {
      if (entry.record.status === "blocked") {
        entry.record.status = "discarded";
      }
    }
  }

  getReport(): ForkWriteBarrierReport {
    let blockedCount = 0;
    let recordedCount = 0;
    let committedCount = 0;
    const mutations: BlockedMutationRecord[] = [];
    for (const e of this.orderedEntries()) {
      if (e.record.status === "blocked") blockedCount += 1;
      else if (e.record.status === "recorded") recordedCount += 1;
      else if (e.record.status === "committed") committedCount += 1;
      mutations.push({
        ...e.record,
        ...(e.record.headers ? { headers: { ...e.record.headers } } : {}),
      });
    }

    return {
      branchId: this.branchId,
      ...(this.parentPageId ? { parentPageId: this.parentPageId } : {}),
      policy: this.mode,
      active: this.active,
      discarded: this.discarded,
      blockedCount,
      recordedCount,
      committedCount,
      mutations,
    };
  }
}
