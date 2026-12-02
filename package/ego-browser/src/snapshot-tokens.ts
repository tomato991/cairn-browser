// Shared heuristic-v1 token estimator. The Linux snapshot budget and the
// benchmark both use this module so their numbers stay comparable.

const cjkPattern =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
const digitPattern = /[0-9]/;
const asciiWordPattern = /[A-Za-z]/;
const spacePattern = /\s/;

/**
 * English words: ceil(length/5); digit runs: ceil(length/3); whitespace runs:
 * 1; ASCII punctuation/symbols: 1 each; CJK: 1.3 each; other non-ASCII: 2
 * each. The total is rounded up.
 */
export function estimateTokens(text: string): number {
  const source = String(text ?? "");
  let total = 0;
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (spacePattern.test(char)) {
      while (index < source.length && spacePattern.test(source[index])) index++;
      total += 1;
      continue;
    }
    if (digitPattern.test(char)) {
      const start = index;
      while (index < source.length && digitPattern.test(source[index])) index++;
      total += Math.ceil((index - start) / 3);
      continue;
    }
    if (asciiWordPattern.test(char)) {
      const start = index;
      while (index < source.length && asciiWordPattern.test(source[index]))
        index++;
      total += Math.ceil((index - start) / 5);
      continue;
    }
    const code = source.codePointAt(index) as number;
    const width = code > 0xffff ? 2 : 1;
    if (code > 127) total += cjkPattern.test(char) ? 1.3 : 2;
    else total += 1;
    index += width;
  }
  return Math.ceil(total);
}

/** Truncate a display name and show how many characters were removed. */
export function truncateSnapshotName(name: string, limit: number): string {
  const chars = [...name];
  if (chars.length <= limit) return name;
  return `${chars.slice(0, limit).join("")}…(+${chars.length - limit})`;
}
