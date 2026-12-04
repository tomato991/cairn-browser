import type { CdpNavigateOptions, EngineNavigateOpts } from "./spi-helpers.js";
import type {
  BlockedMutationRecord,
  CausalApiTapEvent,
  CausalStepTrace,
  DistilledApiPlaybook,
  DistilledApiStep,
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationReason,
  EscalationSentinelResult,
  ExternalProcOptions,
  ExternalProcTransport,
  FirefoxBiDiOptions,
  ForkOptions,
  ForkWriteBarrierReport,
  InterceptedMutation,
  PortableSessionBundle,
  RemoteCdpOptions,
  ReplayPlaybookOutcome,
  SemanticActionCommand,
  WorkerSpaOptions,
  WriteBarrierCommitResult,
  WriteBarrierMode,
  WriteBarrierPolicy,
} from "./types.js";

export type {
  BlockedMutationRecord,
  CausalApiTapEvent,
  CausalStepTrace,
  CdpNavigateOptions,
  DistilledApiPlaybook,
  DistilledApiStep,
  EngineNavigateOpts,
  ExternalProcOptions,
  ExternalProcTransport,
  FirefoxBiDiOptions,
  ForkOptions,
  ForkWriteBarrierReport,
  InterceptedMutation,
  RemoteCdpOptions,
  ReplayPlaybookOutcome,
  WorkerSpaOptions,
  WriteBarrierCommitResult,
  WriteBarrierMode,
  WriteBarrierPolicy,
};

/**
 * High-level semantic page contract implemented by every Cairn browser kernel
 * plugin (`fast-http`, `chrome-cdp`, `firefox-bidi`, `remote-cdp`, etc.).
 *
 * Intentionally operates on semantic observation/action/state verbs rather than
 * mirroring low-level Chrome DevTools Protocol RPCs.
 */
export interface CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind;
  readonly capabilities: EngineCapabilities;

  url(): Promise<string>;
  title(): Promise<string>;

  navigate(
    url: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult>;

  snapshot(opts?: EngineSnapshotOptions): Promise<EngineSnapshotResult>;

  act(cmd: SemanticActionCommand): Promise<EngineActionOutcome>;

  evaluate?<T = unknown>(expression: string, arg?: unknown): Promise<T>;

  network?(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }>;

  responseBody?(
    id: string,
    opts?: { maxBytes?: number },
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

  inspectEscalation?(): Promise<EscalationSentinelResult>;

  dehydrate(): Promise<PortableSessionBundle>;
  hydrate(bundle: PortableSessionBundle): Promise<void>;

  fork?(opts?: ForkOptions): Promise<CairnEnginePage>;
  inspectWriteBarrier?(): Promise<ForkWriteBarrierReport>;
  commitWriteBarrierMutations?(opts?: {
    ids?: string[];
    discardAfterCommit?: boolean;
  }): Promise<WriteBarrierCommitResult>;
  discardFork?(): Promise<ForkWriteBarrierReport>;
  close(): Promise<void>;
}

/**
 * Isolated execution context (mapped to a Cairn TaskSpace or light-kernel jar).
 */
export interface CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind;

  newPage(url?: string): Promise<CairnEnginePage>;
  listPages(): Promise<CairnEnginePage[]>;
  exportBundle(pageId?: string): Promise<PortableSessionBundle>;
  importBundle(bundle: PortableSessionBundle): Promise<CairnEnginePage>;
  close(): Promise<void>;
}

export interface CreateContextOptions {
  isolation?: "shared" | "ephemeral" | "profile";
  profileId?: string;
  proxyBindingId?: string;
  userAgent?: string;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
}

/**
 * Service Provider Interface implemented by pluggable Cairn execution engines.
 */
export interface CairnEngine {
  readonly kind: EngineKind;
  readonly displayName: string;
  readonly capabilities: EngineCapabilities;

  createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<CairnEngineContext>;

  healthCheck(): Promise<{
    ok: boolean;
    detail?: string;
    estimatedMemoryMb?: number;
  }>;

  dispose?(): Promise<void>;
}

export interface EscalationEvent {
  fromEngine: EngineKind;
  toEngine: EngineKind;
  reason: EscalationReason;
  detail: string;
  url: string;
  elapsedMs: number;
  cookiesTransferred: number;
  originsTransferred: number;
  draftInputsTransferred: number;
}
