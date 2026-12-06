import {
  accessSync,
  constants as fsConstants,
  existsSync,
  statSync,
} from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { stderr as processStderr, stdout as processStdout } from "node:process";

export type BlockedSurfacesConfig = {
  schemaVersion: 1;
  blockNotificationCenter: boolean;
  blockedBundles: string[];
  blockedPatterns: string[];
  blockedUrlHosts: string[];
  allowedBundles: string[];
  allowedTerms: string[];
};

export type RouterTier =
  | "blocked"
  | "tier1_cli_api"
  | "tier2_cairn_web"
  | "tier3_cua_desktop";

export type RouterGuardInput = {
  tool?: string;
  cmd?: string;
  command?: string;
  url?: string;
  app?: string;
  bundle?: string;
  bundleId?: string;
  prompt?: string;
  input?: string;
  text?: string;
  target?: string;
};

export type RouterGuardResult = {
  decision: "allow" | "deny";
  tier: RouterTier;
  reason: string;
  matchedRule?: string;
  recommendedTool?: string;
};

export type TaskRouteResult = {
  tier: RouterTier;
  decision: "allow" | "deny";
  reason: string;
  recommendedTool: string;
  matchedRule?: string;
};

export type RouterDoctorStatus = "ok" | "warn" | "fail";

export type RouterDoctorCheck = {
  name: string;
  status: RouterDoctorStatus;
  detail: string;
};

export type RouterDoctorReport = {
  status: RouterDoctorStatus;
  strict: boolean;
  summary: { ok: number; warn: number; fail: number };
  checks: RouterDoctorCheck[];
};

export type WritableLike = {
  write(chunk: string): unknown;
};

export type RunRouterCliOptions = {
  argv?: string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
};

export type RouterAgentId = "claude" | "codex" | "antigravity";

export const ROUTER_MARKER_START = "<!-- cairn-router:start -->";
export const ROUTER_MARKER_END = "<!-- cairn-router:end -->";

const GUARDED_DESKTOP_TOOLS = ["agent-desktop", "cua-driver", "lcu"] as const;
const GUARDED_DESKTOP_VERBS = [
  "snapshot",
  "screenshot",
  "find",
  "press",
  "click",
  "focus-window",
] as const;

const NOTIFICATION_CENTER_BUNDLES = [
  "com.apple.notificationcenterui",
  "com.apple.UserNotificationCenter",
] as const;

const NOTIFICATION_CENTER_PATTERNS = [
  "Notification Center",
  "NotificationCenter",
  "UserNotificationCenter",
  "通知中心",
] as const;

const ROUTER_MANAGED_RULE_BLOCK = [
  ROUTER_MARKER_START,
  "## Cairn 3-Tier Cross-Agent Router",
  "",
  "- **Tier 1 (`tier1_cli_api`)**: Prefer local CLI tools, git, filesystem operations, and REST/GraphQL APIs first.",
  "- **Tier 2 (`tier2_cairn_web`)**: Use Cairn (`cairn`) for HTTP/HTTPS URLs, DOM inspection, SPAs, and authenticated web flows.",
  "- **Tier 3 (`tier3_cua_desktop`)**: Escalate to scoped desktop automation (`cua-driver` / `agent-desktop`) with explicit `--app`, `--window-id`, or `@snapshot:` refs only for native desktop GUI apps and OS dialogs.",
  "- **Layer 0 Private-Surface Guard**: Before invoking browser or desktop automation on sensitive targets, validate with `cairn router guard`. Private messengers (`WeChat`/`微信`, `iMessage`, `WhatsApp`, `Telegram`, `Signal`), credential vaults (`1Password`, `Bitwarden`, `Keychain Access`, `KeePassXC`, `Seahorse`), and OS notification surfaces are blocked; work surfaces (`WeCom`/`企业微信`, `WeChat Official Accounts`/`微信公众号`, `WeRead`/`微信读书`) are exempted unless paired with a blocked target.",
  ROUTER_MARKER_END,
].join("\n");

/**
 * Returns the default Layer 0 blocked-surfaces policy blocking private
 * messengers, credential vaults, and notification centers while exempting
 * work-scoped surfaces such as WeCom, Official Accounts, and WeRead.
 */
export function defaultBlockedSurfaces(): BlockedSurfacesConfig {
  return {
    schemaVersion: 1,
    blockNotificationCenter: true,
    blockedBundles: [
      "com.tencent.xinWeChat",
      "com.tencent.WeChat",
      "com.apple.MobileSMS",
      "net.whatsapp.WhatsApp",
      "ru.keepcoder.Telegram",
      "org.whispersystems.signal-desktop",
      "com.1password.1password",
      "com.agilebits.onepassword7",
      "com.bitwarden.desktop",
      "com.apple.keychainaccess",
      "org.keepassxc.keepassxc",
      "org.gnome.seahorse",
    ],
    blockedPatterns: [
      "WeChat",
      "微信",
      "WeChatAppEx",
      "iMessage",
      "WhatsApp",
      "Telegram",
      "Signal",
      "1Password",
      "Bitwarden",
      "Keychain Access",
      "钥匙串访问",
      "KeePassXC",
      "Seahorse",
    ],
    blockedUrlHosts: [
      "web.wechat.com",
      "wx.qq.com",
      "wx2.qq.com",
      "filehelper.weixin.qq.com",
      "web.whatsapp.com",
      "web.telegram.org",
      "1password.com",
      "vault.bitwarden.com",
    ],
    allowedBundles: ["com.tencent.WeWorkMac", "com.tencent.weread"],
    allowedTerms: [
      "WeCom",
      "企业微信",
      "企微",
      "work.weixin.qq.com",
      "WeChat Official Accounts",
      "微信公众号",
      "mp.weixin.qq.com",
      "WeRead",
      "微信读书",
    ],
  };
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

/**
 * Strictly parses and validates a blocked-surfaces JSON string or object.
 * Fails closed on malformed JSON, non-objects, unknown schemaVersion, or
 * invalid field types.
 */
export function parseBlockedSurfacesConfig(
  raw: unknown,
):
  | { ok: true; config: BlockedSurfacesConfig }
  | { ok: false; reason: "invalid_config"; error: string } {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return {
        ok: false,
        reason: "invalid_config",
        error: `malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "invalid_config",
      error: "config must be a JSON object",
    };
  }

  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    return {
      ok: false,
      reason: "invalid_config",
      error: `unsupported schemaVersion: ${String(record.schemaVersion)}`,
    };
  }
  if (typeof record.blockNotificationCenter !== "boolean") {
    return {
      ok: false,
      reason: "invalid_config",
      error: "blockNotificationCenter must be a boolean",
    };
  }

  const requiredArrays = [
    "blockedBundles",
    "blockedPatterns",
    "blockedUrlHosts",
    "allowedBundles",
    "allowedTerms",
  ] as const;
  for (const field of requiredArrays) {
    if (!isStringArray(record[field])) {
      return {
        ok: false,
        reason: "invalid_config",
        error: `${field} must be a string[]`,
      };
    }
  }

  return {
    ok: true,
    config: {
      schemaVersion: 1,
      blockNotificationCenter: record.blockNotificationCenter,
      blockedBundles: [...(record.blockedBundles as string[])],
      blockedPatterns: [...(record.blockedPatterns as string[])],
      blockedUrlHosts: [...(record.blockedUrlHosts as string[])],
      allowedBundles: [...(record.allowedBundles as string[])],
      allowedTerms: [...(record.allowedTerms as string[])],
    },
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiToken(value: string): boolean {
  return /^[\x20-\x7e]+$/.test(value);
}

function buildTermRegex(rawTerm: string): RegExp | null {
  const term = rawTerm.normalize("NFKC").trim();
  if (!term) return null;
  const escaped = escapeRegex(term);
  if (isAsciiToken(term)) {
    const startsWord = /^[a-z0-9]/i.test(term);
    const endsWord = /[a-z0-9]$/i.test(term);
    const prefix = startsWord ? "(?<![a-z0-9])" : "";
    const suffix = endsWord ? "(?![a-z0-9])" : "";
    return new RegExp(`${prefix}${escaped}${suffix}`, "gi");
  }
  return new RegExp(escaped, "gi");
}

function normalizeHostEntry(rawHost: string): string {
  return rawHost
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/^\*\./, "")
    .replace(/\.+$/, "");
}

function hostMatchesRule(hostname: string, rawRule: string): boolean {
  const cleanHost = hostname
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "");
  const rule = normalizeHostEntry(rawRule);
  if (!cleanHost || !rule) return false;
  return cleanHost === rule || cleanHost.endsWith(`.${rule}`);
}

function extractUrlHosts(text: string): string[] {
  const hosts: string[] = [];
  const urlMatches = text.match(/https?:\/\/[^\s"'`<>()[\]{}]+/gi) ?? [];
  for (const rawUrl of urlMatches) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) {
        hosts.push(
          parsed.hostname.normalize("NFKC").toLowerCase().replace(/\.+$/, ""),
        );
      }
    } catch {
      // Ignore malformed inline snippets; raw host pattern check still runs below.
    }
  }
  return hosts;
}

function parseExplicitUrlHost(rawUrl: string): string | null {
  const trimmed = rawUrl.normalize("NFKC").trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    if (
      !/^[a-z]+:/i.test(trimmed) &&
      /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(trimmed)
    ) {
      try {
        return new URL(`https://${trimmed}`).hostname
          .toLowerCase()
          .replace(/\.+$/, "");
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Replaces exempt bundles/terms with spaces (never empty string) so adjacent
 * characters cannot concatenate into false positives while leaving any separate
 * blocked term in mixed-target inputs exposed for matching.
 */
function sanitizeSurfaceText(text: string): string {
  return text.normalize("NFKC").replace(/\p{Cf}/gu, "");
}

function maskAllowedTerms(text: string, config: BlockedSurfacesConfig): string {
  const terms = [...config.allowedTerms, ...config.allowedBundles]
    .map((t) => sanitizeSurfaceText(t).trim())
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);

  let masked = sanitizeSurfaceText(text);
  for (const term of terms) {
    const regex = buildTermRegex(term);
    if (regex) {
      masked = masked.replace(regex, " ");
    }
  }
  return masked;
}

function isAllowedHost(
  hostname: string,
  config: BlockedSurfacesConfig,
): boolean {
  return [...config.allowedTerms, ...config.allowedBundles].some((entry) => {
    const candidate = entry.normalize("NFKC").trim().toLowerCase();
    return candidate.includes(".") && hostMatchesRule(hostname, candidate);
  });
}

function matchHostInText(maskedText: string, rawHost: string): boolean {
  const rule = normalizeHostEntry(rawHost);
  if (!rule) return false;
  const regex = new RegExp(
    `(?<![a-z0-9.-])(?:[a-z0-9-]+\\.)*${escapeRegex(rule)}(?![a-z0-9-])`,
    "i",
  );
  return regex.test(maskedText);
}

function normalizeInput(input: string | RouterGuardInput): {
  tool: string;
  cmd: string;
  url: string;
  app: string;
  bundle: string;
  fields: string[];
  combinedText: string;
} {
  if (typeof input === "string") {
    return {
      tool: "",
      cmd: input,
      url: "",
      app: "",
      bundle: "",
      fields: [input],
      combinedText: input,
    };
  }
  const tool = (input.tool ?? "").trim();
  const cmd = (input.cmd ?? input.command ?? "").trim();
  const url = (input.url ?? "").trim();
  const app = (input.app ?? "").trim();
  const bundle = (input.bundle ?? input.bundleId ?? "").trim();
  const extra = [input.prompt, input.input, input.text, input.target]
    .map((v) => (v ?? "").trim())
    .filter(Boolean);
  const fields = [tool, cmd, url, app, bundle, ...extra].filter(Boolean);
  return {
    tool,
    cmd,
    url,
    app,
    bundle,
    fields,
    combinedText: fields.join(" "),
  };
}

function checkBlockedSurfaces(
  norm: ReturnType<typeof normalizeInput>,
  config: BlockedSurfacesConfig,
): RouterGuardResult | null {
  // Parse URL hosts before masking allowedTerms so userinfo tricks like
  // https://mp.weixin.qq.com@web.wechat.com/ resolve to web.wechat.com.
  const urlHosts: string[] = [];
  if (norm.url) {
    const parsedHost = parseExplicitUrlHost(norm.url);
    if (parsedHost) urlHosts.push(parsedHost);
  }
  for (const field of norm.fields) {
    urlHosts.push(...extractUrlHosts(field));
  }

  for (const host of urlHosts) {
    if (isAllowedHost(host, config)) continue;
    for (const blockedHost of config.blockedUrlHosts) {
      if (hostMatchesRule(host, blockedHost)) {
        return {
          decision: "deny",
          tier: "blocked",
          reason: "blocked_url_host",
          matchedRule: blockedHost,
        };
      }
    }
  }

  const maskedFields = norm.fields.map((field) =>
    maskAllowedTerms(field, config),
  );

  for (const masked of maskedFields) {
    for (const blockedHost of config.blockedUrlHosts) {
      if (matchHostInText(masked, blockedHost)) {
        return {
          decision: "deny",
          tier: "blocked",
          reason: "blocked_url_host",
          matchedRule: blockedHost,
        };
      }
    }

    for (const bundleRule of config.blockedBundles) {
      const regex = buildTermRegex(bundleRule);
      if (regex && regex.test(masked)) {
        return {
          decision: "deny",
          tier: "blocked",
          reason: "blocked_bundle",
          matchedRule: bundleRule,
        };
      }
    }

    if (config.blockNotificationCenter) {
      for (const ncRule of [
        ...NOTIFICATION_CENTER_BUNDLES,
        ...NOTIFICATION_CENTER_PATTERNS,
      ]) {
        const regex = buildTermRegex(ncRule);
        if (regex && regex.test(masked)) {
          return {
            decision: "deny",
            tier: "blocked",
            reason: "blocked_notification_center",
            matchedRule: ncRule,
          };
        }
      }
    }

    for (const pattern of config.blockedPatterns) {
      const regex = buildTermRegex(pattern);
      if (regex && regex.test(masked)) {
        return {
          decision: "deny",
          tier: "blocked",
          reason: "blocked_surface",
          matchedRule: pattern,
        };
      }
    }
  }

  return null;
}

const GUARDED_TOOL_REGEX = new RegExp(
  `(?:^|[\\s;|&(\\[{"',])(?:[^\\s;|&(\\[{"',]*\\/)?(${GUARDED_DESKTOP_TOOLS.map(escapeRegex).join("|")})(?=$|[\\s;|&)\\]}"',])`,
  "i",
);

const GUARDED_VERB_REGEX = new RegExp(
  `\\b(${GUARDED_DESKTOP_VERBS.join("|")})\\b`,
  "i",
);

const EXPLICIT_DESKTOP_SCOPE_REGEX =
  /(?:^|\s)--(?:app|window-id)(?:=|\s+)(?!--\S)(?:"[^"]+"|'[^']+'|\S+)|@snapshot:[A-Za-z0-9_.:-]+/;

function isGuardedDesktopToolName(toolName: string): boolean {
  const base = toolName.trim().split("/").pop()?.toLowerCase() ?? "";
  return (GUARDED_DESKTOP_TOOLS as readonly string[]).includes(base);
}

function checkDesktopCommandGuards(
  norm: ReturnType<typeof normalizeInput>,
): RouterGuardResult | null {
  const toolTargetsDesktop = isGuardedDesktopToolName(norm.tool);
  const cmdText = norm.cmd;
  const cmdTargetsDesktop = GUARDED_TOOL_REGEX.test(cmdText);

  if (!toolTargetsDesktop && !cmdTargetsDesktop) {
    return null;
  }

  if (/(?:\$\(|\$\{|\$[A-Za-z_0-9@*?#!-]|`)/.test(cmdText)) {
    return {
      decision: "deny",
      tier: "blocked",
      reason: "bypass_shell_expansion",
      matchedRule: "shell_expansion",
    };
  }

  if (/\bxargs\b/i.test(cmdText)) {
    return {
      decision: "deny",
      tier: "blocked",
      reason: "bypass_xargs",
      matchedRule: "xargs",
    };
  }

  if (/\bbatch\b/i.test(cmdText)) {
    return {
      decision: "deny",
      tier: "blocked",
      reason: "bypass_batch",
      matchedRule: "batch",
    };
  }

  if (
    /(?<![a-z0-9_-])(?:\/[^\s]*\/)?(?:bash|sh|zsh|dash|ksh)\s+(?:-[a-z]+\s+)*-[a-z]*c\b/i.test(
      cmdText,
    ) ||
    /(?<![a-z0-9_-])(?:\/[^\s]*\/)?python3?(?:\.\d+)?\s+(?:-[a-z]+\s+)*-[a-z]*c\b/i.test(
      cmdText,
    ) ||
    /(?<![a-z0-9_-])(?:\/[^\s]*\/)?(?:node|perl|ruby|osascript)\s+(?:-[a-z-]+\s+)*(?:-[eE]|--eval(?:=|\s))/i.test(
      cmdText,
    ) ||
    /(?<![a-z0-9_-])(?:\/[^\s]*\/)?php\s+(?:-[a-z]+\s+)*-r\b/i.test(cmdText) ||
    /(?<![a-z0-9_-])(?:\/[^\s]*\/)?(?:pwsh|powershell)\s+(?:-[a-z-]+\s+)*(?:-c|-command)\b/i.test(
      cmdText,
    ) ||
    /\beval\s+/i.test(cmdText)
  ) {
    return {
      decision: "deny",
      tier: "blocked",
      reason: "bypass_script_wrapper",
      matchedRule: "script_wrapper",
    };
  }

  if (/(?<!\|)\|(?!\|)|</.test(cmdText)) {
    return {
      decision: "deny",
      tier: "blocked",
      reason: "bypass_shell_redirection",
      matchedRule: "shell_pipe_or_redirect",
    };
  }

  const segments = cmdText
    .split(/(?:&&|\|\||[;|\n])+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const segment of segments) {
    const segmentNeedsScope =
      toolTargetsDesktop || GUARDED_TOOL_REGEX.test(segment);
    if (!segmentNeedsScope) continue;
    const verbMatch = segment.match(GUARDED_VERB_REGEX);
    if (!verbMatch) continue;
    const hasScopeInSegment = EXPLICIT_DESKTOP_SCOPE_REGEX.test(segment);
    const hasExplicitAppInput =
      toolTargetsDesktop &&
      !cmdTargetsDesktop &&
      (norm.app.length > 0 || norm.bundle.length > 0);
    if (!hasScopeInSegment && !hasExplicitAppInput) {
      return {
        decision: "deny",
        tier: "blocked",
        reason: "unscoped_desktop_action",
        matchedRule: verbMatch[1].toLowerCase(),
      };
    }
  }

  return null;
}

function classifyAllowedTier(norm: ReturnType<typeof normalizeInput>): {
  tier: Exclude<RouterTier, "blocked">;
  reason: string;
  recommendedTool: string;
} {
  const combined = norm.combinedText;
  const toolTargetsDesktop = isGuardedDesktopToolName(norm.tool);

  if (
    toolTargetsDesktop ||
    GUARDED_TOOL_REGEX.test(combined) ||
    norm.app.length > 0 ||
    norm.bundle.length > 0 ||
    /\b(?:iphone mirroring|final cut|davinci resolve|premiere|blender|finder|system settings|os dialog|file dialog|native app|desktop app|gui app)\b/i.test(
      combined,
    ) ||
    /企业微信|微信读书/.test(combined)
  ) {
    return {
      tier: "tier3_cua_desktop",
      reason: "native_desktop_surface",
      recommendedTool: toolTargetsDesktop
        ? norm.tool.trim().split("/").pop() || "cua-driver"
        : GUARDED_TOOL_REGEX.test(combined)
          ? (combined.match(GUARDED_TOOL_REGEX)?.[1] ?? "cua-driver")
          : "cua-driver",
    };
  }

  const hasWebCues =
    norm.url.length > 0 ||
    /https?:\/\/\S+/i.test(combined) ||
    /\b(?:dom|spa|webpage|web app|web login|browser|cairn|oauth|playwright|chromium|mp\.weixin\.qq\.com|work\.weixin\.qq\.com)\b/i.test(
      combined,
    ) ||
    /微信公众号/.test(combined);

  const hasStrongCliApiCues =
    /\b(?:curl|wget|gh|httpie|jq|git|npm|pnpm|yarn|node|python3?|rest api|graphql|cli|local file)\b/i.test(
      combined,
    );

  const hasInteractiveBrowserVerb =
    /\b(?:dom|spa|web login|browser|cairn|oauth|click|snapshot|login page|open https?:\/\/|navigate)\b/i.test(
      combined,
    );

  if (hasWebCues && (!hasStrongCliApiCues || hasInteractiveBrowserVerb)) {
    return {
      tier: "tier2_cairn_web",
      reason: "web_or_spa_surface",
      recommendedTool: "cairn",
    };
  }

  return {
    tier: "tier1_cli_api",
    reason: "local_cli_or_api",
    recommendedTool: "cli",
  };
}

/**
 * Evaluates Layer 0 private-surface protections, compound-term exemptions,
 * mixed-target attacks, and desktop anti-bypass rules. Fails closed on
 * invalid configuration.
 */
export function evaluateRouterGuard(
  input: string | RouterGuardInput,
  configOrRawJson?: unknown,
): RouterGuardResult {
  let config: BlockedSurfacesConfig;
  if (configOrRawJson === undefined) {
    config = defaultBlockedSurfaces();
  } else {
    const parsed = parseBlockedSurfacesConfig(configOrRawJson);
    if ("error" in parsed) {
      return {
        decision: "deny",
        tier: "blocked",
        reason: parsed.reason,
      };
    }
    config = parsed.config;
  }

  const norm = normalizeInput(input);
  const blockedSurface = checkBlockedSurfaces(norm, config);
  if (blockedSurface) {
    return blockedSurface;
  }

  const bypassOrUnscoped = checkDesktopCommandGuards(norm);
  if (bypassOrUnscoped) {
    return bypassOrUnscoped;
  }

  const routed = classifyAllowedTier(norm);
  return {
    decision: "allow",
    tier: routed.tier,
    reason: routed.reason,
    recommendedTool: routed.recommendedTool,
  };
}

/**
 * Deterministically classifies a task into Layer 0 (`blocked`), Tier 1
 * (`tier1_cli_api`), Tier 2 (`tier2_cairn_web`), or Tier 3 (`tier3_cua_desktop`).
 */
export function routeTaskTier(
  input: string | RouterGuardInput,
  configOrRawJson?: unknown,
): TaskRouteResult {
  const guard = evaluateRouterGuard(input, configOrRawJson);
  if (guard.decision === "deny") {
    return {
      tier: "blocked",
      decision: "deny",
      reason: guard.reason,
      recommendedTool: "none",
      ...(guard.matchedRule ? { matchedRule: guard.matchedRule } : {}),
    };
  }
  return {
    tier: guard.tier,
    decision: "allow",
    reason: guard.reason,
    recommendedTool: guard.recommendedTool ?? "cli",
  };
}

function write(sink: WritableLike, text: string): void {
  sink.write(text);
}

type AgentDescriptor = {
  id: RouterAgentId;
  detectPaths: (homeDir: string) => string[];
  rulePath: (homeDir: string) => string;
};

const AGENT_DESCRIPTORS: readonly AgentDescriptor[] = [
  {
    id: "claude",
    detectPaths: (home) => [
      join(home, ".claude"),
      join(home, ".claude", "CLAUDE.md"),
    ],
    rulePath: (home) => join(home, ".claude", "CLAUDE.md"),
  },
  {
    id: "codex",
    detectPaths: (home) => [
      join(home, ".codex"),
      join(home, ".codex", "AGENTS.md"),
    ],
    rulePath: (home) => join(home, ".codex", "AGENTS.md"),
  },
  {
    id: "antigravity",
    detectPaths: (home) => [
      join(home, ".gemini"),
      join(home, ".gemini", "GEMINI.md"),
      join(home, ".agents"),
    ],
    rulePath: (home) => join(home, ".gemini", "GEMINI.md"),
  },
];

function isSubpath(parentDir: string, childPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(childPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolvePaths(options: {
  homeFlag?: string;
  configDirFlag?: string;
  env: NodeJS.ProcessEnv;
}): { homeDir: string; configDir: string } {
  const resolvedHome = options.homeFlag
    ? resolve(options.homeFlag)
    : resolve(options.env.HOME || homedir());

  let resolvedConfigDir: string;
  if (options.configDirFlag) {
    resolvedConfigDir = resolve(options.configDirFlag);
  } else if (options.homeFlag) {
    // Keep --home isolated from ambient CAIRN_CONFIG_DIR when --config-dir is omitted.
    resolvedConfigDir = join(resolvedHome, ".cairn");
  } else if (options.env.CAIRN_CONFIG_DIR) {
    resolvedConfigDir = resolve(options.env.CAIRN_CONFIG_DIR);
  } else {
    resolvedConfigDir = join(resolvedHome, ".cairn");
  }

  return { homeDir: resolvedHome, configDir: resolvedConfigDir };
}

function upsertManagedBlock(
  existing: string,
  block: string,
): { ok: true; next: string; changed: boolean } | { ok: false; error: string } {
  const startIdx = existing.indexOf(ROUTER_MARKER_START);
  const endIdx = existing.indexOf(ROUTER_MARKER_END);

  if (startIdx !== -1 && endIdx === -1) {
    return { ok: false, error: "unterminated cairn-router start marker" };
  }
  if (startIdx === -1 && endIdx !== -1) {
    return { ok: false, error: "orphan cairn-router end marker" };
  }
  if (startIdx !== -1 && endIdx !== -1) {
    if (endIdx < startIdx) {
      return { ok: false, error: "inverted cairn-router markers" };
    }
    const next =
      existing.slice(0, startIdx) +
      block +
      existing.slice(endIdx + ROUTER_MARKER_END.length);
    return { ok: true, next, changed: next !== existing };
  }

  if (existing.length === 0) {
    return { ok: true, next: `${block}\n`, changed: true };
  }
  const separator = existing.endsWith("\n") ? "\n" : "\n\n";
  return { ok: true, next: `${existing}${separator}${block}\n`, changed: true };
}

function parseFlagList(
  args: string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
):
  | {
      ok: true;
      flags: Map<string, string>;
      booleans: Set<string>;
      positionals: string[];
    }
  | { ok: false; error: string } {
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      if (token === "-h") {
        booleans.add("--help");
        continue;
      }
      if (token.startsWith("-")) {
        return { ok: false, error: `unknown flag: ${token}` };
      }
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    const name = eqIdx === -1 ? token : token.slice(0, eqIdx);
    if (boolFlags.has(name)) {
      if (eqIdx !== -1) {
        return { ok: false, error: `${name} does not accept a value` };
      }
      booleans.add(name);
      continue;
    }
    if (valueFlags.has(name)) {
      const value = eqIdx === -1 ? args[++i] : token.slice(eqIdx + 1);
      if (value === undefined || value.length === 0) {
        return { ok: false, error: `${name} requires a value` };
      }
      flags.set(name, value);
      continue;
    }
    return { ok: false, error: `unknown flag: ${name}` };
  }

  return { ok: true, flags, booleans, positionals };
}

function parseRequestedAgents(
  rawAgents: string | undefined,
  homeDir: string,
): { ok: true; agents: AgentDescriptor[] } | { ok: false; error: string } {
  const spec = (rawAgents ?? "auto").trim().toLowerCase();
  if (spec === "auto") {
    return {
      ok: true,
      agents: AGENT_DESCRIPTORS.filter((desc) =>
        desc.detectPaths(homeDir).some((p) => existsSync(p)),
      ),
    };
  }
  if (spec === "all") {
    return { ok: true, agents: [...AGENT_DESCRIPTORS] };
  }

  const names = spec
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (names.length === 0) {
    return { ok: false, error: "--agents requires at least one agent name" };
  }

  const selected: AgentDescriptor[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const match = AGENT_DESCRIPTORS.find((desc) => desc.id === name);
    if (!match) {
      return {
        ok: false,
        error: `unknown agent "${name}" (expected auto, all, claude, codex, antigravity)`,
      };
    }
    if (!seen.has(match.id)) {
      seen.add(match.id);
      selected.push(match);
    }
  }
  return { ok: true, agents: selected };
}

async function handleInstall(
  args: string[],
  stdout: WritableLike,
  stderr: WritableLike,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const parsed = parseFlagList(
    args,
    new Set(["--agents", "--home", "--config-dir"]),
    new Set(["--dry-run", "--json", "--help"]),
  );
  if ("error" in parsed) {
    write(stderr, `cairn router install: ${parsed.error}\n`);
    return 2;
  }
  if (parsed.booleans.has("--help")) {
    write(
      stdout,
      "Usage: cairn router install [--agents auto|claude|codex|antigravity] [--home <dir>] [--config-dir <dir>] [--dry-run] [--json]\n",
    );
    return 0;
  }
  if (parsed.positionals.length > 0) {
    write(
      stderr,
      `cairn router install: unexpected argument: ${parsed.positionals[0]}\n`,
    );
    return 2;
  }

  const dryRun = parsed.booleans.has("--dry-run");
  const json = parsed.booleans.has("--json");
  const { homeDir, configDir } = resolvePaths({
    homeFlag: parsed.flags.get("--home"),
    configDirFlag: parsed.flags.get("--config-dir"),
    env,
  });

  const agentResolution = parseRequestedAgents(
    parsed.flags.get("--agents"),
    homeDir,
  );
  if ("error" in agentResolution) {
    write(stderr, `cairn router install: ${agentResolution.error}\n`);
    return 2;
  }

  const configPath = join(configDir, "blocked-surfaces.json");
  let configAction: "created" | "preserved" | "would_create";

  if (existsSync(configPath)) {
    const rawExisting = await readFile(configPath, "utf8");
    const validated = parseBlockedSurfacesConfig(rawExisting);
    if ("error" in validated) {
      const msg = `existing blocked-surfaces.json is invalid (${validated.error})`;
      if (json) {
        write(
          stdout,
          `${JSON.stringify({ ok: false, error: "invalid_config", detail: msg }, null, 2)}\n`,
        );
      } else {
        write(stderr, `cairn router install: ${msg}\n`);
      }
      return 2;
    }
    if (!dryRun) {
      await chmod(configPath, 0o600);
    }
    configAction = "preserved";
  } else {
    if (!dryRun) {
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(
        configPath,
        `${JSON.stringify(defaultBlockedSurfaces(), null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await chmod(configPath, 0o600);
      configAction = "created";
    } else {
      configAction = "would_create";
    }
  }

  const agentResults: Array<{
    agent: RouterAgentId;
    path: string;
    action:
      | "created"
      | "updated"
      | "unchanged"
      | "would_create"
      | "would_update";
  }> = [];

  for (const descriptor of agentResolution.agents) {
    const targetPath = descriptor.rulePath(homeDir);
    if (!isSubpath(homeDir, targetPath)) {
      write(
        stderr,
        `cairn router install: refused path outside home: ${targetPath}\n`,
      );
      return 2;
    }
    const existed = existsSync(targetPath);
    const existingText = existed ? await readFile(targetPath, "utf8") : "";
    const merged = upsertManagedBlock(existingText, ROUTER_MANAGED_RULE_BLOCK);
    if ("error" in merged) {
      if (json) {
        write(
          stdout,
          `${JSON.stringify({ ok: false, error: merged.error, path: targetPath }, null, 2)}\n`,
        );
      } else {
        write(stderr, `cairn router install: ${targetPath}: ${merged.error}\n`);
      }
      return 2;
    }

    let action:
      | "created"
      | "updated"
      | "unchanged"
      | "would_create"
      | "would_update";
    if (!merged.changed) {
      action = "unchanged";
    } else if (dryRun) {
      action = existed ? "would_update" : "would_create";
    } else {
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, merged.next, "utf8");
      action = existed ? "updated" : "created";
    }
    agentResults.push({ agent: descriptor.id, path: targetPath, action });
  }

  if (json) {
    write(
      stdout,
      `${JSON.stringify(
        {
          ok: true,
          dryRun,
          homeDir,
          configPath,
          configAction,
          agents: agentResults,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    write(stdout, `config: ${configAction} (${configPath})\n`);
    for (const entry of agentResults) {
      write(stdout, `agent[${entry.agent}]: ${entry.action} (${entry.path})\n`);
    }
    if (agentResults.length === 0) {
      write(stdout, "agents: none detected under home\n");
    }
  }
  return 0;
}

function findBinaryOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(":").filter(Boolean)) {
    const candidate = join(dir, binaryName);
    try {
      const info = statSync(candidate);
      if (!info.isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Continue scanning PATH entries.
    }
  }
  return null;
}

async function handleDoctor(
  args: string[],
  stdout: WritableLike,
  stderr: WritableLike,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const parsed = parseFlagList(
    args,
    new Set(["--home", "--config-dir"]),
    new Set(["--json", "--strict", "--help"]),
  );
  if ("error" in parsed) {
    write(stderr, `cairn router doctor: ${parsed.error}\n`);
    return 2;
  }
  if (parsed.booleans.has("--help")) {
    write(
      stdout,
      "Usage: cairn router doctor [--home <dir>] [--config-dir <dir>] [--json] [--strict]\n",
    );
    return 0;
  }
  if (parsed.positionals.length > 0) {
    write(
      stderr,
      `cairn router doctor: unexpected argument: ${parsed.positionals[0]}\n`,
    );
    return 2;
  }

  const json = parsed.booleans.has("--json");
  const strict = parsed.booleans.has("--strict");
  const { homeDir, configDir } = resolvePaths({
    homeFlag: parsed.flags.get("--home"),
    configDirFlag: parsed.flags.get("--config-dir"),
    env,
  });

  const checks: RouterDoctorCheck[] = [];
  const configPath = join(configDir, "blocked-surfaces.json");

  if (!existsSync(configPath)) {
    checks.push({
      name: "blocked-surfaces-config",
      status: "warn",
      detail: `missing ${configPath} (run cairn router install)`,
    });
    checks.push({
      name: "blocked-surfaces-permissions",
      status: "warn",
      detail: "skipped (config missing)",
    });
  } else {
    const raw = await readFile(configPath, "utf8");
    const validated = parseBlockedSurfacesConfig(raw);
    checks.push(
      "error" in validated
        ? {
            name: "blocked-surfaces-config",
            status: "fail",
            detail: `invalid_config: ${validated.error}`,
          }
        : {
            name: "blocked-surfaces-config",
            status: "ok",
            detail: `valid schema v1 at ${configPath}`,
          },
    );

    const fileStat = await stat(configPath);
    const mode = fileStat.mode & 0o777;
    checks.push(
      (mode & 0o077) === 0
        ? {
            name: "blocked-surfaces-permissions",
            status: "ok",
            detail: `owner-only mode 0${mode.toString(8)}`,
          }
        : {
            name: "blocked-surfaces-permissions",
            status: "warn",
            detail: `mode 0${mode.toString(8)} is broader than 0600`,
          },
    );
  }

  const detectedAgents = AGENT_DESCRIPTORS.filter((desc) =>
    desc.detectPaths(homeDir).some((p) => existsSync(p)),
  );
  if (detectedAgents.length === 0) {
    checks.push({
      name: "agent-managed-blocks",
      status: "warn",
      detail: `no agent directories detected under ${homeDir}`,
    });
  } else {
    const missingAgents: string[] = [];
    const corruptAgents: string[] = [];
    for (const desc of detectedAgents) {
      const rulePath = desc.rulePath(homeDir);
      if (!existsSync(rulePath)) {
        missingAgents.push(desc.id);
        continue;
      }
      const content = await readFile(rulePath, "utf8");
      const hasStart = content.includes(ROUTER_MARKER_START);
      const hasEnd = content.includes(ROUTER_MARKER_END);
      if (hasStart !== hasEnd) {
        corruptAgents.push(desc.id);
      } else if (!hasStart) {
        missingAgents.push(desc.id);
      }
    }
    if (corruptAgents.length > 0) {
      checks.push({
        name: "agent-managed-blocks",
        status: "fail",
        detail: `corrupt markers for: ${corruptAgents.join(", ")}`,
      });
    } else if (missingAgents.length > 0) {
      checks.push({
        name: "agent-managed-blocks",
        status: "warn",
        detail: `missing managed block for: ${missingAgents.join(", ")}`,
      });
    } else {
      checks.push({
        name: "agent-managed-blocks",
        status: "ok",
        detail: `managed blocks present for: ${detectedAgents.map((a) => a.id).join(", ")}`,
      });
    }
  }

  const cuaDriverPath = findBinaryOnPath("cua-driver", env);
  checks.push(
    cuaDriverPath
      ? {
          name: "cua-driver",
          status: "ok",
          detail: `found ${cuaDriverPath}`,
        }
      : {
          name: "cua-driver",
          status: "warn",
          detail: "optional cua-driver binary not found on PATH",
        },
  );

  const effective = checks.map((check) =>
    strict && check.status === "warn"
      ? { ...check, status: "fail" as const }
      : check,
  );
  const summary = {
    ok: effective.filter((c) => c.status === "ok").length,
    warn: effective.filter((c) => c.status === "warn").length,
    fail: effective.filter((c) => c.status === "fail").length,
  };
  const status: RouterDoctorStatus =
    summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "ok";

  const report: RouterDoctorReport = {
    status,
    strict,
    summary,
    checks: effective,
  };

  if (json) {
    write(stdout, `${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const check of effective) {
      write(stdout, `[${check.status}] ${check.name}: ${check.detail}\n`);
    }
    write(
      stdout,
      `router doctor: ${report.status} (${summary.ok} ok, ${summary.warn} warn, ${summary.fail} fail)\n`,
    );
  }
  return report.status === "fail" ? 1 : 0;
}

async function handleGuard(
  args: string[],
  stdout: WritableLike,
  stderr: WritableLike,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const parsed = parseFlagList(
    args,
    new Set([
      "--tool",
      "--cmd",
      "--url",
      "--app",
      "--bundle",
      "--config",
      "--home",
      "--config-dir",
    ]),
    new Set(["--json", "--help"]),
  );
  if ("error" in parsed) {
    write(stderr, `cairn router guard: ${parsed.error}\n`);
    return 2;
  }
  if (parsed.booleans.has("--help")) {
    write(
      stdout,
      "Usage: cairn router guard [--tool <name>] [--cmd <str>] [--url <url>] [--app <app>] [--bundle <id>] [--config <path>] [--json]\n",
    );
    return 0;
  }

  const json = parsed.booleans.has("--json");
  const explicitConfig = parsed.flags.get("--config");
  const { configDir } = resolvePaths({
    homeFlag: parsed.flags.get("--home"),
    configDirFlag: parsed.flags.get("--config-dir"),
    env,
  });

  let configOrRawJson: unknown;
  if (explicitConfig) {
    try {
      configOrRawJson = await readFile(resolve(explicitConfig), "utf8");
    } catch {
      // Force fail-closed invalid_config when an explicit --config cannot be read.
      configOrRawJson = null;
    }
  } else {
    const defaultConfigPath = join(configDir, "blocked-surfaces.json");
    if (existsSync(defaultConfigPath)) {
      try {
        configOrRawJson = await readFile(defaultConfigPath, "utf8");
      } catch {
        configOrRawJson = null;
      }
    }
  }

  const guardInput: RouterGuardInput = {
    ...(parsed.flags.has("--tool") ? { tool: parsed.flags.get("--tool") } : {}),
    ...(parsed.flags.has("--cmd") ? { cmd: parsed.flags.get("--cmd") } : {}),
    ...(parsed.flags.has("--url") ? { url: parsed.flags.get("--url") } : {}),
    ...(parsed.flags.has("--app") ? { app: parsed.flags.get("--app") } : {}),
    ...(parsed.flags.has("--bundle")
      ? { bundle: parsed.flags.get("--bundle") }
      : {}),
    ...(parsed.positionals.length > 0
      ? { prompt: parsed.positionals.join(" ") }
      : {}),
  };

  if (
    !guardInput.tool &&
    !guardInput.cmd &&
    !guardInput.url &&
    !guardInput.app &&
    !guardInput.bundle &&
    !guardInput.prompt
  ) {
    write(
      stderr,
      "cairn router guard: provide --cmd, --url, --app, --bundle, --tool, or target text\n",
    );
    return 2;
  }

  const result = evaluateRouterGuard(guardInput, configOrRawJson);
  if (json) {
    write(stdout, `${JSON.stringify(result, null, 2)}\n`);
  } else {
    write(stdout, `${result.decision} (${result.tier}): ${result.reason}\n`);
  }
  return result.decision === "allow" ? 0 : 2;
}

const ROUTER_USAGE = `Usage:
  cairn router install [--agents auto|claude|codex|antigravity] [--home <dir>] [--config-dir <dir>] [--dry-run] [--json]
  cairn router doctor [--home <dir>] [--config-dir <dir>] [--json] [--strict]
  cairn router guard [--tool <name>] [--cmd <str>] [--url <url>] [--app <app>] [--bundle <id>] [--config <path>] [--json]
`;

/**
 * CLI entry point for `cairn router <install|doctor|guard>`.
 */
export async function runRouterCli(
  options: RunRouterCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? processStdout;
  const stderr = options.stderr ?? processStderr;
  const env = options.env ?? process.env;
  const rawArgv = options.argv ?? [];
  const args = rawArgv[0] === "router" ? rawArgv.slice(1) : rawArgv;

  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    write(stdout, ROUTER_USAGE);
    return 0;
  }

  const [subcommand, ...rest] = args;
  if (subcommand === "install") {
    return handleInstall(rest, stdout, stderr, env);
  }
  if (subcommand === "doctor") {
    return handleDoctor(rest, stdout, stderr, env);
  }
  if (subcommand === "guard") {
    return handleGuard(rest, stdout, stderr, env);
  }

  write(
    stderr,
    `cairn router: unknown subcommand "${subcommand}"\n${ROUTER_USAGE}`,
  );
  return 2;
}
