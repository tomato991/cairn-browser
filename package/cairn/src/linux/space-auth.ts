// Encrypted named-space authentication persistence and origin-scoped storage
// hydration helpers. Plaintext cookies and tokens stay inside the host.

import { createHash } from "node:crypto";
import {
  mergeStorageState,
  originKey,
  validateStorageState,
  type StorageOrigin,
  type StorageState,
} from "../security/storage-state.js";
import {
  StorageStateBundleStore,
  normalizeCookieBundle,
  type CookieRecord,
} from "./cookies.js";

export type StoredCookieRecord = CookieRecord & { sourceHost?: string };

export type ResolvedPersistAuth = { authKey: string; safeName: string };

export type LoadedSpaceAuth = {
  authKey: string;
  safeName: string;
  storage: StorageState;
  cookies: StoredCookieRecord[];
  origins: string[];
  bytes: number;
  sha256: string;
};

export { mergeStorageState };

const VALID_SAFE_SLOT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_PERSIST_AUTH_LENGTH = 256;

function invalidSpaceAuth(message: string): Error & { error_code: string } {
  return Object.assign(new TypeError(message), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  return trimmed.includes(":") && !trimmed.startsWith("[")
    ? `[${trimmed}]`
    : trimmed;
}

function extractSourceHost(raw: {
  sourceHost?: unknown;
  domain?: unknown;
  url?: unknown;
  origin?: unknown;
}): string | undefined {
  if (typeof raw.sourceHost === "string") {
    const trimmed = raw.sourceHost.trim().toLowerCase();
    if (trimmed && !trimmed.startsWith(".")) return trimmed;
  }
  if (typeof raw.domain === "string") {
    const trimmed = raw.domain.trim().toLowerCase();
    if (trimmed && !trimmed.startsWith(".")) return trimmed;
  }
  for (const candidate of [raw.url, raw.origin]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.hostname) return parsed.hostname.toLowerCase();
    } catch {}
  }
  return undefined;
}

/** Map an arbitrary auth key to a deterministic filesystem-safe slot name. */
export function safeSpaceAuthName(authKey: string): string {
  if (typeof authKey !== "string" || authKey.length === 0) {
    throw invalidSpaceAuth("authKey must be a non-empty string");
  }
  if (VALID_SAFE_SLOT.test(authKey)) return authKey;
  const digest = createHash("sha256")
    .update(authKey, "utf8")
    .digest("hex")
    .slice(0, 16);
  const sanitized = authKey
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[-_]+$/g, "")
    .slice(0, 40)
    .replace(/[-_]+$/g, "");
  return `${sanitized || "space"}-${digest}`;
}

/** Resolve `persistAuth` option (`false` / `true` / explicit slot string). */
export function resolvePersistAuthKey(
  spaceName: string,
  persistAuth: unknown,
): ResolvedPersistAuth | undefined {
  if (persistAuth === undefined || persistAuth === false) return undefined;
  if (persistAuth === true) {
    if (
      typeof spaceName !== "string" ||
      spaceName.trim().length === 0 ||
      spaceName.includes("\0")
    ) {
      throw invalidSpaceAuth(
        "spaceName must be a non-empty string when persistAuth is true",
      );
    }
    return {
      authKey: spaceName,
      safeName: safeSpaceAuthName(spaceName),
    };
  }
  if (typeof persistAuth === "string") {
    if (persistAuth.trim().length === 0) {
      throw invalidSpaceAuth("persistAuth must not be empty or whitespace");
    }
    if (persistAuth.length > MAX_PERSIST_AUTH_LENGTH) {
      throw invalidSpaceAuth(
        `persistAuth exceeds ${MAX_PERSIST_AUTH_LENGTH} characters`,
      );
    }
    if (persistAuth.includes("\0")) {
      throw invalidSpaceAuth("persistAuth must not contain null bytes");
    }
    if (persistAuth.includes("/") || persistAuth.includes("\\")) {
      throw invalidSpaceAuth("persistAuth must not contain path separators");
    }
    if (persistAuth === "." || persistAuth.includes("..")) {
      throw invalidSpaceAuth("persistAuth must not contain '..' segments");
    }
    return {
      authKey: persistAuth,
      safeName: safeSpaceAuthName(persistAuth),
    };
  }
  throw invalidSpaceAuth("persistAuth must be a boolean or non-empty string");
}

/**
 * Normalize cookies captured from CDP `Storage.getCookies`, preserving
 * `sourceHost` for `__Host-` cookies whose `domain` is cleared per RFC 6265bis.
 */
export function captureSpaceCookies(rawCookies: unknown): StoredCookieRecord[] {
  if (!Array.isArray(rawCookies)) return [];
  const nowSeconds = Math.floor(Date.now() / 1000);
  const captured: StoredCookieRecord[] = [];
  for (const entry of rawCookies) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as {
      sourceHost?: unknown;
      domain?: unknown;
      url?: unknown;
      origin?: unknown;
    };
    const { cookies } = normalizeCookieBundle([entry], [], nowSeconds);
    if (cookies.length === 0) continue;
    const cookie = cookies[0];
    if (cookie.name.startsWith("__Host-")) {
      const sourceHost = extractSourceHost(raw);
      if (!sourceHost) continue;
      captured.push({ ...cookie, sourceHost });
      continue;
    }
    captured.push(cookie);
  }
  return captured;
}

/**
 * Convert stored cookie records back into CDP `Storage.setCookies` parameters,
 * passing `url: "https://<sourceHost>/"` for `__Host-` cookies.
 */
export function prepareCookiesForRestore(
  cookies: readonly StoredCookieRecord[],
): Array<Record<string, unknown>> {
  if (!Array.isArray(cookies)) return [];
  const nowSeconds = Math.floor(Date.now() / 1000);
  const prepared: Array<Record<string, unknown>> = [];
  for (const cookie of cookies) {
    if (
      !cookie ||
      typeof cookie.name !== "string" ||
      !cookie.name ||
      typeof cookie.value !== "string"
    ) {
      continue;
    }
    const expires = Number(cookie.expires);
    if (Number.isFinite(expires) && expires > 0 && expires < nowSeconds) {
      continue;
    }
    const isHostPrefix = cookie.name.startsWith("__Host-");
    const isSecurePrefix = cookie.name.startsWith("__Secure-");
    const secure = isHostPrefix || isSecurePrefix || cookie.secure === true;
    if (
      cookie.sameSite &&
      String(cookie.sameSite).toLowerCase() === "none" &&
      !secure
    ) {
      continue;
    }
    const path = isHostPrefix ? "/" : String(cookie.path || "/");
    const base: Record<string, unknown> = {
      name: cookie.name,
      value: cookie.value,
      path,
      ...(Number.isFinite(expires) && expires > 0 ? { expires } : {}),
      ...(secure ? { secure: true } : {}),
      ...(cookie.httpOnly === true ? { httpOnly: true } : {}),
      ...(cookie.sameSite ? { sameSite: String(cookie.sameSite) } : {}),
      ...(cookie.partitionKey !== undefined
        ? { partitionKey: cookie.partitionKey }
        : {}),
    };
    if (isHostPrefix) {
      const sourceHost =
        typeof cookie.sourceHost === "string"
          ? cookie.sourceHost.trim().toLowerCase()
          : "";
      if (!sourceHost || sourceHost.startsWith(".")) continue;
      prepared.push({
        ...base,
        url: `https://${formatHostForUrl(sourceHost)}/`,
      });
      continue;
    }
    const domain =
      typeof cookie.domain === "string" ? cookie.domain.trim() : "";
    if (domain) {
      prepared.push({ ...base, domain });
    } else if (
      typeof cookie.sourceHost === "string" &&
      cookie.sourceHost.trim()
    ) {
      prepared.push({
        ...base,
        url: `https://${formatHostForUrl(cookie.sourceHost.trim().toLowerCase())}/`,
      });
    }
  }
  return prepared;
}

/**
 * Build an isolated-world pre-JS script that hydrates top-frame
 * `localStorage` and `sessionStorage` strictly for `originState.origin`.
 */
export function buildOriginHydrationScript(originState: StorageOrigin): string {
  const origin = originKey(originState.origin);
  const localPairs = (originState.localStorage ?? []).map((item) => [
    String(item.name),
    String(item.value),
  ]);
  const sessionPairs = (originState.sessionStorage ?? []).map((item) => [
    String(item.name),
    String(item.value),
  ]);
  return `(() => {
  try {
    if (window !== window.top) return;
    if (window.location.origin !== ${JSON.stringify(origin)}) return;
    const localItems = ${JSON.stringify(localPairs)};
    for (const [key, value] of localItems) window.localStorage.setItem(key, value);
    const sessionItems = ${JSON.stringify(sessionPairs)};
    for (const [key, value] of sessionItems) window.sessionStorage.setItem(key, value);
  } catch {}
})();`;
}

function assertResolvedPersistAuth(resolved: ResolvedPersistAuth): void {
  if (
    !resolved ||
    typeof resolved.authKey !== "string" ||
    resolved.authKey.trim().length === 0 ||
    typeof resolved.safeName !== "string" ||
    !VALID_SAFE_SLOT.test(resolved.safeName) ||
    safeSpaceAuthName(resolved.authKey) !== resolved.safeName
  ) {
    throw invalidSpaceAuth("invalid space auth target");
  }
}

export class SpaceAuthStore {
  readonly directory: string;
  private readonly bundles: StorageStateBundleStore;

  constructor(stateDir: string) {
    this.bundles = new StorageStateBundleStore(stateDir, {
      subdir: "spaces",
      extension: ".state.enc",
      aadPrefix: "space-auth:",
    });
    this.directory = this.bundles.directory;
  }

  file(safeName: string): string {
    if (typeof safeName !== "string" || !VALID_SAFE_SLOT.test(safeName)) {
      throw invalidSpaceAuth("invalid space auth slot");
    }
    return this.bundles.file(safeName);
  }

  async save(
    resolved: ResolvedPersistAuth,
    storage: StorageState,
    cookies: StoredCookieRecord[],
  ): Promise<{ bytes: number; sha256: string }> {
    assertResolvedPersistAuth(resolved);
    const validated = validateStorageState(storage);
    if (!validated.state) {
      throw invalidSpaceAuth("storage state is invalid");
    }
    const capturedCookies = captureSpaceCookies(cookies);
    const origins = validated.state.origins.map((entry) => entry.origin);
    return this.bundles.save(
      resolved.safeName,
      {
        storage: validated.state,
        cookies: capturedCookies,
        authKey: resolved.authKey,
      },
      origins,
      resolved.authKey,
    );
  }

  async load(resolved: ResolvedPersistAuth): Promise<LoadedSpaceAuth | null> {
    assertResolvedPersistAuth(resolved);
    let loaded;
    try {
      loaded = await this.bundles.load(resolved.safeName, resolved.authKey);
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    const validated = validateStorageState(loaded.storage);
    if (!validated.state) {
      throw invalidSpaceAuth("space auth storage state is invalid");
    }
    if (loaded.authKey !== undefined && loaded.authKey !== resolved.authKey) {
      throw invalidSpaceAuth("space auth slot mismatch");
    }
    return {
      authKey: resolved.authKey,
      safeName: resolved.safeName,
      storage: validated.state,
      cookies: captureSpaceCookies(loaded.cookies),
      origins: validated.state.origins.map((entry) => entry.origin),
      bytes: loaded.bytes,
      sha256: loaded.sha256,
    };
  }

  async delete(safeName: string): Promise<void> {
    this.file(safeName);
    await this.bundles.delete(safeName);
  }
}
