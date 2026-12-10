#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OVERLAY_SRC="${SCRIPT_DIR}/src"
PATCH_DIR="${SCRIPT_DIR}/patches"

MODE="apply"
DRY_RUN=0
TARGET_SRC=""

usage() {
  cat <<'EOF'
Usage: apply_overlay.sh [--dry-run] [--revert] <chromium_src_dir>

Copies cairn-chromium/src/* into <chromium_src_dir> and applies
cairn-chromium/patches/*.patch idempotently after a patch --dry-run precheck.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --revert)
      MODE="revert"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -n "$TARGET_SRC" ]]; then
        echo "Unexpected extra argument: $1" >&2
        usage >&2
        exit 2
      fi
      TARGET_SRC="$1"
      shift
      ;;
  esac
done

if [[ -z "$TARGET_SRC" ]]; then
  echo "Missing <chromium_src_dir> argument." >&2
  usage >&2
  exit 2
fi

if [[ ! -d "$TARGET_SRC" ]]; then
  echo "Chromium src directory does not exist: $TARGET_SRC" >&2
  exit 1
fi

shopt -s nullglob
PATCHES=("${PATCH_DIR}"/*.patch)
shopt -u nullglob

is_patch_applied() {
  local patch_file="$1"
  patch -d "$TARGET_SRC" -p1 -R --force --dry-run -s < "$patch_file" >/dev/null 2>&1
}

can_apply_patch() {
  local patch_file="$1"
  patch -d "$TARGET_SRC" -p1 -N --force --dry-run -s < "$patch_file" >/dev/null 2>&1
}

if [[ "$MODE" == "revert" ]]; then
  declare -a TO_REVERT=()
  for (( idx=${#PATCHES[@]}-1; idx>=0; idx-- )); do
    patch_file="${PATCHES[$idx]}"
    if is_patch_applied "$patch_file"; then
      TO_REVERT+=("$patch_file")
    elif can_apply_patch "$patch_file"; then
      echo "Patch already reverted: $(basename "$patch_file")"
    else
      echo "Refusing --revert: $(basename "$patch_file") is neither cleanly applied nor cleanly unapplied in $TARGET_SRC; keeping overlay sources intact." >&2
      exit 1
    fi
  done

  for patch_file in "${TO_REVERT[@]}"; do
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[dry-run] would revert $(basename "$patch_file")"
      patch -d "$TARGET_SRC" -p1 -R --force --dry-run < "$patch_file"
    else
      echo "Reverting $(basename "$patch_file")"
      if ! patch -d "$TARGET_SRC" -p1 -R --force < "$patch_file"; then
        echo "Failed to revert $(basename "$patch_file"); keeping overlay sources intact." >&2
        exit 1
      fi
    fi
  done

  while IFS= read -r -d '' rel_path; do
    rel="${rel_path#${OVERLAY_SRC}/}"
    dst="${TARGET_SRC}/${rel}"
    if [[ -e "$dst" ]]; then
      if [[ "$DRY_RUN" -eq 1 ]]; then
        echo "[dry-run] would remove ${dst}"
      else
        rm -f "$dst"
      fi
    fi
  done < <(find "$OVERLAY_SRC" -type f -print0)

  if [[ "$DRY_RUN" -eq 0 && -d "${TARGET_SRC}/chrome/browser/cairn" ]]; then
    rmdir --ignore-fail-on-non-empty "${TARGET_SRC}/chrome/browser/cairn" || true
  fi
  exit 0
fi

# Precheck every patch before copying or modifying any upstream file.
declare -a TO_APPLY=()
for patch_file in "${PATCHES[@]}"; do
  if is_patch_applied "$patch_file"; then
    echo "Patch already applied: $(basename "$patch_file")"
  elif can_apply_patch "$patch_file"; then
    TO_APPLY+=("$patch_file")
  else
    echo "Precheck failed for $(basename "$patch_file") against $TARGET_SRC" >&2
    patch -d "$TARGET_SRC" -p1 --dry-run --batch < "$patch_file" || true
    exit 1
  fi
done

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] overlay copy and ${#TO_APPLY[@]} patch(es) verified cleanly"
  exit 0
fi

while IFS= read -r -d '' src_file; do
  rel="${src_file#${OVERLAY_SRC}/}"
  dst="${TARGET_SRC}/${rel}"
  mkdir -p "$(dirname "$dst")"
  cp -f "$src_file" "$dst"
done < <(find "$OVERLAY_SRC" -type f -print0)

for patch_file in "${TO_APPLY[@]}"; do
  echo "Applying $(basename "$patch_file")"
  patch -d "$TARGET_SRC" -p1 -N --force < "$patch_file"
done

echo "Cairn Chromium overlay applied cleanly to $TARGET_SRC"
