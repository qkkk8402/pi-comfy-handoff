# Local implementations (Hermes host .194)

These files were **not** part of the pi-comfy-handoff plugin/manager. They were
written locally on the Hermes host (192.168.0.194) as wrappers, gates, monitors
and recovery tools around the manager API (`http://192.168.0.158:8090`).
They are collected here verbatim for reference; the live copies still live in
`~/.hermes-patched/scripts/` and `~/` on that host, and are not version-controlled
there. Paths inside the scripts are host-specific (`/home/ai/...`).

## scripts/

| File | Original location | Role |
|---|---|---|
| `comfy-run.py` | `~/.hermes-patched/scripts/` | Direct ComfyUI generation via the manager (no Pi hop). `--gate` waits until `llm_ready` after a job; touches `gen-monitor/last_busy`. |
| `comfy-cli.sh` | `~/.hermes-patched/scripts/` | Wrapper over the plugin's Node client (`dist/src/hermes.js`) for gateway sessions — the plugin's `/comfy` commands are local-platform only. |
| `comfy-offload.sh` | `~/.hermes-patched/scripts/` | Offload-window control from any shell: `status\|finish\|cancel` (plain HTTP, works while the LLM is down). |
| `llm-gate.py` | `~/.hermes-patched/scripts/` | Readiness gate: exit 0 only when `managerPhase=llm_ready` and `inferenceRequests=0`. Run before image review / LLM batches after a generation. |
| `comfy-recover.sh` | `~/` | VRAM recovery without any LLM use: `recovery_required` → `POST /recover`; idle-but-unloaded → `POST /connect`. |
| `infra-status.sh` | `~/.hermes-patched/scripts/` | Monitor-side auto-recovery guard (30-min cooldown, never during generation) plus offload-stagnation detection. |
| `gen-trigger.sh` | `~/.hermes-patched/scripts/` | Idle gate for the gen-idle cron: emits `idle/pending/blocked/batch`. |
| `gen-bank-count.py` | `~/.hermes-patched/scripts/` | Single source of truth for theme-bank counts (`open/blocked/inflight/avail/queue`). |
| `gen-themes-trigger.sh` | `~/.hermes-patched/scripts/` | Monitor gate for the theme-mining job (weekly / on depletion). |
| `gen-chat-active.py` | `~/.hermes-patched/scripts/` | Conversation-activity check (15-min quiet) used by the generation gates. |
| `llm-proxy.py` | `~/.hermes-patched/scripts/` | Hermes-side provider queue design (PAUSE-HOLD + concurrency cap). Not currently running. |
| `engine-timings-proxy.py` | `~/.hermes-patched/scripts/` | Pass-through proxy on `127.0.0.1:18080` → manager, logging engine timings to `~/.hermes-patched/metrics/engine_timings.jsonl`. This is the proxy Hermes' `base_url` points at. |

## patches/

- `offload-slash.patch` — `/offload` slash command for Hermes Agent itself
  (from `~/hermes-agent-local/`, applied by `hermes-agent-local/manage` after
  `no-shared-metrics.patch`). It calls `comfy-offload.sh` directly from the
  gateway, so no LLM round-trip is needed.

## templates/

Canonical API-form workflow templates copied from
`~/work/hermes/work/templates/` on the Hermes host (the repo's `examples/`
are separate). `wai-illustrious.api.json` is the production SDXL template;
the rest are model-specific (MOSS, MiniMax H3, duet probes).

## Host configuration (not a file)

- `~/.hermes-patched/.env`: `COMFY_VRAM_OFFLOAD_TOOLS=terminal` — whitelist of
  tools allowed to run while the LLM is unloaded during an offload lease
  (unset = tools refused; `execute_code`/`tool_call`/background `terminal`
  are always blocked).
