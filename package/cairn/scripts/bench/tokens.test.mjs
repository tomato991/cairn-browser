import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countExternalTokens,
  normalizeSnapshot,
  estimateTokens,
  lineDiffStats,
  parseTokenizerOutput,
  resetTokenCache,
  snapshotStats,
} from "./tokens.mjs";

test("heuristic-v1 counts words, digits, whitespace and wide characters", () => {
  assert.equal(estimateTokens("hello world"), 3);
  assert.equal(estimateTokens("123456"), 2);
  assert.equal(estimateTokens("12"), 1);
  assert.equal(estimateTokens("!!!"), 3);
  assert.equal(estimateTokens("a   b"), 3);
  assert.equal(estimateTokens("你好"), 3);
  assert.equal(estimateTokens("café"), 3);
  assert.equal(estimateTokens("abc123"), 2);
  assert.equal(estimateTokens("Hello, 世界!"), 7);
  assert.equal(estimateTokens(""), 0);
});

test("normalization drops the context hint and stabilizes ref widths", () => {
  const text =
    '[p2 "Fixture list" | space "x"(1796204052568001): 2 managed]\nbutton "A" [ref=2]\nbutton [ref=1143]';
  assert.equal(normalizeSnapshot(text), 'button "A" [ref=0]\nbutton [ref=0]');
  assert.equal(normalizeSnapshot("plain [ref=9]"), "plain [ref=0]");
});

test("snapshot stats report chars, bytes, lines and refs", () => {
  const stats = snapshotStats('button "Save" [ref=3]\ngeneric');
  assert.equal(stats.chars, 29);
  assert.equal(stats.lines, 2);
  assert.equal(stats.refs, 1);
  assert.equal(stats.bytes, 29);
  assert.equal(stats.tokens_b4, Math.ceil(29 / 4));
  assert.equal(
    stats.tokens_v1,
    estimateTokens('button "Save" [ref=3]\ngeneric'),
  );
});

test("line diff counts only lines that are new to the next snapshot", () => {
  assert.deepEqual(lineDiffStats("a\nb", "a\nb"), {
    addedLines: 0,
    addedChars: 0,
    addedTokens: 0,
  });
  assert.deepEqual(lineDiffStats("a\nb", "a\nc"), {
    addedLines: 1,
    addedChars: 1,
    addedTokens: 1,
  });
  assert.equal(lineDiffStats("x\nx", "x\nx\nx").addedLines, 1);
});

test("tokenizer output accepts a bare integer or a tokens object", () => {
  assert.equal(parseTokenizerOutput("42"), 42);
  assert.equal(parseTokenizerOutput('{"tokens": 7}'), 7);
  assert.throws(() => parseTokenizerOutput("nope"), /did not return/);
});

test("an external tokenizer is spawned over stdin and cached", async () => {
  resetTokenCache();
  const command = `${process.execPath} -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.stringify({tokens:Math.ceil(d.length/4)})))'`;
  assert.equal(await countExternalTokens("abcdefgh", command), 2);
  assert.equal(await countExternalTokens("abcdefgh", command), 2);
  assert.equal(await countExternalTokens("abcd", command), 1);
});
