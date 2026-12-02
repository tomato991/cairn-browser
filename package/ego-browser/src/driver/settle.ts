// Settle detection: network, navigation and DOM quiet, with a hard cap.

export type SettleOption = boolean | { quietMs?: number; maxMs?: number };
export type SettleSettings = { quietMs: number; maxMs: number };
export type SettleResult = {
  settled: boolean;
  reason:
    | "no-activity"
    | "quiet"
    | "navigation"
    | "dialog"
    | "timeout-network"
    | "timeout-dom";
  waitedMs: number;
  inflight: string[];
  mutations: number;
  domUnavailable?: boolean;
  domNoise?: boolean;
};

const analyticsPattern =
  /(?:^|[/.])(?:collect|beacon|track|analytics|sentry|hotjar|doubleclick)(?:[/.?]|$)/i;
const ignoredTypes = new Set(["WebSocket", "EventSource", "Ping", "Media"]);
const longPollMs = 1500;

export function resolveSettleSettings(
  option: SettleOption | undefined,
  env: NodeJS.ProcessEnv = process.env,
): SettleSettings | null {
  if (env.EGO_BROWSER_SETTLE === "0") return null;
  const enabled =
    option === true ||
    (typeof option === "object" && option !== null) ||
    env.EGO_BROWSER_SETTLE === "1";
  if (!enabled) return null;
  const object = typeof option === "object" && option ? option : {};
  const quietMs = clamp(
    object.quietMs ?? (Number(env.EGO_BROWSER_SETTLE_QUIET_MS) || 200),
    150,
    300,
  );
  const maxMs = Math.max(
    1,
    object.maxMs ?? (Number(env.EGO_BROWSER_SETTLE_MAX_MS) || 5000),
  );
  return { quietMs, maxMs };
}

function clamp(value: number, min: number, max: number) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

export type SettleRequest = {
  requestId: string;
  url?: string;
  type?: string;
  startedAt: number;
};

/** A request that does not keep the page busy for settle purposes. */
export function settleRelevantRequest(
  request: SettleRequest,
  now: number,
): boolean {
  if (request.type && ignoredTypes.has(request.type)) return false;
  const url = request.url ?? "";
  if (/^(?:data|blob):/i.test(url)) return false;
  if (analyticsPattern.test(url)) return false;
  if (request.startedAt && now - request.startedAt > longPollMs) return false;
  return true;
}

export type SettleObservation = {
  now: number;
  startedAt: number;
  inflight: number;
  networkActiveSinceStart: boolean;
  navigationChanged: boolean;
  domMutations: number;
  domQuietMs: number;
  domNoise: boolean;
  domUnavailable: boolean;
  dialog: boolean;
};

/** Pure decision: null keeps waiting. */
export function decideSettle(
  observation: SettleObservation,
  settings: SettleSettings,
): { settled: boolean; reason: SettleResult["reason"] } | null {
  if (observation.dialog) return { settled: true, reason: "dialog" };
  const elapsed = observation.now - observation.startedAt;
  if (
    elapsed >= 100 &&
    !observation.networkActiveSinceStart &&
    observation.inflight === 0 &&
    observation.domMutations === 0 &&
    !observation.navigationChanged
  )
    return { settled: true, reason: "no-activity" };
  const domQuiet =
    observation.domUnavailable ||
    observation.domNoise ||
    observation.domQuietMs >= settings.quietMs;
  if (elapsed >= 100 && observation.inflight === 0 && domQuiet) {
    if (observation.navigationChanged)
      return { settled: true, reason: "navigation" };
    return { settled: true, reason: "quiet" };
  }
  if (elapsed >= settings.maxMs)
    return {
      settled: false,
      reason:
        observation.inflight > 0 || observation.networkActiveSinceStart
          ? "timeout-network"
          : "timeout-dom",
    };
  return null;
}

const armScript = `(() => {
  const key = "__egoSettleState";
  let state = window[key];
  if (!state) {
    state = { mutations: 0, last: performance.now(), unavailable: false };
    try {
      const observer = new MutationObserver((records) => {
        state.mutations += records.length;
        state.last = performance.now();
      });
      observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [
          "aria-hidden", "aria-expanded", "aria-selected", "aria-checked",
          "aria-disabled", "hidden", "disabled", "value", "checked",
          "class", "style"
        ]
      });
      state.observer = observer;
      window[key] = state;
    } catch (error) {
      state.unavailable = true;
      window[key] = state;
    }
  }
  return { mutations: state.mutations, last: state.last, now: performance.now(), unavailable: !!state.unavailable };
})()`;

export type SettleServices = {
  cdp(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<any>;
  pageNetworkSessions(sessionId: string): Promise<string[]>;
  pendingDialog(sessionId: string): unknown;
};

async function readDom(services: SettleServices, sessionId: string) {
  try {
    const result = await services.cdp(
      "Runtime.evaluate",
      { expression: armScript, returnByValue: true, awaitPromise: false },
      sessionId,
    );
    const value = result?.result?.value;
    if (!value || typeof value !== "object")
      return { mutations: 0, last: 0, now: 0, unavailable: true };
    return {
      mutations: Number(value.mutations) || 0,
      last: Number(value.last) || 0,
      now: Number(value.now) || 0,
      unavailable: value.unavailable === true,
    };
  } catch {
    return { mutations: 0, last: 0, now: 0, unavailable: true };
  }
}

/**
 * Wait for the page to settle. Polls every 50 ms; the caller owns the Page
 * gate. Network filtering excludes long polls, analytics, sockets, media and
 * data/blob URLs.
 */
export async function settlePage(
  services: SettleServices,
  sessionId: string,
  settings: SettleSettings,
  activity: (sessionIds: string[]) => {
    tracking: boolean;
    inflight: SettleRequest[];
    lastActivityAt: number;
    navigationEpoch: number;
    pendingDialog: boolean;
  },
  now: () => number = Date.now,
): Promise<SettleResult> {
  const startedAt = now();
  const armed = await readDom(services, sessionId);
  const armedEpoch = activity(
    await services.pageNetworkSessions(sessionId),
  ).navigationEpoch;
  const mutationHistory: Array<{ at: number; mutations: number }> = [];
  let lastInflight: string[] = [];
  let mutations = 0;
  let domUnavailable = armed.unavailable;
  let domNoise = false;
  for (;;) {
    await sleep(50);
    const current = now();
    const sessions = await services.pageNetworkSessions(sessionId);
    const snapshot = activity(sessions);
    const relevant = snapshot.inflight.filter((request) =>
      settleRelevantRequest(request, current),
    );
    lastInflight = relevant.map((request) => request.url ?? request.requestId);
    const dom = await readDom(services, sessionId);
    domUnavailable = domUnavailable || dom.unavailable;
    mutations = Math.max(0, dom.mutations - armed.mutations);
    mutationHistory.push({ at: current, mutations: dom.mutations });
    while (mutationHistory.length > 1 && current - mutationHistory[0].at > 1000)
      mutationHistory.shift();
    const windowMutations =
      mutationHistory.length > 1
        ? mutationHistory.at(-1)!.mutations - mutationHistory[0].mutations
        : 0;
    if (windowMutations >= 5) domNoise = true;
    const decision = decideSettle(
      {
        now: current,
        startedAt,
        inflight: relevant.length,
        networkActiveSinceStart:
          snapshot.lastActivityAt > startedAt && relevant.length > 0,
        navigationChanged: snapshot.navigationEpoch !== armedEpoch,
        domMutations: mutations,
        domQuietMs: dom.unavailable ? 0 : Math.max(0, dom.now - dom.last),
        domNoise,
        domUnavailable,
        dialog:
          snapshot.pendingDialog || Boolean(services.pendingDialog(sessionId)),
      },
      settings,
    );
    if (decision)
      return {
        ...decision,
        waitedMs: current - startedAt,
        inflight: lastInflight,
        mutations,
        ...(domUnavailable ? { domUnavailable: true } : {}),
        ...(domNoise ? { domNoise: true } : {}),
      };
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
