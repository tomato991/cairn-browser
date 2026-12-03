#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=false
FORCE=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=true ;;
    --force) FORCE=true ;;
    *) echo "Usage: $0 [--dry-run] [--force]" >&2; exit 1 ;;
  esac
  shift
done

ROOT_DIR="$(git rev-parse --show-toplevel)"
cd "$ROOT_DIR"

if [[ ! -d .git ]]; then
  echo "Error: Must run from git repository root" >&2
  exit 1
fi

if [[ ! -d "plugins/ego" && ! -d "plugins/cairn" ]]; then
  echo "Error: Neither plugins/ego nor plugins/cairn exists" >&2
  exit 1
fi

if [[ -d "plugins/cairn" && ! -d "plugins/ego" ]]; then
  echo "already renamed"
  exit 0
fi

if ! $FORCE && [[ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
  echo "Error: Uncommitted changes. Commit or stash first (use --force to override)" >&2
  exit 1
fi

FILES_TO_UPDATE=()
while IFS= read -r -d '' file; do
  FILES_TO_UPDATE+=("$file")
done < <(git grep -lz 'plugins/ego' -- ':!dist/' ':!node_modules/' ':!.git/' ':!*.lock' 2>/dev/null || true)

if $DRY_RUN; then
  echo "=== DRY RUN: will modify ${#FILES_TO_UPDATE[@]} file(s) ==="
  for f in "${FILES_TO_UPDATE[@]}"; do
    echo "  $f"
  done
  echo "=== DRY RUN: git mv plugins/ego plugins/cairn ==="
  exit 0
fi

git mv plugins/ego plugins/cairn

for file in "${FILES_TO_UPDATE[@]}"; do
  perl -pi -e 's|plugins/ego|plugins/cairn|g' "$file"
done

# Update plugin.json manifests
perl -pi -e 's/"name": "ego"/"name": "cairn"/g' \
  plugins/cairn/plugin.json \
  plugins/cairn/.claude-plugin/plugin.json \
  plugins/cairn/.codex-plugin/plugin.json \
  plugins/cairn/.qoder-plugin/plugin.json \
  plugins/cairn/.codebuddy-plugin/plugin.json 2>/dev/null || true

perl -pi -e 's/"displayName": "Ego"/"displayName": "Cairn"/g' \
  plugins/cairn/plugin.json \
  plugins/cairn/.claude-plugin/plugin.json \
  plugins/cairn/.codex-plugin/plugin.json \
  plugins/cairn/.qoder-plugin/plugin.json \
  plugins/cairn/.codebuddy-plugin/plugin.json 2>/dev/null || true

# Update marketplace.json files
perl -pi -e 's/"name": "ego"/"name": "cairn"/g' \
  .claude-plugin/marketplace.json \
  .agents/plugins/marketplace.json 2>/dev/null || true

perl -pi -e 's/"displayName": "Ego"/"displayName": "Cairn"/g' \
  .claude-plugin/marketplace.json \
  .agents/plugins/marketplace.json 2>/dev/null || true

# Update plugins/cairn/package.json
perl -pi -e 's/"name": "@citrolabs\/ego"/"name": "cairn-plugin"/g' plugins/cairn/package.json
perl -pi -e 's/"ego"/"cairn"/g' plugins/cairn/package.json

if ! grep -q '"private": true' plugins/cairn/package.json; then
  perl -pi -e 's/(\s*)"private":\s*(true|false)/$1"private": true,/g' plugins/cairn/package.json
fi

# Update logo URL in package-plugins.mjs
perl -pi -e 's|citrolabs/ego-lite|tomato991/cairn-browser|g' plugins/scripts/package-plugins.mjs

# Update the runtime adapter id and the DSH provider/package name
perl -pi -e 's/citrolabs\.ego/tomato991.cairn/g' plugins/cairn/index.js
perl -pi -e 's{\@citrolabs/ego/dsh}{cairn-plugin/dsh}g' plugins/cairn/cordis.patch.yml
perl -pi -e 's/"ego"/"cairn"/g' plugins/cairn/dsh/src/index.js

# Update the repository marketplaces and the plugin README install commands
perl -pi -e 's/ego-agent-skills/cairn-agent-skills/g' \
  .claude-plugin/marketplace.json \
  .agents/plugins/marketplace.json \
  .cursor-plugin/marketplace.json
perl -pi -e 's/Ego Agent Skills/Cairn Agent Skills/g' .agents/plugins/marketplace.json
perl -pi -e 's/ego\@ego-agent-skills/cairn\@cairn-agent-skills/g; s/ego\@ego-codex-local/cairn\@cairn-codex-local/g; s{\/ego:ego-browser}{/cairn:ego-browser}g' plugins/cairn/README.md

echo "=== Renamed plugins/ego -> plugins/cairn ==="
echo "=== Modified files ==="
for f in "${FILES_TO_UPDATE[@]}"; do
  echo "  $f"
done
echo ""
echo "Next steps:"
echo "  node --test plugins/cairn/tests/*.test.mjs"
if [[ -f "plugins/scripts/sync-skills.mjs" ]]; then
  echo "  node plugins/scripts/sync-skills.mjs --check"
fi
echo "  git diff --stat"
echo "  Verify manifest.name matches directory in plugins/cairn/plugin.json"
