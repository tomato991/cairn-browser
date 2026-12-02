import { createServer, type Socket } from "node:net";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import {
  isAbsolute,
  join as joinPath,
  relative,
  resolve,
  sep,
} from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { launchChrome, type ChromeInstance } from "./launcher.js";
import { LinuxTaskSpaces, egoError, invalid } from "./task-spaces.js";
import { LinuxSnapshot } from "./snapshot-ax.js";
import { HOST_VERSION } from "./host-version.js";
import type { DiffBaseline } from "./snapshot-diff.js";
import {
  PolicyError,
  assertUploadAllowed,
  cdpBlocked,
  createUploadContext,
  dialogDecision,
  dialogKind,
  downloadDecision,
  evalDenied,
  resolveSecurityPolicy,
  sanitizeDownloadName,
  type SecurityPolicy,
  type UploadContext,
} from "../security/policy.js";
import { AuditLog, redactPath } from "../security/audit.js";
import { runtimeStateDir } from "../env.js";

type Session = {
  spaceId: number;
  targetId: string;
  parent?: string;
  internal?: boolean;
};
type Client = {
  socket: Socket;
  sessions: Map<string, Session>;
  discovery: Set<number>;
};
const sessionDomains = new Set([
  "Accessibility",
  "Animation",
  "Audits",
  "CSS",
  "Debugger",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "Emulation",
  "Fetch",
  "Input",
  "Inspector",
  "Log",
  "Media",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "Profiler",
  "Runtime",
  "WebAudio",
  "WebAuthn",
]);

const policyControlFlags = [
  "DOWNLOAD",
  "UPLOAD",
  "DIALOG",
  "PERM",
  "EVAL",
  "AUDIT",
];
function policyControls(env: NodeJS.ProcessEnv): Array<[string, boolean]> {
  return policyControlFlags.map((name) => [
    name,
    env[`EGO_BROWSER_POLICY_${name}`] === "0",
  ]);
}

function pathUnder(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

export class LinuxHost {
  readonly spaces: LinuxTaskSpaces;
  private clients = new Set<Client>();
  private targets = new Map<string, any>();
  private epochs = new Map<number, number>();
  private active = new Map<number, string>();
  private axSessions = new Map<string, string>();
  private axAttaching = new Map<string, Promise<string>>();
  private axTargets = new Map<string, string>();
  private diffBaselines = new Map<string, DiffBaseline>();
  private diffSeq = new Map<string, number>();
  private spaEpoch = new Map<string, number>();
  private pageEnabled = new Set<string>();
  private overridden = new Set<string>();
  readonly policy: SecurityPolicy = resolveSecurityPolicy();
  private readonly upload: UploadContext;
  private audit?: AuditLog;
  private downloadRoot = "";
  private downloads = new Map<
    string,
    { spaceId: number; name: string; rawName?: string; blocked?: string }
  >();
  private downloadInfo = new Map<number, any>();
  private dialogHistory: any[] = [];
  private dialogTimers = new Map<string, NodeJS.Timeout>();
  private permissionsUnenforced = false;
  private downloadTotal = 0;
  private downloadDenied = 0;
  private identity: Promise<{ ua: string; version: string } | null> | undefined;
  private prewarm = process.env.EGO_AX_PREWARM !== "0";
  private tail: Promise<unknown> = Promise.resolve();
  readonly instanceId = randomUUID();
  constructor(
    readonly chrome: ChromeInstance,
    stateDir = "",
  ) {
    this.spaces = new LinuxTaskSpaces(chrome.bridge.call);
    chrome.bridge.onEvent = (event) => this.onEvent(event);
    this.upload = createUploadContext({
      env: process.env,
      stateDir: stateDir || undefined,
      agentWorkspace: process.env.EGO_BROWSER_AGENT_WORKSPACE,
    });
    if (stateDir) {
      this.downloadRoot = joinPath(stateDir, "downloads");
      if (this.policy.audit.enabled)
        this.audit = new AuditLog({
          dir: joinPath(stateDir, "audit"),
          tier: this.policy.tier,
          hashChain: this.policy.audit.hashChain,
          onError: (error) =>
            process.stderr.write(
              `[ego-browser] audit write failed: ${error.message}\n`,
            ),
        });
      void this.audit
        ?.write({
          action: "policy.init",
          decision: "allow",
          result: {
            ok: true,
            mode: this.policy.tier,
            disabled:
              this.policy.tier === "strict"
                ? []
                : policyControls(process.env)
                    .filter(([, disabled]) => disabled)
                    .map(([name]) => name),
            ignored:
              this.policy.tier === "strict"
                ? policyControls(process.env)
                    .filter(([, disabled]) => disabled)
                    .map(([name]) => name)
                : [],
          },
        })
        .catch(() => {});
    }
  }
  private auditWrite(entry: any) {
    return this.audit?.write(entry).catch(() => {}) ?? Promise.resolve();
  }
  /**
   * Attach the host's own AX session to a page and keep it for the page's
   * lifetime. It is not a client session: its events are never forwarded and
   * snapshots reuse it, so the first snapshot does not pay attach costs.
   */
  /** Browser UA and version, or null when the bridge cannot answer. */
  private browserIdentity() {
    return (this.identity ??= this.chrome.bridge
      .call("Browser.getVersion")
      .then((value: any) => {
        const product = String(value?.product ?? "");
        return {
          ua: String(value?.userAgent ?? ""),
          version: product.includes("/") ? product.split("/")[1] : "",
        };
      })
      .catch(() => null));
  }
  /**
   * Per-page emulation overrides: a headless UA without "HeadlessChrome",
   * plus opt-in timezone and locale. Runs on the host's own AX session; the
   * override belongs to the page, so client sessions inherit it.
   */
  private async applyOverrides(sessionId: string, targetId: string) {
    if (this.overridden.has(targetId)) return;
    const env = process.env;
    const identity = await this.browserIdentity();
    if (
      identity?.ua.includes("HeadlessChrome/") &&
      env.EGO_BROWSER_UA_OVERRIDE !== "0"
    ) {
      const version = identity.version;
      const major = version.split(".")[0] || "0";
      const language =
        env.EGO_BROWSER_LANG?.trim() ||
        env.EGO_BROWSER_LOCALE?.trim() ||
        "en-US";
      const brands = [
        { brand: "Chromium", version: major },
        { brand: "Google Chrome", version: major },
        { brand: "Not;A=Brand", version: "99" },
      ];
      await this.chrome.bridge
        .call(
          "Emulation.setUserAgentOverride",
          {
            userAgent: identity.ua.replace(/HeadlessChrome\//g, "Chrome/"),
            acceptLanguage: language,
            platform: "Linux x86_64",
            userAgentMetadata: {
              brands,
              fullVersionList: brands.map((item) =>
                item.version === "99"
                  ? { brand: item.brand, version: "99.0.0.0" }
                  : { brand: item.brand, version },
              ),
              fullVersion: version,
              platform: "Linux",
              platformVersion: "",
              architecture: "x86",
              model: "",
              mobile: false,
              bitness: "64",
              wow64: false,
            },
          },
          sessionId,
        )
        .catch(() => {});
    }
    const timezone = env.EGO_BROWSER_TIMEZONE?.trim();
    if (timezone)
      await this.chrome.bridge
        .call(
          "Emulation.setTimezoneOverride",
          { timezoneId: timezone },
          sessionId,
        )
        .catch(() => {});
    const locale = env.EGO_BROWSER_LOCALE?.trim();
    if (locale)
      await this.chrome.bridge
        .call("Emulation.setLocaleOverride", { locale }, sessionId)
        .catch(() => {});
    this.overridden.add(targetId);
  }
  private attachAx(targetId: string): Promise<string> {
    const known = this.axSessions.get(targetId);
    if (known) return Promise.resolve(known);
    let pending = this.axAttaching.get(targetId);
    if (pending) return pending;
    pending = (async () => {
      try {
        const { sessionId } = await this.chrome.bridge.call(
          "Target.attachToTarget",
          { targetId, flatten: true },
        );
        this.axSessions.set(targetId, sessionId);
        this.axTargets.set(sessionId, targetId);
        await this.applyOverrides(sessionId, targetId);
        await this.chrome.bridge
          .call("Accessibility.enable", {}, sessionId)
          .catch(() => {});
        return sessionId;
      } finally {
        this.axAttaching.delete(targetId);
      }
    })();
    this.axAttaching.set(targetId, pending);
    return pending;
  }
  add(socket: Socket): Client {
    const client: Client = {
      socket,
      sessions: new Map(),
      discovery: new Set(),
    };
    this.clients.add(client);
    socket.on("close", () => {
      this.clients.delete(client);
      for (const sessionId of client.sessions.keys())
        void this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
    });
    return client;
  }
  private send(client: Client, message: unknown) {
    if (!client.socket.destroyed)
      client.socket.write(JSON.stringify(message) + "\n");
  }
  private onEvent(event: any) {
    void this.handleBrowserEvents(event);
    const info = event.params?.targetInfo;
    if (info?.targetId) this.targets.set(info.targetId, info);
    for (const client of this.clients) {
      if (event.sessionId) {
        const session = client.sessions.get(event.sessionId);
        if (!session || session.internal) continue;
        try {
          this.spaces.require(session.spaceId);
        } catch {
          continue;
        }
        if (event.method === "Target.attachedToTarget") {
          client.sessions.set(event.params.sessionId, {
            spaceId: session.spaceId,
            targetId: info.targetId,
            parent: event.sessionId,
          });
        }
        this.send(client, { event, spaceId: session.spaceId });
        if (event.method === "Target.detachedFromTarget")
          this.forgetSession(client, event.params.sessionId);
      } else if (event.method === "Target.detachedFromTarget") {
        const session = client.sessions.get(event.params.sessionId);
        if (!session) continue;
        try {
          this.spaces.require(session.spaceId);
          if (!session.internal)
            this.send(client, { event, spaceId: session.spaceId });
        } catch {}
        this.forgetSession(client, event.params.sessionId);
      } else if (
        [
          "Target.targetCreated",
          "Target.targetInfoChanged",
          "Target.targetDestroyed",
        ].includes(event.method)
      ) {
        const target = info ?? this.targets.get(event.params.targetId);
        if (!target) continue;
        for (const id of client.discovery) {
          try {
            if (
              this.spaces.require(id).browserContextId ===
              target.browserContextId
            )
              this.send(client, { event, spaceId: id });
          } catch {}
        }
      }
    }
    if (event.method === "Target.targetCreated") {
      if (
        info?.type === "page" &&
        this.spaces.findByContext(info.browserContextId) &&
        this.prewarm
      )
        void this.attachAx(info.targetId).catch(() => {});
    } else if (event.method === "Target.detachedFromTarget") {
      for (const [targetId, sessionId] of this.axSessions)
        if (sessionId === event.params.sessionId) {
          this.axSessions.delete(targetId);
          this.axTargets.delete(sessionId);
          this.pageEnabled.delete(sessionId);
        }
    }
    if (event.method === "Page.navigatedWithinDocument" && event.sessionId) {
      const targetId = this.axTargets.get(event.sessionId);
      if (targetId)
        this.spaEpoch.set(targetId, (this.spaEpoch.get(targetId) ?? 0) + 1);
    }
    if (event.method === "Target.targetDestroyed") {
      this.targets.delete(event.params.targetId);
      this.axSessions.delete(event.params.targetId);
      this.overridden.delete(event.params.targetId);
      this.spaEpoch.delete(event.params.targetId);
      for (const key of [...this.diffBaselines.keys()])
        if (key.startsWith(`${event.params.targetId}\u0000`))
          this.diffBaselines.delete(key);
      for (const [id, targetId] of this.active)
        if (targetId === event.params.targetId) this.active.delete(id);
      for (const client of this.clients)
        for (const [id, session] of client.sessions)
          if (session.targetId === event.params.targetId)
            this.forgetSession(client, id);
    }
  }
  private async handleBrowserEvents(event: any) {
    if (event.method === "Browser.downloadWillBegin") {
      const params = event.params ?? {};
      const decision = downloadDecision(this.policy, {
        name: params.suggestedFilename ?? "download",
        totalBytes: 0,
      });
      this.downloadTotal += 1;
      if (decision.blocked) this.downloadDenied += 1;
      this.downloads.set(params.guid, {
        spaceId: 0,
        name: sanitizeDownloadName(params.suggestedFilename),
        rawName: String(params.suggestedFilename ?? "download"),
        ...(decision.blocked ? { blocked: decision.blocked } : {}),
      });
      if (decision.blocked) {
        await this.chrome.bridge
          .call("Browser.cancelDownload", { guid: params.guid })
          .catch(() => {});
        await this.auditWrite({
          action: "download",
          decision: "deny",
          reason: decision.blocked,
          result: { ok: false },
        });
      }
      return;
    }
    if (event.method === "Browser.downloadProgress") {
      const params = event.params ?? {};
      if (params.state === "inProgress") {
        const total = Number(params.totalBytes ?? 0);
        const received = Number(params.receivedBytes ?? 0);
        if (
          Math.max(total, received) > this.policy.download.maxBytes &&
          !this.downloads.get(params.guid)?.blocked
        ) {
          this.downloads.set(params.guid, {
            spaceId: 0,
            name: "download",
            blocked: "download_too_large",
          });
          await this.chrome.bridge
            .call("Browser.cancelDownload", { guid: params.guid })
            .catch(() => {});
          await this.auditWrite({
            action: "download",
            decision: "deny",
            reason: "download_too_large",
            result: { ok: false, bytes: received },
          });
        }
        return;
      }
      if (params.state !== "completed" || !this.downloadRoot) return;
      let spaceDir: string | undefined;
      let source: string | undefined;
      for (const entry of await readdir(this.downloadRoot).catch(() => [])) {
        if (entry === "tasks") continue;
        const candidate = joinPath(this.downloadRoot, entry, params.guid);
        if (
          await stat(candidate)
            .then((s) => s.isFile())
            .catch(() => false)
        ) {
          spaceDir = entry;
          source = candidate;
          break;
        }
      }
      if (!source || !spaceDir) return;
      const known = this.downloads.get(params.guid);
      if (known?.blocked) {
        await unlink(source).catch(() => {});
        await this.auditWrite({
          taskSpace: Number(spaceDir),
          action: "download",
          decision: "deny",
          reason: known.blocked,
        });
        return;
      }
      const rawName = known?.rawName ?? known?.name ?? "download";
      const decision = downloadDecision(this.policy, { name: rawName });
      const name = sanitizeDownloadName(rawName);
      const tasks = joinPath(this.downloadRoot, "tasks", spaceDir);
      await mkdir(tasks, { recursive: true, mode: 0o700 }).catch(() => {});
      const target = joinPath(
        tasks,
        `${Date.now()}-${params.guid.slice(0, 8)}-${name}`,
      );
      if (decision.blocked) {
        await unlink(source).catch(() => {});
        await this.auditWrite({
          taskSpace: Number(spaceDir),
          action: "download",
          decision: "deny",
          reason: decision.blocked,
        });
        return;
      }
      await rename(source, target).catch(() => {});
      await chmod(target, 0o600).catch(() => {});
      const info = await stat(target).catch(() => undefined);
      this.downloadInfo.set(Number(spaceDir), {
        path: redactPath(target),
        rawPath: target,
        size: info?.size ?? 0,
        suggestedFilename: name,
        blocked: false,
      });
      await this.auditWrite({
        taskSpace: Number(spaceDir),
        action: "download",
        decision: "allow",
        result: { ok: true, bytes: info?.size ?? 0 },
      });
      return;
    }
    if (
      event.method === "Page.javascriptDialogOpening" ||
      event.method === "Page.javascriptDialogClosed"
    ) {
      await this.handleDialogEvent(event);
    }
  }

  private async handleDialogEvent(event: any) {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.method === "Page.javascriptDialogClosed") {
      const timer = this.dialogTimers.get(sessionId);
      if (timer) clearTimeout(timer);
      this.dialogTimers.delete(sessionId);
      return;
    }
    const params = event.params ?? {};
    const kind = dialogKind(params.type);
    let spaceId = 0;
    for (const client of this.clients)
      for (const [id, session] of client.sessions)
        if (id === sessionId) spaceId = session.spaceId;
    const messageHash = createHash("sha256")
      .update(String(params.message ?? ""))
      .digest("hex");
    const decision = dialogDecision(this.policy, kind);
    this.dialogHistory.push({
      kind,
      messageHash,
      decision: decision.hold ? "hold" : "auto",
      by: decision.hold ? "policy-hold" : "policy",
    });
    if (this.dialogHistory.length > 40) this.dialogHistory.shift();
    await this.auditWrite({
      taskSpace: spaceId || undefined,
      action: `dialog.${kind}`,
      decision: decision.hold ? "hold" : "allow",
      result: { ok: true },
    });
    const handle = () =>
      this.chrome.bridge
        .call(
          "Page.handleJavaScriptDialog",
          { accept: decision.accept, promptText: decision.promptText },
          sessionId,
        )
        .catch(() => {});
    if (!decision.hold) {
      await handle();
      return;
    }
    if (this.policy.dialog.ttlMs > 0) {
      const timer = setTimeout(() => {
        this.dialogTimers.delete(sessionId);
        void handle();
        void this.auditWrite({
          taskSpace: spaceId || undefined,
          action: `dialog.${kind}`,
          decision: "deny",
          reason: "dialog_ttl",
        });
      }, this.policy.dialog.ttlMs);
      timer.unref?.();
      this.dialogTimers.set(sessionId, timer);
    }
  }

  private forgetSession(client: Client, id: string) {
    for (const [child, value] of client.sessions)
      if (value.parent === id) this.forgetSession(client, child);
    client.sessions.delete(id);
  }
  private async targetsFor(spaceId: number) {
    const space = this.spaces.require(spaceId);
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    for (const target of targetInfos) this.targets.set(target.targetId, target);
    return targetInfos.filter(
      (target: any) => target.browserContextId === space.browserContextId,
    );
  }
  private async target(spaceId: number, targetId: string) {
    const target = (await this.targetsFor(spaceId)).find(
      (target: any) => target.targetId === targetId,
    );
    if (!target)
      throw egoError(
        "EGO_WEB_CONTENTS_UNAVAILABLE",
        "Target does not belong to the selected task space",
      );
    return target;
  }
  private async captureFocusedTarget(spaceId: number) {
    const space = this.spaces.require(spaceId, false);
    if (this.chrome.headless) return;
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    for (const target of targetInfos.filter(
      (t: any) =>
        t.type === "page" && t.browserContextId === space.browserContextId,
    )) {
      const { sessionId } = await this.chrome.bridge.call(
        "Target.attachToTarget",
        { targetId: target.targetId, flatten: true },
      );
      try {
        const { result } = await this.chrome.bridge.call(
          "Runtime.evaluate",
          {
            expression: "document.hasFocus()",
            returnByValue: true,
            timeout: 500,
          },
          sessionId,
          750,
        );
        if (result?.value === true) {
          this.active.set(spaceId, target.targetId);
          return;
        }
      } catch {
        // A modal dialog can prevent a focus probe; keep the last known tab.
      } finally {
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
      }
    }
  }
  private async revoke(spaceId: number) {
    this.epochs.set(spaceId, (this.epochs.get(spaceId) ?? 0) + 1);
    const space = this.spaces.require(spaceId, false);
    for (const [targetId, sessionId] of this.axSessions) {
      if (
        this.targets.get(targetId)?.browserContextId !== space.browserContextId
      )
        continue;
      this.axSessions.delete(targetId);
      await this.chrome.bridge
        .call("Target.detachFromTarget", { sessionId })
        .catch(() => {});
    }
    for (const client of this.clients) {
      for (const [sessionId, session] of client.sessions) {
        if (session.spaceId !== spaceId) continue;
        // Detaching releases paused auto-attached children before user control.
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
        this.forgetSession(client, sessionId);
      }
      client.discovery.delete(spaceId);
    }
  }
  private async applySpacePolicy(space: any) {
    const policy = this.policy;
    if (policy.permissions.enforce) {
      let unenforced = false;
      for (const name of policy.permissions.denied) {
        try {
          await this.chrome.bridge.call("Browser.setPermission", {
            permission: { name },
            setting: "denied",
            browserContextId: space.browserContextId,
          });
        } catch (error: any) {
          if (error?.code === -32601) unenforced = true;
        }
      }
      this.permissionsUnenforced = unenforced;
    }
    if (this.downloadRoot && policy.tier !== "open") {
      const downloadPath = joinPath(this.downloadRoot, String(space.id));
      await mkdir(downloadPath, { recursive: true, mode: 0o700 }).catch(
        () => {},
      );
      try {
        await this.chrome.bridge.call("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          browserContextId: space.browserContextId,
          downloadPath,
          eventsEnabled: true,
        });
      } catch (error) {
        await this.auditWrite({
          taskSpace: space.id,
          action: "download.behavior",
          decision: "deny",
          reason: "download_behavior_unavailable",
          result: { ok: false },
        });
      }
    }
  }

  private permissionOrigins = new Set<string>();

  private async applyPermissionsForOrigin(spaceId: number, url: unknown) {
    if (!this.policy.permissions.enforce || typeof url !== "string") return;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return;
    }
    if (!origin || origin === "null") return;
    const key = `${spaceId}|${origin}`;
    if (this.permissionOrigins.has(key)) return;
    const space = this.spaces.require(spaceId, false);
    let unenforced = false;
    const errors: string[] = [];
    let applied = 0;
    for (const name of this.policy.permissions.denied) {
      try {
        await this.chrome.bridge.call("Browser.setPermission", {
          permission: { name },
          setting: "denied",
          origin,
          browserContextId: space.browserContextId,
        });
        applied += 1;
      } catch (error: any) {
        if (error?.code === -32601) unenforced = true;
        else
          errors.push(
            `${name}:${String(error?.message ?? error).slice(0, 60)}`,
          );
      }
    }
    this.permissionsUnenforced = unenforced;
    if (!unenforced) this.permissionOrigins.add(key);
    await this.auditWrite({
      taskSpace: spaceId,
      action: "permissions",
      origin,
      decision: unenforced ? "hold" : "allow",
      reason: unenforced ? "permissions_unenforced" : undefined,
      result: {
        ok: errors.length === 0,
        applied,
        errors: errors.length ? errors : undefined,
        context: space.browserContextId,
      },
    });
  }

  private async enforceCdpPolicy(spaceId: number, method: string, params: any) {
    const policy = this.policy;
    if (policy.tier === "open") return;
    if (method === "Page.navigate")
      await this.applyPermissionsForOrigin(spaceId, params?.url);
    if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
      const source =
        method === "Runtime.evaluate"
          ? params?.expression
          : (params?.functionDeclaration ?? params?.expression);
      const verdict = evalDenied(policy, source);
      await this.auditWrite({
        taskSpace: spaceId,
        action: "eval",
        decision: verdict.denied ? "deny" : "allow",
        reason: verdict.denied ? "eval_requires_opt_in" : undefined,
        sha256: verdict.sha256,
        result: { ok: !verdict.denied, bytes: verdict.length },
      });
      if (verdict.denied) throw new PolicyError("eval_requires_opt_in");
      return;
    }
    if (method === "DOM.setFileInputFiles") {
      const result = await assertUploadAllowed(
        Array.isArray(params?.files) ? params.files : [],
        this.upload,
      ).catch(async (error) => {
        await this.auditWrite({
          taskSpace: spaceId,
          action: "upload",
          decision: "deny",
          reason: error?.reason ?? "upload_denied",
        });
        throw error;
      });
      await this.auditWrite({
        taskSpace: spaceId,
        action: "upload",
        decision: "allow",
        result: { ok: true, bytes: result.totalBytes },
        sha256: result.files
          .map((file: any) => file.sha256)
          .filter(Boolean)
          .join(","),
      });
      return;
    }
    // The harness itself arms downloads and file-chooser interception through
    // these two methods. Allow only the shapes it uses: a download directory
    // rooted at the host's own download root, and boolean chooser toggles.
    // Uploads still pass through DOM.setFileInputFiles above.
    if (method === "Page.setDownloadBehavior") {
      const behavior = params?.behavior;
      const downloadRoots = [
        this.downloadRoot,
        joinPath(runtimeStateDir(), "downloads"),
      ].filter(Boolean);
      const safe =
        behavior === "default" ||
        (behavior === "allowAndName" &&
          typeof params?.downloadPath === "string" &&
          downloadRoots.some((root) =>
            pathUnder(resolve(root), resolve(params.downloadPath)),
          ));
      if (safe) return;
    }
    if (
      method === "Page.setInterceptFileChooserDialog" &&
      typeof params?.enabled === "boolean"
    )
      return;
    // Target./Browser.* are routed by the host itself, but explicit policy
    // denials still apply before that routing.
    const hosted =
      method.startsWith("Target.") || method.startsWith("Browser.");
    const blocked = hosted
      ? policy.cdp.blacklist.some(
          (entry) =>
            entry === method ||
            (entry.endsWith(".*") && method.startsWith(entry.slice(0, -1))),
        )
      : cdpBlocked(policy, method);
    if (blocked) {
      await this.auditWrite({
        taskSpace: spaceId,
        action: `cdp.${method}`,
        decision: "deny",
        reason: "cdp_blocked",
      });
      throw new PolicyError("cdp_blocked");
    }
  }

  async cdp(client: Client, spaceId: number, message: any) {
    const space = this.spaces.require(spaceId);
    const epoch = this.epochs.get(spaceId) ?? 0;
    const check = () => {
      this.spaces.require(spaceId);
      if ((this.epochs.get(spaceId) ?? 0) !== epoch)
        throw egoError(
          "EGO_TASK_SPACE_INACTIVE",
          "Task control changed during the command",
        );
      if (client.socket.destroyed)
        throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
    };
    const { method, sessionId } = message;
    const params = { ...(message.params ?? {}) };
    if (typeof method !== "string") invalid("CDP method required");
    await this.enforceCdpPolicy(spaceId, method, params);
    let session: Session | undefined;
    if (sessionId) {
      session = client.sessions.get(sessionId);
      if (!session || session.spaceId !== spaceId)
        throw egoError(
          "EGO_CDP_SEND_FAILED",
          "Session does not belong to the selected task space",
        );
    }
    if (method.startsWith("Target.") || method.startsWith("Browser.")) {
      if (method === "Browser.getVersion")
        return this.chrome.bridge.call(method);
      if (method === "Target.getTargets")
        return { targetInfos: await this.targetsFor(spaceId) };
      if (method === "Target.setDiscoverTargets") {
        if (params.discover) client.discovery.add(spaceId);
        else client.discovery.delete(spaceId);
        return {};
      }
      if (method === "Target.setAutoAttach" && session) {
        if (params.flatten !== true)
          invalid("Only flat sessions are supported");
        // Do not suspend pages in another CLI's background task. The runtime
        // supports waitingForDebugger=false and still initializes child sessions.
        return this.chrome.bridge.call(
          method,
          { ...params, waitForDebuggerOnStart: false },
          sessionId,
        );
      }
      if (method === "Target.detachFromTarget") {
        const owned = client.sessions.get(params.sessionId as string);
        if (!owned || owned.spaceId !== spaceId)
          throw egoError("EGO_CDP_SEND_FAILED", "Unknown task session");
        const result = await this.chrome.bridge.call(method, {
          sessionId: params.sessionId,
        });
        this.forgetSession(client, params.sessionId as string);
        return result;
      }
      if (method === "Browser.cancelDownload")
        return this.chrome.bridge.call(method, {
          guid: params.guid,
          browserContextId: space.browserContextId,
        });
      if (method === "Target.createTarget") {
        const result = await this.chrome.bridge.call(method, {
          url: params.url ?? "about:blank",
          browserContextId: space.browserContextId,
        });
        check();
        this.active.set(spaceId, result.targetId);
        return result;
      }
      if (
        [
          "Target.getTargetInfo",
          "Target.attachToTarget",
          "Target.activateTarget",
          "Target.closeTarget",
        ].includes(method)
      ) {
        const targetId = (params.targetId ?? session?.targetId) as string;
        await this.target(spaceId, targetId);
        check();
        const result = await this.chrome.bridge.call(method, {
          targetId,
          ...(method === "Target.attachToTarget" ? { flatten: true } : {}),
        });
        if (method === "Target.attachToTarget") {
          try {
            check();
          } catch (error) {
            await this.chrome.bridge
              .call("Target.detachFromTarget", { sessionId: result.sessionId })
              .catch(() => {});
            throw error;
          }
          client.sessions.set(result.sessionId, { spaceId, targetId });
        }
        if (method === "Target.activateTarget")
          this.active.set(spaceId, targetId);
        return result;
      }
      throw egoError(
        "EGO_CDP_SEND_FAILED",
        `Unsupported task-scoped CDP method: ${method}`,
      );
    }
    if (!session || !sessionDomains.has(method.split(".")[0]))
      throw egoError(
        "EGO_CDP_SEND_FAILED",
        `Unsupported task-scoped CDP method: ${method}`,
      );
    return this.chrome.bridge.call(method, params, sessionId);
  }
  enqueue(client: Client, request: any) {
    const job = this.tail.then(() => this.dispatch(client, request));
    // CDP responses may depend on a second command (dialogs, Fetch pauses).
    // Keep state transitions ordered, but never hold their queue for a response.
    if (!["cdp", "snapshot"].includes(request.method))
      this.tail = job.catch(() => {});
    return job;
  }
  private async dispatch(client: Client, request: any): Promise<any> {
    if (client.socket.destroyed)
      throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
    const { method, spaceId, args = [] } = request;
    switch (method) {
      case "hello":
        return {
          instanceId: this.instanceId,
          hostVersion: HOST_VERSION,
          headless: this.chrome.headless,
        };
      case "dialogs":
        return { dialogs: this.dialogHistory.slice(-20) };
      case "downloadStats":
        return {
          total: this.downloadTotal,
          denied: this.downloadDenied,
        };
      case "mcpAudit": {
        const payload = args[0] ?? {};
        const tool = String(payload.tool ?? "");
        const kind = String(payload.kind ?? "call");
        if (!/^[a-z_]+$/.test(tool) || tool.length > 64)
          invalid("mcpAudit requires a valid tool name");
        if (!/^[\w.-]+$/.test(kind) || kind.length > 64)
          invalid("mcpAudit requires a valid kind");
        const params =
          payload.params && typeof payload.params === "object"
            ? payload.params
            : {};
        if (Buffer.byteLength(JSON.stringify(params), "utf8") > 16 * 1024)
          invalid("mcpAudit params are too large");
        const clientInfo =
          payload.clientInfo && typeof payload.clientInfo === "object"
            ? payload.clientInfo
            : undefined;
        await this.auditWrite({
          taskSpace: Number.isInteger(payload.taskSpace)
            ? payload.taskSpace
            : spaceId,
          action: `mcp:${tool}.${kind}`,
          ...(typeof payload.origin === "string"
            ? { origin: payload.origin }
            : {}),
          decision: payload.ok === false ? "deny" : "allow",
          result: {
            ok: payload.ok !== false,
            tool,
            kind,
            ...(clientInfo ? { clientInfo } : {}),
            params,
          },
        });
        return { ok: true };
      }
      case "networkBodyAudit": {
        const payload = args[0] ?? {};
        const requestId = String(payload.requestId ?? "");
        if (!requestId || requestId.length > 200)
          invalid("networkBodyAudit requires a requestId");
        const size = Number(payload.size);
        const sha256 = String(payload.sha256 ?? "");
        if (!Number.isFinite(size) || size < 0 || size > 1024 * 1024)
          invalid("networkBodyAudit size is invalid");
        if (!/^[0-9a-f]{64}$/.test(sha256))
          invalid("networkBodyAudit sha256 is invalid");
        await this.auditWrite({
          taskSpace: spaceId,
          action: "network.body",
          op: "network.body",
          ...(typeof payload.origin === "string"
            ? { origin: payload.origin }
            : {}),
          sha256,
          decision: "allow",
          result: { ok: true, size, requestId },
        });
        return { ok: true };
      }
      case "downloadInfo":
        return this.downloadInfo.get(spaceId) ?? null;
      case "listProfiles":
        return this.spaces.listProfiles();
      case "listTaskSpaces":
        return this.spaces.listTaskSpaces();
      case "createTaskSpace": {
        const space = await this.spaces.createTaskSpace(args[0], args[1]);
        try {
          await this.applySpacePolicy(space);
          await this.chrome.bridge.call("Target.createTarget", {
            url: "about:blank",
            browserContextId: space.browserContextId,
          });
        } catch (error) {
          await this.spaces.closeTaskSpace(space.id);
          throw error;
        }
        return space;
      }
      case "claimTaskSpace": {
        await this.captureFocusedTarget(args[0]);
        return this.spaces.claimTaskSpace(args[0], args[1]);
      }
      case "takeOverTaskSpace": {
        await this.captureFocusedTarget(spaceId);
        return this.spaces.takeOverTaskSpace(spaceId);
      }
      case "checkTaskSpaceCompletion": {
        this.spaces.require(spaceId);
        if (this.chrome.headless)
          throw egoError(
            "EGO_OPERATION_FAILED",
            "User handoff requires a headed Linux host",
          );
        return {};
      }
      case "listTabs": {
        const tabs = (await this.targetsFor(spaceId)).filter(
          (target: any) => target.type === "page",
        );
        return {
          tabs: tabs.map((t: any, index: number) => ({
            ...t,
            index,
            active:
              t.targetId === (this.active.get(spaceId) ?? tabs[0]?.targetId),
          })),
        };
      }
      case "createTab": {
        const space = this.spaces.require(spaceId);
        if (typeof args[0] !== "string") invalid("Tab URL must be a string");
        const result = await this.chrome.bridge.call("Target.createTarget", {
          url: args[0],
          browserContextId: space.browserContextId,
        });
        this.active.set(spaceId, result.targetId);
        return result;
      }
      case "cdp": {
        const epoch = this.epochs.get(spaceId) ?? 0;
        const result = await this.cdp(client, spaceId, args[0]);
        this.spaces.require(spaceId);
        if ((this.epochs.get(spaceId) ?? 0) !== epoch)
          throw egoError(
            "EGO_TASK_SPACE_INACTIVE",
            "Task control changed during the command",
          );
        return result;
      }
      case "snapshot": {
        const epoch = this.epochs.get(spaceId) ?? 0;
        const check = () => {
          this.spaces.require(spaceId);
          if ((this.epochs.get(spaceId) ?? 0) !== epoch)
            throw egoError(
              "EGO_TASK_SPACE_INACTIVE",
              "Task control changed during snapshot",
            );
          if (client.socket.destroyed)
            throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
        };
        const tabs = (await this.targetsFor(spaceId)).filter(
          (target: any) => target.type === "page",
        );
        const targetId = this.active.get(spaceId) ?? tabs[0]?.targetId;
        if (!targetId)
          throw egoError(
            "EGO_WEB_CONTENTS_UNAVAILABLE",
            "No page in task space",
          );
        await this.target(spaceId, targetId);
        check();
        const options = args[0] ?? {};
        const wantsDiff =
          options.diff === true && process.env.EGO_SNAPSHOT_DIFF !== "0";
        const snapshotWith = (sessionId: string, diffInput?: any) =>
          new LinuxSnapshot((method, params) => {
            check();
            return this.chrome.bridge.call(method, params, sessionId);
          }).snapshot(options, diffInput);
        let sessionId = await this.attachAx(targetId);
        let diffInput: any;
        let diffKey: string | undefined;
        let startSeq = 0;
        if (wantsDiff) {
          if (!this.pageEnabled.has(sessionId)) {
            await this.chrome.bridge
              .call("Page.enable", {}, sessionId)
              .catch(() => {});
            this.pageEnabled.add(sessionId);
          }
          const optionsKey = diffOptionsKey(options);
          diffKey = `${targetId}\u0000${optionsKey}`;
          startSeq = this.diffSeq.get(diffKey) ?? 0;
          const baseline = this.diffBaselines.get(diffKey);
          let documentKey = "";
          try {
            const { frameTree } = await this.chrome.bridge.call(
              "Page.getFrameTree",
              {},
              sessionId,
            );
            const frame = frameTree?.frame;
            if (frame) documentKey = `${frame.id}:${frame.loaderId ?? ""}`;
          } catch {}
          const hasOtherOptionsBaseline = [...this.diffBaselines.keys()].some(
            (key) => key.startsWith(`${targetId}\u0000`) && key !== diffKey,
          );
          diffInput = {
            baseline,
            hasOtherOptionsBaseline,
            optionsKey,
            documentKey,
            spaEpoch: this.spaEpoch.get(targetId) ?? 0,
          };
        }
        let result;
        try {
          result = await snapshotWith(sessionId, diffInput);
        } catch (error) {
          if (!/session.*not found/i.test(error?.message ?? "")) throw error;
          this.axSessions.delete(targetId);
          this.axTargets.delete(sessionId);
          this.pageEnabled.delete(sessionId);
          check();
          sessionId = await this.attachAx(targetId);
          result = await snapshotWith(sessionId, diffInput);
        }
        check();
        if (wantsDiff && diffInput && diffKey) {
          // Seq CAS: a concurrent snapshot that committed first wins.
          if ((this.diffSeq.get(diffKey) ?? 0) === startSeq) {
            this.diffBaselines.set(diffKey, {
              seq: startSeq + 1,
              snapshotId: randomUUID(),
              optionsKey: diffInput.optionsKey,
              documentKey: diffInput.documentKey,
              spaEpoch: diffInput.spaEpoch,
              truncated: result.diffTruncated === true,
              nodes: result.diffNodes ?? [],
            });
            this.diffSeq.set(diffKey, startSeq + 1);
          }
          delete result.diffNodes;
          delete result.diffTruncated;
        }
        return result;
      }

      case "handOffTaskSpace":
      case "completeTaskSpace": {
        this.spaces.require(spaceId);
        if (this.chrome.headless)
          throw egoError(
            "EGO_OPERATION_FAILED",
            "User handoff requires a headed Linux host; start with EGO_LINUX_HEADLESS=0 and a display",
          );
        const tabs = await this.targetsFor(spaceId);
        const targetId =
          this.active.get(spaceId) ??
          tabs.find((t: any) => t.type === "page")?.targetId;
        if (targetId)
          await this.chrome.bridge.call("Target.activateTarget", { targetId });
        await this.revoke(spaceId);
        return method === "handOffTaskSpace"
          ? this.spaces.handOffTaskSpace(spaceId)
          : this.spaces.completeTaskSpace(spaceId);
      }
      case "closeTaskSpace": {
        this.spaces.require(spaceId);
        await this.revoke(spaceId);
        return this.spaces.closeTaskSpace(spaceId);
      }
      default:
        invalid(`Unsupported Linux host operation: ${method}`);
    }
  }
}

function diffOptionsKey(options: any): string {
  return [
    options.mode ?? "legacy",
    options.scope ?? "full_page",
    options.root ?? 0,
    options.includeStableLocator === true,
    options.includeActionMarks !== false,
    "prune2",
  ].join("|");
}

export async function runLinuxHost(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error(
      "Linux host directory must be owned by this user with mode 0700",
    );
  const socketPath = join(directory, "host.sock");
  let chrome: ChromeInstance | undefined;
  let host: LinuxHost;
  let lastActivity = Date.now();
  let stopping = false;
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let client: Client;
    const clientReady = ready.then(() => (client = host.add(socket)));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 8 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let request: any;
        try {
          request = JSON.parse(line);
        } catch {
          socket.destroy();
          return;
        }
        lastActivity = Date.now();
        void clientReady
          .then(async () => {
            if (request.method === "stop") {
              stopping = true;
              await chrome.close();
              socket.end(
                JSON.stringify({ id: request.id, result: {} }) + "\n",
                () => void close(),
              );
              return;
            }
            const result = await host.enqueue(client, request);
            if (!socket.destroyed)
              socket.write(JSON.stringify({ id: request.id, result }) + "\n");
          })
          .catch((error) => {
            if (!socket.destroyed)
              socket.write(
                JSON.stringify({
                  id: request.id,
                  error: {
                    message: error.message,
                    code: error.code,
                    error_code:
                      error.error_code ??
                      (request.method === "cdp"
                        ? undefined
                        : "EGO_OPERATION_FAILED"),
                  },
                }) + "\n",
              );
          });
      }
    });
  });
  // Remove the chmod window: owner rwx, no group/other. (0o177 would strip
  // owner execute from directories Chrome creates under its profile.)
  process.umask(0o077);
  // Binding is the startup lock. A competing host exits before spawning Chrome.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      stopping = true;
      clearInterval(idle);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await chrome?.close();
      await unlink(socketPath).catch(() => {});
    })());
  const idle = setInterval(() => {
    if (!sockets.size && Date.now() - lastActivity > 30 * 60_000) void close();
  }, 60_000);
  const signal = () => void close();
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);
  void (async () => {
    chrome = await launchChrome(directory);
    if (stopping) {
      await chrome.close();
      throw new Error("Linux host stopped during startup");
    }
    host = new LinuxHost(chrome, directory);
    chrome.process.once("exit", () => {
      if (!stopping) void close();
    });
    await chrome.bridge.call("Target.setDiscoverTargets", { discover: true });
  })().then(resolveReady, rejectReady);
  try {
    await ready;
  } catch (error) {
    await close();
    throw error;
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  runLinuxHost(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
