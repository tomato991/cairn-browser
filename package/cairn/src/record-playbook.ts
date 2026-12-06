import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";
import {
  distillApiPlaybook,
  inferJsonSchema,
  isNoiseRequest,
  normalizeRestUrlPattern,
} from "./engine/causal-api-tap.js";
import {
  assertZeroPlaintextPlaybook,
  CausalPlaybookStoreV2,
  resolveCausalPlaybookDir,
} from "./engine/causal-playbook-store.js";
import type {
  CausalApiTapEvent,
  CausalPlaybookRecordV2,
  CausalStepTrace,
  DistilledApiPlaybook,
  DistilledApiStep,
  EngineKind,
  SemanticActionCommand,
  SemanticActionKind,
} from "./engine/types.js";
import { egoError } from "./linux/task-spaces.js";
import {
  parseCredentialRef,
  redactSecretValues,
} from "./security/action-policy.js";
import { setCredential } from "./security/credential-store.js";

export const MAX_RECORD_TRACE_BYTES = 8 * 1024 * 1024;

export const RECORD_USAGE = `Usage:
  cairn record compile --from-json <path|-> [--id <id>] [--name <name>] [--origin <url>]
                       [--service <name>] [--cred-style template|uri] [--dry-run]
                       [--store-creds] [--state-dir <dir>] [--cred-dir <dir>] [--json]
  cairn record list [--origin <url>] [--state-dir <dir>] [--json]
  cairn record inspect --id <id> [--state-dir <dir>] [--json]
  cairn record delete --id <id> [--state-dir <dir>] [--json]
`;

export type WritableLike = {
  write(chunk: string): unknown;
};

export type ReadableLike = {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type CredPlaceholderStyle = "template" | "uri";

export type RecordAction = "compile" | "list" | "inspect" | "delete";

export type RawRecordedStep = {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  status?: number;
  responseBody?: string;
  actionKind?: SemanticActionKind;
  target?: string;
  value?: string | boolean;
  pageUrl?: string;
  elapsedMs?: number;
};

export type RecordTraceInput =
  | readonly CausalStepTrace[]
  | { traces: readonly CausalStepTrace[] }
  | { steps: readonly RawRecordedStep[] };

export type SecretRedactionAudit = {
  path: string;
  kind:
    | "header"
    | "cookie_stripped"
    | "query"
    | "body_json"
    | "body_form"
    | "literal_token"
    | "known_secret"
    | "malformed_cred_ref";
  ref?: string;
  key?: string;
};

export type RecordCompileOptions = {
  input?: RecordTraceInput;
  fromJson?: string;
  id?: string;
  name?: string;
  origin?: string;
  serviceName?: string;
  sourceEngine?: EngineKind;
  credStyle?: CredPlaceholderStyle;
  extraSensitiveHeaders?: readonly string[];
  extraSensitiveKeys?: readonly string[];
  knownSecrets?: readonly string[];
  save?: boolean;
  storeCreds?: boolean;
  stateDir?: string;
  credDir?: string;
  env?: NodeJS.ProcessEnv;
};

export type RecordCompileResult = {
  ok: true;
  action: "compile";
  id: string;
  name: string;
  origin: string;
  saved: boolean;
  version?: number;
  stepCount: number;
  inputParams: string[];
  credentialRefs: string[];
  redactionCount: number;
  redactions: SecretRedactionAudit[];
  credsStored: number;
  playbook: DistilledApiPlaybook;
  record?: CausalPlaybookRecordV2;
};

export type ParsedRecordArgs =
  | { kind: "help" }
  | { kind: "error"; message: string; json: boolean }
  | {
      kind: "command";
      action: RecordAction;
      fromJson?: string;
      id?: string;
      name?: string;
      origin?: string;
      serviceName?: string;
      credStyle: CredPlaceholderStyle;
      dryRun: boolean;
      storeCreds: boolean;
      stateDir?: string;
      credDir?: string;
      json: boolean;
    };

export type RunRecordCliOptions = {
  argv: readonly string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: ReadableLike;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
};

const VALIDATION_ERROR_CODES = new Set([
  "RECORD_INVALID_ARGUMENT",
  "RECORD_PAYLOAD_TOO_LARGE",
  "RECORD_EMPTY_TRACE",
  "RECORD_ZERO_PLAINTEXT_VIOLATION",
]);

const SAFE_PLAYBOOK_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;
const VALID_ACTION_KINDS = new Set<SemanticActionKind>([
  "click",
  "fill",
  "select",
  "check",
  "submit",
  "press",
  "scroll",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HEADER_NAMES = new Set(["cookie", "set-cookie"]);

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

const SENSITIVE_HEADER_RE =
  /(?:authorization|api[-_]?key|auth[-_]?token|csrf[-_]?token|xsrf[-_]?token|secret|password|passwd|session[-_]?token)/i;

// Keep aligned with causal-playbook-store.ts plus query/signature tokens.
const SENSITIVE_KEY_SET = new Set([
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "secret",
  "client_secret",
  "client-secret",
  "clientsecret",
  "api_key",
  "api-key",
  "apikey",
  "access_token",
  "access-token",
  "accesstoken",
  "refresh_token",
  "refresh-token",
  "refreshtoken",
  "id_token",
  "id-token",
  "idtoken",
  "auth_token",
  "auth-token",
  "authtoken",
  "csrf_token",
  "csrf-token",
  "csrftoken",
  "xsrf_token",
  "xsrf-token",
  "xsrftoken",
  "token",
  "private_key",
  "private-key",
  "privatekey",
  "pin",
  "cvv",
  "ssn",
  "credential",
  "credentials",
  "bearer",
  "sig",
  "signature",
  "x-amz-signature",
  "x_amz_signature",
  "x-amz-credential",
  "x_amz_credential",
  "x-amz-security-token",
  "x_amz_security_token",
  "session_token",
  "session-token",
]);

const SENSITIVE_KEY_RE =
  /^(?:password|passwd|passphrase|pwd|secret|client[-_]?secret|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|csrf[-_]?token|xsrf[-_]?token|session[-_]?token|token|private[-_]?key|pin|cvv|ssn|credential|credentials|bearer|sig|signature|x[-_]amz[-_](?:signature|credential|security[-_]token))$/i;

const EXTRACT_PLACEHOLDER_RE = /^\{\{extract:[A-Za-z0-9_.-]+\}\}$/;
const AUTH_SCHEME_PREFIX_RE = /^(Bearer|Basic|Token)\s+(.+)$/i;
const UNTYPED_FORM_RE =
  /^[A-Za-z0-9_.~%-]+=[^&\s]*(?:&[A-Za-z0-9_.~%-]+=[^&\s]*)*$/;

// Protected placeholders preserved verbatim (with style normalization for cred refs).
const PROTECTED_TOKEN_RE =
  /\{\{(?:cred|extract|input):[A-Za-z0-9_.-]{1,129}\}\}|cred:\/\/[A-Za-z0-9._-]{1,129}/g;

const CLOSED_CRED_TEMPLATE_RE = /\{\{cred:[^}]*\}\}/g;
const UNCLOSED_CRED_TEMPLATE_RE = /\{\{cred:[^\s"'&?#]*/g;
const CRED_URI_RE = /cred:\/\/[^\s"'&?#]*/g;

// Disjoint character classes avoid regex backtracking on long payloads.
const LITERAL_BEARER_RE = /\bBearer[ \t]+([^\s,;]+)/gi;
const LITERAL_BASIC_RE = /\bBasic[ \t]+([A-Za-z0-9+/]{6,}={0,2})(?=[\s,;]|$)/gi;
const LITERAL_JWT_RE =
  /(^|[^A-Za-z0-9])(eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_=-]+)?)(?![A-Za-z0-9_-])/g;
const LITERAL_GHP_RE = /(^|[^A-Za-z0-9])(gh[pousr]_[A-Za-z0-9_-]{4,})/g;
const LITERAL_SK_RE = /(^|[^A-Za-z0-9])(sk-[A-Za-z0-9_-]{4,})/g;
const LITERAL_AKIA_RE = /(^|[^A-Za-z0-9])(AKIA[0-9A-Z]{4,})/g;

const MARKER_PREFIX = "\u0000__CAIRN_REF_";
const MARKER_SUFFIX = "__\u0000";
const MARKER_RE = /\u0000__CAIRN_REF_(\d+)__\u0000/g;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertSafeId(id: string, label = "playbook id"): string {
  if (
    typeof id !== "string" ||
    !SAFE_PLAYBOOK_ID_RE.test(id) ||
    id === "." ||
    id === ".." ||
    id.includes("..")
  ) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `Invalid ${label} "${String(id)}": must match ${SAFE_PLAYBOOK_ID_RE.source} without path traversal`,
    );
  }
  return id;
}

function bridgePlaybookEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const cairnDir = env.CAIRN_LINUX_STATE_DIR?.trim();
  if (cairnDir) {
    return { ...env, EGO_LINUX_STATE_DIR: cairnDir };
  }
  return env;
}

function resolvePlaybookBaseDir(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (stateDir !== undefined && stateDir.trim() !== "") {
    return join(resolve(stateDir), "playbooks-api");
  }
  return resolveCausalPlaybookDir(bridgePlaybookEnv(env));
}

function sanitizeServicePart(raw: string, fallback = "service"): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

// CredentialStore forbids "." inside field names.
function sanitizeFieldPart(raw: string, fallback = "secret"): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 54);
  return cleaned || fallback;
}

function deriveServiceFromOrigin(origin: string, override?: string): string {
  if (override && override.trim()) {
    return sanitizeServicePart(override.trim(), "service");
  }
  try {
    const u = new URL(origin);
    return sanitizeServicePart(u.hostname.toLowerCase(), "service");
  } catch {
    return "service";
  }
}

function formatCredRef(
  service: string,
  field: string,
  style: CredPlaceholderStyle,
): string {
  return style === "uri"
    ? `cred://${service}.${field}`
    : `{{cred:${service}.${field}}}`;
}

function isValidCredPlaceholder(
  value: string,
): { service: string; field: string } | null {
  const parsed = parseCredentialRef(value);
  if (!parsed || parsed.field.includes(".")) return null;
  return parsed;
}

function isRedactedPlaceholderValue(
  rawValue: string,
  allowAuthScheme = false,
): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  let candidate = trimmed;
  if (allowAuthScheme) {
    const m = trimmed.match(AUTH_SCHEME_PREFIX_RE);
    if (m) candidate = m[2].trim();
  }
  if (EXTRACT_PLACEHOLDER_RE.test(candidate)) return true;
  return isValidCredPlaceholder(candidate) !== null;
}

function buildSensitiveHeaderSet(extra?: readonly string[]): Set<string> {
  const set = new Set(SENSITIVE_HEADER_NAMES);
  if (extra) {
    for (const h of extra) {
      const lower = String(h).trim().toLowerCase();
      if (lower) set.add(lower);
    }
  }
  return set;
}

function isSensitiveHeader(
  headerLower: string,
  sensitiveHeaders: ReadonlySet<string>,
): boolean {
  if (NON_SENSITIVE_HEADERS.has(headerLower)) return false;
  if (sensitiveHeaders.has(headerLower)) return true;
  return SENSITIVE_HEADER_RE.test(headerLower);
}

function buildSensitiveKeySet(extra?: readonly string[]): Set<string> {
  const set = new Set(SENSITIVE_KEY_SET);
  if (extra) {
    for (const k of extra) {
      const lower = String(k).trim().toLowerCase();
      if (lower) set.add(lower);
    }
  }
  return set;
}

function isSensitiveKey(
  key: string,
  sensitiveKeys: ReadonlySet<string>,
): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (sensitiveKeys.has(lower)) return true;
  return SENSITIVE_KEY_RE.test(lower);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function looksLikeBasicAuthBase64(token: string): boolean {
  try {
    const decoded = Buffer.from(token, "base64").toString("utf8");
    if (!decoded.includes(":")) return false;
    // Reject non-text binary noise that coincidentally contains ':'.
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code < 0x20 || code === 0x7f || code === 0xfffd) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function copySafeStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainRecord(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return out;
}

function sanitizeJsonClone(node: unknown): unknown {
  if (node === null || node === undefined) return node;
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonClone(item));
  }
  if (typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      out[k] = sanitizeJsonClone(v);
    }
    return out;
  }
  return node;
}

function normalizeActionCommand(raw: unknown): SemanticActionCommand {
  if (!isPlainRecord(raw)) {
    return { kind: "click", target: "" };
  }
  const kindRaw = typeof raw.kind === "string" ? raw.kind : "click";
  const kind: SemanticActionKind = VALID_ACTION_KINDS.has(
    kindRaw as SemanticActionKind,
  )
    ? (kindRaw as SemanticActionKind)
    : "click";
  const target = typeof raw.target === "string" ? raw.target : "";
  const out: SemanticActionCommand = { kind, target };
  if (typeof raw.value === "string" || typeof raw.value === "boolean") {
    out.value = raw.value;
  }
  if (typeof raw.key === "string") {
    out.key = raw.key;
  }
  return out;
}

function normalizeTapEvent(
  raw: unknown,
  defaultStepIndex: number,
  seqIndex: number,
): CausalApiTapEvent {
  if (!isPlainRecord(raw)) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      "triggered request entry must be an object",
    );
  }
  if (typeof raw.url !== "string" || raw.url.trim() === "") {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      "triggered request entry requires a non-empty url",
    );
  }
  const url = raw.url.trim();
  const method = (
    typeof raw.method === "string" && raw.method.trim() ? raw.method : "GET"
  )
    .trim()
    .toUpperCase();
  const headers = isPlainRecord(raw.requestHeaders)
    ? copySafeStringRecord(raw.requestHeaders)
    : undefined;
  const responseBodyPreview =
    typeof raw.responseBodyPreview === "string"
      ? raw.responseBodyPreview
      : undefined;
  let responseSchema = isPlainRecord(raw.responseSchema)
    ? (sanitizeJsonClone(raw.responseSchema) as Record<string, unknown>)
    : undefined;
  if (!responseSchema && responseBodyPreview) {
    const trimmedResp = responseBodyPreview.trim();
    if (trimmedResp.startsWith("{") || trimmedResp.startsWith("[")) {
      try {
        responseSchema = inferJsonSchema(JSON.parse(trimmedResp));
      } catch {
        // Non-JSON response preview has no inferred schema.
      }
    }
  }
  return {
    id:
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : `req_${seqIndex + 1}`,
    stepIndex:
      typeof raw.stepIndex === "number" && Number.isFinite(raw.stepIndex)
        ? raw.stepIndex
        : defaultStepIndex,
    method,
    url,
    normalizedUrlPattern:
      typeof raw.normalizedUrlPattern === "string" && raw.normalizedUrlPattern
        ? raw.normalizedUrlPattern
        : normalizeRestUrlPattern(url),
    ...(typeof raw.status === "number" && Number.isFinite(raw.status)
      ? { status: raw.status }
      : {}),
    ...(typeof raw.mime === "string" ? { mime: raw.mime } : {}),
    startedAtMs:
      typeof raw.startedAtMs === "number" && Number.isFinite(raw.startedAtMs)
        ? raw.startedAtMs
        : 0,
    latencyMs:
      typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs)
        ? raw.latencyMs
        : 0,
    ...(headers && Object.keys(headers).length > 0
      ? { requestHeaders: headers }
      : {}),
    ...(typeof raw.requestBody === "string"
      ? { requestBody: raw.requestBody }
      : {}),
    ...(responseBodyPreview !== undefined ? { responseBodyPreview } : {}),
    ...(responseSchema ? { responseSchema } : {}),
    isMutation:
      typeof raw.isMutation === "boolean"
        ? raw.isMutation
        : method === "POST" ||
          method === "PUT" ||
          method === "PATCH" ||
          method === "DELETE",
    ...(typeof raw.isGraphql === "boolean" ? { isGraphql: raw.isGraphql } : {}),
    ...(typeof raw.graphqlOperation === "string"
      ? { graphqlOperation: raw.graphqlOperation }
      : {}),
  };
}

function normalizeRawStepToTrace(raw: unknown, idx: number): CausalStepTrace {
  if (!isPlainRecord(raw)) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `steps[${idx}] must be an object`,
    );
  }
  if (typeof raw.method !== "string" || raw.method.trim() === "") {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `steps[${idx}].method must be a non-empty string`,
    );
  }
  if (typeof raw.url !== "string" || raw.url.trim() === "") {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `steps[${idx}].url must be a non-empty string`,
    );
  }
  const method = raw.method.trim().toUpperCase();
  const url = raw.url.trim();
  const elapsedMs =
    typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs)
      ? Math.max(0, raw.elapsedMs)
      : 0;
  const status =
    typeof raw.status === "number" && Number.isFinite(raw.status)
      ? raw.status
      : 200;
  const headers = isPlainRecord(raw.headers)
    ? copySafeStringRecord(raw.headers)
    : undefined;
  const responseBody =
    typeof raw.responseBody === "string" ? raw.responseBody : undefined;
  let responseSchema: Record<string, unknown> | undefined;
  if (responseBody) {
    const trimmedResp = responseBody.trim();
    if (trimmedResp.startsWith("{") || trimmedResp.startsWith("[")) {
      try {
        responseSchema = inferJsonSchema(JSON.parse(trimmedResp));
      } catch {
        // Non-JSON response preview has no inferred schema.
      }
    }
  }
  const actionKind: SemanticActionKind =
    typeof raw.actionKind === "string" &&
    VALID_ACTION_KINDS.has(raw.actionKind as SemanticActionKind)
      ? (raw.actionKind as SemanticActionKind)
      : raw.value !== undefined
        ? "fill"
        : "click";
  const pageUrl =
    typeof raw.pageUrl === "string" && raw.pageUrl.trim()
      ? raw.pageUrl.trim()
      : url;

  const event: CausalApiTapEvent = {
    id: `req_${idx + 1}`,
    stepIndex: idx,
    method,
    url,
    normalizedUrlPattern: normalizeRestUrlPattern(url),
    status,
    startedAtMs: 0,
    latencyMs: elapsedMs,
    ...(headers && Object.keys(headers).length > 0
      ? { requestHeaders: headers }
      : {}),
    ...(raw.body !== undefined ? { requestBody: String(raw.body) } : {}),
    ...(responseBody !== undefined
      ? { responseBodyPreview: responseBody }
      : {}),
    ...(responseSchema ? { responseSchema } : {}),
    isMutation:
      method === "POST" ||
      method === "PUT" ||
      method === "PATCH" ||
      method === "DELETE",
  };

  const action: SemanticActionCommand = {
    kind: actionKind,
    target: typeof raw.target === "string" ? raw.target : "",
    ...(typeof raw.value === "string" || typeof raw.value === "boolean"
      ? { value: raw.value }
      : {}),
  };

  return {
    stepIndex: idx,
    action,
    pageUrlBefore: pageUrl,
    pageUrlAfter: pageUrl,
    startedAtMs: 0,
    endedAtMs: elapsedMs,
    elapsedMs,
    outcomeOk: status < 400,
    triggeredRequests: [event],
  };
}

/**
 * Normalize array of `CausalStepTrace`, `{ traces }`, or `{ steps }` into
 * validated `CausalStepTrace[]` while stripping prototype-pollution keys.
 */
export function normalizeTraceInput(raw: unknown): CausalStepTrace[] {
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => normalizeCausalTraceItem(item, idx));
  }
  if (!isPlainRecord(raw)) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      "trace input must be an array of traces, { traces }, or { steps }",
    );
  }
  if ("traces" in raw) {
    if (!Array.isArray(raw.traces)) {
      throw egoError(
        "RECORD_INVALID_ARGUMENT",
        "trace input .traces must be an array",
      );
    }
    return raw.traces.map((item, idx) => normalizeCausalTraceItem(item, idx));
  }
  if ("steps" in raw) {
    if (!Array.isArray(raw.steps)) {
      throw egoError(
        "RECORD_INVALID_ARGUMENT",
        "trace input .steps must be an array",
      );
    }
    return raw.steps.map((item, idx) => normalizeRawStepToTrace(item, idx));
  }
  throw egoError(
    "RECORD_INVALID_ARGUMENT",
    "trace input must be an array of traces, { traces }, or { steps }",
  );
}

function normalizeCausalTraceItem(raw: unknown, idx: number): CausalStepTrace {
  if (!isPlainRecord(raw)) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `traces[${idx}] must be an object`,
    );
  }
  const stepIndex =
    typeof raw.stepIndex === "number" && Number.isFinite(raw.stepIndex)
      ? raw.stepIndex
      : idx;
  if (!Array.isArray(raw.triggeredRequests)) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `traces[${idx}].triggeredRequests must be an array`,
    );
  }
  const pageUrlBefore =
    typeof raw.pageUrlBefore === "string" ? raw.pageUrlBefore : "";
  const pageUrlAfter =
    typeof raw.pageUrlAfter === "string" ? raw.pageUrlAfter : pageUrlBefore;
  const startedAtMs =
    typeof raw.startedAtMs === "number" && Number.isFinite(raw.startedAtMs)
      ? raw.startedAtMs
      : 0;
  const endedAtMs =
    typeof raw.endedAtMs === "number" && Number.isFinite(raw.endedAtMs)
      ? raw.endedAtMs
      : startedAtMs;
  const elapsedMs =
    typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs)
      ? Math.max(0, raw.elapsedMs)
      : Math.max(0, endedAtMs - startedAtMs);
  const inferredInputValues = isPlainRecord(raw.inferredInputValues)
    ? copySafeStringRecord(raw.inferredInputValues)
    : undefined;

  return {
    stepIndex,
    action: normalizeActionCommand(raw.action),
    pageUrlBefore,
    pageUrlAfter,
    startedAtMs,
    endedAtMs,
    elapsedMs,
    outcomeOk: typeof raw.outcomeOk === "boolean" ? raw.outcomeOk : true,
    triggeredRequests: raw.triggeredRequests.map((req, rIdx) =>
      normalizeTapEvent(req, stepIndex, rIdx),
    ),
    ...(inferredInputValues && Object.keys(inferredInputValues).length > 0
      ? { inferredInputValues }
      : {}),
  };
}

type SecretHandle = {
  ref: string;
  service: string;
  field: string;
  value: string;
};

class SecretRedactorContext {
  readonly service: string;
  readonly credStyle: CredPlaceholderStyle;
  readonly sensitiveHeaders: ReadonlySet<string>;
  readonly sensitiveKeys: ReadonlySet<string>;
  readonly knownSecretsLong: readonly string[];
  readonly knownSecretsShort: readonly string[];
  readonly redactions: SecretRedactionAudit[] = [];
  readonly extractedSecrets = new Map<
    string,
    { service: string; field: string; value: string }
  >();
  readonly referencedCreds = new Set<string>();

  private readonly shaToHandle = new Map<string, SecretHandle>();
  private readonly usedFieldToSha = new Map<string, string>();
  private readonly markerRefs: string[] = [];

  constructor(
    playbook: DistilledApiPlaybook,
    opts?: {
      serviceName?: string;
      credStyle?: CredPlaceholderStyle;
      extraSensitiveHeaders?: readonly string[];
      extraSensitiveKeys?: readonly string[];
      knownSecrets?: readonly string[];
    },
  ) {
    this.service = deriveServiceFromOrigin(playbook.origin, opts?.serviceName);
    this.credStyle = opts?.credStyle ?? "template";
    this.sensitiveHeaders = buildSensitiveHeaderSet(
      opts?.extraSensitiveHeaders,
    );
    this.sensitiveKeys = buildSensitiveKeySet(opts?.extraSensitiveKeys);

    const uniqueSecrets = new Set<string>();
    for (const s of opts?.knownSecrets ?? []) {
      if (typeof s === "string" && s.length >= 3) {
        uniqueSecrets.add(s);
      }
    }
    const sorted = Array.from(uniqueSecrets).sort(
      (a, b) => b.length - a.length || a.localeCompare(b),
    );
    this.knownSecretsLong = sorted.filter(
      (s) => Buffer.byteLength(s, "utf8") >= 8,
    );
    this.knownSecretsShort = sorted.filter(
      (s) => Buffer.byteLength(s, "utf8") < 8,
    );

    this.seedExistingRefs(playbook);
  }

  private seedExistingRefs(playbook: DistilledApiPlaybook): void {
    const scan = (node: unknown): void => {
      if (typeof node === "string") {
        PROTECTED_TOKEN_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = PROTECTED_TOKEN_RE.exec(node)) !== null) {
          const parsed = isValidCredPlaceholder(m[0]);
          if (
            parsed &&
            parsed.service === this.service &&
            !this.usedFieldToSha.has(parsed.field)
          ) {
            this.usedFieldToSha.set(parsed.field, `existing:${parsed.field}`);
          }
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) scan(item);
        return;
      }
      if (node !== null && typeof node === "object") {
        for (const v of Object.values(node as Record<string, unknown>)) scan(v);
      }
    };
    scan(playbook);
  }

  allocateRef(secretValue: string, fieldHint: string): string {
    const hash = createHash("sha256").update(secretValue, "utf8").digest("hex");
    const existing = this.shaToHandle.get(hash);
    if (existing) {
      this.referencedCreds.add(existing.ref);
      return existing.ref;
    }

    const baseField = sanitizeFieldPart(fieldHint, "secret");
    let chosenField = baseField;
    const owner = this.usedFieldToSha.get(chosenField);
    if (owner !== undefined && owner !== hash) {
      chosenField = `${baseField.slice(0, 45)}_${hash.slice(0, 8)}`;
      let suffix = 2;
      while (
        this.usedFieldToSha.has(chosenField) &&
        this.usedFieldToSha.get(chosenField) !== hash
      ) {
        chosenField = `${baseField.slice(0, 40)}_${hash.slice(0, 8)}_${suffix}`;
        suffix += 1;
      }
    }

    this.usedFieldToSha.set(chosenField, hash);
    const ref = formatCredRef(this.service, chosenField, this.credStyle);
    const handle: SecretHandle = {
      ref,
      service: this.service,
      field: chosenField,
      value: secretValue,
    };
    this.shaToHandle.set(hash, handle);
    this.extractedSecrets.set(ref, {
      service: this.service,
      field: chosenField,
      value: secretValue,
    });
    this.referencedCreds.add(ref);
    return ref;
  }

  normalizeProtectedToken(token: string): string {
    const parsed = isValidCredPlaceholder(token);
    if (!parsed) return token;
    const formatted = formatCredRef(
      parsed.service,
      parsed.field,
      this.credStyle,
    );
    this.referencedCreds.add(formatted);
    return formatted;
  }

  private pushMarker(ref: string): string {
    const idx = this.markerRefs.length;
    this.markerRefs.push(ref);
    return `${MARKER_PREFIX}${idx}${MARKER_SUFFIX}`;
  }

  private expandMarkers(text: string): string {
    if (!text.includes(MARKER_PREFIX)) return text;
    MARKER_RE.lastIndex = 0;
    return text.replace(
      MARKER_RE,
      (_m, idxStr: string) => this.markerRefs[Number(idxStr)] ?? "",
    );
  }

  private replaceAroundMarkers(
    text: string,
    transform: (chunk: string) => string,
  ): string {
    if (!text.includes(MARKER_PREFIX)) return transform(text);
    MARKER_RE.lastIndex = 0;
    let out = "";
    let cursor = 0;
    let m: RegExpExecArray | null;
    while ((m = MARKER_RE.exec(text)) !== null) {
      if (m.index > cursor) {
        out += transform(text.slice(cursor, m.index));
      }
      out += m[0];
      cursor = m.index + m[0].length;
    }
    if (cursor < text.length) {
      out += transform(text.slice(cursor));
    }
    return out;
  }

  scrubString(text: string, path: string): string {
    if (!text) return text;
    // Tokenize protected placeholders first so knownSecrets cannot corrupt them.
    let out = "";
    let cursor = 0;
    PROTECTED_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PROTECTED_TOKEN_RE.exec(text)) !== null) {
      const token = m[0];
      const isProtected =
        EXTRACT_PLACEHOLDER_RE.test(token) ||
        token.startsWith("{{input:") ||
        isValidCredPlaceholder(token) !== null;
      if (!isProtected) continue;
      if (m.index > cursor) {
        out += this.scrubUnprotectedChunk(text.slice(cursor, m.index), path);
      }
      out += this.normalizeProtectedToken(token);
      cursor = m.index + token.length;
    }
    if (cursor < text.length) {
      out += this.scrubUnprotectedChunk(text.slice(cursor), path);
    }
    return out;
  }

  private scrubUnprotectedChunk(chunk: string, path: string): string {
    let working = chunk;

    // 1. Closed-but-invalid {{cred:...}} refs
    working = this.replaceAroundMarkers(working, (seg) => {
      CLOSED_CRED_TEMPLATE_RE.lastIndex = 0;
      return seg.replace(CLOSED_CRED_TEMPLATE_RE, (m) => {
        const ref = this.allocateRef(m, "malformed_cred_ref");
        this.redactions.push({ path, kind: "malformed_cred_ref", ref });
        return this.pushMarker(ref);
      });
    });

    // 2. Unclosed {{cred: refs
    working = this.replaceAroundMarkers(working, (seg) => {
      UNCLOSED_CRED_TEMPLATE_RE.lastIndex = 0;
      return seg.replace(UNCLOSED_CRED_TEMPLATE_RE, (m) => {
        const ref = this.allocateRef(m, "malformed_cred_ref");
        this.redactions.push({ path, kind: "malformed_cred_ref", ref });
        return this.pushMarker(ref);
      });
    });

    // 3. Invalid cred:// refs
    working = this.replaceAroundMarkers(working, (seg) => {
      CRED_URI_RE.lastIndex = 0;
      return seg.replace(CRED_URI_RE, (m) => {
        if (isValidCredPlaceholder(m) !== null) return m;
        const ref = this.allocateRef(m, "malformed_cred_ref");
        this.redactions.push({ path, kind: "malformed_cred_ref", ref });
        return this.pushMarker(ref);
      });
    });

    // 4. Known secrets (raw, single/double percent-encoded, base64, hex)
    if (this.knownSecretsLong.length > 0) {
      const sentinel = `__CAIRN_KS_${randomBytes(6).toString("hex")}__`;
      for (const secret of this.knownSecretsLong) {
        working = this.replaceAroundMarkers(working, (seg) => {
          const replaced = redactSecretValues(seg, [secret], sentinel);
          if (replaced === seg) return seg;
          const ref = this.allocateRef(secret, "known_secret");
          const parts = replaced.split(sentinel);
          let rebuilt = parts[0];
          for (let i = 1; i < parts.length; i += 1) {
            this.redactions.push({ path, kind: "known_secret", ref });
            rebuilt += this.pushMarker(ref) + parts[i];
          }
          return rebuilt;
        });
      }
    }

    if (this.knownSecretsShort.length > 0) {
      for (const secret of this.knownSecretsShort) {
        const variants = new Set([
          secret,
          encodeURIComponent(secret),
          encodeURIComponent(encodeURIComponent(secret)),
        ]);
        for (const variant of variants) {
          if (variant.length < 3) continue;
          working = this.replaceAroundMarkers(working, (seg) => {
            if (!seg.includes(variant)) return seg;
            const ref = this.allocateRef(secret, "known_secret");
            const parts = seg.split(variant);
            let rebuilt = parts[0];
            for (let i = 1; i < parts.length; i += 1) {
              this.redactions.push({ path, kind: "known_secret", ref });
              rebuilt += this.pushMarker(ref) + parts[i];
            }
            return rebuilt;
          });
        }
      }
    }

    // 5. Literal Bearer <token>
    working = this.replaceAroundMarkers(working, (seg) => {
      LITERAL_BEARER_RE.lastIndex = 0;
      return seg.replace(LITERAL_BEARER_RE, (full, arg: string) => {
        if (isRedactedPlaceholderValue(arg, false)) return full;
        const ref = this.allocateRef(arg, "bearer_token");
        this.redactions.push({ path, kind: "literal_token", ref });
        return `Bearer ${this.pushMarker(ref)}`;
      });
    });

    // 6. Literal Basic <base64(user:pass)>
    working = this.replaceAroundMarkers(working, (seg) => {
      LITERAL_BASIC_RE.lastIndex = 0;
      return seg.replace(LITERAL_BASIC_RE, (full, arg: string) => {
        if (!looksLikeBasicAuthBase64(arg)) return full;
        const ref = this.allocateRef(arg, "basic_auth");
        this.redactions.push({ path, kind: "literal_token", ref });
        return `Basic ${this.pushMarker(ref)}`;
      });
    });

    // 7. Literal JWT / GitHub / sk- / AKIA tokens
    const literalSpecs: Array<[RegExp, string]> = [
      [LITERAL_JWT_RE, "jwt_token"],
      [LITERAL_GHP_RE, "github_token"],
      [LITERAL_SK_RE, "api_key"],
      [LITERAL_AKIA_RE, "aws_access_key"],
    ];
    for (const [regex, hint] of literalSpecs) {
      working = this.replaceAroundMarkers(working, (seg) => {
        regex.lastIndex = 0;
        return seg.replace(regex, (_full, prefix: string, tok: string) => {
          const ref = this.allocateRef(tok, hint);
          this.redactions.push({ path, kind: "literal_token", ref });
          return `${prefix}${this.pushMarker(ref)}`;
        });
      });
    }

    return this.expandMarkers(working);
  }
}

function redactHeaderValue(
  ctx: SecretRedactorContext,
  lowerKey: string,
  rawVal: string,
  path: string,
): string {
  if (
    ctx.sensitiveHeaders &&
    isSensitiveHeader(lowerKey, ctx.sensitiveHeaders)
  ) {
    const trimmed = rawVal.trim();
    const schemeMatch = trimmed.match(AUTH_SCHEME_PREFIX_RE);
    if (schemeMatch) {
      const scheme = schemeMatch[1];
      const arg = schemeMatch[2].trim();
      if (EXTRACT_PLACEHOLDER_RE.test(arg)) return `${scheme} ${arg}`;
      const existingCred = isValidCredPlaceholder(arg);
      if (existingCred) {
        return `${scheme} ${ctx.normalizeProtectedToken(arg)}`;
      }
      const ref = ctx.allocateRef(arg, lowerKey);
      ctx.redactions.push({ path, kind: "header", ref, key: lowerKey });
      return `${scheme} ${ref}`;
    }

    if (EXTRACT_PLACEHOLDER_RE.test(trimmed)) return trimmed;
    if (isValidCredPlaceholder(trimmed) !== null) {
      return ctx.normalizeProtectedToken(trimmed);
    }

    const ref = ctx.allocateRef(rawVal, lowerKey);
    ctx.redactions.push({ path, kind: "header", ref, key: lowerKey });
    return ref;
  }

  return ctx.scrubString(rawVal, path);
}

function redactUrlTemplate(
  ctx: SecretRedactorContext,
  urlTemplate: string,
  stepLabel: string,
): string {
  const hashIdx = urlTemplate.indexOf("#");
  const withoutHash =
    hashIdx === -1 ? urlTemplate : urlTemplate.slice(0, hashIdx);
  const hashPart = hashIdx === -1 ? "" : urlTemplate.slice(hashIdx + 1);

  const qIdx = withoutHash.indexOf("?");
  const basePart = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx);
  const queryPart = qIdx === -1 ? null : withoutHash.slice(qIdx + 1);

  const scrubbedBase = ctx.scrubString(basePart, `${stepLabel}.urlTemplate`);

  let scrubbedQuery: string | null = null;
  if (queryPart !== null) {
    if (queryPart === "") {
      scrubbedQuery = "";
    } else {
      const pairs = queryPart.split("&");
      const outPairs: string[] = [];
      for (const pair of pairs) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx === -1) {
          const decodedKey = safeDecodeURIComponent(pair);
          if (isSensitiveKey(decodedKey, ctx.sensitiveKeys)) {
            const ref = ctx.allocateRef("", decodedKey);
            ctx.redactions.push({
              path: `${stepLabel}.urlTemplate?${decodedKey}`,
              kind: "query",
              ref,
              key: decodedKey,
            });
            outPairs.push(`${pair}=${ref}`);
          } else {
            outPairs.push(ctx.scrubString(pair, `${stepLabel}.urlTemplate`));
          }
          continue;
        }

        const rawKey = pair.slice(0, eqIdx);
        const rawVal = pair.slice(eqIdx + 1);
        const key = safeDecodeURIComponent(rawKey);
        const decodedVal = safeDecodeURIComponent(rawVal);
        const qPath = `${stepLabel}.urlTemplate?${key}`;

        if (isSensitiveKey(key, ctx.sensitiveKeys)) {
          if (isRedactedPlaceholderValue(decodedVal, true)) {
            outPairs.push(`${rawKey}=${ctx.scrubString(rawVal, qPath)}`);
            continue;
          }
          const ref = ctx.allocateRef(decodedVal, key);
          ctx.redactions.push({ path: qPath, kind: "query", ref, key });
          outPairs.push(`${rawKey}=${ref}`);
        } else {
          const scrubbedRaw = ctx.scrubString(rawVal, qPath);
          if (scrubbedRaw === rawVal && decodedVal !== rawVal) {
            const before = ctx.redactions.length;
            const scrubbedDecoded = ctx.scrubString(decodedVal, qPath);
            if (ctx.redactions.length > before) {
              outPairs.push(`${rawKey}=${scrubbedDecoded}`);
              continue;
            }
          }
          outPairs.push(`${rawKey}=${scrubbedRaw}`);
        }
      }
      scrubbedQuery = outPairs.join("&");
    }
  }

  let rebuilt =
    scrubbedQuery !== null ? `${scrubbedBase}?${scrubbedQuery}` : scrubbedBase;
  if (hashIdx !== -1) {
    const scrubbedHash = ctx.scrubString(hashPart, `${stepLabel}.urlTemplate#`);
    rebuilt += `#${scrubbedHash}`;
  }
  return rebuilt;
}

function redactJsonBodyNode(
  ctx: SecretRedactorContext,
  node: unknown,
  keyHint: string,
  path: string,
): unknown {
  if (node === null || node === undefined) return node;
  if (Array.isArray(node)) {
    return node.map((item, idx) =>
      redactJsonBodyNode(ctx, item, keyHint, `${path}[${idx}]`),
    );
  }
  if (typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      out[k] = redactJsonBodyNode(ctx, v, k, `${path}.${k}`);
    }
    return out;
  }

  if (keyHint && isSensitiveKey(keyHint, ctx.sensitiveKeys)) {
    if (typeof node === "string") {
      if (isRedactedPlaceholderValue(node, true)) {
        return ctx.scrubString(node, path);
      }
      const ref = ctx.allocateRef(node, keyHint);
      ctx.redactions.push({ path, kind: "body_json", ref, key: keyHint });
      return ref;
    }
    if (typeof node === "number") {
      const ref = ctx.allocateRef(String(node), keyHint);
      ctx.redactions.push({ path, kind: "body_json", ref, key: keyHint });
      return ref;
    }
  }

  if (typeof node === "string") {
    return ctx.scrubString(node, path);
  }
  return node;
}

function redactFormBody(
  ctx: SecretRedactorContext,
  rawBody: string,
  stepLabel: string,
): string {
  const pairs = rawBody.split("&");
  const outPairs: string[] = [];
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) {
      outPairs.push(ctx.scrubString(pair, `${stepLabel}.bodyTemplate`));
      continue;
    }
    const rawKey = pair.slice(0, eqIdx);
    const rawVal = pair.slice(eqIdx + 1);
    const key = safeDecodeURIComponent(rawKey.replace(/\+/g, " "));
    const decodedVal = safeDecodeURIComponent(rawVal.replace(/\+/g, " "));
    const fPath = `${stepLabel}.bodyTemplate.${key}`;

    if (isSensitiveKey(key, ctx.sensitiveKeys)) {
      if (isRedactedPlaceholderValue(decodedVal, true)) {
        outPairs.push(`${rawKey}=${ctx.scrubString(rawVal, fPath)}`);
        continue;
      }
      const ref = ctx.allocateRef(decodedVal, key);
      ctx.redactions.push({ path: fPath, kind: "body_form", ref, key });
      outPairs.push(`${rawKey}=${ref}`);
    } else {
      outPairs.push(`${rawKey}=${ctx.scrubString(rawVal, fPath)}`);
    }
  }
  return outPairs.join("&");
}

function redactStepBody(
  ctx: SecretRedactorContext,
  bodyTemplate: string,
  contentType: string,
  stepLabel: string,
): string {
  if (!bodyTemplate) return bodyTemplate;
  const trimmed = bodyTemplate.trim();
  const ctLower = contentType.toLowerCase();

  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    ctLower.includes("json")
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      const beforeCount = ctx.redactions.length;
      const hasProto =
        trimmed.includes("__proto__") ||
        trimmed.includes("constructor") ||
        trimmed.includes("prototype");
      const redactedNode = redactJsonBodyNode(
        ctx,
        parsed,
        "",
        `${stepLabel}.bodyTemplate`,
      );
      const serialized = JSON.stringify(redactedNode);
      if (ctx.redactions.length === beforeCount && !hasProto) {
        // Keep exact formatting when nothing changed, unless credStyle normalized a ref.
        return ctx.scrubString(bodyTemplate, `${stepLabel}.bodyTemplate`);
      }
      return serialized;
    } catch {
      // Invalid JSON falls through to raw/form redaction.
    }
  }

  if (
    ctLower.includes("application/x-www-form-urlencoded") ||
    UNTYPED_FORM_RE.test(trimmed)
  ) {
    return redactFormBody(ctx, bodyTemplate, stepLabel);
  }

  return ctx.scrubString(bodyTemplate, `${stepLabel}.bodyTemplate`);
}

function scrubGenericTree(
  ctx: SecretRedactorContext,
  node: unknown,
  path: string,
): unknown {
  if (typeof node === "string") {
    return ctx.scrubString(node, path);
  }
  if (Array.isArray(node)) {
    return node.map((item, idx) =>
      scrubGenericTree(ctx, item, `${path}[${idx}]`),
    );
  }
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      out[k] = scrubGenericTree(ctx, v, `${path}.${k}`);
    }
    return out;
  }
  return node;
}

/**
 * Post-distillation linear scrubber closing literal tokens, untyped form
 * bodies, numeric sensitive JSON leaves, malformed/unclosed `{{cred:` refs,
 * padded cookie headers, and caller-supplied `knownSecrets`.
 */
export function redactPlaybookSecrets(
  playbook: DistilledApiPlaybook,
  opts: {
    serviceName?: string;
    credStyle?: CredPlaceholderStyle;
    extraSensitiveHeaders?: readonly string[];
    extraSensitiveKeys?: readonly string[];
    knownSecrets?: readonly string[];
  } = {},
): {
  playbook: DistilledApiPlaybook;
  redactions: SecretRedactionAudit[];
  extractedSecrets: ReadonlyMap<
    string,
    { service: string; field: string; value: string }
  >;
} {
  const cloned = sanitizeJsonClone(
    structuredClone(playbook),
  ) as DistilledApiPlaybook;
  const ctx = new SecretRedactorContext(cloned, opts);

  cloned.name = ctx.scrubString(String(cloned.name ?? ""), "playbook.name");
  cloned.origin = ctx.scrubString(
    String(cloned.origin ?? ""),
    "playbook.origin",
  );
  if (typeof cloned.id === "string") {
    const scrubbedId = ctx.scrubString(cloned.id, "playbook.id");
    if (scrubbedId !== cloned.id) {
      // Id must remain filesystem-safe without '{{cred:...}}' braces.
      cloned.id = "redacted-playbook";
    }
  }
  cloned.inputParams = (cloned.inputParams ?? []).map((p, idx) =>
    ctx.scrubString(String(p), `playbook.inputParams[${idx}]`),
  );

  // Normalize any pre-existing valid credentialRefs and scrub malformed ones.
  for (let i = 0; i < (cloned.credentialRefs ?? []).length; i += 1) {
    const rawRef = String(cloned.credentialRefs[i]);
    if (isValidCredPlaceholder(rawRef)) {
      ctx.normalizeProtectedToken(rawRef);
    } else {
      const ref = ctx.allocateRef(rawRef, "malformed_cred_ref");
      ctx.redactions.push({
        path: `playbook.credentialRefs[${i}]`,
        kind: "malformed_cred_ref",
        ref,
      });
    }
  }

  cloned.steps = (cloned.steps ?? []).map((step, i): DistilledApiStep => {
    const stepLabel = step.id || `step_${i + 1}`;
    const cleanHeaders: Record<string, string> = {};

    for (const [rawKey, rawVal] of Object.entries(step.headersTemplate ?? {})) {
      if (FORBIDDEN_PROTO_KEYS.has(rawKey)) continue;
      const lowerKey = rawKey.trim().toLowerCase();
      const hPath = `${stepLabel}.headersTemplate.${rawKey}`;
      if (FORBIDDEN_HEADER_NAMES.has(lowerKey)) {
        ctx.redactions.push({
          path: hPath,
          kind: "cookie_stripped",
          key: lowerKey,
        });
        continue;
      }
      cleanHeaders[lowerKey] = redactHeaderValue(
        ctx,
        lowerKey,
        String(rawVal ?? ""),
        hPath,
      );
    }

    const urlTemplate = redactUrlTemplate(
      ctx,
      String(step.urlTemplate ?? ""),
      stepLabel,
    );
    const contentType = cleanHeaders["content-type"] ?? "";
    const bodyTemplate =
      step.bodyTemplate !== undefined
        ? redactStepBody(ctx, String(step.bodyTemplate), contentType, stepLabel)
        : undefined;

    const responseSchema =
      step.responseSchema !== undefined
        ? (scrubGenericTree(
            ctx,
            step.responseSchema,
            `${stepLabel}.responseSchema`,
          ) as Record<string, unknown>)
        : undefined;

    const extractors =
      step.extractors !== undefined
        ? step.extractors.map((ext, eIdx) => ({
            name: ctx.scrubString(
              String(ext.name ?? ""),
              `${stepLabel}.extractors[${eIdx}].name`,
            ),
            jsonPath: ctx.scrubString(
              String(ext.jsonPath ?? ""),
              `${stepLabel}.extractors[${eIdx}].jsonPath`,
            ),
          }))
        : undefined;

    return {
      ...step,
      id: ctx.scrubString(String(step.id ?? stepLabel), `${stepLabel}.id`),
      urlTemplate,
      headersTemplate: cleanHeaders,
      ...(bodyTemplate !== undefined ? { bodyTemplate } : {}),
      ...(responseSchema !== undefined ? { responseSchema } : {}),
      ...(extractors !== undefined ? { extractors } : {}),
    };
  });

  cloned.credentialRefs = Array.from(ctx.referencedCreds).sort();

  return {
    playbook: cloned,
    redactions: ctx.redactions,
    extractedSecrets: ctx.extractedSecrets,
  };
}

function collectPreDistillSecretsFromTraces(
  traces: readonly CausalStepTrace[],
  distilledSteps: readonly DistilledApiStep[],
  service: string,
  credStyle: CredPlaceholderStyle,
  extraSensitiveHeaders?: readonly string[],
  extraSensitiveKeys?: readonly string[],
): {
  traceCredMap: Map<string, { service: string; field: string; value: string }>;
  knownSecretsFromTraces: string[];
} {
  const sensitiveHeaders = buildSensitiveHeaderSet(extraSensitiveHeaders);
  const sensitiveKeys = buildSensitiveKeySet(extraSensitiveKeys);
  const traceCredMap = new Map<
    string,
    { service: string; field: string; value: string }
  >();
  const knownSet = new Set<string>();

  const nonNoiseReqs: CausalApiTapEvent[] = [];
  for (const t of traces) {
    for (const r of t.triggeredRequests) {
      if (!isNoiseRequest(r)) nonNoiseReqs.push(r);
    }
  }

  const recordMatch = (
    templateVal: string | undefined,
    rawVal: string,
  ): void => {
    if (!rawVal || !templateVal) return;
    const parsed = isValidCredPlaceholder(templateVal.trim());
    if (!parsed) return;
    if (Buffer.byteLength(rawVal, "utf8") >= 8) {
      knownSet.add(rawVal);
    }
    const ref = formatCredRef(parsed.service, parsed.field, credStyle);
    if (!traceCredMap.has(ref)) {
      traceCredMap.set(ref, {
        service: parsed.service,
        field: parsed.field,
        value: rawVal,
      });
    }
  };

  const count = Math.min(nonNoiseReqs.length, distilledSteps.length);
  for (let i = 0; i < count; i += 1) {
    const req = nonNoiseReqs[i];
    const step = distilledSteps[i];

    for (const [rawK, rawV] of Object.entries(req.requestHeaders ?? {})) {
      const lowerK = rawK.trim().toLowerCase();
      if (
        !FORBIDDEN_HEADER_NAMES.has(lowerK) &&
        isSensitiveHeader(lowerK, sensitiveHeaders)
      ) {
        recordMatch(step.headersTemplate?.[lowerK], String(rawV));
      }
    }

    try {
      const reqUrl = new URL(req.url);
      const qStr = step.urlTemplate.includes("?")
        ? step.urlTemplate
            .slice(step.urlTemplate.indexOf("?") + 1)
            .split("#")[0]
        : "";
      const tplParams = new URLSearchParams(qStr);
      for (const [qk, qv] of reqUrl.searchParams.entries()) {
        if (isSensitiveKey(qk, sensitiveKeys)) {
          recordMatch(tplParams.get(qk) ?? undefined, qv);
        }
      }
    } catch {
      // Ignore malformed raw URL during pre-distill credential harvest.
    }

    if (req.requestBody && step.bodyTemplate) {
      const trimmedReq = req.requestBody.trim();
      const trimmedTpl = step.bodyTemplate.trim();
      if (trimmedReq.startsWith("{") || trimmedReq.startsWith("[")) {
        try {
          const reqJson = JSON.parse(trimmedReq);
          const tplJson = JSON.parse(trimmedTpl);
          const walk = (rNode: unknown, tNode: unknown, keyHint: string) => {
            if (Array.isArray(rNode) && Array.isArray(tNode)) {
              for (let j = 0; j < rNode.length; j += 1) {
                walk(rNode[j], tNode[j], keyHint);
              }
              return;
            }
            if (isPlainRecord(rNode) && isPlainRecord(tNode)) {
              for (const [k, v] of Object.entries(rNode)) {
                walk(v, tNode[k], k);
              }
              return;
            }
            if (
              keyHint &&
              isSensitiveKey(keyHint, sensitiveKeys) &&
              (typeof rNode === "string" || typeof rNode === "number")
            ) {
              recordMatch(
                typeof tNode === "string" ? tNode : undefined,
                String(rNode),
              );
            }
          };
          walk(reqJson, tplJson, "");
        } catch {
          // Ignore non-JSON body.
        }
      } else {
        const reqParams = new URLSearchParams(trimmedReq);
        const tplParams = new URLSearchParams(trimmedTpl);
        for (const [fk, fv] of reqParams.entries()) {
          if (isSensitiveKey(fk, sensitiveKeys)) {
            recordMatch(tplParams.get(fk) ?? undefined, fv);
          }
        }
      }
    }
  }

  // Also ensure any cred ref produced by distillApiPlaybook has valid field.
  for (const ref of traceCredMap.keys()) {
    const parsed = parseCredentialRef(ref);
    if (!parsed && service) {
      traceCredMap.delete(ref);
    }
  }

  return {
    traceCredMap,
    knownSecretsFromTraces: Array.from(knownSet),
  };
}

async function readBoundedTraceFile(filePath: string): Promise<unknown> {
  const resolved = resolve(filePath);
  const st = await lstat(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      "trace input path must be a regular non-symlink file",
    );
  }
  if (st.size > MAX_RECORD_TRACE_BYTES) {
    throw egoError(
      "RECORD_PAYLOAD_TOO_LARGE",
      "trace JSON exceeds 8 MiB limit",
    );
  }
  const buf = await readFile(resolved);
  if (buf.byteLength > MAX_RECORD_TRACE_BYTES) {
    throw egoError(
      "RECORD_PAYLOAD_TOO_LARGE",
      "trace JSON exceeds 8 MiB limit",
    );
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      "trace input file is not valid JSON",
    );
  }
}

async function readBoundedStdin(
  stream: ReadableLike,
  maxBytes: number,
): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    let totalBytes = 0;
    let data = "";
    let failed = false;
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      if (failed) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > maxBytes) {
        failed = true;
        reject(
          egoError(
            "RECORD_PAYLOAD_TOO_LARGE",
            "trace JSON stdin exceeds 8 MiB limit",
          ),
        );
        return;
      }
      data += chunk;
    });
    stream.on("end", () => {
      if (!failed) resolvePromise(data);
    });
    stream.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

/**
 * Compile recorded trace JSON into a zero-plaintext `DistilledApiPlaybook`,
 * optionally persisting it via `CausalPlaybookStoreV2` and storing extracted
 * secrets via `CredentialStore`.
 */
export async function compileRecordedPlaybook(
  options: RecordCompileOptions,
): Promise<RecordCompileResult> {
  const credStyle = options.credStyle ?? "template";
  if (credStyle !== "template" && credStyle !== "uri") {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      `invalid credStyle "${String(credStyle)}": expected "template" or "uri"`,
    );
  }
  if (options.id !== undefined) {
    assertSafeId(options.id);
  }

  let rawInput: unknown;
  if (options.input !== undefined) {
    rawInput = options.input;
  } else if (options.fromJson !== undefined) {
    rawInput = await readBoundedTraceFile(options.fromJson);
  } else {
    throw egoError(
      "RECORD_INVALID_ARGUMENT",
      "either input or fromJson must be provided",
    );
  }

  const traces = normalizeTraceInput(rawInput);
  if (traces.length === 0) {
    throw egoError(
      "RECORD_EMPTY_TRACE",
      "recorded trace input contains no steps",
    );
  }

  const distilled = distillApiPlaybook(traces, {
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
    ...(options.serviceName !== undefined
      ? { serviceName: options.serviceName }
      : {}),
    ...(options.sourceEngine !== undefined
      ? { sourceEngine: options.sourceEngine }
      : {}),
    ...(options.extraSensitiveHeaders !== undefined
      ? { extraSensitiveHeaders: options.extraSensitiveHeaders }
      : {}),
    ...(options.extraSensitiveKeys !== undefined
      ? { extraSensitiveJsonKeys: options.extraSensitiveKeys }
      : {}),
  });

  if (distilled.steps.length === 0) {
    throw egoError(
      "RECORD_EMPTY_TRACE",
      "no non-noise API steps distilled from trace",
    );
  }

  const preHarvest = collectPreDistillSecretsFromTraces(
    traces,
    distilled.steps,
    deriveServiceFromOrigin(distilled.origin, options.serviceName),
    credStyle,
    options.extraSensitiveHeaders,
    options.extraSensitiveKeys,
  );

  const combinedKnownSecrets = [
    ...(options.knownSecrets ?? []),
    ...preHarvest.knownSecretsFromTraces,
  ];

  const redacted = redactPlaybookSecrets(distilled, {
    serviceName: options.serviceName,
    credStyle,
    extraSensitiveHeaders: options.extraSensitiveHeaders,
    extraSensitiveKeys: options.extraSensitiveKeys,
    knownSecrets: combinedKnownSecrets,
  });

  try {
    assertZeroPlaintextPlaybook(redacted.playbook);
  } catch (err) {
    throw egoError(
      "RECORD_ZERO_PLAINTEXT_VIOLATION",
      err instanceof Error ? err.message : String(err),
    );
  }

  let credsStored = 0;
  if (options.storeCreds === true) {
    const mergedCreds = new Map<
      string,
      { service: string; field: string; value: string }
    >();
    for (const [k, v] of preHarvest.traceCredMap) {
      mergedCreds.set(k, v);
    }
    for (const [k, v] of redacted.extractedSecrets) {
      mergedCreds.set(k, v);
    }
    const credOpts = {
      ...(options.credDir ? { stateDir: resolve(options.credDir) } : {}),
      ...(options.env ? { env: options.env } : {}),
    };
    for (const entry of mergedCreds.values()) {
      if (!entry.value || entry.field.includes(".")) continue;
      await setCredential(entry.service, entry.field, entry.value, credOpts);
      credsStored += 1;
    }
  }

  const shouldSave = options.save !== false;
  let record: CausalPlaybookRecordV2 | undefined;
  if (shouldSave) {
    const baseDir = resolvePlaybookBaseDir(options.stateDir, options.env);
    const store = new CausalPlaybookStoreV2({ baseDir });
    record = await store.save(redacted.playbook, { id: redacted.playbook.id });
  }

  return {
    ok: true,
    action: "compile",
    id: redacted.playbook.id,
    name: redacted.playbook.name,
    origin: redacted.playbook.origin,
    saved: shouldSave,
    ...(record ? { version: record.version } : {}),
    stepCount: redacted.playbook.steps.length,
    inputParams: [...redacted.playbook.inputParams],
    credentialRefs: [...redacted.playbook.credentialRefs],
    redactionCount: redacted.redactions.length,
    redactions: redacted.redactions,
    credsStored,
    playbook: redacted.playbook,
    ...(record ? { record } : {}),
  };
}

/** Parse CLI arguments for `cairn record`. */
export function parseRecordArgs(argv: readonly string[]): ParsedRecordArgs {
  const jsonRequested = argv.includes("--json");
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    return { kind: "help" };
  }

  const sub = argv[0];
  if (sub === "help") {
    return { kind: "help" };
  }
  if (
    sub !== "compile" &&
    sub !== "list" &&
    sub !== "inspect" &&
    sub !== "delete"
  ) {
    return {
      kind: "error",
      message: `unknown record subcommand "${sub}"`,
      json: jsonRequested,
    };
  }

  let fromJson: string | undefined;
  let id: string | undefined;
  let name: string | undefined;
  let origin: string | undefined;
  let serviceName: string | undefined;
  let credStyle: CredPlaceholderStyle = "template";
  let dryRun = false;
  let storeCreds = false;
  let stateDir: string | undefined;
  let credDir: string | undefined;
  let json = false;

  const args = argv.slice(1);
  const takeValue = (
    flag: string,
    inlineVal: string | undefined,
    index: number,
  ): { value: string; nextIndex: number } | { error: string } => {
    if (inlineVal !== undefined) {
      if (!inlineVal) return { error: `${flag} requires a value` };
      return { value: inlineVal, nextIndex: index };
    }
    if (index + 1 >= args.length || !args[index + 1]) {
      return { error: `${flag} requires a value` };
    }
    return { value: args[index + 1], nextIndex: index + 1 };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--dry-run") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--dry-run is only valid for record compile`,
          json: jsonRequested,
        };
      }
      dryRun = true;
      continue;
    }
    if (arg === "--store-creds") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--store-creds is only valid for record compile`,
          json: jsonRequested,
        };
      }
      storeCreds = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

    if (flag === "--from-json") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--from-json is only valid for record compile`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--from-json", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      fromJson = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--id") {
      if (sub === "list") {
        return {
          kind: "error",
          message: `--id is not valid for record list`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--id", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      id = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--name") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--name is only valid for record compile`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--name", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      name = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--origin") {
      if (sub !== "compile" && sub !== "list") {
        return {
          kind: "error",
          message: `--origin is only valid for record compile or list`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--origin", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      origin = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--service") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--service is only valid for record compile`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--service", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      serviceName = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--cred-style") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--cred-style is only valid for record compile`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--cred-style", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      if (res.value !== "template" && res.value !== "uri") {
        return {
          kind: "error",
          message: `invalid --cred-style "${res.value}": expected template or uri`,
          json: jsonRequested,
        };
      }
      credStyle = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--state-dir") {
      const res = takeValue("--state-dir", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      stateDir = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--cred-dir") {
      if (sub !== "compile") {
        return {
          kind: "error",
          message: `--cred-dir is only valid for record compile`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--cred-dir", inlineVal, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      credDir = res.value;
      i = res.nextIndex;
      continue;
    }

    return {
      kind: "error",
      message: `unknown or unexpected argument: ${arg}`,
      json: jsonRequested,
    };
  }

  if (sub === "compile" && !fromJson) {
    return {
      kind: "error",
      message: "record compile requires --from-json <path|->",
      json: jsonRequested,
    };
  }
  if ((sub === "inspect" || sub === "delete") && !id) {
    return {
      kind: "error",
      message: `record ${sub} requires --id <id>`,
      json: jsonRequested,
    };
  }

  return {
    kind: "command",
    action: sub,
    fromJson,
    id,
    name,
    origin,
    serviceName,
    credStyle,
    dryRun,
    storeCreds,
    stateDir,
    credDir,
    json,
  };
}

/** Execute `cairn record` CLI subcommands. */
export async function runRecordCli(
  options: RunRecordCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const parsed = parseRecordArgs(options.argv);

  if (parsed.kind === "help") {
    stdout.write(RECORD_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: "RECORD_INVALID_ARGUMENT", error: parsed.message })}\n`,
      );
    } else {
      stderr.write(`cairn record: ${parsed.message}\n`);
    }
    return 2;
  }

  try {
    if (parsed.action === "compile") {
      let inputFromStdin: unknown;
      if (parsed.fromJson === "-") {
        let rawText: string;
        if (options.stdinText !== undefined) {
          if (
            Buffer.byteLength(options.stdinText, "utf8") >
            MAX_RECORD_TRACE_BYTES
          ) {
            throw egoError(
              "RECORD_PAYLOAD_TOO_LARGE",
              "trace JSON stdin exceeds 8 MiB limit",
            );
          }
          rawText = options.stdinText;
        } else if (options.stdin) {
          rawText = await readBoundedStdin(
            options.stdin,
            MAX_RECORD_TRACE_BYTES,
          );
        } else {
          throw egoError(
            "RECORD_INVALID_ARGUMENT",
            "stdin is required when --from-json - is used",
          );
        }
        try {
          inputFromStdin = JSON.parse(rawText);
        } catch {
          throw egoError(
            "RECORD_INVALID_ARGUMENT",
            "trace input from stdin is not valid JSON",
          );
        }
      }

      const result = await compileRecordedPlaybook({
        ...(parsed.fromJson === "-"
          ? { input: inputFromStdin as RecordTraceInput }
          : { fromJson: parsed.fromJson }),
        ...(parsed.id !== undefined ? { id: parsed.id } : {}),
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.origin !== undefined ? { origin: parsed.origin } : {}),
        ...(parsed.serviceName !== undefined
          ? { serviceName: parsed.serviceName }
          : {}),
        credStyle: parsed.credStyle,
        save: !parsed.dryRun,
        storeCreds: parsed.storeCreds,
        ...(parsed.stateDir !== undefined ? { stateDir: parsed.stateDir } : {}),
        ...(parsed.credDir !== undefined ? { credDir: parsed.credDir } : {}),
        env,
      });

      if (parsed.json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write(
          `cairn record compile: id=${result.id} steps=${result.stepCount} redactions=${result.redactionCount} saved=${result.saved}\n`,
        );
      }
      return 0;
    }

    const baseDir = resolvePlaybookBaseDir(parsed.stateDir, env);
    const store = new CausalPlaybookStoreV2({ baseDir });

    if (parsed.action === "list") {
      const playbooks = await store.list(
        parsed.origin ? { origin: parsed.origin } : undefined,
      );
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "list", count: playbooks.length, playbooks })}\n`,
        );
      } else if (playbooks.length === 0) {
        stdout.write("cairn record list: 0 playbooks\n");
      } else {
        for (const p of playbooks) {
          stdout.write(
            `${p.id}\t${p.origin}\tsteps=${p.stepCount}\tv${p.version}\t${p.name}\n`,
          );
        }
      }
      return 0;
    }

    const safeId = assertSafeId(parsed.id ?? "");

    if (parsed.action === "inspect") {
      const record = await store.get(safeId);
      if (!record) {
        throw egoError("RECORD_NOT_FOUND", `playbook "${safeId}" not found`);
      }
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "inspect", id: record.id, record })}\n`,
        );
      } else {
        stdout.write(
          `cairn record inspect: id=${record.id} origin=${record.origin} version=${record.version} steps=${record.playbook.steps.length} creds=${record.playbook.credentialRefs.length}\n`,
        );
      }
      return 0;
    }

    const deleted = await store.delete(safeId);
    if (!deleted) {
      throw egoError("RECORD_NOT_FOUND", `playbook "${safeId}" not found`);
    }
    if (parsed.json) {
      stdout.write(
        `${JSON.stringify({ ok: true, action: "delete", id: safeId, deleted: true })}\n`,
      );
    } else {
      stdout.write(`cairn record delete: id=${safeId} deleted=true\n`);
    }
    return 0;
  } catch (error: unknown) {
    const errObj = error as { error_code?: unknown; message?: unknown };
    const errorCode =
      typeof errObj?.error_code === "string"
        ? errObj.error_code
        : "RECORD_FAILED";
    const safeMessage =
      typeof errObj?.message === "string"
        ? errObj.message
        : "record operation failed";
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: errorCode, error: safeMessage })}\n`,
      );
    } else {
      stderr.write(`cairn record (${errorCode}): ${safeMessage}\n`);
    }
    return VALIDATION_ERROR_CODES.has(errorCode) ? 2 : 1;
  }
}
