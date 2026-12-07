// Encrypted cookie bundles. The agent only ever sees an opaque bundle id;
// plaintext cookies stay inside the host and are injected with Storage.setCookies.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

export type CookieRecord = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  partitionKey?: unknown;
};

const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const MAX_STORAGE_BUNDLE_BYTES = 8 * 1024 * 1024;
const BUNDLE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export async function loadOrCreateKey(keyFile: string): Promise<Buffer> {
  const configured = process.env.EGO_COOKIE_KEY;
  if (configured) {
    const raw = Buffer.from(configured, "base64");
    if (raw.length === 32) return raw;
    const hex = Buffer.from(configured, "hex");
    if (hex.length === 32) return hex;
  }
  try {
    const info = await lstat(keyFile);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw Object.assign(new Error("cookie key is invalid"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    }
    const raw = await readFile(keyFile);
    if (raw.length === 32) return raw;
  } catch (error: any) {
    if (error?.error_code) throw error;
  }
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
  const raw = randomBytes(32);
  await writeFile(keyFile, raw, { mode: 0o600, flag: "wx" }).catch(
    async (error: any) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await chmod(keyFile, 0o600).catch(() => {});
  const info = await lstat(keyFile);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw Object.assign(new Error("cookie key is invalid"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  }
  const stored = await readFile(keyFile);
  if (stored.length !== 32) throw new Error("cookie key is invalid");
  return stored;
}

export type NormalizeCookieOptions = {
  strictHostPrefix?: boolean;
};

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function domainAllowed(domain: string, whitelist: string[]): boolean {
  if (!whitelist.length) return true;
  const host = stripBrackets(domain.replace(/^\./, "").toLowerCase());
  return whitelist.some((allowed) => {
    const item = stripBrackets(allowed.replace(/^\./, "").toLowerCase());
    return host === item || host.endsWith(`.${item}`);
  });
}

function isLoopbackHost(host: string): boolean {
  const normalized = stripBrackets(host.toLowerCase());
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

function exactHostAllowed(domain: string, whitelist: string[]): boolean {
  if (!whitelist.length) return true;
  const host = stripBrackets(domain.toLowerCase());
  if (!host || host.startsWith(".")) return false;
  return whitelist.some((allowed) => {
    const item = stripBrackets(allowed.replace(/^\./, "").toLowerCase());
    return host === item;
  });
}

function extractCookieHosts(
  raw: {
    domain?: unknown;
    url?: unknown;
    origin?: unknown;
  },
  requireSecureUrl = false,
): { hosts: string[]; invalidUrl: boolean } {
  const hosts: string[] = [];
  let invalidUrl = false;
  if (typeof raw.domain === "string" && raw.domain.trim()) {
    hosts.push(raw.domain.trim());
  }
  for (const candidate of [raw.url, raw.origin]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      const secureProtocolOk =
        !requireSecureUrl ||
        parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
      if (parsed.hostname && secureProtocolOk) hosts.push(parsed.hostname);
      else invalidUrl = true;
    } catch {
      invalidUrl = true;
    }
  }
  return { hosts, invalidUrl };
}

/** Apply browser cookie-prefix rules and drop unusable/expired cookies. */
export function normalizeCookieBundle(
  input: unknown,
  domains: string[] = [],
  nowSeconds = Math.floor(Date.now() / 1000),
  options?: NormalizeCookieOptions,
): { cookies: CookieRecord[]; dropped: number } {
  const list = Array.isArray(input) ? input : [];
  const cookies: CookieRecord[] = [];
  const strictHostPrefix = options?.strictHostPrefix === true;
  let dropped = 0;
  for (const raw of list) {
    const cookie = raw as Partial<CookieRecord> & {
      url?: unknown;
      origin?: unknown;
    };
    if (
      !cookie ||
      typeof cookie.name !== "string" ||
      !cookie.name ||
      typeof cookie.value !== "string"
    ) {
      dropped += 1;
      continue;
    }
    const name = cookie.name;
    let domain = String(cookie.domain ?? "");
    let path = String(cookie.path ?? "/");
    let secure = cookie.secure === true;
    const expires = Number(cookie.expires);
    if (Number.isFinite(expires) && expires > 0 && expires < nowSeconds) {
      dropped += 1;
      continue;
    }
    if (
      cookie.sameSite &&
      String(cookie.sameSite).toLowerCase() === "none" &&
      !secure
    ) {
      dropped += 1;
      continue;
    }
    const isHostPrefix = name.startsWith("__Host-");
    const rawDomainTrimmed =
      typeof cookie.domain === "string" ? cookie.domain.trim() : "";
    const sourceInfo = isHostPrefix
      ? extractCookieHosts(cookie, strictHostPrefix)
      : undefined;
    if (isHostPrefix) {
      secure = true;
      path = "/";
      domain = "";
    } else if (name.startsWith("__Secure-")) {
      secure = true;
    }
    if (strictHostPrefix && domains.length > 0) {
      if (isHostPrefix) {
        if (
          rawDomainTrimmed.startsWith(".") ||
          sourceInfo!.invalidUrl ||
          sourceInfo!.hosts.length === 0 ||
          !sourceInfo!.hosts.every((host) => exactHostAllowed(host, domains))
        ) {
          dropped += 1;
          continue;
        }
      } else if (!domain || !domainAllowed(domain, domains)) {
        dropped += 1;
        continue;
      }
    } else if (domain && !domainAllowed(domain, domains)) {
      dropped += 1;
      continue;
    }
    cookies.push({
      name,
      value: cookie.value,
      domain,
      path,
      ...(Number.isFinite(expires) && expires > 0 ? { expires } : {}),
      ...(secure ? { secure: true } : {}),
      ...(cookie.httpOnly === true ? { httpOnly: true } : {}),
      ...(cookie.sameSite ? { sameSite: String(cookie.sameSite) } : {}),
      ...(cookie.partitionKey !== undefined
        ? { partitionKey: cookie.partitionKey }
        : {}),
    });
  }
  return { cookies, dropped };
}

type Envelope = {
  v: 1;
  iv: string;
  tag: string;
  data: string;
  domains: string[];
  account?: string;
  origin?: string;
  savedAt: number;
};

export class CookieBundleStore {
  readonly directory: string;
  readonly keyFile: string;
  private key?: Buffer;

  constructor(stateDir: string) {
    this.directory = join(stateDir, "cookies");
    this.keyFile = join(stateDir, ".key");
  }

  private async loadKey(): Promise<Buffer> {
    return (this.key ??= await loadOrCreateKey(this.keyFile));
  }

  file(bundleId: string): string {
    if (!BUNDLE_ID.test(bundleId))
      throw Object.assign(new Error("invalid bundle id"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    return join(this.directory, `${bundleId}.bin`);
  }

  async save(
    bundleId: string,
    cookies: CookieRecord[],
    meta: { domains?: string[]; account?: string; origin?: string } = {},
  ): Promise<void> {
    const key = await this.loadKey();
    const domains = (meta.domains ?? []).map((item) => String(item));
    const envelope: Envelope = {
      v: 1,
      iv: "",
      tag: "",
      data: "",
      domains,
      ...(meta.account ? { account: String(meta.account) } : {}),
      ...(meta.origin ? { origin: String(meta.origin) } : {}),
      savedAt: Date.now(),
    };
    const payload = JSON.stringify({
      cookies,
      account: meta.account,
      origin: meta.origin,
    });
    const aad = Buffer.from(
      `${bundleId}|${domains.join(",")}|${meta.account ?? ""}|${meta.origin ?? ""}`,
    );
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([
      cipher.update(payload, "utf8"),
      cipher.final(),
    ]);
    envelope.iv = iv.toString("base64");
    envelope.tag = cipher.getAuthTag().toString("base64");
    envelope.data = data.toString("base64");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = this.file(bundleId);
    await writeFile(path, JSON.stringify(envelope), { mode: 0o600 });
    await chmod(path, 0o600).catch(() => {});
  }

  async load(bundleId: string): Promise<{
    cookies: CookieRecord[];
    domains: string[];
    account?: string;
    origin?: string;
  }> {
    const path = this.file(bundleId);
    const raw = await readFile(path);
    if (raw.length > MAX_BUNDLE_BYTES)
      throw new Error("cookie bundle is too large");
    const envelope = JSON.parse(raw.toString("utf8")) as Envelope;
    if (envelope.v !== 1 || !envelope.iv || !envelope.tag || !envelope.data)
      throw new Error("cookie bundle is invalid");
    const key = await this.loadKey();
    const aad = Buffer.from(
      `${bundleId}|${(envelope.domains ?? []).join(",")}|${envelope.account ?? ""}|${envelope.origin ?? ""}`,
    );
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64"),
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const payload = JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(envelope.data, "base64")),
        decipher.final(),
      ]).toString("utf8"),
    );
    return {
      cookies: Array.isArray(payload.cookies) ? payload.cookies : [],
      domains: envelope.domains ?? [],
      ...(payload.account ? { account: payload.account } : {}),
      ...(payload.origin ? { origin: payload.origin } : {}),
    };
  }

  async delete(bundleId: string): Promise<void> {
    await unlink(this.file(bundleId)).catch(() => {});
  }
}

export type StorageBundlePayload = {
  storage: unknown;
  cookies: CookieRecord[];
  authKey?: string;
};

export type StorageStateBundleStoreOptions = {
  subdir?: string;
  extension?: string;
  aadPrefix?: string;
};

type StorageEnvelope = {
  v: 1;
  iv: string;
  tag: string;
  data: string;
  origins: string[];
  savedAt: number;
};

async function assertRegularOrMissing(
  targetPath: string,
  message: string,
  allowMissing: boolean,
): Promise<Stats | null> {
  let info: Stats;
  try {
    info = await lstat(targetPath);
  } catch (error: any) {
    if (allowMissing && error?.code === "ENOENT") return null;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw Object.assign(new Error(message), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  }
  return info;
}

async function ensurePrivateDirectory(dir: string): Promise<void> {
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw Object.assign(new Error("storage directory is invalid"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const created = await lstat(dir);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw Object.assign(new Error("storage directory is invalid"), {
      error_code: "EGO_INVALID_ARGUMENT",
    });
  }
  await chmod(dir, 0o700).catch(() => {});
}

/**
 * Encrypted authentication-state bundles: cookies plus per-origin web storage.
 * Same key file as cookie bundles, but a separate directory, AAD bound to the
 * bundle id and origin list, and a larger size cap for localStorage.
 */
export class StorageStateBundleStore {
  readonly directory: string;
  readonly keyFile: string;
  private readonly extension: string;
  private readonly aadPrefix: string;
  private key?: Buffer;

  constructor(stateDir: string, options: StorageStateBundleStoreOptions = {}) {
    this.directory = join(stateDir, options.subdir ?? "storage");
    this.keyFile = join(stateDir, ".key");
    this.extension = options.extension ?? ".bin";
    this.aadPrefix = options.aadPrefix ?? "";
  }

  private async loadKey(): Promise<Buffer> {
    if (process.env.EGO_COOKIE_KEY) return loadOrCreateKey(this.keyFile);
    return (this.key ??= await loadOrCreateKey(this.keyFile));
  }

  private buildAad(
    bundleId: string,
    origins: readonly string[],
    aadExtra?: string,
  ): Buffer {
    const base = `${this.aadPrefix}${bundleId}|${origins.map(String).join(",")}`;
    return Buffer.from(aadExtra !== undefined ? `${base}|${aadExtra}` : base);
  }

  file(bundleId: string): string {
    if (!BUNDLE_ID.test(bundleId))
      throw Object.assign(new Error("invalid bundle id"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    return join(this.directory, `${bundleId}${this.extension}`);
  }

  async save(
    bundleId: string,
    payload: StorageBundlePayload,
    origins: string[],
    aadExtra?: string,
  ): Promise<{ bytes: number; sha256: string }> {
    const key = await this.loadKey();
    const envelope: StorageEnvelope = {
      v: 1,
      iv: "",
      tag: "",
      data: "",
      origins,
      savedAt: Date.now(),
    };
    const aad = this.buildAad(bundleId, origins, aadExtra);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([
      cipher.update(JSON.stringify(payload), "utf8"),
      cipher.final(),
    ]);
    envelope.iv = iv.toString("base64");
    envelope.tag = cipher.getAuthTag().toString("base64");
    envelope.data = data.toString("base64");
    await ensurePrivateDirectory(this.directory);
    const path = this.file(bundleId);
    await assertRegularOrMissing(
      path,
      "storage bundle path is not a regular file",
      true,
    );
    const bytes = Buffer.from(JSON.stringify(envelope), "utf8");
    if (bytes.length > MAX_STORAGE_BUNDLE_BYTES)
      throw Object.assign(new Error("storage bundle is too large"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    return {
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }

  async load(
    bundleId: string,
    aadExtra?: string,
  ): Promise<{
    storage: unknown;
    cookies: CookieRecord[];
    authKey?: string;
    origins: string[];
    bytes: number;
    sha256: string;
  }> {
    const path = this.file(bundleId);
    const info = await assertRegularOrMissing(
      path,
      "storage bundle path is not a regular file",
      false,
    );
    if (info && info.size > MAX_STORAGE_BUNDLE_BYTES)
      throw Object.assign(new Error("storage bundle is too large"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    const raw = await readFile(path);
    if (raw.length > MAX_STORAGE_BUNDLE_BYTES)
      throw Object.assign(new Error("storage bundle is too large"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    let envelope: StorageEnvelope;
    try {
      envelope = JSON.parse(raw.toString("utf8")) as StorageEnvelope;
    } catch {
      throw Object.assign(new Error("storage bundle is invalid"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    }
    if (
      !envelope ||
      envelope.v !== 1 ||
      !envelope.iv ||
      !envelope.tag ||
      !envelope.data ||
      !Array.isArray(envelope.origins)
    )
      throw Object.assign(new Error("storage bundle is invalid"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    const key = await this.loadKey();
    const aad = this.buildAad(bundleId, envelope.origins, aadExtra);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64"),
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    let payload: any;
    try {
      payload = JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(envelope.data, "base64")),
          decipher.final(),
        ]).toString("utf8"),
      );
    } catch {
      throw Object.assign(new Error("storage bundle could not be decrypted"), {
        error_code: "EGO_INVALID_ARGUMENT",
      });
    }
    return {
      storage: payload?.storage,
      cookies: Array.isArray(payload?.cookies) ? payload.cookies : [],
      ...(typeof payload?.authKey === "string"
        ? { authKey: payload.authKey }
        : {}),
      origins: envelope.origins.map(String),
      bytes: raw.length,
      sha256: createHash("sha256").update(raw).digest("hex"),
    };
  }

  async delete(bundleId: string): Promise<void> {
    const path = this.file(bundleId);
    const info = await assertRegularOrMissing(
      path,
      "storage bundle path is not a regular file",
      true,
    );
    if (!info) return;
    await unlink(path).catch((error: any) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}
