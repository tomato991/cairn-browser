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
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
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

  const authority = trimmed.slice(parsed.protocol.length).replace(/^[/\\]+/, "").split(/[/?#\\]/, 1)[0] ?? "";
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
  return raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, maxLen);
}

function cleanOriginCandidate(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/[\x00-\x1f\x7f]+/g, "").trim() : "";
}

export function sanitizeTabOrigin(snapshot: Pick<CockpitContextSnapshot, "url" | "origin">): string {
  const rawUrl = cleanOriginCandidate(snapshot.url) || cleanOriginCandidate(snapshot.origin);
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

export async function readResponseUtf8Capped(response: Response, maxBytes: number): Promise<string> {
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

type ExtractedBridgeReply =
  | { ok: true; reply: string }
  | { ok: false; reply: string; error: string };

function extractBridgeReply(rawText: string, contentType: string | null): ExtractedBridgeReply {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true, reply: "(empty response from loopback endpoint)" };
  const looksJson = (contentType && contentType.toLowerCase().includes("application/json")) || trimmed.startsWith("{");
  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: unknown;
        reply?: unknown;
        text?: unknown;
        content?: unknown;
        response?: unknown;
        message?: { content?: unknown };
        choices?: Array<{ message?: { content?: unknown }; text?: unknown }>;
      } | null;
      if (parsed && typeof parsed === "object") {
        if (parsed.error) {
          if (typeof parsed.error === "string") {
            const msg = parsed.error.trim();
            if (msg) {
              return { ok: false, reply: `Loopback endpoint error: ${msg}`, error: "ENDPOINT_ERROR" };
            }
          } else if (typeof parsed.error === "object") {
            const errObj = parsed.error as { message?: unknown; error?: unknown };
            const msg =
              typeof errObj.message === "string" && errObj.message.trim()
                ? errObj.message.trim()
                : typeof errObj.error === "string" && errObj.error.trim()
                  ? errObj.error.trim()
                  : "Loopback endpoint returned an error.";
            return {
              ok: false,
              reply: msg.startsWith("Loopback endpoint") ? msg : `Loopback endpoint error: ${msg}`,
              error: "ENDPOINT_ERROR",
            };
          } else {
            return {
              ok: false,
              reply: `Loopback endpoint error: ${String(parsed.error)}`,
              error: "ENDPOINT_ERROR",
            };
          }
        }
        if (typeof parsed.reply === "string" && parsed.reply.trim()) return { ok: true, reply: parsed.reply.trim() };
        if (typeof parsed.text === "string" && parsed.text.trim()) return { ok: true, reply: parsed.text.trim() };
        if (typeof parsed.content === "string" && parsed.content.trim()) return { ok: true, reply: parsed.content.trim() };
        if (typeof parsed.response === "string" && parsed.response.trim()) return { ok: true, reply: parsed.response.trim() };
        const messageContent = parsed.message?.content;
        if (typeof messageContent === "string" && messageContent.trim()) return { ok: true, reply: messageContent.trim() };
        const choiceContent = parsed.choices?.[0]?.message?.content;
        if (typeof choiceContent === "string" && choiceContent.trim()) return { ok: true, reply: choiceContent.trim() };
        const choiceText = parsed.choices?.[0]?.text;
        if (typeof choiceText === "string" && choiceText.trim()) return { ok: true, reply: choiceText.trim() };
      }
    } catch {
      // Fall back to plain UTF-8 text if payload is not valid JSON.
    }
  }
  return { ok: true, reply: trimmed };
}

interface InFlightEntry {
  controller: AbortController;
  aborted: boolean;
}

/** Main-process AI Cockpit bridge supporting offline local commands and loopback-only HTTP endpoints. */
export class CockpitBridge {
  private readonly explicitEndpoint: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly inFlight = new Map<number | symbol, InFlightEntry>();

  constructor(opts: CockpitBridgeOptions = {}) {
    this.explicitEndpoint = opts.endpoint;
    this.env = opts.env ?? process.env;
    this.fetchFn = opts.fetchFn ?? fetch;
    const rawTimeout = opts.timeoutMs;
    this.timeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(Math.max(Math.floor(rawTimeout), 50), 300_000)
        : DEFAULT_TIMEOUT_MS;
    const rawMaxBytes = opts.maxResponseBytes;
    this.maxResponseBytes =
      typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes) && Math.floor(rawMaxBytes) > 0
        ? Math.min(Math.floor(rawMaxBytes), MAX_RESPONSE_BYTES)
        : MAX_RESPONSE_BYTES;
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
    const entry = this.inFlight.get(windowId);
    if (entry) {
      entry.aborted = true;
      this.inFlight.delete(windowId);
      entry.controller.abort(new DOMException("Window closed", "AbortError"));
    }
  }

  abortAll(): void {
    for (const [key, entry] of this.inFlight.entries()) {
      entry.aborted = true;
      this.inFlight.delete(key);
      entry.controller.abort(new DOMException("Bridge shutdown", "AbortError"));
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
        const origin = sanitizeTabOrigin({ url: t.url });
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

    const hasWindowId =
      typeof contextSnapshot.windowId === "number" && Number.isFinite(contextSnapshot.windowId);
    const inFlightKey: number | symbol = hasWindowId
      ? (contextSnapshot.windowId as number)
      : Symbol("cockpit-query");
    if (hasWindowId) {
      const prior = this.inFlight.get(inFlightKey);
      if (prior) {
        prior.aborted = true;
        prior.controller.abort(new DOMException("Superseded by newer query", "AbortError"));
      }
    }
    const controller = new AbortController();
    const entry: InFlightEntry = { controller, aborted: false };
    this.inFlight.set(inFlightKey, entry);
    let timeoutSignal: AbortSignal | undefined;

    try {
      timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const signal = AbortSignal.any([controller.signal, timeoutSignal]);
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
      const extracted = extractBridgeReply(rawText, contentType);
      if (!extracted.ok) {
        return {
          ok: false,
          mode: "loopback",
          reply: extracted.reply,
          error: extracted.error,
        };
      }
      return {
        ok: true,
        mode: "loopback",
        reply: extracted.reply,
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
      if (entry.aborted || controller.signal.aborted) {
        return {
          ok: false,
          mode: "loopback",
          reply: "Loopback bridge request aborted.",
          error: "ABORTED",
        };
      }
      if (timeoutSignal?.aborted || (err instanceof Error && err.name === "TimeoutError")) {
        return {
          ok: false,
          mode: "loopback",
          reply: `Loopback bridge request timeout after ${this.timeoutMs} ms.`,
          error: "TIMEOUT",
        };
      }
      if (err instanceof Error && err.name === "AbortError") {
        return {
          ok: false,
          mode: "loopback",
          reply: "Loopback bridge request aborted.",
          error: "ABORTED",
        };
      }
      return {
        ok: false,
        mode: "loopback",
        reply: `Loopback bridge request failed: ${msg}`,
        error: "NETWORK",
      };
    } finally {
      if (this.inFlight.get(inFlightKey) === entry) {
        this.inFlight.delete(inFlightKey);
      }
    }
  }
}
