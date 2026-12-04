import { escalatePage, type EscalatePageResult } from "./escalation.js";
import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  CreateContextOptions,
  EscalationEvent,
} from "./spi.js";
import type { EngineNavigateOpts } from "./spi-helpers.js";
import type {
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EnginePreference,
  EngineRouteDecision,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationReason,
  EscalationSentinelResult,
  PortableSessionBundle,
  SemanticActionCommand,
} from "./types.js";

export const DEFAULT_HEAVY_JS_DOMAINS: readonly string[] = [
  "figma.com",
  "accounts.google.com",
  "checkout.stripe.com",
  "docs.google.com",
  "miro.com",
  "canva.com",
  "notion.so",
  "linear.app",
  "web.whatsapp.com",
  "discord.com",
];

const DEFAULT_SAVED_MEMORY_PER_TIER0_PAGE_MB = 180;

export class EscalationUnavailableError extends Error {
  readonly code = "CAIRN_ESCALATION_TARGET_UNAVAILABLE";
  readonly targetEngine: EngineKind;
  readonly reason: EscalationReason;

  constructor(
    targetEngine: EngineKind,
    reason: EscalationReason,
    detail: string,
  ) {
    super(
      `Escalation required (${reason}: ${detail}), but target engine "${targetEngine}" is not registered`,
    );
    this.name = "EscalationUnavailableError";
    this.targetEngine = targetEngine;
    this.reason = reason;
  }
}

export interface EngineRouteOptions {
  heavyJsDomains?: readonly (string | RegExp)[];
  fastHttpDomains?: readonly (string | RegExp)[];
}

export interface HybridEngineRouterOptions {
  engines?: Partial<Record<EngineKind, CairnEngine>>;
  fastHttp?: CairnEngine;
  chromeCdp?: CairnEngine;
  defaultPreference?: EnginePreference;
  heavyJsDomains?: readonly (string | RegExp)[];
  fastHttpDomains?: readonly (string | RegExp)[];
  savedMemoryPerTier0Mb?: number;
}

export interface RouterTelemetrySnapshot {
  tier0Count: number;
  escalatedCount: number;
  directChromeCount: number;
  totalEscalationMs: number;
  avgEscalationMs: number;
  savedMemoryMbEst: number;
  escalationHistory: EscalationEvent[];
}

function matchesDomainPattern(urlObj: URL, pattern: string | RegExp): boolean {
  if (pattern instanceof RegExp) {
    return pattern.test(urlObj.href) || pattern.test(urlObj.hostname);
  }
  const normalized = String(pattern).trim().toLowerCase();
  if (!normalized) return false;
  const host = urlObj.hostname.toLowerCase();
  return host === normalized || host.endsWith(`.${normalized}`);
}

/**
 * Pre-flight engine classifier.
 * - Respects explicit `EnginePreference` overrides (`"fast-http"`, `"chrome-cdp"`, etc.).
 * - Routes known heavy-JS / WebGL / interactive auth domains straight to `"chrome-cdp"`.
 * - Routes standard `http:` / `https:` URLs under `"auto"` to `"fast-http"`.
 */
export function decideEngineRoute(
  url: string,
  preference: EnginePreference = "auto",
  options: EngineRouteOptions = {},
): EngineRouteDecision {
  if (preference !== "auto") {
    return {
      selected: preference,
      reason: `explicit preference: ${preference}`,
      preFlight: true,
    };
  }

  if (!url || url === "about:blank") {
    return {
      selected: "fast-http",
      reason: "blank initial URL defaults to fast-http",
      preFlight: true,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      selected: "chrome-cdp",
      reason: "unparseable URL routed to chrome-cdp",
      preFlight: true,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      selected: "chrome-cdp",
      reason: `non-http(s) scheme (${parsed.protocol}) routed to chrome-cdp`,
      preFlight: true,
    };
  }

  const fastPatterns = options.fastHttpDomains ?? [];
  if (fastPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "fast-http",
      reason: `pre-flight fast-http domain allowlist match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  const heavyPatterns = options.heavyJsDomains ?? DEFAULT_HEAVY_JS_DOMAINS;
  if (heavyPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "chrome-cdp",
      reason: `pre-flight heavy-JS/WebGL/auth domain match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  return {
    selected: "fast-http",
    reason: "pre-flight auto default for standard http(s) URL",
    preFlight: true,
  };
}

class RouterTelemetryRecorder {
  tier0Count = 0;
  tier0PageCount = 0;
  escalatedCount = 0;
  directChromeCount = 0;
  totalEscalationMs = 0;
  readonly savedMemoryPerTier0Mb: number;
  readonly escalationHistory: EscalationEvent[] = [];

  constructor(savedMemoryPerTier0Mb = DEFAULT_SAVED_MEMORY_PER_TIER0_PAGE_MB) {
    this.savedMemoryPerTier0Mb = savedMemoryPerTier0Mb;
  }

  recordTier0Page(): void {
    this.tier0PageCount += 1;
  }

  recordTier0(): void {
    this.tier0Count += 1;
  }

  recordDirectChrome(): void {
    this.directChromeCount += 1;
  }

  recordEscalation(event: EscalationEvent): void {
    this.escalatedCount += 1;
    this.totalEscalationMs += event.elapsedMs;
    this.escalationHistory.push(event);
  }

  snapshot(): RouterTelemetrySnapshot {
    const avgEscalationMs =
      this.escalatedCount > 0
        ? Math.round((this.totalEscalationMs / this.escalatedCount) * 100) / 100
        : 0;
    const netTier0Saved = Math.max(
      0,
      this.tier0PageCount - this.escalatedCount,
    );
    return {
      tier0Count: this.tier0Count,
      escalatedCount: this.escalatedCount,
      directChromeCount: this.directChromeCount,
      totalEscalationMs: this.totalEscalationMs,
      avgEscalationMs,
      savedMemoryMbEst: netTier0Saved * this.savedMemoryPerTier0Mb,
      escalationHistory: [...this.escalationHistory],
    };
  }
}

export class RoutedEnginePage implements CairnEnginePage {
  readonly id: string;
  readonly #router: HybridEngineRouter;
  readonly #context: RoutedEngineContext;
  readonly #telemetry: RouterTelemetryRecorder;
  readonly #preference: EnginePreference;
  readonly #proxyBindingId?: string;
  readonly #escalationHistory: EscalationEvent[] = [];
  #delegate: CairnEnginePage;
  #closed = false;

  constructor(
    id: string,
    initialDelegate: CairnEnginePage,
    router: HybridEngineRouter,
    context: RoutedEngineContext,
    telemetry: RouterTelemetryRecorder,
    opts: { preference?: EnginePreference; proxyBindingId?: string } = {},
  ) {
    this.id = id;
    this.#delegate = initialDelegate;
    this.#router = router;
    this.#context = context;
    this.#telemetry = telemetry;
    this.#preference = opts.preference ?? "auto";
    this.#proxyBindingId = opts.proxyBindingId;
  }

  get engineKind(): EngineKind {
    return this.#delegate.engineKind;
  }

  get capabilities(): EngineCapabilities {
    return this.#delegate.capabilities;
  }

  get escalationHistory(): readonly EscalationEvent[] {
    return [...this.#escalationHistory];
  }

  async url(): Promise<string> {
    return this.#delegate.url();
  }

  async title(): Promise<string> {
    return this.#delegate.title();
  }

  async #escalateToTarget(
    targetKind: EngineKind,
    reason: EscalationReason,
    detail: string,
  ): Promise<EscalatePageResult> {
    const targetEngine = this.#router.getEngine(targetKind);
    if (!targetEngine) {
      throw new EscalationUnavailableError(targetKind, reason, detail);
    }
    const targetContext =
      await this.#context._getOrCreateEngineContext(targetKind);
    const oldDelegate = this.#delegate;
    const result = await escalatePage(
      oldDelegate,
      targetEngine,
      targetContext,
      reason,
      {
        detail,
        expectedProxyBindingId: this.#proxyBindingId,
      },
    );
    // Atomic handle swap keeping immutable this.id
    this.#delegate = result.page;
    this.#escalationHistory.push(result.event);
    this.#telemetry.recordEscalation(result.event);
    await oldDelegate.close().catch(() => {});
    return result;
  }

  async #switchBlankDelegate(
    targetKind: EngineKind,
    reason: EscalationReason,
    detail: string,
  ): Promise<void> {
    const targetEngine = this.#router.getEngine(targetKind);
    if (!targetEngine) {
      throw new EscalationUnavailableError(targetKind, reason, detail);
    }
    const targetContext =
      await this.#context._getOrCreateEngineContext(targetKind);
    const oldDelegate = this.#delegate;
    const newDelegate = await targetContext.newPage();
    this.#delegate = newDelegate;
    await oldDelegate.close().catch(() => {});
  }

  async navigate(
    url: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    const preFlight = this.#router.decideRoute(url, this.#preference);
    if (
      this.#delegate.engineKind === "fast-http" &&
      preFlight.selected !== "fast-http" &&
      this.#router.hasEngine(preFlight.selected)
    ) {
      const currentUrl = await this.#delegate.url().catch(() => "about:blank");
      if (!currentUrl || currentUrl === "about:blank") {
        await this.#switchBlankDelegate(
          preFlight.selected,
          "policy_override",
          preFlight.reason,
        );
      } else {
        await this.#escalateToTarget(
          preFlight.selected,
          "policy_override",
          preFlight.reason,
        );
      }
    }

    const navResult = await this.#delegate.navigate(url, opts);
    if (this.#delegate.engineKind === "fast-http") {
      this.#telemetry.recordTier0();
    } else if (preFlight.selected === this.#delegate.engineKind) {
      this.#telemetry.recordDirectChrome();
    }

    let hint = navResult.escalation;
    if (
      !hint &&
      this.#delegate.engineKind === "fast-http" &&
      typeof this.#delegate.inspectEscalation === "function"
    ) {
      hint = await this.#delegate.inspectEscalation();
    }

    if (hint?.shouldEscalate) {
      const targetKind: EngineKind = hint.recommendedTarget || "chrome-cdp";
      if (targetKind !== this.#delegate.engineKind) {
        await this.#escalateToTarget(
          targetKind,
          hint.reason ?? "js_hydration_required",
          hint.detail,
        );
        const landedUrl = await this.#delegate.url().catch(() => navResult.url);
        const landedTitle = await this.#delegate
          .title()
          .catch(() => navResult.title);
        return {
          ...navResult,
          engine: this.#delegate.engineKind,
          url: landedUrl,
          title: landedTitle,
          escalation: hint,
        };
      }
    }

    return navResult;
  }

  async snapshot(opts?: EngineSnapshotOptions): Promise<EngineSnapshotResult> {
    return this.#delegate.snapshot(opts);
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    const outcome = await this.#delegate.act(cmd);
    let hint = outcome.requiresEscalation;
    if (
      !hint &&
      !outcome.ok &&
      this.#delegate.engineKind === "fast-http" &&
      typeof this.#delegate.inspectEscalation === "function"
    ) {
      hint = await this.#delegate.inspectEscalation();
    }

    if (hint?.shouldEscalate) {
      const targetKind: EngineKind = hint.recommendedTarget || "chrome-cdp";
      if (targetKind !== this.#delegate.engineKind) {
        await this.#escalateToTarget(
          targetKind,
          hint.reason ?? "unsupported_api",
          hint.detail,
        );
        if (!outcome.ok && !cmd.target.startsWith("@")) {
          const replayed = await this.#delegate.act(cmd);
          return {
            ...replayed,
            engine: this.#delegate.engineKind,
          };
        }
        const currentUrl = await this.#delegate.url().catch(() => outcome.url);
        return {
          ...outcome,
          engine: this.#delegate.engineKind,
          url: currentUrl,
          requiresEscalation: hint,
          ...(outcome.ok
            ? {}
            : {
                detail:
                  "Escalated to chrome-cdp; re-snapshot before reusing @ref targets",
              }),
        };
      }
    }

    return outcome;
  }

  async evaluate<T = unknown>(expression: string, arg?: unknown): Promise<T> {
    if (typeof this.#delegate.evaluate !== "function") {
      throw new Error(
        `Engine ${this.#delegate.engineKind} does not support evaluate()`,
      );
    }
    return this.#delegate.evaluate<T>(expression, arg);
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    if (typeof this.#delegate.network !== "function") {
      return { entries: [] };
    }
    return this.#delegate.network(opts);
  }

  async responseBody(id: string, opts?: { maxBytes?: number }) {
    if (typeof this.#delegate.responseBody !== "function") {
      return { id };
    }
    return this.#delegate.responseBody(id, opts);
  }

  async inspectEscalation(): Promise<EscalationSentinelResult> {
    if (typeof this.#delegate.inspectEscalation === "function") {
      return this.#delegate.inspectEscalation();
    }
    return {
      shouldEscalate: false,
      confidence: 1,
      detail: `Active engine ${this.#delegate.engineKind} does not require escalation`,
      signals: [],
      recommendedTarget: this.#delegate.engineKind,
    };
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    return this.#delegate.dehydrate();
  }

  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    return this.#delegate.hydrate(bundle);
  }

  async fork(): Promise<CairnEnginePage> {
    if (typeof this.#delegate.fork === "function") {
      const forkedDelegate = await this.#delegate.fork();
      return this.#context._wrapExistingPage(forkedDelegate, this.#preference);
    }
    const bundle = await this.#delegate.dehydrate();
    return this.#context.importBundle(bundle);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context._removePage(this.id);
    await this.#delegate.close();
  }
}

export class RoutedEngineContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;

  readonly #router: HybridEngineRouter;
  readonly #telemetry: RouterTelemetryRecorder;
  readonly #contextOpts: CreateContextOptions;
  readonly #preference: EnginePreference;
  readonly #engineContexts = new Map<EngineKind, CairnEngineContext>();
  readonly #pages = new Map<string, RoutedEnginePage>();
  #pageSeq = 0;

  constructor(
    id: string,
    name: string,
    router: HybridEngineRouter,
    telemetry: RouterTelemetryRecorder,
    opts: CreateContextOptions & { preference?: EnginePreference } = {},
  ) {
    this.id = id;
    this.name = name;
    this.#router = router;
    this.#telemetry = telemetry;
    const { preference, ...ctxOpts } = opts;
    this.#preference = preference ?? router.defaultPreference;
    this.#contextOpts = ctxOpts;
  }

  get engineKind(): EngineKind {
    if (
      this.#preference !== "auto" &&
      this.#router.hasEngine(this.#preference)
    ) {
      return this.#preference;
    }
    if (this.#router.hasEngine("fast-http")) return "fast-http";
    if (this.#router.hasEngine("chrome-cdp")) return "chrome-cdp";
    return this.#router.registeredKinds()[0] ?? "fast-http";
  }

  async _getOrCreateEngineContext(
    kind: EngineKind,
  ): Promise<CairnEngineContext> {
    const existing = this.#engineContexts.get(kind);
    if (existing) return existing;
    const engine = this.#router.getEngine(kind);
    if (!engine) {
      throw new Error(
        `Engine "${kind}" is not registered in HybridEngineRouter`,
      );
    }
    const ctx = await engine.createContext(this.name, this.#contextOpts);
    this.#engineContexts.set(kind, ctx);
    return ctx;
  }

  _wrapExistingPage(
    delegate: CairnEnginePage,
    preference: EnginePreference = this.#preference,
  ): RoutedEnginePage {
    this.#pageSeq += 1;
    const pageId = `${this.id}:page-${this.#pageSeq}`;
    const routed = new RoutedEnginePage(
      pageId,
      delegate,
      this.#router,
      this,
      this.#telemetry,
      {
        preference,
        proxyBindingId: this.#contextOpts.proxyBindingId,
      },
    );
    this.#pages.set(pageId, routed);
    return routed;
  }

  _removePage(pageId: string): void {
    this.#pages.delete(pageId);
  }

  async newPage(
    url?: string,
    opts?: { preference?: EnginePreference },
  ): Promise<RoutedEnginePage> {
    const preference = opts?.preference ?? this.#preference;
    const decision = this.#router.decideRoute(url ?? "", preference);
    let selectedKind = decision.selected;
    if (!this.#router.hasEngine(selectedKind)) {
      const available = this.#router.registeredKinds();
      if (available.length === 0) {
        throw new Error("HybridEngineRouter has no registered engines");
      }
      selectedKind = available[0];
    }

    const engineCtx = await this._getOrCreateEngineContext(selectedKind);
    const delegate = await engineCtx.newPage();
    if (delegate.engineKind === "fast-http") {
      this.#telemetry.recordTier0Page();
    }
    const routed = this._wrapExistingPage(delegate, preference);

    if (url) {
      await routed.navigate(url);
    }
    return routed;
  }

  async listPages(): Promise<CairnEnginePage[]> {
    return Array.from(this.#pages.values());
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const page = pageId
      ? this.#pages.get(pageId)
      : this.#pages.values().next().value;
    if (!page) {
      throw new Error(
        `RoutedEngineContext.exportBundle: page not found (${pageId ?? "default"})`,
      );
    }
    return page.dehydrate();
  }

  async importBundle(bundle: PortableSessionBundle): Promise<RoutedEnginePage> {
    const targetKind: EngineKind = this.#router.hasEngine("chrome-cdp")
      ? "chrome-cdp"
      : this.engineKind;
    const engineCtx = await this._getOrCreateEngineContext(targetKind);
    const delegate = await engineCtx.importBundle(bundle);
    return this._wrapExistingPage(delegate, this.#preference);
  }

  async close(): Promise<void> {
    const pages = Array.from(this.#pages.values());
    for (const page of pages) {
      await page.close().catch(() => {});
    }
    this.#pages.clear();
    for (const ctx of this.#engineContexts.values()) {
      await ctx.close().catch(() => {});
    }
    this.#engineContexts.clear();
  }
}

export class HybridEngineRouter {
  readonly defaultPreference: EnginePreference;
  readonly #engines = new Map<EngineKind, CairnEngine>();
  readonly #routeOptions: EngineRouteOptions;
  readonly #telemetry: RouterTelemetryRecorder;
  #ctxSeq = 0;

  constructor(options: HybridEngineRouterOptions = {}) {
    this.defaultPreference = options.defaultPreference ?? "auto";
    this.#routeOptions = {
      ...(options.heavyJsDomains
        ? { heavyJsDomains: options.heavyJsDomains }
        : {}),
      ...(options.fastHttpDomains
        ? { fastHttpDomains: options.fastHttpDomains }
        : {}),
    };
    this.#telemetry = new RouterTelemetryRecorder(
      options.savedMemoryPerTier0Mb,
    );

    if (options.engines) {
      for (const engine of Object.values(options.engines)) {
        if (engine) this.registerEngine(engine);
      }
    }
    if (options.fastHttp) this.registerEngine(options.fastHttp);
    if (options.chromeCdp) this.registerEngine(options.chromeCdp);
  }

  registerEngine(engine: CairnEngine): void {
    this.#engines.set(engine.kind, engine);
  }

  getEngine(kind: EngineKind): CairnEngine | undefined {
    return this.#engines.get(kind);
  }

  hasEngine(kind: EngineKind): boolean {
    return this.#engines.has(kind);
  }

  registeredKinds(): EngineKind[] {
    return Array.from(this.#engines.keys());
  }

  decideRoute(
    url: string,
    preference: EnginePreference = this.defaultPreference,
  ): EngineRouteDecision {
    return decideEngineRoute(url, preference, this.#routeOptions);
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions & { preference?: EnginePreference },
  ): Promise<RoutedEngineContext> {
    this.#ctxSeq += 1;
    return new RoutedEngineContext(
      `routed-ctx-${this.#ctxSeq}`,
      name,
      this,
      this.#telemetry,
      opts,
    );
  }

  getTelemetry(): RouterTelemetrySnapshot {
    return this.#telemetry.snapshot();
  }

  async healthCheck(): Promise<
    Record<string, { ok: boolean; detail?: string; estimatedMemoryMb?: number }>
  > {
    const out: Record<
      string,
      { ok: boolean; detail?: string; estimatedMemoryMb?: number }
    > = {};
    for (const [kind, engine] of this.#engines) {
      out[kind] = await engine.healthCheck();
    }
    return out;
  }

  async dispose(): Promise<void> {
    for (const engine of this.#engines.values()) {
      await engine.dispose?.();
    }
  }
}

export function createHybridEngineRouter(
  options: HybridEngineRouterOptions = {},
): HybridEngineRouter {
  return new HybridEngineRouter(options);
}
