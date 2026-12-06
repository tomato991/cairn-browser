import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  stdin as processStdin,
  stdout as processStdout,
  stderr as processStderr,
} from "node:process";
import { egoError } from "./linux/task-spaces.js";
import { redactSecretValues } from "./security/action-policy.js";
import { isExecutableDownload } from "./security/policy.js";

export const EXPORT_FORMATS = ["html", "csv", "json", "md"] as const;
export const MAX_EXPORT_INPUT_BYTES = 8 * 1024 * 1024;
export const MAX_EXPORT_ROWS = 100_000;

export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export type WritableLike = {
  write(chunk: string): unknown;
};

export type ReadableLike = {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type ExportArtifactInput = {
  title?: string;
  columns?: readonly string[];
  rows: readonly Record<string, unknown>[];
  metadata?: Record<string, string | number | boolean>;
};

export type ExportArtifactOptions = {
  format: ExportFormat;
  title?: string;
  columns?: readonly string[];
  linkifyUrls?: boolean;
  allowNumericLiterals?: boolean;
  pretty?: boolean;
  bom?: boolean;
  exportedAt?: string;
  redactSecrets?: readonly string[];
};

export type ExportArtifactResult = {
  ok: true;
  format: ExportFormat;
  mimeType: string;
  content: string;
  rowCount: number;
  columnCount: number;
  columns: string[];
  bytes: number;
  sha256: string;
  formulasNeutralized: number;
  outPath?: string;
};

export type ParsedExportArgs =
  | { kind: "help" }
  | {
      kind: "error";
      message: string;
      errorCode: "EXPORT_INVALID_FORMAT" | "EXPORT_INVALID_ARGUMENT";
      json: boolean;
    }
  | {
      kind: "command";
      format: ExportFormat;
      fromJson?: string;
      outPath?: string;
      title?: string;
      columns?: string[];
      linkifyUrls: boolean;
      strictCsvNumbers: boolean;
      bom: boolean;
      compact: boolean;
      json: boolean;
    };

export type RunExportCliOptions = {
  argv: readonly string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: ReadableLike;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
};

export const EXPORT_USAGE = `cairn export --format <html|csv|json|md> [options]

Options:
  --format <fmt>        Output format: html, csv, json, md (required)
  --from-json <path|->  Read JSON input from file or stdin (default: stdin)
  --out <path>          Write output atomically to file (0600, rejects symlinks & executables)
  --title <text>        Report title (HTML/JSON/Markdown)
  --columns <c1,c2>     Explicit ordered column list
  --linkify             Convert safe http/https URLs into links in HTML output
  --strict-csv-numbers  Neutralize negative finite numbers in CSV as well as strings
  --bom                 Prepend UTF-8 BOM in CSV output
  --compact             Emit compact single-line JSON instead of pretty-printed JSON
  --json                Emit machine-readable metadata receipt on stdout
  -h, --help            Show this help message
`;

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};
const HTML_ESCAPE_RE = /[&<>"'`]/g;

const MD_ESCAPE_MAP: Record<string, string> = {
  "\\": "\\\\",
  "|": "\\|",
  "`": "\\`",
  "<": "&lt;",
  ">": "&gt;",
};
const MD_ESCAPE_RE = /[\\|`<>]/g;

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const LEADING_FORMULA_PAD_RE = /^[\s\x00-\x20\u00A0\uFEFF]+/;
const LEADING_NON_CRLF_TAB_PAD_RE =
  /^[\x00-\x08\x0B\x0C\x0E-\x20\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+/;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r\n|]/;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const VALIDATION_ERROR_CODES = new Set([
  "EXPORT_INVALID_FORMAT",
  "EXPORT_INVALID_ARGUMENT",
  "EXPORT_PAYLOAD_TOO_LARGE",
  "EXPORT_UNSAFE_PATH",
]);

const MIME_BY_FORMAT: Record<ExportFormat, string> = {
  html: "text/html; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

const CSP_META_TAG =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none';\">";

export function escapeHtml(value: string): string {
  return String(value).replace(
    HTML_ESCAPE_RE,
    (ch) => HTML_ESCAPE_MAP[ch] ?? ch,
  );
}

export function sanitizeSafeUrl(raw: string): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHARS_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (!parsed.hostname) return null;
  return parsed.toString();
}

function redactIfNeeded(text: string, secrets?: readonly string[]): string {
  if (!secrets || secrets.length === 0 || text.length === 0) return text;
  return redactSecretValues(text, secrets);
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  );
}

function sanitizeValue(
  value: unknown,
  ancestors: WeakSet<object>,
  secrets?: readonly string[],
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactIfNeeded(value, secrets);
  if (typeof value === "number") {
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "boolean" || typeof value === "bigint") return value;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime())
      ? value.toISOString()
      : "Invalid Date";
  }
  if (typeof value === "symbol" || typeof value === "function") {
    return redactIfNeeded(String(value), secrets);
  }
  if (typeof value === "object") {
    const obj = value as object;
    if (ancestors.has(obj)) return "[Circular]";
    ancestors.add(obj);
    try {
      if (Array.isArray(obj)) {
        const out: unknown[] = new Array(obj.length);
        for (let i = 0; i < obj.length; i += 1) {
          const item = sanitizeValue(obj[i], ancestors, secrets);
          out[i] = item === undefined ? null : item;
        }
        return out;
      }
      if (obj instanceof Map) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of obj.entries()) {
          const key = redactIfNeeded(String(k), secrets);
          if (DANGEROUS_KEYS.has(key)) continue;
          const clean = sanitizeValue(v, ancestors, secrets);
          if (clean !== undefined) out[key] = clean;
        }
        return out;
      }
      if (obj instanceof Set) {
        const out: unknown[] = [];
        for (const item of obj.values()) {
          const clean = sanitizeValue(item, ancestors, secrets);
          out.push(clean === undefined ? null : clean);
        }
        return out;
      }
      const rec = obj as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(rec)) {
        if (DANGEROUS_KEYS.has(key)) continue;
        const cleanKey = redactIfNeeded(key, secrets);
        if (DANGEROUS_KEYS.has(cleanKey)) continue;
        out[cleanKey] = sanitizeValue(rec[key], ancestors, secrets);
      }
      return out;
    } finally {
      ancestors.delete(obj);
    }
  }
  return redactIfNeeded(String(value), secrets);
}

function safeJsonStringify(value: unknown, pretty = false): string {
  return JSON.stringify(
    value,
    (_key, val) => (typeof val === "bigint" ? val.toString() : val),
    pretty ? 2 : undefined,
  );
}

function formatScalarText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (Object.is(value, -0)) return "0";
    return String(value);
  }
  if (typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime())
      ? value.toISOString()
      : "Invalid Date";
  }
  if (typeof value === "object") {
    return safeJsonStringify(value, false) ?? "";
  }
  return String(value);
}

export function neutralizeCsvFormula(
  raw: unknown,
  opts?: { allowNumericLiterals?: boolean },
): { text: string; neutralized: boolean } {
  const allowNumericLiterals = opts?.allowNumericLiterals ?? true;
  if (allowNumericLiterals && typeof raw === "number" && Number.isFinite(raw)) {
    return {
      text: Object.is(raw, -0) ? "0" : String(raw),
      neutralized: false,
    };
  }
  const str = formatScalarText(raw);
  const cleaned = str.includes("\0") ? str.replace(/\0/g, "") : str;
  const trimmed = cleaned.replace(LEADING_FORMULA_PAD_RE, "");
  const trimmedKeepTabCrLf = cleaned.replace(LEADING_NON_CRLF_TAB_PAD_RE, "");
  if (
    FORMULA_PREFIX_RE.test(cleaned) ||
    FORMULA_PREFIX_RE.test(trimmedKeepTabCrLf) ||
    FORMULA_PREFIX_RE.test(trimmed)
  ) {
    return { text: `'${cleaned}`, neutralized: true };
  }
  return { text: cleaned, neutralized: false };
}

export function encodeCsvField(text: string): string {
  const clean = text.includes("\0") ? text.replace(/\0/g, "") : text;
  if (/[",\r\n]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

function escapeMarkdownCell(raw: unknown): string {
  const str = formatScalarText(raw)
    .replace(/\0/g, "")
    .replace(/[\r\n]+/g, " ");
  return str.replace(MD_ESCAPE_RE, (ch) => MD_ESCAPE_MAP[ch] ?? ch);
}

function sanitizeColumnList(
  rawColumns: readonly unknown[],
  secrets?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const col of rawColumns) {
    if (typeof col !== "string") {
      throw egoError(
        "EXPORT_INVALID_ARGUMENT",
        "export columns must be strings",
      );
    }
    if (DANGEROUS_KEYS.has(col)) continue;
    const cleanCol = redactIfNeeded(col, secrets);
    if (DANGEROUS_KEYS.has(cleanCol) || seen.has(cleanCol)) continue;
    seen.add(cleanCol);
    out.push(cleanCol);
  }
  return out;
}

function sanitizeMetadata(
  rawMeta: unknown,
  secrets?: readonly string[],
): Record<string, string | number | boolean> | undefined {
  if (!isRecordObject(rawMeta)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let hasKeys = false;
  for (const key of Object.keys(rawMeta)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const cleanKey = redactIfNeeded(key, secrets);
    if (DANGEROUS_KEYS.has(cleanKey)) continue;
    const v = rawMeta[key];
    if (typeof v === "string") {
      out[cleanKey] = redactIfNeeded(v, secrets);
      hasKeys = true;
    } else if (typeof v === "number") {
      if (Number.isFinite(v)) {
        out[cleanKey] = Object.is(v, -0) ? 0 : v;
        hasKeys = true;
      }
    } else if (typeof v === "boolean") {
      out[cleanKey] = v;
      hasKeys = true;
    } else if (typeof v === "bigint") {
      out[cleanKey] = v.toString();
      hasKeys = true;
    }
  }
  return hasKeys ? out : undefined;
}

function normalizeInputInternal(
  raw: unknown,
  opts?: {
    title?: string;
    columns?: readonly string[];
    redactSecrets?: readonly string[];
  },
): ExportArtifactInput {
  const secrets = opts?.redactSecrets;
  let rawRows: readonly unknown[];
  let inferredTitle: string | undefined;
  let inferredColumns: readonly unknown[] | undefined;
  let metadata: Record<string, string | number | boolean> | undefined;

  if (Array.isArray(raw)) {
    rawRows = raw;
  } else if (isRecordObject(raw)) {
    if (Object.hasOwn(raw, "rows")) {
      if (!Array.isArray(raw.rows)) {
        throw egoError(
          "EXPORT_INVALID_ARGUMENT",
          "export input 'rows' must be an array",
        );
      }
      rawRows = raw.rows;
      if (typeof raw.title === "string") inferredTitle = raw.title;
      if (raw.columns !== undefined) {
        if (!Array.isArray(raw.columns)) {
          throw egoError(
            "EXPORT_INVALID_ARGUMENT",
            "export input 'columns' must be an array",
          );
        }
        inferredColumns = raw.columns;
      }
      metadata = sanitizeMetadata(raw.metadata, secrets);
    } else if (Object.hasOwn(raw, "items")) {
      if (!Array.isArray(raw.items)) {
        throw egoError(
          "EXPORT_INVALID_ARGUMENT",
          "export input 'items' must be an array",
        );
      }
      rawRows = raw.items;
      if (typeof raw.title === "string") inferredTitle = raw.title;
      if (raw.columns !== undefined) {
        if (!Array.isArray(raw.columns)) {
          throw egoError(
            "EXPORT_INVALID_ARGUMENT",
            "export input 'columns' must be an array",
          );
        }
        inferredColumns = raw.columns;
      }
      metadata = sanitizeMetadata(raw.metadata, secrets);
    } else {
      rawRows = [raw];
    }
  } else {
    throw egoError(
      "EXPORT_INVALID_ARGUMENT",
      "export input must be a record object, array of records, { rows }, or { items }",
    );
  }

  if (rawRows.length > MAX_EXPORT_ROWS) {
    throw egoError(
      "EXPORT_PAYLOAD_TOO_LARGE",
      `export row count ${rawRows.length} exceeds limit of ${MAX_EXPORT_ROWS}`,
    );
  }

  const rows: Record<string, unknown>[] = new Array(rawRows.length);
  for (let i = 0; i < rawRows.length; i += 1) {
    const item = rawRows[i];
    if (!isRecordObject(item)) {
      throw egoError(
        "EXPORT_INVALID_ARGUMENT",
        `export row at index ${i} must be a record object`,
      );
    }
    const ancestors = new WeakSet<object>();
    rows[i] = sanitizeValue(item, ancestors, secrets) as Record<
      string,
      unknown
    >;
  }

  const rawTitle = opts?.title !== undefined ? opts.title : inferredTitle;
  const title =
    rawTitle !== undefined ? redactIfNeeded(rawTitle, secrets) : undefined;
  const columnSource =
    opts?.columns !== undefined ? opts.columns : inferredColumns;
  const columns =
    columnSource !== undefined
      ? sanitizeColumnList(columnSource, secrets)
      : undefined;

  return {
    ...(title !== undefined ? { title } : {}),
    ...(columns !== undefined ? { columns } : {}),
    rows,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

export function normalizeExportInput(
  raw: unknown,
  opts?: { title?: string; columns?: readonly string[] },
): ExportArtifactInput {
  return normalizeInputInternal(raw, opts);
}

function deriveColumns(input: ExportArtifactInput): string[] {
  if (input.columns !== undefined) {
    return [...input.columns];
  }
  const colSet = new Set<string>();
  for (let i = 0; i < input.rows.length; i += 1) {
    const row = input.rows[i];
    for (const key of Object.keys(row)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      colSet.add(key);
    }
  }
  return [...colSet];
}

function renderHtml(
  input: ExportArtifactInput,
  columns: string[],
  exportedAt: string,
  linkifyUrls: boolean,
): string {
  const title = input.title ?? "Cairn Export";
  const parts: string[] = [
    "<!doctype html>\n",
    '<html lang="en">\n',
    "<head>\n",
    '<meta charset="utf-8">\n',
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n',
    `${CSP_META_TAG}\n`,
    `<title>${escapeHtml(title)}</title>\n`,
    "<style>",
    "body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:24px;color:#111827;background:#ffffff;line-height:1.45;}",
    "h1{font-size:1.25rem;margin:0 0 8px 0;}",
    ".meta{font-size:0.85rem;color:#4b5563;margin:0 0 16px 0;}",
    ".meta span{margin-right:16px;}",
    "table{border-collapse:collapse;width:100%;font-size:0.875rem;}",
    "th,td{border:1px solid #d1d5db;padding:6px 10px;text-align:left;vertical-align:top;word-break:break-word;}",
    "th{background:#f3f4f6;font-weight:600;}",
    "tr:nth-child(even) td{background:#f9fafb;}",
    "a{color:#1d4ed8;text-decoration:underline;}",
    "</style>\n",
    "</head>\n",
    "<body>\n",
    `<h1>${escapeHtml(title)}</h1>\n`,
    '<div class="meta">',
    `<span>exportedAt: ${escapeHtml(exportedAt)}</span>`,
    `<span>rows: ${input.rows.length}</span>`,
    `<span>columns: ${columns.length}</span>`,
  ];

  if (input.metadata) {
    for (const key of Object.keys(input.metadata)) {
      parts.push(
        `<span>${escapeHtml(key)}: ${escapeHtml(String(input.metadata[key]))}</span>`,
      );
    }
  }
  parts.push("</div>\n");

  if (columns.length === 0) {
    parts.push("<p>No columns or rows to display.</p>\n");
  } else {
    parts.push("<table>\n<thead><tr>");
    for (let c = 0; c < columns.length; c += 1) {
      parts.push(`<th>${escapeHtml(columns[c])}</th>`);
    }
    parts.push("</tr></thead>\n<tbody>\n");
    for (let r = 0; r < input.rows.length; r += 1) {
      const row = input.rows[r];
      parts.push("<tr>");
      for (let c = 0; c < columns.length; c += 1) {
        const col = columns[c];
        const val = Object.hasOwn(row, col) ? row[col] : undefined;
        const text = formatScalarText(val);
        if (linkifyUrls && typeof val === "string") {
          const safeUrl = sanitizeSafeUrl(text);
          if (safeUrl !== null) {
            parts.push(
              `<td><a href="${escapeHtml(safeUrl)}" rel="noopener noreferrer">${escapeHtml(text.trim())}</a></td>`,
            );
            continue;
          }
        }
        parts.push(`<td>${escapeHtml(text)}</td>`);
      }
      parts.push("</tr>\n");
    }
    parts.push("</tbody>\n</table>\n");
  }
  parts.push("</body>\n</html>\n");
  return parts.join("");
}

function renderCsv(
  input: ExportArtifactInput,
  columns: string[],
  allowNumericLiterals: boolean,
  bom: boolean,
): { content: string; formulasNeutralized: number } {
  if (columns.length === 0) {
    return { content: bom ? "\uFEFF" : "", formulasNeutralized: 0 };
  }
  let formulasNeutralized = 0;
  const lines: string[] = new Array(1 + input.rows.length);

  const headerFields = new Array<string>(columns.length);
  for (let c = 0; c < columns.length; c += 1) {
    const res = neutralizeCsvFormula(columns[c], {
      allowNumericLiterals: false,
    });
    if (res.neutralized) formulasNeutralized += 1;
    headerFields[c] = encodeCsvField(res.text);
  }
  lines[0] = headerFields.join(",");

  for (let r = 0; r < input.rows.length; r += 1) {
    const row = input.rows[r];
    const rowFields = new Array<string>(columns.length);
    for (let c = 0; c < columns.length; c += 1) {
      const col = columns[c];
      const val = Object.hasOwn(row, col) ? row[col] : undefined;
      const res = neutralizeCsvFormula(val, { allowNumericLiterals });
      if (res.neutralized) formulasNeutralized += 1;
      rowFields[c] = encodeCsvField(res.text);
    }
    lines[1 + r] = rowFields.join(",");
  }

  const body = `${lines.join("\r\n")}\r\n`;
  return {
    content: bom ? `\uFEFF${body}` : body,
    formulasNeutralized,
  };
}

function renderMarkdown(
  input: ExportArtifactInput,
  columns: string[],
  exportedAt: string,
): string {
  const parts: string[] = [];
  if (input.title !== undefined && input.title.length > 0) {
    parts.push(`# ${escapeMarkdownCell(input.title)}\n\n`);
  }
  parts.push(`- exportedAt: ${escapeMarkdownCell(exportedAt)}\n`);
  parts.push(`- rows: ${input.rows.length}\n`);
  parts.push(`- columns: ${columns.length}\n`);
  if (input.metadata) {
    for (const key of Object.keys(input.metadata)) {
      parts.push(
        `- ${escapeMarkdownCell(key)}: ${escapeMarkdownCell(input.metadata[key])}\n`,
      );
    }
  }
  parts.push("\n");

  if (columns.length === 0) {
    parts.push("_No rows._\n");
    return parts.join("");
  }

  const headerCells = columns.map((c) => escapeMarkdownCell(c));
  const sepCells = columns.map(() => "---");
  parts.push(`| ${headerCells.join(" | ")} |\n`);
  parts.push(`| ${sepCells.join(" | ")} |\n`);

  for (let r = 0; r < input.rows.length; r += 1) {
    const row = input.rows[r];
    const cells = new Array<string>(columns.length);
    for (let c = 0; c < columns.length; c += 1) {
      const col = columns[c];
      const val = Object.hasOwn(row, col) ? row[col] : undefined;
      cells[c] = escapeMarkdownCell(val);
    }
    parts.push(`| ${cells.join(" | ")} |\n`);
  }
  return parts.join("");
}

function renderJson(
  input: ExportArtifactInput,
  columns: string[],
  exportedAt: string,
  pretty: boolean,
): string {
  const payload = {
    ...(input.title !== undefined ? { title: input.title } : {}),
    exportedAt,
    columns,
    rowCount: input.rows.length,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    rows: input.rows,
  };
  return `${safeJsonStringify(payload, pretty)}\n`;
}

export function exportArtifact(
  rawInput: unknown,
  options: ExportArtifactOptions,
): ExportArtifactResult {
  if (
    !options ||
    typeof options.format !== "string" ||
    !(EXPORT_FORMATS as readonly string[]).includes(options.format)
  ) {
    throw egoError(
      "EXPORT_INVALID_FORMAT",
      `unsupported export format: ${String(options?.format)}`,
    );
  }
  if (
    options.exportedAt !== undefined &&
    typeof options.exportedAt !== "string"
  ) {
    throw egoError(
      "EXPORT_INVALID_ARGUMENT",
      "exportedAt option must be a string",
    );
  }

  const secrets = options.redactSecrets;
  const input = normalizeInputInternal(rawInput, {
    title: options.title,
    columns: options.columns,
    redactSecrets: secrets,
  });
  const columns = deriveColumns(input);
  const exportedAt = redactIfNeeded(
    options.exportedAt ?? new Date().toISOString(),
    secrets,
  );

  let content: string;
  let formulasNeutralized = 0;
  if (options.format === "html") {
    content = renderHtml(
      input,
      columns,
      exportedAt,
      options.linkifyUrls ?? false,
    );
  } else if (options.format === "csv") {
    const csv = renderCsv(
      input,
      columns,
      options.allowNumericLiterals ?? true,
      options.bom ?? false,
    );
    content = csv.content;
    formulasNeutralized = csv.formulasNeutralized;
  } else if (options.format === "md") {
    content = renderMarkdown(input, columns, exportedAt);
  } else {
    content = renderJson(input, columns, exportedAt, options.pretty ?? true);
  }

  const bytes = Buffer.byteLength(content, "utf8");
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");

  return {
    ok: true,
    format: options.format,
    mimeType: MIME_BY_FORMAT[options.format],
    content,
    rowCount: input.rows.length,
    columnCount: columns.length,
    columns,
    bytes,
    sha256,
    formulasNeutralized,
  };
}

export async function writeExportArtifact(
  result: ExportArtifactResult,
  outPath: string,
): Promise<{ outPath: string; bytes: number; sha256: string }> {
  if (
    typeof outPath !== "string" ||
    outPath.trim().length === 0 ||
    outPath.includes("\0")
  ) {
    throw egoError(
      "EXPORT_UNSAFE_PATH",
      "export output path must be non-empty",
    );
  }

  const resolvedOut = resolve(outPath);
  const fileName = basename(resolvedOut);
  if (!fileName || fileName === "." || fileName === "..") {
    throw egoError(
      "EXPORT_UNSAFE_PATH",
      `invalid export output filename: ${outPath}`,
    );
  }
  if (isExecutableDownload(fileName)) {
    throw egoError(
      "EXPORT_UNSAFE_PATH",
      `refusing to write executable export path: ${fileName}`,
    );
  }

  let existingStat: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existingStat = await lstat(resolvedOut);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw egoError(
        "EXPORT_FAILED",
        `cannot inspect export output path: ${err?.message ?? String(err)}`,
      );
    }
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw egoError(
        "EXPORT_UNSAFE_PATH",
        `refusing to overwrite symlink at export path: ${resolvedOut}`,
      );
    }
    if (!existingStat.isFile()) {
      throw egoError(
        "EXPORT_UNSAFE_PATH",
        `export output path exists and is not a regular file: ${resolvedOut}`,
      );
    }
  }

  const parentDir = dirname(resolvedOut);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const tmp = `${resolvedOut}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(result.content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600);
    await rename(tmp, resolvedOut);
    try {
      const dirHandle = await open(parentDir, "r");
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // Directory fsync is best-effort on filesystems that reject it.
    }
  } catch (err: any) {
    await unlink(tmp).catch(() => {});
    if (typeof err?.error_code === "string") throw err;
    throw egoError(
      "EXPORT_FAILED",
      `failed to write export artifact: ${err?.message ?? String(err)}`,
    );
  }

  const bytes = Buffer.byteLength(result.content, "utf8");
  const sha256 = createHash("sha256")
    .update(result.content, "utf8")
    .digest("hex");
  return { outPath: resolvedOut, bytes, sha256 };
}

export function parseExportArgs(argv: readonly string[]): ParsedExportArgs {
  const args = [...argv];
  const jsonRequested = args.includes("--json");

  if (args.includes("-h") || args.includes("--help")) {
    return { kind: "help" };
  }

  let formatRaw: string | undefined;
  let fromJson: string | undefined;
  let outPath: string | undefined;
  let title: string | undefined;
  let columns: string[] | undefined;
  let linkifyUrls = false;
  let strictCsvNumbers = false;
  let bom = false;
  let compact = false;
  let json = false;

  const takeValue = (
    flag: string,
    inline: string | undefined,
    index: number,
  ): { value: string; nextIndex: number } | { error: string } => {
    const value = inline !== undefined ? inline : args[index + 1];
    if (value === undefined || value.length === 0) {
      return { error: `${flag} requires a value` };
    }
    return {
      value,
      nextIndex: inline !== undefined ? index : index + 1,
    };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--linkify") {
      linkifyUrls = true;
      continue;
    }
    if (arg === "--strict-csv-numbers") {
      strictCsvNumbers = true;
      continue;
    }
    if (arg === "--bom") {
      bom = true;
      continue;
    }
    if (arg === "--compact") {
      compact = true;
      continue;
    }
    if (arg === "--format" || arg.startsWith("--format=")) {
      const inline = arg.startsWith("--format=")
        ? arg.slice("--format=".length)
        : undefined;
      const res = takeValue("--format", inline, i);
      if ("error" in res) {
        return {
          kind: "error",
          message: res.error,
          errorCode: "EXPORT_INVALID_ARGUMENT",
          json: jsonRequested,
        };
      }
      formatRaw = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--from-json" || arg.startsWith("--from-json=")) {
      const inline = arg.startsWith("--from-json=")
        ? arg.slice("--from-json=".length)
        : undefined;
      const res = takeValue("--from-json", inline, i);
      if ("error" in res) {
        return {
          kind: "error",
          message: res.error,
          errorCode: "EXPORT_INVALID_ARGUMENT",
          json: jsonRequested,
        };
      }
      fromJson = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      const inline = arg.startsWith("--out=")
        ? arg.slice("--out=".length)
        : undefined;
      const res = takeValue("--out", inline, i);
      if ("error" in res) {
        return {
          kind: "error",
          message: res.error,
          errorCode: "EXPORT_INVALID_ARGUMENT",
          json: jsonRequested,
        };
      }
      outPath = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--title" || arg.startsWith("--title=")) {
      const inline = arg.startsWith("--title=")
        ? arg.slice("--title=".length)
        : undefined;
      const res = takeValue("--title", inline, i);
      if ("error" in res) {
        return {
          kind: "error",
          message: res.error,
          errorCode: "EXPORT_INVALID_ARGUMENT",
          json: jsonRequested,
        };
      }
      title = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--columns" || arg.startsWith("--columns=")) {
      const inline = arg.startsWith("--columns=")
        ? arg.slice("--columns=".length)
        : undefined;
      const res = takeValue("--columns", inline, i);
      if ("error" in res) {
        return {
          kind: "error",
          message: res.error,
          errorCode: "EXPORT_INVALID_ARGUMENT",
          json: jsonRequested,
        };
      }
      const parsedCols = res.value
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c.length > 0 && !DANGEROUS_KEYS.has(c));
      if (parsedCols.length === 0) {
        return {
          kind: "error",
          message: "--columns requires at least one valid column name",
          errorCode: "EXPORT_INVALID_ARGUMENT",
          json: jsonRequested,
        };
      }
      columns = parsedCols;
      i = res.nextIndex;
      continue;
    }
    return {
      kind: "error",
      message: `unknown or unexpected argument: ${arg}`,
      errorCode: "EXPORT_INVALID_ARGUMENT",
      json: jsonRequested,
    };
  }

  if (formatRaw === undefined) {
    return {
      kind: "error",
      message: "export requires --format <html|csv|json|md>",
      errorCode: "EXPORT_INVALID_ARGUMENT",
      json: jsonRequested,
    };
  }
  const normalizedFormat = formatRaw.trim().toLowerCase();
  if (!(EXPORT_FORMATS as readonly string[]).includes(normalizedFormat)) {
    return {
      kind: "error",
      message: `unsupported export format: ${formatRaw} (expected html, csv, json, or md)`,
      errorCode: "EXPORT_INVALID_FORMAT",
      json: jsonRequested,
    };
  }

  return {
    kind: "command",
    format: normalizedFormat as ExportFormat,
    fromJson,
    outPath,
    title,
    columns,
    linkifyUrls,
    strictCsvNumbers,
    bom,
    compact,
    json,
  };
}

function readStreamBounded(
  stream: ReadableLike,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolveStream, rejectStream) => {
    let totalBytes = 0;
    const chunks: string[] = [];
    let settled = false;

    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      if (settled) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > maxBytes) {
        settled = true;
        rejectStream(
          egoError(
            "EXPORT_PAYLOAD_TOO_LARGE",
            `stdin JSON input exceeds ${maxBytes} byte limit`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolveStream(chunks.join(""));
    });
    stream.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      rejectStream(
        egoError("EXPORT_FAILED", `failed to read stdin: ${err.message}`),
      );
    });
  });
}

async function loadInputJson(
  fromJson: string | undefined,
  options: RunExportCliOptions,
): Promise<unknown> {
  let rawText: string;
  if (fromJson === undefined || fromJson === "-") {
    if (options.stdinText !== undefined) {
      if (
        Buffer.byteLength(options.stdinText, "utf8") > MAX_EXPORT_INPUT_BYTES
      ) {
        throw egoError(
          "EXPORT_PAYLOAD_TOO_LARGE",
          `stdin JSON input exceeds ${MAX_EXPORT_INPUT_BYTES} byte limit`,
        );
      }
      rawText = options.stdinText;
    } else {
      rawText = await readStreamBounded(
        options.stdin ?? processStdin,
        MAX_EXPORT_INPUT_BYTES,
      );
    }
  } else {
    const resolvedPath = resolve(fromJson);
    let st;
    try {
      st = await stat(resolvedPath);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        throw egoError(
          "EXPORT_FAILED",
          `input JSON file not found: ${resolvedPath}`,
        );
      }
      throw egoError(
        "EXPORT_FAILED",
        `cannot stat input JSON file ${resolvedPath}: ${err?.message ?? String(err)}`,
      );
    }
    if (!st.isFile()) {
      throw egoError(
        "EXPORT_INVALID_ARGUMENT",
        `input JSON path is not a regular file: ${resolvedPath}`,
      );
    }
    if (st.size > MAX_EXPORT_INPUT_BYTES) {
      throw egoError(
        "EXPORT_PAYLOAD_TOO_LARGE",
        `input JSON file (${st.size} bytes) exceeds ${MAX_EXPORT_INPUT_BYTES} byte limit`,
      );
    }
    rawText = await readFile(resolvedPath, "utf8");
  }

  if (!rawText.trim()) {
    throw egoError("EXPORT_INVALID_ARGUMENT", "export JSON input is empty");
  }
  try {
    return JSON.parse(rawText);
  } catch (err: any) {
    throw egoError(
      "EXPORT_INVALID_ARGUMENT",
      `invalid JSON input: ${err?.message ?? String(err)}`,
    );
  }
}

export async function runExportCli(
  options: RunExportCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const parsed = parseExportArgs(options.argv);

  if (parsed.kind === "help") {
    stdout.write(EXPORT_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: parsed.errorCode, error: parsed.message })}\n`,
      );
    } else {
      stderr.write(`cairn export (${parsed.errorCode}): ${parsed.message}\n`);
    }
    return 2;
  }

  try {
    const rawInput = await loadInputJson(parsed.fromJson, options);
    const result = exportArtifact(rawInput, {
      format: parsed.format,
      title: parsed.title,
      columns: parsed.columns,
      linkifyUrls: parsed.linkifyUrls,
      allowNumericLiterals: !parsed.strictCsvNumbers,
      pretty: !parsed.compact,
      bom: parsed.bom,
    });

    if (parsed.outPath !== undefined) {
      const written = await writeExportArtifact(result, parsed.outPath);
      const receipt = {
        ok: true as const,
        format: result.format,
        mimeType: result.mimeType,
        rowCount: result.rowCount,
        columnCount: result.columnCount,
        columns: result.columns,
        bytes: written.bytes,
        sha256: written.sha256,
        formulasNeutralized: result.formulasNeutralized,
        outPath: written.outPath,
      };
      if (parsed.json) {
        stdout.write(`${JSON.stringify(receipt)}\n`);
      } else {
        stdout.write(
          `cairn export: format=${receipt.format} rows=${receipt.rowCount} cols=${receipt.columnCount} bytes=${receipt.bytes} sha256=${receipt.sha256} out=${receipt.outPath}\n`,
        );
      }
      return 0;
    }

    if (parsed.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(result.content);
    }
    return 0;
  } catch (err: any) {
    const errorCode =
      typeof err?.error_code === "string" ? err.error_code : "EXPORT_FAILED";
    const safeMessage =
      typeof err?.message === "string"
        ? err.message
        : "export operation failed";
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: errorCode, error: safeMessage })}\n`,
      );
    } else {
      stderr.write(`cairn export (${errorCode}): ${safeMessage}\n`);
    }
    return VALIDATION_ERROR_CODES.has(errorCode) ? 2 : 1;
  }
}
