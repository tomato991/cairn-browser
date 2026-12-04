import type {
  AgentPageBridge,
  DismissObstaclesOptions,
  DismissObstaclesResult,
  IntentActOptions,
  IntentActResult,
  IntentCandidate,
  IntentResolveResult,
  IntentTarget,
  ObstacleInfo,
  ObstacleKind,
  SmartFillFieldResult,
  SmartFillOptions,
  SmartFillResult,
  VerifyPredicate,
  VerifyResult,
} from "./types.js";

export interface ProbedInteractiveElement {
  index: number;
  tag: string;
  role: string;
  type: string;
  name: string;
  label: string;
  ariaLabel: string;
  placeholder: string;
  title: string;
  id: string;
  attrName: string;
  dataTestId: string;
  context: string;
  isPrimary: boolean;
  target: string;
}

export interface ProbedObstacle {
  id: string;
  kind: ObstacleKind;
  label: string;
  text: string;
  dismissTarget?: string;
  dismissLabel?: string;
  confidence: number;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface ProbedFormField {
  formId: string;
  submitTarget?: string;
  submitLabel?: string;
  name: string;
  id: string;
  label: string;
  ariaLabel: string;
  placeholder: string;
  autocomplete: string;
  type: string;
  tagName: string;
  required: boolean;
  value?: string;
  checked?: boolean;
  options?: string[];
  sensitive: boolean;
  target: string;
}

export interface ProbedFormData {
  fields: ProbedFormField[];
  validationErrors: string[];
}

const ROLE_PREFIX_MAP: Record<string, string> = {
  button: "button",
  btn: "button",
  submit: "button",
  link: "link",
  a: "link",
  input: "textbox",
  textbox: "textbox",
  textarea: "textbox",
  field: "textbox",
  search: "searchbox",
  searchbox: "searchbox",
  checkbox: "checkbox",
  check: "checkbox",
  radio: "radio",
  select: "combobox",
  combobox: "combobox",
  dropdown: "combobox",
  tab: "tab",
  menuitem: "menuitem",
  heading: "heading",
};

const INTENT_SYNONYMS: Record<string, string[]> = {
  signin: ["login", "log in", "sign in", "authenticate"],
  login: ["sign in", "signin", "log in", "authenticate"],
  signup: ["register", "create account", "sign up", "join"],
  search: ["find", "lookup", "query", "searchbox", "filter"],
  submit: ["send", "save", "continue", "confirm", "apply", "go", "ok"],
  next: ["continue", "forward", "proceed"],
  close: ["dismiss", "cancel", "exit"],
};

const FIELD_SYNONYMS: Record<string, string[]> = {
  firstname: ["given-name", "first name", "first", "forename", "fname"],
  lastname: ["family-name", "last name", "last", "surname", "lname"],
  fullname: ["name", "full name", "your name", "display name"],
  name: ["full name", "your name", "name"],
  email: ["e-mail", "email", "email-address", "mail"],
  phone: ["tel", "telephone", "mobile", "cell", "phone number"],
  zip: ["postal", "postal-code", "postcode", "zip code", "zipcode"],
  postalcode: ["zip", "postal", "postal-code", "postcode"],
  password: ["pass", "pwd", "current-password", "new-password", "passcode"],
  username: ["user", "login", "handle", "account"],
  company: ["organization", "org", "employer", "business", "company name"],
  country: ["country-name", "nation", "country"],
  state: ["address-level1", "province", "region", "state"],
  city: ["address-level2", "town", "locality", "city"],
  address: ["street-address", "address-line1", "street", "address"],
  agree: ["terms", "consent", "accept", "policy", "tos", "i agree"],
  terms: ["agree", "consent", "accept", "tos", "terms of service"],
  role: ["organization-title", "job title", "position", "title", "role"],
  query: ["search", "q", "keyword", "term"],
};

const SAFE_DISMISS_PATTERNS = [
  /^accept(\s+all|\s+cookies)?$/i,
  /^allow(\s+all|\s+cookies)?$/i,
  /^i\s+agree$/i,
  /^agree(\s*&\s*continue)?$/i,
  /^reject(\s+all)?$/i,
  /^decline(\s+all)?$/i,
  /^(only\s+)?(necessary|essential)(\s+only)?$/i,
  /^got\s+it$/i,
  /^ok(ay)?$/i,
  /^close(\s+modal|\s+dialog|\s+banner)?$/i,
  /^dismiss$/i,
  /^no(\s*,)?\s*thanks$/i,
  /^not\s+now$/i,
  /^maybe\s+later$/i,
  /^skip(\s+for\s+now)?$/i,
  /^[×✕✖✗x]$/i,
];

const DANGEROUS_OBSTACLE_RE =
  /\b(payment|purchase|buy\s+now|checkout|charge|billing|credit\s*card|debit\s*card|card\s*number|cvv|cvc|pay\s+now|place\s+order|delete\s+(account|item|data|project|workspace)|remove\s+account|erase|destroy|terminate|cancel\s+subscription|confirm\s+account|verify\s+account|password|passcode|2fa|mfa|otp|one[-\s]?time\s+code|two[-\s]?factor|captcha|recaptcha|hcaptcha|turnstile|verify\s+(you\s+are\s+)?human|i\s+am\s+not\s+a\s+robot|security\s+check)\b/i;

export function normalizeText(value: string): string {
  return String(value || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-./]+/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenizeText(value: string): string[] {
  const norm = normalizeText(value);
  if (!norm) return [];
  return norm.split(/[^a-z0-9]+/).filter(Boolean);
}

export function isDangerousObstacleText(text: string): boolean {
  return DANGEROUS_OBSTACLE_RE.test(String(text || ""));
}

export function isSafeDismissLabel(label: string): boolean {
  const trimmed = String(label || "").trim();
  if (!trimmed) return false;
  if (isDangerousObstacleText(trimmed)) return false;
  return SAFE_DISMISS_PATTERNS.some((re) => re.test(trimmed));
}

export function parseIntentInput(
  input: string | IntentTarget,
): IntentTarget & { tokens: string[] } {
  if (typeof input === "string") {
    const raw = input.trim();
    const prefixMatch = /^([a-zA-Z_-]+)\s*:\s*(.+)$/.exec(raw);
    if (prefixMatch) {
      const mappedRole = ROLE_PREFIX_MAP[prefixMatch[1].toLowerCase()];
      if (mappedRole) {
        const cleanIntent = prefixMatch[2].trim();
        return {
          intent: cleanIntent,
          role: mappedRole,
          tokens: tokenizeText(cleanIntent),
        };
      }
    }
    return {
      intent: raw,
      tokens: tokenizeText(raw),
    };
  }

  let cleanIntent = String(input.intent || "").trim();
  let role = input.role
    ? ROLE_PREFIX_MAP[input.role.toLowerCase()] || input.role.toLowerCase()
    : undefined;
  const prefixMatch = /^([a-zA-Z_-]+)\s*:\s*(.+)$/.exec(cleanIntent);
  if (prefixMatch) {
    const mappedRole = ROLE_PREFIX_MAP[prefixMatch[1].toLowerCase()];
    if (mappedRole) {
      if (!role) role = mappedRole;
      cleanIntent = prefixMatch[2].trim();
    }
  }
  return {
    intent: cleanIntent,
    role,
    near: input.near?.trim() || undefined,
    index: input.index,
    tokens: tokenizeText(cleanIntent),
  };
}

function tokenOverlapScore(queryTokens: string[], targetText: string): number {
  const targetTokens = tokenizeText(targetText);
  if (queryTokens.length === 0 || targetTokens.length === 0) return 0;
  const targetSet = new Set(targetTokens);
  let matched = 0;
  for (const qt of queryTokens) {
    if (targetSet.has(qt)) {
      matched += 1;
      continue;
    }
    const syns = INTENT_SYNONYMS[qt] || [];
    if (syns.some((s) => tokenizeText(s).every((st) => targetSet.has(st)))) {
      matched += 0.85;
    }
  }
  if (matched === 0) return 0;
  const recall = matched / queryTokens.length;
  const precision = matched / Math.max(targetTokens.length, queryTokens.length);
  return recall * 0.75 + precision * 0.25;
}

export function scoreIntentCandidate(
  parsed: IntentTarget & { tokens: string[] },
  el: ProbedInteractiveElement,
): number {
  const normQuery = normalizeText(parsed.intent);
  if (!normQuery && !parsed.role) return 0;

  const primaryLabels = [
    el.name,
    el.ariaLabel,
    el.label,
    el.placeholder,
    el.title,
  ].filter(Boolean);
  const secondaryLabels = [el.id, el.attrName, el.dataTestId].filter(Boolean);

  let textScore = 0;
  for (const candidateText of primaryLabels) {
    const normCand = normalizeText(candidateText);
    if (!normCand) continue;
    if (normCand === normQuery) {
      textScore = Math.max(textScore, 0.6);
    } else if (normCand.startsWith(normQuery) && normQuery.length >= 2) {
      textScore = Math.max(textScore, 0.52);
    } else if (normCand.includes(normQuery) && normQuery.length >= 3) {
      textScore = Math.max(textScore, 0.42);
    } else {
      const overlap = tokenOverlapScore(parsed.tokens, candidateText);
      textScore = Math.max(textScore, overlap * 0.48);
    }
  }

  for (const attrText of secondaryLabels) {
    const normAttr = normalizeText(attrText);
    if (!normAttr) continue;
    if (normAttr === normQuery) {
      textScore = Math.max(textScore, 0.56);
    } else if (normAttr.startsWith(normQuery) && normQuery.length >= 2) {
      textScore = Math.max(textScore, 0.45);
    } else {
      const overlap = tokenOverlapScore(parsed.tokens, attrText);
      textScore = Math.max(textScore, overlap * 0.4);
    }
  }

  // Semantic shortcuts like "search box" or "primary submit"
  if (
    parsed.tokens.includes("search") &&
    (el.role === "searchbox" || el.type === "search")
  ) {
    textScore = Math.max(textScore, 0.64);
  }
  if (
    (parsed.tokens.includes("submit") || parsed.tokens.includes("primary")) &&
    (el.type === "submit" || el.isPrimary)
  ) {
    const hasSubmitOrPrimary =
      parsed.tokens.includes("submit") && parsed.tokens.includes("primary");
    textScore += hasSubmitOrPrimary ? 0.22 : 0.1;
  }

  let roleBonus = 0;
  if (parsed.role) {
    if (el.role === parsed.role) {
      roleBonus = 0.16;
    } else if (
      (parsed.role === "textbox" && el.role === "searchbox") ||
      (parsed.role === "searchbox" && el.role === "textbox")
    ) {
      roleBonus = 0.08;
    } else {
      roleBonus = -0.22;
    }
  }

  let nearBonus = 0;
  if (parsed.near) {
    const normNear = normalizeText(parsed.near);
    const normContext = normalizeText(el.context);
    const nearTokens = tokenizeText(parsed.near);
    const ctxTokens = new Set(tokenizeText(el.context));
    const allNearMatched =
      nearTokens.length > 0 && nearTokens.every((t) => ctxTokens.has(t));
    if (normContext && (normContext.includes(normNear) || allNearMatched)) {
      nearBonus = 0.22;
    } else {
      const someMatched = nearTokens.some((t) => ctxTokens.has(t));
      nearBonus = someMatched ? -0.05 : -0.22;
    }
  }

  const ctaBonus = el.isPrimary ? 0.05 : 0;
  const total = Math.max(
    0,
    Math.min(1, textScore + roleBonus + nearBonus + ctaBonus),
  );
  return Math.round(total * 1000) / 1000;
}

const PROBE_INTERACTIVE_SCRIPT = `(() => {
  const isVisible = (el) => {
    if (!el || el.disabled) return false;
    if (el.getAttribute("aria-disabled") === "true") return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const escapeAttr = (v) => String(v).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  const cssIdent = (v) => String(v).replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  const getLabelFor = (el) => {
    if (el.id) {
      const lbl = document.querySelector('label[for="' + escapeAttr(el.id) + '"]');
      if (lbl) return (lbl.innerText || lbl.textContent || "").trim();
    }
    const wrap = el.closest("label");
    if (wrap) return (wrap.innerText || wrap.textContent || "").trim();
    return "";
  };
  const inferRole = (el) => {
    const explicit = (el.getAttribute("role") || "").toLowerCase().trim();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || (tag === "input" && ["button", "submit", "reset"].includes(type))) return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      if (type === "search") return "searchbox";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      return "textbox";
    }
    return tag;
  };
  const buildTarget = (el, role, name) => {
    if (el.id && document.querySelectorAll("#" + cssIdent(el.id)).length === 1) {
      return "loc=css:#" + cssIdent(el.id);
    }
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test");
    if (testId) {
      const sel = '[data-testid="' + escapeAttr(testId) + '"]';
      if (document.querySelectorAll(sel).length === 1) return "loc=css:" + sel;
    }
    const attrName = el.getAttribute("name");
    if (attrName) {
      const sel = el.tagName.toLowerCase() + '[name="' + escapeAttr(attrName) + '"]';
      if (document.querySelectorAll(sel).length === 1) return "loc=css:" + sel;
    }
    if (role && name && name.length <= 80 && !name.includes("\\n")) {
      return "loc=role:" + role + "[name=" + JSON.stringify(name) + "]";
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 4) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + cssIdent(cur.id));
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) {
          part += ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(part);
      cur = parent;
    }
    return "loc=css:" + (parts.join(" > ") || el.tagName.toLowerCase());
  };
  const nodes = Array.from(document.querySelectorAll(
    'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"]'
  ));
  const out = [];
  let idx = 0;
  for (const el of nodes) {
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || (tag === "textarea" ? "textarea" : "")).toLowerCase();
    if (type === "hidden") continue;
    const role = inferRole(el);
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    const label = getLabelFor(el);
    const placeholder = (el.getAttribute("placeholder") || "").trim();
    const title = (el.getAttribute("title") || "").trim();
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    const val = tag === "input" && ["button", "submit", "reset"].includes(type) ? (el.value || "").trim() : "";
    const name = ariaLabel || label || text || val || placeholder || title || "";
    const landmark = el.closest("dialog, [role='dialog'], form, nav, header, footer, main, section, aside");
    const landmarkHeading = landmark ? (landmark.querySelector("h1,h2,h3,h4,legend")?.innerText || landmark.getAttribute("aria-label") || landmark.tagName.toLowerCase()) : "";
    const cls = (el.className && typeof el.className === "string" ? el.className : "").toLowerCase();
    const isPrimary = type === "submit" || /\\b(primary|cta|submit|btn-primary|hero)\\b/.test(cls);
    out.push({
      index: idx++,
      tag,
      role,
      type,
      name: name.slice(0, 120),
      label: label.slice(0, 120),
      ariaLabel: ariaLabel.slice(0, 120),
      placeholder: placeholder.slice(0, 120),
      title: title.slice(0, 120),
      id: el.id || "",
      attrName: el.getAttribute("name") || "",
      dataTestId: el.getAttribute("data-testid") || el.getAttribute("data-test") || "",
      context: String(landmarkHeading || "").replace(/\\s+/g, " ").trim().slice(0, 120),
      isPrimary,
      target: buildTarget(el, role, name),
    });
    if (out.length >= 250) break;
  }
  return out;
})()`;

function parseSnapshotToElements(snap: unknown): ProbedInteractiveElement[] {
  const results: ProbedInteractiveElement[] = [];
  if (!snap) return results;

  const text =
    typeof snap === "string"
      ? snap
      : typeof (snap as { text?: unknown }).text === "string"
        ? (snap as { text: string }).text
        : Array.isArray((snap as { lines?: unknown[] }).lines)
          ? (snap as { lines: unknown[] }).lines.map(String).join("\n")
          : "";

  if (text) {
    const lines = text.split("\n");
    let idx = 0;
    for (const line of lines) {
      const refMatch = /\[ref=([^\]]+)\]|@(\d+)/.exec(line);
      const roleNameMatch =
        /\b(button|link|textbox|searchbox|checkbox|radio|combobox|tab|menuitem)\s+"([^"]+)"/i.exec(
          line,
        );
      if (!roleNameMatch && !refMatch) continue;
      const role = roleNameMatch ? roleNameMatch[1].toLowerCase() : "button";
      const name = roleNameMatch ? roleNameMatch[2] : line.trim();
      const ref = refMatch ? refMatch[1] || refMatch[2] : undefined;
      results.push({
        index: idx++,
        tag: role,
        role,
        type: "",
        name,
        label: name,
        ariaLabel: name,
        placeholder: "",
        title: "",
        id: "",
        attrName: "",
        dataTestId: "",
        context: "",
        isPrimary: /submit|sign in|continue/i.test(name),
        target: ref
          ? `@${ref}`
          : `loc=role:${role}[name=${JSON.stringify(name)}]`,
      });
    }
    return results;
  }

  // Structured nodes array fallback
  const nodes = Array.isArray((snap as { nodes?: unknown[] }).nodes)
    ? (snap as { nodes: Array<Record<string, unknown>> }).nodes
    : Array.isArray(snap)
      ? (snap as Array<Record<string, unknown>>)
      : [];
  let idx = 0;
  for (const node of nodes) {
    const role = String(node.role || "button").toLowerCase();
    const name = String(node.name || node.label || "").trim();
    if (!name) continue;
    const ref = node.ref ? String(node.ref) : undefined;
    results.push({
      index: idx++,
      tag: role,
      role,
      type: String(node.type || ""),
      name,
      label: String(node.label || name),
      ariaLabel: String(node.ariaLabel || name),
      placeholder: String(node.placeholder || ""),
      title: String(node.title || ""),
      id: String(node.id || ""),
      attrName: String(node.nameAttr || ""),
      dataTestId: String(node.dataTestId || ""),
      context: String(node.context || ""),
      isPrimary: Boolean(node.isPrimary),
      target: ref
        ? `@${ref}`
        : `loc=role:${role}[name=${JSON.stringify(name)}]`,
    });
  }
  return results;
}

export async function probeInteractiveElements(
  bridge: AgentPageBridge,
): Promise<ProbedInteractiveElement[]> {
  try {
    const res = await bridge.evaluate<ProbedInteractiveElement[]>(
      PROBE_INTERACTIVE_SCRIPT,
    );
    if (Array.isArray(res)) return res;
  } catch {
    // Fall back to snapshot when evaluate is blocked by strict CSP/policy.
  }

  try {
    const snap = await bridge.snapshot({ mode: "interactive" });
    return parseSnapshotToElements(snap);
  } catch {
    return [];
  }
}

export async function resolveIntentTarget(
  bridge: AgentPageBridge,
  intent: string | IntentTarget,
): Promise<IntentResolveResult> {
  const parsed = parseIntentInput(intent);
  const elements = await probeInteractiveElements(bridge);

  const scored: IntentCandidate[] = elements
    .map((el) => ({
      target: el.target,
      role: el.role,
      label: el.name || el.placeholder || el.id || el.attrName || el.tag,
      score: scoreIntentCandidate(parsed, el),
      ...(el.context ? { context: el.context } : {}),
    }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return {
      resolved: false,
      confidence: 0,
      ambiguous: false,
      candidates: [],
      reason: `No interactive elements matched intent "${parsed.intent}"`,
    };
  }

  const top = scored[0];
  const second = scored[1];
  const hasIndex = typeof parsed.index === "number";

  if (top.score >= 0.55) {
    if (hasIndex) {
      const idx = parsed.index as number;
      if (idx >= 0 && idx < scored.length && scored[idx].score >= 0.45) {
        const chosen = scored[idx];
        return {
          resolved: true,
          target: chosen.target,
          confidence: chosen.score,
          ambiguous: false,
          candidates: scored.slice(0, 3),
        };
      }
      return {
        resolved: false,
        confidence: top.score,
        ambiguous: true,
        candidates: scored.slice(0, 3),
        reason: `Requested candidate index ${idx} is out of range or low-confidence`,
      };
    }

    if (!second || top.score - second.score >= 0.15) {
      return {
        resolved: true,
        target: top.target,
        confidence: top.score,
        ambiguous: false,
        candidates: scored.slice(0, 3),
      };
    }

    return {
      resolved: false,
      confidence: top.score,
      ambiguous: true,
      candidates: scored.slice(0, 3),
      reason: `Ambiguous intent "${parsed.intent}": top candidates scored ${top.score} vs ${second.score} (margin < 0.15)`,
    };
  }

  return {
    resolved: false,
    confidence: top.score,
    ambiguous: scored.length > 1,
    candidates: scored.slice(0, 3),
    reason: `Top match confidence ${top.score} is below safety threshold 0.55 for "${parsed.intent}"`,
  };
}

const PROBE_OBSTACLES_SCRIPT = `(() => {
  const isVisible = (el) => {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 20 && r.height > 20;
  };
  const cssIdent = (v) => String(v).replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  const escapeAttr = (v) => String(v).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  const buildTarget = (el) => {
    if (el.id && document.querySelectorAll("#" + cssIdent(el.id)).length === 1) {
      return "loc=css:#" + cssIdent(el.id);
    }
    const testId = el.getAttribute("data-testid");
    if (testId) return 'loc=css:[data-testid="' + escapeAttr(testId) + '"]';
    const aria = (el.getAttribute("aria-label") || "").trim();
    const role = (el.getAttribute("role") || (el.tagName === "A" ? "link" : "button")).toLowerCase();
    const txt = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    const name = aria || txt;
    if (name && name.length <= 60) {
      return "loc=role:" + role + "[name=" + JSON.stringify(name) + "]";
    }
    return "loc=css:" + el.tagName.toLowerCase();
  };
  const containers = new Set();
  const candidates = Array.from(document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [class*="cookie" i], [id*="cookie" i], [class*="consent" i], [id*="consent" i], [class*="gdpr" i], [class*="modal" i], [class*="newsletter" i], [class*="promo" i], [class*="popup" i], [class*="banner" i], [class*="overlay" i], [class*="backdrop" i]'
  ));
  for (const el of candidates) {
    if (isVisible(el)) containers.add(el);
  }
  for (const el of Array.from(document.querySelectorAll("div, section, aside"))) {
    if (containers.has(el) || !isVisible(el)) continue;
    const s = window.getComputedStyle(el);
    if ((s.position === "fixed" || s.position === "sticky") && Number(s.zIndex || 0) >= 50) {
      const r = el.getBoundingClientRect();
      if (r.height >= 40 && r.width >= 150) containers.add(el);
    }
  }
  const out = [];
  let idx = 0;
  for (const el of containers) {
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 600);
    if (!text) continue;
    const clsId = ((el.className || "") + " " + (el.id || "")).toLowerCase();
    let kind = "sticky_blocker";
    if (/cookie|consent|gdpr|onetrust|cmp/.test(clsId + " " + text.toLowerCase())) kind = "cookie_banner";
    else if (/newsletter|subscribe|mailing/.test(clsId + " " + text.toLowerCase())) kind = "newsletter_modal";
    else if (/promo|discount|offer|sale|deal/.test(clsId + " " + text.toLowerCase())) kind = "promo_modal";
    else if (/backdrop|overlay/.test(clsId)) kind = "backdrop_overlay";
    const btns = Array.from(el.querySelectorAll('button, a[role="button"], [role="button"], input[type="button"], input[type="submit"], [aria-label*="close" i], [aria-label*="dismiss" i]'));
    let dismissTarget;
    let dismissLabel;
    for (const b of btns) {
      if (!isVisible(b)) continue;
      const lbl = (b.getAttribute("aria-label") || b.innerText || b.textContent || b.value || "").replace(/\\s+/g, " ").trim();
      if (/^(accept|allow|agree|reject|decline|got it|ok|okay|close|dismiss|no,? thanks|not now|maybe later|skip|only necessary|essential only|[×✕✖✗x])/i.test(lbl)) {
        dismissLabel = lbl;
        dismissTarget = buildTarget(b);
        break;
      }
    }
    const r = el.getBoundingClientRect();
    out.push({
      id: el.id || "obstacle-" + idx++,
      kind,
      label: text.slice(0, 120),
      text,
      dismissTarget,
      dismissLabel,
      confidence: kind === "cookie_banner" ? 0.92 : 0.8,
      bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
    if (out.length >= 10) break;
  }
  return out;
})()`;

export async function probeObstacles(
  bridge: AgentPageBridge,
): Promise<ProbedObstacle[]> {
  try {
    const raw = await bridge.evaluate<ProbedObstacle[]>(PROBE_OBSTACLES_SCRIPT);
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function dismissObstacles(
  bridge: AgentPageBridge,
  options: DismissObstaclesOptions = {},
): Promise<DismissObstaclesResult> {
  const maxDismiss = Math.max(0, options.maxDismiss ?? 3);
  const settleMs = options.settleMs ?? 100;
  const probed = await probeObstacles(bridge);

  const detected: ObstacleInfo[] = [];
  const dismissed: string[] = [];
  const skipped: Array<{ label: string; reason: string }> = [];
  const clickedTargets = new Set<string>();

  for (const item of probed) {
    if (item.dismissTarget && clickedTargets.has(item.dismissTarget)) {
      continue;
    }
    const fullText = `${item.label} ${item.text || ""}`.trim();
    const dangerous = isDangerousObstacleText(fullText);
    const hasSafeButton = Boolean(
      item.dismissTarget &&
      item.dismissLabel &&
      isSafeDismissLabel(item.dismissLabel),
    );
    const safeToAutoDismiss = !dangerous && hasSafeButton;

    detected.push({
      id: item.id,
      kind: item.kind,
      label: item.label,
      ...(item.dismissTarget ? { dismissTarget: item.dismissTarget } : {}),
      ...(item.dismissLabel ? { dismissLabel: item.dismissLabel } : {}),
      safeToAutoDismiss,
      confidence: item.confidence,
      ...(item.bounds ? { bounds: item.bounds } : {}),
    });

    if (dangerous) {
      skipped.push({
        label: item.label,
        reason:
          "Safety gate: overlay mentions sensitive action (payment/account/password/2FA/CAPTCHA)",
      });
      continue;
    }

    if (!hasSafeButton || !item.dismissTarget) {
      skipped.push({
        label: item.label,
        reason: "No safe non-destructive dismiss button found",
      });
      continue;
    }

    if (dismissed.length >= maxDismiss) {
      skipped.push({
        label: item.label,
        reason: `Exceeded maxDismiss limit (${maxDismiss})`,
      });
      continue;
    }

    try {
      clickedTargets.add(item.dismissTarget);
      await bridge.click(item.dismissTarget);
      dismissed.push(item.dismissLabel || item.label);
    } catch (err) {
      skipped.push({
        label: item.label,
        reason: `Dismiss click failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (dismissed.length > 0) {
    if (bridge.waitForSettle) {
      await bridge.waitForSettle({ timeoutMs: settleMs }).catch(() => {});
    } else if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(settleMs, 250)));
    }
  }

  return { detected, dismissed, skipped };
}

async function computePageSnapshotHash(
  bridge: AgentPageBridge,
): Promise<string> {
  try {
    const text = await bridge.evaluate<string>(
      `document.body ? (document.body.innerText || "").slice(0, 4000) + "|" + document.querySelectorAll("*").length : ""`,
    );
    return String(text ?? "");
  } catch {
    try {
      const snap = await bridge.snapshot({ mode: "compact" });
      return typeof snap === "string" ? snap : JSON.stringify(snap ?? "");
    } catch {
      return "";
    }
  }
}

async function runSingleVerifyPass(
  bridge: AgentPageBridge,
  predicate: VerifyPredicate,
  before: { url: string; snapshotHash?: string },
): Promise<VerifyResult> {
  const checks: VerifyResult["checks"] = [];
  const currentUrl = await bridge.url();

  if (predicate.urlIncludes !== undefined) {
    checks.push({
      kind: "urlIncludes",
      expected: predicate.urlIncludes,
      actual: currentUrl,
      passed: currentUrl.includes(predicate.urlIncludes),
    });
  }

  if (predicate.urlChanged !== undefined) {
    const changed = currentUrl !== before.url;
    checks.push({
      kind: "urlChanged",
      expected: predicate.urlChanged,
      actual: changed,
      passed: changed === predicate.urlChanged,
    });
  }

  let bodyText: string | undefined;
  const readBodyText = async (): Promise<string> => {
    if (bodyText !== undefined) return bodyText;
    try {
      bodyText = String(
        (await bridge.evaluate<string>(
          "document.body ? (document.body.innerText || document.body.textContent || '') : ''",
        )) || "",
      );
    } catch {
      try {
        const snap = await bridge.snapshot({ mode: "compact" });
        bodyText = typeof snap === "string" ? snap : JSON.stringify(snap ?? "");
      } catch {
        bodyText = "";
      }
    }
    return bodyText;
  };

  if (predicate.textAppears !== undefined) {
    const text = await readBodyText();
    checks.push({
      kind: "textAppears",
      expected: predicate.textAppears,
      actual: text.includes(predicate.textAppears),
      passed: text.includes(predicate.textAppears),
    });
  }

  if (predicate.textGone !== undefined) {
    const text = await readBodyText();
    const stillPresent = text.includes(predicate.textGone);
    checks.push({
      kind: "textGone",
      expected: predicate.textGone,
      actual: !stillPresent,
      passed: !stillPresent,
    });
  }

  if (predicate.elementGone !== undefined) {
    const rawSel = predicate.elementGone.startsWith("loc=css:")
      ? predicate.elementGone.slice("loc=css:".length)
      : predicate.elementGone;
    let gone = false;
    try {
      gone = Boolean(
        await bridge.evaluate<boolean>(
          `(() => { const el = document.querySelector(${JSON.stringify(rawSel)}); if (!el) return true; const s = window.getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display === "none" || s.visibility === "hidden" || r.width === 0 || r.height === 0; })()`,
        ),
      );
    } catch {
      gone = false;
    }
    checks.push({
      kind: "elementGone",
      expected: predicate.elementGone,
      actual: gone,
      passed: gone,
    });
  }

  if (predicate.networkMatches !== undefined) {
    let matched = false;
    if (bridge.network) {
      try {
        const log = await bridge.network();
        const pattern = predicate.networkMatches;
        matched = (log?.entries || []).some(
          (e) =>
            e.url.includes(pattern) &&
            (e.status === undefined || e.status < 400),
        );
      } catch {
        matched = false;
      }
    }
    checks.push({
      kind: "networkMatches",
      expected: predicate.networkMatches,
      actual: matched,
      passed: matched,
    });
  }

  if (predicate.domChanged !== undefined) {
    const currentHash = await computePageSnapshotHash(bridge);
    const changed =
      before.snapshotHash !== undefined
        ? currentHash !== before.snapshotHash
        : currentUrl !== before.url;
    checks.push({
      kind: "domChanged",
      expected: predicate.domChanged,
      actual: changed,
      passed: changed === predicate.domChanged,
    });
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}

export async function verifyPostConditions(
  bridge: AgentPageBridge,
  predicate: VerifyPredicate,
  before: { url: string; snapshotHash?: string },
): Promise<VerifyResult> {
  const timeoutMs = Math.max(0, predicate.timeoutMs ?? 0);
  const deadline = Date.now() + timeoutMs;
  let result = await runSingleVerifyPass(bridge, predicate, before);
  while (!result.passed && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    result = await runSingleVerifyPass(bridge, predicate, before);
  }
  return result;
}

const PROBE_FORMS_SCRIPT = `(() => {
  const isVisible = (el) => {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const escapeAttr = (v) => String(v).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  const cssIdent = (v) => String(v).replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  const getLabel = (el) => {
    if (el.id) {
      const lbl = document.querySelector('label[for="' + escapeAttr(el.id) + '"]');
      if (lbl) return (lbl.innerText || lbl.textContent || "").trim();
    }
    const wrap = el.closest("label");
    if (wrap) return (wrap.innerText || wrap.textContent || "").trim();
    return "";
  };
  const buildTarget = (el) => {
    if (el.id && document.querySelectorAll("#" + cssIdent(el.id)).length === 1) {
      return "loc=css:#" + cssIdent(el.id);
    }
    const testId = el.getAttribute("data-testid");
    if (testId) return 'loc=css:[data-testid="' + escapeAttr(testId) + '"]';
    const name = el.getAttribute("name");
    if (name) {
      const sel = el.tagName.toLowerCase() + '[name="' + escapeAttr(name) + '"]';
      if (document.querySelectorAll(sel).length === 1) return "loc=css:" + sel;
    }
    return "loc=css:" + el.tagName.toLowerCase();
  };
  const controls = Array.from(document.querySelectorAll("input, select, textarea"));
  const fields = [];
  let formCounter = 0;
  const formIds = new WeakMap();
  const getFormInfo = (el) => {
    const form = el.closest("form");
    if (!form) return { formId: "orphan", submitTarget: undefined, submitLabel: undefined };
    let fid = formIds.get(form);
    if (!fid) {
      fid = form.id || "form-" + formCounter++;
      formIds.set(form, fid);
    }
    const sub = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
    return {
      formId: fid,
      submitTarget: sub && isVisible(sub) ? buildTarget(sub) : undefined,
      submitLabel: sub ? (sub.innerText || sub.value || sub.getAttribute("aria-label") || "Submit").trim() : undefined,
    };
  };
  for (const el of controls) {
    const tagName = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || (tagName === "textarea" ? "textarea" : tagName === "select" ? "select" : "text")).toLowerCase();
    if (["hidden", "submit", "button", "reset", "image"].includes(type)) continue;
    if (!isVisible(el) || el.disabled) continue;
    const fInfo = getFormInfo(el);
    const name = el.getAttribute("name") || "";
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    const label = getLabel(el);
    const placeholder = (el.getAttribute("placeholder") || "").trim();
    const autocomplete = (el.getAttribute("autocomplete") || "").trim();
    const sensitive = type === "password" || /cc-|card|cvv|cvc|secret|token|pin/i.test(name + " " + autocomplete + " " + label);
    const options = tagName === "select" ? Array.from(el.options || []).map((o) => (o.value || o.text || "").trim()).filter(Boolean) : undefined;
    fields.push({
      formId: fInfo.formId,
      submitTarget: fInfo.submitTarget,
      submitLabel: fInfo.submitLabel,
      name,
      id: el.id || "",
      label,
      ariaLabel,
      placeholder,
      autocomplete,
      type,
      tagName,
      required: Boolean(el.required || el.getAttribute("aria-required") === "true"),
      value: sensitive ? "[redacted]" : (el.value || ""),
      checked: type === "checkbox" || type === "radio" ? Boolean(el.checked) : undefined,
      options,
      sensitive,
      target: buildTarget(el),
    });
  }
  const validationErrors = [];
  for (const el of Array.from(document.querySelectorAll('[aria-invalid="true"], .error, .invalid-feedback, [role="alert"]'))) {
    if (!isVisible(el)) continue;
    const msg = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (msg && !validationErrors.includes(msg)) validationErrors.push(msg);
  }
  for (const el of controls) {
    if (typeof el.validationMessage === "string" && el.validationMessage.trim()) {
      const lbl = getLabel(el) || el.getAttribute("name") || el.id || "field";
      const entry = lbl + ": " + el.validationMessage.trim();
      if (!validationErrors.includes(entry)) validationErrors.push(entry);
    }
  }
  return { fields, validationErrors };
})()`;

const PROBE_VALIDATION_ERRORS_SCRIPT = `(() => {
  const isVisible = (el) => {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const errors = [];
  for (const el of Array.from(document.querySelectorAll('[aria-invalid="true"], .error, .invalid-feedback, [role="alert"]'))) {
    if (!isVisible(el)) continue;
    const msg = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (msg && !errors.includes(msg)) errors.push(msg);
  }
  for (const el of Array.from(document.querySelectorAll("input, select, textarea"))) {
    if (typeof el.validationMessage === "string" && el.validationMessage.trim()) {
      const name = el.getAttribute("aria-label") || el.getAttribute("name") || el.id || "field";
      const entry = name + ": " + el.validationMessage.trim();
      if (!errors.includes(entry)) errors.push(entry);
    }
  }
  return errors;
})()`;

export function matchFieldKeyScore(
  key: string,
  value: string | boolean | number,
  field: ProbedFormField,
): number {
  const normKey = normalizeText(key);
  const compactKey = normKey.replace(/\s+/g, "");
  const keyTokens = tokenizeText(key);
  const synonyms = FIELD_SYNONYMS[compactKey] || [];

  const attrs = [
    field.name,
    field.id,
    field.autocomplete,
    field.label,
    field.ariaLabel,
    field.placeholder,
  ].filter(Boolean);

  let best = 0;
  for (const attr of attrs) {
    const normAttr = normalizeText(attr);
    const compactAttr = normAttr.replace(/\s+/g, "");
    if (!normAttr) continue;

    if (normAttr === normKey || compactAttr === compactKey) {
      best = Math.max(best, 0.95);
      continue;
    }
    if (synonyms.some((s) => normalizeText(s) === normAttr)) {
      best = Math.max(best, 0.88);
      continue;
    }
    if (
      normAttr.includes(normKey) ||
      normKey.includes(normAttr) ||
      synonyms.some((s) => normAttr.includes(normalizeText(s)))
    ) {
      best = Math.max(best, 0.72);
      continue;
    }

    const attrTokens = tokenizeText(attr);
    if (attrTokens.length > 0 && keyTokens.length > 0) {
      const attrSet = new Set(attrTokens);
      const overlap =
        keyTokens.filter((t) => attrSet.has(t)).length / keyTokens.length;
      if (overlap > 0) {
        best = Math.max(best, overlap * 0.65);
      }
    }
  }

  // Type affinity bonuses
  if (typeof value === "boolean") {
    if (field.type === "checkbox" || field.type === "radio") best += 0.12;
    else best -= 0.25;
  } else {
    if (compactKey === "email" && field.type === "email") best += 0.12;
    if (compactKey === "password" && field.type === "password") best += 0.15;
    if (compactKey === "phone" && field.type === "tel") best += 0.12;
  }

  return Math.max(0, Math.min(1, Math.round(best * 1000) / 1000));
}

function isSensitiveFieldOrKey(
  key: string,
  value: string | boolean | number,
  field?: ProbedFormField,
): boolean {
  if (field?.sensitive || field?.type === "password") return true;
  if (typeof value === "string" && /\{\{cred:[^}]+\}\}/.test(value))
    return true;
  return /password|passcode|secret|token|api[_-]?key|cvv|cvc|credit[_-]?card|pin/i.test(
    key,
  );
}

function toDesiredBoolean(value: string | boolean | number): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const norm = String(value).trim().toLowerCase();
  return norm === "true" || norm === "1" || norm === "yes" || norm === "on";
}

function resolveSelectValue(desired: string, options?: string[]): string {
  if (!options || options.length === 0) return desired;
  const exact = options.find((o) => o === desired);
  if (exact) return exact;
  const normDesired = normalizeText(desired);
  const ci = options.find((o) => normalizeText(o) === normDesired);
  if (ci) return ci;
  const sub = options.find((o) => normalizeText(o).includes(normDesired));
  return sub || desired;
}

export async function smartFill(
  bridge: AgentPageBridge,
  options: SmartFillOptions,
): Promise<SmartFillResult> {
  const beforeUrl = await bridge.url();
  const beforeSnapHash = options.verify?.domChanged
    ? await computePageSnapshotHash(bridge)
    : undefined;

  if (options.autoDismiss !== false) {
    await dismissObstacles(bridge);
  }

  let formData: ProbedFormData = { fields: [], validationErrors: [] };
  try {
    const probed = await bridge.evaluate<ProbedFormData>(PROBE_FORMS_SCRIPT);
    if (probed && Array.isArray(probed.fields)) {
      formData = probed;
    }
  } catch {
    formData = { fields: [], validationErrors: [] };
  }

  const usedTargets = new Set<string>();
  const filled: SmartFillFieldResult[] = [];
  const unmatchedKeys: string[] = [];
  let matchedSubmitTarget: string | undefined;

  for (const [key, rawValue] of Object.entries(options.data || {})) {
    let bestField: ProbedFormField | undefined;
    let bestScore = 0;

    for (const field of formData.fields) {
      if (usedTargets.has(field.target)) continue;
      const score = matchFieldKeyScore(key, rawValue, field);
      if (score > bestScore) {
        bestScore = score;
        bestField = field;
      }
    }

    if (!bestField || bestScore < 0.45) {
      unmatchedKeys.push(key);
      filled.push({
        key,
        ok: false,
        redacted: isSensitiveFieldOrKey(key, rawValue),
        error: `No matching visible form field for key "${key}"`,
      });
      continue;
    }

    usedTargets.add(bestField.target);
    if (!matchedSubmitTarget && bestField.submitTarget) {
      matchedSubmitTarget = bestField.submitTarget;
    }

    const redacted = isSensitiveFieldOrKey(key, rawValue, bestField);
    const matchedLabel =
      bestField.label ||
      bestField.ariaLabel ||
      bestField.name ||
      bestField.id ||
      key;

    try {
      if (bestField.type === "checkbox" || bestField.type === "radio") {
        const desired = toDesiredBoolean(rawValue);
        if (Boolean(bestField.checked) !== desired) {
          await bridge.click(bestField.target);
        }
      } else if (
        bestField.tagName === "select" ||
        bestField.type === "select"
      ) {
        const chosen = resolveSelectValue(String(rawValue), bestField.options);
        if (bridge.selectOption) {
          await bridge.selectOption(bestField.target, chosen);
        } else {
          await bridge.fill(bestField.target, chosen);
        }
      } else {
        await bridge.fill(bestField.target, String(rawValue));
      }

      filled.push({
        key,
        matchedLabel,
        target: bestField.target,
        kind: bestField.type || bestField.tagName,
        ok: true,
        redacted,
      });
    } catch (err) {
      filled.push({
        key,
        matchedLabel,
        target: bestField.target,
        kind: bestField.type || bestField.tagName,
        ok: false,
        redacted,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let submitted = false;
  if (options.submit) {
    let submitTarget: string | undefined;
    if (options.submit === true) {
      if (matchedSubmitTarget) {
        submitTarget = matchedSubmitTarget;
      } else {
        const resolved = await resolveIntentTarget(bridge, "primary submit");
        if (resolved.resolved) submitTarget = resolved.target;
      }
    } else if (typeof options.submit === "string") {
      const s = options.submit.trim();
      if (
        s.startsWith("@") ||
        s.startsWith("loc=") ||
        s.startsWith("#") ||
        s.startsWith(".") ||
        s.startsWith("[")
      ) {
        submitTarget = s;
      } else {
        const resolved = await resolveIntentTarget(bridge, s);
        if (resolved.resolved) submitTarget = resolved.target;
      }
    }

    if (submitTarget) {
      await bridge.click(submitTarget, { action: "submit" });
      submitted = true;
    }
  }

  if (options.settle !== false && bridge.waitForSettle) {
    await bridge.waitForSettle({ quietMs: 150, maxMs: 450 }).catch(() => {});
  }

  let validationErrors: string[] = [];
  try {
    const errs = await bridge.evaluate<string[]>(
      PROBE_VALIDATION_ERRORS_SCRIPT,
    );
    if (Array.isArray(errs)) validationErrors = errs;
  } catch {
    validationErrors = formData.validationErrors;
  }

  const verify = options.verify
    ? await verifyPostConditions(bridge, options.verify, {
        url: beforeUrl,
        snapshotHash: beforeSnapHash,
      })
    : undefined;

  const finalUrl = await bridge.url();
  const ok =
    unmatchedKeys.length === 0 &&
    filled.every((f) => f.ok) &&
    validationErrors.length === 0 &&
    (options.submit ? submitted : true) &&
    (verify ? verify.passed : true);

  return {
    ok,
    filled,
    unmatchedKeys,
    submitted,
    validationErrors,
    ...(verify ? { verify } : {}),
    url: finalUrl,
  };
}

function isObscuredError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as {
    message?: unknown;
    error?: unknown;
    details?: { blockedBy?: unknown };
  };
  if (anyErr.details?.blockedBy) return true;
  const msg = String(anyErr.message ?? anyErr.error ?? err).toLowerCase();
  return (
    msg.includes("obscured") ||
    msg.includes("blockedby") ||
    msg.includes("cannot receive input") ||
    msg.includes("intercept") ||
    msg.includes("covered by")
  );
}

async function dispatchBridgeAction(
  bridge: AgentPageBridge,
  target: string,
  options: IntentActOptions,
): Promise<unknown> {
  switch (options.kind) {
    case "click":
      return bridge.click(target, {
        ...(options.button ? { button: options.button } : {}),
        ...(options.action ? { action: options.action } : {}),
      });
    case "dblclick":
      return bridge.dblclick
        ? bridge.dblclick(target)
        : bridge.click(target, { clickCount: 2 });
    case "hover":
      if (!bridge.hover) throw new Error("Bridge does not support hover");
      return bridge.hover(target);
    case "fill":
      return bridge.fill(target, options.value ?? "");
    case "select":
      return bridge.selectOption
        ? bridge.selectOption(target, options.value ?? "")
        : bridge.fill(target, options.value ?? "");
    case "press":
      if (!bridge.press) throw new Error("Bridge does not support press");
      return bridge.press(target, options.key ?? options.value ?? "Enter");
    case "focus":
      if (!bridge.focus) throw new Error("Bridge does not support focus");
      return bridge.focus(target);
    case "type":
      return bridge.type
        ? bridge.type(target, options.value ?? "")
        : bridge.fill(target, options.value ?? "");
    case "scroll":
      if (bridge.scroll) {
        return bridge.scroll(
          target,
          options.value ? { direction: options.value } : undefined,
        );
      }
      return bridge.evaluate("window.scrollBy(0, 400)");
  }
}

export async function actWithIntent(
  bridge: AgentPageBridge,
  options: IntentActOptions,
): Promise<IntentActResult> {
  const beforeUrl = await bridge.url();
  const beforeSnapHash = options.verify?.domChanged
    ? await computePageSnapshotHash(bridge)
    : undefined;

  const dismissedObstacles: string[] = [];
  if (options.autoDismiss) {
    const dismissRes = await dismissObstacles(bridge);
    dismissedObstacles.push(...dismissRes.dismissed);
  }

  let resolvedTarget = options.target;
  let resolution: IntentResolveResult | undefined;

  if (!resolvedTarget) {
    if (!options.intent) {
      return {
        ok: false,
        kind: options.kind,
        ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
        error: "Either target or intent is required for actWithIntent",
        errorCode: "MISSING_TARGET",
      };
    }
    resolution = await resolveIntentTarget(bridge, options.intent);
    if (!resolution.resolved || !resolution.target) {
      return {
        ok: false,
        kind: options.kind,
        resolution,
        ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
        error: resolution.reason || "Could not unambiguously resolve intent",
        errorCode: resolution.ambiguous
          ? "AMBIGUOUS_INTENT"
          : "INTENT_NOT_FOUND",
        candidates: resolution.candidates,
      };
    }
    resolvedTarget = resolution.target;
  }

  let receipt: unknown;
  try {
    receipt = await dispatchBridgeAction(bridge, resolvedTarget, options);
    if (
      receipt &&
      typeof receipt === "object" &&
      (receipt as { ok?: unknown }).ok === false
    ) {
      throw Object.assign(
        new Error(
          String((receipt as { error?: unknown }).error || "Action failed"),
        ),
        receipt,
      );
    }
  } catch (err) {
    if (isObscuredError(err)) {
      const retryDismiss = await dismissObstacles(bridge);
      dismissedObstacles.push(...retryDismiss.dismissed);
      try {
        receipt = await dispatchBridgeAction(bridge, resolvedTarget, options);
      } catch (retryErr) {
        const anyErr = retryErr as { error_code?: string; errorCode?: string };
        return {
          ok: false,
          kind: options.kind,
          resolvedTarget,
          ...(resolution ? { resolution } : {}),
          ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
          error:
            retryErr instanceof Error ? retryErr.message : String(retryErr),
          errorCode:
            anyErr?.errorCode || anyErr?.error_code || "ELEMENT_OBSCURED",
        };
      }
    } else if (options.heal && options.intent) {
      const healed = await resolveIntentTarget(bridge, options.intent);
      if (
        healed.resolved &&
        healed.target &&
        healed.target !== resolvedTarget
      ) {
        resolution = healed;
        resolvedTarget = healed.target;
        try {
          receipt = await dispatchBridgeAction(bridge, resolvedTarget, options);
        } catch (healErr) {
          const anyErr = healErr as { error_code?: string; errorCode?: string };
          return {
            ok: false,
            kind: options.kind,
            resolvedTarget,
            resolution,
            ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
            error: healErr instanceof Error ? healErr.message : String(healErr),
            errorCode:
              anyErr?.errorCode || anyErr?.error_code || "ACTION_FAILED",
          };
        }
      } else {
        const anyErr = err as { error_code?: string; errorCode?: string };
        return {
          ok: false,
          kind: options.kind,
          resolvedTarget,
          ...(resolution ? { resolution } : {}),
          ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
          error: err instanceof Error ? err.message : String(err),
          errorCode: anyErr?.errorCode || anyErr?.error_code || "ACTION_FAILED",
        };
      }
    } else {
      const anyErr = err as { error_code?: string; errorCode?: string };
      return {
        ok: false,
        kind: options.kind,
        resolvedTarget,
        ...(resolution ? { resolution } : {}),
        ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
        error: err instanceof Error ? err.message : String(err),
        errorCode: anyErr?.errorCode || anyErr?.error_code || "ACTION_FAILED",
      };
    }
  }

  if (options.settle !== false && bridge.waitForSettle) {
    await bridge.waitForSettle().catch(() => {});
  }

  const verify = options.verify
    ? await verifyPostConditions(bridge, options.verify, {
        url: beforeUrl,
        snapshotHash: beforeSnapHash,
      })
    : undefined;

  return {
    ok: verify ? verify.passed : true,
    kind: options.kind,
    resolvedTarget,
    ...(resolution ? { resolution } : {}),
    ...(dismissedObstacles.length ? { dismissedObstacles } : {}),
    receipt,
    ...(verify ? { verify } : {}),
  };
}
