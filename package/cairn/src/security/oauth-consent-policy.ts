import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fs,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { endianness, homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const defaultPath = join(homedir(), ".cairn", "oauth-auto-consent.json");
const paths = new Set([
  "/o/oauth2/auth",
  "/o/oauth2/v2/auth",
  "/signin/oauth/v2/consentsummary",
  "/signin/oauth/consent",
  "/o/oauth2/auth/oauthchooseaccount",
]);
const gateSignals = [
  "password",
  "mfa",
  "otp",
  "passkey",
  "webauthn",
  "captcha",
  "unexpectedObstacle",
];
const clientPattern = /^[a-zA-Z0-9_.-]{1,256}$/;
const scopesPattern = /^[a-zA-Z0-9:./_~-]{1,512}$/;
const accountPattern =
  /^[a-zA-Z0-9.!#$%&'+/=?^_\x60{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
type Policy =
  { enabled: true; rules: Rule[] } | { enabled: false; reason: "DENY_POLICY" };
type Rule = {
  origin: string;
  clientId: string;
  allowedScopes: string[];
  allowedAccounts: string[];
};
type Loopback = "127.0.0.1" | "[::1]" | "localhost";
type Request = {
  url: string;
  account: string;
  tainted: boolean;
  dedicatedSpace: boolean;
  signals: Record<string, boolean>;
};
type Options = { expectedUid?: number; home?: string };
type Dependencies = {
  expectedUid?: number;
  verifyLoopbackListenerUid?: typeof verifyLoopbackListenerUid;
};
const deny = (reason: string) => ({ decision: "deny" as const, reason });

function requireUid(uid: number) {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("UID_REQUIRED");
  return uid;
}
function exactKeys(value: unknown, keys: string[]) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function validOrigin(origin: unknown): origin is string {
  if (typeof origin !== "string" || !/^https:\/\/[a-zA-Z0-9.-]+$/.test(origin))
    return false;
  try {
    const parsed = new URL(origin);
    return (
      parsed.origin === origin &&
      parsed.port === "" &&
      !parsed.hostname.endsWith(".")
    );
  } catch {
    return false;
  }
}
function validList(values: unknown, pattern: RegExp): values is string[] {
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.length <= 128 &&
    values.every((item) => typeof item === "string" && pattern.test(item)) &&
    new Set(values.map((item) => item.toLowerCase())).size === values.length
  );
}
function validRules(rules: unknown): rules is Rule[] {
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > 128)
    return false;
  if (
    !rules.every(
      (rule) =>
        exactKeys(rule, [
          "origin",
          "clientId",
          "allowedScopes",
          "allowedAccounts",
        ]) &&
        validOrigin(rule.origin) &&
        typeof rule.clientId === "string" &&
        clientPattern.test(rule.clientId) &&
        validList(rule.allowedScopes, scopesPattern) &&
        validList(rule.allowedAccounts, accountPattern),
    )
  )
    return false;
  return (
    new Set(rules.map((rule) => rule.origin + "/" + rule.clientId)).size ===
    rules.length
  );
}
function checkedFile(path: string, uid: number, flags: number) {
  if (!isAbsolute(path) || path !== resolve(path))
    throw new Error("UNSAFE_PATH");
  const parent = dirname(path);
  const folder = lstatSync(parent);
  if (
    !folder.isDirectory() ||
    folder.uid !== uid ||
    (folder.mode & 0o022) !== 0 ||
    realpathSync(parent) !== parent
  ) {
    throw new Error("UNSAFE_PARENT");
  }
  const before = lstatSync(path, { throwIfNoEntry: false });
  const valid = (stat: typeof before) =>
    stat?.isFile() &&
    stat.uid === uid &&
    (stat.mode & 0o777) === 0o600 &&
    stat.nlink === 1;
  if ((before && !valid(before)) || (!before && !(flags & fs.O_CREAT)))
    throw new Error("UNSAFE_FILE");
  let fd: number;
  try {
    fd = openSync(
      path,
      flags | fs.O_NOFOLLOW | fs.O_NONBLOCK | (!before ? fs.O_EXCL : 0),
      0o600,
    );
  } catch (error: any) {
    if (!before && flags & fs.O_CREAT && error?.code === "EEXIST") {
      fd = openSync(
        path,
        (flags & ~fs.O_CREAT) | fs.O_NOFOLLOW | fs.O_NONBLOCK,
        0o600,
      );
    } else {
      throw error;
    }
  }
  try {
    const actual = fstatSync(fd);
    const after = lstatSync(parent);
    if (
      !valid(actual) ||
      (before && (before.dev !== actual.dev || before.ino !== actual.ino)) ||
      folder.ino !== after.ino ||
      folder.dev !== after.dev ||
      (after.mode & 0o022) !== 0
    )
      throw new Error("UNSAFE_FILE");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
export function loadOAuthConsentPolicy(
  path = defaultPath,
  options: Options = {},
): Policy {
  const denied = { enabled: false, reason: "DENY_POLICY" } as const;
  try {
    if (
      path !==
      join(options.home ?? homedir(), ".cairn", "oauth-auto-consent.json")
    )
      return denied;
    const fd = checkedFile(
      path,
      requireUid(options.expectedUid ?? process.getuid?.()),
      fs.O_RDONLY,
    );
    try {
      if (fstatSync(fd).size > 65536) return denied;
      const parsed = JSON.parse(readFileSync(fd, "utf8"));
      if (
        !exactKeys(parsed, ["enabled", "rules"]) ||
        parsed.enabled !== true ||
        !validRules(parsed.rules)
      )
        return denied;
      return parsed;
    } finally {
      closeSync(fd);
    }
  } catch {
    return denied;
  }
}
function loopbackUri(uri: string) {
  const match =
    /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{3,4})(\/[a-zA-Z0-9._~/-]*)$/.exec(
      uri,
    );
  if (!match) return null;
  const port = Number(match[2]);
  if (
    port < 1024 ||
    port > 65535 ||
    match[3].split("/").some((part) => part === "." || part === "..")
  )
    return null;
  return { host: match[1] as Loopback, port, uri };
}

export function verifyLoopbackListenerUid(
  port: number,
  expectedUid: number,
  host: Loopback = "localhost",
): boolean {
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    !["127.0.0.1", "[::1]", "localhost"].includes(host)
  )
    return false;
  try {
    requireUid(expectedUid);
    const matches: { host: string; uid: number }[] = [];
    if (process.platform === "linux") {
      const little = endianness() === "LE";
      for (const [table, address, addressHost] of [
        ["tcp", little ? "0100007F" : "7F000001", "127.0.0.1"],
        [
          "tcp6",
          little
            ? "00000000000000000000000001000000"
            : "00000000000000000000000000000001",
          "[::1]",
        ],
      ]) {
        for (const line of readFileSync("/proc/net/" + table, "utf8")
          .trim()
          .split("\n")
          .slice(1)) {
          const row = line.trim().split(/\s+/);
          if (row.length < 10) continue;
          const [ip, hex] = (row[1] ?? "").split(":");
          const uidVal = Number(row[7]);
          if (row[3] === "0A" && hex && parseInt(hex, 16) === port) {
            matches.push({
              host: ip === address ? addressHost : "",
              uid:
                Number(row[9]) > 0 && Number.isInteger(uidVal) && uidVal >= 0
                  ? uidVal
                  : -1,
            });
          }
        }
      }
    } else if (process.platform === "darwin") {
      const output = execFileSync(
        "/usr/sbin/lsof",
        ["-nP", "-a", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpun"],
        {
          encoding: "utf8",
          timeout: 1500,
          maxBuffer: 65536,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let uid = -1;
      for (const line of output.split("\n")) {
        if (line.startsWith("p")) uid = -1;
        if (/^u\d+$/.test(line)) uid = Number(line.slice(1));
        if (line.startsWith("n")) {
          const rawHost = line.slice(1).replace(/:\d+$/, "");
          const normalizedHost =
            rawHost === "[::ffff:127.0.0.1]" ? "127.0.0.1" : rawHost;
          matches.push({ host: normalizedHost, uid });
        }
      }
    }
    const allowedHosts = host === "localhost" ? ["127.0.0.1", "[::1]"] : [host];
    return (
      matches.length > 0 &&
      matches.every(
        (entry) =>
          entry.uid === expectedUid &&
          ["127.0.0.1", "[::1]"].includes(entry.host),
      ) &&
      matches.some((entry) => allowedHosts.includes(entry.host))
    );
  } catch {
    return false;
  }
}

// Eligibility only: the caller must attest its account and inspection inputs. No consent is granted here.
export function evaluateOAuthConsentRequest(
  policy: Policy,
  request: Request,
  deps: Dependencies = {},
) {
  if (request?.tainted !== false || request.dedicatedSpace !== true)
    return deny("DENY_TAINTED_SPACE");
  const signals = request.signals;
  if (
    !exactKeys(signals, gateSignals) ||
    gateSignals.some((key) => signals[key] !== false)
  ) {
    return { decision: "handoff" as const, reason: "HANDOFF_HUMAN_GATE" };
  }
  if (policy?.enabled !== true || !validRules(policy.rules))
    return deny("DENY_POLICY");
  const raw =
    typeof request.url === "string" &&
    request.url.length <= 16384 &&
    /^(https:\/\/[a-zA-Z0-9.:-]+)(\/[^?#]*)\?([^#\s\\]+)$/.exec(request.url);
  if (!raw || !validOrigin(raw[1]) || !paths.has(raw[2]))
    return deny("DENY_ORIGIN_PATH");
  const query = new URLSearchParams(raw[3]);
  const once = (key: string) =>
    query.getAll(key).length === 1 ? query.get(key) : null;
  const rule = policy.rules.find(
    ({ origin, clientId }) =>
      origin === raw[1] && clientId === once("client_id"),
  );
  if (!rule) return deny("DENY_CLIENT");
  const redirect = loopbackUri(once("redirect_uri") ?? "");
  if (!redirect) return deny("DENY_REDIRECT");
  const scopes = (once("scope") ?? "").split(" ");
  if (scopes.some((scope) => !rule.allowedScopes.includes(scope)))
    return deny("DENY_SCOPE");
  if (
    typeof request.account !== "string" ||
    !accountPattern.test(request.account) ||
    !rule.allowedAccounts.some(
      (account) => account.toLowerCase() === request.account.toLowerCase(),
    )
  )
    return deny("DENY_ACCOUNT");
  try {
    const uid = requireUid(deps.expectedUid ?? process.getuid?.());
    if (
      (deps.verifyLoopbackListenerUid ?? verifyLoopbackListenerUid)(
        redirect.port,
        uid,
        redirect.host,
      ) === true
    ) {
      return {
        decision: "allow" as const,
        reason: "ALLOW_MATCH",
        requiresHumanConsent: true as const,
      };
    }
  } catch {
    /* A probe error is not eligibility. */
  }
  return deny("DENY_LISTENER");
}

type Audit = {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  account: string;
  decision: "allow" | "deny" | "handoff";
  reason: string;
};
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function appendOAuthConsentAudit(
  path: string,
  record: Audit,
  options: { expectedUid?: number } = {},
) {
  const reasons =
    /^(?:allow:ALLOW_MATCH|handoff:HANDOFF_HUMAN_GATE|deny:DENY_(?:TAINTED_SPACE|POLICY|ORIGIN_PATH|CLIENT|REDIRECT|SCOPE|ACCOUNT|LISTENER))$/;
  if (!reasons.test(record.decision + ":" + record.reason))
    throw new Error("INVALID_AUDIT_DECISION");
  if (
    typeof record.clientId !== "string" ||
    typeof record.redirectUri !== "string" ||
    !Array.isArray(record.scopes) ||
    !record.scopes.every((s) => typeof s === "string") ||
    typeof record.account !== "string"
  ) {
    throw new Error("INVALID_AUDIT_RECORD");
  }
  const redirect = loopbackUri(record.redirectUri);
  const fd = checkedFile(
    path,
    requireUid(options.expectedUid ?? process.getuid?.()),
    fs.O_WRONLY | fs.O_APPEND | fs.O_CREAT,
  );
  try {
    writeFileSync(
      fd,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        clientId: clientPattern.test(record.clientId) ? record.clientId : null,
        redirectUri: redirect
          ? "http://" + redirect.host + ":" + redirect.port
          : null,
        scopeDigest: digest(JSON.stringify([...new Set(record.scopes)].sort())),
        accountHash: digest(record.account.toLowerCase()),
        decision: record.decision,
        reason: record.reason,
      }) + "\n",
    );
  } finally {
    closeSync(fd);
  }
}
