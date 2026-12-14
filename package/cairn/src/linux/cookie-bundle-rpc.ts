// Extracted from linux/host.ts (MIT); see NOTICE.
import { randomUUID } from "node:crypto";
import type { CdpCall } from "./bridge.js";
import { normalizeCookieBundle, type CookieBundleStore } from "./cookies.js";
import { accountKey } from "./locks.js";
import { egoError, type TaskSpace } from "./task-spaces.js";

interface CookieBundleRpcContext {
  store?: Pick<CookieBundleStore, "save" | "delete">;
  space(id?: number): Pick<TaskSpace, "isolation" | "browserContextId">;
  cdpCall: CdpCall;
}

function resolveBundleId(id: unknown) {
  return typeof id === "string" && id ? id : randomUUID();
}

export async function handleCookieBundleRpc(
  ctx: CookieBundleRpcContext,
  method: "cookieBundleImport" | "cookieBundleExport" | "cookieBundleDelete",
  args: readonly unknown[],
) {
  if (method === "cookieBundleDelete") {
    await ctx.store?.delete(String(args[0] ?? ""));
    return { deleted: true };
  }
  if (method === "cookieBundleImport" && process.env.EGO_COOKIE_BUNDLE === "0")
    throw egoError("EGO_POLICY_DENIED", "cookie bundles are disabled");
  if (!ctx.store)
    throw egoError(
      "EGO_COOKIE_INJECT_FAILED",
      "cookie bundles are unavailable",
    );
  const payload = (args[0] ?? {}) as {
    bundleId?: unknown;
    spaceId?: number;
    domains?: string[];
    cookies?: unknown;
    account?: string;
    origin?: string;
  };
  if (method === "cookieBundleExport") {
    const space = ctx.space(payload.spaceId);
    const result = await ctx.cdpCall("Storage.getCookies", {
      ...(space.isolation === "ephemeral"
        ? { browserContextId: space.browserContextId }
        : {}),
    });
    const bundleId = resolveBundleId(payload.bundleId);
    const { cookies, dropped } = normalizeCookieBundle(result.cookies ?? []);
    await ctx.store.save(bundleId, cookies, { domains: payload.domains ?? [] });
    return { bundleId, count: cookies.length, dropped };
  }
  const bundleId = resolveBundleId(payload.bundleId);
  const domains = Array.isArray(payload.domains)
    ? payload.domains.map(String)
    : [];
  const { cookies, dropped } = normalizeCookieBundle(payload.cookies, domains);
  await ctx.store.save(bundleId, cookies, {
    domains,
    ...(payload.account ? { account: String(payload.account) } : {}),
    ...(payload.origin ? { origin: String(payload.origin) } : {}),
  });
  return {
    bundleId,
    count: cookies.length,
    dropped,
    ...(payload.account
      ? { accountHash: accountKey(payload.origin ?? "", payload.account) }
      : {}),
  };
}
