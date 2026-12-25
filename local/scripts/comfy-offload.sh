#!/usr/bin/env bash
# comfy-offload.sh — manage the VRAM manager's LLM offload window from any shell
# (works while the local LLM is down; it is plain HTTP to the manager).
#
# Usage: comfy-offload.sh status|finish|cancel
#   status : print offload id/state/expires + manager phase
#   finish : resume the held offload lease (lets the window end normally)
#   cancel : end the offload window now (manager restores the LLM)
#
# Reads COMFY_MANAGER_URL / COMFY_MANAGER_TOKEN from
#   ~/.hermes-patched/credentials/comfy-manager.env (same file as the
#   hermes-offload plugin and infra-status.sh).
set -euo pipefail

ENVF="$HOME/.hermes-patched/credentials/comfy-manager.env"
[ -f "$ENVF" ] && set -a && . "$ENVF" && set +a
: "${COMFY_MANAGER_URL:?COMFY_MANAGER_URL missing from $ENVF}"
AUTH=(-H "Authorization: Bearer ${COMFY_MANAGER_TOKEN:?COMFY_MANAGER_TOKEN missing}")
CMD="${1:-status}"

json() { python3 -c 'import json,sys
d=json.load(sys.stdin)
o=d.get("offload") or {}
print("phase=%s offload_state=%s id=%s expiresAt=%s reason=%s" % (
  d.get("managerPhase"), o.get("state"), o.get("id"), o.get("expiresAt"), o.get("cancellationReason")))' 2>/dev/null || true; }

case "$CMD" in
  status)
    curl -sf -m 10 "${AUTH[@]}" "$COMFY_MANAGER_URL/status" | json
    ;;
  finish|cancel)
    id=$(curl -sf -m 10 "${AUTH[@]}" "$COMFY_MANAGER_URL/status" \
      | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("offload") or {}).get("id") or "")')
    if [ -z "$id" ]; then echo "no active offload lease (nothing to $CMD)"; exit 0; fi
    curl -sf -m 15 -X POST "${AUTH[@]}" "$COMFY_MANAGER_URL/offload/$id/$CMD" >/dev/null
    echo "$CMD requested for $id;"
    sleep 1
    curl -sf -m 10 "${AUTH[@]}" "$COMFY_MANAGER_URL/status" | json
    ;;
  *)
    echo "usage: $0 status|finish|cancel" >&2; exit 2;;
esac
