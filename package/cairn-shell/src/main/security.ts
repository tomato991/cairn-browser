import type { Session } from "electron";

const WEB_ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);
const UI_ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

export function isPermissionAllowed(permission: string, opts?: { isInternalUi?: boolean }): boolean {
  const allowlist = opts?.isInternalUi ? UI_ALLOWED_PERMISSIONS : WEB_ALLOWED_PERMISSIONS;
  return allowlist.has(permission);
}

export function installSessionSecurity(sess: Session, opts?: { isInternalUi?: boolean }): void {
  const target = sess as unknown as {
    setPermissionRequestHandler?: (fn: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void) => void;
    setPermissionCheckHandler?: (fn: (wc: unknown, permission: string) => boolean) => void;
    setDevicePermissionHandler?: (fn: () => boolean) => void;
  };
  target.setPermissionRequestHandler?.((_wc, permission, callback) => {
    callback(isPermissionAllowed(permission, opts));
  });
  target.setPermissionCheckHandler?.((_wc, permission) => isPermissionAllowed(permission, opts));
  target.setDevicePermissionHandler?.(() => false);
}

export function isInternalUiNavigationAllowed(url: string): boolean {
  return url.startsWith("cairn-ui://shell/");
}

export function sanitizeOriginForLog(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? origin : "<invalid-url>";
  } catch {
    return "<invalid-url>";
  }
}

export function shouldEnableProcessPerSite(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CAIRN_PROCESS_PER_SITE ?? "1").trim() !== "0";
}
