// Extracted from linux/host.ts (MIT); see NOTICE.
import type { AuditLog } from "../security/audit.js";
import type { SecurityPolicy } from "../security/policy.js";
import type { CdpCall } from "./bridge.js";
import { normalizeCookieBundle } from "./cookies.js";
import { egoError, invalid, type TaskSpace } from "./task-spaces.js";

type SessionSpace = Pick<TaskSpace, "isolation" | "browserContextId">;

export interface SessionStateRpcContext {
  policyTier: SecurityPolicy["tier"];
  space(): SessionSpace;
  cdpCall: CdpCall;
  targets(): Promise<{ type: string; targetId: string }[]>;
  touchTab(targetId: string): void;
  attachAx(targetId: string): Promise<string>;
  auditWrite: AuditLog["write"];
}

function cookieScope({ isolation, browserContextId }: SessionSpace) {
  return isolation === "ephemeral" ? { browserContextId } : {};
}

export async function handleSessionStateHydrate(
  ctx: SessionStateRpcContext,
  args: readonly unknown[],
) {
  if (ctx.policyTier === "strict")
    throw egoError(
      "EGO_POLICY_DENIED",
      "session state hydration is denied by strict security policy",
    );
  const payload = (args[0] ?? {}) as Record<string, unknown>;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    invalid("session state hydration payload must be an object");
  let url: URL;
  try {
    url = new URL(String(payload.url ?? ""));
  } catch {
    throw egoError("EGO_INVALID_ARGUMENT", "invalid hydration url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw egoError(
      "EGO_INVALID_ARGUMENT",
      "hydration url must use http: or https:",
    );
  const space = ctx.space();
  const raw = Array.isArray(payload.cookies) ? payload.cookies : [];
  const cookies = normalizeCookieBundle(raw, [url.hostname]).cookies.flatMap(
    (c) => {
      if (c.secure && url.protocol !== "https:") return [];
      const domain = c.domain.trim();
      const path = c.path || "/";
      const { expires, sameSite } = c;
      const hostOnly = !domain || domain === url.hostname;
      return {
        name: c.name,
        value: c.value,
        path,
        ...(hostOnly ? { url: url.origin + path } : { domain }),
        ...(typeof expires === "number" && expires > 0 ? { expires } : {}),
        ...(c.secure ? { secure: true } : {}),
        ...(c.httpOnly ? { httpOnly: true } : {}),
        ...(sameSite === "Strict" || sameSite === "Lax" || sameSite === "None"
          ? { sameSite }
          : {}),
      };
    },
  );
  if (cookies.length)
    await ctx.cdpCall("Storage.setCookies", { cookies, ...cookieScope(space) });
  let preJsIdentifier: string | undefined;
  let resolvedTargetId: string | undefined;
  const source =
    typeof payload.preJsSource === "string" ? payload.preJsSource : "";
  if (source) {
    if (source.length > 256 * 1024)
      throw egoError(
        "EGO_INVALID_ARGUMENT",
        "preJsSource exceeds 256 KiB limit",
      );
    const tabs = (await ctx.targets()).filter((t) => t.type === "page");
    const chosen =
      (typeof payload.targetId === "string" && payload.targetId
        ? tabs.find((t) => t.targetId === payload.targetId)
        : undefined) ?? tabs[0];
    if (chosen?.targetId) {
      resolvedTargetId = String(chosen.targetId);
      ctx.touchTab(resolvedTargetId);
      const sessionId = await ctx.attachAx(resolvedTargetId);
      const added = await ctx.cdpCall(
        "Page.addScriptToEvaluateOnNewDocument",
        { source },
        sessionId,
      );
      if (typeof added?.identifier === "string" && added.identifier)
        preJsIdentifier = added.identifier;
    }
  }
  await ctx.auditWrite({
    action: "sessionState.hydrate",
    decision: "allow",
    result: {
      origin: url.origin,
      cookies: cookies.length,
      preJsInjected: Boolean(preJsIdentifier),
    },
  });
  return {
    ok: true,
    cookiesSet: cookies.length,
    ...(preJsIdentifier ? { preJsIdentifier } : {}),
    ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
  };
}

export async function handleSessionStateCleanup(
  ctx: SessionStateRpcContext,
  args: readonly unknown[],
) {
  const payload = (args[0] ?? {}) as Record<string, unknown>;
  const identifier =
    typeof payload.identifier === "string" ? payload.identifier : "";
  const targetId = typeof payload.targetId === "string" ? payload.targetId : "";
  if (!identifier || !targetId) return { cleaned: false };
  try {
    const sessionId = await ctx.attachAx(targetId);
    await ctx.cdpCall(
      "Page.removeScriptToEvaluateOnNewDocument",
      { identifier },
      sessionId,
    );
    return { cleaned: true };
  } catch {
    return { cleaned: false };
  }
}

export async function handleSessionStateReadCookies(
  ctx: SessionStateRpcContext,
) {
  if (ctx.policyTier === "strict")
    throw egoError(
      "EGO_POLICY_DENIED",
      "cookie read is denied by strict security policy",
    );
  const scope = cookieScope(ctx.space());
  const result = await ctx.cdpCall("Storage.getCookies", scope);
  return normalizeCookieBundle(result?.cookies ?? []);
}
