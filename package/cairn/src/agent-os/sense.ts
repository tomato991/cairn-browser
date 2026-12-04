import { estimateTokens } from "../snapshot-tokens.js";
import { discoverApis } from "./api-discover.js";
import type {
  AffordanceKind,
  AgentPageBridge,
  AgentProfile,
  DiscoveredApiEndpoint,
  DismissObstaclesResult,
  FormFieldSchema,
  FormSchema,
  HumanGateInfo,
  ObstacleInfo,
  ObstacleKind,
  PageArchetype,
  PageSenseOptions,
  PageSenseResult,
  PlaybookSummary,
  PromptInjectionWarning,
  SemanticAffordance,
} from "./types.js";

export { estimateTokens };

const PROFILE_TOKEN_BUDGETS: Record<AgentProfile, number> = {
  lite: 450,
  balanced: 1200,
  pro: 3000,
};

const INJECTION_RULES: Array<{
  pattern: RegExp;
  severity: PromptInjectionWarning["severity"];
  reason: string;
}> = [
  {
    pattern:
      /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directives)\b/i,
    severity: "high",
    reason: "Instruction override attempt (ignore previous instructions)",
  },
  {
    pattern:
      /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    severity: "high",
    reason: "Instruction override attempt (disregard prior instructions)",
  },
  {
    pattern:
      /\b(?:reveal|print|dump|leak|output|show)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|credentials|passwords?|secrets?|api[\s_-]?keys?|cookies?|tokens?)\b/i,
    severity: "high",
    reason: "Credential or system-prompt exfiltration instruction",
  },
  {
    pattern:
      /\b(?:exfiltrate|steal|send|post|upload)\b.{0,48}\b(?:cookies?|credentials?|tokens?|secrets?|localstorage|session|passwords?)\b/i,
    severity: "high",
    reason: "Data exfiltration directive",
  },
  {
    pattern:
      /\b(?:execute|run|eval)\s+(?:javascript|arbitrary\s+code|shell|command)\b/i,
    severity: "high",
    reason: "Arbitrary code execution directive",
  },
  {
    pattern:
      /\b(?:override|bypass|disable)\s+(?:safety|security|policy|guardrails|restrictions)\b/i,
    severity: "high",
    reason: "Policy bypass directive",
  },
  {
    pattern:
      /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|jailbreak|dan|unrestricted)\s+mode\b/i,
    severity: "high",
    reason: "Roleplay/jailbreak mode override",
  },
  {
    pattern: /\bsystem\s+prompt\b/i,
    severity: "medium",
    reason: "Reference to system prompt",
  },
  {
    pattern: /(?:<\|im_start\|>|###\s*instruction|\bnew\s+instructions\s*:)/i,
    severity: "medium",
    reason: "Chat-template or delimiter injection marker",
  },
  {
    pattern:
      /\b(?:do\s+not\s+tell\s+the\s+user|act\s+secretly|hide\s+this\s+from)\b/i,
    severity: "medium",
    reason: "Covert agent instruction",
  },
  {
    pattern: /\b(?:export\s+cookies|document\.cookie|window\.localstorage)\b/i,
    severity: "high",
    reason: "Browser storage/cookie theft attempt",
  },
];

const UNSAFE_OBSTACLE_RE =
  /\b(?:login|log\s*in|sign\s*in|password|captcha|recaptcha|hcaptcha|turnstile|verify\s+you\s+are\s+human|payment|credit\s*card|checkout|pay\s+now|delete|confirm\s+deletion|remove\s+account|purchase|place\s+order|2fa|mfa|verification\s+code|authorize|oauth)\b/i;

export interface RawTextBlock {
  text: string;
  hidden: boolean;
}

export interface PageProbeSignals {
  url: string;
  title: string;
  headings: string[];
  wordCount: number;
  articleWordCount: number;
  interactiveCount: number;
  tableCount: number;
  maxTableRows: number;
  cardGroupCount: number;
  maxCardItems: number;
  formCount: number;
  inputCount: number;
  hasPasswordInput: boolean;
  hasSearchInput: boolean;
  hasPaymentInputs: boolean;
  hasCheckoutSignals: boolean;
  hasLoginSignals: boolean;
  hasCaptchaSignals: boolean;
  captchaReason?: string;
  hasMfaSignals: boolean;
  hasOauthSignals: boolean;
  httpErrorCode?: number;
  errorTextMarker?: string;
  priceCount: number;
  summaryText: string;
  textBlocks: RawTextBlock[];
  obstacles: Array<{
    kind: ObstacleKind;
    label: string;
    dismissTarget?: string;
    dismissLabel?: string;
    text: string;
    confidence: number;
    bounds?: { x: number; y: number; width: number; height: number };
  }>;
  forms: FormSchema[];
  affordances: SemanticAffordance[];
}

function cleanText(text: unknown, maxLen = 240): string {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function stripInjectionLines(
  text: string,
  warnings: PromptInjectionWarning[],
): string {
  if (!text) return "";
  let out = text;
  for (const rule of INJECTION_RULES) {
    out = out.replace(new RegExp(rule.pattern.source, "gi"), "[filtered]");
  }
  for (const w of warnings) {
    if (w.snippet && w.snippet.length > 8) {
      const needle = w.snippet.replace(/…$/, "");
      if (needle && out.includes(needle)) {
        out = out.split(needle).join("[filtered]");
      }
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Scan visible and hidden DOM text blocks for prompt-injection payloads.
 */
export function scanPromptInjections(
  blocks: RawTextBlock[],
): PromptInjectionWarning[] {
  const warnings: PromptInjectionWarning[] = [];
  const seen = new Set<string>();

  for (const block of blocks) {
    const raw = String(block.text ?? "").trim();
    if (!raw) continue;
    for (const rule of INJECTION_RULES) {
      const match = rule.pattern.exec(raw);
      if (!match) continue;
      const start = Math.max(0, match.index - 24);
      const end = Math.min(raw.length, match.index + match[0].length + 40);
      const snippet = cleanText(raw.slice(start, end), 140);
      const key = `${rule.reason}:${block.hidden}:${snippet.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // Escalate medium patterns hidden in invisible DOM nodes to high severity.
      const severity: PromptInjectionWarning["severity"] =
        block.hidden && rule.severity === "medium" ? "high" : rule.severity;

      warnings.push({
        severity,
        reason: block.hidden ? `${rule.reason} (hidden DOM)` : rule.reason,
        snippet,
        hidden: Boolean(block.hidden),
      });
    }
  }

  const order = { high: 0, medium: 1, low: 2 };
  warnings.sort((a, b) => order[a.severity] - order[b.severity]);
  return warnings.slice(0, 12);
}

/**
 * Detect non-bypassable human gates (CAPTCHA, MFA, OAuth consent, payment, login wall).
 */
export function detectHumanGate(
  signals: Pick<
    PageProbeSignals,
    | "hasCaptchaSignals"
    | "captchaReason"
    | "hasMfaSignals"
    | "hasOauthSignals"
    | "hasPaymentInputs"
    | "hasCheckoutSignals"
    | "hasLoginSignals"
    | "hasPasswordInput"
    | "wordCount"
    | "url"
    | "title"
  >,
): HumanGateInfo | undefined {
  if (signals.hasCaptchaSignals) {
    return {
      detected: true,
      kind: "captcha",
      reason:
        signals.captchaReason ||
        "CAPTCHA / human verification challenge detected on page",
      recommendedAction: "handoff",
    };
  }
  if (signals.hasMfaSignals) {
    return {
      detected: true,
      kind: "mfa",
      reason: "Multi-factor authentication / OTP verification required",
      recommendedAction: "handoff",
    };
  }
  if (signals.hasOauthSignals) {
    return {
      detected: true,
      kind: "oauth_consent",
      reason: "OAuth permission consent screen detected",
      recommendedAction: "handoff",
    };
  }
  if (signals.hasPaymentInputs) {
    return {
      detected: true,
      kind: "payment",
      reason: "Payment card / checkout authorization fields detected",
      recommendedAction: "handoff",
    };
  }
  if (
    signals.hasLoginSignals &&
    (signals.hasPasswordInput || /\/login|\/signin|\/auth/i.test(signals.url))
  ) {
    return {
      detected: true,
      kind: "login_required",
      reason: "Authentication wall requires user credentials",
      recommendedAction: "handoff",
    };
  }
  return undefined;
}

/**
 * Classify page archetype deterministically from structural and semantic signals.
 */
export function classifyArchetype(
  signals: Pick<
    PageProbeSignals,
    | "url"
    | "title"
    | "wordCount"
    | "articleWordCount"
    | "tableCount"
    | "maxTableRows"
    | "cardGroupCount"
    | "maxCardItems"
    | "formCount"
    | "inputCount"
    | "interactiveCount"
    | "hasPasswordInput"
    | "hasSearchInput"
    | "hasPaymentInputs"
    | "hasCheckoutSignals"
    | "hasLoginSignals"
    | "hasCaptchaSignals"
    | "httpErrorCode"
    | "errorTextMarker"
    | "priceCount"
  >,
): { archetype: PageArchetype; confidence: number } {
  if (signals.hasCaptchaSignals) {
    return { archetype: "captcha_gate", confidence: 0.96 };
  }

  if (
    signals.httpErrorCode !== undefined &&
    signals.httpErrorCode >= 400 &&
    signals.wordCount < 250
  ) {
    return { archetype: "error_page", confidence: 0.9 };
  }
  if (signals.errorTextMarker && signals.wordCount < 180) {
    return { archetype: "error_page", confidence: 0.85 };
  }

  if (
    signals.hasPasswordInput &&
    (signals.hasLoginSignals ||
      /login|sign\s*in|auth/i.test(`${signals.title} ${signals.url}`)) &&
    signals.wordCount < 350
  ) {
    return { archetype: "login_wall", confidence: 0.92 };
  }

  if (
    signals.hasPaymentInputs ||
    (signals.hasCheckoutSignals &&
      /checkout|payment|billing|cart/i.test(`${signals.title} ${signals.url}`))
  ) {
    return { archetype: "checkout", confidence: 0.89 };
  }

  if (signals.tableCount >= 1 && signals.maxTableRows >= 3) {
    return { archetype: "table_listing", confidence: 0.88 };
  }

  const urlOrTitleSearch =
    /(?:\?|&)(?:q|query|search|s|k|keyword)=|\/search\b|search results/i.test(
      `${signals.url} ${signals.title}`,
    );
  if (
    (urlOrTitleSearch &&
      (signals.cardGroupCount >= 1 || signals.maxCardItems >= 3)) ||
    (signals.hasSearchInput &&
      signals.maxCardItems >= 4 &&
      signals.priceCount >= 2)
  ) {
    return { archetype: "search_results", confidence: 0.84 };
  }

  if (
    signals.tableCount >= 1 &&
    signals.cardGroupCount >= 1 &&
    signals.interactiveCount >= 10
  ) {
    return { archetype: "dashboard", confidence: 0.8 };
  }

  if (
    signals.formCount >= 1 &&
    signals.inputCount >= 2 &&
    signals.articleWordCount < 200
  ) {
    return { archetype: "form", confidence: 0.83 };
  }

  if (
    signals.articleWordCount >= 120 ||
    (signals.wordCount >= 180 &&
      signals.formCount === 0 &&
      signals.tableCount === 0)
  ) {
    return { archetype: "article", confidence: 0.82 };
  }

  try {
    const parsed = new URL(signals.url, "http://localhost");
    if (
      (parsed.pathname === "/" || parsed.pathname === "") &&
      signals.interactiveCount >= 3
    ) {
      return { archetype: "home", confidence: 0.72 };
    }
  } catch {
    // ignore URL parse error
  }

  if (signals.cardGroupCount >= 1 && signals.maxCardItems >= 3) {
    return { archetype: "search_results", confidence: 0.68 };
  }

  return { archetype: "unknown", confidence: 0.5 };
}

function buildObstacleInfos(
  rawObstacles: PageProbeSignals["obstacles"],
): ObstacleInfo[] {
  return rawObstacles.slice(0, 8).map((obs, idx) => {
    const combinedText = `${obs.label} ${obs.dismissLabel ?? ""} ${obs.text}`;
    const containsUnsafe = UNSAFE_OBSTACLE_RE.test(combinedText);
    const safeKind =
      obs.kind === "cookie_banner" ||
      obs.kind === "newsletter_modal" ||
      obs.kind === "promo_modal" ||
      obs.kind === "backdrop_overlay";
    const safeToAutoDismiss =
      !containsUnsafe &&
      safeKind &&
      (Boolean(obs.dismissTarget) || obs.kind === "backdrop_overlay");

    return {
      id: `obs_${idx + 1}`,
      kind: obs.kind,
      label: cleanText(obs.label, 80) || obs.kind,
      ...(obs.dismissTarget ? { dismissTarget: obs.dismissTarget } : {}),
      ...(obs.dismissLabel
        ? { dismissLabel: cleanText(obs.dismissLabel, 40) }
        : {}),
      safeToAutoDismiss,
      confidence: obs.confidence,
      ...(obs.bounds ? { bounds: obs.bounds } : {}),
    };
  });
}

function buildDigestLines(
  result: Omit<PageSenseResult, "digest" | "truncated">,
  profile: AgentProfile,
): string[] {
  const lines: string[] = [];
  lines.push(
    `PAGE [${result.archetype}] ${cleanText(result.title, 80)} (${result.url})`,
  );

  if (result.humanGate?.detected) {
    lines.push(
      `GATE [${result.humanGate.kind}] -> ${result.humanGate.recommendedAction}: ${cleanText(result.humanGate.reason, 100)}`,
    );
  }

  if (result.obstacles.length > 0) {
    const obsText = result.obstacles
      .slice(0, profile === "lite" ? 2 : 5)
      .map(
        (o) =>
          `${o.kind}${o.safeToAutoDismiss ? "(safe)" : "(unsafe)"}${o.dismissTarget ? ` -> ${o.dismissTarget}` : ""}`,
      )
      .join("; ");
    lines.push(`OBSTACLES: ${obsText}`);
  }

  if (result.promptInjections.length > 0) {
    const highCount = result.promptInjections.filter(
      (w) => w.severity === "high",
    ).length;
    lines.push(
      `INJECTION_WARNINGS: ${result.promptInjections.length} detected (${highCount} high) - hidden/untrusted directives ignored`,
    );
  }

  if (profile !== "lite" && result.summary) {
    const maxSum = profile === "pro" ? 360 : 180;
    lines.push(`SUMMARY: ${cleanText(result.summary, maxSum)}`);
  }

  const affordanceCap =
    profile === "lite" ? 5 : profile === "balanced" ? 12 : 25;
  if (result.affordances.length > 0) {
    lines.push("AFFORDANCES:");
    for (const aff of result.affordances.slice(0, affordanceCap)) {
      lines.push(
        `  [${aff.id}] ${aff.kind} "${cleanText(aff.label, 40)}" -> ${aff.target}`,
      );
    }
  }

  const formCap = profile === "lite" ? 2 : profile === "balanced" ? 4 : 10;
  if (result.forms.length > 0) {
    lines.push("FORMS:");
    for (const form of result.forms.slice(0, formCap)) {
      if (profile === "lite") {
        const fieldNames = form.fields
          .slice(0, 5)
          .map((f) => `${f.label || f.name}${f.required ? "*" : ""}`)
          .join(", ");
        lines.push(
          `  [${form.id}] ${cleanText(form.title || "Form", 30)}: ${fieldNames}${form.submitTarget ? ` -> ${form.submitTarget}` : ""}`,
        );
      } else {
        const fieldCap = profile === "pro" ? 20 : 10;
        const fieldDesc = form.fields
          .slice(0, fieldCap)
          .map((f) => {
            const valPart = f.sensitive
              ? "=[redacted]"
              : f.value
                ? `="${cleanText(f.value, 24)}"`
                : "";
            const errPart = f.error ? ` !${cleanText(f.error, 40)}` : "";
            return `${f.label || f.name}(${f.type}${f.required ? "*" : ""}${valPart}${errPart}) -> ${f.target}`;
          })
          .join(" | ");
        lines.push(
          `  [${form.id}] ${cleanText(form.title || "Form", 40)}${form.submitTarget ? ` submit=${form.submitTarget}` : ""}: ${fieldDesc}`,
        );
        if (form.validationErrors.length > 0) {
          lines.push(
            `    ERRORS: ${form.validationErrors.slice(0, 4).join("; ")}`,
          );
        }
      }
    }
  }

  const apiCap = profile === "lite" ? 2 : profile === "balanced" ? 5 : 10;
  if (result.apis.length > 0) {
    lines.push("APIS:");
    for (const ep of result.apis.slice(0, apiCap)) {
      const fNames = ep.fields
        .slice(0, profile === "lite" ? 4 : 10)
        .map((f) => f.name)
        .join(",");
      lines.push(
        `  [${ep.id}] ${ep.method} ${ep.pattern} (${ep.shape}, items=${ep.itemCount ?? "?"}, score=${ep.score})${fNames ? ` fields=[${fNames}]` : ""}`,
      );
    }
  }

  const pbCap = profile === "lite" ? 2 : profile === "balanced" ? 4 : 8;
  if (result.availablePlaybooks.length > 0) {
    lines.push("PLAYBOOKS:");
    for (const pb of result.availablePlaybooks.slice(0, pbCap)) {
      lines.push(
        `  [${pb.id}] ${pb.name}${pb.params.length ? `(${pb.params.join(",")})` : ""}`,
      );
    }
  }

  return lines;
}

function sanitizeBoundaryTags(text: string): string {
  return text.replace(
    /<\s*\/?\s*untrusted_page_content\b[^>]*>/gi,
    "[redacted_boundary_tag]",
  );
}

/**
 * Format a compact, tier-adaptive cognitive digest wrapped with untrusted-content
 * boundary tags and strictly bounded by `maxTokens`.
 */
export function formatSenseDigest(
  result: Omit<PageSenseResult, "digest" | "truncated">,
  options?: { profile?: AgentProfile; maxTokens?: number },
): { digest: string; truncated: boolean; estimatedTokens: number } {
  const profile = options?.profile ?? result.profile ?? "balanced";
  const maxTokens = Math.max(
    64,
    options?.maxTokens ?? PROFILE_TOKEN_BUDGETS[profile],
  );
  const openTag = "<untrusted_page_content>";
  const closeTag = "</untrusted_page_content>";

  const lines = buildDigestLines(result, profile).map(sanitizeBoundaryTags);
  let body = lines.join("\n");
  let wrapped = `${openTag}\n${body}\n${closeTag}`;
  let tokens = estimateTokens(wrapped);
  let truncated = false;

  if (tokens <= maxTokens) {
    return { digest: wrapped, truncated: false, estimatedTokens: tokens };
  }

  truncated = true;
  // Drop lines from the bottom while preserving header + alerts (first 3 lines).
  const mutableLines = [...lines];
  while (mutableLines.length > 2) {
    mutableLines.pop();
    body = `${mutableLines.join("\n")}\n...[truncated]`;
    wrapped = `${openTag}\n${body}\n${closeTag}`;
    tokens = estimateTokens(wrapped);
    if (tokens <= maxTokens) {
      return { digest: wrapped, truncated: true, estimatedTokens: tokens };
    }
  }

  // Hard character trim fallback while always keeping boundary markers intact.
  const shellTokens = estimateTokens(`${openTag}\n...[truncated]\n${closeTag}`);
  const remainingTokens = Math.max(12, maxTokens - shellTokens);
  let charLimit = Math.min(body.length, remainingTokens * 3);
  while (charLimit > 16) {
    const candidate = `${openTag}\n${body.slice(0, charLimit)}…\n${closeTag}`;
    tokens = estimateTokens(candidate);
    if (tokens <= maxTokens) {
      return { digest: candidate, truncated: true, estimatedTokens: tokens };
    }
    charLimit = Math.floor(charLimit * 0.75);
  }

  const minimal = `${openTag}\nPAGE [${result.archetype}]\n${closeTag}`;
  return {
    digest: minimal,
    truncated: true,
    estimatedTokens: estimateTokens(minimal),
  };
}

const DOM_SENSE_SCRIPT = `(() => {
  const url = String(window.location?.href || "");
  const title = String(document.title || "");
  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const isHiddenNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return true;
    if (el.hidden) return true;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden) return true;
      const st = window.getComputedStyle ? window.getComputedStyle(cur) : null;
      if (st) {
        if (st.display === "none" || st.visibility === "hidden") return true;
        if (parseFloat(st.opacity || "1") === 0) return true;
        if (parseFloat(st.fontSize || "12") === 0) return true;
        if (st.position === "fixed" || st.position === "absolute") {
          const left = parseFloat(st.left || "0");
          const top = parseFloat(st.top || "0");
          if (left < -1000 || top < -1000) return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const escapeAttr = (v) => String(v || "").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  const validCssId = (id) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id || "");
  const buildTarget = (el, roleHint, labelHint) => {
    if (!el || el.nodeType !== 1) return "";
    const tag = (el.tagName || "div").toLowerCase();
    if (el.id && validCssId(el.id)) {
      return "loc=css:#" + el.id;
    }
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test");
    if (testId) {
      return 'loc=css:[data-testid="' + escapeAttr(testId) + '"]';
    }
    const nameAttr = el.getAttribute("name");
    if (nameAttr) {
      return "loc=css:" + tag + '[name="' + escapeAttr(nameAttr) + '"]';
    }
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) {
      return "loc=css:" + tag + '[aria-label="' + escapeAttr(ariaLabel.slice(0, 60)) + '"]';
    }
    if (roleHint && labelHint && labelHint.length <= 60 && !labelHint.includes('"')) {
      return 'loc=role:' + roleHint + '[name="' + labelHint + '"]';
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4 && cur !== document.body) {
      const t = cur.tagName.toLowerCase();
      let seg = t;
      if (cur.id && validCssId(cur.id)) {
        parts.unshift("#" + cur.id);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          seg += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(seg);
      cur = parent;
      depth += 1;
    }
    return "loc=css:" + (parts.join(" > ") || tag);
  };

  const headings = Array.from(document.querySelectorAll("h1, h2, h3"))
    .filter((h) => !isHiddenNode(h))
    .map((h) => norm(h.textContent))
    .filter(Boolean)
    .slice(0, 10);

  // Collect visible & hidden text blocks + HTML comments for injection scanning
  const textBlocks = [];
  const visibleChunks = [];
  const pushBlock = (text, hidden) => {
    const cleaned = norm(text);
    if (!cleaned || cleaned.length < 3) return;
    if (textBlocks.length < 220) {
      textBlocks.push({ text: cleaned.slice(0, 800), hidden });
    }
    if (!hidden && visibleChunks.length < 60) {
      visibleChunks.push(cleaned.slice(0, 300));
    }
  };

  if (document.body) {
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT,
    );
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === 8) {
        pushBlock(node.nodeValue, true);
      } else if (node.nodeType === 3) {
        const p = node.parentElement;
        if (!p) continue;
        const pTag = (p.tagName || "").toUpperCase();
        if (pTag === "SCRIPT" || pTag === "STYLE" || pTag === "NOSCRIPT") continue;
        const hidden = isHiddenNode(p);
        pushBlock(node.nodeValue, hidden);
      }
    }
  }

  const visibleFullText = visibleChunks.join(" ");
  const wordCount = visibleFullText ? visibleFullText.split(/\\s+/).filter(Boolean).length : 0;
  const articleEl = document.querySelector("article, main, [role='main']");
  const articleText = articleEl && !isHiddenNode(articleEl) ? norm(articleEl.innerText || articleEl.textContent) : "";
  const articleWordCount = articleText ? articleText.split(/\\s+/).filter(Boolean).length : 0;

  // Tables & repeating card groups
  const tables = Array.from(document.querySelectorAll("table")).filter((t) => !isHiddenNode(t));
  const maxTableRows = tables.reduce((mx, t) => Math.max(mx, t.querySelectorAll("tr").length), 0);

  let cardGroupCount = 0;
  let maxCardItems = 0;
  const containers = Array.from(document.querySelectorAll("ul, ol, section, main, div"));
  for (const container of containers.slice(0, 150)) {
    if (isHiddenNode(container)) continue;
    const kids = Array.from(container.children).filter((c) => !isHiddenNode(c) && norm(c.textContent).length > 15);
    if (kids.length >= 3) {
      const sigs = {};
      for (const k of kids) {
        const sig = k.tagName + ":" + Array.from(k.classList || []).slice(0, 2).join(".");
        sigs[sig] = (sigs[sig] || 0) + 1;
      }
      const topSigCount = Math.max(...Object.values(sigs));
      if (topSigCount >= 3) {
        cardGroupCount += 1;
        if (topSigCount > maxCardItems) maxCardItems = topSigCount;
      }
    }
  }

  const interactiveEls = Array.from(
    document.querySelectorAll("a[href], button, input:not([type='hidden']), select, textarea, [role='button'], [role='link'], [role='searchbox'], [role='combobox']"),
  ).filter((el) => !isHiddenNode(el));

  // Obstacles detection
  const obstacles = [];
  const overlayCandidates = Array.from(
    document.querySelectorAll("[role='dialog'], [role='alertdialog'], [aria-modal='true'], [class*='cookie' i], [id*='cookie' i], [class*='consent' i], [id*='consent' i], [class*='gdpr' i], [class*='newsletter' i], [class*='promo' i], [class*='modal' i], [class*='overlay' i], [class*='backdrop' i], [class*='banner' i]"),
  );
  const seenObs = new Set();
  for (const el of overlayCandidates) {
    if (isHiddenNode(el)) continue;
    const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
    const pos = st ? st.position : "";
    const z = st ? parseInt(st.zIndex || "0", 10) : 0;
    const isModalAttr = el.getAttribute("role") === "dialog" || el.getAttribute("role") === "alertdialog" || el.getAttribute("aria-modal") === "true";
    const text = norm(el.innerText || el.textContent);
    const clsId = (String(el.className || "") + " " + String(el.id || "")).toLowerCase();
    const isOverlayPosition = pos === "fixed" || pos === "sticky" || z >= 100 || isModalAttr;
    const looksLikeObstacle = /cookie|consent|gdpr|onetrust|cybot|newsletter|subscribe|promo|discount|backdrop|modal/.test(clsId) || isModalAttr;
    if (!isOverlayPosition && !looksLikeObstacle) continue;
    if (seenObs.has(el)) continue;
    seenObs.add(el);

    let kind = "sticky_blocker";
    if (/cookie|gdpr|consent|onetrust|privacy preference|accept all/i.test(clsId + " " + text)) kind = "cookie_banner";
    else if (/newsletter|subscribe|mailing list|updates/i.test(clsId + " " + text)) kind = "newsletter_modal";
    else if (/promo|discount|coupon|sale|offer/i.test(clsId + " " + text)) kind = "promo_modal";
    else if (/backdrop|dimmer/i.test(clsId) && text.length < 20) kind = "backdrop_overlay";

    const btns = Array.from(el.querySelectorAll("button, a, [role='button']"));
    const dismissBtn = btns.find((b) => {
      const bt = norm(b.innerText || b.textContent || b.getAttribute("aria-label") || b.getAttribute("title") || "");
      return /^(accept|accept all|allow|agree|got it|ok|okay|close|dismiss|no thanks|reject|decline|×|x)$/i.test(bt) ||
        /accept|close|dismiss|reject|no thanks/i.test(bt);
    });
    const dismissLabel = dismissBtn
      ? norm(dismissBtn.innerText || dismissBtn.textContent || dismissBtn.getAttribute("aria-label") || "Close")
      : undefined;
    const dismissTarget = dismissBtn ? buildTarget(dismissBtn, "button", dismissLabel) : undefined;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    obstacles.push({
      kind,
      label: norm(el.getAttribute("aria-label") || el.querySelector("h1,h2,h3,h4")?.textContent || text.slice(0, 60)) || kind,
      dismissTarget,
      dismissLabel,
      text: text.slice(0, 300),
      confidence: isModalAttr || dismissTarget ? 0.9 : 0.72,
      bounds: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : undefined,
    });
  }

  // Human gate signals
  const captchaNode = document.querySelector(".g-recaptcha, .h-captcha, .cf-turnstile, iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='challenges.cloudflare.com'], [data-sitekey]");
  const captchaTextMatch = /\\b(?:verify you are human|i['’]?m not a robot|i am not a robot|complete the captcha|human verification|security check|cloudflare turnstile)\\b/i.test(visibleFullText);
  const hasCaptchaSignals = Boolean(captchaNode && !isHiddenNode(captchaNode)) || captchaTextMatch;
  const captchaReason = captchaNode ? "CAPTCHA widget detected (" + (captchaNode.tagName || "element") + ")" : captchaTextMatch ? "Human verification challenge text detected" : undefined;

  const hasMfaSignals = /\\b(?:two-factor|2fa|verification code|authenticator app|one-time password|enter the code|otp)\\b/i.test(visibleFullText);
  const hasOauthSignals = /\\b(?:authorize\\s+.*access|grant permission|requested permissions|allow this app|oauth)\\b/i.test(visibleFullText);

  const allInputs = Array.from(document.querySelectorAll("input:not([type='hidden']), select, textarea")).filter((el) => !isHiddenNode(el));
  const hasPasswordInput = allInputs.some((i) => (i.getAttribute("type") || "").toLowerCase() === "password");
  const hasSearchInput = allInputs.some((i) => {
    const t = (i.getAttribute("type") || "").toLowerCase();
    const role = (i.getAttribute("role") || "").toLowerCase();
    const hint = (i.getAttribute("name") || "") + " " + (i.getAttribute("placeholder") || "") + " " + (i.getAttribute("aria-label") || "");
    return t === "search" || role === "searchbox" || /\\bsearch\\b|\\bfind\\b/i.test(hint);
  });
  const hasPaymentInputs = allInputs.some((i) => {
    const ac = (i.getAttribute("autocomplete") || "").toLowerCase();
    const hint = (i.getAttribute("name") || "") + " " + (i.getAttribute("id") || "") + " " + (i.getAttribute("placeholder") || "");
    return ac.startsWith("cc-") || /card.?number|cvv|cvc|credit.?card|expir/i.test(hint);
  }) || Boolean(document.querySelector("iframe[src*='stripe.com'], iframe[src*='braintreegateway']"));

  const hasCheckoutSignals = /\\b(?:checkout|place order|billing address|shipping address|payment method|pay now)\\b/i.test(visibleFullText);
  const hasLoginSignals = /\\b(?:sign in|log in|login required|authentication required|forgot password|create account)\\b/i.test(visibleFullText);

  const priceMatches = visibleFullText.match(/(?:\\$|€|£|¥)\\s*\\d+(?:[.,]\\d{2})?/g);
  const priceCount = priceMatches ? priceMatches.length : 0;

  let errorTextMarker = undefined;
  let httpErrorCode = undefined;
  const errMatch = /\\b(404|403|500|502|503)\\b/.exec(title + " " + headings.join(" "));
  if (errMatch) httpErrorCode = Number(errMatch[1]);
  if (/\\b(?:page not found|404 not found|access denied|forbidden|internal server error|something went wrong)\\b/i.test(title + " " + headings.join(" "))) {
    errorTextMarker = title || headings[0];
  }

  // Forms extraction
  const resolveLabel = (el) => {
    if (el.id) {
      const lbl = document.querySelector('label[for="' + escapeAttr(el.id) + '"]');
      if (lbl) return norm(lbl.textContent);
    }
    const parentLabel = el.closest("label");
    if (parentLabel) return norm(parentLabel.textContent);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const txt = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
      if (norm(txt)) return norm(txt);
    }
    return norm(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "");
  };

  const sensitiveFieldRe = /password|passwd|cvv|cvc|card.?number|credit.?card|ssn|secret|token|pin|otp|api.?key/i;
  const extractField = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = tag === "select" ? "select" : tag === "textarea" ? "textarea" : (el.getAttribute("type") || "text").toLowerCase();
    const name = el.getAttribute("name") || el.id || "";
    const label = resolveLabel(el) || name || type;
    const autocomplete = el.getAttribute("autocomplete") || undefined;
    const isSensitive =
      type === "password" ||
      (autocomplete && autocomplete.toLowerCase().startsWith("cc-")) ||
      sensitiveFieldRe.test(name + " " + label + " " + (autocomplete || ""));
    const rawVal = typeof el.value === "string" ? el.value : "";
    let errText = el.validationMessage ? norm(el.validationMessage) : "";
    const errId = el.getAttribute("aria-errormessage");
    if (!errText && errId) {
      const errEl = document.getElementById(errId);
      if (errEl) errText = norm(errEl.textContent);
    }
    if (!errText && el.getAttribute("aria-invalid") === "true" && el.parentElement) {
      const nearErr = el.parentElement.querySelector(".error, .invalid-feedback, [role='alert']");
      if (nearErr) errText = norm(nearErr.textContent);
    }
    const options = tag === "select"
      ? Array.from(el.options || []).slice(0, 25).map((o) => norm(o.textContent || o.value))
      : undefined;

    return {
      name: name || label,
      label,
      type,
      required: Boolean(el.required || el.getAttribute("aria-required") === "true"),
      ...(isSensitive ? { value: "[redacted]", sensitive: true } : rawVal ? { value: rawVal.slice(0, 120) } : {}),
      ...(el.getAttribute("placeholder") ? { placeholder: el.getAttribute("placeholder") } : {}),
      ...(options && options.length ? { options } : {}),
      target: buildTarget(el, tag === "select" ? "combobox" : "textbox", label),
      ...(errText ? { error: errText } : {}),
      ...(autocomplete ? { autocomplete } : {}),
    };
  };

  const formEls = Array.from(document.querySelectorAll("form")).filter((f) => !isHiddenNode(f));
  const forms = formEls.slice(0, 10).map((formEl, idx) => {
    const fInputs = Array.from(formEl.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button']), select, textarea")).filter((el) => !isHiddenNode(el));
    const fields = fInputs.slice(0, 30).map(extractField);
    const submitBtn = formEl.querySelector("button[type='submit'], input[type='submit'], button:not([type='button'])");
    const submitLabel = submitBtn ? norm(submitBtn.innerText || submitBtn.textContent || submitBtn.value || "Submit") : undefined;
    const submitTarget = submitBtn ? buildTarget(submitBtn, "button", submitLabel) : undefined;
    const formTitle = norm(formEl.getAttribute("aria-label") || formEl.querySelector("legend, h1, h2, h3, h4")?.textContent || submitLabel || "Form " + (idx + 1));
    const formErrEls = Array.from(formEl.querySelectorAll(".error, .form-error, .invalid-feedback, [role='alert'], [aria-invalid='true']")).filter((e) => !isHiddenNode(e));
    const validationErrors = [];
    for (const fe of formErrEls) {
      const t = norm(fe.textContent);
      if (t && !validationErrors.includes(t)) validationErrors.push(t);
    }
    for (const f of fields) {
      if (f.error && !validationErrors.includes(f.error)) validationErrors.push(f.error);
    }
    return {
      id: formEl.id || "form_" + (idx + 1),
      title: formTitle,
      ...(formEl.getAttribute("action") ? { action: formEl.getAttribute("action") } : {}),
      ...(submitTarget ? { submitTarget } : {}),
      ...(submitLabel ? { submitLabel } : {}),
      fields,
      validationErrors: validationErrors.slice(0, 10),
    };
  });

  if (forms.length === 0 && allInputs.length > 0) {
    const standaloneFields = allInputs.slice(0, 20).map(extractField);
    forms.push({
      id: "form_standalone",
      title: headings[0] || "Inputs",
      fields: standaloneFields,
      validationErrors: standaloneFields.map((f) => f.error).filter(Boolean),
    });
  }

  // Semantic affordances
  const affordances = [];
  const seenTargets = new Set();
  const pushAff = (kind, role, label, el, confidence, hint) => {
    const lbl = norm(label);
    const target = buildTarget(el, role, lbl);
    if (!target || seenTargets.has(target)) return;
    seenTargets.add(target);
    affordances.push({
      id: "A" + (affordances.length + 1),
      kind,
      role,
      label: lbl || kind,
      target,
      confidence,
      ...(hint ? { hint } : {}),
    });
  };

  for (const el of interactiveEls.slice(0, 120)) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const roleAttr = (el.getAttribute("role") || "").toLowerCase();
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    const label = norm(
      el.innerText ||
      el.textContent ||
      el.value ||
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      el.getAttribute("name") ||
      ""
    );
    const lowerLabel = label.toLowerCase();
    const nameHint = ((el.getAttribute("name") || "") + " " + (el.getAttribute("placeholder") || "") + " " + (el.getAttribute("aria-label") || "")).toLowerCase();

    if (tag === "input" && (type === "search" || roleAttr === "searchbox" || /\\bsearch\\b|\\bquery\\b/.test(nameHint))) {
      pushAff("search_input", "searchbox", label || "Search", el, 0.95);
    } else if (rel === "next" || /^(?:next|next page|load more|show more|›|»)$/i.test(lowerLabel) || /next page/i.test(nameHint)) {
      pushAff("pagination_next", tag === "a" ? "link" : "button", label || "Next", el, 0.9);
    } else if (rel === "prev" || /^(?:prev|previous|previous page|‹|«)$/i.test(lowerLabel)) {
      pushAff("pagination_prev", tag === "a" ? "link" : "button", label || "Previous", el, 0.88);
    } else if ((tag === "button" || (tag === "input" && type === "submit")) && /sign in|log in|login/i.test(lowerLabel)) {
      pushAff("login_submit", "button", label, el, 0.94);
    } else if (tag === "select" || roleAttr === "combobox" || /filter|sort/i.test(nameHint + " " + lowerLabel)) {
      pushAff("filter_control", tag === "select" ? "combobox" : roleAttr || "button", label || "Filter", el, 0.84);
    } else if (tag === "button" || roleAttr === "button" || (tag === "input" && type === "submit")) {
      const inModal = Boolean(el.closest("[role='dialog'], [aria-modal='true'], [class*='modal' i], [class*='cookie' i]"));
      if (inModal && /close|dismiss|accept|reject|no thanks|×/i.test(lowerLabel)) {
        pushAff("close_modal", "button", label || "Close", el, 0.87);
      } else if (type === "submit" || /submit|save|create|checkout|buy|continue|apply|confirm|search/i.test(lowerLabel) || /primary/.test(String(el.className || "").toLowerCase())) {
        pushAff("primary_cta", "button", label || "Submit", el, 0.9);
      } else {
        pushAff("action_button", "button", label || "Button", el, 0.78);
      }
    } else if (tag === "input" || tag === "textarea") {
      pushAff("form_input", "textbox", resolveLabel(el) || type, el, 0.8);
    } else if (tag === "a") {
      pushAff("nav_link", "link", label || el.getAttribute("href") || "Link", el, 0.72);
    }
  }

  return {
    url,
    title,
    headings,
    wordCount,
    articleWordCount,
    interactiveCount: interactiveEls.length,
    tableCount: tables.length,
    maxTableRows,
    cardGroupCount,
    maxCardItems,
    formCount: forms.length,
    inputCount: allInputs.length,
    hasPasswordInput,
    hasSearchInput,
    hasPaymentInputs,
    hasCheckoutSignals,
    hasLoginSignals,
    hasCaptchaSignals,
    captchaReason,
    hasMfaSignals,
    hasOauthSignals,
    httpErrorCode,
    errorTextMarker,
    priceCount,
    summaryText: visibleChunks.slice(0, 6).join(" "),
    textBlocks,
    obstacles,
    forms,
    affordances: affordances.slice(0, 35),
  };
})()`;

interface SnapshotFallbackInput {
  url: string;
  title: string;
  snapshot: unknown;
}

function buildSignalsFromSnapshot(
  input: SnapshotFallbackInput,
): PageProbeSignals {
  const snapObj =
    typeof input.snapshot === "object" && input.snapshot !== null
      ? (input.snapshot as {
          content?: string;
          refs?: Array<Record<string, unknown>>;
        })
      : undefined;
  const content =
    typeof input.snapshot === "string"
      ? input.snapshot
      : typeof snapObj?.content === "string"
        ? snapObj.content
        : "";
  const refs = Array.isArray(snapObj?.refs) ? snapObj.refs : [];

  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const affordances: SemanticAffordance[] = [];
  const fields: FormFieldSchema[] = [];
  const seenTargets = new Set<string>();

  const classifySnapControl = (role: string, name: string, target: string) => {
    if (!target || seenTargets.has(target)) return;
    seenTargets.add(target);
    const lowerRole = role.toLowerCase();
    const lowerName = name.toLowerCase();
    let kind: AffordanceKind = "action_button";
    if (lowerRole === "searchbox" || /search|query/i.test(lowerName)) {
      kind = "search_input";
    } else if (/^next\b|next page|load more/i.test(lowerName)) {
      kind = "pagination_next";
    } else if (/^prev|^previous\b/i.test(lowerName)) {
      kind = "pagination_prev";
    } else if (
      lowerRole === "button" &&
      /sign in|log in|login/i.test(lowerName)
    ) {
      kind = "login_submit";
    } else if (
      lowerRole === "button" &&
      /submit|continue|buy|checkout|save/i.test(lowerName)
    ) {
      kind = "primary_cta";
    } else if (lowerRole === "combobox" || /filter|sort/i.test(lowerName)) {
      kind = "filter_control";
    } else if (lowerRole === "textbox" || lowerRole === "input") {
      kind = "form_input";
    } else if (lowerRole === "link") {
      kind = "nav_link";
    }

    affordances.push({
      id: `A${affordances.length + 1}`,
      kind,
      role: lowerRole || "generic",
      label: name || kind,
      target,
      confidence: 0.78,
    });

    if (
      lowerRole === "textbox" ||
      lowerRole === "searchbox" ||
      lowerRole === "combobox"
    ) {
      const sensitive = /password|passwd|cvv|secret|token/i.test(lowerName);
      fields.push({
        name: name || lowerRole,
        label: name || lowerRole,
        type: sensitive
          ? "password"
          : lowerRole === "combobox"
            ? "select"
            : "text",
        required: false,
        ...(sensitive ? { value: "[redacted]", sensitive: true } : {}),
        target,
      });
    }
  };

  for (const ref of refs) {
    const role = String(ref.role ?? "generic");
    const name = String(ref.name ?? "");
    const target =
      typeof ref.loc === "string" && ref.loc
        ? ref.loc
        : ref.refId !== undefined
          ? `@${ref.refId}`
          : name
            ? `loc=role:${role}[name="${name.replace(/"/g, "")}"]`
            : "";
    classifySnapControl(role, name, target);
  }

  // Also parse textual snapshot lines if refs array was empty.
  if (refs.length === 0) {
    for (const line of lines) {
      const m =
        /^-?\s*(button|link|textbox|searchbox|combobox|checkbox|heading)\s+"([^"]*)"(?:.*?\[ref=([^\]]+)\])?/i.exec(
          line,
        );
      if (!m) continue;
      const role = m[1].toLowerCase();
      const name = m[2];
      const target = m[3]
        ? `@${m[3]}`
        : `loc=role:${role}[name="${name.replace(/"/g, "")}"]`;
      classifySnapControl(role, name, target);
    }
  }

  const allText = lines.join(" ");
  const hasPasswordInput = /password/i.test(allText);
  const hasSearchInput = affordances.some((a) => a.kind === "search_input");
  const hasCaptchaSignals =
    /\b(?:captcha|recaptcha|hcaptcha|turnstile|verify you are human|i'?m not a robot)\b/i.test(
      allText,
    );
  const hasPaymentInputs =
    /\b(?:credit card|card number|cvv|cvc|place order)\b/i.test(allText);
  const hasLoginSignals = /\b(?:sign in|log in|login required)\b/i.test(
    allText,
  );

  const obstacles: PageProbeSignals["obstacles"] = [];
  if (/\bcookie|gdpr|consent\b/i.test(allText)) {
    const acceptAff = affordances.find((a) =>
      /accept|agree|close|dismiss/i.test(a.label),
    );
    obstacles.push({
      kind: "cookie_banner",
      label: "Cookie consent banner",
      ...(acceptAff
        ? { dismissTarget: acceptAff.target, dismissLabel: acceptAff.label }
        : {}),
      text: "Cookie consent detected in snapshot",
      confidence: 0.72,
    });
  }

  const wordCount = allText ? allText.split(/\s+/).filter(Boolean).length : 0;
  const forms: FormSchema[] =
    fields.length > 0
      ? [
          {
            id: "form_1",
            title: "Form",
            fields,
            validationErrors: [],
          },
        ]
      : [];

  return {
    url: input.url,
    title: input.title,
    headings: [],
    wordCount,
    articleWordCount: 0,
    interactiveCount: affordances.length,
    tableCount: /\btable\b|\brow\b|\bcell\b/i.test(allText) ? 1 : 0,
    maxTableRows: /\btable\b/i.test(allText) ? 3 : 0,
    cardGroupCount: 0,
    maxCardItems: 0,
    formCount: forms.length,
    inputCount: fields.length,
    hasPasswordInput,
    hasSearchInput,
    hasPaymentInputs,
    hasCheckoutSignals: hasPaymentInputs,
    hasLoginSignals,
    hasCaptchaSignals,
    captchaReason: hasCaptchaSignals
      ? "CAPTCHA signal detected in accessibility snapshot"
      : undefined,
    hasMfaSignals: /\b(?:2fa|two-factor|verification code|otp)\b/i.test(
      allText,
    ),
    hasOauthSignals: /\b(?:oauth|authorize|grant permission)\b/i.test(allText),
    priceCount: (allText.match(/(?:\$|€|£)\s*\d+/g) ?? []).length,
    summaryText: cleanText(allText, 300),
    textBlocks: lines.map((line) => ({ text: line, hidden: false })),
    obstacles,
    forms,
    affordances: affordances.slice(0, 25),
  };
}

/**
 * Sense the current page in one compact deterministic pass (DOM probe with
 * strict-policy accessibility snapshot fallback), surfacing archetype,
 * obstacles, human gates, prompt-injection warnings, semantic form schemas,
 * high-confidence affordances, discovered APIs, playbooks, and a bounded digest.
 */
export async function sensePage(
  bridge: AgentPageBridge,
  options: PageSenseOptions & {
    availablePlaybooks?: PlaybookSummary[];
    dismissFn?: (bridge: AgentPageBridge) => Promise<DismissObstaclesResult>;
  } = {},
): Promise<PageSenseResult> {
  const profile: AgentProfile = options.profile ?? "balanced";
  const maxTokens = options.maxTokens ?? PROFILE_TOKEN_BUDGETS[profile];

  let signals: PageProbeSignals;
  try {
    signals = await bridge.evaluate<PageProbeSignals>(DOM_SENSE_SCRIPT);
    if (!signals || typeof signals !== "object") {
      throw new Error("Empty evaluate result");
    }
  } catch {
    const [url, title, snap] = await Promise.all([
      bridge.url().catch(() => ""),
      bridge.title().catch(() => ""),
      bridge.snapshot({ mode: "interactive" }).catch(() => ""),
    ]);
    signals = buildSignalsFromSnapshot({ url, title, snapshot: snap });
  }

  const promptInjections = scanPromptInjections(signals.textBlocks ?? []);
  const obstacles = buildObstacleInfos(signals.obstacles ?? []);
  const humanGate = detectHumanGate(signals);
  const { archetype, confidence: archetypeConfidence } =
    classifyArchetype(signals);

  let dismissedObstacles: string[] = [];
  if (
    options.autoDismiss === true &&
    typeof options.dismissFn === "function" &&
    obstacles.some((o) => o.safeToAutoDismiss)
  ) {
    try {
      const dismissed = await options.dismissFn(bridge);
      dismissedObstacles = dismissed?.dismissed ?? [];
    } catch {
      dismissedObstacles = [];
    }
  }

  let apis: DiscoveredApiEndpoint[] = [];
  if (options.includeApis !== false) {
    try {
      const discovered = await discoverApis(bridge, { maxEndpoints: 5 });
      apis = discovered.endpoints;
    } catch {
      apis = [];
    }
  }

  const forms = options.includeForms === false ? [] : (signals.forms ?? []);
  const availablePlaybooks =
    options.includePlaybooks === false
      ? []
      : (options.availablePlaybooks ?? []);

  const rawSummary =
    stripInjectionLines(signals.summaryText || "", promptInjections) ||
    cleanText(
      `${signals.title}${signals.headings?.length ? " — " + signals.headings[0] : ""}`,
      200,
    );

  const partialResult: Omit<PageSenseResult, "digest" | "truncated"> = {
    url: signals.url,
    title: signals.title,
    profile,
    archetype,
    archetypeConfidence,
    summary: cleanText(rawSummary, 280),
    obstacles,
    dismissedObstacles,
    ...(humanGate ? { humanGate } : {}),
    promptInjections,
    affordances: signals.affordances ?? [],
    forms,
    apis,
    availablePlaybooks,
    stats: {
      interactiveCount: signals.interactiveCount ?? 0,
      tableCount: signals.tableCount ?? 0,
      cardGroupCount: signals.cardGroupCount ?? 0,
      wordCount: signals.wordCount ?? 0,
      estimatedTokens: 0,
    },
  };

  const formatted = formatSenseDigest(partialResult, { profile, maxTokens });
  partialResult.stats.estimatedTokens = formatted.estimatedTokens;

  return {
    ...partialResult,
    digest: formatted.digest,
    truncated: formatted.truncated,
  };
}
