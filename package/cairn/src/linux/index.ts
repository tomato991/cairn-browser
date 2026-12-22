// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { findChrome } from "./launcher.js";
import { assetsDirectory, homeUrl } from "./assets.js";
import {
  connectHost,
  HOST_VERSION,
  hostDirectory,
  stopAllHosts,
  type LinuxClient,
} from "./client.js";
import {
  readUpdateSnapshotSync,
  scheduleBackgroundUpdateRefresh,
} from "../update-check.js";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { invalid } from "./task-spaces.js";
import {
  CursorCoalescer,
  inferActionKind,
  type AgentOverlayHintParams,
} from "./agent-overlay.js";
import {
  environmentTheme,
  isResolvedTheme,
  preferredThemeMode,
  resolveTheme,
  writeThemePreference,
  type ResolvedTheme,
  type ThemeApplyResult,
  type ThemeMode,
} from "./theme.js";

let installed: Record<string, any> | undefined;
let connection: Promise<LinuxClient> | undefined;
let chromeVersion: Promise<string> | undefined;

function readChromeVersion(): Promise<string> {
  return (chromeVersion ??= (async () => {
    const executable = findChrome();
    if (!executable) return "unknown";
    return new Promise((resolve) => {
      execFile(
        executable,
        ["--version"],
        { timeout: 5000, windowsHide: true },
        (error, stdout) => {
          if (error) return resolve("unknown");
          const version = stdout.trim().split(/\s+/).pop();
          resolve(version || "unknown");
        },
      );
    });
  })());
}

/** Live values the home page renders in its Runtime panel. */
export type HomeTelemetry = {
  theme?: ResolvedTheme;
  chrome?: string;
  sessions?: number;
  uptime?: string;
  shell?: "app";
};

function homeQuery(telemetry: HomeTelemetry): string {
  const params = new URLSearchParams();
  if (telemetry.theme) params.set("theme", telemetry.theme);
  const chrome = telemetry.chrome?.trim();
  if (chrome) params.set("chrome", chrome);
  if (telemetry.sessions !== undefined)
    params.set("sessions", String(telemetry.sessions));
  const uptime = telemetry.uptime?.trim();
  if (uptime) params.set("uptime", uptime);
  if (telemetry.shell) params.set("shell", telemetry.shell);
  return `?${params.toString()}`;
}

export type OpenMode = "auto" | "app" | "browser";

/** Resolve window presentation mode: CAIRN_OPEN_MODE > EGO_OPEN_MODE > "auto". */
export function resolveOpenMode(
  env: NodeJS.ProcessEnv = process.env,
): OpenMode {
  const raw = (
    env.CAIRN_OPEN_MODE?.trim() ||
    env.EGO_OPEN_MODE?.trim() ||
    "auto"
  ).toLowerCase();
  if (raw === "app" || raw === "browser") return raw;
  return "auto";
}

/**
 * Normalize a menu/CLI URL; bare hosts get an https scheme. An empty URL opens
 * the bundled Cairn home page unless CAIRN_HOME=0 asks for about:blank. When
 * telemetry is supplied, its fields travel as query parameters so the page can
 * show the live host state instead of placeholders.
 */
export function openTargetUrl(
  url?: string,
  env: NodeJS.ProcessEnv = process.env,
  telemetry?: HomeTelemetry,
): string {
  const value = url?.trim();
  if (!value) {
    const home = homeUrl(env);
    if (!home) return "about:blank";
    return telemetry ? `${home}${homeQuery(telemetry)}` : home;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("/")) return value;
  return `https://${value}`;
}

function formatUptime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

/**
 * Chrome names its top-level window `Cairn`, so the icon is applied by a
 * detached helper after the tab exists. It is best effort: a missing Python,
 * Xlib or Pillow, or a closed display only exits the helper.
 */
function setWindowIcon(
  headless: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (process.platform !== "linux" || !env.DISPLAY || headless) return;
  if (env.CAIRN_WINDOW_ICON === "0") return;
  const assets = assetsDirectory();
  if (!assets) return;
  // X11's 16-bit request length cap is 65,535 32-bit words (262,140 bytes);
  // 256x256 RGBA is 65,538 words and overflows python-xlib without BIG-REQUESTS,
  // while 128x128 is 16,386 words and fits every X11 server reliably.
  const iconPath = join(assets, "cairn-128.png");
  try {
    const child = spawn(
      "python3",
      [
        join(assets, "set-window-icon.py"),
        "--png",
        iconPath,
        "--class",
        "Cairn,cairn-chrome",
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on("error", () => {});
    child.unref();
  } catch {
    // The icon is cosmetic; never fail `cairn open` over it.
  }
}

function isHomeOrBlankTab(url: unknown, home: string | undefined): boolean {
  if (typeof url !== "string" || !url || url === "about:blank") return true;
  return Boolean(
    home &&
    (url === home || url.startsWith(`${home}?`) || url.startsWith(`${home}#`)),
  );
}

function isUnknownMethodError(error: unknown): boolean {
  const err = error as { error_code?: string; message?: string } | undefined;
  if (err?.error_code === "EGO_UNKNOWN_METHOD") return true;
  return (
    err?.error_code === "EGO_INVALID_ARGUMENT" &&
    /Unsupported Linux host operation/i.test(String(err?.message ?? ""))
  );
}

/**
 * Open a URL in a Chrome window that outlives this CLI round. The task space is
 * reused by name so repeated menu clicks share one browser context.
 */
export async function openLinuxWindow(
  url?: string,
  connect: () => Promise<LinuxClient> = connectHost,
  env: NodeJS.ProcessEnv = process.env,
  options: { newWindow?: boolean; engine?: "native" | "chrome" } = {},
): Promise<{ url: string; headless: boolean }> {
  const effectiveEnv = options.engine
    ? { ...env, CAIRN_SHELL: options.engine }
    : env;
  const client = await (connect === connectHost
    ? connectHost(true, effectiveEnv)
    : connect());
  try {
    // `CAIRN_THEME=light cairn open` is the screenshot/CI entry point: make an
    // already-running host match the requested shell before opening the tab.
    const requested = environmentTheme(effectiveEnv);
    let resolved: ResolvedTheme = resolveTheme(
      requested ?? preferredThemeMode(effectiveEnv),
      effectiveEnv,
    );
    try {
      const opened = await client.call("openWindow", null, [
        {
          url: url?.trim() || undefined,
          newWindow: Boolean(options.newWindow),
          mode: resolveOpenMode(effectiveEnv),
          homeDisabled:
            effectiveEnv.CAIRN_HOME === "0" || effectiveEnv.EGO_HOME === "0",
          iconDisabled: effectiveEnv.CAIRN_WINDOW_ICON === "0",
          display: effectiveEnv.DISPLAY,
          startupId: effectiveEnv.DESKTOP_STARTUP_ID,
          ...(requested
            ? { themeRequested: requested, theme: resolved }
            : { theme: resolved }),
        },
      ]);
      if (opened && typeof opened.url === "string") {
        return {
          url: opened.url,
          headless: Boolean(opened.headless ?? client.headless),
        };
      }
    } catch (error: any) {
      if (!isUnknownMethodError(error)) throw error;
    }

    if (requested) {
      const applied = await client.call("setTheme", null, [requested]);
      if (isResolvedTheme(applied?.resolved)) resolved = applied.resolved;
    }
    const { taskSpaces = [] } = await client.call("listTaskSpaces");
    let space = taskSpaces.find(
      (item: any) =>
        item.name === "Cairn" &&
        item.ownership === "agent" &&
        item.isolation === "shared",
    );
    const legacy = !space
      ? taskSpaces.find(
          (item: any) =>
            item.name === "Cairn" &&
            item.ownership === "agent" &&
            item.isolation !== "shared",
        )
      : undefined;
    let created = false;
    let legacyClosed = false;
    if (!space) {
      // Use Chrome's default persistent BrowserContext ("shared") rather than
      // an ephemeral OTR context: Chrome 152 crashes with SIGSEGV when opening
      // the AppMenu inside a CDP-created OTR context under --no-startup-window.
      try {
        space = await client.call("createTaskSpace", null, [
          "Cairn",
          { isolation: "shared", deferInitialTab: true },
        ]);
        created = true;
        if (legacy) {
          const home = homeUrl(env);
          const { tabs } = await client
            .call("listTabs", legacy.id)
            .catch(() => ({ tabs: undefined }));
          if (
            Array.isArray(tabs) &&
            tabs.every((item: any) => isHomeOrBlankTab(item?.url, home))
          ) {
            await client.call("closeTaskSpace", legacy.id).catch(() => {});
            legacyClosed = true;
          }
        }
      } catch (error: any) {
        if (error?.error_code !== "EGO_POLICY_DENIED") throw error;
        if (legacy) {
          space = legacy;
        } else {
          space = await client.call("createTaskSpace", null, ["Cairn"]);
          created = true;
        }
      }
    }
    const mode = resolveOpenMode(env);
    const useAppShell = !client.headless && mode === "app";
    let target: string;
    if (url?.trim()) target = openTargetUrl(url);
    else if (homeUrl(env)) {
      const version = client.chromeVersion || (await readChromeVersion());
      target = openTargetUrl(undefined, env, {
        theme: resolved,
        chrome: version && version !== "unknown" ? version : "Chrome/CDP",
        sessions:
          taskSpaces.length + (created ? 1 : 0) - (legacyClosed ? 1 : 0),
        uptime: client.startedAt
          ? formatUptime(Date.now() - client.startedAt)
          : undefined,
        shell: useAppShell ? "app" : undefined,
      });
    } else target = "about:blank";
    let tab: { targetId?: string } | undefined;
    if (useAppShell) {
      try {
        tab = await client.call("openAppWindow", space.id, [target]);
      } catch (error: any) {
        if (error?.error_code !== "EGO_INVALID_ARGUMENT") throw error;
        tab = await client.call("createTab", space.id, [target]);
      }
    } else {
      tab = await client.call("createTab", space.id, [target]);
    }
    setWindowIcon(Boolean(client.headless), env);
    if (created) {
      // A fresh space comes with a placeholder tab; close it so the menu opens
      // one window instead of a blank one next to the requested page.
      const { tabs = [] } = await client
        .call("listTabs", space.id)
        .catch(() => ({}));
      for (const item of tabs)
        if (item.targetId !== tab?.targetId && item.url === "about:blank")
          await client
            .call("cdp", space.id, [
              {
                method: "Target.closeTarget",
                params: { targetId: item.targetId },
              },
            ])
            .catch(() => {});
    }
    return { url: target, headless: client.headless };
  } finally {
    client.close();
  }
}

export type ThemeModeResult = {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  restarted: boolean;
  deferred?: boolean;
  hostRunning: boolean;
};

/**
 * Persist a theme mode and, when a host is up, ask it to restart into that
 * shell. With no host the preference is simply ready for the next launch.
 */
export async function setThemeMode(
  mode: ThemeMode,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ThemeModeResult> {
  await writeThemePreference(mode, env);
  let client: LinuxClient | undefined;
  try {
    client = await connectHost(false);
  } catch {
    client = undefined;
  }
  if (!client)
    return {
      mode,
      resolved: resolveTheme(mode, env),
      restarted: false,
      hostRunning: false,
    };
  try {
    const result: ThemeApplyResult = await client.call("setTheme", null, [
      mode,
    ]);
    return {
      mode,
      resolved: result?.resolved ?? resolveTheme(mode, env),
      restarted: Boolean(result?.restarted),
      ...(result?.deferred ? { deferred: true } : {}),
      hostRunning: true,
    };
  } finally {
    client.close();
  }
}

export async function installEgoLinux(): Promise<void> {
  if (
    globalThis.ego ||
    installed ||
    (process.platform !== "linux" && process.platform !== "darwin") ||
    process.env.EGO_LINUX === "0"
  )
    return;
  if (
    process.env.EGO_LINUX !== "1" &&
    (process.env.CI || process.env.NODE_TEST_CONTEXT || !findChrome())
  )
    return;
  if (process.env.EGO_LINUX_PORT)
    throw new Error(
      "EGO_LINUX_PORT is no longer supported: the Linux host owns Chrome through a private pipe",
    );
  let selected: number | null = null;
  let overlaySeq = 0;
  let overlayEpochCache = new Map<number, number>();
  const hintCoalescer = new CursorCoalescer((hint: AgentOverlayHintParams) => {
    void getClient()
      .then(async (client) => {
        const res: any = await client.call("agentOverlayHint", hint.spaceId, [
          hint,
        ]);
        const nextEpoch = res?.state?.epoch;
        if (typeof nextEpoch === "number" && Number.isSafeInteger(nextEpoch)) {
          overlayEpochCache.set(hint.spaceId, nextEpoch);
          if (res?.reason === "stale_epoch" && nextEpoch !== hint.leaseEpoch) {
            await client.call("agentOverlayHint", hint.spaceId, [
              { ...hint, leaseEpoch: nextEpoch },
            ]);
          }
        }
      })
      .catch(() => {});
  });
  const ego: Record<string, any> = {
    onCDPMessage: null,
    onSendCDPMessageError: null,
    useTaskSpace(id: number) {
      if (arguments.length !== 1 || !Number.isSafeInteger(id) || id < 0)
        invalid("Task space id must be a non-negative integer");
      selected = id;
      return id;
    },
    animationHighlightMouseToPosition(x: number, y: number) {
      if (selected === null || !Number.isFinite(x) || !Number.isFinite(y)) {
        return Promise.resolve();
      }
      if (x < 0 || y < 0) return Promise.resolve();
      const spaceId = selected;
      hintCoalescer.push({
        spaceId,
        leaseEpoch: overlayEpochCache.get(spaceId) ?? 1,
        seq: ++overlaySeq,
        stateHint: "acting",
        action: {
          kind: "click",
          phase: "dispatch",
          point: { space: "root_viewport_css", x, y },
        },
        tsMonotonicMs: Math.round(performance.now()),
      });
      return Promise.resolve();
    },
    setAgentTaskState(state: string) {
      if (selected === null || typeof state !== "string") {
        return Promise.resolve();
      }
      const spaceId = selected;
      const kind = inferActionKind(state);
      hintCoalescer.push({
        spaceId,
        leaseEpoch: overlayEpochCache.get(spaceId) ?? 1,
        seq: ++overlaySeq,
        stateHint: kind === "planning" ? "planning" : "acting",
        action: {
          kind,
          phase: "dispatch",
          targetType: "page",
        },
        tsMonotonicMs: Math.round(performance.now()),
      });
      return Promise.resolve();
    },
    sendCDPMessage(payload: string) {
      if (typeof payload !== "string") invalid("CDP message must be a string");
      const space = selected;
      let message: any;
      try {
        message = JSON.parse(payload);
      } catch {
        invalid("Invalid CDP JSON");
      }
      void getClient()
        .then((client) => client.call("cdp", space, [message]))
        .then((result) => {
          ego.onCDPMessage?.(
            JSON.stringify({
              id: message.id,
              result,
              ...(message.sessionId ? { sessionId: message.sessionId } : {}),
            }),
          );
        })
        .catch((error) => {
          // Command rejection has an id; only task/transport failures fan out.
          if (
            error.error_code &&
            error.error_code !== "EGO_CDP_SEND_FAILED" &&
            space === selected
          )
            ego.onSendCDPMessageError?.(error.message, error.error_code);
          else
            ego.onCDPMessage?.(
              JSON.stringify({
                id: message.id,
                error: {
                  message: `${message.method}: ${error.message}`,
                  code: error.code,
                  error_code: error.error_code,
                },
                ...(message.sessionId ? { sessionId: message.sessionId } : {}),
              }),
            );
        });
    },
    getBrowserVersion() {
      return readChromeVersion().then((version) => {
        const snapshot = readUpdateSnapshotSync({
          chromiumVersion: version !== "unknown" ? version : null,
        });
        scheduleBackgroundUpdateRefresh();
        return {
          currentVersion: `linux-${version}`,
          productVersion: snapshot.versions.productVersion,
          chromiumVersion: snapshot.versions.chromiumVersion,
          protocolVersion: HOST_VERSION,
          latestVersion: snapshot.latestVersion,
          updateAvailable: snapshot.updateAvailable,
          stale: snapshot.stale,
          upgradePolicy: snapshot.upgradePolicy,
          humanConfirmationRequired: true,
          autoDownloadAllowed: false,
          autoInstallAllowed: false,
          autoRestartAllowed: false,
        };
      });
    },
  };
  const getClient = () =>
    (connection ??= connectHost()
      .then((client) => {
        ego.linuxInstanceId = client.instanceId;
        ego.linuxGeneration = client.generation;
        ego.linuxRecoveryKey = client.recoveryKey;
        ego.linuxHostInstanceId = client.instanceId;
        ego.linuxRecoveredFrom = client.recoveredFrom;
        client.onEvent = (event, spaceId) => {
          if (event?.method === "Ego.hostRestarted") {
            ego.linuxGeneration = event.params?.generation;
            ego.linuxRecoveredFrom = event.params?.recoveredFrom;
            ego.linuxHostInstanceId = event.params?.hostInstanceId;
            ego.onCDPMessage?.(JSON.stringify(event));
            return;
          }
          if (spaceId !== selected) return;
          ego.onCDPMessage?.(JSON.stringify(event));
        };
        return client;
      })
      .catch((error) => {
        connection = undefined;
        throw error;
      }));
  const counts = {
    listProfiles: [0, 0],
    listTaskSpaces: [0, 0],
    createTaskSpace: [1, 3],
    claimTaskSpace: [1, 2],
    createTab: [1, 1],
    listTabs: [0, 0],
    closeTaskSpace: [0, 1],
    completeTaskSpace: [0, 1],
    checkTaskSpaceCompletion: [0, 0],
    handOffTaskSpace: [0, 1],
    waitForHandoff: [0, 1],
    takeOverTaskSpace: [0, 0],
    getOverlayCapabilities: [0, 0],
    getOverlayState: [0, 1],
    agentOverlayHint: [1, 1],
    issueControlNonce: [0, 2],
    controlTask: [1, 2],
    spaceAuthSave: [0, 0],
    snapshot: [0, 1],
    dialogs: [0, 0],
    downloadInfo: [0, 0],
    downloadStats: [0, 0],
    networkBodyAudit: [1, 1],
    mcpAudit: [1, 1],
    cookieBundleImport: [0, 1],
    cookieBundleExport: [0, 1],
    cookieBundleDelete: [0, 1],
    storageStateExport: [0, 1],
    storageStateImport: [1, 2],
    sessionStateHydrate: [1, 1],
    sessionStateCleanup: [1, 1],
    sessionStateReadCookies: [0, 1],
    quota: [1, 1],
    acquireAccountLock: [0, 1],
    renewAccountLock: [0, 1],
    releaseAccountLock: [0, 1],
    workspaceLockAcquire: [1, 2],
    workspaceLockRenew: [1, 2],
    workspaceLockRelease: [1, 1],
    workspaceLockList: [0, 0],
    cancel: [1, 1],
    actionGate: [1, 2],
    markTaint: [0, 1],
    profileCreate: [0, 2],
    profileDelete: [0, 1],
    profileRestart: [0, 1],
  };
  for (const [method, [min, max]] of Object.entries(counts)) {
    ego[method] = async (...args: unknown[]) => {
      if (args.length < min || args.length > max)
        invalid(`Invalid argument count for ${method}`);
      const space = selected;
      try {
        return await (await getClient()).call(method, space, args);
      } catch (error) {
        if (
          method === "snapshot" ||
          error.error_code === "EGO_INVALID_ARGUMENT"
        )
          throw error;
        return {
          error: error.message,
          error_code: error.error_code ?? "EGO_OPERATION_FAILED",
          ...(error.details ? { details: error.details } : {}),
        };
      }
    };
  }
  process.env.EGO_BROWSER_STATE_DIR ??= join(hostDirectory(), "page-state");
  // Keep both prefixes in step for the harness default so later alias passes
  // do not mistake this internal value for deprecated user configuration.
  process.env.CAIRN_BROWSER_STATE_DIR ??= process.env.EGO_BROWSER_STATE_DIR;
  (globalThis as Record<string, unknown>).ego = ego;
  installed = ego;
}
export function isLinuxEgoInstalled() {
  // linuxInstanceId is only populated after the lazy bridge makes its first RPC.
  return !!installed && globalThis.ego === installed;
}
export async function reconnectLinuxHost(): Promise<void> {
  await closeLinuxClient();
  await connectHost(true);
}

export async function closeLinuxClient() {
  (await connection?.catch(() => undefined))?.close();
  connection = undefined;
}
export async function stopLinuxHost() {
  await stopAllHosts();
}

/** Report whether a shared Linux host is already listening. */
export async function linuxHostStatus(): Promise<{
  running: boolean;
  instanceId?: string;
  hostVersion?: string;
  chromeVersion?: string;
  ownedProcess?: boolean;
}> {
  let client: LinuxClient | undefined;
  try {
    client = await connectHost(false);
    return {
      running: true,
      instanceId: client.instanceId,
      ...(client.hostVersion ? { hostVersion: client.hostVersion } : {}),
      ...(client.chromeVersion ? { chromeVersion: client.chromeVersion } : {}),
      ...(client.ownedProcess !== undefined
        ? { ownedProcess: client.ownedProcess }
        : {}),
    };
  } catch {
    return { running: false };
  } finally {
    client?.close();
  }
}

export {
  TrustedChromeBridge,
  probeDevToolsActivePort,
  resolveTrustedChromeProfileDir,
  type DevToolsActivePortInfo,
  type ProbeDevToolsOptions,
  type ProcIdentity,
  type TrustedChromeBridgeOptions,
  type TrustedChromeMode,
  type TrustedChromiumKind,
  type WebSocketConstructor,
  type WebSocketLike,
} from "./trusted-bridge.js";
export {
  discoverTrustedSystemBrowser,
  launchTrustedChrome,
  prepareTrustedChromeProfile,
  trustedChromeArguments,
  trustedChromeSpawnEnv,
  type LaunchTrustedChromeOptions,
  type LaunchTrustedChromeResult,
  type TrustedBrowserInfo,
  type TrustedBrowserKind,
} from "./launcher.js";
