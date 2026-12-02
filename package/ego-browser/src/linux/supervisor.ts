// Crash policy for the Linux host: bounded restarts, a circuit breaker that
// quarantines state, a JSONL supervisor log and a Browser.getVersion watchdog.

import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

const DEFAULT_WINDOW_MS = 5 * 60_000;
const DEFAULT_CIRCUIT_WINDOW_MS = 10 * 60_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_CIRCUIT_LIMIT = 10;
export const DEFAULT_BACKOFF_MS = [0, 1_000, 2_000, 4_000, 8_000];

export type RestartDecision =
  | { allowed: true; delayMs: number; attempt: number }
  | { allowed: false; reason: "window" | "circuit"; attempt: number };

/** Per-host restart budget: 5/5min, circuit at 10/10min. */
export class RestartPolicy {
  readonly windowMs: number;
  readonly circuitWindowMs: number;
  readonly maxRestarts: number;
  readonly circuitLimit: number;
  readonly backoffMs: number[];
  private attempts: number[] = [];

  constructor(
    options: {
      windowMs?: number;
      circuitWindowMs?: number;
      maxRestarts?: number;
      circuitLimit?: number;
      backoffMs?: number[];
    } = {},
  ) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.circuitWindowMs = options.circuitWindowMs ?? DEFAULT_CIRCUIT_WINDOW_MS;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.circuitLimit = options.circuitLimit ?? DEFAULT_CIRCUIT_LIMIT;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  }

  /** Restore counters across host processes. */
  restore(timestamps: number[]): void {
    this.attempts = timestamps.filter((value) => Number.isFinite(value));
  }

  attemptsWithin(windowMs: number, now = Date.now()): number[] {
    return this.attempts.filter((at) => now - at < windowMs);
  }

  noteRestart(now = Date.now()): RestartDecision {
    const circuit = this.attemptsWithin(this.circuitWindowMs, now);
    if (circuit.length >= this.circuitLimit) {
      this.attempts = circuit;
      return { allowed: false, reason: "circuit", attempt: circuit.length };
    }
    const recent = this.attemptsWithin(this.windowMs, now);
    if (recent.length >= this.maxRestarts) {
      this.attempts = circuit;
      return { allowed: false, reason: "window", attempt: recent.length };
    }
    this.attempts = [...circuit, now];
    const index = Math.min(recent.length, this.backoffMs.length - 1);
    return {
      allowed: true,
      delayMs: this.backoffMs[index],
      attempt: recent.length + 1,
    };
  }

  get timestamps(): number[] {
    return [...this.attempts];
  }
}

export class SupervisorLog {
  readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  readonly maxBytes: number;

  constructor(directory: string, maxBytes = 1024 * 1024) {
    this.file = join(directory, "supervisor.log");
    this.maxBytes = maxBytes;
  }

  append(entry: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    const job = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        const info = await stat(this.file);
        if (info.size + Buffer.byteLength(line) > this.maxBytes)
          await rename(this.file, `${this.file}.1`).catch(() => {});
      } catch {}
      await appendFile(this.file, line, { mode: 0o600 });
      await chmod(this.file, 0o600).catch(() => {});
    });
    this.queue = job.catch(() => {});
    return job;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`probe timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Kill Chrome after three consecutive failed Browser.getVersion probes. */
export class BrowserWatchdog {
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly failures: number;
  private timer?: NodeJS.Timeout;
  private fails = 0;
  private running = false;

  constructor(
    private probe: () => Promise<unknown>,
    private onHung: (afterFails: number) => void,
    options: {
      intervalMs?: number;
      timeoutMs?: number;
      failures?: number;
    } = {},
  ) {
    this.intervalMs = options.intervalMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.failures = options.failures ?? 3;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async check(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await withTimeout(Promise.resolve(this.probe()), this.timeoutMs);
      this.fails = 0;
    } catch {
      this.fails += 1;
      if (this.fails >= this.failures) {
        const after = this.fails;
        this.fails = 0;
        this.onHung(after);
      }
    } finally {
      this.running = false;
    }
  }
}
