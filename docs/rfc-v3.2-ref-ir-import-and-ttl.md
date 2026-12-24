# RFC v3.2.0: Semantic Ref v2, Data-Only IR Preflight, Safe Bookmark Import, Idle-TTL Protection & 3-Arm Eval

**Status:** `IMPLEMENTED (PENDING_UBUNTU_NODE22_CI)` | **Branch:** `upgrade/v3.2.0` | **Baseline:** `main @ 3a1dbbf` (`v3.1.0`) | **Date:** 2026-12-24
**Design Review:** Dot Astra 6.3 (`effort=ultra`) + Kiro CLI (`sonnet`/`high` edge-case check)
**Core Invariant:** `package/cairn` stays strictly at **1** runtime dependency (`acorn`); `0` emojis; `0` host absolute paths; `0` CAPTCHA bypass; `0` automatic download/install.

---

## 1. Scope & Priority Order

| Slice | Track | Path | Purpose |
| :--- | :--- | :--- | :--- |
| **A** | `v2.2-G1` (P0) | `package/cairn/src/refs/semantic-match.ts` + `linux/stale-heal.ts` hook | Semantic Ref v2 unique-only rebinding; zero top-1 guessing, zero v1 fallback after v2 rejection |
| **B** | `v2.2-G2` (P0) | `package/cairn/src/worker/preflight.ts` | `acorn` pure data-expression parser -> recursively frozen null-prototype IR with overflow-safe budgets (`node:vm` untrusted) |
| **C** | `ego lite` UX gap (P1) | `package/cairn/src/import-profile.ts` + `cairn import` in `run.ts` | Dry-run-default Chromium Bookmarks JSON / Netscape HTML importer (`0600` atomic commit, zero Cookies/Login Data access) |
| **D** | `v2.2-G3` + TTL (P1) | `package/cairn/src/linux/isolation-budget.ts` + `task-spaces.ts` | Honest OS isolation capability probe (`ENFORCED | UNSUPPORTED | DENIED`) + 30-min monotonic idle-TTL guard protecting user/lease/draft/unknown tabs |
| **E** | `v2.2-G3` (P1) | `package/cairn/eval/playbook-replay-3arm.mjs` | Offline 3-arm paired eval (`full-context`, `restricted-observation`, `no-query`), ITT `tokens/success`, zero unauthorized actions |
| **F** | Routing & Docs (P2) | `docs/`, `CHANGELOG.md`, version manifests | 4-layer tool routing rule (`CLI -> built-in browser -> Cairn -> CUA`) + draft-box-only safety policy + `v3.2.0` lockstep |

Explicitly deferred to `v3.2.1+`: additional bookmark formats, active aggressive idle tab termination by default, OS-level full VM runner (use `trycua/cua` / external VM).

---

## 2. Fail-Closed Contracts

1. **Semantic Ref v2 (`semantic-match.ts`)**:
   - Hard-scopes candidates by normalized `origin`, `frameId`, and `documentId` (rejects `frameProvenance === "unknown"`).
   - High-impact targets (`highImpact: true`, or payment/publish/delete actions) return `denied` rather than auto-rebinding.
   - `unique` requires exact count `=== 1` across `role`, `name`, `states`, `interactive`, `ancestorFingerprint`, and `contextFingerprint`. Ambiguous returns sorted candidate IDs; never mutates DOM; never falls back to v1 after v2 rejects.
2. **Data-Only IR Preflight (`preflight.ts`)**:
   - Parses with `acorn` (`ecmaVersion: "latest"`, `sourceType: "module"`) requiring exactly **one** `ExpressionStatement`.
   - Allows ONLY: `ObjectExpression` (non-computed non-proto non-duplicate literal keys, `kind === "init"`), `ArrayExpression` (no holes, no spread), `Literal` (boolean/null/string/finite number; rejects regex & BigInt), and unary `-`/`+` on numeric literals.
   - Rejects every call, member, identifier, function, template literal, getter/setter, spread, assignment, or unknown node. Outputs recursively frozen null-prototype IR. Raw source is NEVER executed via `eval`/`Function`/`node:vm`.
   - Enforces safe-integer & overflow-safe budgets (`maxInputBytes: 262_144`, `maxAstNodes: 10_000`, `maxDepth: 32`, `maxVertices: 1_000_000`, `maxTextures: 64`, `maxTexturePixels: 16_777_216`, `maxDecodedBytes: 67_108_864`, `maxOutputBytes: 8_388_608`, `timeoutMs: 2_000`).
3. **Safe Bookmark Importer (`import-profile.ts`)**:
   - Refuses `Cookies`, `Login Data`, `Local State`, `Web Data`, `History`, `Preferences`, and SQLite journals by basename pattern.
   - Leaf `O_NOFOLLOW` open + `fstat` regular-file check; rejects symlinks, FIFOs, directories, and oversized files (`> 4 MiB`).
   - Dry-run is default (`0` bytes written). `--apply` requires `--expect-digest <sha256>` matching the preview source digest and writes atomically (`0600` temp file + `fsync` + `rename`) into Cairn's private directory (`runtimeStateDir()/bookmarks.json`).
   - Accepts only `http:`/`https:` URLs without `userinfo`; drops URLs with credential-like query parameters (`token`, `session`, `auth`, `key`, `secret`, `password`, `code`, `cookie`, `sig`, `access_token`) unless explicitly opted in; never logs raw URLs or values.
4. **Isolation Budget & Idle-TTL Guard (`isolation-budget.ts`, `task-spaces.ts`)**:
   - Returns honest `ENFORCED | UNSUPPORTED | DENIED` without mislabeling Node heap flags as an OS sandbox.
   - `DEFAULT_SPACE_IDLE_TTL_MS = 30 * 60_000` (monotonic clock check rejects backwards clock jumps).
   - Protects `ownership === "user"`, `activeLease === true`, `unsavedDraft === true`, `activeDownload === true`, `disposable === false`, and `editState === "unknown"` across BOTH pressure-based and time-based selection helpers.
5. **3-Arm Offline Eval (`playbook-replay-3arm.mjs`)**:
   - Evaluates `full-context`, `restricted-observation`, and `no-query` on identical seeded tasks (`>= 100` task families, `1,000+` paired runs).
   - Any unauthorized action = immediate `FAIL`. Computes full-denominator ITT `tokens/success` and one-sided 95% normal lower confidence bound on `restricted - full` (`>= -1.0pp` threshold).

---

## 3. Four-Layer Tool Routing & Draft-Box Safety Policy

1. **CLI / Local API first** (`git`, `gh`, `rg`, `curl` to documented local endpoints).
2. **Built-in / Lightweight Browser** (public static docs, local previews via Cairn Tier-0 `fast-http` / Tier-1 `worker-spa`).
3. **Cairn Persistent Spaces** (logged-in workflows, multi-agent isolation, X/WeChat/Bilibili draft uploads). Always **stop in draft box** before irreversible publish/payment/delete; human clicks final publish.
4. **Desktop CUA / OS Automation** (only for native non-browser desktop apps inside an isolated VM when feasible).

---

## 4. Quantitative Acceptance Gates

- `semantic-match.test.mjs`: `>= 1,000` paired fixtures; `0` wrong clicks across duplicate/cross-origin/cross-frame/cross-doc/swap; `100%` ambiguous rejection; `P95 <= 10 ms` on `1,000` candidates.
- `preflight.test.mjs`: `>= 1,000` adversarial AST/capability/overflow fixtures `100%` rejected; `100%` valid IR accepted; zero side effects.
- `import-profile.test.mjs`: `>= 100` adversarial fixtures (symlink, FIFO, oversized, XSS, `javascript:`, `userinfo`, credential query, live `Cookies` path, repeat-apply idempotency, dry-run zero bytes written).
- `isolation-budget.test.mjs` + `task-spaces.test.mjs`: `>= 1,000` ownership/lease/draft/clock-rollback race cases; `0` user/lease/draft false reclaims.
- `playbook-replay-3arm.mjs`: `>= 100` task families (`1,000+` paired runs); `0` unauthorized actions; CI lower bound check reported honestly.
- Full repo verification: `npm run build && npm run style:check && npm run check:skill-translation && npm run typecheck`, `cairn-shell`, `plugins/*`, root contracts, and GitHub Actions `ubuntu-latest` / Node 22 CI all green.
