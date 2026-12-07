// Security policy: tiers, download/upload rules, dialogs, permissions, eval
// and CDP method gating. Pure functions; the Linux host enforces them.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export type SecurityTier = "strict" | "balanced" | "open";

export class PolicyError extends Error {
  error_code = "EGO_POLICY_DENIED";
  reason: string;
  constructor(reason: string, message = `Policy denied: ${reason}`) {
    super(message);
    this.name = "PolicyError";
    this.reason = reason;
  }
}

const executableExtensions = new Set([
  "exe",
  "msi",
  "bat",
  "cmd",
  "com",
  "scr",
  "ps1",
  "vbs",
  "vbe",
  "js",
  "jse",
  "wsf",
  "hta",
  "lnk",
  "reg",
  "py",
  "pl",
  "sh",
  "run",
  "bin",
  "dll",
  "so",
  "appimage",
  "dmg",
  "pkg",
  "deb",
  "rpm",
  "apk",
  "jar",
  "desktop",
  "command",
  "app",
  "msix",
  "appx",
  "jnlp",
  "crx",
]);
const executableMimes = new Set([
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/x-msi",
  "application/x-sh",
  "application/x-sharedlib",
  "application/x-executable",
  "application/x-dosexec",
  "application/x-mach-binary",
  "application/x-shellscript",
  "application/x-rpm",
  "application/vnd.debian.binary-package",
  "application/vnd.microsoft.portable-executable",
  "application/vnd.android.package-archive",
  "application/java-archive",
]);
const balancedCdpBlacklist = [
  "Browser.setDownloadBehavior",
  "Browser.grantPermissions",
  "Browser.setPermission",
  "Network.getAllCookies",
  "Network.getCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Fetch.*",
  "Page.setBypassCSP",
  "Page.setDownloadBehavior",
  "Page.setInterceptFileChooserDialog",
  "Page.addScriptToEvaluateOnNewDocument",
  "Runtime.compileScript",
  "Runtime.runScript",
  "Runtime.addBinding",
  "Runtime.removeBinding",
  "Debugger.evaluateOnCallFrame",
  "Security.setIgnoreCertificateErrors",
  "Target.exposeDevToolsProtocol",
  "IO.read",
];
const strictCdpAllowed = [
  "Accessibility.",
  "Animation.",
  "CSS.",
  "DOM.",
  "Emulation.",
  "Input.",
  "Log.",
  "Overlay.",
  "Page.",
  "Performance.",
  "Runtime.",
];

export type SecurityPolicy = {
  tier: SecurityTier;
  download: {
    maxBytes: number;
    allowExecutable: boolean;
    taskBudgetBytes: number;
  };
  upload: { maxFiles: number; maxFileBytes: number; totalBytes: number };
  dialog: { mode: "hold" | "immediate"; ttlMs: number };
  permissions: {
    enforce: boolean;
    denied: string[];
    allowSanitizedClipboard: boolean;
  };
  eval: { mode: "allow-audit" | "require-opt-in"; optIn: boolean };
  cdp: { blacklist: string[]; allowed?: string[] };
  audit: { enabled: boolean; hashChain: boolean };
};

// Chrome 158 accepts these CDP PermissionTypes. audioCapture/videoCapture are
// exposed as microphone/camera; midiSysex is covered by midi. Clipboard,
// idle-detection and sensors names are rejected by this Chrome build.
const permissionNames = [
  "geolocation",
  "notifications",
  "camera",
  "microphone",
  "midi",
];

export function resolveSecurityPolicy(
  env: NodeJS.ProcessEnv = process.env,
): SecurityPolicy {
  const requested = String(env.EGO_BROWSER_SECURITY ?? "balanced")
    .trim()
    .toLowerCase();
  // Unknown values fail closed instead of silently selecting balanced.
  const tier: SecurityTier =
    requested === "open" || requested === "balanced" ? requested : "strict";
  if (tier === "open") {
    return {
      tier: "open",
      download: {
        maxBytes: Infinity,
        allowExecutable: true,
        taskBudgetBytes: Infinity,
      },
      upload: {
        maxFiles: Infinity,
        maxFileBytes: Infinity,
        totalBytes: Infinity,
      },
      dialog: { mode: "hold", ttlMs: 0 },
      permissions: {
        enforce: false,
        denied: [],
        allowSanitizedClipboard: true,
      },
      eval: { mode: "allow-audit", optIn: true },
      cdp: { blacklist: [] },
      audit: {
        enabled: env.EGO_BROWSER_POLICY_AUDIT === "1",
        hashChain: false,
      },
    };
  }
  const strict = tier === "strict";
  // Strict ignores every per-feature rollback flag; only the tier itself can
  // opt out of strict enforcement.
  const flag = (name: string) => (strict ? true : env[name] !== "0");
  const downloadOff = !flag("EGO_BROWSER_POLICY_DOWNLOAD");
  const uploadOff = !flag("EGO_BROWSER_POLICY_UPLOAD");
  const dialogOff = !flag("EGO_BROWSER_POLICY_DIALOG");
  const permOff = !flag("EGO_BROWSER_POLICY_PERM");
  const evalOff = !flag("EGO_BROWSER_POLICY_EVAL");
  const auditOff = !flag("EGO_BROWSER_POLICY_AUDIT");
  const ttlRaw = Number(env.EGO_BROWSER_DIALOG_TTL_MS);
  const ttlMs =
    Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.floor(ttlRaw) : 60_000;
  return {
    tier,
    download: {
      maxBytes: downloadOff ? Infinity : (strict ? 100 : 512) * 1024 * 1024,
      allowExecutable:
        downloadOff || (!strict && env.EGO_BROWSER_ALLOW_EXEC_DOWNLOAD === "1"),
      taskBudgetBytes: 2 * 1024 * 1024 * 1024,
    },
    upload: {
      maxFiles: uploadOff ? Infinity : 20,
      maxFileBytes: uploadOff ? Infinity : 100 * 1024 * 1024,
      totalBytes: uploadOff ? Infinity : 500 * 1024 * 1024,
    },
    dialog: dialogOff
      ? { mode: "hold", ttlMs: 0 }
      : strict
        ? { mode: "immediate", ttlMs: 0 }
        : { mode: "hold", ttlMs },
    permissions: {
      enforce: !permOff,
      denied: permOff ? [] : permissionNames,
      allowSanitizedClipboard: true,
    },
    eval: evalOff
      ? { mode: "allow-audit", optIn: true }
      : strict
        ? { mode: "require-opt-in", optIn: false }
        : { mode: "allow-audit", optIn: true },
    cdp: strict
      ? { blacklist: balancedCdpBlacklist, allowed: strictCdpAllowed }
      : { blacklist: balancedCdpBlacklist },
    audit: { enabled: strict || !auditOff, hashChain: strict && !auditOff },
  };
}

const windowFormats = /[\p{Cf}\u0000-\u001f\u007f]/gu;

/** Normalize a suggested download name without truncating it. */
function normalizedDownloadBase(name: unknown): string {
  const raw = String(name ?? "")
    .normalize("NFKC")
    .replace(windowFormats, "")
    .replace(/\\/g, "/");
  const base = raw.split("/").pop() ?? "";
  const colon = base.indexOf(":");
  const withoutStream = colon >= 0 ? base.slice(0, colon) : base;
  return withoutStream.replace(/[. ]+$/g, "");
}

function truncateBytes(value: string, max: number): string {
  // Bound the work first; the scan only ever walks 512 code points.
  let text = [...value].slice(0, 512).join("");
  while (text && Buffer.byteLength(text, "utf8") > max)
    text = [...text].slice(0, -1).join("");
  return text;
}

/** Strip path separators, control characters and normalize/truncate to 128 bytes. */
export function sanitizeDownloadName(name: unknown): string {
  const base = normalizedDownloadBase(name).replace(/^\.+/, "_") || "download";
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 ? base.slice(dot) : "";
  let stem = dot > 0 ? base.slice(0, dot) : base;
  const extensionBytes = Buffer.byteLength(extension, "utf8");
  if (extensionBytes >= 128) return truncateBytes(base, 128) || "download";
  const stemBudget = 128 - extensionBytes;
  if (Buffer.byteLength(stem, "utf8") > stemBudget)
    stem = truncateBytes(stem, stemBudget);
  return (stem || "_") + extension;
}

export function isExecutableDownload(name: string, mime?: string): boolean {
  const normalized = normalizedDownloadBase(name).toLowerCase();
  // Inspect every dot-delimited segment so `a.exe.b.txt` and trailing dots or
  // NTFS streams cannot hide the executable extension.
  const segments = normalized.split(".").filter(Boolean);
  if (segments.some((segment) => executableExtensions.has(segment)))
    return true;
  if (!mime) return false;
  const type = String(mime).split(";")[0].trim().toLowerCase();
  return executableMimes.has(type);
}

export function downloadDecision(
  policy: SecurityPolicy,
  input: {
    name: string;
    mime?: string;
    totalBytes?: number;
    receivedBytes?: number;
  },
): { blocked?: "download_executable" | "download_too_large" } {
  if (policy.tier === "open") return {};
  if (
    !policy.download.allowExecutable &&
    isExecutableDownload(input.name, input.mime)
  )
    return { blocked: "download_executable" };
  const bytes = Math.max(input.totalBytes ?? 0, input.receivedBytes ?? 0);
  if (bytes > policy.download.maxBytes)
    return { blocked: "download_too_large" };
  return {};
}

const secretDirSuffixes = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".mozilla",
  ".password-store",
  ".local/share/keyrings",
  ".config/gcloud",
  ".config/gh",
  ".config/google-chrome",
  ".config/google-chrome-for-testing",
  ".config/chromium",
  ".config/BraveSoftware",
  ".config/microsoft-edge",
  ".config/1Password",
  ".config/keepassxc",
  ".docker",
];
const secretFileSuffixes = [
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  ".wget-hsts",
  ".bash_history",
  ".zsh_history",
  ".python_history",
  ".mysql_history",
  ".psql_history",
];
const secretFilePatterns = [
  /^\.env(?:$|\.)/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^id_[a-z0-9_.-]+$/i,
];
const systemSecretDirs = [
  "/proc",
  "/sys",
  "/dev",
  "/etc/ssh",
  "/etc/sudoers.d",
  "/etc/ssl/private",
  "/root",
];
const systemSecretFiles = [
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/sudoers",
  "/etc/passwd-",
];

function under(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

/** A root that would expose the home directory itself or all of `/`. */
function unsafeRoot(root: string, home: string): boolean {
  return root === "/" || root === home || under(root, home);
}

export type UploadContext = {
  policy: SecurityPolicy;
  home: string;
  roots: string[];
  secretDirs: string[];
  secretFiles: string[];
  secretNames: RegExp[];
};

export type UploadContextOptions = {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  agentWorkspace?: string;
  uploadRoots?: string[];
  cwd?: string;
  // Tests point this at an isolated directory; production uses tmpdir().
  tempDir?: string;
};

/**
 * Snapshot the host-side upload policy once. Request payloads never feed into
 * this context, so a client cannot relax roots or tier per call.
 */
export function createUploadContext(
  options: UploadContextOptions = {},
): UploadContext {
  const env = options.env ?? process.env;
  const home = resolve(env.HOME || homedir());
  const candidates = [
    options.cwd && options.cwd !== home && options.cwd !== "/"
      ? resolve(options.cwd)
      : undefined,
    options.agentWorkspace ? resolve(options.agentWorkspace) : undefined,
    options.tempDir ? resolve(options.tempDir) : tmpdir(),
    options.stateDir ? join(resolve(options.stateDir), "downloads") : undefined,
    ...(options.uploadRoots ?? []).map((root) => resolve(root)),
  ].filter((item): item is string => Boolean(item));
  return {
    policy: resolveSecurityPolicy(env),
    home,
    roots: [...new Set(candidates.filter((root) => !unsafeRoot(root, home)))],
    secretDirs: [
      ...secretDirSuffixes.map((suffix) => join(home, suffix)),
      ...systemSecretDirs,
    ],
    secretFiles: [
      ...secretFileSuffixes.map((suffix) => join(home, suffix)),
      ...systemSecretFiles,
    ],
    secretNames: secretFilePatterns,
  };
}

export async function assertUploadAllowed(
  files: string[],
  context: UploadContext,
) {
  const { policy } = context;
  if (policy.tier === "open" && policy.upload.maxFiles === Infinity)
    return summarizeUploads(files);
  if (files.length > policy.upload.maxFiles)
    throw new PolicyError("upload_too_many_files");
  const home = await realpath(context.home).catch(() => context.home);
  const secretDirs = await Promise.all(
    context.secretDirs.map((path) => realpath(path).catch(() => path)),
  );
  const secretFiles = await Promise.all(
    context.secretFiles.map((path) => realpath(path).catch(() => path)),
  );
  const roots = (
    await Promise.all(
      context.roots.map((path) => realpath(path).catch(() => path)),
    )
  ).filter((root) => !unsafeRoot(root, home));
  const results = [];
  let total = 0;
  for (const file of files) {
    if (
      String(file)
        .split(/[\\/]+/)
        .includes("..")
    )
      throw new PolicyError("upload_path_traversal");
    const resolved = resolve(file);
    let real: string;
    try {
      real = await realpath(resolved);
    } catch {
      throw new PolicyError("upload_missing_file");
    }
    const name = basename(real);
    if (
      secretDirs.some((entry) => under(entry, real)) ||
      secretFiles.includes(real) ||
      context.secretNames.some((pattern) => pattern.test(name))
    )
      throw new PolicyError("upload_sensitive_path");
    if (!roots.some((root) => under(root, real)))
      throw new PolicyError("upload_outside_roots");
    let handle;
    try {
      // O_NOFOLLOW closes the race between realpath() and the read: a symlink
      // swapped in at the resolved path fails with ELOOP.
      handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error: any) {
      throw new PolicyError(
        error?.code === "ELOOP" ? "upload_symlink" : "upload_missing_file",
      );
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new PolicyError("upload_not_regular_file");
      if (info.nlink > 1) throw new PolicyError("upload_hardlink");
      if (info.size > policy.upload.maxFileBytes)
        throw new PolicyError("upload_file_too_large");
      total += info.size;
      if (total > policy.upload.totalBytes)
        throw new PolicyError("upload_total_too_large");
      const sha256 =
        info.size <= 50 * 1024 * 1024
          ? createHash("sha256")
              .update(await handle.readFile())
              .digest("hex")
          : undefined;
      results.push({ name, size: info.size, ...(sha256 ? { sha256 } : {}) });
    } finally {
      await handle.close();
    }
  }
  return { count: results.length, totalBytes: total, files: results };
}

async function summarizeUploads(files: string[]) {
  const results = [];
  for (const file of files) {
    const info = await stat(file);
    results.push({ name: basename(file), size: info.size });
  }
  return {
    count: results.length,
    totalBytes: results.reduce((sum, item) => sum + item.size, 0),
    files: results,
  };
}

function cdpEntryMatches(entry: string, method: string): boolean {
  if (entry.endsWith(".*")) return method.startsWith(entry.slice(0, -1));
  return entry === method;
}

export function cdpBlocked(policy: SecurityPolicy, method: string): boolean {
  if (policy.tier === "open") return false;
  if (policy.cdp.blacklist.some((entry) => cdpEntryMatches(entry, method)))
    return true;
  if (policy.cdp.allowed)
    return !policy.cdp.allowed.some((prefix) => method.startsWith(prefix));
  return false;
}

export function evalDenied(
  policy: SecurityPolicy,
  expression: string,
): { denied: boolean; sha256: string; length: number } {
  const source = String(expression ?? "");
  const sha256 = createHash("sha256").update(source).digest("hex");
  return {
    denied: policy.eval.mode === "require-opt-in" && !policy.eval.optIn,
    sha256,
    length: source.length,
  };
}

export type DialogKind = "alert" | "confirm" | "prompt" | "beforeunload";

export function dialogKind(type: unknown): DialogKind {
  const value = String(type ?? "").toLowerCase();
  return ["alert", "confirm", "prompt", "beforeunload"].includes(value)
    ? (value as DialogKind)
    : "alert";
}

export function dialogDecision(
  policy: SecurityPolicy,
  kind: DialogKind,
): { accept: boolean; promptText: string | null; hold: boolean } {
  if (policy.dialog.mode === "hold")
    return { accept: false, promptText: null, hold: true };
  return {
    accept: kind === "alert",
    promptText: null,
    hold: false,
  };
}
