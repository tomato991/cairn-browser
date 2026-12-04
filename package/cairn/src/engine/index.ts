export * from "./types.js";
export * from "./spi.js";
export * from "./spi-helpers.js";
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
  EscalationUnavailableError,
  HybridEngineRouter,
  RoutedEngineContext,
  RoutedEnginePage,
  createHybridEngineRouter,
  decideEngineRoute,
  type EngineRouteOptions,
  type HybridEngineRouterOptions,
  type RouterTelemetrySnapshot,
} from "./router.js";

import {
  ChromeCdpEngine,
  type ChromeCdpEngineOptions,
} from "./chrome-cdp-engine.js";
import {
  FastHttpDomEngine,
  type FastHttpEngineOptions,
} from "./fast-http-engine.js";
import {
  HybridEngineRouter,
  type HybridEngineRouterOptions,
} from "./router.js";

export interface DefaultEngineRouterOptions extends Omit<
  HybridEngineRouterOptions,
  "fastHttp" | "chromeCdp"
> {
  fastHttp?: FastHttpEngineOptions;
  chromeCdp?: ChromeCdpEngineOptions | false;
}

/**
 * Instantiate the Phase 1 dual-kernel router with built-in Tier-0
 * `FastHttpDomEngine` and pluggable `ChromeCdpEngine`.
 */
export function createDefaultEngineRouter(
  options: DefaultEngineRouterOptions = {},
): HybridEngineRouter {
  const { fastHttp: fastOpts, chromeCdp: chromeOpts, ...routerOpts } = options;
  return new HybridEngineRouter({
    ...routerOpts,
    fastHttp: new FastHttpDomEngine(fastOpts),
    ...(chromeOpts === false
      ? {}
      : { chromeCdp: new ChromeCdpEngine(chromeOpts) }),
  });
}
