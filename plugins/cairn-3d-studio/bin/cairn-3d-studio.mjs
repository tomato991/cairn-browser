#!/usr/bin/env node
// CLI entrypoint for @cairn/3d-studio: `mcp`, `preview`, and `--version`.

import path from "node:path";

import { startMcpStdioServer } from "../src/mcp-server.mjs";
import { createPreviewServer } from "../src/preview-server.mjs";
import { loadDemoScene, StudioScene } from "../src/scene.mjs";

const VERSION = "0.1.0";

function printHelp() {
  process.stdout.write(`cairn-3d-studio v${VERSION}

Usage:
  cairn-3d-studio mcp [--demo] [--export-root <dir>] [--three-dir <dir>]
  cairn-3d-studio preview [--demo] [--export-root <dir>] [--three-dir <dir>] [--port <n>]
  cairn-3d-studio --version
`);
}

function parseFlags(args) {
  const flags = {
    demo: false,
    exportRoot: process.cwd(),
    threeDir: undefined,
    port: 0,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--demo") {
      flags.demo = true;
    } else if (a === "--export-root" && i + 1 < args.length) {
      flags.exportRoot = path.resolve(args[++i]);
    } else if (a === "--three-dir" && i + 1 < args.length) {
      flags.threeDir = path.resolve(args[++i]);
    } else if (a === "--port" && i + 1 < args.length) {
      const port = Number(args[++i]);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new RangeError(`Invalid port: ${args[i]}`);
      }
      flags.port = port;
    } else if (a === "-h" || a === "--help") {
      flags.help = true;
    } else if (a === "-v" || a === "--version") {
      flags.version = true;
    } else {
      throw new RangeError(`Unknown argument: ${a}`);
    }
  }
  return flags;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const subcommand = argv[0];
  const flags = parseFlags(argv.slice(1));

  if (subcommand === "mcp") {
    const scene = new StudioScene();
    if (flags.demo) {
      loadDemoScene(scene);
    }
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    startMcpStdioServer({
      scene,
      exportRoot: flags.exportRoot,
      threeDir: flags.threeDir,
      onShutdown: () => resolveDone(),
    });
    await done;
    return;
  }

  if (subcommand === "preview") {
    const scene = new StudioScene();
    if (flags.demo) {
      loadDemoScene(scene);
    }
    const server = await createPreviewServer({
      scene,
      port: flags.port,
      threeDir: flags.threeDir,
    });
    process.stdout.write(
      `${JSON.stringify({
        url: server.url,
        port: server.port,
        revision: scene.revision,
        nodeCount: scene.nodes.size,
      })}\n`,
    );

    const stop = async () => {
      await server.close();
      process.exit(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }

  throw new RangeError(`Unknown subcommand: ${subcommand}`);
}

main().catch((err) => {
  process.stderr.write(`[cairn-3d-studio] ${err?.message ?? err}\n`);
  process.exit(1);
});
