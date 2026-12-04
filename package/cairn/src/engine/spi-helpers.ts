export interface EngineNavigateOpts {
  waitUntil?: "quiescent" | "domcontentloaded" | "load";
  timeoutMs?: number;
  headers?: Record<string, string>;
  quiescenceWindowMs?: number;
  quiescenceTimeoutMs?: number;
}

export interface CdpNavigateOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeout?: number;
}
