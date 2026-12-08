import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseCredentialRef } from "../security/action-policy.js";
import {
  distillApiPlaybook,
  executeDistilledPlaybook,
  type ReplayPlaybookOptions,
} from "./causal-api-tap.js";
import type {
  CausalPlaybookRecordV2,
  CausalPlaybookStats,
  CausalPlaybookStoreV2Like,
  CausalPlaybookSummaryV2,
  CausalStepTrace,
  DistilledApiPlaybook,
  HealTriggerReason,
  ReplayPlaybookOutcome,
  RunDistilledOrHealOptions,
  RunDistilledOrHealOutcome,
  SchemaDriftViolation,
} from "./types.js";

export const CAUSAL_PLAYBOOK_SCHEMA_VERSION = "2.0" as const;

const SAFE_PLAYBOOK_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;
const EXTRACT_PLACEHOLDER_RE = /^\{\{extract:[A-Za-z0-9_.-]+\}\}$/;
const AUTH_SCHEME_PREFIX_RE = /^(?:Bearer|Basic|Token)\s+(.+)$/i;

const FORBIDDEN_HEADER_NAMES = new Set(["cookie", "set-cookie"]);

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-access-token",
  "x-secret",
  "x-secret-key",
  "api-key",
]);

const NON_SENSITIVE_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "connection",
  "content-length",
  "content-type",
  "host",
  "origin",
  "pragma",
  "referer",
  "user-agent",
  "x-requested-with",
]);

const SENSITIVE_KEY_PATTERN =
  /^(?:password|passwd|passphrase|pwd|secret|client[-_]?secret|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|csrf[-_]?token|xsrf[-_]?token|token|private[-_]?key|pin|cvv|ssn|credential|credentials|bearer)$/i;

const LITERAL_JWT_RE =
  /(?:^|[^A-Za-z0-9])(eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_=-]+)?)\b/;
const LITERAL_GHP_RE = /(?:^|[^A-Za-z0-9])(gh[pousr]_[A-Za-z0-9_-]{4,})\b/;
const LITERAL_SK_RE = /(?:^|[^A-Za-z0-9])(sk-[A-Za-z0-9_-]{4,})\b/;
const LITERAL_AKIA_RE = /(?:^|[^A-Za-z0-9])(AKIA[0-9A-Z]{4,})\b/;
const LITERAL_BEARER_RE = /\bBearer\s+([^\s,;]+)/gi;
const CRED_TEMPLATE_RE = /\{\{cred:[^}]*\}\}/g;

const DEFAULT_HEAL_STATUSES: readonly number[] = [401, 403, 410];
const DEFAULT_HEAL_STATUS_SET = new Set<number>(DEFAULT_HEAL_STATUSES);

const storesByDir = new Map<string, CausalPlaybookStoreV2>();

/**
 * Resolve the API causal playbook storage directory under Cairn's Linux state
 * root (`$EGO_LINUX_STATE_DIR/playbooks-api/` or `$XDG_CACHE_HOME/ego-lite/linux/playbooks-api/`).
 */
export function resolveCausalPlaybookDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.EGO_LINUX_STATE_DIR?.trim();
  const stateRoot = explicit
    ? resolve(explicit)
    : resolve(
        env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"),
        "ego-lite",
        "linux",
      );
  return join(stateRoot, "playbooks-api");
}

function assertSafePlaybookId(id: string): string {
  if (
    typeof id !== "string" ||
    !SAFE_PLAYBOOK_ID_RE.test(id) ||
    id === "." ||
    id === ".." ||
    id.includes("..")
  ) {
    throw new Error(
      `Invalid playbook id "${String(id)}": must match ${SAFE_PLAYBOOK_ID_RE.source} without path traversal`,
    );
  }
  return id;
}

function isSensitiveHeaderName(headerLower: string): boolean {
  if (NON_SENSITIVE_HEADERS.has(headerLower)) return false;
  if (SENSITIVE_HEADER_NAMES.has(headerLower)) return true;
  return /(?:authorization|api[-_]?key|auth[-_]?token|csrf[-_]?token|xsrf[-_]?token|secret|password|passwd|session[-_]?token)/i.test(
    headerLower,
  );
}

function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key.trim().toLowerCase());
}

function isRedactedPlaceholderValue(
  rawValue: string,
  allowAuthScheme = false,
): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;

  let candidate = trimmed;
  if (allowAuthScheme) {
    const schemeMatch = trimmed.match(AUTH_SCHEME_PREFIX_RE);
    if (schemeMatch) {
      candidate = schemeMatch[1].trim();
    }
  }

  if (EXTRACT_PLACEHOLDER_RE.test(candidate)) {
    return true;
  }
  if (parseCredentialRef(candidate) !== null) {
    return true;
  }
  return false;
}

function assertCleanStringValue(value: string, context: string): void {
  let credMatch: RegExpExecArray | null;
  CRED_TEMPLATE_RE.lastIndex = 0;
  while ((credMatch = CRED_TEMPLATE_RE.exec(value)) !== null) {
    const token = credMatch[0];
    if (!parseCredentialRef(token)) {
      throw new Error(
        `Zero-plaintext violation (${context}): invalid credential reference "${token}"`,
      );
    }
  }

  let searchFrom = 0;
  while (searchFrom < value.length) {
    const idx = value.indexOf("{{cred:", searchFrom);
    if (idx === -1) break;
    const closeIdx = value.indexOf("}}", idx + "{{cred:".length);
    if (closeIdx === -1) {
      throw new Error(
        `Zero-plaintext violation (${context}): malformed credential reference`,
      );
    }
    const token = value.slice(idx, closeIdx + 2);
    if (!parseCredentialRef(token)) {
      throw new Error(
        `Zero-plaintext violation (${context}): invalid credential reference "${token}"`,
      );
    }
    searchFrom = closeIdx + 2;
  }

  if (LITERAL_JWT_RE.test(value)) {
    throw new Error(
      `Zero-plaintext violation (${context}): literal JWT token detected`,
    );
  }
  if (LITERAL_GHP_RE.test(value)) {
    throw new Error(
      `Zero-plaintext violation (${context}): literal GitHub token (ghp_) detected`,
    );
  }
  if (LITERAL_SK_RE.test(value)) {
    throw new Error(
      `Zero-plaintext violation (${context}): literal secret key (sk-) detected`,
    );
  }
  if (LITERAL_AKIA_RE.test(value)) {
    throw new Error(
      `Zero-plaintext violation (${context}): literal AWS access key (AKIA) detected`,
    );
  }

  let bearerMatch: RegExpExecArray | null;
  LITERAL_BEARER_RE.lastIndex = 0;
  while ((bearerMatch = LITERAL_BEARER_RE.exec(value)) !== null) {
    const bearerArg = bearerMatch[1].trim();
    if (!isRedactedPlaceholderValue(bearerArg, false)) {
      throw new Error(
        `Zero-plaintext violation (${context}): literal Bearer token detected`,
      );
    }
  }
}

function scanAllStringsForSecrets(node: unknown, path: string): void {
  if (typeof node === "string") {
    assertCleanStringValue(node, path);
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      scanAllStringsForSecrets(node[i], `${path}[${i}]`);
    }
    return;
  }
  if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      scanAllStringsForSecrets(v, `${path}.${k}`);
    }
  }
}

function assertCleanJsonBodyNode(
  node: unknown,
  keyHint: string,
  path: string,
): void {
  if (node === null || node === undefined) return;

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertCleanJsonBodyNode(node[i], keyHint, `${path}[${i}]`);
    }
    return;
  }

  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      assertCleanJsonBodyNode(v, k, `${path}.${k}`);
    }
    return;
  }

  if (keyHint && isSensitiveKeyName(keyHint)) {
    if (typeof node === "string") {
      if (!isRedactedPlaceholderValue(node, true)) {
        throw new Error(
          `Zero-plaintext violation (${path}): un-placeholdered sensitive JSON key "${keyHint}"`,
        );
      }
    } else if (typeof node === "number") {
      throw new Error(
        `Zero-plaintext violation (${path}): un-placeholdered numeric value for sensitive JSON key "${keyHint}"`,
      );
    }
  }
}

function sanitizeJsonTemplatePlaceholders(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "{" && raw[i + 1] === "{") {
      const match = /^\{\{(?:input|cred|extract):[^}]*\}\}/.exec(raw.slice(i));
      if (match) {
        out += JSON.stringify(match[0]);
        i += match[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function assertCleanUnparsedJsonLikeBody(
  trimmed: string,
  context: string,
): void {
  const keyRe = /(["']?)([A-Za-z0-9_-]+)\1\s*:\s*/g;
  let match: RegExpExecArray | null;
  while ((match = keyRe.exec(trimmed)) !== null) {
    const key = match[2];
    if (!isSensitiveKeyName(key)) continue;
    const valStart = match.index + match[0].length;
    const rest = trimmed.slice(valStart);
    if (rest.startsWith("{{")) {
      const tplMatch = /^\{\{[^}]*\}\}/.exec(rest);
      const tplVal = tplMatch ? tplMatch[0] : rest;
      if (!isRedactedPlaceholderValue(tplVal, true)) {
        throw new Error(
          `Zero-plaintext violation (${context}.${key}): un-placeholdered sensitive JSON key "${key}" in unparseable body`,
        );
      }
      continue;
    }
    if (!rest || rest.startsWith("{") || rest.startsWith("[")) {
      if (!rest) {
        throw new Error(
          `Zero-plaintext violation (${context}.${key}): unparseable JSON body with sensitive key "${key}"`,
        );
      }
      continue;
    }
    let scalarVal = "";
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      let endIdx = 1;
      let escaped = false;
      while (endIdx < rest.length) {
        const ch = rest[endIdx];
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          break;
        }
        endIdx += 1;
      }
      scalarVal = rest.slice(1, endIdx);
    } else {
      const endMatch = /^([^,}\]\r\n]+)/.exec(rest);
      scalarVal = endMatch ? endMatch[1].trim() : "";
    }
    if (!isRedactedPlaceholderValue(scalarVal, true)) {
      throw new Error(
        `Zero-plaintext violation (${context}.${key}): un-placeholdered sensitive JSON key "${key}" in unparseable body`,
      );
    }
  }
}

function extractQueryString(urlTemplate: string): string | null {
  const hashIdx = urlTemplate.indexOf("#");
  const withoutHash =
    hashIdx === -1 ? urlTemplate : urlTemplate.slice(0, hashIdx);
  const qIdx = withoutHash.indexOf("?");
  if (qIdx === -1) return null;
  return withoutHash.slice(qIdx + 1);
}

/**
 * Fail-Closed Gate: verifies that a `DistilledApiPlaybook` contains zero
 * plaintext secrets, forbidden cookie headers, un-placeholdered sensitive
 * headers/query params/JSON/form fields, literal tokens, or invalid `{{cred:...}}`
 * references before any disk write occurs.
 */
export function assertZeroPlaintextPlaybook(
  playbook: DistilledApiPlaybook,
): void {
  if (!playbook || typeof playbook !== "object") {
    throw new Error("Zero-plaintext violation: playbook must be an object");
  }
  if (!Array.isArray(playbook.steps)) {
    throw new Error(
      "Zero-plaintext violation: playbook.steps must be an array",
    );
  }

  for (const ref of playbook.credentialRefs ?? []) {
    if (!parseCredentialRef(ref)) {
      throw new Error(
        `Zero-plaintext violation (credentialRefs): invalid credential reference "${String(ref)}"`,
      );
    }
  }

  scanAllStringsForSecrets(playbook, "playbook");

  for (let i = 0; i < playbook.steps.length; i += 1) {
    const step = playbook.steps[i];
    const stepLabel = step?.id || `step_${i + 1}`;

    // 1. Headers
    for (const [rawKey, rawVal] of Object.entries(step.headersTemplate ?? {})) {
      const lowerKey = rawKey.trim().toLowerCase();
      if (FORBIDDEN_HEADER_NAMES.has(lowerKey)) {
        throw new Error(
          `Zero-plaintext violation (${stepLabel}.headersTemplate.${rawKey}): "${lowerKey}" header must never be persisted`,
        );
      }
      if (isSensitiveHeaderName(lowerKey)) {
        const valStr = String(rawVal ?? "");
        if (!isRedactedPlaceholderValue(valStr, true)) {
          throw new Error(
            `Zero-plaintext violation (${stepLabel}.headersTemplate.${rawKey}): sensitive header "${rawKey}" must use {{cred:...}} or {{extract:...}}`,
          );
        }
      }
    }

    // 2. Query parameters
    const queryStr = extractQueryString(step.urlTemplate ?? "");
    if (queryStr !== null && queryStr.length > 0) {
      const params = new URLSearchParams(queryStr);
      for (const [qk, qv] of params.entries()) {
        if (isSensitiveKeyName(qk) && !isRedactedPlaceholderValue(qv, true)) {
          throw new Error(
            `Zero-plaintext violation (${stepLabel}.urlTemplate?${qk}): un-placeholdered sensitive query param "${qk}"`,
          );
        }
      }
    }

    // 3. Request body (JSON or x-www-form-urlencoded)
    if (step.bodyTemplate !== undefined && step.bodyTemplate !== "") {
      const trimmed = step.bodyTemplate.trim();
      const contentTypeEntry = Object.entries(step.headersTemplate ?? {}).find(
        ([k]) => k.trim().toLowerCase() === "content-type",
      );
      const contentType = String(contentTypeEntry?.[1] ?? "").toLowerCase();
      const looksLikeJson = trimmed.startsWith("{") || trimmed.startsWith("[");
      const expectsJson = contentType.includes("json");

      let isJson = false;
      if (looksLikeJson || expectsJson) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(sanitizeJsonTemplatePlaceholders(trimmed));
          isJson = true;
        } catch {
          isJson = false;
        }
        if (isJson) {
          assertCleanJsonBodyNode(parsed, "", `${stepLabel}.bodyTemplate`);
        } else if (expectsJson) {
          throw new Error(
            `Zero-plaintext violation (${stepLabel}.bodyTemplate): unparseable JSON body with json Content-Type`,
          );
        }
      }

      if (!isJson) {
        const isFormUrlEncoded =
          contentType.includes("application/x-www-form-urlencoded") ||
          /^[A-Za-z0-9_.~%-]+=[^&\s]*(?:&[A-Za-z0-9_.~%-]+=[^&\s]*)*$/.test(
            trimmed,
          );
        if (isFormUrlEncoded) {
          const params = new URLSearchParams(trimmed);
          for (const [fk, fv] of params.entries()) {
            if (
              isSensitiveKeyName(fk) &&
              !isRedactedPlaceholderValue(fv, true)
            ) {
              throw new Error(
                `Zero-plaintext violation (${stepLabel}.bodyTemplate.${fk}): un-placeholdered sensitive form field "${fk}"`,
              );
            }
          }
        } else if (looksLikeJson) {
          assertCleanUnparsedJsonLikeBody(trimmed, `${stepLabel}.bodyTemplate`);
        }
      }
    }
  }
}

function getJsonValueType(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively validate a response JSON value against an expected schema
 * (from `inferJsonSchema()` or JSON-Schema `type`/`properties`/`required`/`items`),
 * returning all detected `SchemaDriftViolation` items.
 */
export function validateResponseAgainstSchema(
  stepId: string,
  expectedSchema: Record<string, unknown>,
  actualValue: unknown,
): SchemaDriftViolation[] {
  const violations: SchemaDriftViolation[] = [];
  if (!isPlainRecord(expectedSchema)) {
    return violations;
  }

  const walk = (
    schema: Record<string, unknown>,
    value: unknown,
    path: string,
  ): void => {
    const actualType = getJsonValueType(value);
    const expectedType =
      typeof schema.type === "string" ? schema.type : undefined;

    if (expectedType && expectedType !== "unknown" && expectedType !== "any") {
      const integerMatches =
        expectedType === "integer" &&
        typeof value === "number" &&
        Number.isInteger(value);

      if (!integerMatches && actualType !== expectedType) {
        violations.push({
          stepId,
          path,
          expectedType,
          actualType,
          message: `Schema drift at ${path}: expected ${expectedType}, got ${actualType}`,
        });
        return;
      }
    }

    if (
      expectedType === "object" ||
      (!expectedType &&
        (isPlainRecord(schema.properties) ||
          Array.isArray(schema.required) ||
          Array.isArray(schema.keys)))
    ) {
      if (!isPlainRecord(value)) {
        if (!expectedType) {
          violations.push({
            stepId,
            path,
            expectedType: "object",
            actualType,
            message: `Schema drift at ${path}: expected object, got ${actualType}`,
          });
        }
        return;
      }

      const props = isPlainRecord(schema.properties)
        ? schema.properties
        : undefined;
      const explicitRequired = Array.isArray(schema.required)
        ? schema.required.filter((k): k is string => typeof k === "string")
        : undefined;
      const inferredKeys =
        explicitRequired ??
        (props
          ? Object.keys(props)
          : Array.isArray(schema.keys)
            ? schema.keys.filter((k): k is string => typeof k === "string")
            : []);

      for (const reqKey of inferredKeys) {
        if (
          !Object.prototype.hasOwnProperty.call(value, reqKey) ||
          value[reqKey] === undefined
        ) {
          const propSchema =
            props && isPlainRecord(props[reqKey]) ? props[reqKey] : undefined;
          const propType =
            propSchema && typeof propSchema.type === "string"
              ? propSchema.type
              : "present";
          violations.push({
            stepId,
            path: `${path}.${reqKey}`,
            expectedType: propType,
            actualType: "missing",
            message: `Schema drift at ${path}.${reqKey}: missing expected property "${reqKey}"`,
          });
        }
      }

      if (props) {
        for (const [propKey, propSchema] of Object.entries(props)) {
          if (
            Object.prototype.hasOwnProperty.call(value, propKey) &&
            value[propKey] !== undefined &&
            isPlainRecord(propSchema)
          ) {
            walk(propSchema, value[propKey], `${path}.${propKey}`);
          }
        }
      }
      return;
    }

    if (
      expectedType === "array" ||
      (!expectedType &&
        (isPlainRecord(schema.items) || isPlainRecord(schema.itemSchema)))
    ) {
      if (!Array.isArray(value)) {
        if (!expectedType) {
          violations.push({
            stepId,
            path,
            expectedType: "array",
            actualType,
            message: `Schema drift at ${path}: expected array, got ${actualType}`,
          });
        }
        return;
      }

      const itemSchema = isPlainRecord(schema.items)
        ? schema.items
        : isPlainRecord(schema.itemSchema)
          ? schema.itemSchema
          : undefined;
      if (itemSchema) {
        const checkLimit = Math.min(value.length, 32);
        for (let i = 0; i < checkLimit; i += 1) {
          walk(itemSchema, value[i], `${path}[${i}]`);
        }
      }
    }
  };

  walk(expectedSchema, actualValue, "$");
  return violations;
}

/**
 * Atomic, fail-closed v2 storage for `DistilledApiPlaybook` records.
 * Stores `<safeId>.json` in `0o700` directory with `0o600` file permissions.
 */
const DEFAULT_STATS_FLUSH_BATCH_SIZE = 64;
const DEFAULT_STATS_FLUSH_MAX_AGE_MS = 5_000;
const DEFAULT_MAX_CACHE_ENTRIES = 256;

interface PlaybookCacheEntry {
  record: CausalPlaybookRecordV2;
  dirtyStatsCount: number;
  lastFlushedAtMs: number;
}

export class CausalPlaybookStoreV2 implements CausalPlaybookStoreV2Like {
  readonly baseDir: string;
  private readonly statsFlushBatchSize: number;
  private readonly statsFlushMaxAgeMs: number;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, PlaybookCacheEntry>();
  private readonly idLocks = new Map<string, Promise<void>>();
  private baseDirEnsured = false;

  constructor(
    opts: {
      baseDir?: string;
      env?: Record<string, string | undefined>;
      statsFlushBatchSize?: number;
      statsFlushMaxAgeMs?: number;
      maxCacheEntries?: number;
    } = {},
  ) {
    this.baseDir = opts.baseDir
      ? resolve(opts.baseDir)
      : resolveCausalPlaybookDir(opts.env);
    const rawBatch = Number.isFinite(opts.statsFlushBatchSize)
      ? (opts.statsFlushBatchSize as number)
      : DEFAULT_STATS_FLUSH_BATCH_SIZE;
    const rawMaxAge =
      typeof opts.statsFlushMaxAgeMs === "number" &&
      Number.isFinite(opts.statsFlushMaxAgeMs) &&
      opts.statsFlushMaxAgeMs >= 0
        ? opts.statsFlushMaxAgeMs
        : DEFAULT_STATS_FLUSH_MAX_AGE_MS;
    const rawMaxCache = Number.isFinite(opts.maxCacheEntries)
      ? (opts.maxCacheEntries as number)
      : DEFAULT_MAX_CACHE_ENTRIES;
    this.statsFlushBatchSize = Math.max(1, Math.floor(rawBatch));
    this.statsFlushMaxAgeMs = Math.floor(rawMaxAge);
    this.maxCacheEntries = Math.max(1, Math.floor(rawMaxCache));
  }

  private withIdLock<T>(safeId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.idLocks.get(safeId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(
      () => {
        if (this.idLocks.get(safeId) === tail) {
          this.idLocks.delete(safeId);
        }
      },
      () => {
        if (this.idLocks.get(safeId) === tail) {
          this.idLocks.delete(safeId);
        }
      },
    );
    this.idLocks.set(safeId, tail);
    return run;
  }

  private evictCleanEntries(preserveKey?: string): void {
    if (this.cache.size <= this.maxCacheEntries) return;
    for (const [key, candidate] of this.cache) {
      if (key === preserveKey) continue;
      if (candidate.dirtyStatsCount === 0) {
        this.cache.delete(key);
        if (this.cache.size <= this.maxCacheEntries) return;
      }
    }
  }

  private setCacheEntry(safeId: string, entry: PlaybookCacheEntry): void {
    this.cache.delete(safeId);
    this.cache.set(safeId, entry);
    // INVARIANT: Never evict dirty entries with unflushed stats; keep them until flushed.
    this.evictCleanEntries(safeId);
  }

  private recordPath(id: string): string {
    const safeId = assertSafePlaybookId(id);
    const root = resolve(this.baseDir);
    const target = resolve(root, `${safeId}.json`);
    if (!target.startsWith(`${root}${sep}`)) {
      throw new Error(`Invalid playbook id "${id}": path traversal rejected`);
    }
    return target;
  }

  private async ensureBaseDir(): Promise<void> {
    if (this.baseDirEnsured) return;
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    await chmod(this.baseDir, 0o700);
    this.baseDirEnsured = true;
  }

  private async writeRecordAtomic(
    record: CausalPlaybookRecordV2,
  ): Promise<void> {
    assertSafePlaybookId(record.id);
    assertZeroPlaintextPlaybook(record.playbook);

    await this.ensureBaseDir();

    const targetPath = this.recordPath(record.id);
    const payload = `${JSON.stringify(record, null, 2)}\n`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tmpPath = join(
        this.baseDir,
        `.${record.id}.json.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
      );
      try {
        await writeFile(tmpPath, payload, {
          encoding: "utf8",
          mode: 0o600,
        });
        await chmod(tmpPath, 0o600);
        await rename(tmpPath, targetPath);
        return;
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        if (
          attempt === 0 &&
          (err as NodeJS.ErrnoException)?.code === "ENOENT"
        ) {
          this.baseDirEnsured = false;
          await this.ensureBaseDir();
          continue;
        }
        throw err;
      }
    }
  }

  private async getUnlocked(
    safeId: string,
  ): Promise<CausalPlaybookRecordV2 | undefined> {
    const cached = this.cache.get(safeId);
    if (cached) {
      this.setCacheEntry(safeId, cached);
      return cached.record;
    }

    const targetPath = this.recordPath(safeId);
    let raw: string;
    try {
      raw = await readFile(targetPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return undefined;
      }
      throw err;
    }

    const parsed = JSON.parse(raw) as Partial<CausalPlaybookRecordV2>;
    if (
      !parsed ||
      parsed.schemaVersion !== CAUSAL_PLAYBOOK_SCHEMA_VERSION ||
      !parsed.playbook ||
      typeof parsed.id !== "string"
    ) {
      return undefined;
    }
    const record = parsed as CausalPlaybookRecordV2;
    this.setCacheEntry(safeId, {
      record,
      dirtyStatsCount: 0,
      lastFlushedAtMs: Date.now(),
    });
    return record;
  }

  async flush(id?: string): Promise<void> {
    const targets =
      id !== undefined ? [assertSafePlaybookId(id)] : [...this.cache.keys()];
    const errors: unknown[] = [];
    for (const targetId of targets) {
      try {
        await this.withIdLock(targetId, async () => {
          const entry = this.cache.get(targetId);
          if (!entry || entry.dirtyStatsCount === 0) return;
          await this.writeRecordAtomic(entry.record);
          entry.dirtyStatsCount = 0;
          entry.lastFlushedAtMs = Date.now();
        });
      } catch (err) {
        errors.push(err);
      }
    }
    this.evictCleanEntries();
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        `Failed to flush ${errors.length} playbook(s)`,
      );
    }
  }

  async list(filter?: { origin?: string }): Promise<CausalPlaybookSummaryV2[]> {
    let entries: string[];
    try {
      entries = await readdir(this.baseDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const summaries: CausalPlaybookSummaryV2[] = [];
    for (const fileName of entries) {
      if (!fileName.endsWith(".json") || fileName.startsWith(".")) continue;
      const id = fileName.slice(0, -".json".length);
      if (
        !SAFE_PLAYBOOK_ID_RE.test(id) ||
        id === "." ||
        id === ".." ||
        id.includes("..")
      ) {
        continue;
      }

      try {
        const record = await this.get(id);
        if (!record) continue;
        if (filter?.origin && record.origin !== filter.origin) continue;
        summaries.push({
          id: record.id,
          name: record.name,
          origin: record.origin,
          version: record.version,
          stepCount: record.playbook.steps.length,
          healCount: record.healCount,
          updatedAtMs: record.updatedAtMs,
          ...(record.lastRunAtMs !== undefined
            ? { lastRunAtMs: record.lastRunAtMs }
            : {}),
          ...(record.lastStatus !== undefined
            ? { lastStatus: record.lastStatus }
            : {}),
          inputParams: [...(record.playbook.inputParams ?? [])],
          credentialRefs: [...(record.playbook.credentialRefs ?? [])],
        });
      } catch {
        // Ignore corrupted or non-playbook JSON files
      }
    }

    summaries.sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs || a.id.localeCompare(b.id),
    );
    return summaries;
  }

  async get(id: string): Promise<CausalPlaybookRecordV2 | undefined> {
    const safeId = assertSafePlaybookId(id);
    if (!this.idLocks.has(safeId)) {
      const cached = this.cache.get(safeId);
      if (cached) {
        this.setCacheEntry(safeId, cached);
        return structuredClone(cached.record);
      }
    }
    const record = await this.withIdLock(safeId, () =>
      this.getUnlocked(safeId),
    );
    return record ? structuredClone(record) : undefined;
  }

  async save(
    playbook: DistilledApiPlaybook,
    opts?: { id?: string; healed?: boolean },
  ): Promise<CausalPlaybookRecordV2> {
    const safeId = assertSafePlaybookId(opts?.id ?? playbook?.id);
    const clonedPlaybook = structuredClone(playbook);
    clonedPlaybook.id = safeId;

    // Fail-closed gate BEFORE acquiring locks, reading/creating directories, or touching disk
    assertZeroPlaintextPlaybook(clonedPlaybook);

    return this.withIdLock(safeId, async () => {
      const existing = await this.getUnlocked(safeId);
      const now = Date.now();
      const healed = opts?.healed === true;
      const version = existing ? existing.version + 1 : 1;
      const healCount = (existing?.healCount ?? 0) + (healed ? 1 : 0);

      const stats: CausalPlaybookStats = existing
        ? { ...existing.stats }
        : { runs: 0, fastHits: 0, heals: 0, failures: 0 };
      if (healed) {
        stats.heals += 1;
      }

      const record: CausalPlaybookRecordV2 = {
        schemaVersion: CAUSAL_PLAYBOOK_SCHEMA_VERSION,
        id: safeId,
        name: clonedPlaybook.name,
        origin: clonedPlaybook.origin,
        version,
        createdAtMs: existing?.createdAtMs ?? now,
        updatedAtMs: now,
        healCount,
        ...(healed
          ? { lastHealedAtMs: now }
          : existing?.lastHealedAtMs !== undefined
            ? { lastHealedAtMs: existing.lastHealedAtMs }
            : {}),
        ...(existing?.lastRunAtMs !== undefined
          ? { lastRunAtMs: existing.lastRunAtMs }
          : {}),
        ...(healed
          ? { lastStatus: "healed" as const }
          : existing?.lastStatus !== undefined
            ? { lastStatus: existing.lastStatus }
            : {}),
        stats,
        playbook: clonedPlaybook,
      };

      await this.writeRecordAtomic(record);
      this.setCacheEntry(safeId, {
        record,
        dirtyStatsCount: 0,
        lastFlushedAtMs: now,
      });
      return structuredClone(record);
    });
  }

  async delete(id: string): Promise<boolean> {
    const safeId = assertSafePlaybookId(id);
    return this.withIdLock(safeId, async () => {
      const targetPath = this.recordPath(safeId);
      try {
        await unlink(targetPath);
        this.cache.delete(safeId);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.cache.delete(safeId);
          return false;
        }
        throw err;
      }
    });
  }

  async recordRun(
    id: string,
    outcome: {
      kind: "fast_hit" | "healed" | "recorded_fresh" | "failed";
      speedupRatio?: number;
    },
  ): Promise<CausalPlaybookRecordV2 | undefined> {
    const safeId = assertSafePlaybookId(id);
    return this.withIdLock(safeId, async () => {
      const existing = await this.getUnlocked(safeId);
      if (!existing) return undefined;

      const now = Date.now();
      const stats: CausalPlaybookStats = {
        ...existing.stats,
        runs: (existing.stats?.runs ?? 0) + 1,
        fastHits:
          (existing.stats?.fastHits ?? 0) +
          (outcome.kind === "fast_hit" ? 1 : 0),
        failures:
          (existing.stats?.failures ?? 0) + (outcome.kind === "failed" ? 1 : 0),
        ...(outcome.speedupRatio !== undefined
          ? { lastSpeedupRatio: outcome.speedupRatio }
          : existing.stats?.lastSpeedupRatio !== undefined
            ? { lastSpeedupRatio: existing.stats.lastSpeedupRatio }
            : {}),
      };

      const lastStatus: CausalPlaybookRecordV2["lastStatus"] =
        outcome.kind === "failed"
          ? "failed"
          : outcome.kind === "healed"
            ? "healed"
            : "ok";

      const updated: CausalPlaybookRecordV2 = {
        ...existing,
        lastRunAtMs: now,
        lastStatus,
        stats,
      };

      const cached = this.cache.get(safeId);
      if (outcome.kind === "fast_hit") {
        const nextDirty = (cached?.dirtyStatsCount ?? 0) + 1;
        const lastFlushedAtMs = cached?.lastFlushedAtMs ?? now;
        const shouldFlush =
          nextDirty >= this.statsFlushBatchSize ||
          now - lastFlushedAtMs >= this.statsFlushMaxAgeMs;
        if (shouldFlush) {
          await this.writeRecordAtomic(updated);
          this.setCacheEntry(safeId, {
            record: updated,
            dirtyStatsCount: 0,
            lastFlushedAtMs: now,
          });
        } else {
          this.setCacheEntry(safeId, {
            record: updated,
            dirtyStatsCount: nextDirty,
            lastFlushedAtMs,
          });
        }
        return structuredClone(updated);
      }

      await this.writeRecordAtomic(updated);
      this.setCacheEntry(safeId, {
        record: updated,
        dirtyStatsCount: 0,
        lastFlushedAtMs: now,
      });
      return structuredClone(updated);
    });
  }
}

export function getDefaultCausalPlaybookStore(opts?: {
  baseDir?: string;
  env?: Record<string, string | undefined>;
}): CausalPlaybookStoreV2 {
  const resolvedDir = opts?.baseDir
    ? resolve(opts.baseDir)
    : resolveCausalPlaybookDir(opts?.env);
  let store = storesByDir.get(resolvedDir);
  if (!store) {
    store = new CausalPlaybookStoreV2({ baseDir: resolvedDir });
    storesByDir.set(resolvedDir, store);
  }
  return store;
}

function normalizeReplayInputs(
  inputs: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!inputs) return out;
  for (const [k, v] of Object.entries(inputs)) {
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      out[k] = v;
    } else if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

function normalizeReplayOptions(
  opts: RunDistilledOrHealOptions["replayOpts"],
): ReplayPlaybookOptions {
  if (!opts) return {};
  return {
    ...(opts.cookies ? { cookies: opts.cookies } : {}),
    ...(opts.credentials
      ? {
          credentials: opts.credentials as ReplayPlaybookOptions["credentials"],
        }
      : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.allowLoopback !== undefined
      ? { allowLoopback: opts.allowLoopback }
      : {}),
    ...(opts.allowPrivateNetwork !== undefined
      ? { allowPrivateNetwork: opts.allowPrivateNetwork }
      : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
}

function isDistilledPlaybookResult(
  res:
    | {
        traces: CausalStepTrace[];
        distillOpts?: { id?: string; name?: string; origin?: string };
      }
    | DistilledApiPlaybook,
): res is DistilledApiPlaybook {
  return (
    typeof (res as DistilledApiPlaybook).schemaVersion === "string" &&
    Array.isArray((res as DistilledApiPlaybook).steps)
  );
}

function mapStatusToHealReason(status: number): HealTriggerReason {
  if (status === 401) return "http_auth_401";
  if (status === 403) return "http_forbidden_403";
  if (status === 410) return "http_gone_410";
  return "http_status_mismatch";
}

function evaluateReplayOutcome(
  playbook: DistilledApiPlaybook,
  replay: ReplayPlaybookOutcome,
  healStatuses: Set<number>,
  validateSchema: boolean,
): {
  ok: boolean;
  reason?: HealTriggerReason;
  schemaDrift: SchemaDriftViolation[];
  error?: string;
} {
  const schemaDrift: SchemaDriftViolation[] = [];

  for (const stepResult of replay.stepResults) {
    if (
      stepResult.status > 0 &&
      (!stepResult.ok || healStatuses.has(stepResult.status))
    ) {
      return {
        ok: false,
        reason: mapStatusToHealReason(stepResult.status),
        schemaDrift,
        error:
          stepResult.error ??
          `Step "${stepResult.stepId}" returned HTTP ${stepResult.status}`,
      };
    }
    if (!stepResult.ok && stepResult.status === 0) {
      return {
        ok: false,
        reason: "replay_error",
        schemaDrift,
        error: stepResult.error ?? `Step "${stepResult.stepId}" replay error`,
      };
    }
  }

  if (!replay.ok) {
    return {
      ok: false,
      reason: "replay_error",
      schemaDrift,
      error: replay.error ?? "Playbook replay failed",
    };
  }

  const stepResultsById = new Map(
    replay.stepResults.map((sr) => [sr.stepId, sr]),
  );

  if (validateSchema) {
    for (const step of playbook.steps) {
      if (!step.responseSchema) continue;
      const stepResult = stepResultsById.get(step.id);
      if (!stepResult) continue;
      const actualBody =
        stepResult.json !== undefined
          ? stepResult.json
          : (stepResult.text ?? null);
      const stepDrift = validateResponseAgainstSchema(
        step.id,
        step.responseSchema,
        actualBody,
      );
      schemaDrift.push(...stepDrift);
    }

    if (schemaDrift.length > 0) {
      replay.schemaDrift = schemaDrift;
      return {
        ok: false,
        reason: "schema_drift",
        schemaDrift,
        error: schemaDrift.map((v) => v.message).join("; "),
      };
    }
  }

  for (const step of playbook.steps) {
    if (!step.extractors?.length) continue;
    const stepResult = stepResultsById.get(step.id);
    for (const ext of step.extractors) {
      if (
        !stepResult ||
        !stepResult.extracted ||
        !Object.prototype.hasOwnProperty.call(stepResult.extracted, ext.name) ||
        stepResult.extracted[ext.name] === undefined
      ) {
        return {
          ok: false,
          reason: "missing_extractor",
          schemaDrift,
          error: `Missing extractor "${ext.name}" (${ext.jsonPath}) in step "${step.id}"`,
        };
      }
    }
  }

  return { ok: true, schemaDrift };
}

function computeElapsedAndSpeedup(
  startPerfMs: number,
  recordedBrowserElapsedMs: number,
): { elapsedMs: number; speedupRatio: number } {
  const elapsedMs = Math.max(
    0.01,
    Math.round((performance.now() - startPerfMs) * 100) / 100,
  );
  const speedupRatio =
    recordedBrowserElapsedMs > 0
      ? Math.round((recordedBrowserElapsedMs / elapsedMs) * 100) / 100
      : 0;
  return { elapsedMs, speedupRatio };
}

async function tryRecordRun(
  store: CausalPlaybookStoreV2Like,
  id: string,
  outcome: {
    kind: "fast_hit" | "healed" | "recorded_fresh" | "failed";
    speedupRatio?: number;
  },
): Promise<CausalPlaybookRecordV2 | undefined> {
  if (
    "recordRun" in store &&
    typeof (store as CausalPlaybookStoreV2).recordRun === "function"
  ) {
    return (store as CausalPlaybookStoreV2).recordRun(id, outcome);
  }
  return undefined;
}

/**
 * Execute a stored `DistilledApiPlaybook` at API speed, or automatically heal
 * via `reRecord` -> `distillApiPlaybook` -> `assertZeroPlaintextPlaybook` ->
 * `store.save(..., { healed: true })` on auth expiry, status mismatch, schema
 * drift, missing extractors, or cache miss.
 */
export async function runDistilledOrHeal(
  options: RunDistilledOrHealOptions,
): Promise<RunDistilledOrHealOutcome> {
  const totalStart = performance.now();
  const { store, playbookId } = options;
  const autoHeal = options.autoHeal !== false;
  const validateSchema = options.validateResponseSchema !== false;
  const healStatuses = options.healStatuses
    ? new Set(options.healStatuses)
    : DEFAULT_HEAL_STATUS_SET;
  const normalizedInputs = normalizeReplayInputs(options.inputs);
  const normalizedReplayOpts = normalizeReplayOptions(options.replayOpts);

  const existing = await store.get(playbookId);

  // 1. Cache miss path
  if (!existing) {
    if (!autoHeal || !options.reRecord) {
      const { elapsedMs } = computeElapsedAndSpeedup(totalStart, 0);
      return {
        ok: false,
        mode: "failed",
        playbookId,
        playbookVersion: 0,
        healed: false,
        healReason: "cache_miss",
        elapsedMs,
        recordedBrowserElapsedMs: 0,
        speedupRatio: 0,
        error: `Playbook "${playbookId}" not found in store`,
      };
    }

    try {
      const recResult = await options.reRecord({
        playbookId,
        reason: "cache_miss",
        previousRecord: undefined,
      });
      const freshPlaybook = isDistilledPlaybookResult(recResult)
        ? recResult
        : distillApiPlaybook(recResult.traces, {
            ...recResult.distillOpts,
            id: recResult.distillOpts?.id ?? playbookId,
          });

      freshPlaybook.id = playbookId;
      assertZeroPlaintextPlaybook(freshPlaybook);

      const replay = await executeDistilledPlaybook(
        freshPlaybook,
        normalizedInputs,
        normalizedReplayOpts,
      );
      const evaluation = evaluateReplayOutcome(
        freshPlaybook,
        replay,
        healStatuses,
        validateSchema,
      );

      if (!evaluation.ok) {
        const { elapsedMs } = computeElapsedAndSpeedup(
          totalStart,
          freshPlaybook.recordedBrowserElapsedMs || 0,
        );
        return {
          ok: false,
          mode: "failed",
          playbookId,
          playbookVersion: 0,
          healed: false,
          healReason: evaluation.reason ?? "cache_miss",
          ...(evaluation.schemaDrift.length > 0
            ? { schemaDrift: evaluation.schemaDrift }
            : {}),
          elapsedMs,
          recordedBrowserElapsedMs: freshPlaybook.recordedBrowserElapsedMs || 0,
          speedupRatio: 0,
          replay,
          error: evaluation.error,
        };
      }

      const saved = await store.save(freshPlaybook, {
        id: playbookId,
        healed: false,
      });
      const recordedBrowserElapsedMs =
        saved.playbook.recordedBrowserElapsedMs || 0;
      const { elapsedMs, speedupRatio } = computeElapsedAndSpeedup(
        totalStart,
        recordedBrowserElapsedMs,
      );
      await tryRecordRun(store, playbookId, {
        kind: "recorded_fresh",
        speedupRatio,
      });

      return {
        ok: true,
        mode: "recorded_fresh",
        playbookId,
        playbookVersion: saved.version,
        healed: false,
        healReason: "cache_miss",
        elapsedMs,
        recordedBrowserElapsedMs,
        speedupRatio,
        replay,
      };
    } catch (err) {
      const { elapsedMs } = computeElapsedAndSpeedup(totalStart, 0);
      return {
        ok: false,
        mode: "failed",
        playbookId,
        playbookVersion: 0,
        healed: false,
        healReason: "cache_miss",
        elapsedMs,
        recordedBrowserElapsedMs: 0,
        speedupRatio: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 2. Cache hit fast replay
  const recordedBrowserElapsedMs =
    existing.playbook.recordedBrowserElapsedMs || 0;
  const replay = await executeDistilledPlaybook(
    existing.playbook,
    normalizedInputs,
    normalizedReplayOpts,
  );
  const evaluation = evaluateReplayOutcome(
    existing.playbook,
    replay,
    healStatuses,
    validateSchema,
  );

  if (evaluation.ok) {
    const { elapsedMs, speedupRatio } = computeElapsedAndSpeedup(
      totalStart,
      recordedBrowserElapsedMs,
    );
    await tryRecordRun(store, playbookId, {
      kind: "fast_hit",
      speedupRatio,
    });
    return {
      ok: true,
      mode: "fast_replay",
      playbookId,
      playbookVersion: existing.version,
      healed: false,
      elapsedMs,
      recordedBrowserElapsedMs,
      speedupRatio,
      replay,
    };
  }

  const healReason = evaluation.reason ?? "replay_error";

  // 3. Auto-heal disabled or no reRecord callback -> fail honestly without mutating store
  if (!autoHeal || !options.reRecord) {
    if (autoHeal) {
      await tryRecordRun(store, playbookId, { kind: "failed" });
    }
    const { elapsedMs } = computeElapsedAndSpeedup(
      totalStart,
      recordedBrowserElapsedMs,
    );
    return {
      ok: false,
      mode: "failed",
      playbookId,
      playbookVersion: existing.version,
      healed: false,
      healReason,
      ...(evaluation.schemaDrift.length > 0
        ? { schemaDrift: evaluation.schemaDrift }
        : {}),
      elapsedMs,
      recordedBrowserElapsedMs,
      speedupRatio: 0,
      replay,
      error: evaluation.error,
    };
  }

  // 4. Self-heal via reRecord -> distill -> zero-plaintext gate -> save -> verify replay
  try {
    const recResult = await options.reRecord({
      playbookId,
      reason: healReason,
      previousRecord: existing,
    });
    const candidatePlaybook = isDistilledPlaybookResult(recResult)
      ? recResult
      : distillApiPlaybook(recResult.traces, {
          ...recResult.distillOpts,
          id: recResult.distillOpts?.id ?? playbookId,
          name: recResult.distillOpts?.name ?? existing.name,
          origin: recResult.distillOpts?.origin ?? existing.origin,
        });

    if (
      candidatePlaybook.recordedBrowserElapsedMs <= 0 &&
      recordedBrowserElapsedMs > 0
    ) {
      candidatePlaybook.recordedBrowserElapsedMs = recordedBrowserElapsedMs;
    }
    candidatePlaybook.id = playbookId;

    assertZeroPlaintextPlaybook(candidatePlaybook);

    const verifyReplay = await executeDistilledPlaybook(
      candidatePlaybook,
      normalizedInputs,
      normalizedReplayOpts,
    );
    const verifyEval = evaluateReplayOutcome(
      candidatePlaybook,
      verifyReplay,
      healStatuses,
      validateSchema,
    );

    const healedBrowserMs =
      candidatePlaybook.recordedBrowserElapsedMs || recordedBrowserElapsedMs;
    const { elapsedMs, speedupRatio } = computeElapsedAndSpeedup(
      totalStart,
      healedBrowserMs,
    );

    if (!verifyEval.ok) {
      await tryRecordRun(store, playbookId, { kind: "failed" });
      return {
        ok: false,
        mode: "failed",
        playbookId,
        playbookVersion: existing.version,
        healed: false,
        healReason: verifyEval.reason ?? healReason,
        ...(verifyEval.schemaDrift.length > 0
          ? { schemaDrift: verifyEval.schemaDrift }
          : evaluation.schemaDrift.length > 0
            ? { schemaDrift: evaluation.schemaDrift }
            : {}),
        elapsedMs,
        recordedBrowserElapsedMs: healedBrowserMs,
        speedupRatio: 0,
        replay: verifyReplay,
        error: verifyEval.error,
      };
    }

    const saved = await store.save(candidatePlaybook, {
      id: playbookId,
      healed: true,
    });
    const updatedRecord = await tryRecordRun(store, playbookId, {
      kind: "healed",
      speedupRatio,
    });

    return {
      ok: true,
      mode: "healed_replay",
      playbookId,
      playbookVersion: saved.version,
      healed: true,
      healReason,
      ...(evaluation.schemaDrift.length > 0
        ? { schemaDrift: evaluation.schemaDrift }
        : {}),
      elapsedMs,
      recordedBrowserElapsedMs: healedBrowserMs,
      speedupRatio,
      replay: verifyReplay,
      healedPlaybook: updatedRecord ?? saved,
    };
  } catch (err) {
    await tryRecordRun(store, playbookId, { kind: "failed" });
    const { elapsedMs } = computeElapsedAndSpeedup(
      totalStart,
      recordedBrowserElapsedMs,
    );
    return {
      ok: false,
      mode: "failed",
      playbookId,
      playbookVersion: existing.version,
      healed: false,
      healReason,
      ...(evaluation.schemaDrift.length > 0
        ? { schemaDrift: evaluation.schemaDrift }
        : {}),
      elapsedMs,
      recordedBrowserElapsedMs,
      speedupRatio: 0,
      replay,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
