// Shared heuristic-v1 token estimator. The Linux snapshot budget and the
// benchmark both use this module so their numbers stay comparable.

function isSpaceCode(code: number): boolean {
  if (code <= 127) return code === 32 || (code >= 9 && code <= 13);
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isCjkCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

/**
 * English words: ceil(length/5); digit runs: ceil(length/3); whitespace runs:
 * 1; ASCII punctuation/symbols: 1 each; CJK: 1.3 each; other non-ASCII: 2
 * each. The total is rounded up.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(accumulateTokens(0, text));
}

/** Continue the unrounded total at a known token boundary, preserving addition order. */
export function accumulateTokens(total: number, text: string): number {
  const source = typeof text === "string" ? text : String(text ?? "");
  const len = source.length;
  let index = 0;
  while (index < len) {
    const code = source.charCodeAt(index);
    if (isSpaceCode(code)) {
      index++;
      while (index < len && isSpaceCode(source.charCodeAt(index))) index++;
      total += 1;
      continue;
    }
    if (code >= 48 && code <= 57) {
      const start = index;
      index++;
      while (index < len) {
        const c = source.charCodeAt(index);
        if (c < 48 || c > 57) break;
        index++;
      }
      total += Math.ceil((index - start) / 3);
      continue;
    }
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      const start = index;
      index++;
      while (index < len) {
        const c = source.charCodeAt(index);
        if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) break;
        index++;
      }
      total += Math.ceil((index - start) / 5);
      continue;
    }
    if (code <= 127) {
      total += 1;
      index++;
      continue;
    }
    const width =
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < len &&
      (source.charCodeAt(index + 1) & 0xfc00) === 0xdc00
        ? 2
        : 1;
    total += isCjkCode(code) ? 1.3 : 2;
    index += width;
  }
  return total;
}

/** Truncate a display name and show how many characters were removed. */
export function truncateSnapshotName(name: string, limit: number): string {
  if (name.length <= limit) return name;
  let count = 0;
  let cutIndex = 0;
  for (let i = 0; i < name.length;) {
    const code = name.charCodeAt(i);
    const width =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < name.length &&
      (name.charCodeAt(i + 1) & 0xfc00) === 0xdc00
        ? 2
        : 1;
    if (count === limit) cutIndex = i;
    count++;
    i += width;
  }
  if (count <= limit) return name;
  return `${name.slice(0, cutIndex)}…(+${count - limit})`;
}
