---
version: "3.2.0"
date: "2026-12-24"
---

Linux and macOS Chrome/CDP host. New `taskSpace()` calls create isolated
`ephemeral` contexts by default (no personal logins copied implicitly);
`CAIRN_PROFILE_ISOLATION=1` enables separate Chrome data directories per named
profile and does not change default `ephemeral` session isolation. On macOS
when `Cairn.app` is running (Borrowed Dock mode, `ownedProcess: false`),
user-opened windows appear in `listTaskSpaces()` with `ownership: "user"`;
claim one with `claimTaskSpace(id)` only after explicit user approval to
operate its existing logged-in tabs. On Borrowed Dock mode, `cairn stop`
detaches the host without closing `Cairn.app` or user tabs.
Update checks (`cairn check-update [--json] [--refresh]`) are read-only and
cached for 24h; downloading, installing, updating Skill, or restarting the
browser always requires explicit human confirmation.
Tasks last until host exit/restart, build/configuration change or 30 minutes idle.
Handoff and retaining tabs on finish require a display; on owned Linux Chrome,
`cairn stop` discards contexts. Snapshots cover the main document; native
permission prompts are unsupported.
Setup and environment options: `references/install-linux.md` or
`references/install-macos.md` in the entry Skill.

# Cairn

Call `help()` or `help("page.click")` to print signatures and uncommon options
of APIs named below; it prints by itself, so do not wrap it in `console.log`.
For install or connection problems, follow `references/install.md` in this
Skill directory.

## Run browser scripts

Pass the script to `cairn nodejs`.

<!-- platform: windows -->

Heredoc exists only in Bash/Zsh, so the form depends on your shell.

### Bash, Zsh, Git Bash

<!-- /platform -->

```bash
cairn nodejs <<'EOF'
const task = await taskSpace("inspect example page");
const page = task.page("p1");
await page.goto("https://example.com");

console.log({ taskSpaceId: task.spaceId, page: page.label });
console.log(await page.snapshot());
EOF
```

When a sandbox blocks heredoc input, use `cairn nodejs -e '<code>'`
instead. Use single quotes around the code and double quotes for JavaScript
strings; single quotes within the code require shell quoting.

<!-- platform: windows -->

### PowerShell

PowerShell has no heredoc, and Windows PowerShell 5.1 strips double quotes from
native-program arguments, which splits the script. Never pass a multi-line or
double-quoted script to `-e`. Write a UTF-8 `.mjs` file and evaluate this
one-line entry point:

```powershell
cairn nodejs -e "await import('file:///C:/Users/<name>/cairn/task.mjs')"
```

The module gets the same helpers and `console` as an inline script, so put the
whole task in the file. Use forward slashes in the URL, and keep non-ASCII text
such as Chinese in the file, never in `-e`.

Do not pipe the file with `Get-Content`: 5.1 corrupts non-ASCII text and
truncates strings. PowerShell has no `<` redirection either.

### cmd

cmd has no heredoc but supports input redirection:

```bat
cairn nodejs < C:\Users\<name>\cairn\task.mjs
```

### Later rounds with a script file

Each run is a new process, so write a new, complete file per round
(`round-01.mjs`, `round-02.mjs`, ...); editing the previous one replays old
steps. Keep one goal's files in a new directory named for the goal and time,
such as `C:/Users/<name>/cairn/laptop-prices-20260922-1405/`, and only run files
written in this conversation. Create files with your file tool: PowerShell
`Set-Content`, `Out-File`, and `>` write ANSI or UTF-16 on 5.1.

### When the script fails to parse

`SyntaxError: await is only valid in async functions and the top level bodies of
modules` almost always means the shell damaged the script; top-level `await` is
supported. Do not wrap the code in an async IIFE, open a new task space, or
resend the command. Switch to the `.mjs` file form.

<!-- /platform -->

The script runs in Node.js, not the Page: browser helpers belong in the
script, Page globals such as `window` and `document` do not. Put browser-side
JavaScript in `page.evaluate()`; do not import Playwright or launch another
browser.

The runtime uses ESM; load local files with dynamic imports such as
`await import("node:fs/promises")` and absolute paths. The script does not
inherit your shell environment, so write every input into it.

The API is not Playwright, even where names and options look similar. Use only
the TaskSpace, Page, FileChooser, mouse, and keyboard APIs listed here. Do not
infer methods such as `locator()`, `getByRole()`, `context()`, `expect()`, or
`route()`. When the listed API does not cover an operation, use
`page.evaluate()` or `page.cdp()` instead of guessing another method.

Only these pointer actions accept an optional `label` option: `click()`,
`dblclick()`, `hover()`, `dragAndDrop()`, `mouse.click()`, `mouse.move()`, and
`mouse.wheel()`. Pass a concise 3-6 word description to keep the action text
next to the visible agent cursor in sync with the action. Other methods, such
as `fill()`, `press()`, `focus()`, `selectOption()`, `waitForSelector()`,
`keyboard.*()`, `mouse.down()`, and `mouse.up()`, reject a `label` option.
The `label` in `selectOption(selector, { label })` is different: it selects the
option whose visible text matches.

When the user explicitly asks for Cairn, start with a real browser command
and diagnose the CLI or installation only if it fails.

## Spaces, rounds, and pages

- One user goal keeps one TaskSpace across your replies while that space
  exists. Use multiple spaces only when the user explicitly requests them.
- Start and end each reply's browser work as described in "Starting and
  ending a reply" below. Task space names are unique; prefer the numeric id
  once you have it.
- Never use a new TaskSpace to recover from a stuck, blocked, timed-out, or
  unexpected Page. Recover within the existing space; if it cannot continue,
  stop and ask the user.
- Every invocation starts a new Node.js process. Task spaces, tabs, and Page labels
  persist; JavaScript variables do not.
- A new task space starts with Page `p1`; navigate it instead of opening
  another Page.
- Reuse a Page with `goto()` instead of opening a new Page for every URL.
- All time values are milliseconds.

Do not inspect or select profiles unless the user explicitly requests a
particular Cairn profile. A `profileId` applies only when creating a space;
use `help("profiles")` for the exact workflow.

Supported TaskSpace API:

- State: `spaceId`, `name`, `ownership`, `page(label)`, `userPage()`
- Pages: `await task.pages()`, `await task.tabs()`, `newPage()`,
  `adopt(page, { as? })`, `release(label)`
- Control: `waitForControl(options)`, `handOff()`, `finish({ keep })`
- Advanced: `cdp(method, params, options)`

Pages receive permanent labels such as `p1`, `p2`, and `p3`. Prefer these labels
to custom `{ as }` values. Reuse or close Pages as the task proceeds; the runtime
reports the configured Page budget when it is reached.

`task.page(label)` only refers to a Page that already exists; it never creates
one, and its handle is always truthy, so `task.page("p2") || await task.newPage()`
and `if (!page)` do not detect a missing label. Use labels printed by earlier
output or by `await task.pages()`. When multiple Pages must stay open, call
`await task.newPage()` for another blank Page and navigate it with `goto()`.

`await task.pages()` returns managed Pages. `await task.tabs()` returns every tab in the
space as `{ label?, page, targetId, title, url, active, openedBy }`. A tab
without a label is unmanaged; adopt it before operating:

```js
const active = (await task.tabs()).find((item) => item.active);
if (active && !active.label) {
  const page = await task.adopt(active.page);
  console.log({ page: page.label, url: await page.url() });
}
```

`release(label)` returns an unknown-origin Page to the user without closing its
tab. Close Agent-created Pages with `page.close()`. Treat `openedBy: "unknown"`
as user-owned when deciding whether a Page may be closed.

## Page operations

Page API:

- State and observation: `label`, `spaceId`, `openedBy`, `targetId`, `url()`,
  `title()`, `info()`, `snapshot()`, `prewarm()`, `screenshot({marks?})`,
  `overlay({text?,state?,actions?,progress?})`, `clearOverlay()`, `network()`,
  `responseBody()`, `waitForNetworkResponse(pattern, options?)`
- Navigation and waits: `goto()`, `reload()`, `waitForURL()`,
  `waitForEvent()`, `waitForSelector()`, `waitForLoadState()`,
  `waitForFunction()`, `waitForTimeout()`
- Elements: `click()`, `dblclick()`, `hover()`, `dragAndDrop()`, `fill()`,
  `selectOption()`, `focus()`, `press()`, `type()`, `batch()`,
  `setInputFiles()`, `waitForFileChooser()`, `close()`
- Dialogs: `acceptDialog(promptText?)`, `dismissDialog()`
- Pointer: `mouse.click()`, `move()`, `down()`, `up()`, `wheel()`
- Keyboard: `keyboard.down()`, `up()`, `press()`, `type()`, `insertText()`,
  `paste()`
- Page code and protocols: `evaluate(fnOrString, argument)`,
  `fetch(url, options)`, `cdp(method, params, options)`, `events()`

`page.evaluate()` callbacks run only inside the Page; they cannot read variables
or Node.js modules from the surrounding script. Define browser-side helpers
inside the callback or pass one JSON-serializable value as its second argument.

## Agent-OS Super-Tools (v0.4.0)

Prefer Agent-OS tools over manual `snapshot()` + `click()`/`fill()` loops:

- `page.sense({ profile?, autoDismiss? })`: single-pass perception returning archetype, obstacles, forms, APIs, safety warnings (prompt injection, human gates), and a bounded digest (`lite` ~450, `balanced` ~1200, `pro` ~3000 tokens).
- `page.extract({ mode?, fields?, paginate? })`: API-first, JSON-LD, table, card, or clean article extraction with pagination and deduplication.
- `page.discoverApis()` / `page.queryApi({ pattern, pick?, where?, limit? })`: rank and slice SPA JSON responses without analytics noise.
- `page.smartFill({ data, submit?, autoDismiss?, verify? })` and `page.act({ intent, autoDismiss?, verify? })`: clear safe overlays, fuzzy-match fields, and verify post-conditions.
- `page.runPlaybook({ id, params? })`, `task.parallel({ urls, mode? })`, and `page.diagnose()`: replay compiled flows, run bounded parallel URL reads, and catch stuck loops or human gates (`handoff`).

### Network-first extraction

Read the JSON the page fetched instead of scraping the DOM. Arm the wait
before the triggering action; it polls XHR/fetch every 100ms, returning
`{entry, text, json?}`:

```js
const pending = page.waitForNetworkResponse("/api/items");
await page.click("button[type=submit]");
const { json } = await pending;
```

`extract` (default true) parses JSON bodies; otherwise only untrusted
`text`. A miss throws `EGO_NETWORK_TIMEOUT`.

`goto()` and `reload()` stop a navigation that has not committed by their
timeout, keeping the Page usable on its previous document; retry with a longer
timeout. Other calls on a Page with a pending navigation (after a link click)
wait one bounded period, then fail with `EGO_PAGE_UNRESPONSIVE` and stop it;
the error names the document shown and how to load the pending one. `evaluate()`
reports `EGO_PAGE_EVALUATION_TIMED_OUT` with `stopped` set.

Collect only the state needed for the next action: use a snapshot for DOM/locators, a screenshot for visual confirmation (not both by default). Inspect before retrying a failed action, and stop once the requested result is visible.

### Semantic pages: snapshot and selectors

Prefer snapshots and semantic selectors on ordinary DOM pages; use screenshots and coordinates only when DOM semantics are missing.

Take a snapshot before choosing an unfamiliar target. Batch consecutive actions in one script invocation, then wait and print one final snapshot so the next round can act immediately.

Use `waitForURL()`, `waitForSelector()`, or `waitForFunction()` instead of fixed sleeps. Call `page.prewarm()` before the first action on a new Page to warm the accessibility tree and diff baseline without throwing.
`page.snapshot()` covers the viewport; use `{ scope: "full_page" }` or scroll when `[more content below the viewport: ...]` appears. Reuse an iframe ref for subtree snapshots:

```js
console.log(await page.snapshot({ scope: "subtree", root: "@12" }));
```

`diff:true` (or `CAIRN_ACTION_DIFF=1`) attaches `{diff,diffText}` to receipts; `batch(steps)` runs ordered steps; `snapshot({budgetKb})` maps KB to tokens unless `maxTokens` is set.

`waitForLoadState()` defaults to `load`. `waitForFunction()` takes `(fn, arg, opts)` and returns `true`:

```js
await page.waitForFunction(() => window.ready, undefined, { timeout: 5000 });
```

```js
// Act using prior refs, verify, and snapshot once at the end.
const page = task.page("p1");
await page.fill("@21", "user@example.com");
await page.click("loc=role:button[name='Sign in']");
await page.waitForSelector("loc=css:#account-home", { state: "visible" });
console.log(await page.snapshot());
```

Element actions accept:

- snapshot refs such as `@21` or `ref=21`
- `text=...` for page content
- `loc=css:`, `loc=role:`, and `loc=href:` locators
- `xpath=...`
- raw CSS selectors

Selector actions require exactly one match. Unquoted text normalizes whitespace,
ignores case, and matches a substring; quoted text such as
`text="Save changes"` is exact and case-sensitive.

A small Playwright-compatible selector subset is also accepted: `css=...`,
terminal `:has-text("...")` and `:text-is("...")`, `>> nth=N` after a CSS,
text, or href selector (`N` is `-1` or non-negative), plus
`loc=role:...[name*="..."]` for accessible-name substrings. Other Playwright
selector syntax is not supported.

When a selector identifies a wrapper, `focus()` and `press()` may use its
interactive ancestor or unique editable descendant; `fill()` and
`setInputFiles()` only continue to a unique compatible control.

`click()`, `fill()`, `hover()`, and `dragAndDrop()` auto-scroll their target into view; do not pre-scroll solely to make a DOM target actionable.

Snapshot node names are accessibility roles; after DOM changes, take a new snapshot. CSS searches nested open shadow roots, and actions prefer the top document before frames; multiple actionable matches are ambiguous.

Select options by value, visible label, or zero-based index. A string matches
either value or label; pass an array for a multiple select:

```js
await page.selectOption("select[name=month]", { label: "October" });
```

Pass `null` or `[]` to clear the current selection.

### Visual pages: screenshot, mouse, and keyboard

Use a screenshot with mouse and keyboard operations for canvas, rich-text,
spreadsheets, maps, and other interfaces that lack useful DOM semantics:

```js
const path = await page.screenshot({ path: "/absolute/path/before.png" });
await page.mouse.click(420, 260, { label: "open spreadsheet cell" });
await page.mouse.wheel(0, 600, { label: "scroll project board" });
await page.keyboard.paste("hello\tworld");
console.log({ screenshot: path });
```

`path` must be absolute; relative paths are rejected. Omit `path` to write
into the system temporary directory and use the returned file path.

<!-- platform: windows -->

Use forward slashes in Windows paths, such as
`C:/Users/<name>/ego-shots/before.png`: backslashes are JavaScript string
escapes.

<!-- /platform -->

Inspect the screenshot with an image-viewing tool. Coordinates use CSS pixels;
keyboard names and `+`-separated chords follow Playwright syntax. Use
`ControlOrMeta` for portable shortcuts and verify the resulting page state.
`mouse.wheel()` performs a short wheel-input motion at the current mouse
position and resolves when that motion completes. In each script invocation, move or
click over the intended scrollable area before using it.

On macOS and Windows, `keyboard.paste()` sends the native paste shortcut and
then restores the user's clipboard. Pass `{ text, html }` when a rich editor
needs structured clipboard content; `text` is the plain-text fallback. On other
platforms, use `keyboard.insertText()` for plain text.

For rich-text editors and editable grids, validate a small edit before repeating
it at scale. Canvas-backed editors may not expose visible content through DOM
text or selectors; verify those results with a screenshot or an
application-specific visible state.

`page.screenshot()` can sometimes fail after about 15s with
`EGO_PAGE_UNRESPONSIVE` on `Page.captureScreenshot`, even if `page.evaluate()`
still works. Retry at most once. For a canvas, read its pixels through
`page.evaluate()` with `canvas.toDataURL("image/png")` (tainted canvases throw;
WebGL may read blank).

### Page JavaScript and CDP

Use `page.evaluate()` for bulk extraction or complex in-page work. It returns a
JSON-serializable value:

```js
const rows = await page.evaluate(
  ({ selector, limit }) =>
    [...document.querySelectorAll(selector)].slice(0, limit).map((node) => ({
      text: node.textContent?.trim(),
      href: node.querySelector("a")?.href,
    })),
  { selector: "article", limit: 20 },
);
```

`page.evaluate()` has no timeout option. Keep long work in bounded calls; on a
safety timeout, use `executionStopped` and `mayHaveLateEffects` to decide
whether an unsafe follow-up requires reloading or closing the Page first.

Use documented Page methods first. If a wrapper is missing or does not work
reliably on the current page, use `page.cdp()` as a lower-level path for
diagnosis or control. It accepts Page, Runtime, DOM, Network, Input, and similar
commands; use `task.cdp()` for Target and Browser commands. Both reject a misplaced
`sessionId` in params. Raw CDP invalidates refs. Do not persist `page.targetId`
across rounds.

## Action receipts, popups, and dialogs

When an action is expected to open a new Page, start the wait before the action:

```js
const popupPromise = page.waitForEvent("popup");
await page.click('a[target="_blank"]');
const popupPage = await popupPromise;
await popupPage.waitForLoadState();
```

High-level actions also report immediately observed popups in `receipt.popups`
as `{ label, targetId }`. Resolve the Page with
`task.page(receipt.popups[0].label)` and continue there; wait for its URL when
the destination matters.

Page sessions hide page console messages from CDP so sites cannot detect the
automation. To read `Runtime.consoleAPICalled` while debugging, first call
`await page.cdp("egoAutomated.disable")`, then `page.cdp("Runtime.enable")`.
Sites can detect CDP again while it is off.

A synchronous JavaScript dialog may appear as `receipt.dialog` or in
`page.info()`. Handle it before continuing:

```js
await page.acceptDialog("prompt response");
// Or: await page.dismissDialog();
```

A receipt describes only the dispatched action and immediate popup or dialog
observations; it does not verify the resulting application state.

## Files and requests

Set an existing file input with absolute paths:

```js
await page.setInputFiles("input[type=file]", ["/absolute/path/report.pdf"]);
```

If a click creates the file input, start waiting before the click:

```js
const chooserPromise = page.waitForFileChooser({ timeout: 10_000 });
await page.click("button.upload");
const chooser = await chooserPromise;
const result = await chooser.setFiles("/absolute/path/report.pdf");
```

An upload-triggered JavaScript dialog may be returned as `result.dialog`; when
present, handle it with the dialog methods above.

For a browser download, arm the event before the triggering action and save the
returned artifact to an absolute path in the same script:

```js
const downloadPromise = page.waitForEvent("download", { timeout: 30_000 });
await page.click("button.download");
const download = await downloadPromise;
console.log({
  url: download.url(),
  suggestedFilename: download.suggestedFilename(),
});
await download.saveAs("/absolute/path/report.pdf");
```

`download.saveAs()` waits for completion and creates missing parent
directories. `download.path()` returns the round-local temporary file;
`failure()`, `cancel()`, and `delete()` manage its lifecycle. Temporary download
files are removed when the SDK round is disposed, so call `saveAs()` before the
script ends. Do not set a download directory with raw CDP; the download wait
manages the browser's single shared download setting.

`page.fetch()` runs `window.fetch()` in the Page: relative URLs, cookies, and
service workers use that Page, and browser CORS still applies. It returns
`{ ok, status, statusText, url, headers, body }`:

```js
const response = await page.fetch("/api/items", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ limit: 20 }),
  timeout: 10_000,
});
```

Save binary responses without converting them to text:

```js
await page.fetch("/image.png", { saveAs: "/absolute/path/image.png" });
```

Use standard Node.js `fetch()` for background requests that do not need Page
browser semantics.

## Starting and ending a reply

Begin the first script of each reply by choosing the space. A new goal gets a
new space. A user message that continues an earlier goal, such as a further
question, a correction, or a request to continue, continues in that goal's
space if it still exists, whatever state your last reply left it in:

```js
const SPACE_ID = 7; // printed by your last reply about this goal; null for a new goal
const entry =
  SPACE_ID === null
    ? undefined
    : (await listTaskSpaces()).find((s) => s.id === SPACE_ID);
const task = !entry
  ? await taskSpace("descriptive goal name") // new goal, or the earlier space was closed
  : entry.ownership === "user"
    ? await claimTaskSpace(SPACE_ID) // you finished it with kept Pages
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(SPACE_ID) // control is with the user
      : await taskSpace(SPACE_ID); // still in your control
// After a claim, no tab has a label yet: adopt the tab you kept.
const page =
  (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));
console.log({
  taskSpaceId: task.spaceId,
  page: page.label,
  tabs: await task.tabs(),
});
```

`finish()` ends all Page labels, kept Pages included. Until you claim a space
you finished with kept Pages, neither `taskSpace()` nor `takeOverTaskSpace()`
can resume it. After the claim, adopt each tab you kept and use the label
`adopt()` returns.

End each reply's browser work with one `finish()` in a separate last script,
run after earlier output has shown that the request is done, and wait for it
before you report. A space finished too early must not take more work in this
reply:

```js
const task = await taskSpace(7); // the taskSpaceId printed earlier in this reply
// Default: close the space, including tabs you kept in an earlier reply.
await task.finish({ keep: [] });

// Exception, instead of the default: keep only the result Page for the user.
await task.finish({ keep: ["p2"] });
```

Keeping Pages is a rare exception: retain only necessary Pages when the user
explicitly asks, or when the result must remain in the browser for the user to
view or continue working with. Pages merely visited, search results, and
intermediate steps do not need to remain open.

After `finish()`, do not operate any Page in the same script.

## User control

Stop when the user takes control or the space is inactive or unassigned. Do not
retry or route around the stop. Permission prompts, device choosers, and
other browser-owned prompts require the user to handle them.

When the user must act in the browser (login without credentials the user gave,
CAPTCHA or human verification, 2FA, or other manual step), call
`await task.handOff()`, end the round, and explain what they should do. Do not
guess credentials or work around it silently.
After the user confirms, resume the same space:

```js
const task = await takeOverTaskSpace(7);
const userPage = task.userPage();
```

Adopt `userPage` if it is unmanaged. Use `waitForControl()` only when the current
script must wait in place.

Claim any other user-owned or inactive space only when the user explicitly
asks; the space you finished for the current goal is claimed as in "Starting
and ending a reply".

User-created and unknown-origin tabs are protected; if any remain, `keep: []`
does not close the whole space, and the script output says so. Tabs you kept in
an earlier reply stay yours after a claim and do not block closing. The blank
tab that `page.close()` leaves when it closes the last Page is SDK-owned and
never blocks closing. Do not close unwanted Pages one by one at completion; list
the Pages to keep instead. Do not call `finish()` when the task stops for user
control or an error.

If the final output contains `[cairn:notice]`, finish the current browser
task, tell the user a Cairn update is available, and run
`cairn upgrade` only with their approval. Run `cairn skill` again
after the upgrade.

## Clearing cookies, cache, and storage

Before clearing any cookie, cache, or storage, read
`references/clearing-state.md` in the `cairn-browser` Skill directory. Some clears
reach the whole browser profile.
