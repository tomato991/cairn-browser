import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  EscalationEvent,
} from "./spi.js";
import type {
  DirtyInputDraft,
  EngineSnapshotResult,
  EscalationReason,
  PortableSessionBundle,
} from "./types.js";

const REDACTED = "[REDACTED]";

export interface EscalatePageOptions {
  detail?: string;
  expectedProxyBindingId?: string;
  verifySnapshot?: boolean;
  onWarning?: (warning: string, bundleSummary: SanitizedSessionBundle) => void;
}

export interface ProxyBindingContinuity {
  checked: boolean;
  matched: boolean;
  expected?: string;
  actual?: string;
  warning?: string;
}

export interface EscalatePageResult {
  page: CairnEnginePage;
  event: EscalationEvent;
  snapshot?: EngineSnapshotResult;
  proxyBindingContinuity: ProxyBindingContinuity;
  sanitizedBundle: SanitizedSessionBundle;
}

export interface SanitizedSessionBundle {
  schemaVersion: PortableSessionBundle["schemaVersion"];
  sourceEngine: PortableSessionBundle["sourceEngine"];
  timestampMs: number;
  currentUrl: string;
  referrer?: string;
  proxyBindingId?: string;
  historyStack: Array<{ url: string; title: string }>;
  viewport: PortableSessionBundle["viewport"];
  cookies: Array<{
    name: string;
    value: typeof REDACTED;
    domain: string;
    path: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: string;
    expires?: number;
    valueBytes: number;
  }>;
  storage: {
    version: 1;
    origins: Array<{
      origin: string;
      localStorage: Array<{
        name: string;
        value: typeof REDACTED;
        valueBytes: number;
      }>;
      sessionStorage?: Array<{
        name: string;
        value: typeof REDACTED;
        valueBytes: number;
      }>;
    }>;
  };
  ephemeralDomDraft: {
    focusedSelector?: string;
    scrollPosition: { x: number; y: number };
    dirtyInputs: DirtyInputDraft[];
  };
  taintManifestCount: number;
}

/**
 * Redact all secret values (`cookies[].value`, `storage` item values, and
 * `dirtyInputs[?isSensitive].value`) from a `PortableSessionBundle` so secrets
 * can never reach logs, telemetry, or error messages. Does not mutate input.
 */
export function sanitizeBundleForLog(
  bundle: PortableSessionBundle,
): SanitizedSessionBundle {
  const cookies = (bundle.cookies ?? []).map((cookie) => ({
    name: cookie.name,
    value: REDACTED as typeof REDACTED,
    domain: cookie.domain,
    path: cookie.path,
    ...(cookie.secure ? { secure: true } : {}),
    ...(cookie.httpOnly ? { httpOnly: true } : {}),
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
    valueBytes: Buffer.byteLength(String(cookie.value ?? ""), "utf8"),
  }));

  const origins = (bundle.storage?.origins ?? []).map((originEntry) => ({
    origin: originEntry.origin,
    localStorage: (originEntry.localStorage ?? []).map((item) => ({
      name: item.name,
      value: REDACTED as typeof REDACTED,
      valueBytes: Buffer.byteLength(String(item.value ?? ""), "utf8"),
    })),
    ...(originEntry.sessionStorage
      ? {
          sessionStorage: originEntry.sessionStorage.map((item) => ({
            name: item.name,
            value: REDACTED as typeof REDACTED,
            valueBytes: Buffer.byteLength(String(item.value ?? ""), "utf8"),
          })),
        }
      : {}),
  }));

  const dirtyInputs: DirtyInputDraft[] = (
    bundle.ephemeralDomDraft?.dirtyInputs ?? []
  ).map((input) => ({
    stableAnchor: { ...input.stableAnchor },
    inputType: input.inputType,
    value: input.isSensitive ? REDACTED : input.value,
    ...(input.isSensitive ? { isSensitive: true } : {}),
  }));

  return {
    schemaVersion: bundle.schemaVersion,
    sourceEngine: bundle.sourceEngine,
    timestampMs: bundle.timestampMs,
    currentUrl: bundle.currentUrl,
    ...(bundle.referrer ? { referrer: bundle.referrer } : {}),
    ...(bundle.proxyBindingId ? { proxyBindingId: bundle.proxyBindingId } : {}),
    historyStack: (bundle.historyStack ?? []).map((entry) => ({
      url: entry.url,
      title: entry.title,
    })),
    viewport: { ...bundle.viewport },
    cookies,
    storage: {
      version: 1,
      origins,
    },
    ephemeralDomDraft: {
      ...(bundle.ephemeralDomDraft?.focusedSelector
        ? { focusedSelector: bundle.ephemeralDomDraft.focusedSelector }
        : {}),
      scrollPosition: {
        x: bundle.ephemeralDomDraft?.scrollPosition?.x ?? 0,
        y: bundle.ephemeralDomDraft?.scrollPosition?.y ?? 0,
      },
      dirtyInputs,
    },
    taintManifestCount: bundle.taintManifest?.length ?? 0,
  };
}

/**
 * Escalate a live `CairnEnginePage` (typically from Tier-0 `fast-http`) onto a
 * target engine/context (typically `chrome-cdp`), preserving cookies, web
 * storage, and ephemeral DOM draft inputs across engines.
 */
export async function escalatePage(
  sourcePage: CairnEnginePage,
  targetEngine: CairnEngine,
  targetContext: CairnEngineContext,
  reason: EscalationReason,
  options: EscalatePageOptions = {},
): Promise<EscalatePageResult> {
  const startedAt = performance.now();
  const bundle = await sourcePage.dehydrate();
  const sanitizedBundle = sanitizeBundleForLog(bundle);

  const warnings: string[] = [];
  const expectedProxy = options.expectedProxyBindingId;
  const actualProxy = bundle.proxyBindingId;
  let proxyBindingContinuity: ProxyBindingContinuity = {
    checked: Boolean(expectedProxy || actualProxy),
    matched: true,
    ...(expectedProxy ? { expected: expectedProxy } : {}),
    ...(actualProxy ? { actual: actualProxy } : {}),
  };

  if (expectedProxy && actualProxy !== expectedProxy) {
    const warning = `proxyBindingId mismatch during escalation (expected=${expectedProxy}, actual=${actualProxy ?? "none"})`;
    warnings.push(warning);
    proxyBindingContinuity = {
      checked: true,
      matched: false,
      expected: expectedProxy,
      actual: actualProxy,
      warning,
    };
    options.onWarning?.(warning, sanitizedBundle);
  }

  let targetPage: CairnEnginePage;
  if (typeof targetContext.importBundle === "function") {
    targetPage = await targetContext.importBundle(bundle);
  } else {
    targetPage = await targetContext.newPage();
    await targetPage.hydrate(bundle);
  }

  let landedUrl = "";
  try {
    landedUrl = await targetPage.url();
  } catch {
    landedUrl = "";
  }
  if (!landedUrl) {
    throw new Error(
      `Escalation verification failed: target page on ${targetEngine.kind} has empty URL after hydration`,
    );
  }

  try {
    const srcOrigin = new URL(bundle.currentUrl).origin;
    const dstOrigin = new URL(landedUrl).origin;
    if (srcOrigin !== dstOrigin) {
      const warning = `Escalated page landed on different origin (${srcOrigin} -> ${dstOrigin})`;
      warnings.push(warning);
      options.onWarning?.(warning, sanitizedBundle);
    }
  } catch {
    // Non-standard or relative URL; already checked non-empty above.
  }

  let snapshot: EngineSnapshotResult | undefined;
  if (options.verifySnapshot !== false) {
    snapshot = await targetPage.snapshot({ mode: "interactive" });
  }

  const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
  const baseDetail = options.detail ?? `escalated due to ${reason}`;
  const detail =
    warnings.length > 0 ? `${baseDetail} [${warnings.join("; ")}]` : baseDetail;

  const event: EscalationEvent = {
    fromEngine: sourcePage.engineKind,
    toEngine: targetEngine.kind,
    reason,
    detail,
    url: landedUrl || bundle.currentUrl,
    elapsedMs,
    cookiesTransferred: bundle.cookies?.length ?? 0,
    originsTransferred: bundle.storage?.origins?.length ?? 0,
    draftInputsTransferred: bundle.ephemeralDomDraft?.dirtyInputs?.length ?? 0,
  };

  return {
    page: targetPage,
    event,
    ...(snapshot ? { snapshot } : {}),
    proxyBindingContinuity,
    sanitizedBundle,
  };
}
