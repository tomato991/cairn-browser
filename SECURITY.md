# Security policy

Cairn is an independent Linux Chrome/CDP host derived from ego lite
(MIT, © CitroLabs; formerly published as `ego-lite-linux`). It is a browser
automation harness for AI agents: an agent scripts a real Chrome instance that
can carry the operator's logins, cookies, and files. This document states the
threat model, the supported versions, and how to report a vulnerability
privately.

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
  a Chrome vulnerability is out of scope here; report those to Google.
- **The local account is trusted.** Another process running as the same OS user
  can read the state directory. Encrypted bundles protect data at rest against
  accidental disclosure, not against a compromised desktop session.

Boundaries this project does not cross: it does not disable the Chrome sandbox,
does not add JavaScript-level fingerprint spoofing, and does not import personal
Chrome profiles by default. See `docs/roadmap-linux-agent-browser.md` for the
full security stance.

## Supported versions

Security fixes land on the latest released `0.1.x` build only. Older builds,
pre-rename `2.2.1-linux.N` packages and unmodified upstream snapshots are not
supported.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/tomato991/cairn-browser/security/advisories/new)
for this repository. Do not open a public issue, discussion, or pull request
that contains a proof of concept, exploit details, credentials, cookies, tokens,
session data, or personal information.

Include, when possible:

- affected version (`cairn doctor --json` output helps),
- the environment (OS, Node version, Chrome version),
- reproduction steps or a minimal script,
- the impact you believe it has, and whether the issue is already public.

If private reporting is unavailable, open a public issue that says only that
you have a security report and asks for a private channel; do not include the
details there.

## Response targets

- Acknowledge the report within 3 business days.
- Initial triage and severity assessment within 10 business days.
- Fix or documented mitigation for confirmed, exploitable issues within 30 days
  for high severity and 90 days for medium and low.

These are targets, not a contract. We will tell you if a report is accepted,
needs more information, or is out of scope.

## Out of scope

- Vulnerabilities in the closed-source ego lite application, or in the upstream
  `citrolabs/ego-lite` repository: report those upstream.
- Vulnerabilities in Chrome or Chromium: report those to Google.
- Missing hardening that requires a rooted OS account, physical access, or an
  already-compromised user session.
- Findings that only restate the documented limitations (same-process iframe
  coverage, approximate marked-screenshot offsets, open TODOs in the roadmap).

We will credit reporters who ask for it, unless you prefer to stay anonymous.
