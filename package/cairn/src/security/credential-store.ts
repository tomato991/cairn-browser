// Credential store backing `{{cred:service.field}}` references.
//
// Resolution order (fail closed: runtime errors yield null, never throw and
// never log values): env var, secret-tool, AES-256-GCM encrypted file.
// Only the file backend is writable. Invalid service/field/value arguments
// are programming errors and throw TypeError (messages never contain values).

import { execFile } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type CredentialSource = "env" | "secret-tool" | "keychain" | "file";
export type KeychainMode = "auto" | "require" | "off";

export type CredentialStoreOptions = {
  /** Environment to read (default process.env). Also passed to secret-tool. */
  env?: NodeJS.ProcessEnv;
  /** Directory holding credentials.enc and .credkey. */
  stateDir?: string;
  /** Path to secret-tool; null disables it; undefined looks it up on PATH. */
  secretToolBin?: string | null;
  /** secret-tool / security timeout in ms (default 2000). */
  secretToolTimeoutMs?: number;
  /** Path to macOS /usr/bin/security; null disables it; undefined uses /usr/bin/security. */
  securityBin?: string | null;
  /** OS keychain mode for master key: "auto" | "require" | "off". */
  keychain?: KeychainMode;
  /** Target platform override for testing (default process.platform). */
  platform?: NodeJS.Platform;
};

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const MAX_NAME = 64;
const MAX_VALUE = 8192;
const FILE_NAME = "credentials.enc";
const KEY_FILE = ".credkey";
const MAX_FILE_BYTES = 4_000_000;

function checkName(kind: string, v: unknown): asserts v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_NAME) {
    throw new TypeError(
      `invalid credential ${kind}: 1-${MAX_NAME} chars required`,
    );
  }
  if (!NAME_RE.test(v)) {
    throw new TypeError(
      `invalid credential ${kind}: only [A-Za-z0-9._-] allowed`,
    );
  }
}

/**
 * Field names may not contain "." so that the "service.field" entry key is
 * unambiguous (split at the last dot); this matches parseCredentialRef.
 */
function checkRef(service: unknown, field: unknown): void {
  checkName("service", service);
  checkName("field", field);
  if ((field as string).includes(".")) {
    throw new TypeError("invalid credential field: '.' not allowed");
  }
}

function checkValue(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_VALUE
  ) {
    throw new TypeError(
      `invalid credential value: 1-${MAX_VALUE} chars required`,
    );
  }
}

function pickEnv(env: NodeJS.ProcessEnv, suffix: string): string | undefined {
  const cairnKey = `CAIRN_${suffix}`;
  if (Object.hasOwn(env, cairnKey) && env[cairnKey] !== undefined) {
    return env[cairnKey];
  }
  const egoKey = `EGO_${suffix}`;
  if (Object.hasOwn(env, egoKey) && env[egoKey] !== undefined) {
    return env[egoKey];
  }
  return undefined;
}

function checkKeychainOption(keychain: unknown): void {
  if (
    keychain !== undefined &&
    keychain !== "auto" &&
    keychain !== "require" &&
    keychain !== "off"
  ) {
    throw new TypeError(
      'invalid keychain mode: expected "auto", "require", or "off"',
    );
  }
}

function resolveKeychainMode(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
): KeychainMode | null {
  if (o.keychain !== undefined) return o.keychain;
  const raw = pickEnv(env, "CREDENTIAL_KEYCHAIN");
  if (raw === undefined || raw === "") return "auto";
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "auto" ||
    normalized === "require" ||
    normalized === "off"
  ) {
    return normalized;
  }
  return null;
}

export function defaultCredentialDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnvDir = pickEnv(env, "CREDENTIAL_DIR");
  return resolve(
    fromEnvDir !== undefined && fromEnvDir !== ""
      ? fromEnvDir
      : join(
          env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
          "ego-lite",
          "credentials",
        ),
  );
}

const dirOf = (o: CredentialStoreOptions) =>
  resolve(o.stateDir ?? defaultCredentialDir(o.env ?? process.env));

export function credentialEnvName(service: string, field: string): string {
  const up = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `EGO_CRED_${up(service)}_${up(field)}`;
}

// ---- env ----------------------------------------------------------------

function fromEnv(service: string, field: string, env: NodeJS.ProcessEnv) {
  const egoName = credentialEnvName(service, field);
  const cairnName = `CAIRN_${egoName.slice(4)}`;
  const v =
    Object.hasOwn(env, cairnName) && env[cairnName] !== undefined
      ? env[cairnName]
      : Object.hasOwn(env, egoName)
        ? env[egoName]
        : undefined;
  return typeof v === "string" && v.length > 0 && v.length <= MAX_VALUE
    ? v
    : null;
}

// ---- OS keychain (secret-tool / security) -------------------------------

const MASTER_SERVICES = ["cairn-master", "ego-lite-master"] as const;
const MASTER_FIELD = "credkey";
const MACOS_SECURITY_BIN = "/usr/bin/security";

async function findExecutable(candidates: string[]): Promise<string | null> {
  for (const c of candidates) {
    try {
      if (!(await stat(c)).isFile()) continue;
      await access(c, constants.X_OK);
      return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

async function findSecretTool(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (o.secretToolBin === null) return null;
  const candidates =
    typeof o.secretToolBin === "string"
      ? [o.secretToolBin]
      : (env.PATH ?? "")
          .split(":")
          .filter((d) => d && isAbsolute(d))
          .map((d) => join(d, "secret-tool"));
  return findExecutable(candidates);
}

async function findSecurity(o: CredentialStoreOptions): Promise<string | null> {
  if (o.securityBin === null) return null;
  const candidate =
    typeof o.securityBin === "string" ? o.securityBin : MACOS_SECURITY_BIN;
  return findExecutable([candidate]);
}

function runKeychainCmd(
  bin: string,
  args: string[],
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  stdinInput?: string,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((done) => {
    try {
      const child = execFile(
        bin,
        args,
        {
          env,
          timeout: o.secretToolTimeoutMs ?? 2000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
          windowsHide: true,
          encoding: "utf8",
        },
        (err, stdout) => {
          if (err) return done({ ok: false, stdout: "" });
          done({ ok: true, stdout: String(stdout ?? "") });
        },
      );
      child.stdin?.on("error", () => {});
      if (stdinInput !== undefined) {
        child.stdin?.end(stdinInput);
      } else {
        child.stdin?.end();
      }
    } catch {
      done({ ok: false, stdout: "" });
    }
  });
}

async function fromSecretTool(
  service: string,
  field: string,
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const bin = await findSecretTool(o, env);
  if (!bin) return null;
  const res = await runKeychainCmd(
    bin,
    ["lookup", "service", service, "field", field],
    o,
    env,
  );
  if (!res.ok) return null;
  const v = res.stdout.replace(/[\r\n]+$/, "");
  return v.length > 0 && v.length <= MAX_VALUE ? v : null;
}

function shouldSkipLinuxMasterKeychain(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
): boolean {
  return (
    keychainMode === "auto" &&
    !env.DBUS_SESSION_BUS_ADDRESS &&
    o.secretToolBin === undefined
  );
}

type KeychainDriver = {
  findBin: () => Promise<string | null>;
  lookupArgs: (service: string) => string[];
  storeCmd: (b64: string) => { args: string[]; stdin: string };
};

function getKeychainDriver(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
): KeychainDriver | null {
  const platform = o.platform ?? process.platform;
  if (platform === "linux") {
    if (shouldSkipLinuxMasterKeychain(o, env, keychainMode)) return null;
    return {
      findBin: () => findSecretTool(o, env),
      lookupArgs: (svc) => ["lookup", "service", svc, "field", MASTER_FIELD],
      storeCmd: (b64) => ({
        args: [
          "store",
          "--label=Cairn credential master key",
          "service",
          MASTER_SERVICES[0],
          "field",
          MASTER_FIELD,
        ],
        stdin: `${b64}\n`,
      }),
    };
  }
  if (platform === "darwin") {
    return {
      findBin: () => findSecurity(o),
      lookupArgs: (svc) => [
        "find-generic-password",
        "-s",
        svc,
        "-a",
        MASTER_FIELD,
        "-w",
      ],
      // Interactive stdin mode keeps the base64 master key out of process argv.
      storeCmd: (b64) => ({
        args: ["-i"],
        stdin: `add-generic-password -U -s ${MASTER_SERVICES[0]} -a ${MASTER_FIELD} -w ${b64}\n`,
      }),
    };
  }
  return null;
}

async function readMasterKeyFromKeychain(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
): Promise<Buffer | null> {
  const driver = getKeychainDriver(o, env, keychainMode);
  if (!driver) return null;
  const bin = await driver.findBin();
  if (!bin) return null;
  for (const svc of MASTER_SERVICES) {
    const res = await runKeychainCmd(bin, driver.lookupArgs(svc), o, env);
    if (!res.ok) continue;
    const key = decodeKey(res.stdout);
    if (key) return key;
  }
  return null;
}

async function storeMasterKeyInKeychain(
  key: Buffer,
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
): Promise<boolean> {
  const driver = getKeychainDriver(o, env, keychainMode);
  if (!driver) return false;
  const bin = await driver.findBin();
  if (!bin) return false;
  const { args, stdin } = driver.storeCmd(key.toString("base64"));
  const res = await runKeychainCmd(bin, args, o, env, stdin);
  return res.ok;
}

// ---- encrypted file -----------------------------------------------------

type Entry = { iv: string; tag: string; data: string };
type Store = { version: 1; entries: Record<string, Entry> };

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_KEY_CACHE_ENTRIES = 64;
const KEY_CACHE = new Map<string, Promise<Buffer | null>>();

export function clearCredentialKeyCache(): void {
  KEY_CACHE.clear();
}

function decodeKey(text: string | undefined): Buffer | null {
  const t = (text ?? "").trim();
  if (!t || t.length > 64 || !B64.test(t)) return null;
  const b = Buffer.from(t, "base64");
  return b.length === 32 ? b : null;
}

async function readKeyFile(dir: string): Promise<Buffer | null> {
  try {
    return decodeKey(await readFile(join(dir, KEY_FILE), "utf8"));
  } catch {
    return null;
  }
}

function pickEnvKey(
  env: NodeJS.ProcessEnv,
): { name: string; value: string } | null {
  const cairn = Object.hasOwn(env, "CAIRN_CREDENTIAL_KEY")
    ? env.CAIRN_CREDENTIAL_KEY
    : undefined;
  if (cairn !== undefined) {
    return cairn !== "" ? { name: "CAIRN_CREDENTIAL_KEY", value: cairn } : null;
  }
  const ego = Object.hasOwn(env, "EGO_CREDENTIAL_KEY")
    ? env.EGO_CREDENTIAL_KEY
    : undefined;
  if (ego !== undefined && ego !== "") {
    return { name: "EGO_CREDENTIAL_KEY", value: ego };
  }
  return null;
}

function buildKeyCacheKey(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
  dir: string,
): string {
  const platform = o.platform ?? process.platform;
  const secretToolBinKey =
    o.secretToolBin === null
      ? "null"
      : typeof o.secretToolBin === "string"
        ? `bin:${o.secretToolBin}`
        : `path:${env.PATH ?? ""}`;
  const securityBinKey =
    o.securityBin === null
      ? "null"
      : typeof o.securityBin === "string"
        ? `bin:${o.securityBin}`
        : "default";
  const dbusSha256 = createHash("sha256")
    .update(env.DBUS_SESSION_BUS_ADDRESS ?? "", "utf8")
    .digest("hex");
  const envKey = pickEnvKey(env);
  const envKeySha256 = envKey
    ? createHash("sha256").update(envKey.value, "utf8").digest("hex")
    : "";
  return JSON.stringify([
    dir,
    platform,
    keychainMode,
    secretToolBinKey,
    securityBinKey,
    dbusSha256,
    envKeySha256,
  ]);
}

function setCachePromise(
  cacheKey: string,
  promise: Promise<Buffer | null>,
): void {
  if (KEY_CACHE.has(cacheKey)) {
    KEY_CACHE.delete(cacheKey);
  } else if (KEY_CACHE.size >= MAX_KEY_CACHE_ENTRIES) {
    const oldest = KEY_CACHE.keys().next().value;
    if (oldest !== undefined) KEY_CACHE.delete(oldest);
  }
  KEY_CACHE.set(cacheKey, promise);
}

function setCachedKey(cacheKey: string, key: Buffer): void {
  setCachePromise(cacheKey, Promise.resolve(Buffer.from(key)));
}

async function resolveMasterKeyUncached(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  dir: string,
  keychainMode: KeychainMode,
): Promise<Buffer | null> {
  const fromEnvKey = pickEnvKey(env);
  if (fromEnvKey !== null) return decodeKey(fromEnvKey.value);
  if (keychainMode !== "off") {
    const fromKeychain = await readMasterKeyFromKeychain(o, env, keychainMode);
    if (fromKeychain) return fromKeychain;
  }
  if (keychainMode === "require") return null;
  return readKeyFile(dir);
}

async function loadKey(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
): Promise<Buffer | null> {
  const dir = dirOf(o);
  const cacheKey = buildKeyCacheKey(o, env, keychainMode, dir);
  const cached = KEY_CACHE.get(cacheKey);
  if (cached) {
    KEY_CACHE.delete(cacheKey);
    KEY_CACHE.set(cacheKey, cached);
    return cached;
  }
  const promise = resolveMasterKeyUncached(o, env, dir, keychainMode).then(
    (k) => {
      if (!k && KEY_CACHE.get(cacheKey) === promise) {
        KEY_CACHE.delete(cacheKey);
      }
      return k;
    },
    (err) => {
      if (KEY_CACHE.get(cacheKey) === promise) {
        KEY_CACHE.delete(cacheKey);
      }
      throw err;
    },
  );
  setCachePromise(cacheKey, promise);
  return promise;
}

function isEntry(e: unknown): e is Entry {
  const x = e as Entry;
  return (
    !!x &&
    typeof x === "object" &&
    typeof x.iv === "string" &&
    typeof x.tag === "string" &&
    typeof x.data === "string"
  );
}

/** Returns the parsed store, null if absent, throws on corrupt content. */
async function readStore(dir: string): Promise<Store | null> {
  let text: string;
  try {
    const path = join(dir, FILE_NAME);
    if ((await stat(path)).size > MAX_FILE_BYTES)
      throw new Error("credential file too large");
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error("credential file unreadable");
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("credential file corrupt");
  }
  if (
    !parsed ||
    parsed.version !== 1 ||
    !parsed.entries ||
    typeof parsed.entries !== "object" ||
    Array.isArray(parsed.entries)
  ) {
    throw new Error("credential file corrupt");
  }
  return parsed as Store;
}

const entryName = (service: string, field: string) => `${service}.${field}`;

function decrypt(entry: Entry, key: Buffer, name: string): string | null {
  try {
    if (!isEntry(entry)) return null;
    const iv = Buffer.from(entry.iv, "base64");
    const tag = Buffer.from(entry.tag, "base64");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(Buffer.from(name, "utf8")); // binds ciphertext to its entry name
    d.setAuthTag(tag);
    const out = Buffer.concat([
      d.update(Buffer.from(entry.data, "base64")),
      d.final(),
    ]);
    const v = out.toString("utf8");
    return v.length > 0 && v.length <= MAX_VALUE ? v : null;
  } catch {
    return null;
  }
}

function encrypt(value: string, key: Buffer, name: string): Entry {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(name, "utf8"));
  const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return {
    iv: iv.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

async function fromFile(
  service: string,
  field: string,
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  keychainMode: KeychainMode,
): Promise<string | null> {
  try {
    const store = await readStore(dirOf(o));
    if (!store) return null;
    const name = entryName(service, field);
    if (!Object.hasOwn(store.entries, name)) return null;
    const key = await loadKey(o, env, keychainMode);
    if (!key) return null;
    return decrypt(store.entries[name], key, name);
  } catch {
    return null;
  }
}

async function writeFileAtomic(dir: string, file: string, text: string) {
  const tmp = join(dir, `.${file}.${randomBytes(6).toString("hex")}.tmp`);
  const fh = await open(tmp, "wx", 0o600);
  try {
    await fh.chmod(0o600);
    await fh.writeFile(text, "utf8");
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await fh.close();
  try {
    await rename(tmp, join(dir, file));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

async function ensureKey(
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
  dir: string,
  keychainMode: KeychainMode,
): Promise<Buffer> {
  const envKey = pickEnvKey(env);
  if (envKey !== null) {
    const k = decodeKey(envKey.value);
    if (!k) throw new Error(`${envKey.name} must be base64 of 32 bytes`);
    return k;
  }
  const cacheKey = buildKeyCacheKey(o, env, keychainMode, dir);
  const cachedPromise = KEY_CACHE.get(cacheKey);
  if (cachedPromise) {
    const cached = await cachedPromise.catch(() => null);
    if (cached) {
      KEY_CACHE.delete(cacheKey);
      KEY_CACHE.set(cacheKey, cachedPromise);
      return cached;
    }
  }
  if (keychainMode !== "off") {
    const fromKeychain = await readMasterKeyFromKeychain(o, env, keychainMode);
    if (fromKeychain) {
      setCachedKey(cacheKey, fromKeychain);
      return fromKeychain;
    }
  }
  if (keychainMode === "require") {
    const fresh = randomBytes(32);
    const stored = await storeMasterKeyInKeychain(fresh, o, env, keychainMode);
    if (!stored) {
      if (KEY_CACHE.get(cacheKey) === cachedPromise) {
        KEY_CACHE.delete(cacheKey);
      }
      throw new Error("OS keychain required but unavailable");
    }
    setCachedKey(cacheKey, fresh);
    return fresh;
  }
  const existing = await readKeyFile(dir);
  if (existing) {
    setCachedKey(cacheKey, existing);
    return existing;
  }
  try {
    await stat(join(dir, KEY_FILE));
    throw new Error("credential key file invalid"); // exists but unusable: never overwrite
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
  const fresh = randomBytes(32);
  if (keychainMode === "auto") {
    const stored = await storeMasterKeyInKeychain(fresh, o, env, keychainMode);
    if (stored) {
      setCachedKey(cacheKey, fresh);
      return fresh;
    }
  }
  try {
    const fh = await open(join(dir, KEY_FILE), "wx", 0o600);
    try {
      await fh.chmod(0o600);
      await fh.writeFile(fresh.toString("base64"), "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    setCachedKey(cacheKey, fresh);
    return fresh;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") {
      const raced = await readKeyFile(dir); // another writer created it first
      if (raced) {
        setCachedKey(cacheKey, raced);
        return raced;
      }
    }
    throw new Error("credential key unavailable");
  }
}

// ---- public API ---------------------------------------------------------

async function resolveWithSource(
  service: string,
  field: string,
  o: CredentialStoreOptions,
): Promise<{ value: string; source: CredentialSource } | null> {
  checkRef(service, field);
  checkKeychainOption(o.keychain);
  try {
    const env = o.env ?? process.env;
    const keychainMode = resolveKeychainMode(o, env);
    if (keychainMode === null) return null;
    const e = fromEnv(service, field, env);
    if (e !== null) return { value: e, source: "env" };
    if (keychainMode !== "off" && o.secretToolBin !== null) {
      const s = await fromSecretTool(service, field, o, env);
      if (s !== null) return { value: s, source: "secret-tool" };
    }
    const f = await fromFile(service, field, o, env, keychainMode);
    if (f !== null) return { value: f, source: "file" };
  } catch {
    /* fail closed */
  }
  return null;
}

/** Resolves a credential value, or null when unavailable or on any runtime error. */
export async function resolveCredential(
  service: string,
  field: string,
  opts: CredentialStoreOptions = {},
): Promise<string | null> {
  return (await resolveWithSource(service, field, opts))?.value ?? null;
}

/** Which backend would supply the credential; never exposes the value. */
export async function getCredentialSource(
  service: string,
  field: string,
  opts: CredentialStoreOptions = {},
): Promise<CredentialSource | null> {
  return (await resolveWithSource(service, field, opts))?.source ?? null;
}

/** Writes (or replaces) a credential in the encrypted file. */
export async function setCredential(
  service: string,
  field: string,
  value: string,
  opts: CredentialStoreOptions = {},
): Promise<void> {
  checkRef(service, field);
  checkKeychainOption(opts.keychain);
  checkValue(value);
  const env = opts.env ?? process.env;
  const keychainMode = resolveKeychainMode(opts, env);
  if (keychainMode === null) {
    throw new Error("invalid credential keychain mode");
  }
  const dir = dirOf(opts);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const key = await ensureKey(opts, env, dir, keychainMode);
  // Corrupt/unknown-version files are never overwritten (would destroy other entries).
  const store = (await readStore(dir)) ?? { version: 1 as const, entries: {} };
  const name = entryName(service, field);
  const entries: Record<string, Entry> = Object.create(null);
  for (const k of Object.keys(store.entries)) entries[k] = store.entries[k];
  entries[name] = encrypt(value, key, name);
  await writeFileAtomic(
    dir,
    FILE_NAME,
    JSON.stringify({ version: 1, entries }),
  );
}

/** Lists names stored in the encrypted file. Reads no key and decrypts nothing. */
export async function listCredentialNames(
  opts: CredentialStoreOptions = {},
): Promise<Array<{ service: string; field: string }>> {
  try {
    const store = await readStore(dirOf(opts));
    if (!store) return [];
    const out: Array<{ service: string; field: string }> = [];
    for (const k of Object.keys(store.entries)) {
      const dot = k.lastIndexOf(".");
      if (dot <= 0 || dot === k.length - 1) continue;
      const service = k.slice(0, dot);
      const field = k.slice(dot + 1);
      try {
        checkRef(service, field);
      } catch {
        continue;
      }
      out.push({ service, field });
    }
    return out.sort((a, b) =>
      (a.service + "." + a.field).localeCompare(b.service + "." + b.field),
    );
  } catch {
    return [];
  }
}
