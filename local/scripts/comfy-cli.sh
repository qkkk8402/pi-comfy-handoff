#!/usr/bin/env bash
# Out-of-band control for the pi-comfy-handoff plugin, usable from any Hermes turn.
# Wraps the plugin's own Node client: status | connect | resume | cancel <id> | recover <id>
# The plugin's /comfy commands are local-platform only, so gateway sessions use this script.
set -euo pipefail

HERMES_HOME="${HERMES_HOME:-/home/ai/.hermes-patched}"
REPO="${COMFY_HANDOFF_REPO:-/home/ai/.pi/agent/git/github.com/qkkk8402/pi-comfy-handoff}"
CLIENT="$REPO/dist/src/hermes.js"
if [ ! -f "$CLIENT" ]; then
  echo "plugin client not built. Run: npm ci && npm run build in $REPO" >&2
  exit 4
fi

# Environment comes from the Hermes launch .env (same file the gateway loads).
if [ -f "$HERMES_HOME/.env" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$HERMES_HOME/.env"
  set +a
fi
export COMFY_PROJECT_ROOT="${COMFY_PROJECT_ROOT:-$HOME/work/hermes}"
if [ -z "${COMFY_MANAGER_URL:-}" ]; then
  echo "COMFY_MANAGER_URL is missing from $HERMES_HOME/.env" >&2
  exit 4
fi

cd "$COMFY_PROJECT_ROOT"
exec node "$CLIENT" "$@"
