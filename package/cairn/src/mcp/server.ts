// MCP stdio server: newline-delimited JSON-RPC lifecycle, tool routing,
// per-call timeouts, cancellation and error mapping. No stdout writes except
// protocol frames; diagnostics go to stderr.

import { readFileSync } from "node:fs";

import {
  FrameReader,
  isNotification,
  negotiateProtocolVersion,
  parseFrame,
  rpcError,
  rpcResult,
  validateSchema,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./protocol.js";
import { selectTools, type McpTool } from "./tools.js";
import { createRuntime } from "./runtime.js";
import { applyCairnEnvAliases } from "../env-compat.js";
import { CAIRN_VERSION } from "../version.js";

export type McpToolCallResult = {
  text: string;
  isError?: boolean;
  image?: { mimeType: string; data: string };
};
export type McpCallContext = {
  clientInfo?: Record<string, unknown>;
};
export type McpDependencies = {
  tools: McpTool[];
  call(
    name: string,
    args: Record<string, unknown>,
    context: McpCallContext,
  ): Promise<McpToolCallResult>;
  audit?(entry: {
    tool: string;
    kind: string;
    ok: boolean;
    clientInfo?: Record<string, unknown>;
    params: Record<string, unknown>;
  }): void | Promise<void>;
  reconnect?(): Promise<void>;
  log?(line: string): void;
};
export type McpServerOptions = {
  deps: McpDependencies;
  env?: NodeJS.ProcessEnv;
  stdout: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  serverInfo?: { name: string; version: string };
  timeouts?: Record<string, number>;
};

const TOOL_TIMEOUTS: Record<string, number> = {
  navigate: 30_000,
  act: 10_000,
  snapshot: 20_000,
  sense: 20_000,
  diagnose: 20_000,
  extract: 60_000,
  parallel: 60_000,
  playbook: 60_000,
};
const DEFAULT_TOOL_TIMEOUT = 30_000;
const HARD_TIMEOUT = 60_000;

export class ToolCallError extends Error {
  code: string;
  hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

function codeOf(error: any): string {
  return (
    error?.error_code ??
    error?.code ??
    (typeof error?.details?.code === "string"
      ? error.details.code
      : undefined) ??
    "EGO_MCP_FAILED"
  );
}

export function formatToolError(tool: string, error: unknown): string {
  const raw = error as any;
  const code = codeOf(raw);
  const message = String(
    raw?.message ?? raw?.reason ?? error ?? "unknown error",
  )
    .replace(/\s+/g, " ")
    .slice(0, 600);
  const hints: Record<string, string> = {
    EGO_CONFIRM_REQUIRED:
      "Ask the user to approve this action; do not approve or retry it automatically.",
    EGO_CREDENTIAL_NOT_FOUND:
      "The credential reference is not configured. Do not fall back to a literal value.",
    EGO_TASK_SPACE_USER_IN_CONTROL:
      "The user controls this space. Wait, then call task_space wait_control or takeover; do not retry blindly.",
    EGO_TASK_SPACE_INACTIVE:
      "The task ended. Wait for the user to continue, then claim the space again.",
    EGO_TASK_SPACE_NOT_SELECTED:
      "Call task_space use with a space id or name first.",
    EGO_TASK_SPACE_NOT_FOUND:
      "List task spaces and use an existing id or name.",
    EGO_TASK_SPACE_NAME_IN_USE:
      "That name belongs to a user space. Use task_space claim or takeover after user approval.",
    EGO_POLICY_DENIED:
      "The security policy denied this action. Do not retry; report it to the user.",
    EGO_NETWORK_PENDING:
      "The request is still loading. Wait for settle, then request the body again.",
    EGO_TASK_HOST_DISCONNECTED:
      "The browser host is not reachable. Restart Cairn, then take a fresh snapshot.",
    EGO_MCP_TIMEOUT:
      "The call timed out. Cancellation and timeouts do not roll back side effects; take a fresh snapshot before retrying.",
    EGO_MCP_CANCELLED:
      "The call was cancelled. Side effects may already have happened; take a fresh snapshot.",
  };
  const hint = raw?.hint ?? hints[code];
  const needsConfirm =
    code === "EGO_CONFIRM_REQUIRED"
      ? `needs_confirm: ${raw?.details?.action ?? "action"} @ ${raw?.details?.origin ?? "unknown origin"}`
      : raw?.needsConfirm;
  const prefix = code.startsWith("EGO_") ? code : "EGO_MCP_FAILED";
  const prefixLine = needsConfirm ? `${needsConfirm}\n` : "";
  return `[${prefix}] ${message}\n${prefixLine}${
    hint
      ? `hint: ${hint}`
      : `hint: inspect the error on tool ${tool} and retry only if it is transient.`
  }`;
}

function approvalTool(name: string, args: Record<string, unknown>): boolean {
  return (
    name === "task_space" &&
    ["claim", "takeover", "wait_control"].includes(String(args.action))
  );
}

function timeoutFor(name: string, args: Record<string, unknown>): number {
  if (approvalTool(name, args)) return 120_000;
  const configured =
    name === "wait" && Number.isFinite(args.timeout)
      ? Math.min(Number(args.timeout), 30_000)
      : name === "act" &&
          (args.intent !== undefined ||
            args.autoDismiss !== undefined ||
            args.verify !== undefined)
        ? 20_000
        : (TOOL_TIMEOUTS[name] ?? DEFAULT_TOOL_TIMEOUT);
  return Math.max(1, Math.min(configured, HARD_TIMEOUT));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new ToolCallError(
            "EGO_MCP_TIMEOUT",
            `tool call exceeded ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function serverInfoFromPackage(): { name: string; version: string } {
  for (const relative of [
    "../package.json",
    "../../package.json",
    "../../../package.json",
  ]) {
    try {
      const raw = readFileSync(new URL(relative, import.meta.url), "utf8");
      const pkg = JSON.parse(raw);
      if (pkg?.name && pkg?.version)
        return { name: "cairn", version: String(pkg.version) };
    } catch {
      // Try the next layout (dist/src/mcp vs dist/out bundle).
    }
  }
  return { name: "cairn", version: CAIRN_VERSION };
}

export class McpServer {
  readonly deps: McpDependencies;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly serverInfo: { name: string; version: string };
  private initialized = false;
  private clientInfo?: Record<string, unknown>;
  private cancelled = new Set<string | number>();
  private reader = new FrameReader();
  private closed = false;
  private pending = new Set<Promise<void>>();
  private timeouts: Record<string, number>;

  constructor(options: McpServerOptions) {
    this.deps = options.deps;
    this.env = options.env ?? process.env;
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.serverInfo = options.serverInfo ?? serverInfoFromPackage();
    this.timeouts = options.timeouts ?? {};
  }

  private log(line: string): void {
    this.deps.log?.(line);
    this.stderr?.write(`${line}\n`);
  }

  private send(message: object): void {
    if (this.closed) return;
    try {
      this.stdout.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.closed = true;
      this.log(`[mcp] stdout closed: ${String(error)}`);
    }
  }

  feed(chunk: string): void {
    let lines: string[];
    try {
      lines = this.reader.push(chunk);
    } catch (error) {
      this.send(rpcError(null, -32600, String((error as Error).message)));
      return;
    }
    for (const line of lines) {
      const job = this.handleLine(line);
      this.pending.add(job);
      void job.finally(() => this.pending.delete(job));
    }
  }

  async end(): Promise<void> {
    const line = this.reader.end();
    if (line) {
      const job = this.handleLine(line);
      this.pending.add(job);
      void job.finally(() => this.pending.delete(job));
    }
    await Promise.allSettled([...this.pending]);
    this.closed = true;
  }

  async handleLine(line: string): Promise<void> {
    const parsed = parseFrame(line);
    if ("response" in parsed) {
      this.send(parsed.response);
      return;
    }
    await this.handleMessage(parsed.message);
  }

  private async handleMessage(message: JsonRpcMessage): Promise<void> {
    const method = String(message.method);
    const id = message.id as JsonRpcId;
    const notification = isNotification(message);
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (method === "initialize") return this.handleInitialize(id, params);
    if (method === "notifications/initialized") {
      this.initialized = true;
      return;
    }
    if (method === "notifications/cancelled") {
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number")
        this.cancelled.add(requestId);
      return;
    }
    if (method === "ping") {
      if (!notification) this.send(rpcResult(id, {}));
      return;
    }
    if (!this.initialized) {
      if (!notification)
        this.send(
          rpcError(
            id,
            -32002,
            "Server not initialized: send initialize then notifications/initialized",
          ),
        );
      return;
    }
    if (method === "tools/list") {
      if (!notification) this.send(rpcResult(id, { tools: this.deps.tools }));
      return;
    }
    if (method === "tools/call") {
      if (notification) return;
      await this.handleToolCall(id, params);
      return;
    }
    if (!notification)
      this.send(rpcError(id, -32601, `Method not found: ${method}`));
  }

  private handleInitialize(id: JsonRpcId, params: Record<string, unknown>) {
    if (Object.hasOwn(params, "clientInfo") && params.clientInfo)
      this.clientInfo = params.clientInfo as Record<string, unknown>;
    const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
    this.send(
      rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: this.serverInfo,
      }),
    );
  }

  private async handleToolCall(
    id: JsonRpcId,
    params: Record<string, unknown>,
  ): Promise<void> {
    const name = params.name;
    if (typeof name !== "string" || !name) {
      this.send(
        rpcError(id, -32602, "Invalid params: name must be a non-empty string"),
      );
      return;
    }
    const tool = this.deps.tools.find((item) => item.name === name);
    if (!tool) {
      this.send(rpcError(id, -32602, `Unknown tool: ${name}`));
      return;
    }
    let args: Record<string, unknown> = {};
    if (params.arguments !== undefined) {
      if (
        !params.arguments ||
        typeof params.arguments !== "object" ||
        Array.isArray(params.arguments)
      ) {
        this.send(
          rpcError(id, -32602, "Invalid params: arguments must be an object"),
        );
        return;
      }
      args = params.arguments as Record<string, unknown>;
    }
    const schemaError = validateSchema(tool.inputSchema, args, "arguments");
    if (schemaError) {
      this.send(rpcError(id, -32602, `Invalid params: ${schemaError}`));
      return;
    }
    const kind = String(
      args.action ?? args.kind ?? args.op ?? args.for ?? "call",
    );
    const timeoutMs = Math.min(
      this.timeouts[name] ?? timeoutFor(name, args),
      approvalTool(name, args) ? 125_000 : HARD_TIMEOUT,
    );
    let result: McpToolCallResult;
    let ok = true;
    try {
      result = await withTimeout(this.runTool(tool, args), timeoutMs);
      if (result.isError) ok = false;
    } catch (error) {
      ok = false;
      result = {
        text: formatToolError(name, error),
        isError: true,
      };
    }
    const audit = this.deps.audit?.({
      tool: name,
      kind,
      ok,
      ...(this.clientInfo ? { clientInfo: this.clientInfo } : {}),
      params: args,
    });
    if (audit) void Promise.resolve(audit).catch(() => {});
    if (this.cancelled.delete(id)) return;
    this.send(rpcResult(id, toolResultContent(result)));
  }

  private async runTool(
    tool: McpTool,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    try {
      return await this.deps.call(tool.name, args, {
        ...(this.clientInfo ? { clientInfo: this.clientInfo } : {}),
      });
    } catch (error) {
      if (
        codeOf(error) === "EGO_TASK_HOST_DISCONNECTED" &&
        tool.annotations.readOnlyHint &&
        this.deps.reconnect
      ) {
        await this.deps.reconnect();
        return this.deps.call(tool.name, args, {
          ...(this.clientInfo ? { clientInfo: this.clientInfo } : {}),
        });
      }
      throw error;
    }
  }
}

function toolResultContent(result: McpToolCallResult) {
  const content: Array<Record<string, unknown>> = [
    { type: "text", text: result.text },
  ];
  if (result.image)
    content.push({
      type: "image",
      data: result.image.data,
      mimeType: result.image.mimeType,
    });
  return {
    content,
    ...(result.isError ? { isError: true } : {}),
  };
}

export function createMcpServer(options: McpServerOptions): McpServer {
  return new McpServer(options);
}

/** Real stdio entry: lazy runtime, stdout reserved for frames. */
export async function runMcpServer(
  argv: string[] = [],
  options: {
    stdin?: NodeJS.ReadableStream;
    stdout?: { write(chunk: string): unknown };
    stderr?: { write(chunk: string): unknown };
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stderrSink = options.stderr ?? process.stderr;
  // Protocol stdout is reserved for frames, so warnings go to stderr.
  applyCairnEnvAliases(env, (line) => stderrSink.write(`cairn: ${line}\n`));
  if (env.EGO_MCP_DISABLE === "1") {
    (options.stderr ?? process.stderr).write(
      "cairn mcp: disabled by EGO_MCP_DISABLE=1\n",
    );
    return 2;
  }
  if (argv.includes("--http")) {
    (options.stderr ?? process.stderr).write(
      "cairn mcp: --http is not supported yet; use --stdio.\n",
    );
    return 2;
  }
  if (argv.length && !argv.every((arg) => arg === "--stdio")) {
    (options.stderr ?? process.stderr).write(
      "cairn mcp: only --stdio is supported.\n",
    );
    return 2;
  }

  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const redirect = (...values: unknown[]) =>
    stderr.write(`${values.map((value) => String(value)).join(" ")}\n`);
  for (const method of [
    "log",
    "info",
    "warn",
    "error",
    "debug",
    "trace",
  ] as const)
    (console as any)[method] = redirect;
  (globalThis as any).cliLog = redirect;

  const runtime = createRuntime({ env, stderr });
  const server = createMcpServer({
    deps: {
      tools: selectTools(env),
      call: (name, args, context) => runtime.call(name, args, context),
      audit: (entry) => runtime.audit(entry),
      reconnect: () => runtime.reconnect(),
      log: (line) => stderr.write(`${line}\n`),
    },
    env,
    stdout,
    stderr,
  });
  const stdin = options.stdin ?? process.stdin;
  await new Promise<void>((resolve) => {
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => server.feed(chunk));
    stdin.on("end", () => {
      void server.end().finally(() => void runtime.dispose().finally(resolve));
    });
    stdin.on("error", () => {
      void server.end().finally(() => void runtime.dispose().finally(resolve));
    });
    stdin.resume?.();
  });
  return 0;
}
