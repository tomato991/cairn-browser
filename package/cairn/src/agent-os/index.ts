import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { PlaybookStore } from "./playbooks.js";
import { SpaceActionHistory } from "./diagnose.js";
import type { AgentPageBridge } from "./types.js";

export * from "./types.js";
export * from "./api-discover.js";
export * from "./sense.js";
export * from "./extract.js";
export * from "./intent-act.js";
export * from "./playbooks.js";
export * from "./diagnose.js";
export * from "./parallel.js";
export * from "../engine/index.js";

const playbookStoresByDir = new Map<string, PlaybookStore>();
const defaultActionHistory = new SpaceActionHistory();

/**
 * Resolve the playbook directory under Cairn's Linux state root, respecting
 * EGO_LINUX_STATE_DIR and XDG_CACHE_HOME (fallback ~/.cache/ego-lite/linux/playbooks).
 */
export function resolvePlaybookDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const stateRoot = resolve(
    env.EGO_LINUX_STATE_DIR ??
      join(
        env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
        "ego-lite",
        "linux",
      ),
  );
  return join(stateRoot, "playbooks");
}

/** Shared PlaybookStore persisted under the active Linux state directory. */
export function getDefaultPlaybookStore(
  env: NodeJS.ProcessEnv = process.env,
): PlaybookStore {
  const dir = resolvePlaybookDir(env);
  let store = playbookStoresByDir.get(dir);
  if (!store) {
    store = new PlaybookStore(dir);
    playbookStoresByDir.set(dir, store);
  }
  return store;
}

/** Shared SpaceActionHistory singleton for stuck-loop detection across tools. */
export function getActionHistory(): SpaceActionHistory {
  return defaultActionHistory;
}

export interface BridgeablePage {
  url(): Promise<string>;
  title(): Promise<string>;
  evaluate<T = unknown>(
    expression: string | ((argument: any) => T | Promise<T>),
    argument?: unknown,
  ): Promise<T>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  snapshot(options?: Record<string, unknown>): Promise<unknown>;
  click(target: string, options?: Record<string, unknown>): Promise<unknown>;
  dblclick?(
    target: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  hover?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  fill(
    target: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  selectOption?(
    target: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  press?(
    target: string,
    key: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  focus?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  type?(
    target: string,
    text: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  scroll?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  settle?(options?: Record<string, unknown>): Promise<unknown>;
  waitForSettle?(options?: Record<string, unknown>): Promise<unknown>;
  waitForURL?(
    pattern: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  waitForSelector?(
    selector: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  waitForNetworkResponse?(
    pattern: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  network?(options?: Record<string, unknown>): Promise<{
    entries?: Array<{
      id: string;
      method: string;
      url: string;
      status?: number;
      mime?: string;
      type?: string;
      size?: number;
      finished?: boolean;
      error?: string;
      failed?: { errorText?: string };
    }>;
  }>;
  responseBody?(
    id: string,
    options?: { maxBytes?: number },
  ): Promise<{
    id: string;
    mime?: string;
    status?: number;
    body?: string;
    text?: string;
    json?: unknown;
    bytes?: number;
    truncated?: boolean;
  }>;
  mouse?: {
    wheel(
      deltaX: number,
      deltaY: number,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
}

function pickAllowed(
  options: Record<string, unknown> | undefined,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (!options || typeof options !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeTimeoutOptions(
  options: Record<string, unknown> | undefined,
  extraKeys: readonly string[] = [],
): Record<string, unknown> | undefined {
  if (!options || typeof options !== "object") return undefined;
  const out = pickAllowed(options, extraKeys) ?? {};
  const timeout = options.timeout ?? options.timeoutMs;
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) {
    out.timeout = timeout;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveScrollDelta(options?: Record<string, unknown>): number {
  if (!options || typeof options !== "object") return 500;
  let delta: number;
  if (options.deltaY !== undefined && Number.isFinite(Number(options.deltaY))) {
    delta = Number(options.deltaY);
  } else if (
    options.amount !== undefined &&
    Number.isFinite(Number(options.amount))
  ) {
    delta = Number(options.amount);
  } else if (options.direction === "up") {
    delta = -500;
  } else if (options.direction === "down") {
    delta = 500;
  } else if (
    options.direction !== undefined &&
    Number.isFinite(Number(options.direction))
  ) {
    delta = Number(options.direction);
  } else {
    delta = 500;
  }
  if (options.direction === "up" && delta > 0) {
    delta = -delta;
  }
  return delta;
}

/**
 * Adapt a Cairn `Page` (or compatible test stub) to `AgentPageBridge`,
 * normalizing `evaluate(expr, arg)`, `waitForSettle`, `scroll`, `snapshot`,
 * `network`, `responseBody`, and timeout option keys.
 */
export function createPageBridge(page: BridgeablePage): AgentPageBridge {
  return {
    url: () => page.url(),
    title: () => page.title(),

    async evaluate<T = unknown>(
      expression: string | ((argument: any) => T | Promise<T>),
      arg?: unknown,
    ): Promise<T> {
      // Page.evaluate throws if a string expression receives a 2nd argument,
      // even when arg is undefined. Only forward arg when defined.
      if (arg === undefined) {
        return page.evaluate<T>(expression);
      }
      if (typeof expression === "function") {
        return page.evaluate<T>(expression, arg);
      }
      const serialized = JSON.stringify(arg);
      return page.evaluate<T>(
        `(() => { const __v = (${expression}); return typeof __v === "function" ? __v(JSON.parse(${JSON.stringify(serialized)})) : __v; })()`,
      );
    },

    goto(url: string, options?: Record<string, unknown>) {
      const clean = normalizeTimeoutOptions(options, [
        "referer",
        "waitUntil",
        "settle",
      ]);
      return clean ? page.goto(url, clean) : page.goto(url);
    },

    snapshot(options?: Record<string, unknown>) {
      if (!options || typeof options !== "object") {
        return page.snapshot();
      }
      const clean =
        pickAllowed(options, [
          "scope",
          "root",
          "includeActionMarks",
          "includeStableLocator",
          "mode",
          "maxTokens",
          "budgetKb",
          "diff",
          "settle",
        ]) ?? {};
      if (clean.mode === "compact") {
        clean.mode = "text";
        if (clean.maxTokens === undefined && clean.budgetKb === undefined) {
          clean.maxTokens = 1200;
        }
      }
      return Object.keys(clean).length > 0
        ? page.snapshot(clean)
        : page.snapshot();
    },

    click(target: string, options?: Record<string, unknown>) {
      const clean = pickAllowed(options, [
        "action",
        "button",
        "clickCount",
        "delay",
        "position",
        "force",
        "timeout",
        "label",
        "settle",
        "heal",
        "diff",
      ]);
      return clean ? page.click(target, clean) : page.click(target);
    },

    ...(typeof page.dblclick === "function"
      ? {
          dblclick(target: string, options?: Record<string, unknown>) {
            const clean = pickAllowed(options, [
              "button",
              "delay",
              "position",
              "force",
              "timeout",
              "label",
              "settle",
              "heal",
              "diff",
            ]);
            return clean
              ? page.dblclick!(target, clean)
              : page.dblclick!(target);
          },
        }
      : {}),

    ...(typeof page.hover === "function"
      ? {
          hover(target: string, options?: Record<string, unknown>) {
            const clean = pickAllowed(options, [
              "position",
              "force",
              "timeout",
              "label",
              "diff",
            ]);
            return clean ? page.hover!(target, clean) : page.hover!(target);
          },
        }
      : {}),

    fill(target: string, value: string, options?: Record<string, unknown>) {
      const clean = pickAllowed(options, [
        "clearFirst",
        "timeout",
        "settle",
        "heal",
        "diff",
      ]);
      return clean ? page.fill(target, value, clean) : page.fill(target, value);
    },

    ...(typeof page.selectOption === "function"
      ? {
          selectOption(
            target: string,
            value: string,
            options?: Record<string, unknown>,
          ) {
            const clean = pickAllowed(options, [
              "timeout",
              "settle",
              "heal",
              "diff",
            ]);
            return clean
              ? page.selectOption!(target, value, clean)
              : page.selectOption!(target, value);
          },
        }
      : {}),

    ...(typeof page.press === "function"
      ? {
          press(
            target: string,
            key: string,
            options?: Record<string, unknown>,
          ) {
            const clean = pickAllowed(options, [
              "delay",
              "timeout",
              "settle",
              "heal",
              "diff",
            ]);
            return clean
              ? page.press!(target, key, clean)
              : page.press!(target, key);
          },
        }
      : {}),

    ...(typeof page.focus === "function"
      ? {
          focus(target: string, options?: Record<string, unknown>) {
            const clean = pickAllowed(options, ["timeout"]);
            return clean ? page.focus!(target, clean) : page.focus!(target);
          },
        }
      : {}),

    ...(typeof page.type === "function"
      ? {
          type(
            target: string,
            text: string,
            options?: Record<string, unknown>,
          ) {
            const clean = pickAllowed(options, [
              "delay",
              "timeout",
              "settle",
              "heal",
              "diff",
            ]);
            return clean
              ? page.type!(target, text, clean)
              : page.type!(target, text);
          },
        }
      : {}),

    async scroll(target: string, options?: Record<string, unknown>) {
      if (typeof page.scroll === "function") {
        return page.scroll(target, options);
      }
      const delta = resolveScrollDelta(options);
      if (
        target &&
        target !== "window" &&
        typeof page.hover === "function" &&
        page.mouse
      ) {
        try {
          await page.hover(target);
          return await page.mouse.wheel(0, delta);
        } catch {
          // Fall back to window scroll when hover target is non-element or offscreen.
        }
      }
      return page.evaluate(`window.scrollBy(0, ${delta})`);
    },

    async waitForSettle(options?: Record<string, unknown>) {
      if (typeof page.waitForSettle === "function") {
        return page.waitForSettle(options);
      }
      if (typeof page.settle !== "function") {
        return undefined;
      }
      const clean: Record<string, number> = {};
      const quietMs = Number(options?.quietMs);
      if (Number.isInteger(quietMs) && quietMs > 0) clean.quietMs = quietMs;
      const maxMs = Number(options?.maxMs ?? options?.timeoutMs);
      if (Number.isInteger(maxMs) && maxMs > 0) clean.maxMs = maxMs;
      return Object.keys(clean).length > 0 ? page.settle(clean) : page.settle();
    },

    ...(typeof page.waitForURL === "function"
      ? {
          waitForURL(pattern: string, options?: Record<string, unknown>) {
            const clean = normalizeTimeoutOptions(options);
            return clean
              ? page.waitForURL!(pattern, clean)
              : page.waitForURL!(pattern);
          },
        }
      : {}),

    ...(typeof page.waitForSelector === "function"
      ? {
          waitForSelector(selector: string, options?: Record<string, unknown>) {
            const clean = normalizeTimeoutOptions(options, ["state"]);
            return clean
              ? page.waitForSelector!(selector, clean)
              : page.waitForSelector!(selector);
          },
        }
      : {}),

    ...(typeof page.waitForNetworkResponse === "function"
      ? {
          waitForNetworkResponse(
            pattern: string,
            options?: Record<string, unknown>,
          ) {
            const clean = normalizeTimeoutOptions(options, [
              "since",
              "method",
              "extract",
              "maxBytes",
            ]);
            return clean
              ? page.waitForNetworkResponse!(pattern, clean)
              : page.waitForNetworkResponse!(pattern);
          },
        }
      : {}),

    ...(typeof page.network === "function"
      ? {
          async network(options?: Record<string, unknown>) {
            const filter: Record<string, unknown> =
              options?.filter &&
              typeof options.filter === "object" &&
              !Array.isArray(options.filter)
                ? { ...(options.filter as Record<string, unknown>) }
                : {};
            if (typeof options?.includeNoise === "boolean") {
              filter.includeNoise = options.includeNoise;
            }
            const queryOpts: Record<string, unknown> = {
              detail:
                options?.detail !== undefined ? Boolean(options.detail) : true,
              includeQuery:
                options?.includeQuery !== undefined
                  ? Boolean(options.includeQuery)
                  : true,
              maxEntries:
                typeof options?.maxEntries === "number" &&
                Number.isInteger(options.maxEntries) &&
                options.maxEntries > 0
                  ? options.maxEntries
                  : 100,
              ...(options?.since !== undefined ? { since: options.since } : {}),
              ...(Object.keys(filter).length > 0 ? { filter } : {}),
            };
            const res = await page.network!(queryOpts);
            const entries = (res?.entries ?? []).map((entry) => ({
              id: entry.id,
              method: entry.method,
              url: entry.url,
              status: entry.status,
              mime: entry.mime,
              type: entry.type,
              size: entry.size,
              finished:
                entry.finished ??
                (Number(entry.status) > 0 || Boolean(entry.failed)),
              ...(entry.failed?.errorText || entry.error
                ? { error: entry.failed?.errorText ?? entry.error }
                : {}),
            }));
            return { entries };
          },
        }
      : {}),

    ...(typeof page.responseBody === "function"
      ? {
          async responseBody(id: string, options?: { maxBytes?: number }) {
            const cleanOpts =
              options?.maxBytes !== undefined &&
              Number.isFinite(Number(options.maxBytes))
                ? {
                    maxBytes: Math.min(
                      1024 * 1024,
                      Math.max(1, Math.floor(Number(options.maxBytes))),
                    ),
                  }
                : undefined;
            const res = await page.responseBody!(id, cleanOpts);
            return {
              id: res.id,
              mime: res.mime,
              status: res.status,
              body: res.body ?? res.text,
              text: res.text ?? res.body,
              json: res.json,
              bytes: res.bytes,
              truncated: res.truncated,
            };
          },
        }
      : {}),
  };
}
