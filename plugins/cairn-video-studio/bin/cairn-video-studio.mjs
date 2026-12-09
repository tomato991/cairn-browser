#!/usr/bin/env node
// CLI entrypoint for @cairn/video-studio stdio MCP server.

import path from "node:path";

import { resolveExportRoot } from "../src/path-guard.mjs";
import { startMcpStdioServer } from "../src/mcp-server.mjs";

const VERSION = "0.1.0";

function printHelp() {
  process.stdout.write(`cairn-video-studio v${VERSION}

Usage:
  cairn-video-studio [--export-root <dir>]
  cairn-video-studio mcp [--export-root <dir>]
  cairn-video-studio --version
  cairn-video-studio --help
`);
}

function parseFlags(args) {
  const flags = {
    exportRoot: undefined,
    help: false,
    version: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "mcp" && i === 0) {
      continue;
    }
    if (arg === "--export-root") {
      if (i + 1 >= args.length) {
        throw new RangeError("--export-root requires a directory path");
      }
      flags.exportRoot = path.resolve(args[++i]);
    } else if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else {
      throw new RangeError(`Unknown argument: ${arg}`);
    }
  }
  return flags;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (flags.help) {
    printHelp();
    return;
  }

  const exportRoot = resolveExportRoot({
    exportRoot: flags.exportRoot,
    env: process.env,
  });

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  startMcpStdioServer({
    exportRoot,
    env: process.env,
    onShutdown: () => resolveDone(),
  });

  await done;
}

main().catch((err) => {
  process.stderr.write(`[cairn-video-studio] ${err?.message ?? err}\n`);
  process.exit(1);
});
