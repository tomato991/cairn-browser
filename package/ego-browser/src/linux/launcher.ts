import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdir, mkdtemp, readlink, rm, unlink } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { LinuxBridge } from "./bridge.js";

export function findChrome(env = process.env): string | undefined {
  const names = env.EGO_CHROME_BIN
    ? [env.EGO_CHROME_BIN]
    : [
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "/snap/bin/chromium",
      ];
  for (const name of names) {
    for (const file of isAbsolute(name)
      ? [name]
      : (env.PATH ?? "")
          .split(":")
          .filter(Boolean)
          .map((dir) => join(dir, name))) {
      try {
        accessSync(file, constants.X_OK);
        return file;
      } catch {}
    }
  }
}

export interface ChromeInstance {
  process: ChildProcess;
  bridge: LinuxBridge;
  headless: boolean;
  close(): Promise<void>;
}

const defaultBypass = ["localhost", "127.0.0.1", "::1", "<-loopback>"];

/**
 * Proxy flags for Chrome, derived from the environment. `EGO_CHROME_PROXY` is
 * the explicit switch (`off`, `system`, a proxy URL, or `pac+<url>`); when it is
 * unset the standard proxy variables are honored, in that order. No value means
 * no flags at all: the platform default (GNOME settings) stays in charge.
 */
export function resolveProxyArgs(env = process.env): string[] {
  const explicit = env.EGO_CHROME_PROXY?.trim();
  if (explicit === "off") return ["--no-proxy-server"];
  if (explicit === "system") return [];
  const value =
    explicit ||
    env.https_proxy?.trim() ||
    env.HTTPS_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.all_proxy?.trim() ||
    env.ALL_PROXY?.trim();
  if (!value) return [];
  if (value.startsWith("pac+"))
    return [`--proxy-pac-url=${value.slice("pac+".length)}`];
  const server = value.startsWith("socks5h://")
    ? `socks5://${value.slice("socks5h://".length)}`
    : value;
  const extra = (env.EGO_CHROME_PROXY_BYPASS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const bypass = [...new Set([...defaultBypass, ...extra])];
  return [
    `--proxy-server=${server}`,
    `--proxy-bypass-list=${bypass.join(";")}`,
  ];
}

/** Headless when forced, or when no display is available and not forced off. */
export function resolveHeadless(env = process.env): boolean {
  return (
    env.EGO_LINUX_HEADLESS === "1" ||
    (env.EGO_LINUX_HEADLESS !== "0" && !env.DISPLAY && !env.WAYLAND_DISPLAY)
  );
}

export function chromeArguments(
  profile: string,
  headless: boolean,
  env = process.env,
): string[] {
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-domain-reliability",
    ...(headless
      ? ["--headless=new", "--disable-gpu"]
      : ["--ozone-platform-hint=auto"]),
    ...resolveProxyArgs(env),
    "about:blank",
  ];
}

/**
 * Remove a SingletonLock left behind by a dead Chrome. The lock is a symlink to
 * `<hostname>-<pid>`; a live pid means another Chrome still owns the profile.
 */
export async function clearStaleSingleton(profile: string): Promise<boolean> {
  const lock = join(profile, "SingletonLock");
  let target: string;
  try {
    target = await readlink(lock);
  } catch {
    return false;
  }
  const pid = Number(target.slice(target.lastIndexOf("-") + 1));
  if (Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
  }
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"])
    await unlink(join(profile, name)).catch(() => {});
  return true;
}

export async function launchChrome(
  directory: string,
  env = process.env,
): Promise<ChromeInstance> {
  const executable = findChrome(env);
  if (!executable)
    throw new Error(
      "Chrome/Chromium not found; set EGO_CHROME_BIN to an executable path",
    );
  const headless = resolveHeadless(env);
  const ephemeral = env.EGO_CHROME_EPHEMERAL === "1";
  let profile: string;
  if (ephemeral) {
    profile = await mkdtemp(join(directory, "profile-"));
  } else {
    profile = join(directory, headless ? "profile-headless" : "profile-headed");
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await clearStaleSingleton(profile);
  }
  const child = spawn(executable, chromeArguments(profile, headless, env), {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const bridge = new LinuxBridge(
    child.stdio[3] as Writable,
    child.stdio[4] as Readable,
  );
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      bridge.close();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
          child.kill("SIGTERM");
        });
      }
      if (ephemeral)
        await rm(profile, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
    })());
  child.once("error", (error) => bridge.close(error));
  child.once("exit", () => bridge.close(new Error(`Chrome exited. ${stderr}`)));
  try {
    await bridge.call("Browser.getVersion");
  } catch (error) {
    await close();
    throw new Error(
      `Could not start sandboxed Chrome: ${error.message}. ${stderr}`,
    );
  }
  return { process: child, bridge, headless, close };
}
