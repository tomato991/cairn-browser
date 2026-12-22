// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { createConnection, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  lstat,
  readdir,
  unlink,
  open,
  readFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { egoError } from "./task-spaces.js";
import { explicitChromeBinary, resolveHeadless } from "./launcher.js";
import { HOST_VERSION } from "./host-version.js";
import { setRecoveryMapping } from "../page-ledger.js";

export { HOST_VERSION };

export function stateRoot(env = process.env): string {
  return resolve(
    env.EGO_LINUX_STATE_DIR ??
      join(
        env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
        "ego-lite",
        "linux",
      ),
  );
}

/**
 * One host per (browser binary, headed/headless, explicit proxy) combination.
 * The resolved display value is deliberately not part of the key: a display
 * switch reuses the same host directory instead of leaking one host per session.
 */
export function hostKey(
  env = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const shell = (env.CAIRN_SHELL ?? env.EGO_SHELL)?.trim().toLowerCase();
  const keyParts = [
    (platform === "darwin" ? explicitChromeBinary(env) : env.EGO_CHROME_BIN) ??
      "",
    resolveHeadless(env, platform) ? "h" : "g",
    (platform === "darwin"
      ? env.CAIRN_CHROME_PROXY?.trim() || env.EGO_CHROME_PROXY?.trim()
      : env.EGO_CHROME_PROXY) ?? "",
    ...(shell === "chrome" ? ["chrome"] : []),
  ];
  return createHash("sha256")
    .update(JSON.stringify(keyParts))
    .digest("hex")
    .slice(0, 12);
}

export function hostDirectory(
  env = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(stateRoot(env), hostKey(env, platform));
}

async function connect(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(
      () => socket.destroy(new Error("Linux host connection timed out")),
      1000,
    );
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  const stale = await lstat(path).catch(() => undefined);
  if (!stale) return;
  if (!stale.isSocket() || stale.uid !== process.getuid())
    throw new Error("Refusing to remove an unowned host socket");
  const current = await lstat(path).catch(() => undefined);
  if (stale && current?.ino === stale.ino) await unlink(path).catch(() => {});
}

export class LinuxClient {
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
      restart: () => void;
    }
  >();
  private buffer = "";
  onEvent: (event: any, spaceId: number) => void = () => {};
  instanceId = "";
  hostVersion = "";
  headless = false;
  generation = 0;
  recoveryKey = "";
  recoveredFrom: Record<string, string> = {};
  chromeVersion = "";
  ownedProcess: boolean | undefined = undefined;
  startedAt = 0;
  constructor(private socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          socket.destroy(new Error("Invalid Linux host response"));
          return;
        }
        if (message.event) {
          this.onEvent(message.event, message.spaceId);
          continue;
        }
        if (message.progress !== undefined) {
          const request = this.pending.get(message.progress);
          request?.restart();
          continue;
        }
        const request = this.pending.get(message.id);
        if (!request) continue;
        clearTimeout(request.timer);
        this.pending.delete(message.id);
        if (message.error) {
          const error: any = message.error.error_code
            ? egoError(message.error.error_code, message.error.message)
            : Object.assign(new Error(message.error.message), {
                code: message.error.code,
              });
          if (message.error.data !== undefined)
            error.details = message.error.data;
          request.reject(error);
        } else request.resolve(message.result);
        if (!this.pending.size) socket.unref();
      }
    });
    const fail = () => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(
          egoError("EGO_TASK_HOST_DISCONNECTED", "Linux host disconnected"),
        );
      }
      this.pending.clear();
    };
    socket.on("error", fail);
    socket.on("close", fail);
  }
  call(
    method: string,
    spaceId: number | null = null,
    args: unknown[] = [],
  ): Promise<any> {
    if (this.socket.destroyed)
      return Promise.reject(
        egoError(
          "EGO_TASK_HOST_DISCONNECTED",
          "Linux host disconnected; start a new CLI round",
        ),
      );
    this.socket.ref();
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      let timer: NodeJS.Timeout;
      const fail = () => {
        this.pending.delete(id);
        if (!this.pending.size) this.socket.unref();
        reject(
          egoError("EGO_OPERATION_FAILED", `Linux host ${method} timed out`),
        );
      };
      timer = setTimeout(fail, 30_000);
      const restart = () => {
        clearTimeout(timer);
        timer = setTimeout(fail, 30_000);
      };
      this.pending.set(id, { resolve, reject, timer, restart });
      this.socket.write(JSON.stringify({ id, method, spaceId, args }) + "\n");
    });
  }
  close() {
    this.socket.destroy();
  }
}

/** Connect, negotiate protocol versions, and remember the instance. */
async function handshake(path: string): Promise<LinuxClient> {
  const client = new LinuxClient(await connect(path));
  try {
    const hello = await client.call("hello");
    client.instanceId = hello?.instanceId ?? "";
    client.hostVersion = hello?.hostVersion ?? "";
    client.headless = hello?.headless === true;
    client.generation = Number(hello?.generation) || 0;
    client.recoveryKey = String(hello?.recoveryKey ?? "");
    client.chromeVersion = String(hello?.chromeVersion?.version ?? "");
    client.ownedProcess =
      typeof hello?.ownedProcess === "boolean" ? hello.ownedProcess : undefined;
    client.startedAt = Number(hello?.startedAt) || 0;
    client.recoveredFrom =
      hello?.recoveredFrom && typeof hello.recoveredFrom === "object"
        ? (hello.recoveredFrom as Record<string, string>)
        : {};
    setRecoveryMapping(client.recoveredFrom, {
      hostInstanceId: client.instanceId,
      generation: client.generation,
    });
  } catch (error) {
    client.close();
    throw error;
  }
  return client;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait until the socket is gone or refuses connections. */
async function waitForStop(path: string, timeout = 6000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      (await connect(path)).destroy();
    } catch {
      return;
    }
    await sleep(50);
  }
}

export function assertHeadedDisplay(
  env = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (
    platform !== "darwin" &&
    !env.DISPLAY &&
    !env.WAYLAND_DISPLAY &&
    !resolveHeadless(env, platform)
  )
    throw new Error(
      "Headed Linux Chrome requires DISPLAY or WAYLAND_DISPLAY; run from a desktop session or set EGO_LINUX_HEADLESS=1 for headless mode (without handoff)",
    );
}

export async function connectHost(
  start = true,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<LinuxClient> {
  const directory = hostDirectory(env, platform);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error(
      "Linux host directory must be owned by this user with mode 0700",
    );
  const socketPath = join(directory, "host.sock");
  if (Buffer.byteLength(socketPath) > 103)
    throw new Error(
      "EGO_LINUX_STATE_DIR is too long for a Unix socket; choose a shorter path",
    );
  let client: LinuxClient | undefined;
  try {
    client = await handshake(socketPath);
  } catch (error) {
    if (!start || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
    assertHeadedDisplay(env, platform);
    if (error.code === "ECONNREFUSED") await removeStaleSocket(socketPath);
  }
  if (client && client.hostVersion !== HOST_VERSION) {
    // An older host cannot be upgraded in place; stop it and start a new one.
    await client.call("stop").catch(() => {});
    client.close();
    await waitForStop(socketPath);
    client = undefined;
    if (!start)
      throw egoError(
        "EGO_TASK_HOST_DISCONNECTED",
        "Linux host was stopped for a protocol upgrade; run the command again",
      );
  }
  if (client) return client;
  const log = await open(join(directory, "startup.log"), "w", 0o600);
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./host.js", import.meta.url)), directory],
    { detached: true, stdio: ["ignore", "ignore", log.fd], env },
  );
  let spawnError: Error | undefined;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.unref();
  await log.close();
  const deadline = Date.now() + 20_000;
  const backoffMs = [5, 10, 15, 25];
  for (let attempt = 0; !client; attempt++) {
    if (spawnError) throw spawnError;
    try {
      client = await handshake(socketPath);
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      if (Date.now() >= deadline)
        throw new Error(
          `Linux host did not start: ${(await readFile(join(directory, "startup.log"), "utf8")).slice(-2000)}`,
        );
      const waitMs = backoffMs[Math.min(attempt, backoffMs.length - 1)];
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  if (client.hostVersion !== HOST_VERSION) {
    client.close();
    throw new Error(
      `Linux host protocol ${client.hostVersion || "unknown"} does not match ${HOST_VERSION}; run ego-browser stop`,
    );
  }
  return client;
}

/**
 * Stop every host under the state root, headed and headless alike. Socket files
 * that refuse connections are leftovers from a crashed host and are removed.
 */
export async function stopAllHosts(env = process.env): Promise<number> {
  const root = stateRoot(env);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let stopped = 0;
  for (const entry of entries) {
    const socketPath = join(root, entry, "host.sock");
    let socket: Socket;
    try {
      socket = await connect(socketPath);
    } catch (error) {
      if (
        ["ENOENT", "ECONNREFUSED"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        await removeStaleSocket(socketPath).catch(() => {});
      continue;
    }
    const client = new LinuxClient(socket);
    try {
      await client.call("stop");
      stopped++;
    } catch {
      // A host that died between connect and stop has nothing left to stop.
    } finally {
      client.close();
    }
  }
  return stopped;
}
