export type PublicApiOptionKind =
  | "boolean"
  | "clip"
  | "finiteNumber"
  | "nonNegativeNumber"
  | "nonEmptyString"
  | "pageRetention"
  | "positiveInteger"
  | "positiveNumber"
  | "settle"
  | "positiveMilliseconds"
  | "networkSince"
  | "networkFilter"
  | "overlayProgress"
  | "quota"
  | "screenshotMarks"
  | "string"
  | "stringArray"
  | "stringRecord"
  | "point"
  | "refTarget"
  | "plainObject"
  | "booleanOrString"
  | "stringOrObject"
  | "abortSignal";

export type PublicApiOption = {
  description: string;
  kind: PublicApiOptionKind;
  values?: readonly string[];
};

export type PublicApiEntry = {
  name: string;
  signature: string;
  summary: string;
  options?: Record<string, PublicApiOption>;
};

const option = (
  kind: PublicApiOptionKind,
  description: string,
  values?: readonly string[],
): PublicApiOption => ({ kind, description, values });

const timeout = option(
  "positiveMilliseconds",
  "Maximum duration in milliseconds.",
);
const actionTimeout = option(
  "positiveMilliseconds",
  "Maximum wait for the element to become usable in milliseconds; defaults to 3000. A selector that matches nothing on an idle page fails before the timeout.",
);
const delay = option("nonNegativeNumber", "Input delay in milliseconds.");
const button = option("string", "Mouse button.", ["left", "middle", "right"]);
const heal = option(
  "boolean",
  "Heal one stale ref before failing by taking an interactive snapshot and matching role, name and landmark context; off by default.",
);
const diff = option(
  "boolean",
  "Attach a DOM-delta diff to the receipt: added/removed/changed entries plus diffText. EGO_ACTION_DIFF=1 enables it by default.",
);
const settle = option(
  "settle",
  "Wait for the page to settle after the action. true uses the defaults; {quietMs,maxMs} overrides them. EGO_BROWSER_SETTLE=1 enables it globally.",
);
const position = option(
  "point",
  "CSS-pixel offset from the element's top-left corner.",
);
const force = option("boolean", "Bypass pointer interception checks.");
const label = option(
  "nonEmptyString",
  "Concise user-visible action description shown with the native mouse highlight.",
);

/**
 * Single source of truth for the v2 surface shown to Agents. Runtime option
 * validation, default help, and the generated Markdown reference all consume
 * this schema. Legacy helpers intentionally remain outside it.
 */
export const PUBLIC_API_SCHEMA: readonly PublicApiEntry[] = [
  {
    name: "profiles",
    signature: "await profiles()",
    summary: "List browser profiles available for new task spaces.",
  },
  {
    name: "listTaskSpaces",
    signature: "await listTaskSpaces()",
    summary:
      "List Agent-owned and user-owned spaces available to reuse or claim.",
  },
  {
    name: "taskSpace",
    signature:
      "await taskSpace(nameOrId, { profileId?, isolation?, cookieBundleId?, quota?, persistAuth? })",
    summary:
      "Reuse or create an Agent-owned task space; a name held by a user-owned space fails with EGO_TASK_SPACE_NAME_IN_USE. A new space starts with managed Page p1, and creation options apply only when creating it (persistAuth also reuses a matching existing space).",
    options: {
      profileId: option(
        "nonEmptyString",
        "Browser profile id returned by profiles(); new spaces only.",
      ),
      isolation: option(
        "string",
        "Tab isolation for a new space; defaults to ephemeral.",
        ["ephemeral", "shared", "profile"],
      ),
      cookieBundleId: option(
        "nonEmptyString",
        "Encrypted cookie bundle id to inject into a new ephemeral space.",
      ),
      quota: option(
        "quota",
        "Lower per-space limits: tabs, memoryBytes, downloadBytes, taskMs, idleMs.",
      ),
      persistAuth: option(
        "booleanOrString",
        "Persist and restore encrypted auth state across rounds (true uses the space name, or pass a slot key; defaults to false).",
      ),
    },
  },
  {
    name: "claimTaskSpace",
    signature: "await claimTaskSpace(spaceId)",
    summary:
      "Claim a user-owned or inactive space after user approval and return TaskSpace.",
  },
  {
    name: "takeOverTaskSpace",
    signature: "await takeOverTaskSpace(spaceId)",
    summary:
      "Resume an Agent-owned space after user approval and return TaskSpace.",
  },
  {
    name: "TaskSpace.spaceId",
    signature: "task.spaceId",
    summary: "Stable numeric identifier for this task space.",
  },
  {
    name: "TaskSpace.name",
    signature: "task.name",
    summary: "Human-readable task-space name.",
  },
  {
    name: "TaskSpace.ownership",
    signature: "task.ownership",
    summary: "Ownership state captured when this TaskSpace was created.",
  },
  {
    name: "TaskSpace.page",
    signature: "task.page(label)",
    summary:
      "Create a lazy handle for an existing managed Page label; it neither creates a Page nor checks that the label exists.",
  },
  {
    name: "TaskSpace.userPage",
    signature: "task.userPage()",
    summary:
      "Return the tab active at the claim/takeover boundary, when one was captured.",
  },
  {
    name: "TaskSpace.pages",
    signature: "await task.pages()",
    summary: "List the managed Page handles in this space.",
  },
  {
    name: "TaskSpace.tabs",
    signature: "await task.tabs()",
    summary: "List managed Pages and unmanaged tabs in this space.",
  },
  {
    name: "TaskSpace.newPage",
    signature: "await task.newPage()",
    summary: "Create and durably label a blank Page.",
  },
  {
    name: "TaskSpace.adopt",
    signature: "await task.adopt(unmanagedPage, { as? })",
    summary: "Bring an unmanaged tab under the Page lifecycle.",
    options: { as: option("string", "Permanent Page label.") },
  },
  {
    name: "TaskSpace.release",
    signature: "await task.release(label)",
    summary: "Stop managing an unknown-origin Page without closing it.",
  },
  {
    name: "TaskSpace.waitForControl",
    signature: "await task.waitForControl({ timeoutMs?, interval?, timeout? })",
    summary:
      "Wait for Agent control without taking it from the user; resolves { resumed, resolution, url?, elapsedMs }.",
    options: {
      timeoutMs: option(
        "positiveMilliseconds",
        "Maximum wait duration in milliseconds.",
      ),
      interval: option(
        "positiveMilliseconds",
        "Polling interval in milliseconds.",
      ),
      timeout,
    },
  },
  {
    name: "TaskSpace.handOff",
    signature: "await task.handOff({ reason?, actionLabel?, timeoutMs? })",
    summary: "Give control of this space to the user.",
    options: {
      reason: option(
        "nonEmptyString",
        "Short reason displayed in the in-page handoff bar.",
      ),
      actionLabel: option(
        "nonEmptyString",
        "Label for the hand-back button in the in-page handoff bar.",
      ),
      timeoutMs: option(
        "positiveMilliseconds",
        "Optional handoff countdown hint in milliseconds.",
      ),
    },
  },
  {
    name: "TaskSpace.finish",
    signature: "await task.finish({ keep? })",
    summary:
      "Finish the task and return a receipt with retained and closed managed Page labels; defaults to { keep: [] }, which closes the space when no protected tabs remain.",
    options: {
      keep: option(
        "pageRetention",
        'Page retention policy: "all" or an array of managed Page labels (defaults to []).',
      ),
    },
  },
  {
    name: "TaskSpace.cdp",
    signature: "await task.cdp(method, params?, { timeout? })",
    summary: "Send a Target or Browser domain CDP command.",
    options: { timeout },
  },
  {
    name: "TaskSpace.playbook",
    signature:
      "await task.playbook({ action, id?, input?, params?, page?, stopOnError?, autoHeal? })",
    summary:
      "Manage and run deterministic parameterized Playbooks (list, compile, inspect, delete, run).",
    options: {
      action: option("string", "Playbook action.", [
        "list",
        "compile",
        "inspect",
        "delete",
        "run",
      ]),
      id: option("nonEmptyString", "Playbook identifier."),
      input: option("plainObject", "PlaybookCompileInput for compile."),
      params: option("plainObject", "Runtime parameter values for run."),
      page: option("nonEmptyString", "Target Page label for run."),
      stopOnError: option(
        "boolean",
        "Stop execution on the first failed step.",
      ),
      autoHeal: option(
        "boolean",
        "Auto-dismiss obstacles and heal refs during run.",
      ),
    },
  },
  {
    name: "TaskSpace.parallel",
    signature:
      "await task.parallel({ urls, mode?, extract?, sense?, maxConcurrency?, maxTokens?, timeoutMs? })",
    summary:
      "Concurrently inspect or extract up to 10 URLs in bounded temporary tabs with automatic cleanup.",
    options: {
      urls: option("stringArray", "Http/https URLs to process concurrently."),
      mode: option("string", "Per-URL processing mode; defaults to extract.", [
        "extract",
        "sense",
        "text",
      ]),
      extract: option(
        "plainObject",
        "ExtractOptions forwarded in extract mode.",
      ),
      sense: option("plainObject", "PageSenseOptions forwarded in sense mode."),
      maxConcurrency: option(
        "positiveInteger",
        "Concurrent tab limit (1-5; defaults to 3).",
      ),
      maxTokens: option(
        "positiveInteger",
        "Approximate aggregate token budget across all items.",
      ),
      timeoutMs: option(
        "positiveMilliseconds",
        "Per-URL timeout in milliseconds.",
      ),
    },
  },
  {
    name: "Page.label",
    signature: "page.label",
    summary: "Durable Page label used to restore the tab across rounds.",
  },
  {
    name: "Page.spaceId",
    signature: "page.spaceId",
    summary: "Numeric identifier of the Page's task space.",
  },
  {
    name: "Page.openedBy",
    signature: "page.openedBy",
    summary: "Conservative origin attribution for this Page.",
  },
  {
    name: "Page.targetId",
    signature: "page.targetId",
    summary:
      "Internal browser target identifier for advanced Target-domain CDP only.",
  },
  {
    name: "Page.goto",
    signature:
      "await page.goto(url, { referer?, timeout?, waitUntil?, settle? })",
    summary:
      "Navigate this Page in place. Timeout errors report whether the new document committed, plus its URL and readyState when available. A navigation that has not committed by the timeout is stopped so the Page stays usable on its previous document.",
    options: {
      referer: option(
        "nonEmptyString",
        "HTTP Referer header for the navigation.",
      ),
      timeout,
      waitUntil: option(
        "string",
        "Completion state; defaults to load. networkidle requires 500ms without network activity.",
        ["commit", "domcontentloaded", "load", "networkidle"],
      ),
      settle,
    },
  },
  {
    name: "Page.reload",
    signature: "await page.reload({ timeout?, waitUntil?, settle? })",
    summary:
      "Reload this Page and wait for the selected navigation state. A reload that has not committed by the timeout is stopped so the Page stays usable on its previous document.",
    options: {
      timeout,
      waitUntil: option(
        "string",
        "Completion state; defaults to load. networkidle requires 500ms without network activity.",
        ["commit", "domcontentloaded", "load", "networkidle"],
      ),
      settle,
    },
  },
  {
    name: "Page.settle",
    signature: "await page.settle({ quietMs?, maxMs? })",
    summary:
      "Wait until network activity, navigation and DOM mutations are quiet; returns {settled, reason, waitedMs, inflight, mutations}.",
    options: {
      quietMs: option(
        "positiveInteger",
        "DOM quiet window in milliseconds; clamped to 150-300, default 200.",
      ),
      maxMs: option(
        "positiveInteger",
        "Hard cap in milliseconds; default 5000.",
      ),
    },
  },
  {
    name: "Page.prewarm",
    signature: "await page.prewarm({ timeout?, mode?, maxTokens? })",
    summary:
      "Enter a Page before acting: take a viewport snapshot to build the accessibility tree and diff baseline, then settle. Returns {warmed,ms,contentLength}; failures resolve {warmed:false,reason} instead of throwing.",
    options: {
      timeout: option(
        "positiveMilliseconds",
        "Overall budget for the snapshot warm-up; defaults to 5000.",
      ),
      mode: option(
        "string",
        "Snapshot pruning mode used for the warm-up; defaults to interactive.",
        ["full", "interactive", "text", "legacy"],
      ),
      maxTokens: option(
        "positiveInteger",
        "Approximate token budget for the warm-up snapshot; defaults to 200.",
      ),
    },
  },
  {
    name: "Page.network",
    signature:
      "await page.network({ since?, filter?, maxEntries?, maxTokens?, includeQuery?, detail? })",
    summary:
      "List observed XHR/fetch requests with method, status, MIME and size. Headers, cookies, auth and post data are never stored; query values are redacted by default.",
    options: {
      since: option(
        "networkSince",
        'Return entries after this sequence number; "last" returns only entries observed since the previous call.',
      ),
      filter: option(
        "networkFilter",
        "Filter by urlIncludes, method, type, status (ok|error|number), mime, id, includeNoise or currentDocument.",
      ),
      maxEntries: option(
        "positiveInteger",
        "Maximum entries to return; defaults to 50.",
      ),
      maxTokens: option(
        "positiveInteger",
        "Token budget for the compact list; oldest entries are dropped first.",
      ),
      includeQuery: option(
        "boolean",
        "Keep sanitized query and fragment values instead of hiding them behind ?….",
      ),
      detail: option(
        "boolean",
        "Add type, durationMs, startedAt, failed, fromCache, frameId and seq.",
      ),
    },
  },
  {
    name: "Page.responseBody",
    signature: "await page.responseBody(id, { maxBytes? })",
    summary:
      "Read a finished text response body by network-list id. JSON is parsed and token-key redacted; binary MIME types are refused.",
    options: {
      maxBytes: option(
        "positiveInteger",
        "Truncate the body to this many bytes; defaults to 262144 and is capped at 1MB.",
      ),
    },
  },
  {
    name: "Page.waitForNetworkResponse",
    signature:
      "await page.waitForNetworkResponse(pattern, { timeout?, since?, method?, extract?, maxBytes? })",
    summary:
      "Arm a wait for the first observed XHR/fetch request whose URL contains pattern, then read its body once it finishes. Returns {entry, text, json?}; JSON MIME bodies are parsed into json when extract is true. Throws EGO_NETWORK_TIMEOUT when no matching request finishes in time. Arm it before the action that triggers the request.",
    options: {
      timeout: option(
        "positiveMilliseconds",
        "Maximum wait for a matching finished request in milliseconds; defaults to 15000.",
      ),
      since: option(
        "networkSince",
        'Start after this sequence number; "last" skips requests already observed by an earlier network call. Requests consumed by an earlier wait are skipped.',
      ),
      method: option(
        "string",
        "Match only this HTTP method (case-insensitive).",
      ),
      extract: option(
        "boolean",
        "Parse JSON MIME bodies into json; defaults to true.",
      ),
      maxBytes: option(
        "positiveInteger",
        "Truncate the returned text to this many bytes; defaults to 262144 and is capped at 1MB.",
      ),
    },
  },
  {
    name: "Page.exportStorageState",
    signature: "await page.exportStorageState({ origins? })",
    summary:
      "Export cookies, localStorage and sessionStorage for this task space into an encrypted bundle. Returns an opaque bundleId plus counts; values never leave the host in the response.",
    options: {
      origins: option(
        "stringArray",
        "Limit the export to these http(s) origins; origins without an open tab are reported in warnings.",
      ),
    },
  },
  {
    name: "Page.importStorageState",
    signature: "await page.importStorageState(bundleId, { origins?, merge? })",
    summary:
      "Restore an encrypted storage-state bundle into this task space. Cookies are injected for the space context and web storage into tabs already showing each origin.",
    options: {
      origins: option(
        "stringArray",
        "Restore only these http(s) origins; origins without an open tab are returned in skipped.",
      ),
      merge: option(
        "boolean",
        "Keep existing web-storage keys instead of clearing each origin first; defaults to false.",
      ),
    },
  },
  {
    name: "Page.overlay",
    signature:
      "await page.overlay({ text?, state?, detail?, actions?, progress?, expanded?, ref?, ttlMs? })",
    summary:
      "Show a read-only Neon telemetry pill in the bottom-right corner and optionally illuminate one snapshot ref with a 2px border. Collapsed shows state, intent and progress; expanded shows the last three actions. The overlay never accepts clicks and installs no listeners.",
    options: {
      text: option(
        "string",
        'Intent text; defaults to "Agent is working…" ("Standing by" when idle), and is truncated to 120 characters.',
      ),
      state: option(
        "string",
        "Visual state; legacy working/done/error map to acting/idle/blocked. Defaults to acting.",
        ["idle", "planning", "acting", "blocked", "working", "done", "error"],
      ),
      detail: option(
        "string",
        "Optional secondary line, such as the current step; truncated to 80 characters.",
      ),
      actions: option(
        "stringArray",
        "Recent micro-actions; expanded shows only the last three, 60 characters each.",
      ),
      progress: option(
        "overlayProgress",
        "Progress counter as {current,total} or a short string such as 3/5; current is clamped to total.",
      ),
      expanded: option(
        "boolean",
        "Expand the micro-action log; blocked expands automatically.",
      ),
      ref: option(
        "refTarget",
        "Snapshot ref such as @12 (or 12) to illuminate and label.",
      ),
      ttlMs: option(
        "positiveInteger",
        "Remove the overlay after this many milliseconds (maximum 60000).",
      ),
    },
  },
  {
    name: "Page.clearOverlay",
    signature: "await page.clearOverlay()",
    summary: "Remove the status bar, highlight box and @ref label.",
  },
  {
    name: "Page.snapshot",
    signature:
      "await page.snapshot({ scope?, root?, includeActionMarks?, includeStableLocator?, mode?, maxTokens?, budgetKb? })",
    summary:
      "Return a semantic snapshot of the current viewport, full Page, or one snapshot-ref subtree with Page provenance.",
    options: {
      scope: option(
        "string",
        "Snapshot scope; defaults to only_within_viewport, including visible iframe content returned by the browser. Use subtree with an iframe root ref to focus on that frame.",
        ["full_page", "only_within_viewport", "subtree"],
      ),
      root: option(
        "nonEmptyString",
        "Valid Page snapshot ref such as @21; required only when scope is subtree. Partial snapshots preserve existing node identities.",
      ),
      includeActionMarks: option("boolean", "Include action marks."),
      includeStableLocator: option("boolean", "Include stable locators."),
      mode: option(
        "string",
        "Linux pruning mode: full keeps structure and text, interactive keeps actionable nodes plus context, text keeps readable text, legacy keeps the unpruned output. Omit for legacy.",
        ["full", "interactive", "text", "legacy"],
      ),
      maxTokens: option(
        "positiveInteger",
        "Approximate token budget for the content; requires mode. Dropped content is reported with a truncated note line.",
      ),
      budgetKb: option(
        "positiveNumber",
        "Budget in KB; when maxTokens is omitted it maps to clamp(floor(budgetKb*250),200,32000) tokens and assumes mode interactive if mode is omitted. Explicit maxTokens wins.",
      ),
      diff: option(
        "boolean",
        "Include a diff against the previous successful diff snapshot of the same target, options and document.",
      ),
      settle,
    },
  },
  {
    name: "Page.snapshotDiff",
    signature:
      "await page.snapshotDiff({ scope?, root?, mode?, maxTokens?, budgetKb?, includeActionMarks?, includeStableLocator? })",
    summary:
      "Return { text, diff } where text is the diff-formatted snapshot and diff is the structured change set.",
    options: {
      scope: option(
        "string",
        "Snapshot scope; defaults to only_within_viewport.",
        ["full_page", "only_within_viewport", "subtree"],
      ),
      root: option(
        "nonEmptyString",
        "Valid Page snapshot ref such as @21; required only when scope is subtree.",
      ),
      includeActionMarks: option("boolean", "Include action marks."),
      includeStableLocator: option("boolean", "Include stable locators."),
      mode: option(
        "string",
        "Linux pruning mode; omit for the unpruned output.",
        ["full", "interactive", "text", "legacy"],
      ),
      maxTokens: option(
        "positiveInteger",
        "Approximate token budget; requires mode.",
      ),
      budgetKb: option(
        "positiveNumber",
        "Budget in KB; maps to clamp(floor(budgetKb*250),200,32000) tokens unless maxTokens is set.",
      ),
    },
  },
  {
    name: "Page.dialogs",
    signature: "await page.dialogs()",
    summary:
      "Return the last 20 dialog decisions recorded by the security policy.",
    options: {},
  },
  {
    name: "Page.downloadInfo",
    signature: "await page.downloadInfo()",
    summary: "Return metadata for the latest completed download.",
    options: {},
  },
  {
    name: "Page.screenshot",
    signature:
      "await page.screenshot({ path?, fullPage?, clip?, scale?, raw?, marks? })",
    summary: "Capture this Page to a PNG file.",
    options: {
      path: option(
        "string",
        "Absolute output path; missing parent directories are created.",
      ),
      fullPage: option("boolean", "Capture the full scrollable page."),
      clip: option("clip", "CSS-pixel clipping rectangle."),
      scale: option(
        "string",
        "Output scale mode; css uses CSS-pixel sizing and is the default.",
        ["css"],
      ),
      raw: option("boolean", "Bypass device-pixel-ratio correction."),
      marks: option(
        "screenshotMarks",
        "Draw @ref number labels on the image; true uses all refs, {refs} selects some.",
      ),
    },
  },
  {
    name: "Page.url",
    signature: "await page.url()",
    summary: "Read this Page's current URL.",
  },
  {
    name: "Page.waitForURL",
    signature: "await page.waitForURL(urlMatcher, { timeout? })",
    summary:
      "Wait for an exact URL, Playwright-style glob, RegExp, or synchronous predicate receiving a URL object.",
    options: { timeout },
  },
  {
    name: "Page.waitForEvent",
    signature: "await page.waitForEvent(event, { timeout? })",
    summary:
      'Wait for this Page\'s next "popup" or "download"; arm the promise before the triggering action.',
    options: { timeout },
  },
  {
    name: "Download.page",
    signature: "download.page()",
    summary: "Return the Page that started this download.",
  },
  {
    name: "Download.url",
    signature: "download.url()",
    summary: "Return the download URL.",
  },
  {
    name: "Download.suggestedFilename",
    signature: "download.suggestedFilename()",
    summary: "Return Chromium's suggested file name.",
  },
  {
    name: "Download.saveAs",
    signature: "await download.saveAs(absolutePath)",
    summary:
      "Wait for completion and copy the download to an absolute path, creating missing parent directories.",
  },
  {
    name: "Download.path",
    signature: "await download.path()",
    summary:
      "Wait for completion and return the round-local temporary file path.",
  },
  {
    name: "Download.failure",
    signature: "await download.failure()",
    summary: "Wait for completion and return null or the failure reason.",
  },
  {
    name: "Download.cancel",
    signature: "await download.cancel()",
    summary: "Cancel this download by its Chromium download identifier.",
  },
  {
    name: "Download.delete",
    signature: "await download.delete()",
    summary: "Delete this download's round-local temporary files.",
  },
  {
    name: "Page.waitForTimeout",
    signature: "await page.waitForTimeout(timeout)",
    summary:
      "Wait a fixed number of milliseconds without activating this Page.",
  },
  {
    name: "Page.title",
    signature: "await page.title()",
    summary: "Read this Page's current title.",
  },
  {
    name: "Page.info",
    signature: "await page.info()",
    summary: "Read URL, title, viewport, scroll, and dialog state.",
  },
  {
    name: "Page.acceptDialog",
    signature: "await page.acceptDialog(promptText?)",
    summary:
      "Accept this Page's JavaScript dialog, optionally supplying prompt text; return false when none is open.",
  },
  {
    name: "Page.dismissDialog",
    signature: "await page.dismissDialog()",
    summary:
      "Dismiss this Page's JavaScript dialog; return false when none is open.",
  },
  {
    name: "Page.evaluate",
    signature: "await page.evaluate(fnOrString, argument?)",
    summary:
      "Run JavaScript in this Page; callbacks receive JSON data but cannot capture Node.js variables. Safety-timeout errors report executionStopped, pageResponsive, and mayHaveLateEffects.",
  },
  {
    name: "Page.waitForFunction",
    signature:
      "await page.waitForFunction(fnOrString, argument?, { timeout?, polling?, pollInterval?, signal? })",
    summary:
      "Wait until a Page function or expression returns a truthy value; resolves to true, not that value, and throws on timeout. Zero-arg callbacks also accept options as the second argument. Read Page state afterwards with page.evaluate().",
    options: {
      timeout,
      polling: option(
        "positiveMilliseconds",
        "Polling interval in milliseconds; defaults to 100.",
      ),
      pollInterval: option(
        "positiveMilliseconds",
        "Alias for polling interval in milliseconds; defaults to 100.",
      ),
      signal: option(
        "abortSignal",
        "Optional AbortSignal to cancel waiting early.",
      ),
    },
  },
  {
    name: "Page.fetch",
    signature: "await page.fetch(url, options?)",
    summary:
      "Run window.fetch in this Page, obey browser CORS, and return a structured response.",
    options: {
      timeout,
      saveAs: option(
        "nonEmptyString",
        "Write the response body to this absolute path without text conversion.",
      ),
      method: option("string", "HTTP method."),
      headers: option("stringRecord", "Request headers."),
      body: option("string", "Request body."),
      cache: option("string", "Fetch cache mode.", [
        "default",
        "no-store",
        "reload",
        "no-cache",
        "force-cache",
        "only-if-cached",
      ]),
      credentials: option("string", "Fetch credentials mode.", [
        "omit",
        "same-origin",
        "include",
      ]),
      integrity: option("string", "Subresource integrity value."),
      keepalive: option("boolean", "Allow the request to outlive the page."),
      mode: option("string", "Fetch request mode.", [
        "cors",
        "no-cors",
        "same-origin",
      ]),
      redirect: option("string", "Redirect handling mode.", [
        "follow",
        "error",
        "manual",
      ]),
      referrer: option("string", "Request referrer."),
      referrerPolicy: option("string", "Request referrer policy."),
    },
  },
  {
    name: "Page.cdp",
    signature: "await page.cdp(method, params?, { timeout? })",
    summary: "Send a CDP command through this Page's target session.",
    options: { timeout },
  },
  {
    name: "Page.waitForSelector",
    signature: "await page.waitForSelector(selector, { timeout?, state? })",
    summary: "Wait for an element state in this Page.",
    options: {
      timeout,
      state: option("string", "Required element state.", [
        "attached",
        "detached",
        "visible",
        "hidden",
      ]),
    },
  },
  {
    name: "Page.waitForLoadState",
    signature: "await page.waitForLoadState(state?, { timeout?, idleMs? })",
    summary:
      "Wait for DOM content, load, or network-idle state; no state defaults to load.",
    options: {
      timeout,
      idleMs: option(
        "positiveMilliseconds",
        "Required network-idle window in milliseconds.",
      ),
    },
  },
  {
    name: "Page.events",
    signature: "await page.events()",
    summary: "Read and clear CDP events buffered for this Page.",
  },
  {
    name: "Page.click",
    signature:
      "await page.click(selector, { action?, button?, clickCount?, delay?, position?, force?, timeout?, label?, settle?, heal?, diff? })",
    summary: "Click an element with native CDP input.",
    options: {
      action: option(
        "string",
        "Mark the click as a submit; balanced tiers ask for confirmation.",
        ["submit"],
      ),
      button,
      clickCount: option("positiveInteger", "Number of clicks."),
      delay,
      position,
      force,
      timeout: actionTimeout,
      label,
      settle,
      heal,
      diff,
    },
  },
  {
    name: "Page.dblclick",
    signature:
      "await page.dblclick(selector, { button?, delay?, position?, force?, timeout?, label?, settle?, heal?, diff? })",
    summary: "Double-click an element with native CDP input.",
    options: {
      button,
      delay,
      position,
      force,
      timeout: actionTimeout,
      label,
      settle,
      heal,
      diff,
    },
  },
  {
    name: "Page.hover",
    signature:
      "await page.hover(selector, { position?, force?, timeout?, label?, diff? })",
    summary: "Move the mouse over an element.",
    options: { position, force, timeout: actionTimeout, label, diff },
  },
  {
    name: "Page.dragAndDrop",
    signature:
      "await page.dragAndDrop(source, target, { button?, sourcePosition?, targetPosition?, force?, timeout?, label? })",
    summary: "Drag from one element to another.",
    options: {
      button,
      sourcePosition: position,
      targetPosition: position,
      force,
      timeout: actionTimeout,
      label,
    },
  },
  {
    name: "Page.fill",
    signature:
      "await page.fill(selector, value, { clearFirst?, timeout?, settle?, heal?, diff? })",
    summary:
      "Fill the selected field, its editing host, or its unique fillable descendant, then confirm editing took effect.",
    options: {
      clearFirst: option("boolean", "Clear the current value before filling."),
      timeout: actionTimeout,
      settle,
      heal,
      diff,
    },
  },
  {
    name: "Page.selectOption",
    signature:
      "await page.selectOption(selector, valueOrValues, { timeout?, settle?, heal?, diff? })",
    summary:
      "Select by a value-or-label string or { value?, label?, index? }; arrays select multiple options, while null or [] clears the selection. The select must be enabled, but disabled options remain programmatically selectable. With diff enabled the result is { selected, diff?, diffText? } instead of a bare string[].",
    options: { timeout: actionTimeout, settle, heal, diff },
  },
  {
    name: "Page.focus",
    signature: "await page.focus(selector, { timeout? })",
    summary:
      "Focus the element, its nearest interactive ancestor, or its unique editable descendant.",
    options: { timeout: actionTimeout },
  },
  {
    name: "Page.press",
    signature:
      "await page.press(selector, chord, { delay?, timeout?, settle?, heal?, diff? })",
    summary:
      "Focus one element and press a key or shortcut chord. Named keys are case-insensitive; single-character keys preserve case.",
    options: { delay, timeout: actionTimeout, settle, heal, diff },
  },
  {
    name: "Page.type",
    signature:
      "await page.type(selector, text, { delay?, timeout?, settle?, heal?, diff? })",
    summary:
      "Focus one element and type text into it with keyboard input; diff attaches the same DOM-delta receipt as click.",
    options: { delay, timeout: actionTimeout, settle, heal, diff },
  },
  {
    name: "Page.batch",
    signature: "await page.batch(actions, { stopOnError?, finalSettle? })",
    summary:
      "Run click, dblclick, fill, select, press, type, hover or scroll steps in order and return { total, completed, results }. Steps default to settle:false; finalSettle settles the last step.",
    options: {
      stopOnError: option(
        "boolean",
        "Stop at the first failing step; defaults to true.",
      ),
      finalSettle: option(
        "boolean",
        "Settle the page after the last step; defaults to false.",
      ),
    },
  },
  {
    name: "Page.setInputFiles",
    signature: "await page.setInputFiles(selector, pathOrPaths)",
    summary:
      "Set files on a file input resolved from the input, its label, or a unique descendant.",
  },
  {
    name: "Page.waitForFileChooser",
    signature: "page.waitForFileChooser({ timeout? })",
    summary: "Wait for a dynamically created file chooser.",
    options: { timeout },
  },
  {
    name: "FileChooser.isMultiple",
    signature: "fileChooser.isMultiple()",
    summary: "Report whether the chooser accepts multiple files.",
  },
  {
    name: "FileChooser.setFiles",
    signature: "await fileChooser.setFiles(pathOrPaths)",
    summary:
      "Set files on an intercepted chooser and return any JavaScript dialog opened by the upload.",
  },
  {
    name: "Page.close",
    signature: "await page.close()",
    summary: "Close this Page after confirming its tab disappeared.",
  },
  {
    name: "Page.sense",
    signature:
      "await page.sense({ profile?, autoDismiss?, maxTokens?, includeApis?, includeForms?, includePlaybooks? })",
    summary:
      "Sense page archetype, obstacles, human gates, prompt-injection warnings, semantic affordances, forms, APIs, and matching playbooks in one compact pass.",
    options: {
      profile: option("string", "Token budget profile; defaults to balanced.", [
        "lite",
        "balanced",
        "pro",
      ]),
      autoDismiss: option(
        "boolean",
        "Automatically dismiss safe cookie/promo obstacles during sensing.",
      ),
      maxTokens: option("positiveInteger", "Maximum digest token budget."),
      includeApis: option("boolean", "Include discovered JSON/GraphQL APIs."),
      includeForms: option("boolean", "Include semantic form schemas."),
      includePlaybooks: option("boolean", "Include URL-matched playbooks."),
    },
  },
  {
    name: "Page.extract",
    signature:
      "await page.extract({ mode?, fields?, query?, maxItems?, maxTokens?, paginate?, dedupeBy?, includeUrls? })",
    summary:
      "Extract structured records, tables, cards, articles, links, or forms with API-first priority, fuzzy field mapping, and multi-page pagination.",
    options: {
      mode: option("string", "Extraction strategy; defaults to auto.", [
        "auto",
        "api_json",
        "table",
        "cards",
        "article",
        "links",
        "forms",
      ]),
      fields: option("stringArray", "Desired output field names."),
      query: option("string", "Optional filter query."),
      maxItems: option("positiveInteger", "Maximum extracted items."),
      maxTokens: option("positiveInteger", "Approximate output token budget."),
      paginate: option(
        "plainObject",
        "Pagination options: maxPages, maxItems, nextTarget, scroll, settleMs.",
      ),
      dedupeBy: option("nonEmptyString", "Field key for item deduplication."),
      includeUrls: option("boolean", "Include source item URLs when present."),
    },
  },
  {
    name: "Page.discoverApis",
    signature:
      "await page.discoverApis({ since?, maxEndpoints?, includeNoise?, minScore? })",
    summary:
      "Discover structured JSON and GraphQL API endpoints from observed network traffic.",
    options: {
      since: option("networkSince", "Network sequence cursor."),
      maxEndpoints: option(
        "positiveInteger",
        "Maximum scored endpoints to return.",
      ),
      includeNoise: option(
        "boolean",
        "Include analytics/telemetry network entries.",
      ),
      minScore: option(
        "nonNegativeNumber",
        "Minimum endpoint relevance score.",
      ),
    },
  },
  {
    name: "Page.queryApi",
    signature:
      "await page.queryApi({ requestId?, pattern?, arrayPath?, pick?, where?, limit?, offset?, maxBytes? })",
    summary:
      "Filter, slice, and project records directly from a captured API response body.",
    options: {
      requestId: option("nonEmptyString", "Observed network entry id."),
      pattern: option("nonEmptyString", "URL substring or glob pattern."),
      arrayPath: option("nonEmptyString", "Dot path to target record array."),
      pick: option("stringArray", "Field names to project from each record."),
      where: option("plainObject", "Exact equality filter predicate map."),
      limit: option("positiveInteger", "Maximum records to return."),
      offset: option("nonNegativeNumber", "Zero-based slice offset."),
      maxBytes: option("positiveInteger", "Maximum response bytes to read."),
    },
  },
  {
    name: "Page.actIntent",
    signature:
      "await page.actIntent({ kind, target?, intent?, value?, key?, button?, action?, autoDismiss?, heal?, settle?, verify? })",
    summary:
      "Act on an element by selector, @ref, or semantic intent with optional overlay dismissal, ref healing, and post-condition verification.",
    options: {
      kind: option("string", "Action kind.", [
        "click",
        "dblclick",
        "hover",
        "fill",
        "select",
        "press",
        "focus",
        "type",
        "scroll",
      ]),
      target: option("nonEmptyString", "Explicit selector, loc=, or @ref."),
      intent: option("stringOrObject", "Semantic intent query or target spec."),
      value: option("string", "Input text, option value, or scroll delta."),
      key: option("nonEmptyString", "Key chord for press."),
      button,
      action: option("string", "Mark click as submit.", ["submit"]),
      autoDismiss: option(
        "boolean",
        "Dismiss safe obstacles before acting or retrying.",
      ),
      heal,
      settle: option("boolean", "Settle page after acting."),
      verify: option("plainObject", "VerifyPredicate post-condition checks."),
    },
  },
  {
    name: "Page.smartFill",
    signature:
      "await page.smartFill({ data, submit?, autoDismiss?, verify?, settle? })",
    summary:
      "Fuzzy-match a key-value record against visible form controls, fill/select/toggle fields, optionally submit, and check validation errors.",
    options: {
      data: option("plainObject", "Field values keyed by semantic name/label."),
      submit: option(
        "booleanOrString",
        "true to click detected submit button, or explicit submit selector.",
      ),
      autoDismiss: option("boolean", "Dismiss safe obstacles before filling."),
      verify: option("plainObject", "VerifyPredicate post-condition checks."),
      settle: option("boolean", "Settle page after filling."),
    },
  },
  {
    name: "Page.dismissObstacles",
    signature: "await page.dismissObstacles({ maxDismiss?, settleMs? })",
    summary:
      "Safely dismiss detected cookie banners, newsletter/promo modals, and backdrop overlays while refusing dangerous dialogs.",
    options: {
      maxDismiss: option("positiveInteger", "Maximum overlays to dismiss."),
      settleMs: option("nonNegativeNumber", "Settle wait after dismissing."),
    },
  },
  {
    name: "Page.diagnose",
    signature: "await page.diagnose()",
    summary:
      "Diagnose stuck loops, human verification gates, blocking overlays, form validation errors, and network failures.",
    options: {},
  },
  {
    name: "Page.runPlaybook",
    signature:
      "await page.runPlaybook({ id, params?, stopOnError?, autoHeal? })",
    summary:
      "Execute a stored or built-in Playbook against this Page and record run statistics.",
    options: {
      id: option("nonEmptyString", "Playbook identifier."),
      params: option("plainObject", "Runtime parameter values."),
      stopOnError: option(
        "boolean",
        "Stop execution on the first failed step.",
      ),
      autoHeal: option("boolean", "Auto-dismiss obstacles and heal refs."),
    },
  },
  {
    name: "Page.mouse.click",
    signature:
      "await page.mouse.click(x, y, { button?, clickCount?, delay?, label? })",
    summary: "Click CSS-pixel coordinates with native CDP input.",
    options: {
      action: option(
        "string",
        "Mark the click as a submit; balanced tiers ask for confirmation.",
        ["submit"],
      ),
      button,
      clickCount: option("positiveInteger", "Number of clicks."),
      delay,
      label,
    },
  },
  {
    name: "Page.mouse.move",
    signature: "await page.mouse.move(x, y, { steps?, label? })",
    summary: "Move the mouse to CSS-pixel coordinates.",
    options: {
      steps: option("positiveInteger", "Number of movement steps."),
      label,
    },
  },
  {
    name: "Page.mouse.down",
    signature: "await page.mouse.down({ button?, clickCount? })",
    summary: "Press a mouse button at the current Page position.",
    options: {
      button,
      clickCount: option(
        "positiveInteger",
        "Click count reported to the page.",
      ),
    },
  },
  {
    name: "Page.mouse.up",
    signature: "await page.mouse.up({ button?, clickCount? })",
    summary: "Release a mouse button at the current Page position.",
    options: {
      button,
      clickCount: option(
        "positiveInteger",
        "Click count reported to the page.",
      ),
    },
  },
  {
    name: "Page.mouse.wheel",
    signature: "await page.mouse.wheel(deltaX, deltaY, { label? })",
    summary:
      "Perform a short wheel-input motion at the current Page position; move or click over the intended scroll container first in each process.",
    options: { label },
  },
  {
    name: "Page.keyboard.down",
    signature: "await page.keyboard.down(key)",
    summary: "Press and hold a keyboard key.",
  },
  {
    name: "Page.keyboard.up",
    signature: "await page.keyboard.up(key)",
    summary: "Release a keyboard key.",
  },
  {
    name: "Page.keyboard.press",
    signature: "await page.keyboard.press(chord, { delay? })",
    summary:
      "Press and release a key or portable shortcut chord. Named keys are case-insensitive; single-character keys preserve case.",
    options: { delay },
  },
  {
    name: "Page.keyboard.type",
    signature: "await page.keyboard.type(text, { delay? })",
    summary: "Type text using physical keys where possible.",
    options: { delay },
  },
  {
    name: "Page.keyboard.insertText",
    signature: "await page.keyboard.insertText(text)",
    summary: "Insert text without synthesizing key presses.",
  },
  {
    name: "Page.keyboard.paste",
    signature: "await page.keyboard.paste(textOrContent)",
    summary:
      "Send native paste with a string or { text, html? }, then restore the clipboard.",
  },
] as const;

const entriesByName = new Map(
  PUBLIC_API_SCHEMA.map((entry) => [entry.name, entry]),
);

export function publicApiEntry(name: string): PublicApiEntry | undefined {
  return entriesByName.get(name);
}

/** Validate an option object using the same schema shown in help and docs. */
function isScreenshotMarks(value: unknown): boolean {
  if (typeof value === "boolean") return true;
  if (!isPlainObject(value)) return false;
  if (Object.keys(value).some((key) => key !== "refs")) return false;
  return (
    value.refs === undefined ||
    (Array.isArray(value.refs) &&
      value.refs.every(
        (item) => typeof item === "string" || Number.isInteger(item),
      ))
  );
}

function isQuotaOption(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const allowed = new Set([
    "tabs",
    "memoryBytes",
    "downloadBytes",
    "taskMs",
    "idleMs",
  ]);
  return Object.entries(value).every(
    ([key, item]) =>
      allowed.has(key) &&
      typeof item === "number" &&
      Number.isFinite(item) &&
      item > 0,
  );
}

function isNetworkFilter(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const allowed = new Set([
    "urlIncludes",
    "method",
    "type",
    "status",
    "mime",
    "id",
    "includeNoise",
    "currentDocument",
  ]);
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) return false;
    if (key === "includeNoise" || key === "currentDocument") {
      if (typeof item !== "boolean") return false;
    } else if (key === "status") {
      if (
        item !== "ok" &&
        item !== "error" &&
        !(typeof item === "number" && Number.isFinite(item))
      )
        return false;
    } else if (typeof item !== "string") return false;
  }
  return true;
}

function isOverlayProgress(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (!isPlainObject(value)) return false;
  if (Object.keys(value).some((key) => key !== "current" && key !== "total"))
    return false;
  const { current, total } = value as {
    current?: unknown;
    total?: unknown;
  };
  return (
    Number.isInteger(current) &&
    (current as number) >= 0 &&
    Number.isInteger(total) &&
    (total as number) >= 1
  );
}

export function validatePublicApiOptions(name: string, value: unknown): void {
  const entry = publicApiEntry(name);
  if (!entry?.options) {
    throw new Error(`public API schema has no options for ${name}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(
      validationMessage(
        entry,
        `${displayName(name)} options must be an object`,
      ),
    );
  }
  for (const [key, optionValue] of Object.entries(value)) {
    const specification = entry.options[key];
    if (!specification) {
      throw new TypeError(
        validationMessage(
          entry,
          `${displayName(name)} received unknown option: ${key}`,
        ),
      );
    }
    if (optionValue === undefined) continue;
    try {
      validateOptionValue(displayName(name), key, optionValue, specification);
    } catch (error) {
      if (error instanceof TypeError) {
        throw new TypeError(validationMessage(entry, error.message), {
          cause: error,
        });
      }
      throw error;
    }
  }
}

function validationMessage(entry: PublicApiEntry, message: string): string {
  return `${message}. Expected: ${entry.signature}`;
}

function displayName(name: string): string {
  return name
    .replace(/^TaskSpace/, "task")
    .replace(/^Page/, "page")
    .replace(/^Download/, "download");
}

function validateOptionValue(
  apiName: string,
  optionName: string,
  value: unknown,
  specification: PublicApiOption,
): void {
  let valid = false;
  switch (specification.kind) {
    case "boolean":
      valid = typeof value === "boolean";
      break;
    case "clip":
      valid = isClip(value);
      break;
    case "finiteNumber":
      valid = typeof value === "number" && Number.isFinite(value);
      break;
    case "nonNegativeNumber":
      valid = typeof value === "number" && Number.isFinite(value) && value >= 0;
      break;
    case "nonEmptyString":
      valid = typeof value === "string" && value.length > 0;
      break;
    case "pageRetention":
      valid =
        value === "all" ||
        (Array.isArray(value) &&
          value.every((item) => typeof item === "string" && item.length > 0) &&
          new Set(value).size === value.length);
      break;
    case "settle":
      valid =
        value === true ||
        (isPlainObject(value) &&
          Object.keys(value).every(
            (key) => key === "quietMs" || key === "maxMs",
          ) &&
          Object.values(value).every(
            (item) => Number.isFinite(item) && (item as number) > 0,
          ));
      break;
    case "positiveInteger":
      valid = Number.isInteger(value) && (value as number) > 0;
      break;
    case "positiveNumber":
      valid = typeof value === "number" && Number.isFinite(value) && value > 0;
      break;
    case "positiveMilliseconds":
      valid = typeof value === "number" && Number.isFinite(value) && value > 0;
      break;
    case "string":
      valid = typeof value === "string";
      break;
    case "stringArray":
      valid =
        Array.isArray(value) &&
        value.every((item) => typeof item === "string" && item.length > 0);
      break;
    case "stringRecord":
      valid =
        isPlainObject(value) &&
        Object.values(value).every((item) => typeof item === "string");
      break;
    case "networkSince":
      valid =
        value === "last" ||
        (typeof value === "number" && Number.isFinite(value) && value >= 0);
      break;
    case "networkFilter":
      valid = isNetworkFilter(value);
      break;
    case "overlayProgress":
      valid = isOverlayProgress(value);
      break;
    case "quota":
      valid = isQuotaOption(value);
      break;
    case "screenshotMarks":
      valid = isScreenshotMarks(value);
      break;
    case "point":
      valid = isPoint(value);
      break;
    case "refTarget":
      valid =
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value));
      break;
    case "plainObject":
      valid = isPlainObject(value);
      break;
    case "booleanOrString":
      valid = typeof value === "boolean" || typeof value === "string";
      break;
    case "stringOrObject":
      valid =
        (typeof value === "string" && value.length > 0) || isPlainObject(value);
      break;
    case "abortSignal":
      valid = isAbortSignal(value);
      break;
  }
  if (!valid) {
    if (specification.kind === "positiveMilliseconds") {
      throw new TypeError(
        `${optionName} must be a positive number of milliseconds`,
      );
    }
    if (specification.kind === "nonNegativeNumber") {
      throw new TypeError(`${apiName} ${optionName} must be non-negative`);
    }
    if (specification.kind === "nonEmptyString") {
      throw new TypeError(
        `${apiName} ${optionName} must be a non-empty string`,
      );
    }
    if (specification.kind === "settle") {
      throw new TypeError(
        `${apiName} ${optionName} must be true or {quietMs,maxMs}`,
      );
    }
    if (specification.kind === "positiveInteger") {
      throw new TypeError(
        `${apiName} ${optionName} must be a positive integer`,
      );
    }
    if (specification.kind === "positiveNumber") {
      throw new TypeError(`${apiName} ${optionName} must be a positive number`);
    }
    if (specification.kind === "pageRetention") {
      throw new TypeError(
        `${apiName} ${optionName} must be "all" or an array of unique non-empty Page labels`,
      );
    }
    if (specification.kind === "networkSince") {
      throw new TypeError(
        `${apiName} ${optionName} must be "last" or a non-negative sequence number`,
      );
    }
    if (specification.kind === "screenshotMarks") {
      throw new TypeError(
        `${apiName} ${optionName} must be true/false or {refs: string[]}`,
      );
    }
    if (specification.kind === "quota") {
      throw new TypeError(
        `${apiName} ${optionName} must be an object of positive limits`,
      );
    }
    if (specification.kind === "networkFilter") {
      throw new TypeError(
        `${apiName} ${optionName} must be an object with urlIncludes, method, type, status, mime, id, includeNoise or currentDocument`,
      );
    }
    if (specification.kind === "stringRecord") {
      throw new TypeError(
        `${apiName} ${optionName} must be an object with string values`,
      );
    }
    if (specification.kind === "overlayProgress") {
      throw new TypeError(
        `${apiName} ${optionName} must be {current,total} integers or a non-empty string`,
      );
    }
    if (specification.kind === "abortSignal") {
      throw new TypeError(`${apiName} ${optionName} must be an AbortSignal`);
    }
    throw new TypeError(
      `${apiName} ${optionName} must be ${specification.kind}`,
    );
  }
  if (specification.values && !specification.values.includes(value as string)) {
    throw new TypeError(
      `${apiName} ${optionName} must be one of ${specification.values.join(", ")}`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function" &&
    typeof (value as AbortSignal).removeEventListener === "function"
  );
}

function isPoint(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    keys.includes("x") &&
    keys.includes("y") &&
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y)
  );
}

function isClip(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set(["x", "y", "width", "height", "scale"]);
  return (
    keys.every((key) => allowed.has(key)) &&
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y) &&
    typeof value.width === "number" &&
    Number.isFinite(value.width) &&
    value.width > 0 &&
    typeof value.height === "number" &&
    Number.isFinite(value.height) &&
    value.height > 0 &&
    (value.scale === undefined ||
      (typeof value.scale === "number" &&
        Number.isFinite(value.scale) &&
        value.scale > 0))
  );
}
