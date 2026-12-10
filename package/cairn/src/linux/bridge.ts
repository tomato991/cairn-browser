// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import type { Readable, Writable } from "node:stream";

export type CdpCall = (
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
  timeoutMs?: number,
) => Promise<any>;

export interface CdpTransport {
  call: CdpCall;
  onEvent: (event: any) => void;
  onClose?: (error?: Error) => void;
  close(error?: Error): void;
}

/** Browser-level CDP over pipes or streams owned by the launcher; no listening TCP port. */
export class LinuxBridge implements CdpTransport {
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private buffer = "";
  private closed = false;
  onEvent: (event: any) => void = () => {};
  onClose?: (error?: Error) => void;

  constructor(
    private input: Writable,
    output: Readable,
    private timeoutMs = 15_000,
    private delimiter: "\0" | "\n" = "\0",
  ) {
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf(this.delimiter)) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line) continue;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          this.close(new Error("Invalid CDP response"));
          return;
        }
        if (message.id) {
          const request = this.pending.get(message.id);
          if (!request) continue;
          this.pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.error)
            request.reject(
              Object.assign(new Error(message.error.message ?? "CDP error"), {
                code: message.error.code,
                ...(message.error.data !== undefined
                  ? { data: message.error.data }
                  : {}),
              }),
            );
          else request.resolve(message.result ?? {});
        } else this.onEvent(message);
      }
      if (this.buffer.length > 32 * 1024 * 1024)
        this.close(new Error("CDP response too large"));
    });
    output.on("end", () => this.close());
    output.on("error", (error) => this.close(error));
    if (!Object.is(input, output))
      input.on("error", (error) => this.close(error));
  }

  call: CdpCall = (
    method,
    params = {},
    sessionId,
    timeoutMs = this.timeoutMs,
  ) => {
    if (this.closed) return Promise.reject(new Error("Chrome pipe is closed"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.input.write(
          JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          }) + this.delimiter,
          (error) => {
            if (error) this.close(error);
          },
        );
      } catch (error) {
        this.close(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  close(error = new Error("Chrome pipe closed")) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.onClose?.(error);
    } catch {}
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      const failure: any = error;
      if (failure && !failure.error_code)
        failure.error_code = "EGO_BROWSER_RESTARTED";
      request.reject(failure);
    }
    this.pending.clear();
    this.input.destroy();
  }
}
