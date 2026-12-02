// Security policy: tiers, download/upload rules, dialogs, permissions, eval
// and CDP method gating. Pure functions; the Linux host enforces them.

import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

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
  "sh",
  "run",
  "bin",
  "appimage",
  "dmg",
  "pkg",
  "deb",
  "rpm",
  "apk",
  "jar",
]);
const executableMimes =
  /application\/(?:x-msdownload|x-msdos-program|x-msi|x-sh|x-sharedlib|x-executable|vnd\.debian\.binary-package|java-archive)/i;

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
  cdp: { blacklist: string[] };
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
  const requested = (env.EGO_BROWSER_SECURITY ?? "balanced").toLowerCase();
  const tier: SecurityTier = ["strict", "balanced", "open"].includes(requested)
    ? (requested as SecurityTier)
    : "balanced";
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
  const flag = (name: string) => env[name] !== "0";
  const downloadOff = !flag("EGO_BROWSER_POLICY_DOWNLOAD");
  const uploadOff = !flag("EGO_BROWSER_POLICY_UPLOAD");
  const dialogOff = !flag("EGO_BROWSER_POLICY_DIALOG");
  const permOff = !flag("EGO_BROWSER_POLICY_PERM");
  const evalOff = !flag("EGO_BROWSER_POLICY_EVAL");
  const auditOff = !flag("EGO_BROWSER_POLICY_AUDIT");
  return {
    tier,
    download: {
      maxBytes: (strict ? 100 : 512) * 1024 * 1024,
      allowExecutable:
        downloadOff || env.EGO_BROWSER_ALLOW_EXEC_DOWNLOAD === "1",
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
        : {
            mode: "hold",
            ttlMs: Number(env.EGO_BROWSER_DIALOG_TTL_MS) || 60_000,
          },
    permissions: {
      enforce: !permOff,
      denied: permOff ? [] : permissionNames,
      allowSanitizedClipboard: true,
    },
    eval: evalOff
      ? { mode: "allow-audit", optIn: true }
      : strict
        ? {
            mode: "require-opt-in",
            optIn: env.EGO_BROWSER_ALLOW_EVAL === "1",
          }
        : { mode: "allow-audit", optIn: true },
    cdp: {
      blacklist: [
        "Browser.setDownloadBehavior",
        "Browser.grantPermissions",
        "Browser.setPermission",
        "Network.getAllCookies",
        "Network.getCookies",
        "Storage.getCookies",
        "Storage.setCookies",
        "Storage.clearCookies",
        "Fetch.enable",
        "Fetch.disable",
        "Page.setBypassCSP",
        "Target.exposeDevToolsProtocol",
        "IO.read",
      ],
    },
    audit: { enabled: !auditOff, hashChain: strict && !auditOff },
  };
}

/** Strip path separators, control characters and normalize/truncate to 128 bytes. */
export function sanitizeDownloadName(name: unknown): string {
  const raw = String(name ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\\/g, "/");
  const base = (raw.split("/").pop() ?? "").replace(/^\.+/, "_") || "download";
  let result = base;
  while (Buffer.byteLength(result, "utf8") > 128)
    result = [...result].slice(0, -1).join("");
  return result || "download";
}

export function isExecutableDownload(name: string, mime?: string): boolean {
  const parts = name.toLowerCase().split(".");
  const last = parts.at(-1) ?? "";
  if (executableExtensions.has(last)) return true;
  if (parts.length >= 3) {
    const second = parts.at(-2) ?? "";
    if (executableExtensions.has(second)) return true;
  }
  return Boolean(mime && executableMimes.test(mime));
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
  const name = sanitizeDownloadName(input.name);
  if (
    !policy.download.allowExecutable &&
    isExecutableDownload(name, input.mime)
  )
    return { blocked: "download_executable" };
  const bytes = Math.max(input.totalBytes ?? 0, input.receivedBytes ?? 0);
  if (bytes > policy.download.maxBytes)
    return { blocked: "download_too_large" };
  return {};
}

const secretPathSuffixes = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  ".config/gh",
  ".config/google-chrome",
  ".config/chromium",
  ".docker/config.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".pem",
  ".env",
];

function under(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export type UploadRequest = {
  files: string[];
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  agentWorkspace?: string;
  uploadRoots?: string[];
  cwd?: string;
};

export async function assertUploadAllowed(request: UploadRequest) {
  const env = request.env ?? process.env;
  const policy = resolveSecurityPolicy(env);
  if (policy.upload.maxFiles === Infinity && policy.tier === "open")
    return summarizeUploads(request.files, Infinity);
  if (request.files.length > policy.upload.maxFiles)
    throw new PolicyError("upload_too_many_files");
  const home = env.HOME || homedir();
  const roots = [
    request.cwd && request.cwd !== home && request.cwd !== "/"
      ? request.cwd
      : undefined,
    request.agentWorkspace,
    tmpdir(),
    request.stateDir ? join(request.stateDir, "downloads") : undefined,
    ...(request.uploadRoots ?? []),
  ].filter((item): item is string => Boolean(item));
  const deniedRoots = [home, ...roots.map((root) => root)];
  const blacklist = [
    ...secretPathSuffixes.map((suffix) => join(home, suffix)),
    "/proc",
    "/sys",
    "/dev",
    "/etc/shadow",
  ];
  const results = [];
  let total = 0;
  for (const file of request.files) {
    if (file.includes("..")) throw new PolicyError("upload_path_traversal");
    const resolved = resolve(file);
    let real: string;
    try {
      real = await realpath(resolved);
    } catch {
      throw new PolicyError("upload_missing_file");
    }
    if (blacklist.some((entry) => under(entry, real) || real === entry))
      throw new PolicyError("upload_sensitive_path");
    if (!roots.some((root) => under(resolve(root), real)))
      throw new PolicyError("upload_outside_roots");
    let info;
    try {
      info = await lstat(real);
    } catch {
      throw new PolicyError("upload_missing_file");
    }
    if (!info.isFile()) throw new PolicyError("upload_not_regular_file");
    if (info.size > policy.upload.maxFileBytes)
      throw new PolicyError("upload_file_too_large");
    total += info.size;
    if (total > policy.upload.totalBytes)
      throw new PolicyError("upload_total_too_large");
    const sha256 =
      info.size <= 50 * 1024 * 1024 ? await hashFile(real) : undefined;
    results.push({
      name: basename(real),
      size: info.size,
      ...(sha256 ? { sha256 } : {}),
    });
  }
  return { count: results.length, totalBytes: total, files: results };
}

async function summarizeUploads(files: string[], _limit: number) {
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

async function hashFile(path: string) {
  const { readFile } = await import("node:fs/promises");
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

export function cdpBlocked(policy: SecurityPolicy, method: string): boolean {
  if (policy.tier === "open") return false;
  return policy.cdp.blacklist.includes(method);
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
