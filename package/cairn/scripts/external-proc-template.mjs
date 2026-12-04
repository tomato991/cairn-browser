#!/usr/bin/env node
/**
 * Zero-dependency reference implementation of a Cairn `external-proc` engine
 * speaking the NDJSON v1 (`cairn-ext-v1`) wire protocol over either:
 *   - stdio (`--stdio`, default)
 *   - Unix domain socket (`--socket <unix_path>` or `--unix <unix_path>`)
 */

import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = "cairn-ext-v1";

const DEFAULT_CAPABILITIES = Object.freeze({
  javascript: false,
  screenshots: false,
  webgl: false,
  authInteractive: false,
  softNavigation: false,
  cowFork: true,
  nativeTaint: false,
  zeroCopyDelta: false,
  layout2d: false,
  quiescence: false,
  processIsolated: true,
});

function parseCliArgs(argv) {
  let mode = "stdio";
  let socketPath = null;
  let pidFile = null;
  let displayName = "Cairn ExternalProc Reference Template";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stdio") {
      mode = "stdio";
    } else if ((arg === "--socket" || arg === "--unix") && argv[i + 1]) {
      mode = "unix";
      socketPath = argv[++i];
    } else if (arg === "--pid-file" && argv[i + 1]) {
      pidFile = argv[++i];
    } else if (arg === "--name" && argv[i + 1]) {
      displayName = argv[++i];
    }
  }

  if (mode === "unix" && !socketPath) {
    throw new Error("--socket requires a <unix_path> argument");
  }

  return { mode, socketPath, pidFile, displayName };
}

function makeRpcError(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  return err;
}

function stripTags(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || "");
  return match ? stripTags(match[1]) : "";
}

function extractSemanticNodes(html) {
  const nodes = [];
  let ref = 1;
  const tagRegex =
    /<(h[1-6]|button|a|textarea|select)\b([^>]*)>([\s\S]*?)<\/\1>|<(input)\b([^>]*?)\/?>/gi;
  let match;
  while ((match = tagRegex.exec(html || "")) !== null) {
    const tag = (match[1] || match[4] || "").toLowerCase();
    const attrsStr = match[2] || match[5] || "";
    const inner = stripTags(match[3] || "");
    const idMatch = /\bid=["']([^"']+)["']/i.exec(attrsStr);
    const nameMatch = /\bname=["']([^"']+)["']/i.exec(attrsStr);
    const typeMatch = /\btype=["']([^"']+)["']/i.exec(attrsStr);
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(attrsStr);
    const role = tag.startsWith("h")
      ? "heading"
      : tag === "a"
        ? "link"
        : tag === "button"
          ? "button"
          : tag === "select"
            ? "combobox"
            : "textbox";
    nodes.push({
      ref: ref++,
      role,
      name: inner || nameMatch?.[1] || idMatch?.[1] || tag,
      tag,
      ...(idMatch ? { id: idMatch[1] } : {}),
      ...(nameMatch ? { inputName: nameMatch[1] } : {}),
      ...(typeMatch ? { inputType: typeMatch[1] } : {}),
      ...(hrefMatch ? { href: hrefMatch[1] } : {}),
      cssPath: idMatch ? `#${idMatch[1]}` : tag,
    });
  }
  return nodes;
}

class TemplateEngineState {
  constructor(displayName) {
    this.displayName = displayName;
    this.contexts = new Map();
    this.pages = new Map();
    this.ctxSeq = 0;
    this.pageSeq = 0;
    this.netSeq = 0;
    this.disposed = false;
  }

  getContext(contextId) {
    const ctx = this.contexts.get(contextId);
    if (!ctx) {
      throw makeRpcError(
        "CONTEXT_NOT_FOUND",
        `Context not found: ${String(contextId)}`,
      );
    }
    return ctx;
  }

  getPage(pageId) {
    const page = this.pages.get(pageId);
    if (!page) {
      throw makeRpcError("PAGE_NOT_FOUND", `Page not found: ${String(pageId)}`);
    }
    return page;
  }

  async navigatePage(page, url) {
    const started = performance.now();
    if (!url || url === "about:blank") {
      page.url = "about:blank";
      page.title = "";
      page.html = "";
      page.text = "";
      page.nodes = [];
      page.epoch += 1;
      return {
        engine: "external-proc",
        url: page.url,
        status: 200,
        title: page.title,
        epoch: page.epoch,
        elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      };
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw makeRpcError("INVALID_URL", `Invalid URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw makeRpcError(
        "UNSUPPORTED_SCHEME",
        `Only http: and https: URLs are supported (got ${parsed.protocol})`,
      );
    }

    const cookieHeader = page.cookies
      .filter((c) => c.name && c.value !== undefined)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");

    const res = await fetch(parsed.href, {
      headers: cookieHeader ? { cookie: cookieHeader } : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const html = await res.text();
    const finalUrl = res.url || parsed.href;
    const title = extractTitle(html);
    const text = stripTags(html);
    const nodes = extractSemanticNodes(html);
    const headers = Object.fromEntries(res.headers.entries());

    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : headers["set-cookie"]
          ? [headers["set-cookie"]]
          : [];
    for (const rawCookie of setCookies) {
      const firstPair = String(rawCookie).split(";")[0] || "";
      const eqIdx = firstPair.indexOf("=");
      if (eqIdx > 0) {
        const name = firstPair.slice(0, eqIdx).trim();
        const value = firstPair.slice(eqIdx + 1).trim();
        const existingIdx = page.cookies.findIndex((c) => c.name === name);
        const rec = {
          name,
          value,
          domain: new URL(finalUrl).hostname,
          path: "/",
          httpOnly: /;\s*httponly\b/i.test(rawCookie),
          secure: /;\s*secure\b/i.test(rawCookie),
        };
        if (existingIdx >= 0) {
          page.cookies[existingIdx] = rec;
        } else {
          page.cookies.push(rec);
        }
      }
    }

    page.url = finalUrl;
    page.title = title;
    page.html = html;
    page.text = text;
    page.nodes = nodes;
    page.epoch += 1;
    page.historyStack.push({ url: finalUrl, title });

    const reqId = `ext-net-${++this.netSeq}`;
    page.networkEntries.push({
      id: reqId,
      method: "GET",
      url: finalUrl,
      status: res.status,
      mime: headers["content-type"] || "text/html",
      type: "document",
      size: Buffer.byteLength(html, "utf8"),
      finished: true,
      body: html,
    });

    return {
      engine: "external-proc",
      url: finalUrl,
      status: res.status,
      title,
      epoch: page.epoch,
      elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      headers,
    };
  }

  async handle(method, params = {}, onDispose) {
    switch (method) {
      case "hello":
        return {
          protocol: PROTOCOL_VERSION,
          engine: "external-proc",
          displayName: this.displayName,
          capabilities: DEFAULT_CAPABILITIES,
          pid: process.pid,
        };

      case "healthCheck":
        return {
          ok: !this.disposed,
          detail: `${this.displayName} (${PROTOCOL_VERSION})`,
          estimatedMemoryMb: Math.round(
            process.memoryUsage().rss / (1024 * 1024),
          ),
        };

      case "createContext": {
        this.ctxSeq += 1;
        const contextId = `ext-ctx-${this.ctxSeq}`;
        const name = params.name || `context-${this.ctxSeq}`;
        this.contexts.set(contextId, {
          id: contextId,
          name,
          options: params.options || params.opts || {},
          pages: new Set(),
        });
        return { contextId, name, engineKind: "external-proc" };
      }

      case "closeContext": {
        const ctx = this.contexts.get(params.contextId);
        if (ctx) {
          for (const pageId of ctx.pages) {
            this.pages.delete(pageId);
          }
          this.contexts.delete(params.contextId);
        }
        return { closed: true };
      }

      case "newPage": {
        const ctx = this.getContext(params.contextId);
        this.pageSeq += 1;
        const pageId = `ext-page-${this.pageSeq}`;
        const page = {
          id: pageId,
          contextId: ctx.id,
          url: "about:blank",
          title: "",
          html: "",
          text: "",
          nodes: [],
          epoch: 0,
          cookies: [],
          storage: { version: 1, origins: [] },
          dirtyInputs: [],
          historyStack: [],
          networkEntries: [],
          epochSnapshots: new Map(),
          viewport: {
            width: ctx.options?.viewport?.width ?? 1280,
            height: ctx.options?.viewport?.height ?? 720,
            deviceScaleFactor: ctx.options?.viewport?.deviceScaleFactor ?? 1,
            userAgent:
              ctx.options?.userAgent ??
              `CairnExternalProcTemplate/1.0 (${PROTOCOL_VERSION})`,
          },
        };
        this.pages.set(pageId, page);
        ctx.pages.add(pageId);
        if (params.url && params.url !== "about:blank") {
          await this.navigatePage(page, params.url);
        }
        return {
          pageId,
          engineKind: "external-proc",
          url: page.url,
          title: page.title,
        };
      }

      case "closePage": {
        const page = this.pages.get(params.pageId);
        if (page) {
          const ctx = this.contexts.get(page.contextId);
          ctx?.pages.delete(page.id);
          this.pages.delete(page.id);
        }
        return { closed: true };
      }

      case "navigate": {
        const page = this.getPage(params.pageId);
        return this.navigatePage(page, params.url);
      }

      case "snapshot": {
        const started = performance.now();
        const page = this.getPage(params.pageId);
        const mode = params.opts?.mode || "interactive";
        const nodes =
          mode === "text"
            ? []
            : mode === "interactive"
              ? page.nodes.filter((n) => n.role !== "heading")
              : page.nodes;
        const text =
          page.text ||
          nodes.map((n) => `${n.role} "${n.name}" [ref=@${n.ref}]`).join("\n");
        let delta;
        if (typeof params.opts?.sinceEpoch === "number") {
          const prev = page.epochSnapshots.get(params.opts.sinceEpoch) ?? [];
          const prevSet = new Set(prev.map((n) => `${n.role}:${n.name}`));
          const currSet = new Set(nodes.map((n) => `${n.role}:${n.name}`));
          let added = 0;
          let removed = 0;
          for (const key of currSet) {
            if (!prevSet.has(key)) added += 1;
          }
          for (const key of prevSet) {
            if (!currSet.has(key)) removed += 1;
          }
          delta = {
            baseEpoch: params.opts.sinceEpoch,
            added,
            removed,
            changed: 0,
            diffText: `+${added} -${removed}`,
          };
        }
        page.epochSnapshots.set(page.epoch, nodes);
        return {
          engine: "external-proc",
          epoch: page.epoch,
          url: page.url,
          title: page.title,
          text,
          nodes,
          ...(delta ? { delta } : {}),
          taintFlags: [],
          elapsedMs: Math.max(0, Math.round(performance.now() - started)),
          estimatedTokens: Math.max(
            1,
            Math.ceil(Buffer.byteLength(text, "utf8") / 4),
          ),
        };
      }

      case "act": {
        const started = performance.now();
        const page = this.getPage(params.pageId);
        const cmd = params.cmd || params.command || {};
        page.epoch += 1;
        if (cmd.kind === "fill") {
          const target = String(cmd.target || "");
          const id = target.startsWith("#") ? target.slice(1) : undefined;
          page.dirtyInputs.push({
            stableAnchor: {
              ...(id ? { id } : {}),
              cssPath: target || "input",
            },
            inputType: "text",
            value: String(cmd.value ?? ""),
          });
        }
        return {
          ok: true,
          engine: "external-proc",
          url: page.url,
          epoch: page.epoch,
          detail: `Executed ${cmd.kind || "action"} on ${cmd.target || "page"}`,
          elapsedMs: Math.max(0, Math.round(performance.now() - started)),
        };
      }

      case "dehydrate": {
        const page = this.getPage(params.pageId);
        return {
          schemaVersion: "1.0",
          sourceEngine: "external-proc",
          timestampMs: Date.now(),
          currentUrl: page.url,
          historyStack:
            page.historyStack.length > 0
              ? page.historyStack
              : [{ url: page.url, title: page.title }],
          viewport: page.viewport,
          cookies: page.cookies,
          storage: page.storage,
          ephemeralDomDraft: {
            scrollPosition: { x: 0, y: 0 },
            dirtyInputs: page.dirtyInputs,
          },
          taintManifest: [],
        };
      }

      case "hydrate": {
        const page = this.getPage(params.pageId);
        const bundle = params.bundle;
        if (!bundle || typeof bundle !== "object") {
          throw makeRpcError("INVALID_PARAMS", "hydrate requires bundle");
        }
        page.cookies = Array.isArray(bundle.cookies) ? [...bundle.cookies] : [];
        page.storage = bundle.storage ?? { version: 1, origins: [] };
        page.dirtyInputs = Array.isArray(bundle.ephemeralDomDraft?.dirtyInputs)
          ? [...bundle.ephemeralDomDraft.dirtyInputs]
          : [];
        if (bundle.currentUrl && bundle.currentUrl !== "about:blank") {
          await this.navigatePage(page, bundle.currentUrl);
        }
        return { hydrated: true, url: page.url, epoch: page.epoch };
      }

      case "url": {
        const page = this.getPage(params.pageId);
        return { url: page.url };
      }

      case "title": {
        const page = this.getPage(params.pageId);
        return { title: page.title };
      }

      case "evaluate": {
        const page = this.getPage(params.pageId);
        const expr = String(params.expression ?? "").trim();
        if (expr === "window.location.href") {
          return { value: page.url };
        }
        if (expr === "document.title") {
          return { value: page.title };
        }
        if (expr === "__env_snapshot__") {
          return {
            value: {
              protocol: process.env.CAIRN_EXT_PROTOCOL ?? null,
              keys: Object.keys(process.env).sort(),
              env: { ...process.env },
            },
          };
        }
        return { value: null };
      }

      case "network": {
        const page = this.getPage(params.pageId);
        const limit = params.opts?.limit ?? 100;
        const entries = page.networkEntries
          .slice(-limit)
          .map(({ body: _body, ...entry }) => entry);
        return { entries };
      }

      case "responseBody": {
        const page = this.getPage(params.pageId);
        const entry = page.networkEntries.find((e) => e.id === params.id);
        if (!entry) {
          return { id: params.id, bytes: 0, truncated: false };
        }
        const maxBytes = params.opts?.maxBytes ?? 262_144;
        const raw = String(entry.body || "");
        const totalBytes = Buffer.byteLength(raw, "utf8");
        const truncated = totalBytes > maxBytes;
        const body = truncated
          ? Buffer.from(raw, "utf8").subarray(0, maxBytes).toString("utf8")
          : raw;
        return {
          id: entry.id,
          mime: entry.mime,
          status: entry.status,
          body,
          text: body,
          bytes: Buffer.byteLength(body, "utf8"),
          truncated,
        };
      }

      case "inspectEscalation": {
        const page = this.getPage(params.pageId);
        return {
          shouldEscalate: false,
          confidence: 1,
          detail: `ExternalProc page ${page.id} healthy`,
          signals: [],
          recommendedTarget: "external-proc",
        };
      }

      case "fork": {
        const src = this.getPage(params.pageId);
        const ctx = this.getContext(src.contextId);
        this.pageSeq += 1;
        const pageId = `ext-page-${this.pageSeq}`;
        const copy = {
          ...src,
          id: pageId,
          cookies: structuredClone(src.cookies),
          storage: structuredClone(src.storage),
          dirtyInputs: structuredClone(src.dirtyInputs),
          historyStack: structuredClone(src.historyStack),
          networkEntries: structuredClone(src.networkEntries),
          epochSnapshots: new Map(src.epochSnapshots),
        };
        this.pages.set(pageId, copy);
        ctx.pages.add(pageId);
        return {
          pageId,
          engineKind: "external-proc",
          url: copy.url,
          title: copy.title,
        };
      }

      case "dispose": {
        this.disposed = true;
        this.pages.clear();
        this.contexts.clear();
        if (onDispose) {
          setImmediate(onDispose);
        }
        return { disposed: true };
      }

      default:
        throw makeRpcError("METHOD_NOT_FOUND", `Unknown method: ${method}`);
    }
  }
}

async function processLine(state, line, writeLine, onDispose) {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    writeLine({
      id: null,
      ok: false,
      error: {
        code: "INVALID_JSON",
        message: err instanceof Error ? err.message : String(err),
      },
    });
    return;
  }

  const id = msg.id ?? null;
  const method = msg.method;
  const params = msg.params ?? {};

  try {
    const result = await state.handle(method, params, onDispose);
    writeLine({ id, ok: true, result });
  } catch (err) {
    writeLine({
      id,
      ok: false,
      error: {
        code: err?.rpcCode || "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.pidFile) {
    writeFileSync(opts.pidFile, String(process.pid), "utf8");
  }
  const state = new TemplateEngineState(opts.displayName);

  if (opts.mode === "stdio") {
    const writeLine = (obj) => {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    };
    const rl = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    const shutdown = () => {
      rl.close();
      process.exit(0);
    };
    rl.on("line", (line) => {
      void processLine(state, line, writeLine, shutdown);
    });
    rl.on("close", () => {
      process.exit(0);
    });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  rmSync(opts.socketPath, { force: true });
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    const writeLine = (obj) => {
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify(obj)}\n`);
      }
    };
    const shutdown = () => {
      for (const s of sockets) s.destroy();
      server.close(() => {
        rmSync(opts.socketPath, { force: true });
        process.exit(0);
      });
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        void processLine(state, line, writeLine, shutdown);
      }
    });
  });

  const cleanup = () => {
    for (const s of sockets) s.destroy();
    server.close(() => {
      rmSync(opts.socketPath, { force: true });
      process.exit(0);
    });
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(opts.socketPath, () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
}

await main();
