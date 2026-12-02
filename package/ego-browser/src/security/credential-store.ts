// Credential store backing `{{cred:service.field}}` references.
//
// Resolution order (fail closed: runtime errors yield null, never throw and
// never log values): env var, secret-tool, AES-256-GCM encrypted file.
// Only the file backend is writable. Invalid service/field/value arguments
// are programming errors and throw TypeError (messages never contain values).

import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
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

export type CredentialSource = "env" | "secret-tool" | "file";

export type CredentialStoreOptions = {
  /** Environment to read (default process.env). Also passed to secret-tool. */
  env?: NodeJS.ProcessEnv;
  /** Directory holding credentials.enc and .credkey. */
  stateDir?: string;
  /** Path to secret-tool; null disables it; undefined looks it up on PATH. */
  secretToolBin?: string | null;
  /** secret-tool timeout in ms (default 2000). */
  secretToolTimeoutMs?: number;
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

export function defaultCredentialDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolve(
    env.EGO_CREDENTIAL_DIR ??
      join(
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
  const name = credentialEnvName(service, field);
  const v = Object.hasOwn(env, name) ? env[name] : undefined;
  return typeof v === "string" && v.length > 0 && v.length <= MAX_VALUE
    ? v
    : null;
}

// ---- secret-tool --------------------------------------------------------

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

async function fromSecretTool(
  service: string,
  field: string,
  o: CredentialStoreOptions,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const bin = await findSecretTool(o, env);
  if (!bin) return null;
  return new Promise((done) => {
    try {
      const child = execFile(
        bin,
        ["lookup", "service", service, "field", field],
        {
          env,
          timeout: o.secretToolTimeoutMs ?? 2000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
          windowsHide: true,
          encoding: "utf8",
        },
        (err, stdout) => {
          if (err) return done(null);
          const v = String(stdout).replace(/[\r\n]+$/, "");
          done(v.length > 0 && v.length <= MAX_VALUE ? v : null);
        },
      );
      child.stdin?.end();
    } catch {
      done(null);
    }
  });
}

// ---- encrypted file -----------------------------------------------------

type Entry = { iv: string; tag: string; data: string };
type Store = { version: 1; entries: Record<string, Entry> };

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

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

async function loadKey(o: CredentialStoreOptions, env: NodeJS.ProcessEnv) {
  const fromEnvKey = env.EGO_CREDENTIAL_KEY;
  if (fromEnvKey !== undefined && fromEnvKey !== "")
    return decodeKey(fromEnvKey);
  return readKeyFile(dirOf(o));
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
): Promise<string | null> {
  try {
    const store = await readStore(dirOf(o));
    if (!store) return null;
    const name = entryName(service, field);
    if (!Object.hasOwn(store.entries, name)) return null;
    const key = await loadKey(o, env);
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
) {
  const envKey = env.EGO_CREDENTIAL_KEY;
  if (envKey !== undefined && envKey !== "") {
    const k = decodeKey(envKey);
    if (!k) throw new Error("EGO_CREDENTIAL_KEY must be base64 of 32 bytes");
    return k;
  }
  const existing = await readKeyFile(dir);
  if (existing) return existing;
  try {
    await stat(join(dir, KEY_FILE));
    throw new Error("credential key file invalid"); // exists but unusable: never overwrite
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
  const fresh = randomBytes(32);
  try {
    const fh = await open(join(dir, KEY_FILE), "wx", 0o600);
    try {
      await fh.chmod(0o600);
      await fh.writeFile(fresh.toString("base64"), "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    return fresh;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") {
      const raced = await readKeyFile(dir); // another writer created it first
      if (raced) return raced;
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
  try {
    const env = o.env ?? process.env;
    const e = fromEnv(service, field, env);
    if (e !== null) return { value: e, source: "env" };
    const s = await fromSecretTool(service, field, o, env);
    if (s !== null) return { value: s, source: "secret-tool" };
    const f = await fromFile(service, field, o, env);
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
  checkValue(value);
  const env = opts.env ?? process.env;
  const dir = dirOf(opts);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const key = await ensureKey(opts, env, dir);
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
