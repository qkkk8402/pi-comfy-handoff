#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
counts=$(python3 "$script_dir/gen-bank-count.py")
if [[ " $counts " == *" avail=0 "* ]]; then
  printf 'depleted=1 probe=%s\n' "$(TZ="${COMFY_GEN_TZ:-Asia/Tokyo}" date +%F)"
else
  printf 'depleted=0 probe=%s\n' "$(TZ="${COMFY_GEN_TZ:-Asia/Tokyo}" date +%G-W%V)"
fi
