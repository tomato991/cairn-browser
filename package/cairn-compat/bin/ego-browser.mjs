#!/usr/bin/env node
// Compatibility shim: `ego-browser` forwards its argv, stdio and exit code to
// the primary `cairn` CLI.

import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = (() => {
  try {
    return realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return null;
  }
})();

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name) {
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function findCairn() {
  const fromEnv = process.env.CAIRN_BIN;
  if (fromEnv && fromEnv.trim() !== "" && isExecutable(fromEnv)) return fromEnv;
  const onPath = findOnPath("cairn");
  // A `cairn` entry that resolves back to this shim (e.g. a symlink) would
  // recurse forever; treat it as missing instead.
  if (onPath && SELF) {
    try {
      if (realpathSync(onPath) === SELF) return null;
    } catch {
      // Unreadable target: let the spawn failure report it.
    }
  }
  return onPath;
}

const cairn = findCairn();
if (!cairn) {
  process.stderr.write(
    "ego-browser: the cairn CLI was not found. " +
      "Install cairn or point CAIRN_BIN at it.\n",
  );
  process.exit(127);
}

let finished = false;
const child = spawn(cairn, process.argv.slice(2), { stdio: "inherit" });
child.on("error", (error) => {
  if (finished) return;
  finished = true;
  process.stderr.write(
    `ego-browser: failed to run ${cairn}: ${error.message}\n`,
  );
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (finished) return;
  finished = true;
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
