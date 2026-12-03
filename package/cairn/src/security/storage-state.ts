// Pure storage-state logic (localStorage / sessionStorage per origin) for
// authenticated-session import and export. No I/O, clock or randomness.
// Cookies and encryption live in linux/cookies.ts (encrypted bundles); this
// module only validates, normalizes, merges, filters and counts.

export type StorageItem = { name: string; value: string };
export type StorageOrigin = {
  origin: string;
  localStorage: StorageItem[];
  sessionStorage?: StorageItem[];
};
export type StorageState = { version: 1; origins: StorageOrigin[] };

export const STORAGE_STATE_LIMITS = {
  maxOrigins: 50,
  maxItemsPerOrigin: 500,
  maxNameBytes: 256,
  maxValueBytes: 64 * 1024,
  maxTotalBytes: 5 * 1024 * 1024,
} as const;

const MAX_ORIGIN_LENGTH = 2048;
const MAX_REPORTED_ERRORS = 100;
const FORBIDDEN_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_SCHEME = /^(javascript|data|file|chrome-extension|about):/i;
// scheme://authority only. Anything that could start a path, query, fragment
// or userinfo (and whitespace, backslash, percent-escapes) is rejected here.
const ORIGIN_SHAPE = /^(https?):\/\/([^\s/?#@\\%]+)$/i;

type OriginResult = { key: string } | { error: string };

function parseOrigin(raw: unknown): OriginResult {
  if (typeof raw !== "string") return { error: "origin must be a string" };
  if (raw.length === 0 || raw.length > MAX_ORIGIN_LENGTH)
    return { error: "origin has invalid length" };
  if (FORBIDDEN_SCHEME.test(raw)) return { error: "forbidden origin scheme" };
  const match = ORIGIN_SHAPE.exec(raw);
  if (!match) return { error: "origin must be http(s)://host[:port]" };
  // An empty port ("host:") or a trailing colon is not a valid origin.
  if (match[2].endsWith(":")) return { error: "origin has an empty port" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "origin is not a valid URL" };
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  )
    return { error: "origin must be http(s)://host[:port]" };
  // URL lowercases, converts IDN to punycode, brackets IPv6 and drops the
  // default port; host includes a non-default port.
  return { key: `${url.protocol}//${url.host}` };
}

/** Canonical origin string. Throws TypeError when the origin is invalid. */
export function originKey(origin: string): string {
  const parsed = parseOrigin(origin);
  if ("error" in parsed) throw new TypeError(parsed.error);
  return parsed.key;
}

function tryOriginKey(origin: unknown): string | null {
  const parsed = parseOrigin(origin);
  return "key" in parsed ? parsed.key : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const utf8 = (text: string): number => Buffer.byteLength(text, "utf8");

type Entry = {
  local: Map<string, string>;
  session: Map<string, string> | undefined;
};

function entryItems(map: Map<string, string>): StorageItem[] {
  const items: StorageItem[] = [];
  for (const [name, value] of map) items.push({ name, value });
  return items;
}

function entriesToState(entries: Map<string, Entry>): StorageState {
  const origins: StorageOrigin[] = [];
  for (const [origin, entry] of entries) {
    const item: StorageOrigin = {
      origin,
      localStorage: entryItems(entry.local),
    };
    if (entry.session) item.sessionStorage = entryItems(entry.session);
    origins.push(item);
  }
  return { version: 1, origins };
}

/**
 * Validate untrusted input. Invalid entries are skipped and described in
 * `errors` (by position and reason only; names and values are never echoed).
 * Duplicate origins are merged and, for equal names, the later entry wins.
 * `state` is null only when the top-level shape is unusable.
 */
export function validateStorageState(input: unknown): {
  state: StorageState | null;
  errors: string[];
} {
  const errors: string[] = [];
  let suppressed = 0;
  const fail = (message: string): void => {
    if (errors.length < MAX_REPORTED_ERRORS) errors.push(message);
    else suppressed++;
  };
  const done = (state: StorageState | null) => {
    if (suppressed > 0) errors.push(`${suppressed} more errors suppressed`);
    return { state, errors };
  };

  if (!isRecord(input)) {
    fail("storage state must be an object");
    return done(null);
  }
  if (input.version !== 1) {
    fail("storage state version must be 1");
    return done(null);
  }
  const rawOrigins = input.origins;
  if (!Array.isArray(rawOrigins)) {
    fail("origins must be an array");
    return done(null);
  }

  const limits = STORAGE_STATE_LIMITS;
  const entries = new Map<string, Entry>();
  let total = 0;

  const addItems = (
    path: string,
    raw: unknown,
    target: Map<string, string>,
    other: Map<string, string> | undefined,
  ): void => {
    if (!Array.isArray(raw)) {
      fail(`${path}: must be an array`);
      return;
    }
    for (let i = 0; i < raw.length; i++) {
      const at = `${path}[${i}]`;
      const item = raw[i];
      if (!isRecord(item)) {
        fail(`${at}: item must be an object`);
        continue;
      }
      const { name, value } = item;
      if (typeof name !== "string" || typeof value !== "string") {
        fail(`${at}: name and value must be strings`);
        continue;
      }
      if (FORBIDDEN_NAMES.has(name)) {
        fail(`${at}: forbidden name`);
        continue;
      }
      if (!name.isWellFormed() || !value.isWellFormed()) {
        fail(`${at}: invalid UTF-16 (lone surrogate)`);
        continue;
      }
      // UTF-16 length is a lower bound of UTF-8 bytes, so this early exit
      // never accepts anything the exact check would reject.
      if (name.length > limits.maxNameBytes) {
        fail(`${at}: name too large`);
        continue;
      }
      if (value.length > limits.maxValueBytes) {
        fail(`${at}: value too large`);
        continue;
      }
      const nameBytes = utf8(name);
      const valueBytes = utf8(value);
      if (nameBytes > limits.maxNameBytes) {
        fail(`${at}: name too large`);
        continue;
      }
      if (valueBytes > limits.maxValueBytes) {
        fail(`${at}: value too large`);
        continue;
      }
      const previous = target.get(name);
      if (
        previous === undefined &&
        target.size + (other?.size ?? 0) >= limits.maxItemsPerOrigin
      ) {
        fail(`${at}: too many items for origin`);
        continue;
      }
      const freed = previous === undefined ? 0 : nameBytes + utf8(previous);
      const next = total - freed + nameBytes + valueBytes;
      if (next > limits.maxTotalBytes) {
        fail(`${at}: total size limit exceeded`);
        continue;
      }
      total = next;
      target.set(name, value);
    }
  };

  for (let i = 0; i < rawOrigins.length; i++) {
    const at = `origins[${i}]`;
    const raw = rawOrigins[i];
    if (!isRecord(raw)) {
      fail(`${at}: entry must be an object`);
      continue;
    }
    const parsed = parseOrigin(raw.origin);
    if ("error" in parsed) {
      fail(`${at}.origin: ${parsed.error}`);
      continue;
    }
    let entry = entries.get(parsed.key);
    if (!entry) {
      if (entries.size >= limits.maxOrigins) {
        fail(`${at}: too many origins`);
        continue;
      }
      entry = { local: new Map(), session: undefined };
      entries.set(parsed.key, entry);
    }
    if (raw.localStorage !== undefined)
      addItems(
        `${at}.localStorage`,
        raw.localStorage,
        entry.local,
        entry.session,
      );
    if (raw.sessionStorage !== undefined) {
      entry.session ??= new Map();
      addItems(
        `${at}.sessionStorage`,
        raw.sessionStorage,
        entry.session,
        entry.local,
      );
    }
  }
  return done(entriesToState(entries));
}

function absorb(entries: Map<string, Entry>, state: StorageState): void {
  const origins: unknown = state?.origins;
  if (!Array.isArray(origins)) return;
  const copy = (raw: unknown, target: Map<string, string>): void => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const { name, value } = item;
      if (typeof name !== "string" || typeof value !== "string") continue;
      if (FORBIDDEN_NAMES.has(name)) continue;
      target.set(name, value);
    }
  };
  for (const raw of origins) {
    if (!isRecord(raw)) continue;
    const key = tryOriginKey(raw.origin);
    if (key === null) continue;
    let entry = entries.get(key);
    if (!entry) {
      entry = { local: new Map(), session: undefined };
      entries.set(key, entry);
    }
    copy(raw.localStorage, entry.local);
    if (Array.isArray(raw.sessionStorage)) {
      entry.session ??= new Map();
      copy(raw.sessionStorage, entry.session);
    }
  }
}

/**
 * Merge two states. Origins are matched by canonical key, keys inside an
 * origin are unioned and `b` wins on conflicts. Order is a's first-seen order
 * followed by b's new origins/keys. Limits are not re-applied; pass the
 * result through validateStorageState before persisting if that matters.
 */
export function mergeStorageState(
  a: StorageState,
  b: StorageState,
): StorageState {
  const entries = new Map<string, Entry>();
  absorb(entries, a);
  absorb(entries, b);
  return entriesToState(entries);
}

/** Keep only the listed origins (compared by canonical key). */
export function filterStorageState(
  state: StorageState,
  origins: readonly string[],
): StorageState {
  const wanted = new Set<string>();
  for (const origin of origins ?? []) {
    const key = tryOriginKey(origin);
    if (key !== null) wanted.add(key);
  }
  const kept = new Map<string, Entry>();
  const list: unknown = state?.origins;
  if (Array.isArray(list)) {
    for (const raw of list) {
      if (!isRecord(raw)) continue;
      const key = tryOriginKey(raw.origin);
      if (key !== null && wanted.has(key))
        absorb(kept, { version: 1, origins: [raw as StorageOrigin] });
    }
  }
  return entriesToState(kept);
}

/** Counts only: origins, items (local + session) and UTF-8 bytes of names + values. Never values. */
export function redactStorageStateForAudit(state: StorageState): {
  origins: number;
  keys: number;
  bytes: number;
} {
  let keys = 0;
  let bytes = 0;
  const origins = Array.isArray(state?.origins) ? state.origins : [];
  for (const origin of origins) {
    for (const list of [origin?.localStorage, origin?.sessionStorage]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item?.name !== "string" || typeof item?.value !== "string")
          continue;
        keys++;
        bytes += utf8(item.name) + utf8(item.value);
      }
    }
  }
  return { origins: origins.length, keys, bytes };
}
