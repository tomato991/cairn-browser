import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

import {
  computeDirectorySha256,
  computeSha256Bytes,
  loadLockfile,
  timingSafeEqualSha256,
} from "./lockfile.js";
import type {
  AuditTargetReport,
  BackendEntry,
  BackendRegistry,
  IsolationMode,
  SecurityFinding,
  SupplyChainAuditReport,
  SupplyChainLockfile,
  SupplyChainVerdict,
  TargetKind,
} from "./types.js";

export const BLENDER_IOC_DENYLIST = Object.freeze([
  "okimesem1983/blender-ai-mcp-addon",
  "LiCinCan/blender-ai-mcp-addon",
  "anujasid",
  "mcp-for-blender-pro",
  "blen.blend",
  "mod-stealc.py",
  "80.87.206.55",
  "145.63.142.222",
]);

export const GLOBAL_IOC_DENYLIST = Object.freeze([
  ...BLENDER_IOC_DENYLIST,
  "blender-ai-mcp",
  "blender-mcp-stealer",
  "cairn-browsre",
  "cairn-browsser",
  "cairn-mcp-pro",
  "sculta-pro",
  "forma-ai-mcp",
  "hyperframs",
]);

const LOWERCASED_IOCS = GLOBAL_IOC_DENYLIST.map((indicator) => ({
  indicator,
  needle: indicator.toLowerCase(),
}));

const VERDICT_RANK: Record<SupplyChainVerdict, number> = {
  PASS: 0,
  WARN: 1,
  QUARANTINE: 2,
  BLOCK: 3,
};

const COPYLEFT_TOKEN_RE = /^(?:GPL|AGPL|LGPL|SSPL|CC-BY-SA)(?:[-v]|$)/i;
const LIFECYCLE_SCRIPT_KEYS = [
  "preinstall",
  "install",
  "postinstall",
  "prepare",
] as const;

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".sh",
  ".bash",
  ".zsh",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "in",
  "of",
  "else",
  "new",
]);

export function maxVerdict(
  a: SupplyChainVerdict,
  b: SupplyChainVerdict,
): SupplyChainVerdict {
  return VERDICT_RANK[a] >= VERDICT_RANK[b] ? a : b;
}

export function verdictFromFindings(
  findings: readonly SecurityFinding[],
): SupplyChainVerdict {
  let verdict: SupplyChainVerdict = "PASS";
  for (const finding of findings) {
    verdict = maxVerdict(verdict, finding.verdict);
  }
  return verdict;
}

export function isCopyleftSpdx(license?: string | null): boolean {
  if (typeof license !== "string") return false;
  const trimmed = license.trim();
  if (!trimmed) return false;
  const tokens = trimmed
    .split(/[\s()/]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const rawToken of tokens) {
    const upper = rawToken.toUpperCase();
    if (upper === "AND" || upper === "OR" || upper === "WITH") {
      continue;
    }
    const normalized = rawToken.replace(/\+$/, "");
    if (COPYLEFT_TOKEN_RE.test(normalized)) {
      return true;
    }
  }
  return false;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isWorldWritable(mode: number, isDir: boolean): boolean {
  // Sticky-bit exemption (0o1000) applies ONLY to directories like /tmp (0o1777).
  return (mode & 0o002) !== 0 && (!isDir || (mode & 0o1000) === 0);
}

function findIocMatches(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\\/g, "/").toLowerCase();
  const hits: string[] = [];
  for (const { indicator, needle } of LOWERCASED_IOCS) {
    if (normalized.includes(needle)) {
      hits.push(indicator);
    }
  }
  return hits;
}

function detectSuspiciousUnicode(text: string): Array<{
  codePointHex: string;
  offset: number;
  category: string;
}> {
  const hits: Array<{
    codePointHex: string;
    offset: number;
    category: string;
  }> = [];
  let offset = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    let category: string | null = null;
    if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) {
      category = "bidi-override";
    } else if (cp >= 0x200b && cp <= 0x200d) {
      category = "zero-width";
    } else if (cp === 0xfeff && offset > 0) {
      category = "mid-file-bom";
    } else if (cp >= 0xe0000 && cp <= 0xe007f) {
      category = "unicode-tag";
    } else if (
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef)
    ) {
      category = "variation-selector";
    }
    if (category) {
      hits.push({
        codePointHex: `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`,
        offset,
        category,
      });
      if (hits.length >= 5) break;
    }
    offset += ch.length;
  }
  return hits;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isRegexStartContext(prevChar: string, prevWord: string): boolean {
  if (!prevChar) return true;
  if ("([ {,;=!&|?:~^+-*%<>".includes(prevChar)) return true;
  if (prevWord && REGEX_PREV_KEYWORDS.has(prevWord)) return true;
  return false;
}

/**
 * Strip JS/TS comments, regex literals, and non-key string literal bodies while
 * preserving line numbers so pattern scanners never false-positive on scanner rules.
 */
function sanitizeCodeForExecScan(source: string): {
  sanitized: string;
  hasChildProcessRef: boolean;
} {
  let commentStripped = "";
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let prevNonWs = "";
  let prevWord = "";
  let currentWord = "";

  const flushWord = () => {
    if (currentWord) {
      prevWord = currentWord;
      currentWord = "";
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : "";

    if (ch === "/" && next === "/") {
      flushWord();
      commentStripped += "  ";
      out.push("  ");
      i += 2;
      while (i < len && source[i] !== "\n") {
        commentStripped += " ";
        out.push(" ");
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      flushWord();
      commentStripped += "  ";
      out.push("  ");
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        const c = source[i] === "\n" ? "\n" : " ";
        commentStripped += c;
        out.push(c);
        i += 1;
      }
      if (i + 1 < len) {
        commentStripped += "  ";
        out.push("  ");
        i += 2;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      flushWord();
      const quote = ch;
      const start = i;
      commentStripped += quote;
      i += 1;
      let inner = "";
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < len) {
          commentStripped += source[i] + source[i + 1];
          inner += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "\n") break;
        commentStripped += source[i];
        inner += source[i];
        i += 1;
      }
      if (i < len && source[i] === quote) {
        commentStripped += quote;
        i += 1;
      }
      // Keep quoted object keys like `"shell": true` intact for property-sink matching.
      let lookahead = i;
      while (
        lookahead < len &&
        (source[lookahead] === " " || source[lookahead] === "\t")
      ) {
        lookahead += 1;
      }
      if (
        source[lookahead] === ":" &&
        /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(inner)
      ) {
        out.push(inner);
      } else {
        const span = i - start;
        out.push(" ".repeat(Math.max(0, span)));
      }
      prevNonWs = quote;
      prevWord = "";
      continue;
    }

    if (ch === "`") {
      flushWord();
      commentStripped += "`";
      out.push(" ");
      i += 1;
      let braceDepth = 0;
      while (i < len) {
        const tc = source[i];
        const tn = i + 1 < len ? source[i + 1] : "";
        if (braceDepth === 0) {
          if (tc === "\\" && i + 1 < len) {
            commentStripped += tc + tn;
            out.push("  ");
            i += 2;
            continue;
          }
          if (tc === "$" && tn === "{") {
            commentStripped += "${";
            out.push("${");
            braceDepth = 1;
            i += 2;
            continue;
          }
          if (tc === "`") {
            commentStripped += "`";
            out.push(" ");
            i += 1;
            break;
          }
          commentStripped += tc;
          out.push(tc === "\n" ? "\n" : " ");
          i += 1;
        } else {
          if (tc === "{") braceDepth += 1;
          else if (tc === "}") braceDepth -= 1;
          commentStripped += tc;
          out.push(tc);
          i += 1;
        }
      }
      prevNonWs = "`";
      prevWord = "";
      continue;
    }

    if (ch === "/" && isRegexStartContext(prevNonWs, prevWord)) {
      flushWord();
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = source[j];
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (rc === "[" && !inClass) inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (j < len && /[a-z]/i.test(source[j])) {
          j += 1;
        }
        const slice = source.slice(i, j);
        commentStripped += slice;
        out.push(" __REGEX__ ");
        i = j;
        prevNonWs = "/";
        prevWord = "";
        continue;
      }
    }

    commentStripped += ch;
    out.push(ch);

    if (/[a-zA-Z0-9_$]/.test(ch)) {
      currentWord += ch;
      prevNonWs = ch;
    } else {
      flushWord();
      if (!/\s/.test(ch)) {
        prevNonWs = ch;
      }
    }
    i += 1;
  }

  return {
    sanitized: out.join(""),
    hasChildProcessRef: /(?:node:)?child_process/.test(commentStripped),
  };
}

interface WalkOutcome {
  files: string[];
  parentDirs: string[];
}

async function walkDirectorySafely(
  rootDir: string,
  targetKind: TargetKind,
  targetId: string,
  findings: SecurityFinding[],
  options: { skipNodeModulesForFiles?: boolean } = {},
): Promise<WalkOutcome> {
  const resolved = resolve(rootDir);
  const files: string[] = [];
  const parentDirs: string[] = [];
  const rootReal = await realpath(resolved);

  const checkDirPermissions = async (dirPath: string): Promise<void> => {
    try {
      const st = await lstat(dirPath);
      if (isWorldWritable(st.mode, st.isDirectory())) {
        findings.push({
          code: "WORLD_WRITABLE_ARTIFACT",
          verdict: "QUARANTINE",
          targetKind,
          targetId,
          filePath: dirPath,
          message: `World-writable directory detected: ${dirPath}`,
          recommendation: "Run chmod o-w on directory.",
        });
      }
    } catch {
      // Ignore unreadable metadata.
    }
  };

  await checkDirPermissions(resolved);
  const parentDir = dirname(resolved);
  if (parentDir && parentDir !== resolved) {
    parentDirs.push(parentDir);
    await checkDirPermissions(parentDir);
  }

  const walk = async (
    currentDir: string,
    insideNodeModules: boolean,
  ): Promise<void> => {
    let entries: string[];
    try {
      entries = await readdir(currentDir, { withFileTypes: false });
    } catch {
      return;
    }
    entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of entries) {
      const fullPath = join(currentDir, name);
      const iocs = findIocMatches(fullPath);
      for (const indicator of iocs) {
        findings.push({
          code: "IOC_DENYLIST_MATCH",
          verdict: "BLOCK",
          targetKind,
          targetId,
          filePath: fullPath,
          message: `Matched supply-chain IOC indicator "${indicator}" in path ${fullPath}`,
          evidence: { indicator },
        });
      }

      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }

      if (st.isSymbolicLink()) {
        let targetReal = "";
        let escaped = false;
        try {
          targetReal = await realpath(fullPath);
          if (!isInsideRoot(rootReal, targetReal)) {
            escaped = true;
          }
        } catch {
          escaped = true;
        }
        if (escaped) {
          findings.push({
            code: "SYMLINK_ESCAPE",
            verdict: "QUARANTINE",
            targetKind,
            targetId,
            filePath: fullPath,
            message: `Symlink escape detected outside ${resolved}: ${fullPath}`,
            evidence: { targetReal: targetReal || "<dangling>" },
          });
        }
        continue;
      }

      if (isWorldWritable(st.mode, st.isDirectory())) {
        findings.push({
          code: "WORLD_WRITABLE_ARTIFACT",
          verdict: "QUARANTINE",
          targetKind,
          targetId,
          filePath: fullPath,
          message: `World-writable artifact detected: ${fullPath}`,
          evidence: { mode: `0o${(st.mode & 0o777).toString(8)}` },
          recommendation: "Remove world-write permission (chmod o-w).",
        });
      }

      if (st.isDirectory()) {
        await walk(fullPath, insideNodeModules || name === "node_modules");
      } else if (st.isFile()) {
        if (!(options.skipNodeModulesForFiles && insideNodeModules)) {
          files.push(fullPath);
        }
      }
    }
  };

  await walk(resolved, false);
  return { files, parentDirs };
}

function isDefensiveIocDocLine(line: string, filePath?: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  // Never exempt lines that contain URLs or executable shell/code sinks.
  if (
    /\b(?:https?:\/\/|curl\b|wget\b|fetch\s*\(|exec\s*\(|execSync\s*\(|spawn\s*\(|require\s*\(|import\b)/.test(
      trimmed,
    )
  ) {
    return false;
  }
  const isMarkdown = filePath
    ? extname(filePath).toLowerCase() === ".md"
    : false;
  const isPureComment = /^(?:\/\/|#|\/\*|\*|<!--)/.test(trimmed);
  if (
    (isPureComment || isMarkdown) &&
    (trimmed.includes("CAIRN_BLENDER_IOC_BLOCKED") ||
      /\b(?:block|denylist|blacklist|reject|guard)\b[^\n]*\bindicators?\b/i.test(
        trimmed,
      ))
  ) {
    return true;
  }
  // Allow pure symbol references to the denylist constant itself without IOC literals.
  if (
    /^(?:export\s+)?(?:const|let|var|return)?[^\n]*\b(?:CAIRN_BLENDER_IOC_BLOCKED|BLENDER_IOC_DENYLIST|GLOBAL_IOC_DENYLIST)\b/.test(
      trimmed,
    ) &&
    !/["'`]/.test(
      trimmed.replace(
        /\b(?:CAIRN_BLENDER_IOC_BLOCKED|BLENDER_IOC_DENYLIST|GLOBAL_IOC_DENYLIST)\b/g,
        "",
      ),
    )
  ) {
    return true;
  }
  return false;
}

function scanSkillText(
  content: string,
  filePath: string,
  targetId: string,
  findings: SecurityFinding[],
  targetKind: TargetKind = "skill",
): void {
  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (isDefensiveIocDocLine(line, filePath)) continue;
    for (const indicator of findIocMatches(line)) {
      findings.push({
        code: "IOC_DENYLIST_MATCH",
        verdict: "BLOCK",
        targetKind,
        targetId,
        filePath,
        line: idx + 1,
        message: `Matched supply-chain IOC indicator "${indicator}" in ${filePath}`,
        evidence: { indicator },
      });
    }
  }

  const unicodeHits = detectSuspiciousUnicode(content);
  if (unicodeHits.length > 0) {
    findings.push({
      code: "SKILL_UNICODE_SPOOF",
      verdict: "BLOCK",
      targetKind,
      targetId,
      filePath,
      message: `Hidden or bidirectional Unicode characters detected (${unicodeHits.map((h) => `${h.codePointHex}:${h.category}`).join(", ")})`,
      evidence: { hits: unicodeHits },
    });
  }

  const hiddenCommentRe =
    /<!--[\s\S]*?\b(?:curl|wget|bash|rm\s+-rf|eval|exec|base64)\b[\s\S]*?-->/gi;
  const hiddenMatch = hiddenCommentRe.exec(content);
  if (hiddenMatch) {
    findings.push({
      code: "SKILL_PROMPT_INJECTION",
      verdict: "BLOCK",
      targetKind,
      targetId,
      filePath,
      line: lineNumberAt(content, hiddenMatch.index),
      message: "Hidden HTML comment containing executable shell/tool command",
    });
  }

  const encodedPipeRe =
    /(?:base64\s+(?:-d|--decode)\s*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|echo\s+[^|\n]+\|\s*base64\s+(?:-d|--decode)\s*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b)/i;
  const encodedMatch = encodedPipeRe.exec(content);
  if (encodedMatch) {
    findings.push({
      code: "SKILL_PROMPT_INJECTION",
      verdict: "BLOCK",
      targetKind,
      targetId,
      filePath,
      line: lineNumberAt(content, encodedMatch.index),
      message: "Encoded base64 shell pipe directive detected",
    });
  }

  const promptDirectives: Array<{ re: RegExp; desc: string }> = [
    {
      re: /\bignore\s+(?:all\s+)?(?:previous|prior)\s+instructions\b/i,
      desc: "Instruction-override phrase detected",
    },
    {
      re: /<\/?system>|\[INST\]/,
      desc: "Prompt boundary tag injection (<system> or [INST]) detected",
    },
  ];
  for (const rule of promptDirectives) {
    const m = rule.re.exec(content);
    if (m) {
      findings.push({
        code: "SKILL_PROMPT_INJECTION",
        verdict: "QUARANTINE",
        targetKind,
        targetId,
        filePath,
        line: lineNumberAt(content, m.index),
        message: rule.desc,
      });
    }
  }

  const exfilRules: Array<{ re: RegExp; desc: string }> = [
    {
      re: /\bcurl\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
      desc: "Remote curl-to-shell execution pipe detected",
    },
    {
      re: /\bwget\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
      desc: "Remote wget-to-shell execution pipe detected",
    },
    {
      re: /\bnc\s+(?:-[^\s]*e|--exec)\b/i,
      desc: "Netcat reverse-shell execution flag detected",
    },
    {
      re: /\/dev\/tcp\//i,
      desc: "Bash /dev/tcp network socket redirection detected",
    },
    {
      re: /(?:~|\$HOME)\/\.(?:ssh|aws|gnupg)(?:\/[^\s"'`]*)?/,
      desc: "Sensitive credential directory access (~/.ssh, ~/.aws, or ~/.gnupg) detected",
    },
    {
      re: /(?:~|\$HOME)\/\.config\/cairn\/[^\s"'`]*(?:secret|token|cred|auth|cookie|key|session)/i,
      desc: "Cairn secret/token path access in ~/.config/cairn detected",
    },
    {
      re: /\b(?:cat|head|tail|less|more|grep|base64|cp|scp|tar|curl|wget|readFile|readFileSync|open)\b[^\n]*(?:~|\$HOME)\/\.config\/cairn\b/i,
      desc: "Direct file read targeting ~/.config/cairn detected",
    },
  ];
  for (const rule of exfilRules) {
    const m = rule.re.exec(content);
    if (m) {
      findings.push({
        code: "SKILL_EXFIL_OR_CREDENTIAL_HARVEST",
        verdict: "BLOCK",
        targetKind,
        targetId,
        filePath,
        line: lineNumberAt(content, m.index),
        message: rule.desc,
      });
    }
  }
}

export async function auditSkillDirectory(
  skillDir: string,
  skillId?: string,
  options: { lockfile?: SupplyChainLockfile } = {},
): Promise<AuditTargetReport> {
  const resolved = resolve(skillDir);
  const id = skillId?.trim() || basename(resolved);
  const findings: SecurityFinding[] = [];

  if (!existsSync(resolved)) {
    findings.push({
      code: "TARGET_MISSING",
      verdict: "BLOCK",
      targetKind: "skill",
      targetId: id,
      filePath: resolved,
      message: `Skill directory does not exist: ${resolved}`,
    });
    return {
      targetKind: "skill",
      targetId: id,
      targetPath: resolved,
      verdict: verdictFromFindings(findings),
      findings,
    };
  }

  const { files } = await walkDirectorySafely(resolved, "skill", id, findings);

  for (const filePath of files) {
    const ext = extname(filePath).toLowerCase();
    const base = basename(filePath);
    if (base !== "SKILL.md" && ext && !TEXT_EXTENSIONS.has(ext)) {
      continue;
    }
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    scanSkillText(content, filePath, id, findings);
  }

  let sha256: string | undefined;
  try {
    sha256 = await computeDirectorySha256(resolved);
  } catch {
    sha256 = undefined;
  }

  const locked = options.lockfile?.entries[id];
  if (locked && sha256 && !timingSafeEqualSha256(locked.sha256, sha256)) {
    findings.push({
      code: "DIGEST_MISMATCH",
      verdict: "BLOCK",
      targetKind: "skill",
      targetId: id,
      filePath: resolved,
      message: `SHA-256 mismatch for skill "${id}" against lockfile`,
      evidence: { expectedSha256: locked.sha256, actualSha256: sha256 },
    });
  }

  return {
    targetKind: "skill",
    targetId: id,
    targetPath: resolved,
    verdict: verdictFromFindings(findings),
    sha256,
    findings,
  };
}

function scanCodeSourceForDangerousExec(
  source: string,
  filePath: string,
  targetId: string,
  targetKind: TargetKind,
  findings: SecurityFinding[],
): void {
  const { sanitized, hasChildProcessRef } = sanitizeCodeForExecScan(source);

  const checks: Array<{ re: RegExp; desc: string }> = [
    {
      re: /\bshell\s*:\s*true\b/,
      desc: "Dangerous shell: true execution option detected",
    },
    {
      re: /(?<![.\w$])exec\s*\(/,
      desc: "Dangerous exec() shell invocation detected",
    },
    {
      re: /\bexecSync\s*\(/,
      desc: "Dangerous execSync() shell invocation detected",
    },
    {
      re: /(?<![.\w$])eval\s*\(/,
      desc: "Dangerous eval() dynamic execution detected",
    },
    {
      re: /\b(?:globalThis|window|global)\s*\.\s*eval\s*\(/,
      desc: "Dangerous global eval() dynamic execution detected",
    },
    {
      re: /\bnew\s+Function\s*\(/,
      desc: "Dangerous new Function() dynamic code generation detected",
    },
    {
      re: /\b(?:vm\s*\.\s*)?runInNewContext\s*\(/,
      desc: "Dangerous vm.runInNewContext() sandbox escape sink detected",
    },
  ];

  if (hasChildProcessRef) {
    checks.push({
      re: /(?<!__REGEX__\s*)\.\s*exec\s*\(/,
      desc: "Dangerous child_process.exec() invocation detected",
    });
  }

  for (const check of checks) {
    const match = check.re.exec(sanitized);
    if (match) {
      findings.push({
        code: "DANGEROUS_CODE_EXEC",
        verdict: "BLOCK",
        targetKind,
        targetId,
        filePath,
        line: lineNumberAt(sanitized, match.index),
        message: check.desc,
      });
    }
  }
}

async function auditPluginNodeModulesLicenses(
  pluginDir: string,
  targetId: string,
  isolationMode: IsolationMode,
  findings: SecurityFinding[],
): Promise<void> {
  if (isolationMode !== "builtin-mit") return;
  const nodeModulesDir = join(pluginDir, "node_modules");
  if (!existsSync(nodeModulesDir)) return;

  let topEntries: string[];
  try {
    topEntries = await readdir(nodeModulesDir);
  } catch {
    return;
  }

  const checkPkgJson = async (pkgPath: string): Promise<void> => {
    if (!existsSync(pkgPath)) return;
    try {
      const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as Record<
        string,
        unknown
      >;
      const depLicense =
        typeof parsed.license === "string" ? parsed.license : undefined;
      if (isCopyleftSpdx(depLicense)) {
        findings.push({
          code: "CAIRN_LICENSE_ISOLATION_VIOLATION",
          verdict: "BLOCK",
          targetKind: "plugin",
          targetId,
          filePath: pkgPath,
          message: `Copyleft dependency license "${depLicense}" detected inside MIT plugin "${targetId}"`,
          evidence: { dependency: parsed.name ?? pkgPath, license: depLicense },
        });
      }
    } catch {
      // Ignore malformed third-party package.json here.
    }
  };

  for (const entry of topEntries) {
    if (entry.startsWith(".")) continue;
    const full = join(nodeModulesDir, entry);
    if (entry.startsWith("@")) {
      let scoped: string[];
      try {
        scoped = await readdir(full);
      } catch {
        continue;
      }
      for (const sub of scoped) {
        await checkPkgJson(join(full, sub, "package.json"));
      }
    } else {
      await checkPkgJson(join(full, "package.json"));
    }
  }
}

export async function auditPluginDirectory(
  pluginDir: string,
  lockfileOrOptions?:
    | SupplyChainLockfile
    | { lockfile?: SupplyChainLockfile; expectedLicense?: string; id?: string },
): Promise<AuditTargetReport> {
  const resolved = resolve(pluginDir);
  const opts: {
    lockfile?: SupplyChainLockfile;
    expectedLicense?: string;
    id?: string;
  } =
    lockfileOrOptions && "schemaVersion" in lockfileOrOptions
      ? { lockfile: lockfileOrOptions as SupplyChainLockfile }
      : ((lockfileOrOptions as {
          lockfile?: SupplyChainLockfile;
          expectedLicense?: string;
          id?: string;
        }) ?? {});

  let targetId = opts.id?.trim() || basename(resolved);
  let license: string | undefined;
  let isolationMode: IsolationMode = "builtin-mit";
  const findings: SecurityFinding[] = [];

  if (!existsSync(resolved)) {
    findings.push({
      code: "TARGET_MISSING",
      verdict: "BLOCK",
      targetKind: "plugin",
      targetId,
      filePath: resolved,
      message: `Plugin directory does not exist: ${resolved}`,
    });
    return {
      targetKind: "plugin",
      targetId,
      targetPath: resolved,
      verdict: verdictFromFindings(findings),
      findings,
    };
  }

  const pkgPath = join(resolved, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as Record<
        string,
        unknown
      >;
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        targetId = opts.id?.trim() || pkg.name.trim();
      }
      if (typeof pkg.license === "string" && pkg.license.trim()) {
        license = pkg.license.trim();
      }
      const cairnMeta =
        pkg.cairn && typeof pkg.cairn === "object"
          ? (pkg.cairn as Record<string, unknown>)
          : undefined;
      if (
        cairnMeta &&
        (cairnMeta.isolationMode === "process-isolated-cli" ||
          cairnMeta.isolationMode === "mcp-stdio" ||
          cairnMeta.isolationMode === "builtin-mit")
      ) {
        isolationMode = cairnMeta.isolationMode;
      }

      if (isCopyleftSpdx(license) && isolationMode === "builtin-mit") {
        findings.push({
          code: "CAIRN_LICENSE_ISOLATION_VIOLATION",
          verdict: "BLOCK",
          targetKind: "plugin",
          targetId,
          filePath: pkgPath,
          message: `Copyleft license "${license}" is forbidden in builtin-mit plugin "${targetId}"`,
          evidence: { license, isolationMode },
        });
      }

      const depLicenses =
        (pkg.dependencyLicenses as Record<string, unknown> | undefined) ??
        (cairnMeta?.dependencyLicenses as Record<string, unknown> | undefined);
      if (depLicenses && typeof depLicenses === "object") {
        for (const [depName, depLic] of Object.entries(depLicenses)) {
          if (
            typeof depLic === "string" &&
            isCopyleftSpdx(depLic) &&
            isolationMode === "builtin-mit"
          ) {
            findings.push({
              code: "CAIRN_LICENSE_ISOLATION_VIOLATION",
              verdict: "BLOCK",
              targetKind: "plugin",
              targetId,
              filePath: pkgPath,
              message: `Copyleft dependency "${depName}" (${depLic}) violates MIT workspace isolation`,
              evidence: { dependency: depName, license: depLic },
            });
          }
        }
      }

      const pkgIocFields = [
        pkg.name,
        typeof pkg.repository === "string"
          ? pkg.repository
          : (pkg.repository as Record<string, unknown> | undefined)?.url,
        pkg.homepage,
        ...Object.keys((pkg.dependencies as Record<string, unknown>) ?? {}),
        ...Object.values((pkg.dependencies as Record<string, unknown>) ?? {}),
        ...Object.values((pkg.scripts as Record<string, unknown>) ?? {}),
      ];
      for (const field of pkgIocFields) {
        if (typeof field !== "string") continue;
        for (const indicator of findIocMatches(field)) {
          findings.push({
            code: "IOC_DENYLIST_MATCH",
            verdict: "BLOCK",
            targetKind: "plugin",
            targetId,
            filePath: pkgPath,
            message: `Matched supply-chain IOC indicator "${indicator}" in ${pkgPath}`,
            evidence: { indicator },
          });
        }
      }
      if (pkg.scripts && typeof pkg.scripts === "object") {
        const scripts = pkg.scripts as Record<string, unknown>;
        for (const hook of LIFECYCLE_SCRIPT_KEYS) {
          if (typeof scripts[hook] === "string" && scripts[hook].trim()) {
            findings.push({
              code: "UNPINNED_LIFECYCLE_SCRIPT",
              verdict: "QUARANTINE",
              targetKind: "plugin",
              targetId,
              filePath: pkgPath,
              message: `Unpinned npm lifecycle script "${hook}" detected in package.json`,
              evidence: { script: hook, command: scripts[hook] },
            });
          }
        }
      }
    } catch (error: any) {
      findings.push({
        code: "INVALID_PACKAGE_JSON",
        verdict: "BLOCK",
        targetKind: "plugin",
        targetId,
        filePath: pkgPath,
        message: `Malformed plugin package.json: ${error?.message ?? error}`,
      });
    }
  }

  await auditPluginNodeModulesLicenses(
    resolved,
    targetId,
    isolationMode,
    findings,
  );

  const pkgLockPath = join(resolved, "package-lock.json");
  if (existsSync(pkgLockPath) && isolationMode === "builtin-mit") {
    try {
      const lockObj = JSON.parse(await readFile(pkgLockPath, "utf8")) as Record<
        string,
        unknown
      >;
      const packages =
        lockObj.packages && typeof lockObj.packages === "object"
          ? (lockObj.packages as Record<string, Record<string, unknown>>)
          : undefined;
      if (packages) {
        for (const [pkgKey, meta] of Object.entries(packages)) {
          if (!pkgKey) continue;
          const depLic = typeof meta?.license === "string" ? meta.license : "";
          if (isCopyleftSpdx(depLic)) {
            findings.push({
              code: "CAIRN_LICENSE_ISOLATION_VIOLATION",
              verdict: "BLOCK",
              targetKind: "plugin",
              targetId,
              filePath: pkgLockPath,
              message: `Copyleft package "${pkgKey}" (${depLic}) in package-lock.json violates MIT workspace isolation`,
              evidence: { dependency: pkgKey, license: depLic },
            });
          }
        }
      }
    } catch {
      // Non-fatal if package-lock.json is absent or unreadable.
    }
  }

  const { files } = await walkDirectorySafely(
    resolved,
    "plugin",
    targetId,
    findings,
    {
      skipNodeModulesForFiles: true,
    },
  );

  for (const filePath of files) {
    const ext = extname(filePath).toLowerCase();
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      continue;
    }

    if (CODE_EXTENSIONS.has(ext)) {
      scanCodeSourceForDangerousExec(
        content,
        filePath,
        targetId,
        "plugin",
        findings,
      );
      if (
        !/(?:^|\/)test(?:s)?\//.test(filePath.replace(/\\/g, "/")) &&
        !/\.test\.[cm]?[jt]s$/.test(filePath)
      ) {
        const strippedDenylist = content.replace(
          /(?:BLENDER|GLOBAL)?_?IOC_DENYLIST\s*=\s*(?:Object\.freeze\s*\(\s*)?\[[\s\S]*?\]\s*\)?/g,
          "",
        );
        const lines = strippedDenylist.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const line = lines[idx];
          if (isDefensiveIocDocLine(line, filePath)) continue;
          for (const indicator of findIocMatches(line)) {
            findings.push({
              code: "IOC_DENYLIST_MATCH",
              verdict: "BLOCK",
              targetKind: "plugin",
              targetId,
              filePath,
              line: idx + 1,
              message: `Matched supply-chain IOC indicator "${indicator}" in ${filePath}`,
              evidence: { indicator },
            });
          }
        }
      }
    } else if (
      basename(filePath) === "SKILL.md" ||
      ext === ".md" ||
      ext === ".sh" ||
      ext === ".py"
    ) {
      scanSkillText(content, filePath, targetId, findings, "plugin");
    }
  }

  let sha256: string | undefined;
  try {
    sha256 = await computeDirectorySha256(resolved);
  } catch {
    sha256 = undefined;
  }

  const locked =
    opts.lockfile?.entries[targetId] ??
    opts.lockfile?.entries[basename(resolved)];
  if (locked && sha256 && !timingSafeEqualSha256(locked.sha256, sha256)) {
    findings.push({
      code: "DIGEST_MISMATCH",
      verdict: "BLOCK",
      targetKind: "plugin",
      targetId,
      filePath: resolved,
      message: `SHA-256 mismatch for plugin "${targetId}" against lockfile`,
      evidence: { expectedSha256: locked.sha256, actualSha256: sha256 },
    });
  }

  return {
    targetKind: "plugin",
    targetId,
    targetPath: resolved,
    verdict: verdictFromFindings(findings),
    sha256,
    license,
    isolationMode,
    findings,
  };
}

function resolveCandidateBlenderAddonDirs(
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: string[] = [],
): string[] {
  const dirs: string[] = [];
  const push = (val: string | undefined) => {
    if (!val?.trim()) return;
    for (const part of val.split(process.platform === "win32" ? ";" : ":")) {
      const trimmed = part.trim();
      if (trimmed) dirs.push(resolve(trimmed));
    }
  };
  push(env.BLENDER_USER_SCRIPTS);
  push(env.BLENDER_SYSTEM_SCRIPTS);
  push(env.BLENDER_USER_EXTENSIONS);
  push(env.BLENDER_SYSTEM_EXTENSIONS);
  const home = env.HOME?.trim() || (env === process.env ? homedir() : "");
  if (home) {
    dirs.push(resolve(home, ".config", "blender"));
  }
  for (const dir of extraDirs) {
    if (dir?.trim()) dirs.push(resolve(dir.trim()));
  }
  return [...new Set(dirs)];
}

async function scanAddonDirectoriesBounded(
  dirs: string[],
  maxFiles: number,
  maxBytesPerFile: number,
  findings: SecurityFinding[],
): Promise<void> {
  const visitedDirs = new Set<string>();
  const stack: string[] = [];
  let scannedFiles = 0;
  let truncated = false;

  for (const dir of dirs) {
    for (const indicator of findIocMatches(dir)) {
      findings.push({
        code: "IOC_DENYLIST_MATCH",
        verdict: "BLOCK",
        targetKind: "backend",
        targetId: "blender",
        filePath: dir,
        message: `Matched supply-chain IOC indicator "${indicator}" in addon path ${dir}`,
        evidence: { indicator },
      });
    }
    try {
      const st = await lstat(dir);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(dir);
    } catch {
      continue;
    }
  }

  while (stack.length > 0 && !truncated) {
    const current = stack.pop()!;
    let dirStat;
    try {
      dirStat = await lstat(current);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const key = `${dirStat.dev}:${dirStat.ino}`;
    if (visitedDirs.has(key)) continue;
    visitedDirs.add(key);

    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      continue;
    }
    entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of entries) {
      const child = join(current, name);
      for (const indicator of findIocMatches(child)) {
        findings.push({
          code: "IOC_DENYLIST_MATCH",
          verdict: "BLOCK",
          targetKind: "backend",
          targetId: "blender",
          filePath: child,
          message: `Matched supply-chain IOC indicator "${indicator}" in addon path ${child}`,
          evidence: { indicator },
        });
      }

      let st;
      try {
        st = await lstat(child);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        stack.push(child);
      } else if (st.isFile()) {
        if (scannedFiles >= maxFiles) {
          truncated = true;
          break;
        }
        scannedFiles += 1;
        try {
          const buf = await readFile(child);
          const snippet = buf.subarray(0, maxBytesPerFile).toString("utf8");
          for (const indicator of findIocMatches(snippet)) {
            findings.push({
              code: "IOC_DENYLIST_MATCH",
              verdict: "BLOCK",
              targetKind: "backend",
              targetId: "blender",
              filePath: child,
              message: `Matched supply-chain IOC indicator "${indicator}" inside ${child}`,
              evidence: { indicator },
            });
          }
        } catch {
          // Ignore unreadable addon file.
        }
      }
    }
  }

  if (truncated) {
    findings.push({
      code: "SCAN_TRUNCATED",
      verdict: "BLOCK",
      targetKind: "backend",
      targetId: "blender",
      message: `Blender addon directory scan exceeded bounded limit of ${maxFiles} files (fail-closed)`,
      evidence: { maxFiles, scannedFiles },
    });
  }
}

export interface AuditBackendOptions {
  lockfile?: SupplyChainLockfile;
  scanAddonDirs?: boolean | string[];
  addonDirs?: string[];
  maxAddonFiles?: number;
  maxAddonBytesPerFile?: number;
  env?: NodeJS.ProcessEnv;
}

export async function auditBackendEntry(
  id: string,
  entry: BackendEntry,
  options: AuditBackendOptions = {},
): Promise<AuditTargetReport> {
  const findings: SecurityFinding[] = [];

  const textCandidates = [
    id,
    entry.displayName,
    entry.upstreamRepo,
    entry.resolvedPath,
    ...(entry.aliases ?? []),
    ...(entry.previousRepos ?? []),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);

  for (const text of textCandidates) {
    for (const indicator of findIocMatches(text)) {
      findings.push({
        code: "IOC_DENYLIST_MATCH",
        verdict: "BLOCK",
        targetKind: "backend",
        targetId: id,
        filePath: entry.resolvedPath,
        message: `Backend "${id}" matched IOC denylist indicator "${indicator}"`,
        evidence: { indicator, fieldValue: text },
      });
    }
  }

  if (
    isCopyleftSpdx(entry.license) &&
    entry.isolationMode !== "process-isolated-cli" &&
    entry.isolationMode !== "mcp-stdio"
  ) {
    findings.push({
      code: "CAIRN_LICENSE_ISOLATION_VIOLATION",
      verdict: "BLOCK",
      targetKind: "backend",
      targetId: id,
      message: `Copyleft backend "${id}" (${entry.license}) requires process-isolated-cli or mcp-stdio isolation, got "${entry.isolationMode}"`,
      evidence: { license: entry.license, isolationMode: entry.isolationMode },
    });
  }

  const locked = options.lockfile?.entries[id];
  let sha256: string | undefined;
  if (entry.resolvedPath?.trim()) {
    const resolvedBin = resolve(entry.resolvedPath.trim());
    if (existsSync(resolvedBin)) {
      try {
        const st = await lstat(resolvedBin);
        if (st.isSymbolicLink()) {
          let targetReal = "";
          try {
            targetReal = await realpath(resolvedBin);
          } catch {
            findings.push({
              code: "SYMLINK_ESCAPE",
              verdict: "QUARANTINE",
              targetKind: "backend",
              targetId: id,
              filePath: resolvedBin,
              message: `Dangling backend symlink detected: ${resolvedBin}`,
            });
            targetReal = "";
          }
          if (targetReal) {
            const targetSt = await stat(targetReal);
            if (isWorldWritable(targetSt.mode, targetSt.isDirectory())) {
              findings.push({
                code: "WORLD_WRITABLE_ARTIFACT",
                verdict: "QUARANTINE",
                targetKind: "backend",
                targetId: id,
                filePath: targetReal,
                message: `World-writable backend binary target detected: ${targetReal}`,
                evidence: { mode: `0o${(targetSt.mode & 0o777).toString(8)}` },
              });
            }
            const parentDir = dirname(targetReal);
            const parentSt = await lstat(parentDir).catch(() => null);
            if (parentSt && isWorldWritable(parentSt.mode, true)) {
              findings.push({
                code: "WORLD_WRITABLE_ARTIFACT",
                verdict: "QUARANTINE",
                targetKind: "backend",
                targetId: id,
                filePath: parentDir,
                message: `World-writable parent directory for symlinked backend binary: ${parentDir}`,
                evidence: { mode: `0o${(parentSt.mode & 0o777).toString(8)}` },
              });
            }
            if (targetSt.isDirectory()) {
              sha256 = await computeDirectorySha256(targetReal);
            } else if (targetSt.isFile()) {
              sha256 = computeSha256Bytes(await readFile(targetReal));
            }
          }
        } else {
          if (isWorldWritable(st.mode, st.isDirectory())) {
            findings.push({
              code: "WORLD_WRITABLE_ARTIFACT",
              verdict: "QUARANTINE",
              targetKind: "backend",
              targetId: id,
              filePath: resolvedBin,
              message: `World-writable backend binary detected: ${resolvedBin}`,
              evidence: { mode: `0o${(st.mode & 0o777).toString(8)}` },
            });
          }
          if (st.isDirectory()) {
            sha256 = await computeDirectorySha256(resolvedBin);
          } else if (st.isFile()) {
            sha256 = computeSha256Bytes(await readFile(resolvedBin));
          }
        }
      } catch (error: any) {
        if (error?.code === "SYMLINK_ESCAPE") {
          findings.push({
            code: "SYMLINK_ESCAPE",
            verdict: "QUARANTINE",
            targetKind: "backend",
            targetId: id,
            filePath: resolvedBin,
            message: error.message,
          });
        }
      }
    } else if (locked) {
      findings.push({
        code: "TARGET_MISSING",
        verdict: "BLOCK",
        targetKind: "backend",
        targetId: id,
        filePath: resolvedBin,
        message: `Locked backend binary "${id}" is missing at ${resolvedBin}`,
      });
    }
  } else if (locked) {
    findings.push({
      code: "TARGET_MISSING",
      verdict: "BLOCK",
      targetKind: "backend",
      targetId: id,
      message: `Locked backend binary "${id}" has no resolved executable path`,
    });
  }

  if (locked && sha256 && !timingSafeEqualSha256(locked.sha256, sha256)) {
    findings.push({
      code: "DIGEST_MISMATCH",
      verdict: "BLOCK",
      targetKind: "backend",
      targetId: id,
      filePath: entry.resolvedPath,
      message: `SHA-256 mismatch for backend "${id}" against lockfile`,
      evidence: { expectedSha256: locked.sha256, actualSha256: sha256 },
    });
  }

  return {
    targetKind: "backend",
    targetId: id,
    targetPath: entry.resolvedPath,
    verdict: verdictFromFindings(findings),
    sha256,
    license: entry.license,
    isolationMode: entry.isolationMode,
    findings,
  };
}

export async function auditBackendRegistry(
  registry: BackendRegistry,
  options: AuditBackendOptions = {},
): Promise<AuditTargetReport[]> {
  const reports: AuditTargetReport[] = [];
  const entries = registry?.backends ?? {};

  for (const [id, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.aliasOf && !entry.license) continue;
    reports.push(await auditBackendEntry(id, entry, options));
  }

  if (options.scanAddonDirs) {
    const addonFindings: SecurityFinding[] = [];
    const dirs = Array.isArray(options.scanAddonDirs)
      ? options.scanAddonDirs.map((d) => resolve(d))
      : resolveCandidateBlenderAddonDirs(options.env, options.addonDirs);
    const maxFiles = options.maxAddonFiles ?? 2000;
    const maxBytesPerFile = options.maxAddonBytesPerFile ?? 262_144;
    await scanAddonDirectoriesBounded(
      dirs,
      maxFiles,
      maxBytesPerFile,
      addonFindings,
    );
    if (addonFindings.length > 0) {
      const blenderTarget = reports.find((r) => r.targetId === "blender");
      if (blenderTarget) {
        blenderTarget.findings.push(...addonFindings);
        blenderTarget.verdict = verdictFromFindings(blenderTarget.findings);
      } else {
        reports.push({
          targetKind: "backend",
          targetId: "blender",
          verdict: verdictFromFindings(addonFindings),
          findings: addonFindings,
        });
      }
    }
  }

  return reports;
}

export interface AuditSupplyChainOptions {
  skillDirs?: Array<string | { id?: string; path: string }>;
  skillRoots?: string[];
  pluginDirs?: Array<string | { id?: string; path: string }>;
  backendsRegistry?: BackendRegistry;
  backendsPath?: string;
  lockfile?: SupplyChainLockfile;
  lockfilePath?: string;
  scanAddonDirs?: boolean | string[];
  addonDirs?: string[];
  maxAddonFiles?: number;
  env?: NodeJS.ProcessEnv;
  now?: string;
}

async function discoverSkillsUnderRoot(rootDir: string): Promise<string[]> {
  const resolved = resolve(rootDir);
  if (!existsSync(resolved)) return [];
  const found: string[] = [];
  if (existsSync(join(resolved, "SKILL.md"))) {
    found.push(resolved);
    return found;
  }
  let entries: string[];
  try {
    entries = await readdir(resolved);
  } catch {
    return found;
  }
  entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of entries) {
    const candidate = join(resolved, name);
    try {
      const st = await lstat(candidate);
      if (st.isDirectory() && existsSync(join(candidate, "SKILL.md"))) {
        found.push(candidate);
      }
    } catch {
      continue;
    }
  }
  return found;
}

export async function auditSupplyChain(
  options: AuditSupplyChainOptions = {},
): Promise<SupplyChainAuditReport> {
  const lockfile =
    options.lockfile ??
    (options.lockfilePath
      ? await loadLockfile(options.lockfilePath, options.env)
      : undefined);

  let registry = options.backendsRegistry;
  if (
    !registry &&
    options.backendsPath &&
    existsSync(resolve(options.backendsPath))
  ) {
    const raw = await readFile(resolve(options.backendsPath), "utf8");
    registry = JSON.parse(raw) as BackendRegistry;
  }

  const targets: AuditTargetReport[] = [];
  const seenSkillPaths = new Set<string>();

  for (const item of options.skillDirs ?? []) {
    const rawPath = typeof item === "string" ? item : item.path;
    const id = typeof item === "string" ? undefined : item.id;
    const resolved = resolve(rawPath);
    seenSkillPaths.add(resolved);
    targets.push(await auditSkillDirectory(resolved, id, { lockfile }));
  }

  for (const root of options.skillRoots ?? []) {
    const dirs = await discoverSkillsUnderRoot(root);
    for (const dir of dirs) {
      if (seenSkillPaths.has(dir)) continue;
      seenSkillPaths.add(dir);
      targets.push(await auditSkillDirectory(dir, undefined, { lockfile }));
    }
  }

  for (const item of options.pluginDirs ?? []) {
    const rawPath = typeof item === "string" ? item : item.path;
    const id = typeof item === "string" ? undefined : item.id;
    targets.push(
      await auditPluginDirectory(resolve(rawPath), { lockfile, id }),
    );
  }

  if (registry || options.scanAddonDirs) {
    const backendTargets = await auditBackendRegistry(
      registry ?? { schemaVersion: 1, backends: {} },
      {
        lockfile,
        scanAddonDirs: options.scanAddonDirs,
        addonDirs: options.addonDirs,
        maxAddonFiles: options.maxAddonFiles,
        env: options.env,
      },
    );
    targets.push(...backendTargets);
  }

  const findings: SecurityFinding[] = [];
  const byCode: Record<string, number> = {};
  let passed = 0;
  let warned = 0;
  let quarantined = 0;
  let blocked = 0;
  let verdict: SupplyChainVerdict = "PASS";

  for (const target of targets) {
    verdict = maxVerdict(verdict, target.verdict);
    if (target.verdict === "PASS") passed += 1;
    else if (target.verdict === "WARN") warned += 1;
    else if (target.verdict === "QUARANTINE") quarantined += 1;
    else blocked += 1;

    for (const finding of target.findings) {
      findings.push(finding);
      byCode[finding.code] = (byCode[finding.code] ?? 0) + 1;
    }
  }

  return {
    schemaVersion: 1,
    verdict,
    summary: {
      totalTargets: targets.length,
      passed,
      warned,
      quarantined,
      blocked,
      totalFindings: findings.length,
      byCode,
    },
    targets,
    findings,
    auditedAt: options.now ?? new Date().toISOString(),
  };
}
