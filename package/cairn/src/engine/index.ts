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
  HostWriteBarrier,
  sanitizeBarrierHeaders,
  sanitizeBarrierUrl,
  type HostWriteBarrierOptions,
  type StoredBarrierMutation,
  type WriteBarrierDecision,
  type WriteBarrierEvalRequest,
} from "./write-barrier.js";
export {
  CausalApiTapRecorder,
  attachCausalApiTap,
  detectGraphqlOperation,
  distillApiPlaybook,
  evaluateJsonPath,
  executeDistilledPlaybook,
  inferJsonSchema,
  isNoiseRequest,
  normalizeRestUrlPattern,
  type CausalApiTapOptions,
  type CausalTappedPage,
  type DistillPlaybookOptions,
  type ReplayPlaybookOptions,
} from "./causal-api-tap.js";
export {
  CAUSAL_PLAYBOOK_SCHEMA_VERSION,
  CausalPlaybookStoreV2,
  assertZeroPlaintextPlaybook,
  getDefaultCausalPlaybookStore,
  resolveCausalPlaybookDir,
  runDistilledOrHeal,
  validateResponseAgainstSchema,
} from "./causal-playbook-store.js";
export {
  WsLiteClient,
  connectWebSocket,
  discoverJsonEndpoint,
  type WsCloseInfo,
  type WsLiteOptions,
  type WsLiteState,
} from "./ws-lite.js";
export {
  REMOTE_CDP_CAPABILITIES,
  CdpRpcError,
  RemoteCdpContext,
  RemoteCdpEngine,
  RemoteCdpPage,
} from "./remote-cdp-engine.js";
export {
  FIREFOX_BIDI_CAPABILITIES,
  BiDiRpcError,
  FirefoxBiDiContext,
  FirefoxBiDiEngine,
  FirefoxBiDiPage,
  getTrackedBiDiProcessCount,
  unwrapBiDiRemoteValue,
  wrapBiDiLocalValue,
} from "./firefox-bidi-engine.js";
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
import { FirefoxBiDiEngine } from "./firefox-bidi-engine.js";
import { RemoteCdpEngine } from "./remote-cdp-engine.js";
import {
  HybridEngineRouter,
  type HybridEngineRouterOptions,
} from "./router.js";
import type {
  ExternalProcOptions,
  FirefoxBiDiOptions,
  RemoteCdpOptions,
  WorkerSpaOptions,
} from "./types.js";
import { WorkerSpaEngine } from "./worker-spa-engine.js";

export interface DefaultEngineRouterOptions extends Omit<
  HybridEngineRouterOptions,
  | "fastHttp"
  | "workerSpa"
  | "chromeCdp"
  | "remoteCdp"
  | "firefoxBiDi"
  | "externalProc"
> {
  fastHttp?: FastHttpEngineOptions;
  workerSpa?: WorkerSpaOptions | boolean;
  chromeCdp?: ChromeCdpEngineOptions | false;
  remoteCdp?: RemoteCdpOptions | false;
  firefoxBiDi?: FirefoxBiDiOptions | false;
  externalProc?: ExternalProcOptions | false;
}

/**
 * Instantiate the Phase 6A dual-kernel router (`fast-http` + `chrome-cdp`),
 * optionally enabling `workerSpa`, `remoteCdp`, `firefoxBiDi`, or `externalProc`.
 */
export function createDefaultEngineRouter(
  options: DefaultEngineRouterOptions = {},
): HybridEngineRouter {
  const {
    fastHttp: fastOpts,
    workerSpa: workerOpts,
    chromeCdp: chromeOpts,
    remoteCdp: remoteOpts,
    firefoxBiDi: bidiOpts,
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
    ...(remoteOpts && typeof remoteOpts === "object"
      ? { remoteCdp: new RemoteCdpEngine(remoteOpts) }
      : {}),
    ...(bidiOpts && typeof bidiOpts === "object"
      ? { firefoxBiDi: new FirefoxBiDiEngine(bidiOpts) }
      : {}),
    ...(extOpts && typeof extOpts === "object"
      ? { externalProc: new ExternalProcEngine(extOpts) }
      : {}),
  });
}

/**
 * Instantiate the Phase 6B/6C progressive multi-engine router:
 * Tier-0 `FastHttpDomEngine` -> Tier-1 `WorkerSpaEngine` (with CoW fork/Write-Barrier)
 * -> Tier-2 `ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine` / `ExternalProcEngine`.
 */
export function createTriTierEngineRouter(
  options: DefaultEngineRouterOptions = {},
): HybridEngineRouter {
  const {
    fastHttp: fastOpts,
    workerSpa: workerOpts,
    chromeCdp: chromeOpts,
    remoteCdp: remoteOpts,
    firefoxBiDi: bidiOpts,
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
    ...(remoteOpts && typeof remoteOpts === "object"
      ? { remoteCdp: new RemoteCdpEngine(remoteOpts) }
      : {}),
    ...(bidiOpts && typeof bidiOpts === "object"
      ? { firefoxBiDi: new FirefoxBiDiEngine(bidiOpts) }
      : {}),
    ...(extOpts && typeof extOpts === "object"
      ? { externalProc: new ExternalProcEngine(extOpts) }
      : {}),
  });
}

/**
 * Phase 6C convenience alias for instantiating the full pluggable multi-kernel router.
 */
export const createQuadEngineRouter = createTriTierEngineRouter;
