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

if [[ ! -d "package/ego-browser" && ! -d "package/cairn" ]]; then
  echo "Error: Neither package/ego-browser nor package/cairn exists" >&2
  exit 1
fi

if [[ -d "package/cairn" && ! -d "package/ego-browser" ]]; then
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
done < <(git grep -lz 'package/ego-browser' -- ':!dist/' ':!node_modules/' ':!.git/' ':!*.lock' 2>/dev/null || true)

if $DRY_RUN; then
  echo "=== DRY RUN: will modify ${#FILES_TO_UPDATE[@]} file(s) ==="
  for f in "${FILES_TO_UPDATE[@]}"; do
    echo "  $f"
  done
  echo "=== DRY RUN: git mv package/ego-browser package/cairn ==="
  exit 0
fi

for file in "${FILES_TO_UPDATE[@]}"; do
  perl -pi -e 's|package/ego-browser|package/cairn|g' "$file"
done

git mv package/ego-browser package/cairn

echo "=== Renamed package/ego-browser -> package/cairn ==="
echo "=== Modified files ==="
for f in "${FILES_TO_UPDATE[@]}"; do
  echo "  $f"
done
echo ""
echo "Next steps:"
echo "  cd package/cairn && PATH=~/.local/node22/bin:\$PATH npm test"
echo "  git diff --stat"
echo "  Check package/cairn-compat relative paths"
