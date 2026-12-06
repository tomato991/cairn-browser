import { createHash } from "node:crypto";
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
import { dirname, join, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";
import { extractArticleMarkdown } from "./agent-os/extract.js";
import { scanPromptInjections } from "./agent-os/sense.js";
import type { PromptInjectionWarning } from "./agent-os/types.js";
import { hostDirectory } from "./linux/client.js";
import { egoError } from "./linux/task-spaces.js";
import { redactSecretValues } from "./security/action-policy.js";
import { estimateTokens } from "./snapshot-tokens.js";

export const ARCHIVE_SCHEMA_VERSION = 1;
export const MAX_ARCHIVE_DOC_BYTES = 2 * 1024 * 1024;
export const MAX_ARCHIVE_INDEX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CONTEXT_MAX_TOKENS = 4000;

export const ARCHIVE_USAGE = `Usage:
  cairn archive add --space <id> --url <url> [--title <t>] [--from-file <path|->] [--tag <tag> ...] [--state-dir <dir>] [--json]
  cairn archive list --space <id> [--tag <tag>] [--limit <n>] [--state-dir <dir>] [--json]
  cairn archive get --space <id> --id <@id|id> [--state-dir <dir>] [--json]
  cairn archive delete --space <id> --id <@id|id> [--state-dir <dir>] [--json]
  cairn archive search --space <id> --query <q> [--limit <n>] [--tag <tag>] [--snippet] [--state-dir <dir>] [--json]
  cairn archive context --space <id> [--ref <@id> ...] [--query <q>] [--max-tokens <n>] [--limit <n>] [--state-dir <dir>] [--json]
`;

type WritableLike = {
  write(chunk: string): unknown;
};

type ReadableLike = {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type ArchiveSanitizeResult = {
  markdown: string;
  strippedCount: number;
  invisibleCharsRemoved: number;
  htmlBlocksRemoved: number;
  commentsRemoved: number;
  boundaryTagsNeutralized: number;
  warnings: PromptInjectionWarning[];
};

export type ArchiveDocMeta = {
  id: string;
  spaceId: string;
  url: string;
  title: string;
  sha256: string;
  byteLength: number;
  estimatedTokens: number;
  termCount: number;
  capturedAtMs: number;
  tags: string[];
  strippedCount: number;
  injectionCount: number;
  snapshotEpoch?: string | number;
};

export type ArchiveAddInput = {
  spaceId: string;
  url: string;
  title?: string;
  markdown?: string;
  article?: Parameters<typeof extractArticleMarkdown>[0];
  tags?: readonly string[];
  knownSecrets?: readonly string[];
  capturedAtMs?: number;
  snapshotEpoch?: string | number;
};

export type ArchiveAddResult = {
  entry: ArchiveDocMeta;
  deduplicated: boolean;
  sanitize: Omit<ArchiveSanitizeResult, "markdown">;
};

export type ArchiveSearchHit = {
  entry: ArchiveDocMeta;
  score: number;
  matchedTerms: string[];
  snippet?: string;
};

export type ArchiveSearchOptions = {
  spaceId: string;
  query: string;
  limit?: number;
  includeSnippet?: boolean;
  tag?: string;
};

export type ArchiveContextOptions = {
  spaceId: string;
  refs?: readonly string[];
  query?: string;
  maxTokens?: number;
  limit?: number;
};

export type ArchiveContextItem = {
  id: string;
  url: string;
  title: string;
  sha256: string;
  estimatedTokens: number;
  truncated: boolean;
  score?: number;
};

export type ArchiveContextResult = {
  spaceId: string;
  context: string;
  totalTokens: number;
  maxTokens: number;
  items: ArchiveContextItem[];
  missingRefs: string[];
  truncated: boolean;
};

export type ArchiveAction =
  "add" | "list" | "get" | "search" | "context" | "delete";

export type ParsedArchiveCommand = {
  kind: "command";
  action: ArchiveAction;
  spaceId: string;
  url?: string;
  title?: string;
  fromFile?: string;
  tags: string[];
  id?: string;
  query?: string;
  refs: string[];
  limit?: number;
  maxTokens?: number;
  includeSnippet: boolean;
  tag?: string;
  stateDir?: string;
  json: boolean;
};

export type ParsedArchiveArgs =
  | { kind: "help" }
  | { kind: "error"; message: string; json: boolean }
  | ParsedArchiveCommand;

export type RunArchiveCliOptions = {
  argv: readonly string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: ReadableLike;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
};

type PostingMap = Record<string, number>;

type SpaceArchiveIndex = {
  version: number;
  spaceId: string;
  updatedAtMs: number;
  totalTerms: number;
  docs: Record<string, ArchiveDocMeta>;
  byHash: Record<string, string>;
  byUrlEpoch: Record<string, string>;
  postings: Record<string, PostingMap>;
};

const VALIDATION_ERROR_CODES = new Set([
  "ARCHIVE_INVALID_ARGUMENT",
  "ARCHIVE_INVALID_SPACE",
  "ARCHIVE_INVALID_REF",
  "ARCHIVE_PAYLOAD_TOO_LARGE",
  "EGO_INVALID_ARGUMENT",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SPACE_ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/;
const ARCHIVE_REF_RE = /^snap_[0-9a-f]{12,64}(?:_\d+)?$/;

const INVISIBLE_CHARS_RE =
  /[\u0000\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}\p{Cf}]/gu;

const BOUNDARY_TAG_RE =
  /<\s*\/?\s*(?:untrusted_page_content|archived_snapshot)\b[^>]*>|<\|\s*(?:im_start|im_end|system|endoftext)\s*\|>|<<\/?\s*SYS\s*>>|\[\/?INST\]/gi;

const DANGEROUS_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
]);

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const ASCII_TOKEN_RE = /[a-z0-9]{2,64}/g;
const CJK_RUN_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/gu;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const BM25_DELTA = 1.0;

function nullMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recursively copy plain JSON data into prototype-free objects while stripping
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 */
function stripPrototypeKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripPrototypeKeys(item)) as unknown as T;
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const clean = nullMap<unknown>();
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = stripPrototypeKeys(value[key]);
  }
  return clean as unknown as T;
}

function resolveStateDir(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (stateDir) return resolve(stateDir);
  const mappedEnv: NodeJS.ProcessEnv = { ...env };
  if (mappedEnv.CAIRN_LINUX_STATE_DIR !== undefined) {
    mappedEnv.EGO_LINUX_STATE_DIR = mappedEnv.CAIRN_LINUX_STATE_DIR;
  }
  return hostDirectory(mappedEnv);
}

function validateSpaceId(spaceId: unknown): string {
  if (
    typeof spaceId !== "string" ||
    spaceId.length === 0 ||
    spaceId.includes("..") ||
    FORBIDDEN_KEYS.has(spaceId) ||
    !SPACE_ID_RE.test(spaceId)
  ) {
    throw egoError(
      "ARCHIVE_INVALID_SPACE",
      "spaceId must be 1-64 characters of [a-zA-Z0-9._-] without '..'",
    );
  }
  return spaceId;
}

function validateSnapshotUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 4096) {
    throw egoError(
      "ARCHIVE_INVALID_ARGUMENT",
      "url must be a non-empty http:// or https:// URL",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw egoError("ARCHIVE_INVALID_ARGUMENT", `invalid url: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw egoError(
      "ARCHIVE_INVALID_ARGUMENT",
      "url must use http:// or https:// protocol",
    );
  }
  return parsed.toString();
}

/**
 * Strip optional leading `@` and validate the snapshot identifier format.
 */
export function normalizeArchiveRef(ref: string): string {
  if (typeof ref !== "string") {
    throw egoError("ARCHIVE_INVALID_REF", "snapshot ref must be a string");
  }
  const trimmed = ref.trim();
  const normalized = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!ARCHIVE_REF_RE.test(normalized)) {
    throw egoError(
      "ARCHIVE_INVALID_REF",
      `invalid snapshot ref: ${ref} (expected snap_<hex> or @snap_<hex>)`,
    );
  }
  return normalized;
}

function stripInvisibleChars(text: string): { text: string; removed: number } {
  let removed = 0;
  const cleaned = text.replace(INVISIBLE_CHARS_RE, () => {
    removed += 1;
    return "";
  });
  return { text: cleaned, removed };
}

function findTagEnd(source: string, openLtIndex: number): number {
  let quote: string | null = null;
  for (let i = openLtIndex + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function extractAttrValue(attrs: string, attrName: string): string | null {
  const re = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`,
    "i",
  );
  const m = re.exec(attrs);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

function isCovertHiddenAttrs(attrs: string): boolean {
  if (
    /(?:^|\s)hidden(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+))?(?=\s|$|\/)/i.test(
      attrs,
    )
  ) {
    return true;
  }
  const ariaHidden = extractAttrValue(attrs, "aria-hidden");
  if (ariaHidden !== null && ariaHidden.trim().toLowerCase() === "true") {
    return true;
  }
  const style = extractAttrValue(attrs, "style");
  if (style !== null) {
    if (
      /(?:^|;)\s*display\s*:\s*none(?:\s*!important)?\s*(?:;|$)/i.test(style)
    ) {
      return true;
    }
    if (
      /(?:^|;)\s*visibility\s*:\s*hidden(?:\s*!important)?\s*(?:;|$)/i.test(
        style,
      )
    ) {
      return true;
    }
    if (
      /(?:^|;)\s*opacity\s*:\s*0+(?:\.0+)?(?:\s*!important)?\s*(?:;|$)/i.test(
        style,
      )
    ) {
      return true;
    }
    if (
      /(?:^|;)\s*font-size\s*:\s*0+(?:\.0+)?(?:px|em|rem|pt|vh|vw|%)?(?:\s*!important)?\s*(?:;|$)/i.test(
        style,
      )
    ) {
      return true;
    }
  }
  return false;
}

function findMatchingCloseTag(
  source: string,
  searchFrom: number,
  tagName: string,
): { closeStart: number; closeEnd: number } | null {
  const lower = source.toLowerCase();
  const target = tagName.toLowerCase();
  let depth = 1;
  let pos = searchFrom;

  while (pos < source.length) {
    const lt = source.indexOf("<", pos);
    if (lt === -1) return null;
    if (source.startsWith("<!--", lt)) {
      const commentEnd = source.indexOf("-->", lt + 4);
      pos = commentEnd === -1 ? source.length : commentEnd + 3;
      continue;
    }
    const gt = findTagEnd(source, lt);
    if (gt === -1) return null;

    if (source[lt + 1] === "/") {
      const closeNameMatch = /^<\/\s*([a-zA-Z][a-zA-Z0-9:-]*)\s*>$/.exec(
        lower.slice(lt, gt + 1),
      );
      if (closeNameMatch && closeNameMatch[1] === target) {
        depth -= 1;
        if (depth === 0) {
          return { closeStart: lt, closeEnd: gt + 1 };
        }
      }
    } else {
      const openNameMatch = /^<\s*([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/.exec(
        lower.slice(lt, gt + 1),
      );
      if (openNameMatch && openNameMatch[1] === target) {
        const selfClosing = source[gt - 1] === "/";
        if (!selfClosing && !VOID_HTML_TAGS.has(target)) {
          depth += 1;
        }
      }
    }
    pos = gt + 1;
  }
  return null;
}

function stripCommentsAndCovertHtml(input: string): {
  text: string;
  commentsRemoved: number;
  htmlBlocksRemoved: number;
  hiddenTexts: string[];
} {
  let current = input;
  let commentsRemoved = 0;
  let htmlBlocksRemoved = 0;
  const hiddenTexts: string[] = [];

  for (let pass = 0; pass < 64; pass += 1) {
    const before = current;

    current = current.replace(/<!--([\s\S]*?)-->/g, (_m, inner: string) => {
      commentsRemoved += 1;
      if (inner.trim()) hiddenTexts.push(inner);
      return "";
    });
    current = current.replace(/<!--+>/g, () => {
      commentsRemoved += 1;
      return "";
    });
    current = current.replace(/<!--([\s\S]*)$/g, (_m, inner: string) => {
      commentsRemoved += 1;
      if (inner.trim()) hiddenTexts.push(inner);
      return "";
    });

    // Scan left-to-right so nested dangerous or covert-hidden subtrees drop cleanly.
    let out = "";
    let cursor = 0;
    while (cursor < current.length) {
      const lt = current.indexOf("<", cursor);
      if (lt === -1) {
        out += current.slice(cursor);
        break;
      }
      out += current.slice(cursor, lt);
      const gt = findTagEnd(current, lt);
      if (gt === -1) {
        // Unclosed dangerous start tag: strip tail so raw script/style never survives.
        const unclosed =
          /^<\s*(script|style|iframe|object|embed|noscript|template)\b/i.exec(
            current.slice(lt),
          );
        if (unclosed) {
          htmlBlocksRemoved += 1;
          const tail = current.slice(lt);
          if (tail.trim()) hiddenTexts.push(tail);
          break;
        }
        out += current.slice(lt);
        break;
      }

      const tagSlice = current.slice(lt, gt + 1);
      const closeMatch = /^<\/\s*([a-zA-Z][a-zA-Z0-9:-]*)\s*>$/.exec(tagSlice);
      if (closeMatch && DANGEROUS_TAGS.has(closeMatch[1].toLowerCase())) {
        htmlBlocksRemoved += 1;
        cursor = gt + 1;
        continue;
      }

      const openMatch =
        /^<\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*?)(\/?)\s*>$/.exec(tagSlice);
      if (openMatch) {
        const tagName = openMatch[1].toLowerCase();
        const attrs = openMatch[2] ?? "";
        const selfClosing = openMatch[3] === "/" || VOID_HTML_TAGS.has(tagName);
        const isDangerous = DANGEROUS_TAGS.has(tagName);
        const isHidden = isCovertHiddenAttrs(attrs);

        if (isDangerous || isHidden) {
          htmlBlocksRemoved += 1;
          if (selfClosing) {
            cursor = gt + 1;
            continue;
          }
          const matchedClose = findMatchingCloseTag(current, gt + 1, tagName);
          if (matchedClose) {
            const inner = current.slice(gt + 1, matchedClose.closeStart);
            if (inner.trim()) hiddenTexts.push(inner);
            cursor = matchedClose.closeEnd;
            continue;
          }
          if (isDangerous) {
            const inner = current.slice(gt + 1);
            if (inner.trim()) hiddenTexts.push(inner);
            break;
          }
          cursor = gt + 1;
          continue;
        }
      }

      out += tagSlice;
      cursor = gt + 1;
    }

    current = out;
    if (current === before) break;
  }

  return { text: current, commentsRemoved, htmlBlocksRemoved, hiddenTexts };
}

function decodeBasicHtmlEntities(text: string): string {
  return text.replace(/&#(?:x([0-9a-f]+)|(\d+));?/gi, (_m, hex, dec) => {
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
    return String.fromCodePoint(code);
  });
}

function isDangerousLinkTarget(rawTarget: string): boolean {
  let target = rawTarget.trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  const titleSplit = /^(\S+)(?:\s+["'(].*)?$/.exec(target);
  const urlCandidate = titleSplit ? titleSplit[1] : target;
  const decoded = decodeBasicHtmlEntities(urlCandidate);
  const normalized = decoded.replace(/[\s\x00-\x1f\x7f]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}

function sanitizeMarkdownLinks(input: string): {
  text: string;
  linksNeutralized: number;
} {
  let linksNeutralized = 0;
  let out = "";
  let i = 0;

  // Balanced-paren scanner handles legitimate URLs like Foo_(bar) without breaking.
  while (i < input.length) {
    const bang = input[i] === "!" && input[i + 1] === "[";
    if (input[i] === "[" || bang) {
      const labelStart = bang ? i + 1 : i;
      const closeBracket = input.indexOf("]", labelStart + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        let depth = 1;
        let j = closeBracket + 2;
        while (j < input.length && depth > 0) {
          if (input[j] === "\\") {
            j += 2;
            continue;
          }
          if (input[j] === "(") depth += 1;
          else if (input[j] === ")") depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          const inner = input.slice(closeBracket + 2, j - 1);
          if (isDangerousLinkTarget(inner)) {
            linksNeutralized += 1;
            out += `${input.slice(i, closeBracket + 1)}(#blocked)`;
            i = j;
            continue;
          }
        }
      }
    }
    out += input[i];
    i += 1;
  }

  out = out.replace(
    /^([ \t]{0,3}\[[^\]\n]+\]:[ \t]*)([^\n]+)$/gm,
    (full, prefix: string, target: string) => {
      if (isDangerousLinkTarget(target)) {
        linksNeutralized += 1;
        return `${prefix}#blocked`;
      }
      return full;
    },
  );

  return { text: out, linksNeutralized };
}

function findFirstInjectionSpan(text: string): [number, number] | null {
  if (scanPromptInjections([{ text, hidden: false }]).length === 0) {
    return null;
  }
  // Binary search on string indices preserves surrounding normal Markdown and newlines.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (
      scanPromptInjections([{ text: text.slice(mid), hidden: false }]).length >
      0
    ) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const start = lo;

  let endLo = start + 1;
  let endHi = text.length;
  while (endLo < endHi) {
    const mid = Math.floor((endLo + endHi) / 2);
    if (
      scanPromptInjections([{ text: text.slice(start, mid), hidden: false }])
        .length > 0
    ) {
      endHi = mid;
    } else {
      endLo = mid + 1;
    }
  }
  return [start, endLo];
}

function filterPromptInjectionsPreservingNewlines(
  markdown: string,
  hiddenTexts: readonly string[],
): {
  text: string;
  warnings: PromptInjectionWarning[];
  filteredCount: number;
} {
  const collectedWarnings: PromptInjectionWarning[] = [];
  if (hiddenTexts.length > 0) {
    const hiddenBlocks = hiddenTexts.map((t) => ({ text: t, hidden: true }));
    collectedWarnings.push(...scanPromptInjections(hiddenBlocks));
  }

  let filteredCount = 0;
  const paragraphs = markdown.split(/\n{2,}/);
  const cleanParagraphs: string[] = [];

  for (const para of paragraphs) {
    if (!para.trim()) {
      cleanParagraphs.push(para);
      continue;
    }

    const lines = para.split("\n");
    const cleanLines: string[] = [];
    for (const line of lines) {
      let curLine = line;
      for (let iter = 0; iter < 20; iter += 1) {
        const lineWarnings = scanPromptInjections([
          { text: curLine, hidden: false },
        ]);
        if (lineWarnings.length === 0) break;
        collectedWarnings.push(...lineWarnings);
        const span = findFirstInjectionSpan(curLine);
        if (!span) break;
        curLine = `${curLine.slice(0, span[0])}[filtered]${curLine.slice(span[1])}`;
        filteredCount += 1;
      }
      cleanLines.push(curLine);
    }

    let curPara = cleanLines.join("\n");
    // Catch injections split across single newlines within a paragraph.
    for (let iter = 0; iter < 20; iter += 1) {
      const paraWarnings = scanPromptInjections([
        { text: curPara, hidden: false },
      ]);
      if (paraWarnings.length === 0) break;
      collectedWarnings.push(...paraWarnings);
      const span = findFirstInjectionSpan(curPara);
      if (!span) break;
      curPara = `${curPara.slice(0, span[0])}[filtered]${curPara.slice(span[1])}`;
      filteredCount += 1;
    }

    cleanParagraphs.push(curPara);
  }

  const deduped: PromptInjectionWarning[] = [];
  const seen = new Set<string>();
  const rank = { high: 0, medium: 1, low: 2 };
  collectedWarnings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  for (const w of collectedWarnings) {
    const key = `${w.severity}:${w.hidden}:${w.reason}:${w.snippet}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(w);
    if (deduped.length >= 12) break;
  }

  return {
    text: cleanParagraphs.join("\n\n"),
    warnings: deduped,
    filteredCount,
  };
}

/**
 * Sanitize untrusted Markdown/HTML before archive persistence.
 * Order: invisible/format chars -> HTML comments & covert blocks -> boundary tags
 * -> dangerous link schemes -> prompt-injection filtering & secret redaction.
 */
export function sanitizeArchiveMarkdown(
  raw: string,
  opts?: { knownSecrets?: readonly string[] },
): ArchiveSanitizeResult {
  const normalizedLineEndings = String(raw ?? "").replace(/\r\n?/g, "\n");

  const step1 = stripInvisibleChars(normalizedLineEndings);
  const step2 = stripCommentsAndCovertHtml(step1.text);

  let boundaryTagsNeutralized = 0;
  const step3 = step2.text.replace(BOUNDARY_TAG_RE, () => {
    boundaryTagsNeutralized += 1;
    return "[redacted_boundary_tag]";
  });

  const step4 = sanitizeMarkdownLinks(step3);
  const step5 = filterPromptInjectionsPreservingNewlines(
    step4.text,
    step2.hiddenTexts,
  );

  let finalText = step5.text;
  let secretsRedacted = 0;
  if (opts?.knownSecrets?.length) {
    const redacted = redactSecretValues(
      finalText,
      opts.knownSecrets,
      "[redacted]",
    );
    if (redacted !== finalText) {
      secretsRedacted = 1;
      finalText = redacted;
    }
  }

  finalText = finalText.replace(/\n{3,}/g, "\n\n").trim();

  const strippedCount =
    step1.removed +
    step2.htmlBlocksRemoved +
    step2.commentsRemoved +
    boundaryTagsNeutralized +
    step4.linksNeutralized +
    step5.filteredCount +
    secretsRedacted;

  return {
    markdown: finalText,
    strippedCount,
    invisibleCharsRemoved: step1.removed,
    htmlBlocksRemoved: step2.htmlBlocksRemoved,
    commentsRemoved: step2.commentsRemoved,
    boundaryTagsNeutralized,
    warnings: step5.warnings,
  };
}

/**
 * Tokenize bilingual ASCII (`[a-z0-9]{2,64}`) and CJK runs (unigrams + bigrams)
 * for inverted BM25+ indexing and querying.
 */
export function tokenizeForBm25(text: string): string[] {
  const normalized = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase();
  const tokens: string[] = [];

  for (const m of normalized.matchAll(ASCII_TOKEN_RE)) {
    tokens.push(m[0]);
  }
  for (const m of normalized.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(m[0]);
    for (let i = 0; i < chars.length; i += 1) {
      tokens.push(chars[i]);
      if (i + 1 < chars.length) {
        tokens.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return tokens;
}

function emptySpaceIndex(spaceId: string): SpaceArchiveIndex {
  return {
    version: ARCHIVE_SCHEMA_VERSION,
    spaceId,
    updatedAtMs: 0,
    totalTerms: 0,
    docs: nullMap<ArchiveDocMeta>(),
    byHash: nullMap<string>(),
    byUrlEpoch: nullMap<string>(),
    postings: nullMap<PostingMap>(),
  };
}

function validateAndHydrateIndex(
  rawValue: unknown,
  expectedSpaceId: string,
): SpaceArchiveIndex {
  if (!isPlainRecord(rawValue)) {
    throw new Error("archive index is not an object");
  }
  if (rawValue.version !== ARCHIVE_SCHEMA_VERSION) {
    throw new Error(`unsupported archive version: ${String(rawValue.version)}`);
  }
  if (rawValue.spaceId !== expectedSpaceId) {
    throw new Error("archive index spaceId mismatch");
  }
  if (
    typeof rawValue.totalTerms !== "number" ||
    !Number.isInteger(rawValue.totalTerms) ||
    rawValue.totalTerms < 0
  ) {
    throw new Error("archive index totalTerms invalid");
  }
  if (
    !isPlainRecord(rawValue.docs) ||
    !isPlainRecord(rawValue.byHash) ||
    !isPlainRecord(rawValue.postings)
  ) {
    throw new Error("archive index maps invalid");
  }

  const index = emptySpaceIndex(expectedSpaceId);
  index.updatedAtMs =
    typeof rawValue.updatedAtMs === "number" &&
    Number.isFinite(rawValue.updatedAtMs)
      ? rawValue.updatedAtMs
      : 0;
  index.totalTerms = rawValue.totalTerms;

  for (const docId of Object.keys(rawValue.docs)) {
    if (FORBIDDEN_KEYS.has(docId) || !ARCHIVE_REF_RE.test(docId)) {
      throw new Error("archive index contains invalid doc id");
    }
    const rawDoc = rawValue.docs[docId];
    if (!isPlainRecord(rawDoc)) {
      throw new Error("archive index doc entry invalid");
    }
    if (
      rawDoc.id !== docId ||
      rawDoc.spaceId !== expectedSpaceId ||
      typeof rawDoc.url !== "string" ||
      typeof rawDoc.title !== "string" ||
      typeof rawDoc.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(rawDoc.sha256) ||
      typeof rawDoc.byteLength !== "number" ||
      rawDoc.byteLength < 0 ||
      typeof rawDoc.estimatedTokens !== "number" ||
      rawDoc.estimatedTokens < 0 ||
      typeof rawDoc.termCount !== "number" ||
      !Number.isInteger(rawDoc.termCount) ||
      rawDoc.termCount < 0 ||
      typeof rawDoc.capturedAtMs !== "number" ||
      !Array.isArray(rawDoc.tags)
    ) {
      throw new Error(`archive doc metadata invalid for ${docId}`);
    }
    const meta: ArchiveDocMeta = {
      id: docId,
      spaceId: expectedSpaceId,
      url: rawDoc.url,
      title: rawDoc.title,
      sha256: rawDoc.sha256,
      byteLength: rawDoc.byteLength,
      estimatedTokens: rawDoc.estimatedTokens,
      termCount: rawDoc.termCount,
      capturedAtMs: rawDoc.capturedAtMs,
      tags: rawDoc.tags.filter((t): t is string => typeof t === "string"),
      strippedCount:
        typeof rawDoc.strippedCount === "number" ? rawDoc.strippedCount : 0,
      injectionCount:
        typeof rawDoc.injectionCount === "number" ? rawDoc.injectionCount : 0,
      ...(typeof rawDoc.snapshotEpoch === "string" ||
      typeof rawDoc.snapshotEpoch === "number"
        ? { snapshotEpoch: rawDoc.snapshotEpoch }
        : {}),
    };
    index.docs[docId] = meta;
  }

  for (const hash of Object.keys(rawValue.byHash)) {
    if (FORBIDDEN_KEYS.has(hash) || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error("archive index byHash key invalid");
    }
    const docId = rawValue.byHash[hash];
    if (typeof docId !== "string" || !Object.hasOwn(index.docs, docId)) {
      throw new Error("archive index byHash dangling reference");
    }
    index.byHash[hash] = docId;
  }

  if (rawValue.byUrlEpoch !== undefined) {
    if (!isPlainRecord(rawValue.byUrlEpoch)) {
      throw new Error("archive index byUrlEpoch invalid");
    }
    for (const epochKey of Object.keys(rawValue.byUrlEpoch)) {
      if (FORBIDDEN_KEYS.has(epochKey)) continue;
      const docId = rawValue.byUrlEpoch[epochKey];
      if (typeof docId !== "string" || !Object.hasOwn(index.docs, docId)) {
        throw new Error("archive index byUrlEpoch dangling reference");
      }
      index.byUrlEpoch[epochKey] = docId;
    }
  }

  for (const term of Object.keys(rawValue.postings)) {
    // `__proto__` cannot appear as an indexed token, and Object.create(null) handles `constructor`.
    if (term === "__proto__") continue;
    const rawPosting = rawValue.postings[term];
    if (!isPlainRecord(rawPosting)) {
      throw new Error("archive index posting entry invalid");
    }
    const posting = nullMap<number>();
    for (const docId of Object.keys(rawPosting)) {
      if (FORBIDDEN_KEYS.has(docId) || !Object.hasOwn(index.docs, docId)) {
        throw new Error("archive index posting dangling doc id");
      }
      const tf = rawPosting[docId];
      if (typeof tf !== "number" || !Number.isInteger(tf) || tf <= 0) {
        throw new Error("archive index posting tf invalid");
      }
      posting[docId] = tf;
    }
    index.postings[term] = posting;
  }

  return index;
}

async function ensureDir0700(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  await chmod(dirPath, 0o700).catch(() => {});
}

async function writeAtomic0600(
  filePath: string,
  content: string,
  maxBytes: number,
  ownedDirs: readonly string[],
): Promise<void> {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > maxBytes) {
    throw egoError(
      "ARCHIVE_PAYLOAD_TOO_LARGE",
      `archive payload (${bytes} bytes) exceeds limit (${maxBytes} bytes)`,
    );
  }
  for (const d of ownedDirs) {
    await ensureDir0700(d);
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close();
  await chmod(tmp, 0o600);
  await rename(tmp, filePath);
  try {
    const dirHandle = await open(dirname(filePath), "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is best effort on filesystems that reject it.
  }
}

async function readRegularFileChecked(
  filePath: string,
  maxBytes: number,
): Promise<string> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("archive file is not a regular file");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error("archive file owner mismatch");
  }
  if (info.size > maxBytes) {
    throw new Error("archive file exceeds maximum allowed bytes");
  }
  return readFile(filePath, "utf8");
}

function sanitizeAttribute(value: string): string {
  const cleaned = stripInvisibleChars(String(value ?? "")).text;
  return cleaned.replace(/[\r\n<>"]/g, (ch) => {
    if (ch === '"') return "'";
    if (ch === "\r" || ch === "\n") return " ";
    return "";
  });
}

function buildSnippet(markdown: string, terms: readonly string[]): string {
  const collapsed = markdown.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= 240) return collapsed;

  const lower = collapsed.toLowerCase();
  let bestIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
    }
  }
  if (bestIdx === -1) {
    return `${collapsed.slice(0, 237)}...`;
  }
  const start = Math.max(0, bestIdx - 60);
  const end = Math.min(collapsed.length, start + 240);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < collapsed.length ? "..." : "";
  return `${prefix}${collapsed.slice(start, end)}${suffix}`;
}

/**
 * Space-scoped offline sanitized Markdown archive with SHA-256 + (url, snapshotEpoch)
 * deduplication, O(k) inverted BM25+ search, and token-bounded @id context assembly.
 */
export class SnapshotArchiveStore {
  readonly rootDir: string;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(stateDir: string) {
    this.rootDir = join(resolve(stateDir), "archives");
  }

  private spacePaths(spaceId: string) {
    const validSpace = validateSpaceId(spaceId);
    const spaceDir = join(this.rootDir, validSpace);
    const blobsDir = join(spaceDir, "blobs");
    const indexFile = join(spaceDir, "index.json");
    const quarantineFile = join(spaceDir, "index.json.quarantine");
    return { validSpace, spaceDir, blobsDir, indexFile, quarantineFile };
  }

  private async withSpaceLock<T>(
    spaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.locks.get(spaceId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(spaceId, settled);
    try {
      return await next;
    } finally {
      if (this.locks.get(spaceId) === settled) {
        this.locks.delete(spaceId);
      }
    }
  }

  private async assertSafeSpaceDir(spaceDir: string): Promise<void> {
    try {
      const info = await lstat(spaceDir);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw egoError(
          "ARCHIVE_FAILED",
          "space archive directory is not a regular directory",
        );
      }
    } catch (error: any) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
  }

  private async loadSpaceIndex(spaceId: string): Promise<SpaceArchiveIndex> {
    const { validSpace, spaceDir, indexFile, quarantineFile } =
      this.spacePaths(spaceId);
    await this.assertSafeSpaceDir(spaceDir);

    let rawText: string;
    try {
      await lstat(indexFile);
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return emptySpaceIndex(validSpace);
      }
      throw error;
    }

    try {
      rawText = await readRegularFileChecked(
        indexFile,
        MAX_ARCHIVE_INDEX_BYTES,
      );
      const parsed = JSON.parse(rawText);
      return validateAndHydrateIndex(parsed, validSpace);
    } catch {
      await rename(indexFile, quarantineFile).catch(() => {});
      return emptySpaceIndex(validSpace);
    }
  }

  private async saveSpaceIndex(
    spaceId: string,
    index: SpaceArchiveIndex,
  ): Promise<void> {
    const { spaceDir, blobsDir, indexFile } = this.spacePaths(spaceId);
    index.updatedAtMs = Date.now();
    const payload = `${JSON.stringify(index)}\n`;
    await writeAtomic0600(indexFile, payload, MAX_ARCHIVE_INDEX_BYTES, [
      this.rootDir,
      spaceDir,
      blobsDir,
    ]);
  }

  private async readBlob(spaceId: string, sha256: string): Promise<string> {
    const { blobsDir } = this.spacePaths(spaceId);
    const blobFile = join(blobsDir, `${sha256}.md`);
    try {
      return await readRegularFileChecked(blobFile, MAX_ARCHIVE_DOC_BYTES);
    } catch (error: any) {
      throw egoError(
        "ARCHIVE_FAILED",
        `failed to read snapshot blob ${sha256}: ${error?.message ?? "unknown error"}`,
      );
    }
  }

  /**
   * Sanitize and persist a Markdown or extracted-article snapshot into `spaceId`,
   * deduplicating by SHA-256 and `(url, snapshotEpoch)`.
   */
  async add(input: ArchiveAddInput): Promise<ArchiveAddResult> {
    const validSpace = validateSpaceId(input.spaceId);
    const canonicalUrl = validateSnapshotUrl(input.url);

    let rawMarkdown: string;
    let extractedTitle = "";
    if (typeof input.markdown === "string") {
      rawMarkdown = input.markdown;
    } else if (input.article) {
      const sanitizedArticle = stripPrototypeKeys(input.article);
      const extracted = extractArticleMarkdown(sanitizedArticle);
      rawMarkdown = extracted.markdown;
      extractedTitle = extracted.title;
    } else {
      throw egoError(
        "ARCHIVE_INVALID_ARGUMENT",
        "archive add requires markdown string or article payload",
      );
    }

    if (Buffer.byteLength(rawMarkdown, "utf8") > MAX_ARCHIVE_DOC_BYTES) {
      throw egoError(
        "ARCHIVE_PAYLOAD_TOO_LARGE",
        `snapshot input exceeds ${MAX_ARCHIVE_DOC_BYTES} bytes`,
      );
    }

    const sanitized = sanitizeArchiveMarkdown(rawMarkdown, {
      knownSecrets: input.knownSecrets,
    });
    const sanitizeSummary: Omit<ArchiveSanitizeResult, "markdown"> = {
      strippedCount: sanitized.strippedCount,
      invisibleCharsRemoved: sanitized.invisibleCharsRemoved,
      htmlBlocksRemoved: sanitized.htmlBlocksRemoved,
      commentsRemoved: sanitized.commentsRemoved,
      boundaryTagsNeutralized: sanitized.boundaryTagsNeutralized,
      warnings: sanitized.warnings,
    };

    const sha256 = createHash("sha256")
      .update(sanitized.markdown, "utf8")
      .digest("hex");
    const epochKey =
      input.snapshotEpoch !== undefined
        ? `${canonicalUrl}\0${String(input.snapshotEpoch)}`
        : undefined;

    return this.withSpaceLock(validSpace, async () => {
      const index = await this.loadSpaceIndex(validSpace);

      const existingByHashId = index.byHash[sha256];
      if (existingByHashId && Object.hasOwn(index.docs, existingByHashId)) {
        return {
          entry: index.docs[existingByHashId],
          deduplicated: true,
          sanitize: sanitizeSummary,
        };
      }
      if (epochKey !== undefined) {
        const existingByEpochId = index.byUrlEpoch[epochKey];
        if (existingByEpochId && Object.hasOwn(index.docs, existingByEpochId)) {
          return {
            entry: index.docs[existingByEpochId],
            deduplicated: true,
            sanitize: sanitizeSummary,
          };
        }
      }

      const rawTitle = input.title ?? (extractedTitle || canonicalUrl);
      const title = stripInvisibleChars(String(rawTitle))
        .text.replace(/\s+/g, " ")
        .trim()
        .slice(0, 512);

      const tagSet = new Set<string>();
      for (const rawTag of input.tags ?? []) {
        if (typeof rawTag !== "string") continue;
        const cleanTag = stripInvisibleChars(rawTag).text.trim().slice(0, 64);
        if (cleanTag && !FORBIDDEN_KEYS.has(cleanTag)) {
          tagSet.add(cleanTag);
        }
        if (tagSet.size >= 32) break;
      }
      const tags = Array.from(tagSet);

      const baseId = `snap_${sha256.slice(0, 16)}`;
      let id = baseId;
      let suffix = 1;
      while (Object.hasOwn(index.docs, id)) {
        id = `${baseId}_${suffix}`;
        suffix += 1;
      }

      const indexText = `${title}\n${tags.join(" ")}\n${sanitized.markdown}`;
      const tokens = tokenizeForBm25(indexText);
      const termFreqs = nullMap<number>();
      for (const tok of tokens) {
        if (tok === "__proto__") continue;
        termFreqs[tok] = (termFreqs[tok] ?? 0) + 1;
      }

      const byteLength = Buffer.byteLength(sanitized.markdown, "utf8");
      const capturedAtMs =
        typeof input.capturedAtMs === "number" &&
        Number.isFinite(input.capturedAtMs)
          ? Math.floor(input.capturedAtMs)
          : Date.now();

      const entry: ArchiveDocMeta = {
        id,
        spaceId: validSpace,
        url: canonicalUrl,
        title: title || canonicalUrl,
        sha256,
        byteLength,
        estimatedTokens: estimateTokens(sanitized.markdown),
        termCount: tokens.length,
        capturedAtMs,
        tags,
        strippedCount: sanitized.strippedCount,
        injectionCount: sanitized.warnings.length,
        ...(input.snapshotEpoch !== undefined
          ? { snapshotEpoch: input.snapshotEpoch }
          : {}),
      };

      const { spaceDir, blobsDir } = this.spacePaths(validSpace);
      const blobFile = join(blobsDir, `${sha256}.md`);
      await writeAtomic0600(
        blobFile,
        sanitized.markdown,
        MAX_ARCHIVE_DOC_BYTES,
        [this.rootDir, spaceDir, blobsDir],
      );

      index.docs[id] = entry;
      index.byHash[sha256] = id;
      if (epochKey !== undefined) {
        index.byUrlEpoch[epochKey] = id;
      }
      index.totalTerms += entry.termCount;
      for (const term of Object.keys(termFreqs)) {
        let posting = index.postings[term];
        if (!posting) {
          posting = nullMap<number>();
          index.postings[term] = posting;
        }
        posting[id] = termFreqs[term];
      }

      await this.saveSpaceIndex(validSpace, index);

      return {
        entry,
        deduplicated: false,
        sanitize: sanitizeSummary,
      };
    });
  }

  /**
   * List archived snapshots in `spaceId`, optionally filtered by tag and capped by limit.
   */
  async list(
    options: { spaceId: string; tag?: string; limit?: number } | string,
  ): Promise<ArchiveDocMeta[]> {
    const opts = typeof options === "string" ? { spaceId: options } : options;
    const validSpace = validateSpaceId(opts.spaceId);
    const index = await this.loadSpaceIndex(validSpace);
    let entries = Object.values(index.docs);
    if (opts.tag) {
      entries = entries.filter((e) => e.tags.includes(opts.tag!));
    }
    entries.sort(
      (a, b) => b.capturedAtMs - a.capturedAtMs || a.id.localeCompare(b.id),
    );
    if (opts.limit !== undefined) {
      const cap = Math.max(0, Math.floor(opts.limit));
      entries = entries.slice(0, cap);
    }
    return entries;
  }

  /**
   * Load metadata and sanitized Markdown for a single snapshot ref (`@id` or `id`).
   */
  async get(
    spaceId: string,
    ref: string,
  ): Promise<{ entry: ArchiveDocMeta; markdown: string } | null>;
  async get(options: {
    spaceId: string;
    id: string;
  }): Promise<{ entry: ArchiveDocMeta; markdown: string } | null>;
  async get(
    spaceIdOrOpts: string | { spaceId: string; id: string },
    maybeRef?: string,
  ): Promise<{ entry: ArchiveDocMeta; markdown: string } | null> {
    const spaceId =
      typeof spaceIdOrOpts === "string" ? spaceIdOrOpts : spaceIdOrOpts.spaceId;
    const rawRef =
      typeof spaceIdOrOpts === "string" ? (maybeRef ?? "") : spaceIdOrOpts.id;

    const validSpace = validateSpaceId(spaceId);
    const id = normalizeArchiveRef(rawRef);
    const index = await this.loadSpaceIndex(validSpace);
    const entry = index.docs[id];
    if (!entry) return null;
    const markdown = await this.readBlob(validSpace, entry.sha256);
    return { entry, markdown };
  }

  /**
   * Delete a snapshot by ref and prune its inverted postings and unreferenced blob.
   */
  async delete(spaceId: string, ref: string): Promise<boolean>;
  async delete(options: { spaceId: string; id: string }): Promise<boolean>;
  async delete(
    spaceIdOrOpts: string | { spaceId: string; id: string },
    maybeRef?: string,
  ): Promise<boolean> {
    const spaceId =
      typeof spaceIdOrOpts === "string" ? spaceIdOrOpts : spaceIdOrOpts.spaceId;
    const rawRef =
      typeof spaceIdOrOpts === "string" ? (maybeRef ?? "") : spaceIdOrOpts.id;

    const validSpace = validateSpaceId(spaceId);
    const id = normalizeArchiveRef(rawRef);

    return this.withSpaceLock(validSpace, async () => {
      const index = await this.loadSpaceIndex(validSpace);
      const existing = index.docs[id];
      if (!existing) return false;

      delete index.docs[id];
      index.totalTerms = Math.max(0, index.totalTerms - existing.termCount);

      if (index.byHash[existing.sha256] === id) {
        delete index.byHash[existing.sha256];
      }
      for (const epochKey of Object.keys(index.byUrlEpoch)) {
        if (index.byUrlEpoch[epochKey] === id) {
          delete index.byUrlEpoch[epochKey];
        }
      }
      for (const term of Object.keys(index.postings)) {
        const posting = index.postings[term];
        if (Object.hasOwn(posting, id)) {
          delete posting[id];
          if (Object.keys(posting).length === 0) {
            delete index.postings[term];
          }
        }
      }

      const hashStillReferenced = Object.values(index.docs).some(
        (doc) => doc.sha256 === existing.sha256,
      );
      if (!hashStillReferenced) {
        const { blobsDir } = this.spacePaths(validSpace);
        await unlink(join(blobsDir, `${existing.sha256}.md`)).catch(() => {});
      }

      await this.saveSpaceIndex(validSpace, index);
      return true;
    });
  }

  /**
   * Search a Space archive in O(k) over inverted postings using non-negative
   * Lucene BM25+ scoring. Avoids reading Markdown blobs unless `includeSnippet` is true.
   */
  async search(options: ArchiveSearchOptions): Promise<{
    hits: ArchiveSearchHit[];
    postingsScanned: number;
    docCount: number;
  }> {
    const validSpace = validateSpaceId(options.spaceId);
    const index = await this.loadSpaceIndex(validSpace);
    const allDocIds = Object.keys(index.docs);
    const N = allDocIds.length;
    const avgdl = N > 0 ? index.totalTerms / N : 0;

    if (N === 0 || avgdl <= 0) {
      return { hits: [], postingsScanned: 0, docCount: N };
    }

    const queryTerms = Array.from(new Set(tokenizeForBm25(options.query)));
    if (queryTerms.length === 0) {
      return { hits: [], postingsScanned: 0, docCount: N };
    }

    const scores = nullMap<number>();
    const matched = nullMap<string[]>();
    let postingsScanned = 0;

    for (const term of queryTerms) {
      if (term === "__proto__") continue;
      const posting = index.postings[term];
      if (!posting) continue;
      const docIds = Object.keys(posting);
      const df = docIds.length;
      if (df === 0) continue;

      // Lucene non-negative IDF guarantees score >= 0 even when df > N/2.
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const docId of docIds) {
        postingsScanned += 1;
        const meta = index.docs[docId];
        if (!meta) continue;
        if (options.tag && !meta.tags.includes(options.tag)) continue;

        const tf = posting[docId];
        const dl = meta.termCount;
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl));
        const tfNorm =
          denom > 0 ? (tf * (BM25_K1 + 1)) / denom + BM25_DELTA : 0;
        const contribution = Math.max(0, idf * tfNorm);

        scores[docId] = (scores[docId] ?? 0) + contribution;
        let termList = matched[docId];
        if (!termList) {
          termList = [];
          matched[docId] = termList;
        }
        termList.push(term);
      }
    }

    const limit =
      options.limit !== undefined
        ? Math.min(200, Math.max(1, Math.floor(options.limit)))
        : 10;

    const rankedIds = Object.keys(scores)
      .sort((a, b) => {
        const diff = scores[b] - scores[a];
        if (diff !== 0) return diff;
        const timeDiff =
          index.docs[b].capturedAtMs - index.docs[a].capturedAtMs;
        if (timeDiff !== 0) return timeDiff;
        return a.localeCompare(b);
      })
      .slice(0, limit);

    const hits: ArchiveSearchHit[] = [];
    for (const docId of rankedIds) {
      const entry = index.docs[docId];
      const hit: ArchiveSearchHit = {
        entry,
        score: scores[docId],
        matchedTerms: matched[docId],
      };
      if (options.includeSnippet) {
        const markdown = await this.readBlob(validSpace, entry.sha256);
        hit.snippet = buildSnippet(markdown, matched[docId]);
      }
      hits.push(hit);
    }

    return { hits, postingsScanned, docCount: N };
  }

  /**
   * Assemble multi-source context from explicit `@id` refs and/or a BM25+ query,
   * strictly bounded by `maxTokens` using code-point-safe binary truncation.
   */
  async assembleContext(
    options: ArchiveContextOptions,
  ): Promise<ArchiveContextResult> {
    const validSpace = validateSpaceId(options.spaceId);
    const maxTokens =
      options.maxTokens !== undefined
        ? Math.floor(options.maxTokens)
        : DEFAULT_CONTEXT_MAX_TOKENS;
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
      throw egoError(
        "ARCHIVE_INVALID_ARGUMENT",
        "maxTokens must be a positive integer",
      );
    }

    const limit =
      options.limit !== undefined
        ? Math.min(200, Math.max(1, Math.floor(options.limit)))
        : 10;

    const index = await this.loadSpaceIndex(validSpace);
    const missingRefs: string[] = [];
    const seen = new Set<string>();
    const selected: Array<{ entry: ArchiveDocMeta; score?: number }> = [];

    for (const rawRef of options.refs ?? []) {
      const id = normalizeArchiveRef(rawRef);
      const entry = index.docs[id];
      if (!entry) {
        missingRefs.push(id);
        continue;
      }
      if (!seen.has(id)) {
        seen.add(id);
        selected.push({ entry });
      }
    }

    if (options.query && options.query.trim().length > 0) {
      const searchRes = await this.search({
        spaceId: validSpace,
        query: options.query,
        limit,
      });
      for (const hit of searchRes.hits) {
        if (!seen.has(hit.entry.id)) {
          seen.add(hit.entry.id);
          selected.push({ entry: hit.entry, score: hit.score });
        }
      }
    } else if (!options.refs || options.refs.length === 0) {
      const recent = await this.list({ spaceId: validSpace, limit });
      for (const entry of recent) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          selected.push({ entry });
        }
      }
    }

    const capped = selected.slice(0, limit);
    const loadedSources: Array<{
      entry: ArchiveDocMeta;
      markdown: string;
      score?: number;
    }> = [];
    for (const item of capped) {
      const markdown = await this.readBlob(validSpace, item.entry.sha256);
      loadedSources.push({
        entry: item.entry,
        markdown,
        ...(item.score !== undefined ? { score: item.score } : {}),
      });
    }

    const assembledBlocks: string[] = [];
    const items: ArchiveContextItem[] = [];
    let anyTruncated = capped.length < selected.length;

    for (let i = 0; i < loadedSources.length; i += 1) {
      const src = loadedSources[i];
      const prefix =
        assembledBlocks.length > 0 ? `${assembledBlocks.join("\n\n")}\n\n` : "";
      const usedTokens = prefix ? estimateTokens(prefix) : 0;
      if (usedTokens >= maxTokens) {
        anyTruncated = true;
        break;
      }

      const openTag = `<archived_snapshot id="${src.entry.id}" url="${sanitizeAttribute(src.entry.url)}" title="${sanitizeAttribute(src.entry.title)}">`;
      const closeTag = `</archived_snapshot>`;
      const fullBlock = `${openTag}\n${src.markdown}\n${closeTag}`;

      const remainingItems = loadedSources.length - i;
      const availTokens = maxTokens - usedTokens;
      const sepReserve = Math.max(0, (remainingItems - 1) * 2);
      const fairShare = Math.max(
        1,
        Math.floor((availTokens - sepReserve) / remainingItems),
      );
      const targetTotalTokens = Math.min(maxTokens, usedTokens + fairShare);

      if (estimateTokens(prefix + fullBlock) <= targetTotalTokens) {
        assembledBlocks.push(fullBlock);
        items.push({
          id: src.entry.id,
          url: src.entry.url,
          title: src.entry.title,
          sha256: src.entry.sha256,
          estimatedTokens: estimateTokens(fullBlock),
          truncated: false,
          ...(src.score !== undefined ? { score: src.score } : {}),
        });
        continue;
      }

      // Check if an empty truncated shell fits within the remaining budget.
      const minTruncatedBlock = `${openTag}\n...[truncated]\n${closeTag}`;
      if (estimateTokens(prefix + minTruncatedBlock) > maxTokens) {
        anyTruncated = true;
        break;
      }

      // Use code points (Array.from) so truncation never splits UTF-16 surrogate pairs.
      const codePoints = Array.from(src.markdown);
      let lo = 0;
      let hi = codePoints.length;
      const searchCap =
        estimateTokens(prefix + minTruncatedBlock) <= targetTotalTokens
          ? targetTotalTokens
          : maxTokens;

      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const slice = codePoints.slice(0, mid).join("");
        const candidateBlock = `${openTag}\n${slice}\n...[truncated]\n${closeTag}`;
        if (estimateTokens(prefix + candidateBlock) <= searchCap) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }

      const truncatedBody = codePoints.slice(0, lo).join("");
      const truncatedBlock = `${openTag}\n${truncatedBody}\n...[truncated]\n${closeTag}`;
      assembledBlocks.push(truncatedBlock);
      anyTruncated = true;
      items.push({
        id: src.entry.id,
        url: src.entry.url,
        title: src.entry.title,
        sha256: src.entry.sha256,
        estimatedTokens: estimateTokens(truncatedBlock),
        truncated: true,
        ...(src.score !== undefined ? { score: src.score } : {}),
      });
    }

    let context = assembledBlocks.join("\n\n");
    while (assembledBlocks.length > 0 && estimateTokens(context) > maxTokens) {
      assembledBlocks.pop();
      items.pop();
      anyTruncated = true;
      context = assembledBlocks.join("\n\n");
    }

    const totalTokens = estimateTokens(context);
    return {
      spaceId: validSpace,
      context,
      totalTokens,
      maxTokens,
      items,
      missingRefs,
      truncated: anyTruncated,
    };
  }
}

/**
 * Parse `cairn archive` CLI arguments without performing I/O.
 */
export function parseArchiveArgs(argv: readonly string[]): ParsedArchiveArgs {
  const args = argv[0] === "archive" ? argv.slice(1) : argv;
  const jsonRequested = args.includes("--json");
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    return { kind: "help" };
  }

  const sub = args[0];
  if (
    sub !== "add" &&
    sub !== "list" &&
    sub !== "get" &&
    sub !== "search" &&
    sub !== "context" &&
    sub !== "delete"
  ) {
    return {
      kind: "error",
      message: `unknown archive subcommand: ${sub}`,
      json: jsonRequested,
    };
  }

  let spaceId: string | undefined;
  let url: string | undefined;
  let title: string | undefined;
  let fromFile: string | undefined;
  const tags: string[] = [];
  let id: string | undefined;
  let query: string | undefined;
  const refs: string[] = [];
  let limit: number | undefined;
  let maxTokens: number | undefined;
  let includeSnippet = false;
  let tag: string | undefined;
  let stateDir: string | undefined;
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

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--snippet") {
      if (sub !== "search") {
        return {
          kind: "error",
          message: "--snippet is only valid for archive search",
          json: jsonRequested,
        };
      }
      includeSnippet = true;
      continue;
    }

    const matchFlag = (name: string) =>
      arg === name || arg.startsWith(`${name}=`);
    const inlineOf = (name: string) =>
      arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : undefined;

    if (matchFlag("--space")) {
      const res = takeValue("--space", inlineOf("--space"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      spaceId = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--state-dir")) {
      const res = takeValue("--state-dir", inlineOf("--state-dir"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      stateDir = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--url")) {
      if (sub !== "add") {
        return {
          kind: "error",
          message: `--url is only valid for archive add`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--url", inlineOf("--url"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      url = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--title")) {
      if (sub !== "add") {
        return {
          kind: "error",
          message: `--title is only valid for archive add`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--title", inlineOf("--title"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      title = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--from-file")) {
      if (sub !== "add") {
        return {
          kind: "error",
          message: `--from-file is only valid for archive add`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--from-file", inlineOf("--from-file"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      fromFile = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--tag")) {
      if (sub !== "add" && sub !== "list" && sub !== "search") {
        return {
          kind: "error",
          message: `--tag is not valid for archive ${sub}`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--tag", inlineOf("--tag"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      if (sub === "add") {
        tags.push(res.value);
      } else {
        tag = res.value;
      }
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--id")) {
      if (sub !== "get" && sub !== "delete") {
        return {
          kind: "error",
          message: `--id is only valid for archive get/delete`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--id", inlineOf("--id"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      id = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--query")) {
      if (sub !== "search" && sub !== "context") {
        return {
          kind: "error",
          message: `--query is only valid for archive search/context`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--query", inlineOf("--query"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      query = res.value;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--ref")) {
      if (sub !== "context") {
        return {
          kind: "error",
          message: `--ref is only valid for archive context`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--ref", inlineOf("--ref"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      refs.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--limit")) {
      if (sub !== "list" && sub !== "search" && sub !== "context") {
        return {
          kind: "error",
          message: `--limit is not valid for archive ${sub}`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--limit", inlineOf("--limit"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      const parsedNum = Number(res.value);
      if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
        return {
          kind: "error",
          message: "--limit must be a positive integer",
          json: jsonRequested,
        };
      }
      limit = parsedNum;
      i = res.nextIndex;
      continue;
    }
    if (matchFlag("--max-tokens")) {
      if (sub !== "context") {
        return {
          kind: "error",
          message: `--max-tokens is only valid for archive context`,
          json: jsonRequested,
        };
      }
      const res = takeValue("--max-tokens", inlineOf("--max-tokens"), i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      const parsedNum = Number(res.value);
      if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
        return {
          kind: "error",
          message: "--max-tokens must be a positive integer",
          json: jsonRequested,
        };
      }
      maxTokens = parsedNum;
      i = res.nextIndex;
      continue;
    }

    return {
      kind: "error",
      message: `unknown or unexpected argument: ${arg}`,
      json: jsonRequested,
    };
  }

  if (!spaceId) {
    return {
      kind: "error",
      message: `archive ${sub} requires --space <id>`,
      json: jsonRequested,
    };
  }
  if (sub === "add" && !url) {
    return {
      kind: "error",
      message: "archive add requires --url <url>",
      json: jsonRequested,
    };
  }
  if ((sub === "get" || sub === "delete") && !id) {
    return {
      kind: "error",
      message: `archive ${sub} requires --id <@id|id>`,
      json: jsonRequested,
    };
  }
  if (sub === "search" && !query) {
    return {
      kind: "error",
      message: "archive search requires --query <q>",
      json: jsonRequested,
    };
  }

  return {
    kind: "command",
    action: sub,
    spaceId,
    url,
    title,
    fromFile,
    tags,
    id,
    query,
    refs,
    limit,
    maxTokens,
    includeSnippet,
    tag,
    stateDir,
    json,
  };
}

function readAllStream(stream: ReadableLike): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let totalBytes = 0;
    const chunks: string[] = [];
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > MAX_ARCHIVE_DOC_BYTES) {
        rejectPromise(
          egoError(
            "ARCHIVE_PAYLOAD_TOO_LARGE",
            `stdin snapshot exceeds ${MAX_ARCHIVE_DOC_BYTES} bytes`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => resolvePromise(chunks.join("")));
    stream.on("error", rejectPromise);
  });
}

async function readMarkdownSource(
  fromFile: string | undefined,
  options: RunArchiveCliOptions,
): Promise<string> {
  if (
    fromFile === "-" ||
    (fromFile === undefined && options.stdinText !== undefined)
  ) {
    const text =
      options.stdinText !== undefined
        ? options.stdinText
        : options.stdin
          ? await readAllStream(options.stdin)
          : await readAllStream(process.stdin);
    if (Buffer.byteLength(text, "utf8") > MAX_ARCHIVE_DOC_BYTES) {
      throw egoError(
        "ARCHIVE_PAYLOAD_TOO_LARGE",
        `stdin snapshot exceeds ${MAX_ARCHIVE_DOC_BYTES} bytes`,
      );
    }
    return text;
  }
  if (fromFile === undefined) {
    if (options.stdin) {
      return readAllStream(options.stdin);
    }
    throw egoError(
      "ARCHIVE_INVALID_ARGUMENT",
      "archive add requires --from-file <path|->",
    );
  }

  const resolved = resolve(fromFile);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw egoError(
      "ARCHIVE_INVALID_ARGUMENT",
      "archive --from-file path is not a regular file",
    );
  }
  if (info.size > MAX_ARCHIVE_DOC_BYTES) {
    throw egoError(
      "ARCHIVE_PAYLOAD_TOO_LARGE",
      `snapshot file exceeds ${MAX_ARCHIVE_DOC_BYTES} bytes`,
    );
  }
  return readFile(resolved, "utf8");
}

/**
 * Execute the `cairn archive` CLI command and return a process exit code.
 */
export async function runArchiveCli(
  options: RunArchiveCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const parsed = parseArchiveArgs(options.argv);

  if (parsed.kind === "help") {
    stdout.write(ARCHIVE_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: "ARCHIVE_INVALID_ARGUMENT", error: parsed.message })}\n`,
      );
    } else {
      stderr.write(`cairn archive: ${parsed.message}\n`);
    }
    return 2;
  }

  try {
    const store = new SnapshotArchiveStore(
      resolveStateDir(parsed.stateDir, env),
    );

    if (parsed.action === "add") {
      const markdown = await readMarkdownSource(parsed.fromFile, options);
      const res = await store.add({
        spaceId: parsed.spaceId,
        url: parsed.url!,
        title: parsed.title,
        markdown,
        tags: parsed.tags,
      });
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "add", ...res })}\n`,
        );
      } else {
        stdout.write(
          `cairn archive add: id=${res.entry.id} space=${res.entry.spaceId} deduplicated=${res.deduplicated} tokens=${res.entry.estimatedTokens} stripped=${res.sanitize.strippedCount}\n`,
        );
      }
      return 0;
    }

    if (parsed.action === "list") {
      const entries = await store.list({
        spaceId: parsed.spaceId,
        tag: parsed.tag,
        limit: parsed.limit,
      });
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "list", spaceId: parsed.spaceId, count: entries.length, entries })}\n`,
        );
      } else {
        for (const e of entries) {
          stdout.write(
            `${e.id}\t${e.estimatedTokens}tok\t${e.url}\t${e.title}\n`,
          );
        }
      }
      return 0;
    }

    if (parsed.action === "get") {
      const doc = await store.get({ spaceId: parsed.spaceId, id: parsed.id! });
      if (!doc) {
        throw egoError("ARCHIVE_NOT_FOUND", `snapshot not found: ${parsed.id}`);
      }
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "get", spaceId: parsed.spaceId, entry: doc.entry, markdown: doc.markdown })}\n`,
        );
      } else {
        stdout.write(`${doc.markdown}\n`);
      }
      return 0;
    }

    if (parsed.action === "delete") {
      const deleted = await store.delete({
        spaceId: parsed.spaceId,
        id: parsed.id!,
      });
      if (!deleted) {
        throw egoError("ARCHIVE_NOT_FOUND", `snapshot not found: ${parsed.id}`);
      }
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "delete", spaceId: parsed.spaceId, id: normalizeArchiveRef(parsed.id!), deleted: true })}\n`,
        );
      } else {
        stdout.write(
          `cairn archive delete: id=${normalizeArchiveRef(parsed.id!)} space=${parsed.spaceId} deleted=true\n`,
        );
      }
      return 0;
    }

    if (parsed.action === "search") {
      const res = await store.search({
        spaceId: parsed.spaceId,
        query: parsed.query!,
        limit: parsed.limit,
        includeSnippet: parsed.includeSnippet,
        tag: parsed.tag,
      });
      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ok: true, action: "search", spaceId: parsed.spaceId, query: parsed.query, ...res })}\n`,
        );
      } else {
        for (const hit of res.hits) {
          stdout.write(
            `${hit.entry.id}\tscore=${hit.score.toFixed(4)}\t${hit.entry.url}\t${hit.entry.title}\n`,
          );
        }
      }
      return 0;
    }

    const res = await store.assembleContext({
      spaceId: parsed.spaceId,
      refs: parsed.refs,
      query: parsed.query,
      maxTokens: parsed.maxTokens,
      limit: parsed.limit,
    });
    if (parsed.json) {
      stdout.write(
        `${JSON.stringify({ ok: true, action: "context", ...res })}\n`,
      );
    } else {
      stdout.write(res.context ? `${res.context}\n` : "");
    }
    return 0;
  } catch (error: any) {
    const errorCode =
      typeof error?.error_code === "string"
        ? error.error_code
        : "ARCHIVE_FAILED";
    const safeMessage =
      typeof error?.message === "string"
        ? error.message
        : "archive operation failed";
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: errorCode, error: safeMessage })}\n`,
      );
    } else {
      stderr.write(`cairn archive (${errorCode}): ${safeMessage}\n`);
    }
    return VALIDATION_ERROR_CODES.has(errorCode) ? 2 : 1;
  }
}
