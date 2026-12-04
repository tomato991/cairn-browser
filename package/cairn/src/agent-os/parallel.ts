import type {
  AgentPageBridge,
  ExtractOptions,
  ExtractResult,
  PageSenseOptions,
  PageSenseResult,
  ParallelItemResult,
  ParallelOptions,
  ParallelResult,
} from "./types.js";

const MIN_URLS = 1;
const MAX_URLS = 20;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 6;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_TOKENS = 6000;

export function validateParallelUrls(urls: unknown): string[] {
  if (!Array.isArray(urls)) {
    throw new Error("parallel urls must be an array of 1..20 http/https URLs");
  }
  if (urls.length < MIN_URLS || urls.length > MAX_URLS) {
    throw new Error(
      `parallel urls count (${urls.length}) must be between ${MIN_URLS} and ${MAX_URLS}`,
    );
  }
  return urls.map((raw, idx) => {
    const str = String(raw ?? "").trim();
    if (!str) {
      throw new Error(`Invalid empty URL at index ${idx}`);
    }
    let parsed: URL;
    try {
      parsed = new URL(str);
    } catch {
      throw new Error(`Invalid URL at index ${idx}: "${str}"`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Rejected disallowed URL scheme "${parsed.protocol}" at index ${idx}; only http: and https: are permitted`,
      );
    }
    return parsed.toString();
  });
}

function estimateTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return Math.ceil(str.length / 4);
}

function truncateDataToBudget(data: unknown, budgetTokens: number): unknown {
  const charLimit = Math.max(80, budgetTokens * 4);
  if (typeof data === "string") {
    if (data.length <= charLimit) return data;
    return `${data.slice(0, Math.max(20, charLimit - 16))}...[truncated]`;
  }
  if (!data || typeof data !== "object") return data;

  const clone = structuredClone(data) as Record<string, unknown>;

  if (Array.isArray(clone.items)) {
    while (clone.items.length > 0 && estimateTokens(clone) > budgetTokens) {
      clone.items.pop();
    }
    clone.truncated = true;
  }

  if (
    clone.article &&
    typeof clone.article === "object" &&
    typeof (clone.article as Record<string, unknown>).markdown === "string" &&
    estimateTokens(clone) > budgetTokens
  ) {
    const art = clone.article as Record<string, unknown>;
    const current = String(art.markdown);
    const keepChars = Math.max(40, Math.floor(charLimit * 0.55));
    art.markdown =
      current.length > keepChars
        ? `${current.slice(0, keepChars)}...[truncated]`
        : current;
    clone.truncated = true;
  }

  if (
    typeof clone.digest === "string" &&
    estimateTokens(clone) > budgetTokens
  ) {
    const keepChars = Math.max(40, Math.floor(charLimit * 0.6));
    clone.digest =
      clone.digest.length > keepChars
        ? `${clone.digest.slice(0, keepChars)}...[truncated]`
        : clone.digest;
    clone.truncated = true;
  }

  if (
    Array.isArray(clone.affordances) &&
    estimateTokens(clone) > budgetTokens
  ) {
    while (
      clone.affordances.length > 1 &&
      estimateTokens(clone) > budgetTokens
    ) {
      clone.affordances.pop();
    }
    clone.truncated = true;
  }

  if (Array.isArray(clone.forms) && estimateTokens(clone) > budgetTokens) {
    while (clone.forms.length > 0 && estimateTokens(clone) > budgetTokens) {
      clone.forms.pop();
    }
    clone.truncated = true;
  }

  if (estimateTokens(clone) > budgetTokens) {
    const preview = JSON.stringify(data).slice(0, Math.max(32, charLimit - 64));
    return {
      truncated: true,
      preview,
    };
  }

  return clone;
}

function applyTokenBudget(
  items: ParallelItemResult[],
  maxTokens: number,
): {
  items: ParallelItemResult[];
  truncated: boolean;
  estimatedTokens: number;
} {
  const itemCosts = items.map((item) => estimateTokens(item.data));
  const initialTotal = itemCosts.reduce((sum, n) => sum + n, 0);
  if (initialTotal <= maxTokens) {
    return { items, truncated: false, estimatedTokens: initialTotal };
  }

  // Water-filling fair budget allocation across items with non-empty data
  const activeIndices = items
    .map((item, idx) => ({ idx, cost: itemCosts[idx] }))
    .filter((x) => x.cost > 0)
    .sort((a, b) => a.cost - b.cost);

  const budgets = new Map<number, number>();
  let remainingBudget = maxTokens;
  let remainingCount = activeIndices.length;

  for (const entry of activeIndices) {
    const fairShare = Math.max(
      40,
      Math.floor(remainingBudget / remainingCount),
    );
    const allocated = Math.min(entry.cost, fairShare);
    budgets.set(entry.idx, allocated);
    remainingBudget = Math.max(0, remainingBudget - allocated);
    remainingCount -= 1;
  }

  const boundedItems = items.map((item, idx) => {
    const budget = budgets.get(idx);
    if (budget === undefined || itemCosts[idx] <= budget) {
      return item;
    }
    return {
      ...item,
      data: truncateDataToBudget(item.data, budget),
    };
  });

  const finalTotal = boundedItems.reduce(
    (sum, item) => sum + estimateTokens(item.data),
    0,
  );
  return {
    items: boundedItems,
    truncated: true,
    estimatedTokens: finalTotal,
  };
}

async function readPageText(bridge: AgentPageBridge): Promise<string> {
  try {
    const text = await bridge.evaluate<string>(
      "document.body ? (document.body.innerText || document.body.textContent || '') : ''",
    );
    return String(text ?? "");
  } catch {
    const snap = await bridge.snapshot({ mode: "compact" });
    return typeof snap === "string" ? snap : JSON.stringify(snap ?? "");
  }
}

export async function runParallelPages(
  options: ParallelOptions,
  deps: {
    openPage: (url: string) => Promise<{
      bridge: AgentPageBridge;
      close: () => Promise<void>;
    }>;
    runExtract: (
      bridge: AgentPageBridge,
      opts?: ExtractOptions,
    ) => Promise<ExtractResult>;
    runSense: (
      bridge: AgentPageBridge,
      opts?: PageSenseOptions,
    ) => Promise<PageSenseResult>;
  },
): Promise<ParallelResult> {
  const validUrls = validateParallelUrls(options.urls);
  const mode = options.mode ?? "extract";
  const maxConcurrency = Math.max(
    MIN_CONCURRENCY,
    Math.min(
      MAX_CONCURRENCY,
      Math.floor(options.maxConcurrency ?? DEFAULT_CONCURRENCY),
    ),
  );
  const timeoutMs = Math.max(
    50,
    Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  const maxTokens = Math.max(
    100,
    Math.floor(options.maxTokens ?? DEFAULT_MAX_TOKENS),
  );

  const startedAt = Date.now();
  const results: ParallelItemResult[] = new Array(validUrls.length);
  let nextIndex = 0;

  async function processOne(index: number): Promise<void> {
    const url = validUrls[index];
    const itemStart = Date.now();
    let handle: { bridge: AgentPageBridge; close: () => Promise<void> } | null =
      null;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const closeSafe = async (
      target: { close: () => Promise<void> } | null,
    ): Promise<void> => {
      if (!target) return;
      try {
        await target.close();
      } catch {
        // never fail cleanup
      }
    };

    try {
      const work = async (): Promise<ParallelItemResult> => {
        const openedPromise = deps.openPage(url);
        // If timeout fires while openPage is still pending, ensure eventual close.
        openedPromise
          .then(async (p) => {
            if (timedOut) {
              await closeSafe(p);
            }
          })
          .catch(() => {});

        const opened = await openedPromise;
        if (timedOut) {
          await closeSafe(opened);
          throw new Error(`Timed out after ${timeoutMs}ms`);
        }
        handle = opened;

        const currentUrl = await opened.bridge.url().catch(() => "");
        if (!currentUrl || currentUrl === "about:blank") {
          await opened.bridge.goto(url);
        }

        const title = await opened.bridge.title().catch(() => undefined);
        let data: unknown;
        if (mode === "sense") {
          data = await deps.runSense(opened.bridge, options.sense);
        } else if (mode === "text") {
          data = await readPageText(opened.bridge);
        } else {
          data = await deps.runExtract(opened.bridge, options.extract);
        }

        return {
          url,
          ok: true,
          ...(title ? { title } : {}),
          durationMs: Date.now() - itemStart,
          data,
        };
      };

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Page processing timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      results[index] = await Promise.race([work(), timeoutPromise]);
    } catch (err) {
      results[index] = {
        url,
        ok: false,
        durationMs: Date.now() - itemStart,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) clearTimeout(timer);
      await closeSafe(handle);
      handle = null;
    }
  }

  const workerCount = Math.min(maxConcurrency, validUrls.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (true) {
          const idx = nextIndex;
          nextIndex += 1;
          if (idx >= validUrls.length) break;
          await processOne(idx);
        }
      })(),
    );
  }

  await Promise.all(workers);

  const budgeted = applyTokenBudget(results, maxTokens);
  const succeeded = budgeted.items.filter((i) => i.ok).length;
  const failed = budgeted.items.length - succeeded;

  return {
    ok: succeeded > 0,
    totalUrls: validUrls.length,
    succeeded,
    failed,
    wallClockMs: Date.now() - startedAt,
    items: budgeted.items,
    truncated: budgeted.truncated,
    estimatedTokens: budgeted.estimatedTokens,
  };
}
