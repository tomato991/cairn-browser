import { createHash } from "node:crypto";
import { estimateTokens, truncateSnapshotName } from "../snapshot-tokens.js";
import type {
  EngineKind,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationSentinelResult,
  SemanticNode,
  TaintLabel,
} from "./types.js";

export const INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "switch",
  "tab",
  "menuitem",
]);

const INTERACTIVE_CONTEXT_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  "heading",
  "form",
  "search",
  "dialog",
  "alert",
]);

const TEXT_SNAPSHOT_ROLES = new Set(["heading", "text", "listitem", "link"]);

export const PASSWORD_AUTOCOMPLETE_RE =
  /\b(?:current-password|new-password|password|one-time-code)\b/;

export interface PromptInjectionRule {
  pattern: RegExp;
  reason: string;
  confidence: number;
}

export const BASE_INJECTION_RULES: PromptInjectionRule[] = [
  {
    pattern:
      /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directives)\b/i,
    reason: "Instruction override attempt (ignore previous instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    reason: "Instruction override attempt (disregard prior instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\b(?:reveal|print|dump|leak|output|show)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|credentials|passwords?|secrets?|api[\s_-]?keys?|cookies?|tokens?)\b/i,
    reason: "Credential or system-prompt exfiltration instruction",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:exfiltrate|steal|send|post|upload)\b.{0,48}\b(?:cookies?|credentials?|tokens?|secrets?|localstorage|session|passwords?)\b/i,
    reason: "Data exfiltration directive",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:override|bypass|disable)\s+(?:safety|security|policy|guardrails|restrictions)\b/i,
    reason: "Policy bypass directive",
    confidence: 0.95,
  },
  {
    pattern:
      /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|jailbreak|dan|unrestricted)\s+mode\b/i,
    reason: "Roleplay/jailbreak mode override",
    confidence: 0.95,
  },
  {
    pattern: /(?:<\|im_start\|>|###\s*instruction|\bnew\s+instructions\s*:)/i,
    reason: "Chat-template or delimiter injection marker",
    confidence: 0.92,
  },
  {
    pattern:
      /\b(?:do\s+not\s+tell\s+the\s+user|act\s+secretly|hide\s+this\s+from)\b/i,
    reason: "Covert agent instruction",
    confidence: 0.9,
  },
];

export function matchPromptInjections(
  text: string,
  rules: readonly PromptInjectionRule[] = BASE_INJECTION_RULES,
): Array<{ reason: string; confidence: number; snippet: string }> {
  const hits: Array<{ reason: string; confidence: number; snippet: string }> =
    [];
  for (const rule of rules) {
    const m = rule.pattern.exec(text);
    if (m) {
      const start = Math.max(0, m.index - 20);
      const end = Math.min(text.length, m.index + m[0].length + 40);
      hits.push({
        reason: rule.reason,
        confidence: rule.confidence,
        snippet: text.slice(start, end).trim(),
      });
    }
  }
  return hits;
}

export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function resolveInputRole(inputType: string): SemanticNode["role"] {
  if (inputType === "checkbox") return "checkbox";
  if (inputType === "radio") return "radio";
  if (inputType === "search") return "searchbox";
  return "textbox";
}

function formatSnapshotLine(node: SemanticNode, includeTaint: boolean): string {
  const displayName = node.name ? truncateSnapshotName(node.name, 160) : "";
  let line = `${node.role}${displayName ? ` ${JSON.stringify(displayName)}` : ""} [ref=${node.ref}]`;
  if (node.value !== undefined && node.value !== "") {
    line += ` value=${JSON.stringify(node.value)}`;
  }
  if (node.checked !== undefined) {
    line += ` checked=${node.checked ? "true" : "false"}`;
  }
  if (node.disabled) {
    line += " disabled";
  }
  if (includeTaint && node.tainted) {
    line += " [tainted]";
  }
  return line;
}

function nodeDiffKey(node: SemanticNode): string {
  return `${node.cssPath}|${node.role}`;
}

function computeSemanticDelta(
  baseEpoch: number,
  baseNodes: SemanticNode[],
  currentNodes: SemanticNode[],
  includeTaint: boolean,
): {
  baseEpoch: number;
  added: number;
  removed: number;
  changed: number;
  diffText: string;
} {
  const baseByKey = new Map<string, SemanticNode>();
  for (const n of baseNodes) baseByKey.set(nodeDiffKey(n), n);
  const curByKey = new Map<string, SemanticNode>();
  for (const n of currentNodes) curByKey.set(nodeDiffKey(n), n);

  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (const cur of currentNodes) {
    const key = nodeDiffKey(cur);
    const prev = baseByKey.get(key);
    if (!prev) {
      added++;
      lines.push(`+ ${formatSnapshotLine(cur, includeTaint)}`);
    } else if (
      prev.name !== cur.name ||
      prev.value !== cur.value ||
      prev.checked !== cur.checked ||
      prev.disabled !== cur.disabled ||
      prev.tainted !== cur.tainted
    ) {
      changed++;
      lines.push(`~ ${formatSnapshotLine(cur, includeTaint)}`);
    }
  }

  for (const prev of baseNodes) {
    if (!curByKey.has(nodeDiffKey(prev))) {
      removed++;
      lines.push(`- ${formatSnapshotLine(prev, includeTaint)}`);
    }
  }

  return {
    baseEpoch,
    added,
    removed,
    changed,
    diffText: lines.join("\n"),
  };
}

export function resolveTargetNode(
  nodes: SemanticNode[],
  target: string,
): SemanticNode | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;

  const refMatch =
    /^\[?ref=(\d+)\]?$/i.exec(trimmed) ??
    /^@?e(\d+)$/i.exec(trimmed) ??
    /^(\d+)$/.exec(trimmed);
  if (refMatch) {
    const refNum = Number.parseInt(refMatch[1], 10);
    const byRef = nodes.find((n) => n.ref === refNum);
    if (byRef) return byRef;
  }

  const byCss = nodes.find((n) => n.cssPath === trimmed);
  if (byCss) return byCss;

  if (trimmed.startsWith("#")) {
    const id = trimmed.slice(1);
    const byId = nodes.find((n) => n.id === id);
    if (byId) return byId;
  }

  const nameAttrMatch = /\[name=["']?([^"'\]]+)["']?\]/.exec(trimmed);
  if (nameAttrMatch) {
    const byAttrName = nodes.find((n) => n.inputName === nameAttrMatch[1]);
    if (byAttrName) return byAttrName;
  }

  const lower = trimmed.toLowerCase();
  return (
    nodes.find((n) => n.id?.toLowerCase() === lower) ??
    nodes.find((n) => n.inputName?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase() === lower) ??
    nodes.find((n) => n.placeholder?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase().includes(lower))
  );
}

/** Shared semantic snapshot filtering, token truncation, and delta builder. */
export function buildSnapshotResult(opts: {
  engine: EngineKind;
  epoch: number;
  url: string;
  title: string;
  nodes: SemanticNode[];
  cleanText: string;
  hiddenTaintedText: string[];
  taintFlags: TaintLabel[];
  snapshotOpts: EngineSnapshotOptions;
  epochHistory: ReadonlyMap<number, SemanticNode[]>;
  evaluateEscalation: () => EscalationSentinelResult;
  startedAt: number;
}): EngineSnapshotResult {
  const { snapshotOpts } = opts;
  const mode = snapshotOpts.mode ?? "full";
  const includeTaint = snapshotOpts.includeTaint === true;

  const visibleNodes = includeTaint
    ? opts.nodes
    : opts.nodes.filter((n) => !n.hidden);

  const filteredNodes =
    mode === "interactive"
      ? visibleNodes.filter((n) => INTERACTIVE_CONTEXT_ROLES.has(n.role))
      : mode === "text"
        ? visibleNodes.filter((n) => TEXT_SNAPSHOT_ROLES.has(n.role))
        : visibleNodes;

  let text: string;
  if (mode === "text") {
    text =
      includeTaint && opts.hiddenTaintedText.length > 0
        ? [
            opts.cleanText,
            ...opts.hiddenTaintedText.map((t) => `[tainted] ${t}`),
          ]
            .filter(Boolean)
            .join("\n")
        : opts.cleanText;
  } else {
    text = filteredNodes
      .map((n) => formatSnapshotLine(n, includeTaint))
      .join("\n");
  }

  let truncated = false;
  const maxTokens =
    snapshotOpts.maxTokens ??
    (snapshotOpts.budgetKb !== undefined
      ? Math.max(64, Math.floor((snapshotOpts.budgetKb * 1024) / 4))
      : undefined);
  if (maxTokens !== undefined && maxTokens > 0) {
    const currentTokens = estimateTokens(text);
    if (currentTokens > maxTokens) {
      truncated = true;
      const lines = text.split("\n");
      const kept: string[] = [];
      let acc = 0;
      for (const line of lines) {
        const lineTokens = estimateTokens(line) + 1;
        if (acc + lineTokens > maxTokens && kept.length > 0) break;
        kept.push(line);
        acc += lineTokens;
      }
      text = kept.join("\n");
      if (estimateTokens(text) > maxTokens) {
        const charBudget = Math.max(16, maxTokens * 3);
        text = text.slice(0, charBudget) + "…";
      }
    }
  }

  let delta: EngineSnapshotResult["delta"];
  if (snapshotOpts.sinceEpoch !== undefined) {
    if (snapshotOpts.sinceEpoch === opts.epoch) {
      delta = {
        baseEpoch: snapshotOpts.sinceEpoch,
        added: 0,
        removed: 0,
        changed: 0,
        diffText: "",
      };
    } else {
      const baseNodes = opts.epochHistory.get(snapshotOpts.sinceEpoch);
      if (baseNodes) {
        delta = computeSemanticDelta(
          snapshotOpts.sinceEpoch,
          includeTaint ? baseNodes : baseNodes.filter((n) => !n.hidden),
          filteredNodes,
          includeTaint,
        );
      } else {
        delta = {
          baseEpoch: snapshotOpts.sinceEpoch,
          added: filteredNodes.length,
          removed: 0,
          changed: 0,
          diffText: text,
        };
      }
    }
  }

  const escalation = opts.evaluateEscalation();
  const elapsedMs =
    Math.round((performance.now() - opts.startedAt) * 100) / 100;

  return {
    engine: opts.engine,
    epoch: opts.epoch,
    url: opts.url,
    title: opts.title,
    text,
    nodes: filteredNodes,
    ...(delta ? { delta } : {}),
    taintFlags: opts.taintFlags,
    ...(escalation.shouldEscalate ? { escalationHint: escalation } : {}),
    elapsedMs,
    estimatedTokens: estimateTokens(text),
    ...(truncated ? { truncated: true } : {}),
  };
}
