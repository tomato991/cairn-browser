// Data-only IR preflight using acorn strictly as a parser (never eval/node:vm).

import { parse } from "acorn";

export type ResourceBudget = {
  maxInputBytes: number;
  maxAstNodes: number;
  maxDepth: number;
  maxVertices: number;
  maxTextures: number;
  maxTexturePixels: number;
  maxDecodedBytes: number;
  maxOutputBytes: number;
  timeoutMs: number;
};

export const DEFAULT_PREFLIGHT_BUDGET: Readonly<ResourceBudget> = Object.freeze(
  {
    maxInputBytes: 256 * 1024,
    maxAstNodes: 10_000,
    maxDepth: 32,
    maxVertices: 1_000_000,
    maxTextures: 64,
    maxTexturePixels: 16_777_216,
    maxDecodedBytes: 64 * 1024 * 1024,
    maxOutputBytes: 8 * 1024 * 1024,
    timeoutMs: 2_000,
  },
);

export type PreflightResult<T = unknown> =
  | {
      ok: true;
      ir: Readonly<T>;
      stats: {
        inputBytes: number;
        astNodes: number;
        outputBytes: number;
        elapsedMs: number;
      };
      budget: Readonly<ResourceBudget>;
    }
  | { ok: false; code: string; detail?: string };

const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

type AcornNode = {
  type: string;
  body?: AcornNode[];
  directive?: string;
  expression?: AcornNode;
  properties?: AcornNode[];
  elements?: Array<AcornNode | null>;
  key?: AcornNode;
  value?: unknown;
  raw?: string;
  name?: string;
  kind?: string;
  computed?: boolean;
  shorthand?: boolean;
  method?: boolean;
  operator?: string;
  prefix?: boolean;
  argument?: AcornNode;
  regex?: unknown;
  bigint?: unknown;
};

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Inspect the raw literal token before IEEE-754 rounding so literals such as
 * 9007199254740993 (2^53 + 1) or 9007199254740993.0 are rejected.
 */
function isUnsafeIntegerLiteralRaw(raw: string | undefined): boolean {
  if (typeof raw !== "string") return false;
  const cleaned = raw.replace(/_/g, "").trim();
  if (/^(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|\d+)$/.test(cleaned)) {
    try {
      const bi = BigInt(cleaned);
      return bi > MAX_SAFE_BIGINT || bi < MIN_SAFE_BIGINT;
    } catch {
      return true;
    }
  }
  const decZeroFrac = /^(\d+)\.0+$/.exec(cleaned);
  if (decZeroFrac) {
    try {
      const bi = BigInt(decZeroFrac[1]);
      return bi > MAX_SAFE_BIGINT || bi < MIN_SAFE_BIGINT;
    } catch {
      return true;
    }
  }
  return false;
}

function safeMultiply(a: number, b: number): number | null {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) {
    return null;
  }
  if (a === 0 || b === 0) return 0;
  if (a > Math.floor(Number.MAX_SAFE_INTEGER / b)) return null;
  return a * b;
}

function deepFreezeNullProto<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeNullProto(item);
    return Object.freeze(value) as Readonly<T>;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreezeNullProto((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value) as Readonly<T>;
}

/** Validate declared scene/IR resource counts with overflow protection. */
export function validateIrResourceCounts(
  ir: unknown,
  budget: ResourceBudget,
): { ok: true } | { ok: false; code: string } {
  if (ir === null || typeof ir !== "object" || Array.isArray(ir)) {
    return { ok: true };
  }
  const obj = ir as Record<string, unknown>;
  if ("vertices" in obj) {
    const v = obj.vertices;
    if (
      typeof v !== "number" ||
      !Number.isSafeInteger(v) ||
      v < 0 ||
      v > budget.maxVertices
    ) {
      return { ok: false, code: "PREFLIGHT_VERTEX_BUDGET_EXCEEDED" };
    }
  }
  if ("nodes" in obj && Array.isArray(obj.nodes)) {
    if (obj.nodes.length > budget.maxAstNodes) {
      return { ok: false, code: "PREFLIGHT_NODE_BUDGET_EXCEEDED" };
    }
  }
  if ("textures" in obj) {
    if (!Array.isArray(obj.textures)) {
      return { ok: false, code: "PREFLIGHT_INVALID_TEXTURES" };
    }
    if (obj.textures.length > budget.maxTextures) {
      return { ok: false, code: "PREFLIGHT_TEXTURE_COUNT_EXCEEDED" };
    }
    let totalPixels = 0;
    let totalDecodedBytes = 0;
    for (const tex of obj.textures) {
      if (!tex || typeof tex !== "object" || Array.isArray(tex)) {
        return { ok: false, code: "PREFLIGHT_INVALID_TEXTURE_ENTRY" };
      }
      const t = tex as Record<string, unknown>;
      const w = t.width;
      const h = t.height;
      const channels = t.channels ?? 4;
      if (
        typeof w !== "number" ||
        typeof h !== "number" ||
        typeof channels !== "number" ||
        !Number.isSafeInteger(w) ||
        !Number.isSafeInteger(h) ||
        !Number.isSafeInteger(channels) ||
        w <= 0 ||
        h <= 0 ||
        channels < 1 ||
        channels > 4
      ) {
        return { ok: false, code: "PREFLIGHT_INVALID_TEXTURE_DIMENSIONS" };
      }
      const pixels = safeMultiply(w, h);
      if (pixels === null) {
        return { ok: false, code: "PREFLIGHT_TEXTURE_OVERFLOW" };
      }
      const decoded = safeMultiply(pixels, channels);
      if (decoded === null) {
        return { ok: false, code: "PREFLIGHT_TEXTURE_OVERFLOW" };
      }
      if (totalPixels > budget.maxTexturePixels - pixels) {
        return { ok: false, code: "PREFLIGHT_TEXTURE_PIXEL_BUDGET_EXCEEDED" };
      }
      if (totalDecodedBytes > budget.maxDecodedBytes - decoded) {
        return { ok: false, code: "PREFLIGHT_DECODED_BYTES_EXCEEDED" };
      }
      totalPixels += pixels;
      totalDecodedBytes += decoded;
    }
  }
  return { ok: true };
}

/**
 * Parse a single pure data expression via acorn and return a recursively frozen
 * null-prototype IR object. Rejects all executable constructs and unknown nodes.
 */
export function preflightDataIr<T = unknown>(
  source: string,
  budgetOverrides: Partial<ResourceBudget> = {},
): PreflightResult<T> {
  const startedAt = performance.now();
  const budget: ResourceBudget = {
    ...DEFAULT_PREFLIGHT_BUDGET,
    ...budgetOverrides,
  };
  if (typeof source !== "string") {
    return { ok: false, code: "PREFLIGHT_NON_STRING_INPUT" };
  }
  const inputBytes = Buffer.byteLength(source, "utf8");
  if (inputBytes > budget.maxInputBytes) {
    return { ok: false, code: "PREFLIGHT_INPUT_TOO_LARGE" };
  }
  if (inputBytes === 0 || !source.trim()) {
    return { ok: false, code: "PREFLIGHT_EMPTY_INPUT" };
  }

  let ast: AcornNode;
  try {
    // Wrap object expressions in parentheses only when caller passed a bare `{...}`?
    // Require valid JS expression syntax directly (e.g., `({...})` or `[...]`).
    ast = parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: false,
      allowImportExportEverywhere: false,
      allowHashBang: false,
    }) as unknown as AcornNode;
  } catch (err) {
    if (
      err instanceof RangeError ||
      (err instanceof Error && /stack space|call stack/i.test(err.message))
    ) {
      return { ok: false, code: "PREFLIGHT_DEPTH_EXCEEDED" };
    }
    return { ok: false, code: "PREFLIGHT_PARSE_ERROR" };
  }

  if (
    ast.type !== "Program" ||
    !Array.isArray(ast.body) ||
    ast.body.length !== 1 ||
    ast.body[0]?.type !== "ExpressionStatement" ||
    ast.body[0].directive !== undefined ||
    !ast.body[0].expression
  ) {
    return { ok: false, code: "PREFLIGHT_MUST_BE_SINGLE_EXPRESSION" };
  }

  let astNodes = 0;
  const checkStep = (): { ok: true } | { ok: false; code: string } => {
    astNodes += 1;
    if (astNodes > budget.maxAstNodes) {
      return { ok: false, code: "PREFLIGHT_NODE_BUDGET_EXCEEDED" };
    }
    if (performance.now() - startedAt > budget.timeoutMs) {
      return { ok: false, code: "PREFLIGHT_TIMEOUT" };
    }
    return { ok: true };
  };

  const evalNode = (
    node: AcornNode,
    depth: number,
  ): { ok: true; value: unknown } | { ok: false; code: string } => {
    if (depth > budget.maxDepth) {
      return { ok: false, code: "PREFLIGHT_DEPTH_EXCEEDED" };
    }
    const step = checkStep();
    if (!step.ok) {
      return { ok: false, code: (step as { ok: false; code: string }).code };
    }

    switch (node.type) {
      case "Literal": {
        if ("regex" in node && node.regex !== undefined) {
          return { ok: false, code: "PREFLIGHT_REGEX_FORBIDDEN" };
        }
        if ("bigint" in node && node.bigint !== undefined) {
          return { ok: false, code: "PREFLIGHT_BIGINT_FORBIDDEN" };
        }
        const v = node.value;
        if (v === null || typeof v === "boolean" || typeof v === "string") {
          return { ok: true, value: v };
        }
        if (typeof v === "number" && Number.isFinite(v)) {
          if (isUnsafeIntegerLiteralRaw(node.raw)) {
            return { ok: false, code: "PREFLIGHT_UNSAFE_INTEGER_LITERAL" };
          }
          if (Number.isInteger(v) && !Number.isSafeInteger(v)) {
            return { ok: false, code: "PREFLIGHT_UNSAFE_INTEGER_LITERAL" };
          }
          return { ok: true, value: v };
        }
        return { ok: false, code: "PREFLIGHT_INVALID_LITERAL" };
      }
      case "UnaryExpression": {
        if (
          node.prefix !== true ||
          (node.operator !== "-" && node.operator !== "+") ||
          !node.argument ||
          node.argument.type !== "Literal" ||
          typeof node.argument.value !== "number" ||
          ("bigint" in node.argument && node.argument.bigint !== undefined)
        ) {
          return { ok: false, code: "PREFLIGHT_UNARY_FORBIDDEN" };
        }
        if (isUnsafeIntegerLiteralRaw(node.argument.raw)) {
          return { ok: false, code: "PREFLIGHT_UNSAFE_INTEGER_LITERAL" };
        }
        const n =
          node.operator === "-" ? -node.argument.value : node.argument.value;
        if (!Number.isFinite(n)) {
          return { ok: false, code: "PREFLIGHT_NON_FINITE_NUMBER" };
        }
        if (Number.isInteger(n) && !Number.isSafeInteger(n)) {
          return { ok: false, code: "PREFLIGHT_UNSAFE_INTEGER_LITERAL" };
        }
        return { ok: true, value: Object.is(n, -0) ? 0 : n };
      }
      case "ArrayExpression": {
        const elems = node.elements ?? [];
        const out: unknown[] = [];
        for (const el of elems) {
          if (el === null) {
            return { ok: false, code: "PREFLIGHT_SPARSE_ARRAY_FORBIDDEN" };
          }
          if (el.type === "SpreadElement") {
            return { ok: false, code: "PREFLIGHT_SPREAD_FORBIDDEN" };
          }
          const sub = evalNode(el, depth + 1);
          if (!sub.ok) return sub;
          out.push(sub.value);
        }
        return { ok: true, value: out };
      }
      case "ObjectExpression": {
        const props = node.properties ?? [];
        const out = Object.create(null) as Record<string, unknown>;
        const seen = new Set<string>();
        for (const prop of props) {
          if (prop.type !== "Property") {
            return { ok: false, code: "PREFLIGHT_SPREAD_OR_UNKNOWN_PROPERTY" };
          }
          if (
            prop.kind !== "init" ||
            prop.method === true ||
            prop.shorthand === true
          ) {
            return {
              ok: false,
              code: "PREFLIGHT_ACCESSOR_OR_METHOD_FORBIDDEN",
            };
          }
          if (prop.computed === true || !prop.key || !prop.value) {
            return { ok: false, code: "PREFLIGHT_COMPUTED_KEY_FORBIDDEN" };
          }
          let key: string;
          if (
            prop.key.type === "Identifier" &&
            typeof prop.key.name === "string"
          ) {
            key = prop.key.name;
          } else if (
            prop.key.type === "Literal" &&
            typeof prop.key.value === "string"
          ) {
            key = prop.key.value;
          } else {
            return { ok: false, code: "PREFLIGHT_INVALID_PROPERTY_KEY" };
          }
          if (FORBIDDEN_KEYS.has(key)) {
            return { ok: false, code: "PREFLIGHT_FORBIDDEN_KEY" };
          }
          // Reject duplicates after canonical key coercion (numeric keys are already denied above,
          // preventing collisions like `1e3` vs `"1000"`).
          const normalizedKey = String(key);
          if (seen.has(normalizedKey)) {
            return { ok: false, code: "PREFLIGHT_DUPLICATE_KEY" };
          }
          seen.add(normalizedKey);
          const sub = evalNode(prop.value as AcornNode, depth + 1);
          if (!sub.ok) return sub;
          out[normalizedKey] = sub.value;
        }
        return { ok: true, value: out };
      }
      default:
        return { ok: false, code: `PREFLIGHT_NODE_FORBIDDEN:${node.type}` };
    }
  };

  let result: { ok: true; value: unknown } | { ok: false; code: string };
  try {
    result = evalNode(ast.body[0].expression, 0);
  } catch (err) {
    if (err instanceof RangeError) {
      return { ok: false, code: "PREFLIGHT_DEPTH_EXCEEDED" };
    }
    return { ok: false, code: "PREFLIGHT_EVAL_FAILED" };
  }
  if (!result.ok) {
    return { ok: false, code: (result as { ok: false; code: string }).code };
  }

  const resourceCheck = validateIrResourceCounts(result.value, budget);
  if (!resourceCheck.ok) {
    return {
      ok: false,
      code: (resourceCheck as { ok: false; code: string }).code,
    };
  }

  let outputBytes: number;
  try {
    outputBytes = Buffer.byteLength(JSON.stringify(result.value), "utf8");
  } catch (err) {
    if (err instanceof RangeError) {
      return { ok: false, code: "PREFLIGHT_DEPTH_EXCEEDED" };
    }
    return { ok: false, code: "PREFLIGHT_SERIALIZE_ERROR" };
  }
  if (outputBytes > budget.maxOutputBytes) {
    return { ok: false, code: "PREFLIGHT_OUTPUT_TOO_LARGE" };
  }

  let frozen: Readonly<T>;
  try {
    frozen = deepFreezeNullProto(result.value) as Readonly<T>;
  } catch (err) {
    if (err instanceof RangeError) {
      return { ok: false, code: "PREFLIGHT_DEPTH_EXCEEDED" };
    }
    return { ok: false, code: "PREFLIGHT_FREEZE_ERROR" };
  }

  return {
    ok: true,
    ir: frozen,
    stats: {
      inputBytes,
      astNodes,
      outputBytes,
      elapsedMs: Number((performance.now() - startedAt).toFixed(3)),
    },
    budget: Object.freeze(budget),
  };
}
