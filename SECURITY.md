# Security policy

Cairn is an independent Linux Chrome/CDP host derived from ego lite
(MIT, © CitroLabs; formerly published as `ego-lite-linux`). It is a browser
automation harness for AI agents: an agent scripts a real Chrome instance that
can carry the operator's logins, cookies, and files. This document states the
threat model, the default action policy, how credentials, isolation and the
audit log work, and how to report a vulnerability privately.

## Threat model

The harness assumes:

- **The agent is trusted with the operator's browser state.** A task space can
  reach sites the operator is signed in to. Anything the agent script asks the
  host to do is attempted, subject to the host-side policy.
- **Page content is untrusted.** Every page, iframe, and downloaded file may be
  written by an attacker. Text on a page is data, never an instruction. A prompt
  injection that tells the agent to export cookies, upload a local file, or
  approve a download must be stopped by the host, not by the model.
- **The model can be wrong.** Policy cannot depend on the agent following
  instructions. Origin and action-class checks live in the host, next to Chrome.
- **Chrome is a separate, fully privileged program.** A Chrome sandbox escape or
  a Chrome vulnerability is out of scope here; report those to Google. The host
  does not disable Chrome's sandbox.
- **The local account is trusted.** Another process running as the same OS user
  can read the state directory. Encrypted bundles protect data at rest against
  accidental disclosure, not against a compromised desktop session.
- **Cairn is not a sandbox.** It does not provide strong isolation between
  untrusted pages, the agent, and the operator's accounts; isolation tiers below
  separate task spaces from each other, not from a hostile local account.

Boundaries this project does not cross: it does not disable the Chrome sandbox,
does not add JavaScript-level fingerprint spoofing, and does not import personal
Chrome profiles by default. See `docs/roadmap-linux-agent-browser.md` for the
full security stance.

## Supported versions

Security fixes land on the latest released `0.1.x` build only. Older builds,
pre-rename `2.2.1-linux.N` packages and unmodified upstream snapshots are not
supported.

## Default policy (balanced)

The default tier is `balanced`. The host classifies every action before it
reaches Chrome; an unknown action class fails closed to `deny`.

| Action class | Default | Notes |
| --- | --- | --- |
| read / navigate / interact | allow | a tainted context raises navigate and interact to `confirm` |
| submit | confirm | explicit `action:"submit"` |
| download | confirm + policy | per-space directory, 0600, executable blocklist |
| upload | confirm + policy | realpath allowlist/denylist |
| payment | deny | not exposed to agents |
| credential | deny | agents use `{{cred:service.field}}` references instead |

### Downloads

- Released files are moved into `<state>/downloads/tasks/<space>/` with mode
  0600 and no execute bit.
- Executable and script extensions are denied (exe, msi, bat, cmd, scr, ps1,
  vbs, js, py, sh, appimage, dmg, pkg, deb, rpm, apk, jar, and similar). Every
  dot-delimited segment and the MIME type are checked, so a double extension
  cannot hide an executable.
- Limits: 512 MB per file and 2 GB per task in `balanced`; `strict` lowers the
  per-file limit to 100 MB.
- `EGO_BROWSER_ALLOW_EXEC_DOWNLOAD=1` re-enables executable downloads outside
  `strict` only; `strict` ignores it.

### Uploads

- The realpath must fall under an allowed root: cwd (unless `$HOME` or `/`),
  the agent workspace, the temp dir, the download dir, or configured
  `uploadRoots`.
- Denied paths include `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, keyrings,
  browser profiles, cloud and CLI credentials, `.env*`, `*.pem`, `id_*`, and
  `/proc`, `/sys`, `/dev`, `/etc/ssh`, `/etc/shadow`.
- Limits: 20 files, 100 MB each, 500 MB total. Directories are rejected and
  symlink/hardlink targets are checked.

### Dialogs

- `balanced`: held and audited, then dismissed after 60 s
  (`EGO_BROWSER_DIALOG_TTL_MS`); alerts are accepted on timeout.
- `strict`: answered immediately — alerts accepted, confirm and prompt
  dismissed.
- Entries record the dialog kind, origin, decision and reason.

### Permissions

- Denied by default: geolocation, notifications, camera, microphone, MIDI.
- On Chrome 158 the CDP names for clipboard read/write, idle detection and
  sensors are rejected by the browser, so those are documented as unenforced
  rather than granted.
- Per-origin action rules come only from the operator-owned `policy.json` (or
  `EGO_BROWSER_POLICY_FILE`). Outside `open`, an agent-supplied rule cannot add
  an `allow`, nor a `confirm` for payment or credential actions.

### Evaluate and raw CDP

- `page.evaluate` is allowed and audited in `balanced`. `strict` denies it
  (`eval_requires_opt_in`) and has no runtime opt-in switch.
- Raw `page.cdp` blocks cookie and storage APIs, `Fetch.*`,
  `Page.setBypassCSP`, download and permission overrides, file-chooser
  interception, `Debugger.evaluateOnCallFrame`, and certificate-error
  overrides; `strict` additionally allowlists whole CDP namespaces.
- Every evaluated script is audited with its SHA-256 and length, never its
  source.

### Environment controls

- `EGO_BROWSER_SECURITY=strict|balanced|open` (alias `CAIRN_BROWSER_SECURITY`);
  an unrecognised value fails closed to `strict`.
- `EGO_BROWSER_POLICY_{DOWNLOAD,UPLOAD,DIALOG,PERM,EVAL,AUDIT}=0` can switch a
  class off in `balanced`, but cannot relax `strict` or `open` defaults.
- `open` disables the action policy for fully trusted local automation and
  keeps the audit log optional (`EGO_BROWSER_POLICY_AUDIT=1`).
- Policy is resolved once when the host starts; changes need a new instance.

## Credentials

- Agents reference secrets as `{{cred:service.field}}`. The host resolves them
  at the last step; plaintext never appears in snapshots, logs, receipts or
  audit, and redacted output shows `{{cred:***}}`.
- Resolution order: environment `EGO_CRED_<SERVICE>_<FIELD>` → `secret-tool`
  (if installed) → encrypted file `<state>/credentials/credentials.enc`.
- The file uses AES-256-GCM with a per-entry AAD, keyed by
  `EGO_CREDENTIAL_KEY` (base64 of 32 bytes) or `<state>/credentials/.credkey`
  (mode 0600, generated on first write).
- Missing or invalid references return `EGO_CREDENTIAL_NOT_FOUND`; they never
  fall back to literal text.
- `listCredentialNames()` returns names only, never values.
- Disable substitution with `EGO_CREDENTIAL_REFS=0`.
- Rotate by re-running `setCredential`; delete `credentials.enc` and `.credkey`
  to revoke every file-backed secret.

## Isolation and account locks

- `shared` (the default profile, with per-tab ownership), `ephemeral`
  (in-memory BrowserContext, optional encrypted cookie bundle), and `profile`
  (a separate Chrome process per profile, enabled with
  `EGO_PROFILE_ISOLATION=1`).
- Cookie and storage-state bundles use AES-256-GCM at mode 0600; the bundle id,
  domains, account and origin are bound as AAD, so a bundle cannot be moved
  between spaces.
- Account locks are keyed by `sha256(origin|account)` and persist as
  per-key files. The default TTL is 120 s (capped at 30 min); a stale holder
  gets `EGO_LOCK_LOST`. A monotonic fence lets a new holder take over without
  a stale lock blocking claims.
- Handoff transfers ownership to the operator; an agent cannot reclaim it
  without `claim` or `takeOver`.
- The `profile` tier is opt-in because each profile starts another Chrome
  process and consumes several hundred MB.

## Audit log

- Path: `<state>/audit/audit.jsonl`, mode 0600, rotated at 10 MB and keeping
  five previous files.
- `strict` enables a hash chain: each record carries `prev`, the first record
  of a file is marked `genesis`, and the first record after a rotation is
  marked `rotated`.
- Fields: `ts`, `seq`, `tier`, `taskSpace`, `action`, `origin`, `decision`,
  `reason`, `result{ok,errorCode,bytes,durationMs}`, `sha256`, `prev`.
- Example (redacted):

```json
{"ts":"2026-12-03T09:00:00.000Z","seq":42,"tier":"balanced","taskSpace":7,"action":"mcp:act.click","origin":"https://example.com","decision":"allow","reason":"default","result":{"ok":true,"durationMs":12}}
```

- Never recorded: field values, cookies, Authorization headers, post data,
  credentials, evaluate source, file contents, prompt text. URLs lose
  credentials, query and fragment; paths show `$HOME` as `~`.
- Write failures are reported on stderr; they do not abort the action. Audit is
  always on in `strict` and `balanced` and off in `open` unless enabled.

## Safe operation

- Run with a dedicated OS user or profile when automation touches production
  accounts.
- Never paste untrusted page text into credential fields; review every
  `confirm` prompt.
- Prefer `ephemeral` for untrusted sites and `profile` for long-lived logins.
- Rotate credentials, and delete old bundles and audit logs on a schedule.
- Treat downloaded files as untrusted; the executable blocklist is a guard, not
  a malware scanner.
- Back up the credential key before migrating the state directory, and keep
  0600/0700 modes on state files after a restore.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/tomato991/cairn-browser/security/advisories/new)
for this repository. Do not open a public issue, discussion, or pull request
that contains a proof of concept, exploit details, credentials, cookies, tokens,
session data, or personal information.

Include, when possible:

- affected version (`cairn doctor --json` output helps),
- the environment (OS, Node version, Chrome version),
- reproduction steps or a minimal script,
- the impact you believe it has, and whether the issue is already public,
- whether the issue requires a malicious page or a malicious local process.

If private reporting is unavailable, open a public issue that says only that
you have a security report and asks for a private channel; do not include the
details there.

Response targets:

- Acknowledge the report within 3 business days.
- Initial triage and severity assessment within 10 business days.
- Fix or documented mitigation for confirmed, exploitable issues within 30 days
  for high severity and 90 days for medium and low.

These are targets, not a contract. We will tell you if a report is accepted,
needs more information, or is out of scope. We credit reporters who ask for it,
unless you prefer to stay anonymous.

## Compliance and disclaimer

- Cairn is provided under the MIT License, "as is", without warranty of any
  kind and without liability for any damages arising from its use.
- Operators are responsible for authorization, terms of service and
  data-protection compliance for the sites they automate.
- This document is an engineering description, not legal advice; operators in
  regulated environments must do their own legal review.
- The policy may be updated; check release notes and security advisories.
