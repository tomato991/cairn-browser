import type {
  EngineCapabilities,
  EngineNavigateResult,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EphemeralDomDraft,
  EscalationSentinelResult,
  PortableSessionBundle,
  SemanticActionCommand,
  TaintManifestEntry,
} from "./types.js";
import type { EngineNavigateOpts } from "./spi.js";
import type { StorageOrigin } from "../security/storage-state.js";

export const WORKER_SPA_CAPABILITIES: EngineCapabilities = Object.freeze({
  javascript: true,
  screenshots: false,
  webgl: false,
  authInteractive: false,
  softNavigation: true,
  cowFork: true,
  nativeTaint: true,
  zeroCopyDelta: true,
  layout2d: true,
  quiescence: true,
  processIsolated: true,
});

export interface WorkerInitOptions {
  scriptTimeoutMs: number;
  quiescenceWindowMs: number;
  quiescenceTimeoutMs: number;
  strictQuiescenceWallClock?: boolean;
  shortTimerThresholdMs: number;
  maxScripts: number;
  userAgent: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  blockOccludedClicks: boolean;
}

export interface WorkerCookieMirrorItem {
  name: string;
  value: string;
  path: string;
}

export interface WorkerNavigatePayload {
  url: string;
  html: string;
  status: number;
  headers: Record<string, string>;
  nonHttpOnlyCookies: WorkerCookieMirrorItem[];
  originStorage?: StorageOrigin;
  historyStack: Array<{ url: string; title: string; stateJson?: string }>;
  referrer?: string;
  opts?: EngineNavigateOpts;
}

export interface WorkerPreHydratePayload {
  originStorage?: StorageOrigin;
  nonHttpOnlyCookies: WorkerCookieMirrorItem[];
  historyStack: Array<{ url: string; title: string; stateJson?: string }>;
  referrer?: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
}

export interface WorkerReplayDraftPayload {
  draft: EphemeralDomDraft;
  taintManifest?: TaintManifestEntry[];
}

export interface WorkerDehydrateData {
  currentUrl: string;
  title: string;
  referrer?: string;
  historyStack: Array<{ url: string; title: string; stateJson?: string }>;
  viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    userAgent: string;
  };
  originStorage?: StorageOrigin;
  nonHttpOnlyCookies: Array<{ name: string; value: string; path: string }>;
  ephemeralDomDraft: EphemeralDomDraft;
  taintManifest: TaintManifestEntry[];
}

export type WorkerCommandMethod =
  | "init"
  | "reset"
  | "navigate"
  | "snapshot"
  | "act"
  | "evaluate"
  | "dehydrate"
  | "preHydrate"
  | "replayDraft"
  | "inspectEscalation"
  | "url"
  | "title"
  | "forkSlot"
  | "dropSlot"
  | "shutdown";

export interface WorkerForkSlotPayload {
  fromSlotId?: string;
  toSlotId: string;
}

export interface WorkerDropSlotPayload {
  slotId: string;
}

export interface WorkerForkSlotResult {
  ok: boolean;
  slotId: string;
  epoch: number;
}

export interface WorkerHostFetchRequest {
  type: "host_fetch";
  reqId: number;
  slotId?: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  isScript?: boolean;
  referrer?: string;
}

export interface WorkerHostFetchResponse {
  type: "host_fetch_res";
  reqId: number;
  ok: boolean;
  status?: number;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  isThirdParty?: boolean;
  truncated?: boolean;
  error?: string;
  nonHttpOnlyCookies?: WorkerCookieMirrorItem[];
}

export interface WorkerCommandMessage {
  type: "cmd";
  id: number;
  slotId?: string;
  method: WorkerCommandMethod;
  params: unknown;
}

export interface WorkerReadyMessage {
  type: "ready";
  pid: number;
  rssMb: number;
}

export interface WorkerTelemetryMessage {
  type: "telemetry";
  rssMb: number;
  navigations: number;
}

export interface WorkerResponseMessage {
  type: "res";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: {
    message: string;
    code?: string;
    escalate?: EscalationSentinelResult;
  };
  rssMb: number;
}

export type WorkerToHostMessage =
  | WorkerReadyMessage
  | WorkerResponseMessage
  | WorkerHostFetchRequest
  | WorkerTelemetryMessage;

export type HostToWorkerMessage =
  WorkerCommandMessage | WorkerHostFetchResponse;

export interface WorkerNavigateResultInternal extends EngineNavigateResult {
  nonHttpOnlyCookieUpdates?: Array<{
    name: string;
    value: string;
    path: string;
    delete?: boolean;
  }>;
  originStorage?: StorageOrigin;
}

export type WorkerSnapshotParams = EngineSnapshotOptions;
export type WorkerSnapshotResultInternal = EngineSnapshotResult;
export type WorkerActParams = SemanticActionCommand;
export type WorkerPortableBundlePartial = Omit<
  PortableSessionBundle,
  "cookies" | "storage"
>;
