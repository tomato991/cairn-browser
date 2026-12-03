# Contributing

Thanks for helping Cairn. Cairn is an independent Linux Chrome/CDP host derived
from [citrolabs/ego-lite](https://github.com/citrolabs/ego-lite) (MIT,
© CitroLabs). Changes here are not upstream contributions unless you also send
them to the upstream project.

Scope of this project:

- the Linux host in `package/ego-browser/src/linux/`,
- the harness, snapshot, policy, MCP and benchmark code around it,
- the agent Skill under `skills/ego-browser/`,
- documentation and packaging for Linux.

The closed-source ego lite application, its native `ego` bindings and the
macOS/Windows installers are out of scope here. Report problems with them
upstream.

## Set up

You need:

- Node.js **22 or later** and npm,
- Chrome or Chromium, major version **140–170** (or set `EGO_CHROME_BIN`),
- `dpkg-deb` only if you build the Debian package.

```bash
cd package/ego-browser
npm ci
npm run build
```

`npm install` also installs the repository's [lefthook](lefthook.yml) Git hooks.
The hooks are optional; skipping them is fine as long as you run the checks
below yourself.

## Build, test and benchmark

Run these from `package/ego-browser/`:

| Command | What it checks |
| --- | --- |
| `npm run build` | esbuild per file plus the rollup bundle in `dist/`. |
| `npm test` | Build, Skill-translation check, `tsc --noEmit`, then `node --test` over unit and benchmark tests. |
| `npm run style:check` | Prettier over `src/`, `scripts/`, `package.json` and the package README. |
| `npm run e2e` | Full real-Chrome suite against the current checkout. |
| `npm run mcp:e2e` | `cairn mcp` over pipes: snapshot, act, network, screenshot, PDF. |
| `npm run recovery:e2e` | Kills Chrome and the host, then asserts space and tab recovery. |
| `npm run phase24a:e2e` | Isolation, cookie bundles, quotas and account locks. |
| `npm run bench` | Fixture benchmark with token and latency report. |
| `npm run bench:check` | Quick benchmark compared with `scripts/bench/baseline.json`. |
| `npm run validate:site-skills` | Validates the site learning packs. |

Real-browser suites start their own Chrome, use temporary profiles and a local
fixture server, and need a display or a headless setup that can run sandboxed
Chrome. Do not disable the sandbox to make them pass; fix the host
configuration instead. Windows CI does not run them; `ci.yml` runs the unit and
protocol tests only, plus a separate fail-soft benchmark job.

Every behavior change needs a test. Unit tests live next to the code
(`src/**/*.test.mjs`) and run against `dist/src`; E2E cases live under
`scripts/*-e2e.mjs`. Add the regression before the fix and verify it fails first.

## Never commit

`dist/`, `node_modules/`, `scripts/bench/artifacts/`, `*.deb`, `*.tgz`, logs,
`.DS_Store`, editor state and other local artifacts are generated. Run
`git status` before committing and remove anything you did not mean to add.

## Change rules

- Public API changes update the schema (`src/public-api-schema.ts`), the
  implementation, regression tests and `skill-body/SKILL.md` together.
- Linux host changes need a test under `package/ego-browser/src/linux/` and a
  note in `docs/roadmap-linux-agent-browser.md` when they close a phase item.
- Keep the vendored header on files marked in [NOTICE](NOTICE); remove it only
  if the file no longer derives from upstream PR #291.
- Keep policy checks host-side. A check that only exists in the prompt is not a
  check.
- Documentation changes stay consistent across [README.md](README.md),
  [docs/mcp.md](docs/mcp.md), [NOTICE](NOTICE) and [SECURITY.md](SECURITY.md).
- Release-affecting changes update [docs/release.md](docs/release.md) (artifacts,
  install/upgrade, signing state) and [CHANGELOG.md](CHANGELOG.md) together.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/):
`feat(linux): …`, `fix(snapshot): …`, `docs: …`, `chore: …`, `build: …`,
`test: …`. One logical change per commit; do not mix a refactor, a behavior
change and a documentation rewrite in one commit.

Open the pull request against this repository, not upstream. In the description,
cover:

- the problem and the resulting behavior,
- how you verified it (commands, fixtures, real Chrome version),
- public API or Skill changes,
- anything still unverified or blocked.

Describe the intent, not the file list. Keep pull requests focused; split large
work into reviewable pieces.

## CI

[ci.yml](.github/workflows/ci.yml) runs on pull requests and on `dev`/`main`
pushes: formatting, `npm audit`, `npm test`, plugin tests and site-skill
validation. Tag pushes additionally build the release payload. The benchmark
job is separate and non-blocking because it needs a real Chrome.

Real-browser E2E is local-only (run `npm run e2e`). If you change browser
behavior, run it before pushing.

## Versions

Packaged builds use `0.1.N` (the Debian version); the first Cairn release is
`0.1.0`. The npm package version tracks the distribution, while the usage guide
keeps `2.2.1` so it keeps matching the upstream harness API that Cairn
implements. Record user-visible changes in [CHANGELOG.md](CHANGELOG.md).

The primary command is `cairn`; keep `ego-browser` working as an alias. The
`globalThis.ego` surface, the 16 helper methods, the `role "name" [ref=N]`
snapshot format and the `EGO_*` environment variables are compatibility
contracts: do not rename or remove them in a minor release.
