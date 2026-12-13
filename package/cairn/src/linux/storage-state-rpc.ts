// Extracted from linux/host.ts (MIT); see NOTICE.
import { randomUUID } from "node:crypto";
import type { CdpCall } from "./bridge.js";
import type { AuditLog } from "../security/audit.js";
import {
  filterStorageState,
  redactStorageStateForAudit,
  validateStorageState,
  type StorageItem,
  type StorageOrigin,
} from "../security/storage-state.js";
import {
  normalizeCookieBundle,
  type StorageStateBundleStore,
} from "./cookies.js";
import { egoError, invalid, type TaskSpace } from "./task-spaces.js";

export interface StorageStateRpcContext {
  store: Pick<StorageStateBundleStore, "load" | "save">;
  space(): Pick<TaskSpace, "isolation" | "browserContextId">;
  cdpCall: CdpCall;
  canonicalOrigins(raw: unknown): string[] | undefined;
  pageOriginSessions(): Promise<Map<string, string[]>>;
  readOriginStorage(
    id: string,
  ): Promise<Omit<Required<StorageOrigin>, "origin">>;
  writeOriginStorage(
    id: string,
    kind: "localStorage" | "sessionStorage",
    items: StorageItem[],
    merge: boolean,
  ): Promise<void>;
  auditWrite: AuditLog["write"];
}

function options(value: unknown) {
  const payload = value ?? {};
  if (typeof payload !== "object" || Array.isArray(payload))
    invalid("storage state options must be an object");
  return payload as { origins?: unknown; merge?: unknown };
}

function cookieScope(ctx: StorageStateRpcContext) {
  const { isolation, browserContextId } = ctx.space();
  return isolation === "ephemeral" ? { browserContextId } : {};
}

function filteredCookies(input: unknown, requested: string[]) {
  const hosts = requested.map((origin) => new URL(origin).hostname);
  return requested.length ? normalizeCookieBundle(input, hosts).cookies : [];
}

export async function handleStorageStateExport(
  ctx: StorageStateRpcContext,
  args: readonly unknown[],
) {
  const requested = ctx.canonicalOrigins(options(args[0]).origins);
  const response = await ctx.cdpCall("Storage.getCookies", cookieScope(ctx));
  let cookies = normalizeCookieBundle(response?.cookies ?? []).cookies;
  const byOrigin = await ctx.pageOriginSessions();
  const origins: StorageOrigin[] = [];
  for (const [origin, [id]] of byOrigin) {
    if (requested && !requested.includes(origin)) continue;
    const { localStorage, sessionStorage } = await ctx.readOriginStorage(id);
    origins.push({
      origin,
      localStorage,
      ...(sessionStorage.length ? { sessionStorage } : {}),
    });
  }
  const warnings: string[] = [];
  if (requested) {
    for (const origin of requested)
      if (!byOrigin.has(origin)) warnings.push(`no open tab for ${origin}`);
    cookies = filteredCookies(cookies, requested);
  }
  const { state, errors } = validateStorageState({ version: 1, origins });
  if (!state)
    throw egoError("EGO_INVALID_ARGUMENT", "storage state is invalid");
  warnings.push(...errors.slice(0, 5));
  const { keys } = redactStorageStateForAudit(state);
  const originList = state.origins.map((origin) => origin.origin);
  const bundleId = randomUUID();
  const { bytes, sha256 } = await ctx.store.save(
    bundleId,
    { storage: state, cookies },
    originList,
  );
  const summary = { bundleId, origins: originList.length, keys, bytes, sha256 };
  await ctx.auditWrite({
    action: "storageState.export",
    decision: "allow",
    result: { op: "export", ...summary },
  });
  return {
    ...summary,
    cookies: cookies.length,
    ...(warnings.length ? { warnings } : {}),
  };
}

export async function handleStorageStateImport(
  ctx: StorageStateRpcContext,
  args: readonly unknown[],
) {
  const bundleId = args[0];
  if (typeof bundleId !== "string" || bundleId.length === 0)
    invalid("bundleId must be a non-empty string");
  const payload = options(args[1]);
  const requested = ctx.canonicalOrigins(payload.origins);
  const merge = payload.merge === true;
  let loaded;
  try {
    loaded = await ctx.store.load(bundleId);
  } catch (error: any) {
    if (error?.error_code) throw error;
    throw egoError(
      "EGO_INVALID_ARGUMENT",
      "storage state bundle could not be read",
    );
  }
  const validated = validateStorageState(loaded.storage);
  if (!validated.state)
    throw egoError("EGO_INVALID_ARGUMENT", "storage state bundle is invalid");
  const state = requested
    ? filterStorageState(validated.state, requested)
    : validated.state;
  const scope = cookieScope(ctx);
  const cookies = requested
    ? filteredCookies(loaded.cookies, requested)
    : normalizeCookieBundle(loaded.cookies).cookies;
  if (cookies.length)
    await ctx.cdpCall("Storage.setCookies", { cookies, ...scope });
  const byOrigin = await ctx.pageOriginSessions();
  const skipped: string[] = [];
  for (const storage of state.origins) {
    const sessions = byOrigin.get(storage.origin);
    if (!sessions?.length) {
      skipped.push(storage.origin);
      continue;
    }
    for (const id of sessions) {
      for (const kind of ["localStorage", "sessionStorage"] as const) {
        const items = storage[kind];
        if (items) await ctx.writeOriginStorage(id, kind, items, merge);
      }
    }
  }
  const { keys } = redactStorageStateForAudit(state);
  const origins = state.origins.length;
  const { bytes, sha256 } = loaded;
  await ctx.auditWrite({
    action: "storageState.import",
    decision: "allow",
    result: { op: "import", bundleId, origins, keys, bytes, sha256 },
  });
  return { origins, cookies: cookies.length, keys, skipped };
}
