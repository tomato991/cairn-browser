// Minimal MCP stdio protocol helpers: newline-delimited JSON-RPC 2.0 frames,
// version negotiation and a small JSON Schema validator for tool arguments.

export const PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
export const LATEST_PROTOCOL_VERSION = "2025-06-18";
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export type JsonRpcId = string | number;
export type JsonRpcMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

export type FrameParseResult =
  | { ok: true; message: JsonRpcMessage }
  | { ok: false; response: object };

export class FrameReader {
  private buffer = "";
  readonly maxBytes: number;

  constructor(maxBytes = MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  /** Append a chunk and return complete, non-empty lines. */
  push(chunk: string): string[] {
    this.buffer += String(chunk ?? "");
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxBytes)
      throw new Error("MCP frame exceeds the maximum size");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return lines.map((line) => line.replace(/\r$/, "")).filter((line) => line);
  }

  end(): string | undefined {
    const line = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    return line || undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

/** Validate one line as a JSON-RPC 2.0 request or notification. */
export function parseFrame(line: string): FrameParseResult {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return {
      ok: false,
      response: rpcError(null, -32700, "Parse error: invalid JSON"),
    };
  }
  if (Array.isArray(value))
    return {
      ok: false,
      response: rpcError(
        null,
        -32600,
        "Invalid Request: batch is not supported",
      ),
    };
  if (!isObject(value))
    return {
      ok: false,
      response: rpcError(null, -32600, "Invalid Request: expected an object"),
    };
  if (value.jsonrpc !== "2.0")
    return {
      ok: false,
      response: rpcError(
        null,
        -32600,
        'Invalid Request: jsonrpc must be "2.0"',
      ),
    };
  const hasId = Object.hasOwn(value, "id");
  const id = value.id;
  if (hasId && typeof id !== "string" && typeof id !== "number")
    return {
      ok: false,
      response: rpcError(
        null,
        -32600,
        "Invalid Request: id must be string or number",
      ),
    };
  if (typeof value.method !== "string" || !value.method)
    return {
      ok: false,
      response: rpcError(
        hasId ? (id as JsonRpcId) : null,
        -32600,
        "Invalid Request: method must be a non-empty string",
      ),
    };
  if (
    value.params !== undefined &&
    !isObject(value.params) &&
    !Array.isArray(value.params)
  )
    return {
      ok: false,
      response: rpcError(
        hasId ? (id as JsonRpcId) : null,
        -32602,
        "Invalid params: params must be an object or array",
      ),
    };
  return { ok: true, message: value };
}

export function isNotification(message: JsonRpcMessage): boolean {
  return !Object.hasOwn(message, "id");
}

export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" &&
    (PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
}

function schemaTypeMatches(type: string, value: unknown): boolean {
  if (type === "object") return isObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "number")
    return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  return false;
}

/** Validate a JSON-schema subset; returns the first error path or null. */
export function validateSchema(
  schema: unknown,
  value: unknown,
  path = "arguments",
): string | null {
  if (!isObject(schema)) return null;
  if (Array.isArray(schema.enum)) {
    if (
      !schema.enum.some(
        (item) => JSON.stringify(item) === JSON.stringify(value),
      )
    )
      return `${path} must be one of ${schema.enum
        .map((item) => JSON.stringify(item))
        .join(", ")}`;
  }
  if (Array.isArray(schema.anyOf)) {
    const errors = schema.anyOf.map((item: unknown) =>
      validateSchema(item, value, path),
    );
    if (errors.every((error) => error !== null))
      return `${path} does not match any allowed shape (${errors[0]})`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type: string) => schemaTypeMatches(type, value)))
      return `${path} must be ${types.join(" or ")}`;
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength)
      return `${path} must be at least ${schema.minLength} characters`;
    if (typeof schema.maxLength === "number" && length > schema.maxLength)
      return `${path} must be at most ${schema.maxLength} characters`;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      return `${path} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum)
      return `${path} must be <= ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      return `${path} must contain at most ${schema.maxItems} items`;
    if (schema.items !== undefined)
      for (let index = 0; index < value.length; index++) {
        const error = validateSchema(
          schema.items,
          value[index],
          `${path}[${index}]`,
        );
        if (error) return error;
      }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required))
      for (const key of schema.required)
        if (!Object.hasOwn(value, key)) return `${path}.${key} is required`;
    if (schema.additionalProperties === false)
      for (const key of Object.keys(value))
        if (!Object.hasOwn(properties, key))
          return `${path}.${key} is not allowed`;
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key)) continue;
      const error = validateSchema(properties[key], child, `${path}.${key}`);
      if (error) return error;
    }
  }
  return null;
}
