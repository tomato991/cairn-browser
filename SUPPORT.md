# Support

Cairn is an independent Linux Chrome/CDP host derived from ego lite
(MIT, © CitroLabs). Support happens in the open, on a best-effort basis, in
English or Chinese.

## Where to ask

| Need | Where |
| --- | --- |
| A question, setup help, or an idea to discuss | [Discussions](https://github.com/tomato991/cairn-browser/discussions) |
| A reproducible bug in Cairn | [Bug report](https://github.com/tomato991/cairn-browser/issues/new?template=bug_report.md) |
| A feature request | [Feature request](https://github.com/tomato991/cairn-browser/issues/new?template=feature_request.md) |
| A security vulnerability | [Private advisory](https://github.com/tomato991/cairn-browser/security/advisories/new) — never a public issue |

## Before opening an issue

- Read the [README](README.md), especially "Known limitations" and
  "Compatibility with the upstream API".
- Run `cairn doctor --json` and include the output. Remove anything you
  consider private before posting.
- Check that the problem is in Cairn. Problems with the ego lite desktop app,
  its native bindings or its installers belong upstream at
  [citrolabs/ego-lite](https://github.com/citrolabs/ego-lite/issues).
- Search existing issues and discussions first.

Never include cookies, tokens, session data, credentials, private URLs or full
page dumps in a public issue. Reduce the reproduction to a fixture or a public
page when you can.

## What to include in a bug report

- the version (`0.1.0`) and how it was installed (checkout or `.deb`),
- OS and distro, Node version, Chrome version,
- the script you ran, minimized,
- the expected and actual behavior, with the exact error text,
- whether headless or headed, and any relevant `EGO_*` variables (without
  secrets).

## What is not supported

- macOS and Windows: use the upstream project.
- Modifying the host to disable the Chrome sandbox or the action policy.
- Private forks and local patches; reproduce against this repository's latest
  branch first.

The pre-rename repository was `tomato991/ego-lite-linux`; GitHub redirects its
URLs to `tomato991/cairn-browser`.

There is no guaranteed response time. Security reports follow the targets in
[SECURITY.md](SECURITY.md).
