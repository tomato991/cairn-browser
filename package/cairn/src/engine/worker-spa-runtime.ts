import { WorkerSpaDomSession, type HostFetchFn } from "./worker-spa-dom.js";
import type {
  HostToWorkerMessage,
  WorkerCommandMessage,
  WorkerHostFetchResponse,
  WorkerInitOptions,
  WorkerNavigatePayload,
  WorkerPreHydratePayload,
  WorkerReplayDraftPayload,
  WorkerToHostMessage,
} from "./worker-spa-protocol.js";
import type { EngineSnapshotOptions, SemanticActionCommand } from "./types.js";

const DEFAULT_INIT_OPTIONS: WorkerInitOptions = {
  scriptTimeoutMs: 1500,
  quiescenceWindowMs: 35,
  quiescenceTimeoutMs: 2500,
  shortTimerThresholdMs: 250,
  maxScripts: 32,
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Cairn/0.7.0 WorkerSpa/1.0",
  viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
  blockOccludedClicks: true,
};

let initOpts: WorkerInitOptions = { ...DEFAULT_INIT_OPTIONS };
let session: WorkerSpaDomSession | null = null;
let nextFetchReqId = 1;
const pendingHostFetches = new Map<
  number,
  {
    resolve: (res: WorkerHostFetchResponse) => void;
    reject: (err: Error) => void;
  }
>();

function getRssMb(): number {
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
}

function sendToHost(msg: WorkerToHostMessage): void {
  if (typeof process.send === "function" && process.connected) {
    try {
      process.send(msg);
    } catch {
      // ignore if IPC channel already closed
    }
  }
}

const hostFetch: HostFetchFn = (req) => {
  return new Promise<WorkerHostFetchResponse>((resolve, reject) => {
    const reqId = nextFetchReqId++;
    pendingHostFetches.set(reqId, { resolve, reject });
    sendToHost({
      type: "host_fetch",
      reqId,
      url: req.url,
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      ...(req.isScript !== undefined ? { isScript: req.isScript } : {}),
      ...(req.referrer !== undefined ? { referrer: req.referrer } : {}),
    });
  });
};

function ensureSession(): WorkerSpaDomSession {
  if (!session) {
    session = new WorkerSpaDomSession(initOpts);
  }
  return session;
}

function rejectAllPendingFetches(reason: string): void {
  for (const [, waiter] of pendingHostFetches) {
    waiter.reject(new Error(reason));
  }
  pendingHostFetches.clear();
}

async function handleCommand(cmd: WorkerCommandMessage): Promise<void> {
  try {
    let result: unknown;
    switch (cmd.method) {
      case "init": {
        initOpts = {
          ...DEFAULT_INIT_OPTIONS,
          ...((cmd.params as Partial<WorkerInitOptions>) ?? {}),
        };
        if (session) {
          session.dispose();
          session = null;
        }
        session = new WorkerSpaDomSession(initOpts);
        result = { ok: true };
        break;
      }

      case "reset": {
        rejectAllPendingFetches("Worker session reset");
        if (session) {
          session.reset();
        } else {
          session = new WorkerSpaDomSession(initOpts);
        }
        result = { ok: true };
        break;
      }

      case "preHydrate": {
        await ensureSession().preHydrate(cmd.params as WorkerPreHydratePayload);
        result = { ok: true };
        break;
      }

      case "navigate": {
        result = await ensureSession().navigate(
          cmd.params as WorkerNavigatePayload,
          hostFetch,
        );
        break;
      }

      case "snapshot": {
        result = ensureSession().snapshot(
          (cmd.params as EngineSnapshotOptions) ?? {},
        );
        break;
      }

      case "act": {
        result = await ensureSession().act(
          cmd.params as SemanticActionCommand,
          hostFetch,
        );
        break;
      }

      case "evaluate": {
        const p = cmd.params as { expression: string; arg?: unknown };
        result = ensureSession().evaluate(p.expression, p.arg);
        break;
      }

      case "dehydrate": {
        result = ensureSession().dehydrate();
        break;
      }

      case "replayDraft": {
        const epoch = ensureSession().replayDraft(
          cmd.params as WorkerReplayDraftPayload,
        );
        result = { epoch };
        break;
      }

      case "inspectEscalation": {
        result = ensureSession().inspectEscalation();
        break;
      }

      case "url": {
        result = ensureSession().url();
        break;
      }

      case "title": {
        result = ensureSession().title();
        break;
      }

      case "shutdown": {
        rejectAllPendingFetches("Worker shutting down");
        session?.dispose();
        session = null;
        sendToHost({
          type: "res",
          id: cmd.id,
          ok: true,
          result: { ok: true },
          rssMb: getRssMb(),
        });
        setImmediate(() => process.exit(0));
        return;
      }

      default:
        throw new Error(`Unknown worker command: ${String(cmd.method)}`);
    }

    sendToHost({
      type: "res",
      id: cmd.id,
      ok: true,
      result,
      rssMb: getRssMb(),
    });
  } catch (err: unknown) {
    sendToHost({
      type: "res",
      id: cmd.id,
      ok: false,
      error: {
        message: err instanceof Error ? err.message : String(err),
        code: (err as { code?: string } | undefined)?.code,
      },
      rssMb: getRssMb(),
    });
  }
}

process.on("message", (msg: HostToWorkerMessage) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "host_fetch_res") {
    const waiter = pendingHostFetches.get(msg.reqId);
    if (waiter) {
      pendingHostFetches.delete(msg.reqId);
      waiter.resolve(msg);
    }
    return;
  }
  if (msg.type === "cmd") {
    void handleCommand(msg);
  }
});

process.on("disconnect", () => {
  rejectAllPendingFetches("IPC disconnected");
  session?.dispose();
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  // Keep worker resilient unless fatal
  if (err && /out of memory|allocation failed/i.test(err.message)) {
    process.exit(137);
  }
});

sendToHost({
  type: "ready",
  pid: process.pid,
  rssMb: getRssMb(),
});
