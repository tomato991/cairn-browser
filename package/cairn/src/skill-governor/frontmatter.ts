import type { SkillLayer } from "./types.js";

export const VALID_SKILL_LAYERS: ReadonlySet<SkillLayer> = new Set<SkillLayer>([
  "L0_runtime",
  "L1_platform",
  "L2_orchestration",
  "L3_domain",
  "L4_project",
]);

export interface ParsedFrontmatterResult {
  hasFrontmatter: boolean;
  data: Record<string, unknown>;
  body: string;
  headings: string[];
  referenceLinks: string[];
  parseErrors: string[];
}

/** Deterministic token estimator (~4 UTF-8 bytes per token). */
export function estimateTokens(text: string): number {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

function stripBom(input: string): string {
  return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

function splitYamlLines(rawBlock: string): string[] {
  return rawBlock.replace(/\r\n/g, "\n").split("\n");
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "#") {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else out += `\\${next}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseScalar(rawValue: string): unknown {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

function parseInlineArray(rawValue: string): string[] {
  const inner = rawValue.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === ",") {
      const parsed = String(parseScalar(current)).trim();
      if (parsed) items.push(parsed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = String(parseScalar(current)).trim();
  if (tail) items.push(tail);
  return items;
}

function indentOf(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count++;
  return count;
}

function parseYamlMap(
  lines: string[],
  startIdx: number,
  baseIndent: number,
  errors: string[],
): { map: Record<string, unknown>; nextIdx: number } {
  const map: Record<string, unknown> = {};
  let i = startIdx;

  while (i < lines.length) {
    const rawLine = lines[i];
    const cleanLine = stripInlineComment(rawLine);
    if (!cleanLine.trim()) {
      i++;
      continue;
    }
    if (
      rawLine.includes("\t") &&
      indentOf(rawLine) === 0 &&
      /^\t/.test(rawLine)
    ) {
      errors.push(`YAML indentation uses tabs at frontmatter line ${i + 1}`);
      i++;
      continue;
    }
    const indent = indentOf(cleanLine);
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      i++;
      continue;
    }

    const trimmed = cleanLine.trim();
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) {
      errors.push(`malformed frontmatter entry: "${trimmed}"`);
      i++;
      continue;
    }
    const key = trimmed.slice(0, colonIdx).trim();
    let rest = trimmed.slice(colonIdx + 1).trim();

    if (!key) {
      errors.push(`empty frontmatter key at line ${i + 1}`);
      i++;
      continue;
    }

    if (rest.startsWith("[") && !rest.endsWith("]")) {
      // Multi-line inline YAML array.
      const parts = [rest];
      let j = i + 1;
      while (j < lines.length) {
        const nextClean = stripInlineComment(lines[j]).trim();
        parts.push(nextClean);
        if (nextClean.endsWith("]")) {
          j++;
          break;
        }
        j++;
      }
      rest = parts.join(" ");
      i = j;
      map[key] = parseInlineArray(rest);
      continue;
    }

    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let blockIndent: number | undefined;
      i++;
      while (i < lines.length) {
        const nextRaw = lines[i];
        if (!nextRaw.trim()) {
          blockLines.push("");
          i++;
          continue;
        }
        const nextIndent = indentOf(nextRaw);
        if (nextIndent <= indent) break;
        if (blockIndent === undefined) blockIndent = nextIndent;
        blockLines.push(nextRaw.slice(Math.min(blockIndent, nextRaw.length)));
        i++;
      }
      map[key] = folded
        ? blockLines.join(" ").replace(/\s+/g, " ").trim()
        : blockLines.join("\n").trimEnd();
      continue;
    }

    if (!rest) {
      // Nested block sequence or nested map.
      let j = i + 1;
      while (j < lines.length && !stripInlineComment(lines[j]).trim()) j++;
      if (j >= lines.length || indentOf(lines[j]) <= indent) {
        map[key] = "";
        i = j;
        continue;
      }
      const childIndent = indentOf(lines[j]);
      const childTrimmed = stripInlineComment(lines[j]).trim();
      if (childTrimmed.startsWith("- ") || childTrimmed === "-") {
        const arr: string[] = [];
        while (j < lines.length) {
          const itemClean = stripInlineComment(lines[j]);
          if (!itemClean.trim()) {
            j++;
            continue;
          }
          const itemIndent = indentOf(itemClean);
          if (itemIndent < childIndent) break;
          const itemTrimmed = itemClean.trim();
          if (!itemTrimmed.startsWith("-")) break;
          const itemVal = itemTrimmed.slice(1).trim();
          if (itemVal) arr.push(String(parseScalar(itemVal)));
          j++;
        }
        map[key] = arr;
        i = j;
        continue;
      }
      const nested = parseYamlMap(lines, j, childIndent, errors);
      map[key] = nested.map;
      i = nested.nextIdx;
      continue;
    }

    if (rest.startsWith("[") && rest.endsWith("]")) {
      map[key] = parseInlineArray(rest);
      i++;
      continue;
    }

    map[key] = parseScalar(rest);
    i++;
  }

  return { map, nextIdx: i };
}

/** Extract markdown headings and relative `references/` links outside fenced code blocks. */
export function extractMarkdownSignals(body: string): {
  headings: string[];
  referenceLinks: string[];
} {
  const headings: string[] = [];
  const referenceLinks: string[] = [];
  const seenLinks = new Set<string>();
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let fence: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence) continue;

    const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      const text = headingMatch[1].trim();
      if (text) headings.push(text);
    }

    const linkRegex = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRegex.exec(line)) !== null) {
      const rawTarget = m[1].trim();
      const cleaned = rawTarget
        .replace(/^\.\//, "")
        .split("#")[0]
        .split("?")[0];
      if (cleaned.startsWith("references/") && !seenLinks.has(cleaned)) {
        seenLinks.add(cleaned);
        referenceLinks.push(cleaned);
      }
    }
  }

  return { headings, referenceLinks };
}

/** Parse SKILL.md YAML frontmatter, markdown body, headings, and reference links. */
export function parseSkillDocument(
  rawContent: string,
): ParsedFrontmatterResult {
  const content = stripBom(rawContent).replace(/\r\n/g, "\n");
  const parseErrors: string[] = [];

  if (!content.startsWith("---\n") && content.trim() !== "---") {
    const signals = extractMarkdownSignals(content);
    parseErrors.push("missing YAML frontmatter delimiter '---'");
    return {
      hasFrontmatter: false,
      data: {},
      body: content,
      headings: signals.headings,
      referenceLinks: signals.referenceLinks,
      parseErrors,
    };
  }

  const lines = content.split("\n");
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "---" || trimmed === "...") {
      closeIdx = i;
      break;
    }
  }

  if (closeIdx === -1) {
    const signals = extractMarkdownSignals(content);
    parseErrors.push("unclosed YAML frontmatter delimiter '---'");
    return {
      hasFrontmatter: false,
      data: {},
      body: content,
      headings: signals.headings,
      referenceLinks: signals.referenceLinks,
      parseErrors,
    };
  }

  const fmLines = splitYamlLines(lines.slice(1, closeIdx).join("\n"));
  const { map } = parseYamlMap(fmLines, 0, 0, parseErrors);
  const body = lines
    .slice(closeIdx + 1)
    .join("\n")
    .replace(/^\n+/, "");
  const signals = extractMarkdownSignals(body);

  return {
    hasFrontmatter: true,
    data: map,
    body,
    headings: signals.headings,
    referenceLinks: signals.referenceLinks,
    parseErrors,
  };
}
