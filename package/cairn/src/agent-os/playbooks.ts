import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  actWithIntent,
  dismissObstacles,
  smartFill,
  verifyPostConditions,
} from "./intent-act.js";
import type {
  AgentPageBridge,
  ExtractOptions,
  ExtractResult,
  PageSenseOptions,
  PageSenseResult,
  PlaybookCompileInput,
  PlaybookDefinition,
  PlaybookRunOptions,
  PlaybookRunResult,
  PlaybookStep,
  PlaybookStepReceipt,
  PlaybookSummary,
} from "./types.js";

const BUILTIN_CREATED_AT = "2026-01-01T00:00:00.000Z";

export const BUILTIN_PLAYBOOKS: readonly PlaybookDefinition[] = Object.freeze([
  {
    id: "builtin:clean-article-reader",
    name: "Clean Article Reader",
    description:
      "Dismiss cookie/newsletter overlays and extract clean main-body article markdown.",
    domainPattern: "*",
    version: 1,
    params: [],
    steps: [
      { op: "dismissObstacles", maxDismiss: 3 },
      { op: "extract", mode: "article", saveAs: "article" },
    ],
    createdAt: BUILTIN_CREATED_AT,
    updatedAt: BUILTIN_CREATED_AT,
    builtin: true,
    stats: { runs: 0, successes: 0, avgDurationMs: 0 },
  },
  {
    id: "builtin:paginated-table-extract",
    name: "Paginated Table Extractor",
    description:
      "Clear blocking banners and extract up to 5 pages of structured table rows.",
    domainPattern: "*",
    version: 1,
    params: [],
    steps: [
      { op: "dismissObstacles", maxDismiss: 3 },
      {
        op: "extract",
        mode: "table",
        maxItems: 200,
        paginate: { maxPages: 5, maxItems: 200, settleMs: 400 },
        saveAs: "rows",
      },
    ],
    createdAt: BUILTIN_CREATED_AT,
    updatedAt: BUILTIN_CREATED_AT,
    builtin: true,
    stats: { runs: 0, successes: 0, avgDurationMs: 0 },
  },
  {
    id: "builtin:search-and-extract",
    name: "Search and Extract Results",
    description:
      "Dismiss overlays, fill the search input with {{query}}, submit, and extract structured results.",
    domainPattern: "*",
    version: 1,
    params: ["query"],
    steps: [
      { op: "dismissObstacles", maxDismiss: 2 },
      { op: "act", kind: "fill", intent: "search box", value: "{{query}}" },
      { op: "act", kind: "press", intent: "search box", key: "Enter" },
      { op: "wait", for: "settle", timeout: 3000 },
      { op: "extract", mode: "auto", maxItems: 50, saveAs: "results" },
    ],
    createdAt: BUILTIN_CREATED_AT,
    updatedAt: BUILTIN_CREATED_AT,
    builtin: true,
    stats: { runs: 0, successes: 0, avgDurationMs: 0 },
  },
  {
    id: "builtin:dismiss-and-sense",
    name: "Dismiss Obstacles and Settle",
    description:
      "Clear non-destructive cookie/promo overlays and wait for page settle before sensing.",
    domainPattern: "*",
    version: 1,
    params: [],
    steps: [
      { op: "dismissObstacles", maxDismiss: 3 },
      { op: "wait", for: "settle", timeout: 1500 },
    ],
    createdAt: BUILTIN_CREATED_AT,
    updatedAt: BUILTIN_CREATED_AT,
    builtin: true,
    stats: { runs: 0, successes: 0, avgDurationMs: 0 },
  },
]);

const PARAM_TOKEN_RE = /\{\{([a-zA-Z0-9_.:-]+)\}\}/g;

function slugifyId(name: string): string {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `pb:${slug || "custom"}`;
}

function collectTemplateParams(value: unknown, found: Set<string>): void {
  if (typeof value === "string") {
    let m: RegExpExecArray | null;
    PARAM_TOKEN_RE.lastIndex = 0;
    while ((m = PARAM_TOKEN_RE.exec(value)) !== null) {
      const token = m[1];
      if (!token.startsWith("cred:")) {
        found.add(token);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTemplateParams(item, found);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectTemplateParams(v, found);
  }
}

export function compilePlaybook(
  input: PlaybookCompileInput,
): PlaybookDefinition {
  const name = String(input.name || "").trim();
  if (!name) {
    throw new Error("Playbook name is required");
  }
  const domainPattern = String(input.domainPattern || "").trim();
  if (!domainPattern) {
    throw new Error("Playbook domainPattern is required");
  }
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error("Playbook must define at least one step");
  }

  const id = String(input.id || "").trim() || slugifyId(name);
  if (id.startsWith("builtin:")) {
    throw new Error('Custom playbook id cannot use reserved "builtin:" prefix');
  }

  const paramSet = new Set<string>(
    (input.params || []).map((p) => String(p).trim()).filter(Boolean),
  );
  collectTemplateParams(input.steps, paramSet);

  const now = new Date().toISOString();
  return {
    id,
    name,
    description: String(input.description || name).trim(),
    domainPattern,
    version: 1,
    params: Array.from(paramSet),
    steps: structuredClone(input.steps),
    createdAt: now,
    updatedAt: now,
    builtin: false,
    stats: { runs: 0, successes: 0, avgDurationMs: 0 },
  };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function scorePatternMatch(domainPattern: string, url: string): number {
  const pattern = String(domainPattern || "").trim();
  if (!pattern) return 0;
  if (pattern === "*") return 1;

  let hostname = "";
  let hostAndPath = url;
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    hostAndPath = `${hostname}${parsed.pathname}${parsed.search}`.toLowerCase();
  } catch {
    hostAndPath = url.toLowerCase();
    hostname = hostAndPath.split("/")[0] || "";
  }

  const normPattern = pattern.replace(/^https?:\/\//i, "").toLowerCase();
  if (normPattern.includes("/")) {
    if (!globToRegExp(normPattern).test(hostAndPath)) return 0;
    return 100 + normPattern.replace(/\*/g, "").length;
  }

  if (hostname === normPattern) {
    return 200 + normPattern.length;
  }
  if (normPattern.startsWith("*.")) {
    const suffix = normPattern.slice(2);
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) {
      return 120 + suffix.length;
    }
  }
  if (globToRegExp(normPattern).test(hostname)) {
    return 80 + normPattern.replace(/\*/g, "").length;
  }
  return 0;
}

export function toPlaybookSummary(def: PlaybookDefinition): PlaybookSummary {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    domainPattern: def.domainPattern,
    params: [...def.params],
    stepCount: def.steps.length,
    ...(def.builtin ? { builtin: true } : {}),
  };
}

export function matchPlaybooksForUrl(
  playbooks: PlaybookDefinition[],
  url: string,
): PlaybookSummary[] {
  const matched = playbooks
    .map((pb) => ({ pb, matchScore: scorePatternMatch(pb.domainPattern, url) }))
    .filter((entry) => entry.matchScore > 0)
    .sort((a, b) => {
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      const aCustom = a.pb.builtin ? 0 : 1;
      const bCustom = b.pb.builtin ? 0 : 1;
      if (bCustom !== aCustom) return bCustom - aCustom;
      return (b.pb.stats?.successes || 0) - (a.pb.stats?.successes || 0);
    });

  return matched.map((m) => toPlaybookSummary(m.pb));
}

interface PersistedPlaybookFile {
  version: 1;
  playbooks: PlaybookDefinition[];
  builtinStats?: Record<
    string,
    { runs: number; successes: number; avgDurationMs: number }
  >;
}

export class PlaybookStore {
  private readonly dir: string;
  private readonly filePath: string;

  constructor(dir: string) {
    this.dir = dir;
    this.filePath = join(dir, "playbooks.json");
  }

  private readStore(): PersistedPlaybookFile {
    if (!existsSync(this.filePath)) {
      return { version: 1, playbooks: [], builtinStats: {} };
    }
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedPlaybookFile>;
      return {
        version: 1,
        playbooks: Array.isArray(parsed.playbooks) ? parsed.playbooks : [],
        builtinStats:
          parsed.builtinStats && typeof parsed.builtinStats === "object"
            ? parsed.builtinStats
            : {},
      };
    } catch {
      return { version: 1, playbooks: [], builtinStats: {} };
    }
  }

  private writeStore(data: PersistedPlaybookFile): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmpPath = join(
      this.dir,
      `playbooks.json.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
    );
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, this.filePath);
    chmodSync(this.filePath, 0o600);
  }

  list(): PlaybookDefinition[] {
    const store = this.readStore();
    const builtins = BUILTIN_PLAYBOOKS.map((pb) => {
      const stats = store.builtinStats?.[pb.id] ?? pb.stats;
      return {
        ...structuredClone(pb),
        ...(stats ? { stats: { ...stats } } : {}),
      };
    });
    const custom = store.playbooks.filter(
      (pb) => !pb.id.startsWith("builtin:"),
    );
    return [...custom, ...builtins];
  }

  get(id: string): PlaybookDefinition | undefined {
    return this.list().find((pb) => pb.id === id);
  }

  save(def: PlaybookDefinition): PlaybookDefinition {
    if (def.id.startsWith("builtin:") || def.builtin) {
      throw new Error(`Cannot overwrite built-in playbook "${def.id}"`);
    }
    const store = this.readStore();
    const now = new Date().toISOString();
    const idx = store.playbooks.findIndex((pb) => pb.id === def.id);
    let saved: PlaybookDefinition;
    if (idx >= 0) {
      const existing = store.playbooks[idx];
      saved = {
        ...structuredClone(def),
        builtin: false,
        version: Math.max(existing.version + 1, def.version || 1),
        createdAt: existing.createdAt || def.createdAt || now,
        updatedAt: now,
        stats: def.stats ??
          existing.stats ?? { runs: 0, successes: 0, avgDurationMs: 0 },
      };
      store.playbooks[idx] = saved;
    } else {
      saved = {
        ...structuredClone(def),
        builtin: false,
        version: def.version || 1,
        createdAt: def.createdAt || now,
        updatedAt: now,
        stats: def.stats ?? { runs: 0, successes: 0, avgDurationMs: 0 },
      };
      store.playbooks.push(saved);
    }
    this.writeStore(store);
    return saved;
  }

  delete(id: string): boolean {
    if (id.startsWith("builtin:")) {
      return false;
    }
    const store = this.readStore();
    const next = store.playbooks.filter((pb) => pb.id !== id);
    if (next.length === store.playbooks.length) {
      return false;
    }
    store.playbooks = next;
    this.writeStore(store);
    return true;
  }

  matchUrl(url: string): PlaybookSummary[] {
    return matchPlaybooksForUrl(this.list(), url);
  }

  recordRun(id: string, ok: boolean, durationMs: number): void {
    const store = this.readStore();
    const updateStats = (prev?: {
      runs: number;
      successes: number;
      avgDurationMs: number;
    }) => {
      const runs = (prev?.runs ?? 0) + 1;
      const successes = (prev?.successes ?? 0) + (ok ? 1 : 0);
      const prevTotal = (prev?.avgDurationMs ?? 0) * (prev?.runs ?? 0);
      const avgDurationMs = Math.round((prevTotal + durationMs) / runs);
      return { runs, successes, avgDurationMs };
    };

    if (id.startsWith("builtin:")) {
      const exists = BUILTIN_PLAYBOOKS.some((b) => b.id === id);
      if (!exists) return;
      store.builtinStats = store.builtinStats || {};
      store.builtinStats[id] = updateStats(store.builtinStats[id]);
      this.writeStore(store);
      return;
    }

    const pb = store.playbooks.find((p) => p.id === id);
    if (!pb) return;
    pb.stats = updateStats(pb.stats);
    pb.updatedAt = new Date().toISOString();
    this.writeStore(store);
  }
}

export class PlaybookParamError extends Error {
  readonly code = "MISSING_PLAYBOOK_PARAMS";
  readonly missingParams: string[];
  constructor(missingParams: string[]) {
    super(
      `Missing required playbook parameter(s): ${missingParams.join(", ")}`,
    );
    this.name = "PlaybookParamError";
    this.missingParams = missingParams;
  }
}

export function substitutePlaybookParams(
  steps: PlaybookStep[],
  declaredParams: string[],
  providedParams: Record<string, string | number | boolean> = {},
): PlaybookStep[] {
  const missing = new Set<string>();

  for (const p of declaredParams) {
    if (p.startsWith("cred:")) continue;
    if (providedParams[p] === undefined) {
      missing.add(p);
    }
  }

  const requiredInSteps = new Set<string>();
  collectTemplateParams(steps, requiredInSteps);
  for (const p of requiredInSteps) {
    if (providedParams[p] === undefined) {
      missing.add(p);
    }
  }

  if (missing.size > 0) {
    throw new PlaybookParamError(Array.from(missing));
  }

  const replaceNode = (node: unknown): unknown => {
    if (typeof node === "string") {
      return node.replace(PARAM_TOKEN_RE, (full, token: string) => {
        if (token.startsWith("cred:")) {
          return full;
        }
        const val = providedParams[token];
        return val !== undefined ? String(val) : full;
      });
    }
    if (Array.isArray(node)) {
      return node.map(replaceNode);
    }
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = replaceNode(v);
      }
      return out;
    }
    return node;
  };

  return replaceNode(steps) as PlaybookStep[];
}

function buildRecoveryHint(step: PlaybookStep, errorMsg: string): string {
  const lower = errorMsg.toLowerCase();
  if (lower.includes("captcha") || lower.includes("human")) {
    return 'Human verification gate encountered; call task_space({ action: "handoff" }) instead of retrying automatically.';
  }
  switch (step.op) {
    case "goto":
      return `Verify URL "${step.url}" is reachable and allowed by host network policy, then retry.`;
    case "dismissObstacles":
      return "Run diagnosePage() to inspect blocking overlays or safety-gated dialogs.";
    case "act":
      return lower.includes("ambiguous")
        ? `Refine step target/intent ("${step.intent || step.target}") with role or near context, or pass explicit selector.`
        : `Call diagnosePage() or sensePage() to refresh element targets for "${step.intent || step.target}".`;
    case "smartFill":
      return "Inspect form field labels and validationErrors via diagnosePage() / sensePage() before re-running smartFill.";
    case "wait":
      return `Increase wait timeout or verify the expected ${step.for} condition actually triggers on this page.`;
    case "extract":
      return `Check page content readiness or switch extract mode (current: "${step.mode || "auto"}").`;
    case "assert":
      return "Run sensePage() or diagnosePage() to inspect current URL/DOM state against assert predicate.";
  }
}

export async function runPlaybook(
  bridge: AgentPageBridge,
  playbook: PlaybookDefinition,
  options: Omit<PlaybookRunOptions, "id"> & {
    extractFn?: (
      bridge: AgentPageBridge,
      opts: ExtractOptions,
    ) => Promise<ExtractResult>;
    senseFn?: (
      bridge: AgentPageBridge,
      opts?: PageSenseOptions,
    ) => Promise<PageSenseResult>;
  } = {},
): Promise<PlaybookRunResult> {
  const startedAt = Date.now();
  const receipts: PlaybookStepReceipt[] = [];
  const outputs: Record<string, unknown> = {};

  let resolvedSteps: PlaybookStep[];
  try {
    resolvedSteps = substitutePlaybookParams(
      playbook.steps,
      playbook.params,
      options.params,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      playbookId: playbook.id,
      stepsRun: 0,
      totalSteps: playbook.steps.length,
      durationMs: Date.now() - startedAt,
      receipts: [],
      outputs: {},
      failedStep: 0,
      error: msg,
      recoveryHint:
        err instanceof PlaybookParamError
          ? `Supply missing params (${err.missingParams.join(", ")}) in PlaybookRunOptions.params.`
          : "Verify playbook parameter types and retry.",
    };
  }

  let initialUrl = "";
  try {
    initialUrl = await bridge.url();
  } catch {
    initialUrl = "";
  }

  const stopOnError = options.stopOnError !== false;
  const autoHeal = options.autoHeal !== false;
  let stepsRun = 0;

  for (let i = 0; i < resolvedSteps.length; i += 1) {
    const step = resolvedSteps[i];
    const stepStart = Date.now();
    try {
      let summary = "";
      switch (step.op) {
        case "goto": {
          await bridge.goto(
            step.url,
            step.waitUntil ? { waitUntil: step.waitUntil } : undefined,
          );
          summary = `Navigated to ${step.url}`;
          break;
        }
        case "dismissObstacles": {
          const res = await dismissObstacles(bridge, {
            maxDismiss: step.maxDismiss,
          });
          summary = `Dismissed ${res.dismissed.length} obstacle(s)`;
          break;
        }
        case "act": {
          const res = await actWithIntent(bridge, {
            kind: step.kind,
            target: step.target,
            intent: step.intent,
            value: step.value,
            key: step.key,
            action: step.action,
            verify: step.verify,
            autoDismiss: autoHeal,
            heal: autoHeal,
          });
          if (!res.ok) {
            throw new Error(res.error || `Action "${step.kind}" failed`);
          }
          summary = `${step.kind} -> ${res.resolvedTarget || step.target || step.intent}`;
          break;
        }
        case "smartFill": {
          const res = await smartFill(bridge, {
            data: step.data,
            submit: step.submit,
            verify: step.verify,
            autoDismiss: autoHeal,
          });
          if (!res.ok) {
            const detail =
              res.validationErrors[0] ||
              (res.unmatchedKeys.length
                ? `Unmatched fields: ${res.unmatchedKeys.join(", ")}`
                : "smartFill failed");
            throw new Error(detail);
          }
          summary = `Filled ${res.filled.filter((f) => f.ok).length} field(s)`;
          break;
        }
        case "wait": {
          const timeoutMs = step.timeout ?? 5000;
          if (step.for === "settle") {
            if (bridge.waitForSettle) {
              await bridge.waitForSettle({ timeoutMs });
            }
          } else if (step.for === "url") {
            if (!bridge.waitForURL) {
              throw new Error("Bridge does not support waitForURL");
            }
            await bridge.waitForURL(String(step.value ?? ""), { timeoutMs });
          } else if (step.for === "selector") {
            if (!bridge.waitForSelector) {
              throw new Error("Bridge does not support waitForSelector");
            }
            await bridge.waitForSelector(String(step.value ?? ""), {
              timeoutMs,
            });
          } else if (step.for === "network") {
            if (!bridge.waitForNetworkResponse) {
              throw new Error("Bridge does not support waitForNetworkResponse");
            }
            await bridge.waitForNetworkResponse(String(step.value ?? ""), {
              timeoutMs,
            });
          } else if (step.for === "timeout") {
            const ms = Math.min(
              Number(step.value ?? step.timeout ?? 50),
              30000,
            );
            await new Promise((r) => setTimeout(r, Math.max(0, ms)));
          }
          summary = `Waited for ${step.for}`;
          break;
        }
        case "extract": {
          if (!options.extractFn) {
            throw new Error(
              "extract step requires options.extractFn to be provided",
            );
          }
          const extracted = await options.extractFn(bridge, {
            mode: step.mode,
            fields: step.fields,
            maxItems: step.maxItems,
            paginate: step.paginate,
          });
          const key = step.saveAs || "result";
          outputs[key] = extracted;
          if (!extracted.ok) {
            throw new Error(
              extracted.fallbackReason ||
                `Extraction (${step.mode || "auto"}) produced no output`,
            );
          }
          summary = `Extracted ${extracted.totalItems} item(s) into outputs.${key}`;
          break;
        }
        case "assert": {
          const v = await verifyPostConditions(bridge, step.verify, {
            url: initialUrl,
          });
          if (!v.passed) {
            const failedCheck = v.checks.find((c) => !c.passed);
            throw new Error(
              `Assertion failed (${failedCheck?.kind}: expected ${JSON.stringify(failedCheck?.expected)}, got ${JSON.stringify(failedCheck?.actual)})`,
            );
          }
          summary = `Verified ${v.checks.length} condition(s)`;
          break;
        }
      }

      stepsRun += 1;
      receipts.push({
        index: i,
        op: step.op,
        ok: true,
        durationMs: Date.now() - stepStart,
        summary,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stepsRun += 1;
      receipts.push({
        index: i,
        op: step.op,
        ok: false,
        durationMs: Date.now() - stepStart,
        error: msg,
      });
      if (stopOnError) {
        return {
          ok: false,
          playbookId: playbook.id,
          stepsRun,
          totalSteps: resolvedSteps.length,
          durationMs: Date.now() - startedAt,
          receipts,
          outputs,
          failedStep: i,
          error: msg,
          recoveryHint: buildRecoveryHint(step, msg),
        };
      }
    }
  }

  const allOk = receipts.every((r) => r.ok);
  const firstFail = receipts.find((r) => !r.ok);
  return {
    ok: allOk,
    playbookId: playbook.id,
    stepsRun,
    totalSteps: resolvedSteps.length,
    durationMs: Date.now() - startedAt,
    receipts,
    outputs,
    ...(firstFail
      ? {
          failedStep: firstFail.index,
          error: firstFail.error,
          recoveryHint: buildRecoveryHint(
            resolvedSteps[firstFail.index],
            firstFail.error || "Step failed",
          ),
        }
      : {}),
  };
}
