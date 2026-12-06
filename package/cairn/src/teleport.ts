import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";
import { hostDirectory } from "./linux/client.js";
import {
  normalizeCookieBundle,
  StorageStateBundleStore,
  type CookieRecord,
} from "./linux/cookies.js";
import {
  filterStorageState,
  originKey,
  redactStorageStateForAudit,
  validateStorageState,
  type StorageState,
} from "./security/storage-state.js";

export const MAX_TELEPORT_JSON_BYTES = 8 * 1024 * 1024;

export type TeleportAction = "export" | "import" | "inspect" | "revoke";

export type TeleportConfirmInfo = {
  action: "export" | "import" | "revoke";
  bundleId?: string;
  origins?: string[];
};

export type TeleportConfirm = (
  info: TeleportConfirmInfo,
) => boolean | Promise<boolean>;

export type TeleportHostBridge = {
  importBundle: (payload: {
    bundleId: string;
    origins: string[];
    cookies: CookieRecord[];
    storage: StorageState;
    merge: boolean;
  }) => unknown | Promise<unknown>;
};

export type TeleportExportReceipt = {
  ok: true;
  action: "export";
  bundleId: string;
  origins: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
};

export type TeleportImportReceipt = {
  ok: true;
  action: "import";
  bundleId: string;
  origins: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
  merge?: boolean;
  outJson?: string;
};

export type TeleportInspectReceipt = {
  ok: true;
  action: "inspect";
  bundleId: string;
  origins: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
};

export type TeleportRevokeReceipt = {
  ok: true;
  action: "revoke";
  bundleId: string;
  origins: string[];
  cookieCount: number;
  storageKeyCount: number;
  bytes: number;
  sha256: string;
};

export type TeleportReceipt =
  | TeleportExportReceipt
  | TeleportImportReceipt
  | TeleportInspectReceipt
  | TeleportRevokeReceipt;

export type TeleportExportOptions = {
  origins: readonly string[];
  fromJson?: string;
  data?: unknown;
  bundleId?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  confirm?: TeleportConfirm;
  nowSeconds?: number;
};

export type TeleportImportOptions = {
  bundleId: string;
  origins?: readonly string[];
  outJson?: string;
  merge?: boolean;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  confirm?: TeleportConfirm;
  hostBridge?: TeleportHostBridge;
  nowSeconds?: number;
};

export type TeleportInspectOptions = {
  bundleId: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
};

export type TeleportRevokeOptions = {
  bundleId: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  yes?: boolean;
  confirm?: TeleportConfirm;
};

export type ParsedTeleportCommand = {
  kind: "command";
  action: TeleportAction;
  origins: string[];
  fromJson?: string;
  outJson?: string;
  bundleId?: string;
  stateDir?: string;
  merge: boolean;
  yes: boolean;
  json: boolean;
};

export type ParsedTeleportArgs =
  | { kind: "help" }
  | { kind: "error"; message: string; json: boolean }
  | ParsedTeleportCommand;

type WritableLike = {
  write(chunk: string): unknown;
};

export type RunTeleportCliOptions = {
  argv: readonly string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  confirm?: TeleportConfirm;
  hostBridge?: TeleportHostBridge;
};

export const TELEPORT_USAGE = `Usage:
  cairn teleport export --origin <url> [--origin <url> ...] --from-json <path> [--bundle <id>] [--state-dir <dir>] [--yes] [--json]
  cairn teleport import --bundle <id> [--origin <url> ...] [--out-json <path>] [--merge] [--state-dir <dir>] [--yes] [--json]
  cairn teleport inspect --bundle <id> [--state-dir <dir>] [--json]
  cairn teleport revoke --bundle <id> [--state-dir <dir>] [--yes] [--json]
`;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const VALIDATION_ERROR_CODES = new Set([
  "TELEPORT_CONFIRMATION_REQUIRED",
  "TELEPORT_INVALID_ORIGIN",
  "TELEPORT_INVALID_ARGUMENT",
  "TELEPORT_PAYLOAD_TOO_LARGE",
  "EGO_INVALID_ARGUMENT",
]);

function teleportError(
  error_code: string,
  message: string,
): Error & { error_code: string } {
  return Object.assign(new Error(message), { error_code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeHost(host: string): string {
  const trimmed = host.trim().replace(/^\./, "").toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function tryCanonicalOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("*")) return null;
  try {
    const key = originKey(raw);
    const parsed = new URL(key);
    if (parsed.hostname.includes("*") || parsed.hostname.includes("%")) {
      return null;
    }
    if (
      parsed.protocol === "http:" &&
      !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return null;
    }
    return key;
  } catch {
    return null;
  }
}

/**
 * Validate and deduplicate teleport origins. Allows https:// and loopback
 * http://localhost, http://127.0.0.1, http://[::1] only.
 */
export function canonicalTeleportOrigins(
  rawOrigins: readonly string[],
): string[] {
  if (!Array.isArray(rawOrigins) || rawOrigins.length === 0) {
    throw teleportError(
      "TELEPORT_INVALID_ORIGIN",
      "at least one origin is required",
    );
  }
  const seen = new Set<string>();
  for (const raw of rawOrigins) {
    if (typeof raw !== "string" || raw.length === 0 || raw.includes("*")) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        "origin must be a valid non-wildcard https:// or loopback http:// origin",
      );
    }
    let key: string;
    try {
      key = originKey(raw);
    } catch (error: any) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        error?.message ?? "invalid origin",
      );
    }
    const parsed = new URL(key);
    if (parsed.hostname.includes("*") || parsed.hostname.includes("%")) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        "origin host contains disallowed characters",
      );
    }
    const isLoopbackHttp =
      parsed.protocol === "http:" &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (parsed.protocol !== "https:" && !isLoopbackHttp) {
      throw teleportError(
        "TELEPORT_INVALID_ORIGIN",
        "only https:// or loopback http:// origins are allowed for teleport",
      );
    }
    seen.add(key);
  }
  return Array.from(seen);
}

type StoredCookieRecord = CookieRecord & { origin?: string };

function filterCookiesInternal(
  cookies: unknown,
  origins: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000),
): { cookies: CookieRecord[]; storedCookies: StoredCookieRecord[] } {
  const canonicalOrigins = canonicalTeleportOrigins(origins);
  if (!Array.isArray(cookies)) {
    return { cookies: [], storedCookies: [] };
  }

  const allowedOriginSet = new Set(canonicalOrigins);
  const originsByHost = new Map<string, string[]>();
  for (const origin of canonicalOrigins) {
    const host = normalizeHost(new URL(origin).hostname);
    const list = originsByHost.get(host) ?? [];
    list.push(origin);
    originsByHost.set(host, list);
  }
  const allowedHosts = Array.from(originsByHost.keys());

  const cleanCookies: CookieRecord[] = [];
  const storedCookies: StoredCookieRecord[] = [];

  for (const raw of cookies) {
    if (!isRecord(raw)) continue;
    const rawDomain = typeof raw.domain === "string" ? raw.domain.trim() : "";
    const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
    const rawOrigin = typeof raw.origin === "string" ? raw.origin.trim() : "";

    let explicitOrigin: string | undefined;
    if (rawOrigin) {
      const parsed = tryCanonicalOrigin(rawOrigin);
      if (!parsed || !allowedOriginSet.has(parsed)) continue;
      explicitOrigin = parsed;
    }
    if (rawUrl) {
      let urlOrigin: string | null = null;
      try {
        const parsed = new URL(rawUrl);
        if (
          (parsed.protocol === "https:" || parsed.protocol === "http:") &&
          parsed.username === "" &&
          parsed.password === ""
        ) {
          urlOrigin = `${parsed.protocol}//${parsed.host}`;
        }
      } catch {
        urlOrigin = null;
      }
      if (!urlOrigin || !allowedOriginSet.has(urlOrigin)) continue;
      if (explicitOrigin && explicitOrigin !== urlOrigin) continue;
      explicitOrigin = urlOrigin;
    }

    let matchedOrigin = explicitOrigin;
    if (rawDomain) {
      if (
        rawDomain.includes("*") ||
        rawDomain.includes("/") ||
        rawDomain.includes(":")
      ) {
        continue;
      }
      const domainHost = normalizeHost(rawDomain);
      const hostOrigins = originsByHost.get(domainHost);
      if (!hostOrigins || hostOrigins.length === 0) continue;
      if (explicitOrigin) {
        const explicitHost = normalizeHost(new URL(explicitOrigin).hostname);
        if (explicitHost !== domainHost) continue;
      } else {
        matchedOrigin =
          raw.secure === true
            ? (hostOrigins.find((item) => item.startsWith("https://")) ??
              hostOrigins[0])
            : hostOrigins[0];
      }
    } else if (!matchedOrigin) {
      continue;
    }

    const normalized = normalizeCookieBundle([raw], allowedHosts, nowSeconds, {
      strictHostPrefix: true,
    });
    if (normalized.cookies.length !== 1) continue;
    const clean = normalized.cookies[0];
    cleanCookies.push(clean);
    // Preserve origin attribution on host-cleared __Host- cookies inside the
    // encrypted bundle so subset-origin imports can still enforce strict match.
    if (clean.domain === "" && matchedOrigin) {
      storedCookies.push({ ...clean, origin: matchedOrigin });
    } else {
      storedCookies.push(clean);
    }
  }

  return { cookies: cleanCookies, storedCookies };
}

/**
 * Filter cookies strictly to the validated origins, rejecting cross-origin
 * cookies including __Host- cookies via origin/url/domain.
 */
export function filterCookiesForOrigins(
  cookies: unknown,
  origins: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000),
): CookieRecord[] {
  return filterCookiesInternal(cookies, origins, nowSeconds).cookies;
}

function resolveStateDir(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (stateDir) return resolve(stateDir);
  const effectiveEnv = env.CAIRN_LINUX_STATE_DIR
    ? { ...env, EGO_LINUX_STATE_DIR: env.CAIRN_LINUX_STATE_DIR }
    : env;
  return hostDirectory(effectiveEnv);
}

async function requireConfirmation(
  info: TeleportConfirmInfo,
  yes: boolean | undefined,
  confirm: TeleportConfirm | undefined,
): Promise<void> {
  if (yes === true) return;
  if (typeof confirm === "function") {
    const approved = await confirm(info);
    if (approved === true) return;
  }
  throw teleportError(
    "TELEPORT_CONFIRMATION_REQUIRED",
    `teleport ${info.action} requires --yes or explicit confirmation`,
  );
}

async function readBoundedJsonFile(filePath: string): Promise<unknown> {
  const resolved = resolve(filePath);
  const fileStat = await stat(resolved);
  if (!fileStat.isFile()) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "input JSON path is not a file",
    );
  }
  if (fileStat.size > MAX_TELEPORT_JSON_BYTES) {
    throw teleportError(
      "TELEPORT_PAYLOAD_TOO_LARGE",
      "input JSON exceeds 8 MiB limit",
    );
  }
  const raw = await readFile(resolved);
  if (raw.length > MAX_TELEPORT_JSON_BYTES) {
    throw teleportError(
      "TELEPORT_PAYLOAD_TOO_LARGE",
      "input JSON exceeds 8 MiB limit",
    );
  }
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "input file is not valid JSON",
    );
  }
}

function extractInputStorageAndCookies(input: unknown): {
  storage: unknown;
  cookies: unknown;
} {
  if (!isRecord(input)) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport input must be a JSON object",
    );
  }
  const cookies = input.cookies ?? [];
  if (input.cookies !== undefined && !Array.isArray(input.cookies)) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport input cookies must be an array",
    );
  }
  if (input.storage !== undefined) {
    if (!isRecord(input.storage)) {
      throw teleportError(
        "TELEPORT_INVALID_ARGUMENT",
        "teleport input storage must be an object",
      );
    }
    const rawStorage =
      input.storage.version === undefined &&
      Array.isArray(input.storage.origins)
        ? { version: 1, origins: input.storage.origins }
        : input.storage;
    return { storage: rawStorage, cookies };
  }
  if (input.origins !== undefined) {
    return {
      storage: { version: input.version ?? 1, origins: input.origins },
      cookies,
    };
  }
  return {
    storage: { version: 1, origins: [] },
    cookies,
  };
}

export async function teleportExport(
  options: TeleportExportOptions,
): Promise<TeleportExportReceipt> {
  const canonicalOrigins = canonicalTeleportOrigins(options.origins);
  const bundleId = options.bundleId ?? randomUUID();
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  // Validate bundleId format before confirmation or disk writes.
  store.file(bundleId);

  if (options.fromJson === undefined && options.data === undefined) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport export requires --from-json <path>",
    );
  }

  await requireConfirmation(
    { action: "export", bundleId, origins: canonicalOrigins },
    options.yes,
    options.confirm,
  );

  const rawInput =
    options.fromJson !== undefined
      ? await readBoundedJsonFile(options.fromJson)
      : options.data;
  const { storage: rawStorage, cookies: rawCookies } =
    extractInputStorageAndCookies(rawInput);

  const validated = validateStorageState(rawStorage);
  if (!validated.state) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport input storage state is invalid",
    );
  }
  const filteredStorage = filterStorageState(validated.state, canonicalOrigins);
  const { cookies: filteredCookies, storedCookies } = filterCookiesInternal(
    rawCookies,
    canonicalOrigins,
    options.nowSeconds,
  );
  const counts = redactStorageStateForAudit(filteredStorage);
  const saved = await store.save(
    bundleId,
    { storage: filteredStorage, cookies: storedCookies },
    canonicalOrigins,
  );

  return {
    ok: true,
    action: "export",
    bundleId,
    origins: canonicalOrigins,
    cookieCount: filteredCookies.length,
    storageKeyCount: counts.keys,
    bytes: saved.bytes,
    sha256: saved.sha256,
  };
}

export async function teleportImport(
  options: TeleportImportOptions,
): Promise<TeleportImportReceipt> {
  if (!options.bundleId) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport import requires --bundle <id>",
    );
  }
  const requestedOrigins =
    options.origins && options.origins.length > 0
      ? canonicalTeleportOrigins(options.origins)
      : undefined;
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  store.file(options.bundleId);

  await requireConfirmation(
    {
      action: "import",
      bundleId: options.bundleId,
      ...(requestedOrigins ? { origins: requestedOrigins } : {}),
    },
    options.yes,
    options.confirm,
  );

  const loaded = await store.load(options.bundleId);
  const targetOrigins =
    requestedOrigins ?? canonicalTeleportOrigins(loaded.origins);
  const validated = validateStorageState(loaded.storage);
  if (!validated.state) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "stored bundle contains invalid storage state",
    );
  }

  const filteredStorage = filterStorageState(validated.state, targetOrigins);
  const filteredCookies = filterCookiesForOrigins(
    loaded.cookies,
    targetOrigins,
    options.nowSeconds,
  );
  const counts = redactStorageStateForAudit(filteredStorage);
  const merge = options.merge === true;

  let outJsonPath: string | undefined;
  if (options.outJson) {
    outJsonPath = resolve(options.outJson);
    await mkdir(dirname(outJsonPath), { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify(
      {
        version: 1,
        origins: filteredStorage.origins,
        cookies: filteredCookies,
      },
      null,
      2,
    );
    await writeFile(outJsonPath, `${serialized}\n`, { mode: 0o600 });
    await chmod(outJsonPath, 0o600).catch(() => {});
  }

  if (options.hostBridge) {
    await options.hostBridge.importBundle({
      bundleId: options.bundleId,
      origins: targetOrigins,
      cookies: filteredCookies,
      storage: filteredStorage,
      merge,
    });
  }

  return {
    ok: true,
    action: "import",
    bundleId: options.bundleId,
    origins: targetOrigins,
    cookieCount: filteredCookies.length,
    storageKeyCount: counts.keys,
    bytes: loaded.bytes,
    sha256: loaded.sha256,
    ...(merge ? { merge: true } : {}),
    ...(outJsonPath ? { outJson: outJsonPath } : {}),
  };
}

export async function teleportInspect(
  options: TeleportInspectOptions,
): Promise<TeleportInspectReceipt> {
  if (!options.bundleId) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport inspect requires --bundle <id>",
    );
  }
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  const loaded = await store.load(options.bundleId);
  const validated = validateStorageState(loaded.storage);
  if (!validated.state) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "stored bundle contains invalid storage state",
    );
  }
  const counts = redactStorageStateForAudit(validated.state);
  return {
    ok: true,
    action: "inspect",
    bundleId: options.bundleId,
    origins: loaded.origins,
    cookieCount: Array.isArray(loaded.cookies) ? loaded.cookies.length : 0,
    storageKeyCount: counts.keys,
    bytes: loaded.bytes,
    sha256: loaded.sha256,
  };
}

export async function teleportRevoke(
  options: TeleportRevokeOptions,
): Promise<TeleportRevokeReceipt> {
  if (!options.bundleId) {
    throw teleportError(
      "TELEPORT_INVALID_ARGUMENT",
      "teleport revoke requires --bundle <id>",
    );
  }
  const store = new StorageStateBundleStore(
    resolveStateDir(options.stateDir, options.env),
  );
  store.file(options.bundleId);

  await requireConfirmation(
    { action: "revoke", bundleId: options.bundleId },
    options.yes,
    options.confirm,
  );

  await store.delete(options.bundleId);
  return {
    ok: true,
    action: "revoke",
    bundleId: options.bundleId,
    origins: [],
    cookieCount: 0,
    storageKeyCount: 0,
    bytes: 0,
    sha256: "",
  };
}

export function parseTeleportArgs(argv: readonly string[]): ParsedTeleportArgs {
  const args = argv[0] === "teleport" ? argv.slice(1) : argv;
  const jsonRequested = args.includes("--json");
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    return { kind: "help" };
  }
  const sub = args[0];
  if (
    sub !== "export" &&
    sub !== "import" &&
    sub !== "inspect" &&
    sub !== "revoke"
  ) {
    return {
      kind: "error",
      message: `unknown teleport subcommand: ${sub}`,
      json: jsonRequested,
    };
  }

  const origins: string[] = [];
  let fromJson: string | undefined;
  let outJson: string | undefined;
  let bundleId: string | undefined;
  let stateDir: string | undefined;
  let merge = false;
  let yes = false;
  let json = false;

  const takeValue = (
    flag: string,
    inline: string | undefined,
    index: number,
  ): { value: string; nextIndex: number } | { error: string } => {
    const value = inline !== undefined ? inline : args[index + 1];
    if (value === undefined || value.length === 0) {
      return { error: `${flag} requires a value` };
    }
    return {
      value,
      nextIndex: inline !== undefined ? index : index + 1,
    };
  };

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      if (sub === "inspect") {
        return {
          kind: "error",
          message: `${arg} is not supported for inspect`,
          json: jsonRequested,
        };
      }
      yes = true;
      continue;
    }
    if (arg === "--merge") {
      if (sub !== "import") {
        return {
          kind: "error",
          message: "--merge is only valid for teleport import",
          json: jsonRequested,
        };
      }
      merge = true;
      continue;
    }
    if (arg === "--origin" || arg.startsWith("--origin=")) {
      if (sub !== "export" && sub !== "import") {
        return {
          kind: "error",
          message: `--origin is not valid for teleport ${sub}`,
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--origin=")
        ? arg.slice("--origin=".length)
        : undefined;
      const res = takeValue("--origin", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      origins.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (arg === "--from-json" || arg.startsWith("--from-json=")) {
      if (sub !== "export") {
        return {
          kind: "error",
          message: "--from-json is only valid for teleport export",
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--from-json=")
        ? arg.slice("--from-json=".length)
        : undefined;
      const res = takeValue("--from-json", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      fromJson = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--out-json" || arg.startsWith("--out-json=")) {
      if (sub !== "import") {
        return {
          kind: "error",
          message: "--out-json is only valid for teleport import",
          json: jsonRequested,
        };
      }
      const inline = arg.startsWith("--out-json=")
        ? arg.slice("--out-json=".length)
        : undefined;
      const res = takeValue("--out-json", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      outJson = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--bundle" || arg.startsWith("--bundle=")) {
      const inline = arg.startsWith("--bundle=")
        ? arg.slice("--bundle=".length)
        : undefined;
      const res = takeValue("--bundle", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      bundleId = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--state-dir" || arg.startsWith("--state-dir=")) {
      const inline = arg.startsWith("--state-dir=")
        ? arg.slice("--state-dir=".length)
        : undefined;
      const res = takeValue("--state-dir", inline, i);
      if ("error" in res) {
        return { kind: "error", message: res.error, json: jsonRequested };
      }
      stateDir = res.value;
      i = res.nextIndex;
      continue;
    }
    return {
      kind: "error",
      message: `unknown or unexpected argument: ${arg}`,
      json: jsonRequested,
    };
  }

  if (sub !== "export" && !bundleId) {
    return {
      kind: "error",
      message: `teleport ${sub} requires --bundle <id>`,
      json: jsonRequested,
    };
  }
  if (sub === "export" && !fromJson) {
    return {
      kind: "error",
      message: "teleport export requires --from-json <path>",
      json: jsonRequested,
    };
  }

  return {
    kind: "command",
    action: sub,
    origins,
    fromJson,
    outJson,
    bundleId,
    stateDir,
    merge,
    yes,
    json,
  };
}

function formatReceiptText(receipt: TeleportReceipt): string {
  if (receipt.action === "revoke") {
    return `cairn teleport revoke: bundle=${receipt.bundleId} revoked=true\n`;
  }
  return `cairn teleport ${receipt.action}: bundle=${receipt.bundleId} origins=${receipt.origins.join(",")} cookies=${receipt.cookieCount} storageKeys=${receipt.storageKeyCount} bytes=${receipt.bytes} sha256=${receipt.sha256}\n`;
}

export async function runTeleportCli(
  options: RunTeleportCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const parsed = parseTeleportArgs(options.argv);

  if (parsed.kind === "help") {
    stdout.write(TELEPORT_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: "TELEPORT_INVALID_ARGUMENT", error: parsed.message })}\n`,
      );
    } else {
      stderr.write(`cairn teleport: ${parsed.message}\n`);
    }
    return 2;
  }

  try {
    let receipt: TeleportReceipt;
    if (parsed.action === "export") {
      receipt = await teleportExport({
        origins: parsed.origins,
        fromJson: parsed.fromJson,
        bundleId: parsed.bundleId,
        stateDir: parsed.stateDir,
        env,
        yes: parsed.yes,
        confirm: options.confirm,
      });
    } else if (parsed.action === "import") {
      receipt = await teleportImport({
        bundleId: parsed.bundleId!,
        ...(parsed.origins.length > 0 ? { origins: parsed.origins } : {}),
        outJson: parsed.outJson,
        merge: parsed.merge,
        stateDir: parsed.stateDir,
        env,
        yes: parsed.yes,
        confirm: options.confirm,
        hostBridge: options.hostBridge,
      });
    } else if (parsed.action === "inspect") {
      receipt = await teleportInspect({
        bundleId: parsed.bundleId!,
        stateDir: parsed.stateDir,
        env,
      });
    } else {
      receipt = await teleportRevoke({
        bundleId: parsed.bundleId!,
        stateDir: parsed.stateDir,
        env,
        yes: parsed.yes,
        confirm: options.confirm,
      });
    }

    stdout.write(
      parsed.json ? `${JSON.stringify(receipt)}\n` : formatReceiptText(receipt),
    );
    return 0;
  } catch (error: any) {
    const errorCode =
      typeof error?.error_code === "string"
        ? error.error_code
        : "TELEPORT_FAILED";
    const safeMessage =
      typeof error?.message === "string"
        ? error.message
        : "teleport operation failed";
    if (parsed.json) {
      stderr.write(
        `${JSON.stringify({ ok: false, error_code: errorCode, error: safeMessage })}\n`,
      );
    } else {
      stderr.write(`cairn teleport (${errorCode}): ${safeMessage}\n`);
    }
    return VALIDATION_ERROR_CODES.has(errorCode) ? 2 : 1;
  }
}
