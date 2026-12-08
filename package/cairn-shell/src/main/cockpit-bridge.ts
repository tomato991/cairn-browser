import { sanitizeOriginForLog } from "./security.js";
import {
  isThemeChoice,
  RESOLVED_THEMES,
  THEME_CHOICES,
  type CockpitMode,
  type CockpitQueryRequest,
  type CockpitQueryResponse,
  type CockpitStatus,
  type ResolvedTheme,
  type ThemeChoice,
} from "./types.js";

export const MAX_PROMPT_BYTES = 16_384;
export const MAX_RESPONSE_BYTES = 262_144;
export const DEFAULT_TIMEOUT_MS = 15_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const THEME_ALIASES: Readonly<Record<string, ThemeChoice>> = {
  obsidian: "dark",
  alabaster: "light",
  sandstone: "paper",
  "noir-gold": "amber",
  "velvet-rose": "crimson",
};

export interface LoopbackValidationResult {
  valid: boolean;
  endpoint: string | null;
  reason: string;
}

export interface CockpitTabSnapshot {
  title: string;
  url: string;
  active: boolean;
}

export interface CockpitSpaceSnapshot {
  name: string;
  isolation: string;
  status: string;
  tabCount: number;
}

export interface CockpitContextSnapshot {
  windowId?: number;
  title?: string;
  url?: string;
  origin?: string;
  tabCount: number;
  spaceCount: number;
  activeSpaceName?: string;
  activeSpaceStatus?: string;
  resolvedTheme?: ResolvedTheme;
  tabs?: readonly CockpitTabSnapshot[];
  spaces?: readonly CockpitSpaceSnapshot[];
}

export interface CockpitBridgeOptions {
  endpoint?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

/** Validate that a cockpit endpoint is an http(s) loopback URL with no embedded credentials. */
export function validateLoopbackEndpoint(raw: string | undefined): LoopbackValidationResult {
  if (typeof raw !== "string") {
    return { valid: false, endpoint: null, reason: "Endpoint must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return { valid: false, endpoint: null, reason: "Endpoint is empty or contains control characters" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, endpoint: null, reason: "Malformed endpoint URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, endpoint: null, reason: `Disallowed protocol ${parsed.protocol}; only http: and https: are permitted` };
  }

  const schemeSep = trimmed.indexOf("://");
  const afterScheme = schemeSep >= 0 ? trimmed.slice(schemeSep + 3) : trimmed;
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
    return { valid: false, endpoint: null, reason: "Embedded credentials are forbidden in cockpit endpoint" };
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    return { valid: false, endpoint: null, reason: `Non-loopback host "${parsed.hostname}" rejected` };
  }

  return { valid: true, endpoint: parsed.href, reason: "Loopback endpoint verified" };
}

function sanitizeTextField(raw: unknown, maxLen = 200): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\0\t]+/g, " ").trim().slice(0, maxLen);
}

function sanitizeTabOrigin(snapshot: CockpitContextSnapshot): string {
  const rawUrl = (snapshot.url || snapshot.origin || "").replace(/[\x00-\x1f\x7f]+/g, "").trim();
  if (!rawUrl) return "<none>";
  const lower = rawUrl.toLowerCase();
  if (lower.startsWith("cairn://") || lower.startsWith("cairn-ui://")) return "cairn://internal";
  if (lower.startsWith("about:")) {
    const base = rawUrl.split(/[?#]/, 1)[0];
    return `about:${base.slice(6)}`.slice(0, 64);
  }
  return sanitizeOriginForLog(rawUrl);
}

function resolveCommandTheme(arg: string): ThemeChoice | null {
  const lower = arg.trim().toLowerCase();
  if (isThemeChoice(lower)) return lower;
  return Object.hasOwn(THEME_ALIASES, lower) ? THEME_ALIASES[lower] : null;
}

async function readResponseUtf8Capped(response: Response, maxBytes: number): Promise<string> {
  const contentLenRaw = response.headers?.get?.("content-length");
  if (contentLenRaw) {
    const declared = Number(contentLenRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`RESPONSE_TOO_LARGE:${declared}`);
    }
  }

  const body = (response as unknown as { body?: ReadableStream<Uint8Array> | null }).body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`RESPONSE_TOO_LARGE:${total}`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`RESPONSE_TOO_LARGE:${Buffer.byteLength(text, "utf8")}`);
  }
  return text;
}

function extractBridgeReply(rawText: string, contentType: string | null): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "(empty response from loopback endpoint)";
  const looksJson = (contentType && contentType.toLowerCase().includes("application/json")) || trimmed.startsWith("{");
  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed) as {
        reply?: unknown;
        text?: unknown;
        content?: unknown;
        response?: unknown;
        message?: { content?: unknown };
        choices?: Array<{ message?: { content?: unknown } }>;
      } | null;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.reply === "string" && parsed.reply.trim()) return parsed.reply.trim();
        if (typeof parsed.text === "string" && parsed.text.trim()) return parsed.text.trim();
        if (typeof parsed.content === "string" && parsed.content.trim()) return parsed.content.trim();
        if (typeof parsed.response === "string" && parsed.response.trim()) return parsed.response.trim();
        const messageContent = parsed.message?.content;
        if (typeof messageContent === "string" && messageContent.trim()) return messageContent.trim();
        const choiceContent = parsed.choices?.[0]?.message?.content;
        if (typeof choiceContent === "string" && choiceContent.trim()) return choiceContent.trim();
      }
    } catch {
      // Fall back to plain UTF-8 text if payload is not valid JSON.
    }
  }
  return trimmed;
}

/** Main-process AI Cockpit bridge supporting offline local commands and loopback-only HTTP endpoints. */
export class CockpitBridge {
  private readonly explicitEndpoint: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly inFlight = new Map<number | "global", AbortController>();

  constructor(opts: CockpitBridgeOptions = {}) {
    this.explicitEndpoint = opts.endpoint;
    this.env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = opts.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  }

  private resolveEndpointStatus(): { status: CockpitStatus; fetchEndpoint: string | null } {
    const raw = (this.explicitEndpoint ?? this.env.CAIRN_COCKPIT_ENDPOINT ?? "").trim();
    if (!raw) {
      return {
        status: {
          mode: "offline",
          endpoint: null,
          reason: "Offline local mode (CAIRN_COCKPIT_ENDPOINT not set)",
        },
        fetchEndpoint: null,
      };
    }
    const validation = validateLoopbackEndpoint(raw);
    if (!validation.valid || !validation.endpoint) {
      return {
        status: {
          mode: "blocked",
          endpoint: null,
          reason: validation.reason,
        },
        fetchEndpoint: null,
      };
    }
    const parsed = new URL(validation.endpoint);
    return {
      status: {
        mode: "loopback",
        endpoint: `${parsed.origin}${parsed.pathname}`,
        reason: "Loopback bridge connected",
      },
      fetchEndpoint: validation.endpoint,
    };
  }

  getStatus(): CockpitStatus {
    return this.resolveEndpointStatus().status;
  }

  abortWindow(windowId: number): void {
    const controller = this.inFlight.get(windowId);
    if (controller) {
      this.inFlight.delete(windowId);
      controller.abort();
    }
  }

  abortAll(): void {
    for (const [key, controller] of this.inFlight.entries()) {
      this.inFlight.delete(key);
      controller.abort();
    }
  }

  private handleSlashCommand(trimmed: string, status: CockpitStatus, ctx: CockpitContextSnapshot): CockpitQueryResponse | null {
    if (!trimmed.startsWith("/")) return null;
    const spaceIdx = trimmed.search(/\s/);
    const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
    const mode: CockpitMode = status.mode;
    const tabCount = Math.max(0, Number(ctx.tabCount) || 0);
    const spaceCount = Math.max(0, Number(ctx.spaceCount) || 0);
    const safeOrigin = sanitizeTabOrigin(ctx);

    if (cmd === "/help") {
      return {
        ok: true,
        mode,
        reply: [
          `Cairn AI Cockpit (${mode})`,
          "Local commands (zero network I/O):",
          "- /help — show available commands",
          "- /status — show bridge status, active origin, tab & space counts",
          "- /tabs — list open window tabs (sanitized origins only)",
          "- /spaces — list TaskSpaces and isolation modes",
          `- /theme <${THEME_CHOICES.join("|")}> — switch shell theme`,
        ].join("\n"),
      };
    }

    if (cmd === "/status") {
      return {
        ok: true,
        mode,
        reply: [
          `Mode: ${mode}`,
          `Endpoint: ${status.endpoint ?? "none (local only)"}`,
          `Reason: ${status.reason}`,
          `Active Origin: ${safeOrigin}`,
          `Tabs: ${tabCount} | Spaces: ${spaceCount}`,
          `Theme: ${ctx.resolvedTheme ?? "dark"}`,
        ].join("\n"),
      };
    }

    if (cmd === "/tabs") {
      if (!ctx.tabs || ctx.tabs.length === 0) {
        return { ok: true, mode, reply: `Open tabs in window: ${tabCount}` };
      }
      const lines = ctx.tabs.slice(0, 20).map((t, idx) => {
        const title = sanitizeTextField(t.title, 80) || "Untitled";
        const origin = sanitizeTabOrigin({ url: t.url, tabCount, spaceCount });
        return `${t.active ? "*" : `${idx + 1}.`} ${title} [${origin}]`;
      });
      if (ctx.tabs.length > 20) lines.push(`...and ${ctx.tabs.length - 20} more`);
      return { ok: true, mode, reply: `Window tabs (${ctx.tabs.length}):\n${lines.join("\n")}` };
    }

    if (cmd === "/spaces") {
      if (!ctx.spaces || ctx.spaces.length === 0) {
        return {
          ok: true,
          mode,
          reply: `TaskSpaces: ${spaceCount}${ctx.activeSpaceName ? ` (active: ${sanitizeTextField(ctx.activeSpaceName, 60)})` : ""}`,
        };
      }
      const lines = ctx.spaces.slice(0, 20).map((s) =>
        `- ${sanitizeTextField(s.name, 60) || "Default"} [${s.isolation}, ${s.status}, ${s.tabCount} tab(s)]`,
      );
      if (ctx.spaces.length > 20) lines.push(`...and ${ctx.spaces.length - 20} more`);
      return { ok: true, mode, reply: `TaskSpaces (${ctx.spaces.length}):\n${lines.join("\n")}` };
    }

    if (cmd === "/theme") {
      const target = resolveCommandTheme(arg);
      if (!target) {
        return {
          ok: false,
          mode,
          reply: `Unknown theme "${sanitizeTextField(arg, 40)}". Available: ${RESOLVED_THEMES.join(", ")}, system.`,
          error: "INVALID_THEME",
        };
      }
      return {
        ok: true,
        mode,
        reply: `Switched shell theme to "${target}".`,
        action: { type: "setTheme", theme: target },
      };
    }

    return null;
  }

  async query(req: CockpitQueryRequest, contextSnapshot: CockpitContextSnapshot): Promise<CockpitQueryResponse> {
    const { status, fetchEndpoint } = this.resolveEndpointStatus();
    const rawPrompt = typeof req?.prompt === "string" ? req.prompt : "";
    const trimmed = rawPrompt.trim();
    if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_PROMPT_BYTES) {
      return {
        ok: false,
        mode: status.mode,
        reply: "Prompt must be non-empty and at most 16 KiB.",
        error: "INVALID_PROMPT",
      };
    }

    const slashReply = this.handleSlashCommand(trimmed, status, contextSnapshot);
    if (slashReply) return slashReply;

    const safeOrigin = sanitizeTabOrigin(contextSnapshot);
    const tabCount = Math.max(0, Number(contextSnapshot.tabCount) || 0);
    const spaceCount = Math.max(0, Number(contextSnapshot.spaceCount) || 0);

    if (status.mode === "offline") {
      return {
        ok: true,
        mode: "offline",
        reply: [
          `Offline local mode: ${tabCount} tab(s), ${spaceCount} space(s), active origin ${safeOrigin}.`,
          "Local commands: /help, /status, /tabs, /spaces, /theme <name>.",
          "To connect a local model server, set CAIRN_COCKPIT_ENDPOINT=http://127.0.0.1:<port>.",
        ].join("\n"),
      };
    }

    if (status.mode === "blocked" || !fetchEndpoint) {
      return {
        ok: false,
        mode: "blocked",
        reply: `Blocked cockpit endpoint: ${status.reason}`,
        error: "ENDPOINT_BLOCKED",
      };
    }

    const safeContext = {
      title: sanitizeTextField(contextSnapshot.title, 200),
      origin: safeOrigin,
      tabCount,
      spaceCount,
    };

    const rawWindowId = contextSnapshot.windowId ?? req.windowId;
    const windowKey: number | "global" =
      typeof rawWindowId === "number" && Number.isFinite(rawWindowId) ? rawWindowId : "global";
    const prior = this.inFlight.get(windowKey);
    if (prior) {
      prior.abort();
    }
    const controller = new AbortController();
    this.inFlight.set(windowKey, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs)]);

    try {
      const response = await this.fetchFn(fetchEndpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: trimmed, context: safeContext }),
      });

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          mode: "loopback",
          reply: `Loopback endpoint returned HTTP ${response.status}.`,
          error: `HTTP_${response.status}`,
        };
      }

      const rawText = await readResponseUtf8Capped(response, this.maxResponseBytes);
      const contentType = response.headers?.get?.("content-type") ?? null;
      return {
        ok: true,
        mode: "loopback",
        reply: extractBridgeReply(rawText, contentType),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("RESPONSE_TOO_LARGE:")) {
        return {
          ok: false,
          mode: "loopback",
          reply: `Loopback response exceeded ${Math.round(this.maxResponseBytes / 1024)} KiB cap.`,
          error: "RESPONSE_TOO_LARGE",
        };
      }
      return {
        ok: false,
        mode: "loopback",
        reply: `Loopback bridge request failed: ${msg}`,
        error: "BRIDGE_ERROR",
      };
    } finally {
      if (this.inFlight.get(windowKey) === controller) {
        this.inFlight.delete(windowKey);
      }
    }
  }
}
