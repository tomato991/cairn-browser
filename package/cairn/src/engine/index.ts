export * from "./types.js";
export * from "./spi.js";
export * from "./spi-helpers.js";
export {
  computeLayout2d,
  detectVisualHiddenTaint,
  estimateTextMetrics,
  hitTestPoint,
  isElementOccluded,
  type CharWidthMetrics,
} from "./layout-2d.js";
export {
  FAST_HTTP_CAPABILITIES,
  FastHttpContext,
  FastHttpDomEngine,
  FastHttpPage,
  assertValidHttpUrl,
  evaluateEscalationSignals,
  parseHtmlToSemanticState,
  parseSetCookieHeader,
  type EscalationInput,
  type FastHttpEngineOptions,
  type ParseHtmlOptions,
  type ParsedSemanticState,
  type StructuredPageData,
} from "./fast-http-engine.js";
export {
  WORKER_SPA_CAPABILITIES,
  type HostToWorkerMessage,
  type WorkerCommandMessage,
  type WorkerCommandMethod,
  type WorkerCookieMirrorItem,
  type WorkerDehydrateData,
  type WorkerHostFetchRequest,
  type WorkerHostFetchResponse,
  type WorkerInitOptions,
  type WorkerNavigatePayload,
  type WorkerNavigateResultInternal,
  type WorkerPortableBundlePartial,
  type WorkerPreHydratePayload,
  type WorkerReadyMessage,
  type WorkerReplayDraftPayload,
  type WorkerResponseMessage,
  type WorkerSnapshotParams,
  type WorkerSnapshotResultInternal,
  type WorkerTelemetryMessage,
  type WorkerToHostMessage,
} from "./worker-spa-protocol.js";
export {
  WorkerPool,
  WorkerSpaContext,
  WorkerSpaEngine,
  WorkerSpaPage,
  type ResolvedWorkerSpaOpts,
} from "./worker-spa-engine.js";
export {
  EXTERNAL_PROC_CAPABILITIES,
  EXTERNAL_PROC_PROTOCOL,
  ExternalProcContext,
  ExternalProcEngine,
  ExternalProcPage,
  ExternalProcRpcError,
} from "./external-proc-engine.js";
export {
  CHROME_CDP_CAPABILITIES,
  ChromeCdpContext,
  ChromeCdpEngine,
  ChromeCdpPage,
  buildStorageInjectorScript,
  replayDomDraftScriptFn,
  sanitizeCookiesForCdp,
  type CairnCompatiblePage,
  type CairnCompatibleTaskSpace,
  type CdpCookieParam,
  type CdpTransport,
  type ChromeCdpEngineOptions,
  type EgoRuntimeLike,
} from "./chrome-cdp-engine.js";
export {
  escalatePage,
  sanitizeBundleForLog,
  type EscalatePageOptions,
  type EscalatePageResult,
  type ProxyBindingContinuity,
  type SanitizedSessionBundle,
} from "./escalation.js";
export {
  DEFAULT_HEAVY_JS_DOMAINS,
  HARD_BOUNDARY_ESCALATION_REASONS,
  JS_SOLVABLE_ESCALATION_REASONS,
  EscalationUnavailableError,
  HybridEngineRouter,
  RoutedEngineContext,
  RoutedEnginePage,
  createHybridEngineRouter,
  decideEngineRoute,
  resolveEscalationTarget,
  type EngineAvailability,
  type EngineRouteOptions,
  type HybridEngineRouterOptions,
  type RouterTelemetrySnapshot,
} from "./router.js";

import {
  ChromeCdpEngine,
  type ChromeCdpEngineOptions,
} from "./chrome-cdp-engine.js";
import { ExternalProcEngine } from "./external-proc-engine.js";
import {
  FastHttpDomEngine,
  type FastHttpEngineOptions,
} from "./fast-http-engine.js";
import {
  HybridEngineRouter,
  type HybridEngineRouterOptions,
} from "./router.js";
import type { ExternalProcOptions, WorkerSpaOptions } from "./types.js";
import { WorkerSpaEngine } from "./worker-spa-engine.js";

export interface DefaultEngineRouterOptions extends Omit<
  HybridEngineRouterOptions,
  "fastHttp" | "workerSpa" | "chromeCdp" | "externalProc"
> {
  fastHttp?: FastHttpEngineOptions;
  workerSpa?: WorkerSpaOptions | boolean;
  chromeCdp?: ChromeCdpEngineOptions | false;
  externalProc?: ExternalProcOptions | false;
}

/**
 * Instantiate the Phase 6A dual-kernel router (`fast-http` + `chrome-cdp`),
 * optionally enabling Tier-1 `workerSpa` or `externalProc` when explicitly supplied.
 */
export function createDefaultEngineRouter(
  options: DefaultEngineRouterOptions = {},
): HybridEngineRouter {
  const {
    fastHttp: fastOpts,
    workerSpa: workerOpts,
    chromeCdp: chromeOpts,
    externalProc: extOpts,
    ...routerOpts
  } = options;
  return new HybridEngineRouter({
    ...routerOpts,
    fastHttp: new FastHttpDomEngine(fastOpts),
    ...(workerOpts
      ? {
          workerSpa: new WorkerSpaEngine(
            typeof workerOpts === "object" ? workerOpts : undefined,
          ),
        }
      : {}),
    ...(chromeOpts === false
      ? {}
      : { chromeCdp: new ChromeCdpEngine(chromeOpts) }),
    ...(extOpts && typeof extOpts === "object"
      ? { externalProc: new ExternalProcEngine(extOpts) }
      : {}),
  });
}

/**
 * Instantiate the Phase 6B progressive tri-tier router:
 * Tier-0 `FastHttpDomEngine` -> Tier-1 `WorkerSpaEngine` -> Tier-2 `ChromeCdpEngine` / `ExternalProcEngine`.
 */
export function createTriTierEngineRouter(
  options: DefaultEngineRouterOptions = {},
): HybridEngineRouter {
  const {
    fastHttp: fastOpts,
    workerSpa: workerOpts,
    chromeCdp: chromeOpts,
    externalProc: extOpts,
    ...routerOpts
  } = options;
  return new HybridEngineRouter({
    ...routerOpts,
    fastHttp: new FastHttpDomEngine(fastOpts),
    ...(workerOpts === false
      ? {}
      : {
          workerSpa: new WorkerSpaEngine(
            typeof workerOpts === "object" ? workerOpts : undefined,
          ),
        }),
    ...(chromeOpts === false
      ? {}
      : { chromeCdp: new ChromeCdpEngine(chromeOpts) }),
    ...(extOpts && typeof extOpts === "object"
      ? { externalProc: new ExternalProcEngine(extOpts) }
      : {}),
  });
}
