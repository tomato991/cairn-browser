// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import type { QueuePriority } from "./locks.js";

export type SpaceRequestKind = "read" | "write";
export type SpacePriority = "interactive" | "normal" | "bulk";

export const PRIORITY_RANK = Object.freeze({
  bulk: 0,
  normal: 1,
  interactive: 2,
} satisfies Record<SpacePriority, number>);

const READ_HOST_METHODS = new Set([
  "snapshot",
  "listTabs",
  "listTaskSpaces",
  "getTaskSpace",
  "listProfiles",
  "getPolicy",
  "listCredentialNames",
  "quotaStatus",
  "quota",
  "dialogs",
  "downloadStats",
  "downloadInfo",
  "workspaceLockList",
  "checkTaskSpaceCompletion",
  "queueStats",
]);

const READ_CDP_METHODS = new Set([
  "DOM.getDocument",
  "DOM.getBoxModel",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Network.getResponseBody",
  "Target.getTargets",
]);

export function classifySpaceRequest(request: any): SpaceRequestKind {
  const method = String(request?.method ?? "");
  if (READ_HOST_METHODS.has(method)) return "read";
  if (method === "cdp") {
    const cdpArg = request?.args?.[0];
    const cdpMethod = String(cdpArg?.method ?? "");
    if (
      READ_CDP_METHODS.has(cdpMethod) ||
      cdpMethod.startsWith("Accessibility.")
    ) {
      return "read";
    }
    if (
      cdpMethod === "Runtime.evaluate" &&
      (cdpArg?.readOnly === true || cdpArg?.params?.readOnly === true)
    ) {
      return "read";
    }
  }
  return "write";
}

export function normalizeSpacePriority(value: unknown): SpacePriority {
  if (value === "interactive" || value === "bulk" || value === "normal") {
    return value;
  }
  return "normal";
}

export function resolveRequestPriority(
  request: any,
  payload: any = request?.args?.[0],
): QueuePriority {
  const explicit =
    request?.priority ?? payload?.priority ?? payload?.params?.priority;
  if (
    explicit === "interactive" ||
    explicit === "normal" ||
    explicit === "bulk"
  ) {
    return explicit;
  }
  const kind =
    typeof request?.kind === "string"
      ? request.kind
      : typeof payload?.kind === "string"
        ? payload.kind
        : "";
  if (kind === "interactive" || kind === "foreground") return "interactive";
  if (
    kind === "bulk" ||
    kind === "batch" ||
    kind === "crawl" ||
    kind === "background"
  ) {
    return "bulk";
  }
  if (
    request?.interactive === true ||
    payload?.interactive === true ||
    request?.foreground === true ||
    payload?.foreground === true
  ) {
    return "interactive";
  }
  if (
    request?.bulk === true ||
    payload?.bulk === true ||
    request?.batch === true ||
    payload?.batch === true ||
    request?.background === true ||
    payload?.background === true ||
    request?.crawl === true ||
    payload?.crawl === true
  ) {
    return "bulk";
  }
  return "normal";
}

export function resolveSpaceReadConcurrency(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number(env.EGO_SPACE_READ_CONCURRENCY);
  if (Number.isInteger(raw) && raw >= 1) return raw;
  return 6;
}
