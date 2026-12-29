#!/usr/bin/env bash
# Build the extension zip into a fresh temporary directory for inspection.
#
# Usage: ./pack.sh
#
# Prints the temporary directory (and the zip contents) and leaves it in place
# so it can be inspected or uploaded.

set -euo pipefail

src_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v gnome-extensions >/dev/null 2>&1; then
    echo "error: gnome-extensions not found in PATH" >&2
    exit 1
fi

if [[ ! -f "$src_dir/metadata.json" ]]; then
    echo "error: metadata.json not found in $src_dir" >&2
    exit 1
fi

uuid="$(sed -n 's/^[[:space:]]*"uuid":[[:space:]]*"\([^"]*\)".*/\1/p' "$src_dir/metadata.json")"
if [[ -z "$uuid" ]]; then
    echo "error: could not read uuid from metadata.json" >&2
    exit 1
fi

out_dir="$(mktemp -d "${TMPDIR:-/tmp}/gnome-extension-$uuid.XXXXXX")"
trap 'echo "failed to build extension zip, leaving $out_dir for inspection" >&2' ERR

gnome-extensions pack --force \
    --extra-source=assets \
    --extra-source=warp.js \
    --out-dir="$out_dir" \
    "$src_dir"

zip_file="$out_dir/$uuid.shell-extension.zip"

if [[ ! -f "$zip_file" ]]; then
    echo "error: expected zip not found: $zip_file" >&2
    exit 1
fi

echo "Extension: $uuid"
echo "Zip:       $zip_file"
if command -v unzip >/dev/null 2>&1; then
    echo
    unzip -l "$zip_file"
fi
echo
echo "$out_dir"
