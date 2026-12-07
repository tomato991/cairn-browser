import { isMainThread, parentPort, threadId } from "node:worker_threads";
import v8 from "node:v8";
import {
  prewarmVmContextPool,
  WorkerSpaDomSession,
  type HostFetchFn,
} from "./worker-spa-dom.js";
import type {
  HostToWorkerMessage,
  WorkerCommandMessage,
  WorkerDropSlotPayload,
  WorkerForkSlotPayload,
  WorkerHostFetchResponse,
  WorkerInitOptions,
  WorkerNavigatePayload,
  WorkerPreHydratePayload,
  WorkerReplayDraftPayload,
  WorkerToHostMessage,
} from "./worker-spa-protocol.js";
import type { EngineSnapshotOptions, SemanticActionCommand } from "./types.js";
import { CAIRN_VERSION } from "../version.js";

const DEFAULT_SLOT_ID = "main";
const threadPort = !isMainThread ? parentPort : null;

const WORKER_INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "switch",
  "tab",
  "menuitem",
]);

const DEFAULT_INIT_OPTIONS: WorkerInitOptions = {
  scriptTimeoutMs: 1500,
  quiescenceWindowMs: 35,
  quiescenceTimeoutMs: 2500,
  shortTimerThresholdMs: 250,
  maxScripts: 32,
  userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Cairn/${CAIRN_VERSION} WorkerSpa/1.0`,
  viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
  blockOccludedClicks: true,
};

let initOpts: WorkerInitOptions = { ...DEFAULT_INIT_OPTIONS };
const sessions = new Map<string, WorkerSpaDomSession>();
let nextFetchReqId = 1;
const pendingHostFetches = new Map<
  number,
  {
    slotId: string;
    resolve: (res: WorkerHostFetchResponse) => void;
    reject: (err: Error) => void;
  }
>();

function getRssMb(): number {
  if (threadPort) {
    // Report per-thread V8 isolate footprint rather than shared host process RSS
    const heap = v8.getHeapStatistics();
    return (
      Math.round(
        ((heap.total_heap_size + heap.external_memory) / (1024 * 1024)) * 10,
      ) / 10
    );
  }
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
}

function sendToHost(msg: WorkerToHostMessage): void {
  if (threadPort) {
    try {
      threadPort.postMessage(msg);
    } catch {
      // ignore if thread port already closed
    }
    return;
  }
  if (typeof process.send === "function" && process.connected) {
    try {
      process.send(msg);
    } catch {
      // ignore if IPC channel already closed
    }
  }
}

function makeHostFetch(slotId: string): HostFetchFn {
  return (req) => {
    return new Promise<WorkerHostFetchResponse>((resolve, reject) => {
      const reqId = nextFetchReqId++;
      pendingHostFetches.set(reqId, { slotId, resolve, reject });
      sendToHost({
        type: "host_fetch",
        reqId,
        slotId,
        url: req.url,
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        ...(req.isScript !== undefined ? { isScript: req.isScript } : {}),
        ...(req.referrer !== undefined ? { referrer: req.referrer } : {}),
      });
    });
  };
}

function getSlotId(cmd: WorkerCommandMessage): string {
  return cmd.slotId || DEFAULT_SLOT_ID;
}

function ensureSession(slotId: string): WorkerSpaDomSession {
  let s = sessions.get(slotId);
  if (!s) {
    s = new WorkerSpaDomSession(initOpts);
    sessions.set(slotId, s);
  }
  return s;
}

function disposeAllSessions(): void {
  for (const s of sessions.values()) {
    s.dispose();
  }
  sessions.clear();
}

function rejectAllPendingFetches(reason: string): void {
  for (const [, waiter] of pendingHostFetches) {
    waiter.reject(new Error(reason));
  }
  pendingHostFetches.clear();
}

function rejectSlotPendingFetches(slotId: string, reason: string): void {
  for (const [reqId, waiter] of pendingHostFetches) {
    if (waiter.slotId === slotId) {
      pendingHostFetches.delete(reqId);
      waiter.reject(new Error(reason));
    }
  }
}

async function handleCommand(cmd: WorkerCommandMessage): Promise<void> {
  try {
    let result: unknown;
    const slotId = getSlotId(cmd);

    switch (cmd.method) {
      case "init": {
        rejectAllPendingFetches("Worker re-initialized");
        initOpts = {
          ...DEFAULT_INIT_OPTIONS,
          ...((cmd.params as Partial<WorkerInitOptions>) ?? {}),
        };
        disposeAllSessions();
        prewarmVmContextPool(initOpts.scriptTimeoutMs);
        sessions.set(DEFAULT_SLOT_ID, new WorkerSpaDomSession(initOpts));
        result = { ok: true };
        break;
      }

      case "reset": {
        if (cmd.slotId) {
          rejectSlotPendingFetches(cmd.slotId, "Worker slot reset");
          const existing = sessions.get(cmd.slotId);
          if (existing) {
            existing.reset();
          } else {
            sessions.set(cmd.slotId, new WorkerSpaDomSession(initOpts));
          }
        } else {
          rejectAllPendingFetches("Worker session reset");
          for (const [sid, s] of [...sessions.entries()]) {
            if (sid !== DEFAULT_SLOT_ID) {
              s.dispose();
              sessions.delete(sid);
            }
          }
          const main = sessions.get(DEFAULT_SLOT_ID);
          if (main) {
            main.reset();
          } else {
            sessions.set(DEFAULT_SLOT_ID, new WorkerSpaDomSession(initOpts));
          }
        }
        result = { ok: true };
        break;
      }

      case "forkSlot": {
        const p = (cmd.params as WorkerForkSlotPayload | undefined) ?? {
          toSlotId: "",
        };
        const fromSlotId = p.fromSlotId || slotId;
        const toSlotId = p.toSlotId;
        if (!toSlotId) {
          throw new Error("forkSlot requires toSlotId");
        }
        if (sessions.has(toSlotId)) {
          throw new Error(`Fork target slot "${toSlotId}" already exists`);
        }
        const source = sessions.get(fromSlotId);
        if (!source) {
          throw new Error(`Fork source slot "${fromSlotId}" not found`);
        }
        const snap = source.exportForkSnapshot();
        const forked = new WorkerSpaDomSession(initOpts);
        forked.restoreForkSnapshot(snap);
        sessions.set(toSlotId, forked);
        result = {
          ok: true,
          slotId: toSlotId,
          epoch: forked.getEpoch(),
        };
        break;
      }

      case "dropSlot": {
        const p = cmd.params as WorkerDropSlotPayload | undefined;
        const targetSlotId = p?.slotId || cmd.slotId;
        if (!targetSlotId) {
          throw new Error("dropSlot requires slotId");
        }
        rejectSlotPendingFetches(
          targetSlotId,
          `Slot "${targetSlotId}" dropped`,
        );
        const target = sessions.get(targetSlotId);
        if (target) {
          target.dispose();
          sessions.delete(targetSlotId);
        }
        result = { ok: true, slotId: targetSlotId };
        break;
      }

      case "preHydrate": {
        await ensureSession(slotId).preHydrate(
          cmd.params as WorkerPreHydratePayload,
        );
        result = { ok: true };
        break;
      }

      case "navigate": {
        const session = ensureSession(slotId);
        const navResult = await session.navigate(
          cmd.params as WorkerNavigatePayload,
          makeHostFetch(slotId),
        );
        const snap = session.snapshot({ mode: "full" });
        const renderedNodeCount = snap.nodes.length;
        const interactiveCount = snap.nodes.filter((n) =>
          WORKER_INTERACTIVE_ROLES.has(n.role),
        ).length;
        const visibleChars = snap.nodes.reduce(
          (acc, n) => acc + (n.name ? n.name.replace(/\s+/g, "").length : 0),
          0,
        );
        const scriptErrors = navResult.escalation?.signals?.includes(
          "runtime:uncaught_error",
        )
          ? 1
          : 0;
        result = {
          ...navResult,
          renderedNodeCount,
          visibleChars,
          interactiveCount,
          scriptErrors,
        };
        break;
      }

      case "snapshot": {
        result = ensureSession(slotId).snapshot(
          (cmd.params as EngineSnapshotOptions) ?? {},
        );
        break;
      }

      case "act": {
        result = await ensureSession(slotId).act(
          cmd.params as SemanticActionCommand,
          makeHostFetch(slotId),
        );
        break;
      }

      case "evaluate": {
        const p = cmd.params as { expression: string; arg?: unknown };
        result = ensureSession(slotId).evaluate(p.expression, p.arg);
        break;
      }

      case "dehydrate": {
        result = ensureSession(slotId).dehydrate();
        break;
      }

      case "replayDraft": {
        const epoch = ensureSession(slotId).replayDraft(
          cmd.params as WorkerReplayDraftPayload,
        );
        result = { epoch };
        break;
      }

      case "inspectEscalation": {
        result = ensureSession(slotId).inspectEscalation();
        break;
      }

      case "url": {
        result = ensureSession(slotId).url();
        break;
      }

      case "title": {
        result = ensureSession(slotId).title();
        break;
      }

      case "shutdown": {
        rejectAllPendingFetches("Worker shutting down");
        disposeAllSessions();
        sendToHost({
          type: "res",
          id: cmd.id,
          ok: true,
          result: { ok: true },
          rssMb: getRssMb(),
        });
        setImmediate(() => {
          threadPort?.close();
          process.exit(0);
        });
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

function onHostMessage(msg: HostToWorkerMessage): void {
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
}

if (threadPort) {
  threadPort.on("message", onHostMessage);
  threadPort.on("close", () => {
    rejectAllPendingFetches("Worker thread port closed");
    disposeAllSessions();
  });
} else {
  process.on("message", onHostMessage);

  process.on("disconnect", () => {
    rejectAllPendingFetches("IPC disconnected");
    disposeAllSessions();
    process.exit(0);
  });

  process.on("uncaughtException", (err) => {
    // Keep worker resilient unless fatal
    if (err && /out of memory|allocation failed/i.test(err.message)) {
      process.exit(137);
    }
  });
}

sendToHost({
  type: "ready",
  pid: threadPort ? threadId : process.pid,
  rssMb: getRssMb(),
});
