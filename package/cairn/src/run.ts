import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  linuxHostStatus,
  openLinuxWindow,
  setThemeMode,
  stopLinuxHost,
} from "./linux/index.js";
import {
  THEME_MODES,
  isThemeMode,
  readThemePreference,
  resolveTheme,
} from "./linux/theme.js";
import {
  stdin as processStdin,
  stdout as processStdout,
  stderr as processStderr,
} from "node:process";
import { parse } from "acorn";
import { runDoctor } from "./linux/doctor.js";
import {
  checkForUpdates,
  formatUpdateCheckText,
  readUpdateSnapshotSync,
} from "./update-check.js";
import { runArchiveCli } from "./snapshot-archive.js";
import { runExportCli } from "./artifact-export.js";
import { runImportCli } from "./import-profile.js";
import { runRecordCli } from "./record-playbook.js";
import { runRouterCli } from "./router.js";
import { runScheduleCli } from "./scheduler.js";
import { runSkillsCli } from "./skill-governor/cli.js";
import { runSupplyChainCli } from "./supply-chain/cli.js";
import { runTeleportCli } from "./teleport.js";

import { formatCliLogValue } from "./format.js";
import { CAIRN_VERSION } from "./version.js";
import { applyCairnEnvAliases } from "./env-compat.js";
import { runMcpServer } from "./mcp/server.js";
import * as helpers from "./helpers.js";
import { addPageContextHint } from "./page-context-guard.js";
import {
  bufferOutput,
  createRoundConsole,
  flushSink,
  resetSink,
} from "./output-sink.js";

type WritableLike = {
  write(chunk: string): unknown;
};

type ReadableLike = {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type RunMainOptions = {
  argv?: string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: ReadableLike;
  stdinText?: string;
};

export const HELP = `cairn

Cairn is a Linux-native browser automation runtime and Chrome/CDP host.
Read the Cairn skill for the default workflow and examples.

Typical usage:
  cairn <<'JS'
  const task = await taskSpace('demo')
  const page = task.page('p1')
  await page.goto('https://example.com')
  console.log(await page.snapshot())
  JS

  cairn nodejs [--sdk-path <bundle>] [-e <code>]

Helpers are pre-imported and the browser connection is prepared automatically.
CAIRN_* is the primary env prefix; EGO_* variables remain supported as fallbacks.

Commands:
  cairn nodejs     execute JS from stdin or -e <code> (supports --sdk-path)
  cairn mcp        serve browser tools over MCP stdio
  cairn skill      print the usage guide
  cairn --version  print the Cairn version (-v and version also work)
  cairn doctor [--json] [--strict]
                   diagnose Node, Chrome, theme, pipe, display, proxy, state,
                   host, MCP and disk; --strict treats warnings as errors
  cairn status     report whether the shared Linux host is running
  cairn stop       stop the shared Linux host
  cairn check-update [--json] [--refresh]
                   check public GitHub releases (read-only; confirmation required to upgrade)
  cairn theme [system|dark|light|aurora|amber|crimson|paper]
                   print or set the browser shell theme
  cairn open [URL] [--browser|--app] [--new-window] [--focus] [--engine=native|chrome]
                   open URL (default: the Cairn home page) in a browser window
  cairn teleport <export|import|inspect|revoke> [--origin <url>] [--domain <pattern>] [options]
                   zero-plaintext AES-256-GCM session/cookie teleportation
  cairn router <install|doctor|guard> [options]
                   cross-agent 3-tier router & Layer 0 private-surface guard
  cairn record <compile|list|inspect|delete> [options]
                   compile action/API traces into zero-plaintext playbooks
  cairn schedule <add|list|get|pause|resume|remove|next|tick> [options]
                   cron/@every scheduled runs with write-barrier policy & circuit breaker
  cairn archive <add|list|get|delete|search|context> [options]
                   sanitized local snapshot archive with BM25 search & token-budgeted context
  cairn export --format <html|csv|json|md> [options]
                   sanitized CSV/HTML/JSON/Markdown artifact export with CSP & formula guard
  cairn import --bookmarks-file <path> [--format chromium-json|netscape-html] [--allow-query] [--apply --expect-digest <sha256>]
                   dry-run-default safe bookmarks importer (never touches Cookies or Login Data)
  cairn skills <list|audit|resolve|pin|unpin|disable|enable> [options]
                   5-layer skill registry, conflict audit, token-budget resolver & policy lockfile
  cairn supply-chain <audit|check-updates|update|rollback|doctor|lock> [options]
                   supply-chain security audit, lockfile, staged updates, rollback & backend doctor
`;

export const USAGE = `Usage:
  cairn

  cairn <<'JS'
  const task = await taskSpace('demo')
  const page = task.page('p1')
  await page.goto('https://example.com')
  console.log(await page.snapshot())
  JS

  cairn nodejs [--sdk-path <path>] [-e <code>]
  cairn open [URL] [--browser|--app] [--new-window] [--focus] [--engine=native|chrome]
  cairn theme [system|dark|light|aurora|amber|crimson|paper]
  cairn doctor [--json] [--strict]
  cairn check-update [--json] [--refresh]
  cairn teleport <export|import|inspect|revoke> [--origin <url>] [--domain <pattern>] [options]
  cairn router <install|doctor|guard> [options]
  cairn record <compile|list|inspect|delete> [options]
  cairn schedule <add|list|get|pause|resume|remove|next|tick> [options]
  cairn archive <add|list|get|delete|search|context> [options]
  cairn export --format <html|csv|json|md> [options]
  cairn import --bookmarks-file <path> [--format chromium-json|netscape-html] [--allow-query] [--apply --expect-digest <sha256>]
  cairn skills <list|audit|resolve|pin|unpin|disable|enable> [options]
  cairn supply-chain <audit|check-updates|update|rollback|doctor|lock> [options]
`;

export async function runMain(options: RunMainOptions = {}) {
  // Every CLI path below reads process.env; alias CAIRN_* first.
  applyCairnEnvAliases();
  const argv = options.argv || process.argv.slice(2);
  const stdout = options.stdout || processStdout;
  const stderr = options.stderr || processStderr;

  if (argv[0] === "-h" || argv[0] === "--help") {
    write(stdout, HELP);
    return 0;
  }
  if (
    argv.length === 1 &&
    (argv[0] === "-v" || argv[0] === "--version" || argv[0] === "version")
  ) {
    write(stdout, `cairn ${CAIRN_VERSION}\n`);
    return 0;
  }
  if (argv.length === 1 && argv[0] === "skill") {
    write(
      stdout,
      await readFile(
        new URL("./cairn-browser/SKILL.md", import.meta.url),
        "utf8",
      ),
    );
    return 0;
  }
  if (argv.length === 1 && argv[0] === "stop") {
    await stopLinuxHost();
    write(stdout, "Linux host stopped.\n");
    return 0;
  }
  if (argv[0] === "mcp") {
    process.env.EGO_BROWSER_MCP = "1";
    process.env.CAIRN_BROWSER_MCP = "1";
    return runMcpServer(argv.slice(1), {
      ...(options.stdin ? { stdin: options.stdin as any } : {}),
      stdout,
      stderr,
      env: process.env,
    });
  }
  if (argv[0] === "theme") {
    if (argv.length > 2) {
      write(stderr, USAGE);
      return 2;
    }
    const requested = argv[1];
    if (!requested) {
      const mode = readThemePreference();
      write(stdout, `theme: ${mode} (resolved ${resolveTheme(mode)})\n`);
      return 0;
    }
    if (!isThemeMode(requested)) {
      write(stderr, `cairn: theme must be one of ${THEME_MODES.join(", ")}\n`);
      return 2;
    }
    const result = await setThemeMode(requested);
    write(
      stdout,
      `theme: ${result.mode} (resolved ${result.resolved}${
        result.restarted ? ", restarted" : ""
      })\n`,
    );
    if (!result.hostRunning)
      write(
        stdout,
        "Linux host is not running; the next cairn open uses this theme.\n",
      );
    return 0;
  }
  if (argv[0] === "open") {
    let url: string | undefined;
    let mode: "browser" | "app" | undefined;
    let newWindow = false;
    let focus = false;
    let engine: "native" | "chrome" | undefined;
    const args = argv.slice(1);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--browser" || arg === "--app") {
        const nextMode = arg === "--browser" ? "browser" : "app";
        if (mode && mode !== nextMode) {
          write(stderr, USAGE);
          return 2;
        }
        mode = nextMode;
        continue;
      }
      if (arg === "--new-window") {
        if (focus) {
          write(stderr, USAGE);
          return 2;
        }
        newWindow = true;
        continue;
      }
      if (arg === "--focus") {
        if (newWindow) {
          write(stderr, USAGE);
          return 2;
        }
        focus = true;
        continue;
      }
      if (arg === "--engine" || arg.startsWith("--engine=")) {
        const rawEngine =
          arg === "--engine" ? args[++i] : arg.slice("--engine=".length);
        const normalized = rawEngine?.trim().toLowerCase();
        if (normalized !== "native" && normalized !== "chrome") {
          write(stderr, USAGE);
          return 2;
        }
        if (engine && engine !== normalized) {
          write(stderr, USAGE);
          return 2;
        }
        engine = normalized;
        continue;
      }
      if (arg.startsWith("-")) {
        write(stderr, USAGE);
        return 2;
      }
      if (url !== undefined) {
        write(stderr, USAGE);
        return 2;
      }
      url = arg;
    }
    const openEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(mode ? { CAIRN_OPEN_MODE: mode } : {}),
      ...(engine ? { CAIRN_SHELL: engine } : {}),
    };
    const opened = await openLinuxWindow(url, undefined, openEnv, {
      newWindow: newWindow || (!url?.trim() && !focus),
      ...(engine ? { engine } : {}),
    });
    write(stdout, `Opened ${opened.url}\n`);
    if (opened.headless)
      write(
        stderr,
        "cairn: the host is headless, so the window is not visible; set CAIRN_LINUX_HEADLESS=0 in a desktop session to see it.\n",
      );
    return 0;
  }
  if (argv[0] === "doctor") {
    const flags = argv.slice(1);
    if (flags.some((flag) => flag !== "--json" && flag !== "--strict")) {
      write(stderr, USAGE);
      return 2;
    }
    return runDoctor({
      json: flags.includes("--json"),
      strict: flags.includes("--strict"),
      stdout,
      stderr,
    });
  }
  if (argv[0] === "check-update") {
    const flags = argv.slice(1);
    if (
      flags.some(
        (flag) =>
          flag !== "--json" && flag !== "--refresh" && flag !== "--quiet",
      )
    ) {
      write(stderr, USAGE);
      return 2;
    }
    const refresh = flags.includes("--refresh");
    const snapshot =
      refresh || flags.includes("--quiet")
        ? await checkForUpdates({ refresh })
        : readUpdateSnapshotSync();
    if (flags.includes("--quiet")) return 0;
    if (flags.includes("--json")) {
      write(stdout, `${JSON.stringify(snapshot, null, 2)}\n`);
    } else {
      write(stdout, formatUpdateCheckText(snapshot));
    }
    return 0;
  }
  if (argv.length === 1 && argv[0] === "status") {
    const status = await linuxHostStatus();
    write(
      stdout,
      status.running
        ? `Linux host running (${status.instanceId}).\n`
        : "Linux host not running.\n",
    );
    return 0;
  }
  if (argv[0] === "teleport") {
    return runTeleportCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      env: process.env,
    });
  }
  if (argv[0] === "router") {
    return runRouterCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      env: process.env,
    });
  }
  if (argv[0] === "record") {
    return runRecordCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      ...(options.stdin ? { stdin: options.stdin } : {}),
      ...(options.stdinText !== undefined
        ? { stdinText: options.stdinText }
        : {}),
      env: process.env,
    });
  }
  if (argv[0] === "schedule") {
    return runScheduleCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      env: process.env,
    });
  }
  if (argv[0] === "archive") {
    return runArchiveCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      ...(options.stdin ? { stdin: options.stdin } : {}),
      ...(options.stdinText !== undefined
        ? { stdinText: options.stdinText }
        : {}),
      env: process.env,
    });
  }
  if (argv[0] === "export") {
    return runExportCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      ...(options.stdin ? { stdin: options.stdin } : {}),
      ...(options.stdinText !== undefined
        ? { stdinText: options.stdinText }
        : {}),
      env: process.env,
    });
  }
  if (argv[0] === "import") {
    return runImportCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      env: process.env,
    });
  }
  if (argv[0] === "skills") {
    return runSkillsCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      env: process.env,
    });
  }
  if (argv[0] === "supply-chain") {
    return runSupplyChainCli({
      argv: argv.slice(1),
      stdout,
      stderr,
      env: process.env,
    });
  }
  const parsed = parseScriptArgs(argv);
  if (parsed.kind === "help") {
    write(stdout, HELP);
    return 0;
  }
  if (parsed.kind === "error") {
    write(stderr, parsed.message);
    return 2;
  }

  let externalSdk:
    | {
        resolvedPath: string;
        targetReal: string;
      }
    | undefined;
  if (parsed.sdkPath !== undefined) {
    const resolvedPath = resolve(parsed.sdkPath);
    let fileStat;
    try {
      fileStat = await stat(resolvedPath);
    } catch (error: any) {
      write(
        stderr,
        `cairn: SDK bundle not found at ${resolvedPath}: ${error?.message ?? error}\n`,
      );
      return 1;
    }
    if (!fileStat.isFile()) {
      write(stderr, `cairn: SDK path is not a file: ${resolvedPath}\n`);
      return 1;
    }
    const selfReal = await realpath(fileURLToPath(import.meta.url)).catch(() =>
      fileURLToPath(import.meta.url),
    );
    const targetReal = await realpath(resolvedPath).catch(() => resolvedPath);
    if (targetReal !== selfReal) {
      externalSdk = { resolvedPath, targetReal };
    }
  }

  const code =
    parsed.evalCode !== undefined
      ? parsed.evalCode
      : options.stdinText !== undefined
        ? options.stdinText
        : await readAll(options.stdin || processStdin);
  if (!code.trim()) {
    write(stderr, USAGE);
    return 2;
  }

  if (externalSdk) {
    const sdkModule = (await import(
      pathToFileURL(externalSdk.targetReal).href
    )) as {
      runMain?: (opts: RunMainOptions) => Promise<number | undefined>;
    };
    if (typeof sdkModule?.runMain !== "function") {
      write(
        stderr,
        `cairn: SDK bundle at ${externalSdk.resolvedPath} does not export runMain\n`,
      );
      return 1;
    }
    const exitCode = await sdkModule.runMain({
      argv: [],
      stdout,
      stderr,
      stdin: Readable.from([code]),
      stdinText: code,
    });
    return typeof exitCode === "number" ? exitCode : 0;
  }

  await execute(code, stdout);
  return 0;
}

type ParsedScriptArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "run"; sdkPath?: string; evalCode?: string };

function parseScriptArgs(argv: string[]): ParsedScriptArgs {
  const args = argv[0] === "nodejs" ? argv.slice(1) : argv;
  let sdkPath: string | undefined;
  let evalCode: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--sdk-path") {
      if (i + 1 >= args.length || !args[i + 1]) {
        return {
          kind: "error",
          message: "cairn: --sdk-path requires a path\n",
        };
      }
      sdkPath = args[++i];
      continue;
    }
    if (arg.startsWith("--sdk-path=")) {
      const value = arg.slice("--sdk-path=".length);
      if (!value) {
        return {
          kind: "error",
          message: "cairn: --sdk-path requires a path\n",
        };
      }
      sdkPath = value;
      continue;
    }
    if (arg === "-e" || arg === "--eval") {
      if (i + 1 >= args.length) {
        return {
          kind: "error",
          message: `cairn: ${arg} requires a JavaScript argument\n`,
        };
      }
      evalCode = args[++i];
      continue;
    }
    if (arg.startsWith("--eval=")) {
      evalCode = arg.slice("--eval=".length);
      continue;
    }
    return { kind: "error", message: USAGE };
  }
  return { kind: "run", sdkPath, evalCode };
}

async function execute(code: string, stdout: WritableLike) {
  resetSink();
  const context = await executionContext();
  // Helpers remain globally visible for loaded agent modules, but console is a
  // lexical round parameter so the CLI never replaces Node's process console.
  const globalHelpers = { ...context };
  delete globalHelpers.console;
  Object.assign(globalThis, globalHelpers);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const names = Object.keys(context);
  const values = Object.values(context);
  let fn: (...args: unknown[]) => Promise<unknown>;
  try {
    fn = new AsyncFunction(...names, `"use strict";\n${code}`);
  } catch (error) {
    flushSink(stdout, true);
    throw userScriptSyntaxError(code, error);
  }
  try {
    await fn(...values);
  } catch (error) {
    // The thrown Error surfaces the hard-stop message on its own, so flush as a thrown
    // completion (drop the buffer, stay silent) and let it propagate.
    flushSink(stdout, true);
    throw addPageContextHint(error);
  }
  flushSink(stdout, false);
}

function userScriptSyntaxError(code: string, original: unknown): SyntaxError {
  const originalMessage =
    original instanceof Error ? original.message : String(original);
  try {
    // V8 omits source locations for Function-constructor syntax errors. Acorn
    // only runs after compilation fails and recovers the location in the
    // user's script; wrapping preserves top-level await support.
    parse(`async function __egoBrowserUserScript__() {\n${code}\n}`, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
  } catch (parseError) {
    const location = (parseError as { loc?: { line: number; column: number } })
      .loc;
    if (location && location.line >= 2) {
      const userLineNumber = location.line - 1;
      const sourceLine = code.split(/\r?\n/)[userLineNumber - 1] ?? "";
      const columnNumber = location.column + 1;
      const error = new SyntaxError(
        `Browser script syntax error at line ${userLineNumber}, column ${columnNumber}: ${originalMessage}\n` +
          `${userLineNumber} | ${sourceLine}\n` +
          `${" ".repeat(String(userLineNumber).length + 3 + location.column)}^`,
      );
      (error as SyntaxError & { cause?: unknown }).cause = original;
      return error;
    }
  }
  return original instanceof SyntaxError
    ? original
    : new SyntaxError(originalMessage);
}

export async function executionContext() {
  const agentHelpers = await helpers.loadAgentHelpers();
  // Single source of truth for the agent-facing surface: the same helperContext()
  // that installEgoSdk() exposes in the browser runtime, so the CLI and SDK paths
  // cannot drift apart (and `help` exists in both).
  const context: Record<string, any> = helpers.helperContext(agentHelpers);
  context.cliLog = (...args: unknown[]) => {
    // Buffer rather than write through; execute() flushes (or discards on hard stop)
    // once the script settles. Keeps the CLI path identical to the SDK path.
    bufferOutput(`${args.map(formatCliLogValue).join(" ")}\n`);
  };
  // A lexical parameter shadows Node's global console without mutating it.
  context.console = createRoundConsole();
  return context;
}

function readAll(stream: ReadableLike) {
  return new Promise<string>((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
    });
    stream.on("end", () => resolve(data));
    stream.on("error", reject);
  });
}

function write(stream: WritableLike, text: string) {
  stream.write(text);
}
