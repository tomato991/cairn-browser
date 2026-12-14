import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { egoError } from "./linux/task-spaces.js";

type ReadableLike = {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type ArchiveCliInput = {
  stdin?: ReadableLike;
  stdinText?: string;
};

function readAllStream(
  stream: ReadableLike,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let totalBytes = 0;
    const chunks: string[] = [];
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > maxBytes) {
        rejectPromise(
          egoError(
            "ARCHIVE_PAYLOAD_TOO_LARGE",
            `stdin snapshot exceeds ${maxBytes} bytes`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => resolvePromise(chunks.join("")));
    stream.on("error", rejectPromise);
  });
}

export async function readMarkdownSource(
  fromFile: string | undefined,
  options: ArchiveCliInput,
  maxBytes: number,
): Promise<string> {
  if (
    fromFile === "-" ||
    (fromFile === undefined && options.stdinText !== undefined)
  ) {
    const text =
      options.stdinText !== undefined
        ? options.stdinText
        : options.stdin
          ? await readAllStream(options.stdin, maxBytes)
          : await readAllStream(process.stdin, maxBytes);
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw egoError(
        "ARCHIVE_PAYLOAD_TOO_LARGE",
        `stdin snapshot exceeds ${maxBytes} bytes`,
      );
    }
    return text;
  }
  if (fromFile === undefined) {
    if (options.stdin) {
      return readAllStream(options.stdin, maxBytes);
    }
    throw egoError(
      "ARCHIVE_INVALID_ARGUMENT",
      "archive add requires --from-file <path|->",
    );
  }

  const resolved = resolve(fromFile);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw egoError(
      "ARCHIVE_INVALID_ARGUMENT",
      "archive --from-file path is not a regular file",
    );
  }
  if (info.size > maxBytes) {
    throw egoError(
      "ARCHIVE_PAYLOAD_TOO_LARGE",
      `snapshot file exceeds ${maxBytes} bytes`,
    );
  }
  return readFile(resolved, "utf8");
}
