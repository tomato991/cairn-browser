# Changelog

Notable changes to this unofficial Linux port. The `.deb` and host versions use
`2.2.1-linux.N`; the package and Skill version stay `2.2.1` so they keep
matching the upstream harness API this port implements.

## 2.2.1-linux.3 — 2026-12-03

- Add structured locator fingerprints (`role`, name, landmark path, id/testid)
  with unique-only stale-ref self-healing; ambiguous matches return candidates
  instead of guessing.
- Recurse into out-of-process iframes (OOPIF) during snapshots, including nested
  frames; child refs carry their `frameId`.
- Compress text-only table rows, list items and definition lists into semantic
  lines; full table snapshots drop about 61% of tokens with refs preserved and
  legacy output unchanged.
- Add Chrome version policy (supported majors 140–170) and `ego-browser doctor`
  with `--json` and `--strict`.
- Add encrypted auth-state export/import (cookies, localStorage,
  sessionStorage, AES-GCM, `0600`).
- Add a minimal read-only agent overlay (`page.overlay()` / `page.clearOverlay()`).
- Add set-of-marks screenshot annotations (`screenshot({ marks: true })`).
- Fix per-profile cleanup and per-instance recovery after the host restarts.

## 2.2.1-linux.2

- Add snapshot modes (`full`, `interactive`, `text`), viewport-first capture and
  `maxTokens` with an explicit truncation notice.
- Add diff snapshots and stable page refs; navigation falls back to a full
  snapshot.
- Add settle detection, actionability checks and structured stale-ref reasons.
- Add network observation (`page.network()`, `page.responseBody()`) with query
  and header redaction.
- Add a dependency-free MCP stdio server with 11 browser tools.
- Add a crash supervisor: `kill -9` recovery for Chrome and the host restores
  spaces, tabs and active tab, and reports old refs as stale.
- Add isolation modes (shared, ephemeral, process-per-profile) with per-space
  queues, quotas, account locks and encrypted cookie bundles.
- Add the host-side policy engine: origin and action classes, confirm flow,
  credential references and taint tracking.
- Add the fixture benchmark harness with token and latency baselines.
- Security: default-deny for downloads, uploads, dialogs and permissions; JSONL
  audit log; private download directories.

## 2.2.1-linux.1

- First packaged Linux release: a persistent host that owns Chrome over
  `--remote-debugging-pipe`, task spaces, disabled-by-default headless mode,
  proxy detection, AX-tree snapshots and the `ego-browser` CLI
  (`nodejs`, `open`, `stop`, `skill`, `status`).
- Add `install-linux.sh`, the `.deb` builder and the desktop entry.
