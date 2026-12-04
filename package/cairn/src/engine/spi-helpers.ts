export interface EngineNavigateOpts {
  waitUntil?: "quiescent" | "domcontentloaded" | "load";
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface CdpNavigateOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeout?: number;
}
