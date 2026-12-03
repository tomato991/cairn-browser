// Heuristic token estimation and optional external tokenizer support.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { estimateTokens } from "../../dist/src/snapshot-tokens.js";

export { estimateTokens };

/**
 * Token metrics need the same text for the same page. Drop the SDK's
 * page-context hint line (it carries a timestamp-derived space id and page
 * labels) and normalize ref numbers to one digit, which Chrome allocates
 * differently per browser instance.
 */
export function normalizeSnapshot(text) {
  const lines = String(text ?? "").split("\n");
  if (
    lines.length &&
    /^\[p\d+ /.test(lines[0]) &&
    lines[0].includes('| space "')
  )
    lines.shift();
  return lines
    .map((line) =>
      line
        .replace(/\[ref=\d+\]/g, "[ref=0]")
        .replace(/orphan frame [0-9A-Fa-f]+/g, "orphan frame FRAME"),
    )
    .join("\n");
}

export function snapshotStats(text) {
  const source = String(text ?? "");
  const chars = [...source].length;
  const bytes = Buffer.byteLength(source, "utf8");
  const lines = source ? source.split("\n").length : 0;
  const refs = (source.match(/\[ref=\d+\]/g) || []).length;
  return {
    chars,
    bytes,
    lines,
    refs,
    tokens_v1: estimateTokens(source),
    tokens_b4: Math.ceil(bytes / 4),
  };
}

/**
 * New lines relative to a previous snapshot (multiset difference). A changed
 * line therefore counts as one new line; unchanged lines cost nothing.
 */
export function lineDiffStats(previous, next) {
  const counts = new Map();
  for (const line of String(previous ?? "").split("\n"))
    counts.set(line, (counts.get(line) ?? 0) + 1);
  const added = [];
  for (const line of String(next ?? "").split("\n")) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) counts.set(line, remaining - 1);
    else added.push(line);
  }
  return {
    addedLines: added.length,
    addedChars: added.reduce((sum, line) => sum + line.length, 0),
    addedTokens: estimateTokens(added.join("\n")),
  };
}

export function parseTokenizerOutput(stdout) {
  const text = String(stdout ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  try {
    const parsed = JSON.parse(text);
    if (Number.isInteger(parsed?.tokens) && parsed.tokens >= 0)
      return parsed.tokens;
  } catch {}
  throw new Error(
    `tokenizer did not return a token count: ${text.slice(0, 80)}`,
  );
}

const tokenCache = new Map();

export function resetTokenCache() {
  tokenCache.clear();
}

export async function countExternalTokens(
  text,
  command,
  { timeoutMs = 10_000 } = {},
) {
  if (!command) return undefined;
  const hash = createHash("sha256")
    .update(command)
    .update("\0")
    .update(String(text))
    .digest("hex");
  if (tokenCache.has(hash)) return tokenCache.get(hash);
  const tokens = await new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`tokenizer timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status !== 0)
        return reject(
          new Error(`tokenizer exited ${status}: ${stderr.slice(-200)}`),
        );
      try {
        resolve(parseTokenizerOutput(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(String(text));
  });
  tokenCache.set(hash, tokens);
  return tokens;
}
